import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const sourcePath = new URL("../src/index.js", import.meta.url);
const sourceText = readFileSync(sourcePath, "utf8");
const executableSource = sourceText
  .replace('import { DurableObject } from "cloudflare:workers";', "")
  .replace("export class SchedulerState", "class SchedulerState")
  .replace("export default {", "const defaultWorker = {");

class MockDurableObject {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}

const SchedulerState = new Function(
  "DurableObject",
  `${executableSource}\nreturn SchedulerState;`,
)(MockDurableObject);

function makeContext(db) {
  const sql = {
    exec(query, ...params) {
      const firstToken = query.trim().split(/\s+/, 1)[0].toUpperCase();
      if (["SELECT", "PRAGMA", "EXPLAIN"].includes(firstToken)) {
        const statement = db.prepare(query);
        return { toArray: () => statement.all(...params) };
      }
      if (params.length === 0) db.exec(query);
      else db.prepare(query).run(...params);
      return { toArray: () => [] };
    },
  };
  const ctx = {
    alarmCalls: [],
    storage: {
      sql,
      setAlarm: async (time) => ctx.alarmCalls.push(time),
      deleteAlarm: async () => {},
    },
    blockConcurrencyWhile(callback) {
      this.ready = Promise.resolve().then(callback);
      return this.ready;
    },
  };
  return ctx;
}

function seedLegacyRows(db, firstDate, currentDate) {
  db.exec(`
    CREATE TABLE dispatches (
      run_key TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      lease_until INTEGER NOT NULL,
      detail TEXT
    )
  `);
  const insert = db.prepare(
    "INSERT INTO dispatches (run_key, status, updated_at, lease_until, detail) VALUES (?, ?, ?, 0, NULL)",
  );
  for (let day = new Date(`${firstDate}T00:00:00Z`); day < new Date(`${currentDate}T00:00:00Z`); day.setUTCDate(day.getUTCDate() + 1)) {
    const dateKey = day.toISOString().slice(0, 10);
    insert.run(`morning-review:${dateKey}`, "completed_success", day.getTime());
    insert.run(`closing-signals:${dateKey}`, "completed_failure", day.getTime());
  }
}

function currentRiyadhDateKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Riyadh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function addDateDays(dateKey, delta) {
  return new Date(Date.parse(`${dateKey}T00:00:00Z`) + delta * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

async function makeMigratedState(db, env = {}) {
  const ctx = makeContext(db);
  const state = new SchedulerState(ctx, env);
  await ctx.ready;
  return state;
}

test("preserves one active monitor per task and suppresses a new run until the old alert path is handled", async () => {
  const db = new DatabaseSync(":memory:");
  seedLegacyRows(db, "2026-01-01", "2026-12-07");
  const state = await makeMigratedState(db);

  const columns = db.prepare("PRAGMA table_info(dispatches)").all().map((column) => column.name);
  assert.ok(columns.includes("riyadh_date"));
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM dispatches").get().count, 680);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM dispatches WHERE riyadh_date IS NULL").get().count, 680);
  assert.doesNotMatch(sourceText, /UPDATE dispatches\s+SET riyadh_date/);

  const firstClaim = await state.claim("morning-review:2026-12-07", 1_796_716_800_000, 30_000);
  assert.equal(firstClaim.claimed, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM dispatches").get().count, 581);
  const duplicateClaim = await state.claim("morning-review:2026-12-07", 1_796_716_800_001, 30_000);
  assert.deepEqual(duplicateClaim, { claimed: false, reason: "claim_in_flight" });
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM dispatches").get().count, 581);

  state.complete("morning-review:2026-12-07", "accepted", 1_796_716_800_000, "{}");
  const otherTask = await state.claim("closing-signals:2026-12-07", 1_796_716_800_002, 30_000);
  assert.equal(otherTask.claimed, true);
  state.complete("closing-signals:2026-12-07", "accepted", 1_796_716_800_002, "{}");
  const activateBacklog = db.prepare(
    "UPDATE dispatches SET status = 'accepted', updated_at = ?, lease_until = 0, detail = NULL, riyadh_date = ? WHERE run_key = ?",
  );
  activateBacklog.run(1_796_544_000_000, "2026-12-05", "morning-review:2026-12-05");
  activateBacklog.run(1_796_630_400_000, "2026-12-06", "morning-review:2026-12-06");
  assert.deepEqual(state.activeRows().map((row) => row.run_key), [
    "morning-review:2026-12-05",
    "closing-signals:2026-12-07",
  ]);

  const nextDateAttempt = await state.claim("morning-review:2026-12-08", 1_796_803_200_000, 30_000);
  assert.deepEqual(nextDateAttempt, {
    claimed: false,
    reason: "previous_monitor_pending",
    previousRunKey: "morning-review:2026-12-05",
  });
  assert.equal(state.ctx.alarmCalls.length, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM dispatches WHERE run_key = ?").get("morning-review:2026-12-08").count, 0);
  assert.equal(db.prepare("SELECT status FROM dispatches WHERE run_key = ?").get("morning-review:2026-12-07").status, "accepted");
  assert.ok(state.activeRows().length <= 2);

  state.complete("morning-review:2026-12-05", "completed_success", 1_796_803_200_000, "{}");
  const middleBacklogAttempt = await state.claim("morning-review:2026-12-08", 1_796_803_200_001, 30_000);
  assert.deepEqual(middleBacklogAttempt, {
    claimed: false,
    reason: "previous_monitor_pending",
    previousRunKey: "morning-review:2026-12-06",
  });
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM dispatches WHERE run_key = ?").get("morning-review:2026-12-08").count, 0);

  state.complete("morning-review:2026-12-06", "completed_success", 1_796_803_200_001, "{}");
  const latestBacklogAttempt = await state.claim("morning-review:2026-12-08", 1_796_803_200_002, 30_000);
  assert.deepEqual(latestBacklogAttempt, {
    claimed: false,
    reason: "previous_monitor_pending",
    previousRunKey: "morning-review:2026-12-07",
  });
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM dispatches WHERE run_key = ?").get("morning-review:2026-12-08").count, 0);

  state.complete("morning-review:2026-12-07", "completed_success", 1_796_803_200_001, "{}");
  const resumedClaim = await state.claim("morning-review:2026-12-08", 1_796_803_200_003, 30_000);
  assert.equal(resumedClaim.claimed, true);
  assert.equal(db.prepare("SELECT status FROM dispatches WHERE run_key = ?").get("morning-review:2026-12-08").status, "in_flight");

  db.close();
});

test("keeps a prior-date failure row through timeout alert requests and prunes it on the next day", async () => {
  const db = new DatabaseSync(":memory:");
  const state = await makeMigratedState(db, { GH_TOKEN: "local-test-token" });
  const today = currentRiyadhDateKey();
  const yesterday = addDateDays(today, -1);
  const tomorrow = addDateDays(today, 1);
  const now = Date.now();
  const acceptedAt = new Date(now - 7 * 60 * 60 * 1000).toISOString();
  const runKey = `closing-signals:${yesterday}`;
  const detail = {
    runKey,
    taskKey: "closing-signals",
    workflow: "daily.yml",
    alertWorkflow: "schedule-watchdog.yml",
    acceptedAt,
    alerts: {},
  };
  const insert = db.prepare(
    "INSERT INTO dispatches (run_key, status, updated_at, lease_until, detail, riyadh_date) VALUES (?, ?, ?, ?, ?, ?)",
  );
  insert.run(runKey, "accepted", now - 7 * 60 * 60 * 1000, 0, JSON.stringify(detail), yesterday);
  insert.run(`morning-review:${yesterday}`, "completed_success", now, 0, null, yesterday);

  assert.equal(state.pruneOldDispatches(today), 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM dispatches").get().count, 1);
  assert.equal(db.prepare("SELECT status FROM dispatches WHERE run_key = ?").get(runKey).status, "accepted");

  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const method = init.method ?? "GET";
    calls.push({ method, url: String(input) });
    if (method === "GET") {
      return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
    }
    return new Response(null, { status: 204 });
  };
  try {
    await state.alarm();
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(calls.map((call) => call.method), ["GET", "POST", "POST"]);
  assert.ok(calls[1].url.includes("schedule-watchdog.yml/dispatches"));
  assert.ok(calls[2].url.includes("schedule-watchdog.yml/dispatches"));
  assert.equal(db.prepare("SELECT status FROM dispatches WHERE run_key = ?").get(runKey).status, "monitor_timeout");
  assert.equal(state.pruneOldDispatches(today), 0);
  assert.equal(state.pruneOldDispatches(tomorrow), 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM dispatches").get().count, 0);
  db.close();
});

test("uses query indexes and limits legacy cleanup to 100 rows per Riyadh date", async () => {
  const db = new DatabaseSync(":memory:");
  seedLegacyRows(db, "2026-09-01", "2026-12-07");
  const state = await makeMigratedState(db);

  const indexes = db.prepare("PRAGMA index_list(dispatches)").all().map((index) => index.name);
  assert.ok(indexes.includes("dispatches_active_by_run_key"));
  assert.ok(indexes.includes("dispatches_terminal_by_riyadh_date"));
  assert.ok(indexes.includes("dispatches_legacy_terminal_by_date"));

  const activePlan = db.prepare(`
    EXPLAIN QUERY PLAN
    SELECT run_key, status, updated_at, lease_until, detail, riyadh_date
    FROM dispatches INDEXED BY dispatches_active_by_run_key
    WHERE run_key >= ? AND run_key < ?
      AND status IN ('accepted', 'waiting_for_run', 'queued', 'in_progress', 'monitor_error')
    ORDER BY run_key LIMIT 1
  `).all("morning-review:", "morning-review;");
  assert.ok(activePlan.some((row) => String(row.detail).includes("dispatches_active_by_run_key")));

  const datedPlan = db.prepare(`
    EXPLAIN QUERY PLAN SELECT run_key FROM dispatches INDEXED BY dispatches_terminal_by_riyadh_date
    WHERE riyadh_date < ?
      AND status NOT IN ('accepted', 'waiting_for_run', 'queued', 'in_progress', 'monitor_error') LIMIT ?
  `).all("2026-12-07", 100);
  assert.ok(datedPlan.some((row) => String(row.detail).includes("dispatches_terminal_by_riyadh_date")));

  const legacyPlan = db.prepare(`
    EXPLAIN QUERY PLAN SELECT run_key FROM dispatches INDEXED BY dispatches_legacy_terminal_by_date
    WHERE riyadh_date IS NULL AND substr(run_key, -10) < ?
      AND status NOT IN ('accepted', 'waiting_for_run', 'queued', 'in_progress', 'monitor_error') LIMIT ?
  `).all("2026-12-07", 100);
  assert.ok(legacyPlan.some((row) => String(row.detail).includes("dispatches_legacy_terminal_by_date")));

  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM dispatches").get().count, 194);
  assert.equal(state.pruneOldDispatches("2026-12-07"), 100);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM dispatches").get().count, 94);
  assert.equal(state.pruneOldDispatches("2026-12-07"), 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM dispatches").get().count, 94);
  assert.equal(state.pruneOldDispatches("2026-12-08"), 94);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM dispatches").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM scheduler_meta").get().count, 1);

  db.close();
});
