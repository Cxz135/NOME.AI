import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'

import { errorEnvelopeSchema, ok } from '../../common/http/envelope.js'
import {
  learnerStateReportInputSchema,
  learnerStateReportSchema,
} from './learner-state.contracts.js'
import { LearnerStateService } from './learner-state.service.js'

interface LearnerStateRoutesOptions {
  studentId: string
  now: () => Date
}

const reportEnvelopeSchema = z.strictObject({
  code: z.literal(0),
  message: z.literal('ok'),
  data: learnerStateReportSchema,
})

const currentReportEnvelopeSchema = z.strictObject({
  code: z.literal(0),
  message: z.literal('ok'),
  data: learnerStateReportSchema.nullable(),
})

export async function learnerStateRoutes(
  app: FastifyInstance,
  options: LearnerStateRoutesOptions,
): Promise<void> {
  const routes = app.withTypeProvider<ZodTypeProvider>()
  const service = new LearnerStateService(
    app.prisma,
    options.studentId,
    options.now,
    app.outboxDispatcher,
  )

  routes.post(
    '/api/learner-state-reports',
    {
      schema: {
        tags: ['learner-state'],
        summary: 'Persist an expiring student self-report and enqueue its learning fact',
        body: learnerStateReportInputSchema,
        response: {
          200: reportEnvelopeSchema,
          400: errorEnvelopeSchema,
          404: errorEnvelopeSchema,
          409: errorEnvelopeSchema,
          500: errorEnvelopeSchema,
        },
      },
    },
    async (request) => ok(await service.create(request.body)),
  )

  routes.get(
    '/api/learner-state-reports/current',
    {
      schema: {
        tags: ['learner-state'],
        summary: 'Read the latest unexpired student self-report',
        response: {
          200: currentReportEnvelopeSchema,
          500: errorEnvelopeSchema,
        },
      },
    },
    async () => ok(await service.current()),
  )
}
