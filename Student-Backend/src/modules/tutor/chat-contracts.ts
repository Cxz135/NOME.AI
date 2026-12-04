import { z } from 'zod'
import { learningPathSchema } from './learning-path-contracts.js'

const id = z.string().min(1).max(100).regex(/^[a-zA-Z0-9_.:-]+$/)
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const version = z.number().int().positive()
export const chatAttachmentSchema = z.strictObject({ practiceId: id, submissionVersion: hash })
export const createConversationSchema = z.strictObject({ commandId: id, attachment: chatAttachmentSchema.optional() })
export const renameConversationSchema = z.strictObject({ title: z.string().trim().min(1).max(80) })
export const progressSchema = z.strictObject({
  stage: z.string().min(1).max(64),
  label: z.string().min(1).max(160),
})
export const createChatTurnSchema = z.strictObject({
  commandId: id,
  message: z.string().trim().min(1).max(2000),
  replyTo: z.strictObject({ id, interruptId: id, version, action: z.enum(['answer', 'cancel']) }).optional(),
})
export type ChatAttachment = z.infer<typeof chatAttachmentSchema>

const waiting = z.strictObject({ question: z.string().min(1).max(2000), interruptId: id, version })
const practiceRef = chatAttachmentSchema.extend({ number: version })
const courseSource = z.strictObject({ id, content: z.string().min(1).max(3000) })
const quote = z.string().min(1).max(500)
export const memoryDraftSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('diagram_first'), quote }),
  z.strictObject({ kind: z.literal('clear_preference'), quote }),
  z.strictObject({ kind: z.literal('verify'), quote, node_id: id }),
  z.strictObject({ kind: z.literal('correct_hypothesis'), quote, node_id: id, inference_id: id, expected_revision: version }),
])
const answer = z.strictObject({
  content: z.string().min(1).max(6000),
  courseSources: z.array(courseSource).max(8),
  practiceRefs: z.array(practiceRef).max(12),
  memoryDraft: memoryDraftSchema.optional(),
  memoryRefs: z.array(z.strictObject({ nodeId: id, viewVersion: hash })).max(8).optional(),
  learningPath: learningPathSchema.optional(),
  anchor: z.strictObject({
    receiptId: id, nodeId: id.nullable(), strategy: z.enum(['dense', 'lexical']),
    status: z.enum(['ok', 'ambiguous', 'insufficient_evidence']),
    coverage: z.enum(['grounded', 'needs_clarification', 'out_of_scope']),
    degraded: z.boolean(),
  }).optional(),
})
const status = z.enum(['accepted', 'running', 'waiting', 'completed', 'failed',
  'cancelled', 'interrupted', 'budget_exhausted'])
const metadata = {
  code: z.string().max(100).optional(),
  modelRequests: z.number().int().nonnegative().optional(),
  toolCalls: z.number().int().nonnegative().optional(),
}

export const chatBackendResultSchema = z.strictObject({
  status, ...metadata, answer: answer.optional(), waiting: waiting.optional(), progress: progressSchema.optional(),
}).superRefine((result, ctx) => {
  if ((result.status === 'completed') !== Boolean(result.answer) || (result.status === 'waiting') !== Boolean(result.waiting))
    ctx.addIssue({ code: 'custom', message: 'Unexpected chat output for status' })
})

export const chatResultSchema = z.strictObject({
  ...metadata,
  answer: answer.extend({ practiceRefs: z.array(practiceRef.extend({ episodeId: id })).max(12) }).optional(),
  waiting: waiting.optional(),
  memorySaved: z.literal(true).optional(),
})
