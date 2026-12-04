import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, test, vi } from 'vitest'
import App from '../App'
import { http } from '../api/client'
import candidates from '../../../docs/agent-kernel/fixed-hints-20.candidate.json'

vi.mock('../api/client', async importOriginal => ({
  ...await importOriginal(),
  isMockMode: false,
  http: { get: vi.fn(), post: vi.fn() },
}))

const question = candidates.questions.find(item => item.questionId === 'q-9702-12-2010-mj-27')
const episode = {
  episodeId: 'fixed-hint-test',
  questionId: question.questionId,
  contentVersion: 'test-content-version',
  status: 'open',
  seq: 0,
  question: {
    content: question.sourceStem,
    difficulty: question.difficulty,
    options: ['Away from the observer', 'Towards the observer', 'Up', 'Down'],
    availableHintLevels: question.hints.map(hint => hint.level),
  },
  actions: [],
  operations: [],
}
const catalog = { questions: [{ id: question.questionId, title: question.sourceStem, difficulty: question.difficulty }] }
const episodePath = '/api/tutor/episodes/' + episode.episodeId
const release = {
  seq: 1,
  help: { ...question.hints[0], title: '提示 1' },
  event: { payload: { type: 'help.released', level: 1 } },
}

beforeEach(() => {
  vi.resetAllMocks()
})

function open(path = '/tutor?episodeId=' + episode.episodeId) {
  return render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>)
}

test('requests the next fixed hint as a learning command and restores the saved text on reload', async () => {
  let saved = episode
  const updated = { ...episode, seq: 1, actions: [release] }
  http.get.mockImplementation(async path => {
    if (path === '/api/tutor/catalog') return catalog
    if (path === episodePath) return saved
    if (path === '/api/learning/summary/' + episode.episodeId) {
      return { episode: updated, learning: { synchronized: false } }
    }
    throw new Error('Unexpected endpoint: ' + path)
  })
  http.post.mockImplementation(async () => {
    saved = updated
    return release
  })
  const user = userEvent.setup()
  const view = open()
  expect(await screen.findByText('中等')).toBeVisible()
  expect(screen.queryByText(release.help.content)).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '查看提示 2' })).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: '查看提示 1' }))
  expect(await screen.findByText(release.help.content)).toBeVisible()
  expect(screen.getByText('1 / 2 已查看')).toBeVisible()
  expect(http.post).toHaveBeenCalledTimes(1)
  expect(http.post).toHaveBeenCalledWith(episodePath + '/commands', {
    type: 'help', level: 1, expectedSeq: 0, contentVersion: episode.contentVersion,
    commandId: expect.any(String),
  })

  view.unmount()
  const reloaded = open()
  expect(await screen.findByText(release.help.content)).toBeVisible()
  expect(screen.queryByRole('button', { name: '查看提示 1' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: '查看提示 2' })).toBeEnabled()

  reloaded.unmount()
  open('/summary/' + episode.episodeId)
  expect(await screen.findByText(release.help.content)).toBeVisible()
  expect(http.post).toHaveBeenCalledTimes(1)
})

test('a question in free text goes to the QA entry separately from hints', async () => {
  http.get.mockImplementation(async path => path === '/api/tutor/catalog' ? catalog : episode)
  http.post.mockResolvedValue({})
  const user = userEvent.setup()
  open()
  const input = await screen.findByRole('textbox', { name: '说说你的思路，或提出问题' })
  await user.type(input, '为什么电子会偏转？')
  await user.click(screen.getByRole('button', { name: '发送给 Tutor' }))
  await waitFor(() => expect(input).toHaveValue(''))
  expect(http.post).toHaveBeenCalledTimes(1)
  expect(http.post).toHaveBeenCalledWith(episodePath + '/operations', expect.objectContaining({
    entry: 'qa', message: '为什么电子会偏转？',
  }))
})

test('a recommended prerequisite returns to its original target after the answer is saved', async () => {
  const target = 'determine-force-direction-from-field-lines'
  const state = { node_id: 'read-electric-field-line-direction', observations: [], hypotheses: [] }
  const saved = { ...episode, status: 'settled' }
  http.get.mockImplementation(async path => {
    if (path.startsWith('/api/tutor/catalog')) return catalog
    if (path === episodePath) return saved
    if (path === episodePath + '/state') return { synchronized: true, state }
    throw new Error('Unexpected endpoint: ' + path)
  })
  http.post.mockResolvedValue(saved)
  const user = userEvent.setup()
  open(`/tutor?questionId=${question.questionId}&returnNodeId=${target}`)
  await user.click(await screen.findByRole('button', { name: /开始练习/ }))
  expect(await screen.findByRole('link', { name: '查看学习路径' })).toHaveAttribute('href', '/learning-map?nodeId=' + target)
  expect(http.post).toHaveBeenCalledWith('/api/tutor/episodes', {
    commandId: expect.any(String), questionId: question.questionId,
  })
})

test('reveals solution and explanation only after settlement and submits QA on Enter', async () => {
  const settled = {
    ...episode,
    status: 'settled',
    readOnly: true,
    solution: {
      correctIndex: 1,
      correctLabel: 'B',
      correctOption: 'Towards the observer',
      keyPoint: '判断负电荷在电场中的受力方向',
      explanation: '负电荷满足 \\(F = qE\\)，因此受力方向与电场方向相反。',
    },
  }
  http.get.mockImplementation(async path => {
    if (path === '/api/tutor/catalog') return catalog
    if (path === episodePath) return settled
    if (path === episodePath + '/state') return { synchronized: true, state: { node_id: 'determine-electric-force-direction', observations: [], hypotheses: [] } }
    throw new Error('Unexpected endpoint: ' + path)
  })
  const view = open()
  expect(await screen.findByRole('heading', { name: '参考答案与解析' })).toBeVisible()
  expect(screen.getByText('正确答案：B')).toBeVisible()
  expect(screen.getByText(/考查要点：判断负电荷/)).toBeVisible()
  expect(screen.getByRole('link', { name: '去 Tutor Chat 深入追问' })).toHaveAttribute('href', expect.stringContaining('/chat?draft='))
  expect(view.container.querySelector('.katex')).not.toBeNull()
  view.unmount()

  // Open episode: no solution card, and Enter submits question in QA input.
  http.get.mockImplementation(async path => path === '/api/tutor/catalog' ? catalog : episode)
  http.post.mockResolvedValue({})
  const user = userEvent.setup()
  open()
  const input = await screen.findByRole('textbox', { name: '说说你的思路，或提出问题' })
  expect(screen.queryByRole('heading', { name: '参考答案与解析' })).not.toBeInTheDocument()
  await user.type(input, '为什么用左手定则不行？{Enter}')
  await waitFor(() => expect(http.post).toHaveBeenCalledWith(episodePath + '/operations', expect.objectContaining({
    entry: 'qa', message: '为什么用左手定则不行？',
  })))
})
