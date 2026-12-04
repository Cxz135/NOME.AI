import type { Session } from '../../contracts/student-contracts.js'
import type { LearningSessionEventRequest } from '../../integrations/student-agent/student-agent.contracts.js'

/** Build the immutable Agent ingress bundle stored in the transactional outbox. */
export function buildSessionLearningEvent(
  studentId: string,
  session: Session,
): LearningSessionEventRequest {
  const eventId = `session:${studentId}:${session.sessionId}`
  return {
    event: {
      schemaVersion: 1,
      eventId,
      eventType: 'session.completed',
      occurredAt: session.completedAt,
      actor: 'student',
      source: 'student_backend',
      studentId,
      correlationId: session.sessionId,
      payload: {
        sessionId: session.sessionId,
        subject: session.subject,
        timeSpentSeconds: session.timeSpentSeconds,
        questions: session.questions.map((question) => ({
          questionId: question.id,
          ...(question.questionFamilyId === undefined
            ? {}
            : { questionFamilyId: question.questionFamilyId }),
          topic: question.topic,
          ...(question.knowledgeNodeId === undefined
            ? {}
            : { knowledgeNodeId: question.knowledgeNodeId }),
          status: question.result.status,
          hintsUsed: question.result.hintsUsed,
          attemptCount: question.result.attempts.length,
          ...(question.result.attempts[0] === undefined
            ? {}
            : { firstAttemptCorrect: question.result.attempts[0].isCorrect }),
          attempts: question.result.attempts.map((attempt) => ({
            answer: attempt.answer,
            ...(attempt.normalizedAnswer === undefined
              ? {}
              : { normalizedAnswer: attempt.normalizedAnswer }),
            submittedAt: attempt.submittedAt,
            isCorrect: attempt.isCorrect,
          })),
        })),
      },
    },
    inferences: session.questions.flatMap((question) => {
      const result = question.result
      const items: LearningSessionEventRequest['inferences'] = []
      if (result.errorType !== undefined) {
        items.push({
          schemaVersion: 1,
          inferenceId: `diagnosis:${studentId}:${session.sessionId}:${question.id}`,
          inferenceType: 'question.diagnosis',
          status: 'candidate',
          studentId,
          sourceEventIds: [eventId],
          confidence: result.diagnosisConfidence ?? 0.5,
          producer: {
            producerId: 'student-agent.diagnosis',
            producerVersion: 'v1',
          },
          payload: {
            questionId: question.id,
            errorType: result.errorType,
            ...(result.whereWrong === undefined ? {} : { whereWrong: result.whereWrong }),
            ...(result.whyWrong === undefined ? {} : { whyWrong: result.whyWrong }),
          },
        })
      }
      if (result.knowledgeEvidence !== undefined) {
        const evidence = result.knowledgeEvidence
        items.push({
          schemaVersion: 1,
          inferenceId: `learning-evidence:${studentId}:${session.sessionId}:${question.id}`,
          inferenceType: 'question.learning_evidence',
          status: 'candidate',
          studentId,
          sourceEventIds: [eventId],
          confidence: Math.max(...evidence.nodeEvidences.map(({ confidence }) => confidence)),
          producer: {
            producerId: 'student-agent.question-evidence',
            producerVersion: 'v1',
          },
          payload: {
            questionId: question.id,
            ...(question.questionFamilyId === undefined
              ? {}
              : { questionFamilyId: question.questionFamilyId }),
            summary: evidence.summary,
            nodeEvidences: evidence.nodeEvidences,
            ...(evidence.unmappedCapabilities === undefined
              ? {}
              : { unmappedCapabilities: evidence.unmappedCapabilities }),
          },
        })
      }
      return items
    }),
  }
}
