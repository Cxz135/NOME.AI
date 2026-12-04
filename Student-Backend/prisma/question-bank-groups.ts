import { exerciseSetSchema, type ExerciseSet } from '../src/contracts/student-contracts.js'

export const DEFAULT_BANK_GROUP_SIZE = 10

function paddedOrder(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * Preserve paper order while turning one paper into normal-length practice
 * sessions. Question order remains the original paper order so the exercise
 * screen can still display Q11-Q20 instead of renumbering every group to Q1.
 */
export function toQuestionGroupSets(
  set: ExerciseSet,
  groupSize = DEFAULT_BANK_GROUP_SIZE,
): ExerciseSet[] {
  if (!Number.isInteger(groupSize) || groupSize < 1) {
    throw new Error('Question-bank group size must be a positive integer')
  }

  const groups: ExerciseSet[] = []
  for (let start = 0; start < set.questions.length; start += groupSize) {
    const questions = set.questions.slice(start, start + groupSize)
    const firstOrder = questions[0]?.order ?? start + 1
    const lastOrder = questions.at(-1)?.order ?? start + questions.length
    const baseId = set.id ?? 'bank'

    groups.push(exerciseSetSchema.parse({
      ...set,
      id: `${baseId}-q${paddedOrder(firstOrder)}-q${paddedOrder(lastOrder)}`,
      taskId: null,
      title: `${set.title} · Questions ${firstOrder}–${lastOrder}`,
      questions,
    }))
  }
  return groups
}
