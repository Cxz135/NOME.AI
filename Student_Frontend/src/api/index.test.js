import { afterEach, expect, test, vi } from 'vitest'
import {
  addErrors,
  bootstrap,
  cancelUploadJob,
  completeTask,
  createNote,
  createTask,
  createUploadJob,
  confirmUploadJob,
  generateVariant,
  getBankExerciseSet,
  getExerciseSet,
  getCurrentLearnerState,
  getSessionSummary,
  listNotes,
  markErrorMastered,
  organizeNote,
  processUploadJob,
  reportTaskAdjustment,
  reportLearnerState,
  resetMockState,
  scheduleErrorVariant,
  submitRedo,
  submitSession,
  upsertErrors,
  updateNote,
  updateSettings,
  undoNote,
  verifyErrorVariant,
} from './index'
import { isCompleteVariantResult } from '../features/exercise/exerciseContracts'
import { MATERIAL_TYPES, MAX_FILE_BYTES } from '../features/materials/materialRules'
import { normalizeNoteSuggestions } from '../features/materials/noteVersions'
import { MATERIAL_FIXTURES } from '../data/materialFixtures'

const makeTask = (overrides = {}) => ({
  id: 't-new', title: 'New task', type: 'ai_recommended', subject: 'A-Level Math',
  estimatedMinutes: 15, dueAt: null, assignedBy: null, priority: 'P2',
  isOverdue: false, status: 'pending', ...overrides,
})

test('persists the voluntary learner check-in as the current expiring state in mock mode', async () => {
  await resetMockState()
  await expect(getCurrentLearnerState()).resolves.toBeNull()
  const input = {
    reportId: 'checkin-1',
    studyLoad: 'heavy',
    availableMinutes: 30,
    confidence: 'low',
    wantsHelp: true,
  }

  const saved = await reportLearnerState(input)

  expect(saved).toMatchObject(input)
  expect(Date.parse(saved.expiresAt)).toBeGreaterThan(Date.parse(saved.reportedAt))
  await expect(getCurrentLearnerState()).resolves.toEqual(saved)
})

test('routes learner check-in writes and reads through Student Backend in real mode', async () => {
  const saved = {
    reportId: 'checkin-real',
    studyLoad: 'normal',
    availableMinutes: 60,
    confidence: 'medium',
    wantsHelp: false,
    reportedAt: '2026-09-01T10:00:00.000Z',
    expiresAt: '2026-09-08T10:00:00.000Z',
  }
  const post = vi.fn().mockResolvedValue(saved)
  const get = vi.fn().mockResolvedValue(saved)
  vi.resetModules()
  vi.doMock('./client', () => ({
    ApiError: class ApiError extends Error {},
    http: { get, post },
    isMockMode: false,
  }))

  try {
    const realApi = await import('./index')
    const input = {
      reportId: saved.reportId,
      studyLoad: saved.studyLoad,
      availableMinutes: saved.availableMinutes,
      confidence: saved.confidence,
      wantsHelp: saved.wantsHelp,
    }

    await expect(realApi.reportLearnerState(input)).resolves.toEqual(saved)
    await expect(realApi.getCurrentLearnerState()).resolves.toEqual(saved)
    expect(post).toHaveBeenCalledWith('/api/learner-state-reports', input)
    expect(get).toHaveBeenCalledWith('/api/learner-state-reports/current')
  } finally {
    vi.doUnmock('./client')
    vi.resetModules()
  }
})

const makeAdjustmentRequest = (overrides = {}) => ({
  id: 'adj-1', taskId: 't1', reason: 'difficulty', details: '', availableMinutes: 20,
  proposedDueAt: '2026-08-08T10:00:00Z', createdAt: '2026-08-06T10:00:00Z', status: 'submitted',
  ...overrides,
})

const makeNote = (overrides = {}) => ({
  id: 'n-new', title: 'New note', folderId: 'f-math', folderPath: 'A-Level Math',
  tags: [], linkedTopics: [], linkedErrors: [], source: 'typed',
  createdAt: '2026-08-06', updatedAt: '2026-08-06',
  content: [{ t: 'p', v: 'New content' }], aiSuggestions: [], ...overrides,
})

const makeUploadMetadata = (overrides = {}) => ({
  id: 'job-1',
  fileName: 'notes.jpg',
  mimeType: 'image/jpeg',
  size: 1000,
  materialType: 'handwritten_draft',
  createdAt: '2026-08-07T08:00:00.000Z',
  ...overrides,
})

const makeUploadJob = (overrides = {}) => ({
  ...makeUploadMetadata(),
  updatedAt: '2026-08-07T08:00:00.000Z',
  progress: 0,
  status: 'queued',
  ...overrides,
})

const makeClassifiedUploadJob = (overrides = {}) => makeUploadJob({
  status: 'needs_confirmation',
  progress: 100,
  result: structuredClone(MATERIAL_FIXTURES.alevel_handwritten_calculus_note),
  ...overrides,
})

const makeConfirmedNote = (jobId = 'job-1', overrides = {}) => ({
  ...makeNote({
    id: `note-${jobId}`,
    materialType: 'handwritten_draft',
    examBoard: 'Cambridge International',
    subject: 'A-Level Math',
    chapter: 'Calculus',
    questionBlocks: structuredClone(MATERIAL_FIXTURES.alevel_handwritten_calculus_note.questionBlocks),
    answerBlocks: structuredClone(MATERIAL_FIXTURES.alevel_handwritten_calculus_note.answerBlocks),
    content: structuredClone(MATERIAL_FIXTURES.alevel_handwritten_calculus_note.content),
    linkedTopics: structuredClone(MATERIAL_FIXTURES.alevel_handwritten_calculus_note.linkedTopics),
    sourceJobId: jobId,
    source: 'handwritten',
    versions: [],
    version: 1,
  }),
  ...overrides,
})

const makeError = (overrides = {}) => {
  const id = overrides.id ?? 'e-new'
  const questionId = overrides.questionId ?? 'q-new'
  const occurrenceKey = `card:${id}:question:${questionId}`
  return {
    id, questionId, subject: 'A-Level Math', errorType: 'calculation',
    questionSummary: 'Differentiate f(x)', questionContent: '<p>Differentiate f(x)</p>',
    errorDescription: 'Sign error', relatedTopic: 'Differentiation', topicId: 'calculus-deriv',
    firstOccurredAt: '2026-08-06', lastOccurredAt: '2026-08-06',
    occurrences: ['2026-08-06'],
    occurrenceKeys: [occurrenceKey],
    occurrenceRecords: [{ key: occurrenceKey, occurredAt: '2026-08-06' }],
    hasIncompleteOccurrenceHistory: false,
    repeatCount: 1,
    status: 'pending_review', studentAnswer: 'x', correctAnswer: '2x', analysis: 'Check signs',
    acceptKeywords: ['2x'], redoHistory: [], ...overrides,
  }
}

const makeSessionQuestion = (overrides = {}) => ({
  id: 'q-session', order: 1, type: 'choice', topic: 'Algebra', difficulty: 2,
  content: '<p>Choose B</p>', options: ['A', 'B'], correctIndex: 1,
  acceptKeywords: ['B'], correctDisplay: 'B', errorType: 'knowledge',
  hints: [{ level: 1, title: 'Read', content: 'Check each option' }],
  result: {
    status: 'correct',
    attempts: [{ answer: 'B', submittedAt: '2026-08-06T12:00:00.000Z', isCorrect: true }],
    hintsUsed: 0,
    solvedAtHintLevel: 0,
    handwritingUsed: true,
  },
  ...overrides,
})

const makeSession = (overrides = {}) => ({
  sessionId: 's-new', taskId: null, taskTitle: 'Independent practice', subject: 'A-Level Math',
  completedAt: '2026-08-06T12:00:00.000Z', timeSpent: 1, timeSpentSeconds: 30,
  questions: [makeSessionQuestion()], ...overrides,
})

afterEach(async () => {
  await resetMockState()
})

const mutateStoredState = (recipe) => {
  const storageKey = 'nome-ai.student-state.v1'
  const envelope = JSON.parse(localStorage.getItem(storageKey))
  recipe(envelope.data)
  localStorage.setItem(storageKey, JSON.stringify(envelope))
}

const prepareScheduledError = async () => {
  await resetMockState()
  await submitRedo('e1', {
    attemptedAt: '2026-08-06T10:00:00.000Z',
    answer: '5',
    isCorrect: true,
    timeSpent: 45,
  })
  return scheduleErrorVariant('e1')
}

test('completeTask survives a fresh bootstrap', async () => {
  // Catches a mock adapter mutation that acknowledges completion without storing it.
  await resetMockState()
  const { task } = await completeTask('t1')

  const data = await bootstrap()
  expect(task).toMatchObject({ id: 't1', status: 'completed', isOverdue: false })
  expect(task.completedAt).toEqual(expect.any(String))
  expect(data.tasks.find((storedTask) => storedTask.id === 't1')).toMatchObject({
    status: 'completed', completedAt: task.completedAt, isOverdue: false,
  })
})

test('createTask returns and persists the created task', async () => {
  // Catches a mock adapter mutation that returns success without adding a task to repository state.
  await resetMockState()
  const task = makeTask()

  await expect(createTask(task)).resolves.toEqual({ task })
  await expect(bootstrap()).resolves.toMatchObject({ tasks: expect.arrayContaining([task]) })
})

test('an adjustment request keeps the task pending and persists the submitted request', async () => {
  // Catches a mock adapter mutation that drops the request or removes/completes the assigned task.
  await resetMockState()
  const request = makeAdjustmentRequest()

  await expect(reportTaskAdjustment('t1', request)).resolves.toMatchObject({
    request,
    task: { id: 't1', status: 'pending', adjustmentStatus: 'submitted' },
  })
  const data = await bootstrap()
  expect(data.tasks).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 't1', status: 'pending', adjustmentStatus: 'submitted' }),
  ]))
  expect(data.taskAdjustments).toContainEqual(request)
})

test('rejects adjustment requests for completed tasks without resurrecting them', async () => {
  await resetMockState()
  await completeTask('t1')

  await expect(reportTaskAdjustment('t1', makeAdjustmentRequest())).rejects.toThrow(/pending teacher-assigned task/i)

  const data = await bootstrap()
  expect(data.tasks.find((task) => task.id === 't1')).toMatchObject({ status: 'completed' })
  expect(data.taskAdjustments).toEqual([])
})

test('rejects adjustment requests for non-teacher tasks', async () => {
  await resetMockState()

  await expect(reportTaskAdjustment('t3', makeAdjustmentRequest({ id: 'adj-error', taskId: 't3' }))).rejects.toThrow(/pending teacher-assigned task/i)

  const data = await bootstrap()
  expect(data.tasks.find((task) => task.id === 't3')).toMatchObject({ type: 'error_review', status: 'pending' })
  expect(data.taskAdjustments).toEqual([])
})

test('rejects a repeat adjustment while a submitted request is active', async () => {
  await resetMockState()
  const first = makeAdjustmentRequest()
  await reportTaskAdjustment('t1', first)

  await expect(reportTaskAdjustment('t1', makeAdjustmentRequest({ id: 'adj-2' }))).rejects.toThrow(/pending teacher-assigned task/i)

  const data = await bootstrap()
  expect(data.tasks.find((task) => task.id === 't1')).toMatchObject({ status: 'pending', adjustmentStatus: 'submitted' })
  expect(data.taskAdjustments).toEqual([first])
})

test('sends the full adjustment request to the real endpoint', async () => {
  // Catches a real-mode adapter that silently replaces the teacher-facing request body with an empty object.
  const post = vi.fn(() => Promise.resolve({ request: { id: 'adj-1' }, task: { id: 't1' } }))
  vi.resetModules()
  vi.doMock('./client', () => ({
    ApiError: class ApiError extends Error {},
    http: { post },
    isMockMode: false,
  }))
  const realApi = await import('./index')
  const request = { id: 'adj-1', taskId: 't1', reason: 'difficulty' }

  await realApi.reportTaskAdjustment('t1', request)

  expect(post).toHaveBeenCalledWith('/api/tasks/t1/adjustment-request', request)
  vi.doUnmock('./client')
  vi.resetModules()
})

test('addErrors returns and persists the submitted errors', async () => {
  // Catches a mock adapter mutation that accepts error writes without recording them.
  await resetMockState()
  const items = [makeError()]

  await expect(addErrors(items)).resolves.toMatchObject({
    errors: expect.arrayContaining([expect.objectContaining(items[0])]),
  })
  await expect(bootstrap()).resolves.toMatchObject({
    errors: expect.arrayContaining([expect.objectContaining(items[0])]),
  })
})

test('submitRedo persists aligned wrong-redo recurrence evidence that survives a later upsert', async () => {
  // Catches reload/upsert normalization erasing a plan-required wrong-redo repeat increment.
  await resetMockState()
  const attempt = { attemptedAt: '2026-08-06', answer: '0', isCorrect: false, timeSpent: 30 }
  const legacyKey = 'legacy:q-err-1:2026-07-30'
  const redoKey = 'redo:error:e1:2026-08-06'

  const submitted = await submitRedo('e1', attempt)
  expect(submitted).toMatchObject({
    error: expect.objectContaining({
      id: 'e1',
      redoHistory: expect.arrayContaining([attempt]),
      repeatCount: 3,
      status: 'pending_review',
      firstOccurredAt: '2026-07-30',
      lastOccurredAt: '2026-08-06',
      occurrences: ['2026-07-30', '2026-08-06'],
      occurrenceKeys: [legacyKey, redoKey],
      occurrenceRecords: [
        { key: legacyKey, occurredAt: '2026-07-30' },
        { key: redoKey, occurredAt: '2026-08-06' },
      ],
    }),
  })
  const persisted = (await bootstrap()).errors.find((item) => item.id === 'e1')
  expect(persisted).toMatchObject({
    repeatCount: 3,
    occurrenceKeys: [legacyKey, redoKey],
    occurrenceRecords: [
      { key: legacyKey, occurredAt: '2026-07-30' },
      { key: redoKey, occurredAt: '2026-08-06' },
    ],
  })

  const nextSessionKey = 'session:s-after-redo:question:q-err-1'
  const recurringSession = makeError({
    id: 'fresh-after-redo',
    questionId: 'q-err-1',
    firstOccurredAt: '2026-08-07',
    lastOccurredAt: '2026-08-07',
    occurrences: ['2026-08-07'],
    occurrenceKeys: [nextSessionKey],
    occurrenceRecords: [{ key: nextSessionKey, occurredAt: '2026-08-07' }],
  })
  const upserted = (await upsertErrors([recurringSession])).errors.find((item) => item.id === 'e1')

  expect(upserted).toMatchObject({
    repeatCount: 4,
    occurrenceKeys: [legacyKey, redoKey, nextSessionKey],
    hasIncompleteOccurrenceHistory: true,
  })
  expect((await bootstrap()).errors.find((item) => item.id === 'e1')).toEqual(upserted)
})

test('createNote returns and persists the note', async () => {
  // Catches a mock adapter mutation that reports a note ID without saving the note.
  await resetMockState()
  const note = makeNote()

  const versionedNote = { ...note, versions: [], version: 1 }
  await expect(createNote(note)).resolves.toEqual({ note: versionedNote })
  await expect(bootstrap()).resolves.toMatchObject({ notes: expect.arrayContaining([versionedNote]) })
})

test('round-trips a strict Task 2 note and future image/list/highlight content without dropping fields', async () => {
  // Catches createNote allowlisting away material provenance or Task 5 content references.
  await resetMockState()
  const note = makeNote({
    id: 'n-material-roundtrip',
    materialType: 'handwritten_draft',
    examBoard: 'Cambridge International',
    subject: 'A-Level Math',
    chapter: 'Calculus',
    questionBlocks: [{ id: 'q1', label: 'Question 1', text: 'Differentiate x².' }],
    answerBlocks: [{ id: 'a1', questionId: 'q1', text: '2x' }],
    sourceJobId: 'job-1',
    content: [
      { t: 'image', v: 'Handwritten graph', reference: 'object://notes/graph-1', alt: 'A labelled graph' },
      { t: 'list', v: 'Differentiate\nSolve\nClassify' },
      { t: 'highlight', v: 'Check the second derivative.' },
    ],
  })

  const created = await createNote(note)
  expect(created.note).toEqual({ ...note, versions: [], version: 1 })
  expect((await listNotes()).notes.find(({ id }) => id === note.id)).toEqual(created.note)
})

test.each([
  ['unknown field', () => makeNote({ unknown: true })],
  ['top-level raw bytes', () => makeNote({ rawBytes: 'AA==' })],
  ['nested base64', () => makeNote({ content: [{ t: 'image', v: 'x', reference: 'object://x', alt: 'x', base64: 'AA==' }] })],
  ['undefined', () => makeNote({ subject: undefined })],
  ['typed array', () => makeNote({ linkedErrors: new Uint8Array([1]) })],
  ['Blob', () => makeNote({ content: [new Blob(['unsafe'])] })],
  ['custom prototype', () => Object.assign(Object.create({ inherited: true }), makeNote())],
  ['accessor', () => Object.defineProperty(makeNote(), 'subject', { enumerable: true, get: () => 'Math' })],
])('rejects a createNote payload containing %s atomically', async (_, makeInvalidNote) => {
  // Catches validation after persistence or structuredClone accepting non-contract payloads.
  await resetMockState()
  const before = await listNotes()

  await expect(createNote(makeInvalidNote())).rejects.toMatchObject({ code: 'INVALID_NOTE' })
  expect(await listNotes()).toEqual(before)
})

test('validates createNote before a real transport call', async () => {
  // Catches real mode bypassing the same strict note boundary used by the mock repository.
  const post = vi.fn()
  vi.resetModules()
  vi.doMock('./client', () => ({
    ApiError: class ApiError extends Error {
      constructor(message, options = {}) { super(message); Object.assign(this, options) }
    },
    http: { post },
    isMockMode: false,
  }))

  try {
    const realApi = await import('./index')
    await expect(realApi.createNote(makeNote({ rawBytes: 'AA==' }))).rejects.toMatchObject({ code: 'INVALID_NOTE' })
    expect(post).not.toHaveBeenCalled()
  } finally {
    vi.doUnmock('./client')
    vi.resetModules()
  }
})

test('updateNote returns and persists the note patch', async () => {
  // Catches a mock adapter mutation that drops note edits after returning success.
  await resetMockState()

  await expect(updateNote('n1', { title: 'Edited title' })).resolves.toMatchObject({
    note: { id: 'n1', title: 'Edited title' },
  })
  await expect(bootstrap()).resolves.toMatchObject({
    notes: expect.arrayContaining([expect.objectContaining({ id: 'n1', title: 'Edited title' })]),
  })
})

test.each([
  ['data reference', () => [{ t: 'image', v: 'unsafe', reference: 'data:image/png;base64,AA==', alt: 'unsafe' }]],
  ['base64 reference', () => [{ t: 'image', v: 'unsafe', reference: 'base64:AA==', alt: 'unsafe' }]],
  ['raw reference', () => [{ t: 'image', v: 'unsafe', reference: 'raw:0102', alt: 'unsafe' }]],
  ['Blob', () => [new Blob(['unsafe'])]],
  ['typed array', () => [new Uint8Array([1])]],
  ['custom prototype', () => [Object.assign(Object.create({ inherited: true }), { t: 'p', v: 'unsafe' })]],
  ['undefined', () => [{ t: 'p', v: undefined }]],
  ['cycle', () => {
    const block = { t: 'p', v: 'unsafe' }
    block.self = block
    return [block]
  }],
])('rejects a mock update containing unsafe %s content without changing note or storage', async (_, makeContent) => {
  // Catches versionable patch validation being mistaken for the strict persisted-note postcondition.
  await resetMockState()
  const before = await listNotes()
  const storedBefore = localStorage.getItem('nome-ai.student-state.v1')

  await expect(updateNote('n1', { content: makeContent() }))
    .rejects.toMatchObject({ code: 'INVALID_NOTE' })

  expect(await listNotes()).toEqual(before)
  expect(localStorage.getItem('nome-ai.student-state.v1')).toBe(storedBefore)
})

test('undoes a legacy null-source snapshot without writing an incomplete persisted note', async () => {
  // Catches undo deleting the current legal source and causing the note to disappear on the next list migration.
  await resetMockState()
  await updateNote('n1', {
    title: 'Edited legacy source note',
    changedAt: '2026-08-07T09:10:00.000Z',
  })
  mutateStoredState((state) => {
    const note = state.notes.find(({ id }) => id === 'n1')
    note.versions[note.versions.length - 1].source = null
  })

  const undone = await undoNote('n1', { changedAt: '2026-08-07T09:11:00.000Z' })
  expect(undone.note).toMatchObject({ id: 'n1', source: 'typed', version: 3 })
  expect((await listNotes()).notes.find(({ id }) => id === 'n1')).toEqual(undone.note)
  expect(JSON.parse(localStorage.getItem('nome-ai.student-state.v1')).data.notes)
    .toContainEqual(undone.note)
})

test('validates real note mutation commands before transport and rejects forged responses', async () => {
  // Catches real update/organize/undo bypassing command validation or returning an unsafe/wrong-id note.
  const patch = vi.fn()
  const post = vi.fn()
  vi.resetModules()
  vi.doMock('./client', () => ({
    ApiError: class ApiError extends Error {
      constructor(message, options = {}) { super(message); Object.assign(this, options) }
    },
    http: { patch, post },
    isMockMode: false,
  }))

  try {
    const realApi = await import('./index')
    const cyclicIds = ['suggestion-1']
    cyclicIds.push(cyclicIds)

    await expect(realApi.updateNote('n1', { unknown: true }))
      .rejects.toMatchObject({ code: 'INVALID_NOTE_PATCH' })
    await expect(realApi.updateNote('n1', {
      content: [{ t: 'image', v: 'unsafe', reference: 'data:image/png;base64,AA==', alt: 'unsafe' }],
    })).rejects.toMatchObject({ code: 'INVALID_NOTE' })
    await expect(realApi.organizeNote('n1', new Uint8Array([1])))
      .rejects.toMatchObject({ code: 'INVALID_SUGGESTION_IDS' })
    await expect(realApi.organizeNote('n1', cyclicIds))
      .rejects.toMatchObject({ code: 'INVALID_SUGGESTION_IDS' })
    await expect(realApi.undoNote('n1', { unknown: true }))
      .rejects.toMatchObject({ code: 'INVALID_CHANGE_METADATA' })
    expect(patch).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()

    const versioned = (overrides = {}) => ({ ...makeNote(), versions: [], version: 1, ...overrides })
    patch.mockResolvedValueOnce({ note: versioned({ rawBytes: 'AA==' }) })
    post
      .mockResolvedValueOnce({ note: versioned({ id: 'wrong-id' }) })
      .mockResolvedValueOnce({ note: versioned({ source: undefined }) })

    await expect(realApi.updateNote('n1', { title: 'Edited' }))
      .rejects.toMatchObject({ code: 'INVALID_UPLOAD_RESPONSE' })
    await expect(realApi.organizeNote('n1', ['suggestion-1']))
      .rejects.toMatchObject({ code: 'INVALID_UPLOAD_RESPONSE' })
    await expect(realApi.undoNote('n1'))
      .rejects.toMatchObject({ code: 'INVALID_UPLOAD_RESPONSE' })
  } finally {
    vi.doUnmock('./client')
    vi.resetModules()
  }
})

const makeUnreadNoteMutationCommand = (action, onRead) => {
  if (action === 'update') {
    return [Object.defineProperty({}, 'title', {
      enumerable: true,
      get: () => {
        onRead()
        return 'Must not be read'
      },
    })]
  }
  if (action === 'organize') {
    const suggestionIds = []
    Object.defineProperty(suggestionIds, 0, {
      enumerable: true,
      get: () => {
        onRead()
        return 's-tag'
      },
    })
    return [suggestionIds]
  }
  return [Object.defineProperty({}, 'changedAt', {
    enumerable: true,
    get: () => {
      onRead()
      return '2026-08-07T09:10:00.000Z'
    },
  })]
}

test('rejects blank note mutation ids before reading commands or calling real transport', async () => {
  // Catches real mode encoding an invalid id or command snapshotting before the shared id preflight.
  const patch = vi.fn()
  const post = vi.fn()
  vi.resetModules()
  vi.doMock('./client', () => ({
    ApiError: class ApiError extends Error {
      constructor(message, options = {}) { super(message); Object.assign(this, options) }
    },
    http: { patch, post },
    isMockMode: false,
  }))

  try {
    const realApi = await import('./index')
    const failures = []
    let commandReads = 0
    for (const id of ['', '   ', '\t']) {
      for (const action of ['update', 'organize', 'undo']) {
        try {
          await realApi[`${action}Note`](id, ...makeUnreadNoteMutationCommand(action, () => {
            commandReads += 1
          }))
          failures.push(null)
        } catch (error) {
          failures.push(error)
        }
      }
    }

    expect(failures).toHaveLength(9)
    failures.forEach((error) => expect(error).toMatchObject({ status: 400, code: 'INVALID_INPUT' }))
    expect(commandReads).toBe(0)
    expect(patch).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
  } finally {
    vi.doUnmock('./client')
    vi.resetModules()
  }
})

test('rejects blank note mutation ids before reading commands or changing mock state', async () => {
  // Catches mock-only late id validation after command access or repository entry.
  await resetMockState()
  const before = await listNotes()
  const storedBefore = localStorage.getItem('nome-ai.student-state.v1')
  const failures = []
  let commandReads = 0

  for (const id of ['', '   ', '\t']) {
    for (const action of ['update', 'organize', 'undo']) {
      try {
        await ({ update: updateNote, organize: organizeNote, undo: undoNote })[action](
          id,
          ...makeUnreadNoteMutationCommand(action, () => {
            commandReads += 1
          }),
        )
        failures.push(null)
      } catch (error) {
        failures.push(error)
      }
    }
  }

  expect(failures).toHaveLength(9)
  failures.forEach((error) => expect(error).toMatchObject({ status: 400, code: 'INVALID_INPUT' }))
  expect(commandReads).toBe(0)
  expect(await listNotes()).toEqual(before)
  expect(localStorage.getItem('nome-ai.student-state.v1')).toBe(storedBefore)
})

const explicitInvalidMetadataCases = () => {
  const cyclicChangedAt = {}
  cyclicChangedAt.self = cyclicChangedAt
  const invalidValues = [
    ['null', null],
    ['undefined', undefined],
    ['non-string', 42],
    ['Blob', new Blob(['unsafe'])],
    ['cycle', cyclicChangedAt],
  ]
  const validChangedAt = '2026-08-07T09:10:00.000Z'
  return invalidValues.flatMap(([valueLabel, value]) => ([
    [`update patch changedAt ${valueLabel}`, 'update', {
      patch: { changedAt: value },
      options: { changedAt: validChangedAt },
    }],
    [`update patch updatedAt ${valueLabel}`, 'update', {
      patch: { changedAt: validChangedAt, updatedAt: value },
      options: { changedAt: validChangedAt },
    }],
    [`update patch reason ${valueLabel}`, 'update', {
      patch: { reason: value },
      options: { reason: 'edit' },
    }],
    [`update options changedAt ${valueLabel}`, 'update', {
      options: { changedAt: value },
    }],
    [`update options reason ${valueLabel}`, 'update', {
      options: { reason: value },
    }],
    [`organize options changedAt ${valueLabel}`, 'organize', {
      options: { changedAt: value },
    }],
    [`undo options changedAt ${valueLabel}`, 'undo', {
      options: { changedAt: value },
    }],
  ]))
}

const invokeInvalidMetadataCase = (api, action, input) => {
  if (action === 'update') {
    return api.updateNote('n1', { title: 'Edited', ...input.patch }, input.options)
  }
  if (action === 'organize') return api.organizeNote('n1', ['s-tag'], input.options)
  return api.undoNote('n1', input.options)
}

test('rejects explicit invalid note metadata before real transport', async () => {
  // Catches nullish defaults silently replacing explicit own null/undefined metadata values.
  const patch = vi.fn()
  const post = vi.fn()
  vi.resetModules()
  vi.doMock('./client', () => ({
    ApiError: class ApiError extends Error {
      constructor(message, options = {}) { super(message); Object.assign(this, options) }
    },
    http: { patch, post },
    isMockMode: false,
  }))

  try {
    const realApi = await import('./index')
    const failures = []
    for (const [, action, input] of explicitInvalidMetadataCases()) {
      try {
        await invokeInvalidMetadataCase(realApi, action, input)
        failures.push(null)
      } catch (error) {
        failures.push(error)
      }
    }

    expect(failures).toHaveLength(35)
    failures.forEach((error) => expect(error).toMatchObject({
      status: 400,
      code: 'INVALID_CHANGE_METADATA',
    }))
    expect(patch).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
  } finally {
    vi.doUnmock('./client')
    vi.resetModules()
  }
})

test('rejects explicit invalid note metadata without changing mock state or storage', async () => {
  // Catches mock mode defaulting explicit invalid metadata and persisting the resulting mutation.
  const attempts = []
  for (const [label, action, input] of explicitInvalidMetadataCases()) {
    await resetMockState()
    if (action === 'undo') {
      await updateNote('n1', { title: 'Version 2' }, {
        changedAt: '2026-08-07T09:00:00.000Z',
        reason: 'edit',
      })
    }
    const before = await listNotes()
    const storedBefore = localStorage.getItem('nome-ai.student-state.v1')
    let error = null
    try {
      await invokeInvalidMetadataCase({ updateNote, organizeNote, undoNote }, action, input)
    } catch (caught) {
      error = caught
    }
    attempts.push({
      label,
      error,
      unchanged: JSON.stringify(await listNotes()) === JSON.stringify(before),
      storageUnchanged: localStorage.getItem('nome-ai.student-state.v1') === storedBefore,
    })
  }

  expect(attempts).toHaveLength(35)
  attempts.forEach(({ error, unchanged, storageUnchanged }) => {
    expect(error).toMatchObject({ status: 400, code: 'INVALID_CHANGE_METADATA' })
    expect(unchanged).toBe(true)
    expect(storageUnchanged).toBe(true)
  })
}, 20_000)

test('persists queued, confirmation, and completed upload states with metadata only', async () => {
  // Catches a lifecycle implementation that returns transient jobs or stores caller-owned file bytes.
  await resetMockState()
  const rawBytes = new Uint8Array([1, 2, 3])
  const metadata = makeUploadMetadata({
    examBoard: 'Cambridge International',
    subject: 'A-Level Math',
    chapter: 'Calculus',
  })

  const queued = await createUploadJob(metadata)
  expect(queued.job).toEqual({
    ...metadata,
    updatedAt: metadata.createdAt,
    progress: 0,
    status: 'queued',
  })
  expect(queued.job).not.toHaveProperty('file')
  expect(queued.job).not.toHaveProperty('rawBytes')
  expect(JSON.stringify(queued.job)).not.toContain(String(rawBytes))

  const processed = await processUploadJob(metadata.id)
  expect(processed.job).toMatchObject({
    id: metadata.id,
    status: 'needs_confirmation',
    progress: 100,
    result: { materialType: 'handwritten_draft' },
  })

  const completed = await confirmUploadJob(metadata.id, {
    subject: 'A-Level Math',
    folderId: 'f-math-ch7',
    folderPath: 'A-Level Math / Ch7 Calculus',
  })
  expect(completed).toMatchObject({
    job: { id: metadata.id, status: 'completed', progress: 100 },
    note: {
      id: `note-${metadata.id}`,
      sourceJobId: metadata.id,
      source: 'handwritten',
      version: 1,
      versions: [],
    },
  })

  const reloaded = await bootstrap()
  expect(reloaded.uploadJobs).toContainEqual(completed.job)
  expect(reloaded.notes).toContainEqual(completed.note)
})

test('snapshots upload metadata, enforces exact file boundaries, and rejects byte-bearing payloads atomically', async () => {
  // Catches validation after repository latency, a decimal-MB limit, or accidental File/base64 persistence.
  await resetMockState()
  const mutable = makeUploadMetadata({ id: 'job-snapshot', size: MAX_FILE_BYTES })
  const operation = createUploadJob(mutable)
  mutable.fileName = 'mutated.exe'
  mutable.mimeType = 'application/x-msdownload'
  mutable.size = MAX_FILE_BYTES + 1

  await expect(operation).resolves.toMatchObject({
    job: { id: 'job-snapshot', fileName: 'notes.jpg', mimeType: 'image/jpeg', size: MAX_FILE_BYTES },
  })
  await expect(createUploadJob(makeUploadMetadata({ id: 'job-too-large', size: MAX_FILE_BYTES + 1 })))
    .rejects.toMatchObject({ name: 'ApiError', status: 400, code: 'FILE_TOO_LARGE' })
  await expect(createUploadJob(makeUploadMetadata({ id: 'job-unsupported', mimeType: 'text/plain' })))
    .rejects.toMatchObject({ name: 'ApiError', status: 400, code: 'UNSUPPORTED_TYPE' })

  for (const [id, unsafe] of [
    ['job-file', { file: { name: 'hidden.pdf', type: 'application/pdf', size: 1 } }],
    ['job-bytes', { rawBytes: new Uint8Array([1]) }],
    ['job-base64', { base64: 'AA==' }],
  ]) {
    await expect(createUploadJob(makeUploadMetadata({ id, ...unsafe })))
      .rejects.toMatchObject({ name: 'ApiError', status: 400, code: 'INVALID_UPLOAD_METADATA' })
  }
  expect((await bootstrap()).uploadJobs.map(({ id }) => id)).toEqual(['job-snapshot'])
})

test('filters polluted upload jobs from mock bootstrap and removes them from later lifecycle reads', async () => {
  // Catches bootstrap returning an unsafe persisted job that later endpoints can propagate.
  await resetMockState()
  await createUploadJob(makeUploadMetadata({ id: 'job-safe-bootstrap' }))
  mutateStoredState((state) => {
    state.uploadJobs.unshift(makeUploadJob({ id: 'job-polluted-bootstrap', rawBytes: 'AA==' }))
  })

  const data = await bootstrap()
  expect(data.uploadJobs.map(({ id }) => id)).toEqual(['job-safe-bootstrap'])
  await expect(processUploadJob('job-polluted-bootstrap')).rejects.toMatchObject({
    code: 'NOT_FOUND',
  })
})

test('migrates valid legacy notes before strict filtering and persistently removes polluted notes', async () => {
  // Catches bootstrap/list returning or repeatedly reprocessing unsafe persisted note records.
  await resetMockState()
  const before = (await bootstrap()).notes
  const [first, ...rest] = before
  const { version: _version, versions: _versions, ...legacyFirst } = first
  const versioned = (note) => ({ ...note, versions: [], version: 1 })
  const polluted = [
    versioned(makeNote({ id: 'note-unknown', rawBytes: 'AA==' })),
    versioned(makeNote({
      id: 'note-data-reference',
      content: [{ t: 'image', v: 'unsafe', reference: 'data:image/png;base64,AA==', alt: 'unsafe' }],
    })),
    versioned(makeNote({
      id: 'note-base64-reference',
      content: [{ t: 'image', v: 'unsafe', reference: 'base64:AA==', alt: 'unsafe' }],
    })),
    versioned(makeNote({ id: 'note-missing-required', aiSuggestions: undefined })),
  ]
  mutateStoredState((state) => {
    state.notes = [legacyFirst, ...polluted, ...rest]
  })

  const bootstrapped = await bootstrap()
  expect(bootstrapped.notes).toEqual(before)
  await expect(listNotes()).resolves.toEqual({ notes: before })

  const stored = JSON.parse(localStorage.getItem('nome-ai.student-state.v1')).data.notes
  expect(stored).toEqual(before)
  expect(stored.map(({ id }) => id)).not.toEqual(expect.arrayContaining(polluted.map(({ id }) => id)))
})

test('validates real upload commands before transport', async () => {
  // Catches real mode bypassing the strict metadata/id/classification command boundary.
  const post = vi.fn()
  vi.resetModules()
  vi.doMock('./client', () => ({
    ApiError: class ApiError extends Error {
      constructor(message, options = {}) { super(message); Object.assign(this, options) }
    },
    http: { post },
    isMockMode: false,
  }))

  try {
    const realApi = await import('./index')
    const cyclicPatch = { subject: 'A-Level Math' }
    cyclicPatch.self = cyclicPatch

    await expect(realApi.createUploadJob(makeUploadMetadata({ rawBytes: 'AA==' })))
      .rejects.toMatchObject({ code: 'INVALID_UPLOAD_METADATA' })
    await expect(realApi.confirmUploadJob('   ', {}))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(realApi.confirmUploadJob('job-1', { rawBytes: 'AA==' }))
      .rejects.toMatchObject({ code: 'INVALID_CLASSIFICATION_PATCH' })
    await expect(realApi.confirmUploadJob('job-1', { content: new Uint8Array([1]) }))
      .rejects.toMatchObject({ code: 'INVALID_CLASSIFICATION_PATCH' })
    await expect(realApi.confirmUploadJob('job-1', cyclicPatch))
      .rejects.toMatchObject({ code: 'INVALID_CLASSIFICATION_PATCH' })
    expect(post).not.toHaveBeenCalled()
  } finally {
    vi.doUnmock('./client')
    vi.resetModules()
  }
})

test.each([
  ['create', (api) => api.createUploadJob(makeUploadMetadata()), { job: makeUploadJob({ status: 'cancelled' }) }],
  ['process', (api) => api.processUploadJob('job-1'), { job: makeUploadJob() }],
  ['confirm', (api) => api.confirmUploadJob('job-1', {}), { job: makeClassifiedUploadJob(), note: makeConfirmedNote() }],
  ['cancel', (api) => api.cancelUploadJob('job-1'), { job: makeUploadJob({ status: 'failed', progress: 1, failure: { code: 'FAILED', message: 'Nope' } }) }],
])('rejects a real %s success response with the wrong action status', async (_, invoke, response) => {
  // Catches structurally valid but semantically impossible success responses crossing the API boundary.
  const post = vi.fn(() => Promise.resolve(response))
  vi.resetModules()
  vi.doMock('./client', () => ({
    ApiError: class ApiError extends Error {
      constructor(message, options = {}) { super(message); Object.assign(this, options) }
    },
    http: { post },
    isMockMode: false,
  }))

  try {
    const realApi = await import('./index')
    await expect(invoke(realApi)).rejects.toMatchObject({ code: 'INVALID_UPLOAD_RESPONSE' })
  } finally {
    vi.doUnmock('./client')
    vi.resetModules()
  }
})

test('filters polluted real bootstrap and list records and atomically rejects a forged confirm note', async () => {
  // Catches real bootstrap/list/confirm responses bypassing recursive job and persisted-note validation.
  const validJob = makeUploadJob({ id: 'job-safe-real' })
  const completedJob = makeClassifiedUploadJob({ id: 'job-1', status: 'completed' })
  const forgedNote = makeConfirmedNote('job-1', { rawBytes: 'AA==' })
  const validNote = makeConfirmedNote('job-safe-real')
  const missingRequired = makeConfirmedNote('job-missing-required')
  Reflect.deleteProperty(missingRequired, 'aiSuggestions')
  const unsafeNotes = [
    makeConfirmedNote('job-raw-real', { rawBytes: 'AA==' }),
    makeConfirmedNote('job-data-real', {
      content: [{ t: 'image', v: 'unsafe', reference: 'data:image/png;base64,AA==', alt: 'unsafe' }],
    }),
    makeConfirmedNote('job-base64-real', {
      content: [{ t: 'image', v: 'unsafe', reference: 'base64:AA==', alt: 'unsafe' }],
    }),
    makeConfirmedNote('job-blob-real', { content: [new Blob(['unsafe'])] }),
    makeConfirmedNote('job-typed-real', { linkedErrors: new Uint8Array([1]) }),
    Object.assign(Object.create({ inherited: true }), makeConfirmedNote('job-custom-real')),
    missingRequired,
  ]
  const get = vi.fn((path) => Promise.resolve(path === '/api/notes'
    ? { notes: [...unsafeNotes, validNote] }
    : {
        tasks: [],
        notes: [...unsafeNotes, validNote],
        uploadJobs: [makeUploadJob({ id: 'job-polluted-real', rawBytes: 'AA==' }), validJob],
      }))
  const post = vi.fn(() => Promise.resolve({ job: completedJob, note: forgedNote }))
  vi.resetModules()
  vi.doMock('./client', () => ({
    ApiError: class ApiError extends Error {
      constructor(message, options = {}) { super(message); Object.assign(this, options) }
    },
    http: { get, post },
    isMockMode: false,
  }))

  try {
    const realApi = await import('./index')
    await expect(realApi.bootstrap()).resolves.toMatchObject({ uploadJobs: [validJob], notes: [validNote] })
    await expect(realApi.listNotes()).resolves.toEqual({ notes: [validNote] })
    await expect(realApi.confirmUploadJob('job-1', {}))
      .rejects.toMatchObject({ code: 'INVALID_UPLOAD_RESPONSE' })
  } finally {
    vi.doUnmock('./client')
    vi.resetModules()
  }
})

test.each([
  ['create', async () => {}, (signal) => createUploadJob(makeUploadMetadata({ id: 'job-abort-create' }), { signal }), 'job-abort-create', undefined],
  ['process', () => createUploadJob(makeUploadMetadata({ id: 'job-abort-process' })), (signal) => processUploadJob('job-abort-process', { signal }), 'job-abort-process', 'queued'],
  ['confirm', async () => {
    await createUploadJob(makeUploadMetadata({ id: 'job-abort-confirm' }))
    await processUploadJob('job-abort-confirm')
  }, (signal) => confirmUploadJob('job-abort-confirm', {}, { signal }), 'job-abort-confirm', 'needs_confirmation'],
  ['cancel', () => createUploadJob(makeUploadMetadata({ id: 'job-abort-cancel' })), (signal) => cancelUploadJob('job-abort-cancel', { signal }), 'job-abort-cancel', 'queued'],
])('rechecks AbortSignal inside the mock %s transaction before persistence', async (_, prepare, start, id, expectedStatus) => {
  // Catches an abort during repository latency committing a mutation and then reporting a false failure.
  await resetMockState()
  await prepare()
  const controller = new AbortController()
  const operation = start(controller.signal)
  controller.abort()

  await expect(operation).rejects.toMatchObject({ name: 'AbortError' })
  const job = (await bootstrap()).uploadJobs.find((item) => item.id === id)
  if (expectedStatus === undefined) expect(job).toBeUndefined()
  else expect(job).toMatchObject({ status: expectedStatus })
})

test.each([
  ['class_note', 'class-notes.pdf'],
  ['teacher_material', 'teacher-slides.pdf'],
  ['homework', 'calculus-homework.pdf'],
  ['past_paper', '9709_s22_qp_31.pdf'],
  ['mock_paper', 'mock-exam.pdf'],
  ['mark_scheme', '9709_s22_ms_31.pdf'],
  ['ielts_passage', 'urban-bees-reading.pdf'],
  ['writing_speaking', 'ielts-writing-task-2.pdf'],
  ['handwritten_draft', 'calculus-working.jpg'],
  ['error_photo', 'stationary-point-error.webp'],
])('selects a deterministic processing fallback for %s', async (materialType, fileName) => {
  // Catches one of the ten documented material types falling through to an unknown fixture.
  const id = `job-${materialType}`
  await createUploadJob(makeUploadMetadata({ id, materialType, fileName }))
  const first = await processUploadJob(id)

  expect(MATERIAL_TYPES).toContain(materialType)
  expect(first.job).toMatchObject({
    id,
    materialType,
    status: 'needs_confirmation',
    result: {
      materialType,
      suggestedTitle: expect.any(String),
      content: expect.any(Array),
      confidence: expect.any(Number),
    },
  })
})

test('makes cancellation terminal before and during processing without resurrecting a job', async () => {
  // Catches a late processing write overwriting a cancellation or cancelled work being confirmable.
  await resetMockState()
  await createUploadJob(makeUploadMetadata({ id: 'job-cancelled' }))
  await expect(cancelUploadJob('job-cancelled')).resolves.toMatchObject({
    job: { id: 'job-cancelled', status: 'cancelled' },
  })
  await expect(processUploadJob('job-cancelled')).rejects.toMatchObject({ status: 409, code: 'UPLOAD_CANCELLED' })
  await expect(confirmUploadJob('job-cancelled', {})).rejects.toMatchObject({ status: 409, code: 'UPLOAD_CANCELLED' })

  await createUploadJob(makeUploadMetadata({ id: 'job-race' }))
  const processing = processUploadJob('job-race')
  const processingOutcome = processing.then(
    (value) => ({ value }),
    (error) => ({ error }),
  )
  const cancelling = cancelUploadJob('job-race')
  await expect(cancelling).resolves.toMatchObject({ job: { status: 'cancelled' } })
  expect((await processingOutcome).error).toMatchObject({ status: 409, code: 'UPLOAD_CANCELLED' })
  expect((await bootstrap()).uploadJobs.find(({ id }) => id === 'job-race')).toMatchObject({ status: 'cancelled' })
})

test('cancels a classified upload without retaining confirmation-only result state', async () => {
  // Catches needs_confirmation -> cancelled producing an invalid cancelled job that disappears on reload.
  await resetMockState()
  await createUploadJob(makeUploadMetadata({ id: 'job-cancel-classified' }))
  await processUploadJob('job-cancel-classified')

  const cancelled = await cancelUploadJob('job-cancel-classified')
  expect(cancelled.job).toMatchObject({ id: 'job-cancel-classified', status: 'cancelled', progress: 100 })
  expect(cancelled.job).not.toHaveProperty('result')
  expect(cancelled.job).not.toHaveProperty('failure')

  const reloaded = (await bootstrap()).uploadJobs.find(({ id }) => id === 'job-cancel-classified')
  expect(reloaded).toEqual(cancelled.job)
  await expect(processUploadJob('job-cancel-classified')).rejects.toMatchObject({ code: 'UPLOAD_CANCELLED' })
  await expect(confirmUploadJob('job-cancel-classified', {})).rejects.toMatchObject({ code: 'UPLOAD_CANCELLED' })
})

test('keeps processing recoverable when a waiting cancellation is aborted before persistence', async () => {
  // Catches a transient cancellation barrier being mistaken for a durable cancelled state.
  await resetMockState()
  await createUploadJob(makeUploadMetadata({ id: 'job-aborted-cancel-race' }))
  const controller = new AbortController()
  const nativeSetItem = Storage.prototype.setItem
  let cancellationOutcomePromise
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function abortCancellationDuringProcessing(key, value) {
    nativeSetItem.call(this, key, value)
    const storedJob = JSON.parse(value)?.data?.uploadJobs?.find(({ id }) => id === 'job-aborted-cancel-race')
    if (storedJob?.status === 'processing' && !cancellationOutcomePromise) {
      cancellationOutcomePromise = cancelUploadJob('job-aborted-cancel-race', { signal: controller.signal })
        .then((result) => ({ result }), (error) => ({ error }))
      controller.abort()
    }
  })
  const processing = processUploadJob('job-aborted-cancel-race')
  const processingOutcomePromise = processing.then(
    (value) => ({ value }),
    (error) => ({ error }),
  )
  const processingOutcome = await processingOutcomePromise
  const cancellationOutcome = await cancellationOutcomePromise
  setItem.mockRestore()

  expect(cancellationOutcome.error).toMatchObject({ name: 'AbortError' })
  let persisted = (await bootstrap()).uploadJobs.find(({ id }) => id === 'job-aborted-cancel-race')

  expect(persisted.status).not.toBe('processing')
  if (persisted.status === 'queued' || persisted.status === 'failed') {
    await expect(processUploadJob(persisted.id)).resolves.toMatchObject({
      job: { id: persisted.id, status: 'needs_confirmation' },
    })
    persisted = (await bootstrap()).uploadJobs.find(({ id }) => id === persisted.id)
  } else {
    expect(processingOutcome).toMatchObject({
      value: { job: { id: persisted.id, status: 'needs_confirmation' } },
    })
  }
  expect(persisted).toMatchObject({ status: 'needs_confirmation', progress: 100 })
})

test('a pre-aborted cancellation never blocks a later processing retry', async () => {
  // Catches a rejected cancellation registering an in-memory tombstone before its transaction starts.
  await resetMockState()
  await createUploadJob(makeUploadMetadata({ id: 'job-pre-aborted-cancel' }))
  const controller = new AbortController()
  controller.abort()

  await expect(cancelUploadJob('job-pre-aborted-cancel', { signal: controller.signal }))
    .rejects.toMatchObject({ name: 'AbortError' })
  await expect(processUploadJob('job-pre-aborted-cancel')).resolves.toMatchObject({
    job: { id: 'job-pre-aborted-cancel', status: 'needs_confirmation' },
  })
})

test('a cancellation persisted before a late abort still resolves as durable cancellation', async () => {
  // Catches a post-commit signal check reporting failure after the cancelled state is already durable.
  await resetMockState()
  await createUploadJob(makeUploadMetadata({ id: 'job-late-abort-cancel' }))
  const controller = new AbortController()
  const nativeSetItem = Storage.prototype.setItem
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function persistThenAbort(key, value) {
    nativeSetItem.call(this, key, value)
    const storedJob = JSON.parse(value)?.data?.uploadJobs?.find(({ id }) => id === 'job-late-abort-cancel')
    if (storedJob?.status === 'cancelled') controller.abort()
  })

  try {
    await expect(cancelUploadJob('job-late-abort-cancel', { signal: controller.signal }))
      .resolves.toMatchObject({ job: { status: 'cancelled' } })
  } finally {
    setItem.mockRestore()
  }
  await expect(processUploadJob('job-late-abort-cancel')).rejects.toMatchObject({
    code: 'UPLOAD_CANCELLED',
  })
  expect((await bootstrap()).uploadJobs.find(({ id }) => id === 'job-late-abort-cancel'))
    .toMatchObject({ status: 'cancelled' })
})

test('settles concurrent same-id cancellations with one abort and cleans coordination state', async () => {
  // Catches overlapping waiters overwriting each other's attempt record or leaving a reusable id blocked.
  await resetMockState()
  await createUploadJob(makeUploadMetadata({ id: 'job-multi-cancel' }))
  const controller = new AbortController()
  const first = cancelUploadJob('job-multi-cancel').then(
    (value) => ({ value }), (error) => ({ error }),
  )
  const aborted = cancelUploadJob('job-multi-cancel', { signal: controller.signal }).then(
    (value) => ({ value }), (error) => ({ error }),
  )
  const third = cancelUploadJob('job-multi-cancel').then(
    (value) => ({ value }), (error) => ({ error }),
  )
  controller.abort()

  const [firstOutcome, abortedOutcome, thirdOutcome] = await Promise.all([first, aborted, third])
  expect(firstOutcome.value).toMatchObject({ job: { status: 'cancelled' } })
  expect(abortedOutcome.error).toMatchObject({ name: 'AbortError' })
  expect(thirdOutcome.value).toMatchObject({ job: { status: 'cancelled' } })
  expect((await bootstrap()).uploadJobs.find(({ id }) => id === 'job-multi-cancel'))
    .toMatchObject({ status: 'cancelled' })

  localStorage.clear()
  await bootstrap()
  await createUploadJob(makeUploadMetadata({ id: 'job-multi-cancel' }))
  await expect(processUploadJob('job-multi-cancel')).resolves.toMatchObject({
    job: { status: 'needs_confirmation' },
  })
})

test('filters a corrupted persisted job before processing and permits a clean same-id retry', async () => {
  // Catches a corrupted bootstrap job reaching the processor or remaining as an unrecoverable phantom id.
  await resetMockState()
  await createUploadJob(makeUploadMetadata({ id: 'job-retry' }))
  mutateStoredState((state) => {
    state.uploadJobs = state.uploadJobs.map((job) => (
      job.id === 'job-retry' ? { ...job, materialType: 'corrupted-type' } : job
    ))
  })

  await expect(processUploadJob('job-retry')).rejects.toMatchObject({
    name: 'ApiError', status: 404, code: 'NOT_FOUND',
  })
  expect((await bootstrap()).uploadJobs.find(({ id }) => id === 'job-retry')).toBeUndefined()
  expect((await listNotes()).notes.some(({ sourceJobId }) => sourceJobId === 'job-retry')).toBe(false)

  await createUploadJob(makeUploadMetadata({ id: 'job-retry' }))
  const retried = await processUploadJob('job-retry')
  expect(retried.job).toMatchObject({
    id: 'job-retry',
    status: 'needs_confirmation',
    progress: 100,
  })
  expect(retried.job).not.toHaveProperty('failure')
  expect((await bootstrap()).uploadJobs.find(({ id }) => id === 'job-retry')).toEqual(retried.job)
})

test('never marks cancellation or AbortError processing exits as failed', async () => {
  // Catches cancellation control flow being mistaken for a processor failure.
  await resetMockState()
  await createUploadJob(makeUploadMetadata({ id: 'job-cancel-not-failed' }))
  await cancelUploadJob('job-cancel-not-failed')
  await expect(processUploadJob('job-cancel-not-failed')).rejects.toMatchObject({ code: 'UPLOAD_CANCELLED' })
  const cancelled = (await bootstrap()).uploadJobs.find(({ id }) => id === 'job-cancel-not-failed')
  expect(cancelled).toMatchObject({ status: 'cancelled' })
  expect(cancelled).not.toHaveProperty('failure')

  await createUploadJob(makeUploadMetadata({ id: 'job-abort-not-failed' }))
  const controller = new AbortController()
  const processing = processUploadJob('job-abort-not-failed', { signal: controller.signal })
  controller.abort()
  await expect(processing).rejects.toMatchObject({ name: 'AbortError' })
  const aborted = (await bootstrap()).uploadJobs.find(({ id }) => id === 'job-abort-not-failed')
  expect(aborted.status).not.toBe('failed')
  expect(aborted).not.toHaveProperty('failure')
})

test('clears a failed job failure when cancellation becomes terminal', async () => {
  // Catches failed-only diagnostic state leaking into the cancelled API response or persisted JSON.
  await resetMockState()
  await createUploadJob(makeUploadMetadata({ id: 'job-cancel-failed' }))
  mutateStoredState((state) => {
    state.uploadJobs = state.uploadJobs.map((job) => (
      job.id === 'job-cancel-failed'
        ? {
            ...job,
            status: 'failed',
            progress: 1,
            failure: { code: 'UPLOAD_PROCESSING_FAILED', message: 'Unable to process the material upload' },
          }
        : job
    ))
  })

  const cancelled = await cancelUploadJob('job-cancel-failed')
  expect(cancelled.job).toMatchObject({ id: 'job-cancel-failed', status: 'cancelled', progress: 1 })
  expect(cancelled.job).not.toHaveProperty('failure')
  expect(JSON.stringify(cancelled.job)).not.toContain('failure')

  const reloaded = (await bootstrap()).uploadJobs.find(({ id }) => id === 'job-cancel-failed')
  expect(reloaded).toEqual(cancelled.job)
  expect(reloaded).not.toHaveProperty('failure')
  expect((await listNotes()).notes.some(({ sourceJobId }) => sourceJobId === 'job-cancel-failed')).toBe(false)
  await expect(processUploadJob('job-cancel-failed')).rejects.toMatchObject({
    status: 409, code: 'UPLOAD_CANCELLED',
  })
  await expect(confirmUploadJob('job-cancel-failed', {})).rejects.toMatchObject({
    status: 409, code: 'UPLOAD_CANCELLED',
  })
})

test('uses stable terminal rules and confirms job plus note atomically', async () => {
  // Catches repeat confirmation, completed cancellation, or a note collision partially completing the job.
  await resetMockState()
  await createUploadJob(makeUploadMetadata({ id: 'job-complete' }))
  await processUploadJob('job-complete')
  await confirmUploadJob('job-complete', {})
  await expect(confirmUploadJob('job-complete', {})).rejects.toMatchObject({
    status: 409, code: 'UPLOAD_ALREADY_COMPLETED',
  })
  await expect(cancelUploadJob('job-complete')).rejects.toMatchObject({
    status: 409, code: 'UPLOAD_ALREADY_COMPLETED',
  })

  await createNote(makeNote({ id: 'note-job-collision', title: 'Existing collision' }))
  await createUploadJob(makeUploadMetadata({ id: 'job-collision' }))
  await processUploadJob('job-collision')
  const before = await bootstrap()
  await expect(confirmUploadJob('job-collision', {})).rejects.toMatchObject({
    status: 409, code: 'DUPLICATE_ID',
  })
  const after = await bootstrap()
  expect(after.uploadJobs.find(({ id }) => id === 'job-collision')).toMatchObject({ status: 'needs_confirmation' })
  expect(after.notes).toEqual(before.notes)
})

test('bootstraps versioned notes and preserves source snapshots through update, organize, undo, and reload', async () => {
  // Catches legacy notes staying half-migrated or a reload dropping version/source provenance.
  await resetMockState()
  const listed = await listNotes()
  expect(listed.notes.length).toBeGreaterThan(0)
  expect(listed.notes.every(({ version, versions }) => version === 1 && Array.isArray(versions))).toBe(true)

  const edited = await updateNote('n1', {
    title: 'Edited title',
    changedAt: '2026-08-07T09:00:00.000Z',
    reason: 'title_edit',
  })
  expect(edited.note).toMatchObject({ title: 'Edited title', version: 2 })
  expect(edited.note.versions[0]).toMatchObject({ version: 1, source: 'typed', reason: 'title_edit' })

  const legacySuggestionId = normalizeNoteSuggestions(edited.note)[0].id
  const organized = await organizeNote('n1', [legacySuggestionId], {
    changedAt: '2026-08-07T09:01:00.000Z',
  })
  expect(organized.note).toMatchObject({ version: 3, source: 'ai_organized' })
  const undone = await undoNote('n1', { changedAt: '2026-08-07T09:02:00.000Z' })
  expect(undone.note).toMatchObject({ version: 4, source: 'typed', title: 'Edited title' })
  expect(undone.note.versions.map(({ source }) => source)).toEqual(['typed', 'typed', 'ai_organized'])

  const reloaded = (await listNotes()).notes.find(({ id }) => id === 'n1')
  expect(reloaded).toEqual(undone.note)
})

test('writes material migration only when legacy state actually needs it', async () => {
  // Catches listNotes rewriting the entire persisted state on every read.
  await resetMockState()
  const setItem = vi.spyOn(Storage.prototype, 'setItem')

  await listNotes()
  await listNotes()
  expect(setItem).not.toHaveBeenCalled()

  mutateStoredState((state) => {
    Reflect.deleteProperty(state, 'uploadJobs')
    state.notes = state.notes.map(({ version: _version, versions: _versions, ...note }) => note)
  })
  setItem.mockClear()

  await Promise.all([listNotes(), listNotes()])
  expect(setItem).toHaveBeenCalledTimes(1)
  await listNotes()
  expect(setItem).toHaveBeenCalledTimes(1)
})

test('releases the in-flight cancellation barrier after durable cancellation', async () => {
  // Catches an old in-memory tombstone cancelling a new job after storage is independently cleared.
  await resetMockState()
  await createUploadJob(makeUploadMetadata({ id: 'job-reused' }))
  await cancelUploadJob('job-reused')
  localStorage.clear()
  await bootstrap()

  await createUploadJob(makeUploadMetadata({ id: 'job-reused' }))
  await expect(processUploadJob('job-reused')).resolves.toMatchObject({
    job: { id: 'job-reused', status: 'needs_confirmation' },
  })
})

test('serializes concurrent note edits and rejects unknown or invalid note commands without mutation', async () => {
  // Catches lost updates and domain errors escaping as untyped failures after an async transaction.
  await resetMockState()
  await Promise.all([
    updateNote('n1', { title: 'Concurrent title', changedAt: '2026-08-07T10:00:00.000Z' }),
    updateNote('n1', { tags: ['concurrent-tag'], changedAt: '2026-08-07T10:01:00.000Z' }),
  ])
  const concurrent = (await listNotes()).notes.find(({ id }) => id === 'n1')
  expect(concurrent).toMatchObject({ title: 'Concurrent title', tags: ['concurrent-tag'], version: 3 })

  const before = await listNotes()
  await expect(updateNote('missing', { title: 'No target' })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
  await expect(organizeNote('missing', [])).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
  await expect(undoNote('missing')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
  await expect(updateNote('n1', { source: 'photo' })).rejects.toMatchObject({ status: 400, code: 'INVALID_NOTE_PATCH' })
  expect(await listNotes()).toEqual(before)
})

test('uses the documented real material and note routes with exact bodies', async () => {
  // Catches real-mode paths or request bodies drifting while the repository-backed adapter stays green.
  const routeNote = { ...makeNote({ id: 'note/1' }), versions: [], version: 1 }
  const get = vi.fn((path) => Promise.resolve({ path }))
  const post = vi.fn((path, body) => {
    if (path === '/api/material-uploads') {
      return Promise.resolve({ job: { ...body, updatedAt: body.createdAt, progress: 0, status: 'queued' } })
    }
    if (path.endsWith('/process')) {
      return Promise.resolve({ job: makeClassifiedUploadJob({ id: 'job/1' }) })
    }
    if (path.endsWith('/confirm')) {
      return Promise.resolve({
        job: makeClassifiedUploadJob({ id: 'job/1', status: 'completed' }),
        note: makeConfirmedNote('job/1'),
      })
    }
    if (path.endsWith('/cancel')) {
      return Promise.resolve({ job: makeUploadJob({ id: 'job/1', status: 'cancelled' }) })
    }
    if (path.startsWith('/api/notes/')) return Promise.resolve({ note: routeNote })
    return Promise.resolve({ path, body })
  })
  const patch = vi.fn(() => Promise.resolve({ note: routeNote }))
  vi.resetModules()
  vi.doMock('./client', () => ({
    ApiError: class ApiError extends Error {},
    http: { get, post, patch },
    isMockMode: false,
  }))

  try {
    const realApi = await import('./index')
    const metadata = makeUploadMetadata({ id: 'job/1' })
    const confirmation = { subject: 'A-Level Math' }
    const notePatch = { title: 'Edited' }
    const suggestionIds = ['suggestion-1']
    const signal = new AbortController().signal
    const changedAt = '2026-08-07T11:00:00.000Z'

    await realApi.listNotes()
    await realApi.createUploadJob(metadata, { signal })
    await realApi.processUploadJob('job/1', { signal })
    await realApi.confirmUploadJob('job/1', confirmation, { signal })
    await realApi.cancelUploadJob('job/1', { signal })
    await realApi.updateNote('note/1', notePatch, { changedAt, reason: 'title_edit' })
    await realApi.organizeNote('note/1', suggestionIds, { changedAt })
    await realApi.undoNote('note/1', { changedAt })

    expect(get).toHaveBeenCalledWith('/api/notes')
    expect(post).toHaveBeenNthCalledWith(1, '/api/material-uploads', metadata, { signal })
    expect(post).toHaveBeenNthCalledWith(2, '/api/material-uploads/job%2F1/process', undefined, { signal })
    expect(post).toHaveBeenNthCalledWith(3, '/api/material-uploads/job%2F1/confirm', confirmation, { signal })
    expect(post).toHaveBeenNthCalledWith(4, '/api/material-uploads/job%2F1/cancel', undefined, { signal })
    expect(patch).toHaveBeenCalledWith('/api/notes/note%2F1', {
      ...notePatch,
      changedAt,
      reason: 'title_edit',
    })
    expect(post).toHaveBeenNthCalledWith(5, '/api/notes/note%2F1/organize', { suggestionIds, changedAt })
    expect(post).toHaveBeenNthCalledWith(6, '/api/notes/note%2F1/undo', { changedAt })
  } finally {
    vi.doUnmock('./client')
    vi.resetModules()
  }
})

test('submitSession returns an ID and persists the session by session ID', async () => {
  // Catches a mock adapter mutation that reports a session ID but loses the session record.
  await resetMockState()
  const session = makeSession()

  await expect(submitSession(session)).resolves.toEqual({ sessionId: 's-new' })
  await expect(bootstrap()).resolves.toMatchObject({ sessions: { 's-new': session } })
})

test('reads task and bank exercise sets and rejects invalid or unknown identifiers', async () => {
  // Catches exercise reads that use the set key for task routes or silently return undefined.
  await resetMockState()

  const taskSet = await getExerciseSet('t1')
  expect(taskSet.taskId).toBe('t1')
  expect(taskSet.questions[0]).toMatchObject({ id: 'q1' })
  await expect(getBankExerciseSet('bq2')).resolves.toMatchObject({ questions: [{ id: 'bq2-q1' }] })
  await expect(getExerciseSet('missing')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
  await expect(getBankExerciseSet('missing')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
  await expect(getExerciseSet('   ')).rejects.toMatchObject({ status: 400, code: 'INVALID_INPUT' })
})

test('persists sessions and cycles deterministic variants atomically', async () => {
  // Catches variant generation that repeats one template, collides IDs, or saves only half the transaction.
  await resetMockState()
  const set = await getExerciseSet('t1')
  const session = makeSession({ sessionId: 's-variant', taskId: 't1' })

  await submitSession(session)
  const first = await generateVariant(set.questions[0].id)
  const second = await generateVariant(set.questions[0].id)
  const third = await generateVariant(set.questions[0].id)
  const data = await bootstrap()

  expect(data.sessions['s-variant']).toEqual(session)
  expect(first.exerciseSet.id).toBe('variant-q1-1')
  expect(second.exerciseSet.id).toBe('variant-q1-2')
  expect(third.exerciseSet.id).toBe('variant-q1-3')
  expect(new Set([first.task.id, second.task.id, third.task.id])).toHaveProperty('size', 3)
  expect(first.exerciseSet.questions[0].content).not.toBe(second.exerciseSet.questions[0].content)
  expect(third.exerciseSet.questions[0].content).toBe(first.exerciseSet.questions[0].content)
  for (const generated of [first, second, third]) {
    expect(data.exerciseSets[generated.exerciseSet.id]).toEqual(generated.exerciseSet)
    expect(data.tasks).toContainEqual(generated.task)
  }
})

test('chains variants through a different template while preserving source provenance', async () => {
  await resetMockState()
  const sourceSet = await getExerciseSet('t1')
  const first = await generateVariant(sourceSet.questions[0].id)
  const firstQuestion = first.exerciseSet.questions[0]

  const second = await generateVariant(firstQuestion.id)
  const secondQuestion = second.exerciseSet.questions[0]
  const data = await bootstrap()

  expect(secondQuestion.content).not.toBe(firstQuestion.content)
  expect(isCompleteVariantResult(second, firstQuestion.id)).toBe(true)
  expect(second.exerciseSet.sourceQuestionId).toBe(firstQuestion.id)
  expect(second.task.sourceQuestionId).toBe(firstQuestion.id)
  expect(secondQuestion.variantOf).toBe(firstQuestion.id)
  expect(data.exerciseSets[first.exerciseSet.id]).toEqual(first.exerciseSet)
  expect(data.exerciseSets[second.exerciseSet.id]).toEqual(second.exerciseSet)
  expect(data.tasks).toEqual(expect.arrayContaining([first.task, second.task]))
})

test('rejects a source with no distinct template without persisting a partial variant', async () => {
  await resetMockState()
  const sourceQuestion = (await getExerciseSet('t1')).questions[0]
  vi.resetModules()
  vi.doMock('../data/variantTemplates', () => ({
    VARIANT_TEMPLATES: {
      [sourceQuestion.topic]: [{
        ...structuredClone(sourceQuestion),
        content: `  \n${sourceQuestion.content.toUpperCase()}\t `,
      }],
    },
  }))

  try {
    const isolatedApi = await import('./index')
    await isolatedApi.resetMockState()
    const before = await isolatedApi.bootstrap()

    await expect(isolatedApi.generateVariant(sourceQuestion.id)).rejects.toMatchObject({
      name: 'ApiError',
      status: 400,
      code: 'INVALID_INPUT',
      message: `No distinct variant template is available for ${sourceQuestion.topic}`,
    })

    const after = await isolatedApi.bootstrap()
    expect(after.exerciseSets).toEqual(before.exerciseSets)
    expect(after.tasks).toEqual(before.tasks)
  } finally {
    vi.doUnmock('../data/variantTemplates')
    vi.resetModules()
  }
})

test('generates a variant from a bank question and rejects invalid or unknown sources', async () => {
  // Catches source lookup being limited to teacher task exercise sets.
  await resetMockState()

  await expect(generateVariant('bq2-q1')).resolves.toMatchObject({
    exerciseSet: { sourceQuestionId: 'bq2-q1', questions: [{ variantOf: 'bq2-q1' }] },
    task: { sourceQuestionId: 'bq2-q1', type: 'ai_recommended' },
  })
  await expect(generateVariant('missing')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
  await expect(generateVariant('')).rejects.toMatchObject({ status: 400, code: 'INVALID_INPUT' })
})

test('uses the documented real exercise routes and request bodies', async () => {
  // Catches the real adapter drifting from the backend route contract while mock mode stays green.
  const get = vi.fn((path) => Promise.resolve({ path }))
  const post = vi.fn((path, body) => Promise.resolve({ path, body }))
  vi.resetModules()
  vi.doMock('./client', () => ({
    ApiError: class ApiError extends Error {},
    http: { get, post, patch: vi.fn() },
    isMockMode: false,
  }))

  try {
    const realApi = await import('./index')
    const session = makeSession({ sessionId: 's-real' })
    await realApi.getExerciseSet('task/id')
    await realApi.getBankExerciseSet('bank/id')
    await realApi.submitSession(session)
    await realApi.generateVariant('question/id')

    expect(get).toHaveBeenNthCalledWith(1, '/api/exercise-sets/task%2Fid')
    expect(get).toHaveBeenNthCalledWith(2, '/api/bank/exercise/bank%2Fid')
    expect(post).toHaveBeenNthCalledWith(1, '/api/sessions', session)
    expect(post).toHaveBeenNthCalledWith(2, '/api/questions/question%2Fid/variant')
  } finally {
    vi.doUnmock('./client')
    vi.resetModules()
  }
})

test('accepts documented optional question metadata and rejects mistyped metadata', async () => {
  // Catches explanation, variant, and handwriting metadata bypassing boundary validation.
  await resetMockState()
  const question = makeSessionQuestion({
    variantOf: 'q-source',
    sourceQuestionId: 'q-source',
    understandingExplanation: 'Understand the derivative as a rate of change.',
    scoringExplanation: 'Award one mark for the derivative and one for substitution.',
    passageEvidence: 'The passage states the figure directly.',
    errorPattern: 'Avoid replacing an explicit statement with an inference.',
  })
  await expect(submitSession(makeSession({ sessionId: 's-metadata', questions: [question] }))).resolves.toEqual({ sessionId: 's-metadata' })

  const invalidQuestions = [
    makeSessionQuestion({ variantOf: 42 }),
    makeSessionQuestion({ understandingExplanation: false }),
    makeSessionQuestion({ passageEvidence: [] }),
    makeSessionQuestion({ result: { ...makeSessionQuestion().result, handwritingUsed: 'yes' } }),
  ]
  for (const [index, invalidQuestion] of invalidQuestions.entries()) {
    await expect(submitSession(makeSession({ sessionId: `bad-${index}`, questions: [invalidQuestion] })))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' })
  }
})

test.each(['expression', 'habit'])('accepts the documented %s session error type', async (errorType) => {
  // Catches the session boundary lagging behind the seven-type diagnostic contract.
  await resetMockState()
  const question = makeSessionQuestion({ id: `q-${errorType}`, errorType })

  await expect(submitSession(makeSession({ sessionId: `s-${errorType}`, questions: [question] })))
    .resolves.toEqual({ sessionId: `s-${errorType}` })
})

test('updateSettings returns and persists the merged settings', async () => {
  // Catches a mock adapter mutation that acknowledges settings changes without merging them into storage.
  await resetMockState()

  await expect(updateSettings({ tone: 80 })).resolves.toMatchObject({ settings: { tone: 80, dailyGoalHours: 4 } })
  await expect(bootstrap()).resolves.toMatchObject({ settings: { tone: 80, dailyGoalHours: 4 } })
})

test.each([
  ['task updater', () => completeTask('missing')],
  ['error updater', () => markErrorMastered('missing')],
  ['note updater', () => updateNote('missing', { title: 'No target' })],
])('%s rejects an unknown target with a typed not-found error', async (_, command) => {
  // Catches mock update commands silently resolving `{ entity: undefined }` for missing IDs.
  await resetMockState()

  await expect(command()).rejects.toMatchObject({
    name: 'ApiError', status: 404, code: 'NOT_FOUND',
  })
})

test('createTask rejects invalid and duplicate entities without changing stored tasks', async () => {
  // Catches mock creates accepting missing IDs or appending an existing entity twice.
  await resetMockState()
  const before = (await bootstrap()).tasks

  await expect(createTask({ title: 'Missing id' })).rejects.toMatchObject({ name: 'ApiError', code: 'INVALID_INPUT' })
  await expect(createTask({ ...before[0] })).rejects.toMatchObject({ name: 'ApiError', code: 'DUPLICATE_ID' })
  await expect(bootstrap()).resolves.toMatchObject({ tasks: before })
})

test('createNote and submitSession reject duplicate or invalid entities', async () => {
  // Catches non-task creator families accepting duplicate IDs or malformed payloads.
  await resetMockState()
  await expect(createNote({ title: 'Missing id' })).rejects.toMatchObject({ name: 'ApiError', code: 'INVALID_NOTE' })
  await expect(createNote(makeNote({ id: 'n1', title: 'Duplicate' }))).rejects.toMatchObject({ name: 'ApiError', code: 'DUPLICATE_ID' })
  await expect(submitSession({ score: 10 })).rejects.toMatchObject({ name: 'ApiError', code: 'INVALID_INPUT' })

  const session = makeSession({ sessionId: 's-duplicate' })
  await submitSession(session)
  await expect(submitSession(session)).rejects.toMatchObject({ name: 'ApiError', code: 'DUPLICATE_ID' })
})

test('addErrors deduplicates a submitted batch and persisted question IDs', async () => {
  // Catches batch duplicates being added twice or persisted dedupe returning a phantom success.
  await resetMockState()
  const first = makeError({ id: 'e-batch-1', questionId: 'q-batch' })
  const duplicate = makeError({
    id: 'e-batch-2',
    questionId: 'q-batch',
    occurrences: first.occurrences,
    occurrenceKeys: first.occurrenceKeys,
    occurrenceRecords: first.occurrenceRecords,
  })

  const firstResult = await addErrors([first, duplicate])
  const retryResult = await addErrors([{ ...duplicate, id: 'e-batch-3' }])
  const canonical = expect.objectContaining({
    id: first.id,
    questionId: first.questionId,
    repeatCount: 1,
    occurrenceKeys: first.occurrenceKeys,
  })

  expect(firstResult.errors.filter((error) => error.questionId === 'q-batch')).toEqual([canonical])
  expect(retryResult.errors.filter((error) => error.questionId === 'q-batch')).toEqual([canonical])
  expect((await bootstrap()).errors.filter((error) => error.questionId === 'q-batch')).toEqual([canonical])
})

test('addErrors rejects malformed items with a typed error', async () => {
  // Catches malformed batch entities reaching repository state and later crashing consumers.
  await resetMockState()

  await expect(addErrors([{ id: '', questionId: 'q-bad' }])).rejects.toMatchObject({
    name: 'ApiError', code: 'INVALID_INPUT',
  })
})

test('addErrors rejects duplicate entity IDs without changing persisted errors', async () => {
  // Catches distinct questions sharing an entity ID and corrupting the seed-derived ID invariant.
  await resetMockState()
  const before = (await bootstrap()).errors

  await expect(addErrors([
    makeError({ id: 'e-shared', questionId: 'q-one' }),
    makeError({ id: 'e-shared', questionId: 'q-two' }),
  ])).rejects.toMatchObject({ name: 'ApiError', code: 'DUPLICATE_ID' })
  await expect(addErrors([makeError({ id: before[0].id, questionId: 'q-new-id-collision' })])).rejects.toMatchObject({
    name: 'ApiError', code: 'DUPLICATE_ID',
  })
  expect((await bootstrap()).errors).toEqual(before)
})

test('createTask and createNote reject incomplete or mistyped documented entities without changing state', async () => {
  // Catches create validation stopping at a nonempty ID instead of enforcing the documented entity contract.
  await resetMockState()
  const before = await bootstrap()

  await expect(createTask({ id: 'task-id-only' })).rejects.toMatchObject({ name: 'ApiError', code: 'INVALID_INPUT' })
  await expect(createTask(makeTask({ id: 'task-bad-type', estimatedMinutes: '15' }))).rejects.toMatchObject({ name: 'ApiError', code: 'INVALID_INPUT' })
  await expect(createNote({ id: 'note-id-only' })).rejects.toMatchObject({ name: 'ApiError', code: 'INVALID_NOTE' })
  await expect(createNote(makeNote({ id: 'note-bad-type', content: 'plain text' }))).rejects.toMatchObject({ name: 'ApiError', code: 'INVALID_NOTE' })

  const after = await bootstrap()
  expect(after.tasks).toEqual(before.tasks)
  expect(after.notes).toEqual(before.notes)
})

test('updateNote rejects ID replacement and mistyped fields without changing the stored note', async () => {
  // Catches arbitrary shallow patches replacing identity or corrupting a documented field type.
  await resetMockState()
  const before = (await bootstrap()).notes

  await expect(updateNote('n1', { id: 'n2', title: 'Duplicate identity' })).rejects.toMatchObject({
    name: 'ApiError', code: 'INVALID_NOTE_PATCH',
  })
  await expect(updateNote('n1', { tags: 'organized' })).rejects.toMatchObject({
    name: 'ApiError', code: 'INVALID_NOTE_PATCH',
  })
  expect((await bootstrap()).notes).toEqual(before)
})

test('updateSettings rejects unsupported, out-of-range, and mistyped fields without changing settings', async () => {
  // Catches settings accepting arbitrary keys and values through an unchecked object merge.
  await resetMockState()
  const before = (await bootstrap()).settings
  const invalidPatches = [
    { tone: 'strict' },
    { tone: 101 },
    { dailyGoalHours: 0 },
    { reminderTask: 'yes' },
    { unknownSetting: true },
  ]

  for (const patch of invalidPatches) {
    await expect(updateSettings(patch)).rejects.toMatchObject({ name: 'ApiError', code: 'INVALID_INPUT' })
  }
  expect((await bootstrap()).settings).toEqual(before)
})

test('session and error commands reject incomplete critical shapes without changing state', async () => {
  // Catches session/error validation accepting ID-only records and incomplete redo attempts.
  await resetMockState()
  const before = await bootstrap()

  await expect(submitSession({ sessionId: 'session-id-only' })).rejects.toMatchObject({ name: 'ApiError', code: 'INVALID_INPUT' })
  await expect(addErrors([{ id: 'error-id-only', questionId: 'question-id-only' }])).rejects.toMatchObject({ name: 'ApiError', code: 'INVALID_INPUT' })
  await expect(submitRedo('e1', { isCorrect: true })).rejects.toMatchObject({ name: 'ApiError', code: 'INVALID_INPUT' })

  const after = await bootstrap()
  expect(after.sessions).toEqual(before.sessions)
  expect(after.errors).toEqual(before.errors)
})

test('computes a cloned summary from the exact persisted session and rejects unknown identifiers', async () => {
  // Catches summaries being derived from seed data, a different session, or a caller-mutable cached object.
  await resetMockState()
  const session = makeSession({
    sessionId: 'summary/session',
    questions: [
      makeSessionQuestion(),
      makeSessionQuestion({
        id: 'q-summary-wrong',
        topic: 'Calculus',
        errorType: 'calculation',
        result: {
          status: 'wrong',
          attempts: [{ answer: '41', submittedAt: '2026-08-06T12:00:00.000Z', isCorrect: false }],
          hintsUsed: 2,
          solvedAtHintLevel: null,
        },
      }),
    ],
  })
  await submitSession(session)

  const summary = await getSessionSummary('summary/session')
  expect(summary).toMatchObject({
    accuracy: 50,
    correctCount: 1,
    wrongCount: 1,
    errorDistribution: { calculation: 1 },
    wrongQuestions: [expect.objectContaining({ id: 'q-summary-wrong' })],
  })
  summary.wrongQuestions[0].id = 'caller-mutation'
  await expect(getSessionSummary('summary/session')).resolves.toMatchObject({
    wrongQuestions: [expect.objectContaining({ id: 'q-summary-wrong' })],
  })
  await expect(getSessionSummary('missing')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
  await expect(getSessionSummary('   ')).rejects.toMatchObject({ status: 400, code: 'INVALID_INPUT' })
})

test('upserts recurring errors idempotently by occurrence identity and preserves one canonical card ID', async () => {
  // Catches retrying the same session occurrence inflating recurrence or replacing the durable card identity.
  await resetMockState()
  const first = makeError({
    id: 'error-first',
    questionId: 'question-recurring',
    firstOccurredAt: '2026-08-01T10:00:00.000Z',
    lastOccurredAt: '2026-08-01T10:00:00.000Z',
    occurrences: ['2026-08-01T10:00:00.000Z'],
    occurrenceKeys: ['session:s-one:question:question-recurring'],
    occurrenceRecords: [{ key: 'session:s-one:question:question-recurring', occurredAt: '2026-08-01T10:00:00.000Z' }],
  })
  const repeated = makeError({
    id: 'error-retry-id',
    questionId: 'question-recurring',
    errorDescription: 'Second diagnosis',
    firstOccurredAt: '2026-08-06T10:00:00.000Z',
    lastOccurredAt: '2026-08-06T10:00:00.000Z',
    occurrences: ['2026-08-06T10:00:00.000Z'],
    occurrenceKeys: ['session:s-two:question:question-recurring'],
    occurrenceRecords: [{ key: 'session:s-two:question:question-recurring', occurredAt: '2026-08-06T10:00:00.000Z' }],
  })

  await upsertErrors([first])
  await upsertErrors([first])
  const { errors } = await upsertErrors([repeated])
  const merged = errors.find((item) => item.questionId === 'question-recurring')

  expect(merged).toMatchObject({
    id: 'error-first',
    repeatCount: 2,
    firstOccurredAt: '2026-08-01T10:00:00.000Z',
    lastOccurredAt: '2026-08-06T10:00:00.000Z',
    errorDescription: 'Second diagnosis',
    occurrenceKeys: [
      'session:s-one:question:question-recurring',
      'session:s-two:question:question-recurring',
    ],
  })
  expect((await bootstrap()).errors.filter((item) => item.questionId === 'question-recurring')).toEqual([merged])
})

test('rejects malformed or colliding error upserts atomically', async () => {
  // Catches a partially merged batch or duplicate entity ID corrupting a different question's identity.
  await resetMockState()
  const before = (await bootstrap()).errors

  await expect(upsertErrors([
    makeError({ id: 'valid-before-failure', questionId: 'q-valid-before-failure' }),
    makeError({ id: '', questionId: 'q-invalid' }),
  ])).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  await expect(upsertErrors([
    makeError({ id: before[0].id, questionId: 'different-question' }),
  ])).rejects.toMatchObject({ code: 'DUPLICATE_ID' })

  expect((await bootstrap()).errors).toEqual(before)
})

const strictOccurrenceCases = [
  ['missing occurrence keys', { occurrenceKeys: undefined }],
  ['missing occurrence records', { occurrenceRecords: undefined }],
  ['repeat count above the unique identity count', { repeatCount: 2 }],
  ['repeat count below the unique identity count', {
    occurrenceKeys: ['occurrence-a', 'occurrence-b'],
    occurrenceRecords: [
      { key: 'occurrence-a', occurredAt: '2026-08-05' },
      { key: 'occurrence-b', occurredAt: '2026-08-06' },
    ],
    repeatCount: 1,
  }],
  ['a forged legacy aggregate marker', { hasIncompleteOccurrenceHistory: true }],
]

const errorBatchWriters = [
  ['addErrors', addErrors],
  ['upsertErrors', upsertErrors],
]

test.each(errorBatchWriters.flatMap(([writerName, write]) => (
  strictOccurrenceCases.map(([caseName, patch]) => [writerName, caseName, write, patch])
)))('%s rejects an untrusted occurrence aggregate atomically: %s', async (_, __, write, patch) => {
  // Catches incoming cards claiming recurrence totals that cannot be derived from stable identities.
  await resetMockState()
  const before = (await bootstrap()).errors
  const validBeforeFailure = makeError({
    id: 'strict-identity-valid',
    questionId: 'strict-identity-valid-question',
  })
  const invalid = makeError({
    id: 'strict-identity-invalid',
    questionId: 'strict-identity-invalid-question',
    ...patch,
  })

  await expect(write([validBeforeFailure, invalid]))
    .rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect((await bootstrap()).errors).toEqual(before)
})

test.each(errorBatchWriters.flatMap(([writerName, write]) => ([
  [writerName, 'a forged mastered status', write, { status: 'mastered' }],
  [writerName, 'a fake correct redo', write, {
    redoHistory: [{ attemptedAt: '2026-08-06', answer: '2x', isCorrect: true, timeSpent: 10 }],
  }],
  [writerName, 'a fake verification audit', write, {
    verificationVariantId: 'forged-variant',
    variantVerifiedAt: '2026-08-07',
    variantVerification: { variantId: 'forged-variant', isCorrect: true, verifiedAt: '2026-08-07' },
  }],
])))('%s rejects fresh recurrence evidence containing %s atomically', async (_, __, write, patch) => {
  // Catches lifecycle evidence being raw-persisted or silently sanitized instead of rejected at the boundary.
  await resetMockState()
  const before = (await bootstrap()).errors
  const validBeforeFailure = makeError({
    id: 'fresh-lifecycle-valid',
    questionId: 'fresh-lifecycle-valid-question',
  })
  const forged = makeError({
    id: 'fresh-lifecycle-forged',
    questionId: 'fresh-lifecycle-forged-question',
    ...patch,
  })

  await expect(write([validBeforeFailure, forged]))
    .rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect((await bootstrap()).errors).toEqual(before)
})

test.each(errorBatchWriters)('%s snapshots validated recurrence evidence before the async write', async (_, write) => {
  // Catches caller mutation during repository latency bypassing validation of lifecycle and identities.
  await resetMockState()
  const item = makeError({
    id: 'snapshot-error',
    questionId: 'snapshot-question',
  })
  const originalOccurrenceKeys = [...item.occurrenceKeys]
  const batch = [item]

  const operation = write(batch)
  item.status = 'mastered'
  item.redoHistory.push({ attemptedAt: '2026-08-07', answer: '2x', isCorrect: true, timeSpent: 10 })
  item.verificationVariantId = 'forged-variant'
  item.variantVerifiedAt = '2026-08-08'
  item.variantVerification = { variantId: 'forged-variant', isCorrect: true, verifiedAt: '2026-08-08' }
  item.occurrences.push('2026-08-07')
  item.occurrenceKeys.push('forged-occurrence')
  item.occurrenceRecords.push({ key: 'forged-occurrence', occurredAt: '2026-08-07' })
  item.repeatCount = 2
  batch.push(makeError({ id: 'late-pushed-error', questionId: 'late-pushed-question' }))

  const { errors } = await operation
  const stored = errors.find((error) => error.id === 'snapshot-error')
  expect(stored).toMatchObject({
    status: 'pending_review',
    redoHistory: [],
    verificationVariantId: null,
    variantVerifiedAt: null,
    variantVerification: null,
    occurrenceKeys: originalOccurrenceKeys,
    repeatCount: 1,
  })
  expect(errors.some((error) => error.id === 'late-pushed-error')).toBe(false)
})

test('rejects incoming legacy aggregates but safely migrates an already persisted aggregate', async () => {
  await resetMockState()
  const before = (await bootstrap()).errors
  const legacy = makeError({
    id: 'legacy-add-error',
    questionId: 'legacy-add-question',
    firstOccurredAt: '2026-08-01',
    lastOccurredAt: '2026-08-01',
    occurrences: undefined,
    occurrenceKeys: undefined,
    occurrenceRecords: undefined,
    hasIncompleteOccurrenceHistory: true,
    repeatCount: 4,
  })

  await expect(addErrors([legacy])).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect((await bootstrap()).errors).toEqual(before)

  mutateStoredState((state) => { state.errors = [legacy] })
  await expect(bootstrap()).resolves.toMatchObject({
    errors: [expect.objectContaining({
      id: legacy.id,
      repeatCount: 4,
      hasIncompleteOccurrenceHistory: true,
    })],
  })

  const fresh = makeError({
    id: 'fresh-after-legacy',
    questionId: legacy.questionId,
    firstOccurredAt: '2026-08-06',
    lastOccurredAt: '2026-08-06',
  })
  const { errors } = await upsertErrors([fresh])
  expect(errors).toEqual([
    expect.objectContaining({
      id: legacy.id,
      questionId: legacy.questionId,
      repeatCount: 5,
      hasIncompleteOccurrenceHistory: true,
      occurrenceKeys: expect.arrayContaining(fresh.occurrenceKeys),
    }),
  ])
})

test('persists the redo, scheduled variant, correct verification, and guarded mastery as one provenance chain', async () => {
  // Catches lifecycle transitions that save only a task/set/error fragment or accept an unrelated verification.
  await resetMockState()
  const attempt = { attemptedAt: '2026-08-06T10:00:00.000Z', answer: '5', isCorrect: true, timeSpent: 45 }
  await expect(submitRedo('e1', attempt)).resolves.toMatchObject({
    error: { id: 'e1', status: 'verification_due', redoHistory: [expect.objectContaining(attempt)] },
  })

  const scheduled = await scheduleErrorVariant('e1')
  expect(scheduled).toMatchObject({
    error: { id: 'e1', questionId: 'q-err-1', status: 'verification_due', verificationVariantId: 'variant-q-err-1-1' },
    exerciseSet: {
      id: 'variant-q-err-1-1',
      sourceQuestionId: 'q-err-1',
      questions: [expect.objectContaining({ variantOf: 'q-err-1' })],
    },
    task: {
      id: 'task-variant-q-err-1-1',
      exerciseSetId: 'variant-q-err-1-1',
      sourceQuestionId: 'q-err-1',
      verificationForErrorId: 'e1',
    },
  })
  const afterSchedule = await bootstrap()
  expect(afterSchedule.exerciseSets[scheduled.exerciseSet.id]).toEqual(scheduled.exerciseSet)
  expect(afterSchedule.tasks).toContainEqual(scheduled.task)
  expect(afterSchedule.errors.find((item) => item.id === 'e1')).toEqual(scheduled.error)

  await expect(verifyErrorVariant('e1', {
    variantId: scheduled.exerciseSet.id,
    isCorrect: true,
    verifiedAt: '2026-08-06T11:00:00.000Z',
  })).resolves.toMatchObject({
    error: {
      id: 'e1',
      status: 'verification_due',
      variantVerifiedAt: '2026-08-06T11:00:00.000Z',
      variantVerification: { variantId: scheduled.exerciseSet.id, isCorrect: true },
    },
  })
  await expect(markErrorMastered('e1')).resolves.toMatchObject({ error: { id: 'e1', status: 'mastered' } })
  await expect(bootstrap()).resolves.toMatchObject({
    errors: expect.arrayContaining([expect.objectContaining({ id: 'e1', status: 'mastered' })]),
  })
})

test('rejects mastery and mismatched verification without changing persisted lifecycle evidence', async () => {
  // Catches bypassing the independent-variant gate or accepting a forged variant ID.
  await resetMockState()
  await expect(markErrorMastered('e1')).rejects.toMatchObject({
    status: 409,
    code: 'MASTERY_GATE_NOT_MET',
    message: 'Complete the independent variant before marking this mastered',
  })
  await submitRedo('e1', { attemptedAt: '2026-08-06T10:00:00.000Z', answer: '5', isCorrect: true, timeSpent: 45 })
  const scheduled = await scheduleErrorVariant('e1')
  const before = (await bootstrap()).errors.find((item) => item.id === 'e1')

  await expect(verifyErrorVariant('e1', {
    variantId: 'variant-for-another-error',
    isCorrect: true,
    verifiedAt: '2026-08-06T11:00:00.000Z',
  })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect((await bootstrap()).errors.find((item) => item.id === 'e1')).toEqual(before)
  expect(scheduled.error.verificationVariantId).toBe(scheduled.exerciseSet.id)
})

test('rejects verification when the persisted variant task no longer proves the exact error provenance', async () => {
  // Catches trusting only the caller's variant ID after the durable task/error relationship was corrupted.
  await resetMockState()
  await submitRedo('e1', { attemptedAt: '2026-08-06T10:00:00.000Z', answer: '5', isCorrect: true, timeSpent: 45 })
  const scheduled = await scheduleErrorVariant('e1')
  const envelope = JSON.parse(localStorage.getItem('nome-ai.student-state.v1'))
  envelope.data.tasks = envelope.data.tasks.map((task) => (
    task.id === scheduled.task.id ? { ...task, verificationForErrorId: 'another-error' } : task
  ))
  localStorage.setItem('nome-ai.student-state.v1', JSON.stringify(envelope))
  const before = (await bootstrap()).errors.find((item) => item.id === 'e1')

  await expect(verifyErrorVariant('e1', {
    variantId: scheduled.exerciseSet.id,
    isCorrect: true,
    verifiedAt: '2026-08-06T11:00:00.000Z',
  })).rejects.toMatchObject({ code: 'INVALID_INPUT' })

  expect((await bootstrap()).errors.find((item) => item.id === 'e1')).toEqual(before)
})

test('rejects malformed verification evidence with a typed validation error', async () => {
  // Catches null or partial audit evidence reaching the transition helper and throwing an untyped runtime error.
  await resetMockState()

  await expect(verifyErrorVariant('e1', null)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  await expect(verifyErrorVariant('e1', { variantId: 'v1', isCorrect: true })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
})

test('rejects invalid, missing, or out-of-order lifecycle targets without partial task/set writes', async () => {
  // Catches target validation happening after a generated variant has already been persisted.
  await resetMockState()
  const before = await bootstrap()

  await expect(scheduleErrorVariant('missing')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  await expect(scheduleErrorVariant('e1')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  await expect(submitRedo('missing', { attemptedAt: '2026-08-06', answer: 'x', isCorrect: true, timeSpent: 1 }))
    .rejects.toMatchObject({ code: 'NOT_FOUND' })
  await expect(verifyErrorVariant('missing', { variantId: 'v1', isCorrect: true, verifiedAt: '2026-08-06' }))
    .rejects.toMatchObject({ code: 'NOT_FOUND' })

  const after = await bootstrap()
  expect(after.tasks).toEqual(before.tasks)
  expect(after.exerciseSets).toEqual(before.exerciseSets)
  expect(after.errors).toEqual(before.errors)
})

test('uses the documented real diagnosis routes and request bodies', async () => {
  // Catches the real adapter drifting while equivalent mock-mode lifecycle tests remain green.
  const get = vi.fn((path) => Promise.resolve({ path }))
  const post = vi.fn((path, body) => Promise.resolve({ path, body }))
  const patch = vi.fn((path, body) => Promise.resolve({ path, body }))
  vi.resetModules()
  vi.doMock('./client', () => ({
    ApiError: class ApiError extends Error {},
    http: { get, post, patch },
    isMockMode: false,
  }))

  try {
    const realApi = await import('./index')
    const items = [makeError()]
    const attempt = { attemptedAt: '2026-08-06', answer: '2x', isCorrect: true, timeSpent: 12 }
    const verification = { variantId: 'variant/1', isCorrect: true, verifiedAt: '2026-08-07' }
    await realApi.getSessionSummary('session/id')
    await realApi.upsertErrors(items)
    await realApi.submitRedo('error/id', attempt)
    await realApi.scheduleErrorVariant('error/id')
    await realApi.verifyErrorVariant('error/id', verification)
    await realApi.markErrorMastered('error/id')

    expect(get).toHaveBeenCalledWith('/api/summary/session%2Fid')
    expect(post).toHaveBeenNthCalledWith(1, '/api/errors/batch', { items })
    expect(post).toHaveBeenNthCalledWith(2, '/api/errors/error%2Fid/redo', attempt)
    expect(post).toHaveBeenNthCalledWith(3, '/api/errors/error%2Fid/variant')
    expect(post).toHaveBeenNthCalledWith(4, '/api/errors/error%2Fid/verification', verification)
    expect(patch).toHaveBeenCalledWith('/api/errors/error%2Fid', { status: 'mastered' })
  } finally {
    vi.doUnmock('./client')
    vi.resetModules()
  }
})

test.each([
  ['set id differs from its persisted key', (state, scheduled) => {
    state.exerciseSets[scheduled.exerciseSet.id].id = 'tampered-set-id'
  }],
  ['set taskId is empty', (state, scheduled) => {
    state.exerciseSets[scheduled.exerciseSet.id].taskId = ''
  }],
  ['set taskId points to a different task', (state, scheduled) => {
    state.exerciseSets[scheduled.exerciseSet.id].taskId = 't1'
  }],
  ['set taskId identifies duplicate tasks', (state, scheduled) => {
    state.tasks.push(structuredClone(scheduled.task))
  }],
  ['linked task exerciseSetId differs', (state, scheduled) => {
    state.tasks = state.tasks.map((task) => (task.id === scheduled.task.id
      ? { ...task, exerciseSetId: 'another-set' }
      : task))
  }],
  ['linked task source differs', (state, scheduled) => {
    state.tasks = state.tasks.map((task) => (task.id === scheduled.task.id
      ? { ...task, sourceQuestionId: 'another-question' }
      : task))
  }],
  ['linked task error differs', (state, scheduled) => {
    state.tasks = state.tasks.map((task) => (task.id === scheduled.task.id
      ? { ...task, verificationForErrorId: 'another-error' }
      : task))
  }],
  ['generated set has no question', (state, scheduled) => {
    state.exerciseSets[scheduled.exerciseSet.id].questions = []
  }],
  ['generated question source differs', (state, scheduled) => {
    state.exerciseSets[scheduled.exerciseSet.id].questions[0].variantOf = 'another-question'
  }],
])('rejects verification atomically when the persisted provenance chain is broken: %s', async (_, tamper) => {
  // Catches partial provenance checks accepting a task/set that is merely adjacent to the linked IDs.
  const scheduled = await prepareScheduledError()
  mutateStoredState((state) => tamper(state, scheduled))
  const before = await bootstrap()

  await expect(verifyErrorVariant('e1', {
    variantId: scheduled.exerciseSet.id,
    isCorrect: true,
    verifiedAt: '2026-08-06T11:00:00.000Z',
  })).rejects.toMatchObject({ code: 'INVALID_INPUT' })

  expect((await bootstrap()).errors).toEqual(before.errors)
})

test('maps malformed and out-of-order redo evidence to typed validation errors without mutation', async () => {
  // Catches domain TypeError/RedoChronologyError escaping the API boundary or saving a rejected attempt.
  await resetMockState()
  const seedErrors = (await bootstrap()).errors

  await expect(submitRedo('e1', {
    attemptedAt: '2026-02-30',
    answer: '5',
    isCorrect: true,
    timeSpent: 10,
  })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect((await bootstrap()).errors).toEqual(seedErrors)

  const first = {
    attemptedAt: '2026-08-06T10:00:00.000Z',
    answer: '5',
    isCorrect: true,
    timeSpent: 10,
  }
  await submitRedo('e1', first)
  const beforeReplay = (await bootstrap()).errors
  await expect(submitRedo('e1', { ...first, answer: 'replayed' })).rejects.toMatchObject({
    code: 'INVALID_INPUT',
  })
  expect((await bootstrap()).errors).toEqual(beforeReplay)
})

test('rejects exact verification replay and an equal-time conflict without changing audit state', async () => {
  // Catches a no-op clone from recordVariantVerification being mistaken for an applied transition.
  const scheduled = await prepareScheduledError()
  const accepted = {
    variantId: scheduled.exerciseSet.id,
    isCorrect: true,
    verifiedAt: '2026-08-06T11:00:00.000Z',
  }
  await verifyErrorVariant('e1', accepted)
  const beforeReplay = (await bootstrap()).errors

  await expect(verifyErrorVariant('e1', accepted)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect((await bootstrap()).errors).toEqual(beforeReplay)

  await expect(verifyErrorVariant('e1', { ...accepted, isCorrect: false })).rejects.toMatchObject({
    code: 'INVALID_INPUT',
  })
  expect((await bootstrap()).errors).toEqual(beforeReplay)
})

test.each([
  ['unsupported question type', { type: 'essay' }],
  ['fractional difficulty', { difficulty: 2.5 }],
  ['out-of-range difficulty', { difficulty: 6 }],
  ['zero repeat count', { repeatCount: 0 }],
  ['fractional repeat count', { repeatCount: 1.5 }],
  ['fractional choice index', { options: ['A', 'B'], correctIndex: 0.5 }],
  ['out-of-range choice index', { options: ['A', 'B'], correctIndex: 2 }],
  ['fractional hint dependency', { hintDependency: 1.5 }],
  ['invalid first occurrence', { firstOccurredAt: '2026-02-30' }],
  ['invalid last occurrence', { lastOccurredAt: 'not-a-date' }],
  ['invalid occurrence timestamp', { occurrences: ['2026-08-40'] }],
  ['blank occurrence identity', { occurrenceKeys: [''] }],
  ['duplicate occurrence identities', { occurrenceKeys: ['occurrence-1', 'occurrence-1'] }],
  ['invalid occurrence record timestamp', {
    occurrenceKeys: ['occurrence-1'],
    occurrenceRecords: [{ key: 'occurrence-1', occurredAt: 'tomorrow' }],
  }],
  ['mismatched occurrence record identity', {
    occurrenceKeys: ['occurrence-1'],
    occurrenceRecords: [{ key: 'occurrence-2', occurredAt: '2026-08-06' }],
  }],
  ['incomplete redo evidence', { redoHistory: [{ attemptedAt: '2026-08-06', isCorrect: true }] }],
  ['invalid redo timestamp', {
    redoHistory: [{ attemptedAt: '2026-13-01', answer: '5', isCorrect: true, timeSpent: 10 }],
  }],
  ['invalid variant verification timestamp', {
    verificationVariantId: 'variant-1',
    variantVerifiedAt: 'not-a-date',
    variantVerification: { variantId: 'variant-1', isCorrect: true, verifiedAt: 'not-a-date' },
  }],
  ['mismatched variant verification id', {
    verificationVariantId: 'variant-1',
    variantVerifiedAt: '2026-08-07',
    variantVerification: { variantId: 'variant-2', isCorrect: true, verifiedAt: '2026-08-07' },
  }],
  ['non-record mark scheme point', { markSchemePoints: ['M1'] }],
  ['mistyped passage evidence', { passageEvidence: [42] }],
])('rejects an invalid extended ErrorItem atomically: %s', async (_, patch) => {
  // Catches a loose boundary admitting shapes that chronology, rendering, or persistence cannot trust.
  await resetMockState()
  const before = (await bootstrap()).errors
  const item = makeError({
    id: 'strict-error',
    questionId: 'strict-question',
    ...patch,
  })

  await expect(upsertErrors([item])).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect((await bootstrap()).errors).toEqual(before)
})

test.each(['expression', 'habit'])('upserts a valid %s error card under the seven-type contract', async (errorType) => {
  await resetMockState()
  const item = makeError({
    id: `error-${errorType}`,
    questionId: `question-${errorType}`,
    errorType,
    type: null,
    difficulty: null,
    occurrences: ['2026-08-06'],
    occurrenceKeys: [`session:s-${errorType}:question:question-${errorType}`],
    occurrenceRecords: [{
      key: `session:s-${errorType}:question:question-${errorType}`,
      occurredAt: '2026-08-06',
    }],
    markSchemePoints: [{ phrase: 'State the required evidence' }],
    passageEvidence: ['The passage states the evidence.'],
  })

  await expect(upsertErrors([item])).resolves.toMatchObject({
    errors: expect.arrayContaining([expect.objectContaining({ id: item.id, errorType })]),
  })
})

test('validates the optional verificationForErrorId task field', async () => {
  await resetMockState()
  const validTask = makeTask({ id: 'task-verification', verificationForErrorId: 'error-1' })
  await expect(createTask(validTask)).resolves.toEqual({ task: validTask })

  for (const [index, verificationForErrorId] of ['', '   ', null, 42].entries()) {
    await expect(createTask(makeTask({
      id: `task-invalid-verification-${index}`,
      verificationForErrorId,
    }))).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  }
})
