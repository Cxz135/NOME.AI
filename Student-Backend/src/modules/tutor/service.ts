import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { StudentPrisma } from '../../db/client.js'
import { Prisma, type TutorOperation, type LearningEpisode } from '../../generated/prisma/client.js'
import { toInputJson } from '../../db/json.js'
import { AppError } from '../../common/errors/app-error.js'
import { readBoundedJson } from '../../integrations/student-agent/http-student-agent.client.js'
import { exerciseSetSchema } from '../../contracts/student-contracts.js'
import { LearningEvidenceService,digest } from '../learning-evidence/service.js'
import { choiceSnapshotSchema,commandResultSchema,learningFactSchema } from '../learning-evidence/contracts.js'
import {
  admission, admit, availableMasteryQuestions, availableQuestions, curatedExerciseSetId, curatedRationale,
  findQuestionForStart, fixedHintRelease, masteryItems, releasedSnapshot,
} from './admission.js'
import { startSchema,operationSchema,backendResultSchema,disputeSchema } from './contracts.js'
import { practiceManifestSchema } from './practice-contracts.js'
import { chapterMapSchema, learningPathSchema, nextQuestionPlanSchema } from './learning-path-contracts.js'
import { readStudentTone, type TonePreset } from './tone.js'

const fail=(code:string,status=409):never=>{throw new AppError(code,status,code)}
type AgentRequest={operationId:string;studentId:string;episodeId:string;contentVersion:string;expectedSeq:number;turnId:string;
  entry:'hint'|'qa'|'interpret';question:ReturnType<typeof choiceSnapshotSchema.parse>;
  facts:ReturnType<typeof learningFactSchema.parse>[];message:string;reply?:ReturnType<typeof operationSchema.parse>['reply'];
  tone?:TonePreset}
export class TutorApplication {
  readonly learning:LearningEvidenceService
  constructor(private db:StudentPrisma,private studentId:string,private origin:string,private token:string,
    private notify:()=>void=()=>{}) {this.learning=new LearningEvidenceService(db,studentId)}

  async agent(path:string,body?:unknown) {
    const timeout=AbortSignal.timeout(10000)
    let response:Response
    try {response=await fetch(new URL('/api/internal/tutor'+path,this.origin),{
      method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+this.token,'Content-Type':'application/json'},
      ...(body===undefined?{}:{body:JSON.stringify(body)}),signal:timeout,redirect:'error'})}
    catch {return fail('TUTOR_SERVICE_UNAVAILABLE',503)}
    if(!response.ok) {await response.body?.cancel();return fail('TUTOR_SERVICE_'+response.status,response.status===404?404:409)}
    return readBoundedJson(response,{caller:undefined,timeout})
  }

  async catalog(requested?: string) {
    const available = await availableQuestions(this.db, this.studentId, requested)
    return { version: fixedHintRelease.version, questions: available.map(q => ({
      id: q.questionId,
      difficulty: q.difficulty,
      title: q.core.content,
      setId: q.exerciseSetId,
      setTitle: q.setTitle,
      topic: q.topic,
      ...(q.knowledgeNodeId ? { knowledgeNodeId: q.knowledgeNodeId } : {}),
      hasImage: Boolean(q.image),
      hasHints: q.hasHints,
    })) }
  }

  async learningPathInputs() {
    const [masteryQuestions, openQuestions, episodes] = await Promise.all([
      availableMasteryQuestions(this.db, this.studentId),
      availableQuestions(this.db, this.studentId),
      this.db.learningEpisode.findMany({
        where: { studentId: this.studentId, seq: { gt: 0 } },
        select: { id: true, seq: true, status: true, questionId: true, contentVersion: true, snapshot: true },
      }),
    ])
    const activeQuestions = new Set(episodes.filter(e => e.status !== 'settled').map(e => e.questionId))
    const registered = new Map(masteryItems.map(item => [item.questionId, item]))
    const settledByNode: Record<string, string[]> = {}
    for (const episode of episodes) {
      if (episode.status !== 'settled') continue
      const item = registered.get(episode.questionId)
      let nodeId: string | undefined
      if (item) {
        if (item.contentVersion !== episode.contentVersion) continue
        nodeId = item.nodeId
      } else {
        const parsed = choiceSnapshotSchema.safeParse(episode.snapshot)
        nodeId = parsed.success ? parsed.data.knowledgeNodeId : undefined
      }
      if (!nodeId) continue
      const refs = settledByNode[nodeId] ??= []
      refs.push(`episode:${episode.id}:${episode.seq}`)
    }
    for (const refs of Object.values(settledByNode)) refs.sort()
    const availableIdSet = new Set<string>()
    for (const q of masteryQuestions) {
      if (!activeQuestions.has(q.questionId)) availableIdSet.add(q.questionId)
    }
    const availableByNode: Record<string, string[]> = {}
    for (const q of openQuestions) {
      if (activeQuestions.has(q.questionId)) continue
      availableIdSet.add(q.questionId)
      if (q.knowledgeNodeId) {
        const list = availableByNode[q.knowledgeNodeId] ??= []
        if (!list.includes(q.questionId)) list.push(q.questionId)
      }
    }
    return {
      settled_by_node: settledByNode,
      available_question_ids: [...availableIdSet],
      available_by_node: availableByNode,
    }
  }

  async learningPath(nodeId: string) {
    const inputs = await this.learningPathInputs()
    return learningPathSchema.parse(await this.agent('/learning-path', {
      ...inputs, studentId: this.studentId, nodeId,
    }))
  }

  async chapterMap(filter?: { topicId?: string | undefined; bigIdeaId?: string | undefined }) {
    const inputs = await this.learningPathInputs()
    return chapterMapSchema.parse(await this.agent('/chapter-map', {
      ...inputs,
      studentId: this.studentId,
      ...(filter?.topicId ? { topicId: filter.topicId } : {}),
      ...(filter?.bigIdeaId ? { bigIdeaId: filter.bigIdeaId } : {}),
    }))
  }

  async graphSearch(query: string, limit = 6) {
    return this.agent('/graph-search', {
      studentId: this.studentId,
      query,
      limit,
    })
  }

  async pedagogicalContext(nodeId: string, intent: 'auto' | 'explain' | 'compare' | 'solve' | 'diagnose' = 'auto') {
    return this.agent('/pedagogical-context', {
      studentId: this.studentId,
      nodeId,
      intent,
    })
  }

  async start(raw:unknown) {
    const input = startSchema.parse(raw)
    const item = await findQuestionForStart(this.db, this.studentId, input.questionId)
    const p = await this.learning.startPractice({ commandId: input.commandId, exerciseSetId: item.exerciseSetId })
    const e = await this.learning.openEpisode(p.practiceId, { questionId: input.questionId },
      source => releasedSnapshot(source, item.exerciseSetId, item.rawDifficulty))
    return this.view(e.episodeId)
  }

  async episode(id:string, db: Prisma.TransactionClient = this.db) {
    const e=await db.learningEpisode.findUnique({where:{studentId_id:{studentId:this.studentId,id}}})
    if(!e)return fail('NOT_FOUND',404)
    const q=choiceSnapshotSchema.parse(e.snapshot);admit(q)
    if(digest(q)!==e.contentVersion)return fail('SNAPSHOT_CORRUPT',500)
    return {e,q}
  }

  private async resolveExplanation(
    tx: Prisma.TransactionClient,
    questionId: string,
    preferredSetId: string,
  ): Promise<{ explanation?: string; keyPoint?: string }> {
    const candidateIds = [preferredSetId]
    const curatedSetId = curatedExerciseSetId(questionId)
    if (curatedSetId && curatedSetId !== preferredSetId) candidateIds.push(curatedSetId)
    let explanation: string | undefined
    let keyPoint: string | undefined
    for (const setId of candidateIds) {
      const row = await tx.exerciseSet.findUnique({
        where: { studentId_id: { studentId: this.studentId, id: setId } },
        select: { payload: true },
      })
      if (!row) continue
      const parsed = exerciseSetSchema.safeParse(row.payload)
      if (!parsed.success) continue
      const found = parsed.data.questions.find(item => item.id === questionId)
      if (!found) continue
      if (found.understandingExplanation?.trim()) explanation = found.understandingExplanation.trim()
      if (found.scoringExplanation?.trim()) keyPoint = found.scoringExplanation.trim()
      if (explanation) break
    }
    if (!explanation) explanation = curatedRationale(questionId)
    return {
      ...(explanation ? { explanation } : {}),
      ...(keyPoint ? { keyPoint } : {}),
    }
  }

  async view(id:string) {
    return this.db.$transaction(async tx => {
      const {e, q}=await this.episode(id, tx)
      const actions=await tx.learningAction.findMany({where:{studentId:this.studentId,episodeId:id},orderBy:{seq:'asc'}})
      const operations=await tx.tutorOperation.findMany({where:{studentId:this.studentId,episodeId:id},orderBy:{createdAt:'asc'}})
      const practice = await tx.learningPractice.findUniqueOrThrow({
        where: { studentId_id: { studentId: this.studentId, id: e.practiceId } },
        select: { manifest: true, exerciseSetId: true },
      })
      const manifest = practice.manifest === null ? null : practiceManifestSchema.parse(practice.manifest)
      const solution = e.status === 'settled'
        ? {
            correctIndex: q.correctIndex,
            correctLabel: String.fromCharCode(65 + q.correctIndex),
            correctOption: q.options[q.correctIndex] ?? '',
            ...(await this.resolveExplanation(tx, e.questionId, practice.exerciseSetId)),
          }
        : undefined
      return {...this.learning.view(e),actions:actions.map(a=>commandResultSchema.parse(a.response)),
        operations:operations.map(o=>this.publicOperation(o)),readOnly:e.status==='settled',
        ...(manifest && { practiceSetId: manifest.setId }),
        ...(solution && { solution })}
    }, { isolationLevel: 'RepeatableRead' })
  }

  publicOperation(o:TutorOperation){return {id:o.id,status:o.status,result:o.result,entry:(o.request as unknown as AgentRequest).entry}}

  async create(id:string,raw:unknown) {
    const input=operationSchema.parse(raw),requestHash=digest({episodeId:id,input})
    const created=await this.db.$transaction(async tx=>{
      const rows=await tx.$queryRaw<LearningEpisode[]>`SELECT * FROM "LearningEpisode" WHERE "id"=${id} AND "studentId"=${this.studentId} FOR UPDATE`
      const e=rows[0];if(!e)return fail('NOT_FOUND',404)
      const old=await tx.tutorOperation.findUnique({where:{studentId_commandId:{studentId:this.studentId,commandId:input.commandId}}})
      if(old){if(old.requestHash!==requestHash)return fail('COMMAND_CONFLICT');return {op:old,fresh:false}}
      const q=choiceSnapshotSchema.parse(e.snapshot);admit(q)
      if (!input.parentOperationId && input.entry !== 'qa') return fail('TUTOR_ENTRY_RETIRED', 410)
      if (!input.parentOperationId && q.difficulty === undefined) return fail('NEW_QUESTION_VERSION_REQUIRED', 409)
      const cancel=input.reply?.action==='cancel'
      if(input.contentVersion!==e.contentVersion || (!cancel && input.expectedSeq!==e.seq))return fail('EPISODE_VERSION_CONFLICT')
      if(!cancel && ((input.entry==='interpret')!==(e.status==='settled')))return fail('EPISODE_STATE_CONFLICT')
      const active=await tx.tutorOperation.findMany({where:{studentId:this.studentId,episodeId:id,status:{in:['running','waiting','unknown']}}})
      const opId=randomUUID();let turnId:string=opId
      if(input.parentOperationId){
        const parent=active.find(o=>o.id===input.parentOperationId)
        if(!parent || parent.status!=='waiting')return fail('WAIT_NOT_ACTIVE')
        const saved=parent.result as {interrupt?:{interrupt_id:string;version:number};seq?:number}
        const previous=parent.request as unknown as AgentRequest
        if(saved.interrupt?.interrupt_id!==input.reply!.interrupt_id || saved.interrupt?.version!==input.reply!.version
          || (!cancel && saved.seq!==e.seq) || previous.entry!==input.entry)return fail('STALE_REPLY')
        turnId=previous.turnId
        await tx.tutorOperation.update({where:{id:parent.id},data:{status:'continued'}})
      } else if(active.length)return fail('TUTOR_OPERATION_ACTIVE')
      const actions=await tx.learningAction.findMany({where:{episodeId:id},orderBy:{seq:'asc'}})
      const facts=actions.map(a=>learningFactSchema.parse(a.fact))
      if(input.entry==='interpret'){
        const pending=await tx.outboxEvent.count({where:{id:{in:facts.map(f=>f.eventId)},status:{not:'delivered'}}})
        if(pending)return fail('LEARNING_STATE_PENDING')
      }
      const tone=await readStudentTone(tx,this.studentId)
      const request:AgentRequest={operationId:opId,studentId:this.studentId,episodeId:id,contentVersion:e.contentVersion,
        expectedSeq:e.seq,turnId,entry:input.entry,question:q,facts,message:input.message,tone,
        ...(input.reply?{reply:input.reply}:{})}
      const op=await tx.tutorOperation.create({data:{id:opId,studentId:this.studentId,episodeId:id,commandId:input.commandId,
        requestHash,request:toInputJson(request),status:'running'}})
      return {op,fresh:true}
    })
    if(created.fresh){
      try {await this.agent('/operations',created.op.request)}
      catch {await this.db.tutorOperation.update({where:{id:created.op.id},data:{status:'unknown'}})}
    }
    return this.publicOperation(await this.operation(created.op.id))
  }

  async operation(id:string){
    const op=await this.db.tutorOperation.findFirst({where:{id,studentId:this.studentId}})
    if(!op)return fail('NOT_FOUND',404)
    return op
  }

  async reconcile(id:string){
    const op=await this.operation(id)
    if(!['running','unknown'].includes(op.status))return this.publicOperation(op)
    const savedRequest=op.request as {entry?:string;input?:unknown}
    if(savedRequest.entry==='dispute'){await this.dispute(op.episodeId,savedRequest.input);return this.publicOperation(await this.operation(id))}
    let result:ReturnType<typeof backendResultSchema.parse>
    try {result=backendResultSchema.parse(await this.agent(`/operations/${encodeURIComponent(id)}?studentId=${encodeURIComponent(this.studentId)}`))}
    catch(error){
      if(error instanceof AppError && error.status===404){
        return this.publicOperation(await this.db.tutorOperation.update({where:{id},data:{status:'interrupted',result:{code:'not_started'}}}))
      }
      throw error
    }
    if(['accepted','running'].includes(result.status))
      return {...this.publicOperation(op),...(result.progress?{progress:result.progress}:{})}
    let seq:number|undefined
    const req=op.request as unknown as AgentRequest
    if(result.artifact){
      const a=result.artifact
      const identity = { studentId: this.studentId, episodeId: op.episodeId }
      const fixed = req.question.difficulty !== undefined
      const sid = fixed
        ? 'question-qa-'+digest({ ...identity, turnId: req.turnId }).slice(0, 32)
        : 'tutor-'+digest(identity).slice(0, 32)
      const releaseHash = fixed ? req.contentVersion : admission.release.manifest_hash
      if(a.sessionId!==sid || a.turnId!==req.turnId || a.releaseHash!==releaseHash
        || (fixed && (a.sourceIds.length !== 0 || (result.status === 'completed' && a.kind !== 'answer')))
        || a.artifactId!==digest({session:sid,turn:req.turnId,seq:a.eventSeq}))return fail('ARTIFACT_BINDING_INVALID')
      try {
        const published=await this.learning.publishArtifact(op.episodeId,req.expectedSeq,req.contentVersion,a)
        seq=published.seq;this.notify()
      } catch(error){
        if(error instanceof AppError && ['EPISODE_VERSION_CONFLICT','EPISODE_SETTLED'].includes(error.code)){
          return this.publicOperation(await this.db.tutorOperation.update({where:{id},data:{status:'stale',result:{code:'EPISODE_CHANGED'}}}))
        }
        throw error
      }
    }
    return this.publicOperation(await this.db.tutorOperation.update({where:{id},data:{status:result.status,
      result:toInputJson({...result,...(seq===undefined?{}:{seq})})}}))
  }

  async cancel(id:string){
    const op=await this.operation(id)
    if((op.request as {entry?:string}).entry==='dispute')return this.reconcile(id)
    if(['running','unknown'].includes(op.status)){
      await this.agent(`/operations/${encodeURIComponent(id)}/cancel?studentId=${encodeURIComponent(this.studentId)}`,{})
      return this.reconcile(id)
    }
    if(op.status==='waiting'){
      const req=op.request as unknown as AgentRequest,result=op.result as {interrupt:{interrupt_id:string;version:number}}
      const {e}=await this.episode(op.episodeId)
      return this.create(op.episodeId,{commandId:'cancel:'+id,expectedSeq:e.seq,contentVersion:e.contentVersion,entry:req.entry,
        message:'取消当前辅导',parentOperationId:id,reply:{interrupt_id:result.interrupt.interrupt_id,version:result.interrupt.version,reply_id:'cancel:'+id,action:'cancel'}})
    }
    return this.publicOperation(op)
  }

  async state(id:string){
    const {e,q}=await this.episode(id)
    if(e.status!=='settled')return {synchronized:false,state:null}
    return this.agent('/state',{studentId:this.studentId,nodeId:q.knowledgeNodeId,throughEventId:`episode:${e.id}:${e.seq}`})
  }

  async next(id:string){
    const { e: currentEpisode, q: current } = await this.episode(id)
    const [episodes, actions] = await Promise.all([
      this.db.learningEpisode.findMany({
        where:{studentId:this.studentId,OR:[{seq:{gt:0}},{practice:{manifest:{equals:Prisma.DbNull}}}]},
      }),
      this.db.learningAction.findMany({
        where:{studentId:this.studentId,episodeId:currentEpisode.id},
        orderBy:{seq:'asc'},
      }),
    ])
    const seenIds=new Set(episodes.map(e=>e.questionId))
    const seenFamilies=new Set(episodes.map(e=>choiceSnapshotSchema.parse(e.snapshot).questionFamilyId).filter(Boolean))
    const available = await availableQuestions(this.db, this.studentId)
    const unseen = available.filter(q=>!seenIds.has(q.questionId) &&
      !seenFamilies.has(q.core.questionFamilyId))
    if (!unseen.length) {
      return { questionId: null }
    }
    let latestVerdict: 'correct' | 'incorrect' | 'unknown' = 'unknown'
    for (let i = actions.length - 1; i >= 0; i -= 1) {
      const parsed = learningFactSchema.safeParse(actions[i]!.fact)
      if (!parsed.success) continue
      if (parsed.data.payload.type === 'attempt.recorded') {
        latestVerdict = parsed.data.payload.verdict
        break
      }
      if (parsed.data.payload.type === 'episode.settled') {
        latestVerdict = parsed.data.payload.latestVerdict
        break
      }
    }
    try {
      const plan = nextQuestionPlanSchema.parse(await this.agent('/next-question-plan', {
        studentId: this.studentId,
        currentNodeId: current.knowledgeNodeId ?? null,
        latestVerdict,
        candidates: unseen.slice(0, 500).map(q => ({
          question_id: q.questionId,
          knowledge_node_id: q.knowledgeNodeId ?? null,
          difficulty: q.difficulty,
        })),
      }))
      if (plan.question_id) {
        return {
          questionId: plan.question_id,
          strategy: plan.strategy,
          reason: plan.reason,
          ...(plan.target_node_id ? { targetNodeId: plan.target_node_id } : {}),
          ...(plan.target_node_name ? { targetNodeName: plan.target_node_name } : {}),
          ...(plan.target_node_zh_name ? { targetNodeZhName: plan.target_node_zh_name } : {}),
          ...(plan.relation_note ? { relationNote: plan.relation_note } : {}),
        }
      }
    } catch {
      // Graceful fallback to local same-node selection when graph service is unavailable.
    }
    const candidate = (current.knowledgeNodeId
      ? unseen.find(q => q.knowledgeNodeId === current.knowledgeNodeId)
      : undefined) ?? unseen[0]
    return {questionId:candidate?.questionId ?? null}
  }

  async dispute(id:string,raw:unknown){
    const input=disputeSchema.parse(raw),requestHash=digest({episodeId:id,input,kind:'dispute'})
    let receipt=await this.db.tutorOperation.findUnique({where:{studentId_commandId:{studentId:this.studentId,commandId:input.commandId}}})
    if(receipt && receipt.requestHash!==requestHash)return fail('COMMAND_CONFLICT')
    if(receipt?.status==='completed')return receipt.result
    if(!receipt){
      const {q}=await this.episode(id)
      const current=z.object({synchronized:z.boolean(),state:z.object({hypotheses:z.array(z.object({inference_id:z.string(),
        revision:z.number(),source_event_ids:z.array(z.string())}))})}).parse(await this.state(id))
      const h=current.state.hypotheses.find(h=>h.inference_id===input.inferenceId)
      if(!current.synchronized || !h || h.revision!==input.expectedRevision)return fail('STALE_HYPOTHESIS')
      const serviceRequest={studentId:this.studentId,command:{command_id:input.commandId,
        inference_id:h.inference_id,node_id:q.knowledgeNodeId,expected_revision:h.revision,status:'disputed',
        explanation:input.explanation,source_event_ids:h.source_event_ids}}
      // Save the exact validated command BEFORE crossing the service boundary.
      const proposed={id:randomUUID(),studentId:this.studentId,episodeId:id,commandId:input.commandId,
        requestHash,request:toInputJson({entry:'dispute',input,serviceRequest}),status:'running'}
      receipt=await this.db.tutorOperation.upsert({where:{studentId_commandId:{studentId:this.studentId,commandId:input.commandId}},create:proposed,update:{}})
      if(receipt.requestHash!==requestHash)return fail('COMMAND_CONFLICT')
    }
    const saved=receipt.request as {serviceRequest:unknown}
    const result=await this.agent('/hypotheses/dispute',saved.serviceRequest)
    await this.db.tutorOperation.update({where:{id:receipt.id},data:{status:'completed',result:toInputJson(result)}})
    return result
  }
}
