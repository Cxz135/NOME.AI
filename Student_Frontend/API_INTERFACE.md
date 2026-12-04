# NOME.AI Student — Archived Frontend ↔ Backend Interface Contract

> **M11B 更新（2026-11-17）：本文下面是旧协议档案，不是当前路由清单。** 正常学习入口已切换至 `/api/learning/*` 与 `/api/tutor/*`；旧学习读写返回 410，笔记/设置继续独立服务。当前契约、退役清单及配置见 [M11B 导读](../docs/agent-kernel/11b-legacy-cutover-walkthrough.md)。下文的 mock 模式和浏览器直连 Agent 描述只适用于历史实现。
>
> Version 1.0 · English-first · Aligned with `student-prd.md` §8 (API endpoints) and §3 data models.
>
> **Frontend-only today:** when `VITE_API_BASE_URL` is unset the frontend runs in mock mode
> (`src/api/index.js` serves the same signatures from local data). Setting the env var switches every
> call below to real HTTP — **zero UI code changes required**.
>
> Swap point: `src/api/client.js` (HTTP) · `src/api/index.js` (endpoints) · `src/data/mockData.js` (mock adapter).

---

## Conventions

- Public service ownership target: `Student-Backend` owns durable student writes, including sessions and learner-state reports. Diagnosis, hint, evidence and Tutor Chat are still a documented legacy exception that directly uses `/api/agent/*` through the dev gateway; these must move behind typed Student-Backend coordinators before production.
- Base URL: `{VITE_API_BASE_URL}`, e.g. `https://api.nome.ai`
- Content type: `application/json`
- Auth (future): `Authorization: Bearer <token>` header, issued by the backend; the frontend stores nothing else.
- Common response envelope:

```json
{ "code": 0, "message": "ok", "data": { /* payload below */ } }
```

- Response normalization: the HTTP client resolves the envelope's `data` value to endpoint callers.
  It also accepts a bare JSON payload for compatibility with an endpoint that does not wrap data.
- Error normalization: a non-2xx HTTP status or an envelope with `code !== 0` rejects with
  `ApiError`; it retains the backend message, HTTP `status`, and API `code`. Network and JSON
  parsing failures are likewise surfaced as `ApiError`. A non-JSON HTTP error retains its status
  with code `HTTP_<status>`, while an empty successful 204/205 response resolves to `null`.
- Mock persistence: without `VITE_API_BASE_URL`, the local adapter persists the state that backs
  these endpoint functions in `localStorage` key `nome-ai.student-state.v1`, using the versioned
  `{ version: 1, data }` envelope. State survives refreshes; missing, malformed, or incompatible
  stored data falls back to the seed state during bootstrap. Material bootstrap adds an empty
  `uploadJobs` collection when absent and migrates legacy Module 0–3 notes that have neither
  version field to `version: 1, versions: []`; the migrated shape is written back to the same
  version-1 envelope.
- Persisted-note migration: after legacy version fields are normalized, bootstrap and list apply the
  same strict persisted-note boundary. Invalid notes are omitted and persistently removed from mock
  storage; valid legacy and current notes retain their complete contract shape. A migrated or filtered
  shape is written back once, while later reads do not rewrite already-valid notes.
- Test helper: `resetMockState()` is exported from `src/api/index.js`. It clears that local key and
  returns a fresh bootstrapped seed state asynchronously. It does not introduce or alter an HTTP
  endpoint.
- Dates: ISO 8601 strings (`2026-08-05T22:00:00` or `2026-08-05` for date-only fields).

---

## 1. Bootstrap

### `GET /api/student/bootstrap`

One-shot load of everything the student shell needs. Frontend calls it once on mount (`AppProvider`).

**Response `data`:**

| Field | Type | Description |
|---|---|---|
| `student` | Student | Current student profile |
| `tasks` | Task[] | Pending + completed tasks |
| `taskAdjustments` | TaskAdjustment[] | Submitted adjustment requests; never removes the related task |
| `exerciseSets` | Record\<string, ExerciseSet\> | Task sets plus dynamically generated variant sets, keyed by set id |
| `bankExerciseSets` | Record\<string, ExerciseSet\> | Question-bank sets keyed by bank set id |
| `sessions` | Record\<string, Session\> | Persisted sessions keyed by `sessionId` (not an array) |
| `errors` | ErrorItem[] | Error-book entries |
| `notes` | Note[] | Notes |
| `uploadJobs` | MaterialUploadJob[] | Durable metadata-only material processing jobs |
| `noteFolders` | NoteFolder[] | Folder tree (auto-created by AI) |
| `settings` | Settings | Student preferences |
| `greeting` | Greeting | Home greeting copy |
| `moduleStats` | ModuleStats | Home module card numbers |
| `learningSummary` | LearningSummary | Mastery heatmap source |

---

### `GET /api/student/dashboard`

Rebuilds the Home projection from current persisted tasks, sessions, errors and notes. The frontend
refreshes this projection whenever Home mounts, so these values do not rely on the seed snapshots
returned for bootstrap compatibility.

The response contains `{ moduleStats, learningSummary }`. Heatmap items may include `confidence`
and `evidenceCount`; confidence below 40 is rendered as “more evidence needed” and is not promoted
to a weak-topic conclusion.

---

## 2. Shared Types

### Student
| Field | Type | Notes |
|---|---|---|
| `id` | string | |
| `name` | string | |
| `avatar` | string \| null | URL |
| `joinedDays` | number | |
| `gradeInfo` | string | e.g. `"A-Level · Year 12 Science"` |

### Task
| Field | Type | Notes |
|---|---|---|
| `id` | string | |
| `title` | string | |
| `type` | enum | `teacher_assigned` \| `error_review` \| `ai_recommended` |
| `subject` | string | e.g. `"A-Level Math"`, `"IELTS Reading"` |
| `estimatedMinutes` | number | |
| `dueAt` | string \| null | ISO datetime |
| `assignedBy` | string \| null | Teacher name |
| `priority` | enum | `P0` \| `P1` \| `P2` |
| `isOverdue` | boolean | |
| `status` | enum | `pending` \| `completed` |
| `lastAccuracy` | number? | Optional, % of previous attempt |
| `exerciseSetId` | string? | Links to an exercise set |
| `topicIds` | string[]? | Linked curriculum topic ids |
| `completedAt` | string? | ISO datetime set when the task is completed |
| `adjustmentStatus` | enum? | `submitted` when the student has requested an adjustment |
| `sourceQuestionId` | string? | Source question for an independently generated variant task |
| `verificationForErrorId` | string? | Non-empty error id whose independent transfer check this task verifies |
| `reason` | string? | Variant tasks use `"Independent transfer check"` |
| `createdAt` | string? | ISO datetime for generated tasks |

### TaskAdjustment
| Field | Type | Notes |
|---|---|---|
| `id` | string | Client-generated request id |
| `taskId` | string | The teacher-assigned task being discussed |
| `reason` | enum | `time_conflict` \| `difficulty` \| `health` \| `other` |
| `details` | string | Optional student explanation |
| `availableMinutes` | number | Daily time the student can make available |
| `proposedDueAt` / `createdAt` | string | ISO datetimes |
| `status` | enum | Always `submitted` for this endpoint |

### Question
| Field | Type | Notes |
|---|---|---|
| `id` | string | |
| `order` | number | Position within a set |
| `type` | enum | `choice` \| `calculation` \| `proof` \| `fill_blank` \| `reading` \| `writing` |
| `topic` | string | Knowledge point, e.g. `"Calculus - Extrema"` |
| `difficulty` | number | 1–5 |
| `content` | string | HTML string (trusted, backend-rendered) |
| `options` | string[]? | Multiple choice only, `"A. ..."` prefixed |
| `correctIndex` | number? | Multiple choice only |
| `acceptKeywords` | string[] | Grading keywords for open answers |
| `correctDisplay` | string | Shown after solving |
| `errorType` | enum | `knowledge` \| `method` \| `calculation` \| `reading` \| `execution` \| `expression` \| `habit` |
| `hints` | Hint[] | L1–L5 progressive hints |
| `variantOf` | string? | Source question id when this is an L6 transfer variant |
| `sourceQuestionId` | string? | Optional explicit source reference carried by an API payload |
| `understandingExplanation` | string? | A-Level conceptual explanation shown after solving |
| `scoringExplanation` | string? | A-Level mark-scheme explanation shown after solving |
| `passageEvidence` | string? | IELTS passage evidence shown after solving |
| `errorPattern` | string? | IELTS reading pattern to avoid next time |

### Hint
| Field | Type | Notes |
|---|---|---|
| `level` | number | 1 clarify · 2 knowledge · 3 method · 4 key step · 5 full solution |
| `title` | string | |
| `content` | string | |

> L6 (variant question) is generated server-side on demand, not part of `hints`.

### ExerciseSet
| Field | Type | Notes |
|---|---|---|
| `id` | string? | Present on generated/dynamic sets and used as the `exerciseSets` key |
| `taskId` | string \| null | Owning task, if any |
| `title` | string | |
| `subject` | string | |
| `questions` | Question[] | |
| `sourceQuestionId` | string? | Source question for a generated L6 set |
| `createdAt` | string? | ISO datetime for a generated L6 set |

### ErrorItem
| Field | Type | Notes |
|---|---|---|
| `id` | string | |
| `questionId` | string | Dedupe key |
| `sessionId` | string \| null | Session that produced this diagnostic occurrence, when available |
| `subject` | string | |
| `errorType` | enum | `knowledge` \| `method` \| `calculation` \| `reading` \| `execution` \| `expression` \| `habit` |
| `questionSummary` | string | Plain-text excerpt |
| `questionContent` | string | HTML |
| `type` | Question.type \| null | Original question type, when available; only the six `Question.type` enum values are accepted |
| `difficulty` | integer \| null | Original difficulty, when available; 1-5 |
| `errorDescription` | string | AI explanation of the mistake |
| `relatedTopic` | string | |
| `topicId` | string \| null | |
| `whereWrong` / `whyWrong` | string | Concrete diagnostic location and root-cause evidence |
| `linkedAbility` | string | Ability targeted by the normalized error type |
| `hintDependency` | non-negative integer | Hints consumed in the source session |
| `firstOccurredAt` / `lastOccurredAt` | string | Valid ISO calendar date or RFC3339 timestamp |
| `occurrences` | string[] | Valid ISO calendar dates or RFC3339 timestamps |
| `occurrenceKeys` | string[] | Unique non-empty stable identities, normally `session:{sessionId}:question:{questionId}` |
| `occurrenceRecords` | `{ key, occurredAt }[]` | Unique non-empty keys with valid timestamps; when keys and records are both supplied, they must align exactly |
| `repeatCount` | positive integer | Number of distinct recurrence identities |
| `hasIncompleteOccurrenceHistory` | boolean? | Server-owned legacy migration marker; incoming batches must omit it or send `false` |
| `status` | enum | `pending_review` \| `reviewing` \| `verification_due` \| `mastered`; batch input must use `pending_review` |
| `studentAnswer` | string | |
| `correctAnswer` | string | |
| `analysis` | string | |
| `acceptKeywords` | string[] | For redo grading |
| `options` | string[]? | For choice-type redos |
| `correctIndex` | non-negative integer? | Must be smaller than `options.length` |
| `redoHistory` | RedoAttempt[] | Server-owned lifecycle evidence; batch input must use `[]` |
| `verificationVariantId` | string \| null | Server-owned exact generated exercise-set id; batch input must omit it or use `null` |
| `variantVerifiedAt` | string \| null | Server-owned timestamp of the latest accepted correct verification; batch input must omit it or use `null` |
| `variantVerification` | VariantVerification \| null | Server-owned audit result for the linked variant; batch input must omit it or use `null` |
| `understandingExplanation` / `scoringExplanation` | string? | Preserved A-Level diagnostic evidence |
| `markSchemePoints` | object[]? | Preserved A-Level mark-scheme evidence; every element must be a record |
| `passageEvidence` | string \| string[]? | Preserved IELTS passage evidence |
| `errorPattern` | string? | Preserved reading/habit evidence |

### RedoAttempt
| Field | Type |
|---|---|
| `attemptedAt` | string (valid ISO calendar date or RFC3339 timestamp) |
| `answer` | string |
| `isCorrect` | boolean |
| `timeSpent` | number (seconds) |

### VariantVerification
| Field | Type | Notes |
|---|---|---|
| `variantId` | string | Must equal `ErrorItem.verificationVariantId` |
| `isCorrect` | boolean | A wrong verification returns the item to `reviewing` |
| `verifiedAt` | string | Valid ISO calendar date or RFC3339 timestamp; must be at or after the latest correct redo and strictly later than any accepted verification |

### Note
| Field | Type | Notes |
|---|---|---|
| `id` | string | |
| `title` | string | |
| `materialType` | MaterialType? | Present on notes created from a material upload |
| `examBoard` / `subject` / `chapter` | string? | Confirmed material classification |
| `folderId` | string \| null | `null` means the unclassified root |
| `folderPath` | string \| null | Display path, e.g. `"A-Level Math / Ch7 Calculus"` |
| `tags` | string[] | |
| `linkedTopics` | string[] | Topic ids |
| `linkedErrors` | string[] | ErrorItem ids |
| `source` | enum | `typed` \| `handwritten` \| `photo` \| `ai_organized` |
| `createdAt` / `updatedAt` | string (ISO date) | |
| `content` | NoteBlock[] | Text/formula blocks use `{ t, v }`; image blocks use `{ t: 'image', v, reference, alt }`; list/highlight blocks may also carry string `reference`/`alt` metadata |
| `aiSuggestions` | AiSuggestion[] | `{ type, message }`, type ∈ `split_note` \| `link_topic` \| `related_content` |

| `questionBlocks` | `{ id, label, text }[]?` | Extracted questions; ids are unique |
| `answerBlocks` | `{ id, questionId, text }[]?` | Each `questionId` points to an extracted question |
| `sourceJobId` | string? | Exact upload job that created this note |
| `version` | positive integer | Current note version; legacy notes bootstrap at `1` |
| `versions` | NoteVersionSnapshot[] | Immutable prior states; length is `version - 1` |

### NoteVersionSnapshot

Every meaningful edit or organize operation appends the prior state. Undo restores the latest
snapshot but is itself traceable: it appends the pre-undo state and increments `version`.

| Field | Type | Notes |
|---|---|---|
| `version` | positive integer | Version represented by this snapshot |
| `title` | string | |
| `folderId` / `folderPath` | string \| null | |
| `tags` | string[] | |
| `content` | NoteBlock[] | Deep snapshot |
| `linkedTopics` / `linkedErrors` | string[] | Deep snapshots |
| `source` | Note.source \| null | Explicit so organize/undo restores provenance together with content |
| `changedAt` | string | ISO timestamp supplied by the client/store clock |
| `reason` | string | e.g. `edit`, `title_edit`, `ai_organize`, `undo` |

### MaterialType

`class_note` \| `teacher_material` \| `homework` \| `past_paper` \| `mock_paper` \|
`mark_scheme` \| `ielts_passage` \| `writing_speaking` \| `handwritten_draft` \| `error_photo`

### MaterialUploadJob

Only metadata and derived JSON are persisted. Accepted MIME types are `application/pdf`,
`image/jpeg`, `image/png`, `image/webp`, and `image/heic`. `size` is bounded inclusively at
`20 * 1024 * 1024` bytes (20 MiB); one byte above that limit is rejected.

| Field | Type | Notes |
|---|---|---|
| `id` | string | Client supplied or generated before creation |
| `fileName` / `mimeType` | string | Serializable file metadata |
| `size` | non-negative number | At most 20 MiB |
| `materialType` | MaterialType | All ten types have a deterministic mock fallback |
| `examBoard` / `subject` / `chapter` | string? | Optional pre-classification hints |
| `createdAt` / `updatedAt` | string | Stable ISO timestamps |
| `progress` | number | 0–100 |
| `status` | enum | `queued` \| `processing` \| `failed` \| `needs_confirmation` \| `completed` \| `cancelled` |
| `result` | MaterialClassificationResult? | Present after processing |
| `failure` | `{ code: string, message: string }`? | Serializable processing failure; present only while `status` is `failed` |

The successful mock transition is `queued → processing → needs_confirmation → completed`. A non-cancellation
processor error atomically persists `processing → failed` with the current non-zero progress and a flat
`failure: { code, message }`; stack traces, causes, upload bytes, and caller-owned input are never persisted.
The process endpoint still rejects with the stable `ApiError` and may attach a safe cloned `job` so AppStore can
render the durable failure immediately. Retrying `process` from `failed` transitions back to `processing`, removes
the old `failure`, and either reaches `needs_confirmation` or records a new safe failure.
Known material-domain failures retain their documented domain code and HTTP status. An unexpected processor error
rejects as HTTP 500 `UPLOAD_PROCESSING_FAILED` with a generic message; its private cause is never copied into the
persisted `failure` or attached job.
Cancellation is terminal before confirmation: later process/confirm calls reject with
`UPLOAD_CANCELLED`. A completed job rejects repeat confirmation and cancellation with
`UPLOAD_ALREADY_COMPLETED`. Confirmation writes the completed job and its created Note in one
repository transaction, so neither half can be observed alone.
Cancellation, `AbortError`, and `UPLOAD_CANCELLED` control flow never create a `failed` job, and no failed
processing attempt creates a Note. Cancelling a `failed` job removes the `failure` field entirely before
persisting `cancelled`; the field is never retained as `undefined` on non-failed JSON shapes.

### MaterialClassificationResult

| Field | Type | Notes |
|---|---|---|
| `suggestedTitle` | string | Deterministic mock title; editable at confirmation |
| `materialType` | MaterialType | |
| `examBoard` / `subject` / `chapter` | string | |
| `folderId` / `folderPath` | string | Suggested destination |
| `questionBlocks` | `{ id, label, text }[]` | Unique ids |
| `answerBlocks` | `{ id, questionId, text }[]` | References only known question ids |
| `content` | NoteBlock[] | Non-empty extracted content |
| `linkedTopics` / `linkedErrors` | string[] | Suggested links |
| `confidence` | number | Inclusive 0–1 |

> **Raw-byte boundary:** this bootstrap implementation never accepts, serializes, or stores a
> `File`, `Blob`, base64 payload, `ArrayBuffer`, or byte array. A future upload transport places raw
> bytes in object storage and passes only its durable object reference plus the metadata above to
> the material API. `localStorage`, `AppStore`, jobs, notes, and API JSON remain metadata-only.

### NoteFolder
| Field | Type |
|---|---|
| `id` | string |
| `name` | string |
| `noteCount` | number |
| `autoCreated` | boolean |
| `children` | NoteFolder[]? |
| `parentId` | string? (children only) |

### Settings
| Field | Type | Notes |
|---|---|---|
| `tone` | number | 0 = warm & encouraging → 100 = strict coach |
| `dailyGoalHours` | number | 1–12 |
| `reminderTask` | boolean | Task deadline reminders |
| `reminderErrorReview` | boolean | Error review reminders |
| `reminderStudyTime` | boolean | Daily study-time reminders |

### Greeting
`{ message: string, fallback: string }`

### ModuleStats
`{ notesCount: number, weeklyExercises: number, latestAccuracy: number, pendingErrorReview: number }`

### LearningSummary
| Field | Type | Notes |
|---|---|---|
| `overallMastery` | number | % |
| `weeklyCompleted` / `weeklyTotal` | number | |
| `overdueTasks` | number | |
| `weakTopics` | string[] | |
| `knowledgeHeatmap` | `{ topicId, topicName, mastery }[]` | mastery 0–100 |

---

## 3. Write Endpoints

### Tasks

`PATCH /api/tasks/{id}` marks a task completed. Its returned task includes an ISO `completedAt` value and `isOverdue: false`.

`POST /api/tasks/{id}/adjustment-request` receives the full `TaskAdjustment` body (`id`, `taskId`, `reason`, `details`, `availableMinutes`, `proposedDueAt`, `createdAt`, `status`) and resolves `{ request, task }`. A submitted adjustment does not delete or complete the task: it stays `pending` with `adjustmentStatus: "submitted"`.

| Endpoint | Body | Notes |
|---|---|---|
| `PATCH /api/tasks/{id}` | `{ "status": "completed" }` | Mark task done; the response task includes `completedAt` and `isOverdue: false` (PRD §1.3) |
| `POST /api/tasks/{id}/adjustment-request` | Full `TaskAdjustment` body | Persist and return `{ request, task }`; the task remains pending with `adjustmentStatus: "submitted"` (PRD §1.4) |
| `POST /api/tasks` | Task (full object) | Create task (e.g. variant drill from summary page) |

### Error book
| Endpoint | Body | Notes |
|---|---|---|
| `POST /api/errors/batch` | `{ "items": ErrorItem[] }` | Upsert fresh recurrence evidence by `questionId`; count only distinct occurrence identities |
| `POST /api/errors/{id}/redo` | RedoAttempt | Correct sets `verification_due`; wrong sets `pending_review`; both clear stale verification evidence |
| `POST /api/errors/{id}/variant` | none | Atomically create the independent variant set/task and link both to the exact error id |
| `POST /api/errors/{id}/verification` | VariantVerification | Accept only the exact linked task/set/error provenance and chronological evidence |
| `PATCH /api/errors/{id}` | `{ "status": "mastered" }` | Valid only after a correct redo followed by a correct linked independent variant |

Error batches are validated atomically. In addition to the field constraints above, each redo entry
must contain all four `RedoAttempt` fields, every verification audit must be internally consistent,
and `passageEvidence` must be a string or an array of strings. An invalid item rejects the whole
batch without changing persisted state. Every batch item is fresh recurrence evidence: it must use
`status: "pending_review"`, an empty `redoHistory`, and null or absent verification fields. Lifecycle
state and mastery evidence are written only by their dedicated server endpoints. Batch items must
also include non-empty `occurrenceKeys` and matching `occurrenceRecords`; the unique identity count
must equal `repeatCount`. Clients cannot set `hasIncompleteOccurrenceHistory: true` to claim a larger
legacy aggregate. That marker is retained only while normalizing already persisted legacy cards.
`expression` and `habit` are valid normalized error types.

Mastery chronology is strict: a correct redo alone is not mastery. It first moves the item to
`verification_due`; the backend then schedules one independent variant. A correct verification
must prove this exact persisted chain: `ErrorItem.verificationVariantId` equals both the
`exerciseSets` record key and `ExerciseSet.id`; the set has a non-empty `taskId` resolving to exactly
one task; that task has the same `id`, set id, source question id, and `verificationForErrorId`; the
set has the same source question id and exactly one question whose `variantOf` is that source id.
The verification timestamp must not precede the latest correct redo. It then permits the final
mastery patch. Otherwise the patch rejects with code `MASTERY_GATE_NOT_MET` and message
`Complete the independent variant before marking this mastered`. A new recurrence or redo clears
stale verification evidence.

Malformed or out-of-order redo evidence, verification replay, and a conflicting verification at an
already accepted timestamp reject with code `INVALID_INPUT`; these failures do not mutate state.

### Notes
| Endpoint | Body | Notes |
|---|---|---|
| `POST /api/notes` | Note | Includes OCR-created notes; strict recursive JSON allowlist validation runs before mock persistence or real fetch |
| `PATCH /api/notes/{id}` | Editable note patch plus `{ changedAt, reason }` | Title/folder/tag/content/link updates; records a prior-state snapshot with the same command metadata in mock and real modes |
| `POST /api/notes/{id}/organize` | `{ "suggestionIds": string[], "changedAt": string }` | Apply only selected known suggestions, deduplicate additions, set `source: "ai_organized"`, and version the change |
| `POST /api/notes/{id}/undo` | `{ "changedAt": string }` | Restore the latest snapshot while appending a traceable undo snapshot |

`PATCH` accepts only `title`, `folderId`, `folderPath`, `tags`, `content`, `linkedTopics`, and
`linkedErrors` as editable fields. The bootstrap adapter also accepts client transport metadata
`changedAt`/`updatedAt` and `reason`, removes those keys from the patch, and writes them into the
snapshot. Identity, source, version counters, upload provenance, and classification fields cannot
be overwritten through this endpoint.

Update, organize, and undo commands are strict plain/dense JSON and are validated before either a
mock transaction or real network request. Their note id must be a string containing a non-whitespace
character; this id preflight runs before any command field is read. Metadata defaults apply only when
the own `changedAt`/`updatedAt`/`reason` field is absent. An explicitly supplied `null`, `undefined`,
non-string, or non-JSON value is rejected with `INVALID_CHANGE_METADATA` before transport or storage.
Every own metadata field is validated independently before precedence is applied, so a legal option
cannot hide an invalid patch field. Update time precedence is option `changedAt`, patch `changedAt`,
patch `updatedAt`, then the generated default; reason precedence is option `reason`, patch `reason`,
then `edit`.
Every successful mutation response is projected through the complete persisted-note contract and
must preserve the requested note id. The Store additionally requires the current note and accepts
only an exact no-op or one continuous action-consistent version step whose prior history and final
snapshot match that current note. Upload/classification provenance, AI suggestions, and `createdAt`
remain byte-for-byte JSON-equivalent (including field presence); update preserves `source`, organize
uses the organizer's `ai_organized` result, and undo uses the restored snapshot source (or preserves
the current legal source for a legacy null/missing snapshot). Invalid responses roll back atomically.
For a version-advancing Store commit, both top-level `updatedAt` and the newest snapshot's own
`changedAt` must exactly match the action's locally calculated result; an internally consistent but
unsolicited server timestamp is rejected.

`POST /api/notes` accepts legacy seeds and the Task 2/Task 5 note fields documented above, but
rejects unknown keys and non-plain/non-dense JSON anywhere in the object. `undefined`, symbols,
accessors, custom prototypes, cycles, `Blob`, typed arrays, and raw/base64 carrier fields fail with
`INVALID_NOTE` before storage mutation or a real transport call.

Versioning helpers may normalize a minimal legacy note in memory, but persistence boundaries are
stricter. Create and material confirmation require `id`, `title`, `folderId`, `folderPath`, `tags`,
`linkedTopics`, `linkedErrors`, `source`, `createdAt`, `updatedAt`, `content`, and `aiSuggestions`;
`version`/`versions` may be supplied together or are initialized to version 1. Image/object references
must be durable references; `data:`, `base64:`, `raw:`, and inline `;base64,` references are rejected.
Bootstrap and `GET /api/notes` run this validation after legacy version migration and use stable
filtering: polluted records are never returned, and the mock adapter removes them from local storage.
For legacy version snapshots, a missing or `null` `source` means “unknown”; undo preserves the current
persisted note's legal source while restoring every other snapshot field and recording the new version.

### Material uploads

| Endpoint | Body | Response | Notes |
|---|---|---|---|
| `POST /api/material-uploads` | `{ id?, fileName, mimeType, size, materialType, examBoard?, subject?, chapter?, createdAt? }` | `{ job }` | Validate and persist one queued metadata-only job |
| `POST /api/material-uploads/{id}/process` | none | `{ job }` | Process a `queued` or `failed` job; retry clears old failure, success persists `needs_confirmation`, and non-cancellation failure rejects while persisting/attaching the safe failed job |
| `POST /api/material-uploads/{id}/confirm` | Partial\<MaterialClassificationResult\> | `{ job, note }` | Atomically complete the job and create the linked version-1 Note |
| `POST /api/material-uploads/{id}/cancel` | none | `{ job }` | Terminal cancellation before completion; removes state-specific `failure`/`result`; retrying cancel is idempotent |

Creation accepts serialized metadata only. Unknown keys and raw-byte/base64 fields reject with
`INVALID_UPLOAD_METADATA`; invalid MIME/size/material-type values retain their stable domain codes
(`UNSUPPORTED_TYPE`, `FILE_TOO_LARGE`, `INVALID_MATERIAL_TYPE`). Unknown ids use `NOT_FOUND`.

All four material lifecycle calls accept an optional `AbortSignal`, and the real adapter forwards it
to `fetch`. Mock transactions recheck the signal inside the serialized repository recipe, before any
durable mutation. Cancellation barriers exist only while cancellation is in flight and are removed in
`finally` after the transaction settles, so a later independently recreated job may safely reuse an id.
Processing waits for an in-flight cancellation outcome: only a durably persisted `cancelled` job ends
processing as cancelled. If cancellation aborts or fails before persistence, processing continues or
recovers to a retryable state and never leaves a `processing` job stranded.

Every upload job crossing bootstrap, success, or error boundaries is validated as a plain, dense JSON
object with the exact documented top-level fields. `result` must match the complete
`MaterialClassificationResult` schema recursively. `failure` must be exactly the flat
`{ code, message }` object and is legal only for a `failed` job. Invalid jobs are filtered during
bootstrap/replacement and cannot be inserted by a forged success or error response.

Bootstrap uses stable filtering: invalid persisted jobs are omitted and removed from mock storage, so
later lifecycle calls see `NOT_FOUND` instead of propagating polluted data. Successful action responses
are projected to contract fields and must preserve the requested id with the exact action state:
create `queued`, process `needs_confirmation`, confirm `completed`, and cancel `cancelled`; otherwise
the adapter rejects with `INVALID_UPLOAD_RESPONSE`. The Store independently enforces the legal prior
state and requires an existing same-id job for every action except create.

Confirmation validates the completed job and full persisted note before committing either. The note id
must be `note-{jobId}`, `sourceJobId` must equal the job id, and an existing deterministic note id cannot
be replaced by a confirmation response.

A processing failure response uses the envelope
`{ "code": string, "message": string, "data": { "job": MaterialUploadJob } }`. The client exposes
`data` on `ApiError`; the material adapter attaches `error.job` only when it is a strict, same-id,
`failed` job. AppStore additionally requires that the same job already exists before replacing it.

### Exercise session
| Endpoint | Body | Notes |
|---|---|---|
| `POST /api/sessions` | Session | Submit whole exercise set (PRD §2.7) |
| `POST /api/questions/{questionId}/variant` | none | Generate and atomically persist the next deterministic L6 variant set and task; returns `{ exerciseSet, task }` |

#### Session
| Field | Type | Notes |
|---|---|---|
| `sessionId` | string | Client-generated |
| `taskId` | string \| null | |
| `taskTitle` | string | |
| `subject` | string | |
| `completedAt` | string (ISO datetime) | |
| `timeSpent` | number (minutes) | |
| `timeSpentSeconds` | number | |
| `questions` | SessionQuestion[] | One per attempted question |

#### SessionQuestion
Question fields plus `result`:

| Field | Type | Notes |
|---|---|---|
| `result.status` | enum | `correct` \| `wrong` \| `unanswered` |
| `result.attempts` | `{ answer, submittedAt, isCorrect }[]` | |
| `result.hintsUsed` | number | 0–5 |
| `result.solvedAtHintLevel` | number \| null | null if never solved |
| `result.handwritingUsed` | boolean? | Whether handwriting mode was used; legacy sessions may omit it, while the current exercise engine always sends it |

### Settings
| Endpoint | Body |
|---|---|
| `PATCH /api/student/settings` | Partial\<Settings\> |

### Learner state Check-in

`POST /api/learner-state-reports` accepts `{ reportId, studyLoad, availableMinutes, confidence, wantsHelp }`.
The backend supplies `reportedAt` and `expiresAt`, stores the current projection, and enqueues the
immutable Agent fact in the same transaction. The report is student-only and expires after 7 days.

---

## 4. Read Endpoints

Exercise pages use the two concrete set routes below. Other rows remain bootstrap-backed until their dedicated backend handlers land.

| Endpoint | Response `data` |
|---|---|
| `GET /api/notes` | `{ notes: Note[] }` |
| `GET /api/bank/questions?subject=&difficulty=&type=&status=` | `BankQuestion[]` |
| `GET /api/bank/recommendations` | `{ questionId, reason }[]` |
| `GET /api/bank/exercise/{setId}` | ExerciseSet |
| `GET /api/exercise-sets/{taskId}` | ExerciseSet |
| `GET /api/student/profile` | `profileOverview + knowledgeGraph + progressTimeline + errorPatterns + achievements` |
| `GET /api/summary/{sessionId}` | Server-computed summary (accuracy, distribution, suggestions) |
| `GET /api/learner-state-reports/current` | Latest unexpired learner-state report or `null` |

### BankQuestion
| Field | Type | Notes |
|---|---|---|
| `id` | string | |
| `subject` / `topic` / `chapter` | string | |
| `type` | enum | Question.type |
| `difficulty` | number | 1–5 |
| `source` | enum | `past_exam` \| `mock` \| `teacher_upload` \| `ai_generated` |
| `sourceDetail` | string | |
| `correctRate` | number | Current student's persisted accuracy for this set |
| `attemptCount` | number | Number of persisted sessions for this set |
| `studentStatus` | enum | `not_attempted` \| `correct` \| `wrong` |
| `setId` | string \| null | Exercise set to open |
| `preview` | string | Plain-text snippet |

---

## 5. Frontend Usage Map

Task adjustments are submitted through `requestTaskAdjustment(task, draft)`; the store builds the request with its injected clock and id service before calling the endpoint.

| UI action | API call | Code path |
|---|---|---|
| App mount | `GET /api/student/bootstrap` | `AppStore.jsx` → `api.bootstrap()` |
| Open assigned exercise | `GET /api/exercise-sets/{taskId}` | `Exercise.jsx` → `loadExerciseSet({ taskId })` |
| Open bank exercise | `GET /api/bank/exercise/{setId}` | `Exercise.jsx` → `loadExerciseSet({ bankSetId })` |
| Open a persisted session summary | `GET /api/summary/{sessionId}` | `Summary.jsx` → `loadSessionSummary(sessionId)` |
| Check a task done | `PATCH /api/tasks/{id}` | `Home.jsx / Tasks.jsx` → `completeTask` |
| Submit adjustment request | `POST /api/tasks/{id}/adjustment-request` | `requestTaskAdjustment(task, draft)` |
| Add wrong Qs to error book | `POST /api/errors/batch` | `Summary.jsx` → `addSessionErrors` |
| Schedule independent verification | `POST /api/errors/{id}/variant` | `ErrorRedo.jsx` → `scheduleErrorVariant` |
| Record independent verification | `POST /api/errors/{id}/verification` | `Exercise.jsx` → `verifyErrorVariant` after the linked one-question set is persisted |
| Mark error mastered | `PATCH /api/errors/{id}` | `Errors.jsx` after the mastery gate |
| Submit redo | `POST /api/errors/{id}/redo` | `ErrorRedo.jsx` → `recordRedo` |
| List notes | `GET /api/notes` | `AppStore` / future dedicated Notes refresh |
| Create / edit note | `POST`/`PATCH /api/notes...` | `Notes.jsx` → `addNote` / `updateNote` |
| Organize / undo note | `POST /api/notes/{id}/organize` / `undo` | `Notes.jsx` → `organizeNote` / `undoNote` |
| Upload and classify material | `POST /api/material-uploads...` | Upload modal → `startMaterialUpload` / `processMaterialUpload` / `confirmMaterialUpload` / `cancelMaterialUpload` |
| Submit exercise set | `POST /api/sessions` | `Exercise.jsx` → `saveSession` |
| Create L6 transfer task | `POST /api/questions/{questionId}/variant` | `Exercise.jsx` → `generateVariant(sourceQuestion)` |
| Save settings | `PATCH /api/student/settings` | `Profile.jsx` SettingsModal |
| Save/restore study Check-in | `POST /api/learner-state-reports`; `GET .../current` | `Home.jsx` / `AppStore.jsx` |

Material/note actions expose pending keys `upload:create`, `upload:process:{id}`,
`upload:confirm:{id}`, `upload:cancel:{id}`, `note:update:{id}`, `note:organize:{id}`, and
`note:undo:{id}`. Upload actions accept an optional `{ signal: AbortSignal }`; an aborted modal
request may settle for its caller but cannot consume the late response into AppStore state. A
cancelled job also wins over a late process/confirm response, so asynchronous completion cannot
resurrect it.
When processing rejects with `error.job.status === "failed"`, AppStore projects that metadata-only job into
`uploadJobs` before surfacing the toast. The process pending key is still cleared in `finally`; aborted requests
do not consume a late failed payload.
