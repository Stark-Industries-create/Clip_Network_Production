import { problemCode } from './recording-recovery.js';
import type { PrismaClient } from '@prisma/client';
import { cleanOwner, controls, eligibleOwner, inPilot, running } from './owner-growth.js';

const day = 86400_000;
const assignment = 'FREE_DASHBOARD_COHORT';

export async function enroll(db: PrismaClient, workspaceId: string, userId: string) {
  const active = (await Promise.all(controls.map(async name => await running(db, name) ? name : null))).filter(Boolean);
  if (!active.length) return;
  const phase = active.join('+') + '-' + Number(process.env['GROWTH_PILOT_PERCENT']);
  // Freeze the denominator before anyone upgrades. A change in coverage starts another comparison.
  const id = ['activation-v2', phase, userId].join(':');
  if (await db.conversionEvent.findUnique({ where: { id }, select: { id: true } })) return;
  if (!await cleanOwner(db, workspaceId, userId)) return;
  const arm = inPilot(userId) ? 'pilot' : 'control';
  await db.conversionEvent.upsert({ where: { id }, update: {}, create: {
    id, workspaceId, eventName: assignment, metadataJson: JSON.stringify({ phase, arm }),
  } });
}

export async function repeatChannel(db: PrismaClient, workspaceId: string, userId: string) {
  if (!await running(db, 'CONTEXTUAL_OFFERS') || !await eligibleOwner(db, workspaceId, userId)) return false;
  const events = await db.conversionEvent.findMany({ where: { workspaceId, eventName: 'CLIP_DOWNLOADED',
    createdAt: { gte: new Date(Date.now() - 14 * day) } }, select: { metadataJson: true }, take: 250,
    orderBy: { createdAt: 'desc' } });
  const ids = new Set<string>();
  for (const event of events) {
    try {
      const { clipId } = JSON.parse(event.metadataJson);
      if (typeof clipId === 'string' && clipId) ids.add(clipId);
    } catch { continue; }
  }
  if (ids.size < 2) return false;
  const clips = await db.clipJob.findMany({ where: { workspaceId, id: { in: [...ids] }, executionStatus: 'COMPLETED' },
    select: { creatorId: true, sourceVideoId: true } });
  const seen = new Map<string, string>();
  for (const clip of clips) {
    if (!clip.sourceVideoId || !clip.creatorId) continue;
    if (seen.has(clip.creatorId) && seen.get(clip.creatorId) !== clip.sourceVideoId) return true;
    seen.set(clip.creatorId, clip.sourceVideoId);
  }
  return false;
}

type Event = { workspaceId: string | null; createdAt: Date; eventName: string; metadataJson: string };
function counters() {
  return { assigned: 0, shown: 0, dismissed: 0, clicked: 0, played: 0, downloaded: 0, repeat: 0,
    mature: 0, returned: 0, plans: 0, checkout: 0, activated: 0, refunded: 0, activePaid: 0 };
}

export function summarize(rows: Event[], outcomes: Event[], paid: Set<string>, now: Date) {
  const groups = new Map<string, ReturnType<typeof counters>>();
  const byWorkspace = new Map<string, Event[]>();
  for (const event of outcomes) {
    if (!event.workspaceId) continue;
    const list = byWorkspace.get(event.workspaceId) ?? [];
    list.push(event);
    byWorkspace.set(event.workspaceId, list);
  }
  for (const row of rows) {
    if (!row.workspaceId) continue;
    let data;
    try { data = JSON.parse(row.metadataJson); } catch { continue; }
    if (typeof data?.phase !== 'string' || !data.phase || !['control','pilot'].includes(data.arm)) continue;
    const { phase, arm } = data;
    const key = phase + ' / ' + arm;
    const g = groups.get(key) ?? counters();
    groups.set(key, g);
    g.assigned++;
    const events = (byWorkspace.get(row.workspaceId) ?? []).filter(e => e.createdAt >= row.createdAt && e.createdAt <= now);
    const names = new Set(events.map(e => e.eventName));
    for (const [name, field] of [
      ['CLIP_PREVIEW_PLAYED','played'], ['CLIP_DOWNLOADED','downloaded'], ['PLAN_COMPARISON_SHOWN','plans'],
      ['CHECKOUT_STARTED','checkout'], ['SUBSCRIPTION_ACTIVATED','activated'], ['REFUNDED','refunded'],
    ] as const) if (names.has(name)) g[field]++;
    for (const [name, field] of [['SHOWN','shown'],['CLICKED','clicked'],['DISMISSED','dismissed']] as const)
      if (names.has('RECOVERY_' + name) || names.has('UPGRADE_OFFER_' + name)) g[field]++;
    if (names.has('SUBSCRIPTION_ACTIVATED') && paid.has(row.workspaceId)) g.activePaid++;
    const ids = new Set<string>();
    for (const e of events) if (e.eventName === 'CLIP_DOWNLOADED') {
      try { const id = JSON.parse(e.metadataJson).clipId; if (id) ids.add(id); } catch { continue; }
    }
    if (ids.size > 1) g.repeat++;
    if (+now - +row.createdAt >= 7 * day) {
      g.mature++;
      if (events.some(e => +e.createdAt - +row.createdAt >= day && +e.createdAt - +row.createdAt < 7 * day &&
        ['CLIP_DOWNLOADED','REPLAY_SUBMITTED','CLIP_PREVIEW_PLAYED'].includes(e.eventName))) g.returned++;
    }
  }
  return Array.from(groups, ([group, values]) => ({ group, ...values }));
}

export async function activationReport(db: PrismaClient, now = new Date()) {
  const since = new Date(+now - 30 * day);
  const select = { workspaceId: true, eventName: true, metadataJson: true, createdAt: true };
  const rows = await db.conversionEvent.findMany({ where: { eventName: assignment, createdAt: { gte: since } },
    orderBy: { createdAt: 'desc' }, select, take: 5001 });
  const truncated = rows.length > 5000;
  if (truncated) rows.pop();
  const ids = [...new Set(rows.flatMap(r => r.workspaceId ? [r.workspaceId] : []))];
  const outcomes: Event[] = [];
  const paid = new Set<string>();
  const blockers: Record<string, number> = {};
  for (let offset = 0; offset < ids.length; offset += 300) {
    const workspaceId = { in: ids.slice(offset, offset + 300) };
    const createdAt = { gte: since };
    // One current blocker per enrolled workspace. Do not count historical errors after a successful clip.
    const waiting = await db.workspace.findMany({ where: { id: workspaceId, planTier: 'FREE',
      subscriptionStatus: 'ACTIVE', billingSubscriptionId: null, billingCustomerId: null, deletionScheduledAt: null,
      clips: { none: { executionStatus: 'COMPLETED' } } },
      select: { channelVideos: { where: { requestedAt: { not: null } }, orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }],
        take: 1, select: { detectionStatus: true, automationError: true, planHold: true, nextAutomationAttemptAt: true,
          analysisStartedAt: true, automationFailures: true } } } });
    for (const { channelVideos } of waiting) {
      const v = channelVideos[0];
      const key = !v ? 'no recording' : v.planHold ? 'allowance hold' : v.detectionStatus === 'MOMENTS_READY' ? 'pick a moment'
        : v.detectionStatus === 'SKIPPED' ? problemCode(v.automationError ?? '')
        : v.analysisStartedAt ? 'in progress' : v.nextAutomationAttemptAt && v.automationFailures ? 'retry scheduled' : 'pending';
      blockers[key] = (blockers[key] ?? 0) + 1;
    }
    const signals = await db.conversionEvent.findMany({ where: { workspaceId, createdAt, eventName: { in: [
      'RECOVERY_SHOWN','RECOVERY_CLICKED','RECOVERY_DISMISSED','UPGRADE_OFFER_SHOWN','UPGRADE_OFFER_CLICKED',
      'UPGRADE_OFFER_DISMISSED','UPGRADE_FEEDBACK','CLIP_PREVIEW_PLAYED','CLIP_DOWNLOADED','REPLAY_SUBMITTED','PLAN_COMPARISON_SHOWN',
      'CHECKOUT_STARTED','SUBSCRIPTION_ACTIVATED'] } }, select });
    for (const e of signals) outcomes.push(e);
    for (const w of await db.workspace.findMany({ where: { id: workspaceId, planTier: { not: 'FREE' },
      subscriptionStatus: 'ACTIVE', billingSubscriptionId: { not: null } }, select: { id: true } })) paid.add(w.id);
    for (const refund of await db.subscriptionInvoice.findMany({ where: { workspaceId, createdAt, status: 'REFUNDED' },
      select: { workspaceId: true, createdAt: true } })) outcomes.push({ ...refund, eventName: 'REFUNDED', metadataJson: '{}' });
  }
  const feedback = { price: 0, quality: 0, occasional: 0, features: 0, later: 0 };
  for (const e of outcomes) if (e.eventName === 'UPGRADE_FEEDBACK') {
    try {
      const reason = JSON.parse(e.metadataJson).reason;
      if (typeof reason === 'string' && Object.hasOwn(feedback, reason)) feedback[reason as keyof typeof feedback]++;
    } catch { continue; }
  }
  return { truncated, blockers, feedback, groups: summarize(rows, outcomes, paid, now) };
}
