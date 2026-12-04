import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { buildApp } from '../../src/app.js'
import { parseEnv } from '../../src/config/env.js'
import { exerciseSetSchema } from '../../src/contracts/student-contracts.js'
import { toInputJson } from '../../src/db/json.js'
import type { LearningCommand } from '../../src/modules/learning-evidence/contracts.js'
import { LearningEvidenceService } from '../../src/modules/learning-evidence/service.js'
import { normalizeSet } from '../../prisma/import-questions.js'
import { createStudentSeedData, seedStudentData } from '../../prisma/seed-data.js'
import { createLearningTestPrisma, learningTestUrl } from '../helpers/learning-postgres.js'

const setId = 'electric-force-practice-v1'
const negativeCharge = 'drill-ef-direction-02'
const electronBeam = 'q-9702-12-2010-mj-27'
const bankSetIds = ['drill-electric-force-direction', 'bank-9702-12-2010-mj']
const actor = 'practice-' + randomUUID()
const otherActor = 'practice-' + randomUUID()
const origin = process.env.NOME_TEST_AGENT_URL
if (!origin || !['127.0.0.1', 'localhost'].includes(new URL(origin).hostname)) {
  throw new Error('Run these tests against the isolated tutor harness')
}
const db = createLearningTestPrisma()

function appFor(studentId: string) {
  return buildApp({
    prisma: db,
    env: parseEnv({
      NODE_ENV: 'test',
      DATABASE_URL: learningTestUrl(),
      STUDENT_ID: studentId,
      LOG_LEVEL: 'silent',
      TUTOR_ENABLED: 'true',
      LEARNING_FACTS_ENABLED: 'true',
      LEARNING_FACT_TOKEN: process.env.NOME_TEST_FACT_TOKEN,
      AGENT_BASE_URL: origin,
    }),
  })
}

const app = appFor(actor)
const otherApp = appFor(otherActor)
const practicesPath = '/api/tutor/practices'

interface PracticeQuestion {
  number: number
  questionId: string
  episodeId: string
  contentVersion: string
}
interface Practice {
  practiceId: string
  setId: string
  manifestVersion: string
  questions: PracticeQuestion[]
  submission: unknown
}
interface ActionReceipt {
  seq: number
}
interface ObservationState {
  synchronized: boolean
  state: { observations: { episode_id: string; original_status: string }[] }
}

async function request<T = unknown>(path: string, body?: unknown, requester = app) {
  const response = await requester.inject({
    method: body === undefined ? 'GET' : 'POST',
    url: path,
    ...(body === undefined ? {} : { payload: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
  })
  return { status: response.statusCode, ...response.json<{ data: T; code?: string }>() }
}

async function start(commandId = randomUUID()) {
  const response = await request<Practice>(practicesPath, { commandId, setId })
  expect(response.status).toBe(200)
  return response.data
}

type CommandBody = { type: 'help'; level: number } | { type: 'attempt'; selectedIndex: number } | { type: 'settle' }

async function act(question: PracticeQuestion, expectedSeq: number, body: CommandBody) {
  const command: LearningCommand = { ...body, commandId: randomUUID(), expectedSeq, contentVersion: question.contentVersion }
  const result = await request<ActionReceipt>(`/api/tutor/episodes/${question.episodeId}/commands`, command)
  expect(result.status).toBe(200)
  return result.data
}

function identity({ number, questionId, episodeId, contentVersion }: PracticeQuestion) {
  return { number, questionId, episodeId, contentVersion }
}

async function factCounts() {
  const where = { studentId: actor }
  return {
    learningActions: await db.learningAction.count({ where }),
    outboxEvents: await db.outboxEvent.count({ where }),
    tutorOperations: await db.tutorOperation.count({ where }),
  }
}

beforeAll(async () => {
  await seedStudentData(db, createStudentSeedData(actor))
  await seedStudentData(db, createStudentSeedData(otherActor))
  const filenames = ['question-bank-electric-fields-foundation.v1.json', 'question-bank-9702-12-2010-mj.v2.json']
  for (const filename of filenames) {
    const raw = JSON.parse(readFileSync(new URL('../../prisma/' + filename, import.meta.url), 'utf8'))
    for (const input of raw.exerciseSets) {
      if (!bankSetIds.includes(input.id)) continue
      const set = normalizeSet(input, 'AS Physics')
      await db.exerciseSet.create({ data: { studentId: actor, id: set.id!, kind: 'bank', payload: toInputJson(set) } })
    }
  }
})

afterAll(async () => {
  await app.close()
  await otherApp.close()
  await db.$disconnect()
})

describe('Complete practice with published questions and real PostgreSQL', () => {
  it('creates one ordered practice from two source sets and keeps legacy single-question practices separate', async () => {
    const learning = new LearningEvidenceService(db, actor)
    const legacy = await learning.startPractice({ exerciseSetId: bankSetIds[0]!, commandId: randomUUID() })
    expect(await request(`${practicesPath}/${legacy.practiceId}`)).toMatchObject({ status: 404 })

    const commandId = randomUUID()
    const [first, replay] = await Promise.all([start(commandId), start(commandId)])
    expect(first).toEqual(replay)
    expect(first).toMatchObject({ setId, status: 'open', questionCount: 2, answeredCount: 0, settledCount: 0, submission: null })
    expect(first.questions).toMatchObject([
      { number: 1, questionId: negativeCharge, difficulty: 1, attemptCount: 0, helpCount: 0, status: 'open' },
      { number: 2, questionId: electronBeam, difficulty: 2, attemptCount: 0, helpCount: 0, status: 'open' },
    ])
    expect(new Set(first.questions.map(question => question.episodeId)).size).toBe(2)
    expect(await db.learningPractice.count({ where: { studentId: actor, commandId } })).toBe(1)
    expect(await db.learningEpisode.count({ where: { studentId: actor, practiceId: first.practiceId } })).toBe(2)
    const restored = await request(`${practicesPath}/${first.practiceId}`)
    expect(restored).toMatchObject({ status: 200, data: first })
    expect(JSON.stringify(restored.data)).not.toMatch(/correctIndex|markScheme|"hints":/)
    expect(await request(practicesPath)).toMatchObject({ status: 200, data: {
      available: { setId, questionCount: 2 },
      practices: [{ practiceId: first.practiceId, status: 'open', submittedAt: null }],
    } })
  })

  it('blocks incomplete submission, then saves one receipt without adding practice-level learning evidence', async () => {
    const practice = await start()
    const assisted = practice.questions[0]!
    const incorrect = practice.questions[1]!
    const path = `${practicesPath}/${practice.practiceId}/submit`
    const body = { commandId: randomUUID(), manifestVersion: practice.manifestVersion }
    expect(await request(path, body)).toMatchObject({ status: 409 })
    expect(await request(path, { ...body, manifestVersion: '0'.repeat(64) })).toMatchObject({ status: 409 })
    const hint = await act(assisted, 0, { type: 'help', level: 1 })
    const correct = await act(assisted, hint.seq, { type: 'attempt', selectedIndex: 0 })
    const firstSettlement = await act(assisted, correct.seq, { type: 'settle' })
    const wrong = await act(incorrect, 0, { type: 'attempt', selectedIndex: 2 })
    expect(await request(path, body)).toMatchObject({ status: 409 })
    expect(await request(`${practicesPath}/${practice.practiceId}`)).toMatchObject({ status: 200, data: {
      answeredCount: 2, settledCount: 1, status: 'open', submission: null,
      questions: [
        { episodeId: assisted.episodeId, status: 'settled', attemptCount: 1, helpCount: 1 },
        { episodeId: incorrect.episodeId, status: 'open', attemptCount: 1, helpCount: 0 },
      ],
    } })
    const secondSettlement = await act(incorrect, wrong.seq, { type: 'settle' })
    const counts = await factCounts()
    const [first, concurrent] = await Promise.all([
      request<Practice>(path, body),
      request<Practice>(path, { ...body, commandId: randomUUID() }),
    ])
    expect(first.status).toBe(200)
    expect(concurrent.status).toBe(200)
    expect(concurrent.data.submission).toEqual(first.data.submission)
    expect(first.data).toMatchObject({
      practiceId: practice.practiceId, status: 'submitted', answeredCount: 2, settledCount: 2,
      submission: {
        submissionVersion: expect.any(String), submittedAt: expect.any(String),
        questions: [
          { ...identity(assisted), throughSeq: firstSettlement.seq, selectedIndex: 0, verdict: 'correct',
            assistance: 'help_available', attemptCount: 1, helpCount: 1 },
          { ...identity(incorrect), throughSeq: secondSettlement.seq, selectedIndex: 2, verdict: 'incorrect',
            assistance: 'none_recorded', attemptCount: 1, helpCount: 0 },
        ],
      },
    })
    expect((await request(path, body)).data).toEqual(first.data)
    expect((await request(`${practicesPath}/${practice.practiceId}`)).data).toEqual(first.data)
    expect(await factCounts()).toEqual(counts)
    expect(counts.tutorOperations).toBe(0)
    expect(await request(path, { ...body, manifestVersion: '0'.repeat(64) })).toMatchObject({ status: 409 })
    expect(await request(`/api/tutor/episodes/${incorrect.episodeId}/commands`, {
      type: 'attempt', selectedIndex: 3, commandId: randomUUID(),
      expectedSeq: secondSettlement.seq, contentVersion: incorrect.contentVersion,
    })).toMatchObject({ status: 409, code: 'EPISODE_SETTLED' })
    expect((await request(`${practicesPath}/${practice.practiceId}`)).data).toEqual(first.data)

    // The existing outbox still projects the single-question settlements.
    // Submitting the practice does not create a second set of observations.
    let synchronized = false
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await app.outboxDispatcher.dispatchOnce()
      const result = await request<ObservationState>(`/api/tutor/episodes/${incorrect.episodeId}/state`)
      expect(result.status).toBe(200)
      if (result.data.synchronized && result.data.state.observations.some(item => item.episode_id === assisted.episodeId)) {
        const observations = result.data.state.observations
        expect(observations.filter(item => item.episode_id === assisted.episodeId))
          .toMatchObject([{ episode_id: assisted.episodeId, original_status: 'assisted_success' }])
        expect(observations.filter(item => item.episode_id === incorrect.episodeId))
          .toMatchObject([{ episode_id: incorrect.episodeId, original_status: 'incorrect_observed' }])
        synchronized = true
        break
      }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    expect(synchronized).toBe(true)
  })

  it('keeps another student from reading, submitting or opening any part of the practice', async () => {
    const practice = await start()
    expect(await request(`${practicesPath}/${practice.practiceId}`, undefined, otherApp)).toMatchObject({ status: 404 })
    expect(await request(`${practicesPath}/${practice.practiceId}/submit`, {
      commandId: randomUUID(), manifestVersion: practice.manifestVersion,
    }, otherApp)).toMatchObject({ status: 404 })
    expect(await request(`/api/tutor/episodes/${practice.questions[0]!.episodeId}`, undefined, otherApp)).toMatchObject({ status: 404 })
    expect(await request(practicesPath, undefined, otherApp))
      .toMatchObject({ status: 200, data: { available: null, practices: [] } })
  })

  it('freezes both question snapshots at practice start and rejects new starts against an edited draft', async () => {
    const commandId = randomUUID()
    const practice = await start(commandId)
    const question = practice.questions[1]!
    const episodePath = `/api/tutor/episodes/${question.episodeId}`
    const original = await request(episodePath)
    expect(original).toMatchObject({ status: 200, data: { practiceId: practice.practiceId, practiceSetId: setId } })
    const key = { studentId_id: { studentId: actor, id: bankSetIds[1]! } }
    const bank = await db.exerciseSet.findUniqueOrThrow({ where: key })
    const source = exerciseSetSchema.parse(bank.payload)
    const draft = { ...source, questions: source.questions.map(item => item.id === electronBeam
      ? { ...item, content: item.content + ' (unpublished edit)' } : item) }
    await db.exerciseSet.update({ where: key, data: { payload: toInputJson(draft) } })
    try {
      expect(await start(commandId)).toEqual(practice)
      expect(await request(episodePath)).toEqual(original)
      expect(await request(practicesPath)).toMatchObject({ status: 200, data: {
        available: null,
        practices: expect.arrayContaining([expect.objectContaining({ practiceId: practice.practiceId, status: 'open' })]),
      } })
      const before = await db.learningPractice.count({ where: { studentId: actor } })
      expect(await request(practicesPath, { commandId: randomUUID(), setId })).toMatchObject({ status: 409 })
      expect(await db.learningPractice.count({ where: { studentId: actor } })).toBe(before)
      expect(await act(question, 0, { type: 'attempt', selectedIndex: 3 })).toMatchObject({
        event: { contentVersion: question.contentVersion, payload: { verdict: 'correct' } },
      })
    } finally {
      await db.exerciseSet.update({ where: key, data: { payload: toInputJson(source) } })
    }
  })

  it('lists and starts any ExerciseSet dynamically, including non-curated bank questions with images', async () => {
    const listed = await request<{ availableSets: { setId: string; questionCount: number; imageCount: number }[] }>(practicesPath)
    expect(listed.status).toBe(200)
    expect(listed.data.availableSets.map(s => s.setId)).toEqual(expect.arrayContaining([
      setId,
      'drill-electric-force-direction',
      'bank-9702-12-2010-mj',
    ]))
    const fullPaper = listed.data.availableSets.find(s => s.setId === 'bank-9702-12-2010-mj')!
    expect(fullPaper.questionCount).toBe(40)
    expect(fullPaper.imageCount).toBeGreaterThan(15)

    const opened = await request<Practice>(practicesPath, { commandId: randomUUID(), setId: 'drill-electric-force-direction' })
    expect(opened.status).toBe(200)
    expect(opened.data.questions.length).toBe(4)
    expect(opened.data.setId).toBe('drill-electric-force-direction')
    expect(await request(practicesPath, { commandId: randomUUID(), setId: 'non-existent-set' }))
      .toMatchObject({ status: 404, code: 'PRACTICE_SET_NOT_FOUND' })
  })
})
