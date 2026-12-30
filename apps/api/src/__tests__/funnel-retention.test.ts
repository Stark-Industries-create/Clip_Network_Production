import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { prismaClientFor } from '../db.js';
import { growthReport } from '../services/growth-segments.js';
import { growthArm, growthCandidate } from '../services/growth-campaigns.js';
import { campaignResults, processingCosts, trialResults } from '../services/growth-results.js';
import { activeTrial, reserveTrial } from '../services/automation-trial.js';
import { scanWorkspaceChannels } from '../engines/editing/channel-monitor.js';
import { flushStageHistory, stageHistory, recordDuration, resetStageSamples } from '../services/queue-metrics.js';
import { buildServer } from '../server.js';
import { ensureCurrentBillingPeriod } from '../billing-period.js';
import { lifecycleLink, paymentReminders } from '../services/lifecycle-emails.js';
import { growthBaseline } from '../services/growth-counters.js';
import { REFERRAL_BONUS, runReferralRewards } from '../services/referrals.js';
import { digestMessage, nextNudge, previewGrowthCampaigns, runLifecycleEmails, weekKey } from '../services/lifecycle-emails.js';

const DB_PATH = join(process.cwd(), 'data', 'test-funnel-retention.db');
const DB_URL = `file:${DB_PATH.replace(/\\/g, '/')}`;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

type SendArgs = [{ to: string; headline: string }];

describe('lifecycle email rules', () => {
  const base = { recordings: 0, clipsReady: 0, watchedChannels: 0, autopilot: false, automation: true };
  it('nudges only while the step is still not done', () => {
    expect(nextNudge({ ...base, ageMs: 30 * 60_000 })).toBeNull();
    expect(nextNudge({ ...base, ageMs: 2 * HOUR })).toBe('nudge-replay');
    expect(nextNudge({ ...base, ageMs: 2 * HOUR, recordings: 1 })).toBeNull();
    expect(nextNudge({ ...base, ageMs: 3 * DAY, recordings: 1, clipsReady: 2 })).toBe('nudge-autoclip');
    expect(nextNudge({ ...base, ageMs: 6 * DAY, recordings: 1, clipsReady: 2, watchedChannels: 1 })).toBe('nudge-autopilot');
    expect(nextNudge({ ...base, ageMs: 6 * DAY, recordings: 1, clipsReady: 2, watchedChannels: 1, autopilot: true })).toBeNull();
    expect(nextNudge({ ...base, ageMs: 20 * DAY })).toBeNull();
    // A plan without automation is never told to switch on what it does not have.
    expect(nextNudge({ ...base, automation: false, ageMs: 3 * DAY, recordings: 1, clipsReady: 2 })).toBe('nudge-starter');
    expect(nextNudge({ ...base, automation: false, ageMs: 6 * DAY, recordings: 1, clipsReady: 2, watchedChannels: 1 })).toBe('nudge-starter');
    expect(nextNudge({ ...base, automation: false, ageMs: 3 * DAY, recordings: 1 })).toBeNull();
  });

  it('writes the weekly summary only for a week with activity', () => {
    expect(digestMessage({ made: 0, approved: 0, posted: 0, waiting: 3, clipsUsed: 4, clipLimit: 10 })).toBeNull();
    expect(digestMessage({ made: 1, approved: 2, posted: 3, waiting: 1, clipsUsed: 4, clipLimit: 10 }))
      .toBe('Last week: 1 clip made, 2 approved, 3 posts published. 1 clip is waiting for your review. 4 of 10 clips used this month.');
    expect(weekKey(new Date('2026-12-16T12:00:00Z'))).toBe('2026-12-14');
    expect(weekKey(new Date('2026-12-14T00:30:00Z'))).toBe('2026-12-14');
  });
});

describe('referrals and lifecycle emails', () => {
  let prisma: PrismaClient;
  let app: ReturnType<typeof buildServer>;
  let referrer: { token: string; workspaceId: string };

  const register = (email: string, cookie?: string) => app.inject({
    method: 'POST', url: '/api/v1/auth/register', headers: cookie ? { cookie } : {},
    payload: { name: email.split('@')[0], email, password: 'Password123', workspaceName: 'Studio', termsAccepted: true },
  });

  beforeAll(async () => {
    vi.stubEnv('PUBLIC_APP_URL', 'https://app.example.test');
    rmSync(DB_PATH, { force: true });
    const prismaCli = createRequire(import.meta.url).resolve('prisma/build/index.js');
    const schema = fileURLToPath(new URL('../../prisma/schema.prisma', import.meta.url));
    const sql = execFileSync(process.execPath, [prismaCli, 'migrate', 'diff', '--from-empty', '--to-schema', schema, '--script'],
      { encoding: 'utf8', env: { ...process.env, DATABASE_URL: DB_URL } });
    mkdirSync(dirname(DB_PATH), { recursive: true });
    const database = new DatabaseSync(DB_PATH);
    try { database.exec(sql); } finally { database.close(); }
    prisma = prismaClientFor(DB_URL);
    await prisma.$connect();
    app = buildServer(prisma);
    await app.ready();
    const first = await register('inviter@funnel.test');
    referrer = { token: first.json().data.token, workspaceId: first.json().data.workspace.id };
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await app?.close();
    await prisma?.$disconnect();
    rmSync(DB_PATH, { force: true });
  });

  it('gives a workspace an invite link and links sign-ups that used it', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/referrals', headers: { authorization: `Bearer ${referrer.token}` } });
    expect(res.statusCode).toBe(200);
    const { code, link, joined } = res.json().data;
    expect(code).toMatch(/^[A-Z2-9]{8}$/);
    expect(link).toContain(`?ref=${code}`);
    expect(joined).toBe(0);

    const cookie = `cn_src=${encodeURIComponent(JSON.stringify({ p: '/', i: code }))}`;
    const invited = await register('invited@funnel.test', cookie);
    expect(invited.statusCode).toBe(201);
    const ws = await prisma.workspace.findUniqueOrThrow({ where: { id: invited.json().data.workspace.id } });
    expect(ws.referredByWorkspaceId).toBe(referrer.workspaceId);
  });

  it('rewards both workspaces once, after the first finished clip, and takes it back at the month reset', async () => {
    const invited = await prisma.workspace.findFirstOrThrow({ where: { referredByWorkspaceId: referrer.workspaceId } });
    expect((await runReferralRewards(prisma)).rewarded).toBe(0);

    const creator = await prisma.creatorAccount.create({ data: {
      workspaceId: invited.id, handle: 'invited', displayName: 'Invited', platform: 'TWITCH', channelUrl: 'https://www.twitch.tv/invited',
    } });
    await prisma.clipJob.create({ data: {
      workspaceId: invited.id, creatorId: creator.id, sourceUrl: 'https://www.twitch.tv/videos/1', title: 'First clip',
      startSec: 0, endSec: 20, durationSec: 20, transcript: 'Hi.', layout: 'CENTER_CROP_9_16', captionStyle: 'HIGH_ENERGY',
      executionStatus: 'COMPLETED', assScript: '', compliancePassed: true, complianceScore: 100, complianceReportJson: '{}',
    } });
    const before = await prisma.workspace.findUniqueOrThrow({ where: { id: referrer.workspaceId } });
    expect((await runReferralRewards(prisma)).rewarded).toBe(1);
    expect(await prisma.notification.count({ where: { workspaceId: referrer.workspaceId, kind: 'REFERRAL_REWARDED', emailStatus: 'SKIPPED' } })).toBe(1);
    expect((await runReferralRewards(prisma)).rewarded).toBe(0);

    const after = await prisma.workspace.findUniqueOrThrow({ where: { id: referrer.workspaceId } });
    expect(after.monthlyClipLimit).toBe(before.monthlyClipLimit + REFERRAL_BONUS);
    expect(after.bonusClips).toBe(REFERRAL_BONUS);
    const invitedAfter = await prisma.workspace.findUniqueOrThrow({ where: { id: invited.id } });
    expect(invitedAfter.bonusClips).toBe(REFERRAL_BONUS);
    expect(invitedAfter.referralRewardedAt).not.toBeNull();

    // A new month: the extra clips go, the plan's own limit stays.
    await prisma.workspace.update({ where: { id: referrer.workspaceId }, data: { periodResetAt: new Date('2020-01-01T00:00:00Z') } });
    await ensureCurrentBillingPeriod(prisma, referrer.workspaceId);
    const reset = await prisma.workspace.findUniqueOrThrow({ where: { id: referrer.workspaceId } });
    expect(reset.monthlyClipLimit).toBe(before.monthlyClipLimit);
    expect(reset.bonusClips).toBe(0);
  });

  it('sends each lifecycle email once, only to verified owners who want tips', async () => {
    const quiet = await register('quiet@funnel.test');
    const userId = quiet.json().data.user.id;
    await prisma.user.update({ where: { id: userId }, data: { emailVerifiedAt: new Date(), createdAt: new Date(Date.now() - 3 * HOUR) } });
    const send = vi.fn(async (..._args: SendArgs) => ({ delivered: true }));
    const to = (email: string) => send.mock.calls.filter((call) => call[0].to === email);
    const now = new Date();

    const result = await runLifecycleEmails(prisma, now, send as never);
    expect(result.nudges).toBeGreaterThanOrEqual(1);
    expect(to('quiet@funnel.test')).toHaveLength(1);
    expect(to('quiet@funnel.test')[0]![0].headline).toBe('Your first clip is one link away');

    send.mockClear();
    await runLifecycleEmails(prisma, now, send as never);
    expect(to('quiet@funnel.test')).toHaveLength(0);

    // Tips turned off: nothing at all.
    const off = await register('notips@funnel.test');
    await prisma.user.update({ where: { id: off.json().data.user.id }, data: {
      emailVerifiedAt: new Date(), createdAt: new Date(Date.now() - 3 * HOUR), notificationPrefsJson: JSON.stringify({ tips: false }),
    } });
    send.mockClear();
    await runLifecycleEmails(prisma, now, send as never);
    expect(to('notips@funnel.test')).toHaveLength(0);
  });

  it('writes once to someone whose checkout ended without a plan, and to nobody else', async () => {
    const send = vi.fn(async (..._args: SendArgs) => ({ delivered: true }));
    const sent = (email: string) => send.mock.calls.map((call) => call[0] as unknown as { to: string; headline: string; actionUrl: string; replyTo?: string })
      .filter((mail) => mail.to === email && mail.headline.includes('has not started yet'));
    const buyer = async (email: string, hoursAgo: number, planTier = 'STARTER') => {
      const { user, workspace } = (await register(email)).json().data;
      await prisma.user.update({ where: { id: user.id }, data: { emailVerifiedAt: new Date() } });
      await prisma.conversionEvent.create({ data: { workspaceId: workspace.id, eventName: 'CHECKOUT_STARTED',
        metadataJson: JSON.stringify({ planTier, interval: 'year' }), createdAt: new Date(Date.now() - hoursAgo * HOUR) } });
      return { userId: user.id as string, workspaceId: workspace.id as string };
    };
    const started = await buyer('started@funnel.test', 3, 'PRO');
    await buyer('justnow@funnel.test', 0.5);
    await buyer('lastweek@funnel.test', 30);
    // Opened it again a few minutes ago: still at it.
    const trying = await buyer('trying@funnel.test', 3);
    await prisma.conversionEvent.create({ data: { workspaceId: trying.workspaceId, eventName: 'CHECKOUT_STARTED', metadataJson: '{"planTier":"STARTER"}' } });
    const paid = await buyer('paid@funnel.test', 3);
    await prisma.workspace.update({ where: { id: paid.workspaceId }, data: { planTier: 'STARTER' } });
    const refunded = await buyer('refunded@funnel.test', 3);
    await prisma.conversionEvent.create({ data: { workspaceId: refunded.workspaceId, eventName: 'SUBSCRIPTION_ACTIVATED', createdAt: new Date(Date.now() - 2 * HOUR) } });
    const quiet = await buyer('checkout-notips@funnel.test', 3);
    await prisma.user.update({ where: { id: quiet.userId }, data: { notificationPrefsJson: JSON.stringify({ tips: false }) } });

    expect((await runLifecycleEmails(prisma, new Date(), send as never)).checkouts).toBe(1);
    expect(sent('started@funnel.test')).toMatchObject([{ headline: 'Your Pro plan has not started yet', replyTo: 'support@clipnetwork.io' }]);
    expect(sent('started@funnel.test')[0]!.actionUrl).toContain(`/settings/billing?checkout=pro&again=1&interval=year&workspace=${started.workspaceId}`);
    for (const email of ['justnow', 'lastweek', 'trying', 'paid', 'refunded', 'checkout-notips']) expect(sent(`${email}@funnel.test`), email).toHaveLength(0);

    // Another try the same day does not bring a second email.
    await prisma.conversionEvent.create({ data: { workspaceId: started.workspaceId, eventName: 'CHECKOUT_STARTED', metadataJson: '{"planTier":"PRO"}', createdAt: new Date(Date.now() - 2 * HOUR) } });
    expect((await runLifecycleEmails(prisma, new Date(), send as never)).checkouts).toBe(0);
  });

  it('retries transient errors with the same provider key and suppresses permanent failures', async () => {
    const now = new Date();
    for (const email of ['retry@funnel.test', 'permanent@funnel.test']) {
      const userId = (await register(email)).json().data.user.id;
      await prisma.user.update({ where: { id: userId }, data: { emailVerifiedAt: now, createdAt: new Date(+now - 3 * HOUR) } });
    }
    const calls: string[] = [];
    const send = vi.fn(async ({ to, idempotencyKey }: { to: string; idempotencyKey: string }) => {
      if (to === 'permanent@funnel.test') return { delivered: false, error: 'Rejected' };
      if (to === 'retry@funnel.test') calls.push(idempotencyKey);
      return { delivered: calls.length > 1 };
    });
    for (const minutes of [0, 1, 30, 60]) await runLifecycleEmails(prisma, new Date(+now + minutes * 60000), send as never);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toBeTruthy();
    expect(calls[0]).toBe(calls[1]);
    expect(send.mock.calls.filter(([mail]) => mail.to === 'permanent@funnel.test')).toHaveLength(1);
  });

  it('checks current HD usage, ownership and paid status before a campaign', async () => {
    const now = new Date('2027-02-16T12:00:00Z');
    const workspace = await prisma.workspace.findFirstOrThrow({
      where: { referredByWorkspaceId: referrer.workspaceId }, include: { members: true },
    });
    const user = workspace.members[0]!.userId;
    await prisma.workspace.update({ where: { id: workspace.id }, data: { hdClipsUsed: 3, periodResetAt: now } });
    await prisma.clipJob.updateMany({ where: { workspaceId: workspace.id }, data: { completedAt: new Date(+now - DAY) } });
    expect(await growthCandidate(prisma, workspace.id, user, now)).toBe('hd');
    await prisma.user.update({ where: { id: user }, data: { emailVerifiedAt: now } });
    const before = await prisma.lifecycleEmail.count();
    const preview = await previewGrowthCampaigns(prisma, now);
    const hd = preview.rows.find(row => row.key === 'hd')!;
    expect(hd.offer + hd.holdout).toBe(1);
    expect(await prisma.lifecycleEmail.count()).toBe(before);
    const assignment = { userId: user, workspaceId: workspace.id, key: 'growth-v1:hd', status: 'HOLDOUT', sentAt: now };
    await prisma.lifecycleEmail.create({ data: assignment });
    expect((await previewGrowthCampaigns(prisma, now)).rows.find(row => row.key === 'hd'))
      .toMatchObject({ offer: 0, holdout: 0 });
    await prisma.conversionEvent.create({ data: { workspaceId: workspace.id, eventName: 'SUBSCRIPTION_ACTIVATED',
      createdAt: new Date(+now + HOUR) } });
    expect((await campaignResults(prisma, new Date(+now + DAY))).holdout).toEqual({ assigned: 1, converted: 1 });
    expect((await campaignResults(prisma, new Date(+now + DAY))).cohorts)
      .toMatchObject([{ key: 'hd', pending: 1, holdout: { assigned: 0, converted: 0 } }]);
    expect((await campaignResults(prisma, new Date(+now + 14 * DAY))).cohorts)
      .toMatchObject([{ key: 'hd', pending: 0, holdout: { assigned: 1, converted: 1 } }]);
    await prisma.lifecycleEmail.create({ data: { ...assignment, userId: 'other-owner', status: 'ACCEPTED' } });
    expect(await campaignResults(prisma, new Date(+now + 14 * DAY))).toMatchObject({ mixed: 1, cohorts: [] });
    expect((await processingCosts(prisma, now)).clips).toBeGreaterThanOrEqual(1);
    expect(await growthCandidate(prisma, workspace.id, 'another-owner', now)).toBeNull();
    await prisma.workspace.update({ where: { id: workspace.id }, data: { planTier: 'STARTER' } });
    expect(await growthCandidate(prisma, workspace.id, user, now)).toBeNull();
  });

  it('persists distinct worker samples and classifies every Free workspace once', async () => {
    resetStageSamples();
    recordDuration('render.hd_upload', 20);
    await flushStageHistory(prisma);
    await flushStageHistory(prisma);
    resetStageSamples();
    recordDuration('render.hd_upload', 80);
    await flushStageHistory(prisma);
    expect((await stageHistory(prisma, new Date(0))).stages['render.hd_upload']).toEqual({ n: 2, p50: 20, p95: 80 });
    const report = await growthReport(prisma);
    expect(report.workspaces).toBe(await prisma.workspace.count({ where: { planTier: 'FREE' } }));
    expect(Object.values(report.segments).reduce((a, b) => a + b, 0)).toBe(report.workspaces);
  });

  it('keeps a preview scoped to one channel and enforces both counters without changing billing', async () => {
    const { token, workspace: { id } } = (await register('trial@funnel.test')).json().data;
    const creator = await prisma.creatorAccount.create({ data: {
      workspaceId: id, handle: 'trial', displayName: 'Test', platform: 'TWITCH',
      channelUrl: 'https://www.twitch.tv/trial', watchNewRecordings: false,
    } });
    const creatorId = creator.id;
    const request = (action: string) => app.inject({ method: 'POST', url: '/api/v1/billing/automation-trial',
      headers: { authorization: 'Bearer ' + token }, payload: { action, creatorId } });
    vi.stubEnv('GROWTH_AUTOMATION_TRIAL', 'false');
    expect((await request('start')).statusCode).toBe(400);
    vi.stubEnv('GROWTH_AUTOMATION_TRIAL', 'true');
    try {
      expect((await request('start')).statusCode).toBe(403);
      await prisma.clipJob.create({ data: {
        workspaceId: id, creatorId, sourceUrl: 'https://www.twitch.tv/videos/1', title: 'First clip',
        startSec: 0, endSec: 20, durationSec: 20, transcript: 'Hi.', layout: 'CENTER_CROP_9_16', captionStyle: 'HIGH_ENERGY',
        executionStatus: 'COMPLETED', assScript: '', compliancePassed: true, complianceScore: 100, complianceReportJson: '{}',
      } });
      expect((await request('start')).statusCode).toBe(200);
      expect((await request('start')).statusCode).toBe(409);
      const headers = { authorization: 'Bearer ' + token };
      const offer = () => app.inject({ method: 'GET', url: '/api/v1/billing/offer', headers });
      expect((await offer()).json().data.kind).toBe('trial-active');
      expect((await app.inject({ method: 'POST', url: '/api/v1/billing/offer-event', headers,
        payload: { event: 'CLICKED', placement: 'trial-active' } })).statusCode).toBe(400);
      const trial = await activeTrial(prisma, id);
      expect(await activeTrial(prisma, id, trial!.expiresAt)).toBeNull();
      await scanWorkspaceChannels({ prisma, workspaceId: id, discoverReplays: async () =>
        ['old', 'new'].map((title, i) => ({ title, publishedAt: new Date(+trial!.startedAt + (i ? 1 : -1)),
          externalVideoId: String(i + 1), videoUrl: 'https://www.twitch.tv/videos/' + (i + 1), durationSec: 600 })) });
      expect(await prisma.channelVideo.findMany({ where: { workspaceId: id }, select: { title: true, trialRecording: true } }))
        .toEqual([{ title: 'new', trialRecording: true }]);
      expect(await reserveTrial(prisma, id, 'other', { clip: true })).toBe(false);
      expect(await reserveTrial(prisma, id, creatorId, { seconds: 7200 })).toBe(true);
      expect(await reserveTrial(prisma, id, creatorId, { seconds: 1 })).toBe(false);
      const attempts = await Promise.all(Array.from({ length: 8 }, () => reserveTrial(prisma, id, creatorId, { clip: true })));
      expect(attempts.filter(Boolean)).toHaveLength(5);
      vi.stubEnv('GROWTH_BEHAVIORAL_OFFERS', 'false');
      expect((await offer()).json().data).toBeNull();
      vi.stubEnv('GROWTH_BEHAVIORAL_OFFERS', 'true');
      expect((await offer()).json().data).toMatchObject({ kind: 'trial-ended', label: 'See Starter' });
      expect((await app.inject({ method: 'POST', url: '/api/v1/billing/offer-event', headers,
        payload: { event: 'DISMISSED', placement: 'trial-ended' } })).statusCode).toBe(200);
      expect((await offer()).json().data).toBeNull();
      vi.stubEnv('GROWTH_BEHAVIORAL_OFFERS', 'false');
      expect(await prisma.workspace.findUnique({ where: { id } })).toMatchObject({
        planTier: 'FREE', clipsUsedThisPeriod: 0, analysisSecondsUsed: 0,
      });
      expect((await request('stop')).statusCode).toBe(200);
      expect((await request('stop')).statusCode).toBe(200);
      expect(await prisma.conversionEvent.count({ where: { workspaceId: id, eventName: 'AUTOMATION_TRIAL_STOPPED' } })).toBe(1);
      const start = +trial!.startedAt;
      await prisma.conversionEvent.createMany({ data: [1, 2].map(n => ({ workspaceId: id,
        eventName: 'SUBSCRIPTION_ACTIVATED', createdAt: new Date(start + n * DAY) })) });
      expect(await trialResults(prisma, new Date(start + 3 * DAY)))
        .toEqual({ started: 1, stopped: 1, used: 1, mature: 0, converted: 0 });
      expect(await trialResults(prisma, new Date(start + 14 * DAY)))
        .toEqual({ started: 1, stopped: 1, used: 1, mature: 1, converted: 1 });
      expect((await offer()).json().data).toBeNull();
      expect((await request('start')).statusCode).toBe(409);
    } finally { vi.stubEnv('GROWTH_AUTOMATION_TRIAL', 'false'); }
  });

  it('reaches an unclaimed win-back recipient beyond two full pages of previous recipients', async () => {
    const now = new Date('2026-12-23T08:00:00Z');
    const createdAt = new Date(now.getTime() - 60 * DAY);
    const users = Array.from({ length: 500 }, (_, index) => ({
      id: `inactive-${String(index).padStart(3, '0')}`, email: `inactive-${index}@funnel.test`,
      name: 'Inactive', passwordHash: 'unused', createdAt, emailVerifiedAt: createdAt,
    }));
    await prisma.user.createMany({ data: users });
    await prisma.workspaceMember.createMany({ data: users.map(({ id }) => ({
      userId: id, workspaceId: referrer.workspaceId, role: 'OWNER',
    })) });
    await prisma.lifecycleEmail.createMany({ data: users.slice(0, 499).map(({ id }) => ({ userId: id, key: 'winback' })) });
    const send = vi.fn(async (..._args: SendArgs) => ({ delivered: true }));
    await runLifecycleEmails(prisma, now, send as never);
    await runLifecycleEmails(prisma, now, send as never);
    expect(send.mock.calls.map(([mail]) => mail.to).filter(email => email.startsWith('inactive-')))
      .toEqual(['inactive-499@funnel.test']);
  });

  it('sends approved growth copy once and never contacts the holdout', async () => {
    vi.stubEnv('ENCRYPTION_MASTER_KEY', 'fixture-only');
    vi.stubEnv('GROWTH_APPROVED_CAMPAIGNS', '');
    const now = new Date('2027-03-03T12:00:00Z');
    const ids = Array.from({ length: 100 }, (_, i) => 'campaign-' + i);
    for (const arm of ['offer', 'holdout']) {
      const id = ids.find(value => growthArm(value) === arm)!;
      await prisma.user.create({ data: { id, email: arm + '@campaign.test', name: arm, passwordHash: 'unused',
        createdAt: new Date(+now - 13 * DAY), emailVerifiedAt: now } });
      await prisma.workspace.create({ data: { id, name: id, slug: id, createdAt: new Date(+now - 13 * DAY),
        members: { create: { userId: id, role: 'OWNER' } } } });
      await prisma.creatorAccount.create({ data: { id, workspaceId: id, handle: id, displayName: id,
        platform: 'YOUTUBE', channelUrl: 'https://fixture.test/' + id } });
      await prisma.clipJob.create({ data: { workspaceId: id, creatorId: id, sourceUrl: 'https://fixture.test/' + id,
        title: id, startSec: 0, endSec: 20, durationSec: 20, transcript: '', layout: 'AUTO', captionStyle: '',
        assScript: '', compliancePassed: true, complianceScore: 100, complianceReportJson: '{}',
        // An older job just finished. Its owner is active even after the job creation leaves the win-back window.
        executionStatus: 'COMPLETED', createdAt: new Date(+now - 13 * DAY), completedAt: new Date(+now - 3 * HOUR) } });
    }
    const send = vi.fn(async (..._args: SendArgs) => ({ delivered: true }));
    const recipients = () => send.mock.calls.map(([mail]) => mail.to).filter(email => email.endsWith('@campaign.test'));
    await runLifecycleEmails(prisma, now, send as never);
    expect(recipients()).toEqual([]);
    vi.stubEnv('GROWTH_APPROVED_CAMPAIGNS', 'unwatched');
    await runLifecycleEmails(prisma, now, send as never);
    await runLifecycleEmails(prisma, now, send as never);
    expect(recipients()).toEqual(['offer@campaign.test']);
    const claims = await prisma.lifecycleEmail.findMany({ where: { userId: { in: ids }, key: 'growth-v1:unwatched' } });
    expect(claims.map(row => row.status).sort()).toEqual(['ACCEPTED', 'HOLDOUT']);

    const later = new Date(+now + 2 * DAY);
    await prisma.workspace.updateMany({ where: { id: { in: ids } },
      data: { periodResetAt: now, clipsUsedThisPeriod: 100, monthlyClipLimit: 100 } });
    const preview = (await previewGrowthCampaigns(prisma, later)).rows.find(row => row.key === 'limit');
    expect(preview).toMatchObject({ enabled: false, offer: 1, holdout: 1, message: expect.stringContaining('April 1, 2027') });
    const offer = ids.find(id => growthArm(id) === 'offer')!;
    expect(await growthCandidate(prisma, offer, offer, later)).not.toBe('limit');
    await prisma.workspace.update({ where: { id: offer }, data: { monthlyClipLimit: 120 } });
    expect(await growthCandidate(prisma, offer, offer, later, true)).not.toBe('limit');
    await prisma.workspace.update({ where: { id: offer }, data: { monthlyClipLimit: 100 } });
    vi.stubEnv('GROWTH_APPROVED_CAMPAIGNS', 'limit');
    send.mockClear();
    await runLifecycleEmails(prisma, later, send as never);
    await runLifecycleEmails(prisma, later, send as never);
    expect(recipients()).toEqual(['offer@campaign.test']);
    expect(send.mock.calls.find(([m]) => m.to === 'offer@campaign.test')?.[0]).toMatchObject({
      message: preview!.message, actionUrl: expect.stringContaining('/settings/billing?checkout=starter'),
    });
  });

  it('accepts fixed counters only from the internal writer and preserves checkout links', async () => {
    vi.stubEnv('GROWTH_COUNTER_SECRET', 'test-only');
    const count = (bucket: string, secret = 'test-only') => app.inject({ method: 'POST', url: '/api/v1/internal/growth-count',
      headers: { 'x-growth-key': secret }, payload: { kind: 'page', bucket } });
    expect((await count('/pricing', 'wrong')).statusCode).toBe(404);
    expect((await count('/pricing?email=user')).statusCode).toBe(400);
    expect((await count('/pricing')).statusCode).toBe(204);
    expect((await count('/pricing')).statusCode).toBe(204);
    expect((await growthBaseline(prisma)).pages.find(p => p.path === '/pricing')?.visits).toBe(2);
    expect(lifecycleLink('https://example.test/?interval=year#plans', 'checkout-unfinished')).toBe('https://example.test/?interval=year&from=checkout#plans');
    const info = await app.inject({ method: 'GET', url: '/api/v1/workspace/highlights?since=0',
      headers: { authorization: 'Bearer ' + referrer.token } });
    expect(info.json().data).toMatchObject({ waiting: 0 });
  });

  it('requires explicit approval and sends once on day five, skipping recovered accounts', async () => {
    const now = new Date();
    const workspaceId = referrer.workspaceId;
    const member = await prisma.workspaceMember.findFirstOrThrow({ where: { workspaceId, role: 'OWNER' } });
    await prisma.user.update({ where: { id: member.userId }, data: { emailVerifiedAt: now, notificationPrefsJson: '{"billing":true}' } });
    await prisma.workspace.update({ where: { id: workspaceId }, data: { subscriptionStatus: 'PAST_DUE' } });
    await prisma.subscriptionInvoice.create({ data: { workspaceId, externalEventId: 'day-five', status: 'FAILED', providerMode: 'CREEM',
      planTier: 'STARTER', amountCents: 1900, createdAt: new Date(+now - 5 * DAY) } });
    const send = vi.fn(async () => ({ delivered: true, mode: 'RESEND_LIVE' as const }));
    const run = (at = now) => paymentReminders(prisma, at, send, 'https://example.test');
    vi.stubEnv('GROWTH_PAYMENT_REMINDERS', '');
    expect(await run()).toBe(0);
    vi.stubEnv('GROWTH_PAYMENT_REMINDERS', 'true');
    expect(await run(new Date(+now - 1))).toBe(0);
    expect(await run()).toBe(1);
    expect(await run()).toBe(0);
    await prisma.workspace.update({ where: { id: workspaceId }, data: { subscriptionStatus: 'ACTIVE' } });
    expect(await run()).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
