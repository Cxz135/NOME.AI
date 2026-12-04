import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, test, vi } from 'vitest'
import App from '../../App'
import { http } from '../../api/client'

vi.mock('../../api/client', async importOriginal => ({
  ...await importOriginal(),
  isMockMode: false,
  http: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))

const release = {
  package_id: 'as-physics',
  release_version: '2.0.0',
  manifest_hash: 'a'.repeat(64),
}

const fullNodes = [
  {
    id: 'kirchhoffs-second-law',
    label: "Kirchhoff's second law",
    zh_name: '基尔霍夫第二定律',
    type: 'Concept',
    definition: 'Sum of e.m.f.s equals sum of potential differences around any closed loop.',
    expression: 'ΣE = ΣV',
    conditions: '适用于任意闭合直流回路，本质是能量守恒定律。',
    topic_id: 'topic-ch10',
    big_idea_ids: ['bigidea-conservation'],
    is_external: false,
    downstream_impact: 10,
    view_version: 'b'.repeat(64),
    demonstrated_status: 'mixed',
    mastery_level: 'practicing',
    mastery_confidence: 'verify',
    assessment_availability: 'available',
    source_ids: ['src-ch10'],
  },
  {
    id: 'apply-kirchhoffs-laws',
    label: "apply Kirchhoff's laws",
    zh_name: '应用基尔霍夫定律列方程',
    type: 'Skill',
    definition: 'Write loop and junction equations cleanly.',
    expression: null,
    conditions: null,
    topic_id: 'topic-ch10',
    big_idea_ids: [],
    is_external: false,
    downstream_impact: 2,
    view_version: 'b'.repeat(64),
    demonstrated_status: 'unknown',
    mastery_level: 'unassessed',
    mastery_confidence: 'limited',
    assessment_availability: 'unavailable',
    source_ids: ['src-ch10'],
  },
  {
    id: 'emf-terminal-lost',
    label: 'e.m.f. and lost volts equation',
    zh_name: '电源电动势与内阻电压公式',
    type: 'Formula',
    definition: 'Relates e.m.f., terminal p.d., current and internal resistance.',
    expression: 'E = V + Ir',
    conditions: '适用于含恒定内阻 r 的直流电源。',
    topic_id: 'topic-ch10',
    big_idea_ids: ['bigidea-conservation'],
    is_external: false,
    downstream_impact: 5,
    view_version: 'b'.repeat(64),
    demonstrated_status: 'unknown',
    mastery_level: 'unassessed',
    mastery_confidence: 'limited',
    assessment_availability: 'available',
    source_ids: ['src-ch10'],
  },
  {
    id: 'principle-of-conservation-of-energy',
    label: 'principle of conservation of energy',
    zh_name: '能量守恒定律',
    type: 'Concept',
    definition: 'Energy cannot be created or destroyed, only transformed.',
    expression: null,
    conditions: null,
    topic_id: 'topic-ch05',
    big_idea_ids: ['bigidea-conservation'],
    is_external: false,
    downstream_impact: 7,
    view_version: 'b'.repeat(64),
    demonstrated_status: 'unassisted_success_observed',
    mastery_level: 'proficient',
    mastery_confidence: 'current',
    assessment_availability: 'available',
    source_ids: ['src-ch05'],
  },
]

const fullEdges = [
  {
    id: 'rel-skill-1',
    source: 'kirchhoffs-second-law',
    target: 'apply-kirchhoffs-laws',
    type: 'REQUIRES_SKILL',
    basis: 'authored',
    source_ids: ['src-ch10'],
  },
  {
    id: 'rel-pre-1',
    source: 'kirchhoffs-second-law',
    target: 'emf-terminal-lost',
    type: 'PREREQUISITE_OF',
    basis: 'authored',
    source_ids: ['src-ch10'],
  },
]

const overviewPayload = {
  status: 'ready',
  release,
  default_node_id: 'kirchhoffs-second-law',
  nodes: fullNodes,
  edges: fullEdges,
  sources: [
    { id: 'src-ch10', text: '直流电路课程资料' },
    { id: 'src-ch05', text: '能量守恒课程资料' },
  ],
  chapters: [
    {
      id: 'topic-ch05',
      name: 'Work, Energy and Power',
      zh_name: '功、能量与功率',
      description: '功、动能、势能与能量守恒。',
      kind: 'topic',
      node_count: 20,
      mastered_count: 4,
      practicing_count: 2,
      verify_count: 0,
      unassessed_count: 14,
      top_bottleneck_id: 'principle-of-conservation-of-energy',
      top_bottleneck_label: '能量守恒定律',
    },
    {
      id: 'topic-ch10',
      name: 'D.C. Circuits',
      zh_name: '直流电路',
      description: '基尔霍夫定律、串并联电路与分压器。',
      kind: 'topic',
      node_count: 24,
      mastered_count: 1,
      practicing_count: 3,
      verify_count: 1,
      unassessed_count: 19,
      top_bottleneck_id: 'kirchhoffs-second-law',
      top_bottleneck_label: '基尔霍夫第二定律',
    },
  ],
  big_ideas: [
    {
      id: 'bigidea-conservation',
      name: 'Conservation Laws',
      zh_name: '守恒律',
      description: '能量、动量与电荷在孤立系统与闭合回路中守恒。',
      kind: 'big_idea',
      node_count: 32,
      mastered_count: 5,
      practicing_count: 4,
      verify_count: 1,
      unassessed_count: 22,
      top_bottleneck_id: 'kirchhoffs-second-law',
      top_bottleneck_label: '基尔霍夫第二定律',
    },
    {
      id: 'bigidea-waves',
      name: 'Waves and Superposition',
      zh_name: '波与叠加原理',
      description: '行进波、偏振、干涉与驻波。',
      kind: 'big_idea',
      node_count: 28,
      mastered_count: 0,
      practicing_count: 1,
      verify_count: 0,
      unassessed_count: 27,
      top_bottleneck_id: 'superposition',
      top_bottleneck_label: '叠加原理',
    },
  ],
}

const ch10Payload = {
  ...overviewPayload,
  filter_topic_id: 'topic-ch10',
  nodes: fullNodes.filter(n => n.topic_id === 'topic-ch10'),
  edges: fullEdges,
}

const learningPathPayload = {
  status: 'ready',
  release,
  target_node_id: 'kirchhoffs-second-law',
  target_view_version: 'b'.repeat(64),
  plan_version: 'c'.repeat(64),
  graph_backend: 'neo4j',
  degraded: false,
  nodes: [fullNodes[0]],
  path_node_ids: [],
  edges: [],
  sources: [{ id: 'src-ch10', text: '直流电路课程资料' }],
  recommendation: {
    action: 'not_needed',
    node_id: 'kirchhoffs-second-law',
    question_id: null,
    reason: 'no_pending_verification',
    evidence_episode_ids: [],
  },
}

const pedagogicalPayload = {
  release,
  intent: 'auto',
  backend: 'neo4j',
  degraded: false,
  seed: fullNodes[0],
  topic_id: 'topic-ch10',
  topic_name: '直流电路',
  downstream_impact: 10,
  positive_transfer_anchors: [
    {
      big_idea_id: 'bigidea-conservation',
      big_idea_name: 'Conservation Laws',
      big_idea_zh_name: '守恒律',
      peer_node_id: 'principle-of-conservation-of-energy',
      peer_name: 'principle of conservation of energy',
      peer_zh_name: '能量守恒定律',
      peer_topic_id: 'topic-ch05',
      peer_topic_name: '功、能量与功率',
      student_evidence: 'proficient',
      analogy_hint: '该学生已在「功、能量与功率」中掌握「能量守恒定律」，与当前概念同属「守恒律」。',
    },
  ],
  contrasts: [
    {
      node_id: 'kirchhoffs-first-law',
      name: "Kirchhoff's first law",
      zh_name: '基尔霍夫第一定律',
      type: 'Concept',
      definition: 'Sum of currents into a junction equals sum out.',
      note: '区分轴：第一定律是节点电荷守恒，第二定律是闭合回路能量守恒。',
      risk_level: 'high',
    },
  ],
  equivalent_routes: [
    {
      node_id: 'emf-terminal-lost',
      name: 'e.m.f. and lost volts equation',
      zh_name: '电源电动势与内阻电压公式',
      expression: 'E = V + Ir',
      note: '单回路串联电源问题可直接套用 E = V + Ir。',
    },
  ],
  sources: [{ id: 'src-ch10', text: '直流电路课程资料' }],
}

beforeEach(() => {
  vi.clearAllMocks()
  http.get.mockImplementation(async path => {
    if (path === '/api/tutor/chapter-map') return structuredClone(overviewPayload)
    if (path === '/api/tutor/chapter-map?topicId=topic-ch10') return structuredClone(ch10Payload)
    if (path.startsWith('/api/tutor/learning-path?nodeId=')) return structuredClone(learningPathPayload)
    if (path.startsWith('/api/tutor/graph/nodes/')) return structuredClone(pedagogicalPayload)
    if (path.startsWith('/api/tutor/graph/search?q=')) {
      if (decodeURIComponent(path).includes('天气')) {
        return { status: 'insufficient_evidence', strategy: 'hybrid', backend: 'neo4j', candidates: [] }
      }
      return {
        status: 'ok',
        strategy: 'hybrid',
        backend: 'neo4j',
        candidates: [{ node: fullNodes[0], rrf_score: 0.036, vector_score: 0.72 }],
      }
    }
    throw new Error('Unexpected endpoint: ' + path)
  })
})

function openMap(path = '/learning-map') {
  return render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>)
}

test('Level 1 toggles between Chapters and BigIdeas and supports Hybrid Search jump', async () => {
  openMap('/learning-map')
  expect(await screen.findByRole('heading', { name: 'AS 物理全科学习地图' })).toBeVisible()
  expect(screen.getByRole('button', { name: /直流电路/ })).toBeVisible()

  // Switch Level 1 perspective to 6 BigIdeas
  fireEvent.click(screen.getByRole('tab', { name: /大物理观念/ }))
  expect(screen.getByRole('button', { name: /守恒律/ })).toBeVisible()
  expect(screen.getByRole('button', { name: /波与叠加原理/ })).toBeVisible()

  // Hybrid Search OOS message
  const input = screen.getByRole('searchbox', { name: '搜索知识点、公式或物理问题' })
  fireEvent.change(input, { target: { value: '今天北京天气' } })
  fireEvent.click(screen.getByRole('button', { name: '混合检索' }))
  expect(await screen.findByText(/未找到直接匹配的概念/)).toBeVisible()

  // Hybrid Search hit & jump into Level 2
  fireEvent.change(input, { target: { value: '基尔霍夫' } })
  fireEvent.click(screen.getByRole('button', { name: '混合检索' }))
  const results = await screen.findByRole('list', { name: '混合检索结果' })
  fireEvent.click(within(results).getByRole('button', { name: /基尔霍夫第二定律/ }))

  // Now inside Level 2 subgraph for topic-ch10
  expect(await screen.findByRole('button', { name: '返回全科一级总览' })).toBeVisible()
  expect(await screen.findByRole('region', { name: '跨章正迁移类比' })).toBeVisible()
})

test('Level 2 relation & node-type toggles shield REQUIRES_SKILL edges and exclusive Skill nodes', async () => {
  openMap('/learning-map?topicId=topic-ch10&nodeId=kirchhoffs-second-law')
  const graph = await screen.findByRole('region', { name: '章节知识图谱' })

  // Before filtering: Skill node & Formula node are visible
  expect(within(graph).getByRole('button', { name: /应用基尔霍夫定律列方程/ })).toBeVisible()
  expect(within(graph).getByRole('button', { name: /电源电动势与内阻电压公式/ })).toBeVisible()
  expect(graph.querySelectorAll('path[data-relation-type="REQUIRES_SKILL"]')).toHaveLength(1)

  // Click off REQUIRES_SKILL relation -> hides both the edge AND the exclusive Skill node!
  const relFilters = within(graph).getByRole('group', { name: '关系类型筛选' })
  const skillRelToggle = within(relFilters).getByRole('button', { name: /需要技能/ })
  fireEvent.click(skillRelToggle)
  expect(skillRelToggle).toHaveAttribute('aria-pressed', 'false')
  expect(graph.querySelectorAll('path[data-relation-type="REQUIRES_SKILL"]')).toHaveLength(0)
  expect(within(graph).queryByRole('button', { name: /应用基尔霍夫定律列方程/ })).not.toBeInTheDocument()
  // Concept & Formula nodes remain visible
  expect(within(graph).getByRole('button', { name: /电源电动势与内阻电压公式/ })).toBeVisible()

  // Click off Formula node type -> hides Formula node too
  const nodeFilters = within(graph).getByRole('group', { name: '节点类型筛选' })
  fireEvent.click(within(nodeFilters).getByRole('button', { name: /公式定律/ }))
  expect(within(graph).queryByRole('button', { name: /电源电动势与内阻电压公式/ })).not.toBeInTheDocument()

  // Reset restores everything
  fireEvent.click(within(graph).getByRole('button', { name: '重置筛选' }))
  expect(within(graph).getByRole('button', { name: /应用基尔霍夫定律列方程/ })).toBeVisible()
  expect(within(graph).getByRole('button', { name: /电源电动势与内阻电压公式/ })).toBeVisible()
  expect(graph.querySelectorAll('path[data-relation-type="REQUIRES_SKILL"]')).toHaveLength(1)
})

test('Level 2 detail drawer surfaces conditions, positive transfer, contrasts, routes, and closed-loop links', async () => {
  openMap('/learning-map?topicId=topic-ch10&nodeId=kirchhoffs-second-law')
  const detail = await screen.findByRole('region', { name: '选中节点详情' })

  expect(within(detail).getByText(/适用于任意闭合直流回路/)).toBeVisible()
  expect(within(detail).getByRole('link', { name: '带去 Tutor Chat 提问' }))
    .toHaveAttribute('href', expect.stringContaining('/chat?draft='))
  expect(within(detail).getByRole('link', { name: '查看该考点题库' }))
    .toHaveAttribute('href', '/bank?q=kirchhoffs-second-law')

  // Strategy 2 sections
  expect(await within(detail).findByText(/已在「功、能量与功率」中掌握「能量守恒定律」/)).toBeVisible()
  expect(within(detail).getByText('高风险易混')).toBeVisible()
  expect(within(detail).getByText(/区分轴：第一定律是节点电荷守恒/)).toBeVisible()
  expect(within(detail).getByText(/单回路串联电源问题可直接套用/)).toBeVisible()
})
