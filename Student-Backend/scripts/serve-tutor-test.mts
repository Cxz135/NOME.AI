// Explicit isolated demo seeding. Never reads DATABASE_URL from an application .env.
import { readFileSync } from 'node:fs'
import { createPrisma } from '../src/db/client.js'
import { normalizeSet } from '../prisma/import-questions.js'
import { toInputJson } from '../src/db/json.js'
import { buildApp } from '../src/app.js'
import { parseEnv } from '../src/config/env.js'
import { seedStudentData, createStudentSeedData } from '../prisma/seed-data.js'

const url = process.env.NOME_TEST_DATABASE_URL!
if (new URL(url).pathname !== '/nome_m8_test' || new URL(url).hostname !== '127.0.0.1') {
  throw Error('Isolated database required')
}
const db = createPrisma(url), actor = process.env.STUDENT_ID!
await seedStudentData(db, createStudentSeedData(actor))

const bankFiles = [
  'question-bank-electric-fields-foundation.v1.json',
  'question-bank-electric-direction-assessment.v1.json',
  'question-bank-electric-field-definition-probes.v1.json',
  'question-bank-electric-field-line-diagnosis.v1.json',
  'question-bank-9702-12.json',
  'question-bank-9702-11-2010-mj.v2.json',
  'question-bank-9702-11-2011-mj.v2.json',
  'question-bank-9702-11-2012-mj.v2.json',
  'question-bank-9702-12-2010-mj.v2.json',
  'question-bank-9702-13-2010-mj.v2.json',
  'question-bank-9702-13-2011-mj.v2.json',
]
for (const filename of bankFiles) {
  const bank = JSON.parse(readFileSync(new URL('../prisma/' + filename, import.meta.url), 'utf8'))
  for (const raw of bank.exerciseSets) {
    const set = normalizeSet(raw, bank.subject)
    await db.exerciseSet.upsert({
      where: { studentId_id: { studentId: actor, id: set.id! } },
      create: { studentId: actor, id: set.id!, kind: 'bank', payload: toInputJson(set) },
      update: {},
    })
  }
}
const app = buildApp({ env: parseEnv(process.env), prisma: db, startOutboxWorker: true })
await app.listen({ host: '127.0.0.1', port: Number(process.env.PORT) })
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, async () => { await app.close(); await db.$disconnect(); process.exit(0) })
}
