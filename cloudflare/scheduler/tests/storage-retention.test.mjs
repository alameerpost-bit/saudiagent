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
    storage: {
      sql,
      setAlarm: async () => {},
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

function previousDateKey(dateKey) {
  return new Date(Date.parse(`${dateKey}T00:00:00Z`) - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

async function makeMigratedState(db, env = {}) {
  const ctx = makeContext(db);
  const state = new SchedulerState(ctx, env);
  await ctx.ready;
  return state;
}

test("migrates old rows, prunes prior Riyadh dates, and retains today's task rows", async () => {
  const db = new DatabaseSync(":memory:");
  seedLegacyRows(db, "2026-01-01", "2026-12-07");
  const state = await makeMigratedState(db);

  const columns = db.prepare("PRAGMA table_info(dispatches)").all().map((column) => column.name);
  assert.ok(columns.includes("riyadh_date"));
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM dispatches").get().count, 680);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM dispatches WHERE riyadh_date = ''").get().count, 0);

  assert.equal(state.claim("morning-review:2026-12-07", 1_796_716_800_000, 30_000), true);
  state.complete("morning-review:2026-12-07", "accepted", 1_796_716_800_000, "{}");
  assert.equal(state.claim("morning-review:2026-12-07", 1_796_716_800_001, 30_000), false);
  assert.equal(state.claim("closing-signals:2026-12-07", 1_796_716_800_002, 30_000), true);

  const rows = db.prepare("SELECT run_key, riyadh_date FROM dispatches ORDER BY run_key").all();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.riyadh_date), ["2026-12-07", "2026-12-07"]);
  assert.equal(state.activeRows().length, 1);

  assert.equal(state.claim("morning-review:2026-12-08", 1_796_803_200_000, 30_000), true);
  const nextDayRows = db.prepare("SELECT run_key, riyadh_date, status FROM dispatches ORDER BY riyadh_date, run_key").all();
  assert.equal(nextDayRows.length, 2);
  assert.deepEqual(nextDayRows.map((row) => row.riyadh_date), ["2026-12-07", "2026-12-08"]);
  assert.equal(nextDayRows.find((row) => row.riyadh_date === "2026-12-07").status, "accepted");
  assert.equal(nextDayRows.find((row) => row.riyadh_date === "2026-12-08").run_key, "morning-review:2026-12-08");

  db.close();
});

test("preserves an old active row until its timeout alerts are dispatched", async () => {
  const db = new DatabaseSync(":memory:");
  const state = await makeMigratedState(db, { GH_TOKEN: "local-test-token" });
  const today = currentRiyadhDateKey();
  const yesterday = previousDateKey(today);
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

  state.pruneOldDispatches(today);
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
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM dispatches").get().count, 0);
  db.close();
});

test("creates query indexes and prunes terminal rows using the date index", async () => {
  const db = new DatabaseSync(":memory:");
  seedLegacyRows(db, "2026-11-01", "2026-12-07");
  const state = await makeMigratedState(db);

  const indexes = db.prepare("PRAGMA index_list(dispatches)").all().map((index) => index.name);
  assert.ok(indexes.includes("dispatches_by_status"));
  assert.ok(indexes.includes("dispatches_by_riyadh_date"));

  const activePlan = db.prepare(`
    EXPLAIN QUERY PLAN
    SELECT run_key, status, updated_at, lease_until, detail
    FROM dispatches
    WHERE status IN (?, ?, ?, ?, ?)
  `).all("accepted", "waiting_for_run", "queued", "in_progress", "monitor_error");
  assert.ok(activePlan.some((row) => String(row.detail).includes("dispatches_by_status")));

  const datePlan = db.prepare(`
    EXPLAIN QUERY PLAN DELETE FROM dispatches
    WHERE riyadh_date < ? AND status NOT IN (?, ?, ?, ?, ?)
  `).all("2026-12-07", "accepted", "waiting_for_run", "queued", "in_progress", "monitor_error");
  assert.ok(datePlan.some((row) => String(row.detail).includes("dispatches_by_riyadh_date")));

  const alarmStart = sourceText.indexOf("async alarm() {");
  const alarmBody = sourceText.slice(alarmStart, sourceText.indexOf("\n  }\n}", alarmStart));
  const pruneOffsets = [...alarmBody.matchAll(/this\.pruneOldDispatches\(dateKey\)/g)].map((match) => match.index);
  assert.equal(pruneOffsets.length, 2);
  assert.ok(pruneOffsets[0] < alarmBody.indexOf("const rows = this.activeRows()"));
  assert.ok(pruneOffsets[1] > alarmBody.indexOf("for (const row of rows)"));
  assert.match(sourceText, /CREATE INDEX IF NOT EXISTS dispatches_by_status ON dispatches\(status\)/);
  assert.match(sourceText, /CREATE INDEX IF NOT EXISTS dispatches_by_riyadh_date ON dispatches\(riyadh_date\)/);

  state.pruneOldDispatches("2026-12-07");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM dispatches").get().count, 0);
  db.close();
});
