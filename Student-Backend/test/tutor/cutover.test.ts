import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {beforeAll,afterAll,it,expect} from 'vitest'
import {buildApp} from '../../src/app.js'
import {parseEnv} from '../../src/config/env.js'
import {createLearningTestPrisma,learningTestUrl} from '../helpers/learning-postgres.js'
import {createStudentSeedData,seedStudentData} from '../../prisma/seed-data.js'
import {normalizeSet} from '../../prisma/import-questions.js'
import {exerciseSetSchema} from '../../src/contracts/student-contracts.js'
import {toInputJson} from '../../src/db/json.js'
import {buildSessionLearningEvent} from '../../src/modules/sessions/session-learning-event.js'
import {LearningEvidenceService} from '../../src/modules/learning-evidence/service.js'
import {LearningReadModel} from '../../src/modules/tutor/read-model.js'
import {TutorApplication} from '../../src/modules/tutor/service.js'
import {PrismaOutboxStore} from '../../src/modules/outbox/outbox.service.js'

const db=createLearningTestPrisma(),actor='cutover-'+randomUUID(),q='drill-ef-direction-02'
const seed=createStudentSeedData(actor),origin=process.env.NOME_TEST_AGENT_URL!,token=process.env.NOME_TEST_FACT_TOKEN!
const app=buildApp({prisma:db,env:parseEnv({NODE_ENV:'test',DATABASE_URL:learningTestUrl(),STUDENT_ID:actor,
  LOG_LEVEL:'silent',TUTOR_ENABLED:'true',LEARNING_FACTS_ENABLED:'true',LEARNING_FACT_TOKEN:token,AGENT_BASE_URL:origin})})
async function req(path:string,body?:unknown,method?:'GET'|'POST'|'PATCH'){
  const r=await app.inject({method:method??(body===undefined?'GET':'POST'),url:path,
    ...(body===undefined?{}:{payload:JSON.stringify(body),headers:{'Content-Type':'application/json'}})})
  return {status:r.statusCode,...r.json()}
}
async function start(){return (await req('/api/tutor/episodes',{commandId:randomUUID(),questionId:q})).data}
async function command(e:any,type:string,extra={}){
  const r=await req(`/api/tutor/episodes/${e.episodeId}/commands`,{commandId:randomUUID(),expectedSeq:e.seq,contentVersion:e.contentVersion,type,...extra})
  expect(r.status).toBe(200);return (await req(`/api/tutor/episodes/${e.episodeId}`)).data
}
async function overview(){
  for(let i=0;i<80;i++){
    await app.outboxDispatcher.dispatchOnce()
    const r=await req('/api/learning/overview');expect(r.status).toBe(200)
    if(r.data.learning.status==='ready')return r.data
    await new Promise(r=>setTimeout(r,100))
  }throw Error('M9 did not synchronize')
}
beforeAll(async()=>{
  await seedStudentData(db,seed)
  for(const filename of ['question-bank-electric-fields-foundation.v1.json','question-bank-9702-12-2010-mj.v2.json']){
    const raw=JSON.parse(readFileSync(new URL('../../prisma/'+filename,import.meta.url),'utf8'))
    for(const input of raw.exerciseSets){const set=normalizeSet(input,'AS Physics');await db.exerciseSet.create({data:{studentId:actor,id:set.id!,kind:'bank',payload:toInputJson(set)}})}
  }
})
afterAll(async()=>{await app.close();await db.$disconnect()})

it('cold start ignores the real old seed session and its assisted correct answer',async()=>{
  const v=await overview()
  expect(v.records).toEqual([]);expect(v.learning.states[0].observations).toEqual([])
  expect(v.learning.states[0].mastery).toMatchObject({level:'unassessed',score:null})
  const history=await req('/api/learning/history/sessions/session-calculus-foundations')
  expect(history.data).toMatchObject({source:'legacy',readOnly:true})
  expect(history.data.record.questions[0].result).toMatchObject({hintsUsed:1,solvedAtHintLevel:1})
})

it('opens all valid choice questions while keeping non-choice blocked and never exposing answers in the library',async()=>{
  const result=await req('/api/learning/library')
  const questions=result.data.flatMap((s:any)=>s.questions)
  const eligible=questions.filter((q:any)=>q.eligible)
  expect(eligible.length).toBeGreaterThan(2)
  expect(eligible.every((q:any)=>q.type==='choice')).toBe(true)
  expect(eligible.map((q:any)=>q.id)).toEqual(expect.arrayContaining([q,'q-9702-12-2010-mj-27','drill-ef-core-02','q-9702-12-2010-mj-04']))
  expect(JSON.stringify(questions)).not.toMatch(/correctIndex|correctDisplay|markScheme/)
  const blocked=questions.find((q:any)=>q.type==='calculation')
  expect((await req('/api/tutor/episodes',{commandId:randomUUID(),questionId:blocked.id})).status).toBe(422)
})

it('keeps an open episode tied to its release when the question bank changes',async()=>{
  const existing=await start()
  const key={studentId_id:{studentId:actor,id:'drill-electric-force-direction'}}
  const row=await db.exerciseSet.findUniqueOrThrow({where:key})
  const source=exerciseSetSchema.parse(row.payload)
  const draft={...source,questions:source.questions.map(question=>question.id===q
    ? {...question,content:question.content+' (editorial draft)'}
    : question)}
  await db.exerciseSet.update({where:key,data:{payload:toInputJson(draft)}})
  try {
    expect(await req('/api/tutor/episodes',{commandId:randomUUID(),questionId:q}))
      .toMatchObject({status:409,code:'QUESTION_NOT_ADMITTED'})
    const restored=await req('/api/tutor/episodes/'+existing.episodeId)
    expect(restored.status).toBe(200)
    expect(restored.data).toMatchObject({
      contentVersion:existing.contentVersion,
      question:{content:existing.question.content,difficulty:1,availableHintLevels:[1]},
    })
    const viewed=await req('/api/tutor/episodes/'+existing.episodeId+'/commands',{
      type:'help',level:1,commandId:randomUUID(),expectedSeq:0,contentVersion:existing.contentVersion,
    })
    expect(viewed.status).toBe(200)
    expect(viewed.data.event.payload.type).toBe('help.released')
  } finally {
    await db.exerciseSet.update({where:key,data:{payload:toInputJson(source)}})
  }
})

it('retires direct legacy writes without changing old session/error rows',async()=>{
  const before=[await db.session.count({where:{studentId:actor}}),await db.errorItem.count({where:{studentId:actor}})]
  for(const [method,path] of [['POST','/api/sessions'],['POST','/api/errors/batch'],['POST','/api/errors/e/redo'],
    ['POST','/api/errors/e/verification'],['PATCH','/api/errors/e'],['POST','/api/questions/q/variant'],
    ['POST','/api/learner-state-reports'],['POST','/api/learning/practices'],['PATCH','/api/tasks/t']] as const){
    const r=await req(path,{},method);expect(r.status,path).toBe(410);expect(r.code).toBe('LEARNING_ENTRY_RETIRED')
  }
  expect([await db.session.count({where:{studentId:actor}}),await db.errorItem.count({where:{studentId:actor}})]).toEqual(before)
  for(const path of ['analyze','diagnose','hint','tutor-chat','profile/facts','profile/session-completed','graph-chat']){
    const r=await fetch(origin+'/api/agent/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})
    expect(r.status,path).toBe(410)
  }
  expect(await (await fetch(origin+'/health')).json()).toMatchObject({learningMode:'kernel',legacyProfileWorker:false})
})

it('retains old queued states without claiming them, while new facts still synchronize',async()=>{
  const old=buildSessionLearningEvent(actor,seed.sessions[0]!)
  for(const status of ['pending','failed','processing'])await db.outboxEvent.create({data:{id:randomUUID(),studentId:actor,
    aggregateType:'session',aggregateId:seed.sessions[0]!.sessionId,eventType:'session.completed',schemaVersion:1,
    payload:toInputJson(old),status,availableAt:new Date(0),lockedAt:status==='processing'?new Date(0):null,attemptCount:3}})
  const claimed=await new PrismaOutboxStore(db).claimBatch({now:new Date(),workerId:randomUUID(),batchSize:20,lockMs:1})
  expect(claimed.every(e=>e.eventType==='learning.episode_fact')).toBe(true)
  let e=await start();e=await command(e,'attempt',{selectedIndex:0});await command(e,'settle')
  expect((await overview()).learning.states[0].observations.length).toBe(1)
  const rows=await db.outboxEvent.findMany({where:{studentId:actor,eventType:'session.completed'}})
  expect(rows.map(r=>r.status).sort()).toEqual(['failed','pending','processing'])
  expect(rows.every(r=>r.attemptCount===3)).toBe(true)
})

it('withholds all current observations while the new settlement is undelivered; never falls back',async()=>{
  const service=new LearningEvidenceService(db,actor),e=await start()
  await service.execute(e.episodeId,{commandId:randomUUID(),type:'attempt',expectedSeq:0,contentVersion:e.contentVersion,selectedIndex:1})
  await service.execute(e.episodeId,{commandId:randomUUID(),type:'settle',expectedSeq:1,contentVersion:e.contentVersion})
  const delayed=(await req('/api/learning/overview')).data
  expect(delayed.learning).toEqual({status:'syncing',states:[]});expect(delayed.next).toEqual([])
  const disconnected=new LearningReadModel(db,actor,new TutorApplication(db,actor,'http://127.0.0.1:1',token))
  expect((await disconnected.overview()).learning).toEqual({status:'unavailable',states:[]})
  await app.outboxDispatcher.dispatchOnce();expect((await overview()).learning.status).toBe('ready')
})

it('separates identical legacy and episode IDs and refuses another student episode',async()=>{
  let e=await start();e=await command(e,'attempt',{selectedIndex:1});e=await command(e,'settle');await overview()
  await db.session.create({data:{id:e.episodeId,studentId:actor,taskId:seed.sessions[0]!.taskId??null,submittedAt:new Date(seed.sessions[0]!.completedAt),
    payload:toInputJson({...seed.sessions[0]!,sessionId:e.episodeId})}})
  expect((await req('/api/learning/summary/'+e.episodeId)).data.source).toBe('episode')
  expect((await req('/api/learning/history/sessions/'+e.episodeId)).data.source).toBe('legacy')
  const otherActor=actor+'-other'
  await seedStudentData(db,createStudentSeedData(otherActor))
  const original=await db.learningEpisode.findUniqueOrThrow({where:{studentId_id:{studentId:actor,id:e.episodeId}}})
  const practice=await db.learningPractice.create({data:{id:randomUUID(),studentId:otherActor,commandId:randomUUID(),
    requestHash:'foreign-fixture',exerciseSetId:seed.exerciseSets[0]!.value.id!}})
  const other=await db.learningEpisode.create({data:{id:randomUUID(),studentId:otherActor,practiceId:practice.id,
    questionId:q,contentVersion:e.contentVersion,snapshot:toInputJson(original.snapshot)}})
  expect((await req('/api/learning/summary/'+other.id)).status).toBe(404)
  expect((await req('/api/learning/summary/not-an-episode')).status).toBe(404)
})

it('keeps existing notes and preferences usable without reactivating learning writes',async()=>{
  const boot=await req('/api/learning/notes-workspace');expect(boot.status).toBe(200);expect(boot.data.notes.length).toBeGreaterThan(0)
  expect(boot.data.sessions).toBeUndefined();expect(boot.data.learningSummary).toBeUndefined()
  expect((await req('/api/learning/settings')).data.settings).toEqual(seed.settings)
  expect((await req('/api/student/settings',{tone:47,dailyGoalHours:2},'PATCH')).status).toBe(200)
  expect((await req('/api/learning/settings')).data.settings).toMatchObject({tone:47,dailyGoalHours:2})
  expect((await req('/api/learner-state-reports',{reportId:'old'})).status).toBe(410)
})

it('reports legacy history presence and forwards 3-tier tone preference into tutor operations',async()=>{
  const v=await overview()
  expect(v.hasLegacyHistory).toBe(true)
  expect(Array.isArray(v.openPractices)).toBe(true)

  const cleanActor='clean-'+randomUUID()
  const cleanSeed=createStudentSeedData(cleanActor)
  await seedStudentData(db,{...cleanSeed,sessions:[],errors:[],tasks:[],taskAdjustments:[],exerciseSets:[]})
  const cleanApp=buildApp({prisma:db,env:parseEnv({NODE_ENV:'test',DATABASE_URL:learningTestUrl(),STUDENT_ID:cleanActor,
    LOG_LEVEL:'silent',TUTOR_ENABLED:'true',LEARNING_FACTS_ENABLED:'true',LEARNING_FACT_TOKEN:token,AGENT_BASE_URL:origin})})
  try {
    const cleanOverview=await cleanApp.inject({method:'GET',url:'/api/learning/overview'})
    expect(cleanOverview.statusCode).toBe(200)
    expect(cleanOverview.json().data.hasLegacyHistory).toBe(false)
  } finally {
    await cleanApp.close()
  }

  // Update tone to warm (85) and verify TutorOperation captures tone='warm'
  expect((await req('/api/student/settings',{tone:85},'PATCH')).status).toBe(200)
  const e=await start()
  const op=await req(`/api/tutor/episodes/${e.episodeId}/operations`,{
    commandId:randomUUID(),expectedSeq:e.seq,contentVersion:e.contentVersion,entry:'qa',message:'这道题怎么看方向？',
  })
  expect(op.status).toBe(200)
  const storedOp=await db.tutorOperation.findUniqueOrThrow({where:{id:op.data.id}})
  expect((storedOp.request as {tone?:string}).tone).toBe('warm')
  // Reset back to default
  expect((await req('/api/student/settings',{tone:50},'PATCH')).status).toBe(200)
})
