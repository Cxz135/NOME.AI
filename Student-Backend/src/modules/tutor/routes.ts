import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { ok } from '../../common/http/envelope.js'
import { AppError } from '../../common/errors/app-error.js'
import { learningCommandSchema } from '../learning-evidence/contracts.js'
import { operationSchema,startSchema,disputeSchema } from './contracts.js'
import { TutorApplication } from './service.js'
import { LearningReadModel } from './read-model.js'
import { PracticeApplication } from './practice.js'
import { startSetSchema, submitSetSchema } from './practice-contracts.js'
import { ChatApplication } from './chat.js'
import { chatAttachmentSchema, createChatTurnSchema, createConversationSchema, renameConversationSchema } from './chat-contracts.js'

export async function tutorRoutes(app:FastifyInstance,options:{studentId:string;origin:string;token:string}){
  const routes=app.withTypeProvider<ZodTypeProvider>()
  const service=new TutorApplication(app.prisma,options.studentId,options.origin,options.token,
    ()=>{void app.outboxDispatcher.dispatchOnce()})
  const params=z.strictObject({id:z.string().min(1).max(100)})
  const reads=new LearningReadModel(app.prisma,options.studentId,service)
  const practices = new PracticeApplication(app.prisma, options.studentId)
  const chat = new ChatApplication(app.prisma, options.studentId, service, practices)
  const turnParams = params.extend({ turnId: z.string().min(1).max(100) })
  routes.get('/api/learning/overview',async()=>ok(await reads.overview()))
  routes.get('/api/learning/records',async()=>ok(await reads.records()))
  routes.get('/api/learning/library',async()=>ok(await reads.library()))
  routes.get('/api/learning/history',async()=>ok(await reads.history()))
  routes.get('/api/learning/history/sessions/:id',{schema:{params}},async req=>ok(await reads.historicalSession(req.params.id)))
  routes.get('/api/learning/settings',async()=>ok(await reads.settings()))
  routes.get('/api/learning/notes-workspace',async()=>ok(await reads.notesWorkspace()))
  routes.get('/api/learning/summary/:id',{schema:{params}},async req=>ok({source:'episode',
    episode:await service.view(req.params.id),learning:await service.state(req.params.id)}))
  routes.get('/api/tutor/catalog', { schema: { querystring: z.strictObject({ questionId: z.string().min(1).max(100).optional() }) } },
    async req => ok(await service.catalog(req.query.questionId)))
  routes.get('/api/tutor/learning-path', {
    schema: { querystring: z.strictObject({ nodeId: z.string().min(1).max(100).regex(/^[a-zA-Z0-9_.:-]+$/) }) },
  }, async req => ok(await service.learningPath(req.query.nodeId)))
  routes.get('/api/tutor/chapter-map', {
    schema: {
      querystring: z.strictObject({
        topicId: z.string().min(1).max(100).regex(/^[a-zA-Z0-9_.:-]+$/).optional(),
        bigIdeaId: z.string().min(1).max(100).regex(/^[a-zA-Z0-9_.:-]+$/).optional(),
      }),
    },
  }, async req => ok(await service.chapterMap(req.query)))
  routes.get('/api/tutor/graph/search', {
    schema: {
      querystring: z.strictObject({
        q: z.string().trim().min(1).max(500),
        limit: z.coerce.number().int().min(1).max(12).optional(),
      }),
    },
  }, async req => ok(await service.graphSearch(req.query.q, req.query.limit ?? 6)))
  routes.get('/api/tutor/graph/nodes/:id', {
    schema: {
      params,
      querystring: z.strictObject({
        intent: z.enum(['auto', 'explain', 'compare', 'solve', 'diagnose']).optional(),
      }),
    },
  }, async req => ok(await service.pedagogicalContext(req.params.id, req.query.intent ?? 'auto')))
  routes.get('/api/tutor/practices', async () => ok(await practices.list()))
  routes.post('/api/tutor/practices', { schema: { body: startSetSchema } }, async req => ok(await practices.start(req.body)))
  routes.get('/api/tutor/practices/:id', { schema: { params } }, async req => ok(await practices.get(req.params.id)))
  routes.post('/api/tutor/practices/:id/submit', { schema: { params, body: submitSetSchema } },
    async req => ok(await practices.submit(req.params.id, req.body)))
  routes.get('/api/tutor/conversations', async () => ok(await chat.list()))
  routes.post('/api/tutor/conversations', { schema: { body: createConversationSchema } },
    async req => ok(await chat.create(req.body)))
  routes.get('/api/tutor/conversations/:id', { schema: { params } },
    async req => ok(await chat.get(req.params.id)))
  routes.patch('/api/tutor/conversations/:id', { schema: { params, body: renameConversationSchema } },
    async req => ok(await chat.rename(req.params.id, req.body)))
  routes.delete('/api/tutor/conversations/:id', { schema: { params } },
    async req => ok(await chat.remove(req.params.id)))
  routes.post('/api/tutor/conversations/:id/attachments', { schema: { params, body: chatAttachmentSchema } },
    async req => ok(await chat.attach(req.params.id, req.body)))
  routes.post('/api/tutor/conversations/:id/turns', { schema: { params, body: createChatTurnSchema } },
    async req => ok(await chat.turn(req.params.id, req.body)))
  routes.post('/api/tutor/conversations/:id/turns/:turnId/reconcile',
    { schema: { params: turnParams, body: z.strictObject({}) } },
    async req => ok(await chat.reconcile(req.params.id, req.params.turnId)))
  routes.post('/api/tutor/conversations/:id/turns/:turnId/memory',
    { schema: { params: turnParams, body: z.strictObject({}) } },
    async req => ok(await chat.confirmMemory(req.params.id, req.params.turnId)))
  routes.post('/api/tutor/episodes',{schema:{body:startSchema}},async req=>ok(await service.start(req.body)))
  routes.get('/api/tutor/episodes/:id',{schema:{params}},async req=>ok(await service.view(req.params.id)))
  routes.post('/api/tutor/episodes/:id/commands',{schema:{params,body:learningCommandSchema}},async req=>{
    const {q}=await service.episode(req.params.id)
    if (req.body.type === 'help' && q.difficulty === undefined)
      throw new AppError('Start a new exercise to use published hints', 409, 'NEW_QUESTION_VERSION_REQUIRED')
    const result=await service.learning.execute(req.params.id,req.body)
    void app.outboxDispatcher.dispatchOnce()
    return ok(result)
  })
  routes.post('/api/tutor/episodes/:id/operations',{schema:{params,body:operationSchema}},async req=>ok(await service.create(req.params.id,req.body)))
  routes.post('/api/tutor/operations/:id/reconcile',{schema:{params,body:z.strictObject({})}},async req=>ok(await service.reconcile(req.params.id)))
  routes.post('/api/tutor/operations/:id/cancel',{schema:{params,body:z.strictObject({})}},async req=>ok(await service.cancel(req.params.id)))
  routes.get('/api/tutor/episodes/:id/next',{schema:{params}},async req=>ok(await service.next(req.params.id)))
  routes.get('/api/tutor/episodes/:id/state',{schema:{params}},async req=>ok(await service.state(req.params.id)))
  routes.post('/api/tutor/episodes/:id/disputes',{schema:{params,body:disputeSchema}},async req=>ok(await service.dispute(req.params.id,req.body)))
}
