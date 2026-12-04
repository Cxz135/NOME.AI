import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildQuestionFamilyId } from './question-family.js'

interface KnowledgeMapping {
  primary: string
  supporting?: string[]
  rationale: string
}

interface QuestionRecord {
  id: string
  type: string
  content: string
  options?: string[]
  correctIndex?: number
  imageDescription?: string
  knowledgeNodeId?: string | null
  knowledgeComponents?: Array<Record<string, unknown>>
  questionFamilyId?: string
  review?: {
    status?: string
    answerChecked?: boolean
    nodeMappingChecked?: boolean
    issues?: string[]
  }
}

interface BankFile {
  exerciseSets: Array<{ questions: QuestionRecord[] }>
}

const ELECTRIC_FIELD_MAPPINGS = new Map<string, KnowledgeMapping>([
  [
    'Which row describes when forces act on a charged particle in a uniform electric field?',
    {
      primary: 'electric-force-on-charge',
      rationale: 'The item tests when an electric field exerts force on a charged particle.',
    },
  ],
  [
    'An electron moves between oppositely charged parallel plates. Which graph shows how the force F on it varies with distance x from the negative plate?',
    {
      primary: 'uniform-electric-field',
      supporting: ['electric-force-on-charge'],
      rationale: 'The item uses the constant field and therefore constant electric force between parallel plates.',
    },
  ],
  [
    'A horizontal electron beam enters a uniform electric field directed away from the observer, perpendicular to the page. In which direction is the beam deflected?',
    {
      primary: 'determine-electric-force-direction',
      supporting: ['electric-force-on-charge'],
      rationale: 'The item requires reversing the field direction for a negatively charged electron.',
    },
  ],
  [
    'A potential difference is applied between two metal plates that are not parallel. Which diagram shows the electric field between them?',
    {
      primary: 'electric-field-lines',
      rationale: 'The item tests the direction and spacing conventions of electric field lines.',
    },
  ],
  [
    'A charged particle enters horizontally between oppositely charged parallel plates in a vacuum. Which row describes its horizontal and vertical motion?',
    {
      primary: 'charged-particle-motion-in-electric-field',
      supporting: ['analyse-charged-particle-motion-in-electric-field'],
      rationale: 'The item separates constant horizontal velocity from uniformly accelerated transverse motion.',
    },
  ],
  [
    'Parallel plates 25 mm apart have a potential difference of 12 kV. What is the force on an electron in the uniform field between them?',
    {
      primary: 'e-f-q',
      supporting: ['e-v-d'],
      rationale: 'The calculation combines E = V/d with F = qE.',
    },
  ],
  [
    'At point X above an electric dipole, the electric field is directed to the right. In which direction is the force on an electron?',
    {
      primary: 'determine-electric-force-direction',
      supporting: ['electric-force-on-charge'],
      rationale: 'The item uses the opposite force direction for a negative charge.',
    },
  ],
  [
    'Lightning occurs when the atmospheric electric field reaches 25 kN C⁻¹. What potential difference is required across a 2 km gap?',
    {
      primary: 'e-v-d',
      supporting: ['uniform-electric-field'],
      rationale: 'The item applies V = Ed for an approximately uniform atmospheric field.',
    },
  ],
])

function mappingComponents(mapping: KnowledgeMapping): Array<Record<string, unknown>> {
  return [
    {
      nodeId: mapping.primary,
      role: 'primary',
      mappingConfidence: 0.98,
      rationale: mapping.rationale,
    },
    ...(mapping.supporting ?? []).map((nodeId) => ({
      nodeId,
      role: 'supporting',
      mappingConfidence: 0.92,
      rationale: `Required supporting knowledge for ${mapping.primary}.`,
    })),
  ]
}

export function enrichQuestion(question: QuestionRecord): { mapped: boolean; familyId: string } {
  const familyId = buildQuestionFamilyId(question)
  question.questionFamilyId = familyId

  const mapping = ELECTRIC_FIELD_MAPPINGS.get(question.content)
  if (mapping === undefined) return { mapped: false, familyId }

  question.knowledgeNodeId = mapping.primary
  question.knowledgeComponents = mappingComponents(mapping)
  question.review = {
    ...question.review,
    status: 'candidate',
    nodeMappingChecked: false,
    issues: (question.review?.issues ?? []).filter(
      (issue) => !issue.toLowerCase().includes('electric-field'),
    ),
  }
  return { mapped: true, familyId }
}

export function enrichBankFiles(directory: string): {
  files: number
  questions: number
  families: number
  electricFieldMappings: number
} {
  const paths = readdirSync(directory)
    .filter((name) => /^question-bank-9702-\d{2}-\d{4}-mj\.v2\.json$/u.test(name))
    .sort()
    .map((name) => resolve(directory, name))

  const familyIds = new Set<string>()
  let questions = 0
  let electricFieldMappings = 0
  for (const path of paths) {
    const bank = JSON.parse(readFileSync(path, 'utf8')) as BankFile
    for (const question of bank.exerciseSets.flatMap((set) => set.questions)) {
      const result = enrichQuestion(question)
      questions += 1
      familyIds.add(result.familyId)
      if (result.mapped) electricFieldMappings += 1
    }
    writeFileSync(path, `${JSON.stringify(bank, null, 2)}\n`)
  }

  return {
    files: paths.length,
    questions,
    families: familyIds.size,
    electricFieldMappings,
  }
}

const scriptPath = process.argv[1] === undefined ? undefined : resolve(process.argv[1])
if (scriptPath === fileURLToPath(import.meta.url)) {
  const directory = resolve(dirname(fileURLToPath(import.meta.url)))
  console.log(JSON.stringify(enrichBankFiles(directory), null, 2))
}
