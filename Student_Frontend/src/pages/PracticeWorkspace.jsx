import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { http, isMockMode } from '../api/client'
import {
  BreadcrumbBack,
  DifficultyPill,
  PageHeader,
  QuestionFigure,
  ResourceStateCard,
  StatusPill,
} from '../components/LearningUI'
import {
  IconAlert,
  IconArchive,
  IconArrowRight,
  IconBook,
  IconChat,
  IconCheckCircle,
  IconLayers,
  IconRefresh,
} from '../components/Icons'

const practicesPath = '/api/tutor/practices'
const practiceRoute = id => `/practice/${encodeURIComponent(id)}`
const episodeRoute = id => `/tutor?${new URLSearchParams({ episodeId: id })}`
const summaryRoute = id => `/summary/${encodeURIComponent(id)}`
const commandErrors = {
  PRACTICE_INCOMPLETE: '还有题目尚未结束。请重新读取作答进度。',
  PRACTICE_VERSION_CONFLICT: '练习版本已变化。请重新读取后再试。',
  PRACTICE_SET_UNAVAILABLE: '这套练习暂时无法开放，请稍后再试。',
  COMMAND_CONFLICT: '这次操作与已保存的请求不一致。请重新读取练习。',
}

function usePracticeResource(path) {
  const [resource, setResource] = useState(null)
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    if (isMockMode) return
    const controller = new AbortController()
    http.get(path, { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setResource({ path, revision, data }) })
      .catch(error => { if (!controller.signal.aborted) setResource({ path, revision, error }) })
    return () => controller.abort()
  }, [path, revision])

  const current = resource?.path === path && resource.revision === revision ? resource : null
  return {
    data: current?.data,
    error: isMockMode
      ? '请连接教学服务后继续。'
      : current?.error
        ? current.error.status === 404 ? '这份练习不存在或已不可用。' : '暂时无法读取练习。'
        : '',
    retry: () => setRevision(value => value + 1),
    update: data => setResource({ path, revision, data }),
  }
}

function readPending(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key))
    return typeof value?.commandId === 'string' ? value : null
  } catch {
    return null
  }
}

function writePending(key, body) {
  try {
    if (body) localStorage.setItem(key, JSON.stringify(body))
    else localStorage.removeItem(key)
  } catch {
    // Keep the command in memory when browser storage is unavailable.
  }
}

// Keep the original body until the server acknowledges success or rejects it.
function usePracticeCommand(path) {
  const key = `nome:practice:pending:${path}`
  const [pending, setPending] = useState(() => readPending(key))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const inFlight = useRef(false)
  const mounted = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  async function execute(input, onSuccess) {
    if (inFlight.current) return
    const body = pending ?? { ...input, commandId: crypto.randomUUID() }
    inFlight.current = true
    setBusy(true)
    setError('')
    setPending(body)
    writePending(key, body)
    try {
      const saved = await http.post(path, body)
      writePending(key, null)
      if (!mounted.current) return
      setPending(null)
      onSuccess(saved)
    } catch (cause) {
      const rejected = cause.status >= 400 && cause.status < 500 && cause.status !== 408
      if (rejected) {
        writePending(key, null)
        if (mounted.current) {
          setPending(null)
          setError(commandErrors[cause.code] || '这次操作未完成。请重新读取练习进度后再试。')
        }
      } else if (mounted.current) {
        setError('这次操作的结果尚未确认。重试会继续核对同一次操作。')
      }
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(false)
    }
  }

  function clearPending() {
    writePending(key, null)
    setPending(null)
  }

  return { pending, busy, error, execute, clearPending, dismissError: () => setError('') }
}

function ResourceStatus({ resource }) {
  return <ResourceStateCard error={resource.error} message="正在读取练习…" retry={resource.retry} />
}

function CommandStatus({ command, retry }) {
  if (command.error) {
    return (
      <div role="alert" className="mt-4 rounded-xl border border-red-border bg-red-tint/70 px-4 py-3 space-y-2.5 text-sm text-error-red">
        <div className="flex items-start gap-2">
          <IconAlert size={16} className="mt-0.5" />
          <p>{command.error}</p>
        </div>
        {!command.pending && (
          <button
            type="button"
            className="zb-btn-ghost zb-btn-sm"
            onClick={() => {
              command.dismissError()
              retry()
            }}
          >
            <IconRefresh size={14} />
            重新读取练习
          </button>
        )}
      </div>
    )
  }
  if (command.pending && !command.busy) {
    return (
      <p role="status" className="mt-3 text-xs text-warm-stone">
        上次操作尚未确认，你可以重试同一次操作。
      </p>
    )
  }
  return null
}

function progressText(practice) {
  return `已答 ${practice.answeredCount} / ${practice.questionCount} 题 · 已结束 ${practice.settledCount} / ${practice.questionCount} 题`
}

function PracticeProgressBar({ value, max, label }) {
  const pct = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0
  return (
    <div className="relative">
      <progress className="sr-only" aria-label={label} max={max} value={value} />
      <div className="h-2 w-full overflow-hidden rounded-full bg-paper-hover">
        <div
          className="h-full rounded-full bg-deep-teal transition-all duration-300"
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  )
}

const categoryMeta = {
  curated: { label: '推荐热身', tone: 'teal' },
  topic: { label: '专题小练', tone: 'stone' },
  paper: { label: '整套真题', tone: 'amber' },
}

export function PracticeDirectory() {
  const navigate = useNavigate()
  const resource = usePracticeResource(practicesPath)
  const start = usePracticeCommand(practicesPath)
  const [category, setCategory] = useState('all')
  const [query, setQuery] = useState('')
  if (!resource.data) return <ResourceStatus resource={resource} />

  const { available, availableSets, practices } = resource.data
  const active = practices.filter(practice => practice.status === 'open')
  const submitted = practices.filter(practice => practice.status === 'submitted')
  const sets = Array.isArray(availableSets)
    ? availableSets
    : (available ? [{ ...available, category: 'curated', imageCount: 0 }] : [])

  const singleLegacyMode = !Array.isArray(availableSets)
  const needle = query.trim().toLowerCase()
  const visibleSets = sets.filter(item => {
    if (category !== 'all' && item.category !== category) return false
    if (!needle) return true
    return item.title.toLowerCase().includes(needle) || item.setId.toLowerCase().includes(needle)
  })
  const showCatalog = singleLegacyMode
    ? ((Boolean(available) && active.length === 0) || Boolean(start.pending))
    : (sets.length > 0 || Boolean(start.pending))

  const startSet = setId => start.execute({ setId }, saved => navigate(practiceRoute(saved.practiceId)))

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="集中训练 · PRACTICE SETS"
        title="整套练习"
        subtitle="按专题或完整套卷集中训练，交卷后可逐题复盘或直接带入 Tutor 对话。"
        action={(
          <Link className="zb-btn-ghost zb-btn-sm" to="/bank">
            <IconBook size={15} />
            查阅题库
          </Link>
        )}
      />

      {active.length > 0 && (
        <section className="zb-card">
          <div className="flex items-center justify-between gap-2 pb-4 border-b border-whisper-line">
            <div className="flex items-center gap-2">
              <IconLayers size={18} className="text-deep-teal" />
              <h2 className="zb-section-title">进行中</h2>
            </div>
            <StatusPill tone="amber">{active.length} 套未交卷</StatusPill>
          </div>
          <ul className="divide-y divide-whisper-line/80">
            {active.map(practice => (
              <li key={practice.practiceId} className="py-4 first:pt-4 last:pb-0 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 flex-1 space-y-2">
                  <p className="font-medium text-deep-ink">{practice.title}</p>
                  <p className="font-mono text-xs tabular-nums text-warm-stone">{progressText(practice)}</p>
                  <div className="max-w-sm">
                    <PracticeProgressBar
                      value={practice.settledCount}
                      max={practice.questionCount}
                      label={`${practice.title} 进度`}
                    />
                  </div>
                </div>
                <Link to={practiceRoute(practice.practiceId)} className="zb-btn-primary zb-btn-sm shrink-0">
                  继续这套练习
                  <IconArrowRight size={14} />
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      {showCatalog && (
        <section className="space-y-4">
          {sets.length > 1 && (
            <div className="zb-card !p-4 flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="按套题类型筛选">
                {[
                  ['all', `全部 (${sets.length})`],
                  ['curated', '推荐热身'],
                  ['topic', '专题小练'],
                  ['paper', '整套真题'],
                ].map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => setCategory(value)}
                    className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                      category === value
                        ? 'bg-deep-teal text-white'
                        : 'bg-paper-inset text-warm-stone hover:text-deep-ink'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <input
                type="search"
                aria-label="搜索整套练习"
                placeholder="搜索章节或试卷…"
                value={query}
                onChange={e => setQuery(e.target.value)}
                className="zb-input !w-full sm:!w-60 text-sm"
              />
            </div>
          )}

          {start.pending && !sets.some(s => s.setId === start.pending.setId) && (
            <section className="zb-card border-teal-border/80 bg-gradient-to-br from-pure-surface via-pure-surface to-teal-tint/65">
              <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="space-y-1.5">
                  <StatusPill tone="teal" dot={false}>当前开放练习</StatusPill>
                  <h2 className="font-serif text-xl font-semibold text-deep-ink pt-1">待确认的练习</h2>
                </div>
                <button
                  type="button"
                  className="zb-btn-primary shrink-0"
                  disabled={start.busy}
                  onClick={() => startSet(start.pending.setId)}
                >
                  {start.busy ? '正在打开…' : '重取练习'}
                  <IconArrowRight size={15} />
                </button>
              </div>
              <CommandStatus command={start} retry={resource.retry} />
            </section>
          )}

          {visibleSets.length === 0 && sets.length > 0 ? (
            <section className="zb-card text-sm text-warm-stone">
              没有匹配的练习套题，试试清空筛选条件。
            </section>
          ) : (
            <div className={visibleSets.length > 1 ? 'grid gap-4 md:grid-cols-2' : 'space-y-4'}>
              {visibleSets.map(item => {
                const isPendingTarget = start.pending?.setId === item.setId
                const meta = categoryMeta[item.category] ?? categoryMeta.topic
                const disabled = start.busy || (Boolean(start.pending) && !isPendingTarget)
                return (
                  <section
                    key={item.setId}
                    className={`zb-card flex flex-col justify-between gap-4 ${
                      item.category === 'curated'
                        ? 'border-teal-border/80 bg-gradient-to-br from-pure-surface via-pure-surface to-teal-tint/65'
                        : ''
                    }`}
                  >
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <StatusPill tone={meta.tone} dot={false}>{meta.label}</StatusPill>
                        <span className="font-mono text-xs tabular-nums text-muted-stone">
                          {item.questionCount} 道题
                          {item.imageCount > 0 ? ` · 含 ${item.imageCount} 图` : ''}
                        </span>
                      </div>
                      <h2 className="font-serif text-lg sm:text-xl font-semibold text-deep-ink leading-snug">
                        {item.title}
                      </h2>
                      <p className="text-xs text-warm-stone">可随时暂停并回来继续，交卷后支持带入 Tutor 复盘。</p>
                    </div>
                    <div className="flex justify-end">
                      <button
                        type="button"
                        className="zb-btn-primary zb-btn-sm shrink-0"
                        disabled={disabled}
                        onClick={() => startSet(item.setId)}
                      >
                        {start.busy && isPendingTarget ? '正在打开…' : isPendingTarget ? '重取练习' : '开始整套练习'}
                        <IconArrowRight size={15} />
                      </button>
                    </div>
                    {(isPendingTarget || (visibleSets.length === 1 && (start.error || start.pending))) && (
                      <CommandStatus command={start} retry={resource.retry} />
                    )}
                  </section>
                )
              })}
            </div>
          )}

          {visibleSets.length > 1 && !start.pending && start.error && (
            <CommandStatus command={start} retry={resource.retry} />
          )}
        </section>
      )}

      {!showCatalog && active.length === 0 && (
        <section className="zb-card text-sm text-warm-stone">
          暂无可以开始的整套练习。你可以查阅题库或回顾已提交的练习。
        </section>
      )}

      <section className="zb-card">
        <div className="flex items-center justify-between gap-2 pb-4 border-b border-whisper-line">
          <div className="flex items-center gap-2">
            <IconCheckCircle size={18} className="text-success-green" />
            <h2 className="zb-section-title">已交卷</h2>
          </div>
          <span className="font-mono text-xs tabular-nums text-muted-stone">{submitted.length} 套</span>
        </div>

        {submitted.length === 0 ? (
          <p className="mt-4 text-sm text-warm-stone">交卷后可在这里回顾。</p>
        ) : (
          <ul className="divide-y divide-whisper-line/80">
            {submitted.map(practice => (
              <li key={practice.practiceId} className="py-4 first:pt-4 last:pb-0 flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-1">
                  <p className="font-medium text-deep-ink">{practice.title}</p>
                  {practice.submittedAt && (
                    <time className="block font-mono text-xs tabular-nums text-muted-stone" dateTime={practice.submittedAt}>
                      {new Date(practice.submittedAt).toLocaleString('zh-CN')}
                    </time>
                  )}
                </div>
                <Link to={practiceRoute(practice.practiceId)} className="zb-btn-ghost zb-btn-sm">
                  查看整套摘要
                  <IconArrowRight size={14} />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <footer className="pt-2 border-t border-whisper-line/80">
        <Link to="/history" className="inline-flex items-center gap-1.5 text-xs text-warm-stone hover:text-deep-teal transition-colors">
          <IconArchive size={14} />
          <span>查看历史任务与记录</span>
        </Link>
      </footer>
    </div>
  )
}

function QuestionResult({ result }) {
  const choice = String.fromCharCode(65 + result.selectedIndex)
  const correct = result.verdict === 'correct'
  const verdict = correct ? '答对' : '答错'
  const assistance = {
    none_recorded: '本次作答前未记录帮助',
    help_available: '本次作答前已提供帮助',
    unknown: '帮助情况未知',
  }[result.assistance]

  return (
    <div className={`mt-3 rounded-xl border px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-sm ${
      correct
        ? 'border-green-border bg-green-tint/55'
        : 'border-red-border bg-red-tint/55'
    }`}>
      <p className={`font-medium ${correct ? 'text-success-green' : 'text-error-red'}`}>
        最后选择 {choice} · {verdict}
      </p>
      <p className="text-xs text-warm-stone">{assistance}</p>
    </div>
  )
}

function PracticeDetail({ id }) {
  const path = `${practicesPath}/${encodeURIComponent(id)}`
  const resource = usePracticeResource(path)
  const submit = usePracticeCommand(path + '/submit')
  const practice = resource.data
  const submitted = practice?.status === 'submitted'
  const pendingSubmit = Boolean(submit.pending)

  useEffect(() => {
    if (submitted && pendingSubmit) submit.clearPending()
  }, [submitted, pendingSubmit])

  if (!practice) return <ResourceStatus resource={resource} />

  const done = practice.settledCount === practice.questionCount && practice.questionCount > 0
  const nextQuestion = practice.questions.find(question => question.status === 'open')
  const resultByEpisode = new Map((practice.submission?.questions ?? []).map(result => [result.episodeId, result]))
  const correctCount = practice.submission?.questions.filter(result => result.verdict === 'correct').length

  return (
    <div className="space-y-6">
      <BreadcrumbBack to="/tasks">返回整套练习</BreadcrumbBack>

      <section className="zb-card space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1.5 min-w-0">
            <StatusPill tone={submitted ? 'green' : done ? 'teal' : 'amber'}>
              {submitted ? '已交卷' : done ? '待交卷' : '练习中'}
            </StatusPill>
            <h1 className="zb-page-title pt-1">{practice.title}</h1>
          </div>

          {submitted && practice.submission && (
            <Link
              className="zb-btn-primary shrink-0"
              to={`/chat?${new URLSearchParams({
                practiceId: id,
                submissionVersion: practice.submission.submissionVersion,
              })}`}
            >
              <IconChat size={15} />
              带到 Tutor 复盘
            </Link>
          )}
        </div>

        {submitted ? (
          <div className="rounded-xl border border-whisper-line bg-paper-inset px-4 py-3 flex flex-wrap items-center justify-between gap-2">
            <p role="status" className="font-medium text-deep-ink">
              已交卷 · 最终答对 {correctCount} / {practice.questionCount} 题
            </p>
            <span className="text-xs text-muted-stone">每题独立作答与提示情况见下方明细</span>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="space-y-2">
              <p className="font-mono text-xs tabular-nums text-warm-stone">{progressText(practice)}</p>
              <PracticeProgressBar
                value={practice.settledCount}
                max={practice.questionCount}
                label="已结束题目进度"
              />
            </div>

            <div className="flex flex-wrap items-center gap-3">
              {nextQuestion && (
                <Link className="zb-btn-primary" to={episodeRoute(nextQuestion.episodeId)}>
                  继续第 {nextQuestion.number} 题
                  <IconArrowRight size={15} />
                </Link>
              )}
              <button
                type="button"
                className={done ? 'zb-btn-primary' : 'zb-btn-ghost'}
                disabled={(!done && !submit.pending) || submit.busy}
                onClick={() => submit.execute({ manifestVersion: practice.manifestVersion }, resource.update)}
              >
                {submit.busy ? '正在交卷…' : submit.pending ? '重取交卷结果' : '提交整套练习'}
              </button>
            </div>

            {!done && (
              <p className="text-xs text-muted-stone">
                每题至少作答一次并结束本题后，即可交卷。
              </p>
            )}
            <CommandStatus command={submit} retry={resource.retry} />
          </div>
        )}
      </section>

      <section className="zb-card">
        <div className="flex items-center justify-between gap-2 pb-4 border-b border-whisper-line">
          <h2 className="zb-section-title">{submitted ? '逐题回顾' : '作答进度'}</h2>
          <span className="font-mono text-xs tabular-nums text-muted-stone">
            共 {practice.questionCount} 题
          </span>
        </div>

        <ol className="divide-y divide-whisper-line/80">
          {practice.questions.map(question => {
            const settled = question.status === 'settled'
            const result = resultByEpisode.get(question.episodeId)
            const status = settled ? '已结束' : question.attemptCount ? '已作答，待结束' : '尚未作答'
            const statusTone = settled ? 'green' : question.attemptCount ? 'amber' : 'stone'

            return (
              <li key={question.episodeId} className="py-5 first:pt-4 last:pb-0 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex h-6 items-center rounded-md bg-paper-inset border border-whisper-line px-2 font-mono text-xs font-semibold text-deep-ink">
                      第 {question.number} 题
                    </span>
                    <DifficultyPill difficulty={question.difficulty} />
                    {!submitted && <StatusPill tone={statusTone}>{status}</StatusPill>}
                  </div>
                  <p className="font-mono text-xs tabular-nums text-muted-stone">
                    作答 {question.attemptCount} 次 · 已提供帮助 {question.helpCount} 次
                  </p>
                </div>

                <p className="text-[15px] leading-7 text-deep-ink">{question.title}</p>

                {question.image && (
                  <QuestionFigure
                    image={question.image}
                    imageDescription={question.imageDescription}
                    compact
                    showDescription={false}
                  />
                )}

                {result && <QuestionResult result={result} />}

                <div className="pt-1">
                  <Link
                    className={settled ? 'zb-btn-ghost zb-btn-sm' : 'zb-btn-soft zb-btn-sm'}
                    to={settled ? summaryRoute(question.episodeId) : episodeRoute(question.episodeId)}
                  >
                    {settled ? `查看第 ${question.number} 题摘要` : `打开第 ${question.number} 题`}
                    <IconArrowRight size={13} />
                  </Link>
                </div>
              </li>
            )
          })}
        </ol>
      </section>
    </div>
  )
}

export function PracticeWorkspace() {
  const { id } = useParams()
  return <PracticeDetail key={id} id={id} />
}
