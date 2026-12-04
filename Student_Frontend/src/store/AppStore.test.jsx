import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { AppProvider, useApp } from './AppStore'
import { createAppServices } from './services'
import { ApiError } from '../api/client'
import { applyNoteOrganization, applyNotePatch, undoLastNoteVersion } from '../features/materials/noteVersions'
import { MATERIAL_FIXTURES } from '../data/materialFixtures'

const bootData = {
  tasks: [{ id: 't1', type: 'teacher_assigned', status: 'pending' }],
  taskAdjustments: [],
  sessions: {},
  errors: [],
  notes: [],
  uploadJobs: [],
  noteFolders: [],
  settings: { tone: 50 },
}

const completeHints = () => [1, 2, 3, 4, 5].map((level) => ({
  level,
  title: `Hint ${level}`,
  content: `Hint content ${level}`,
}))

const validQuestion = (overrides = {}) => ({
  id: 'q1',
  order: 1,
  type: 'calculation',
  topic: 'Calculus - Differentiation',
  difficulty: 2,
  content: 'Differentiate x squared.',
  acceptKeywords: ['2x'],
  correctDisplay: '2x',
  errorType: 'method',
  hints: completeHints(),
  ...overrides,
})

const validExerciseSet = (overrides = {}) => ({
  taskId: 't1',
  title: 'Task set',
  subject: 'A-Level Math',
  questions: [validQuestion()],
  ...overrides,
})

const validVariant = (overrides = {}) => {
  const sourceQuestionId = overrides.sourceQuestionId || 'q-source'
  const exerciseSet = {
    ...validExerciseSet({
      id: 'variant-1',
      taskId: 'variant-task-1',
      title: 'Variant',
      sourceQuestionId,
      questions: [validQuestion({ id: 'variant-q1', variantOf: sourceQuestionId })],
    }),
    ...overrides.exerciseSet,
  }
  const task = overrides.task === null
    ? null
    : {
        id: 'variant-task-1',
        title: 'Variant',
        exerciseSetId: exerciseSet.id,
        type: 'ai_recommended',
        status: 'pending',
        sourceQuestionId,
        ...overrides.task,
      }
  return { exerciseSet, task }
}

const validError = (overrides = {}) => ({
  id: 'e1',
  questionId: 'q-error',
  subject: 'A-Level Math',
  errorType: 'calculation',
  questionSummary: 'Differentiate the function.',
  questionContent: 'Differentiate x squared.',
  errorDescription: 'A calculation slip.',
  relatedTopic: 'Calculus - Differentiation',
  topicId: 'calculus-differentiation',
  firstOccurredAt: '2026-08-01T00:00:00.000Z',
  lastOccurredAt: '2026-08-01T00:00:00.000Z',
  repeatCount: 1,
  status: 'pending_review',
  studentAnswer: 'x',
  correctAnswer: '2x',
  analysis: 'Apply the power rule.',
  acceptKeywords: ['2x'],
  redoHistory: [],
  verificationVariantId: null,
  variantVerifiedAt: null,
  ...overrides,
})

const validNote = (overrides = {}) => ({
  id: 'n1',
  title: 'Original note',
  folderId: 'f-math',
  folderPath: 'A-Level Math',
  tags: ['calculus'],
  content: [{ t: 'p', v: 'Original content' }],
  linkedTopics: ['topic-existing'],
  linkedErrors: [],
  aiSuggestions: [{ id: 's-tag', type: 'add_tag', tag: 'exam-ready' }],
  source: 'typed',
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z',
  versions: [],
  version: 1,
  ...overrides,
})

const validUploadJob = (overrides = {}) => ({
  id: 'job-1',
  fileName: 'notes.jpg',
  mimeType: 'image/jpeg',
  size: 1000,
  materialType: 'handwritten_draft',
  createdAt: '2026-08-06T00:00:00.000Z',
  updatedAt: '2026-08-06T00:00:00.000Z',
  progress: 0,
  status: 'queued',
  ...overrides,
})

const validClassificationResult = (overrides = {}) => ({
  ...MATERIAL_FIXTURES.alevel_handwritten_calculus_note,
  ...overrides,
})

const scheduledErrorVariant = (error = validError({
  status: 'verification_due',
  redoHistory: [{ attemptedAt: '2026-08-06T00:00:00.000Z', answer: '2x', isCorrect: true, timeSpent: 20 }],
})) => {
  const generated = validVariant({
    sourceQuestionId: error.questionId,
    task: { verificationForErrorId: error.id },
  })
  return {
    ...generated,
    error: { ...error, verificationVariantId: generated.exerciseSet.id, variantVerifiedAt: null },
  }
}

const taskFailureCases = [
  ['completion', 'completeTask', (app) => app.completeTask('t1')],
  ['addition', 'createTask', (app) => app.addTask({ title: 'Concurrent task' })],
  ['adjustment', 'reportTaskAdjustment', (app) => app.requestTaskAdjustment(app.tasks[0], {
    reason: 'difficulty',
    details: '',
    availableMinutes: 20,
    proposedDueAt: '2026-08-08T10:00:00.000Z',
  })],
]

const errorFailureCases = [
  ['redo', 'submitRedo', (app) => app.recordRedo('e1', {
    attemptedAt: '2026-08-07T00:00:00.000Z',
    answer: '2x',
    isCorrect: true,
    timeSpent: 20,
  })],
  ['session-error upsert', 'upsertErrors', (app) => app.addSessionErrors([validError({
    id: 'incoming-error',
    firstOccurredAt: '2026-08-07T00:00:00.000Z',
    lastOccurredAt: '2026-08-07T00:00:00.000Z',
    occurrences: ['2026-08-07T00:00:00.000Z'],
    occurrenceKeys: ['session:s-new:question:q-error'],
    occurrenceRecords: [{
      key: 'session:s-new:question:q-error',
      occurredAt: '2026-08-07T00:00:00.000Z',
    }],
  })])],
]

function createApi(overrides = {}) {
  return {
    bootstrap: () => Promise.resolve(bootData),
    completeTask: () => Promise.resolve({ task: { id: 't1', status: 'completed' } }),
    reportTaskAdjustment: (_, request) => Promise.resolve({ request, task: { id: 't1', status: 'pending', adjustmentStatus: 'submitted' } }),
    createTask: (task) => Promise.resolve({ task }),
    addErrors: (items) => Promise.resolve({ errors: items }),
    upsertErrors: (items) => Promise.resolve({ errors: items }),
    getSessionSummary: () => Promise.resolve({ accuracy: 50, errorDistribution: { calculation: 1 } }),
    markErrorMastered: () => Promise.resolve({ error: { id: 'e1', status: 'mastered' } }),
    submitRedo: () => Promise.resolve({ error: { id: 'e1' } }),
    scheduleErrorVariant: () => Promise.resolve(scheduledErrorVariant()),
    verifyErrorVariant: (_, result) => Promise.resolve({
      error: validError({
        status: result.isCorrect ? 'verification_due' : 'reviewing',
        redoHistory: [{ attemptedAt: '2026-08-06T00:00:00.000Z', answer: '2x', isCorrect: true, timeSpent: 20 }],
        verificationVariantId: result.variantId,
        variantVerifiedAt: result.isCorrect ? result.verifiedAt : null,
        variantVerification: result,
      }),
    }),
    createNote: (note) => Promise.resolve({ note }),
    updateNote: () => Promise.resolve({ note: { id: 'n1' } }),
    createUploadJob: (metadata) => Promise.resolve({
      job: { ...metadata, updatedAt: metadata.createdAt, progress: 0, status: 'queued' },
    }),
    processUploadJob: (id) => Promise.resolve({ job: { id, status: 'needs_confirmation', progress: 100 } }),
    confirmUploadJob: (id) => Promise.resolve({
      job: { id, status: 'completed', progress: 100 },
      note: { id: `note-${id}`, title: 'Confirmed note', tags: [], content: [], linkedTopics: [], linkedErrors: [], source: 'typed', versions: [], version: 1 },
    }),
    cancelUploadJob: (id) => Promise.resolve({ job: { id, status: 'cancelled', progress: 0 } }),
    organizeNote: () => Promise.resolve({ note: { id: 'n1' } }),
    undoNote: () => Promise.resolve({ note: { id: 'n1' } }),
    getExerciseSet: (taskId) => Promise.resolve(validExerciseSet({ taskId })),
    getBankExerciseSet: (setId) => Promise.resolve(validExerciseSet({ id: setId, taskId: null, title: 'Bank set' })),
    submitSession: () => Promise.resolve({ sessionId: 's1' }),
    generateVariant: (sourceQuestionId) => Promise.resolve(validVariant({ sourceQuestionId })),
    updateSettings: () => Promise.resolve({ settings: bootData.settings }),
    getCurrentLearnerState: () => Promise.resolve(null),
    reportLearnerState: (report) => Promise.resolve({
      ...report,
      reportedAt: '2026-08-06T00:00:00.000Z',
      expiresAt: '2026-08-13T00:00:00.000Z',
    }),
    ...overrides,
  }
}

function Probe() {
  const { bootStatus, bootError, retryBootstrap, completeTask, requestTaskAdjustment, isActionPending, tasks, taskAdjustments } = useApp()
  return (
    <div>
      <output data-testid="boot-status">{bootStatus}</output>
      <output data-testid="boot-error">{bootError?.message || ''}</output>
      <output data-testid="task-id">{tasks[0]?.id || ''}</output>
      <output data-testid="task-status">{tasks[0]?.status || ''}</output>
      <output data-testid="task-two-status">{tasks[1]?.status || ''}</output>
      <output data-testid="adjustment-count">{taskAdjustments.length}</output>
      <output data-testid="pending-complete">{String(isActionPending('task:complete:t1'))}</output>
      <button onClick={() => { retryBootstrap() }}>Retry</button>
      <button onClick={() => { completeTask('t1').catch(() => {}) }}>Complete</button>
      <button onClick={() => { requestTaskAdjustment(tasks[0], { reason: 'difficulty', details: '', availableMinutes: 20, proposedDueAt: '2026-08-08T10:00:00.000Z' }).catch(() => {}) }}>Adjust</button>
    </div>
  )
}

function renderProvider(api) {
  return render(
    <AppProvider services={createAppServices({
      apiClient: api,
      now: () => new Date('2026-08-06T00:00:00.000Z'),
      createId: () => 'generated-id',
    })}>
      <Probe />
    </AppProvider>,
  )
}

async function renderApp(api, serviceOverrides = {}) {
  let current
  function Capture() {
    current = useApp()
    return <output data-testid="capture-status">{current.bootStatus}</output>
  }
  const view = render(
    <AppProvider services={createAppServices({
      apiClient: api,
      now: () => new Date('2026-08-06T00:00:00.000Z'),
      createId: () => 'generated-id',
      ...serviceOverrides,
    })}>
      <Capture />
    </AppProvider>,
  )
  await screen.findByText('ready', { selector: '[data-testid="capture-status"]' })
  return { view, get app() { return current } }
}

test('loads the active learner check-in and replaces it after a successful report', async () => {
  const current = {
    reportId: 'checkin-current',
    studyLoad: 'normal',
    availableMinutes: 60,
    confidence: 'medium',
    wantsHelp: false,
    reportedAt: '2026-08-05T00:00:00.000Z',
    expiresAt: '2026-08-12T00:00:00.000Z',
  }
  const api = createApi({ getCurrentLearnerState: vi.fn().mockResolvedValue(current) })
  const harness = await renderApp(api)
  await waitFor(() => expect(harness.app.learnerState).toEqual(current))

  await act(async () => {
    await harness.app.reportLearnerState({
      studyLoad: 'heavy',
      availableMinutes: 30,
      confidence: 'low',
      wantsHelp: true,
    })
  })

  expect(harness.app.learnerState).toMatchObject({
    reportId: 'generated-id',
    studyLoad: 'heavy',
    availableMinutes: 30,
  })
})

test('does not let a stale bootstrap check-in overwrite a newly saved report', async () => {
  let resolveCurrent
  const currentRequest = new Promise((resolve) => { resolveCurrent = resolve })
  const harness = await renderApp(createApi({
    getCurrentLearnerState: () => currentRequest,
  }))

  await act(async () => {
    await harness.app.reportLearnerState({
      studyLoad: 'heavy',
      availableMinutes: 30,
      confidence: 'low',
      wantsHelp: true,
    })
  })
  const saved = harness.app.learnerState

  await act(async () => {
    resolveCurrent({
      reportId: 'stale-report',
      studyLoad: 'light',
      availableMinutes: 120,
      confidence: 'high',
      wantsHelp: false,
      reportedAt: '2026-08-05T00:00:00.000Z',
      expiresAt: '2026-08-12T00:00:00.000Z',
    })
    await currentRequest
  })

  expect(harness.app.learnerState).toEqual(saved)
})

test('deduplicates concurrent exercise loads, exposes the exact pending key, and caches the set', async () => {
  // Catches duplicate reads and cache commits that use the returned set ID instead of the requested task ID.
  let resolveLoad
  const getExerciseSet = vi.fn(() => new Promise((resolve) => { resolveLoad = resolve }))
  const harness = await renderApp(createApi({ getExerciseSet }))
  let first
  let second

  act(() => {
    first = harness.app.loadExerciseSet({ taskId: 't1' })
    second = harness.app.loadExerciseSet({ taskId: 't1' })
  })

  expect(second).toBe(first)
  expect(getExerciseSet).toHaveBeenCalledTimes(1)
  await waitFor(() => expect(harness.app.isActionPending('exercise:load:t1')).toBe(true))
  const set = validExerciseSet({ taskId: 't1', title: 'Loaded set' })
  await act(async () => {
    resolveLoad(set)
    await Promise.all([first, second])
  })

  expect(harness.app.exerciseCache['task:t1']).toEqual(set)
  expect(harness.app.isActionPending('exercise:load:t1')).toBe(false)
  await expect(harness.app.loadExerciseSet({ taskId: 't1' })).resolves.toEqual(set)
  expect(getExerciseSet).toHaveBeenCalledTimes(1)
})

test('loads bank sets through the bank API and retries cleanly after a failed load', async () => {
  // Catches failed loads getting stuck in the in-flight map or dispatching to the wrong read endpoint.
  let attempts = 0
  const getBankExerciseSet = vi.fn((id) => {
    attempts += 1
    return attempts === 1
      ? Promise.reject(new Error('bank offline'))
      : Promise.resolve(validExerciseSet({ id, taskId: null, title: 'Bank set' }))
  })
  const harness = await renderApp(createApi({ getBankExerciseSet }))

  await act(async () => {
    await expect(harness.app.loadExerciseSet({ bankSetId: 'bq1' })).rejects.toThrow('bank offline')
  })
  expect(harness.app.exerciseCache['bank:bq1']).toBeUndefined()
  expect(harness.app.isActionPending('exercise:load:bq1')).toBe(false)

  await act(async () => {
    await expect(harness.app.loadExerciseSet({ bankSetId: 'bq1' })).resolves.toMatchObject({ id: 'bq1' })
  })
  expect(getBankExerciseSet).toHaveBeenCalledTimes(2)
  expect(harness.app.exerciseCache['bank:bq1']).toMatchObject({ id: 'bq1' })
})

test.each([
  ['a null question', validExerciseSet({ questions: [null] })],
  ['invalid choice options', validExerciseSet({ questions: [validQuestion({ type: 'choice', options: null, correctIndex: 0 })] })],
  ['missing hints', validExerciseSet({ questions: [validQuestion({ hints: null })] })],
])('rejects and never caches an exercise response with %s, then retries the same route', async (_, malformedSet) => {
  const recoveredSet = validExerciseSet({ taskId: 'invalid-task', title: 'Recovered set' })
  const getExerciseSet = vi.fn()
    .mockResolvedValueOnce(malformedSet)
    .mockResolvedValueOnce(recoveredSet)
  const harness = await renderApp(createApi({ getExerciseSet }))

  await act(async () => {
    await expect(harness.app.loadExerciseSet({ taskId: 'invalid-task' }))
      .rejects.toThrow('Exercise data is incomplete or invalid.')
  })
  expect(harness.app.exerciseCache['task:invalid-task']).toBeUndefined()
  expect(harness.app.isActionPending('exercise:load:invalid-task')).toBe(false)

  await act(async () => {
    await expect(harness.app.loadExerciseSet({ taskId: 'invalid-task' })).resolves.toEqual(recoveredSet)
  })
  expect(getExerciseSet).toHaveBeenCalledTimes(2)
  expect(harness.app.exerciseCache['task:invalid-task']).toEqual(recoveredSet)
})

test.each([
  ['a missing task ID', validExerciseSet({ taskId: undefined })],
  ['a different task ID', validExerciseSet({ taskId: 'another-task' })],
])('rejects a renderable task set with %s before caching, then retries the requested task', async (_, wrongSet) => {
  const recoveredSet = validExerciseSet({ taskId: 'expected-task', title: 'Expected task set' })
  const getExerciseSet = vi.fn()
    .mockResolvedValueOnce(wrongSet)
    .mockResolvedValueOnce(recoveredSet)
  const harness = await renderApp(createApi({ getExerciseSet }))

  await act(async () => {
    await expect(harness.app.loadExerciseSet({ taskId: 'expected-task' }))
      .rejects.toThrow('Exercise data is incomplete or invalid.')
  })
  expect(harness.app.exerciseCache['task:expected-task']).toBeUndefined()
  expect(harness.app.isActionPending('exercise:load:expected-task')).toBe(false)

  await act(async () => {
    await expect(harness.app.loadExerciseSet({ taskId: 'expected-task' })).resolves.toEqual(recoveredSet)
  })
  expect(getExerciseSet).toHaveBeenCalledTimes(2)
  expect(harness.app.exerciseCache['task:expected-task']).toEqual(recoveredSet)
})

test('accepts a renderable bank set without inventing a returned-ID provenance requirement', async () => {
  const bankSet = validExerciseSet({ id: undefined, taskId: undefined, title: 'ID-free bank set' })
  const getBankExerciseSet = vi.fn(() => Promise.resolve(bankSet))
  const harness = await renderApp(createApi({ getBankExerciseSet }))

  await act(async () => {
    await expect(harness.app.loadExerciseSet({ bankSetId: 'bank-route-id' })).resolves.toEqual(bankSet)
  })
  expect(harness.app.exerciseCache['bank:bank-route-id']).toEqual(bankSet)
})

test.each([
  ['task first', ['task', 'bank']],
  ['bank first', ['bank', 'task']],
])('keeps task and bank cache entries separate when the raw IDs match: %s', async (_, order) => {
  // Catches either source returning a cached set loaded through the other route.
  const getExerciseSet = vi.fn((id) => Promise.resolve(validExerciseSet({ kind: 'task', taskId: id })))
  const getBankExerciseSet = vi.fn((id) => Promise.resolve(validExerciseSet({ kind: 'bank', id, taskId: null, title: 'Bank set' })))
  const harness = await renderApp(createApi({ getExerciseSet, getBankExerciseSet }))
  const results = {}

  for (const source of order) {
    await act(async () => {
      results[source] = source === 'task'
        ? await harness.app.loadExerciseSet({ taskId: 'same' })
        : await harness.app.loadExerciseSet({ bankSetId: 'same' })
    })
  }

  expect(results.task).toMatchObject({ kind: 'task', taskId: 'same' })
  expect(results.bank).toMatchObject({ kind: 'bank', id: 'same' })
  expect(harness.app.exerciseCache['task:same']).toEqual(results.task)
  expect(harness.app.exerciseCache['bank:same']).toEqual(results.bank)
  expect(getExerciseSet).toHaveBeenCalledTimes(1)
  expect(getBankExerciseSet).toHaveBeenCalledTimes(1)
})

test('deduplicates same-source loads while task and bank collisions run independently under one public pending key', async () => {
  // Catches the shared raw ID deduping different sources or clearing public pending after only one source settles.
  let resolveTask
  let resolveBank
  const getExerciseSet = vi.fn(() => new Promise((resolve) => { resolveTask = resolve }))
  const getBankExerciseSet = vi.fn(() => new Promise((resolve) => { resolveBank = resolve }))
  const harness = await renderApp(createApi({ getExerciseSet, getBankExerciseSet }))
  let taskLoad
  let duplicateTaskLoad
  let bankLoad

  act(() => {
    taskLoad = harness.app.loadExerciseSet({ taskId: 'same' })
    duplicateTaskLoad = harness.app.loadExerciseSet({ taskId: 'same' })
    bankLoad = harness.app.loadExerciseSet({ bankSetId: 'same' })
  })

  expect(duplicateTaskLoad).toBe(taskLoad)
  expect(getExerciseSet).toHaveBeenCalledTimes(1)
  expect(getBankExerciseSet).toHaveBeenCalledTimes(1)
  await waitFor(() => expect(harness.app.isActionPending('exercise:load:same')).toBe(true))

  await act(async () => {
    resolveTask(validExerciseSet({ kind: 'task', taskId: 'same' }))
    await taskLoad
  })
  expect(harness.app.isActionPending('exercise:load:same')).toBe(true)

  await act(async () => {
    resolveBank(validExerciseSet({ kind: 'bank', id: 'same', taskId: null, title: 'Bank set' }))
    await bankLoad
  })
  expect(harness.app.isActionPending('exercise:load:same')).toBe(false)
  expect(harness.app.exerciseCache['task:same']).toMatchObject({ kind: 'task' })
  expect(harness.app.exerciseCache['bank:same']).toMatchObject({ kind: 'bank' })
})

test('persists a session before completing its task and merges the returned task', async () => {
  // Catches session/task ordering reversal and completion results being ignored by task state.
  const events = []
  const api = createApi({
    submitSession: async (session) => { events.push(`session:${session.sessionId}`); return { sessionId: session.sessionId } },
    completeTask: async (id) => {
      events.push(`task:${id}`)
      return { task: { id, type: 'teacher_assigned', status: 'completed', completedAt: '2026-08-06T00:01:00.000Z' } }
    },
  })
  const harness = await renderApp(api)
  const session = { sessionId: 's-complete', taskId: 't1', completedAt: '2026-08-06T00:00:00.000Z', questions: [] }

  let operation
  act(() => { operation = harness.app.saveSession(session) })
  await waitFor(() => expect(harness.app.isActionPending('exercise:submit:s-complete')).toBe(true))
  await act(async () => { await operation })

  expect(events).toEqual(['session:s-complete', 'task:t1'])
  expect(harness.app.lastSession).toMatchObject({ sessionId: 's-complete', taskId: 't1' })
  expect(harness.app.tasks[0]).toMatchObject({ id: 't1', status: 'completed', completedAt: '2026-08-06T00:01:00.000Z' })
  expect(harness.app.isActionPending('exercise:submit:s-complete')).toBe(false)
})

test('keeps a saved session and safely retries task completion without submitting it twice', async () => {
  // Catches completion failure rolling back durable work or a retry colliding with duplicate session storage.
  const submitSession = vi.fn((session) => Promise.resolve({ sessionId: session.sessionId }))
  let completionAttempts = 0
  const completeTask = vi.fn((id) => {
    completionAttempts += 1
    return completionAttempts === 1
      ? Promise.reject(new Error('completion offline'))
      : Promise.resolve({ task: { id, type: 'teacher_assigned', status: 'completed' } })
  })
  const harness = await renderApp(createApi({ submitSession, completeTask }))
  const session = { sessionId: 's-retry', taskId: 't1', completedAt: '2026-08-06T00:00:00.000Z', questions: [] }

  await act(async () => {
    await expect(harness.app.saveSession(session)).resolves.toMatchObject({ completionPending: true })
  })
  expect(harness.app.lastSession).toMatchObject({ sessionId: 's-retry' })
  expect(harness.app.tasks[0]).toMatchObject({ id: 't1', status: 'pending' })
  expect(harness.app.toast).toMatchObject({ message: 'Session saved; task completion will retry' })

  await act(async () => {
    await expect(harness.app.saveSession(session)).resolves.toMatchObject({ completionPending: false })
  })
  expect(submitSession).toHaveBeenCalledTimes(1)
  expect(completeTask).toHaveBeenCalledTimes(2)
  expect(harness.app.tasks[0]).toMatchObject({ id: 't1', status: 'completed' })
})

test.each([
  ['bank failure before task success', ['bank', 'task']],
  ['task success before bank failure', ['task', 'bank']],
])('serializes every session so a rollback cannot overwrite a successful lastSession: %s', async (_, order) => {
  // Catches task and bank sessions using different collection queues and racing whole-state rollback snapshots.
  const starts = []
  const deferred = {}
  const submitSession = vi.fn((session) => {
    const kind = session.taskId ? 'task' : 'bank'
    starts.push(kind)
    return new Promise((resolve, reject) => { deferred[kind] = { resolve, reject } })
  })
  const harness = await renderApp(createApi({
    submitSession,
    completeTask: (id) => Promise.resolve({ task: { id, type: 'teacher_assigned', status: 'completed' } }),
  }))
  const sessions = {
    task: { sessionId: `s-task-${order[0]}`, taskId: 't1', completedAt: '2026-08-06T00:00:00.000Z', questions: [] },
    bank: { sessionId: `s-bank-${order[0]}`, taskId: null, completedAt: '2026-08-06T00:00:00.000Z', questions: [] },
  }
  const operations = {}

  act(() => {
    for (const kind of order) operations[kind] = harness.app.saveSession(sessions[kind])
  })
  const bankSettlement = operations.bank.catch((error) => error)

  expect(starts).toEqual([order[0]])
  const first = order[0]
  if (first === 'bank') {
    await act(async () => { deferred.bank.reject(new Error('bank failed')); await bankSettlement })
    await waitFor(() => expect(starts).toEqual(['bank', 'task']))
    await act(async () => { deferred.task.resolve({ sessionId: sessions.task.sessionId }); await operations.task })
  } else {
    await act(async () => { deferred.task.resolve({ sessionId: sessions.task.sessionId }); await operations.task })
    await waitFor(() => expect(starts).toEqual(['task', 'bank']))
    await act(async () => { deferred.bank.reject(new Error('bank failed')); await bankSettlement })
  }

  expect(harness.app.lastSession).toMatchObject({ sessionId: sessions.task.sessionId, taskId: 't1' })
  expect(harness.app.tasks.find((task) => task.id === 't1')).toMatchObject({ status: 'completed' })
})

test.each([
  ['task action first', ['task-action', 'session']],
  ['session first', ['session', 'task-action']],
])('serializes session completion with existing task actions: %s', async (_, order) => {
  // Catches a failed sibling task rollback restoring a snapshot from before the session completed t1.
  const starts = []
  let resolveSession
  let rejectTaskTwo
  const submitSession = vi.fn((session) => {
    starts.push(`submit:${session.taskId}`)
    return new Promise((resolve) => { resolveSession = resolve })
  })
  const completeTask = vi.fn((id) => {
    starts.push(`complete:${id}`)
    if (id === 't2') return new Promise((_, reject) => { rejectTaskTwo = reject })
    return Promise.resolve({ task: { id, type: 'teacher_assigned', status: 'completed' } })
  })
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({
      ...bootData,
      tasks: [
        { id: 't1', type: 'teacher_assigned', status: 'pending' },
        { id: 't2', type: 'teacher_assigned', status: 'pending' },
      ],
    }),
    submitSession,
    completeTask,
  }))
  const session = { sessionId: 's-cross-task', taskId: 't1', completedAt: '2026-08-06T00:00:00.000Z', questions: [] }
  let sessionOperation
  let taskTwoSettlement

  act(() => {
    for (const operation of order) {
      if (operation === 'session') {
        sessionOperation = harness.app.saveSession(session)
      } else {
        taskTwoSettlement = harness.app.completeTask('t2').catch((error) => error)
      }
    }
  })

  expect(starts).toEqual([order[0] === 'session' ? 'submit:t1' : 'complete:t2'])
  if (order[0] === 'session') {
    await act(async () => {
      resolveSession({ sessionId: session.sessionId })
      await sessionOperation
    })
    await waitFor(() => expect(starts).toEqual(['submit:t1', 'complete:t1', 'complete:t2']))
    await act(async () => { rejectTaskTwo(new Error('t2 failed')); await taskTwoSettlement })
  } else {
    await act(async () => { rejectTaskTwo(new Error('t2 failed')); await taskTwoSettlement })
    await waitFor(() => expect(starts).toEqual(['complete:t2', 'submit:t1']))
    await act(async () => {
      resolveSession({ sessionId: session.sessionId })
      await sessionOperation
    })
  }

  expect(harness.app.lastSession).toMatchObject({ sessionId: session.sessionId, taskId: 't1' })
  expect(harness.app.tasks).toEqual([
    expect.objectContaining({ id: 't1', status: 'completed' }),
    expect.objectContaining({ id: 't2', status: 'pending' }),
  ])
  expect(submitSession).toHaveBeenCalledTimes(1)
  expect(harness.app.isActionPending('exercise:submit:s-cross-task')).toBe(false)
  expect(harness.app.isActionPending('task:complete:t2')).toBe(false)
})

test.each([
  ['null response', null],
  ['empty response', {}],
  ['wrong task id', { task: { id: 't2', status: 'completed' } }],
  ['pending task status', { task: { id: 't1', status: 'pending' } }],
])('keeps completion pending for a malformed completion result: %s', async (_, invalidCompletion) => {
  // Catches a resolved but unconfirmed completion being treated as success or merged into another task.
  let completionAttempt = 0
  const submitSession = vi.fn((session) => Promise.resolve({ sessionId: session.sessionId }))
  const completeTask = vi.fn(() => {
    completionAttempt += 1
    return Promise.resolve(completionAttempt === 1
      ? invalidCompletion
      : { task: { id: 't1', type: 'teacher_assigned', status: 'completed' } })
  })
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({
      ...bootData,
      tasks: [
        { id: 't1', type: 'teacher_assigned', status: 'pending' },
        { id: 't2', type: 'teacher_assigned', status: 'pending' },
      ],
    }),
    submitSession,
    completeTask,
  }))
  const session = { sessionId: `s-invalid-${completionAttempt}-${String(invalidCompletion)}`, taskId: 't1', completedAt: '2026-08-06T00:00:00.000Z', questions: [] }

  await act(async () => {
    await expect(harness.app.saveSession(session)).resolves.toMatchObject({
      sessionId: session.sessionId,
      completionPending: true,
    })
  })
  expect(harness.app.lastSession).toMatchObject({ sessionId: session.sessionId })
  expect(harness.app.tasks).toEqual([
    expect.objectContaining({ id: 't1', status: 'pending' }),
    expect.objectContaining({ id: 't2', status: 'pending' }),
  ])
  expect(harness.app.toast).toMatchObject({ message: 'Session saved; task completion will retry' })

  await act(async () => {
    await expect(harness.app.saveSession(session)).resolves.toMatchObject({ completionPending: false })
  })
  expect(submitSession).toHaveBeenCalledTimes(1)
  expect(completeTask).toHaveBeenCalledTimes(2)
  expect(harness.app.tasks.find((task) => task.id === 't1')).toMatchObject({ status: 'completed' })
})

test('adopts a canonical session ID and retries it without another session POST', async () => {
  // Catches canonical IDs being shown but not remembered as already persisted.
  const submitSession = vi.fn(() => Promise.resolve({ sessionId: 'canonical-session' }))
  const harness = await renderApp(createApi({ submitSession }))
  const request = { sessionId: 'request-session', taskId: null, completedAt: '2026-08-06T00:00:00.000Z', questions: [] }

  let firstResult
  await act(async () => { firstResult = await harness.app.saveSession(request) })
  expect(firstResult).toMatchObject({ sessionId: 'canonical-session' })
  expect(harness.app.lastSession).toMatchObject({ sessionId: 'canonical-session' })

  await act(async () => {
    await expect(harness.app.saveSession(harness.app.lastSession)).resolves.toMatchObject({ sessionId: 'canonical-session' })
  })
  expect(submitSession).toHaveBeenCalledTimes(1)
})

test('indexes a successful save only under its canonical session ID', async () => {
  const submitSession = vi.fn(() => Promise.resolve({ sessionId: 'canonical-session' }))
  const harness = await renderApp(createApi({ submitSession }))
  const request = { sessionId: 'request-session', taskId: null, completedAt: '2026-08-06T00:00:00.000Z', questions: [] }

  await act(async () => { await harness.app.saveSession(request) })

  expect(harness.app.sessions['canonical-session']).toMatchObject({
    sessionId: 'canonical-session',
    taskId: null,
  })
  expect(harness.app.sessions['request-session']).toBeUndefined()
})

test('keeps bootstrapped sessions unchanged when persistence fails', async () => {
  const existingSession = { sessionId: 'existing-session', taskId: null, questions: [] }
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({
      ...bootData,
      sessions: { 'existing-session': existingSession },
    }),
    submitSession: () => Promise.reject(new Error('session offline')),
  }))

  await act(async () => {
    await expect(harness.app.saveSession({ sessionId: 'failed-session', taskId: null, questions: [] }))
      .rejects.toThrow('session offline')
  })

  expect(harness.app.sessions).toEqual({ 'existing-session': existingSession })
  expect(harness.app.sessions['failed-session']).toBeUndefined()
})

test.each([
  ['null', null],
  ['empty object', {}],
  ['blank ID', { sessionId: '   ' }],
  ['mistyped ID', { sessionId: 42 }],
])('falls back to the request session ID for a malformed submit response: %s', async (_, response) => {
  // Catches durable session writes returning an unusable ID to the page/store.
  const submitSession = vi.fn(() => Promise.resolve(response))
  const harness = await renderApp(createApi({ submitSession }))
  const request = { sessionId: 'request-fallback', taskId: null, completedAt: '2026-08-06T00:00:00.000Z', questions: [] }

  let result
  await act(async () => { result = await harness.app.saveSession(request) })

  expect(result).toMatchObject({ sessionId: 'request-fallback', completionPending: false })
  expect(harness.app.lastSession).toMatchObject({ sessionId: 'request-fallback' })
  await act(async () => { await harness.app.saveSession(harness.app.lastSession) })
  expect(submitSession).toHaveBeenCalledTimes(1)
})

test('does not associate a canonical response ID that already belongs to another session', async () => {
  // Catches a conflicting server ID replacing the request identity and making retries target the wrong record.
  const submitSession = vi.fn(() => Promise.resolve({ sessionId: 'existing-session' }))
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({
      ...bootData,
      sessions: { 'existing-session': { sessionId: 'existing-session', taskId: null } },
    }),
    submitSession,
  }))
  const request = { sessionId: 'new-request', taskId: null, completedAt: '2026-08-06T00:00:00.000Z', questions: [] }

  let result
  await act(async () => { result = await harness.app.saveSession(request) })

  expect(result).toMatchObject({ sessionId: 'new-request' })
  expect(harness.app.lastSession).toMatchObject({ sessionId: 'new-request' })
  await act(async () => { await harness.app.saveSession(harness.app.lastSession) })
  expect(submitSession).toHaveBeenCalledTimes(1)
})

test('rolls back lastSession when session persistence itself fails', async () => {
  // Catches optimistic session state being retained even though no durable save occurred.
  const harness = await renderApp(createApi({ submitSession: () => Promise.reject(new Error('session offline')) }))

  await act(async () => {
    await expect(harness.app.saveSession({ sessionId: 's-fail', taskId: 't1', questions: [] })).rejects.toThrow('session offline')
  })

  expect(harness.app.lastSession).toBeNull()
  expect(harness.app.tasks[0]).toMatchObject({ status: 'pending' })
  expect(harness.app.isActionPending('exercise:submit:s-fail')).toBe(false)
})

test('stores generated variants in cache and adds their task only once', async () => {
  // Catches an L6 response that is returned to the page but never becomes store-visible state.
  let resolveVariant
  const result = validVariant()
  const generateVariant = vi.fn(() => new Promise((resolve) => { resolveVariant = resolve }))
  const harness = await renderApp(createApi({ generateVariant }))
  const source = { id: 'q-source', topic: 'Calculus - Differentiation' }
  let first

  act(() => { first = harness.app.generateVariant(source) })
  await waitFor(() => expect(harness.app.isActionPending('exercise:variant:q-source')).toBe(true))
  await act(async () => { resolveVariant(result); await first })

  expect(generateVariant).toHaveBeenCalledWith('q-source')
  expect(harness.app.exerciseCache['set:variant-1']).toEqual(result.exerciseSet)
  expect(harness.app.tasks).toContainEqual(result.task)

  generateVariant.mockResolvedValueOnce(result)
  await act(async () => { await harness.app.generateVariant(source) })
  expect(harness.app.tasks.filter((task) => task.id === 'variant-task-1')).toHaveLength(1)
})

test.each([
  ['a missing task', () => validVariant({ sourceQuestionId: 'q-invalid-variant', task: null })],
  ['a missing task ID', () => validVariant({ sourceQuestionId: 'q-invalid-variant', task: { id: '' } })],
  ['a missing exercise-set ID', () => validVariant({ sourceQuestionId: 'q-invalid-variant', exerciseSet: { id: '' } })],
  ['a mismatched exercise-set ID', () => validVariant({ sourceQuestionId: 'q-invalid-variant', task: { exerciseSetId: 'another-set' } })],
  ['a non-recommended task type', () => validVariant({ sourceQuestionId: 'q-invalid-variant', task: { type: 'teacher_assigned' } })],
  ['a non-pending task status', () => validVariant({ sourceQuestionId: 'q-invalid-variant', task: { status: 'completed' } })],
  ['an empty generated question list', () => validVariant({ sourceQuestionId: 'q-invalid-variant', exerciseSet: { questions: [] } })],
  ['a missing set source', () => validVariant({ sourceQuestionId: 'q-invalid-variant', exerciseSet: { sourceQuestionId: undefined } })],
  ['the wrong set source', () => validVariant({ sourceQuestionId: 'q-invalid-variant', exerciseSet: { sourceQuestionId: 'another-source' } })],
  ['a missing task source', () => validVariant({ sourceQuestionId: 'q-invalid-variant', task: { sourceQuestionId: undefined } })],
  ['the wrong task source', () => validVariant({ sourceQuestionId: 'q-invalid-variant', task: { sourceQuestionId: 'another-source' } })],
  ['a missing question source', () => validVariant({ sourceQuestionId: 'q-invalid-variant', exerciseSet: { questions: [validQuestion({ id: 'variant-q1', variantOf: undefined })] } })],
  ['the wrong question source', () => validVariant({ sourceQuestionId: 'q-invalid-variant', exerciseSet: { questions: [validQuestion({ id: 'variant-q1', variantOf: 'another-source' })] } })],
])('rejects a generated variant with %s without mutating cache or tasks, then retries', async (_, makeMalformedResult) => {
  const recoveredResult = validVariant({ sourceQuestionId: 'q-invalid-variant' })
  const generateVariant = vi.fn()
    .mockResolvedValueOnce(makeMalformedResult())
    .mockResolvedValueOnce(recoveredResult)
  const harness = await renderApp(createApi({ generateVariant }))
  const originalTasks = [...harness.app.tasks]
  const source = { id: 'q-invalid-variant', topic: 'Calculus - Differentiation' }

  await act(async () => {
    await expect(harness.app.generateVariant(source))
      .rejects.toThrow('The generated variant is incomplete. Please try again.')
  })
  expect(harness.app.exerciseCache).toEqual({})
  expect(harness.app.tasks).toEqual(originalTasks)
  expect(harness.app.isActionPending('exercise:variant:q-invalid-variant')).toBe(false)

  await act(async () => {
    await expect(harness.app.generateVariant(source)).resolves.toEqual(recoveredResult)
  })
  expect(generateVariant).toHaveBeenCalledTimes(2)
  expect(harness.app.exerciseCache['set:variant-1']).toEqual(recoveredResult.exerciseSet)
  expect(harness.app.tasks).toContainEqual(recoveredResult.task)
})

test('does not consume a late exercise load after provider unmount', async () => {
  // Catches new exercise actions bypassing the existing mounted/action-generation guard.
  let resolveLoad
  let titleReads = 0
  const harness = await renderApp(createApi({
    getExerciseSet: () => new Promise((resolve) => { resolveLoad = resolve }),
  }))
  const operation = harness.app.loadExerciseSet({ taskId: 't1' })
  harness.view.unmount()

  await act(async () => {
    resolveLoad({ ...validExerciseSet({ taskId: 't1' }), get title() { titleReads += 1; return 'Late set' } })
    await operation
  })
  expect(titleReads).toBe(0)
})

test('exposes loading before bootstrap data becomes ready', async () => {
  // Catches a provider mutation that reports ready before data is available to consumers.
  renderProvider(createApi())

  expect(screen.getByTestId('boot-status')).toHaveTextContent('loading')
  await waitFor(() => expect(screen.getByTestId('boot-status')).toHaveTextContent('ready'))
  expect(screen.getByTestId('task-status')).toHaveTextContent('pending')
})

test('exposes a failed bootstrap and recovers to ready when retried', async () => {
  // Catches a bootstrap rejection that leaves consumers stuck in loading or cannot be retried.
  let attempt = 0
  renderProvider(createApi({
    bootstrap: () => {
      attempt += 1
      return attempt === 1 ? Promise.reject(new Error('offline')) : Promise.resolve(bootData)
    },
  }))

  expect(await screen.findByTestId('boot-status')).toHaveTextContent('error')
  expect(screen.getByTestId('boot-error')).toHaveTextContent('offline')

  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(screen.getByTestId('boot-status')).toHaveTextContent('loading')
  expect(await screen.findByTestId('boot-status')).toHaveTextContent('ready')
})

test('ignores a stale bootstrap completion after a replacement service becomes ready', async () => {
  // Catches a stale bootstrap response that overwrites data from the current service.
  let resolveFirstBootstrap
  const firstServices = createAppServices({
    apiClient: createApi({ bootstrap: () => new Promise((resolve) => { resolveFirstBootstrap = resolve }) }),
    now: () => new Date('2026-08-06T00:00:00.000Z'),
    createId: () => 'first-id',
  })
  const secondServices = createAppServices({
    apiClient: createApi({ bootstrap: () => Promise.resolve({ ...bootData, tasks: [{ id: 'current-task', status: 'completed' }] }) }),
    now: () => new Date('2026-08-06T00:00:00.000Z'),
    createId: () => 'second-id',
  })
  const view = render(<AppProvider services={firstServices}><Probe /></AppProvider>)

  view.rerender(<AppProvider services={secondServices}><Probe /></AppProvider>)

  expect(await screen.findByTestId('boot-status')).toHaveTextContent('ready')
  expect(screen.getByTestId('task-id')).toHaveTextContent('current-task')

  await act(async () => {
    resolveFirstBootstrap({ ...bootData, tasks: [{ id: 'stale-task', status: 'pending' }] })
  })
  expect(screen.getByTestId('task-id')).toHaveTextContent('current-task')
})

test('does not consume deferred bootstrap data after the provider unmounts', async () => {
  // Characterizes the mounted/request guard: removing it reads late bootstrap data after unmount.
  let resolveBootstrap
  let collectionReads = 0
  const lateData = {
    get tasks() { collectionReads += 1; return [] },
    get errors() { collectionReads += 1; return [] },
    get notes() { collectionReads += 1; return [] },
    get noteFolders() { collectionReads += 1; return [] },
    get settings() { collectionReads += 1; return {} },
  }
  const view = renderProvider(createApi({
    bootstrap: () => new Promise((resolve) => { resolveBootstrap = resolve }),
  }))

  view.unmount()
  await act(async () => {
    resolveBootstrap(lateData)
  })

  expect(collectionReads).toBe(0)
})

test('serializes different task keys so one rollback cannot undo another successful task write', async () => {
  // Catches queues keyed only by action ID, which let a stale whole-task snapshot undo a sibling write.
  let rejectFirst
  let resolveSecond
  const starts = []
  const api = createApi({
    bootstrap: () => Promise.resolve({
      ...bootData,
      tasks: [{ id: 't1', status: 'pending' }, { id: 't2', status: 'pending' }],
    }),
    completeTask: (id) => new Promise((resolve, reject) => {
      starts.push(id)
      if (id === 't1') rejectFirst = reject
      else resolveSecond = resolve
    }),
  })

  function TwoTaskProbe() {
    const { tasks, completeTask } = useApp()
    return (
      <div>
        <output data-testid="t1-status">{tasks.find((task) => task.id === 't1')?.status}</output>
        <output data-testid="t2-status">{tasks.find((task) => task.id === 't2')?.status}</output>
        <button onClick={() => completeTask('t1').catch(() => {})}>Complete first</button>
        <button onClick={() => completeTask('t2').catch(() => {})}>Complete second</button>
      </div>
    )
  }

  render(
    <AppProvider services={createAppServices({ apiClient: api })}>
      <TwoTaskProbe />
    </AppProvider>,
  )
  await waitFor(() => expect(screen.getByTestId('t1-status')).toHaveTextContent('pending'))

  fireEvent.click(screen.getByRole('button', { name: 'Complete first' }))
  fireEvent.click(screen.getByRole('button', { name: 'Complete second' }))
  expect(starts).toEqual(['t1'])

  await act(async () => { rejectFirst(new Error('first failed')) })
  await waitFor(() => expect(starts).toEqual(['t1', 't2']))
  await act(async () => { resolveSecond({ task: { id: 't2', status: 'completed' } }) })

  await waitFor(() => expect(screen.getByTestId('t2-status')).toHaveTextContent('completed'))
  expect(screen.getByTestId('t1-status')).toHaveTextContent('pending')
})

test('allows writes to different collections to start concurrently', async () => {
  // Characterizes collection-scoped queues: replacing them with one global queue blocks unrelated writes.
  let resolveTask
  let resolveNote
  const starts = []
  const api = createApi({
    completeTask: () => new Promise((resolve) => { starts.push('tasks'); resolveTask = resolve }),
    createNote: () => new Promise((resolve) => { starts.push('notes'); resolveNote = resolve }),
  })

  function CrossCollectionProbe() {
    const { bootStatus, completeTask, addNote } = useApp()
    return (
      <div>
        <output>{bootStatus}</output>
        <button onClick={() => completeTask('t1').catch(() => {})}>Complete task</button>
        <button onClick={() => addNote({ title: 'Concurrent note' }).catch(() => {})}>Create note</button>
      </div>
    )
  }

  render(
    <AppProvider services={createAppServices({
      apiClient: api,
      createId: () => 'concurrent-note',
      now: () => new Date('2026-08-06T00:00:00.000Z'),
    })}>
      <CrossCollectionProbe />
    </AppProvider>,
  )
  await screen.findByText('ready')
  fireEvent.click(screen.getByRole('button', { name: 'Complete task' }))
  fireEvent.click(screen.getByRole('button', { name: 'Create note' }))

  expect(starts).toEqual(['tasks', 'notes'])
  await act(async () => {
    resolveTask({ task: { id: 't1', status: 'completed' } })
    resolveNote({ note: { id: 'concurrent-note' } })
  })
})

test('authors task/error/note/session IDs and reads the injected clock once for each timestamped action', async () => {
  // Catches caller-provided/global IDs or repeated clock reads producing inconsistent action metadata.
  const calls = { task: null, errors: null, redo: null, note: null, session: null }
  const api = createApi({
    createTask: async (task) => { calls.task = task; return { task } },
    addErrors: async (errors) => { calls.errors = errors; return { errors } },
    submitRedo: async (_, attempt) => { calls.redo = attempt; return { error: { id: 'e1' } } },
    createNote: async (note) => { calls.note = note; return { note } },
    submitSession: async (session) => { calls.session = session; return { sessionId: session.sessionId } },
  })
  let nowCalls = 0
  let idCalls = 0
  const services = createAppServices({
    apiClient: api,
    now: () => { nowCalls += 1; return new Date('2026-08-06T12:34:56.000Z') },
    createId: () => `generated-${++idCalls}`,
  })
  let actions

  function CreationProbe() {
    const app = useApp()
    actions = app
    return <output>{app.bootStatus}</output>
  }

  render(<AppProvider services={services}><CreationProbe /></AppProvider>)
  await screen.findByText('ready')
  const bootClockReads = nowCalls

  await act(async () => {
    await actions.addTask({ title: 'Task' })
    await actions.addErrors([{ questionId: 'q-new', redoHistory: [] }])
    await actions.recordRedo('e1', { answer: 'x', isCorrect: false, timeSpent: 1 })
    await actions.addNote({ title: 'Note' })
    await actions.saveSession({ questions: [{ result: { attempts: [{ answer: 'x', isCorrect: false }] } }] })
  })

  expect(calls.task.id).toBe('generated-1')
  expect(calls.errors[0]).toMatchObject({ id: 'generated-2', firstOccurredAt: '2026-08-06', lastOccurredAt: '2026-08-06' })
  expect(calls.redo.attemptedAt).toBe('2026-08-06T12:34:56.000Z')
  expect(calls.note).toMatchObject({ id: 'generated-3', createdAt: '2026-08-06', updatedAt: '2026-08-06' })
  expect(calls.session).toMatchObject({ sessionId: 'generated-4', completedAt: '2026-08-06T12:34:56.000Z' })
  expect(calls.session.questions[0].result.attempts[0].submittedAt).toBe('2026-08-06T12:34:56.000Z')
  expect(nowCalls - bootClockReads).toBe(4)
})

test('never exposes forged mastery from public addErrors and rolls it back when the boundary rejects', async () => {
  // Catches the compatibility action optimistically trusting caller-owned lifecycle fields.
  let rejectAdd
  const addErrors = vi.fn(() => new Promise((_, reject) => { rejectAdd = reject }))
  const harness = await renderApp(createApi({ addErrors }))
  const forged = validError({
    id: 'forged-mastered-error',
    questionId: 'forged-mastered-question',
    status: 'mastered',
    redoHistory: [{ attemptedAt: '2026-08-06', answer: '2x', isCorrect: true, timeSpent: 10 }],
    verificationVariantId: 'forged-variant',
    variantVerifiedAt: '2026-08-07',
    variantVerification: { variantId: 'forged-variant', isCorrect: true, verifiedAt: '2026-08-07' },
  })
  let operation

  act(() => { operation = harness.app.addErrors([forged]) })
  const optimisticStatus = harness.app.errors.find((error) => error.id === forged.id)?.status
  await act(async () => {
    rejectAdd(new Error('Invalid fresh recurrence lifecycle'))
    await operation.catch(() => undefined)
  })

  expect(optimisticStatus).not.toBe('mastered')
  expect(harness.app.errors.find((error) => error.id === forged.id)).toBeUndefined()
})

test('settles a deferred provider action without consuming success data after unmount', async () => {
  // Characterizes the action generation guard: removing it runs the note commit after unmount.
  let resolveCreate
  let operation
  let noteReads = 0
  const api = createApi({
    createNote: () => new Promise((resolve) => { resolveCreate = resolve }),
  })

  function AddNoteProbe() {
    const { bootStatus, addNote } = useApp()
    return <button onClick={() => { operation = addNote({ title: 'Late note' }) }}>{bootStatus}</button>
  }

  const view = render(
    <AppProvider services={createAppServices({ apiClient: api, createId: () => 'late-note', now: () => new Date('2026-08-06T00:00:00.000Z') })}>
      <AddNoteProbe />
    </AppProvider>,
  )
  await screen.findByRole('button', { name: 'ready' })
  fireEvent.click(screen.getByRole('button', { name: 'ready' }))
  view.unmount()

  await act(async () => {
    resolveCreate({ get note() { noteReads += 1; return { id: 'server-note' } } })
  })
  await expect(operation).resolves.toBeDefined()
  expect(noteReads).toBe(0)
})

test('settles a deferred provider rejection without reading it for rollback toast after unmount', async () => {
  // Characterizes late rejection guarding while ensuring queue-finally keeps the caller Promise settled.
  let rejectCreate
  let operation
  let messageReads = 0
  const failure = { get message() { messageReads += 1; return 'late failure' } }
  const api = createApi({
    createNote: () => new Promise((_, reject) => { rejectCreate = reject }),
  })

  function AddNoteProbe() {
    const { bootStatus, addNote } = useApp()
    return <button onClick={() => { operation = addNote({ title: 'Late note' }) }}>{bootStatus}</button>
  }

  const view = render(
    <AppProvider services={createAppServices({ apiClient: api, createId: () => 'late-note', now: () => new Date('2026-08-06T00:00:00.000Z') })}>
      <AddNoteProbe />
    </AppProvider>,
  )
  await screen.findByRole('button', { name: 'ready' })
  fireEvent.click(screen.getByRole('button', { name: 'ready' }))
  const settlement = operation.then(
    (value) => ({ value }),
    (error) => ({ error }),
  )
  view.unmount()

  await act(async () => { rejectCreate(failure) })
  expect((await settlement).error).toBe(failure)
  expect(messageReads).toBe(0)
})

test('keeps completed tasks in state and commits the persisted completion timestamp', async () => {
  // Catches a completion flow that filters history away or ignores the server's completedAt field.
  const api = createApi({
    completeTask: () => Promise.resolve({ task: { id: 't1', status: 'completed', completedAt: '2026-08-06T12:00:00.000Z', isOverdue: false } }),
  })
  renderProvider(api)
  await screen.findByText('ready', { selector: '[data-testid="boot-status"]' })

  fireEvent.click(screen.getByRole('button', { name: 'Complete' }))

  await waitFor(() => expect(screen.getByTestId('task-status')).toHaveTextContent('completed'))
  expect(screen.getByTestId('task-id')).toHaveTextContent('t1')
})

test('builds and optimistically persists an adjustment request with injected services', async () => {
  // Catches a store action that forwards UI draft data instead of building the domain request and state.
  let requestCall
  const api = createApi({
    reportTaskAdjustment: (_, request) => {
      requestCall = request
      return Promise.resolve({ request, task: { id: 't1', status: 'pending', adjustmentStatus: 'submitted' } })
    },
  })
  renderProvider(api)
  await screen.findByText('ready', { selector: '[data-testid="boot-status"]' })

  fireEvent.click(screen.getByRole('button', { name: 'Adjust' }))

  await waitFor(() => expect(screen.getByTestId('adjustment-count')).toHaveTextContent('1'))
  expect(requestCall).toEqual({
    id: 'generated-id', taskId: 't1', reason: 'difficulty', details: '', availableMinutes: 20,
    proposedDueAt: '2026-08-08T10:00:00.000Z', createdAt: '2026-08-06T00:00:00.000Z', status: 'submitted',
  })
})

test.each([
  ['explicit snapshot success', true, false, 0],
  ['explicit snapshot failure', true, true, 0],
  ['default snapshot success', false, false, 1],
  ['default snapshot failure', false, true, 1],
])('keeps toast rendering off the business clock for %s', async (_, supplied, fails, expectedClockReads) => {
  const actionNow = new Date('2026-08-06T00:00:00.000Z')
  const clock = vi.fn(() => actionNow)
  const failure = new Error('adjustment offline')
  const reportTaskAdjustment = vi.fn((id, request) => (fails
    ? Promise.reject(failure)
    : Promise.resolve({ request, task: { id, status: 'pending', adjustmentStatus: 'submitted' } })))
  let actions
  function ToastClockProbe() {
    actions = useApp()
    return <output>{actions.bootStatus}</output>
  }
  render(<AppProvider services={createAppServices({
    apiClient: createApi({ reportTaskAdjustment }),
    now: clock,
    createId: () => 'generated-id',
  })}><ToastClockProbe /></AppProvider>)
  await screen.findByText('ready')
  const draft = { reason: 'difficulty', details: '', availableMinutes: 20, proposedDueAt: '2026-08-08T10:00:00.000Z' }
  const options = supplied ? { now: actionNow } : undefined
  const operation = actions.requestTaskAdjustment(actions.tasks[0], draft, options)

  if (fails) await expect(operation).rejects.toBe(failure)
  else await expect(operation).resolves.toBeDefined()

  expect(clock).toHaveBeenCalledTimes(expectedClockReads)
  await waitFor(() => expect(actions.toast).toMatchObject({
    message: fails ? failure.message : 'Adjustment request sent to your teacher.',
    type: fails ? 'error' : 'success',
  }))
})

test('assigns unique monotonic keys to consecutive toasts without reading the app clock', async () => {
  const clock = vi.fn(() => new Date('2026-08-06T00:00:00.000Z'))
  let actions
  function ToastProbe() {
    actions = useApp()
    return <output>{actions.bootStatus}</output>
  }
  render(<AppProvider services={createAppServices({
    apiClient: createApi(),
    now: clock,
  })}><ToastProbe /></AppProvider>)
  await screen.findByText('ready')

  act(() => { actions.showToast('First toast') })
  const first = actions.toast
  act(() => { actions.showToast('Second toast') })
  const second = actions.toast

  expect(clock).not.toHaveBeenCalled()
  expect(first).toMatchObject({ message: 'First toast', type: 'info' })
  expect(second).toMatchObject({ message: 'Second toast', type: 'info' })
  expect(second.key).toBeGreaterThan(first.key)
})

test.each([
  ['a thrown clock error', () => { throw new Error('clock unavailable') }],
  ['null', () => null],
  ['undefined', () => undefined],
  ['a non-Date value', () => '2026-08-06T00:00:00.000Z'],
  ['an invalid Date', () => new Date(Number.NaN)],
])('rejects a direct adjustment before mutation when the app clock returns %s', async (_, clock) => {
  const reportTaskAdjustment = vi.fn(() => Promise.resolve({}))
  let actions
  function ClockProbe() {
    actions = useApp()
    return <output>{actions.bootStatus}</output>
  }
  render(<AppProvider services={createAppServices({
    apiClient: createApi({ reportTaskAdjustment }),
    now: clock,
    createId: () => 'generated-id',
  })}><ClockProbe /></AppProvider>)
  await screen.findByText('ready')
  const beforeTasks = structuredClone(actions.tasks)
  const draft = { reason: 'difficulty', details: '', availableMinutes: 20, proposedDueAt: '2026-08-08T10:00:00.000Z' }
  let operation

  expect(() => {
    operation = actions.requestTaskAdjustment(actions.tasks[0], draft)
  }).not.toThrow()
  await expect(operation).rejects.toThrow('Unable to validate current time. Try again.')

  expect(reportTaskAdjustment).not.toHaveBeenCalled()
  expect(actions.tasks).toEqual(beforeTasks)
  expect(actions.taskAdjustments).toEqual([])
  expect(actions.isActionPending('task:adjust:t1')).toBe(false)
})

test('rejects an invalid supplied adjustment time without consulting the app clock', async () => {
  const reportTaskAdjustment = vi.fn(() => Promise.resolve({}))
  const clock = vi.fn(() => new Date('2026-08-06T00:00:00.000Z'))
  let actions
  function SuppliedClockProbe() {
    actions = useApp()
    return <output>{actions.bootStatus}</output>
  }
  render(<AppProvider services={createAppServices({
    apiClient: createApi({ reportTaskAdjustment }),
    now: clock,
    createId: () => 'generated-id',
  })}><SuppliedClockProbe /></AppProvider>)
  await screen.findByText('ready')
  const beforeTasks = structuredClone(actions.tasks)
  const draft = { reason: 'difficulty', details: '', availableMinutes: 20, proposedDueAt: '2026-08-08T10:00:00.000Z' }

  const operation = actions.requestTaskAdjustment(actions.tasks[0], draft, { now: null })
  await expect(operation).rejects.toThrow('Unable to validate current time. Try again.')

  expect(clock).not.toHaveBeenCalled()
  expect(reportTaskAdjustment).not.toHaveBeenCalled()
  expect(actions.tasks).toEqual(beforeTasks)
  expect(actions.taskAdjustments).toEqual([])
  expect(actions.isActionPending('task:adjust:t1')).toBe(false)
})

test('authors a direct adjustment from the Date internal slot instead of poisoned methods', async () => {
  const poisonedNow = new Date('2026-08-06T00:00:00.000Z')
  Object.defineProperties(poisonedNow, {
    getTime: { value: () => { throw new Error('poisoned getTime') } },
    toISOString: { value: () => 'forged-created-at' },
  })
  const clock = vi.fn(() => new Date('2099-01-01T00:00:00.000Z'))
  const reportTaskAdjustment = vi.fn((id, request) => Promise.resolve({
    request,
    task: { id, status: 'pending', adjustmentStatus: 'submitted' },
  }))
  let actions
  function PoisonedDateProbe() {
    actions = useApp()
    return <output>{actions.bootStatus}</output>
  }
  render(<AppProvider services={createAppServices({
    apiClient: createApi({ reportTaskAdjustment }),
    now: clock,
    createId: () => 'generated-id',
  })}><PoisonedDateProbe /></AppProvider>)
  await screen.findByText('ready')
  const draft = { reason: 'difficulty', details: '', availableMinutes: 20, proposedDueAt: '2026-08-08T10:00:00.000Z' }

  await expect(actions.requestTaskAdjustment(actions.tasks[0], draft, { now: poisonedNow }))
    .resolves.toBeDefined()

  expect(clock).not.toHaveBeenCalled()
  expect(reportTaskAdjustment).toHaveBeenCalledWith('t1', expect.objectContaining({
    createdAt: '2026-08-06T00:00:00.000Z',
  }))
})

test('rejects a supplied Date Proxy before a direct adjustment mutates or calls the API', async () => {
  const reportTaskAdjustment = vi.fn(() => Promise.resolve({}))
  let actions
  function ProxyDateProbe() {
    actions = useApp()
    return <output>{actions.bootStatus}</output>
  }
  render(<AppProvider services={createAppServices({
    apiClient: createApi({ reportTaskAdjustment }),
    now: () => new Date('2026-08-06T00:00:00.000Z'),
    createId: () => 'generated-id',
  })}><ProxyDateProbe /></AppProvider>)
  await screen.findByText('ready')
  const beforeTasks = structuredClone(actions.tasks)
  const draft = { reason: 'difficulty', details: '', availableMinutes: 20, proposedDueAt: '2026-08-08T10:00:00.000Z' }
  const proxiedNow = new Proxy(new Date('2026-08-06T00:00:00.000Z'), {})

  await expect(actions.requestTaskAdjustment(actions.tasks[0], draft, { now: proxiedNow }))
    .rejects.toThrow('Unable to validate current time. Try again.')

  expect(reportTaskAdjustment).not.toHaveBeenCalled()
  expect(actions.tasks).toEqual(beforeTasks)
  expect(actions.taskAdjustments).toEqual([])
  expect(actions.isActionPending('task:adjust:t1')).toBe(false)
})

test('rejects a duplicate task action and rolls back an adjustment failure without losing the task', async () => {
  // Catches duplicate task writes and a failed adjustment that leaves an optimistic request/task mutation behind.
  let rejectAdjustment
  const api = createApi({
    reportTaskAdjustment: () => new Promise((_, reject) => { rejectAdjustment = reject }),
  })
  let actions
  function AdjustmentProbe() {
    actions = useApp()
    return <output>{actions.bootStatus}</output>
  }
  render(<AppProvider services={createAppServices({
    apiClient: api,
    now: () => new Date('2026-08-06T00:00:00.000Z'),
    createId: () => 'generated-id',
  })}><AdjustmentProbe /></AppProvider>)
  await screen.findByText('ready')
  const draft = { reason: 'difficulty', details: '', availableMinutes: 20, proposedDueAt: '2026-08-08T10:00:00.000Z' }
  const first = actions.requestTaskAdjustment(actions.tasks[0], draft)
  const firstSettlement = first.catch((error) => error)

  await expect(actions.requestTaskAdjustment(actions.tasks[0], draft)).rejects.toThrow('already in progress')
  await waitFor(() => expect(actions.tasks).toMatchObject([{ id: 't1', status: 'pending', adjustmentStatus: 'submitted' }]))
  expect(actions.taskAdjustments).toHaveLength(1)

  await act(async () => { rejectAdjustment(new Error('offline')) })
  expect((await firstSettlement).message).toBe('offline')
  expect(actions.tasks).toMatchObject([{ id: 't1', status: 'pending' }])
  expect(actions.taskAdjustments).toEqual([])
})

test.each([
  ['completed teacher task', { id: 't1', type: 'teacher_assigned', status: 'completed' }],
  ['pending non-teacher task', { id: 't1', type: 'error_review', status: 'pending' }],
  ['teacher task with a submitted adjustment', { id: 't1', type: 'teacher_assigned', status: 'pending', adjustmentStatus: 'submitted' }],
])('rejects adjustment for a %s without mutating or calling the API', async (_, task) => {
  const reportTaskAdjustment = vi.fn(() => Promise.resolve({}))
  let actions
  function EligibilityProbe() {
    actions = useApp()
    return <output>{actions.bootStatus}</output>
  }
  render(<AppProvider services={createAppServices({
    apiClient: createApi({
      bootstrap: () => Promise.resolve({ ...bootData, tasks: [task] }),
      reportTaskAdjustment,
    }),
    now: () => new Date('2026-08-06T00:00:00.000Z'),
    createId: () => 'generated-id',
  })}><EligibilityProbe /></AppProvider>)
  await screen.findByText('ready')
  const before = actions.tasks[0]
  const draft = { reason: 'difficulty', details: '', availableMinutes: 20, proposedDueAt: '2026-08-08T10:00:00.000Z' }

  await expect(actions.requestTaskAdjustment(actions.tasks[0], draft)).rejects.toThrow(/pending teacher-assigned task/i)

  expect(reportTaskAdjustment).not.toHaveBeenCalled()
  expect(actions.tasks[0]).toEqual(before)
  expect(actions.taskAdjustments).toEqual([])
})

test('rejects a second adjustment after the first submitted request settles', async () => {
  const reportTaskAdjustment = vi.fn((_, request) => Promise.resolve({
    request,
    task: { id: 't1', type: 'teacher_assigned', status: 'pending', adjustmentStatus: 'submitted' },
  }))
  let actions
  function RepeatProbe() {
    actions = useApp()
    return <output>{actions.bootStatus}</output>
  }
  render(<AppProvider services={createAppServices({
    apiClient: createApi({ reportTaskAdjustment }),
    now: () => new Date('2026-08-06T00:00:00.000Z'),
    createId: () => `generated-${reportTaskAdjustment.mock.calls.length + 1}`,
  })}><RepeatProbe /></AppProvider>)
  await screen.findByText('ready')
  const draft = { reason: 'difficulty', details: '', availableMinutes: 20, proposedDueAt: '2026-08-08T10:00:00.000Z' }

  await act(async () => { await actions.requestTaskAdjustment(actions.tasks[0], draft) })
  await expect(actions.requestTaskAdjustment(actions.tasks[0], draft)).rejects.toThrow(/pending teacher-assigned task/i)

  expect(reportTaskAdjustment).toHaveBeenCalledTimes(1)
  expect(actions.tasks[0]).toMatchObject({ status: 'pending', adjustmentStatus: 'submitted' })
  expect(actions.taskAdjustments).toHaveLength(1)
})

test('loads and caches one exact session summary under its required pending key', async () => {
  // Catches duplicate summary reads, the wrong cache key, or pending state clearing before the request settles.
  let resolveSummary
  const getSessionSummary = vi.fn(() => new Promise((resolve) => { resolveSummary = resolve }))
  const harness = await renderApp(createApi({ getSessionSummary }))
  let first
  let duplicate

  act(() => {
    first = harness.app.loadSessionSummary('session/one')
    duplicate = harness.app.loadSessionSummary('session/one')
  })
  await expect(duplicate).rejects.toThrow('already in progress')
  await waitFor(() => expect(harness.app.isActionPending('summary:session/one')).toBe(true))
  const summary = { accuracy: 50, errorDistribution: { calculation: 1 }, wrongQuestions: [{ id: 'q1' }] }
  await act(async () => {
    resolveSummary(summary)
    await first
  })

  expect(getSessionSummary).toHaveBeenCalledTimes(1)
  expect(harness.app.sessionSummaries['session/one']).toEqual(summary)
  expect(harness.app.isActionPending('summary:session/one')).toBe(false)
  await expect(harness.app.loadSessionSummary('session/one')).resolves.toEqual(summary)
  expect(getSessionSummary).toHaveBeenCalledTimes(1)
})

test('preserves an existing summary and clears pending when a refresh request fails', async () => {
  // Catches a failed summary load erasing another session's cached diagnostic data.
  const getSessionSummary = vi.fn((id) => (
    id === 'session-ok'
      ? Promise.resolve({ accuracy: 100, errorDistribution: {} })
      : Promise.reject(new Error('summary offline'))
  ))
  const harness = await renderApp(createApi({ getSessionSummary }))
  await act(async () => { await harness.app.loadSessionSummary('session-ok') })

  await act(async () => {
    await expect(harness.app.loadSessionSummary('session-fail')).rejects.toThrow('summary offline')
  })
  expect(harness.app.sessionSummaries).toEqual({
    'session-ok': { accuracy: 100, errorDistribution: {} },
  })
  expect(harness.app.isActionPending('summary:session-fail')).toBe(false)
})

test('optimistically merges session errors idempotently and rolls back the whole merge on API failure', async () => {
  // Catches recurrence retries duplicating cards or a failed batch leaving optimistic evidence behind.
  let rejectUpsert
  const existing = validError({
    occurrenceKeys: ['session:s1:question:q-error'],
    occurrenceRecords: [{ key: 'session:s1:question:q-error', occurredAt: '2026-08-01T00:00:00.000Z' }],
    occurrences: ['2026-08-01T00:00:00.000Z'],
  })
  const incoming = validError({
    id: 'incoming-id',
    firstOccurredAt: '2026-08-06T00:00:00.000Z',
    lastOccurredAt: '2026-08-06T00:00:00.000Z',
    occurrenceKeys: ['session:s2:question:q-error'],
    occurrenceRecords: [{ key: 'session:s2:question:q-error', occurredAt: '2026-08-06T00:00:00.000Z' }],
    occurrences: ['2026-08-06T00:00:00.000Z'],
  })
  const upsertErrors = vi.fn(() => new Promise((_, reject) => { rejectUpsert = reject }))
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, errors: [existing] }),
    upsertErrors,
  }))
  let operation

  act(() => { operation = harness.app.addSessionErrors([incoming]) })
  await waitFor(() => expect(harness.app.isActionPending('errors:add')).toBe(true))
  expect(harness.app.errors).toHaveLength(1)
  expect(harness.app.errors[0]).toMatchObject({ id: 'e1', repeatCount: 2 })
  await expect(harness.app.addSessionErrors([incoming])).rejects.toThrow('already in progress')

  await act(async () => {
    rejectUpsert(new Error('errors offline'))
    await operation.catch(() => undefined)
  })
  expect(harness.app.errors).toEqual([existing])
  expect(harness.app.isActionPending('errors:add')).toBe(false)
})

test('commits the canonical persisted error collection returned by an upsert', async () => {
  // Catches the store retaining an optimistic incoming ID instead of the server's canonical card identity.
  const canonical = validError({ id: 'canonical-id', questionId: 'q-canonical' })
  const harness = await renderApp(createApi({
    upsertErrors: () => Promise.resolve({ errors: [canonical] }),
  }))

  await act(async () => {
    await harness.app.addSessionErrors([validError({ id: 'temporary-id', questionId: 'q-canonical' })])
  })
  expect(harness.app.errors).toEqual([canonical])
})

test('records a redo with the injected clock, exact pending key, canonical commit, and rollback', async () => {
  // Catches the store using legacy review transitions or failing to restore verification evidence after rejection.
  let rejectRedo
  const original = validError({ verificationVariantId: 'old-variant', variantVerifiedAt: '2026-08-02' })
  const submitRedo = vi.fn(() => new Promise((_, reject) => { rejectRedo = reject }))
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, errors: [original] }),
    submitRedo,
  }))
  let operation

  act(() => {
    operation = harness.app.recordRedo('e1', { answer: '2x', isCorrect: true, timeSpent: 20 })
  })
  await waitFor(() => expect(harness.app.isActionPending('error:redo:e1')).toBe(true))
  expect(harness.app.errors[0]).toMatchObject({
    status: 'verification_due',
    verificationVariantId: null,
    variantVerifiedAt: null,
    redoHistory: [expect.objectContaining({ attemptedAt: '2026-08-06T00:00:00.000Z', isCorrect: true })],
  })
  await expect(harness.app.recordRedo('e1', { answer: '2x', isCorrect: true, timeSpent: 20 }))
    .rejects.toThrow('already in progress')

  await act(async () => {
    rejectRedo(new Error('redo offline'))
    await operation.catch(() => undefined)
  })
  expect(harness.app.errors).toEqual([original])
  expect(harness.app.isActionPending('error:redo:e1')).toBe(false)
})

test('atomically consumes a provenance-checked scheduled variant and rolls back malformed or failed responses', async () => {
  // Catches caching an unrelated task/set or linking the error before all three persisted entities agree.
  const due = validError({
    status: 'verification_due',
    redoHistory: [{ attemptedAt: '2026-08-06T00:00:00.000Z', answer: '2x', isCorrect: true, timeSpent: 20 }],
  })
  const good = scheduledErrorVariant(due)
  const scheduleErrorVariant = vi.fn()
    .mockResolvedValueOnce({ ...good, task: { ...good.task, verificationForErrorId: 'another-error' } })
    .mockResolvedValueOnce(good)
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, errors: [due] }),
    scheduleErrorVariant,
  }))

  await act(async () => {
    await expect(harness.app.scheduleErrorVariant('e1')).rejects.toThrow('The generated verification variant is incomplete. Please try again.')
  })
  expect(harness.app.errors).toEqual([due])
  expect(harness.app.exerciseCache).toEqual({})
  expect(harness.app.tasks).toEqual(bootData.tasks)
  expect(harness.app.isActionPending('error:variant:e1')).toBe(false)

  await act(async () => { await harness.app.scheduleErrorVariant('e1') })
  expect(harness.app.errors).toEqual([good.error])
  expect(harness.app.exerciseCache[`set:${good.exerciseSet.id}`]).toEqual(good.exerciseSet)
  expect(harness.app.tasks).toContainEqual(good.task)
  expect(harness.app.isActionPending('error:variant:e1')).toBe(false)
})

test('rejects a scheduled variant whose set taskId does not match the returned task', async () => {
  // Catches the client caching a response whose set/task relationship cannot be navigated by exact ID.
  const due = validError({
    status: 'verification_due',
    redoHistory: [{ attemptedAt: '2026-08-06T00:00:00.000Z', answer: '2x', isCorrect: true, timeSpent: 20 }],
  })
  const scheduled = scheduledErrorVariant(due)
  const malformed = {
    ...scheduled,
    exerciseSet: { ...scheduled.exerciseSet, taskId: 'another-task' },
  }
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, errors: [due] }),
    scheduleErrorVariant: () => Promise.resolve(malformed),
  }))

  await act(async () => {
    await expect(harness.app.scheduleErrorVariant('e1'))
      .rejects.toThrow('The generated verification variant is incomplete. Please try again.')
  })
  expect(harness.app.tasks).toEqual(bootData.tasks)
  expect(harness.app.errors).toEqual([due])
  expect(harness.app.exerciseCache).toEqual({})
})

test('does not roll back an unrelated task write when scheduling a verification variant fails', async () => {
  // Catches an error-collection request restoring a stale task snapshot even though it made no optimistic task edit.
  const due = validError({
    status: 'verification_due',
    redoHistory: [{ attemptedAt: '2026-08-06T00:00:00.000Z', answer: '2x', isCorrect: true, timeSpent: 20 }],
  })
  let rejectSchedule
  const scheduleErrorVariant = () => new Promise((_, reject) => { rejectSchedule = reject })
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, errors: [due] }),
    scheduleErrorVariant,
    completeTask: (id) => Promise.resolve({ task: { id, type: 'teacher_assigned', status: 'completed' } }),
  }))
  const schedule = harness.app.scheduleErrorVariant('e1').catch((error) => error)
  const completion = harness.app.completeTask('t1')

  await act(async () => { rejectSchedule(new Error('variant offline')); await schedule })
  await act(async () => { await completion })

  expect(harness.app.tasks[0].status).toBe('completed')
  expect(harness.app.errors).toEqual([due])
})

test.each(taskFailureCases)(
  'preserves a successfully scheduled variant when a concurrently requested task %s fails afterward',
  async (_, apiMethod, startTaskAction) => {
    // Catches schedule committing outside the task queue before a later stale task snapshot rolls it back.
    const due = validError({
      status: 'verification_due',
      redoHistory: [{ attemptedAt: '2026-08-06T00:00:00.000Z', answer: '2x', isCorrect: true, timeSpent: 20 }],
    })
    const scheduled = scheduledErrorVariant(due)
    const events = []
    let resolveSchedule
    let rejectTask
    const taskFailure = () => new Promise((_, reject) => {
      events.push('task')
      rejectTask = reject
    })
    const api = createApi({
      bootstrap: () => Promise.resolve({ ...bootData, errors: [due] }),
      scheduleErrorVariant: () => new Promise((resolve) => {
        events.push('schedule')
        resolveSchedule = resolve
      }),
      [apiMethod]: taskFailure,
    })
    const harness = await renderApp(api)
    let scheduleOperation
    let taskSettlement

    act(() => {
      scheduleOperation = harness.app.scheduleErrorVariant('e1')
      taskSettlement = startTaskAction(harness.app).catch((error) => error)
    })
    expect(events).toEqual(['schedule'])

    await act(async () => {
      resolveSchedule(scheduled)
      await scheduleOperation
    })
    await waitFor(() => expect(events).toEqual(['schedule', 'task']))
    await act(async () => {
      rejectTask(new Error(`${apiMethod} failed`))
      await taskSettlement
    })

    expect(harness.app.tasks).toEqual(expect.arrayContaining([scheduled.task]))
    expect(harness.app.tasks.find((task) => task.id === 't1')).toMatchObject({ status: 'pending' })
    expect(harness.app.taskAdjustments).toEqual([])
    expect(harness.app.exerciseCache[`set:${scheduled.exerciseSet.id}`]).toEqual(scheduled.exerciseSet)
    expect(harness.app.errors).toEqual([scheduled.error])
  },
)

test.each(taskFailureCases)(
  'runs a successful scheduled variant after an earlier task %s fails and rolls back',
  async (_, apiMethod, startTaskAction) => {
    // Catches schedule racing a task rollback instead of starting from the post-rollback task collection.
    const due = validError({
      status: 'verification_due',
      redoHistory: [{ attemptedAt: '2026-08-06T00:00:00.000Z', answer: '2x', isCorrect: true, timeSpent: 20 }],
    })
    const scheduled = scheduledErrorVariant(due)
    const events = []
    let rejectTask
    let resolveSchedule
    const api = createApi({
      bootstrap: () => Promise.resolve({ ...bootData, errors: [due] }),
      [apiMethod]: () => new Promise((_, reject) => {
        events.push('task')
        rejectTask = reject
      }),
      scheduleErrorVariant: () => new Promise((resolve) => {
        events.push('schedule')
        resolveSchedule = resolve
      }),
    })
    const harness = await renderApp(api)
    let taskSettlement
    let scheduleOperation

    act(() => {
      taskSettlement = startTaskAction(harness.app).catch((error) => error)
      scheduleOperation = harness.app.scheduleErrorVariant('e1')
    })
    expect(events).toEqual(['task'])

    await act(async () => {
      rejectTask(new Error(`${apiMethod} failed`))
      await taskSettlement
    })
    await waitFor(() => expect(events).toEqual(['task', 'schedule']))
    await act(async () => {
      resolveSchedule(scheduled)
      await scheduleOperation
    })

    expect(harness.app.tasks).toEqual(expect.arrayContaining([scheduled.task]))
    expect(harness.app.tasks.find((task) => task.id === 't1')).toMatchObject({ status: 'pending' })
    expect(harness.app.taskAdjustments).toEqual([])
    expect(harness.app.exerciseCache[`set:${scheduled.exerciseSet.id}`]).toEqual(scheduled.exerciseSet)
    expect(harness.app.errors).toEqual([scheduled.error])
  },
)

test.each(errorFailureCases)(
  'preserves a scheduled verification link when a later concurrent %s fails and rolls back',
  async (_, apiMethod, startErrorAction) => {
    // Catches schedule claiming only the tasks queue while an errors rollback restores a pre-link snapshot.
    const due = validError({
      status: 'verification_due',
      redoHistory: [{ attemptedAt: '2026-08-06T00:00:00.000Z', answer: '2x', isCorrect: true, timeSpent: 20 }],
    })
    const scheduled = scheduledErrorVariant(due)
    const events = []
    let resolveSchedule
    let rejectErrorAction
    const harness = await renderApp(createApi({
      bootstrap: () => Promise.resolve({ ...bootData, errors: [due] }),
      scheduleErrorVariant: () => new Promise((resolve) => {
        events.push('schedule')
        resolveSchedule = resolve
      }),
      [apiMethod]: () => new Promise((_, reject) => {
        events.push('error-action')
        rejectErrorAction = reject
      }),
    }))
    let scheduleOperation
    let errorSettlement

    act(() => {
      scheduleOperation = harness.app.scheduleErrorVariant('e1')
      errorSettlement = startErrorAction(harness.app).catch((error) => error)
    })
    expect(events).toEqual(['schedule'])

    await act(async () => {
      resolveSchedule(scheduled)
      await scheduleOperation
    })
    await waitFor(() => expect(events).toEqual(['schedule', 'error-action']))
    await act(async () => {
      rejectErrorAction(new Error(`${apiMethod} failed`))
      await errorSettlement
    })

    expect(harness.app.errors.find((error) => error.id === 'e1'))
      .toMatchObject({ verificationVariantId: scheduled.exerciseSet.id })
    expect(harness.app.tasks).toContainEqual(scheduled.task)
    expect(harness.app.exerciseCache[`set:${scheduled.exerciseSet.id}`]).toEqual(scheduled.exerciseSet)
  },
)

test.each(errorFailureCases)(
  'runs a successful scheduled verification after an earlier concurrent %s fails and rolls back',
  async (_, apiMethod, startErrorAction) => {
    // Catches a multi-collection action starting before every claimed queue has settled.
    const due = validError({
      status: 'verification_due',
      redoHistory: [{ attemptedAt: '2026-08-06T00:00:00.000Z', answer: '2x', isCorrect: true, timeSpent: 20 }],
    })
    const scheduled = scheduledErrorVariant(due)
    const events = []
    let resolveSchedule
    let rejectErrorAction
    const harness = await renderApp(createApi({
      bootstrap: () => Promise.resolve({ ...bootData, errors: [due] }),
      scheduleErrorVariant: () => new Promise((resolve) => {
        events.push('schedule')
        resolveSchedule = resolve
      }),
      [apiMethod]: () => new Promise((_, reject) => {
        events.push('error-action')
        rejectErrorAction = reject
      }),
    }))
    let scheduleOperation
    let errorSettlement

    act(() => {
      errorSettlement = startErrorAction(harness.app).catch((error) => error)
      scheduleOperation = harness.app.scheduleErrorVariant('e1')
    })
    expect(events).toEqual(['error-action'])

    await act(async () => {
      rejectErrorAction(new Error(`${apiMethod} failed`))
      await errorSettlement
    })
    await waitFor(() => expect(events).toEqual(['error-action', 'schedule']))
    await act(async () => {
      resolveSchedule(scheduled)
      await scheduleOperation
    })

    expect(harness.app.errors.find((error) => error.id === 'e1'))
      .toMatchObject({ verificationVariantId: scheduled.exerciseSet.id })
    expect(harness.app.tasks).toContainEqual(scheduled.task)
    expect(harness.app.exerciseCache[`set:${scheduled.exerciseSet.id}`]).toEqual(scheduled.exerciseSet)
  },
)

test('verifies the linked variant optimistically and rejects mastery until complete evidence exists', async () => {
  // Catches mastery being reachable from a correct redo alone or the exact gate message being hidden.
  const due = validError({
    status: 'verification_due',
    redoHistory: [{ attemptedAt: '2026-08-06T00:00:00.000Z', answer: '2x', isCorrect: true, timeSpent: 20 }],
    verificationVariantId: 'variant-1',
  })
  const verifyErrorVariant = vi.fn((_, result) => Promise.resolve({
    error: {
      ...due,
      variantVerifiedAt: result.verifiedAt,
      variantVerification: result,
    },
  }))
  const markErrorMastered = vi.fn(() => Promise.resolve({ error: { ...due, status: 'mastered' } }))
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, errors: [due] }),
    verifyErrorVariant,
    markErrorMastered,
  }))

  await expect(harness.app.markErrorMastered('e1')).rejects.toThrow('Complete the independent variant before marking this mastered')
  expect(markErrorMastered).not.toHaveBeenCalled()

  await act(async () => {
    await harness.app.verifyErrorVariant('e1', { variantId: 'variant-1', isCorrect: true })
  })
  expect(verifyErrorVariant).toHaveBeenCalledWith('e1', {
    variantId: 'variant-1',
    isCorrect: true,
    verifiedAt: '2026-08-06T00:00:00.000Z',
  })
  expect(harness.app.errors[0]).toMatchObject({
    variantVerifiedAt: '2026-08-06T00:00:00.000Z',
    variantVerification: { variantId: 'variant-1', isCorrect: true },
  })
  expect(harness.app.isActionPending('error:variant:e1')).toBe(false)

  await act(async () => { await harness.app.markErrorMastered('e1') })
  expect(markErrorMastered).toHaveBeenCalledTimes(1)
  expect(harness.app.isActionPending('error:master:e1')).toBe(false)
})

test('rolls back a valid optimistic mastery transition when the API rejects it', async () => {
  // Catches the UI displaying mastered after the backend rechecks and rejects the gate.
  const verified = validError({
    status: 'verification_due',
    redoHistory: [{ attemptedAt: '2026-08-06T00:00:00.000Z', answer: '2x', isCorrect: true, timeSpent: 20 }],
    verificationVariantId: 'variant-1',
    variantVerifiedAt: '2026-08-06T00:01:00.000Z',
    variantVerification: { variantId: 'variant-1', isCorrect: true, verifiedAt: '2026-08-06T00:01:00.000Z' },
  })
  let rejectMastery
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, errors: [verified] }),
    markErrorMastered: () => new Promise((_, reject) => { rejectMastery = reject }),
  }))
  let operation

  act(() => { operation = harness.app.markErrorMastered('e1') })
  await waitFor(() => expect(harness.app.isActionPending('error:master:e1')).toBe(true))
  expect(harness.app.errors[0].status).toBe('mastered')
  await act(async () => {
    rejectMastery(new Error('mastery rejected'))
    await operation.catch(() => undefined)
  })
  expect(harness.app.errors).toEqual([verified])
  expect(harness.app.isActionPending('error:master:e1')).toBe(false)
})

test('bootstraps upload jobs alongside versioned notes', async () => {
  // Catches provider bootstrap omitting the new durable collections.
  const note = validNote()
  const job = validUploadJob({
    status: 'failed',
    progress: 1,
    failure: { code: 'UPLOAD_PROCESSING_FAILED', message: 'Unable to process the material upload' },
  })
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, notes: [note], uploadJobs: [job] }),
  }))

  expect(harness.app.notes).toEqual([note])
  expect(harness.app.uploadJobs).toEqual([job])
})

test('authors upload identity once, exposes upload:create, and rejects an unsafe returned job', async () => {
  // Catches the store retaining a File/raw byte payload or inventing a non-contract pending key.
  let resolveCreate
  const createUploadJob = vi.fn(() => new Promise((resolve) => { resolveCreate = resolve }))
  const harness = await renderApp(createApi({ createUploadJob }))
  let operation

  act(() => {
    operation = harness.app.startMaterialUpload({
      fileName: 'notes.jpg',
      mimeType: 'image/jpeg',
      size: 3,
      materialType: 'handwritten_draft',
    })
  })
  await waitFor(() => expect(harness.app.isActionPending('upload:create')).toBe(true))
  expect(createUploadJob).toHaveBeenCalledWith({
    fileName: 'notes.jpg',
    mimeType: 'image/jpeg',
    size: 3,
    materialType: 'handwritten_draft',
    id: 'generated-id',
    createdAt: '2026-08-06T00:00:00.000Z',
  }, {})
  expect(harness.app.uploadJobs).toEqual([])

  const queuedWithBytes = validUploadJob({ id: 'generated-id', size: 3, rawBytes: new Uint8Array([1, 2, 3]) })
  await act(async () => {
    resolveCreate({ job: queuedWithBytes })
    await expect(operation).rejects.toMatchObject({ code: 'INVALID_UPLOAD_RESPONSE' })
  })
  expect(harness.app.uploadJobs).toEqual([])
  expect(harness.app.isActionPending('upload:create')).toBe(false)
})

test('reserves a stable upload id and can reconcile a durable cancellation missing from local state', async () => {
  const createId = vi.fn(() => 'reserved-upload-id')
  const cancelled = validUploadJob({ id: 'reserved-upload-id', status: 'cancelled' })
  const cancelUploadJob = vi.fn(() => Promise.resolve({ job: cancelled }))
  const harness = await renderApp(createApi({ cancelUploadJob }), { createId })

  expect(harness.app.reserveMaterialUploadId()).toBe('reserved-upload-id')
  expect(createId).toHaveBeenCalledTimes(1)
  await act(async () => {
    await harness.app.cancelMaterialUpload('reserved-upload-id', { allowMissing: true })
  })

  expect(cancelUploadJob).toHaveBeenCalledWith('reserved-upload-id', {})
  expect(harness.app.uploadJobs).toEqual([cancelled])
})

test('treats exact HTTP 404 NOT_FOUND as successful allow-missing upload cancellation', async () => {
  const notFound = new ApiError('Upload not found', { status: 404, code: 'NOT_FOUND' })
  const cancelUploadJob = vi.fn(() => Promise.reject(notFound))
  const harness = await renderApp(createApi({ cancelUploadJob }))

  await act(async () => {
    await expect(harness.app.cancelMaterialUpload('missing-upload', { allowMissing: true }))
      .resolves.toBeUndefined()
  })

  expect(cancelUploadJob).toHaveBeenCalledWith('missing-upload', {})
  expect(harness.app.uploadJobs).toEqual([])
  expect(harness.app.toast).toBeNull()
})

test.each([
  ['processing', validUploadJob({ status: 'processing', progress: 35 })],
  ['needs confirmation', validUploadJob({
    status: 'needs_confirmation',
    progress: 100,
    result: validClassificationResult(),
  })],
])('removes a stale local %s upload after canonical allow-missing 404', async (_, localJob) => {
  const cancelUploadJob = vi.fn(() => Promise.reject(
    new ApiError('Upload not found', { status: 404, code: 'NOT_FOUND' }),
  ))
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, uploadJobs: [localJob] }),
    cancelUploadJob,
  }))

  await act(async () => {
    await expect(harness.app.cancelMaterialUpload(localJob.id, { allowMissing: true }))
      .resolves.toBeUndefined()
  })

  expect(harness.app.uploadJobs.some(({ id }) => id === localJob.id)).toBe(false)
  expect(harness.app.isActionPending(`upload:cancel:${localJob.id}`)).toBe(false)
  expect(harness.app.toast).toBeNull()
})

test('rejects a non-HTTP NOT_FOUND code and preserves the local upload for recovery', async () => {
  const localJob = validUploadJob({ status: 'processing', progress: 35 })
  const nonHttpNotFound = new ApiError('Upload not found', { status: 0, code: 'NOT_FOUND' })
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, uploadJobs: [localJob] }),
    cancelUploadJob: () => Promise.reject(nonHttpNotFound),
  }))

  await act(async () => {
    await expect(harness.app.cancelMaterialUpload(localJob.id, { allowMissing: true }))
      .rejects.toBe(nonHttpNotFound)
  })

  expect(harness.app.uploadJobs).toEqual([localJob])
  expect(harness.app.toast).toMatchObject({ message: 'Upload not found', type: 'error' })
})

test('filters recursively unsafe upload jobs during bootstrap', async () => {
  // Catches shallow projection retaining invalid nested results, exotic objects, or non-JSON values.
  const safe = validUploadJob({ id: 'safe-job' })
  const nestedRaw = validUploadJob({ id: 'nested-raw', result: { rawBytes: 'AA==' } })
  const typed = validUploadJob({ id: 'typed', failure: new Uint8Array([1]), status: 'failed' })
  const custom = Object.assign(Object.create({ inherited: true }), validUploadJob({ id: 'custom' }))
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({
      ...bootData,
      uploadJobs: [nestedRaw, typed, custom, safe],
    }),
  }))

  expect(harness.app.uploadJobs).toEqual([safe])
})

test.each([
  ['create returning a non-queued job', [], 'create', validUploadJob({ id: 'generated-id', status: 'cancelled' })],
  ['process without an existing job', [], 'process', validUploadJob({ status: 'needs_confirmation', progress: 100, result: validClassificationResult() })],
  ['process returning the wrong status', [validUploadJob()], 'process', validUploadJob()],
  ['confirm from a queued state', [validUploadJob()], 'confirm', validUploadJob({ status: 'completed', progress: 100, result: validClassificationResult() })],
  ['cancel from a completed state', [validUploadJob({ status: 'completed', progress: 100, result: validClassificationResult() })], 'cancel', validUploadJob({ status: 'cancelled', progress: 100 })],
])('atomically rejects an impossible upload success: %s', async (_, initialJobs, action, responseJob) => {
  // Catches a valid-shaped response inserting a missing entity or performing an illegal state transition.
  const note = validNote({ id: 'note-job-1', sourceJobId: 'job-1' })
  const api = createApi({
    bootstrap: () => Promise.resolve({ ...bootData, notes: [], uploadJobs: initialJobs }),
    createUploadJob: () => Promise.resolve({ job: responseJob }),
    processUploadJob: () => Promise.resolve({ job: responseJob }),
    confirmUploadJob: () => Promise.resolve({ job: responseJob, note }),
    cancelUploadJob: () => Promise.resolve({ job: responseJob }),
  })
  const harness = await renderApp(api)
  const invoke = {
    create: () => harness.app.startMaterialUpload({
      fileName: 'notes.jpg', mimeType: 'image/jpeg', size: 1000, materialType: 'handwritten_draft',
    }),
    process: () => harness.app.processMaterialUpload('job-1'),
    confirm: () => harness.app.confirmMaterialUpload('job-1', {}),
    cancel: () => harness.app.cancelMaterialUpload('job-1'),
  }[action]

  await act(async () => {
    await expect(invoke()).rejects.toMatchObject({ code: 'INVALID_UPLOAD_RESPONSE' })
  })
  expect(harness.app.uploadJobs).toEqual(initialJobs)
  expect(harness.app.notes).toEqual([])
})

test('rejects a confirm response that would replace an existing deterministic note id', async () => {
  // Catches a forged confirmation overwriting an existing note instead of preserving atomic create semantics.
  const classified = validUploadJob({
    status: 'needs_confirmation', progress: 100, result: validClassificationResult(),
  })
  const completed = { ...classified, status: 'completed' }
  const existing = validNote({ id: 'note-job-1', title: 'Existing protected note', sourceJobId: 'job-1' })
  const replacement = validNote({ id: 'note-job-1', title: 'Forged replacement', sourceJobId: 'job-1' })
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, notes: [existing], uploadJobs: [classified] }),
    confirmUploadJob: () => Promise.resolve({ job: completed, note: replacement }),
  }))

  await act(async () => {
    await expect(harness.app.confirmMaterialUpload('job-1', {}))
      .rejects.toMatchObject({ code: 'INVALID_UPLOAD_RESPONSE' })
  })
  expect(harness.app.uploadJobs).toEqual([classified])
  expect(harness.app.notes).toEqual([existing])
})

test.each([
  ['unknown field', (note) => ({ ...note, unknown: true })],
  ['raw bytes', (note) => ({ ...note, rawBytes: 'AA==' })],
  ['nested base64', (note) => ({ ...note, content: [{ t: 'image', v: 'x', reference: 'object://x', alt: 'x', base64: 'AA==' }] })],
  ['Blob', (note) => ({ ...note, content: [new Blob(['unsafe'])] })],
  ['typed array', (note) => ({ ...note, linkedErrors: new Uint8Array([1]) })],
  ['custom prototype', (note) => Object.assign(Object.create({ inherited: true }), note)],
  ['undefined', (note) => ({ ...note, subject: undefined })],
  ['cycle', (note) => { const cyclic = { ...note }; cyclic.self = cyclic; return cyclic }],
  ['wrong source job', (note) => ({ ...note, sourceJobId: 'job-forged' })],
])('rejects a forged confirm note containing %s without committing either entity', async (_, forge) => {
  // Catches job validation succeeding before an unsafe note is inserted in a separate state write.
  const classified = validUploadJob({
    status: 'needs_confirmation', progress: 100, result: validClassificationResult(),
  })
  const completed = { ...classified, status: 'completed' }
  const safeNote = validNote({ id: 'note-job-1', sourceJobId: 'job-1' })
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, notes: [], uploadJobs: [classified] }),
    confirmUploadJob: () => Promise.resolve({ job: completed, note: forge(safeNote) }),
  }))

  await act(async () => {
    await expect(harness.app.confirmMaterialUpload('job-1', {}))
      .rejects.toMatchObject({ code: 'INVALID_NOTE' })
  })
  expect(harness.app.uploadJobs).toEqual([classified])
  expect(harness.app.notes).toEqual([])
})

test('processes and atomically confirms an upload under the exact pending keys', async () => {
  // Catches confirmation committing only the job or only the note, and pending-key drift.
  let resolveProcess
  let resolveConfirm
  const processUploadJob = vi.fn(() => new Promise((resolve) => { resolveProcess = resolve }))
  const confirmUploadJob = vi.fn(() => new Promise((resolve) => { resolveConfirm = resolve }))
  const queued = validUploadJob()
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, uploadJobs: [queued] }),
    processUploadJob,
    confirmUploadJob,
  }))
  let processing

  act(() => { processing = harness.app.processMaterialUpload('job-1') })
  await waitFor(() => expect(harness.app.isActionPending('upload:process:job-1')).toBe(true))
  const classified = validUploadJob({
    status: 'needs_confirmation',
    progress: 100,
    result: validClassificationResult(),
  })
  await act(async () => { resolveProcess({ job: classified }); await processing })
  expect(harness.app.uploadJobs).toEqual([classified])
  expect(harness.app.isActionPending('upload:process:job-1')).toBe(false)

  let confirming
  const patch = { subject: 'A-Level Math' }
  act(() => { confirming = harness.app.confirmMaterialUpload('job-1', patch) })
  await waitFor(() => expect(harness.app.isActionPending('upload:confirm:job-1')).toBe(true))
  const completed = { ...classified, status: 'completed' }
  const note = validNote({ id: 'note-job-1', sourceJobId: 'job-1' })
  await act(async () => { resolveConfirm({ job: completed, note }); await confirming })

  expect(confirmUploadJob).toHaveBeenCalledWith('job-1', patch, {})
  expect(harness.app.uploadJobs).toEqual([completed])
  expect(harness.app.notes).toEqual([note])
  expect(harness.app.isActionPending('upload:confirm:job-1')).toBe(false)
})

test('keeps a cancellation terminal when a stale process response resolves later', async () => {
  // Catches late asynchronous processing resurrecting a job that the student cancelled.
  let resolveProcess
  const processUploadJob = () => new Promise((resolve) => { resolveProcess = resolve })
  const cancelled = validUploadJob({ status: 'cancelled' })
  const cancelUploadJob = vi.fn(() => Promise.resolve({ job: cancelled }))
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, uploadJobs: [validUploadJob()] }),
    processUploadJob,
    cancelUploadJob,
  }))
  let processing

  act(() => { processing = harness.app.processMaterialUpload('job-1') })
  await waitFor(() => expect(harness.app.isActionPending('upload:process:job-1')).toBe(true))
  await act(async () => { await harness.app.cancelMaterialUpload('job-1') })
  expect(harness.app.uploadJobs).toEqual([cancelled])
  expect(harness.app.isActionPending('upload:cancel:job-1')).toBe(false)

  await act(async () => {
    resolveProcess({ job: validUploadJob({ status: 'needs_confirmation', progress: 100 }) })
    await expect(processing).rejects.toMatchObject({ code: 'INVALID_UPLOAD_RESPONSE' })
  })
  expect(harness.app.uploadJobs).toEqual([cancelled])
})

test('keeps a cancellation terminal when an older process request fails later', async () => {
  // Catches a pessimistic upload action rolling an old snapshot over a successful cancellation.
  let rejectProcess
  const processUploadJob = () => new Promise((_, reject) => { rejectProcess = reject })
  const cancelled = validUploadJob({ status: 'cancelled' })
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, uploadJobs: [validUploadJob()] }),
    processUploadJob,
    cancelUploadJob: () => Promise.resolve({ job: cancelled }),
  }))
  const processSettlement = harness.app.processMaterialUpload('job-1').catch((error) => error)

  await waitFor(() => expect(harness.app.isActionPending('upload:process:job-1')).toBe(true))
  await act(async () => { await harness.app.cancelMaterialUpload('job-1') })
  expect(harness.app.uploadJobs).toEqual([cancelled])

  await act(async () => { rejectProcess(new Error('processing failed')); await processSettlement })
  expect(harness.app.uploadJobs).toEqual([cancelled])
})

test('shows a persisted processing failure immediately, clears pending, and retries successfully', async () => {
  // Catches process errors only producing a toast while the durable failed job remains invisible to the UI.
  const failed = validUploadJob({
    status: 'failed',
    progress: 1,
    failure: {
      code: 'INVALID_MATERIAL_JOB',
      message: 'Material job is missing valid upload metadata',
    },
  })
  const recovered = validUploadJob({
    status: 'needs_confirmation',
    progress: 100,
    result: validClassificationResult(),
  })
  const processingError = Object.assign(
    new Error('Material job is missing valid upload metadata'),
    { code: 'INVALID_MATERIAL_JOB', job: failed },
  )
  const processUploadJob = vi.fn()
    .mockRejectedValueOnce(processingError)
    .mockResolvedValueOnce({ job: recovered })
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, uploadJobs: [validUploadJob()] }),
    processUploadJob,
  }))

  await act(async () => {
    await expect(harness.app.processMaterialUpload('job-1')).rejects.toBe(processingError)
  })
  expect(harness.app.uploadJobs).toEqual([failed])
  expect(harness.app.isActionPending('upload:process:job-1')).toBe(false)
  expect(harness.app.toast).toMatchObject({
    type: 'error',
    message: 'Material job is missing valid upload metadata',
  })

  await act(async () => {
    await expect(harness.app.processMaterialUpload('job-1')).resolves.toEqual({ job: recovered })
  })
  expect(harness.app.uploadJobs).toEqual([recovered])
  expect(harness.app.uploadJobs[0]).not.toHaveProperty('failure')
  expect(harness.app.isActionPending('upload:process:job-1')).toBe(false)
})

test('projects a real fetch processing error envelope into the existing Store job', async () => {
  // Catches the real HTTP client losing error.data.job or the adapter failing to sanitize and attach it.
  const failed = validUploadJob({
    status: 'failed',
    progress: 1,
    failure: { code: 'PROCESSING_FAILED', message: 'Processing failed' },
  })
  const fetchMock = vi.fn(async (url) => {
    if (String(url).endsWith('/api/student/bootstrap')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ code: 0, data: { ...bootData, uploadJobs: [validUploadJob()] } }),
      }
    }
    return {
      ok: false,
      status: 422,
      json: async () => ({
        code: 'PROCESSING_FAILED',
        message: 'Processing failed',
        data: { job: failed },
      }),
    }
  })
  vi.stubEnv('VITE_API_BASE_URL', 'https://api.example.test')
  vi.stubGlobal('fetch', fetchMock)
  vi.resetModules()

  try {
    const realApi = await import('../api/index')
    const harness = await renderApp(realApi)

    await act(async () => {
      await harness.app.processMaterialUpload('job-1').catch(() => undefined)
    })

    expect(harness.app.uploadJobs).toEqual([failed])
    expect(harness.app.isActionPending('upload:process:job-1')).toBe(false)
    expect(harness.app.toast).toMatchObject({ type: 'error', message: 'Processing failed' })
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.example.test/api/material-uploads/job-1/process',
      expect.objectContaining({ method: 'POST' }),
    )
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.resetModules()
  }
})

test.each([
  ['a fake id', { ...validUploadJob({ id: 'fake-job', status: 'failed', progress: 1 }), failure: { code: 'FAILED', message: 'Nope' } }],
  ['nested raw bytes', { ...validUploadJob({ status: 'failed', progress: 1 }), failure: { code: 'FAILED', message: 'Nope' }, result: { rawBytes: 'AA==' } }],
  ['an invalid failure prototype', { ...validUploadJob({ status: 'failed', progress: 1 }), failure: Object.assign(Object.create({ stack: 'unsafe' }), { code: 'FAILED', message: 'Nope' }) }],
])('ignores process error jobs containing %s and never inserts a forged job', async (_, unsafeJob) => {
  // Catches process onError trusting an id/status-only object from an error envelope.
  const processingError = Object.assign(new Error('Processing failed'), { job: unsafeJob })
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, uploadJobs: [validUploadJob()] }),
    processUploadJob: () => Promise.reject(processingError),
  }))

  await act(async () => {
    await harness.app.processMaterialUpload('job-1').catch(() => undefined)
  })

  expect(harness.app.uploadJobs).toEqual([validUploadJob()])
  expect(harness.app.uploadJobs.some(({ id }) => id === 'fake-job')).toBe(false)
  expect(harness.app.isActionPending('upload:process:job-1')).toBe(false)
})

test('clears failed-only diagnostics when Store commits cancellation', async () => {
  // Catches a stale or malformed cancellation response leaving failure on a non-failed Store job.
  const failure = {
    code: 'UPLOAD_PROCESSING_FAILED',
    message: 'Unable to process the material upload',
  }
  const failed = validUploadJob({ status: 'failed', progress: 1, failure })
  const cancelled = validUploadJob({ status: 'cancelled', progress: 1 })
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, notes: [], uploadJobs: [failed] }),
    cancelUploadJob: () => Promise.resolve({ job: cancelled }),
  }))

  await act(async () => {
    await harness.app.cancelMaterialUpload('job-1')
  })

  expect(harness.app.uploadJobs).toEqual([cancelled])
  expect(harness.app.uploadJobs[0]).not.toHaveProperty('failure')
  expect(harness.app.notes).toEqual([])
  expect(harness.app.isActionPending('upload:cancel:job-1')).toBe(false)
})

test('commits needs-confirmation cancellation without retaining classification result state', async () => {
  // Catches the Store rejecting or losing a legal needs_confirmation -> cancelled transition.
  const classified = validUploadJob({
    status: 'needs_confirmation',
    progress: 100,
    result: validClassificationResult(),
  })
  const cancelled = validUploadJob({ status: 'cancelled', progress: 100 })
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, notes: [], uploadJobs: [classified] }),
    cancelUploadJob: () => Promise.resolve({ job: cancelled }),
  }))

  await act(async () => {
    await harness.app.cancelMaterialUpload('job-1')
  })

  expect(harness.app.uploadJobs).toEqual([cancelled])
  expect(harness.app.uploadJobs[0]).not.toHaveProperty('result')
  expect(harness.app.uploadJobs[0]).not.toHaveProperty('failure')
})

test('rolls back note edits with an error toast and commits organize and undo canonically', async () => {
  // Catches optimistic version history surviving a failure or canonical source/version data being ignored.
  const original = validNote()
  let rejectUpdate
  const updateNote = vi.fn(() => new Promise((_, reject) => { rejectUpdate = reject }))
  const organized = applyNoteOrganization(original, ['s-tag'], '2026-08-06T00:00:00.000Z')
  const undone = undoLastNoteVersion(organized, '2026-08-06T00:00:00.000Z')
  const organizeNote = vi.fn(() => Promise.resolve({ note: organized }))
  const undoNote = vi.fn(() => Promise.resolve({ note: undone }))
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, notes: [original] }),
    updateNote,
    organizeNote,
    undoNote,
  }))
  let update

  act(() => { update = harness.app.updateNote('n1', { title: 'Optimistic title' }) })
  await waitFor(() => expect(harness.app.isActionPending('note:update:n1')).toBe(true))
  expect(harness.app.notes[0]).toMatchObject({ title: 'Optimistic title', version: 2 })
  await act(async () => { rejectUpdate(new Error('note offline')); await update.catch(() => undefined) })
  expect(harness.app.notes).toEqual([original])
  expect(harness.app.toast).toMatchObject({ message: 'note offline', type: 'error' })

  await act(async () => { await harness.app.organizeNote('n1', ['s-tag']) })
  expect(organizeNote).toHaveBeenCalledWith('n1', ['s-tag'], { changedAt: '2026-08-06T00:00:00.000Z' })
  expect(harness.app.notes).toEqual([organized])
  expect(harness.app.isActionPending('note:organize:n1')).toBe(false)

  await act(async () => { await harness.app.undoNote('n1') })
  expect(undoNote).toHaveBeenCalledWith('n1', { changedAt: '2026-08-06T00:00:00.000Z' })
  expect(harness.app.notes).toEqual([undone])
  expect(harness.app.isActionPending('note:undo:n1')).toBe(false)
})

test.each([
  ['update with an unsafe note', 'update', () => validNote(), (current) => ({
    ...applyNotePatch(current, { title: 'Server edit' }, {
      changedAt: '2026-08-06T00:00:00.000Z', reason: 'edit',
    }),
    rawBytes: 'AA==',
  })],
  ['organize with a wrong id', 'organize', () => validNote(), (current) => ({
    ...applyNoteOrganization(current, ['s-tag'], '2026-08-06T00:00:00.000Z'),
    id: 'wrong-id',
  })],
  ['undo with a skipped version', 'undo', () => applyNotePatch(validNote(), { title: 'Version 2' }, {
    changedAt: '2026-08-05T00:00:00.000Z', reason: 'edit',
  }), () => {
    const version2 = applyNotePatch(validNote(), { title: 'Server version 2' }, {
      changedAt: '2026-08-05T00:00:00.000Z', reason: 'edit',
    })
    const version3 = applyNotePatch(version2, { title: 'Server version 3' }, {
      changedAt: '2026-08-05T00:01:00.000Z', reason: 'edit',
    })
    return applyNotePatch(version3, { title: 'Server version 4' }, {
      changedAt: '2026-08-05T00:02:00.000Z', reason: 'edit',
    })
  }],
])('atomically rejects a forged note mutation result: %s', async (_, action, makeInitial, makeResponse) => {
  // Catches Store commits trusting test stubs or a bypassed API boundary.
  const initial = makeInitial()
  const response = makeResponse(initial)
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, notes: [initial] }),
    updateNote: () => Promise.resolve({ note: response }),
    organizeNote: () => Promise.resolve({ note: response }),
    undoNote: () => Promise.resolve({ note: response }),
  }))
  const invoke = {
    update: () => harness.app.updateNote('n1', { title: 'Optimistic edit' }),
    organize: () => harness.app.organizeNote('n1', ['s-tag']),
    undo: () => harness.app.undoNote('n1'),
  }[action]

  await act(async () => {
    await expect(invoke()).rejects.toBeDefined()
  })
  expect(harness.app.notes).toEqual([initial])
})

const storeMutationMetadata = {
  changedAt: '2026-08-06T00:00:00.000Z',
  reason: 'edit',
}

const noteWithVersion = (overrides = {}) => applyNotePatch(validNote(overrides), {
  title: 'Version 2',
}, {
  changedAt: '2026-08-05T00:00:00.000Z',
  reason: 'edit',
})

test.each([
  ['update adds immutable subject', 'update', () => validNote(), (current) => ({
    ...applyNotePatch(current, { title: 'Optimistic edit' }, storeMutationMetadata),
    subject: 'A-Level Math',
  })],
  ['organize removes immutable materialType', 'organize', () => validNote({
    materialType: 'class_note',
  }), (current) => {
    const forged = applyNoteOrganization(current, ['s-tag'], storeMutationMetadata.changedAt)
    delete forged.materialType
    return forged
  }],
  ['undo changes immutable aiSuggestions', 'undo', () => noteWithVersion(), (current) => ({
    ...undoLastNoteVersion(current, storeMutationMetadata.changedAt),
    aiSuggestions: [],
  })],
  ['update changes source', 'update', () => validNote(), (current) => ({
    ...applyNotePatch(current, { title: 'Optimistic edit' }, storeMutationMetadata),
    source: 'photo',
  })],
  ['organize keeps the pre-organization source', 'organize', () => validNote(), (current) => ({
    ...applyNoteOrganization(current, ['s-tag'], storeMutationMetadata.changedAt),
    source: current.source,
  })],
  ['undo does not restore the snapshot source', 'undo', () => applyNoteOrganization(
    validNote(),
    ['s-tag'],
    '2026-08-05T00:00:00.000Z',
  ), (current) => ({
    ...undoLastNoteVersion(current, storeMutationMetadata.changedAt),
    source: current.source,
  })],
  ['undo replaces a legacy null snapshot source', 'undo', () => {
    const current = noteWithVersion({ source: 'typed' })
    current.versions[current.versions.length - 1].source = null
    return current
  }, (current) => ({
    ...undoLastNoteVersion(current, storeMutationMetadata.changedAt),
    source: 'photo',
  })],
])('atomically rejects an action-inconsistent note response: %s', async (_, action, makeInitial, makeResponse) => {
  // Catches schema-valid responses mutating immutable top-level fields or using the wrong action source.
  const initial = makeInitial()
  const response = makeResponse(initial)
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, notes: [initial] }),
    updateNote: () => Promise.resolve({ note: response }),
    organizeNote: () => Promise.resolve({ note: response }),
    undoNote: () => Promise.resolve({ note: response }),
  }))
  const invoke = {
    update: () => harness.app.updateNote('n1', { title: 'Optimistic edit' }),
    organize: () => harness.app.organizeNote('n1', ['s-tag']),
    undo: () => harness.app.undoNote('n1'),
  }[action]

  await act(async () => {
    await expect(invoke()).rejects.toMatchObject({ code: 'INVALID_NOTE_RESPONSE' })
  })
  expect(harness.app.notes).toEqual([initial])
})

test.each([
  ['update', () => validNote(), (current) => applyNotePatch(current, {
    title: 'Optimistic edit',
  }, {
    changedAt: '2099-01-01T00:00:00.000Z',
    reason: 'edit',
  })],
  ['organize', () => validNote(), (current) => applyNoteOrganization(
    current,
    ['s-tag'],
    '2099-01-01T00:00:00.000Z',
  )],
  ['undo', () => noteWithVersion(), (current) => undoLastNoteVersion(
    current,
    '2099-01-01T00:00:00.000Z',
  )],
])('atomically rejects an internally consistent forged %s mutation timestamp', async (action, makeInitial, makeResponse) => {
  // Catches a response synchronizing updatedAt and snapshot.changedAt to a timestamp the Store never sent.
  const initial = makeInitial()
  const response = makeResponse(initial)
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, notes: [initial] }),
    updateNote: () => Promise.resolve({ note: response }),
    organizeNote: () => Promise.resolve({ note: response }),
    undoNote: () => Promise.resolve({ note: response }),
  }))
  const invoke = {
    update: () => harness.app.updateNote('n1', { title: 'Optimistic edit' }),
    organize: () => harness.app.organizeNote('n1', ['s-tag']),
    undo: () => harness.app.undoNote('n1'),
  }[action]

  await act(async () => {
    await expect(invoke()).rejects.toMatchObject({ code: 'INVALID_NOTE_RESPONSE' })
  })
  expect(harness.app.notes).toEqual([initial])
})

test('rejects a successful note mutation when the current note does not exist', async () => {
  // Catches a late/stubbed response inserting a note that was absent when the action committed.
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, notes: [] }),
    updateNote: () => Promise.resolve({ note: validNote() }),
  }))

  await act(async () => {
    await expect(harness.app.updateNote('n1', { title: 'Ghost edit' })).rejects.toBeDefined()
  })
  expect(harness.app.notes).toEqual([])
})

test('routes the existing one-click organize update consumer through the versioned organize endpoint', async () => {
  // Catches the legacy Notes page mutating immutable source through PATCH or breaking before Task 5 rewires the UI.
  const original = validNote()
  const organized = applyNoteOrganization(original, ['s-tag'], '2026-08-06T00:00:00.000Z')
  const updateNote = vi.fn()
  const organizeNote = vi.fn(() => Promise.resolve({ note: organized }))
  const harness = await renderApp(createApi({
    bootstrap: () => Promise.resolve({ ...bootData, notes: [original] }),
    updateNote,
    organizeNote,
  }))

  await act(async () => {
    await harness.app.updateNote('n1', {
      tags: ['calculus', 'organized'],
      source: 'ai_organized',
    })
  })

  expect(updateNote).not.toHaveBeenCalled()
  expect(organizeNote).toHaveBeenCalledWith('n1', ['s-tag'], {
    changedAt: '2026-08-06T00:00:00.000Z',
  })
  expect(harness.app.notes).toEqual([organized])
})

test('does not consume an upload response after its AbortSignal is cancelled', async () => {
  // Catches an unmounted modal's request mutating shared store state after cancellation.
  let resolveCreate
  let jobReads = 0
  const createUploadJob = () => new Promise((resolve) => { resolveCreate = resolve })
  const harness = await renderApp(createApi({ createUploadJob }))
  const controller = new AbortController()
  const operation = harness.app.startMaterialUpload({
    id: 'job-aborted',
    createdAt: '2026-08-06T00:00:00.000Z',
    fileName: 'notes.jpg',
    mimeType: 'image/jpeg',
    size: 100,
    materialType: 'handwritten_draft',
  }, { signal: controller.signal })

  controller.abort()
  await act(async () => {
    resolveCreate({ get job() { jobReads += 1; return validUploadJob({ id: 'job-aborted' }) } })
    await operation
  })

  expect(jobReads).toBe(0)
  expect(harness.app.uploadJobs).toEqual([])
  expect(harness.app.isActionPending('upload:create')).toBe(false)
})
