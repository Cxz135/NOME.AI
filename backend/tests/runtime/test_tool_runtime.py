"""Real graph, journal, SQLite transactions, captured provider call and process crash."""
import asyncio
from dataclasses import replace
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from agent_runtime import Session, SessionHeader, SessionBusy
from agent_runtime.contracts import Contract, decode
from agent_runtime.knowledge_tool import NodeInput, knowledge_tool
from agent_runtime.model_gateway import EntryPolicy, ToolDefinition, messages_from_events
from agent_runtime.tool_runtime import Scope, Tool, ToolRuntime, command_fingerprint
from tool.knowledge_graph import KnowledgeGraph
from support.sqlite_writer import SQLiteWriter

ROOT = Path(__file__).resolve().parents[3]
NODE = 'determine-electric-force-direction'


class Receipt(Contract):
    receipt: int
    node_id: str


class ToolTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name)/'session.jsonl'
        self.header = SessionHeader(session_id='s', actor_id='student-A', episode_id='e',
            question_id='drill-ef-direction-02', content_version='test-content')
        self.session = Session.create(self.path, self.header)
        self.addCleanup(lambda: self.session.close())
        self.scope = Scope(self.header, frozenset({NODE}), {'record': 'business-operation-1'})
        self.read = knowledge_tool(KnowledgeGraph(ROOT/'backend/data/as_physics_graph.json'))
        self.db = SQLiteWriter(Path(self.tmp.name)/'business.db')
        self.write = Tool(ToolDefinition('record', 'Test write', NodeInput), 'v1', Receipt,
            lambda scope,args: args.node_id in scope.resources, writer=self.db)
        self.policy = EntryPolicy('test', 'v1', 'primary', mode='tools', allowed_tools=('read_knowledge','record'))

    def runtime(self, read=None, write=None, **kwargs):
        return ToolRuntime((read or self.read, write or self.write), (self.policy,), **kwargs)

    def declare(self, *calls):
        self.session.append('assistant/message', {'content':'', 'tool_calls':[
            {'call_id':cid,'name':name,'arguments':args} for cid,name,args in calls]})

    async def run_tools(self, runtime=None, scope=None):
        return await (runtime or self.runtime()).execute_pending(self.session, scope or self.scope,
            entry_id='test', policy_version='v1')

    def reopen(self):
        self.session.close()
        self.session = Session.open(self.path, self.header)

    async def test_captured_provider_call_real_graph_and_ui_separation(self):
        raw=json.loads((Path(__file__).parent/'fixtures/model_gateway/deepseek-live-3.json').read_text())
        call=raw['choices'][0]['message']['tool_calls'][0]
        self.declare((call['id'],call['function']['name'],json.loads(call['function']['arguments'])))
        runtime=self.runtime(); results=await self.run_tools(runtime)
        self.assertEqual(decode(results[0].data['content'])['value']['id'],NODE)
        self.reopen()
        view=runtime.present(self.session,results[0])
        self.assertEqual(view['ui_meta']['kind'],'knowledge_node')
        self.assertNotIn('ui_meta',messages_from_events(self.session.events)[-1]['content'])
        self.assertEqual(await self.run_tools(),())

    async def test_arguments_permissions_identity_and_policy(self):
        for args, scope, code in [({'node_id':NODE,'actor_id':'victim'},self.scope,'invalid_arguments'),
                ({'node_id':NODE},replace(self.scope,resources=frozenset()),'forbidden')]:
            self.declare((code,'read_knowledge',args))
            result=(await self.run_tools(scope=scope))[0]
            self.assertEqual(result.data['outcome'],'TOOL_NOT_STARTED')
            self.assertEqual(decode(result.data['content'])['error'],code)
        with self.assertRaises(ValueError):
            await self.run_tools(scope=replace(self.scope,identity=self.header.model_copy(update={'actor_id':'B'})))
        with self.assertRaises(ValueError):
            await self.runtime().execute_pending(self.session,self.scope,entry_id='test',policy_version='old')

    async def test_parallel_completion_and_write_barrier(self):
        order=[]; released=asyncio.Event()
        async def read(args,scope):
            if args.node_id=='slow': await released.wait()
            else: released.set()
            order.append(args.node_id)
            return {'id':args.node_id,'name':'x','type':'Skill'}
        r=replace(self.read, execute=read,authorize=lambda s,a:True)
        original=self.db.execute_once
        async def write(*args):
            self.assertEqual(order,['fast','slow']); order.append('write')
            return await original(*args)
        self.db.execute_once=write
        self.declare(('a','read_knowledge',{'node_id':'slow'}),('b','read_knowledge',{'node_id':'fast'}),('c','record',{'node_id':NODE}))
        results=await self.run_tools(self.runtime(read=r))
        self.assertEqual(order,['fast','slow','write'])
        self.assertEqual([e.data['call_id'] for e in results],['a','b','c'])
        self.assertEqual([e.data['call_id'] for e in self.session.events if e.type=='tool/result'],['b','a','c'])

    async def test_lost_response_restart_new_call_reuses_committed_result(self):
        original=self.db.execute_once
        async def lost(*args):
            await original(*args)
            raise ConnectionError('private data must not leak')
        self.db.execute_once=lost
        self.declare(('first','record',{'node_id':NODE}))
        result=(await self.run_tools())[0]
        self.assertEqual(result.data['outcome'],'TOOL_OUTCOME_UNKNOWN')
        self.assertNotIn('private',result.data['content'])
        self.reopen(); self.db.execute_once=original
        self.declare(('second','record',{'node_id':NODE}))
        result=(await self.run_tools())[0]
        self.assertEqual(result.data['outcome'],'success')
        self.assertEqual(self.db.count(),1)

    async def test_missing_receipt_after_dispatch_never_reexecutes(self):
        args=NodeInput(node_id=NODE)
        self.declare(('first','record',args.model_dump()))
        self.session.append('tool/call',{'call_id':'first','dispatch':{'entry_id':'test','policy_version':'v1',
            'tool_version':'v1','command_id':'business-operation-1','fingerprint':command_fingerprint(self.write,self.scope,args)}})
        self.session.flush(); self.reopen(); self.session.recover()
        self.declare(('second','record',args.model_dump()))
        self.assertEqual((await self.run_tools())[0].data['outcome'],'TOOL_OUTCOME_UNKNOWN')
        self.assertEqual(self.db.count(),0)

    async def test_command_conflict_and_missing_grant(self):
        self.declare(('first','record',{'node_id':NODE})); await self.run_tools()
        self.declare(('second','record',{'node_id':'other'}))
        result=(await self.run_tools(scope=replace(self.scope,resources=frozenset({'other'}))))[0]
        self.assertEqual(decode(result.data['content'])['error'],'command_conflict')
        self.declare(('third','record',{'node_id':NODE}))
        result=(await self.run_tools(scope=replace(self.scope,command_ids={})))[0]
        self.assertEqual(decode(result.data['content'])['error'],'command_required')
        self.assertEqual(self.db.count(),1)

    async def test_flush_failure_prevents_effect(self):
        self.declare(('a','record',{'node_id':NODE}))
        with patch('agent_runtime.session.os.fsync',side_effect=OSError('disk failure')):
            with self.assertRaises(OSError): await self.run_tools()
        self.assertEqual(self.db.count(),0)

    async def test_renderer_failure_never_reexecutes(self):
        def broken(value): raise ValueError('private')
        runtime=self.runtime(write=replace(self.write,present_ui=broken))
        self.declare(('a','record',{'node_id':NODE})); result=(await self.run_tools(runtime))[0]
        for _ in range(2): self.assertEqual(runtime.present(self.session,result)['presentation_error'],'ui_render_failed')
        self.assertEqual(self.db.count(),1)

    async def test_timeout_and_invalid_output(self):
        async def slow(*args): await asyncio.sleep(1)
        self.declare(('a','read_knowledge',{'node_id':NODE}))
        result=(await self.run_tools(self.runtime(read=replace(self.read,execute=slow,timeout_seconds=.01))))[0]
        self.assertEqual(decode(result.data['content'])['error'],'timeout')
        async def invalid(*args): return {'id':NODE,'name':'x','type':'Skill','invented':True}
        self.declare(('b','read_knowledge',{'node_id':NODE}))
        self.assertEqual((await self.run_tools(self.runtime(read=replace(self.read,execute=invalid))))[0].data['outcome'],'error')

    async def test_cancellation_and_executor_lease(self):
        started=asyncio.Event()
        async def wait(*args): started.set(); await asyncio.Event().wait()
        self.declare(('a','read_knowledge',{'node_id':NODE}))
        task=asyncio.create_task(self.run_tools(self.runtime(read=replace(self.read,execute=wait))))
        await started.wait()
        with self.assertRaises(SessionBusy): await self.run_tools()
        with self.assertRaises(SessionBusy): self.session.recover()
        task.cancel()
        with self.assertRaises(asyncio.CancelledError): await task
        self.assertEqual(self.session.events[-1].data['outcome'],'TOOL_OUTCOME_UNKNOWN')
        self.assertEqual(self.session.recover(),())

    async def test_unknown_tool_and_entry_allowlist(self):
        policy=replace(self.policy,allowed_tools=('read_knowledge',))
        runtime=ToolRuntime((self.read,self.write),(policy,))
        self.declare(('a','record',{'node_id':NODE}),('b','nonexistent',{}))
        results=await self.run_tools(runtime)
        self.assertTrue(all(e.data['outcome']=='TOOL_NOT_STARTED' for e in results))
        self.assertEqual(self.db.count(),0)

    async def test_cross_session_command_conflict_is_checked_in_database(self):
        self.declare(('a','record',{'node_id':NODE})); await self.run_tools()
        self.session.close()
        self.header=self.header.model_copy(update={'session_id':'s2','actor_id':'student-B'})
        self.session=Session.create(Path(self.tmp.name)/'second.jsonl',self.header)
        self.scope=replace(self.scope,identity=self.header)
        self.declare(('b','record',{'node_id':NODE}))
        result=(await self.run_tools())[0]
        self.assertEqual(decode(result.data['content'])['error'],'command_conflict')
        self.assertEqual(self.db.count(),1)

    async def test_concurrency_limit(self):
        active=0; peak=0
        original=self.read.execute
        async def read(*args):
            nonlocal active,peak
            active+=1; peak=max(peak,active)
            await asyncio.sleep(.005)
            active-=1
            return await original(*args)
        self.declare(*[(str(i),'read_knowledge',{'node_id':NODE}) for i in range(7)])
        await self.run_tools(self.runtime(read=replace(self.read,execute=read),max_parallel=2))
        self.assertEqual(peak,2)

    async def test_result_flush_failure_keeps_committed_business_receipt(self):
        original=self.db.execute_once
        async def write(*args):
            value=await original(*args)
            # Fail only the result barrier, after the real transaction committed.
            self.session.flush=lambda: (_ for _ in ()).throw(OSError('disk'))
            return value
        self.db.execute_once=write
        self.declare(('a','record',{'node_id':NODE}))
        with self.assertRaises(OSError): await self.run_tools()
        with self.assertRaises(ValueError): self.runtime().present(self.session,self.session.events[-1])
        self.reopen(); self.session.recover(); self.db.execute_once=original
        self.declare(('b','record',{'node_id':NODE}))
        self.assertEqual((await self.run_tools())[0].data['outcome'],'success')
        self.assertEqual(self.db.count(),1)

    async def test_real_graph_shapes_and_missing_fields(self):
        graph=KnowledgeGraph(ROOT/'backend/data/as_physics_graph.json')
        for node in graph.list_nodes():
            self.read.output_model.model_validate(node,strict=True)
        node=next(n for n in graph.list_nodes() if 'definition' not in n)
        self.declare(('a','read_knowledge',{'node_id':node['id']}))
        result=(await self.run_tools(scope=replace(self.scope,resources=frozenset({node['id']}))))[0]
        self.assertNotIn('definition',decode(result.data['content'])['value'])
        self.assertNotIn('reviewStatus',decode(result.data['content'])['value'])

    async def test_actual_process_kill_after_database_commit(self):
        self.session.close(); self.path.unlink()
        script='''
import asyncio, os, signal, sys
from pathlib import Path
from agent_runtime import Session, SessionHeader
from agent_runtime.contracts import Contract
from agent_runtime.knowledge_tool import NodeInput
from agent_runtime.model_gateway import EntryPolicy, ToolDefinition
from agent_runtime.tool_runtime import Scope, Tool, ToolRuntime
from support.sqlite_writer import SQLiteWriter
class Receipt(Contract):
 receipt: int
 node_id: str
async def main():
 h=SessionHeader.model_validate_json(sys.argv[2]); s=Session.create(Path(sys.argv[1]),h)
 db=SQLiteWriter(sys.argv[3]); original=db.execute_once
 async def kill(*args):
  await original(*args)
  os.kill(os.getpid(),signal.SIGKILL)
 db.execute_once=kill
 t=Tool(ToolDefinition('record','Test',NodeInput),'v1',Receipt,lambda s,a:True,writer=db)
 p=EntryPolicy('test','v1','primary',mode='tools',allowed_tools=('record',))
 s.append('assistant/message',{'content':'','tool_calls':[{'call_id':'killed','name':'record','arguments':{'node_id':sys.argv[4]}}]})
 await ToolRuntime((t,),(p,)).execute_pending(s,Scope(h,command_ids={'record':'business-operation-1'}),entry_id='test',policy_version='v1')
asyncio.run(main())
'''
        env={**os.environ,'PYTHONPATH':os.pathsep.join([str(ROOT/'backend'),str(Path(__file__).parent)])}
        proc=await asyncio.create_subprocess_exec(sys.executable,'-c',script,str(self.path),self.header.model_dump_json(),str(self.db.path),NODE,env=env,stderr=asyncio.subprocess.PIPE)
        _,stderr=await asyncio.wait_for(proc.communicate(),15)
        self.assertEqual(proc.returncode,-9,stderr.decode())
        self.session=Session.open(self.path,self.header)
        self.assertEqual(self.session.recover()[0].data['outcome'],'TOOL_OUTCOME_UNKNOWN')
        self.declare(('new','record',{'node_id':NODE}))
        self.assertEqual((await self.run_tools())[0].data['outcome'],'success')
        self.assertEqual(self.db.count(),1)
