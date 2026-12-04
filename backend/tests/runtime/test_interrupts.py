"""Constructed dialogue + actual question/HTTP schemas/files/SQLite/processes."""
import asyncio
from dataclasses import replace
import hashlib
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
from agent_runtime.contracts import decode, encode
from agent_runtime.interrupt_contracts import InterruptReply
from agent_runtime.interrupts import WaitingResult
from agent_runtime.knowledge_tool import NodeInput, knowledge_tool
from agent_runtime.model_gateway import EntryPolicy, ModelGateway, ModelProfile, ToolDefinition, messages_from_events
from agent_runtime.question_tool import question_tool
from agent_runtime.tool_runtime import Scope, Tool, ToolRuntime
from tool.knowledge_graph import KnowledgeGraph
from support.sqlite_writer import SQLiteWriter
from test_tool_runtime import Receipt

ROOT=Path(__file__).resolve().parents[3]
FIXTURES=Path(__file__).parent/'fixtures/model_gateway'
NODE='determine-electric-force-direction'
QUESTION='判断方向时，你是否考虑了电荷的正负？'
ANSWER='我以为电场方向就是所有电荷受力的方向。'


def tool_response(name, arguments, cid='interactive-call'):
    raw=json.loads((FIXTURES/'deepseek-live-3.json').read_text())
    raw['choices'][0]['message'].update(content='',tool_calls=[{'id':cid,'type':'function',
        'function':{'name':name,'arguments':encode(arguments)}}])
    return raw


def final_response():
    return json.loads((FIXTURES/'deepseek-live-4.json').read_text())


class InterruptTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.path=Path(self.tmp.name)/'session.jsonl'
        bank=json.loads((ROOT/'Student-Backend/prisma/question-bank-electric-fields-foundation.v1.json').read_text())
        q=next(q for s in bank['exerciseSets'] for q in s['questions'] if q['id']=='drill-ef-direction-02')
        version=hashlib.sha256(encode({k:q[k] for k in ('id','type','content','options','correctIndex','knowledgeNodeId')}).encode()).hexdigest()
        self.header=SessionHeader(session_id='s',actor_id='student-A',episode_id='e',question_id=q['id'],content_version=version)
        self.session=Session.create(self.path,self.header); self.addCleanup(lambda:self.session.close())
        self.scope=Scope(self.header,frozenset({NODE}),{'record':'business-operation'})
        self.db=SQLiteWriter(Path(self.tmp.name)/'business.db')
        self.write=Tool(ToolDefinition('record','Record a test receipt',NodeInput),'v1',Receipt,
            lambda s,a:a.node_id in s.resources,writer=self.db)
        self.tools=(knowledge_tool(KnowledgeGraph(ROOT/'backend/data/as_physics_graph.json')),question_tool(),self.write)
        self.policy=EntryPolicy('tutor','m5-v1','primary',mode='tools',
            allowed_tools=('read_knowledge','ask_student','record'),approval_tools=('record',))
        self.responses=[tool_response('ask_student',{'question':QUESTION}),final_response()]
        self.requests=[]; self.wall=1000.0; self.mono=0.0
        self.loop=self.make_loop()

    def make_loop(self,policy=None,tools=None):
        policy=policy or self.policy
        async def transport(request):
            self.requests.append(json.loads(request.content))
            return httpx.Response(200,json=self.responses.pop(0))
        client=httpx.AsyncClient(transport=httpx.MockTransport(transport)); self.addAsyncCleanup(client.aclose)
        runtime=ToolRuntime(tools or self.tools,(policy,))
        gateway=ModelGateway({'test':SimpleNamespace(chat_url='https://example.invalid/chat')},
            {'primary':ModelProfile('test','test-model',frozenset({'tools'}))},(policy,),runtime.definitions,clients={'test':client})
        return AgentLoop(gateway,runtime,clock=lambda:self.wall,monotonic=lambda:self.mono)

    async def run_turn(self):
        return await self.loop.run(self.session,self.scope,turn_id='turn-1',entry_id='tutor',user_content='为什么不是向右？')

    def reopen(self):
        self.session.close(); self.session=Session.open(self.path,self.header)

    def reply(self,waiting,action='answer',text=ANSWER,rid='reply-1'):
        return InterruptReply(interrupt_id=waiting.interrupt_id,version=waiting.version,reply_id=rid,
            action=action,text=text if action=='answer' else None)

    async def approval_wait(self):
        self.responses=[tool_response('record',{'node_id':NODE}),final_response()]
        return await self.run_turn()

    async def test_question_restart_typed_reply_and_repeat(self):
        waiting=await self.run_turn()
        self.assertIsInstance(waiting,WaitingResult)
        self.assertEqual(waiting.request,{'kind':'question','question':QUESTION})
        self.assertFalse(any(e.type=='tool/call' for e in self.session.events))
        self.reopen()
        self.assertEqual(self.loop.recover(self.session),waiting)
        self.assertEqual(await self.run_turn(),waiting)
        self.assertEqual(self.session.recover(),())
        self.assertEqual(len(self.requests),1)
        reply=self.reply(waiting)
        result=await self.loop.resume(self.session,self.scope,reply)
        self.assertEqual((result.status,result.model_requests,result.tool_calls),('completed',2,1))
        self.assertIn(ANSWER,self.requests[-1]['messages'][-1]['content'])
        self.reopen()
        self.assertEqual(await self.loop.resume(self.session,self.scope,reply),result)
        self.assertEqual(len(self.requests),2)

    async def test_approval_is_bound_to_original_call_and_deduplicated(self):
        wait=await self.approval_wait()
        self.assertEqual(wait.kind,'approval')
        self.assertEqual(wait.request['call']['arguments'],{'node_id':NODE})
        self.assertEqual(self.db.count(),0)
        self.reopen(); reply=self.reply(wait,'approve')
        result=await self.loop.resume(self.session,self.scope,reply)
        self.assertEqual(result.status,'completed')
        self.assertEqual(self.db.count(),1)
        self.reopen()
        await self.loop.resume(self.session,self.scope,reply)
        self.assertEqual(self.db.count(),1)
        self.assertEqual(len(self.requests),2)
        events=self.session.events
        decided=next(e.seq for e in events if e.type=='interrupt/decided')
        dispatch=next(e.seq for e in events if e.type=='tool/call')
        self.assertLess(decided,dispatch)

    async def test_question_reply_does_not_grant_write_permission(self):
        self.responses=[tool_response('ask_student',{'question':QUESTION}),tool_response('record',{'node_id':NODE},'write-call'),final_response()]
        question=await self.run_turn()
        with self.assertRaises(ValueError): await self.loop.resume(self.session,self.scope,self.reply(question,'approve'))
        approval=await self.loop.resume(self.session,self.scope,self.reply(question,text='批准，可以写入'))
        self.assertEqual(approval.kind,'approval')
        self.assertEqual(self.db.count(),0)
        self.assertEqual(await self.loop.resume(self.session,self.scope,self.reply(question,text='批准，可以写入')),approval)
        result=await self.loop.resume(self.session,self.scope,self.reply(approval,'deny',rid='deny-2'))
        self.assertEqual(result.code,'approval_denied')
        self.assertEqual(self.db.count(),0)

    async def test_untyped_chat_does_not_consume_wait(self):
        wait=await self.run_turn()
        with self.assertRaises(ValueError):
            await self.loop.run(self.session,self.scope,turn_id='chat',entry_id='tutor',user_content='这个词什么意思？')
        self.assertEqual(self.loop.recover(self.session),wait)
        self.assertEqual(len(self.requests),1)

    async def test_wrong_student_episode_content_and_version_rejected(self):
        wait=await self.run_turn(); before=self.path.read_bytes()
        for field in ('actor_id','episode_id','content_version','session_id','question_id'):
            scope=replace(self.scope,identity=self.header.model_copy(update={field:'different'}))
            with self.subTest(field=field),self.assertRaises(ValueError):
                await self.loop.resume(self.session,scope,self.reply(wait))
        for value in (0,2):
            with self.assertRaises(ValueError):
                reply=self.reply(wait).model_copy(update={'version':value})
                await self.loop.resume(self.session,self.scope,reply)
        self.assertEqual(before,self.path.read_bytes())

    async def test_command_scope_and_policy_changes_rejected(self):
        wait=await self.approval_wait()
        for scope in (replace(self.scope,command_ids={'record':'changed'}),replace(self.scope,resources=frozenset())):
            with self.assertRaises(ValueError): await self.loop.resume(self.session,scope,self.reply(wait,'approve'))
        changed=self.make_loop(policy=replace(self.policy,approval_tools=()))
        with self.assertRaises(ValueError): await changed.resume(self.session,self.scope,self.reply(wait,'approve'))
        self.assertEqual(self.db.count(),0)
        self.assertEqual(self.loop.recover(self.session),wait)

    async def test_current_authorization_rechecked_after_approval(self):
        wait=await self.approval_wait()
        self.loop=self.make_loop(tools=(*self.tools[:2],replace(self.write,authorize=lambda s,a:False)))
        result=await self.loop.resume(self.session,self.scope,self.reply(wait,'approve'))
        self.assertEqual(result.status,'completed')
        self.assertEqual(self.db.count(),0)
        tool_result=next(e for e in self.session.events if e.type=='tool/result')
        self.assertEqual(tool_result.data['outcome'],'TOOL_NOT_STARTED')

    async def test_expired_approval_does_not_write_or_call_model(self):
        wait=await self.approval_wait(); self.wall=wait.expires_at
        result=await self.loop.resume(self.session,self.scope,self.reply(wait,'approve'))
        self.assertEqual(result.code,'expired')
        self.assertEqual(self.db.count(),0)
        self.assertEqual(len(self.requests),1)
        messages_from_events(self.session.events)

    async def test_question_expiry_on_recovery(self):
        wait=await self.run_turn(); self.wall=wait.expires_at+1
        self.reopen()
        self.assertEqual(self.loop.recover(self.session).code,'expired')
        self.assertIsNone(self.loop.recover(self.session))

    async def test_deny_cancel_and_reply_conflict(self):
        wait=await self.approval_wait(); reply=self.reply(wait,'deny')
        result=await self.loop.resume(self.session,self.scope,reply)
        self.assertEqual(result.code,'approval_denied')
        self.assertEqual(await self.loop.resume(self.session,self.scope,reply),result)
        with self.assertRaises(ValueError): await self.loop.resume(self.session,self.scope,self.reply(wait,'approve'))
        self.assertEqual(self.db.count(),0)

    async def test_cancel_question(self):
        wait=await self.run_turn()
        result=await self.loop.resume(self.session,self.scope,self.reply(wait,'cancel'))
        self.assertEqual(result.code,'user_cancelled')
        self.assertEqual(len(self.requests),1)

    async def test_budget_is_not_reset_on_resume(self):
        self.loop=self.make_loop(policy=replace(self.policy,max_model_calls=1))
        wait=await self.run_turn()
        result=await self.loop.resume(self.session,self.scope,self.reply(wait))
        self.assertEqual(result.code,'model_request_limit')
        self.assertEqual((result.model_requests,result.tool_calls),(1,1))
        self.assertEqual(len(self.requests),1)

    async def test_wait_excludes_wall_time_but_keeps_remaining_active_time(self):
        original=self.loop.gateway.complete
        async def spend(*args,**kwargs):
            result=await original(*args,**kwargs)
            self.mono+=7.0
            return result
        self.loop.gateway.complete=spend
        self.responses=[tool_response('ask_student',{'question':QUESTION}),tool_response('ask_student',{'question':'你是否区分正负电荷？'},'q2'),final_response()]
        wait=await self.run_turn(); self.assertEqual(wait.remaining_seconds,53.0)
        self.wall+=3600; self.mono+=3600
        wait2=await self.loop.resume(self.session,self.scope,self.reply(wait))
        self.assertEqual(wait2.remaining_seconds,46.0)
        self.assertEqual(wait2.model_requests,2)
        self.reopen(); self.assertEqual(self.loop.recover(self.session),wait2)

    async def test_active_budget_exhaustion_does_not_create_wait(self):
        original=self.loop.gateway.complete
        async def spend(*args,**kwargs):
            result=await original(*args,**kwargs); self.mono+=61.0; return result
        self.loop.gateway.complete=spend
        result=await self.run_turn()
        self.assertEqual(result.code,'turn_timeout')
        self.assertFalse(any(e.type=='interrupt/asked' for e in self.session.events))

    async def test_mixed_wait_batch_runs_nothing(self):
        raw=tool_response('ask_student',{'question':QUESTION})
        raw['choices'][0]['message']['tool_calls']+=tool_response('record',{'node_id':NODE},'w')['choices'][0]['message']['tool_calls']
        self.responses=[raw,final_response()]
        result=await self.run_turn()
        self.assertEqual(result.status,'completed')
        self.assertFalse(any(e.type=='interrupt/asked' or e.type=='tool/call' for e in self.session.events))
        self.assertEqual(self.db.count(),0)

    async def test_direct_executor_cannot_bypass_pending_approval(self):
        wait=await self.approval_wait()
        with self.assertRaises(ValueError):
            await self.loop.tools.execute_pending(self.session,self.scope,entry_id='tutor',policy_version='m5-v1')
        self.assertEqual(self.loop.recover(self.session),wait)
        self.assertEqual(self.db.count(),0)

    async def test_decision_fsync_failure_prevents_write(self):
        wait=await self.approval_wait()
        with patch('agent_runtime.session.os.fsync',side_effect=OSError('disk')):
            with self.assertRaises(OSError): await self.loop.resume(self.session,self.scope,self.reply(wait,'approve'))
        self.assertEqual(self.db.count(),0)
        self.reopen()
        result=self.loop.recover(self.session)
        self.assertEqual(result.status,'interrupted')
        self.assertEqual(self.db.count(),0)

    async def test_wait_fsync_failure_not_delivered_as_waiting(self):
        original=self.session.flush
        def fail():
            if self.session.events[-1].type=='interrupt/asked': raise OSError('disk')
            original()
        self.session.flush=fail
        with self.assertRaises(OSError): await self.run_turn()
        self.reopen()
        self.assertEqual(self.loop.recover(self.session).status,'interrupted')

    async def test_concurrent_duplicate_reply_executes_once(self):
        entered=asyncio.Event(); release=asyncio.Event()
        original=self.db.execute_once
        async def held(*args):
            value=await original(*args)
            entered.set(); await release.wait()
            return value
        self.db.execute_once=held
        wait=await self.approval_wait(); reply=self.reply(wait,'approve')
        first=asyncio.create_task(self.loop.resume(self.session,self.scope,reply))
        await entered.wait()
        try:
            with self.assertRaises(SessionBusy): await self.loop.resume(self.session,self.scope,reply)
            self.assertEqual(self.db.count(),1)
        finally:
            release.set()
            result=await first
        self.assertEqual(await self.loop.resume(self.session,self.scope,reply),result)
        self.assertEqual(self.db.count(),1)
        self.assertEqual(len(self.requests),2)

    async def test_tool_budget_persists_across_question_reply(self):
        self.loop=self.make_loop(policy=replace(self.policy,max_tool_calls=1))
        self.responses=[tool_response('ask_student',{'question':QUESTION}),tool_response('read_knowledge',{'node_id':NODE},'read-2')]
        wait=await self.run_turn()
        result=await self.loop.resume(self.session,self.scope,self.reply(wait))
        self.assertEqual((result.code,result.tool_calls),('tool_call_limit',1))
        calls=[e.data['call_id'] for e in self.session.events if e.type=='tool/call']
        self.assertEqual(calls,['interactive-call'])

    async def test_lost_write_response_after_approval_stays_unknown(self):
        original=self.db.execute_once
        async def lost(*args):
            await original(*args)
            raise ConnectionError('lost acknowledgement')
        self.db.execute_once=lost
        wait=await self.approval_wait(); reply=self.reply(wait,'approve')
        result=await self.loop.resume(self.session,self.scope,reply)
        self.assertEqual(result.code,'tool_outcome_unknown')
        self.reopen()
        self.assertEqual(await self.loop.resume(self.session,self.scope,reply),result)
        self.assertEqual(self.db.count(),1)
        self.assertEqual(len(self.requests),1)

    async def test_approval_ui_is_detached_from_original_parameters(self):
        wait=await self.approval_wait()
        wait.request['call']['arguments']['node_id']='changed-by-ui'
        await self.loop.resume(self.session,self.scope,self.reply(wait,'approve'))
        with self.db.connect() as db:
            self.assertEqual(db.execute('SELECT node_id FROM effects').fetchone()[0],NODE)

    async def test_revoked_resources_still_allow_cancellation(self):
        wait=await self.approval_wait()
        result=await self.loop.resume(self.session,replace(self.scope,resources=frozenset()),self.reply(wait,'cancel'))
        self.assertEqual(result.code,'user_cancelled')
        self.assertEqual(self.db.count(),0)

    async def test_server_expiry_cannot_be_forged(self):
        wait=await self.run_turn()
        with self.assertRaises(ValueError): await self.loop.resume(self.session,self.scope,self.reply(wait,'expire'))
        self.assertEqual(self.loop.recover(self.session),wait)

    async def test_reply_id_not_reusable_for_next_wait(self):
        self.responses=[tool_response('ask_student',{'question':QUESTION}),tool_response('ask_student',{'question':'再解释一次'},'q2'),final_response()]
        wait=await self.run_turn(); wait2=await self.loop.resume(self.session,self.scope,self.reply(wait))
        with self.assertRaises(ValueError): await self.loop.resume(self.session,self.scope,self.reply(wait2))
        self.assertEqual(self.loop.recover(self.session),wait2)

    async def test_process_restart_after_decision_never_replays_approved_write(self):
        wait=await self.approval_wait(); reply=self.reply(wait,'approve'); self.session.close()
        script='''
import os,signal,sys
from pathlib import Path
from agent_runtime import Session,SessionHeader
from agent_runtime.interrupt_contracts import InterruptReply
s=Session.open(Path(sys.argv[1]),SessionHeader.model_validate_json(sys.argv[2]))
r=InterruptReply.model_validate_json(sys.argv[3])
s.append('interrupt/decided',{**r.model_dump(),'turn_id':'turn-1','decided_at':1001.0});s.flush()
os.kill(os.getpid(),signal.SIGKILL)
'''
        env={**os.environ,'PYTHONPATH':str(ROOT/'backend')}
        proc=await asyncio.create_subprocess_exec(sys.executable,'-c',script,str(self.path),self.header.model_dump_json(),reply.model_dump_json(),env=env,stderr=asyncio.subprocess.PIPE)
        _,stderr=await asyncio.wait_for(proc.communicate(),15)
        self.assertEqual(proc.returncode,-9,stderr.decode())
        self.session=Session.open(self.path,self.header)
        result=await self.loop.resume(self.session,self.scope,reply)
        self.assertEqual(result.status,'interrupted')
        self.assertEqual(self.db.count(),0)
        self.assertEqual(len(self.requests),1)
