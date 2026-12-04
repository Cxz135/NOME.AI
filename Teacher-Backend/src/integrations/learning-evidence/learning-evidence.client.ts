import { AppError } from '../../common/errors/app-error.js'

export interface LearningEvidenceClient {
  ingestFact(event: Record<string, unknown>): Promise<void>
}

/**
 * The Teacher service never writes Profile tables directly. It sends an
 * idempotent fact to the Agent-owned evidence boundary instead.
 */
export class HttpLearningEvidenceClient implements LearningEvidenceClient {
  constructor(
    private readonly baseUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async ingestFact(event: Record<string, unknown>): Promise<void> {
    let response: Response
    try {
      response = await this.fetchImpl(`${this.baseUrl}/api/agent/profile/facts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event }),
      })
    } catch (cause) {
      throw new AppError(
        'Learning evidence service is unavailable',
        502,
        'EVIDENCE_UNAVAILABLE',
        null,
        { cause },
      )
    }

    if (!response.ok) {
      throw new AppError(
        'Learning evidence service rejected the feedback',
        502,
        'EVIDENCE_REJECTED',
      )
    }

    const payload = await response.json().catch(() => null)
    const responseData = payload as { code?: unknown } | null
    if (responseData === null || typeof responseData !== 'object' || responseData.code !== 0) {
      throw new AppError(
        'Learning evidence service returned an invalid response',
        502,
        'EVIDENCE_REJECTED',
      )
    }
  }
}
