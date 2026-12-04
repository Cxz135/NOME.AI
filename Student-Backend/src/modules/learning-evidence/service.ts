import { createHash, randomUUID } from 'node:crypto'
import { AppError } from '../../common/errors/app-error.js'
import { cloneSafeJson } from '../../common/json/safe-json.js'
import { exerciseSetSchema, type Question } from '../../contracts/student-contracts.js'
import type { StudentPrisma } from '../../db/client.js'
import { toInputJson } from '../../db/json.js'
import type { Prisma, LearningEpisode } from '../../generated/prisma/client.js'
import {
  choiceSnapshotSchema, commandResultSchema, episodeViewSchema, learningCommandSchema,
  learningFactSchema, teachingArtifactSchema, startPracticeSchema, openEpisodeSchema,
  type LearningFact, type CommandResult, type TeachingArtifact, type ChoiceSnapshot,
} from './contracts.js'

// Canonical JSON for bounded JSON inputs; never normalize human answer semantics here.
export function canonical(value: unknown): string {
  const safe = cloneSafeJson(value)
  const sort = (item: typeof safe): typeof safe => {
    if (Array.isArray(item)) return item.map(sort)
    if (item !== null && typeof item === 'object')
      return Object.fromEntries(Object.keys(item).sort().map(k => [k,sort(item[k]!)]))
    return item
  }
  return JSON.stringify(sort(safe))
}
export const digest = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex')
function reject(code: string, status=409, data?: { seq:number; status:string }): never {
  throw new AppError(code,status,code,data)
}
function uniqueError(e: unknown): boolean {
  return typeof e==='object' && e!==null && 'code' in e && e.code==='P2002'
}

export function choiceSnapshot(question: Question): ChoiceSnapshot {
  if (question.type !== 'choice') reject('QUESTION_TYPE_UNSUPPORTED', 422)
  return choiceSnapshotSchema.parse({
    id: question.id, type: question.type, content: question.content, options: question.options,
    correctIndex: question.correctIndex, hints: question.hints,
    ...(question.image === undefined ? {} : { image: question.image }),
    ...(question.imageDescription === undefined ? {} : { imageDescription: question.imageDescription }),
    ...(question.knowledgeNodeId === undefined ? {} : { knowledgeNodeId: question.knowledgeNodeId }),
    ...(question.questionFamilyId === undefined ? {} : { questionFamilyId: question.questionFamilyId }),
  })
}

export class LearningEvidenceService {
  constructor(private db:StudentPrisma, private studentId:string,
    private now:()=>Date=()=>new Date(), private createId:()=>string=randomUUID) {}

  async startPractice(raw:unknown) {
    const input=startPracticeSchema.parse(raw), requestHash=digest(input)
    const key={studentId_commandId:{studentId:this.studentId,commandId:input.commandId}}
    const replay=async () => {
      const row=await this.db.learningPractice.findUnique({where:key})
      if (!row) return null
      if (row.requestHash!==requestHash) reject('COMMAND_CONFLICT')
      return {practiceId:row.id}
    }
    const existing=await replay(); if(existing) return existing
    const source=await this.db.exerciseSet.findUnique({where:{studentId_id:{studentId:this.studentId,id:input.exerciseSetId}}})
    if (!source) reject('NOT_FOUND',404)
    try {
      const row=await this.db.learningPractice.create({data:{id:this.createId(),studentId:this.studentId,
        commandId:input.commandId,requestHash,exerciseSetId:source.id,createdAt:this.now()}})
      return {practiceId:row.id}
    } catch(e) {
      if(uniqueError(e)) {const saved=await replay(); if(saved) return saved}
      throw e
    }
  }

  async openEpisode(practiceId:string,raw:unknown, prepare: (snapshot: ChoiceSnapshot) => ChoiceSnapshot = q => q) {
    const {questionId}=openEpisodeSchema.parse(raw)
    const key={studentId_practiceId_questionId:{studentId:this.studentId,practiceId,questionId}}
    const prior=await this.db.learningEpisode.findUnique({where:key})
    if(prior) return this.view(prior)
    const practice=await this.db.learningPractice.findUnique({where:{studentId_id:{studentId:this.studentId,id:practiceId}}})
    if(!practice) reject('NOT_FOUND',404)
    if (practice.manifest !== null) reject('PRACTICE_MEMBERS_FROZEN')
    const source=await this.db.exerciseSet.findUnique({where:{studentId_id:{studentId:this.studentId,id:practice.exerciseSetId}}})
    if(!source) reject('NOT_FOUND',404)
    const set=exerciseSetSchema.parse(source.payload)
    const q=set.questions.find(q=>q.id===questionId)
    if(!q) reject('NOT_FOUND',404)
    const snapshot = prepare(choiceSnapshot(q))
    try {
      return this.view(await this.db.learningEpisode.create({data:{id:this.createId(),studentId:this.studentId,
        practiceId,questionId,contentVersion:digest(snapshot),snapshot:toInputJson(snapshot),createdAt:this.now()}}))
    } catch(e) {
      if(uniqueError(e)) {const saved=await this.db.learningEpisode.findUnique({where:key}); if(saved) return this.view(saved)}
      throw e
    }
  }

  view(row:LearningEpisode) {
    const q=choiceSnapshotSchema.parse(row.snapshot)
    return episodeViewSchema.parse({episodeId:row.id,practiceId:row.practiceId,questionId:row.questionId,
      contentVersion:row.contentVersion,seq:row.seq,status:row.status,
      question:{content:q.content,options:q.options,availableHintLevels:q.hints.map(h=>h.level),
        ...(q.difficulty===undefined?{}:{difficulty:q.difficulty}),
        ...(q.image===undefined?{}:{image:q.image}),
        ...(q.imageDescription===undefined?{}:{imageDescription:q.imageDescription})}})
  }

  async getEpisode(id:string) {
    const row=await this.db.learningEpisode.findUnique({where:{studentId_id:{studentId:this.studentId,id}}})
    if(!row) reject('NOT_FOUND',404)
    return this.view(row)
  }

  async execute(episodeId:string,raw:unknown):Promise<CommandResult> {
    return this.apply(episodeId,learningCommandSchema.parse(raw))
  }

  // Trusted application caller only: never registered as a browser command.
  async publishArtifact(episodeId:string, expectedSeq:number, contentVersion:string, artifact:TeachingArtifact) {
    const checked=teachingArtifactSchema.parse(artifact)
    return this.apply(episodeId,{type:'tutor_help',commandId:'publish:'+checked.artifactId,
      expectedSeq,contentVersion,artifact:checked})
  }

  private async apply(episodeId:string,input:ReturnType<typeof learningCommandSchema.parse> |
      {type:'tutor_help';commandId:string;expectedSeq:number;contentVersion:string;artifact:TeachingArtifact}):Promise<CommandResult> {
    const requestHash=digest(input)
    return this.db.$transaction(async tx=> {
      // A row lock orders duplicate commands before the optimistic version check.
      // All business writes, canonical response and outbox entry commit together.
      const rows=await tx.$queryRaw<LearningEpisode[]>`
        SELECT * FROM "LearningEpisode" WHERE "id"=${episodeId} AND "studentId"=${this.studentId} FOR UPDATE`
      const row=rows[0]; if(!row) reject('NOT_FOUND',404)
      const prior=await tx.learningAction.findUnique({where:{episodeId_commandId:{episodeId,commandId:input.commandId}}})
      if(prior) {
        if(prior.requestHash!==requestHash) reject('COMMAND_CONFLICT')
        return commandResultSchema.parse(prior.response)
      }
      if(input.contentVersion!==row.contentVersion) reject('CONTENT_VERSION_CONFLICT')
      const q=choiceSnapshotSchema.parse(row.snapshot)
      if(digest(q)!==row.contentVersion) reject('SNAPSHOT_CORRUPT',500)
      const history=await tx.learningAction.findMany({where:{episodeId},orderBy:{seq:'asc'}})
      const facts=history.map(h=>learningFactSchema.parse(h.fact))
      if(facts.length!==row.seq || facts.some((f,i)=>f.seq!==i+1 || f.episodeId!==episodeId
          || f.studentId!==this.studentId || f.contentVersion!==row.contentVersion)) reject('FACT_STREAM_CORRUPT',500)
      const attempts=facts.filter(f=>f.payload.type==='attempt.recorded')
      const helps=facts.filter(f=>f.payload.type==='help.released' || f.payload.type==='tutor_help.released')
      const fixedHints = helps.filter(f => f.payload.type === 'help.released')
      if (input.type === 'help' && q.difficulty !== undefined) {
        // A previously revealed hint is a read, including after the episode settles.
        const priorHint = fixedHints.find(f => f.payload.type === 'help.released' && f.payload.level === input.level)
        if (priorHint) return commandResultSchema.parse(history[priorHint.seq - 1]!.response)
      }
      if(input.expectedSeq!==row.seq) reject('EPISODE_VERSION_CONFLICT',409,{seq:row.seq,status:row.status})
      if(row.status!=='open') reject('EPISODE_SETTLED')
      let payload:LearningFact['payload']
      let help:CommandResult['help']
      if(input.type==='attempt') {
        if(input.selectedIndex>=q.options.length) reject('INVALID_OPTION',400)
        payload={type:'attempt.recorded',selectedIndex:input.selectedIndex,
          verdict:input.selectedIndex===q.correctIndex?'correct':'incorrect',ordinal:attempts.length+1,
          assistance:helps.length?'help_available':'none_recorded',priorHelpSeqs:helps.map(h=>h.seq)}
      } else if(input.type==='tutor_help') {
        const a=input.artifact
        payload={type:'tutor_help.released',artifactId:a.artifactId,contentHash:digest(a),
          kind:a.kind,sessionId:a.sessionId,turnId:a.turnId,eventSeq:a.eventSeq,
          delivery:'release_committed_receipt_unknown'}
      } else if(input.type==='help') {
        help=q.hints.find(h=>h.level===input.level)
        if(!help) reject('HELP_NOT_AVAILABLE',404)
        if (q.difficulty !== undefined && input.level !== fixedHints.length + 1)
          reject('HINT_LEVEL_NOT_NEXT')
        payload={type:'help.released',level:help.level,contentHash:digest(help),delivery:'release_committed_receipt_unknown'}
      } else {
        const latest=attempts.at(-1)?.payload
        if(!latest || latest.type!=='attempt.recorded') reject('ATTEMPT_REQUIRED',400)
        payload={type:'episode.settled',throughSeq:row.seq,attemptCount:attempts.length,helpCount:helps.length,
          latestVerdict:latest.verdict,latestAssistance:latest.assistance}
      }
      const next=row.seq+1, occurredAt=this.now()
      const event=learningFactSchema.parse({schemaVersion:input.type==='tutor_help'?3:2,eventId:`episode:${episodeId}:${next}`,
        eventType:'learning.episode_fact',source:'student_backend',studentId:this.studentId,
        practiceId:row.practiceId,episodeId,questionId:row.questionId,contentVersion:row.contentVersion,
        ...(q.questionFamilyId===undefined?{}:{questionFamilyId:q.questionFamilyId}),
        ...(q.knowledgeNodeId===undefined?{}:{knowledgeNodeId:q.knowledgeNodeId}),
        commandId:input.commandId,seq:next,occurredAt:occurredAt.toISOString(),coverage:'episode_commands_only',payload})
      const status=input.type==='settle'?'settled':'open'
      const result=commandResultSchema.parse({episodeId,seq:next,status,event,...(help?{help}:{}),...(input.type==='tutor_help'?{artifact:input.artifact}:{})})
      await tx.learningAction.create({data:{episodeId,seq:next,studentId:this.studentId,commandId:input.commandId,
        requestHash,fact:toInputJson(event),response:toInputJson(result)}})
      await tx.learningEpisode.update({where:{id:episodeId},data:{seq:next,status}})
      await this.enqueue(tx,event,occurredAt)
      return result
    })
  }

  private async enqueue(tx:Prisma.TransactionClient,event:LearningFact,now:Date) {
    await tx.outboxEvent.create({data:{id:event.eventId,studentId:this.studentId,aggregateType:'learning_episode',
      aggregateId:event.episodeId,eventType:event.eventType,schemaVersion:event.schemaVersion,payload:toInputJson({event}),status:'pending',availableAt:now}})
  }
}
