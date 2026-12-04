import { afterEach, describe, expect, it, vi } from 'vitest'

import { BankService } from '../../src/modules/bank/bank.service.js'

afterEach(() => vi.unstubAllGlobals())

const hints = [1, 2, 3, 4, 5].map((level) => ({
  level,
  title: `Hint ${level}`,
  content: `Hint ${level}`,
}))

function question(
  id: string,
  familyId: string,
  nodeId: string,
  topic = 'Electricity',
) {
  return {
    id,
    order: 1,
    type: 'choice',
    topic,
    difficulty: 2,
    content: `Question ${id}`,
    options: ['A', 'B', 'C', 'D'],
    correctIndex: 0,
    hints,
    knowledgeNodeId: nodeId,
    questionFamilyId: familyId,
  }
}

function row(id: string, value: ReturnType<typeof question>) {
  return {
    id,
    studentId: 'student-1',
    kind: 'bank',
    payload: {
      id,
      taskId: null,
      title: id,
      subject: 'AS Physics',
      collectionType: 'topic_drill',
      questions: [value],
    },
  }
}

function service(
  rows: Array<ReturnType<typeof row>>,
  weakTopics = ['Electricity'],
  sessions: Array<Record<string, unknown>> = [],
) {
  const prisma = {
    exerciseSet: { findMany: vi.fn().mockResolvedValue(rows) },
    session: { findMany: vi.fn().mockResolvedValue(sessions) },
    student: {
      findUnique: vi.fn().mockResolvedValue({
        learningSummary: {
          overallMastery: 0,
          weeklyCompleted: 0,
          weeklyTotal: 0,
          overdueTasks: 0,
          weakTopics,
          knowledgeHeatmap: [],
        },
      }),
    },
  }
  return new BankService(prisma as never, 'student-1', 'http://agent.test')
}

describe('bank question-family boundaries', () => {
  it('lists one entry per practice set while preserving question-level families internally', async () => {
    const bank = service([
      row('q-1', question('q-1', 'family-a', 'electric-field')),
      row('q-2', question('q-2', 'family-a', 'electric-field')),
      row('q-3', question('q-3', 'family-b', 'electric-field')),
    ])

    await expect(bank.listQuestions()).resolves.toHaveLength(3)
  })

  it('projects persisted bank-session outcomes instead of placeholder status and accuracy', async () => {
    const source = question('q-1', 'family-a', 'electric-field')
    const completedAt = '2026-09-01T10:00:00.000Z'
    const bank = service(
      [row('set-1', source)],
      [],
      [{
        id: 'session-1',
        submittedAt: new Date(completedAt),
        payload: {
          sessionId: 'session-1',
          taskId: null,
          taskTitle: 'set-1',
          subject: 'AS Physics',
          completedAt,
          timeSpent: 1,
          timeSpentSeconds: 60,
          questions: [{
            ...source,
            result: {
              status: 'correct',
              attempts: [{ answer: 'A', submittedAt: completedAt, isCorrect: true }],
              hintsUsed: 0,
              solvedAtHintLevel: 0,
            },
          }],
        },
      }],
    )

    await expect(bank.listQuestions()).resolves.toMatchObject([{
      id: 'q-1',
      attemptCount: 1,
      correctRate: 100,
      studentStatus: 'correct',
    }])
  })

  it('excludes the source family and returns an independent same-node question first', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: { contrasted: [], siblings: [], children: [] } }),
    }))
    const bank = service([
      row('q-source', question('q-source', 'family-a', 'electric-field')),
      row('q-copy', question('q-copy', 'family-a', 'electric-field')),
      row('q-independent', question('q-independent', 'family-b', 'electric-field')),
    ])

    await expect(bank.listSimilarQuestions('q-source')).resolves.toMatchObject([
      { id: 'q-independent', relation: 'same_node' },
    ])
  })

  it('does not recommend the same family twice for repeated weak-topic labels', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: { knowledge_states: [] } }),
    }))
    const bank = service([
      row('q-1', question('q-1', 'family-a', 'electric-field')),
      row('q-2', question('q-2', 'family-a', 'electric-field')),
      row('q-3', question('q-3', 'family-b', 'electric-field')),
    ], ['Electricity', 'Electricity', 'Electricity'])

    const recommendations = await bank.listRecommendations()
    expect(recommendations.map(({ questionId, setId }) => ({ questionId, setId }))).toEqual([
      { questionId: 'q-1', setId: 'q-1' },
      { questionId: 'q-3', setId: 'q-3' },
    ])
  })

  it('prefers an evidence-backed weak node over a broad topic label', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: { knowledge_states: [{
        node_id: 'electric-field-lines',
        proficiency_estimate: 0.3,
        confidence: 0.7,
      }] } }),
    }))
    const bank = service([
      row('drill-field', question('q-field', 'family-field', 'electric-field')),
      row('drill-lines', question('q-lines', 'family-lines', 'electric-field-lines')),
    ], [])

    await expect(bank.listRecommendations()).resolves.toMatchObject([
      {
        questionId: 'q-lines',
        setId: 'drill-lines',
        knowledgeNodeId: 'electric-field-lines',
      },
    ])
  })
})
