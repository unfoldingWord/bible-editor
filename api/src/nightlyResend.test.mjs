// Issue #1503: when today's nightly run died part way, a :00 tick of the */5
// poll cron between 10:00 and 20:00 UTC starts one export-only re-send,
// `resend-<day>`. Driven
// the way index.ts drives it: the dead-run detector first, then the re-send,
// on the same tick, against the real migration schema.
//
// Run from api/:
//   node --experimental-strip-types --no-warnings src/nightlyResend.test.mjs

import "./tsResolveHook.mjs";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const { runNightlyWatch } = await import("./nightlyRunWatch.ts");
const { runNightlyResend, nightlyResendDue } = await import("./nightlyResend.ts");

let failed = 0;
function eq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    console.error(`FAIL: ${msg}\n    expected ${JSON.stringify(expected)}\n    got      ${JSON.stringify(actual)}`);
    failed++;
  } else {
    console.log(`  ok: ${msg}`);
  }
}

function makeDb(sqlite) {
  const mk = (sql, args) => ({
    bind: (...a) => mk(sql, a),
    async all() {
      return { results: sqlite.prepare(sql).all(...args), success: true };
    },
    async first() {
      const r = sqlite.prepare(sql).all(...args);
      return r.length ? r[0] : null;
    },
    async run() {
      const r = sqlite.prepare(sql).run(...args);
      return { results: [], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
  });
  return { prepare: (sql) => mk(sql, []) };
}

const DAY = "2026-12-02";
const NIGHTLY = `nightly-${DAY}`;

// statusOf(id) gives the Workflows status of an instance; create() fails on a
// duplicate id the way Workflows does.
function freshEnv(statusOf = () => "errored") {
  const sqlite = new DatabaseSync(":memory:");
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(join(dir, f), "utf8"));
  }
  const created = [];
  const gets = [];
  const ids = new Set();
  const env = {
    DB: makeDb(sqlite),
    DCS_BASE_URL: "https://dcs.example.test",
    EXPORT_WORKFLOW: {
      async get(id) {
        gets.push(id);
        return { status: async () => ({ status: statusOf(id) }) };
      },
      async create(opts) {
        if (ids.has(opts.id)) throw new Error(`instance.already_exists: ${opts.id}`);
        ids.add(opts.id);
        created.push(opts);
        return { id: opts.id };
      },
    },
  };
  return { sqlite, env, created, gets };
}

const startRun = (sqlite, runId, occurredAt) =>
  sqlite
    .prepare(
      `INSERT INTO sync_run_log (run_id, event_key, event_type, status, occurred_at) VALUES (?, ?, 'run_started', 'started', ?)`,
    )
    .run(runId, `${runId}:run_started`, occurredAt);
const endRun = (sqlite, runId, status, occurredAt) =>
  sqlite
    .prepare(
      `INSERT INTO sync_run_log (run_id, event_key, event_type, status, occurred_at) VALUES (?, ?, 'run_completed', ?, ?)`,
    )
    .run(runId, `${runId}:run_completed`, status, occurredAt);

// One poll-cron tick as index.ts runs it: detector, then re-send.
async function tick(env, iso) {
  const t = Date.parse(iso);
  await runNightlyWatch(env, t);
  return runNightlyResend(env, t);
}

console.log("\n[#1503 re-send: time gate — :00 ticks 10:00 through 20:00 UTC]");
{
  for (const h of ["10", "11", "13", "20"]) {
    eq(nightlyResendDue(Date.parse(`2026-12-02T${h}:00:00Z`)), true, `${h}:00 UTC tick is due`);
  }
  eq(nightlyResendDue(Date.parse("2026-12-02T10:04:59Z")), true, "10:04:59 is still the :00 tick");
  for (const t of ["10:05", "13:30", "20:05", "11:55"]) {
    eq(nightlyResendDue(Date.parse(`2026-12-02T${t}:00Z`)), false, `${t} (minutes >= 5) is not due`);
  }
  for (const t of ["09:00", "09:55", "21:00", "06:00", "00:00"]) {
    eq(nightlyResendDue(Date.parse(`2026-12-02T${t}:00Z`)), false, `${t} is not due`);
  }
}

// The re-send's own first step writes run_started under its instance id.
const resendStarted = (sqlite) => startRun(sqlite, `resend-${DAY}`, Date.parse(`${DAY}T10:00:05Z`));
const insertCompleted = (sqlite, status, details, at) =>
  sqlite
    .prepare(
      `INSERT INTO sync_run_log (run_id, event_key, event_type, status, details_json, occurred_at)
       VALUES (?, ?, 'run_completed', ?, ?, ?)`,
    )
    .run(NIGHTLY, `${NIGHTLY}:run_completed`, status, JSON.stringify(details), at);

console.log("\n[#1503 re-send: a dead nightly run gets exactly one re-send]");
{
  const { sqlite, env, created } = freshEnv();
  startRun(sqlite, NIGHTLY, Date.parse(`${DAY}T05:30:00Z`));
  // Earlier ticks the same day: the detector records the death at 06:00, but
  // no re-send starts before 10:00.
  eq((await tick(env, `${DAY}T06:00:00Z`)).action, "not_due", "06:00 tick starts nothing");
  eq((await tick(env, `${DAY}T09:00:00Z`)).action, "not_due", "09:00 tick starts nothing");
  eq((await tick(env, `${DAY}T09:55:00Z`)).action, "not_due", "09:55 tick starts nothing");
  const res = await tick(env, `${DAY}T10:00:00Z`);
  eq(res, { action: "dispatched", day: DAY, id: `resend-${DAY}` }, "10:00 tick dispatches resend-<day>");
  eq(created, [{ id: `resend-${DAY}`, params: { exportOnly: true } }], "one create, exportOnly, fixed id");
  resendStarted(sqlite);
  eq((await tick(env, `${DAY}T10:05:00Z`)).action, "not_due", "10:05 tick starts nothing");
  // Count create() calls, not just successes: the run_started guard must stop
  // the create before the duplicate-id guard is reached.
  let createCalls = 0;
  const realCreate = env.EXPORT_WORKFLOW.create;
  env.EXPORT_WORKFLOW.create = async (o) => {
    createCalls++;
    return realCreate(o);
  };
  for (const h of ["11", "12", "20"]) {
    eq((await tick(env, `${DAY}T${h}:00:00Z`)).action, "already_dispatched", `${h}:00 sees the re-send's run_started`);
  }
  eq(createCalls, 0, "no create was attempted once the re-send had started");
  eq((await tick(env, `${DAY}T21:00:00Z`)).action, "not_due", "21:00 tick starts nothing");
  eq(created.length, 1, "still exactly one re-send");
}

console.log("\n[#1503 re-send: before its run_started lands, the duplicate id is the second guard]");
{
  const { sqlite, env, created } = freshEnv();
  startRun(sqlite, NIGHTLY, Date.parse(`${DAY}T05:30:00Z`));
  eq((await tick(env, `${DAY}T10:00:00Z`)).action, "dispatched", "10:00 dispatches");
  const dup = await runNightlyResend(env, Date.parse(`${DAY}T11:00:00Z`));
  eq(dup.action, "already_dispatched", "11:00 with no run_started yet hits the duplicate id, read as already done");
  eq(created.length, 1, "still exactly one re-send");
}

console.log("\n[#1503 re-send: a create that fails at 10:00 is retried at 11:00]");
{
  const { sqlite, env, created } = freshEnv();
  startRun(sqlite, NIGHTLY, Date.parse(`${DAY}T05:30:00Z`));
  const realCreate = env.EXPORT_WORKFLOW.create;
  env.EXPORT_WORKFLOW.create = async () => {
    throw new Error("internal error");
  };
  const realError = console.error;
  console.error = () => {};
  let first;
  try {
    first = await tick(env, `${DAY}T10:00:00Z`);
  } finally {
    console.error = realError;
  }
  eq(first.action, "dispatch_failed", "10:00 create fails");
  env.EXPORT_WORKFLOW.create = realCreate;
  eq((await tick(env, `${DAY}T11:00:00Z`)).action, "dispatched", "11:00 dispatches");
  eq(created.length, 1, "one re-send");
}

console.log("\n[#1503 re-send: a death recorded at 13:00 is re-sent at 13:00]");
{
  let status = "running";
  const { sqlite, env, created } = freshEnv(() => status);
  startRun(sqlite, NIGHTLY, Date.parse(`${DAY}T05:30:00Z`));
  for (const h of ["10", "11", "12"]) {
    eq((await tick(env, `${DAY}T${h}:00:00Z`)).action, "nightly_not_failed", `${h}:00: still running, nothing`);
  }
  status = "errored";
  eq((await tick(env, `${DAY}T13:00:00Z`)).action, "dispatched", "13:00: the detector records it and the re-send starts");
  eq(created.length, 1, "one re-send");
}

console.log("\n[#1503 re-send: a nightly that skipped its export phase (#1500 locked-books failure) counts as dead]");
{
  // ExportWorkflow.run() records this as completed_with_failures with
  // details.exportSkipped; the instance completes, so the detector never
  // writes a failed row for it.
  const { sqlite, env, created } = freshEnv(() => "complete");
  startRun(sqlite, NIGHTLY, Date.parse(`${DAY}T05:30:00Z`));
  insertCompleted(
    sqlite,
    "completed_with_failures",
    { itemCount: 0, successCount: 0, skipCount: 0, failureCount: 0, totalSteps: 0, exportSkipped: "locked-books failed: Too many API requests by single Worker invocation" },
    Date.parse(`${DAY}T05:50:00Z`),
  );
  eq((await tick(env, `${DAY}T10:00:00Z`)).action, "dispatched", "dispatched");
  eq(created.length, 1, "one re-send");
}

console.log("\n[#1503 re-send: completed_with_failures without exportSkipped does not count]");
{
  const { sqlite, env, created } = freshEnv(() => "complete");
  startRun(sqlite, NIGHTLY, Date.parse(`${DAY}T05:30:00Z`));
  insertCompleted(
    sqlite,
    "completed_with_failures",
    { itemCount: 330, successCount: 300, skipCount: 25, failureCount: 5, totalSteps: 330 },
    Date.parse(`${DAY}T06:50:00Z`),
  );
  eq((await tick(env, `${DAY}T10:00:00Z`)).action, "nightly_not_failed", "nothing dispatched");
  eq(created.length, 0, "no create");
}

console.log("\n[#1503 re-send: the detector's own record in the same 10:00 tick counts]");
{
  // The run was still `running` at 06:00-09:00 and errored just before 10:00:
  // the detector records it at 10:00, and the re-send in the same tick sees it.
  let status = "running";
  const { sqlite, env, created } = freshEnv(() => status);
  startRun(sqlite, NIGHTLY, Date.parse(`${DAY}T05:30:00Z`));
  await tick(env, `${DAY}T09:00:00Z`);
  status = "errored";
  eq((await tick(env, `${DAY}T10:00:00Z`)).action, "dispatched", "dispatched in the tick that recorded the death");
  eq(created.length, 1, "one re-send");
}

console.log("\n[#1503 re-send: a run's own failed run_completed counts too]");
{
  const { sqlite, env, created } = freshEnv(() => "errored");
  startRun(sqlite, NIGHTLY, Date.parse(`${DAY}T05:30:00Z`));
  endRun(sqlite, NIGHTLY, "failed", Date.parse(`${DAY}T05:50:00Z`));
  eq((await tick(env, `${DAY}T10:00:00Z`)).action, "dispatched", "dispatched");
  eq(created.length, 1, "one re-send");
}

console.log("\n[#1503 re-send: a nightly run that finished (even with failures) or is still running starts nothing]");
for (const [label, setup, statusOf] of [
  ["completed", (s) => endRun(s, NIGHTLY, "completed", Date.parse(`${DAY}T06:10:00Z`)), () => "complete"],
  ["completed_with_failures", (s) => endRun(s, NIGHTLY, "completed_with_failures", Date.parse(`${DAY}T06:10:00Z`)), () => "complete"],
  ["still running", () => {}, () => "running"],
]) {
  const { sqlite, env, created } = freshEnv(statusOf);
  startRun(sqlite, NIGHTLY, Date.parse(`${DAY}T05:30:00Z`));
  setup(sqlite);
  eq((await tick(env, `${DAY}T10:00:00Z`)).action, "nightly_not_failed", `${label}: nothing dispatched`);
  eq(created.length, 0, `${label}: no create`);
}

console.log("\n[#1503 re-send: no nightly run at all starts nothing]");
{
  const { env, created } = freshEnv();
  eq((await tick(env, `${DAY}T10:00:00Z`)).action, "nightly_not_failed", "nothing dispatched");
  eq(created.length, 0, "no create");
}

console.log("\n[#1503 re-send: a death recorded on a later day does not start a re-send]");
{
  // nightly-12-01 kept running past 12-01 10:00 and errored on 12-02; the
  // detector records it on 12-02. Neither day's 10:00 tick re-sends it.
  let status = "running";
  const { sqlite, env, created } = freshEnv(() => status);
  startRun(sqlite, "nightly-2026-12-01", Date.parse("2026-12-01T05:30:00Z"));
  eq((await tick(env, "2026-12-01T10:00:00Z")).action, "nightly_not_failed", "12-01 10:00: run still running, nothing");
  status = "errored";
  // 12-02's own nightly finished cleanly.
  startRun(sqlite, NIGHTLY, Date.parse(`${DAY}T05:30:00Z`));
  endRun(sqlite, NIGHTLY, "completed", Date.parse(`${DAY}T06:10:00Z`));
  await tick(env, `${DAY}T06:00:00Z`);
  eq(
    sqlite.prepare(`SELECT status FROM sync_run_log WHERE run_id = 'nightly-2026-12-01' AND event_type = 'run_completed'`).get()?.status,
    "failed",
    "setup: the 12-01 death is recorded on 12-02",
  );
  eq((await tick(env, `${DAY}T10:00:00Z`)).action, "nightly_not_failed", "12-02 10:00: the late-recorded 12-01 death starts nothing");
  eq(created.length, 0, "no create");
}

console.log("\n[#1503/#1518 re-send: a re-send that itself dies is recorded once and starts no other]");
{
  const { sqlite, env, created, gets } = freshEnv(() => "errored");
  startRun(sqlite, NIGHTLY, Date.parse(`${DAY}T05:30:00Z`));
  eq((await tick(env, `${DAY}T10:00:00Z`)).action, "dispatched", "setup: the re-send started");
  // The re-send writes its own run_started (ExportWorkflow.run uses the
  // instance id as run_id), then dies without a run_completed.
  startRun(sqlite, `resend-${DAY}`, Date.parse(`${DAY}T10:00:05Z`));
  let createCalls = 0;
  const realCreate = env.EXPORT_WORKFLOW.create;
  env.EXPORT_WORKFLOW.create = async (o) => {
    createCalls++;
    return realCreate(o);
  };
  gets.length = 0;
  const results = [];
  for (const h of ["11", "12", "20"]) results.push((await tick(env, `${DAY}T${h}:00:00Z`)).action);
  eq(gets, [`resend-${DAY}`], "the detector looks up the dead resend instance once, then it is recorded");
  eq(
    sqlite
      .prepare(`SELECT status FROM sync_run_log WHERE run_id = ? AND event_type = 'run_completed'`)
      .all(`resend-${DAY}`)
      .map((r) => r.status),
    ["failed"],
    "one failed run_completed for the re-send",
  );
  eq(
    sqlite.prepare(`SELECT COUNT(*) AS n FROM system_alerts WHERE source = ?`).get(`nightly_resend_failed:${DAY}`).n,
    1,
    "one re-send alert",
  );
  eq(results, ["already_dispatched", "already_dispatched", "already_dispatched"], "later ticks that day start nothing");
  eq((await tick(env, "2026-12-03T10:00:00Z")).action, "nightly_not_failed", "next day's 10:00 starts nothing");
  eq(createCalls, 0, "no create was attempted after the re-send died");
  eq(created.length, 1, "only the one re-send was ever created");
}

console.log("\n[#1518 re-send: a failed resend-<day> row alone never counts as a dead nightly]");
{
  const { sqlite, env, created } = freshEnv(() => "complete");
  startRun(sqlite, NIGHTLY, Date.parse(`${DAY}T05:30:00Z`));
  endRun(sqlite, NIGHTLY, "completed", Date.parse(`${DAY}T06:30:00Z`));
  startRun(sqlite, `resend-${DAY}`, Date.parse(`${DAY}T10:00:05Z`));
  endRun(sqlite, `resend-${DAY}`, "failed", Date.parse(`${DAY}T10:30:00Z`));
  eq((await runNightlyResend(env, Date.parse(`${DAY}T11:00:00Z`))).action, "nightly_not_failed", "only nightly-<day> is read");
  eq(created.length, 0, "no create");
}

console.log("\n[#1503 re-send: a create failure other than a duplicate is reported, not thrown]");
{
  const { sqlite, env } = freshEnv();
  startRun(sqlite, NIGHTLY, Date.parse(`${DAY}T05:30:00Z`));
  endRun(sqlite, NIGHTLY, "failed", Date.parse(`${DAY}T05:50:00Z`));
  env.EXPORT_WORKFLOW.create = async () => {
    throw new Error("internal error");
  };
  const realError = console.error;
  console.error = () => {};
  let res;
  try {
    res = await runNightlyResend(env, Date.parse(`${DAY}T10:00:00Z`));
  } finally {
    console.error = realError;
  }
  eq(res.action, "dispatch_failed", "reported as dispatch_failed");
}

if (failed) {
  console.error(`\n${failed} failure(s)`);
  process.exit(1);
}
console.log("\nall nightlyResend tests passed");
