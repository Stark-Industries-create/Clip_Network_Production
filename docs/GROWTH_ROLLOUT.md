# Speed and conversion rollout

## Roadmap audit

| Roadmap item | Local implementation | Remaining external check |
|---|---|---|
| 1. Messages and invites | Existing plan-targeted placements, dismissal and referral card | Review copy before publishing any message |
| 2. Limits when checkout is off | Billing plan metadata, invite picker, copy link, hidden header upgrade, reset date | Confirm provider readiness settings |
| 3. Referral reward | Home uses downloads, approvals or posts. A payout creates an in-app owner notice in the reward transaction. | Verify actual referral uptake |
| 4. Growth report | Growth view combines existing activation and retention data with source counts, first-clip time, day-seven monitoring and referrals | Compare actual cohorts |
| 5. Return summary | A three-day gap in the same browser prompts review of newly finished clips still awaiting approval | Review retention after rollout |
| 6. First-party counts | Middleware counts public document loads and tagged email landings without identifying recipients | Configure the trusted endpoint and private key |
| 7. Value at the limit | Plan picker shows monthly clips made and posted, reset day and added recording hours | Verify paid conversion |
| 8. Annual billing | Existing Creem product checks, yearly pricing, interval selection and return handling | Confirm product IDs and run a provider test checkout |
| 9. Payment recovery | Opt-in day-five reminder and existing optional Starter downgrade alongside cancellation | Approve billing mail separately and verify provider behavior |

The 500-workspace synthetic run took 129 ms to segment the cohort and 34 ms for the baseline report. Preview took 194 ms, excluding 100 recent checkouts. The remaining 400 split into 326 offer assignments and 74 holdouts. No email claims were created. These fixture counts do not estimate the actual reachable audience.

## Prepare staging

Run `node scripts/check-growth-compose.mjs` to verify the production and standalone worker settings with dummy values. This renders Compose configuration without starting services. Review any existing yearly Creem IDs in the production environment before release. Compose now forwards them to the API. Leave them blank unless the corresponding product is verified. Monthly product discovery continues when monthly IDs are blank.

Review existing growth flags before upgrading. Payment reminders and portrait framing default to off but explicitly configured values now take effect. Leave campaign approval empty until sending is authorized.

### Read-only Creem test verification

Build the API first. Put the test store's `CREEM_API_KEY` and monthly and yearly product settings in the ignored `apps/api/.env` file. Run `node --env-file=apps/api/.env apps/api/scripts/check-creem-test.mjs` from the repository root. Shell variables take precedence over the file. The script refuses a missing or live key before making requests. It only reads active products from the test API. It checks billing interval, currency, recurring type and price, and flags missing, ambiguous or mismatched products. Unconfigured optional yearly products are reported separately. Exit zero means all six mappings passed.

This check never creates products, customers, checkouts or webhooks. The integration tests use a simulated provider for checkout, signed events, changes and cancellation. They cannot verify the provider account, actual payment redirects or webhook delivery.

The current checkout provider is Creem. The Dodo examples in the original growth roadmap predate that change. Keep production product IDs and credentials out of local tests.

Apply `20270217000000_growth_counters` with the earlier migrations. Set the same private `GROWTH_COUNTER_SECRET` on web, API and lifecycle workers only when enabling counts. Set `GROWTH_COUNTER_API_ORIGIN` on web to the trusted internal API origin. Leave both unset to disable collection. The counter table stores UTC day, fixed category, fixed page or campaign family, and count. Guide paths share one category. Email links use a family tag. Visits count document requests, including repeat visits and possible automated email scans. These counts cannot identify unique recipients or reliably attribute individual payments. Signups use the existing first-touch cookie.

Keep `GROWTH_PAYMENT_REMINDERS` unset until billing email is approved separately. Setting it to `true` on a lifecycle worker enables a payment reminder starting 120 hours after the first unpaid Creem failure, before the seven-day grace ends. Pauses with zero amounts, recovered accounts, disabled billing notices and unverified owners are excluded. The growth campaign allowlist does not govern this billing reminder.

On Free, verify the header and plan picker both with and without configured checkout. The invite action grants clips after the friend's first completed render. It does not grant recording hours. The existing referral cap applies. Return summaries use browser storage per user and workspace, so the first visit from another browser has no earlier timestamp.

Run `node apps/api/scripts/check-growth-migrations.mjs` from the repository root first. It uses the Prisma CLI's embedded PostgreSQL in memory, seeds an old lifecycle record, applies the migration history and checks legacy status, stage storage, trial uniqueness, quota and cleanup. This is independent of the configured database. The CLI dependency layout may change on Prisma upgrades.

1. Back up PostgreSQL. Test restoring the backup on an isolated instance. Apply the normal migration sequence including `20270215000000_lifecycle_stage_batches` and `20270216000000_monitor_trial`. Generate the matching Prisma client and rebuild the engine, API, workers and web app together.
2. Keep new flags off and `GROWTH_APPROVED_CAMPAIGNS` empty. Use a mail sink and sandbox checkout in staging. Existing lifecycle emails have their own sending rules.
3. Check Admin Analytics for Free segments, stage p50/p95 and hosted usage. Set `WORKER_SLOT_USD_PER_HOUR` and `HOSTED_ASR_USD_PER_HOUR` from actual rates. Processing estimates exclude other costs such as storage and egress.

## Measure speed

For the one-hour media and Docker end-to-end checks, see [Local Docker and video benchmarks](GROWTH_BENCHMARKS.md).

Run `node --import tsx scripts/bench-growth.ts 500` in apps/api with Node 24. The script creates a temporary SQLite database and injects authenticated requests in process. It checks segmentation, the no-offer path and campaign preview. One local run classified 500 workspaces in 91 ms. Across 500 requests per concurrency level, p95 was 190, 51, 112, 198 and 383 ms at 10, 25, 50, 100 and 200 concurrent requests respectively. The first group includes warm-up. Preview took 80 ms and excluded 100 recent checkouts. All 400 remaining owners were counted once with zero email claims.

The same script with 1,000 workspaces classified them in 150 ms. Preview took 286 ms and counted 641 offer and 159 holdout owners while excluding 200 recent checkouts. Request batches remain 500 requests at each concurrency level regardless of workspace count.

For a local media check, set `BENCH_RENDER=true` and run `vitest run src/__tests__/editing-v3.test.ts` in apps/api. FFmpeg and ffprobe must be installed. Set both output flags below to false, true, true, then false in separate runs. This tests a generated eight-second source, mocked storage and real local encoding. The fixture checks audio and video duration within 150 ms and output widths of 1080 and 540 pixels. Local render times in that order were 2,461, 2,092, 2,133 and 2,305 ms. The mean dropped 11.4% on this fixture. Two samples per setting cannot predict production latency or isolate the effect of each flag.

For staging, replay the same consented recordings on comparable workers. Capture queue wait, time to first playable clip, total completion, errors, memory, CPU/GPU and cost before changing one flag at a time. Check captions, audio sync, watermark, resolution, thumbnails and failed upload cleanup. Compare cold and warm runs separately.

- Start with `PIPELINE_PARALLEL_OUTPUTS`, then test `PIPELINE_DUAL_ENCODING` alone and together.
- Test `PIPELINE_SIGNAL_CACHE` with repeated and changed sources. Test `PIPELINE_FAST_FIRST_RENDER` against normal output.
- Use `PIPELINE_HOSTED_FIRST_PASS` only with approved provider access and budget. Verify fallback with the provider unavailable.
- Exercise `WORKER_SPLIT_CONCURRENCY` and `WORKER_DELAYED_RETRIES` with mixed jobs, blocked recordings and worker restarts.

## Review conversion

- Admin Email has a read-only audience preview. Check copy, owner counts and holdout before authorizing any sends. A workspace count can differ from a count of distinct reachable owners.
- Test `GROWTH_BEHAVIORAL_OFFERS` on the API. Check workspace and billing interval through checkout cancellation and return. Verify paid and unauthorized users receive no offer.
- Test `GROWTH_AUTOMATION_TRIAL` on API and workers together. Verify explicit start, one creator, new recordings only, seven-day expiry, two hours and five clips, stop, and no automatic posting or payment.
- The `limit` template targets Free owners at 100% of the current clip allowance, including referral credits. It shows the next UTC monthly reset and links to the Starter checkout page. It takes priority over HD and analysis offers. If it is disabled, those owners are skipped. Existing cooldowns and one assignment per owner per campaign still apply.
- A nonempty `GROWTH_APPROVED_CAMPAIGNS` can trigger real mail on the next lifecycle run. Use only approved comma-separated keys from `limit,hd,analysis,channel,unwatched`. Match the API preview configuration to the lifecycle worker. Validate public app URL, unsubscribe signing, provider and preferences. Each run allows up to ten growth send attempts.
- About 20% of eligible owners are withheld from growth email by stable assignment. Existing lifecycle messages and in-app offers are outside that holdout. The table groups workspaces by first accepted message or holdout in the trailing 30 days. It excludes workspaces with owners in both groups. Each workspace counts once, with activations measured within 14 days afterward. Pending workspaces stay out of both conversion denominators until day 14. Provider acceptance does not establish inbox delivery. Treat small cohorts as directional.
- Trial usage means at least one reserved clip. Confirm actual render completion separately. Trial results count distinct subscriptions within 14 days of start for workspaces with a full observation period. A stopped preview remains in its original cohort. Preview and email results may describe the same subscribers, so do not add their totals.

## Roll back

Clear campaign approval, disable affected flags and restart the relevant processes. Drain jobs before reverting binaries. Keep additive tables and email claims for retry safety. Check queued jobs, trial state, outstanding leases and accepted provider IDs before resuming. Disabling flags cannot recall accepted emails.
