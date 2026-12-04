-- M8 authoritative episode facts; no mastery projection.
CREATE TABLE "LearningPractice" (
  "id" TEXT PRIMARY KEY, "studentId" TEXT NOT NULL, "commandId" TEXT NOT NULL,
  "requestHash" TEXT NOT NULL, "exerciseSetId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LearningPractice_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "Student"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "LearningPractice_studentId_commandId_key" ON "LearningPractice"("studentId","commandId");
CREATE UNIQUE INDEX "LearningPractice_studentId_id_key" ON "LearningPractice"("studentId","id");
CREATE TABLE "LearningEpisode" (
  "id" TEXT PRIMARY KEY, "studentId" TEXT NOT NULL, "practiceId" TEXT NOT NULL,
  "questionId" TEXT NOT NULL, "contentVersion" TEXT NOT NULL, "snapshot" JSONB NOT NULL,
  "seq" INTEGER NOT NULL DEFAULT 0 CHECK ("seq" >= 0),
  "status" TEXT NOT NULL DEFAULT 'open' CHECK ("status" IN ('open','settled')),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LearningEpisode_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "Student"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "LearningEpisode_studentId_practiceId_fkey" FOREIGN KEY ("studentId","practiceId") REFERENCES "LearningPractice"("studentId","id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "LearningEpisode_studentId_practiceId_questionId_key" ON "LearningEpisode"("studentId","practiceId","questionId");
CREATE UNIQUE INDEX "LearningEpisode_studentId_id_key" ON "LearningEpisode"("studentId","id");
CREATE TABLE "LearningAction" (
  "episodeId" TEXT NOT NULL, "seq" INTEGER NOT NULL CHECK ("seq">0),
  "studentId" TEXT NOT NULL, "commandId" TEXT NOT NULL, "requestHash" TEXT NOT NULL,
  "fact" JSONB NOT NULL, "response" JSONB NOT NULL,
  CONSTRAINT "LearningAction_pkey" PRIMARY KEY ("episodeId","seq"),
  CONSTRAINT "LearningAction_studentId_episodeId_fkey" FOREIGN KEY ("studentId","episodeId") REFERENCES "LearningEpisode"("studentId","id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "LearningAction_episodeId_commandId_key" ON "LearningAction"("episodeId","commandId");
