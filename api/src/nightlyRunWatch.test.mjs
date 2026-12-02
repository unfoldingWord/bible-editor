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
const { checkNightlyRun, nightlyWatchDays, runNightlyWatch, NIGHTLY_RUN_ALERT_SOURCE_PREFIX } = await import(
  "./nightlyRunWatch.ts"
);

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
const startRun = (sqlite) =>
  sqlite
    .prepare(
      `INSERT INTO sync_run_log (run_id, event_key, event_type, status, occurred_at) VALUES (?, ?, 'run_started', 'started', 1)`,
    )
    .run(RUN_ID, `${RUN_ID}:run_started`);
const completedRows = (sqlite) =>
  sqlite.prepare(`SELECT status, details_json FROM sync_run_log WHERE run_id = ? AND event_type = 'run_completed'`).all(RUN_ID);
const alertRows = (sqlite) =>
  sqlite.prepare(`SELECT severity, kind, message, dismissed_at FROM system_alerts WHERE source = ?`).all(SOURCE);

console.log("\n[#1500 detector: which nightly runs each tick checks]");
{
  const at = (iso) => nightlyWatchDays(Date.parse(iso));
  eq(at("2026-12-01T06:05:00Z"), [], "06:05 UTC checks nothing (hourly, on the :00 tick)");
  eq(at("2026-12-01T00:00:00Z"), ["2026-11-30"], "00:00 UTC checks yesterday's run only");
  eq(at("2026-12-01T05:00:00Z"), ["2026-11-30"], "05:00 UTC (before today's 05:30 run) checks yesterday's only");
  eq(at("2026-12-01T06:00:00Z"), ["2026-12-01", "2026-11-30"], "06:00 UTC checks today's and yesterday's");
  eq(at("2026-12-01T23:00:00Z"), ["2026-12-01", "2026-11-30"], "23:00 UTC checks today's and yesterday's");
  eq(at("2026-01-01T03:00:00Z"), ["2025-12-31"], "yesterday crosses a year boundary");
}

console.log("\n[#1500 detector: day rollover — yesterday's dead run is recorded on a next-day tick, once]");
{
  // nightly-2026-12-01 was still running at 23:00 UTC and died after it.
  const { sqlite, env, gets } = freshEnv((id) =>
    id === RUN_ID ? { status: async () => ({ status: "errored" }) } : { status: async () => ({ status: "complete" }) },
  );
  startRun(sqlite);
  const first = await runNightlyWatch(env, Date.parse("2026-12-02T00:00:00Z"));
  eq(gets, [RUN_ID], "a 00:00 tick on the next day asks for yesterday's instance");
  eq(first.map((r) => [r.day, r.action]), [["2026-12-01", "recorded_failure"]], "yesterday's run is recorded");
  await runNightlyWatch(env, Date.parse("2026-12-02T06:00:00Z"));
  await runNightlyWatch(env, Date.parse("2026-12-02T07:00:00Z"));
  eq(completedRows(sqlite).length, 1, "still one run_completed after later next-day ticks");
  eq(alertRows(sqlite).length, 1, "still one alert after later next-day ticks");
}

console.log("\n[#1500 detector: one day's check failing does not stop the other]");
{
  const { sqlite, env } = freshEnv((id) => {
    if (id === "nightly-2026-12-02") throw new Error("boom");
    return { status: async () => ({ status: "errored" }) };
  });
  startRun(sqlite);
  const res = await runNightlyWatch(env, Date.parse("2026-12-02T06:00:00Z"));
  eq(res.map((r) => r.action), ["lookup_failed", "recorded_failure"], "today's lookup fails, yesterday's is still recorded");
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

if (failed) {
  console.error(`\n${failed} failure(s)`);
  process.exit(1);
}
