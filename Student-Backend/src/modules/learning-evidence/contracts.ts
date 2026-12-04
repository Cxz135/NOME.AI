import { z } from 'zod'

// Opaque IDs must not be silently folded by trimming.
const id = z.string().min(1).max(100).refine(value=>value.trim().length>0 && !/[\u0000-\u001f\u007f]/u.test(value))
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const seq = z.number().int().nonnegative().max(1_000_000)
export const startPracticeSchema = z.strictObject({ commandId: id, exerciseSetId: id })
export const openEpisodeSchema = z.strictObject({ questionId: id })
export const practiceParamsSchema = z.strictObject({ practiceId: id })
export const episodeParamsSchema = z.strictObject({ episodeId: id })
const command = { commandId: id, expectedSeq: seq, contentVersion: hash }
export const learningCommandSchema = z.discriminatedUnion('type', [
  z.strictObject({ ...command, type: z.literal('attempt'), selectedIndex: z.number().int().nonnegative() }),
  z.strictObject({ ...command, type: z.literal('help'), level: z.number().int().min(1).max(5) }),
  z.strictObject({ ...command, type: z.literal('settle') }),
])
export type LearningCommand = z.infer<typeof learningCommandSchema>
export const hintSchema = z.strictObject({ level: z.number().int().min(1).max(5), title: z.string(), content: z.string().min(1) })
export const difficultySchema = z.union([z.literal(1), z.literal(2), z.literal(3)])
export const choiceSnapshotSchema = z.strictObject({
  id, type: z.literal('choice'), content: z.string().min(1),
  options: z.array(z.string()).min(2), correctIndex: z.number().int().nonnegative(),
  hints: z.array(hintSchema), knowledgeNodeId: id.optional(), questionFamilyId: id.optional(),
  image: z.string().optional(), imageDescription: z.string().optional(), difficulty: difficultySchema.optional(),
}).superRefine((q, ctx) => {
  if (q.correctIndex >= q.options.length || new Set(q.hints.map(h => h.level)).size !== q.hints.length)
    ctx.addIssue({ code: 'custom', message: 'Invalid answer or duplicate hint layer' })
  if (q.difficulty !== undefined && q.hints.some((hint, index) => hint.level !== index + 1 || !hint.content.trim()))
    ctx.addIssue({ code: 'custom', path: ['hints'], message: 'Hints must be ordered sequentially starting at level 1' })
})
export type ChoiceSnapshot = z.infer<typeof choiceSnapshotSchema>

export const assistanceSchema = z.enum(['none_recorded', 'help_available', 'unknown'])
const attempt = z.strictObject({
  type: z.literal('attempt.recorded'), selectedIndex: z.number().int().nonnegative(),
  verdict: z.enum(['correct','incorrect']), ordinal: z.number().int().positive(),
  assistance: assistanceSchema, priorHelpSeqs: z.array(seq),
})
const help = z.strictObject({
  type: z.literal('help.released'), level: z.number().int().min(1).max(5),
  contentHash: hash, delivery: z.literal('release_committed_receipt_unknown'),
})
const settled = z.strictObject({
  type: z.literal('episode.settled'), throughSeq: seq,
  attemptCount: z.number().int().positive(), helpCount: seq,
  latestVerdict: z.enum(['correct','incorrect']), latestAssistance: assistanceSchema,
})
export const learningFactV2Schema = z.strictObject({
  schemaVersion: z.literal(2), eventId: z.string().min(1).max(200),
  eventType: z.literal('learning.episode_fact'), source: z.literal('student_backend'),
  studentId: id, practiceId: id, episodeId: id, questionId: id, contentVersion: hash,
  questionFamilyId: id.optional(), knowledgeNodeId: id.optional(),
  commandId: id, seq: seq.refine(n => n>0), occurredAt: z.iso.datetime(),
  coverage: z.literal('episode_commands_only'),
  payload: z.discriminatedUnion('type',[attempt,help,settled]),
}).superRefine(validateFactProvenance)
function validateFactProvenance(fact:{eventId:string;episodeId:string;seq:number;
  payload:z.infer<typeof attempt>|z.infer<typeof help>|z.infer<typeof settled>|z.infer<typeof tutorHelpSchema>},ctx:z.RefinementCtx) {
  if (fact.eventId !== `episode:${fact.episodeId}:${fact.seq}`)
    ctx.addIssue({ code:'custom',message:'Event identity mismatch' })
  if (fact.payload.type === 'attempt.recorded') {
    const refs = fact.payload.priorHelpSeqs
    if (fact.payload.ordinal>fact.seq || refs.some(n => n<=0 || n>=fact.seq) || new Set(refs).size!==refs.length
        || (fact.payload.assistance==='none_recorded' && refs.length!==0)
        || (fact.payload.assistance==='help_available' && refs.length===0))
      ctx.addIssue({ code:'custom',message:'Invalid assistance provenance' })
  }
  if (fact.payload.type === 'episode.settled' && (fact.payload.throughSeq !== fact.seq-1
      || fact.payload.attemptCount+fact.payload.helpCount!==fact.payload.throughSeq))
    ctx.addIssue({ code:'custom',message:'Invalid settlement range' })
}
// V3 extends help provenance; the same event identity/order remains authoritative.
export const teachingArtifactSchema = z.strictObject({
  artifactId:id, sessionId:id, turnId:id, eventSeq:seq,
  kind:z.enum(['hint','answer','question']), content:z.string().min(1).max(6000),
  sourceIds:z.array(id).max(20), releaseHash:hash,
  level:z.number().int().min(1).max(5).optional(),
})
export type TeachingArtifact = z.infer<typeof teachingArtifactSchema>
export const tutorHelpSchema = z.strictObject({
  type:z.literal('tutor_help.released'), artifactId:id, contentHash:hash,
  kind:z.enum(['hint','answer','question']), sessionId:id, turnId:id, eventSeq:seq,
  delivery:z.literal('release_committed_receipt_unknown'),
})
export const learningFactV3Schema = z.strictObject({ ...learningFactV2Schema.shape,
  schemaVersion:z.literal(3),
  payload:z.discriminatedUnion('type',[attempt,help,tutorHelpSchema,settled]),
}).superRefine(validateFactProvenance)
export const learningFactSchema=z.union([learningFactV2Schema,learningFactV3Schema])
export type LearningFact = z.infer<typeof learningFactSchema>
export const learningFactRequestSchema=z.strictObject({event:learningFactSchema})
export type LearningFactRequest=z.infer<typeof learningFactRequestSchema>
export const learningFactV2RequestSchema = z.strictObject({ event: learningFactV2Schema })
export type LearningFactV2 = z.infer<typeof learningFactV2Schema>
export type LearningFactV2Request = z.infer<typeof learningFactV2RequestSchema>
export const learningFactV2AckSchema = z.strictObject({ accepted:z.literal(true), eventId:z.string(), duplicate:z.boolean() })
export const commandResultSchema = z.strictObject({
  episodeId:id, seq, status:z.enum(['open','settled']), event:learningFactSchema,
  help:hintSchema.optional(),
  artifact:teachingArtifactSchema.optional(),
})
export type CommandResult = z.infer<typeof commandResultSchema>
export const episodeViewSchema = z.strictObject({
  episodeId:id, practiceId:id, questionId:id, contentVersion:hash, seq,
  status:z.enum(['open','settled']),
  question:z.strictObject({ content:z.string(), options:z.array(z.string()), availableHintLevels:z.array(z.number().int()),
    image:z.string().optional(),imageDescription:z.string().optional(),difficulty:difficultySchema.optional() }),
})
