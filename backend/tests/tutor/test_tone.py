import unittest

from pydantic import ValidationError

from tutor_app.chat import ChatService
from tutor_app.chat_contracts import ChatRequest
from tutor_app.contracts import Question, TutorRequest
from tutor_app.service import TutorService
from tutor_app.tone import tone_instruction


class ToneDirectiveTests(unittest.TestCase):
    def test_tone_instruction_variants(self) -> None:
        self.assertEqual(tone_instruction('default'), '')
        self.assertEqual(tone_instruction(None), '')
        self.assertIn('务实直接', tone_instruction('pragmatic'))
        self.assertIn('热情鼓励', tone_instruction('warm'))

    def test_chat_and_tutor_requests_validate_tone(self) -> None:
        base_chat = {
            'operationId': 'op-1',
            'studentId': 'stu-1',
            'conversationId': 'conv-1',
            'turnId': 'turn-1',
            'message': '你好',
            'attachments': [],
        }
        default_chat = ChatRequest.model_validate(base_chat)
        self.assertEqual(default_chat.tone, 'default')
        warm_chat = ChatRequest.model_validate({**base_chat, 'tone': 'warm'})
        self.assertEqual(warm_chat.tone, 'warm')
        with self.assertRaises(ValidationError):
            ChatRequest.model_validate({**base_chat, 'tone': 'aggressive'})

        q = Question(
            id='q-1', type='choice', content='Test?', options=['A', 'B'],
            correctIndex=0, hints=[], difficulty=1,
            knowledgeNodeId='determine-electric-force-direction',
        )
        base_tutor = {
            'operationId': 'op-2',
            'studentId': 'stu-1',
            'episodeId': 'ep-1',
            'contentVersion': 'a' * 64,
            'expectedSeq': 0,
            'turnId': 'turn-2',
            'entry': 'qa',
            'question': q.model_dump(),
            'facts': [],
            'message': '提示一下',
        }
        default_tutor = TutorRequest.model_validate(base_tutor)
        pragmatic_tutor = TutorRequest.model_validate({**base_tutor, 'tone': 'pragmatic'})
        warm_tutor = TutorRequest.model_validate({**base_tutor, 'tone': 'warm'})

        p_default = TutorService.question_prompt(default_tutor)
        p_pragmatic = TutorService.question_prompt(pragmatic_tutor)
        p_warm = TutorService.question_prompt(warm_tutor)
        self.assertNotIn('语气风格', p_default)
        self.assertIn('务实直接', p_pragmatic)
        self.assertIn('热情鼓励', p_warm)

        c_default = ChatService._prompt(default_chat, memory=False, paths=False, chapter=False, memory_nodes=frozenset())
        c_warm = ChatService._prompt(warm_chat, memory=False, paths=False, chapter=False, memory_nodes=frozenset())
        self.assertNotIn('语气风格', c_default)
        self.assertIn('热情鼓励', c_warm)


if __name__ == '__main__':
    unittest.main()
