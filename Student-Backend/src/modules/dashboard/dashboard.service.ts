import { AppError } from '../../common/errors/app-error.js'
import {
  learningSummarySchema,
  noteSchema,
  sessionSchema,
  taskSchema,
  type ErrorItem,
} from '../../contracts/student-contracts.js'
import type { StudentPrisma } from '../../db/client.js'
import { parseStoredErrorAggregate } from '../errors/error-cards.js'
import { buildDashboardProjection } from './dashboard-projection.js'

function storedDataInvalid(cause: unknown): never {
  throw new AppError('Stored student data is invalid', 500, 'STORED_DATA_INVALID', null, { cause })
}

export class DashboardService {
  constructor(
    private readonly prisma: StudentPrisma,
    private readonly studentId: string,
    private readonly now: () => Date,
  ) {}

  async getDashboard() {
    const [student, taskRows, sessionRows, errorRows, noteRows] = await this.prisma.$transaction([
      this.prisma.student.findUnique({
        where: { id: this.studentId },
        select: { learningSummary: true },
      }),
      this.prisma.task.findMany({ where: { studentId: this.studentId }, orderBy: { id: 'asc' } }),
      this.prisma.session.findMany({ where: { studentId: this.studentId }, orderBy: { submittedAt: 'asc' } }),
      this.prisma.errorItem.findMany({ where: { studentId: this.studentId }, orderBy: { id: 'asc' } }),
      this.prisma.note.findMany({ where: { studentId: this.studentId }, orderBy: { updatedAtValue: 'desc' } }),
    ])
    if (student === null) throw new AppError('Student not found', 404, 'NOT_FOUND')

    try {
      const tasks = taskRows.map((row) => {
        const task = taskSchema.parse(row.payload)
        if (task.id !== row.id || task.type !== row.type || task.status !== row.status) {
          throw new Error(`Stored task ${row.id} metadata mismatch`)
        }
        return task
      })
      const sessions = sessionRows.map((row) => {
        const session = sessionSchema.parse(row.payload)
        if (session.sessionId !== row.id || session.taskId !== row.taskId) {
          throw new Error(`Stored session ${row.id} metadata mismatch`)
        }
        return session
      })
      const errors: ErrorItem[] = errorRows.map((row) => {
        const error = parseStoredErrorAggregate(row.payload).error
        if (error.id !== row.id || error.questionId !== row.questionId || error.status !== row.status) {
          throw new Error(`Stored error ${row.id} metadata mismatch`)
        }
        return error
      })
      const notes = noteRows.map((row) => {
        const note = noteSchema.parse(row.payload)
        if (note.id !== row.id || note.version !== row.version) {
          throw new Error(`Stored note ${row.id} metadata mismatch`)
        }
        return note
      })
      return buildDashboardProjection({
        tasks,
        sessions,
        errors,
        notes,
        fallbackSummary: learningSummarySchema.parse(student.learningSummary),
        now: this.now(),
      })
    } catch (cause) {
      if (cause instanceof AppError) throw cause
      return storedDataInvalid(cause)
    }
  }
}
