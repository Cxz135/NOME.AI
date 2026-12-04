import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { errorEnvelopeSchema, ok } from '../../common/http/envelope.js'
import { LearningEvidenceService } from './service.js'
import { startPracticeSchema, openEpisodeSchema, practiceParamsSchema, episodeParamsSchema,
  learningCommandSchema, commandResultSchema, episodeViewSchema } from './contracts.js'

export async function learningEvidenceRoutes(app:FastifyInstance, options:{studentId:string;now:()=>Date}) {
  const routes=app.withTypeProvider<ZodTypeProvider>()
  const service=new LearningEvidenceService(app.prisma,options.studentId,options.now)
  const envelope=(data:z.ZodType)=>z.strictObject({code:z.literal(0),message:z.literal('ok'),data})
  const errors={400:errorEnvelopeSchema,404:errorEnvelopeSchema,409:errorEnvelopeSchema,422:errorEnvelopeSchema,500:errorEnvelopeSchema}
  routes.post('/api/learning/practices',{schema:{body:startPracticeSchema,
    response:{200:envelope(z.strictObject({practiceId:z.string()})),...errors}}},
    async request=>ok(await service.startPractice(request.body)))
  routes.post('/api/learning/practices/:practiceId/episodes',{schema:{params:practiceParamsSchema,body:openEpisodeSchema,
    response:{200:envelope(episodeViewSchema),...errors}}},
    async request=>ok(await service.openEpisode(request.params.practiceId,request.body)))
  routes.get('/api/learning/episodes/:episodeId',{schema:{params:episodeParamsSchema,
    response:{200:envelope(episodeViewSchema),...errors}}},
    async request=>ok(await service.getEpisode(request.params.episodeId)))
  routes.post('/api/learning/episodes/:episodeId/commands',{schema:{params:episodeParamsSchema,body:learningCommandSchema,
    response:{200:envelope(commandResultSchema),...errors}}}, async request=>{
      const result=await service.execute(request.params.episodeId,request.body)
      void app.outboxDispatcher.dispatchOnce()
      return ok(result)
    })
}
