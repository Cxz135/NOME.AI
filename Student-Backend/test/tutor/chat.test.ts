import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { buildApp } from '../../src/app.js'
import { parseEnv } from '../../src/config/env.js'
import { toInputJson } from '../../src/db/json.js'
import { normalizeSet } from '../../prisma/import-questions.js'
import { createStudentSeedData, seedStudentData } from '../../prisma/seed-data.js'
import { createLearningTestPrisma, learningTestUrl } from '../helpers/learning-postgres.js'

const agentOrigin = process.env.NOME_TEST_AGENT_URL
if (!agentOrigin || !['127.0.0.1', 'localhost'].includes(new URL(agentOrigin).hostname)) {
  throw new Error('Run these tests against the isolated tutor harness')
}

const db = createLearningTestPrisma()
const studentId = `chat-${randomUUID()}`
const otherStudentId = `chat-${randomUUID()}`
const base = '/api/tutor/conversations'
const practices = '/api/tutor/practices'
const sourceSets = new Set(['drill-electric-force-direction', 'bank-9702-12-2010-mj'])
const release = JSON.parse(readFileSync(new URL(
  '../../../backend/curriculum_packages/electric-fields-demo/1.0.0.json', import.meta.url,
), 'utf8')) as { sources: { id: string; text: string }[] }
const courseSource = release.sources.find(source => source.id === 'electric-force-note')!

function studentApp(actor: string, origin = agentOrigin) {
  return buildApp({
    prisma: db,
    env: parseEnv({
      NODE_ENV: 'test',
      DATABASE_URL: learningTestUrl(),
      STUDENT_ID: actor,
      LOG_LEVEL: 'silent',
      TUTOR_ENABLED: 'true',
      LEARNING_FACTS_ENABLED: 'true',
      LEARNING_FACT_TOKEN: process.env.NOME_TEST_FACT_TOKEN,
      AGENT_BASE_URL: origin,
    }),
  })
}

const app = studentApp(studentId)
const otherApp = studentApp(otherStudentId)

interface AttachmentRef {
  practiceId: string
  submissionVersion: string
}

interface ChatTurn {
  id: string
  message: string
  status: string
  waiting?: { question: string; interruptId: string; version: number }
  answer?: {
    content: string
    courseSources: { id: string; content: string }[]
    practiceRefs: (AttachmentRef & { number: number; episodeId: string })[]
  }
}

interface ChatDetail {
  conversationId: string
  title: string
  attachments: (AttachmentRef & { questionCount: number })[]
  turns: ChatTurn[]
}

interface Practice {
  practiceId: string
  manifestVersion: string
  questions: { number: number; episodeId: string; contentVersion: string }[]
  submission?: { submissionVersion: string }
}

async function request<T = unknown>(path: string, body?: unknown, requester = app, method?: 'GET' | 'POST' | 'PATCH' | 'DELETE') {
  const response = await requester.inject({
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    url: path,
    ...(body === undefined ? {} : {
      headers: { 'Content-Type': 'application/json' },
      payload: JSON.stringify(body),
    }),
  })
  return { status: response.statusCode, ...response.json<{ data: T; code?: string }>() }
}

async function createChat(attachment?: AttachmentRef, commandId = randomUUID()) {
  const created = await request<ChatDetail>(base, { commandId, ...(attachment && { attachment }) })
  expect(created.status).toBe(200)
  return created.data
}

async function send(conversationId: string, message: string, commandId = randomUUID()) {
  const response = await request<ChatDetail>(`${base}/${conversationId}/turns`, { commandId, message })
  expect(response.status).toBe(200)
  return response.data.turns.at(-1)!
}

async function reconcile(conversationId: string, id: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await request<ChatDetail>(`${base}/${conversationId}/turns/${id}/reconcile`, {})
    expect(response.status).toBe(200)
    const turn = response.data.turns.find(item => item.id === id)
    if (turn && !['running', 'unknown', 'accepted'].includes(turn.status)) return turn
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('Chat turn did not reach a terminal or waiting state')
}

async function startPractice() {
  const opened = await request<Practice>(practices, { commandId: randomUUID(), setId: 'electric-force-practice-v1' })
  expect(opened.status).toBe(200)
  return opened.data
}

async function completePractice(practice: Practice): Promise<AttachmentRef> {
  for (const question of practice.questions) {
    const path = `/api/tutor/episodes/${question.episodeId}/commands`
    const receipt = { contentVersion: question.contentVersion }
    let expectedSeq = 0
    if (question.number === 1) {
      const hint = await request<{ seq: number }>(path, {
        ...receipt, commandId: randomUUID(), expectedSeq, type: 'help', level: 1,
      })
      expect(hint.status).toBe(200)
      expectedSeq = hint.data.seq
    }
    const answer = await request<{ seq: number }>(path, {
      ...receipt, commandId: randomUUID(), expectedSeq, type: 'attempt', selectedIndex: question.number === 1 ? 0 : 2,
    })
    expect(answer.status).toBe(200)
    expect(await request(path, {
      ...receipt, commandId: randomUUID(), expectedSeq: answer.data.seq, type: 'settle',
    })).toMatchObject({ status: 200 })
  }
  const submission = await request<Practice>(`${practices}/${practice.practiceId}/submit`, {
    commandId: randomUUID(), manifestVersion: practice.manifestVersion,
  })
  expect(submission.status).toBe(200)
  return { practiceId: practice.practiceId, submissionVersion: submission.data.submission!.submissionVersion }
}

async function learningWriteCounts() {
  const where = { studentId }
  return Promise.all([
    db.learningAction.count({ where }),
    db.outboxEvent.count({ where }),
    db.tutorOperation.count({ where }),
    db.$queryRaw<{ count: bigint }[]>`
      SELECT count(*) FROM teaching_hypothesis_revisions_v1 WHERE student_id = ${studentId}
    `,
  ])
}

beforeAll(async () => {
  await seedStudentData(db, createStudentSeedData(studentId))
  await seedStudentData(db, createStudentSeedData(otherStudentId))
  for (const filename of ['question-bank-electric-fields-foundation.v1.json', 'question-bank-9702-12-2010-mj.v2.json']) {
    const bank = JSON.parse(readFileSync(new URL(`../../prisma/${filename}`, import.meta.url), 'utf8'))
    for (const source of bank.exerciseSets) {
      if (!sourceSets.has(source.id)) continue
      const set = normalizeSet(source, 'AS Physics')
      await db.exerciseSet.create({ data: { studentId, id: set.id!, kind: 'bank', payload: toInputJson(set) } })
    }
  }
})

afterAll(async () => {
  await app.close()
  await otherApp.close()
  await db.$disconnect()
})

describe('Tutor Chat with real PostgreSQL, Neo4j, and the scripted provider', () => {
  it('keeps a standalone Chat transcript and publishes only the verified course citation', async () => {
    const before = await learningWriteCounts()
    const createId = randomUUID()
    const chat = await createChat(undefined, createId)
    const id = chat.conversationId
    expect(chat).toMatchObject({ attachments: [], turns: [] })
    expect((await createChat(undefined, createId)).conversationId).toBe(id)
    const commandId = randomUUID()
    const question = '电场方向如何定义？'
    const [sent, duplicate] = await Promise.all([
      send(id, question, commandId), send(id, question, commandId),
    ])
    expect(duplicate.id).toBe(sent.id)
    expect(await request(`${base}/${id}/turns`, { commandId, message: '一个不同的问题' })).toMatchObject({ status: 409 })

    const answered = await reconcile(id, sent.id)
    expect(answered).toMatchObject({
      id: sent.id, message: question, status: 'completed',
      answer: { content: expect.any(String), practiceRefs: [], courseSources: [{ id: 'electric-force-note', content: expect.any(String) }] },
    })
    expect(answered.answer!.courseSources[0]!.content).toBe(courseSource.text)
    expect(await request(`${base}/${id}`)).toMatchObject({ status: 200, data: { conversationId: id, attachments: [], turns: [answered] } })
    expect(await request(base)).toMatchObject({ status: 200, data: { conversations: expect.arrayContaining([
      expect.objectContaining({ conversationId: id, title: expect.any(String), updatedAt: expect.any(String) }),
    ]) } })
    expect(await learningWriteCounts()).toEqual(before)
  }, 15000)

  it('attaches only submitted versions and returns a citation linked to the correct practice question', async () => {
    const upload = await startPractice()
    const chat = await createChat()
    const id = chat.conversationId
    const attachPath = `${base}/${id}/attachments`
    const fabricatedVersion = { practiceId: upload.practiceId, submissionVersion: '0'.repeat(64) }
    expect((await request(attachPath, fabricatedVersion)).status).toBeGreaterThanOrEqual(400)

    const attachment = await completePractice(upload)
    const before = await learningWriteCounts()
    expect((await request(attachPath, fabricatedVersion)).status).toBeGreaterThanOrEqual(400)
    const [first, duplicate] = await Promise.all([
      request<ChatDetail>(attachPath, attachment), request<ChatDetail>(attachPath, attachment),
    ])
    for (const attached of [first, duplicate]) {
      expect(attached).toMatchObject({ status: 200, data: { attachments: [{ ...attachment, questionCount: 2 }], turns: [] } })
    }

    const sent = await send(id, '请复盘第1题')
    const checked = await reconcile(id, sent.id)
    expect(checked).toMatchObject({ status: 'completed', answer: {
      courseSources: [{ id: 'electric-force-note', content: expect.any(String) }],
      practiceRefs: [{ ...attachment, number: 1, episodeId: upload.questions[0]!.episodeId }],
    } })
    expect(await learningWriteCounts()).toEqual(before)

    // A new conversation may explicitly reuse the receipt. A plain conversation stays unbound.
    const attachedAtCreate = await createChat(attachment)
    expect(attachedAtCreate.attachments).toMatchObject([{ ...attachment, questionCount: 2 }])
    const separate = await createChat()
    expect(separate.attachments).toEqual([])
    const separateTurn = await send(separate.conversationId, '请复盘第1题')
    expect(await reconcile(separate.conversationId, separateTurn.id)).toMatchObject({
      status: 'completed', answer: { practiceRefs: [] },
    })
    expect(await request(`${base}/${separate.conversationId}/turns/${sent.id}/reconcile`, {})).toMatchObject({ status: 404 })

    expect(await request(`${base}/${id}`, undefined, otherApp)).toMatchObject({ status: 404 })
    expect(await request(`${base}/${id}/turns`, { commandId: randomUUID(), message: '另一位学生' }, otherApp))
      .toMatchObject({ status: 404 })
    const foreign = await request<ChatDetail>(base, { commandId: randomUUID() }, otherApp)
    expect(foreign.status).toBe(200)
    expect((await request(`${base}/${foreign.data.conversationId}/attachments`, attachment, otherApp)).status)
      .toBeGreaterThanOrEqual(400)
    expect((await request<ChatDetail>(`${base}/${foreign.data.conversationId}`, undefined, otherApp)).data.attachments).toEqual([])
  }, 20000)

  it('recovers a waiting clarification and accepts one reply to the matching version', async () => {
    const { conversationId: id } = await createChat()
    const sent = await send(id, 'ask-first')
    const waiting = await reconcile(id, sent.id)
    expect(waiting).toMatchObject({ status: 'waiting', waiting: { question: expect.any(String), interruptId: expect.any(String), version: expect.any(Number) } })
    expect(await request(`${base}/${id}`)).toMatchObject({ status: 200, data: { turns: [waiting] } })
    const interrupt = waiting.waiting!
    const replyTo = { id: sent.id, interruptId: interrupt.interruptId, version: interrupt.version, action: 'answer' }
    const body = { commandId: randomUUID(), message: '我是在问负电荷的受力方向。', replyTo }
    expect(await request(`${base}/${id}/turns`, { ...body, replyTo: { ...replyTo, version: interrupt.version + 1 } }))
      .toMatchObject({ status: 409 })
    expect(await request(`${base}/${id}/turns`, { commandId: randomUUID(), message: '一个无关的新回合' }))
      .toMatchObject({ status: 409 })

    const continued = await request<ChatDetail>(`${base}/${id}/turns`, body)
    expect(continued.status).toBe(200)
    const reply = continued.data.turns.at(-1)!
    expect(reply.id).not.toBe(sent.id)
    expect(reply.message).toBe(body.message)
    expect(await reconcile(id, reply.id)).toMatchObject({ status: 'completed', answer: { courseSources: [{ id: 'electric-force-note' }] } })
    const replay = await request<ChatDetail>(`${base}/${id}/turns`, body)
    expect(replay).toMatchObject({ status: 200, data: { turns: [
      { id: sent.id, status: 'continued', waiting: interrupt }, { id: reply.id, status: 'completed', message: body.message },
    ] } })
    expect(await request(`${base}/${id}/turns`, { ...body, commandId: randomUUID() })).toMatchObject({ status: 409 })
  }, 15000)

  it('does not publish a reply with practice references missing from that turn', async () => {
    const { conversationId: id } = await createChat()
    const sent = await send(id, 'forge-ref')
    const result = await reconcile(id, sent.id)
    expect(['failed', 'budget_exhausted']).toContain(result.status)
    expect(result.answer).toBeFalsy()
    expect((await request<ChatDetail>(`${base}/${id}`)).data.turns).toEqual([result])
  }, 15000)

  it('restores the clarification when a reply never reaches the backend receipt store', async () => {
    const { conversationId: id } = await createChat()
    const sent = await send(id, 'ask-first')
    const waiting = await reconcile(id, sent.id)
    expect(waiting.status).toBe('waiting')
    const interrupt = waiting.waiting!
    const reply = {
      commandId: randomUUID(), message: '我在问负电荷受力。',
      replyTo: { id: waiting.id, interruptId: interrupt.interruptId, version: interrupt.version, action: 'answer' },
    }

    // Drop the real HTTP connection before any request can reach Python. Keep
    // the port reserved until dispatch finishes so the failure is deterministic.
    const unavailable = createServer(socket => socket.destroy())
    unavailable.listen(0, '127.0.0.1')
    await once(unavailable, 'listening')
    const address = unavailable.address()
    if (!address || typeof address === 'string') throw new Error('Expected loopback TCP test listener')
    const degradedApp = studentApp(studentId, `http://127.0.0.1:${address.port}`)
    let interruptedId: string
    try {
      const posted = await request<ChatDetail>(`${base}/${id}/turns`, reply, degradedApp)
      expect(posted).toMatchObject({ status: 200, data: { turns: [
        { id: waiting.id, status: 'continued' }, { message: reply.message, status: 'unknown' },
      ] } })
      interruptedId = posted.data.turns[1]!.id
    } finally {
      await degradedApp.close()
      await new Promise<void>((resolve, reject) => {
        unavailable.close(error => error ? reject(error) : resolve())
      })
    }

    const path = `${base}/${id}/turns/${interruptedId}/reconcile`
    const checkedDuringGrace = await request<ChatDetail>(path, {})
    expect(checkedDuringGrace).toMatchObject({ status: 200, data: { turns: [
      { id: waiting.id, status: 'continued' }, { id: interruptedId, status: 'unknown' },
    ] } })
    // Move past the dispatch grace period without a wall-clock wait or Python stub.
    await db.tutorChatTurn.update({ where: { id: interruptedId }, data: { createdAt: new Date(Date.now() - 20_000) } })
    expect(await request(path, {})).toMatchObject({ status: 200, data: { turns: [
      { id: waiting.id, status: 'waiting', waiting: interrupt },
      { id: interruptedId, status: 'interrupted', code: 'not_started' },
    ] } })

    const posted = await request<ChatDetail>(`${base}/${id}/turns`, { ...reply, commandId: randomUUID() })
    expect(posted.status).toBe(200)
    const resumed = posted.data.turns[2]!
    expect(await reconcile(id, resumed.id)).toMatchObject({ status: 'completed' })
    const stored = await db.tutorChatTurn.findUniqueOrThrow({ where: { id: resumed.id }, select: { runtimeTurnId: true } })
    expect(stored.runtimeTurnId).toBe(sent.id)
  }, 15000)

  it('renames and deletes conversations with tenant isolation and active-turn protection', async () => {
    const created = await createChat()
    const id = created.conversationId

    const renamed = await request<ChatDetail>(`${base}/${id}`, { title: '电场受力专项复盘' }, app, 'PATCH')
    expect(renamed).toMatchObject({ status: 200, data: { conversationId: id, title: '电场受力专项复盘' } })
    expect((await request(`${base}/${id}`, { title: '   ' }, app, 'PATCH')).status).toBe(400)
    expect((await request(`${base}/${id}`, { title: '越权改名' }, otherApp, 'PATCH')).status).toBe(404)

    // Deleting is blocked while a turn is actively running.
    await db.tutorChatTurn.create({
      data: {
        id: randomUUID(), studentId, conversationId: id, commandId: randomUUID(),
        requestHash: '0'.repeat(64), ordinal: 1, runtimeTurnId: randomUUID(),
        message: '进行中的提问', status: 'running',
      },
    })
    expect(await request(`${base}/${id}`, undefined, app, 'DELETE')).toMatchObject({ status: 409, code: 'CHAT_TURN_ACTIVE' })

    // Mark completed, then delete cleanly; foreign student gets 404 first.
    await db.tutorChatTurn.updateMany({ where: { conversationId: id }, data: { status: 'completed' } })
    expect((await request(`${base}/${id}`, undefined, otherApp, 'DELETE')).status).toBe(404)
    expect(await request(`${base}/${id}`, undefined, app, 'DELETE')).toMatchObject({
      status: 200, data: { deleted: true, conversationId: id },
    })
    expect((await request(`${base}/${id}`)).status).toBe(404)
    expect(await db.tutorChatTurn.count({ where: { conversationId: id } })).toBe(0)
  }, 15000)
})
