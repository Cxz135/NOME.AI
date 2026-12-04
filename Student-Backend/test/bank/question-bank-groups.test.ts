import { describe, expect, it } from 'vitest'

import { toQuestionGroupSets } from '../../prisma/question-bank-groups.js'

const hints = ([1, 2, 3, 4, 5] as const).map((level) => ({
  level,
  title: `Hint ${level}`,
  content: `Hint ${level}`,
}))

function paper(questionCount = 23) {
  return {
    id: 'bank-paper',
    taskId: null,
    title: 'Paper title',
    subject: 'AS Physics',
    questions: Array.from({ length: questionCount }, (_, index) => ({
      id: `q-${index + 1}`,
      order: index + 1,
      type: 'choice' as const,
      topic: 'Electricity',
      difficulty: 2,
      content: `Question ${index + 1}`,
      options: ['A', 'B', 'C', 'D'],
      correctIndex: 0,
      hints,
    })),
  }
}

describe('question-bank grouping', () => {
  it('keeps paper order and creates stable ten-question bank ids', () => {
    const groups = toQuestionGroupSets(paper())

    expect(groups.map(({ id, questions }) => ({
      id,
      orders: questions.map(({ order }) => order),
    }))).toEqual([
      { id: 'bank-paper-q01-q10', orders: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] },
      { id: 'bank-paper-q11-q20', orders: [11, 12, 13, 14, 15, 16, 17, 18, 19, 20] },
      { id: 'bank-paper-q21-q23', orders: [21, 22, 23] },
    ])
  })

  it('rejects an invalid group size', () => {
    expect(() => toQuestionGroupSets(paper(), 0)).toThrow(/positive integer/i)
  })
})
