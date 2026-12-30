import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { planFor, SAAS_PLANS } from '@clip-network/shared';
import { isBillingPeriodExpired } from '../billing-period.js';

const hour = 3600_000;
const day = 24 * hour;
const starter = SAAS_PLANS.STARTER;
export const growthCopy = {
  limit: {
    headline: 'You reached your free clip limit',
    message: `Your free clips reset on {reset}. If you need more before then, Starter includes ${starter.monthlyClipLimit} clips a month for $${starter.priceMonthlyUsd}.`,
    label: 'See Starter',
  },
  hd: {
    headline: 'Keep your next clips in full HD',
    message: `You used your clean HD clips this month. Starter includes ${starter.monthlyClipLimit} clips in full HD without a watermark for $${starter.priceMonthlyUsd} a month.`,
    label: 'See Starter',
  },
  analysis: {
    headline: 'Continue working through your recordings',
    message: `You used this month’s analysis allowance. Starter includes ${starter.monthlyAnalysisHours} hours each month for $${starter.priceMonthlyUsd}.`,
    label: 'See Starter',
  },
  channel: {
    headline: 'Clip new recordings automatically',
    message: `You have clipped the same channel more than once. Starter can watch for its next recording and make clips for $${starter.priceMonthlyUsd} a month.`,
    label: 'See automatic clipping',
  },
  unwatched: {
    headline: 'Your clips are ready to watch',
    message: 'Open your workspace to review the moments we found and choose one to share.',
    label: 'Review my clips',
  },
} as const;
export type GrowthKind = keyof typeof growthCopy;

/** Assign by owner to avoid exposing the same person to both arms across workspaces. */
export function growthArm(userId: string): 'holdout' | 'offer' {
  return createHash('sha256').update('growth-v1:' + userId).digest().readUInt32BE(0) % 5 === 0 ? 'holdout' : 'offer';
}

export async function growthCandidate(prisma: PrismaClient, workspaceId: string, userId: string, now: Date, includeClipLimit = false): Promise<GrowthKind | null> {
  const since = new Date(+now - 14 * day);
  const w = await prisma.workspace.findFirst({
    where: { id: workspaceId, planTier: 'FREE', deletionScheduledAt: null,
      members: { some: { userId, role: 'OWNER' } } },
    select: { createdAt: true, planTier: true, periodResetAt: true, clipsUsedThisPeriod: true, monthlyClipLimit: true, hdClipsUsed: true, analysisSecondsUsed: true,
      clips: { where: { executionStatus: 'COMPLETED' }, orderBy: { completedAt: 'desc' }, take: 1, select: { completedAt: true } },
      conversionEvents: { where: { eventName: { in: ['CHECKOUT_STARTED', 'SUBSCRIPTION_ACTIVATED'] },
        createdAt: { gte: new Date(+now - day) } }, take: 1, select: { id: true } } },
  });
  const ready = w?.clips[0]?.completedAt;
  if (!w || !ready || ready < since || w.conversionEvents.length) return null;
  const recent = await prisma.lifecycleEmail.findMany({
    where: { userId, OR: [{ status: 'ACCEPTED' }, { status: 'PROCESSING', retryAt: { gt: now } }],
      sentAt: { gte: new Date(+now - 7 * day) } },
    select: { sentAt: true }, orderBy: { sentAt: 'desc' }, take: 2,
  });
  if (recent.length >= 2 || (recent[0] && +now - +recent[0].sentAt < day)) return null;
  const priority = usageCampaign(w, ready, now, includeClipLimit);
  if (priority) return priority;
  const age = +now - +ready;
  if (age >= day) {
    const repeat = await prisma.channelVideo.groupBy({ by: ['creatorId'],
      where: { workspaceId, requestedAt: { gte: since }, firstClipReadyAt: { not: null } },
      having: { creatorId: { _count: { gte: 2 } } } });
    if (repeat.length) return 'channel';
  }
  if (age >= 2 * hour && !await prisma.conversionEvent.findFirst({
    where: { workspaceId, eventName: { in: ['CLIP_PREVIEW_PLAYED', 'CLIP_DOWNLOADED'] } },
  })) return 'unwatched';
  return null;
}

function usageCampaign(w: Parameters<typeof planFor>[0] & {
  clipsUsedThisPeriod: number; monthlyClipLimit: number; hdClipsUsed: number; analysisSecondsUsed: number; periodResetAt: Date;
}, ready: Date, now: Date, includeClipLimit: boolean): GrowthKind | null {
  const plan = planFor(w, now);
  const age = +now - +ready;
  if (!isBillingPeriodExpired(w.periodResetAt, now)) {
    if (includeClipLimit && w.monthlyClipLimit > 0 && w.clipsUsedThisPeriod >= w.monthlyClipLimit) return 'limit';
    if (plan.hdClips !== null && w.hdClipsUsed >= plan.hdClips && age >= 6 * hour) return 'hd';
    if (w.analysisSecondsUsed >= plan.monthlyAnalysisHours * 3600 && age >= hour) return 'analysis';
  }
  return null;
}

/** Input comes from the verified Free owner page. Keep preview reads independent of page size. */
export async function pageCampaigns(prisma: PrismaClient, owners: { workspaceId: string; userId: string }[], now: Date) {
  const workspaceId = { in: owners.map(o => o.workspaceId) };
  const since = new Date(+now - 14 * day);
  const [workspaces, clips, recent, repeats, events] = await Promise.all([
    prisma.workspace.findMany({ where: { id: workspaceId, planTier: 'FREE', deletionScheduledAt: null },
      select: { id: true, createdAt: true, planTier: true, periodResetAt: true, clipsUsedThisPeriod: true, monthlyClipLimit: true, hdClipsUsed: true, analysisSecondsUsed: true } }),
    prisma.clipJob.groupBy({ by: ['workspaceId'], where: { workspaceId, executionStatus: 'COMPLETED',
      completedAt: { gte: since } }, _max: { completedAt: true } }),
    prisma.lifecycleEmail.groupBy({ by: ['userId'], where: { userId: { in: owners.map(o => o.userId) },
      OR: [{ status: 'ACCEPTED' }, { status: 'PROCESSING', retryAt: { gt: now } }],
      sentAt: { gte: new Date(+now - 7 * day) } }, _count: true, _max: { sentAt: true } }),
    prisma.channelVideo.groupBy({ by: ['workspaceId', 'creatorId'], where: { workspaceId,
      requestedAt: { gte: since }, firstClipReadyAt: { not: null } }, having: { creatorId: { _count: { gte: 2 } } } }),
    prisma.conversionEvent.groupBy({ by: ['workspaceId', 'eventName'], where: { workspaceId, OR: [
      { eventName: { in: ['CLIP_PREVIEW_PLAYED', 'CLIP_DOWNLOADED'] } },
      { eventName: { in: ['CHECKOUT_STARTED', 'SUBSCRIPTION_ACTIVATED'] }, createdAt: { gte: new Date(+now - day) } },
    ] } }),
  ]);
  const byId = new Map(workspaces.map(w => [w.id, w]));
  const ready = new Map(clips.map(c => [c.workspaceId, c._max.completedAt]));
  const cooldown = new Set(recent.filter(r => r._count >= 2 || (r._max.sentAt && +now - +r._max.sentAt < day)).map(r => r.userId));
  const repeat = new Set(repeats.map(r => r.workspaceId));
  const blocked = new Set(events.filter(e => ['CHECKOUT_STARTED', 'SUBSCRIPTION_ACTIVATED'].includes(e.eventName)).map(e => e.workspaceId));
  const watched = new Set(events.map(e => e.workspaceId));
  const result = new Map<string, GrowthKind>();
  for (const { userId, workspaceId: id } of owners) {
    const w = byId.get(id);
    const at = ready.get(id);
    if (!w || !at || blocked.has(id) || cooldown.has(userId)) continue;
    const age = +now - +at;
    const kind = usageCampaign(w, at, now, true) ?? (age >= day && repeat.has(id) ? 'channel'
      : age >= 2 * hour && !watched.has(id) ? 'unwatched' : null);
    if (kind) result.set(userId, kind);
  }
  return result;
}
