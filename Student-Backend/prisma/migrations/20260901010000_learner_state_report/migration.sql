-- Durable, expiring student self-reports. The Student Backend owns the
-- current-state projection; the Agent receives the immutable fact by outbox.
CREATE TABLE "LearnerStateReport" (
    "id" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "reportedAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "payload" JSONB NOT NULL,

    CONSTRAINT "LearnerStateReport_pkey" PRIMARY KEY ("studentId", "id"),
    CONSTRAINT "LearnerStateReport_expiry_check" CHECK ("expiresAt" > "reportedAt")
);

CREATE INDEX "Student_LearnerState_active_idx"
    ON "LearnerStateReport"("studentId", "expiresAt", "reportedAt");

ALTER TABLE "LearnerStateReport"
    ADD CONSTRAINT "LearnerStateReport_studentId_fkey"
    FOREIGN KEY ("studentId") REFERENCES "Student"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
