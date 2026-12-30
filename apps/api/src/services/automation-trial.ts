import type { Prisma, PrismaClient } from '@prisma/client';

export const trialSeconds = 7200;
export const trialClips = 5;
export const trialsEnabled = () => process.env['GROWTH_AUTOMATION_TRIAL'] === 'true';

export function trialWhere(now: Date) {
  return { stoppedAt: null, expiresAt: { gt: now }, startedAt: { lte: now }, clipsUsed: { lt: trialClips } };
}

export async function activeTrial(db: PrismaClient, workspaceId: string, now = new Date()) {
  if (!trialsEnabled()) return null;
  return db.automationTrial.findFirst({ where: {
    workspaceId, ...trialWhere(now), workspace: { planTier: 'FREE', deletionScheduledAt: null },
  } });
}

export async function reserveTrial(tx: Prisma.TransactionClient, workspaceId: string, creatorId: string,
  charge: { seconds: number } | { clip: true }, now = new Date()) {
  if (!trialsEnabled()) return false;
  const seconds = 'seconds' in charge ? charge.seconds : 0;
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > trialSeconds) return false;
  const locked = await tx.automationTrial.updateMany({
    where: { workspaceId, creatorId, ...trialWhere(now), secondsUsed: { lte: trialSeconds - seconds },
      workspace: { planTier: 'FREE', deletionScheduledAt: null } },
    data: 'clip' in charge ? { clipsUsed: { increment: 1 } } : { secondsUsed: { increment: seconds } },
  });
  return locked.count === 1;
}
