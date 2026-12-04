"""Host-owned retrieval policy. Shared ranking for runtime and offline evaluation."""
from dataclasses import dataclass
import time
from uuid import uuid4
from .embedding import EmbeddingUnavailable,EmbeddingBudgetExceeded,validate_vectors
from .retrieval import CurriculumRetrieval,tokens
from .validation import ContentError,digest,text_hash
from .vector_index import cosine,QUERY_RULE
from .contracts import RetrievalTrace


@dataclass(frozen=True)
class SearchPolicy:
    mode:str='lexical'
    threshold:float=0.0
    version:str='semantic-policy-v1'
    rrf_k:int=60

    def __post_init__(self):
        if self.mode not in {'lexical','dense','hybrid','hybrid_graph'} or not 0<=self.threshold<=101 or self.rrf_k!=60:
            raise ValueError('Invalid retrieval policy')


def rank(data,query,allowed,*,vectors=None,query_vector=None):
    terms=tokens(query);sources={s.id:s.text for s in data.sources};lex=[];dense=[]
    for n in data.nodes:
        if n.id not in allowed:continue
        score=3*len(terms&tokens(n.name+' '+n.definition+' '+(n.expression or '')))
        score+=len(terms&tokens(' '.join(sources[s] for s in n.source_ids)))
        if score:lex.append((n.id,float(score)))
        if vectors is not None:dense.append((n.id,cosine(query_vector,vectors[n.id])))
    for rows in (lex,dense):rows.sort(key=lambda r:(-r[1],r[0]))
    fusion={}
    for rows in (lex,dense):
        for i,(node_id,_) in enumerate(rows,1):fusion[node_id]=fusion.get(node_id,0)+1/(60+i)
    hybrid=sorted(fusion.items(),key=lambda r:(-r[1],r[0]))
    return {'lexical':lex,'dense':dense,'hybrid':hybrid,'hybrid_graph':hybrid}


async def ranked_query(data, query, allowed, *, gateway=None, vectors=None):
    """Rank one query; callers validate the index before permitting degradation."""
    cache_hit = False
    query_vector = None
    failure = None
    if vectors is not None:
        cache_hit = gateway.ledger.cached(gateway.profile, query) is not None
        try:
            query_vector = (await gateway.embed([query]))[0]
            validate_vectors([query_vector], 1, gateway.profile.dimensions)
        except (EmbeddingUnavailable, EmbeddingBudgetExceeded) as exc:
            failure = exc
            vectors = None
    return rank(data, query, allowed, vectors=vectors, query_vector=query_vector), cache_hit, failure


def select(ranks,policy,limit):
    rows=ranks[policy.mode]
    gate=ranks['lexical'] if policy.mode=='lexical' else ranks['dense']
    if not gate or gate[0][1]<policy.threshold:return []
    return [node_id for node_id,_ in rows[:limit]]


def graph_addition(primary,relations,allowed,limit):
    # Reserve at most one slot for a one-hop relationship, using a frozen policy.
    if not primary:return [],[]
    seeds=primary[:min(2,limit)];candidates=[]
    for r in sorted(relations,key=lambda r:r.id):
        if r.type not in {'PREREQUISITE_OF','REQUIRES_SKILL'} or not {r.source,r.target}<=allowed:continue
        for seed in seeds:
            if seed in (r.source,r.target):
                other=r.target if r.source==seed else r.source
                if other not in seeds:candidates.append((other,r))
    if candidates and len(seeds)<limit:
        node,relation=candidates[0];return seeds+[node],[relation]
    return primary[:limit],[]


class SemanticCurriculumRetrieval(CurriculumRetrieval):
    def __init__(self,*args,gateway,indexes,index_id,policy=SearchPolicy(),**kwargs):
        super().__init__(*args,**kwargs)
        self.gateway,self.indexes,self.index_id,self.search_policy=gateway,indexes,index_id,policy

    def fingerprint(self):
        return digest({'policy':self.search_policy.__dict__,'profile':self.gateway.profile.wire(),
                       'index_id':self.index_id,'query_rule':QUERY_RULE})

    async def search(self,scope,query,limit=5):
        if not isinstance(query,str) or not query.strip() or len(query)>500 or type(limit) is not int or not 1<=limit<=self.limits.max_nodes:
            raise ContentError('Invalid semantic query or limit')
        started=time.monotonic();rid=str(uuid4())
        policy=self.search_policy;binding=self.fingerprint()
        data,repo,degraded=await self._load(scope)
        if self.fingerprint()!=binding:raise ContentError('Retrieval binding changed during query')
        body=self.indexes.load(self.index_id,data,self.gateway.profile)  # identity errors never downgrade
        ranks,cache_hit,failure=await ranked_query(data,query,scope.resources,gateway=self.gateway,
            vectors=body['vectors'] if policy.mode!='lexical' else None)
        actual=SearchPolicy(mode='lexical') if failure is not None else policy
        primary=select(ranks,actual,limit);selected=list(primary);edges=[]
        if actual.mode=='hybrid_graph' and primary:
            # Use the actual verified repository traversal, not a second relation authority.
            expansions=[]
            for seed in primary[:min(2,limit)]:
                result=await super().expand(scope,seed,['PREREQUISITE_OF','REQUIRES_SKILL'],hops=1)
                expansions.extend(result.relations)
                degraded=degraded or result.degraded
            selected,edges=graph_addition(primary,list({r.id:r for r in expansions}.values()),scope.resources,limit)
        by_id={n.id:n for n in data.nodes}
        if self.fingerprint()!=binding:raise ContentError('Retrieval binding changed during query')
        result=self._result(scope,data,repo,degraded or failure is not None,[by_id[n] for n in selected],edges,actual.mode)
        trace={'request_id':rid,'query_hash':text_hash(query),'query_rule':QUERY_RULE,'index_id':self.index_id,
            'policy_hash':binding,'policy_version':policy.version,'requested_method':policy.mode,
            'cache_hit':cache_hit,'latency_ms':round((time.monotonic()-started)*1000,3),
            'primary_nodes':primary,'expanded_nodes':[n for n in selected if n not in primary[:min(2,limit)]] if edges else []}
        return result.model_copy(update={'retrieval_trace':RetrievalTrace(**trace),
            **({'reason':'embedding_unavailable_lexical_fallback'} if failure else {})})
