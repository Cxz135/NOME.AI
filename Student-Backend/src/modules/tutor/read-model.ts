import type { StudentPrisma } from '../../db/client.js'
import { Prisma } from '../../generated/prisma/client.js'
import { AppError } from '../../common/errors/app-error.js'
import { exerciseSetSchema, settingsSchema, defaultSettings, noteFolderSchema, materialUploadJobSchema } from '../../contracts/student-contracts.js'
import { NoteService } from '../notes/note.service.js'
import { choiceSnapshotSchema, learningFactSchema } from '../learning-evidence/contracts.js'
import { choiceSnapshot } from '../learning-evidence/service.js'
import { admit, heldOutQuestions, releasedSnapshot } from './admission.js'
import { practiceManifestSchema } from './practice-contracts.js'
import { TutorApplication } from './service.js'
import { z } from 'zod'

const memoryResponse=z.strictObject({synchronized:z.boolean(),states:z.array(z.object({
  student_id:z.string(),node_id:z.string(),view_version:z.string(),next_action:z.string(),
  observations:z.array(z.object({episode_id:z.string(),status:z.string(),original_status:z.string()}).passthrough()),
  hypotheses:z.array(z.unknown()),
}).passthrough())})

export class LearningReadModel {
  constructor(private db:StudentPrisma,private studentId:string,private tutor:TutorApplication){}

  async records(){
    return this.db.$transaction(async tx=>{
      const episodes=await tx.learningEpisode.findMany({
        where:{studentId:this.studentId,OR:[{seq:{gt:0}},{practice:{manifest:{equals:Prisma.DbNull}}}]},
        orderBy:{createdAt:'desc'},
      })
      const actions=await tx.learningAction.findMany({where:{studentId:this.studentId},orderBy:{seq:'asc'}})
      return episodes.map(e=>{
        const question=choiceSnapshotSchema.parse(e.snapshot)
        const facts=actions.filter(a=>a.episodeId===e.id).map(a=>learningFactSchema.parse(a.fact))
        if(facts.length!==e.seq || facts.some((f,i)=>f.seq!==i+1 || f.studentId!==this.studentId ||
          f.episodeId!==e.id || f.contentVersion!==e.contentVersion))throw new AppError('Fact stream invalid',500,'FACT_STREAM_CORRUPT')
        const attempts=facts.filter(f=>f.payload.type==='attempt.recorded')
        let eligible=true
        try{admit(question)}catch{eligible=false}
        return {source:'episode' as const,id:e.id,questionId:e.questionId,contentVersion:e.contentVersion,
          seq:e.seq,status:e.status,title:question.content,createdAt:e.createdAt.toISOString(),eligible,
          nodeId:question.knowledgeNodeId ?? null,attemptCount:attempts.length,
          incorrectCount:attempts.filter(f=>f.payload.type==='attempt.recorded' && f.payload.verdict==='incorrect').length,
          helpCount:facts.filter(f=>['help.released','tutor_help.released'].includes(f.payload.type)).length,
          throughEventId:e.status==='settled'?facts.at(-1)?.eventId:null}
      })
    },{isolationLevel:'RepeatableRead'})
  }

  async overview(){
    const records=await this.records()
    const scoped=records.filter(r=>r.eligible),closed=scoped.filter(r=>r.status==='settled')
    const nodeIds=[...new Set(scoped.map(r=>r.nodeId).filter((n):n is string=>Boolean(n)))]
    // Cold start has unknown state, not legacy mastery zero (or a seeded percentage).
    const nodes=nodeIds.length?nodeIds:['determine-electric-force-direction']
    let learning:{status:'ready'|'syncing'|'unavailable';states:z.infer<typeof memoryResponse>['states']}={status:'unavailable',states:[]}
    try{
      const result=memoryResponse.parse(await this.tutor.agent('/overview',{studentId:this.studentId,nodeIds:nodes,
        throughEventIds:closed.map(r=>r.throughEventId)}))
      if(result.states.some(s=>s.student_id!==this.studentId || !nodes.includes(s.node_id)) ||
        (result.synchronized && new Set(result.states.map(s=>s.node_id)).size!==nodes.length))throw new Error('Foreign or incomplete state')
      learning={status:result.synchronized?'ready':'syncing',states:result.synchronized?result.states:[]}
    }catch{/* Explicit unavailable result; never consult the legacy profile. */}
    const seen=new Set(records.map(r=>r.questionId))
    const [catalogResult, legacySessions, legacyErrors, legacyTasks, openPracticeRows] = await Promise.all([
      this.tutor.catalog(),
      this.db.session.count({ where: { studentId: this.studentId } }),
      this.db.errorItem.count({ where: { studentId: this.studentId } }),
      this.db.task.count({ where: { studentId: this.studentId } }),
      this.db.learningPractice.findMany({
        where: { studentId: this.studentId, manifest: { not: Prisma.DbNull }, submission: { equals: Prisma.DbNull } },
        orderBy: { createdAt: 'desc' },
        take: 3,
        select: { id: true, manifest: true },
      }),
    ])
    const catalog = catalogResult.questions
    const hasLegacyHistory = legacySessions + legacyErrors + legacyTasks > 0
    const openPractices = openPracticeRows.flatMap(row => {
      const parsed = practiceManifestSchema.safeParse(row.manifest)
      if (!parsed.success) return []
      return [{ practiceId: row.id, title: parsed.data.title, questionCount: parsed.data.questions.length }]
    })
    return {mode:'kernel',records,learning,catalog,
      next:learning.status==='ready'?catalog.filter(q=>!seen.has(q.id)):[],
      openPractices,
      hasLegacyHistory,
      legacy:'history_only'}
  }

  async library(){
    const rows=await this.db.exerciseSet.findMany({where:{studentId:this.studentId},orderBy:{id:'asc'}})
    return rows.map(row=>{
      const set=exerciseSetSchema.parse(row.payload)
      return {id:row.id,title:set.title,taskId:set.taskId??null,questions:set.questions.filter(q=>!heldOutQuestions.has(q.id)).map(q=>{
        let difficulty: 1 | 2 | 3 | undefined
        let hasHints = false
        if(q.type==='choice')try{
          const snap = releasedSnapshot(choiceSnapshot(q), row.id, q.difficulty)
          difficulty = snap.difficulty
          hasHints = snap.hints.length > 0
        }catch{/* Catalogue remains readable; a changed snapshot loses eligibility. */}
        return {id:q.id,type:q.type,content:q.content,options:q.type==='choice'?q.options:[],
          topic:q.topic,chapter:q.chapter??null,knowledgeNodeId:q.knowledgeNodeId??null,
          image:q.image??null,imageDescription:q.imageDescription??null,
          eligible:difficulty!==undefined,hasHints,
          ...(difficulty===undefined?{}:{difficulty})}
      })}
    })
  }

  async history(){
    const [sessions,errors,tasks]=await this.db.$transaction([
      this.db.session.findMany({where:{studentId:this.studentId},orderBy:{submittedAt:'desc'},select:{id:true,submittedAt:true}}),
      this.db.errorItem.findMany({where:{studentId:this.studentId},select:{id:true,questionId:true,status:true}}),
      this.db.task.findMany({where:{studentId:this.studentId},select:{id:true,payload:true}}),
    ])
    return {source:'legacy',readOnly:true,sessions,errors,tasks}
  }

  async historicalSession(id:string){
    const row=await this.db.session.findUnique({where:{studentId_id:{studentId:this.studentId,id}}})
    if(!row)throw new AppError('Historical session not found',404,'NOT_FOUND')
    return {source:'legacy',readOnly:true,id:row.id,record:row.payload}
  }

  async settings(){
    const row=await this.db.student.findUnique({where:{id:this.studentId},select:{settings:true}})
    if(!row)throw new AppError('Student not found',404,'NOT_FOUND')
    return {settings:row.settings?settingsSchema.parse(row.settings.payload):defaultSettings}
  }

  async notesWorkspace(){
    const [notes,folders,jobs,preferences,student]=await Promise.all([
      new NoteService(this.db,this.studentId).list(),
      this.db.noteFolder.findMany({where:{studentId:this.studentId},orderBy:{id:'asc'}}),
      this.db.materialUploadJob.findMany({where:{studentId:this.studentId},orderBy:{id:'asc'}}),
      this.settings(),this.db.student.findUniqueOrThrow({where:{id:this.studentId},select:{id:true,name:true}}),
    ])
    return {student,notes,noteFolders:folders.map(f=>noteFolderSchema.parse(f.payload)),
      uploadJobs:jobs.map(j=>materialUploadJobSchema.parse(j.payload)),settings:preferences.settings}
  }
}
