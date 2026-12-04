import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, expect, it } from 'vitest'

import { normalizeSet } from '../../prisma/import-questions.js'
import { createStudentSeedData, seedStudentData } from '../../prisma/seed-data.js'
import { buildApp } from '../../src/app.js'
import { parseEnv } from '../../src/config/env.js'
import { toInputJson } from '../../src/db/json.js'
import { createLearningTestPrisma, learningTestUrl } from '../helpers/learning-postgres.js'

const db = createLearningTestPrisma()
const studentId = 'mastery-' + randomUUID()
const origin = process.env.NOME_TEST_AGENT_URL
if (!origin || !['127.0.0.1', 'localhost'].includes(new URL(origin).hostname)) {
  throw new Error('Run against the isolated Tutor harness')
}
const app = buildApp({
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

const base = '/api/tutor'
const nodeId = 'determine-electric-force-direction'
const assessmentIds = [
  'assess-ef-direction-equilibrium-v1',
  'assess-ef-direction-components-v1',
  'assess-ef-direction-double-reversal-v1',
]
const probeId = 'probe-ef-direction-velocity-v1'
const prerequisiteId = 'probe-ef-strength-positive-test-v1'
const diagramTarget = 'determine-force-direction-from-field-lines'
const diagramPrerequisite = 'read-electric-field-line-direction'
const diagramAssessment = 'assess-ef-line-force-negative-v1'
const diagramShortQuestion = 'probe-ef-line-tangent-v1'
const diagramRetest = 'probe-ef-line-force-acceleration-v1'
const bankSets = ['electric-direction-assessment', 'electric-field-definition-probes', 'electric-field-line-diagnosis'].map(name => {
  const bank = JSON.parse(readFileSync(
    new URL(`../../prisma/question-bank-${name}.v1.json`, import.meta.url), 'utf8',
  ))
  return normalizeSet(bank.exerciseSets[0], bank.subject)
})

interface PathPlan {
  status: string
  plan_version: string
  target_view_version: string | null
  edges: { id: string; source: string; target: string; source_ids: string[] }[]
  recommendation: { action: string; node_id: string; question_id: string | null }
}

interface ChapterMap {
  release: { release_version: string }
  nodes: { id: string; expression: string | null; mastery_level: string }[]
  edges: { source: string; target: string; type: string }[]
}

interface Episode {
  episodeId: string
  contentVersion: string
  question: { difficulty: number; availableHintLevels: number[] }
}
interface LearnerView {
  view_version: string
  mastery: {
    level: string
    score: number | null
    confidence: string
    reason_codes: string[]
    evidence_episode_ids: string[]
    next_probe_question_id: string | null
  }
  preferences: { diagram_first: boolean }
}
interface Turn {
  id: string
  status: string
  memorySaved?: boolean
  answer?: {
    content: string
    memoryDraft?: { kind: string; quote: string; node_id?: string }
    memoryRefs?: { nodeId: string; viewVersion: string }[]
    learningPath?: PathPlan
  }
}
interface Chat {
  conversationId: string
  turns: Turn[]
}

async function request<T = unknown>(path: string, body?: unknown) {
  const response = await app.inject({
    method: body === undefined ? 'GET' : 'POST',
    url: path,
    ...(body === undefined ? {} : {
      headers: { 'Content-Type': 'application/json' },
      payload: JSON.stringify(body),
    }),
  })
  const envelope = response.json<{ data: T; code?: string }>()
  return { status: response.statusCode, ...envelope }
}

async function independentCorrect(questionId: string) {
  const source = bankSets.flatMap(set => set.questions).find(question => question.id === questionId)
  if (!source || source.correctIndex === undefined) throw new Error('Missing reviewed question')
  const started = await request<Episode>(`${base}/episodes`, { commandId: randomUUID(), questionId })
  expect(started.status).toBe(200)
  const { episodeId, contentVersion, question } = started.data
  expect(question).toMatchObject({ difficulty: 2, availableHintLevels: [1, 2] })
  expect(question).not.toHaveProperty('correctIndex')
  expect(question).not.toHaveProperty('hints')
  const path = `${base}/episodes/${episodeId}/commands`
  const attempt = await request<{ seq: number }>(path, {
    commandId: randomUUID(), expectedSeq: 0, type: 'attempt',
    selectedIndex: source.correctIndex, contentVersion,
  })
  expect(attempt.status).toBe(200)
  expect(await request(path, {
    commandId: randomUUID(), expectedSeq: attempt.data.seq, type: 'settle', contentVersion,
  })).toMatchObject({ status: 200 })
  return episodeId
}

async function view(episodeId: string) {
  for (let i = 0; i < 80; i += 1) {
    await app.outboxDispatcher.dispatchOnce()
    const result = await request<{ synchronized: boolean; state: LearnerView }>(`${base}/episodes/${episodeId}/state`)
    expect(result.status).toBe(200)
    if (result.data.synchronized) return result.data.state
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('Learner facts did not synchronize')
}

async function chat() {
  const opened = await request<Chat>(`${base}/conversations`, { commandId: randomUUID() })
  expect(opened.status).toBe(200)
  return opened.data.conversationId
}

async function ask(id: string, message: string) {
  const root = `${base}/conversations/${id}/turns`
  const sent = await request<Chat>(root, { message, commandId: randomUUID() })
  expect(sent.status).toBe(200)
  const submitted = sent.data.turns.at(-1)!
  for (let i = 0; i < 80; i += 1) {
    const receipt = await request<Chat>(`${root}/${submitted.id}/reconcile`, {})
    expect(receipt.status).toBe(200)
    const turn = receipt.data.turns.find(item => item.id === submitted.id)!
    if (!['running', 'unknown'].includes(turn.status)) {
      expect(turn.status).toBe('completed')
      return turn
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('Tutor Chat did not finish')
}

beforeAll(async () => {
  await seedStudentData(db, createStudentSeedData(studentId))
  await db.exerciseSet.createMany({
    data: bankSets.slice(0, 2).map(set => ({ studentId, id: set.id!, kind: 'bank', payload: toInputJson(set) })),
  })
})

afterAll(async () => {
  await app.close()
  await db.$disconnect()
})

it('recommends a prerequisite and then the original retest from one graph-based plan', async () => {
  const catalogue = await request<{ questions: { id: string }[] }>(`${base}/catalog`)
  expect(catalogue.status).toBe(200)
  expect(catalogue.data.questions.map(item => item.id)).toEqual(assessmentIds)
  const library = await request<{ questions: { id: string }[] }[]>('/api/learning/library')
  expect(library.status).toBe(200)
  expect(library.data.flatMap(set => set.questions).map(item => item.id)).not.toContain(probeId)
  const targeted = await request<{ questions: { id: string }[] }>(`${base}/catalog?questionId=${probeId}`)
  expect(targeted.status).toBe(200)
  expect(targeted.data.questions.map(item => item.id)).toEqual([...assessmentIds, probeId])

  const first = await independentCorrect(assessmentIds[0]!)
  const repeat = await independentCorrect(assessmentIds[0]!)
  const second = await independentCorrect(assessmentIds[1]!)
  expect((await view(second)).mastery.level).not.toBe('proficient')
  const third = await independentCorrect(assessmentIds[2]!)
  const mastered = await view(third)
  expect(mastered.mastery).toMatchObject({
    level: 'proficient', score: 80, confidence: 'current', next_probe_question_id: null,
    evidence_episode_ids: expect.arrayContaining([first, second, third]),
  })
  expect(mastered.mastery.evidence_episode_ids).not.toContain(repeat)

  const firstChat = await chat()
  expect((await ask(firstChat, '电场力方向是怎么定义的？')).answer?.memoryDraft).toBeUndefined()
  expect((await view(third)).view_version).toBe(mastered.view_version)

  const concern = '我把电子速度方向当成受力方向了'
  const proposed = await ask(firstChat, concern)
  expect(proposed.answer?.memoryDraft).toMatchObject({ kind: 'verify', quote: concern, node_id: nodeId })
  expect((await view(third)).view_version).toBe(mastered.view_version)
  const path = `${base}/conversations/${firstChat}/turns/${proposed.id}/memory`
  const [confirmed, replayed] = await Promise.all([request(path, {}), request(path, {})])
  expect(confirmed.status).toBe(200)
  expect(replayed.status).toBe(200)
  expect((await request<Chat>(`${base}/conversations/${firstChat}`)).data.turns.find(item => item.id === proposed.id))
    .toMatchObject({ memorySaved: true })
  const verify = await view(third)
  expect(verify.mastery).toMatchObject({
    score: 80, confidence: 'verify', next_probe_question_id: probeId,
    reason_codes: expect.arrayContaining(['reported_concern']),
  })
  expect((await request(path, {})).status).toBe(200)
  expect((await view(third)).view_version).toBe(verify.view_version)

  const mapApi = `${base}/learning-path?nodeId=${nodeId}`
  const expectPrerequisite = {
    action: 'probe_prerequisite', node_id: 'electric-field-strength', question_id: prerequisiteId,
  }
  const graphPlan = await request<PathPlan>(mapApi)
  expect(graphPlan.status).toBe(200)
  expect(graphPlan.data).toMatchObject({
    status: 'ready', target_view_version: verify.view_version, recommendation: expectPrerequisite,
  })
  expect(graphPlan.data.edges.map(({ source, target }) => [source, target])).toEqual([
    ['electric-field-strength', nodeId],
  ])
  const reason = await ask(firstChat, '电场力方向下次练什么？')
  expect(reason.answer?.learningPath).toEqual(graphPlan.data)
  expect(reason.answer?.content).toContain('先确认电场方向')
  expect((await request(`${mapApi}&studentId=other`)).status).toBe(400)
  expect((await view(third)).view_version).toBe(verify.view_version)

  const prerequisite = await independentCorrect(prerequisiteId)
  await view(prerequisite)
  const returnToTarget = await request<PathPlan>(mapApi)
  expect(returnToTarget.data).toMatchObject({
    status: 'ready', target_view_version: verify.view_version,
    recommendation: { action: 'probe_target', node_id: nodeId, question_id: probeId },
  })
  expect(returnToTarget.data.plan_version).not.toBe(graphPlan.data.plan_version)

  const retest = await independentCorrect(probeId)
  expect((await view(retest)).mastery).toMatchObject({
    score: 80, confidence: 'current', next_probe_question_id: null,
    reason_codes: expect.arrayContaining(['verification_passed']),
  })
  expect((await request<PathPlan>(mapApi)).data.recommendation.action).toBe('not_needed')

  const preference = '以后先让我画图，再给公式。'
  const draft = await ask(firstChat, preference)
  expect(draft.answer?.memoryDraft).toMatchObject({ kind: 'diagram_first', quote: '以后先让我画图' })
  expect((await view(retest)).preferences.diagram_first).toBe(false)
  expect(await request(`${base}/conversations/${firstChat}/turns/${draft.id}/memory`, {}))
    .toMatchObject({ status: 200 })
  const personalized = await view(retest)
  expect(personalized.preferences.diagram_first).toBe(true)
  const newChat = await chat()
  const answer = await ask(newChat, '请按我的偏好解释这个知识点')
  expect(answer.answer).toMatchObject({
    content: expect.stringMatching(/^先画出电场箭头，再画负电荷的受力箭头。/),
    memoryRefs: [{ nodeId, viewVersion: personalized.view_version }],
  })

  const diagram = bankSets[2]!
  await db.exerciseSet.create({
    data: { studentId, id: diagram.id!, kind: 'bank', payload: toInputJson(diagram) },
  })
  const chapter = await request<ChapterMap>(`${base}/chapter-map`)
  expect(chapter.status).toBe(200)
  expect(chapter.data.release.release_version).toBe('1.1.0')
  expect(chapter.data.nodes).toHaveLength(10)
  expect(chapter.data.nodes.find(node => node.id === 'e-f-q')?.expression).toBe('E = F / q')
  expect(chapter.data.edges).toEqual(expect.arrayContaining([
    expect.objectContaining({ source: diagramPrerequisite, target: diagramTarget, type: 'PREREQUISITE_OF' }),
    expect.objectContaining({ source: nodeId, target: diagramTarget, type: 'PREREQUISITE_OF' }),
  ]))
  const diagramAPI = `${base}/learning-path?nodeId=${diagramTarget}`
  expect((await request<PathPlan>(diagramAPI)).data.recommendation.action).toBe('not_needed')
  const diagramAttempt = await independentCorrect(diagramAssessment)
  await view(diagramAttempt)
  const diagramDraft = await ask(newChat, '我会判断正负电荷，但不会从电场线图读出受力方向')
  expect(diagramDraft.answer?.memoryDraft).toMatchObject({ kind: 'verify', node_id: diagramTarget })
  expect(await request(`${base}/conversations/${newChat}/turns/${diagramDraft.id}/memory`, {}))
    .toMatchObject({ status: 200 })
  const diagramPlan = (await request<PathPlan>(diagramAPI)).data
  expect(diagramPlan.recommendation).toMatchObject({
    action: 'probe_prerequisite', node_id: diagramPrerequisite, question_id: diagramShortQuestion,
  })
  expect((await ask(newChat, '电场线图受力方向下次练什么？')).answer?.learningPath).toEqual(diagramPlan)
  const diagramEvidence = await independentCorrect(diagramShortQuestion)
  await view(diagramEvidence)
  expect((await request<PathPlan>(diagramAPI)).data.recommendation).toMatchObject({
    action: 'probe_target', node_id: diagramTarget, question_id: diagramRetest,
  })
  const diagramCheck = await independentCorrect(diagramRetest)
  await view(diagramCheck)
  expect((await request<PathPlan>(diagramAPI)).data.recommendation.action).toBe('not_needed')
  expect((await view(retest)).mastery).toMatchObject({ score: 80, confidence: 'current' })
}, 30000)
