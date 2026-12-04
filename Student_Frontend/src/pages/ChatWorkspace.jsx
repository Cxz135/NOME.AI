import { useEffect, useRef, useState } from 'react'
import { Link, NavLink, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { http, isMockMode } from '../api/client'
import RichText from '../components/RichText'
import { ChatLearningPath } from '../features/learning/LearningPath'
import {
  IconAlert,
  IconArrowRight,
  IconBook,
  IconBookmark,
  IconChat,
  IconCheck,
  IconCheckCircle,
  IconChevronDown,
  IconEdit,
  IconPaperclip,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSend,
  IconSpark,
  IconTrash,
  IconX,
  NomeMark,
} from '../components/Icons'

const conversationsPath = '/api/tutor/conversations'
const chatPath = id => `/chat/${encodeURIComponent(id)}`
const conversationPath = id => `${conversationsPath}/${encodeURIComponent(id)}`
const pendingKey = path => `nome:chat:pending:${path}`
const activeStatuses = new Set(['running', 'unknown', 'waiting'])
const statusMessages = {
  running: 'Tutor 正在回答…',
  unknown: '正在核对消息状态…',
  failed: '这条消息已保存，Tutor 未能完成回答。',
  cancelled: '本次追问已结束。',
  interrupted: '回答中断。这条消息已保存，你可以再次提问。',
  budget_exhausted: '这次回答达到处理上限。可以把问题缩小后再试。',
}
const errorMessages = {
  CHAT_TURN_ACTIVE: 'Tutor 还在处理上一个问题。请先完成当前回合。',
  CHAT_STALE_REPLY: '追问状态已变化，请重新读取对话。',
  CHAT_ATTACHMENT_LIMIT: '这个对话的练习附件已满。请选一个其他对话。',
  PRACTICE_NOT_SUBMITTED: '练习交卷后才能加入对话。',
  PRACTICE_VERSION_CONFLICT: '练习回执已变化，请返回练习页重新打开。',
  COMMAND_CONFLICT: '这次请求与先前的操作不一致。请重新读取对话。',
  CHAT_MEMORY_NOT_AVAILABLE: '这条消息没有可确认的学习记忆。',
  TUTOR_SERVICE_409: '记忆的版本或状态已变化。请重新读取学习观察后再试。',
}

function useRead(path) {
  const [revision, setRevision] = useState(0)
  const [state, setState] = useState(null)
  useEffect(() => {
    if (!path || isMockMode) return
    const abort = new AbortController()
    http.get(path, { signal: abort.signal })
      .then(data => { if (!abort.signal.aborted) setState({ path, revision, data }) })
      .catch(error => { if (!abort.signal.aborted) setState({ path, revision, error }) })
    return () => abort.abort()
  }, [path, revision])
  const current = state?.path === path && state.revision === revision ? state : null
  return {
    data: current?.data,
    error: isMockMode
      ? '请连接教学服务后使用 Tutor Chat。'
      : current?.error
        ? current.error.status === 404 ? '找不到这份记录。' : '暂时无法读取，请重试。'
        : '',
    reload: () => setRevision(n => n + 1),
    update: reducer => setState(previous => ({
      path,
      revision,
      data: typeof reducer === 'function' ? reducer(previous?.data) : reducer,
    })),
  }
}

function loadPending(key) {
  try {
    const body = JSON.parse(sessionStorage.getItem(key))
    return typeof body?.commandId === 'string' ? body : null
  } catch {
    return null
  }
}

function persistPending(key, body) {
  try {
    if (body) sessionStorage.setItem(key, JSON.stringify(body))
    else sessionStorage.removeItem(key)
  } catch {
    // The current tab can still retry from component state.
  }
}

// Keep the same request and command ID until acknowledged or definitively rejected.
function useChatCommand(key) {
  const [pending, setPending] = useState(() => loadPending(key))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const mounted = useRef(false)
  const lock = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  async function execute(input, action, onSuccess) {
    if (lock.current) return
    const body = pending ?? { commandId: crypto.randomUUID(), ...input }
    lock.current = true
    setBusy(true)
    setError('')
    setPending(body)
    persistPending(key, body)
    try {
      const response = await action(body)
      persistPending(key, null)
      if (mounted.current) {
        setPending(null)
        onSuccess(response)
      }
    } catch (cause) {
      const rejected = cause.status >= 400 && cause.status < 500 && cause.status !== 408 && cause.status !== 429
      if (rejected) persistPending(key, null)
      if (mounted.current) {
        if (rejected) setPending(null)
        setError(rejected
          ? errorMessages[cause.code] || '操作未完成。请重新读取后再试。'
          : '送出结果尚未确认。重试会核对同一次操作。')
      }
    } finally {
      lock.current = false
      if (mounted.current) setBusy(false)
    }
  }
  return { pending, busy, error, execute }
}

function ReadStatus({ resource, loading = '正在读取…' }) {
  if (!resource.error) {
    return (
      <div role="status" className="flex items-center gap-2.5 text-sm text-warm-stone">
        <span aria-hidden="true" className="h-2 w-2 rounded-full bg-deep-teal animate-soft-pulse" />
        <span>{loading}</span>
      </div>
    )
  }
  return (
    <div role="alert" className="space-y-3 text-sm">
      <div className="flex items-start gap-2 text-error-red">
        <IconAlert size={16} className="mt-0.5" />
        <p>{resource.error}</p>
      </div>
      <button type="button" className="zb-btn-ghost zb-btn-sm" onClick={resource.reload}>
        <IconRefresh size={14} />
        重试读取
      </button>
    </div>
  )
}

function AttachmentCard({ attachment, children }) {
  return (
    <section className="rounded-xl border border-teal-border/80 bg-teal-tint/60 px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-pure-surface border border-teal-border text-deep-teal">
            <IconPaperclip size={14} />
          </div>
          <div className="min-w-0">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-deep-teal">
              练习附件 · {attachment.questionCount} 题
            </p>
            <p className="mt-0.5 break-words text-sm font-semibold text-deep-ink">
              {attachment.title}
            </p>
          </div>
        </div>
        <Link
          className="inline-flex items-center gap-1 rounded-lg bg-pure-surface/85 border border-teal-border/80 px-2.5 py-1 text-xs font-medium text-deep-teal hover:bg-pure-surface transition-colors"
          to={`/practice/${encodeURIComponent(attachment.practiceId)}`}
        >
          查看交卷摘要
          <IconArrowRight size={12} />
        </Link>
      </div>
      {children}
    </section>
  )
}

function PendingAttachment({ target, resource, children }) {
  if (!resource.data) return <ReadStatus resource={resource} loading="正在读取要加入的练习…" />
  const practice = resource.data
  if (practice.status !== 'submitted' || practice.submission?.submissionVersion !== target.submissionVersion) {
    return (
      <div role="alert" className="rounded-xl border border-amber-border bg-amber-tint/60 p-4 space-y-2 text-sm">
        <p className="text-deep-ink">这份练习尚无法加入。请从已交卷的摘要重新打开 Tutor Chat。</p>
        <Link to="/tasks" className="zb-link text-xs">返回练习</Link>
      </div>
    )
  }
  return <AttachmentCard attachment={practice}>{children}</AttachmentCard>
}

function Composer({ draft, onDraft, onSend, disabled, pending, busy, reply, onCancel }) {
  return (
    <form
      className="space-y-2.5"
      onSubmit={event => {
        event.preventDefault()
        onSend()
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <label htmlFor="tutor-chat-message" className="text-xs font-medium text-warm-stone">
          {reply ? '回答 Tutor 的追问' : '你的问题'}
        </label>
        {reply && (
          <span className="text-[11px] font-medium text-alert-amber">等待回复以继续当前回合</span>
        )}
      </div>

      <div className="rounded-xl border border-whisper-line bg-pure-surface p-2 transition-colors focus-within:border-deep-teal focus-within:ring-2 focus-within:ring-deep-teal/15">
        <textarea
          id="tutor-chat-message"
          rows={2}
          maxLength={2000}
          className="w-full resize-none border-0 bg-transparent px-2 py-1 text-sm leading-6 text-deep-ink placeholder:text-muted-stone/75 focus:outline-none focus:ring-0 disabled:opacity-65"
          value={pending?.message ?? draft}
          onChange={event => onDraft(event.target.value)}
          onKeyDown={event => {
            if (event.key !== 'Enter' || event.shiftKey) return
            if (event.nativeEvent?.isComposing || event.keyCode === 229) return
            if (disabled || (!draft.trim() && !pending)) return
            event.preventDefault()
            onSend()
          }}
          placeholder={reply ? '写下你的判断或推理过程' : '比如：为什么电子受力的方向和电场相反？'}
          disabled={disabled || Boolean(pending)}
        />
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-whisper-line/70 pt-2 px-1">
          <span className="text-[11px] text-muted-stone">Enter 发送 · Shift+Enter 换行 · 支持结合交卷复盘</span>
          <div className="flex flex-wrap items-center gap-2">
            {reply && !pending && (
              <button
                type="button"
                className="zb-btn-ghost zb-btn-sm"
                disabled={disabled}
                onClick={onCancel}
              >
                结束追问
              </button>
            )}
            <button
              type="submit"
              className="zb-btn-primary zb-btn-sm"
              disabled={disabled || (!draft.trim() && !pending)}
            >
              <IconSend size={13} />
              {busy ? '正在送出…' : pending ? '重试送出' : reply ? '回复 Tutor' : '发送给 Tutor'}
            </button>
          </div>
        </div>
      </div>
    </form>
  )
}

function ChatLanding({ target, initialDraft, practiceResource, onConversation }) {
  const navigate = useNavigate()
  const [draft, setDraft] = useState(() => initialDraft || '')
  useEffect(() => {
    if (initialDraft) setDraft(initialDraft)
  }, [initialDraft])
  const key = target ? `${conversationsPath}:${target.practiceId}:${target.submissionVersion}` : conversationsPath
  const command = useChatCommand(pendingKey(key))

  function create() {
    if (!command.pending && !target && !draft.trim()) return
    const input = target
      ? { attachment: target }
      : { message: draft.trim(), firstTurnCommandId: crypto.randomUUID() }
    command.execute(input, async ({ commandId, attachment, message, firstTurnCommandId }) => {
      const opened = await http.post(conversationsPath, { commandId, ...(attachment && { attachment }) })
      if (!message) return opened
      return http.post(conversationPath(opened.conversationId) + '/turns', {
        commandId: firstTurnCommandId,
        message,
      })
    }, saved => {
      onConversation(saved)
      navigate(chatPath(saved.conversationId), { replace: Boolean(target) })
    })
  }

  return (
    <section className="min-w-0 flex flex-col justify-center p-6 sm:p-10">
      <div className="mx-auto w-full max-w-2xl space-y-6">
        <div className="space-y-2.5">
          <div className="inline-flex items-center gap-2 rounded-full border border-teal-border/80 bg-teal-tint/60 px-3 py-1 text-xs font-medium text-deep-teal">
            <IconSpark size={13} />
            <span>KnowMe 教学对话</span>
          </div>
          <h1 className="zb-page-title">
            {target ? '带着练习问 Tutor' : 'Tutor Chat'}
          </h1>
          <p className="text-sm sm:text-[15px] leading-relaxed text-warm-stone">
            {target
              ? '新建对话，或从会话列表选择要加入的对话。'
              : '从一个学习问题开始，也可以在交卷后把整套练习带进对话。'}
          </p>
        </div>

        {target ? (
          <PendingAttachment target={target} resource={practiceResource}>
            <div className="pt-3">
              <button type="button" className="zb-btn-primary zb-btn-sm" disabled={command.busy} onClick={create}>
                <IconPlus size={14} />
                {command.busy ? '正在打开…' : command.pending ? '重取对话' : '新建对话并附上练习'}
              </button>
            </div>
          </PendingAttachment>
        ) : (
          <Composer
            draft={draft}
            onDraft={setDraft}
            onSend={create}
            disabled={command.busy || isMockMode}
            pending={command.pending}
            busy={command.busy}
          />
        )}

        {command.error && (
          <p role="alert" className="rounded-xl border border-red-border bg-red-tint/70 px-4 py-2.5 text-sm text-error-red">
            {command.error}
          </p>
        )}
        {command.pending && !command.error && !command.busy && (
          <p role="status" className="text-sm text-warm-stone">
            上次送出尚未确认，可以重试同一次操作。
          </p>
        )}
      </div>
    </section>
  )
}

function Answer({ answer }) {
  return (
    <div className="space-y-3.5">
      <RichText content={answer.content} />

      {answer.learningPath && <ChatLearningPath plan={answer.learningPath} />}

      {(answer.memoryRefs?.length > 0 || answer.practiceRefs.length > 0) && (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {answer.memoryRefs?.length > 0 && (
            <Link
              className="inline-flex items-center gap-1 rounded-full border border-whisper-line bg-paper-inset px-3 py-1 text-xs font-medium text-warm-stone hover:border-teal-border hover:text-deep-teal transition-colors"
              to="/profile"
            >
              <IconBookmark size={12} />
              查看引用的学习观察
            </Link>
          )}
          {answer.practiceRefs.length > 0 && (
            <ul aria-label="引用的作答记录" className="flex flex-wrap gap-2">
              {answer.practiceRefs.map(ref => (
                <li key={`${ref.practiceId}:${ref.number}`}>
                  <Link
                    className="inline-flex items-center gap-1 rounded-full border border-teal-border bg-teal-tint/60 px-3 py-1 text-xs font-medium text-deep-teal hover:bg-teal-tint transition-colors"
                    to={`/summary/${encodeURIComponent(ref.episodeId)}`}
                  >
                    查看第 {ref.number} 题作答
                    <IconArrowRight size={12} />
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {answer.courseSources.length > 0 && (
        <details className="group rounded-xl border border-whisper-line bg-paper-inset/70 px-3.5 py-2.5 text-sm">
          <summary className="flex cursor-pointer items-center justify-between gap-2 text-xs font-medium text-deep-teal">
            <span className="inline-flex items-center gap-1.5">
              <IconBook size={13} />
              课程依据（{answer.courseSources.length}）
            </span>
            <IconChevronDown size={14} className="transition-transform group-open:rotate-180" />
          </summary>
          <ul className="mt-3 space-y-2.5 border-t border-whisper-line/80 pt-3">
            {answer.courseSources.map((source, index) => (
              <li key={source.id} className="rounded-lg border border-whisper-line/80 bg-pure-surface p-3">
                <span className="font-mono text-[11px] font-semibold uppercase tracking-wide text-deep-teal">
                  依据 {index + 1}
                </span>
                <RichText
                  content={source.content}
                  className="mt-1 text-xs sm:text-sm text-warm-stone"
                />
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}

function Message({ tutor, children }) {
  if (!tutor) {
    return (
      <div className="flex justify-end">
        <article className="max-w-[85%] rounded-2xl rounded-tr-sm border border-teal-border/70 bg-teal-tint/80 px-4 py-3 text-deep-ink">
          <p className="mb-1 text-[11px] font-semibold text-deep-teal">你</p>
          {children}
        </article>
      </div>
    )
  }

  return (
    <div className="flex items-start gap-3">
      <div className="mt-1 hidden sm:block shrink-0">
        <NomeMark size={24} />
      </div>
      <article className="min-w-0 flex-1 rounded-2xl rounded-tl-sm border border-whisper-line bg-pure-surface px-4 sm:px-5 py-3.5 shadow-paper">
        <p className="mb-1.5 text-xs font-semibold text-deep-teal">Tutor</p>
        {children}
      </article>
    </div>
  )
}

const memoryActions = {
  diagram_first: '记住先画图的偏好',
  clear_preference: '清除先画图的偏好',
  verify: '标记为待验证',
  correct_hypothesis: '撤回旧解释并安排验证',
}

function MemoryConfirmation({ turn, saving, error, onConfirm }) {
  const draft = turn.answer?.memoryDraft
  if (!draft || !memoryActions[draft.kind]) return null
  if (turn.memorySaved) {
    return (
      <p role="status" className="inline-flex items-center gap-1.5 text-xs font-medium text-success-green">
        <IconCheckCircle size={14} />
        已保存到学习观察。
      </p>
    )
  }
  return (
    <section
      aria-label="学习记忆建议"
      className="rounded-xl border border-amber-border bg-amber-tint/55 p-3.5 space-y-2.5"
    >
      <p className="text-xs sm:text-sm leading-6 text-deep-ink">
        从你这条消息中记录「{draft.quote}」
      </p>
      <button
        className="zb-btn-ghost zb-btn-sm"
        type="button"
        disabled={saving}
        onClick={() => onConfirm(turn.id)}
      >
        <IconBookmark size={13} />
        {saving ? '正在保存…' : memoryActions[draft.kind]}
      </button>
      {error && <p role="alert" className="text-xs text-error-red">{error}</p>}
    </section>
  )
}

function Transcript({ turns, savingMemory, memoryError, onConfirmMemory }) {
  const transcript = useRef(null)
  const lastTurn = turns.at(-1)
  useEffect(() => {
    if (transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight
  }, [lastTurn?.id, lastTurn?.status])

  return (
    <ol
      ref={transcript}
      aria-label="对话记录"
      className="flex-1 min-h-0 max-h-[54vh] lg:max-h-none space-y-5 overflow-y-auto px-5 sm:px-6 py-5"
    >
      {turns.map(turn => (
        <li key={turn.id} className="space-y-4">
          <Message>
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere] text-[15px] leading-7">
              {turn.message}
            </p>
          </Message>
          {turn.waiting && (
            <Message tutor>
              <RichText content={turn.waiting.question} />
            </Message>
          )}
          {turn.answer && (
            <Message tutor>
              <Answer answer={turn.answer} />
              {turn.answer.memoryDraft && (
                <div className="mt-3.5 pt-3 border-t border-whisper-line/70">
                  <MemoryConfirmation
                    turn={turn}
                    saving={savingMemory === turn.id}
                    error={memoryError?.id === turn.id ? memoryError.text : ''}
                    onConfirm={onConfirmMemory}
                  />
                </div>
              )}
            </Message>
          )}
          {(turn.progress?.label || statusMessages[turn.status]) && (
            <p role="status" className="flex items-center gap-2 pl-1 sm:pl-9 text-xs text-warm-stone">
              {activeStatuses.has(turn.status) && (
                <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-deep-teal animate-soft-pulse" />
              )}
              <span>{turn.progress?.label || statusMessages[turn.status]}</span>
            </p>
          )}
        </li>
      ))}
    </ol>
  )
}

function Conversation({ id, directoryTitle, target, practiceResource, onConversation }) {
  const navigate = useNavigate()
  const path = conversationPath(id)
  const resource = useRead(path)
  const command = useChatCommand(pendingKey(path + '/turns'))
  const [draft, setDraft] = useState('')
  const [reconcileError, setReconcileError] = useState(false)
  const [attaching, setAttaching] = useState(false)
  const [attachmentError, setAttachmentError] = useState('')
  const [savingMemory, setSavingMemory] = useState(null)
  const [memoryError, setMemoryError] = useState(null)
  const mounted = useRef(false)
  const active = resource.data?.turns.findLast(turn => activeStatuses.has(turn.status))
  const waiting = active?.status === 'waiting' ? active.waiting : null

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  function apply(value) {
    resource.update(value)
    onConversation(value)
  }

  useEffect(() => {
    if (!active || command.busy || command.pending || attaching || reconcileError) return
    const abort = new AbortController()
    const timer = window.setTimeout(async () => {
      try {
        const value = await http.post(`${path}/turns/${encodeURIComponent(active.id)}/reconcile`, {}, { signal: abort.signal })
        if (!abort.signal.aborted) apply(value)
      } catch {
        if (!abort.signal.aborted) setReconcileError(true)
      }
    }, active.status === 'waiting' ? 30000 : 500)
    return () => {
      window.clearTimeout(timer)
      abort.abort()
    }
  }, [path, active, command.busy, command.pending, attaching, reconcileError])

  if (!resource.data) {
    return (
      <section className="p-6 sm:p-8 flex items-center justify-center">
        <ReadStatus resource={resource} loading="正在恢复对话…" />
      </section>
    )
  }

  const { title, attachments, turns } = resource.data
  const displayTitle = directoryTitle || title
  const alreadyAttached = target && attachments.some(
    item => item.practiceId === target.practiceId && item.submissionVersion === target.submissionVersion,
  )
  const blocked = command.busy || attaching
    || (!command.pending && !waiting && Boolean(active || (target && !alreadyAttached)))

  function send(action = 'answer') {
    if (!command.pending && action === 'answer' && !draft.trim()) return
    const input = { message: action === 'cancel' ? '结束这次追问' : draft.trim() }
    if (waiting) input.replyTo = { id: active.id, interruptId: waiting.interruptId, version: waiting.version, action }
    command.execute(input, body => http.post(path + '/turns', body), value => {
      setDraft('')
      setReconcileError(false)
      apply(value)
    })
  }

  async function attach() {
    setAttaching(true)
    setAttachmentError('')
    try {
      const saved = await http.post(path + '/attachments', target)
      if (!mounted.current) return
      apply(saved)
      navigate(chatPath(id), { replace: true })
    } catch (error) {
      if (mounted.current) setAttachmentError(errorMessages[error.code] || '暂时无法确认已加入练习，请重试。')
    } finally {
      if (mounted.current) setAttaching(false)
    }
  }

  async function confirmMemory(turnId) {
    if (savingMemory) return
    setSavingMemory(turnId)
    setMemoryError(null)
    try {
      const value = await http.post(`${path}/turns/${encodeURIComponent(turnId)}/memory`, {})
      if (mounted.current) apply(value)
    } catch (error) {
      if (mounted.current) {
        setMemoryError({
          id: turnId,
          text: errorMessages[error.code] || '暂时无法确认保存结果。可以重试。',
        })
      }
    } finally {
      if (mounted.current) setSavingMemory(null)
    }
  }

  return (
    <section className="min-w-0 min-h-0 flex flex-col bg-warm-paper/35 overflow-hidden">
      {/* Thread Header + Attachments */}
      <div className="border-b border-whisper-line bg-pure-surface px-5 sm:px-6 py-4 space-y-3">
        <h1 className="break-words font-serif text-xl sm:text-2xl font-semibold text-deep-ink">{displayTitle}</h1>

        {attachments.map(item => (
          <AttachmentCard key={`${item.practiceId}:${item.submissionVersion}`} attachment={item} />
        ))}

        {target && (alreadyAttached ? (
          <Link to={chatPath(id)} className="zb-link text-xs">这套练习已加入，返回对话</Link>
        ) : (
          <PendingAttachment target={target} resource={practiceResource}>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <button
                type="button"
                className="zb-btn-primary zb-btn-sm"
                onClick={attach}
                disabled={attaching || Boolean(active) || command.busy || Boolean(command.pending)}
              >
                {attaching ? '正在加入…' : '加入当前对话'}
              </button>
              <Link to={chatPath(id)} className="zb-link text-xs">仅进入对话</Link>
            </div>
            {active && <p className="mt-2 text-xs text-warm-stone">当前问题结束后可以加入。</p>}
            {attachmentError && <p role="alert" className="mt-2 text-xs text-error-red">{attachmentError}</p>}
          </PendingAttachment>
        ))}
      </div>

      {/* Transcript or empty conversation prompt */}
      {turns.length ? (
        <Transcript
          turns={turns}
          savingMemory={savingMemory}
          memoryError={memoryError}
          onConfirmMemory={confirmMemory}
        />
      ) : (
        <div className="flex-1 flex items-center justify-center px-6 py-14 text-center">
          <div className="max-w-md space-y-2">
            <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-xl bg-teal-tint border border-teal-border text-deep-teal">
              <IconChat size={18} />
            </div>
            <p className="text-sm leading-6 text-warm-stone">
              {attachments.length
                ? '选一道题开始复盘，比如：第 2 题该怎样判断受力方向？'
                : '问一个概念，或说说你在哪一步卡住了。'}
            </p>
          </div>
        </div>
      )}

      {/* Grounded Composer Dock */}
      <div className="border-t border-whisper-line bg-paper-inset/80 px-5 sm:px-6 py-4 space-y-3">
        {reconcileError && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-border bg-amber-tint/60 px-3.5 py-2 text-xs text-deep-ink">
            <p>暂时无法核对回答状态。</p>
            <button type="button" className="zb-btn-ghost zb-btn-sm" onClick={() => setReconcileError(false)}>
              重新核对
            </button>
          </div>
        )}

        <Composer
          draft={draft}
          onDraft={setDraft}
          onSend={() => send()}
          onCancel={() => send('cancel')}
          disabled={blocked}
          pending={command.pending}
          busy={command.busy}
          reply={waiting}
        />

        {command.error && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-border bg-red-tint/70 px-3.5 py-2.5 text-xs text-error-red">
            <p>{command.error}</p>
            {!command.pending && (
              <button type="button" className="zb-btn-ghost zb-btn-sm" onClick={resource.reload}>
                重新读取对话
              </button>
            )}
          </div>
        )}

        {command.pending && !command.busy && !command.error && (
          <p role="status" className="text-xs text-warm-stone">
            上次送出尚未确认，可以重试同一次操作。
          </p>
        )}
      </div>
    </section>
  )
}

function attachmentQuery(target) {
  return target ? '?' + new URLSearchParams(target).toString() : ''
}

export default function ChatWorkspace() {
  const { id } = useParams()
  const navigate = useNavigate()
  const [search] = useSearchParams()
  const practiceId = search.get('practiceId')
  const submissionVersion = search.get('submissionVersion')
  const initialDraft = search.get('draft') || ''
  const target = practiceId && submissionVersion ? { practiceId, submissionVersion } : null
  const query = attachmentQuery(target)
  const directory = useRead(conversationsPath)
  const practice = useRead(target ? `/api/tutor/practices/${encodeURIComponent(target.practiceId)}` : null)
  const [searchQuery, setSearchQuery] = useState('')
  const [editingId, setEditingId] = useState(null)
  const [editingTitle, setEditingTitle] = useState('')
  const [deletingId, setDeletingId] = useState(null)
  const [manageBusy, setManageBusy] = useState(false)
  const [manageError, setManageError] = useState('')

  function updateDirectory(detail) {
    const { conversationId, title, updatedAt } = detail
    directory.update(previous => ({
      conversations: [
        { conversationId, title, updatedAt },
        ...(previous?.conversations ?? []).filter(item => item.conversationId !== conversationId),
      ].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    }))
  }

  async function saveRename(targetId) {
    const trimmed = editingTitle.trim()
    if (!trimmed || manageBusy) return
    setManageBusy(true)
    setManageError('')
    try {
      const saved = await http.patch(conversationPath(targetId), { title: trimmed })
      updateDirectory(saved)
      setEditingId(null)
      setEditingTitle('')
    } catch (error) {
      setManageError(errorMessages[error.code] || '重命名失败，请稍后重试。')
    } finally {
      setManageBusy(false)
    }
  }

  async function confirmDelete(targetId) {
    if (manageBusy) return
    setManageBusy(true)
    setManageError('')
    try {
      await http.del(conversationPath(targetId))
      directory.update(previous => ({
        conversations: (previous?.conversations ?? []).filter(item => item.conversationId !== targetId),
      }))
      setDeletingId(null)
      if (targetId === id) navigate('/chat' + query, { replace: true })
    } catch (error) {
      setManageError(errorMessages[error.code] || '无法删除该会话，请稍后重试。')
    } finally {
      setManageBusy(false)
    }
  }

  const allConversations = directory.data?.conversations ?? []
  const needle = searchQuery.trim().toLowerCase()
  const visibleConversations = needle
    ? allConversations.filter(item => item.title.toLowerCase().includes(needle))
    : allConversations
  const activeTitle = id ? allConversations.find(item => item.conversationId === id)?.title : undefined

  return (
    <div className="rounded-2xl border border-whisper-line bg-pure-surface shadow-paper overflow-hidden grid lg:grid-cols-[18rem_minmax(0,1fr)] lg:h-[calc(100vh-8.5rem)] lg:min-h-[520px] lg:max-h-[820px]">
      {/* Left Conversation Sidebar */}
      <aside
        aria-label="Tutor 会话"
        className="min-w-0 min-h-0 bg-paper-inset/90 border-b lg:border-b-0 lg:border-r border-whisper-line flex flex-col overflow-hidden"
      >
        <div className="flex items-center justify-between gap-2 px-4 py-3.5 border-b border-whisper-line/80">
          <div className="flex items-center gap-2">
            <IconChat size={16} className="text-deep-teal" />
            <h2 className="text-sm font-semibold text-deep-ink">会话</h2>
          </div>
          <Link className="zb-btn-ghost zb-btn-sm" to={'/chat' + query}>
            <IconPlus size={13} />
            新对话
          </Link>
        </div>

        {allConversations.length >= 4 && (
          <div className="px-3 pt-3 pb-1">
            <div className="relative">
              <IconSearch size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-stone" />
              <input
                type="search"
                aria-label="搜索会话"
                placeholder="搜索会话标题…"
                value={searchQuery}
                onChange={event => setSearchQuery(event.target.value)}
                className="w-full h-8 rounded-lg border border-whisper-line bg-pure-surface pl-8 pr-2.5 text-xs text-deep-ink placeholder:text-muted-stone/75 focus:border-deep-teal focus:outline-none focus:ring-2 focus:ring-deep-teal/15"
              />
            </div>
          </div>
        )}

        {manageError && (
          <p role="alert" className="mx-3 mt-2 rounded-lg border border-red-border bg-red-tint/70 px-2.5 py-1.5 text-xs text-error-red">
            {manageError}
          </p>
        )}

        <div className="p-3 flex-1 overflow-y-auto">
          {!directory.data ? (
            <div className="p-1">
              <ReadStatus resource={directory} loading="正在读取会话…" />
            </div>
          ) : allConversations.length === 0 ? (
            <p className="px-2 py-6 text-center text-xs text-muted-stone">暂无已保存的会话。</p>
          ) : visibleConversations.length === 0 ? (
            <p className="px-2 py-6 text-center text-xs text-muted-stone">没有找到匹配的会话。</p>
          ) : (
            <nav aria-label="会话列表">
              <ul className="flex gap-1.5 overflow-x-auto lg:flex-col lg:overflow-x-visible">
                {visibleConversations.map(item => {
                  const isEditing = editingId === item.conversationId
                  const isDeleting = deletingId === item.conversationId
                  return (
                    <li key={item.conversationId} className="group min-w-[10rem] lg:min-w-0">
                      {isEditing ? (
                        <form
                          className="flex items-center gap-1 rounded-xl border border-deep-teal/60 bg-pure-surface px-2 py-1.5 shadow-paper"
                          onSubmit={event => {
                            event.preventDefault()
                            saveRename(item.conversationId)
                          }}
                        >
                          <input
                            type="text"
                            aria-label="会话名称"
                            maxLength={80}
                            autoFocus
                            value={editingTitle}
                            onChange={event => setEditingTitle(event.target.value)}
                            onKeyDown={event => {
                              if (event.key === 'Escape') {
                                setEditingId(null)
                                setEditingTitle('')
                              }
                            }}
                            disabled={manageBusy}
                            className="min-w-0 flex-1 bg-transparent px-1 text-xs text-deep-ink focus:outline-none"
                          />
                          <button
                            type="submit"
                            aria-label="保存名称"
                            disabled={manageBusy || !editingTitle.trim()}
                            className="rounded p-1 text-deep-teal hover:bg-teal-tint disabled:opacity-40"
                          >
                            <IconCheck size={13} />
                          </button>
                          <button
                            type="button"
                            aria-label="取消重命名"
                            disabled={manageBusy}
                            onClick={() => { setEditingId(null); setEditingTitle('') }}
                            className="rounded p-1 text-muted-stone hover:bg-paper-inset hover:text-deep-ink"
                          >
                            <IconX size={13} />
                          </button>
                        </form>
                      ) : isDeleting ? (
                        <div className="rounded-xl border border-red-border bg-red-tint/55 px-2.5 py-2 space-y-1.5">
                          <p className="text-xs text-deep-ink line-clamp-1">删除「{item.title}」？</p>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={manageBusy}
                              onClick={() => confirmDelete(item.conversationId)}
                              className="rounded-md bg-error-red px-2 py-0.5 text-[11px] font-medium text-white hover:opacity-90 disabled:opacity-50"
                            >
                              {manageBusy ? '删除中…' : '确认删除'}
                            </button>
                            <button
                              type="button"
                              disabled={manageBusy}
                              onClick={() => setDeletingId(null)}
                              className="rounded-md border border-whisper-line bg-pure-surface px-2 py-0.5 text-[11px] text-warm-stone hover:text-deep-ink"
                            >
                              取消
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="relative flex items-center gap-1">
                          <NavLink
                            to={chatPath(item.conversationId) + query}
                            className={({ isActive }) =>
                              `block flex-1 min-w-0 break-words rounded-xl px-3 py-2.5 pr-14 lg:pr-12 text-sm transition-all duration-150 ${
                                isActive
                                  ? 'bg-pure-surface border border-whisper-line text-deep-teal font-semibold shadow-paper'
                                  : 'border border-transparent text-warm-stone hover:bg-paper-hover/70 hover:text-deep-ink'
                              }`
                            }
                          >
                            {item.title}
                          </NavLink>
                          <div className="absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-0.5 opacity-80 lg:opacity-0 lg:group-hover:opacity-100 lg:focus-within:opacity-100 transition-opacity">
                            <button
                              type="button"
                              title="重命名"
                              aria-label={`重命名会话 ${item.title}`}
                              onClick={() => {
                                setDeletingId(null)
                                setManageError('')
                                setEditingId(item.conversationId)
                                setEditingTitle(item.title)
                              }}
                              className="rounded-md p-1 text-muted-stone hover:bg-pure-surface hover:text-deep-teal"
                            >
                              <IconEdit size={13} />
                            </button>
                            <button
                              type="button"
                              title="删除"
                              aria-label={`删除会话 ${item.title}`}
                              onClick={() => {
                                setEditingId(null)
                                setManageError('')
                                setDeletingId(item.conversationId)
                              }}
                              className="rounded-md p-1 text-muted-stone hover:bg-pure-surface hover:text-error-red"
                            >
                              <IconTrash size={13} />
                            </button>
                          </div>
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>
            </nav>
          )}
        </div>
      </aside>

      {/* Right Main Chat Stage */}
      {id ? (
        <Conversation
          key={id + query}
          id={id}
          directoryTitle={activeTitle}
          target={target}
          practiceResource={practice}
          onConversation={updateDirectory}
        />
      ) : (
        <ChatLanding
          key={query}
          target={target}
          initialDraft={initialDraft}
          practiceResource={practice}
          onConversation={updateDirectory}
        />
      )}
    </div>
  )
}
