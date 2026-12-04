import { describe, expect, it } from 'vitest'

import { learningSessionEventRequestSchema } from '../../src/integrations/student-agent/student-agent.contracts.js'

function bundle() {
  const eventId = 'session:student-1:session-1'
  return {
    event: {
      schemaVersion: 1,
      eventId,
      eventType: 'session.completed',
      occurredAt: '2026-08-31T10:00:00.000Z',
      actor: 'student',
      source: 'student_backend',
      studentId: 'student-1',
      payload: {
        sessionId: 'session-1',
        subject: 'AS Physics',
        timeSpentSeconds: 120,
        questions: [{
          questionId: 'q1',
          questionFamilyId: 'family-1',
          topic: 'Electric fields',
          knowledgeNodeId: 'electric-field-direction',
          status: 'correct',
          hintsUsed: 0,
          attemptCount: 1,
          firstAttemptCorrect: true,
          attempts: [{
            answer: 'A',
            normalizedAnswer: 'A',
            submittedAt: '2026-08-31T09:59:00.000Z',
            isCorrect: true,
          }],
        }],
      },
    },
    inferences: [{
      schemaVersion: 1,
      inferenceId: 'learning-evidence:student-1:session-1:q1',
      inferenceType: 'question.learning_evidence',
      status: 'candidate',
      studentId: 'student-1',
      sourceEventIds: [eventId],
      confidence: 0.75,
      producer: {
        producerId: 'student-agent.question-evidence',
        producerVersion: 'v1',
      },
      payload: {
        questionId: 'q1',
        questionFamilyId: 'family-1',
        summary: 'Independent first-attempt success.',
        nodeEvidences: [{
          nodeId: 'electric-field-direction',
          localMastery: 0.85,
          confidence: 0.75,
          role: 'primary',
          basis: ['first_attempt_correct'],
        }],
        unmappedCapabilities: [],
      },
    }],
  }
}

describe('learning evidence handoff', () => {
  it('keeps facts and bounded candidate inference parseable together', () => {
    expect(learningSessionEventRequestSchema.parse(bundle())).toEqual(bundle())
  })

  it('rejects duplicate node ids and overconfident LLM evidence', () => {
    const duplicate = bundle()
    const duplicateInference = duplicate.inferences[0]!
    const primaryEvidence = duplicateInference.payload.nodeEvidences[0]!
    duplicateInference.payload.nodeEvidences.push({
      ...primaryEvidence,
      role: 'alternative',
    })
    expect(learningSessionEventRequestSchema.safeParse(duplicate).success).toBe(false)

    const overconfident = bundle()
    overconfident.inferences[0]!.payload.nodeEvidences[0]!.confidence = 0.9
    expect(learningSessionEventRequestSchema.safeParse(overconfident).success).toBe(false)
  })
})
