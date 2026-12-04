"""Regression across captured DeepSeek envelopes, evidence schemas and durable JSONL."""
import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
import httpx
from agent_runtime import Session, SessionHeader
from agent_runtime.agent_loop import AgentLoop
from agent_runtime.contracts import decode
from agent_runtime.knowledge_tool import NodeInput
from agent_runtime.model_gateway import EntryPolicy, ModelGateway, ModelProfile, ToolDefinition
from agent_runtime.tool_runtime import Scope, Tool, ToolRuntime
from curriculum.contracts import EvidenceResult
from curriculum.releases import ReleaseCatalog
from curriculum.repositories import JsonRepository
from curriculum.repositories import Neo4jRepository
from neo4j import AsyncGraphDatabase
from curriculum.retrieval import CurriculumRetrieval
from tutor_app.contracts import TeachingPlan
from tutor_app.service import TutorService, ROOT

FIXTURES=Path(__file__).parents[1]/'tutor/fixtures/live'
def captured(n):return json.loads((FIXTURES/f'call-{n}.json').read_text())


class TerminalTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.path=Path(self.tmp.name)/'session.jsonl'
        self.header=SessionHeader(session_id='terminal',actor_id='demo',episode_id='ep',
            question_id='drill-ef-direction-02',content_version='fixture')
        self.session=Session.create(self.path,self.header);self.addCleanup(lambda:self.session.close())
        self.scope=Scope(self.header)
        self.requests=[];self.executed=[]
        # These are the real Neo4j responses supplied to DeepSeek before its failed turn.
        self.evidence={}
        for message in captured(2)['request']['messages']:
            if message['role']=='tool':
                value=decode(decode(message['content'])['content']).get('value',{})
                for node in value.get('nodes',[]):self.evidence[node['id']]=value

    async def setup_loop(self,responses,limit=4):
        if not os.environ.get('NOME_TEST_NEO4J_ISOLATED','').startswith('nome-m10-test-'):
            raise RuntimeError('Use scripts/test_curriculum.py for isolated Neo4j')
        catalog=ReleaseCatalog(Path(self.tmp.name)/'release.sqlite')
        ref=catalog.publish((ROOT/'curriculum_packages/electric-fields-demo/1.0.0.json').read_text())
        repository=JsonRepository(catalog)
        driver=AsyncGraphDatabase.driver(os.environ['NOME_TEST_NEO4J_URI'],
            auth=('neo4j',os.environ['NOME_TEST_NEO4J_PASSWORD']),max_transaction_retry_time=0)
        self.addAsyncCleanup(driver.close)
        neo=Neo4jRepository(driver);await neo.initialize();await neo.build(catalog,ref)
        await catalog.activate(ref,expected=None,replicas=(repository,neo))
        retrieval=CurriculumRetrieval(catalog,neo)
        self.scope=Scope(self.header,frozenset(self.evidence),content_release=ref)
        async def read(args,scope):
            self.executed.append('read');return (await retrieval.read(scope,args.node_id)).model_dump()
        async def propose(args,scope):
            self.executed.append('propose');return args.model_dump()
        host=SimpleNamespace(retrieval=retrieval)
        def validate(session,scope,value):TutorService.validate_plan_sources(host,session,scope,value)
        read_tool=Tool(ToolDefinition('read_curriculum','Read evidence',NodeInput),'v1',EvidenceResult,
            lambda s,a:True,execute=read,parallel_safe=True)
        terminal=Tool(ToolDefinition('propose_teaching','Complete with evidence',TeachingPlan),'v2',TeachingPlan,
            lambda s,a:True,execute=propose,terminal=True,validate_result=validate)
        policy=EntryPolicy('tutor','v2','primary',mode='tools',allowed_tools=('read_curriculum','propose_teaching'),max_model_calls=limit)
        runtime=ToolRuntime((read_tool,terminal),(policy,))
        async def transport(request):
            self.requests.append(json.loads(request.content))
            return httpx.Response(200,json=responses[len(self.requests)-1])
        client=httpx.AsyncClient(transport=httpx.MockTransport(transport));self.addAsyncCleanup(client.aclose)
        gateway=ModelGateway({'deepseek':SimpleNamespace(chat_url='https://fixture.invalid')},
            {'primary':ModelProfile('deepseek','deepseek-chat',frozenset({'tools'}))},(policy,),runtime.definitions,clients={'deepseek':client})
        return AgentLoop(gateway,runtime,curriculum=retrieval)

    def reads(self):
        raw=captured(1)['result']['body']
        raw['choices'][0]['message']['tool_calls']=[c for c in raw['choices'][0]['message']['tool_calls'] if c['function']['name']=='read_curriculum']
        return raw

    async def run_loop(self,loop):
        return await loop.run(self.session,self.scope,turn_id='turn',entry_id='tutor',user_content='负电荷为什么不向右？')

    async def test_real_invalid_node_citation_then_corrected_plan_ends_without_fourth_request(self):
        loop=await self.setup_loop([self.reads(),captured(3)['result']['body'],captured(4)['result']['body']])
        result=await self.run_loop(loop)
        self.assertEqual((result.status,result.code,result.model_requests),('completed','terminal_tool',3))
        proposals=[e for e in self.session.events if e.type=='tool/result'][-2:]
        self.assertEqual([e.data['outcome'] for e in proposals],['error','success'])
        self.assertEqual(decode(result.content)['value']['sourceIds'],['electric-force-note'])
        self.session.close();self.session=Session.open(self.path,self.header)
        self.assertEqual(await self.run_loop(loop),result)
        self.assertEqual(len(self.requests),3)

    async def test_mixed_completion_batch_executes_nothing(self):
        raw=self.reads();raw['choices'][0]['message']['tool_calls']+=captured(4)['result']['body']['choices'][0]['message']['tool_calls']
        result=await self.run_loop(await self.setup_loop([raw],limit=1))
        self.assertEqual(self.executed,[])
        self.assertEqual(result.status,'budget_exhausted')
        self.assertTrue(all(decode(e.data['content'])['error']=='terminal_requires_single_call'
            for e in self.session.events if e.type=='tool/result'))

    async def test_valid_global_source_not_read_this_turn_cannot_finish(self):
        result=await self.run_loop(await self.setup_loop([captured(4)['result']['body']],limit=1))
        self.assertEqual(result.status,'budget_exhausted')
        self.assertIsNone(result.content)
        self.assertEqual([e.data['outcome'] for e in self.session.events if e.type=='tool/result'],['error'])

    async def test_crash_after_durable_result_never_reexecutes_or_publishes_success(self):
        loop=await self.setup_loop([self.reads(),captured(4)['result']['body']])
        with patch.object(loop.tools,'terminal_content',side_effect=lambda s,e:
            (_ for _ in ()).throw(OSError('process lost after flush')) if 'paragraphs' in e.data['content'] else None):
            with self.assertRaises(OSError):await self.run_loop(loop)
        self.session.close();self.session=Session.open(self.path,self.header)
        result=loop.recover(self.session)
        self.assertEqual((result.status,result.content),('interrupted',None))
        self.assertEqual(self.executed.count('propose'),1)
        self.assertEqual(len(self.requests),2)
