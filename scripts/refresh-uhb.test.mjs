// Tests for scripts/refresh-uhb.mjs (issue #1578). No production D1, no
// network: the query function and global fetch are fakes over inline USFM, and
// the generated SQL runs on an in-memory SQLite built from api/migrations. Run
// by `npm run test:scripts`, or alone from the repo root:
//   node --experimental-strip-types --no-warnings scripts/refresh-uhb.test.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { extractVersesForRange } from "../api/src/importParsers.ts";
import { main } from "./refresh-uhb.mjs";

const migrations = resolve(import.meta.dirname, "../api/migrations");

// Padded past the script's minimum file size.
const usfm = (book, words) =>
  `\\id ${book} ${"unfoldingWord ".repeat(50)}\n\\c 1\n\\p\n` + words.map((w, i) => `\\v ${i + 1}\n${w}\n`).join("");
const he = (text, strong) => `\\w ${text}|lemma="${text}" strong="${strong}" x-morph="He,Np"\\w*`;
const gr = (text, strong) => `\\w ${text}|lemma="${text}" strong="${strong}" x-morph="Gr,EA,,,,NMS,"\\w*`;
// The parser adds a verse 0 to each book, so these are 4 and 3 rows.
const OBA = usfm("OBA", [he("חֲזוֹן", "H2377"), he("כֹּה", "H3541"), he("שְׁמוּעָה", "H8052")]);
const JN3 = usfm("3JN", [gr("ὁ", "G35880"), gr("ἀγαπητέ", "G00270")]);

const FILES = { OBA: ["hbo_uhb", "31-OBA.usfm", "UHB"], "3JN": ["el-x-koine_ugnt", "65-3JN.usfm", "UGNT"] };
const blobSha = (s) => {
  const b = Buffer.from(s);
  return crypto.createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
};

// Our rows, in a database with the real schema.
function database(ours) {
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync(migrations).sort()) if (f.endsWith(".sql")) db.exec(readFileSync(join(migrations, f), "utf8"));
  const insert = db.prepare(
    `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text, version, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 4, 1)`,
  );
  for (const [book, text] of Object.entries(ours))
    for (const v of extractVersesForRange(text, 1, 999))
      insert.run(book, v.chapter, v.verse, v.verseEnd ?? null, FILES[book][2], v.contentJson, v.plainText);
  return db;
}

// Door43 as it answers Node: no Content-Length, because the body is gzipped.
// `served` overrides the bytes sent for a book (null: the download fails); its
// listed sha stays.
function door43(files, served = {}) {
  return async (url) => {
    url = String(url);
    const repo = url.split("/unfoldingWord/")[1].split("/")[0];
    const books = Object.keys(files).filter((b) => FILES[b][0] === repo);
    if (url.includes("/git/trees/")) {
      return new Response(JSON.stringify({ tree: books.map((b) => ({ path: FILES[b][1], sha: blobSha(files[b]) })) }));
    }
    const book = books.find((b) => url.endsWith(blobSha(files[b])) || url.endsWith(`/raw/branch/master/${FILES[b][1]}`));
    if (!book) return new Response("not found", { status: 404 });
    if (served[book] === null) return new Response("", { status: 502 });
    return new Response(served[book] ?? files[book]);
  };
}

async function run({ db, files, served }) {
  const outDir = mkdtempSync(join(tmpdir(), "refresh-uhb-"));
  const real = { fetch: globalThis.fetch, log: console.log, warn: console.warn, error: console.error };
  globalThis.fetch = door43(files, served);
  console.log = console.warn = console.error = () => {};
  try {
    const rejected = await main({ query: async (sql) => db.prepare(sql).all(), outDir });
    return {
      rejected,
      sql: readFileSync(join(outDir, "refresh-uhb.sql"), "utf8"),
      manifest: JSON.parse(readFileSync(join(outDir, "refresh-uhb-manifest.json"), "utf8")),
    };
  } finally {
    globalThis.fetch = real.fetch;
    Object.assign(console, { log: real.log, warn: real.warn, error: real.error });
    rmSync(outDir, { recursive: true });
  }
}
const statements = (sql) => sql.split("\n").filter((l) => l && !l.startsWith("--"));

test("a complete file without Content-Length is accepted", async () => {
  const r = await run({ db: database({ OBA }), files: { OBA } });
  assert.deepEqual([r.rejected, r.manifest.skippedBooks], [false, []]);
  assert.deepEqual([r.manifest.totalVersesExamined, r.manifest.totalChanged, statements(r.sql)], [4, 0, []]);
});

test("a file cut short inside its last verse is rejected, with no SQL", async () => {
  // Every verse is still there, so only the byte check can catch it.
  const cut = OBA.slice(0, OBA.indexOf(' x-morph="He,Np"', OBA.indexOf("\\v 3")));
  assert.equal(extractVersesForRange(cut, 1, 999).length, extractVersesForRange(OBA, 1, 999).length);
  const r = await run({ db: database({ OBA }), files: { OBA }, served: { OBA: cut } });
  assert.equal(r.rejected, true);
  assert.match(r.manifest.skippedBooks[0].reason, /incomplete/);
  assert.deepEqual(statements(r.sql), []);
});

test("a failed download is rejected, and the other books still go through", async () => {
  const r = await run({ db: database({ OBA, "3JN": JN3 }), files: { "3JN": JN3.replace("G00270", "G00271"), OBA }, served: { OBA: null } });
  assert.deepEqual([r.rejected, r.manifest.totalChanged], [true, 1]);
  assert.deepEqual(r.manifest.skippedBooks.map((s) => s.book), ["OBA"]);
  assert.match(r.manifest.skippedBooks[0].reason, /HTTP 502/);
});

for (const [book, version, full, from, to] of [
  ["OBA", "UHB", OBA, "H3541", "H3542"],
  ["3JN", "UGNT", JN3, "G00270", "G00271"],
]) {
  test(`${book}: a changed word is written to the ${version} row, once, only at the version read`, async () => {
    const db = database({ OBA, "3JN": JN3 });
    const files = { OBA, "3JN": JN3, [book]: full.replace(from, to) };
    const r = await run({ db, files });
    assert.deepEqual([r.rejected, r.manifest.totalVersesExamined, r.manifest.totalChanged], [false, 7, 1]);
    assert.equal(statements(r.sql).length, 2);

    const row = () => ({ ...db.prepare(`SELECT version, content_json FROM verses WHERE book = ? AND verse = 2`).get(book) });
    const others = () => db.prepare(`SELECT * FROM verses WHERE NOT (book = ? AND verse = 2) ORDER BY book, verse`).all(book);
    const log = () => db.prepare(`SELECT * FROM edit_log`).all();

    // Someone else's write after the read: nothing lands, nothing is logged.
    db.exec(`UPDATE verses SET version = 5 WHERE book = '${book}' AND verse = 2`);
    const [raced, before] = [row(), others()];
    db.exec(r.sql);
    assert.deepEqual([row(), log()], [raced, []]);

    db.exec(`UPDATE verses SET version = 4 WHERE book = '${book}' AND verse = 2`);
    db.exec(r.sql);
    db.exec(r.sql); // a second apply changes nothing
    const fresh = extractVersesForRange(files[book], 1, 999).find((v) => v.verse === 2);
    assert.deepEqual(row(), { version: 5, content_json: fresh.contentJson });
    assert.deepEqual(others(), before);
    assert.equal(log().length, 1);
    const { row_key, prev_version, new_version, source, payload_json } = log()[0];
    assert.deepEqual(
      [row_key, prev_version, new_version, source],
      [`${book}/1/2/${version}`, 4, 5, `${version.toLowerCase()}_refresh`],
    );
    assert.equal(JSON.parse(payload_json).content, fresh.contentJson);

    const again = await run({ db, files });
    assert.equal(again.manifest.totalChanged, 0);
  });
}

for (const [book, full] of [["OBA", OBA], ["3JN", JN3]]) {
  // Verse 1 also differs, so an accepted book would emit SQL.
  const shorter = full.slice(0, full.lastIndexOf("\\v ")).replace(/strong="(.)/, 'strong="$19');
  for (const [what, ours, theirs] of [
    ["in our copy", full, shorter],
    ["on Door43", shorter, full],
  ]) {
    test(`${book}: a verse only ${what} rejects the book, with no SQL`, async () => {
      const r = await run({ db: database({ [book]: ours }), files: { [book]: theirs } });
      assert.equal(r.rejected, true);
      assert.match(r.manifest.skippedBooks[0].reason, /suppressed: 1 /);
      assert.deepEqual(statements(r.sql), []);
    });
  }
}
