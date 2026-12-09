# Cloudflare external scheduler

## Role and safety boundary

Cloudflare Worker `saudi-agent-scheduler` is the external scheduler for the two primary daily jobs. It only dispatches the matching GitHub Actions workflow; it does **not** run the Python recommendation engine, access Sahm, create recommendations, or place orders. The Python engine and all market-data and Telegram credentials remain inside GitHub Actions. Trading execution remains disabled.

The primary workflows, `.github/workflows/morning-review.yml` and `.github/workflows/daily.yml`, use `workflow_dispatch` rather than GitHub's own `schedule` event, preventing duplicate scheduled starts. Their GitHub watchdogs remain scheduled at 10:45 and 16:30 Riyadh as fallbacks. The watchdog checks for the matching primary run and dispatches that workflow with `watchdog_fallback` if no run exists.

## Schedule

Cloudflare cron expressions are UTC; the Worker independently checks the scheduled event and its current Riyadh time before dispatching:

| Riyadh time, Sunday–Thursday | UTC cron | GitHub Actions workflow | Task |
|---|---|---|---|
| 10:30 | `30 7 * * SUN-THU` | `morning-review.yml` | Review previous recommendations |
| 16:15 | `15 13 * * SUN-THU` | `daily.yml` | Generate closing-session recommendations |

Each workflow receives the `cloudflare_scheduled` input. For the closing workflow, this input permits the existing time guard to accept the intended scheduled run even if the Worker dispatch arrives shortly after 16:00. A manual run without this input remains subject to the existing safeguards. The Worker refuses dispatch outside the same Riyadh date or its task's guard window; the morning window is 10:30–10:44, leaving the unchanged 10:45 GitHub watchdog as fallback.

## Idempotency

A SQLite-backed Durable Object stores a separate dispatch record for each task and Riyadh calendar date. It leases the record while dispatching, suppresses duplicate successful dispatches, and allows a failed dispatch to be retried on a later delivery within the guard window. `GET /health` reports both task schedules, whether `GH_TOKEN` is configured, and the current day's dispatch status for each task.

A successful GitHub API response means only that GitHub accepted the workflow dispatch; it does not mean a recommendation was generated or delivered. The existing GitHub watchdog workflows and schedules remain unchanged in this draft.

## Required secret

Set the Cloudflare Worker secret `GH_TOKEN`. Use a GitHub fine-grained personal access token restricted to this repository with:

- Actions: Read and write

The token is used only to call GitHub's `workflow_dispatch` endpoint for `morning-review.yml` and `daily.yml`; no repository contents permission is required. Never put it in Git, Wrangler configuration, source code, or chat. Set it through the Cloudflare dashboard or `wrangler secret put GH_TOKEN`.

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
