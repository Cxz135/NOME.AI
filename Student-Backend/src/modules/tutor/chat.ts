import { randomUUID } from 'node:crypto'
import { AppError } from '../../common/errors/app-error.js'
import type { StudentPrisma } from '../../db/client.js'
import { toInputJson } from '../../db/json.js'
import { Prisma, type TutorChatTurn } from '../../generated/prisma/client.js'
import { digest } from '../learning-evidence/service.js'
import {
  chatAttachmentSchema, chatBackendResultSchema, chatResultSchema, createChatTurnSchema, createConversationSchema,
  renameConversationSchema, type ChatAttachment,
} from './chat-contracts.js'
import { PracticeApplication } from './practice.js'
import type { TutorApplication } from './service.js'
import { readStudentTone } from './tone.js'

const active = ['running', 'unknown', 'waiting']
const operationsPath = '/chat/operations'
const attachmentLimit = 4
// The Tutor HTTP client times out after 10 seconds. Allow an in-flight dispatch
// to reach the Python receipt store before treating 404 as an interruption.
const dispatchGraceMs = 15_000

function reject(code: string, status = 409): never {
  throw new AppError(code, status, code)
}

function publicTurn(turn: TutorChatTurn) {
  return {
    id: turn.id, message: turn.message, status: turn.status,
    ...(turn.result === null ? {} : chatResultSchema.parse(turn.result)),
  }
}

export class ChatApplication {
  constructor(private db: StudentPrisma, private studentId: string,
    private transport: Pick<TutorApplication, 'agent' | 'learningPathInputs'>, private practices: PracticeApplication) {}

  private key(id: string) {
    return { studentId_id: { studentId: this.studentId, id } }
  }

  private async lock(db: Prisma.TransactionClient, id: string) {
    const rows = await db.$queryRaw<{ id: string }[]>`
      SELECT id FROM "TutorConversation" WHERE id = ${id} AND "studentId" = ${this.studentId} FOR UPDATE`
    if (!rows.length) reject('CHAT_NOT_FOUND', 404)
  }

  async list() {
    const rows = await this.db.tutorConversation.findMany({
      where: { studentId: this.studentId },
      select: { id: true, title: true, updatedAt: true },
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
    })
    return { conversations: rows.map(({ id, ...row }) => ({ conversationId: id, ...row })) }
  }

  async get(id: string) {
    return this.db.$transaction(async tx => {
      const row = await tx.tutorConversation.findUnique({
        where: this.key(id),
        include: {
          attachments: { orderBy: [{ createdAt: 'asc' }, { practiceId: 'asc' }] },
          turns: { orderBy: { ordinal: 'asc' } },
        },
      })
      if (!row) reject('CHAT_NOT_FOUND', 404)
      const attachments = await Promise.all(row.attachments.map(async ({ practiceId, submissionVersion }) => {
        const { title, questionCount, submittedAt } = await this.practices.chatReference(tx, practiceId, submissionVersion)
        return { practiceId, submissionVersion, title, questionCount, submittedAt }
      }))
      return { conversationId: row.id, title: row.title, updatedAt: row.updatedAt, attachments, turns: row.turns.map(publicTurn) }
    }, { isolationLevel: 'RepeatableRead' })
  }

  async create(raw: unknown) {
    const input = createConversationSchema.parse(raw)
    const requestHash = digest(input)
    const where = { studentId_commandId: { studentId: this.studentId, commandId: input.commandId } }
    const replay = async (db: Prisma.TransactionClient) => {
      const prior = await db.tutorConversation.findUnique({ where })
      if (prior && prior.requestHash !== requestHash) reject('COMMAND_CONFLICT')
      return prior?.id
    }
    let id
    try {
      id = await this.db.$transaction(async tx => {
        const prior = await replay(tx)
        if (prior) return prior
        const row = await tx.tutorConversation.create({
          data: { id: randomUUID(), studentId: this.studentId, commandId: input.commandId, requestHash, title: '新对话' },
        })
        if (input.attachment) await this.attachOnce(tx, row.id, input.attachment)
        return row.id
      })
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error
      id = await replay(this.db)
      if (!id) throw error
    }
    return this.get(id)
  }

  private async attachOnce(db: Prisma.TransactionClient, id: string, attachment: ChatAttachment) {
    const { practiceId, submissionVersion } = attachment
    const where = { conversationId_practiceId: { conversationId: id, practiceId } }
    const prior = await db.tutorChatAttachment.findUnique({ where })
    if (prior) {
      if (prior.submissionVersion !== submissionVersion) reject('PRACTICE_VERSION_CONFLICT')
      return
    }
    const busy = await db.tutorChatTurn.findFirst({ where: { conversationId: id, status: { in: active } } })
    if (busy) reject('CHAT_TURN_ACTIVE')
    if (await db.tutorChatAttachment.count({ where: { conversationId: id } }) >= attachmentLimit)
      reject('CHAT_ATTACHMENT_LIMIT')

    await this.practices.chatReference(db, practiceId, submissionVersion)
    await db.tutorChatAttachment.create({ data: { studentId: this.studentId, conversationId: id, ...attachment } })
    await db.tutorConversation.update({ where: this.key(id), data: { updatedAt: new Date() } })
  }

  async attach(id: string, raw: unknown) {
    const input = chatAttachmentSchema.parse(raw)
    await this.db.$transaction(async tx => {
      await this.lock(tx, id)
      await this.attachOnce(tx, id, input)
    })
    return this.get(id)
  }

  async rename(id: string, raw: unknown) {
    const input = renameConversationSchema.parse(raw)
    await this.db.$transaction(async tx => {
      await this.lock(tx, id)
      await tx.tutorConversation.update({
        where: this.key(id),
        data: { title: input.title, updatedAt: new Date() },
      })
    })
    return this.get(id)
  }

  async remove(id: string) {
    await this.db.$transaction(async tx => {
      await this.lock(tx, id)
      const busy = await tx.tutorChatTurn.findFirst({
        where: { conversationId: id, status: { in: ['running', 'unknown'] } },
      })
      if (busy) reject('CHAT_TURN_ACTIVE')
      await tx.tutorConversation.delete({ where: this.key(id) })
    })
    return { deleted: true as const, conversationId: id }
  }

  async turn(id: string, raw: unknown) {
    const input = createChatTurnSchema.parse(raw)
    const requestHash = digest(input)
    const work = await this.db.$transaction(async tx => {
      await this.lock(tx, id)
      const prior = await tx.tutorChatTurn.findUnique({ where: {
        conversationId_commandId: { conversationId: id, commandId: input.commandId },
      } })
      if (prior) {
        if (prior.requestHash !== requestHash) reject('COMMAND_CONFLICT')
        return null
      }
      const last = await tx.tutorChatTurn.findFirst({
        where: { conversationId: id }, orderBy: { ordinal: 'desc' },
      })
      const operationId = randomUUID()
      let turnId: string = operationId
      let reply
      const pendingTurn = await tx.tutorChatTurn.findFirst({
        where: { conversationId: id, status: { in: active } },
      })
      if (input.replyTo) {
        const pending = pendingTurn?.result && chatResultSchema.parse(pendingTurn.result).waiting
        if (!pendingTurn || pendingTurn.id !== input.replyTo.id || pendingTurn.status !== 'waiting' || !pending
            || pending.interruptId !== input.replyTo.interruptId || pending.version !== input.replyTo.version)
          reject('CHAT_STALE_REPLY')
        turnId = pendingTurn.runtimeTurnId
        reply = {
          interrupt_id: pending.interruptId, version: pending.version, reply_id: operationId,
          action: input.replyTo.action,
          ...(input.replyTo.action === 'answer' && { text: input.message }),
        }
        await tx.tutorChatTurn.update({ where: { id: pendingTurn.id }, data: { status: 'continued' } })
      } else if (pendingTurn) {
        reject('CHAT_TURN_ACTIVE')
      }

      const grants = await tx.tutorChatAttachment.findMany({
        where: { conversationId: id, studentId: this.studentId }, orderBy: [{ createdAt: 'asc' }, { practiceId: 'asc' }],
      })
      const attachments = await Promise.all(grants.map(grant =>
        this.practices.chatEvidence(tx, grant.practiceId, grant.submissionVersion)))
      await tx.tutorChatTurn.create({ data: {
        id: operationId, studentId: this.studentId, conversationId: id, commandId: input.commandId,
        requestHash, ordinal: (last?.ordinal ?? 0) + 1, runtimeTurnId: turnId, message: input.message, status: 'running',
      } })
      await tx.tutorConversation.update({ where: this.key(id), data: {
        updatedAt: new Date(),
        ...(!last && { title: [...input.message].slice(0, 34).join('') }),
      } })
      return { operationId, studentId: this.studentId, conversationId: id, turnId,
        message: input.message, attachments, ...(reply && { reply }) }
    })
    if (work) {
      try {
        const [learningPath, tone] = await Promise.all([
          this.transport.learningPathInputs(),
          readStudentTone(this.db, this.studentId),
        ])
        await this.transport.agent(operationsPath, { ...work, learningPath, tone })
      }
      catch {
        await this.db.tutorChatTurn.updateMany({
          where: { id: work.operationId, status: 'running' }, data: { status: 'unknown' },
        })
      }
    }
    return this.get(id)
  }

  async reconcile(id: string, turnId: string) {
    const turn = await this.db.tutorChatTurn.findFirst({
      where: { id: turnId, conversationId: id, studentId: this.studentId },
    })
    if (!turn) reject('CHAT_NOT_FOUND', 404)
    if (!active.includes(turn.status)) return this.get(id)

    const statusPath = operationsPath + '/' + encodeURIComponent(turnId) + '?studentId=' + encodeURIComponent(this.studentId)
    let result
    try {
      result = chatBackendResultSchema.parse(await this.transport.agent(statusPath))
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'TUTOR_SERVICE_404') throw error
      if (Date.now() - turn.createdAt.getTime() < dispatchGraceMs) return this.get(id)
      result = chatBackendResultSchema.parse({ status: 'interrupted', code: 'not_started' })
    }
    if (['accepted', 'running'].includes(result.status) || (turn.status === 'waiting' && result.status === 'waiting')) {
      const view = await this.get(id)
      if (result.progress) {
        return {
          ...view,
          turns: view.turns.map(item => (item.id === turnId ? { ...item, progress: result.progress } : item)),
        }
      }
      return view
    }
    const { status, answer, ...rest } = result

    // Publishing the first provider result wins. A concurrent continuation can
    // only consume a waiting result within this same row lock.
    await this.db.$transaction(async tx => {
      await this.lock(tx, id)
      const current = await tx.tutorChatTurn.findUniqueOrThrow({ where: { id: turnId } })
      if (current.status !== turn.status && !(current.status === 'unknown' && turn.status === 'running')) return
      const savedWaiting = current.result === null ? undefined : chatResultSchema.parse(current.result).waiting
      if (answer?.memoryDraft && !current.message.includes(answer.memoryDraft.quote))
        reject('CHAT_INVALID_MEMORY_SOURCE', 502)
      const practiceRefs = []
      for (const ref of answer?.practiceRefs ?? []) {
        const grant = await tx.tutorChatAttachment.findUnique({
          where: { conversationId_practiceId: { conversationId: id, practiceId: ref.practiceId } },
        })
        if (!grant || grant.submissionVersion !== ref.submissionVersion) reject('CHAT_INVALID_SOURCE', 502)
        const proven = await this.practices.chatReference(tx, ref.practiceId, ref.submissionVersion)
        const question = proven.questions.find(question => question.number === ref.number)
        if (!question) reject('CHAT_INVALID_SOURCE', 502)
        practiceRefs.push({ ...ref, episodeId: question.episodeId })
      }
      const published = chatResultSchema.parse({ ...rest,
        ...(savedWaiting && !rest.waiting && { waiting: savedWaiting }),
        ...(answer && { answer: { ...answer, practiceRefs } }),
      })
      await tx.tutorChatTurn.update({ where: { id: turnId }, data: { status, result: toInputJson(published) } })
      if (rest.code === 'not_started' && current.runtimeTurnId !== current.id && current.status !== 'waiting') {
        // The resume request never reached the durable Python store. Keep the
        // prior, still-valid question open so the learner can reply explicitly.
        const parent = await tx.tutorChatTurn.findFirst({
          where: { conversationId: id, runtimeTurnId: current.runtimeTurnId, status: 'continued' },
          orderBy: { ordinal: 'desc' },
        })
        if (parent) await tx.tutorChatTurn.update({ where: { id: parent.id }, data: { status: 'waiting' } })
      }
    })
    return this.get(id)
  }

  async confirmMemory(id: string, turnId: string) {
    const turn = await this.db.tutorChatTurn.findFirst({
      where: { id: turnId, conversationId: id, studentId: this.studentId },
    })
    if (!turn) reject('CHAT_NOT_FOUND', 404)
    const saved = turn.result === null ? undefined : chatResultSchema.parse(turn.result)
    const draft = saved?.answer?.memoryDraft
    if (turn.status !== 'completed' || !saved || !draft || !turn.message.includes(draft.quote))
      reject('CHAT_MEMORY_NOT_AVAILABLE')
    if (saved.memorySaved) return this.get(id)

    // The accepted model proposal is bound to the exact stored user message.
    // The M9 command identity makes retries safe across a lost HTTP receipt.
    await this.transport.agent('/chat/memory', {
      studentId: this.studentId,
      command: { command_id: 'chat-memory:' + turnId, source: { conversation_id: id, message_id: turnId }, draft },
    })
    await this.db.tutorChatTurn.update({
      where: { id: turnId }, data: { result: toInputJson({ ...saved, memorySaved: true }) },
    })
    return this.get(id)
  }
}
