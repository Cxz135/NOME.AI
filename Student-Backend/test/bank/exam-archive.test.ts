import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { appendExamArchive, prepareExamBank, prepareExamManifest } from '../../prisma/exam-archive.js'
import { importQuestionFile } from '../../prisma/import-questions.js'
import { createStudentSeedData, seedStudentData } from '../../prisma/seed-data.js'
import { LearningReadModel } from '../../src/modules/tutor/read-model.js'
import { TutorApplication } from '../../src/modules/tutor/service.js'
import { createLearningTestPrisma } from '../helpers/learning-postgres.js'

const prismaDir = fileURLToPath(new URL('../../prisma/', import.meta.url))
const manifest = join(prismaDir, 'cambridge-as-physics-paper1.v1.json')
const paper2011 = join(prismaDir, 'question-bank-9702-11-2011-mj.v2.json')
const paper2010 = join(prismaDir, 'question-bank-9702-11-2010-mj.v2.json')
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))

describe('Cambridge archive source integrity', () => {
  it('rejects a variant mismatch between the real 2011 question, its ID and its answer key', () => {
    const raw = read(paper2011)
    raw.exerciseSets[0].questions[2].answerSource.paperCode = '9702/13'
    expect(() => prepareExamBank(raw, paper2011)).toThrow(/answer source.*2011-mj-11 Q3/)
    raw.exerciseSets[0].questions[2].answerSource.paperCode = '9702/11'
    raw.exerciseSets[0].questions[2].id = 'q-9702-13-2011-mj-03'
    expect(() => prepareExamBank(raw, paper2011)).toThrow(/2011-mj-11 Q3/)
  })

  it('refuses a changed frozen file before touching the database', () => {
    const batch = read(manifest)
    batch.banks[0].sha256 = '0'.repeat(64)
    expect(() => prepareExamManifest(batch, manifest)).toThrow(/differs from its frozen manifest/)
  })

  it('detects two real diagrams swapped between Q3 and Q4 even when both PNG files exist', () => {
    const raw = read(paper2011)
    const [q3, q4] = raw.exerciseSets[0].questions.slice(2, 4)
    const original = q3.image
    q3.image = q4.image
    q4.image = original
    const bankBytes = JSON.stringify(raw)
    const batch = read(manifest)
    const bank = batch.banks.find((entry: { file: string }) => entry.file === basename(paper2011))
    bank.sha256 = createHash('sha256').update(bankBytes).digest('hex')
    batch.banks = [bank]
    const temp = mkdtempSync(join(tmpdir(), 'nome-exam-figures-test-'))
    try {
      writeFileSync(join(temp, bank.file), bankBytes)
      expect(() => prepareExamManifest(batch, join(temp, 'batch.json'))).toThrow(/figures differ from their frozen manifest/)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })
})

describe.skipIf(!process.env.NOME_TEST_DATABASE_URL)('exam import against real PostgreSQL', () => {
  let db: ReturnType<typeof createLearningTestPrisma>
  beforeAll(() => { db = createLearningTestPrisma() })
  afterAll(async () => { await db.$disconnect() })

  it('archives originals, rolls back conflicts, and converges on concurrent full imports', async () => {
    const actor = 'archive-student'
    await seedStudentData(db, createStudentSeedData(actor))
    const tutor = new TutorApplication(db, actor, process.env.NOME_TEST_AGENT_URL!, 'test')
    const reads = new LearningReadModel(db, actor, tutor)
    const publicLibrary = await reads.library()
    const receipt = await importQuestionFile(db, paper2011, actor)
    expect(receipt).toEqual({ papersInserted: 1, sourcesInserted: 1, figuresInserted: 20, questionsInserted: 40, questionsUnchanged: 0 })

    const original = read(paper2011)
    const q3 = original.exerciseSets[0].questions[2]
    const stored = await db.examQuestionCandidate.findUniqueOrThrow({ where: { questionId: q3.id }, include: { figure: true } })
    expect(stored.payload).toEqual(q3)
    expect(stored.payload).toMatchObject({
      provenance: { sourcePage: 4, licenseStatus: 'unknown' }, review: { answerChecked: false }, correctIndex: 2,
    })
    const png = readFileSync(new URL('../../../Student_Frontend/public' + q3.image, import.meta.url))
    expect(stored.figure?.sha256).toBe(createHash('sha256').update(png).digest('hex'))
    expect(Buffer.from(stored.figure!.data).equals(png)).toBe(true)

    const changed = read(paper2011)
    changed.exerciseSets[0].questions[2].review.answerChecked = true
    const conflictingBatch = [...prepareExamBank(read(paper2010), paper2010), ...prepareExamBank(changed, paper2011)]
    await expect(appendExamArchive(db, conflictingBatch)).rejects.toThrow(/Conflicting exam question: caie-9702-2011-mj-11 Q3/)
    expect(await db.examPaper.count()).toBe(1)
    expect(await db.examFigure.count()).toBe(20)
    expect(await db.examQuestionCandidate.count()).toBe(40)
    expect((await db.examQuestionCandidate.findUniqueOrThrow({ where: { questionId: q3.id } })).payload).toEqual(q3)

    const concurrent = await Promise.all([importQuestionFile(db, manifest, actor), importQuestionFile(db, manifest, actor)])
    expect(concurrent.map(r => 'questionsInserted' in r && r.questionsInserted).sort()).toEqual([0, 200])
    expect(await importQuestionFile(db, manifest, actor)).toEqual({
      papersInserted: 0, sourcesInserted: 0, figuresInserted: 0, questionsInserted: 0, questionsUnchanged: 240,
    })
    expect(await db.examPaper.count()).toBe(7)
    expect(await db.examPaperSource.count()).toBe(8)
    const all = await db.examQuestionCandidate.findMany({ select: { questionId: true, questionFamilyId: true, figureSha256: true } })
    expect(all).toHaveLength(240)
    expect(new Set(all.map(q => q.questionFamilyId)).size).toBe(120)
    expect(all.filter(q => q.figureSha256)).toHaveLength(122)
    expect(await db.examFigure.count()).toBe(60)
    const repeated = new Set(['q-9702-11-2010-mj-01', 'q-9702-12-2010-mj-02', 'q-9702-13-2010-mj-06'])
    const occurrences = all.filter(q => repeated.has(q.questionId))
    expect(occurrences).toHaveLength(3)
    expect(new Set(occurrences.map(q => q.questionFamilyId)).size).toBe(1)

    const official = await db.examPaper.findUniqueOrThrow({
      where: { id: 'caie-9702-2024-mj-11' }, include: { sources: true, questions: true },
    })
    expect(official.questions).toHaveLength(0)
    expect(official.sources.map(s => s.kind).sort()).toEqual(['mark_scheme', 'question_paper'])
    const changedReference = read(manifest)
    changedReference.banks = []
    changedReference.references[0].documents[0].sha256 = 'f'.repeat(64)
    await expect(appendExamArchive(db, prepareExamManifest(changedReference, manifest))).rejects.toThrow(/Conflicting exam source/)
    expect(await reads.library()).toEqual(publicLibrary)
    expect(await db.learningAction.count({ where: { studentId: actor } })).toBe(0)
    await expect(importQuestionFile(db, join(prismaDir, 'question-bank-9702-12.json'), actor))
      .rejects.toThrow(/requires a versioned candidate bank/)
  }, 30_000)

  it('preserves existing students and authored exercises on repeat runs and rejects a changed exercise', async () => {
    const actor = 'archive-authoring'
    const seed = createStudentSeedData(actor)
    await Promise.all([seedStudentData(db, seed), seedStudentData(db, seed)])
    await db.student.update({ where: { id: actor }, data: { name: 'Edited student name' } })
    const file = join(prismaDir, 'question-bank-electric-direction-assessment.v1.json')
    expect(await importQuestionFile(db, file, actor)).toEqual({ groupsInserted: 1, groupsUnchanged: 0 })
    const raw = read(file)
    const where = { studentId_id: { studentId: actor, id: raw.exerciseSets[0].id } }
    const before = await db.exerciseSet.findUniqueOrThrow({ where })
    await seedStudentData(db, seed)
    expect((await db.student.findUniqueOrThrow({ where: { id: actor } })).name).toBe('Edited student name')
    expect(await importQuestionFile(db, file, actor)).toEqual({ groupsInserted: 0, groupsUnchanged: 1 })

    const temp = mkdtempSync(join(tmpdir(), 'nome-authored-exam-test-'))
    try {
      raw.exerciseSets[0].questions[0].content += ' [revised]'
      const changed = join(temp, 'changed.json')
      writeFileSync(changed, JSON.stringify(raw))
      await expect(importQuestionFile(db, changed, actor)).rejects.toThrow(/Conflicting student exercise/)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
    expect(await db.exerciseSet.findUniqueOrThrow({ where })).toEqual(before)
    expect(await db.note.count({ where: { studentId: actor } })).toBe(seed.notes.length)
  })
})
