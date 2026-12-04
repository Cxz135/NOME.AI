import { z } from 'zod'

import { cloneSafeJson, type JsonValue } from '../common/json/safe-json.js'

const invalidContractInput = Symbol('invalid contract input')

function normalizeContractInput(value: unknown): JsonValue | typeof invalidContractInput {
  try {
    return cloneSafeJson(value)
  } catch {
    return invalidContractInput
  }
}

function safeStrictObject<const Shape extends z.ZodRawShape>(shape: Shape) {
  return z.preprocess(normalizeContractInput, z.strictObject(shape))
}

const nonEmptyString = z.string().min(1).refine((value) => value.trim().length > 0, {
  message: 'Must not be blank',
})

/** An attributable teacher observation sent to the Agent-owned fact boundary. */
export const teacherFeedbackCreateSchema = safeStrictObject({
  feedbackId: nonEmptyString.max(200),
  targetType: z.enum(['student', 'knowledge_node', 'task', 'session']).default('student'),
  targetId: z.string().trim().min(1).max(200).nullable().optional(),
  subject: z.string().trim().min(1).max(200).nullable().optional(),
  observation: z.string().trim().min(1).max(2_000),
  recommendation: z.string().trim().min(1).max(2_000).nullable().optional(),
  visibility: z.enum(['teacher_only', 'student_visible']).default('teacher_only'),
})

export type TeacherFeedbackCreate = z.infer<typeof teacherFeedbackCreateSchema>
