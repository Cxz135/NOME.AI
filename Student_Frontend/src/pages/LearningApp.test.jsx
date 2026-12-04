import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, test, vi } from 'vitest'
import App from '../App'
import { http } from '../api/client'
import overview from '../test/fixtures/m11b/overview.json'
import history from '../test/fixtures/m11b/history.json'
import publishedChapter from '../../../backend/curriculum_packages/electric-fields-demo/1.1.0.json'
import demoAdmission from '../../../backend/tutor_app/demo_admission.json'

// Recorded from the real Fastify/PostgreSQL/Python demo after the browser's
// wrong answer -> saved help -> correct answer -> settlement flow.
// These rendering checks complement, rather than replace, test/tutor/cutover.test.ts.
vi.mock('../api/client', async importOriginal => ({
  ...await importOriginal(), isMockMode: false,
  http: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))

beforeEach(() => {
  vi.clearAllMocks()
  http.get.mockImplementation(async path => {
    if (path === '/api/learning/overview') return structuredClone(overview)
    if (path === '/api/learning/history') return structuredClone(history)
    throw new Error('Unexpected active endpoint: ' + path)
  })
})

function open(path) {
  return render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>)
}

const direction = 'determine-electric-force-direction'
const diagram = 'determine-force-direction-from-field-lines'
const fieldLines = 'read-electric-field-line-direction'
const courseRelease = demoAdmission.release
const courseNodes = publishedChapter.nodes.map(({ id, name, type, definition, expression, source_ids }) => ({
  id, label: name, type, definition, expression, source_ids, view_version: 'a'.repeat(64),
  mastery_level: id === direction ? 'proficient' : 'unassessed', mastery_confidence: id === direction ? 'verify' : 'limited',
  demonstrated_status: 'unknown', assessment_availability: type === 'Topic' ? 'unavailable' : 'available',
}))

const chapter = {
  status: 'ready', release: courseRelease, default_node_id: direction, nodes: courseNodes,
  sources: publishedChapter.sources, edges: publishedChapter.relations,
}

const chapterEndpoint = '/api/tutor/chapter-map'
const planEndpoint = nodeId => `/api/tutor/learning-path?nodeId=${nodeId}`
const currentPlan = {
  release: courseRelease,
  status: 'ready', target_node_id: direction, path_node_ids: [], edges: [], sources: [],
  nodes: courseNodes.filter(node => node.id === direction),
  recommendation: { action: 'probe_target', node_id: direction, reason: 'verify_target',
    question_id: 'probe-ef-direction-velocity-v1', evidence_episode_ids: [] },
}

test.each(['/', '/profile', '/errors'])('%s renders the same saved assisted observation', async path => {
  open(path)
  expect(await screen.findByText(/获得帮助后答对/)).toBeInTheDocument()
  expect(screen.getByText(/2 次作答/)).toHaveTextContent('已提供 1 次帮助')
  expect(screen.getByText(/下一步：尝试尚未做过的题目/)).toBeInTheDocument()
  expect(screen.queryByText('session-calculus-foundations')).not.toBeInTheDocument()
  expect(http.get.mock.calls.map(([url]) => url)).toEqual(['/api/learning/overview'])
  expect(http.post).not.toHaveBeenCalled()
})

test.each([
  ['syncing', '答案已保存，学习观察正在同步。'],
  ['unavailable', '学习观察暂不可用，已保存的作答仍然保留。'],
])('%s never renders stale observations even when a payload carries them', async (status, text) => {
  http.get.mockResolvedValue({ ...overview, learning: { ...overview.learning, status } })
  open('/')
  expect(await screen.findByText(text)).toBeInTheDocument()
  expect(screen.queryByText(/获得帮助后答对/)).not.toBeInTheDocument()
  expect(screen.getByText(/2 次作答/)).toBeInTheDocument()
  expect(screen.getByText('观察恢复后再安排下一步。')).toBeInTheDocument()
  expect(http.get).toHaveBeenCalledTimes(1)
})

test.each(['/history', '/errors/review/error-calculus-method'])('%s exposes archived records without reviving the old writer', async path => {
  open(path)
  expect(await screen.findByRole('heading', { name: '旧版记录 · 只读' })).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'session-calculus-foundations' })).toHaveAttribute('href', '/history/sessions/session-calculus-foundations')
  expect(screen.queryByRole('button')).not.toBeInTheDocument()
  expect(http.get.mock.calls.map(([url]) => url)).toEqual(['/api/learning/history'])
  expect(http.post).not.toHaveBeenCalled()
})

test('an unavailable service shows a retry without requesting legacy bootstrap', async () => {
  http.get.mockRejectedValue(Object.assign(new Error('offline'), { status: 503 }))
  open('/')
  expect(await screen.findByRole('alert')).toHaveTextContent('教学服务尚未就绪')
  expect(screen.getByRole('button', { name: '重新读取' })).toBeInTheDocument()
  expect(http.get.mock.calls.map(([url]) => url)).toEqual(['/api/learning/overview'])
})

test('the learning map waits for current evidence before opening the reviewed diagnostic', async () => {
  const pending = {
    ...currentPlan, status: 'syncing',
    recommendation: { ...currentPlan.recommendation, action: 'no_probe', reason: 'evidence_pending', question_id: null },
  }
  http.get.mockResolvedValueOnce(chapter).mockResolvedValueOnce(pending).mockResolvedValueOnce(currentPlan)
  open('/learning-map')
  expect(await screen.findByRole('heading', { name: '学习观察正在同步' })).toBeInTheDocument()
  expect(screen.queryByRole('link', { name: '打开推荐练习' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '重新读取' }))
  expect(await screen.findByRole('link', { name: '打开推荐练习' }))
    .toHaveAttribute('href', '/tutor?questionId=probe-ef-direction-velocity-v1&returnNodeId=' + direction)
  expect(within(screen.getByRole('region', { name: '选中节点详情' })).getByText('熟练 · 待验证')).toBeInTheDocument()
  expect(http.get.mock.calls).toEqual([[chapterEndpoint], [planEndpoint(direction)], [planEndpoint(direction)]])
})

test('selecting the diagram branch shows both dependencies and the matching plan', async () => {
  const diagramPlan = {
    ...currentPlan, target_node_id: diagram, nodes: courseNodes.filter(node => [diagram, fieldLines].includes(node.id)),
    path_node_ids: [fieldLines, diagram], edges: chapter.edges.filter(edge => edge.source === fieldLines && edge.target === diagram),
    recommendation: { action: 'learn_prerequisite_first', node_id: fieldLines, reason: 'learn_prerequisite',
      question_id: null, evidence_episode_ids: [] },
  }
  http.get.mockResolvedValueOnce(chapter).mockResolvedValueOnce(currentPlan).mockResolvedValueOnce(diagramPlan)
  open('/learning-map')
  expect(await screen.findByRole('link', { name: '打开推荐练习' })).toBeVisible()
  const graph = screen.getByRole('region', { name: '章节知识图谱' })
  const selected = within(graph).getByRole('button', { name: /从电场线图判断受力/ })
  fireEvent.click(selected)
  expect(selected).toHaveAttribute('aria-pressed', 'true')
  const detail = screen.getByRole('region', { name: '选中节点详情' })
  expect(within(detail).getByText(/use the test charge sign to determine its electric force direction/)).toBeVisible()
  const relationships = within(detail).getByRole('list', { name: '与此节点相关的课程关系' })
  expect(within(relationships).getByRole('button', { name: '判断电场力方向' })).toBeVisible()
  expect(within(relationships).getByRole('button', { name: '从电场线图读方向' })).toBeVisible()
  expect(await screen.findByRole('link', { name: '查看前置概念' })).toHaveAttribute('href', '/learning-map?nodeId=' + fieldLines)
  expect(screen.queryByRole('link', { name: '打开推荐练习' })).not.toBeInTheDocument()
  expect(http.get).toHaveBeenLastCalledWith(planEndpoint(diagram))
})

test('a selection never offers a practice from a mismatched course release', async () => {
  http.get.mockResolvedValueOnce(chapter).mockResolvedValueOnce({
    ...currentPlan, release: { ...courseRelease, manifest_hash: 'c'.repeat(64) },
  })
  open('/learning-map')
  expect(await screen.findByText('课程版本已更新，请重新读取地图。')).toBeInTheDocument()
  expect(screen.queryByRole('link', { name: '打开推荐练习' })).not.toBeInTheDocument()
})

test('the chapter keeps its reference relationships available while evidence is syncing', async () => {
  http.get.mockResolvedValueOnce({ ...chapter, status: 'syncing' })
  open('/learning-map')
  expect(await screen.findByText('学习观察正在同步。')).toBeInTheDocument()
  const detail = screen.getByRole('region', { name: '选中节点详情' })
  expect(within(detail).getByText('证据同步中')).toBeInTheDocument()
  expect(within(detail).queryByText('熟练 · 待验证')).not.toBeInTheDocument()
  expect(within(detail).getByRole('button', { name: '从电场线图判断受力' })).toBeVisible()
  expect(http.get.mock.calls).toEqual([[chapterEndpoint]])
})

test('a formula node can be browsed even when it has no reviewed question', async () => {
  const id = 'e-f-q'
  const course = { ...chapter, nodes: courseNodes.map(node => node.id === id
    ? { ...node, assessment_availability: 'unavailable' } : node) }
  http.get.mockResolvedValueOnce(course).mockResolvedValueOnce({
    ...currentPlan, target_node_id: id, nodes: course.nodes.filter(node => node.id === id),
    recommendation: { action: 'not_needed', node_id: id, reason: 'no_pending_verification', question_id: null, evidence_episode_ids: [] },
  })
  open('/learning-map?nodeId=' + id)
  const detail = await screen.findByRole('region', { name: '选中节点详情' })
  expect(within(detail).getByText('E = F / q')).toBeVisible()
  expect(within(detail).getByText('暂无作答证据')).toBeVisible()
  expect(within(detail).getByText('暂无已审核的独立测评题')).toBeVisible()
  expect(screen.queryByRole('link', { name: '打开推荐练习' })).not.toBeInTheDocument()
})

test('settings page exposes only the 3-tier working tone presets without dead reminder switches', async () => {
  let savedTone = 50
  http.get.mockImplementation(async path => {
    if (path === '/api/learning/settings') {
      return {
        settings: {
          tone: savedTone,
          dailyGoalHours: 2,
          reminderTask: true,
          reminderErrorReview: true,
          reminderStudyTime: false,
        },
      }
    }
    throw new Error('Unexpected endpoint: ' + path)
  })
  http.patch.mockImplementation(async (path, body) => {
    savedTone = body.tone
    return { settings: { tone: savedTone } }
  })

  open('/settings')
  expect(await screen.findByRole('radiogroup', { name: 'Tutor 教学语气' })).toBeVisible()
  expect(screen.getByRole('radio', { name: /默认/ })).toHaveAttribute('aria-checked', 'true')
  expect(screen.queryByText(/每日目标小时|任务提醒|错题回顾提醒/)).not.toBeInTheDocument()

  fireEvent.click(screen.getByRole('radio', { name: /热情/ }))
  expect(await screen.findByText(/已切换为「热情」语气/)).toBeVisible()
  expect(http.patch).toHaveBeenCalledWith('/api/student/settings', { tone: 85 })

  fireEvent.click(screen.getByRole('radio', { name: /务实/ }))
  expect(await screen.findByText(/已切换为「务实」语气/)).toBeVisible()
  expect(http.patch).toHaveBeenCalledWith('/api/student/settings', { tone: 20 })
})

test('cold start home shows onboarding guide and hides legacy history navigation when no legacy rows exist', async () => {
  http.get.mockResolvedValue({
    ...overview,
    records: [],
    openPractices: [],
    hasLegacyHistory: false,
    learning: { status: 'ready', states: [{ ...overview.learning.states[0], observations: [], hypotheses: [] }] },
  })
  open('/')
  expect(await screen.findByRole('region', { name: '新同学快速开始' })).toBeVisible()
  expect(screen.queryByRole('link', { name: /历史记录/ })).not.toBeInTheDocument()
  expect(screen.queryByText(/查阅旧版记录/)).not.toBeInTheDocument()
})

test('errors view clarifies that redoing an original question does not raise mastery or confidence', async () => {
  open('/errors')
  expect(await screen.findByText(/不会立即提升该知识点的掌握度或置信度/)).toBeVisible()
  expect(screen.getByRole('link', { name: '重做原题（不升掌握度）' })).toBeVisible()
  expect(screen.getByRole('link', { name: '问 Tutor 复盘' })).toHaveAttribute('href', expect.stringContaining('/chat?draft='))
  expect(screen.getByRole('link', { name: '去做新题验证掌握度' })).toBeVisible()
})
