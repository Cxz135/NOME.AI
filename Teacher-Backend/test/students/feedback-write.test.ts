import Fastify from 'fastify'
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod'
import { afterEach, expect, test, vi } from 'vitest'

import { studentsRoutes } from '../../src/modules/students/students.routes.js'

const apps: Array<ReturnType<typeof Fastify>> = []

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()))
})

test('retired teacher feedback cannot invoke the old fact writer', async () => {
  const ingestFact = vi.fn(async () => undefined)
  const app = Fastify().withTypeProvider<ZodTypeProvider>()
  apps.push(app)
  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)
  await app.register(studentsRoutes, {
    now: () => new Date('2026-08-27T10:00:00.000Z'),
    teacherId: 'teacher-001',
    learningEvidenceClient: { ingestFact },
  })

  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/teacher/students/stu-001/feedback',
    payload: {
      feedbackId: 'feedback-1',
      targetType: 'knowledge_node',
      targetId: 'integration-substitution',
      observation: '能解释第一步，但仍需提示才能选择替换对象。',
      recommendation: '下节课先口述选择替换对象的依据。',
      visibility: 'student_visible',
    },
  })

  expect(response.statusCode).toBe(410)
  expect(response.json().code).toBe('TEACHER_FEEDBACK_RETIRED')
  expect(ingestFact).not.toHaveBeenCalled()
})
