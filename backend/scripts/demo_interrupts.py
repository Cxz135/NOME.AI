"""Offline teaching demo: constructed question/reply + recorded final response.

No credentials are loaded and no network request is sent. This demonstrates
persistence/continuation, not a new model's interpretation of the student's reply.
"""
import asyncio
import hashlib
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace

import httpx

from agent_runtime import Session, SessionHeader
from agent_runtime.agent_loop import AgentLoop
from agent_runtime.contracts import encode
from agent_runtime.interrupt_contracts import InterruptReply
from agent_runtime.model_gateway import EntryPolicy, ModelGateway, ModelProfile
from agent_runtime.question_tool import question_tool
from agent_runtime.tool_runtime import Scope, ToolRuntime

ROOT=Path(__file__).resolve().parents[2]


async def main():
    bank=json.loads((ROOT/'Student-Backend/prisma/question-bank-electric-fields-foundation.v1.json').read_text())
    q=next(q for s in bank['exerciseSets'] for q in s['questions'] if q['id']=='drill-ef-direction-02')
    version=hashlib.sha256(encode({k:q[k] for k in ('id','type','content','options','correctIndex','knowledgeNodeId')}).encode()).hexdigest()
    prompt='判断方向时，你是否考虑了电荷的正负？'
    answer='我以为电场方向就是所有电荷受力的方向。'
    first=json.loads((ROOT/'backend/tests/runtime/fixtures/model_gateway/deepseek-live-3.json').read_text())
    first['choices'][0]['message'].update(content='',tool_calls=[{'id':'demo-question','type':'function',
        'function':{'name':'ask_student','arguments':encode({'question':prompt})}}])
    final=json.loads((ROOT/'backend/tests/runtime/fixtures/agent_loop/deepseek-live-2.json').read_text())
    responses=[first,final]; requests=[]
    async def replay(request):
        requests.append(json.loads(request.content))
        return httpx.Response(200,json=responses.pop(0))
    policy=EntryPolicy('demo','m5-demo-v1','fixture',mode='tools',allowed_tools=('ask_student',))
    tools=ToolRuntime((question_tool(),),(policy,))
    header=SessionHeader(session_id='offline-demo',actor_id='synthetic-student',episode_id='negative-charge',
                         question_id=q['id'],content_version=version)
    scope=Scope(header)
    async with httpx.AsyncClient(transport=httpx.MockTransport(replay)) as client:
        gateway=ModelGateway({'fixture':SimpleNamespace(chat_url='https://example.invalid/replay')},
            {'fixture':ModelProfile('fixture','recorded-response',frozenset({'tools'}))},
            (policy,),tools.definitions,clients={'fixture':client})
        loop=AgentLoop(gateway,tools)
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'session.jsonl'
            with Session.create(path,header) as session:
                waiting=await loop.run(session,scope,turn_id='demo-turn',entry_id='demo',user_content=q['content'])
            with Session.open(path,header) as session:
                restored=loop.recover(session)
                assert waiting==restored
                reply=InterruptReply(interrupt_id=restored.interrupt_id,version=restored.version,
                                     reply_id='demo-answer',action='answer',text=answer)
                result=await loop.resume(session,scope,reply)
                assert result.status=='completed'
            with Session.open(path,header) as session:
                duplicate=await loop.resume(session,scope,reply)
                assert duplicate==result and len(requests)==2
    print(json.dumps({'mode':'offline_fixture_replay','question_id':q['id'],'question':prompt,
        'constructed_reply':answer,'before_restart':waiting.status,'after_restart':restored.status,
        'final_status':result.status,'duplicate_reused':duplicate==result,
        'mock_http_calls':len(requests),'network_model_calls':0},ensure_ascii=False,indent=2))


if __name__=='__main__': asyncio.run(main())
