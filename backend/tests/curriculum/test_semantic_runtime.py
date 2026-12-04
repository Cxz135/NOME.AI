"""Captured REAL Qwen vectors + live isolated Neo4j + actual ToolRuntime/Context."""
import json
import os
from pathlib import Path
import sqlite3
import tempfile
from types import SimpleNamespace
from dataclasses import replace
from urllib.parse import urlparse
from uuid import uuid4
import unittest
import httpx
from neo4j import AsyncGraphDatabase
from agent_runtime import Session,SessionHeader
from agent_runtime.agent_loop import AgentLoop
from agent_runtime.curriculum_tools import curriculum_tools
from agent_runtime.model_gateway import EntryPolicy,ModelGateway,ModelProfile
from agent_runtime.tool_runtime import Scope,ToolRuntime
from agent_runtime.contracts import decode
from curriculum.embedding import EmbeddingGateway,EmbeddingLedger
from curriculum.releases import ReleaseCatalog
from curriculum.repositories import JsonRepository,Neo4jRepository
from curriculum.semantic import SearchPolicy,SemanticCurriculumRetrieval
from curriculum.validation import ContentError,snapshot,canonical
from curriculum.vector_index import VectorIndexStore
from scripts.evaluate_semantic import inputs,LIVE


class SemanticRuntimeTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        uri=os.environ.get('NOME_TEST_NEO4J_URI','');p=urlparse(uri)
        if p.hostname!='127.0.0.1' or not os.environ.get('NOME_TEST_NEO4J_ISOLATED','').startswith('nome-m10-test-'):
            raise RuntimeError('Use scripts/test_curriculum.py')
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup);root=Path(self.tmp.name)
        self.dataset,_,original=inputs();self.query=self.dataset['queries'][8]['text']
        package=json.loads((Path(__file__).resolve().parents[2]/'curriculum_packages/electric-fields-demo/1.0.0.json').read_text())
        package['package_id']='semantic-test-'+uuid4().hex
        self.catalog=ReleaseCatalog(root/'catalog.sqlite');self.ref=self.catalog.publish(package)
        self.data=snapshot(self.catalog.resolve(self.ref))
        driver=AsyncGraphDatabase.driver(uri,auth=('neo4j',os.environ['NOME_TEST_NEO4J_PASSWORD']),max_transaction_retry_time=0)
        self.addAsyncCleanup(driver.close);self.neo=Neo4jRepository(driver);self.json=JsonRepository(self.catalog)
        await self.neo.initialize();await self.neo.build(self.catalog,self.ref)
        await self.catalog.activate(self.ref,expected=None,replicas=(self.json,self.neo))
        capture=json.loads((LIVE/'receipts.json').read_text())
        self.ledger=EmbeddingLedger(root/'embed.sqlite')
        with self.ledger.connect() as db:
            for key,value in capture['cache'].items():
                db.execute('INSERT INTO vectors VALUES(?,?,?,?)',(key,canonical(value['vector']),value['hash'],value['request_id']))
        self.network_calls=0
        async def offline(request):
            self.network_calls+=1
            return httpx.Response(503,json={'error':'explicit offline failure'})
        client=httpx.AsyncClient(transport=httpx.MockTransport(offline));self.addAsyncCleanup(client.aclose)
        self.gateway=EmbeddingGateway(SimpleNamespace(embeddings_url='https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings',api_key='test-only'),self.ledger,client=client)
        self.indexes=VectorIndexStore(root/'index.sqlite');self.iid=await self.indexes.build(self.data,self.gateway)
        self.indexes.activate(self.iid,self.data,self.gateway.profile)
        self.policies=json.loads((LIVE/'policies.json').read_text())['policies']
        self.header=SessionHeader(session_id='semantic',actor_id='student-A',episode_id='e',question_id='drill-ef-direction-02',content_version='question-v1')
        self.scope=Scope(self.header,frozenset(n.id for n in self.data.nodes),content_release=self.ref)

    def service(self,mode='dense'):
        return SemanticCurriculumRetrieval(self.catalog,self.neo,gateway=self.gateway,indexes=self.indexes,index_id=self.iid,
                                           policy=SearchPolicy(**self.policies[mode]))

    async def test_all_holdout_runtime_results_equal_frozen_evaluation(self):
        report=json.loads((LIVE/'report.json').read_text())
        for mode in ('lexical','dense','hybrid','hybrid_graph'):
            service=self.service(mode)
            for row in report['methods'][mode]['rows']:
                result=await service.search(self.scope,row['query'],limit=3)
                self.assertEqual([n.id for n in result.nodes],row['selected'],(mode,row['id']))
                self.assertEqual(result.retrieval_trace.index_id,self.iid)
                if mode!='lexical':self.assertTrue(result.retrieval_trace.cache_hit)
        self.assertEqual(self.network_calls,0)

    async def test_permission_filtering_and_cross_student_vector_reuse(self):
        service=self.service()
        scoped=replace(self.scope,resources=frozenset({'electric-field-lines'}))
        result=await service.search(scoped,self.query,limit=3)
        self.assertTrue({n.id for n in result.nodes}<={'electric-field-lines'})
        other=replace(scoped,identity=self.header.model_copy(update={'actor_id':'student-B','session_id':'B'}))
        second=await service.search(other,self.query,limit=3)
        self.assertEqual([n.id for n in result.nodes],[n.id for n in second.nodes])
        self.assertNotIn('student-A',second.model_dump_json());self.assertEqual(self.network_calls,0)

    async def test_unavailable_embedding_and_exhausted_budget_explicitly_degrade(self):
        service=self.service()
        result=await service.search(self.scope,'electric force UNIQUE offline query',limit=3)
        self.assertEqual((result.retrieval_method,result.degraded,result.reason),('lexical',True,'embedding_unavailable_lexical_fallback'))
        self.assertEqual(self.network_calls,1)
        for i in range(7):self.ledger.reserve(self.gateway.profile,[f'reserved-{i}'])
        second=await service.search(self.scope,'electric force another not cached',limit=3)
        self.assertTrue(second.degraded);self.assertEqual(self.network_calls,1)

    async def test_wrong_index_profile_and_corruption_fail_without_fallback(self):
        changed=replace(self.gateway.profile,dimensions=768)
        with self.assertRaises(ContentError):self.indexes.load(self.iid,self.data,changed)
        with sqlite3.connect(self.indexes.path) as db:db.execute('UPDATE indexes SET body=?',('{}',))
        with self.assertRaises(ContentError):await self.service().search(self.scope,self.query)
        self.assertEqual(self.network_calls,0)

    async def test_source_withdrawal_stops_cached_vectors(self):
        self.catalog.withdraw_source(self.ref,'electric-force-note','test withdrawal')
        with self.assertRaises(ContentError):await self.service().search(self.scope,self.query)
        self.assertEqual(self.network_calls,0)

    async def test_policy_change_during_embedding_cannot_relabel_old_results(self):
        service=self.service()
        async def changed(request):
            service.search_policy=SearchPolicy(**self.policies['hybrid'])
            return httpx.Response(503,json={'error':'offline'})
        client=httpx.AsyncClient(transport=httpx.MockTransport(changed));self.addAsyncCleanup(client.aclose)
        self.gateway.client=client
        with self.assertRaisesRegex(ContentError,'binding changed'):
            await service.search(self.scope,'electric force concurrent policy change')

    async def test_model_cannot_override_strategy_profile_or_actor(self):
        service=self.service();policy=EntryPolicy('semantic','v1','primary',mode='tools',allowed_tools=('search_curriculum',))
        runtime=ToolRuntime((curriculum_tools(service)[1],),(policy,))
        with Session.create(Path(self.tmp.name)/'tool.jsonl',self.header) as session:
            for i,extra in enumerate([{}, {'mode':'hybrid'},{'student_id':'someone'},{'model':'other'}]):
                session.append('assistant/message',{'content':'','tool_calls':[{'call_id':str(i),'name':'search_curriculum','arguments':{'query':self.query,'limit':3,**extra}}]})
                event=(await runtime.execute_pending(session,self.scope,entry_id='semantic',policy_version='v1'))[0]
                if not extra:
                    self.assertEqual(event.data['outcome'],'success')
                    self.assertEqual(decode(event.data['content'])['value']['retrieval_method'],'dense')
                else:self.assertEqual(event.data['outcome'],'TOOL_NOT_STARTED')

    async def test_strategy_change_invalidates_context_and_waiting_reply(self):
        from agent_runtime.question_tool import question_tool
        from agent_runtime.interrupt_contracts import InterruptReply
        service=self.service();requests=[]
        async def response(request):
            requests.append(json.loads(request.content))
            return httpx.Response(200,json={'id':'scripted','model':'offline','choices':[{'message':{'role':'assistant','content':'',
                'tool_calls':[{'id':'ask','type':'function','function':{'name':'ask_student','arguments':json.dumps({'question':'你考虑了电荷的符号吗？'})}}]},'finish_reason':'tool_calls'}]})
        client=httpx.AsyncClient(transport=httpx.MockTransport(response));self.addAsyncCleanup(client.aclose)
        policy=EntryPolicy('semantic','v1','primary',mode='tools',allowed_tools=('search_curriculum','ask_student'))
        runtime=ToolRuntime((curriculum_tools(service)[1],question_tool()),(policy,))
        gateway=ModelGateway({'local':SimpleNamespace(chat_url='https://example.invalid/chat')},
            {'primary':ModelProfile('local','offline',frozenset({'tools'}))},(policy,),runtime.definitions,clients={'local':client})
        loop=AgentLoop(gateway,runtime,curriculum=service)
        with Session.create(Path(self.tmp.name)/'wait.jsonl',self.header) as session:
            waiting=await loop.run(session,self.scope,turn_id='turn',entry_id='semantic',user_content='为什么？')
            self.assertEqual(waiting.status,'waiting')
            before=loop.context.binding(self.scope,'semantic')
            service.search_policy=SearchPolicy(**self.policies['hybrid'])
            self.assertNotEqual(before,loop.context.binding(self.scope,'semantic'))
            reply=InterruptReply(interrupt_id=waiting.interrupt_id,version=waiting.version,reply_id='reply',action='answer',text='考虑了')
            with self.assertRaises(ValueError):await loop.resume(session,self.scope,reply)
            cancelled=await loop.resume(session,self.scope,reply.model_copy(update={'reply_id':'cancel','action':'cancel','text':None}))
            self.assertEqual(cancelled.status,'cancelled');self.assertEqual(len(requests),1)
