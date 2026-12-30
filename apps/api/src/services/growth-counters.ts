import type { PrismaClient } from '@prisma/client';

const pages = ['/', '/pricing', '/features', '/product', '/register', '/docs', '/terms', '/refunds', '/privacy', '/guides', '/about', '/waitlist', '/moment-finder', '/clipping-pay-calculator',
  '/twitch-clip-maker',
  '/kick-clips-to-tiktok',
  '/youtube-live-clips',
  '/clipping-agency-software',
  '/clipping-campaigns',
  '/auto-post-clips',
  '/ai-clipping-tool',
  '/free-clipping-tool',
  '/auto-clipper',
  '/vs-opusclip',
  '/vizard-alternative',
  '/live-clipping',
  '/klap-alternative',
  '/submagic-alternative',
  '/youtube-clip-maker',
  '/kick-vod-clipper',
  '/opus-clip-alternative',
  '/eklipse-alternative',
  '/reap-alternative'];
const emails = ['digest', 'checkout', 'growth', 'winback', 'nudge'];
const day = 86400000;

export async function countVisit(db: PrismaClient, input: unknown, now = new Date()) {
  const { kind, bucket } = (input ?? {}) as Record<string, unknown>;
  if (typeof bucket !== 'string' || (kind !== 'page' && kind !== 'email') ||
      !(kind === 'page' ? pages : emails).includes(bucket)) return false;
  const key = { day: now.toISOString().slice(0, 10), kind, bucket };
  await db.growthCounter.upsert({ where: { day_kind_bucket: key }, create: { ...key, hits: 1 }, update: { hits: { increment: 1 } } });
  return true;
}

export async function growthBaseline(db: PrismaClient, now = new Date()) {
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 29));
  const [hits, sources, rows] = await Promise.all([
    db.growthCounter.groupBy({ by: ['kind', 'bucket'], where: { day: { gte: since.toISOString().slice(0, 10) } }, _sum: { hits: true } }),
    db.user.groupBy({ by: ['signupSource'], where: { createdAt: { gte: since } }, _count: true }),
    db.workspace.findMany({ where: { createdAt: { gte: since } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 2001,
      select: { createdAt: true, referredByWorkspaceId: true, referralRewardedAt: true,
        clips: { where: { completedAt: { not: null } }, orderBy: { completedAt: 'asc' }, take: 1, select: { completedAt: true } },
        conversionEvents: { where: { eventName: 'MONITORING_ENABLED' }, orderBy: { createdAt: 'asc' }, take: 1, select: { createdAt: true } } } }),
  ]);
  const sample = rows.slice(0, 2000);
  const mature = sample.filter(w => +now - +w.createdAt >= 7 * day);
  const times = sample.flatMap(w => w.clips[0]?.completedAt ? [(+w.clips[0].completedAt - +w.createdAt) / 60000] : [])
    .filter(value => value >= 0).sort((x, y) => x - y);
  const count = (kind: string, bucket: string) => hits.find(h => h.kind === kind && h.bucket === bucket)?._sum.hits ?? 0;
  const signups = new Map<string, number>();
  for (const row of sources) {
    const path = row.signupSource?.split(/[?#]/)[0] ?? '';
    const bucket = pages.find(p => path === p || (p !== '/' && path.startsWith(p + '/'))) ?? 'Other / unknown';
    signups.set(bucket, (signups.get(bucket) ?? 0) + row._count);
  }
  return {
    pages: [...pages, 'Other / unknown'].map(path => ({ path, visits: count('page', path), signups: signups.get(path) ?? 0 }))
      .filter(row => row.visits || row.signups),
    emails: emails.map(key => ({ key, clicks: count('email', key) })),
    truncated: rows.length > sample.length, mature: mature.length,
    monitored: mature.filter(w => w.conversionEvents[0] && w.conversionEvents[0].createdAt >= w.createdAt && +w.conversionEvents[0].createdAt - +w.createdAt <= 7 * day).length,
    invited: sample.filter(w => w.referredByWorkspaceId).length, rewarded: sample.filter(w => w.referralRewardedAt).length,
    medianMinutes: times.length ? Math.round(((times[Math.floor((times.length - 1) / 2)] ?? 0) + (times[Math.floor(times.length / 2)] ?? 0)) / 2) : null,
  };
}
