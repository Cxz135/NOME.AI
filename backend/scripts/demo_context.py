"""Offline context-budget demo using a deliberately expanded public graph node.

Provider envelopes are replayed; this measures request bytes and preservation,
not model answer quality. No credentials or live network are involved.
"""
import asyncio
from dataclasses import replace
import hashlib
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace

import httpx

from agent_runtime import Session, SessionHeader
from agent_runtime.agent_loop import AgentLoop
from agent_runtime.contracts import encode
from agent_runtime.knowledge_tool import knowledge_tool
from agent_runtime.model_gateway import EntryPolicy, ModelGateway, ModelProfile, messages_from_events
from agent_runtime.question_tool import question_tool
from agent_runtime.tool_runtime import Scope, ToolRuntime
from tool.knowledge_graph import KnowledgeGraph

ROOT=Path(__file__).resolve().parents[2]
FIXTURES=ROOT/'backend/tests/runtime/fixtures/model_gateway'


async def main():
    bank=json.loads((ROOT/'Student-Backend/prisma/question-bank-electric-fields-foundation.v1.json').read_text())
    q=next(q for s in bank['exerciseSets'] for q in s['questions'] if q['id']=='drill-ef-direction-02')
    version=hashlib.sha256(encode({k:q[k] for k in ('id','type','content','options','correctIndex','knowledgeNodeId')}).encode()).hexdigest()
    read=knowledge_tool(KnowledgeGraph(ROOT/'backend/data/as_physics_graph.json'))
    original=read.execute
    async def expanded(args,scope):
        node=await original(args,scope)
        return {**node,'definition':node['definition']*50}
    policy=EntryPolicy('demo','m6-demo-v1','fixture',mode='tools',
        allowed_tools=('read_knowledge','ask_student'),context_max_bytes=12000)
    runtime=ToolRuntime((replace(read,execute=expanded),question_tool()),(policy,))
    responses=[json.loads((FIXTURES/f'deepseek-live-{i}.json').read_text()) for i in (3,4,4)]
    requests=[]
    async def replay(request):
        requests.append(request.content)
        return httpx.Response(200,json=responses.pop(0))
    header=SessionHeader(session_id='context-demo',actor_id='synthetic-student',episode_id='negative-charge',
        question_id=q['id'],content_version=version)
    scope=Scope(header,frozenset({q['knowledgeNodeId']}))
    async with httpx.AsyncClient(transport=httpx.MockTransport(replay)) as client:
        gateway=ModelGateway({'fixture':SimpleNamespace(chat_url='https://example.invalid/replay')},
            {'fixture':ModelProfile('fixture','recorded-response',frozenset({'tools'}))},
            (policy,),runtime.definitions,clients={'fixture':client})
        loop=AgentLoop(gateway,runtime)
        with tempfile.TemporaryDirectory() as tmp:
            with Session.create(Path(tmp)/'session.jsonl',header) as session:
                old=await loop.run(session,scope,turn_id='old',entry_id='demo',user_content=q['content'])
                current=await loop.run(session,scope,turn_id='current',entry_id='demo',user_content=q['content']*60)
                assert old.status==current.status=='completed'
                audit=[e.data['context'] for e in session.events if e.type=='model/request'][-1]
                prefix=session.events[:audit['source_through_seq']+1]
                unfiltered=gateway.prepare('demo',messages_from_events(prefix)).size_bytes
                assert audit['excerpt_turn_ids']==['old']
                assert audit['request_bytes']==len(requests[-1])<=policy.context_max_bytes
                tool=next(e for e in session.events if e.type=='tool/result')
                overflow=await loop.run(session,scope,turn_id='oversized',entry_id='demo',user_content=q['content']*1000)
                assert overflow.code=='context_overflow' and overflow.model_requests==0 and len(requests)==3
                print(json.dumps({'mode':'offline_fixture_replay','expanded_public_fixture':True,
                    'input_limit_bytes':policy.context_max_bytes,'unfiltered_request_bytes':unfiltered,
                    'sent_request_bytes':audit['request_bytes'],'retained_turns':audit['retained_turn_ids'],
                    'excerpt_turns':audit['excerpt_turn_ids'],
                    'original_tool_content_bytes_in_journal':len(tool.data['content'].encode('utf-8')),
                    'oversized_turn':overflow.code,'oversized_turn_model_requests':overflow.model_requests,
                    'mock_http_calls':len(requests),'network_model_calls':0},ensure_ascii=False,indent=2))


if __name__=='__main__': asyncio.run(main())
