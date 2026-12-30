import type { PrismaClient } from '@prisma/client';
import { planFor } from '@clip-network/shared';
import { isBillingPeriodExpired } from '../billing-period.js';
import { wantsTips } from './lifecycle-emails.js';

const DAY = 86400_000;
export interface Signals {
  ready: boolean; submitted: boolean; failed: boolean; played: boolean;
  checkout: boolean; hd: boolean; analysis: boolean; near: boolean;
  automation: boolean; repeated: boolean; downloads: number; inactive: boolean;
}

export function classify(s: Signals) {
  if (s.checkout) return 'Checkout unfinished';
  if (!s.ready && s.failed) return 'First recording failed';
  if (!s.submitted && !s.ready) return 'No recording';
  if (s.analysis) return 'Analysis used up';
  if (!s.ready) return 'Waiting for first clip';
  if (s.hd) return 'HD clips used up';
  if (s.near) return 'Near clip limit';
  if (s.automation) return 'Tried automation';
  if (s.repeated) return 'Repeated channel';
  if (s.downloads >= 2) return 'Repeat downloads';
  if (!s.played && !s.downloads) return 'Unwatched results';
  return s.inactive ? 'Inactive' : 'Active';
}

export function intentScore(s: Signals) {
  if (!s.ready && !s.checkout) return 0;
  return Math.max(0, (s.checkout ? 40 : 0) + (s.hd ? 25 : 0) + (s.analysis ? 25 : 0) +
    (s.near ? 25 : 0) + (s.automation ? 20 : 0) + (s.repeated ? 15 : 0) +
    (s.downloads >= 2 ? 15 : 0) - (s.inactive ? 20 : 0));
}

export async function growthReport(prisma: PrismaClient, now = new Date()) {
  const recent = new Date(now.getTime() - 14 * DAY);
  const totals = new Map<string, number>();
  const owners = new Set<string>();
  const eligible = new Set<string>();
  let after = '';
  let workspaces = 0;
  let highIntent = 0;
  for (;;) {
    const rows = await prisma.workspace.findMany({
      where: { planTier: 'FREE', deletionScheduledAt: null, id: { gt: after } }, orderBy: { id: 'asc' }, take: 100,
      select: {
        id: true, createdAt: true, planTier: true, monthlyClipLimit: true, clipsUsedThisPeriod: true,
        hdClipsUsed: true, analysisSecondsUsed: true, periodResetAt: true,
        members: { where: { role: 'OWNER' }, select: { user: { select: {
          id: true, status: true, emailVerifiedAt: true, deletionScheduledAt: true, notificationPrefsJson: true,
        } } } },
        clips: { where: { executionStatus: 'COMPLETED' }, take: 1, select: { id: true } },
        channelVideos: { take: 1, select: { id: true } },
        conversionEvents: { where: { eventName: 'CLIP_PREVIEW_PLAYED' }, take: 1, select: { id: true } },
      },
    });
    if (!rows.length) break;
    after = rows[rows.length - 1]!.id;
    const ids = rows.map(w => w.id);
    const [events, channels, failures] = await Promise.all([
      prisma.conversionEvent.groupBy({ by: ['workspaceId', 'eventName'],
        where: { workspaceId: { in: ids }, createdAt: { gte: recent } }, _max: { createdAt: true }, _count: true }),
      prisma.channelVideo.groupBy({ by: ['workspaceId', 'creatorId'],
        where: { workspaceId: { in: ids }, requestedAt: { gte: recent } }, _count: true }),
      prisma.clipJob.findMany({ where: { workspaceId: { in: ids }, executionStatus: 'FAILED' },
        distinct: ['workspaceId'], select: { workspaceId: true } }),
    ]);
    const repeated = new Set(channels.filter(c => c._count >= 2).map(c => c.workspaceId));
    const failedIds = new Set(failures.map(f => f.workspaceId));
    const byWorkspace = new Map<string, Map<string, typeof events[number]>>();
    for (const event of events) {
      if (!event.workspaceId) continue;
      const group = byWorkspace.get(event.workspaceId) ?? new Map<string, typeof event>();
      group.set(event.eventName, event);
      byWorkspace.set(event.workspaceId, group);
    }
    for (const w of rows) {
      workspaces++;
      for (const { user } of w.members) {
        owners.add(user.id);
        if (user.status === 'ACTIVE' && user.emailVerifiedAt && !user.deletionScheduledAt &&
            wantsTips(user.notificationPrefsJson)) eligible.add(user.id);
      }
      const seen = byWorkspace.get(w.id) ?? new Map<string, typeof events[number]>();
      const time = (name: string) => seen.get(name)?._max.createdAt?.getTime() ?? 0;
      const current = !isBillingPeriodExpired(w.periodResetAt, now);
      const plan = planFor(w, now);
      const opened = time('CHECKOUT_STARTED');
      const signals: Signals = {
        ready: !!w.clips.length, submitted: !!w.channelVideos.length, played: !!w.conversionEvents.length,
        failed: failedIds.has(w.id),
        checkout: opened > time('SUBSCRIPTION_ACTIVATED') && now.getTime() - opened >= 3600_000 && now.getTime() - opened <= DAY,
        hd: current && plan.hdClips !== null && w.hdClipsUsed >= plan.hdClips,
        analysis: current && w.analysisSecondsUsed >= plan.monthlyAnalysisHours * 3600,
        near: current && w.monthlyClipLimit > 0 && w.clipsUsedThisPeriod >= w.monthlyClipLimit * 0.8,
        automation: seen.has('AUTOMATION_ATTEMPTED') || seen.has('SCHEDULING_ATTEMPTED'), repeated: repeated.has(w.id),
        downloads: seen.get('CLIP_DOWNLOADED')?._count ?? 0,
        inactive: w.createdAt < recent && !['CLIP_DOWNLOADED', 'CLIP_PREVIEW_PLAYED', 'REPLAY_SUBMITTED'].some(k => seen.has(k)),
      };
      const segment = classify(signals);
      if (intentScore(signals) >= 60) highIntent++;
      totals.set(segment, (totals.get(segment) ?? 0) + 1);
    }
    if (rows.length < 100) break;
  }
  return { workspaces, highIntent, owners: owners.size, eligible: eligible.size, segments: Object.fromEntries(totals) };
}
