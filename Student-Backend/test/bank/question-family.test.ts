import { describe, expect, it } from 'vitest'

import {
  buildQuestionFamilyId,
  questionFamilySignature,
} from '../../prisma/question-family.js'

describe('question family fingerprint', () => {
  const question = {
    type: 'choice',
    content: 'What is the electric field strength? ',
    options: [' 2 N C⁻¹', '4 N C⁻¹'],
    correctIndex: 1,
    imageDescription: 'Two parallel plates.',
  }

  it('groups exact duplicates despite harmless unicode and whitespace differences', () => {
    const duplicate = {
      ...question,
      content: '  What   is the electric field strength?',
      options: ['2 N C−1', '4 N C−1'],
    }

    expect(questionFamilySignature(duplicate)).toBe(questionFamilySignature(question))
    expect(buildQuestionFamilyId(duplicate)).toBe(buildQuestionFamilyId(question))
  })

  it('does not merge questions merely because they share a chapter', () => {
    expect(buildQuestionFamilyId({
      ...question,
      content: 'What is the force on the electron?',
    })).not.toBe(buildQuestionFamilyId(question))
  })

  it('keeps changed answers or diagrams in different evidence families', () => {
    expect(buildQuestionFamilyId({ ...question, correctIndex: 0 }))
      .not.toBe(buildQuestionFamilyId(question))
    expect(buildQuestionFamilyId({ ...question, imageDescription: 'Two point charges.' }))
      .not.toBe(buildQuestionFamilyId(question))
  })
})
