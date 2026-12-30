ALTER TABLE "LifecycleEmail"
  ADD COLUMN "status" TEXT NOT NULL DEFAULT 'ACCEPTED',
  ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "retryAt" TIMESTAMP(3),
  ADD COLUMN "workspaceId" TEXT,
  ADD COLUMN "providerId" TEXT,
  ADD COLUMN "firstTryAt" TIMESTAMP(3);

CREATE TABLE "StageBatch" (
  "id" TEXT PRIMARY KEY,
  "worker" TEXT NOT NULL,
  "samplesJson" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "StageBatch_createdAt_idx" ON "StageBatch"("createdAt");
