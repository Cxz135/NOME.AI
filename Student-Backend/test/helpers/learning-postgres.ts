import { createPrisma } from '../../src/db/client.js'

// Never fall back to .env or the application's database. This suite resets only
// an explicitly provided disposable database, with its own database/user names.
export function learningTestUrl():string {
  const raw=process.env.NOME_TEST_DATABASE_URL
  if(!raw) throw new Error('Run npm run test:learning for an isolated PostgreSQL database')
  const url=new URL(raw)
  if(url.protocol!=='postgresql:' || !['127.0.0.1','localhost'].includes(url.hostname)
      || url.pathname!=='/nome_m8_test' || url.username!=='nome_m8_test' || url.search)
    throw new Error('Refusing a non-isolated test database')
  return raw
}
export const createLearningTestPrisma=()=>createPrisma(learningTestUrl())
