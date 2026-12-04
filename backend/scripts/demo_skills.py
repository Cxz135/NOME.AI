"""Offline Skill loading/restart/pruning demo; scripted provider decisions only."""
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
from agent_runtime.model_gateway import EntryPolicy, ModelGateway, ModelProfile
from agent_runtime.skills import SkillRegistry
from agent_runtime.tool_runtime import Scope, ToolRuntime

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT/'backend/tests/runtime/fixtures/model_gateway'


async def main():
    bank = json.loads((ROOT/'Student-Backend/prisma/question-bank-electric-fields-foundation.v1.json').read_text())
    q = next(q for s in bank['exerciseSets'] for q in s['questions'] if q['id']=='drill-ef-direction-02')
    version = hashlib.sha256(encode({k:q[k] for k in ('id','type','content','options','correctIndex','knowledgeNodeId')}).encode()).hexdigest()
    registry = SkillRegistry(ROOT/'backend/runtime_skills',('progressive_hint/manifest.json',))
    policy = EntryPolicy('hint-demo','m7-demo-v1','fixture',mode='tools',allowed_tools=('load_skill',),
        allowed_skills=('progressive-hint',),context_max_bytes=16000)
    runtime = ToolRuntime((),(policy,),skills=registry)
    catalog = registry.catalog(policy)[0]
    identity = {k:catalog[k] for k in ('skill_id','version','content_hash')}
    responses = []
    for i,resource in enumerate(('body','layers')):
        raw = json.loads((FIXTURES/'deepseek-live-3.json').read_text())
        raw['choices'][0]['message'].update(content='',tool_calls=[{'id':f'load-{i}',
            'type':'function','function':{'name':'load_skill','arguments':encode({**identity,'resource':resource})}}])
        responses.append(raw)
    for _ in range(2):
        raw = json.loads((FIXTURES/'deepseek-live-4.json').read_text())
        raw['choices'][0]['message']['content'] = '先区分电场方向与受力方向：这道题要你判断哪一个？'
        responses.append(raw)
    requests = []
    async def replay(request):
        requests.append(request.content)
        return httpx.Response(200,json=responses.pop(0))
    header = SessionHeader(session_id='skill-demo',actor_id='synthetic-student',episode_id='negative-charge',
        question_id=q['id'],content_version=version)
    scope = Scope(header)
    async with httpx.AsyncClient(transport=httpx.MockTransport(replay)) as client:
        gateway = ModelGateway({'fixture':SimpleNamespace(chat_url='https://example.invalid/replay')},
            {'fixture':ModelProfile('fixture','scripted-response',frozenset({'tools'}))},
            (policy,),runtime.definitions,clients={'fixture':client})
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/'session.jsonl'
            with Session.create(path,header) as session:
                first = await AgentLoop(gateway,runtime).run(session,scope,turn_id='load',entry_id=policy.entry_id,
                    user_content=q['content']*40,system_prompt='Trusted host assignment: choice question, hint layer 1.')
                assert first.status=='completed'
            # New registry/runtime/loop + reopened journal: no process-local loaded cache.
            fresh = SkillRegistry(ROOT/'backend/runtime_skills',('progressive_hint/manifest.json',))
            runtime = ToolRuntime((),(policy,),skills=fresh)
            with Session.open(path,header) as session:
                final = await AgentLoop(gateway,runtime).run(session,scope,turn_id='after-restart',entry_id=policy.entry_id,
                    user_content=q['content']*80,system_prompt='Trusted host assignment: choice question, hint layer 1.')
                assert final.status=='completed'
                audit = [e.data['context'] for e in session.events if e.type=='model/request'][-1]
                assert 'load' not in audit['retained_turn_ids']
                assert len(audit['skill_sources'])==2 and len(requests)==4
                system = json.loads(requests[-1])['messages'][0]['content']
                assert system.count('# Progressive hint teaching method')==1
                assert system.count('# Teaching the assigned layer')==1
                assert audit['request_bytes']==len(requests[-1])<=policy.context_max_bytes
                print(json.dumps({'mode':'offline_scripted_provider','question_id':q['id'],
                    'release':identity,'loaded_resources':[s['resource'] for s in audit['skill_sources']],
                    'source_events':[s['source_seq'] for s in audit['skill_sources']],
                    'retained_turns':audit['retained_turn_ids'],'request_bytes':audit['request_bytes'],
                    'limit_bytes':policy.context_max_bytes,'loads_in_journal':len([e for e in session.events if e.type=='tool/call']),
                    'mock_http_calls':len(requests),'network_model_calls':0},ensure_ascii=False,indent=2))


if __name__=='__main__':
    asyncio.run(main())
