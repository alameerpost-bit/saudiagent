import { DurableObject } from "cloudflare:workers";

const REPOSITORY = "alameerpost-bit/saudiagent";
const GITHUB_API = "https://api.github.com";
const RIYADH_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu"];
const STATE_OBJECT_NAME = "saudi-agent-scheduler";

const TASKS = {
  morning: {
    key: "morning-review",
    workflow: "morning-review.yml",
    label: "Morning price review",
    hour: 10,
    minute: 15,
    latestMinute: 30,
  },
  closing: {
    key: "closing-signals",
    workflow: "daily.yml",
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

export class SchedulerState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS dispatches (
          run_key TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          lease_until INTEGER NOT NULL,
          detail TEXT
        )
      `);
    });
  }

  claim(runKey, now, leaseMs) {
    const rows = this.ctx.storage.sql
      .exec("SELECT status, lease_until FROM dispatches WHERE run_key = ?", runKey)
      .toArray();
    const current = rows[0];
    if (current?.status === "dispatched") return false;
    if (current?.status === "in_flight" && current.lease_until > now) return false;

    this.ctx.storage.sql.exec(
      `INSERT INTO dispatches (run_key, status, updated_at, lease_until, detail)
       VALUES (?, 'in_flight', ?, ?, NULL)
       ON CONFLICT(run_key) DO UPDATE SET
         status = 'in_flight', updated_at = excluded.updated_at,
         lease_until = excluded.lease_until, detail = NULL`,
      runKey, now, now + leaseMs,
    );
    return true;
  }

  complete(runKey, status, now, detail = null) {
    this.ctx.storage.sql.exec(
      "UPDATE dispatches SET status = ?, updated_at = ?, lease_until = 0, detail = ? WHERE run_key = ?",
      status, now, detail, runKey,
    );
    return { ok: true, status };
  }

  getState(runKey) {
    const rows = this.ctx.storage.sql
      .exec("SELECT run_key, status, updated_at, lease_until, detail FROM dispatches WHERE run_key = ?", runKey)
      .toArray();
    return rows[0] ?? null;
  }
}

async function dispatchWorkflow(env, task, dateKey) {
  if (!env.GH_TOKEN) {
    throw new Error("Missing GH_TOKEN secret; GitHub dispatch was not attempted.");
  }

  const url = `${GITHUB_API}/repos/${REPOSITORY}/actions/workflows/${task.workflow}/dispatches`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "saudi-agent-scheduler",
      Authorization: `Bearer ${env.GH_TOKEN}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ref: "main",
      inputs: { cloudflare_scheduled: "true" },
    }),
  });

  if (response.status !== 204) {
    const body = (await response.text()).slice(0, 1200);
    throw new Error(`GitHub workflow dispatch failed: HTTP ${response.status}; ${body}`);
  }
  console.log(JSON.stringify({
    event: "github_workflow_dispatched",
    repository: REPOSITORY,
    workflow: task.workflow,
    task: task.key,
    riyadh_date: dateKey,
    accepted_at: new Date().toISOString(),
  }));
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

  const runKey = `${task.key}:${dateKey}`;
  const state = env.SCHEDULER_STATE.getByName(STATE_OBJECT_NAME);
  const now = Date.now();
  const claimed = await state.claim(runKey, now, 10 * 60 * 1000);

  if (!claimed) {
    console.log(JSON.stringify({ event: "duplicate_dispatch_suppressed", task: task.key, riyadh_date: dateKey }));
    return;
  }

  try {
    await dispatchWorkflow(env, task, dateKey);
    await state.complete(runKey, "dispatched", Date.now());
  } catch (error) {
    const detail = String(error?.message ?? error).slice(0, 1500);
    await state.complete(runKey, "failed", Date.now(), detail);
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
      const latest = await state.getState(`${task.key}:${dateKey}`);
      dispatches[task.key] = latest ? {
        status: latest.status,
        updatedAt: new Date(latest.updated_at).toISOString(),
        detail: latest.detail,
      } : null;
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
      today: dateKey,
      dispatches,
      tradingExecutionEnabled: false,
    });
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runScheduled(env, controller.scheduledTime));
  },
};
