-- psql -v activation='2026-12-30 12:18:17.137148' -f scripts/growth-benchmark.sql
-- Timestamps are stored in UTC. No writes or customer identifiers in output.
BEGIN READ ONLY;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL statement_timeout = '15s';
WITH anchor AS (SELECT :'activation'::timestamp AS t),
sources AS (
 SELECT CASE WHEN v."requestedAt" < t THEN 'before' ELSE 'after' END AS cohort,
   CASE WHEN v."durationSec" < 3600 THEN 'under 1h' WHEN v."durationSec" <= 7200 THEN '1-2h' ELSE 'over 2h' END AS length,
   v."requestedAt" AS requested, v."firstClipReadyAt" - v."requestedAt" AS elapsed,
   v."detectionStatus" AS status, v."planHold" AS hold
 FROM "ChannelVideo" v JOIN "Workspace" w ON w.id=v."workspaceId" CROSS JOIN anchor
 WHERE w."planTier"='FREE' AND v."requestedAt">=t-interval '24 hours'
 AND v."requestedAt"<least(t+interval '24 hours',now() AT TIME ZONE 'UTC')
)
SELECT cohort,coalesce(length,'all') AS duration,count(*) AS requests,
 count(*) FILTER(WHERE elapsed>interval '0') AS timed,
 count(*) FILTER(WHERE elapsed<=interval '0') AS stale,
 count(*) FILTER(WHERE elapsed IS NULL) AS missing,
 count(*) FILTER(WHERE status='SKIPPED' AND hold IS NULL) AS skipped,
 count(*) FILTER(WHERE hold IS NOT NULL) AS held,
 percentile_cont(0.5) WITHIN GROUP(ORDER BY elapsed) FILTER(WHERE elapsed>interval '0') AS p50,
 percentile_cont(0.9) WITHIN GROUP(ORDER BY elapsed) FILTER(WHERE elapsed>interval '0') AS p90,
 count(*) FILTER(WHERE requested<=now()-interval '1 hour' AND (elapsed IS NULL OR elapsed>interval '0')) AS mature,
 count(*) FILTER(WHERE requested<=now()-interval '1 hour' AND elapsed>interval '0' AND elapsed<=interval '30 minutes') AS within30,
 count(*) FILTER(WHERE requested<=now()-interval '1 hour' AND elapsed>interval '0' AND elapsed<=interval '60 minutes') AS within60
FROM sources GROUP BY GROUPING SETS ((cohort),(cohort,length)) ORDER BY 1,2;

WITH events AS (
 SELECT "eventName" AS event,"workspaceId" AS workspace,"metadataJson"::jsonb AS data
 FROM "ConversionEvent" WHERE "createdAt">=now()-interval '35 days'
 AND "eventName" IN ('RECOVERY_SHOWN','RECOVERY_CLICKED','RECOVERY_DISMISSED','UPGRADE_OFFER_SHOWN',
 'PLAN_COMPARISON_SHOWN','PLAN_COMPARISON_DISMISSED','PLAN_COMPARISON_CLICKED',
 'UPGRADE_OFFER_CLICKED','UPGRADE_OFFER_DISMISSED','UPGRADE_OFFER_OPEN_FAILED','CHECKOUT_STARTED',
 'SUBSCRIPTION_ACTIVATED','CLIP_PREVIEW_PLAYED','CLIP_DOWNLOADED','AUTOMATION_TRIAL_STARTED')
)
SELECT event,coalesce(data->>'placement','unknown') AS placement,count(*) AS events,
 count(DISTINCT workspace) AS workspaces,
 count(*) FILTER(WHERE event='UPGRADE_OFFER_DISMISSED' AND (data->>'elapsedMs')::numeric<2000) AS fast_closes
FROM events GROUP BY 1,2 ORDER BY 1,2;
SELECT "metadataJson"::jsonb->>'reason' AS reason, count(*) AS responses
FROM "ConversionEvent" WHERE "eventName"='UPGRADE_FEEDBACK' AND "createdAt">=now()-interval '35 days'
GROUP BY 1 ORDER BY 2 DESC;

-- Immutable replay events are attempt IDs. Do not credit a later retry to an earlier request.
WITH attempts AS (
 SELECT id,"workspaceId", "createdAt" AS sent, "metadataJson"::jsonb->>'videoId' AS video,
 lead("createdAt") OVER (PARTITION BY "workspaceId", "metadataJson"::jsonb->>'videoId' ORDER BY "createdAt",id) AS retry
 FROM "ConversionEvent" WHERE "eventName"='REPLAY_SUBMITTED' AND "createdAt">=now()-interval '35 days'
), measured AS (
 SELECT a.id, sent::date AS requested_day, CASE
   WHEN v.id IS NULL THEN 'unknown'
   WHEN v."firstClipReadyAt"<=sent THEN 'reused'
   WHEN retry IS NOT NULL AND (v."firstClipReadyAt" IS NULL OR v."firstClipReadyAt">=retry) THEN 'retried'
   WHEN v."firstClipReadyAt" IS NULL THEN 'missing'
   ELSE 'timed' END AS outcome, v."firstClipReadyAt"-sent AS elapsed
 FROM attempts a LEFT JOIN "ChannelVideo" v ON v.id=a.video AND v."workspaceId"=a."workspaceId"
)
SELECT requested_day,outcome,count(*) AS attempts,
 percentile_cont(.5) WITHIN GROUP(ORDER BY elapsed) FILTER(WHERE outcome='timed') AS median
FROM measured GROUP BY 1,2 ORDER BY 1,2;

-- Owner funnel uses single-owner workspaces. Downloads are reported client actions, not proof of transfer.
WITH owners AS (
 SELECT "workspaceId",min("userId") AS owner FROM "WorkspaceMember" WHERE role='OWNER'
 GROUP BY 1 HAVING count(*)=1
), funnel AS (
 SELECT owner,
 bool_or("eventName"='CLIP_PREVIEW_PLAYED') AS played,
 count(DISTINCT "metadataJson"::jsonb->>'sourceVideoId') FILTER(WHERE "eventName"='CLIP_DOWNLOADED') AS sources,
 bool_or("eventName"='CLIP_DOWNLOADED') AS downloaded,
 bool_or("eventName"='CHECKOUT_STARTED') AS checkout,
 bool_or("eventName"='SUBSCRIPTION_ACTIVATED') AS activated
 FROM "ConversionEvent" JOIN owners USING ("workspaceId")
 WHERE "createdAt">=now()-interval '35 days' GROUP BY owner
)
SELECT count(*) AS tracked_owners,count(*) FILTER(WHERE played) AS watched,
 count(*) FILTER(WHERE downloaded) AS download_actions,count(*) FILTER(WHERE sources>=2) AS repeat_sources,
 count(*) FILTER(WHERE checkout) AS checkout_starts,count(*) FILTER(WHERE activated) AS activations
FROM funnel;
-- Distinct current owners. Exclude ambiguous ownership and cancelled, complimentary and sandbox access.
-- Report separately from client checkout/activation events. First owner payment is across owned workspaces.
WITH single_owner AS (
 SELECT "workspaceId",min("userId") AS owner FROM "WorkspaceMember"
 WHERE role='OWNER' GROUP BY 1 HAVING count(*)=1
), ledger AS (
 SELECT o.owner, w.id AS workspace, w."planTier", w."subscriptionStatus",
 w."billingSubscriptionId", i."createdAt" AS paid_at, i."amountCents", i.currency,
 row_number() OVER (PARTITION BY o.owner ORDER BY i."createdAt",i.id) AS payment_number
 FROM single_owner o JOIN "User" u ON u.id=o.owner
 JOIN "Workspace" w ON w.id=o."workspaceId"
 JOIN "SubscriptionInvoice" i ON i."workspaceId"=w.id
 WHERE u."systemRole"='USER' AND u.status='ACTIVE' AND u."deletionScheduledAt" IS NULL
 AND w."deletionScheduledAt" IS NULL AND i."providerMode"='CREEM' AND i.status='PAID' AND i."amountCents">0
), owner_state AS (
 SELECT owner, min(paid_at) AS first_paid,
 bool_or("planTier"<>'FREE' AND "subscriptionStatus"='ACTIVE' AND "billingSubscriptionId" IS NOT NULL) AS active,
 bool_or("subscriptionStatus"='PAST_DUE') AS past_due
 FROM ledger GROUP BY owner
)
SELECT count(*) AS ever_paid, count(*) FILTER(WHERE active) AS currently_active,
 count(*) FILTER(WHERE past_due AND NOT active) AS delinquent_only,
 count(*) FILTER(WHERE first_paid>=:'activation'::timestamp AND active) AS new_still_active,
 greatest(0,100-count(*) FILTER(WHERE first_paid>=:'activation'::timestamp AND active)) AS gap_to_100_new
FROM owner_state;

-- Coarse channel labels only. Do not expose raw campaign fields, links or small groups.
WITH cohorts AS (
 SELECT u.id, date_trunc('week',u."createdAt")::date AS signup_week,
 CASE WHEN nullif(u."signupInvite",'') IS NOT NULL THEN 'invite'
 WHEN u."signupUtm" IS NOT NULL AND u."signupUtm"<>'{}' THEN 'tagged'
 WHEN nullif(u."signupReferrer",'') IS NOT NULL THEN 'referral'
 ELSE 'direct or unknown' END AS channel,
 u."createdAt" AS joined, m."workspaceId" AS workspace
 FROM "User" u JOIN "WorkspaceMember" m ON m."userId"=u.id AND m.role='OWNER'
 WHERE u."systemRole"='USER' AND u."createdAt">=now()-interval '180 days'
 AND NOT EXISTS (SELECT 1 FROM "WorkspaceMember" other WHERE other."workspaceId"=m."workspaceId"
 AND other.role='OWNER' AND other."userId"<>u.id)
), owner_metrics AS (
 SELECT id,signup_week,channel,joined,
 bool_or(EXISTS(SELECT 1 FROM "ConversionEvent" e WHERE e."workspaceId"=c.workspace
 AND e."eventName"='CLIP_DOWNLOADED' AND e."createdAt" BETWEEN joined AND joined+interval '7 days')) AS download7,
 bool_or(EXISTS(SELECT 1 FROM "SubscriptionInvoice" p WHERE p."workspaceId"=c.workspace
 AND p."providerMode"='CREEM' AND p.status='PAID' AND p."amountCents">0
 AND p."createdAt" BETWEEN joined AND joined+interval '35 days')) AS paid35
 FROM cohorts c GROUP BY id,signup_week,channel,joined
)
SELECT signup_week,channel,count(*) AS owners,
 count(*) FILTER(WHERE joined<=now()-interval '7 days') AS mature7,
 count(*) FILTER(WHERE joined<=now()-interval '7 days' AND download7) AS downloads7,
 count(*) FILTER(WHERE joined<=now()-interval '35 days') AS mature35,
 count(*) FILTER(WHERE joined<=now()-interval '35 days' AND paid35) AS paid35
FROM owner_metrics GROUP BY 1,2 HAVING count(*)>=5 ORDER BY 1,2;
ROLLBACK;
