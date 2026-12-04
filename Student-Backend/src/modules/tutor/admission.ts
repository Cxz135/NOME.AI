import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { choiceSnapshot, digest } from '../learning-evidence/service.js'
import { AppError } from '../../common/errors/app-error.js'
import { z } from 'zod'
import type { StudentPrisma } from '../../db/client.js'
import { exerciseSetSchema } from '../../contracts/student-contracts.js'
import { choiceSnapshotSchema, difficultySchema, hintSchema, type ChoiceSnapshot } from '../learning-evidence/contracts.js'

const path = new URL('../../../../backend/tutor_app/demo_admission.json', import.meta.url)
export const admission = JSON.parse(readFileSync(fileURLToPath(path), 'utf8')) as {
  version: string
  coreKeys: string[]
  release: { package_id: string; release_version: string; manifest_hash: string }
  questions: {
    questionId: string
    exerciseSetId: string
    questionHash: string
    core: { content: string; questionFamilyId?: string }
    reviewerKind: string
    rationale?: string
  }[]
}

export function curatedRationale(questionId: string): string | undefined {
  const raw = admission.questions.find(r => r.questionId === questionId)?.rationale
  if (!raw) return undefined
  const cleaned = raw
    .replace(/^Using the reviewed [^:]+:\s*/i, '')
    .replace(/\s*Answer and options checked for this demo;.*$/i, '')
    .trim()
  return cleaned ? cleaned[0]!.toUpperCase() + cleaned.slice(1) : undefined
}

export function curatedExerciseSetId(questionId: string): string | undefined {
  return admission.questions.find(r => r.questionId === questionId)?.exerciseSetId
}

const fixedReleaseSchema = z.strictObject({
  version: z.string().min(1),
  questions: z.array(z.strictObject({
    questionId: z.string().min(1),
    exerciseSetId: z.string().min(1),
    difficulty: difficultySchema,
    hints: z.array(hintSchema),
    questionHash: z.string().regex(/^[a-f0-9]{64}$/),
  })).min(1),
})
const releasePath = new URL('../../../../backend/tutor_app/fixed_hint_release.json', import.meta.url)
export const fixedHintRelease = fixedReleaseSchema.parse(JSON.parse(readFileSync(releasePath, 'utf8')))
const fixedQuestions = new Map(fixedHintRelease.questions.map(item => [item.questionId, item]))
if (fixedQuestions.size !== fixedHintRelease.questions.length)
  throw new Error('Fixed hint release contains duplicate question IDs')

const masteryPath = new URL('../../../../backend/tutor_app/mastery_items.json', import.meta.url)
export const masteryItems = z.array(z.strictObject({
  questionId: z.string(),
  contentVersion: z.string().regex(/^[0-9a-f]{64}$/),
  nodeId: z.string(),
  difficulty: z.literal(2),
  group: z.string(),
  purpose: z.enum(['assessment', 'probe']),
})).parse(JSON.parse(readFileSync(masteryPath, 'utf8')))
for (const item of masteryItems) {
  const released = fixedQuestions.get(item.questionId)
  if (released?.questionHash !== item.contentVersion || released.difficulty !== item.difficulty)
    throw new Error(`Assessment item does not match a published question: ${item.questionId}`)
}
export const heldOutQuestions = new Set(masteryItems.filter(item => item.purpose === 'probe').map(item => item.questionId))

export const publishedQuestions = fixedHintRelease.questions.map(item => {
  const source = admission.questions.find(question => question.questionId === item.questionId)
  if (!source || source.exerciseSetId !== item.exerciseSetId)
    throw new Error(`Fixed hint release references an unreviewed question: ${item.questionId}`)
  return { ...item, core: source.core }
})

const BOILERPLATE_FIRST_HINT = 'Identify the physical quantities given and what the question asks you to find.'

function isBoilerplateHints(hints: ChoiceSnapshot['hints']): boolean {
  return hints.length === 5
    && hints[0]?.title === 'Clarify'
    && hints[0]?.content === BOILERPLATE_FIRST_HINT
}

function sanitizeOpenHints(hints: ChoiceSnapshot['hints']): ChoiceSnapshot['hints'] {
  if (!hints.length || isBoilerplateHints(hints)) return []
  const valid = hints.every((hint, index) => hint.level === index + 1 && hint.content.trim().length > 0)
  return valid ? hints : []
}

export function normalizeDifficulty(raw?: number): 1 | 2 | 3 {
  if (raw === 1 || raw === 2 || raw === 3) return raw
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.min(3, Math.max(1, Math.round(raw))) as 1 | 2 | 3
  }
  return 2
}

function notAdmitted(): never {
  throw new AppError('Question needs demo review', 409, 'QUESTION_NOT_ADMITTED')
}

function admitCore(q: ChoiceSnapshot) {
  const record = admission.questions.find(r => r.questionId === q.id)
  const object = q as unknown as Record<string, unknown>
  const core = Object.fromEntries(admission.coreKeys.filter(k => object[k] !== undefined).map(k => [k, object[k]]))
  if (!record || digest(core) !== record.questionHash) return notAdmitted()
  return record
}

export function admit(q: ChoiceSnapshot) {
  if (fixedQuestions.has(q.id)) {
    const record = admitCore(q)
    if (q.difficulty !== undefined && fixedQuestions.get(q.id)?.questionHash !== digest(q))
      return notAdmitted()
    return record
  }
  if (admission.questions.some(r => r.questionId === q.id)) {
    return admitCore(q)
  }
  // Open bank choice questions are validated structurally and frozen by contentVersion at episode start.
  if (q.difficulty === undefined) return notAdmitted()
  choiceSnapshotSchema.parse(q)
  return null
}

// Curated Tier-1 questions apply published fixed hints and strict hash pinning.
// All other valid bank choice questions (Tier-2) open directly with sanitized hints and normalized difficulty.
export function releasedSnapshot(source: ChoiceSnapshot, exerciseSetId: string, rawDifficulty?: number): ChoiceSnapshot {
  const curated = fixedQuestions.get(source.id)
  if (curated) {
    if (curated.exerciseSetId !== exerciseSetId) return notAdmitted()
    const snapshot = choiceSnapshotSchema.parse({ ...source, difficulty: curated.difficulty, hints: curated.hints })
    admit(snapshot)
    return snapshot
  }
  const snapshot = choiceSnapshotSchema.parse({
    ...source,
    difficulty: normalizeDifficulty(rawDifficulty ?? source.difficulty),
    hints: sanitizeOpenHints(source.hints),
  })
  return snapshot
}

export interface AvailableQuestion {
  questionId: string
  exerciseSetId: string
  setTitle: string
  difficulty: 1 | 2 | 3
  topic: string
  chapter?: string
  knowledgeNodeId?: string
  image?: string
  imageDescription?: string
  hasHints: boolean
  curated: boolean
  core: { content: string; questionFamilyId?: string }
}

export async function availableQuestions(db: StudentPrisma, studentId: string, requested?: string): Promise<AvailableQuestion[]> {
  const rows = await db.exerciseSet.findMany({
    where: { studentId },
    orderBy: { id: 'asc' },
    select: { id: true, payload: true },
  })
  const sets = new Map<string, ReturnType<typeof exerciseSetSchema.parse>>()
  for (const row of rows) {
    const parsed = exerciseSetSchema.safeParse(row.payload)
    if (parsed.success) sets.set(row.id, parsed.data)
  }

  const seen = new Set<string>()
  const result: AvailableQuestion[] = []

  // Tier 1 first (preserves curated mastery/demo ordering).
  for (const item of publishedQuestions) {
    if (heldOutQuestions.has(item.questionId) && item.questionId !== requested) continue
    const set = sets.get(item.exerciseSetId)
    const question = set?.questions.find(q => q.id === item.questionId)
    if (!question || question.type !== 'choice') continue
    try {
      const snap = releasedSnapshot(choiceSnapshot(question), item.exerciseSetId, question.difficulty)
      seen.add(item.questionId)
      result.push({
        questionId: item.questionId,
        exerciseSetId: item.exerciseSetId,
        setTitle: set!.title,
        difficulty: snap.difficulty!,
        topic: question.topic,
        ...(question.chapter ? { chapter: question.chapter } : {}),
        ...(snap.knowledgeNodeId ? { knowledgeNodeId: snap.knowledgeNodeId } : {}),
        ...(snap.image ? { image: snap.image } : {}),
        ...(snap.imageDescription ? { imageDescription: snap.imageDescription } : {}),
        hasHints: snap.hints.length > 0,
        curated: true,
        core: { content: snap.content, ...(snap.questionFamilyId ? { questionFamilyId: snap.questionFamilyId } : {}) },
      })
    } catch (error) {
      if (error instanceof AppError && error.code === 'QUESTION_NOT_ADMITTED') continue
      throw error
    }
  }

  // Tier 2: all remaining valid choice questions from every student ExerciseSet.
  for (const [setId, set] of sets) {
    for (const question of set.questions) {
      if (question.type !== 'choice') continue
      if (seen.has(question.id)) continue
      if (heldOutQuestions.has(question.id) && question.id !== requested) continue
      if (fixedQuestions.has(question.id)) continue // Tampered/mismatched curated item stays blocked.
      try {
        const snap = releasedSnapshot(choiceSnapshot(question), setId, question.difficulty)
        seen.add(question.id)
        result.push({
          questionId: question.id,
          exerciseSetId: setId,
          setTitle: set.title,
          difficulty: snap.difficulty!,
          topic: question.topic,
          ...(question.chapter ? { chapter: question.chapter } : {}),
          ...(snap.knowledgeNodeId ? { knowledgeNodeId: snap.knowledgeNodeId } : {}),
          ...(snap.image ? { image: snap.image } : {}),
          ...(snap.imageDescription ? { imageDescription: snap.imageDescription } : {}),
          hasHints: snap.hints.length > 0,
          curated: false,
          core: { content: snap.content, ...(snap.questionFamilyId ? { questionFamilyId: snap.questionFamilyId } : {}) },
        })
      } catch (error) {
        if (error instanceof AppError && error.code === 'QUESTION_NOT_ADMITTED') continue
        throw error
      }
    }
  }

  return result
}

export async function findQuestionForStart(
  db: StudentPrisma,
  studentId: string,
  questionId: string,
): Promise<{ exerciseSetId: string; rawDifficulty?: number }> {
  const curated = fixedQuestions.get(questionId)
  if (curated) {
    return { exerciseSetId: curated.exerciseSetId, rawDifficulty: curated.difficulty }
  }
  const rows = await db.exerciseSet.findMany({
    where: { studentId },
    orderBy: { id: 'asc' },
    select: { id: true, payload: true },
  })
  for (const row of rows) {
    const parsed = exerciseSetSchema.safeParse(row.payload)
    if (!parsed.success) continue
    const found = parsed.data.questions.find(q => q.id === questionId)
    if (!found) continue
    if (found.type !== 'choice') {
      throw new AppError('Only choice questions are supported for tutoring currently', 422, 'QUESTION_TYPE_UNSUPPORTED')
    }
    return { exerciseSetId: row.id, rawDifficulty: found.difficulty }
  }
  throw new AppError('Question not found', 422, 'QUESTION_NOT_ADMITTED')
}

export async function availableMasteryQuestions(db: StudentPrisma, studentId: string) {
  const registered = new Set(masteryItems.map(item => item.questionId))
  const catalogue = publishedQuestions.filter(item => registered.has(item.questionId))
  const rows = await db.exerciseSet.findMany({
    where: { studentId, id: { in: catalogue.map(item => item.exerciseSetId) } },
    select: { id: true, payload: true },
  })
  const sets = new Map(rows.map(row => [row.id, exerciseSetSchema.safeParse(row.payload)]))
  return catalogue.filter(item => {
    const set = sets.get(item.exerciseSetId)
    const question = set?.success && set.data.questions.find(question => question.id === item.questionId)
    if (!question || question.type !== 'choice') return false
    try {
      releasedSnapshot(choiceSnapshot(question), item.exerciseSetId, question.difficulty)
      return true
    } catch (error) {
      if (error instanceof AppError && error.code === 'QUESTION_NOT_ADMITTED') return false
      throw error
    }
  })
}
