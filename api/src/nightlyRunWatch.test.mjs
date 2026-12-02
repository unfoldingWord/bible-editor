// Issue #1500 fix 3: a nightly run that hit the per-invocation request cap
// cannot record its own failure (every later D1 call in that run fails), so a
// later invocation with a fresh budget — the */5 poll cron — reads the
// instance's real status and records it: one failed run_completed row and one
// visible alert, never more however many ticks see it.
//
// Run from api/:
//   node --experimental-strip-types --no-warnings src/nightlyRunWatch.test.mjs

import "./tsResolveHook.mjs";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const {
  checkNightlyRun,
  nightlyWatchDue,
  runNightlyWatch,
  NIGHTLY_RUN_ALERT_SOURCE_PREFIX,
  NIGHTLY_RESEND_ALERT_SOURCE_PREFIX,
} = await import("./nightlyRunWatch.ts");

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

const DAY = "2026-12-01";
const RUN_ID = `nightly-${DAY}`;
const SOURCE = `${NIGHTLY_RUN_ALERT_SOURCE_PREFIX}${DAY}`;

function freshEnv(statusImpl) {
  const sqlite = new DatabaseSync(":memory:");
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(join(dir, f), "utf8"));
  }
  const gets = [];
  const env = {
    DB: makeDb(sqlite),
    DCS_BASE_URL: "https://dcs.example.test",
    EXPORT_WORKFLOW: {
      async get(id) {
        gets.push(id);
        return statusImpl(id);
      },
    },
  };
  return { sqlite, env, gets };
}

const instanceWith = (status, error) => () => ({ status: async () => ({ status, ...(error ? { error } : {}) }) });
const T_RUN = Date.parse("2026-12-01T05:30:00Z");
const startRun = (sqlite, runId = RUN_ID, occurredAt = T_RUN) =>
  sqlite
    .prepare(
      `INSERT INTO sync_run_log (run_id, event_key, event_type, status, occurred_at) VALUES (?, ?, 'run_started', 'started', ?)`,
    )
    .run(runId, `${runId}:run_started`, occurredAt);
const completeRun = (sqlite, runId) =>
  sqlite
    .prepare(
      `INSERT INTO sync_run_log (run_id, event_key, event_type, status, occurred_at) VALUES (?, ?, 'run_completed', 'completed', ?)`,
    )
    .run(runId, `${runId}:run_completed`, T_RUN + 1000);
const completedRows = (sqlite, runId = RUN_ID) =>
  sqlite.prepare(`SELECT status, details_json FROM sync_run_log WHERE run_id = ? AND event_type = 'run_completed'`).all(runId);
const alertRows = (sqlite, source = SOURCE) =>
  sqlite.prepare(`SELECT severity, kind, message, dismissed_at FROM system_alerts WHERE source = ?`).all(source);

console.log("\n[#1500 detector: time gate]");
{
  eq(nightlyWatchDue(Date.parse("2026-12-01T06:00:00Z")), true, ":00 tick is due");
  eq(nightlyWatchDue(Date.parse("2026-12-01T00:00:00Z")), true, "00:00 UTC is due (any hour)");
  eq(nightlyWatchDue(Date.parse("2026-12-01T06:05:00Z")), false, ":05 tick is not due (hourly)");
}

console.log("\n[#1500 detector: candidates come from the ledger — a run started 3 days ago that errors now is recorded]");
{
  // nightly-2026-12-01 stayed running/waiting for days and errored now.
  const OLD_DONE = "nightly-2026-11-30";
  const TOO_OLD = "nightly-2026-11-20";
  const { sqlite, env, gets } = freshEnv((id) =>
    id === RUN_ID ? { status: async () => ({ status: "errored" }) } : { status: async () => ({ status: "running" }) },
  );
  startRun(sqlite);
  startRun(sqlite, OLD_DONE, Date.parse("2026-11-30T05:30:00Z"));
  completeRun(sqlite, OLD_DONE);
  startRun(sqlite, TOO_OLD, Date.parse("2026-11-20T05:30:00Z"));
  // A manual (non-nightly) run with no run_completed is not the detector's.
  startRun(sqlite, "export-2026-12-01T10-00-00-000Z-x", Date.parse("2026-12-01T10:00:00Z"));
  const first = await runNightlyWatch(env, Date.parse("2026-12-04T09:00:00Z"));
  eq(gets, [RUN_ID], "only the open nightly run inside 7 days is looked up (not completed, not older, not manual)");
  eq(first.map((r) => [r.day, r.action]), [["2026-12-01", "recorded_failure"]], "the 3-day-old run is recorded");
  gets.length = 0;
  await runNightlyWatch(env, Date.parse("2026-12-04T10:00:00Z"));
  await runNightlyWatch(env, Date.parse("2026-12-04T11:00:00Z"));
  eq(gets, [], "once recorded, later ticks look nothing up");
  eq(completedRows(sqlite).length, 1, "still one run_completed after later ticks");
  eq(alertRows(sqlite).length, 1, "still one alert after later ticks");
}

console.log("\n[#1500 detector: off the :00 tick nothing is looked up]");
{
  const { sqlite, env, gets } = freshEnv(instanceWith("errored"));
  startRun(sqlite);
  eq(await runNightlyWatch(env, Date.parse("2026-12-02T06:05:00Z")), [], "no results");
  eq(gets, [], "no lookups");
}

console.log("\n[#1500 detector: one run's check failing does not stop the other]");
{
  const { sqlite, env } = freshEnv((id) => {
    if (id === "nightly-2026-12-02") throw new Error("boom");
    return { status: async () => ({ status: "errored" }) };
  });
  startRun(sqlite);
  startRun(sqlite, "nightly-2026-12-02", Date.parse("2026-12-02T05:30:00Z"));
  const realError = console.error;
  console.error = () => {};
  let res;
  try {
    res = await runNightlyWatch(env, Date.parse("2026-12-02T06:00:00Z"));
  } finally {
    console.error = realError;
  }
  eq(
    res.map((r) => [r.day, r.action]),
    [
      ["2026-12-02", "lookup_failed"],
      ["2026-12-01", "recorded_failure"],
    ],
    "the newer run's lookup fails, the older one is still recorded",
  );
}

console.log("\n[#1500 detector: no instance for the day → no crash, no write]");
{
  const { sqlite, env, gets } = freshEnv(() => {
    throw new Error("instance.not_found");
  });
  startRun(sqlite);
  let thrown = null;
  let res = null;
  try {
    res = await checkNightlyRun(env, DAY);
  } catch (e) {
    thrown = String(e);
  }
  eq(thrown, null, "get() throwing does not throw out of the detector");
  eq(gets, [RUN_ID], "it asked for the day's deterministic instance id");
  eq(res?.action, "no_instance", "reports no_instance");
  eq(completedRows(sqlite).length, 0, "no run_completed written");
  eq(alertRows(sqlite).length, 0, "no alert written");
}

console.log("\n[#1500 detector: an unexpected Workflows API error is logged, not swallowed silently]");
{
  const { sqlite, env } = freshEnv(() => ({
    status: async () => {
      throw new Error("workflows API 503");
    },
  }));
  startRun(sqlite);
  const logged = [];
  const realError = console.error;
  console.error = (...a) => logged.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
  let res;
  try {
    res = await checkNightlyRun(env, DAY);
  } finally {
    console.error = realError;
  }
  eq(res?.action, "lookup_failed", "reports lookup_failed");
  eq(logged.some((l) => l.includes("workflows API 503")), true, "the error reaches console.error (visible in wrangler tail)");
  eq(completedRows(sqlite).length + alertRows(sqlite).length, 0, "no writes");

  // A plain not-found stays quiet: it is the normal answer on a day with no run.
  const quiet = freshEnv(() => {
    throw new Error("instance.not_found");
  });
  const logged2 = [];
  console.error = (...a) => logged2.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
  try {
    eq((await checkNightlyRun(quiet.env, DAY)).action, "no_instance", "not-found is no_instance");
  } finally {
    console.error = realError;
  }
  eq(logged2, [], "not-found is not logged as an error");
}

for (const status of ["running", "complete", "queued", "waiting"]) {
  console.log(`\n[#1500 detector: '${status}' writes nothing]`);
  const { sqlite, env } = freshEnv(instanceWith(status));
  startRun(sqlite);
  const res = await checkNightlyRun(env, DAY);
  eq(res.action, "none", `${status}: action none`);
  eq(completedRows(sqlite).length, 0, `${status}: no run_completed written`);
  eq(alertRows(sqlite).length, 0, `${status}: no alert written`);
}

console.log("\n[#1500 detector: errored + run_started only → one alert, one failed run_completed]");
{
  const { sqlite, env } = freshEnv(
    instanceWith("errored", { name: "Error", message: "Too many API requests by single Worker invocation" }),
  );
  startRun(sqlite);
  const first = await checkNightlyRun(env, DAY);
  eq(first.action, "recorded_failure", "first tick records the failure");
  const rows = completedRows(sqlite);
  eq(rows.length, 1, "one run_completed row");
  eq(rows[0]?.status, "failed", "run_completed status is 'failed'");
  const details = JSON.parse(rows[0]?.details_json ?? "{}");
  eq(details.recordedBy, "nightly-run-watch", "the row says it was written by the detector, not the run");
  eq(details.instanceStatus, "errored", "the row carries the instance status");
  eq(String(details.error).includes("Too many API requests"), true, "the row carries the instance's error message");
  const alerts = alertRows(sqlite);
  eq(alerts.length, 1, "one alert");
  eq(alerts[0]?.severity, "error", "alert severity error");
  eq(alerts[0]?.kind, "review", "alert is a badge (review) alert");
  eq(alerts[0]?.message.includes(DAY), true, "alert names the day");

  // Repeated 5-minute / hourly ticks: nothing stacks.
  for (let i = 0; i < 3; i++) {
    const again = await checkNightlyRun(env, DAY);
    eq(again.action, "already_recorded", `repeat tick ${i + 1}: already recorded`);
  }
  eq(completedRows(sqlite).length, 1, "still one run_completed row after repeat ticks");
  eq(alertRows(sqlite).length, 1, "still one alert after repeat ticks");

  // A dismissed alert stays dismissed on later ticks.
  sqlite.prepare(`UPDATE system_alerts SET dismissed_at = 5 WHERE source = ?`).run(SOURCE);
  await checkNightlyRun(env, DAY);
  eq(alertRows(sqlite).map((a) => a.dismissed_at), [5], "a dismissed alert is not re-raised");
}

console.log("\n[#1500 detector: terminated is treated like errored]");
{
  const { sqlite, env } = freshEnv(instanceWith("terminated"));
  startRun(sqlite);
  const res = await checkNightlyRun(env, DAY);
  eq(res.action, "recorded_failure", "terminated: recorded");
  eq(completedRows(sqlite).map((r) => r.status), ["failed"], "terminated: one failed run_completed");
  eq(alertRows(sqlite).length, 1, "terminated: one alert");
}

console.log("\n[#1500 detector: errored but the run wrote its own run_completed → nothing]");
{
  const { sqlite, env } = freshEnv(instanceWith("errored"));
  startRun(sqlite);
  sqlite
    .prepare(
      `INSERT INTO sync_run_log (run_id, event_key, event_type, status, occurred_at) VALUES (?, ?, 'run_completed', 'failed', 2)`,
    )
    .run(RUN_ID, `${RUN_ID}:run_completed`);
  const res = await checkNightlyRun(env, DAY);
  eq(res.action, "already_recorded", "the run's own row is left alone");
  eq(alertRows(sqlite).length, 0, "no detector alert");
}

console.log("\n[#1500 detector: errored with no run_started → nothing]");
{
  const { sqlite, env } = freshEnv(instanceWith("errored"));
  const res = await checkNightlyRun(env, DAY);
  eq(res.action, "none", "no run_started: action none");
  eq(completedRows(sqlite).length, 0, "no run_completed written");
  eq(alertRows(sqlite).length, 0, "no alert written");
}

console.log("\n[#1500 detector: an alert-write failure leaves run_completed unwritten so the next tick retries]");
{
  const { sqlite, env } = freshEnv(instanceWith("errored"));
  startRun(sqlite);
  const realPrepare = env.DB.prepare;
  env.DB.prepare = (sql) => {
    if (/system_alerts/.test(sql) && /INSERT/i.test(sql)) throw new Error("simulated D1 failure");
    return realPrepare(sql);
  };
  const res = await checkNightlyRun(env, DAY);
  eq(res.action, "alert_failed", "reports alert_failed");
  eq(completedRows(sqlite).length, 0, "run_completed not written, so the next tick tries again");
  env.DB.prepare = realPrepare;
  const retry = await checkNightlyRun(env, DAY);
  eq(retry.action, "recorded_failure", "next tick records it");
  eq(alertRows(sqlite).length, 1, "exactly one alert after the retry");
}

console.log("\n[#1500 detector: a ledger write that keeps failing never re-stacks the alert]");
{
  const { sqlite, env } = freshEnv(instanceWith("errored"));
  startRun(sqlite);
  const realPrepare = env.DB.prepare;
  env.DB.prepare = (sql) => {
    if (/INSERT OR IGNORE INTO sync_run_log/.test(sql)) throw new Error("simulated D1 failure");
    return realPrepare(sql);
  };
  const realError = console.error;
  console.error = () => {};
  try {
    const first = await checkNightlyRun(env, DAY);
    eq([first.action, first.ledgerWritten], ["recorded_failure", false], "first tick: alert written, ledger write failed");
    sqlite.prepare(`UPDATE system_alerts SET dismissed_at = 5 WHERE source = ?`).run(SOURCE);
    for (let i = 0; i < 3; i++) await checkNightlyRun(env, DAY);
  } finally {
    console.error = realError;
  }
  eq(alertRows(sqlite).map((a) => a.dismissed_at), [5], "after 3 more failing ticks: still the one dismissed alert, none on top");
  env.DB.prepare = realPrepare;
  const healed = await checkNightlyRun(env, DAY);
  eq([healed.action, healed.ledgerWritten], ["recorded_failure", true], "the ledger write is still retried and lands");
  eq(completedRows(sqlite).length, 1, "one run_completed");
  eq(alertRows(sqlite).length, 1, "still one alert");
}

console.log("\n[#1518 detector: a dead resend-<day> run gets its own alert source, once]");
{
  const RESEND = `resend-${DAY}`;
  const RESEND_SOURCE = `${NIGHTLY_RESEND_ALERT_SOURCE_PREFIX}${DAY}`;
  eq(RESEND_SOURCE.startsWith(NIGHTLY_RUN_ALERT_SOURCE_PREFIX), false, "the resend source is not under the nightly prefix");
  const { sqlite, env, gets } = freshEnv(
    instanceWith("errored", { name: "Error", message: "Too many API requests by single Worker invocation" }),
  );
  startRun(sqlite, RESEND, Date.parse(`${DAY}T10:00:05Z`));
  const first = await runNightlyWatch(env, Date.parse(`${DAY}T11:00:00Z`));
  eq(gets, [RESEND], "the resend instance is looked up by its own id");
  eq(
    first.map((r) => [r.runId, r.day, r.action]),
    [[RESEND, DAY, "recorded_failure"]],
    "the result names the resend run and its day",
  );
  const rows = completedRows(sqlite, RESEND);
  eq(rows.map((r) => r.status), ["failed"], "one failed run_completed for the resend");
  eq(JSON.parse(rows[0]?.details_json ?? "{}").recordedBy, "nightly-run-watch", "written by the detector");
  const alerts = alertRows(sqlite, RESEND_SOURCE);
  eq(alerts.length, 1, "one alert under the resend source");
  eq(alerts[0]?.kind, "review", "the resend alert is a banner (review) alert like the nightly one");
  eq(alerts[0]?.message.includes(DAY), true, "the alert names the day");
  eq(alerts[0]?.message.includes(RESEND), true, "the alert names the resend instance to describe");
  eq(alertRows(sqlite).length, 0, "nothing written under the nightly source");
  gets.length = 0;
  await runNightlyWatch(env, Date.parse(`${DAY}T12:00:00Z`));
  eq(gets, [], "a second tick looks nothing up");
  eq(completedRows(sqlite, RESEND).length, 1, "still one run_completed");
  eq(alertRows(sqlite, RESEND_SOURCE).length, 1, "still one alert");
}

console.log("\n[#1518 detector: nightly and re-send both dead the same day → two alerts, one per source]");
{
  const RESEND = `resend-${DAY}`;
  const RESEND_SOURCE = `${NIGHTLY_RESEND_ALERT_SOURCE_PREFIX}${DAY}`;
  const { sqlite, env } = freshEnv(instanceWith("errored"));
  startRun(sqlite);
  await runNightlyWatch(env, Date.parse(`${DAY}T06:00:00Z`));
  eq(alertRows(sqlite).length, 1, "the nightly death raised its alert");
  startRun(sqlite, RESEND, Date.parse(`${DAY}T10:00:05Z`));
  const res = await runNightlyWatch(env, Date.parse(`${DAY}T11:00:00Z`));
  eq(res.map((r) => [r.runId, r.action]), [[RESEND, "recorded_failure"]], "the resend is recorded");
  eq(alertRows(sqlite, RESEND_SOURCE).length, 1, "the resend alert is not swallowed by the nightly one");
  eq(alertRows(sqlite).length, 1, "still one nightly alert");
  eq(completedRows(sqlite, RESEND).length + completedRows(sqlite).length, 2, "one failed run_completed per run");
}

console.log("\n[#1518 detector: a full week of open nightly and re-send runs is all checked, none starved by the cap]");
{
  const { sqlite, env, gets } = freshEnv(instanceWith("running"));
  const ids = [];
  for (let d = 1; d <= 7; d++) {
    const day = `2026-12-0${d}`;
    startRun(sqlite, `nightly-${day}`, Date.parse(`${day}T05:30:00Z`));
    startRun(sqlite, `resend-${day}`, Date.parse(`${day}T10:00:05Z`));
    ids.push(`nightly-${day}`, `resend-${day}`);
  }
  await runNightlyWatch(env, Date.parse("2026-12-08T00:00:00Z"));
  eq([...gets].sort(), [...ids].sort(), "all 14 open runs in the 7-day window are looked up");
}

if (failed) {
  console.error(`\n${failed} failure(s)`);
  process.exit(1);
}
