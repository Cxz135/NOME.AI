import { Link } from 'react-router-dom'
import { IconArrowRight, IconChevronDown, IconCompass, IconRefresh, IconSpark } from '../../components/Icons'

export const learningMapUrl = nodeId => nodeId ? `/learning-map?nodeId=${encodeURIComponent(nodeId)}` : '/learning-map'

const nodeLabels = {
  charge: '电荷',
  'electric-field': '电场',
  'electric-field-strength': '电场强度',
  'electric-field-lines': '电场线',
  'electric-force-on-charge': '电荷在电场中受力',
  'e-f-q': '场强与电场力公式',
  'determine-electric-force-direction': '判断电场力方向',
  'read-electric-field-line-direction': '从电场线图读方向',
  'determine-force-direction-from-field-lines': '从电场线图判断受力',
  'topic-electric-fields-demo': '电场单元',
}

export const learningNodeLabel = (id, fallback, zhName) => {
  if (zhName && typeof zhName === 'string' && zhName.trim()) return zhName.trim()
  if (nodeLabels[id]) return nodeLabels[id]
  if (fallback && fallback !== id) return fallback
  if (!id || typeof id !== 'string') return ''
  return id.replace(/[-_]+/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase())
}

export const nodeTypeMeta = {
  Concept: { label: '核心概念', short: '概念', dot: 'bg-deep-teal', pill: 'border-teal-border bg-teal-tint/70 text-deep-teal' },
  Formula: { label: '公式定律', short: '公式', dot: 'bg-indigo-600', pill: 'border-indigo-200 bg-indigo-50/80 text-indigo-700' },
  Skill: { label: '解题技能', short: '技能', dot: 'bg-amber-600', pill: 'border-amber-200 bg-amber-50/85 text-amber-800' },
  BigIdea: { label: '物理观念', short: '观念', dot: 'bg-purple-600', pill: 'border-purple-200 bg-purple-50/80 text-purple-700' },
  Topic: { label: '章节单元', short: '章节', dot: 'bg-warm-stone', pill: 'border-whisper-line bg-paper-inset text-warm-stone' },
}

const relationLabels = {
  PREREQUISITE_OF: '先修关系',
  REQUIRES_SKILL: '需要技能',
  BELONGS_TO: '章节归属',
  EXEMPLIFIES: '所属观念',
  COMMONLY_CONFUSED: '易混淆',
  CONTRASTED_WITH: '易混淆对照',
  TESTED_TOGETHER: '高频同考',
  EQUIVALENT_ROUTE: '等价解法',
}

export const relationLabel = type => relationLabels[type] ?? '课程关系'

const reasons = {
  check_prerequisite: '先用一道短题检查这个前置概念，再回到原目标。',
  prerequisite_verified: '已有近期的独立作答支持前置概念。现在用新题验证目标技能。',
  verify_target: '在新的情境中再试一次，确认是否掌握。',
  no_pending_verification: '当前没有待验证事项。',
  evidence_pending: '作答已保存，学习观察同步后会更新建议。',
  no_reviewed_probe: '当前没有可用的新复测题。',
  learn_prerequisite: '可先阅读这个概念的课程依据，再回到当前目标继续学习。',
}

export function nodeStatus(node, status) {
  if (status === 'unavailable' || node.assessment_availability === 'unavailable_state') {
    return { label: '证据暂不可用', color: 'text-error-red', dot: 'bg-error-red' }
  }
  if (status === 'syncing' || node.assessment_availability === 'pending') {
    return { label: '证据同步中', color: 'text-warm-stone', dot: 'bg-muted-stone' }
  }
  if (node.mastery_confidence === 'verify') {
    return {
      label: node.mastery_level === 'proficient' ? '熟练 · 待验证' : '待验证',
      color: 'text-alert-amber',
      dot: 'bg-alert-amber',
    }
  }
  if (node.mastery_level === 'proficient') {
    return { label: '熟练 · 近期已验证', color: 'text-success-green', dot: 'bg-success-green' }
  }
  if (node.demonstrated_status === 'unassisted_success_observed') {
    return { label: '有独立答对记录', color: 'text-deep-teal', dot: 'bg-deep-teal' }
  }
  if (node.mastery_level === 'practicing') {
    return { label: '有练习记录', color: 'text-warm-stone', dot: 'bg-warm-stone' }
  }
  return { label: '暂无作答证据', color: 'text-muted-stone', dot: 'bg-strong-line' }
}

function suggestionLabel(recommendation, nodes) {
  const node = nodes.get(recommendation.node_id)
  const label = learningNodeLabel(recommendation.node_id, node?.label, node?.zh_name)
  switch (recommendation.action) {
    case 'probe_prerequisite': return `先核查前置 · ${label}`
    case 'probe_target': return `复测 · ${label}`
    case 'learn_prerequisite_first': return `先学习 · ${label}`
    case 'not_needed': return '暂时无需复测'
    default: return '暂无复测建议'
  }
}

function pathLabel(plan, nodes) {
  if (plan.status === 'syncing') return '学习观察正在同步'
  if (plan.status === 'unavailable') return '学习建议暂不可用'
  return suggestionLabel(plan.recommendation, nodes)
}

export function ChatLearningPath({ plan }) {
  const nodes = new Map(plan.nodes.map(node => [node.id, node]))
  return (
    <section
      aria-label="本回合的学习建议"
      className="rounded-xl border border-teal-border/80 bg-teal-tint/65 px-4 py-3 text-sm space-y-1.5"
    >
      <div className="flex items-center gap-1.5 font-semibold text-deep-ink">
        <IconCompass size={15} className="text-deep-teal" />
        <p>{pathLabel(plan, nodes)}</p>
      </div>
      {plan.release?.release_version && (
        <p className="font-mono text-[11px] text-muted-stone">
          本回合课程版本 · {plan.release.release_version}
        </p>
      )}
      <Link
        className="inline-flex items-center gap-1 pt-0.5 text-xs font-medium text-deep-teal hover:text-deep-teal-hover"
        to={learningMapUrl(plan.target_node_id)}
      >
        查看当前学习路径
        <IconArrowRight size={13} />
      </Link>
    </section>
  )
}

export function LearningPath({ plan, onRetry }) {
  const recommendation = plan.recommendation
  const nodes = new Map(plan.nodes.map(node => [node.id, node]))
  const lesson = plan.status === 'ready' && recommendation.action === 'learn_prerequisite_first'
  const question = plan.status === 'ready' && recommendation.question_id
  const practiceParams = question && new URLSearchParams({ questionId: question, returnNodeId: plan.target_node_id })
  const path = plan.path_node_ids.map(id => learningNodeLabel(id, nodes.get(id)?.label, nodes.get(id)?.zh_name))

  return (
    <section aria-label="当前的复测建议" className="zb-card border-teal-border/80 space-y-3.5">
      <div className="flex items-start gap-2">
        <IconSpark size={16} className="mt-1 text-deep-teal" />
        <h2 className="zb-section-title">{pathLabel(plan, nodes)}</h2>
      </div>

      {reasons[recommendation.reason] && (
        <p className="text-sm leading-6 text-warm-stone">{reasons[recommendation.reason]}</p>
      )}

      {path.length > 1 && (
        <p
          className="rounded-lg bg-teal-tint/65 border border-teal-border/70 px-3 py-2 text-xs font-medium text-deep-teal"
          aria-label="建议经过的先修关系"
        >
          {path.join(' → ')}
        </p>
      )}

      <div className="flex flex-wrap gap-2 pt-0.5">
        {plan.status === 'syncing' && (
          <button type="button" className="zb-btn-ghost zb-btn-sm" onClick={onRetry}>
            <IconRefresh size={14} />
            重新读取
          </button>
        )}
        {question && (
          <Link className="zb-btn-primary zb-btn-sm" to={`/tutor?${practiceParams}`}>
            打开推荐练习
            <IconArrowRight size={14} />
          </Link>
        )}
        {lesson && (
          <Link className="zb-btn-primary zb-btn-sm" to={learningMapUrl(recommendation.node_id)}>
            查看前置概念
            <IconArrowRight size={14} />
          </Link>
        )}
      </div>

      {recommendation.evidence_episode_ids.length > 0 && (
        <details className="group rounded-xl border border-whisper-line bg-paper-inset/70 px-3.5 py-2.5 text-sm">
          <summary className="flex cursor-pointer items-center justify-between text-xs font-medium text-deep-teal">
            <span>查看作答依据</span>
            <IconChevronDown size={14} className="transition-transform group-open:rotate-180" />
          </summary>
          <ul className="mt-2.5 flex flex-wrap gap-2 border-t border-whisper-line/70 pt-2.5">
            {recommendation.evidence_episode_ids.map((episodeId, index) => (
              <li key={episodeId}>
                <Link
                  className="inline-flex items-center gap-1 rounded-full border border-teal-border bg-pure-surface px-2.5 py-1 text-xs font-medium text-deep-teal hover:bg-teal-tint"
                  to={`/summary/${encodeURIComponent(episodeId)}`}
                >
                  查看作答 {index + 1}
                </Link>
              </li>
            ))}
          </ul>
        </details>
      )}

      {plan.sources.length > 0 && (
        <details className="group rounded-xl border border-whisper-line bg-paper-inset/70 px-3.5 py-2.5 text-sm">
          <summary className="flex cursor-pointer items-center justify-between text-xs font-medium text-deep-teal">
            <span>查看课程关系依据</span>
            <IconChevronDown size={14} className="transition-transform group-open:rotate-180" />
          </summary>
          <div className="mt-2.5 space-y-2 border-t border-whisper-line/70 pt-2.5">
            {plan.sources.map(source => (
              <p key={source.id} className="whitespace-pre-wrap text-xs leading-6 text-warm-stone">
                {source.text}
              </p>
            ))}
          </div>
        </details>
      )}

      {plan.degraded && (
        <p className="text-xs text-muted-stone">正在使用同一版本的课程关系。</p>
      )}
    </section>
  )
}
