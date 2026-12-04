import unittest
from dataclasses import dataclass, field
from typing import Any

from tutor_app.progress import describe_progress


@dataclass
class _Event:
    type: str
    data: dict[str, Any] = field(default_factory=dict)


@dataclass
class _Session:
    events: list[_Event] = field(default_factory=list)


class ProgressProjectionTests(unittest.TestCase):
    def test_defaults_when_session_missing_or_empty(self) -> None:
        self.assertEqual(describe_progress(None)['stage'], 'thinking')
        self.assertEqual(describe_progress(_Session())['stage'], 'thinking')

    def test_tracks_model_and_tool_stages_within_active_turn(self) -> None:
        session = _Session(events=[
            _Event('turn/start', {'turn_id': 'turn-old'}),
            _Event('model/request', {}),
            _Event('assistant/message', {'tool_calls': [{'call_id': 'old-1', 'name': 'submit_chat_answer'}]}),
            _Event('turn/start', {'turn_id': 'turn-now'}),
            _Event('model/request', {}),
        ])
        self.assertEqual(
            describe_progress(session, 'turn-now'),
            {'stage': 'calling_model', 'label': 'Tutor 正在思考你的问题…'},
        )

        session.events.append(_Event(
            'assistant/message',
            {'tool_calls': [{'call_id': 'c1', 'name': 'read_curriculum'}]},
        ))
        self.assertEqual(
            describe_progress(session, 'turn-now'),
            {'stage': 'reading_curriculum', 'label': '正在查阅受审课程资料…'},
        )

        session.events.append(_Event('tool/call', {'call_id': 'c1'}))
        self.assertEqual(describe_progress(session, 'turn-now')['stage'], 'reading_curriculum')

        session.events.append(_Event('model/request', {}))
        self.assertEqual(
            describe_progress(session, 'turn-now'),
            {'stage': 'synthesizing', 'label': '正在整合资料并组织回答…'},
        )

        session.events.append(_Event(
            'assistant/message',
            {'tool_calls': [{'call_id': 'c2', 'name': 'submit_chat_answer'}]},
        ))
        self.assertEqual(
            describe_progress(session, 'turn-now'),
            {'stage': 'drafting_answer', 'label': '正在核对依据并生成最终回复…'},
        )

    def test_memory_draft_and_refs_normalize_case_aliases(self) -> None:
        from learner_state.contracts import MemoryDraft
        from tutor_app.chat_contracts import LearningPathReference, MemoryReference

        draft = MemoryDraft.model_validate(
            {'kind': 'verify', 'quote': '我容易搞混方向', 'nodeId': 'determine-electric-force-direction'},
            strict=True,
        )
        self.assertEqual(draft.model_dump(exclude_none=True)['node_id'], 'determine-electric-force-direction')

        ref = MemoryReference.model_validate(
            {'node_id': 'determine-electric-force-direction', 'view_version': 'a' * 64},
            strict=True,
        )
        self.assertEqual(ref.nodeId, 'determine-electric-force-direction')

        lp = LearningPathReference.model_validate(
            {'target_node_id': 'determine-electric-force-direction', 'plan_version': 'b' * 64},
            strict=True,
        )
        self.assertEqual(lp.nodeId, 'determine-electric-force-direction')


if __name__ == '__main__':
    unittest.main()
