import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { expect, test, vi } from 'vitest'
import Notes from './Notes'
import { AppProvider } from '../store/AppStore'
import { createAppServices } from '../store/services'

function renderStudentNotes({ initialNotes = [], addNoteImpl } = {}) {
  const notes = structuredClone(initialNotes)
  let seq = 1
  const addNote = vi.fn(async (draft) => {
    if (addNoteImpl) return addNoteImpl(draft)
    const note = {
      ...draft,
      id: `note-created-${seq++}`,
      createdAt: '2026-12-03T10:00:00.000Z',
      updatedAt: '2026-12-03T10:00:00.000Z',
    }
    notes.unshift(note)
    return { note }
  })
  const services = createAppServices({
    apiClient: {
      getNotesWorkspace: vi.fn(async () => ({
        student: { id: 's1', name: 'Alex' },
        notes,
        noteFolders: [],
        uploadJobs: [],
        settings: { tone: 50, dailyGoalHours: 2, reminderTask: false, reminderErrorReview: false, reminderStudyTime: false },
      })),
      createNote: addNote,
      updateNote: vi.fn(async (id, patch) => {
        const current = notes.find((n) => n.id === id)
        const updated = { ...current, ...patch, version: (current.version || 1) + 1, updatedAt: '2026-12-03T10:05:00.000Z' }
        return { note: updated }
      }),
      undoNote: vi.fn(),
      organizeNote: vi.fn(),
    },
  })

  const view = render(
    <MemoryRouter initialEntries={['/notes']}>
      <AppProvider workspace="notes" services={services}>
        <Routes>
          <Route path="/notes/:id?" element={<Notes mode="student" />} />
        </Routes>
      </AppProvider>
    </MemoryRouter>,
  )
  return { view, addNote }
}

test('student notes workspace hides broken AI upload/folder controls and imports local Markdown with KaTeX preview', async () => {
  const { view, addNote } = renderStudentNotes()
  expect(await screen.findByRole('heading', { name: '我的笔记' })).toBeVisible()
  expect(screen.queryByRole('button', { name: /New folder/i })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /^Upload$/i })).not.toBeInTheDocument()

  const user = userEvent.setup()
  const fileInput = screen.getByLabelText('上传本地文本或 Markdown 笔记')
  const mdFile = new File(
    ['# 电场受力规律\n\n负电荷受力与电场方向相反：$F = qE$\n\n$$E = \\frac{F}{q}$$'],
    'electric-field.md',
    { type: 'text/markdown' },
  )
  await user.upload(fileInput, mdFile)

  await waitFor(() => expect(addNote).toHaveBeenCalledTimes(1))
  expect(addNote.mock.calls[0][0]).toMatchObject({
    title: 'electric-field',
    tags: ['本地导入'],
    source: 'typed',
    content: [
      { t: 'h', v: '电场受力规律' },
      { t: 'p', v: '负电荷受力与电场方向相反：$F = qE$' },
      { t: 'formula', v: 'E = \\frac{F}{q}' },
    ],
  })

  await user.click(await screen.findByRole('button', { name: '预览公式/排版' }))
  await waitFor(() => expect(view.container.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(2))
})
