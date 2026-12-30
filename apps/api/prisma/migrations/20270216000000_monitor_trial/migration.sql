ALTER TABLE "ChannelVideo" ADD COLUMN "trialRecording" BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE "AutomationTrial" (
  "workspaceId" TEXT PRIMARY KEY REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "creatorId" TEXT NOT NULL,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "stoppedAt" TIMESTAMP(3),
  "clipsUsed" INTEGER NOT NULL DEFAULT 0,
  "secondsUsed" DOUBLE PRECISION NOT NULL DEFAULT 0
);
CREATE INDEX "AutomationTrial_expiresAt_idx" ON "AutomationTrial"("expiresAt");
