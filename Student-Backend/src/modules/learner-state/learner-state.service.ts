import { isDeepStrictEqual } from 'node:util'

import { AppError } from '../../common/errors/app-error.js'
import type { StudentPrisma } from '../../db/client.js'
import { toInputJson } from '../../db/json.js'
import {
  learnerStateOutboxEventData,
  type OutboxDispatcher,
} from '../outbox/outbox.service.js'
import {
  learnerStateReportInputSchema,
  learnerStateReportSchema,
  type LearnerStateReport,
  type LearnerStateReportInput,
} from './learner-state.contracts.js'
import { buildLearnerStateFact } from './learner-state-event.js'

const REPORT_TTL_MS = 7 * 24 * 60 * 60 * 1_000

interface StoredLearnerStateRow {
  id: string
  studentId: string
  reportedAt: Date
  expiresAt: Date
  payload: unknown
}

function studentNotFound(): never {
  throw new AppError('Student not found', 404, 'NOT_FOUND')
}

function idempotencyConflict(): never {
  throw new AppError(
    'Learner state report id already exists with different content',
    409,
    'IDEMPOTENCY_CONFLICT',
  )
}

function storedDataInvalid(cause: unknown): never {
  throw new AppError('Internal server error', 500, 'INTERNAL_ERROR', null, { cause })
}

function isPrismaUniqueViolation(cause: unknown): boolean {
  return typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'P2002'
}

function parseStoredReport(row: StoredLearnerStateRow, studentId: string): LearnerStateReport {
  try {
    const report = learnerStateReportSchema.parse(row.payload)
    if (
      row.studentId !== studentId
      || row.id !== report.reportId
      || row.reportedAt.getTime() !== Date.parse(report.reportedAt)
      || row.expiresAt.getTime() !== Date.parse(report.expiresAt)
    ) {
      return storedDataInvalid(new Error('Stored learner state metadata mismatch'))
    }
    return report
  } catch (cause) {
    if (cause instanceof AppError) throw cause
    return storedDataInvalid(new Error('Invalid stored learner state report', { cause }))
  }
}

function sameInput(report: LearnerStateReport, input: LearnerStateReportInput): boolean {
  return isDeepStrictEqual({
    reportId: report.reportId,
    studyLoad: report.studyLoad,
    availableMinutes: report.availableMinutes,
    confidence: report.confidence,
    wantsHelp: report.wantsHelp,
  }, input)
}

export class LearnerStateService {
  constructor(
    private readonly prisma: StudentPrisma,
    private readonly studentId: string,
    private readonly now: () => Date,
    private readonly outbox?: OutboxDispatcher,
  ) {}

  async create(rawInput: LearnerStateReportInput): Promise<LearnerStateReport> {
    const input = learnerStateReportInputSchema.parse(rawInput)
    const now = this.now()
    const report = learnerStateReportSchema.parse({
      ...input,
      reportedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + REPORT_TTL_MS).toISOString(),
    })
    const fact = buildLearnerStateFact(this.studentId, report)

    try {
      const stored = await this.prisma.$transaction(async (transaction) => {
        const student = await transaction.student.findUnique({
          where: { id: this.studentId },
          select: { id: true },
        })
        if (student === null) studentNotFound()

        const existing = await transaction.learnerStateReport.findUnique({
          where: { studentId_id: { studentId: this.studentId, id: input.reportId } },
        })
        if (existing !== null) {
          const parsed = parseStoredReport(existing, this.studentId)
          if (!sameInput(parsed, input)) idempotencyConflict()
          return parsed
        }

        await transaction.learnerStateReport.create({
          data: {
            id: report.reportId,
            studentId: this.studentId,
            reportedAt: new Date(report.reportedAt),
            expiresAt: new Date(report.expiresAt),
            payload: toInputJson(report),
          },
        })
        await transaction.outboxEvent.create({
          data: learnerStateOutboxEventData(this.studentId, report.reportId, fact, now),
        })
        return report
      })

      void this.outbox?.dispatchOnce()
      return stored
    } catch (cause) {
      if (!isPrismaUniqueViolation(cause)) throw cause
      const existing = await this.prisma.learnerStateReport.findUnique({
        where: { studentId_id: { studentId: this.studentId, id: input.reportId } },
      })
      if (existing === null) throw cause
      const parsed = parseStoredReport(existing, this.studentId)
      if (!sameInput(parsed, input)) idempotencyConflict()
      return parsed
    }
  }

  async current(): Promise<LearnerStateReport | null> {
    const now = this.now()
    const row = await this.prisma.learnerStateReport.findFirst({
      where: { studentId: this.studentId, expiresAt: { gt: now } },
      orderBy: [{ reportedAt: 'desc' }, { id: 'desc' }],
    })
    return row === null ? null : parseStoredReport(row, this.studentId)
  }
}
