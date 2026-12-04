"""An anchor locates possible course material. It does not authorize an answer."""
from dataclasses import asdict, dataclass
from typing import Literal
from uuid import uuid4

from pydantic import Field

from agent_runtime.content_contracts import ContentRelease
from learning_evidence.contracts import Hash, Id, Wire
from .contracts import Node, Source
from .embedding import EmbeddingBudget, EmbeddingBudgetExceeded
from .semantic import rank, ranked_query
from .validation import ContentError, digest, text_hash
from .vector_index import QUERY_RULE


E2B_BUDGET = EmbeddingBudget(requests=5, texts=28, utf8_bytes=32 * 1024)
AnchorStatus = Literal['ok', 'ambiguous', 'insufficient_evidence']
AnchorStrategy = Literal['dense', 'lexical']
Fallback = Literal['embedding_unavailable', 'embedding_budget_exhausted', 'semantic_not_configured']


@dataclass(frozen=True)
class AnchorPolicy:
    dense_threshold: float = 0.52
    ambiguity_margin: float = 0.02
    lexical_margin: float = 1.0
    version: str = 'chapter-anchor-v1'

    def __post_init__(self):
        if (not -1 <= self.dense_threshold <= 1 or not 0 <= self.ambiguity_margin <= 2
                or not 0 <= self.lexical_margin or not self.version):
            raise ContentError('Invalid chapter anchor policy')


@dataclass(frozen=True)
class AnchorSelection:
    status: AnchorStatus
    strategy: AnchorStrategy
    ranked: tuple[tuple[str, float], ...]
    candidates: tuple[tuple[str, float], ...]


def _select_anchors(ranked, strategy: AnchorStrategy, policy: AnchorPolicy) -> AnchorSelection:
    threshold = policy.dense_threshold if strategy == 'dense' else 1.0
    margin = policy.ambiguity_margin if strategy == 'dense' else policy.lexical_margin
    # Each candidate has to clear the threshold independently.
    candidates = tuple(row for row in ranked if row[1] >= threshold)[:2]
    if not candidates:
        status = 'insufficient_evidence'
    elif len(candidates) == 2 and (
        candidates[0][1] == candidates[1][1] or candidates[0][1] - candidates[1][1] < margin
    ):
        status = 'ambiguous'
    else:
        status = 'ok'
    return AnchorSelection(status, strategy, tuple(ranked), candidates)


def rank_anchors(data, query, allowed, *, vectors=None, query_vector=None,
                 policy=AnchorPolicy()) -> AnchorSelection:
    """Frozen evaluation and live requests share the same selection rule."""
    strategy = 'dense' if vectors is not None else 'lexical'
    rows = rank(data, query, allowed, vectors=vectors, query_vector=query_vector)[strategy]
    return _select_anchors(rows, strategy, policy)


class AnchorCandidate(Wire):
    node: Node
    score: float


class AnchorResult(Wire):
    status: AnchorStatus
    candidates: list[AnchorCandidate] = Field(max_length=2)
    release: ContentRelease
    index_id: Hash | None
    strategy: AnchorStrategy
    sources: list[Source]
    query_hash: Hash
    receipt_id: Id
    policy_hash: Hash
    degraded: bool
    fallback_reason: Fallback | None
    backend: Literal['json', 'neo4j']
    cache_hit: bool


class AnchorRetrieval:
    def __init__(self, retrieval, *, gateway=None, indexes=None, index_id=None, policy=AnchorPolicy()):
        configured = [part is not None for part in (gateway, indexes, index_id)]
        if any(configured) and not all(configured):
            raise ContentError('Chapter semantic index configuration incomplete')
        self.retrieval = retrieval
        self.gateway, self.indexes, self.index_id = gateway, indexes, index_id
        self.policy = policy

    def fingerprint(self):
        return digest({'policy': asdict(self.policy), 'index_id': self.index_id,
                       'profile': self.gateway.profile.wire() if self.gateway else None,
                       'query_rule': QUERY_RULE})

    async def search(self, scope, query) -> AnchorResult:
        if not isinstance(query, str) or not query.strip() or len(query) > 500 or len(query.encode()) > 2000:
            raise ContentError('Invalid chapter anchor query')
        policy = self.policy
        binding = self.fingerprint()
        data, repo, graph_degraded = await self.retrieval._load(scope)
        body = self.indexes.load(self.index_id, data, self.gateway.profile) if self.indexes else None
        ranks, cache_hit, failure = await ranked_query(data, query, scope.resources,
            gateway=self.gateway, vectors=body['vectors'] if body is not None else None)
        strategy = 'dense' if body is not None and failure is None else 'lexical'
        fallback = None
        if body is None:
            fallback = 'semantic_not_configured'
        elif isinstance(failure, EmbeddingBudgetExceeded):
            fallback = 'embedding_budget_exhausted'
        elif failure is not None:
            fallback = 'embedding_unavailable'
        if self.fingerprint() != binding:
            raise ContentError('Chapter anchor binding changed during query')
        selection = _select_anchors(ranks[strategy], strategy, policy)
        by_id = {node.id: node for node in data.nodes}
        candidates = [AnchorCandidate(node=by_id[node_id], score=score)
                      for node_id, score in selection.candidates]
        evidence = self.retrieval._result(scope, data, repo, graph_degraded,
            [candidate.node for candidate in candidates], [], strategy)
        return AnchorResult(status=selection.status, candidates=candidates, release=evidence.release,
            index_id=self.index_id, strategy=strategy, sources=evidence.sources, query_hash=text_hash(query),
            receipt_id=str(uuid4()), policy_hash=binding, degraded=graph_degraded or fallback is not None,
            fallback_reason=fallback, backend=repo.name, cache_hit=cache_hit)
