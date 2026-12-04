import { describe, expect, it } from 'vitest'

import {
  recommendationLimitForLearnerState,
  recommendationPacingMessage,
} from './recommendationPolicy'

describe('recommendation pacing', () => {
  it('shows one focused recommendation for a heavy or short study window', () => {
    expect(recommendationLimitForLearnerState({ studyLoad: 'heavy', availableMinutes: 120, confidence: 'high' })).toBe(1)
    expect(recommendationLimitForLearnerState({ studyLoad: 'normal', availableMinutes: 30, confidence: 'medium' })).toBe(1)
  })

  it('increases choices only when the current plan has room', () => {
    expect(recommendationLimitForLearnerState({ studyLoad: 'normal', availableMinutes: 60, confidence: 'medium' })).toBe(2)
    expect(recommendationLimitForLearnerState({ studyLoad: 'light', availableMinutes: 120, confidence: 'high' })).toBe(3)
    expect(recommendationLimitForLearnerState(null)).toBe(3)
  })

  it('explains when valid recommendations were intentionally hidden', () => {
    expect(recommendationPacingMessage({ studyLoad: 'heavy' }, 1, 3)).toContain('one focused option')
    expect(recommendationPacingMessage(null, 3, 3)).toBeNull()
  })
})
