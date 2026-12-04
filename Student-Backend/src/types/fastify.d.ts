import type { StudentPrisma } from '../db/client.js'
import type { StudentAgentClient } from '../integrations/student-agent/student-agent.client.js'
import type { OutboxDispatcher } from '../modules/outbox/outbox.service.js'

declare module 'fastify' {
  interface FastifyInstance {
    prisma: StudentPrisma
    studentAgent: StudentAgentClient
    outboxDispatcher: OutboxDispatcher
  }
}

export {}
