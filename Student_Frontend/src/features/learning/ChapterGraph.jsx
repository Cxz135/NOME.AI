import { useId, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { learningNodeLabel, nodeStatus, nodeTypeMeta, relationLabel } from './LearningPath'
import {
  IconAlert, IconArrowRight, IconBook, IconChat, IconChevronDown, IconLightbulb, IconMap, IconRefresh, IconSpark,
} from '../../components/Icons'

const TILE_WIDTH = 176
const TILE_HEIGHT = 80
const SPACE_X = 20
const SPACE_Y = 34
const PADDING = 24
const MAX_PER_ROW = 5

const NODE_TYPE_ORDER = ['Concept', 'Formula', 'Skill', 'BigIdea', 'Topic']
const PEDAGOGICAL_RELATIONS = [
  'PREREQUISITE_OF',
  'REQUIRES_SKILL',
  'CONTRASTED_WITH',
  'EQUIVALENT_ROUTE',
  'TESTED_TOGETHER',
  'EXEMPLIFIES',
]

const RELATION_STYLE = {
  PREREQUISITE_OF: { stroke: '#0F766E', dash: undefined, directed: true, swatch: 'border-t-2 border-[#0F766E]' },
  REQUIRES_SKILL: { stroke: '#D97706', dash: '5 4', directed: true, swatch: 'border-t-2 border-dashed border-[#D97706]' },
  CONTRASTED_WITH: { stroke: '#DC2626', dash: '6 3', directed: false, swatch: 'border-t-2 border-dashed border-[#DC2626]' },
  EQUIVALENT_ROUTE: { stroke: '#4F46E5', dash: '8 4', directed: false, swatch: 'border-t-2 border-dashed border-[#4F46E5]' },
  TESTED_TOGETHER: { stroke: '#64748B', dash: '2 4', directed: false, swatch: 'border-t-2 border-dotted border-[#64748B]' },
  EXEMPLIFIES: { stroke: '#7C3AED', dash: '4 4', directed: true, swatch: 'border-t-2 border-dashed border-[#7C3AED]' },
  BELONGS_TO: { stroke: '#9A948A', dash: '3 4', directed: true, swatch: 'border-t-2 border-dotted border-[#9A948A]' },
}

function layout(nodes, edges) {
  if (!nodes.length) return { width: 420, height: 180, positions: new Map() }
  const depths = new Map(nodes.map(node => [node.id, 0]))
  const incoming = new Map(nodes.map(node => [node.id, 0]))
  const children = new Map(nodes.map(node => [node.id, []]))
  for (const edge of edges) {
    if (edge.type !== 'PREREQUISITE_OF' && edge.type !== 'REQUIRES_SKILL') continue
    if (!incoming.has(edge.source) || !incoming.has(edge.target)) continue
    incoming.set(edge.target, incoming.get(edge.target) + 1)
    children.get(edge.source).push(edge.target)
  }
  const queue = nodes.filter(node => incoming.get(node.id) === 0).map(node => node.id)
  for (const id of queue) {
    for (const child of children.get(id)) {
      depths.set(child, Math.max(depths.get(child), depths.get(id) + 1))
      incoming.set(child, incoming.get(child) - 1)
      if (incoming.get(child) === 0) queue.push(child)
    }
  }
  const topicDepth = 1 + Math.max(0, ...depths.values())
  const rows = new Map()
  for (const node of nodes) {
    const depth = node.type === 'Topic' ? topicDepth : depths.get(node.id)
    if (!rows.has(depth)) rows.set(depth, [])
    rows.get(depth).push(node.id)
  }

  // Wrap wide depth tiers cleanly into balanced sub-rows (<= MAX_PER_ROW per visual row)
  const visualRows = []
  const sortedTiers = [...rows.entries()].sort(([a], [b]) => a - b)
  for (const [, ids] of sortedTiers) {
    if (ids.length <= MAX_PER_ROW) {
      visualRows.push(ids)
      continue
    }
    const chunks = Math.ceil(ids.length / MAX_PER_ROW)
    const perRow = Math.ceil(ids.length / chunks)
    for (let i = 0; i < ids.length; i += perRow) {
      visualRows.push(ids.slice(i, i + perRow))
    }
  }

  const rowWidth = count => count * TILE_WIDTH + Math.max(0, count - 1) * SPACE_X
  const maxCols = Math.max(1, ...visualRows.map(row => row.length))
  const width = rowWidth(maxCols) + PADDING * 2
  const height = Math.max(0, visualRows.length - 1) * SPACE_Y + visualRows.length * TILE_HEIGHT + PADDING * 2
  const positions = new Map()
  for (const [rowIndex, row] of visualRows.entries()) {
    const left = (width - rowWidth(row.length)) / 2
    for (const [index, id] of row.entries()) {
      positions.set(id, {
        x: left + index * (TILE_WIDTH + SPACE_X),
        y: PADDING + rowIndex * (TILE_HEIGHT + SPACE_Y),
      })
    }
  }
  return { width, height, positions }
}

function connector(from, to) {
  if (from.y === to.y) {
    const movesRight = from.x < to.x
    const x1 = movesRight ? from.x + TILE_WIDTH : from.x
    const x2 = movesRight ? to.x : to.x + TILE_WIDTH
    const y = from.y + TILE_HEIGHT / 2
    return `M ${x1} ${y} L ${x2} ${y}`
  }
  const movesDown = to.y > from.y
  const x1 = from.x + TILE_WIDTH / 2
  const y1 = from.y + (movesDown ? TILE_HEIGHT : 0)
  const x2 = to.x + TILE_WIDTH / 2
  const y2 = to.y + (movesDown ? 0 : TILE_HEIGHT)
  const mid = (y1 + y2) / 2
  return `M ${x1} ${y1} C ${x1} ${mid}, ${x2} ${mid}, ${x2} ${y2}`
}

function KnowledgeNetwork({ chapter, selectedId, onSelect, recommendation }) {
  const [showMembership, setShowMembership] = useState(false)
  const [hiddenNodeTypes, setHiddenNodeTypes] = useState(() => new Set())
  const [hiddenRelationTypes, setHiddenRelationTypes] = useState(() => new Set())
  const [hideExternal, setHideExternal] = useState(false)
  const [zoom, setZoom] = useState(1)
  const markerId = useId()

  // Inventory of present node types & relation types in this view
  const nodeTypeCounts = useMemo(() => {
    const counts = new Map()
    let externalCount = 0
    for (const node of chapter.nodes) {
      counts.set(node.type, (counts.get(node.type) || 0) + 1)
      if (node.is_external) externalCount += 1
    }
    return { counts, externalCount }
  }, [chapter.nodes])

  const relationTypeCounts = useMemo(() => {
    const counts = new Map()
    let hasBelongsTo = false
    for (const edge of chapter.edges) {
      if (edge.type === 'BELONGS_TO') {
        hasBelongsTo = true
        continue
      }
      counts.set(edge.type, (counts.get(edge.type) || 0) + 1)
    }
    return { counts, hasBelongsTo }
  }, [chapter.edges])

  // Apply interactive node-type AND relation-type shielding:
  // 1. Hide explicitly toggled-off node types & external bridge nodes.
  // 2. Hide explicitly toggled-off relation types.
  // 3. When user shields a pedagogical relation (e.g. REQUIRES_SKILL), also shield Skill / external
  //    nodes that were attached to the graph exclusively through hidden relation edge(s).
  const { visibleNodes, visibleEdges } = useMemo(() => {
    const baseNodes = chapter.nodes.filter(node => {
      if (hiddenNodeTypes.has(node.type)) return false
      if (hideExternal && node.is_external) return false
      return true
    })
    const baseIds = new Set(baseNodes.map(node => node.id))
    const activeEdges = chapter.edges.filter(edge => {
      if (edge.type === 'BELONGS_TO' && !showMembership) return false
      if (!baseIds.has(edge.source) || !baseIds.has(edge.target)) return false
      return true
    })
    const keptEdges = activeEdges.filter(edge => !hiddenRelationTypes.has(edge.type))

    if (hiddenRelationTypes.size === 0) {
      return { visibleNodes: baseNodes, visibleEdges: keptEdges }
    }

    const touchedByHidden = new Set()
    for (const edge of activeEdges) {
      if (hiddenRelationTypes.has(edge.type)) {
        touchedByHidden.add(edge.source)
        touchedByHidden.add(edge.target)
      }
    }
    const touchedByKept = new Set()
    for (const edge of keptEdges) {
      touchedByKept.add(edge.source)
      touchedByKept.add(edge.target)
    }
    const shieldedNodes = baseNodes.filter(node => {
      const onlyViaHidden = touchedByHidden.has(node.id) && !touchedByKept.has(node.id)
      if (!onlyViaHidden) return true
      // Auto-shield Skill or cross-chapter bridge nodes that became completely disconnected
      // when their relation (e.g. REQUIRES_SKILL / CONTRASTED_WITH) was toggled off.
      return !(node.type === 'Skill' || node.is_external)
    })
    const finalIds = new Set(shieldedNodes.map(n => n.id))
    const finalEdges = keptEdges.filter(e => finalIds.has(e.source) && finalIds.has(e.target))
    return { visibleNodes: shieldedNodes, visibleEdges: finalEdges }
  }, [chapter.nodes, chapter.edges, hiddenNodeTypes, hiddenRelationTypes, hideExternal, showMembership])

  const { width, height, positions } = useMemo(
    () => layout(visibleNodes, visibleEdges),
    [visibleNodes, visibleEdges],
  )
  const recommendedEdges = new Set(recommendation?.edges.map(edge => edge.id))
  const recommendedNode = recommendation?.recommendation.node_id

  const presentNodeTypes = NODE_TYPE_ORDER.filter(type => (nodeTypeCounts.counts.get(type) || 0) > 0)
  const presentRelationTypes = PEDAGOGICAL_RELATIONS.filter(type => (relationTypeCounts.counts.get(type) || 0) > 0)
  const hasFiltersActive = hiddenNodeTypes.size > 0 || hiddenRelationTypes.size > 0 || hideExternal

  function toggleNodeType(type) {
    setHiddenNodeTypes(prev => {
      const next = new Set(prev)
      if (next.has(type)) next.delete(type)
      else next.add(type)
      return next
    })
  }

  function toggleRelationType(type) {
    setHiddenRelationTypes(prev => {
      const next = new Set(prev)
      if (next.has(type)) next.delete(type)
      else next.add(type)
      return next
    })
  }

  function resetFilters() {
    setHiddenNodeTypes(new Set())
    setHiddenRelationTypes(new Set())
    setHideExternal(false)
  }

  const totalNonMembershipEdges = [...relationTypeCounts.counts.values()].reduce((a, b) => a + b, 0)

  return (
    <section
      aria-labelledby="chapter-graph-heading"
      className="min-w-0 overflow-hidden rounded-2xl border border-whisper-line bg-pure-surface shadow-paper"
    >
      {/* Header + zoom controls */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-whisper-line px-4 py-3.5 sm:px-5">
        <div className="flex items-center gap-2">
          <IconMap size={18} className="text-deep-teal" />
          <h2 id="chapter-graph-heading" className="zb-section-title">章节知识图谱</h2>
          <span className="rounded-md bg-paper-inset border border-whisper-line px-1.5 py-0.5 font-mono text-[11px] text-muted-stone">
            {visibleNodes.length}/{chapter.nodes.length} 节点 · {visibleEdges.length}/{showMembership ? chapter.edges.length : totalNonMembershipEdges} 连线
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {relationTypeCounts.hasBelongsTo && (
            <label className="flex min-h-8 items-center gap-2 text-xs font-medium text-warm-stone cursor-pointer select-none">
              <input
                type="checkbox"
                className="h-3.5 w-3.5 rounded accent-deep-teal"
                checked={showMembership}
                onChange={event => setShowMembership(event.target.checked)}
              />
              显示章节归属
            </label>
          )}

          <div className="inline-flex items-center rounded-lg border border-whisper-line bg-paper-inset/70 text-xs">
            <button
              type="button"
              aria-label="缩小图谱"
              onClick={() => setZoom(z => Math.max(0.7, Number((z - 0.1).toFixed(2))))}
              className="px-2 py-1 text-warm-stone hover:text-deep-ink"
            >
              −
            </button>
            <button
              type="button"
              aria-label="重置缩放"
              onClick={() => setZoom(1)}
              className="border-x border-whisper-line px-2 py-1 font-mono text-[11px] text-deep-ink"
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              aria-label="放大图谱"
              onClick={() => setZoom(z => Math.min(1.2, Number((z + 0.1).toFixed(2))))}
              className="px-2 py-1 text-warm-stone hover:text-deep-ink"
            >
              +
            </button>
          </div>
        </div>
      </div>

      {/* Interactive Node-Type & Relation-Type Shielding Bar */}
      {(presentNodeTypes.length > 1 || presentRelationTypes.length > 0) && (
        <div className="space-y-2 border-b border-whisper-line bg-paper-inset/40 px-4 py-2.5 sm:px-5">
          {presentNodeTypes.length > 1 && (
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="节点类型筛选">
              <span className="mr-1 text-[11px] font-semibold text-muted-stone">节点类型</span>
              {presentNodeTypes.map(type => {
                const meta = nodeTypeMeta[type] ?? nodeTypeMeta.Concept
                const visible = !hiddenNodeTypes.has(type)
                const count = nodeTypeCounts.counts.get(type) || 0
                return (
                  <button
                    key={type}
                    type="button"
                    aria-pressed={visible}
                    onClick={() => toggleNodeType(type)}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-all ${
                      visible
                        ? `${meta.pill} shadow-xs`
                        : 'border-whisper-line bg-pure-surface/60 text-muted-stone line-through opacity-60 hover:opacity-90'
                    }`}
                  >
                    <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${visible ? meta.dot : 'bg-strong-line'}`} />
                    {meta.label}
                    <span className="font-mono text-[10px] opacity-80">{count}</span>
                  </button>
                )
              })}
              {nodeTypeCounts.externalCount > 0 && (
                <button
                  type="button"
                  aria-pressed={!hideExternal}
                  onClick={() => setHideExternal(prev => !prev)}
                  className={`inline-flex items-center gap-1.5 rounded-full border border-dashed px-2.5 py-0.5 text-[11px] font-medium transition-all ${
                    !hideExternal
                      ? 'border-warm-stone/60 bg-pure-surface text-warm-stone'
                      : 'border-whisper-line bg-pure-surface/60 text-muted-stone line-through opacity-60 hover:opacity-90'
                  }`}
                >
                  跨章桥接
                  <span className="font-mono text-[10px] opacity-80">{nodeTypeCounts.externalCount}</span>
                </button>
              )}
            </div>
          )}

          {presentRelationTypes.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="关系类型筛选">
                <span className="mr-1 text-[11px] font-semibold text-muted-stone">关系连线</span>
                {presentRelationTypes.map(type => {
                  const style = RELATION_STYLE[type] ?? RELATION_STYLE.BELONGS_TO
                  const visible = !hiddenRelationTypes.has(type)
                  const count = relationTypeCounts.counts.get(type) || 0
                  return (
                    <button
                      key={type}
                      type="button"
                      aria-pressed={visible}
                      onClick={() => toggleRelationType(type)}
                      title={`点击${visible ? '屏蔽' : '显示'}「${relationLabel(type)}」连线与专属关联节点`}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-all ${
                        visible
                          ? 'border-whisper-line bg-pure-surface text-deep-ink shadow-xs hover:border-deep-teal/60'
                          : 'border-whisper-line bg-pure-surface/50 text-muted-stone line-through opacity-60 hover:opacity-90'
                      }`}
                    >
                      <span aria-hidden="true" className={`w-3.5 ${style.swatch} ${visible ? '' : 'opacity-40'}`} />
                      {relationLabel(type)}
                      <span className="font-mono text-[10px] text-muted-stone">{count}</span>
                    </button>
                  )
                })}
              </div>

              {hasFiltersActive && (
                <button
                  type="button"
                  onClick={resetFilters}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-deep-teal hover:underline"
                >
                  <IconRefresh size={12} />
                  重置筛选
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Graph Canvas */}
      <div className="zb-dot-canvas overflow-auto p-2 sm:p-3">
        {visibleNodes.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-14 text-center">
            <p className="text-sm text-warm-stone">当前筛选已隐藏全部节点。</p>
            <button type="button" onClick={resetFilters} className="zb-btn-ghost zb-btn-sm">
              <IconRefresh size={14} />
              恢复全部节点与连线
            </button>
          </div>
        ) : (
          <div
            className="relative mx-auto origin-top-left transition-transform duration-150"
            style={{ width: width * zoom, height: height * zoom }}
          >
            <div
              className="relative origin-top-left"
              style={{ width, height, transform: `scale(${zoom})` }}
            >
              <svg aria-hidden="true" className="pointer-events-none absolute inset-0" width={width} height={height}>
                <defs>
                  {Object.entries(RELATION_STYLE).map(([relType, st]) => (
                    <marker
                      key={relType}
                      id={`${markerId}-${relType}`}
                      viewBox="0 0 10 10"
                      refX="9"
                      refY="5"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 0 L 10 5 L 0 10 z" fill={st.stroke} />
                    </marker>
                  ))}
                </defs>
                {visibleEdges.map(edge => {
                  const from = positions.get(edge.source)
                  const to = positions.get(edge.target)
                  if (!from || !to) return null
                  const st = RELATION_STYLE[edge.type] ?? RELATION_STYLE.BELONGS_TO
                  const focused = recommendedEdges.has(edge.id) || edge.source === selectedId || edge.target === selectedId
                  return (
                    <path
                      key={edge.id}
                      data-relation-type={edge.type}
                      d={connector(from, to)}
                      fill="none"
                      stroke={st.stroke}
                      strokeWidth={focused ? 2.5 : 1.4}
                      strokeDasharray={st.dash}
                      opacity={focused ? 0.95 : 0.38}
                      markerEnd={st.directed ? `url(#${markerId}-${edge.type})` : undefined}
                    />
                  )
                })}
              </svg>

              <ul aria-label="图谱节点">
                {visibleNodes.map(node => {
                  const pos = positions.get(node.id)
                  if (!pos) return null
                  const status = nodeStatus(node, chapter.status)
                  const meta = nodeTypeMeta[node.type] ?? nodeTypeMeta.Concept
                  const selected = node.id === selectedId
                  const suggested = node.id === recommendedNode && !selected
                  const label = learningNodeLabel(node.id, node.label, node.zh_name)
                  return (
                    <li
                      key={node.id}
                      data-node-type={node.type}
                      className="absolute"
                      style={{ left: pos.x, top: pos.y, width: TILE_WIDTH, height: TILE_HEIGHT }}
                    >
                      <button
                        type="button"
                        aria-pressed={selected}
                        onClick={() => onSelect(node.id)}
                        className={`flex h-full w-full flex-col justify-between rounded-xl border px-3 py-2 text-left transition-all duration-150 ${
                          node.is_external ? 'border-dashed' : ''
                        } ${
                          selected
                            ? 'border-deep-teal bg-teal-tint/95 shadow-paper-md ring-1 ring-deep-teal/25'
                            : node.is_external
                              ? 'border-warm-stone/50 bg-paper-inset/90 shadow-paper hover:border-deep-teal hover:bg-teal-tint/35'
                              : 'border-whisper-line bg-pure-surface shadow-paper hover:border-teal-border hover:bg-teal-tint/35'
                        } ${suggested ? 'ring-2 ring-alert-amber/40 border-amber-border' : ''}`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className={`inline-flex items-center rounded px-1.5 py-0.25 text-[10px] font-medium border ${meta.pill}`}>
                            {node.is_external ? '跨章' : meta.short}
                          </span>
                          {(node.downstream_impact ?? 0) >= 4 && (
                            <span
                              className="font-mono text-[10px] font-medium text-deep-teal/90"
                              title={`关键枢纽：影响后续 ${node.downstream_impact} 个知识点`}
                            >
                              枢纽·{node.downstream_impact}
                            </span>
                          )}
                        </div>
                        <span className="text-[13px] font-semibold leading-tight text-deep-ink line-clamp-2">
                          {label}
                        </span>
                        <span className={`flex items-center gap-1.5 text-[11px] font-medium leading-tight ${status.color}`}>
                          <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${status.dot}`} />
                          <span className="truncate">{status.label}</span>
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            </div>
          </div>
        )}
      </div>
    </section>
  )
}

function NodeDetails({ chapter, node, onSelect, pedagogicalContext, onNavigateNode }) {
  const status = nodeStatus(node, chapter.status)
  const meta = nodeTypeMeta[node.type] ?? nodeTypeMeta.Concept
  const labels = new Map(chapter.nodes.map(item => [item.id, learningNodeLabel(item.id, item.label, item.zh_name)]))
  const sources = chapter.sources.filter(source => node.source_ids.includes(source.id))
  const relations = chapter.edges.filter(edge => edge.source === node.id || edge.target === node.id)
  const assessmentInfo = { unavailable: '暂无已审核的独立测评题', exhausted: '暂无新的已审核测评题' }
  const displayTitle = labels.get(node.id)
  const jumpNode = id => (onNavigateNode ? onNavigateNode(id) : onSelect(id))

  const chatDraft = `请结合知识图谱帮我讲解「${displayTitle}（${node.label}）」的核心要点、公式适用条件和易混淆点，并结合我的学习记录给出建议。`

  const transfers = pedagogicalContext?.positive_transfer_anchors ?? []
  const contrasts = pedagogicalContext?.contrasts ?? []
  const routes = pedagogicalContext?.equivalent_routes ?? []
  const conditions = node.conditions || pedagogicalContext?.seed?.conditions

  return (
    <section aria-label="选中节点详情" className="zb-card space-y-4">
      <div className="space-y-1.5 pb-3 border-b border-whisper-line">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${meta.pill}`}>
            {meta.label}
          </span>
          {(node.downstream_impact ?? 0) > 0 && (
            <span className="inline-flex items-center rounded-md border border-teal-border/70 bg-teal-tint/50 px-1.5 py-0.5 text-[10px] font-medium text-deep-teal">
              影响后续 {node.downstream_impact} 个知识点
            </span>
          )}
          {node.is_external && (
            <span className="inline-flex items-center rounded-md border border-dashed border-warm-stone/60 bg-paper-inset px-1.5 py-0.5 text-[10px] font-medium text-warm-stone">
              跨章关联节点
            </span>
          )}
        </div>

        <h2 className="font-serif text-lg font-semibold text-deep-ink">{displayTitle}</h2>
        {node.zh_name && node.label && node.zh_name !== node.label && (
          <p className="text-xs text-muted-stone">{node.label}</p>
        )}

        <p className={`inline-flex items-center gap-1.5 text-xs font-medium ${status.color}`}>
          <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${status.dot}`} />
          {status.label}
        </p>
        {chapter.status === 'ready' && assessmentInfo[node.assessment_availability] && (
          <p className="text-xs text-muted-stone">{assessmentInfo[node.assessment_availability]}</p>
        )}
      </div>

      <p className="text-sm leading-6 text-deep-ink">{node.definition}</p>

      {node.expression && (
        <p className="rounded-xl border border-teal-border/70 bg-teal-tint/60 border-l-2 border-l-deep-teal px-3.5 py-2.5 font-mono text-sm font-medium text-deep-ink">
          {node.expression}
        </p>
      )}

      {conditions && (
        <div className="rounded-xl border border-amber-border/80 bg-amber-50/60 px-3.5 py-2.5 text-xs leading-5 text-deep-ink">
          <p className="font-semibold text-amber-900 mb-0.5">适用条件与边界</p>
          <p className="text-warm-stone">{conditions}</p>
        </div>
      )}

      {/* Closed-loop quick actions */}
      {node.type !== 'Topic' && node.type !== 'BigIdea' && (
        <div className="flex flex-wrap gap-2">
          <Link
            to={`/chat?draft=${encodeURIComponent(chatDraft)}`}
            className="zb-btn-soft zb-btn-sm"
          >
            <IconChat size={14} />
            带去 Tutor Chat 提问
          </Link>
          <Link
            to={`/bank?q=${encodeURIComponent(node.id)}`}
            className="zb-btn-ghost zb-btn-sm"
          >
            <IconBook size={14} />
            查看该考点题库
          </Link>
        </div>
      )}

      {/* Strategy 2: Personalized Cross-Chapter Positive Transfer (BigIdea x M9) */}
      {transfers.length > 0 && (
        <section
          aria-label="跨章正迁移类比"
          className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-3.5 space-y-2"
        >
          <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-900">
            <IconSpark size={14} className="text-emerald-700" />
            <span>你的跨章正迁移锚点（长期记忆 × 物理大观念）</span>
          </div>
          <ul className="space-y-2">
            {transfers.map(anchor => {
              const peerTitle = anchor.peer_zh_name || anchor.peer_name
              const analogyDraft = `我在「${anchor.peer_topic_name || '之前章节'}」已经掌握了「${peerTitle}」，请用它帮我通过「${anchor.big_idea_zh_name || anchor.big_idea_name}」类比讲解「${displayTitle}」。`
              return (
                <li key={`${anchor.big_idea_id}:${anchor.peer_node_id}`} className="rounded-lg bg-pure-surface/90 border border-emerald-200/80 p-2.5 text-xs space-y-1.5">
                  <p className="leading-5 text-deep-ink">{anchor.analogy_hint}</p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Link
                      to={`/chat?draft=${encodeURIComponent(analogyDraft)}`}
                      className="inline-flex items-center gap-1 font-medium text-deep-teal hover:underline"
                    >
                      用这个类比问 Tutor
                      <IconArrowRight size={12} />
                    </Link>
                    <button
                      type="button"
                      onClick={() => jumpNode(anchor.peer_node_id)}
                      className="text-muted-stone hover:text-deep-ink underline underline-offset-2"
                    >
                      跳看「{peerTitle}」
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        </section>
      )}

      {/* Strategy 2: Contrasted Concepts with Distinction Axis */}
      {contrasts.length > 0 && (
        <div className="border-t border-whisper-line pt-3.5 space-y-2" aria-label="易混淆对照与区分轴">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-stone">易混淆对照 · 区分轴</p>
          <ul className="space-y-2">
            {contrasts.map(item => (
              <li
                key={item.node_id}
                className={`rounded-xl border p-2.5 text-xs space-y-1 ${
                  item.risk_level === 'high'
                    ? 'border-red-200 bg-red-50/55'
                    : 'border-whisper-line bg-paper-inset/60'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <button
                    type="button"
                    onClick={() => jumpNode(item.node_id)}
                    className="font-semibold text-deep-teal hover:underline text-left"
                  >
                    vs {item.zh_name || item.name}
                  </button>
                  {item.risk_level === 'high' && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-semibold text-red-700">
                      <IconAlert size={11} />
                      高风险易混
                    </span>
                  )}
                </div>
                {item.note && <p className="leading-5 text-warm-stone">{item.note}</p>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Strategy 2: Equivalent Solution Routes */}
      {routes.length > 0 && (
        <div className="border-t border-whisper-line pt-3.5 space-y-2" aria-label="等价备选解法">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-stone">等价备选解法</p>
          <ul className="space-y-2">
            {routes.map(item => (
              <li key={item.node_id} className="rounded-xl border border-indigo-200/80 bg-indigo-50/45 p-2.5 text-xs space-y-1">
                <div className="flex items-center gap-1.5">
                  <IconLightbulb size={13} className="text-indigo-700" />
                  <button
                    type="button"
                    onClick={() => jumpNode(item.node_id)}
                    className="font-semibold text-indigo-800 hover:underline text-left"
                  >
                    {item.zh_name || item.name}
                  </button>
                </div>
                {item.expression && <p className="font-mono text-[11px] text-indigo-900/90">{item.expression}</p>}
                {item.note && <p className="leading-5 text-warm-stone">{item.note}</p>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {relations.length > 0 && (
        <div className="border-t border-whisper-line pt-3.5 space-y-2">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-stone">关联概念</p>
          <ul aria-label="与此节点相关的课程关系" className="space-y-2">
            {relations.map(edge => {
              const incoming = edge.target === node.id
              const id = incoming ? edge.source : edge.target
              const relationship = edge.type === 'PREREQUISITE_OF'
                ? (incoming ? '先修概念' : '后续应用')
                : relationLabel(edge.type)
              return (
                <li key={edge.id} className="space-y-0.5 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-md bg-paper-inset border border-whisper-line px-1.5 py-0.5 text-[11px] font-medium text-muted-stone">
                      {relationship}
                    </span>
                    <button
                      type="button"
                      className="text-left text-sm font-medium text-deep-teal hover:text-deep-teal-hover underline decoration-deep-teal/30 underline-offset-4 hover:decoration-deep-teal"
                      onClick={() => jumpNode(id)}
                    >
                      {labels.get(id) || id}
                    </button>
                  </div>
                  {edge.note && (
                    <p className="pl-1 text-[11px] leading-4 text-muted-stone">{edge.note}</p>
                  )}
                </li>
              )
            })}
          </ul>
        </div>
      )}

      {sources.length > 0 && (
        <details className="group rounded-xl border border-whisper-line bg-paper-inset/70 px-3.5 py-2.5 text-sm">
          <summary className="flex cursor-pointer items-center justify-between text-xs font-medium text-deep-teal">
            <span className="inline-flex items-center gap-1.5">
              <IconBook size={13} />
              查看节点依据
            </span>
            <IconChevronDown size={14} className="transition-transform group-open:rotate-180" />
          </summary>
          <div className="mt-2.5 space-y-2 border-t border-whisper-line/70 pt-2.5">
            {sources.map(source => (
              <p key={source.id} className="whitespace-pre-wrap text-xs leading-6 text-warm-stone">
                {source.text}
              </p>
            ))}
          </div>
        </details>
      )}
    </section>
  )
}

export default function ChapterGraph({
  chapter,
  selectedId,
  onSelect,
  recommendation,
  pedagogicalContext = null,
  onNavigateNode,
  children,
}) {
  const node = chapter.nodes.find(item => item.id === selectedId)
  return (
    <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(19rem,24rem)]">
      <KnowledgeNetwork
        chapter={chapter}
        selectedId={selectedId}
        onSelect={onSelect}
        recommendation={recommendation}
      />
      <div className="min-w-0 space-y-4">
        {node && (
          <NodeDetails
            chapter={chapter}
            node={node}
            onSelect={onSelect}
            pedagogicalContext={pedagogicalContext}
            onNavigateNode={onNavigateNode}
          />
        )}
        {children}
      </div>
    </div>
  )
}
