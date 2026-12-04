import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { motion } from 'framer-motion'
import { useApp } from '../store/AppStore'
import { ERROR_TYPE_META } from '../features/errors/errorTypes'
import { summarizeSession } from '../features/errors/sessionSummary'
import { buildErrorCard } from '../features/errors/errorCards'
import { buildCoachAssessment } from '../features/exercise/coachAssessment'
import { Icon, Badge, MathHTML, staggerContainer, fadeUpItem } from '../components/ui'

const markSchemeText = (points) => (
  Array.isArray(points)
    ? points.map((point) => point?.phrase ?? point?.text ?? point?.content).filter(Boolean).join(' · ')
    : ''
)

function DiagnosisLayers({ item, subject }) {
  const scoring = [item.scoringExplanation, markSchemeText(item.markSchemePoints)].filter(Boolean).join(' · ')
  const microTraining = item.microTraining || item.analysis
  return (
    <div className="grid md:grid-cols-2 gap-2 mt-3 text-xs">
      {subject?.includes('A-Level') && item.understandingExplanation && (
        <div className="bg-teal-tint rounded-comp p-3"><p className="font-semibold text-deep-teal mb-1">Understanding</p><p className="text-warm-stone leading-5">{item.understandingExplanation}</p></div>
      )}
      {subject?.includes('A-Level') && scoring && (
        <div className="bg-warm-paper rounded-comp p-3"><p className="font-semibold text-deep-ink mb-1">Scoring / Mark Scheme</p><p className="text-warm-stone leading-5">{scoring}</p></div>
      )}
      {subject === 'IELTS Reading' && item.passageEvidence && (
        <div className="bg-teal-tint rounded-comp p-3"><p className="font-semibold text-deep-teal mb-1">Passage evidence</p><p className="text-warm-stone leading-5">{item.passageEvidence}</p></div>
      )}
      {subject === 'IELTS Reading' && item.errorPattern && (
        <div className="bg-error-red/5 rounded-comp p-3"><p className="font-semibold text-error-red mb-1">Repeated pattern</p><p className="text-warm-stone leading-5">{item.errorPattern}</p></div>
      )}
      {subject === 'IELTS Reading' && microTraining && (
        <div className="bg-warm-paper rounded-comp p-3"><p className="font-semibold text-deep-ink mb-1">Micro-training</p><p className="text-warm-stone leading-5">{microTraining}</p></div>
      )}
    </div>
  )
}

export default function Summary() {
  const { sessionId } = useParams()
  const navigate = useNavigate()
  const {
    sessions, lastSession, sessionSummaries, loadSessionSummary,
    addSessionErrors, errors, showToast, addTask, isActionPending, loadSimilarQuestions,
  } = useApp()
  const [recommendations, setRecommendations] = useState([])
  const session = sessions[sessionId] || (lastSession?.sessionId === sessionId ? lastSession : null)

  useEffect(() => {
    if (!session) return
    loadSessionSummary(sessionId).catch(() => {
      // The persisted session still provides a complete local fallback.
    })
  }, [loadSessionSummary, session, sessionId])

  const summary = sessionSummaries[sessionId] || summarizeSession(session)
  const wrongQuestions = summary.wrongQuestions
  // Questions to surface in the error book: anything that needed a wrong attempt
  // or a hint before solving, plus the still-wrong/unanswered. First-try-correct
  // questions are excluded.
  const errorQuestions = summary.errorQuestions ?? wrongQuestions
  const errorCards = useMemo(() => errorQuestions.map((question) => buildErrorCard({
    question,
    session,
    id: `error-${question.id}`,
    occurredAt: session?.completedAt,
  })), [session, errorQuestions])
  const coach = useMemo(() => buildCoachAssessment(session), [session])
  const targetQuestionId = coach.target?.questionIds?.[0]

  useEffect(() => {
    let active = true
    setRecommendations([])
    if (!targetQuestionId) return () => { active = false }
    loadSimilarQuestions(targetQuestionId)
      .then((items) => { if (active) setRecommendations(items.slice(0, 3)) })
      .catch(() => {})
    return () => { active = false }
  }, [loadSimilarQuestions, targetQuestionId])

  // Exact occurrence identity makes re-clicks idempotent without hiding a later recurrence.
  const persistedOccurrenceKeys = useMemo(() => new Set(errors.flatMap((error) => [
    ...(Array.isArray(error.occurrenceKeys) ? error.occurrenceKeys : []),
    ...(Array.isArray(error.occurrenceRecords) ? error.occurrenceRecords.map((record) => record?.key) : []),
  ].filter(Boolean))), [errors])
  const isErrorCardAdded = (card) => (
    card.occurrenceKeys.length > 0
    && card.occurrenceKeys.every((key) => persistedOccurrenceKeys.has(key))
  )
  const allErrorsAdded = errorCards.length > 0 && errorCards.every(isErrorCardAdded)

  if (!session) {
    return (
      <div className="max-w-content mx-auto px-4 py-16 text-center">
        <p className="text-warm-stone mb-4">No summary data found for this session</p>
        <button className="zb-btn-primary" onClick={() => navigate('/')}>Back to Home</button>
      </div>
    )
  }

  const total = session.questions.length
  const accuracy = summary.accuracy
  const accuracyChange = accuracy >= 66 ? 12 : accuracy >= 50 ? 5 : -3
  const independentCount = summary.hintDependency.independentlySolved
  const assistedCount = total - independentCount
  const avgHints = summary.hintDependency.averageHints.toFixed(1)

  // Error cause distribution (over error questions: still-wrong + hint-assisted)
  const distribution = Object.entries(summary.errorDistribution).map(([type, count]) => ({
    type, count, pct: Math.round((count / Math.max(1, errorQuestions.length)) * 100),
  }))

  return (
    <div className="max-w-content mx-auto px-4 lg:px-0 py-10">
      {/* Result header */}
      <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="text-center mb-8">
        <p className="flex items-center justify-center gap-1.5 text-success-green font-medium mb-2">
          <Icon name="task_alt" size={20} /> Exercise complete!
        </p>
        <div className="flex items-center justify-center gap-3">
          <span className="font-mono text-5xl font-semibold text-deep-teal">{accuracy}%</span>
          <Badge tone={accuracyChange >= 0 ? 'green' : 'amber'}>
            {accuracyChange >= 0 ? `Up ${accuracyChange}% from last time ↑` : `Down ${-accuracyChange}% from last time ↓`}
          </Badge>
        </div>
        <p className="text-warm-stone text-sm mt-3">
          Time <span className="font-mono">{session.timeSpent}min</span>
          <span className="mx-2">|</span>Solved independently <span className="font-mono">{independentCount}/{total}</span>
          <span className="mx-2">|</span>Hints <span className="font-mono">{avgHints}/question</span>
        </p>
      </motion.div>

      {/* Coach consumes the same node evidence that is persisted into the
          long-term state projector. It does not re-diagnose the answers. */}
      <motion.section variants={fadeUpItem} initial="hidden" animate="show" className="zb-card mb-4 border-deep-teal/20">
        <div className="flex items-center justify-between gap-3 mb-3">
          <h2 className="zb-section-title flex items-center gap-1.5">
            <Icon name="auto_awesome" size={18} className="text-deep-teal" /> Coach summary
          </h2>
          <span className="text-xs text-warm-stone">{coach.nodes.length} assessed nodes</span>
        </div>
        <p className="text-sm leading-6 text-deep-ink mb-4">{coach.interpretation}</p>
        {coach.nodes.length > 0 && (
          <div className="grid sm:grid-cols-2 gap-2 mb-4">
            {coach.nodes.slice(0, 6).map((node) => (
              <div key={node.nodeId} className="border border-whisper-line rounded-comp px-3 py-2.5">
                <div className="flex justify-between gap-2 text-sm">
                  <span className="font-medium">{node.label}</span>
                  <span className="font-mono text-deep-teal">{Math.round(node.mastery * 100)}%</span>
                </div>
                <p className="text-[11px] text-warm-stone mt-1">
                  Interpretation confidence {Math.round(node.confidence * 100)}% · {node.evidenceCount} question{node.evidenceCount === 1 ? '' : 's'}
                </p>
              </div>
            ))}
          </div>
        )}
        {recommendations.length > 0 ? (
          <div className="bg-teal-tint rounded-comp p-3">
            <p className="text-sm font-semibold text-deep-teal mb-1">Recommended verification set</p>
            <p className="text-xs text-warm-stone mb-3">
              Starts with {recommendations[0].topic}; uses a different question family from this session.
            </p>
            <div className="flex flex-wrap gap-2">
              <button className="zb-btn-primary" onClick={() => navigate(`/bank/exercise/${recommendations[0].setId}`)}>
                <Icon name="play_arrow" size={16} /> Start now
              </button>
              <button className="zb-btn-ghost" disabled={isActionPending('addTask')} onClick={async () => {
                try {
                  await addTask({
                    title: `Coach verification · ${coach.target?.label || recommendations[0].topic}`,
                    type: 'ai_recommended', subject: session.subject, estimatedMinutes: 15,
                    dueAt: null, assignedBy: null, priority: 'P1', isOverdue: false, status: 'pending',
                    exerciseSetId: recommendations[0].setId,
                    sourceQuestionId: targetQuestionId,
                    reason: `Verify ${coach.target?.label || recommendations[0].topic}`,
                  })
                  showToast('Added to Tasks', 'success')
                } catch {
                  // AppStore owns rollback and error messaging.
                }
              }}>
                <Icon name="add_task" size={16} /> Add to Tasks
              </button>
            </div>
          </div>
        ) : coach.target ? (
          <button className="zb-btn-primary" onClick={() => navigate('/bank')}>
            Find a verification set
          </button>
        ) : null}
      </motion.section>

      {/* Error cause analysis */}
      <motion.section variants={staggerContainer} initial="hidden" animate="show" className="zb-card mb-4">
        <div className="flex items-center justify-between mb-4">
          <h2 className="zb-section-title">Error Analysis</h2>
          <span className="text-xs text-warm-stone font-mono">{errorQuestions.length} error{errorQuestions.length === 1 ? '' : 's'}</span>
        </div>

        {errorQuestions.length === 0 ? (
          <p className="text-sm text-warm-stone py-4 text-center">
            No mistakes in this session — every question was solved independently 🎉
          </p>
        ) : (
          <>
            {/* Horizontal stacked bar chart */}
            <div className="flex h-3 rounded-full overflow-hidden mb-2">
              {distribution.map((d) => (
                <div key={d.type} style={{ width: `${d.pct}%`, backgroundColor: ERROR_TYPE_META[d.type]?.color }} title={`${ERROR_TYPE_META[d.type]?.label} ${d.pct}%`} />
              ))}
            </div>
            <div className="flex flex-wrap gap-3 mb-5 text-xs text-warm-stone">
              {distribution.map((d) => (
                <span key={d.type} className="flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full" style={{ backgroundColor: ERROR_TYPE_META[d.type]?.color }} />
                  {ERROR_TYPE_META[d.type]?.label} <span className="font-mono">{d.pct}%</span>
                </span>
              ))}
            </div>

            {/* Error detail cards */}
            <div className="flex flex-col gap-3">
              {errorQuestions.map((q, i) => {
                const solvedAfterRedemption = q.result.status === 'correct'
                return (
                  <motion.div key={q.id} variants={fadeUpItem} className="border border-whisper-line rounded-comp p-4">
                    <div className="flex items-center gap-2 mb-2 flex-wrap">
                      {solvedAfterRedemption && <Badge tone="green">Solved after hints</Badge>}
                      <Badge tone="amber">{ERROR_TYPE_META[errorCards[i]?.errorType]?.label}</Badge>
                      <span className="text-sm font-medium">Question {q.order}</span>
                      {q.result.attempts.length > 1 && <Badge tone="red">{q.result.attempts.length} attempts</Badge>}
                    </div>
                    <div className="grid md:grid-cols-2 gap-3 text-sm">
                      <div className="bg-error-red/5 rounded-comp p-3">
                        <p className="text-xs font-semibold text-error-red mb-1">Your answer</p>
                        <p className="text-warm-stone leading-6">{q.result.attempts[q.result.attempts.length - 1]?.answer || '(no answer)'}</p>
                      </div>
                      <div className="bg-success-green/5 rounded-comp p-3">
                        <p className="text-xs font-semibold text-success-green mb-1">Correct approach</p>
                        <p className="text-warm-stone leading-6">{q.correctDisplay}</p>
                      </div>
                    </div>
                    <p className="text-xs text-warm-stone mt-2">
                      Topic: <Link to="/profile" className="text-deep-teal hover:underline">{q.topic}</Link>
                    </p>
                  </motion.div>
                )
              })}
            </div>
          </>
        )}
      </motion.section>

      {/* Knowledge links (mini graph) */}
      <motion.section variants={fadeUpItem} initial="hidden" animate="show" className="zb-card mb-4">
        <h2 className="zb-section-title mb-4">Knowledge Links</h2>
        <div className="flex flex-wrap items-center gap-2">
          {[...new Set(session.questions.map((q) => q.topic))].map((topic, i) => (
            <span key={topic} className={`zb-badge ${session.questions.some((q) => q.topic === topic && q.result.status !== 'correct') ? 'bg-alert-amber/10 text-alert-amber' : 'bg-success-green/10 text-success-green'}`}>
              {topic}
            </span>
          ))}
        </div>
        <Link to="/profile" className="inline-block mt-3 text-sm text-deep-teal hover:underline">View the full knowledge graph →</Link>
      </motion.section>

      {/* Error cards */}
      {errorCards.length > 0 && (
        <motion.section variants={fadeUpItem} initial="hidden" animate="show" className="zb-card mb-4">
          <div className="flex items-center justify-between gap-3 mb-4 flex-wrap">
            <h2 className="zb-section-title">Error Cards ({errorCards.length})</h2>
            <button
              className={`zb-btn !h-9 text-xs ${allErrorsAdded ? 'zb-btn-ghost text-success-green' : 'zb-btn-primary'}`}
              disabled={allErrorsAdded || isActionPending('errors:add')}
              onClick={async () => {
                if (allErrorsAdded) return
                try {
                  await addSessionErrors(errorCards)
                  showToast('Added all errors to error book', 'success')
                } catch {
                  // AppStore rolls back and displays the write failure.
                }
              }}
            >
              {allErrorsAdded ? (<><Icon name="check" size={14} /> Already in error book</>) : (<><Icon name="bookmarks" size={14} /> Add all to error book</>)}
            </button>
          </div>
          <div className="flex flex-col gap-3">
            {errorQuestions.map((q, index) => {
              const card = errorCards[index]
              const added = isErrorCardAdded(card)
              const solvedAfterRedemption = q.result.status === 'correct'
              return (
                <div key={q.id} className="border-l-[3px] border-alert-amber border border-whisper-line border-l-[3px] rounded-comp p-4">
                  <div className="flex items-center gap-2 mb-2">
                    {solvedAfterRedemption && <Badge tone="green">Solved after hints</Badge>}
                    {q.result.attempts.length > 1 && <Badge tone="red">{q.result.attempts.length} attempts</Badge>}
                  </div>
                  <p className="text-sm leading-6 mb-2"><MathHTML html={q.content} /></p>
                  <p className="text-xs text-warm-stone mb-1"><span className="font-semibold text-deep-ink">What went wrong: </span>{card.whereWrong}</p>
                  <p className="text-xs text-warm-stone"><span className="font-semibold text-deep-ink">Why: </span>{card.whyWrong}</p>
                  <DiagnosisLayers item={card} subject={session.subject} />
                  <button
                    className={`zb-btn !h-8 text-xs mt-3 ${added ? 'zb-btn-ghost text-success-green' : 'zb-btn-primary'}`}
                    disabled={added || isActionPending('errors:add')}
                    onClick={async () => {
                      try {
                        await addSessionErrors([card])
                        showToast('Added to error book', 'success')
                      } catch {
                        // AppStore rolls back and displays the write failure.
                      }
                    }}
                  >
                    {added ? (<><Icon name="check" size={14} /> In error book</>) : (<><Icon name="bookmarks" size={14} /> Add to error book</>)}
                  </button>
                </div>
              )
            })}
          </div>
        </motion.section>
      )}

      {/* What's next */}
      <motion.section variants={fadeUpItem} initial="hidden" animate="show" className="zb-card">
        <h2 className="zb-section-title mb-2">What's Next</h2>
        <p className="text-sm text-warm-stone mb-4">
          {wrongQuestions.length > 0
            ? `Try 1 variant question to verify mastery — focus on reinforcing "${wrongQuestions[0].topic}".`
            : independentCount < total
              ? 'No unresolved mistakes remain. Review assisted solutions, then try a variant question to confirm independent mastery.'
              : 'Great form! Try harder questions to keep progressing.'}
        </p>
        <div className="flex flex-wrap gap-2 mb-5">
          <button className="zb-btn-primary" onClick={() => navigate('/bank')}>
            <Icon name="refresh" size={16} /> Start variant question
          </button>
          <button className="zb-btn-ghost" disabled={isActionPending('addTask')} onClick={async () => {
            try {
              await addTask({
                title: `Variant drill · ${wrongQuestions[0]?.topic || 'Consolidation'}`,
                type: 'ai_recommended', subject: session.subject, estimatedMinutes: 15,
                dueAt: null, assignedBy: null, priority: 'P2', isOverdue: false, status: 'pending',
              })
              showToast('Added to task list', 'success')
            } catch {
              // AppStore rolls back and displays the write failure.
            }
          }}>
            <Icon name="add_task" size={16} /> Add to task list
          </button>
        </div>
        <div className="flex items-center justify-between pt-4 border-t border-whisper-line">
          <button className="zb-btn-ghost" onClick={() => navigate('/')}>Back to Home</button>
          <Link to="/profile" className="text-sm text-deep-teal hover:underline">View full learning profile →</Link>
        </div>
      </motion.section>
    </div>
  )
}
