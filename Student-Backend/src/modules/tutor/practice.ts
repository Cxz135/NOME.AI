import { randomUUID } from 'node:crypto'
import { AppError } from '../../common/errors/app-error.js'
import { exerciseSetSchema } from '../../contracts/student-contracts.js'
import type { StudentPrisma } from '../../db/client.js'
import { toInputJson } from '../../db/json.js'
import { Prisma, type LearningPractice } from '../../generated/prisma/client.js'
import { choiceSnapshotSchema, learningFactSchema, type ChoiceSnapshot } from '../learning-evidence/contracts.js'
import { choiceSnapshot, digest } from '../learning-evidence/service.js'
import { heldOutQuestions, publishedQuestions, releasedSnapshot } from './admission.js'
import {
  practiceManifestSchema, practiceSubmissionSchema, startSetSchema, submitSetSchema,
  type PracticeManifest, type PracticeSubmission,
} from './practice-contracts.js'

// Curated quick warm-up set spanning two reviewed sources (kept alongside all dynamic ExerciseSets).
const curatedQuestionIds = ['drill-ef-direction-02', 'q-9702-12-2010-mj-27']
const curatedSet = {
  setId: 'electric-force-practice-v1',
  title: '电场与电荷受力方向',
  questionCount: curatedQuestionIds.length,
}

export interface AvailablePracticeSet {
  setId: string
  title: string
  questionCount: number
  imageCount: number
  category: 'curated' | 'topic' | 'paper'
}

const includeEvidence = {
  episodes: { include: { actions: { orderBy: { seq: 'asc' }, select: { fact: true } } } },
} satisfies Prisma.LearningPracticeInclude

function reject(code: string, status = 409): never {
  throw new AppError(code, status, code)
}

function manifestOf(row: LearningPractice): PracticeManifest {
  if (row.manifest === null) reject('PRACTICE_NOT_FOUND', 404)
  const result = practiceManifestSchema.safeParse(row.manifest)
  if (!result.success || result.data.setId !== row.exerciseSetId) reject('PRACTICE_MANIFEST_CORRUPT', 500)
  return result.data
}

function submissionOf(row: LearningPractice, manifest: PracticeManifest): PracticeSubmission | null {
  if (row.submission === null) return null
  const parsed = practiceSubmissionSchema.safeParse(row.submission)
  if (!parsed.success) reject('PRACTICE_SUBMISSION_CORRUPT', 500)
  const { submissionVersion, ...body } = parsed.data
  if (body.manifestVersion !== digest(manifest) || submissionVersion !== digest({ practiceId: row.id, ...body }))
    reject('PRACTICE_SUBMISSION_CORRUPT', 500)
  return parsed.data
}

function overview(row: LearningPractice, manifest: PracticeManifest, submission: PracticeSubmission | null,
  progress: { answeredCount: number; settledCount: number }) {
  return {
    practiceId: row.id,
    setId: manifest.setId,
    title: manifest.title,
    status: submission ? 'submitted' as const : 'open' as const,
    createdAt: row.createdAt.toISOString(),
    submittedAt: submission?.submittedAt ?? null,
    questionCount: manifest.questions.length,
    ...progress,
  }
}

type PracticeRow = Prisma.LearningPracticeGetPayload<{ include: typeof includeEvidence }>

function readQuestions(row: PracticeRow, manifest: PracticeManifest) {
  if (row.episodes.length !== manifest.questions.length) reject('PRACTICE_MEMBERS_CORRUPT', 500)
  const episodes = new Map(row.episodes.map(episode => [episode.id, episode]))
  return manifest.questions.map(member => {
    const episode = episodes.get(member.episodeId)
    if (!episode || episode.questionId !== member.questionId || episode.contentVersion !== member.contentVersion)
      reject('PRACTICE_MEMBERS_CORRUPT', 500)
    const snapshot = choiceSnapshotSchema.parse(episode.snapshot)
    if (snapshot.id !== episode.questionId || digest(snapshot) !== episode.contentVersion)
      reject('SNAPSHOT_CORRUPT', 500)
    const facts = episode.actions.map(action => learningFactSchema.parse(action.fact))
    if (facts.length !== episode.seq || facts.some((fact, index) =>
      fact.seq !== index + 1 || fact.studentId !== row.studentId || fact.practiceId !== row.id
      || fact.episodeId !== episode.id || fact.questionId !== member.questionId
      || fact.contentVersion !== member.contentVersion))
      reject('FACT_STREAM_CORRUPT', 500)

    const attempts = facts.flatMap(fact => fact.payload.type === 'attempt.recorded' ? [fact.payload] : [])
    const helpCount = facts.filter(fact => fact.payload.type === 'help.released' || fact.payload.type === 'tutor_help.released').length
    const last = facts.at(-1)
    return {
      view: {
        ...member,
        title: snapshot.content,
        difficulty: snapshot.difficulty,
        ...(snapshot.image ? { image: snapshot.image } : {}),
        ...(snapshot.imageDescription ? { imageDescription: snapshot.imageDescription } : {}),
        attemptCount: attempts.length,
        helpCount,
        status: episode.status,
      },
      attempt: attempts.at(-1),
      settlement: last?.payload.type === 'episode.settled' ? last : undefined,
    }
  })
}

function detail(row: PracticeRow) {
  const manifest = manifestOf(row)
  const submission = submissionOf(row, manifest)
  const questions = readQuestions(row, manifest).map(question => question.view)
  return {
    ...overview(row, manifest, submission, {
      answeredCount: questions.filter(question => question.attemptCount > 0).length,
      settledCount: questions.filter(question => question.status === 'settled').length,
    }),
    manifestVersion: digest(manifest),
    questions,
    submission: submission && {
      submissionVersion: submission.submissionVersion,
      submittedAt: submission.submittedAt,
      questions: submission.questions,
    },
  }
}

export class PracticeApplication {
  constructor(private db: StudentPrisma, private studentId: string) {}

  private load(db: Prisma.TransactionClient, id: string) {
    return db.learningPractice.findUnique({
      where: { studentId_id: { studentId: this.studentId, id } },
      include: includeEvidence,
    })
  }

  async chatReference(db: Prisma.TransactionClient, id: string, submissionVersion: string) {
    const row = await db.learningPractice.findUnique({
      where: { studentId_id: { studentId: this.studentId, id } },
    })
    if (!row) reject('PRACTICE_NOT_FOUND', 404)
    const manifest = manifestOf(row)
    const submission = submissionOf(row, manifest)
    if (!submission) reject('PRACTICE_NOT_SUBMITTED')
    if (submission.submissionVersion !== submissionVersion) reject('PRACTICE_VERSION_CONFLICT')
    return {
      practiceId: id,
      submissionVersion,
      title: manifest.title,
      submittedAt: submission.submittedAt,
      questionCount: manifest.questions.length,
      questions: submission.questions,
    }
  }

  async chatEvidence(db: Prisma.TransactionClient, id: string, submissionVersion: string) {
    const reference = await this.chatReference(db, id, submissionVersion)
    const episodes = await db.learningEpisode.findMany({
      where: { studentId: this.studentId, practiceId: id },
    })
    const byId = new Map(episodes.map(episode => [episode.id, episode]))
    const questions = reference.questions.map(({ questionId, ...item }) => {
      const episode = byId.get(item.episodeId)
      if (!episode || episode.questionId !== questionId || episode.contentVersion !== item.contentVersion
          || episode.seq !== item.throughSeq || episode.status !== 'settled')
        reject('PRACTICE_MEMBERS_CORRUPT', 500)
      const question = choiceSnapshotSchema.parse(episode.snapshot)
      if (digest(question) !== item.contentVersion) reject('SNAPSHOT_CORRUPT', 500)
      return {
        ...item, title: question.content, options: question.options, correctIndex: question.correctIndex,
        ...(question.imageDescription && { imageDescription: question.imageDescription }),
      }
    })
    return { practiceId: id, submissionVersion, title: reference.title, questions }
  }

  private async draftCuratedQuestions(db: Prisma.TransactionClient): Promise<{ title: string; snapshots: ChoiceSnapshot[] }> {
    const specs = curatedQuestionIds.map(id => {
      const spec = publishedQuestions.find(question => question.questionId === id)
      if (!spec) reject('PRACTICE_SET_UNAVAILABLE')
      return spec
    })
    const rows = await db.exerciseSet.findMany({
      where: { studentId: this.studentId, id: { in: specs.map(spec => spec.exerciseSetId) } },
    })
    const sets = new Map(rows.map(row => [row.id, exerciseSetSchema.parse(row.payload)]))
    const snapshots = specs.map(spec => {
      const question = sets.get(spec.exerciseSetId)?.questions.find(question => question.id === spec.questionId)
      if (!question || question.type !== 'choice') reject('PRACTICE_SET_UNAVAILABLE')
      try {
        return releasedSnapshot(choiceSnapshot(question), spec.exerciseSetId, question.difficulty)
      } catch (error) {
        if (error instanceof AppError && error.code === 'QUESTION_NOT_ADMITTED') reject('PRACTICE_SET_UNAVAILABLE')
        throw error
      }
    })
    return { title: curatedSet.title, snapshots }
  }

  private extractSetSnapshots(setId: string, rawPayload: unknown): { title: string; snapshots: ChoiceSnapshot[] } | null {
    const parsed = exerciseSetSchema.safeParse(rawPayload)
    if (!parsed.success) return null
    const snapshots: ChoiceSnapshot[] = []
    for (const question of parsed.data.questions) {
      if (question.type !== 'choice') continue
      if (heldOutQuestions.has(question.id)) continue
      try {
        snapshots.push(releasedSnapshot(choiceSnapshot(question), setId, question.difficulty))
      } catch (error) {
        if (error instanceof AppError && error.code === 'QUESTION_NOT_ADMITTED') continue
        throw error
      }
    }
    return { title: parsed.data.title, snapshots }
  }

  private async draftQuestionsForSet(db: Prisma.TransactionClient, setId: string): Promise<{ title: string; snapshots: ChoiceSnapshot[] }> {
    if (setId === curatedSet.setId) {
      return this.draftCuratedQuestions(db)
    }
    const row = await db.exerciseSet.findUnique({
      where: { studentId_id: { studentId: this.studentId, id: setId } },
    })
    if (!row) reject('PRACTICE_SET_NOT_FOUND', 404)
    const extracted = this.extractSetSnapshots(row.id, row.payload)
    if (!extracted || extracted.snapshots.length === 0) reject('PRACTICE_SET_UNAVAILABLE')
    return extracted
  }

  async list() {
    const db = this.db
    const [curatedDraft, setRows, rows] = await Promise.all([
      this.draftCuratedQuestions(db).catch(error => {
        if (error instanceof AppError && error.code === 'PRACTICE_SET_UNAVAILABLE') return null
        throw error
      }),
      db.exerciseSet.findMany({
        where: { studentId: this.studentId },
        orderBy: { id: 'asc' },
        select: { id: true, payload: true },
      }),
      db.learningPractice.findMany({
        where: { studentId: this.studentId, manifest: { not: Prisma.DbNull } },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        include: {
          episodes: {
            select: {
              status: true,
              actions: {
                where: { fact: { path: ['payload', 'type'], equals: 'attempt.recorded' } },
                take: 1,
                select: { seq: true },
              },
            },
          },
        },
      }),
    ])

    const availableSets: AvailablePracticeSet[] = []
    if (curatedDraft) {
      availableSets.push({
        setId: curatedSet.setId,
        title: curatedSet.title,
        questionCount: curatedDraft.snapshots.length,
        imageCount: curatedDraft.snapshots.filter(q => Boolean(q.image)).length,
        category: 'curated',
      })
    }
    for (const row of setRows) {
      const extracted = this.extractSetSnapshots(row.id, row.payload)
      if (!extracted || extracted.snapshots.length === 0) continue
      availableSets.push({
        setId: row.id,
        title: extracted.title,
        questionCount: extracted.snapshots.length,
        imageCount: extracted.snapshots.filter(q => Boolean(q.image)).length,
        category: extracted.snapshots.length >= 25 ? 'paper' : 'topic',
      })
    }

    return {
      available: curatedDraft ? curatedSet : null,
      availableSets,
      practices: rows.map(row => {
        const manifest = manifestOf(row)
        return overview(row, manifest, submissionOf(row, manifest), {
          answeredCount: row.episodes.filter(episode => episode.actions.length > 0).length,
          settledCount: row.episodes.filter(episode => episode.status === 'settled').length,
        })
      }),
    }
  }

  async start(raw: unknown) {
    const input = startSetSchema.parse(raw)
    const requestHash = digest({ entry: 'practice_set', ...input })
    const where = { studentId_commandId: { studentId: this.studentId, commandId: input.commandId } }
    const replay = async (db: Prisma.TransactionClient) => {
      const prior = await db.learningPractice.findUnique({ where, include: includeEvidence })
      if (!prior) return null
      if (prior.requestHash !== requestHash) reject('COMMAND_CONFLICT')
      return detail(prior)
    }
    try {
      return await this.db.$transaction(async tx => {
        const saved = await replay(tx)
        if (saved) return saved

        // The entire roster is frozen before the first episode is presented.
        const { title, snapshots } = await this.draftQuestionsForSet(tx, input.setId)
        const id = randomUUID()
        const questions = snapshots.map((snapshot, index) => ({
          number: index + 1, questionId: snapshot.id, episodeId: randomUUID(), contentVersion: digest(snapshot),
        }))
        const manifest = practiceManifestSchema.parse({
          schemaVersion: 1, setId: input.setId, title, questions,
        })
        await tx.learningPractice.create({ data: {
          id, studentId: this.studentId, commandId: input.commandId,
          requestHash, exerciseSetId: input.setId, manifest: toInputJson(manifest),
        } })
        await tx.learningEpisode.createMany({ data: questions.map((member, index) => ({
          id: member.episodeId, practiceId: id, studentId: this.studentId, questionId: member.questionId,
          contentVersion: member.contentVersion, snapshot: toInputJson(snapshots[index]),
        })) })
        const created = await this.load(tx, id)
        if (!created) reject('PRACTICE_NOT_FOUND', 404)
        return detail(created)
      })
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return this.db.$transaction(async tx => {
          const saved = await replay(tx)
          if (saved) return saved
          throw error
        }, { isolationLevel: 'RepeatableRead' })
      }
      throw error
    }
  }

  async get(id: string) {
    return this.db.$transaction(async tx => {
      const row = await this.load(tx, id)
      if (!row) reject('PRACTICE_NOT_FOUND', 404)
      return detail(row)
    }, { isolationLevel: 'RepeatableRead' })
  }

  async submit(id: string, raw: unknown) {
    const input = submitSetSchema.parse(raw)
    return this.db.$transaction(async tx => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "LearningPractice" WHERE id = ${id} AND "studentId" = ${this.studentId} FOR UPDATE`
      if (!locked.length) reject('PRACTICE_NOT_FOUND', 404)
      // Serialize submission with episode writes. Read Committed lets a second
      // submitter see the receipt saved by the holder of the practice lock.
      await tx.$queryRaw`
        SELECT id FROM "LearningEpisode" WHERE "practiceId" = ${id} AND "studentId" = ${this.studentId}
        ORDER BY id FOR UPDATE`
      const row = await this.load(tx, id)
      if (!row) reject('PRACTICE_NOT_FOUND', 404)
      const manifest = manifestOf(row)
      if (input.manifestVersion !== digest(manifest)) reject('PRACTICE_VERSION_CONFLICT')
      if (row.submission !== null) return detail(row)

      const questions = readQuestions(row, manifest).map(({ view, attempt, settlement }) => {
        // Finalized episodes are immutable, so an in-flight command cannot change this receipt.
        if (view.status !== 'settled' || !attempt || settlement?.payload.type !== 'episode.settled')
          reject('PRACTICE_INCOMPLETE')
        const saved = settlement.payload
        if (saved.attemptCount !== view.attemptCount || saved.helpCount !== view.helpCount
          || saved.latestVerdict !== attempt.verdict || saved.latestAssistance !== attempt.assistance)
          reject('FACT_STREAM_CORRUPT', 500)
        const { number, episodeId, questionId, contentVersion } = view
        return {
          number, episodeId, questionId, contentVersion,
          throughSeq: settlement.seq, selectedIndex: attempt.selectedIndex,
          verdict: saved.latestVerdict, assistance: saved.latestAssistance,
          attemptCount: saved.attemptCount, helpCount: saved.helpCount,
        }
      })
      const body = { ...input, submittedAt: new Date().toISOString(), questions }
      const submission = practiceSubmissionSchema.parse({
        ...body, submissionVersion: digest({ practiceId: id, ...body }),
      })
      await tx.learningPractice.update({ where: { id }, data: { submission: toInputJson(submission) } })
      return detail({ ...row, submission })
    })
  }
}
