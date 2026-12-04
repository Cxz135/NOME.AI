import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, test, vi } from 'vitest'
import App from '../App'
import { http } from '../api/client'

vi.mock('../api/client', async importOriginal => ({
  ...await importOriginal(),
  isMockMode: false,
  http: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))

const api = '/api/tutor/conversations'
const updatedAt = '2026-11-23T12:00:00Z'
const practiceId = 'practice-electric-force'
const submissionVersion = 'a'.repeat(64)
const attachQuery = `?practiceId=${practiceId}&submissionVersion=${submissionVersion}`
const attachment = {
  practiceId, submissionVersion, title: '电场与电荷受力方向', questionCount: 2, submittedAt: updatedAt,
}
const own = {
  conversationId: 'chat-one', title: '电子受力方向', updatedAt, attachments: [], turns: [],
}
const second = {
  conversationId: 'chat-two', title: '概念答疑', updatedAt, attachments: [], turns: [],
}
const ask = '为什么负电荷受力与电场相反？'

function open(url) {
  return render(<MemoryRouter initialEntries={[url]}><App /></MemoryRouter>)
}

beforeEach(() => {
  vi.resetAllMocks()
  sessionStorage.clear()
})

test('replays both command IDs when the first message response is lost after opening the conversation', async () => {
  const completed = {
    ...own, turns: [{
      id: 'turn-one', message: ask, status: 'completed',
      answer: { content: '负号会反转力的方向。', courseSources: [], practiceRefs: [] },
    }],
  }
  http.get.mockImplementation(async path => {
    if (path === api) return { conversations: [] }
    if (path === api + '/chat-one') return completed
    throw new Error('Unexpected endpoint: ' + path)
  })
  http.post
    .mockResolvedValueOnce(own)
    .mockRejectedValueOnce(new Error('Connection lost'))
    .mockResolvedValueOnce(own)
    .mockResolvedValueOnce(completed)
  const user = userEvent.setup()
  const mounted = open('/chat')
  await user.type(screen.getByRole('textbox', { name: '你的问题' }), ask)
  await user.click(screen.getByRole('button', { name: '发送给 Tutor' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('结果尚未确认')

  mounted.unmount()
  open('/chat')
  expect(screen.getByRole('textbox', { name: '你的问题' })).toHaveValue(ask)
  await user.click(screen.getByRole('button', { name: '重试送出' }))
  expect(await screen.findByText('负号会反转力的方向。')).toBeVisible()
  expect(http.post.mock.calls).toEqual([
    [api, { commandId: expect.any(String) }],
    [api + '/chat-one/turns', { commandId: expect.any(String), message: ask }],
    ...http.post.mock.calls.slice(0, 2),
  ])
})

test('selects an existing conversation and attaches only after confirmation', async () => {
  const attached = { ...own, attachments: [attachment] }
  let saved = own
  http.get.mockImplementation(async path => {
    if (path === api) return { conversations: [own, second] }
    if (path.endsWith('/chat-one')) return saved
    if (path.endsWith('/chat-two')) return second
    if (path.endsWith('/practices/' + practiceId)) return {
      ...attachment, status: 'submitted', submission: { submissionVersion },
    }
    throw new Error('Unexpected endpoint: ' + path)
  })
  http.post.mockImplementation(async () => {
    saved = attached
    return saved
  })

  const user = userEvent.setup()
  open('/chat' + attachQuery)
  expect(await screen.findByText(attachment.title)).toBeVisible()
  await user.click(await screen.findByRole('link', { name: own.title }))
  const attach = await screen.findByRole('button', { name: '加入当前对话' })
  expect(http.post).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: '发送给 Tutor' })).toBeDisabled()
  await user.click(attach)
  expect(await screen.findByRole('link', { name: '查看交卷摘要' })).toHaveAttribute('href', '/practice/' + practiceId)
  expect(http.post).toHaveBeenCalledExactlyOnceWith(api + '/chat-one/attachments', { practiceId, submissionVersion })

  await user.click(screen.getByRole('link', { name: second.title }))
  expect(await screen.findByRole('heading', { name: second.title })).toBeVisible()
  expect(screen.queryByText(attachment.title)).not.toBeInTheDocument()
})

test('answers the saved interruption and renders the question and verified references in the transcript', async () => {
  const turn = {
    id: 'turn-one', message: '复盘第 2 题', status: 'waiting',
    waiting: { question: '你当时把哪个箭头当成了受力方向？', interruptId: 'wait-one', version: 1 },
  }
  const waiting = { ...own, attachments: [attachment], turns: [turn] }
  const complete = {
    ...waiting, turns: [
      { ...turn, status: 'continued' },
      { id: 'reply-one', message: '我选的是电场方向。', status: 'completed',
        answer: {
          content: '区分电场方向与电子所受的力。',
          courseSources: [{ id: 'electric-force-note', content: '负电荷的力与电场方向相反。' }],
          practiceRefs: [{ practiceId, submissionVersion, number: 2, episodeId: 'episode-two' }],
        } },
    ],
  }
  http.get.mockImplementation(async path => path === api ? { conversations: [own] } : waiting)
  http.post.mockResolvedValue(complete)
  const user = userEvent.setup()
  open('/chat/chat-one')
  expect(await screen.findByText(turn.waiting.question)).toBeVisible()
  await user.type(screen.getByRole('textbox', { name: '回答 Tutor 的追问' }), '我选的是电场方向。')
  await user.click(screen.getByRole('button', { name: '回复 Tutor' }))
  expect(http.post).toHaveBeenCalledExactlyOnceWith(api + '/chat-one/turns', {
    commandId: expect.any(String), message: '我选的是电场方向。',
    replyTo: { id: turn.id, interruptId: turn.waiting.interruptId, version: 1, action: 'answer' },
  })
  expect(await screen.findByRole('link', { name: '查看第 2 题作答' })).toHaveAttribute('href', '/summary/episode-two')
  expect(screen.getByText(turn.waiting.question)).toBeVisible()
  await user.click(screen.getByText('课程依据（1）'))
  expect(screen.getByText('负电荷的力与电场方向相反。')).toBeVisible()
})

test('keeps a teaching memory as a proposal until the student explicitly saves the source message', async () => {
  const quote = '以后先让我画图，再给公式。'
  const turn = {
    id: 'turn-pref', message: quote, status: 'completed',
    answer: {
      content: '你可以把这项偏好用于以后的练习。',
      courseSources: [], practiceRefs: [],
      memoryDraft: { kind: 'diagram_first', quote },
    },
  }
  const original = { ...own, turns: [turn] }
  const saved = { ...own, turns: [{ ...turn, memorySaved: true }] }
  http.get.mockImplementation(async path => path === api ? { conversations: [own] } : original)
  http.post.mockResolvedValue(saved)

  const user = userEvent.setup()
  open('/chat/chat-one')
  const proposal = await screen.findByRole('region', { name: '学习记忆建议' })
  expect(proposal).toHaveTextContent(quote)
  expect(http.post).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: '记住先画图的偏好' }))
  expect(await screen.findByText('已保存到学习观察。')).toBeVisible()
  expect(http.post).toHaveBeenCalledExactlyOnceWith(api + '/chat-one/turns/turn-pref/memory', {})
  expect(screen.queryByRole('button', { name: '记住先画图的偏好' })).not.toBeInTheDocument()
})

test('sends on Enter, preserves newline on Shift+Enter, and renders live progress label', async () => {
  const runningTurn = {
    id: 'turn-live',
    message: '第一行\n第二行',
    status: 'running',
    progress: { stage: 'reading_curriculum', label: '正在查阅受审课程资料…' },
  }
  const activeChat = { ...own, turns: [runningTurn] }
  http.get.mockImplementation(async path => path === api ? { conversations: [own] } : own)
  http.post.mockResolvedValue(activeChat)

  const user = userEvent.setup()
  open('/chat/chat-one')
  const box = await screen.findByRole('textbox', { name: '你的问题' })
  await user.type(box, '第一行{Shift>}{Enter}{/Shift}第二行')
  expect(http.post).not.toHaveBeenCalled()
  await user.keyboard('{Enter}')

  expect(await screen.findByText('正在查阅受审课程资料…')).toBeVisible()
  expect(http.post).toHaveBeenCalledWith(api + '/chat-one/turns', {
    commandId: expect.any(String),
    message: '第一行\n第二行',
  })
})

test('renames, searches, and deletes conversations from the sidebar', async () => {
  const fourChats = [
    own,
    second,
    { conversationId: 'chat-three', title: '动能定理复盘', updatedAt },
    { conversationId: 'chat-four', title: '波动光学整理', updatedAt },
  ]
  const renamed = { ...own, title: '电场线专题' }
  http.get.mockImplementation(async path => {
    if (path === api) return { conversations: fourChats }
    if (path.endsWith('/chat-one')) return own
    throw new Error('Unexpected endpoint: ' + path)
  })
  http.patch.mockResolvedValue(renamed)
  http.del.mockResolvedValue({ deleted: true, conversationId: 'chat-one' })

  const user = userEvent.setup()
  open('/chat/chat-one')
  const searchBox = await screen.findByRole('searchbox', { name: '搜索会话' })
  await user.type(searchBox, '动能')
  expect(screen.getByRole('link', { name: '动能定理复盘' })).toBeVisible()
  expect(screen.queryByRole('link', { name: own.title })).not.toBeInTheDocument()
  await user.clear(searchBox)

  await user.click(screen.getByRole('button', { name: `重命名会话 ${own.title}` }))
  const titleInput = screen.getByRole('textbox', { name: '会话名称' })
  await user.clear(titleInput)
  await user.type(titleInput, '电场线专题{Enter}')
  expect(http.patch).toHaveBeenCalledWith(api + '/chat-one', { title: '电场线专题' })
  expect(await screen.findByRole('heading', { name: '电场线专题' })).toBeVisible()

  await user.click(screen.getByRole('button', { name: '删除会话 电场线专题' }))
  await user.click(screen.getByRole('button', { name: '确认删除' }))
  expect(http.del).toHaveBeenCalledWith(api + '/chat-one')
  expect(await screen.findByRole('heading', { name: 'Tutor Chat' })).toBeVisible()
  expect(screen.queryByRole('link', { name: '电场线专题' })).not.toBeInTheDocument()
})
