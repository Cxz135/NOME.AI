"""Unit tests for all 4 memory-coupled graph retrieval strategies on as-physics@2.0.0."""
from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest

from agent_runtime.contracts import ChatSessionHeader
from agent_runtime.tool_runtime import Scope
from curriculum.graph_rag import HybridGraphRetriever, HybridPolicy, QuestionCandidate
from curriculum.releases import ReleaseCatalog
from curriculum.repositories import JsonRepository
from curriculum.retrieval import CurriculumRetrieval
from learner_state.contracts import EpisodeObservation, MasteryState, TeachingPreferences
from learner_state.projector import LearnerStateProjector
from tutor_app.learning_path import LearningPathService


ROOT = Path(__file__).resolve().parents[2]
PKG_PATH = ROOT / 'curriculum_packages/as-physics/2.0.0.json'


class LocalRetrieval(CurriculumRetrieval):
    def validate_scope(self, scope):
        return self.catalog.resolve(scope.content_release)


class FakeMemoryStore:
    """In-memory M9 learner state stub supporting observed_node_ids + read_many."""

    def __init__(self):
        self._overrides: dict[str, dict] = {}
        self.projector = LearnerStateProjector()

    def set_node(self, node_id: str, *, status: str, level: str = 'practicing',
                 confidence: str = 'limited', observations: list[EpisodeObservation] | None = None,
                 diagram_first: bool = False):
        self._overrides[node_id] = dict(
            status=status, level=level, confidence=confidence,
            observations=observations or [], diagram_first=diagram_first,
        )

    async def observed_node_ids(self, student_id: str) -> list[str]:
        return sorted(self._overrides)

    async def read_many(self, student_id: str, node_ids, *, as_of=None):
        now = as_of or datetime.now(timezone.utc)
        out = []
        for nid in sorted(set(node_ids)):
            base = self.projector.build(student_id, nid, (), as_of=now)
            ov = self._overrides.get(nid)
            if ov:
                obs = ov['observations']
                mastery = MasteryState(
                    level=ov['level'],
                    score=80 if ov['level'] == 'proficient' else None,
                    confidence=ov['confidence'],
                    reason_codes=['independent_successes'] if ov['level'] == 'proficient' else ['insufficient_assessments'],
                    evidence_episode_ids=[o.episode_id for o in obs],
                    next_probe_question_id=None,
                )
                base = base.model_copy(update={
                    'demonstrated_status': ov['status'],
                    'observations': obs,
                    'mastery': mastery,
                    'preferences': TeachingPreferences(diagram_first=ov['diagram_first']),
                })
            out.append(base)
        return out

    async def read(self, student_id: str, node_id: str, *, as_of=None):
        return (await self.read_many(student_id, [node_id], as_of=as_of))[0]


def _make_obs(ep_id: str, q_id: str, status: str, verdict: str) -> EpisodeObservation:
    now = datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')
    return EpisodeObservation(
        episode_id=ep_id,
        question_id=q_id,
        content_version='0' * 64,
        family_id=None,
        source_event_ids=[f'episode:{ep_id}:1', f'episode:{ep_id}:2'],
        started_at=now,
        observed_at=now,
        status=status,
        original_status=status,
        first_verdict=verdict,
        latest_verdict=verdict,
        new_content=True,
    )


class FakeEmbeddingGateway:
    def __init__(self, mapping: dict[str, list[float]], *, fail: bool = False):
        self.mapping = mapping
        self.fail = fail
        self.calls = 0
        self.profile = SimpleNamespace(wire=lambda: {'model': 'fake-v3', 'endpoint_hash': 'h'})

    async def embed(self, texts):
        self.calls += 1
        if self.fail:
            raise RuntimeError('upstream timeout')
        return [self.mapping.get(t, [0.0, 0.0, 1.0]) for t in texts]


class GraphRagStrategiesTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        catalog = ReleaseCatalog(Path(tmp.name) / 'releases.sqlite')
        self.ref = catalog.publish(PKG_PATH.read_text(encoding='utf-8'))
        self.retrieval = LocalRetrieval(catalog, JsonRepository(catalog))
        bundle = catalog.resolve(self.ref)
        self.nodes = frozenset(n.id for n in bundle.nodes)
        self.identity = ChatSessionHeader(session_id='s1', actor_id='student-1', conversation_id='c1')
        self.scope = Scope(self.identity, self.nodes, content_release=self.ref)

    async def test_strategy1_hybrid_rrf_rescues_formula_and_caches_query(self):
        # Craft tiny 3D vectors where 'F = qE' aligns strongly with e-f-q & electric-force-on-charge
        vectors = {
            'e-f-q': [1.0, 0.0, 0.0],
            'electric-force-on-charge': [0.92, 0.39, 0.0],
            'f-mg': [0.1, 0.99, 0.0],
        }
        gateway = FakeEmbeddingGateway({'F = qE': [1.0, 0.0, 0.0], '今天天气如何': [0.0, 0.0, 1.0]})
        rag = HybridGraphRetriever(
            self.retrieval,
            vectors_by_release={self.ref.manifest_hash: vectors},
            embedding_gateway=gateway,
        )

        # 1. Hybrid RRF boosts e-f-q to #1 for rearranged formula 'F = qE'
        res = await rag.hybrid_search(self.scope, 'F = qE', limit=4)
        self.assertEqual(res.strategy, 'hybrid')
        self.assertFalse(res.cache_hit)
        self.assertEqual(res.candidates[0].node.id, 'e-f-q')
        self.assertIsNotNone(res.candidates[0].vector_rank)
        self.assertTrue(len(res.sources) > 0)

        # 2. Second identical query hits in-memory LRU cache (zero extra gateway calls)
        res2 = await rag.hybrid_search(self.scope, 'F = qE', limit=4)
        self.assertTrue(res2.cache_hit)
        self.assertEqual(gateway.calls, 1)

        # 3. Out-of-scope query yields insufficient_evidence
        oos = await rag.hybrid_search(self.scope, '今天天气如何', limit=4)
        self.assertEqual(oos.status, 'insufficient_evidence')
        self.assertEqual(oos.candidates, [])

        # 4. Gateway failure gracefully degrades to lexical
        failing = HybridGraphRetriever(
            self.retrieval,
            vectors_by_release={self.ref.manifest_hash: vectors},
            embedding_gateway=FakeEmbeddingGateway({}, fail=True),
        )
        deg = await failing.hybrid_search(self.scope, 'd sinθ = nλ', limit=3)
        self.assertEqual(deg.strategy, 'lexical')
        self.assertTrue(deg.degraded)
        self.assertEqual(deg.candidates[0].node.id, 'diffraction-grating-formula')

    async def test_strategy2_memory_coupled_contrasts_routes_and_positive_transfer(self):
        rag = HybridGraphRetriever(self.retrieval)
        memory = FakeMemoryStore()
        # Student A mastered Energy Conservation (Ch05), and struggled on transverse-wave (Ch07)
        memory.set_node(
            'principle-of-conservation-of-energy',
            status='unassisted_success_observed',
            level='proficient',
            confidence='current',
            observations=[_make_obs('ep-e1', 'q-e1', 'unassisted_success_observed', 'correct')],
        )
        memory.set_node(
            'transverse-wave',
            status='incorrect_observed',
            level='practicing',
            confidence='limited',
            observations=[_make_obs('ep-w1', 'q-w1', 'incorrect_observed', 'incorrect')],
            diagram_first=True,
        )

        # 1. Cross-chapter BigIdea positive transfer: Ch09 Kirchhoff's 2nd law -> Ch05 Energy Conservation!
        ctx_k2 = await rag.pedagogical_context(
            self.scope, 'kirchhoffs-second-law', intent='explain', learner_states=memory,
        )
        self.assertEqual(ctx_k2.topic_id, 'topic-ch10')
        self.assertTrue(any(a.peer_node_id == 'principle-of-conservation-of-energy' for a in ctx_k2.positive_transfer_anchors))
        anchor = next(a for a in ctx_k2.positive_transfer_anchors if a.peer_node_id == 'principle-of-conservation-of-energy')
        self.assertEqual(anchor.big_idea_id, 'bigidea-conservation')
        self.assertEqual(anchor.peer_topic_id, 'topic-ch05')
        self.assertIn('能量守恒', anchor.analogy_hint)

        # 2. Zero hallucination: fresh student with no mastered cross-chapter nodes gets NO transfer anchors
        empty_mem = FakeMemoryStore()
        ctx_empty = await rag.pedagogical_context(
            self.scope, 'kirchhoffs-second-law', intent='explain', learner_states=empty_mem,
        )
        self.assertEqual(ctx_empty.positive_transfer_anchors, [])

        # 3. Contrast risk escalation + distinction axis note on transverse-wave
        ctx_wave = await rag.pedagogical_context(
            self.scope, 'transverse-wave', intent='compare', learner_states=memory,
        )
        self.assertTrue(ctx_wave.student_memory.diagram_first)
        long_contrast = next(c for c in ctx_wave.contrasts if c.node_id == 'longitudinal-wave')
        self.assertEqual(long_contrast.risk_level, 'high')
        self.assertIn('区分轴', long_contrast.note or '')

        # 4. Equivalent route & formula conditions on suvat-equations (intent='solve')
        ctx_suvat = await rag.pedagogical_context(
            self.scope, 'suvat-equations', intent='solve', learner_states=memory,
        )
        self.assertTrue(any(r.node_id == 'principle-of-conservation-of-energy' for r in ctx_suvat.equivalent_routes))
        self.assertIn('匀变速', ctx_suvat.seed.conditions or '')

    async def test_strategy3_bottleneck_frontier_and_two_level_map(self):
        rag = HybridGraphRetriever(self.retrieval)
        memory = FakeMemoryStore()
        impact_map, _, _ = await rag.downstream_impact_map(self.scope)
        # Student struggled on kinetic-energy-formula (depends on suvat-equations, newtons-second-law, kinetic-energy)
        memory.set_node(
            'kinetic-energy-formula',
            status='incorrect_observed',
            level='practicing',
            confidence='limited',
            observations=[_make_obs('ep-ke1', 'q-ke-1', 'incorrect_observed', 'incorrect')],
        )
        paths = LearningPathService(self.retrieval, memory, hybrid_retriever=rag)
        direct_prereqs = ['suvat-equations', 'newtons-second-law', 'kinetic-energy']
        expected_top = sorted(direct_prereqs, key=lambda nid: (-impact_map.get(nid, 0), nid))[0]
        avail_by_node = {
            'suvat-equations': ['q-suvat-1'],
            'newtons-second-law': ['q-n2-1'],
            'kinetic-energy': ['q-ke-concept-1'],
            'kinetic-energy-formula': ['q-ke-2'],
        }
        all_avail = [qid for qids in avail_by_node.values() for qid in qids]

        # Step 1: Highest downstream bottleneck prerequisite is probed first!
        plan1 = await paths.read(
            self.scope, 'kinetic-energy-formula',
            available_question_ids=all_avail,
            available_by_node=avail_by_node,
        )
        self.assertEqual(plan1.recommendation.action, 'probe_prerequisite')
        self.assertEqual(plan1.recommendation.node_id, expected_top)
        self.assertEqual(plan1.recommendation.question_id, avail_by_node[expected_top][0])

        # Step 2: Once ALL direct prerequisites are verified by fresh independent success, returns to probe_target!
        for pid in direct_prereqs:
            memory.set_node(
                pid,
                status='unassisted_success_observed',
                level='practicing',
                confidence='limited',
                observations=[_make_obs(f'ep-{pid}', avail_by_node[pid][0], 'unassisted_success_observed', 'correct')],
            )
        plan2 = await paths.read(
            self.scope, 'kinetic-energy-formula',
            available_question_ids=all_avail,
            available_by_node=avail_by_node,
        )
        self.assertEqual(plan2.recommendation.action, 'probe_target')
        self.assertEqual(plan2.recommendation.node_id, 'kinetic-energy-formula')
        self.assertEqual(plan2.recommendation.question_id, 'q-ke-2')

        # Step 3: 2-level map API returns 11 chapters & 6 big ideas + topic/bigIdea subgraph filters
        full_map = await paths.chapter(self.scope, available_by_node=avail_by_node)
        self.assertEqual(len(full_map.chapters), 11)
        self.assertEqual(len(full_map.big_ideas), 6)
        self.assertEqual(len(full_map.nodes), 268)

        ch10_map = await paths.chapter(self.scope, topic_id='topic-ch10', available_by_node=avail_by_node)
        self.assertEqual(ch10_map.filter_topic_id, 'topic-ch10')
        self.assertGreater(len(ch10_map.nodes), 10)
        self.assertLess(len(ch10_map.nodes), 60)
        self.assertTrue(any(n.id == 'kirchhoffs-second-law' and not n.is_external for n in ch10_map.nodes))

        cons_map = await paths.chapter(self.scope, big_idea_id='bigidea-conservation', available_by_node=avail_by_node)
        self.assertEqual(cons_map.filter_big_idea_id, 'bigidea-conservation')
        self.assertTrue(any(n.id == 'kirchhoffs-second-law' for n in cons_map.nodes))
        self.assertTrue(any(n.id == 'principle-of-conservation-of-energy' for n in cons_map.nodes))

    async def test_strategy4_graph_guided_next_question_retrieval(self):
        rag = HybridGraphRetriever(self.retrieval)
        memory = FakeMemoryStore()
        candidates = [
            QuestionCandidate(question_id='q-k2-1', knowledge_node_id='kirchhoffs-second-law', difficulty=2),
            QuestionCandidate(question_id='q-series-2', knowledge_node_id='series-circuit', difficulty=2),
            QuestionCandidate(question_id='q-tw-2', knowledge_node_id='transverse-wave', difficulty=2),
            QuestionCandidate(question_id='q-lw-1', knowledge_node_id='longitudinal-wave', difficulty=2),
            QuestionCandidate(question_id='q-pol-1', knowledge_node_id='polarisation', difficulty=2),
        ]

        # 1. Incorrect on series-circuit -> prerequisite repair on kirchhoffs-second-law (impact=10)
        rec_wrong = await rag.recommend_next_question(
            self.scope,
            current_node_id='series-circuit',
            latest_verdict='incorrect',
            candidates=candidates,
            learner_states=memory,
        )
        self.assertEqual(rec_wrong.strategy, 'prerequisite_repair')
        self.assertEqual(rec_wrong.question_id, 'q-k2-1')

        # 2. First correct on transverse-wave (<2 wins) -> same_node_verification
        memory.set_node(
            'transverse-wave',
            status='unassisted_success_observed',
            observations=[_make_obs('ep-tw1', 'q-tw-1', 'unassisted_success_observed', 'correct')],
        )
        rec_verify = await rag.recommend_next_question(
            self.scope,
            current_node_id='transverse-wave',
            latest_verdict='correct',
            candidates=candidates,
            learner_states=memory,
        )
        self.assertEqual(rec_verify.strategy, 'same_node_verification')
        self.assertEqual(rec_verify.question_id, 'q-tw-2')

        # 3. After 2 independent wins on transverse-wave -> contrast_discrimination (longitudinal-wave with 区分轴!)
        memory.set_node(
            'transverse-wave',
            status='unassisted_success_observed',
            observations=[
                _make_obs('ep-tw1', 'q-tw-1', 'unassisted_success_observed', 'correct'),
                _make_obs('ep-tw2', 'q-tw-2', 'unassisted_success_observed', 'correct'),
            ],
        )
        rec_contrast = await rag.recommend_next_question(
            self.scope,
            current_node_id='transverse-wave',
            latest_verdict='correct',
            candidates=[c for c in candidates if c.question_id != 'q-tw-2'],
            learner_states=memory,
        )
        self.assertEqual(rec_contrast.strategy, 'contrast_discrimination')
        self.assertEqual(rec_contrast.question_id, 'q-lw-1')
        self.assertIn('区分轴', rec_contrast.relation_note or '')


if __name__ == '__main__':
    unittest.main()
