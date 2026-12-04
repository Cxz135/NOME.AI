import { describe, expect, it, vi } from 'vitest'

import type { StudentPrisma } from '../../src/db/client.js'
import type { OutboxDispatcher } from '../../src/modules/outbox/outbox.service.js'
import { LearnerStateService } from '../../src/modules/learner-state/learner-state.service.js'

function harness() {
  const reports: Array<Record<string, any>> = []
  const outboxEvents: Array<Record<string, any>> = []
  const transaction = {
    student: {
      findUnique: vi.fn().mockResolvedValue({ id: 'student-1' }),
    },
    learnerStateReport: {
      findUnique: vi.fn(async ({ where }: any) => reports.find((row) => (
        row.studentId === where.studentId_id.studentId && row.id === where.studentId_id.id
      )) ?? null),
      findFirst: vi.fn(async ({ where }: any) => reports
        .filter((row) => row.studentId === where.studentId && row.expiresAt > where.expiresAt.gt)
        .sort((left, right) => right.reportedAt.getTime() - left.reportedAt.getTime())[0] ?? null),
      create: vi.fn(async ({ data }: any) => {
        reports.push(data)
        return data
      }),
    },
    outboxEvent: {
      create: vi.fn(async ({ data }: any) => {
        outboxEvents.push(data)
        return data
      }),
    },
  }
  const prisma = {
    ...transaction,
    $transaction: vi.fn(async (operation: any) => operation(transaction)),
  } as unknown as StudentPrisma
  const dispatcher = { dispatchOnce: vi.fn().mockResolvedValue(undefined) } as unknown as OutboxDispatcher
  return { dispatcher, outboxEvents, prisma, reports }
}

describe('LearnerStateService', () => {
  it('writes the current-state projection and immutable fact atomically', async () => {
    const { dispatcher, outboxEvents, prisma, reports } = harness()
    const now = new Date('2026-09-01T10:00:00.000Z')
    const service = new LearnerStateService(prisma, 'student-1', () => now, dispatcher)

    const result = await service.create({
      reportId: 'checkin-1',
      studyLoad: 'heavy',
      availableMinutes: 30,
      confidence: 'low',
      wantsHelp: true,
    })

    expect(result).toMatchObject({
      reportId: 'checkin-1',
      reportedAt: now.toISOString(),
      expiresAt: '2026-09-08T10:00:00.000Z',
    })
    expect(reports).toHaveLength(1)
    expect(outboxEvents).toHaveLength(1)
    expect(outboxEvents[0]).toMatchObject({
      id: 'learner-state:student-1:checkin-1',
      eventType: 'learner.state_reported',
      aggregateType: 'learner_state_report',
    })
    expect(outboxEvents[0]?.payload.event.payload.visibility).toBe('student_only')
    expect(dispatcher.dispatchOnce).toHaveBeenCalledTimes(1)
  })

  it('replays the same report idempotently but rejects conflicting content', async () => {
    const { prisma, reports } = harness()
    const service = new LearnerStateService(
      prisma,
      'student-1',
      () => new Date('2026-09-01T10:00:00.000Z'),
    )
    const input = {
      reportId: 'checkin-1',
      studyLoad: 'normal' as const,
      availableMinutes: 60,
      confidence: 'medium' as const,
      wantsHelp: false,
    }

    const first = await service.create(input)
    await expect(service.create(input)).resolves.toEqual(first)
    expect(reports).toHaveLength(1)
    await expect(service.create({ ...input, availableMinutes: 30 })).rejects.toMatchObject({
      status: 409,
      code: 'IDEMPOTENCY_CONFLICT',
    })
  })

  it('returns only the latest unexpired report', async () => {
    const { prisma } = harness()
    let now = new Date('2026-09-01T10:00:00.000Z')
    const service = new LearnerStateService(prisma, 'student-1', () => now)
    const report = await service.create({
      reportId: 'checkin-1',
      studyLoad: 'light',
      availableMinutes: 120,
      confidence: 'high',
      wantsHelp: false,
    })

    await expect(service.current()).resolves.toEqual(report)
    now = new Date('2026-09-08T10:00:00.000Z')
    await expect(service.current()).resolves.toBeNull()
  })
})
