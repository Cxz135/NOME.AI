"""Four Memory-Coupled Graph Retrieval Strategies over Neo4j 5.26 + M9 Learner State.

Strategies:
1. Hybrid Anchor Recall: Neo4j Fulltext BM25 + Vector HNSW (DashScope text-embedding-v3)
   merged with Reciprocal Rank Fusion (RRF, k=60) and an ambiguity / out-of-scope gate.
2. Memory-Coupled Intent-Aware Subgraph Expansion: structured pedagogical context
   (prerequisites, required skills, CONTRASTED_WITH distinction axes, EQUIVALENT_ROUTE
   trade-offs, TESTED_TOGETHER exam neighbors) coupled with M9 long-term memory —
   including personalized Cross-Chapter BigIdea Positive Transfer anchors.
3. Mastery-Aware Prerequisite Frontier + Downstream Bottleneck Impact: cached 1..3-hop
   downstream reachability ranking used by LearningPathService and Learning Map.
4. Graph-Guided Question Retrieval: selects the next unseen question (prerequisite
   repair -> same-node variant -> contrast discrimination -> co-tested synthesis ->
   same-chapter progression) using M9 observations and graph topology.
"""
from __future__ import annotations

from collections import OrderedDict, defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import re
from typing import Literal
import unicodedata

from pydantic import Field

from agent_runtime.content_contracts import ContentRelease
from learning_evidence.contracts import Id, Wire
from .contracts import Node, Source
from .validation import ContentError, RepositoryUnavailable, digest, snapshot


IntentKind = Literal['auto', 'explain', 'compare', 'solve', 'diagnose']
HybridStrategy = Literal['hybrid', 'lexical', 'vector']
HybridStatus = Literal['ok', 'ambiguous', 'insufficient_evidence']
NextQuestionStrategy = Literal[
    'prerequisite_repair',
    'same_node_verification',
    'same_node_variant',
    'contrast_discrimination',
    'co_tested_synthesis',
    'same_topic_progression',
    'fallback',
]


@dataclass(frozen=True)
class HybridPolicy:
    rrf_k: int = 60
    lexical_weight: float = 1.0
    vector_weight: float = 1.25
    exact_boost: float = 0.04
    vector_threshold: float = 0.50
    vector_fallback_margin: float = 0.015
    rrf_ambiguity_margin: float = 0.0012
    pool_limit: int = 12


class HybridCandidate(Wire):
    node: Node
    rrf_score: float
    lexical_rank: int | None = None
    lexical_score: float | None = None
    vector_rank: int | None = None
    vector_score: float | None = None


class HybridSearchResult(Wire):
    release: ContentRelease
    status: HybridStatus
    strategy: HybridStrategy
    backend: Literal['json', 'neo4j']
    degraded: bool
    cache_hit: bool
    fallback_reason: str | None = None
    candidates: list[HybridCandidate]
    sources: list[Source]
    trace: dict[str, object] = Field(default_factory=dict)


class PrerequisiteStatusItem(Wire):
    node_id: Id
    name: str
    zh_name: str | None = None
    type: str
    relation_type: str
    note: str | None = None
    downstream_impact: int = 0
    mastery_level: str | None = None
    mastery_confidence: str | None = None
    demonstrated_status: str | None = None
    verified: bool | None = None


class ContrastItem(Wire):
    node_id: Id
    name: str
    zh_name: str | None = None
    type: str
    definition: str
    expression: str | None = None
    note: str | None = None
    risk_level: Literal['high', 'normal'] = 'normal'
    peer_status: str | None = None


class RouteItem(Wire):
    node_id: Id
    name: str
    zh_name: str | None = None
    expression: str | None = None
    conditions: str | None = None
    note: str | None = None


class CoTestedItem(Wire):
    node_id: Id
    name: str
    zh_name: str | None = None
    type: str
    note: str | None = None


class PositiveTransferAnchor(Wire):
    big_idea_id: Id
    big_idea_name: str
    big_idea_zh_name: str | None = None
    peer_node_id: Id
    peer_name: str
    peer_zh_name: str | None = None
    peer_topic_id: Id | None = None
    peer_topic_name: str | None = None
    student_evidence: str
    analogy_hint: str


class StudentMemoryBrief(Wire):
    mastery_level: str
    mastery_confidence: str
    demonstrated_status: str
    diagram_first: bool = False
    active_hypotheses: list[str] = Field(default_factory=list)


class PedagogicalContext(Wire):
    release: ContentRelease
    intent: IntentKind
    backend: Literal['json', 'neo4j']
    degraded: bool
    seed: Node
    topic_id: Id | None = None
    topic_name: str | None = None
    big_ideas: list[dict[str, str]] = Field(default_factory=list)
    downstream_impact: int = 0
    prerequisites: list[PrerequisiteStatusItem] = Field(default_factory=list)
    required_skills: list[PrerequisiteStatusItem] = Field(default_factory=list)
    contrasts: list[ContrastItem] = Field(default_factory=list)
    equivalent_routes: list[RouteItem] = Field(default_factory=list)
    co_tested: list[CoTestedItem] = Field(default_factory=list)
    positive_transfer_anchors: list[PositiveTransferAnchor] = Field(default_factory=list)
    student_memory: StudentMemoryBrief | None = None
    sources: list[Source] = Field(default_factory=list)
    retrieval_trace: dict[str, object] = Field(default_factory=dict)


class QuestionCandidate(Wire):
    question_id: Id
    knowledge_node_id: Id | None = None
    difficulty: int = 2


class NextQuestionRecommendation(Wire):
    question_id: Id | None = None
    strategy: NextQuestionStrategy
    target_node_id: Id | None = None
    target_node_name: str | None = None
    target_node_zh_name: str | None = None
    reason: str
    relation_note: str | None = None
    backend: Literal['json', 'neo4j'] = 'json'


def _normalize_compact(text: str) -> str:
    norm = unicodedata.normalize('NFKC', text or '').lower()
    return re.sub(r'[^a-z0-9\u3400-\u9fff]+', '', norm)


def _node_label(node: Node) -> str:
    return f'{node.zh_name}（{node.name}）' if node.zh_name else node.name


def _is_verified_success(view, now: datetime) -> bool:
    """True when the student has fresh unassisted success or current proficiency on this node."""
    if view is None:
        return False
    if view.mastery.level == 'proficient' and view.mastery.confidence == 'current':
        return True
    if view.mastery.confidence == 'verify':
        return False
    fresh_cut = now - timedelta(days=view.review_after_days)
    for obs in reversed(view.observations):
        observed_at = datetime.fromisoformat(obs.observed_at.replace('Z', '+00:00'))
        if observed_at < fresh_cut:
            continue
        if obs.status == 'unassisted_success_observed' and obs.latest_verdict == 'correct':
            return True
    return False


def _has_mastery_or_success(view) -> str | None:
    """Return a concise evidence tag if the student demonstrated solid mastery/success on this node."""
    if view is None:
        return None
    if view.mastery.level == 'proficient' and view.mastery.confidence == 'current':
        return 'proficient'
    if view.demonstrated_status == 'unassisted_success_observed':
        return 'unassisted_success_observed'
    if any(obs.status == 'unassisted_success_observed' and obs.latest_verdict == 'correct'
           for obs in view.observations):
        return 'unassisted_success_observed'
    return None


def _is_struggling(view) -> bool:
    if view is None:
        return False
    if view.mastery.confidence == 'verify':
        return True
    return view.demonstrated_status in {'incorrect_observed', 'mixed', 'assisted_success'}


class QueryEmbeddingCache:
    """Bounded in-memory LRU cache for live DashScope query embeddings."""

    def __init__(self, max_entries: int = 256):
        self._max_entries = max_entries
        self._items: OrderedDict[str, list[float]] = OrderedDict()

    def get(self, key: str) -> list[float] | None:
        val = self._items.get(key)
        if val is not None:
            self._items.move_to_end(key)
        return val

    def put(self, key: str, vector: list[float]) -> None:
        self._items[key] = vector
        self._items.move_to_end(key)
        while len(self._items) > self._max_entries:
            self._items.popitem(last=False)


class HybridGraphRetriever:
    """Memory-coupled graph retrieval layer over CurriculumRetrieval + Neo4j 5.26 + DashScope."""

    def __init__(
        self,
        retrieval,
        *,
        vectors_by_release: dict[str, dict[str, list[float]]] | None = None,
        embedding_gateway=None,
        policy: HybridPolicy = HybridPolicy(),
        clock=None,
    ):
        self.retrieval = retrieval
        self.vectors_by_release = dict(vectors_by_release or {})
        self.embedding_gateway = embedding_gateway
        self.policy = policy
        self.clock = clock or (lambda: datetime.now(timezone.utc))
        self._query_cache = QueryEmbeddingCache()
        self._impact_cache: dict[tuple[str, str], dict[str, int]] = {}

    def _vectors_for(self, release: ContentRelease) -> dict[str, list[float]] | None:
        return self.vectors_by_release.get(release.manifest_hash)

    async def _embed_query(self, query: str) -> tuple[list[float] | None, bool, str | None]:
        if self.embedding_gateway is None:
            return None, False, 'embedding_not_configured'
        norm = unicodedata.normalize('NFKC', query).strip()
        cache_key = digest({'model': self.embedding_gateway.profile.wire(), 'query': norm})
        cached = self._query_cache.get(cache_key)
        if cached is not None:
            return cached, True, None
        try:
            vectors = await self.embedding_gateway.embed([norm])
            vec = [float(x) for x in vectors[0]]
            self._query_cache.put(cache_key, vec)
            return vec, False, None
        except Exception as exc:
            return None, False, f'embedding_unavailable:{type(exc).__name__}'

    async def _run_repo(self, scope, fn_name: str, *args, **kwargs):
        """Run a native Neo4j repository method with safe same-release JSON fallback."""
        data = snapshot(self.retrieval.validate_scope(scope))
        repo = self.retrieval.repository
        degraded = False
        try:
            result = await getattr(repo, fn_name)(data.release, *args, **kwargs)
        except RepositoryUnavailable:
            if self.retrieval.fallback is None:
                raise
            repo = self.retrieval.fallback
            degraded = True
            result = await getattr(repo, fn_name)(data.release, *args, **kwargs)
        self.retrieval.validate_scope(scope)
        return data, repo, degraded, result

    # ------------------------------------------------------------------
    # Strategy 3 Helper: Cached Downstream Bottleneck Impact
    # ------------------------------------------------------------------
    async def downstream_impact_map(self, scope) -> tuple[dict[str, int], Literal['json', 'neo4j'], bool]:
        data = snapshot(self.retrieval.validate_scope(scope))
        allowed_sig = digest(sorted(scope.resources))
        cache_key = (data.release.manifest_hash, allowed_sig)
        cached = self._impact_cache.get(cache_key)
        if cached is not None:
            return cached, self.retrieval.repository.name, False
        _, repo, degraded, impact = await self._run_repo(scope, 'downstream_impact', scope.resources)
        self._impact_cache[cache_key] = impact
        return impact, repo.name, degraded

    # ------------------------------------------------------------------
    # Strategy 1: Hybrid Anchor Recall (Fulltext BM25 + Vector HNSW + RRF)
    # ------------------------------------------------------------------
    async def hybrid_search(self, scope, query: str, *, limit: int = 5) -> HybridSearchResult:
        if not isinstance(query, str) or not query.strip() or len(query) > 500:
            raise ContentError('Invalid hybrid search query')
        if type(limit) is not int or not 1 <= limit <= 12:
            raise ContentError('Invalid hybrid search limit')

        policy = self.policy
        pool = max(limit * 2, policy.pool_limit)
        data = snapshot(self.retrieval.validate_scope(scope))
        by_id = {node.id: node for node in data.nodes if node.id in scope.resources}

        # Channel A: Native Fulltext BM25 (Neo4j Lucene or JSON lexical fallback)
        _, repo, degraded, lex_hits = await self._run_repo(
            scope, 'fulltext_search', query, scope.resources, limit=pool,
        )

        # Exact normalized ID / formula / Chinese-name check (helps compact symbols like "F = qE" or "EMF")
        compact_q = _normalize_compact(query)
        exact_hits: list[str] = []
        if len(compact_q) >= 2:
            for node in by_id.values():
                for field in (node.id, node.name, node.zh_name or '', node.expression or ''):
                    cf = _normalize_compact(field)
                    if cf and (cf == compact_q or (len(cf) >= 3 and cf in compact_q)):
                        exact_hits.append(node.id)
                        break

        # Channel B: Native Vector HNSW (Neo4j vector index or JSON cosine fallback)
        vec_hits: list[tuple[str, float]] = []
        cache_hit = False
        fallback_reason: str | None = None
        release_vectors = self._vectors_for(data.release)
        if release_vectors is not None:
            qvec, cache_hit, emb_err = await self._embed_query(query)
            if qvec is not None:
                try:
                    vec_hits = await repo.vector_search(
                        data.release, qvec, scope.resources, limit=pool, vectors=release_vectors,
                    )
                except RepositoryUnavailable:
                    if self.retrieval.fallback is not None:
                        degraded = True
                        repo = self.retrieval.fallback
                        vec_hits = await repo.vector_search(
                            data.release, qvec, scope.resources, limit=pool, vectors=release_vectors,
                        )
                    else:
                        fallback_reason = 'vector_repo_unavailable'
            else:
                fallback_reason = emb_err
        else:
            fallback_reason = 'release_vectors_not_loaded'

        # Filter vector hits below semantic floor so out-of-scope queries do not force weak noise
        valid_vec_hits = [(nid, score) for nid, score in vec_hits if score >= policy.vector_threshold]
        has_vec = bool(vec_hits)

        # Semantic OOS gate: when real dense embeddings confirm NO node clears the semantic
        # threshold and there is no exact term/formula match, suppress stray CJK single-char BM25 noise.
        if has_vec and not valid_vec_hits and not exact_hits:
            return HybridSearchResult(
                release=data.release,
                status='insufficient_evidence',
                strategy='hybrid' if lex_hits else 'vector',
                backend=repo.name,
                degraded=degraded,
                cache_hit=cache_hit,
                fallback_reason=fallback_reason,
                candidates=[],
                sources=[],
                trace={
                    'lexical_hit_count': len(lex_hits),
                    'vector_raw_count': len(vec_hits),
                    'vector_above_threshold': 0,
                    'exact_matches': [],
                    'top_vector_score': round(vec_hits[0][1], 4) if vec_hits else None,
                    'oos_suppressed': True,
                },
            )

        lex_rank = {nid: (idx + 1, score) for idx, (nid, score) in enumerate(lex_hits) if nid in by_id}
        vec_rank = {nid: (idx + 1, score) for idx, (nid, score) in enumerate(valid_vec_hits) if nid in by_id}
        exact_set = set(exact_hits)

        candidate_ids = set(lex_rank) | set(vec_rank) | exact_set
        scored: list[HybridCandidate] = []
        for nid in candidate_ids:
            node = by_id.get(nid)
            if node is None:
                continue
            # Prefer non-Topic / non-BigIdea granular concepts slightly when tied, unless exact match
            score = 0.0
            l_rank, l_score = lex_rank.get(nid, (None, None))
            v_rank, v_score = vec_rank.get(nid, (None, None))
            if l_rank is not None:
                score += policy.lexical_weight / (policy.rrf_k + l_rank)
            if v_rank is not None:
                score += policy.vector_weight / (policy.rrf_k + v_rank)
            if nid in exact_set:
                score += policy.exact_boost
            if node.type in {'Topic', 'BigIdea'} and nid not in exact_set:
                score *= 0.92
            scored.append(HybridCandidate(
                node=node,
                rrf_score=round(score, 6),
                lexical_rank=l_rank,
                lexical_score=round(l_score, 4) if l_score is not None else None,
                vector_rank=v_rank,
                vector_score=round(v_score, 4) if v_score is not None else None,
            ))

        scored.sort(key=lambda item: (-item.rrf_score, -(item.vector_score or 0.0), item.node.id))
        top = scored[:limit]

        # Determine strategy & ambiguity status
        if has_vec and lex_hits:
            strategy: HybridStrategy = 'hybrid'
        elif has_vec:
            strategy = 'vector'
        else:
            strategy = 'lexical'

        if not top:
            status: HybridStatus = 'insufficient_evidence'
        elif len(top) >= 2:
            gap = top[0].rrf_score - top[1].rrf_score
            # If top-1 cleared BOTH lexical and vector or has an exact match, it is confident
            strong_top1 = (
                top[0].node.id in exact_set
                or (top[0].lexical_rank is not None and top[0].vector_rank is not None and gap >= policy.rrf_ambiguity_margin)
                or gap >= policy.rrf_ambiguity_margin * 1.5
            )
            if strong_top1:
                status = 'ok'
            elif top[0].vector_score is not None and top[1].vector_score is not None:
                status = 'ok' if (top[0].vector_score - top[1].vector_score) >= policy.vector_fallback_margin else 'ambiguous'
            else:
                status = 'ok' if gap >= policy.rrf_ambiguity_margin else 'ambiguous'
        else:
            status = 'ok'

        source_ids = {sid for item in top for sid in item.node.source_ids}
        sources = [src for src in data.sources if src.id in source_ids]
        return HybridSearchResult(
            release=data.release,
            status=status,
            strategy=strategy,
            backend=repo.name,
            degraded=degraded or (fallback_reason is not None and release_vectors is not None),
            cache_hit=cache_hit,
            fallback_reason=fallback_reason,
            candidates=top,
            sources=sources,
            trace={
                'lexical_hit_count': len(lex_hits),
                'vector_raw_count': len(vec_hits),
                'vector_above_threshold': len(valid_vec_hits),
                'exact_matches': exact_hits[:5],
                'top_vector_score': round(vec_hits[0][1], 4) if vec_hits else None,
            },
        )

    # ------------------------------------------------------------------
    # Strategy 2: Memory-Coupled Intent-Aware Subgraph Expansion
    # ------------------------------------------------------------------
    async def pedagogical_context(
        self,
        scope,
        node_id: str,
        *,
        intent: IntentKind = 'auto',
        learner_states=None,
    ) -> PedagogicalContext:
        if node_id not in scope.resources:
            raise ContentError('Node outside authorized curriculum scope')

        data = snapshot(self.retrieval.validate_scope(scope))
        by_id = {node.id: node for node in data.nodes if node.id in scope.resources}
        seed = by_id.get(node_id)
        if seed is None:
            raise ContentError('Seed node missing from release')

        # Precompute Topic ownership map (node_id -> topic_id) from BELONGS_TO edges
        topic_of: dict[str, str] = {}
        for rel in data.relations:
            if rel.type == 'BELONGS_TO' and rel.target in by_id and by_id[rel.target].type == 'Topic':
                topic_of[rel.source] = rel.target

        # 1. Multi-relation subgraph neighborhood via Neo4j (or JSON fallback)
        rel_types = [
            'PREREQUISITE_OF', 'REQUIRES_SKILL', 'CONTRASTED_WITH',
            'EQUIVALENT_ROUTE', 'TESTED_TOGETHER', 'BELONGS_TO', 'EXEMPLIFIES',
        ]
        _, repo, degraded, (_, local_edges) = await self._run_repo(
            scope, 'subgraph_neighbors', [node_id], rel_types, scope.resources,
            direction='both', hops=1, limit=48,
        )
        impact_map, _, impact_degraded = await self.downstream_impact_map(scope)
        degraded = degraded or impact_degraded

        prereq_edges = []
        skill_edges = []
        contrast_edges = []
        route_edges = []
        co_tested_edges = []
        big_idea_ids: list[str] = []

        for rel in local_edges:
            if rel.type == 'PREREQUISITE_OF' and rel.target == node_id and rel.source in by_id:
                prereq_edges.append((rel.source, rel))
            elif rel.type == 'REQUIRES_SKILL':
                other = rel.target if rel.source == node_id else rel.source
                if other in by_id and other != node_id:
                    skill_edges.append((other, rel))
            elif rel.type == 'CONTRASTED_WITH':
                other = rel.target if rel.source == node_id else rel.source
                if other in by_id and other != node_id:
                    contrast_edges.append((other, rel))
            elif rel.type == 'EQUIVALENT_ROUTE':
                other = rel.target if rel.source == node_id else rel.source
                if other in by_id and other != node_id:
                    route_edges.append((other, rel))
            elif rel.type == 'TESTED_TOGETHER':
                other = rel.target if rel.source == node_id else rel.source
                if other in by_id and other != node_id:
                    co_tested_edges.append((other, rel))
            elif rel.type == 'EXEMPLIFIES' and rel.source == node_id and rel.target in by_id:
                big_idea_ids.append(rel.target)

        # Deduplicate while preserving deterministic ordering
        prereq_edges.sort(key=lambda pair: (-impact_map.get(pair[0], 0), pair[0]))
        skill_edges.sort(key=lambda pair: pair[0])
        contrast_edges.sort(key=lambda pair: pair[0])
        route_edges.sort(key=lambda pair: pair[0])
        co_tested_edges.sort(key=lambda pair: pair[0])
        big_idea_ids = sorted(set(big_idea_ids))

        # 2. Long-Term Memory (M9) Coupling
        now = self.clock()
        actor = scope.identity.actor_id
        memory_views = {}
        student_brief: StudentMemoryBrief | None = None
        positive_transfers: list[PositiveTransferAnchor] = []
        bigidea_candidate_count = 0

        if learner_states is not None:
            local_mem_ids = sorted({
                node_id,
                *(nid for nid, _ in prereq_edges[:6]),
                *(nid for nid, _ in skill_edges[:4]),
                *(nid for nid, _ in contrast_edges[:6]),
            })
            views_list = await learner_states.read_many(actor, local_mem_ids)
            memory_views = {v.node_id: v for v in views_list}
            seed_view = memory_views.get(node_id)
            if seed_view is not None:
                student_brief = StudentMemoryBrief(
                    mastery_level=seed_view.mastery.level,
                    mastery_confidence=seed_view.mastery.confidence,
                    demonstrated_status=seed_view.demonstrated_status,
                    diagram_first=seed_view.preferences.diagram_first,
                    active_hypotheses=[h.explanation for h in seed_view.hypotheses[:3]],
                )

            # Personalized Cross-Chapter Positive Transfer (BigIdea x M9 Memory)
            seed_topic = topic_of.get(node_id)
            if hasattr(learner_states, 'observed_node_ids'):
                observed = set(await learner_states.observed_node_ids(actor))
            else:
                observed = set()

            if observed:
                try:
                    raw_peers = await repo.bigidea_peers(data.release, node_id, scope.resources)
                except RepositoryUnavailable:
                    raw_peers = (
                        await self.retrieval.fallback.bigidea_peers(data.release, node_id, scope.resources)
                        if self.retrieval.fallback is not None else []
                    )
                cross_chapter_peers: dict[str, list[str]] = defaultdict(list)
                for idea_node, peer_node, _, _ in raw_peers:
                    idea_id, peer_id = idea_node.id, peer_node.id
                    if peer_id not in observed or peer_id not in by_id:
                        continue
                    peer_topic = topic_of.get(peer_id)
                    # Strictly cross-chapter so analogies bridge to another mastered chapter
                    if seed_topic is not None and peer_topic == seed_topic:
                        continue
                    cross_chapter_peers[peer_id].append(idea_id)
                bigidea_candidate_count = len(cross_chapter_peers)

                if cross_chapter_peers:
                    peer_views = {
                        v.node_id: v
                        for v in await learner_states.read_many(actor, sorted(cross_chapter_peers))
                    }
                    ranked_transfers: list[tuple[int, int, PositiveTransferAnchor]] = []
                    for peer_id, idea_ids in cross_chapter_peers.items():
                        evidence_tag = _has_mastery_or_success(peer_views.get(peer_id))
                        if evidence_tag is None:
                            continue
                        peer_node = by_id[peer_id]
                        idea_node = by_id.get(sorted(idea_ids)[0])
                        if idea_node is None:
                            continue
                        peer_topic_id = topic_of.get(peer_id)
                        peer_topic_node = by_id.get(peer_topic_id) if peer_topic_id else None
                        topic_label = _node_label(peer_topic_node) if peer_topic_node else '其他章节'
                        idea_label = _node_label(idea_node)
                        peer_label = _node_label(peer_node)
                        anchor = PositiveTransferAnchor(
                            big_idea_id=idea_node.id,
                            big_idea_name=idea_node.name,
                            big_idea_zh_name=idea_node.zh_name,
                            peer_node_id=peer_node.id,
                            peer_name=peer_node.name,
                            peer_zh_name=peer_node.zh_name,
                            peer_topic_id=peer_topic_id,
                            peer_topic_name=peer_topic_node.zh_name or peer_topic_node.name if peer_topic_node else None,
                            student_evidence=evidence_tag,
                            analogy_hint=(
                                f'该学生已在「{topic_label}」中通过独立作答掌握了「{peer_label}」，'
                                f'与当前概念同属核心观念「{idea_label}」，可直接借用该熟悉概念做跨章类比迁移。'
                            ),
                        )
                        priority = 0 if evidence_tag == 'proficient' else 1
                        ranked_transfers.append((priority, -impact_map.get(peer_id, 0), anchor))
                    ranked_transfers.sort(key=lambda row: (row[0], row[1], row[2].peer_node_id))
                    positive_transfers = [row[2] for row in ranked_transfers[:3]]

        # 3. Intent-Aware Shaping & Caps
        seed_struggling = _is_struggling(memory_views.get(node_id))
        limits = {
            'explain': dict(pre=4, skill=2, contrast=4, route=2, co=2, transfer=3),
            'compare': dict(pre=2, skill=1, contrast=6, route=2, co=4, transfer=2),
            'solve': dict(pre=3, skill=4, contrast=3, route=4, co=4, transfer=2),
            'diagnose': dict(pre=6, skill=4, contrast=3, route=1, co=2, transfer=2),
            'auto': dict(pre=4, skill=3, contrast=4, route=3, co=3, transfer=3),
        }[intent]

        prereqs_out: list[PrerequisiteStatusItem] = []
        for pid, rel in prereq_edges[:limits['pre']]:
            pnode = by_id[pid]
            pview = memory_views.get(pid)
            prereqs_out.append(PrerequisiteStatusItem(
                node_id=pnode.id,
                name=pnode.name,
                zh_name=pnode.zh_name,
                type=pnode.type,
                relation_type=rel.type,
                note=rel.note,
                downstream_impact=impact_map.get(pid, 0),
                mastery_level=pview.mastery.level if pview else None,
                mastery_confidence=pview.mastery.confidence if pview else None,
                demonstrated_status=pview.demonstrated_status if pview else None,
                verified=_is_verified_success(pview, now) if pview else None,
            ))

        skills_out: list[PrerequisiteStatusItem] = []
        for sid, rel in skill_edges[:limits['skill']]:
            snode = by_id[sid]
            sview = memory_views.get(sid)
            skills_out.append(PrerequisiteStatusItem(
                node_id=snode.id,
                name=snode.name,
                zh_name=snode.zh_name,
                type=snode.type,
                relation_type=rel.type,
                note=rel.note,
                downstream_impact=impact_map.get(sid, 0),
                mastery_level=sview.mastery.level if sview else None,
                mastery_confidence=sview.mastery.confidence if sview else None,
                demonstrated_status=sview.demonstrated_status if sview else None,
                verified=_is_verified_success(sview, now) if sview else None,
            ))

        contrasts_out: list[ContrastItem] = []
        for cid, rel in contrast_edges:
            cnode = by_id[cid]
            cview = memory_views.get(cid)
            risk: Literal['high', 'normal'] = 'high' if (seed_struggling or _is_struggling(cview)) else 'normal'
            contrasts_out.append(ContrastItem(
                node_id=cnode.id,
                name=cnode.name,
                zh_name=cnode.zh_name,
                type=cnode.type,
                definition=cnode.definition,
                expression=cnode.expression,
                note=rel.note,
                risk_level=risk,
                peer_status=cview.demonstrated_status if cview else None,
            ))
        contrasts_out.sort(key=lambda item: (0 if item.risk_level == 'high' else 1, item.node_id))
        contrasts_out = contrasts_out[:limits['contrast']]

        routes_out = [
            RouteItem(
                node_id=by_id[rid].id,
                name=by_id[rid].name,
                zh_name=by_id[rid].zh_name,
                expression=by_id[rid].expression,
                conditions=by_id[rid].conditions,
                note=rel.note,
            )
            for rid, rel in route_edges[:limits['route']]
        ]

        co_tested_out = [
            CoTestedItem(
                node_id=by_id[tid].id,
                name=by_id[tid].name,
                zh_name=by_id[tid].zh_name,
                type=by_id[tid].type,
                note=rel.note,
            )
            for tid, rel in co_tested_edges[:limits['co']]
        ]

        # Collect citable sources for seed + surfaced edges/neighbors
        surfaced_node_ids = {
            node_id,
            *(item.node_id for item in prereqs_out),
            *(item.node_id for item in skills_out),
            *(item.node_id for item in contrasts_out),
            *(item.node_id for item in routes_out),
        }
        source_ids = {sid for nid in surfaced_node_ids for sid in by_id[nid].source_ids}
        for _, rel in [*prereq_edges[:limits['pre']], *contrast_edges[:limits['contrast']], *route_edges[:limits['route']]]:
            source_ids.update(rel.source_ids)
        sources = [src for src in data.sources if src.id in source_ids]

        seed_topic_id = topic_of.get(node_id)
        seed_topic_node = by_id.get(seed_topic_id) if seed_topic_id else None
        big_ideas_meta = [
            {'id': bid, 'name': by_id[bid].name, 'zh_name': by_id[bid].zh_name or by_id[bid].name}
            for bid in big_idea_ids if bid in by_id
        ]

        return PedagogicalContext(
            release=data.release,
            intent=intent,
            backend=repo.name,
            degraded=degraded,
            seed=seed,
            topic_id=seed_topic_id,
            topic_name=(seed_topic_node.zh_name or seed_topic_node.name) if seed_topic_node else None,
            big_ideas=big_ideas_meta,
            downstream_impact=impact_map.get(node_id, 0),
            prerequisites=prereqs_out,
            required_skills=skills_out,
            contrasts=contrasts_out,
            equivalent_routes=routes_out,
            co_tested=co_tested_out,
            positive_transfer_anchors=positive_transfers[:limits['transfer']],
            student_memory=student_brief,
            sources=sources,
            retrieval_trace={
                'strategy': 'memory_coupled_subgraph_expansion',
                'intent': intent,
                'memory_coupled': learner_states is not None,
                'bigidea_observed_cross_chapter_peers': bigidea_candidate_count,
                'positive_transfer_count': len(positive_transfers[:limits['transfer']]),
                'contrast_count': len(contrasts_out),
                'route_count': len(routes_out),
                'prereq_count': len(prereqs_out),
            },
        )

    # ------------------------------------------------------------------
    # Strategy 4: Graph-Guided Question Retrieval
    # ------------------------------------------------------------------
    async def recommend_next_question(
        self,
        scope,
        *,
        current_node_id: str | None,
        latest_verdict: Literal['correct', 'incorrect', 'unknown'] = 'unknown',
        candidates: list[QuestionCandidate],
        learner_states=None,
    ) -> NextQuestionRecommendation:
        if not candidates:
            return NextQuestionRecommendation(
                question_id=None,
                strategy='fallback',
                reason='当前题库中已没有未做的新题目。',
            )

        data = snapshot(self.retrieval.validate_scope(scope))
        by_id = {node.id: node for node in data.nodes if node.id in scope.resources}
        by_node: dict[str, list[QuestionCandidate]] = defaultdict(list)
        for cand in candidates:
            if cand.knowledge_node_id:
                by_node[cand.knowledge_node_id].append(cand)

        if not current_node_id or current_node_id not in by_id:
            pick = candidates[0]
            pnode = by_id.get(pick.knowledge_node_id or '')
            return NextQuestionRecommendation(
                question_id=pick.question_id,
                strategy='fallback',
                target_node_id=pick.knowledge_node_id,
                target_node_name=pnode.name if pnode else None,
                target_node_zh_name=pnode.zh_name if pnode else None,
                reason='为你挑选了一道未做过的新题继续练习。',
                backend=self.retrieval.repository.name,
            )

        rel_types = ['PREREQUISITE_OF', 'REQUIRES_SKILL', 'CONTRASTED_WITH', 'TESTED_TOGETHER', 'BELONGS_TO']
        _, repo, _, (_, edges) = await self._run_repo(
            scope, 'subgraph_neighbors', [current_node_id], rel_types, scope.resources,
            direction='both', hops=1, limit=48,
        )
        impact_map, _, _ = await self.downstream_impact_map(scope)

        prereq_ids: list[str] = []
        contrast_pairs: list[tuple[str, str | None]] = []
        co_tested_ids: list[str] = []
        current_topic_id: str | None = None

        for rel in edges:
            if rel.type == 'PREREQUISITE_OF' and rel.target == current_node_id and rel.source in by_id:
                prereq_ids.append(rel.source)
            elif rel.type == 'REQUIRES_SKILL':
                other = rel.target if rel.source == current_node_id else rel.source
                if other in by_id and other != current_node_id:
                    prereq_ids.append(other)
            elif rel.type == 'CONTRASTED_WITH':
                other = rel.target if rel.source == current_node_id else rel.source
                if other in by_id and other != current_node_id:
                    contrast_pairs.append((other, rel.note))
            elif rel.type == 'TESTED_TOGETHER':
                other = rel.target if rel.source == current_node_id else rel.source
                if other in by_id and other != current_node_id:
                    co_tested_ids.append(other)
            elif rel.type == 'BELONGS_TO' and rel.source == current_node_id and rel.target in by_id:
                current_topic_id = rel.target

        # Sort prerequisites by highest downstream bottleneck impact first
        prereq_ids = sorted(set(prereq_ids), key=lambda nid: (-impact_map.get(nid, 0), nid))
        contrast_pairs.sort(key=lambda pair: pair[0])
        co_tested_ids = sorted(set(co_tested_ids), key=lambda nid: (-impact_map.get(nid, 0), nid))

        now = self.clock()
        mem_views = {}
        if learner_states is not None:
            mem_ids = sorted({current_node_id, *prereq_ids, *(cid for cid, _ in contrast_pairs)})
            mem_views = {
                v.node_id: v
                for v in await learner_states.read_many(scope.identity.actor_id, mem_ids)
            }

        cur_node = by_id[current_node_id]
        cur_view = mem_views.get(current_node_id)
        unassisted_wins = (
            sum(1 for obs in cur_view.observations
                if obs.status == 'unassisted_success_observed' and obs.latest_verdict == 'correct')
            if cur_view else 0
        )

        def pick_from(node_id: str, prefer_harder: bool = False) -> QuestionCandidate | None:
            pool = by_node.get(node_id)
            if not pool:
                return None
            ordered = sorted(
                enumerate(pool),
                key=lambda pair: (-pair[1].difficulty if prefer_harder else pair[1].difficulty, pair[0]),
            )
            return ordered[0][1]

        def build(
            pick: QuestionCandidate,
            strategy: NextQuestionStrategy,
            reason: str,
            note: str | None = None,
        ) -> NextQuestionRecommendation:
            tnode = by_id.get(pick.knowledge_node_id or '')
            return NextQuestionRecommendation(
                question_id=pick.question_id,
                strategy=strategy,
                target_node_id=pick.knowledge_node_id,
                target_node_name=tnode.name if tnode else None,
                target_node_zh_name=tnode.zh_name if tnode else None,
                reason=reason,
                relation_note=note,
                backend=repo.name,
            )

        # Branch A: Wrong / Struggling -> repair unresolved prerequisite -> same-node variant -> contrast
        if latest_verdict == 'incorrect' or _is_struggling(cur_view):
            for pid in prereq_ids:
                if _is_verified_success(mem_views.get(pid), now):
                    continue
                pick = pick_from(pid, prefer_harder=False)
                if pick:
                    pnode = by_id[pid]
                    imp = impact_map.get(pid, 0)
                    suffix = f'（影响后续 {imp} 个知识点）' if imp > 1 else ''
                    return build(
                        pick,
                        'prerequisite_repair',
                        f'先巩固当前考点的关键前置瓶颈「{_node_label(pnode)}」{suffix}，再回来突破原考点。',
                    )
            pick = pick_from(current_node_id, prefer_harder=False)
            if pick:
                return build(
                    pick,
                    'same_node_variant',
                    f'换一道不同题干的同考点变式，重新巩固「{_node_label(cur_node)}」。',
                )
            for cid, note in contrast_pairs:
                pick = pick_from(cid, prefer_harder=False)
                if pick:
                    cnode = by_id[cid]
                    return build(
                        pick,
                        'contrast_discrimination',
                        f'通过易混淆对照考点「{_node_label(cnode)}」做对比辨析，帮你彻底分清边界。',
                        note=note,
                    )

        # Branch B: Correct -> verify same node (if <2 independent wins) -> contrast -> co-tested -> same chapter
        else:
            if unassisted_wins < 2:
                pick = pick_from(current_node_id, prefer_harder=True)
                if pick:
                    return build(
                        pick,
                        'same_node_verification',
                        f'再做一道新变式检验「{_node_label(cur_node)}」，确认不是单次蒙对。',
                    )
            # Prioritize contrast peers that haven't been independently mastered yet
            ordered_contrasts = sorted(
                contrast_pairs,
                key=lambda pair: (1 if _is_verified_success(mem_views.get(pair[0]), now) else 0, pair[0]),
            )
            for cid, note in ordered_contrasts:
                pick = pick_from(cid, prefer_harder=False)
                if pick:
                    cnode = by_id[cid]
                    return build(
                        pick,
                        'contrast_discrimination',
                        f'趁热打铁对比易混淆概念「{_node_label(cnode)}」，检验你对核心区分轴的把握。',
                        note=note,
                    )
            for tid in co_tested_ids:
                pick = pick_from(tid, prefer_harder=False)
                if pick:
                    tnode = by_id[tid]
                    return build(
                        pick,
                        'co_tested_synthesis',
                        f'进阶到常与「{_node_label(cur_node)}」综合考查的关联考点「{_node_label(tnode)}」。',
                    )
            # Still another unseen question on the same node?
            pick = pick_from(current_node_id, prefer_harder=True)
            if pick:
                return build(
                    pick,
                    'same_node_variant',
                    f'继续用新变式拓展「{_node_label(cur_node)}」的题型覆盖。',
                )

        # Same-chapter progression (BELONGS_TO -> same Topic)
        if current_topic_id:
            topic_members = {
                rel.source for rel in data.relations
                if rel.type == 'BELONGS_TO' and rel.target == current_topic_id and rel.source in by_node
            }
            for nid in sorted(topic_members, key=lambda n: (-impact_map.get(n, 0), n)):
                pick = pick_from(nid, prefer_harder=False)
                if pick:
                    tnode = by_id[nid]
                    topic_node = by_id.get(current_topic_id)
                    tlabel = _node_label(topic_node) if topic_node else '当前章节'
                    return build(
                        pick,
                        'same_topic_progression',
                        f'继续推进「{tlabel}」的下一关联考点「{_node_label(tnode)}」。',
                    )

        pick = candidates[0]
        pnode = by_id.get(pick.knowledge_node_id or '')
        return build(
            pick,
            'fallback',
            f'当前章节周边题已练完，为你推荐新考点「{_node_label(pnode)}」。' if pnode else '为你推荐一道新的未做题目。',
        )
