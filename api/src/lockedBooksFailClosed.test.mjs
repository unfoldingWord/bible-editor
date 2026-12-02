// Issue #1500 fix 2: when the nightly run's `locked-books` step fails (on
// 2026-12-01 it failed six times with "Too many API requests by single Worker
// invocation"), the run must neither die nor guess. Treating the set as empty
// would export published/locked books; treating every book as locked would
// hide the failure behind normal-looking lock skips. Instead the export phase
// is skipped outright, the run goes on to its end, and its run_completed row
// says it did not complete cleanly.
//
// Driven through the REAL ExportWorkflow.run() with a fake WorkflowStep whose
// `locked-books` step throws, as step.do does once its retries are spent.
// No DCS_SERVICE_TOKEN, so the pre-export reimport block is bypassed.
//
// Run from api/:
//   node --experimental-strip-types --no-warnings src/lockedBooksFailClosed.test.mjs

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
  throw new Error(`unexpected fetch in lockedBooksFailClosed.test.mjs: ${url}`);
};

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
      if (/^\s*(SELECT|WITH)\b|\bRETURNING\b/i.test(sql)) {
        const results = sqlite.prepare(sql).all(...args);
        return { results, success: true, meta: { changes: 0 } };
      }
      const r = sqlite.prepare(sql).run(...args);
      return { results: [], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
  });
  return {
    prepare: (sql) => mk(sql, []),
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  };
}

function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(join(dir, f), "utf8"));
  }
  // An unlocked book (EZK) and a published one (RUT): neither may be exported
  // when the lock set cannot be read.
  for (const book of ["EZK", "RUT"]) {
    sqlite.prepare(`INSERT INTO book_imports (book) VALUES (?)`).run(book);
  }
  return { sqlite, env: { DB: makeDb(sqlite), DCS_BASE_URL: "https://dcs.example.test" } };
}

function fakeStep(failing) {
  const names = [];
  return {
    names,
    async do(name, ...rest) {
      names.push(name);
      if (failing.has(name)) throw new Error("Too many API requests by single Worker invocation");
      const fn = rest[rest.length - 1];
      return fn();
    },
    async sleep() {},
  };
}

const RUN_ID = "nightly-2026-12-01";
const event = { payload: { validateAndMerge: true }, timestamp: new Date("2026-12-01T05:30:00Z"), instanceId: RUN_ID };

console.log("\n[#1500: a failed locked-books step skips the export phase instead of killing the run]");
{
  const { sqlite, env } = freshEnv();
  const step = fakeStep(new Set(["locked-books"]));
  const wf = new ExportWorkflow({}, env);
  let result = null;
  let thrown = null;
  try {
    result = await wf.run(event, step);
  } catch (e) {
    thrown = e instanceof Error ? e.message : String(e);
  }
  eq(thrown, null, "the run resolves instead of throwing");
  eq(step.names.filter((n) => n.startsWith("export-")), [], "no export-<book>-<resource> step ran (no book exported, locked or not)");
  eq(step.names.includes("lint-escalate"), true, "the run continued to its end (lint-escalate ran)");
  eq(result?.results ?? null, [], "the run reports no export results");

  const completed = sqlite
    .prepare(`SELECT status, details_json FROM sync_run_log WHERE run_id = ? AND event_type = 'run_completed'`)
    .all(RUN_ID);
  eq(completed.length, 1, "one run_completed row");
  eq(completed[0]?.status === "completed", false, "run_completed does not read as a clean 'completed'");
  eq(completed[0]?.status, "completed_with_failures", "run_completed is completed_with_failures");
  const details = JSON.parse(completed[0]?.details_json ?? "{}");
  eq(typeof details.exportSkipped === "string" && details.exportSkipped.length > 0, true, "details.exportSkipped names why the export phase was skipped");

  const alerts = sqlite
    .prepare(`SELECT severity, kind FROM system_alerts WHERE source = 'export_locked_books_failed'`)
    .all();
  eq(alerts.length, 1, "one visible alert for the skipped export");
  eq(alerts[0]?.kind, "review", "the alert is a badge (review) alert");
}

console.log("\n[#1500: over the cap, a run that cannot write run_completed must not end as complete]");
{
  // The 2026-12-01 shape: once the budget is spent every D1 call fails, and
  // every write after locked-books swallows its error (writeAlert, lint,
  // appendSyncRunEvent returns false). If run() then resolved, the instance
  // would read `complete` and the later-invocation detector would skip it.
  const { sqlite, env } = freshEnv();
  const realPrepare = env.DB.prepare;
  let overCap = false;
  env.DB.prepare = (sql) => {
    if (overCap) throw new Error("Too many API requests by single Worker invocation");
    return realPrepare(sql);
  };
  const step = fakeStep(new Set(["locked-books"]));
  const origDo = step.do;
  step.do = async (name, ...rest) => {
    if (name === "locked-books") overCap = true;
    return origDo(name, ...rest);
  };
  const wf = new ExportWorkflow({}, env);
  let thrown = null;
  try {
    await wf.run(event, step);
  } catch (e) {
    thrown = e instanceof Error ? e.message : String(e);
  }
  eq(typeof thrown === "string" && thrown.includes("run_completed"), true, "run() rejects, naming the lost run_completed write");
  eq(step.names.includes("lint-escalate"), true, "the run still went to its end first");
  eq(step.names.filter((n) => n === "ledger-run-completed").length, 1, "the ledger step was attempted once (no second attempt from the catch branch)");
  eq(step.names.filter((n) => n.startsWith("export-")), [], "no export step ran");
  eq(
    sqlite.prepare(`SELECT COUNT(*) AS n FROM sync_run_log WHERE event_type = 'run_completed'`).get().n,
    0,
    "setup: no run_completed could be written",
  );
}

console.log("\n[#1500: a later run whose locked-books step works clears the alert]");
{
  const { sqlite, env } = freshEnv();
  await new ExportWorkflow({}, env).run(event, fakeStep(new Set(["locked-books"])));
  const count = () =>
    sqlite
      .prepare(`SELECT COUNT(*) AS n FROM system_alerts WHERE source = 'export_locked_books_failed' AND dismissed_at IS NULL`)
      .get().n;
  eq(count(), 1, "setup: the failed run raised the alert");
  const nextEvent = { ...event, instanceId: "nightly-2026-12-02", timestamp: new Date("2026-12-02T05:30:00Z") };
  await new ExportWorkflow({}, env).run(nextEvent, fakeStep(new Set())).catch(() => {});
  eq(count(), 0, "the next run with a working locked-books step cleared it");
}

console.log("\n[control: a working locked-books step still exports]");
{
  const { env } = freshEnv();
  const step = fakeStep(new Set());
  const wf = new ExportWorkflow({}, env);
  await wf.run(event, step).catch(() => {});
  eq(step.names.some((n) => n.startsWith("export-")), true, "export steps run when the lock set is known");
}

if (failed) {
  console.error(`\n${failed} failure(s)`);
  process.exit(1);
}
