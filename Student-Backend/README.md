# Student Backend

Standalone Fastify/Prisma API for the student application. It is a separate service from the root `backend/` Agent/Prompt/Memory/RAG/model service.

## M11B active contract (2026-11-17)

Normal `buildApp` now mounts the new learning read models and admitted Tutor commands when
`TUTOR_ENABLED=true` (requires `LEARNING_FACTS_ENABLED=true` and a shared private service token).
Disabled configuration does not reactivate the retired application. Old learning endpoints return
410 `LEARNING_ENTRY_RETIRED`. Notes, materials and settings retain their original service ownership.

| Active interface | Purpose |
| --- | --- |
| `GET /api/learning/overview`, `/records` | M8 records and M9 observations; explicit syncing/unavailable |
| `GET /api/learning/library` | Public stems/options; two admitted questions, no answer keys |
| `GET /api/learning/summary/:id` | New episode summary |
| `GET /api/learning/history`, `/history/sessions/:id` | Explicit legacy read-only provenance |
| `GET /api/learning/settings`, `/notes-workspace` | Independent business reads |
| `/api/tutor/*` | Stable commands, server scoring, help publication and reconciliation |

The normal Outbox worker only claims `learning.episode_fact`; old queued events are preserved,
not marked delivered. Python `app.main` now runs the kernel application and requires PostgreSQL,
Neo4j and the private token. See [M11B operation and verification](../docs/agent-kernel/11b-legacy-cutover-walkthrough.md).

Use `npm run test:learning` and the documented M11 HTTP runner. The legacy `npm test` SQLite
helper is incompatible with the PostgreSQL Prisma schema; its historical route tests are not the
current acceptance suite.

## Quick start

Prerequisite: Node.js 24 or later and npm.

From the repository root, start PostgreSQL first. Docker Desktop must be running:

```bash
docker compose up -d postgres
source ~/.nvm/nvm.sh
nvm use 24
cd Student-Backend
npm install
test -f .env || cp .env.example .env
npm run db:generate
npm run db:deploy
npm run db:seed       # optional, initializes a new demo student
npm run dev
```

For local development, the frontend should use `VITE_API_BASE_URL=http://localhost:5173` so its
Vite gateway routes active Student API requests here. New learning observations and teaching
require the configured Python kernel. When it is unavailable, observations explicitly show unavailable;
there is no old-profile fallback. Manual notes/settings remain independently owned.

## Runtime configuration

Copy `.env.example` to `.env`; do not commit it. There are no example secrets.

| Variable | Default / allowed values | Notes |
|---|---|---|
| `NODE_ENV` | `development`, `test`, `production`; default `development` | `production` requires an explicit `STUDENT_ID`. |
| `HOST` | default `127.0.0.1`; non-blank string | Bind loopback by default. |
| `PORT` | default `3001`; integer `1`–`65535` | API listener port. |
| `DATABASE_URL` | PostgreSQL URL for development/production; SQLite `file:` only in isolated tests | `.env.example` points to the Docker Compose PostgreSQL service. |
| `STUDENT_ID` | default `stu-001` outside production; non-blank | Fixed current student scope; this is not authentication. |
| `CORS_ORIGINS` | default `http://localhost:5173`; comma-separated HTTP(S) origins | Origins only: no credentials, paths, query, or fragments. |
| `LOG_LEVEL` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`; default `info` | Request logs redact auth/cookie/database/secret-like fields. |
| `AGENT_BASE_URL` | HTTP(S) origin; development default `http://127.0.0.1:8000`; required explicitly in production | Server-only URL for the teammate-owned internal Agent capability service. |
| `AGENT_TIMEOUT_MS` | integer `1`-`60000`; default `10000` | End-to-end timeout for each internal Agent call, including response-body parsing. |

## Commands

```bash
npm install
npm run db:generate
npm run db:deploy       # apply committed migrations
npm run dev             # development only: tsx watch
npm run db:seed         # optional demo student in development/test
npm run test:learning   # disposable real PostgreSQL, M8 + M9 validation
npm run typecheck
npm run build
npm start               # production: node dist/server.js
```

`db:seed` accepts an explicit development or test `NODE_ENV`. Only the transaction that creates the configured student can insert its initial demo records. An existing student keeps their profile, work and exercises.

## Cambridge AS Physics exam archive

After applying migrations, run this from `Student-Backend`. The archive is shared across students and can be populated before creating any student.

```bash
npm run db:import-questions -- --file prisma/cambridge-as-physics-paper1.v1.json
```

The first batch includes six May/June Paper 1 variants from 2010–2012 and official document references for June 2024 component 11. The manifest pins the input files and the assignment of exact PNG bytes to question IDs by SHA-256. Each candidate keeps the original question, answer source, review status, page and associated PNG. Identical figures share one stored copy. The six local banks carry unverified answers and unknown reuse status. Candidate imports have no effect on the student library or on learner records.

A single transaction imports the complete manifest. Repeating it reports existing questions as unchanged. If an existing occurrence has a different payload or illustration, the command reports its paper and number and rolls back the batch. Resolve conflicting sources separately. Standalone versioned banks use the same import path. Reviewed publication is a separate decision. Authored exercise files declare `topic_drill` or `general` and use the existing student exercise collection.

To check the stored inventory, run this read-only query in the NOME database. A zero count identifies a paper catalogued by its document sources alone.

```sql
SELECT p.year, p.session, p.component, COUNT(q.number) AS questions
FROM "ExamPaper" p
LEFT JOIN "ExamQuestionCandidate" q ON q."paperId" = p.id
GROUP BY p.id
ORDER BY p.year, p.session, p.component;
```

For a local port already in use, set `NOME_POSTGRES_PORT` in the root Compose `.env` and use that port in both backend database URLs. The PostgreSQL service listens on the loopback interface and stores data in its named volume.

## Envelope and archived route inventory

Success responses use `{ "code": 0, "message": "ok", "data": ... }`; errors use `{ "code": "...", "message": "...", "data": null }`. `/health` returns `{ code: 0, message: 'ok', data: { status: 'ok' } }`.

The following inventory describes the pre-M11B protocol for historical reference. Its learning
endpoints are retired; the active contract is listed above. Notes/material/settings endpoints retain
their own contracts, but full online material processing is not part of M11B acceptance.

| Historical area | Historical routes |
|---|---|
| Health | `GET /health` |
| Bootstrap/dashboard/settings | `GET /api/student/bootstrap`; `GET /api/student/dashboard`; `PATCH /api/student/settings` |
| Tasks | `POST /api/tasks`; `PATCH /api/tasks/:id`; `POST /api/tasks/:id/adjustment-request` |
| Task/bank exercise reads | `GET /api/exercise-sets/:taskId`; `GET /api/bank/exercise/:setId` |
| Session/summary | `POST /api/sessions`; `GET /api/summary/:sessionId` |
| Learner state | `POST /api/learner-state-reports`; `GET /api/learner-state-reports/current` |
| Error batch/redo/variant/verification/mastery | `POST /api/errors/batch`; `POST /api/errors/:id/redo`; `POST /api/errors/:id/variant`; `POST /api/errors/:id/verification`; `PATCH /api/errors/:id` |
| Notes | `GET`/`POST /api/notes`; `PATCH /api/notes/:id`; `POST /api/notes/:id/organize`; `POST /api/notes/:id/undo` |
| Materials | `POST /api/material-uploads`; `POST /api/material-uploads/:id/process`; `POST /api/material-uploads/:id/cancel`; `POST /api/material-uploads/:id/confirm` |
| Agent-backed question variants | `POST /api/questions/:questionId/variant` |

Student-Backend remains the public learning API. The new Tutor service owns calls to the internal Python kernel; browsers receive no model credential or private service token. [AGENT_HANDOFF.md](./AGENT_HANDOFF.md) describes the older handoff contract, not the current Tutor flow.

## Operational and security boundary

Local development uses PostgreSQL from the repository Docker Compose file. Legacy SQLite test helpers are not compatible with the current PostgreSQL schema. Use the
isolated PostgreSQL runners for current validation. Production still needs durable
backups, monitored migrations, secret management, and an appropriately managed PostgreSQL deployment.

There is currently no authentication or tenant identity derived from a request: every request is scoped by the configured fixed `STUDENT_ID`. Keep this API loopback/private until real authentication and tenant resolution are added. CORS is an allowlist boundary, not authentication; configure only trusted browser origins.

Fastify's default body limit is 1 MiB. Public ids are bounded (notes/errors/session ids at 100 characters; upload ids at 95 so `note-{id}` remains valid). Validation accepts only strict bounded JSON at persistence boundaries; raw uploads, base64 carriers, cookies/auth values, model secrets, and database URLs must not be stored or logged. Use TLS and a reverse proxy/ingress appropriate to production.
