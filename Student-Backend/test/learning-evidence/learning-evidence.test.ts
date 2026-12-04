import { readFileSync } from 'node:fs'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { normalizeSet } from '../../prisma/import-questions.js'
import { buildApp } from '../../src/app.js'
import { parseEnv } from '../../src/config/env.js'
import { toInputJson } from '../../src/db/json.js'
import { createPrisma } from '../../src/db/client.js'
import { createHttpStudentAgentClient } from '../../src/integrations/student-agent/http-student-agent.client.js'
import { AgentUnavailableError } from '../../src/integrations/student-agent/student-agent.errors.js'
import { LearningEvidenceService } from '../../src/modules/learning-evidence/service.js'
import { learningFactV2Schema, type LearningFactV2 } from '../../src/modules/learning-evidence/contracts.js'
import { OutboxDispatcher, PrismaOutboxStore } from '../../src/modules/outbox/outbox.service.js'
import { createLearningTestPrisma, learningTestUrl } from '../helpers/learning-postgres.js'

const db=createLearningTestPrisma()
const actor='m8-student-a', other='m8-student-b'
const raw=JSON.parse(readFileSync(new URL('../../prisma/question-bank-electric-fields-foundation.v1.json',import.meta.url),'utf8'))
const rawSet=raw.exerciseSets.find((s:{questions:{id:string}[]})=>s.questions.some(q=>q.id==='drill-ef-direction-02'))
const set=normalizeSet(rawSet,'AS Physics')
const questionId='drill-ef-direction-02'
const baseUrl=process.env.NOME_TEST_AGENT_URL!
const token=process.env.NOME_TEST_FACT_TOKEN!
if(!baseUrl || !token) throw new Error('Use the isolated M8 test runner')
const client=createHttpStudentAgentClient({baseUrl,timeoutMs:5000,learningFactToken:token})
const service=()=>new LearningEvidenceService(db,actor)

async function episode(svc=service()) {
  const practice=await svc.startPractice({commandId:crypto.randomUUID(),exerciseSetId:set.id})
  return svc.openEpisode(practice.practiceId,{questionId})
}
async function step(e:Awaited<ReturnType<typeof episode>>,type:'attempt'|'help'|'settle',seq:number,extra:Record<string,unknown>={}) {
  return service().execute(e.episodeId,{commandId:crypto.randomUUID(),expectedSeq:seq,contentVersion:e.contentVersion,type,...extra})
}
async function postFact(event:unknown,bearer=token) {
  return fetch(`${baseUrl}/api/agent/learning-facts/v2`,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${bearer}`},body:JSON.stringify({event})})
}
const logger={warn(){},error(){}}

beforeEach(async()=>{
  await db.$executeRaw`DELETE FROM learning_fact_inbox_v2 WHERE student_id IN (${actor},${other})`
  await db.$executeRaw`DELETE FROM learning_episode_bindings_v2 WHERE identity->>'studentId' IN (${actor},${other})`
  await db.student.deleteMany({where:{id:{in:[actor,other]}}})
  for(const id of [actor,other]) await db.student.create({data:{id,name:id,joinedDays:0,gradeInfo:'AS Physics',
    greeting:{},moduleStats:{},learningSummary:{}}})
  await db.exerciseSet.create({data:{id:set.id!,studentId:actor,kind:'bank',payload:toInputJson(set)}})
})
afterAll(()=>db.$disconnect())

describe('M8 real PostgreSQL + authored bank + Python HTTP consumer',()=>{
  it('records wrong, help, correct and settlement without independent-success claims',async()=>{
    const e=await episode()
    expect(e.question).not.toHaveProperty('correctIndex')
    expect(e.question).not.toHaveProperty('hints')
    const wrong=await step(e,'attempt',0,{selectedIndex:1})
    expect(wrong.event.payload).toMatchObject({verdict:'incorrect',ordinal:1,assistance:'none_recorded',priorHelpSeqs:[]})
    const help=await step(e,'help',1,{level:1})
    expect(help.help).toEqual(set.questions.find(q=>q.id===questionId)!.hints[0])
    expect(help.event.payload).toMatchObject({type:'help.released',delivery:'release_committed_receipt_unknown'})
    const right=await step(e,'attempt',2,{selectedIndex:0})
    expect(right.event.payload).toMatchObject({verdict:'correct',ordinal:2,assistance:'help_available',priorHelpSeqs:[2]})
    const done=await step(e,'settle',3)
    expect(done.status).toBe('settled')
    expect(done.event.payload).toMatchObject({throughSeq:3,attemptCount:2,helpCount:1,latestAssistance:'help_available'})
    expect(await db.learningAction.count()).toBe(4)
    expect(await db.outboxEvent.count()).toBe(4)
    expect(JSON.stringify(done)).not.toContain('mastery')
  })

  it('replays the same command after response loss and client restart',async()=>{
    const e=await episode()
    const input={type:'attempt',commandId:'retry-me',expectedSeq:0,contentVersion:e.contentVersion,selectedIndex:1}
    const first=await service().execute(e.episodeId,input)
    const fresh=createPrisma(learningTestUrl())
    try {expect(await new LearningEvidenceService(fresh,actor).execute(e.episodeId,input)).toEqual(first)}
    finally {await fresh.$disconnect()}
    expect(await db.learningAction.count()).toBe(1)
    expect(await db.outboxEvent.count()).toBe(1)
    await expect(service().execute(e.episodeId,{...input,selectedIndex:0})).rejects.toMatchObject({code:'COMMAND_CONFLICT'})
  })

  it('concurrent duplicate commands commit only once',async()=>{
    const e=await episode()
    const input={type:'attempt',commandId:'duplicate',expectedSeq:0,contentVersion:e.contentVersion,selectedIndex:0}
    const results=await Promise.all([service().execute(e.episodeId,input),service().execute(e.episodeId,input)])
    expect(results[0]).toEqual(results[1])
    expect(await db.learningAction.count()).toBe(1)
    expect(await db.outboxEvent.count()).toBe(1)
  })

  it('orders racing help and attempt using expectedSeq rather than client time',async()=>{
    const e=await episode()
    const results=await Promise.allSettled([step(e,'help',0,{level:1}),step(e,'attempt',0,{selectedIndex:0})])
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1)
    const rejected=results.find(r=>r.status==='rejected') as PromiseRejectedResult
    expect(rejected.reason).toMatchObject({code:'EPISODE_VERSION_CONFLICT',data:{seq:1,status:'open'}})
    expect(await db.learningAction.count()).toBe(1)
  })

  it('settlement racing with an attempt has one winner and no phantom facts',async()=>{
    const e=await episode();await step(e,'attempt',0,{selectedIndex:1})
    const results=await Promise.allSettled([step(e,'settle',1),step(e,'attempt',1,{selectedIndex:0})])
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1)
    expect(await db.learningAction.count()).toBe(2)
    expect(await db.outboxEvent.count()).toBe(2)
  })

  it('replays settlement, but refuses new actions after settling',async()=>{
    const e=await episode();await step(e,'attempt',0,{selectedIndex:0})
    const input={type:'settle',commandId:'settle-once',expectedSeq:1,contentVersion:e.contentVersion}
    const done=await service().execute(e.episodeId,input)
    expect(await service().execute(e.episodeId,input)).toEqual(done)
    await expect(step(e,'attempt',2,{selectedIndex:0})).rejects.toMatchObject({code:'EPISODE_SETTLED'})
    expect(await db.outboxEvent.count()).toBe(2)
  })

  it('rolls back fact and version when the outbox insert fails',async()=>{
    const e=await episode()
    await db.outboxEvent.create({data:{id:`episode:${e.episodeId}:1`,studentId:actor,aggregateType:'fault-injection',
      aggregateId:e.episodeId,eventType:'fault-injection',schemaVersion:2,payload:{},status:'pending',availableAt:new Date()}})
    await expect(step(e,'attempt',0,{selectedIndex:0})).rejects.toMatchObject({code:'P2002'})
    expect(await db.learningAction.count()).toBe(0)
    expect((await service().getEpisode(e.episodeId)).seq).toBe(0)
  })

  it('binds frozen content even when the stored exercise changes',async()=>{
    const e=await episode()
    const changed=structuredClone(set)
    changed.questions.find(q=>q.id===questionId)!.correctIndex=1
    await db.exerciseSet.update({where:{studentId_id:{studentId:actor,id:set.id!}},data:{payload:toInputJson(changed)}})
    expect((await step(e,'attempt',0,{selectedIndex:1})).event.payload).toMatchObject({verdict:'incorrect'})
    const fresh=await episode()
    expect(fresh.contentVersion).not.toBe(e.contentVersion)
    await expect(service().execute(fresh.episodeId,{type:'attempt',commandId:'old-content',expectedSeq:0,
      contentVersion:e.contentVersion,selectedIndex:1})).rejects.toMatchObject({code:'CONTENT_VERSION_CONFLICT'})
    expect((await step(fresh,'attempt',0,{selectedIndex:1})).event.payload).toMatchObject({verdict:'correct'})
  })

  it('denies foreign students and wrong practice/question identities',async()=>{
    const e=await episode(), foreign=new LearningEvidenceService(db,other)
    await expect(foreign.getEpisode(e.episodeId)).rejects.toMatchObject({code:'NOT_FOUND'})
    await expect(foreign.openEpisode(e.practiceId,{questionId})).rejects.toMatchObject({code:'NOT_FOUND'})
    await expect(foreign.execute(e.episodeId,{type:'attempt',commandId:'foreign',expectedSeq:0,
      contentVersion:e.contentVersion,selectedIndex:0})).rejects.toMatchObject({code:'NOT_FOUND'})
    await expect(service().openEpisode(e.practiceId,{questionId:'absent'})).rejects.toMatchObject({code:'NOT_FOUND'})
  })

  it('deduplicates practice creation and episode opening including races',async()=>{
    const input={commandId:'open-once',exerciseSetId:set.id}
    const practices=await Promise.all([service().startPractice(input),service().startPractice(input)])
    expect(practices[0]).toEqual(practices[1])
    await expect(service().startPractice({...input,exerciseSetId:'changed'})).rejects.toMatchObject({code:'COMMAND_CONFLICT'})
    const episodes=await Promise.all([service().openEpisode(practices[0]!.practiceId,{questionId}),service().openEpisode(practices[0]!.practiceId,{questionId})])
    expect(episodes[0]).toEqual(episodes[1])
    expect(await db.learningEpisode.count()).toBe(1)
  })

  it('preserves missing family metadata instead of inventing independent families',async()=>{
    const missing=structuredClone(set)
    delete missing.questions.find(q=>q.id===questionId)!.questionFamilyId
    await db.exerciseSet.update({where:{studentId_id:{studentId:actor,id:set.id!}},data:{payload:toInputJson(missing)}})
    const fact=(await step(await episode(),'attempt',0,{selectedIndex:0})).event
    expect(fact).not.toHaveProperty('questionFamilyId')
    await client.recordLearningEpisode!({event:fact})
    const rows=await db.$queryRaw<{event:LearningFactV2}[]>`SELECT event FROM learning_fact_inbox_v2 WHERE event_id=${fact.eventId}`
    expect(rows[0]!.event).not.toHaveProperty('questionFamilyId')
  })

  it('rejects unsupported calculation questions and out-of-range choices',async()=>{
    const calcRaw=raw.exerciseSets.find((s:{questions:{type:string}[]})=>s.questions.some(q=>q.type==='calculation'))
    const calc=normalizeSet(calcRaw,'AS Physics')
    await db.exerciseSet.upsert({where:{studentId_id:{studentId:actor,id:calc.id!}},
      create:{id:calc.id!,studentId:actor,kind:'bank',payload:toInputJson(calc)},update:{payload:toInputJson(calc)}})
    const practice=await service().startPractice({commandId:'calc',exerciseSetId:calc.id})
    await expect(service().openEpisode(practice.practiceId,{questionId:calc.questions.find(q=>q.type==='calculation')!.id}))
      .rejects.toMatchObject({code:'QUESTION_TYPE_UNSUPPORTED'})
    const e=await episode()
    await expect(step(e,'attempt',0,{selectedIndex:999})).rejects.toMatchObject({code:'INVALID_OPTION'})
    await expect(step(e,'settle',0)).rejects.toMatchObject({code:'ATTEMPT_REQUIRED'})
    expect(await db.learningAction.count()).toBe(0)
  })

  it('runs the public API with server-owned grading and rejects browser verdicts',async()=>{
    const app=buildApp({prisma:db,env:parseEnv({NODE_ENV:'test',DATABASE_URL:learningTestUrl(),STUDENT_ID:actor,
      LOG_LEVEL:'silent',TUTOR_ENABLED:'true',LEARNING_FACTS_ENABLED:'true',LEARNING_FACT_TOKEN:token,AGENT_BASE_URL:baseUrl})})
    try {
      const opened=await app.inject({method:'POST',url:'/api/tutor/episodes',payload:{commandId:'api-open',questionId}})
      expect(opened.statusCode).toBe(200)
      const e=opened.json().data
      const payload={type:'attempt',commandId:'api-attempt',expectedSeq:0,contentVersion:e.contentVersion,selectedIndex:1}
      for(const field of ['isCorrect','studentId','knowledgeEvidence']) {
        const result=await app.inject({method:'POST',url:`/api/tutor/episodes/${e.episodeId}/commands`,payload:{...payload,[field]:true}})
        expect(result.statusCode).toBe(400)
      }
      const result=await app.inject({method:'POST',url:`/api/tutor/episodes/${e.episodeId}/commands`,payload})
      expect(result.statusCode).toBe(200)
      expect(result.json().data.event.payload.verdict).toBe('incorrect')
    } finally {await app.close()}
  })

  it('retires the unadmitted raw write API even with default flags',async()=>{
    const app=buildApp({prisma:db,env:parseEnv({NODE_ENV:'test',DATABASE_URL:learningTestUrl(),LOG_LEVEL:'silent'})})
    try {expect((await app.inject({method:'POST',url:'/api/learning/practices',payload:{}})).statusCode).toBe(410)}
    finally {await app.close()}
  })

  it('delivers the transactional outbox to the actual Python HTTP/PostgreSQL inbox',async()=>{
    const e=await episode()
    await step(e,'attempt',0,{selectedIndex:1});await step(e,'help',1,{level:1});await step(e,'attempt',2,{selectedIndex:0});await step(e,'settle',3)
    const dispatcher=new OutboxDispatcher(new PrismaOutboxStore(db),client,logger)
    await dispatcher.dispatchOnce();await dispatcher.stop()
    expect(await db.outboxEvent.count({where:{status:'delivered'}})).toBe(4)
    const rows=await db.$queryRaw<{count:bigint}[]>`SELECT count(*) FROM learning_fact_inbox_v2 WHERE episode_id=${e.episodeId}`
    expect(Number(rows[0]!.count)).toBe(4)
    // The isolated consumer starts no legacy mastery/profile writer.
    const table=await db.$queryRaw<{name:string|null}[]>`SELECT to_regclass('student_knowledge_states')::text AS name`
    expect(table[0]!.name).toBeNull()
  })

  it('accepts duplicate concurrent delivery once and rejects same-ID changed content',async()=>{
    const fact=(await step(await episode(),'attempt',0,{selectedIndex:0})).event
    const replies=await Promise.all([postFact(fact),postFact(fact)])
    const bodies=await Promise.all(replies.map(r=>r.json()))
    expect(replies.map(r=>r.status)).toEqual([200,200])
    expect(bodies.filter(b=>typeof b==='object' && b!==null && 'data' in b
      && typeof b.data==='object' && b.data!==null && 'duplicate' in b.data && b.data.duplicate===false)).toHaveLength(1)
    const changed={...fact,payload:{...fact.payload,verdict:'incorrect'}}
    expect((await postFact(changed)).status).toBe(409)
    expect((await postFact({...fact,studentId:other})).status).toBe(409)
  })

  it('retries a lost delivery acknowledgement without duplicating accepted evidence',async()=>{
    const e=await episode();await step(e,'attempt',0,{selectedIndex:0})
    let loseAck=true,clock=Date.now()
    const unreliable={...client,async recordLearningEpisode(request:Parameters<NonNullable<typeof client.recordLearningEpisode>>[0]) {
      await client.recordLearningEpisode!(request)
      if(loseAck) {loseAck=false;throw new AgentUnavailableError()}
    }}
    const worker=new OutboxDispatcher(new PrismaOutboxStore(db),unreliable,logger,{now:()=>new Date(clock)})
    await worker.dispatchOnce()
    expect(await db.outboxEvent.count({where:{status:'failed'}})).toBe(1)
    clock+=2000;await worker.dispatchOnce();await worker.stop()
    expect(await db.outboxEvent.count({where:{status:'delivered',attemptCount:2}})).toBe(1)
    const rows=await db.$queryRaw<{count:bigint}[]>`SELECT count(*) FROM learning_fact_inbox_v2 WHERE episode_id=${e.episodeId}`
    expect(Number(rows[0]!.count)).toBe(1)
  })

  it('dead-letters a permanent identity conflict instead of repeatedly sending it',async()=>{
    const fact=(await step(await episode(),'attempt',0,{selectedIndex:0})).event
    await client.recordLearningEpisode!({event:fact})
    const conflicting={...fact,payload:{...fact.payload,verdict:'incorrect'}}
    await db.outboxEvent.update({where:{id:fact.eventId},data:{payload:toInputJson({event:conflicting})}})
    const worker=new OutboxDispatcher(new PrismaOutboxStore(db),client,logger)
    await worker.dispatchOnce();await worker.dispatchOnce();await worker.stop()
    const saved=await db.outboxEvent.findUniqueOrThrow({where:{id:fact.eventId}})
    expect(saved).toMatchObject({status:'dead_letter',attemptCount:1,lastErrorCode:'LEARNING_FACT_CONFLICT'})
  })

  it('accepts out-of-order facts without inventing an aggregate',async()=>{
    const e=await episode()
    const first=await step(e,'attempt',0,{selectedIndex:1})
    const help=await step(e,'help',1,{level:1})
    expect((await postFact(help.event)).status).toBe(200)
    expect((await postFact(first.event)).status).toBe(200)
    const rows=await db.$queryRaw<{seq:number}[]>`SELECT seq FROM learning_fact_inbox_v2 WHERE episode_id=${e.episodeId} ORDER BY seq`
    expect(rows.map(r=>r.seq)).toEqual([1,2])
  })

  it('rejects foreign episode binding even under a new event ID',async()=>{
    const e=await episode(), first=await step(e,'attempt',0,{selectedIndex:1}), second=await step(e,'attempt',1,{selectedIndex:0})
    await client.recordLearningEpisode!({event:first.event})
    expect((await postFact({...second.event,contentVersion:'0'.repeat(64)})).status).toBe(409)
    expect((await postFact({...second.event,commandId:first.event.commandId})).status).toBe(409)
  })

  it('requires service authentication and rejects v1/malformed facts',async()=>{
    const fact=(await step(await episode(),'attempt',0,{selectedIndex:0})).event
    expect((await postFact(fact,'not-the-service-token')).status).toBe(401)
    expect((await postFact({...fact,schemaVersion:1})).status).toBe(422)
    const invalid={...fact,payload:{...fact.payload,assistance:'help_available',priorHelpSeqs:[]}}
    expect(learningFactV2Schema.safeParse(invalid).success).toBe(false)
    expect((await postFact(invalid)).status).toBe(422)
    expect((await postFact({...fact,seq:true})).status).toBe(422)
    expect((await postFact({...fact,localMastery:0.99})).status).toBe(422)
  })
})
