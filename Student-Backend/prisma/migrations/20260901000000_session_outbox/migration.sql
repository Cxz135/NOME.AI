-- Transactional outbox for durable Student-Backend -> Agent delivery.
CREATE TABLE "OutboxEvent" (
    "id" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "aggregateType" TEXT NOT NULL,
    "aggregateId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "schemaVersion" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMP(3) NOT NULL,
    "lockedAt" TIMESTAMP(3),
    "lockedBy" TEXT,
    "lastErrorCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deliveredAt" TIMESTAMP(3),

    CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "OutboxEvent_status_check"
        CHECK ("status" IN ('pending', 'processing', 'delivered', 'failed', 'dead_letter')),
    CONSTRAINT "OutboxEvent_attempt_count_check" CHECK ("attemptCount" >= 0)
);

CREATE INDEX "Student_Outbox_status_available_idx"
    ON "OutboxEvent"("status", "availableAt");

CREATE INDEX "Student_Outbox_aggregate_idx"
    ON "OutboxEvent"("studentId", "aggregateType", "aggregateId");

ALTER TABLE "OutboxEvent"
    ADD CONSTRAINT "OutboxEvent_studentId_fkey"
    FOREIGN KEY ("studentId") REFERENCES "Student"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
