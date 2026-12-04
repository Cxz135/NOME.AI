import { describe, expect, it, vi } from 'vitest'

import type { StudentAgentClient } from '../../src/integrations/student-agent/student-agent.client.js'
import { AgentUnavailableError } from '../../src/integrations/student-agent/student-agent.errors.js'
import {
  OutboxDispatcher,
  type ClaimedOutboxEvent,
  type OutboxStore,
} from '../../src/modules/outbox/outbox.service.js'

function payload() {
  return {
    event: {
      schemaVersion: 1 as const,
      eventId: 'session:student-1:session-1',
      eventType: 'session.completed' as const,
      occurredAt: '2026-09-01T10:00:00.000Z',
      actor: 'student' as const,
      source: 'student_backend' as const,
      studentId: 'student-1',
      correlationId: 'session-1',
      payload: {
        sessionId: 'session-1',
        subject: 'AS Physics',
        timeSpentSeconds: 60,
        questions: [{
          questionId: 'question-1',
          topic: 'Electric fields',
          status: 'correct' as const,
          hintsUsed: 0,
          attemptCount: 1,
          firstAttemptCorrect: true,
          attempts: [{
            answer: 'A',
            submittedAt: '2026-09-01T09:59:00.000Z',
            isCorrect: true,
          }],
        }],
      },
    },
    inferences: [],
  }
}

function learnerStatePayload() {
  return {
    event: {
      schemaVersion: 1 as const,
      eventId: 'learner-state:student-1:checkin-1',
      eventType: 'learner.state_reported' as const,
      occurredAt: '2026-09-01T10:00:00.000Z',
      actor: 'student' as const,
      source: 'student_app' as const,
      studentId: 'student-1',
      correlationId: 'learner-state:student-1:checkin-1',
      payload: {
        reportId: 'checkin-1',
        studyLoad: 'heavy' as const,
        availableMinutes: 30,
        confidence: 'low' as const,
        wantsHelp: true,
        expiresAt: '2026-09-08T10:00:00.000Z',
        visibility: 'student_only' as const,
      },
    },
  }
}

function setup(
  event: ClaimedOutboxEvent,
  deliver = vi.fn().mockResolvedValue(undefined),
  deliverFact = vi.fn().mockResolvedValue(undefined),
) {
  const store = {
    claimBatch: vi.fn().mockResolvedValue([event]),
    markDelivered: vi.fn().mockResolvedValue(undefined),
    markFailed: vi.fn().mockResolvedValue(undefined),
  } satisfies OutboxStore
  const agent = {
    recordLearningSession: deliver,
    recordLearningFact: deliverFact,
    classifyMaterial: vi.fn(),
    generateQuestionVariant: vi.fn(),
    generateErrorVariant: vi.fn(),
  } satisfies StudentAgentClient
  const logger = { warn: vi.fn(), error: vi.fn() }
  const now = new Date('2026-09-01T10:01:00.000Z')
  const dispatcher = new OutboxDispatcher(store, agent, logger, {
    now: () => now,
    workerId: 'worker-1',
  })
  return { agent, dispatcher, logger, now, store }
}

describe('OutboxDispatcher', () => {
  it('delivers a claimed session bundle and marks it complete', async () => {
    const event = { id: payload().event.eventId, eventType: 'session.completed', attemptCount: 1, payload: payload() }
    const { agent, dispatcher, now, store } = setup(event)

    await dispatcher.dispatchOnce()

    expect(agent.recordLearningSession).toHaveBeenCalledWith(event.payload)
    expect(store.markDelivered).toHaveBeenCalledWith({
      id: event.id,
      workerId: 'worker-1',
      deliveredAt: now,
    })
    expect(store.markFailed).not.toHaveBeenCalled()
  })

  it('delivers a learner check-in through the generic fact endpoint', async () => {
    const fact = learnerStatePayload()
    const event = {
      id: fact.event.eventId,
      eventType: fact.event.eventType,
      attemptCount: 1,
      payload: fact,
    }
    const deliverFact = vi.fn().mockResolvedValue(undefined)
    const { agent, dispatcher, now, store } = setup(
      event,
      vi.fn().mockResolvedValue(undefined),
      deliverFact,
    )

    await dispatcher.dispatchOnce()

    expect(agent.recordLearningFact).toHaveBeenCalledWith(fact)
    expect(agent.recordLearningSession).not.toHaveBeenCalled()
    expect(store.markDelivered).toHaveBeenCalledWith({
      id: event.id,
      workerId: 'worker-1',
      deliveredAt: now,
    })
  })

  it('keeps a transport failure pending with bounded exponential backoff', async () => {
    const event = { id: payload().event.eventId, eventType: 'session.completed', attemptCount: 2, payload: payload() }
    const deliver = vi.fn().mockRejectedValue(new AgentUnavailableError())
    const { dispatcher, store } = setup(event, deliver)

    await dispatcher.dispatchOnce()

    expect(store.markFailed).toHaveBeenCalledWith({
      id: event.id,
      workerId: 'worker-1',
      availableAt: new Date('2026-09-01T10:01:02.000Z'),
      errorCode: 'AGENT_UNAVAILABLE',
      terminal: false,
    })
    expect(store.markDelivered).not.toHaveBeenCalled()
  })

  it('dead-letters corrupt stored payloads without sending them', async () => {
    const event = { id: 'broken-event', eventType: 'session.completed', attemptCount: 1, payload: { unsafe: true } }
    const { agent, dispatcher, now, store } = setup(event)

    await dispatcher.dispatchOnce()

    expect(agent.recordLearningSession).not.toHaveBeenCalled()
    expect(store.markFailed).toHaveBeenCalledWith({
      id: event.id,
      workerId: 'worker-1',
      availableAt: now,
      errorCode: 'OUTBOX_PAYLOAD_INVALID',
      terminal: true,
    })
  })

  it('moves a repeatedly failing event to dead letter after the attempt budget', async () => {
    const event = { id: payload().event.eventId, eventType: 'session.completed', attemptCount: 8, payload: payload() }
    const { dispatcher, store } = setup(
      event,
      vi.fn().mockRejectedValue(new AgentUnavailableError()),
    )

    await dispatcher.dispatchOnce()

    expect(store.markFailed).toHaveBeenCalledWith(expect.objectContaining({
      id: event.id,
      errorCode: 'AGENT_UNAVAILABLE',
      terminal: true,
    }))
  })

  it('dead-letters unsupported event types instead of misrouting them', async () => {
    const event = { id: 'unknown-event', eventType: 'unknown.event', attemptCount: 1, payload: {} }
    const { agent, dispatcher, now, store } = setup(event)

    await dispatcher.dispatchOnce()

    expect(agent.recordLearningSession).not.toHaveBeenCalled()
    expect(agent.recordLearningFact).not.toHaveBeenCalled()
    expect(store.markFailed).toHaveBeenCalledWith({
      id: event.id,
      workerId: 'worker-1',
      availableAt: now,
      errorCode: 'OUTBOX_EVENT_UNSUPPORTED',
      terminal: true,
    })
  })
})
