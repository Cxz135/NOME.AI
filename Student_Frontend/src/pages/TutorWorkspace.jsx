import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { http, isMockMode } from '../api/client'
import { labels, actionLabel, difficultyLabel } from '../features/learning/labels'
import MasteryStatus from '../features/learning/MasteryStatus'
import { learningMapUrl } from '../features/learning/LearningPath'
import { DifficultyPill, QuestionFigure, StatusPill, observationTone } from '../components/LearningUI'
import RichText from '../components/RichText'
import {
  IconAlert,
  IconArrowLeft,
  IconArrowRight,
  IconChat,
  IconCheck,
  IconCheckCircle,
  IconChevronDown,
  IconCompass,
  IconLightbulb,
  IconMap,
  IconRefresh,
  IconSend,
  IconSpark,
  NomeMark,
} from '../components/Icons'

const KEY = 'nome:tutor-workspace:v1'
const load = () => { try { return JSON.parse(localStorage.getItem(KEY) || '{}') } catch { return {} } }
const save = patch => localStorage.setItem(KEY, JSON.stringify({ ...load(), ...patch }))
const uid = () => crypto.randomUUID()
const activeStatus = new Set(['running', 'unknown'])
const statusLabel = {
  running: '教练正在思考',
  unknown: '正在核对执行结果',
  waiting: '等待你的回答',
  completed: '已完成',
  failed: '本次辅导未完成',
  interrupted: '辅导已中断',
  cancelled: '已取消',
  budget_exhausted: '本回合已达到上限',
  stale: '题目进度已变化，请重新提问',
  continued: '已继续',
}

export default function TutorWorkspace() {
  const navigate = useNavigate()
  const [search, setSearch] = useSearchParams()
  const boundEpisode = search.get('episodeId')
  const requestedQuestion = search.get('questionId')
  const returnNodeId = search.get('returnNodeId')
  const [catalog, setCatalog] = useState([])
  const [episode, setEpisode] = useState(null)
  const [learner, setLearner] = useState(null)
  const [selected, setSelected] = useState(null)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState(load().pending || null)
  const [notice, setNotice] = useState('')
  const [nextReason, setNextReason] = useState(null)
  const [liveProgress, setLiveProgress] = useState('')
  const [pickerQuery, setPickerQuery] = useState('')
  const [episodeId, setEpisodeId] = useState(boundEpisode || (requestedQuestion ? null : load().episodeId) || null)
  const practicePath = episode?.practiceSetId ? `/practice/${encodeURIComponent(episode.practiceId)}` : null

  useEffect(() => {
    const next = boundEpisode || (requestedQuestion ? null : load().episodeId) || null
    setEpisodeId(next)
    setNotice('')
  }, [boundEpisode, requestedQuestion])

  const generation = useRef(0)
  const current = useRef(episodeId)
  current.current = episodeId
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  async function refresh(id = episodeId) {
    if (!id) return
    const value = await http.get(`/api/tutor/episodes/${id}`)
    if (current.current !== id || !mounted.current) return
    setEpisode(value)
    const savedChoice = value.actions.filter(a => a.event.payload.type === 'attempt.recorded').at(-1)?.event.payload.selectedIndex
    setSelected(previous => previous ?? savedChoice ?? null)
    if (value.status === 'settled') {
      const view = await http.get(`/api/tutor/episodes/${id}/state`)
      if (current.current === id && mounted.current) setLearner(view)
    }
  }

  useEffect(() => {
    if (isMockMode) {
      setError('请连接本地教学服务后使用。这个入口不使用模拟学习记录。')
      return
    }
    let active = true
    const query = requestedQuestion ? '?' + new URLSearchParams({ questionId: requestedQuestion }) : ''
    http.get('/api/tutor/catalog' + query)
      .then(v => { if (active) setCatalog(v.questions) })
      .catch(e => { if (active) setError(e.message) })
    return () => { active = false }
  }, [requestedQuestion])

  useEffect(() => {
    generation.current++
    setEpisode(null)
    setLearner(null)
    setSelected(null)
    setMessage('')
    setLiveProgress('')
    if (episodeId) refresh(episodeId).catch(e => setError(e.message))
  }, [episodeId])

  useEffect(() => {
    if (!episode || busy || pending) return
    const operations = episode.operations.filter(o => activeStatus.has(o.status))
    if (!operations.length) setLiveProgress('')
    if (!operations.length && !(episode.status === 'settled' && !learner?.synchronized)) return
    const timer = setTimeout(async () => {
      try {
        let latestLabel = ''
        for (const op of operations) {
          const reconciled = await http.post(`/api/tutor/operations/${op.id}/reconcile`, {})
          if (reconciled?.progress?.label) latestLabel = reconciled.progress.label
        }
        if (mounted.current) setLiveProgress(latestLabel)
        await refresh(episode.episodeId)
      } catch (e) {
        setError(e.message)
      }
    }, operations.length > 0 ? 600 : 1200)
    return () => clearTimeout(timer)
  }, [episode, learner, busy, pending])

  async function send(path, body, existing = false) {
    if (busy) return
    setBusy(true)
    setError('')
    const request = { path, body }
    if (!existing) {
      save({ pending: request })
      setPending(request)
    }
    const turn = generation.current
    try {
      const result = await http.post(path, body)
      save({ pending: null })
      setPending(null)
      if (path === '/api/tutor/episodes') {
        save({ episodeId: result.episodeId })
        current.current = result.episodeId
        setEpisodeId(result.episodeId)
        setEpisode(result)
        setSearch({ episodeId: result.episodeId, ...(returnNodeId && { returnNodeId }) }, { replace: true })
      } else if (turn === generation.current) {
        if (practicePath && body.type === 'settle' && result.episodeId === current.current && mounted.current) {
          navigate(practicePath)
          return
        }
        await refresh()
        setMessage('')
        if (path.endsWith('/disputes')) setNotice('已记录你的不同意见，原解释已退出当前学习建议。')
      }
    } catch (e) {
      if (e.status >= 400 && e.status < 500) {
        save({ pending: null })
        setPending(null)
        await refresh().catch(() => {})
      }
      setError(e.message || '连接中断。操作可能已经保存，请使用“重取本次操作”。')
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const lock = busy || Boolean(pending)
  const waiting = episode?.operations.find(o => o.status === 'waiting')
  const running = episode?.operations.find(o => activeStatus.has(o.status))
  const lastAttempt = episode?.actions.filter(a => a.event.payload.type === 'attempt.recorded').at(-1)?.event.payload
  const attempts = episode?.actions.filter(a => a.event.payload.type === 'attempt.recorded') ?? []
  const closed = episode?.status === 'settled'
  const difficulty = difficultyLabel[episode?.question.difficulty]
  const savedHints = episode?.actions.filter(action => action.help) ?? []
  const hintLevels = difficulty ? episode.question.availableHintLevels : []
  const nextHint = hintLevels.find(level => !savedHints.some(action => action.help.level === level))
  const artifacts = episode?.actions.filter(a => a.artifact) ?? []
  const lastOp = episode?.operations.at(-1)

  function startQuestion(questionId) {
    return send('/api/tutor/episodes', { commandId: uid(), questionId })
  }
  function command(type, fields = {}) {
    send(`/api/tutor/episodes/${episodeId}/commands`, {
      commandId: uid(),
      expectedSeq: episode.seq,
      contentVersion: episode.contentVersion,
      type,
      ...fields,
    })
  }
  function tutor(entry, reply = false) {
    const body = {
      commandId: uid(),
      expectedSeq: episode.seq,
      contentVersion: episode.contentVersion,
      entry,
      message: message.trim(),
    }
    if (reply) {
      body.parentOperationId = waiting.id
      body.reply = {
        interrupt_id: waiting.result.interrupt.interrupt_id,
        version: waiting.result.interrupt.version,
        reply_id: uid(),
        action: 'answer',
        text: message.trim(),
      }
    }
    send(`/api/tutor/episodes/${episodeId}/operations`, body)
  }
  async function nextQuestion() {
    setError('')
    try {
      const result = await http.get(`/api/tutor/episodes/${episodeId}/next`)
      if (!result.questionId) {
        setError('本次演示没有尚未尝试的新题。再次练习会保留为重复内容记录。')
        return
      }
      setNextReason(result.reason ? { reason: result.reason, relationNote: result.relationNote || '' } : null)
      await startQuestion(result.questionId)
    } catch (e) {
      setError(e.message)
    }
  }
  async function dispute(h) {
    await send(`/api/tutor/episodes/${episodeId}/disputes`, {
      commandId: uid(),
      inferenceId: h.inference_id,
      expectedRevision: h.revision,
      explanation: '这不符合我，请撤回这一解释。',
    })
  }

  return (
    <div className="min-h-screen bg-warm-paper text-deep-ink flex flex-col">
      {/* Focused distraction-free studio bar */}
      <header className="sticky top-0 z-30 border-b border-whisper-line bg-pure-surface/90 backdrop-blur-md">
        <div className="mx-auto max-w-max-width px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <Link to="/" className="shrink-0" aria-label="返回 NOME.AI 首页">
              <NomeMark size={26} />
            </Link>
            <div className="min-w-0">
              <p className="text-[11px] font-medium text-muted-stone truncate">KnowMe · 物理练习</p>
              <h1 className="font-serif text-lg sm:text-xl font-semibold leading-tight text-deep-ink truncate">
                学习工作台
              </h1>
            </div>
          </div>

          <Link className="zb-btn-ghost zb-btn-sm shrink-0" to={practicePath || '/'}>
            <IconArrowLeft size={14} />
            {practicePath ? '返回本套练习' : '返回首页'}
          </Link>
        </div>
      </header>

      <main className="mx-auto w-full max-w-max-width flex-1 px-4 sm:px-6 py-7 sm:py-8 space-y-5">
        {notice && (
          <div role="status" className="zb-card !py-3.5 border-teal-border bg-teal-tint/60 flex items-center gap-2.5 text-sm text-deep-ink">
            <IconCheckCircle size={17} className="text-deep-teal" />
            <p>{notice}</p>
          </div>
        )}

        {error && (
          <div role="alert" className="zb-card !py-3.5 border-red-border bg-red-tint/70 flex items-center gap-2.5 text-sm text-error-red">
            <IconAlert size={17} />
            <p>{error}</p>
          </div>
        )}

        {pending && !busy && (
          <div className="zb-card border-amber-border bg-amber-tint/55 flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-deep-ink">上次操作的响应尚未确认。</p>
            <button
              type="button"
              disabled={busy}
              className="zb-btn-primary zb-btn-sm"
              onClick={() => send(pending.path, pending.body, true)}
            >
              <IconRefresh size={14} />
              重取本次操作
            </button>
          </div>
        )}

        {!episodeId && (() => {
          const needle = pickerQuery.trim().toLowerCase()
          const filtered = catalog.filter(q => {
            if (requestedQuestion) return q.id === requestedQuestion
            if (!needle) return true
            return [q.title, q.topic, q.setTitle, q.knowledgeNodeId, q.id]
              .some(v => typeof v === 'string' && v.toLowerCase().includes(needle))
          })
          const visible = requestedQuestion ? filtered : filtered.slice(0, 12)
          return (
            <div className="space-y-4">
              <div className="flex flex-wrap items-end justify-between gap-4">
                <div className="max-w-2xl">
                  <p className="zb-eyebrow mb-1">选择题目 · FOCUS PRACTICE</p>
                  <p className="text-sm text-warm-stone leading-relaxed">
                    先独立试一试，再结合提示或题内答疑推进下一步。每次作答都会安全保存。
                  </p>
                </div>
                {!requestedQuestion && catalog.length > 6 && (
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="search"
                      aria-label="搜索题目"
                      placeholder={`搜索 ${catalog.length} 道开放练习题…`}
                      value={pickerQuery}
                      onChange={e => setPickerQuery(e.target.value)}
                      className="zb-input !w-64 text-sm"
                    />
                    <Link to="/bank" className="zb-btn-ghost zb-btn-sm">
                      去题库筛选全部
                      <IconArrowRight size={13} />
                    </Link>
                  </div>
                )}
              </div>

              <nav aria-label="选择练习" className="grid gap-4 sm:grid-cols-2">
                {visible.map(q => (
                  <button
                    type="button"
                    key={q.id}
                    className="zb-card zb-card-hover group min-w-0 text-left flex flex-col justify-between gap-4 disabled:opacity-50"
                    disabled={lock}
                    onClick={() => startQuestion(q.id)}
                  >
                    <div className="space-y-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <DifficultyPill difficulty={q.difficulty} />
                        {q.hasImage && <StatusPill tone="stone" dot={false}>含配图</StatusPill>}
                        {q.topic && <span className="text-xs text-muted-stone truncate max-w-[14rem]">{q.topic}</span>}
                      </div>
                      <span className="block text-[15px] leading-7 font-medium text-deep-ink group-hover:text-deep-teal transition-colors line-clamp-3">
                        {q.title}
                      </span>
                    </div>
                    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-deep-teal">
                      {difficultyLabel[q.difficulty] ? `${difficultyLabel[q.difficulty]} · 开始练习` : '开始练习'}
                      <IconArrowRight size={14} />
                    </span>
                  </button>
                ))}
              </nav>

              {!requestedQuestion && filtered.length > visible.length && (
                <div className="flex items-center justify-between rounded-xl border border-whisper-line bg-paper-inset px-4 py-3 text-xs text-warm-stone">
                  <span>当前展示前 {visible.length} 题（共匹配 {filtered.length} 题）</span>
                  <Link className="zb-link font-medium" to="/bank">在题库中查看并按章节筛选</Link>
                </div>
              )}
            </div>
          )
        })()}

        {!episode && !error && episodeId && (
          <section role="status" className="zb-card flex items-center gap-3 text-sm text-warm-stone">
            <span aria-hidden="true" className="h-2 w-2 rounded-full bg-deep-teal animate-soft-pulse" />
            <p>正在恢复学习记录…</p>
          </section>
        )}

        {!episodeId && !error && catalog.length === 0 && (
          <section role="status" className="zb-card flex items-center gap-3 text-sm text-warm-stone">
            <span aria-hidden="true" className="h-2 w-2 rounded-full bg-deep-teal animate-soft-pulse" />
            <p>正在读取练习…</p>
          </section>
        )}

        {!episodeId && catalog.length > 0 && requestedQuestion && !catalog.some(q => q.id === requestedQuestion) && (
          <section className="zb-card flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-warm-stone">这道题尚未开放练习。</p>
            <Link to="/bank" className="zb-btn-ghost zb-btn-sm">返回题库</Link>
          </section>
        )}

        {episode && (
          <div className="grid items-start gap-6 lg:grid-cols-12">
            {/* Primary exam sheet column */}
            <section className="zb-card min-w-0 lg:col-span-7 space-y-5">
              {nextReason && (
                <div
                  role="status"
                  className="rounded-xl border border-teal-border/80 bg-teal-tint/65 px-3.5 py-2.5 text-xs leading-5 text-deep-ink space-y-1"
                >
                  <p className="font-semibold text-deep-teal">图谱选题理由 · {nextReason.reason}</p>
                  {nextReason.relationNote && <p className="text-warm-stone">{nextReason.relationNote}</p>}
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2 pb-4 border-b border-whisper-line">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h2 className="font-serif text-xl font-semibold text-deep-ink">
                    {closed ? '本题回顾' : '题目'}
                  </h2>
                  <DifficultyPill difficulty={episode.question.difficulty} />
                  {closed && <StatusPill tone="green">已结算</StatusPill>}
                </div>
                {attempts.length > 0 && (
                  <span className="font-mono text-xs tabular-nums text-muted-stone">
                    已作答 {attempts.length} 次
                  </span>
                )}
              </div>

              <p className="text-[16px] sm:text-[17px] leading-[1.8] text-deep-ink">
                {episode.question.content}
              </p>

              <QuestionFigure
                image={episode.question.image}
                imageDescription={episode.question.imageDescription}
              />

              <fieldset disabled={lock || closed} className="space-y-2.5">
                <legend className="sr-only">选择答案</legend>
                {episode.question.options.map((option, i) => {
                  const active = selected === i
                  const isCorrectSolution = closed && episode.solution?.correctIndex === i
                  const letter = String.fromCharCode(65 + i)
                  return (
                    <label
                      key={i}
                      className={`group flex items-start gap-3.5 rounded-xl border px-4 py-3.5 transition-all duration-150 ${
                        closed || lock ? 'cursor-default' : 'cursor-pointer'
                      } ${
                        isCorrectSolution
                          ? 'border-green-border bg-green-tint/60 ring-1 ring-success-green/20 shadow-paper'
                          : active
                            ? 'border-deep-teal bg-teal-tint/65 ring-1 ring-deep-teal/20 shadow-paper'
                            : 'border-whisper-line bg-pure-surface hover:border-strong-line hover:bg-paper-inset/60'
                      }`}
                    >
                      <input
                        type="radio"
                        name="answer"
                        value={i}
                        checked={active}
                        onChange={() => setSelected(i)}
                        className="sr-only"
                      />
                      <span
                        aria-hidden="true"
                        className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border font-mono text-xs font-semibold transition-colors ${
                          isCorrectSolution
                            ? 'border-success-green bg-success-green text-white'
                            : active
                              ? 'border-deep-teal bg-deep-teal text-white'
                              : 'border-whisper-line bg-paper-inset text-warm-stone group-hover:border-strong-line'
                        }`}
                      >
                        {letter}
                      </span>
                      <span className="flex-1 text-sm sm:text-[15px] leading-6 text-deep-ink">
                        <span className="sr-only">{letter}. </span>
                        {option}
                      </span>
                      {isCorrectSolution ? (
                        <StatusPill tone="green" dot={false}>正确答案</StatusPill>
                      ) : active ? (
                        <IconCheck size={16} className="mt-1 shrink-0 text-deep-teal" />
                      ) : null}
                    </label>
                  )
                })}
              </fieldset>

              {lastAttempt && (
                <div
                  role="status"
                  className={`flex items-start gap-2.5 rounded-xl border px-4 py-3 text-sm ${
                    lastAttempt.verdict === 'correct'
                      ? 'border-green-border bg-green-tint/70 text-success-green'
                      : 'border-amber-border bg-amber-tint/70 text-alert-amber'
                  }`}
                >
                  {lastAttempt.verdict === 'correct'
                    ? <IconCheckCircle size={17} className="mt-0.5" />
                    : <IconAlert size={17} className="mt-0.5" />}
                  <p className="leading-6 font-medium">
                    {lastAttempt.verdict === 'correct' ? '本次答案正确。' : '这次还不对，可以再想一想。'}
                    {lastAttempt.assistance === 'help_available' ? ' 本次作答前已提供帮助。' : ''}
                  </p>
                </div>
              )}

              {closed && episode.solution && (
                <section
                  aria-labelledby="question-solution-heading"
                  className="rounded-xl border border-green-border/90 bg-green-tint/45 p-4 space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 id="question-solution-heading" className="flex items-center gap-2 text-sm font-semibold text-deep-ink">
                      <IconCheckCircle size={16} className="text-success-green" />
                      <span>参考答案与解析</span>
                    </h3>
                    <StatusPill tone="green" dot={false}>
                      正确答案：{episode.solution.correctLabel}
                    </StatusPill>
                  </div>

                  <p className="rounded-lg border border-green-border/70 bg-pure-surface/85 px-3.5 py-2.5 text-sm font-medium text-deep-ink">
                    {episode.solution.correctLabel}. {episode.solution.correctOption}
                  </p>

                  {episode.solution.keyPoint && (
                    <p className="text-xs font-medium text-deep-teal">
                      考查要点：{episode.solution.keyPoint}
                    </p>
                  )}

                  {episode.solution.explanation ? (
                    <div className="space-y-1">
                      <p className="text-xs font-semibold text-warm-stone">解析</p>
                      <RichText content={episode.solution.explanation} className="text-sm text-deep-ink" />
                    </div>
                  ) : (
                    <p className="text-xs text-warm-stone">
                      本题暂无预设文字解析，你可以直接点击下方按钮让 Tutor 为你拆解思路。
                    </p>
                  )}

                  <div className="pt-1">
                    <Link
                      className="zb-btn-soft zb-btn-sm"
                      to={`/chat?draft=${encodeURIComponent(`请帮我深入讲解这道题的思路和易错点：${episode.question.content.slice(0, 140)}`)}`}
                    >
                      <IconChat size={13} />
                      去 Tutor Chat 深入追问
                    </Link>
                  </div>
                </section>
              )}

              {!closed && (
                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <button
                    type="button"
                    className="zb-btn-primary"
                    disabled={lock || selected === null}
                    onClick={() => command('attempt', { selectedIndex: selected })}
                  >
                    提交选择
                  </button>
                  <button
                    type="button"
                    className="zb-btn-ghost"
                    disabled={lock || !lastAttempt || Boolean(running) || Boolean(waiting)}
                    onClick={() => command('settle')}
                  >
                    {practicePath ? '结束本题并返回套题' : '结束本题并保存'}
                  </button>
                </div>
              )}

              {(savedHints.length > 0 || (!closed && nextHint !== undefined)) && (
                <section aria-labelledby="question-hints" className="zb-inset space-y-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 id="question-hints" className="flex items-center gap-2 text-sm font-semibold text-deep-ink">
                      <IconLightbulb size={16} className="text-deep-teal" />
                      <span>解题提示</span>
                      {hintLevels.length > 0 && (
                        <span className="ml-1 rounded-md bg-pure-surface border border-whisper-line px-2 py-0.5 font-mono text-xs font-normal tabular-nums text-muted-stone">
                          {savedHints.length} / {hintLevels.length} 已查看
                        </span>
                      )}
                    </h3>
                  </div>

                  {savedHints.length > 0 && (
                    <ol aria-live="polite" className="space-y-2.5">
                      {savedHints.map(({ seq, help }) => (
                        <li
                          key={seq}
                          className="rounded-xl border border-whisper-line bg-pure-surface px-4 py-3 border-l-2 border-l-deep-teal/70"
                        >
                          <p className="text-xs font-semibold text-deep-teal">{help.title || `提示 ${help.level}`}</p>
                          <RichText content={help.content} className="mt-1 text-sm text-deep-ink" />
                        </li>
                      ))}
                    </ol>
                  )}

                  {!closed && nextHint !== undefined && (
                    <button
                      type="button"
                      className="zb-btn-soft zb-btn-sm"
                      disabled={lock || Boolean(running) || Boolean(waiting)}
                      onClick={() => command('help', { level: nextHint })}
                    >
                      <IconLightbulb size={14} />
                      查看提示 {nextHint}
                    </button>
                  )}
                </section>
              )}

              <details className="group rounded-xl border border-whisper-line bg-paper-inset/50 px-4 py-3">
                <summary className="flex cursor-pointer items-center justify-between text-sm font-medium text-warm-stone hover:text-deep-ink">
                  <span>查看已保存的作答</span>
                  <IconChevronDown size={15} className="transition-transform group-open:rotate-180" />
                </summary>
                {attempts.length === 0 ? (
                  <p className="mt-3 text-xs text-muted-stone">尚未提交作答。</p>
                ) : (
                  <ol className="mt-3 space-y-2 border-t border-whisper-line/70 pt-3">
                    {attempts.map(a => (
                      <li key={a.seq} className="flex items-center justify-between text-xs sm:text-sm text-deep-ink">
                        <span>
                          第 {a.event.payload.ordinal} 次：{String.fromCharCode(65 + a.event.payload.selectedIndex)} · {a.event.payload.verdict === 'correct' ? '正确' : '尚未正确'}
                        </span>
                        <StatusPill tone={a.event.payload.verdict === 'correct' ? 'green' : 'amber'} dot={false}>
                          {a.event.payload.verdict === 'correct' ? '正确' : '待修正'}
                        </StatusPill>
                      </li>
                    ))}
                  </ol>
                )}
              </details>
            </section>

            {/* Right Companion QA Panel */}
            <section className="zb-card min-w-0 lg:col-span-5 lg:sticky lg:top-24 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-4 border-b border-whisper-line">
                <div className="flex items-center gap-2">
                  <IconChat size={18} className="text-deep-teal" />
                  <h2 className="font-serif text-lg font-semibold text-deep-ink">问这道题</h2>
                </div>
                {lastOp && (
                  <StatusPill tone={running ? 'teal' : waiting ? 'amber' : 'stone'}>
                    {statusLabel[lastOp.status] || '学习记录已保存'}
                  </StatusPill>
                )}
              </div>

              {artifacts.length > 0 ? (
                <div aria-live="polite" className="space-y-3 max-h-[42vh] overflow-y-auto pr-1">
                  {artifacts.map(a => (
                    <article
                      className="rounded-xl border border-whisper-line bg-paper-inset/75 p-4 space-y-2.5"
                      key={a.seq}
                    >
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-deep-teal">
                        <IconSpark size={13} />
                        <span>Tutor</span>
                      </div>
                      <RichText content={a.artifact.content} className="text-sm text-deep-ink" />
                      {a.artifact.sourceIds.length > 0 && (
                        <p className="pt-2 border-t border-whisper-line/70 font-mono text-[11px] text-muted-stone">
                          依据：已核对的课程来源（{a.artifact.sourceIds.length} 条）
                        </p>
                      )}
                    </article>
                  ))}
                </div>
              ) : (
                !running && !closed && difficulty && (
                  <p className="rounded-xl bg-paper-inset/70 border border-whisper-line/80 px-3.5 py-3 text-xs leading-6 text-warm-stone">
                    卡在某一步时，可以写下你目前的想法或疑问。Tutor 会结合本题内容给出针对性启发。
                  </p>
                )
              )}

              {running && (
                <div role="status" className="flex items-center gap-2.5 rounded-xl bg-teal-tint/60 border border-teal-border/70 px-3.5 py-2.5 text-sm text-deep-teal">
                  <span aria-hidden="true" className="h-2 w-2 rounded-full bg-deep-teal animate-soft-pulse" />
                  <span>{liveProgress || '正在准备辅导内容…'}</span>
                </div>
              )}

              {!closed && (difficulty || waiting) && (
                <div className="space-y-3 pt-1">
                  <label className="block text-xs font-medium text-warm-stone" htmlFor="tutor-message">
                    {waiting ? '回答教练的追问' : '说说你的思路，或提出问题'}
                  </label>
                  <textarea
                    id="tutor-message"
                    className="zb-textarea min-h-24"
                    maxLength={2000}
                    placeholder={waiting ? '写下你的判断依据…' : '比如：为什么这里负电荷受力方向相反？'}
                    value={message}
                    onChange={e => setMessage(e.target.value)}
                    onKeyDown={e => {
                      if (e.key !== 'Enter' || e.shiftKey) return
                      if (e.nativeEvent?.isComposing || e.keyCode === 229) return
                      if (lock || Boolean(running) || !message.trim()) return
                      e.preventDefault()
                      if (waiting) tutor(waiting.entry, true)
                      else tutor('qa')
                    }}
                    disabled={lock || Boolean(running)}
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] text-muted-stone">Enter 发送 · Shift+Enter 换行</span>
                    <div className="flex flex-wrap items-center gap-2">
                      {waiting ? (
                        <button
                          type="button"
                          className="zb-btn-primary"
                          disabled={lock || !message.trim()}
                          onClick={() => tutor(waiting.entry, true)}
                        >
                          <IconSend size={14} />
                          回复并继续
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="zb-btn-primary"
                          disabled={lock || Boolean(running) || !message.trim()}
                          onClick={() => tutor('qa')}
                        >
                          <IconSend size={14} />
                          发送给 Tutor
                        </button>
                      )}
                      {(waiting || running) && running?.entry !== 'dispute' && (
                        <button
                          type="button"
                          className="zb-btn-ghost"
                          disabled={lock}
                          onClick={() => send(`/api/tutor/operations/${(waiting || running).id}/cancel`, {})}
                        >
                          取消本次辅导
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {!difficulty && !waiting && !running && (
                <div className="zb-inset space-y-3">
                  <p className="text-sm leading-6 text-warm-stone">
                    这次练习使用旧版题目。开始新版练习即可使用固定提示与题内答疑。
                  </p>
                  {catalog.some(q => q.id === episode.questionId) && (
                    <button
                      type="button"
                      className="zb-btn-primary zb-btn-sm"
                      disabled={lock}
                      onClick={() => startQuestion(episode.questionId)}
                    >
                      开始新版练习
                    </button>
                  )}
                </div>
              )}

              {closed && difficulty && !waiting && !running && (
                <p className="rounded-xl bg-paper-inset border border-whisper-line/80 px-3.5 py-3 text-sm text-warm-stone">
                  本题已经结束，已保存的帮助可继续阅读。
                </p>
              )}
            </section>

            {/* Full-width Post-Settlement Reflection */}
            {closed && (
              <section className="zb-card lg:col-span-12 space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-whisper-line">
                  <div className="flex items-center gap-2">
                    <IconCompass size={19} className="text-deep-teal" />
                    <h2 className="font-serif text-xl font-semibold text-deep-ink">这次练习告诉我们什么</h2>
                  </div>
                  <Link className="zb-btn-ghost zb-btn-sm" to={`/summary/${episodeId}`}>
                    查看本次摘要
                    <IconArrowRight size={14} />
                  </Link>
                </div>

                {!learner?.synchronized ? (
                  <div role="status" className="flex items-center gap-2.5 text-sm text-warm-stone">
                    <span aria-hidden="true" className="h-2 w-2 rounded-full bg-deep-teal animate-soft-pulse" />
                    <p>答案已保存，学习观察正在同步…</p>
                  </div>
                ) : (
                  <div className="space-y-4">
                    <MasteryStatus state={learner.state} pathNodeId={returnNodeId || learner.state.node_id} />

                    <div className="grid gap-4 md:grid-cols-2">
                      <div className="zb-inset space-y-2">
                        <p className="text-sm leading-6 text-deep-ink">
                          已保留 {learner.state.observations.length} 次练习记录。最近观察：{labels[learner.state.demonstrated_status] || '需要进一步观察'}。
                        </p>
                        {learner.state.observations.length > 0 && (
                          <ul className="flex flex-wrap gap-1.5 pt-1">
                            {learner.state.observations.map(o => (
                              <li key={o.episode_id}>
                                <StatusPill tone={observationTone(o.status)}>
                                  {labels[o.status] || o.status}{o.family_id ? '' : ' · 题族信息未知'}
                                </StatusPill>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>

                      <div className="rounded-xl border border-teal-border/70 bg-teal-tint/55 p-4 flex flex-col justify-center gap-1">
                        <span className="text-[11px] font-semibold uppercase tracking-wider text-deep-teal">
                          建议下一步
                        </span>
                        <p className="text-sm font-medium text-deep-ink">
                          下一步：{actionLabel[learner.state.next_action] || '继续收集学习证据'}
                        </p>
                      </div>
                    </div>

                    {learner.state.hypotheses.map(h => (
                      <div
                        key={h.inference_id}
                        className="rounded-xl border border-amber-border bg-amber-tint/50 p-4 space-y-2.5"
                      >
                        <p className="text-sm leading-6 text-deep-ink">{h.explanation}</p>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="text-xs text-alert-amber">
                            {h.status === 'disputed'
                              ? '你已提出异议，这条解释不再作为当前结论。'
                              : '这是一条待验证的教学解释。'}
                          </p>
                          {['candidate', 'confirmed'].includes(h.status) && (
                            <button
                              type="button"
                              className="zb-btn-ghost zb-btn-sm"
                              disabled={lock}
                              onClick={() => dispute(h)}
                            >
                              这不符合我
                            </button>
                          )}
                        </div>
                      </div>
                    ))}

                    {!practicePath && (
                      <div className="flex flex-wrap gap-3 pt-1">
                        {(returnNodeId || learner.state.node_id) && learner.state.mastery?.confidence !== 'verify' && (
                          <Link className="zb-btn-ghost" to={learningMapUrl(returnNodeId || learner.state.node_id)}>
                            <IconMap size={15} />
                            查看学习路径
                          </Link>
                        )}
                        {!returnNodeId && learner.state.mastery?.confidence !== 'verify' && (
                          <button type="button" className="zb-btn-primary" disabled={lock} onClick={nextQuestion}>
                            换一道新题验证
                            <IconArrowRight size={15} />
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}
          </div>
        )}
      </main>
    </div>
  )
}
