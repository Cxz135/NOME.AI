import { retiredLearningRoutes } from './modules/tutor/retired.js'
import { tutorRoutes } from './modules/tutor/routes.js'
import cors from '@fastify/cors'
import swagger from '@fastify/swagger'
import swaggerUi from '@fastify/swagger-ui'
import Fastify from 'fastify'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  jsonSchemaTransform,
  serializerCompiler,
  type ZodTypeProvider,
  validatorCompiler,
} from 'fastify-type-provider-zod'
import { z } from 'zod'

import { installErrorHandlers } from './common/http/error-handler.js'
import { fail, ok } from './common/http/envelope.js'
import { serializeError } from './common/logging/error-serializer.js'
import type { Env } from './config/env.js'
import type { StudentPrisma } from './db/client.js'
import { createHttpStudentAgentClient } from './integrations/student-agent/http-student-agent.client.js'
import type { StudentAgentClient } from './integrations/student-agent/student-agent.client.js'
import { AgentDomainError } from './integrations/student-agent/student-agent.errors.js'
import { noteRoutes } from './modules/notes/note.routes.js'
import { OutboxDispatcher, PrismaOutboxStore } from './modules/outbox/outbox.service.js'
import { materialRoutes } from './modules/materials/material.routes.js'
import { settingsRoutes } from './modules/settings/settings.routes.js'

interface BuildAppOptions {
  env: Env
  loggerStream?: { write(message: string): void }
  prisma: StudentPrisma
  now?: () => Date
  createId?: () => string
  studentAgentClient?: StudentAgentClient
  startOutboxWorker?: boolean
}

const corsMethods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']

const healthEnvelopeSchema = z.object({
  code: z.literal(0),
  message: z.literal('ok'),
  data: z.object({
    status: z.literal('ok'),
  }),
})

export function buildApp({
  env,
  loggerStream,
  prisma,
  now = () => new Date(),
  createId = () => crypto.randomUUID(),
  studentAgentClient,
  startOutboxWorker = false,
}: BuildAppOptions) {
  let logRawRouterRejection = () => undefined
  const invalidRequestBody = JSON.stringify(fail('INVALID_INPUT', 'Invalid request'))
  const rejectRawRouterRequest = (
    _path: string,
    request: IncomingMessage,
    response: ServerResponse,
  ) => {
    try {
      logRawRouterRejection()
    } catch {
      // A logging transport failure must not prevent the safe rejection.
    }

    if (response.destroyed || response.writableEnded || response.headersSent) return

    const origin = request.headers.origin
    const headers: Record<string, string | number> = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(invalidRequestBody),
      Vary: 'Origin',
    }
    if (origin !== undefined && env.CORS_ORIGINS.includes(origin)) {
      headers['Access-Control-Allow-Origin'] = origin
    }

    try {
      response.writeHead(400, headers)
      response.end(invalidRequestBody)
    } catch {
      if (!response.destroyed) response.destroy()
    }
  }

  const app = Fastify({
    routerOptions: {
      onBadUrl: rejectRawRouterRequest,
      onMaxParamLength: rejectRawRouterRequest,
    },
    logger: {
      level: env.LOG_LEVEL,
      serializers: {
        err: serializeError,
      },
      ...(loggerStream === undefined ? {} : { stream: loggerStream }),
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'request.headers.authorization',
          'request.headers.cookie',
          'headers.authorization',
          'headers.cookie',
          'cookies',
          '*.cookies',
          'DATABASE_URL',
          '*.DATABASE_URL',
          'LEARNING_FACT_TOKEN',
          '*.LEARNING_FACT_TOKEN',
          'databaseUrl',
          '*.databaseUrl',
          'database_url',
          '*.database_url',
          'password',
          '*.password',
          'secret',
          '*.secret',
          'token',
          '*.token',
        ],
        censor: '[REDACTED]',
      },
    },
  }).withTypeProvider<ZodTypeProvider>()

  logRawRouterRejection = () => {
    app.log.warn(
      {
        event: 'raw_router_rejection',
        reason: 'invalid_request_target',
      },
      'Raw router request rejected',
    )
  }

  app.decorate('prisma', prisma)
  const httpStudentAgent = createHttpStudentAgentClient({
      baseUrl: env.AGENT_BASE_URL,
      timeoutMs: env.AGENT_TIMEOUT_MS,
      ...(env.LEARNING_FACT_TOKEN===undefined?{}:{learningFactToken:env.LEARNING_FACT_TOKEN}),
    })
  const studentAgent = studentAgentClient ?? {
    recordLearningSession: httpStudentAgent.recordLearningSession!,
    recordLearningFact: httpStudentAgent.recordLearningFact!,
    recordLearningEpisode: httpStudentAgent.recordLearningEpisode!,
    async classifyMaterial() {
      // The teammate Agent has not published an ingestion/reference contract yet.
      // Do not fabricate classifications from browser-supplied metadata alone.
      throw new AgentDomainError('CONTENT_UNAVAILABLE')
    },
    generateQuestionVariant: httpStudentAgent.generateQuestionVariant,
    generateErrorVariant: httpStudentAgent.generateErrorVariant,
  }
  app.decorate('studentAgent', studentAgent)
  const outboxDispatcher = new OutboxDispatcher(
    new PrismaOutboxStore(prisma),
    studentAgent,
    app.log,
    { now },
  )
  app.decorate('outboxDispatcher', outboxDispatcher)
  app.addHook('onClose', () => outboxDispatcher.stop())
  if (startOutboxWorker) {
    app.addHook('onReady', () => outboxDispatcher.start())
  }

  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)

  app.register(cors, {
    origin: env.CORS_ORIGINS,
    methods: corsMethods,
  })
  app.register(swagger, {
    openapi: {
      info: {
        title: 'NOME.AI Student API',
        version: '1.0.0',
      },
    },
    transform: jsonSchemaTransform,
  })
  app.register(swaggerUi, {
    routePrefix: '/documentation',
    staticCSP: true,
  })

  installErrorHandlers(app)

  app.register(async (routes) => {
    const typedRoutes = routes.withTypeProvider<ZodTypeProvider>()
    typedRoutes.get(
      '/health',
      {
        schema: {
          response: {
            200: healthEnvelopeSchema,
          },
        },
      },
      async () => ok({ status: 'ok' as const }),
    )
  })

  retiredLearningRoutes(app)
  app.register(noteRoutes, { studentId: env.STUDENT_ID })
  app.register(materialRoutes, { studentId: env.STUDENT_ID, databaseUrl: env.DATABASE_URL, now, createId })
  if(env.TUTOR_ENABLED) app.register(tutorRoutes,{studentId:env.STUDENT_ID,origin:env.AGENT_BASE_URL,token:env.LEARNING_FACT_TOKEN!})
  app.register(settingsRoutes, { studentId: env.STUDENT_ID })

  return app
}
