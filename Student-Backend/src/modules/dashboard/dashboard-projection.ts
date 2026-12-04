import {
  learningSummarySchema,
  moduleStatsSchema,
  type ErrorItem,
  type LearningSummary,
  type ModuleStats,
  type Note,
  type Session,
  type Task,
} from '../../contracts/student-contracts.js'

const DAY_MS = 86_400_000

interface DashboardProjectionInput {
  tasks: Task[]
  sessions: Session[]
  errors: ErrorItem[]
  notes: Note[]
  fallbackSummary: LearningSummary
  now: Date
}

interface TopicEvidence {
  topicId: string
  topicName: string
  weightedMastery: number
  confidenceWeight: number
  confidenceTotal: number
  evidenceCount: number
  latestAt: number
}

function startOfUtcWeek(now: Date): number {
  const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  const mondayOffset = (date.getUTCDay() + 6) % 7
  return date.getTime() - mondayOffset * DAY_MS
}

function sessionAccuracy(session: Session): number {
  const correct = session.questions.filter(({ result }) => result.status === 'correct').length
  return Math.round((correct / session.questions.length) * 100)
}

function normalizedTopicId(topic: string): string {
  return `topic:${topic.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'unspecified'}`
}

function collectTopicEvidence(sessions: Session[]): TopicEvidence[] {
  const topics = new Map<string, TopicEvidence>()

  for (const session of sessions) {
    const completedAt = Date.parse(session.completedAt)
    for (const question of session.questions) {
      const evidences = question.result.knowledgeEvidence?.nodeEvidences
      const candidates = evidences?.length
        ? evidences.map((evidence) => ({
            topicId: evidence.nodeId,
            topicName: question.topic,
            mastery: evidence.localMastery,
            confidence: evidence.confidence,
          }))
        : [{
            topicId: question.knowledgeNodeId ?? normalizedTopicId(question.topic),
            topicName: question.topic,
            mastery: question.result.status === 'correct' ? 1 : 0,
            confidence: 0.35,
          }]

      for (const candidate of candidates) {
        const current = topics.get(candidate.topicId) ?? {
          topicId: candidate.topicId,
          topicName: candidate.topicName,
          weightedMastery: 0,
          confidenceWeight: 0,
          confidenceTotal: 0,
          evidenceCount: 0,
          latestAt: completedAt,
        }
        current.weightedMastery += candidate.mastery * candidate.confidence
        current.confidenceWeight += candidate.confidence
        current.confidenceTotal += candidate.confidence
        current.evidenceCount += 1
        current.latestAt = Math.max(current.latestAt, completedAt)
        topics.set(candidate.topicId, current)
      }
    }
  }

  return [...topics.values()]
}

function buildHeatmap(
  sessions: Session[],
  fallback: LearningSummary['knowledgeHeatmap'],
): LearningSummary['knowledgeHeatmap'] {
  const evidence = collectTopicEvidence(sessions)
  if (evidence.length === 0) return fallback

  return evidence
    .sort((left, right) => right.evidenceCount - left.evidenceCount || right.latestAt - left.latestAt)
    .slice(0, 14)
    .map((topic) => ({
      topicId: topic.topicId,
      topicName: topic.topicName,
      mastery: Math.round((topic.weightedMastery / Math.max(topic.confidenceWeight, 0.01)) * 100),
      confidence: Math.round(Math.min(0.85, topic.confidenceTotal / Math.max(2, topic.evidenceCount)) * 100),
      evidenceCount: topic.evidenceCount,
    }))
}

function buildLearningSummary(
  input: DashboardProjectionInput,
  weekStart: number,
  weekEnd: number,
): LearningSummary {
  const knowledgeHeatmap = buildHeatmap(input.sessions, input.fallbackSummary.knowledgeHeatmap)
  const established = knowledgeHeatmap.filter((topic) => (topic.confidence ?? 0) >= 40)
  const overallMastery = established.length > 0
    ? Math.round(established.reduce((sum, topic) => sum + topic.mastery, 0) / established.length)
    : input.sessions.length > 0
      ? sessionAccuracy([...input.sessions].sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt))[0]!)
      : input.fallbackSummary.overallMastery

  const weeklyTasks = input.tasks.filter((task) => {
    const dueAt = task.dueAt === null ? Number.NaN : Date.parse(task.dueAt)
    const completedAt = task.completedAt === undefined ? Number.NaN : Date.parse(task.completedAt)
    return (dueAt >= weekStart && dueAt < weekEnd) || (completedAt >= weekStart && completedAt < weekEnd)
  })

  return learningSummarySchema.parse({
    overallMastery,
    weeklyCompleted: weeklyTasks.filter(({ status }) => status === 'completed').length,
    weeklyTotal: weeklyTasks.length,
    overdueTasks: input.tasks.filter((task) => (
      task.status === 'pending' && task.dueAt !== null && Date.parse(task.dueAt) < input.now.getTime()
    )).length,
    weakTopics: established
      .filter(({ mastery }) => mastery < 60)
      .sort((left, right) => left.mastery - right.mastery)
      .slice(0, 3)
      .map(({ topicName }) => topicName),
    knowledgeHeatmap,
  })
}

export function buildDashboardProjection(input: DashboardProjectionInput): {
  moduleStats: ModuleStats
  learningSummary: LearningSummary
} {
  const weekStart = startOfUtcWeek(input.now)
  const weekEnd = weekStart + 7 * DAY_MS
  const weeklySessions = input.sessions.filter((session) => {
    const completedAt = Date.parse(session.completedAt)
    return completedAt >= weekStart && completedAt < weekEnd
  })
  const latestSession = [...input.sessions].sort(
    (left, right) => Date.parse(right.completedAt) - Date.parse(left.completedAt),
  )[0]

  const moduleStats = moduleStatsSchema.parse({
    notesCount: input.notes.length,
    weeklyExercises: weeklySessions.reduce((sum, session) => sum + session.questions.length, 0),
    latestAccuracy: latestSession === undefined ? 0 : sessionAccuracy(latestSession),
    pendingErrorReview: input.errors.filter(({ status }) => status !== 'mastered').length,
  })

  return {
    moduleStats,
    learningSummary: buildLearningSummary(input, weekStart, weekEnd),
  }
}
