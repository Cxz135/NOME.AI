"""Drive the actual journal and tools with an isolated, scripted provider."""
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from uuid import uuid4

import httpx

from chat_provider_fixture import chat_reply
from curriculum.releases import ReleaseCatalog
from curriculum.repositories import JsonRepository
from curriculum.retrieval import CurriculumRetrieval
from learner_state.contracts import Hypothesis, TeachingPreferences
from learner_state.projector import LearnerStateProjector
from tutor_app.chat import ChatService, MEMORY_ANSWER_TOOL
from tutor_app.chat_contracts import ChatRequest
from tutor_app.service import ROOT
from tutor_app.storage import TutorStorage


class LocalReviewedRetrieval(CurriculumRetrieval):
    """The real release bytes, without repeating Neo4j activation in a unit suite."""

    def validate_scope(self, scope):
        return self.catalog.resolve(scope.content_release)


class MemoryProbe:
    """Expose query counts and deliberate fresh view versions to Chat."""

    def __init__(self):
        self.queries = []
        self.preferences = TeachingPreferences()
        self.hypotheses = []
        self.version = 'a' * 64

    async def read(self, actor, node):
        from datetime import datetime, timezone
        self.queries.append(('tool', actor, node))
        view = LearnerStateProjector().build(actor, node, (), as_of=datetime.now(timezone.utc))
        return view.model_copy(update={'preferences': self.preferences, 'view_version': self.version,
                                       'hypotheses': self.hypotheses})

    async def read_many(self, actor, nodes):
        self.queries.append(('revalidate', actor, set(nodes)))
        return [await self.read(actor, node) for node in nodes]


class ChatMemoryTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.store = TutorStorage(self.root)
        catalog = ReleaseCatalog(self.root / 'release.sqlite')
        self.legacy = catalog.publish((ROOT / 'curriculum_packages/electric-fields-demo/1.0.0.json').read_text())
        self.current = catalog.publish((ROOT / 'curriculum_packages/electric-fields-demo/1.1.0.json').read_text())
        self.retrieval = LocalReviewedRetrieval(catalog, JsonRepository(catalog))
        self.memory = MemoryProbe()
        self.sent = []
        self.provider = SimpleNamespace(default_model='offline', chat_url='https://fixture.invalid/chat')
        self.client = httpx.AsyncClient(transport=httpx.MockTransport(self.respond))
        self.addAsyncCleanup(self.client.aclose)
        self.service = self.rebuild()

    def rebuild(self, *, memory=True, upgraded=False):
        return ChatService(self.store, self.retrieval, self.provider, self.client,
                           learner_states=self.memory if memory else None,
                           content_release=self.current if upgraded else self.legacy,
                           legacy_release=self.legacy if upgraded else None)

    async def respond(self, request):
        body = json.loads(request.content)
        self.sent.append(body)
        offered = {tool['function']['name'] for tool in body['tools']}

        def call(name, args, suffix=''):
            return {'id': 'call-' + suffix, 'type': 'function',
                    'function': {'name': name, 'arguments': json.dumps(args)}}

        calls, content, finish = await chat_reply(body['messages'], call,
                                                 memory_enabled=MEMORY_ANSWER_TOOL in offered)
        return httpx.Response(200, json={
            'id': str(uuid4()), 'model': body['model'], 'choices': [{
                'index': 0, 'finish_reason': finish,
                'message': {'role': 'assistant', 'content': content, 'tool_calls': calls},
            }],
        })

    async def execute(self, message, *, conversation='chat', operation=None, turn=None, reply=None):
        operation = operation or str(uuid4())
        request = ChatRequest.model_validate({
            'operationId': operation, 'conversationId': conversation, 'studentId': 'learner',
            'turnId': turn or operation, 'message': message, 'attachments': [],
            **({'reply': reply} if reply else {}),
        })
        await self.service.submit(request)
        task = self.service.tasks.get(operation)
        if task:
            await task
        return await self.service.status('learner', operation)

    async def test_reads_only_on_demand_and_drops_stale_memory_from_following_prompt(self):
        basic = await self.execute('电场方向怎么定义？')
        self.assertEqual(basic['status'], 'completed')
        self.assertNotIn('memoryRefs', basic['answer'])
        self.assertEqual(self.memory.queries, [])

        personalized = await self.execute('请按我的偏好解释这个知识点')
        self.assertEqual(personalized['status'], 'completed')
        self.assertEqual(personalized['answer']['memoryRefs'][0]['viewVersion'], self.memory.version)
        self.assertTrue(self.memory.queries)
        self.memory.preferences = TeachingPreferences(diagram_first=True)
        self.memory.version = 'b' * 64
        self.memory.queries.clear()
        start = len(self.sent)
        fresh = await self.execute('请按我的偏好解释这个知识点')
        first_request = self.sent[start]['messages']
        self.assertIn('电场方向怎么定义？', json.dumps(first_request, ensure_ascii=False))
        self.assertNotIn('a' * 64, json.dumps(first_request, ensure_ascii=False))
        self.assertEqual(fresh['answer']['memoryRefs'][0]['viewVersion'], 'b' * 64)
        self.assertTrue(fresh['answer']['content'].startswith('先画出电场箭头'))

    async def test_memory_draft_is_only_a_quote_bound_to_this_turn(self):
        draft = await self.execute('以后先让我画图，再给公式。')
        self.assertEqual(draft['answer']['memoryDraft'], {'kind': 'diagram_first', 'quote': '以后先让我画图'})
        self.assertFalse(self.memory.preferences.diagram_first)
        denied = await self.execute('forge-memory')
        self.assertNotEqual(denied['status'], 'completed')
        self.assertNotIn('answer', denied)

    async def test_waiting_before_upgrade_uses_old_policy(self):
        self.service = self.rebuild(memory=False)
        waiting = await self.execute('ask-first', operation='old-wait')
        self.assertEqual(waiting['status'], 'waiting')
        self.service = self.rebuild(upgraded=True)
        interrupt = waiting['waiting']
        resumed = await self.execute('我想先看受力方向', operation='old-reply', turn='old-wait', reply={
            'interrupt_id': interrupt['interruptId'], 'version': interrupt['version'],
            'reply_id': 'old-reply', 'action': 'answer', 'text': '我想先看受力方向',
        })
        self.assertEqual(resumed['status'], 'completed')
        self.assertNotIn('memoryRefs', resumed['answer'])
        self.assertEqual(self.memory.queries, [])
        self.assertNotIn('contentRelease', self.store.get('old-reply')[0])
        continued = await self.execute('电场方向怎么定义？', operation='after-upgrade')
        self.assertEqual(continued['status'], 'completed')
        self.assertEqual(self.store.get('after-upgrade')[0]['contentRelease'], self.current.model_dump())

    async def test_correction_proposes_only_the_observed_hypothesis_revision(self):
        source_id = 'episode:practice-first-question:3'
        self.memory.hypotheses = [Hypothesis(
            inference_id='uncertain-direction', node_id='determine-electric-force-direction',
            revision=2, status='candidate', explanation='可能混淆速度和力的方向。',
            source_event_ids=[source_id],
        )]
        message = '更正这条错因：只是看反了箭头'
        result = await self.execute(message)
        self.assertEqual(result['answer']['memoryDraft'], {
            'kind':'correct_hypothesis', 'quote':message, 'node_id':'determine-electric-force-direction',
            'inference_id':'uncertain-direction', 'expected_revision':2,
        })
        self.assertEqual(self.memory.hypotheses[0].status, 'candidate')
