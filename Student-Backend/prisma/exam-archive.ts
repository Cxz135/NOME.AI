import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

import type { StudentPrisma } from '../src/db/client.js'
import { toInputJson } from '../src/db/json.js'
import type { Prisma } from '../src/generated/prisma/client.js'
import { digest } from '../src/modules/learning-evidence/service.js'
import { buildQuestionFamilyId } from './question-family.js'

export const MANIFEST_VERSION = 'exam-archive-manifest.v1'
export const BANK_VERSION = 'question-bank.v2'
const figuresDir = fileURLToPath(new URL('../../Student_Frontend/public/question-assets', import.meta.url))
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
const hexDigest = z.string().regex(/^[0-9a-f]{64}$/)
const positiveInt = z.number().int().positive()
const text = z.string().regex(/\S/)
const sessions = { 'February/March': 'fm', 'May/June': 'mj', 'October/November': 'on' } as const

const paperIdentity = z.object({
  provider: z.literal('Cambridge International'), syllabusCode: z.literal('9702'),
  year: positiveInt, session: z.enum(['February/March', 'May/June', 'October/November']),
  paperCode: z.string().regex(/^9702\/1\d$/),
})
const occurrence = { questionNumber: z.string().regex(/^[1-9]\d?$/) }
const candidate = z.looseObject({
  id: text, type: z.literal('choice'), source: z.literal('past_exam'), content: text,
  options: z.array(text).length(4), correctIndex: z.number().int().min(0).max(3),
  questionFamilyId: text.optional(), image: text.optional(), imageDescription: text.optional(),
  provenance: z.looseObject({
    ...paperIdentity.shape, ...occurrence, sourcePage: positiveInt, licenseStatus: text,
  }),
  answerSource: z.looseObject({
    ...paperIdentity.pick({ paperCode: true, year: true, session: true }).shape,
    ...occurrence, type: z.literal('official_mark_scheme'),
  }),
  review: z.looseObject({ status: text, answerChecked: z.boolean(), nodeMappingChecked: z.boolean() }),
})
const bankSchema = z.looseObject({
  schemaVersion: z.literal(BANK_VERSION), subject: text,
  exerciseSets: z.array(z.looseObject({ id: text, title: text, questions: z.array(candidate).length(40) })).min(1),
})
const manifestSchema = z.strictObject({
  schemaVersion: z.literal(MANIFEST_VERSION),
  banks: z.array(z.strictObject({ file: text, sha256: hexDigest, figureMapSha256: hexDigest })),
  references: z.array(z.strictObject({
    ...paperIdentity.shape,
    documents: z.array(z.strictObject({
      kind: z.enum(['question_paper', 'mark_scheme']),
      url: z.url({ protocol: /^https$/, hostname: /^www\.cambridgeinternational\.org$/ }),
      sha256: hexDigest, pages: positiveInt, bytes: positiveInt,
    })).min(1),
  })),
})

interface PaperImport {
  paper: Prisma.ExamPaperCreateManyInput
  sources: Prisma.ExamPaperSourceCreateManyInput[]
  questions: Prisma.ExamQuestionCandidateCreateManyInput[]
  figures: Prisma.ExamFigureCreateManyInput[]
}

function paperFrom(identity: z.infer<typeof paperIdentity>) {
  const { provider, syllabusCode, year, session, paperCode } = identity
  const component = paperCode.split('/')[1]!
  const id = `caie-${syllabusCode}-${year}-${sessions[session]}-${component}`
  return { id, provider, syllabusCode, year, session, component }
}

function readFigure(image: string) {
  const prefix = '/question-assets/'
  if (!image.startsWith(prefix)) throw new Error('Expected a local question-assets image: ' + image)
  const root = realpathSync(figuresDir)
  const path = realpathSync(resolve(root, image.substring(prefix.length)))
  if (!path.startsWith(root + sep)) throw new Error('Question image outside question-assets')
  const data = readFileSync(path)
  if (!data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    throw new Error('Expected a PNG question figure: ' + image)
  }
  return { sha256: sha256(data), data: new Uint8Array(data) }
}

export function prepareExamBank(raw: unknown, file: string): PaperImport[] {
  const { exerciseSets, ...header } = bankSchema.parse(raw)
  return exerciseSets.map(({ questions, ...set }) => {
    const paper = paperFrom(questions[0]!.provenance)
    const bankKey = `${paper.syllabusCode}-${paper.component}-${paper.year}-${sessions[paper.session]}`
    if (set.id !== 'bank-' + bankKey) throw new Error('Paper identity differs from bank id: ' + set.id)
    const figures: PaperImport['figures'] = []
    const rows = questions.map((q, index) => {
      const p = q.provenance
      const a = q.answerSource
      const number = index + 1
      if (q.id !== `q-${bankKey}-${String(number).padStart(2, '0')}` ||
          paperFrom(p).id !== paper.id || Number(p.questionNumber) !== number ||
          a.paperCode !== p.paperCode || a.year !== p.year || a.session !== p.session ||
          a.questionNumber !== p.questionNumber) {
        throw new Error(`Mismatched paper, number or answer source at ${paper.id} Q${number}`)
      }
      const questionFamilyId = buildQuestionFamilyId(q)
      if (q.questionFamilyId && q.questionFamilyId !== questionFamilyId) {
        throw new Error('Incorrect question family fingerprint: ' + q.id)
      }
      const figure = q.image ? readFigure(q.image) : undefined
      if (figure) figures.push(figure)
      const figureSha256 = figure?.sha256 ?? null
      return {
        paperId: paper.id, number, questionId: q.id, questionFamilyId, figureSha256,
        payload: toInputJson(q), contentHash: digest({ question: q, figureSha256 }),
      }
    })
    const details = { ...header, set }
    const source = {
      paperId: paper.id, kind: 'question_bank', locator: basename(file), details: toInputJson(details),
      // One immutable snapshot per paper, including curation and resolved figures.
      sha256: digest({ details, questionHashes: rows.map(q => q.contentHash) }),
    }
    return { paper, sources: [source], questions: rows, figures }
  })
}

export function prepareExamManifest(raw: unknown, file: string): PaperImport[] {
  const manifest = manifestSchema.parse(raw)
  const base = realpathSync(dirname(file))
  const items = manifest.banks.flatMap(bank => {
    const path = realpathSync(resolve(base, bank.file))
    if (!path.startsWith(base + sep) || relative(base, path) !== bank.file) {
      throw new Error('Expected a bank file inside its manifest directory: ' + bank.file)
    }
    const bytes = readFileSync(path)
    if (sha256(bytes) !== bank.sha256) throw new Error('Bank file differs from its frozen manifest: ' + bank.file)
    const papers = prepareExamBank(JSON.parse(bytes.toString('utf8')), path)
    const figureMap = papers.flatMap(paper => paper.questions
      .filter(q => q.figureSha256)
      .map(q => [q.questionId, q.figureSha256]))
    if (digest(figureMap) !== bank.figureMapSha256) {
      throw new Error('Question figures differ from their frozen manifest: ' + bank.file)
    }
    return papers
  })
  for (const ref of manifest.references) {
    const paper = paperFrom(ref)
    const sources = ref.documents.map(({ kind, url, sha256: hash, pages, bytes }) => ({
      paperId: paper.id, kind, locator: url, sha256: hash, details: { pages, bytes },
    }))
    items.push({ paper, sources, questions: [], figures: [] })
  }
  if (items.length === 0) throw new Error('Empty exam archive manifest')
  return items
}

export async function appendExamArchive(db: StudentPrisma, input: PaperImport[]) {
  // Stable lock order for overlapping and concurrent imports.
  const ordered = [...input].sort((a, b) => a.paper.id.localeCompare(b.paper.id))
  const papers = [...new Map(ordered.map(x => [x.paper.id, x.paper])).values()]
  const sources = ordered.flatMap(x => x.sources).sort((a, b) =>
    a.paperId.localeCompare(b.paperId) || a.kind.localeCompare(b.kind))
  const questions = ordered.flatMap(x => x.questions).sort((a, b) =>
    a.paperId.localeCompare(b.paperId) || a.number - b.number)
  const figures = [...new Map(ordered.flatMap(x => x.figures).map(f => [f.sha256, f])).values()]
    .sort((a, b) => a.sha256.localeCompare(b.sha256))
  return db.$transaction(async tx => {
    const insertedPapers = await tx.examPaper.createMany({ data: papers, skipDuplicates: true })
    const paperIds = papers.map(p => p.id)
    const storedPapers = await tx.examPaper.findMany({ where: { id: { in: paperIds } } })
    const paperHashes = new Map(storedPapers.map(p => [p.id, digest(p)]))
    for (const p of papers) {
      if (paperHashes.get(p.id) !== digest(p)) throw new Error('Conflicting paper identity: ' + p.id)
    }
    const insertedFigures = await tx.examFigure.createMany({ data: figures, skipDuplicates: true })
    const insertedQuestions = await tx.examQuestionCandidate.createMany({ data: questions, skipDuplicates: true })
    const storedQuestions = await tx.examQuestionCandidate.findMany({
      where: { paperId: { in: paperIds } }, select: { paperId: true, number: true, contentHash: true },
    })
    const questionHashes = new Map(storedQuestions.map(q => [`${q.paperId}:${q.number}`, q.contentHash]))
    for (const q of questions) {
      if (questionHashes.get(`${q.paperId}:${q.number}`) !== q.contentHash) {
        throw new Error(`Conflicting exam question: ${q.paperId} Q${q.number} (${q.questionId})`)
      }
    }
    const insertedSources = await tx.examPaperSource.createMany({ data: sources, skipDuplicates: true })
    const storedSources = await tx.examPaperSource.findMany({ where: { paperId: { in: paperIds } } })
    const bySource = new Map(storedSources.map(s => [s.paperId + ':' + s.kind, s]))
    for (const s of sources) {
      const old = bySource.get(s.paperId + ':' + s.kind)
      if (!old || old.sha256 !== s.sha256 || (s.kind !== 'question_bank' && old.locator !== s.locator) ||
          digest(old.details) !== digest(s.details)) {
        throw new Error(`Conflicting exam source: ${s.paperId} ${s.kind}`)
      }
    }
    return {
      papersInserted: insertedPapers.count, sourcesInserted: insertedSources.count,
      figuresInserted: insertedFigures.count, questionsInserted: insertedQuestions.count,
      questionsUnchanged: questions.length - insertedQuestions.count,
    }
  }, { isolationLevel: 'ReadCommitted', timeout: 30_000 })
}
