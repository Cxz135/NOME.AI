"""Real question/graph + captured provider envelopes through actual HTTP encoding."""
from dataclasses import replace
import hashlib
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest

import httpx
from agent_runtime import Session, SessionHeader
from agent_runtime.agent_loop import AgentLoop, turn_index
from agent_runtime.context import ContextBuilder, ContextError
from agent_runtime.contracts import encode, decode
from agent_runtime.interrupt_contracts import InterruptReply
from agent_runtime.knowledge_tool import knowledge_tool
from agent_runtime.model_gateway import EntryPolicy, GatewayError, ModelGateway, ModelProfile, messages_from_events
from agent_runtime.question_tool import question_tool
from agent_runtime.tool_runtime import Scope, ToolRuntime
from tool.knowledge_graph import KnowledgeGraph
from scripts.smoke_model_gateway import Direction

ROOT=Path(__file__).resolve().parents[3]
FIXTURES=Path(__file__).parent/'fixtures/model_gateway'
NODE='determine-electric-force-direction'


def response(number):
    return json.loads((FIXTURES/f'deepseek-live-{number}.json').read_text())


class ContextTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.path=Path(self.tmp.name)/'session.jsonl'
        bank=json.loads((ROOT/'Student-Backend/prisma/question-bank-electric-fields-foundation.v1.json').read_text())
        self.question=next(q for s in bank['exerciseSets'] for q in s['questions'] if q['id']=='drill-ef-direction-02')
        keys=('id','type','content','options','correctIndex','knowledgeNodeId')
        version=hashlib.sha256(encode({k:self.question[k] for k in keys}).encode()).hexdigest()
        self.header=SessionHeader(session_id='context-test',actor_id='A',episode_id='episode',
            question_id=self.question['id'],content_version=version)
        self.session=Session.create(self.path,self.header); self.addCleanup(lambda:self.session.close())
        self.scope=Scope(self.header,frozenset({NODE}))
        self.policy=EntryPolicy('tutor','v1','primary',mode='tools',allowed_tools=('read_knowledge','ask_student'),context_max_bytes=12000)
        self.read=knowledge_tool(KnowledgeGraph(ROOT/'backend/data/as_physics_graph.json'))
        self.requests=[]; self.responses=[]
        self.loop=self.make_loop()

    def make_loop(self,policies=None,model='fixture-alias'):
        policies=policies or (self.policy,)
        async def transport(request):
            self.requests.append(request)
            return httpx.Response(200,json=self.responses.pop(0) if self.responses else response(4))
        client=httpx.AsyncClient(transport=httpx.MockTransport(transport)); self.addAsyncCleanup(client.aclose)
        runtime=ToolRuntime((self.read,question_tool()),policies)
        gateway=ModelGateway({'fixture':SimpleNamespace(chat_url='https://example.invalid/chat')},
            {'primary':ModelProfile('fixture',model,frozenset({'tools','text','json'}))},policies,
            runtime.definitions,clients={'fixture':client})
        return AgentLoop(gateway,runtime)

    async def run_turn(self,tid,text=None,system='',entry='tutor',scope=None):
        return await self.loop.run(self.session,scope or self.scope,turn_id=tid,entry_id=entry,
            user_content=text or self.question['content'],system_prompt=system)

    def start(self,tid='current',text='为什么不是向右？',system='',entry='tutor',scope=None):
        scope=scope or self.scope; p=self.loop.gateway.policy(entry)
        self.session.append('turn/start',{'turn_id':tid,'input_hash':'constructed-context-test',
            'entry_id':entry,'policy_version':p.version,'max_model_calls':p.max_model_calls,
            'max_tool_calls':p.max_tool_calls,'timeout_seconds':float(p.turn_timeout_seconds),
            'context':self.loop.context.binding(scope,entry).model_dump()})
        if system: self.session.append('system/message',{'content':system})
        self.session.append('user/message',{'content':text}); self.session.flush()

    def build(self,tid='current',scope=None,entry='tutor'):
        return self.loop.context.build(self.session,scope or self.scope,entry_id=entry,turn_id=tid)

    def reopen(self):
        self.session.close(); self.session=Session.open(self.path,self.header)

    async def test_actual_request_bytes_equal_audit_and_utf8(self):
        result=await self.run_turn('t1','负电荷向左？🙂','解释电荷正负。')
        self.assertEqual(result.status,'completed')
        request=self.requests[0]
        audit=next(e.data['context'] for e in self.session.events if e.type=='model/request')
        self.assertEqual(audit['request_bytes'],len(request.content))
        self.assertEqual(audit['request_hash'],hashlib.sha256(request.content).hexdigest())
        self.assertGreater(len(request.content),len(request.content.decode('utf-8')))
        self.assertEqual(request.headers['content-type'],'application/json')
        self.assertEqual(int(request.headers['content-length']),len(request.content))
        self.assertEqual(EntryPolicy('x','1','m').context_max_bytes,65536)

    async def test_old_system_instructions_are_removed(self):
        await self.run_turn('old',system='旧规则：永远只回答向右。')
        await self.run_turn('new',system='新规则：依据电荷正负判断。')
        messages=json.loads(self.requests[-1].content)['messages']
        self.assertEqual([m['content'] for m in messages if m['role']=='system'],['新规则：依据电荷正负判断。'])
        self.assertNotIn('旧规则',json.dumps(messages,ensure_ascii=False))
        await self.run_turn('empty-system')
        self.assertFalse(any(m['role']=='system' for m in json.loads(self.requests[-1].content)['messages']))

    async def test_whole_turn_pruning_keeps_current_input_and_recent_history(self):
        old='旧问题：'+self.question['content']*35
        recent='近期问题：'+self.question['content']*35
        current='当前问题：'+self.question['content']*35
        await self.run_turn('old',old)
        await self.run_turn('recent',recent)
        result=await self.run_turn('current',current)
        self.assertEqual(result.status,'completed')
        request=json.loads(self.requests[-1].content)
        self.assertIn(current,[m['content'] for m in request['messages']])
        self.assertIn(recent,[m['content'] for m in request['messages']])
        self.assertNotIn(old,[m['content'] for m in request['messages']])
        self.assertTrue(all(len(r.content)<=self.policy.context_max_bytes for r in self.requests))
        self.assertIn(old,self.path.read_text())  # Context pruning never deletes history.

    async def test_foreign_entry_version_and_scope_history_excluded(self):
        second=replace(self.policy,entry_id='graph')
        self.loop=self.make_loop((self.policy,second))
        await self.run_turn('private','历史题内数据 ONLY_TUTOR')
        await self.run_turn('different-entry','graph request',entry='graph')
        self.assertNotIn('ONLY_TUTOR',self.requests[-1].content.decode())
        self.loop=self.make_loop((replace(self.policy,version='v2'),))
        await self.run_turn('different-version','version request')
        self.assertNotIn('ONLY_TUTOR',self.requests[-1].content.decode())
        await self.run_turn('scoped','SCOPE_SECRET')
        await self.run_turn('revoked','permission changed',scope=replace(self.scope,resources=frozenset()))
        self.assertNotIn('SCOPE_SECRET',self.requests[-1].content.decode())

    async def test_current_input_overflow_never_spends_model_request(self):
        result=await self.run_turn('big','中文🙂'*10000)
        self.assertEqual((result.code,result.model_requests),('context_overflow',0))
        self.assertEqual(self.requests,[])
        self.assertFalse(any(e.type=='model/request' for e in self.session.events))
        self.assertIn('中文',self.path.read_text())

    async def test_current_tool_chain_is_never_shortened_to_fit(self):
        self.start()
        self.session.append('assistant/message',{'content':'','tool_calls':[{'call_id':'big','name':'read_knowledge','arguments':{'node_id':NODE}}]})
        self.session.append('tool/call',{'call_id':'big'})
        self.session.append('tool/result',{'call_id':'big','outcome':'success','content':encode({'value':{'definition':'电场'*10000}})})
        self.session.flush(); before=self.path.read_bytes()
        with self.assertRaises(ContextError) as error: self.build()
        self.assertEqual(error.exception.code,'context_overflow')
        self.assertEqual(before,self.path.read_bytes())
        self.assertEqual(self.requests,[])

    async def test_pending_call_is_not_silently_dropped(self):
        self.start()
        self.session.append('assistant/message',{'content':'','tool_calls':[{'call_id':'a','name':'read_knowledge','arguments':{'node_id':NODE}}]})
        self.session.flush()
        with self.assertRaises(ContextError) as error: self.build()
        self.assertEqual(error.exception.code,'context_not_ready')

    async def test_out_of_order_results_remain_paired_and_ordered(self):
        self.start()
        calls=[{'call_id':cid,'name':'read_knowledge','arguments':{'node_id':NODE}} for cid in ('a','b')]
        self.session.append('assistant/message',{'content':'','tool_calls':calls})
        for cid in ('a','b'): self.session.append('tool/call',{'call_id':cid})
        for cid in ('b','a'): self.session.append('tool/result',{'call_id':cid,'outcome':'error','content':cid})
        self.session.flush()
        messages=self.build().request.messages
        self.assertEqual([m['tool_call_id'] for m in messages if m['role']=='tool'],['a','b'])
        self.assertTrue(all(decode(m['content'])['outcome']=='error' for m in messages if m['role']=='tool'))
        self.loop.gateway._history(messages)

    async def test_same_context_rebuild_is_deterministic_and_detached(self):
        self.start(); before=self.path.read_bytes(); projection=self.build()
        projection.request.messages[0]['content']='tampered'
        projection.audit['retained_turn_ids'].append('fake')
        self.reopen()
        self.assertEqual(projection,self.build())
        self.assertEqual(before,self.path.read_bytes())
        self.loop.context.validate(projection,self.session,self.scope,entry_id='tutor',turn_id='current')

    async def test_projection_identity_and_source_invalidation(self):
        self.start(); projection=self.build()
        for field in ('actor_id','session_id','episode_id','question_id','content_version'):
            scope=replace(self.scope,identity=self.header.model_copy(update={field:'different'}))
            with self.subTest(field=field),self.assertRaises(ContextError):
                self.loop.context.validate(projection,self.session,scope,entry_id='tutor',turn_id='current')
        self.session.append('assistant/message',{'content':'new event'}); self.session.flush()
        with self.assertRaises(ContextError):
            self.loop.context.validate(projection,self.session,self.scope,entry_id='tutor',turn_id='current')

    async def test_uncommitted_source_cannot_be_projected(self):
        self.start(); self.session.append('user/message',{'content':'not durable'})
        with self.assertRaises(ContextError) as error: self.build()
        self.assertEqual(error.exception.code,'context_requires_durable_source')

    async def test_excerpt_is_exactly_sourced_not_new_learning_claim(self):
        self.responses=[response(3),response(4)]
        await self.run_turn('old',self.question['content']*10)
        self.start()
        excerpt=self.loop.context.excerpt(self.session,self.scope,entry_id='tutor',turn_id='old')
        data=excerpt.payload
        self.assertTrue(data['incomplete'])
        self.assertEqual(data['identity'],self.header.model_dump())
        tool=next(r for r in data['records'] if r['role']=='tool')
        self.assertTrue(tool['content_omitted']); self.assertEqual(tool['outcome'],'success')
        self.assertNotIn('content',tool)
        source=self.session.events[tool['source_seq']]
        self.assertEqual(tool['event_hash'],hashlib.sha256(source.line()).hexdigest())
        self.loop.context.validate_excerpt(excerpt,self.session,self.scope,entry_id='tutor')
        changed=replace(excerpt,_payload_json=excerpt._payload_json.replace('historical_excerpt','invented_mastery'))
        with self.assertRaises(ContextError): self.loop.context.validate_excerpt(changed,self.session,self.scope,entry_id='tutor')
        data['records'].clear()
        self.assertTrue(excerpt.payload['records'])

    async def test_excerpt_rejected_after_model_or_policy_or_scope_change(self):
        await self.run_turn('old')
        excerpt=self.loop.context.excerpt(self.session,self.scope,entry_id='tutor',turn_id='old')
        changed=self.make_loop(model='other-model')
        with self.assertRaises(ContextError): changed.context.validate_excerpt(excerpt,self.session,self.scope,entry_id='tutor')
        with self.assertRaises(ContextError): self.loop.context.validate_excerpt(excerpt,self.session,replace(self.scope,resources=frozenset()),entry_id='tutor')
        changed=self.make_loop((replace(self.policy,version='v2'),))
        with self.assertRaises(ContextError): changed.context.validate_excerpt(excerpt,self.session,self.scope,entry_id='tutor')

    async def test_json_schema_and_tools_count_toward_actual_body_budget(self):
        p=replace(self.policy,mode='json',allowed_tools=(),output_model=Direction)
        self.loop=self.make_loop((p,)); self.responses=[response(2)]
        result=await self.run_turn('json','负电荷方向')
        self.assertEqual(result.status,'completed')
        raw=self.requests[-1].content; body=json.loads(raw)
        self.assertEqual(body['response_format'],{'type':'json_object'})
        self.assertIn('schema',body['messages'][0]['content'])
        audit=next(e.data['context'] for e in self.session.events if e.type=='model/request')
        self.assertEqual(audit['request_bytes'],len(raw))
        tiny=replace(p,context_max_bytes=1)
        tiny_loop=self.make_loop((tiny,))
        with self.assertRaises(GatewayError) as error: await tiny_loop.gateway.complete('tutor',[{'role':'user','content':'x'}])
        self.assertEqual(error.exception.code,'context_overflow')
        self.assertEqual(len(self.requests),1)

    async def test_prepared_request_tampering_and_configuration_drift_rejected(self):
        prepared=self.loop.gateway.prepare('tutor',[{'role':'user','content':'x'}])
        for value in (replace(prepared,body=b'{}'),replace(prepared,entry_id='other')):
            with self.assertRaises(GatewayError) as error: await self.loop.gateway.complete('tutor',value)
            self.assertEqual(error.exception.code,'invalid_request')
        other=self.make_loop(model='changed-model')
        with self.assertRaises(GatewayError): await other.gateway.complete('tutor',prepared)
        self.assertEqual(self.requests,[])

    async def test_waiting_reply_remains_in_current_context(self):
        raw=response(3)
        call=raw['choices'][0]['message']['tool_calls'][0]
        call['function']={'name':'ask_student','arguments':encode({'question':'你是否考虑了负号？'})}
        self.responses=[raw,response(4)]
        wait=await self.run_turn('wait',system='当前导师规则')
        with self.assertRaises(ContextError): self.build('wait')
        reply=InterruptReply(interrupt_id=wait.interrupt_id,version=wait.version,reply_id='r',action='answer',text='我忽略了负号。')
        result=await self.loop.resume(self.session,self.scope,reply)
        self.assertEqual(result.status,'completed')
        messages=json.loads(self.requests[-1].content)['messages']
        self.assertEqual([m['role'] for m in messages],['system','user','assistant','tool'])
        self.assertIn('我忽略了负号',messages[-1]['content'])

    async def test_oversized_waiting_reply_fails_without_new_request(self):
        raw=response(3); raw['choices'][0]['message']['tool_calls'][0]['function']={'name':'ask_student','arguments':encode({'question':'解释一下？'})}
        self.responses=[raw]
        wait=await self.run_turn('wait')
        result=await self.loop.resume(self.session,self.scope,InterruptReply(interrupt_id=wait.interrupt_id,
            version=wait.version,reply_id='huge',action='answer',text='保留原话'*10000))
        self.assertEqual((result.code,result.model_requests),('context_overflow',1))
        self.assertEqual(len(self.requests),1)

    async def test_old_call_ids_still_unique_when_history_is_excluded(self):
        self.responses=[response(3),response(4)]
        await self.run_turn('old')
        # Same global call id, but no original call in the new entry's context.
        p2=replace(self.policy,entry_id='other')
        self.loop=self.make_loop((self.policy,p2)); self.responses=[response(3)]
        result=await self.run_turn('new',entry='other')
        self.assertEqual(result.code,'duplicate_tool_call_id')
        self.assertEqual(sum(e.type=='tool/call' for e in self.session.events),1)
        self.assertFalse(any('tool_calls' in m for m in json.loads(self.requests[-1].content)['messages']))

    async def test_automatic_excerpt_omits_large_historical_tool_body(self):
        original=self.read.execute
        async def expanded(args,scope):
            node=await original(args,scope)
            return {**node,'definition':node['definition']*50}
        self.read=replace(self.read,execute=expanded)
        self.loop=self.make_loop()
        self.responses=[response(3),response(4),response(4)]
        self.assertEqual((await self.run_turn('old')).status,'completed')
        self.assertEqual((await self.run_turn('current',self.question['content']*60)).status,'completed')
        audits=[e.data['context'] for e in self.session.events if e.type=='model/request']
        self.assertEqual(audits[-1]['excerpt_turn_ids'],['old'])
        messages=json.loads(self.requests[-1].content)['messages']
        quoted=next(m['content'] for m in messages if m['content'].startswith('Quoted historical excerpt'))
        excerpt=json.loads(quoted.split('\n',1)[1])
        tool=next(r for r in excerpt['records'] if r['role']=='tool')
        self.assertTrue(tool['content_omitted'])
        self.assertGreater(tool['original_content_bytes'],5000)
        self.assertFalse(any(m['role']=='tool' for m in messages))
        self.assertLessEqual(len(self.requests[-1].content),self.policy.context_max_bytes)
        self.assertEqual(self.session.events[tool['source_seq']].data['outcome'],'success')

    async def test_retained_historical_tools_keep_complete_protocol(self):
        self.responses=[response(3),response(4),response(4)]
        await self.run_turn('old')
        await self.run_turn('new')
        messages=json.loads(self.requests[-1].content)['messages']
        self.assertEqual([m['role'] for m in messages],['user','assistant','tool','assistant','user'])
        self.loop.gateway._history(messages)
        self.assertEqual(messages[1]['tool_calls'][0]['id'],messages[2]['tool_call_id'])

    async def test_legacy_real_journal_is_readable_but_not_unscoped_history(self):
        fixture=Path(__file__).parent/'fixtures/agent_loop/session.jsonl'
        self.session.close()
        self.path.write_bytes(fixture.read_bytes())
        self.header=SessionHeader.model_validate_json(fixture.read_text().splitlines()[0])
        self.session=Session.open(self.path,self.header)
        self.scope=Scope(self.header,frozenset({NODE}))
        self.policy=replace(self.policy,entry_id='graph_qa',version='m4-smoke-v1')
        self.loop=self.make_loop()
        self.start(entry='graph_qa')
        projection=self.build(entry='graph_qa')
        self.assertEqual([m['role'] for m in projection.request.messages],['user'])
        self.assertIn('m4-live-turn',projection.audit['omitted_turn_ids'])
        self.assertEqual(len([e for e in self.session.events if e.type=='tool/result']),1)

    async def test_provenance_rejects_future_or_incomplete_prefix(self):
        self.start(); projection=self.build()
        data={'turn_id':'current','request_id':'r','step':1,'context':projection.audit}
        data['context']['source_through_seq']+=1
        before=len(self.session.events)
        with self.assertRaises(ValueError): self.session.append('model/request',data)
        self.assertEqual(len(self.session.events),before)

    async def test_multiple_current_system_authorities_fail_explicitly(self):
        self.start(system='first')
        self.session.append('system/message',{'content':'second'}); self.session.flush()
        with self.assertRaises(ContextError) as error: self.build()
        self.assertEqual(error.exception.code,'multiple_current_system_messages')
