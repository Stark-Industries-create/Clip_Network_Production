import { findPastDueSince, PAST_DUE_GRACE_MS } from '../billing-period.js';
import { Prisma, type PrismaClient } from '@prisma/client';
import { NotificationPreferencesSchema, planFor, SAAS_PLANS, type PlanTier } from '@clip-network/shared';
import { isLiveEmailConfigured, sendTransactionalEmail, SUPPORT_EMAIL, type EmailClip, type EmailImage, type EmailStat } from '../integrations/email.js';
import { emailClips, unsubscribeUrl } from './email-links.js';
import { growthArm, growthCandidate, growthCopy, pageCampaigns } from './growth-campaigns.js';

/**
 * Lifecycle emails (docs/FUNNEL_PLAN.md, phase 3), each sent at most once per person and key (LifecycleEmail):
 *
 * - Onboarding nudges, only while the step is still not done: no recording an hour after sign-up; a clip but no
 *   watched channel on days 2-7; a watched channel but Autopilot off on days 5-12.
 * - A Monday summary of the past week for workspaces that had activity.
 * - One email about an hour after someone on Free opened checkout and no plan started. Once ever.
 * - One win-back email after 14 days with no sign-in and no clips made, never repeated.
 *
 * Only to workspace owners with a verified address who left "Tips and weekly summary" on (settings).
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export type NudgeKey = 'nudge-starter' | 'nudge-replay' | 'nudge-autoclip' | 'nudge-autopilot';

export interface NudgeState {
  ageMs: number;
  recordings: number;
  clipsReady: number;
  watchedChannels: number;
  autopilot: boolean;
  /** Whether the plan watches channels (Starter and up). */
  automation: boolean;
}

/** The one onboarding nudge due for this state, or null. Pure, so the rules are tested on their own. */
export function nextNudge(state: NudgeState): NudgeKey | null {
  const { ageMs } = state;
  if (ageMs >= HOUR && ageMs <= 2 * DAY && state.recordings === 0) return 'nudge-replay';
  // Their first clips are ready and the plan stops at pasting: say once what the next plan does.
  if (!state.automation) return ageMs >= 2 * DAY && ageMs <= 10 * DAY && state.clipsReady > 0 ? 'nudge-starter' : null;
  if (ageMs >= 2 * DAY && ageMs <= 7 * DAY && state.clipsReady > 0 && state.watchedChannels === 0) return 'nudge-autoclip';
  if (ageMs >= 5 * DAY && ageMs <= 12 * DAY && state.watchedChannels > 0 && !state.autopilot) return 'nudge-autopilot';
  return null;
}

export const NUDGES: Record<NudgeKey, { headline: string; message: string; label: string; path: string; step: number; stepLabel: string; image?: EmailImage }> = {
  'nudge-replay': {
    headline: 'Your first clip is one link away',
    message: 'Paste a link to one past stream or video. We find the strongest moment, frame it for phones and add the captions. You get an email when it is ready.',
    label: 'Paste a link', path: '/onboarding', step: 1, stepLabel: 'your first clip', image: 'clips',
  },
  'nudge-starter': {
    headline: 'Your next stream could clip itself',
    message: `Your first clips are ready. On Starter, every new stream on your channel is clipped without you pasting a link, and you get ${SAAS_PLANS.STARTER.monthlyClipLimit} clips a month for $${SAAS_PLANS.STARTER.priceMonthlyUsd}. If it is not for you, ask within 14 days and you get the money back.`,
    label: 'See Starter', path: '/settings/billing', step: 2, stepLabel: 'clip every stream', image: 'autoClip',
  },
  'nudge-autoclip': {
    headline: 'Skip the pasting from now on',
    message: 'Your clips are ready. Turn on auto-clip for your channel, and each new video on it is clipped without you doing anything.',
    label: 'Turn on auto-clip', path: '/creators', step: 2, stepLabel: 'clip every stream', image: 'autoClip',
  },
  'nudge-autopilot': {
    headline: 'Let the good clips approve themselves',
    message: 'Choose how long you want to review a clip. If it passes every check and that time is up, Autopilot approves it. Flagged clips always wait for you.',
    label: 'Set up Autopilot', path: '/settings/workspace', step: 3, stepLabel: 'post on autopilot',
  },
};

/**
 * The upgrade email an admin sends to people near their Free limit (admin Email page). {used} and {limit} are filled
 * in per person. One offer, one button, the way back out, then a question they can answer.
 */
export const NEAR_LIMIT_EMAIL = {
  headline: 'You have used {used} of your {limit} free clips',
  message: [
    'Free stops at {limit} clips a month, so the best moments of your next stream may not get clipped.',
    'Try Starter. If it is not for you, ask within 14 days and you get all your money back.',
  ].join('\n\n'),
  note: `Is something holding you back, or do you want help setting up your channel? Reply to this email or write to ${SUPPORT_EMAIL}.`,
  offer: {
    planName: SAAS_PLANS.STARTER.name, priceUsd: SAAS_PLANS.STARTER.priceMonthlyUsd,
    gives: [
      `${SAAS_PLANS.STARTER.monthlyClipLimit} clips a month`,
      `${SAAS_PLANS.STARTER.monthlyAnalysisHours} hours of video a month`,
      'Every clip in full HD, with no watermark',
      'Every editing style, and your own',
      'New streams on your channel clipped for you',
    ],
  },
  label: 'Get Starter', path: '/settings/billing?checkout=starter',
};

/**
 * After a checkout that did not end in a plan. We only know that no plan started, not why: the bank's own confirmation
 * may have failed, or the person closed the page. So it says what is true and how to go on. The link goes straight back
 * to checkout (`again`), also for someone without a finished clip.
 */
export function unfinishedCheckoutEmail(plan: 'STARTER' | 'PRO' | 'ENTERPRISE', interval: 'month' | 'year' = 'month', workspaceId?: string) {
  const name = SAAS_PLANS[plan].name;
  const params = new URLSearchParams({ checkout: plan.toLowerCase(), again: '1', interval });
  if (workspaceId) params.set('workspace', workspaceId);
  return {
    headline: `Your ${name} plan has not started yet`,
    message: [
      `You opened checkout for ${name}, but we have not received a payment, so your workspace is still on Free.`,
      'Many banks ask you to approve the payment in their app or with a code. If that step failed or timed out, try again and approve it, or use another card.',
      'If the plan is not for you, ask within 14 days of paying and you get all your money back.',
    ].join('\n\n'),
    note: `Did you pay already, or is something not working? Reply to this email or write to ${SUPPORT_EMAIL}. This is the only reminder we send about it.`,
    label: `Finish getting ${name}`, path: `/settings/billing?${params}`,
  };
}

/** The line under the Monday summary for someone on Free, so active people hear about Starter once a week. */
export const DIGEST_PLAN_NOTE = `On Starter you get ${SAAS_PLANS.STARTER.monthlyClipLimit} clips a month, all in full HD with no watermark, and new streams on your channel are clipped for you. It is $${SAAS_PLANS.STARTER.priceMonthlyUsd} a month, under Billing in your settings.`;

export const TIPS_FOOTER = 'You get this because Tips and weekly summary is on in your settings.';

/** Monday (UTC) of the week a date is in, as YYYY-MM-DD. */
export function weekKey(date: Date) {
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
}

/** The win-back email's words: about the clips still waiting, or a nudge to paste a stream when none are. */
export function winbackEmail(waiting: number): { headline: string; message: string; label: string; path: string; image?: EmailImage } {
  return waiting
    ? {
      headline: `You have ${waiting} ${waiting === 1 ? 'clip' : 'clips'} waiting`, label: 'Review clips', path: '/approvals',
      message: 'They are finished and only need your yes or no. Keep the ones you like and leave the rest.',
    }
    : {
      headline: 'Made a new video lately?', label: 'Paste a link', path: '/dashboard', image: 'clips2',
      message: 'Paste the link and we find the moments worth posting. Your account and settings are as you left them. This is the only reminder we send.',
    };
}

/** The Monday summary's numbers as a short list; only what happened, so a quiet row never says 0. */
export function digestStats(n: DigestNumbers): EmailStat[] {
  return [
    { label: 'Clips made', value: String(n.made) },
    ...(n.approved ? [{ label: 'Approved', value: String(n.approved) }] : []),
    ...(n.posted ? [{ label: 'Posts published', value: String(n.posted) }] : []),
    ...(n.waiting ? [{ label: 'Waiting for your review', value: String(n.waiting) }] : []),
    ...(n.clipLimit > 0 ? [{ label: 'Clips used this month', value: `${n.clipsUsed} of ${n.clipLimit}` }] : []),
  ];
}

/** The Monday summary's headline and button. */
export function digestEmail(made: number, waiting: number) {
  return {
    headline: `Your week: ${made} ${made === 1 ? 'clip' : 'clips'} made`,
    statsIntro: waiting ? 'The newest ones still need your yes or no.' : 'Everything is reviewed. Nothing is waiting for you.',
    ...(waiting ? { label: 'Review waiting clips', path: '/approvals' } : { label: 'Open Clip Network', path: '/dashboard' }),
  };
}

export interface DigestNumbers { made: number; approved: number; posted: number; waiting: number; clipsUsed: number; clipLimit: number }

/** The summary's text, or null when the week had nothing to report. */
export function digestMessage(n: DigestNumbers): string | null {
  if (n.made + n.approved + n.posted === 0) return null;
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
  const parts = [`${plural(n.made, 'clip')} made`, `${n.approved} approved`, `${plural(n.posted, 'post')} published`];
  const waiting = n.waiting ? ` ${plural(n.waiting, 'clip')} ${n.waiting === 1 ? 'is' : 'are'} waiting for your review.` : '';
  const plan = n.clipLimit > 0 ? ` ${n.clipsUsed} of ${n.clipLimit} clips used this month.` : '';
  return `Last week: ${parts.join(', ')}.${waiting}${plan}`;
}

type Send = typeof sendTransactionalEmail;

interface Owner {
  userId: string; email: string; name: string; createdAt: Date; workspaceId: string; workspaceName: string;
  autopilot: boolean; automation: boolean; free: boolean; clipsUsed: number; clipLimit: number;
}

/** Whether the person left "Tips and weekly summary" on (on unless they turned it off). */
export function wantsTips(prefsJson: string) {
  try {
    const prefs = NotificationPreferencesSchema.safeParse(JSON.parse(prefsJson || '{}'));
    return prefs.success ? prefs.data.tips : true;
  } catch {
    return true;
  }
}

async function owners(prisma: PrismaClient, where: Prisma.UserWhereInput, take: number, now = new Date(),
  page?: { after?: string }): Promise<Owner[]> {
  const users = await prisma.user.findMany({
    where: { ...where, status: 'ACTIVE', emailVerifiedAt: { not: null }, deletionScheduledAt: null },
    select: {
      id: true, email: true, name: true, createdAt: true, notificationPrefsJson: true,
      memberships: {
        where: { ...where.memberships?.some, role: 'OWNER' }, orderBy: { workspaceId: 'asc' }, take: 1,
        select: { workspace: { select: { id: true, name: true, autoApproveAfterHours: true, clipsUsedThisPeriod: true, monthlyClipLimit: true, planTier: true, createdAt: true, subscriptionStatus: true } } },
      },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    ...(page?.after ? { cursor: { id: page.after }, skip: 1 } : {}),
    take,
  });
  // Advance over the raw page even when every user opted out.
  if (page && users.length === take) page.after = users[users.length - 1]!.id;
  else if (page) delete page.after;
  return users.flatMap((u) => {
    const ws = u.memberships[0]?.workspace;
    if (!ws || !wantsTips(u.notificationPrefsJson)) return [];
    return [{
      userId: u.id, email: u.email, name: u.name, createdAt: u.createdAt, workspaceId: ws.id, workspaceName: ws.name,
      autopilot: ws.autoApproveAfterHours !== null, automation: ws.subscriptionStatus !== 'CANCELLED' && planFor(ws, now).watching, free: ws.planTier === 'FREE', clipsUsed: ws.clipsUsedThisPeriod,
      clipLimit: ws.monthlyClipLimit || (SAAS_PLANS[ws.planTier as PlanTier] ?? SAAS_PLANS.FREE).monthlyClipLimit,
    }];
  });
}

async function winbackOwners(prisma: PrismaClient, where: Prisma.UserWhereInput, now: Date) {
  const page: { after?: string } = {};
  const pending: Owner[] = [];
  do {
    const batch = await owners(prisma, where, 200, now, page);
    if (!batch.length) continue;
    const claimed = await prisma.lifecycleEmail.findMany({
      where: { key: 'winback', userId: { in: batch.map(owner => owner.userId) },
        OR: [{ retryAt: null }, { retryAt: { gt: now } }, { attempts: { gte: 5 } },
          { firstTryAt: { lt: new Date(now.getTime() - 23 * HOUR) } }] },
      select: { userId: true },
    });
    const skip = new Set(claimed.map(row => row.userId));
    pending.push(...batch.filter(owner => !skip.has(owner.userId)));
  } while (page.after && pending.length < 200);
  return pending.slice(0, 200);
}

/** The paid plan a CHECKOUT_STARTED event was for, or null. */
function checkoutPlan(metadataJson: string) {
  try {
    const { planTier, interval = 'month' } = JSON.parse(metadataJson) as { planTier?: unknown; interval?: unknown };
    if (interval !== 'month' && interval !== 'year') return null;
    if (planTier !== 'STARTER' && planTier !== 'PRO' && planTier !== 'ENTERPRISE') return null;
    return { planTier, interval } as const;
  } catch {
    return null;
  }
}

// Re-evaluate eligibility on every pass. Never reuse an uncertain provider key past its retry window.
async function claim(prisma: PrismaClient, { userId, workspaceId }: Pick<Owner, 'userId' | 'workspaceId'>, key: string, now: Date) {
  const retryAt = new Date(now.getTime() + 10 * 60_000);
  const where = { userId_key: { userId, key } };
  const previous = await prisma.lifecycleEmail.findUnique({ where });
  if (previous) {
    if (!previous.retryAt || previous.retryAt > now || previous.attempts >= 5 || previous.workspaceId !== workspaceId ||
        !previous.firstTryAt || now.getTime() - previous.firstTryAt.getTime() > 23 * HOUR) return null;
    const locked = await prisma.lifecycleEmail.updateMany({
      where: { id: previous.id, attempts: previous.attempts, retryAt: { lte: now }, status: { in: ['PROCESSING', 'RETRY'] } },
      data: { attempts: { increment: 1 }, status: 'PROCESSING', retryAt },
    });
    return locked.count ? { id: previous.id, attempts: previous.attempts + 1 } : null;
  }
  try {
    return await prisma.lifecycleEmail.create({ data: { userId, workspaceId, key,
      status: 'PROCESSING', attempts: 1, firstTryAt: now, retryAt } });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return false;
    throw error;
  }
}

const approvedTemplates = () => new Set((process.env['GROWTH_APPROVED_CAMPAIGNS'] ?? '').split(',')
  .map(key => key.trim()).filter(key => Object.hasOwn(growthCopy, key)));

async function* growthAudience(prisma: PrismaClient, now: Date) {
  const page: { after?: string } = {};
  do {
    const batch = await owners(prisma, { memberships: {
      some: { role: 'OWNER', workspace: { planTier: 'FREE', deletionScheduledAt: null,
        clips: { some: { completedAt: { gte: new Date(+now - 14 * DAY) } } } } },
      none: { role: 'OWNER', workspace: { planTier: { not: 'FREE' } } },
    } }, 100, now, page);
    if (!batch.length) continue;
    const claimed = await prisma.lifecycleEmail.findMany({ where: {
      userId: { in: batch.map(o => o.userId) }, key: { startsWith: 'growth-v1:' },
      OR: [{ retryAt: null }, { retryAt: { gt: now } }, { attempts: { gte: 5 } },
        { firstTryAt: { lt: new Date(+now - 23 * HOUR) } }],
    }, select: { userId: true, key: true } });
    const skip = new Set(claimed.map(row => row.userId + ':' + row.key));
    const campaigns = await pageCampaigns(prisma, batch, now);
    for (const owner of batch) {
      const kind = campaigns.get(owner.userId);
      if (!kind) continue;
      const key = 'growth-v1:' + kind;
      if (skip.has(owner.userId + ':' + key)) continue;
      yield { owner, key, kind, arm: growthArm(owner.userId) };
    }
  } while (page.after);
}

function campaignMessage(message: string, now: Date) {
  const reset = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return message.replace('{reset}', reset.toLocaleDateString('en-US', { dateStyle: 'long', timeZone: 'UTC' }) + ' (UTC)');
}

export async function previewGrowthCampaigns(prisma: PrismaClient, now = new Date()) {
  const enabled = approvedTemplates();
  const rows = Object.fromEntries(Object.entries(growthCopy).map(([key, copy]) => [
    key, { key, ...copy, message: campaignMessage(copy.message, now), enabled: enabled.has(key), offer: 0, holdout: 0 },
  ]));
  for await (const { kind, arm } of growthAudience(prisma, now)) rows[kind]![arm]++;
  return { rows: Object.values(rows), configured: isLiveEmailConfigured() && Boolean(unsubscribeUrl('preview')) };
}

export function lifecycleLink(url: string, key: string) {
  const link = new URL(url);
  const source = key.startsWith('growth-') ? 'growth' : key.startsWith('digest') ? 'digest'
    : key.startsWith('checkout') ? 'checkout' : key === 'winback' ? 'winback' : 'nudge';
  link.searchParams.set('from', source);
  return link.href;
}

export async function paymentReminders(prisma: PrismaClient, now: Date, send: Send, appUrl: string) {
  if (process.env['GROWTH_PAYMENT_REMINDERS'] !== 'true') return 0;
  const failures = await prisma.subscriptionInvoice.findMany({
    where: { status: 'FAILED', providerMode: 'CREEM', amountCents: { gt: 0 },
      createdAt: { lte: new Date(+now - 120 * HOUR), gt: new Date(+now - PAST_DUE_GRACE_MS) },
      workspace: { subscriptionStatus: 'PAST_DUE', deletionScheduledAt: null } },
    select: { workspaceId: true, id: true, createdAt: true },
  });
  let delivered = 0;
  for (const failure of failures) {
    const { workspaceId } = failure;
    const since = await findPastDueSince(prisma, workspaceId);
    if (!since || +since !== +failure.createdAt) continue;
    const member = await prisma.workspaceMember.findFirst({
      where: { workspaceId, role: 'OWNER', workspace: { subscriptionStatus: 'PAST_DUE', deletionScheduledAt: null },
        user: { status: 'ACTIVE', emailVerifiedAt: { not: null }, deletionScheduledAt: null } },
      orderBy: { createdAt: 'asc' },
      select: { userId: true, user: { select: { email: true, notificationPrefsJson: true } }, workspace: { select: { name: true } } },
    });
    if (!member) continue;
    try {
      if (!NotificationPreferencesSchema.parse(JSON.parse(member.user.notificationPrefsJson)).billing) continue;
    } catch { continue; }
    const lease = await claim(prisma, { workspaceId, userId: member.userId }, 'payment-day5:' + failure.id, now);
    if (!lease) continue;
    const sent: Awaited<ReturnType<Send>> = await send({ kind: 'PAYMENT_FAILED', to: member.user.email,
      workspaceName: member.workspace.name, actionUrl: appUrl + '/settings/billing', idempotencyKey: 'lifecycle/' + lease.id })
      .catch(() => ({ delivered: false, mode: 'RESEND_LIVE' as const }));
    const retry = !sent.delivered && !sent.error && lease.attempts < 5;
    await prisma.lifecycleEmail.updateMany({ where: { id: lease.id, status: 'PROCESSING', attempts: lease.attempts },
      data: { status: sent.delivered ? 'ACCEPTED' : retry ? 'RETRY' : 'FAILED',
        retryAt: retry ? new Date(+now + lease.attempts * HOUR) : null,
        ...(sent.delivered ? { sentAt: now, providerId: sent.providerId ?? null } : {}) } });
    if (sent.delivered) delivered++;
  }
  return delivered;
}

export async function runLifecycleEmails(prisma: PrismaClient, now = new Date(), send: Send = sendTransactionalEmail) {
  const appUrl = (process.env['PUBLIC_APP_URL'] ?? '').replace(/\/$/, '');
  if (!appUrl || (send === sendTransactionalEmail && !isLiveEmailConfigured())) return { nudges: 0, digests: 0, winbacks: 0, checkouts: 0 };
  await paymentReminders(prisma, now, send, appUrl);
  const result = { nudges: 0, digests: 0, winbacks: 0, checkouts: 0 };
  const deliver = async (owner: Owner, key: string, headline: string, message: string, label: string, path: string, extra: { progress?: { step: number; label: string }; image?: EmailImage | undefined; stats?: EmailStat[]; statsIntro?: string; showWaiting?: boolean; replyTo?: string; note?: string } = {}) => {
    // Re-check the account after audience selection, including any unsubscribe during a long batch.
    const recipient = await prisma.user.findFirst({
      where: { id: owner.userId, status: 'ACTIVE', emailVerifiedAt: { not: null }, deletionScheduledAt: null,
        email: owner.email, memberships: { some: { role: 'OWNER', workspaceId: owner.workspaceId,
          workspace: { deletionScheduledAt: null, ...(key.startsWith('growth-v1:') || key === 'checkout-unfinished' ||
            key === 'nudge-starter' ? { planTier: 'FREE' } : {}) } } } },
      select: { notificationPrefsJson: true },
    });
    if (!recipient || !wantsTips(recipient.notificationPrefsJson)) return false;
    const lease = await claim(prisma, owner, key, now);
    if (!lease) return false;
    // Their own waiting clips when they have some; a failure here must not stop the email.
    const clips: EmailClip[] = extra.showWaiting ? await emailClips(prisma, owner.workspaceId, { waiting: true }).catch(() => []) : [];
    const stop = unsubscribeUrl(owner.userId);
    const sent: Awaited<ReturnType<Send>> = await send({
      idempotencyKey: `lifecycle/${lease.id}`,
      to: owner.email, kind: 'ACTIVITY', recipientName: owner.name, workspaceName: owner.workspaceName,
      headline, message, footnote: TIPS_FOOTER, actionLabel: label, actionUrl: process.env['GROWTH_COUNTER_SECRET'] ? lifecycleLink(appUrl + path, key) : appUrl + path,
      ...(extra.progress ? { progressStep: extra.progress.step, progressTotal: 3, progressLabel: extra.progress.label } : {}),
      ...(extra.image ? { image: extra.image } : {}),
      ...(extra.stats ? { stats: extra.stats } : {}),
      ...(extra.statsIntro ? { statsIntro: extra.statsIntro } : {}),
      ...(clips.length ? { clips } : {}),
      ...(extra.note ? { note: extra.note } : {}),
      ...(extra.replyTo ? { replyTo: extra.replyTo } : {}),
      ...(stop ? { unsubscribeUrl: stop } : {}),
    }).catch(() => ({ delivered: false, mode: 'RESEND_LIVE' as const }));
    const delay = [5, 30, 120, 720][lease.attempts - 1];
    const retry = !sent.delivered && !sent.error && delay !== undefined;
    const saved = await prisma.lifecycleEmail.updateMany({
      where: { id: lease.id, status: 'PROCESSING', attempts: lease.attempts },
      data: {
        status: sent.delivered ? 'ACCEPTED' : retry ? 'RETRY' : 'FAILED',
        retryAt: retry ? new Date(now.getTime() + delay * 60_000) : null,
        ...(sent.delivered ? { sentAt: now, providerId: sent.providerId ?? null } : {}),
      },
    });
    return sent.delivered && saved.count === 1;
  };

  // Onboarding nudges: accounts between one hour and twelve days old.
  const freshPage: { after?: string } = {};
  do {
    const fresh = await owners(prisma, { createdAt: { gte: new Date(now.getTime() - 12 * DAY), lte: new Date(now.getTime() - HOUR) } }, 250, now, freshPage);
    if (!fresh.length) continue;
    const workspaceId = { in: fresh.map(owner => owner.workspaceId) };
    const [videos, clips, channels, prior] = await Promise.all([
      prisma.channelVideo.groupBy({ by: ['workspaceId'], where: { workspaceId }, _count: true }),
      prisma.clipJob.groupBy({ by: ['workspaceId'], where: { workspaceId, executionStatus: 'COMPLETED' }, _count: true }),
      prisma.creatorAccount.groupBy({ by: ['workspaceId'], where: { workspaceId, watchNewRecordings: true }, _count: true }),
      prisma.lifecycleEmail.findMany({ where: { userId: { in: fresh.map(o => o.userId) }, key: { startsWith: 'nudge-' },
        OR: [{ retryAt: null }, { retryAt: { gt: now } }, { attempts: { gte: 5 } }] }, select: { userId: true, key: true } }),
    ]);
    const counts = (rows: { workspaceId: string; _count: number }[]) => new Map(rows.map(r => [r.workspaceId, r._count]));
    const recordings = counts(videos), ready = counts(clips), watched = counts(channels);
    const skip = new Set(prior.map(r => r.userId + ':' + r.key));
    for (const owner of fresh) {
      const key = nextNudge({ ageMs: +now - +owner.createdAt, recordings: recordings.get(owner.workspaceId) ?? 0,
        clipsReady: ready.get(owner.workspaceId) ?? 0, watchedChannels: watched.get(owner.workspaceId) ?? 0,
        autopilot: owner.autopilot, automation: owner.automation });
      if (!key || skip.has(owner.userId + ':' + key)) continue;
      const nudge = NUDGES[key];
      if (await deliver(owner, key, nudge.headline, nudge.message, nudge.label, nudge.path, { progress: { step: nudge.step, label: nudge.stepLabel }, image: nudge.image })) result.nudges += 1;
    }
  } while (freshPage.after);

  // Checkout opened over an hour ago, and still no plan. Older than a day is left alone: the moment has passed.
  const opened = await prisma.conversionEvent.findMany({
    where: { eventName: 'CHECKOUT_STARTED', workspaceId: { not: null }, createdAt: { gte: new Date(now.getTime() - DAY) },
      workspace: { planTier: 'FREE' } },
    orderBy: { createdAt: 'desc' }, take: 500, select: { workspaceId: true, metadataJson: true, createdAt: true },
  });
  const lastCheckout = new Map<string, (typeof opened)[number]>();
  for (const event of opened) if (!lastCheckout.has(event.workspaceId!)) lastCheckout.set(event.workspaceId!, event);
  for (const [workspaceId, event] of lastCheckout) if (now.getTime() - event.createdAt.getTime() < HOUR) lastCheckout.delete(workspaceId);
  const buyers = lastCheckout.size
    ? await owners(prisma, { memberships: { some: { role: 'OWNER', workspaceId: { in: [...lastCheckout.keys()] } } } }, 500, now) : [];
  for (const owner of buyers) {
    const event = lastCheckout.get(owner.workspaceId);
    const plan = event && checkoutPlan(event.metadataJson);
    if (!plan) continue;
    // Paid and back on Free within the day (a refund): that checkout was finished.
    if (await prisma.conversionEvent.count({ where: { workspaceId: owner.workspaceId, eventName: 'SUBSCRIPTION_ACTIVATED', createdAt: { gte: event.createdAt } } })) continue;
    const copy = unfinishedCheckoutEmail(plan.planTier, plan.interval, owner.workspaceId);
    if (await deliver(owner, 'checkout-unfinished', copy.headline, copy.message, copy.label, copy.path, { note: copy.note, replyTo: SUPPORT_EMAIL })) result.checkouts += 1;
  }

  // Monday summary, from 09:00 UTC, for the week that just ended.
  if (now.getUTCDay() === 1 && now.getUTCHours() >= 9) {
    const since = new Date(now.getTime() - 7 * DAY);
    const key = `digest:${weekKey(now)}`;
    const active = await prisma.clipJob.groupBy({ by: ['workspaceId'], where: { completedAt: { gte: since } }, _count: { _all: true } });
    const activeIds = active.map((row) => row.workspaceId);
    const people = activeIds.length
      ? await owners(prisma, { memberships: { some: { role: 'OWNER', workspaceId: { in: activeIds } } } }, 2000)
      : [];
    for (const owner of people) {
      const [made, approved, posted, waiting] = await Promise.all([
        prisma.clipJob.count({ where: { workspaceId: owner.workspaceId, completedAt: { gte: since } } }),
        prisma.clipJob.count({ where: { workspaceId: owner.workspaceId, approvedAt: { gte: since } } }),
        prisma.publishPost.count({ where: { workspaceId: owner.workspaceId, status: { in: ['PUBLISHED_LIVE', 'PUBLISHED_SANDBOX'] }, publishedAt: { gte: since } } }),
        prisma.clipJob.count({ where: { workspaceId: owner.workspaceId, executionStatus: 'COMPLETED', approvalStatus: { in: ['AWAITING_APPROVAL', 'NEEDS_REVIEW'] } } }),
      ]);
      const numbers = { made, approved, posted, waiting, clipsUsed: owner.clipsUsed, clipLimit: owner.clipLimit };
      const message = digestMessage(numbers);
      if (!message) continue;
      const copy = digestEmail(made, waiting);
      if (await deliver(owner, key, copy.headline, message, copy.label, copy.path, { stats: digestStats(numbers), statsIntro: copy.statsIntro, showWaiting: waiting > 0, ...(owner.free ? { note: DIGEST_PLAN_NOTE } : {}) })) result.digests += 1;
    }
  }

  // Win-back: accounts older than 14 days with no sign-in and no clip made in the last 14 days. Once ever.
  const quietSince = new Date(now.getTime() - 14 * DAY);
  const quiet = await winbackOwners(prisma, {
    createdAt: { lte: quietSince },
    sessions: { none: { createdAt: { gte: quietSince } } },
    memberships: {
      some: { role: 'OWNER', workspace: { deletionScheduledAt: null } },
      none: { role: 'OWNER', workspace: { clips: { some: {
        OR: [{ createdAt: { gte: quietSince } }, { completedAt: { gte: quietSince } }],
      } } } },
    },
  }, now);
  for (const owner of quiet) {
    const waiting = await prisma.clipJob.count({ where: { workspaceId: owner.workspaceId, executionStatus: 'COMPLETED', approvalStatus: { in: ['AWAITING_APPROVAL', 'NEEDS_REVIEW'] } } });
    const copy = winbackEmail(waiting);
    if (await deliver(owner, 'winback', copy.headline, copy.message, copy.label, copy.path, { image: copy.image, showWaiting: waiting > 0 })) result.winbacks += 1;
  }
  // Only explicitly enabled templates may run. Existing nurture sequences take priority.
  const enabled = approvedTemplates();
  if (enabled.size) {
    let attempts = 0;
    for await (const { owner, kind, key, arm } of growthAudience(prisma, now)) {
      if (!enabled.has(kind) || !unsubscribeUrl(owner.userId)) continue;
      if (await growthCandidate(prisma, owner.workspaceId, owner.userId, now, true) !== kind) continue;
      if (arm === 'holdout') {
        await prisma.lifecycleEmail.upsert({ where: { userId_key: { userId: owner.userId, key } },
          create: { userId: owner.userId, workspaceId: owner.workspaceId, key, status: 'HOLDOUT', sentAt: now }, update: {} });
        continue;
      }
      const copy = growthCopy[kind];
      const path = kind === 'unwatched' ? '/dashboard' :
        '/settings/billing?checkout=starter&workspace=' + encodeURIComponent(owner.workspaceId);
      if (await deliver(owner, key, copy.headline, campaignMessage(copy.message, now), copy.label, path)) result.nudges++;
      if (++attempts >= 10) break;
    }
  }
  return result;
}
