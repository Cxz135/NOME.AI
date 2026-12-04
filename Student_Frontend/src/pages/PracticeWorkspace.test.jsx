import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, test, vi } from 'vitest'
import fixedHints from '../../../docs/agent-kernel/fixed-hints-20.candidate.json'
import App from '../App'
import { http } from '../api/client'

vi.mock('../api/client', async importOriginal => ({
  ...await importOriginal(),
  isMockMode: false,
  http: { get: vi.fn(), post: vi.fn() },
}))

const setId = 'electric-force-practice-v1'
const practiceId = 'practice-fixed-hint'
const title = '电场与电荷受力方向'
const practices = '/api/tutor/practices'
const practicePath = `${practices}/${practiceId}`
const practiceRoute = `/practice/${practiceId}`
const directory = { available: { setId, title, questionCount: 2 }, practices: [] }
const manifestVersion = 'frozen-manifest'
const questions = ['drill-ef-direction-02', 'q-9702-12-2010-mj-27'].map((id, index) => {
  const item = fixedHints.questions.find(question => question.questionId === id)
  return {
    number: index + 1, questionId: item.questionId, episodeId: `episode-${index + 1}`,
    contentVersion: `edition-${index + 1}`, title: item.sourceStem,
    difficulty: item.difficulty, attemptCount: 0, helpCount: 0, status: 'open',
  }
})
const draft = {
  practiceId, setId, title, manifestVersion, questions, status: 'open',
  createdAt: '2026-11-23T00:00:00Z', submittedAt: null,
  questionCount: 2, answeredCount: 0, settledCount: 0, submission: null,
}
const ready = {
  ...draft, answeredCount: 2, settledCount: 2,
  questions: questions.map((question, index) => ({
    ...question, attemptCount: 1, helpCount: index === 0 ? 1 : 0, status: 'settled',
  })),
}
const submittedAt = '2026-11-23T00:05:00Z'
const submitted = {
  ...ready,
  status: 'submitted',
  submittedAt,
  submission: {
    submittedAt, submissionVersion: 'receipt-v1',
    questions: ready.questions.map((question, index) => ({
      ...question, throughSeq: index === 0 ? 3 : 2, selectedIndex: index === 0 ? 0 : 1,
      verdict: index === 0 ? 'correct' : 'incorrect',
      assistance: index === 0 ? 'help_available' : 'none_recorded',
    })),
  },
}

function open(path) {
  return render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>)
}

beforeEach(() => {
  vi.resetAllMocks()
  localStorage.clear()
})

test('retries the same start command after a lost response and opens the server receipt', async () => {
  http.get.mockImplementation(async path => {
    if (path === practices) return directory
    if (path === practicePath) return draft
    throw new Error('Unexpected endpoint: ' + path)
  })
  http.post.mockRejectedValueOnce(new Error('Connection lost')).mockResolvedValueOnce(draft)
  const user = userEvent.setup()
  const first = open('/tasks')
  await user.click(await screen.findByRole('button', { name: '开始整套练习' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('结果尚未确认')
  const [path, body] = http.post.mock.calls[0]
  expect(path).toBe(practices)
  expect(body).toEqual({ setId, commandId: expect.any(String) })

  first.unmount()
  open('/tasks')
  await user.click(await screen.findByRole('button', { name: '重取练习' }))
  expect(await screen.findByRole('link', { name: '继续第 1 题' })).toHaveAttribute('href', '/tutor?episodeId=episode-1')
  expect(screen.getByRole('button', { name: '提交整套练习' })).toBeDisabled()
  expect(http.post.mock.calls[1]).toEqual([path, body])
})

test('recovers the final per-question outcomes after a lost submission response without posting again', async () => {
  http.get.mockResolvedValueOnce(ready).mockResolvedValueOnce(submitted)
  http.post.mockRejectedValueOnce(new Error('Connection lost'))
  const user = userEvent.setup()
  const first = open(practiceRoute)
  await user.click(await screen.findByRole('button', { name: '提交整套练习' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('结果尚未确认')
  expect(screen.getByRole('button', { name: '重取交卷结果' })).toBeEnabled()
  expect(http.post).toHaveBeenCalledWith(practicePath + '/submit', { commandId: expect.any(String), manifestVersion })

  first.unmount()
  open(practiceRoute)
  expect(await screen.findByText('已交卷 · 最终答对 1 / 2 题')).toBeVisible()
  expect(screen.getByText('本次作答前已提供帮助')).toBeVisible()
  expect(screen.getByText('最后选择 B · 答错')).toBeVisible()
  expect(screen.getByRole('link', { name: '查看第 1 题摘要' })).toHaveAttribute('href', '/summary/episode-1')
  expect(screen.queryByRole('button', { name: '提交整套练习' })).not.toBeInTheDocument()
  expect(http.post).toHaveBeenCalledTimes(1)
})

test('ends a set question and returns to its server-provided parent', async () => {
  const episode = questions[0]
  const episodePath = `/api/tutor/episodes/${episode.episodeId}`
  http.get.mockImplementation(async path => {
    if (path === episodePath) return {
      episodeId: episode.episodeId, practiceId, practiceSetId: setId, seq: 1, status: 'open',
      question: { content: episode.title, difficulty: 1, availableHintLevels: [], options: ['Left', 'Right'] },
      actions: [{ seq: 1, event: { payload: { type: 'attempt.recorded', verdict: 'correct', selectedIndex: 0 } } }],
      operations: [],
    }
    if (path === '/api/tutor/catalog') return { questions: [] }
    if (path === practicePath) return {
      ...draft, answeredCount: 1, settledCount: 1,
      questions: [ready.questions[0], draft.questions[1]],
    }
    throw new Error('Unexpected endpoint: ' + path)
  })
  http.post.mockResolvedValue({ episodeId: episode.episodeId, status: 'settled', seq: 2 })
  const user = userEvent.setup()
  open(`/tutor?episodeId=${episode.episodeId}`)
  await user.click(await screen.findByRole('button', { name: '结束本题并返回套题' }))
  expect(await screen.findByRole('link', { name: '继续第 2 题' })).toHaveAttribute('href', '/tutor?episodeId=episode-2')
  expect(screen.getByText('已答 1 / 2 题 · 已结束 1 / 2 题')).toBeVisible()
  expect(http.post).toHaveBeenCalledTimes(1)
})
