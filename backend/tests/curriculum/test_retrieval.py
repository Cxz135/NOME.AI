"""Real authored bank, legacy dirty graph, frozen package and real Neo4j driver."""
import asyncio
import copy
from dataclasses import replace
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import sqlite3
import tempfile
from types import SimpleNamespace
import unittest
from urllib.parse import urlparse
from uuid import uuid4

import httpx
from neo4j import AsyncGraphDatabase
from agent_runtime import Session,SessionHeader
from agent_runtime.agent_loop import AgentLoop
from agent_runtime.contracts import decode
from agent_runtime.curriculum_tools import curriculum_tools
from agent_runtime.model_gateway import EntryPolicy,ModelGateway,ModelProfile
from agent_runtime.tool_runtime import Scope,ToolRuntime
from curriculum.contracts import Node,Relation
from curriculum.releases import ReleaseCatalog
from curriculum.repositories import JsonRepository,Neo4jRepository,PREREQUISITE_PATH_QUERY
from curriculum.retrieval import CurriculumRetrieval,RetrievalLimits
from curriculum.validation import ContentError,RepositoryUnavailable,ONTOLOGY,canonical,digest,relation_id,snapshot,validate_bundle
from learner_state.contracts import MemoryReceipt
from learner_state.projector import LearnerStateProjector
from learning_evidence.contracts import LearningFactV2
from tutor_app.learning_path import APPLICATION, PREREQUISITE, LearningPathService
from tutor_app.server import configure_curriculum

ROOT=Path(__file__).resolve().parents[3]
PACKAGE=ROOT/'backend/curriculum_packages/electric-fields-demo/1.0.0.json'
NODE='determine-electric-force-direction'


def review_changed_items(raw):
    """Explicit TEST approvals, not an auto-review function in the implementation."""
    items={(kind,item['id']):item for kind,values in
           [('node',raw['nodes']),('relation',raw['relations']),('source',raw['sources'])] for item in values}
    for r in raw['reviews']:
        r['item_hash']=digest(items[r['kind'],r['item_id']])
        r['reviewer']='test-only revision author'
    return raw


class AdmissionTests(unittest.TestCase):
    def setUp(self):self.raw=json.loads(PACKAGE.read_text())

    def test_real_bundle_and_negative_charge_mapping(self):
        bundle=validate_bundle(self.raw)
        bank=json.loads((ROOT/'Student-Backend/prisma/question-bank-electric-fields-foundation.v1.json').read_text())
        q=next(q for s in bank['exerciseSets'] for q in s['questions'] if q['id']=='drill-ef-direction-02')
        self.assertEqual((q['knowledgeNodeId'],q['correctIndex']),(NODE,0))
        self.assertIn(q['knowledgeNodeId'],{n.id for n in bundle.nodes})
        self.assertEqual((len(bundle.nodes),len(bundle.relations),len(bundle.reviews)),(8,10,21))
        self.assertTrue(all(r.reviewer_kind=='assistant_technical_review' for r in bundle.reviews))

    def test_real_three_exam_duplicates_are_not_new_learning_coverage(self):
        ids=['q-9702-11-2010-mj-29','q-9702-12-2010-mj-27','q-9702-13-2010-mj-26']
        questions=[]
        for p in (ROOT/'Student-Backend/prisma').glob('question-bank-*.json'):
            for s in json.loads(p.read_text()).get('exerciseSets',[]):
                questions.extend(q for q in s['questions'] if q['id'] in ids)
        self.assertEqual(len(questions),3)
        self.assertEqual({q['questionFamilyId'] for q in questions},{'qf-exact-v1-540d8e8b2aa568c5'})
        self.assertEqual({q['knowledgeNodeId'] for q in questions},{NODE})
        self.assertNotIn('mastery',PACKAGE.read_text())

    def test_real_candidate_overlay_is_not_a_publishable_bundle(self):
        raw=json.loads((ROOT/'backend/data/as_physics_graph.curations.json').read_text())
        self.assertEqual(raw['reviewStatus'],'candidate')
        with self.assertRaises(ValueError):validate_bundle(raw)

    def test_all_eight_actual_bad_belongs_to_edges_rejected(self):
        from curriculum.validation import validate_relation
        raw=json.loads((ROOT/'backend/data/as_physics_graph.json').read_text())
        ontology=json.loads(ONTOLOGY.read_text())
        nodes={n['id']:Node(id=n['id'],name=n['name'],type=n['type'],definition=n.get('definition','legacy'),source_ids=['legacy']) for n in raw['entities']}
        bad=[r for r in raw['relations'] if r['type']=='BELONGS_TO' and nodes[r['target']].type!='Topic']
        self.assertEqual(len(bad),8)
        for r in bad:
            relation=Relation(**r,id=relation_id(r['source'],r['type'],r['target']),basis='teaching_design',source_ids=['legacy'])
            with self.assertRaises(ContentError):validate_relation(relation,nodes,ontology)

    def test_stale_review_source_hash_and_unknown_endpoint_rejected(self):
        mutations=[lambda d:d['nodes'][0].update(definition='changed'),
                   lambda d:d['sources'][0].update(text='changed'),
                   lambda d:d['relations'][0].update(target='missing'),
                   lambda d:d['reviews'][0].update(decision='rejected'),
                   lambda d:d.update(ontology_hash='0'*64)]
        for mutate in mutations:
            raw=copy.deepcopy(self.raw);mutate(raw)
            with self.assertRaises(ContentError):validate_bundle(raw)

    def test_sqlite_catalog_freezes_bytes_and_rejects_source_revision_reuse(self):
        with tempfile.TemporaryDirectory() as tmp:
            catalog=ReleaseCatalog(Path(tmp)/'release.sqlite')
            ref=catalog.publish(self.raw)
            self.assertEqual(ref,catalog.publish(self.raw))
            raw=copy.deepcopy(self.raw);raw['scope_note']='changed'
            with self.assertRaises(ContentError):catalog.publish(raw)
            raw['release_version']='2.0.0';raw['sources'][0]['author']='changed'
            review_changed_items(raw)
            with self.assertRaises(ContentError):catalog.publish(raw)
            with self.assertRaises(ContentError):catalog.resolve(ref,require_admitted=True)


class ReplicaTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        uri=os.environ.get('NOME_TEST_NEO4J_URI','');p=urlparse(uri)
        if (p.scheme!='bolt' or p.hostname!='127.0.0.1' or not p.port
                or not os.environ.get('NOME_TEST_NEO4J_ISOLATED','').startswith('nome-m10-test-')):
            raise RuntimeError('Use scripts/test_curriculum.py; never uses the application database')
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.catalog=ReleaseCatalog(Path(self.tmp.name)/'catalog.sqlite')
        self.raw=json.loads(PACKAGE.read_text());self.raw['package_id']='test-'+uuid4().hex
        self.ref=self.catalog.publish(self.raw)
        self.driver=AsyncGraphDatabase.driver(uri,auth=('neo4j',os.environ['NOME_TEST_NEO4J_PASSWORD']),
            connection_timeout=1,max_transaction_retry_time=0)
        self.addAsyncCleanup(self.driver.close)
        self.neo=Neo4jRepository(self.driver);self.json=JsonRepository(self.catalog)
        await self.neo.initialize();await self.neo.build(self.catalog,self.ref)
        await self.catalog.activate(self.ref,expected=None,replicas=(self.json,self.neo))
        self.header=SessionHeader(session_id='m10',actor_id='student-A',episode_id='negative-charge-episode',
            question_id='drill-ef-direction-02',content_version='question-snapshot-version')
        self.scope=Scope(self.header,frozenset(n['id'] for n in self.raw['nodes']),content_release=self.ref)
        self.retrieval=CurriculumRetrieval(self.catalog,self.neo)

    async def revision(self):
        raw=copy.deepcopy(self.raw);raw['release_version']='2.0.0'
        raw['nodes'][0]['name']='electric charge (demo revision)';review_changed_items(raw)
        ref=self.catalog.publish(raw)
        return ref

    async def test_actual_json_neo4j_read_search_expand_parity(self):
        other=CurriculumRetrieval(self.catalog,self.json)
        for operation in [lambda r:r.read(self.scope,NODE),lambda r:r.search(self.scope,'负电荷 向左'),
                lambda r:r.search(self.scope,'F = qE'),
                lambda r:r.expand(self.scope,'electric-field',['PREREQUISITE_OF'],direction='out',hops=2)]:
            a,b=await operation(self.retrieval),await operation(other)
            self.assertEqual(a.model_dump(exclude={'backend'}),b.model_dump(exclude={'backend'}))
            self.assertTrue(a.sources)
            self.assertEqual(a.release,self.ref)
        # Real Cypher relationship query, not a reversed guessed prerequisite.
        empty=await self.retrieval.expand(self.scope,NODE,['PREREQUISITE_OF'],direction='in')
        self.assertEqual((empty.status,empty.nodes),('insufficient_evidence',[]))
        related=await self.retrieval.expand(self.scope,NODE,['REQUIRES_SKILL'],direction='in')
        self.assertEqual(related.relations[0].source,'electric-force-on-charge')

    async def test_chapter_release_switch_and_rollback_keep_the_original_admitted(self):
        original, legacy = await configure_curriculum(self.catalog, self.neo, '1.0.0')
        self.assertEqual(original, legacy)
        newer, same_legacy = await configure_curriculum(self.catalog, self.neo, '1.1.0')
        self.assertEqual(legacy, same_legacy)
        self.assertEqual(self.catalog.active(newer.package_id), newer)
        self.assertEqual(len((await self.neo.load(newer)).nodes), 10)
        self.assertEqual(len(self.catalog.resolve(legacy, require_admitted=True).nodes), 8)
        reverted, _ = await configure_curriculum(self.catalog, self.neo, '1.0.0')
        self.assertEqual(reverted, original)
        self.assertEqual(self.catalog.active(newer.package_id), original)
        self.assertEqual(len(self.catalog.resolve(newer, require_admitted=True).nodes), 10)

    async def test_chapter_diagnosis_stops_behind_verified_direct_prerequisites(self):
        release, _ = await configure_curriculum(self.catalog, self.neo, '1.1.0')
        package = self.catalog.resolve(release)
        scope = replace(self.scope, content_release=release, resources=frozenset(n.id for n in package.nodes))
        target = 'determine-force-direction-from-field-lines'
        direct = 'read-electric-field-line-direction'
        actor = scope.identity.actor_id
        clock = datetime(2026, 11, 25, 12, tzinfo=timezone.utc)
        projector = LearnerStateProjector()
        items = {item.questionId: item for item in projector.mastery_items}
        concern = MemoryReceipt(command_id='confirm-diagram', source={
            'conversation_id': 'private-chat', 'message_id': 'diagram-question'},
            draft={'kind': 'verify', 'node_id': target, 'quote': '图上的箭头让我混淆了。'},
            revision=1, changed=True, saved_at='2026-11-25T10:00:00Z')
        facts = []

        def answer(question_id, bank):
            item = items[question_id]
            raw = json.loads((ROOT/f'Student-Backend/prisma/question-bank-{bank}.v1.json').read_text())
            question = next(q for s in raw['exerciseSets'] for q in s['questions'] if q['id'] == question_id)
            attempt = dict(type='attempt.recorded', selectedIndex=question['correctIndex'], verdict='correct',
                           ordinal=1, assistance='none_recorded', priorHelpSeqs=[])
            finish = dict(type='episode.settled', throughSeq=1, attemptCount=1, helpCount=0,
                          latestVerdict='correct', latestAssistance='none_recorded')
            for seq, payload in enumerate([attempt, finish], 1):
                facts.append(LearningFactV2(schemaVersion=2, eventId=f'episode:{question_id}:{seq}',
                    eventType='learning.episode_fact', source='student_backend', studentId=actor,
                    practiceId='review-practice', episodeId=question_id, questionId=question_id,
                    contentVersion=item.contentVersion, knowledgeNodeId=item.nodeId,
                    commandId=f'{question_id}-{seq}', seq=seq, occurredAt=f'2026-11-25T11:00:0{seq}Z',
                    coverage='episode_commands_only', payload=payload))

        class ReadProjection:
            async def read_many(self, student_id, node_ids, *, as_of):
                return [projector.build(student_id, node, facts, as_of=as_of,
                            concern=concern if node == target else None) for node in node_ids]

        service = LearningPathService(self.retrieval, ReadProjection())
        answer('assess-ef-direction-equilibrium-v1', 'electric-direction-assessment')
        before = await service.read(scope, target, as_of=clock)
        self.assertEqual((before.recommendation.node_id, before.recommendation.question_id),
                         (direct, 'probe-ef-line-tangent-v1'))
        answer('probe-ef-line-tangent-v1', 'electric-field-line-diagnosis')
        after = await service.read(scope, target, as_of=clock)
        self.assertEqual(after.recommendation.question_id, 'probe-ef-line-force-acceleration-v1')
        self.assertEqual(after.recommendation.action, 'probe_target')
        self.assertNotIn(PREREQUISITE, after.path_node_ids)

    async def test_prerequisite_paths_use_indexed_directed_query_and_match_json(self):
        target = 'electric-force-on-charge'
        neo = await self.retrieval.prerequisite_paths(self.scope, target)
        json = await CurriculumRetrieval(self.catalog, self.json).prerequisite_paths(self.scope, target)
        self.assertEqual(neo.model_dump(exclude={'backend'}), json.model_dump(exclude={'backend'}))
        self.assertEqual((neo.release, neo.backend, neo.degraded), (self.ref, 'neo4j', False))
        self.assertEqual([p.node_ids for p in neo.paths], [
            ['electric-field-strength', target],
            ['electric-field', 'electric-field-strength', target],
        ])
        self.assertEqual({edge.type for edge in neo.relations}, {'PREREQUISITE_OF'})
        self.assertTrue({s for e in neo.relations for s in e.source_ids} <= {s.id for s in neo.sources})
        self.assertEqual((await self.retrieval.prerequisite_paths(self.scope, NODE)).paths, [])
        self.assertEqual((await self.retrieval.prerequisite_paths(self.scope, 'electric-field')).paths, [])

        params = self.neo.prerequisite_parameters(self.ref, target, self.scope.resources)
        async with self.driver.session(default_access_mode='READ') as session:
            result = await session.run('EXPLAIN ' + PREREQUISITE_PATH_QUERY, **params)
            summary = await result.consume()
        pending, operators = [summary.plan], []
        while pending:
            entry = pending.pop()
            operators.append(entry)
            pending.extend(entry.get('children', []))
        self.assertTrue(any('UniqueIndexSeek' in op['operatorType'] and 'target' in op.get('identifiers', [])
                            for op in operators), operators)

    async def test_prerequisite_paths_reject_cross_edition_and_unauthorized_hops(self):
        target = 'electric-force-on-charge'
        scoped = replace(self.scope, resources=frozenset({'electric-field', target}))
        hidden_middle = await self.retrieval.prerequisite_paths(scoped, target)
        self.assertEqual((hidden_middle.paths, hidden_middle.nodes, hidden_middle.relations, hidden_middle.sources),
                         ([], [], [], []))
        with self.assertRaises(ContentError):
            await self.retrieval.prerequisite_paths(scoped, 'electric-field-strength')
        before = await self.retrieval.prerequisite_paths(self.scope, target)
        second = await self.revision()
        await self.neo.build(self.catalog, second)
        async with self.driver.session() as session:
            # Use real nodes with identical logical IDs in both editions.
            result = await session.run(
                "MATCH (foreign:NomeNode {release:$other,id:'electric-field'}),"
                "(local:NomeNode {release:$first,id:'electric-field'}),"
                "(target:NomeNode {release:$first,id:$target}) "
                "CREATE (foreign)-[:NOME_REL {release:$first,kind:'PREREQUISITE_OF'}]->(target),"
                "       (local)-[:NOME_REL {release:$other,kind:'PREREQUISITE_OF'}]->(target)",
                first=self.neo.key(self.ref), other=self.neo.key(second), target=target,
            )
            await result.consume()
        self.assertEqual(await self.retrieval.prerequisite_paths(self.scope, target), before)

    async def test_prerequisite_paths_fail_closed_on_incomplete_native_results(self):
        target = 'electric-force-on-charge'
        before = await self.retrieval.prerequisite_paths(self.scope, target)
        self.assertEqual(len(before.paths), 2)
        async with self.driver.session() as session:
            result = await session.run(
                "MATCH (:NomeNode {release:$r,id:'electric-field-strength'})"
                "-[rel:NOME_REL {release:$r,kind:'PREREQUISITE_OF'}]->(:NomeNode {release:$r,id:$t}) "
                "DELETE rel",
                r=self.neo.key(self.ref), t=target,
            )
            await result.consume()
        with self.assertRaisesRegex(ContentError, 'differ from the admitted topology'):
            await self.retrieval.prerequisite_paths(self.scope, target)

    async def test_learning_path_same_learner_with_and_without_the_published_edge(self):
        projector = LearnerStateProjector()
        now = datetime(2026, 11, 25, 12, tzinfo=timezone.utc)
        actor = self.header.actor_id
        concern = MemoryReceipt(command_id='review', source={'conversation_id': 'chat-1', 'message_id': 'question-1'},
            draft={'kind': 'verify', 'node_id': NODE, 'quote': '我找不到负电荷应该反向的基准。'},
            revision=1, changed=True, saved_at='2026-11-25T10:00:00Z')
        first_probe = next(item for item in projector.mastery_items if item.nodeId == PREREQUISITE)
        bank = json.loads((ROOT/'Student-Backend/prisma/question-bank-electric-field-definition-probes.v1.json').read_text())
        question = next(q for q in bank['exerciseSets'][0]['questions'] if q['id'] == first_probe.questionId)
        facts = []
        settlement = 'episode:definition:2'

        class ReadProjection:
            async def read_many(self, student_id, node_ids, *, as_of):
                return [projector.build(student_id, node, facts, as_of=as_of,
                            concern=concern if node == NODE else None) for node in node_ids]

        service = LearningPathService(self.retrieval, ReadProjection())
        original = await service.read(self.scope, as_of=now)
        self.assertEqual((original.graph_backend, original.recommendation.question_id), ('neo4j', first_probe.questionId))
        self.assertEqual([edge.type for edge in original.edges], ['PREREQUISITE_OF', 'REQUIRES_SKILL'])

        control = copy.deepcopy(self.raw)
        control['release_version'] = '1.0.1-control'
        removed = next(r['id'] for r in control['relations'] if r['source'] == PREREQUISITE
                       and r['target'] == APPLICATION and r['type'] == 'PREREQUISITE_OF')
        control['relations'] = [r for r in control['relations'] if r['id'] != removed]
        control['reviews'] = [r for r in control['reviews'] if r['item_id'] != removed]
        control_ref = self.catalog.publish(control)
        await self.neo.build(self.catalog, control_ref)
        await self.catalog.activate(control_ref, expected=self.ref, replicas=(self.json, self.neo))
        without_edge = await service.read(replace(self.scope, content_release=control_ref), as_of=now)
        self.assertEqual(without_edge.target_view_version, original.target_view_version)
        self.assertEqual(without_edge.edges, [])
        self.assertEqual(without_edge.recommendation.action, 'probe_target')
        self.assertEqual(without_edge.recommendation.question_id, 'probe-ef-direction-velocity-v1')

        pending = await service.read(self.scope, through_event_ids=[settlement], as_of=now)
        self.assertEqual((pending.status, pending.recommendation.question_id), ('syncing', None))
        attempt = dict(type='attempt.recorded', selectedIndex=question['correctIndex'], verdict='correct',
                       ordinal=1, assistance='none_recorded', priorHelpSeqs=[])
        finish = dict(type='episode.settled', throughSeq=1, attemptCount=1, helpCount=0,
                      latestVerdict='correct', latestAssistance='none_recorded')
        for seq, payload in enumerate([attempt, finish], 1):
            facts.append(LearningFactV2(schemaVersion=2, eventId=f'episode:definition:{seq}',
                eventType='learning.episode_fact', source='student_backend', studentId=actor,
                practiceId='definition-practice', episodeId='definition', questionId=question['id'],
                contentVersion=first_probe.contentVersion, knowledgeNodeId=PREREQUISITE,
                commandId=f'definition-{seq}', seq=seq, occurredAt=f'2026-11-25T11:00:0{seq}Z',
                coverage='episode_commands_only', payload=payload))
        verified = await service.read(self.scope, through_event_ids=[settlement], as_of=now)
        self.assertEqual(verified.recommendation.reason, 'prerequisite_verified')
        self.assertEqual(verified.recommendation.question_id, without_edge.recommendation.question_id)
        self.assertEqual(verified.recommendation.evidence_episode_ids, ['definition'])
        expired = await service.read(self.scope, through_event_ids=[settlement], as_of=now + timedelta(days=8))
        self.assertEqual(expired.recommendation.action, 'probe_prerequisite')
        self.assertNotEqual(expired.recommendation.question_id, first_probe.questionId)

    async def test_bound_scope_missing_evidence_and_traversal_cap(self):
        scoped=replace(self.scope,resources=frozenset({NODE}))
        result=await self.retrieval.expand(scoped,NODE,['REQUIRES_SKILL'])
        self.assertEqual(result.nodes,[])
        with self.assertRaises(ContentError):await self.retrieval.read(scoped,'charge')
        with self.assertRaises(ContentError):await self.retrieval.expand(self.scope,NODE,['REQUIRES_SKILL'],hops=3)
        self.assertEqual((await self.retrieval.search(self.scope,'quasarzzzz')).status,'insufficient_evidence')
        limited=CurriculumRetrieval(self.catalog,self.neo,limits=RetrievalLimits(max_nodes=2))
        result=await limited.expand(self.scope,'topic-electric-fields-demo',['BELONGS_TO'])
        self.assertEqual(len(result.nodes),2);self.assertTrue(result.truncated)

    async def test_build_retry_and_concurrent_activation_cas(self):
        ref=await self.revision()
        await asyncio.gather(self.neo.build(self.catalog,ref),self.neo.build(self.catalog,ref))
        self.assertEqual(await self.neo.load(ref),snapshot(self.catalog.resolve(ref)))
        outcomes=await asyncio.gather(*[self.catalog.activate(ref,expected=self.ref,replicas=(self.json,self.neo)) for _ in range(2)],return_exceptions=True)
        self.assertEqual(sum(isinstance(r,ContentError) for r in outcomes),1)
        self.assertEqual(self.catalog.active(self.ref.package_id),ref)
        await self.catalog.activate(self.ref,expected=ref,replicas=(self.json,self.neo))
        self.assertEqual(self.catalog.active(self.ref.package_id),self.ref)

    async def test_failed_build_preserves_active_and_unactivated_is_unreadable(self):
        ref=await self.revision()
        async with self.driver.session() as session:
            # A genuine SQL-equivalent Neo4j constraint violation aborts a transaction.
            try:
                async with await session.begin_transaction() as tx:
                    await (await tx.run('CREATE (:NomeRelease {key:$key,hash:$hash,ready:false})',key=self.neo.key(ref),hash=ref.manifest_hash)).consume()
                    await (await tx.run('CREATE (:NomeRelease {key:$key})',key=self.neo.key(ref))).consume()
            except Exception as exc:self.assertIn('Constraint',type(exc).__name__)
            else:self.fail('Expected actual Neo4j uniqueness rejection')
        self.assertEqual(self.catalog.active(self.ref.package_id),self.ref)
        with self.assertRaises(ContentError):await self.neo.load(ref)
        with self.assertRaises(ContentError):await self.retrieval.read(replace(self.scope,content_release=ref),NODE)
        await self.neo.build(self.catalog,ref)
        await self.catalog.activate(ref,expected=self.ref,replicas=(self.json,self.neo))

    async def test_corrupt_replica_and_foreign_hash_do_not_silently_fallback(self):
        async with self.driver.session() as session:
            await (await session.run('MATCH (n:NomeNode {release:$key,id:$id}) SET n.body=$body',
                key=self.neo.key(self.ref),id='charge',body=canonical({**self.raw['nodes'][0],'definition':'corrupt'}))).consume()
        with self.assertRaises(ContentError):await self.retrieval.read(self.scope,NODE)
        with self.assertRaises(ContentError):await self.neo.load(self.ref.model_copy(update={'manifest_hash':'a'*64}))

    async def test_real_connection_failure_falls_back_only_to_same_release(self):
        # A real closed local port crosses the driver/network boundary.
        import socket
        sock=socket.socket();sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
        try:
            driver=AsyncGraphDatabase.driver(f'bolt://127.0.0.1:{port}',auth=('neo4j','test-only'),connection_timeout=.2,max_transaction_retry_time=0)
            async with driver:
                broken=Neo4jRepository(driver)
                result=await CurriculumRetrieval(self.catalog,broken).read(self.scope,NODE)
                self.assertEqual((result.backend,result.degraded,result.release),('json',True,self.ref))
                target = 'electric-force-on-charge'
                paths = await CurriculumRetrieval(self.catalog, broken).prerequisite_paths(self.scope, target)
                reference = await CurriculumRetrieval(self.catalog, self.json).prerequisite_paths(self.scope, target)
                self.assertEqual(paths, reference.model_copy(update={'degraded': True}))
                with self.assertRaises(RepositoryUnavailable):
                    await CurriculumRetrieval(self.catalog,broken,allow_json_fallback=False).read(self.scope,NODE)
                tool=curriculum_tools(CurriculumRetrieval(self.catalog,broken,allow_json_fallback=False))[0]
                from agent_runtime.knowledge_tool import NodeInput
                unavailable=await tool.execute(NodeInput(node_id=NODE),self.scope)
                self.assertEqual((unavailable['status'],unavailable['sources']),('unavailable',[]))
                self.catalog.withdraw(self.ref,'test withdrawal')
                with self.assertRaises(ContentError):await CurriculumRetrieval(self.catalog,broken).read(self.scope,NODE)
        finally:sock.close()

    async def test_source_withdrawal_blocks_every_release_using_it(self):
        ref=await self.revision();await self.neo.build(self.catalog,ref)
        await self.catalog.activate(ref,expected=self.ref,replicas=(self.json,self.neo))
        self.catalog.withdraw_source(ref,'electric-force-note','test source recheck')
        for release in (self.ref,ref):
            with self.assertRaises(ContentError):await self.retrieval.read(replace(self.scope,content_release=release),NODE)

    async def test_real_tool_rejects_forged_version_and_preserves_evidence(self):
        policy=EntryPolicy('curriculum','v1','primary',mode='tools',allowed_tools=('read_curriculum','search_curriculum','expand_curriculum'))
        runtime=ToolRuntime(curriculum_tools(self.retrieval),(policy,))
        with Session.create(Path(self.tmp.name)/'tool.jsonl',self.header) as session:
            for cid,args in [('ok',{'node_id':NODE}),('forged',{'node_id':NODE,'release_version':'hacked'}),('outside',{'node_id':'outside'})]:
                session.append('assistant/message',{'content':'','tool_calls':[{'call_id':cid,'name':'read_curriculum','arguments':args}]})
                event=(await runtime.execute_pending(session,self.scope,entry_id='curriculum',policy_version='v1'))[0]
                if cid=='ok':
                    value=decode(event.data['content'])['value']
                    self.assertEqual(value['release'],self.ref.model_dump());self.assertTrue(value['sources'])
                else:self.assertEqual(event.data['outcome'],'TOOL_NOT_STARTED')

    async def test_loop_pins_release_and_drops_old_context_after_switch(self):
        await self.exercise_loop(False)

    async def test_loop_rejects_withdrawn_content_before_second_request(self):
        await self.exercise_loop(True)

    async def test_evidence_bytes_count_toward_context_budget(self):
        await self.exercise_loop(False,small_budget=True)

    async def test_waiting_reply_cannot_cross_content_release(self):
        await self.exercise_loop(False,wait=True)

    async def exercise_loop(self,withdraw,small_budget=False,wait=False):
        requests=[]
        async def transport(request):
            requests.append(json.loads(request.content))
            calls=[] if len(requests)>1 else [{'id':'read-1','type':'function','function':{'name':'read_curriculum','arguments':json.dumps({'node_id':NODE})}}]
            if wait and calls:
                calls[0]['function']={'name':'ask_student','arguments':json.dumps({'question':'你考虑了电荷的正负吗？'})}
            return httpx.Response(200,json={'id':'scripted','model':'offline','choices':[{'index':0,'message':{
                'role':'assistant','content':'旧版测试回答' if not calls else '',**({'tool_calls':calls} if calls else {})},
                'finish_reason':'tool_calls' if calls else 'stop'}]})
        client=httpx.AsyncClient(transport=httpx.MockTransport(transport));self.addAsyncCleanup(client.aclose)
        policy=EntryPolicy('curriculum','v1','primary',mode='tools',
            allowed_tools=('read_curriculum','ask_student') if wait else ('read_curriculum',),
            context_max_bytes=1200 if small_budget else 65536)
        tool=curriculum_tools(self.retrieval)[0]
        if withdraw:
            original=tool.execute
            async def read_then_withdraw(args,scope):
                result=await original(args,scope)
                self.catalog.withdraw_source(self.ref,'electric-force-note','test concurrent withdrawal')
                return result
            tool=replace(tool,execute=read_then_withdraw)
        from agent_runtime.question_tool import question_tool
        runtime=ToolRuntime((tool,question_tool()) if wait else (tool,),(policy,))
        gateway=ModelGateway({'local':SimpleNamespace(chat_url='https://example.invalid/chat')},
            {'primary':ModelProfile('local','offline',frozenset({'tools'}))},(policy,),runtime.definitions,clients={'local':client})
        loop=AgentLoop(gateway,runtime,curriculum=self.retrieval)
        path=Path(self.tmp.name)/'loop.jsonl'
        with Session.create(path,self.header) as session:
            result=await loop.run(session,self.scope,turn_id='first',entry_id='curriculum',user_content='为什么不是向右？')
            if small_budget:
                self.assertEqual((result.status,result.code),('budget_exhausted','context_overflow'))
                self.assertEqual(len(requests),1);return
            if wait:
                self.assertEqual(result.status,'waiting')
                from agent_runtime.interrupt_contracts import InterruptReply
                ref=await self.revision();await self.neo.build(self.catalog,ref)
                await self.catalog.activate(ref,expected=self.ref,replicas=(self.json,self.neo))
                new_scope=replace(self.scope,content_release=ref)
                reply=InterruptReply(interrupt_id=result.interrupt_id,version=result.version,reply_id='answer',action='answer',text='考虑了')
                with self.assertRaises(ValueError):await loop.resume(session,new_scope,reply)
                cancelled=await loop.resume(session,new_scope,reply.model_copy(update={'reply_id':'cancel','action':'cancel','text':None}))
                self.assertEqual(cancelled.status,'cancelled');self.assertEqual(len(requests),1);return
            if withdraw:
                self.assertEqual((result.status,result.code),('failed','curriculum_release_invalid'))
                self.assertEqual(len(requests),1);return
            self.assertEqual(result.status,'completed',result)
        ref=await self.revision();await self.neo.build(self.catalog,ref)
        await self.catalog.activate(ref,expected=self.ref,replicas=(self.json,self.neo))
        with Session.open(path,self.header) as session:
            new_scope=replace(self.scope,content_release=ref)
            result=await loop.run(session,new_scope,turn_id='second',entry_id='curriculum',user_content='再解释一下')
            self.assertEqual(result.status,'completed',result)
            self.assertNotIn('旧版测试回答',json.dumps(requests[-1],ensure_ascii=False))
            audit=[e.data['context'] for e in session.events if e.type=='model/request'][-1]
            self.assertEqual(audit['content_release'],ref.model_dump());self.assertIn('first',audit['omitted_turn_ids'])
            with self.assertRaises(ValueError):
                await loop.run(session,self.scope,turn_id='second',entry_id='curriculum',user_content='再解释一下')
