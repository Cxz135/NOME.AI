import { z } from 'zod'

import { cloneSafeJson, type JsonValue } from '../../common/json/safe-json.js'
import {
  errorTypeSchema,
  generatedQuestionSchema,
  isoDateTimeSchema,
  materialClassificationResultSchema,
  materialJobIdSchema,
  materialMetadataStringSchema,
  materialTypeSchema,
  questionSchema,
  redoAttemptSchema,
  sessionIdSchema,
} from '../../contracts/student-contracts.js'

const invalidInput = Symbol('invalid Agent contract input')

function normalizeInput(value: unknown): JsonValue | typeof invalidInput {
  try {
    return cloneSafeJson(value)
  } catch {
    return invalidInput
  }
}

function safeStrictObject<const Shape extends z.ZodRawShape>(shape: Shape) {
  return z.preprocess(normalizeInput, z.strictObject(shape))
}

const operationKeySchema = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value.trim().length > 0)
  .refine((value) => !/[\u0000-\u001f\u007f]/u.test(value))
  .refine(
    (value) => !/^(?:data|base64|raw):/iu.test(value.trim()) && !/;base64,/iu.test(value),
    { message: 'Raw/base64 carriers are not allowed in operation keys' },
  )

const operationShape = {
  contractVersion: z.literal(1),
  operationKey: operationKeySchema,
  studentId: sessionIdSchema,
} as const

const materialJobMetadataSchema = safeStrictObject({
  id: materialJobIdSchema,
  fileName: materialMetadataStringSchema,
  mimeType: z.enum([
    'application/pdf',
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/heic',
  ]),
  size: z.number().nonnegative().max(20 * 1024 * 1024),
  materialType: materialTypeSchema,
  examBoard: materialMetadataStringSchema.optional(),
  subject: materialMetadataStringSchema.optional(),
  chapter: materialMetadataStringSchema.optional(),
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
})

const questionSourceSchema = safeStrictObject({
  setId: z.string().min(1).max(100),
  kind: z.enum(['task', 'bank']),
  subject: z.string().min(1),
  question: questionSchema,
})

export const materialClassificationRequestSchema = safeStrictObject({
  ...operationShape,
  job: materialJobMetadataSchema,
})

export const questionVariantRequestSchema = safeStrictObject({
  ...operationShape,
  source: questionSourceSchema,
})

export const errorVariantRequestSchema = safeStrictObject({
  ...operationShape,
  source: questionSourceSchema,
  error: safeStrictObject({
    id: sessionIdSchema,
    errorType: errorTypeSchema,
    questionSummary: z.string().min(1),
    whereWrong: z.string().min(1),
    whyWrong: z.string().min(1),
    studentAnswer: z.string(),
    correctAnswer: z.string().min(1),
    latestCorrectRedo: redoAttemptSchema.refine(({ isCorrect }) => isCorrect),
  }),
})

// The profile service receives an immutable fact event, never a mixed bundle
// of observed learning behaviour and Agent interpretation. Inferences are
// reviewable candidates linked back to the fact event that supports them.
const learningEventIdSchema = operationKeySchema
const learningFactEventSchema = safeStrictObject({
  schemaVersion: z.literal(1),
  eventId: learningEventIdSchema,
  eventType: z.literal('session.completed'),
  occurredAt: isoDateTimeSchema,
  actor: z.literal('student'),
  source: z.literal('student_backend'),
  studentId: sessionIdSchema,
  correlationId: sessionIdSchema.optional(),
  causationId: sessionIdSchema.optional(),
  payload: safeStrictObject({
    sessionId: sessionIdSchema,
    subject: z.string().min(1),
    timeSpentSeconds: z.number().nonnegative(),
    questions: z.array(safeStrictObject({
      questionId: z.string().min(1),
      questionFamilyId: z.string().min(1).optional(),
      topic: z.string().min(1),
      knowledgeNodeId: z.string().min(1).optional(),
      status: z.enum(['correct', 'wrong', 'unanswered']),
      hintsUsed: z.number().int().min(0).max(5),
      attemptCount: z.number().int().nonnegative(),
      firstAttemptCorrect: z.boolean().optional(),
      attempts: z.array(safeStrictObject({
        answer: z.string(),
        normalizedAnswer: z.string().optional(),
        submittedAt: isoDateTimeSchema,
        isCorrect: z.boolean(),
      })),
    })).min(1),
  }),
})

export const learnerStateFactEventSchema = safeStrictObject({
  schemaVersion: z.literal(1),
  eventId: learningEventIdSchema,
  eventType: z.literal('learner.state_reported'),
  occurredAt: isoDateTimeSchema,
  actor: z.literal('student'),
  source: z.literal('student_app'),
  studentId: sessionIdSchema,
  correlationId: learningEventIdSchema.optional(),
  causationId: learningEventIdSchema.optional(),
  payload: safeStrictObject({
    reportId: sessionIdSchema,
    studyLoad: z.enum(['light', 'normal', 'heavy']),
    availableMinutes: z.number().int().min(0).max(720),
    confidence: z.enum(['low', 'medium', 'high']),
    wantsHelp: z.boolean(),
    expiresAt: isoDateTimeSchema,
    visibility: z.literal('student_only'),
  }),
})

export const learnerStateFactRequestSchema = safeStrictObject({
  event: learnerStateFactEventSchema,
})

const questionDiagnosisInferenceSchema = safeStrictObject({
  schemaVersion: z.literal(1),
  inferenceId: learningEventIdSchema,
  inferenceType: z.literal('question.diagnosis'),
  status: z.literal('candidate'),
  studentId: sessionIdSchema,
  sourceEventIds: z.array(learningEventIdSchema).min(1),
  confidence: z.number().min(0).max(1),
  producer: safeStrictObject({
    producerId: z.literal('student-agent.diagnosis'),
    producerVersion: z.literal('v1'),
  }),
  payload: safeStrictObject({
    questionId: z.string().min(1),
    errorType: errorTypeSchema,
    whereWrong: z.string().min(1).optional(),
    whyWrong: z.string().min(1).optional(),
  }),
})

const nodeLearningEvidenceInferenceSchema = safeStrictObject({
  nodeId: z.string().min(1),
  localMastery: z.number().min(0).max(1),
  confidence: z.number().min(0).max(0.85),
  role: z.enum(['primary', 'alternative']),
  basis: z.array(z.string().min(1)).min(1).max(3),
})

const questionLearningEvidenceInferenceSchema = safeStrictObject({
  schemaVersion: z.literal(1),
  inferenceId: learningEventIdSchema,
  inferenceType: z.literal('question.learning_evidence'),
  status: z.literal('candidate'),
  studentId: sessionIdSchema,
  sourceEventIds: z.array(learningEventIdSchema).min(1),
  confidence: z.number().min(0).max(0.85),
  producer: safeStrictObject({
    producerId: z.literal('student-agent.question-evidence'),
    producerVersion: z.literal('v1'),
  }),
  payload: safeStrictObject({
    questionId: z.string().min(1),
    questionFamilyId: z.string().min(1).optional(),
    summary: z.string().min(1),
    nodeEvidences: z.array(nodeLearningEvidenceInferenceSchema).min(1).max(3),
    unmappedCapabilities: z.array(z.string().min(1)).max(3).optional(),
  }).superRefine((value, context) => {
    if (value.nodeEvidences.filter(({ role }) => role === 'primary').length !== 1) {
      context.addIssue({ code: 'custom', path: ['nodeEvidences'], message: 'Exactly one primary node is required' })
    }
    const nodeIds = value.nodeEvidences.map(({ nodeId }) => nodeId)
    if (new Set(nodeIds).size !== nodeIds.length) {
      context.addIssue({ code: 'custom', path: ['nodeEvidences'], message: 'Node ids must be unique' })
    }
  }),
})

export const learningSessionEventRequestSchema = safeStrictObject({
  event: learningFactEventSchema,
  inferences: z.array(z.union([
    questionDiagnosisInferenceSchema,
    questionLearningEvidenceInferenceSchema,
  ])),
})

export const materialClassificationDataSchema = safeStrictObject({
  classification: materialClassificationResultSchema,
})

export const generatedQuestionDataSchema = safeStrictObject({
  question: generatedQuestionSchema,
})

export const learningSessionEventDataSchema = safeStrictObject({
  accepted: z.literal(true),
})

export const learnerStateFactDataSchema = safeStrictObject({
  accepted: z.literal(true),
  eventId: learningEventIdSchema,
})

export type MaterialClassificationRequest = z.infer<typeof materialClassificationRequestSchema>
export type QuestionVariantRequest = z.infer<typeof questionVariantRequestSchema>
export type ErrorVariantRequest = z.infer<typeof errorVariantRequestSchema>
export type LearningSessionEventRequest = z.infer<typeof learningSessionEventRequestSchema>
export type LearnerStateFactRequest = z.infer<typeof learnerStateFactRequestSchema>
