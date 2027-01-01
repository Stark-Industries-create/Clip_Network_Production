# Free owner recovery and conversion

## What changes

Free owners can resume failed recordings before the first completed clip. Stopped jobs offer an upload fallback. Scheduled retries keep the existing job. Allowance holds and moments ready lead back to the recording workflow. No new background queue, quota reservation or billing transaction runs on a dashboard visit.

Eligible owners can preview a scored recent clip and download it through the existing quality and entitlement checks. A download counts when the browser receives the signed attachment. The app cannot confirm a disk write. A missing preview event does not establish that a person never watched a clip.

The automatic sales dialog at playback end is removed. Manual plan comparisons are separate from upgrade impressions for Free workspaces. The local style option remembers caption, framing and sound toggles by user and workspace on the current device. These baseline changes apply outside the recovery experiment too.

## Experiment controls

Use Admin > Analytics > Growth. Server settings cap the sample and permit each experiment. The pause switch takes effect on the next offer request. Keep the existing 5% recovery cohort while validating. Keep contextual offers, trials, new free limits, promotional pricing and outbound campaigns disabled. No live changes are part of this patch.

When testing contextual offers separately, avoid running recovery concurrently. Both use the same deterministic owner buckets. Compare each setting with its contemporaneous control. Percent changes create another reporting group. Groups can overlap and must never be added. At 100% no control remains.

The report begins on eligible dashboard visits after rollout. It does not backfill historical exposure. Each owner contributes their first eligible workspace per setting. Follow-up counts workspace actions after assignment, including collaborators. A free owner who later pays stays in the denominator. Returns require a submission, preview or download from 24 hours to under seven days after assignment. Use only mature assignments for that rate. The report covers the most recent 30 days and flags truncation.

## Recording blockers

The report counts each currently Free enrolled workspace with no completed clip once, using the latest requested recording. The status is current, while activity totals cover the reporting window. A pending retry is not a permanent failure. Unknown means the stored message cannot establish a cause. Never infer a cause from an attempt count.

New first-recording diagnostics use fixed messages for storage, network, media, transcript and audio failures. The worker does not expose internal paths or provider responses in those messages. No historical job is requeued by this change.

## Decisions

1. Check for incorrect workspace access, duplicate invitations, billing changes, failed downloads and increased rendering failures. Pause on any regression.
2. Compare downloads per assigned owner, repeat downloads, and seven-day return rates. Inspect sample sizes and uncertainty. The 5% pilot is a safety check. Do not infer conversion lift from a handful of visitors.
3. Review checkout starts, activations, still-active subscriptions and refunds with equal follow-up windows. Do not interpret a comparison view as a sale. Record counts before changing the sample.
4. If results justify expansion, test one change at a time with a holdout. Do not automatically increase exposure. Count a target subscriber only once across settings. The previous 671-person census is a point-in-time count, not a persistent membership list.

## Local checks

Run the workspace build, typecheck and tests. Run the isolated PostgreSQL growth scenario twice with TEST_GROWTH_PILOT false and true. The scenario rejects non-fixture databases and email credentials. It uses simulated billing events only.
