// Issue #1571: when a book's nightly sync fails, the run writes a banner alert
// inside step.do("reimport-fail-alert-<BOOK>"). writeAlert swallowed every
// database error, so that step always succeeded, never retried, and one failed
// write lost the alert (2026-12-01: 14 such steps, no alerts).
//
// Driven through the REAL ExportWorkflow.run() (reimport-only, so it ends
// before the export phase) on the real migration schema. The fake WorkflowStep
// honours the `retries.limit` it is given, as the engine does, without waiting.
//
// Run from api/:
//   node --experimental-strip-types --no-warnings src/syncFailAlertRetry.test.mjs

import "./tsResolveHook.mjs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") return { url: "stub:cloudflare-workers", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:cloudflare-workers") {
      return {
        format: "module",
        source: "export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { ExportWorkflow } = await import("./exportWorkflow.ts");

let failed = 0;
function eq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    console.error(`FAIL: ${msg}\n    expected ${JSON.stringify(expected)}\n    got      ${JSON.stringify(actual)}`);
    failed++;
  } else {
    console.log(`  ok: ${msg}`);
  }
}

globalThis.fetch = async (url) => {
  throw new Error(`unexpected fetch in syncFailAlertRetry.test.mjs: ${url}`);
};

const USER = "deferredreward";
const SOURCE = "export_sync_fail:EZK";
const FAIL_STEP = "reimport-fail-alert-EZK";
const SYNC_ERROR = "Door43 is down";

// `failInserts` = how many of the next system_alerts INSERTs fail. A batch is
// one transaction, as in D1.
function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(join(dir, f), "utf8"));
  }
  sqlite.prepare(`INSERT INTO book_imports (book) VALUES ('EZK')`).run();
  const flags = { failInserts: 0 };
  const mk = (sql, args) => ({
    bind: (...a) => mk(sql, a),
    all: async () => ({ results: sqlite.prepare(sql).all(...args), success: true }),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    run: async () => {
      if (/^\s*INSERT INTO system_alerts/.test(sql) && flags.failInserts > 0) {
        flags.failInserts--;
        throw new Error("D1_ERROR: database is overloaded (injected)");
      }
      return { results: [], success: true, meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } };
    },
  });
  const DB = {
    prepare: (sql) => mk(sql, []),
    async batch(stmts) {
      sqlite.exec("BEGIN");
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        sqlite.exec("COMMIT");
        return out;
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
    },
  };
  return { sqlite, flags, env: { DB, DCS_BASE_URL: "https://dcs.example.test" } };
}

// Every sync step fails, so the run reaches the alert step. No retries option
// means the engine default, limit 5.
function fakeStep() {
  const calls = {};
  return {
    calls,
    async do(name, ...rest) {
      const fn = rest[rest.length - 1];
      const config = rest.length > 1 ? rest[0] : null;
      const call = (calls[name] = { attempts: 0, config, succeeded: false });
      if (name.startsWith("reimport-") && name !== FAIL_STEP) throw new Error(SYNC_ERROR);
      const limit = config?.retries?.limit ?? 5;
      for (;;) {
        call.attempts++;
        try {
          const out = await fn();
          call.succeeded = true;
          return out;
        } catch (e) {
          if (call.attempts > limit) throw e;
        }
      }
    },
    async sleep() {},
  };
}

async function runOnce(env) {
  const step = fakeStep();
  const event = { payload: { reimportOnly: true }, timestamp: new Date("2026-12-01T05:30:00Z"), instanceId: "run-1" };
  let thrown = null;
  let result = null;
  try {
    result = await new ExportWorkflow({}, env).run(event, step);
  } catch (e) {
    thrown = e instanceof Error ? e.message : String(e);
  }
  return { step, thrown, result };
}

const alerts = (sqlite) =>
  sqlite.prepare(`SELECT message, dismissed_at FROM system_alerts WHERE source = ? ORDER BY created_at, id`).all(SOURCE);
const seed = (sqlite, message, createdAt, dismissedAt) =>
  sqlite
    .prepare(
      `INSERT INTO system_alerts (username, severity, source, message, created_at, dismissed_at) VALUES (?, 'error', ?, ?, ?, ?)`,
    )
    .run(USER, SOURCE, message, createdAt, dismissedAt);

// The exact message a clean write produces; later cases seed it.
let MESSAGE;
console.log("\n[control: the first write works]");
{
  const { sqlite, env } = freshEnv();
  const { step, thrown } = await runOnce(env);
  eq(thrown, null, "the run resolves");
  eq(step.calls[FAIL_STEP]?.attempts, 1, "one attempt");
  const rows = alerts(sqlite);
  eq(rows.length, 1, "one alert");
  MESSAGE = rows[0]?.message;
  eq(MESSAGE?.includes(SYNC_ERROR), true, "the alert carries the sync error");
}

console.log("\n[#1571: the first write fails, the second works]");
{
  const { sqlite, flags, env } = freshEnv();
  seed(sqlite, "an older failure", 1000, null);
  flags.failInserts = 1;
  const { step, thrown } = await runOnce(env);
  eq(thrown, null, "the run resolves");
  eq(step.calls[FAIL_STEP]?.attempts, 2, "the alert step was retried once");
  eq(alerts(sqlite).map((r) => r.message), [MESSAGE], "exactly one alert, the new one");
}

console.log("\n[#1571: a failed write must not turn an old dismissal into the latest row]");
{
  // Old dismissed M, newer undismissed M'. If M' were deleted and the insert of
  // M then failed, the retry would read the dismissed M as the latest row and
  // skip the insert (#458), losing the alert.
  const { sqlite, flags, env } = freshEnv();
  seed(sqlite, MESSAGE, 1000, 1500);
  seed(sqlite, "a different failure", 2000, null);
  flags.failInserts = 1;
  await runOnce(env);
  eq(
    alerts(sqlite).filter((r) => r.dismissed_at === null).map((r) => r.message),
    [MESSAGE],
    "one open alert after the retry",
  );
}

console.log("\n[#458: a dismissed identical alert stays dismissed]");
{
  const { sqlite, env } = freshEnv();
  seed(sqlite, MESSAGE, 1000, 1500);
  await runOnce(env);
  eq(alerts(sqlite), [{ message: MESSAGE, dismissed_at: 1500 }], "no new alert");
}

console.log("\n[#1571: every write fails]");
{
  const { sqlite, flags, env } = freshEnv();
  seed(sqlite, "an older failure", 1000, null);
  flags.failInserts = Infinity;
  const { step, thrown, result } = await runOnce(env);
  eq(thrown, null, "the run is not aborted");
  eq(result?.reimport !== undefined, true, "the run returns its result");
  eq(step.calls["ledger-reimport-EZK-terminal"]?.succeeded, true, "the steps after the alert still run");
  eq(step.calls[FAIL_STEP]?.succeeded, false, "the alert step itself reports failure");
  eq(step.calls[FAIL_STEP]?.config, { retries: { limit: 2, delay: "5 seconds", backoff: "constant" } }, "retries are short: 10 seconds a book at most");
  eq(alerts(sqlite).map((r) => r.message), ["an older failure"], "the earlier alert is not lost");
}

console.log("\n[other callers stay best-effort]");
{
  const { sqlite, flags, env } = freshEnv();
  flags.failInserts = Infinity;
  let thrown = null;
  try {
    await new ExportWorkflow({}, env).recordStepFailureAlert("EZK", "tn", "boom");
  } catch (e) {
    thrown = String(e);
  }
  eq(thrown, null, "recordStepFailureAlert swallows a failed write");
  eq(sqlite.prepare(`SELECT COUNT(*) AS n FROM system_alerts`).get().n, 0, "setup: the write did fail");
}

if (failed) {
  console.error(`\n${failed} failure(s)`);
  process.exit(1);
}
