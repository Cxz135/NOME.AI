"""One retrieval policy over two replicas. Graph results do not assess learners."""
from dataclasses import dataclass
import re
import unicodedata
from .contracts import EvidenceResult, PrerequisitePaths
from .repositories import JsonRepository, match_prerequisites
from .validation import ContentError, RepositoryUnavailable, snapshot


def tokens(text):
    # Mechanical lexical baseline only: no intent/physics alias dictionaries.
    text=unicodedata.normalize('NFKC',text).lower()
    parts=re.findall(r'[a-z0-9]+|[\u3400-\u9fff]+',text)
    result=set()
    for p in parts:
        if '\u3400'<=p[0]<='\u9fff':
            result.update(p[i:i+2] for i in range(max(1,len(p)-1)))
        else:result.add(p)
    return result


@dataclass(frozen=True)
class RetrievalLimits:
    max_hops:int=2
    max_nodes:int=12


class CurriculumRetrieval:
    def __init__(self,catalog,repository,*,allow_json_fallback=True,limits=RetrievalLimits()):
        if not (1<=limits.max_nodes<=50 and 0<=limits.max_hops<=3):raise ValueError('Invalid retrieval limits')
        self.catalog,self.repository=catalog,repository
        self.fallback=JsonRepository(catalog) if allow_json_fallback else None
        self.limits=limits

    def validate_scope(self,scope):
        if scope.content_release is None:raise ContentError('Trusted release binding required')
        return self.catalog.resolve(scope.content_release,require_admitted=True)

    async def _load(self,scope):
        expected=snapshot(self.validate_scope(scope))
        repo=self.repository;degraded=False
        try:data=await repo.load(scope.content_release)
        except RepositoryUnavailable:
            if self.fallback is None:raise
            repo=self.fallback;data=await repo.load(scope.content_release);degraded=True
        # Mismatch/corruption is NOT connectivity failure and must not be hidden.
        if data!=expected:raise ContentError('Replica differs from requested release')
        self.validate_scope(scope)
        return data,repo,degraded

    def _result(self,scope,data,repo,degraded,nodes,edges,method,*,truncated=False):
        self.validate_scope(scope)
        source_ids={s for item in [*nodes,*edges] for s in item.source_ids}
        return EvidenceResult(release=data.release,status='ok' if nodes else 'insufficient_evidence',
            backend=repo.name,degraded=degraded,reason='same_release_fallback' if degraded else ('matched' if nodes else 'no_evidence'),
            nodes=nodes,relations=edges,sources=[s for s in data.sources if s.id in source_ids],
            truncated=truncated,retrieval_method=method)

    async def read(self,scope,node_id):
        if node_id not in scope.resources:raise ContentError('Node outside scope')
        data,repo,degraded=await self._load(scope)
        nodes=[n for n in data.nodes if n.id==node_id]
        return self._result(scope,data,repo,degraded,nodes,[],'exact')

    async def search(self,scope,query,limit=5):
        if not query.strip() or len(query)>500 or type(limit) is not int or not 1<=limit<=self.limits.max_nodes:
            raise ContentError('Invalid query or limit')
        data,repo,degraded=await self._load(scope)
        terms=tokens(query);sources={s.id:s.text for s in data.sources};ranked=[]
        for n in data.nodes:
            if n.id not in scope.resources:continue
            title=tokens(n.name+' '+n.definition+' '+(n.expression or ''))
            support=tokens(' '.join(sources[s] for s in n.source_ids))
            score=3*len(terms&title)+len(terms&support)
            if score:ranked.append((score,n))
        ranked.sort(key=lambda item:(-item[0],item[1].id))
        return self._result(scope,data,repo,degraded,[n for _,n in ranked[:limit]],[],'lexical',truncated=len(ranked)>limit)

    async def prerequisite_paths(self, scope, target_node_id) -> PrerequisitePaths:
        """Return reviewed incoming prerequisite paths from this authorized release."""
        if target_node_id not in scope.resources:
            raise ContentError('Prerequisite target outside scope')
        data = snapshot(self.validate_scope(scope))
        expected = match_prerequisites(data, target_node_id, scope.resources)
        repo, degraded = self.repository, False
        try:
            matches = await repo.prerequisite_paths(data.release, target_node_id, scope.resources)
        except RepositoryUnavailable:
            if self.fallback is None:
                raise
            # The frozen package is already validated for this operation.
            matches, repo, degraded = expected, self.fallback, True
        if matches != expected:
            raise ContentError('Neo4j prerequisite paths differ from the admitted topology')
        self.validate_scope(scope)
        source_ids = {source for item in [*matches.nodes, *matches.relations] for source in item.source_ids}
        return PrerequisitePaths(release=data.release, backend=repo.name, degraded=degraded,
                                 paths=matches.paths, nodes=matches.nodes, relations=matches.relations,
                                 sources=[source for source in data.sources if source.id in source_ids])

    async def expand(self,scope,node_id,relation_types,*,direction='both',hops=1):
        if node_id not in scope.resources:raise ContentError('Node outside scope')
        if type(hops) is not int or not 1<=hops<=self.limits.max_hops or direction not in {'in','out','both'}:
            raise ContentError('Invalid traversal')
        data,repo,degraded=await self._load(scope)
        allowed_types={r.type for r in data.relations}
        if not relation_types or not set(relation_types)<=allowed_types:
            raise ContentError('Relation type unavailable in this release')
        by_id={n.id:n for n in data.nodes}
        if node_id not in by_id:return self._result(scope,data,repo,degraded,[],[],'graph')
        visited={node_id};front=[node_id];edges={};truncated=False
        for _ in range(hops):
            next_front=[]
            for current in front:
                expected=[r for r in data.relations if current in (r.source,r.target) and {r.source,r.target}<=scope.resources]
                try:neighbors=await repo.neighbors(data.release,current,scope.resources)
                except RepositoryUnavailable:
                    if self.fallback is None:raise
                    # Restart entire query on the same frozen JSON release.
                    result=await CurriculumRetrieval(self.catalog,self.fallback,limits=self.limits).expand(
                        scope,node_id,relation_types,direction=direction,hops=hops)
                    return result.model_copy(update={'degraded':True,'reason':'same_release_fallback'})
                if neighbors!=expected:raise ContentError('Graph query differs from verified topology')
                for r in neighbors:
                    if r.type not in relation_types or (direction=='out' and r.source!=current) or (direction=='in' and r.target!=current):continue
                    other=r.target if r.source==current else r.source
                    if other not in visited:
                        if len(visited)>=self.limits.max_nodes:truncated=True;continue
                        visited.add(other);next_front.append(other)
                    edges[r.id]=r
            front=next_front
        # Anchor alone is not evidence of a relationship.
        nodes=[by_id[n] for n in sorted(visited)] if edges else []
        return self._result(scope,data,repo,degraded,nodes,[edges[k] for k in sorted(edges)],'graph',truncated=truncated)
