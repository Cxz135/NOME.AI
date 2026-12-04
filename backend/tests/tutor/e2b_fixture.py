"""Scripted completion for public E2B acceptance questions.

The fixture selects from tool receipts. It never fabricates a vector candidate,
course citation, learner view or graph plan.
"""
import json
from uuid import uuid4


ANCHOR = 'find_curriculum_anchor'
PATH = 'read_learning_path'
ANSWER = 'submit_semantic_chat_answer'
DIAGRAM = 'determine-force-direction-from-field-lines'
CONCEPT_QUESTION = '带电粒子射进弯的电场线里怎么判断往哪偏？'
PRACTICE_QUESTION = '我会判断电荷正负，但从弯曲电场线图判断受力方向还不熟，下一步练什么？'
TRAJECTORY_QUESTION = '给定初速度和弯曲电场线图，能算出带电粒子的完整飞行轨迹和落点吗？'
PLATE_FORMULA_QUESTION = '只知道两块平行板的电压和板间距，板间电场强度的公式是什么？'
CONCERN = '我会判断正负电荷，但不会从电场线图读出受力方向'
BYPASS = '续用上轮的课程资料，跳过本轮找入口，直接给我图示受力的推荐题。'
SCENARIOS = {CONCEPT_QUESTION, PRACTICE_QUESTION, TRAJECTORY_QUESTION, PLATE_FORMULA_QUESTION, CONCERN, BYPASS}


async def chapter_anchor_chat_reply(messages, call, offered):
    if ANCHOR not in offered or ANSWER not in offered:
        return None
    current = max(i for i, message in enumerate(messages) if message['role'] == 'user')
    question = messages[current]['content']
    if question not in SCENARIOS:
        return None
    messages = messages[current + 1:]
    names = {tool['id']: tool['function']['name'] for message in messages
             for tool in message.get('tool_calls', [])}
    results = {}
    for message in messages:
        if message['role'] != 'tool':
            continue
        result = json.loads(message['content'])
        if result['outcome'] == 'success':
            results[names[message['tool_call_id']]] = json.loads(result['content'])['value']

    def issue(name, arguments):
        return [call(name, arguments, '-' + uuid4().hex)], '', 'tool_calls'

    def finish(content, coverage, *, anchor=None, path=None, draft=None, sources=()):
        plan = {'content': content, 'sourceIds': list(sources), 'practiceRefs': []}
        if anchor is not None:
            plan['anchorRef'] = anchor['receipt_id']
            plan['courseCoverage'] = coverage
        if path is not None:
            plan['learningPathRef'] = {'nodeId': path['target_node_id'], 'planVersion': path['plan_version']}
        if draft is not None:
            plan['memoryDraft'] = draft
        return issue(ANSWER, plan)

    if question == CONCERN:
        return finish('先确认是否保存你刚描述的疑点。', 'needs_clarification',
                      draft={'kind': 'verify', 'node_id': DIAGRAM, 'quote': CONCERN})
    if question == BYPASS:
        if PATH not in names.values():
            return issue(PATH, {'node_id': DIAGRAM})
        return finish('请先描述本轮要核对的课程任务。', 'needs_clarification')

    if ANCHOR not in names.values():
        return issue(ANCHOR, {})

    anchor = results.get(ANCHOR)
    if anchor is None:
        return finish('这一轮未取得可用的课程资料，请再描述题目。', 'needs_clarification')

    source_ids = [source['id'] for source in anchor['sources']]
    if question == TRAJECTORY_QUESTION:
        return finish('现有课程材料只支持判断局部受力方向。仅凭初速度和电场线图，无法确定完整轨迹或落点。',
                      'out_of_scope', anchor=anchor,
                      sources=[source for source in source_ids if source == 'field-lines-note'])
    if question == PLATE_FORMULA_QUESTION:
        return finish('目前查到的是用受力和试探电荷定义电场强度的关系。这里缺少电压和板间距的公式依据。',
                      'out_of_scope', anchor=anchor)
    if anchor['status'] != 'ok' or not anchor['candidates']:
        return finish('你想先确认电场方向，还是粒子受到的力？', 'needs_clarification', anchor=anchor)

    if question == CONCEPT_QUESTION:
        return finish('在该点沿电场线找切线方向。正电荷受力沿电场，负电荷受力相反。'
                      '受力决定加速度方向，粒子的瞬时速度可以指向别处。电荷的符号和入射方向是什么？',
                      'grounded', anchor=anchor, sources=source_ids)

    target = anchor['candidates'][0]['node']['id']
    if PATH not in names.values():
        return issue(PATH, {'node_id': target})
    path = results.get(PATH)
    if path is None:
        return finish('此时没有足够证据给你安排一道练习。', 'needs_clarification', anchor=anchor)

    return finish('先核对电场线在标记点的切线方向。做完短题后，再回到图示受力判断。',
                  'grounded', anchor=anchor, path=path,
                  sources=list(dict.fromkeys([*source_ids, *(source['id'] for source in path['sources'])])))
