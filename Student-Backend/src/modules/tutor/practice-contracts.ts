import { z } from 'zod'
import { assistanceSchema } from '../learning-evidence/contracts.js'

const id = z.string().min(1).max(100)
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const count = z.number().int().nonnegative()

export const startSetSchema = z.strictObject({ commandId: id, setId: id })
export const submitSetSchema = z.strictObject({ commandId: id, manifestVersion: hash })

const memberSchema = z.strictObject({
  number: z.number().int().positive(),
  questionId: id,
  episodeId: id,
  contentVersion: hash,
})

export const practiceManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  setId: id,
  title: z.string().min(1),
  questions: z.array(memberSchema).min(1),
}).superRefine(({ questions }, ctx) => {
  if (questions.some((q, index) => q.number !== index + 1)
    || new Set(questions.map(q => q.episodeId)).size !== questions.length
    || new Set(questions.map(q => q.questionId)).size !== questions.length)
    ctx.addIssue({ code: 'custom', path: ['questions'], message: 'Expected ordered unique practice members' })
})

export const practiceSubmissionSchema = z.strictObject({
  commandId: id,
  submissionVersion: hash,
  manifestVersion: hash,
  submittedAt: z.iso.datetime(),
  questions: z.array(memberSchema.extend({
    throughSeq: z.number().int().positive(),
    selectedIndex: count,
    verdict: z.enum(['correct', 'incorrect']),
    assistance: assistanceSchema,
    attemptCount: z.number().int().positive(),
    helpCount: count,
  })).min(1),
})

export type PracticeManifest = z.infer<typeof practiceManifestSchema>
export type PracticeSubmission = z.infer<typeof practiceSubmissionSchema>
