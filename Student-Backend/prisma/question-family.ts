import { createHash } from 'node:crypto'

export const QUESTION_FAMILY_METHOD = 'exact-content-options-answer-image.v1'

interface FamilyQuestion {
  type: unknown
  content: unknown
  options?: unknown
  correctIndex?: unknown
  imageDescription?: unknown
}

function normalizeText(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .trim()
}

export function questionFamilySignature(question: FamilyQuestion): string {
  return JSON.stringify({
    method: QUESTION_FAMILY_METHOD,
    type: normalizeText(question.type),
    content: normalizeText(question.content),
    options: Array.isArray(question.options)
      ? question.options.map((option) => normalizeText(option))
      : [],
    correctIndex: typeof question.correctIndex === 'number' ? question.correctIndex : null,
    imageDescription: normalizeText(question.imageDescription),
  })
}

export function buildQuestionFamilyId(question: FamilyQuestion): string {
  const digest = createHash('sha256')
    .update(questionFamilySignature(question))
    .digest('hex')
    .slice(0, 16)
  return `qf-exact-v1-${digest}`
}
