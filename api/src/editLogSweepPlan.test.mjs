// Query-plan guard for the hourly edit_log retention sweep (issue #928).
//
// Run from api/:
//   node --experimental-strip-types --no-warnings src/editLogSweepPlan.test.mjs
//
// Not a test framework; failures exit non-zero.
//
// Without a hint, SQLite (node:sqlite 3.53 and local workerd D1 alike) walks
// every kind='verse' edit_log row through edit_log_row (kind, row_key) in each
// of the sweep's seven verse branches, because that index hands GROUP BY
// row_key its order for free. Cost then scales with the whole table, not with
// the rows past retention: on a synthetic 1.5M-row table the sweep took
// 17.5 s on local workerd. Each branch therefore names the
// (kind, action, created_at) index from migration 0073 with INDEXED BY, which
// seeks straight to the aged rows. This file proves (1) the migration creates
// that index with those columns, (2) the plan actually uses it for every
// edit_log read, and (3) the hint changes no result: the hinted sweep deletes
// exactly the rows the unhinted one does.

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { EDIT_LOG_SWEEP_SQL } from "./editLogSweep.ts";
import { PUBLISHED_BOOKS } from "./publishedGuard.ts";

// ?2, bound exactly as index.ts binds it.
const PUBLISHED_JSON = JSON.stringify([...PUBLISHED_BOOKS]);

const INDEX = "edit_log_kind_action_created";
const CANDIDATES = "edit_log_sweep_candidates";

function freshDb() {
  const d = new DatabaseSync(":memory:");
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    d.exec(readFileSync(join(dir, f), "utf8"));
  }
  return d;
}

// (1) The index exists with the columns the plan relies on.
{
  const d = freshDb();
  const cols = d.prepare(`PRAGMA index_info(${INDEX})`).all().map((r) => r.name);
  assert.deepEqual(cols, ["kind", "action", "created_at"], `${INDEX} indexes (kind, action, created_at)`);
  console.log("  ok: index columns");
  // 0077's partial index: SQLite uses it only while the sweep's outer WHERE
  // carries the same `kind <> 'tn'` term, so pin both halves.
  const cand = d.prepare(`PRAGMA index_info(${CANDIDATES})`).all().map((r) => r.name);
  assert.deepEqual(cand, ["created_at"], `${CANDIDATES} indexes (created_at)`);
  const ddl = d.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?`).get(CANDIDATES).sql;
  assert.match(ddl, /WHERE kind <> 'tn'\s*$/, `${CANDIDATES} is partial on kind <> 'tn': ${ddl}`);
  assert.match(EDIT_LOG_SWEEP_SQL, /\bAND kind <> 'tn'\n/, "the sweep's outer WHERE carries the same kind <> 'tn' term");
  console.log("  ok: partial index predicate matches the sweep");
}

// (2) Every edit_log read in the sweep's exempt branches uses the index.
{
  const d = freshDb();
  const details = d.prepare("EXPLAIN QUERY PLAN " + EDIT_LOG_SWEEP_SQL).all(0, PUBLISHED_JSON).map((r) => r.detail);
  const elReads = details.filter((x) => /^(SEARCH|SCAN) el\b/.test(x));
  assert.equal(elReads.length, 9, `one edit_log read per branch (got ${elReads.length}: ${elReads.join(" | ")})`);
  for (const x of elReads) assert.match(x, new RegExp(`USING INDEX ${INDEX} \\(kind=\\?`), `branch read uses ${INDEX}: ${x}`);
  console.log("  ok: all 9 branch reads use", INDEX);
  // Issue #1017: every branch that joins book_resource_syncs must look the row
  // up by its (book, resource) key. A SCAN re-reads the whole table for each
  // aged verse row (measured on prod: 4.2M rows read per hourly run).
  const brsReads = details.filter((x) => /^(SEARCH|SCAN) brs\b/.test(x));
  assert.equal(brsReads.length, 7, `one book_resource_syncs read per joining branch (got ${brsReads.join(" | ")})`);
  for (const x of brsReads) assert.match(x, /^SEARCH brs USING INDEX sqlite_autoindex_book_resource_syncs_1 \(book=\? AND resource=\?\)/, `book_resource_syncs is searched by key: ${x}`);
  console.log("  ok: all 7 book_resource_syncs reads search by key");
  // The outer DELETE seeks the aged non-tn rows through migration 0077's
  // partial index (issue #1057). Through edit_log_recent it would fetch every
  // aged tn row's table row each hour just to skip it, a cost that only grows.
  const outer = details.filter((x) => /^(SEARCH|SCAN) edit_log\b/.test(x));
  assert.equal(outer.length, 1, `one outer edit_log read (got ${outer.join(" | ")})`);
  assert.match(outer[0], new RegExp(`^SEARCH edit_log USING (COVERING )?INDEX ${CANDIDATES} \\(created_at<\\?\\)`), `outer read seeks ${CANDIDATES}: ${outer[0]}`);
  console.log("  ok: outer DELETE seeks", CANDIDATES);
}

// (3) The INDEXED BY hint changes the access path only, never the result.
{
  const d = freshDb();
  let seed = 928;
  const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
  const books = ["ZEC", "LAM", "JER", "RUT"];
  const verseActions = ["create", "update", "update", "update", "baseline", "bridge", "split", "delete", "restore",
    "normalize-align-order", "remove-doubled-q1", "restore_master_verse"];
  const ins = d.prepare(`INSERT INTO edit_log (kind, row_key, book, action, created_at, source) VALUES (?, ?, ?, ?, ?, ?)`);
  for (let i = 0; i < 6000; i++) {
    const book = pick(books);
    const createdAt = 1000 + Math.floor(rnd() * 9000);
    if (rnd() < 0.6) {
      ins.run("verse", `${book}/${1 + Math.floor(rnd() * 3)}/${1 + Math.floor(rnd() * 10)}/${pick(["ULT", "UST"])}`,
        rnd() < 0.1 ? null : pick([book, book, book, "LAM"]), pick(verseActions), createdAt, pick([null, null, "ai_pipeline", "dcs_reimport"]));
    } else {
      ins.run(pick(["tn", "tq", "twl"]), `r${Math.floor(rnd() * 40)}`, rnd() < 0.1 ? null : book, pick(["create", "update", "delete"]), createdAt, null);
    }
  }
  const brs = d.prepare(`INSERT INTO book_resource_syncs (book, resource, origin, master_confirmed_at, master_confirmed_edit_id) VALUES (?, ?, 'import', ?, ?)`);
  brs.run("ZEC", "ult", 6000, 3000); brs.run("ZEC", "ust", 7000, null);
  brs.run("LAM", "ult", 4000, 2500); brs.run("JER", "ust", 5000, null);
  brs.run("JER", "ult", null, null); // RUT has no watermark at all
  // Issue #1457 branch (9): tq/twl boundaries on a published book (ZEC), an
  // explicitly locked one (JER), and an explicitly unlocked published one
  // (LAM), so the pending-on-a-locked-book shield is exercised below.
  brs.run("ZEC", "tq", 4000, 2000); brs.run("JER", "twl", 5000, null);
  brs.run("LAM", "tq", 3000, null);
  d.prepare(`INSERT INTO book_locks (book, locked) VALUES ('JER', 1), ('LAM', 0)`).run();
  for (const kind of ["tn", "tq", "twl"]) {
    const t = d.prepare(`INSERT INTO ${kind}_rows (id, book, chapter, verse, ref_raw) VALUES (?, ?, 1, 1, '1:1')`);
    for (const b of books) for (let i = 0; i < 40; i += 2) t.run(`r${i}`, b);
  }

  const unhinted = EDIT_LOG_SWEEP_SQL.replaceAll(` INDEXED BY ${INDEX}`, "");
  assert.notEqual(unhinted, EDIT_LOG_SWEEP_SQL, "sanity: the sweep carries the hint");
  const selectOf = (sql) => sql.replace("DELETE FROM edit_log", "SELECT id FROM edit_log") + " ORDER BY id";
  for (const cutoff of [3000, 5000, 7000, 9000]) {
    const hinted = d.prepare(selectOf(EDIT_LOG_SWEEP_SQL)).all(cutoff, PUBLISHED_JSON).map((r) => r.id);
    const plain = d.prepare(selectOf(unhinted)).all(cutoff, PUBLISHED_JSON).map((r) => r.id);
    const aged = d.prepare(`SELECT COUNT(*) n FROM edit_log WHERE created_at < ?`).get(cutoff).n;
    assert.ok(hinted.length > 0 && hinted.length < aged, `cutoff ${cutoff}: sweep deletes some aged rows and exempts others (${hinted.length}/${aged})`);
    assert.deepEqual(hinted, plain, `cutoff ${cutoff}: hinted and unhinted sweeps pick the same rows`);
    console.log(`  ok: cutoff ${cutoff} deletes the same ${hinted.length} of ${aged} aged rows with and without the hint`);
  }
  // And the literal DELETE removes exactly that set.
  const expected = d.prepare(selectOf(EDIT_LOG_SWEEP_SQL)).all(7000, PUBLISHED_JSON).map((r) => r.id);
  const before = d.prepare(`SELECT COUNT(*) n FROM edit_log`).get().n;
  const res = d.prepare(EDIT_LOG_SWEEP_SQL).run(7000, PUBLISHED_JSON);
  assert.equal(res.changes, expected.length, "DELETE removes exactly the selected rows");
  assert.equal(d.prepare(`SELECT COUNT(*) n FROM edit_log`).get().n, before - expected.length, "row count drops by that much");
  console.log("  ok: literal DELETE matches");
}

// (4) Issue #1017: the book lookup that makes (2)'s key search possible only
// narrows which book_resource_syncs rows are tried; the LIKE beside it still
// decides the match. So the sweep must delete exactly what the LIKE-only join
// deleted, for well-formed keys and odd ones alike.
{
  const lookup = /ON brs\.book IN \(substr\(el\.row_key, 1, instr\(el\.row_key, '\/'\) - 1\),\s+upper\(substr\(el\.row_key, 1, instr\(el\.row_key, '\/'\) - 1\)\)\)\s+AND el\.row_key LIKE/g;
  assert.equal(EDIT_LOG_SWEEP_SQL.match(lookup)?.length, 6, "all 6 verse joins carry the book lookup");
  const likeOnly = EDIT_LOG_SWEEP_SQL.replace(lookup, "ON el.row_key LIKE");
  assert.ok(!likeOnly.includes("substr(el.row_key"), "sanity: the comparison sweep is the LIKE-only join");
  const selectOf = (sql) => sql.replace("DELETE FROM edit_log", "SELECT id FROM edit_log") + " ORDER BY id";

  const actions = ["create", "update", "baseline", "bridge", "split", "delete", "restore", "restore_master_verse",
    "normalize-source-occurrences", "normalize-align-order", "heal-replacement-chars", "heal-export-align-loss",
    "remove-doubled-q1", "some-later-action"];
  const oddKeys = [
    "zec/1/3/ULT", "Zec/1/3/ULT", "ZEC/1/3/ult", "zec/1/3/ust", // mixed case
    "ZEC/1/4-5/ULT", "ZEC/front/intro/ULT", "ZEC/1/2/3/ULT", "ZEC//ULT", // ranges, words, extra and empty parts
    "ZEC", "ULT", "", "/", "/1/2/ULT", "ZEC/ULT", "ZEC/1/2/", "ZEC/1/2/UHB", "XZEC/1/2/ULT", " ZEC/1/2/ULT", // malformed
  ];
  const keys = [...["ZEC", "1SA", "RUT"].flatMap((b) => ["ULT", "UST"].map((v) => `${b}/1/2/${v}`)), ...oddKeys];

  // Four rows per (action, key), cycling book column (matching, NULL,
  // upper-cased, contradicting), source and age.
  function seed(syncRows, verseKeys) {
    const d = freshDb();
    const brs = d.prepare(`INSERT INTO book_resource_syncs (book, resource, origin, master_confirmed_at, master_confirmed_edit_id) VALUES (?, ?, 'import', ?, ?)`);
    for (const r of syncRows) brs.run(...r);
    const ins = d.prepare(`INSERT INTO edit_log (kind, row_key, book, action, created_at, source) VALUES (?, ?, ?, ?, ?, ?)`);
    let n = 0;
    for (let round = 0; round < 4; round++) for (const action of actions) for (const key of verseKeys) {
      const prefix = key.split("/")[0];
      ins.run("verse", key, [prefix, null, prefix.toUpperCase(), "LAM"][(n + round) % 4], action,
        1000 + ((n * 7919) % 8000), [null, "ai_pipeline", "dcs_reimport"][n % 3]);
      n++;
    }
    for (const kind of ["tn", "tq", "twl", "verse_lane", "verse_status"]) for (const key of verseKeys) for (const action of ["create", "update"]) {
      ins.run(kind, key, "ZEC", action, 1000 + ((n++ * 7919) % 8000), null);
    }
    return d;
  }
  const sweep = (d, sql, cutoff) => d.prepare(selectOf(sql)).all(cutoff, PUBLISHED_JSON).map((r) => r.id);

  // Boundary shapes: id + timestamp, timestamp only, id only, none, no row (RUT).
  const d = seed([
    ["ZEC", "ult", 5000, 900], ["ZEC", "ust", 5000, null], ["1SA", "ult", null, 700], ["1SA", "ust", null, null],
    ["ZEC", "tn", 5000, null], ["ZEC", "tq", 5000, null], ["ZEC", "twl", 5000, null],
  ], keys);
  for (const cutoff of [2500, 4000, 6000, 9500]) {
    const now = sweep(d, EDIT_LOG_SWEEP_SQL, cutoff);
    assert.deepEqual(now, sweep(d, likeOnly, cutoff), `cutoff ${cutoff}: same rows deleted as the LIKE-only join`);
    console.log(`  ok: cutoff ${cutoff} deletes the same ${now.length} rows as the LIKE-only join, odd keys included`);
  }
  // Not vacuous: only the branches that join book_resource_syncs keep a verse
  // 'create'/'update', so a kept one shows that key matched its sync row, and
  // none kept shows it did not.
  const keptEdits = (db, key) => {
    const swept = new Set(sweep(db, EDIT_LOG_SWEEP_SQL, 9500));
    return db.prepare(`SELECT id FROM edit_log WHERE kind = 'verse' AND action IN ('create', 'update') AND row_key = ?`).all(key).filter((r) => !swept.has(r.id)).length;
  };
  for (const key of ["ZEC/1/2/ULT", "ZEC/1/2/UST", "1SA/1/2/ULT", "zec/1/3/ULT", "Zec/1/3/ULT", "ZEC/1/3/ult", "zec/1/3/ust", "ZEC/1/4-5/ULT", "ZEC/front/intro/ULT"])
    assert.ok(keptEdits(d, key) > 0, `${key} is protected by its sync row`);
  for (const key of ["1SA/1/2/UST", "RUT/1/2/ULT", "ZEC", "ULT", "", "/", "/1/2/ULT", "ZEC/ULT", "ZEC/1/2/UHB", "XZEC/1/2/ULT", " ZEC/1/2/ULT"])
    assert.equal(keptEdits(d, key), 0, `${key} matches no sync row, before or after`);
  console.log("  ok: lower-case row keys stay protected; malformed ones never were");

  // A lower-case book code in book_resource_syncs (no writer makes one) still
  // protects the row keys spelled like it, which are the ones the merge reads.
  const low = seed([["obj", "ust", 5000, null]], ["obj/1/1/UST"]);
  assert.deepEqual(sweep(low, EDIT_LOG_SWEEP_SQL, 9500), sweep(low, likeOnly, 9500), "lower-case sync row: same rows deleted");
  assert.ok(keptEdits(low, "obj/1/1/UST") > 0, "lower-case sync row: protects its verse");
  console.log("  ok: a lower-case sync row protects its own keys");
}

console.log("\neditLogSweepPlan: ok");
