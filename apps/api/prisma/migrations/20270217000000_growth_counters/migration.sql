CREATE TABLE "GrowthCounter" (
  "day" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "bucket" TEXT NOT NULL,
  "hits" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("day", "kind", "bucket")
);
CREATE INDEX "ConversionEvent_workspaceId_eventName_createdAt_idx" ON "ConversionEvent"("workspaceId", "eventName", "createdAt");
