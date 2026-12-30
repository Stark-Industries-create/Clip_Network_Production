import type { PrismaClient } from '@prisma/client';

const day = 86400_000;
export async function campaignResults(prisma: PrismaClient, now = new Date()) {
  const from = new Date(+now - 30 * day);
  const rows = await prisma.lifecycleEmail.findMany({
    where: { key: { startsWith: 'growth-v1:' }, status: { in: ['ACCEPTED', 'HOLDOUT'] }, sentAt: { gte: from, lte: now } },
    select: { key: true, status: true, workspaceId: true, sentAt: true }, orderBy: [{ sentAt: 'asc' }, { id: 'asc' }],
  });
  const assignments = new Map<string, typeof rows[number]>();
  const mixed = new Set<string>();
  for (const row of rows) {
    if (!row.workspaceId) continue;
    const first = assignments.get(row.workspaceId);
    if (!first) assignments.set(row.workspaceId, row);
    else if (first.status !== row.status) mixed.add(row.workspaceId);
  }
  // Owners are randomized individually. A shared workspace can have both types of owner.
  for (const id of mixed) assignments.delete(id);
  const counts = () => ({ assigned: 0, converted: 0 });
  const cohort = (key: string) => ({ key, offer: counts(), holdout: counts(), pending: 0 });
  const groups = new Map<string, ReturnType<typeof cohort>>();
  const result = { offer: counts(), holdout: counts(), mixed: mixed.size, cohorts: [] as ReturnType<typeof cohort>[] };
  if (!assignments.size) return result;
  const payments = await prisma.conversionEvent.findMany({
    where: { eventName: 'SUBSCRIPTION_ACTIVATED', createdAt: { gte: from, lte: now } },
    select: { workspaceId: true, createdAt: true },
  });
  const converted = new Set<string>();
  for (const event of payments) {
    if (!event.workspaceId) continue;
    const row = assignments.get(event.workspaceId);
    if (row && event.createdAt >= row.sentAt && +event.createdAt - +row.sentAt <= 14 * day) converted.add(event.workspaceId);
  }
  for (const [id, row] of assignments) {
    const side = row.status === 'HOLDOUT' ? 'holdout' : 'offer';
    const arm = result[side];
    arm.assigned++;
    if (converted.has(id)) arm.converted++;
    const key = row.key.slice('growth-v1:'.length);
    const group = groups.get(key) ?? cohort(key);
    groups.set(key, group);
    if (+now - +row.sentAt < 14 * day) group.pending++;
    else {
      group[side].assigned++;
      if (converted.has(id)) group[side].converted++;
    }
  }
  result.cohorts = [...groups.values()].sort((a, b) => a.key.localeCompare(b.key));
  return result;
}

export async function trialResults(prisma: PrismaClient, now = new Date()) {
  const since = new Date(+now - 30 * day);
  const trials = await prisma.automationTrial.findMany({
    where: { startedAt: { gte: since, lte: now } },
    select: { workspaceId: true, startedAt: true, stoppedAt: true, clipsUsed: true },
  });
  const paid = new Set<string>();
  const starts = new Map(trials.map(t => [t.workspaceId, +t.startedAt]));
  if (trials.length) {
    const events = await prisma.conversionEvent.findMany({
      where: { eventName: 'SUBSCRIPTION_ACTIVATED', createdAt: { gte: since, lte: now } },
      select: { workspaceId: true, createdAt: true },
    });
    for (const event of events) {
      if (!event.workspaceId) continue;
      const start = starts.get(event.workspaceId);
      if (start !== undefined && +event.createdAt >= start && +event.createdAt <= start + 14 * day) {
        paid.add(event.workspaceId);
      }
    }
  }
  const mature = trials.filter(t => +now - +t.startedAt >= 14 * day);
  return { started: trials.length, used: trials.filter(t => t.clipsUsed > 0).length,
    stopped: trials.filter(t => t.stoppedAt && t.stoppedAt <= now).length,
    mature: mature.length, converted: mature.filter(t => paid.has(t.workspaceId)).length };
}

function rate(key: string) {
  const raw = process.env[key]?.trim();
  const n = Number(raw);
  return raw && Number.isFinite(n) && n >= 0 ? n : null;
}

/** Latest scan per recording and completed master jobs only. Missing rates must never imply free compute. */
export async function processingCosts(prisma: PrismaClient, now = new Date()) {
  const since = new Date(+now - day);
  const [videos, clips] = await Promise.all([
    prisma.channelVideo.findMany({ where: { analysisFinishedAt: { gte: since, lte: now } }, orderBy: { analysisFinishedAt: 'desc' },
      select: { analysisCostJson: true, analysisMs: true }, take: 10001 }),
    prisma.clipJob.aggregate({ where: { executionStatus: 'COMPLETED', completedAt: { gte: since, lte: now } },
      _count: true, _sum: { durationMs: true }, _min: { durationMs: true } }),
  ]);
  let cacheHits = 0;
  let workerMs = clips._sum.durationMs ?? 0;
  let hostedSeconds = 0;
  let incomplete = videos.length > 10000 || (clips._min.durationMs !== null && clips._min.durationMs <= 0);
  for (const video of videos.slice(0, 10000)) {
    try {
      const cost = JSON.parse(video.analysisCostJson);
      if (cost.cacheHit) { cacheHits++; continue; }
      if (video.analysisMs == null || !Number.isFinite(cost.hostedAsrSec)) incomplete = true;
      workerMs += video.analysisMs ?? 0;
      if (Number.isFinite(cost.hostedAsrSec)) hostedSeconds += cost.hostedAsrSec;
    } catch { incomplete = true; }
  }
  const worker = rate('WORKER_SLOT_USD_PER_HOUR');
  const speech = rate('HOSTED_ASR_USD_PER_HOUR');
  const computeUsd = incomplete || worker === null || speech === null ? null :
    workerMs / 3600000 * worker + hostedSeconds / 3600 * speech;
  return { scans: Math.min(videos.length, 10000), cacheHits, clips: clips._count, incomplete,
    slotHours: workerMs / 3600000, hostedHours: hostedSeconds / 3600,
    perClip: computeUsd !== null && clips._count ? computeUsd / clips._count : null };
}
