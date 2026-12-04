import { useEffect, useState } from 'react'
import { Link, NavLink, Route, Routes, useLocation, useParams, useSearchParams } from 'react-router-dom'
import { http, isMockMode } from '../api/client'
import { labels, actionLabel } from '../features/learning/labels'
import MasteryStatus from '../features/learning/MasteryStatus'
import { LearningPath, learningMapUrl, learningNodeLabel } from '../features/learning/LearningPath'
import ChapterGraph from '../features/learning/ChapterGraph'
import LearningMapOverview, { GraphHybridSearch } from '../features/learning/LearningMapOverview'
import TutorWorkspace from './TutorWorkspace'
import { PracticeDirectory, PracticeWorkspace } from './PracticeWorkspace'
import ChatWorkspace from './ChatWorkspace'
import Notes from './Notes'
import { AppProvider, useApp } from '../store/AppStore'
import { Toast } from '../components/ui'
import RichText from '../components/RichText'
import {
  BreadcrumbBack,
  DifficultyPill,
  PageHeader,
  QuestionFigure,
  ResourceStateCard,
  StatusPill,
  observationTone,
} from '../components/LearningUI'
import {
  IconAlert,
  IconArchive,
  IconArrowLeft,
  IconArrowRight,
  IconBook,
  IconChat,
  IconCheckCircle,
  IconCompass,
  IconHome,
  IconLayers,
  IconLightbulb,
  IconMap,
  IconNote,
  IconRefresh,
  IconReview,
  IconSettings,
  IconSpark,
  NomeMark,
} from '../components/Icons'

// Old stored stems may contain HTML; display text without executing stored markup.
function readable(value) {
  return new DOMParser().parseFromString(String(value ?? ''), 'text/html').body.textContent || ''
}

function useResource(path) {
  const [result, setResult] = useState(null)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    if (!path) return
    let current = true
    if (isMockMode) {
      setResult({ path, revision, error: '请连接教学服务。正式学习入口不使用模拟记录。' })
      return
    }
    http.get(path)
      .then(value => { if (current) setResult({ path, revision, value }) })
      .catch(e => {
        if (current) {
          setResult({
            path,
            revision,
            error: e.status === 404 || e.status === 503 ? '教学服务尚未就绪，请检查配置后重试。' : e.message,
          })
        }
      })
    return () => { current = false }
  }, [path, revision])
  const current = result && result.path === path && result.revision === revision ? result : null
  return { value: current?.value, error: current?.error, retry: () => setRevision(v => v + 1) }
}

function Loading({ resource, message }) {
  return <ResourceStateCard error={resource.error} message={message} retry={resource.retry} />
}

function Observations({ learning, records = [], retry }) {
  if (learning.status !== 'ready') {
    return (
      <section className="zb-card" role="status">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-whisper-line">
          <div className="flex items-center gap-2">
            <IconCompass size={18} className="text-deep-teal" />
            <h2 className="zb-section-title">学习观察</h2>
          </div>
          <StatusPill tone={learning.status === 'syncing' ? 'amber' : 'stone'}>
            {learning.status === 'syncing' ? '同步中' : '暂不可用'}
          </StatusPill>
        </div>
        <p className="mt-4 text-sm leading-6 text-warm-stone">
          {learning.status === 'syncing'
            ? '答案已保存，学习观察正在同步。'
            : '学习观察暂不可用，已保存的作答仍然保留。'}
        </p>
        <button type="button" className="zb-btn-ghost zb-btn-sm mt-4" onClick={retry}>
          <IconRefresh size={14} />
          重新读取学习观察
        </button>
      </section>
    )
  }

  return (
    <section className="zb-card">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-4 border-b border-whisper-line">
        <div className="flex items-center gap-2">
          <IconCompass size={18} className="text-deep-teal" />
          <h2 className="zb-section-title">学习观察</h2>
        </div>
        <span className="text-xs text-muted-stone">依据已保存作答实时整理</span>
      </div>

      {!learning.states.length && (
        <p className="mt-4 text-sm text-warm-stone">尚无已结算的学习证据，请先尝试一道题。</p>
      )}

      <div className="divide-y divide-whisper-line">
        {learning.states.map(state => {
          const settledRecord = records.find(r => r.nodeId === state.node_id && r.status === 'settled')
          return (
            <article key={state.node_id} className="py-5 first:pt-4 last:pb-0 space-y-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-base font-semibold text-deep-ink">
                  {learningNodeLabel(state.node_id)}
                </h3>
                {state.observations.length > 0 && (
                  <span className="font-mono text-xs tabular-nums text-muted-stone">
                    {state.observations.length} 条已结算记录
                  </span>
                )}
              </div>

              <MasteryStatus state={state} />

              {!state.observations.length ? (
                <p className="text-sm text-warm-stone">尚无已结算的学习证据，请先尝试一道题。</p>
              ) : (
                <ul className="divide-y divide-whisper-line/70 rounded-xl border border-whisper-line bg-pure-surface overflow-hidden">
                  {state.observations.map((o, idx) => (
                    <li
                      key={o.episode_id}
                      className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-sm transition-colors hover:bg-paper-inset/70"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="font-mono text-[11px] tabular-nums text-muted-stone w-5">
                          {String(idx + 1).padStart(2, '0')}
                        </span>
                        <StatusPill tone={observationTone(o.status)}>
                          {labels[o.status] || '证据不足'}
                        </StatusPill>
                      </div>
                      <Link
                        className="inline-flex items-center gap-1 text-xs font-medium text-deep-teal hover:text-deep-teal-hover"
                        to={`/summary/${o.episode_id}`}
                      >
                        查看对应记录
                        <IconArrowRight size={13} />
                      </Link>
                    </li>
                  ))}
                </ul>
              )}

              <div className="flex items-center gap-2.5 rounded-xl bg-teal-tint/65 border border-teal-border/70 px-3.5 py-2.5 text-sm text-deep-ink">
                <IconSpark size={15} className="text-deep-teal" />
                <p className="font-medium">
                  下一步：{actionLabel[state.next_action] || '继续收集学习证据'}
                </p>
              </div>

              {state.hypotheses.map(h => (
                <div
                  key={h.inference_id}
                  className="rounded-xl border border-amber-border bg-amber-tint/55 p-4 space-y-2"
                >
                  <p className="text-sm leading-6 text-deep-ink">{h.explanation}</p>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <p className="text-xs text-alert-amber">待验证的教学解释，可以纠正。</p>
                    {settledRecord && (
                      <Link
                        className="zb-link text-xs"
                        to={`/tutor?episodeId=${settledRecord.id}`}
                      >
                        查看或纠正这条解释
                      </Link>
                    )}
                  </div>
                </div>
              ))}
            </article>
          )
        })}
      </div>
    </section>
  )
}

function Records({ records, errors = false, nextQuestionId = null }) {
  const items = errors ? records.filter(r => r.incorrectCount > 0) : records
  return (
    <section className="zb-card">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-4 border-b border-whisper-line">
        <div className="flex items-center gap-2">
          <IconReview size={18} className="text-deep-teal" />
          <h2 className="zb-section-title">{errors ? '需要回顾的作答' : '已保存的练习'}</h2>
        </div>
        <span className="font-mono text-xs tabular-nums text-muted-stone">
          {items.length} 条记录
        </span>
      </div>

      {errors && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-border/80 bg-amber-tint/45 px-4 py-3 text-xs leading-6 text-deep-ink">
          <p className="min-w-0 flex-1">
            <strong className="font-semibold">关于重做与掌握度：</strong>
            重做原题用于复盘思路、排查失误，<strong>不会立即提升该知识点的掌握度或置信度</strong>（系统会保留重复内容标记）。完成一道新的同类题才会产生新的掌握度证据。
          </p>
          {nextQuestionId && (
            <Link
              className="zb-btn-soft zb-btn-sm shrink-0"
              to={`/tutor?questionId=${encodeURIComponent(nextQuestionId)}`}
            >
              去做新题验证掌握度
              <IconArrowRight size={13} />
            </Link>
          )}
        </div>
      )}

      {!items.length ? (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 text-sm text-warm-stone">
          <p>{errors ? '目前没有曾答错的记录，继续保持！' : '暂无记录。'}</p>
          {errors && (
            <Link className="zb-btn-ghost zb-btn-sm" to="/bank">
              去题库挑新题
              <IconArrowRight size={13} />
            </Link>
          )}
        </div>
      ) : (
        <div className="divide-y divide-whisper-line/80">
          {items.map(r => {
            const settled = r.status === 'settled'
            return (
              <article
                className="py-4 first:pt-4 last:pb-0 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
                key={r.id}
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <p className="text-sm sm:text-[15px] leading-6 font-medium text-deep-ink line-clamp-2">
                    {r.title}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusPill tone={settled ? 'green' : 'amber'}>
                      {settled ? '已结算' : '进行中'}
                    </StatusPill>
                    {r.nodeId && (
                      <span className="rounded-md bg-paper-inset border border-whisper-line px-2 py-0.5 text-[11px] text-warm-stone">
                        {learningNodeLabel(r.nodeId)}
                      </span>
                    )}
                    <p className="font-mono text-xs tabular-nums text-muted-stone">
                      {r.attemptCount} 次作答{errors ? ` · 错 ${r.incorrectCount} 次` : ''} · 已提供 {r.helpCount} 次帮助
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <Link
                    className={settled ? 'zb-btn-ghost zb-btn-sm' : 'zb-btn-soft zb-btn-sm'}
                    to={settled ? `/summary/${r.id}` : `/tutor?episodeId=${r.id}`}
                  >
                    {settled ? '查看摘要' : '继续练习'}
                    <IconArrowRight size={13} />
                  </Link>
                  {errors && r.eligible && (
                    <Link
                      className="zb-btn-soft zb-btn-sm"
                      title="重做原题仅用于巩固思路，不会直接更新掌握度或置信度"
                      to={`/tutor?questionId=${encodeURIComponent(r.questionId)}`}
                    >
                      重做原题（不升掌握度）
                    </Link>
                  )}
                  {errors && (
                    <Link
                      className="zb-btn-text zb-btn-sm"
                      to={`/chat?draft=${encodeURIComponent(`这道题我之前答错了，请帮我复盘核心思路和易错点：${String(r.title).slice(0, 140)}`)}`}
                    >
                      问 Tutor 复盘
                    </Link>
                  )}
                </div>
              </article>
            )
          })}
        </div>
      )}
    </section>
  )
}

function Overview({ kind = 'home' }) {
  const data = useResource('/api/learning/overview')
  if (!data.value) return <Loading resource={data} />
  const v = data.value
  const openPractices = v.openPractices ?? []
  const openEpisode = v.records.find(r => r.status !== 'settled')
  const wrongRecords = v.records.filter(r => r.incorrectCount > 0)
  const isColdStart = v.records.length === 0 && openPractices.length === 0
  const nextQuestion = v.next[0] ?? null

  const eyebrow = kind === 'profile' ? '学习档案 · OBSERVATIONS' : kind === 'errors' ? '复盘与回顾 · REVIEW' : 'KNOWME TUTOR · 学习空间'
  const title = kind === 'profile' ? '我的学习观察' : kind === 'errors' ? '作答回顾' : '从一次理解，走向下一步'

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow={eyebrow}
        title={title}
        subtitle="用已保存的作答与帮助记录理解学习变化。未知会保留为未知。"
        action={kind === 'profile' && (
          <Link className="zb-btn-soft" to={learningMapUrl()}>
            <IconMap size={16} />
            打开学习地图
          </Link>
        )}
      />

      {kind === 'home' && isColdStart && (
        <section
          aria-label="新同学快速开始"
          className="zb-card border-teal-border/90 bg-gradient-to-br from-pure-surface via-pure-surface to-teal-tint/65 space-y-4"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1.5 max-w-2xl">
              <div className="inline-flex items-center gap-1.5 rounded-full bg-teal-tint border border-teal-border px-2.5 py-0.5 text-[11px] font-semibold text-deep-teal">
                <IconSpark size={12} />
                <span>快速上手 · 三步开启学习闭环</span>
              </div>
              <h2 className="font-serif text-lg sm:text-xl font-semibold text-deep-ink">
                还没有作答记录？先选一个轻松的起点
              </h2>
              <p className="text-sm leading-6 text-warm-stone">
                先完成 2 道热身题或按章节练一题，结算后可立即看参考解析并自动生成你的第一份学习观察；遇到卡壳随时把题目带进 Tutor Chat 追问。
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 pt-1">
            <Link className="zb-btn-primary" to="/tasks">
              做一套热身练习
              <IconArrowRight size={15} />
            </Link>
            <Link className="zb-btn-soft" to="/bank">
              按章节挑题练（{v.catalog.length} 题）
            </Link>
            <Link className="zb-btn-ghost" to="/chat">
              直接问 Tutor
            </Link>
          </div>
        </section>
      )}

      {kind === 'home' && !isColdStart && v.learning.status === 'ready' && (() => {
        if (openPractices.length > 0) {
          const pendingPractice = openPractices[0]
          return (
            <section aria-label="下一步建议" className="zb-card !py-4 border-teal-border/80 bg-teal-tint/35 flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-0.5 min-w-0">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-deep-teal">推荐下一步 · 继续未完成套题</p>
                <p className="text-sm font-medium text-deep-ink">
                  「{pendingPractice.title}」（共 {pendingPractice.questionCount} 题）尚未交卷，完成后可一键带进 Tutor 复盘。
                </p>
              </div>
              <Link className="zb-btn-primary zb-btn-sm shrink-0" to={`/practice/${encodeURIComponent(pendingPractice.practiceId)}`}>
                继续本套练习
                <IconArrowRight size={14} />
              </Link>
            </section>
          )
        }
        if (openEpisode) {
          return (
            <section aria-label="下一步建议" className="zb-card !py-4 border-teal-border/80 bg-teal-tint/35 flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-0.5 min-w-0 flex-1">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-deep-teal">推荐下一步 · 继续未结算题目</p>
                <p className="text-sm font-medium text-deep-ink line-clamp-1">{openEpisode.title}</p>
              </div>
              <Link className="zb-btn-primary zb-btn-sm shrink-0" to={`/tutor?episodeId=${encodeURIComponent(openEpisode.id)}`}>
                回到这道题
                <IconArrowRight size={14} />
              </Link>
            </section>
          )
        }
        if (wrongRecords.length > 0) {
          return (
            <section aria-label="下一步建议" className="zb-card !py-4 border-amber-border/80 bg-amber-tint/40 flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-0.5 min-w-0 flex-1">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-alert-amber">推荐下一步 · 错题复盘与新题验证</p>
                <p className="text-sm text-deep-ink">
                  你有 <span className="font-semibold">{wrongRecords.length}</span> 条曾答错的记录，可先复盘思路，再用新题验证掌握度。
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <Link className="zb-btn-ghost zb-btn-sm" to="/errors">去复盘错题</Link>
                {nextQuestion && (
                  <Link className="zb-btn-primary zb-btn-sm" to={`/tutor?questionId=${encodeURIComponent(nextQuestion.id)}`}>
                    做新题验证
                    <IconArrowRight size={14} />
                  </Link>
                )}
              </div>
            </section>
          )
        }
        if (nextQuestion) {
          return (
            <section aria-label="下一步建议" className="zb-card !py-4 border-teal-border/80 bg-teal-tint/35 flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-0.5 min-w-0 flex-1">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-deep-teal">推荐下一步 · 挑战新题</p>
                <p className="text-sm font-medium text-deep-ink line-clamp-1">{nextQuestion.title}</p>
              </div>
              <Link className="zb-btn-primary zb-btn-sm shrink-0" to={`/tutor?questionId=${encodeURIComponent(nextQuestion.id)}`}>
                开始练习
                <IconArrowRight size={14} />
              </Link>
            </section>
          )
        }
        return null
      })()}

      {kind === 'home' && (
        <div className="grid gap-4 md:grid-cols-2">
          <section className="zb-card relative overflow-hidden border-teal-border/80 bg-gradient-to-br from-pure-surface via-pure-surface to-teal-tint/70 flex flex-col justify-between gap-4">
            <div className="flex items-start gap-3.5">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-teal-tint border border-teal-border text-deep-teal">
                <IconChat size={20} />
              </div>
              <div className="min-w-0">
                <h2 className="zb-section-title">问 Tutor</h2>
                <p className="mt-1 text-sm leading-6 text-warm-stone">
                  答疑，或带着已交卷的练习来复盘。
                </p>
              </div>
            </div>
            <div className="flex justify-end">
              <Link className="zb-btn-primary" to="/chat">
                打开 Tutor Chat
                <IconArrowRight size={15} />
              </Link>
            </div>
          </section>

          <section className="zb-card flex flex-col justify-between gap-4">
            <div className="flex items-start gap-3.5">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-paper-inset border border-whisper-line text-deep-ink">
                <IconLayers size={20} />
              </div>
              <div className="min-w-0">
                <h2 className="zb-section-title">整套练习</h2>
                <p className="mt-1 text-sm leading-6 text-warm-stone">
                  集中练习，完成后逐题回顾。
                </p>
              </div>
            </div>
            <div className="flex justify-end">
              <Link className="zb-btn-ghost" to="/tasks">
                进入整套练习
                <IconArrowRight size={15} />
              </Link>
            </div>
          </section>
        </div>
      )}

      {kind === 'home' ? (
        <div className="grid gap-6 lg:grid-cols-12 items-start">
          <div className="lg:col-span-7 space-y-6">
            <Observations learning={v.learning} records={v.records} retry={data.retry} />
            <Records records={v.records} errors={false} />
          </div>

          <div className="lg:col-span-5 space-y-6">
            <section className="zb-card">
              <div className="flex items-center justify-between gap-2 pb-4 border-b border-whisper-line">
                <div className="flex items-center gap-2">
                  <IconBook size={18} className="text-deep-teal" />
                  <h2 className="zb-section-title">可尝试的教学练习</h2>
                </div>
                <span className="font-mono text-xs tabular-nums text-muted-stone">
                  共 {v.catalog.length} 题
                </span>
              </div>

              <div className="mt-3 divide-y divide-whisper-line/70">
                {(v.next.length ? v.next : v.catalog).slice(0, 6).map(q => (
                  <Link
                    key={q.id}
                    to={`/tutor?questionId=${q.id}`}
                    className="group block py-3.5 first:pt-2 last:pb-1 transition-colors"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <DifficultyPill difficulty={q.difficulty} />
                          {q.hasImage && <StatusPill tone="stone" dot={false}>含配图</StatusPill>}
                        </div>
                        <p className="text-sm leading-6 text-deep-ink group-hover:text-deep-teal transition-colors line-clamp-2">
                          {q.title}
                        </p>
                      </div>
                      <span className="mt-1 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-whisper-line bg-paper-inset text-warm-stone transition-colors group-hover:border-teal-border group-hover:bg-teal-tint group-hover:text-deep-teal">
                        <IconArrowRight size={14} />
                      </span>
                    </div>
                  </Link>
                ))}
              </div>

              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-paper-inset border border-whisper-line/80 px-3.5 py-2.5 text-xs leading-5 text-warm-stone">
                <span>
                  {v.learning.status !== 'ready'
                    ? '观察恢复后再安排下一步。'
                    : v.next.length
                      ? `还有 ${v.next.length} 道未记录作答的开放题。`
                      : '暂无尚未尝试的开放题；再次练习会保留重复内容标记。'}
                </span>
                {v.catalog.length > 6 && (
                  <Link className="zb-link font-medium shrink-0" to="/bank">
                    浏览全部题库
                  </Link>
                )}
              </div>
            </section>

            <section className="zb-inset space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-deep-ink">章节知识图谱</span>
                <Link className="zb-link text-xs" to={learningMapUrl()}>
                  打开地图
                </Link>
              </div>
              <p className="text-xs leading-5 text-warm-stone">
                沿先修概念关系查看掌握状态与推荐复测路径。
              </p>
            </section>
          </div>
        </div>
      ) : (
        <>
          <Observations learning={v.learning} records={v.records} retry={data.retry} />
          <Records records={v.records} errors={kind === 'errors'} nextQuestionId={nextQuestion?.id ?? null} />
        </>
      )}

      {v.hasLegacyHistory && (
        <footer className="pt-2 border-t border-whisper-line/80 flex items-center justify-between text-xs text-muted-stone">
          <Link
            className="inline-flex items-center gap-1.5 text-warm-stone hover:text-deep-teal transition-colors"
            to="/history"
          >
            <IconArchive size={14} />
            <span>查阅旧版记录（不参与当前学习观察）</span>
          </Link>
        </footer>
      )}
    </div>
  )
}

function Summary() {
  const { id } = useParams()
  const data = useResource('/api/learning/summary/' + encodeURIComponent(id))
  if (!data.value) {
    return (
      <div className="space-y-4">
        <Loading resource={data} />
        <Link className="zb-link text-sm" to={`/history/sessions/${encodeURIComponent(id)}`}>
          这是旧版记录？前往历史区查阅
        </Link>
      </div>
    )
  }
  const { episode: e, learning: l } = data.value

  return (
    <div className="space-y-6">
      <BreadcrumbBack to={e.practiceSetId ? `/practice/${encodeURIComponent(e.practiceId)}` : '/profile'}>
        {e.practiceSetId ? '返回本套练习' : '返回学习观察'}
      </BreadcrumbBack>

      <PageHeader
        eyebrow="练习回执 · SUMMARY"
        title="本次练习摘要"
      />

      <section className="zb-card space-y-5">
        <div className="space-y-2.5 pb-4 border-b border-whisper-line">
          <div className="flex flex-wrap items-center gap-2">
            <DifficultyPill difficulty={e.question.difficulty} />
            <StatusPill tone="teal" dot={false}>已保存轨迹</StatusPill>
          </div>
          <h2 className="text-base sm:text-[17px] leading-7 font-medium text-deep-ink">
            {e.question.content}
          </h2>
          <QuestionFigure
            image={e.question.image}
            imageDescription={e.question.imageDescription}
            compact
          />
        </div>

        {e.solution && (
          <section
            aria-label="参考答案与解析"
            className="rounded-xl border border-green-border/90 bg-green-tint/45 p-4 space-y-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-deep-ink">
                <IconCheckCircle size={15} className="text-success-green" />
                参考答案与解析
              </span>
              <StatusPill tone="green" dot={false}>
                正确答案：{e.solution.correctLabel}
              </StatusPill>
            </div>
            <p className="rounded-lg border border-green-border/70 bg-pure-surface/85 px-3 py-2 text-sm font-medium text-deep-ink">
              {e.solution.correctLabel}. {e.solution.correctOption}
            </p>
            {e.solution.keyPoint && (
              <p className="text-xs font-medium text-deep-teal">考查要点：{e.solution.keyPoint}</p>
            )}
            {e.solution.explanation && (
              <RichText content={e.solution.explanation} className="text-sm text-deep-ink" />
            )}
          </section>
        )}

        <ol className="space-y-3">
          {e.actions.map(a => {
            const event = a.event.payload
            if (event.type === 'attempt.recorded') {
              const correct = event.verdict === 'correct'
              const result = correct ? '正确' : '尚未正确'
              const assistance = event.assistance === 'help_available' ? '（此前已提供帮助）' : ''
              return (
                <li
                  key={a.seq}
                  className={`flex items-start gap-3 rounded-xl border px-4 py-3 text-sm ${
                    correct
                      ? 'bg-green-tint/60 border-green-border text-deep-ink'
                      : 'bg-paper-inset border-whisper-line text-deep-ink'
                  }`}
                >
                  {correct
                    ? <IconCheckCircle size={17} className="mt-0.5 text-success-green" />
                    : <IconAlert size={17} className="mt-0.5 text-alert-amber" />}
                  <span>第 {event.ordinal} 次作答：{result}{assistance}</span>
                </li>
              )
            }
            if (a.help) {
              return (
                <li
                  key={a.seq}
                  className="rounded-xl border border-teal-border/70 bg-teal-tint/45 px-4 py-3 text-sm space-y-1.5"
                >
                  <div className="flex items-center gap-1.5 font-medium text-deep-teal">
                    <IconLightbulb size={15} />
                    <span>{a.help.title || `提示 ${a.help.level}`}</span>
                  </div>
                  <RichText content={a.help.content} className="text-sm text-deep-ink" />
                </li>
              )
            }
            if (a.artifact?.content) {
              return (
                <li
                  key={a.seq}
                  className="rounded-xl border border-whisper-line bg-paper-inset px-4 py-3 text-sm text-deep-ink"
                >
                  <RichText content={a.artifact.content} className="text-sm text-deep-ink" />
                </li>
              )
            }
            const text = event.type === 'episode.settled' ? '本题已结算' : '已提供帮助'
            return (
              <li
                key={a.seq}
                className="rounded-xl border border-whisper-line bg-paper-inset px-4 py-3 text-sm leading-6 text-warm-stone whitespace-pre-wrap"
              >
                {text}
              </li>
            )
          })}
        </ol>

        <div className="pt-2 flex flex-wrap gap-3">
          <Link className="zb-btn-ghost" to={`/tutor?episodeId=${e.episodeId}`}>
            查看完整练习与教学解释
          </Link>
          {e.practiceSetId && (
            <Link className="zb-btn-primary" to={`/practice/${encodeURIComponent(e.practiceId)}`}>
              返回本套练习
            </Link>
          )}
        </div>
      </section>

      <Observations
        learning={{ status: l.synchronized ? 'ready' : 'syncing', states: l.synchronized ? [l.state] : [] }}
        retry={data.retry}
      />
    </div>
  )
}

function Library({ legacyEntry = false }) {
  const data = useResource('/api/learning/library')
  const { id } = useParams()
  const [searchParams] = useSearchParams()
  const initialQuery = searchParams.get('q') || searchParams.get('nodeId') || ''
  const [query, setQuery] = useState(initialQuery)
  const [selectedSet, setSelectedSet] = useState('all')
  const [difficulty, setDifficulty] = useState('all')
  const [onlyImages, setOnlyImages] = useState(false)
  const [onlyEligible, setOnlyEligible] = useState(false)
  const [visibleLimit, setVisibleLimit] = useState(24)

  useEffect(() => {
    if (initialQuery) setQuery(initialQuery)
  }, [initialQuery])

  if (!data.value) return <Loading resource={data} />
  const baseRows = legacyEntry
    ? data.value.filter(s => s.id === id || s.taskId === id || s.questions.some(q => q.id === id))
    : data.value

  const totalEligible = baseRows.reduce((sum, s) => sum + s.questions.filter(q => q.eligible).length, 0)
  const totalImages = baseRows.reduce((sum, s) => sum + s.questions.filter(q => Boolean(q.image)).length, 0)
  const needle = query.trim().toLowerCase()

  const filteredRows = legacyEntry ? baseRows : baseRows
    .filter(s => selectedSet === 'all' || s.id === selectedSet)
    .map(s => ({
      ...s,
      questions: s.questions.filter(q => {
        if (onlyEligible && !q.eligible) return false
        if (onlyImages && !q.image) return false
        if (difficulty !== 'all' && String(q.difficulty) !== difficulty) return false
        if (!needle) return true
        return [q.content, q.topic, q.chapter, q.knowledgeNodeId, q.id, s.title]
          .some(v => typeof v === 'string' && v.toLowerCase().includes(needle))
      }),
    }))
    .filter(s => s.questions.length > 0)

  const matchedCount = filteredRows.reduce((sum, s) => sum + s.questions.length, 0)
  let remaining = legacyEntry ? Number.POSITIVE_INFINITY : visibleLimit
  const pagedRows = []
  for (const s of filteredRows) {
    if (remaining <= 0) break
    const slice = s.questions.slice(0, remaining)
    pagedRows.push({ ...s, questions: slice, totalInSet: s.questions.length })
    remaining -= slice.length
  }
  const shownCount = pagedRows.reduce((sum, s) => sum + s.questions.length, 0)

  const resetLimit = () => setVisibleLimit(24)

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="课程题库 · LIBRARY"
        title={legacyEntry ? '旧练习入口已迁移' : '题库查阅与练习'}
        subtitle={legacyEntry
          ? '已开放的题目可直接进入教学练习，其他题目可供查阅。'
          : `共 ${totalEligible} 道开放教学练习题 · 含 ${totalImages} 道配图题。支持按题集、难度与关键词筛选。`}
      />

      {!legacyEntry && baseRows.length > 0 && (
        <section aria-label="题库筛选" className="zb-card !p-4 space-y-3">
          <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(14rem,20rem)]">
            <input
              type="search"
              aria-label="搜索题库"
              placeholder="搜索题干、知识点、章节或题号…"
              value={query}
              onChange={e => { setQuery(e.target.value); resetLimit() }}
              className="zb-input text-sm"
            />
            <select
              aria-label="按题集筛选"
              value={selectedSet}
              onChange={e => { setSelectedSet(e.target.value); resetLimit() }}
              className="zb-input text-sm"
            >
              <option value="all">全部题集（{baseRows.length} 套）</option>
              {baseRows.map(s => (
                <option key={s.id} value={s.id}>
                  {s.title}（{s.questions.length} 题）
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="按难度筛选">
              {[
                ['all', '全部难度'],
                ['1', '简单'],
                ['2', '中等'],
                ['3', '困难'],
              ].map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => { setDifficulty(value); resetLimit() }}
                  className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                    difficulty === value
                      ? 'bg-deep-teal text-white'
                      : 'bg-paper-inset text-warm-stone hover:text-deep-ink'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-4 text-xs text-warm-stone">
              <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  className="h-3.5 w-3.5 rounded accent-deep-teal"
                  checked={onlyImages}
                  onChange={e => { setOnlyImages(e.target.checked); resetLimit() }}
                />
                仅看含图题
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  className="h-3.5 w-3.5 rounded accent-deep-teal"
                  checked={onlyEligible}
                  onChange={e => { setOnlyEligible(e.target.checked); resetLimit() }}
                />
                仅看已开放练习
              </label>
              <span className="font-mono tabular-nums text-muted-stone">
                匹配 {matchedCount} 题
              </span>
            </div>
          </div>
        </section>
      )}

      {legacyEntry && !pagedRows.length && (
        <section className="zb-card flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-warm-stone">旧链接没有匹配的可练内容。</p>
          <Link className="zb-btn-ghost zb-btn-sm" to="/bank">查看题库</Link>
        </section>
      )}

      {!legacyEntry && !pagedRows.length && (
        <section className="zb-card flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-warm-stone">没有找到匹配的题目，请调整筛选条件。</p>
          <button
            type="button"
            className="zb-btn-ghost zb-btn-sm"
            onClick={() => { setQuery(''); setSelectedSet('all'); setDifficulty('all'); setOnlyImages(false); setOnlyEligible(false); resetLimit() }}
          >
            重置筛选
          </button>
        </section>
      )}

      {pagedRows.map(s => (
        <section key={s.id} className="zb-card">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-4 border-b border-whisper-line">
            <h2 className="zb-section-title">{s.title}</h2>
            <span className="font-mono text-xs tabular-nums text-muted-stone">
              {s.totalInSet} 题
            </span>
          </div>

          <div className="divide-y divide-whisper-line/80">
            {s.questions.map((q, idx) => (
              <article key={q.id} className="py-5 first:pt-4 last:pb-0 space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs tabular-nums text-muted-stone">
                    #{String(idx + 1).padStart(2, '0')}
                  </span>
                  <DifficultyPill difficulty={q.difficulty} />
                  {q.eligible ? (
                    <StatusPill tone="teal">已开放教学</StatusPill>
                  ) : (
                    <StatusPill tone="stone" dot={false}>仅供查阅</StatusPill>
                  )}
                  {q.image && <StatusPill tone="stone" dot={false}>含配图</StatusPill>}
                  {q.topic && <span className="text-xs text-muted-stone">{q.topic}</span>}
                </div>

                <p className="text-[15px] leading-7 text-deep-ink">{readable(q.content)}</p>

                <QuestionFigure
                  image={q.image}
                  imageDescription={q.imageDescription}
                  compact
                />

                {q.options?.length > 0 && (
                  <ul className="grid gap-2 sm:grid-cols-2 pt-1">
                    {q.options.map((o, i) => (
                      <li
                        key={i}
                        className="flex items-baseline gap-2.5 rounded-lg border border-whisper-line/80 bg-paper-inset/60 px-3 py-2 text-sm text-deep-ink"
                      >
                        <span className="font-mono text-xs font-semibold text-warm-stone">
                          {String.fromCharCode(65 + i)}.
                        </span>
                        <span>{o}</span>
                      </li>
                    ))}
                  </ul>
                )}

                <div className="pt-1">
                  {q.eligible ? (
                    <Link className="zb-btn-primary zb-btn-sm" to={`/tutor?questionId=${q.id}`}>
                      进入教学练习
                      <IconArrowRight size={14} />
                    </Link>
                  ) : (
                    <p className="text-xs text-muted-stone">仅供查阅 · 非选择题型将在后续版本开放</p>
                  )}
                </div>
              </article>
            ))}
          </div>
        </section>
      ))}

      {!legacyEntry && shownCount < matchedCount && (
        <div className="flex justify-center pt-1">
          <button
            type="button"
            className="zb-btn-ghost"
            onClick={() => setVisibleLimit(v => v + 24)}
          >
            加载更多题目（已显示 {shownCount} / {matchedCount}）
          </button>
        </div>
      )}
    </div>
  )
}

function History() {
  const data = useResource('/api/learning/history')
  if (!data.value) return <Loading resource={data} />

  // Note: Strictly read-only archive view (no interactive buttons).
  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="只读归档 · ARCHIVE"
        title="旧版记录 · 只读"
        subtitle="以下是旧协议记录，不参与当前学习观察，也不自动转换为新的能力证据。"
      />

      <div className="grid gap-5 lg:grid-cols-3 items-start">
        <section className="zb-card space-y-3">
          <div className="flex items-center justify-between pb-3 border-b border-whisper-line">
            <h2 className="zb-section-title">历史练习</h2>
            <span className="font-mono text-xs tabular-nums text-muted-stone">
              {data.value.sessions.length}
            </span>
          </div>
          {data.value.sessions.length === 0 ? (
            <p className="text-sm text-muted-stone">暂无旧版练习。</p>
          ) : (
            <ul className="divide-y divide-whisper-line/70">
              {data.value.sessions.map(s => (
                <li key={s.id} className="py-2.5 first:pt-0 last:pb-0">
                  <Link
                    className="zb-link text-sm font-mono break-all"
                    to={`/history/sessions/${encodeURIComponent(s.id)}`}
                  >
                    {s.id}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="zb-card space-y-3">
          <div className="flex items-center justify-between pb-3 border-b border-whisper-line">
            <h2 className="zb-section-title">历史错题</h2>
            <span className="font-mono text-xs tabular-nums text-muted-stone">
              {data.value.errors.length}
            </span>
          </div>
          {data.value.errors.length === 0 ? (
            <p className="text-sm text-muted-stone">暂无旧版错题。</p>
          ) : (
            <ul className="divide-y divide-whisper-line/70">
              {data.value.errors.map(e => (
                <li key={e.id} className="py-2.5 first:pt-0 last:pb-0 text-sm text-warm-stone">
                  <span className="font-mono text-deep-ink">{e.questionId}</span> · 旧状态：{e.status}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="zb-card space-y-3">
          <div className="flex items-center justify-between pb-3 border-b border-whisper-line">
            <h2 className="zb-section-title">历史任务</h2>
            <span className="font-mono text-xs tabular-nums text-muted-stone">
              {data.value.tasks.length}
            </span>
          </div>
          {data.value.tasks.length === 0 ? (
            <p className="text-sm text-muted-stone">暂无旧版任务。</p>
          ) : (
            <ul className="divide-y divide-whisper-line/70">
              {data.value.tasks.map(t => (
                <li key={t.id} className="py-2.5 first:pt-0 last:pb-0 text-sm text-warm-stone">
                  <span className="font-medium text-deep-ink">{t.payload.title}</span> · 旧状态：{t.payload.status}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  )
}

function HistoricalSession() {
  const { id } = useParams()
  const data = useResource('/api/learning/history/sessions/' + encodeURIComponent(id))
  if (!data.value) return <Loading resource={data} />
  const r = data.value.record

  return (
    <div className="space-y-6">
      <BreadcrumbBack to="/history">返回历史记录</BreadcrumbBack>
      <PageHeader
        eyebrow="只读归档 · LEGACY SESSION"
        title="旧版练习记录"
        subtitle="原样保留旧判分和提示计数；这些不是新协议的学习证据。"
      />
      <section className="zb-card space-y-4">
        <h2 className="zb-section-title pb-3 border-b border-whisper-line">{r.taskTitle || data.value.id}</h2>
        <div className="divide-y divide-whisper-line/80">
          {(r.questions || []).map(q => (
            <article key={q.id} className="py-4 first:pt-0 last:pb-0 space-y-2">
              <p className="text-sm sm:text-[15px] leading-7 text-deep-ink">{readable(q.content)}</p>
              <p className="font-mono text-xs text-muted-stone">
                旧结果：{q.result?.status ?? '未记录'} · 旧提示计数：{q.result?.hintsUsed ?? '未知'}
              </p>
            </article>
          ))}
        </div>
      </section>
    </div>
  )
}

function NotesContent() {
  const { bootStatus, bootError, retryBootstrap, toast } = useApp()
  if (bootStatus !== 'ready') return <Loading resource={{ error: bootError?.message, retry: retryBootstrap }} />
  return (
    <>
      <Notes mode="student" />
      <Toast toast={toast} />
    </>
  )
}

const TONE_PRESETS = [
  {
    id: 'pragmatic',
    value: 20,
    label: '务实',
    badge: '简洁直接',
    desc: '聚焦物理概念与关键推导，言简意赅、少寒暄，适合追求高效刷题与快速定位问题。',
  },
  {
    id: 'default',
    value: 50,
    label: '默认',
    badge: '自然平衡',
    desc: '讲解清晰温和，兼顾逻辑严谨与适度肯定，适合日常系统学习。',
  },
  {
    id: 'warm',
    value: 85,
    label: '热情',
    badge: '积极鼓励',
    desc: '语气温和有感染力，多肯定你的思考尝试并循序引导，缓解难题畏难情绪。',
  },
]

function resolveTonePreset(tone) {
  if (typeof tone === 'number' && tone <= 33) return 'pragmatic'
  if (typeof tone === 'number' && tone >= 67) return 'warm'
  return 'default'
}

function Settings() {
  const data = useResource('/api/learning/settings')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  if (!data.value) return <Loading resource={data} />

  const currentTone = resolveTonePreset(data.value.settings?.tone)

  async function selectTone(preset) {
    if (busy || currentTone === preset.id) return
    setBusy(true)
    try {
      await http.patch('/api/student/settings', { tone: preset.value })
      setNotice(`已切换为「${preset.label}」语气，下一轮对话立即生效。`)
      data.retry()
    } catch (e) {
      setNotice(e.message || '保存失败，请重试。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="max-w-2xl space-y-6">
      <PageHeader
        eyebrow="偏好配置 · SETTINGS"
        title="学习设置"
        subtitle="当前仅展示已真正接入教学效果的配置项，修改后会立即保存并在下一轮辅导生效。"
      />

      <section className="zb-card space-y-4">
        <div className="space-y-1">
          <h2 className="zb-section-title">Tutor 教学语气</h2>
          <p className="text-xs leading-5 text-warm-stone">
            同时作用于 Tutor Chat 自由对话与单题答疑，不影响物理准确性与评分标准。
          </p>
        </div>

        <div role="radiogroup" aria-label="Tutor 教学语气" className="grid gap-3 sm:grid-cols-3">
          {TONE_PRESETS.map(preset => {
            const active = currentTone === preset.id
            return (
              <button
                key={preset.id}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={busy}
                onClick={() => selectTone(preset)}
                className={`text-left rounded-xl border p-4 transition-all duration-150 space-y-2 disabled:opacity-60 ${
                  active
                    ? 'border-deep-teal bg-teal-tint/60 ring-1 ring-deep-teal/20 shadow-paper'
                    : 'border-whisper-line bg-pure-surface hover:border-strong-line hover:bg-paper-inset/60'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className={`text-sm font-semibold ${active ? 'text-deep-teal' : 'text-deep-ink'}`}>
                    {preset.label}
                  </span>
                  <StatusPill tone={active ? 'teal' : 'stone'} dot={false}>
                    {preset.badge}
                  </StatusPill>
                </div>
                <p className="text-xs leading-5 text-warm-stone">
                  {preset.desc}
                </p>
              </button>
            )
          })}
        </div>

        <p role="status" className={`pt-1 text-xs font-medium ${notice ? 'text-deep-teal' : 'sr-only'}`}>
          {notice}
        </p>
      </section>

      <p className="text-xs leading-5 text-muted-stone px-1">
        提示：像“讲解时先让我画图”这类学习偏好，也可以直接在 Tutor Chat 中告诉教练并一键保存。
      </p>
    </div>
  )
}

function LearningMap() {
  const [query, setQuery] = useSearchParams()
  const overview = useResource('/api/tutor/chapter-map')
  const requestedTopicId = query.get('topicId')
  const requestedBigIdeaId = query.get('bigIdeaId')
  const requestedNodeId = query.get('nodeId')

  const isFullSubject = Boolean(overview.value && (overview.value.chapters?.length || 0) > 1)
  const overviewNode = isFullSubject && requestedNodeId
    ? overview.value.nodes.find(node => node.id === requestedNodeId)
    : null

  let effectiveTopicId = requestedTopicId
  let effectiveBigIdeaId = requestedBigIdeaId
  if (isFullSubject && !effectiveTopicId && !effectiveBigIdeaId && overviewNode) {
    if (overviewNode.type === 'Topic') effectiveTopicId = overviewNode.id
    else if (overviewNode.type === 'BigIdea') effectiveBigIdeaId = overviewNode.id
    else if (overviewNode.topic_id) effectiveTopicId = overviewNode.topic_id
  }

  const inLevelOne = isFullSubject && !effectiveTopicId && !effectiveBigIdeaId && !requestedNodeId
  const subgraphUrl = isFullSubject && !inLevelOne
    ? (effectiveTopicId
      ? `/api/tutor/chapter-map?topicId=${encodeURIComponent(effectiveTopicId)}`
      : effectiveBigIdeaId
        ? `/api/tutor/chapter-map?bigIdeaId=${encodeURIComponent(effectiveBigIdeaId)}`
        : null)
    : null
  const subgraph = useResource(subgraphUrl)

  const chapter = subgraphUrl ? subgraph : overview
  const nodeId = requestedNodeId || chapter.value?.default_node_id
  const knownNode = chapter.value?.nodes.some(node => node.id === nodeId)

  const path = useResource(
    !inLevelOne && chapter.value?.status === 'ready' && knownNode
      ? `/api/tutor/learning-path?nodeId=${encodeURIComponent(nodeId)}`
      : null,
  )
  const pedagogical = useResource(
    isFullSubject && !inLevelOne && chapter.value?.status === 'ready' && knownNode
      ? `/api/tutor/graph/nodes/${encodeURIComponent(nodeId)}?intent=auto`
      : null,
  )

  const releaseMismatch = path.value && path.value.release?.manifest_hash !== chapter.value?.release?.manifest_hash
  const actionable = path.value?.status === 'ready' && (
    path.value.recommendation.question_id || path.value.recommendation.action === 'learn_prerequisite_first'
  )

  function openOverview() {
    setQuery({})
  }

  function openTopic(topicId, targetNodeId = null) {
    const next = { topicId }
    if (targetNodeId) next.nodeId = targetNodeId
    setQuery(next)
  }

  function openBigIdea(bigIdeaId, targetNodeId = null) {
    const next = { bigIdeaId }
    if (targetNodeId) next.nodeId = targetNodeId
    setQuery(next)
  }

  function selectNode(id) {
    if (!isFullSubject) {
      setQuery({ nodeId: id })
      return
    }
    const next = {}
    if (effectiveTopicId) next.topicId = effectiveTopicId
    else if (effectiveBigIdeaId) next.bigIdeaId = effectiveBigIdeaId
    next.nodeId = id
    setQuery(next)
  }

  function navigateToNode(targetId) {
    if (!isFullSubject) {
      setQuery({ nodeId: targetId })
      return
    }
    const inCurrentPrimary = chapter.value?.nodes.some(n => n.id === targetId && !n.is_external)
    if (inCurrentPrimary && (effectiveTopicId || effectiveBigIdeaId)) {
      selectNode(targetId)
      return
    }
    const fullNode = overview.value?.nodes.find(n => n.id === targetId)
    if (fullNode?.type === 'Topic') {
      openTopic(fullNode.id)
      return
    }
    if (fullNode?.type === 'BigIdea') {
      openBigIdea(fullNode.id)
      return
    }
    if (fullNode?.topic_id) {
      openTopic(fullNode.topic_id, targetId)
      return
    }
    setQuery({ nodeId: targetId })
  }

  function retryPath() {
    overview.retry()
    if (subgraphUrl) subgraph.retry()
    path.retry()
    if (isFullSubject) pedagogical.retry()
  }

  const activeGroup = isFullSubject
    ? (effectiveTopicId
      ? overview.value?.chapters?.find(c => c.id === effectiveTopicId)
      : effectiveBigIdeaId
        ? overview.value?.big_ideas?.find(b => b.id === effectiveBigIdeaId)
        : null)
    : null

  const pageTitle = isFullSubject
    ? (inLevelOne
      ? 'AS 物理全科学习地图'
      : (activeGroup ? `${activeGroup.zh_name || activeGroup.name}` : 'AS 物理知识子图'))
    : '电场学习地图'

  const pageSubtitle = isFullSubject
    ? (inLevelOne
      ? '支持按 11 个章节或 6 大物理观念俯瞰全科，点击卡片钻取二级交互子图，或直接混合检索定位知识点。'
      : (activeGroup?.description || '点击节点查看定义、适用条件、易混淆区分轴、跨章正迁移类比与复测建议；可点击上方开关屏蔽节点类型或关系连线。'))
    : '点击图谱中的概念节点，查看课程定义、先修关系与基于当前证据的复测建议。'

  return (
    <div className="space-y-5">
      {isFullSubject && !inLevelOne ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            onClick={openOverview}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-warm-stone hover:text-deep-teal transition-colors"
          >
            <IconArrowLeft size={14} />
            返回全科一级总览
          </button>

          <div className="flex flex-wrap items-center gap-2">
            <label className="sr-only" htmlFor="map-group-switcher">切换章节或物理观念</label>
            <select
              id="map-group-switcher"
              value={effectiveTopicId ? `topic:${effectiveTopicId}` : effectiveBigIdeaId ? `idea:${effectiveBigIdeaId}` : ''}
              onChange={event => {
                const val = event.target.value
                if (val.startsWith('topic:')) openTopic(val.slice(6))
                else if (val.startsWith('idea:')) openBigIdea(val.slice(5))
              }}
              className="rounded-xl border border-whisper-line bg-pure-surface px-3 py-1.5 text-xs font-medium text-deep-ink focus:border-deep-teal focus:outline-none"
            >
              <optgroup label="按章节切换（11 章）">
                {(overview.value?.chapters ?? []).map(item => (
                  <option key={item.id} value={`topic:${item.id}`}>
                    {item.zh_name || item.name}（{item.node_count}）
                  </option>
                ))}
              </optgroup>
              <optgroup label="按物理大观念切换（6 大观念）">
                {(overview.value?.big_ideas ?? []).map(item => (
                  <option key={item.id} value={`idea:${item.id}`}>
                    {item.zh_name || item.name}（{item.node_count}）
                  </option>
                ))}
              </optgroup>
            </select>
          </div>
        </div>
      ) : (
        <BreadcrumbBack to="/profile">返回学习观察</BreadcrumbBack>
      )}

      <PageHeader
        eyebrow={isFullSubject ? (inLevelOne ? '全科知识结构 · LEVEL 1 OVERVIEW' : '二级交互子图 · LEVEL 2 SUBGRAPH') : '知识结构 · LEARNING MAP'}
        title={pageTitle}
        subtitle={pageSubtitle}
        action={overview.value?.release && (
          <StatusPill tone="stone" dot={false} className="font-mono">
            课程版本 · {overview.value.release.release_version}
          </StatusPill>
        )}
      />

      {!overview.value ? (
        <Loading resource={overview} message="正在读取知识图谱…" />
      ) : inLevelOne ? (
        <LearningMapOverview
          chapter={overview.value}
          onSelectTopic={id => openTopic(id)}
          onSelectBigIdea={id => openBigIdea(id)}
          onJumpToNode={navigateToNode}
        />
      ) : chapter.value ? (
        <div className="space-y-4">
          {isFullSubject && <GraphHybridSearch compact onJumpToNode={navigateToNode} />}
          <ChapterGraph
            key={effectiveTopicId || effectiveBigIdeaId || 'default'}
            chapter={chapter.value}
            selectedId={nodeId}
            onSelect={selectNode}
            onNavigateNode={navigateToNode}
            pedagogicalContext={pedagogical.value}
            recommendation={actionable && !releaseMismatch ? path.value : null}
          >
            {!knownNode && (
              <section className="zb-card space-y-2.5">
                <p role="status" className="text-sm text-warm-stone">该节点不在当前课程版本中。</p>
                {chapter.value.default_node_id && (
                  <Link className="zb-link text-sm" to={learningMapUrl()}>查看课程入口</Link>
                )}
              </section>
            )}
            {chapter.value.status !== 'ready' && (
              <section className="zb-card space-y-3" role="status">
                <p className="text-sm text-warm-stone">
                  {chapter.value.status === 'syncing' ? '学习观察正在同步。' : '学习观察暂不可用。'}
                </p>
                <button type="button" className="zb-btn-ghost zb-btn-sm" onClick={retryPath}>
                  <IconRefresh size={14} />
                  重新读取
                </button>
              </section>
            )}
            {releaseMismatch && (
              <section className="zb-card space-y-3" role="status">
                <p className="text-sm text-warm-stone">课程版本已更新，请重新读取地图。</p>
                <button type="button" className="zb-btn-ghost zb-btn-sm" onClick={retryPath}>
                  <IconRefresh size={14} />
                  重新读取
                </button>
              </section>
            )}
            {knownNode && chapter.value.status === 'ready' && !releaseMismatch && (
              path.value
                ? <LearningPath plan={path.value} onRetry={path.retry} />
                : <Loading resource={path} message="正在读取学习路径…" />
            )}
          </ChapterGraph>
        </div>
      ) : (
        <Loading resource={chapter} message="正在读取章节知识图谱…" />
      )}
    </div>
  )
}

const primaryNav = [
  { to: '/', label: '首页', icon: IconHome, end: true },
  { to: '/chat', label: 'Tutor Chat', icon: IconChat },
  { to: '/learning-map', label: '学习地图', icon: IconMap },
  { to: '/tasks', label: '练习', icon: IconLayers },
  { to: '/bank', label: '题库', icon: IconBook },
  { to: '/profile', label: '学习观察', icon: IconCompass },
]

const utilityNav = [
  { to: '/errors', label: '作答回顾', icon: IconReview },
  { to: '/notes', label: '笔记', icon: IconNote },
  { to: '/settings', label: '设置', icon: IconSettings },
]

export default function LearningApp() {
  const location = useLocation()
  useEffect(() => { window.scrollTo(0, 0) }, [location.pathname])
  if (location.pathname === '/tutor') return <TutorWorkspace />

  return (
    <div className="min-h-screen bg-warm-paper text-deep-ink flex flex-col">
      <header className="sticky top-0 z-40 border-b border-whisper-line bg-pure-surface/90 backdrop-blur-md">
        <div className="mx-auto max-w-max-width px-4 sm:px-6">
          <nav aria-label="学习导航" className="py-2.5 lg:py-0 lg:h-16 flex flex-wrap lg:flex-nowrap items-center justify-between gap-x-4 gap-y-2.5">
            {/* Brand */}
            <Link to="/" className="order-1 inline-flex items-center gap-2.5 shrink-0">
              <NomeMark size={26} />
              <span className="font-semibold text-[15px] tracking-tight text-deep-ink">
                NOME<span className="text-deep-teal">.AI</span>
              </span>
              <span className="hidden sm:inline-flex items-center rounded-md bg-paper-inset border border-whisper-line px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-muted-stone">
                Tutor
              </span>
            </Link>

            {/* Primary learning pillars */}
            <div className="order-3 lg:order-2 w-full lg:w-auto flex items-center justify-between sm:justify-start gap-0.5 sm:gap-1 overflow-x-auto no-scrollbar rounded-full bg-warm-paper/95 border border-whisper-line/90 p-1">
              {primaryNav.map(({ to, label, icon: NavIcon, end }) => (
                <NavLink
                  key={to}
                  to={to}
                  end={end}
                  className={({ isActive }) =>
                    `inline-flex items-center gap-1 sm:gap-1.5 rounded-full px-2.5 sm:px-3 py-1.5 text-xs sm:text-sm whitespace-nowrap transition-all duration-150 ${
                      isActive
                        ? 'bg-pure-surface text-deep-teal font-semibold shadow-paper'
                        : 'text-warm-stone font-medium hover:text-deep-ink'
                    }`
                  }
                >
                  <NavIcon size={14} className="hidden sm:inline" />
                  <span>{label}</span>
                </NavLink>
              ))}
            </div>

            {/* Secondary utility cluster (single DOM instance across viewports) */}
            <div className="order-2 lg:order-3 flex items-center gap-0.5 lg:border-l lg:border-whisper-line lg:pl-3 shrink-0">
              {utilityNav.map(({ to, label, icon: NavIcon }) => (
                <NavLink
                  key={to}
                  to={to}
                  title={label}
                  className={({ isActive }) =>
                    `inline-flex items-center gap-1.5 rounded-lg px-2 sm:px-2.5 py-1.5 text-xs sm:text-[13px] whitespace-nowrap transition-colors ${
                      isActive
                        ? 'bg-teal-tint text-deep-teal font-medium'
                        : 'text-warm-stone hover:bg-paper-inset hover:text-deep-ink'
                    }`
                  }
                >
                  <NavIcon size={15} />
                  <span className="hidden sm:inline">{label}</span>
                  <span className="sr-only sm:hidden">{label}</span>
                </NavLink>
              ))}
            </div>
          </nav>
        </div>
      </header>

      <main className="mx-auto w-full max-w-max-width flex-1 px-4 sm:px-6 py-7 sm:py-9">
        <Routes>
          <Route path="/" element={<Overview />} />
          <Route path="/profile" element={location.search.includes('settings=1') ? <Settings /> : <Overview kind="profile" />} />
          <Route path="/learning-map" element={<LearningMap />} />
          <Route path="/errors" element={<Overview kind="errors" />} />
          <Route path="/summary/:id" element={<Summary />} />
          <Route path="/bank" element={<Library />} />
          <Route path="/tasks" element={<PracticeDirectory />} />
          <Route path="/practice/:id" element={<PracticeWorkspace />} />
          <Route path="/chat/:id?" element={<ChatWorkspace />} />
          <Route path="/exercise/:id" element={<Library legacyEntry />} />
          <Route path="/bank/exercise/:id" element={<Library legacyEntry />} />
          <Route path="/errors/review/:id" element={<History />} />
          <Route path="/history" element={<History />} />
          <Route path="/history/sessions/:id" element={<HistoricalSession />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="/notes" element={<AppProvider workspace="notes"><NotesContent /></AppProvider>} />
          <Route path="/notes/:id" element={<AppProvider workspace="notes"><NotesContent /></AppProvider>} />
          <Route
            path="*"
            element={
              <section className="zb-card flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm text-warm-stone">该入口已迁移。</p>
                <Link className="zb-btn-primary zb-btn-sm" to="/">返回学习首页</Link>
              </section>
            }
          />
        </Routes>
      </main>
    </div>
  )
}
