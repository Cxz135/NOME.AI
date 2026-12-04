import { z } from 'zod'

import { AppError } from '../../common/errors/app-error.js'
import {
  exerciseSetSchema,
  learningSummarySchema,
  questionTypeSchema,
  sessionSchema,
  type ExerciseSet,
  type LearningSummary,
  type Question,
  type Session,
} from '../../contracts/student-contracts.js'
import type { StudentPrisma } from '../../db/client.js'

const BANK_SOURCE_OPTIONS = ['past_exam', 'mock', 'teacher_upload', 'ai_generated'] as const

export const bankQuestionSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
  subject: z.string().min(1),
  topic: z.string().min(1),
  chapter: z.string(),
  type: questionTypeSchema,
  difficulty: z.number().int().min(1).max(5),
  source: z.enum(BANK_SOURCE_OPTIONS),
  sourceDetail: z.string(),
  correctRate: z.number().min(0).max(100),
  attemptCount: z.number().int().nonnegative(),
  studentStatus: z.enum(['not_attempted', 'correct', 'wrong']),
  setId: z.string().min(1).nullable(),
  questionCount: z.number().int().positive(),
  collectionType: z.enum(['past_paper', 'topic_drill', 'general']),
  preview: z.string(),
})

export const bankRecommendationSchema = z.strictObject({
  questionId: z.string().min(1),
  setId: z.string().min(1),
  topic: z.string().min(1),
  knowledgeNodeId: z.string().min(1),
  questionCount: z.number().int().positive(),
  reason: z.string().min(1),
})

export const similarQuestionRelationSchema = z.enum(['same_node', 'contrasted', 'sibling', 'child'])

export const similarQuestionSchema = bankQuestionSchema.extend({
  relation: similarQuestionRelationSchema,
  relatedNodeId: z.string(),
  relatedNodeName: z.string(),
})

export type BankQuestion = z.infer<typeof bankQuestionSchema>
export type BankRecommendation = z.infer<typeof bankRecommendationSchema>
export type SimilarQuestion = z.infer<typeof similarQuestionSchema>

interface StoredExerciseSetRow {
  id: string
  studentId: string
  kind: string
  payload: unknown
}

interface SetPerformance {
  attemptCount: number
  correctRate: number
  studentStatus: BankQuestion['studentStatus']
}

function studentNotFound(): never {
  throw new AppError('Student not found', 404, 'NOT_FOUND')
}

function storedDataInvalid(cause: unknown): never {
  throw new AppError('Internal server error', 500, 'INTERNAL_ERROR', null, { cause })
}

function parseBankSet(row: StoredExerciseSetRow): ExerciseSet {
  try {
    const value = exerciseSetSchema.parse(row.payload)
    if ((value.id !== undefined && value.id !== row.id) || row.kind !== 'bank') {
      throw new Error('Stored bank exercise set metadata mismatch')
    }
    return value
  } catch (cause) {
    return storedDataInvalid(cause instanceof Error ? cause : new Error(String(cause)))
  }
}

function stripHtml(value: string): string {
  return value
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

function previewOf(content: string): string {
  const plain = stripHtml(content)
  return plain.length > 160 ? `${plain.slice(0, 160)}…` : plain
}

function topicsOverlap(left: string, right: string): boolean {
  const a = left.trim().toLowerCase()
  const b = right.trim().toLowerCase()
  if (a.length === 0 || b.length === 0) return false
  return a === b || a.includes(b) || b.includes(a)
}

function familyIdOf(question: Question): string {
  return question.questionFamilyId ?? question.id
}

function collectionTypeOf(set: ExerciseSet): 'past_paper' | 'topic_drill' | 'general' {
  return set.collectionType ?? 'general'
}

export class BankService {
  constructor(
    private readonly prisma: StudentPrisma,
    private readonly studentId: string,
    private readonly agentUrl: string,
  ) {}

  private async loadBankSets(): Promise<ExerciseSet[]> {
    const rows = await this.prisma.exerciseSet.findMany({
      where: { studentId: this.studentId, kind: 'bank' },
      orderBy: { id: 'asc' },
    })
    return rows.map((row) => parseBankSet(row))
  }

  private projectQuestion(
    set: ExerciseSet,
    question: Question,
    performance: SetPerformance = { attemptCount: 0, correctRate: 0, studentStatus: 'not_attempted' },
  ): BankQuestion {
    return {
      id: question.id,
      title: set.title,
      subject: set.subject,
      topic: question.topic,
      chapter: question.chapter ?? '',
      type: question.type,
      difficulty: question.difficulty,
      source: question.source ?? 'past_exam',
      sourceDetail: question.sourceDetail ?? '',
      correctRate: performance.correctRate,
      attemptCount: performance.attemptCount,
      studentStatus: performance.studentStatus,
      setId: set.id ?? null,
      questionCount: set.questions.length,
      collectionType: collectionTypeOf(set),
      preview: previewOf(question.content),
    }
  }

  private async loadSessions(): Promise<Session[]> {
    const rows = await this.prisma.session.findMany({
      where: { studentId: this.studentId },
      orderBy: { submittedAt: 'asc' },
    })
    return rows.map((row) => {
      try {
        return sessionSchema.parse(row.payload)
      } catch (cause) {
        return storedDataInvalid(new Error(`Invalid stored session ${row.id}`, { cause }))
      }
    })
  }

  private performanceFor(set: ExerciseSet, sessions: Session[]): SetPerformance {
    const questionIds = new Set(set.questions.map(({ id }) => id))
    const matching = sessions.filter((session) => (
      session.questions.length === questionIds.size
      && session.questions.every(({ id }) => questionIds.has(id))
    ))
    if (matching.length === 0) {
      return { attemptCount: 0, correctRate: 0, studentStatus: 'not_attempted' }
    }

    const outcomes = matching.flatMap(({ questions }) => questions.map(({ result }) => result.status))
    const answered = outcomes.filter((status) => status !== 'unanswered')
    const correct = answered.filter((status) => status === 'correct').length
    const latest = matching.at(-1)!
    return {
      attemptCount: matching.length,
      correctRate: answered.length === 0 ? 0 : Math.round((correct / answered.length) * 100),
      studentStatus: latest.questions.every(({ result }) => result.status === 'correct')
        ? 'correct'
        : 'wrong',
    }
  }

  async listQuestions(): Promise<BankQuestion[]> {
    const [sets, sessions] = await Promise.all([this.loadBankSets(), this.loadSessions()])
    // The bank page lists practice sets, not 240 individual source records.
    // Recommendation/search internals below still operate at question level.
    return sets.flatMap((set) => {
      const first = set.questions.at(0)
      return first === undefined ? [] : [this.projectQuestion(set, first, this.performanceFor(set, sessions))]
    })
  }

  async listRecommendations(): Promise<BankRecommendation[]> {
    const student = await this.prisma.student.findUnique({
      where: { id: this.studentId },
      select: { learningSummary: true },
    })
    if (student === null) studentNotFound()

    let summary: LearningSummary
    try {
      summary = learningSummarySchema.parse(student.learningSummary)
    } catch (cause) {
      return storedDataInvalid(new Error('Invalid stored learning summary', { cause }))
    }

    const sets = await this.loadBankSets()
    // Recommendations are deliberately short, focused drills. Ten-question
    // past-paper groups remain available in the bank but are never surfaced as
    // a one-click weak-point intervention.
    const candidates = sets
      .filter((set) => collectionTypeOf(set) === 'topic_drill')
      .flatMap((set) => set.questions.map((question) => ({ question, set })))
    const recommendations: BankRecommendation[] = []
    const recommendedFamilies = new Set<string>()
    const recommendedSets = new Set<string>()
    const weakNodeIds = await this.fetchWeakKnowledgeNodeIds()
    const targets = [
      ...weakNodeIds.map((nodeId) => ({ kind: 'node' as const, value: nodeId })),
      ...summary.weakTopics.map((topic) => ({ kind: 'topic' as const, value: topic })),
    ]
    for (const target of targets) {
      const match = candidates.find(({ question, set }) => {
        const setId = set.id ?? question.id
        const matchesTarget = target.kind === 'node'
          ? question.knowledgeNodeId === target.value
          : topicsOverlap(question.topic, target.value) || topicsOverlap(question.chapter ?? '', target.value)
        return matchesTarget
          && !recommendedSets.has(setId)
          && !recommendedFamilies.has(familyIdOf(question))
      })
      if (match !== undefined) {
        recommendedFamilies.add(familyIdOf(match.question))
        recommendedSets.add(match.set.id ?? match.question.id)
        recommendations.push({
          questionId: match.question.id,
          setId: match.set.id ?? match.question.id,
          topic: match.question.topic,
          knowledgeNodeId: match.question.knowledgeNodeId ?? match.question.id,
          questionCount: match.set.questions.length,
          reason: target.kind === 'node'
            ? `Short verification drill for knowledge node: ${target.value}`
            : `Short foundation drill for your weak topic: ${target.value}`,
        })
      }
    }
    return recommendations
  }

  private async fetchWeakKnowledgeNodeIds(): Promise<string[]> {
    try {
      const response = await fetch(
        `${this.agentUrl}/api/agent/profile/${encodeURIComponent(this.studentId)}`,
        { signal: AbortSignal.timeout(800) },
      )
      if (!response.ok) return []
      const payload = await response.json() as {
        data?: { knowledge_states?: Array<{
          node_id?: unknown
          proficiency_estimate?: unknown
          confidence?: unknown
        }> }
      }
      return (payload.data?.knowledge_states ?? [])
        .filter((state) => (
          typeof state.node_id === 'string'
          && typeof state.proficiency_estimate === 'number'
          && state.proficiency_estimate < 0.65
          && typeof state.confidence === 'number'
          && state.confidence >= 0.2
        ))
        .sort((a, b) => Number(a.proficiency_estimate) - Number(b.proficiency_estimate))
        .map((state) => state.node_id as string)
    } catch {
      return []
    }
  }

  async listSimilarQuestions(questionId: string): Promise<SimilarQuestion[]> {
    const [sets, sessions] = await Promise.all([this.loadBankSets(), this.loadSessions()])

    // 1. Locate the source question across every bank set and its node id.
    let sourceNodeId: string | undefined
    let sourceFamilyId: string | undefined
    for (const set of sets) {
      const question = set.questions.find((candidate) => candidate.id === questionId)
      if (question !== undefined) {
        sourceNodeId = question.knowledgeNodeId
        sourceFamilyId = familyIdOf(question)
        break
      }
    }
    if (sourceNodeId === undefined || sourceNodeId === '') {
      throw new AppError('Question has no knowledge node', 404, 'NOT_FOUND')
    }

    // 2. Ask the Python agent for related node ids, grouped by relationship.
    const related = await this.fetchRelatedNodes(sourceNodeId)

    // 3. Reverse-lookup: questions whose node matches a related node.
    const relationByNodeId = new Map<string, { relation: SimilarQuestion['relation']; name: string }>()
    relationByNodeId.set(sourceNodeId, { relation: 'same_node', name: sourceNodeId })
    const groupNode = (nodes: Array<{ id: string; name: string }>, relation: SimilarQuestion['relation']) => {
      for (const node of nodes) {
        if (node.id !== sourceNodeId) {
          relationByNodeId.set(node.id, { relation, name: node.name })
        }
      }
    }
    groupNode(related.contrasted, 'contrasted')
    groupNode(related.siblings, 'sibling')
    groupNode(related.children, 'child')

    const results: SimilarQuestion[] = []
    const seenFamilies = new Set<string>(sourceFamilyId === undefined ? [] : [sourceFamilyId])
    for (const set of sets) {
      if (collectionTypeOf(set) !== 'topic_drill') continue
      for (const question of set.questions) {
        if (question.id === questionId) continue
        const familyId = familyIdOf(question)
        if (seenFamilies.has(familyId)) continue
        const nodeId = question.knowledgeNodeId
        if (nodeId === undefined) continue
        const related = relationByNodeId.get(nodeId)
        if (related === undefined) continue
        seenFamilies.add(familyId)
        results.push({
          ...this.projectQuestion(set, question, this.performanceFor(set, sessions)),
          relation: related.relation,
          relatedNodeId: nodeId,
          relatedNodeName: related.name,
        })
      }
    }

    // Prefer independent questions on the same measured node, then conceptual
    // contrasts, same-chapter siblings and downstream applications.
    const order: Record<SimilarQuestion['relation'], number> = {
      same_node: 0,
      contrasted: 1,
      sibling: 2,
      child: 3,
    }
    return results.sort((a, b) => (
      order[a.relation] - order[b.relation]
      || a.difficulty - b.difficulty
      || a.questionCount - b.questionCount
    ))
  }

  private async fetchRelatedNodes(nodeId: string): Promise<{
    contrasted: Array<{ id: string; name: string }>
    siblings: Array<{ id: string; name: string }>
    children: Array<{ id: string; name: string }>
  }> {
    const url = `${this.agentUrl}/api/agent/similar-nodes?node_id=${encodeURIComponent(nodeId)}`
    let payload: unknown
    try {
      const response = await fetch(url)
      if (!response.ok) {
        throw new Error(`agent responded ${response.status}`)
      }
      payload = await response.json()
    } catch (cause) {
      // The agent is an optional enrichment — degrade to empty rather than 500.
      return { contrasted: [], siblings: [], children: [] }
    }

    const data = (payload as { data?: unknown })?.data
    const asList = (value: unknown): Array<{ id: string; name: string }> => {
      if (!Array.isArray(value)) return []
      return value
        .map((entry) => (entry as { id?: string; name?: string }) ?? {})
        .filter((entry) => typeof entry.id === 'string' && entry.id !== '')
        .map((entry) => ({ id: entry.id as string, name: entry.name ?? entry.id as string }))
    }
    return {
      contrasted: asList((data as { contrasted?: unknown })?.contrasted),
      siblings: asList((data as { siblings?: unknown })?.siblings),
      children: asList((data as { children?: unknown })?.children),
    }
  }
}
