// Run inside the isolated local API container only. No real email provider or payment gateway.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPrismaClient } from '../dist/db.js';
import { computeWebhookSignature } from '../dist/auth.js';
import { SAAS_PLANS } from '@clip-network/shared';

const dbUrl = new URL(process.env.DATABASE_URL);
assert.equal(dbUrl.hostname, 'cn-growth-pg');
assert.equal(dbUrl.pathname, '/growth');
assert.equal(process.env.NODE_ENV, 'development');
assert(!process.env.RESEND_API_KEY && !process.env.GROWTH_APPROVED_CAMPAIGNS);
const db = createPrismaClient('api');
const id = randomUUID();
let token;
async function request(path, body, expected = 200, signature) {
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (token && !signature) headers.authorization = 'Bearer ' + token;
  if (signature) headers['x-billing-signature'] = signature;
  const res = await fetch('http://127.0.0.1:4100/api/v1/' + path, {
    method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body), redirect: 'error',
  });
  const json = await res.json();
  assert.equal(res.status, expected, path + ' returned ' + res.status + ' ' + (json.errorCode ?? ''));
  return json.data;
}
try {
  const preview = 'admin/email/growth-preview';
  await request(preview, undefined, 401);
  const account = await request('auth/register', { name: 'Local Owner', workspaceName: 'Local Studio',
    email: id + '@fixture.test', password: 'LocalFixture123!', termsAccepted: true }, 201);
  token = account.token;
  assert(token);
  await request('auth/verify-email', { token: account.devVerificationToken });
  await request(preview, undefined, 403);
  const workspaceId = account.workspace.id;
  const { id: creatorId } = await db.creatorAccount.create({ data: { workspaceId, handle: id, displayName: 'Local channel',
    platform: 'TWITCH', channelUrl: 'https://fixture.test/' + id } });
  const plans = await fetch('http://127.0.0.1:4100/api/v1/billing/plans');
  assert.equal((await plans.json()).meta.checkoutAvailable, false);
  const trialPath = 'billing/automation-trial';
  const start = { action: 'start', creatorId };
  await request(trialPath, start, 403);
  const pilot = process.env.GROWTH_TRIAL_PILOT === 'true';
  const pilots = 'admin/console/pilots';
  const pause = { name: 'FREE_RECOVERY', paused: true };
  await request(pilots, pause, 403);
  const reportPath = 'admin/console/activation';
  await request(reportPath, undefined, 403);
  const stalled = await db.channelVideo.create({ data: {
    workspaceId, creatorId, externalVideoId: id, videoUrl: 'https://fixture.test/' + id, title: 'Unavailable source',
    requestedAt: new Date(), detectionStatus: 'SKIPPED', automationFailures: 5,
    automationError: 'We could not finish checking this recording.',
  } });
  const recovery = await request('billing/offer?recoveryOnly=1');
  if (pilot) {
    assert.equal(recovery.href, '/sources?upload=1');
    assert.equal(recovery.subject, stalled.id);
    const { activationReport } = await import('../dist/services/activation.js');
    const blockers = async () => (await activationReport(db)).blockers;
    assert.deepEqual(await blockers(), {unknown: 1});
    await db.channelVideo.update({ where: {id: stalled.id}, data: {automationError: 'We could not read the recording audio.'} });
    assert.deepEqual(await blockers(), {audio: 1});
    await db.channelVideo.update({ where: {id: stalled.id}, data: {detectionStatus: 'DETECTED', nextAutomationAttemptAt: new Date(Date.now() + 600000)} });
    assert.deepEqual(await blockers(), {'retry scheduled': 1});
    assert.equal((await request('billing/offer?recoveryOnly=1')).label, 'See progress');
  } else assert.equal(recovery, null);
  await db.channelVideo.delete({ where: { id: stalled.id } });
  await request('billing/offer-event', { event: 'SHOWN', origin: 'picker', placement: 'plans' });
  assert.equal(await db.conversionEvent.count({ where: { workspaceId, eventName: 'PLAN_COMPARISON_SHOWN' } }), 1);
  const fixture = await db.clipJob.create({ data: { workspaceId, creatorId, outputMp4Path: 'fixture.hd.mp4', sourceUrl: 'https://fixture.test/' + id, title: 'Local clip',
    startSec: 0, endSec: 30, durationSec: 30, transcript: '', layout: 'AUTO', captionStyle: '', assScript: '',
    compliancePassed: true, complianceScore: 100, complianceReportJson: '{}', executionStatus: 'COMPLETED',
    approvalStatus: 'AWAITING_APPROVAL', completedAt: new Date(Date.now() - 86400000) } });
  assert.equal((await request('workspace/highlights?since=' + (Date.now() - 4 * 86400000))).waiting, 1);
  assert.equal((await request('workspace/highlights?since=' + (Date.now() - 2 * 86400000))).waiting, 0);
  assert.equal((await request('workspace/highlights')).downloaded, false);
  if (pilot) {
    const card = await request('billing/offer');
    assert.equal(card.kind, 'recover');
    assert.deepEqual(card.clip, { id: fixture.id, title: 'Local clip' });
    assert.equal(card.href, '/clips/' + fixture.id);
    const impression = randomUUID();
    const event = { event: 'SHOWN', placement: 'recover', origin: 'home', impression, subject: card.subject };
    await Promise.all([request('billing/offer-event', event), request('billing/offer-event', event)]);
    assert.equal(await db.conversionEvent.count({ where: { workspaceId, eventName: 'RECOVERY_SHOWN' } }), 1);
    await request('billing/offer-event', { ...event, event: 'DISMISSED' });
    await request('billing/offer-feedback', { impression, reason: 'price' }, 409);
    assert.equal(await request('billing/offer'), null);
    await request(trialPath, start, 403);
    await request('clips/' + fixture.id + '/events', { kind: 'DOWNLOADED' });
  }
  await db.workspace.update({ where: { id: workspaceId }, data: { hdClipsUsed: 3 } });
  const downloaded = () => request('clips/' + fixture.id + '/events', { kind:'DOWNLOADED', lastHd:true });
  assert.equal((await downloaded()).lastHdOffer, undefined);
  await db.clipJob.update({ where: { id:fixture.id }, data: { hdAt:new Date() } });
  const invitations = await Promise.all([downloaded(),downloaded()]);
  assert.equal(invitations.filter(r=>r.lastHdOffer).length,pilot ? 1 : 0);
  const individual = () => request('clips/' + fixture.id + '/events', { kind:'DOWNLOADED', individual:true });
  assert.equal((await individual()).repeatOffer, undefined);
  await db.conversionEvent.create({ data: { workspaceId, eventName: 'CLIP_DOWNLOADED',
    metadataJson: JSON.stringify({ userId: account.user.id, clipId: 'earlier-clip' }) } });
  // An HD invitation and a repeat invitation share one monthly slot.
  assert.equal((await individual()).repeatOffer, undefined);
  if (pilot) {
    await db.conversionEvent.updateMany({ where: { workspaceId, eventName:'DOWNLOAD_PROMPT_RESERVED' },
      data: { id: 'prior-month-' + id } });
  }
  const repeatAttempts = await Promise.all([individual(), individual()]);
  assert.equal(repeatAttempts.filter(r => r.repeatOffer).length, pilot ? 1 : 0);
  const offer = () => request('billing/offer');
  assert.equal((await offer()).kind, 'trial');
  await request(trialPath, start);
  await request(trialPath, start, pilot ? 403 : 409);
  assert.equal((await offer()).kind, 'trial-active');
  await db.automationTrial.update({ where: { workspaceId }, data: { clipsUsed: 5 } });
  assert.equal((await offer()).kind, 'trial-ended');
  await request('billing/offer-event', { event: 'CLICKED', placement: 'trial-ended' });
  await request(trialPath, { action: 'stop' });
  // Contextual HD prompts wait six hours after observing exhaustion. Legacy mode retains its own clock.
  if (pilot) {
    assert.equal(await offer(), null);
    const observed = await db.conversionEvent.findFirstOrThrow({ where: { workspaceId, eventName: 'ALLOWANCE_OBSERVED' } });
    await db.conversionEvent.update({ where: { id: observed.id }, data: { createdAt: new Date(Date.now() - 7 * 3600000) } });
  }
  assert.equal((await offer()).kind, 'hd');
  if (pilot) {
    const impression = randomUUID();
    const feedback = { impression, reason: 'price' };
    await request('billing/offer-feedback', feedback, 409);
    await request('billing/offer-event', { event: 'DISMISSED', placement: 'hd', origin: 'home', impression });
    await request('billing/offer-feedback', { impression, reason: 'other' }, 400);
    await request('billing/offer-feedback', feedback);
    await request('billing/offer-feedback', feedback);
    assert.equal(await db.conversionEvent.count({ where: { workspaceId, eventName: 'UPGRADE_FEEDBACK' } }), 1);
  }
  await db.user.update({ where: { id: account.user.id }, data: { systemRole: 'SUPER_ADMIN' } });
  token = undefined;
  token = (await request('auth/login', { email: id + '@fixture.test', password: 'LocalFixture123!' })).token;
  assert(token);
  const before = await db.lifecycleEmail.count();
  await request(pilots, { name: 'STARTER_PREVIEW', paused: false }, 400);
  await request(pilots, { name: 'NEW_FREE_HD', paused: false }, 400);
  assert.equal((await request(pilots)).length, 2);
  const activation = await request(reportPath);
  assert.equal(activation.groups.length, pilot ? 1 : 0);
  if (pilot) {
    assert.deepEqual(activation.blockers, {});
    assert.equal(activation.groups[0].assigned, 1);
    assert.equal(activation.groups[0].plans, 1);
    assert.equal(activation.groups[0].downloaded, 1);
    assert.equal(activation.groups[0].repeat, 1);
  }
  await request(pilots, pause, pilot ? 200 : 409);
  if (pilot) {
    assert.equal((await request(pilots))[0].paused, true);
    await request(pilots, { ...pause, paused: false });
    assert.equal((await request(pilots))[0].paused, false);
    assert.equal(await db.auditLog.count({ where: { entityType: 'GrowthPilot' } }), 2);
  }
  const report = await request(preview);
  assert(report.rows.every(row => !row.enabled));
  const hd = report.rows.find(row => row.key === 'hd');
  assert(hd.offer + hd.holdout >= 1);
  assert.equal(await db.lifecycleEmail.count(), before);
  const growth = await request('admin/console/growth');
  assert(growth.trials.stopped >= 1);
  assert.equal(growth.baseline.emails.length, 5);
  assert.equal(growth.baseline.invited, 0);
  const payment = { eventId: id, eventType: 'checkout.session.completed', workspaceId, planTier: 'STARTER',
    amountCents: SAAS_PLANS.STARTER.priceMonthlyUsd * 100 };
  const hook = 'billing/webhook';
  await request(hook, payment, 401, 'invalid');
  const upgraded = await request(hook, payment, 200, computeWebhookSignature(JSON.stringify(payment)));
  assert.equal(upgraded.workspace.planTier, 'STARTER');
  assert.equal((await individual()).repeatOffer, undefined);
  assert.equal((await downloaded()).lastHdOffer, undefined);
  assert.equal(await offer(), null);
  assert.equal(await request('billing/offer?recoveryOnly=1'), null);
  assert.equal(await db.conversionEvent.count({ where: { workspaceId, eventName: 'FREE_DASHBOARD_COHORT' } }), pilot ? 1 : 0);
  const after = await request(preview);
  const remaining = after.rows.find(row => row.key === 'hd');
  assert.equal(remaining.offer + remaining.holdout, hd.offer + hd.holdout - 1);
  assert.equal(await db.lifecycleEmail.count(), before);
  console.log('PASS registration, verification, access, trial limits, offers, admin preview, signed sandbox upgrade and paid suppression');
} finally { await db.$disconnect(); }
