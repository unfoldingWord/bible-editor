// Regression coverage for issue #486: applyVerseRows' pristine-write batch
// must chunk at D1's 100-statement batch cap (mirroring every other write
// site in bookReimport.ts, which all chunk at WRITE_BATCH = 90), and must
// count inserted/updated only for statements that actually changed a row —
// not blindly, the way the old unchunked implementation did.
//
// Run from api/ (needs the sqlite + strip-types flags, and the resolve hook
// so applyVerseRowsForTest can pull in bookReimport.ts's own extensionless
// application-module imports):
//   node --experimental-sqlite --experimental-strip-types --no-warnings \
//     --import ./src/tsResolveHook.mjs src/applyVerseRows.test.mjs

import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { applyVerseRowsForTest, confirmedBasesForCutoffForTest, bookLockedForAlert, structureComponentForTest } from "./bookReimport.ts";
import { MAX_STRUCTURE_COMPONENT_ROWS } from "./verseStructure.ts";
import { fetchHumanTouchedRefs } from "./dcsSources.ts";
import { classifyMasterCommit, compactLineage, summarizeLineage } from "./masterLineage.ts";
import { shouldRecordResourceSync } from "./reimportSyncGate.ts";
import { SELECT_ACTIVE_ALERTABLE_CONFLICTS_SQL, UPSERT_VERSE_MERGE_CONFLICT_SQL } from "./verseMergeConflictSql.ts";

let failed = 0;
function eq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    console.error(`FAIL: ${msg}\n    expected ${JSON.stringify(expected)}\n    got      ${JSON.stringify(actual)}`);
    failed++;
  } else {
    console.log(`  ok: ${msg}`);
  }
}

// ── Minimal D1 shim over node:sqlite, same shape as reimportJourney.test.mjs
// (prepare().bind().all()/.first()/.run(), and batch()). Wrapped with a call
// counter so the chunking assertions can see how many env.DB.batch() round
// trips a call to applyVerseRowsForTest actually issued.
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
  const batchCalls = { count: 0, sizes: [] };
  // `_beforeBatch` hooks see each batch's statements before they run — the
  // #728 review cases use one to land a concurrent PATCH-like write (or throw)
  // between applyVerseRows's read and a specific write batch.
  const beforeBatch = [];
  return {
    prepare: (sql) => mk(sql, []),
    async batch(stmts) {
      for (const h of beforeBatch) h(stmts);
      batchCalls.count++;
      batchCalls.sizes.push(stmts.length);
      const out = [];
      // Like D1, a SELECT inside a batch returns its rows (issue #1132).
      for (const s of stmts) out.push(/^\s*SELECT/i.test(s.sql) ? { ...s.all(), meta: { changes: 0 } } : s.run());
      return out;
    },
    _batchCalls: batchCalls,
    _beforeBatch: beforeBatch,
  };
}

function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(join(dir, f), "utf8"));
  }
  // PSA is a published book, which bookLock.ts treats as locked by default;
  // an explicit unlock row keeps the ordinary merge for every case that does
  // not set its own lock (the locked-book cases below replace this row).
  sqlite.prepare(`INSERT INTO book_locks (book, locked, set_at, set_by) VALUES ('PSA', 0, 1, NULL)`).run();
  const db = makeDb(sqlite);
  return { sqlite, db, env: { DB: db } };
}

const BOOK = "PSA";
const VERSION = "ULT";

function contentJson(text) {
  return JSON.stringify({ verseObjects: [{ type: "text", text }] });
}

function verse(chapter, n, text) {
  return { chapter, verse: n, verseEnd: null, contentJson: contentJson(text), plainText: text };
}

console.log("\n[applyVerseRows chunks its pristine write batch under the D1 100-statement cap]");
{
  // 176 brand-new verses (PSA 119's real verse count is the canonical example
  // cited in #486) — unchunked, this is 2 statements/verse = 352 statements
  // in one batch() call, well over D1's 100-statement cap. WRITE_BATCH is 90
  // verses per slice, so 176 verses should take ceil(176/90) = 2 batch()
  // calls for the writes, each followed by its own log batch.
  const { env, sqlite } = freshEnv();
  const verses = Array.from({ length: 176 }, (_, i) => verse(119, i + 1, `verse ${i + 1} text`));

  const counts = await applyVerseRowsForTest(env, BOOK, VERSION, verses, null, null, false);

  eq(counts.inserted, 176, "all 176 new verses counted inserted");
  eq(counts.errors.length, 0, "no batch errors — the chunked path never hits the 100-statement cap");

  const row = sqlite.prepare("SELECT COUNT(*) AS n FROM verses WHERE book = ? AND bible_version = ?").all(BOOK, VERSION);
  eq(row[0].n, 176, "all 176 verses actually landed in D1");

  // Two write-batch() calls (176 verses / 90 per slice), each ≤ 90 statements
  // — never the single 352-statement call the pre-fix code would have issued.
  const writeBatchSizes = env.DB._batchCalls.sizes.filter((n) => n > 0 && n <= 90);
  eq(writeBatchSizes.every((n) => n <= 90), true, "every batch() call stayed at or under the WRITE_BATCH/D1 cap");
  eq(env.DB._batchCalls.count >= 4, true, "writes were split into multiple batch() calls, not one giant batch (got " + env.DB._batchCalls.count + ")");
}

console.log("\n[a lost UPDATE race (updated_by set between read and write) is not miscounted]");
{
  // Reproduces the "related minor defect" from #486: a pristine verse is
  // read as editable (updated_by IS NULL), but by the time the UPDATE runs
  // a human has claimed it (updated_by now set) — the UPDATE's own guard
  // matches 0 rows. The old code folded `updated` unconditionally once the
  // batch() call succeeded, over-counting a race it never actually won.
  const { env, sqlite } = freshEnv();
  sqlite
    .prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 1, 'someone-else')`)
    .run();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, ?, ?, NULL, ?, ?, ?, 1, NULL)`,
    )
    .run(BOOK, 23, 1, VERSION, contentJson("old text"), "old text");

  // Simulate the interleaving human edit landing after applyVerseRows' own
  // "existing" read but before its write batch runs, by claiming the row
  // via a raw UPDATE the instant the shim's batch() is invoked for the
  // first time (i.e. right before the pristine write batch executes).
  const originalBatch = env.DB.batch.bind(env.DB);
  let intercepted = false;
  env.DB.batch = async (stmts) => {
    if (!intercepted) {
      intercepted = true;
      sqlite.prepare(`UPDATE verses SET updated_by = 1 WHERE book = ? AND chapter = ? AND verse = ?`).run(BOOK, 23, 1);
    }
    return originalBatch(stmts);
  };

  const counts = await applyVerseRowsForTest(env, BOOK, VERSION, [verse(23, 1, "new master text")], null, null, false);

  eq(counts.updated, 0, "the lost race is NOT counted as updated");
  eq(counts.skipped_edited, 1, "the lost race is routed to skipped_edited, matching the file's existing pattern");

  const row = sqlite
    .prepare("SELECT content_json, version FROM verses WHERE book = ? AND chapter = ? AND verse = ?")
    .all(BOOK, 23, 1)[0];
  eq(JSON.parse(row.content_json).verseObjects[0].text, "old text", "the human-claimed verse's content was never overwritten");
  eq(row.version, 1, "version was never bumped for a write that didn't land");

  const logRow = sqlite
    .prepare("SELECT COUNT(*) AS n FROM edit_log WHERE kind = 'verse' AND action = 'update' AND book = ?")
    .all(BOOK)[0];
  eq(logRow.n, 0, "no phantom restorable version was logged for the write that never landed");
}

console.log("\n[a not-yet-exported D1 verse bridge is not corrupted by the pre-export reimport]");
{
  // The verse-bridge feature stores 5:1-2 as ONE row (verse=1, verse_end=2) and
  // deletes the standalone verse-2 row — but the bridge isn't on Door43 master
  // until the next export, so master still carries SEPARATE verses 1 and 2. The
  // reconcile must NOT reinsert verse 2 (that would emit overlapping `\v 1-2` +
  // `\v 2` in the nightly USFM) nor adopt master's un-bridged verse-1 text over
  // the bridge. See the bridgeCover guard in applyVerseRows.
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 5, 1, 2, ?, ?, ?, 3, 7)`,
    )
    .run(BOOK, VERSION, contentJson("combined one two"), "combined one two");
  const master = [
    verse(5, 1, "master verse one"),   // covered by the bridge → must be skipped
    verse(5, 2, "master verse two"),   // absorbed → must NOT be reinserted
    verse(5, 3, "master verse three"), // uncovered new verse → must reinsert normally
  ];

  const counts = await applyVerseRowsForTest(env, BOOK, VERSION, master, null, null, false);

  const v2 = sqlite
    .prepare("SELECT COUNT(*) AS n FROM verses WHERE book=? AND bible_version=? AND chapter=5 AND verse=2")
    .all(BOOK, VERSION);
  eq(v2[0].n, 0, "master's plain verse 2 was NOT reinserted beside the bridge");

  const bridge = sqlite
    .prepare("SELECT verse_end, content_json, version FROM verses WHERE book=? AND bible_version=? AND chapter=5 AND verse=1")
    .all(BOOK, VERSION)[0];
  eq(bridge.verse_end, 2, "bridge still spans 1-2");
  eq(JSON.parse(bridge.content_json).verseObjects[0].text, "combined one two", "bridge content not clobbered by master's un-bridged verse 1");
  eq(bridge.version, 3, "bridge version not bumped");

  const v3 = sqlite
    .prepare("SELECT content_json FROM verses WHERE book=? AND bible_version=? AND chapter=5 AND verse=3")
    .all(BOOK, VERSION);
  eq(v3.length, 1, "an uncovered missing verse (5:3) still reinserts — the guard stays narrow");
  eq(JSON.parse(v3[0].content_json).verseObjects[0].text, "master verse three", "5:3 got master's content");
  eq(counts.inserted, 1, "only the uncovered verse counted inserted (the two bridge-covered verses were skipped, not written)");
  // Issue #728: with no watermark (cutoff null) the planner cannot tell a local
  // bridge from an exported one — the skip above is the fail-safe, and it is
  // COUNTED so "never classified" is never indistinguishable from "agreed".
  eq(counts.structure_unclassified, 1, "…and the skipped component is counted structure_unclassified (#728)");
  eq(counts.structure_overlap, 0, "…leaving the chapter structurally clean");
}

console.log("\n[a plain no-op (nothing changed) is still counted skipped_noop, not inserted/updated]");
{
  const { env } = freshEnv();
  const v = verse(5, 3, "unchanged");
  await applyVerseRowsForTest(env, BOOK, VERSION, [v], null, null, false);
  const counts = await applyVerseRowsForTest(env, BOOK, VERSION, [v], null, null, false);
  eq(counts.inserted, 0, "second identical run inserts nothing");
  eq(counts.updated, 0, "second identical run updates nothing");
  eq(counts.skipped_noop, 1, "second identical run counts the no-op");
}

console.log("\n[each verse's write and its audit row are atomic — one batch() call per chunk, not a separate write batch then a separate log batch]");
{
  // A split (write batch, then a separate log batch) was tried and
  // reverted: if the log batch failed after the write batch had already
  // landed, the fallback would see the content already matching and count
  // a silent no-op, permanently losing the audit row for a verse whose
  // version really did bump. Proving "one batch() call per chunk" is
  // proving that failure mode is structurally impossible now — a thrown
  // batch() can only mean NEITHER the write NOR its log landed (D1 batches
  // are transactional), never one without the other.
  const { env, sqlite } = freshEnv();
  const verses = Array.from({ length: 100 }, (_, i) => verse(50, i + 1, `verse ${i + 1}`));
  const counts = await applyVerseRowsForTest(env, BOOK, VERSION, verses, null, null, false);

  eq(counts.inserted, 100, "all 100 verses counted inserted");
  // 100 verses at PRISTINE_PAIR_BATCH=45 verses/chunk (90 statements: 45
  // writes + 45 logs, under the 100-statement cap) is ceil(100/45) = 3
  // batch() calls — never more, which would mean writes and logs split
  // across separate calls again.
  eq(env.DB._batchCalls.count, 3, "exactly 3 batch() calls — one per chunk, carrying both writes and logs together");
  eq(
    env.DB._batchCalls.sizes.every((n) => n <= 90),
    true,
    "every batch() call stayed within the paired-statement cap (≤45 verses × 2 statements)",
  );

  const logCount = sqlite
    .prepare("SELECT COUNT(*) AS n FROM edit_log WHERE kind = 'verse' AND action = 'create' AND book = ?")
    .all(BOOK)[0].n;
  eq(logCount, 100, "every inserted verse has exactly one matching edit_log row — none lost, none duplicated");
}

console.log("\n[a chunk that fails outright falls back to per-row, which still writes both content AND its audit row]");
{
  const { env, sqlite } = freshEnv();
  // 90 verses -> 2 chunks at PRISTINE_PAIR_BATCH=45. Fail only the SECOND
  // chunk's batch() call so the first lands normally and the second must
  // recover through applyVerseRowsPerRow.
  const verses = Array.from({ length: 90 }, (_, i) => verse(60, i + 1, `verse ${i + 1}`));
  const originalBatch = env.DB.batch.bind(env.DB);
  let call = 0;
  env.DB.batch = async (stmts) => {
    call++;
    if (call === 2) throw new Error("simulated transient D1 failure");
    return originalBatch(stmts);
  };

  const counts = await applyVerseRowsForTest(env, BOOK, VERSION, verses, null, null, false);

  eq(counts.inserted, 90, "all 90 verses still counted inserted (45 batched cleanly + 45 recovered per-row)");
  eq(counts.errors.length, 0, "the per-row fallback recovers the failed chunk without surfacing an error");

  const rowCount = sqlite.prepare("SELECT COUNT(*) AS n FROM verses WHERE book = ? AND chapter = 60").all(BOOK)[0].n;
  eq(rowCount, 90, "all 90 verses actually landed in D1, including the fallback chunk");

  const logCount = sqlite
    .prepare("SELECT COUNT(*) AS n FROM edit_log WHERE kind = 'verse' AND action = 'create' AND book = ?")
    .all(BOOK)[0].n;
  eq(logCount, 90, "every one of the 90 verses has its audit row — the fallback chunk did not silently drop its logs");
}

console.log("\n[#540 item 2: an AI-only master movement never overwrites a later human app edit]");
{
  // The verse analogue of the AMO 4:2 shape, driven through the REAL
  // applyVerseRows: an edited verse whose text moved on BOTH sides since the
  // ancestor. Master wins that today. It must not when the commit lineage says
  // every commit that moved master's file since the ancestor was our own export
  // or a bp-assistant push — the "Door43 side" is then our own pipeline's
  // output, and adopting it reverts the translator's later fix.
  const seedContested = (sqlite) => {
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 1, 'translator')`).run();
    sqlite
      .prepare(
        `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
         VALUES (?, 4, 2, NULL, ?, ?, ?, 5, 1)`,
      )
      .run(BOOK, VERSION, contentJson("the translator's fix"), "the translator's fix");
    // The ancestor: the content we published to master, logged before the
    // boundary. verseContentJsonFromPayload reads the payload's `content` key.
    const e = sqlite
      .prepare(
        `INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at)
         VALUES ('verse', ?, ?, 'update', ?, 100)`,
      )
      .run(
        `${BOOK}/4/2/${VERSION}`,
        BOOK,
        JSON.stringify({ content: JSON.parse(contentJson("the published text")) }),
      );
    return Number(e.lastInsertRowid);
  };
  const readVerse = (sqlite) =>
    sqlite
      .prepare("SELECT content_json, version FROM verses WHERE book = ? AND chapter = 4 AND verse = 2")
      .all(BOOK)[0];
  const AI_ONLY = {
    mayHoldHumanEdit: false, hasHumanCommit: false, incomplete: false, incompleteReason: "",
    counts: { ours: 1, ai: 2, human: 0 }, humanShas: [],
  };

  {
    const { env, sqlite } = freshEnv();
    const boundary = seedContested(sqlite);
    const counts = await applyVerseRowsForTest(
      env, BOOK, VERSION, [verse(4, 2, "the AI run's text")], null,
      { confirmedAt: 200, editId: boundary, lineage: AI_ONLY }, false,
    );
    eq(readVerse(sqlite).content_json, contentJson("the translator's fix"), "the app edit survives — master is not adopted");
    eq(readVerse(sqlite).version, 5, "…and nothing is written, so the version does not move");
    eq(counts.merge_adopted, 0, "…no adoption is counted");
    eq(counts.merge_kept_ai, 1, "…it is counted as merge_kept_ai");
    eq(counts.merge_refused, 0, "…never as a refusal, which at 5 freezes the whole resource's export");
    // Issue #749: NO durable review row. The outcome rests on a complete lineage
    // walk that found no Door43 editor's commit behind master's side, so nothing
    // was taken from Door43 and the next export publishes the kept version —
    // there is nothing for a translator to recover or decide, yet a
    // verse_merge_conflicts row would have sat in the "Sync flagged N verse(s)"
    // banner until somebody edited or dismissed the verse. The run summary's
    // merge_kept_ai counter (asserted above) and the capped log line are what
    // report it now.
    const conflicts = sqlite
      .prepare("SELECT action, reason FROM verse_merge_conflicts WHERE book = ? AND chapter = 4")
      .all(BOOK);
    eq(conflicts, [], "…and NO verse_merge_conflicts row is recorded (#749)");
    eq(counts.merge_conflicts, 0, "…so it is not counted as a conflict needing review either");
    eq(counts.merge_master_wins, 0, "…and never as a master-wins flag: it is a D1-wins outcome");
  }

  {
    // The half that must NOT move: a human commit on master since the ancestor
    // still wins the same collision.
    const { env, sqlite } = freshEnv();
    const boundary = seedContested(sqlite);
    const counts = await applyVerseRowsForTest(
      env, BOOK, VERSION, [verse(4, 2, "a maintainer's correction")], null,
      {
        confirmedAt: 200, editId: boundary,
        lineage: {
          mayHoldHumanEdit: true, hasHumanCommit: true, incomplete: false, incompleteReason: "",
          counts: { ours: 1, ai: 0, human: 1 }, humanShas: ["abc123"],
        },
      },
      false,
    );
    eq(
      readVerse(sqlite).content_json,
      contentJson("a maintainer's correction"),
      "a human-authored master edit is still adopted over the app edit",
    );
    eq(counts.merge_adopted, 1, "…counted as an adoption");
    eq(counts.merge_kept_ai, 0, "…and not as a kept AI conflict");
  }

  {
    // No lineage at all — an in-flight Workflow replaying a plan staged before
    // this shipped. Must behave exactly as before: master wins.
    const { env, sqlite } = freshEnv();
    const boundary = seedContested(sqlite);
    const counts = await applyVerseRowsForTest(
      env, BOOK, VERSION, [verse(4, 2, "a maintainer's correction")], null,
      { confirmedAt: 200, editId: boundary }, false,
    );
    eq(
      readVerse(sqlite).content_json,
      contentJson("a maintainer's correction"),
      "an absent lineage keeps master-wins, not D1-wins",
    );
    eq(counts.merge_kept_ai, 0, "…and reports no kept AI conflict it did not measure");
  }
}

console.log("\n[#1348: a Door43 'Merge branch master' over our export does not replace a later app edit with the export's text]");
{
  // The EZK UST 48:13 journey (2026-11-12/13), end to end through the real
  // lineage evidence and the real applyVerseRows. A translator edited 48:13
  // after the export the watermark sits on; a later export published an
  // intermediate version; a Door43 editor's local "Merge branch 'master'"
  // (parents: his own \b-marker commit, our export) landed on master. Before
  // #1348 the merge's first-parent diff was our export's diff, so 48:13 was
  // credited to a human and the sync replaced the translator's newer text
  // with the export's older one. Now the merge is credited only with what it
  // changed itself, so 48:13 rests on our own export and the app edit stays.
  const MERGE = "1088141100000000000000000000000000000000";
  const HUMAN = "c20a06c500000000000000000000000000000000";
  const EXPORT = "3aea90c600000000000000000000000000000000";
  const BASE = "11c6654a00000000000000000000000000000000";
  const PATH = "26-EZK.usfm";
  // The human's own edit sits in another chapter: a hunk on a chapter's
  // FIRST verse line also claims `c:*` (refsTouchedInUsfm's front-matter
  // over-claim), which would protect all of chapter 48 for a reason
  // unrelated to this issue.
  const usfm = (v2, v13) =>
    ["\\id EZK", "\\c 47", "\\v 1 one", `\\v 2 ${v2}`, "\\c 48", "\\v 12 twelve", `\\v 13 ${v13}`, "\\v 14 fourteen", ""].join("\n");
  const OLD = "about 13.5 kilometers";
  const EXPORTED = "13.5 kilometers in length [(east to west)]";
  const APP = "13.5 kilometers in length {(east to west)}";
  const texts = {
    [BASE]: usfm("two", OLD),
    [HUMAN]: usfm("two \\b fixed", OLD),
    [EXPORT]: usfm("two", EXPORTED),
    [MERGE]: usfm("two \\b fixed", EXPORTED),
  };
  const hdr = [`diff --git a/${PATH} b/${PATH}`, `--- a/${PATH}`, `+++ b/${PATH}`];
  const humanDiff = [...hdr, "@@ -4 +4 @@", "-\\v 2 two", "+\\v 2 two \\b fixed", ""].join("\n");
  // Door43's first-parent `.diff` of the merge: the export's own change.
  const mergeDiff = [...hdr, "@@ -7 +7 @@", `-\\v 13 ${OLD}`, `+\\v 13 ${EXPORTED}`, ""].join("\n");
  const body = (b) => ({ ok: true, headers: { get: () => null }, arrayBuffer: async () => new TextEncoder().encode(b).buffer });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes(`${MERGE}.diff`)) return body(mergeDiff);
    if (u.includes(`${HUMAN}.diff`)) return body(humanDiff);
    for (const [sha, t] of Object.entries(texts)) if (u.includes(`ref=${sha}`)) return body(t);
    throw new Error(`unexpected fetch: ${u}`);
  };
  let lineage;
  try {
    const commits = [
      { sha: MERGE, message: "Merge branch 'master' of git.door43.org:unfoldingWord/en_ust", authorEmail: "rich.mahn@unfoldingword.org", parentSha: HUMAN, allParentShas: [HUMAN, EXPORT] },
      { sha: EXPORT, message: "bible-editor export: EZK", authorEmail: "editor@example.org", parentSha: BASE, allParentShas: [BASE] },
      { sha: HUMAN, message: "Fixes for \\b markers", authorEmail: "rich.mahn@unfoldingword.org", parentSha: BASE, allParentShas: [BASE] },
    ].map(classifyMasterCommit);
    const humans = commits.filter((c) => c.kind === "human");
    eq(humans.map((c) => c.sha), [MERGE, HUMAN], "the merge commit and the \\b-marker commit both stay human");
    const oursShas = commits.filter((c) => c.kind === "ours").map((c) => c.sha);
    eq(oursShas, [EXPORT], "our export commit classifies as ours");
    const humanRefs = await fetchHumanTouchedRefs({}, "en_ust", PATH, humans, oursShas);
    lineage = compactLineage(summarizeLineage(commits, { incomplete: false, incompleteReason: "", humanRefs }));
  } finally {
    globalThis.fetch = realFetch;
  }
  eq(lineage.refsComplete, true, "the per-verse evidence is complete");
  eq(lineage.humanRefs.includes("48:13"), false, "…and does not credit 48:13 (the export's verse) to a human");

  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (36, 36, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 48, 13, NULL, ?, ?, ?, 9, 36)`,
    )
    .run(BOOK, VERSION, contentJson(APP), APP);
  // The watermark's ancestor: the older export's text.
  const boundary = Number(
    sqlite
      .prepare(
        `INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at)
         VALUES ('verse', ?, ?, 'update', ?, 100)`,
      )
      .run(`${BOOK}/48/13/${VERSION}`, BOOK, JSON.stringify({ content: JSON.parse(contentJson(OLD)) })).lastInsertRowid,
  );
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, [verse(48, 13, EXPORTED)], null,
    { confirmedAt: 200, editId: boundary, lineage }, false,
  );
  const row = sqlite.prepare("SELECT content_json, version FROM verses WHERE book = ? AND chapter = 48 AND verse = 13").get(BOOK);
  eq(row.content_json, contentJson(APP), "the translator's later app edit survives; the export's older text is not adopted");
  eq(row.version, 9, "…and nothing is written");
  eq(counts.merge_adopted, 0, "…no adoption is counted");
}

console.log("\n[#1351: a merge whose export is only an ancestor, or that equals our export, does not replace a later app edit]");
{
  // Two more shapes of the #1348 journey, through the real lineage evidence
  // and the real applyVerseRows.
  //   ancestor: the editor's "Merge branch 'master'" has master's tip at that
  //     moment (another book's export) as its second parent; our EZK export is
  //     only an ancestor of it. Its first-parent diff still carries 48:13.
  //   equal: the merge's EZK file is byte-identical to our export (the editor
  //     touched other books only; Gitea lists a merge's files against its
  //     first parent, so the ledger still matches it to 26-EZK.usfm), and it
  //     is the only human commit in the window.
  const MERGE = "1088141100000000000000000000000000000000";
  const HUMAN = "c20a06c500000000000000000000000000000000";
  const EXPORT = "3aea90c600000000000000000000000000000000";
  const TIP = "c151f0d600000000000000000000000000000000"; // master's tip: our JER export
  const BASE = "11c6654a00000000000000000000000000000000";
  const PATH = "26-EZK.usfm";
  const SINCE = Math.floor(Date.parse("2026-11-12T00:00:00Z") / 1000);
  const usfm = (v2, v13) =>
    ["\\id EZK", "\\c 47", "\\v 1 one", `\\v 2 ${v2}`, "\\c 48", "\\v 12 twelve", `\\v 13 ${v13}`, "\\v 14 fourteen", ""].join("\n");
  const OLD = "about 13.5 kilometers";
  const EXPORTED = "13.5 kilometers in length [(east to west)]";
  const APP = "13.5 kilometers in length {(east to west)}";
  const hdr = [`diff --git a/${PATH} b/${PATH}`, `--- a/${PATH}`, `+++ b/${PATH}`];
  const mergeDiff = [...hdr, "@@ -7 +7 @@", `-\\v 13 ${OLD}`, `+\\v 13 ${EXPORTED}`, ""].join("\n");
  const body = (b) => ({ ok: true, headers: { get: () => null }, arrayBuffer: async () => new TextEncoder().encode(b).buffer });
  const gitea = (sha, message, date, parents) => ({
    sha,
    commit: { message, author: { email: "e@example.org", name: "n", date }, committer: { date } },
    parents: parents.map((p) => ({ sha: p })),
  });
  const list = (arr) => ({ ok: true, headers: { get: (k) => (k.toLowerCase() === "x-hasmore" ? "false" : null) }, json: async () => arr });
  const exportCommit = { sha: EXPORT, message: "bible-editor: EZK ust → master (#4886)", authorEmail: "editor@example.org", parentSha: BASE, allParentShas: [BASE] };

  const journey = async (label, mergeParents, mergeText) => {
    const texts = { [BASE]: usfm("two", OLD), [HUMAN]: usfm("two", OLD), [EXPORT]: usfm("two", EXPORTED), [MERGE]: mergeText };
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes(`commits?sha=${TIP}&path=`)) return list([gitea(EXPORT, exportCommit.message, "2026-11-12T19:18:36Z", [BASE])]);
      if (u.includes(`commits?sha=${HUMAN}&path=`)) return list([]);
      if (u.includes(`${MERGE}.diff`)) return body(mergeDiff);
      // Gitea's blob id of the file at a commit: the same text, the same id.
      for (const [sha, t] of Object.entries(texts)) {
        if (u.includes(`/git/trees/${sha}`)) {
          const blob = (t === texts[EXPORT] ? "e" : t === texts[MERGE] ? "d" : "a").repeat(40);
          return { ok: true, headers: { get: () => null }, json: async () => ({ truncated: false, tree: [{ path: PATH, type: "blob", sha: blob }] }) };
        }
      }
      for (const [sha, t] of Object.entries(texts)) if (u.includes(`ref=${sha}`)) return body(t);
      throw new Error(`unexpected fetch: ${u}`);
    };
    let lineage;
    try {
      const commits = [
        { sha: MERGE, message: "Merge branch 'master' of git.door43.org:unfoldingWord/en_ust", authorEmail: "rich.mahn@unfoldingword.org", parentSha: mergeParents[0], allParentShas: mergeParents },
        exportCommit,
      ].map(classifyMasterCommit);
      const humans = commits.filter((c) => c.kind === "human");
      const oursShas = commits.filter((c) => c.kind === "ours").map((c) => c.sha);
      const humanRefs = await fetchHumanTouchedRefs({}, "en_ust", PATH, humans, oursShas, { sinceTime: SINCE });
      lineage = compactLineage(summarizeLineage(commits, { incomplete: false, incompleteReason: "", humanRefs }));
    } finally {
      globalThis.fetch = realFetch;
    }
    eq(lineage.mayHoldHumanEdit, true, `${label}: the file-level answer still says a human moved the file`);
    const { env, sqlite } = freshEnv();
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (36, 36, 'translator')`).run();
    sqlite
      .prepare(
        `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
         VALUES (?, 48, 13, NULL, ?, ?, ?, 9, 36)`,
      )
      .run(BOOK, VERSION, contentJson(APP), APP);
    const boundary = Number(
      sqlite
        .prepare(
          `INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at)
           VALUES ('verse', ?, ?, 'update', ?, 100)`,
        )
        .run(`${BOOK}/48/13/${VERSION}`, BOOK, JSON.stringify({ content: JSON.parse(contentJson(OLD)) })).lastInsertRowid,
    );
    const counts = await applyVerseRowsForTest(
      env, BOOK, VERSION, [verse(48, 13, EXPORTED)], null,
      { confirmedAt: 200, editId: boundary, lineage }, false,
    );
    const row = sqlite.prepare("SELECT content_json, version FROM verses WHERE book = ? AND chapter = 48 AND verse = 13").get(BOOK);
    eq(row.content_json, contentJson(APP), `${label}: the translator's later app edit survives`);
    eq(counts.merge_adopted, 0, `${label}: …no adoption is counted`);
  };
  // The merge also fixes 47:2 itself, so its evidence is a real ref set.
  await journey("ancestor", [HUMAN, TIP], usfm("two \\b fixed", EXPORTED));
  await journey("equal", [HUMAN, EXPORT], usfm("two", EXPORTED));
}

console.log("\n[#537: a content-bearing 'baseline' edit_log row recovers an ancestor the id boundary alone would miss]");
{
  // pipelineImport.ts writes an action='baseline' row holding the pre-AI
  // content, with `created_at` back-dated to that content's own timestamp —
  // but its `id` is assigned at AI-run time, so it is not chronological with
  // its content. A verse whose ONLY pre-watermark content-bearing history is
  // such a row must still recover it as its merge ancestor via the
  // created_at boundary, even when the id boundary (masterEditId) sits
  // BEFORE the baseline row's real (late-assigned) id — reproducing all 186
  // of the JER/EZK verses issue #537 measured as permanently keep_no_base
  // before this fix.
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 1, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 7, 3, NULL, ?, ?, ?, 1, 1)`,
    )
    .run(BOOK, VERSION, contentJson("the baseline text"), "the baseline text");
  // Back-dated baseline row: created_at (500) predates the watermark
  // (confirmedAt 1000), but masterEditId (0) is set BELOW this row's real
  // autoincrement id — exactly the "id is not chronological with content"
  // shape pipelineImport.ts produces.
  sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at)
       VALUES ('verse', ?, ?, 'baseline', ?, 500)`,
    )
    .run(`${BOOK}/7/3/${VERSION}`, BOOK, JSON.stringify({ content: JSON.parse(contentJson("the baseline text")) }));

  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, [verse(7, 3, "master's differing text")], null,
    { confirmedAt: 1000, editId: 0 }, false,
  );

  const row = sqlite
    .prepare("SELECT content_json, version FROM verses WHERE book = ? AND chapter = 7 AND verse = 3")
    .all(BOOK)[0];
  eq(
    JSON.parse(row.content_json).verseObjects[0].text,
    "master's differing text",
    "master's content is adopted — the baseline row was found as a real ancestor, not treated as no-base",
  );
  eq(row.version, 2, "the adoption actually wrote a new version");
  eq(counts.merge_adopted, 1, "counted as a landed adoption");
  eq(counts.merge_no_base, 0, "NOT counted as unadjudicable — the pre-fix regression this test guards");

  const conflict = sqlite
    .prepare("SELECT action, reason FROM verse_merge_conflicts WHERE book = ? AND chapter = 7 AND verse = 3")
    .all(BOOK)[0];
  eq(
    conflict.action,
    "adopt",
    "a clean adoption, not 'adopt_conflict' — the baseline row's own id must not be misread as a human edit landing after the export (D1 never actually moved)",
  );
  eq(conflict.reason, "master_only", "…for the right reason: only master moved since the (recovered) ancestor");
  // Issue #1137: the CAS batch settles a landed overwrite's speculative capture
  // in the same transaction, so no retry could roll this row back.
  eq(
    sqlite.prepare("SELECT prior_run, prior_json FROM verse_merge_conflicts WHERE book = ? AND chapter = 7 AND verse = 3").all(BOOK)[0],
    { prior_run: null, prior_json: null },
    "…and the landed overwrite's speculative capture is settled with the write",
  );
}

console.log("\n[#537 fallout: a GENUINE human edit after export still blocks clean-adopt, alongside a recovered baseline ancestor]");
{
  // Companion to the case above: excluding 'baseline' rows from
  // human_edit_after_export must not blind the probe to a REAL post-export
  // human edit landing on the same verse. `ours` is made byte-identical to
  // `base` (as in the case above) so that, absent the real update row, this
  // would ALSO clean-adopt via case 5 — the only thing that must change the
  // outcome here is the genuine 'update' entry after the boundary.
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 1, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 8, 4, NULL, ?, ?, ?, 2, 1)`,
    )
    .run(BOOK, VERSION, contentJson("the baseline text"), "the baseline text");
  sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at)
       VALUES ('verse', ?, ?, 'baseline', ?, 500)`,
    )
    .run(`${BOOK}/8/4/${VERSION}`, BOOK, JSON.stringify({ content: JSON.parse(contentJson("the baseline text")) }));
  // A real human edit, logged with a real edit_log id AFTER the boundary —
  // this is the signal the probe must still catch even though its content
  // (coincidentally, e.g. an undo) matches the ancestor byte-for-byte.
  sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
       VALUES ('verse', ?, ?, 1, 1, 2, 'update', ?, 1500)`,
    )
    .run(`${BOOK}/8/4/${VERSION}`, BOOK, JSON.stringify({ content: JSON.parse(contentJson("the baseline text")) }));

  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, [verse(8, 4, "master's differing text")], null,
    { confirmedAt: 1000, editId: 0 }, false,
  );

  const conflict = sqlite
    .prepare("SELECT action, reason FROM verse_merge_conflicts WHERE book = ? AND chapter = 8 AND verse = 4")
    .all(BOOK)[0];
  eq(
    conflict.action,
    "adopt_conflict",
    "the real post-export human edit still blocks the clean-adopt path (case 5), landing on the flagged both_changed path instead",
  );
  // Issue #633 / #788: record-time refinement names every visible axis. This
  // fixture changes wording and punctuation (no alignment groups), so the
  // stored reason is the explicit combined canonical reason.
  eq(conflict.reason, "both_changed_wording_punctuation", "…for the right (visible-axes) reason");
  eq(counts.merge_adopted, 1, "still adopts (master wins on both_changed by default), but AS a flagged conflict, not silently");
}

console.log("\n[keep_no_base collects an editor ref carrying the verse's CURRENT version (issue #544)]");
{
  // A genuinely human-edited verse (updated_by set, no AI-only edit_log entry)
  // that differs from master, with NO edit_log row at all — so the merge
  // ancestor is unrecoverable (base === null) and computeVerseMerge returns
  // keep_no_base. This is the exact scenario the admin-only banner (#537) used
  // to leave the owning translator with no notice at all.
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (9, 900, 'translator9')`).run();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, ?, ?, NULL, ?, ?, ?, 5, 9)`,
    )
    .run(BOOK, 7, 3, VERSION, contentJson("app's own text"), "app's own text");

  const cutoff = { confirmedAt: Math.floor(Date.now() / 1000), editId: null };
  const counts = await applyVerseRowsForTest(
    env,
    BOOK,
    VERSION,
    [verse(7, 3, "master's differing text")],
    null,
    cutoff,
    false,
  );

  eq(counts.merge_no_base, 1, "counted as keep_no_base — no ancestor recoverable, ours != theirs");
  eq(counts.merge_no_base_refs, ["7:3"], "the (capped, display) ref names the verse");
  eq(
    counts.merge_no_base_editor_refs,
    [{ chapter: 7, verse: 3, version: 5 }],
    "the (uncapped, editor-attribution) ref carries the verse's CURRENT D1 version — not overwritten, so no version bump",
  );

  // The verse itself was never touched — keep_no_base's whole point is that D1
  // is kept exactly as it was.
  const row = sqlite
    .prepare("SELECT content_json, version FROM verses WHERE book = ? AND chapter = ? AND verse = ?")
    .all(BOOK, 7, 3)[0];
  eq(JSON.parse(row.content_json).verseObjects[0].text, "app's own text", "D1's content is untouched");
  eq(row.version, 5, "D1's version is untouched — nothing was written");
}

console.log("\n[locked book: keep_no_base is still counted (issue #1006)]");
{
  // Same no-ancestor verse as above, on a LOCKED book. The alert's locked
  // wording is decided when it is raised (bookLockedForAlert, below).
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT OR REPLACE INTO book_locks (book, locked, set_at, set_by) VALUES (?, 1, 100, NULL)`).run(BOOK);
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (9, 900, 'translator9')`).run();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, ?, ?, NULL, ?, ?, ?, 5, 9)`,
    )
    .run(BOOK, 7, 3, VERSION, contentJson("app's own text"), "app's own text");

  const cutoff = { confirmedAt: Math.floor(Date.now() / 1000), editId: null };
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, [verse(7, 3, "master's differing text")], null, cutoff, false,
  );

  eq(counts.merge_no_base, 1, "locked book: still keep_no_base (no ancestor, ours != theirs)");
}

console.log("\n[merge alert lock wording: decided at raise time, false for a lock/push run (issues #1006, #1110)]");
{
  // A1: an admin lock/push (allowLocked, one book + one resource) runs the
  // pre-export reimport on the locked book and then DOES push D1 over Door43,
  // so that run's alert must keep the unlocked "tonight's export will
  // overwrite" wording. Also: an unlock part-way through the run means the
  // export will not skip the book, so the lock is re-read when the alert is
  // raised.
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT OR REPLACE INTO book_locks (book, locked, set_at, set_by) VALUES (?, 1, 100, NULL)`).run(BOOK);
  eq(await bookLockedForAlert(env, BOOK, "ult"), true, "locked as the alert is raised: locked wording");
  eq(await bookLockedForAlert(env, BOOK, "ult", "ult"), false,
    "lock/push run for this resource: the export WILL push, so unlocked (overwrite) wording");
  eq(await bookLockedForAlert(env, BOOK, "ust", "ult"), true,
    "a lock/push override for another resource does not apply to this one");
  sqlite.prepare(`INSERT OR REPLACE INTO book_locks (book, locked, set_at, set_by) VALUES (?, 0, 200, NULL)`).run(BOOK);
  eq(await bookLockedForAlert(env, BOOK, "ult"), false,
    "unlocked part-way through the run: the export will not skip it, so unlocked wording");
  const failing = { DB: { prepare() { throw new Error("simulated D1 outage"); } } };
  eq(await bookLockedForAlert(failing, BOOK, "ult"), false,
    "a failed lock read falls back to the unlocked (warning) wording rather than failing the alert");
}

console.log("\n[#790: first edit after watermark recovers the exact confirmed-render ancestor]");
{
  const stagedBases = new Map([["7:3", contentJson("published")]]);
  eq(
    confirmedBasesForCutoffForTest({ confirmedAt: 100, editId: 5, bases: stagedBases }, { confirmedAt: 100, editId: 5 }) === stagedBases,
    true,
    "a staged ancestor map is accepted only at its exact confirmation boundary",
  );
  eq(
    confirmedBasesForCutoffForTest({ confirmedAt: 100, editId: 5, bases: stagedBases }, { confirmedAt: 101, editId: 6 }),
    null,
    "a newer confirmation between planning and chunk apply rejects the stale map",
  );
  const AI_ONLY = {
    mayHoldHumanEdit: false, hasHumanCommit: false, incomplete: false, incompleteReason: "",
    counts: { ours: 1, ai: 1, human: 0 }, humanShas: [], refsComplete: false,
    humanRefs: [], refsReason: "not_measured",
  };
  const seed = () => {
    const { env, sqlite } = freshEnv();
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (9, 900, 'translator9')`).run();
    sqlite.prepare(
      `INSERT INTO verses (book, chapter, verse, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 7, 3, ?, ?, 'app edit', 2, 9)`,
    ).run(BOOK, VERSION, contentJson("app edit"));
    const boundary = sqlite.prepare(
      `INSERT INTO edit_log (kind, row_key, book, action, payload_json, source)
       VALUES ('verse', ?, ?, 'create', ?, 'dcs_reimport')`,
    ).run(`${BOOK}/9/9/${VERSION}`, BOOK, JSON.stringify({ content: JSON.parse(contentJson("other verse")) }));
    sqlite.prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json)
       VALUES ('verse', ?, ?, 9, 1, 2, 'update', ?)`,
    ).run(`${BOOK}/7/3/${VERSION}`, BOOK, JSON.stringify({ content: JSON.parse(contentJson("app edit")) }));
    return { env, sqlite, boundary: Number(boundary.lastInsertRowid) };
  };
  const cutoff = (boundary, bases) => ({
    confirmedAt: 1000,
    editId: boundary,
    lineage: AI_ONLY,
    confirmedVerseBases: bases,
  });

  {
    const { env, sqlite, boundary } = seed();
    const counts = await applyVerseRowsForTest(
      env, BOOK, VERSION, [verse(7, 3, "published")], null,
      cutoff(boundary, new Map([["7:3", contentJson("published")]])), false,
    );
    eq(counts.merge_no_base, 0, "stored render removes the false no-base outcome");
    eq(counts.skipped_edited, 1, "master unchanged from the recovered base keeps the app edit");
    eq(sqlite.prepare(`SELECT COUNT(*) AS n FROM verse_merge_conflicts WHERE book = ?`).get(BOOK).n, 0,
      "…and creates no review warning");
  }

  {
    const { env, sqlite, boundary } = seed();
    const counts = await applyVerseRowsForTest(
      env, BOOK, VERSION, [verse(7, 3, "AI changed master")], null,
      cutoff(boundary, new Map([["7:3", contentJson("published")]])), false,
    );
    eq(counts.merge_no_base, 0, "master moving on this verse is adjudicated with the recovered base");
    eq(counts.merge_kept_ai, 1, "…and complete AI-only lineage keeps the translator's app edit");
  }

  {
    const { env, boundary } = seed();
    const counts = await applyVerseRowsForTest(
      env, BOOK, VERSION, [verse(7, 3, "published")], null,
      cutoff(boundary, null), false,
    );
    eq(counts.merge_no_base, 1, "missing stored render remains keep_no_base (never guessed)");
  }

  {
    const { env, boundary } = seed();
    const counts = await applyVerseRowsForTest(
      env, BOOK, VERSION, [verse(7, 3, "published")], null,
      cutoff(boundary, new Map([["7:4", contentJson("another verse")]])), false,
    );
    eq(counts.merge_no_base, 1, "a stored book missing this verse remains keep_no_base");
  }

  {
    const { env, sqlite, boundary } = seed();
    sqlite.prepare(
      `UPDATE edit_log SET row_key = ?, payload_json = '{"bad":true}' WHERE id = ?`,
    ).run(`${BOOK}/7/3/${VERSION}`, boundary);
    const counts = await applyVerseRowsForTest(
      env, BOOK, VERSION, [verse(7, 3, "published")], null,
      cutoff(boundary, new Map([["7:3", contentJson("published")]])), false,
    );
    eq(counts.merge_no_base, 1, "a present but unusable under-boundary log is not replaced by the render fallback");
  }
}

// ── Issue #539: a merge adoption that would store the bytes already stored ──
//
// THE SHAPE. computeVerseMerge decides "adopt" on master's bytes AS THEY
// ARRIVE. applyVerseRows then normalizes those bytes toward D1's before
// writing them — healIncomingReplacementChars, and canonizeAlignmentSource,
// which rewrites every `\zaln-s` milestone's x-content/x-lemma to the
// canonical UHB source-word bytes D1 already holds. When master's ONLY
// divergence was inside that canonization kernel, the adoption lands on
// exactly D1's stored string. Pre-fix that still wrote: version+1, an
// edit_log row, a verse_merge_conflicts row, and every open tab's If-Match
// invalidated — for a change nobody could see. And it recurs EVERY night,
// because neither side moves: master keeps its form, canonize keeps undoing
// it. That is a version-inflation engine, not a one-off.
//
// WHY IT IS ASSERTED HERE, on the real applyVerseRows over real SQLite: the
// guard has to sit AFTER canonization and compare the three columns the
// UPDATE actually binds. A pure test of computeVerseMerge cannot see that —
// the merge is right to say "master differs"; it is the WRITE that is a no-op.
console.log("\n[a verse adoption whose canonized bytes already match D1 writes nothing (issue #539)]");
{
  const { env, sqlite } = freshEnv();
  // One aligned word. `lemma` is the only thing master got wrong, and
  // canonizeAlignmentSource is exactly the pass that repairs it from UHB.
  // Deliberately not x-content: content feeds alignmentDelta's sourceKey, so
  // moving it would risk a keep_alignment_refused and test the wrong branch.
  const UHB_FORM = "בָּרָ֣א";
  const UHB_LEMMA = "בָּרָא";
  const tree = (lemma) => ({
    verseObjects: [
      {
        tag: "zaln",
        type: "milestone",
        strong: "H1254",
        lemma,
        content: UHB_FORM,
        children: [{ tag: "w", type: "word", text: "created" }],
      },
    ],
  });
  const oursJson = JSON.stringify(tree(UHB_LEMMA));
  // Master carries an under-pointed lemma. Same key order, so once canonize
  // repairs it the re-stringified tree is byte-identical to `oursJson` — which
  // is the whole point: only a byte comparison of the FINAL value can tell.
  const theirsJson = JSON.stringify(tree("בּרא"));

  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (9, 909, 'translator')`).run();
  // The human-edited ULT verse (updated_by set → routes through the merge).
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 5, 1, NULL, 'ULT', ?, 'created', 4, 9)`,
    )
    .run(BOOK, oursJson);
  // The UHB source row canonizeAlignmentSource reads its canonical bytes from.
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version)
       VALUES (?, 5, 1, NULL, 'UHB', ?, ?, 1)`,
    )
    .run(
      BOOK,
      JSON.stringify({
        verseObjects: [
          { tag: "w", type: "word", text: UHB_FORM, strong: "H1254", lemma: UHB_LEMMA, morph: "He,Vqp3ms" },
        ],
      }),
      UHB_FORM,
    );
  // The ancestor: D1's own content, logged before the watermark boundary. base
  // == ours is what makes computeVerseMerge return a clean "adopt".
  const anc = sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
       VALUES ('verse', ?, ?, 9, 3, 4, 'update', ?, 100)`,
    )
    .run(`${BOOK}/5/1/ULT`, BOOK, JSON.stringify({ plain_text: "created", content: oursJson }));
  const boundary = Number(anc.lastInsertRowid);

  const counts = await applyVerseRowsForTest(
    env,
    BOOK,
    "ULT",
    [{ chapter: 5, verse: 1, verseEnd: null, contentJson: theirsJson, plainText: "created" }],
    null,
    { confirmedAt: 200, editId: boundary },
    false,
  );

  eq(counts.merge_noop_skipped, 1, "the adoption is counted as a skipped no-op, not silently dropped");
  eq(counts.merge_adopted, 0, "…and NOT counted as an adoption that landed");
  eq(
    counts.apply_incomplete,
    false,
    "…and does NOT withhold the resource watermark — D1 already holds master's bytes, so nothing is stale to retry",
  );

  const row = sqlite
    .prepare("SELECT content_json, version FROM verses WHERE book = ? AND chapter = 5 AND verse = 1 AND bible_version = 'ULT'")
    .all(BOOK)[0];
  eq(row.version, 4, "the version does not move — THE assertion this fix exists for");
  eq(row.content_json, oursJson, "…and the stored bytes are untouched");
  eq(
    sqlite.prepare("SELECT COUNT(*) AS n FROM edit_log WHERE row_key = ?").all(`${BOOK}/5/1/ULT`)[0].n,
    1,
    "no edit_log row was written for a write that never happened (only the seeded ancestor remains)",
  );
  eq(
    sqlite.prepare("SELECT COUNT(*) AS n FROM verse_merge_conflicts").all()[0].n,
    0,
    "and no verse_merge_conflicts row: overwritten_version would point a reviewer at text nothing replaced",
  );
}

// The other half of the same guard — without this, "stop writing" could be
// satisfied by simply not writing at all. A verse master genuinely moved must
// still be adopted and must still bump.
console.log("\n[…but a real out-of-band master change on the same shape STILL adopts and STILL bumps]");
{
  const { env, sqlite } = freshEnv();
  const UHB_FORM = "בָּרָ֣א";
  const UHB_LEMMA = "בָּרָא";
  const tree = (target) => ({
    verseObjects: [
      {
        tag: "zaln",
        type: "milestone",
        strong: "H1254",
        lemma: UHB_LEMMA,
        content: UHB_FORM,
        children: [{ tag: "w", type: "word", text: target }],
      },
    ],
  });
  const oursJson = JSON.stringify(tree("created"));
  const theirsJson = JSON.stringify(tree("made"));

  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (9, 909, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 5, 1, NULL, 'ULT', ?, 'created', 4, 9)`,
    )
    .run(BOOK, oursJson);
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version)
       VALUES (?, 5, 1, NULL, 'UHB', ?, ?, 1)`,
    )
    .run(
      BOOK,
      JSON.stringify({
        verseObjects: [
          { tag: "w", type: "word", text: UHB_FORM, strong: "H1254", lemma: UHB_LEMMA, morph: "He,Vqp3ms" },
        ],
      }),
      UHB_FORM,
    );
  const anc = sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
       VALUES ('verse', ?, ?, 9, 3, 4, 'update', ?, 100)`,
    )
    .run(`${BOOK}/5/1/ULT`, BOOK, JSON.stringify({ plain_text: "created", content: oursJson }));

  const counts = await applyVerseRowsForTest(
    env,
    BOOK,
    "ULT",
    [{ chapter: 5, verse: 1, verseEnd: null, contentJson: theirsJson, plainText: "made" }],
    null,
    { confirmedAt: 200, editId: Number(anc.lastInsertRowid) },
    false,
  );

  eq(counts.merge_adopted, 1, "master's real edit is adopted");
  eq(counts.merge_noop_skipped, 0, "…and is NOT swallowed by the no-change guard");
  const row = sqlite
    .prepare("SELECT content_json, version FROM verses WHERE book = ? AND chapter = 5 AND verse = 1 AND bible_version = 'ULT'")
    .all(BOOK)[0];
  eq(row.version, 5, "the version DOES move for a real content change");
  eq(JSON.parse(row.content_json).verseObjects[0].children[0].text, "made", "…and master's text landed");
}

// S1 (cold review): a CONFLICTED no-op adopt must keep its review row.
//
// The one shape where the no-op is not benign. If a Door43 maintainer's
// out-of-band fix lived in the `\zaln-s` source attributes and D1's UHB row is
// stale, canonizeAlignmentSource rewrites that fix back to D1's stale bytes —
// which is precisely WHY the adopted bytes end up matching. The stored data is
// no worse than before the guard (the same stale bytes would have been
// written), but silently dropping the verse_merge_conflicts row would also drop
// the review-banner entry raiseVerseMergeConflictAlert raises from it, and the
// condition recurs every night with nobody told. So: still no write, still no
// version bump — but the row survives, with overwritten_version NULL because
// nothing was overwritten.
console.log("\n[a CONFLICTED no-op adopt writes nothing but KEEPS its review row (issue #539, cold review S1)]");
{
  const { env, sqlite } = freshEnv();
  const UHB_FORM = "בָּרָ֣א";
  const UHB_LEMMA = "בָּרָא";
  const tree = (lemma) => ({
    verseObjects: [
      {
        tag: "zaln",
        type: "milestone",
        strong: "H1254",
        lemma,
        content: UHB_FORM,
        children: [{ tag: "w", type: "word", text: "created" }],
      },
    ],
  });
  const oursJson = JSON.stringify(tree(UHB_LEMMA));
  const theirsJson = JSON.stringify(tree("בּרא"));
  // A THIRD value for the ancestor, so both sides read as moved since it —
  // that is what makes computeVerseMerge return adopt_conflict rather than a
  // clean adopt.
  const baseJson = JSON.stringify(tree("ANCESTOR-LEMMA"));

  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (9, 909, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 8, 1, NULL, 'ULT', ?, 'created', 4, 9)`,
    )
    .run(BOOK, oursJson);
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version)
       VALUES (?, 8, 1, NULL, 'UHB', ?, ?, 1)`,
    )
    .run(
      BOOK,
      JSON.stringify({
        verseObjects: [
          { tag: "w", type: "word", text: UHB_FORM, strong: "H1254", lemma: UHB_LEMMA, morph: "He,Vqp3ms" },
        ],
      }),
      UHB_FORM,
    );
  const anc = sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
       VALUES ('verse', ?, ?, 9, 3, 4, 'update', ?, 100)`,
    )
    .run(`${BOOK}/8/1/ULT`, BOOK, JSON.stringify({ plain_text: "created", content: baseJson }));

  const counts = await applyVerseRowsForTest(
    env,
    BOOK,
    "ULT",
    [{ chapter: 8, verse: 1, verseEnd: null, contentJson: theirsJson, plainText: "created" }],
    null,
    { confirmedAt: 200, editId: Number(anc.lastInsertRowid) },
    false,
  );

  eq(counts.merge_noop_skipped, 1, "the conflicted adoption is still skipped as a no-op");
  eq(counts.merge_adopted, 0, "…and not counted as landed");
  const row = sqlite
    .prepare("SELECT content_json, version FROM verses WHERE book = ? AND chapter = 8 AND verse = 1 AND bible_version = 'ULT'")
    .all(BOOK)[0];
  eq(row.version, 4, "…the version still does not move");
  eq(row.content_json, oursJson, "…and the stored bytes are untouched");

  const mc = sqlite
    .prepare("SELECT action, reason, overwritten_version FROM verse_merge_conflicts WHERE chapter = 8 AND verse = 1")
    .all();
  eq(mc.length, 1, "the review row SURVIVES — a human still needs to see this collision");
  eq(mc[0].action, "adopt_conflict", "…recorded as the conflict it is");
  eq(
    mc[0].overwritten_version,
    null,
    "…with overwritten_version NULL: nothing was replaced, so it must not point a reviewer at text that still stands",
  );
}

// Issue #977: master differs from D1 ONLY in Hebrew combining-mark order.
// D1 holds x-lemma in the UHB order canonize stores (dagesh U+05BC before the
// vowel); Door43 master holds NFC (vowel first). Canonize turns master back
// into D1's exact bytes, so this is the same byte no-op as S1 above — but it
// is not S1's folded-back source fix: master carries no change at all beyond
// mark order. 2026-09-25 prod (MIC UST 5:11 and 20 more): keeping the S1 row
// promoted a stored adopt_no_visible_change to adopt_conflict, the upsert kept
// its old overwritten_version, and editors got "Door43 overwrote your edits"
// for text nobody changed. A mark-order-only no-op writes no row at all.
console.log("\n[a mark-order-only no-op adopt drops its review row (issue #977)]");
{
  const { env, sqlite } = freshEnv();
  const UHB_LEMMA = "בָּרָא"; // bet dagesh qamats resh qamats alef
  const NFC_LEMMA = "בָּרָא"; // bet qamats dagesh …
  eq(UHB_LEMMA === NFC_LEMMA, false, "fixture: the lemmas differ byte-for-byte");
  eq(UHB_LEMMA.normalize("NFC"), NFC_LEMMA, "fixture: …and only in mark order");
  const UHB_FORM = UHB_LEMMA;
  const tree = (lemma) => ({
    verseObjects: [
      {
        tag: "zaln",
        type: "milestone",
        strong: "H1254",
        lemma,
        content: UHB_FORM,
        children: [{ tag: "w", type: "word", text: "created" }],
      },
    ],
  });
  const oursJson = JSON.stringify(tree(UHB_LEMMA));
  const theirsJson = JSON.stringify(tree(NFC_LEMMA));
  const baseJson = JSON.stringify(tree("ANCESTOR-LEMMA"));

  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (9, 909, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 8, 1, NULL, 'ULT', ?, 'created', 6, 9)`,
    )
    .run(BOOK, oursJson);
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version)
       VALUES (?, 8, 1, NULL, 'UHB', ?, ?, 1)`,
    )
    .run(
      BOOK,
      JSON.stringify({
        verseObjects: [
          { tag: "w", type: "word", text: UHB_FORM, strong: "H1254", lemma: UHB_LEMMA, morph: "He,Vqp3ms" },
        ],
      }),
      UHB_FORM,
    );
  const anc = sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
       VALUES ('verse', ?, ?, 9, 3, 4, 'update', ?, 100)`,
    )
    .run(`${BOOK}/8/1/ULT`, BOOK, JSON.stringify({ plain_text: "created", content: baseJson }));
  // An earlier night's real, landed, invisible adoption: audit-only, no alert.
  sqlite
    .prepare(
      `INSERT INTO verse_merge_conflicts (book, resource, chapter, verse, action, reason, overwritten_version, detected_at, last_recorded_at)
       VALUES (?, 'ult', 8, 1, 'adopt_no_visible_change', 'both_changed_no_visible', 3, 50, 50)`,
    )
    .run(BOOK);

  const counts = await applyVerseRowsForTest(
    env,
    BOOK,
    "ULT",
    [{ chapter: 8, verse: 1, verseEnd: null, contentJson: theirsJson, plainText: "created" }],
    null,
    { confirmedAt: 200, editId: Number(anc.lastInsertRowid) },
    false,
  );

  eq(counts.merge_noop_skipped, 1, "the adoption is a byte no-op after canonize");
  const row = sqlite
    .prepare("SELECT content_json, version FROM verses WHERE book = ? AND chapter = 8 AND verse = 1 AND bible_version = 'ULT'")
    .all(BOOK)[0];
  eq(row.version, 6, "…the version does not move");
  eq(row.content_json, oursJson, "…and D1 keeps its UHB-order bytes");
  const mc = sqlite
    .prepare("SELECT action, reason, overwritten_version, last_recorded_at FROM verse_merge_conflicts WHERE chapter = 8 AND verse = 1")
    .all();
  eq(mc.length, 1, "the earlier audit row is still the only row");
  eq(mc[0].action, "adopt_no_visible_change", "…NOT promoted to adopt_conflict (that is what alerted the editor)");
  eq(mc[0].last_recorded_at, 50, "…and not re-recorded at all tonight");
}

// N4 (issue #978): the S1 folded-back source fix — NOT NFC-equal, so the #977
// mark-order drop does not apply — on a verse that already carries an earlier
// night's audit-only row with a pointer. The review row must survive (an admin
// needs to see the folded-back fix), and it must not inherit the old pointer:
// nothing was overwritten tonight, and a non-null pointer on an adopt_conflict
// is what sends "Door43 overwrote your edits" to an editor.
console.log("\n[a folded-back no-op on a verse with a prior audit row keeps its row, pointer NULL (issue #978, N4)]");
{
  const { env, sqlite } = freshEnv();
  const UHB_FORM = "בָּרָ֣א";
  const UHB_LEMMA = "בָּרָא";
  const tree = (lemma) => ({
    verseObjects: [
      {
        tag: "zaln",
        type: "milestone",
        strong: "H1254",
        lemma,
        content: UHB_FORM,
        children: [{ tag: "w", type: "word", text: "created" }],
      },
    ],
  });
  const oursJson = JSON.stringify(tree(UHB_LEMMA));
  const theirsJson = JSON.stringify(tree("בּרא"));
  eq(UHB_LEMMA.normalize("NFC") === "בּרא".normalize("NFC"), false, "fixture: master's lemma is NOT NFC-equal to D1's");
  const baseJson = JSON.stringify(tree("ANCESTOR-LEMMA"));

  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (9, 909, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 8, 1, NULL, 'ULT', ?, 'created', 4, 9)`,
    )
    .run(BOOK, oursJson);
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version)
       VALUES (?, 8, 1, NULL, 'UHB', ?, ?, 1)`,
    )
    .run(
      BOOK,
      JSON.stringify({
        verseObjects: [
          { tag: "w", type: "word", text: UHB_FORM, strong: "H1254", lemma: UHB_LEMMA, morph: "He,Vqp3ms" },
        ],
      }),
      UHB_FORM,
    );
  const anc = sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
       VALUES ('verse', ?, ?, 9, 3, 4, 'update', ?, 100)`,
    )
    .run(`${BOOK}/8/1/ULT`, BOOK, JSON.stringify({ plain_text: "created", content: baseJson }));
  sqlite
    .prepare(
      `INSERT INTO verse_merge_conflicts (book, resource, chapter, verse, action, reason, overwritten_version, detected_at, last_recorded_at)
       VALUES (?, 'ult', 8, 1, 'adopt_no_visible_change', 'both_changed_no_visible', 3, 50, 50)`,
    )
    .run(BOOK);

  const counts = await applyVerseRowsForTest(
    env,
    BOOK,
    "ULT",
    [{ chapter: 8, verse: 1, verseEnd: null, contentJson: theirsJson, plainText: "created" }],
    null,
    { confirmedAt: 200, editId: Number(anc.lastInsertRowid) },
    false,
  );

  eq(counts.merge_noop_skipped, 1, "the conflicted adoption is a byte no-op after canonize");
  const row = sqlite
    .prepare("SELECT content_json, version FROM verses WHERE book = ? AND chapter = 8 AND verse = 1 AND bible_version = 'ULT'")
    .all(BOOK)[0];
  eq(row.version, 4, "…the version does not move");
  const mc = sqlite
    .prepare("SELECT action, overwritten_version, last_recorded_at FROM verse_merge_conflicts WHERE chapter = 8 AND verse = 1")
    .all();
  eq(mc.length, 1, "one row for the verse");
  eq(mc[0].action, "adopt_conflict", "…promoted to adopt_conflict: the folded-back fix stays visible to admins");
  eq(mc[0].last_recorded_at > 50, true, "…re-recorded tonight");
  eq(mc[0].overwritten_version, null, "…with NO inherited pointer: nothing was overwritten, so no editor is alerted");
}

console.log("\n[#633: no-visible-change adoption is audit-only — not merge_conflicts, not the snackbar flag]");
{
  // End-to-end: both sides moved (adopt_conflict), storage bytes differ so the
  // write lands, but plain text + alignment groups match → adopt_no_visible_change.
  // That must NOT increment merge_conflicts (the UI snackbar derives
  // "flagged for review (merge conflict)" from that counter alone).
  const { summarizeReimport } = await import("../../web/src/lib/reimportSummary.ts");
  const { env, sqlite } = freshEnv();

  // Same readable text, different text-node boundaries — stableKey still
  // differs; extractPlainText / alignment groups do not.
  const oursJson = JSON.stringify({
    verseObjects: [{ type: "text", text: "Hello world" }],
  });
  const theirsJson = JSON.stringify({
    verseObjects: [
      { type: "text", text: "Hello" },
      { type: "text", text: " world" },
    ],
  });
  const baseJson = JSON.stringify({
    verseObjects: [{ type: "text", text: "ancestor" }],
  });

  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (9, 909, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 9, 1, NULL, 'ULT', ?, 'Hello world', 4, 9)`,
    )
    .run(BOOK, oursJson);
  const anc = sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
       VALUES ('verse', ?, ?, 9, 3, 4, 'update', ?, 100)`,
    )
    .run(`${BOOK}/9/1/ULT`, BOOK, JSON.stringify({ plain_text: "ancestor", content: baseJson }));
  // A second post-export human edit so human_edit_after_export is true even
  // if the content probe alone is ambiguous — both_changed requires both
  // sides moved since the ancestor.
  sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
       VALUES ('verse', ?, ?, 9, 3, 4, 'update', ?, 1500)`,
    )
    .run(
      `${BOOK}/9/1/ULT`,
      BOOK,
      JSON.stringify({ plain_text: "Hello world", content: JSON.parse(oursJson) }),
    );

  const counts = await applyVerseRowsForTest(
    env,
    BOOK,
    "ULT",
    [{ chapter: 9, verse: 1, verseEnd: null, contentJson: theirsJson, plainText: "Hello world" }],
    null,
    { confirmedAt: 200, editId: Number(anc.lastInsertRowid) },
    false,
  );

  const mc = sqlite
    .prepare("SELECT action, reason, overwritten_version FROM verse_merge_conflicts WHERE chapter = 9 AND verse = 1")
    .all()[0];
  eq(mc.action, "adopt_no_visible_change", "audit row records the no-visible-change action");
  eq(mc.reason, "both_changed_no_visible", "…with the no-visible reason");
  eq(counts.merge_adopted, 1, "the cosmetic write still lands as an adoption");
  eq(counts.merge_conflicts, 0, "…but is NOT counted as a merge conflict needing review");

  const summary = summarizeReimport({
    ok: true,
    book: BOOK,
    perResource: {},
    totals: { ...counts, errors: counts.errors ?? [] },
  });
  eq(
    summary.includes("flagged for review (merge conflict)"),
    false,
    `snackbar must not say flagged for review (got: ${summary})`,
  );
  eq(
    summary.includes("adopted from master"),
    true,
    "…while still reporting the adoption that did land",
  );
}

// ── Characterization, not a regression for the #539 write guard ─────────────
// The render round-trip gap (STATE.md: extract(render(x)) !== x for 16-19% of
// verses) is held one layer earlier, by verseMerge's stableKey lens: the two
// documented artifacts — a marker's `nextChar` flipping " " <-> "\n", and
// buildUsfm's blank-line reflow being absorbed into the following text node —
// both normalize away, so the merge returns keep_converged and NOTHING reaches
// the write path at all. Pinned here so that if anyone ever narrows that lens,
// the failure shows up as a verse-level no-write regression rather than as
// silent nightly churn. It passes with or without the #539 write guard, and is
// labelled as such deliberately.
console.log("\n[render round-trip churn on an edited verse writes nothing (held by stableKey, not by the #539 guard)]");
{
  const { env, sqlite } = freshEnv();
  const oursJson = JSON.stringify({
    verseObjects: [
      { tag: "q1", type: "quote", nextChar: "\n" },
      { type: "text", text: "In the beginning\n" },
    ],
  });
  // What a render -> reparse pass hands back for the same verse.
  const theirsJson = JSON.stringify({
    verseObjects: [
      { tag: "q1", type: "quote", nextChar: " " },
      { type: "text", text: "In the beginning\n\n" },
    ],
  });

  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (9, 909, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 6, 1, NULL, 'ULT', ?, 'In the beginning', 4, 9)`,
    )
    .run(BOOK, oursJson);
  const anc = sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
       VALUES ('verse', ?, ?, 9, 3, 4, 'update', ?, 100)`,
    )
    .run(`${BOOK}/6/1/ULT`, BOOK, JSON.stringify({ plain_text: "In the beginning", content: oursJson }));

  const counts = await applyVerseRowsForTest(
    env,
    BOOK,
    "ULT",
    [{ chapter: 6, verse: 1, verseEnd: null, contentJson: theirsJson, plainText: "In the beginning" }],
    null,
    { confirmedAt: 200, editId: Number(anc.lastInsertRowid) },
    false,
  );

  eq(counts.merge_adopted, 0, "round-trip churn is never adopted");
  eq(counts.merge_cosmetic_ignored, 1, "…and the raw-byte difference it did carry is still counted, not hidden");
  const row = sqlite
    .prepare("SELECT content_json, version FROM verses WHERE book = ? AND chapter = 6 AND verse = 1 AND bible_version = 'ULT'")
    .all(BOOK)[0];
  eq(row.version, 4, "the version does not move");
  eq(row.content_json, oursJson, "…and the stored bytes are untouched");
}

// ── Issue #788: a positively-attributed human cosmetic edit is preserved ───
//
// stableKey intentionally collapses intra-text whitespace, normally so an
// export/reparse artifact does not churn a human-owned row forever. That also
// hides a real human Door43 punctuation/spacing correction. The exception is
// intentionally much narrower than "a human somewhere touched the file": the
// lineage walk and its ref map must both be complete, the mapped refs must touch
// this verse/range, no later app edit may exist, and structure must be unchanged.
const COSMETIC_OURS = contentJson("—");
const COSMETIC_MASTER = contentJson("—\n");
const cosmeticHumanLineage = (refs, { complete = true } = {}) => ({
  mayHoldHumanEdit: true,
  hasHumanCommit: true,
  incomplete: !complete,
  incompleteReason: complete ? "" : "page_cap",
  counts: { ours: 0, ai: 0, human: 1 },
  humanShas: ["human-cosmetic"],
  refsComplete: complete,
  humanRefs: refs,
  refsReason: complete ? "" : "page_cap",
});

function seedCosmeticVerse(sqlite, { chapter = 12, verse = 3, verseEnd = null } = {}) {
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (91, 901, 'translator91')`).run();
  sqlite.prepare(
    `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, 4, 91)`,
  ).run(BOOK, chapter, verse, verseEnd, VERSION, COSMETIC_OURS, "—");
  const ancestor = sqlite.prepare(
    `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
     VALUES ('verse', ?, ?, 91, 3, 4, 'update', ?, 100)`,
  ).run(
    `${BOOK}/${chapter}/${verse}/${VERSION}`,
    BOOK,
    JSON.stringify({ content: JSON.parse(COSMETIC_OURS), plain_text: "—" }),
  );
  return Number(ancestor.lastInsertRowid);
}

console.log("\n[#788: complete human ref evidence adopts exact cosmetic master bytes without an editor alert]");
{
  const { env, sqlite } = freshEnv();
  const boundary = seedCosmeticVerse(sqlite);
  let sawAtomicWriteAuditPair = false;
  env.DB._beforeBatch.push((stmts) => {
    for (let i = 0; i + 1 < stmts.length; i++) {
      if (
        /UPDATE verses\s+SET content_json/.test(stmts[i].sql) &&
        /INSERT INTO edit_log[\s\S]*WHERE changes\(\) > 0/.test(stmts[i + 1].sql)
      ) sawAtomicWriteAuditPair = true;
    }
  });
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION,
    [{ chapter: 12, verse: 3, verseEnd: null, contentJson: COSMETIC_MASTER, plainText: "—\n" }],
    null,
    { confirmedAt: 200, editId: boundary, lineage: cosmeticHumanLineage(["12:3"]) },
    false,
  );
  const row = sqlite.prepare(`SELECT content_json, plain_text, version FROM verses WHERE book = ? AND chapter = 12 AND verse = 3`).get(BOOK);
  eq([row.content_json, row.plain_text, row.version], [COSMETIC_MASTER, "—\n", 5], "exact JER-shaped em-dash/newline master bytes land through the normal CAS adoption lane");
  eq(sawAtomicWriteAuditPair, true, "the verse write and changes()-gated history row share one transactional batch");
  eq([counts.merge_adopted, counts.merge_cosmetic_adopted, counts.merge_cosmetic_ignored], [1, 1, 0], "the landed exception is counted separately from ignored cosmetic differences");
  eq(
    sqlite.prepare(`SELECT action, reason, overwritten_version FROM verse_merge_conflicts WHERE book = ? AND resource = 'ult' AND chapter = 12 AND verse = 3`).get(BOOK),
    { action: "adopt", reason: "cosmetic_human", overwritten_version: 4 },
    "the durable audit says clean adopt / cosmetic_human and preserves the recovery pointer",
  );
  eq(sqlite.prepare(SELECT_ACTIVE_ALERTABLE_CONFLICTS_SQL).all(BOOK, "ult"), [], "a clean cosmetic adoption produces no editor-facing alert");
}

console.log("\n[#788: absent or incomplete per-ref evidence remains fail-closed]");
for (const [label, lineage] of [
  ["absent", null],
  ["incomplete", cosmeticHumanLineage(["12:3"], { complete: false })],
  ["complete but a different ref", cosmeticHumanLineage(["12:4"])],
  ["matching ref beside malformed evidence", cosmeticHumanLineage(["12:3", "not-a-ref"])],
  ["malformed positive verdict", { ...cosmeticHumanLineage(["12:3"]), mayHoldHumanEdit: 1 }],
  ["missing positive verdict", (() => {
    const { mayHoldHumanEdit: _drop, ...rest } = cosmeticHumanLineage(["12:3"]);
    return rest;
  })()],
]) {
  const { env, sqlite } = freshEnv();
  const boundary = seedCosmeticVerse(sqlite);
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION,
    [{ chapter: 12, verse: 3, verseEnd: null, contentJson: COSMETIC_MASTER, plainText: "—\n" }],
    null,
    { confirmedAt: 200, editId: boundary, lineage }, false,
  );
  const row = sqlite.prepare(`SELECT content_json, version FROM verses WHERE book = ? AND chapter = 12 AND verse = 3`).get(BOOK);
  eq([row.content_json, row.version], [COSMETIC_OURS, 4], `${label}: D1 is retained`);
  eq([counts.merge_cosmetic_adopted, counts.merge_cosmetic_ignored], [0, 1], `${label}: no evidence cannot open the cosmetic adoption lane`);
}

console.log("\n[#788: a later app edit closes the cosmetic lane even with an exact complete master ref]");
{
  const { env, sqlite } = freshEnv();
  const boundary = seedCosmeticVerse(sqlite);
  sqlite.prepare(
    `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
     VALUES ('verse', ?, ?, 91, 4, 4, 'update', ?, 300)`,
  ).run(`${BOOK}/12/3/${VERSION}`, BOOK, JSON.stringify({ content: JSON.parse(COSMETIC_OURS) }));
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION,
    [{ chapter: 12, verse: 3, verseEnd: null, contentJson: COSMETIC_MASTER, plainText: "—\n" }],
    null,
    { confirmedAt: 200, editId: boundary, lineage: cosmeticHumanLineage(["12:3"]) }, false,
  );
  const row = sqlite.prepare(`SELECT content_json, version FROM verses WHERE book = ? AND chapter = 12 AND verse = 3`).get(BOOK);
  eq([row.content_json, row.version], [COSMETIC_OURS, 4], "a post-export app edit wins; cosmetic master bytes are not adopted");
  eq([counts.merge_cosmetic_adopted, counts.merge_cosmetic_ignored], [0, 1], "the blocked attempt remains visible as ignored cosmetic drift");
}

console.log("\n[#788: a human ref in the second half of an unchanged bridge authorizes the whole bridged row]");
{
  const { env, sqlite } = freshEnv();
  const boundary = seedCosmeticVerse(sqlite, { chapter: 13, verse: 1, verseEnd: 2 });
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION,
    [{ chapter: 13, verse: 1, verseEnd: 2, contentJson: COSMETIC_MASTER, plainText: "—\n" }],
    null,
    { confirmedAt: 200, editId: boundary, lineage: cosmeticHumanLineage(["13:2"]) }, false,
  );
  const row = sqlite.prepare(`SELECT content_json, verse_end, version FROM verses WHERE book = ? AND chapter = 13 AND verse = 1`).get(BOOK);
  eq([row.content_json, row.verse_end, row.version], [COSMETIC_MASTER, 2, 5], "the second covered ref is evidence for the unchanged bridge's exact master bytes");
  eq(counts.merge_cosmetic_adopted, 1, "bridge-range evidence is counted as a cosmetic adoption");
}

console.log("\n[#788: a structural difference cannot enter the cosmetic content-adoption lane]");
{
  const { env, sqlite } = freshEnv();
  const boundary = seedCosmeticVerse(sqlite, { chapter: 14, verse: 1, verseEnd: null });
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION,
    [{ chapter: 14, verse: 1, verseEnd: 2, contentJson: COSMETIC_MASTER, plainText: "—\n" }],
    null,
    { confirmedAt: 200, editId: boundary, lineage: cosmeticHumanLineage(["14:1"]) }, false,
  );
  eq(counts.merge_cosmetic_adopted, 0, "the #788 byte-only counter stays zero when grouping differs");
  eq(counts.merge_cosmetic_ignored, 1, "the raw difference remains fail-closed on the content path");
}

console.log("\n[#788: a cosmetic adoption that loses its version-CAS race does not count or overwrite]");
{
  const { env, sqlite } = freshEnv();
  const boundary = seedCosmeticVerse(sqlite, { chapter: 15, verse: 1 });
  let raced = false;
  env.DB._beforeBatch.push((stmts) => {
    if (raced || !stmts.some((s) => /UPDATE verses\s+SET content_json/.test(s.sql))) return;
    raced = true;
    sqlite.prepare(`UPDATE verses SET version = version + 1, content_json = ?, plain_text = ? WHERE book = ? AND chapter = 15 AND verse = 1`)
      .run(contentJson("translator concurrent edit"), "translator concurrent edit", BOOK);
  });
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION,
    [{ chapter: 15, verse: 1, verseEnd: null, contentJson: COSMETIC_MASTER, plainText: "—\n" }],
    null,
    { confirmedAt: 200, editId: boundary, lineage: cosmeticHumanLineage(["15:1"]) }, false,
  );
  const row = sqlite.prepare(`SELECT content_json, version FROM verses WHERE book = ? AND chapter = 15 AND verse = 1`).get(BOOK);
  eq([row.content_json, row.version], [contentJson("translator concurrent edit"), 5], "the concurrent translator write survives the lost CAS");
  eq([counts.merge_adopted, counts.merge_cosmetic_adopted, counts.apply_incomplete], [0, 0, true], "a lost cosmetic adoption is not counted and withholds the watermark for retry");
  eq(sqlite.prepare(`SELECT COUNT(*) AS n FROM verse_merge_conflicts WHERE book = ? AND chapter = 15 AND verse = 1`).get(BOOK).n, 0,
    "the speculative cosmetic audit is removed when the CAS did not overwrite anything");
}

console.log("\n[#1132: a lost CAS race leaves an earlier night's still-pending overwrite alert row as it was]");
{
  const { env, sqlite } = freshEnv();
  const boundary = seedCosmeticVerse(sqlite, { chapter: 16, verse: 1 });
  // Monday: Door43 overwrote translator91's v2 here; the editor has not looked yet.
  sqlite.prepare(
    `INSERT INTO verse_merge_conflicts (book, resource, chapter, verse, action, reason, overwritten_version, alignment, detected_at, last_recorded_at)
     VALUES (?, 'ult', 16, 1, 'adopt_conflict', 'both_changed_wording', 2, '{"beforeAligned":3,"afterAligned":1,"lostWords":["monday"]}', 100, 100)`,
  ).run(BOOK);
  const monday = sqlite.prepare(`SELECT * FROM verse_merge_conflicts WHERE book = ? AND chapter = 16 AND verse = 1`).get(BOOK);
  let raced = false;
  env.DB._beforeBatch.push((stmts) => {
    if (raced || !stmts.some((s) => /UPDATE verses\s+SET content_json/.test(s.sql))) return;
    raced = true;
    sqlite.prepare(`UPDATE verses SET version = version + 1, content_json = ?, plain_text = ? WHERE book = ? AND chapter = 16 AND verse = 1`)
      .run(contentJson("translator concurrent edit"), "translator concurrent edit", BOOK);
    // Issue #1137 review A2: a non-adoption reimport write logged at the same
    // version (a source-attribute reconcile) must not read as this adoption
    // landing. The CAS batch's own gated log row is what settles a capture.
    const v = sqlite.prepare(`SELECT version FROM verses WHERE book = ? AND chapter = 16 AND verse = 1 AND bible_version = ?`).get(BOOK, VERSION).version;
    sqlite.prepare(
      `INSERT INTO edit_log (kind, row_key, book, prev_version, new_version, action, source) VALUES ('verse', ?, ?, ?, ?, 'update', 'dcs_reimport')`,
    ).run(`${BOOK}/16/1/${VERSION}`, BOOK, v - 1, v);
  });
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION,
    [{ chapter: 16, verse: 1, verseEnd: null, contentJson: COSMETIC_MASTER, plainText: "—\n" }],
    null,
    { confirmedAt: 200, editId: boundary, lineage: cosmeticHumanLineage(["16:1"]) }, false,
  );
  eq(raced, true, "the adoption's CAS lost its race");
  eq(counts.merge_cosmetic_adopted, 0, "nothing was adopted");
  const after = sqlite.prepare(`SELECT * FROM verse_merge_conflicts WHERE book = ? AND chapter = 16 AND verse = 1`).get(BOOK);
  const fields = (r) => r && [r.action, r.reason, r.overwritten_version, r.alignment, r.detected_at, r.last_recorded_at, r.resolved_at];
  eq(fields(after), fields(monday), "Monday's pending adopt_conflict row survives exactly as it was");
  eq([after?.prior_run, after?.prior_json], [null, null], "…restored through the real CAS batch and step 7b, its capture cleared (#1137)");
}

// Issue #1137 review C1: a structure component's CAS batch stays under D1's
// 100-statement batch cap at the widest component the planner allows. The
// per-row settles of an earlier draft made 3 + 3 x 40 = 123 statements, which
// D1 rejects, so a bridge that worked on main would never land.
console.log("\n[#1137 C1: the widest structure component's batch fits D1's caps]");
{
  const fakeEnv = {
    DB: {
      prepare: (sql) => {
        const st = { sql, args: [], bind: (...a) => { st.args = a; return st; } };
        return st;
      },
    },
  };
  const n = MAX_STRUCTURE_COMPONENT_ROWS;
  const absorbed = Array.from({ length: n }, (_, i) => ({
    chapter: 3, verse: i + 2, verse_end: null, version: 1, content_json: "{}", plain_text: "x",
  }));
  const aw = {
    adoption: { kind: "bridge", chapter: 3, anchor: { chapter: 3, verse: 1, verse_end: null, version: 4 },
      anchorMaster: { chapter: 3, verse: 1, verseEnd: n + 1 }, absorbed, recreated: [] },
    v: { chapter: 3, verse: 1, verseEnd: n + 1, contentJson: "{}", plainText: "x" },
    oldVersion: 4, mode: "merge", contentJson: "{}", plainText: "x",
  };
  const stmts = structureComponentForTest.stmts(fakeEnv, BOOK, "ULT", "ult", null, 1000, "door43-user", aw);
  eq(stmts.length, structureComponentForTest.size(aw), "the size the grouping uses matches the statements built");
  eq(stmts.length, 3 + 2 * n, `${n} absorbed rows: anchor pair, one settle, ${n} delete/log pairs`);
  eq(2 + 2 * n <= 100 && stmts.length <= 100, true, `main's ${2 + 2 * n} statements and this branch's ${stmts.length} both fit D1's 100`);
  eq(/^UPDATE verse_merge_conflicts/.test(stmts[2].sql) && /changes\(\) > 0/.test(stmts[2].sql), true,
    "the settle sits right after the anchor's gated edit_log row");
  eq(JSON.parse(stmts[2].args[2]).length, n + 1, "the settle covers the anchor and every absorbed row");
  const anchorParams = Math.max(...[...stmts[0].sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1])));
  eq(anchorParams <= 100 && stmts[0].args.length === anchorParams, true,
    `the anchor UPDATE binds ${anchorParams} parameters, within D1's 100 (unchanged by #1137)`);
}

// ── Issue #1005: the watermark lags one publish; the app edit already shipped ─
//
// JER ULT 29:23 / 49:21: master_confirmed_at still named the publish BEFORE our
// newest one, because Richard Mahn's em-dash join landed on top of that newest
// publish before any sync could positively confirm it. The app edits the
// boundary probe saw were already in that newest publish (book_resource_syncs'
// pushed_blob_sha / pushed_r2_key, whose PR the lineage lists among `ours`), so
// D1 held nothing master lacked — yet the cosmetic adoption was refused and the
// export put the newline back. The widening answers the probe from that publish,
// and ONLY when D1 still equals it at the verse.
const SHIPPED_PR = 4242;
const lineageWithOurPublish = (refs, oursPrNumbers = [SHIPPED_PR]) => ({
  ...cosmeticHumanLineage(refs),
  counts: { ours: 2, ai: 0, human: 1 },
  oursPrNumbers,
});
const unconfirmedPublishOf = (boundary, verses, prNumber = SHIPPED_PR) => ({
  confirmedAt: 200,
  editId: boundary,
  prNumber,
  verses: new Map(Object.entries(verses).map(([k, contentJson]) => [k, { contentJson, verseEnd: null }])),
});

function seedEditAfterConfirmedBoundary(sqlite, chapter, verse) {
  // An app edit strictly after the confirmed id boundary (and after the
  // confirmedAt timestamp) — the thing human_edit_after_export detects.
  sqlite.prepare(
    `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
     VALUES ('verse', ?, ?, 91, 4, 4, 'update', ?, 300)`,
  ).run(`${BOOK}/${chapter}/${verse}/${VERSION}`, BOOK, JSON.stringify({ content: JSON.parse(COSMETIC_OURS) }));
}

console.log("\n[#1005: an app edit after a lagging watermark that our newer publish already shipped does not block cosmetic_human]");
{
  const { env, sqlite } = freshEnv();
  const boundary = seedCosmeticVerse(sqlite);
  seedEditAfterConfirmedBoundary(sqlite, 12, 3);
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION,
    [{ chapter: 12, verse: 3, verseEnd: null, contentJson: COSMETIC_MASTER, plainText: "—\n" }],
    null,
    {
      confirmedAt: 200,
      editId: boundary,
      lineage: lineageWithOurPublish(["12:3"]),
      // D1's current verse IS the last pushed render's verse.
      unconfirmedPublish: unconfirmedPublishOf(boundary, { "12:3": COSMETIC_OURS }),
    },
    false,
  );
  const row = sqlite.prepare(`SELECT content_json, plain_text, version FROM verses WHERE book = ? AND chapter = 12 AND verse = 3`).get(BOOK);
  eq([row.content_json, row.plain_text, row.version], [COSMETIC_MASTER, "—\n", 5], "the human's master bytes are adopted through the CAS lane");
  eq([counts.merge_adopted, counts.merge_cosmetic_adopted, counts.merge_cosmetic_ignored], [1, 1, 0], "counted as a landed cosmetic adoption, not ignored drift");
  eq(
    sqlite.prepare(`SELECT action, reason, overwritten_version FROM verse_merge_conflicts WHERE book = ? AND resource = 'ult' AND chapter = 12 AND verse = 3`).get(BOOK),
    { action: "adopt", reason: "cosmetic_human", overwritten_version: 4 },
    "the audit says adopt / cosmetic_human",
  );
}

console.log("\n[#1005: the pushed render's verse is byte-different from D1 but renders identically (the usual production shape)]");
{
  // In production the shipped verse comes from extractVersesForRange over the
  // whole pushed file, so its JSON is rarely byte-equal to D1's stored
  // content_json. Same nodes, keys reordered: different bytes, same render.
  const reorder = (node) =>
    Array.isArray(node)
      ? node.map(reorder)
      : node && typeof node === "object"
        ? Object.fromEntries(Object.entries(node).reverse().map(([k, v]) => [k, reorder(v)]))
        : node;
  const shippedReordered = JSON.stringify(reorder(JSON.parse(COSMETIC_OURS)));
  if (shippedReordered === COSMETIC_OURS) throw new Error("fixture must differ in bytes");
  const { env, sqlite } = freshEnv();
  const boundary = seedCosmeticVerse(sqlite);
  seedEditAfterConfirmedBoundary(sqlite, 12, 3);
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION,
    [{ chapter: 12, verse: 3, verseEnd: null, contentJson: COSMETIC_MASTER, plainText: "—\n" }],
    null,
    {
      confirmedAt: 200,
      editId: boundary,
      lineage: lineageWithOurPublish(["12:3"]),
      unconfirmedPublish: unconfirmedPublishOf(boundary, { "12:3": shippedReordered }),
    },
    false,
  );
  const row = sqlite.prepare(`SELECT content_json, version FROM verses WHERE book = ? AND chapter = 12 AND verse = 3`).get(BOOK);
  eq([row.content_json, row.version], [COSMETIC_MASTER, 5], "render-equal to the pushed render is enough to adopt the human's master bytes");
  eq([counts.merge_cosmetic_adopted, counts.merge_cosmetic_ignored], [1, 0], "counted as a cosmetic adoption through the render comparison");
}

console.log("\n[#1005: a genuinely unpublished app edit (or unproven publish) still blocks cosmetic_human]");
for (const [label, lineage, unconfirmedPublish] of [
  // D1 moved past what we last pushed: the edit never reached master.
  ["D1 differs from the last pushed render", lineageWithOurPublish(["12:3"]), (b) => unconfirmedPublishOf(b, { "12:3": contentJson("older published text") })],
  ["last pushed render lacks the verse", lineageWithOurPublish(["12:3"]), (b) => unconfirmedPublishOf(b, { "12:4": COSMETIC_OURS })],
  // The render matches, but nothing shows it landed on master.
  ["publish's PR not among lineage ours", lineageWithOurPublish(["12:3"], [999]), (b) => unconfirmedPublishOf(b, { "12:3": COSMETIC_OURS })],
  ["pre-#1005 lineage without oursPrNumbers", cosmeticHumanLineage(["12:3"]), (b) => unconfirmedPublishOf(b, { "12:3": COSMETIC_OURS })],
  // Measured against a different confirmed boundary than this cutoff's.
  ["publish staged for another boundary", lineageWithOurPublish(["12:3"]), (b) => ({ ...unconfirmedPublishOf(b, { "12:3": COSMETIC_OURS }), editId: b + 1000 })],
  ["no unconfirmed publish", lineageWithOurPublish(["12:3"]), () => null],
]) {
  const { env, sqlite } = freshEnv();
  const boundary = seedCosmeticVerse(sqlite);
  seedEditAfterConfirmedBoundary(sqlite, 12, 3);
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION,
    [{ chapter: 12, verse: 3, verseEnd: null, contentJson: COSMETIC_MASTER, plainText: "—\n" }],
    null,
    { confirmedAt: 200, editId: boundary, lineage, unconfirmedPublish: unconfirmedPublish(boundary) },
    false,
  );
  const row = sqlite.prepare(`SELECT content_json, version FROM verses WHERE book = ? AND chapter = 12 AND verse = 3`).get(BOOK);
  eq([row.content_json, row.version], [COSMETIC_OURS, 4], `${label}: D1 is retained`);
  eq([counts.merge_cosmetic_adopted, counts.merge_cosmetic_ignored], [0, 1], `${label}: unchanged merge_cosmetic_ignored behavior`);
}

// ── Issue #609: the PRISTINE / AI-only writers get the same lens ────────────
//
// The characterization test directly above pins the EDITED path: stableKey holds
// the round-trip gap there, so nothing reaches the write. A pristine verse
// (updated_by IS NULL — the large majority of the corpus) never reaches
// computeVerseMerge at all; its write decision was a raw string comparison, so a
// verse whose render→reparse does not settle (16-19% of the corpus per STATE.md)
// was rewritten and version-bumped for a change nobody could see. Not "every
// verse every night": STATE.md measures round trips as convergent, and #609's own
// query puts the observed repeat rate at 1.34 writes per touched verse over ~36
// days — see verseMerge.ts's verseContentConverged for the measured numbers.
//
// The fixture is the SAME documented artifact pair the edited-path test uses —
// a marker's `nextChar` flipping "\n" -> " ", and buildUsfm's blank-line reflow
// absorbed into the following text node — so the two paths are provably held to
// one lens, not two that can drift.
const ROUNDTRIP_OURS = JSON.stringify({
  verseObjects: [
    { tag: "q1", type: "quote", nextChar: "\n" },
    { type: "text", text: "In the beginning\n" },
  ],
});
const ROUNDTRIP_THEIRS = JSON.stringify({
  verseObjects: [
    { tag: "q1", type: "quote", nextChar: " " },
    { type: "text", text: "In the beginning\n\n" },
  ],
});

console.log("\n[#609: render round-trip churn on a PRISTINE verse writes nothing and does not bump]");
{
  const { env, sqlite } = freshEnv();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 11, 1, NULL, ?, ?, 'In the beginning', 3, NULL)`,
    )
    .run(BOOK, VERSION, ROUNDTRIP_OURS);

  const counts = await applyVerseRowsForTest(
    env,
    BOOK,
    VERSION,
    [{ chapter: 11, verse: 1, verseEnd: null, contentJson: ROUNDTRIP_THEIRS, plainText: "In the beginning" }],
    null,
    null,
    false,
  );

  eq(counts.skipped_normalized, 1, "the suppressed write is COUNTED — the class must never be invisible");
  eq(counts.updated, 0, "…and no update landed");
  eq(counts.skipped_noop, 0, "…and it is not laundered into the byte-equal no-op counter");

  const row = sqlite
    .prepare("SELECT content_json, version FROM verses WHERE book = ? AND chapter = 11 AND verse = 1 AND bible_version = ?")
    .all(BOOK, VERSION)[0];
  eq(row.version, 3, "the version does not move — THE assertion this fix exists for");
  eq(row.content_json, ROUNDTRIP_OURS, "…and the stored bytes are untouched");
  eq(
    sqlite.prepare("SELECT COUNT(*) AS n FROM edit_log WHERE row_key = ?").all(`${BOOK}/11/1/${VERSION}`)[0].n,
    0,
    "…and no edit_log row was written for a write that never happened",
  );
}

// The other half of the guard: without this, "stop writing" could be satisfied
// by never writing at all, and master's real corrections would stop reaching D1.
console.log("\n[#609: a REAL master change on a pristine verse still writes and still bumps]");
{
  const { env, sqlite } = freshEnv();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 11, 2, NULL, ?, ?, 'In the beginning', 3, NULL)`,
    )
    .run(BOOK, VERSION, ROUNDTRIP_OURS);

  // Same round-trip noise AS WELL AS a real word change, so this proves the lens
  // does not swallow a genuine edit that arrives wearing the artifact.
  const realChange = JSON.stringify({
    verseObjects: [
      { tag: "q1", type: "quote", nextChar: " " },
      { type: "text", text: "In the very beginning\n\n" },
    ],
  });

  const counts = await applyVerseRowsForTest(
    env,
    BOOK,
    VERSION,
    [{ chapter: 11, verse: 2, verseEnd: null, contentJson: realChange, plainText: "In the very beginning" }],
    null,
    null,
    false,
  );

  eq(counts.updated, 1, "master's real edit is written");
  eq(counts.skipped_normalized, 0, "…and is NOT suppressed by the lens");
  const row = sqlite
    .prepare("SELECT content_json, version FROM verses WHERE book = ? AND chapter = 11 AND verse = 2 AND bible_version = ?")
    .all(BOOK, VERSION)[0];
  eq(row.version, 4, "the version DOES move for a real content change");
  eq(row.content_json, realChange, "…and master's bytes landed");
}

// A verse_end (bridge boundary) change is compared EXACTLY, never through the
// lens — `\v 14` becoming `\v 14-15` is always a real change, and a content tree
// that is otherwise lens-identical must not hide it.
console.log("\n[#609: a verse_end change on a lens-identical tree still writes]");
{
  const { env, sqlite } = freshEnv();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 11, 3, NULL, ?, ?, 'In the beginning', 3, NULL)`,
    )
    .run(BOOK, VERSION, ROUNDTRIP_OURS);

  const counts = await applyVerseRowsForTest(
    env,
    BOOK,
    VERSION,
    [{ chapter: 11, verse: 3, verseEnd: 4, contentJson: ROUNDTRIP_THEIRS, plainText: "In the beginning" }],
    null,
    null,
    false,
  );

  eq(counts.updated, 1, "the bridge boundary change is written");
  eq(counts.skipped_normalized, 0, "…and never suppressed");
  const row = sqlite
    .prepare("SELECT verse_end, version FROM verses WHERE book = ? AND chapter = 11 AND verse = 3 AND bible_version = ?")
    .all(BOOK, VERSION)[0];
  eq(row.verse_end, 4, "master's bridge boundary landed");
  eq(row.version, 4, "…and the version moved");
}

// The class `plain_text` CANNOT guard: a real change that is invisible in the
// verse's readable text, so the whole discrimination rests on stableKey. Source
// attrs on a `\zaln` milestone are compared exactly (they are not `text` /
// `nextChar`), which is what makes a curated original-language fix — the NUM
// 20-22 combining-mark class — still reach D1 on a pristine verse.
console.log("\n[#609: a source-attr-only master fix (invisible in plain_text) still writes]");
{
  const { env, sqlite } = freshEnv();
  const tree = (lemma) =>
    JSON.stringify({
      verseObjects: [
        {
          tag: "zaln",
          type: "milestone",
          strong: "H1254",
          lemma,
          content: "בָּרָ֣א",
          children: [{ tag: "w", type: "word", text: "created" }],
        },
      ],
    });
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 11, 4, NULL, ?, ?, 'created', 3, NULL)`,
    )
    .run(BOOK, VERSION, tree("בּרא"));

  const counts = await applyVerseRowsForTest(
    env,
    BOOK,
    VERSION,
    [{ chapter: 11, verse: 4, verseEnd: null, contentJson: tree("בָּרָא"), plainText: "created" }],
    null,
    null,
    false,
  );

  eq(counts.updated, 1, "the source-owned fix is written even though plain_text is identical");
  eq(counts.skipped_normalized, 0, "…and never suppressed");
  const row = sqlite
    .prepare("SELECT content_json, version FROM verses WHERE book = ? AND chapter = 11 AND verse = 4 AND bible_version = ?")
    .all(BOOK, VERSION)[0];
  eq(JSON.parse(row.content_json).verseObjects[0].lemma, "בָּרָא", "master's corrected lemma landed");
  eq(row.version, 4, "…and the version moved");
}

// #609 names this case explicitly and warns against suppressing it: the worst
// repeat-writers in prod are chapter-front `\p` PILEUP, a genuinely GROWING
// content difference (EZK/2/0/UST went 24 -> 25 -> 26 markers on consecutive
// nights). A lens must never hide that — the fix for it is the collapse pass, not
// a comparison that stops noticing. An added node changes the node array, which
// stableKey cannot normalize away; this pins that.
console.log("\n[#609: marker pileup is a REAL growing difference and still writes]");
{
  const { env, sqlite } = freshEnv();
  const ours = JSON.stringify({
    verseObjects: [
      { tag: "p", type: "paragraph", nextChar: "\n" },
      { type: "text", text: "In the beginning" },
    ],
  });
  const pileup = JSON.stringify({
    verseObjects: [
      { tag: "p", type: "paragraph", nextChar: "\n" },
      { tag: "p", type: "paragraph", nextChar: "\n" },
      { type: "text", text: "In the beginning" },
    ],
  });
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 11, 5, NULL, ?, ?, 'In the beginning', 3, NULL)`,
    )
    .run(BOOK, VERSION, ours);

  const counts = await applyVerseRowsForTest(
    env,
    BOOK,
    VERSION,
    [{ chapter: 11, verse: 5, verseEnd: null, contentJson: pileup, plainText: "In the beginning" }],
    null,
    null,
    false,
  );

  eq(counts.updated, 1, "the extra marker node is written — pileup is content, not noise");
  eq(counts.skipped_normalized, 0, "…and the lens does not hide it");
  eq(
    JSON.parse(
      sqlite
        .prepare("SELECT content_json FROM verses WHERE book = ? AND chapter = 11 AND verse = 5 AND bible_version = ?")
        .all(BOOK, VERSION)[0].content_json,
    ).verseObjects.length,
    3,
    "…master's node count landed",
  );
}

// ── Review F1: the two shapes the stableKey lens gets WRONG ─────────────────
//
// These are why isNormalizedNoopVerseWrite does not stop at the lens. Both are
// pure whitespace to `stableKey` — and both change the rendered USFM, fusing a
// word onto its marker (`and\w God\w*`, `\w*\w`), which is the PR #417 /
// stripMarkerTokens corruption class. usfmFormat.ts's insertSpaceAfterGluedMarker
// does not repair either: its regex is anchored to a leading poetry marker.
//
// If either of these ever starts skipping, D1 has kept a fused-token tree that the
// next nightly export publishes to Door43 as corrupt USFM.
console.log("\n[#609 F1: a text node losing its trailing space before a \\w still writes (fused word token)]");
{
  const { env, sqlite } = freshEnv();
  const spaced = JSON.stringify({
    verseObjects: [{ type: "text", text: "and " }, { tag: "w", type: "word", text: "God" }],
  });
  const fused = JSON.stringify({
    verseObjects: [{ type: "text", text: "and" }, { tag: "w", type: "word", text: "God" }],
  });
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 13, 1, NULL, ?, ?, 'and God', 3, NULL)`,
    )
    .run(BOOK, VERSION, spaced);

  const counts = await applyVerseRowsForTest(
    env,
    BOOK,
    VERSION,
    [{ chapter: 13, verse: 1, verseEnd: null, contentJson: fused, plainText: "and God" }],
    null,
    null,
    false,
  );

  eq(counts.skipped_normalized, 0, "the lens calls this converged — the export-render check must still force the write");
  eq(counts.updated, 1, "…so the write lands");
  const row = sqlite
    .prepare("SELECT content_json, version FROM verses WHERE book = ? AND chapter = 13 AND verse = 1 AND bible_version = ?")
    .all(BOOK, VERSION)[0];
  eq(row.version, 4, "…and the version moves");
  eq(row.content_json, fused, "…and master's bytes landed, not D1's");
}

console.log("\n[#609 F1: a whitespace-only separator node between two \\w still writes (fused word token)]");
{
  const { env, sqlite } = freshEnv();
  const separated = JSON.stringify({
    verseObjects: [
      { tag: "w", type: "word", text: "the" },
      { type: "text", text: " " },
      { tag: "w", type: "word", text: "LORD" },
    ],
  });
  const fused = JSON.stringify({
    verseObjects: [
      { tag: "w", type: "word", text: "the" },
      { tag: "w", type: "word", text: "LORD" },
    ],
  });
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 13, 2, NULL, ?, ?, 'the LORD', 3, NULL)`,
    )
    .run(BOOK, VERSION, separated);

  const counts = await applyVerseRowsForTest(
    env,
    BOOK,
    VERSION,
    [{ chapter: 13, verse: 2, verseEnd: null, contentJson: fused, plainText: "the LORD" }],
    null,
    null,
    false,
  );

  eq(counts.skipped_normalized, 0, "dropping the separator is not cosmetic — it fuses \\w* onto \\w");
  eq(counts.updated, 1, "…so the write lands");
  eq(
    sqlite
      .prepare("SELECT version FROM verses WHERE book = ? AND chapter = 13 AND verse = 2 AND bible_version = ?")
      .all(BOOK, VERSION)[0].version,
    4,
    "…and the version moves",
  );
}

// Review F2: the plain_text leg of the guard, which nothing else exercises. The
// trees are lens-equal AND render-equal; only the stored plain_text disagrees, on
// a real word. That must still write — plain_text is what search and the
// translator's own reading view show.
console.log("\n[#609 F2: lens-equal trees whose plain_text differs by a real word still write]");
{
  const { env, sqlite } = freshEnv();
  const tree = JSON.stringify({ verseObjects: [{ type: "text", text: "In the beginning" }] });
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 13, 3, NULL, ?, ?, 'In the beginning', 3, NULL)`,
    )
    .run(BOOK, VERSION, tree);

  const counts = await applyVerseRowsForTest(
    env,
    BOOK,
    VERSION,
    // Same tree bytes are impossible here (the raw fast path would catch them), so
    // carry the documented nextChar artifact in the tree while plain_text moves.
    [
      {
        chapter: 13,
        verse: 3,
        verseEnd: null,
        contentJson: JSON.stringify({ verseObjects: [{ type: "text", text: "In the beginning\n" }] }),
        plainText: "In the very beginning",
      },
    ],
    null,
    null,
    false,
  );

  eq(counts.skipped_normalized, 0, "a real plain_text difference is never a normalized no-op");
  eq(counts.updated, 1, "…the write lands");
  eq(
    sqlite
      .prepare("SELECT plain_text FROM verses WHERE book = ? AND chapter = 13 AND verse = 3 AND bible_version = ?")
      .all(BOOK, VERSION)[0].plain_text,
    "In the very beginning",
    "…and master's plain text landed",
  );
}

// The AI-only branch carried the identical raw comparison a few lines above the
// pristine one, so it churned the same way — on verses the AI pipeline wrote and
// no human has ever touched.
console.log("\n[#609: render round-trip churn on an AI-ONLY verse writes nothing and does not bump]");
{
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 707, 'ai-writer')`).run();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 12, 1, NULL, ?, ?, 'In the beginning', 3, 7)`,
    )
    .run(BOOK, VERSION, ROUNDTRIP_OURS);
  // What makes it AI-only rather than human-edited: the latest content edit_log
  // row for this verse carries source 'ai_pipeline' (reimportClassify.ts's
  // isReimportableRow).
  sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, source, created_at)
       VALUES ('verse', ?, ?, 7, 2, 3, 'update', ?, 'ai_pipeline', 100)`,
    )
    .run(`${BOOK}/12/1/${VERSION}`, BOOK, JSON.stringify({ plain_text: "In the beginning", content: ROUNDTRIP_OURS }));

  const counts = await applyVerseRowsForTest(
    env,
    BOOK,
    VERSION,
    [{ chapter: 12, verse: 1, verseEnd: null, contentJson: ROUNDTRIP_THEIRS, plainText: "In the beginning" }],
    null,
    null,
    false,
  );

  eq(counts.skipped_normalized, 1, "the suppressed AI-only re-seed is counted");
  eq(counts.reimported_ai, 0, "…and no re-seed landed");
  const row = sqlite
    .prepare("SELECT content_json, version FROM verses WHERE book = ? AND chapter = 12 AND verse = 1 AND bible_version = ?")
    .all(BOOK, VERSION)[0];
  eq(row.version, 3, "the version does not move");
  eq(row.content_json, ROUNDTRIP_OURS, "…and the stored bytes are untouched");
  eq(
    sqlite.prepare("SELECT COUNT(*) AS n FROM edit_log WHERE row_key = ?").all(`${BOOK}/12/1/${VERSION}`)[0].n,
    1,
    "…and no new edit_log row (only the seeded ai_pipeline one remains)",
  );
}

console.log("\n[#609: a REAL master change on an AI-only verse still re-seeds and still bumps]");
{
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 707, 'ai-writer')`).run();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 12, 2, NULL, ?, ?, 'In the beginning', 3, 7)`,
    )
    .run(BOOK, VERSION, ROUNDTRIP_OURS);
  sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, source, created_at)
       VALUES ('verse', ?, ?, 7, 2, 3, 'update', ?, 'ai_pipeline', 100)`,
    )
    .run(`${BOOK}/12/2/${VERSION}`, BOOK, JSON.stringify({ plain_text: "In the beginning", content: ROUNDTRIP_OURS }));

  const realChange = JSON.stringify({
    verseObjects: [
      { tag: "q1", type: "quote", nextChar: " " },
      { type: "text", text: "In the very beginning\n\n" },
    ],
  });

  const counts = await applyVerseRowsForTest(
    env,
    BOOK,
    VERSION,
    [{ chapter: 12, verse: 2, verseEnd: null, contentJson: realChange, plainText: "In the very beginning" }],
    null,
    null,
    false,
  );

  eq(counts.reimported_ai, 1, "master's real edit re-seeds the AI-only verse");
  eq(counts.skipped_normalized, 0, "…and is NOT suppressed by the lens");
  const row = sqlite
    .prepare("SELECT content_json, version, updated_by FROM verses WHERE book = ? AND chapter = 12 AND verse = 2 AND bible_version = ?")
    .all(BOOK, VERSION)[0];
  eq(row.version, 4, "the version DOES move");
  eq(row.content_json, realChange, "…master's bytes landed");
  eq(row.updated_by, null, "…and the verse is reclaimed to master-owned, exactly as before this guard");
}

// ── Issue #727: bridge-aware reimport guards ─────────────────────────────────

console.log("\n[#727: a chapter left with overlapping verse ranges trips structure_overlap and the watermark gate refuses]");
{
  // Seed the corrupt shape directly: a pristine `1-2` bridge beside a pristine
  // standalone verse 2 in the same chapter. Nothing in the reimport's own diff
  // fixes this (master's verse 2 is bridge-covered and skipped), so the ONLY
  // thing standing between it and `\v 1-2` + `\v 2` on Door43 is the post-apply
  // structural check.
  const { env, sqlite } = freshEnv();
  const ins = sqlite.prepare(
    `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
     VALUES (?, 30, ?, ?, ?, ?, ?, 1, NULL)`,
  );
  ins.run(BOOK, 1, 2, VERSION, contentJson("bridged one two"), "bridged one two");
  ins.run(BOOK, 2, null, VERSION, contentJson("stray two"), "stray two");

  const counts = await applyVerseRowsForTest(env, BOOK, VERSION, [verse(30, 3, "verse three")], null, null, false);
  eq(counts.inserted, 1, "the unrelated verse 3 still lands — the check is a post-apply audit, not a write refusal");
  eq(counts.structure_overlap, 1, "the overlapping pair (1-2 ∩ 2) is counted once");
  eq(shouldRecordResourceSync(counts), false, "…and the watermark gate refuses to stamp this run's counts");

  // Control: the same chapter with a bridge and a non-overlapping neighbour.
  const clean = freshEnv();
  const ins2 = clean.sqlite.prepare(
    `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
     VALUES (?, 30, ?, ?, ?, ?, ?, 1, NULL)`,
  );
  ins2.run(BOOK, 1, 2, VERSION, contentJson("bridged one two"), "bridged one two");
  ins2.run(BOOK, 3, null, VERSION, contentJson("three"), "three");
  const cleanCounts = await applyVerseRowsForTest(clean.env, BOOK, VERSION, [verse(30, 4, "verse four")], null, null, false);
  eq(cleanCounts.structure_overlap, 0, "adjacent, non-intersecting ranges (1-2, 3, 4) are not an overlap");
  eq(shouldRecordResourceSync(cleanCounts), true, "…and the gate stamps a structurally clean run");
}

console.log("\n[#727: a verse whose newest edit_log row is a 'bridge' (source NULL) is human-owned, not AI-only]");
{
  // History: the AI pipeline wrote v2 ('update', source ai_pipeline), then a
  // human bridged it with verse 2 ('bridge', source NULL, v3), and the bridge
  // has since been exported, so master carries `1-2` too. Tonight a maintainer
  // corrected the bridged text on Door43. The ownership sub-select used to see
  // only create/update, so the bridge row was invisible: the newest visible row
  // was the AI 'update', the verse classified AI-only and took the wholesale
  // re-seed path (master's bytes in, updated_by → NULL) instead of the
  // human-owned merge/skip path. (Master carrying a PLAIN verse 1 here would
  // never reach this classification — the bridgeCover skip from PR #721 drops
  // it first — so the master row must itself be the bridge to test ownership.)
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 707, 'ai-writer')`).run();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 1, 'translator')`).run();
  const bridged = contentJson("bridged one and two");
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 12, 1, 2, ?, ?, 'bridged one and two', 3, 1)`,
    )
    .run(BOOK, VERSION, bridged);
  const key = `${BOOK}/12/1/${VERSION}`;
  sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, source, created_at)
       VALUES ('verse', ?, ?, 7, 1, 2, 'update', ?, 'ai_pipeline', 100)`,
    )
    .run(key, BOOK, JSON.stringify({ plain_text: "ai one", content: contentJson("ai one") }));
  sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, source, created_at)
       VALUES ('verse', ?, ?, 1, 2, 3, 'bridge', ?, NULL, 200)`,
    )
    .run(key, BOOK, JSON.stringify({ content: JSON.parse(bridged), verse_end: 2 }));

  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION,
    [{ chapter: 12, verse: 1, verseEnd: 2, contentJson: contentJson("master's corrected one and two"), plainText: "master's corrected one and two" }],
    null, null, false,
  );

  eq(counts.reimported_ai, 0, "NOT re-seeded as AI-only");
  eq(counts.skipped_edited, 1, "classified human-owned and left alone (no watermark → no merge attempt)");
  eq(counts.inserted, 0, "nothing inserted");
  const row = sqlite
    .prepare("SELECT content_json, verse_end, version, updated_by FROM verses WHERE book = ? AND chapter = 12 AND verse = 1 AND bible_version = ?")
    .all(BOOK, VERSION)[0];
  eq(row.verse_end, 2, "the bridge survives");
  eq(row.version, 3, "…unbumped");
  eq(row.content_json, bridged, "…with its bridged content intact");
  eq(row.updated_by, 1, "…still owned by the translator");
}

console.log("\n[#727: a 'bridge' edit_log payload at/below the boundary is recoverable as the merge ancestor]");
{
  // Same shape as the #537 baseline case, but the ONLY pre-watermark
  // content-bearing history for this verse is the 'bridge' row a human wrote
  // (payload carries the full bridged content at that version). Pre-#727 the
  // base_payload sub-select filtered to create/update, so this verse was
  // permanently keep_no_base even though a perfectly good ancestor existed.
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 1, 'translator')`).run();
  const bridged = contentJson("bridged five and six");
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 7, 5, 6, ?, ?, 'bridged five and six', 4, 1)`,
    )
    .run(BOOK, VERSION, bridged);
  sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
       VALUES ('verse', ?, ?, 1, 3, 4, 'bridge', ?, 500)`,
    )
    .run(`${BOOK}/7/5/${VERSION}`, BOOK, JSON.stringify({ content: JSON.parse(bridged), verse_end: 6 }));

  // Master already carries the exported bridge (5-6) and a maintainer corrected
  // its text out-of-band on Door43.
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION,
    [{ chapter: 7, verse: 5, verseEnd: 6, contentJson: contentJson("master's corrected five and six"), plainText: "master's corrected five and six" }],
    null,
    { confirmedAt: 1000, editId: null },
    false,
  );

  eq(counts.merge_no_base, 0, "NOT keep_no_base — the bridge row is a real ancestor");
  eq(counts.merge_adopted, 1, "master's out-of-band correction is adopted");
  const row = sqlite
    .prepare("SELECT content_json, verse_end, version FROM verses WHERE book = ? AND chapter = 7 AND verse = 5 AND bible_version = ?")
    .all(BOOK, VERSION)[0];
  eq(JSON.parse(row.content_json).verseObjects[0].text, "master's corrected five and six", "…and landed");
  eq(row.verse_end, 6, "the bridge grouping is preserved through the adoption");
  eq(row.version, 5, "the adoption wrote a new version");
}

console.log("\n[#727: a verse absent from D1 is recreated ABOVE its edit_log high-water, never at version 1]");
{
  // A verse that once existed (and reached version 7 through edits, a bridge
  // and a split) is gone from D1 — the bridge→split lifecycle deletes and
  // re-mints rows — and tonight master still carries it. The reimport INSERT
  // used to take the column default (1) and log new_version = 1, so a stale
  // `If-Match: 1` in a tab's outbox would pass CAS against the recreated row.
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 1, 'translator')`).run();
  const key = `${BOOK}/40/1/${VERSION}`;
  const log = sqlite.prepare(
    `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
     VALUES ('verse', ?, ?, 1, ?, ?, ?, '{}', ?)`,
  );
  log.run(key, BOOK, null, 1, "create", 100);
  log.run(key, BOOK, 1, 2, "update", 110);
  log.run(key, BOOK, 2, 3, "update", 120);
  log.run(key, BOOK, 3, 4, "update", 130);
  log.run(key, BOOK, 4, 5, "update", 140);
  log.run(key, BOOK, 5, 6, "bridge", 150);
  log.run(key, BOOK, 6, 7, "split", 160);
  const before = sqlite.prepare("SELECT COUNT(*) AS n FROM edit_log WHERE row_key = ?").all(key)[0].n;

  const counts = await applyVerseRowsForTest(env, BOOK, VERSION, [verse(40, 1, "recreated text")], null, null, false);

  eq(counts.inserted, 1, "the absent verse is inserted");
  const row = sqlite
    .prepare("SELECT version, content_json FROM verses WHERE book = ? AND chapter = 40 AND verse = 1 AND bible_version = ?")
    .all(BOOK, VERSION)[0];
  eq(row.version, 8, "version starts strictly above the edit_log high-water (7), not at the column default");
  const audit = sqlite
    .prepare("SELECT action, prev_version, new_version FROM edit_log WHERE row_key = ? ORDER BY id DESC LIMIT 1")
    .all(key)[0];
  eq(audit.action, "create", "the audit row is a 'create'");
  eq(audit.new_version, 8, "…whose new_version matches the row's actual version");
  eq(audit.prev_version, null, "…with no predecessor version");
  eq(
    sqlite.prepare("SELECT COUNT(*) AS n FROM edit_log WHERE row_key = ?").all(key)[0].n,
    before + 1,
    "exactly one audit row added",
  );

  // Control: a verse with NO history still starts at 1.
  const fresh = await applyVerseRowsForTest(env, BOOK, VERSION, [verse(40, 2, "brand new")], null, null, false);
  eq(fresh.inserted, 1, "a never-seen verse inserts");
  const row2 = sqlite
    .prepare("SELECT version FROM verses WHERE book = ? AND chapter = 40 AND verse = 2 AND bible_version = ?")
    .all(BOOK, VERSION)[0];
  eq(row2.version, 1, "…at version 1 when edit_log holds nothing for it");
  const audit2 = sqlite
    .prepare("SELECT new_version FROM edit_log WHERE row_key = ? ORDER BY id DESC LIMIT 1")
    .all(`${BOOK}/40/2/${VERSION}`)[0];
  eq(audit2.new_version, 1, "…and its audit row says 1 too");
}

// ── Issue #728: verse-bridge STRUCTURE reconciled as its own dimension ────────
//
// Shared fixtures for the T1–T6 cases from the issue. `cutoff.editId` is the
// edit_log id boundary master is confirmed to hold (book_resource_syncs.
// master_confirmed_edit_id); every case seeds its edit_log rows and captures
// that boundary explicitly so "above" / "below" is exact, not timing-based.
const HUMAN_LINEAGE_728 = {
  mayHoldHumanEdit: true, hasHumanCommit: true, incomplete: false, incompleteReason: "",
  counts: { ours: 1, ai: 0, human: 1 }, humanShas: ["abc123"],
};
const AI_ONLY_LINEAGE_728 = {
  mayHoldHumanEdit: false, hasHumanCommit: false, incomplete: false, incompleteReason: "",
  counts: { ours: 1, ai: 2, human: 0 }, humanShas: [],
};
const CH = 21;
const key728 = (v) => `${BOOK}/${CH}/${v}/${VERSION}`;
const bridgedVerse = (chapter, start, end, text) => ({
  chapter, verse: start, verseEnd: end, contentJson: contentJson(text), plainText: text,
});
const insertVerse728 = (sqlite, { verse, verseEnd = null, text, version = 1, updatedBy = null }) =>
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(BOOK, CH, verse, verseEnd, VERSION, contentJson(text), text, version, updatedBy);
const insertLog728 = (sqlite, { verse, action, prev, next, payload, source = null, userId = 7, createdAt = 100 }) =>
  Number(
    sqlite
      .prepare(
        `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, source, created_at)
         VALUES ('verse', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(key728(verse), BOOK, userId, prev, next, action, JSON.stringify(payload), source, createdAt).lastInsertRowid,
  );
const rows728 = (sqlite) =>
  sqlite
    .prepare(
      `SELECT verse, verse_end, content_json, plain_text, version, updated_by, last_change_action
         FROM verses WHERE book = ? AND bible_version = ? AND chapter = ? ORDER BY verse`,
    )
    .all(BOOK, VERSION, CH)
    .map((r) => ({ ...r, text: JSON.parse(r.content_json).verseObjects[0].text }));
const conflicts728 = (sqlite) =>
  sqlite
    .prepare(
      `SELECT verse, action, reason, overwritten_version FROM verse_merge_conflicts
        WHERE book = ? AND resource = ? AND chapter = ? ORDER BY verse`,
    )
    .all(BOOK, VERSION.toLowerCase(), CH);
const logs728 = (sqlite, verse) =>
  sqlite
    .prepare(`SELECT action, prev_version, new_version, payload_json, source FROM edit_log WHERE row_key = ? ORDER BY id`)
    .all(key728(verse));
// Every #728 case must leave the chapter structurally clean: the guards PR's
// post-apply check must never fire on a run this planner shaped.
const assertClean728 = (counts, label) => {
  eq(counts.structure_overlap, 0, `${label}: structure_overlap never fires`);
  eq(counts.errors, [], `${label}: no batch errors`);
};

// A verse-bridge exported and confirmed on master: the 'bridge' row on the
// start key and the 'delete' row on the absorbed key both sit AT/BELOW the
// boundary. Returns the boundary id.
function seedExportedBridge(sqlite, { startText = "combined one two", startVersion = 3 } = {}) {
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7, 'translator')`).run();
  insertVerse728(sqlite, { verse: 1, verseEnd: 2, text: startText, version: startVersion, updatedBy: 7 });
  insertLog728(sqlite, { verse: 1, action: "create", prev: null, next: 1, payload: { content: JSON.parse(contentJson("verse one")) }, source: "dcs_reimport", userId: null, createdAt: 10 });
  insertLog728(sqlite, { verse: 2, action: "create", prev: null, next: 1, payload: { content: JSON.parse(contentJson("verse two")) }, source: "dcs_reimport", userId: null, createdAt: 10 });
  insertLog728(sqlite, { verse: 1, action: "update", prev: 1, next: 2, payload: { content: JSON.parse(contentJson("verse one edited")) }, createdAt: 20 });
  insertLog728(sqlite, { verse: 2, action: "update", prev: 1, next: 2, payload: { content: JSON.parse(contentJson("verse two edited")) }, createdAt: 20 });
  insertLog728(sqlite, { verse: 1, action: "bridge", prev: 2, next: 3, payload: { content: JSON.parse(contentJson(startText)), verse_end: 2 }, createdAt: 30 });
  const boundary = insertLog728(sqlite, { verse: 2, action: "delete", prev: 2, next: null, payload: { content: JSON.parse(contentJson("verse two edited")), absorbed_into: 1 }, createdAt: 30 });
  return boundary;
}

console.log("\n[#728 T1: a LOCAL bridge (structural rows above the boundary) is kept; master's plain rows are skipped and a moved absorbed text is flagged]");
{
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7, 'translator')`).run();
  insertVerse728(sqlite, { verse: 1, verseEnd: 2, text: "combined one two", version: 3, updatedBy: 7 });
  // Ancestors master is confirmed to hold: verse 1 "verse one", verse 2 "verse two".
  insertLog728(sqlite, { verse: 1, action: "create", prev: null, next: 1, payload: { content: JSON.parse(contentJson("verse one")) }, source: "dcs_reimport", userId: null, createdAt: 10 });
  const boundary = insertLog728(sqlite, { verse: 2, action: "create", prev: null, next: 1, payload: { content: JSON.parse(contentJson("verse two")) }, source: "dcs_reimport", userId: null, createdAt: 10 });
  // The bridge happened AFTER the confirmed render: structural rows above the boundary.
  insertLog728(sqlite, { verse: 1, action: "bridge", prev: 2, next: 3, payload: { content: JSON.parse(contentJson("combined one two")), verse_end: 2 }, createdAt: 300 });
  insertLog728(sqlite, { verse: 2, action: "delete", prev: 1, next: null, payload: { content: JSON.parse(contentJson("verse two")), absorbed_into: 1 }, createdAt: 300 });

  const master = [
    verse(CH, 1, "verse one"),                 // unchanged on master → hidden by the bridge, no flag
    verse(CH, 2, "master changed verse two"),  // MOVED on master under our unexported bridge → flag
    verse(CH, 3, "verse three"),               // uncovered → inserts normally
  ];
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, master, null, { confirmedAt: 200, editId: boundary, lineage: HUMAN_LINEAGE_728 }, false,
  );
  const rows = rows728(sqlite);
  eq(rows.map((r) => [r.verse, r.verse_end, r.text, r.version]), [[1, 2, "combined one two", 3], [3, null, "verse three", 1]],
    "the local bridge is kept intact and verse 2 is NOT reinserted; 3 still inserts");
  eq(counts.structure_kept_local, 1, "the component is counted structure_kept_local");
  eq(counts.structure_adopted, 0, "…not adopted");
  eq(counts.structure_refused, 0, "…not refused");
  eq(counts.structure_unclassified, 0, "…and not unclassified (a watermark exists)");
  eq(counts.inserted, 1, "only verse 3 inserted");
  eq(conflicts728(sqlite), [{ verse: 2, action: "keep_local_structure", reason: "master_moved_under_local_bridge", overwritten_version: null }],
    "master's moved verse-2 text (differs from the bridge's 'delete' payload) is flagged on verse 2 only");
  assertClean728(counts, "T1");
}

console.log("\n[#728 T2: an EXPORTED bridge that a human un-bridged on Door43 is split to match master]");
{
  const { env, sqlite } = freshEnv();
  const boundary = seedExportedBridge(sqlite);
  const master = [verse(CH, 1, "master verse one"), verse(CH, 2, "master verse two")];
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, master, null, { confirmedAt: 200, editId: boundary, lineage: HUMAN_LINEAGE_728 }, false,
  );
  const rows = rows728(sqlite);
  eq(rows.map((r) => [r.verse, r.verse_end, r.text]), [[1, null, "master verse one"], [2, null, "master verse two"]],
    "D1 now holds master's two plain verses");
  eq(rows[0].version, 4, "the start row's version bumped once");
  eq(rows[0].last_change_action, "sync_split", "…stamped as a Door43-driven split");
  eq((rows[1]?.version ?? 0) > 2, true, `verse 2 is recreated ABOVE its edit_log high-water (2), got ${rows[1]?.version}`);
  eq(rows[1]?.last_change_action, "sync_split", "…and carries the same structural provenance");
  const l1 = logs728(sqlite, 1).slice(-1)[0];
  eq([l1.action, l1.prev_version, l1.new_version], ["update", 3, 4], "start row audit: update 3 → 4");
  const l2 = logs728(sqlite, 2).slice(-1)[0];
  eq([l2?.action, l2?.prev_version, l2?.new_version], ["create", null, rows[1]?.version], "recreated row audit: create at its minted version");
  eq(counts.structure_adopted, 1, "the component is counted structure_adopted");
  eq(counts.merge_adopted, 1, "the start row went through the normal merge and adopted cleanly");
  eq(counts.structure_kept_local, 0, "not kept local");
  eq(counts.structure_refused, 0, "not refused");
  eq(conflicts728(sqlite).map((c) => [c.verse, c.action]), [[1, "adopt"]], "a clean adopt audit row on the start verse, nothing on 2");
  assertClean728(counts, "T2");
}

console.log("\n[#728 T2b: …but when the lineage PROVES no human moved master, the bridge is kept and flagged]");
{
  const { env, sqlite } = freshEnv();
  const boundary = seedExportedBridge(sqlite);
  const master = [verse(CH, 1, "bot verse one"), verse(CH, 2, "bot verse two")];
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, master, null, { confirmedAt: 200, editId: boundary, lineage: AI_ONLY_LINEAGE_728 }, false,
  );
  eq(rows728(sqlite).map((r) => [r.verse, r.verse_end, r.text, r.version]), [[1, 2, "combined one two", 3]], "the bridge is untouched");
  eq(counts.structure_refused, 1, "counted structure_refused");
  eq(counts.structure_adopted, 0, "…not adopted");
  eq(counts.merge_refused, 0, "…and NOT folded into merge_refused (that freezes the export at 5)");
  eq(conflicts728(sqlite), [{ verse: 1, action: "keep_local_structure", reason: "master_moved_non_human", overwritten_version: null }],
    "a keep_local_structure / master_moved_non_human flag on the start verse");
  assertClean728(counts, "T2b");
}

console.log("\n[#949 follow-up (2026-10-02 backlog review): on a LOCKED book, T2b's AI-only lineage no longer blocks the split]");
{
  // The shape the review flagged: a locked book never advances the lineage
  // walk, so a split anchor with an app edit since the export (the ordinary
  // state of a locked book) used to reach #787's keep_ai_master check in
  // computeVerseMerge before ever asking whether the book was locked — the
  // whole component then fell back to structure_refused /
  // anchor_keep_ai_master, silently keeping D1's bridge. Same fixture as T2b
  // (AI-only lineage) plus T3's app edit, but LOCKED: the split must land.
  const { env, sqlite } = freshEnv();
  const boundary = seedExportedBridge(sqlite);
  sqlite.prepare(`INSERT OR REPLACE INTO book_locks (book, locked, set_at, set_by) VALUES (?, 1, 100, 7)`).run(BOOK);
  insertLog728(sqlite, { verse: 1, action: "update", prev: 3, next: 4, payload: { content: JSON.parse(contentJson("combined one two, app-edited")) }, createdAt: 400 });
  sqlite.prepare(`UPDATE verses SET content_json = ?, plain_text = ?, version = 4 WHERE book = ? AND chapter = ? AND verse = 1 AND bible_version = ?`)
    .run(contentJson("combined one two, app-edited"), "combined one two, app-edited", BOOK, CH, VERSION);
  const master = [verse(CH, 1, "master verse one"), verse(CH, 2, "master verse two")];
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, master, null, { confirmedAt: 200, editId: boundary, lineage: AI_ONLY_LINEAGE_728 }, false,
  );
  const rows = rows728(sqlite);
  eq(rows.map((r) => [r.verse, r.verse_end, r.text]), [[1, null, "master verse one"], [2, null, "master verse two"]],
    "locked: master's split lands despite the AI-only lineage");
  eq(counts.structure_adopted, 1, "counted structure_adopted");
  eq(counts.structure_refused, 0, "NOT refused — this is the bug: it used to fall to anchor_keep_ai_master here");
  const c = conflicts728(sqlite);
  eq(c.map((x) => [x.verse, x.action, x.overwritten_version]), [[1, "adopt_conflict", 4]],
    "the anchor's own app edit still gets a recovery pointer, same as T3 — the lock skips the AI-lineage gate, not the review flag");
  eq(c[0].reason.startsWith("both_changed_wording"), true,
    `#1081: the split really changed the words, so the reason names wording (got ${c[0].reason})`);
  assertClean728(counts, "T2c");
}

// #1081: step 6a's visible-change refine compared D1's WHOLE bridged row with
// only master's anchor piece, so a split whose words were identical still read
// as "wording changed" and alerted the editor. These two cases share T2c's
// locked fixture; the D1 app edit already holds the words master splits.
async function runLockedSplit1081(masterVerseTwoText) {
  const { env, sqlite } = freshEnv();
  const boundary = seedExportedBridge(sqlite);
  sqlite.prepare(`INSERT OR REPLACE INTO book_locks (book, locked, set_at, set_by) VALUES (?, 1, 100, 7)`).run(BOOK);
  insertLog728(sqlite, { verse: 1, action: "update", prev: 3, next: 4, payload: { content: JSON.parse(contentJson("alpha beta")) }, createdAt: 400 });
  sqlite.prepare(`UPDATE verses SET content_json = ?, plain_text = ?, version = 4 WHERE book = ? AND chapter = ? AND verse = 1 AND bible_version = ?`)
    .run(contentJson("alpha beta"), "alpha beta", BOOK, CH, VERSION);
  // Master splits the bridge and adds only a paragraph marker.
  const verseTwo = {
    chapter: CH, verse: 2, verseEnd: null, plainText: masterVerseTwoText,
    contentJson: JSON.stringify({ verseObjects: [{ type: "text", text: masterVerseTwoText }, { type: "paragraph", tag: "p", nextChar: "\n" }] }),
  };
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, [verse(CH, 1, "alpha"), verseTwo], null,
    { confirmedAt: 200, editId: boundary, lineage: AI_ONLY_LINEAGE_728 }, false,
  );
  return { sqlite, counts };
}

console.log("\n[#1081 T2d: locked book, master splits an exported bridge with the SAME words (markers only): logged, not alerted]");
{
  const { sqlite, counts } = await runLockedSplit1081("beta");
  eq(rows728(sqlite).map((r) => [r.verse, r.verse_end]), [[1, null], [2, null]], "the split lands");
  eq(counts.structure_adopted, 1, "counted structure_adopted");
  eq(conflicts728(sqlite).map((x) => [x.verse, x.action, x.reason, x.overwritten_version]),
    [[1, "adopt_no_visible_change", "both_changed_no_visible", 4]],
    "the anchor's audit row says no visible change, and still points at the overwritten version");
  eq(sqlite.prepare(SELECT_ACTIVE_ALERTABLE_CONFLICTS_SQL).all(BOOK, "ult"), [], "no editor-facing alert");
  assertClean728(counts, "T2d");
}

console.log("\n[#1081 T2e: same locked split, but a later piece's wording differs: still alerts as wording-changed]");
{
  const { sqlite, counts } = await runLockedSplit1081("gamma");
  const c = conflicts728(sqlite);
  eq(c.map((x) => [x.verse, x.action]), [[1, "adopt_conflict"]], "the anchor stays adopt_conflict");
  eq(c[0].reason.startsWith("both_changed_wording"), true, `the reason names wording (got ${c[0].reason})`);
  eq(sqlite.prepare(SELECT_ACTIVE_ALERTABLE_CONFLICTS_SQL).all(BOOK, "ult").map((r) => [r.verse, r.action]), [[1, "adopt_conflict"]],
    "the editor is alerted");
  assertClean728(counts, "T2e");
}

console.log("\n[#728 T3: an exported bridge a human ALSO edited in the app since, un-bridged on Door43: structure adopted, content flagged adopt_conflict]");
{
  const { env, sqlite } = freshEnv();
  const boundary = seedExportedBridge(sqlite);
  // App edit above the boundary (source NULL = human).
  insertLog728(sqlite, { verse: 1, action: "update", prev: 3, next: 4, payload: { content: JSON.parse(contentJson("combined one two, app-edited")) }, createdAt: 400 });
  sqlite.prepare(`UPDATE verses SET content_json = ?, plain_text = ?, version = 4 WHERE book = ? AND chapter = ? AND verse = 1 AND bible_version = ?`)
    .run(contentJson("combined one two, app-edited"), "combined one two, app-edited", BOOK, CH, VERSION);
  const master = [verse(CH, 1, "master verse one"), verse(CH, 2, "master verse two")];
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, master, null, { confirmedAt: 200, editId: boundary, lineage: HUMAN_LINEAGE_728 }, false,
  );
  const rows = rows728(sqlite);
  eq(rows.map((r) => [r.verse, r.verse_end, r.text]), [[1, null, "master verse one"], [2, null, "master verse two"]], "master's structure and text adopted");
  eq(rows[0].version, 5, "start row bumped from 4 to 5");
  const c = conflicts728(sqlite);
  eq(c.map((x) => [x.verse, x.action, x.overwritten_version]), [[1, "adopt_conflict", 4]],
    "adopt_conflict on the start verse with the overwritten version as the recovery pointer");
  eq(counts.structure_adopted, 1, "structure counted adopted");
  eq(counts.merge_conflicts, 1, "…and the content collision counted as a merge conflict");
  assertClean728(counts, "T3");
}

console.log("\n[#728 T4: master BRIDGED two pristine D1 verses (human lineage): D1's second row is absorbed, never left overlapping]");
{
  const { env, sqlite } = freshEnv();
  insertVerse728(sqlite, { verse: 1, text: "one" });
  insertVerse728(sqlite, { verse: 2, text: "two" });
  insertVerse728(sqlite, { verse: 3, text: "three" });
  const boundary = insertLog728(sqlite, { verse: 3, action: "create", prev: null, next: 1, payload: {}, source: "dcs_reimport", userId: null });
  const master = [bridgedVerse(CH, 1, 2, "one two"), verse(CH, 3, "three")];
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, master, null, { confirmedAt: 200, editId: boundary, lineage: HUMAN_LINEAGE_728 }, false,
  );
  const rows = rows728(sqlite);
  eq(rows.map((r) => [r.verse, r.verse_end, r.text, r.version]), [[1, 2, "one two", 2], [3, null, "three", 1]],
    "one `1-2` row carrying master's text; D1's standalone 2 is gone; 3 untouched");
  eq(rows[0].last_change_action, "sync_bridge", "the start row is stamped as a Door43-driven bridge");
  const del = logs728(sqlite, 2).slice(-1)[0];
  eq([del?.action, del?.prev_version, del?.new_version], ["delete", 1, null], "the absorbed row's 'delete' audit row mirrors the bridge route");
  const payload = JSON.parse(del?.payload_json ?? "{}");
  eq(payload.content?.verseObjects?.[0]?.text, "two", "…and carries the absorbed content so the text stays recoverable");
  eq(payload.absorbed_into, 1, "…naming the row that absorbed it");
  eq(del?.source, "dcs_reimport", "…attributed to the sync, not to a human");
  eq(counts.structure_adopted, 1, "counted structure_adopted");
  eq(counts.updated, 1, "the pristine start row counted updated");
  eq(counts.skipped_noop, 1, "verse 3 is a no-op");
  eq(conflicts728(sqlite), [], "no review flag: nothing human-owned was overwritten");
  assertClean728(counts, "T4");
}

console.log("\n[#728 T4b: an absorbed row a human edited since the render is deleted WITH an adopt_conflict recovery pointer]");
{
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7, 'translator')`).run();
  insertVerse728(sqlite, { verse: 1, text: "one" });
  insertVerse728(sqlite, { verse: 2, text: "two, app-edited", version: 2, updatedBy: 7 });
  const boundary = insertLog728(sqlite, { verse: 2, action: "create", prev: null, next: 1, payload: { content: JSON.parse(contentJson("two")) }, source: "dcs_reimport", userId: null });
  insertLog728(sqlite, { verse: 2, action: "update", prev: 1, next: 2, payload: { content: JSON.parse(contentJson("two, app-edited")) }, createdAt: 400 });
  const master = [bridgedVerse(CH, 1, 2, "one two")];
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, master, null, { confirmedAt: 200, editId: boundary, lineage: HUMAN_LINEAGE_728 }, false,
  );
  eq(rows728(sqlite).map((r) => [r.verse, r.verse_end, r.text]), [[1, 2, "one two"]], "absorbed into one `1-2` row");
  eq(conflicts728(sqlite), [{ verse: 2, action: "adopt_conflict", reason: "structure_absorbed_human_edit", overwritten_version: 2 }],
    "the absorbed human-edited row leaves an adopt_conflict pointer at its last version");
  eq(counts.structure_adopted, 1, "counted structure_adopted");
  eq(counts.merge_conflicts, 1, "…and one live merge conflict for the reviewer");
  assertClean728(counts, "T4b");
}

// #1086, the mirror of #1081: for a BRIDGE anchor step 6a compared only D1's
// anchor verse with master's whole bridge, so a bridge whose words were
// identical still read as "wording changed" and alerted the editor. Locked
// book, app edit on the anchor (so the merge adopts with a conflict); D1's two
// verses already hold the words master bridges.
async function runLockedBridge1086(masterBridgeText) {
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7, 'translator')`).run();
  insertVerse728(sqlite, { verse: 1, text: "alpha", version: 2, updatedBy: 7 });
  insertVerse728(sqlite, { verse: 2, text: "beta" });
  insertLog728(sqlite, { verse: 1, action: "create", prev: null, next: 1, payload: { content: JSON.parse(contentJson("one")) }, source: "dcs_reimport", userId: null, createdAt: 10 });
  const boundary = insertLog728(sqlite, { verse: 2, action: "create", prev: null, next: 1, payload: { content: JSON.parse(contentJson("beta")) }, source: "dcs_reimport", userId: null, createdAt: 10 });
  sqlite.prepare(`INSERT OR REPLACE INTO book_locks (book, locked, set_at, set_by) VALUES (?, 1, 100, 7)`).run(BOOK);
  insertLog728(sqlite, { verse: 1, action: "update", prev: 1, next: 2, payload: { content: JSON.parse(contentJson("alpha")) }, createdAt: 400 });
  // Master bridges 1-2 and adds only a paragraph marker.
  const bridge = {
    chapter: CH, verse: 1, verseEnd: 2, plainText: masterBridgeText,
    contentJson: JSON.stringify({ verseObjects: [{ type: "text", text: masterBridgeText }, { type: "paragraph", tag: "p", nextChar: "\n" }] }),
  };
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, [bridge], null, { confirmedAt: 200, editId: boundary, lineage: AI_ONLY_LINEAGE_728 }, false,
  );
  return { sqlite, counts };
}

console.log("\n[#1086 T4c: locked book, master bridges two D1 verses with the SAME words (markers only): logged, not alerted]");
{
  const { sqlite, counts } = await runLockedBridge1086("alpha beta");
  eq(rows728(sqlite).map((r) => [r.verse, r.verse_end]), [[1, 2]], "the bridge lands");
  eq(counts.structure_adopted, 1, "counted structure_adopted");
  eq(conflicts728(sqlite).map((x) => [x.verse, x.action, x.reason, x.overwritten_version]),
    [[1, "adopt_no_visible_change", "both_changed_no_visible", 2]],
    "the anchor's audit row says no visible change, and still points at the overwritten version");
  eq(sqlite.prepare(SELECT_ACTIVE_ALERTABLE_CONFLICTS_SQL).all(BOOK, "ult"), [], "no editor-facing alert");
  assertClean728(counts, "T4c");
}

console.log("\n[#1086 T4d: same locked bridge, but the absorbed verse's wording differs: still alerts as wording-changed]");
{
  const { sqlite, counts } = await runLockedBridge1086("alpha gamma");
  const c = conflicts728(sqlite);
  eq(c.map((x) => [x.verse, x.action]), [[1, "adopt_conflict"]], "the anchor stays adopt_conflict");
  eq(c[0].reason.startsWith("both_changed_wording"), true, `the reason names wording (got ${c[0].reason})`);
  eq(sqlite.prepare(SELECT_ACTIVE_ALERTABLE_CONFLICTS_SQL).all(BOOK, "ult").map((r) => [r.verse, r.action]), [[1, "adopt_conflict"]],
    "the editor is alerted");
  assertClean728(counts, "T4d");
}

console.log("\n[#728 T5: D1 SPLIT a bridge after the export ('split' row above the boundary) while master still carries it: D1 keeps its plain rows]");
{
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7, 'translator')`).run();
  insertVerse728(sqlite, { verse: 1, text: "one two", version: 3, updatedBy: 7 });
  insertVerse728(sqlite, { verse: 2, text: "\n", version: 1, updatedBy: 7 });
  const boundary = insertLog728(sqlite, { verse: 1, action: "bridge", prev: 1, next: 2, payload: { content: JSON.parse(contentJson("one two")), verse_end: 2 }, createdAt: 10 });
  insertLog728(sqlite, { verse: 1, action: "split", prev: 2, next: 3, payload: { content: JSON.parse(contentJson("one two")), verse_end: null }, createdAt: 300 });
  insertLog728(sqlite, { verse: 2, action: "create", prev: null, next: 1, payload: {}, createdAt: 300 });
  const master = [bridgedVerse(CH, 1, 2, "one two")];
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, master, null, { confirmedAt: 200, editId: boundary, lineage: HUMAN_LINEAGE_728 }, false,
  );
  eq(rows728(sqlite).map((r) => [r.verse, r.verse_end, r.version]), [[1, null, 3], [2, null, 1]], "both plain rows untouched, verse_end stays NULL");
  eq(counts.structure_kept_local, 1, "counted structure_kept_local");
  eq([counts.updated, counts.inserted, counts.merge_adopted, counts.reimported_ai], [0, 0, 0, 0], "nothing written");
  assertClean728(counts, "T5");
}

console.log("\n[#728 T6: with NO watermark the structure cannot be classified: keep D1, skip covered master rows, count structure_unclassified]");
{
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7, 'translator')`).run();
  insertVerse728(sqlite, { verse: 1, verseEnd: 2, text: "combined one two", version: 3, updatedBy: 7 });
  const master = [verse(CH, 1, "master verse one"), verse(CH, 2, "master verse two"), verse(CH, 3, "three")];
  const counts = await applyVerseRowsForTest(env, BOOK, VERSION, master, null, null, false);
  eq(rows728(sqlite).map((r) => [r.verse, r.verse_end, r.text, r.version]), [[1, 2, "combined one two", 3], [3, null, "three", 1]], "bridge kept, 2 not reinserted, 3 inserted");
  eq(counts.structure_unclassified, 1, "counted structure_unclassified");
  eq(counts.structure_kept_local, 0, "…not as kept_local (no evidence either way)");
  eq(conflicts728(sqlite), [], "no flag without a watermark to compare against");
  assertClean728(counts, "T6");
}

console.log("\n[#728: a component that is neither a pure bridge nor a pure split is refused, flagged, and left structurally intact]");
{
  const { env, sqlite } = freshEnv();
  insertVerse728(sqlite, { verse: 1, verseEnd: 2, text: "one two" });
  insertVerse728(sqlite, { verse: 3, text: "three" });
  const boundary = insertLog728(sqlite, { verse: 3, action: "create", prev: null, next: 1, payload: {}, source: "dcs_reimport", userId: null });
  // Master re-bridged differently: 1 | 2-3. Adopting would need a shrink AND a delete AND an insert at once.
  const master = [verse(CH, 1, "one"), bridgedVerse(CH, 2, 3, "two three")];
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, master, null, { confirmedAt: 200, editId: boundary, lineage: HUMAN_LINEAGE_728 }, false,
  );
  eq(rows728(sqlite).map((r) => [r.verse, r.verse_end, r.version]), [[1, 2, 1], [3, null, 1]], "nothing written");
  eq(counts.structure_refused, 1, "counted structure_refused");
  eq(conflicts728(sqlite).map((c) => [c.verse, c.action, c.reason]), [[1, "keep_local_structure", "master_structure_complex"]], "flagged on the component's first verse");
  assertClean728(counts, "complex");
}

console.log("\n[#728: an exported bridge master still carries is structurally AGREED — the normal content merge runs on it]");
{
  const { env, sqlite } = freshEnv();
  const boundary = seedExportedBridge(sqlite);
  const master = [bridgedVerse(CH, 1, 2, "master's corrected one two")];
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, master, null, { confirmedAt: 200, editId: boundary, lineage: HUMAN_LINEAGE_728 }, false,
  );
  eq(rows728(sqlite).map((r) => [r.verse, r.verse_end, r.text, r.version]), [[1, 2, "master's corrected one two", 4]], "content adopted, bridge kept");
  eq([counts.structure_adopted, counts.structure_kept_local, counts.structure_refused, counts.structure_unclassified], [0, 0, 0, 0], "no structural decision was needed");
  eq(counts.merge_adopted, 1, "the ordinary merge adopted master's text");
  assertClean728(counts, "agreed");
}

console.log("\n[#727 follow-up: a verse whose ONLY history is a bridge's 'delete' row is recreated ABOVE the deleted version]");
{
  // Imported at v1 (the bootstrap import writes no edit_log rows), never
  // PATCHed, then absorbed by an in-app bridge: verses.ts logs the absorbed row
  // as 'delete' with new_version NULL and the deleted version in prev_version.
  // verseVersionFloorSql used to take MAX(new_version) — NULL here — and mint
  // the recreated row at 1, the very version the deleted row held, so a stale
  // `If-Match: 1` in a tab's outbox would have passed CAS against it.
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 1, 'translator')`).run();
  const key = `${BOOK}/41/5/${VERSION}`;
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 41, 5, NULL, ?, ?, 'five', 1, NULL)`,
    )
    .run(BOOK, VERSION, contentJson("five"));
  sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
       VALUES ('verse', ?, ?, 1, 1, NULL, 'delete', ?, 100)`,
    )
    .run(key, BOOK, JSON.stringify({ content: JSON.parse(contentJson("five")), absorbed_into: 4 }));
  sqlite.prepare(`DELETE FROM verses WHERE book = ? AND chapter = 41 AND verse = 5 AND bible_version = ?`).run(BOOK, VERSION);

  const counts = await applyVerseRowsForTest(env, BOOK, VERSION, [verse(41, 5, "five again")], null, null, false);
  eq(counts.inserted, 1, "the absent verse is inserted");
  const row = sqlite
    .prepare("SELECT version FROM verses WHERE book = ? AND chapter = 41 AND verse = 5 AND bible_version = ?")
    .all(BOOK, VERSION)[0];
  eq(row.version, 2, "version 2: strictly above the deleted row's v1, read from the 'delete' row's prev_version");
  const audit = sqlite
    .prepare("SELECT action, new_version FROM edit_log WHERE row_key = ? ORDER BY id DESC LIMIT 1")
    .all(key)[0];
  eq([audit.action, audit.new_version], ["create", 2], "…and the 'create' audit row agrees");
}

console.log("\n[#728 T2 (delete-only history): the verse a split recreates is minted above the version its 'delete' row records]");
{
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7, 'translator')`).run();
  insertVerse728(sqlite, { verse: 1, verseEnd: 2, text: "combined one two", version: 2, updatedBy: 7 });
  // Verse 2's WHOLE history is the bridge's 'delete' row (imported, never edited, absorbed).
  insertLog728(sqlite, { verse: 1, action: "bridge", prev: 1, next: 2, payload: { content: JSON.parse(contentJson("combined one two")), verse_end: 2 }, createdAt: 30 });
  const boundary = insertLog728(sqlite, { verse: 2, action: "delete", prev: 1, next: null, payload: { content: JSON.parse(contentJson("verse two")), absorbed_into: 1 }, createdAt: 30 });
  const master = [verse(CH, 1, "master verse one"), verse(CH, 2, "master verse two")];
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, master, null, { confirmedAt: 200, editId: boundary, lineage: HUMAN_LINEAGE_728 }, false,
  );
  const rows = rows728(sqlite);
  eq(rows.map((r) => [r.verse, r.verse_end, r.text, r.version]), [[1, null, "master verse one", 3], [2, null, "master verse two", 2]],
    "verse 2 comes back at 2 (above the deleted v1), not at the column default");
  const l2 = logs728(sqlite, 2).slice(-1)[0];
  eq([l2?.action, l2?.new_version], ["create", 2], "…and its audit row says 2");
  eq(counts.structure_adopted, 1, "structure adopted");
  assertClean728(counts, "T2 delete-only");
}

console.log("\n[#728 T2 (aligned words): un-bridging on Door43 is NOT read as an alignment loss on the start row]");
{
  // The bridge carries both verses' aligned words; master's verse 1 alone
  // carries half of them. Verse-to-verse, rule 4 of computeVerseMerge would call
  // that alignment_shrink and refuse (and five such refusals freeze the export).
  // The planner hands the merge master's rows over the WHOLE bridge range for
  // the alignment question (theirsForAlignment), so nothing is "lost".
  const w = (text) => ({ type: "word", tag: "w", text, occurrence: "1", occurrences: "1" });
  const zaln = (strong, children) => ({ type: "milestone", tag: "zaln", strong, occurrence: "1", occurrences: "1", content: strong, children });
  const tree = (vos) => JSON.stringify({ verseObjects: vos });
  const bridged = tree([zaln("H1", [w("one")]), { type: "text", text: " " }, zaln("H2", [w("two")])]);
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, ?, 1, 2, ?, ?, 'one two', 3, 7)`,
    )
    .run(BOOK, CH, VERSION, bridged);
  insertLog728(sqlite, { verse: 1, action: "bridge", prev: 2, next: 3, payload: { content: JSON.parse(bridged), verse_end: 2 }, createdAt: 30 });
  const boundary = insertLog728(sqlite, { verse: 2, action: "delete", prev: 2, next: null, payload: { content: { verseObjects: [zaln("H2", [w("two")])] }, absorbed_into: 1 }, createdAt: 30 });
  const master = [
    { chapter: CH, verse: 1, verseEnd: null, contentJson: tree([zaln("H1", [w("one")])]), plainText: "one" },
    { chapter: CH, verse: 2, verseEnd: null, contentJson: tree([zaln("H2", [w("two")])]), plainText: "two" },
  ];
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, master, null, { confirmedAt: 200, editId: boundary, lineage: HUMAN_LINEAGE_728 }, false,
  );
  eq(counts.merge_refused, 0, "no alignment refusal");
  eq(counts.merge_adopted, 1, "the start row adopted master's verse 1 cleanly");
  eq(counts.structure_adopted, 1, "…and the structure followed");
  eq(rows728(sqlite).map((r) => [r.verse, r.verse_end, r.plain_text]), [[1, null, "one"], [2, null, "two"]], "two plain aligned verses");
  eq(conflicts728(sqlite).map((c) => [c.verse, c.action]), [[1, "adopt"]], "a clean adopt audit row, no keep_alignment_refused");
  assertClean728(counts, "T2 aligned");
}

console.log("\n[#728: same words, different grouping — a keep_converged anchor still has its structure adopted]");
{
  // D1's bridge holds exactly master's verse-1 text (verse 2 was empty when
  // bridged); master split it back into 1 + an empty 2. The content merge sees
  // ours == theirs (keep_converged) and stages nothing — but the grouping DID
  // change, and leaving it would revert Door43's split on export.
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7, 'translator')`).run();
  insertVerse728(sqlite, { verse: 1, verseEnd: 2, text: "one", version: 3, updatedBy: 7 });
  insertLog728(sqlite, { verse: 1, action: "bridge", prev: 2, next: 3, payload: { content: JSON.parse(contentJson("one")), verse_end: 2 }, createdAt: 30 });
  const boundary = insertLog728(sqlite, { verse: 2, action: "delete", prev: 1, next: null, payload: { content: JSON.parse(contentJson("\n")), absorbed_into: 1 }, createdAt: 30 });
  const master = [verse(CH, 1, "one"), verse(CH, 2, "\n")];
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, master, null, { confirmedAt: 200, editId: boundary, lineage: HUMAN_LINEAGE_728 }, false,
  );
  eq(rows728(sqlite).map((r) => [r.verse, r.verse_end, r.text, r.version]), [[1, null, "one", 4], [2, null, "\n", 2]], "1 un-bridged, 2 recreated");
  eq(counts.structure_adopted, 1, "structure adopted");
  eq(counts.merge_adopted, 0, "…without claiming a content adoption (the words did not change)");
  eq(conflicts728(sqlite), [], "…and nothing for a human to review");
  assertClean728(counts, "converged");
}

// ── #728 review findings ──────────────────────────────────────────────────────
// Step 7s's structure batch is the one whose statements carry the sync_bridge /
// sync_split provenance on a verses UPDATE.
const isStructureBatch728 = (stmts) =>
  stmts.some((s) => /UPDATE verses/.test(s.sql) && s.args.some((a) => a === "sync_bridge" || a === "sync_split"));

console.log("\n[#728 review F1: a lost anchor CAS on a PRISTINE bridge adoption taints apply_incomplete, so the watermark is withheld and Door43's restructure is retried]");
{
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7, 'translator')`).run();
  insertVerse728(sqlite, { verse: 1, text: "one" });
  insertVerse728(sqlite, { verse: 2, text: "two" });
  const boundary = insertLog728(sqlite, { verse: 2, action: "create", prev: null, next: 1, payload: {}, source: "dcs_reimport", userId: null });
  // A PATCH lands on the absorbed row between the planner's read and the 7s batch.
  env.DB._beforeBatch.push((stmts) => {
    if (!isStructureBatch728(stmts)) return;
    sqlite.prepare(`UPDATE verses SET version = version + 1, content_json = ?, plain_text = ?, updated_by = 7 WHERE book = ? AND chapter = ? AND verse = 2`)
      .run(contentJson("two, edited"), "two, edited", BOOK, CH);
  });
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, [bridgedVerse(CH, 1, 2, "one two")], null, { confirmedAt: 200, editId: boundary, lineage: HUMAN_LINEAGE_728 }, false,
  );
  eq(rows728(sqlite).map((r) => [r.verse, r.verse_end, r.text, r.version]), [[1, null, "one", 1], [2, null, "two, edited", 2]],
    "the anchor's guarded UPDATE wrote nothing: both plain rows stand, the concurrent edit intact");
  eq(counts.skipped_edited, 1, "counted skipped_edited (an honest lost race)");
  eq(counts.structure_adopted, 0, "…not adopted");
  eq(counts.apply_incomplete, true, "…AND apply_incomplete: master's bridge did not land, so the watermark must be withheld for the retry");
  assertClean728(counts, "review F1");
}

console.log("\n[#728 review F2: when conflict recording fails, a PRISTINE anchor's absorbed human-edited row is NOT deleted (no pointer could have been left for it)]");
{
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7, 'translator')`).run();
  insertVerse728(sqlite, { verse: 1, text: "one" });
  insertVerse728(sqlite, { verse: 2, text: "two, app-edited", version: 2, updatedBy: 7 });
  const boundary = insertLog728(sqlite, { verse: 2, action: "create", prev: null, next: 1, payload: { content: JSON.parse(contentJson("two")) }, source: "dcs_reimport", userId: null });
  insertLog728(sqlite, { verse: 2, action: "update", prev: 1, next: 2, payload: { content: JSON.parse(contentJson("two, app-edited")) }, createdAt: 400 });
  // Step 6b's speculative conflict upsert (the structure_absorbed_human_edit
  // pointer for verse 2) fails; recordVerseMergeConflicts returns false.
  env.DB._beforeBatch.push((stmts) => {
    if (stmts.some((s) => s.sql === UPSERT_VERSE_MERGE_CONFLICT_SQL)) throw new Error("simulated D1 failure on conflict upsert");
  });
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, [bridgedVerse(CH, 1, 2, "one two")], null, { confirmedAt: 200, editId: boundary, lineage: HUMAN_LINEAGE_728 }, false,
  );
  eq(rows728(sqlite).map((r) => [r.verse, r.verse_end, r.text, r.version]), [[1, null, "one", 1], [2, null, "two, app-edited", 2]],
    "nothing structural was written: the human-edited row 2 survives for the retry to re-detect");
  eq(logs728(sqlite, 2).map((l) => l.action), ["create", "update"], "…and no 'delete' audit row was written for it");
  eq(conflicts728(sqlite), [], "no pointer exists (the upsert failed) — which is exactly why the row must stay");
  eq(counts.merge_record_failed, true, "merge_record_failed is set, withholding the watermark");
  eq(counts.structure_adopted, 0, "not counted adopted");
  eq(counts.updated, 0, "…nor updated");
  eq(counts.skipped_edited, 1, "the skipped component is counted skipped_edited");
  eq(counts.errors.some((e) => /structure-adoption batch skipped/.test(e)), true, "…and reported in errors");
  eq(counts.structure_overlap, 0, "review F2: structure_overlap never fires");
}

console.log("\n[#728 review F3: an absorbed row's structure_absorbed_human_edit pointer is CONFIRMED when its DELETE lands, so a previously resolved conflict on that verse becomes visible again]");
{
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7, 'translator')`).run();
  insertVerse728(sqlite, { verse: 1, text: "one" });
  insertVerse728(sqlite, { verse: 2, text: "two, app-edited", version: 2, updatedBy: 7 });
  const boundary = insertLog728(sqlite, { verse: 2, action: "create", prev: null, next: 1, payload: { content: JSON.parse(contentJson("two")) }, source: "dcs_reimport", userId: null });
  insertLog728(sqlite, { verse: 2, action: "update", prev: 1, next: 2, payload: { content: JSON.parse(contentJson("two, app-edited")) }, createdAt: 400 });
  // An earlier night's adopt_conflict on verse 2, resolved by a human.
  sqlite.prepare(
    `INSERT INTO verse_merge_conflicts (book, resource, chapter, verse, action, reason, overwritten_version, detected_at, last_recorded_at, resolved_at, resolved_by)
     VALUES (?, 'ult', ?, 2, 'adopt_conflict', 'both_changed', 1, 50, 50, 60, 7)`,
  ).run(BOOK, CH);
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, [bridgedVerse(CH, 1, 2, "one two")], null, { confirmedAt: 200, editId: boundary, lineage: HUMAN_LINEAGE_728 }, false,
  );
  eq(rows728(sqlite).map((r) => [r.verse, r.verse_end, r.text]), [[1, 2, "one two"]], "absorbed into one `1-2` row");
  const row = sqlite
    .prepare(`SELECT action, reason, overwritten_version, resolved_at, resolved_by FROM verse_merge_conflicts WHERE book = ? AND resource = 'ult' AND chapter = ? AND verse = 2`)
    .all(BOOK, CH)[0];
  eq([row.action, row.reason], ["adopt_conflict", "structure_absorbed_human_edit"], "the pointer row carries tonight's reason");
  eq([row.resolved_at, row.resolved_by], [null, null], "…and is CONFIRMED (resolved_at/resolved_by cleared) because the DELETE landed");
  // Issue #1112: the confirm that reactivates a RESOLVED row takes tonight's
  // pointer (v2, the app-edited text the absorb deleted), not the resolved
  // night's v1.
  eq(row.overwritten_version, 2, "the recovery pointer names tonight's overwritten version (v2), not the resolved v1");
  eq(sqlite.prepare(SELECT_ACTIVE_ALERTABLE_CONFLICTS_SQL).all(BOOK, "ult").map((r) => [r.verse, r.action]), [[2, "adopt_conflict"]],
    "…so the banner's active-conflict filter (the real constant) shows it");
  eq(counts.structure_adopted, 1, "counted structure_adopted");
  assertClean728(counts, "review F3");
}

console.log("\n[#728 review F4: master_moved_under_local_bridge fires for the bridge's START verse when it was imported and never edited — ancestor from the bridge audit's start_before]");
{
  // Bootstrap import writes no edit_log rows, so verse 1 has no create/update
  // row at or below the boundary (base_payload NULL). The bridge route now
  // stores `start_before` (the start row's content before the merge) on its
  // 'bridge' audit row; that is verse 1's last published state here.
  const seed = (sqlite, { includeStartBefore = true } = {}) => {
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7, 'translator')`).run();
    insertVerse728(sqlite, { verse: 1, verseEnd: 2, text: "one two", version: 2, updatedBy: 7 });
    const boundary = insertLog728(sqlite, { verse: 9, action: "create", prev: null, next: 1, payload: {}, source: "dcs_reimport", userId: null, createdAt: 10 });
    insertLog728(sqlite, {
      verse: 1, action: "bridge", prev: 1, next: 2, createdAt: 300,
      payload: {
        content: JSON.parse(contentJson("one two")),
        verse_end: 2,
        ...(includeStartBefore ? { start_before: JSON.parse(contentJson("one")) } : {}),
      },
    });
    insertLog728(sqlite, { verse: 2, action: "delete", prev: 1, next: null, payload: { content: JSON.parse(contentJson("two")), absorbed_into: 1 }, createdAt: 300 });
    return boundary;
  };
  {
    const { env, sqlite } = freshEnv();
    const boundary = seed(sqlite);
    const counts = await applyVerseRowsForTest(
      env, BOOK, VERSION, [verse(CH, 1, "master moved one"), verse(CH, 2, "two"), verse(CH, 9, "nine")], null,
      { confirmedAt: 200, editId: boundary, lineage: HUMAN_LINEAGE_728 }, false,
    );
    eq(rows728(sqlite).map((r) => [r.verse, r.verse_end, r.text]), [[1, 2, "one two"], [9, null, "nine"]], "the local bridge is kept; 9 inserts (above its #727 floor)");
    eq(rows728(sqlite)[0].version, 2, "…untouched");
    eq(counts.structure_kept_local, 1, "counted structure_kept_local");
    eq(conflicts728(sqlite), [{ verse: 1, action: "keep_local_structure", reason: "master_moved_under_local_bridge", overwritten_version: null }],
      "master's moved START-verse text (differs from the bridge's start_before) is flagged on verse 1");
    assertClean728(counts, "review F4 moved");
  }
  {
    // A bridge audit written before start_before shipped still gets the exact
    // published start verse from #790's confirmed render.
    const { env, sqlite } = freshEnv();
    const boundary = seed(sqlite, { includeStartBefore: false });
    const counts = await applyVerseRowsForTest(
      env, BOOK, VERSION, [verse(CH, 1, "master moved one"), verse(CH, 2, "two"), verse(CH, 9, "nine")], null,
      {
        confirmedAt: 200,
        editId: boundary,
        lineage: HUMAN_LINEAGE_728,
        confirmedVerseBases: new Map([[`${CH}:1`, contentJson("one")]]),
      },
      false,
    );
    eq(counts.structure_kept_local, 1, "legacy local bridge remains kept");
    eq(conflicts728(sqlite), [{ verse: 1, action: "keep_local_structure", reason: "master_moved_under_local_bridge", overwritten_version: null }],
      "…and its moved start verse is flagged from the confirmed-render ancestor even without start_before");
    assertClean728(counts, "review F4 confirmed render");
  }
  {
    const { env, sqlite } = freshEnv();
    const boundary = seed(sqlite);
    const counts = await applyVerseRowsForTest(
      env, BOOK, VERSION, [verse(CH, 1, "one"), verse(CH, 2, "two"), verse(CH, 9, "nine")], null,
      { confirmedAt: 200, editId: boundary, lineage: HUMAN_LINEAGE_728 }, false,
    );
    eq(counts.structure_kept_local, 1, "kept local again");
    eq(conflicts728(sqlite), [], "…and an UNCHANGED master verse 1 is not flagged");
    assertClean728(counts, "review F4 unchanged");
  }
  {
    // An EXPORTED bridge (its 'bridge' row at/below the boundary) whose
    // component is local only through a later split elsewhere must not use
    // its pre-merge text as the ancestor of a master range that still agrees.
    const { env, sqlite } = freshEnv();
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (7, 7, 'translator')`).run();
    insertVerse728(sqlite, { verse: 1, verseEnd: 2, text: "one two", version: 2, updatedBy: 7 });
    insertLog728(sqlite, {
      verse: 1, action: "bridge", prev: 1, next: 2, createdAt: 30,
      payload: { content: JSON.parse(contentJson("one two")), verse_end: 2, start_before: JSON.parse(contentJson("one")) },
    });
    const boundary = insertLog728(sqlite, { verse: 2, action: "delete", prev: 1, next: null, payload: { content: JSON.parse(contentJson("two")), absorbed_into: 1 }, createdAt: 30 });
    const counts = await applyVerseRowsForTest(
      env, BOOK, VERSION, [bridgedVerse(CH, 1, 2, "one two")], null, { confirmedAt: 200, editId: boundary, lineage: HUMAN_LINEAGE_728 }, false,
    );
    eq(counts.structure_kept_local, 0, "an agreed exported bridge is not a kept-local component");
    eq(conflicts728(sqlite), [], "…and start_before is never consulted for it");
    assertClean728(counts, "review F4 exported");
  }
}

// ── Issue #641: the source-attr reconcile must not run against our own render ──
//
// THE SHAPE. An edited verse (updated_by set) whose translator re-aligned in
// the app. Its `\zaln-s` content bytes now come from D1's UHB copy; master's
// copy of the same verse is OUR OWN last export, carrying the older form. The
// merge correctly says `keep_master_unchanged` (theirs == base) — Door43 has
// not moved. Pre-fix the code then fell through to the two-way D1-vs-master
// attr reconcile anyway; with the same source word repeated in the verse the
// key is ambiguous, so it minted `source_attr_ambiguous` claiming "Door43's
// source fix could not be placed". The editor's next save resolved the row and
// the next nightly re-minted it (EZK UST 22:26 / 33:9 / 45:11–12, 2026-09-09,
// chapters no Door43 commit had touched).
console.log("\n[#641: no source-attr reconcile when master has not moved since our own publish]");
{
  const D1_FORM = "בָּרָ֣א"; // the app's alignment carries D1's UHB bytes
  const OLD_FORM = "בּרא"; // our older render carried a different form of the same word
  // Two milestones on the SAME source key (strong|occurrence|occurrences) —
  // the ambiguity that made reconcileSourceAttrsFromMaster report `divergent`.
  const tree = (content, words) => ({
    verseObjects: [
      {
        tag: "zaln", type: "milestone", strong: "H1254", occurrence: "1", occurrences: "1",
        lemma: "בָּרָא", morph: "He,Vqp3ms", content,
        children: [{ tag: "w", type: "word", text: words[0] }],
      },
      { type: "text", text: " " },
      {
        tag: "zaln", type: "milestone", strong: "H1254", occurrence: "1", occurrences: "1",
        lemma: "בָּרָא", morph: "He,Vqp3ms", content,
        children: [{ tag: "w", type: "word", text: words[1] }],
      },
    ],
  });
  const AI_ONLY = {
    mayHoldHumanEdit: false, hasHumanCommit: false, incomplete: false, incompleteReason: "",
    counts: { ours: 1, ai: 0, human: 0 }, humanShas: [],
  };
  const seed = (sqlite, oursJson, baseJson) => {
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (9, 909, 'translator')`).run();
    sqlite
      .prepare(
        `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
         VALUES (?, 6, 1, NULL, 'ULT', ?, 'he created', 4, 9)`,
      )
      .run(BOOK, oursJson);
    // The ancestor: what we published, logged before the watermark boundary.
    const anc = sqlite
      .prepare(
        `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
         VALUES ('verse', ?, ?, 9, 3, 4, 'update', ?, 100)`,
      )
      .run(`${BOOK}/6/1/ULT`, BOOK, JSON.stringify({ plain_text: "he created", content: baseJson }));
    return Number(anc.lastInsertRowid);
  };
  const conflictActions = (sqlite) =>
    sqlite.prepare("SELECT action FROM verse_merge_conflicts WHERE book = ? ORDER BY action").all(BOOK).map((r) => r.action);
  const readRow = (sqlite) =>
    sqlite.prepare("SELECT content_json, version FROM verses WHERE book = ? AND chapter = 6 AND verse = 1 AND bible_version = 'ULT'").all(BOOK)[0];

  {
    // master == base: only the app moved. THE case this fix exists for.
    const { env, sqlite } = freshEnv();
    const oursJson = JSON.stringify(tree(D1_FORM, ["he", "created"]));
    const masterJson = JSON.stringify(tree(OLD_FORM, ["he", "created"]));
    const boundary = seed(sqlite, oursJson, masterJson);
    const counts = await applyVerseRowsForTest(
      env, BOOK, "ULT",
      [{ chapter: 6, verse: 1, verseEnd: null, contentJson: masterJson, plainText: "he created" }],
      null, { confirmedAt: 200, editId: boundary, lineage: AI_ONLY }, false,
    );
    eq(counts.source_attr_divergent, 0, "master unchanged since our publish: no source-attr divergence is measured");
    eq(counts.skipped_edited, 1, "…the verse is a plain edited skip");
    eq(counts.source_attr_reconcile_skipped, 1, "…and the suppression is counted, so it stays visible in the run summary");
    eq(conflictActions(sqlite), [], "…and NO source_attr_divergent review row is minted");
    const row = readRow(sqlite);
    eq(row.version, 4, "…the version does not move");
    eq(row.content_json, oursJson, "…and the translator's alignment bytes are untouched");
    eq(
      sqlite.prepare("SELECT COUNT(*) AS n FROM edit_log WHERE row_key = ?").all(`${BOOK}/6/1/ULT`)[0].n,
      1,
      "…no edit_log row beyond the seeded ancestor",
    );
  }

  {
    // Control: master DID move (both sides changed; AI-only lineage keeps ours as
    // keep_ai_master). The reconcile must still run there and still surface the
    // ambiguous attr — "stop reconciling" must not be satisfiable by never
    // reconciling.
    const { env, sqlite } = freshEnv();
    const oursJson = JSON.stringify(tree(D1_FORM, ["he", "created"]));
    const baseJson = JSON.stringify(tree(OLD_FORM, ["he", "made"]));
    const masterJson = JSON.stringify(tree(OLD_FORM, ["he", "formed"]));
    const boundary = seed(sqlite, oursJson, baseJson);
    const counts = await applyVerseRowsForTest(
      env, BOOK, "ULT",
      [{ chapter: 6, verse: 1, verseEnd: null, contentJson: masterJson, plainText: "he formed" }],
      null, { confirmedAt: 200, editId: boundary, lineage: AI_ONLY }, false,
    );
    eq(counts.merge_kept_ai, 1, "control: both changed, AI-only master → keep_ai_master");
    eq(counts.source_attr_divergent > 0, true, "…and the reconcile STILL runs against a master that moved");
    // Since #749 the keep_ai_master outcome pushes nothing, so the
    // source_attr_divergent row is the ONLY one this verse records — and it must
    // still be recorded: a source-owned fix that could not be placed is a real
    // thing for a human to do, unrelated to who won the target text.
    eq(conflictActions(sqlite), ["source_attr_divergent"], "…and still records the ambiguous-attr review row, alone");
    eq(readRow(sqlite).content_json, oursJson, "…while the translator's text is still kept");
  }

  {
    // Control 2: no cutoff at all (no merge ran, mergeAction stays null). The
    // pre-fix behavior is preserved: the reconcile runs and measures the
    // ambiguity, exactly as before this gate existed.
    const { env, sqlite } = freshEnv();
    const oursJson = JSON.stringify(tree(D1_FORM, ["he", "created"]));
    const masterJson = JSON.stringify(tree(OLD_FORM, ["he", "created"]));
    seed(sqlite, oursJson, masterJson);
    const counts = await applyVerseRowsForTest(
      env, BOOK, "ULT",
      [{ chapter: 6, verse: 1, verseEnd: null, contentJson: masterJson, plainText: "he created" }],
      null, null, false,
    );
    eq(counts.source_attr_divergent > 0, true, "no cutoff: the reconcile still runs (pre-fix behavior preserved)");
    eq(counts.source_attr_reconcile_skipped, 0, "…and the gate did not fire");
  }
}


console.log("\n[locked book: Door43 master is authoritative, and a resolved flag stays resolved]");
{
  // ZEC 1:17 ULT, 2026-09-24. The book was locked, so the export skipped it and
  // the ancestor froze before the translator's last app edit; each Door43 commit
  // then read as both-changed and re-alerted that translator every night.
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 1, 'translator')`).run();
  sqlite.prepare(`INSERT OR REPLACE INTO book_locks (book, locked, set_at, set_by) VALUES (?, 1, 100, 1)`).run(BOOK);
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 1, 17, NULL, ?, ?, ?, 8, 1)`,
    )
    .run(BOOK, VERSION, contentJson("Again, call out"), "Again, call out");
  sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at)
       VALUES ('verse', ?, ?, 'baseline', ?, 500)`,
    )
    .run(`${BOOK}/1/17/${VERSION}`, BOOK, JSON.stringify({ content: JSON.parse(contentJson("“Again, call out")) }));
  sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
       VALUES ('verse', ?, ?, 1, 6, 7, 'update', ?, 1500)`,
    )
    .run(`${BOOK}/1/17/${VERSION}`, BOOK, JSON.stringify({ content: JSON.parse(contentJson("Again, call out")) }));
  // Night 2: D1's newest version is the sync's own copy of master (v8).
  sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at, source)
       VALUES ('verse', ?, ?, NULL, 7, 8, 'update', ?, 1550, 'dcs_reimport')`,
    )
    .run(`${BOOK}/1/17/${VERSION}`, BOOK, JSON.stringify({ content: JSON.parse(contentJson("Again, call out")) }));
  // An earlier night's flag a human already resolved.
  sqlite
    .prepare(
      `INSERT INTO verse_merge_conflicts (book, resource, chapter, verse, action, reason, overwritten_version, detected_at, resolved_at, resolved_by)
       VALUES (?, 'ult', 1, 17, 'adopt_conflict', 'both_changed_wording_punctuation_alignment', 7, 900, 1600, 1)`,
    )
    .run(BOOK);

  // Door43 restored a `\ts\*` marker; the words are unchanged.
  const masterJson = JSON.stringify({ verseObjects: [{ type: "text", text: "Again, call out" }, { tag: "ts\\*", nextChar: "\n" }] });
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, [{ chapter: 1, verse: 17, verseEnd: null, contentJson: masterJson, plainText: "Again, call out" }], null,
    { confirmedAt: 1000, editId: 0 }, false,
  );
  eq(counts.merge_adopted, 1, "master's markers are adopted");
  eq(
    sqlite.prepare("SELECT content_json FROM verses WHERE book = ? AND chapter = 1 AND verse = 17").all(BOOK)[0].content_json,
    masterJson,
    "…and are what D1 now holds",
  );
  const row = sqlite
    .prepare("SELECT action, resolved_at, overwritten_version FROM verse_merge_conflicts WHERE book = ? AND chapter = 1 AND verse = 17")
    .all(BOOK)[0];
  eq(row.resolved_at, 1600, "the resolved flag is NOT reactivated by a locked-book adoption");
  eq(row.overwritten_version, 7, "…and keeps its recovery pointer");
  eq(
    sqlite.prepare(SELECT_ACTIVE_ALERTABLE_CONFLICTS_SQL).all(BOOK, "ult").length,
    0,
    "nothing is left to alert on",
  );
}

{
  // Locked, but master never moved this verse since the ancestor: the app's
  // unpushed fix (unlock -> fix -> re-lock -> lock/push to a review branch)
  // must survive a Door43 commit elsewhere in the book.
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 1, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 2, 1, NULL, ?, ?, ?, 3, 1)`,
    )
    .run(BOOK, VERSION, contentJson("the fixed text"), "the fixed text");
  sqlite.prepare(`INSERT OR REPLACE INTO book_locks (book, locked, set_at, set_by) VALUES (?, 1, 100, 1)`).run(BOOK);
  sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at)
       VALUES ('verse', ?, ?, 'baseline', ?, 500)`,
    )
    .run(`${BOOK}/2/1/${VERSION}`, BOOK, JSON.stringify({ content: JSON.parse(contentJson("the published text")) }));
  sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
       VALUES ('verse', ?, ?, 1, 2, 3, 'update', ?, 1500)`,
    )
    .run(`${BOOK}/2/1/${VERSION}`, BOOK, JSON.stringify({ content: JSON.parse(contentJson("the fixed text")) }));
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, [verse(2, 1, "the published text")], null,
    { confirmedAt: 1000, editId: 0 }, false,
  );
  eq(counts.merge_adopted, 0, "locked + master unchanged → nothing adopted");
  eq(
    sqlite.prepare("SELECT plain_text FROM verses WHERE book = ? AND chapter = 2 AND verse = 1").all(BOOK)[0].plain_text,
    "the fixed text",
    "…the app's fix is kept",
  );
}


{
  // Unlocked book, same shape: a resolved flag, then a markers-only Door43
  // change (restored `\ts\*`). The outcome refines to adopt_no_visible_change,
  // which must not reactivate the resolved row and its stale pointer.
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 1, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 3, 1, NULL, ?, ?, ?, 8, 1)`,
    )
    .run(BOOK, VERSION, contentJson("Again, call out"), "Again, call out");
  sqlite
    .prepare(`INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at) VALUES ('verse', ?, ?, 'baseline', ?, 500)`)
    .run(`${BOOK}/3/1/${VERSION}`, BOOK, JSON.stringify({ content: JSON.parse(contentJson("“Again, call out")) }));
  sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
       VALUES ('verse', ?, ?, 1, 7, 8, 'update', ?, 1500)`,
    )
    .run(`${BOOK}/3/1/${VERSION}`, BOOK, JSON.stringify({ content: JSON.parse(contentJson("Again, call out")) }));
  sqlite
    .prepare(
      `INSERT INTO verse_merge_conflicts (book, resource, chapter, verse, action, reason, overwritten_version, detected_at, resolved_at, resolved_by)
       VALUES (?, 'ult', 3, 1, 'adopt_conflict', 'both_changed_wording_punctuation_alignment', 7, 900, 1600, 1)`,
    )
    .run(BOOK);
  const masterJson = JSON.stringify({ verseObjects: [{ type: "text", text: "Again, call out" }, { tag: "ts\\*", nextChar: "\n" }] });
  await applyVerseRowsForTest(
    env, BOOK, VERSION, [{ chapter: 3, verse: 1, verseEnd: null, contentJson: masterJson, plainText: "Again, call out" }], null,
    { confirmedAt: 1000, editId: 0 }, false,
  );
  const row = sqlite.prepare("SELECT resolved_at FROM verse_merge_conflicts WHERE book = ? AND chapter = 3 AND verse = 1").all(BOOK)[0];
  eq(row.resolved_at, 1600, "unlocked: a markers-only adoption does not reactivate a resolved flag");
}

{
  // Locked, but D1's newest version is a human app edit master may never have
  // received, and Door43 changed the wording: master still wins, but this is a
  // data-loss-type overwrite, so the editor IS alerted.
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 1, 'translator')`).run();
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 4, 1, NULL, ?, ?, ?, 3, 1)`,
    )
    .run(BOOK, VERSION, contentJson("the app edit"), "the app edit");
  sqlite.prepare(`INSERT OR REPLACE INTO book_locks (book, locked, set_at, set_by) VALUES (?, 1, 100, 1)`).run(BOOK);
  sqlite
    .prepare(`INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at) VALUES ('verse', ?, ?, 'baseline', ?, 500)`)
    .run(`${BOOK}/4/1/${VERSION}`, BOOK, JSON.stringify({ content: JSON.parse(contentJson("the published text")) }));
  sqlite
    .prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
       VALUES ('verse', ?, ?, 1, 2, 3, 'update', ?, 1500)`,
    )
    .run(`${BOOK}/4/1/${VERSION}`, BOOK, JSON.stringify({ content: JSON.parse(contentJson("the app edit")) }));
  const counts = await applyVerseRowsForTest(
    env, BOOK, VERSION, [verse(4, 1, "a Door43 rewording")], null,
    { confirmedAt: 1000, editId: 0 }, false,
  );
  eq(counts.merge_adopted, 1, "locked + both moved → master adopted");
  const alertable = sqlite.prepare(SELECT_ACTIVE_ALERTABLE_CONFLICTS_SQL).all(BOOK, "ult");
  eq(alertable.map((r) => [r.action, r.overwritten_version]), [["adopt_conflict", 3]], "…and the editor is alerted, pointing at their version");
}

{
  // An explicit unlock row (locked=0) — e.g. unlocked minutes before this
  // chunk — runs the ordinary merge. D1 is unmoved since the ancestor, so
  // locked would say `book_locked` and unlocked says `master_only`.
  const { env, sqlite } = freshEnv();
  sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (1, 1, 'translator')`).run();
  sqlite.prepare(`INSERT OR REPLACE INTO book_locks (book, locked, set_at, set_by) VALUES (?, 0, 100, 1)`).run(BOOK);
  sqlite
    .prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 5, 1, NULL, ?, ?, ?, 3, 1)`,
    )
    .run(BOOK, VERSION, contentJson("old text"), "old text");
  sqlite
    .prepare(`INSERT INTO edit_log (kind, row_key, book, action, payload_json, created_at) VALUES ('verse', ?, ?, 'baseline', ?, 500)`)
    .run(`${BOOK}/5/1/${VERSION}`, BOOK, JSON.stringify({ content: JSON.parse(contentJson("old text")) }));
  await applyVerseRowsForTest(
    env, BOOK, VERSION, [verse(5, 1, "door43 text")], null,
    { confirmedAt: 1000, editId: 0 }, false,
  );
  const mc = sqlite.prepare("SELECT reason FROM verse_merge_conflicts WHERE book = ? AND chapter = 5").all(BOOK)[0];
  eq(mc?.reason, "master_only", "an unlocked book runs the ordinary merge");

  // Same verse, now locked: the lock is read at apply time, so it applies.
  sqlite.prepare(`UPDATE book_locks SET locked = 1 WHERE book = ?`).run(BOOK);
  sqlite.prepare(`DELETE FROM verse_merge_conflicts`).run();
  sqlite.prepare(`UPDATE verses SET content_json = ?, plain_text = 'old text' WHERE book = ? AND chapter = 5`).run(contentJson("old text"), BOOK);
  await applyVerseRowsForTest(env, BOOK, VERSION, [verse(5, 1, "door43 text again")], null, { confirmedAt: 1000, editId: 0 }, false);
  eq(
    sqlite.prepare("SELECT reason FROM verse_merge_conflicts WHERE book = ? AND chapter = 5").all(BOOK)[0]?.reason,
    "book_locked",
    "a lock applied after the cutoff was read still applies",
  );

  // A failed lock read fails the apply rather than merging a locked book as unlocked.
  sqlite.exec(`DROP TABLE book_locks`);
  let threw = false;
  try {
    await applyVerseRowsForTest(env, BOOK, VERSION, [verse(5, 1, "door43 text third")], null, { confirmedAt: 1000, editId: 0 }, false);
  } catch {
    threw = true;
  }
  eq(threw, true, "a failed lock read throws (the Workflow step retries)");
}

console.log("\n[issue #1472: a data-repair restore_master_verse row is the locked book's base]");
{
  // A data repair restored the verse to master's text (v6) and logged
  // `restore_master_verse` with no content. That row was invisible to the
  // ancestor read, so the older human `update` (v5) became the base, ours !=
  // base, and a later Door43 change raised a false both_changed alert.
  const KEY = (ch) => `${BOOK}/${ch}/1/${VERSION}`;
  function seedRepaired(sqlite, ch, { locked = true, version = 6 } = {}) {
    sqlite.prepare(`INSERT OR IGNORE INTO users (id, dcs_user_id, dcs_username) VALUES (1, 1, 'translator')`).run();
    sqlite.prepare(`INSERT OR REPLACE INTO book_locks (book, locked, set_at, set_by) VALUES (?, ?, 100, 1)`).run(BOOK, locked ? 1 : 0);
    sqlite
      .prepare(
        `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
         VALUES (?, ?, 1, NULL, ?, ?, ?, ?, 1)`,
      )
      .run(BOOK, ch, VERSION, contentJson("the repaired master text"), "the repaired master text", version);
    sqlite
      .prepare(
        `INSERT INTO edit_log (id, kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
         VALUES (?, 'verse', ?, ?, 1, 4, 5, 'update', ?, 500)`,
      )
      .run(ch * 100 + 10, KEY(ch), BOOK, JSON.stringify({ content: JSON.parse(contentJson("the old human text")) }));
    sqlite
      .prepare(
        `INSERT INTO edit_log (id, kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at, source)
         VALUES (?, 'verse', ?, ?, NULL, 5, 6, 'restore_master_verse', ?, 600, 'data_repair')`,
      )
      .run(ch * 100 + 11, KEY(ch), BOOK, JSON.stringify({ incident: "test", sourceCommit: "abc", chapter: ch, verse: 1, from: 5, to: 6 }));
  }
  const conflictsFor = (sqlite, ch) =>
    sqlite.prepare("SELECT action, reason FROM verse_merge_conflicts WHERE book = ? AND chapter = ?").all(BOOK, ch);
  const alertableFor = (sqlite, ch) =>
    sqlite.prepare(SELECT_ACTIVE_ALERTABLE_CONFLICTS_SQL).all(BOOK, "ult").filter((r) => r.chapter === ch);

  {
    // Main case: the repair row is the newest at/below the watermark and D1
    // still holds its version, so D1 is master's text: a clean adopt.
    const { env, sqlite } = freshEnv();
    seedRepaired(sqlite, 7);
    const counts = await applyVerseRowsForTest(
      env, BOOK, VERSION, [verse(7, 1, "a Door43 rewording")], null,
      { confirmedAt: 1000, editId: 7 * 100 + 20 }, false,
    );
    eq(counts.merge_adopted, 1, "#1472: master's rewording is adopted");
    eq(conflictsFor(sqlite, 7).map((r) => [r.action, r.reason]), [["adopt", "book_locked"]], "#1472: adopt/book_locked, not adopt_conflict");
    eq(alertableFor(sqlite, 7).length, 0, "#1472: no false alert");
  }

  {
    // The confirmed render, when one exists for the verse, is the base ahead of
    // D1's content. Here it differs from D1, so the outcome shows it was used.
    const { env, sqlite } = freshEnv();
    seedRepaired(sqlite, 8);
    await applyVerseRowsForTest(
      env, BOOK, VERSION, [verse(8, 1, "a Door43 rewording")], null,
      { confirmedAt: 1000, editId: 8 * 100 + 20, confirmedVerseBases: new Map([["8:1", contentJson("a different confirmed render")]]) },
      false,
    );
    eq(conflictsFor(sqlite, 8).map((r) => r.action), ["adopt_conflict"], "#1472: the confirmed render is preferred as the base");
  }

  {
    // Control: a human update above the watermark still alerts.
    const { env, sqlite } = freshEnv();
    seedRepaired(sqlite, 9, { version: 7 });
    sqlite.prepare(`UPDATE verses SET content_json = ?, plain_text = 'an app edit' WHERE book = ? AND chapter = 9`).run(contentJson("an app edit"), BOOK);
    sqlite
      .prepare(
        `INSERT INTO edit_log (id, kind, row_key, book, user_id, prev_version, new_version, action, payload_json, created_at)
         VALUES (?, 'verse', ?, ?, 1, 6, 7, 'update', ?, 1500)`,
      )
      .run(9 * 100 + 21, KEY(9), BOOK, JSON.stringify({ content: JSON.parse(contentJson("an app edit")) }));
    await applyVerseRowsForTest(
      env, BOOK, VERSION, [verse(9, 1, "a Door43 rewording")], null,
      { confirmedAt: 1000, editId: 9 * 100 + 20 }, false,
    );
    eq(alertableFor(sqlite, 9).map((r) => r.action), ["adopt_conflict"], "#1472 control: a later human edit still alerts");
  }

  {
    // Control: D1 moved since the repair (version 7, no logged row) — the
    // repair no longer proves D1 holds master's text, so the old base stands.
    const { env, sqlite } = freshEnv();
    seedRepaired(sqlite, 10, { version: 7 });
    await applyVerseRowsForTest(
      env, BOOK, VERSION, [verse(10, 1, "a Door43 rewording")], null,
      { confirmedAt: 1000, editId: 10 * 100 + 20 }, false,
    );
    eq(conflictsFor(sqlite, 10).map((r) => [r.action, r.reason]), [["adopt_conflict", "both_changed_wording"]], "#1472 control: version moved since repair keeps the old base");
  }

  {
    // Control: an unlocked book is deliberately unchanged by #1472.
    const { env, sqlite } = freshEnv();
    seedRepaired(sqlite, 11, { locked: false });
    await applyVerseRowsForTest(
      env, BOOK, VERSION, [verse(11, 1, "a Door43 rewording")], null,
      { confirmedAt: 1000, editId: 11 * 100 + 20 }, false,
    );
    eq(conflictsFor(sqlite, 11).map((r) => [r.action, r.reason]), [["adopt_conflict", "both_changed_wording"]], "#1472 control: unlocked outcome unchanged");
  }
}

// ── Issue #946: a damaged Door43 copy must not replace UHB-exact source attrs ──
//
// THE SHAPE. Door43's NUM 21:1 ULT carried `x-content` without the word joiner
// and cantillation marks (bot output, en_ult 5f9016a14d). An editor's clean copy,
// byte-equal to the UHB, was re-stripped by the edited-verse source-attr
// reconcile on two nights (edit_log 236930 -> 236931, 288520 -> 289565). The
// forms are escaped code point by code point: the word joiner is invisible and
// the mark order is the point of the test.
console.log("\n[#946: the source-attr reconcile keeps D1 bytes that match the UHB over a damaged Door43 copy]");
{
  const CANAANITE = {
    strong: "d:H3669a", morph: "He,Td:Ngmsa",
    uhb: "\u05d4\u05b7\u2060\u05db\u05bc\u05b0\u05e0\u05b7\u05e2\u05b2\u05e0\u05b4\u05a4\u05d9",
    bad: "\u05d4\u05b7\u05db\u05b0\u05bc\u05e0\u05b7\u05e2\u05b2\u05e0\u05b4\u05d9",
    uhbLemma: "\u05db\u05bc\u05b0\u05e0\u05b7\u05e2\u05b7\u05e0\u05b4\u05d9",
    badLemma: "\u05db\u05b0\u05bc\u05e0\u05b7\u05e2\u05b7\u05e0\u05b4\u05d9",
  };
  const ARAD = {
    strong: "H6166a", morph: "He,Np",
    uhb: "\u05e2\u05b2\u05e8\u05b8\u05d3\u0599", bad: "\u05e2\u05b2\u05e8\u05b8\u05d3",
    uhbLemma: "\u05e2\u05b2\u05e8\u05b8\u05d3", badLemma: "\u05e2\u05b2\u05e8\u05b8\u05d3",
  };
  const zaln = (w, form, target) => ({
    tag: "zaln", type: "milestone", strong: w.strong,
    lemma: form === "uhb" ? w.uhbLemma : w.badLemma, morph: w.morph,
    occurrence: "1", occurrences: "1", content: w[form],
    children: [{ tag: "w", type: "word", text: target, occurrence: "1", occurrences: "1" }],
    endTag: "zaln-e\\*",
  });
  const tree = (canaanite, arad, target = "Canaanite") => JSON.stringify({
    verseObjects: [zaln(CANAANITE, canaanite, target), { type: "text", text: " " }, zaln(ARAD, arad, "Arad")],
  });
  const uhbVerse = (...words) => JSON.stringify({
    verseObjects: words.map((w) => ({
      tag: "w", type: "word", text: w.uhb, strong: w.strong, lemma: w.uhbLemma, morph: w.morph,
    })),
  });
  const KEY = `${BOOK}/21/1/ULT`;
  const setup = ({ ours, uhb = [[1, uhbVerse(CANAANITE, ARAD)]], verseEnd = null }) => {
    const { env, sqlite } = freshEnv();
    sqlite.prepare(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (9, 909, 'translator')`).run();
    sqlite.prepare(
      `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_by)
       VALUES (?, 21, 1, ?, 'ULT', ?, 'Canaanite Arad', 4, 9)`,
    ).run(BOOK, verseEnd, ours);
    for (const [v, json] of uhb) {
      sqlite.prepare(
        `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version)
         VALUES (?, 21, ?, NULL, 'UHB', ?, '', 1)`,
      ).run(BOOK, v, json);
    }
    return { env, sqlite };
  };
  const sync = (env, master, verseEnd = null) => applyVerseRowsForTest(
    env, BOOK, "ULT",
    [{ chapter: 21, verse: 1, verseEnd, contentJson: master, plainText: "Canaanite Arad" }],
    null, null, false,
  );
  const read = (sqlite) => sqlite
    .prepare("SELECT content_json, version, updated_by FROM verses WHERE book = ? AND chapter = 21 AND verse = 1 AND bible_version = 'ULT'")
    .all(BOOK)[0];
  const logs = (sqlite) => sqlite.prepare("SELECT COUNT(*) AS n FROM edit_log WHERE row_key = ?").all(KEY)[0].n;

  {
    const { env, sqlite } = setup({ ours: tree("uhb", "uhb") });
    for (const run of ["first run", "second run"]) {
      const counts = await sync(env, tree("bad", "bad"));
      eq(read(sqlite).content_json, tree("uhb", "uhb"), `${run}: the editor's UHB bytes survive a stripped Door43 copy`);
      eq(read(sqlite).version, 4, `${run}: the version does not move`);
      eq(logs(sqlite), 0, `${run}: no history entry`);
      eq([counts.source_attr_reconciled, counts.skipped_edited], [0, 1], `${run}: counted as a plain edited skip`);
    }
  }
  {
    const { env, sqlite } = setup({ ours: tree("bad", "bad") });
    const counts = await sync(env, tree("uhb", "uhb"));
    eq(read(sqlite).content_json, tree("uhb", "uhb"), "a Door43 fix that matches the UHB still lands");
    eq([read(sqlite).version, logs(sqlite), counts.source_attr_reconciled], [5, 1, 1], "…as one logged version");
  }
  {
    // One word damaged on Door43, the other fixed there: judged one by one.
    const { env, sqlite } = setup({ ours: tree("uhb", "bad") });
    const counts = await sync(env, tree("bad", "uhb"));
    eq(read(sqlite).content_json, tree("uhb", "uhb"), "mixed verse: the fix lands and the damage does not");
    eq(counts.source_attr_reconciled, 1, "…counted once as reconciled");
  }
  {
    const { env, sqlite } = setup({ ours: tree("uhb", "uhb"), uhb: [] });
    const counts = await sync(env, tree("bad", "bad"));
    eq(read(sqlite).content_json, tree("bad", "bad"), "no UHB loaded: Door43's source attrs are adopted, as before");
    eq([read(sqlite).version, counts.source_attr_reconciled], [5, 1], "…with a version bump, as before");
  }
  {
    // Bridge 21:1-2 with Arad in verse 2: only the union over the range finds it.
    const { env, sqlite } = setup({
      ours: tree("uhb", "uhb"), verseEnd: 2, uhb: [[1, uhbVerse(CANAANITE)], [2, uhbVerse(ARAD)]],
    });
    const counts = await sync(env, tree("bad", "bad"), 2);
    eq(read(sqlite).content_json, tree("uhb", "uhb"), "bridged verse: words of both source verses are protected");
    eq([read(sqlite).version, logs(sqlite), counts.skipped_edited], [4, 0, 1], "…with no write");
  }
  {
    // The translator's own wording is untouched either way.
    const { env, sqlite } = setup({ ours: tree("bad", "uhb", "Canaanites") });
    await sync(env, tree("uhb", "bad"));
    eq(read(sqlite).content_json, tree("uhb", "uhb", "Canaanites"), "the edited English survives a partial reconcile");
    eq(read(sqlite).updated_by, 9, "…and the verse stays the translator's");
  }
}

if (failed > 0) {
  console.error(`\n${failed} assertion(s) failed`);
  process.exit(1);
}
console.log("\nAll applyVerseRows chunking/counting assertions passed.");
