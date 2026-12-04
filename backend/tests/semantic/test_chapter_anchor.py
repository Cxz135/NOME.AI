"""Chapter anchors against the admitted 1.1.0 course, without a live provider."""
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch
import json
import math
import unittest

import httpx

from agent_runtime.contracts import ChatSessionHeader
from agent_runtime.tool_runtime import Scope
from curriculum.embedding import EmbeddingBudget, EmbeddingGateway, EmbeddingLedger
from curriculum.releases import ReleaseCatalog
from curriculum.repositories import JsonRepository
from curriculum.retrieval import CurriculumRetrieval
from curriculum.semantic_anchor import AnchorPolicy, AnchorRetrieval, rank_anchors
from curriculum.validation import ContentError, snapshot, text_hash
from curriculum.vector_index import VectorIndexStore
from tutor_app.semantic_entry import configure_anchor


PACK = Path(__file__).resolve().parents[2] / 'curriculum_packages' / 'electric-fields-demo'
DIAGRAM = 'determine-force-direction-from-field-lines'
TANGENT = 'read-electric-field-line-direction'
QUESTION = '电场线的切线与箭头'


class LocalReviewRetrieval(CurriculumRetrieval):
    def validate_scope(self, scope):
        # Catalog still verifies package bytes and receipts. Activation parity
        # with actual Neo4j remains covered by the curriculum integration suite.
        return self.catalog.resolve(scope.content_release)


class ChapterAnchorTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        catalog = ReleaseCatalog(self.root / 'releases.sqlite')
        self.ref = catalog.publish((PACK / '1.1.0.json').read_text())
        self.old_ref = catalog.publish((PACK / '1.0.0.json').read_text())
        self.retrieval = LocalReviewRetrieval(catalog, JsonRepository(catalog))
        self.data = snapshot(catalog.resolve(self.ref))
        self.scope = Scope(ChatSessionHeader(
            session_id='anchor-turn', actor_id='student', conversation_id='conversation'),
            frozenset(n.id for n in self.data.nodes), content_release=self.ref)

    def test_scored_candidates_apply_individual_threshold_and_access(self):
        vectors = {n.id: [0.0, 1.0] for n in self.data.nodes}
        vectors[DIAGRAM] = [0.9, math.sqrt(0.19)]
        vectors[TANGENT] = [0.53, math.sqrt(1 - 0.53 ** 2)]
        vectors['e-f-q'] = [1.0, 0.0]  # Strongest match is outside the student's scope.
        result = rank_anchors(self.data, QUESTION, {DIAGRAM, TANGENT}, vectors=vectors,
                              query_vector=[1.0, 0.0], policy=AnchorPolicy(dense_threshold=0.55))
        self.assertEqual((result.status, result.strategy), ('ok', 'dense'))
        self.assertEqual([node for node, _ in result.candidates], [DIAGRAM])
        self.assertNotIn('e-f-q', dict(result.ranked))
        ambiguous = rank_anchors(self.data, QUESTION, {DIAGRAM, TANGENT}, vectors=vectors,
                                  query_vector=[1.0, 0.0], policy=AnchorPolicy(ambiguity_margin=0.4))
        self.assertEqual(ambiguous.status, 'ambiguous')
        self.assertEqual([node for node, _ in ambiguous.candidates], [DIAGRAM, TANGENT])

    async def test_frozen_runtime_counterexample_prevents_normal_activation(self):
        # The retrieval-only policy passed its key cases. The recorded runtime
        # counterexample must still prevent the application from opening Qwen.
        with patch.dict('os.environ', {'TUTOR_SEMANTIC_ANCHOR': 'on'}):
            result = await configure_anchor(self.retrieval, self.ref, SimpleNamespace(providers={'qwen': object()}))
        self.assertEqual(result, (None, None))

    async def prep_index(self, *, requests=2, fail_mode=None):
        calls = []

        async def provider(request):
            body = json.loads(request.content)
            items = body['input']
            calls.append(items)
            if items == [QUESTION] and fail_mode == 'transport':
                raise httpx.ConnectError('offline fixture', request=request)
            size = 1 if items == [QUESTION] and fail_mode == 'dimension' else 1024
            vector = [1.0] + [0.0] * (size - 1)
            return httpx.Response(200, json={'data': [{'index': i, 'embedding': vector}
                                                     for i in range(len(items))]})

        client = httpx.AsyncClient(transport=httpx.MockTransport(provider))
        self.addAsyncCleanup(client.aclose)
        ledger = EmbeddingLedger(self.root / 'ledger.sqlite', EmbeddingBudget(requests=requests))
        gateway = EmbeddingGateway(SimpleNamespace(
            embeddings_url='https://offline.invalid/embeddings', api_key='not-a-secret'), ledger, client=client)
        indexes = VectorIndexStore(self.root / 'indexes.sqlite')
        index_id = await indexes.build(self.data, gateway)
        anchors = AnchorRetrieval(self.retrieval, gateway=gateway, indexes=indexes, index_id=index_id)
        return anchors, ledger, calls

    async def test_transport_failure_uses_same_edition_and_redacts_the_query_from_receipt(self):
        anchors, ledger, calls = await self.prep_index(fail_mode='transport')
        requested = replace(self.scope, resources=frozenset({TANGENT}))
        result = await anchors.search(requested, QUESTION)
        self.assertEqual((result.release, result.strategy, result.fallback_reason, result.degraded),
                         (self.ref, 'lexical', 'embedding_unavailable', True))
        self.assertEqual([candidate.node.id for candidate in result.candidates], [TANGENT])
        self.assertEqual(result.query_hash, text_hash(QUESTION))
        self.assertEqual(result.policy_hash, anchors.fingerprint())
        self.assertNotIn('query', result.model_dump())
        self.assertEqual(len(calls), 2)
        self.assertEqual(ledger.report()[-1]['status'], 'failed')

    async def test_budget_exhaustion_and_wrong_edition_are_different_outcomes(self):
        anchors, ledger, calls = await self.prep_index(requests=1)
        result = await anchors.search(self.scope, QUESTION)
        self.assertEqual(result.fallback_reason, 'embedding_budget_exhausted')
        self.assertEqual(len(ledger.report()), 1)
        self.assertEqual(len(calls), 1)
        with self.assertRaisesRegex(ContentError, 'Vector index identity mismatch'):
            await anchors.search(replace(self.scope, content_release=self.old_ref), QUESTION)
        self.assertEqual(len(calls), 1)

    async def test_invalid_response_does_not_hide_as_lexical(self):
        anchors, _, calls = await self.prep_index(fail_mode='dimension')
        with self.assertRaisesRegex(ContentError, 'Invalid embedding response'):
            await anchors.search(self.scope, QUESTION)
        self.assertEqual(len(calls), 2)

    async def test_unconfigured_search_is_explicitly_lexical(self):
        anchors = AnchorRetrieval(self.retrieval)
        result = await anchors.search(self.scope, 'zzglorp')
        self.assertEqual((result.status, result.candidates, result.sources),
                         ('insufficient_evidence', [], []))
        self.assertEqual((result.strategy, result.fallback_reason, result.index_id),
                         ('lexical', 'semantic_not_configured', None))
        with self.assertRaisesRegex(ContentError, 'Invalid chapter anchor query'):
            await anchors.search(self.scope, '龘' * 501)
