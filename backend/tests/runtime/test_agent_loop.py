"""Loop tests cross real gateway protocol, graph, journal and process boundaries."""
import asyncio
from dataclasses import replace
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import httpx

from agent_runtime import Session, SessionHeader, SessionBusy
from agent_runtime.agent_loop import AgentLoop, turn_index
from agent_runtime.knowledge_tool import knowledge_tool
from agent_runtime.model_gateway import EntryPolicy, ModelGateway, ModelProfile, messages_from_events
from agent_runtime.tool_runtime import Scope, ToolRuntime
from tool.knowledge_graph import KnowledgeGraph

ROOT=Path(__file__).resolve().parents[3]
FIXTURES=Path(__file__).parent/'fixtures/model_gateway'
NODE='determine-electric-force-direction'


def response(number):
    return json.loads((FIXTURES/f'deepseek-live-{number}.json').read_text())


class LoopTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.path=Path(self.tmp.name)/'loop.jsonl'
        self.header=SessionHeader(session_id='loop',actor_id='A',episode_id='episode',
            question_id='drill-ef-direction-02',content_version='fixture')
        self.session=Session.create(self.path,self.header)
        self.addCleanup(lambda:self.session.close())
        self.scope=Scope(self.header,frozenset({NODE}))
        self.policy=EntryPolicy('graph_qa','v1','primary',mode='tools',allowed_tools=('read_knowledge',))
        self.requests=[]
        self.read=knowledge_tool(KnowledgeGraph(ROOT/'backend/data/as_physics_graph.json'))

    def setup_loop(self, *, handler=None, policy=None, tool=None):
        policy=policy or self.policy
        async def transport(request):
            self.requests.append(json.loads(request.content))
            if handler: return await handler(request)
            return httpx.Response(200,json=response(3 if len(self.requests)==1 else 4))
        client=httpx.AsyncClient(transport=httpx.MockTransport(transport))
        self.addAsyncCleanup(client.aclose)
        runtime=ToolRuntime((tool or self.read,),(policy,))
        gateway=ModelGateway({'deepseek':SimpleNamespace(chat_url='https://example.invalid/chat')},
            {'primary':ModelProfile('deepseek','deepseek-chat',frozenset({'tools'}))},
            (policy,),runtime.definitions,clients={'deepseek':client})
        return AgentLoop(gateway,runtime)

    async def run_turn(self,loop,tid='turn-1',content='为什么不是向右？'):
        return await loop.run(self.session,self.scope,turn_id=tid,entry_id='graph_qa',user_content=content)

    def reopen(self):
        self.session.close(); self.session=Session.open(self.path,self.header)

    async def test_real_envelopes_graph_journal_and_idempotent_replay(self):
        loop=self.setup_loop(); result=await self.run_turn(loop)
        self.assertEqual((result.status,result.model_requests,result.tool_calls),('completed',2,1))
        self.assertIn('left',result.content)
        messages=self.requests[1]['messages']
        self.assertEqual([m['role'] for m in messages],['user','assistant','tool'])
        self.assertIn(NODE,messages[-1]['content'])
        self.assertNotIn('turn_id',json.dumps(messages))
        self.reopen()
        self.assertEqual(await self.run_turn(loop),result)
        self.assertEqual(len(self.requests),2)
        metadata=[e.data['metadata'] for e in self.session.events if e.type=='model/result']
        self.assertEqual(metadata[0]['usage']['total_tokens'],388)
        self.assertEqual(self.session.durable_count,len(self.session.events))

    async def test_duplicate_turn_changed_input_rejected(self):
        loop=self.setup_loop(); await self.run_turn(loop)
        with self.assertRaises(ValueError): await self.run_turn(loop,content='changed')
        self.assertEqual(len(self.requests),2)

    async def test_tool_batch_over_budget_is_entirely_not_started(self):
        raw=response(3); call=raw['choices'][0]['message']['tool_calls'][0]
        raw['choices'][0]['message']['tool_calls'].append({**call,'id':'second'})
        async def handler(request): return httpx.Response(200,json=raw)
        loop=self.setup_loop(handler=handler,policy=replace(self.policy,max_tool_calls=1))
        result=await self.run_turn(loop)
        self.assertEqual((result.code,result.tool_calls),('tool_call_limit',0))
        self.assertFalse(any(e.type=='tool/call' for e in self.session.events))
        results=[e.data['outcome'] for e in self.session.events if e.type=='tool/result']
        self.assertEqual(results,['TOOL_NOT_STARTED','TOOL_NOT_STARTED'])
        messages_from_events(self.session.events)

    async def test_model_budget_stops_without_extra_request(self):
        result=await self.run_turn(self.setup_loop(policy=replace(self.policy,max_model_calls=1)))
        self.assertEqual(result.code,'model_request_limit')
        self.assertEqual(len(self.requests),1)
        self.assertEqual(result.tool_calls,1)

    async def test_second_batch_cannot_reset_tool_budget(self):
        async def handler(request):
            raw=response(3)
            raw['choices'][0]['message']['tool_calls'][0]['id']=f'call-{len(self.requests)}'
            return httpx.Response(200,json=raw)
        result=await self.run_turn(self.setup_loop(handler=handler,policy=replace(self.policy,max_tool_calls=1)))
        self.assertEqual(result.code,'tool_call_limit')
        self.assertEqual(result.tool_calls,1)
        self.assertEqual(len(self.requests),2)

    async def test_provider_error_and_truncation_do_not_retry(self):
        async def handler(request): return httpx.Response(429,text='private')
        result=await self.run_turn(self.setup_loop(handler=handler))
        self.assertEqual(result.code,'rate_limited')
        self.assertEqual(len(self.requests),1)
        self.assertNotIn('private',self.path.read_text())
        async def truncated(request):
            raw=response(4); raw['choices'][0]['finish_reason']='length'
            return httpx.Response(200,json=raw)
        result=await self.run_turn(self.setup_loop(handler=truncated),tid='turn-2')
        self.assertEqual(result.code,'truncated')
        self.assertIsNone(result.content)
        self.assertEqual(len(self.requests),2)

    async def test_deadline_and_cancel_preserve_request_accounting(self):
        started=asyncio.Event()
        async def slow(request): started.set(); await asyncio.Event().wait()
        loop=self.setup_loop(handler=slow,policy=replace(self.policy,turn_timeout_seconds=.01))
        result=await self.run_turn(loop)
        self.assertEqual((result.code,result.model_requests),('turn_timeout',1))
        loop=self.setup_loop(handler=slow); started.clear()
        task=asyncio.create_task(self.run_turn(loop,tid='turn-2'))
        await started.wait(); task.cancel()
        with self.assertRaises(asyncio.CancelledError): await task
        self.reopen(); result=await self.run_turn(loop,tid='turn-2')
        self.assertEqual(result.status,'cancelled')
        self.assertEqual(len(self.requests),2)

    async def test_session_owned_during_model_wait(self):
        started=asyncio.Event()
        async def slow(request): started.set(); await asyncio.Event().wait()
        loop=self.setup_loop(handler=slow)
        task=asyncio.create_task(self.run_turn(loop)); await started.wait()
        with self.assertRaises(SessionBusy): await self.run_turn(loop,tid='other')
        with self.assertRaises(SessionBusy): self.session.recover()
        with self.assertRaises(SessionBusy): self.session.append('user/message',{'content':'other'})
        with self.assertRaises(SessionBusy): self.session.close()
        task.cancel()
        with self.assertRaises(asyncio.CancelledError): await task

    async def test_cancel_tools_settles_started_and_queued_calls(self):
        started=asyncio.Event()
        async def wait(args,scope): started.set(); await asyncio.Event().wait()
        raw=response(3); call=raw['choices'][0]['message']['tool_calls'][0]
        raw['choices'][0]['message']['tool_calls'].append({**call,'id':'queued'})
        async def handler(request): return httpx.Response(200,json=raw)
        loop=self.setup_loop(handler=handler,tool=replace(self.read,execute=wait,parallel_safe=False))
        task=asyncio.create_task(self.run_turn(loop)); await started.wait(); task.cancel()
        with self.assertRaises(asyncio.CancelledError): await task
        outcomes=[e.data['outcome'] for e in self.session.events if e.type=='tool/result']
        self.assertEqual(outcomes,['TOOL_OUTCOME_UNKNOWN','TOOL_NOT_STARTED'])
        self.assertEqual(turn_index(self.session).turns['turn-1']['end']['status'],'cancelled')
        messages_from_events(self.session.events)

    async def test_pre_request_flush_failure_sends_nothing(self):
        loop=self.setup_loop()
        with patch('agent_runtime.session.os.fsync',side_effect=OSError('disk')):
            with self.assertRaises(OSError): await self.run_turn(loop)
        self.assertEqual(self.requests,[])

    async def test_policy_disagreement_fails_before_turn(self):
        loop=self.setup_loop()
        loop.tools=ToolRuntime((self.read,),(replace(self.policy,max_tool_calls=2),))
        with self.assertRaises(ValueError): await self.run_turn(loop)
        self.assertEqual(self.session.events,())

    async def test_invalid_turn_transitions_rejected(self):
        loop=self.setup_loop(); await self.run_turn(loop)
        before=len(self.session.events)
        with self.assertRaises(ValueError):
            self.session.append('model/request',{'turn_id':'turn-1','request_id':'bad','step':3})
        self.assertEqual(len(self.session.events),before)

    async def test_saved_live_m4_journal_is_replayable(self):
        fixture=Path(__file__).parent/'fixtures/agent_loop/session.jsonl'
        data=fixture.read_text().splitlines()
        header=SessionHeader.model_validate_json(data[0])
        path=Path(self.tmp.name)/'live.jsonl'; path.write_bytes(fixture.read_bytes())
        with Session.open(path,header) as session:
            index=turn_index(session)
            self.assertEqual(index.turns['m4-live-turn']['end']['status'],'completed')
            self.assertEqual(index.turns['m4-live-turn']['requests'],2)
            self.assertEqual(index.turns['m4-live-turn']['tools'],1)
            messages=messages_from_events(session.events)
            self.assertIn('向左',messages[-1]['content'])

    async def test_final_reference_cannot_point_to_previous_turn(self):
        loop=self.setup_loop(); await self.run_turn(loop)
        old=turn_index(self.session).turns['turn-1']
        self.session.append('turn/start',{**old['start'],'turn_id':'new'})
        with self.assertRaises(ValueError):
            self.session.append('turn/end',{'turn_id':'new','status':'completed','code':'bad',
                'final_seq':old['end']['final_seq']})
        self.session.flush()
        self.assertEqual(loop.recover(self.session).status,'interrupted')

    async def test_final_flush_failure_never_delivers_uncommitted_success(self):
        loop=self.setup_loop()
        original=self.session.flush
        def fail_terminal():
            if self.session.events[-1].type=='turn/end':
                raise OSError('terminal flush failed')
            original()
        self.session.flush=fail_terminal
        with self.assertRaises(OSError): await self.run_turn(loop)
        self.reopen()
        result=await self.run_turn(loop)
        self.assertEqual(result.status,'interrupted')
        self.assertIsNone(result.content)
        self.assertEqual(len(self.requests),2)

    async def test_write_unknown_ends_loop_without_another_model_request(self):
        from support.sqlite_writer import SQLiteWriter
        from test_tool_runtime import Receipt
        from agent_runtime.model_gateway import ToolDefinition
        from agent_runtime.knowledge_tool import NodeInput
        from agent_runtime.tool_runtime import Tool
        db=SQLiteWriter(Path(self.tmp.name)/'write.db'); original=db.execute_once
        async def lost(*args):
            await original(*args)
            raise ConnectionError('response lost')
        db.execute_once=lost
        tool=Tool(ToolDefinition('record','Test operation',NodeInput),'v1',Receipt,lambda s,a:True,writer=db)
        raw=response(3); raw['choices'][0]['message']['tool_calls'][0]['function']['name']='record'
        async def handler(request): return httpx.Response(200,json=raw)
        self.scope=replace(self.scope,command_ids={'record':'business-1'})
        result=await self.run_turn(self.setup_loop(handler=handler,tool=tool,
            policy=replace(self.policy,allowed_tools=('record',))))
        self.assertEqual(result.code,'tool_outcome_unknown')
        self.assertEqual(db.count(),1)
        self.assertEqual(len(self.requests),1)

    async def test_process_kill_during_real_gateway_dispatch_no_resend(self):
        self.session.close(); self.path.unlink()
        script='''
import asyncio, os, signal, sys
from pathlib import Path
from types import SimpleNamespace
import httpx
from agent_runtime import Session, SessionHeader
from agent_runtime.agent_loop import AgentLoop
from agent_runtime.knowledge_tool import knowledge_tool
from agent_runtime.model_gateway import EntryPolicy, ModelGateway, ModelProfile
from agent_runtime.tool_runtime import ToolRuntime, Scope
from tool.knowledge_graph import KnowledgeGraph
async def main():
 h=SessionHeader.model_validate_json(sys.argv[2]); s=Session.create(Path(sys.argv[1]),h)
 async def kill(request): os.kill(os.getpid(),signal.SIGKILL)
 async with httpx.AsyncClient(transport=httpx.MockTransport(kill)) as c:
  p=EntryPolicy('graph_qa','v1','primary',mode='tools',allowed_tools=('read_knowledge',))
  t=ToolRuntime((knowledge_tool(KnowledgeGraph()),),(p,))
  g=ModelGateway({'deepseek':SimpleNamespace(chat_url='https://example.invalid/chat')},{'primary':ModelProfile('deepseek','x',frozenset({'tools'}))},(p,),t.definitions,clients={'deepseek':c})
  await AgentLoop(g,t).run(s,Scope(h,frozenset({'determine-electric-force-direction'})),turn_id='turn-1',entry_id='graph_qa',user_content='为什么不是向右？')
asyncio.run(main())
'''
        env={**os.environ,'PYTHONPATH':str(ROOT/'backend')}
        process=await asyncio.create_subprocess_exec(sys.executable,'-c',script,str(self.path),self.header.model_dump_json(),env=env,stderr=asyncio.subprocess.PIPE)
        _,stderr=await asyncio.wait_for(process.communicate(),15)
        self.assertEqual(process.returncode,-9,stderr.decode())
        self.session=Session.open(self.path,self.header)
        result=await self.run_turn(self.setup_loop())
        self.assertEqual((result.status,result.model_requests),('interrupted',1))
        self.assertEqual(self.requests,[])
        self.assertIsNone(self.setup_loop().recover(self.session))


if __name__=='__main__': unittest.main()
