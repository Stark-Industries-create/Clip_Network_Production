# Free owner pilots

Base revision `ed00758`. Local QA only. No catalog updates or migrations.
Leave the existing billing products, webhook endpoint, invoice processing and email configuration alone.

## Controls

All new controls default off. The server uses a stable owner bucket for
`GROWTH_PILOT_PERCENT` (integer 0 through 100). Use one experiment at a time.
Retain the same control population for 35 days. A small pilot tests safety, not conversion lift.

| Switch | Behavior | How to stop |
| --- | --- | --- |
| GROWTH_FREE_RECOVERY | Resume a recent recording or review an unseen clip. Recovery dismissal is separate from declining an upgrade. | Disable the switch. |
| GROWTH_CONTEXTUAL_OFFERS | Requires existing behavioral offers. Records observed limits, distinguishes manually opened pricing, allows optional dismissal feedback for one hour. | Disable the switch. Existing behavioral offers keep their previous rules. |
| GROWTH_TRIAL_PILOT | Requires GROWTH_AUTOMATION_TRIAL. Checks recent downloads, prior enrollment, paid queue and a conservative cap of 20 trial records including historical trials. | Set percentage to zero to pause intake. Keep pilot enforcement and service for active trials. Turning off enforcement alone reopens the legacy path. |
| GROWTH_NEW_FREE_HD | Requires matching web build disclosure and API and worker settings. Only explicitly enrolled new Free accounts get one HD clip. Never apply retroactively. | Turn off on API and worker and rebuild the web disclosure. Existing enrollment records remain, so review before reactivation. |
| GROWTH_STARTER_PREVIEW | Local test environment only. Excluded from production Compose. | Disable preview. Preserve outstanding checkout records for reconciliation. |

## Admin console

Analytics → Growth shows recovery and contextual offers. Both are disabled by default.
Only super admins may pause or resume a server-approved experiment with a valid nonzero
cohort. A pause persists across restarts and is checked on each new offer request.
An unreadable pause setting suppresses the experiment. Changes are audited in the same
transaction. Existing behavioral offers keep their own rules. To remove approval, turn
off the corresponding server switch. The console cannot change trial access, HD limits,
cohort size, Creem prices, promotions or email delivery.

## Starter checkout rehearsal

Use isolated fixtures, mocked transport and test credentials only. Set
`GROWTH_PROMO_INTERVAL` to `month` or `year` and supply the matching
`GROWTH_TEST_MONTH_CODE` or `GROWTH_TEST_YEAR_CODE` through test configuration.
Never log codes. Require verified eligible owners and a prior regular impression
between one and 30 days ago. One reservation per owner across workspaces.
Ambiguous failures keep the reservation. Never automatically retry at full price.

Monthly fixtures model $15 then $29 per month. Annual fixtures assume $180
upfront and $180 at each yearly renewal. Confirm annual renewal policy before any sale.
Signed fixture tests check amounts recorded from events, not provider discount behavior.
Block release until an isolated Creem sandbox proves actual totals, tax, next charge date,
one-time versus recurring duration, product restrictions, owner binding, no stacking,
cancellation, refund, replay and abandoned checkout reconciliation. A portable reusable
discount code is a release blocker. Do not remove the production guard to test this.

## Evidence and stop conditions

Run the repository build, typechecks and tests, then the API migration smoke test.
Run docker-compose.growth-test.yml separately with TEST_GROWTH_PILOT true and false
using disposable local PostgreSQL. Never point fixtures at a customer database.
Use apps/api/scripts/growth-benchmark.sql with the actual UTC activation timestamp
and a read-only connection after a full 24 hours. Compare similar durations, failures,
missing results and sample counts. Paid invoice counts do not prove retention.
Review paid p90 separately. Pause expansion for a >20% regression across two
comparable windows. Stop immediately on incorrect billing, paid access changes,
duplicate posting, cross-workspace exposure, lost unlocks or unexpected email.
Keep fulfillment and earned access running. Never delete customer records for rollback.
