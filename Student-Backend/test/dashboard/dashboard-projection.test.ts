import { describe, expect, it } from 'vitest'

import type {
  ErrorItem,
  LearningSummary,
  Note,
  Session,
  Task,
} from '../../src/contracts/student-contracts.js'
import { buildDashboardProjection } from '../../src/modules/dashboard/dashboard-projection.js'

const now = new Date('2026-09-02T12:00:00.000Z')

function session(): Session {
  const hintLevels = [1, 2, 3, 4, 5] as const
  const base = {
    order: 1,
    type: 'choice' as const,
    topic: 'Electric field direction',
    difficulty: 2,
    content: 'Choose a direction.',
    options: ['left', 'right'],
    correctIndex: 0,
    hints: hintLevels.map((level) => ({ level, title: `H${level}`, content: `H${level}` })),
  }
  return {
    sessionId: 'session-1',
    taskId: 'task-1',
    taskTitle: 'Electric fields',
    subject: 'AS Physics',
    completedAt: '2026-09-01T12:00:00.000Z',
    timeSpent: 20,
    timeSpentSeconds: 1200,
    questions: [
      {
        ...base,
        id: 'q1',
        result: {
          status: 'correct',
          attempts: [{ answer: 'left', submittedAt: '2026-09-01T11:58:00.000Z', isCorrect: true }],
          hintsUsed: 0,
          solvedAtHintLevel: 0,
          knowledgeEvidence: {
            summary: 'Direction is uncertain.',
            nodeEvidences: [{
              nodeId: 'electric-field-direction',
              localMastery: 0.3,
              confidence: 0.8,
              role: 'primary',
              basis: ['first attempt'],
            }],
          },
        },
      },
      {
        ...base,
        id: 'q2',
        order: 2,
        result: {
          status: 'wrong',
          attempts: [{ answer: 'right', submittedAt: '2026-09-01T11:59:00.000Z', isCorrect: false }],
          hintsUsed: 1,
          solvedAtHintLevel: null,
          knowledgeEvidence: {
            summary: 'A repeated direction issue.',
            nodeEvidences: [{
              nodeId: 'electric-field-direction',
              localMastery: 0.5,
              confidence: 0.8,
              role: 'primary',
              basis: ['wrong option'],
            }],
          },
        },
      },
    ],
  }
}

describe('dashboard projection', () => {
  it('rebuilds home statistics and only exposes established weak evidence', () => {
    const tasks = [{
      id: 'task-1', title: 'Electric fields', type: 'teacher_assigned', subject: 'AS Physics',
      estimatedMinutes: 20, dueAt: '2026-09-03T12:00:00.000Z', assignedBy: 'Teacher', priority: 'P1',
      isOverdue: false, status: 'completed', completedAt: '2026-09-01T12:00:00.000Z',
    }] as Task[]
    const fallbackSummary: LearningSummary = {
      overallMastery: 99,
      weeklyCompleted: 0,
      weeklyTotal: 0,
      overdueTasks: 0,
      weakTopics: ['stale'],
      knowledgeHeatmap: [],
    }

    const result = buildDashboardProjection({
      tasks,
      sessions: [session()],
      errors: [{ status: 'pending_review' }, { status: 'mastered' }] as ErrorItem[],
      notes: [{ id: 'n1' }, { id: 'n2' }] as Note[],
      fallbackSummary,
      now,
    })

    expect(result.moduleStats).toEqual({
      notesCount: 2,
      weeklyExercises: 2,
      latestAccuracy: 50,
      pendingErrorReview: 1,
    })
    expect(result.learningSummary).toMatchObject({
      overallMastery: 40,
      weeklyCompleted: 1,
      weeklyTotal: 1,
      weakTopics: ['Electric field direction'],
      knowledgeHeatmap: [{
        topicId: 'electric-field-direction',
        mastery: 40,
        confidence: 80,
        evidenceCount: 2,
      }],
    })
  })
})
