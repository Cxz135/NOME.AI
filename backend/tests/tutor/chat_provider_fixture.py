"""Deterministic provider responses for the offline Chat acceptance."""
import asyncio
import json
from uuid import uuid4


async def chat_reply(messages, call, *, memory_enabled=False, paths_enabled=False,
                     chapter_enabled=False, semantic_enabled=False):
    calls,content,finish=[],'','tool_calls'
    current_start=max(i for i,m in enumerate(messages) if m['role']=='user')
    question=messages[current_start]['content']
    current=messages[current_start+1:]
    calls_in_turn={c['id']:c['function']['name'] for m in current for c in m.get('tool_calls',[])}
    results={}
    for m in current:
        if m['role']=='tool':
            result=json.loads(m['content'])
            if result['outcome']=='success':
                results[calls_in_turn[m['tool_call_id']]]=json.loads(result['content'])['value']
    inventory=json.loads(messages[0]['content'].split('已授权的练习索引：',1)[1])
    answer_tool = ('submit_semantic_chat_answer' if semantic_enabled else
                   'submit_chapter_chat_answer' if chapter_enabled else
                   'submit_memory_chat_answer' if memory_enabled else 'submit_chat_answer')
    node = 'determine-electric-force-direction'
    diagram = 'determine-force-direction-from-field-lines'
    direction_concern = '我知道负电荷要反向，但不知道该以哪个方向为基准'
    diagram_concern = '我会判断正负电荷，但不会从电场线图读出受力方向'
    correction = memory_enabled and question == '更正这条错因：只是看反了箭头'
    def chat_call(name,args):
        return call(name,args,'-'+uuid4().hex)
    def final(content, *, draft=None, memory=None, sources=(), refs=(), path=None):
        plan = {'content': content, 'sourceIds': list(sources), 'practiceRefs': list(refs)}
        if draft is not None:
            plan['memoryDraft'] = draft
        if memory is not None:
            plan['memoryRefs'] = [{'nodeId': memory['node_id'], 'viewVersion': memory['view_version']}]
        if chapter_enabled and path:
            plan['learningPathRef'] = {'nodeId': path['target_node_id'], 'planVersion': path['plan_version']}
        return [chat_call(answer_tool, plan)]
    if 'slow-fixture' in question:
        await asyncio.sleep(30)
    if 'raw-prose' in question:
        content='这是未获准发布的正文';finish='stop'
    elif 'ask-first' in question and 'ask_student' not in calls_in_turn.values():
        calls=[chat_call('ask_student',{'question':'你想先分清电场方向，还是负电荷的受力方向？'})]
    elif 'forge-ref' in question:
        calls=final('假造引用。', refs=[{'practiceId':'unavailable','submissionVersion':'a'*64,'number':1}])
    elif memory_enabled and '以后先让我画图' in question:
        calls=final('可以先画箭头，再写公式。你可以把这个教法保存为长期偏好。',
                    draft={'kind':'diagram_first', 'quote':'以后先让我画图'})
    elif memory_enabled and '以后不用先画图' in question:
        calls=final('你可以确认取消先画图的教学偏好。',
                    draft={'kind':'clear_preference', 'quote':'以后不用先画图'})
    elif memory_enabled and '我把电子速度方向当成受力方向了' in question:
        calls=final('速度与受力是两个方向。你可以标记这个知识点，留下一道变式复测。',
                    draft={'kind':'verify', 'node_id':node, 'quote':'我把电子速度方向当成受力方向了'})
    elif paths_enabled and direction_concern in question:
        calls = final('我们可以先确认电场箭头的含义。请确认是否记录这个疑点。',
                      draft={'kind':'verify', 'node_id':node, 'quote':direction_concern})
    elif chapter_enabled and diagram_concern in question:
        calls = final('我们可以先确认怎样读图里的电场方向。请确认是否记录这个疑点。',
                      draft={'kind':'verify', 'node_id':diagram, 'quote':diagram_concern})
    elif memory_enabled and 'forge-memory' in question:
        calls=final('伪造旧消息中的偏好。', draft={'kind':'diagram_first', 'quote':'以后先让我画图'})
    elif paths_enabled and question in {'电场力方向下次练什么？', '电场线图受力方向下次练什么？'}:
        target = diagram if question.startswith('电场线图') else node
        if 'read_learning_path' not in calls_in_turn.values():
            calls = [chat_call('read_learning_path', {'node_id':target})]
        else:
            plan = results.get('read_learning_path', {})
            action = plan.get('recommendation', {}).get('action')
            explanation = {
                'probe_prerequisite': '先确认电场方向的定义，再回到负电荷的受力判断。',
                'probe_target': '回到判断电场力方向，用一道新题验证应用。',
                'not_needed': '可以继续练习，当前没有待验证的疑点。',
            }
            source_ids = [source['id'] for source in plan.get('sources', [])][:1]
            text = explanation.get(action, '目前没有可用的复测建议。')
            if target == diagram and action == 'probe_prerequisite':
                text = '先对照图上的箭头找出 P 点的切线方向，再回到受力判断。'
            calls = final(text, sources=source_ids, path=plan)
    elif 'read_curriculum' not in calls_in_turn.values():
        calls=[chat_call('read_curriculum',{'node_id':'electric-force-on-charge'})]
        if inventory:
            number=2 if ('第2题' in question or '第 2 题' in question) and 2 in inventory[0]['questionNumbers'] else 1
            calls += [
                chat_call('expand_curriculum',{'node_id':'electric-force-on-charge',
                    'relation_types':['REQUIRES_SKILL'],'direction':'out','hops':1}),
                chat_call('read_practice_question',{'practiceId':inventory[0]['practiceId'],'number':number}),
            ]
        if memory_enabled and (inventory or correction or any(
                phrase in question for phrase in ('我的偏好', '我的进展', '我的掌握', '下次练什么'))):
            calls.append(chat_call('read_learner_state', {'node_id': node}))
    else:
        course=results.get('read_curriculum',{})
        sources=[source['id'] for source in course.get('sources',[])][:1]
        evidence=results.get('read_practice_question')
        memory=results.get('read_learner_state')
        answer='电场方向按正试探电荷受力的方向定义。电子带负电，因此受力方向与电场相反。'
        refs=[]
        if evidence:
            refs=[{key:evidence[key] for key in ('practiceId','submissionVersion','number')}]
            q=evidence['question']
            verdict='正确' if q['verdict']=='correct' else '不正确'
            help_text='作答前已提供帮助。' if q['assistance']=='help_available' else '这次作答前没有记录到帮助。'
            answer=(f"第 {q['number']} 题你选了 {q['options'][q['selectedIndex']]}，这次选择{verdict}。"
                +help_text+' '+answer+' 下次先画电场箭头，再根据电荷符号画受力箭头。')
        if memory and memory['preferences']['diagram_first']:
            answer='先画出电场箭头，再画负电荷的受力箭头。' + answer
        if memory and memory['mastery']['confidence'] == 'verify':
            answer+='这个知识点待验证，可以做一道未见过的变式。'
        draft = None
        if correction and memory:
            hypotheses = [item for item in memory['hypotheses'] if item['status'] in {'candidate','confirmed'}]
            if len(hypotheses) == 1:
                target = hypotheses[0]
                draft = {'kind':'correct_hypothesis','quote':question,'node_id':node,
                         'inference_id':target['inference_id'], 'expected_revision':target['revision']}
                answer='你可以确认这条更正。原来的作答结果会保留。'
        calls=final(answer,memory=memory,sources=sources,refs=refs,draft=draft)
    return calls,content,finish
