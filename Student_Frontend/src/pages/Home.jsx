import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { motion, AnimatePresence } from 'framer-motion'
import { useApp } from '../store/AppStore'
import { Icon, Badge, staggerContainer, fadeUpItem } from '../components/ui'
import { TaskList } from '../features/tasks/TaskList'

// ---------- Greeting ----------
function Greeting() {
  const { student, tasks, greeting } = useApp()
  const hour = new Date().getHours()
  const period = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening'
  const pending = tasks.filter((t) => t.status === 'pending').length
  const dateStr = new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', weekday: 'long' })
  return (
    <section className="mb-6">
      <h1 className="text-2xl lg:text-[32px] font-bold tracking-tight leading-tight">
        {period}, {student?.name || 'Student'}
      </h1>
      <p className="text-warm-stone mt-1.5 text-sm lg:text-base">
        It's {dateStr} — you have <span className="font-mono font-medium text-deep-ink">{pending}</span> pending task{pending === 1 ? '' : 's'}
      </p>
      {greeting && <p className="text-warm-stone italic mt-1 text-sm">"{greeting.message}"</p>}
    </section>
  )
}

// ---------- Module cards 2x2 ----------
const moduleCards = [
  { icon: 'edit_note', title: 'Notes', desc: 'AI auto-organised', key: 'notesCount', suffix: 'notes', to: '/notes' },
  { icon: 'practice', title: 'Practice', desc: 'Questions this week', key: 'weeklyExercises', suffix: 'done', to: '/bank' },
  { icon: 'analytics', title: 'Summary', desc: 'Latest accuracy', key: 'latestAccuracy', suffix: '%', to: '/profile' },
  { icon: 'bookmarks', title: 'Error Book', desc: 'Awaiting review', key: 'pendingErrorReview', suffix: 'items', to: '/errors' },
]

function ModuleCards() {
  const navigate = useNavigate()
  const { moduleStats } = useApp()
  return (
    <motion.section variants={staggerContainer} initial="hidden" animate="show" className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
      {moduleCards.map((m) => (
        <motion.div key={m.title} variants={fadeUpItem} className="zb-card zb-card-hover !p-5" onClick={() => navigate(m.to)}>
          <Icon name={m.icon} size={24} className="text-deep-teal" />
          <p className="font-semibold mt-2.5">{m.title}</p>
          <p className="text-xs text-warm-stone mt-0.5">{m.desc}</p>
          <p className="font-mono text-xl mt-2 text-deep-ink">
            {moduleStats?.[m.key] ?? 0}<span className="text-sm text-warm-stone ml-1">{m.suffix}</span>
          </p>
        </motion.div>
      ))}
    </motion.section>
  )
}

// ---------- My Learning + heatmap ----------
function heatColor(mastery, confidence = 100) {
  if (confidence < 40) return '#A8A29E'
  if (mastery >= 80) return '#0D9488'
  if (mastery >= 60) return '#5EEAD4'
  if (mastery >= 40) return '#D97706'
  return '#DC2626'
}

function LearningStatus() {
  const navigate = useNavigate()
  const [hover, setHover] = useState(null)
  const { learningSummary: s } = useApp()

  if (!s) return null

  return (
    <motion.section variants={fadeUpItem} initial="hidden" animate="show" className="zb-card">
      <div className="flex items-center justify-between mb-4">
        <h2 className="zb-section-title">My Learning</h2>
        <Link to="/profile" className="text-sm text-deep-teal hover:underline">Full profile →</Link>
      </div>
      <div className="grid grid-cols-3 gap-4 mb-5">
        <div>
          <p className="text-xs text-warm-stone mb-1">Recent learning evidence</p>
          <p className="font-mono text-2xl text-deep-teal">{s.overallMastery}%</p>
        </div>
        <div>
          <p className="text-xs text-warm-stone mb-1">Tasks done this week</p>
          <p className="font-mono text-2xl">{s.weeklyCompleted}<span className="text-sm text-warm-stone">/{s.weeklyTotal}</span></p>
        </div>
        <div>
          <p className="text-xs text-warm-stone mb-1">Focus areas</p>
          <p className="text-sm font-medium leading-6">{s.weakTopics.length > 0 ? s.weakTopics.join(', ') : 'No confirmed weak area yet'}</p>
        </div>
      </div>

      {/* Compact recent-evidence heatmap; the full long-term state belongs in Profile. */}
      <p className="text-xs text-warm-stone mb-2">Topic evidence snapshot</p>
      <div className="relative">
        <div className="grid grid-cols-7 gap-1.5">
          {s.knowledgeHeatmap.map((cell) => (
            <div
              key={cell.topicId}
              className="aspect-square rounded-[4px] transition-transform hover:scale-110 cursor-pointer"
              style={{ backgroundColor: heatColor(cell.mastery, cell.confidence), opacity: cell.confidence != null && cell.confidence < 40 ? 0.45 : 0.25 + (cell.mastery / 100) * 0.75 }}
              onMouseEnter={() => setHover(cell)}
              onMouseLeave={() => setHover(null)}
            />
          ))}
        </div>
        <AnimatePresence>
          {hover && (
            <motion.div initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="absolute -top-9 left-1/2 -translate-x-1/2 bg-deep-ink text-white text-xs rounded-comp px-3 py-1.5 whitespace-nowrap z-10">
              {hover.topicName} · Evidence estimate <span className="font-mono">{hover.mastery}%</span>
              {hover.confidence != null && <> · confidence <span className="font-mono">{hover.confidence}%</span></>}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
      <div className="flex items-center gap-4 mt-3 text-xs text-warm-stone">
        <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: '#0D9488' }} />Mastered</span>
        <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: '#5EEAD4' }} />Good</span>
        <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: '#D97706' }} />Weak</span>
        <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: '#DC2626' }} />Critical</span>
        <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: '#A8A29E' }} />More evidence needed</span>
      </div>
    </motion.section>
  )
}

function StudyCheckIn() {
  const { learnerState, reportLearnerState } = useApp()
  const [studyLoad, setStudyLoad] = useState('normal')
  const [availableMinutes, setAvailableMinutes] = useState(60)
  const [confidence, setConfidence] = useState('medium')
  const [wantsHelp, setWantsHelp] = useState(false)
  const [pending, setPending] = useState(false)
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    if (!learnerState) return
    setStudyLoad(learnerState.studyLoad)
    setAvailableMinutes(learnerState.availableMinutes)
    setConfidence(learnerState.confidence)
    setWantsHelp(learnerState.wantsHelp)
  }, [learnerState])

  const submit = async (event) => {
    event.preventDefault()
    setPending(true)
    try {
      await reportLearnerState({ studyLoad, availableMinutes, confidence, wantsHelp })
      setSaved(true)
    } finally {
      setPending(false)
    }
  }

  return (
    <section className="zb-card mb-4">
      <div className="flex items-start justify-between gap-4 mb-4">
        <div>
          <h2 className="zb-section-title">Today&apos;s study check-in</h2>
          <p className="text-xs text-warm-stone mt-1">Share only today&apos;s learning conditions. This check-in expires after 7 days.</p>
        </div>
        <Icon name="analytics" size={20} className="text-deep-teal shrink-0" />
      </div>
      <form onSubmit={submit} className="grid sm:grid-cols-2 gap-3">
        <label className="text-sm font-medium">Study load
          <select className="zb-input mt-1 w-full" value={studyLoad} onChange={(event) => setStudyLoad(event.target.value)}>
            <option value="light">Light</option>
            <option value="normal">Normal</option>
            <option value="heavy">Heavy</option>
          </select>
        </label>
        <label className="text-sm font-medium">Time available today
          <select className="zb-input mt-1 w-full" value={availableMinutes} onChange={(event) => setAvailableMinutes(Number(event.target.value))}>
            <option value={15}>15 minutes</option>
            <option value={30}>30 minutes</option>
            <option value={60}>1 hour</option>
            <option value={120}>2 hours</option>
          </select>
        </label>
        <label className="text-sm font-medium">Confidence for today
          <select className="zb-input mt-1 w-full" value={confidence} onChange={(event) => setConfidence(event.target.value)}>
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm pt-6 cursor-pointer">
          <input type="checkbox" checked={wantsHelp} onChange={(event) => setWantsHelp(event.target.checked)} />
          I&apos;d like help adjusting today&apos;s plan
        </label>
        <div className="sm:col-span-2 flex items-center gap-3">
          <button className="zb-btn-primary" type="submit" disabled={pending}>{pending ? 'Saving…' : 'Save check-in'}</button>
          {(saved || learnerState) && <span className="text-sm text-deep-teal">This plan is active for up to 7 days.</span>}
        </div>
      </form>
    </section>
  )
}

// ---------- Home ----------
export default function Home() {
  const { tasks, learningSummary, learnerState, loadDashboard } = useApp()
  const now = new Date()
  useEffect(() => {
    loadDashboard().catch(() => undefined)
  }, [loadDashboard])
  return (
    <div className="max-w-content mx-auto px-4 lg:px-0 py-8">
      <Greeting />
      <StudyCheckIn />
      <TaskList tasks={tasks} now={now} availableMinutes={learnerState?.availableMinutes ?? 60} weakTopics={learningSummary?.weakTopics ?? []} showNextUp celebrateWhenNoPending />
      <ModuleCards />
      <LearningStatus />
    </div>
  )
}
