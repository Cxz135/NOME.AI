"""Real PG + TS-generated golden facts. Mutations below are explicit dirty inputs.

Run via Student-Backend/scripts/test-learning.mjs; never falls back to an app DB.
"""
import asyncio
import copy
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from urllib.parse import urlparse
from uuid import uuid4

import asyncpg
import httpx
from agent_runtime import Session, SessionHeader
from agent_runtime.agent_loop import AgentLoop
from agent_runtime.contracts import decode
from agent_runtime.learner_state_tool import learner_state_tool
from agent_runtime.model_gateway import EntryPolicy, ModelGateway, ModelProfile
from agent_runtime.tool_runtime import Scope, ToolRuntime
from learner_state.contracts import HypothesisCommand, MemoryCommand
from learner_state.projector import LearnerStateProjector
from learner_state.store import SCHEMA_SQL, LearnerStateStore, RevisionConflict, InvalidHypothesis
from learning_evidence.contracts import LearningFactV2
from learning_evidence.inbox import accept, SCHEMA_SQL as INBOX_SQL

NODE='determine-electric-force-direction'
NOW=datetime(2026,11,6,tzinfo=timezone.utc)


class MemoryTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        url=os.environ.get('NOME_TEST_DATABASE_URL','')
        parsed=urlparse(url)
        if (parsed.hostname not in {'127.0.0.1','localhost'} or parsed.username!='nome_m8_test'
                or parsed.path!='/nome_m8_test' or parsed.query):
            raise RuntimeError('Use the disposable M8/M9 runner')
        self.golden=json.loads(Path(os.environ['NOME_TEST_M9_FIXTURES']).read_text())
        self.pool=await asyncpg.create_pool(url,min_size=1,max_size=6)
        self.addAsyncCleanup(self.pool.close)
        async with self.pool.acquire() as conn:
            await conn.execute(INBOX_SQL+SCHEMA_SQL)
        self.actor='m9-'+uuid4().hex
        self.store=LearnerStateStore(self.pool,clock=lambda:NOW)

    def facts(self,name='negative',*,suffix='',mutate=None):
        raw=copy.deepcopy(self.golden[name]['events'])
        eid=self.actor+'-'+name+suffix
        for e in raw:
            e.update(studentId=self.actor,episodeId=eid,eventId=f"episode:{eid}:{e['seq']}")
            if mutate: mutate(e)
        return [LearningFactV2.model_validate(e) for e in raw]

    async def deliver(self,events):
        for event in events:
            await accept(self.pool,event)

    async def view(self,**kw):
        return await self.store.read(self.actor,NODE,**kw)

    def command(self,events,**kw):
        values=dict(command_id=uuid4().hex,inference_id='negative-sign',node_id=NODE,expected_revision=0,
                    status='candidate',explanation='可能忽略负号（测试候选）',source_event_ids=[events[0].eventId])
        values.update(kw)
        return HypothesisCommand(**values)

    def saved_message(self, kind, quote, **target):
        return MemoryCommand(command_id=uuid4().hex,
            source={'conversation_id': 'review-conversation', 'message_id': uuid4().hex},
            draft={'kind': kind, 'quote': quote, **target})

    async def test_explicit_preference_replays_and_clears_across_store_instances(self):
        prior = await self.view()
        cmd = self.saved_message('diagram_first', '以后请先让我画图。')
        first, replay = await asyncio.gather(self.store.confirm_memory(self.actor, cmd),
                                            self.store.confirm_memory(self.actor, cmd))
        self.assertEqual(first, replay)
        self.assertTrue(first.changed)
        self.assertEqual((first.revision, first.source), (1, cmd.source))
        same_source = cmd.model_copy(update={'command_id':uuid4().hex})
        self.assertEqual(await self.store.confirm_memory(self.actor,same_source), first)
        rebuilt = LearnerStateStore(self.pool, clock=lambda:NOW)
        self.assertTrue((await rebuilt.read_preferences(self.actor)).diagram_first)
        self.assertFalse((await rebuilt.read_preferences(self.actor+'-other')).diagram_first)
        current = await self.view()
        self.assertNotEqual(current.view_version, prior.view_version)
        self.assertEqual(current.mastery, prior.mastery)

        clear = self.saved_message('clear_preference', '不用再记先画图。')
        receipt = await self.store.confirm_memory(self.actor, clear)
        self.assertEqual(receipt.revision, 2)
        self.assertFalse((await rebuilt.read_preferences(self.actor)).diagram_first)

    async def test_confirmed_correction_withdraws_hypothesis_and_does_not_renew_probe(self):
        events = self.facts()
        await self.deliver(events)
        initial = await self.store.revise(self.actor, self.command(events))
        before = await self.view()
        correction = self.saved_message('correct_hypothesis', '我看反了箭头。', node_id=NODE,
                            inference_id=initial.inference_id, expected_revision=initial.revision)
        with self.assertRaises(InvalidHypothesis):
            await self.store.confirm_memory(self.actor+'-other', correction)
        receipt = await self.store.confirm_memory(self.actor, correction)
        self.assertEqual(receipt.draft.quote, '我看反了箭头。')
        after = await self.view()
        self.assertEqual(after.mastery.score, before.mastery.score)
        self.assertEqual(after.observations, before.observations)
        self.assertEqual(after.hypotheses, [])
        self.assertEqual(after.hypothesis_revisions[initial.inference_id], 2)
        self.assertEqual(after.mastery.confidence, 'verify')
        self.assertIn('reported_concern', after.mastery.reason_codes)
        self.assertEqual(after.mastery.next_probe_question_id, 'probe-ef-direction-velocity-v1')
        repeated = await self.store.confirm_memory(self.actor,
            self.saved_message('verify', '我还想确认一下这些箭头。', node_id=NODE))
        self.assertFalse(repeated.changed)
        self.assertEqual(repeated.revision, receipt.revision)
        self.assertEqual((await self.view()).view_version, after.view_version)

    async def test_unknown_then_assisted_success_real_negative_charge(self):
        unknown=await self.view()
        self.assertEqual((unknown.demonstrated_status,unknown.content_coverage),('unknown',0))
        events=self.facts();await self.deliver(events)
        state=await self.view()
        self.assertEqual((state.demonstrated_status,state.next_action),('assisted_success','verify_unexposed_content'))
        self.assertEqual(state.observations[0].source_event_ids,[e.eventId for e in events])
        self.assertEqual(state.observations[0].content_version,events[0].contentVersion)
        self.assertIsNone(state.mastery.score)
        self.assertEqual(state.mastery.level,'practicing')

    async def test_out_of_order_settlement_and_missing_help_are_pending(self):
        events=self.facts()
        await self.deliver([events[-1],events[2],events[0]])
        pending=await self.view()
        self.assertEqual(pending.demonstrated_status,'unknown')
        self.assertEqual(pending.excluded_episodes[0].reason,'incomplete')
        await self.deliver([events[1]])
        self.assertEqual((await self.view()).demonstrated_status,'assisted_success')

    async def test_three_exam_ids_one_content_group_and_rebuild_is_stable(self):
        for name in ('duplicate3','duplicate1','duplicate2'):
            await self.deliver(self.facts(name))
        state=await self.view()
        self.assertEqual((len(state.observations),state.content_coverage,state.known_exact_groups),(3,1,1))
        self.assertEqual([o.status for o in state.observations],
            ['unassisted_success_observed','repeated_success','repeated_success'])
        fresh=LearnerStateStore(self.pool,clock=lambda:NOW)
        self.assertEqual(state,await fresh.read(self.actor,NODE))
        for event in reversed(self.facts('duplicate1')):
            self.assertTrue((await accept(self.pool,event))['duplicate'])
        self.assertEqual(state.view_version,(await self.view()).view_version)

    async def test_same_question_new_version_does_not_count_as_new_content(self):
        await self.deliver(self.facts('duplicate1'))
        def change(e):
            e['contentVersion']='f'*64
            e['questionFamilyId']='qf-exact-v1-aaaaaaaaaaaaaaaa'
            e['occurredAt']=e['occurredAt'].replace('11-02','11-03')
        await self.deliver(self.facts('duplicate1',suffix='-revision',mutate=change))
        state=await self.view()
        self.assertEqual(state.content_coverage,1)
        self.assertEqual(state.known_exact_groups,1)
        self.assertEqual(state.observations[-1].status,'repeated_success')

    async def test_missing_family_and_unknown_assistance_stay_explicit(self):
        def dirty(e):
            e.pop('questionFamilyId',None)
            if e['payload']['type']=='attempt.recorded':e['payload']['assistance']='unknown'
            if e['payload']['type']=='episode.settled':e['payload']['latestAssistance']='unknown'
        await self.deliver(self.facts('duplicate1',mutate=dirty))
        state=await self.view()
        self.assertEqual((state.demonstrated_status,state.known_exact_groups,state.unknown_family_episodes),
            ('assistance_unknown_success',0,1))

    async def test_semantic_corruption_is_not_validated_by_envelope_only(self):
        def dirty(e):
            if e['payload']['type']=='episode.settled':e['payload']['latestVerdict']='incorrect'
        await self.deliver(self.facts(mutate=dirty))
        state=await self.view()
        self.assertEqual(state.demonstrated_status,'unknown')
        self.assertEqual(state.excluded_episodes[0].reason,'invalid_settlement_summary')

    async def test_missing_prior_help_reference_is_rejected(self):
        def dirty(e):
            if e['seq']==3:e['payload'].update(assistance='none_recorded',priorHelpSeqs=[])
            if e['seq']==4:e['payload']['latestAssistance']='none_recorded'
        await self.deliver(self.facts(mutate=dirty))
        self.assertEqual((await self.view()).excluded_episodes[0].reason,'invalid_attempt_provenance')

    async def test_unmapped_facts_are_retained_as_excluded(self):
        await self.deliver(self.facts(mutate=lambda e:e.pop('knowledgeNodeId')))
        state=await self.view()
        self.assertEqual((state.demonstrated_status,state.excluded_episodes[0].reason),('unknown','unmapped'))

    async def test_earlier_unsettled_exposure_prevents_novel_success(self):
        await self.deliver(self.facts('duplicate1')[:1])
        await self.deliver(self.facts('duplicate2'))
        state=await self.view()
        self.assertEqual(state.demonstrated_status,'repeated_success')
        self.assertFalse(state.observations[0].new_content)
        self.assertEqual(state.content_coverage,1)

    async def test_retry_success_without_help_is_not_first_success(self):
        events=self.facts()
        raw=[e.model_dump(exclude_none=True) for e in (events[0],events[2],events[3])]
        for seq,e in enumerate(raw,1):
            e.update(seq=seq,eventId=f"episode:{e['episodeId']}:{seq}")
            if seq==2:e['payload'].update(priorHelpSeqs=[],assistance='none_recorded')
            if seq==3:e['payload'].update(throughSeq=2,helpCount=0,latestAssistance='none_recorded')
        await self.deliver([LearningFactV2.model_validate(e) for e in raw])
        self.assertEqual((await self.view()).demonstrated_status,'retry_success')

    async def test_bad_ordinals_time_and_post_settlement_events_excluded(self):
        for kind in ('ordinal','time','post_settlement'):
            with self.subTest(kind=kind):
                raw=[e.model_dump(exclude_none=True) for e in self.facts(suffix=kind)]
                if kind=='ordinal':raw[2]['payload']['ordinal']=1
                if kind=='time':raw[1]['occurredAt']='2026-10-01T00:00:00Z'
                if kind=='post_settlement':
                    extra=copy.deepcopy(raw[0]);extra.update(seq=5,eventId=f"episode:{extra['episodeId']}:5",commandId='extra')
                    raw.append(extra)
                await self.deliver([LearningFactV2.model_validate(e) for e in raw])
        state=await self.view()
        self.assertEqual(state.observations,[])
        self.assertEqual({e.reason for e in state.excluded_episodes},
            {'invalid_attempt_provenance','non_monotonic_time','invalid_settlement_position'})

    async def test_repeatable_snapshot_does_not_mix_new_revision_with_old_facts(self):
        events=self.facts();await self.deliver(events)
        await self.store.revise(self.actor,self.command(events))
        entered,release=asyncio.Event(),asyncio.Event()
        reader=LearnerStateStore(self.pool,clock=lambda:NOW)
        original=reader._facts
        async def pause_after_fetch(conn,actor,nodes):
            result=await original(conn,actor,nodes)
            entered.set();await release.wait()
            return result
        reader._facts=pause_after_fetch
        task=asyncio.create_task(reader.read(self.actor,NODE))
        await asyncio.wait_for(entered.wait(),5)
        try:
            await self.store.revise(self.actor,self.command(events,expected_revision=1,status='disputed'))
        finally:release.set()
        old=await asyncio.wait_for(task,5)
        self.assertEqual(old.hypothesis_revisions,{'negative-sign':1})
        self.assertEqual((await self.view()).hypothesis_revisions,{'negative-sign':2})

    async def test_retention_due_changes_probe_not_observation(self):
        await self.deliver(self.facts('duplicate1'))
        old=await self.view()
        later=await self.view(as_of=NOW+timedelta(days=10))
        self.assertEqual(later.demonstrated_status,old.demonstrated_status)
        self.assertEqual((later.probe_status,later.next_action),('retention_due','delayed_retest'))
        self.assertEqual(later.source_version,old.source_version)
        self.assertNotEqual(later.view_version,old.view_version)
        configurable=LearnerStateStore(self.pool,projector=LearnerStateProjector(30),clock=lambda:NOW+timedelta(days=10))
        self.assertEqual((await configurable.read(self.actor,NODE)).probe_status,'coverage_needed')

    async def test_recent_contradictions_keep_both_sources(self):
        await self.deliver(self.facts('duplicate1'))
        def wrong(e):
            if e['payload']['type']=='attempt.recorded':e['payload'].update(selectedIndex=0,verdict='incorrect')
            else:e['payload']['latestVerdict']='incorrect'
        await self.deliver(self.facts('fresh',mutate=wrong))
        state=await self.view()
        self.assertEqual((state.demonstrated_status,state.next_action),('mixed','discriminating_probe'))
        self.assertEqual(len(state.observations),2)

    async def test_equal_time_repeats_do_not_invent_novel_order(self):
        first=self.facts('duplicate1')
        await self.deliver(first)
        await self.deliver(self.facts('duplicate2',mutate=lambda e:e.update(occurredAt=first[e['seq']-1].occurredAt)))
        state=await self.view()
        self.assertFalse(any(o.new_content for o in state.observations))
        self.assertEqual(state.content_coverage,1)

    async def test_denial_invalidates_summary_but_does_not_change_facts(self):
        events=self.facts();await self.deliver(events)
        baseline=await self.view()
        cmd=self.command(events);await self.store.revise(self.actor,cmd)
        before=await self.view()
        self.assertIn('可能忽略负号',before.summary)
        denied=self.command(events,expected_revision=1,status='disputed',explanation='不是，我看错了题')
        result=await self.store.revise(self.actor,denied)
        self.assertEqual(await self.store.revise(self.actor,denied),result)
        after=await self.view()
        self.assertFalse(await self.store.is_current(before))
        self.assertEqual((after.hypotheses,after.next_action),([],'clarify_reason'))
        self.assertEqual(after.observations,baseline.observations)
        self.assertEqual(after.hypothesis_revisions,{'negative-sign':2})
        self.assertNotIn('可能忽略负号',after.summary)
        # New candidate is a new revision; previous denial remains auditable.
        replacement=self.command(events,expected_revision=2,explanation='题面阅读偏差（测试替代）')
        self.assertEqual((await self.store.revise(self.actor,replacement)).revision,3)

    async def test_concurrent_cas_one_winner_and_duplicate_command_one_revision(self):
        events=self.facts();await self.deliver(events)
        cmd=self.command(events)
        a,b=await asyncio.gather(self.store.revise(self.actor,cmd),self.store.revise(self.actor,cmd))
        self.assertEqual(a,b)
        outcomes=await asyncio.gather(*[self.store.revise(self.actor,self.command(events,expected_revision=1,status=s))
                                       for s in ('disputed','confirmed')],return_exceptions=True)
        self.assertEqual(sum(isinstance(r,RevisionConflict) for r in outcomes),1)
        self.assertEqual((await self.view()).hypothesis_revisions['negative-sign'],2)
        with self.assertRaises(RevisionConflict):
            await self.store.revise(self.actor,cmd.model_copy(update={'explanation':'different'}))

    async def test_terminal_revision_and_foreign_or_incomplete_sources_rejected(self):
        events=self.facts();await self.deliver(events[:-1])
        with self.assertRaises(InvalidHypothesis):await self.store.revise(self.actor,self.command(events))
        await self.deliver(events[-1:])
        with self.assertRaises(InvalidHypothesis):await self.store.revise('someone-else',self.command(events))
        await self.store.revise(self.actor,self.command(events))
        await self.store.revise(self.actor,self.command(events,expected_revision=1,status='rejected'))
        with self.assertRaises(InvalidHypothesis):
            await self.store.revise(self.actor,self.command(events,expected_revision=2))
        self.assertEqual((await self.store.read('someone-else',NODE)).demonstrated_status,'unknown')

    async def test_real_tool_identity_permissions_canonical_result_and_restart(self):
        await self.deliver(self.facts())
        with tempfile.TemporaryDirectory() as tmp:
            header=SessionHeader(session_id='m9',actor_id=self.actor,episode_id='agent-episode',
                question_id='drill-ef-direction-02',content_version='current')
            path=Path(tmp)/'session.jsonl'
            policy=EntryPolicy('tutor','v1','primary',mode='tools',allowed_tools=('read_learner_state',))
            runtime=ToolRuntime((learner_state_tool(self.store),),(policy,))
            with Session.create(path,header) as session:
                for cid,args,resources in [('ok',{'node_id':NODE},{NODE}),
                        ('forged',{'node_id':NODE,'student_id':'someone-else'},{NODE}),
                        ('denied',{'node_id':NODE},set())]:
                    session.append('assistant/message',{'content':'','tool_calls':[{'call_id':cid,'name':'read_learner_state','arguments':args}]})
                    results=await runtime.execute_pending(session,Scope(header,frozenset(resources)),entry_id='tutor',policy_version='v1')
                    if cid=='ok':
                        self.assertEqual(decode(results[0].data['content'])['value']['demonstrated_status'],'assisted_success')
                    else:self.assertEqual(results[0].data['outcome'],'TOOL_NOT_STARTED')
            with Session.open(path,header) as reopened:
                self.assertEqual(await runtime.execute_pending(reopened,Scope(header,frozenset({NODE})),entry_id='tutor',policy_version='v1'),())

    async def test_loop_refresh_removes_stale_summary_across_restart(self):
        await self.exercise_loop(False)

    async def test_loop_withdraws_current_stale_tool_body_and_preserves_pair(self):
        await self.exercise_loop(True)

    async def test_memory_counts_toward_context_budget_before_model_request(self):
        await self.exercise_loop(False,small_budget=True)

    async def exercise_loop(self,deny_during_tool,small_budget=False):
        events=self.facts();await self.deliver(events)
        await self.store.revise(self.actor,self.command(events))
        requests=[]
        async def transport(request):
            requests.append(json.loads(request.content))
            message={'role':'assistant','content':'测试回答'}
            finish='stop'
            if len(requests)==1:
                message={'role':'assistant','content':'可能忽略负号（测试候选）','tool_calls':[{'id':'memory-1','type':'function',
                    'function':{'name':'read_learner_state','arguments':json.dumps({'node_id':NODE})}}]}
                finish='tool_calls'
            return httpx.Response(200,json={'id':'offline','model':'scripted','choices':[{'index':0,'message':message,'finish_reason':finish}],
                'usage':{'prompt_tokens':1,'completion_tokens':1,'total_tokens':2}})
        client=httpx.AsyncClient(transport=httpx.MockTransport(transport));self.addAsyncCleanup(client.aclose)
        policy=EntryPolicy('tutor','v1','primary',mode='tools',allowed_tools=('read_learner_state',),
                           context_max_bytes=1000 if small_budget else 65536)
        tool=learner_state_tool(self.store)
        if deny_during_tool:
            from dataclasses import replace
            execute=tool.execute
            async def read_then_deny(args,scope):
                result=await execute(args,scope)
                await self.store.revise(self.actor,self.command(events,expected_revision=1,status='disputed',explanation='不是，我看错了题'))
                return result
            tool=replace(tool,execute=read_then_deny)
        runtime=ToolRuntime((tool,),(policy,))
        gateway=ModelGateway({'local':SimpleNamespace(chat_url='https://example.invalid/chat')},
            {'primary':ModelProfile('local','scripted',frozenset({'tools'}))},(policy,),runtime.definitions,clients={'local':client})
        loop=AgentLoop(gateway,runtime,learner_states=self.store)
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'session.jsonl'
            header=SessionHeader(session_id='loop',actor_id=self.actor,episode_id='agent-episode',
                question_id='drill-ef-direction-02',content_version='current')
            scope=Scope(header,frozenset({NODE}))
            with Session.create(path,header) as session:
                result=await loop.run(session,scope,turn_id='first',entry_id='tutor',user_content='为什么错？')
                if small_budget:
                    self.assertEqual((result.status,result.code),('budget_exhausted','context_overflow'))
                    self.assertEqual(requests,[])
                    return
                self.assertEqual(result.status,'completed',result)
                if deny_during_tool:
                    text=json.dumps(requests[-1],ensure_ascii=False)
                    self.assertNotIn('可能忽略负号',text)
                    self.assertIn('superseded_learner_state',text)
                    self.assertIn('clarify_reason',text)
                    self.assertEqual(len([m for m in requests[-1]['messages'] if m['role']=='tool']),1)
                    return
            await self.store.revise(self.actor,self.command(events,expected_revision=1,status='disputed',explanation='不是，我看错了题'))
            with Session.open(path,header) as session:
                result=await loop.run(session,scope,turn_id='second',entry_id='tutor',user_content='下一步？')
                self.assertEqual(result.status,'completed')
                text=json.dumps(requests[-1],ensure_ascii=False)
                self.assertNotIn('可能忽略负号',text)
                self.assertIn('clarify_reason',text)
                audit=[e.data['context'] for e in session.events if e.type=='model/request'][-1]
                self.assertIn('first',audit['omitted_turn_ids'])
                self.assertTrue(audit['invalidated_memory_seqs'])
                self.assertTrue(audit['memory_sources'])
                self.assertIn('可能忽略负号',path.read_text())


if __name__=='__main__':unittest.main()
