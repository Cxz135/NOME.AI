import { expect, test } from 'vitest'

import { buildCoachAssessment } from './coachAssessment'

test('turns consumed node evidence into concise coach strengths and next target', () => {
  const session = {
    questions: [
      {
        id: 'q1',
        result: { knowledgeEvidence: { summary: 'Independent success', nodeEvidences: [
          { nodeId: 'electric-field', localMastery: 0.85, confidence: 0.8, role: 'primary' },
        ] } },
      },
      {
        id: 'q2',
        result: { knowledgeEvidence: { summary: 'Repeated distractors', nodeEvidences: [
          { nodeId: 'electric-field-lines', localMastery: 0.25, confidence: 0.8, role: 'primary' },
        ] } },
      },
    ],
  }

  const assessment = buildCoachAssessment(session)
  expect(assessment.strong[0].nodeId).toBe('electric-field')
  expect(assessment.target.nodeId).toBe('electric-field-lines')
  expect(assessment.interpretation).toMatch(/verified next/i)
})

test('does not treat duplicate variants from one question family as independent evidence', () => {
  const evidence = { summary: 'Same source variant', nodeEvidences: [
    { nodeId: 'electric-field', localMastery: 0.9, confidence: 0.8, role: 'primary' },
  ] }
  const assessment = buildCoachAssessment({ questions: [
    { id: 'q1', questionFamilyId: 'family-1', result: { knowledgeEvidence: evidence } },
    { id: 'q1-variant', questionFamilyId: 'family-1', result: { knowledgeEvidence: evidence } },
  ] })

  expect(assessment.nodes[0].evidenceCount).toBe(1)
})
