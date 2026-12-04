"""Bounded live M4 check: public question, read-only graph, at most four requests."""
import asyncio
from dataclasses import asdict
import hashlib
import json
from pathlib import Path
import tempfile

import httpx

from agent_runtime import Session, SessionHeader
from agent_runtime.agent_loop import AgentLoop
from agent_runtime.contracts import encode
from agent_runtime.knowledge_tool import knowledge_tool
from agent_runtime.model_gateway import EntryPolicy, ModelGateway, ModelProfile
from agent_runtime.tool_runtime import Scope, ToolRuntime
from app.config import AppConfig
from tool.knowledge_graph import KnowledgeGraph

ROOT=Path(__file__).resolve().parents[2]
OUTPUT=ROOT/'backend/tests/runtime/fixtures/agent_loop'


async def main():
    cfg=AppConfig().providers['deepseek']
    bank=json.loads((ROOT/'Student-Backend/prisma/question-bank-electric-fields-foundation.v1.json').read_text())
    question=next(q for s in bank['exerciseSets'] for q in s['questions'] if q['id']=='drill-ef-direction-02')
    keys=('id','type','content','options','correctIndex','knowledgeNodeId')
    version=hashlib.sha256(encode({k:question[k] for k in keys}).encode()).hexdigest()
    captures=[]
    async def capture(response):
        await response.aread()
        if response.status_code==200:
            raw=response.json()
            for choice in raw.get('choices',[]): choice.get('message',{}).pop('reasoning_content',None)
            captures.append(raw)
    policy=EntryPolicy('graph_qa','m4-smoke-v1','primary',mode='tools',allowed_tools=('read_knowledge',),
        max_output_tokens=400,max_model_calls=4,max_tool_calls=3,turn_timeout_seconds=60.0)
    tool=knowledge_tool(KnowledgeGraph(ROOT/'backend/data/as_physics_graph.json'))
    runtime=ToolRuntime((tool,),(policy,))
    header=SessionHeader(session_id='m4-live-demo',actor_id='synthetic-demo-student',episode_id='m4-electric-episode',
        question_id=question['id'],content_version=version)
    async with httpx.AsyncClient(headers={'Authorization':f'Bearer {cfg.api_key}'},
            event_hooks={'response':[capture]},follow_redirects=False) as client:
        gateway=ModelGateway({'deepseek':cfg},{'primary':ModelProfile('deepseek',cfg.default_model,frozenset({'tools'}))},
            (policy,),runtime.definitions,clients={'deepseek':client})
        loop=AgentLoop(gateway,runtime)
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'session.jsonl'
            with Session.create(path,header) as session:
                result=await loop.run(session,Scope(header,frozenset({question['knowledgeNodeId']})),
                    turn_id='m4-live-turn',entry_id='graph_qa',
                    system_prompt='You are a physics tutor. Read the specified curriculum node before explaining. Give a concise Chinese explanation based on the evidence.',
                    user_content=question['content']+'\n我认为是向右，为什么不对？先查询 '+question['knowledgeNodeId']+'。')
                report={'question_id':question['id'],'configured_model':cfg.default_model,'result':asdict(result),
                    'models':[e.data['metadata'].get('model') for e in session.events if e.type=='model/result'],
                    'usage':[e.data['metadata'].get('usage',{}) for e in session.events if e.type=='model/result'],
                    'read_results':[e.data['outcome'] for e in session.events if e.type=='tool/result'],
                    'status':'passed' if result.status=='completed' and result.tool_calls>0 else 'failed'}
            with Session.open(path,header) as reopened:
                # Completed-turn replay uses exactly the same input, with zero new HTTP requests.
                before=len(captures)
                replay=await loop.run(reopened,Scope(header,frozenset({question['knowledgeNodeId']})),
                    turn_id='m4-live-turn',entry_id='graph_qa',
                    system_prompt='You are a physics tutor. Read the specified curriculum node before explaining. Give a concise Chinese explanation based on the evidence.',
                    user_content=question['content']+'\n我认为是向右，为什么不对？先查询 '+question['knowledgeNodeId']+'。')
                report['replay_without_request']=(replay==result and len(captures)==before)
            OUTPUT.mkdir(parents=True,exist_ok=True)
            (OUTPUT/'session.jsonl').write_bytes(path.read_bytes())
    for i,raw in enumerate(captures,1):
        (OUTPUT/f'deepseek-live-{i}.json').write_text(json.dumps(raw,ensure_ascii=False,indent=2)+'\n')
    (OUTPUT/'report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
    print(json.dumps(report,ensure_ascii=False,indent=2))


if __name__=='__main__': asyncio.run(main())
