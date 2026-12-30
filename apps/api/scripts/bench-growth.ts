/** Offline benchmark. Creates an isolated SQLite database and injects requests without starting a listener. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { generateOpaqueToken, sha256Hex } from '../src/auth.js';
import { prismaClientFor } from '../src/db.js';
import { buildServer } from '../src/server.js';
import { growthBaseline } from '../src/services/growth-counters.js';
import { growthReport } from '../src/services/growth-segments.js';
import { previewGrowthCampaigns } from '../src/services/lifecycle-emails.js';
import { percentile } from '../src/services/stage-stats.js';

process.env.NODE_ENV = 'test';
process.env.GROWTH_BEHAVIORAL_OFFERS = 'true';
process.env.GROWTH_AUTOMATION_TRIAL = 'false';
const dir = mkdtempSync(join(tmpdir(), 'cn-growth-'));
const file = join(dir, 'test.db');
const url = 'file:' + file.replaceAll('\\', '/');
const size = Number(process.argv[2] ?? 500);
if (![500, 1000, 5000, 10000].includes(size)) throw Error('Choose 500, 1000, 5000 or 10000 workspaces');
const db = new DatabaseSync(file);
try {
  db.exec(execFileSync(process.execPath, [createRequire(import.meta.url).resolve('prisma/build/index.js'),
    'migrate', 'diff', '--from-empty', '--to-schema', 'prisma/schema.prisma', '--script'],
    { encoding: 'utf8', env: { ...process.env, DATABASE_URL: url } }));
} finally { db.close(); }
const prisma = prismaClientFor(url);
const app = buildServer(prisma);
try {
  const tokens = Array.from({ length: size }, () => generateOpaqueToken());
  const now = new Date();
  for (let start = 0; start < size; start += 100) {
    const ids = Array.from({ length: 100 }, (_, i) => String(start + i));
    await prisma.workspace.createMany({ data: ids.map(id => ({ id, name: id, slug: 'test-' + id })) });
    await prisma.user.createMany({ data: ids.map(id => ({ id, name: id, email: id + '@fixture.test', passwordHash: 'unused', emailVerifiedAt: now })) });
    await prisma.workspaceMember.createMany({ data: ids.map(id => ({ userId: id, workspaceId: id, role: 'OWNER' })) });
    await prisma.session.createMany({ data: ids.map(id => ({ userId: id, tokenHash: sha256Hex(tokens[+id]!), expiresAt: new Date(+now + 3600000) })) });
    await prisma.conversionEvent.createMany({ data: ids.filter(id => +id % 5 === 0).map(workspaceId => ({
      workspaceId, eventName: 'CHECKOUT_STARTED', createdAt: new Date(+now - 7200000),
    })) });
  }
  const started = performance.now();
  const report = await growthReport(prisma, now);
  if (report.workspaces !== size || report.eligible !== size || report.segments['Checkout unfinished'] !== size / 5) {
    throw Error('Audience counts disagree with fixtures');
  }
  console.log(JSON.stringify({ size, segmentMs: Math.round(performance.now() - started), segments: report.segments }));
  await app.ready();
  for (const concurrency of [10, 25, 50, 100, 200]) {
    const durations: number[] = [];
    let next = 0;
    const start = performance.now();
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (next < 500) {
        const i = next++;
        const begin = performance.now();
        const res = await app.inject({ method: 'GET', url: '/api/v1/billing/offer',
          headers: { authorization: 'Bearer ' + tokens[i] } });
        if (res.statusCode !== 200 || res.json().data !== null) throw Error('Unexpected offer response: ' + res.statusCode);
        durations.push(Math.round(performance.now() - begin));
      }
    }));
    durations.sort((a,b) => a-b);
    console.log(JSON.stringify({ concurrency, requests: durations.length, totalMs: Math.round(performance.now() - start),
      p50: percentile(durations, 50), p95: percentile(durations, 95) }));
  }
  for (let start = 0; start < size; start += 100) {
    const ids = Array.from({ length: 100 }, (_, i) => String(start + i));
    await prisma.creatorAccount.createMany({ data: ids.map(id => ({ id, workspaceId: id, handle: id,
      displayName: id, channelUrl: 'https://fixture.test/' + id, platform: 'YOUTUBE' })) });
    await prisma.clipJob.createMany({ data: ids.map(id => ({ workspaceId: id, creatorId: id,
      sourceUrl: 'https://fixture.test/' + id, title: id, startSec: 0, endSec: 20, durationSec: 20,
      transcript: '', layout: 'AUTO', captionStyle: '', assScript: '', executionStatus: 'COMPLETED',
      compliancePassed: true, complianceScore: 100, complianceReportJson: '{}',
      completedAt: new Date(+now - 3 * 3600000) })) });
  }
  const baselineStart = performance.now();
  const baseline = await growthBaseline(prisma, now);
  console.log(JSON.stringify({ baselineMs: Math.round(performance.now() - baselineStart), truncated: baseline.truncated }));
  const previewStart = performance.now();
  const preview = await previewGrowthCampaigns(prisma, now);
  const row = preview.rows.find(r => r.key === 'unwatched')!;
  if (row.offer + row.holdout !== size * 0.8 || await prisma.lifecycleEmail.count()) {
    throw Error('Preview should exclude recent checkouts and write no claims');
  }
  console.log(JSON.stringify({ previewMs: Math.round(performance.now() - previewStart),
    offer: row.offer, holdout: row.holdout }));
} finally {
  await app.close();
  await prisma.$disconnect();
  rmSync(dir, { recursive: true, force: true });
}
