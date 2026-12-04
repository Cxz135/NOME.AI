import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { IconAlert, IconArrowLeft, IconRefresh } from './Icons'
import { difficultyLabel } from '../features/learning/labels'

const pillTones = {
  teal: {
    wrap: 'bg-teal-tint text-deep-teal border-teal-border/80',
    dot: 'bg-deep-teal',
  },
  green: {
    wrap: 'bg-green-tint text-success-green border-green-border',
    dot: 'bg-success-green',
  },
  amber: {
    wrap: 'bg-amber-tint text-alert-amber border-amber-border',
    dot: 'bg-alert-amber',
  },
  red: {
    wrap: 'bg-red-tint text-error-red border-red-border',
    dot: 'bg-error-red',
  },
  stone: {
    wrap: 'bg-paper-inset text-warm-stone border-whisper-line',
    dot: 'bg-muted-stone',
  },
}

export function StatusPill({ tone = 'stone', dot = true, children, className = '' }) {
  const styles = pillTones[tone] ?? pillTones.stone
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium whitespace-nowrap ${styles.wrap} ${className}`}>
      {dot && <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${styles.dot}`} />}
      {children}
    </span>
  )
}

export function DifficultyPill({ difficulty, className = '' }) {
  const label = difficultyLabel[difficulty]
  if (!label) return null
  const tone = difficulty === 3 ? 'amber' : difficulty === 2 ? 'teal' : 'stone'
  return <StatusPill tone={tone} dot={false} className={className}>{label}</StatusPill>
}

export function PageHeader({ eyebrow, title, subtitle, action }) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-4 pb-2">
      <div className="min-w-0 max-w-2xl">
        {eyebrow && <p className="zb-eyebrow mb-1.5">{eyebrow}</p>}
        <h1 className="zb-page-title">{title}</h1>
        {subtitle && <p className="mt-2 text-sm sm:text-[15px] leading-relaxed text-warm-stone">{subtitle}</p>}
      </div>
      {action && <div className="flex flex-wrap items-center gap-2 shrink-0">{action}</div>}
    </header>
  )
}

export function BreadcrumbBack({ to, children }) {
  return (
    <Link
      to={to}
      className="inline-flex items-center gap-1.5 text-sm font-medium text-warm-stone transition-colors hover:text-deep-teal"
    >
      <IconArrowLeft size={15} />
      <span>{children}</span>
    </Link>
  )
}

export function ResourceStateCard({ error, message = '正在读取已保存的学习记录…', retry, retryLabel = '重新读取' }) {
  if (error) {
    return (
      <section className="zb-card border-red-border/80 bg-pure-surface" role="alert">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 rounded-lg bg-red-tint p-2 text-error-red">
            <IconAlert size={18} />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-sm leading-6 text-deep-ink">{error}</p>
            {retry && (
              <button type="button" className="zb-btn-ghost zb-btn-sm mt-3" onClick={retry}>
                <IconRefresh size={14} />
                {retryLabel}
              </button>
            )}
          </div>
        </div>
      </section>
    )
  }

  return (
    <section className="zb-card" role="status">
      <div className="flex items-center gap-3 text-sm text-warm-stone">
        <span aria-hidden="true" className="h-2 w-2 rounded-full bg-deep-teal animate-soft-pulse" />
        <p>{message}</p>
      </div>
      <div aria-hidden="true" className="mt-4 space-y-2.5">
        <div className="h-3.5 w-2/3 rounded-md bg-paper-hover" />
        <div className="h-3.5 w-5/12 rounded-md bg-paper-inset" />
      </div>
    </section>
  )
}

export function observationTone(status) {
  if (status === 'unassisted_success_observed') return 'green'
  if (status === 'assisted_success' || status === 'retry_success' || status === 'mixed' || status === 'needed' || status === 'coverage_needed' || status === 'retention_due') return 'amber'
  if (status === 'incorrect_observed' || status === 'needs_review') return 'red'
  if (status === 'repeated_success') return 'teal'
  return 'stone'
}

export function QuestionFigure({ image, imageDescription, compact = false, showDescription = true }) {
  const [zoomed, setZoomed] = useState(false)
  const hasAsset = typeof image === 'string' && image.startsWith('/question-assets/')
  const src = hasAsset ? import.meta.env.BASE_URL + image.slice(1) : ''

  useEffect(() => {
    if (!zoomed) return
    const onKey = event => {
      if (event.key === 'Escape') setZoomed(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [zoomed])

  if (!hasAsset) {
    if (!showDescription || !imageDescription) return null
    return (
      <p className="rounded-xl bg-paper-inset border border-whisper-line/80 px-4 py-3 text-xs leading-6 text-warm-stone">
        图示说明：{imageDescription}
      </p>
    )
  }

  return (
    <>
      <figure className="rounded-xl border border-whisper-line bg-pure-surface p-3 sm:p-4 space-y-2.5">
        <button
          type="button"
          className="group relative block w-full cursor-zoom-in rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-deep-teal"
          aria-label="放大查看题目示意图"
          onClick={() => setZoomed(true)}
        >
          <img
            loading="lazy"
            className={`mx-auto max-w-full rounded-lg bg-white object-contain ${compact ? 'max-h-56' : 'max-h-96'}`}
            src={src}
            alt={imageDescription || '题目示意图'}
          />
          <span className="mt-2 inline-block text-[11px] font-medium text-muted-stone group-hover:text-deep-teal transition-colors">
            点击查看大图
          </span>
        </button>
        {showDescription && imageDescription && (
          <figcaption className="text-xs leading-5 text-warm-stone border-t border-whisper-line/70 pt-2.5">
            图示说明：{imageDescription}
          </figcaption>
        )}
      </figure>

      {zoomed && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="题目示意图大图"
          className="fixed inset-0 z-50 flex items-center justify-center bg-deep-ink/70 p-4 sm:p-8 backdrop-blur-xs"
          onClick={() => setZoomed(false)}
        >
          <div
            className="relative max-h-[90vh] max-w-4xl overflow-auto rounded-2xl border border-whisper-line bg-pure-surface p-4 sm:p-6 shadow-paper-md space-y-3"
            onClick={event => event.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-4 border-b border-whisper-line pb-3">
              <span className="text-sm font-semibold text-deep-ink">题目示意图</span>
              <button type="button" className="zb-btn-ghost zb-btn-sm" onClick={() => setZoomed(false)}>
                关闭
              </button>
            </div>
            <img
              className="mx-auto max-h-[72vh] w-auto rounded-lg bg-white"
              src={src}
              alt={imageDescription || '题目示意图'}
            />
            {imageDescription && (
              <p className="text-xs leading-6 text-warm-stone">{imageDescription}</p>
            )}
          </div>
        </div>
      )}
    </>
  )
}
