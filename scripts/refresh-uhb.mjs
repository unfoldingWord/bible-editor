// Non-destructive prod-D1 source-text (UHB and UGNT) refresh generator (DRY RUN ONLY).
//
// Upstream unfoldingWord/hbo_uhb got ketiv-qere corrections. D1's `verses`
// rows for bible_version='UHB' ('UGNT', from el-x-koine_ugnt, for an NT book)
// were seeded once (bookImport.ts, at whatever time each book was first
// loaded) and are never touched by the nightly reimport (bookReimport.ts only
// refreshes ULT/UST; UHB/UGNT are read-only reference rows it treats as the
// *source* for alignment reconciliation, not something it writes). So a hand-run refresh is the only way to pull in an
// upstream source-text fix. The script and its output files keep their
// UHB-only names.
//
// This script is READ-ONLY against prod: it queries prod D1 (remote) for the
// current source rows, fetches the current master USFM live, reparses it with
// the exact same canonical pipeline production import uses
// (extractVersesForRange in api/src/importParsers.ts — the function
// bookImport.ts's insertVerses() and bookReimport.ts's chapter-reimport both
// call), and diffs. It writes:
//   scripts/out/refresh-uhb.sql               -- UPDATE + edit_log INSERT pairs, changed verses only
//   scripts/out/refresh-uhb-manifest.json     -- human-reviewable before/after log (80-char snippets)
//   scripts/out/refresh-uhb.sql.manifest.json -- same changes, FULL content_json + plain_text (for real review)
//
// It NEVER calls `wrangler d1 execute --file` to apply anything. Applying is
// a separate, explicit, human-approved step.
//
// Run:  node scripts/refresh-uhb.mjs
// Requires: prod D1 read access (the same wrangler login used elsewhere in
// this repo) and network access to git.door43.org.

import { execFile } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// Same canonical parse pipeline production import/reimport uses. Node 24
// strips the .ts types on import (see scripts/import-book.mjs for the same
// pattern).
import { extractVersesForRange } from "../api/src/importParsers.ts";
import { BOOK_NUMBERS, NT_BOOKS } from "../api/src/dcsSources.ts";
import { BOOKS_SQL, REPO, masterBlobs, sourceFileText } from "./watchdog/sourceTextCheck.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const apiDir = resolve(repoRoot, "api");
const wranglerBin = resolve(repoRoot, "node_modules/wrangler/bin/wrangler.js");

const GENERATED_UPDATED_AT = Math.floor(Date.now() / 1000); // epoch seconds, stamped at generation time
const CHURN_THRESHOLD = 0.6; // flag if changed/total exceeds this for a book
const MIN_USFM_BYTES = 500; // below this, treat as a suspiciously short fetch
const CONCURRENCY = 4; // books read at once

// ---------- D1 (remote, prod) query helper ----------
// Invokes wrangler's own JS entry point directly via `node <bin.js> ...`
// rather than through npx/npx.cmd + a shell — on Windows, execFile with
// shell:true mangles quoting of a multi-word --command string (cmd.exe just
// concatenates args without re-escaping), and `--file` mode uses D1's bulk
// "import" API which returns an execution summary instead of SELECT rows.
// Calling the underlying wrangler.js with process.execPath avoids both.
async function d1Query(sql) {
  const { stdout: out } = await promisify(execFile)(
    process.execPath,
    [
      wranglerBin,
      "d1",
      "execute",
      "bible_editor",
      "--remote",
      "--env",
      "production",
      "--json",
      "--command",
      sql,
    ],
    { cwd: apiDir, encoding: "utf8", maxBuffer: 1024 * 1024 * 512 },
  );
  const start = out.indexOf("[");
  if (start < 0) throw new Error(`d1Query: no JSON array in wrangler output:\n${out}`);
  const parsed = JSON.parse(out.slice(start));
  if (!parsed[0]?.success) {
    throw new Error(`d1Query failed: ${JSON.stringify(parsed[0])}`);
  }
  return parsed[0].results ?? [];
}

// ---------- SQL escape helper (mirror of scripts/import-book.mjs's q()) ----------
function q(v) {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return String(v);
  return `'${String(v).replace(/'/g, "''")}'`;
}

// ---------- canonical (key-sorted, whitespace-insensitive) JSON compare ----------
function canonicalize(v) {
  if (Array.isArray(v)) return v.map(canonicalize);
  if (v && typeof v === "object") {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = canonicalize(v[k]);
    return out;
  }
  return v;
}
function canonicalJSON(v) {
  return JSON.stringify(canonicalize(v));
}

// ---------- Door43 fetch, verified against the file's git blob sha ----------
// Fail closed: a file we cannot verify byte-for-byte is not authoritative. A
// partial body must never become the source of UPDATEs applied to prod. Door43
// gzips these files and then sends no Content-Length, so the check is the sha
// Door43 lists for the file (#1578). `blobs` caches each repo's file list.
async function fetchSourceUsfm(book, bibleVersion, blobs) {
  try {
    const num = Object.hasOwn(BOOK_NUMBERS, book) ? BOOK_NUMBERS[book] : null;
    if (!num) throw new Error(`unknown book code: ${book}`);
    const repo = REPO[bibleVersion];
    const text = await sourceFileText(repo, `${num}-${book}.usfm`, await (blobs[repo] ??= masterBlobs(repo)));
    if (text.length < MIN_USFM_BYTES) throw new Error(`suspiciously short body (${text.length} chars)`);
    return { ok: true, text };
  } catch (e) {
    return { ok: false, reason: `${e?.message ?? e}${e?.cause ? ` (${e.cause.message ?? e.cause})` : ""}` };
  }
}

function snippet(s, n = 80) {
  if (!s) return "";
  return s.length > n ? s.slice(0, n) + "…" : s;
}

// Returns whether any book was rejected. query and outDir are injectable for tests.
export async function main({ query = d1Query, outDir = resolve(repoRoot, "scripts/out") } = {}) {
  console.log("Refreshing UHB/UGNT from unfoldingWord/hbo_uhb and el-x-koine_ugnt master against prod D1 (DRY RUN — no writes).\n");

  // Every loaded book, so one with no source rows at all is rejected below
  // rather than left out.
  const books = (await query(BOOKS_SQL)).map((r) => r.book);
  console.log(`Found ${books.length} books in prod D1: ${books.join(", ")}\n`);

  // Read both sides of every book first, a few at a time; the loop below then
  // reports in book order.
  const blobs = {};
  const loaded = new Map();
  const queue = [...books];
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (queue.length > 0) {
        const book = queue.shift();
        const bibleVersion = NT_BOOKS.has(book) ? "UGNT" : "UHB";
        const fetched = await fetchSourceUsfm(book, bibleVersion, blobs);
        const d1Rows = fetched.ok
          ? await query(
              `SELECT chapter, verse, verse_end, content_json, plain_text, version FROM verses WHERE book=${q(book)} AND bible_version=${q(bibleVersion)} ORDER BY chapter, verse`,
            )
          : [];
        loaded.set(book, { bibleVersion, fetched, d1Rows });
      }
    }),
  );

  const sqlLines = [];
  sqlLines.push("-- Auto-generated by scripts/refresh-uhb.mjs. DRY RUN OUTPUT — review before applying.");
  sqlLines.push(`-- Generated: ${new Date().toISOString()}`);
  sqlLines.push("-- UPDATE-only, non-destructive. No BEGIN/COMMIT (remote D1 rejects explicit transactions).");

  const manifest = [];
  const fullManifest = []; // same changes as `manifest`, but full content_json/plain_text, not 80-char snippets
  const skippedBooks = [];
  const churnFlags = [];
  let grandTotal = 0;
  let grandChanged = 0;
  let hadRejection = false; // fail-closed rejection (incomplete fetch, or D1 rows the fetch is missing) — forces a nonzero exit

  for (const book of books) {
    if (!/^[0-9A-Z]{2,3}$/.test(book)) {
      console.warn(`  ! skipping ${book}: unexpected book code shape`);
      skippedBooks.push({ book, reason: "unexpected book code shape" });
      continue;
    }

    const { bibleVersion, fetched, d1Rows } = loaded.get(book);
    if (!fetched.ok) {
      console.error(`  !! ${book}: REJECTED (fail-closed) — ${fetched.reason}`);
      hadRejection = true;
      skippedBooks.push({ book, reason: fetched.reason });
      continue;
    }

    let fresh;
    try {
      fresh = extractVersesForRange(fetched.text, 1, 999);
    } catch (e) {
      console.warn(`  ! ${book}: SKIPPED — parse error: ${e?.message ?? e}`);
      skippedBooks.push({ book, reason: `parse error: ${e?.message ?? e}` });
      continue;
    }
    if (fresh.length === 0) {
      console.warn(`  ! ${book}: SKIPPED — parsed to 0 verses`);
      skippedBooks.push({ book, reason: "parsed to 0 verses" });
      continue;
    }

    const d1ByKey = new Map(d1Rows.map((r) => [`${r.chapter}:${r.verse}`, r]));
    const freshKeys = new Set(fresh.map((v) => `${v.chapter}:${v.verse}`));

    // Computed before we touch a single verse: if the fresh fetch is missing
    // verses D1 already has, that's the same truncated-fetch failure class as
    // the blob-sha gate above — a fetch/parse that appears to have lost
    // verses must not be treated as authoritative for the verses it DID find.
    const droppedFromD1 = [...d1ByKey.keys()].filter((k) => !freshKeys.has(k)).length;

    // Also computed before touching a verse: an upstream key with NO matching
    // D1 row. The dangerous shape here isn't "brand new verse" — it's a split
    // verse bridge: D1 holds verse 1 with verse_end=2 (a bridge) but upstream
    // now has separate verses 1 and 2. Verse 1's own UPDATE would clear
    // verse_end, and verse 2 would have no D1 row to update at all — an
    // INSERT would be needed, which this UPDATE-only, non-destructive script
    // deliberately never emits. droppedFromD1 alone can't see this (verse 1's
    // key is still present in D1). Reject the whole book instead: a
    // structural bridge change deserves a human, not an auto-generated UPDATE.
    const missingKeys = [...freshKeys].filter((k) => !d1ByKey.has(k));
    if (missingKeys.length > 0) {
      const shown =
        missingKeys.slice(0, 20).join(", ") +
        (missingKeys.length > 20 ? ` (+${missingKeys.length - 20} more)` : "");
      console.error(
        `  !! ${book}: REJECTED (fail-closed) — ${missingKeys.length} upstream verse key(s) have no matching ` +
          `D1 row (possible verse-bridge split or other structural change): ${shown}`,
      );
      skippedBooks.push({
        book,
        reason: `suppressed: ${missingKeys.length} upstream key(s) not in D1, possible bridge split: ${shown}`,
      });
      hadRejection = true;
      continue;
    }

    let changedCount = 0;
    const changedRefs = [];
    // Buffered per-book, not pushed straight to sqlLines/manifest/fullManifest:
    // if droppedFromD1 turns out nonzero we discard this book's UPDATEs
    // entirely instead of shipping a partial set generated from an
    // incomplete fetch.
    const bookSqlLines = [];
    const bookManifest = [];
    const bookFullManifest = [];

    for (const v of fresh) {
      const key = `${v.chapter}:${v.verse}`;
      // Guaranteed present: missingKeys.length === 0 was just checked above.
      const d1Row = d1ByKey.get(key);

      let d1Parsed;
      try {
        d1Parsed = JSON.parse(d1Row.content_json);
      } catch {
        // Unparseable D1 content is itself notable — treat as changed so a
        // human sees it, rather than silently leaving corrupt JSON in place.
        d1Parsed = null;
      }
      let freshParsed;
      try {
        freshParsed = JSON.parse(v.contentJson);
      } catch (e) {
        console.warn(`  ! ${book} ${key}: freshly-built content_json failed to parse: ${e?.message ?? e}`);
        continue;
      }

      const verseEndChanged = (d1Row.verse_end ?? null) !== (v.verseEnd ?? null);
      const contentChanged =
        d1Parsed === null || canonicalJSON(d1Parsed) !== canonicalJSON(freshParsed);

      if (!contentChanged && !verseEndChanged) continue;

      changedCount++;
      changedRefs.push(key);

      const rowKey = `${book}/${v.chapter}/${v.verse}/${bibleVersion}`;
      const prevVersion = d1Row.version;
      const newVersion = d1Row.version + 1;
      const payloadJson = JSON.stringify({ plain_text: v.plainText, content: v.contentJson });

      // Version-CAS'd: the WHERE clause also requires the row still be at
      // the version we observed it at, so a row edited between generation
      // and apply no-ops instead of getting silently overwritten. See the
      // expected-count comment block appended to the end of the file.
      bookSqlLines.push(
        `UPDATE verses SET content_json=${q(v.contentJson)}, plain_text=${q(v.plainText)}, verse_end=${q(v.verseEnd)}, version=version+1, updated_at=${GENERATED_UPDATED_AT} WHERE book=${q(book)} AND chapter=${q(v.chapter)} AND verse=${q(v.verse)} AND bible_version=${q(bibleVersion)} AND version=${q(prevVersion)};`,
      );
      // Same interleaved UPDATE + edit_log-INSERT-gated-on-changes()>0 shape
      // bookReimport.ts's reimportVersesForChapter uses (logEditStmt call
      // sites): the CAS above may lose the race, and changes()>0 makes the
      // audit row conditional on the immediately-preceding UPDATE actually
      // landing, instead of logging a phantom restorable version.
      bookSqlLines.push(
        `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, source) SELECT 'verse', ${q(rowKey)}, ${q(book)}, NULL, ${q(prevVersion)}, ${q(newVersion)}, 'update', ${q(payloadJson)}, ${q(`${bibleVersion.toLowerCase()}_refresh`)} WHERE changes() > 0;`,
      );
      bookManifest.push({
        book,
        chapter: v.chapter,
        verse: v.verse,
        ref: `${book} ${key}`,
        before: snippet(d1Row.plain_text),
        after: snippet(v.plainText),
        verseEndChanged,
        d1Version: d1Row.version,
      });
      bookFullManifest.push({
        book,
        chapter: v.chapter,
        verse: v.verse,
        ref: `${book} ${key}`,
        verseEndChanged,
        d1Version: d1Row.version,
        before: { plain_text: d1Row.plain_text, content_json: d1Row.content_json },
        after: { plain_text: v.plainText, content_json: v.contentJson },
      });
    }

    grandTotal += fresh.length;

    const pct = fresh.length > 0 ? changedCount / fresh.length : 0;
    const churnLine = pct > CHURN_THRESHOLD;
    if (churnLine) {
      churnFlags.push({ book, changed: changedCount, total: fresh.length, pct });
    }

    if (droppedFromD1 > 0) {
      console.error(
        `  !! ${book}: REJECTED (fail-closed) — ${droppedFromD1} verse(s) present in D1 are absent from the ` +
          `freshly parsed fetch; suppressing all ${changedCount} would-be UPDATE(s) for this book rather than ` +
          `emitting SQL generated from what may be a truncated/incomplete fetch.`,
      );
      skippedBooks.push({ book, reason: `suppressed: ${droppedFromD1} verse(s) in D1 missing from fresh fetch` });
      hadRejection = true;
    } else {
      grandChanged += changedCount;
      sqlLines.push(...bookSqlLines);
      manifest.push(...bookManifest);
      fullManifest.push(...bookFullManifest);
    }

    console.log(
      `  ${book}: ${fresh.length} verses, ${changedCount} changed` +
        (droppedFromD1 ? `, ${droppedFromD1} in D1 but absent upstream (UPDATEs suppressed, fail-closed)` : ""),
    );
    if (changedCount > 0) {
      console.log(`      sample changed refs: ${changedRefs.slice(0, 8).join(", ")}`);
    }
    if (churnLine) {
      console.log(
        `      !!! CHURN WARNING: ${(pct * 100).toFixed(1)}% of ${book} changed (> ${(CHURN_THRESHOLD * 100).toFixed(0)}%) — ` +
          `likely a normalization mismatch, not real ketiv-qere content. Investigate before ever applying this book's UPDATEs.`,
      );
    }
  }

  console.log("\n==== Summary ====");
  console.log(`Books processed: ${books.length - skippedBooks.length} / ${books.length}`);
  console.log(`Total verses examined:     ${grandTotal}`);
  console.log(`Total verses changed:      ${grandChanged}`);
  if (skippedBooks.length > 0) {
    console.log(`\nSkipped books (no SQL emitted for these):`);
    for (const s of skippedBooks) console.log(`  - ${s.book}: ${s.reason}`);
  }
  if (churnFlags.length > 0) {
    console.log(`\nChurn-flagged books (likely cosmetic/normalization mismatch, NOT real content changes):`);
    for (const c of churnFlags) {
      console.log(`  - ${c.book}: ${c.changed}/${c.total} changed (${(c.pct * 100).toFixed(1)}%)`);
    }
  }

  mkdirSync(outDir, { recursive: true });
  const sqlPath = resolve(outDir, "refresh-uhb.sql");
  const manifestPath = resolve(outDir, "refresh-uhb-manifest.json");
  const fullManifestPath = resolve(outDir, "refresh-uhb.sql.manifest.json");

  // Trailing comment block for whoever applies this file by hand: each
  // UPDATE above is version-gated (AND version=<observed>), so a row edited
  // between generation and apply no-ops instead of overwriting a newer edit
  // — and its paired edit_log INSERT is itself gated on that UPDATE actually
  // landing (WHERE changes() > 0), so a lost CAS logs nothing. On a fully
  // successful apply, `wrangler d1 execute --file` reports a changed row for
  // BOTH statements of every landed pair, so the total changed-row count it
  // reports is 2x the number of verses changed, not 1x — state that
  // combined total explicitly rather than the per-verse count, so an
  // applier isn't misled into expecting a number half of what a clean run
  // actually produces.
  sqlLines.push("");
  sqlLines.push(
    `-- Expected total changed-row count across the whole file: ${grandChanged * 2} ` +
      `(${grandChanged} verse(s) changed, each = 1 UPDATE + 1 conditional edit_log INSERT pair, both counted on success)`,
  );
  sqlLines.push("-- Each UPDATE above is version-CAS'd (AND version=<observed>). After applying this");
  sqlLines.push("-- file, verify the reported total changed-row count equals the expected total above.");
  sqlLines.push("-- If it's lower, one or more rows changed since this file was generated (their UPDATE");
  sqlLines.push("-- no-op'd rather than overwriting, and their edit_log INSERT logged nothing — each lost");
  sqlLines.push("-- pair costs 2 off the total, not 1) — regenerate against current prod D1 before re-applying rather");
  sqlLines.push("-- than assuming the shortfall is safe to ignore.");
  sqlLines.push(`-- Full before/after content_json + plain_text per changed verse (not just an 80-char`);
  sqlLines.push(`-- snippet) is in: ${fullManifestPath}`);

  writeFileSync(sqlPath, sqlLines.join("\n") + "\n", "utf8");
  writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        totalVersesExamined: grandTotal,
        totalChanged: grandChanged,
        skippedBooks,
        churnFlags,
        changes: manifest,
      },
      null,
      2,
    ),
    "utf8",
  );
  // Full-content companion to manifestPath above: manifestPath's before/after
  // are 80-char snippets (fine for a plain-text skim, blind to alignment- or
  // morphology-only content_json changes, and to anything past 80 chars).
  // This file carries the complete content_json + plain_text pair per
  // changed verse, for a real review before ever applying refresh-uhb.sql.
  writeFileSync(
    fullManifestPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        totalChanged: grandChanged,
        changes: fullManifest,
      },
      null,
      2,
    ),
    "utf8",
  );

  console.log(`\nWrote ${sqlPath} (${grandChanged} UPDATE + edit_log INSERT pairs)`);
  console.log(`Wrote ${manifestPath} (${manifest.length} manifest entries)`);
  console.log(`Wrote ${fullManifestPath} (${fullManifest.length} full before/after entries)`);
  console.log("\nDRY RUN ONLY — nothing was applied to prod. Review the files above before ever running them.");

  if (hadRejection) {
    console.error(
      "\nFAIL-CLOSED: one or more books were rejected (incomplete fetch, or D1 rows the fetch was missing) — see REJECTED lines above. Exiting nonzero.",
    );
  }
  return hadRejection;
}

if (import.meta.main) {
  main().then(
    (hadRejection) => {
      if (hadRejection) process.exitCode = 1;
    },
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
}
