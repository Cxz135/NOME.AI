import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from uuid import uuid4

import httpx

from chat_provider_fixture import chat_reply
from curriculum.releases import ReleaseCatalog
from tutor_app.chat import ChatService
from tutor_app.chat_contracts import ChatRequest
from tutor_app.service import ROOT
from tutor_app.storage import TutorStorage


class ChatRecoveryTests(unittest.IsolatedAsyncioTestCase):
    async def test_durable_job_without_consumed_resume_can_restore_original_wait(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        store = TutorStorage(root)
        catalog = ReleaseCatalog(root / 'release.sqlite')
        release = catalog.publish((ROOT / 'curriculum_packages/electric-fields-demo/1.0.0.json').read_text())
        # This fault stops at the ask_student barrier, before any graph call.
        # Graph activation and tool responses are checked by the HTTP suite.
        retrieval = SimpleNamespace(validate_scope=lambda scope: catalog.resolve(scope.content_release))
        request_count = 0

        async def respond(request):
            nonlocal request_count
            request_count += 1
            body = json.loads(request.content)

            def call(name, args, suffix=''):
                return {'id': 'call-' + suffix, 'type': 'function',
                        'function': {'name': name, 'arguments': json.dumps(args)}}

            calls, content, finish = await chat_reply(body['messages'], call)
            return httpx.Response(200, json={
                'id': str(uuid4()), 'model': body['model'], 'choices': [{
                    'index': 0, 'finish_reason': finish,
                    'message': {'role': 'assistant', 'content': content, 'tool_calls': calls},
                }],
            })

        provider = SimpleNamespace(default_model='offline', chat_url='https://fixture.invalid/chat')
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            service = ChatService(store, retrieval, provider, client, content_release=release)
            original = ChatRequest(operationId='question', studentId='learner', conversationId='chat',
                                   turnId='turn', message='ask-first', attachments=[])
            await service.submit(original)
            await service.tasks[original.operationId]
            waiting = await service.status(original.studentId, original.operationId)
            self.assertEqual(waiting['status'], 'waiting')
            interrupt = waiting['waiting']
            reply = ChatRequest.model_validate({
                **original.model_dump(), 'operationId': 'resume', 'message': '负电荷的受力方向',
                'reply': {'interrupt_id': interrupt['interruptId'], 'version': interrupt['version'],
                          'reply_id': 'resume', 'action': 'answer', 'text': '负电荷的受力方向'},
            })

            # Actual durable job insert, then restart before running the resume.
            store.create(reply)
            rebuilt = ChatService(TutorStorage(root), retrieval, provider, client, content_release=release)
            recovered = await rebuilt.status(reply.studentId, reply.operationId)
            self.assertEqual(recovered, {'status': 'interrupted', 'code': 'not_started'})
            self.assertEqual(await rebuilt.status(original.studentId, original.operationId), waiting)
            self.assertEqual(request_count, 1)
