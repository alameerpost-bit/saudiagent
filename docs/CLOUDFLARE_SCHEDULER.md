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

A SQLite-backed Durable Object stores a separate dispatch record for each task and Riyadh calendar date. It leases the record while dispatching, suppresses duplicate accepted dispatches, and allows a failed dispatch to be retried on a later delivery within the guard window. The Worker passes the unique `scheduler_run_key` into the workflow's display title, so it can find the exact GitHub Actions run after the dispatch endpoint returns HTTP 204.

If the dispatch request has an ambiguous network or HTTP 5xx outcome, the Worker records `dispatch_uncertain` and will not automatically send the same task/date again; this favors avoiding duplicate runs over retrying an outcome GitHub may already have accepted. Explicit 4xx rejections and missing-token cases remain retryable within the existing dispatch window.

A successful GitHub API response means only that GitHub accepted the workflow dispatch; it does not mean a recommendation was generated or delivered. The Durable Object checks GitHub once per minute and stores `waiting_for_run`, `queued`, `in_progress`, `completed_success`, or `completed_failure` as applicable. If the accepted dispatch has no matching run after 10 minutes, or a run remains queued for 10 minutes, it sends one alert through the matching existing GitHub watchdog workflow. A non-success conclusion sends an alert immediately; a run still in progress after 60 minutes also sends one alert. If GitHub status cannot be read for 15 minutes, it sends a monitoring-error alert. Monitoring stops after six hours, with a final timeout alert. Alert request state is persisted before/after dispatch so confirmed or ambiguous attempts are not repeated; HTTP 429 responses may be retried. `GET /health` reports the current state, run ID/link, alert delivery state, and thresholds.

The notification workflow uses the existing GitHub Actions Telegram secrets. No Telegram token is added to Cloudflare and no paid service or package is introduced. The two scheduled watchdog times and the two primary Worker cron times remain unchanged.

The monitor uses only the existing SQLite-backed Durable Object. Cloudflare counts an alarm invocation as a Durable Object request and each `setAlarm()` as one SQL row write; at a one-minute interval and six-hour cap, two worst-case monitored runs use about 720 alarm invocations per day, far below the Workers Free allowances (100,000 Durable Object requests/day and 100,000 SQL row writes/day). See Cloudflare's [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) and [alarm behavior](https://developers.cloudflare.com/durable-objects/api/alarms/). Actual account billing tier is not inferred from this repository; keep the existing Worker on Free.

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
