CREATE TABLE "TutorOperation" (
  "id" TEXT PRIMARY KEY, "studentId" TEXT NOT NULL, "episodeId" TEXT NOT NULL,
  "commandId" TEXT NOT NULL, "requestHash" TEXT NOT NULL, "request" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'created', "result" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TutorOperation_episode_fkey" FOREIGN KEY ("studentId","episodeId")
    REFERENCES "LearningEpisode"("studentId","id") ON DELETE CASCADE
);
CREATE UNIQUE INDEX "TutorOperation_studentId_commandId_key" ON "TutorOperation"("studentId","commandId");
CREATE INDEX "TutorOperation_studentId_episodeId_createdAt_idx" ON "TutorOperation"("studentId","episodeId","createdAt");
