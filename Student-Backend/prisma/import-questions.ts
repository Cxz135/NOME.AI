import 'dotenv/config'

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { parseEnv } from '../src/config/env.js'
import {
  exerciseSetSchema,
  type ExerciseSet,
  type Question,
} from '../src/contracts/student-contracts.js'
import { createPrisma, type StudentPrisma } from '../src/db/client.js'
import { toInputJson } from '../src/db/json.js'
import { digest } from '../src/modules/learning-evidence/service.js'
import { appendExamArchive, BANK_VERSION, MANIFEST_VERSION, prepareExamBank, prepareExamManifest } from './exam-archive.js'
import { buildQuestionFamilyId } from './question-family.js'
import { toQuestionGroupSets } from './question-bank-groups.js'

// ---------------------------------------------------------------------------
// Question-bank importer.
//
// Exam inputs go to the shared candidate archive. Explicitly authored drills
// use the existing student exercise schema. Both imports are insert-only.
//
// Usage:
//   npm run db:import-questions -- --file prisma/question-bank.json
//   npm run db:import-questions -- --list-nodes
// ---------------------------------------------------------------------------

const DEFAULT_BANK_FILE = 'prisma/cambridge-as-physics-paper1.v1.json'
// Knowledge graph lives in the sibling Python service. Unknown node ids are an
// import error: silently accepting them would create unmeasurable questions.
const DEFAULT_GRAPH_FILE = '../backend/data/as_physics_graph.json'

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

const ERROR_TYPE_OPTIONS = [
  'knowledge',
  'method',
  'calculation',
  'reading',
  'execution',
  'expression',
  'habit',
] as const

type QuestionType = Question['type']
type ErrorType = Question['errorType']

const QUESTION_TYPE_OPTIONS: QuestionType[] = [
  'choice',
  'calculation',
  'proof',
  'fill_blank',
  'reading',
  'writing',
]

// Static defaults for older authored exercises. Exam candidates retain their source payload.
function defaultHints(): Question['hints'] {
  return [
    { level: 1, title: 'Clarify', content: 'Identify the physical quantities given and what the question asks you to find.' },
    { level: 2, title: 'Knowledge', content: 'Recall the relevant concept or definition for this topic.' },
    { level: 3, title: 'Formula', content: 'Choose the relationship or equation that links the given quantities to the unknown.' },
    { level: 4, title: 'Method', content: 'Substitute the known values with consistent units and solve step by step.' },
    { level: 5, title: 'Solution', content: 'Compute the final value and check its units and significant figures.' },
  ]
}

// ---------------------------------------------------------------------------
// Input parsing (loose: fields are optional; defaults are filled before
// exerciseSetSchema validation).
// ---------------------------------------------------------------------------

interface RawHint {
  level?: unknown
  title?: unknown
  content?: unknown
}

interface RawQuestion {
  id?: unknown
  type?: unknown
  topic?: unknown
  difficulty?: unknown
  content?: unknown
  options?: unknown
  correctIndex?: unknown
  acceptKeywords?: unknown
  correctDisplay?: unknown
  markScheme?: unknown
  errorType?: unknown
  hints?: unknown
  knowledgeNodeId?: unknown
  questionFamilyId?: unknown
  chapter?: unknown
  source?: unknown
  sourceDetail?: unknown
  understandingExplanation?: unknown
  scoringExplanation?: unknown
  markSchemePoints?: unknown
  passageEvidence?: unknown
  errorPattern?: unknown
  image?: unknown
  imageDescription?: unknown
}

interface RawSet {
  id?: unknown
  title?: unknown
  topic?: unknown
  collectionType?: unknown
  questions?: unknown
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const result = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
  return result.length > 0 ? result : undefined
}

function parseQuestionType(value: unknown): QuestionType | undefined {
  const s = asString(value)
  if (s === undefined) return undefined
  return (QUESTION_TYPE_OPTIONS as string[]).includes(s) ? (s as QuestionType) : undefined
}

function parseErrorType(value: unknown): ErrorType | undefined {
  const s = asString(value)
  if (s === undefined) return undefined
  return (ERROR_TYPE_OPTIONS as readonly string[]).includes(s) ? (s as ErrorType) : undefined
}

function parseHints(value: unknown): Question['hints'] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const hints: RawHint[] = value
  const result = hints
    .map((hint, index) => {
      const level = asNumber(hint.level) ?? index + 1
      const title = asString(hint.title)
      const content = asString(hint.content)
      if (title === undefined || content === undefined) return null
      if (level < 1 || level > 5) return null
      return { level, title, content }
    })
    .filter((hint): hint is Question['hints'][number] => hint !== null)
  return result.length > 0 ? result : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// ---------------------------------------------------------------------------
// Normalisation: raw -> validated ExerciseSet
// ---------------------------------------------------------------------------

function parseSource(value: unknown): Question['source'] {
  const s = asString(value)
  if (s === undefined) return undefined
  return ['past_exam', 'mock', 'teacher_upload', 'ai_generated'].includes(s)
    ? (s as Question['source'])
    : undefined
}

function parseMarkScheme(value: unknown): Question['markScheme'] {
  const s = asString(value)
  if (s !== undefined) return s
  if (Array.isArray(value) && value.length > 0 && value.every(isRecord)) {
    return value as Question['markScheme']
  }
  return undefined
}

function normalizeQuestion(raw: RawQuestion, setTopic: string | undefined, index: number): Question {
  const type = parseQuestionType(raw.type)
  if (type === undefined) throw new Error(`Question at index ${index} has an invalid/missing "type"`)
  const id = asString(raw.id)
  if (id === undefined) throw new Error(`Question at index ${index} has an invalid/missing "id"`)
  const topic = asString(raw.topic) ?? setTopic
  if (topic === undefined) throw new Error(`Question "${id}" has no topic and its set has no topic`)
  const difficulty = asNumber(raw.difficulty)
  if (difficulty === undefined) throw new Error(`Question "${id}" has an invalid/missing "difficulty"`)
  const content = asString(raw.content)
  if (content === undefined) throw new Error(`Question "${id}" has an invalid/missing "content"`)

  const options = asStringArray(raw.options)
  const correctIndex = asNumber(raw.correctIndex)
  const markScheme = parseMarkScheme(raw.markScheme)
  const correctDisplay = asString(raw.correctDisplay)
  const imageDescription = asString(raw.imageDescription)
  const questionFamilyId = asString(raw.questionFamilyId) ?? buildQuestionFamilyId({
    type,
    content,
    options,
    correctIndex,
    imageDescription,
  })

  // Free-response questions need a gradeable standard: markScheme, or a concise
  // correct answer. Choice questions derive it from options[correctIndex].
  if (type !== 'choice' && markScheme === undefined && correctDisplay === undefined) {
    throw new Error(`Free-response question "${id}" requires "markScheme" (or "correctDisplay")`)
  }

  return {
    id,
    order: index + 1,
    type,
    topic,
    difficulty,
    content,
    ...(options === undefined ? {} : { options }),
    ...(correctIndex === undefined ? {} : { correctIndex }),
    ...(asStringArray(raw.acceptKeywords) === undefined ? {} : { acceptKeywords: asStringArray(raw.acceptKeywords) }),
    ...(correctDisplay === undefined ? {} : { correctDisplay }),
    ...(markScheme === undefined ? {} : { markScheme }),
    ...(parseErrorType(raw.errorType) === undefined ? {} : { errorType: parseErrorType(raw.errorType) }),
    hints: parseHints(raw.hints) ?? defaultHints(),
    ...(asString(raw.knowledgeNodeId) === undefined ? {} : { knowledgeNodeId: asString(raw.knowledgeNodeId) }),
    questionFamilyId,
    ...(asString(raw.chapter) === undefined ? {} : { chapter: asString(raw.chapter) }),
    ...(parseSource(raw.source) === undefined ? {} : { source: parseSource(raw.source) }),
    ...(asString(raw.sourceDetail) === undefined ? {} : { sourceDetail: asString(raw.sourceDetail) }),
    ...(asString(raw.understandingExplanation) === undefined ? {} : { understandingExplanation: asString(raw.understandingExplanation) }),
    ...(asString(raw.scoringExplanation) === undefined ? {} : { scoringExplanation: asString(raw.scoringExplanation) }),
    ...(isRecord(raw.markSchemePoints) || Array.isArray(raw.markSchemePoints) ? { markSchemePoints: raw.markSchemePoints as ExerciseSet['questions'][number]['markSchemePoints'] } : {}),
    ...(asString(raw.passageEvidence) === undefined ? {} : { passageEvidence: asString(raw.passageEvidence) }),
    ...(asString(raw.errorPattern) === undefined ? {} : { errorPattern: asString(raw.errorPattern) }),
    ...(asString(raw.image) === undefined ? {} : { image: asString(raw.image) }),
    ...(imageDescription === undefined ? {} : { imageDescription }),
  }
}

export function normalizeSet(raw: RawSet, subject: string): ExerciseSet {
  const id = asString(raw.id)
  if (id === undefined) throw new Error('An exercise set has an invalid/missing "id"')
  const title = asString(raw.title)
  if (title === undefined) throw new Error(`Exercise set "${id}" has an invalid/missing "title"`)
  if (!Array.isArray(raw.questions) || raw.questions.length === 0) {
    throw new Error(`Exercise set "${id}" has no questions`)
  }
  const setTopic = asString(raw.topic)
  const collectionType = asString(raw.collectionType) ?? 'past_paper'
  if (!['past_paper', 'topic_drill', 'general'].includes(collectionType)) {
    throw new Error(`Exercise set "${id}" has an invalid collectionType`)
  }
  const questions = raw.questions.map((question, index) => {
    if (!isRecord(question)) throw new Error(`Exercise set "${id}" question ${index} is not an object`)
    return normalizeQuestion(question as RawQuestion, setTopic, index)
  })
  return exerciseSetSchema.parse({
    id,
    taskId: null,
    title,
    subject: subject || 'AS Physics',
    collectionType,
    questions,
  })
}

// ---------------------------------------------------------------------------
// Graph node ids (for warnings + --list-nodes)
// ---------------------------------------------------------------------------

interface GraphEntity {
  id: string
  name: string
  type: string
}

function loadGraphEntities(graphPath: string): GraphEntity[] {
  try {
    const raw = JSON.parse(readFileSync(graphPath, 'utf-8'))
    if (!isRecord(raw) || !Array.isArray(raw.entities)) return []
    return raw.entities.filter(
      (entity): entity is GraphEntity =>
        isRecord(entity) && typeof entity.id === 'string' && typeof entity.type === 'string',
    )
  } catch {
    return []
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function resolveFromCwd(path: string): string {
  return resolve(process.cwd(), path)
}

function listNodes(graphPath: string): void {
  const entities = loadGraphEntities(resolveFromCwd(graphPath))
  if (entities.length === 0) {
    console.error(`No graph nodes found at ${graphPath}`)
    process.exitCode = 1
    return
  }
  const byType = new Map<string, string[]>()
  for (const entity of entities) {
    const list = byType.get(entity.type) ?? []
    list.push(`${entity.id}  —  ${entity.name}`)
    byType.set(entity.type, list)
  }
  for (const [type, entries] of [...byType.entries()].sort()) {
    console.log(`[${type}] (${entries.length})`)
    for (const entry of entries) console.log(`  ${entry}`)
  }
}

export async function importQuestionFile(prisma: StudentPrisma, file: string, studentId: string, graph = DEFAULT_GRAPH_FILE) {
  const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (!isRecord(raw)) throw new Error('Expected a question bank or archive manifest')
  if (raw.schemaVersion === MANIFEST_VERSION) return appendExamArchive(prisma, prepareExamManifest(raw, file))
  if (raw.schemaVersion === BANK_VERSION) return appendExamArchive(prisma, prepareExamBank(raw, file))
  if (raw.schemaVersion !== undefined) throw new Error('Unsupported question bank schema version')
  if (!Array.isArray(raw.exerciseSets) || !raw.exerciseSets.length) throw new Error('Empty question bank')

  const subject = asString(raw.subject) ?? 'AS Physics'
  const knownNodes = new Set(loadGraphEntities(resolve(graph)).map(node => node.id))
  const sets = raw.exerciseSets.map((set: unknown) => {
    if (!isRecord(set)) throw new Error('Invalid exercise set')
    if (!['topic_drill', 'general'].includes(String(set.collectionType)) ||
        (Array.isArray(set.questions) && set.questions.some(q => isRecord(q) &&
          (q.source === 'past_exam' || q.provenance !== undefined || q.review !== undefined || q.answerSource !== undefined)))) {
      throw new Error('Exam material requires a versioned candidate bank. Authored exercises must declare topic_drill or general.')
    }
    const normalized = normalizeSet(set, subject)
    for (const q of normalized.questions) {
      if (q.knowledgeNodeId && !knownNodes.has(q.knowledgeNodeId)) throw new Error('Unknown knowledge node: ' + q.knowledgeNodeId)
    }
    return normalized
  }).sort((a, b) => a.id!.localeCompare(b.id!))
  return prisma.$transaction(async tx => {
    let groupsInserted = 0
    let groupsUnchanged = 0
    for (const set of sets) {
      const groups = set.collectionType === 'topic_drill' ? [set] : toQuestionGroupSets(set)
      const expected = new Map(groups.map(g => [g.id!, digest(g)]))
      const existing = await tx.exerciseSet.findMany({ where: {
        studentId, kind: 'bank', OR: [
          { id: { in: [set.id!, ...set.questions.map(q => q.id)] } }, { id: { startsWith: set.id! + '-q' } },
        ],
      }, select: { id: true } })
      const legacy = existing.find(row => !expected.has(row.id))
      if (legacy) throw new Error('Existing legacy grouping requires reconciliation: ' + legacy.id)
      const result = await tx.exerciseSet.createMany({
        data: groups.map(g => ({ studentId, id: g.id!, kind: 'bank', payload: toInputJson(g) })),
        skipDuplicates: true,
      })
      const stored = await tx.exerciseSet.findMany({ where: { studentId, id: { in: [...expected.keys()] } } })
      if (stored.length !== expected.size) throw new Error('Incomplete student exercise import: ' + set.id)
      for (const row of stored) {
        if (row.kind !== 'bank' || row.taskId !== null || expected.get(row.id) !== digest(row.payload)) {
          throw new Error('Conflicting student exercise: ' + row.id)
        }
      }
      groupsInserted += result.count
      groupsUnchanged += groups.length - result.count
    }
    return { groupsInserted, groupsUnchanged }
  }, { isolationLevel: 'ReadCommitted' })
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    file: { type: 'string' }, graph: { type: 'string', default: DEFAULT_GRAPH_FILE }, 'list-nodes': { type: 'boolean' },
  } })
  if (values['list-nodes']) {
    listNodes(values.graph)
    return
  }
  const file = values.file ?? (existsSync('prisma/question-bank.json') ? 'prisma/question-bank.json' : DEFAULT_BANK_FILE)
  const env = parseEnv(process.env)
  const prisma = createPrisma(env.DATABASE_URL)
  try {
    console.log(JSON.stringify(await importQuestionFile(prisma, resolve(file), env.STUDENT_ID, values.graph)))
  } finally {
    await prisma.$disconnect()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((error) => {
  console.error('Question import failed:', error instanceof Error ? error.message : error)
  process.exitCode = 1
})
