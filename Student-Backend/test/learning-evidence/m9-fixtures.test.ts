// Produce golden envelopes through the ACTUAL importer, transaction service and SQL schema.
import { readFileSync, writeFileSync } from 'node:fs'
import { afterAll, expect, it } from 'vitest'
import { normalizeSet } from '../../prisma/import-questions.js'
import { toInputJson } from '../../src/db/json.js'
import { LearningEvidenceService } from '../../src/modules/learning-evidence/service.js'
import { createLearningTestPrisma } from '../helpers/learning-postgres.js'

const db=createLearningTestPrisma()
afterAll(()=>db.$disconnect())

it('exports real M8 transactions for M9: assisted negative charge and three duplicate exam items',async()=>{
  const destination=process.env.NOME_TEST_M9_FIXTURES
  if(!destination) throw new Error('Use test-learning.mjs for isolated M9 fixtures')
  const actor='m9-golden'
  await db.student.create({data:{id:actor,name:actor,joinedDays:0,gradeInfo:'AS Physics',greeting:{},moduleStats:{},learningSummary:{}}})
  const fixtures:Record<string,unknown>={}
  const inputs=[
    ['negative','question-bank-electric-fields-foundation.v1.json','drill-ef-direction-02'],
    ['duplicate1','question-bank-9702-11-2010-mj.v2.json','q-9702-11-2010-mj-29'],
    ['duplicate2','question-bank-9702-12-2010-mj.v2.json','q-9702-12-2010-mj-27'],
    ['duplicate3','question-bank-9702-13-2010-mj.v2.json','q-9702-13-2010-mj-26'],
    ['fresh','question-bank-9702-11-2012-mj.v2.json','q-9702-11-2012-mj-31'],
  ] as const
  for(const [i,[name,file,questionId]] of inputs.entries()) {
    const raw=JSON.parse(readFileSync(new URL(`../../prisma/${file}`,import.meta.url),'utf8'))
    const source=raw.exerciseSets.find((s:{questions:{id:string}[]})=>s.questions.some(q=>q.id===questionId))
    const set=normalizeSet(source,'AS Physics')
    await db.exerciseSet.create({data:{id:set.id!,studentId:actor,kind:'bank',payload:toInputJson(set)}})
    let tick=Date.parse('2026-11-01T00:00:00Z')+i*86_400_000
    const svc=new LearningEvidenceService(db,actor,()=>new Date(tick+=1000))
    const practice=await svc.startPractice({commandId:crypto.randomUUID(),exerciseSetId:set.id})
    const e=await svc.openEpisode(practice.practiceId,{questionId})
    const question=set.questions.find(q=>q.id===questionId)!
    if(question.type!=='choice') throw new Error('Expected real choice fixture')
    const events=[]
    const actions=name==='negative'
      ? [{type:'attempt',selectedIndex:1},{type:'help',level:1},{type:'attempt',selectedIndex:question.correctIndex},{type:'settle'}]
      : [{type:'attempt',selectedIndex:question.correctIndex},{type:'settle'}]
    for(const [seq,action] of actions.entries()) {
      const result=await svc.execute(e.episodeId,{...action,commandId:crypto.randomUUID(),expectedSeq:seq,contentVersion:e.contentVersion})
      events.push(result.event)
    }
    fixtures[name]={question,events}
  }
  const families=Object.entries(fixtures).filter(([name])=>name.startsWith('duplicate'))
    .map(([,v])=>(v as {events:{questionFamilyId:string}[]}).events[0]!.questionFamilyId)
  expect(new Set(families)).toEqual(new Set(['qf-exact-v1-540d8e8b2aa568c5']))
  writeFileSync(destination,JSON.stringify(fixtures))
})
