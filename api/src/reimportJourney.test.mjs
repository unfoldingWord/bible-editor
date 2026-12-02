// End-to-end journey for issue #427's option-2 instrumentation AND option 1
// (the reclaim it made visible; see api/src/bookReimport.ts's tombstone
// branch and tombstoneReclaim.test.mjs for reclaim's own dedicated coverage),
// against the REAL production schema (every file in api/migrations, applied
// in order) and the REAL functions — not hand-copied SQL.
//
// Run from api/ (needs the sqlite flag):
//   node --experimental-sqlite --experimental-strip-types --no-warnings src/reimportJourney.test.mjs
//
// WHY THIS EXISTS, and why the earlier test was not enough. tombstoneCollision
// .test.mjs proves SQLite's behavior by re-typing applyTsvRows' two statements
// into the test. That proves nothing if the real SQL later drifts — and the
// single most drift-sensitive line in this whole fix is the `existing` read's
// deliberate ABSENCE of a `deleted_at IS NULL` filter. If someone "tidies" that
// filter in, a tombstoned id stops reaching the tombstone branch, the counter
// silently stops firing, and every test that re-types the SQL still passes.
// So this file drives the real applyTsvRows and the real gate.
//
// What the journey covers:
//   (a) a reissued tombstone is now RECLAIMED automatically — the case that
//       used to only produce a `tombstone_blocked` count now lands master's
//       row in the same run (option 1, GitHub issue #427)
//   (a2) a reclaim that LOSES its version-CAS race falls back to
//        tombstone_blocked exactly as before this fix — never a silent drop
//   (b) the watermark is WITHHELD (now driven by the (a2) race, since a clean
//       reclaim no longer needs a withhold), and the withhold is visible in
//       the STORED book_resource_syncs row (not merely in a return value),
//       including that the taint survives the addCounts aggregation step
//   (c) the banner is QUERYABLE from system_alerts, where the UI reads it
//   (d) the HEALTHY path still stamps origin='reimport' — no false withhold
//   (e) a RECOVERED resource's stale reimport_id_blocked alert is actually
//       CLEARED once the sync-success path records a watermark for it, and
//       clearing is scoped to that (book, resource) only — Codex round-3
//       review on PR #506

import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  accountOwnPublishDeclineForTest,
  applyTsvRows,
  applyVerseRowsForTest,
  clearResolvedMergeNoBaseForTest,
  getMasterConfirmedAtForTest,
  recordResourceSync,
  recordWithheldSyncIfAbsent,
  retireMergeKeptFlags,
  sweepStaleMergeNoBase,
} from "./bookReimport.ts";
import { contentPatchClearClauses } from "./contentPatchClauses.ts";
import { EDIT_LOG_SWEEP_SQL, EDIT_LOG_RETENTION_SECONDS } from "./editLogSweep.ts";
import { PUBLISHED_BOOKS } from "./publishedGuard.ts";
import { lintTqRows } from "./lint.ts";
import { shouldRecordResourceSync } from "./reimportSyncGate.ts";
import { BRIDGE_DELETE_NEXT_SQL, BRIDGE_UPDATE_START_SQL } from "./verseBridge.ts";
import { classifyMasterCommit, compactLineage, summarizeLineage } from "./masterLineage.ts";

// ── Hermetic clock ─────────────────────────────────────────────────────────
// Every merge_no_base / auto-clear block below seeds its walk windows RELATIVE
// to Date.now() (NOW, MINT_AT, WATERMARK), but the Door43 commit fixtures
// (OURS_AND_AI_PAGE / HUMAN_PAGE) carry ABSOLUTE dates (2026-08-27/28). As the
// real calendar advanced past those dates, the relative walk lower-bound
// (sinceTime) slid past the fixed commit date, so listMasterCommitsSince
// (dcsSources.ts) stopped returning `aaa1`; the sweep's probe then read tip=null
// and flipped its clear/skip decision. The suite passed before 2026-09-03 and
// failed after — date-flaky CI with no code change, red on every branch alike.
//
// Pin the wall clock to a fixed instant in the era these fixtures were authored
// for, so every relative window straddles the fixed commit dates exactly as
// intended, on any calendar day. This runs in the file's own test subprocess
// (run-tests.mjs spawns one node process per file), so it affects nothing else.
// The one block that drives its own two-adjacent-days clock (the rotation test)
// saves and restores Date.now around its override, so it still works — its saved
// baseline is simply this pinned value instead of the wall clock.
const FIXED_NOW_MS = Date.parse("2026-09-01T00:00:00Z");
Date.now = () => FIXED_NOW_MS;

// Snapshot reader that tolerates a missing or garbled snapshot, so ablating the
// snapshot write reports a FAILED ASSERTION instead of crashing the run.
const parseSnap = (s) => {
  try {
    return JSON.parse(s ?? "null") ?? {};
  } catch {
    return {};
  }
};

// #684: displayAuthor wraps every Door43 author name in bidi isolates
// (FSI…PDI) before interpolating it — an RTL name would otherwise reorder the
// date and sha that follow it. Expectations below go through this helper.
const ISO_NAME = (name) => `\u2068${name}\u2069`;

// ── Lineage fixtures (#653) ────────────────────────────────────────────────
// Compacted summaries, exactly the shape compactLineage produces and the shape
// that rides a Workflow step's return value into applyTsvRows.
const AI_ONLY_LINEAGE = {
  mayHoldHumanEdit: false, hasHumanCommit: false, incomplete: false, incompleteReason: "",
  counts: { ours: 2, ai: 3, human: 0 }, humanShas: [], refsComplete: false, humanRefs: [], refsReason: "not_measured",
};
const HUMAN_LINEAGE = {
  mayHoldHumanEdit: true, hasHumanCommit: true, incomplete: false, incompleteReason: "",
  counts: { ours: 1, ai: 1, human: 1 }, humanShas: ["deadbeef"], refsComplete: false, humanRefs: [], refsReason: "too_many_human_commits",
};
const INCOMPLETE_LINEAGE = {
  mayHoldHumanEdit: true, hasHumanCommit: false, incomplete: true, incompleteReason: "page_cap",
  counts: { ours: 1, ai: 1, human: 0 }, humanShas: [], refsComplete: false, humanRefs: [], refsReason: "not_measured",
};

// Commit pages for the auto-clear, in the MasterCommitPage shape
// listMasterCommitsSince returns. Messages/authors are the real production
// shapes classifyMasterCommit was verified against (see masterLineage.ts).
const OURS_AND_AI_PAGE = {
  commits: [
    { sha: "aaa1", message: "bible-editor: 1CH tq → master (#7001)", authorEmail: "someone@example.com", authorName: "Someone", date: "2026-08-28T00:00:00Z" },
    { sha: "aaa2", message: "TQ: 1CH 3 [bp-assistant]", authorEmail: "bot@unfoldingword.org", authorName: "bot", date: "2026-08-27T00:00:00Z" },
  ],
  incomplete: false,
  incompleteReason: "",
};
const HUMAN_PAGE = {
  commits: [
    ...OURS_AND_AI_PAGE.commits,
    { sha: "bbb1", message: "Fixes a typo in 1CH 3:2", authorEmail: "maintainer@example.com", authorName: "Maintainer", date: "2026-08-27T12:00:00Z" },
  ],
  incomplete: false,
  incompleteReason: "",
};

// A Gitea /commits page in the raw wire shape, so the code paths that do their
// OWN fetch (the clear's window extension, its pre-write tip recheck, and the
// sweep, which holds no walk to reuse) are exercised rather than handed a
// pre-built page.
const giteaPage = (commits) => async () => ({
  ok: true,
  headers: { get: (h) => (h.toLowerCase() === "x-hasmore" ? "false" : null) },
  json: async () =>
    commits.map((c) => ({
      sha: c.sha,
      // The listing's `parents`, only when a fixture states them (#1349).
      ...(c.allParentShas ? { parents: c.allParentShas.map((sha) => ({ sha })) } : {}),
      commit: {
        message: c.message,
        author: { email: c.authorEmail, name: c.authorName, date: c.date },
        committer: { date: c.committerDate ?? c.date },
      },
    })),
});
// Every clear that reaches its write now re-reads master's tip first and abandons
// the clear if it moved (Codex P0: the walk's evidence has to still be true when
// the D1 write lands). So a test that expects a SUCCESSFUL clear must serve that
// recheck a tip matching the walk it was given — `aaa1`, the newest commit in
// both fixture pages.
const sameTip = () => giteaPage(OURS_AND_AI_PAGE.commits);
// Runs `fn` with globalThis.fetch stubbed, always restoring it.
const withFetch = async (handler, fn) => {
  const real = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
};

// #1349: runs `fn` and returns the reason the #658 stamp's ancestry judge
// logged for withholding (null when it did not withhold), so a withhold test
// fails loudly if it starts passing for a different reason.
const stampWithheldBy = async (fn) => {
  const real = console.log;
  let reason = null;
  console.log = (...args) => {
    if (typeof args[0] === "string" && args[0].includes("(#1349)")) reason = args[1]?.reason ?? null;
    real(...args);
  };
  try {
    await fn();
  } finally {
    console.log = real;
  }
  return reason;
};

// #1349: how many Door43 ancestry reads a stamp that LANDED spent (null when
// the explained log did not run or carried none).
const stampReadsBy = async (fn) => {
  const real = console.log;
  let reads = null;
  console.log = (...args) => {
    if (typeof args[0] === "string" && args[0].startsWith("reimport own-publish decline explained")) reads = args[1]?.ancestryReads ?? null;
    real(...args);
  };
  try {
    await fn();
  } finally {
    console.log = real;
  }
  return reads;
};

let failed = 0;
function eq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    console.error(`FAIL: ${msg}\n    expected ${JSON.stringify(expected)}\n    got      ${JSON.stringify(actual)}`);
    failed++;
  } else {
    console.log(`  ok: ${msg}`);
  }
}

// ── Minimal D1 shim over node:sqlite ───────────────────────────────────────
// Mirrors the slice of the D1 API bookReimport.ts uses: prepare().bind().all()
// / .first() / .run(), and batch(). `.run()` returns D1's `{ meta: { changes } }`
// shape, which is the exact signal the conflict counter reads.
function makeDb(sqlite) {
  const mk = (sql, args) => ({
    sql,
    args,
    bind: (...a) => mk(sql, a),
    all() {
      return { results: sqlite.prepare(sql).all(...args), success: true };
    },
    first() {
      const r = sqlite.prepare(sql).all(...args);
      return r.length ? r[0] : null;
    },
    run() {
      const r = sqlite.prepare(sql).run(...args);
      return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
  });
  return {
    prepare: (sql) => mk(sql, []),
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(s.run());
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
  return { sqlite, env: { DB: makeDb(sqlite) } };
}

const BOOK = "1CH";
// The real id from the incident: minted for a 1CH 5:4 question, hand-deleted
// 2026-07-30, then reissued by bp-assistant for 1CH 23:7.
const ID = "hoig";

function seedTombstone(sqlite, { id = ID, ref = "5:4", chapter = 5, verse = 4 } = {}) {
  sqlite
    .prepare(
      `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, sort_order, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, BOOK, chapter, verse, ref, "old question", "old response", 10, 1753900000);
}

// Shaped exactly like parseTsvRow's output for a tq row.
function masterRow({ id = ID, ref = "23:7", chapter = 23, verse = 7, idCoerced = false } = {}) {
  return {
    id,
    idCoerced,
    refRaw: ref,
    chapter,
    verse,
    occurrence: null,
    tags: null,
    quote: null,
    question: "new question",
    response: "new response",
  };
}

console.log("\n[(a) a reissued tombstone is now RECLAIMED — real applyTsvRows, issue #427 option 1]");
{
  const { sqlite, env } = freshEnv();
  seedTombstone(sqlite);
  const counts = await applyTsvRows(env, BOOK, "tq", [masterRow()], null);

  // Before option 1 shipped, this exact scenario (a tombstone master's file
  // now carries at a DIFFERENT reference) only counted tombstone_blocked and
  // dropped the row. Now the reimport reclaims the slot in the SAME run.
  eq(counts.tombstone_reclaimed, 1, "tombstone_reclaimed === 1 — issue #427's option 1 running automatically");
  eq(counts.tombstone_blocked, 0, "NOT counted blocked — the reclaim landed, nothing left to withhold for");
  eq(counts.inserted, 0, "not an insert — the existing (book, id) slot was reclaimed in place, not created fresh");
  eq(counts.skipped_edited, 0, "NOT counted skipped_edited — a landed reclaim is neither a skip nor a plain edit");
  eq(counts.conflict_skipped, 0, "NOT counted as a PK conflict: the tombstone branch owns this row");
  eq((counts.blocked_samples ?? []).length, 0, "no blocked sample — nothing was blocked this run");

  // Master's row genuinely lives in D1 now, in the SAME primary-key slot the
  // tombstone used to hold.
  const stored = sqlite
    .prepare(`SELECT chapter, verse, question, deleted_at, updated_by, version FROM tq_rows WHERE book = ? AND id = ?`)
    .all(BOOK, ID);
  eq(stored.length, 1, "still exactly one row for that (book, id)");
  eq(stored[0].chapter, 23, "the row now carries master's chapter — the REISSUED reference, not the tombstone's old one");
  eq(stored[0].verse, 7, "and master's verse");
  eq(stored[0].question, "new question", "and master's content — the reclaim actually landed the row, it did not just report it");
  eq(stored[0].deleted_at, null, "no longer a tombstone");
  eq(stored[0].updated_by, null, "master-owned going forward, same as a fresh insert");
  eq(stored[0].version, 2, "version bumped from the tombstone's stored version — CAS stays live for future writes");

  // THE DRIFT DETECTOR. If anyone adds `deleted_at IS NULL` to applyTsvRows'
  // `existing` read, the tombstone stops being found, this row takes the INSERT
  // path instead, and these assertions flip — which is the whole point.
  eq(
    counts.conflict_skipped + counts.tombstone_blocked + counts.tombstone_reclaimed,
    1,
    "exactly one drop-or-reclaim counted, by exactly one route",
  );
}

// Wrap an env.DB so the FIRST reclaim write this run issues is preceded by an
// out-of-band version bump on the SAME tombstoned row — exactly as a
// concurrent writer (another reimport instance, a hand-edit landing between
// applyTsvRows' initial `existing` read and this batched write) would do. The
// reclaim write is identified by its distinctive SQL shape: `updated_by =
// NULL,` in the SET clause together with `deleted_at IS NOT NULL` in the
// WHERE — only buildTsvUpdateStmt's `reclaim` mode produces that combination
// (resurrect's SET never touches updated_by; reseedAi's WHERE requires
// `deleted_at IS NULL`, the opposite). This drives a REAL, CAS-losing reclaim
// through the real function, instead of hand-asserting what "should" happen
// on a race — see api/src/bookReimport.ts's reclaim batch for the fallback
// this is meant to prove.
function withReclaimRace(env, sqlite, book, id) {
  let fired = false;
  return {
    ...env,
    DB: {
      ...env.DB,
      async batch(stmts) {
        if (
          !fired &&
          stmts.some((s) => s.sql.includes("updated_by = NULL,") && s.sql.includes("deleted_at IS NOT NULL"))
        ) {
          fired = true;
          sqlite.prepare(`UPDATE tq_rows SET version = version + 1 WHERE book = ? AND id = ?`).run(book, id);
        }
        return env.DB.batch(stmts);
      },
    },
  };
}

console.log("\n[(a2) a reclaim that LOSES its version-CAS race falls back to tombstone_blocked, never a silent drop]");
{
  const { sqlite, env } = freshEnv();
  seedTombstone(sqlite);
  const raced = withReclaimRace(env, sqlite, BOOK, ID);
  const counts = await applyTsvRows(raced, BOOK, "tq", [masterRow()], null);

  eq(counts.tombstone_reclaimed, 0, "the reclaim did NOT land — the race won");
  eq(counts.tombstone_blocked, 1, "falls back to tombstone_blocked — exactly as if reclaim had never been attempted");
  eq(
    (counts.blocked_samples ?? [])[0]?.includes(ID),
    true,
    "the sample still names the row, so the fallback is exactly as actionable as the pre-reclaim behavior",
  );

  // And nothing was clobbered: the row that won the race is untouched by this
  // run's reclaim attempt (still the OLD tombstone content, just at the newer
  // version the race stamped).
  const stored = sqlite.prepare(`SELECT chapter, question, deleted_at, version FROM tq_rows WHERE book = ? AND id = ?`).all(BOOK, ID);
  eq(stored[0].chapter, 5, "the row the race left behind is untouched by the losing reclaim write");
  eq(stored[0].question, "old question", "content untouched — a lost CAS never partially applies");
  eq(stored[0].deleted_at != null, true, "still a tombstone — the race bumped version, not deleted_at");
  eq(stored[0].version, 2, "version reflects the race's bump, not the reclaim's (failed) write");
}

console.log("\n[the same-reference tombstone must NOT count — it is a delete awaiting export]");
{
  const { sqlite, env } = freshEnv();
  seedTombstone(sqlite, { ref: "5:4", chapter: 5, verse: 4 });
  const counts = await applyTsvRows(env, BOOK, "tq", [masterRow({ ref: "5:4", chapter: 5, verse: 4 })], null);
  eq(counts.tombstone_blocked, 0, "same ref → not blocked (the 4 AMO rows in the production sweep)");
  eq(counts.skipped_edited, 1, "still skipped, which is what preserves the pending deletion");
  eq(shouldRecordResourceSync(counts), true, "and the watermark is NOT withheld for it");
}

console.log("\n[a COERCED id must never count as blocked — review finding F4]");
{
  const { sqlite, env } = freshEnv();
  seedTombstone(sqlite, { ref: "5:4", chapter: 5, verse: 4 });
  // coerceRowId hashes a malformed master id into a new one, so landing on
  // an unrelated tombstone at a different reference is an expected collision,
  // not evidence master reissued anything. Counting it would freeze the export.
  const counts = await applyTsvRows(env, BOOK, "tq", [masterRow({ ref: "23:7", idCoerced: true })], null);
  eq(counts.tombstone_blocked, 0, "coerced id + different ref → NOT blocked (documented-benign no-op)");
  eq(shouldRecordResourceSync(counts), true, "so a coercion collision cannot withhold the watermark");
}

console.log("\n[issue #610: a sort_order-only divergence on a pristine tq row is a version-neutral reorder]");
{
  const { sqlite, env } = freshEnv();
  // Two rows that D1 holds in the opposite order to master's. Since #1404 a
  // lone row's number is not a divergence (one row cannot be out of order),
  // so the verse has to be genuinely reordered for the reorder path to run.
  sqlite
    .prepare(
      `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, sort_order, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ID, BOOK, 5, 4, "5:4", "same question", "same response", 999, 3);
  sqlite
    .prepare(
      `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, sort_order, version)
       VALUES ('tq02', ?, 5, 4, '5:4', 'second question', 'second response', 100, 1)`,
    )
    .run(BOOK);
  const second = {
    id: "tq02", idCoerced: false, refRaw: "5:4", chapter: 5, verse: 4, occurrence: null, tags: null, quote: null,
    question: "second question", response: "second response",
  };
  const master = {
    id: ID,
    idCoerced: false,
    refRaw: "5:4",
    chapter: 5,
    verse: 4,
    occurrence: null,
    tags: null,
    quote: null,
    question: "same question",
    response: "same response",
  };
  const counts = await applyTsvRows(env, BOOK, "tq", [master, second], null);

  eq(counts.reordered, 2, "both rows counted as reorders, not content updates");
  eq(counts.updated, 0, "NOT counted as a content update — nothing about the text changed");
  eq(counts.skipped_edited, 0, "and not skipped either — the write landed");

  const stored = sqlite.prepare(`SELECT sort_order, version FROM tq_rows WHERE book = ? AND id = ?`).all(BOOK, ID);
  eq(stored[0].sort_order, 100, "sort_order adopted master's file order (first in master's verse)");
  eq(sqlite.prepare(`SELECT sort_order FROM tq_rows WHERE id='tq02'`).all()[0].sort_order, 200, "…and the other row follows it");
  eq(stored[0].version, 3, "version UNCHANGED — a pristine reorder must not cost an open editor's If-Match a 409");

  const logRows = sqlite.prepare(`SELECT COUNT(*) AS n FROM edit_log WHERE kind = 'tq' AND row_key = ?`).all(ID);
  eq(logRows[0].n, 0, "no edit_log row — a reorder is not a translator-visible content change");
}

console.log("\n[issue #610 ablation: a genuine content divergence on the same row still takes master's content AND bumps]");
{
  const { sqlite, env } = freshEnv();
  sqlite
    .prepare(
      `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, sort_order, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ID, BOOK, 5, 4, "5:4", "old question", "old response", 999, 3);
  const master = {
    id: ID,
    idCoerced: false,
    refRaw: "5:4",
    chapter: 5,
    verse: 4,
    occurrence: null,
    tags: null,
    quote: null,
    question: "new question",
    response: "new response",
  };
  const counts = await applyTsvRows(env, BOOK, "tq", [master], null);
  eq(counts.updated, 1, "content genuinely differs -> the full update path, not reordered");
  eq(counts.reordered, 0, "not counted as a reorder");
  const stored = sqlite.prepare(`SELECT question, sort_order, version FROM tq_rows WHERE book = ? AND id = ?`).all(BOOK, ID);
  eq(stored[0].question, "new question", "content adopted from master");
  // #1404: a lone row is already in master's order, so a content rewrite
  // keeps its number instead of renumbering just this row.
  eq(stored[0].sort_order, 999, "number kept: the verse's order already matched master");
  eq(stored[0].version, 4, "version bumped — a genuine content change");
}

console.log("\n[issue #616: buildTsvUpdateStmt clears a stale restored_from_version on the pristine-update path]");
{
  const { sqlite, env } = freshEnv();
  sqlite
    .prepare(
      `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, sort_order, version, restored_from_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ID, BOOK, 5, 4, "5:4", "old question", "old response", 10, 3, 2);
  const master = {
    id: ID,
    idCoerced: false,
    refRaw: "5:4",
    chapter: 5,
    verse: 4,
    occurrence: null,
    tags: null,
    quote: null,
    question: "new question",
    response: "new response",
  };
  const counts = await applyTsvRows(env, BOOK, "tq", [master], null);
  eq(counts.updated, 1, "pristine content update");
  const stored = sqlite
    .prepare(`SELECT restored_from_version, version FROM tq_rows WHERE book = ? AND id = ?`)
    .all(BOOK, ID);
  eq(stored[0].restored_from_version, null, "the stale 'v2 (restored)' chip is cleared — its words are no longer on screen");
  eq(stored[0].version, 4, "version bumped as normal");
}

console.log("\n[issue #616: buildTsvUpdateStmt clears a stale restored_from_version on the AI-reseed path]");
{
  const { sqlite, env } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 707, 'translator7')`).run();
  sqlite
    .prepare(
      `INSERT INTO tq_rows
         (id, book, chapter, verse, ref_raw, question, response, sort_order, version, updated_by, restored_from_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ID, BOOK, 5, 4, "5:4", "AI question", "AI response", 10, 3, 7, 2);
  sqlite
    .prepare(`INSERT INTO edit_log (kind, row_key, book, action, source) VALUES ('tq', ?, ?, 'update', 'ai_pipeline')`)
    .run(ID, BOOK);
  const master = {
    id: ID,
    idCoerced: false,
    refRaw: "5:4",
    chapter: 5,
    verse: 4,
    occurrence: null,
    tags: null,
    quote: null,
    question: "new master question",
    response: "new master response",
  };
  const counts = await applyTsvRows(env, BOOK, "tq", [master], null);
  eq(counts.reimported_ai, 1, "AI-only row re-seeded from master");
  const stored = sqlite
    .prepare(`SELECT restored_from_version, updated_by, version FROM tq_rows WHERE book = ? AND id = ?`)
    .all(BOOK, ID);
  eq(stored[0].restored_from_version, null, "stale restore marker cleared on the AI-reseed path too");
  eq(stored[0].updated_by, null, "reclaimed to master-owned");
  eq(stored[0].version, 4, "version bumped");
}

console.log("\n[issue #616 ablation: a version-neutral reorder must NOT clear restored_from_version]");
{
  const { sqlite, env } = freshEnv();
  sqlite
    .prepare(
      `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, sort_order, version, restored_from_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ID, BOOK, 5, 4, "5:4", "same question", "same response", 999, 3, 2);
  // Out of master's order, as in the #610 case above (#1404).
  sqlite
    .prepare(
      `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, sort_order, version)
       VALUES ('tq02', ?, 5, 4, '5:4', 'second question', 'second response', 100, 1)`,
    )
    .run(BOOK);
  const second = {
    id: "tq02", idCoerced: false, refRaw: "5:4", chapter: 5, verse: 4, occurrence: null, tags: null, quote: null,
    question: "second question", response: "second response",
  };
  const master = {
    id: ID,
    idCoerced: false,
    refRaw: "5:4",
    chapter: 5,
    verse: 4,
    occurrence: null,
    tags: null,
    quote: null,
    question: "same question",
    response: "same response",
  };
  const counts = await applyTsvRows(env, BOOK, "tq", [master, second], null);
  eq(counts.reordered, 2, "content-identical reorder (both rows of the reordered verse)");
  const stored = sqlite.prepare(`SELECT restored_from_version FROM tq_rows WHERE book = ? AND id = ?`).all(BOOK, ID);
  eq(stored[0].restored_from_version, 2, "reorder changes no content, so the chip must stay exactly as it was");
}

console.log("\n[(b) the watermark is WITHHELD, and the STORED row proves it]");
{
  const { sqlite, env } = freshEnv();
  seedTombstone(sqlite);
  // Force the lost-CAS fallback (see (a2) above) so this run still produces a
  // real tombstone_blocked count to withhold on — the ordinary reissue case in
  // (a) now reclaims and no longer needs (or triggers) a withhold at all.
  const raced = withReclaimRace(env, sqlite, BOOK, ID);
  const counts = await applyTsvRows(raced, BOOK, "tq", [masterRow()], null);

  // The gate is consulted on the AGGREGATE, not on this raw object — that is the
  // step where an absent counter could be laundered into a present zero. Prove
  // the taint survives it by folding through the real aggregation path.
  const { zeroCountsForTest, addCountsForTest } = await import("./bookReimport.ts").then((m) => ({
    zeroCountsForTest: m.zeroCountsForTest,
    addCountsForTest: m.addCountsForTest,
  }));
  const aggregate = zeroCountsForTest();
  addCountsForTest(aggregate, counts);
  eq(aggregate.tombstone_blocked, 1, "the count survives aggregation (addCounts)");
  eq(shouldRecordResourceSync(aggregate), false, "the gate refuses to stamp on the aggregate");

  // Now the real write path the reimport-sync step takes when it withholds.
  await recordWithheldSyncIfAbsent(env, BOOK, "tq");
  const row = sqlite
    .prepare(`SELECT source_sha, origin FROM book_resource_syncs WHERE book = ? AND resource = ?`)
    .all(BOOK, "tq")[0];
  eq(row?.origin, "reimport_withheld", "STORED origin is 'reimport_withheld', NOT 'reimport'");
  eq(
    row?.source_sha,
    "withheld",
    "and the stored sha is the sentinel — a value no real commit sha can equal, so the export's " +
      "freshness gate reports master_ahead instead of the no_watermark/ok it would return for an absent row",
  );
}

console.log("\n[(c) the banner is QUERYABLE where the UI reads it]");
{
  const { sqlite, env } = freshEnv();
  seedTombstone(sqlite);
  const raced = withReclaimRace(env, sqlite, BOOK, ID);
  const counts = await applyTsvRows(raced, BOOK, "tq", [masterRow()], null);
  const { raiseTombstoneBlockAlertForTest } = await import("./bookReimport.ts");
  await raiseTombstoneBlockAlertForTest(env, BOOK, "tq", counts);

  const alert = sqlite
    .prepare(`SELECT username, severity, source, message FROM system_alerts WHERE source = ?`)
    .all(`reimport_id_blocked:${BOOK}:tq`)[0];
  eq(alert !== undefined, true, "an alert row exists in system_alerts");
  eq(alert?.severity, "error", "raised at error severity");
  eq(alert?.message.includes("1CH"), true, "names the book");
  eq(alert?.message.includes("hoig"), true, "names the actual blocked row id, so it is actionable");
  // Since option 1 shipped, a `tombstone_blocked` count means the reclaim
  // LOST its version-CAS race (this scenario), not a permanent freeze — the
  // message now says so, instead of the pre-fix "does NOT clear on its own"
  // framing, which no longer describes this case honestly.
  eq(
    alert?.message.includes("should resolve automatically"),
    true,
    "states the expected-to-self-heal-on-retry consequence, not a permanent freeze",
  );
  eq(
    alert?.message.includes("does NOT clear on its own"),
    false,
    "the pre-reclaim 'does NOT clear on its own' framing no longer applies to a pure reclaim-race block",
  );
  eq(
    alert?.message.includes("re-run the sync"),
    false,
    "and does NOT repeat the export_stale banner's advice, which cannot work here",
  );
}

console.log("\n[(f) issue #473 option A: idBlockedOverride force-releases the withhold]");
{
  const { sqlite, env } = freshEnv();
  seedTombstone(sqlite);
  const raced = withReclaimRace(env, sqlite, BOOK, ID);
  const counts = await applyTsvRows(raced, BOOK, "tq", [masterRow()], null);
  eq(counts.tombstone_blocked, 1, "sanity: this run genuinely blocked a row, same setup as (b)/(c)");

  // The override is scoped to the conflict_skipped/tombstone_blocked half
  // only — with no other withhold reason active, the aggregate now stamps.
  const { zeroCountsForTest, addCountsForTest } = await import("./bookReimport.ts");
  const aggregate = zeroCountsForTest();
  addCountsForTest(aggregate, counts);
  eq(shouldRecordResourceSync(aggregate), false, "sanity: withheld without the override, exactly like (b)");
  eq(shouldRecordResourceSync(aggregate, true), true, "idBlockedOverride true → the aggregate now stamps");

  // The real write path runChunkedReimport's override branch takes: record the
  // watermark, THEN raise the distinct "force-released" alert (never the
  // ordinary "still withheld" one, and never clearTombstoneBlockAlert, which
  // would silently delete this alert since both share the same source).
  await recordResourceSync(env, BOOK, "tq", "abc123def456", "reimport");
  const { raiseTombstoneBlockAlertForTest } = await import("./bookReimport.ts");
  await raiseTombstoneBlockAlertForTest(env, BOOK, "tq", aggregate, true);

  const syncRow = sqlite
    .prepare(`SELECT origin FROM book_resource_syncs WHERE book = ? AND resource = ?`)
    .all(BOOK, "tq")[0];
  eq(syncRow?.origin, "reimport", "the watermark WAS recorded — the override actually let the sync through");

  const alert = sqlite
    .prepare(`SELECT username, severity, source, message FROM system_alerts WHERE source = ? AND dismissed_at IS NULL`)
    .all(`reimport_id_blocked:${BOOK}:tq`)[0];
  eq(alert !== undefined, true, "the override still leaves a durable alert row behind");
  eq(alert?.severity, "warning", "raised at warning severity, not the ordinary withhold's error");
  eq(alert?.message.includes("force-released"), true, "names the override explicitly");
  eq(alert?.message.includes("allowIdBlocked"), true, "names the param a human would recognize");
  eq(
    alert?.message.includes("will NOT export to Door43 until this is cleared"),
    false,
    "must NOT reuse the ordinary withhold's wording — that promise is false once the override went through",
  );
  eq(
    alert?.message.includes("WILL delete them from master"),
    true,
    "states the actual consequence — Door43 loses the still-missing row(s) on this export",
  );
  eq(alert?.message.includes("hoig"), true, "still names the actual affected row id");
}

console.log("\n[(d) the HEALTHY path still stamps — no false withhold]");
{
  const { sqlite, env } = freshEnv();
  // No tombstone at all: master's row is genuinely new.
  const counts = await applyTsvRows(env, BOOK, "tq", [masterRow()], null);
  eq(counts.inserted, 1, "the row lands normally");
  eq(counts.tombstone_blocked, 0, "nothing blocked");
  eq(counts.conflict_skipped, 0, "nothing conflicted");
  eq(shouldRecordResourceSync(counts), true, "the gate permits the stamp");

  await recordResourceSync(env, BOOK, "tq", "abc123def456", "reimport");
  const row = sqlite
    .prepare(`SELECT source_sha, origin FROM book_resource_syncs WHERE book = ? AND resource = ?`)
    .all(BOOK, "tq")[0];
  eq(row?.origin, "reimport", "STORED origin is 'reimport' — the book IS certified in sync");
  eq(row?.source_sha, "abc123def456", "with master's real sha, not the sentinel");

  const alerts = sqlite.prepare(`SELECT COUNT(*) AS n FROM system_alerts WHERE source LIKE 'reimport_id_blocked:%'`).all()[0];
  eq(Number(alerts.n), 0, "and no banner is raised on a clean run");
}

// ── Reference-move attribution, at the CALLER (issue #540 item 3) ───────────
// classifyTsvRefMove/foldTsvRefBase are unit-tested, but every consequence that
// matters lives in applyTsvRows: whether apply_incomplete is set (which withholds
// the resource watermark and blocks the nightly export), whether the row is
// flagged, and whether a stale flag is cleared. This drives the REAL applyTsvRows
// over real SQLite, which is the only place those can be observed.
console.log("\n[reference-move attribution at the caller]");
{
  // An edited tq row that the APP moved 1:2 -> 1:6 after the watermark, while
  // master still sits at the ancestor. The livelock case.
  const seedUser = (sqlite) =>
    sqlite
      .prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7007, 'translator')`)
      .run();
  const seedMoved = (sqlite, { reviewKind = null } = {}) => {
    seedUser(sqlite);
    sqlite
      .prepare(
        `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, sort_order, updated_by, version, review_kind, review_reason)
         VALUES ('mv01', ?, 1, 6, '1:6', 'our question', 'our response', 10, 7, 3, ?, ?)`,
      )
      .run(BOOK, reviewKind, reviewKind ? "some earlier reason" : null);
    // Ancestor: the row at 1:2, logged before the boundary.
    const e = sqlite
      .prepare(
        `INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at)
         VALUES ('tq', 'mv01', ?, 'create', ?, 100)`,
      )
      .run(BOOK, JSON.stringify({ chapter: 1, verse: 2, ref_raw: "1:2", question: "our question", response: "our response" }));
    return Number(e.lastInsertRowid);
  };
  const masterAt = (ref, chapter, verse, extra = {}) => ({
    id: "mv01", idCoerced: false, refRaw: ref, chapter, verse,
    occurrence: null, tags: null, quote: null,
    question: "our question", response: "our response", ...extra,
  });

  // 1. Pure app-side move: no hold, no flag. This is the whole point.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seedMoved(sqlite);
    const counts = await applyTsvRows(env, BOOK, "tq", [masterAt("1:2", 1, 2)], null, {
      confirmedAt: 200, editId: boundary,
    });
    eq(counts.ref_moved_ours, 1, "app-side move is attributed to us");
    eq(counts.apply_incomplete, false, "…and does NOT withhold the resource watermark (the livelock kill)");
    const row = sqlite.prepare(`SELECT review_kind, version FROM tq_rows WHERE id='mv01'`).all()[0];
    eq(row.review_kind, null, "…and raises no flag");
    eq(row.version, 3, "…and writes nothing, so the version does not move");
  }

  // 2. Same move, but a previous run left the mis-attributed flag. Cleared, once.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seedMoved(sqlite, { reviewKind: "ref_moved" });
    const counts = await applyTsvRows(env, BOOK, "tq", [masterAt("1:2", 1, 2)], null, {
      confirmedAt: 200, editId: boundary,
    });
    eq(counts.apply_incomplete, false, "clearing a stale flag does not withhold the watermark");
    const row = sqlite.prepare(`SELECT review_kind, review_reason FROM tq_rows WHERE id='mv01'`).all()[0];
    eq(row.review_kind, null, "the stale ref_moved flag is cleared");
    eq(row.review_reason, null, "…reason too");
  }

  // 3. A merge_conflict flag is NOT collateral damage of that clear.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seedMoved(sqlite, { reviewKind: "merge_conflict" });
    await applyTsvRows(env, BOOK, "tq", [masterAt("1:2", 1, 2)], null, { confirmedAt: 200, editId: boundary });
    const row = sqlite.prepare(`SELECT review_kind FROM tq_rows WHERE id='mv01'`).all()[0];
    eq(row.review_kind, "merge_conflict", "an unacknowledged merge_conflict survives an ours_moved run");
  }

  // 4. Master moved instead: the old behavior, hold + flag, must be intact.
  {
    const { sqlite, env } = freshEnv();
    // D1 back at the ancestor, master re-anchored.
    sqlite.prepare(`UPDATE tq_rows SET chapter=1, verse=2, ref_raw='1:2' WHERE id='mv01'`).run();
    const boundary = seedMoved(sqlite);
    sqlite.prepare(`UPDATE tq_rows SET chapter=1, verse=2, ref_raw='1:2' WHERE id='mv01'`).run();
    const counts = await applyTsvRows(env, BOOK, "tq", [masterAt("1:9", 1, 9)], null, {
      confirmedAt: 200, editId: boundary,
    });
    eq(counts.ref_moved_theirs, 1, "a master-side move is attributed to Door43");
    eq(counts.apply_incomplete, true, "…and still withholds the resource watermark");
    const row = sqlite.prepare(`SELECT review_kind, review_reason FROM tq_rows WHERE id='mv01'`).all()[0];
    eq(row.review_kind, "ref_moved", "…and flags the row");
    eq(row.review_reason.includes("A Door43 editor moved this row"), true, "…naming Door43, which the ancestor proves");
    eq(row.review_reason.includes("export stays on hold"), true, "…and saying what actually releases the hold");
  }

  // 5. No ancestor at all: holds, and must NOT name Door43.
  {
    const { sqlite, env } = freshEnv();
    seedUser(sqlite);
    sqlite
      .prepare(
        `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, sort_order, updated_by, version)
         VALUES ('mv02', ?, 1, 6, '1:6', 'q', 'r', 10, 7, 3)`,
      )
      .run(BOOK);
    const counts = await applyTsvRows(
      env, BOOK, "tq",
      [{ id: "mv02", idCoerced: false, refRaw: "1:2", chapter: 1, verse: 2, occurrence: null, tags: null, quote: null, question: "q", response: "r" }],
      null, { confirmedAt: 200, editId: 999999 },
    );
    eq(counts.ref_moved_unattributable, 1, "no ancestor -> unattributable");
    eq(counts.apply_incomplete, true, "…still holds (fail safe)");
    const row = sqlite.prepare(`SELECT review_reason FROM tq_rows WHERE id='mv02'`).all()[0];
    eq(row.review_reason.includes("Door43 editor moved"), false, "…and never claims a Door43 editor moved it");
    eq(row.review_reason.includes("no edit history survives"), true, "…it states the measured cause");
  }

  // 6. A second nightly over an UNCHANGED ref_moved row must not re-bump the
  //    version (#567). flagRefMoved's dedup guard compares cur.review_reason
  //    to the reason it is about to write and no-ops when they already match —
  //    which only works if the `existing` SELECT actually fetches review_reason.
  //    Runs the real master-side-move case (case 4) twice over the same D1
  //    state and checks the row is byte-for-byte unchanged after the repeat.
  {
    const { sqlite, env } = freshEnv();
    sqlite.prepare(`UPDATE tq_rows SET chapter=1, verse=2, ref_raw='1:2' WHERE id='mv01'`).run();
    const boundary = seedMoved(sqlite);
    sqlite.prepare(`UPDATE tq_rows SET chapter=1, verse=2, ref_raw='1:2' WHERE id='mv01'`).run();
    const opts = { confirmedAt: 200, editId: boundary };
    const first = await applyTsvRows(env, BOOK, "tq", [masterAt("1:9", 1, 9)], null, opts);
    eq(first.ref_moved_theirs, 1, "first nightly flags the master-side move");
    const afterFirst = sqlite.prepare(`SELECT version, review_kind, review_reason FROM tq_rows WHERE id='mv01'`).all()[0];
    eq(afterFirst.review_kind, "ref_moved", "…row is flagged");

    const second = await applyTsvRows(env, BOOK, "tq", [masterAt("1:9", 1, 9)], null, opts);
    eq(second.ref_moved_theirs, 1, "second nightly still classifies the row as theirs_moved");
    const afterSecond = sqlite.prepare(`SELECT version, review_kind, review_reason FROM tq_rows WHERE id='mv01'`).all()[0];
    eq(afterSecond.version, afterFirst.version, "…but an unchanged reason does not re-bump the version (#567)");
    eq(afterSecond.review_reason, afterFirst.review_reason, "…the reason text itself is unchanged");
  }

  // 6b. #1258: a ref_moved mint records WHEN it was raised (`_meta.flag_at`)
  //     and the watermark it is bounded by (`flag_since`), exactly as the
  //     merge_no_base mint does. A later run that only re-words the same kind
  //     of flag (theirs_moved -> both_moved) keeps the FIRST mint's time, so
  //     the flag's age is not reset by a re-stamp.
  {
    const { sqlite, env } = freshEnv();
    sqlite.prepare(`UPDATE tq_rows SET chapter=1, verse=2, ref_raw='1:2' WHERE id='mv01'`).run();
    const boundary = seedMoved(sqlite);
    sqlite.prepare(`UPDATE tq_rows SET chapter=1, verse=2, ref_raw='1:2' WHERE id='mv01'`).run();
    const opts = { confirmedAt: 200, editId: boundary };
    const readFlag = () =>
      sqlite.prepare(`SELECT version, review_kind, review_reason, review_master_json FROM tq_rows WHERE id='mv01'`).all()[0];
    const T1 = Math.floor(FIXED_NOW_MS / 1000);
    await applyTsvRows(env, BOOK, "tq", [masterAt("1:9", 1, 9)], null, opts);
    const first = readFlag();
    eq(first.review_kind, "ref_moved", "#1258: the master-side move is flagged ref_moved");
    eq(parseSnap(first.review_master_json)._meta?.flag_at, T1, "#1258: …and the ref_moved mint records flag_at = the run's now");
    eq(parseSnap(first.review_master_json)._meta?.flag_since, 200, "#1258: …and flag_since = the run's watermark");

    // A day later the app ALSO moves the row (1:2 -> 1:6), so both sides moved:
    // same kind, different reason, so the flag is re-written.
    sqlite.prepare(`UPDATE tq_rows SET chapter=1, verse=6, ref_raw='1:6' WHERE id='mv01'`).run();
    const savedNow = Date.now;
    Date.now = () => FIXED_NOW_MS + 86400 * 1000;
    try {
      await applyTsvRows(env, BOOK, "tq", [masterAt("1:9", 1, 9)], null, opts);
    } finally {
      Date.now = savedNow;
    }
    const second = readFlag();
    eq(second.review_kind, "ref_moved", "#1258 re-stamp: still a ref_moved flag");
    eq(second.review_reason !== first.review_reason, true, "#1258 re-stamp: …whose reason WAS rewritten (the write happened)");
    eq(second.version > first.version, true, "#1258 re-stamp: …as a real versioned write");
    eq(parseSnap(second.review_master_json)._meta?.flag_at, T1, "#1258 re-stamp: …but flag_at keeps the FIRST mint's time");
    eq(parseSnap(second.review_master_json)._meta?.flag_since, 200, "#1258 re-stamp: …and its flag_since");
  }

  // 6c. #1258: a ref_moved re-stamp over a flag raised BEFORE flag_at existed
  //     (no snapshot) has no first mint to keep, so it records this run's.
  {
    const { sqlite, env } = freshEnv();
    sqlite.prepare(`UPDATE tq_rows SET chapter=1, verse=2, ref_raw='1:2' WHERE id='mv01'`).run();
    const boundary = seedMoved(sqlite, { reviewKind: "ref_moved" });
    sqlite.prepare(`UPDATE tq_rows SET chapter=1, verse=2, ref_raw='1:2' WHERE id='mv01'`).run();
    await applyTsvRows(env, BOOK, "tq", [masterAt("1:9", 1, 9)], null, { confirmedAt: 200, editId: boundary });
    const row = sqlite.prepare(`SELECT review_reason, review_master_json FROM tq_rows WHERE id='mv01'`).all()[0];
    eq(row.review_reason.includes("A Door43 editor moved this row"), true, "#1258: the pre-flag_at ref_moved flag is re-worded");
    eq(
      parseSnap(row.review_master_json)._meta?.flag_at,
      Math.floor(FIXED_NOW_MS / 1000),
      "#1258: …and, having no earlier flag_at to keep, records this run's",
    );
  }

  // 7. The references AGREE again, and a flag from an earlier run is still on
  //    the row (issue #588). Before the fix nothing cleared it: the only clear
  //    lived in the ours_moved branch, so a resolved reference kept its cleanup
  //    chip forever with nothing left to decide. Observed on AMO tq 3:14.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seedMoved(sqlite, { reviewKind: "ref_moved" });
    // A second row D1 holds BEFORE mv01 while master holds it after, so the
    // verse is out of master's order and mv01 still reaches the edited-row
    // resolution (#1404: a row whose verse is already in order is a no-op,
    // which 7b covers).
    sqlite
      .prepare(
        `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, sort_order, version)
         VALUES ('mv02', ?, 1, 6, '1:6', 'q2', 'r2', 5, 1)`,
      )
      .run(BOOK);
    const mv02 = { ...masterAt("1:6", 1, 6), id: "mv02", question: "q2", response: "r2" };
    // Master now sits where D1 does — the translator moved it in-app to match.
    const counts = await applyTsvRows(env, BOOK, "tq", [masterAt("1:6", 1, 6), mv02], null, {
      confirmedAt: 200, editId: boundary,
    });
    eq(counts.apply_incomplete, false, "an agreed reference does not withhold the watermark");
    eq(counts.ref_moved_theirs, 0, "…and is not counted as a move at all");
    const row = sqlite.prepare(`SELECT review_kind, review_reason, version, question FROM tq_rows WHERE id='mv01'`).all()[0];
    eq(row.review_kind, null, "the resolved ref_moved flag is cleared");
    eq(row.review_reason, null, "…reason too");
    eq(row.question, "our question", "…and no content field is touched");
    eq(row.version, 4, "…at the cost of exactly one version bump");

    // Once, not nightly: the second run finds no flag and writes nothing.
    await applyTsvRows(env, BOOK, "tq", [masterAt("1:6", 1, 6), mv02], null, { confirmedAt: 200, editId: boundary });
    const after = sqlite.prepare(`SELECT version FROM tq_rows WHERE id='mv01'`).all()[0];
    eq(after.version, 4, "…and the next nightly does not re-bump it");
  }

  // 7b. The SHAPE THE BUG WAS REPORTED IN: the reference is reconciled and
  //     nothing else diverges either, so the row is a plain no-op and never
  //     reaches the edited-candidate resolution above. The first cut of this fix
  //     cleared the flag only there, which left the chip standing for every
  //     tn/twl row (their stored sort_order forces `noop`) and for any tq row
  //     whose sort_order already matched file order. Found by cold review.
  {
    const { sqlite, env } = freshEnv();
    seedMoved(sqlite, { reviewKind: "ref_moved" });
    // 100 == the first row's file-order sort_order (makeVerseSortOrder is a
    // per-verse ordinal x100), so content AND order match: noop.
    sqlite.prepare(`UPDATE tq_rows SET sort_order = 100 WHERE id='mv01'`).run();
    const counts = await applyTsvRows(env, BOOK, "tq", [masterAt("1:6", 1, 6)], null, {
      confirmedAt: 200, editId: 1,
    });
    eq(counts.skipped_noop, 1, "the resolved row classifies as a no-op…");
    eq(counts.ref_moved_resolved, 1, "…and its stale flag is still cleared (#588)");
    const row = sqlite.prepare(`SELECT review_kind, review_reason, version, question FROM tq_rows WHERE id='mv01'`).all()[0];
    eq(row.review_kind, null, "flag gone");
    eq(row.review_reason, null, "…reason too");
    eq(row.version, 3, "…with NO version bump, so an open editor's If-Match still holds");
    eq(row.question, "our question", "…and no content touched");

    const second = await applyTsvRows(env, BOOK, "tq", [masterAt("1:6", 1, 6)], null, { confirmedAt: 200, editId: 1 });
    eq(second.ref_moved_resolved, 0, "…and there is nothing left to clear next night");
  }

  // 7c. Same, for tn — where a stored sort_order makes `noop` unconditional, so
  //     before the no-op clear NO tn row could ever shed a resolved flag.
  {
    const { sqlite, env } = freshEnv();
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7007, 'translator')`).run();
    sqlite
      .prepare(
        `INSERT INTO tn_rows (id, book, chapter, verse, ref_raw, note, sort_order, updated_by, version, review_kind, review_reason)
         VALUES ('tn01', ?, 1, 6, '1:6', 'our note', 42, 7, 3, 'ref_moved', 'some earlier reason')`,
      )
      .run(BOOK);
    const counts = await applyTsvRows(
      env, BOOK, "tn",
      [{ id: "tn01", idCoerced: false, refRaw: "1:6", chapter: 1, verse: 6, occurrence: null, tags: null, quote: null, note: "our note", support_reference: null }],
      null, { confirmedAt: 200, editId: 1 },
    );
    eq(counts.ref_moved_resolved, 1, "a tn row sheds its resolved flag despite the preserved local order");
    const row = sqlite.prepare(`SELECT review_kind, sort_order, version FROM tn_rows WHERE id='tn01'`).all()[0];
    eq(row.review_kind, null, "flag gone");
    eq(row.sort_order, 42, "…and the in-app reorder is NOT reverted (the HOS 11 bug stays fixed)");
    eq(row.version, 3, "…no version bump");
  }

  // 7d. The no-op clear is guarded the same way: a merge_conflict on an
  //     otherwise-identical row is not collateral damage.
  {
    const { sqlite, env } = freshEnv();
    seedMoved(sqlite, { reviewKind: "merge_conflict" });
    sqlite.prepare(`UPDATE tq_rows SET sort_order = 100 WHERE id='mv01'`).run();
    const counts = await applyTsvRows(env, BOOK, "tq", [masterAt("1:6", 1, 6)], null, { confirmedAt: 200, editId: 1 });
    eq(counts.ref_moved_resolved, 0, "nothing is counted as resolved");
    const row = sqlite.prepare(`SELECT review_kind FROM tq_rows WHERE id='mv01'`).all()[0];
    eq(row.review_kind, "merge_conflict", "a merge_conflict survives the no-op path");
  }

  // 7e. Every OTHER review_kind this codebase writes survives too — the guard is
  //     an equality on 'ref_moved', and a widened guard would silently drop these
  //     (merge_no_base is a live writer; merge_kept is retired but may still sit
  //     on rows until the nightly retire sweep reaches them).
  for (const kept of ["merge_kept", "merge_no_base"]) {
    const { sqlite, env } = freshEnv();
    seedMoved(sqlite, { reviewKind: kept });
    sqlite.prepare(`UPDATE tq_rows SET sort_order = 100 WHERE id='mv01'`).run();
    await applyTsvRows(env, BOOK, "tq", [masterAt("1:6", 1, 6)], null, { confirmedAt: 200, editId: 1 });
    const row = sqlite.prepare(`SELECT review_kind FROM tq_rows WHERE id='mv01'`).all()[0];
    eq(row.review_kind, kept, `a ${kept} flag survives the no-op path`);
  }

  // 7f. The clear is book-scoped. A same-id flagged row in ANOTHER book must not
  //     be caught by it — row ids are only unique per book, so dropping `book`
  //     from the statement's WHERE would silently clear flags across the canon.
  {
    const { sqlite, env } = freshEnv();
    seedMoved(sqlite, { reviewKind: "ref_moved" });
    sqlite.prepare(`UPDATE tq_rows SET sort_order = 100 WHERE id='mv01'`).run();
    sqlite
      .prepare(
        `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, sort_order, updated_by, version, review_kind, review_reason)
         VALUES ('mv01', 'HOS', 1, 6, '1:6', 'other book', 'other book', 100, 7, 3, 'ref_moved', 'their reason')`,
      )
      .run();
    const counts = await applyTsvRows(env, BOOK, "tq", [masterAt("1:6", 1, 6)], null, { confirmedAt: 200, editId: 1 });
    eq(counts.ref_moved_resolved, 1, "exactly one row is cleared…");
    const other = sqlite.prepare(`SELECT review_kind FROM tq_rows WHERE id='mv01' AND book='HOS'`).all()[0];
    eq(other.review_kind, "ref_moved", "…and the same id in another book keeps its flag");
  }

  // 7g. A PROTECTED tn row (preserve/hint/trashed) whose reference agrees while
  //     its note diverges. It never reaches the no-op path, and the first cut of
  //     the edited-path clear excluded protected rows outright — so the chip was
  //     permanent on exactly the rows nobody will edit again (PR #589 review).
  //     The clear now keys on measured agreement, and routes through the
  //     version-neutral statement because buildTsvEditedWriteStmt's WHERE
  //     re-asserts preserve = 0 and would 0-change.
  for (const [col, val] of [["preserve", 1], ["hint", 1], ["trashed_at", 1700000000]]) {
    const { sqlite, env } = freshEnv();
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7007, 'translator')`).run();
    sqlite
      .prepare(
        `INSERT INTO tn_rows (id, book, chapter, verse, ref_raw, note, sort_order, updated_by, version, review_kind, review_reason, ${col})
         VALUES ('tnp1', ?, 1, 6, '1:6', 'our note', 42, 7, 3, 'ref_moved', 'some earlier reason', ?)`,
      )
      .run(BOOK, val);
    const counts = await applyTsvRows(
      env, BOOK, "tn",
      // Same reference, DIFFERENT note -> classified "edited", not a no-op.
      [{ id: "tnp1", idCoerced: false, refRaw: "1:6", chapter: 1, verse: 6, occurrence: null, tags: null, quote: null, note: "master note", support_reference: null }],
      null, { confirmedAt: 200, editId: 1 },
    );
    eq(counts.ref_moved_resolved, 1, `a ${col} row sheds its resolved flag`);
    const row = sqlite.prepare(`SELECT review_kind, review_reason, note, version FROM tn_rows WHERE id='tnp1'`).all()[0];
    eq(row.review_kind, null, "flag gone");
    eq(row.review_reason, null, "…reason too");
    eq(row.note, "our note", "…and the protected note is NOT overwritten from master");
    eq(row.version, 3, "…no version bump");
  }

  // 7h. Same protected row, but the references still DIFFER: the flag must stay.
  //     classifyTsvRefMove answers "none" for a protected row by policy without
  //     comparing anything, so a clear keyed on that would wrongly fire here.
  {
    const { sqlite, env } = freshEnv();
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7007, 'translator')`).run();
    sqlite
      .prepare(
        `INSERT INTO tn_rows (id, book, chapter, verse, ref_raw, note, sort_order, updated_by, version, review_kind, review_reason, preserve)
         VALUES ('tnp2', ?, 1, 6, '1:6', 'our note', 42, 7, 3, 'ref_moved', 'some earlier reason', 1)`,
      )
      .run(BOOK);
    const counts = await applyTsvRows(
      env, BOOK, "tn",
      [{ id: "tnp2", idCoerced: false, refRaw: "1:9", chapter: 1, verse: 9, occurrence: null, tags: null, quote: null, note: "our note", support_reference: null }],
      null, { confirmedAt: 200, editId: 1 },
    );
    eq(counts.ref_moved_resolved, 0, "a still-divergent reference clears nothing…");
    const row = sqlite.prepare(`SELECT review_kind FROM tn_rows WHERE id='tnp2'`).all()[0];
    eq(row.review_kind, "ref_moved", "…and the protected row keeps its flag");
  }

  // 8. That clear must not become a way to lose an unacknowledged content
  //    conflict, which says something the reference never did.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seedMoved(sqlite, { reviewKind: "merge_conflict" });
    await applyTsvRows(env, BOOK, "tq", [masterAt("1:6", 1, 6)], null, { confirmedAt: 200, editId: boundary });
    const row = sqlite.prepare(`SELECT review_kind FROM tq_rows WHERE id='mv01'`).all()[0];
    eq(row.review_kind, "merge_conflict", "a merge_conflict survives an agreed-reference run");
  }

  // 9. A #547 item 1 escalation keyed on ref-level lineage evidence was tried
  //    and reverted (PR #854 multi-model review, 2026-09-21): a DIFFERENT
  //    row sitting at the SAME ancestor verse being touched by a Door43
  //    editor must NOT hold THIS row's legitimate app-side move. Shaped like
  //    case 1 (D1 at 1:6, master reporting 1:2, same as the ancestor) with
  //    lineage evidence naming "1:2" as human-touched — exactly what a
  //    neighboring tn/tq note at that verse would produce, since
  //    refsTouchedInTsv (masterLineage.ts) maps evidence to the Reference
  //    column with no row-id filter. Must classify identically to case 1:
  //    no hold, no flag, published.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seedMoved(sqlite);
    const lineage = {
      mayHoldHumanEdit: true,
      hasHumanCommit: true,
      incomplete: false,
      incompleteReason: "",
      counts: { ours: 0, ai: 0, human: 1 },
      humanShas: ["a".repeat(40)],
      refsComplete: true,
      humanRefs: ["1:2"],
      refsReason: "",
    };
    const counts = await applyTsvRows(env, BOOK, "tq", [masterAt("1:2", 1, 2)], null, {
      confirmedAt: 200, editId: boundary, lineage,
    });
    eq(counts.ref_moved_ours, 1, "still attributed to us — verse-level evidence must not stand in for row-level proof");
    eq(counts.ref_moved_both, 0, "…never escalated to both_moved");
    eq(counts.apply_incomplete, false, "…and the resource watermark is NOT withheld");
    const row = sqlite.prepare(`SELECT review_kind FROM tq_rows WHERE id='mv01'`).all()[0];
    eq(row.review_kind, null, "…and no flag is raised");
  }
}

// ── AI-vs-human conflict policy at the caller (#540 item 2) ─────────────────
// The pure computeTsvMerge decision is covered in tsvMerge.test.mjs. What is
// NOT — and where every defect in the last change of this shape lived — is the
// caller: whether a keep_ai_master row is actually written, flagged, counted,
// and, critically, whether it withholds the resource watermark. It must not:
// the export is how the kept human edit reaches Door43.
console.log("\n[AI-vs-human conflict policy at the caller]");
{
  const seedContested = (sqlite) => {
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7007, 'translator')`).run();
    sqlite
      .prepare(
        `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, quote, question, response, sort_order, updated_by, version)
         VALUES ('ai01', ?, 1, 2, '1:2', null, 'our question', 'our response', 10, 7, 3)`,
      )
      .run(BOOK);
    // The ancestor: what D1 held when the export last published this row.
    const e = sqlite
      .prepare(
        `INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at)
         VALUES ('tq', 'ai01', ?, 'create', ?, 100)`,
      )
      .run(
        BOOK,
        JSON.stringify({ chapter: 1, verse: 2, ref_raw: "1:2", question: "our question", response: "base response" }),
      );
    return Number(e.lastInsertRowid);
  };
  // Master's row: the response moved on that side too, so BOTH sides moved it.
  const masterRowAt = (response) => ({
    id: "ai01", idCoerced: false, refRaw: "1:2", chapter: 1, verse: 2,
    occurrence: null, tags: null, quote: null, question: "our question", response,
  });
  const AI_ONLY = {
    mayHoldHumanEdit: false, hasHumanCommit: false, incomplete: false, incompleteReason: "",
    counts: { ours: 1, ai: 1, human: 0 }, humanShas: [],
  };
  const HAS_HUMAN = {
    mayHoldHumanEdit: true, hasHumanCommit: true, incomplete: false, incompleteReason: "",
    counts: { ours: 1, ai: 0, human: 1 }, humanShas: ["abc123"],
  };
  const readRow = (sqlite) =>
    sqlite.prepare(`SELECT response, review_kind, review_reason, version FROM tq_rows WHERE id='ai01'`).all()[0];

  // 1. The AMO 4:2 shape. Only our export and the pipeline moved master, so the
  //    app edit wins — and, since 2026-09-02, WITHOUT a review flag: the decision
  //    rested on a complete lineage walk with no Door43 editor's commit, so there
  //    is nothing for a translator to verify. (JER tq 3:6/3:8/3:19 sat under a
  //    "Kept over Door43 — verify" chip for days against bp-assistant's own
  //    evening push; the chip's text said no editor was involved.)
  {
    const { sqlite, env } = freshEnv();
    const boundary = seedContested(sqlite);
    const versionBefore = readRow(sqlite).version;
    const counts = await applyTsvRows(env, BOOK, "tq", [masterRowAt("the AI run's response")], null, {
      confirmedAt: 200, editId: boundary, lineage: AI_ONLY,
    });
    const row = readRow(sqlite);
    eq(row.response, "our response", "the app edit is KEPT — master's AI-authored value never lands");
    eq(counts.merge_kept_ai, 1, "…counted as merge_kept_ai, so the run summary still reports it");
    eq(counts.merge_adopted, 0, "…and never counted as an adoption");
    eq(counts.merge_master_wins, 0, "…and NOT a master-wins flag: keep_ai_master is D1-wins, its own line (#706)");
    eq(counts.merge_refused, 0, "…and never as a refusal, which would freeze the export at 5");
    eq(counts.apply_incomplete, false, "…and does NOT withhold the watermark: the export must publish this");
    eq(row.review_kind, null, "…and the row is NOT flagged: the finding was measured, not inferred");
    eq(row.review_reason, null, "…no reason text either");
    // A kept-alone row makes no write at all — no flag-only write, so no
    // version bump to 409 an open tab (#539).
    eq(row.version, versionBefore, "…and no write happened: the version is untouched");

    // 2. Re-running the same night's shape is equally silent. The condition
    //    recurs every sync until the export publishes the kept value.
    const again = await applyTsvRows(env, BOOK, "tq", [masterRowAt("the AI run's response")], null, {
      confirmedAt: 200, editId: boundary, lineage: AI_ONLY,
    });
    eq(again.merge_kept_ai, 1, "the conflict is still detected on the next run");
    eq(readRow(sqlite).version, versionBefore, "…and still writes nothing");
  }

  // 2b. The MIXED row: master moved a field the translator never touched (question)
  //     AND the contested field (response). The untouched field is adopted — a
  //     real content write, with a version bump and an `update` audit row — while
  //     the contested one is kept, and still no review flag results.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seedContested(sqlite);
    const versionBefore = readRow(sqlite).version;
    const counts = await applyTsvRows(
      env,
      BOOK,
      "tq",
      [{ ...masterRowAt("the AI run's response"), question: "master's reworded question" }],
      null,
      { confirmedAt: 200, editId: boundary, lineage: AI_ONLY },
    );
    const row = sqlite
      .prepare(`SELECT question, response, review_kind, version FROM tq_rows WHERE id='ai01'`)
      .all()[0];
    eq(row.response, "our response", "the contested field is kept");
    eq(row.question, "master's reworded question", "…the field only master moved is adopted");
    eq(counts.merge_kept_ai, 1, "…counted as kept");
    eq(counts.merge_adopted, 1, "…and as an adoption");
    eq(row.review_kind, null, "…and still no review flag");
    eq(row.version, versionBefore + 1, "…the adoption is a real write: one version bump");
    const audit = sqlite.prepare(`SELECT action FROM edit_log WHERE row_key = 'ai01' ORDER BY id DESC LIMIT 1`).all()[0];
    eq(audit?.action, "update", "…with an update audit row behind it");
  }

  // 3. A human commit on master since the ancestor: unchanged behaviour, master
  //    still wins. This is the half of the policy that must NOT move.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seedContested(sqlite);
    const counts = await applyTsvRows(env, BOOK, "tq", [masterRowAt("a maintainer's fix")], null, {
      confirmedAt: 200, editId: boundary, lineage: HAS_HUMAN,
    });
    const row = readRow(sqlite);
    eq(row.response, "a maintainer's fix", "a human-authored master edit still wins the collision");
    eq(counts.merge_adopted, 1, "…counted as an adoption");
    eq(counts.merge_kept_ai, 0, "…and not as a kept AI conflict");
    eq(counts.merge_conflicts, 1, "…one merge_conflicts row (the adopting write)");
    eq(counts.merge_master_wins, 1, "…surfaced as a master-wins flag for review (#706)");
    eq(row.review_reason.includes("was merged over a different change saved in the app"), true, "…with the merge_conflict wording (#1090)");
    // #684: HAS_HUMAN is the pre-#684 shape (shas, no identity), so the message
    // is byte-identical to what it was before this shipped.
    eq(row.review_reason.includes("Door43 edits to this file:"), false, "…and, with no identity measured, names nobody");
  }

  // 3b. #684: the same collision with identity in the lineage. Same winner,
  //     same counts, same flag — the message now says who moved the file.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seedContested(sqlite);
    const counts = await applyTsvRows(env, BOOK, "tq", [masterRowAt("a maintainer's fix")], null, {
      confirmedAt: 200,
      editId: boundary,
      lineage: {
        ...HAS_HUMAN,
        humanCommits: [{ sha: "b39f0c72aa18", author: "Stephen Wunrow", date: "2026-08-14T09:05:41Z" }],
      },
    });
    const row = readRow(sqlite);
    eq(row.response, "a maintainer's fix", "master still wins — presentation only, no decision moved");
    eq(counts.merge_adopted, 1, "…still counted as an adoption");
    eq(counts.merge_kept_ai, 0, "…and not as a kept AI conflict");
    eq(row.review_kind, "merge_conflict", "…flagged the same way");
    eq(
      row.review_reason.startsWith("A Door43 edit to this row's response was merged over a different change saved in the app."),
      true,
      "…the outcome still leads (the chip clamps to two lines)",
    );
    eq(
      row.review_reason.includes(`Door43 edits to this file: ${ISO_NAME('Stephen Wunrow')} on 2026-08-14 (b39f0c7).`),
      true,
      "…with the who/when appended, scoped to the file because that is what the walk measured",
    );

    // COLD REVIEW F1 at THIS site, which is the one whose dedup guard compares
    // reason text (bookReimport.ts: stripHumanCommitEvidence on both sides).
    // The translator re-edits the row, so tonight's run re-detects the very same
    // both-changed finding — but the window now holds one more human commit, so
    // the clause renders differently. The reason must NOT be rewritten: the
    // finding did not change, and only the identity drifted.
    //
    // ABLATION: replace the guard with the pre-fix `cur.review_reason !== reason`
    // and this assertion fails (the reason is rewritten to name Richard Mahn).
    sqlite.prepare(`UPDATE tq_rows SET response = 'our response', version = 5 WHERE id='ai01'`).run();
    const reasonBefore = readRow(sqlite).review_reason;
    await applyTsvRows(env, BOOK, "tq", [masterRowAt("a maintainer's fix")], null, {
      confirmedAt: 200,
      editId: boundary,
      lineage: {
        ...HAS_HUMAN,
        counts: { ours: 1, ai: 0, human: 2 },
        humanShas: ["c41d0e99aa71", "b39f0c72aa18"],
        humanCommits: [
          { sha: "c41d0e99aa71", author: "Richard Mahn", date: "2026-08-17T11:31:02Z" },
          { sha: "b39f0c72aa18", author: "Stephen Wunrow", date: "2026-08-14T09:05:41Z" },
        ],
      },
    });
    const reRun = readRow(sqlite);
    eq(reRun.response, "a maintainer's fix", "the re-detected conflict still resolves master-wins");
    eq(reRun.review_kind, "merge_conflict", "…still flagged the same way");
    eq(reRun.review_reason, reasonBefore, "…and the reason is NOT rewritten for identity drift alone");
    eq(reRun.review_reason.includes(ISO_NAME("Richard Mahn")), false, "…so no churn from the newly measured commit");
  }

  // 3c. #1258: a merge_conflict mint records `_meta.flag_at` (the run's now)
  //     and `flag_since` (the run's watermark), as the merge_no_base mint does.
  //     A later run whose finding changes (a second field now collides too)
  //     re-writes the reason but keeps the FIRST mint's flag_at.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seedContested(sqlite);
    const opts = { confirmedAt: 200, editId: boundary, lineage: HAS_HUMAN };
    const readFlag = () =>
      sqlite.prepare(`SELECT version, review_kind, review_reason, review_master_json FROM tq_rows WHERE id='ai01'`).all()[0];
    const T1 = Math.floor(FIXED_NOW_MS / 1000);
    await applyTsvRows(env, BOOK, "tq", [masterRowAt("a maintainer's fix")], null, opts);
    const first = readFlag();
    eq(first.review_kind, "merge_conflict", "#1258: the collision is flagged merge_conflict");
    eq(parseSnap(first.review_master_json)._meta?.flag_at, T1, "#1258: …and the merge_conflict mint records flag_at = the run's now");
    eq(parseSnap(first.review_master_json)._meta?.flag_since, 200, "#1258: …and flag_since = the run's watermark");
    eq(parseSnap(first.review_master_json).response, "a maintainer's fix", "#1258: …next to Door43's own values, unchanged");

    // A day later both sides have moved the question as well: same kind of
    // flag, a different finding ("question and response"), so it is re-written.
    sqlite
      .prepare(`UPDATE tq_rows SET question = 'our reworded question', response = 'our response', version = version + 1 WHERE id='ai01'`)
      .run();
    const savedNow = Date.now;
    Date.now = () => FIXED_NOW_MS + 86400 * 1000;
    try {
      await applyTsvRows(
        env, BOOK, "tq",
        [{ ...masterRowAt("a second maintainer fix"), question: "master's reworded question" }],
        null, opts,
      );
    } finally {
      Date.now = savedNow;
    }
    const second = readFlag();
    eq(second.review_kind, "merge_conflict", "#1258 re-stamp: still a merge_conflict flag");
    eq(second.review_reason.includes("question and response"), true, "#1258 re-stamp: …whose reason WAS rewritten for the new finding");
    eq(second.version > first.version + 1, true, "#1258 re-stamp: …as a real versioned write");
    eq(parseSnap(second.review_master_json)._meta?.flag_at, T1, "#1258 re-stamp: …but flag_at keeps the FIRST mint's time");
    eq(parseSnap(second.review_master_json)._meta?.flag_since, 200, "#1258 re-stamp: …and its flag_since");
  }

  // 4. No lineage at all — the field an in-flight Workflow's memoized plan does
  //    not carry. Must read as "a human may have", i.e. today's behaviour.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seedContested(sqlite);
    const counts = await applyTsvRows(env, BOOK, "tq", [masterRowAt("a maintainer's fix")], null, {
      confirmedAt: 200, editId: boundary,
    });
    eq(readRow(sqlite).response, "a maintainer's fix", "an absent lineage keeps master-wins, not D1-wins");
    eq(counts.merge_kept_ai, 0, "…and never reports a kept AI conflict it did not measure");
  }

  // 5. A row that ALSO moved reference keeps the reference-move flag. That flag
  //    is the only thing telling the translator why the whole book+resource has
  //    stopped exporting, and a kept-conflict message replacing it would both
  //    destroy that and describe an export that is not going to run.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seedContested(sqlite);
    const moved = { ...masterRowAt("the AI run's response"), refRaw: "1:9", verse: 9 };
    const counts = await applyTsvRows(env, BOOK, "tq", [moved], null, {
      confirmedAt: 200, editId: boundary, lineage: AI_ONLY,
    });
    const row = readRow(sqlite);
    eq(counts.apply_incomplete, true, "a master-side reference move still withholds the watermark");
    eq(row.review_kind, "ref_moved", "…and the row keeps the reference-move flag, not the kept-conflict one");
    eq(
      row.review_reason.includes("kept over Door43's"),
      false,
      "…so the hold's explanation is not overwritten by a publish the hold prevents",
    );
  }

  // 6. An INCOMPLETE walk that happened to see no human commit is not the same
  //    claim as a complete one that found none — and only the complete one may
  //    flip the outcome.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seedContested(sqlite);
    const counts = await applyTsvRows(env, BOOK, "tq", [masterRowAt("a maintainer's fix")], null, {
      confirmedAt: 200,
      editId: boundary,
      lineage: {
        mayHoldHumanEdit: true, hasHumanCommit: false, incomplete: true, incompleteReason: "page_cap",
        counts: { ours: 0, ai: 3, human: 0 }, humanShas: [],
      },
    });
    eq(readRow(sqlite).response, "a maintainer's fix", "an incomplete walk protects master exactly like a human commit");
    eq(counts.merge_kept_ai, 0, "…and does not report a kept AI conflict");
  }

  // 7. Issue #607: the per-row narrowing itself, through the REAL call site
  //    (applyTsvRows -> masterMayHoldHumanEditForVerse(cutoff.lineage,
  //    row.chapter, row.verse)) — not just the pure computeTsvMerge decision,
  //    which masterLineage.test.mjs already covers against two real richmahn
  //    tn_JER.tsv commits. This is what proves row.chapter/row.verse are the
  //    values actually threaded through, the same way #557's own per-verse
  //    fix had to be proven at computeVerseMerge's caller, not just at
  //    computeVerseMerge itself.
  {
    const humanTouchedElsewhere = {
      mayHoldHumanEdit: true, hasHumanCommit: true, incomplete: false, incompleteReason: "",
      counts: { ours: 1, ai: 0, human: 1 }, humanShas: ["abc123"],
      // Complete per-ref evidence — but the human commit landed at 5:5, not at
      // this row's own ref (1:2).
      refsComplete: true, humanRefs: ["5:5"],
    };
    const { sqlite, env } = freshEnv();
    const boundary = seedContested(sqlite);
    const counts = await applyTsvRows(env, BOOK, "tq", [masterRowAt("the AI run's response")], null, {
      confirmedAt: 200, editId: boundary, lineage: humanTouchedElsewhere,
    });
    const row = readRow(sqlite);
    eq(
      row.response, "our response",
      "file-level mayHoldHumanEdit=true, but the human commit's own ref evidence never touched THIS row -> kept",
    );
    eq(counts.merge_kept_ai, 1, "…counted as merge_kept_ai, same as the file-level AI_ONLY case");
    eq(counts.merge_adopted, 0, "…never counted as an adoption");
  }
  {
    const humanTouchedThisRow = {
      mayHoldHumanEdit: true, hasHumanCommit: true, incomplete: false, incompleteReason: "",
      counts: { ours: 1, ai: 0, human: 1 }, humanShas: ["abc123"],
      // Same shape, but this time the evidence DOES name this row's own ref.
      refsComplete: true, humanRefs: ["1:2"],
    };
    const { sqlite, env } = freshEnv();
    const boundary = seedContested(sqlite);
    const counts = await applyTsvRows(env, BOOK, "tq", [masterRowAt("a maintainer's fix")], null, {
      confirmedAt: 200, editId: boundary, lineage: humanTouchedThisRow,
    });
    const row = readRow(sqlite);
    eq(row.response, "a maintainer's fix", "…and when the evidence DOES name this row, master still wins there");
    eq(counts.merge_adopted, 1, "…counted as an adoption, same as the file-level HAS_HUMAN case");
    eq(counts.merge_kept_ai, 0, "…and never as a kept AI conflict");
  }

  // 8b. #706: a MIXED run — one master-wins conflict AND one kept-alone row in
  //     the SAME applyTsvRows call, the exact shape that made the "Pull from
  //     Door43" summary undercount. On the TSV side merge_conflicts is bumped
  //     only for the adopting (master-wins) write, while the kept-alone row lands
  //     in merge_kept_ai alone — so the old summary math,
  //     `max(0, merge_conflicts - merge_kept_ai)`, cancelled the real flag to 0.
  //     merge_master_wins counts the flagged row directly and must stay 1.
  {
    const { sqlite, env } = freshEnv();
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7007, 'translator')`).run();
    // Two contested rows: both sides moved `response` on each.
    //  - keep01 @ 1:2 — no human commit at its ref → keep_ai_master (D1 wins, kept alone)
    //  - win01  @ 1:5 — a human commit AT its ref     → adopt_conflict (master wins, flagged)
    sqlite
      .prepare(
        `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, quote, question, response, sort_order, updated_by, version)
         VALUES ('keep01', ?, 1, 2, '1:2', null, 'our question', 'our response A', 10, 7, 3),
                ('win01',  ?, 1, 5, '1:5', null, 'our question', 'our response B', 20, 7, 3)`,
      )
      .run(BOOK, BOOK);
    const e1 = sqlite
      .prepare(`INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at) VALUES ('tq', 'keep01', ?, 'create', ?, 100)`)
      .run(BOOK, JSON.stringify({ chapter: 1, verse: 2, ref_raw: "1:2", question: "our question", response: "base response A" }));
    const e2 = sqlite
      .prepare(`INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at) VALUES ('tq', 'win01', ?, 'create', ?, 100)`)
      .run(BOOK, JSON.stringify({ chapter: 1, verse: 5, ref_raw: "1:5", question: "our question", response: "base response B" }));
    const boundary = Math.max(Number(e1.lastInsertRowid), Number(e2.lastInsertRowid));
    const lineage = {
      mayHoldHumanEdit: true, hasHumanCommit: true, incomplete: false, incompleteReason: "",
      counts: { ours: 1, ai: 1, human: 1 }, humanShas: ["abc123"],
      // Complete per-ref evidence naming ONLY win01's ref.
      refsComplete: true, humanRefs: ["1:5"],
    };
    const mkRow = (id, ref, chapter, verse, response) => ({
      id, idCoerced: false, refRaw: ref, chapter, verse,
      occurrence: null, tags: null, quote: null, question: "our question", response,
    });
    const counts = await applyTsvRows(
      env, BOOK, "tq",
      [mkRow("keep01", "1:2", 1, 2, "the AI run's response"), mkRow("win01", "1:5", 1, 5, "a maintainer's fix")],
      null,
      { confirmedAt: 200, editId: boundary, lineage },
    );
    const rows = Object.fromEntries(
      sqlite.prepare(`SELECT id, response, review_kind FROM tq_rows WHERE id IN ('keep01','win01')`).all().map((r) => [r.id, r]),
    );
    eq(rows.keep01.response, "our response A", "the kept-alone row keeps D1's value");
    eq(rows.keep01.review_kind, null, "…with no review flag (keep_ai_master mints none)");
    eq(rows.win01.response, "a maintainer's fix", "the master-wins row adopts Door43's value");
    eq(rows.win01.review_kind, "merge_conflict", "…and IS flagged for review");
    eq(counts.merge_kept_ai, 1, "one kept-alone row");
    eq(counts.merge_conflicts, 1, "one adopting (master-wins) write bumped merge_conflicts");
    eq(counts.merge_adopted, 1, "…and merge_adopted");
    eq(counts.merge_master_wins, 1, "merge_master_wins counts the flagged row directly");
    // The regression itself: the counter the summary now reads does NOT cancel.
    eq(
      Math.max(0, counts.merge_conflicts - counts.merge_kept_ai),
      0,
      "the OLD summary math would have hidden the flag (this is the bug #706 fixes)",
    );
    eq(counts.merge_master_wins, 1, "…while merge_master_wins keeps the flag visible");
  }

  // 9. PR #644 review finding F2: the per-ref evidence is keyed to the ref AS
  //    IT STOOD when the human's own commit touched it — but a LATER bot/AI
  //    commit can move a row's Reference before this run's HEAD parse (the
  //    real, independently-tracked ref_moved phenomenon covered above, issue
  //    #588). Checking only `row`'s CURRENT ref (master's fresh parse) would
  //    miss evidence recorded under the OLD ref and wrongly let master's
  //    later content win a both-changed conflict over a genuine human edit.
  //    The call site now ALSO checks `cur`'s (D1's own last-known) ref,
  //    OR'd in — strictly protective, since OR can only add coverage.
  {
    const humanTouchedOldRef = {
      mayHoldHumanEdit: true, hasHumanCommit: true, incomplete: false, incompleteReason: "",
      counts: { ours: 1, ai: 0, human: 1 }, humanShas: ["def456"],
      // Evidence recorded under the OLD ref (1:2) — where the human's own
      // commit actually landed, before a later commit moved the row.
      refsComplete: true, humanRefs: ["1:2"],
    };
    const { sqlite, env } = freshEnv();
    const boundary = seedContested(sqlite); // D1's cur row: still at chapter=1, verse=2
    // Master's CURRENT HEAD: this same id now sits at 1:9 (moved since the
    // human's commit) and its content changed too.
    const moved = { ...masterRowAt("a maintainer's fix at the new ref"), refRaw: "1:9", verse: 9 };
    const counts = await applyTsvRows(env, BOOK, "tq", [moved], null, {
      confirmedAt: 200, editId: boundary, lineage: humanTouchedOldRef,
    });
    const row = readRow(sqlite);
    eq(
      row.response,
      "a maintainer's fix at the new ref",
      "evidence recorded under the OLD ref still protects the row after a later ref move — the call site also " +
        "checks D1's OWN stored ref (cur.chapter/cur.verse), not just master's current one",
    );
    eq(counts.merge_adopted, 1, "…the content is a normal adoption, not a kept-AI conflict");
    eq(counts.merge_kept_ai, 0, "…never treated as untrusted AI/bot content because the ref moved");
  }
}

// ── merge_no_base_refs folds through the REAL addCounts (issue #537) ─────────
// The banner's ref list is a capped diagnostic sample merged across Workflow
// chunks. Everything that makes it safe lives in addCounts — the cap, and
// tolerating a chunk memoized before the field existed — and none of it was
// covered, so a dropped `break` or a missing `??` would have gone red nowhere.
// Folds through the same real aliases the blocked_samples case above uses,
// rather than re-implementing the aggregation.
{
  const { zeroCountsForTest, addCountsForTest } = await import("./bookReimport.ts").then((m) => ({
    zeroCountsForTest: m.zeroCountsForTest,
    addCountsForTest: m.addCountsForTest,
  }));

  // Two chunks' worth of refs merge and accumulate.
  const agg = zeroCountsForTest();
  const chunkA = zeroCountsForTest();
  chunkA.merge_no_base = 2;
  chunkA.merge_no_base_refs = ["40:5", "40:6"];
  const chunkB = zeroCountsForTest();
  chunkB.merge_no_base = 1;
  chunkB.merge_no_base_refs = ["42:2"];
  addCountsForTest(agg, chunkA);
  addCountsForTest(agg, chunkB);
  eq(agg.merge_no_base, 3, "counts sum across chunks");
  eq((agg.merge_no_base_refs ?? []).join(","), "40:5,40:6,42:2", "refs concatenate in chunk order");

  // A chunk memoized before the field existed carries a count and NO refs. It
  // must fold without throwing and without poisoning the count — the banner
  // then reports a count larger than the sample, which buildNoBaseSentence
  // renders as "+N more".
  const legacy = zeroCountsForTest();
  legacy.merge_no_base = 5;
  delete legacy.merge_no_base_refs;
  addCountsForTest(agg, legacy);
  eq(agg.merge_no_base, 8, "a pre-field chunk still contributes its count");
  eq((agg.merge_no_base_refs ?? []).length, 3, "…and contributes no refs, rather than undefined-poisoning the list");

  // The cap holds under a flood, and the aggregate never exceeds it.
  const flood = zeroCountsForTest();
  flood.merge_no_base = 500;
  flood.merge_no_base_refs = Array.from({ length: 500 }, (_, i) => `9:${i}`);
  const capped = zeroCountsForTest();
  addCountsForTest(capped, flood);
  const cap = (await import("./verseMergeEditorAlerts.ts")).NO_BASE_REF_DISPLAY;
  eq((capped.merge_no_base_refs ?? []).length, cap, "addCounts enforces the ref cap");
  eq(capped.merge_no_base, 500, "…while the authoritative count is uncapped");

  // A fresh zeroCounts must not alias another accumulator's array.
  const one = zeroCountsForTest();
  const two = zeroCountsForTest();
  one.merge_no_base_refs.push("1:1");
  eq((two.merge_no_base_refs ?? []).length, 0, "zeroCounts allocates a fresh refs array per call (no aliasing)");
}

console.log("\n[(e) a RECOVERED resource clears its stale reimport_id_blocked alert — Codex round-3 review on PR #506]");
{
  // The alert's own message promises the reclaim-race half "usually resolves
  // automatically" (see (c) above) — but until clearTombstoneBlockAlert
  // existed, nothing ever actually deleted it once the resource recovered:
  // raiseTombstoneBlockAlert only runs while STILL withheld, so a resolved
  // alert sat active in the banner forever, falsely claiming the resource was
  // still out of sync.
  const { sqlite, env } = freshEnv();
  const { raiseTombstoneBlockAlertForTest, clearTombstoneBlockAlertForTest } = await import("./bookReimport.ts");

  // Simulate last night: a reclaim lost its version-CAS race and raised the
  // banner, exactly like (c) above.
  seedTombstone(sqlite);
  const raced = withReclaimRace(env, sqlite, BOOK, ID);
  const staleCounts = await applyTsvRows(raced, BOOK, "tq", [masterRow()], null);
  await raiseTombstoneBlockAlertForTest(env, BOOK, "tq", staleCounts);
  const firstAlert = sqlite
    .prepare(`SELECT id, condition_key FROM system_alerts WHERE source = ? ORDER BY id DESC LIMIT 1`)
    .get(`reimport_id_blocked:${BOOK}:tq`);
  // Counts and samples are volatile detail, not a new blocked episode.
  await raiseTombstoneBlockAlertForTest(env, BOOK, "tq", { ...staleCounts, tombstone_blocked: 2 });
  const refreshedAlert = sqlite
    .prepare(`SELECT id, condition_key FROM system_alerts WHERE source = ? ORDER BY id DESC LIMIT 1`)
    .get(`reimport_id_blocked:${BOOK}:tq`);
  eq(refreshedAlert.id, firstAlert.id, "a changed blocked-row count refreshes the same alert episode");
  eq(refreshedAlert.condition_key, firstAlert.condition_key, "the tombstone condition key excludes volatile counts");
  sqlite.prepare(`UPDATE system_alerts SET dismissed_at = 123 WHERE id = ?`).run(firstAlert.id);
  await raiseTombstoneBlockAlertForTest(env, BOOK, "tq", { ...staleCounts, tombstone_blocked: 3 });
  const dismissed = sqlite
    .prepare(`SELECT dismissed_at, resolved_at FROM system_alerts WHERE id = ?`)
    .get(firstAlert.id);
  eq(dismissed.dismissed_at, 123, "a dismissed blocked episode stays dismissed when its count changes");
  eq(dismissed.resolved_at, null, "a still-measured blocked episode remains unresolved until clean");
  const before = sqlite
    .prepare(`SELECT COUNT(*) AS n FROM system_alerts WHERE source = ? AND resolved_at IS NULL`)
    .all(`reimport_id_blocked:${BOOK}:tq`)[0];
  eq(Number(before.n), 1, "sanity: the stale alert exists before recovery");

  // Also raise one for a DIFFERENT book/resource — clearing must be scoped,
  // never a blanket wipe of every open reimport_id_blocked alert.
  await raiseTombstoneBlockAlertForTest(env, "AMO", "tn", staleCounts);

  // Tonight: the race resolved (the tombstoned row is no longer contested),
  // so the resource syncs cleanly this run. Exercise exactly the two calls
  // runChunkedReimport's sync-success branch makes, in the same order:
  // recordResourceSync (the watermark stamp), then clearTombstoneBlockAlert.
  await recordResourceSync(env, BOOK, "tq", "def456abc789", "reimport");
  await clearTombstoneBlockAlertForTest(env, BOOK, "tq");

  const after = sqlite
    .prepare(`SELECT COUNT(*) AS n FROM system_alerts WHERE source = ? AND dismissed_at IS NULL AND resolved_at IS NULL`)
    .all(`reimport_id_blocked:${BOOK}:tq`)[0];
  eq(Number(after.n), 0, "the recovered resource's alert is cleared");
  const history = sqlite
    .prepare(`SELECT resolved_at FROM system_alerts WHERE id = ?`)
    .get(firstAlert.id);
  eq(history.resolved_at != null, true, "clean recovery resolves the dismissed row without deleting history");

  const otherStillOpen = sqlite
    .prepare(`SELECT COUNT(*) AS n FROM system_alerts WHERE source = ? AND dismissed_at IS NULL AND resolved_at IS NULL`)
    .all(`reimport_id_blocked:AMO:tn`)[0];
  eq(Number(otherStillOpen.n), 1, "a DIFFERENT (book, resource)'s alert is untouched — clearing is scoped, not a blanket wipe");

}

console.log("\n[merge_no_base_editor_refs folds through the REAL addCounts (issue #544)]");
// Same shape as merge_no_base_refs above (a diagnostic list merged across
// Workflow chunks under its own cap), but this one FEEDS the editor fan-out -
// a truncation here silently drops a translator's verse from their own alert,
// not just from an admin-facing sample - so it gets the identical coverage.
{
  const { zeroCountsForTest, addCountsForTest, NO_BASE_EDITOR_REF_CAP } = await import("./bookReimport.ts").then(
    (m) => ({
      zeroCountsForTest: m.zeroCountsForTest,
      addCountsForTest: m.addCountsForTest,
      NO_BASE_EDITOR_REF_CAP: m.NO_BASE_EDITOR_REF_CAP,
    }),
  );

  // Two chunks' worth of refs merge and accumulate, each carrying a version.
  const agg = zeroCountsForTest();
  const chunkA = zeroCountsForTest();
  chunkA.merge_no_base_editor_refs = [
    { chapter: 40, verse: 5, version: 3 },
    { chapter: 40, verse: 6, version: 1 },
  ];
  const chunkB = zeroCountsForTest();
  chunkB.merge_no_base_editor_refs = [{ chapter: 42, verse: 2, version: 9 }];
  addCountsForTest(agg, chunkA);
  addCountsForTest(agg, chunkB);
  eq(
    (agg.merge_no_base_editor_refs ?? []).map((r) => `${r.chapter}:${r.verse}@${r.version}`).join(","),
    "40:5@3,40:6@1,42:2@9",
    "editor refs concatenate in chunk order, each carrying its own version",
  );

  // A chunk memoized before the field existed carries no editor refs. Folding
  // it must not throw and must not poison the running list.
  const legacy = zeroCountsForTest();
  legacy.merge_no_base = 5;
  delete legacy.merge_no_base_editor_refs;
  addCountsForTest(agg, legacy);
  eq((agg.merge_no_base_editor_refs ?? []).length, 3, "a pre-field chunk contributes no editor refs, silently");

  // The cap holds under a flood — unlike the display sample this list is
  // meant to carry EVERY affected verse, so the cap only guards the
  // pathological case, but it must still hold.
  const flood = zeroCountsForTest();
  flood.merge_no_base_editor_refs = Array.from({ length: NO_BASE_EDITOR_REF_CAP + 50 }, (_, i) => ({
    chapter: 9,
    verse: i,
    version: 1,
  }));
  const capped = zeroCountsForTest();
  addCountsForTest(capped, flood);
  eq((capped.merge_no_base_editor_refs ?? []).length, NO_BASE_EDITOR_REF_CAP, "addCounts enforces the editor-ref cap");

  // A fresh zeroCounts must not alias another accumulator's array.
  const one = zeroCountsForTest();
  const two = zeroCountsForTest();
  one.merge_no_base_editor_refs.push({ chapter: 1, verse: 1, version: 1 });
  eq(
    (two.merge_no_base_editor_refs ?? []).length,
    0,
    "zeroCounts allocates a fresh editor-refs array per call (no aliasing)",
  );
}

// keep_no_base TSV row gets review_kind='merge_no_base', guarded so a
// re-run of an unchanged sync never re-bumps the row's version (#539).
// Unlike the verse side, a keep_no_base tn/tq/twl row had NO surface at all —
// merge_no_base is a shared counter with no banner for TSV, and this table has
// no verse_merge_conflicts-style audit row. The fix flags the row itself, the
// same cleanup-chip mechanism (lint.ts) every other TSV merge outcome already
// uses — but a flag write bumps `version`, so it must be guarded on the
// existing review_kind exactly like the ref_moved write above it, or a nightly
// re-run of an unchanged book would bump every affected row's version forever
// (issue #539's version-inflation constraint).
console.log("\n[keep_no_base tn/tq/twl row: review_kind flag set once, guarded against re-bump]");
{
  const { sqlite, env } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 100, 'translator-tq')`).run();
  const NB_ID = "msnb";
  sqlite
    .prepare(
      `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, version, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)`,
    )
    .run(NB_ID, BOOK, 9, 9, "9:9", "app question", "app response");
  // Deliberately NO edit_log row for this id at all — foldTsvBase then returns
  // null (no content-bearing history to fold), so computeTsvMerge sees
  // base === null and, since `question` differs, returns keep_no_base.
  const cutoff = { confirmedAt: Math.floor(Date.now() / 1000), editId: null };
  const incoming = () => [
    {
      id: NB_ID,
      idCoerced: false,
      refRaw: "9:9",
      chapter: 9,
      verse: 9,
      occurrence: null,
      tags: null,
      quote: null,
      question: "master question", // differs from D1's "app question" -> anyDiff
      response: "app response", // unchanged -> converged on this field
    },
  ];

  const counts1 = await applyTsvRows(env, BOOK, "tq", incoming(), null, cutoff);
  eq(counts1.merge_no_base, 1, "first run: counted as keep_no_base (no ancestor recoverable)");

  const after1 = sqlite.prepare("SELECT version, review_kind, review_reason, question FROM tq_rows WHERE id = ?").all(NB_ID)[0];
  eq(after1.review_kind, "merge_no_base", "the row is flagged for the cleanup chip (lint.ts)");
  eq(typeof after1.review_reason === "string" && after1.review_reason.length > 0, true, "a human-readable reason is stored");
  eq(
    // The denial itself is the one allowed use of the word, in either of the
    // two phrasings this message has had (#653 rewrote the sentence).
    /overwritten|overwrote|overwrites/i.test(
      after1.review_reason.replace("Nothing has been overwritten", "").replace("Nothing was overwritten", ""),
    ),
    false,
    "the stored reason never claims an overwrite HAPPENED, aside from explicitly denying one",
  );
  eq(after1.version, 2, "flagging the row for the first time bumps its version once");
  eq(after1.question, "app question", "content is untouched — keep_no_base keeps D1, adopts nothing");

  // Re-run with the SAME incoming master row and the SAME cutoff — nothing
  // about this row's situation has changed, so the guard (cur.review_kind !==
  // 'merge_no_base') must skip re-setting the field this time.
  const counts2 = await applyTsvRows(env, BOOK, "tq", incoming(), null, cutoff);
  eq(counts2.merge_no_base, 1, "second run: still classified keep_no_base (still reported, not hidden)");
  eq(counts2.skipped_edited, 1, "…but nothing was WRITTEN this time — the flag was already set");

  const after2 = sqlite.prepare("SELECT version, review_kind FROM tq_rows WHERE id = ?").all(NB_ID)[0];
  eq(after2.version, 2, "NO further version bump on an unchanged re-run — the version-inflation guard (#539) holds");
  eq(after2.review_kind, "merge_no_base", "the flag is still set");
}

// ── Issue #539: the dsj8 apostrophe row cycled through a simulated nightly ──
//
// THE MECHANISM. The export renders a tn Note through normalizeNoteText, whose
// educateQuotes curls every straight apostrophe — so master permanently holds
// "prophet’s" for a D1 note that says "prophet's". The three-way merge's
// ancestor is folded from raw edit_log payloads, which keep it straight. Read
// naively, that says "Door43 changed this note" on every run forever: master
// wins, the note is rewritten, the version climbs, and the translator's next
// fix restarts the cycle (AMO tn 3:10, id dsj8, v5→v8 in three days).
//
// WHICH LAYER HOLDS IT, stated plainly because it decides what this test is
// worth. The write-suppression guard added for #539 is NOT what makes this
// pass: computeTsvMerge's compare lens (tsvMerge.ts, EXPORT_NORMALIZED_FIELDS,
// PR #541) already runs normalizeNoteText over BOTH sides for note/question/
// response, so the two sides converge at the ATTRIBUTION step and no field is
// ever adopted. The #539 write guard is a backstop one layer later. This test
// is therefore a characterization of the whole path — it fails if either layer
// regresses — and its value is that it drives the REAL applyTsvRows end to
// end, which no unit test of either layer does.
//
// It is deliberately not vacuous: skipped_noop is asserted to be 0, proving
// the row really did reach the merge with differing RAW bytes rather than
// being waved through by the cheap signature comparison upstream.
console.log("\n[a dsj8-style apostrophe row survives a simulated nightly with no version change (issue #539)]");
{
  const TN_ID = "dsj8";
  const STRAIGHT = "The prophet's message to the exiles.";
  const CURLED = "The prophet’s message to the exiles.";

  const seed = (sqlite) => {
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7007, 'translator')`).run();
    sqlite
      .prepare(
        `INSERT INTO tn_rows (id, book, chapter, verse, ref_raw, note, sort_order, updated_by, version)
         VALUES (?, ?, 3, 10, '3:10', ?, 10, 7, 5)`,
      )
      .run(TN_ID, BOOK, STRAIGHT);
    // The ancestor the fold reconstructs: the human's own edit, straight
    // apostrophe, logged before the watermark boundary.
    const e = sqlite
      .prepare(
        `INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at)
         VALUES ('tn', ?, ?, 'update', ?, 100)`,
      )
      .run(TN_ID, BOOK, JSON.stringify({ note: STRAIGHT }));
    return Number(e.lastInsertRowid);
  };
  // Master as the export left it: identical except for the curled apostrophe.
  const masterTn = (note) => ({
    id: TN_ID,
    idCoerced: false,
    refRaw: "3:10",
    chapter: 3,
    verse: 10,
    occurrence: null,
    tags: null,
    support_reference: null,
    quote: null,
    note,
  });

  {
    const { sqlite, env } = freshEnv();
    const boundary = seed(sqlite);
    const opts = { confirmedAt: 200, editId: boundary };

    const first = await applyTsvRows(env, BOOK, "tn", [masterTn(CURLED)], null, opts);
    eq(first.skipped_noop, 0, "the row DID reach the merge — its raw bytes differ from master's");
    eq(first.merge_adopted, 0, "…and master's curled apostrophe is not adopted over D1's straight one");
    eq(first.merged_fields, 0, "…nor pulled in by the ancestor-free field merge");
    eq(first.apply_incomplete, false, "…and the resource watermark is not withheld");
    eq(
      sqlite.prepare(`SELECT version, note FROM tn_rows WHERE id = ?`).all(TN_ID)[0],
      { version: 5, note: STRAIGHT },
      "night 1: no version change and the note is untouched",
    );

    // A second identical night, because the reported failure was that this
    // repeated every night rather than settling after one.
    const second = await applyTsvRows(env, BOOK, "tn", [masterTn(CURLED)], null, opts);
    eq(second.merge_adopted, 0, "night 2: still not adopted");
    eq(
      sqlite.prepare(`SELECT version FROM tn_rows WHERE id = ?`).all(TN_ID)[0].version,
      5,
      "night 2: still no version change — the cycle does not restart",
    );
    eq(
      sqlite.prepare(`SELECT COUNT(*) AS n FROM edit_log WHERE kind = 'tn' AND row_key = ?`).all(TN_ID)[0].n,
      1,
      "and no audit rows beyond the seeded ancestor — nothing was written on either night",
    );
  }

  // The control. A guard that suppressed the apostrophe case by suppressing
  // ALL adoption would pass everything above, so prove a genuine Door43 edit
  // to the same row still lands and still bumps.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seed(sqlite);
    const counts = await applyTsvRows(
      env,
      BOOK,
      "tn",
      [masterTn("A maintainer rewrote this note entirely.")],
      null,
      { confirmedAt: 200, editId: boundary },
    );
    eq(counts.merge_adopted, 1, "a real out-of-band Door43 edit IS adopted");
    eq(
      sqlite.prepare(`SELECT version, note FROM tn_rows WHERE id = ?`).all(TN_ID)[0],
      { version: 6, note: "A maintainer rewrote this note entirely." },
      "…and it bumps the version and lands the text",
    );
  }
}

// Issue #539 item 4: a merge write that moves CONTENT must clear the row's
// restored_from_version, or the "current: v{N} (restored)" chip keeps naming a
// version whose text is no longer what the row holds. Asserted through the real
// write, because the column is only reachable via buildTsvEditedWriteStmt's SET.
console.log("\n[a content-moving merge write clears the stale restore marker (issue #539 item 4)]");
{
  const TN_ID = "rst1";
  const { sqlite, env } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7007, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO tn_rows (id, book, chapter, verse, ref_raw, note, sort_order, updated_by, version, restored_from_version)
       VALUES (?, ?, 4, 2, '4:2', 'our note', 10, 7, 5, 3)`,
    )
    .run(TN_ID, BOOK);
  const e = sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at)
       VALUES ('tn', ?, ?, 'update', ?, 100)`,
    )
    .run(TN_ID, BOOK, JSON.stringify({ note: "our note" }));

  const counts = await applyTsvRows(
    env,
    BOOK,
    "tn",
    [
      {
        id: TN_ID, idCoerced: false, refRaw: "4:2", chapter: 4, verse: 2,
        occurrence: null, tags: null, support_reference: null, quote: null,
        note: "Door43's corrected note",
      },
    ],
    null,
    { confirmedAt: 200, editId: Number(e.lastInsertRowid) },
  );

  eq(counts.merge_adopted, 1, "master's correction is adopted");
  const after = sqlite.prepare(`SELECT note, version, restored_from_version FROM tn_rows WHERE id = ?`).all(TN_ID)[0];
  eq(after.note, "Door43's corrected note", "the note moved");
  eq(after.version, 6, "…the version bumped");
  eq(after.restored_from_version, null, "…and the stale restore marker was cleared with it");
}

// ── Issue #653: create-as-ancestor, the lineage gate, and the auto-clear ────
//
// The prod shape all three pieces were built for, measured 2026-08-30: 79
// tn/tq/twl rows carried review_kind='merge_no_base' (JER tn 66, AMO tn 8,
// ECC tq 3, AMO tq 2) and every one was a false alarm. bp-assistant pushed AI
// notes to master in the evening, the reimport CREATED them in D1 (a full-
// payload edit_log 'create' whose id sits ABOVE master_confirmed_edit_id,
// because the evening pushes froze own-publish recognition), and a translator
// then edited them in the app. The ancestor was one id above the boundary the
// whole time, and reconstructTsvBases cut hard at `id <= boundaryId`.
//
// Driven through the REAL applyTsvRows and the REAL SQL, because every one of
// these is a storage outcome (a flag written or not written, a snapshot, a
// version bump) that a pure test cannot observe.
console.log("\n[#653: a row created ABOVE the boundary folds its create as the ancestor]");
{
  // Master's row is EXACTLY what the create imported — nobody touched it since.
  // Ours differs (the app edit). Attributed against the create: theirs === base,
  // so master never moved this field and our edit stands. Clean, no flag.
  const { sqlite, env } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 100, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, version, updated_by)
       VALUES ('ca01', ?, 9, 9, '9:9', 'app question', 'imported response', 2, 1)`,
    )
    .run(BOOK);
  // The create sits ABOVE the boundary (id > editId) — this is the whole bug.
  const boundary = 1000000;
  sqlite
    .prepare(
      `INSERT INTO edit_log (id, kind, row_key, book, action, payload_json, created_at)
       VALUES (?, 'tq', 'ca01', ?, 'create', ?, 500)`,
    )
    .run(
      boundary + 5,
      BOOK,
      JSON.stringify({ ref_raw: "9:9", chapter: 9, verse: 9, question: "imported question", response: "imported response" }),
    );
  const master = () => [{
    id: "ca01", idCoerced: false, refRaw: "9:9", chapter: 9, verse: 9,
    occurrence: null, tags: null, quote: null,
    question: "imported question", response: "imported response",
  }];

  const counts = await applyTsvRows(env, BOOK, "tq", master(), null, { confirmedAt: 200, editId: boundary });
  eq(counts.merge_no_base, 0, "the create IS an ancestor — no keep_no_base at all");
  const row = sqlite.prepare(`SELECT review_kind, version, question FROM tq_rows WHERE id='ca01'`).all()[0];
  eq(row.review_kind, null, "…so no flag is raised");
  eq(row.question, "app question", "…the app edit stands (master never moved this field)");
  eq(row.version, 2, "…and nothing is written, so the version does not move");
}

console.log("\n[#653: the fallback takes the CURRENT life's create, and is not shadowed by another book's]");
{
  // A reclaimed slot: the id was tombstoned and reissued, so edit_log holds two
  // creates for it, both above the boundary (the only case the fallback runs
  // in). Master holds the CURRENT life's content. Fold the dead life's create
  // instead and both sides look moved -> a conflict flag over nothing, and a
  // real risk of adopting master over the translator on a coincidental match.
  {
    const { sqlite, env } = freshEnv();
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 100, 'translator')`).run();
    sqlite
      .prepare(
        `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, version, updated_by)
         VALUES ('rs12', ?, 9, 9, '9:9', 'app question', 'life2 response', 2, 1)`,
      )
      .run(BOOK);
    const boundary = 1000000;
    const ins = sqlite.prepare(
      `INSERT INTO edit_log (id, kind, row_key, book, action, payload_json, created_at) VALUES (?, 'tq', 'rs12', ?, 'create', ?, ?)`,
    );
    ins.run(boundary + 5, BOOK, JSON.stringify({ question: "life1 question", response: "life1 response" }), 500);
    ins.run(boundary + 9, BOOK, JSON.stringify({ question: "life2 question", response: "life2 response" }), 600);

    const counts = await applyTsvRows(
      env, BOOK, "tq",
      [{
        id: "rs12", idCoerced: false, refRaw: "9:9", chapter: 9, verse: 9,
        occurrence: null, tags: null, quote: null, question: "life2 question", response: "life2 response",
      }],
      null, { confirmedAt: 200, editId: boundary },
    );
    eq(counts.merge_conflicts, 0, "the current life's create is the ancestor — no phantom conflict");
    const row = sqlite.prepare(`SELECT review_kind, question FROM tq_rows WHERE id='rs12'`).all()[0];
    eq(row.review_kind, null, "…no flag");
    eq(row.question, "app question", "…and the translator's edit stands");
  }

  // A NULL-book create for the same short id belongs to ANOTHER book (prod
  // holds ~7,689 such rows). Here it is NEWER than this book's own create, so a
  // query that admits it would pick it — and the folds discard book-NULL
  // entries, leaving the row with no ancestor and the very flag the fallback
  // exists to remove.
  {
    const { sqlite, env } = freshEnv();
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 100, 'translator')`).run();
    sqlite
      .prepare(
        `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, version, updated_by)
         VALUES ('sh34', ?, 9, 9, '9:9', 'app question', 'imported response', 2, 1)`,
      )
      .run(BOOK);
    const boundary = 1000000;
    const ins = sqlite.prepare(
      `INSERT INTO edit_log (id, kind, row_key, book, action, payload_json, created_at) VALUES (?, 'tq', 'sh34', ?, 'create', ?, ?)`,
    );
    ins.run(boundary + 5, BOOK, JSON.stringify({ question: "imported question", response: "imported response" }), 500);
    ins.run(boundary + 9, null, JSON.stringify({ question: "another book's question", response: "x" }), 600);

    const counts = await applyTsvRows(
      env, BOOK, "tq",
      [{
        id: "sh34", idCoerced: false, refRaw: "9:9", chapter: 9, verse: 9,
        occurrence: null, tags: null, quote: null, question: "imported question", response: "imported response",
      }],
      null, { confirmedAt: 200, editId: boundary },
    );
    eq(counts.merge_no_base, 0, "this book's own create is found, not shadowed by the foreign one");
    const row = sqlite.prepare(`SELECT review_kind FROM tq_rows WHERE id='sh34'`).all()[0];
    eq(row.review_kind, null, "…so no flag is raised");
  }
}

console.log("\n[#653: master AI-edited AFTER the import — a real conflict, resolved D1-wins with a snapshot]");
{
  // Same setup, but master's question moved too (the evening AI push). Both
  // sides changed it: a genuine conflict, which the lineage resolves D1-wins
  // (#540 item 2) because no human commit is behind master's side.
  const { sqlite, env } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 100, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, version, updated_by)
       VALUES ('ca02', ?, 9, 9, '9:9', 'app question', 'imported response', 2, 1)`,
    )
    .run(BOOK);
  const boundary = 1000000;
  sqlite
    .prepare(
      `INSERT INTO edit_log (id, kind, row_key, book, action, payload_json, created_at)
       VALUES (?, 'tq', 'ca02', ?, 'create', ?, 500)`,
    )
    .run(boundary + 5, BOOK, JSON.stringify({ question: "imported question", response: "imported response" }));

  const counts = await applyTsvRows(
    env, BOOK, "tq",
    [{
      id: "ca02", idCoerced: false, refRaw: "9:9", chapter: 9, verse: 9,
      occurrence: null, tags: null, quote: null,
      question: "ai-rewritten question", response: "imported response",
    }],
    null,
    { confirmedAt: 200, editId: boundary, lineage: AI_ONLY_LINEAGE },
  );
  eq(counts.merge_kept_ai, 1, "both sides moved the question -> keep_ai_master, D1 wins");
  eq(counts.merge_no_base, 0, "…and it is NOT reported as unattributable");
  const row = sqlite.prepare(`SELECT review_kind, question, review_master_json FROM tq_rows WHERE id='ca02'`).all()[0];
  eq(
    row.review_kind,
    null,
    "the row is NOT flagged: keep_ai_master rests on a complete no-human lineage, so there is nothing to verify",
  );
  eq(row.question, "app question", "…the translator's question is kept");
  eq(row.review_master_json, null, "…and no snapshot is written — a kept-alone row makes no write at all");
}

console.log("\n[#653: a create-as-ancestor base may EXONERATE but never CONVICT]");
{
  // THE SHAPE THAT MADE THIS A BLOCKER. The watermark is frozen while our own
  // exports keep landing, so: base = the import (recovered by the fallback),
  // ours = the translator's NEWEST edit, theirs = OUR OWN export of her OLDER
  // edit. All three differ, which reads as a both-changed conflict — and with
  // master allowed to win one (no lineage / an incomplete walk), master-wins
  // would revert her newest edit to our stale render of her older one. On main
  // this population is unconditionally keep_no_base, so the floor keeps it no
  // worse than main.
  const seedProvisional = (sqlite, id) => {
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 100, 'translator')`).run();
    sqlite
      .prepare(
        `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, version, updated_by)
         VALUES (?, ?, 9, 9, '9:9', 'her newest edit', 'imported response', 3, 1)`,
      )
      .run(id, BOOK);
    const boundary = 1000000;
    sqlite
      .prepare(
        `INSERT INTO edit_log (id, kind, row_key, book, action, payload_json, created_at)
         VALUES (?, 'tq', ?, ?, 'create', ?, 500)`,
      )
      .run(boundary + 5, id, BOOK, JSON.stringify({ question: "imported question", response: "imported response" }));
    return boundary;
  };
  const masterStale = (id) => [{
    id, idCoerced: false, refRaw: "9:9", chapter: 9, verse: 9,
    occurrence: null, tags: null, quote: null,
    question: "our stale export of her older edit", response: "imported response",
  }];

  // 1. No lineage — master is allowed to win a conflict. It must NOT.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seedProvisional(sqlite, "pv01");
    const counts = await applyTsvRows(env, BOOK, "tq", masterStale("pv01"), null, {
      confirmedAt: 200, editId: boundary,
    });
    const row = sqlite.prepare(`SELECT question, version, review_kind FROM tq_rows WHERE id='pv01'`).all()[0];
    eq(row.question, "her newest edit", "the translator's newest edit is NOT reverted to our stale render");
    eq(counts.merge_conflicts, 0, "…the row is not adopted at all");
    eq(counts.merge_no_base, 1, "…it degrades to keep_no_base, exactly what main does for this population");
    eq(row.review_kind, "merge_no_base", "…and it says so on the row");
  }

  // 2. Same row, but the lineage EXPLICITLY rules out a human behind master.
  //    keep_ai_master is a D1-wins outcome, so it survives the floor — the
  //    translator keeps her text, and with no chip: the outcome was measured.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seedProvisional(sqlite, "pv02");
    const counts = await applyTsvRows(env, BOOK, "tq", masterStale("pv02"), null, {
      confirmedAt: 200, editId: boundary, lineage: AI_ONLY_LINEAGE,
    });
    eq(counts.merge_kept_ai, 1, "a D1-wins conflict still fires under a clean lineage");
    const row = sqlite.prepare(`SELECT question, review_kind FROM tq_rows WHERE id='pv02'`).all()[0];
    eq(row.question, "her newest edit", "…her text is kept");
    eq(row.review_kind, null, "…with no review chip — a measured keep asks nothing of her");
  }

  // 3. Master moved a field the translator never touched. Adopting would be
  //    master-wins on a provisional base, and our own render is NOT round-trip
  //    stable (STATE.md), so this is withheld rather than adopted on what may
  //    be a phantom difference.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seedProvisional(sqlite, "pv03");
    const counts = await applyTsvRows(
      env, BOOK, "tq",
      [{
        id: "pv03", idCoerced: false, refRaw: "9:9", chapter: 9, verse: 9,
        occurrence: null, tags: null, quote: null,
        question: "imported question", response: "master moved this alone",
      }],
      null, { confirmedAt: 200, editId: boundary },
    );
    eq(counts.merge_adopted, 0, "no adopt on a provisional base");
    eq(counts.merge_no_base, 1, "…it reports as unattributable instead");
    const row = sqlite.prepare(`SELECT response FROM tq_rows WHERE id='pv03'`).all()[0];
    eq(row.response, "imported response", "…and D1 keeps its value");
  }

  // 4. THE HEADLINE WIN is untouched: master still holds exactly what the row
  //    was created with, so the difference is ours and our edit stands clean.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seedProvisional(sqlite, "pv04");
    const counts = await applyTsvRows(
      env, BOOK, "tq",
      [{
        id: "pv04", idCoerced: false, refRaw: "9:9", chapter: 9, verse: 9,
        occurrence: null, tags: null, quote: null,
        question: "imported question", response: "imported response",
      }],
      null, { confirmedAt: 200, editId: boundary },
    );
    eq(counts.merge_no_base, 0, "exoneration still works — this is the whole point of the fallback");
    const row = sqlite.prepare(`SELECT review_kind, version FROM tq_rows WHERE id='pv04'`).all()[0];
    eq(row.review_kind, null, "…no flag");
    eq(row.version, 3, "…and no write");
  }

  // 5. The REFERENCE decision never sees a provisional ancestor. Set up as the
  //    exact shape that WOULD read `ours_moved` from one: the create carries
  //    the reference, D1 has since moved the row, and master still sits where
  //    the create put it. `ours_moved` is the single outcome in this file that
  //    publishes D1's location over master's — its own comment calls it the
  //    only place a mis-attribution costs data — so an ancestor recovered from
  //    the boundary that just failed must not unlock it. With no reference
  //    ancestor the move stays unattributable and HOLDS.
  {
    const { sqlite, env } = freshEnv();
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 100, 'translator')`).run();
    sqlite
      .prepare(
        `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, version, updated_by)
         VALUES ('pv05', ?, 9, 6, '9:6', 'imported question', 'her edit', 3, 1)`,
      )
      .run(BOOK);
    const boundary = 1000000;
    sqlite
      .prepare(
        `INSERT INTO edit_log (id, kind, row_key, book, action, payload_json, created_at)
         VALUES (?, 'tq', 'pv05', ?, 'create', ?, 500)`,
      )
      .run(
        boundary + 5,
        BOOK,
        JSON.stringify({ chapter: 9, verse: 9, ref_raw: "9:9", question: "imported question", response: "imported response" }),
      );
    const counts = await applyTsvRows(
      env, BOOK, "tq",
      [{
        id: "pv05", idCoerced: false, refRaw: "9:9", chapter: 9, verse: 9,
        occurrence: null, tags: null, quote: null,
        question: "imported question", response: "imported response",
      }],
      null, { confirmedAt: 200, editId: boundary },
    );
    eq(counts.ref_moved_ours, 0, "a provisional base never attributes the move to us…");
    eq(counts.ref_moved_unattributable, 1, "…it stays unattributable");
    eq(counts.apply_incomplete, true, "…and holds the resource watermark, the fail-safe direction");
    const row = sqlite.prepare(`SELECT review_kind FROM tq_rows WHERE id='pv05'`).all()[0];
    eq(row.review_kind, "ref_moved", "…and flags the row rather than silently publishing the move");
  }
}

console.log("\n[#653: boundary equality on the warm-up (timestamp) path]");
{
  // With migration 0050 still warming up, `editId` is null and the bounded cut
  // is `created_at < confirmedAt` — so a create AT the confirmedAt second is
  // OUTSIDE the bounded set. The lifecycle test has to make the identical cut,
  // or the row falls between the two and has no ancestor at all. One second,
  // and it decides whether the row is adjudicable.
  const { sqlite, env } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 100, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, version, updated_by)
       VALUES ('eq01', ?, 9, 9, '9:9', 'her edit', 'imported response', 2, 1)`,
    )
    .run(BOOK);
  sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at)
       VALUES ('tq', 'eq01', ?, 'create', ?, 200)`,
    )
    .run(BOOK, JSON.stringify({ question: "imported question", response: "imported response" }));

  const counts = await applyTsvRows(
    env, BOOK, "tq",
    [{
      id: "eq01", idCoerced: false, refRaw: "9:9", chapter: 9, verse: 9,
      occurrence: null, tags: null, quote: null,
      question: "imported question", response: "imported response",
    }],
    null, { confirmedAt: 200, editId: null },
  );
  eq(counts.merge_no_base, 0, "a create at the cutoff second is recovered, not lost between the two cuts");
  const row = sqlite.prepare(`SELECT review_kind, question FROM tq_rows WHERE id='eq01'`).all()[0];
  eq(row.review_kind, null, "…so the row is adjudicable and needs no flag");
  eq(row.question, "her edit", "…and her edit stands");
}

console.log("\n[#653: a RECLAIMED id's old lifecycle never becomes a trusted ancestor]");
{
  // The Codex finding, and a hole `main` already had. (book, id) is reusable —
  // the tombstone machinery reclaims one and logs a SECOND 'create' — so an OLD
  // life's create/update can sit BELOW the boundary while the current life's
  // reclaim-create sits ABOVE it. Keyed on "the bounded set is empty" the row
  // stays on the bounded fold, which folds the DEAD row's payload into a
  // fully-trusted ancestor: obsolete base, translator's value and master all
  // differ, that reads as a both-changed conflict, and master-wins then writes
  // over the translator. The discriminator is lifecycle, not emptiness.
  const boundary = 1000000;
  const seedReclaimed = (sqlite, id, ourQuestion) => {
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 100, 'translator')`).run();
    sqlite
      .prepare(
        `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, version, updated_by)
         VALUES (?, ?, 9, 9, '9:9', ?, 'life2 response', 3, 1)`,
      )
      .run(id, BOOK, ourQuestion);
    const ins = sqlite.prepare(
      `INSERT INTO edit_log (id, kind, row_key, book, action, payload_json, created_at) VALUES (?, 'tq', ?, ?, ?, ?, ?)`,
    );
    // The DEAD life, entirely below the boundary.
    ins.run(boundary - 900, id, BOOK, "create", JSON.stringify({ question: "life1 question", response: "life1 response" }), 100);
    ins.run(boundary - 800, id, BOOK, "update", JSON.stringify({ question: "life1 edited" }), 200);
    // The reclaim: the current life's entry into D1, ABOVE the boundary.
    ins.run(boundary + 40, id, BOOK, "create", JSON.stringify({ question: "life2 question", response: "life2 response" }), 900);
  };

  // 1. All three differ, and master is allowed to win a conflict (no lineage).
  //    The dead life must not authorize an overwrite.
  {
    const { sqlite, env } = freshEnv();
    seedReclaimed(sqlite, "rc01", "her edit on the new life");
    const counts = await applyTsvRows(
      env, BOOK, "tq",
      [{
        id: "rc01", idCoerced: false, refRaw: "9:9", chapter: 9, verse: 9,
        occurrence: null, tags: null, quote: null,
        question: "master's own different text", response: "life2 response",
      }],
      null, { confirmedAt: 200, editId: boundary },
    );
    const row = sqlite.prepare(`SELECT question, response, review_kind FROM tq_rows WHERE id='rc01'`).all()[0];
    eq(row.question, "her edit on the new life", "the dead life's payload does NOT authorize master-wins");
    eq(counts.merge_conflicts, 0, "…nothing is adopted");
    eq(counts.merge_no_base, 1, "…the row degrades to keep_no_base, the exonerate-only floor");
    eq(row.response, "life2 response", "…no content field is rewritten");
    // The only write is the flag itself (no lineage was walked, so the mint
    // stands), which is what the version bump here is.
    eq(row.review_kind, "merge_no_base", "…and the row is flagged rather than silently kept");
  }

  // 2. Master still holds exactly what the CURRENT life was created with, so
  //    the difference is ours and the edit stands clean — the fallback's
  //    headline win, reached through the same lifecycle discriminator.
  {
    const { sqlite, env } = freshEnv();
    seedReclaimed(sqlite, "rc02", "her edit on the new life");
    const counts = await applyTsvRows(
      env, BOOK, "tq",
      [{
        id: "rc02", idCoerced: false, refRaw: "9:9", chapter: 9, verse: 9,
        occurrence: null, tags: null, quote: null,
        question: "life2 question", response: "life2 response",
      }],
      null, { confirmedAt: 200, editId: boundary },
    );
    eq(counts.merge_no_base, 0, "attributed against the CURRENT life's create — a clean keep");
    const row = sqlite.prepare(`SELECT review_kind, question FROM tq_rows WHERE id='rc02'`).all()[0];
    eq(row.review_kind, null, "…no flag");
    eq(row.question, "her edit on the new life", "…and her edit stands");
  }
}

// ── Issue #1461: the retention sweep must not leave a WRONG tq ancestor ──────
//
// The hourly sweep (editLogSweep.ts) deletes tq/twl entries older than 180
// days but keeps each live row's newest `create` (branch 6). A row whose later
// updates were swept then folds the create alone: an ancestor that is present
// but stale. These cases build the history, run the REAL sweep SQL over it,
// then drive the REAL applyTsvRows, so they cover what the sweep leaves behind
// and what the merge makes of it.
console.log("\n[#1461: a tq row whose updates the sweep removed has no ancestor, not a stale one]");
{
  const nowSec = Math.floor(Date.now() / 1000);
  const OLD = nowSec - 200 * 86400; // past the retention window
  const RECENT = nowSec - 5 * 86400;
  const runSweep = (sqlite) =>
    sqlite
      .prepare(EDIT_LOG_SWEEP_SQL)
      .run(nowSec - EDIT_LOG_RETENTION_SECONDS, JSON.stringify([...PUBLISHED_BOOKS]));
  const seed = (sqlite, id, { version, response }) => {
    sqlite.prepare(`INSERT OR IGNORE INTO users (id, dcs_user_id, dcs_username) VALUES (1, 100, 'translator')`).run();
    sqlite
      .prepare(
        `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, quote, question, response, version, updated_by)
         VALUES (?, ?, 9, 9, '9:9', NULL, '', ?, ?, 1)`,
      )
      .run(id, BOOK, response, version);
  };
  const log = (sqlite, { id, rowKey, action, prev, next, payload, at, source = null }) =>
    sqlite
      .prepare(
        `INSERT INTO edit_log (id, kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at, source)
         VALUES (?, 'tq', ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, rowKey, BOOK, prev, next, action, payload == null ? null : JSON.stringify(payload), at, source);
  // The create the app sends for a new question (Shell.tsx; explicit null quote since #1462).
  const CREATE = { book: BOOK, chapter: 9, verse: 9, ref_raw: "9:9", quote: null, question: "", response: "" };
  const masterRow = (id, response) => [{
    id, idCoerced: false, refRaw: "9:9", chapter: 9, verse: 9,
    occurrence: null, tags: null, quote: null, question: "", response,
  }];
  const BOUNDARY = 30; // the export read: everything at or below id 30 was on master
  const surviving = (sqlite, rowKey) =>
    sqlite.prepare(`SELECT id FROM edit_log WHERE row_key = ? ORDER BY id`).all(rowKey).map((r) => r.id);

  // 1. THE ISSUE'S SCENARIO. Created in the app, response set to "r" and
  //    exported, that update ages out, then a translator edits to "r2". Master
  //    still holds the exported "r". Folding the create alone reads master's "r"
  //    as moved from "" and adopts it over "r2".
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite, "sw01", { version: 3, response: "r2" });
    log(sqlite, { id: 10, rowKey: "sw01", action: "create", prev: null, next: 1, payload: CREATE, at: OLD });
    log(sqlite, { id: 20, rowKey: "sw01", action: "update", prev: 1, next: 2, payload: { response: "r" }, at: OLD + 86400 });
    log(sqlite, { id: 40, rowKey: "sw01", action: "update", prev: 2, next: 3, payload: { response: "r2" }, at: RECENT });
    runSweep(sqlite);
    eq(surviving(sqlite, "sw01"), [10, 40], "the sweep removed the exported update and kept the create");

    const counts = await applyTsvRows(env, BOOK, "tq", masterRow("sw01", "r"), null, {
      confirmedAt: RECENT - 86400, editId: BOUNDARY,
    });
    const row = sqlite.prepare(`SELECT response, review_kind FROM tq_rows WHERE id = 'sw01'`).all()[0];
    eq(row.response, "r2", "the translator's newer edit is NOT overwritten by master's older value");
    eq(counts.merge_conflicts, 0, "…no adopt_conflict on a stale ancestor");
    eq(counts.merge_no_base, 1, "…the row reads as having no ancestor (keep_no_base)");
    eq(row.review_kind, "merge_no_base", "…and is flagged for a person to check");
  }

  // 2. TAIL GAP: nothing survives after the swept update. D1 still holds the
  //    exported "r"; a Door43 maintainer has since reverted the row to "".
  //    Against the stale create, master looks unmoved and D1 would be kept
  //    silently, so the next export would undo the maintainer's revert.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite, "sw02", { version: 2, response: "r" });
    log(sqlite, { id: 10, rowKey: "sw02", action: "create", prev: null, next: 1, payload: CREATE, at: OLD });
    log(sqlite, { id: 20, rowKey: "sw02", action: "update", prev: 1, next: 2, payload: { response: "r" }, at: OLD + 86400 });
    runSweep(sqlite);
    eq(surviving(sqlite, "sw02"), [10], "only the create survives");

    const counts = await applyTsvRows(env, BOOK, "tq", masterRow("sw02", ""), null, {
      confirmedAt: RECENT - 86400, editId: BOUNDARY,
    });
    const row = sqlite.prepare(`SELECT response, review_kind FROM tq_rows WHERE id = 'sw02'`).all()[0];
    eq(counts.merge_no_base, 1, "a version the surviving history cannot reach means no ancestor");
    eq(row.review_kind, "merge_no_base", "…so the difference is flagged, not silently kept");
  }

  // 3. NON-CONTENT ACTIVITY KEEPS THE ANCESTOR. A dismissed review flag
  //    (logged with prev = new, no version bump) and a sync_clear_review (no
  //    versions) age out; neither moved content. The chain create v1 ->
  //    translator edit (prev 1) is unbroken, so the create is still a true
  //    ancestor: master never moved, the edit stands, no flag.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite, "sw03", { version: 2, response: "her edit" });
    log(sqlite, { id: 10, rowKey: "sw03", action: "create", prev: null, next: 1, payload: CREATE, at: OLD });
    log(sqlite, { id: 15, rowKey: "sw03", action: "dismiss_review", prev: 1, next: 1, payload: { review_kind: "merge_no_base" }, at: OLD + 3600 });
    log(sqlite, { id: 18, rowKey: "sw03", action: "sync_clear_review", prev: null, next: 0, payload: { review_kind: "merge_no_base" }, at: OLD + 7200, source: "dcs_reimport" });
    log(sqlite, { id: 40, rowKey: "sw03", action: "update", prev: 1, next: 2, payload: { response: "her edit" }, at: RECENT });
    runSweep(sqlite);
    eq(surviving(sqlite, "sw03"), [10, 40], "the non-content entries aged out");

    const counts = await applyTsvRows(env, BOOK, "tq", masterRow("sw03", ""), null, {
      confirmedAt: RECENT - 86400, editId: BOUNDARY,
    });
    const row = sqlite.prepare(`SELECT response, review_kind FROM tq_rows WHERE id = 'sw03'`).all()[0];
    eq(counts.merge_no_base, 0, "an unbroken version chain keeps the create as the ancestor");
    eq(row.review_kind, null, "…no flag");
    eq(row.response, "her edit", "…and her edit stands");
  }

  // 4. AGE ALONE IS NOT A GAP. Old history the sweep has not removed (here:
  //    the sweep never ran) still folds normally, so master's exported "r"
  //    matches the ancestor and the translator's newer "r2" stands cleanly.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite, "sw04", { version: 3, response: "r2" });
    log(sqlite, { id: 10, rowKey: "sw04", action: "create", prev: null, next: 1, payload: CREATE, at: OLD });
    log(sqlite, { id: 20, rowKey: "sw04", action: "update", prev: 1, next: 2, payload: { response: "r" }, at: OLD + 86400 });
    log(sqlite, { id: 40, rowKey: "sw04", action: "update", prev: 2, next: 3, payload: { response: "r2" }, at: RECENT });

    const counts = await applyTsvRows(env, BOOK, "tq", masterRow("sw04", "r"), null, {
      confirmedAt: RECENT - 86400, editId: BOUNDARY,
    });
    const row = sqlite.prepare(`SELECT response, review_kind FROM tq_rows WHERE id = 'sw04'`).all()[0];
    eq(counts.merge_no_base, 0, "a complete old history keeps its ancestor");
    eq(counts.merge_conflicts, 0, "…no conflict");
    eq(row.review_kind, null, "…no flag");
    eq(row.response, "r2", "…and the translator's edit stands");
  }

  // 5. A SYNC WRITE THAT SURVIVES is part of the chain, not a gap. The create
  //    and a Door43 adoption (dcs_reimport update, full row) both sit below the
  //    boundary and are recent; the translator then edits. Master unchanged
  //    since the adoption -> clean keep.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite, "sw05", { version: 3, response: "her edit" });
    log(sqlite, { id: 10, rowKey: "sw05", action: "create", prev: null, next: 1, payload: CREATE, at: OLD });
    log(sqlite, {
      id: 20, rowKey: "sw05", action: "update", prev: 1, next: 2, at: RECENT - 3 * 86400, source: "dcs_reimport",
      payload: { id: "sw05", refRaw: "9:9", chapter: 9, verse: 9, occurrence: null, tags: null, quote: null, question: "", response: "door43 text" },
    });
    log(sqlite, { id: 40, rowKey: "sw05", action: "update", prev: 2, next: 3, payload: { response: "her edit" }, at: RECENT });
    runSweep(sqlite);
    eq(surviving(sqlite, "sw05"), [10, 20, 40], "nothing in this chain was old enough to sweep");

    const counts = await applyTsvRows(env, BOOK, "tq", masterRow("sw05", "door43 text"), null, {
      confirmedAt: RECENT - 86400, editId: BOUNDARY,
    });
    const row = sqlite.prepare(`SELECT response, review_kind FROM tq_rows WHERE id = 'sw05'`).all()[0];
    eq(counts.merge_no_base, 0, "the sync write is the ancestor");
    eq(row.review_kind, null, "…no flag");
    eq(row.response, "her edit", "…and her edit stands");
  }

  // 6. A RECENT UN-VERSIONED ENTRY does not hide the gap. A sync_clear_review
  //    (prev NULL, new 0) lands after the swept update. It moves no version, so
  //    the gap still follows the old create, in both the mid and tail shapes.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite, "sw06", { version: 3, response: "r2" });
    log(sqlite, { id: 10, rowKey: "sw06", action: "create", prev: null, next: 1, payload: CREATE, at: OLD });
    log(sqlite, { id: 20, rowKey: "sw06", action: "update", prev: 1, next: 2, payload: { response: "r" }, at: OLD + 86400 });
    log(sqlite, { id: 35, rowKey: "sw06", action: "sync_clear_review", prev: null, next: 0, payload: { review_kind: "merge_no_base" }, at: RECENT - 2 * 86400, source: "dcs_reimport" });
    log(sqlite, { id: 40, rowKey: "sw06", action: "update", prev: 2, next: 3, payload: { response: "r2" }, at: RECENT });
    runSweep(sqlite);
    eq(surviving(sqlite, "sw06"), [10, 35, 40], "mid gap: the clear survives beside the create");
    const counts = await applyTsvRows(env, BOOK, "tq", masterRow("sw06", "r"), null, {
      confirmedAt: RECENT - 86400, editId: BOUNDARY,
    });
    const row = sqlite.prepare(`SELECT response FROM tq_rows WHERE id = 'sw06'`).all()[0];
    eq(row.response, "r2", "mid gap behind a clear: the translator's edit is not overwritten");
    eq(counts.merge_no_base, 1, "…keep_no_base");
  }
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite, "sw07", { version: 2, response: "r" });
    log(sqlite, { id: 10, rowKey: "sw07", action: "create", prev: null, next: 1, payload: CREATE, at: OLD });
    log(sqlite, { id: 20, rowKey: "sw07", action: "update", prev: 1, next: 2, payload: { response: "r" }, at: OLD + 86400 });
    log(sqlite, { id: 35, rowKey: "sw07", action: "sync_clear_review", prev: null, next: 0, payload: { review_kind: "merge_no_base" }, at: RECENT - 2 * 86400, source: "dcs_reimport" });
    runSweep(sqlite);
    const counts = await applyTsvRows(env, BOOK, "tq", masterRow("sw07", ""), null, {
      confirmedAt: RECENT - 86400, editId: BOUNDARY,
    });
    eq(counts.merge_no_base, 1, "tail gap behind a clear: still no ancestor");
  }

  // 7. A #653 PROVISIONAL base is the create itself, above a frozen boundary.
  //    #653 never folds anything after that create (later entries are above
  //    the boundary too), so sweeping a later update changes nothing the base
  //    ever read: the row keeps #653's behavior, a clean keep when master
  //    still equals the create.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite, "sw08", { version: 2, response: "r" });
    log(sqlite, { id: 10, rowKey: "sw08", action: "create", prev: null, next: 1, payload: CREATE, at: OLD });
    log(sqlite, { id: 20, rowKey: "sw08", action: "update", prev: 1, next: 2, payload: { response: "r" }, at: OLD + 86400 });
    runSweep(sqlite);
    const counts = await applyTsvRows(env, BOOK, "tq", masterRow("sw08", ""), null, {
      confirmedAt: OLD - 86400, editId: 5, // frozen before the row existed: the create is above it
    });
    const row = sqlite.prepare(`SELECT response, review_kind FROM tq_rows WHERE id = 'sw08'`).all()[0];
    eq(counts.merge_no_base, 0, "a provisional create keeps #653's outcome after a later update is swept");
    eq([row.response, row.review_kind], ["r", null], "…D1 kept, no flag");
  }

  // 8. A REAL FLAG MINT bumps the version: the keep_no_base flag goes through
  //    buildTsvEditedWriteStmt, which bumps `version` and logs an `update`
  //    carrying only the review fields. While that entry survives it is part of
  //    the chain, so the next run still folds the create. (Once it is swept it
  //    reads as a gap: a known false merge_no_base, never a wrong ancestor.)
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite, "sw09", { version: 2, response: "her edit" });
    // A pre-#1462 create that never carried `question`.
    const { question: _q, ...createNoQuestion } = CREATE;
    log(sqlite, { id: 10, rowKey: "sw09", action: "create", prev: null, next: 1, payload: createNoQuestion, at: OLD });
    log(sqlite, { id: 40, rowKey: "sw09", action: "update", prev: 1, next: 2, payload: { response: "her edit" }, at: RECENT });
    runSweep(sqlite);
    // Night 1: master moved only `question`, which the create never carried
    // -> no_base -> a flag-only write.
    const night1 = masterRow("sw09", "her edit");
    night1[0].question = "a Door43 question";
    const c1 = await applyTsvRows(env, BOOK, "tq", night1, null, { confirmedAt: RECENT - 86400, editId: BOUNDARY });
    eq(c1.merge_no_base, 1, "night 1 mints a merge_no_base flag");
    const mint = sqlite
      .prepare(`SELECT prev_version, new_version, action FROM edit_log WHERE row_key = 'sw09' AND id > 40`)
      .all()
      .map((r) => [r.action, r.prev_version, r.new_version]);
    eq(mint, [["update", 2, 3]], "…as a version-bumping update entry");
    // Night 2: master holds the create's response; the translator's edit
    // differs. Only a surviving ancestor can call that a clean keep.
    const c2 = await applyTsvRows(env, BOOK, "tq", masterRow("sw09", ""), null, { confirmedAt: RECENT - 86400, editId: BOUNDARY });
    eq(c2.merge_no_base, 0, "night 2 still folds the create: the mint continued the chain");
    eq(sqlite.prepare(`SELECT response FROM tq_rows WHERE id = 'sw09'`).all()[0].response, "her edit", "…her edit stands");
  }

  // 9. The REFERENCE fold drops the stale create too. A swept update moved the
  //    row to 9:10; Door43 has moved it back to 9:9. Against the create's 9:9
  //    that reads as "ours moved", the one outcome that writes D1's location
  //    over master's; with no ancestor it must hold instead.
  {
    const { sqlite, env } = freshEnv();
    sqlite.prepare(`INSERT OR IGNORE INTO users (id, dcs_user_id, dcs_username) VALUES (1, 100, 'translator')`).run();
    sqlite
      .prepare(
        `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, quote, question, response, version, updated_by)
         VALUES ('sw10', ?, 9, 10, '9:10', NULL, '', 'her edit', 3, 1)`,
      )
      .run(BOOK);
    log(sqlite, { id: 10, rowKey: "sw10", action: "create", prev: null, next: 1, payload: CREATE, at: OLD });
    log(sqlite, { id: 20, rowKey: "sw10", action: "update", prev: 1, next: 2, payload: { ref_raw: "9:10", chapter: 9, verse: 10 }, at: OLD + 86400 });
    log(sqlite, { id: 40, rowKey: "sw10", action: "update", prev: 2, next: 3, payload: { response: "her edit" }, at: RECENT });
    runSweep(sqlite);
    const counts = await applyTsvRows(env, BOOK, "tq", masterRow("sw10", ""), null, {
      confirmedAt: RECENT - 86400, editId: BOUNDARY,
    });
    eq(counts.ref_moved_ours, 0, "a stale create never attributes the reference move to us");
    const row = sqlite.prepare(`SELECT chapter, verse, ref_raw FROM tq_rows WHERE id = 'sw10'`).all()[0];
    eq([row.chapter, row.verse, row.ref_raw], [9, 10, "9:10"], "…and D1's location is left as it was");
  }

  // 10. HORIZON GATE. A version skip right after a RECENT create cannot be the
  //     sweep's doing (it deletes nothing younger than 180 days), so an
  //     unexplained bump there (a logging quirk, a non-content write) leaves
  //     the ancestor alone: master equals the create, her edit stands clean.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite, "sw11", { version: 3, response: "her edit" });
    log(sqlite, { id: 10, rowKey: "sw11", action: "create", prev: null, next: 1, payload: CREATE, at: RECENT - 3 * 86400 });
    log(sqlite, { id: 40, rowKey: "sw11", action: "update", prev: 2, next: 3, payload: { response: "her edit" }, at: RECENT });
    const counts = await applyTsvRows(env, BOOK, "tq", masterRow("sw11", ""), null, {
      confirmedAt: RECENT - 86400, editId: BOUNDARY,
    });
    eq(counts.merge_no_base, 0, "a version skip after a recent create is not a swept gap");
    eq(sqlite.prepare(`SELECT review_kind FROM tq_rows WHERE id = 'sw11'`).all()[0].review_kind, null, "…no flag");
  }

  // 11. FROZEN BOUNDARY, TAIL (the review's case). The boundary is older than
  //     the 180-day horizon, so the swept post-boundary update could sit on
  //     either side of it; here it is above, outside what the bounded fold
  //     reads, and the create alone IS the right ancestor. An ambiguous gap
  //     leaves the fold as it was: master equals the create, her edit stands.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite, "sw12", { version: 2, response: "her edit" });
    log(sqlite, { id: 10, rowKey: "sw12", action: "create", prev: null, next: 1, payload: CREATE, at: OLD - 10 * 86400 });
    log(sqlite, { id: 40, rowKey: "sw12", action: "update", prev: 1, next: 2, payload: { response: "her edit" }, at: OLD });
    runSweep(sqlite);
    eq(surviving(sqlite, "sw12"), [10], "the post-boundary update aged out");
    const counts = await applyTsvRows(env, BOOK, "tq", masterRow("sw12", ""), null, {
      confirmedAt: OLD - 5 * 86400, editId: BOUNDARY, // frozen past the horizon
    });
    eq(counts.merge_no_base, 0, "a frozen boundary's tail gap is not counted");
    eq(sqlite.prepare(`SELECT review_kind FROM tq_rows WHERE id = 'sw12'`).all()[0].review_kind, null, "…no flag");
  }

  // 12. FROZEN BOUNDARY, STRADDLING. The gap runs from the create (below) to a
  //     surviving entry above the boundary; the swept entry is above it too.
  //     Same ambiguity, same answer: the bounded fold is left alone.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite, "sw13", { version: 3, response: "her edit" });
    log(sqlite, { id: 10, rowKey: "sw13", action: "create", prev: null, next: 1, payload: CREATE, at: OLD - 10 * 86400 });
    log(sqlite, { id: 40, rowKey: "sw13", action: "update", prev: 1, next: 2, payload: { response: "an older edit" }, at: OLD });
    log(sqlite, { id: 50, rowKey: "sw13", action: "update", prev: 2, next: 3, payload: { response: "her edit" }, at: RECENT });
    runSweep(sqlite);
    eq(surviving(sqlite, "sw13"), [10, 50], "the older post-boundary update aged out");
    const counts = await applyTsvRows(env, BOOK, "tq", masterRow("sw13", ""), null, {
      confirmedAt: OLD - 5 * 86400, editId: BOUNDARY,
    });
    eq(counts.merge_no_base, 0, "a straddling gap under a frozen boundary is not counted");
    eq(sqlite.prepare(`SELECT review_kind FROM tq_rows WHERE id = 'sw13'`).all()[0].review_kind, null, "…no flag");
  }
}

// ── Issue #1466: the same swept-history check for twl (the twl half of #1461) ──
//
// Benjamin chose option B on #1466: twl gets tq's protection, accepting extra
// "please check" flags on rows whose version was bumped without an edit_log
// entry (twlSortOrderApply, 2026-07-13..2026-09-03, before #687). Same shape
// as the tq cases above: build the history, run the REAL sweep SQL, drive the
// REAL applyTsvRows.
console.log("\n[#1466: a twl row whose updates the sweep removed has no ancestor, not a stale one]");
{
  const nowSec = Math.floor(Date.now() / 1000);
  const OLD = nowSec - 200 * 86400; // past the retention window
  const RECENT = nowSec - 5 * 86400;
  const runSweep = (sqlite) =>
    sqlite
      .prepare(EDIT_LOG_SWEEP_SQL)
      .run(nowSec - EDIT_LOG_RETENTION_SECONDS, JSON.stringify([...PUBLISHED_BOOKS]));
  const LINK = (w) => `rc://*/tw/dict/bible/other/${w}`;
  const seed = (sqlite, id, { version, link, verse = 9 }) => {
    sqlite.prepare(`INSERT OR IGNORE INTO users (id, dcs_user_id, dcs_username) VALUES (1, 100, 'translator')`).run();
    sqlite
      .prepare(
        `INSERT INTO twl_rows (id, book, chapter, verse, ref_raw, orig_words, occurrence, tw_link, sort_order, version, updated_by)
         VALUES (?, ?, 9, ?, ?, 'דָּבָר', 1, ?, 10, ?, 1)`,
      )
      .run(id, BOOK, verse, `9:${verse}`, link, version);
  };
  const log = (sqlite, { id, rowKey, action, prev, next, payload, at, source = null }) =>
    sqlite
      .prepare(
        `INSERT INTO edit_log (id, kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at, source)
         VALUES (?, 'twl', ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, rowKey, BOOK, prev, next, action, payload == null ? null : JSON.stringify(payload), at, source);
  const CREATE = { book: BOOK, chapter: 9, verse: 9, ref_raw: "9:9", orig_words: "דָּבָר", occurrence: 1, tw_link: LINK("word") };
  const masterRow = (id, link) => [{
    id, idCoerced: false, refRaw: "9:9", chapter: 9, verse: 9,
    occurrence: 1, tags: null, orig_words: "דָּבָר", tw_link: link,
  }];
  const BOUNDARY = 30; // the export read: everything at or below id 30 was on master
  const FRESH = { confirmedAt: RECENT - 86400, editId: BOUNDARY };
  const surviving = (sqlite, rowKey) =>
    sqlite.prepare(`SELECT id FROM edit_log WHERE row_key = ? ORDER BY id`).all(rowKey).map((r) => r.id);
  const readRow = (sqlite, id) =>
    sqlite.prepare(`SELECT tw_link, chapter, verse, ref_raw, review_kind, version FROM twl_rows WHERE id = ?`).all(id)[0];

  // 1. THE ISSUE'S SCENARIO, in twl columns. The link was changed to "a" and
  //    exported; that update aged out; a translator then set "b". Master still
  //    holds the exported "a". Against the stale create ("word") master reads
  //    as moved and would be adopted over "b".
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite, "tw01", { version: 3, link: LINK("b") });
    log(sqlite, { id: 10, rowKey: "tw01", action: "create", prev: null, next: 1, payload: CREATE, at: OLD });
    log(sqlite, { id: 20, rowKey: "tw01", action: "update", prev: 1, next: 2, payload: { tw_link: LINK("a") }, at: OLD + 86400 });
    log(sqlite, { id: 40, rowKey: "tw01", action: "update", prev: 2, next: 3, payload: { tw_link: LINK("b") }, at: RECENT });
    runSweep(sqlite);
    eq(surviving(sqlite, "tw01"), [10, 40], "twl: the sweep removed the exported update and kept the create");
    const counts = await applyTsvRows(env, BOOK, "twl", masterRow("tw01", LINK("a")), null, FRESH);
    const row = readRow(sqlite, "tw01");
    eq(row.tw_link, LINK("b"), "twl: the translator's newer link is NOT overwritten by master's older one");
    eq(counts.merge_conflicts, 0, "twl: …no adopt_conflict on a stale ancestor");
    eq(counts.merge_no_base, 1, "twl: …the row reads as having no ancestor (keep_no_base)");
    eq(row.review_kind, "merge_no_base", "twl: …and is flagged for a person to check");
  }

  // 2. TAIL GAP. D1 holds the exported "a"; Door43 has reverted to the
  //    create's "word". Against the stale create master looks unmoved and D1
  //    would be kept silently, so the next export would undo the revert.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite, "tw02", { version: 2, link: LINK("a") });
    log(sqlite, { id: 10, rowKey: "tw02", action: "create", prev: null, next: 1, payload: CREATE, at: OLD });
    log(sqlite, { id: 20, rowKey: "tw02", action: "update", prev: 1, next: 2, payload: { tw_link: LINK("a") }, at: OLD + 86400 });
    runSweep(sqlite);
    eq(surviving(sqlite, "tw02"), [10], "twl: only the create survives");
    const counts = await applyTsvRows(env, BOOK, "twl", masterRow("tw02", LINK("word")), null, FRESH);
    eq(counts.merge_no_base, 1, "twl: a version the surviving history cannot reach means no ancestor");
    eq(readRow(sqlite, "tw02").review_kind, "merge_no_base", "twl: …so the difference is flagged, not silently kept");
  }

  // 3. NON-CONTENT ACTIVITY KEEPS THE ANCESTOR: a dismissed flag (prev = new)
  //    and a sync_clear_review (no versions) age out; the chain create v1 ->
  //    edit (prev 1) is unbroken, so master unmoved -> her edit stands, no flag.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite, "tw03", { version: 2, link: LINK("hers") });
    log(sqlite, { id: 10, rowKey: "tw03", action: "create", prev: null, next: 1, payload: CREATE, at: OLD });
    log(sqlite, { id: 15, rowKey: "tw03", action: "dismiss_review", prev: 1, next: 1, payload: { review_kind: "merge_no_base" }, at: OLD + 3600 });
    log(sqlite, { id: 18, rowKey: "tw03", action: "sync_clear_review", prev: null, next: 0, payload: { review_kind: "merge_no_base" }, at: OLD + 7200, source: "dcs_reimport" });
    log(sqlite, { id: 40, rowKey: "tw03", action: "update", prev: 1, next: 2, payload: { tw_link: LINK("hers") }, at: RECENT });
    runSweep(sqlite);
    eq(surviving(sqlite, "tw03"), [10, 40], "twl: the non-content entries aged out");
    const counts = await applyTsvRows(env, BOOK, "twl", masterRow("tw03", LINK("word")), null, FRESH);
    const row = readRow(sqlite, "tw03");
    eq(counts.merge_no_base, 0, "twl: an unbroken version chain keeps the create as the ancestor");
    eq([row.tw_link, row.review_kind], [LINK("hers"), null], "twl: …her edit stands, no flag");
  }

  // 4. AGE ALONE IS NOT A GAP: complete old history (no sweep ran) folds normally.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite, "tw04", { version: 3, link: LINK("b") });
    log(sqlite, { id: 10, rowKey: "tw04", action: "create", prev: null, next: 1, payload: CREATE, at: OLD });
    log(sqlite, { id: 20, rowKey: "tw04", action: "update", prev: 1, next: 2, payload: { tw_link: LINK("a") }, at: OLD + 86400 });
    log(sqlite, { id: 40, rowKey: "tw04", action: "update", prev: 2, next: 3, payload: { tw_link: LINK("b") }, at: RECENT });
    const counts = await applyTsvRows(env, BOOK, "twl", masterRow("tw04", LINK("a")), null, FRESH);
    const row = readRow(sqlite, "tw04");
    eq([counts.merge_no_base, counts.merge_conflicts], [0, 0], "twl: a complete old history keeps its ancestor");
    eq([row.tw_link, row.review_kind], [LINK("b"), null], "twl: …the translator's edit stands, no flag");
  }

  // 5. The REFERENCE fold drops the stale create too: a swept update moved the
  //    row to 9:10, Door43 moved it back to 9:9. Against the create that reads
  //    as "ours moved" (D1's location written over master's); with no ancestor
  //    it must hold instead.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite, "tw05", { version: 3, link: LINK("hers"), verse: 10 });
    log(sqlite, { id: 10, rowKey: "tw05", action: "create", prev: null, next: 1, payload: CREATE, at: OLD });
    log(sqlite, { id: 20, rowKey: "tw05", action: "update", prev: 1, next: 2, payload: { ref_raw: "9:10", chapter: 9, verse: 10 }, at: OLD + 86400 });
    log(sqlite, { id: 40, rowKey: "tw05", action: "update", prev: 2, next: 3, payload: { tw_link: LINK("hers") }, at: RECENT });
    runSweep(sqlite);
    const counts = await applyTsvRows(env, BOOK, "twl", masterRow("tw05", LINK("word")), null, FRESH);
    eq(counts.ref_moved_ours, 0, "twl: a stale create never attributes the reference move to us");
    const row = readRow(sqlite, "tw05");
    eq([row.chapter, row.verse, row.ref_raw], [9, 10, "9:10"], "twl: …and D1's location is left as it was");
  }

  // 6. THE ACCEPTED FALSE FLAG (option B). A create-only row whose version was
  //    bumped to 3 by pre-#687 twlSortOrderApply reorders, which wrote no
  //    edit_log entry. Nothing was swept, but the chain cannot reach version 3
  //    from an old create, so it reads as a swept gap. Door43 changes the link:
  //    before #1466 that adopted cleanly against the create; now D1 is kept and
  //    the row is flagged. This is the known cost, pinned so it is deliberate.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite, "tw06", { version: 3, link: LINK("word") });
    log(sqlite, { id: 10, rowKey: "tw06", action: "create", prev: null, next: 1, payload: CREATE, at: OLD });
    runSweep(sqlite);
    eq(surviving(sqlite, "tw06"), [10], "twl: the create-only row keeps its create");
    const counts = await applyTsvRows(env, BOOK, "twl", masterRow("tw06", LINK("door43")), null, FRESH);
    const row = readRow(sqlite, "tw06");
    eq(counts.merge_no_base, 1, "twl: an unlogged reorder bump past the horizon reads as no ancestor (accepted false flag)");
    eq([row.tw_link, row.review_kind], [LINK("word"), "merge_no_base"], "twl: …D1 kept, Door43's change waits behind the flag");
  }

  // 7. WHAT TRIGGERS THAT FLAG. The same row with D1 equal to master is a
  //    no-op before any ancestor is reconstructed (classifyReimportRow), so an
  //    aged-out history alone writes nothing: only a human-owned row that
  //    differs from master on a night its file is staged can be flagged.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite, "tw07", { version: 3, link: LINK("word") });
    log(sqlite, { id: 10, rowKey: "tw07", action: "create", prev: null, next: 1, payload: CREATE, at: OLD });
    runSweep(sqlite);
    const counts = await applyTsvRows(env, BOOK, "twl", masterRow("tw07", LINK("word")), null, FRESH);
    const row = readRow(sqlite, "tw07");
    eq(counts.merge_no_base, 0, "twl: a row equal to master is never flagged, however old its history");
    eq([row.review_kind, row.version], [null, 3], "twl: …no flag, no write");
  }

  // 8. ...and a translator's later edit to such a row is flagged on its first
  //    staged night: the edit's prev_version (3) skips past the create's 1.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite, "tw08", { version: 4, link: LINK("hers") });
    log(sqlite, { id: 10, rowKey: "tw08", action: "create", prev: null, next: 1, payload: CREATE, at: OLD });
    log(sqlite, { id: 40, rowKey: "tw08", action: "update", prev: 3, next: 4, payload: { tw_link: LINK("hers") }, at: RECENT });
    const counts = await applyTsvRows(env, BOOK, "twl", masterRow("tw08", LINK("word")), null, FRESH);
    const row = readRow(sqlite, "tw08");
    eq(counts.merge_no_base, 1, "twl: an in-app edit over an unlogged bump is flagged once its file is staged");
    eq([row.tw_link, row.review_kind], [LINK("hers"), "merge_no_base"], "twl: …her edit kept and flagged");
  }

  // 9. HORIZON GATE, which sets when case 6's cost starts: the same unlogged
  //    bump after a create younger than 180 days is not a swept gap, so the
  //    create stays the ancestor and Door43's change is adopted cleanly.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite, "tw09", { version: 3, link: LINK("word") });
    log(sqlite, { id: 10, rowKey: "tw09", action: "create", prev: null, next: 1, payload: CREATE, at: RECENT - 3 * 86400 });
    const counts = await applyTsvRows(env, BOOK, "twl", masterRow("tw09", LINK("door43")), null, FRESH);
    const row = readRow(sqlite, "tw09");
    eq(counts.merge_no_base, 0, "twl: an unlogged bump after a recent create is not a swept gap");
    eq([row.tw_link, row.review_kind], [LINK("door43"), null], "twl: …Door43's change is adopted, no flag");
  }
}

console.log("\n[#653: with NO ancestor at all, the mint is gated on the measured lineage]");
{
  const seed = (sqlite) => {
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 100, 'translator')`).run();
    sqlite
      .prepare(
        `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, version, updated_by)
         VALUES ('nb99', ?, 9, 9, '9:9', 'app question', 'r', 1, 1)`,
      )
      .run(BOOK);
  };
  // No edit_log row of ANY action for this id, so neither the bounded fold nor
  // the create fallback finds anything: base === null, genuinely.
  const master = () => [{
    id: "nb99", idCoerced: false, refRaw: "9:9", chapter: 9, verse: 9,
    occurrence: null, tags: null, quote: null, question: "master question", response: "r",
  }];

  // 1. Complete walk, no human commit -> the flag's own claim is disproved.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite);
    const counts = await applyTsvRows(env, BOOK, "tq", master(), null, {
      confirmedAt: 200, editId: null, lineage: AI_ONLY_LINEAGE,
    });
    eq(counts.merge_no_base, 1, "the merge outcome is unchanged — still keep_no_base");
    eq(counts.merge_no_base_mint_skipped, 1, "…but the flag is withheld, and the skip is counted");
    const row = sqlite.prepare(`SELECT review_kind, version FROM tq_rows WHERE id='nb99'`).all()[0];
    eq(row.review_kind, null, "…no flag on the row");
    eq(row.version, 1, "…and no version bump for a flag nobody needed");
  }

  // 2. Complete walk that FOUND a human commit -> mint, human-variant message.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite);
    const counts = await applyTsvRows(env, BOOK, "tq", master(), null, {
      confirmedAt: 200, editId: null, lineage: HUMAN_LINEAGE,
    });
    eq(counts.merge_no_base_mint_skipped, 0, "a human commit in the window is not a skip");
    const row = sqlite.prepare(`SELECT review_kind, review_reason, review_master_json FROM tq_rows WHERE id='nb99'`).all()[0];
    eq(row.review_kind, "merge_no_base", "the flag is raised");
    eq(
      row.review_reason.includes("a Door43 editor changed this file"),
      true,
      "…and states the measured cause: a human commit was found",
    );
    eq(
      row.review_reason.includes("could not be read in full"),
      false,
      "…never the incomplete-history cause, which was not what happened",
    );
    eq(parseSnap(row.review_master_json).question, "master question", "…with Door43's value recorded for comparison");
    eq(
      parseSnap(row.review_master_json)._meta?.flag_since,
      200,
      "…and the watermark this flag's claim is bounded by, which is what the auto-clear must cover",
    );
    // #664 emits everything OUTSIDE _meta as the lint feed's "Door43's row
    // value", so bookkeeping at the top level would render as a Door43 column.
    eq(
      Object.keys(parseSnap(row.review_master_json)).filter((k) => k.startsWith("flag_")),
      [],
      "…kept under _meta, never beside the Door43 fields",
    );
    // Exactly the fields the feed reads for tq (#664's TQ_REVIEW_FIELDS) —
    // no more (tq does not display quote/occurrence) and no less.
    eq(
      Object.keys(parseSnap(row.review_master_json)).filter((k) => k !== "_meta").sort(),
      ["question", "ref_raw", "response", "tags"],
      "…and the snapshot carries exactly the fields the review feed reads for tq",
    );
    // #684 BACKWARD COMPAT, at the real call site. HUMAN_LINEAGE is the
    // PRE-#684 shape — humanShas, no identity — which is exactly what
    // master_lineage_json holds for every pair last walked before this shipped.
    // The message must be the one that shipped before, with nobody named.
    eq(
      row.review_reason.includes("Door43 edits to this file:"),
      false,
      "…and a pre-#684 lineage names nobody: the wording is byte-identical to before #684",
    );
  }

  // 2b. #684: the SAME run, with the identity #684 added to the lineage. Same
  //     decision, same flag, same counts — the reason text now says WHO and
  //     WHEN. The editor report this fixes: "a cryptic message that says
  //     something moved and we don't know what's going on."
  {
    const namedLineage = {
      ...HUMAN_LINEAGE,
      humanCommits: [
        { sha: "7d1c9ab4e05f", author: "justplainjane47", date: "2026-08-15T14:22:07Z" },
      ],
    };
    const { sqlite, env } = freshEnv();
    seed(sqlite);
    const counts = await applyTsvRows(env, BOOK, "tq", master(), null, {
      confirmedAt: 200, editId: null, lineage: namedLineage,
    });
    const row = sqlite.prepare(`SELECT review_kind, review_reason, version FROM tq_rows WHERE id='nb99'`).all()[0];
    // DECISIONS FIRST, and identical to case 2's: this is presentation only.
    eq(counts.merge_no_base, 1, "the merge outcome is unchanged by carrying identity");
    eq(counts.merge_no_base_mint_skipped, 0, "…the mint gate is unchanged");
    eq(row.review_kind, "merge_no_base", "…the same flag is raised");
    eq(row.version, 2, "…with the same single flag write");
    eq(
      row.review_reason.includes("a Door43 editor changed this file"),
      true,
      "…and the measured cause still leads",
    );
    eq(
      row.review_reason.includes(`Door43 edits to this file: ${ISO_NAME('justplainjane47')} on 2026-08-15 (7d1c9ab).`),
      true,
      "…now naming the person, the day and the commit — the ISA 2026-08-15 flags' real cause",
    );
    // Outcome and remedy stay in front of the identity: the cleanup chip clamps
    // to two lines (BookLintIndicator), so the who/when must not displace them.
    eq(
      row.review_reason.startsWith("Nothing was overwritten. Check this row against Door43's version"),
      true,
      "…with the outcome and the remedy still leading the message",
    );
    eq(
      row.review_reason.indexOf("Door43 edits to this file:") > row.review_reason.indexOf("could not tell which side"),
      true,
      "…and the who/when placed last, after the cause",
    );
  }

  // 2c. COLD REVIEW F1, the churn rule: "versions don't bump unless something
  //     actually changed". A standing flag is re-examined every night, and the
  //     identity clause drifts on its own — a new Door43 commit lands, or the
  //     watermark the walk is bounded by advances. That drift must not rewrite
  //     the flag or bump the row's version, because a version bump on a row
  //     nobody touched 409s the outbox op of any tab holding it.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite);
    const night1 = {
      ...HUMAN_LINEAGE,
      humanCommits: [{ sha: "7d1c9ab4e05f", author: "justplainjane47", date: "2026-08-15T14:22:07Z" }],
    };
    // The next night: one MORE human commit in the window, by someone else, so
    // the clause this run would render is different text for the same finding.
    const night2 = {
      ...HUMAN_LINEAGE,
      counts: { ours: 1, ai: 1, human: 2 },
      humanShas: ["b39f0c72aa18", "7d1c9ab4e05f"],
      humanCommits: [
        { sha: "b39f0c72aa18", author: "Stephen Wunrow", date: "2026-08-16T09:05:41Z" },
        { sha: "7d1c9ab4e05f", author: "justplainjane47", date: "2026-08-15T14:22:07Z" },
      ],
    };
    await applyTsvRows(env, BOOK, "tq", master(), null, { confirmedAt: 200, editId: null, lineage: night1 });
    const after1 = sqlite.prepare(`SELECT review_reason, review_master_json, version FROM tq_rows WHERE id='nb99'`).all()[0];
    eq(after1.version, 2, "night one mints the flag: one version bump");
    eq(after1.review_reason.includes(ISO_NAME("justplainjane47")), true, "…naming the commit it measured");

    await applyTsvRows(env, BOOK, "tq", master(), null, { confirmedAt: 200, editId: null, lineage: night2 });
    const after2 = sqlite.prepare(`SELECT review_reason, review_master_json, version FROM tq_rows WHERE id='nb99'`).all()[0];
    eq(after2.version, 2, "night two, with a DIFFERENT set of commits measured, does not bump the version");
    eq(after2.review_reason, after1.review_reason, "…and does not rewrite the reason");
    eq(after2.review_master_json, after1.review_master_json, "…nor the Door43 snapshot beside it");
    eq(
      after2.review_reason.includes(ISO_NAME("Stephen Wunrow")),
      false,
      "…so the flag keeps the identity measured when the finding was made, and the row is never touched",
    );
  }

  // 3. INCOMPLETE walk -> mint, and the message says so instead of naming an editor.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite);
    await applyTsvRows(env, BOOK, "tq", master(), null, {
      confirmedAt: 200, editId: null, lineage: INCOMPLETE_LINEAGE,
    });
    const row = sqlite.prepare(`SELECT review_kind, review_reason FROM tq_rows WHERE id='nb99'`).all()[0];
    eq(row.review_kind, "merge_no_base", "an incomplete walk still mints — absent is not 'no human'");
    eq(row.review_reason.includes("could not be read in full"), true, "…and says the history could not be read");
    eq(row.review_reason.includes("a Door43 editor changed this file"), false, "…and claims no editor it never saw");
    eq(row.review_reason.includes("Door43 edits to this file:"), false, "…and names nobody (#684)");
  }

  // 3c. #684: an incomplete walk that DID see human commits, carrying their
  //     identity. Naming them would be the exact mistake this repo has a
  //     standing rule about — the walk has not established that a human moved
  //     this file, so the message stays the could-not-verify one, unchanged.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite);
    await applyTsvRows(env, BOOK, "tq", master(), null, {
      confirmedAt: 200,
      editId: null,
      lineage: {
        ...INCOMPLETE_LINEAGE,
        hasHumanCommit: true,
        counts: { ours: 1, ai: 1, human: 1 },
        humanShas: ["7d1c9ab4e05f"],
        humanCommits: [{ sha: "7d1c9ab4e05f", author: "justplainjane47", date: "2026-08-15T14:22:07Z" }],
      },
    });
    const row = sqlite.prepare(`SELECT review_kind, review_reason FROM tq_rows WHERE id='nb99'`).all()[0];
    eq(row.review_kind, "merge_no_base", "an incomplete walk still mints");
    eq(row.review_reason.includes("could not be read in full"), true, "…with the could-not-verify wording");
    eq(
      row.review_reason.includes("justplainjane47"),
      false,
      "…and names nobody: an incomplete walk has not established the cause it would be naming",
    );
  }

  // 3b. A human commit the per-ref narrowing places in OTHER verses still
  //     mints. Withholding a warning is the same user-visible act as clearing
  //     one, and the clear refuses to run on narrowed evidence — so the mint
  //     gate reads the same file-level tier, and the two can never disagree
  //     about one row.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite);
    const counts = await applyTsvRows(env, BOOK, "tq", master(), null, {
      confirmedAt: 200,
      editId: null,
      lineage: { ...HUMAN_LINEAGE, refsComplete: true, humanRefs: ["1:1"], refsReason: "" },
    });
    eq(counts.merge_no_base_mint_skipped, 0, "narrowed evidence does not withhold the flag…");
    const row = sqlite.prepare(`SELECT review_kind FROM tq_rows WHERE id='nb99'`).all()[0];
    eq(row.review_kind, "merge_no_base", "…the row is still flagged on the file-level answer");
  }

  // 3c. A row ALREADY carrying the flag skipped nothing, so it must not be
  //     counted as a withholding every night for the rest of its life.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite);
    sqlite.prepare(`UPDATE tq_rows SET review_kind='merge_no_base', review_reason='from an earlier run' WHERE id='nb99'`).run();
    const counts = await applyTsvRows(env, BOOK, "tq", master(), null, {
      confirmedAt: 200, editId: null, lineage: AI_ONLY_LINEAGE,
    });
    eq(counts.merge_no_base_mint_skipped, 0, "nothing was skipped — the flag was already there");
    eq(counts.merge_no_base, 1, "…and the outcome is still counted");
  }

  // 4. NO lineage at all (nobody looked) -> mint, exactly as before #653.
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite);
    const counts = await applyTsvRows(env, BOOK, "tq", master(), null, { confirmedAt: 200, editId: null });
    eq(counts.merge_no_base_mint_skipped, 0, "a run that never looked skips nothing");
    const row = sqlite.prepare(`SELECT review_kind FROM tq_rows WHERE id='nb99'`).all()[0];
    eq(row.review_kind, "merge_no_base", "…and mints, which is today's behavior");
  }

  // 5. A content PATCH clears the snapshot along with the flag (#653 piece 4).
  {
    const { sqlite, env } = freshEnv();
    seed(sqlite);
    await applyTsvRows(env, BOOK, "tq", master(), null, { confirmedAt: 200, editId: null, lineage: HUMAN_LINEAGE });
    const before = sqlite.prepare(`SELECT review_master_json FROM tq_rows WHERE id='nb99'`).all()[0];
    eq(before.review_master_json !== null, true, "a snapshot is stored at the mint");
    // The REAL fragment rows.ts builds every versioned content PATCH from.
    sqlite
      .prepare(
        `UPDATE tq_rows SET question = ?1, ${contentPatchClearClauses("tq").join(", ")}, version = version + 1
          WHERE id = 'nb99' AND book = ?2`,
      )
      .run("the translator's next edit", BOOK);
    const after = sqlite.prepare(`SELECT review_kind, review_master_json FROM tq_rows WHERE id='nb99'`).all()[0];
    eq(after.review_kind, null, "the content edit clears the flag");
    eq(after.review_master_json, null, "…and the snapshot with it — a snapshot behind a NULL flag is invisible");
  }
}

console.log("\n[#653 x #664: a flag minted HERE emits real Door43 fields, and no bookkeeping, THERE]");
{
  // The seam between this PR and #664, exercised end to end rather than
  // asserted from either side: the nightly mints the snapshot (this branch
  // writes `_meta` bookkeeping inside the same column), the row is stored, and
  // the lint feed (#664, now on main) emits it as the UI's "Door43's row
  // value". If either side changed its mind about `_meta` the reader would see
  // `flag_since` rendered as a Door43 column that does not exist.
  const { sqlite, env } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 100, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, tags, version, updated_by)
       VALUES ('sx01', ?, 9, 9, '9:9', 'app question', 'r', NULL, 1, 1)`,
    )
    .run(BOOK);
  // No edit_log at all -> genuinely no ancestor -> keep_no_base -> a real mint
  // through the production path, snapshot and all.
  await applyTsvRows(
    env, BOOK, "tq",
    [{
      id: "sx01", idCoerced: false, refRaw: "9:9", chapter: 9, verse: 9,
      occurrence: null, tags: null, quote: null, question: "master question", response: "r",
    }],
    null, { confirmedAt: 200, editId: null, lineage: HUMAN_LINEAGE },
  );

  const stored = sqlite.prepare(`SELECT * FROM tq_rows WHERE id = 'sx01'`).all()[0];
  eq(stored.review_kind, "merge_no_base", "the nightly minted the flag");
  eq(
    typeof parseSnap(stored.review_master_json)._meta?.flag_since,
    "number",
    "…and the stored column DOES carry this branch's bookkeeping",
  );

  // Now through the REAL lint feed, the same call the API route makes.
  const issue = lintTqRows([stored]).find((x) => x.rowId === "sx01");
  eq(issue != null, true, "the lint feed surfaces the flag");
  eq(
    Object.keys(issue.door43).sort(),
    ["question", "ref_raw", "response", "tags"],
    "…and emits exactly the tq review fields as Door43's value",
  );
  eq("_meta" in issue.door43, false, "…with the bookkeeping stripped, never rendered as a Door43 field");
  eq(issue.door43.question, "master question", "…carrying master's real value");
  eq(issue.ours.question, "app question", "…against ours, for the side-by-side");
  eq(issue.dismissible, true, "…and it can be dismissed from the popup");
}

console.log("\n[#653: the auto-clear retires flags the commit history now disproves]");
{
  // Relative to NOW, not an absolute stamp: the clear refuses to walk a window
  // older than NO_BASE_CLEAR_MAX_WINDOW_SECONDS (30 days), so a hard-coded
  // timestamp would quietly start exercising the stale branch as the calendar
  // moved past it and every case below would pass for the wrong reason.
  const NOW = Math.floor(Date.now() / 1000);
  const MINT_AT = NOW - 3 * 86400;
  const FILE = { repo: "en_tq", path: "tq_1CH.tsv" };
  // FLAG_SINCE is the watermark the flag's claim is bounded by — written into
  // the snapshot at the mint, and the ONLY honest window start (see
  // masterReviewSnapshot). `updated_at` is deliberately seeded LATER than the
  // mint here, the way a reorder drag or a preserve toggle leaves it: those
  // paths move updated_at and leave review_kind standing, so anything keying
  // the window on updated_at would walk a range that starts after the human
  // commit it has to see.
  const FLAG_SINCE = MINT_AT - 7 * 86400;
  // Bookkeeping lives under `_meta` — #664 emits the rest of this object
  // verbatim as the lint feed's "Door43's row value", so a top-level flag_since
  // would render as a Door43 column that does not exist.
  const seedFlagged = (sqlite, n = 2, { snapshot } = {}) => {
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 100, 'translator')`).run();
    const snap =
      snapshot === undefined
        ? JSON.stringify({ question: "master q", _meta: { flag_at: MINT_AT, flag_since: FLAG_SINCE } })
        : snapshot;
    for (let i = 0; i < n; i++) {
      sqlite
        .prepare(
          `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, version, updated_by,
                                updated_at, review_kind, review_reason, review_master_json)
           VALUES (?, ?, 3, ?, ?, 'app question', 'r', 4, 1, ?, 'merge_no_base', 'some earlier reason', ?)`,
        )
        .run(`cl0${i}`, BOOK, i + 1, `3:${i + 1}`, MINT_AT + 5 * 86400, snap);
    }
  };

  // 1. Complete walk, human-free, reaching back past the flag's own window
  //    (walkStart <= flag_since) -> cleared, on the run's own walk, no refetch.
  {
    const { sqlite, env } = freshEnv();
    seedFlagged(sqlite);
    const cleared = await withFetch(sameTip(), () =>
      clearResolvedMergeNoBaseForTest(env, BOOK, "tq", FLAG_SINCE - 10, OURS_AND_AI_PAGE, FILE),
    );
    eq(cleared, 2, "both flags are retired");
    const rows = sqlite.prepare(`SELECT review_kind, review_reason, review_master_json, version FROM tq_rows`).all();
    eq(rows.map((r) => r.review_kind), [null, null], "review_kind cleared");
    eq(rows.map((r) => r.review_reason), [null, null], "…reason too");
    eq(rows.map((r) => r.review_master_json), [null, null], "…and the snapshot, which described the retired flag");
    eq(rows.map((r) => r.version), [4, 4], "…with NO version bump, so an open editor's If-Match still holds");

    // Every incident in this repo is reconstructed from edit_log. A warning
    // that disappears with only a console line behind it cannot be audited six
    // weeks later, so each clear writes its own row WITH its evidence.
    const logs = sqlite.prepare(`SELECT * FROM edit_log WHERE action = 'sync_clear_review' ORDER BY row_key`).all();
    eq(logs.length, 2, "one audit row per cleared flag");
    eq(logs[0].kind, "tq", "…on the row's own kind");
    eq(logs[0].book, BOOK, "…and book");
    const payload = JSON.parse(logs[0].payload_json);
    eq(payload.review_kind, "merge_no_base", "…naming the flag that was cleared");
    eq(payload.evidence.human, 0, "…and the measurement that justified it: zero human commits");
    eq(payload.evidence.window_start, FLAG_SINCE, "…over the window the flag itself was raised about");
    eq(typeof payload.review_master_json, "string", "…keeping the snapshot that is being dropped");
  }

  // 1b. The audit row is PAIRED with its clear (gatedLogEditStmt): a row whose
  //     UPDATE 0-changes must not leave an audit row claiming a clear that
  //     never happened. Simulated by a flag that changes to a stronger one
  //     between the SELECT and the batch — here, seeded that way from the
  //     start, so the id is in the list but the UPDATE cannot match.
  {
    const { sqlite, env } = freshEnv();
    seedFlagged(sqlite, 2);
    const realBatch = env.DB.batch.bind(env.DB);
    let flipped = false;
    env.DB.batch = async (stmts) => {
      if (!flipped) {
        flipped = true;
        sqlite.prepare(`UPDATE tq_rows SET review_kind='merge_conflict' WHERE id='cl00'`).run();
      }
      return realBatch(stmts);
    };
    const cleared = await withFetch(sameTip(), () =>
      clearResolvedMergeNoBaseForTest(env, BOOK, "tq", FLAG_SINCE - 10, OURS_AND_AI_PAGE, FILE),
    );
    eq(cleared, 1, "only the row that actually cleared is counted");
    const logs = sqlite.prepare(`SELECT row_key FROM edit_log WHERE action = 'sync_clear_review'`).all();
    eq(logs.map((l) => l.row_key), ["cl01"], "…and only it gets an audit row — no phantom audit for the lost race");
  }

  // 1c. A backlog larger than CLEAR_PAIR_BATCH (issue #705). Each clear travels
  //     as TWO statements (the UPDATE and its paired audit INSERT), so the slice
  //     must be half of WRITE_BATCH (45), not WRITE_BATCH itself — a 90-row
  //     slice would build a 180-statement batch, over D1's 100-per-batch cap,
  //     which throws and drops the whole slice (the flags stay standing). The
  //     node:sqlite harness does not enforce the cap, so assert the batch size
  //     directly: 60 clears must span >1 batch and no batch may exceed 100.
  {
    const { sqlite, env } = freshEnv();
    seedFlagged(sqlite, 60);
    const realBatch = env.DB.batch.bind(env.DB);
    let maxBatchStmts = 0;
    let batchCount = 0;
    env.DB.batch = async (stmts) => {
      maxBatchStmts = Math.max(maxBatchStmts, stmts.length);
      batchCount++;
      return realBatch(stmts);
    };
    const cleared = await withFetch(sameTip(), () =>
      clearResolvedMergeNoBaseForTest(env, BOOK, "tq", FLAG_SINCE - 10, OURS_AND_AI_PAGE, FILE),
    );
    eq(cleared, 60, "all 60 flags are retired across multiple slices");
    eq(batchCount > 1, true, "…the clear spanned more than one batch");
    eq(maxBatchStmts <= 100, true, "…and no batch exceeded D1's 100-statement cap");
    const standing = sqlite.prepare(`SELECT COUNT(*) AS n FROM tq_rows WHERE review_kind IS NOT NULL`).all()[0];
    eq(standing.n, 0, "no flag is left standing");
    const logs = sqlite.prepare(`SELECT COUNT(*) AS n FROM edit_log WHERE action = 'sync_clear_review'`).all()[0];
    eq(logs.n, 60, "…and every clear wrote its own audit row");
  }

  // 2. A human commit in the same window -> nothing is cleared. This is the
  //    guard that keeps the auto-clear from erasing a real warning.
  {
    const { sqlite, env } = freshEnv();
    seedFlagged(sqlite);
    const cleared = await clearResolvedMergeNoBaseForTest(env, BOOK, "tq", FLAG_SINCE - 10, HUMAN_PAGE, FILE);
    eq(cleared, 0, "a human commit in the window blocks the clear");
    const rows = sqlite.prepare(`SELECT review_kind FROM tq_rows`).all();
    eq(rows.map((r) => r.review_kind), ["merge_no_base", "merge_no_base"], "…the flags stand");
  }

  // 3. An INCOMPLETE walk -> nothing is cleared, whatever it did or did not see.
  {
    const { sqlite, env } = freshEnv();
    seedFlagged(sqlite);
    const cleared = await clearResolvedMergeNoBaseForTest(
      env, BOOK, "tq", FLAG_SINCE - 10,
      { commits: OURS_AND_AI_PAGE.commits, incomplete: true, incompleteReason: "page_cap" },
      FILE,
    );
    eq(cleared, 0, "'we could not read the history' is not 'no human touched it'");
  }

  // 4. The run's own walk starts AFTER the window the flag was raised over, so
  //    it cannot see a human commit sitting between the two. The clear must
  //    extend the walk rather than clear on evidence it does not have — and
  //    when that extended walk cannot be completed, nothing is cleared.
  {
    const { sqlite, env } = freshEnv();
    seedFlagged(sqlite);
    const realFetch = globalThis.fetch;
    let extended = 0;
    globalThis.fetch = async () => {
      extended++;
      throw new Error("network down");
    };
    try {
      const cleared = await clearResolvedMergeNoBaseForTest(env, BOOK, "tq", FLAG_SINCE + 5000, OURS_AND_AI_PAGE, FILE);
      eq(extended > 0, true, "an uncovered window forces a fresh walk instead of reusing the run's");
      eq(cleared, 0, "…and a walk that could not complete clears nothing");
    } finally {
      globalThis.fetch = realFetch;
    }
    const rows = sqlite.prepare(`SELECT review_kind FROM tq_rows`).all();
    eq(rows.map((r) => r.review_kind), ["merge_no_base", "merge_no_base"], "…the flags stand");
  }

  // 4b. THE REASON the window comes from the flag and not from the row: a
  //     reorder drag (rows.ts's non-versioning fast path) moves updated_at and
  //     leaves review_kind standing, so a June flag can carry an August
  //     timestamp. Here the run's walk covers everything since well after
  //     flag_since but well before updated_at — a window derived from
  //     updated_at would call that covered and clear on evidence that never
  //     included the flag's own range.
  {
    const { sqlite, env } = freshEnv();
    seedFlagged(sqlite);
    const realFetch = globalThis.fetch;
    let extended = 0;
    globalThis.fetch = async () => { extended++; throw new Error("network down"); };
    try {
      const cleared = await clearResolvedMergeNoBaseForTest(env, BOOK, "tq", MINT_AT + 86400, OURS_AND_AI_PAGE, FILE);
      eq(extended > 0, true, "a walk starting after flag_since is extended, however recent the row's updated_at");
      eq(cleared, 0, "…and nothing is cleared on the un-extended evidence");
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  // 4c. A flag carrying NO recorded window — every flag minted before #653,
  //     including the 79 standing in prod — is NOT cleared. Its range is
  //     unknown, and an absent measurement may not be laundered into a clean
  //     one. Those clear by hand instead.
  {
    const { sqlite, env } = freshEnv();
    seedFlagged(sqlite, 2, { snapshot: JSON.stringify({ question: "master q" }) });
    const realFetch = globalThis.fetch;
    let called = 0;
    globalThis.fetch = async () => { called++; throw new Error("should not be called"); };
    try {
      const cleared = await clearResolvedMergeNoBaseForTest(env, BOOK, "tq", FLAG_SINCE - 10, OURS_AND_AI_PAGE, FILE);
      eq(cleared, 0, "a flag with no recorded window is left alone");
      eq(called, 0, "…and no walk is spent on it");
    } finally {
      globalThis.fetch = realFetch;
    }
    const rows = sqlite.prepare(`SELECT review_kind FROM tq_rows`).all();
    eq(rows.map((r) => r.review_kind), ["merge_no_base", "merge_no_base"], "…the flags stand");
  }

  // 4c2. A window-less flag must not RIDE ALONG on a neighbour's window. With
  //      one clearable flag in the same book, the walk happens anyway — and a
  //      legacy flag swept up by it would be cleared on evidence covering a
  //      range that has nothing to do with it.
  {
    const { sqlite, env } = freshEnv();
    seedFlagged(sqlite, 1); // cl00: carries _meta.flag_since
    sqlite
      .prepare(
        `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, version, updated_by,
                              updated_at, review_kind, review_reason, review_master_json)
         VALUES ('lg01', ?, 3, 9, '3:9', 'app question', 'r', 4, 1, ?, 'merge_no_base', 'raised before #653', '{"question":"master q"}')`,
      )
      .run(BOOK, MINT_AT);
    const cleared = await withFetch(sameTip(), () =>
      clearResolvedMergeNoBaseForTest(env, BOOK, "tq", FLAG_SINCE - 10, OURS_AND_AI_PAGE, FILE),
    );
    eq(cleared, 1, "only the flag that carries its own window is retired");
    const rows = sqlite.prepare(`SELECT id, review_kind FROM tq_rows ORDER BY id`).all();
    eq(rows.map((r) => r.review_kind), [null, "merge_no_base"], "…the legacy flag stands, it did not ride along");
  }

  // 4d. A snapshot whose flag_since is not a usable number is the same absence
  //     — never a Number()-coerced 0, which would read as "walk from the epoch",
  //     the most permissive window there is.
  {
    const { sqlite, env } = freshEnv();
    seedFlagged(sqlite, 1, { snapshot: JSON.stringify({ _meta: { flag_since: null } }) });
    const cleared = await clearResolvedMergeNoBaseForTest(env, BOOK, "tq", FLAG_SINCE - 10, OURS_AND_AI_PAGE, FILE);
    eq(cleared, 0, "an explicit null window is absent, not epoch 0");
  }

  // 4e. A window older than the 30-day bound is not walked at all. flag_since
  //     is frozen while master_confirmed_at advances, so an unclearable flag's
  //     window widens by a day every day — and a widening walk eventually
  //     outgrows the page budget, goes permanently `page_cap`, and pays five
  //     Gitea fetches a night forever for an answer it can never reach.
  {
    const { sqlite, env } = freshEnv();
    seedFlagged(sqlite, 2, {
      snapshot: JSON.stringify({ question: "master q", _meta: { flag_since: NOW - 45 * 86400 } }),
    });
    const realFetch = globalThis.fetch;
    let called = 0;
    globalThis.fetch = async () => { called++; throw new Error("should not be called"); };
    try {
      const cleared = await clearResolvedMergeNoBaseForTest(env, BOOK, "tq", NOW, OURS_AND_AI_PAGE, FILE);
      eq(cleared, 0, "a window past the bound clears nothing");
      eq(called, 0, "…and costs no Gitea fetch — it is left to the dismiss path");
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  // 4f. A BLOCKED attempt is memoized against master's tip sha, so the same
  //     unanswerable question is not re-bought every night for an unchanged
  //     file. This is the other half of "self-extinguishing".
  {
    const { sqlite, env } = freshEnv();
    seedFlagged(sqlite, 2);
    const first = await clearResolvedMergeNoBaseForTest(env, BOOK, "tq", FLAG_SINCE - 10, HUMAN_PAGE, FILE, "tip1");
    eq(first, 0, "the human commit blocks the clear");
    const memo = sqlite.prepare(`SELECT review_master_json FROM tq_rows ORDER BY id`).all();
    eq(
      memo.map((r) => parseSnap(r.review_master_json)._meta?.clear_blocked_sha),
      ["tip1", "tip1"],
      "…and the blocked attempt is recorded against the sha it was measured at",
    );
    eq(
      memo.map((r) => parseSnap(r.review_master_json).question),
      ["master q", "master q"],
      "…without disturbing the Door43 values the snapshot exists to hold",
    );

    // Same master tip on the next run: nothing walkable, so not one fetch.
    const realFetch = globalThis.fetch;
    let called = 0;
    globalThis.fetch = async () => { called++; throw new Error("should not be called"); };
    try {
      const second = await clearResolvedMergeNoBaseForTest(env, BOOK, "tq", NOW, HUMAN_PAGE, FILE, "tip1");
      eq(second, 0, "still nothing cleared");
      eq(called, 0, "…and the memo means the re-walk is never paid for again");
    } finally {
      globalThis.fetch = realFetch;
    }

    // Master moves: the memo no longer applies and the question is asked again.
    const third = await withFetch(sameTip(), () =>
      clearResolvedMergeNoBaseForTest(env, BOOK, "tq", FLAG_SINCE - 10, OURS_AND_AI_PAGE, FILE, "tip2"),
    );
    eq(third, 2, "a new master tip re-opens the question, and the clean walk clears both");
  }

  // 5. Nothing flagged -> no walk, no write, no cost. This is what makes the
  //    feature self-extinguishing rather than a nightly Gitea walk forever.
  {
    const { sqlite, env } = freshEnv();
    sqlite
      .prepare(
        `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, review_kind)
         VALUES ('ok01', ?, 3, 1, '3:1', 'q', 'r', NULL)`,
      )
      .run(BOOK);
    const realFetch = globalThis.fetch;
    let called = 0;
    globalThis.fetch = async () => { called++; throw new Error("should not be called"); };
    try {
      const cleared = await clearResolvedMergeNoBaseForTest(env, BOOK, "tq", MINT_AT + 5000, OURS_AND_AI_PAGE, FILE);
      eq(cleared, 0, "nothing to clear");
      eq(called, 0, "…and not one Gitea fetch was spent finding that out");
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  // 6. A STRONGER flag is not collateral damage. The id list is built from a
  //    'merge_no_base' SELECT, so the statement's own re-assertion of that
  //    predicate is a RACE guard (a flag raised between the SELECT and the
  //    batch) and is not reachable from a single-process test — this case pins
  //    the selection instead, which is the half a test CAN observe.
  {
    const { sqlite, env } = freshEnv();
    seedFlagged(sqlite, 2);
    sqlite.prepare(`UPDATE tq_rows SET review_kind = 'merge_conflict' WHERE id = 'cl00'`).run();
    const cleared = await withFetch(sameTip(), () =>
      clearResolvedMergeNoBaseForTest(env, BOOK, "tq", FLAG_SINCE - 10, OURS_AND_AI_PAGE, FILE),
    );
    eq(cleared, 1, "only the merge_no_base row is retired");
    const rows = sqlite.prepare(`SELECT id, review_kind FROM tq_rows ORDER BY id`).all();
    eq(rows.map((r) => r.review_kind), ["merge_conflict", null], "…an unacknowledged merge_conflict stands");
  }

  // 7. Issue #861: a ledger-sourced walk (repo-scoped Gitea history) whose
  //    newest relevant commit is one of OUR OWN nightly export merges — the
  //    common case, since we export nightly — must not spuriously abort.
  //    `readLedgerMasterLineage` narrows repo-scoped history to one path, but
  //    the commits it returns can still be Gitea MERGE-WRAPPER commits
  //    (classifyForLedger's own doc comment: `Merge pull request 'bible-editor:
  //    …' from … into master`), which Gitea's PATH-scoped history (what
  //    listMasterCommitsSince fetches) never shows at all (masterLineage.ts
  //    note 4). Two bugs compounded here, both fixed together: (1) the
  //    human-commit check re-derived `kind` from the wrapper subject alone via
  //    classifyMasterCommit, which OURS_PREFIX never matches, misreading our
  //    own merge as human; (2) the pre-write tip recheck compared that same
  //    merge sha against path-scoped history's answer for the same window,
  //    which — once (1) is fixed — never carries the merge sha at all.
  {
    const MERGE_SHA = "22d652732b18";
    // The exact production shape classifyForLedger documents: a Gitea merge
    // commit wrapping our own export's PR title. Already correctly classified
    // `ours` by the ledger at poll time (masterLineageLedger.ts's
    // classifyStored reads dcs_commits.classification, never reclassifying) —
    // this fixture models that stored, already-correct shape.
    const LEDGER_MERGE_COMMIT = {
      sha: MERGE_SHA,
      message: "Merge pull request 'bible-editor: 1CH tq -> master (#7001)' from 1CH-tq-be into master",
      authorEmail: "someone@example.com",
      authorName: "Someone",
      date: "2026-08-28T00:00:00Z",
      kind: "ours",
      reason: "merge_of_bible_editor_export",
    };
    const LEDGER_PAGE = { commits: [LEDGER_MERGE_COMMIT], incomplete: false, incompleteReason: "" };
    // A Gitea double that answers the repo-head probe (no `&path=` — see
    // repoHeadCommitSha) with a given sha, and every PATH-scoped call (every
    // other request this function makes, which all carry `&path=`) with an
    // EMPTY page — modeling Gitea's own path-history simplification dropping
    // the merge commit from that scope entirely.
    const gitea = (repoHeadSha) => async (url) => {
      if (String(url).includes("&path=")) return giteaPage([])();
      return giteaPage([{ ...LEDGER_MERGE_COMMIT, sha: repoHeadSha }])();
    };

    // 7a. Without passing ledgerRepoHead (the pre-#861 call shape), the same
    //     ledger page spuriously blocks: classifyMasterCommit alone misreads
    //     the wrapper subject as human.
    {
      const { sqlite, env } = freshEnv();
      seedFlagged(sqlite);
      const cleared = await withFetch(gitea(MERGE_SHA), () =>
        clearResolvedMergeNoBaseForTest(env, BOOK, "tq", FLAG_SINCE - 10, LEDGER_PAGE, FILE, MERGE_SHA),
      );
      eq(cleared, 0, "pre-#861 call shape: ledger page misread as a human commit, clear blocked");
    }

    // 7b. With ledgerRepoHead, both fixes apply: the merge is recognized as
    //     `ours` (no reclassification) and the recheck re-probes the repo head
    //     instead of path-scoped history — so the flag clears.
    {
      const { sqlite, env } = freshEnv();
      seedFlagged(sqlite);
      const cleared = await withFetch(gitea(MERGE_SHA), () =>
        clearResolvedMergeNoBaseForTest(env, BOOK, "tq", FLAG_SINCE - 10, LEDGER_PAGE, FILE, MERGE_SHA, null, MERGE_SHA),
      );
      eq(cleared, 2, "both flags retired: the ledger-sourced merge clears against a repo-head recheck");
    }

    // 7c. A GENUINE master move since the ledger read is still caught: the
    //     repo-head probe now answers with a different sha.
    {
      const { sqlite, env } = freshEnv();
      seedFlagged(sqlite);
      const cleared = await withFetch(gitea("newsha000000"), () =>
        clearResolvedMergeNoBaseForTest(env, BOOK, "tq", FLAG_SINCE - 10, LEDGER_PAGE, FILE, MERGE_SHA, null, MERGE_SHA),
      );
      eq(cleared, 0, "a real repo-head move between the ledger read and the write still blocks the clear");
    }
  }
}

console.log("\n[issue #691: clearResolvedMergeNoBase consults the dcs_commits ledger before a live walk]");
{
  // Real schema, real tables: dcs_repo_polls / dcs_commits (migrations 0059 +
  // 0065) exactly as readLedgerMasterLineage reads them, and the real
  // clearResolvedMergeNoBase (via its *ForTest alias) — not a re-typed mock of
  // either.
  const NOW = Math.floor(Date.now() / 1000);
  const FILE = { repo: "en_tq", path: "tq_1CH.tsv" };
  const WINDOW_START = NOW - 5 * 86400;
  const REPO_HEAD = "ledgertip1";

  const seedLedgerPoll = (
    sqlite,
    { lastSha = REPO_HEAD, coverageSince = WINDOW_START - 86400, lastSuccessAt = NOW - 60 } = {},
  ) => {
    sqlite
      .prepare(
        `INSERT INTO dcs_repo_polls (repo, last_sha, last_committed_at, last_attempted_at, last_success_at,
                                      last_status, gap_since_sha, gap_at, coverage_since)
         VALUES (?, ?, ?, ?, ?, 'ok', NULL, NULL, ?)`,
      )
      .run(FILE.repo, lastSha, NOW, NOW, lastSuccessAt, coverageSince);
  };

  const seedLedgerCommit = (sqlite, { sha, committedAt, classification, message, authorEmail = "maintainer@example.com" }) => {
    sqlite
      .prepare(
        `INSERT INTO dcs_commits (repo, sha, parent_sha, author_name, author_email, committed_at, message,
                                   classification, classification_reason, files_json, seen_at)
         VALUES (?, ?, NULL, 'Someone', ?, ?, ?, ?, 'unrecognized', ?, ?)`,
      )
      .run(FILE.repo, sha, authorEmail, committedAt, message, classification, JSON.stringify([FILE.path]), NOW - 30);
  };

  const seedFlaggedRow = (sqlite, id) => {
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 100, 'translator')`).run();
    sqlite
      .prepare(
        `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, version, updated_by,
                              updated_at, review_kind, review_reason, review_master_json)
         VALUES (?, ?, 3, 1, '3:1', 'app question', 'r', 4, 1, ?, 'merge_no_base', 'some earlier reason', ?)`,
      )
      .run(
        id,
        BOOK,
        WINDOW_START + 100,
        JSON.stringify({ question: "master q", _meta: { flag_at: WINDOW_START + 100, flag_since: WINDOW_START } }),
      );
  };

  // A fetch stub that distinguishes repoHeadCommitSha's own probe (no `path=`
  // in its URL — it asks for the repo's live tip, not one file's history) from
  // an actual listMasterCommitsSince walk/probe/recheck (always `path=`).
  // `onWalk` fires only for the latter, so a test can prove whether a live
  // walk ever ran.
  const ledgerAwareFetch = (repoHeadSha, walkCommits, onWalk) => async (url) => {
    if (!String(url).includes("path=")) {
      return { ok: true, headers: { get: () => null }, json: async () => [{ sha: repoHeadSha }] };
    }
    if (onWalk) onWalk();
    return giteaPage(walkCommits)();
  };

  // (a) The ledger alone proves a human commit landed inside the window — a
  //     commit an AUTHOR-DATE-bounded walk would miss (its author date, if it
  //     had one modeled here, sits before WINDOW_START; what the ledger
  //     actually keys on, committer date via `committed_at`, sits after it —
  //     the shape a rebase or cherry-pick produces). The live-walk stub below
  //     would answer "clean" if it were ever asked, so a false clear can only
  //     mean the ledger path was skipped.
  {
    const { sqlite, env } = freshEnv();
    seedFlaggedRow(sqlite, "lg691a");
    seedLedgerPoll(sqlite);
    seedLedgerCommit(sqlite, {
      sha: "latehuman",
      committedAt: WINDOW_START + 3600,
      classification: "human",
      message: "Fixes a typo pushed late",
    });
    const realFetch = globalThis.fetch;
    let liveWalkCalled = 0;
    globalThis.fetch = ledgerAwareFetch(REPO_HEAD, OURS_AND_AI_PAGE.commits, () => liveWalkCalled++);
    let cleared;
    try {
      // walkStart/walked both null (no run walk to reuse, the sweep's own
      // shape) and an explicit masterSha so PASS B's tip probe is skipped —
      // isolating the walk-fetch branch this change touches.
      cleared = await clearResolvedMergeNoBaseForTest(env, BOOK, "tq", null, null, FILE, "someTip");
    } finally {
      globalThis.fetch = realFetch;
    }
    eq(cleared, 0, "a human commit the ledger alone proves in-window blocks the clear");
    eq(liveWalkCalled, 0, "…found via the ledger, never falling back to a live Gitea walk");
    const row = sqlite.prepare(`SELECT review_kind FROM tq_rows WHERE id = 'lg691a'`).all()[0];
    eq(row.review_kind, "merge_no_base", "…the flag stands");
  }

  // (b) The ledger is load-bearing both ways: proving zero human commits (only
  //     our own export in range) lets the clear proceed, entirely from the
  //     ledger's data — the pre-write tip recheck is the only live fetch this
  //     path still needs, and it must see the ledger's own newest commit held
  //     steady.
  {
    const { sqlite, env } = freshEnv();
    seedFlaggedRow(sqlite, "lg691b");
    seedLedgerPoll(sqlite);
    seedLedgerCommit(sqlite, {
      sha: "ourexport1",
      committedAt: WINDOW_START + 3600,
      classification: "ours",
      message: "bible-editor: 1CH tq → master (#1)",
      authorEmail: "someone@example.com",
    });
    const recheckCommit = [{
      sha: "ourexport1",
      message: "bible-editor: 1CH tq → master (#1)",
      authorEmail: "someone@example.com",
      authorName: "Someone",
      date: new Date((WINDOW_START + 3600) * 1000).toISOString(),
    }];
    const cleared = await withFetch(ledgerAwareFetch(REPO_HEAD, recheckCommit), () =>
      clearResolvedMergeNoBaseForTest(env, BOOK, "tq", null, null, FILE, "someTip"),
    );
    eq(cleared, 1, "a ledger showing zero human commits still lets the clear proceed");
  }

  // (c) No ledger poll recorded for this repo at all: falls back to the live
  //     walk exactly as #665 shipped it, unchanged by this addition.
  {
    const { sqlite, env } = freshEnv();
    seedFlaggedRow(sqlite, "lg691c");
    const cleared = await withFetch(ledgerAwareFetch(REPO_HEAD, OURS_AND_AI_PAGE.commits), () =>
      clearResolvedMergeNoBaseForTest(env, BOOK, "tq", null, null, FILE, "someTip"),
    );
    eq(cleared, 1, "no ledger poll recorded: falls back to the live walk, unchanged");
  }

  // (d) 2026-09-21 review finding: a ledger row is already classified by
  //     classifyForLedger (dcsCommitPoll.ts), which unwraps a Gitea merge-commit
  //     wrapper before deciding — repo-scoped ledger history is full of these
  //     (measured ~26%, classifyForLedger's own doc), and path-scoped Gitea
  //     history (what the live walk sees) mostly hides them. Blindly re-running
  //     the FULL-subject-only classifyMasterCommit on a ledger row throws that
  //     unwrap away: classifyForLedger's own doc example —
  //     `Merge pull request 'bible-editor: LAM ult → master' (#6555) from
  //     LAM-be into master` — is stored `ours`, but classifyMasterCommit alone
  //     (OURS_PREFIX is anchored at the subject's start, so a "Merge pull
  //     request '…'" envelope never matches it) reclassifies it `human`. A
  //     `human` verdict blocks the clear; `ours` does not — so this is a
  //     differential test, not just a classification check. Before this fix
  //     (trusting a ledger-sourced commit's own stored kind, later unified
  //     with #867's `ledgerSourcedWalk` plumbing) this cleared 0 (blocked); it
  //     must clear the flag.
  {
    const { sqlite, env } = freshEnv();
    seedFlaggedRow(sqlite, "lg691d");
    seedLedgerPoll(sqlite);
    seedLedgerCommit(sqlite, {
      sha: "mergewrap1",
      committedAt: WINDOW_START + 3600,
      classification: "ours",
      message: "Merge pull request 'bible-editor: LAM ult → master' (#6555) from LAM-be into master",
      authorEmail: "someone@example.com",
    });
    const recheckCommit = [{
      sha: "mergewrap1",
      message: "Merge pull request 'bible-editor: LAM ult → master' (#6555) from LAM-be into master",
      authorEmail: "someone@example.com",
      authorName: "Someone",
      date: new Date((WINDOW_START + 3600) * 1000).toISOString(),
    }];
    const cleared = await withFetch(ledgerAwareFetch(REPO_HEAD, recheckCommit), () =>
      clearResolvedMergeNoBaseForTest(env, BOOK, "tq", null, null, FILE, "someTip"),
    );
    eq(cleared, 1, "a merge-wrapper commit the ledger already classified `ours` is not re-derived as `human`");
  }

  // (e) A PLAIN late push (#691's residual): a human commit whose author AND
  //     committer dates sit a week before WINDOW_START, first seen by the
  //     poller (seen_at = NOW - 30) after the window opened. Neither date
  //     moved, so only the ledger's arrival stamp can place it in the window.
  //     Before readLedgerMasterLineage admitted rows on seen_at, the ledger
  //     answered "no human" and this cleared 1.
  {
    const { sqlite, env } = freshEnv();
    seedFlaggedRow(sqlite, "lg691e");
    seedLedgerPoll(sqlite, { coverageSince: WINDOW_START - 30 * 86400 });
    seedLedgerCommit(sqlite, {
      sha: "plainlate1",
      committedAt: WINDOW_START - 7 * 86400,
      classification: "human",
      message: "Hand fix committed locally, pushed a week later",
    });
    let liveWalkCalled = 0;
    const cleared = await withFetch(ledgerAwareFetch(REPO_HEAD, [], () => liveWalkCalled++), () =>
      clearResolvedMergeNoBaseForTest(env, BOOK, "tq", null, null, FILE, "someTip"),
    );
    eq(cleared, 0, "a plain late push first seen inside the window blocks the clear");
    eq(liveWalkCalled, 0, "...caught by the ledger's seen_at, with no live walk");
  }
}

console.log("\n[issue #672: a torn row (ref_raw ahead of its own stored chapter/verse) self-heals]");
{
  // The shape rows.ts's cross-chapter REF retype produces: ref_raw already
  // shows the new reference, but chapter/verse are stuck at the pre-edit
  // values (that PATCH path deliberately never writes chapter on a
  // cross-chapter move — see rows.ts). Master has since caught up (the export
  // publishes ref_raw verbatim), so its incoming row is internally consistent
  // at the NEW reference with otherwise-identical content — exactly the
  // post-export state issue #672 describes as "permanent and silent" before
  // this fix, because #657 keyed classifyTsvRefMove on ref_raw alone and
  // ref_raw already agrees on both sides.
  const { sqlite, env } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7007, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO tn_rows (id, book, chapter, verse, ref_raw, note, sort_order, updated_by, version)
       VALUES ('tn01', ?, 1, 5, '2:3', 'same note', 555, 7, 3)`,
    )
    .run(BOOK);
  const counts = await applyTsvRows(
    env, BOOK, "tn",
    [{ id: "tn01", idCoerced: false, refRaw: "2:3", chapter: 2, verse: 3, occurrence: null, tags: null, quote: null, note: "same note", support_reference: null }],
    null,
  );

  eq(counts.ref_healed, 1, "the torn row's chapter/verse are healed to match its own ref_raw");
  // The row is human-owned (updated_by set — the retype PATCH set it), so it
  // always takes the edited-candidate path, classified off its UNMUTATED
  // stored chapter/verse (never patched in memory ahead of classification).
  // Content otherwise converges with master, so nothing is adopted or
  // flagged — the heal is folded into what would otherwise have been an
  // empty write, so it takes the editedWrites success path rather than the
  // "nothing to write" skip (Codex re-review round 2 on PR #681: an earlier
  // version deferred this case, which the SHA-skip gate could leave torn
  // forever once master stopped moving).
  eq(counts.skipped_edited, 0, "NOT skipped — the heal IS the write, not a reason to skip one");
  eq(counts.skipped_noop, 0, "NOT a no-op either — classification runs off the unmutated, still-torn chapter/verse");

  const stored = sqlite.prepare(`SELECT chapter, verse, ref_raw, sort_order, version,
                                         last_change_action, last_change_source, last_change_actor
                                    FROM tn_rows WHERE id='tn01'`).all()[0];
  eq(stored.chapter, 2, "stored chapter now matches ref_raw's own chapter");
  eq(stored.verse, 3, "stored verse now matches ref_raw's own verse");
  eq(stored.ref_raw, "2:3", "ref_raw itself is untouched — only chapter/verse were corrected");
  eq(stored.sort_order, 555, "the in-app order is preserved, not reverted to master's file order (heal must not fight the reorder-preservation invariant)");
  eq(stored.version, 4, "version bumped by the heal write");
  // #686 provenance: a PURE heal must never read as a Door43 sync — nothing
  // Door43 held produced this correction.
  eq(stored.last_change_action, "ref_heal", "provenance action is the dedicated ref_heal, not sync_merge");
  eq(stored.last_change_source, "system", "…source is system, not dcs_sync");
  eq(stored.last_change_actor, null, "…and no Door43 commit author is credited for it");

  const log = sqlite.prepare(`SELECT action, source, payload_json FROM edit_log WHERE kind='tn' AND row_key='tn01'`).all();
  eq(log.length, 1, "exactly one edit_log entry — the heal, and nothing else (the row otherwise no-ops)");
  eq(log[0].action, "update", "logged as an update");
  const payload = JSON.parse(log[0].payload_json);
  eq(payload.chapter, 2, "…payload records the healed chapter");
  eq(payload.verse, 3, "…and verse");
}

console.log("\n[issue #672: the heal is independent of the row's content classification]");
{
  // Same tear, but this time content ALSO genuinely diverges from master and
  // there is no watermark (no ancestor) to attribute it. Nothing is adopted
  // (no ancestor to attribute the note difference against), so this is STILL
  // a pure heal write — D1's note stands, only chapter/verse move.
  const { sqlite, env } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7007, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO tn_rows (id, book, chapter, verse, ref_raw, note, updated_by, version)
       VALUES ('tn02', ?, 9, 9, '3:1', 'our note', 7, 5)`,
    )
    .run(BOOK);
  const counts = await applyTsvRows(
    env, BOOK, "tn",
    [{ id: "tn02", idCoerced: false, refRaw: "3:1", chapter: 3, verse: 1, occurrence: null, tags: null, quote: null, note: "their note", support_reference: null }],
    null,
  );

  eq(counts.ref_healed, 1, "still healed — the tear is unconditional, independent of what else diverges");
  eq(counts.skipped_edited, 0, "the heal write lands — nothing left to skip");

  const stored = sqlite.prepare(`SELECT chapter, verse, note, version FROM tn_rows WHERE id='tn02'`).all()[0];
  eq(stored.chapter, 3, "chapter healed to match ref_raw");
  eq(stored.verse, 1, "verse healed to match ref_raw");
  eq(stored.note, "our note", "the human's note is untouched — the heal never touches content, and nothing here adopted master's");
  eq(stored.version, 6, "version bumped exactly once, by the heal");

  const log = sqlite.prepare(`SELECT COUNT(*) AS n FROM edit_log WHERE kind='tn' AND row_key='tn02'`).all()[0];
  eq(log.n, 1, "only the heal's edit_log entry");
}

console.log("\n[issue #672: a torn row that ALSO adopts a genuine master field change heals in the SAME write]");
{
  // The convergence gap Codex re-review round 2 found: an earlier version of
  // this fix deferred the heal whenever the row had something else to write,
  // reasoning it would be revisited later — but a torn+adopting row can only
  // ever reach fate "edited" (never "update"/"update_ai", both of which
  // require isReimportableRow, and a torn row is always human-owned), so a
  // deferred heal had nothing else to land on, and the SHA-skip gate could
  // strand it. This pins the fix: the SAME write both adopts master's tags
  // (tn/tq have no tags UI, so master always wins there) AND heals the tear.
  const { sqlite, env } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7007, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO tn_rows (id, book, chapter, verse, ref_raw, note, tags, updated_by, version)
       VALUES ('tn04', ?, 1, 5, '2:3', 'same note', 'old-tag', 7, 3)`,
    )
    .run(BOOK);
  const counts = await applyTsvRows(
    env, BOOK, "tn",
    [{ id: "tn04", idCoerced: false, refRaw: "2:3", chapter: 2, verse: 3, occurrence: null, tags: "new-tag", quote: null, note: "same note", support_reference: null }],
    null,
  );

  eq(counts.ref_healed, 1, "healed in the same pass as the tags adoption — not deferred");
  eq(counts.merged_fields, 1, "the tags heuristic merge still fires independently");
  eq(counts.skipped_edited, 0, "nothing left to skip — one write did both jobs");

  const stored = sqlite.prepare(`SELECT chapter, verse, tags, version,
                                         last_change_action, last_change_source, last_change_actor
                                    FROM tn_rows WHERE id='tn04'`).all()[0];
  eq(stored.chapter, 2, "chapter healed");
  eq(stored.verse, 3, "verse healed");
  eq(stored.tags, "new-tag", "…and master's tags adopted, in the SAME write");
  eq(stored.version, 4, "exactly one version bump for both changes");
  // A MIXED write (adoption + heal) keeps the sync_merge stamp — the heal
  // rides along as a bonus correction, same as the heuristic tags merge does.
  eq(stored.last_change_action, "sync_merge", "a mixed write is NOT pureHeal — it keeps the sync_merge provenance");
  eq(stored.last_change_source, "dcs_sync", "…dcs_sync source, since master's tags genuinely were adopted");
}

console.log("\n[issue #672: an untorn row (ref_raw already agrees with its own chapter/verse) is left alone]");
{
  const { sqlite, env } = freshEnv();
  sqlite
    .prepare(
      `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, version)
       VALUES ('tq01', ?, 3, 1, '3:1', 'q', 'r', 3)`,
    )
    .run(BOOK);
  const counts = await applyTsvRows(
    env, BOOK, "tq",
    [{ id: "tq01", idCoerced: false, refRaw: "3:1", chapter: 3, verse: 1, occurrence: null, tags: null, quote: null, question: "q", response: "r" }],
    null,
  );
  eq(counts.ref_healed, 0, "nothing to heal — chapter/verse already match ref_raw");
  const stored = sqlite.prepare(`SELECT version FROM tq_rows WHERE id='tq01'`).all()[0];
  eq(stored.version, 3, "no spurious version bump");
}

// Wrap env.DB so the FIRST batch matching a PURE heal write's distinctive SQL
// shape (chapter/verse as the first two SET columns, nothing else) is
// preceded by an out-of-band write on the SAME row — exactly as a concurrent
// PATCH landing between applyTsvRows' initial `existing` read and this
// batched write would do. Same pattern as withReclaimRace above; drives a
// REAL CAS loss through the real function rather than hand-asserting what
// "should" happen.
function withHealRace(env, sqlite, table, id) {
  let fired = false;
  return {
    ...env,
    DB: {
      ...env.DB,
      async batch(stmts) {
        if (!fired && stmts.some((s) => s.sql.includes("chapter = ?1, verse = ?2, version = version + 1"))) {
          fired = true;
          sqlite
            .prepare(`UPDATE ${table} SET note = 'concurrent edit', version = version + 1 WHERE id = ?`)
            .run(id);
        }
        return env.DB.batch(stmts);
      },
    },
  };
}

console.log("\n[issue #672 (Codex review on PR #681): a concurrent PATCH landing before the heal batch is never clobbered]");
{
  // The exact hazard round 1 flagged: an EARLIER version of this fix
  // detected the tear up front and optimistically bumped an in-memory
  // `cur.version`, so if the heal's own write then lost its CAS to a
  // concurrent PATCH, a LATER write derived from that same stale `cur` could
  // coincidentally CAS-match the version the concurrent PATCH had advanced
  // to, silently overwriting it. This row has nothing else to write (content
  // already converged), so the fixed design's only write IS the heal itself
  // — proving the concurrent PATCH's content survives a lost heal CAS untouched.
  const { sqlite, env } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7007, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO tn_rows (id, book, chapter, verse, ref_raw, note, updated_by, version)
       VALUES ('tn03', ?, 1, 5, '2:3', 'original note', 7, 3)`,
    )
    .run(BOOK);
  const raced = withHealRace(env, sqlite, "tn_rows", "tn03");
  const counts = await applyTsvRows(
    raced, BOOK, "tn",
    [{ id: "tn03", idCoerced: false, refRaw: "2:3", chapter: 2, verse: 3, occurrence: null, tags: null, quote: null, note: "original note", support_reference: null }],
    null,
  );

  eq(counts.ref_healed, 0, "the heal LOST its version-CAS to the concurrent PATCH — must not count as healed");
  // Round 2 (Codex re-review): a lost heal must withhold the watermark, or a
  // book+resource whose master file stops moving could go permanently
  // un-retried by the SHA-skip gate — the same convergence hazard as
  // deferring, just reached through a lost race instead of a design choice.
  eq(counts.apply_incomplete, true, "a lost heal CAS withholds the watermark so tomorrow's run retries it");
  const stored = sqlite.prepare(`SELECT chapter, verse, note, version FROM tn_rows WHERE id='tn03'`).all()[0];
  eq(stored.chapter, 1, "chapter is STILL torn — the heal did not land this run (self-heals next run instead)");
  eq(stored.verse, 5, "verse is still torn too");
  eq(stored.note, "concurrent edit", "…and — the whole point — the concurrent PATCH's content survives, untouched by a phantom heal write");
  eq(stored.version, 4, "version reflects ONLY the concurrent PATCH's own bump, never a heal write layered on top of it");
}

console.log("\n[issue #672: a torn PROTECTED tn row is left torn, never healed, never withholds the watermark]");
{
  // Protection (trashed/preserve/hint) is baked into buildTsvEditedWriteStmt's
  // WHERE — a heal attempted there would 0-change EVERY run, not a transient
  // race, and (per the apply_incomplete handling above) would withhold this
  // resource's export watermark forever over a correction that can never
  // land. So the heal is skipped outright for a protected row instead.
  const { sqlite, env } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7007, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO tn_rows (id, book, chapter, verse, ref_raw, note, updated_by, version, preserve)
       VALUES ('tn05', ?, 1, 5, '2:3', 'same note', 7, 3, 1)`,
    )
    .run(BOOK);
  const counts = await applyTsvRows(
    env, BOOK, "tn",
    [{ id: "tn05", idCoerced: false, refRaw: "2:3", chapter: 2, verse: 3, occurrence: null, tags: null, quote: null, note: "same note", support_reference: null }],
    null,
  );
  eq(counts.ref_healed, 0, "a protected row is never healed — the WHERE predicate would 0-change it every run");
  eq(counts.apply_incomplete, false, "…and this is a standing block, not a race, so it must NOT withhold the watermark");
  eq(counts.skipped_edited, 1, "falls through to the ordinary skipped_edited a protected row always takes");
  const stored = sqlite.prepare(`SELECT chapter, verse FROM tn_rows WHERE id='tn05'`).all()[0];
  eq(stored.chapter, 1, "left exactly as torn as before — no partial correction attempted");
  eq(stored.verse, 5, "…same for verse");
}

console.log("\n[#683: the sweep reaches books no run visits, and pre-#653 flags get a derived window]");
{
  // Same relative-to-NOW discipline as the #653 block: the 30-day bound must be
  // exercised on purpose, never drifted into by the calendar.
  const NOW = Math.floor(Date.now() / 1000);
  const MINT_AT = NOW - 5 * 86400;
  // The watermark the mint run's OWN lineage walk was bounded by, persisted in
  // book_resource_syncs.master_lineage_confirmed_at — what a post-#653 mint
  // would have written into the snapshot as flag_since.
  const WATERMARK = MINT_AT - 6 * 86400;
  const FILE = { repo: "en_tq", path: "tq_1CH.tsv" };

  // A pre-#653 flag: review_master_json NULL, because migration 0057's column
  // did not exist when it was minted. `updated_at` is seeded LATER than the
  // mint on purpose — that is what a reorder drag or a preserve toggle leaves
  // behind (rows.ts:815 / :1244 / :1317), and it is why the derivation may not
  // key on it.
  const seedLegacy = (sqlite, ids, book = BOOK) => {
    for (const id of ids) {
      sqlite
        .prepare(
          `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, version, updated_at,
                                review_kind, review_reason, review_master_json)
           VALUES (?, ?, 3, 1, '3:1', 'app question', 'r', 4, ?, 'merge_no_base', 'raised before #653', NULL)`,
        )
        .run(id, book, MINT_AT + 3 * 86400);
    }
  };
  // The mint's own edit_log row — the immutable mint time the derivation is
  // proved against. Shape and payload match logEditStmt's (bookReimport.ts:2668):
  // action 'update', payload = the merge write object verbatim.
  const seedMintLog = (sqlite, ids, at = MINT_AT, book = BOOK) => {
    for (const id of ids) {
      sqlite
        .prepare(
          `INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at)
           VALUES ('tq', ?, ?, 'update', ?, ?)`,
        )
        .run(id, book, JSON.stringify({ review_kind: "merge_no_base", review_reason: "raised before #653" }), at);
    }
  };
  // The mint run's own persisted lineage. `confirmedAt: null` is the REAL prod
  // shape for the backlog (migration 0058 postdates those flags, and their pairs
  // were never revisited to fill it), which is what tier 2 exists for.
  const CLEAN_VERDICT = { incomplete: false, hasHumanCommit: false, mayHoldHumanEdit: false };
  const seedLineage = (
    sqlite,
    { confirmedAt = WATERMARK, computedAt = MINT_AT - 60, sha = "tipA", book = BOOK, verdict = CLEAN_VERDICT } = {},
  ) => {
    sqlite
      .prepare(
        `INSERT INTO book_resource_syncs (book, resource, source_sha, origin, master_lineage_confirmed_at,
                                          master_lineage_computed_at, master_lineage_sha, master_lineage_json)
         VALUES (?, 'tq', 'sha0', 'reimport', ?, ?, ?, ?)`,
      )
      .run(book, confirmedAt, computedAt, sha, verdict === null ? null : JSON.stringify(verdict));
  };

  // (a) THE STRUCTURAL BUG. The clear lives inside loadMasterLineage, which the
  //     nightly reaches only for a (book, resource) whose master file moved — so
  //     AMO and ECC, quiet since the runs that flagged them, were never revisited
  //     and their flags could not heal. The sweep finds them by asking which
  //     books still carry a flag, and clears on its own walk.
  {
    const { sqlite, env } = freshEnv();
    seedLegacy(sqlite, ["sw00", "sw01"]);
    seedMintLog(sqlite, ["sw00", "sw01"]);
    seedLineage(sqlite);
    const realFetch = globalThis.fetch;
    globalThis.fetch = giteaPage(OURS_AND_AI_PAGE.commits);
    let result;
    try {
      result = await sweepStaleMergeNoBase(env);
    } finally {
      globalThis.fetch = realFetch;
    }
    eq(result.cleared, 2, "a flagged book the run never visited is swept and cleared");
    eq(result.swept, 1, "…one (book, kind) pair held flags");
    const rows = sqlite.prepare(`SELECT review_kind, review_reason, version FROM tq_rows ORDER BY id`).all();
    eq(rows.map((r) => r.review_kind), [null, null], "…the flags are retired");
    eq(rows.map((r) => r.version), [4, 4], "…with no version bump, so an open editor's If-Match still holds");
    const logs = sqlite.prepare(`SELECT * FROM edit_log WHERE action = 'sync_clear_review' ORDER BY row_key`).all();
    eq(logs.length, 2, "one audit row per cleared flag, exactly as the visited path writes");
    const payload = JSON.parse(logs[0].payload_json);
    eq(payload.evidence.window_start, WATERMARK, "…over the mint run's own watermark, not the row's updated_at");
    eq(payload.evidence.human, 0, "…with the measurement that justified it");
    eq(payload.evidence.derived_windows, 2, "…and the audit says the window was derived, not carried by the flag");
    eq(payload.evidence.window_tier, "confirmed_at", "…naming which evidence tier supplied that window");
  }

  // (a2) TIER 2, and the shape the prod backlog is ACTUALLY in: measured
  //      read-only on 2026-09-01, all three stuck pairs (AMO tn, AMO tq, ECC tq)
  //      have master_lineage_confirmed_at NULL — migration 0058 added that
  //      column after they were flagged, and it only fills on a later visit,
  //      which is exactly what never happened. So tier 1 can never arrive for
  //      them. Tier 2 walks from master_lineage_computed_at instead, admitted by
  //      the mint run's own clean verdict covering everything older than it.
  {
    const { sqlite, env } = freshEnv();
    seedLegacy(sqlite, ["sw00"]);
    seedMintLog(sqlite, ["sw00"]);
    seedLineage(sqlite, { confirmedAt: null });
    const realFetch = globalThis.fetch;
    globalThis.fetch = giteaPage(OURS_AND_AI_PAGE.commits);
    let result;
    try {
      result = await sweepStaleMergeNoBase(env);
    } finally {
      globalThis.fetch = realFetch;
    }
    eq(result.cleared, 1, "a pre-0058 pair with no recorded watermark still clears on its own clean verdict");
    const payload = JSON.parse(
      sqlite.prepare(`SELECT payload_json FROM edit_log WHERE action = 'sync_clear_review'`).all()[0].payload_json,
    );
    eq(payload.evidence.window_tier, "computed_at_clean", "…and the audit names the weaker tier it rested on");
    eq(
      payload.evidence.window_start,
      MINT_AT - 60 - 86400,
      "…walking from a day BEFORE that verdict's stamp, so the seam between its fetch and its persist is covered",
    );
    eq(payload.evidence.window_tier, "computed_at_clean", "…and the tier is recorded per row");
  }

  // (a3) Tier 2 refuses every verdict that is not clean on all three axes. An
  //      incomplete walk, a human commit found, and "nobody looked"
  //      (mayHoldHumanEdit true) each leave the older half of the flag's range
  //      unmeasured — and the stored verdict is the ONLY thing covering that
  //      half, so a defect there is not recoverable by the fresh walk. A
  //      verdict missing a field, or absent entirely, is the same absence: never
  //      `!undefined` read as "measured false".
  for (const [label, verdict] of [
    ["a human commit was found", { incomplete: false, hasHumanCommit: true, mayHoldHumanEdit: true }],
    ["the walk was incomplete", { incomplete: true, hasHumanCommit: false, mayHoldHumanEdit: true }],
    ["nobody could rule a human out", { incomplete: false, hasHumanCommit: false, mayHoldHumanEdit: true }],
    ["a field is missing from the verdict", { incomplete: false, hasHumanCommit: false }],
    ["there is no stored verdict at all", null],
  ]) {
    const { sqlite, env } = freshEnv();
    seedLegacy(sqlite, ["sw00"]);
    seedMintLog(sqlite, ["sw00"]);
    seedLineage(sqlite, { confirmedAt: null, verdict });
    const realFetch = globalThis.fetch;
    let called = 0;
    // A walk that WOULD succeed, so an ablated verdict check shows up as a
    // false clear rather than as a wasted fetch.
    globalThis.fetch = async (...a) => { called++; return giteaPage(OURS_AND_AI_PAGE.commits)(...a); };
    try {
      const result = await sweepStaleMergeNoBase(env);
      eq(result.cleared, 0, `tier 2 refuses a verdict where ${label}`);
      eq(called, 0, `…and spends no walk on it (${label})`);
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  // (a4) Tier 2 is still bound by the SAME inequality as tier 1: a lineage
  //      computed after the mint is not the mint run's measurement, so its
  //      verdict says nothing about the flag's own range however clean it is.
  {
    const { sqlite, env } = freshEnv();
    seedLegacy(sqlite, ["sw00"]);
    seedMintLog(sqlite, ["sw00"]);
    seedLineage(sqlite, { confirmedAt: null, computedAt: MINT_AT + 60 });
    const realFetch = globalThis.fetch;
    let called = 0;
    globalThis.fetch = async (...a) => { called++; return giteaPage(OURS_AND_AI_PAGE.commits)(...a); };
    try {
      const result = await sweepStaleMergeNoBase(env);
      eq(result.cleared, 0, "a clean verdict computed AFTER the mint cannot supply the window either");
      eq(called, 0, "…and costs no Gitea fetch");
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  // (b) The derivation in isolation: a NULL-review_master_json flag inside the
  //     30-day bound clears on a complete, human-free walk.
  {
    const { sqlite, env } = freshEnv();
    seedLegacy(sqlite, ["sw00", "sw01"]);
    seedMintLog(sqlite, ["sw00", "sw01"]);
    const cleared = await withFetch(sameTip(), () =>
      clearResolvedMergeNoBaseForTest(
        env, BOOK, "tq", WATERMARK - 10, OURS_AND_AI_PAGE, FILE, "tipA",
        { windowStart: WATERMARK, computedAt: MINT_AT - 60, tier: "confirmed_at" },
      ),
    );
    eq(cleared, 2, "a pre-#653 flag with a derived window clears on complete human=0 evidence");
  }

  // (b2) …and WITHOUT a fallback it still does not, so the visited path's
  //      behavior is unchanged: only the sweep may derive a window.
  {
    const { sqlite, env } = freshEnv();
    seedLegacy(sqlite, ["sw00"]);
    seedMintLog(sqlite, ["sw00"]);
    const cleared = await withFetch(sameTip(), () =>
      clearResolvedMergeNoBaseForTest(env, BOOK, "tq", WATERMARK - 10, OURS_AND_AI_PAGE, FILE, "tipA"),
    );
    eq(cleared, 0, "no fallback offered means no window — #665's behavior, untouched");
  }

  // (c) THE INEQUALITY THE DERIVATION RESTS ON. A lineage computed AFTER the
  //     mint is not the mint's evidence: the watermark may have advanced past
  //     the flag's own, so a walk from it can miss the very commit the flag is
  //     about. Refused, and not one fetch spent on it.
  {
    const { sqlite, env } = freshEnv();
    seedLegacy(sqlite, ["sw00"]);
    seedMintLog(sqlite, ["sw00"]);
    seedLineage(sqlite, { computedAt: MINT_AT + 60 });
    const realFetch = globalThis.fetch;
    let called = 0;
    // A walk that WOULD succeed, so ablating the inequality shows up as a false
    // clear rather than merely as a wasted fetch.
    globalThis.fetch = async (...a) => { called++; return giteaPage(OURS_AND_AI_PAGE.commits)(...a); };
    try {
      const result = await sweepStaleMergeNoBase(env);
      eq(result.cleared, 0, "a lineage newer than the mint cannot supply the mint's window");
      eq(called, 0, "…and costs no Gitea fetch");
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  // (c2) No mint log — a lost log batch, or a mint older than edit_log's
  //      180-day retention — means no immutable mint time, so nothing can be
  //      proved and the flag keeps the dismiss path.
  {
    const { sqlite, env } = freshEnv();
    seedLegacy(sqlite, ["sw00"]);
    seedLineage(sqlite);
    const realFetch = globalThis.fetch;
    let called = 0;
    // Likewise a succeeding walk: without the mint record the flag must stand
    // even when the history is clean, because its range is unknown.
    globalThis.fetch = async (...a) => { called++; return giteaPage(OURS_AND_AI_PAGE.commits)(...a); };
    try {
      const result = await sweepStaleMergeNoBase(env);
      eq(result.cleared, 0, "no mint record means no window, exactly as before");
      eq(called, 0, "…and no walk is spent on it");
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  // (d) A human commit in the derived window blocks the clear, and the blocked
  //     attempt is MEMOIZED — on a row that has no snapshot to annotate, so the
  //     memo container is synthesized. Without that, the sweep would re-buy this
  //     same answer every night for exactly the flags it exists to serve.
  {
    const { sqlite, env } = freshEnv();
    seedLegacy(sqlite, ["sw00", "sw01"]);
    seedMintLog(sqlite, ["sw00", "sw01"]);
    seedLineage(sqlite);
    const realFetch = globalThis.fetch;
    let called = 0;
    globalThis.fetch = async (...a) => { called++; return giteaPage(HUMAN_PAGE.commits)(...a); };
    try {
      const first = await sweepStaleMergeNoBase(env);
      eq(first.cleared, 0, "a human commit in the derived window blocks the clear");
      eq(called > 0, true, "…the walk was actually paid for once");
      const memo = sqlite.prepare(`SELECT review_master_json FROM tq_rows ORDER BY id`).all();
      eq(
        memo.map((r) => parseSnap(r.review_master_json)._meta?.clear_blocked_sha),
        ["aaa1", "aaa1"],
        "…recorded against the tip the sweep PROBED, not the pair's frozen stored sha",
      );
      eq(
        memo.map((r) => Object.keys(parseSnap(r.review_master_json)).filter((k) => k !== "_meta").length),
        [0, 0],
        "…which invents no Door43 field values, because none were ever captured",
      );
      called = 0;
      const second = await sweepStaleMergeNoBase(env);
      eq(second.cleared, 0, "the next night still clears nothing");
      eq(called, 1, "…and costs ONE probe instead of the walk — the memo answered from master's unchanged tip");
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  // (d3) THE MEMO MUST SELF-INVALIDATE (Codex F3). Night one is blocked and
  //      memoizes. Night two, master has MOVED — so the memo is about a tip that
  //      no longer exists and must not suppress the re-walk. This is the case a
  //      stored-sha memo key gets wrong: an unvisited pair never refreshes
  //      master_lineage_sha, so the key would still match and the pair would
  //      stay skipped forever, however much Door43 changed.
  {
    const { sqlite, env } = freshEnv();
    seedLegacy(sqlite, ["sw00"]);
    seedMintLog(sqlite, ["sw00"]);
    seedLineage(sqlite);
    // Night one: a human commit in the window blocks it, memo keyed to aaa1.
    await withFetch(giteaPage(HUMAN_PAGE.commits), () => sweepStaleMergeNoBase(env));
    eq(
      parseSnap(sqlite.prepare(`SELECT review_master_json FROM tq_rows`).all()[0].review_master_json)._meta
        ?.clear_blocked_sha,
      "aaa1",
      "night one memoizes against the tip it probed",
    );
    // Night two: master's tip is new9 and the history is now clean.
    const movedOn = [
      { sha: "new9", message: "bible-editor: 1CH tq → master (#7002)", authorEmail: "someone@example.com", authorName: "Someone", date: "2026-08-31T00:00:00Z" },
      ...OURS_AND_AI_PAGE.commits,
    ];
    const second = await withFetch(giteaPage(movedOn), () => sweepStaleMergeNoBase(env));
    eq(second.cleared, 1, "a moved master tip re-opens the question instead of being skipped by a stale memo");
  }

  // (d2) An INCOMPLETE walk clears nothing either — "we could not read the
  //      history" is not "no human touched it" — and memoizes the same way.
  {
    const { sqlite, env } = freshEnv();
    seedLegacy(sqlite, ["sw00"]);
    seedMintLog(sqlite, ["sw00"]);
    seedLineage(sqlite);
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error("network down"); };
    try {
      const result = await sweepStaleMergeNoBase(env);
      eq(result.cleared, 0, "an incomplete walk clears no derived-window flag");
    } finally {
      globalThis.fetch = realFetch;
    }
    const row = sqlite.prepare(`SELECT review_kind, review_master_json FROM tq_rows`).all()[0];
    eq(row.review_kind, "merge_no_base", "…the flag stands");
    eq(
      parseSnap(row.review_master_json)._meta?.clear_blocked_sha ?? null,
      null,
      "…and nothing is memoized, because a night that could not read master's tip has no key to memoize against",
    );
  }

  // (e) The 30-day bound applies to a derived window exactly as it does to a
  //     recorded one: measured on the watermark, because that is the far end of
  //     the range a walk would have to cover.
  {
    const { sqlite, env } = freshEnv();
    seedLegacy(sqlite, ["sw00"]);
    seedMintLog(sqlite, ["sw00"]);
    seedLineage(sqlite, { confirmedAt: NOW - 45 * 86400 });
    const realFetch = globalThis.fetch;
    let called = 0;
    globalThis.fetch = async () => { called++; throw new Error("should not be called"); };
    try {
      const result = await sweepStaleMergeNoBase(env);
      eq(result.cleared, 0, "a pre-#653 flag whose window is past the bound is skipped");
      eq(called, 0, "…and costs no Gitea fetch — it is left to the dismiss path");
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  // (f) THE BUDGET CAP. The nightly has already died once on Cloudflare's
  //     subrequest limit, so one sweep hands at most NO_BASE_SWEEP_MAX_PAIRS
  //     (10) pairs to the clear however many books hold flags. Every book here
  //     is walkable, so the number of pairs that reached a walk is exactly the
  //     number of first-page fetches: one tip probe, one repo-head probe for
  //     the ledger attempt (#691 — it fails closed on "network down" and the
  //     walk falls back to live, same as before), and one live walk attempt.
  {
    const { sqlite, env } = freshEnv();
    const books = ["1CH", "2CH", "AMO", "DAN", "ECC", "EZK", "HAB", "HOS", "ISA", "JER", "JOB", "JOL", "JON", "LAM", "MIC"];
    for (const b of books) {
      seedLegacy(sqlite, [`sw_${b}`], b);
      seedMintLog(sqlite, [`sw_${b}`], MINT_AT, b);
      seedLineage(sqlite, { book: b });
    }
    const realFetch = globalThis.fetch;
    let called = 0;
    globalThis.fetch = async () => { called++; throw new Error("network down"); };
    try {
      const result = await sweepStaleMergeNoBase(env);
      eq(result.pairs, 15, "every flagged pair is found…");
      eq(result.swept, 10, "…but only the night's ration is handed to the clear");
      eq(
        called,
        30,
        "…so the Gitea budget is bounded too: one tip probe, one ledger repo-head probe, one walk per rationed pair",
      );
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  // (f2) THE ROTATION GUARANTEE, not just the cap. The offset advances by a
  //      whole CAP per day, so two consecutive nights cover every one of 15
  //      flagged pairs. Advancing by ONE pair per day (the first version) leaves
  //      the pair just past the cap waiting ~N-CAP nights — long enough to age
  //      past the 30-day walk bound before anything ever examines it. Driven by
  //      stubbing Date.now to two adjacent days, which is the only way to
  //      observe a per-day rotation inside one test run.
  {
    const books = ["1CH", "2CH", "AMO", "DAN", "ECC", "EZK", "HAB", "HOS", "ISA", "JER", "JOB", "JOL", "JON", "LAM", "MIC"];
    const day = Math.floor(Date.now() / 1000 / 86400);
    const touched = new Set();
    for (const d of [day, day + 1]) {
      const { sqlite, env } = freshEnv();
      for (const b of books) {
        seedLegacy(sqlite, [`sw_${b}`], b);
        seedMintLog(sqlite, [`sw_${b}`], MINT_AT, b);
        seedLineage(sqlite, { book: b });
      }
      const realNow = Date.now;
      // Mid-day on day `d`, so every seeded window stays inside the 30-day bound.
      Date.now = () => (d * 86400 + 3600) * 1000;
      try {
        // The URL names the file, which names the book — the observation channel
        // for "which pairs did this night actually examine".
        const result = await withFetch(
          async (url) => {
            const m = /tq_([A-Z0-9]+)\.tsv/.exec(String(url));
            if (m) touched.add(m[1]);
            throw new Error("network down");
          },
          () => sweepStaleMergeNoBase(env),
        );
        eq(result.swept, 10, `night ${d === day ? "one" : "two"} hands the clear exactly one ration`);
      } finally {
        Date.now = realNow;
      }
    }
    eq(
      [...touched].sort(),
      [...books].sort(),
      "…and two consecutive nights between them examine every flagged pair, so none can age out unexamined",
    );
  }

  // (g) THE WALK'S EVIDENCE MUST STILL HOLD AT THE WRITE (Codex P0). A human
  //     pushes to Door43 after the walk and before the D1 batch. Nothing in D1
  //     changed, so the UPDATE's own `review_kind = 'merge_no_base'` re-assertion
  //     cannot catch it, and the flag is not re-minted in the meantime (the mint
  //     is guarded on review_kind == null and this row still carries one) — so a
  //     stale clear would erase the only warning covering that edit, and the next
  //     export would write over it. The pre-write tip recheck is what stops that.
  {
    const { sqlite, env } = freshEnv();
    seedLegacy(sqlite, ["sw00", "sw01"]);
    seedMintLog(sqlite, ["sw00", "sw01"]);
    const moved = [
      { sha: "zzz9", message: "Fixes a typo in 1CH 3:2", authorEmail: "maintainer@example.com", authorName: "Maintainer", date: "2026-08-30T00:00:00Z" },
      ...OURS_AND_AI_PAGE.commits,
    ];
    const cleared = await withFetch(giteaPage(moved), () =>
      clearResolvedMergeNoBaseForTest(
        env, BOOK, "tq", WATERMARK - 10, OURS_AND_AI_PAGE, FILE, "tipA",
        { windowStart: WATERMARK, computedAt: MINT_AT - 60, tier: "confirmed_at" },
      ),
    );
    eq(cleared, 0, "master moving between the walk and the write abandons the clear");
    const rows = sqlite.prepare(`SELECT review_kind, review_master_json FROM tq_rows ORDER BY id`).all();
    eq(rows.map((r) => r.review_kind), ["merge_no_base", "merge_no_base"], "…the flags stand");
    eq(
      rows.map((r) => parseSnap(r.review_master_json)._meta?.clear_blocked_sha ?? null),
      [null, null],
      "…and nothing is memoized: a tip that just moved is the opposite of 'the answer cannot have changed'",
    );
  }

  // (g2) An unreadable recheck fails the same way. "We could not confirm master
  //      is where the walk left it" is not "it is" — the same fail-safe the
  //      incomplete-walk branch already applies.
  {
    const { sqlite, env } = freshEnv();
    seedLegacy(sqlite, ["sw00"]);
    seedMintLog(sqlite, ["sw00"]);
    const cleared = await withFetch(async () => { throw new Error("network down"); }, () =>
      clearResolvedMergeNoBaseForTest(
        env, BOOK, "tq", WATERMARK - 10, OURS_AND_AI_PAGE, FILE, "tipA",
        { windowStart: WATERMARK, computedAt: MINT_AT - 60, tier: "confirmed_at" },
      ),
    );
    eq(cleared, 0, "a tip that cannot be re-read abandons the clear");
    eq(
      sqlite.prepare(`SELECT review_kind FROM tq_rows`).all()[0].review_kind,
      "merge_no_base",
      "…the flag stands",
    );
  }

  // (g3) The unreadable-recheck branch carries its own weight only when the
  //      walk's tip is ITSELF null — a legitimate "nothing has touched this file
  //      since the window" walk. Then a failed recheck also reads as null, the
  //      tips compare equal, and without this branch the clear would proceed on
  //      a recheck that never happened. (When the walk has a tip, the moved-tip
  //      comparison already catches a failed recheck, so this case is what makes
  //      the guard non-redundant.)
  {
    const { sqlite, env } = freshEnv();
    seedLegacy(sqlite, ["sw00"]);
    seedMintLog(sqlite, ["sw00"]);
    const emptyWalk = { commits: [], incomplete: false, incompleteReason: "" };
    const cleared = await withFetch(async () => { throw new Error("network down"); }, () =>
      clearResolvedMergeNoBaseForTest(
        env, BOOK, "tq", WATERMARK - 10, emptyWalk, FILE, "tipA",
        { windowStart: WATERMARK, computedAt: MINT_AT - 60, tier: "confirmed_at" },
      ),
    );
    eq(cleared, 0, "a tipless walk plus an unreadable recheck clears nothing — absence of evidence is not evidence");
    eq(
      sqlite.prepare(`SELECT review_kind FROM tq_rows`).all()[0].review_kind,
      "merge_no_base",
      "…the flag stands",
    );
  }

  // (h) EQUALITY IS A REFUSAL (Codex P1). Both stamps are unix seconds, so
  //     computed_at == mint_at is equally consistent with the mint run's own
  //     walk and with a LATER run that re-walked inside that same second — and
  //     only the second reading is unsafe. Refused in both tiers. The measured
  //     backlog clears the strict bar with 2-12 seconds of margin, so this costs
  //     nothing real.
  for (const [label, lineage] of [
    ["tier 1", { computedAt: MINT_AT }],
    ["tier 2", { confirmedAt: null, computedAt: MINT_AT }],
  ]) {
    const { sqlite, env } = freshEnv();
    seedLegacy(sqlite, ["sw00"]);
    seedMintLog(sqlite, ["sw00"], MINT_AT);
    seedLineage(sqlite, lineage);
    const result = await withFetch(sameTip(), () => sweepStaleMergeNoBase(env));
    eq(result.cleared, 0, `a lineage computed in the SAME SECOND as the mint is ambiguous, so ${label} refuses it`);
  }

  // (i2) A MIXED PAIR, which is what makes the audit's tier field per-row
  //      (Codex F5). One flag carries its own recorded window, one is pre-#653
  //      and gets a derived one; they clear in the same batch on the same walk.
  //      A single shared `window_tier` would tell a future incident reader that
  //      the row with a real snapshot rested on a derivation it never used, and
  //      `derived_windows` would over-count the same way.
  {
    const { sqlite, env } = freshEnv();
    // Its own window, in the snapshot, exactly as a post-#653 mint writes it.
    sqlite
      .prepare(
        `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, version, updated_at,
                              review_kind, review_reason, review_master_json)
         VALUES ('own0', ?, 3, 4, '3:4', 'app question', 'r', 4, ?, 'merge_no_base', 'raised after #653', ?)`,
      )
      .run(BOOK, MINT_AT, JSON.stringify({ question: "master q", _meta: { flag_at: MINT_AT, flag_since: WATERMARK } }));
    seedLegacy(sqlite, ["zz01"]); // pre-#653: no snapshot at all
    seedMintLog(sqlite, ["zz01"]);
    seedLineage(sqlite, { confirmedAt: null }); // tier 2, the real prod shape
    const result = await withFetch(sameTip(), () => sweepStaleMergeNoBase(env));
    eq(result.cleared, 2, "both flags clear on the one walk");
    const logs = sqlite
      .prepare(`SELECT row_key, payload_json FROM edit_log WHERE action = 'sync_clear_review' ORDER BY row_key`)
      .all();
    eq(
      logs.map((l) => JSON.parse(l.payload_json).evidence.window_tier),
      ["flag_since", "computed_at_clean"],
      "…and each audit row names the evidence THAT row's window actually came from",
    );
    eq(
      JSON.parse(logs[0].payload_json).evidence.derived_windows,
      1,
      "…with derived_windows counting only the row that needed a derivation",
    );
  }

  // (i3) `derived_windows` counts derivations USED, not derivations attempted
  //      (Codex F5). Two pre-#653 flags in one pair: one already memoized
  //      against the tip this run probes, so it is skipped before any walk; the
  //      other clears. Counting in the first pass — before the staleness and
  //      memo filters — would report two derivations where one row was never
  //      examined at all.
  {
    const { sqlite, env } = freshEnv();
    seedLegacy(sqlite, ["mm00", "mm01"]);
    seedMintLog(sqlite, ["mm00", "mm01"]);
    seedLineage(sqlite, { confirmedAt: null });
    // mm00 already carries a memo for aaa1, the tip the probe will return.
    sqlite
      .prepare(`UPDATE tq_rows SET review_master_json = ? WHERE id = 'mm00'`)
      .run(JSON.stringify({ _meta: { clear_blocked_sha: "aaa1" } }));
    const result = await withFetch(sameTip(), () => sweepStaleMergeNoBase(env));
    eq(result.cleared, 1, "the memoized flag is skipped; the other clears");
    const logs = sqlite
      .prepare(`SELECT row_key, payload_json FROM edit_log WHERE action = 'sync_clear_review'`)
      .all();
    eq(logs.map((l) => l.row_key), ["mm01"], "…and only the cleared row gets an audit row");
    eq(
      JSON.parse(logs[0].payload_json).evidence.derived_windows,
      1,
      "…with derived_windows counting the one derivation that was actually used",
    );
  }

  // (j) D1's BOUND-PARAM CAP on the mint lookup (Codex F2). The statement binds
  //     kind + book + one param per id, so a chunk of 100 ids is 102 params —
  //     over D1's limit of 100. In prod that throws, mintTimesFromEditLog
  //     returns an empty map, and the pair silently loses its derivation
  //     entirely. node:sqlite's own limit is ~32k, so the throw cannot be
  //     reproduced here; the bound-param COUNT is asserted instead, which is the
  //     property that has to hold. A book with more flags than one chunk also
  //     pins that chunking works at all.
  {
    const { sqlite, env } = freshEnv();
    const ids = Array.from({ length: 105 }, (_, i) => `bp${String(i).padStart(3, "0")}`);
    seedLegacy(sqlite, ids);
    seedMintLog(sqlite, ids);
    seedLineage(sqlite);
    const bindCounts = [];
    const realPrepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = (sql) => {
      const st = realPrepare(sql);
      if (sql.includes("MIN(created_at)")) {
        const realBind = st.bind.bind(st);
        st.bind = (...a) => {
          bindCounts.push(a.length);
          return realBind(...a);
        };
      }
      return st;
    };
    const result = await withFetch(sameTip(), () => sweepStaleMergeNoBase(env));
    eq(result.cleared, 105, "a book with more flags than one chunk still clears every one of them");
    eq(bindCounts.length, 2, "…the mint lookup is chunked rather than issued as one huge statement");
    eq(
      bindCounts.every((n) => n <= 100),
      true,
      `…and no chunk exceeds D1's 100-bound-param cap (largest was ${Math.max(...bindCounts)})`,
    );
  }

  // (i) Nothing flagged anywhere -> three indexed reads and no walk. The steady
  //     state this is designed for.
  {
    const { sqlite, env } = freshEnv();
    sqlite
      .prepare(
        `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, review_kind)
         VALUES ('ok01', ?, 3, 1, '3:1', 'q', 'r', NULL)`,
      )
      .run(BOOK);
    const realFetch = globalThis.fetch;
    let called = 0;
    globalThis.fetch = async () => { called++; throw new Error("should not be called"); };
    try {
      const result = await sweepStaleMergeNoBase(env);
      eq(result, { pairs: 0, swept: 0, cleared: 0 }, "no flags anywhere means nothing to sweep");
      eq(called, 0, "…and not one Gitea fetch was spent finding that out");
    } finally {
      globalThis.fetch = realFetch;
    }
  }
}

console.log("\n[#790 confirmed-render source: exact boundary, R2 first, full-blob fallback]");
{
  const { sqlite, env } = freshEnv();
  const SHA = "1234567890abcdef1234567890abcdef12345678";
  const KEY = "exports/run/1CH/ult/13-1CH.usfm";
  const USFM = "\\id 1CH\n\\usfm 3.0\n\n\\c 7\n\\p\n\\v 3 published ancestor\n";
  sqlite.prepare(
    `INSERT INTO book_resource_syncs
       (book, resource, source_sha, origin, master_confirmed_at, master_confirmed_edit_id,
        pushed_blob_sha, pushed_read_at, pushed_edit_id, pushed_r2_key)
     VALUES (?, 'ult', 'master', 'reimport', 500, 77, ?, 500, 77, ?)`,
  ).run(BOOK, SHA, KEY);
  let r2Reads = 0;
  env.BLOBS = {
    get: async (key) => {
      r2Reads++;
      return key === KEY ? { text: async () => USFM } : null;
    },
  };
  const fromR2 = await getMasterConfirmedAtForTest(env, BOOK, "ult", true);
  eq(fromR2.confirmedAt, 500, "confirmed time is returned");
  eq(fromR2.editId, 77, "confirmed edit boundary is returned");
  eq(JSON.stringify(JSON.parse(fromR2.confirmedVerseBases.get("7:3"))).includes("published ancestor"), true,
    "the exact confirmed R2 render is parsed into a verse ancestor");
  eq(r2Reads, 1, "R2 is preferred and read once");

  sqlite.prepare(`UPDATE book_resource_syncs SET master_confirmed_edit_id = 76 WHERE book = ? AND resource = 'ult'`).run(BOOK);
  const mismatch = await getMasterConfirmedAtForTest(env, BOOK, "ult", true);
  eq(mismatch.confirmedVerseBases, null, "a pushed/confirmed boundary mismatch refuses the artifact");
  eq(r2Reads, 1, "…without even reading R2");

  sqlite.prepare(
    `UPDATE book_resource_syncs SET master_confirmed_edit_id = 77, pushed_r2_key = 'missing' WHERE book = ? AND resource = 'ult'`,
  ).run(BOOK);
  const realFetch = globalThis.fetch;
  let blobUrl = "";
  globalThis.fetch = async (url) => {
    blobUrl = String(url);
    return { ok: true, json: async () => ({ encoding: "base64", content: btoa(USFM) }) };
  };
  try {
    const fromBlob = await getMasterConfirmedAtForTest(env, BOOK, "ult", true);
    eq(fromBlob.confirmedVerseBases.has("7:3"), true, "a missing R2 object falls back to the pushed git blob");
    eq(blobUrl.endsWith(`/git/blobs/${SHA}`), true, "the fallback requests the full 40-character blob id");
  } finally {
    globalThis.fetch = realFetch;
  }
}

console.log("\n[own-publish decline accounting: measured at the merge commit, real SQL, mocked Gitea]");
{
  // PROD SHAPE (JER tq, 2026-09-01/02): our nightly push merges at ~05:40Z, the
  // bp-assistant bot pushes a chapter on top in the evening, and the next
  // morning's byte comparison declines. The blind counter had reached 3 and raised
  // the "cannot tell them apart" banner. Here the same night is measured.
  const READ_AT = Date.parse("2026-09-01T05:31:00Z") / 1000;
  const PUSHED_EDIT_ID = 77;
  const PUSHED = "ba421e896eab0000000000000000000000000000";
  const OUR_MERGE = { sha: "22d652732b18", message: "bible-editor: JER tq → master (#859)", authorEmail: "b@x", authorName: "Benjamin Wright", date: "2026-09-01T05:38:03Z" };
  const BOT_PUSH = { sha: "863fbfa65119", message: "TQ: JER 10 [ju..7@api.bp-assistant]", authorEmail: "bot@bp-assistant", authorName: "BW Bot", date: "2026-09-01T23:49:46Z" };
  const FILE = { repo: "en_tq", path: `tq_${BOOK}.tsv` };
  const SOURCE = `own_publish_inert:${BOOK}:tq`;
  // The export's own record of the push: pushed_blob_sha/read_at and the PR it
  // opened for that render (pushed_pr_number, 0061), all on the sync row.
  const seedSync = (sqlite, declines, { prNumber = 859, prReadAt = READ_AT } = {}) => {
    sqlite
      .prepare(
        `INSERT INTO book_resource_syncs
           (book, resource, source_sha, origin, master_confirmed_at, master_confirmed_edit_id,
            pushed_blob_sha, pushed_read_at, pushed_edit_id, own_publish_declines,
            pushed_pr_number, pushed_pr_read_at)
         VALUES (?, 'tq', 'sha0', 'reimport', 1000, 11, ?, ?, ?, ?, ?, ?)`,
      )
      .run(BOOK, PUSHED, READ_AT, PUSHED_EDIT_ID, declines, prNumber, prNumber == null ? null : prReadAt);
    return { sourceSha: "sha0", syncedAt: null, pushedBlobSha: PUSHED, pushedReadAt: READ_AT, pushedEditId: PUSHED_EDIT_ID, declines };
  };
  const seedBanner = (sqlite) =>
    sqlite
      .prepare(`INSERT INTO system_alerts (username, severity, source, message) VALUES ('deferredreward', 'warning', ?, 'old blind banner')`)
      .run(SOURCE);
  const readState = (sqlite) => ({
    ...sqlite.prepare(
      `SELECT own_publish_declines AS declines, master_confirmed_at AS confirmedAt,
              master_confirmed_edit_id AS confirmedEditId, source_sha AS sourceSha, origin
         FROM book_resource_syncs WHERE book = ? AND resource = 'tq'`,
    ).get(BOOK),
              banners: sqlite.prepare(`SELECT message FROM system_alerts WHERE source = ? AND dismissed_at IS NULL AND resolved_at IS NULL`).all(SOURCE),
  });
  // A Gitea that serves the commit walk AND the merge commit's tree, counting each.
  const gitea = (commits, blobAtMerge) => {
    const calls = { commits: 0, trees: 0 };
    const fetchImpl = async (url) => {
      if (String(url).includes("/git/trees/")) {
        calls.trees++;
        return { ok: true, json: async () => ({ sha: OUR_MERGE.sha, truncated: false, tree: [{ path: FILE.path, type: "blob", sha: blobAtMerge }] }) };
      }
      calls.commits++;
      return giteaPage(commits)();
    };
    return { calls, fetchImpl };
  };
  const withGitea = async (g, fn) => {
    const real = globalThis.fetch;
    globalThis.fetch = g.fetchImpl;
    try {
      return await fn();
    } finally {
      globalThis.fetch = real;
    }
  };

  // (a) THE JER NIGHT, measured: the merge holds our exact bytes → preserved. The
  //     blind-era counter (3) resets and the standing banner comes down.
  {
    const { sqlite, env } = freshEnv();
    const sync = seedSync(sqlite, 3);
    // A translator PATCH interleaved after the export read. The watermark must
    // remain the pushed render's 77, never the current edit_log maximum (78).
    sqlite.prepare(
      `INSERT INTO edit_log (id, kind, row_key, book, action) VALUES (78, 'tq', 'late', ?, 'update')`,
    ).run(BOOK);
    seedBanner(sqlite);
    const g = gitea([BOT_PUSH, OUR_MERGE], PUSHED);
    await withGitea(g, () => accountOwnPublishDeclineForTest(env, BOOK, "tq", FILE, null, sync));
    const s = readState(sqlite);
    eq(s.declines, 0, "merge blob == pushed blob resets the counter (the bot's push explains tonight's mismatch)");
    eq(s.banners.length, 0, "…and the standing banner comes down");
    eq(s.confirmedAt, READ_AT, "complete human=0 lineage advances to the pushed render time");
    eq(s.confirmedEditId, PUSHED_EDIT_ID, "…using the captured pushed edit id, not a concurrent edit_log id");
    eq(s.sourceSha, "sha0", "…without claiming master's current tip was already synced");
    eq(s.origin, "reimport", "…or misreporting the source watermark's origin");
    eq(g.calls.commits, 1, "with no lineage walk to reuse, one commit walk from pushed_read_at was fetched");
    eq(g.calls.trees, 1, "…and one tree read at the merge commit");
  }

  // (a2) Missing certainty never advances: an incomplete walk and a complete
  //      walk containing a human commit both keep the old ancestor boundary.
  for (const [label, walked] of [
    ["incomplete", { commits: [BOT_PUSH, OUR_MERGE], incomplete: true, incompleteReason: "page_cap" }],
    ["human", {
      commits: [
        { sha: "human123", message: "proofreader edit", authorEmail: "editor@example.com", authorName: "Editor", date: "2026-09-01T23:55:00Z" },
        OUR_MERGE,
      ],
      incomplete: false,
      incompleteReason: "",
    }],
  ]) {
    const { sqlite, env } = freshEnv();
    const sync = seedSync(sqlite, 2);
    const g = gitea(walked.commits, PUSHED);
    const reason = await stampWithheldBy(() => withGitea(g, () => accountOwnPublishDeclineForTest(env, BOOK, "tq", FILE, walked, sync)));
    const s = readState(sqlite);
    eq(s.confirmedAt, 1000, `${label} lineage does not advance master_confirmed_at`);
    eq(s.confirmedEditId, 11, `${label} lineage does not advance master_confirmed_edit_id`);
    // #1349: the human commit sits after our merge, and this mock serves no
    // parent links (its commit lookup answers with the walk's list, which has
    // no `parents`), so its descent from our merge cannot be proven. That, and
    // only that, is why it withholds; the proven-descendant shape lives in the
    // #1349 block below.
    if (label === "human") eq(reason, "read_failed", "#1349: the human commit withholds because its descent is unproven");
  }

  // (a3) #1058: the stamp is only accepted for a merge at or before the commit
  //      the caller's file was fetched at. The prod shape (file head = the bot
  //      push on top of our merge, or our merge itself) still stamps, so the
  //      gate does not starve the nightly; a file fetched before our merge
  //      landed, or an unknown fetch sha, withholds it. The verdict itself
  //      (counter reset, banner down) is unaffected either way.
  for (const [label, pinned, walkedCommits, stamps] of [
    ["file head is the bot push after our merge", BOT_PUSH.sha, [BOT_PUSH, OUR_MERGE], true],
    ["file head is our merge", OUR_MERGE.sha, [OUR_MERGE], true],
    ["our merge landed after the file was fetched", "a1".repeat(6), [OUR_MERGE, { ...BOT_PUSH, sha: "a1".repeat(6), date: "2026-09-01T05:00:00Z" }], false],
    ["fetched sha is not in the walk", "ffffffffffff", [BOT_PUSH, OUR_MERGE], false],
    ["fetched sha unknown", null, [BOT_PUSH, OUR_MERGE], false],
  ]) {
    const { sqlite, env } = freshEnv();
    const sync = seedSync(sqlite, 2);
    const g = gitea(walkedCommits, PUSHED);
    const walked = { commits: walkedCommits, incomplete: false, incompleteReason: "" };
    await withGitea(g, () => accountOwnPublishDeclineForTest(env, BOOK, "tq", FILE, walked, sync, Date.now(), pinned));
    const s = readState(sqlite);
    eq(s.declines, 0, `#1058 ${label}: the preserved verdict still resets the counter`);
    eq(
      { confirmedAt: s.confirmedAt, confirmedEditId: s.confirmedEditId },
      stamps ? { confirmedAt: READ_AT, confirmedEditId: PUSHED_EDIT_ID } : { confirmedAt: 1000, confirmedEditId: 11 },
      `#1058 ${label}: ${stamps ? "#658 stamps the pushed render" : "#658 stamp withheld"}`,
    );
  }

  // (b) The same night with the lineage walk handed in: no second commit fetch.
  {
    const { sqlite, env } = freshEnv();
    const sync = seedSync(sqlite, 2);
    const g = gitea([BOT_PUSH, OUR_MERGE], PUSHED);
    const walked = { commits: [BOT_PUSH, OUR_MERGE], incomplete: false, incompleteReason: "" };
    await withGitea(g, () => accountOwnPublishDeclineForTest(env, BOOK, "tq", FILE, walked, sync));
    eq(readState(sqlite).declines, 0, "a reused walk reaches the same verdict");
    eq(g.calls.commits, 0, "…without a second commit fetch");
    eq(g.calls.trees, 1, "…paying only the tree read");
  }

  // (c) A REWRITE, under the bot's push: the merge commit holds other bytes. The
  //     counter climbs, and on crossing the threshold the banner names the measurement.
  {
    const { sqlite, env } = freshEnv();
    const sync = seedSync(sqlite, 2);
    const g = gitea([BOT_PUSH, OUR_MERGE], "0000deadbeef00000000000000000000deadbeef");
    await withGitea(g, () => accountOwnPublishDeclineForTest(env, BOOK, "tq", FILE, null, sync));
    const s = readState(sqlite);
    eq(s.declines, 3, "merge blob != pushed blob counts as a measured rewrite even with a bot push on top");
    eq(s.banners.length, 1, "…and crossing the threshold raises the banner");
    eq(s.banners[0].message.includes("holds blob 0000deadbeef"), true, "…which states the blob the merge holds");
    eq(s.banners[0].message.includes("we pushed blob ba421e896eab"), true, "…and the blob we pushed");
    eq(s.banners[0].message.includes("22d652732b18"), true, "…and the merge commit");
    eq(s.banners[0].message.includes("cannot tell them apart"), false, "…and never the old two-explanations text");

    // The SAME merge measured again — a retried step tonight, or a later night
    // with no new push — adds nothing (0061's own_publish_rewrite_sha).
    const sync2 = { ...sync, declines: 3 };
    await withGitea(gitea([BOT_PUSH, OUR_MERGE], "0000deadbeef00000000000000000000deadbeef"), () =>
      accountOwnPublishDeclineForTest(env, BOOK, "tq", FILE, null, sync2),
    );
    eq(readState(sqlite).declines, 3, "re-measuring the same rewritten merge does not count it twice");

    // A NEW export (#861) whose merge is also rewritten: counts, banner NOT re-raised.
    sqlite
      .prepare(
        `UPDATE book_resource_syncs SET pushed_pr_number = 861, pushed_read_at = ?1, pushed_pr_read_at = ?1
          WHERE book = ?2 AND resource = 'tq'`,
      )
      .run(READ_AT + 86000, BOOK);
    const MERGE_861 = { ...OUR_MERGE, sha: "5555aaaa6666", message: "bible-editor: JER tq → master (#861)", date: "2026-09-02T05:40:00Z" };
    await withGitea(gitea([MERGE_861, BOT_PUSH, OUR_MERGE], "1111deadbeef00000000000000000000deadbeef"), () =>
      accountOwnPublishDeclineForTest(env, BOOK, "tq", FILE, null, { ...sync, pushedReadAt: READ_AT + 86000, declines: 3 }),
    );
    const s2 = readState(sqlite);
    eq(s2.declines, 4, "a further rewritten merge (a different commit) keeps counting");
    eq(s2.banners.length, 1, "…without a second banner (raise on the crossing only)");
  }

  // (e) Two overlapping exports (Codex finding on PR #704): export A (#859) merged
  //     after export B's render was read, and B (#864) is still pending. By PR
  //     number this is pending — A's blob is never compared against B's push.
  {
    const { sqlite, env } = freshEnv();
    const sync = seedSync(sqlite, 2, { prNumber: 864 });
    const g = gitea([BOT_PUSH, OUR_MERGE], "0000deadbeef00000000000000000000deadbeef");
    await withGitea(g, () => accountOwnPublishDeclineForTest(env, BOOK, "tq", FILE, null, sync));
    eq(readState(sqlite).declines, 2, "another export's merge is not measured as ours → counter unchanged");
    eq(g.calls.trees, 0, "…and no tree read is spent on it");
  }

  // (f) The push has no PR on record (creation failed, or it predates 0061): nothing to look for.
  {
    const { sqlite, env } = freshEnv();
    const sync = seedSync(sqlite, 2, { prNumber: null });
    const g = gitea([BOT_PUSH, OUR_MERGE], "0000deadbeef00000000000000000000deadbeef");
    await withGitea(g, () => accountOwnPublishDeclineForTest(env, BOOK, "tq", FILE, null, sync));
    eq(readState(sqlite).declines, 2, "no PR recorded for this push → nothing to measure, counter unchanged");
    eq(g.calls.trees, 0, "…and no tree read is spent on it");
  }

  // (g) A STALE PR on the row (Codex verify, round 2): a newer render advanced
  //     pushed_read_at/pushed_blob_sha, its PR is not stamped yet (or never will
  //     be), and pushed_pr_number still names the PREVIOUS render's PR (#859),
  //     whose merge IS on master. Comparing that merge's blob against the new
  //     push would be a false rewrite; the read-time mismatch says "no PR for
  //     this render" instead.
  {
    const { sqlite, env } = freshEnv();
    const sync = seedSync(sqlite, 2, { prNumber: 859, prReadAt: READ_AT - 86400 });
    const g = gitea([BOT_PUSH, OUR_MERGE], "0000deadbeef00000000000000000000deadbeef");
    await withGitea(g, () => accountOwnPublishDeclineForTest(env, BOOK, "tq", FILE, null, sync));
    eq(readState(sqlite).declines, 2, "a PR stamped for an earlier render is not this push's PR → counter unchanged");
    eq(g.calls.trees, 0, "…and its merge's blob is never read");
  }

  // (h) The render moved between the comparison and the accounting (an export
  //     landed mid-run): the decline was about a render no longer on the row.
  {
    const { sqlite, env } = freshEnv();
    const sync = seedSync(sqlite, 2);
    sqlite
      .prepare(`UPDATE book_resource_syncs SET pushed_blob_sha = 'newer000', pushed_read_at = ? WHERE book = ? AND resource = 'tq'`)
      .run(READ_AT + 600, BOOK);
    const g = gitea([BOT_PUSH, OUR_MERGE], "0000deadbeef00000000000000000000deadbeef");
    await withGitea(g, () => accountOwnPublishDeclineForTest(env, BOOK, "tq", FILE, null, sync));
    eq(readState(sqlite).declines, 2, "a render that moved during the run is not attributed → counter unchanged");
    eq(g.calls.commits + g.calls.trees, 0, "…and nothing is fetched for it");
  }

  // (d) Unmeasured nights leave the counter alone, in both directions.
  {
    const { sqlite, env } = freshEnv();
    const sync = seedSync(sqlite, 2);
    seedBanner(sqlite);
    // Tonight's branch (#859) has not merged: only an earlier export's merge (#854) is on master.
    const older = { ...OUR_MERGE, sha: "0abeb26ff896", message: "bible-editor: JER tq → master (#854)", date: "2026-08-31T05:36:55Z" };
    const g1 = gitea([older], PUSHED);
    await withGitea(g1, () => accountOwnPublishDeclineForTest(env, BOOK, "tq", FILE, null, sync));
    eq(readState(sqlite).declines, 2, "merge pending → counter unchanged");
    eq(g1.calls.trees, 0, "…and no tree read is spent on it");
    eq(readState(sqlite).banners.length, 1, "…and a standing banner is left standing");
    // The merge is there but the tree read fails.
    const g2 = { calls: { commits: 0, trees: 0 }, fetchImpl: async (url) => (String(url).includes("/git/trees/") ? { ok: false, json: async () => ({}) } : giteaPage([BOT_PUSH, OUR_MERGE])()) };
    await withGitea(g2, () => accountOwnPublishDeclineForTest(env, BOOK, "tq", FILE, null, sync));
    eq(readState(sqlite).declines, 2, "a failed tree read → counter unchanged");
    // No read time recorded on the row (half-written render): nothing can be placed.
    sqlite.prepare(`UPDATE book_resource_syncs SET pushed_read_at = NULL WHERE book = ? AND resource = 'tq'`).run(BOOK);
    await withGitea(gitea([BOT_PUSH, OUR_MERGE], PUSHED), () =>
      accountOwnPublishDeclineForTest(env, BOOK, "tq", FILE, null, { ...sync, pushedReadAt: null }),
    );
    eq(readState(sqlite).declines, 2, "no pushed_read_at → counter unchanged");
  }
}

console.log("\n[#1349: a human commit AFTER our preserved merge no longer freezes the watermark — real SQL, mocked Gitea graph]");
{
  // PROD SHAPE (2CH twl, 2026-11-12, measured read-only on Door43): our export
  // #1016 merged as 45714ba164 at 14:56:34Z. Richard Mahn then committed
  // fa529ed8c4 (restores מֶֽלֶךְ in av3p) on top of master, merged master's
  // tc-create PR 98465fd804 into it, and pushed the merge 175aec6030. Both of
  // Richard's commits list 45714ba164 in their own path history, so they are
  // descendants of our merge: our render is what they edited. Before #1349 any
  // human commit in the walk withheld the #658 stamp, so the 3-way merge kept
  // the 11-05 render as its ancestor and reverted his fix.
  const B = "2CH";
  const PATH = `twl_${B}.tsv`;
  const FILE = { repo: "en_twl", path: PATH };
  const at = (iso) => Date.parse(iso) / 1000;
  const OLD_WATERMARK = at("2026-11-05T05:35:13Z");
  const READ_AT = at("2026-11-12T05:31:00Z");
  const PUSHED = "c0ffee0000000000000000000000000000001016";
  const RICH = { authorEmail: "richmahn@example.org", authorName: "Richard Mahn" };
  const OURS = { authorEmail: "b@x", authorName: "Benjamin Wright" };
  const M = { sha: "45714ba164", message: "bible-editor: 2CH twl → master (#1016)", ...OURS, date: "2026-11-12T14:56:34Z", parents: ["4371c4f15c"] };
  // Newest first, like Gitea. `touches: false` commits change other files: they
  // are in the repo graph (so ancestry runs through them) but never in a
  // path-scoped listing.
  const GRAPH_2CH = [
    { sha: "175aec6030", message: "Merge branch 'master' of git.door43.org:unfoldingWord/en_twl", ...RICH, date: "2026-11-12T15:25:54Z", parents: ["fa529ed8c4", "98465fd804"] },
    { sha: "fa529ed8c4", message: "Fixes trouble TWL in 2CH", ...RICH, date: "2026-11-12T15:25:43Z", parents: ["12f3911ded"] },
    { sha: "98465fd804", message: "Merge richmahn-tc-create-1 into master by richmahn (#1026)", ...RICH, date: "2026-11-12T15:25:21Z", parents: ["12f3911ded"] },
    { sha: "12f3911ded", message: "another book", ...RICH, date: "2026-11-12T15:00:00Z", parents: ["45714ba164"], touches: false },
    M,
    // Between our merge and the export before it (#1012), master holds eleven
    // commits to other books (measured 2026-11-13: a repo-scoped listing from
    // 45714ba164, every one single-parent). Proving #1012 is an ancestor of
    // our merge walks this chain.
    ...[
      ["4371c4f15c", "DEU", 1019, "2026-11-12T14:56:22Z"],
      ["f0ad15e09a", "EZK", 1025, "2026-11-12T05:38:51Z"],
      ["81dff507b0", "EZK", 1024, "2026-11-11T05:36:56Z"],
      ["161dcd4db3", "EZK", 1023, "2026-11-10T05:39:26Z"],
      ["f475e598d9", "EZK", 1022, "2026-11-07T05:39:18Z"],
      ["eb30eaa001", "ECC", 1021, "2026-11-07T05:39:12Z"],
      ["39406bacc7", "EZK", 1018, "2026-11-06T05:39:25Z"],
      ["aa966ed1b0", "ECC", 1017, "2026-11-06T05:39:19Z"],
      ["c4cf16abe9", "JER", 1015, "2026-11-05T05:37:01Z"],
      ["b1a596deeb", "EZK", 1014, "2026-11-05T05:36:51Z"],
      ["aab03419bb", "ECC", 1013, "2026-11-05T05:36:33Z"],
    ].map(([sha, book, pr, date], i, all) => ({
      sha, message: `bible-editor: ${book} twl → master (#${pr})`, ...OURS, date,
      parents: [all[i + 1]?.[0] ?? "3ecc2f5ee0"], touches: false,
    })),
    { sha: "3ecc2f5ee0", message: "bible-editor: 2CH twl → master (#1012)", ...OURS, date: "2026-11-05T05:36:24Z", parents: ["dd6c2c8fd5"] },
  ];

  // A Gitea that answers `/commits?sha=X&path=P` with X's ANCESTORS that touch
  // P (newest first), the way git.door43.org does — not the same list for every
  // URL, so a proof of ancestry here can actually fail. The tree read returns
  // `blobAtMerge` for the file.
  const giteaGraph = (graph, blobAtMerge = PUSHED) => {
    const bySha = new Map(graph.map((c) => [c.sha, c]));
    const calls = { commits: 0, trees: 0, parents: 0, from: [] };
    const fetchImpl = async (url) => {
      const u = new URL(String(url));
      // One commit's own metadata, with its parents (#1349 review C1).
      if (u.pathname.includes("/git/commits/")) {
        calls.parents++;
        const node = bySha.get(decodeURIComponent(u.pathname.split("/").pop()));
        if (!node) return { ok: false, status: 404, json: async () => ({}) };
        return { ok: true, json: async () => ({ sha: node.sha, parents: node.rawParents ?? (node.servedParents ?? node.parents).map((sha) => ({ sha })) }) };
      }
      if (u.pathname.includes("/git/trees/")) {
        calls.trees++;
        return { ok: true, json: async () => ({ truncated: false, tree: [{ path: PATH, type: "blob", sha: blobAtMerge }] }) };
      }
      calls.commits++;
      const from = u.searchParams.get("sha");
      calls.from.push(from);
      const start = from === "master" ? graph[0].sha : from;
      if (!bySha.has(start)) return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
      const seen = new Set();
      const stack = [start];
      while (stack.length) {
        const s = stack.pop();
        if (seen.has(s) || !bySha.has(s)) continue;
        seen.add(s);
        stack.push(...bySha.get(s).parents);
      }
      const listed = graph.filter((c) => seen.has(c.sha) && c.touches !== false);
      return {
        ok: true,
        headers: { get: (h) => (h.toLowerCase() === "x-hasmore" ? "false" : null) },
        json: async () =>
          listed.map((c) => ({
            sha: c.sha,
            // `servedParents` lets a fixture serve a parent list other than
            // the graph's real one (an empty list from Door43, say), and
            // `rawParents` a wire value verbatim (a malformed entry).
            parents: c.rawParents ?? (c.servedParents ?? c.parents).map((sha) => ({ sha })),
            commit: { message: c.message, author: { email: c.authorEmail, name: c.authorName, date: c.date }, committer: { date: c.date } },
          })),
      };
    };
    return { calls, fetchImpl };
  };
  // The lineage walk as listMasterCommitsSince hands it over: path-scoped,
  // newest first, every parent kept.
  const walkFrom = (graph, sinceTime) => ({
    commits: graph
      .filter((c) => c.touches !== false && at(c.date) >= sinceTime)
      .map((c) => ({ sha: c.sha, message: c.message, authorEmail: c.authorEmail, authorName: c.authorName, date: c.date, committerDate: c.date, parentSha: c.parents[0] ?? null, allParentShas: c.parents, parentsCheck: "complete" })),
    incomplete: false,
    incompleteReason: "",
  });
  // The dcs_commits ledger's parents for every REPO commit in its window, the
  // ones that changed other files included (readLedgerMasterLineage's
  // repoParents), as a map the stamp can walk without asking Door43.
  const repoParentsOf = (graph) => new Map(graph.map((c) => [c.sha, c.parents]));
  const seedSync = (sqlite, { resource = "twl", oldEditId, pushedEditId, prNumber = 1016, readAt = READ_AT }) =>
    sqlite
      .prepare(
        `INSERT INTO book_resource_syncs
           (book, resource, source_sha, origin, master_confirmed_at, master_confirmed_edit_id,
            pushed_blob_sha, pushed_read_at, pushed_edit_id, own_publish_declines,
            pushed_pr_number, pushed_pr_read_at)
         VALUES (?, ?, 'sha0', 'reimport', ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(B, resource, OLD_WATERMARK, oldEditId, PUSHED, readAt, pushedEditId, prNumber, readAt);
  const syncState = (pushedEditId, readAt = READ_AT) => ({
    sourceSha: "sha0", syncedAt: null, pushedBlobSha: PUSHED, pushedReadAt: readAt, pushedEditId, declines: 0,
  });
  const watermark = (sqlite, resource = "twl") =>
    sqlite
      .prepare(`SELECT master_confirmed_at AS confirmedAt, master_confirmed_edit_id AS editId FROM book_resource_syncs WHERE book = ? AND resource = ?`)
      .get(B, resource);
  const HAS_HUMAN = {
    mayHoldHumanEdit: true, hasHumanCommit: true, incomplete: false, incompleteReason: "",
    counts: { ours: 2, ai: 0, human: 3 }, humanShas: ["fa529ed8c4", "98465fd804", "175aec6030"],
  };

  // ── The row journey. Three translator-owned twl rows:
  //   av3p — the 2CH incident: an app edit BEFORE the export emptied OrigWords;
  //          the export shipped it; Richard put מֶֽלֶךְ back after our merge.
  //   aftr — an app edit AFTER the export, and a Door43 edit to the same field
  //          after our merge: a genuine both-sides change.
  //   x7oy — the EZK tn loss, in twl columns: edits before the export shipped,
  //          a further app edit after it, and master untouched on this row
  //          since our merge. D1's newer value must survive.
  const KING = "מֶֽלֶךְ";
  const seedRows = (sqlite) => {
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (31, 3131, 'justplainjane47')`).run();
    const row = (id, ch, vs, orig, link) =>
      sqlite
        .prepare(
          `INSERT INTO twl_rows (id, book, chapter, verse, ref_raw, orig_words, occurrence, tw_link, sort_order, updated_by, version)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, 10, 31, 1)`,
        )
        .run(id, B, ch, vs, `${ch}:${vs}`, orig, link);
    const log = (id, action, payload, createdAt, version) =>
      Number(
        sqlite
          .prepare(
            `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, source, created_at)
             VALUES ('twl', ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
          )
          .run(id, B, action === "create" ? null : 31, action === "create" ? null : version - 1, action === "create" ? null : version, action, JSON.stringify(payload), createdAt)
          .lastInsertRowid,
      );
    const edit = (id, field, value, createdAt) => {
      const v = sqlite.prepare(`SELECT version FROM twl_rows WHERE book = ? AND id = ?`).get(B, id).version;
      sqlite.prepare(`UPDATE twl_rows SET ${field} = ?, version = ? WHERE book = ? AND id = ?`).run(value, v + 1, B, id);
      return log(id, "update", { [field]: value }, createdAt, v + 1);
    };
    const create = (id, ch, vs, orig, link) => {
      row(id, ch, vs, orig, link);
      return log(id, "create", { chapter: ch, verse: vs, ref_raw: `${ch}:${vs}`, orig_words: orig, occurrence: 1, tw_link: link }, at("2026-11-01T00:00:00Z"), 1);
    };
    create("av3p", 25, 23, KING, "rc://*/tw/dict/bible/other/king");
    create("aftr", 25, 24, "וַיָּבֹא", "rc://*/tw/dict/bible/other/come");
    const oldEditId = create("x7oy", 25, 25, "הָעִיר", "rc://*/tw/dict/bible/other/city-v2");
    // Before the export read (READ_AT): shipped in #1016.
    edit("av3p", "orig_words", "", at("2026-11-09T16:36:00Z"));
    const pushedEditId = edit("x7oy", "tw_link", "rc://*/tw/dict/bible/other/city-v4", at("2026-11-11T20:43:00Z"));
    // After the export read: not shipped.
    edit("aftr", "orig_words", "וַיָּבֹא app", at("2026-11-12T10:00:00Z"));
    edit("x7oy", "tw_link", "rc://*/tw/dict/bible/other/city-v5", at("2026-11-12T15:48:00Z"));
    return { oldEditId, pushedEditId };
  };
  // Master as Richard left it: av3p restored, aftr edited, x7oy = our render (v4).
  const masterRows = [
    { id: "av3p", idCoerced: false, refRaw: "25:23", chapter: 25, verse: 23, occurrence: 1, tags: null, orig_words: KING, tw_link: "rc://*/tw/dict/bible/other/king" },
    { id: "aftr", idCoerced: false, refRaw: "25:24", chapter: 25, verse: 24, occurrence: 1, tags: null, orig_words: "וַיָּבֹא door43", tw_link: "rc://*/tw/dict/bible/other/come" },
    { id: "x7oy", idCoerced: false, refRaw: "25:25", chapter: 25, verse: 25, occurrence: 1, tags: null, orig_words: "הָעִיר", tw_link: "rc://*/tw/dict/bible/other/city-v4" },
  ];
  const readRows = (sqlite) =>
    Object.fromEntries(
      sqlite
        .prepare(`SELECT id, orig_words, tw_link, review_kind FROM twl_rows WHERE book = ? ORDER BY id`)
        .all(B)
        .map((r) => [r.id, r]),
    );

  // Reads, as parents lookups. Above our merge: Richard's commits sit on
  // 12f3911ded, which changed no 2CH file; its parents, read from Door43
  // (measured: [45714ba1]), are our merge, so one lookup proves it and the
  // rest link through the walk. Below it (the lineage walk starts at the 11-05
  // watermark, so #1012 is in it): proving #1012 is an ancestor of our merge
  // takes one lookup per commit of the eleven-commit chain. The ledger, which
  // records every repo commit's parents, needs none.
  for (const [label, walked, pinned, repoParents, expectReads] of [
    ["lineage walk handed in", walkFrom(GRAPH_2CH, OLD_WATERMARK), undefined, undefined, 12],
    ["fresh walk from pushed_read_at", null, undefined, undefined, 1],
    // The nightly pins its file to the commit it fetched (#1058): the tip here.
    ["lineage walk, file pinned at the tip", walkFrom(GRAPH_2CH, OLD_WATERMARK), "175aec6030", undefined, 12],
    ["lineage walk from the ledger, with its repo-wide parents", walkFrom(GRAPH_2CH, OLD_WATERMARK), "175aec6030", repoParentsOf(GRAPH_2CH), 0],
  ]) {
    const { sqlite, env } = freshEnv();
    const { oldEditId, pushedEditId } = seedRows(sqlite);
    seedSync(sqlite, { oldEditId, pushedEditId });
    const g = giteaGraph(GRAPH_2CH);
    const reads = await stampReadsBy(() =>
      withFetch(g.fetchImpl, () =>
        accountOwnPublishDeclineForTest(env, B, "twl", FILE, walked, syncState(pushedEditId), Date.now(), pinned, repoParents),
      ),
    );
    eq([reads, g.calls.parents], [expectReads, expectReads], `#1349 2CH (${label}): …after ${expectReads} Door43 reads, all parents lookups`);
    eq(watermark(sqlite), { confirmedAt: READ_AT, editId: pushedEditId },
      `#1349 2CH (${label}): Richard's commits descend from our merge, so the #658 stamp advances to our render`);
    eq(g.calls.trees, 1, `#1349 2CH (${label}): …after one tree read at our merge`);

    const cutoff = await getMasterConfirmedAtForTest(env, B, "twl");
    await applyTsvRows(env, B, "twl", masterRows, null, { ...cutoff, lineage: HAS_HUMAN });
    const rows = readRows(sqlite);
    eq([rows.av3p.orig_words, rows.av3p.review_kind], [KING, null],
      `#1349 2CH (${label}): av3p (edited in the app BEFORE the export) adopts Richard's מֶֽלֶךְ with no flag`);
    eq([rows.aftr.orig_words, rows.aftr.review_kind], ["וַיָּבֹא door43", "merge_conflict"],
      `#1349 2CH (${label}): a row edited in the app AFTER the export is flagged merge_conflict`);
    eq([rows.x7oy.tw_link, rows.x7oy.review_kind], ["rc://*/tw/dict/bible/other/city-v5", null],
      `#1349 2CH (${label}): x7oy shape (app edit after the export, master untouched) keeps D1's newer value, no flag`);
  }

  // ── Shapes that must still WITHHOLD. Stamp-only: the watermark stays at the
  //    old render. EZK ust 2026-11-12 (measured): Richard's c20a06c5d8 was
  //    committed 12 s BEFORE our export's merge 3aea90c6a7, on a branch from
  //    the commit before it, then merged with 1088141193. It is not an
  //    ancestor of our merge and not a descendant either: our render never
  //    saw it, and its merge commit can carry a conflict resolution against
  //    our render.
  const M2 = { sha: "3aea90c6a7", message: "bible-editor: 2CH twl → master (#4886)", ...OURS, date: "2026-11-12T19:18:36Z", parents: ["11c6654ac3"] };
  const EZK_PARALLEL = [
    { sha: "1088141193", message: "Merge branch 'master' of git.door43.org:unfoldingWord/en_ust", ...RICH, date: "2026-11-12T19:18:49Z", parents: ["c20a06c5d8", "3aea90c6a7"] },
    M2,
    { sha: "c20a06c5d8", message: "Fixes for \\b markers", ...RICH, date: "2026-11-12T19:18:24Z", parents: ["11c6654ac3"] },
    { sha: "11c6654ac3", message: "another book", ...RICH, date: "2026-11-12T19:00:00Z", parents: ["ea9659c35f"], touches: false },
    { sha: "ea9659c35f", message: "bible-editor: 2CH twl → master (#4884)", ...OURS, date: "2026-11-12T05:43:25Z", parents: ["cfa4de0b29"] },
  ];
  // A parallel-branch commit dated AFTER our merge sits above it in the walk.
  const LATE_PARALLEL = [
    { sha: "beef000002", message: "Merge branch 'master'", ...RICH, date: "2026-11-12T20:00:10Z", parents: ["beef000001", "3aea90c6a7"] },
    { sha: "beef000001", message: "A fix made on a stale checkout", ...RICH, date: "2026-11-12T20:00:00Z", parents: ["11c6654ac3"] },
    M2,
    { sha: "11c6654ac3", message: "another book", ...RICH, date: "2026-11-12T19:00:00Z", parents: ["ea9659c35f"], touches: false },
    { sha: "ea9659c35f", message: "bible-editor: 2CH twl → master (#4884)", ...OURS, date: "2026-11-12T05:43:25Z", parents: ["cfa4de0b29"] },
  ];
  // A human commit our merge overwrote: landed after the render read, before our merge.
  const BEFORE_MERGE = [
    { ...M2, parents: ["abcd000001"] },
    { sha: "abcd000001", message: "A fix our export then overwrote", ...RICH, date: "2026-11-12T19:10:00Z", parents: ["11c6654ac3"] },
    { sha: "11c6654ac3", message: "another book", ...RICH, date: "2026-11-12T19:00:00Z", parents: ["ea9659c35f"], touches: false },
    { sha: "ea9659c35f", message: "bible-editor: 2CH twl → master (#4884)", ...OURS, date: "2026-11-12T05:43:25Z", parents: ["cfa4de0b29"] },
  ];
  // Twenty-one maintainer commits after our merge, each on a parent the path
  // walk cannot see: twenty-one reads (one parents lookup each), one more than
  // a stamp may spend. Built newest first: i = 1 is unshifted last.
  const MANY_AFTER = [];
  {
    let parent = "3aea90c6a7";
    for (let i = 21; i >= 1; i--) {
      const hidden = `0ff0000${String(i).padStart(2, "0")}0`;
      const minute = String(40 - i).padStart(2, "0");
      MANY_AFTER.unshift({ sha: hidden, message: "another book", ...RICH, date: `2026-11-12T20:${minute}:00Z`, parents: [parent], touches: false });
      MANY_AFTER.unshift({ sha: `ca90000${String(i).padStart(3, "0")}`, message: `Fix ${i}`, ...RICH, date: `2026-11-12T20:${minute}:30Z`, parents: [hidden] });
      parent = `ca90000${String(i).padStart(3, "0")}`;
    }
    MANY_AFTER.push(M2, ...BEFORE_MERGE.slice(2));
  }
  // A late push (review A1): Richard commits locally BEFORE our render read,
  // pushes AFTER it, and our merge lands on top and overwrites him. His
  // committer date says "before the read", but Door43 gives no push time, so a
  // commit below our merge withholds whatever its date.
  const LATE_PUSH = [
    { ...M2, parents: ["dade000001"] },
    { sha: "dade000001", message: "A fix committed early, pushed late", ...RICH, date: "2026-11-12T19:01:00Z", parents: ["11c6654ac3"] },
    { sha: "11c6654ac3", message: "another book", ...RICH, date: "2026-11-12T19:00:00Z", parents: ["ea9659c35f"], touches: false },
    { sha: "ea9659c35f", message: "bible-editor: 2CH twl → master (#4884)", ...OURS, date: "2026-11-12T05:43:25Z", parents: ["cfa4de0b29"] },
  ];
  // A nested merge (review A3): Richard's commit C sits on a merge IM of our
  // merge and his side branch S, and IM never touches the file, so it is not
  // in the path walk. S is in the walk above our merge and cannot be proven.
  const NESTED_MERGE = [
    { sha: "ce00000003", message: "A fix on top of a merge", ...RICH, date: "2026-11-12T19:40:00Z", parents: ["ce00000002"] },
    { sha: "ce00000002", message: "Merge branch 'master'", ...RICH, date: "2026-11-12T19:35:00Z", parents: ["3aea90c6a7", "ce00000001"], touches: false },
    { sha: "ce00000001", message: "Side-branch fix", ...RICH, date: "2026-11-12T19:30:00Z", parents: ["11c6654ac3"] },
    M2,
    { sha: "11c6654ac3", message: "another book", ...RICH, date: "2026-11-12T19:00:00Z", parents: ["ea9659c35f"], touches: false },
    { sha: "ea9659c35f", message: "bible-editor: 2CH twl → master (#4884)", ...OURS, date: "2026-11-12T05:43:25Z", parents: ["cfa4de0b29"] },
  ];
  // A non-human (our own) merge (review A3): held to the human rule, so its
  // unproven side parent withholds.
  const BOT_MERGE = [
    { sha: "b0b0000002", message: "bible-editor: 2CH twl → master (#4890)", ...OURS, date: "2026-11-12T19:40:00Z", parents: ["3aea90c6a7", "b0b0000001"] },
    { sha: "b0b0000001", message: "side", ...OURS, date: "2026-11-12T19:30:00Z", parents: ["11c6654ac3"], touches: false },
    M2,
    { sha: "11c6654ac3", message: "another book", ...RICH, date: "2026-11-12T19:00:00Z", parents: ["ea9659c35f"], touches: false },
    { sha: "ea9659c35f", message: "bible-editor: 2CH twl → master (#4884)", ...OURS, date: "2026-11-12T05:43:25Z", parents: ["cfa4de0b29"] },
  ];
  // A merge whose own history does not reach our merge (review A4).
  const MERGE_NOT_REACHING = [
    { sha: "f00d000003", message: "Merge branch 'side'", ...RICH, date: "2026-11-12T19:40:00Z", parents: ["f00d000001", "f00d000002"], noParentsInWalk: true },
    { sha: "f00d000002", message: "side two", ...RICH, date: "2026-11-12T19:35:00Z", parents: ["11c6654ac3"], touches: false },
    { sha: "f00d000001", message: "side one", ...RICH, date: "2026-11-12T19:30:00Z", parents: ["11c6654ac3"], touches: false },
    M2,
    { sha: "11c6654ac3", message: "another book", ...RICH, date: "2026-11-12T19:00:00Z", parents: ["ea9659c35f"], touches: false },
    { sha: "ea9659c35f", message: "bible-editor: 2CH twl → master (#4884)", ...OURS, date: "2026-11-12T05:43:25Z", parents: ["cfa4de0b29"] },
  ];
  const stripWalkParents = (walk) => ({
    ...walk,
    commits: walk.commits.map((c) => {
      const node = [...BOT_MERGE, ...MERGE_NOT_REACHING].find((n) => n.sha === c.sha);
      if (!node?.noParentsInWalk) return c;
      const { allParentShas, ...rest } = c;
      return rest;
    }),
  });
  // #1353 adversarial shapes around decision A, all of which must withhold.
  // A side branch forked from a human commit our merge overwrote: the side
  // commit alone would pass, the overwritten commit below our merge does not.
  const SIDE_OFF_OVERWRITTEN = [
    { sha: "5d00000002", message: "Merge branch 'side'", ...RICH, date: "2026-11-12T19:30:00Z", parents: ["3aea90c6a7", "5d00000001"] },
    { sha: "5d00000001", message: "Side fix", ...RICH, date: "2026-11-12T19:20:00Z", parents: ["abcd000001"] },
    ...BEFORE_MERGE,
  ];
  // Our merge with two parents: a side commit off one of them is not shown to
  // sit outside our merge's history by its parent alone.
  const TWO_PARENT_MERGE = [
    { sha: "7e00000002", message: "Merge branch 'side'", ...RICH, date: "2026-11-12T19:30:00Z", parents: ["3aea90c6a7", "7e00000001"] },
    { sha: "7e00000001", message: "Side fix", ...RICH, date: "2026-11-12T19:20:00Z", parents: ["11c6654ac3"] },
    { ...M2, parents: ["11c6654ac3", "7e0000000a"] },
    { sha: "7e0000000a", message: "another book", ...OURS, date: "2026-11-12T19:10:00Z", parents: ["11c6654ac3"], touches: false },
    ...BEFORE_MERGE.slice(2),
  ];
  // A bot (not a maintainer) commit on the side branch, joined by a visible merge.
  const BOT_SIDE = [
    { sha: "b5d0000002", message: "Merge branch 'side'", ...RICH, date: "2026-11-12T19:30:00Z", parents: ["3aea90c6a7", "b5d0000001"] },
    { sha: "b5d0000001", message: "TQ: 2CH 3 [jo..e@api.bp-assistant]", authorEmail: "bot@bp-assistant", authorName: "BW Bot", date: "2026-11-12T19:20:00Z", parents: ["11c6654ac3"] },
    M2,
    ...BEFORE_MERGE.slice(2),
  ];
  // A side commit that no merge proven to build on ours brings in: the merge
  // joining it is hidden, so the newest commit in the walk is the side commit.
  const SIDE_UNJOINED = [
    { sha: "50000000a2", message: "Merge branch 'side'", ...RICH, date: "2026-11-12T19:30:00Z", parents: ["3aea90c6a7", "50000000a1"], touches: false },
    { sha: "50000000a1", message: "Side fix", ...RICH, date: "2026-11-12T19:20:00Z", parents: ["11c6654ac3"] },
    M2,
    ...BEFORE_MERGE.slice(2),
  ];
  // A side branch forked from an older commit than the one our merge sits on.
  const SIDE_FROM_OLDER = [
    { sha: "01d0000002", message: "Merge branch 'side'", ...RICH, date: "2026-11-12T19:30:00Z", parents: ["3aea90c6a7", "01d0000001"] },
    { sha: "01d0000001", message: "Side fix on an old checkout", ...RICH, date: "2026-11-12T19:20:00Z", parents: ["ea9659c35f"] },
    M2,
    ...BEFORE_MERGE.slice(2),
  ];
  for (const [label, graph, readAt, walkStart, expectReason] of [
    // #1353 (decision A) stamps the parallel-branch shapes when the side commit
    // is in the walk (block below). Absent from the walk (dated before the
    // read, fresh walk) its author is unknown, so this one still withholds.
    ["EZK ust parallel branch, side commit older than the read (absent from the walk)", EZK_PARALLEL, at("2026-11-12T19:18:30Z"), null, "not_descendant"],
    ["a human commit between the render read and our merge", BEFORE_MERGE, at("2026-11-12T19:05:00Z"), null, "human_before_merge"],
    ["a commit dated before the render read but pushed after it", LATE_PUSH, at("2026-11-12T19:05:00Z"), at("2026-11-12T05:00:00Z"), "human_before_merge"],
    ["a merge whose own history does not reach our merge", MERGE_NOT_REACHING, at("2026-11-12T19:05:00Z"), at("2026-11-12T19:05:00Z"), "not_descendant"],
    ["#1353: a side branch forked from a human commit our merge overwrote", SIDE_OFF_OVERWRITTEN, at("2026-11-12T19:05:00Z"), null, "human_before_merge"],
    ["#1353: a side branch off one parent of a two-parent merge of ours", TWO_PARENT_MERGE, at("2026-11-12T19:05:00Z"), null, "not_descendant"],
    ["#1353: a bot commit on a side branch joined by a visible merge", BOT_SIDE, at("2026-11-12T19:05:00Z"), null, "not_descendant"],
    ["#1353: a side commit no merge proven to build on ours brings in", SIDE_UNJOINED, at("2026-11-12T19:05:00Z"), null, "not_descendant"],
    ["#1353: a side branch forked from an older commit than our merge's parent", SIDE_FROM_OLDER, at("2026-11-12T19:05:00Z"), at("2026-11-12T05:00:00Z"), "not_descendant"],
    ["more human commits after our merge than the ancestry reads allowed", MANY_AFTER, at("2026-11-12T19:00:00Z"), null, "read_cap"],
  ]) {
    const { sqlite, env } = freshEnv();
    seedSync(sqlite, { oldEditId: 11, pushedEditId: 77, prNumber: 4886, readAt });
    const g = giteaGraph(graph);
    const walked = walkStart == null ? null : stripWalkParents(walkFrom(graph, walkStart));
    const reason = await stampWithheldBy(() =>
      withFetch(g.fetchImpl, () => accountOwnPublishDeclineForTest(env, B, "twl", FILE, walked, syncState(77, readAt))),
    );
    eq(watermark(sqlite), { confirmedAt: OLD_WATERMARK, editId: 11 }, `#1349 ${label}: the #658 stamp is withheld`);
    eq(reason, expectReason, `#1349 ${label}: …for the reason "${expectReason}"`);
    eq(
      sqlite.prepare(`SELECT own_publish_declines AS d FROM book_resource_syncs WHERE book = ? AND resource = 'twl'`).get(B).d,
      0,
      `#1349 ${label}: …while the preserved verdict still stands`,
    );
  }

  // #1353 decision A: a maintainer's commit on a side branch from the commit
  // our merge sits on, merged after our merge, counts as made after our
  // publish, so the stamp advances. Accepted risk (Benjamin, #1353): a merge
  // that resolves a conflict in favour of the stale side branch then wins
  // without a review flag.
  for (const [label, graph, readAt, walkStart] of [
    ["EZK ust parallel branch, side commit in the walk", EZK_PARALLEL, at("2026-11-12T19:00:00Z"), at("2026-11-12T19:00:00Z")],
    ["EZK ust parallel branch, side commit older than the read, in the lineage walk", EZK_PARALLEL, at("2026-11-12T19:18:30Z"), at("2026-11-12T05:00:00Z")],
    ["parallel-branch commit dated after our merge", LATE_PARALLEL, at("2026-11-12T19:00:00Z"), null],
    ["a fix on a nested merge of our merge and a side branch", NESTED_MERGE, at("2026-11-12T19:05:00Z"), null],
    // Two side commits in a row, the older one dated before our merge.
    ["a two-commit side branch", [
      { sha: "2c00000003", message: "Merge branch 'side'", ...RICH, date: "2026-11-12T19:30:00Z", parents: ["3aea90c6a7", "2c00000002"] },
      { sha: "2c00000002", message: "Side fix two", ...RICH, date: "2026-11-12T19:20:00Z", parents: ["2c00000001"] },
      M2,
      { sha: "2c00000001", message: "Side fix one", ...RICH, date: "2026-11-12T19:10:00Z", parents: ["11c6654ac3"] },
      ...BEFORE_MERGE.slice(2),
    ], at("2026-11-12T19:05:00Z"), at("2026-11-12T19:05:00Z")],
  ]) {
    const { sqlite, env } = freshEnv();
    seedSync(sqlite, { oldEditId: 11, pushedEditId: 77, prNumber: 4886, readAt });
    const g = giteaGraph(graph);
    const walked = walkStart == null ? null : stripWalkParents(walkFrom(graph, walkStart));
    const reason = await stampWithheldBy(() =>
      withFetch(g.fetchImpl, () => accountOwnPublishDeclineForTest(env, B, "twl", FILE, walked, syncState(77, readAt))),
    );
    eq([watermark(sqlite), reason], [{ confirmedAt: readAt, editId: 77 }, null],
      `#1353 ${label}: a maintainer's side branch merged after our merge no longer withholds the stamp`);
  }

  // #1353 row journey: the 2CH shape with Richard's fix on a side branch from
  // the commit our merge sits on, joined by his merge after ours. Dated before
  // our merge (below it in the walk) or after it, the fix is adopted with no
  // flag, and the other rows the 2CH journey checks behave the same.
  for (const [label, sideDate] of [
    ["side commit dated before our merge", "2026-11-12T14:56:30Z"],
    ["side commit dated after our merge", "2026-11-12T15:10:00Z"],
  ]) {
    const SIDE_2CH = [
      { sha: "175aec6030", message: "Merge branch 'master' of git.door43.org:unfoldingWord/en_twl", ...RICH, date: "2026-11-12T15:25:54Z", parents: ["fa529ed8c4", "45714ba164"] },
      { sha: "fa529ed8c4", message: "Fixes trouble TWL in 2CH", ...RICH, date: sideDate, parents: ["4371c4f15c"] },
      ...GRAPH_2CH.slice(GRAPH_2CH.indexOf(M)),
    ].sort((a, b) => at(b.date) - at(a.date));
    const { sqlite, env } = freshEnv();
    const { oldEditId, pushedEditId } = seedRows(sqlite);
    seedSync(sqlite, { oldEditId, pushedEditId });
    const g = giteaGraph(SIDE_2CH);
    const reason = await stampWithheldBy(() =>
      withFetch(g.fetchImpl, () =>
        accountOwnPublishDeclineForTest(env, B, "twl", FILE, walkFrom(SIDE_2CH, OLD_WATERMARK), syncState(pushedEditId), Date.now(), "175aec6030", repoParentsOf(SIDE_2CH)),
      ),
    );
    eq([watermark(sqlite), reason], [{ confirmedAt: READ_AT, editId: pushedEditId }, null],
      `#1353 2CH side branch (${label}): the #658 stamp advances to our render`);
    const cutoff = await getMasterConfirmedAtForTest(env, B, "twl");
    await applyTsvRows(env, B, "twl", masterRows, null, { ...cutoff, lineage: HAS_HUMAN });
    const rows = readRows(sqlite);
    eq([rows.av3p.orig_words, rows.av3p.review_kind], [KING, null],
      `#1353 2CH side branch (${label}): av3p adopts Richard's side-branch מֶֽלֶךְ with no flag`);
    eq([rows.aftr.orig_words, rows.aftr.review_kind], ["וַיָּבֹא door43", "merge_conflict"],
      `#1353 2CH side branch (${label}): a row edited in the app AFTER the export is flagged merge_conflict`);
    eq([rows.x7oy.tw_link, rows.x7oy.review_kind], ["rc://*/tw/dict/bible/other/city-v5", null],
      `#1353 2CH side branch (${label}): x7oy keeps D1's newer value, no flag`);
  }

  // Re-review B1: a bot commit whose parents the walk does not carry (a ledger
  // row from before migration 0078). With no human commit in the walk the
  // stamp follows the rule it had before #1349 (no ancestry reads at all), so
  // both B1 shapes stamp, as they do on main. B2: a parent whose own lookup
  // shows no parents is "unknown", not a non-merge.
  {
    const BOT = { authorEmail: "bot@bp-assistant", authorName: "BW Bot" };
    const tail = [
      M2,
      { sha: "11c6654ac3", message: "another book", ...RICH, date: "2026-11-12T19:00:00Z", parents: ["ea9659c35f"], touches: false },
      { sha: "ea9659c35f", message: "bible-editor: 2CH twl → master (#4884)", ...OURS, date: "2026-11-12T05:43:25Z", parents: ["cfa4de0b29"] },
    ];
    const readAt = at("2026-11-12T19:05:00Z");
    const dropParentsOf = (walk, shas) => ({
      ...walk,
      commits: walk.commits.map((c) => {
        if (!shas.includes(c.sha)) return c;
        const { allParentShas, ...rest } = c;
        return rest;
      }),
    });
    for (const [label, graph, walkOf, expect] of [
      [
        "B1: a bot push with unknown parents that is not on top of our merge",
        [{ sha: "b1b1000001", message: "TQ: 2CH 3 [jo..e@api.bp-assistant]", ...BOT, date: "2026-11-12T19:40:00Z", parents: ["11c6654ac3"] }, ...tail],
        (g) => dropParentsOf(walkFrom(g, readAt), ["b1b1000001"]),
        null,
      ],
      [
        "B1: a bot push with unknown parents on top of our merge",
        [{ sha: "b1b1000002", message: "TQ: 2CH 3 [jo..e@api.bp-assistant]", ...BOT, date: "2026-11-12T19:40:00Z", parents: ["3aea90c6a7"] }, ...tail],
        (g) => dropParentsOf(walkFrom(g, readAt), ["b1b1000002"]),
        null,
      ],
      [
        "B2: a parent whose listing shows no parents",
        [
          { sha: "b2b2000002", message: "A fix", ...RICH, date: "2026-11-12T19:40:00Z", parents: ["b2b2000001"] },
          { sha: "b2b2000001", message: "TQ: 2CH 3 [jo..e@api.bp-assistant]", ...BOT, date: "2026-11-12T19:30:00Z", parents: ["3aea90c6a7"], servedParents: [] },
          ...tail,
        ],
        // The parent is not in the walk, so only its own listing can prove it.
        (g) => ({ ...walkFrom(g, readAt), commits: walkFrom(g, readAt).commits.filter((c) => c.sha !== "b2b2000001") }),
        "parents_unknown",
      ],
      [
        // Review D1 (Grok's scenario): newest first, a bot push A on a side
        // branch, Richard's fix H on our merge, our merge. The merge J joining
        // A's branch changed no tracked file, so the path walk never shows it.
        // H is proven; A must be proven too, and cannot be.
        "D1: a bot push on a side branch joined by a merge the walk does not show",
        [
          { sha: "d1d1000004", message: "Merge branch 'side'", ...RICH, date: "2026-11-12T19:50:00Z", parents: ["d1d1000002", "d1d1000003"], touches: false },
          { sha: "d1d1000003", message: "TQ: 2CH 3 [jo..e@api.bp-assistant]", ...BOT, date: "2026-11-12T19:45:00Z", parents: ["d1d1000001"] },
          { sha: "d1d1000002", message: "A fix", ...RICH, date: "2026-11-12T19:40:00Z", parents: ["3aea90c6a7"] },
          { sha: "d1d1000001", message: "Side work", ...RICH, date: "2026-11-12T19:10:00Z", parents: ["11c6654ac3"], touches: false },
          ...tail,
        ],
        (g) => walkFrom(g, readAt),
        "not_descendant",
      ],
      [
        // Review C1/C3: Richard's fix sits on a merge X of our merge and a side
        // commit S. Neither X nor S touches the file, so neither is in the walk
        // and X's history listing does reach our merge. X's own parents,
        // looked up, show the side parent, which cannot be proven.
        "C1: an unlisted parent that is a merge bringing in a side branch",
        [
          { sha: "c1c1000003", message: "A fix", ...RICH, date: "2026-11-12T19:40:00Z", parents: ["c1c1000002"] },
          { sha: "c1c1000002", message: "Merge branch 'master'", ...RICH, date: "2026-11-12T19:35:00Z", parents: ["3aea90c6a7", "c1c1000001"], touches: false },
          { sha: "c1c1000001", message: "Side fix", ...RICH, date: "2026-11-12T19:20:00Z", parents: ["11c6654ac3"], touches: false },
          ...tail,
        ],
        (g) => walkFrom(g, readAt),
        "not_descendant",
      ],
    ]) {
      const { sqlite, env } = freshEnv();
      seedSync(sqlite, { oldEditId: 11, pushedEditId: 77, prNumber: 4886, readAt });
      const g = giteaGraph(graph);
      const reason = await stampWithheldBy(() =>
        withFetch(g.fetchImpl, () => accountOwnPublishDeclineForTest(env, B, "twl", FILE, walkOf(graph), syncState(77, readAt))),
      );
      eq(
        [watermark(sqlite), reason],
        [expect == null ? { confirmedAt: readAt, editId: 77 } : { confirmedAt: OLD_WATERMARK, editId: 11 }, expect],
        `#1349 ${label}: ${expect == null ? "stamped" : `withheld for "${expect}"`}`,
      );
    }
  }

  // ── The restructured rule (#1349, after five review rounds). With no human
  //    commit in the walk the stamp follows main's rule and reads nothing.
  //    With one, every commit above our merge is proven by complete parent
  //    lists only, back to our merge, and every non-human commit below it is
  //    proven an ancestor of our merge the same way.
  {
    const BOT = { authorEmail: "bot@bp-assistant", authorName: "BW Bot" };
    const AI_MSG = "TQ: 2CH 3 [jo..e@api.bp-assistant]";
    const tail = [
      M2,
      { sha: "11c6654ac3", message: "another book", ...RICH, date: "2026-11-12T19:00:00Z", parents: ["ea9659c35f"], touches: false },
      { sha: "ea9659c35f", message: "bible-editor: 2CH twl → master (#4884)", ...OURS, date: "2026-11-12T05:43:25Z", parents: ["cfa4de0b29"] },
    ];
    const readAt = at("2026-11-12T19:05:00Z");
    const run = async (graph, walked, repoParents) => {
      const { sqlite, env } = freshEnv();
      seedSync(sqlite, { oldEditId: 11, pushedEditId: 77, prNumber: 4886, readAt });
      const g = giteaGraph(graph);
      let reads = null;
      const reason = await stampWithheldBy(async () => {
        reads = await stampReadsBy(() =>
          withFetch(g.fetchImpl, () =>
            accountOwnPublishDeclineForTest(env, B, "twl", FILE, walked, syncState(77, readAt), Date.now(), undefined, repoParents),
          ),
        );
      });
      const stamped = JSON.stringify(watermark(sqlite)) === JSON.stringify({ confirmedAt: readAt, editId: 77 });
      return { stamped, reason, reads, calls: g.calls };
    };

    // Claude F1 (#658's own production shape): bp-assistant pushes on top of
    // our merge, each on commits to other files the path walk cannot see.
    // Main stamps this with no reads; it must not spend reads, or hit a cap.
    {
      const AI_ONLY = [];
      let parent = "3aea90c6a7";
      for (let i = 1; i <= 8; i++) {
        const hour = 19 + Math.floor((20 + i * 5) / 60);
        const min = (m) => String((20 + i * 5 + m) % 60).padStart(2, "0");
        const h1 = { sha: `a1a1${i}0001`, message: "another book", ...BOT, date: `2026-11-12T${hour}:${min(0)}:00Z`, parents: [parent], touches: false };
        const h2 = { sha: `a1a1${i}0002`, message: "another book", ...BOT, date: `2026-11-12T${hour}:${min(1)}:00Z`, parents: [h1.sha], touches: false };
        const bot = { sha: `a1a1${i}0003`, message: AI_MSG, ...BOT, date: `2026-11-12T${hour}:${min(2)}:00Z`, parents: [h2.sha] };
        AI_ONLY.unshift(bot, h2, h1);
        parent = bot.sha;
      }
      AI_ONLY.push(...tail);
      const r = await run(AI_ONLY, null);
      eq([r.stamped, r.reason, r.reads, r.calls.parents, r.calls.commits], [true, null, 0, 0, 1],
        "#1349 F1: eight bot pushes after our merge (no human commit) stamp with no ancestry reads, as on main");
    }
    // Human-free shapes an earlier cut held to the strict rule: they stamp as
    // on main (no reads). Our own merge with a side parent:
    {
      const BOT_MERGE_ONLY = [
        { sha: "b0b0000002", message: "bible-editor: 2CH twl → master (#4890)", ...OURS, date: "2026-11-12T19:40:00Z", parents: ["3aea90c6a7", "b0b0000001"] },
        { sha: "b0b0000001", message: "side", ...OURS, date: "2026-11-12T19:30:00Z", parents: ["11c6654ac3"], touches: false },
        ...tail,
      ];
      const r = await run(BOT_MERGE_ONLY, walkFrom(BOT_MERGE_ONLY, readAt));
      eq([r.stamped, r.reads, r.calls.parents], [true, 0, 0], "#1349: our own merge with a side parent and no human commit stamps as on main");
      // …and once a human commit is in the walk, the same merge is held to
      // the strict rule: its side parent lands on our merge's own parent.
      const WITH_HUMAN = [
        { sha: "b0b0000003", message: "A fix", ...RICH, date: "2026-11-12T19:45:00Z", parents: ["b0b0000002"] },
        ...BOT_MERGE_ONLY,
      ];
      const h = await run(WITH_HUMAN, walkFrom(WITH_HUMAN, readAt));
      eq([h.stamped, h.reason], [false, "not_descendant"], "#1349: …with a human commit on top, its unproven side parent withholds");
    }

    // Grok / muse: a bot commit on a side branch OLDER than our merge, joined
    // by a merge the path walk does not show. Richard's fix sits directly on
    // our merge, so everything above our merge is proven; the bot commit
    // below it is not an ancestor of our merge. The file is not pinned
    // (#1058's check does not apply), so only the below-merge rule catches it.
    {
      const GROK = [
        { sha: "6a0c000003", message: "Merge branch 'side'", ...RICH, date: "2026-11-12T19:50:00Z", parents: ["6a0c000002", "6a0c000001"], touches: false },
        { sha: "6a0c000002", message: "A fix", ...RICH, date: "2026-11-12T19:40:00Z", parents: ["3aea90c6a7"] },
        M2,
        { sha: "6a0c000001", message: AI_MSG, ...BOT, date: "2026-11-12T19:10:00Z", parents: ["ea9659c35f"] },
        ...tail.slice(1),
      ];
      const r = await run(GROK, walkFrom(GROK, at("2026-11-12T05:00:00Z")));
      eq([r.stamped, r.reason], [false, "below_merge_unproven"],
        "#1349 Grok: a side-branch bot commit below our merge, joined by a hidden merge, withholds the stamp");
      // The same walk, with the ledger's repo-wide parents: #4884 is proven
      // an ancestor for free, the side commit still is not.
      const l = await run(GROK, walkFrom(GROK, at("2026-11-12T05:00:00Z")), repoParentsOf(GROK));
      eq([l.stamped, l.reason], [false, "below_merge_unproven"], "#1349 Grok: …from the ledger too");
    }

    // Claude F2: Richard's fix c sits on Q (other files, one parent), whose
    // parent Mz is a merge of a side line and a descendant of our merge.
    // Q's own history listing reaches our merge, but that never proves Mz's
    // other parent: each parent is looked up until it lands on our merge or
    // on an ancestor of it.
    {
      const F2 = [
        { sha: "f2f2000005", message: "A fix", ...RICH, date: "2026-11-12T19:50:00Z", parents: ["f2f2000004"] },
        { sha: "f2f2000004", message: "another book", ...RICH, date: "2026-11-12T19:45:00Z", parents: ["f2f2000003"], touches: false },
        { sha: "f2f2000003", message: "Merge branch 'side'", ...RICH, date: "2026-11-12T19:40:00Z", parents: ["f2f2000001", "f2f2000002"], touches: false },
        { sha: "f2f2000002", message: "another book", ...RICH, date: "2026-11-12T19:30:00Z", parents: ["3aea90c6a7"], touches: false },
        { sha: "f2f2000001", message: "side work", ...RICH, date: "2026-11-12T19:20:00Z", parents: ["11c6654ac3"], touches: false },
        ...tail,
      ];
      const r = await run(F2, null);
      eq([r.stamped, r.reason], [false, "not_descendant"],
        "#1349 F2: a single-parent commit over an unwalked merge with a side line withholds the stamp");
    }

    // Codex: Door43 lists a commit whose parents include a malformed entry.
    // The parser must not read it as the one well-formed parent.
    {
      const CODEX = [
        { sha: "cd0e000002", message: "A fix", ...RICH, date: "2026-11-12T19:40:00Z", parents: ["3aea90c6a7", "cd0e000001"], rawParents: [{ sha: "3aea90c6a7" }, {}] },
        { sha: "cd0e000001", message: "side work", ...RICH, date: "2026-11-12T19:20:00Z", parents: ["11c6654ac3"], touches: false },
        ...tail,
      ];
      const r = await run(CODEX, null);
      eq([r.stamped, r.reason, r.calls.parents], [false, "parents_unknown", 0],
        "#1349 Codex: a parent list with a malformed entry withholds the stamp (no lookup can repair it)");
    }
    // The same rule for the ledger: a recorded parent list that is malformed
    // (null in repoParents) withholds, and no Door43 lookup replaces it.
    {
      const LEDGER_BAD = [
        { sha: "e0e0000002", message: "A fix", ...RICH, date: "2026-11-12T19:40:00Z", parents: ["e0e0000001"] },
        { sha: "e0e0000001", message: "another book", ...RICH, date: "2026-11-12T19:30:00Z", parents: ["3aea90c6a7"], touches: false },
        ...tail,
      ];
      const repoParents = repoParentsOf(LEDGER_BAD);
      repoParents.set("e0e0000001", null);
      const r = await run(LEDGER_BAD, walkFrom(LEDGER_BAD, readAt), repoParents);
      eq([r.stamped, r.reason, r.calls.parents], [false, "parents_unknown", 0],
        "#1349: a malformed parent list recorded in the ledger withholds the stamp");
      const good = await run(LEDGER_BAD, walkFrom(LEDGER_BAD, readAt), repoParentsOf(LEDGER_BAD));
      eq([good.stamped, good.reads, good.calls.parents], [true, 0, 0], "#1349: …and the well-formed one proves it with no reads");
    }
  }

  // ── Two nights (EZK tn 2026-11-12/13, measured read-only). Night 1 stamps
  //    #7986's render: Richard's commits after it descend from it. Night 2's
  //    walk starts at that stamped watermark, so his commits sit BELOW
  //    tonight's merge #7997. Door43 cannot show they were pushed before
  //    tonight's render read (review A1), so tonight's stamp is withheld; it
  //    lands on a night when master converges on our render byte for byte.
  {
    const N1_READ = at("2026-11-12T05:31:00Z");
    const N2_READ = at("2026-11-13T05:40:00Z");
    const N1 = { sha: "43dc8d9a47", message: "bible-editor: 2CH twl → master (#7986)", ...OURS, date: "2026-11-12T05:36:37Z", parents: ["db52bc31ec"] };
    const N2 = { sha: "9f723ba215", message: "bible-editor: 2CH twl → master (#7997)", ...OURS, date: "2026-11-13T06:23:26Z", parents: ["cc799a717d"] };
    const NIGHTS = [
      { sha: "5dea704f45", message: "Re-applies note formatting", ...RICH, date: "2026-11-13T09:17:34Z", parents: ["c097884d61"] },
      { sha: "c097884d61", message: "another book", ...OURS, date: "2026-11-13T06:23:58Z", parents: ["9f723ba215"], touches: false },
      N2,
      { sha: "cc799a717d", message: "another book", ...OURS, date: "2026-11-13T06:20:00Z", parents: ["bea8b2764f"], touches: false },
      { sha: "bea8b2764f", message: "Puts a colon before the first numbered option", ...RICH, date: "2026-11-12T23:43:10Z", parents: ["f9ba77fbbf"] },
      { sha: "f9ba77fbbf", message: "Fixes option markers", ...RICH, date: "2026-11-12T23:40:13Z", parents: ["c7d0ee564f"] },
      { sha: "c7d0ee564f", message: "another book", ...RICH, date: "2026-11-12T23:30:00Z", parents: ["493d853c3b"], touches: false },
      { sha: "493d853c3b", message: "Merge bethoakes-tc-create-1 into master (#7993)", ...RICH, date: "2026-11-12T23:20:00Z", parents: ["229cc91e96"], touches: false },
      { sha: "229cc91e96", message: "Fixes broken bold markdown in notes", ...RICH, date: "2026-11-12T23:13:04Z", parents: ["28d471effb"] },
      { sha: "28d471effb", message: "another book", ...RICH, date: "2026-11-12T23:12:00Z", parents: ["1bacc91c3e"], touches: false },
      { sha: "1bacc91c3e", message: "Fixes cross-book Scripture links", ...RICH, date: "2026-11-12T23:10:53Z", parents: ["12d30afd62"] },
      { sha: "12d30afd62", message: "Standardizes punctuation", ...RICH, date: "2026-11-12T23:09:02Z", parents: ["41c5b6ccae"] },
      { sha: "41c5b6ccae", message: "another book", ...RICH, date: "2026-11-12T23:00:00Z", parents: ["968e3553d7"], touches: false },
      { sha: "968e3553d7", message: "Adds '; or ' between numbered AT options", ...RICH, date: "2026-11-12T22:38:44Z", parents: ["bff360f4b0"] },
      { sha: "bff360f4b0", message: "Puts a ; after one Alternate translation", ...RICH, date: "2026-11-12T22:32:48Z", parents: ["56b713a9c6"] },
      { sha: "56b713a9c6", message: "Validation errors", ...RICH, date: "2026-11-12T22:00:00Z", parents: ["37d86fbada"], touches: false },
      { sha: "37d86fbada", message: "another book", ...RICH, date: "2026-11-12T21:00:00Z", parents: ["43dc8d9a47"], touches: false },
      N1,
      // Between #7986 and the export before it (#7978, merged just after the
      // 11-11 watermark, so in the walk below #7986): nine en_tn commits to
      // other files (measured 2026-11-13, a repo-scoped listing from
      // 43dc8d9a47, every one single-parent).
      ...[
        ["db52bc31ec", "2026-11-12T05:36:08Z"],
        ["10b25eeb68", "2026-11-11T21:50:53Z"],
        ["95d279d64d", "2026-11-11T21:47:05Z"],
        ["219d9060a8", "2026-11-11T21:39:26Z"],
        ["ac3bf1cb88", "2026-11-11T21:38:13Z"],
        ["17592e4b52", "2026-11-11T21:11:13Z"],
        ["9c605de67e", "2026-11-11T20:21:19Z"],
        ["fdde7f087e", "2026-11-11T05:36:29Z"],
        ["2fcd2bc234", "2026-11-11T05:35:44Z"],
      ].map(([sha, date], i, all) => ({
        sha, message: "another book", ...RICH, date, parents: [all[i + 1]?.[0] ?? "aed698ce01"], touches: false,
      })),
      { sha: "aed698ce01", message: "bible-editor: 2CH twl → master (#7978)", ...OURS, date: "2026-11-11T05:35:28Z", parents: ["9d6d0b0a47"] },
    ];
    const { sqlite, env } = freshEnv();
    seedSync(sqlite, { oldEditId: 11, pushedEditId: 77, prNumber: 7986, readAt: N1_READ });
    const g = giteaGraph(NIGHTS);
    // Night 1 (11-13 05:46, before #7997 existed): only the commits up to then.
    const night1 = NIGHTS.filter((c) => at(c.date) < at("2026-11-13T05:46:00Z"));
    const g1 = giteaGraph(night1);
    const night1Reads = await stampReadsBy(() =>
      withFetch(g1.fetchImpl, () =>
        accountOwnPublishDeclineForTest(env, B, "twl", FILE, walkFrom(night1, OLD_WATERMARK), syncState(77, N1_READ)),
      ),
    );
    eq(watermark(sqlite), { confirmedAt: N1_READ, editId: 77 }, "#1349 night 1: Richard's commits after #7986 descend from it, so it is stamped");
    // The parents measured on Door43: above #7986, one lookup for each of the
    // six commits to other files between Richard's (56b713a9, 37d86fba,
    // 41c5b6cc, 28d471ef, c7d0ee56, 493d853c); below it, one for each of the
    // nine commits back to #7978.
    eq(night1Reads, 15, "#1349 night 1: …after 15 Door43 reads (the measured EZK tn shape: 6 above our merge, 9 below)");
    // Night 2: export #7997 recorded its render (read after Richard's commits).
    sqlite
      .prepare(
        `UPDATE book_resource_syncs SET pushed_read_at = ?1, pushed_pr_read_at = ?1, pushed_edit_id = 90, pushed_pr_number = 7997
          WHERE book = ?2 AND resource = 'twl'`,
      )
      .run(N2_READ, B);
    const night2Reason = await stampWithheldBy(() =>
      withFetch(g.fetchImpl, () =>
        accountOwnPublishDeclineForTest(env, B, "twl", FILE, walkFrom(NIGHTS, N1_READ), syncState(90, N2_READ)),
      ),
    );
    eq([watermark(sqlite), night2Reason], [{ confirmedAt: N1_READ, editId: 77 }, "human_before_merge"],
      "#1349 night 2: commits below tonight's merge withhold its stamp (no push-time evidence); night 1's stamp stands");

    // Night 1 again, from the dcs_commits ledger. Narrowed to commits that
    // touch the file, with parents only as recorded in parent_shas_json, it
    // costs what the live walk costs (15): one lookup per commit to another
    // file. Without recorded parents (rows from before migration 0078) every
    // commit is looked up, which passes the cap below our merge. With the
    // ledger's parents for every repo commit in its window, it costs nothing.
    const ledgerWalk = (withParents) => ({
      commits: walkFrom(night1, OLD_WATERMARK).commits.map(({ allParentShas, parentsCheck, ...c }) =>
        (withParents ? { ...c, allParentShas, parentsCheck } : c)),
      incomplete: false,
      incompleteReason: "",
    });
    for (const [label, withParents, repoParents, expectReads, expectReason] of [
      ["with recorded parents", true, undefined, 15, null],
      ["without parents", false, undefined, 20, "below_merge_unproven"],
      ["with every repo commit's parents", true, repoParentsOf(night1), 0, null],
    ]) {
      const fresh = freshEnv();
      seedSync(fresh.sqlite, { oldEditId: 11, pushedEditId: 77, prNumber: 7986, readAt: N1_READ });
      let reads = null;
      const reason = await stampWithheldBy(async () => {
        reads = await stampReadsBy(() =>
          withFetch(giteaGraph(night1).fetchImpl, () =>
            accountOwnPublishDeclineForTest(fresh.env, B, "twl", FILE, ledgerWalk(withParents), syncState(77, N1_READ), Date.now(), undefined, repoParents),
          ),
        );
      });
      eq([watermark(fresh.sqlite), reads, reason],
        [expectReason == null ? { confirmedAt: N1_READ, editId: 77 } : { confirmedAt: OLD_WATERMARK, editId: 11 }, expectReads, expectReason],
        `#1349 night 1 from the ledger ${label}: ${expectReason == null ? `stamped after ${expectReads} reads` : `withheld for "${expectReason}"`}`);
    }
  }

  // A failed ancestry read proves nothing: withhold.
  {
    const { sqlite, env } = freshEnv();
    seedSync(sqlite, { oldEditId: 11, pushedEditId: 77 });
    const g = giteaGraph(GRAPH_2CH);
    const failing = async (url) =>
      new URL(String(url)).searchParams.get("sha") === "master" || String(url).includes("/git/trees/")
        ? g.fetchImpl(url)
        : { ok: false, status: 500, headers: { get: () => null }, json: async () => ({}) };
    await withFetch(failing, () =>
      accountOwnPublishDeclineForTest(env, B, "twl", FILE, walkFrom(GRAPH_2CH, OLD_WATERMARK), syncState(77)),
    );
    eq(watermark(sqlite), { confirmedAt: OLD_WATERMARK, editId: 11 }, "#1349 a failed ancestry read withholds the stamp");
  }

  // Review C3: a parents lookup that fails proves nothing: withhold.
  {
    const { sqlite, env } = freshEnv();
    seedSync(sqlite, { oldEditId: 11, pushedEditId: 77 });
    const g = giteaGraph(GRAPH_2CH);
    const lookupFails = async (url) =>
      new URL(String(url)).pathname.includes("/commits/") && !new URL(String(url)).pathname.endsWith("/commits")
        ? { ok: false, status: 500, json: async () => ({}) }
        : g.fetchImpl(url);
    const reason = await stampWithheldBy(() =>
      withFetch(lookupFails, () =>
        accountOwnPublishDeclineForTest(env, B, "twl", FILE, walkFrom(GRAPH_2CH, OLD_WATERMARK), syncState(77)),
      ),
    );
    eq([watermark(sqlite), reason], [{ confirmedAt: OLD_WATERMARK, editId: 11 }, "read_failed"],
      "#1349 C3: a failed parents lookup withholds the stamp");
  }

  // Review A2: an ancestry read that hangs is cut off by a timeout, and one that
  // throws (an abort included) withholds the stamp; the decline accounting
  // still finishes (counter reset, no exception into the sync).
  {
    const { sqlite, env } = freshEnv();
    seedSync(sqlite, { oldEditId: 11, pushedEditId: 77 });
    sqlite.prepare(`UPDATE book_resource_syncs SET own_publish_declines = 2 WHERE book = ? AND resource = 'twl'`).run(B);
    const g = giteaGraph(GRAPH_2CH);
    const signals = [];
    const aborting = async (url, init) => {
      if (new URL(String(url)).searchParams.get("sha") === "master" || String(url).includes("/git/trees/")) return g.fetchImpl(url);
      signals.push(init?.signal ?? null);
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };
    let threw = null;
    const reason = await stampWithheldBy(async () => {
      try {
        await withFetch(aborting, () =>
          accountOwnPublishDeclineForTest(env, B, "twl", FILE, walkFrom(GRAPH_2CH, OLD_WATERMARK), syncState(77)),
        );
      } catch (e) {
        threw = e;
      }
    });
    eq(threw, null, "#1349 A2: an aborted ancestry read does not throw into the sync");
    eq([watermark(sqlite), reason], [{ confirmedAt: OLD_WATERMARK, editId: 11 }, "read_failed"], "#1349 A2: …and withholds the stamp");
    eq(signals.length > 0 && signals.every((s) => s instanceof AbortSignal), true, "#1349 A2: every ancestry read carries a timeout signal");
    eq(
      sqlite.prepare(`SELECT own_publish_declines AS d FROM book_resource_syncs WHERE book = ? AND resource = 'twl'`).get(B).d,
      0,
      "#1349 A2: …and the preserved verdict's counter reset still lands",
    );
  }
}
console.log("\n[merge_kept retire: standing flags come down, D1-only, and nothing else is touched]");
{
  // PROD SHAPE: JER tq 3:6 / 3:8 / 3:19, flagged merge_kept on 2026-08-29 against
  // bp-assistant's own evening push — the flag kind is retired (see the
  // keep_ai_master branch), and every standing one was minted on the very
  // measurement that retired it, so the sweep needs no Door43 walk to justify
  // the clear. Sibling kinds and tombstones must come through untouched.
  const { sqlite, env } = freshEnv();
  const seed = (id, kind, reason, deletedAt = null) =>
    sqlite
      .prepare(
        `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, version,
                              review_kind, review_reason, review_master_json, updated_at, deleted_at)
         VALUES (?, ?, 3, 6, '3:6', 'q', 'r', 4, ?, ?, ?, 1000, ?)`,
      )
      .run(id, BOOK, kind, reason, kind ? JSON.stringify({ ref_raw: "3:6", response: "Door43's AI response" }) : null, deletedAt);
  seed("mk01", "merge_kept", "Your response was kept over Door43's, and the next export…");
  seed("mk02", "merge_kept", "Your question was kept over Door43's, and the next export…");
  seed("mk99", "merge_kept", "kept, on a tombstone", 999);
  seed("mc01", "merge_conflict", "A Door43 edit to this row's response was merged over your app-side change.");
  seed("nb01", "merge_no_base", "Nothing was overwritten. Check this row against Door43's version…");
  seed("ok01", null, null);

  let fetches = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetches++;
    throw new Error("the retire must not walk Door43");
  };
  let result;
  try {
    result = await retireMergeKeptFlags(env);
  } finally {
    globalThis.fetch = realFetch;
  }
  eq(result.flagged, 2, "the two live merge_kept rows are found (the tombstone is not)");
  eq(result.cleared, 2, "…and both are retired");
  eq(fetches, 0, "…without a single Gitea fetch: the mint was the measurement");

  const byId = Object.fromEntries(
    sqlite
      .prepare(
        `SELECT id, review_kind, review_reason, review_master_json, version, updated_at,
                last_change_action, last_change_source, last_change_actor FROM tq_rows`,
      )
      .all()
      .map((r) => [r.id, r]),
  );
  eq(byId.mk01.review_kind, null, "mk01's flag is gone");
  eq(
    [byId.mk01.last_change_action, byId.mk01.last_change_source, byId.mk01.last_change_actor],
    ["review_clear", "system", "nightly merge_kept flag retirement"],
    "…stamped as unattended housekeeping, not as a Door43 sync (Door43 had no part in it)",
  );
  eq(byId.ok01.last_change_source, null, "…and an untouched row's provenance is untouched");
  eq(byId.mk01.review_reason, null, "…reason too");
  eq(byId.mk01.review_master_json, null, "…and its snapshot");
  eq(byId.mk02.review_kind, null, "mk02's flag is gone");
  eq([byId.mk01.version, byId.mk02.version], [4, 4], "…with no version bump, so an open editor's If-Match still holds");
  eq(byId.mk01.updated_at > 1000, true, "…updated_at moves, like every other flag clear");
  eq(byId.mk99.review_kind, "merge_kept", "a tombstoned row is never touched");
  eq(byId.mc01.review_kind, "merge_conflict", "a master-wins flag (a Door43 human may be behind it) stays");
  eq(byId.nb01.review_kind, "merge_no_base", "an unattributable flag stays for its own clear");
  eq(byId.ok01.updated_at, 1000, "an unflagged row is not written at all");

  const logs = sqlite
    .prepare(`SELECT row_key, payload_json FROM edit_log WHERE action = 'sync_clear_review' ORDER BY row_key`)
    .all();
  eq(logs.map((l) => l.row_key), ["mk01", "mk02"], "one audit row per retired flag");
  const payload = JSON.parse(logs[0].payload_json);
  eq(payload.review_kind, "merge_kept", "…naming the kind that was retired");
  eq(JSON.parse(payload.review_master_json).response, "Door43's AI response", "…and carrying the snapshot the flag was about");
  eq(payload.evidence.retired_kind, true, "…marked as a kind retirement, not a lineage-justified clear");

  // Idempotent: the next night finds nothing and writes nothing.
  const again = await retireMergeKeptFlags(env);
  eq(again.flagged, 0, "a second pass finds no standing merge_kept flag");
  eq(again.cleared, 0, "…and clears nothing");
  eq(
    sqlite.prepare(`SELECT COUNT(*) AS n FROM edit_log WHERE action = 'sync_clear_review'`).all()[0].n,
    2,
    "…and adds no audit rows",
  );
}

// ── Issue #728 journey: bridge in the app → export confirms → un-bridged on ──
// Door43 → the reimport splits D1 to match and the watermark advances.
//
// Drives the REAL route SQL for the bridge (verseBridge.ts's constants, the
// exact four-statement batch verses.ts issues, edit_log rows with NULL source),
// the REAL book_resource_syncs columns the export stamps, and the REAL
// applyVerseRows. This is the HIGH row of the #728 table — before #728 the
// bridgeCover skip fired here and the human's Door43 un-bridge was silently
// reverted by the next export.
console.log("\n[#728 journey: an exported bridge a human un-bridged on Door43 is split back, and the watermark moves]");
{
  const { env, sqlite } = freshEnv();
  const CH = 3;
  const ULT = "ULT";
  const text = (t) => JSON.stringify({ verseObjects: [{ type: "text", text: t }] });
  const rows = () =>
    sqlite
      .prepare(`SELECT verse, verse_end, plain_text, version, last_change_action FROM verses WHERE book = ? AND bible_version = ? AND chapter = ? ORDER BY verse`)
      .all(BOOK, ULT, CH);
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7, 'translator')`).run();
  // (1) Imported plain verses — the bootstrap import writes no edit_log rows.
  const ins = sqlite.prepare(
    `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version)
     VALUES (?, ?, ?, NULL, ?, ?, ?, 1)`,
  );
  ins.run(BOOK, CH, 1, ULT, text("one"), "one");
  ins.run(BOOK, CH, 2, ULT, text("two"), "two");

  // (2) A translator bridges 1+2 in the app — verses.ts's batch, verbatim shape.
  const merged = JSON.stringify({ verseObjects: [{ type: "text", text: "one" }, { type: "text", text: " " }, { type: "text", text: "two" }] });
  const startKey = `${BOOK}/${CH}/1/${ULT}`;
  const nextKey = `${BOOK}/${CH}/2/${ULT}`;
  const up = sqlite
    .prepare(BRIDGE_UPDATE_START_SQL)
    .run(merged, 2, 1000, 7, "bridge", "user", "translator", BOOK, CH, 1, ULT, 1, 2, 1, "one two");
  sqlite.prepare(BRIDGE_DELETE_NEXT_SQL).run(BOOK, CH, 2, ULT);
  sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json)
       SELECT 'verse', ?1, ?2, ?3, ?4, ?5, 'bridge', ?6 WHERE changes() > 0`,
    )
    .run(startKey, BOOK, 7, 1, 2, JSON.stringify({ content: JSON.parse(merged), verse_end: 2 }));
  sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json)
       SELECT 'verse', ?1, ?2, ?3, ?4, NULL, 'delete', ?5 WHERE changes() > 0`,
    )
    .run(nextKey, BOOK, 7, 1, JSON.stringify({ content: JSON.parse(text("two")), absorbed_into: 1 }));
  eq(up.changes, 1, "the in-app bridge landed");
  eq(rows().map((r) => [r.verse, r.verse_end, r.version]), [[1, 2, 2]], "D1 holds one 1-2 row at v2");

  // (3) The export ships it and is later CONFIRMED on master: the boundary is
  // MAX(edit_log.id) at that export's D1 read (exportWorkflow.ts buildResource
  // → recordPushedRender), stamped with master_confirmed_at.
  const boundary = sqlite.prepare(`SELECT MAX(id) AS m FROM edit_log`).get().m;
  sqlite
    .prepare(
      `INSERT INTO book_resource_syncs (book, resource, source_sha, synced_at, origin, master_confirmed_at, master_confirmed_edit_id)
       VALUES (?, 'ult', 'sha-before', ?, 'export', ?, ?)`,
    )
    .run(BOOK, Math.floor(FIXED_NOW_MS / 1000) - 3600, Math.floor(FIXED_NOW_MS / 1000) - 3600, boundary);

  // (4) A human un-bridges on Door43 (their commit is in the lineage), and the
  // nightly reimport arrives with the watermark read the way getMasterConfirmedAt does.
  const wm = sqlite
    .prepare(`SELECT master_confirmed_at, master_confirmed_edit_id FROM book_resource_syncs WHERE book = ? AND resource = 'ult'`)
    .get(BOOK);
  const cutoff = { confirmedAt: wm.master_confirmed_at, editId: wm.master_confirmed_edit_id, lineage: HUMAN_LINEAGE };
  const master = [
    { chapter: CH, verse: 1, verseEnd: null, contentJson: text("one, corrected"), plainText: "one, corrected" },
    { chapter: CH, verse: 2, verseEnd: null, contentJson: text("two"), plainText: "two" },
  ];
  const counts = await applyVerseRowsForTest(env, BOOK, ULT, master, null, cutoff, false);

  eq(rows().map((r) => [r.verse, r.verse_end, r.plain_text, r.version, r.last_change_action]),
    [[1, null, "one, corrected", 3, "sync_split"], [2, null, "two", 2, "sync_split"]],
    "D1 is split back to master's two verses; 2 comes back ABOVE its deleted v1");
  eq(counts.structure_adopted, 1, "one structural adoption");
  eq(counts.merge_adopted, 1, "the start row's text adopted through the ordinary merge");
  eq(counts.structure_overlap, 0, "the chapter is structurally clean");
  eq(counts.apply_incomplete ?? false, false, "nothing was left half-applied");
  eq(counts.errors, [], "no batch errors");
  const audit2 = sqlite.prepare(`SELECT action, prev_version, new_version FROM edit_log WHERE row_key = ? ORDER BY id`).all(nextKey);
  eq(audit2.map((a) => [a.action, a.prev_version, a.new_version]), [["delete", 1, null], ["create", null, 2]],
    "verse 2's history: absorbed by the app, recreated by the sync above the deleted version");
  const flags = sqlite.prepare(`SELECT verse, action FROM verse_merge_conflicts WHERE book = ? AND resource = 'ult' ORDER BY verse`).all(BOOK);
  eq(flags, [{ verse: 1, action: "adopt" }], "a clean adopt audit row on the start verse only");

  // (5) The watermark advances: the gate accepts these counts and the stored
  // row records the new SHA as a reimport.
  eq(shouldRecordResourceSync(counts), true, "the sync gate accepts the run");
  await recordResourceSync(env, BOOK, "ult", "sha-after", "reimport");
  const stored = sqlite.prepare(`SELECT source_sha, origin FROM book_resource_syncs WHERE book = ? AND resource = 'ult'`).get(BOOK);
  eq([stored.source_sha, stored.origin], ["sha-after", "reimport"], "…and the stored watermark moved");

  // (6) The next night finds both sides agreeing and writes nothing. Verse 1
  // stays translator-owned after the adoption (step 7 leaves updated_by set on
  // purpose), so it routes through the merge as keep_converged → skipped_edited;
  // the recreated verse 2 is master-owned and a plain skipped_noop.
  const again = await applyVerseRowsForTest(env, BOOK, ULT, master, null, cutoff, false);
  eq(
    [again.skipped_noop, again.skipped_edited, again.updated, again.inserted, again.merge_adopted, again.structure_adopted],
    [1, 1, 0, 0, 0, 0],
    "idempotent: one no-op, one converged edited row, no structural decision",
  );
  eq(rows().map((r) => r.version), [3, 2], "…and no version moved");
}

// ── Issue #1090: a locked book's frozen ancestor must not turn the sync's own
// earlier adoption into a false "both changed" flag ─────────────────────────
// A locked book skips the export, so master_confirmed_at never advances and the
// ancestor reconstructTsvBases folds stays at the last pre-lock export. Night 1
// Door43 moves a field v0 -> v1 and the sync adopts it cleanly; night 2 Door43
// moves it to v2. D1's v1 came only from the sync itself, which wrote Door43's
// own value, so D1 did not move: night 2 must be a clean adopt with no flag. A
// real app or AI edit after the sync's adoption must still flag.
console.log("\n[#1090: locked book, Door43 edits a field on two nights]");
{
  const HAS_HUMAN = {
    mayHoldHumanEdit: true, hasHumanCommit: true, incomplete: false, incompleteReason: "",
    counts: { ours: 1, ai: 0, human: 1 }, humanShas: ["abc123"],
  };
  const seed = (sqlite, { locked }) => {
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7007, 'translator')`).run();
    // Translator-owned row (updated_by set), so it reaches the three-way merge.
    sqlite
      .prepare(
        `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, quote, question, response, sort_order, updated_by, version)
         VALUES ('lk01', ?, 1, 2, '1:2', null, 'the question', 'v0', 10, 7, 3)`,
      )
      .run(BOOK);
    // The ancestor: what the last export (before the lock) published.
    const e = sqlite
      .prepare(
        `INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at)
         VALUES ('tq', 'lk01', ?, 'create', ?, 100)`,
      )
      .run(BOOK, JSON.stringify({ chapter: 1, verse: 2, ref_raw: "1:2", question: "the question", response: "v0" }));
    if (locked) sqlite.prepare(`INSERT INTO book_locks (book, locked, reason) VALUES (?, 1, 'test lock')`).run(BOOK);
    return Number(e.lastInsertRowid);
  };
  const master = (response) => ({
    id: "lk01", idCoerced: false, refRaw: "1:2", chapter: 1, verse: 2,
    occurrence: null, tags: null, quote: null, question: "the question", response,
  });
  const readRow = (sqlite) =>
    sqlite.prepare(`SELECT response, review_kind, review_reason, version FROM tq_rows WHERE id='lk01'`).all()[0];
  // A later D1 edit to the response by someone other than the sync. `source`
  // null is a human PATCH (rows.ts), 'ai_pipeline' an AI auto-apply.
  const appEdit = (sqlite, value, source) => {
    const v = readRow(sqlite).version;
    sqlite.prepare(`UPDATE tq_rows SET response = ?, version = ? WHERE id = 'lk01'`).run(value, v + 1);
    sqlite
      .prepare(
        `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, source, created_at)
         VALUES ('tq', 'lk01', ?, 7, ?, ?, 'update', ?, ?, 300)`,
      )
      .run(BOOK, v, v + 1, JSON.stringify({ response: value }), source);
  };
  const night = (env, boundary, response) =>
    applyTsvRows(env, BOOK, "tq", [master(response)], null, { confirmedAt: 200, editId: boundary, lineage: HAS_HUMAN });

  // A. Locked, no app edit between the two nights: both nights adopt cleanly.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seed(sqlite, { locked: true });
    const n1 = await night(env, boundary, "v1");
    eq([readRow(sqlite).response, n1.merge_adopted, n1.merge_conflicts], ["v1", 1, 0], "locked night 1: Door43's v1 adopted cleanly");
    const syncLog = sqlite
      .prepare(`SELECT action, source FROM edit_log WHERE row_key = 'lk01' ORDER BY id DESC LIMIT 1`)
      .all()[0];
    eq([syncLog.action, syncLog.source], ["update", "dcs_reimport"], "…and the adoption is logged as the sync's own write");
    const n2 = await night(env, boundary, "v2");
    const row = readRow(sqlite);
    eq(row.response, "v2", "locked night 2: Door43's v2 lands");
    eq([n2.merge_adopted, n2.merge_conflicts, n2.merge_master_wins], [1, 0, 0], "…as a clean adopt, not a both-changed conflict");
    eq(row.review_kind, null, "…and the row is NOT flagged: nobody in the app changed it");
  }

  // B. Locked, a translator edits the response between the nights: still flagged.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seed(sqlite, { locked: true });
    await night(env, boundary, "v1");
    appEdit(sqlite, "the translator's edit", null);
    const n2 = await night(env, boundary, "v2");
    const row = readRow(sqlite);
    eq(row.response, "v2", "locked + app edit: Door43 still wins");
    eq([n2.merge_conflicts, n2.merge_master_wins], [1, 1], "…counted as a both-changed master win");
    eq(row.review_kind, "merge_conflict", "…and the row IS flagged");
    eq(
      row.review_reason.startsWith("A Door43 edit to this row's response was merged over a different change saved in the app."),
      true,
      "…with wording that claims only what was measured",
    );
    // C'. The night after, Door43 moves it again with no further app edit: the
    // sync's night-2 write is the newest shared value, so this is clean.
    const n3 = await night(env, boundary, "v3");
    eq([readRow(sqlite).response, n3.merge_conflicts], ["v3", 0], "…and the next Door43 edit after that adopts without a new conflict");
  }

  // C. Locked, an AI auto-apply writes the response between the nights, and a
  //    translator then edits the question. (With the AI write as the row's
  //    LATEST edit the row is AI-only and the pre-existing update_ai path
  //    overwrites it from master without reaching this merge at all; the
  //    translator's later edit is what routes it here.) The AI's response is
  //    not the sync's write, so it is still a both-changed field: flagged.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seed(sqlite, { locked: true });
    await night(env, boundary, "v1");
    appEdit(sqlite, "the AI's rewrite", "ai_pipeline");
    sqlite.prepare(`UPDATE tq_rows SET question = 'the translator''s question' WHERE id = 'lk01'`).run();
    sqlite
      .prepare(
        `INSERT INTO edit_log (kind, row_key, book, user_id, action, payload_json, source, created_at)
         VALUES ('tq', 'lk01', ?, 7, 'update', ?, NULL, 310)`,
      )
      .run(BOOK, JSON.stringify({ question: "the translator's question" }));
    const n2 = await night(env, boundary, "v2");
    const row = readRow(sqlite);
    eq([row.response, n2.merge_conflicts, row.review_kind], ["v2", 1, "merge_conflict"], "locked + AI edit: Door43 wins, flagged");
  }

  // D. Unlocked control: the same two nights keep the pre-#1090 outcome (the
  //    export, not the sync, advances an unlocked book's ancestor).
  {
    const { sqlite, env } = freshEnv();
    const boundary = seed(sqlite, { locked: false });
    await night(env, boundary, "v1");
    const n2 = await night(env, boundary, "v2");
    const row = readRow(sqlite);
    eq([row.response, n2.merge_conflicts, row.review_kind], ["v2", 1, "merge_conflict"], "unlocked: behavior unchanged");
  }
}

// ── #1090 review C1: a row already flagged with the PRE-#1090 wording that
// conflicts again on a later sync. The flag rides the adoption write, so the
// row takes exactly ONE version bump whether or not the reason is rewritten;
// the rewrite replaces the old wording, which claimed an app-side change.
console.log("\n[#1090 C1: re-flag of a row carrying the old merge_conflict wording]");
{
  const { sqlite, env } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7007, 'translator')`).run();
  const OLD = "A Door43 edit to this row's response was merged over your app-side change. Please double-check it.";
  sqlite
    .prepare(
      `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, quote, question, response, sort_order, updated_by, version,
                            review_kind, review_reason)
       VALUES ('c1r1', ?, 1, 2, '1:2', null, 'the question', 'the app value', 10, 7, 5, 'merge_conflict', ?)`,
    )
    .run(BOOK, OLD);
  const e = sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at)
       VALUES ('tq', 'c1r1', ?, 'create', ?, 100)`,
    )
    .run(BOOK, JSON.stringify({ chapter: 1, verse: 2, ref_raw: "1:2", question: "the question", response: "v0" }));
  const counts = await applyTsvRows(
    env, BOOK, "tq",
    [{ id: "c1r1", idCoerced: false, refRaw: "1:2", chapter: 1, verse: 2, occurrence: null, tags: null, quote: null,
       question: "the question", response: "Door43's v2" }],
    null,
    { confirmedAt: 200, editId: Number(e.lastInsertRowid), lineage: {
      mayHoldHumanEdit: true, hasHumanCommit: true, incomplete: false, incompleteReason: "",
      counts: { ours: 1, ai: 0, human: 1 }, humanShas: ["abc123"],
    } },
  );
  const row = sqlite.prepare(`SELECT response, review_kind, review_reason, version FROM tq_rows WHERE id='c1r1'`).all()[0];
  eq([row.response, counts.merge_conflicts, row.review_kind], ["Door43's v2", 1, "merge_conflict"], "C1: still a master-wins conflict");
  eq(row.version, 6, "C1: one version bump, from the adoption write the flag rides on");
  eq(row.review_reason.startsWith("A Door43 edit to this row's response was merged over a different change saved in the app."), true,
    "C1: the old wording is replaced in that same write");
}

// ── #1090 review C2: a locked book's NON-provisional row with no ancestor at
// or below the boundary (no create in edit_log: aged out, or predates it).
// Before #1090 it stayed keep_no_base with a merge_no_base flag. Now the
// sync's own later write is its ancestor for the fields that write named,
// so Door43's next edit to such a field adopts cleanly. Unlocked: unchanged.
console.log("\n[#1090 C2: locked book, no ancestor below the boundary]");
for (const locked of [true, false]) {
  const { sqlite, env } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7007, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, quote, question, response, sort_order, updated_by, version)
       VALUES ('c2r1', ?, 1, 2, '1:2', null, 'the question', 'v1', 10, 7, 4)`,
    )
    .run(BOOK);
  // Boundary marker on another row; c2r1 has nothing at or below it.
  const b = sqlite
    .prepare(`INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at) VALUES ('tq', 'other', ?, 'create', '{}', 100)`)
    .run(BOOK);
  // The sync's earlier adoption of Door43's v1, above the boundary.
  sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, action, payload_json, source, created_at)
       VALUES ('tq', 'c2r1', ?, 'update', ?, 'dcs_reimport', 250)`,
    )
    .run(BOOK, JSON.stringify({ response: "v1" }));
  if (locked) sqlite.prepare(`INSERT INTO book_locks (book, locked, reason) VALUES (?, 1, 'test lock')`).run(BOOK);
  const counts = await applyTsvRows(
    env, BOOK, "tq",
    [{ id: "c2r1", idCoerced: false, refRaw: "1:2", chapter: 1, verse: 2, occurrence: null, tags: null, quote: null,
       question: "the question", response: "v2" }],
    null,
    { confirmedAt: 200, editId: Number(b.lastInsertRowid), lineage: {
      mayHoldHumanEdit: true, hasHumanCommit: true, incomplete: false, incompleteReason: "",
      counts: { ours: 1, ai: 0, human: 1 }, humanShas: ["abc123"],
    } },
  );
  const row = sqlite.prepare(`SELECT response, review_kind FROM tq_rows WHERE id='c2r1'`).all()[0];
  if (locked) {
    eq([row.response, counts.merge_adopted, counts.merge_no_base, counts.merge_conflicts, row.review_kind],
      ["v2", 1, 0, 0, null], "C2 locked: the sync's write is the ancestor; Door43's v2 adopts cleanly, no flag");
  } else {
    eq([row.response, counts.merge_no_base, row.review_kind],
      ["v1", 1, "merge_no_base"], "C2 unlocked: unchanged, keep_no_base with a merge_no_base flag");
  }
}

console.log("\n[#1255: a restore_maintainer_cleanup repair is part of the TSV merge ancestor — real applyTsvRows]");
{
  // The 2026-11-03 shape (HOS vy1x, ISA frjp / l4er, MIC vge6). A translator's
  // note carried a markdown defect; the 2026-08-11 data repair put the Door43
  // maintainer's fixed text back and logged it as restore_maintainer_cleanup
  // with a `{fields: [{field, from, to}]}` payload. D1 and Door43 then agreed on
  // the fixed text. When Door43 later reworded the note (en_tn #7940), the fold
  // skipped the repair, took the defective text as the ancestor, read D1 as
  // changed too, and flagged a merge_conflict nobody caused.
  //
  // ABLATION: drop 'restore_maintainer_cleanup' from TSV_ANCESTOR_ACTIONS (or
  // the contentPayload call in foldTsvBase) and the first case flags again.
  const DEFECT = "as if they were **strangers** who would *swallow it up** or eat it all.";
  const REPAIRED = "as if they were **strangers** who would **swallow it up** or eat it all.";
  const REWORDED = "as if they were **strangers** who would **swallow it up**. If this meaning would not be clear in your language, you could use a comparable expression.";
  const seed = (sqlite) => {
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7007, 'translator')`).run();
    sqlite
      .prepare(
        `INSERT INTO tn_rows (id, book, chapter, verse, ref_raw, note, sort_order, updated_by, version)
         VALUES ('rm01', ?, 8, 7, '8:7', ?, 10, 7, 4)`,
      )
      .run(BOOK, REPAIRED);
    const log = sqlite.prepare(
      `INSERT INTO edit_log (kind, row_key, book, action, payload_json, source, created_at)
       VALUES ('tn', 'rm01', ?, ?, ?, ?, ?)`,
    );
    log.run(BOOK, "create", JSON.stringify({ chapter: 8, verse: 7, ref_raw: "8:7", note: "first draft" }), "ai_pipeline", 100);
    log.run(BOOK, "update", JSON.stringify({ note: DEFECT }), null, 110);
    const repair = log.run(
      BOOK,
      "restore_maintainer_cleanup",
      JSON.stringify({ incident: "test-cleanup", fields: [{ field: "note", from: DEFECT, to: REPAIRED }] }),
      "data_repair",
      150,
    );
    return Number(repair.lastInsertRowid);
  };
  const masterTn = (note) => ({
    id: "rm01", idCoerced: false, refRaw: "8:7", chapter: 8, verse: 7,
    occurrence: null, tags: null, support_reference: null, quote: null, note,
  });
  const lineage = {
    mayHoldHumanEdit: true, hasHumanCommit: true, incomplete: false, incompleteReason: "",
    counts: { ours: 1, ai: 0, human: 1 }, humanShas: ["fa8da064aa"],
  };
  const readRow = (sqlite) =>
    sqlite.prepare(`SELECT note, review_kind, version FROM tn_rows WHERE book = ? AND id = 'rm01'`).all(BOOK)[0];

  // 1. Nobody touched the row in the app after the repair: Door43's rewording
  //    adopts cleanly, with no flag.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seed(sqlite);
    const counts = await applyTsvRows(env, BOOK, "tn", [masterTn(REWORDED)], null, {
      confirmedAt: 200, editId: boundary, lineage,
    });
    const row = readRow(sqlite);
    eq(row.note, REWORDED, "Door43's rewording lands");
    eq(row.review_kind, null, "…and the row is NOT flagged: the repair's text is the ancestor, so only Door43 moved");
    eq(counts.merge_conflicts, 0, "…no merge_conflicts counted");
    eq(counts.merge_adopted, 1, "…counted as one clean adoption");
  }

  // 2. The fix must not hide a real conflict: a translator edit AFTER the
  //    boundary still collides with Door43's rewording and is still flagged.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seed(sqlite);
    sqlite.prepare(`UPDATE tn_rows SET note = 'the translator''s later wording', version = 5 WHERE book = ? AND id = 'rm01'`).run(BOOK);
    sqlite
      .prepare(
        `INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at)
         VALUES ('tn', 'rm01', ?, 'update', ?, 300)`,
      )
      .run(BOOK, JSON.stringify({ note: "the translator's later wording" }));
    const counts = await applyTsvRows(env, BOOK, "tn", [masterTn(REWORDED)], null, {
      confirmedAt: 200, editId: boundary, lineage,
    });
    const row = readRow(sqlite);
    eq(row.review_kind, "merge_conflict", "a translator edit after the boundary still flags a merge_conflict");
    eq(counts.merge_conflicts, 1, "…counted as one conflict");
  }

  // 3. The data-loss direction #1255 names: a translator edits the row after
  //    the boundary and Door43 is untouched (still the repaired text). Before
  //    the fix the stale ancestor made master's unchanged note read as a Door43
  //    edit, so master overwrote the translator. Now only D1 moved: keep it.
  //
  //    ABLATION: same as case 1; without the fix this row's note becomes
  //    REPAIRED and it is flagged merge_conflict.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seed(sqlite);
    sqlite.prepare(`UPDATE tn_rows SET note = 'the translator''s later wording', version = 5 WHERE book = ? AND id = 'rm01'`).run(BOOK);
    sqlite
      .prepare(
        `INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at)
         VALUES ('tn', 'rm01', ?, 'update', ?, 300)`,
      )
      .run(BOOK, JSON.stringify({ note: "the translator's later wording" }));
    const counts = await applyTsvRows(env, BOOK, "tn", [masterTn(REPAIRED)], null, {
      confirmedAt: 200, editId: boundary, lineage,
    });
    const row = readRow(sqlite);
    eq(row.note, "the translator's later wording", "a translator edit with Door43 untouched is KEPT, not overwritten by master");
    eq(row.review_kind, null, "…and not flagged");
    eq(counts.merge_conflicts, 0, "…no merge_conflicts counted");
  }
}

// ── #1347 (decision A): preserve blocks the AI note writer only ─────────────
// The incident: Richard Mahn fixed punctuation in 56 preserved EZK/JER notes on
// Door43 (2026-11-12). D1 still held the previously exported text, the sync
// skipped every preserved row outright, and the next export rendered D1 over
// master, reverting his fixes with no flag. EZK 40:6 `ytm6` is the shape below.
console.log("\n[#1347: a preserved note takes a person's Door43 fix, never the AI's]");
{
  const BASE = "…Alternate translation: [one reed wide] (2) [one reed deep]";
  const RICHARD = "…Alternate translation: [one reed wide]; or (2) [one reed deep]";
  const seed = (sqlite, { note = BASE, preserve = 1, hint = 0, reviewKind = null } = {}) => {
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7007, 'translator')`).run();
    sqlite
      .prepare(
        `INSERT INTO tn_rows (id, book, chapter, verse, ref_raw, note, sort_order, updated_by, version, preserve, hint, review_kind)
         VALUES ('ytm6', ?, 40, 6, '40:6', ?, 10, 7, 3, ?, ?, ?)`,
      )
      .run(BOOK, note, preserve, hint, reviewKind);
    // The ancestor: what D1 held when our export last landed on master.
    const e = sqlite
      .prepare(
        `INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at)
         VALUES ('tn', 'ytm6', ?, 'create', ?, 100)`,
      )
      .run(BOOK, JSON.stringify({ chapter: 40, verse: 6, ref_raw: "40:6", note: BASE }));
    return Number(e.lastInsertRowid);
  };
  const masterTn = (note, { chapter = 40, verse = 6, refRaw = "40:6", quote = null } = {}) => ({
    id: "ytm6", idCoerced: false, refRaw, chapter, verse,
    occurrence: null, tags: null, support_reference: null, quote, note,
  });
  // Richard's night: six human commits to the file, so the per-verse refs were
  // never mapped (the refine cap is 3), and no AI push in the window.
  const HUMAN = {
    mayHoldHumanEdit: true, hasHumanCommit: true, incomplete: false, incompleteReason: "",
    counts: { ours: 1, ai: 0, human: 6 }, humanUnsure: 0, humanShas: ["bff360f4"],
    refsComplete: false, humanRefs: [], refsReason: "too_many_human_commits",
  };
  const AI_ONLY = {
    mayHoldHumanEdit: false, hasHumanCommit: false, incomplete: false, incompleteReason: "",
    counts: { ours: 1, ai: 1, human: 0 }, humanShas: [],
  };
  const MIXED = { ...HUMAN, counts: { ours: 1, ai: 1, human: 1 }, refsComplete: true, humanRefs: ["40:6"], refsReason: "" };
  const readRow = (sqlite) =>
    sqlite
      .prepare(`SELECT note, preserve, hint, review_kind, review_reason, review_master_json, version FROM tn_rows WHERE book = ? AND id = 'ytm6'`)
      .all(BOOK)[0];

  // (1) One-sided human Door43 edit: adopted, and the note stays preserved.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seed(sqlite);
    const counts = await applyTsvRows(env, BOOK, "tn", [masterTn(RICHARD)], null, {
      confirmedAt: 200, editId: boundary, lineage: HUMAN,
    });
    const row = readRow(sqlite);
    eq(row.note, RICHARD, "(1) a person's Door43 fix to a preserved note is adopted");
    eq(row.preserve, 1, "(1) …and the note stays marked Preserve");
    eq(row.review_kind, null, "(1) …with no flag: only master moved");
    eq(counts.merge_adopted, 1, "(1) …counted as an adoption");
    eq(counts.apply_incomplete, false, "(1) …and the write landed (no 0-change against a preserve = 0 guard)");
    eq(row.version, 4, "(1) …one version bump");
    // The export renders D1, which now equals master, so it has nothing to
    // revert. A second run of the same night is a no-op.
    const again = await applyTsvRows(env, BOOK, "tn", [masterTn(RICHARD)], null, {
      confirmedAt: 200, editId: boundary, lineage: HUMAN,
    });
    eq(again.skipped_noop, 1, "(1) a rerun sees D1 == master: no-op");
    eq(readRow(sqlite).version, 4, "(1) …and bumps no version");
  }

  // (2) Both sides changed the note: master wins, flagged merge_conflict, preserve kept.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seed(sqlite, { note: "the translator's own rewording" });
    const counts = await applyTsvRows(env, BOOK, "tn", [masterTn(RICHARD)], null, {
      confirmedAt: 200, editId: boundary, lineage: HUMAN,
    });
    const row = readRow(sqlite);
    eq(row.note, RICHARD, "(2) both changed: the Door43 version wins");
    eq(row.review_kind, "merge_conflict", "(2) …and the note is flagged for the translator");
    eq(row.preserve, 1, "(2) …still preserved");
    eq(counts.merge_master_wins, 1, "(2) …counted as a master-wins flag");
    eq(counts.apply_incomplete, false, "(2) …and the write landed");
  }

  // (3) The AI note writer moved master: blocked, unflagged, untouched (today's behavior).
  {
    const { sqlite, env } = freshEnv();
    const boundary = seed(sqlite);
    const counts = await applyTsvRows(env, BOOK, "tn", [masterTn("the AI run's note")], null, {
      confirmedAt: 200, editId: boundary, lineage: AI_ONLY,
    });
    const row = readRow(sqlite);
    eq(row.note, BASE, "(3) an AI-authored master change never reaches a preserved note");
    eq(row.review_kind, null, "(3) …and nothing is flagged, as before");
    eq(row.version, 3, "(3) …no write at all");
    eq(counts.merge_adopted, 0, "(3) …no adoption counted");
    eq(counts.skipped_edited, 1, "(3) …a plain skipped_edited");
  }

  // (4) Author unknown: D1 kept AND flagged. Each shape the sync cannot attribute.
  for (const [label, lineage] of [
    ["no lineage", null],
    ["incomplete walk", { ...HUMAN, incomplete: true, incompleteReason: "page_cap" }],
    ["human + AI in the window", MIXED],
    ["counts absent", { ...HUMAN, counts: undefined }],
  ]) {
    const { sqlite, env } = freshEnv();
    const boundary = seed(sqlite);
    const counts = await applyTsvRows(env, BOOK, "tn", [masterTn("someone's Door43 note")], null, {
      confirmedAt: 200, editId: boundary, lineage,
    });
    const row = readRow(sqlite);
    eq(row.note, BASE, `(4 ${label}) the editor's text is kept`);
    eq(row.preserve, 1, `(4 ${label}) …still preserved`);
    eq(row.review_kind, "merge_no_base", `(4 ${label}) …and the note is flagged for review`);
    eq(String(row.review_reason).startsWith("Kept this preserved note's text"), true, `(4 ${label}) …leading with what happened`);
    eq(JSON.parse(row.review_master_json ?? "{}")?.note, "someone's Door43 note", `(4 ${label}) …carrying Door43's version`);
    eq(counts.preserved_held, 1, `(4 ${label}) …counted as preserved_held`);
    eq(counts.merge_no_base, 0, `(4 ${label}) …not as a missing-ancestor row`);
    eq(counts.merge_adopted, 0, `(4 ${label}) …and never as an adoption`);
    eq(counts.apply_incomplete, false, `(4 ${label}) …the flag write landed`);
    // A rerun the same night must not re-stamp the flag (no version churn).
    const v = row.version;
    await applyTsvRows(env, BOOK, "tn", [masterTn("someone's Door43 note")], null, {
      confirmedAt: 200, editId: boundary, lineage,
    });
    eq(readRow(sqlite).version, v, `(4 ${label}) …and a rerun bumps no version`);
  }

  // (4b) Unknown, but master never moved this row's content: nothing to flag.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seed(sqlite, { note: "the translator's own rewording" });
    const counts = await applyTsvRows(env, BOOK, "tn", [masterTn(BASE)], null, {
      confirmedAt: 200, editId: boundary, lineage: null,
    });
    const row = readRow(sqlite);
    eq(row.note, "the translator's own rewording", "(4b) only D1 moved: kept");
    eq(row.review_kind, null, "(4b) …and not flagged: Door43 holds nothing new");
    eq(counts.preserved_held, 0, "(4b) …not counted as held");
  }

  // (5) hint and trashed_at are unchanged: still fully blocked, never flagged.
  for (const [label, opts, extra] of [
    ["preserve + hint", { hint: 1 }, null],
    ["hint only", { preserve: 0, hint: 1 }, null],
    ["preserve + trashed", {}, "trashed"],
  ]) {
    const { sqlite, env } = freshEnv();
    const boundary = seed(sqlite, opts);
    if (extra === "trashed") sqlite.prepare(`UPDATE tn_rows SET trashed_at = 1700000000 WHERE id = 'ytm6'`).run();
    const counts = await applyTsvRows(env, BOOK, "tn", [masterTn(RICHARD)], null, {
      confirmedAt: 200, editId: boundary, lineage: HUMAN,
    });
    const row = readRow(sqlite);
    eq(row.note, BASE, `(5 ${label}) a human Door43 edit still does not land`);
    eq(row.review_kind, null, `(5 ${label}) …and nothing is flagged`);
    eq(counts.skipped_edited, 1, `(5 ${label}) …a plain skipped_edited`);
    eq(counts.apply_incomplete, false, `(5 ${label}) …no watermark hold`);
  }

  // (5b) The real shapes of the ancestor. 47 of Richard's 50 EZK rows had a
  //      translator edit (a PARTIAL `update` payload carrying the note), and 3
  //      had no app edit at all. Neither has the full `create` row the seeds
  //      above hand-write.
  {
    // A translator's note edit before the watermark, logged as rows.ts logs a
    // PATCH (just the changed field), is enough of an ancestor for the note.
    const { sqlite, env } = freshEnv();
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7007, 'translator')`).run();
    sqlite
      .prepare(
        `INSERT INTO tn_rows (id, book, chapter, verse, ref_raw, note, sort_order, updated_by, version, preserve)
         VALUES ('ytm6', ?, 40, 6, '40:6', ?, 10, 7, 3, 1)`,
      )
      .run(BOOK, BASE);
    const e = sqlite
      .prepare(
        `INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at)
         VALUES ('tn', 'ytm6', ?, 'update', ?, 100)`,
      )
      .run(BOOK, JSON.stringify({ note: BASE }));
    const counts = await applyTsvRows(env, BOOK, "tn", [masterTn(RICHARD)], null, {
      confirmedAt: 200, editId: Number(e.lastInsertRowid), lineage: HUMAN,
    });
    eq(readRow(sqlite).note, RICHARD, "(5b) a partial note-edit ancestor is enough: the fix is adopted");
    eq(counts.merge_adopted, 1, "(5b) …counted as an adoption");
  }
  {
    // No app edit and no edit_log at all: no ancestor, so the sync cannot say
    // which side moved. D1 is kept and flagged merge_no_base (before #1347 a
    // preserved row got no flag here). The export still writes D1.
    const { sqlite, env } = freshEnv();
    sqlite
      .prepare(
        `INSERT INTO tn_rows (id, book, chapter, verse, ref_raw, note, sort_order, updated_by, version, preserve)
         VALUES ('ytm6', ?, 40, 6, '40:6', ?, 10, NULL, 1, 1)`,
      )
      .run(BOOK, BASE);
    const counts = await applyTsvRows(env, BOOK, "tn", [masterTn(RICHARD)], null, {
      confirmedAt: 200, editId: 1, lineage: HUMAN,
    });
    const row = readRow(sqlite);
    eq(row.note, BASE, "(5b) no ancestor at all: D1 is kept");
    eq(row.review_kind, "merge_no_base", "(5b) …and flagged, so the Door43 fix is not lost silently");
    eq(counts.merge_no_base, 1, "(5b) …counted as merge_no_base");
    eq(counts.preserved_held, 0, "(5b) …not as preserved_held (the author was known)");
  }

  // (7) Review F1/F2: the classifier's `human` is a catch-all. For a preserved
  //     row only a POSITIVELY human window lets master through; a bot-address
  //     commit with no pipeline shape, an ai@ commit, or a maintainer's revert
  //     of our own export (which would roll the note back to pre-export text)
  //     keeps D1 and flags. Lineages built through the real classifier and
  //     compactLineage, the way both lineage sources build them.
  {
    const ours = { sha: "o1", message: "bible-editor: EZK tn → master (#6711)", authorEmail: "pr-author@example.org" };
    const person = { sha: "p1", message: "Puts a ; after one Alternate translation", authorEmail: "richard@example.org" };
    const build = (...commits) => compactLineage(summarizeLineage(commits.map(classifyMasterCommit)));
    for (const [label, other, expectHeld] of [
      ["a person's commit", person, false],
      ["bot@ with no pipeline shape", { sha: "b1", message: "Fix intro formatting", authorEmail: "bot@unfoldingword.org" }, true],
      ["ai@unfoldingword.org", { sha: "a1", message: "Update tn_EZK.tsv", authorEmail: "ai@unfoldingword.org" }, true],
      ["revert of our export", { sha: "r1", message: 'Revert "bible-editor: EZK tn → master (#6711)" (#6716)', authorEmail: "richard@example.org" }, true],
    ]) {
      const { sqlite, env } = freshEnv();
      const boundary = seed(sqlite);
      const lineage = build(ours, other);
      eq(lineage.counts.ai, 0, `(7 ${label}) the classifier counts no AI commit (the gap this closes)`);
      const counts = await applyTsvRows(env, BOOK, "tn", [masterTn(RICHARD)], null, {
        confirmedAt: 200, editId: boundary, lineage,
      });
      const row = readRow(sqlite);
      if (expectHeld) {
        eq(row.note, BASE, `(7 ${label}) the preserved note is NOT overwritten`);
        eq(row.review_kind, "merge_no_base", `(7 ${label}) …and is flagged for review`);
        eq(counts.preserved_held, 1, `(7 ${label}) …counted as preserved_held`);
      } else {
        eq(row.note, RICHARD, `(7 ${label}) a positively human commit is adopted`);
        eq(row.review_kind, null, `(7 ${label}) …unflagged`);
      }
    }
  }

  // (8) Review F3: a note held on an earlier night ("Kept this preserved
  //     note's text…") that a later night adopts as a person's fix must not keep
  //     a flag saying the editor's text was kept. Only that flavor is cleared.
  {
    const HELD = "Kept this preserved note's text, and Door43 has a different version. (earlier night)";
    for (const [label, kind, reason, expectKind] of [
      ["held flavor", "merge_no_base", HELD, null],
      ["generic merge_no_base", "merge_no_base", "Nothing was overwritten. Check this row against Door43's version…", "merge_no_base"],
    ]) {
      const { sqlite, env } = freshEnv();
      const boundary = seed(sqlite, { reviewKind: kind });
      sqlite.prepare(`UPDATE tn_rows SET review_reason = ? WHERE id = 'ytm6'`).run(reason);
      await applyTsvRows(env, BOOK, "tn", [masterTn(RICHARD)], null, {
        confirmedAt: 200, editId: boundary, lineage: HUMAN,
      });
      const row = readRow(sqlite);
      eq(row.note, RICHARD, `(8 ${label}) the person's fix is adopted`);
      eq(row.review_kind, expectKind, `(8 ${label}) review_kind afterwards`);
      if (expectKind == null) {
        eq(row.review_reason, null, `(8 ${label}) …reason cleared`);
        eq(row.review_master_json, null, `(8 ${label}) …snapshot cleared`);
      }
    }
  }

  // (6) A Door43 editor moved the preserved row's reference AND edited its
  //     quote. A protected row never holds on a reference move (classifyTsvRef
  //     Move is "none" for it), so adopting master's quote here would publish it
  //     at D1's verse. Left on today's path: no merge, no flag.
  {
    const { sqlite, env } = freshEnv();
    const boundary = seed(sqlite);
    const counts = await applyTsvRows(
      env, BOOK, "tn", [masterTn(RICHARD, { chapter: 40, verse: 7, refRaw: "40:7", quote: "new quote" })], null,
      { confirmedAt: 200, editId: boundary, lineage: HUMAN },
    );
    const row = readRow(sqlite);
    eq(row.note, BASE, "(6) a preserved row whose reference disagrees is not merged");
    eq(row.review_kind, null, "(6) …and not flagged (today's behavior)");
    eq(counts.merge_adopted, 0, "(6) …no adoption");
  }
}

// ── Issue #1404: one verse, one numbering scale ────────────────────────────
// The 2026-11-13 nightly rewrote NUM tn rows whose Quote master had just
// NFC-normalized (Door43 4c548c553e) and gave each master position x 100;
// rows it left alone (quote already NFC, or edited by a person) kept May's
// numbers. The scales interleaved and the 11-16 push reordered 180 NUM verses.
// These drive the real applyTsvRows against the real schema.
console.log("\n[issue #1404: whole-verse sort_order]");
{
  const NUM = "NUM";
  const PERSON = 7;
  const seedPerson = (sqlite) =>
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (?, 7007, 'translator')`).run(PERSON);
  const tnAt = (id, chapter, verse, extra = {}) => ({
    id, idCoerced: false, refRaw: `${chapter}:${verse}`, chapter, verse, occurrence: 1, tags: null,
    support_reference: null, quote: `quote ${id}`, note: `note ${id}`, ...extra,
  });
  const seedTn = (sqlite, row, { sort, updatedBy = null, preserve = 0, action = null, source = null, updatedAt = 100 } = {}) =>
    sqlite
      .prepare(
        `INSERT INTO tn_rows (id, book, chapter, verse, ref_raw, quote, note, occurrence, sort_order, version, updated_by,
                              preserve, last_change_action, last_change_source, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, 1, ?, ?, ?, ?, ?)`,
      )
      .run(row.id, NUM, row.chapter, row.verse, row.refRaw, row.quote, row.note, sort, updatedBy, preserve, action, source, updatedAt);
  const order = (sqlite, table, chapter, verse) =>
    sqlite
      .prepare(
        // The export's own ORDER BY (exportWorkflow.ts).
        `SELECT id FROM ${table} WHERE book = ? AND chapter = ? AND verse = ? AND deleted_at IS NULL
          ORDER BY sort_order ASC NULLS LAST, id`,
      )
      .all(NUM, chapter, verse)
      .map((r) => r.id)
      .join(" ");
  const sortOf = (sqlite, table, id) => sqlite.prepare(`SELECT sort_order FROM ${table} WHERE book = ? AND id = ?`).all(NUM, id)[0].sort_order;

  // NUM 1:2 in master's order, with the numbers D1 carried from the May
  // import (when the verse held more notes) — in master's order, as the
  // 2026-11-11 export proved.
  const NUM12 = ["bdxs", "c1cb", "unbi", "jv56", "m53p", "g7t8", "d3n2", "zwf2", "m1ib", "tbsg"];
  const MAY = { bdxs: 100, c1cb: 300, unbi: 500, jv56: 700, m53p: 1300, g7t8: 1400, d3n2: 1500, zwf2: 1600, m1ib: 1700, tbsg: 1800 };
  // Master's quotes went NFC on every row but d3n2/zwf2 (already NFC).
  const UNCHANGED = new Set(["d3n2", "zwf2"]);
  const master12 = () => NUM12.map((id) => tnAt(id, 1, 2, UNCHANGED.has(id) ? {} : { quote: `quote ${id} (nfc)` }));

  // (1) The incident: master rewrote most of the verse; m53p is person-edited
  //     (not rewritten), d3n2/zwf2 match master (not rewritten).
  {
    const { sqlite, env } = freshEnv();
    seedPerson(sqlite);
    for (const id of NUM12) seedTn(sqlite, tnAt(id, 1, 2), { sort: MAY[id], updatedBy: id === "m53p" ? PERSON : null });
    eq(order(sqlite, "tn_rows", 1, 2), NUM12.join(" "), "(1) D1 starts in master's order, on the May scale");

    const counts = await applyTsvRows(env, NUM, "tn", master12(), null);
    eq(counts.updated, 7, "(1) the seven rows master rewrote take the content update");
    eq(order(sqlite, "tn_rows", 1, 2), NUM12.join(" "), "(1) D1's order still equals master's after the reimport (m53p stays 5th)");
    eq(sortOf(sqlite, "tn_rows", "bdxs"), 100, "(1) a rewritten row keeps its number: the verse was already in order");
    eq(sortOf(sqlite, "tn_rows", "m53p"), 1300, "(1) …and so does the person-edited row");

    // (1b) Idempotent: the same master again writes nothing.
    const again = await applyTsvRows(env, NUM, "tn", master12(), null);
    eq([again.updated, again.reordered], [0, 0], "(1b) a second run over the same master writes nothing");
    eq(order(sqlite, "tn_rows", 1, 2), NUM12.join(" "), "(1b) …and the order holds");
  }

  // (2) The state prod is in now: rewritten rows at 100..1000, the rest on
  //     the May scale, so D1's order is scrambled. Content all matches master.
  //     Master's order wins and the whole verse is renumbered, including the
  //     person-edited and the preserved row, without a version bump.
  {
    const { sqlite, env } = freshEnv();
    seedPerson(sqlite);
    const SCRAMBLED = { bdxs: 100, c1cb: 200, unbi: 300, jv56: 400, g7t8: 600, m1ib: 900, tbsg: 1000, m53p: 1300, d3n2: 1500, zwf2: 1600 };
    const nfc = master12();
    for (const r of nfc) {
      seedTn(sqlite, r, { sort: SCRAMBLED[r.id], updatedBy: r.id === "m53p" ? PERSON : null, preserve: r.id === "zwf2" ? 1 : 0 });
    }
    eq(
      order(sqlite, "tn_rows", 1, 2),
      "bdxs c1cb unbi jv56 g7t8 m1ib tbsg m53p d3n2 zwf2",
      "(2) D1 starts scrambled, exactly as measured in prod",
    );
    const counts = await applyTsvRows(env, NUM, "tn", nfc, null);
    eq(order(sqlite, "tn_rows", 1, 2), NUM12.join(" "), "(2) D1's order equals master's");
    eq(counts.updated, 0, "(2) no content update");
    eq(counts.reordered > 0, true, "(2) the fix is a reorder");
    eq(sortOf(sqlite, "tn_rows", "m53p"), 500, "(2) the person-edited row takes its master slot");
    eq(sortOf(sqlite, "tn_rows", "zwf2"), 800, "(2) …and so does the preserved row");
    const m53p = sqlite
      .prepare(`SELECT version, updated_by, last_change_action, last_change_source FROM tn_rows WHERE id = 'm53p'`)
      .all()[0];
    eq([m53p.version, m53p.updated_by], [1, PERSON], "(2) no version bump, and the row stays the person's");
    eq([m53p.last_change_action, m53p.last_change_source], [null, null], "(2) provenance untouched: a renumber is not anyone's change");
    eq(sqlite.prepare(`SELECT COUNT(*) AS n FROM edit_log`).all()[0].n, 0, "(2) no edit_log row: order is not content");

    const again = await applyTsvRows(env, NUM, "tn", nfc, null);
    eq(again.reordered, 0, "(2b) the next run finds nothing to renumber");
  }

  // (3) A person reordered the verse in-app after the last export master is
  //     confirmed to hold. Master has not changed the order but did rewrite
  //     one note's content: the person's order wins and the rewritten note
  //     keeps its place in it.
  const ABC = ["a1aa", "b2bb", "c3cc"];
  const seedReordered = (sqlite, reorderedAt) => {
    seedPerson(sqlite);
    // rows.ts's reorder fast path: (i+1) x 100 in the new order, stamped.
    const stamp = { action: "reorder", source: "user", updatedAt: reorderedAt };
    seedTn(sqlite, tnAt("c3cc", 3, 4), { sort: 100, ...stamp });
    seedTn(sqlite, tnAt("a1aa", 3, 4), { sort: 200, ...stamp });
    seedTn(sqlite, tnAt("b2bb", 3, 4), { sort: 300, ...stamp });
  };
  const masterABC = () => ABC.map((id) => tnAt(id, 3, 4, id === "a1aa" ? { note: "note a1aa, edited on Door43" } : {}));
  {
    const { sqlite, env } = freshEnv();
    seedReordered(sqlite, 500);
    const counts = await applyTsvRows(env, NUM, "tn", masterABC(), null, { confirmedAt: 400, editId: null });
    eq(order(sqlite, "tn_rows", 3, 4), "c3cc a1aa b2bb", "(3) the person's pending reorder survives the reimport");
    eq(counts.updated, 1, "(3) …while master's content change still lands");
    eq(sortOf(sqlite, "tn_rows", "a1aa"), 200, "(3) …and the rewritten row keeps the person's number");
    eq(counts.reordered, 0, "(3) …with nothing renumbered");
  }
  // (3b) Never confirmed on master: the reorder stamp alone keeps D1's order.
  {
    const { sqlite, env } = freshEnv();
    seedReordered(sqlite, 500);
    await applyTsvRows(env, NUM, "tn", masterABC(), null);
    eq(order(sqlite, "tn_rows", 3, 4), "c3cc a1aa b2bb", "(3b) with no confirmed export yet, a person's reorder still wins");
  }
  // (3c) The export carrying that reorder was confirmed AFTER it, so master
  //      has since moved the order on its own: master wins.
  {
    const { sqlite, env } = freshEnv();
    seedReordered(sqlite, 500);
    await applyTsvRows(env, NUM, "tn", masterABC(), null, { confirmedAt: 600, editId: null });
    eq(order(sqlite, "tn_rows", 3, 4), ABC.join(" "), "(3c) a reorder older than the confirmed export does not hold master's order back");
  }
  // (3d) Master adds a note to the person-ordered verse: it lands after its
  //      master predecessor, between the person's numbers, and no stamped row
  //      is renumbered.
  {
    const { sqlite, env } = freshEnv();
    seedReordered(sqlite, 500);
    const withNew = [tnAt("a1aa", 3, 4), tnAt("n4nn", 3, 4), tnAt("b2bb", 3, 4), tnAt("c3cc", 3, 4)];
    const counts = await applyTsvRows(env, NUM, "tn", withNew, null, { confirmedAt: 400, editId: null });
    eq(counts.inserted, 1, "(3d) master's new note is inserted");
    eq(order(sqlite, "tn_rows", 3, 4), "c3cc a1aa n4nn b2bb", "(3d) …after its master predecessor, inside the person's order");
    eq(sortOf(sqlite, "tn_rows", "n4nn"), 250, "(3d) …numbered between its neighbours");
    eq(counts.reordered, 0, "(3d) …without renumbering the person's rows");
  }

  // (4) A note created in-app and not yet exported keeps its place when
  //     master reorders the verse around it.
  {
    const { sqlite, env } = freshEnv();
    seedPerson(sqlite);
    seedTn(sqlite, tnAt("a1aa", 5, 6), { sort: 100 });
    seedTn(sqlite, tnAt("x9xx", 5, 6), { sort: 150, updatedBy: PERSON });
    seedTn(sqlite, tnAt("b2bb", 5, 6), { sort: 300 });
    await applyTsvRows(env, NUM, "tn", [tnAt("b2bb", 5, 6), tnAt("a1aa", 5, 6)], null);
    eq(order(sqlite, "tn_rows", 5, 6), "b2bb a1aa x9xx", "(4) master's order, with the app-only note still right after the note it followed");
  }

  // (5) tq shares the path: a person-edited question on an older scale and
  //     two questions master rewrote.
  {
    const { sqlite, env } = freshEnv();
    seedPerson(sqlite);
    const ins = sqlite.prepare(
      `INSERT INTO tq_rows (id, book, chapter, verse, ref_raw, question, response, sort_order, version, updated_by)
       VALUES (?, ?, 2, 1, '2:1', ?, 'r', ?, 1, ?)`,
    );
    ins.run("q1q1", NUM, "question q1q1", 100, null);
    ins.run("q2q2", NUM, "question q2q2", 400, PERSON);
    ins.run("q3q3", NUM, "question q3q3", 500, null);
    const tq = (id, question) => ({
      id, idCoerced: false, refRaw: "2:1", chapter: 2, verse: 1, occurrence: null, tags: null, quote: null, question, response: "r",
    });
    const counts = await applyTsvRows(
      env, NUM, "tq",
      [tq("q1q1", "question q1q1, revised"), tq("q2q2", "question q2q2"), tq("q3q3", "question q3q3, revised")],
      null,
    );
    eq(counts.updated, 2, "(5) the two rewritten questions update");
    eq(order(sqlite, "tq_rows", 2, 1), "q1q1 q2q2 q3q3", "(5) tq keeps master's order too (before #1404: q1q1 q3q3 q2q2)");
  }

  // (6) Review F1: the person dragged the verse, then edited every dragged
  //     row, so no `reorder` stamp is left. Any user change newer than the
  //     confirmed export still keeps D1's order.
  {
    const { sqlite, env } = freshEnv();
    seedReordered(sqlite, 500);
    sqlite.prepare(`UPDATE tn_rows SET last_change_action = 'update', updated_at = 550 WHERE book = ?`).run(NUM);
    await applyTsvRows(env, NUM, "tn", masterABC(), null, { confirmedAt: 400, editId: null });
    eq(order(sqlite, "tn_rows", 3, 4), "c3cc a1aa b2bb", "(6) a later edit over the reorder stamp does not hand the order to master");
  }

  // (7) Master adds a note to a verse already in its order: the new note is
  //     numbered between its neighbours and no other row is written.
  {
    const { sqlite, env } = freshEnv();
    for (const [id, sort] of [["a1aa", 100], ["b2bb", 300], ["c3cc", 500]]) seedTn(sqlite, tnAt(id, 7, 1), { sort });
    const counts = await applyTsvRows(
      env, NUM, "tn", [tnAt("a1aa", 7, 1), tnAt("b2bb", 7, 1), tnAt("n4nn", 7, 1), tnAt("c3cc", 7, 1)], null,
    );
    eq(counts.inserted, 1, "(7) the new note is inserted");
    eq(order(sqlite, "tn_rows", 7, 1), "a1aa b2bb n4nn c3cc", "(7) …in master's place");
    eq([sortOf(sqlite, "tn_rows", "n4nn"), counts.reordered], [400, 0], "(7) …between its neighbours, with nothing renumbered");
  }

  // (8) A person-owned verse with no integer room for master's new note is
  //     renumbered in the person's order (Codex review: the old fallback
  //     dropped the note in at master position x 100).
  {
    const { sqlite, env } = freshEnv();
    seedPerson(sqlite);
    const stamp = { action: "reorder", source: "user", updatedAt: 500 };
    seedTn(sqlite, tnAt("c3cc", 8, 1), { sort: 100, ...stamp });
    seedTn(sqlite, tnAt("a1aa", 8, 1), { sort: 101, ...stamp });
    seedTn(sqlite, tnAt("b2bb", 8, 1), { sort: 102, ...stamp });
    await applyTsvRows(
      env, NUM, "tn", [tnAt("a1aa", 8, 1), tnAt("n4nn", 8, 1), tnAt("b2bb", 8, 1), tnAt("c3cc", 8, 1)], null,
      { confirmedAt: 400, editId: null },
    );
    eq(order(sqlite, "tn_rows", 8, 1), "c3cc a1aa n4nn b2bb", "(8) no room: the verse is renumbered in the person's order");
    const stamps = sqlite.prepare(`SELECT last_change_action AS a FROM tn_rows WHERE id IN ('a1aa','b2bb','c3cc')`).all();
    eq(stamps.every((s) => s.a === "reorder"), true, "(8) …and the person's reorder stamps survive the renumber");
  }

  // (9) Review F2: a renumber must not erase a named Door43 change, which
  //     keeps an AI-written note a person fixed on Door43 out of AI
  //     replacement (keptNotes.ts isDoor43PersonChange).
  {
    const { sqlite, env } = freshEnv();
    seedTn(sqlite, tnAt("a1aa", 9, 1), { sort: 200, action: "sync_merge", source: "dcs_sync" });
    sqlite.prepare(`UPDATE tn_rows SET last_change_actor = 'Door43 (commits by Richard)' WHERE id = 'a1aa'`).run();
    seedTn(sqlite, tnAt("b2bb", 9, 1), { sort: 100 });
    const counts = await applyTsvRows(env, NUM, "tn", [tnAt("a1aa", 9, 1), tnAt("b2bb", 9, 1)], null);
    eq(order(sqlite, "tn_rows", 9, 1), "a1aa b2bb", "(9) master's order is adopted");
    eq(counts.reordered, 2, "(9) …as a renumber");
    const a = sqlite.prepare(`SELECT last_change_action, last_change_actor, updated_at FROM tn_rows WHERE id = 'a1aa'`).all()[0];
    eq(
      [a.last_change_action, a.last_change_actor, a.updated_at],
      ["sync_merge", "Door43 (commits by Richard)", 100],
      "(9) …and the row keeps its named Door43 provenance and updated_at",
    );
  }
}

if (failed > 0) {
  console.error(`\n${failed} assertion(s) failed`);
  process.exit(1);
}
console.log("\nAll reimportJourney assertions passed.");
