import { useState } from 'react'
import { http } from '../../api/client'
import { IconArrowRight, IconBook, IconCompass, IconMap, IconSearch, IconSpark, IconX } from '../../components/Icons'
import { learningNodeLabel, nodeTypeMeta } from './LearningPath'

function chapterCode(id, index, kind) {
  if (kind === 'topic') {
    const match = /^topic-ch(\d+)$/i.exec(id)
    if (match) return `CH ${match[1]}`
    return `CH ${String(index + 1).padStart(2, '0')}`
  }
  return `大观念 ${index + 1}`
}

function ProgressBar({ group }) {
  const total = Math.max(1, group.node_count)
  const masteredPct = (group.mastered_count / total) * 100
  const practicingPct = (group.practicing_count / total) * 100
  const verifyPct = (group.verify_count / total) * 100
  return (
    <div className="space-y-1.5">
      <div className="flex h-2 w-full overflow-hidden rounded-full bg-paper-inset border border-whisper-line/80">
        {masteredPct > 0 && (
          <div className="bg-success-green transition-all" style={{ width: `${masteredPct}%` }} title={`已掌握 ${group.mastered_count}`} />
        )}
        {practicingPct > 0 && (
          <div className="bg-deep-teal/75 transition-all" style={{ width: `${practicingPct}%` }} title={`练习中 ${group.practicing_count}`} />
        )}
        {verifyPct > 0 && (
          <div className="bg-alert-amber transition-all" style={{ width: `${verifyPct}%` }} title={`待核实 ${group.verify_count}`} />
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-stone">
        <span>
          已掌握 <strong className="font-semibold text-deep-ink">{group.mastered_count}</strong>
          {' · '}练习中 <strong className="font-semibold text-deep-ink">{group.practicing_count}</strong>
          {group.verify_count > 0 && (
            <>
              {' · '}
              <span className="font-medium text-alert-amber">待核实 {group.verify_count}</span>
            </>
          )}
        </span>
        <span className="font-mono">{group.node_count} 节点</span>
      </div>
    </div>
  )
}

export function GraphHybridSearch({ onJumpToNode, compact = false }) {
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState(null)

  async function handleSearch(event) {
    event.preventDefault()
    const trimmed = query.trim()
    if (!trimmed) {
      setResult(null)
      setError('')
      return
    }
    setLoading(true)
    setError('')
    try {
      const data = await http.get(`/api/tutor/graph/search?q=${encodeURIComponent(trimmed)}&limit=6`)
      setResult(data)
    } catch (err) {
      setError(err?.message || '混合检索暂不可用，请稍后再试。')
    } finally {
      setLoading(false)
    }
  }

  function clearSearch() {
    setQuery('')
    setResult(null)
    setError('')
  }

  return (
    <section
      aria-label="搜索全科知识图谱"
      className={compact ? 'space-y-2.5' : 'zb-card border-teal-border/70 bg-pure-surface space-y-3'}
    >
      <form onSubmit={handleSearch} className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[220px]">
          <IconSearch size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-stone" />
          <input
            type="search"
            value={query}
            onChange={event => setQuery(event.target.value)}
            aria-label="搜索知识点、公式或物理问题"
            placeholder='搜知识点、公式或口语问题，如 "F = qE"、"为什么横波能偏振"、"基尔霍夫"'
            className="w-full rounded-xl border border-whisper-line bg-paper-inset/60 py-2 pl-9 pr-8 text-sm text-deep-ink placeholder:text-muted-stone/80 focus:border-deep-teal focus:bg-pure-surface focus:outline-none focus:ring-2 focus:ring-deep-teal/15"
          />
          {query && (
            <button
              type="button"
              onClick={clearSearch}
              aria-label="清空搜索"
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-0.5 text-muted-stone hover:text-deep-ink"
            >
              <IconX size={14} />
            </button>
          )}
        </div>
        <button type="submit" disabled={loading} className="zb-btn-primary zb-btn-sm">
          <IconSearch size={14} />
          {loading ? '检索中…' : '混合检索'}
        </button>
      </form>

      {error && (
        <p role="alert" className="text-xs text-error-red">{error}</p>
      )}

      {result && (
        <div className="space-y-2 border-t border-whisper-line pt-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-stone">
            <span className="inline-flex items-center gap-1.5">
              <IconSpark size={13} className="text-deep-teal" />
              {result.strategy === 'hybrid'
                ? 'BM25 全文 + 向量 HNSW 混合召回（RRF）'
                : result.strategy === 'vector'
                  ? '向量语义召回'
                  : '关键词词法召回'}
              {result.backend ? ` · ${result.backend}` : ''}
            </span>
            <button type="button" onClick={() => setResult(null)} className="text-xs text-deep-teal hover:underline">
              收起结果
            </button>
          </div>

          {result.status === 'insufficient_evidence' || !(result.candidates?.length > 0) ? (
            <p role="status" className="rounded-xl border border-whisper-line bg-paper-inset/70 px-3.5 py-2.5 text-xs leading-5 text-warm-stone">
              当前 AS 物理全科图谱中未找到直接匹配的概念，可尝试输入物理术语或公式，或直接前往 Tutor Chat 提问。
            </p>
          ) : (
            <ul aria-label="混合检索结果" className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {result.candidates.map(item => {
                const node = item.node
                const meta = nodeTypeMeta[node.type] ?? nodeTypeMeta.Concept
                return (
                  <li key={node.id}>
                    <button
                      type="button"
                      onClick={() => {
                        setResult(null)
                        onJumpToNode(node.id)
                      }}
                      className="flex h-full w-full flex-col justify-between gap-1.5 rounded-xl border border-whisper-line bg-paper-inset/45 px-3 py-2.5 text-left transition-all hover:border-deep-teal hover:bg-teal-tint/45"
                    >
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${meta.pill}`}>
                            {meta.short}
                          </span>
                          {typeof item.vector_score === 'number' && (
                            <span className="font-mono text-[10px] text-muted-stone">
                              语义 {(item.vector_score * 100).toFixed(0)}%
                            </span>
                          )}
                        </div>
                        <p className="text-sm font-semibold text-deep-ink leading-snug">
                          {learningNodeLabel(node.id, node.label || node.name, node.zh_name)}
                        </p>
                        {node.zh_name && node.name && (
                          <p className="text-[11px] text-muted-stone truncate">{node.name}</p>
                        )}
                      </div>
                      {node.expression && (
                        <p className="font-mono text-[11px] text-deep-teal truncate">{node.expression}</p>
                      )}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}
    </section>
  )
}

export default function LearningMapOverview({ chapter, onSelectTopic, onSelectBigIdea, onJumpToNode }) {
  const [perspective, setPerspective] = useState('chapters')
  const chapters = chapter.chapters ?? []
  const bigIdeas = chapter.big_ideas ?? []
  const groups = perspective === 'chapters' ? chapters : bigIdeas

  const totals = chapters.reduce(
    (acc, item) => ({
      nodes: acc.nodes + item.node_count,
      mastered: acc.mastered + item.mastered_count,
      practicing: acc.practicing + item.practicing_count,
      verify: acc.verify + item.verify_count,
    }),
    { nodes: 0, mastered: 0, practicing: 0, verify: 0 },
  )

  return (
    <div className="space-y-5">
      <GraphHybridSearch onJumpToNode={onJumpToNode} />

      <section aria-label="全科图谱一级总览" className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-whisper-line bg-pure-surface px-4 py-3.5 shadow-paper sm:px-5">
          <div role="tablist" aria-label="学习地图一级视角" className="inline-flex rounded-xl border border-whisper-line bg-paper-inset p-1">
            <button
              type="button"
              role="tab"
              aria-selected={perspective === 'chapters'}
              onClick={() => setPerspective('chapters')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                perspective === 'chapters'
                  ? 'bg-pure-surface text-deep-teal shadow-sm'
                  : 'text-warm-stone hover:text-deep-ink'
              }`}
            >
              <IconBook size={14} />
              按 {chapters.length} 个章节看
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={perspective === 'big_ideas'}
              onClick={() => setPerspective('big_ideas')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                perspective === 'big_ideas'
                  ? 'bg-pure-surface text-deep-teal shadow-sm'
                  : 'text-warm-stone hover:text-deep-ink'
              }`}
            >
              <IconCompass size={14} />
              按 {bigIdeas.length} 大物理观念看
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs text-warm-stone">
            <span>全科 <strong className="font-semibold text-deep-ink">{totals.nodes}</strong> 核心知识点</span>
            <span aria-hidden="true" className="text-whisper-line">|</span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-success-green" aria-hidden="true" />
              已掌握 {totals.mastered}
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-deep-teal" aria-hidden="true" />
              练习中 {totals.practicing}
            </span>
            {totals.verify > 0 && (
              <span className="inline-flex items-center gap-1 font-medium text-alert-amber">
                <span className="h-2 w-2 rounded-full bg-alert-amber" aria-hidden="true" />
                待核实 {totals.verify}
              </span>
            )}
          </div>
        </div>

        <p className="px-1 text-xs leading-5 text-warm-stone">
          {perspective === 'chapters'
            ? '点击任意章节卡片进入二级交互子图，可按节点类型和关系类型（如先修、需要技能、易混淆对照、等价解法）自由筛选查看。'
            : '从 6 大物理底层观念（守恒律、场与相互作用、波与叠加等）跨章节俯瞰知识网络，帮你打通不同章节的共通解题思路。'}
        </p>

        <ul
          aria-label={perspective === 'chapters' ? '全科章节列表' : '六大物理观念列表'}
          className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3"
        >
          {groups.map((group, index) => (
            <li key={group.id}>
              <button
                type="button"
                onClick={() => (perspective === 'chapters' ? onSelectTopic(group.id) : onSelectBigIdea(group.id))}
                className="group flex h-full w-full flex-col justify-between gap-3.5 rounded-2xl border border-whisper-line bg-pure-surface p-4 text-left shadow-paper transition-all duration-150 hover:-translate-y-0.5 hover:border-deep-teal hover:shadow-paper-md"
              >
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1 rounded-md border border-teal-border/80 bg-teal-tint/60 px-2 py-0.5 font-mono text-[11px] font-semibold text-deep-teal">
                      <IconMap size={12} />
                      {chapterCode(group.id, index, group.kind)}
                    </span>
                    <span className="inline-flex items-center gap-1 text-xs font-medium text-deep-teal opacity-80 group-hover:opacity-100">
                      进入子图
                      <IconArrowRight size={13} className="transition-transform group-hover:translate-x-0.5" />
                    </span>
                  </div>

                  <div>
                    <h2 className="font-serif text-base font-semibold leading-snug text-deep-ink">
                      {group.zh_name || group.name}
                    </h2>
                    {group.zh_name && (
                      <p className="mt-0.5 text-xs text-muted-stone truncate">{group.name}</p>
                    )}
                  </div>

                  <p className="text-xs leading-5 text-warm-stone line-clamp-2">
                    {group.description}
                  </p>
                </div>

                <div className="space-y-2.5 pt-2 border-t border-whisper-line/80">
                  <ProgressBar group={group} />
                  {group.top_bottleneck_label && (
                    <p className="flex items-center justify-between gap-2 rounded-lg bg-paper-inset/80 px-2.5 py-1.5 text-[11px] text-warm-stone">
                      <span className="shrink-0 text-muted-stone">核心枢纽</span>
                      <span className="font-medium text-deep-ink truncate">{group.top_bottleneck_label}</span>
                    </p>
                  )}
                </div>
              </button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  )
}
