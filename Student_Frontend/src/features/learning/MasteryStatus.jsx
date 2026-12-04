import { Link } from 'react-router-dom'
import { learningMapUrl } from './LearningPath'
import { StatusPill } from '../../components/LearningUI'
import { IconArrowRight, IconMap, IconSpark } from '../../components/Icons'

const levelText = {
  unassessed: '暂无证据',
  practicing: '练习中',
  proficient: '熟练',
}

const levelTone = {
  unassessed: 'stone',
  practicing: 'teal',
  proficient: 'green',
}

const confidenceText = {
  limited: '证据有限',
  current: '近期已验证',
  verify: '待验证',
}

const confidenceTone = {
  limited: 'stone',
  current: 'green',
  verify: 'amber',
}

const reasonText = {
  insufficient_assessments: '继续独立完成新的变式，补充掌握证据。',
  independent_successes: '已连续首次答对三道不同的中等变式，本次作答前均未记录帮助。',
  assessment_conflict: '最近独立作答和此前表现有差异，建议换题确认。',
  reported_concern: '你在对话里确认了一条待验证的疑点。',
  retention_due: '距离上次验证已有一段时间，可以用新题确认是否仍然记得。',
  verification_passed: '已通过新情境的独立复测。',
  downgraded_after_conflicts: '不同的新题上重复出现错误，已更新等级。',
}

export default function MasteryStatus({ state, pathNodeId = state?.node_id }) {
  const mastery = state?.mastery
  if (!mastery) return null
  const graphRetest = pathNodeId && mastery.confidence === 'verify'
  const reasons = mastery.reason_codes.filter(code => reasonText[code])

  return (
    <section
      aria-label="掌握与验证"
      className="zb-inset space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <strong className="text-sm font-semibold text-deep-ink">
            掌握等级 · {levelText[mastery.level]}
          </strong>
          <StatusPill tone={confidenceTone[mastery.confidence] || 'stone'}>
            {confidenceText[mastery.confidence]}
          </StatusPill>
          {mastery.level && (
            <span className="sr-only">{levelTone[mastery.level]}</span>
          )}
        </div>
        {mastery.score != null && (
          <span className="rounded-md bg-pure-surface border border-whisper-line px-2 py-0.5 font-mono text-xs tabular-nums text-warm-stone">
            规则分 {mastery.score}
          </span>
        )}
      </div>

      {reasons.length > 0 && (
        <div className="space-y-1">
          {reasons.map(code => (
            <p className="text-sm leading-6 text-warm-stone" key={code}>
              {reasonText[code]}
            </p>
          ))}
        </div>
      )}

      {state.preferences?.diagram_first && (
        <div className="inline-flex items-center gap-1.5 rounded-lg bg-teal-tint/70 border border-teal-border/60 px-2.5 py-1 text-xs font-medium text-deep-teal">
          <IconSpark size={13} />
          <span>教学偏好 · 先画图，再写公式</span>
        </div>
      )}

      {(graphRetest || mastery.next_probe_question_id) && (
        <div className="pt-1">
          {graphRetest && (
            <Link className="zb-btn-soft zb-btn-sm" to={learningMapUrl(pathNodeId)}>
              <IconMap size={14} />
              查看复测建议
            </Link>
          )}
          {!graphRetest && mastery.next_probe_question_id && (
            <Link
              className="zb-btn-soft zb-btn-sm"
              to={`/tutor?questionId=${encodeURIComponent(mastery.next_probe_question_id)}`}
            >
              开始针对性复测
              <IconArrowRight size={14} />
            </Link>
          )}
        </div>
      )}

      {!graphRetest && mastery.confidence === 'verify' && !mastery.next_probe_question_id && (
        <p className="text-xs text-muted-stone">暂无未做过的已审核复测题。</p>
      )}
    </section>
  )
}
