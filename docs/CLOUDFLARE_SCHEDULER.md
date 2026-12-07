# Cloudflare external scheduler

## Role and safety boundary

Cloudflare Worker `saudi-agent-scheduler` is the external scheduler and status monitor for the two primary daily jobs. It dispatches the matching GitHub Actions workflow and then polls its run status from a SQLite-backed Durable Object alarm; it does **not** run the Python recommendation engine, access Sahm, create recommendations, or place orders. The Python engine and all market-data and Telegram credentials remain inside GitHub Actions. Trading execution remains disabled.

The primary workflows, `.github/workflows/morning-review.yml` and `.github/workflows/daily.yml`, use `workflow_dispatch` rather than GitHub's own `schedule` event, preventing duplicate scheduled starts. Their GitHub watchdogs remain scheduled at 10:45 and 16:30 Riyadh as fallbacks. The watchdog checks for the matching primary run and dispatches that workflow with `watchdog_fallback` if no run exists. They also accept a monitor-only dispatch that sends a validated status alert and exits without running fallback logic.

## Schedule

Cloudflare cron expressions are UTC; the Worker independently checks the scheduled event and its current Riyadh time before dispatching:

| Riyadh time, Sunday–Thursday | UTC cron | GitHub Actions workflow | Task |
|---|---|---|---|
| 10:15 | `15 7 * * SUN-THU` | `morning-review.yml` | Review previous recommendations |
| 16:15 | `15 13 * * SUN-THU` | `daily.yml` | Generate closing-session recommendations |

Each workflow receives the `cloudflare_scheduled` input. For the closing workflow, this input permits the existing time guard to accept the intended scheduled run even if the Worker dispatch arrives shortly after 16:00. A manual run without this input remains subject to the existing safeguards. The Worker refuses dispatch if an invocation arrives outside the same Riyadh date or the 15-minute window beginning at its corresponding scheduled time.

## Idempotency

A SQLite-backed Durable Object stores a separate dispatch record for each task and Riyadh calendar date, while allowing at most one unresolved monitor for each task. It leases a record while dispatching and allows a definite dispatch failure to be retried within the guard window. If a previous date's monitor for the same task is still active, the Worker preserves it, schedules its alarm again, and skips creating a new monitor row or dispatch. The existing GitHub watchdog remains the same-day fallback at 10:45 or 16:30. This prevents a prolonged monitor outage from building an unbounded queue or overwriting a pending failure alert. The Worker passes the unique `scheduler_run_key` into the workflow's display title, so it can find the exact GitHub Actions run after the dispatch endpoint returns HTTP 204.

If the dispatch request has an ambiguous network or HTTP 5xx outcome, the Worker records `dispatch_uncertain` and will not automatically send the same task/date again; this favors avoiding duplicate runs over retrying an outcome GitHub may already have accepted. Explicit 4xx rejections and missing-token cases remain retryable within the existing dispatch window.

A successful GitHub API response means only that GitHub accepted the workflow dispatch; it does not mean a recommendation was generated or delivered. The Durable Object checks GitHub once per minute and stores `waiting_for_run`, `queued`, `in_progress`, `completed_success`, or `completed_failure` as applicable. If the accepted dispatch has no matching run after 10 minutes, or a run remains queued for 10 minutes, it sends one alert through the matching existing GitHub watchdog workflow. A non-success conclusion sends an alert immediately; a run still in progress after 60 minutes also sends one alert. If GitHub status cannot be read for 15 minutes, it sends a monitoring-error alert. Monitoring stops after six hours, with a final timeout alert. Alert request state is persisted before/after dispatch so confirmed or ambiguous attempts are not repeated; HTTP 429 responses may be retried. `GET /health` reports the current state, run ID/link, alert delivery state, and thresholds.

The notification workflow uses the existing GitHub Actions Telegram secrets. No Telegram token is added to Cloudflare and no paid service or package is introduced. The two scheduled watchdog times and the two primary Worker cron times remain unchanged.

## Free-plan usage bound

The claim guard blocks a new run for a task while any older monitor for that task is active. Active-row reads return only the oldest unresolved row per task using a partial index; any pre-fix active backlog is kept and drained oldest-first, not discarded. This prevents future runs from adding to that backlog and bounds each scan to at most two returned rows total. After old active and terminal history is drained, a caught-up scheduler has at most four dispatch rows: two active monitors plus up to two terminal rows for the current Riyadh date.

The schema migration adds the date column without a full-table backfill. Old rows with a null date are identified from the date suffix in `run_key`. Partial indexes limit active-monitor and terminal-history scans; each Riyadh date, cleanup selects and deletes at most 100 terminal rows and records the date in one `scheduler_meta` row. Cleanup runs only from a scheduled claim, not on every alarm, so old terminal history drains without a one-day deletion spike. The first creation of these indexes on an existing database is a one-time migration cost proportional to the existing table; the daily estimate below is for steady-state usage.

For the background scheduler, two six-hour monitoring windows at one-minute intervals produce at most 720 alarm events/day. With Cloudflare's six automatic retries, budget seven invocations per event: at most 5,040 Durable Objects requests/day. Including four normal RPCs for the two daily dispatches gives 5,044/day (5.05% of the 100,000/day Free limit). Each alarm makes two indexed scans, each returning at most two rows (one per task): at most 20,160 SQL row reads/day. The two daily claims add at most four active-row reads; cleanup selects/deletes at most 100 terminal rows/day, plus one metadata lookup/update and dispatch lookups. Budget less than 20,400 row reads/day (0.408% of the 5,000,000/day Free limit). A conservative per-alarm write ceiling is 13 rows (up to six updates per monitor for two tasks plus one `setAlarm()`), or 65,520/day. Add at most 100 cleanup deletes, one metadata write, and up to six daily dispatch/claim writes: below 65,700 row writes/day (65.7% of the 100,000/day Free limit). Any pre-existing active backlog is retained and handled oldest-first; it can delay current dispatches for the same task, but the query/read/write ceiling does not increase with its size. These estimates exclude unrelated account workloads, arbitrary external `/health` polling, and one-time index construction; no account-wide ceiling can be guaranteed from this repository alone. The Free limits reset at 00:00 UTC; exceeding a Free limit causes further operations of that type to fail rather than incurring paid overage. See Cloudflare's [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), [alarm behavior](https://developers.cloudflare.com/durable-objects/api/alarms/), and [metrics and analytics](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/).

The local retention/index regression test uses Node's built-in SQLite module and does not contact GitHub or Cloudflare: `node --disable-warning=ExperimentalWarning --test cloudflare/scheduler/tests/storage-retention.test.mjs`. Actual account billing tier and unrelated account usage are not inferred from this repository; keep the existing Worker on Free.

## Required secret

Set the Cloudflare Worker secret `GH_TOKEN`. Use a GitHub fine-grained personal access token restricted to this repository with:

- Actions: Read and write

The token is used to dispatch `morning-review.yml` and `daily.yml`, dispatch monitor-only alerts to the existing watchdog workflows, and read Actions run status. It requires Actions: Read and write; no repository contents permission is required. Never put it in Git, Wrangler configuration, source code, or chat. Set it through the Cloudflare dashboard or `wrangler secret put GH_TOKEN`.

Until `GH_TOKEN` is configured, the Worker safely refuses to dispatch and records a failure in its logs/state.

## Deployment, after review

This branch is a draft; do not deploy the Worker as part of this change. After the draft is reviewed and merged, a separate authorized deployment should:

1. Deploy `wrangler.jsonc` and `src/index.js` with the Cloudflare Workers deployment workflow or Wrangler.
2. Set `GH_TOKEN` as a Worker secret.
3. Confirm `GET https://saudi-agent-scheduler.<account-subdomain>.workers.dev/health` reports `githubTokenConfigured: true` and both task schedules.
4. Verify dispatch logs at the next scheduled times and confirm each intended workflow is accepted by GitHub.
5. Keep the GitHub-native watchdog schedules until Cloudflare dispatches have been verified; the primary workflows themselves should remain without GitHub `schedule` triggers to avoid duplicates.

## Operational guarantees

- The Worker can dispatch only the two named GitHub workflows and includes no market, broker, Sahm, or Telegram credentials.
- No automated trade execution is enabled.
- This draft neither runs GitHub Actions nor deploys the Worker.
