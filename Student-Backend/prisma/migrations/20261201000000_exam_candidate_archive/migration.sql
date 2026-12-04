BEGIN;

CREATE TABLE "ExamPaper" (
    "id" TEXT PRIMARY KEY,
    "provider" TEXT NOT NULL,
    "syllabusCode" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "session" TEXT NOT NULL,
    "component" TEXT NOT NULL
);
CREATE UNIQUE INDEX "ExamPaper_provider_syllabusCode_year_session_component_key"
    ON "ExamPaper" ("provider", "syllabusCode", "year", "session", "component");

CREATE TABLE "ExamPaperSource" (
    "paperId" TEXT NOT NULL REFERENCES "ExamPaper"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    "kind" TEXT NOT NULL CHECK ("kind" IN ('question_bank', 'question_paper', 'mark_scheme')),
    "locator" TEXT NOT NULL,
    "sha256" CHAR(64) NOT NULL CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
    "details" JSONB NOT NULL,
    PRIMARY KEY ("paperId", "kind")
);

CREATE TABLE "ExamFigure" (
    "sha256" CHAR(64) PRIMARY KEY,
    "data" BYTEA NOT NULL CHECK ("sha256" = encode(sha256("data"), 'hex'))
);

CREATE TABLE "ExamQuestionCandidate" (
    "paperId" TEXT NOT NULL REFERENCES "ExamPaper"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    "number" INTEGER NOT NULL CHECK ("number" > 0),
    "questionId" TEXT NOT NULL,
    "questionFamilyId" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "contentHash" CHAR(64) NOT NULL CHECK ("contentHash" ~ '^[0-9a-f]{64}$'),
    "figureSha256" CHAR(64) REFERENCES "ExamFigure"("sha256") ON DELETE RESTRICT ON UPDATE CASCADE,
    PRIMARY KEY ("paperId", "number")
);
CREATE UNIQUE INDEX "ExamQuestionCandidate_questionId_key" ON "ExamQuestionCandidate" ("questionId");
CREATE INDEX "ExamQuestionCandidate_questionFamilyId_idx" ON "ExamQuestionCandidate" ("questionFamilyId");

COMMIT;
