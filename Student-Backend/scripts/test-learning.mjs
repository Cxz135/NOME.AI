// Disposable real PostgreSQL + Python HTTP consumer. No application .env DB use.
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

if(Number(process.versions.node.split('.')[0])<24) throw new Error('Use Node 24 or later for the M8 test runner')
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..')
const backend=resolve(root,'../backend')
const container=`nome-m8-test-${randomUUID()}`
const token=randomUUID()
let python
const fixtureDir=mkdtempSync(resolve(tmpdir(),'nome-m9-fixtures-'))
function run(command,args,options={}) {
  const result=spawnSync(command,args,{cwd:root,encoding:'utf8',...options})
  if(result.status!==0) throw new Error(`${command} failed: ${result.stderr || result.stdout || result.error}`)
  return result.stdout.trim()
}
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
async function freePort() {
  const server=createServer()
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
  const port=server.address().port
  await new Promise(resolve=>server.close(resolve))
  return port
}
try {
  run('docker',['run','--detach','--rm','--pull','never','--name',container,
    '--label','nome.purpose=m8-isolated-test','-e','POSTGRES_DB=nome_m8_test','-e','POSTGRES_USER=nome_m8_test',
    '-e','POSTGRES_PASSWORD=local-test-only','-p','127.0.0.1::5432','postgres:17'])
  const address=run('docker',['port',container,'5432'])
  if(!/^127\.0\.0\.1:\d+$/.test(address)) throw new Error('Unexpected test database binding')
  const database=`postgresql://nome_m8_test:local-test-only@${address}/nome_m8_test`
  let ready=false
  for(let i=0;i<40;i++) {
    if(spawnSync('docker',['exec',container,'pg_isready','-U','nome_m8_test','-d','nome_m8_test'],{stdio:'ignore'}).status===0) {ready=true;break}
    await sleep(250)
  }
  if(!ready) throw new Error('Test PostgreSQL did not become ready')
  console.log('M8: disposable PostgreSQL 17 ready; applying repository migrations.')
  const env={...process.env,DATABASE_URL:database,NOME_TEST_DATABASE_URL:database,NOME_TEST_FACT_TOKEN:token}
  env.NOME_TEST_M9_FIXTURES=resolve(fixtureDir,'facts.json')
  console.log(run(process.execPath,['node_modules/prisma/build/index.js','migrate','deploy'],{env}))
  const port=await freePort()
  env.NOME_TEST_AGENT_URL=`http://127.0.0.1:${port}`
  let logs=''
  python=spawn(resolve(backend,'.venv/bin/python'),['-m','uvicorn','http_fixture:app',
    '--app-dir','tests/learning_evidence','--host','127.0.0.1','--port',String(port),'--no-access-log'],
    {cwd:backend,env,stdio:['ignore','pipe','pipe']})
  python.stdout.on('data',b=>{logs+=b});python.stderr.on('data',b=>{logs+=b})
  ready=false
  for(let i=0;i<80;i++) {
    if(python.exitCode!==null) throw new Error(`Python consumer exited: ${logs}`)
    try {if((await fetch(`${env.NOME_TEST_AGENT_URL}/health`,{signal:AbortSignal.timeout(500)})).ok) {ready=true;break}} catch {}
    await sleep(250)
  }
  if(!ready) throw new Error(`Python consumer did not become ready: ${logs}`)
  console.log('M8: authenticated Python HTTP consumer ready; running real database scenarios.')
  const result=spawnSync(process.execPath,['node_modules/vitest/vitest.mjs','run',
    'test/learning-evidence/learning-evidence.test.ts','test/learning-evidence/m9-fixtures.test.ts','test/bank/exam-archive.test.ts',
    '--no-file-parallelism'],{cwd:root,env,stdio:'inherit'})
  process.exitCode=result.status ?? 1
  if(process.exitCode===0) {
    console.log('M9: replaying real TS-produced envelopes through PostgreSQL, memory tool and local scripted gateway.')
    const memory=spawnSync(resolve(backend,'.venv/bin/python'),['-m','unittest','discover','-s','tests/learner_state','-v'],
      {cwd:backend,env,stdio:'inherit'})
    process.exitCode=memory.status ?? 1
  }
} catch(error) {
  console.error(error.message)
  process.exitCode=1
} finally {
  rmSync(fixtureDir,{recursive:true,force:true})
  if(python && python.exitCode===null) {
    python.kill('SIGTERM')
    await Promise.race([new Promise(resolve=>python.once('exit',resolve)),sleep(5000)])
    if(python.exitCode===null) python.kill('SIGKILL')
  }
  const stopped=spawnSync('docker',['stop','--time','3',container],{encoding:'utf8'})
  if(stopped.status!==0) console.error(`Check cleanup for task-owned container ${container}: ${stopped.stderr}`)
  else console.log('M8: disposable database removed.')
}
