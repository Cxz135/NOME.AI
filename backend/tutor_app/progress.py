"""Read-only progress projection from an in-flight agent session."""
from __future__ import annotations

_TOOL_STAGES: dict[str, tuple[str, str]] = {
    'read_practice_question': ('reading_practice', '正在读取你的练习题目与作答记录…'),
    'read_curriculum': ('reading_curriculum', '正在查阅受审课程资料…'),
    'search_curriculum': ('reading_curriculum', '正在检索相关课程概念…'),
    'search_curriculum_hybrid': ('reading_curriculum', '正在融合关键词与向量语义检索全科知识图谱…'),
    'read_pedagogical_context': ('reading_graph_memory', '正在结合知识图谱关联与你的长期记忆整理讲解策略…'),
    'expand_curriculum': ('reading_curriculum', '正在查看关联知识节点…'),
    'find_curriculum_anchor': ('finding_anchor', '正在定位相关课程概念…'),
    'read_learner_state': ('reading_memory', '正在结合你的学习观察整理思路…'),
    'read_learning_path': ('planning_path', '正在沿知识图谱规划下一步建议…'),
    'load_skill': ('loading_skill', '正在准备教学引导策略…'),
    'ask_student': ('asking_student', '正在组织追问以确认你的思路…'),
    'submit_chat_answer': ('drafting_answer', '正在核对依据并生成最终回复…'),
    'submit_memory_chat_answer': ('drafting_answer', '正在核对依据并生成最终回复…'),
    'submit_chapter_chat_answer': ('drafting_answer', '正在核对依据并生成最终回复…'),
    'submit_semantic_chat_answer': ('drafting_answer', '正在核对依据并生成最终回复…'),
    'submit_question_answer': ('drafting_answer', '正在整理本题答疑内容…'),
    'propose_teaching': ('drafting_answer', '正在整理教学提示…'),
}


def describe_progress(session, turn_id: str | None = None) -> dict[str, str]:
    """Infer a concise Chinese status label from the current turn's recorded events."""
    default = {'stage': 'thinking', 'label': 'Tutor 正在理解你的问题…'}
    if session is None:
        return default
    try:
        events = list(session.events)
    except Exception:
        return default
    start_idx = 0
    if turn_id is not None:
        for idx, ev in enumerate(events):
            if ev.type == 'turn/start' and ev.data.get('turn_id') == turn_id:
                start_idx = idx
    turn_events = events[start_idx:]
    if not turn_events:
        return default

    call_names: dict[str, str] = {}
    model_steps = 0
    latest_stage: dict[str, str] | None = None
    for ev in turn_events:
        if ev.type == 'model/request':
            model_steps += 1
            if model_steps == 1:
                latest_stage = {'stage': 'calling_model', 'label': 'Tutor 正在思考你的问题…'}
            else:
                latest_stage = {'stage': 'synthesizing', 'label': '正在整合资料并组织回答…'}
        elif ev.type == 'assistant/message':
            for tc in ev.data.get('tool_calls') or ():
                call_names[tc['call_id']] = tc['name']
            if ev.data.get('tool_calls'):
                name = ev.data['tool_calls'][-1]['name']
                stage, label = _TOOL_STAGES.get(name, ('running_tool', '正在调用教学工具…'))
                latest_stage = {'stage': stage, 'label': label}
        elif ev.type == 'tool/call':
            name = call_names.get(ev.data.get('call_id', ''))
            if name:
                stage, label = _TOOL_STAGES.get(name, ('running_tool', '正在调用教学工具…'))
                latest_stage = {'stage': stage, 'label': label}
    return latest_stage or default
