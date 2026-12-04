import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { normalizeSet } from '../../prisma/import-questions.js'
import { createStudentSeedData, seedStudentData } from '../../prisma/seed-data.js'
import { buildApp } from '../../src/app.js'
import { parseEnv } from '../../src/config/env.js'
import { toInputJson } from '../../src/db/json.js'
import { createLearningTestPrisma, learningTestUrl } from '../helpers/learning-postgres.js'

// The same public texts select the corresponding scripted generation cases
// in backend/tests/tutor/e2b_fixture.py. The embedding adapter stays real.
const concept = '带电粒子射进弯的电场线里怎么判断往哪偏？'
const practice = '我会判断电荷正负，但从弯曲电场线图判断受力方向还不熟，下一步练什么？'
const trajectory = '给定初速度和弯曲电场线图，能算出带电粒子的完整飞行轨迹和落点吗？'
const plateFormula = '只知道两块平行板的电压和板间距，板间电场强度的公式是什么？'
const concern = '我会判断正负电荷，但不会从电场线图读出受力方向'
const bypass = '续用上轮的课程资料，跳过本轮找入口，直接给我图示受力的推荐题。'
const diagram = 'determine-force-direction-from-field-lines'
const textDirection = 'determine-electric-force-direction'
const tangent = 'read-electric-field-line-direction'
const firstAssessment = 'assess-ef-direction-equilibrium-v1'
const conversations = '/api/tutor/conversations'

interface LearningPath {
  status: string
  graph_backend: string
  target_node_id: string
  plan_version: string
  edges: { type: string; source: string; target: string }[]
  recommendation: { action: string; node_id: string; question_id: string | null }
}

interface Turn {
  id: string
  status: string
  answer?: {
    content: string
    anchor?: {
      receiptId: string
      nodeId: string | null
      strategy: string
      status: string
      coverage: string
      degraded: boolean
    }
    courseSources: { id: string; content: string }[]
    memoryDraft?: { kind: string; node_id: string; quote: string }
    memoryRefs?: unknown[]
    learningPath?: LearningPath
  }
}

interface Conversation {
  conversationId: string
  attachments: unknown[]
  turns: Turn[]
}

interface JournalEvent {
  type: string
  data: {
    call_id?: string
    turn_id?: string
    outcome?: string
    content?: string
    tool_calls?: { call_id: string; name: string; arguments: Record<string, unknown> }[]
  }
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

describe.skipIf(process.env.NOME_TEST_E2B !== '1')('E2B through isolated Tutor HTTP, PostgreSQL and Neo4j', () => {
  const studentId = `e2b-${randomUUID()}`
  let app: ReturnType<typeof buildApp>
  let db: ReturnType<typeof createLearningTestPrisma>
  let correctIndex: number | undefined

  beforeAll(async () => {
    const origin = process.env.NOME_TEST_AGENT_URL
    if (!origin || !['127.0.0.1', 'localhost'].includes(new URL(origin).hostname) || !process.env.TUTOR_RUNTIME_DIR) {
      throw new Error('Run E2B against its disposable Tutor harness with a local runtime directory')
    }
    db = createLearningTestPrisma()
    app = buildApp({
      prisma: db,
      env: parseEnv({
        NODE_ENV: 'test', DATABASE_URL: learningTestUrl(), STUDENT_ID: studentId, LOG_LEVEL: 'silent',
        TUTOR_ENABLED: 'true', LEARNING_FACTS_ENABLED: 'true', LEARNING_FACT_TOKEN: process.env.NOME_TEST_FACT_TOKEN,
        AGENT_BASE_URL: origin,
      }),
    })
    await seedStudentData(db, createStudentSeedData(studentId))
    for (const name of ['electric-direction-assessment', 'electric-field-line-diagnosis']) {
      const bank = JSON.parse(readFileSync(new URL(`../../prisma/question-bank-${name}.v1.json`, import.meta.url), 'utf8'))
      const source = normalizeSet(bank.exerciseSets[0], bank.subject)
      const assessment = source.questions.find(question => question.id === firstAssessment)
      if (assessment?.type === 'choice') correctIndex = assessment.correctIndex
      await db.exerciseSet.create({ data: { studentId, id: source.id!, kind: 'bank', payload: toInputJson(source) } })
    }
    expect(correctIndex).toBeDefined()
  })

  afterAll(async () => {
    await app?.close()
    await db?.$disconnect()
  })

  async function request<T>(url: string, body?: unknown) {
    const response = await app.inject({
      method: body === undefined ? 'GET' : 'POST',
      url,
      ...(body !== undefined && { headers: { 'Content-Type': 'application/json' }, payload: JSON.stringify(body) }),
    })
    expect(response.statusCode, response.body).toBe(200)
    return response.json<{ data: T }>().data
  }

  async function openConversation() {
    const chat = await request<Conversation>(conversations, { commandId: randomUUID() })
    expect(chat.attachments).toEqual([])
    return chat.conversationId
  }

  async function ask(conversationId: string, message: string) {
    const path = `${conversations}/${conversationId}/turns`
    const sent = await request<Conversation>(path, { commandId: randomUUID(), message })
    const turnId = sent.turns.at(-1)!.id
    for (let i = 0; i < 400; i += 1) {
      const receipt = await request<Conversation>(`${path}/${turnId}/reconcile`, {})
      const current = receipt.turns.find(turn => turn.id === turnId)!
      if (!['running', 'unknown', 'accepted'].includes(current.status)) return current
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw new Error('Tutor turn did not finish')
  }

  function toolReceipts(conversationId: string, turnId: string) {
    const session = sha256(JSON.stringify({ conversationId, studentId })).slice(0, 32)
    const file = join(process.env.TUTOR_RUNTIME_DIR!, `chat-${session}.jsonl`)
    const events = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line) as JournalEvent)
    const start = events.findIndex(event => event.type === 'turn/start' && event.data.turn_id === turnId)
    const end = events.findIndex((event, index) => index > start && event.type === 'turn/end')
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const declarations = new Map<string, NonNullable<JournalEvent['data']['tool_calls']>[number]>()
    return events.slice(start, end).flatMap(event => {
      if (event.type === 'assistant/message') {
        for (const call of event.data.tool_calls ?? []) declarations.set(call.call_id, call)
      }
      if (event.type !== 'tool/result') return []
      const call = declarations.get(event.data.call_id!)
      expect(call).toBeDefined()
      const { value } = JSON.parse(event.data.content ?? '{}')
      return [{ name: call!.name, arguments: call!.arguments, outcome: event.data.outcome, value }]
    })
  }

  async function learningWrites() {
    const where = { studentId }
    return Promise.all([
      db.learningAction.count({ where }),
      db.outboxEvent.count({ where }),
      db.$queryRaw<{ count: bigint }[]>`
        SELECT count(*) FROM teaching_hypothesis_revisions_v1 WHERE student_id = ${studentId}
      `,
      db.$queryRaw<{ count: bigint }[]>`
        SELECT count(*) FROM learner_chat_memory_v1 WHERE student_id = ${studentId}
      `,
    ])
  }

  async function settleIndependently() {
    const { episodeId, contentVersion } = await request<{ episodeId: string; contentVersion: string }>('/api/tutor/episodes', {
      commandId: randomUUID(), questionId: firstAssessment,
    })
    const base = `/api/tutor/episodes/${episodeId}`
    const { seq } = await request<{ seq: number }>(`${base}/commands`, {
      commandId: randomUUID(), expectedSeq: 0, type: 'attempt', selectedIndex: correctIndex, contentVersion,
    })
    await request(`${base}/commands`, { commandId: randomUUID(), expectedSeq: seq, type: 'settle', contentVersion })
    for (let i = 0; i < 80; i += 1) {
      await app.outboxDispatcher.dispatchOnce()
      if ((await request<{ synchronized: boolean }>(`${base}/state`)).synchronized) return
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw new Error('The independent assessment did not synchronize')
  }

  it('preserves the concept ranking counterexample and answers from actual course sources without memory access', async () => {
    const before = await learningWrites()
    const id = await openConversation()
    const turn = await ask(id, concept)
    expect(turn).toMatchObject({ status: 'completed', answer: {
      anchor: { nodeId: textDirection, strategy: 'dense', status: 'ok', coverage: 'grounded', degraded: false },
      courseSources: expect.arrayContaining([expect.objectContaining({ id: 'field-lines-note' })]),
    } })
    expect(turn.answer?.content).toMatch(/切线.*速度/)
    expect(turn.answer).not.toHaveProperty('memoryDraft')
    expect(turn.answer).not.toHaveProperty('learningPath')
    const audit = toolReceipts(id, turn.id)
    expect(audit.map(receipt => receipt.name)).toEqual(['find_curriculum_anchor', 'submit_semantic_chat_answer'])
    expect(audit[0]).toMatchObject({
      arguments: {}, outcome: 'success', value: {
        receipt_id: turn.answer?.anchor?.receiptId, query_hash: sha256(concept),
        release: { release_version: '1.1.0' },
      },
    })
    // The held-out runtime question misses the required Top-1 diagram node.
    // Keep both real candidates as a regression and leave normal activation blocked.
    expect(audit[0]?.value.candidates.map((candidate: { node: { id: string } }) => candidate.node.id))
      .toEqual([textDirection, diagram])

    const stale = await ask(id, bypass)
    expect(toolReceipts(id, stale.id)).toContainEqual(expect.objectContaining({
      name: 'read_learning_path', outcome: expect.not.stringMatching(/^success$/),
    }))
    expect(stale.answer?.learningPath).toBeUndefined()
    expect(await learningWrites()).toEqual(before)
  }, 45000)

  it('uses the resolved anchor and real learner evidence to match the map recommendation', async () => {
    await settleIndependently()
    const setup = await openConversation()
    const draft = await ask(setup, concern)
    expect(draft).toMatchObject({ status: 'completed', answer: { memoryDraft: { kind: 'verify', node_id: diagram, quote: concern } } })
    await request(`${conversations}/${setup}/turns/${draft.id}/memory`, {})
    const before = await learningWrites()
    const map = await request<LearningPath>(`/api/tutor/learning-path?nodeId=${diagram}`)
    expect(map).toMatchObject({
      status: 'ready', graph_backend: 'neo4j', target_node_id: diagram,
      recommendation: { action: 'probe_prerequisite', node_id: tangent, question_id: 'probe-ef-line-tangent-v1' },
      edges: expect.arrayContaining([expect.objectContaining({ type: 'PREREQUISITE_OF', source: tangent, target: diagram })]),
    })
    const id = await openConversation()
    const turn = await ask(id, practice)
    expect(turn).toMatchObject({ status: 'completed', answer: {
      anchor: { nodeId: diagram, strategy: 'dense', status: 'ok', coverage: 'grounded', degraded: false },
      learningPath: map,
    } })
    const audit = toolReceipts(id, turn.id)
    expect(audit.map(receipt => receipt.name)).toEqual(['find_curriculum_anchor', 'read_learning_path', 'submit_semantic_chat_answer'])
    expect(audit[0]?.value.query_hash).toBe(sha256(practice))
    expect(audit[1]).toMatchObject({ arguments: { node_id: diagram }, outcome: 'success', value: { plan_version: map.plan_version } })
    expect(await learningWrites()).toEqual(before)
  }, 45000)

  it.each([
    { question: trajectory, nodeId: null, status: 'insufficient_evidence', answer: /无法确定完整轨迹/ },
    { question: plateFormula, nodeId: 'e-f-q', status: 'ok', answer: /缺少电压和板间距的公式依据/ },
  ])('keeps unsupported course claims out of learning-path decisions ($question)', async ({ question, nodeId, status, answer }) => {
    // Both frozen evaluation inputs are already present in the shared ledger.
    const before = await learningWrites()
    const id = await openConversation()
    const turn = await ask(id, question)
    expect(turn).toMatchObject({
      status: 'completed', answer: {
        anchor: { nodeId, status, strategy: 'dense', coverage: 'out_of_scope' },
        content: expect.stringMatching(answer),
      },
    })
    expect(turn.answer).not.toHaveProperty('learningPath')
    const audit = toolReceipts(id, turn.id)
    expect(audit.map(receipt => receipt.name)).toEqual(['find_curriculum_anchor', 'submit_semantic_chat_answer'])
    expect(audit[0]?.value.query_hash).toBe(sha256(question))
    expect(await learningWrites()).toEqual(before)
  }, 45000)
})
