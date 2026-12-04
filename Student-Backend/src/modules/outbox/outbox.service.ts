import { toInputJson } from '../../db/json.js'
import { learningFactRequestSchema } from '../learning-evidence/contracts.js'
import type { StudentPrisma } from '../../db/client.js'
import {
  learnerStateFactRequestSchema,
  learningSessionEventRequestSchema,
  type LearnerStateFactRequest,
  type LearningSessionEventRequest,
} from '../../integrations/student-agent/student-agent.contracts.js'
import type { StudentAgentClient } from '../../integrations/student-agent/student-agent.client.js'
import {
  AgentDomainError,
  AgentOutputInvalidError,
  AgentUnavailableError,
} from '../../integrations/student-agent/student-agent.errors.js'

const PENDING = 'pending'
const PROCESSING = 'processing'
const DELIVERED = 'delivered'
const FAILED = 'failed'
const DEAD_LETTER = 'dead_letter'
const DEFAULT_BATCH_SIZE = 10
const DEFAULT_LOCK_MS = 60_000
const DEFAULT_MAX_ATTEMPTS = 8
const DEFAULT_POLL_MS = 1_000
const MAX_BACKOFF_MS = 5 * 60_000

export interface ClaimedOutboxEvent {
  id: string
  eventType: string
  attemptCount: number
  payload: unknown
}

export interface OutboxStore {
  claimBatch(input: {
    now: Date
    workerId: string
    batchSize: number
    lockMs: number
  }): Promise<ClaimedOutboxEvent[]>
  markDelivered(input: { id: string; workerId: string; deliveredAt: Date }): Promise<void>
  markFailed(input: {
    id: string
    workerId: string
    availableAt: Date
    errorCode: string
    terminal: boolean
  }): Promise<void>
}

function claimableWhere(now: Date, staleBefore: Date) {
  return {
    OR: [
      { status: { in: [PENDING, FAILED] }, availableAt: { lte: now } },
      { status: PROCESSING, lockedAt: { lt: staleBefore } },
    ],
  }
}

export class PrismaOutboxStore implements OutboxStore {
  constructor(private readonly prisma: StudentPrisma) {}

  async claimBatch(input: {
    now: Date
    workerId: string
    batchSize: number
    lockMs: number
  }): Promise<ClaimedOutboxEvent[]> {
    const staleBefore = new Date(input.now.getTime() - input.lockMs)
    const candidates = await this.prisma.outboxEvent.findMany({
      // Legacy events retain their status for audit; only the current fact stream is delivered.
      where: {...claimableWhere(input.now, staleBefore),eventType:'learning.episode_fact'},
      orderBy: [{ availableAt: 'asc' }, { createdAt: 'asc' }],
      take: input.batchSize * 2,
    })
    const claimed: ClaimedOutboxEvent[] = []
    for (const candidate of candidates) {
      if (claimed.length >= input.batchSize) break
      const result = await this.prisma.outboxEvent.updateMany({
        where: {
          id: candidate.id,
          ...claimableWhere(input.now, staleBefore),
        },
        data: {
          status: PROCESSING,
          lockedAt: input.now,
          lockedBy: input.workerId,
          attemptCount: { increment: 1 },
        },
      })
      if (result.count === 1) {
        claimed.push({
          id: candidate.id,
          eventType: candidate.eventType,
          attemptCount: candidate.attemptCount + 1,
          payload: candidate.payload,
        })
      }
    }
    return claimed
  }

  async markDelivered(input: {
    id: string
    workerId: string
    deliveredAt: Date
  }): Promise<void> {
    await this.prisma.outboxEvent.updateMany({
      where: { id: input.id, status: PROCESSING, lockedBy: input.workerId },
      data: {
        status: DELIVERED,
        deliveredAt: input.deliveredAt,
        lockedAt: null,
        lockedBy: null,
        lastErrorCode: null,
      },
    })
  }

  async markFailed(input: {
    id: string
    workerId: string
    availableAt: Date
    errorCode: string
    terminal: boolean
  }): Promise<void> {
    await this.prisma.outboxEvent.updateMany({
      where: { id: input.id, status: PROCESSING, lockedBy: input.workerId },
      data: {
        status: input.terminal ? DEAD_LETTER : FAILED,
        availableAt: input.availableAt,
        lockedAt: null,
        lockedBy: null,
        lastErrorCode: input.errorCode,
      },
    })
  }
}

interface OutboxLogger {
  warn(context: unknown, message?: string): void
  error(context: unknown, message?: string): void
}

interface OutboxDispatcherOptions {
  batchSize?: number
  lockMs?: number
  maxAttempts?: number
  now?: () => Date
  pollMs?: number
  workerId?: string
}

function retryDelayMs(attemptCount: number): number {
  return Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.max(0, attemptCount - 1))
}

function safeDeliveryErrorCode(cause: unknown): string {
  if (cause instanceof AgentUnavailableError) return cause.code
  if (cause instanceof AgentOutputInvalidError) return cause.code
  if (cause instanceof AgentDomainError) return cause.safeCode
  return 'AGENT_DELIVERY_FAILED'
}

export class OutboxDispatcher {
  private readonly batchSize: number
  private readonly lockMs: number
  private readonly maxAttempts: number
  private readonly now: () => Date
  private readonly pollMs: number
  private readonly workerId: string
  private activeRun: Promise<void> | undefined
  private timer: NodeJS.Timeout | undefined

  constructor(
    private readonly store: OutboxStore,
    private readonly agent: StudentAgentClient,
    private readonly logger: OutboxLogger,
    options: OutboxDispatcherOptions = {},
  ) {
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE
    this.lockMs = options.lockMs ?? DEFAULT_LOCK_MS
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
    this.now = options.now ?? (() => new Date())
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS
    this.workerId = options.workerId ?? crypto.randomUUID()
  }

  start(): void {
    if (this.timer !== undefined) return
    void this.dispatchOnce()
    this.timer = setInterval(() => void this.dispatchOnce(), this.pollMs)
    this.timer.unref()
  }

  async stop(): Promise<void> {
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    await this.activeRun
  }

  async dispatchOnce(): Promise<void> {
    if (this.activeRun !== undefined) return this.activeRun
    this.activeRun = this.runBatch()
      .catch((cause: unknown) => {
        this.logger.error({ cause }, 'Outbox batch failed')
      })
      .finally(() => {
        this.activeRun = undefined
      })
    return this.activeRun
  }

  private async runBatch(): Promise<void> {
    const claimedAt = this.now()
    const events = await this.store.claimBatch({
      now: claimedAt,
      workerId: this.workerId,
      batchSize: this.batchSize,
      lockMs: this.lockMs,
    })
    await Promise.all(events.map((event) => this.deliver(event)))
  }

  private async deliver(event: ClaimedOutboxEvent): Promise<void> {
    if(event.eventType==='learning.episode_fact') {
      const parsed=learningFactRequestSchema.safeParse(event.payload)
      if(!parsed.success || parsed.data.event.eventId!==event.id) {
        await this.deadLetterInvalid(event,'OUTBOX_PAYLOAD_INVALID'); return
      }
      if(!this.agent.recordLearningEpisode) {
        await this.recordFailure(event,'AGENT_DELIVERY_UNCONFIGURED'); return
      }
      try {
        await this.agent.recordLearningEpisode(parsed.data)
        await this.store.markDelivered({id:event.id,workerId:this.workerId,deliveredAt:this.now()})
      } catch(cause) {
        if(cause instanceof AgentDomainError && cause.safeCode==='LEARNING_FACT_CONFLICT') {
          await this.store.markFailed({id:event.id,workerId:this.workerId,availableAt:this.now(),
            errorCode:cause.safeCode,terminal:true})
        } else await this.recordFailure(event,safeDeliveryErrorCode(cause))
      }
      return
    }
    if (event.eventType === 'session.completed') {
      await this.deliverSession(event)
      return
    }
    if (event.eventType === 'learner.state_reported') {
      await this.deliverLearnerState(event)
      return
    }
    await this.deadLetterInvalid(event, 'OUTBOX_EVENT_UNSUPPORTED')
  }

  private async deliverSession(event: ClaimedOutboxEvent): Promise<void> {
    const parsed = learningSessionEventRequestSchema.safeParse(event.payload)
    if (!parsed.success) {
      await this.deadLetterInvalid(event, 'OUTBOX_PAYLOAD_INVALID')
      return
    }
    if (this.agent.recordLearningSession === undefined) {
      await this.recordFailure(event, 'AGENT_DELIVERY_UNCONFIGURED')
      return
    }
    try {
      await this.agent.recordLearningSession(parsed.data)
      await this.store.markDelivered({
        id: event.id,
        workerId: this.workerId,
        deliveredAt: this.now(),
      })
    } catch (cause) {
      await this.recordFailure(event, safeDeliveryErrorCode(cause))
    }
  }

  private async deliverLearnerState(event: ClaimedOutboxEvent): Promise<void> {
    const parsed = learnerStateFactRequestSchema.safeParse(event.payload)
    if (!parsed.success) {
      await this.deadLetterInvalid(event, 'OUTBOX_PAYLOAD_INVALID')
      return
    }
    if (this.agent.recordLearningFact === undefined) {
      await this.recordFailure(event, 'AGENT_DELIVERY_UNCONFIGURED')
      return
    }
    try {
      await this.agent.recordLearningFact(parsed.data)
      await this.store.markDelivered({
        id: event.id,
        workerId: this.workerId,
        deliveredAt: this.now(),
      })
    } catch (cause) {
      await this.recordFailure(event, safeDeliveryErrorCode(cause))
    }
  }

  private async deadLetterInvalid(
    event: ClaimedOutboxEvent,
    errorCode: 'OUTBOX_PAYLOAD_INVALID' | 'OUTBOX_EVENT_UNSUPPORTED',
  ): Promise<void> {
    await this.store.markFailed({
      id: event.id,
      workerId: this.workerId,
      availableAt: this.now(),
      errorCode,
      terminal: true,
    })
    this.logger.error(
      { outboxEventId: event.id, eventType: event.eventType, errorCode },
      'Invalid outbox event moved to dead letter',
    )
  }

  private async recordFailure(event: ClaimedOutboxEvent, errorCode: string): Promise<void> {
    const now = this.now()
    const terminal = event.attemptCount >= this.maxAttempts
    await this.store.markFailed({
      id: event.id,
      workerId: this.workerId,
      availableAt: new Date(now.getTime() + retryDelayMs(event.attemptCount)),
      errorCode,
      terminal,
    })
    this.logger.warn(
      { outboxEventId: event.id, attemptCount: event.attemptCount, errorCode, terminal },
      terminal ? 'Outbox event moved to dead letter' : 'Outbox delivery will be retried',
    )
  }
}

export function outboxEventData(
  studentId: string,
  sessionId: string,
  payload: LearningSessionEventRequest,
  now: Date,
) {
  const eventId = payload.event.eventId
  return {
    id: eventId,
    studentId,
    aggregateType: 'session',
    aggregateId: sessionId,
    eventType: payload.event.eventType,
    schemaVersion: payload.event.schemaVersion,
    payload: toInputJson(payload),
    status: PENDING,
    availableAt: now,
  }
}

export function learnerStateOutboxEventData(
  studentId: string,
  reportId: string,
  payload: LearnerStateFactRequest,
  now: Date,
) {
  return {
    id: payload.event.eventId,
    studentId,
    aggregateType: 'learner_state_report',
    aggregateId: reportId,
    eventType: payload.event.eventType,
    schemaVersion: payload.event.schemaVersion,
    payload: toInputJson(payload),
    status: PENDING,
    availableAt: now,
  }
}
