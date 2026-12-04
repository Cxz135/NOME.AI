import type { LearnerStateFactRequest } from '../../integrations/student-agent/student-agent.contracts.js'
import type { LearnerStateReport } from './learner-state.contracts.js'

export function buildLearnerStateFact(
  studentId: string,
  report: LearnerStateReport,
): LearnerStateFactRequest {
  const eventId = `learner-state:${studentId}:${report.reportId}`
  return {
    event: {
      schemaVersion: 1,
      eventId,
      eventType: 'learner.state_reported',
      occurredAt: report.reportedAt,
      actor: 'student',
      source: 'student_app',
      studentId,
      correlationId: eventId,
      payload: {
        reportId: report.reportId,
        studyLoad: report.studyLoad,
        availableMinutes: report.availableMinutes,
        confidence: report.confidence,
        wantsHelp: report.wantsHelp,
        expiresAt: report.expiresAt,
        visibility: 'student_only',
      },
    },
  }
}
