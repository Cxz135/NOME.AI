import { afterEach, describe, expect, it, vi } from 'vitest'

import { ProfileService } from '../../src/modules/profile/profile.service.js'

afterEach(() => vi.unstubAllGlobals())

const hints = ([1, 2, 3, 4, 5] as const).map((level) => ({
  level,
  title: `Hint ${level}`,
  content: `Hint ${level}`,
}))

function prisma() {
  return {
    student: { findUnique: vi.fn().mockResolvedValue({
      learningSummary: {
        overallMastery: 0,
        weeklyCompleted: 0,
        weeklyTotal: 0,
        overdueTasks: 0,
        weakTopics: [],
        knowledgeHeatmap: [],
      },
    }) },
    session: { findMany: vi.fn().mockResolvedValue([]) },
    errorItem: { findMany: vi.fn().mockResolvedValue([]) },
    exerciseSet: { findMany: vi.fn().mockResolvedValue([{
      id: 'drill-electric-field',
      kind: 'bank',
      payload: {
        id: 'drill-electric-field',
        taskId: null,
        title: 'Electric field drill',
        subject: 'AS Physics',
        collectionType: 'topic_drill',
        questions: [{
          id: 'q1', order: 1, type: 'choice', topic: 'Electric field direction', difficulty: 1,
          content: 'Choose the direction.', options: ['A', 'B'], correctIndex: 0,
          hints, knowledgeNodeId: 'determine-electric-force-direction',
        }],
      },
    }]) },
  }
}

describe('evidence-backed profile state', () => {
  it('keeps mastery and confidence separate in the student profile', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: { knowledge_states: [{
        node_id: 'determine-electric-force-direction',
        proficiency_estimate: 0.35,
        confidence: 0.72,
        direct_evidence_count: 5,
        distinct_family_count: 3,
        updated_at: '2026-08-31T10:00:00.000Z',
      }] } }),
    }))

    const profile = await new ProfileService(
      prisma() as never,
      'student-1',
      'http://agent.test',
    ).getProfile()

    expect(profile.knowledgeStates).toEqual([{
      nodeId: 'determine-electric-force-direction',
      name: 'Electric field direction',
      mastery: 35,
      confidence: 72,
      directEvidenceCount: 5,
      distinctFamilyCount: 3,
      status: 'needs_work',
      updatedAt: '2026-08-31T10:00:00.000Z',
    }])
    expect(profile.profileOverview).toMatchObject({
      currentScore: 35,
      targetScore: 80,
      weeklyChange: null,
    })
    expect(profile.knowledgeGraph['AS Physics']).toMatchObject({
      nodes: [expect.objectContaining({ id: 'determine-electric-force-direction', mastery: 35 })],
      edges: [],
    })
  })

  it('degrades to an empty long-term view while the Agent is offline', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const profile = await new ProfileService(prisma() as never, 'student-1').getProfile()
    expect(profile.knowledgeStates).toEqual([])
  })
})
