"""One authorized live embedding query through actual tool/runtime + isolated graph."""
import asyncio
import json
import os
from pathlib import Path
import tempfile
from urllib.parse import urlparse
from neo4j import AsyncGraphDatabase
from agent_runtime import Session,SessionHeader
from agent_runtime.contracts import decode
from agent_runtime.curriculum_tools import curriculum_tools
from agent_runtime.model_gateway import EntryPolicy
from agent_runtime.tool_runtime import Scope,ToolRuntime
from curriculum.embedding import EmbeddingGateway,EmbeddingLedger
from curriculum.releases import ReleaseCatalog
from curriculum.repositories import JsonRepository,Neo4jRepository
from curriculum.semantic import SearchPolicy,SemanticCurriculumRetrieval
from curriculum.validation import canonical,ContentError
from curriculum.vector_index import VectorIndexStore
from scripts.evaluate_semantic import inputs,LIVE,RUNTIME,ROOT,frozen


async def main():
    if (LIVE/'runtime-probe.json').exists():
        print('M10B: runtime probe already captured; no new embedding request.');return
    uri=os.environ.get('NOME_TEST_NEO4J_URI','')
    if urlparse(uri).hostname!='127.0.0.1' or not os.environ.get('NOME_TEST_NEO4J_ISOLATED','').startswith('nome-m10-test-'):
        raise ContentError('Runtime probe requires the disposable Neo4j runner')
    from app.config import AppConfig
    config=AppConfig();_,_,data=inputs()
    ledger=EmbeddingLedger(RUNTIME/'ledger.sqlite')
    if not ledger.report():raise ContentError('Original request ledger required; cannot reset budget')
    gateway=EmbeddingGateway(config.providers['qwen'],ledger)
    indexes=VectorIndexStore(RUNTIME/'indexes.sqlite');iid=indexes.active(data,gateway.profile)
    policies=json.loads((LIVE/'policies.json').read_text())['policies']
    recommended=json.loads((LIVE/'report.json').read_text())['recommended_mode']
    driver=AsyncGraphDatabase.driver(uri,auth=('neo4j',os.environ['NOME_TEST_NEO4J_PASSWORD']),max_transaction_retry_time=0)
    try:
        with tempfile.TemporaryDirectory() as tmp:
            catalog=ReleaseCatalog(Path(tmp)/'catalog.sqlite')
            ref=catalog.publish((ROOT/'curriculum_packages/electric-fields-demo/1.0.0.json').read_text())
            neo=Neo4jRepository(driver);baseline=JsonRepository(catalog)
            await neo.initialize();await neo.build(catalog,ref);await catalog.activate(ref,expected=None,replicas=(baseline,neo))
            retrieval=SemanticCurriculumRetrieval(catalog,neo,gateway=gateway,indexes=indexes,index_id=iid,policy=SearchPolicy(**policies[recommended]))
            policy=EntryPolicy('semantic-demo','v1','primary',mode='tools',allowed_tools=('search_curriculum',))
            runtime=ToolRuntime((curriculum_tools(retrieval)[1],),(policy,))
            header=SessionHeader(session_id='semantic-live-probe',actor_id='demo-actor',episode_id='demo-episode',
                question_id='drill-ef-direction-02',content_version='demo-question-snapshot')
            scope=Scope(header,frozenset(n.id for n in data.nodes),content_release=ref)
            with Session.create(Path(tmp)/'probe.jsonl',header) as session:
                session.append('assistant/message',{'content':'Scripted tool declaration, no generation model call.','tool_calls':[
                    {'call_id':'semantic-live','name':'search_curriculum','arguments':{'query':'电子带负电，电场指向右边。请查受力方向的依据。','limit':3}}]})
                result=(await runtime.execute_pending(session,scope,entry_id='semantic-demo',policy_version='v1'))[0]
                if result.data['outcome']!='success':raise ContentError('Runtime probe failed')
                value=decode(result.data['content'])['value']
                if value['degraded']:raise ContentError('Live probe degraded instead of proving embedding')
                frozen(LIVE/'runtime-probe.json',{'result':value,'events':[json.loads(e.line()) for e in session.events],
                    'note':'Scripted call with real new query embedding and actual Neo4j; no online generation model.'})
                print('M10B runtime probe:',value['retrieval_method'],[n['id'] for n in value['nodes']])
    finally:
        (LIVE/'receipts.json').write_text(canonical(ledger.export())+'\n')
        await gateway.close();await driver.close()


if __name__=='__main__':asyncio.run(main())
