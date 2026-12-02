// Issue #1503: the export-only re-send (ExportParams.exportOnly) that starts
// on the 10:00 UTC tick after a nightly run died. It must skip the Door43→D1
// sync, keep every export gate (locked books, freshness), refuse a pair that
// has never been synced, and raise no per-book stale alert for its skips.
//
// Drives the REAL ExportWorkflow (run() and exportOne) on the real migration
// schema, with a fake WorkflowStep. Door43 is never reached: fetch throws, and
// the methods past the gate under test are replaced with sentinels.
//
// Run from api/:
//   node --experimental-strip-types --no-warnings src/exportOnlyResend.test.mjs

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

const fetched = [];
globalThis.fetch = async (url) => {
  fetched.push(String(url));
  throw new Error(`no network in exportOnlyResend.test.mjs: ${url}`);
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

// EZK is unlocked; RUT is published (locked by PUBLISHED_BOOKS).
function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(join(dir, f), "utf8"));
  }
  for (const book of ["EZK", "RUT"]) sqlite.prepare(`INSERT INTO book_imports (book) VALUES (?)`).run(book);
  const env = {
    DB: makeDb(sqlite),
    DCS_BASE_URL: "https://dcs.example.test",
    DCS_SERVICE_TOKEN: "test-token",
    BLOBS: { put: async () => ({}) },
  };
  return { sqlite, env };
}

function fakeStep() {
  const names = [];
  return {
    names,
    async do(name, ...rest) {
      names.push(name);
      return rest[rest.length - 1]();
    },
    async sleep() {},
  };
}

const quiet = async (fn) => {
  const e = console.error;
  const l = console.log;
  console.error = () => {};
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.error = e;
    console.log = l;
  }
};

const RESEND = "resend-2026-12-02";
const resendEvent = (payload) => ({ payload, timestamp: new Date("2026-12-02T10:00:00Z"), instanceId: RESEND });
const staleAlerts = (sqlite) => sqlite.prepare(`SELECT source FROM system_alerts WHERE source LIKE 'export_stale:%'`).all();
const syncStepNames = (names) => names.filter((n) => n.startsWith("reimport-") || n === "sweep-stale-review-flags");

// --- exportOne's freshness gate -------------------------------------------

// A workflow whose render is stubbed, so exportOne reaches the freshness gate
// with no Door43 call. clearStaleSkipAlert runs only once the gate passed, so
// it throws a sentinel to mark "passed the gate".
function gateWorkflow(env, fresh) {
  const wf = new ExportWorkflow({}, env);
  wf.buildResource = async () => ({ content: "Reference\tID\n1:1\tabcd\n", rowCount: 1, sortOrderUpdates: [] });
  wf.contributorsFor = async () => [];
  if (fresh) wf.checkMasterFreshness = async () => fresh;
  wf.clearStaleSkipAlert = async () => {
    throw new Error("PASSED_GATE");
  };
  return wf;
}
const callExportOne = async (wf, book, exportOnly) => {
  try {
    const r = await wf.exportOne(book, "tq", RESEND, true, false, new Set(), false, null, Date.now(), exportOnly);
    return r.dcsSkippedReason;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
};

const MASTER_AHEAD = { ok: false, detail: "master_ahead", masterSha: "b".repeat(40), watermark: "a".repeat(40), headIsOurExport: false };

console.log("\n[#1503 exportOnly: a book Door43 moved past is skipped, with no per-book stale alert]");
{
  const { sqlite, env } = freshEnv();
  eq(await callExportOne(gateWorkflow(env, MASTER_AHEAD), "EZK", true), "stale_master:master_ahead", "skipped as stale_master:master_ahead");
  eq(staleAlerts(sqlite), [], "no export_stale alert raised");
  const snap = sqlite.prepare(`SELECT error FROM export_snapshots WHERE book = 'EZK' AND resource = 'tq'`).all();
  eq(snap.map((r) => r.error), ["stale_master:master_ahead"], "the skip is recorded in export_snapshots");
}

console.log("\n[control: the nightly still raises the stale alert for the same skip]");
{
  const { sqlite, env } = freshEnv();
  eq(await callExportOne(gateWorkflow(env, MASTER_AHEAD), "EZK", false), "stale_master:master_ahead", "skipped");
  eq(staleAlerts(sqlite), [{ source: "export_stale:EZK:tq" }], "export_stale alert raised");
}

console.log("\n[#1503 exportOnly: a pair with no sync watermark is refused; the nightly still passes it]");
{
  // Real checkMasterFreshness: book_resource_syncs is empty, so it answers
  // no_watermark from D1 without asking Door43.
  const { sqlite, env } = freshEnv();
  eq(await callExportOne(gateWorkflow(env), "EZK", true), "resend_refused:no_watermark", "exportOnly refuses it");
  eq(staleAlerts(sqlite), [], "no stale alert for the refusal");
  eq(await callExportOne(gateWorkflow(env), "EZK", false), "PASSED_GATE", "the nightly passes the same pair through the gate");
  eq(fetched, [], "no Door43 call was made");
}

console.log("\n[#1503 exportOnly: a fresh pair passes the gate]");
{
  const { env } = freshEnv();
  const current = { ok: true, detail: "current", masterSha: "a".repeat(40), watermark: "a".repeat(40), headIsOurExport: false };
  eq(await callExportOne(gateWorkflow(env, current), "EZK", true), "PASSED_GATE", "passes");
}

// --- run(): sync skipped, scope and overrides ------------------------------

console.log("\n[#1503 exportOnly: the run does not sync from Door43]");
{
  const { sqlite, env } = freshEnv();
  const wf = new ExportWorkflow({}, env);
  const calls = [];
  wf.exportOne = async (book, resource, _instanceId, dcsAllowed, allowShrink, lockedBooks, allowLocked, branchOverride, _at, exportOnly) => {
    calls.push({ book, resource, dcsAllowed, allowShrink, locked: [...lockedBooks], allowLocked, branchOverride, exportOnly });
    return { book, resource, rowCount: 0, bytes: 0, r2Key: null, branch: null, dcsCommitSha: null, dcsChanged: false, dcsSkippedReason: "stale_master:master_ahead", prNumber: null, prReason: null };
  };
  const step = fakeStep();
  fetched.length = 0;
  await quiet(() => wf.run(resendEvent({ exportOnly: true }), step));
  eq(syncStepNames(step.names), [], "no reimport-* or review-flag sweep step ran");
  eq(fetched.some((u) => u.includes("raw") || u.includes("/contents/")), false, "no Door43 file was read for a sync");
  eq(step.names.includes("locked-books"), true, "the locked-books step still ran");
  eq(calls.length, 2 * 5, "every book x resource reached exportOne");
  eq(calls.every((c) => c.exportOnly === true && c.dcsAllowed === true), true, "each with exportOnly and pushes enabled");
  eq(calls.every((c) => c.locked.join() === "RUT"), true, "each told RUT is locked");
  const started = JSON.parse(sqlite.prepare(`SELECT details_json FROM sync_run_log WHERE run_id = ? AND event_type = 'run_started'`).get(RESEND).details_json);
  eq(started.exportOnly, true, "run_started records exportOnly");
  const items = sqlite.prepare(`SELECT status FROM sync_run_log WHERE run_id = ? AND event_type = 'item_terminal'`).all(RESEND);
  eq(items.length === 10 && items.every((r) => r.status === "skip"), true, "every skip is in the run ledger as an item_terminal skip");
}

console.log("\n[control: the same run without exportOnly does sync]");
{
  const { env } = freshEnv();
  const wf = new ExportWorkflow({}, env);
  wf.exportOne = async (book, resource) => ({ book, resource, rowCount: 0, bytes: 0, r2Key: null, branch: null, dcsCommitSha: null, dcsChanged: false, dcsSkippedReason: "no_rows", prNumber: null, prReason: null });
  const step = fakeStep();
  await quiet(() => wf.run({ ...resendEvent({}), instanceId: "nightly-2026-12-02" }, step).catch(() => {}));
  eq(syncStepNames(step.names).length > 0, true, "reimport steps ran");
}

console.log("\n[#1503 exportOnly: narrow params cannot narrow the scope or switch on an override]");
{
  const { env } = freshEnv();
  const wf = new ExportWorkflow({}, env);
  const calls = [];
  wf.exportOne = async (book, resource, _i, _d, allowShrink, _l, allowLocked, branchOverride) => {
    calls.push({ book, resource, allowShrink, allowLocked, branchOverride });
    return { book, resource, rowCount: 0, bytes: 0, r2Key: null, branch: null, dcsCommitSha: null, dcsChanged: false, dcsSkippedReason: "no_rows", prNumber: null, prReason: null };
  };
  const step = fakeStep();
  await quiet(() =>
    wf.run(
      resendEvent({ exportOnly: true, book: "RUT", resource: "ult", allowLocked: true, allowShrink: true, branchName: "fix-rut", reimportOnly: true }),
      step,
    ),
  );
  eq(calls.length, 10, "still every book x resource (book/resource dropped)");
  eq(calls.every((c) => !c.allowShrink && !c.allowLocked && c.branchOverride === null), true, "no override reached exportOne");
  eq(syncStepNames(step.names), [], "reimportOnly did not bring the sync back");
}

console.log("\n[#1503 exportOnly: locked books are not exported, even when the params ask]");
{
  // Real exportOne. A book past the lock gate reaches buildResource, which
  // throws a sentinel, so it shows as error:RENDERED.
  const { env } = freshEnv();
  const wf = new ExportWorkflow({}, env);
  wf.buildResource = async () => {
    throw new Error("RENDERED");
  };
  const step = fakeStep();
  const result = await quiet(() =>
    wf.run(resendEvent({ exportOnly: true, book: "RUT", resource: "ult", allowLocked: true }), step),
  );
  const byBook = (b) => [...new Set(result.results.filter((r) => r.book === b).map((r) => r.dcsSkippedReason.split(":")[0]))];
  eq(byBook("RUT"), ["book_locked"], "every RUT pair is skipped by the lock gate");
  eq(byBook("EZK"), ["error"], "EZK passes the lock gate (reaches the render)");
  eq(step.names.some((n) => n.startsWith("export-RUT-") && n.endsWith("lock-push-alert")), false, "no lock-push note for RUT");
}

if (failed) {
  console.error(`\n${failed} failure(s)`);
  process.exit(1);
}
console.log("\nall exportOnlyResend tests passed");
