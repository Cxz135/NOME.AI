import { z } from 'zod'

import { isoDateTimeSchema, sessionIdSchema } from '../../contracts/student-contracts.js'

export const learnerStateReportInputSchema = z.strictObject({
  reportId: sessionIdSchema,
  studyLoad: z.enum(['light', 'normal', 'heavy']),
  availableMinutes: z.number().int().min(0).max(720),
  confidence: z.enum(['low', 'medium', 'high']),
  wantsHelp: z.boolean(),
})

export const learnerStateReportSchema = learnerStateReportInputSchema.extend({
  reportedAt: isoDateTimeSchema,
  expiresAt: isoDateTimeSchema,
})

export type LearnerStateReportInput = z.infer<typeof learnerStateReportInputSchema>
export type LearnerStateReport = z.infer<typeof learnerStateReportSchema>
