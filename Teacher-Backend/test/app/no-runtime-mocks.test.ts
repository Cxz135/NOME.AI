import { afterEach, expect, test } from 'vitest'

import { buildApp } from '../../src/app.js'
import { parseEnv } from '../../src/config/env.js'

const apps: Array<ReturnType<typeof buildApp>> = []

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()))
})

test('presentation-only teacher routes are not exposed as successful APIs', async () => {
  const app = buildApp({
    env: parseEnv({
      DATABASE_URL: 'file:./prisma/test.db',
      LOG_LEVEL: 'silent',
      CORS_ORIGINS: 'http://localhost:8765',
    }),
    learningEvidenceClient: { ingestFact: async () => undefined },
  })
  apps.push(app)

  for (const url of [
    '/api/v1/teacher/dashboard',
    '/api/v1/teacher/courses',
    '/api/v1/teacher/assignments',
    '/api/v1/teacher/reports/overview',
    '/api/v1/teacher/students',
    '/api/v1/teacher/students/stu-001/knowledge-graph',
    '/api/v1/teacher/students/stu-001/suggestions',
  ]) {
    const response = await app.inject({ method: 'GET', url })
    expect(response.statusCode, url).toBe(404)
  }
})
