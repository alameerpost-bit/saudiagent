import { DurableObject } from "cloudflare:workers";

const REPOSITORY = "alameerpost-bit/saudiagent";
const GITHUB_API = "https://api.github.com";
const RIYADH_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu"];
const STATE_OBJECT_NAME = "saudi-agent-scheduler";
const STATUS_POLL_MS = 60 * 1000;
const QUEUED_ALERT_MS = 10 * 60 * 1000;
const LONG_RUNNING_ALERT_MS = 60 * 60 * 1000;
const MONITOR_ERROR_ALERT_MS = 15 * 60 * 1000;
const MAX_MONITOR_MS = 6 * 60 * 60 * 1000;
const ACTIVE_STATUSES = ["accepted", "waiting_for_run", "queued", "in_progress", "monitor_error"];
const ACTIVE_STATUS_SQL = ACTIVE_STATUSES.map((status) => `'${status}'`).join(", ");
const MAX_PRUNE_ROWS_PER_DAY = 100;

const TASKS = {
  morning: {
    key: "morning-review",
    workflow: "morning-review.yml",
    alertWorkflow: "schedule-review-watchdog.yml",
    label: "Morning price review",
    hour: 10,
    minute: 15,
    latestMinute: 30,
  },
  closing: {
    key: "closing-signals",
    workflow: "daily.yml",
    alertWorkflow: "schedule-watchdog.yml",
    label: "Daily closing signals",
    hour: 16,
    minute: 15,
    latestMinute: 30,
  },
};

function riyadhParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Riyadh",
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  return Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
}

function riyadhDateKey(parts) {
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function taskForScheduledTime(parts) {
  if (!RIYADH_WEEKDAYS.includes(parts.weekday)) return null;
  return Object.values(TASKS).find(
    (task) => Number(parts.hour) === task.hour && Number(parts.minute) === task.minute,
  ) ?? null;
}

function isWithinTaskWindow(parts, task) {
  if (!RIYADH_WEEKDAYS.includes(parts.weekday)) return false;
  const minuteOfDay = Number(parts.hour) * 60 + Number(parts.minute);
  const start = task.hour * 60 + task.minute;
  return minuteOfDay >= start && minuteOfDay <= start + (task.latestMinute - task.minute);
}

function apiHeaders(env) {
  if (!env.GH_TOKEN) throw new Error("Missing GH_TOKEN secret; GitHub API request was not attempted.");
  return {
    Accept: "application/vnd.github+json",
    "User-Agent": "saudi-agent-scheduler",
    Authorization: `Bearer ${env.GH_TOKEN}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  };
}

function runKeyFor(task, dateKey) {
  return `${task.key}:${dateKey}`;
}

function expectedDisplayMarker(runKey) {
  return `scheduler-${runKey}`;
}

async function dispatchWorkflow(env, task, dateKey) {
  const runKey = runKeyFor(task, dateKey);
  const url = `${GITHUB_API}/repos/${REPOSITORY}/actions/workflows/${task.workflow}/dispatches`;
  const response = await fetch(url, {
    method: "POST",
    headers: apiHeaders(env),
    body: JSON.stringify({
      ref: "main",
      inputs: {
        cloudflare_scheduled: "true",
        scheduler_run_key: runKey,
      },
    }),
  });

  if (response.status !== 204) {
    const body = (await response.text()).slice(0, 1200);
    throw new Error(`GitHub workflow dispatch failed: HTTP ${response.status}; ${body}`);
  }

  const acceptedAt = new Date().toISOString();
  console.log(JSON.stringify({
    event: "github_workflow_dispatched",
    repository: REPOSITORY,
    workflow: task.workflow,
    task: task.key,
    riyadh_date: dateKey,
    scheduler_run_key: runKey,
    accepted_at: acceptedAt,
  }));
  return { runKey, acceptedAt };
}

async function findWorkflowRun(env, task, detail) {
  const query = new URLSearchParams({ branch: "main", event: "workflow_dispatch", per_page: "100" });
  const url = `${GITHUB_API}/repos/${REPOSITORY}/actions/workflows/${task.workflow}/runs?${query}`;
  const response = await fetch(url, { headers: apiHeaders(env) });
  if (!response.ok) {
    const body = (await response.text()).slice(0, 800);
    throw new Error(`GitHub run lookup failed: HTTP ${response.status}; ${body}`);
  }

  const data = await response.json();
  if (!Array.isArray(data.workflow_runs)) throw new Error("GitHub returned an invalid workflow run list.");
  const marker = expectedDisplayMarker(detail.runKey);
  return data.workflow_runs.find((run) =>
    run.event === "workflow_dispatch"
    && run.head_branch === "main"
    && typeof run.display_title === "string"
    && run.display_title.includes(marker)
    && Number.isFinite(Date.parse(run.created_at ?? ""))
    && Date.parse(run.created_at) >= Date.parse(detail.acceptedAt) - 5 * 60 * 1000
  ) ?? null;
}

async function dispatchMonitorAlert(env, task, detail, kind) {
  const url = `${GITHUB_API}/repos/${REPOSITORY}/actions/workflows/${task.alertWorkflow}/dispatches`;
  const runId = detail.runId == null ? "" : String(detail.runId);
  const runUrl = typeof detail.runUrl === "string" ? detail.runUrl : "";
  const response = await fetch(url, {
    method: "POST",
    headers: apiHeaders(env),
    body: JSON.stringify({
      ref: "main",
      inputs: {
        monitor_alert: "true",
        monitor_alert_kind: kind,
        monitor_alert_task: task.key,
        monitor_alert_status: kind === "run_not_found" || (kind === "monitor_timeout" && detail.stateStatus === "waiting_for_run")
          ? "not_found"
          : kind === "monitor_error"
            ? "monitor_error"
            : detail.githubStatus ?? detail.stateStatus ?? "monitor_error",
        monitor_alert_conclusion: detail.conclusion ?? "",
        monitor_alert_run_id: runId,
        monitor_alert_run_url: runUrl,
        monitor_alert_key: `${detail.runKey}:${kind}`,
      },
    }),
  });

  if (response.status === 204) return { state: "accepted", httpStatus: 204 };
  const body = (await response.text()).slice(0, 800);
  if (response.status === 429) return { state: "retry", httpStatus: 429, error: body };
  if (response.status >= 500) return { state: "unknown", httpStatus: response.status, error: body };
  return { state: "failed", httpStatus: response.status, error: body };
}

function parseDetail(value) {
  try {
    const parsed = JSON.parse(value ?? "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export class SchedulerState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS dispatches (
          run_key TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          lease_until INTEGER NOT NULL,
          detail TEXT,
          riyadh_date TEXT
        )
      `);
      const columns = new Set(
        ctx.storage.sql.exec("PRAGMA table_info(dispatches)").toArray().map((column) => column.name),
      );
      if (!columns.has("riyadh_date")) {
        ctx.storage.sql.exec("ALTER TABLE dispatches ADD COLUMN riyadh_date TEXT");
      }
      ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS scheduler_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      ctx.storage.sql.exec(`
        CREATE INDEX IF NOT EXISTS dispatches_active_by_run_key ON dispatches(run_key)
        WHERE status IN (${ACTIVE_STATUS_SQL})
      `);
      ctx.storage.sql.exec(`
        CREATE INDEX IF NOT EXISTS dispatches_terminal_by_riyadh_date ON dispatches(riyadh_date)
        WHERE status NOT IN (${ACTIVE_STATUS_SQL})
      `);
      ctx.storage.sql.exec(`
        CREATE INDEX IF NOT EXISTS dispatches_legacy_terminal_by_date ON dispatches(substr(run_key, -10))
        WHERE riyadh_date IS NULL AND status NOT IN (${ACTIVE_STATUS_SQL})
      `);
    });
  }

  async claim(runKey, now, leaseMs) {
    const dateKey = runKey.slice(-10);
    this.pruneOldDispatches(dateKey);
    const taskPrefix = runKey.slice(0, -10);
    const previousActive = this.activeRows().find((row) =>
      row.run_key.startsWith(taskPrefix)
      && row.run_key !== runKey
      && (row.riyadh_date ?? row.run_key.slice(-10)) < dateKey
    );
    if (previousActive) {
      await this.ctx.storage.setAlarm(now + STATUS_POLL_MS);
      return { claimed: false, reason: "previous_monitor_pending", previousRunKey: previousActive.run_key };
    }

    const rows = this.ctx.storage.sql
      .exec("SELECT status, lease_until FROM dispatches WHERE run_key = ?", runKey)
      .toArray();
    const current = rows[0];
    if (current?.status === "in_flight") {
      if (current.lease_until > now) return { claimed: false, reason: "claim_in_flight" };
    } else if (current && !["failed", "dispatch_failed"].includes(current.status)) {
      return { claimed: false, reason: "already_claimed" };
    }

    this.ctx.storage.sql.exec(
      `INSERT INTO dispatches (run_key, status, updated_at, lease_until, detail, riyadh_date)
       VALUES (?, 'in_flight', ?, ?, NULL, ?)
       ON CONFLICT(run_key) DO UPDATE SET
         status = 'in_flight', updated_at = excluded.updated_at,
         lease_until = excluded.lease_until, detail = NULL,
         riyadh_date = excluded.riyadh_date`,
      runKey, now, now + leaseMs, dateKey,
    );
    return { claimed: true, reason: "claimed" };
  }

  complete(runKey, status, now, detail = null) {
    this.ctx.storage.sql.exec(
      "UPDATE dispatches SET status = ?, updated_at = ?, lease_until = 0, detail = ? WHERE run_key = ?",
      status, now, detail, runKey,
    );
    return { ok: true, status };
  }

  async acceptDispatch(runKey, detail, now) {
    this.complete(runKey, "accepted", now, JSON.stringify(detail));
    await this.ctx.storage.setAlarm(now + STATUS_POLL_MS);
    return { ok: true, status: "accepted" };
  }

  getState(runKey) {
    const rows = this.ctx.storage.sql
      .exec("SELECT run_key, status, updated_at, lease_until, detail FROM dispatches WHERE run_key = ?", runKey)
      .toArray();
    return rows[0] ?? null;
  }

  activeRows() {
    const rows = [];
    for (const task of Object.values(TASKS)) {
      const lowerBound = `${task.key}:`;
      const upperBound = `${task.key};`;
      // Run keys end in an ISO date. The partial index skips terminal history;
      // selecting the oldest active row per task preserves backlog without an unbounded scan.
      rows.push(...this.ctx.storage.sql.exec(
        `SELECT run_key, status, updated_at, lease_until, detail, riyadh_date
         FROM dispatches INDEXED BY dispatches_active_by_run_key
         WHERE run_key >= ? AND run_key < ? AND status IN (${ACTIVE_STATUS_SQL})
         ORDER BY run_key LIMIT 1`,
        lowerBound,
        upperBound,
      ).toArray());
    }
    return rows;
  }

  pruneOldDispatches(dateKey) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
      throw new Error("Invalid Riyadh date for dispatch retention.");
    }
    const alreadyPruned = this.ctx.storage.sql
      .exec("SELECT value FROM scheduler_meta WHERE key = ?", "last_retention_prune_date")
      .toArray()[0]?.value;
    if (alreadyPruned === dateKey) return 0;

    const dated = this.ctx.storage.sql.exec(
      `SELECT run_key FROM dispatches INDEXED BY dispatches_terminal_by_riyadh_date
       WHERE riyadh_date < ? AND status NOT IN (${ACTIVE_STATUS_SQL})
       LIMIT ?`,
      dateKey,
      MAX_PRUNE_ROWS_PER_DAY,
    ).toArray();
    const remaining = MAX_PRUNE_ROWS_PER_DAY - dated.length;
    const legacy = remaining > 0
      ? this.ctx.storage.sql.exec(
        `SELECT run_key FROM dispatches INDEXED BY dispatches_legacy_terminal_by_date
         WHERE riyadh_date IS NULL
           AND substr(run_key, -10) < ?
           AND status NOT IN (${ACTIVE_STATUS_SQL})
         LIMIT ?`,
        dateKey,
        remaining,
      ).toArray()
      : [];
    const runKeys = [...dated, ...legacy].map((row) => row.run_key);

    // Mark the daily budget before deletion so a failed delete cannot trigger another batch today.
    this.ctx.storage.sql.exec(
      `INSERT INTO scheduler_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      "last_retention_prune_date",
      dateKey,
    );
    if (runKeys.length > 0) {
      const placeholders = runKeys.map(() => "?").join(", ");
      this.ctx.storage.sql.exec(`DELETE FROM dispatches WHERE run_key IN (${placeholders})`, ...runKeys);
    }
    return runKeys.length;
  }

  async persistMonitor(runKey, status, detail, now = Date.now()) {
    detail.stateStatus = status;
    this.complete(runKey, status, now, JSON.stringify(detail));
  }

  async recordAlert(env, task, runKey, detail, kind, now) {
    detail.alerts ??= {};
    const current = detail.alerts[kind];
    if (current && ["accepted", "unknown", "failed", "dispatching"].includes(current.state)) return;
    if (current?.state === "retry" && current.attempt >= 5) {
      detail.alerts[kind] = { ...current, state: "failed", error: "Retry limit reached after HTTP 429." };
      await this.persistMonitor(runKey, detail.stateStatus ?? "monitor_error", detail, now);
      return;
    }

    const attempt = (current?.attempt ?? 0) + 1;
    detail.alerts[kind] = { state: "dispatching", attempt, updatedAt: new Date(now).toISOString() };
    await this.persistMonitor(runKey, detail.stateStatus ?? "monitor_error", detail, now);

    let result;
    try {
      result = await dispatchMonitorAlert(env, task, detail, kind);
    } catch (error) {
      result = { state: "unknown", error: String(error?.message ?? error).slice(0, 500) };
    }

    detail.alerts[kind] = {
      ...detail.alerts[kind],
      ...result,
      updatedAt: new Date(Date.now()).toISOString(),
    };
    if (result.state === "accepted") {
      console.log(JSON.stringify({ event: "github_monitor_alert_accepted", task: task.key, kind, run_id: detail.runId ?? null }));
    } else {
      console.error(JSON.stringify({ event: "github_monitor_alert_not_confirmed", task: task.key, kind, ...result }));
    }
    await this.persistMonitor(runKey, detail.stateStatus ?? "monitor_error", detail, Date.now());
  }

  async alarm() {
    const now = Date.now();
    const rows = this.activeRows();

    for (const row of rows) {
      const detail = parseDetail(row.detail);
      const task = Object.values(TASKS).find((item) => item.key === detail.taskKey);
      if (!task || !detail.runKey || !Number.isFinite(Date.parse(detail.acceptedAt))) {
        detail.lastError = "Missing or invalid persisted monitoring metadata.";
        await this.persistMonitor(row.run_key, "monitor_error", detail, now);
        continue;
      }

      let run;
      try {
        run = await findWorkflowRun(this.env, task, detail);
        detail.lastError = null;
        detail.lastErrorAt = null;
      } catch (error) {
        const message = String(error?.message ?? error).slice(0, 800);
        detail.lastError ??= message;
        detail.lastErrorAt ??= new Date(now).toISOString();
        await this.persistMonitor(row.run_key, "monitor_error", detail, now);
        if (now - Date.parse(detail.acceptedAt) >= MONITOR_ERROR_ALERT_MS) {
          await this.recordAlert(this.env, task, row.run_key, detail, "monitor_error", now);
        }
        if (now - Date.parse(detail.acceptedAt) >= MAX_MONITOR_MS) {
          await this.recordAlert(this.env, task, row.run_key, detail, "monitor_timeout", now);
          await this.persistMonitor(row.run_key, "monitor_timeout", detail, now);
        }
        continue;
      }

      if (!run) {
        await this.persistMonitor(row.run_key, "waiting_for_run", detail, now);
        if (now - Date.parse(detail.acceptedAt) >= QUEUED_ALERT_MS) {
          await this.recordAlert(this.env, task, row.run_key, detail, "run_not_found", now);
        }
        if (now - Date.parse(detail.acceptedAt) >= MAX_MONITOR_MS) {
          await this.recordAlert(this.env, task, row.run_key, detail, "monitor_timeout", now);
          await this.persistMonitor(row.run_key, "monitor_timeout", detail, now);
        }
        continue;
      }

      detail.runId = run.id;
      detail.runUrl = run.html_url ?? "";
      detail.githubRawStatus = run.status ?? "unknown";
      detail.githubStatus = run.status === "queued"
        ? "queued"
        : run.status === "completed"
          ? "completed"
          : ["in_progress", "waiting", "requested", "pending"].includes(run.status)
            ? "in_progress"
            : "monitor_error";
      detail.conclusion = run.conclusion ?? (run.status === "completed" ? "unknown" : null);
      detail.runCreatedAt = run.created_at ?? null;
      detail.runStartedAt = run.run_started_at ?? run.started_at ?? null;
      detail.runAttempt = run.run_attempt ?? null;
      detail.lastObservedAt = new Date(now).toISOString();
      detail.lastError = null;
      detail.lastErrorAt = null;

      if (run.status === "completed") {
        if (run.conclusion === "success") {
          await this.persistMonitor(row.run_key, "completed_success", detail, now);
        } else {
          await this.persistMonitor(row.run_key, "completed_failure", detail, now);
          await this.recordAlert(this.env, task, row.run_key, detail, "completed_failure", now);
        }
        continue;
      }

      if (run.status === "queued") {
        await this.persistMonitor(row.run_key, "queued", detail, now);
        const queuedAt = Date.parse(run.created_at ?? detail.acceptedAt);
        if (Number.isFinite(queuedAt) && now - queuedAt >= QUEUED_ALERT_MS) {
          await this.recordAlert(this.env, task, row.run_key, detail, "queued_timeout", now);
        }
      } else if (run.status === "in_progress" || run.status === "waiting" || run.status === "requested" || run.status === "pending") {
        await this.persistMonitor(row.run_key, "in_progress", detail, now);
        const startedAt = Date.parse(run.run_started_at ?? run.started_at ?? run.created_at ?? detail.acceptedAt);
        if (Number.isFinite(startedAt) && now - startedAt >= LONG_RUNNING_ALERT_MS) {
          await this.recordAlert(this.env, task, row.run_key, detail, "long_running", now);
        }
      } else {
        detail.lastError = `Unrecognized GitHub run status: ${String(run.status).slice(0, 80)}`;
        await this.persistMonitor(row.run_key, "monitor_error", detail, now);
      }

      if (now - Date.parse(detail.acceptedAt) >= MAX_MONITOR_MS) {
        await this.recordAlert(this.env, task, row.run_key, detail, "monitor_timeout", now);
        await this.persistMonitor(row.run_key, "monitor_timeout", detail, now);
      }
    }

    if (this.activeRows().length > 0) {
      await this.ctx.storage.setAlarm(Date.now() + STATUS_POLL_MS);
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }
}

function publicDispatchState(latest) {
  if (!latest) return null;
  const detail = parseDetail(latest.detail);
  return {
    status: latest.status,
    updatedAt: new Date(latest.updated_at).toISOString(),
    workflowRunId: detail.runId == null ? null : String(detail.runId),
    workflowStatus: detail.githubStatus ?? null,
    conclusion: detail.conclusion ?? null,
    runUrl: detail.runUrl || null,
    alerts: detail.alerts ?? {},
    detail: detail.lastError ?? null,
  };
}

async function runScheduled(env, scheduledTime) {
  const scheduledParts = riyadhParts(new Date(scheduledTime));
  const task = taskForScheduledTime(scheduledParts);
  const dateKey = riyadhDateKey(scheduledParts);

  if (!task) {
    console.warn(JSON.stringify({
      event: "unrecognized_scheduled_invocation",
      riyadh_date: dateKey,
      riyadh_time: `${scheduledParts.hour}:${scheduledParts.minute}`,
      action: "skipped",
    }));
    return;
  }

  const currentParts = riyadhParts();
  if (riyadhDateKey(currentParts) !== dateKey || !isWithinTaskWindow(currentParts, task)) {
    console.warn(JSON.stringify({
      event: "scheduled_invocation_outside_guard_window",
      task: task.key,
      riyadh_date: dateKey,
      scheduled_time: `${scheduledParts.hour}:${scheduledParts.minute}`,
      current_riyadh_date: riyadhDateKey(currentParts),
      current_riyadh_time: `${currentParts.hour}:${currentParts.minute}`,
      action: "skipped",
    }));
    return;
  }

  const runKey = runKeyFor(task, dateKey);
  const state = env.SCHEDULER_STATE.getByName(STATE_OBJECT_NAME);
  const now = Date.now();
  const claim = await state.claim(runKey, now, 30 * 60 * 1000);

  if (!claim.claimed) {
    const previousPending = claim.reason === "previous_monitor_pending";
    console.warn(JSON.stringify({
      event: previousPending ? "dispatch_blocked_by_previous_monitor" : "duplicate_dispatch_suppressed",
      task: task.key,
      riyadh_date: dateKey,
      previous_run_key: claim.previousRunKey ?? null,
      action: previousPending ? "monitor_alarm_rescheduled_for_watchdog_fallback" : "skipped",
    }));
    return;
  }

  let dispatchAccepted = false;
  try {
    const { acceptedAt } = await dispatchWorkflow(env, task, dateKey);
    dispatchAccepted = true;
    const monitoringDetail = {
      runKey,
      taskKey: task.key,
      workflow: task.workflow,
      alertWorkflow: task.alertWorkflow,
      acceptedAt,
      alerts: {},
    };
    try {
      await state.acceptDispatch(runKey, monitoringDetail, Date.now());
    } catch (error) {
      monitoringDetail.lastError = `Initial monitor persistence failed: ${String(error?.message ?? error).slice(0, 500)}`;
      try {
        await state.acceptDispatch(runKey, monitoringDetail, Date.now());
      } catch (retryError) {
        console.error(JSON.stringify({ event: "github_monitor_state_persist_failed", task: task.key, detail: String(retryError?.message ?? retryError).slice(0, 500) }));
      }
      throw new Error("GitHub accepted the dispatch, but monitor persistence failed; dispatch will not be retried automatically.");
    }
  } catch (error) {
    const detail = String(error?.message ?? error).slice(0, 1500);
    if (!dispatchAccepted) {
      const httpStatus = Number(/HTTP (\d{3})/.exec(detail)?.[1] ?? 0);
      const definitelyRejected = (httpStatus >= 400 && httpStatus < 500) || detail.includes("Missing GH_TOKEN");
      await state.complete(runKey, definitelyRejected ? "dispatch_failed" : "dispatch_uncertain", Date.now(), JSON.stringify({ lastError: detail }));
    }
    console.error(JSON.stringify({
      event: "github_workflow_dispatch_failed",
      task: task.key,
      workflow: task.workflow,
      riyadh_date: dateKey,
      detail,
    }));
    throw error;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== "GET" || url.pathname !== "/health") {
      return new Response("Not Found", { status: 404 });
    }

    const parts = riyadhParts();
    const dateKey = riyadhDateKey(parts);
    const state = env.SCHEDULER_STATE.getByName(STATE_OBJECT_NAME);
    const dispatches = {};
    for (const task of Object.values(TASKS)) {
      const latest = await state.getState(runKeyFor(task, dateKey));
      dispatches[task.key] = publicDispatchState(latest);
    }

    return Response.json({
      service: "saudi-agent-scheduler",
      status: "ok",
      timezone: "Asia/Riyadh",
      schedule: [
        { task: TASKS.morning.key, workflow: TASKS.morning.workflow, time: "10:15 Sunday-Thursday" },
        { task: TASKS.closing.key, workflow: TASKS.closing.workflow, time: "16:15 Sunday-Thursday" },
      ],
      githubTokenConfigured: Boolean(env.GH_TOKEN),
      monitoring: { pollIntervalSeconds: STATUS_POLL_MS / 1000, queuedAlertMinutes: QUEUED_ALERT_MS / 60000, longRunningAlertMinutes: LONG_RUNNING_ALERT_MS / 60000, maxHours: MAX_MONITOR_MS / 3600000 },
      today: dateKey,
      dispatches,
      tradingExecutionEnabled: false,
    });
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runScheduled(env, controller.scheduledTime));
  },
};
