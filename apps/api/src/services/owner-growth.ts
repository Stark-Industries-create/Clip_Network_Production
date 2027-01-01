import { problemCode, recordingProblem, recoveryAdvice } from './recording-recovery.js';
export { recordingProblem } from './recording-recovery.js';
import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { growthCandidate } from './growth-campaigns.js';
import { creemEnvironment } from '../integrations/creem.js';

export const enabled = (key: string) => process.env['GROWTH_' + key] === 'true';
export const controls = ['FREE_RECOVERY', 'CONTEXTUAL_OFFERS'] as const;
type Control = typeof controls[number];
export const pauseKey = (name: Control) => 'pilot.pause.' + name;
export function approved(name: Control) {
  const percent = Number(process.env['GROWTH_PILOT_PERCENT']);
  return enabled(name) && Number.isInteger(percent) && percent > 0 && percent <= 100 &&
    (name !== 'CONTEXTUAL_OFFERS' || enabled('BEHAVIORAL_OFFERS'));
}
export async function running(db: PrismaClient, name: Control) {
  if (!approved(name)) return false;
  try {
    return !await db.platformSetting.findUnique({ where: { key: pauseKey(name) }, select: { key: true } });
  } catch { return false; }
}
const day = 86400000;

export function inPilot(owner: string) {
  const percent = Number(process.env['GROWTH_PILOT_PERCENT'] ?? 0);
  return Number.isInteger(percent) && percent > 0 && percent <= 100 &&
    createHash('sha256').update('activation-v1:' + owner).digest().readUInt32BE(0) % 100 < percent;
}

export async function eligibleOwner(db: Pick<PrismaClient, 'workspace' | 'conversionEvent'>, workspaceId: string, userId: string) {
  return inPilot(userId) && cleanOwner(db, workspaceId, userId);
}

export async function cleanOwner(db: Pick<PrismaClient, 'workspace' | 'conversionEvent'>, workspaceId: string, userId: string) {
  if (enabled('NEW_FREE_HD') && await db.conversionEvent.findUnique({ where: { id: 'hd-v1-' + workspaceId } })) return false;
  const clean = { planTier: 'FREE', subscriptionStatus: 'ACTIVE', deletionScheduledAt: null,
    billingSubscriptionId: null, billingEventAt: null, billingCustomerId: null, invoices: { none: {} },
    conversionEvents: { none: { OR: [
      { eventName: 'SUBSCRIPTION_ACTIVATED' },
      { eventName: 'CHECKOUT_STARTED', createdAt: { gte: new Date(Date.now() - day) } },
    ] } } };
  return !!await db.workspace.findFirst({ where: { id: workspaceId, ...clean, members: {
    none: { role: 'OWNER', userId: { not: userId } },
    some: { userId, role: 'OWNER', user: { status: 'ACTIVE', systemRole: 'USER', deletionScheduledAt: null,
      memberships: { every: { workspace: clean } } } },
  } }, select: { id: true } });
}

export function recovery(status: string, hold: string | null, failures: number) {
  if (hold) return { headline: 'Check your remaining allowance', label: 'Review recording' };
  if (status === 'MOMENTS_READY') return { headline: 'Your moments are ready', label: 'Pick a moment' };
  if (status === 'SKIPPED') return { headline: 'Check recording access or try an upload', label: 'Review sources' };
  if (failures) return { headline: 'Check the next attempt for your recording', label: 'See progress' };
  return { headline: 'Follow your recording', label: 'See progress' };
}

export async function ownerAction(db: PrismaClient, workspaceId: string, userId: string, now = new Date()) {
  const recover = await running(db, 'FREE_RECOVERY');
  if (!recover && !enabled('STARTER_PREVIEW')) return null;
  if (!await eligibleOwner(db, workspaceId, userId)) return null;
  const clips = await db.clipJob.findMany({ where: { workspaceId, executionStatus: 'COMPLETED', archivedAt: null,
    outputMp4Path: { not: null } }, orderBy: { completedAt: 'desc' }, take: 12,
    select: { id: true, title: true, sourceVideoId: true, completedAt: true, highlight: { select: { totalScore: true } } } });
  const dismissed = async (subject: string) => db.conversionEvent.findFirst({
    where: { workspaceId, eventName: 'RECOVERY_DISMISSED', createdAt: { gte: new Date(+now - 7 * day) },
      metadataJson: { contains: JSON.stringify({subject}).slice(1,-1) } }, select: { id: true },
  });
  if (!clips.length && recover) {
    const v = await db.channelVideo.findFirst({ where: { workspaceId, requestedAt: { not: null } },
      orderBy: { requestedAt: 'desc' }, select: { id: true, detectionStatus: true, planHold: true, automationFailures: true, automationError: true, nextAutomationAttemptAt: true } });
    if (!v) return null; // The existing paste/upload hero owns the empty state.
    if (await dismissed(v.id)) return null;
    if (!v.planHold && v.detectionStatus === 'SKIPPED') {
      const problem = recordingProblem(v.automationError);
      return { kind: 'recover', subject: v.id, headline: problem, ...recoveryAdvice(problemCode(v.automationError ?? '')) };
    }
    if (!v.planHold && v.nextAutomationAttemptAt && v.automationFailures)
      return { kind: 'recover', subject: v.id, headline: 'Your recording is queued for another attempt',
        label: 'See progress', href: '/sources', message: 'Keep this recording. You do not need to submit it again.' };
    return { kind: 'recover', subject: v.id, ...recovery(v.detectionStatus, v.planHold, v.automationFailures),
      href: v.detectionStatus === 'MOMENTS_READY' ? '/clips/new/video/' + v.id : '/sources',
      message: v.planHold === 'RECORDING_LENGTH' ? 'Choose a shorter section or upload a shorter recording.'
        : v.planHold ? 'Check the remaining clips and analysis time for this month before starting another run.'
        : v.detectionStatus === 'MOMENTS_READY' ? 'Review the highest ranked moment and choose one to turn into a clip.'
        : 'Open your existing recording before starting another upload.' };
  }
  const events = await db.conversionEvent.findMany({ where: { workspaceId,
    eventName: { in: ['CLIP_DOWNLOADED','CLIP_PREVIEW_PLAYED'] } }, orderBy: { createdAt: 'desc' }, take: 250 });
  const seen = new Set<string>();
  const downloaded = new Set<string>();
  for (const e of events) {
    try {
      const data = JSON.parse(e.metadataJson);
      if (data.clipId) seen.add(data.clipId);
      if (data.clipId && e.eventName === 'CLIP_DOWNLOADED') downloaded.add(data.clipId);
      if (data.sourceVideoId) seen.add(data.sourceVideoId);
    } catch { continue; }
  }
  const ranked = [...clips].sort((a,b) => (b.highlight?.totalScore ?? 0) - (a.highlight?.totalScore ?? 0));
  const clip = ranked.find(c => c.completedAt && +c.completedAt >= +now - 14 * day &&
    !seen.has(c.id) && !seen.has(c.sourceVideoId ?? ''));
  if (clip && recover && !await dismissed(clip.sourceVideoId ?? clip.id))
    return { kind: 'recover', subject: clip.sourceVideoId ?? clip.id, headline: 'Your clip is ready to review',
    clip: { id: clip.id, title: clip.title }, next: ranked.find(c => clip.sourceVideoId && c.id !== clip.id && c.sourceVideoId === clip.sourceVideoId && !seen.has(c.id))?.id,
    message: 'Check the captions and framing before you export.', label: 'Open clip', href: '/clips/' + clip.id };
  if (recover && !clip && events.some(e => e.eventName === 'CLIP_PREVIEW_PLAYED' || e.eventName === 'CLIP_DOWNLOADED')) {
    const resume = ranked.find(c => c.completedAt && +c.completedAt >= +now - 14 * day && !downloaded.has(c.id));
    if (resume && !await dismissed(resume.sourceVideoId ?? resume.id)) {
      return { kind: 'recover', subject: resume.sourceVideoId ?? resume.id, headline: downloaded.size ? 'Another clip to review' : 'Continue your preview',
        clip: { id: resume.id, title: resume.title },
        next: ranked.find(c => resume.sourceVideoId && c.id !== resume.id && c.sourceVideoId === resume.sourceVideoId && !downloaded.has(c.id))?.id,
        label: 'Open clip', href: '/clips/' + resume.id,
        message: 'Play the clip or open it to adjust the edit.' };
    }
  }
  if (!enabled('STARTER_PREVIEW') || creemEnvironment() !== 'test' || process.env['NODE_ENV'] === 'production') return null;
  if (await db.conversionEvent.findUnique({ where: { id: 'starter-preview-v1-' + userId } })) return null;
  if (await db.conversionEvent.findFirst({ where: { workspaceId, eventName: 'UPGRADE_OFFER_DISMISSED',
    createdAt: { gte: new Date(+now - 7 * day) } } })) return null;
  if (!await db.user.count({ where: { id: userId, emailVerifiedAt: { not: null } } }) ||
      await db.automationTrial.count({ where: { workspaceId, stoppedAt: null, expiresAt: { gt: now } } })) return null;
  const signal = await growthCandidate(db, workspaceId, userId, now, true);
  if (!signal || signal === 'unwatched') return null;
  if (signal === 'channel' && !events.some(e => e.eventName === 'CLIP_DOWNLOADED')) return null;
  // Give the standard offer a full day before showing a test discount.
  if (!await db.conversionEvent.findFirst({ where: { workspaceId, eventName: 'UPGRADE_OFFER_SHOWN',
    createdAt: { gte: new Date(+now - 30 * day), lte: new Date(+now - day) } }, select: { id: true } })) return null;
  const interval = process.env['GROWTH_PROMO_INTERVAL'];
  if (interval !== 'month' && interval !== 'year') return null;
  const annual = interval === 'year';
  if (!process.env[annual ? 'GROWTH_TEST_YEAR_CODE' : 'GROWTH_TEST_MONTH_CODE']) return null;
  return { kind: 'starter-preview', headline: 'Starter · Test checkout', label: 'Review test checkout',
    message: annual ? '$180 today for 12 months ($15/month equivalent). Renews at $180 yearly until canceled. Taxes may apply.'
      : '$15 for the first month. Renews at $29 monthly until canceled. Taxes may apply.',
    interval: annual ? 'year' : 'month' };
}

// One invitation per owner per UTC month. The download itself must never depend on this.
export async function lastHdOffer(db: PrismaClient, workspaceId: string, userId: string, clipId: string, now = new Date(), repeat = false) {
  if (!await running(db, 'CONTEXTUAL_OFFERS') || !await eligibleOwner(db, workspaceId, userId)) return false;
  const since = new Date(+now - 7 * day);
  if (!await db.clipJob.findFirst({ where: { id: clipId, workspaceId, archivedAt: null,
    executionStatus: 'COMPLETED', ...(repeat ? {} : { hdAt: { gte: new Date(+now - 5 * 60_000), lte: now } }) }, select: { id: true } })) return false;
  if (await db.conversionEvent.findFirst({ where: { workspaceId, createdAt: { gte: since },
    eventName: { in: ['UPGRADE_OFFER_DISMISSED','UPGRADE_OFFER_SHOWN','CHECKOUT_STARTED'] } } })) return false;
  if (await db.automationTrial.findFirst({ where: { workspaceId, stoppedAt: null, expiresAt: { gt: now } } })) return false;
  if (repeat) {
    const events = await db.conversionEvent.findMany({ where: { workspaceId, eventName: 'CLIP_DOWNLOADED',
      createdAt: { gte: new Date(+now - 30 * day) } }, orderBy: { createdAt: 'desc' }, take: 100, select: { metadataJson: true } });
    const previous = new Set<string>();
    for (const event of events) {
      try {
        const data = JSON.parse(event.metadataJson);
        if (data.userId === userId && typeof data.clipId === 'string') previous.add(data.clipId);
      } catch { continue; }
    }
    if (!previous.has(clipId) || previous.size < 2) return false;
  } else {
    const { hdStanding } = await import('./hd-clips.js');
    if ((await hdStanding(db, workspaceId, now)).left !== 0) return false;
  }
  const claim = await db.conversionEvent.createMany({ data: [{ id: 'last-hd-' + userId + '-' + now.toISOString().slice(0,7),
    workspaceId, eventName: 'DOWNLOAD_PROMPT_RESERVED' }] }).catch(() => null);
  return claim?.count === 1;
}

export async function canPilotTrial(db: PrismaClient, workspaceId: string, userId: string) {
  if (!await eligibleOwner(db, workspaceId, userId) || await db.automationTrial.count() >= 20) return false;
  if (await db.conversionEvent.findUnique({ where: { id: 'trial-v1-' + userId } })) return false;
  // Never admit additional trial load while paid renders are waiting.
  if (await db.clipJob.findFirst({ where: { executionStatus: 'QUEUED', archivedAt: null,
    workspace: { planTier: { not: 'FREE' } } }, select: { id: true } })) return false;
  return !!await db.conversionEvent.findFirst({ where: { workspaceId, eventName: 'CLIP_DOWNLOADED',
    createdAt: { gte: new Date(Date.now() - 14 * day) } }, select: { id: true } });
}

// Compare the observed usage threshold with future visits, not the newest render.
// Keep this clock separate from lifecycle campaigns and their delivery history.
export async function contextualLimit(db: PrismaClient, workspaceId: string, userId: string, now = new Date()) {
  if (!await running(db, 'CONTEXTUAL_OFFERS') || !await eligibleOwner(db, workspaceId, userId)) return null;
  const w = await db.workspace.findUnique({ where: { id: workspaceId }, select: {
    monthlyClipLimit: true, clipsUsedThisPeriod: true, periodResetAt: true, analysisSecondsUsed: true,
    hdClipsUsed: true, createdAt: true, planTier: true,
    clips: { where: { executionStatus: 'COMPLETED', archivedAt: null, completedAt: { gte: new Date(+now - 14 * day) } },
      select: { id: true }, take: 1 },
  } });
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  if (!w?.clips.length || +w.periodResetAt < start) return null;
  const { planFor } = await import('@clip-network/shared');
  const plan = planFor(w, now);
  if (plan.id !== 'FREE') return null;
  const kind = w.monthlyClipLimit > 0 && w.clipsUsedThisPeriod >= w.monthlyClipLimit ? 'limit'
    : w.analysisSecondsUsed >= plan.monthlyAnalysisHours * 3600 ? 'analysis'
    : plan.hdClips !== null && w.hdClipsUsed >= plan.hdClips ? 'hd' : null;
  if (!kind) return null;
  const id = 'observed-' + workspaceId + '-' + start + '-' + kind;
  const hit = await db.conversionEvent.upsert({ where: { id }, update: {}, create: {
    id, workspaceId, eventName: 'ALLOWANCE_OBSERVED', createdAt: now, metadataJson: JSON.stringify({ kind }),
  } });
  const hours = kind === 'hd' ? 6 : 1;
  if (+now - +hit.createdAt < hours * 3600000) return null;
  // Respect existing contact frequency and checkout suppression before offering again.
  const contacts = await db.lifecycleEmail.findMany({ where: { userId, sentAt: { gte: new Date(+now - 7 * day) },
    OR: [{ status: 'ACCEPTED' }, { status: 'PROCESSING', retryAt: { gt: now } }] },
    select: { sentAt: true }, orderBy: { sentAt: 'desc' }, take: 2 });
  if (contacts.length >= 2 || (contacts[0] && +now - +contacts[0].sentAt < day)) return null;
  const { growthCopy } = await import('./growth-campaigns.js');
  const reset = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0,10);
  const copy = growthCopy[kind];
  return { kind, ...copy, message: copy.message.includes('{reset}') ? copy.message.replace('{reset}', reset + ' UTC')
    : copy.message + ' Your free allowance resets on ' + reset + ' UTC.' };
}
