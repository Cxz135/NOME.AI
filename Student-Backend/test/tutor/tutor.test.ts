import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe,it,expect,afterAll } from 'vitest'
import { LearningEvidenceService } from '../../src/modules/learning-evidence/service.js'
import { createLearningTestPrisma } from '../helpers/learning-postgres.js'

const db=createLearningTestPrisma()
afterAll(()=>db.$disconnect())
const origin=process.env.NOME_TEST_TUTOR_URL!
const agentOrigin=process.env.NOME_TEST_AGENT_URL!
if([origin,agentOrigin].some(url=>!url || new URL(url).hostname!=='127.0.0.1'))throw Error('Use isolated tutor runner')
const q='drill-ef-direction-02'
const beam='q-9702-12-2010-mj-27'
const studentId='tutor-demo-student'

async function request(path:string,body?:unknown):Promise<{status:number;data:any;code?:string}>{
  const res=await fetch(origin+'/api/tutor'+path,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json'},
    ...(body===undefined?{}:{body:JSON.stringify(body)})})
  const payload=await res.json() as {data:any;code?:string}
  return {...payload,status:res.status}
}
async function start(questionId=q){const r=await request('/episodes',{commandId:randomUUID(),questionId});expect(r.status).toBe(200);return r.data}
async function step(e:any,type:string,selectedIndex?:number){
  const r=await request(`/episodes/${e.episodeId}/commands`,{commandId:randomUUID(),expectedSeq:e.seq,contentVersion:e.contentVersion,type,
    ...(selectedIndex===undefined?{}:{selectedIndex})});expect(r.status).toBe(200);return (await request(`/episodes/${e.episodeId}`)).data
}
function hintCommand(e:any,level:number){
  return {commandId:randomUUID(),expectedSeq:e.seq,contentVersion:e.contentVersion,type:'help',level}
}
async function releaseHint(e:any,level:number){
  return request(`/episodes/${e.episodeId}/commands`,hintCommand(e,level))
}
async function operate(e:any,entry='qa',message='这道题用到什么原理？',extra={}){
  const r=await request(`/episodes/${e.episodeId}/operations`,{commandId:randomUUID(),expectedSeq:e.seq,contentVersion:e.contentVersion,entry,message,...extra})
  expect(r.status).toBe(200);return r.data
}
async function finish(id:string){
  for(let i=0;i<80;i++){
    const r=await request(`/operations/${id}/reconcile`,{});expect(r.status).toBe(200)
    if(!['running','unknown'].includes(r.data.status))return r.data
    await new Promise(r=>setTimeout(r,100))
  }
  throw Error('Operation did not finish')
}
async function synced(id:string){
  for(let i=0;i<80;i++){
    const r=await request(`/episodes/${id}/state`);expect(r.status).toBe(200)
    if(r.data.synchronized)return r.data.state
    await new Promise(r=>setTimeout(r,100))
  }
  throw Error('Learning state did not synchronize')
}

async function internal(path:string,body?:unknown){
  return fetch(agentOrigin+'/api/internal/tutor'+path,{
    method:body===undefined?'GET':'POST',
    headers:{Authorization:'Bearer '+process.env.NOME_TEST_FACT_TOKEN,'Content-Type':'application/json'},
    ...(body===undefined?{}:{body:JSON.stringify(body)}),
  })
}

async function rawResult(id:string){
  for(let i=0;i<80;i++){
    const r=await internal(`/operations/${id}?studentId=${studentId}`)
    expect(r.status).toBe(200)
    const result=await r.json() as any
    if(result.status!=='running')return result
    await new Promise(r=>setTimeout(r,50))
  }
  throw Error('Backend did not finish')
}

function expectNoPythonJob(episodeId:string){
  const runtime=process.env.TUTOR_RUNTIME_DIR
  if(!runtime)return
  if(!resolve(runtime).startsWith(resolve('../backend/.runtime/m11a-test')+'/')){
    throw Error('Refusing to inspect a non-isolated tutor runtime')
  }
  const ledger=new DatabaseSync(join(runtime,'application.sqlite'),{readOnly:true})
  try {
    const matching=ledger.prepare("SELECT count(*) AS total FROM jobs WHERE json_extract(request, '$.episodeId') = ?")
    expect(matching.get(episodeId)?.total).toBe(0)
  } finally {
    ledger.close()
  }
}

describe('Fixed hints and scripted question QA over real HTTP + PostgreSQL + Neo4j',()=>{
  it('releases the authored hint before the first answer and projects assisted success without a model job',async()=>{
    let e=await start()
    expect(e.question).toMatchObject({difficulty:1,availableHintLevels:[1]})
    expect(e.question.correctIndex).toBeUndefined()
    expect(e.question.hints).toBeUndefined()
    expect(e.actions).toEqual([])
    const release=await releaseHint(e,1)
    expect(release.status).toBe(200)
    expect(release.data).toMatchObject({
      episodeId:e.episodeId,seq:1,
      help:{level:1,content:'先画出正试探电荷在这里的受力箭头，再考虑把电荷的符号换成负号时，箭头会怎样变化。'},
      event:{schemaVersion:2,contentVersion:e.contentVersion,payload:{type:'help.released',level:1}},
    })
    e=(await request(`/episodes/${e.episodeId}`)).data
    expect(e.actions).toEqual([release.data])
    const fixtureId=e.episodeId
    e=await step(e,'attempt',0)
    expect(e.actions.at(-1).event.payload).toMatchObject({
      verdict:'correct',ordinal:1,assistance:'help_available',priorHelpSeqs:[1],
    })
    e=await step(e,'settle')
    const state=await synced(fixtureId)
    expect(state.observations.find((o:any)=>o.episode_id===fixtureId)).toMatchObject({original_status:'assisted_success'})
    expect(await db.tutorOperation.count({where:{episodeId:fixtureId}})).toBe(0)
    expectNoPythonJob(fixtureId)
  },15000)

  it('does not release an unviewed hint after settlement or open a retired AI entry',async()=>{
    let e=await start()
    const opPath=`/episodes/${e.episodeId}/operations`
    const binding={expectedSeq:e.seq,contentVersion:e.contentVersion,message:'请帮我看看本题'}
    expect(await request(opPath,{...binding,commandId:randomUUID(),entry:'hint'}))
      .toMatchObject({status:410,code:'TUTOR_ENTRY_RETIRED'})
    e=await step(e,'attempt',0)
    e=await step(e,'settle')
    expect((await releaseHint(e,1)).status).toBe(409)
    expect(await request(opPath,{...binding,expectedSeq:e.seq,commandId:randomUUID(),entry:'interpret'}))
      .toMatchObject({status:410,code:'TUTOR_ENTRY_RETIRED'})
    expect(await db.tutorOperation.count({where:{episodeId:e.episodeId}})).toBe(0)
    expectNoPythonJob(e.episodeId)
  })

  it('publishes a question before exposure, resumes same turn and projects assisted success',async()=>{
    let e=await start();expect(e.question.correctIndex).toBeUndefined();expect(e.question.hints).toBeUndefined()
    e=await step(e,'attempt',1)
    const op=await operate(e,'qa','ask-first：请先问我一个问题')
    const waiting=await finish(op.id);expect(waiting.status).toBe('waiting')
    expect(waiting.result.artifact.kind).toBe('question')
    e=(await request(`/episodes/${e.episodeId}`)).data
    expect(e.seq).toBe(2);expect(e.actions[1].event.schemaVersion).toBe(3)
    expect(e.actions[1].artifact).toEqual(waiting.result.artifact)
    expect(await finish(op.id)).toEqual(waiting)
    const reply=await operate(e,'qa','这是负电荷',{parentOperationId:op.id,reply:{interrupt_id:waiting.result.interrupt.interrupt_id,
      version:waiting.result.interrupt.version,reply_id:randomUUID(),action:'answer',text:'这是负电荷'}})
    const answer=await finish(reply.id)
    expect(answer).toMatchObject({status:'completed',result:{modelRequests:2,
      artifact:{kind:'answer',sourceIds:[],releaseHash:e.contentVersion}}})
    expect(answer.result.artifact.turnId).toBe(waiting.result.artifact.turnId)
    e=(await request(`/episodes/${e.episodeId}`)).data;expect(e.seq).toBe(3)
    e=await step(e,'attempt',0);expect(e.actions.at(-1).event.payload.priorHelpSeqs).toEqual([2,3])
    e=await step(e,'settle');const state=await synced(e.episodeId)
    expect(state.observations.find((o:any)=>o.episode_id===e.episodeId)).toMatchObject({original_status:'assisted_success',family_id:'qf-exact-v1-eb6456a663af6752'})
    expect(e.actions.filter((a:any)=>a.artifact)).toHaveLength(2)
  },20000)

  it('rejects forged identities, unknown questions and unsigned internal calls',async()=>{
    const r=await request('/episodes',{commandId:randomUUID(),questionId:q,studentId:'another'});expect(r.status).toBe(400)
    expect((await request('/episodes',{commandId:randomUUID(),questionId:'question-does-not-exist'})).status).toBe(422)
    expect((await request('/episodes',{commandId:randomUUID(),questionId:'q-9702-11-2011-mj-30'})).status).toBe(200)
    const res=await fetch(process.env.NOME_TEST_AGENT_URL+'/api/internal/tutor/operations/nope?studentId=another')
    expect(res.status).toBe(401)
  })

  it('freezes a command after response loss and refuses changed parameters',async()=>{
    const e=await start();const payload={commandId:randomUUID(),expectedSeq:0,contentVersion:e.contentVersion,type:'attempt',selectedIndex:1}
    const first=await request(`/episodes/${e.episodeId}/commands`,payload)
    expect((await request(`/episodes/${e.episodeId}/commands`,payload)).data).toEqual(first.data)
    expect((await request(`/episodes/${e.episodeId}/commands`,{...payload,selectedIndex:0})).status).toBe(409)
    const op=await operate((await request(`/episodes/${e.episodeId}`)).data)
    const result=await finish(op.id);expect(result.status).toBe('completed')
    const a=await request(`/operations/${op.id}/reconcile`,{}),b=await request(`/operations/${op.id}/reconcile`,{})
    expect(a.data).toEqual(b.data)
    expect((await request(`/episodes/${e.episodeId}`)).data.seq).toBe(2)
  },15000)

  it('refuses an old waiting reply after another answer; cancellation remains available',async()=>{
    let e=await start();const op=await operate(e,'qa','ask-first')
    const waiting=await finish(op.id);expect(waiting.status).toBe('waiting')
    e=(await request(`/episodes/${e.episodeId}`)).data;e=await step(e,'attempt',0)
    const r=await request(`/episodes/${e.episodeId}/operations`,{commandId:randomUUID(),expectedSeq:e.seq,contentVersion:e.contentVersion,
      entry:'qa',message:'回答',parentOperationId:op.id,reply:{interrupt_id:waiting.result.interrupt.interrupt_id,
        version:waiting.result.interrupt.version,reply_id:randomUUID(),action:'answer',text:'负电荷'}})
    expect(r.status).toBe(409)
    const cancelled=await request(`/operations/${op.id}/cancel`,{});expect(cancelled.status).toBe(200)
    expect((await finish(cancelled.data.id)).status).toBe('cancelled')
    expect((await request(`/episodes/${e.episodeId}`)).data.seq).toBe(2)
  },15000)

  it('exhausts the existing loop budget without exposing uncommitted prose',async()=>{
    const e=await start(),op=await operate(e,'qa','budget-fixture')
    const result=await finish(op.id);expect(result.status).toBe('budget_exhausted');expect(result.result.artifact).toBeUndefined()
    expect((await request(`/episodes/${e.episodeId}`)).data.seq).toBe(0)
  },15000)

  it('reads old snapshots and saved teaching, and lets students dispute a legacy hypothesis',async()=>{
    // Create the preceding schema through the real M8 writer, as before fixed-hint admission.
    const learning=new LearningEvidenceService(db,studentId)
    const practice=await learning.startPractice({commandId:randomUUID(),exerciseSetId:'drill-electric-force-direction'})
    let e:any=await learning.openEpisode(practice.practiceId,{questionId:q})
    const snapshot=(await db.learningEpisode.findUniqueOrThrow({where:{id:e.episodeId}})).snapshot
    expect(snapshot).not.toHaveProperty('difficulty')
    const restored=await request(`/episodes/${e.episodeId}`)
    expect(restored.status).toBe(200)
    expect(restored.data.contentVersion).toBe(e.contentVersion)
    expect(restored.data.question).not.toHaveProperty('difficulty')
    expect(await releaseHint(e,1)).toMatchObject({status:409,code:'NEW_QUESTION_VERSION_REQUIRED'})

    // Replay the previous internal QA entry, including its verified graph reference.
    // The old generated artifact is a recorded fact and must remain readable.
    const answerId=randomUUID()
    const answer=await internal('/operations',{operationId:answerId,studentId,episodeId:e.episodeId,expectedSeq:0,
      contentVersion:e.contentVersion,turnId:answerId,entry:'qa',question:snapshot,facts:[],message:'解释电场力方向'})
    expect(answer.status).toBe(200)
    const archived=await rawResult(answerId)
    expect(archived).toMatchObject({status:'completed',artifact:{kind:'answer',sourceIds:['electric-force-note']}})
    await learning.publishArtifact(e.episodeId,0,e.contentVersion,archived.artifact)
    e=(await request(`/episodes/${e.episodeId}`)).data
    expect(e.actions).toHaveLength(1)
    expect(e.actions[0].artifact).toEqual(archived.artifact)
    e=await step(e,'attempt',1);e=await step(e,'attempt',0);e=await step(e,'settle')
    await synced(e.episodeId)
    const operationId=randomUUID()
    // Simulate an existing legacy AI operation through the same authenticated service.
    const legacy=await internal('/operations',{operationId,studentId,episodeId:e.episodeId,expectedSeq:e.seq,
      contentVersion:e.contentVersion,turnId:operationId,entry:'interpret',question:snapshot,
      facts:e.actions.map((a:any)=>a.event),message:'解释这次表现'})
    expect(legacy.status).toBe(200)
    const result=await rawResult(operationId)
    expect(result.status).toBe('completed')
    const h=result.hypothesis;expect(h.status).toBe('candidate')
    const denial={commandId:randomUUID(),inferenceId:h.inference_id,expectedRevision:h.revision,explanation:'不是，我只是看错了题干。'}
    const denied=await request(`/episodes/${e.episodeId}/disputes`,denial)
    expect((await request(`/episodes/${e.episodeId}/disputes`,denial)).data).toEqual(denied.data)
    expect(denied.status).toBe(200);expect(denied.data.status).toBe('disputed')
    expect((await request(`/episodes/${e.episodeId}`)).data.seq).toBe(e.seq)
    const state=await synced(e.episodeId);expect(state.hypothesis_revisions[h.inference_id]).toBe(2)
    expect(state.hypotheses.some((x:any)=>x.inference_id===h.inference_id)).toBe(false)
    expect(state.next_action).toBe('clarify_reason')
  },15000)
  it('rejects a generated artifact if an answer advances its input watermark',async()=>{
    let e=await start();const op=await operate(e)
    expect((await rawResult(op.id)).status).toBe('completed')
    e=await step(e,'attempt',0)
    const result=await finish(op.id);expect(result.status).toBe('stale')
    e=(await request(`/episodes/${e.episodeId}`)).data
    expect(e.seq).toBe(1);expect(e.actions[0].event.payload.assistance).toBe('none_recorded')
    expect(e.actions.some((a:any)=>a.artifact)).toBe(false)
  },15000)

  it('recovers publication committed before its application response receipt',async()=>{
    const e=await start(),op=await operate(e),raw=await rawResult(op.id)
    expect(raw.status).toBe('completed')
    const committed=await new LearningEvidenceService(db,studentId).publishArtifact(e.episodeId,0,e.contentVersion,raw.artifact)
    // Crash boundary: business commit exists; the application operation is still running.
    expect((await db.tutorOperation.findUniqueOrThrow({where:{id:op.id}})).status).toBe('running')
    const replay=await finish(op.id);expect(replay.status).toBe('completed')
    expect(replay.result.seq).toBe(committed.seq)
    expect(await db.learningAction.count({where:{episodeId:e.episodeId}})).toBe(1)
    expect(await db.outboxEvent.count({where:{aggregateId:e.episodeId}})).toBe(1)
  },15000)

  it('cancels a running model request without releasing help',async()=>{
    const e=await start(),op=await operate(e,'qa','slow-fixture')
    const result=await request(`/operations/${op.id}/cancel`,{})
    expect(result.status).toBe(200);expect(result.data.status).toBe('cancelled')
    expect((await request(`/episodes/${e.episodeId}`)).data.seq).toBe(0)
  },15000)

  it('preserves a new-context success and does not count its repetition as more coverage',async()=>{
    let first=await start('q-9702-12-2010-mj-27');first=await step(first,'attempt',3);first=await step(first,'settle')
    const a=await synced(first.episodeId)
    expect(a.observations.find((o:any)=>o.episode_id===first.episodeId)).toMatchObject({
      original_status:'unassisted_success_observed',new_content:true,
    })
    let repeat=await start('q-9702-12-2010-mj-27');repeat=await step(repeat,'attempt',3);repeat=await step(repeat,'settle')
    const b=await synced(repeat.episodeId)
    expect(b.content_coverage).toBe(a.content_coverage)
    expect(b.observations.find((o:any)=>o.episode_id===repeat.episodeId).status).toBe('repeated_success')
    expect((await request(`/episodes/${repeat.episodeId}/next`)).data.questionId).toBe('assess-ef-direction-equilibrium-v1')
  },15000)

  it('serializes concurrent hint delivery, rejects skipped levels and preserves the released receipt',async()=>{
    let e=await start(beam)
    expect(e.question).toMatchObject({difficulty:2,availableHintLevels:[1,2]})
    expect(await releaseHint(e,2)).toMatchObject({status:409,code:'HINT_LEVEL_NOT_NEXT'})
    const path=`/episodes/${e.episodeId}/commands`
    const first=hintCommand(e,1)
    const [a,b]=await Promise.all([request(path,first),releaseHint(e,1)])
    expect(a.status).toBe(200)
    expect(b.status).toBe(200)
    expect(a.data).toEqual(b.data)
    expect(a.data.event.payload).toMatchObject({type:'help.released',level:1})
    expect(await db.learningAction.count({where:{episodeId:e.episodeId}})).toBe(1)
    expect(await request(path,{
      ...first,commandId:a.data.event.commandId,expectedSeq:1,level:2,
    })).toMatchObject({status:409,code:'COMMAND_CONFLICT'})
    expect(await request(path,{...hintCommand(e,1),contentVersion:'0'.repeat(64)}))
      .toMatchObject({status:409,code:'CONTENT_VERSION_CONFLICT'})
    expect(await releaseHint(e,2)).toMatchObject({status:409,code:'EPISODE_VERSION_CONFLICT'})
    e=(await request(`/episodes/${e.episodeId}`)).data
    const second=await releaseHint(e,2)
    expect(second.status).toBe(200)
    expect(second.data).toMatchObject({seq:2,help:{level:2},event:{payload:{level:2}}})
    expect(second.data.help.content).not.toEqual(a.data.help.content)
    expect((await releaseHint(e,1)).data).toEqual(a.data) // Previously released, stale sequence.
    e=(await request(`/episodes/${e.episodeId}`)).data
    expect(e.actions).toEqual([a.data,second.data])
    expect((await releaseHint(e,3)).status).toBe(404)
    expect(await db.tutorOperation.count({where:{episodeId:e.episodeId}})).toBe(0)
    expectNoPythonJob(e.episodeId)
  })

  it('reveals solution and explanation only after episode settlement without leaking on open episodes',async()=>{
    let e=await start(q)
    expect(e.solution).toBeUndefined()
    expect(e.question.correctIndex).toBeUndefined()

    e=await step(e,'attempt',1)
    expect(e.solution).toBeUndefined()
    expect(e.question.correctIndex).toBeUndefined()

    e=await step(e,'settle')
    expect(e.question.correctIndex).toBeUndefined()
    expect(e.solution).toMatchObject({
      correctIndex:0,
      correctLabel:'A',
      correctOption:'To the left',
      explanation:expect.stringMatching(/negative charge/i),
    })
    expect(e.solution.explanation).not.toMatch(/not a teacher or publisher review/i)

    // Past-paper question pulls its bank understandingExplanation upon settlement.
    let paper=await start('q-9702-11-2010-mj-01')
    expect(paper.solution).toBeUndefined()
    paper=await step(paper,'attempt',0)
    paper=await step(paper,'settle')
    expect(paper.solution).toMatchObject({
      correctIndex:expect.any(Number),
      correctLabel:expect.stringMatching(/^[A-D]$/),
      correctOption:expect.any(String),
      explanation:expect.stringContaining('V = W/Q'),
    })
  })

})
