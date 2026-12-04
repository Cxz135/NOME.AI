CREATE TABLE "TutorConversation" (
  "id" TEXT PRIMARY KEY, "studentId" TEXT NOT NULL, "commandId" TEXT NOT NULL,
  "requestHash" TEXT NOT NULL, "title" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TutorConversation_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "Student"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "TutorConversation_studentId_id_key" ON "TutorConversation"("studentId", "id");
CREATE UNIQUE INDEX "TutorConversation_studentId_commandId_key" ON "TutorConversation"("studentId", "commandId");
CREATE INDEX "TutorConversation_studentId_updatedAt_idx" ON "TutorConversation"("studentId", "updatedAt");

CREATE TABLE "TutorChatAttachment" (
  "studentId" TEXT NOT NULL, "conversationId" TEXT NOT NULL, "practiceId" TEXT NOT NULL,
  "submissionVersion" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TutorChatAttachment_pkey" PRIMARY KEY ("conversationId", "practiceId"),
  CONSTRAINT "TutorChatAttachment_studentId_conversationId_fkey" FOREIGN KEY ("studentId", "conversationId") REFERENCES "TutorConversation"("studentId", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "TutorChatAttachment_studentId_practiceId_fkey" FOREIGN KEY ("studentId", "practiceId") REFERENCES "LearningPractice"("studentId", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "TutorChatAttachment_studentId_practiceId_idx" ON "TutorChatAttachment"("studentId", "practiceId");

CREATE TABLE "TutorChatTurn" (
  "id" TEXT PRIMARY KEY, "studentId" TEXT NOT NULL, "conversationId" TEXT NOT NULL,
  "commandId" TEXT NOT NULL, "requestHash" TEXT NOT NULL, "ordinal" INTEGER NOT NULL CHECK ("ordinal" > 0),
  "runtimeTurnId" TEXT NOT NULL, "message" TEXT NOT NULL, "status" TEXT NOT NULL,
  "result" JSONB, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TutorChatTurn_status_check" CHECK ("status" IN ('running', 'unknown', 'waiting', 'continued', 'completed', 'failed', 'cancelled', 'interrupted', 'budget_exhausted')),
  CONSTRAINT "TutorChatTurn_studentId_conversationId_fkey" FOREIGN KEY ("studentId", "conversationId") REFERENCES "TutorConversation"("studentId", "id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "TutorChatTurn_conversationId_ordinal_key" ON "TutorChatTurn"("conversationId", "ordinal");
CREATE UNIQUE INDEX "TutorChatTurn_conversationId_commandId_key" ON "TutorChatTurn"("conversationId", "commandId");
CREATE UNIQUE INDEX "TutorChatTurn_one_active" ON "TutorChatTurn"("conversationId") WHERE "status" IN ('running', 'unknown', 'waiting');
