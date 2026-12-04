ALTER TABLE "LearningPractice"
  ADD COLUMN "manifest" JSONB,
  ADD COLUMN "submission" JSONB,
  ADD CONSTRAINT "LearningPractice_submission_requires_manifest"
    CHECK ("submission" IS NULL OR "manifest" IS NOT NULL);
