import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'

import { errorEnvelopeSchema, ok } from '../../common/http/envelope.js'
import { learningSummarySchema, moduleStatsSchema } from '../../contracts/student-contracts.js'
import { DashboardService } from './dashboard.service.js'

interface DashboardRoutesOptions {
  studentId: string
  now: () => Date
}

const dashboardEnvelopeSchema = z.strictObject({
  code: z.literal(0),
  message: z.literal('ok'),
  data: z.strictObject({
    moduleStats: moduleStatsSchema,
    learningSummary: learningSummarySchema,
  }),
})

export async function dashboardRoutes(
  app: FastifyInstance,
  options: DashboardRoutesOptions,
): Promise<void> {
  const routes = app.withTypeProvider<ZodTypeProvider>()
  const service = new DashboardService(app.prisma, options.studentId, options.now)

  routes.get(
    '/api/student/dashboard',
    {
      schema: {
        tags: ['student'],
        summary: 'Rebuild the student home projection from current persisted evidence',
        response: {
          200: dashboardEnvelopeSchema,
          404: errorEnvelopeSchema,
          500: errorEnvelopeSchema,
        },
      },
    },
    async () => ok(await service.getDashboard()),
  )
}
