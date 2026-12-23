// Tests for scripts/watchdog/sourceTextCheck.mjs (issue #1576). No D1, no
// network: the query and GET functions are fakes over inline USFM. Run by
// `npm run test:scripts`, or alone from the repo root:
//   node --experimental-strip-types --no-warnings scripts/watchdog/sourceTextCheck.test.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import { extractVersesForRange } from "../../api/src/importParsers.ts";
import { BOOKS_SQL, checkSourceText, sourceTextLines } from "./sourceTextCheck.mjs";

// Word lines copied from hbo_uhb 31-OBA.usfm and el-x-koine_ugnt 65-3JN.usfm.
const OBA = `\\id OBA unfoldingWord® Hebrew Bible
\\usfm 3.0
\\h Obadiah
\\mt Obadiah

\\c 1
\\p

\\v 1
\\w חֲז֖וֹן|lemma="חָזוֹן" strong="H2377" x-morph="He,Ncmsc"\\w*
\\w עֹֽבַדְיָ֑ה|lemma="עֹבַדְיָה" strong="H5662" x-morph="He,Np"\\w*
\\v 2
\\w כֹּֽה|lemma="כֹּה" strong="H3541" x-morph="He,D"\\w*־\\w אָמַר֩|lemma="אָמַר" strong="H0559" x-morph="He,Vqp3ms"\\w*
\\v 3
\\w שְׁמוּעָ֨ה|lemma="שְׁמוּעָה" strong="H8052" x-morph="He,Ncfsa"\\w*
`;
const JN3 = `\\id 3JN unfoldingWord® Greek New Testament
\\usfm 3.0
\\h 3 John

\\c 1
\\p
\\v 1
\\w ὁ|lemma="ὁ" strong="G35880" x-morph="Gr,EA,,,,NMS,"\\w*
`;

const blobSha = (s) => {
  const b = Buffer.from(s);
  return crypto.createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
};
const rowsOf = (usfm) =>
  extractVersesForRange(usfm, 1, 999).map((v) => ({ chapter: v.chapter, verse: v.verse, content_json: v.contentJson }));

// ours / door43: { BOOK: usfm }. `rows` overrides what the per-book SELECT
// returns; `body` overrides the bytes served for a file (its listed sha stays).
function world({ ours, door43, rows = {}, body = {}, treeFails = [] }) {
  const file = { OBA: ["hbo_uhb", "31-OBA.usfm"], "3JN": ["el-x-koine_ugnt", "65-3JN.usfm"] };
  return {
    query: async (sql) => {
      if (sql === BOOKS_SQL) {
        return Object.entries(ours).map(([book, u]) => {
          const n = u ? rowsOf(u).length : 0;
          return { book, uhb: book === "3JN" ? 0 : n, ugnt: book === "3JN" ? n : 0 };
        });
      }
      const book = sql.match(/book = '(\w+)'/)[1];
      assert.match(sql, book === "3JN" ? /'UGNT'/ : /'UHB'/);
      if (rows[book] instanceof Error) throw rows[book];
      return rows[book] ?? rowsOf(ours[book]);
    },
    get: async (url) => {
      const repo = url.includes("hbo_uhb") ? "hbo_uhb" : "el-x-koine_ugnt";
      if (url.includes("/git/trees/")) {
        if (treeFails.includes(repo)) throw new Error("Door43 HTTP 502");
        const tree = Object.entries(door43)
          .filter(([b]) => file[b][0] === repo)
          .map(([b, u]) => ({ path: file[b][1], sha: blobSha(u) }));
        return Buffer.from(JSON.stringify({ tree }));
      }
      const book = Object.keys(door43).find((b) => url.endsWith(blobSha(door43[b])));
      if (body[book] instanceof Error) throw body[book];
      return Buffer.from(body[book] ?? door43[book]);
    },
  };
}
const both = { OBA, "3JN": JN3 };
const text = (r) => sourceTextLines(r).join("\n");

test("identical copies are one quiet line", async () => {
  const r = await checkSourceText(world({ ours: both, door43: both }));
  assert.deepEqual([r.matching, r.differing, r.notChecked], [["3JN", "OBA"], [], []]);
  assert.deepEqual(sourceTextLines(r), ["- Source text (UHB/UGNT) against Door43: 2 books checked, all match"]);
});

for (const [what, from, to] of [
  ["text", "\\w כֹּֽה|", "\\w כֹּה|"],
  ["strong", "H3541", "H3542"],
  ["lemma", 'lemma="כֹּה"', 'lemma="כה"'],
  ["morph", '"He,D"', '"He,Tm"'],
]) {
  test(`one word's changed ${what} names the book and verse`, async () => {
    assert.ok(OBA.includes(from));
    const r = await checkSourceText(world({ ours: both, door43: { ...both, OBA: OBA.replace(from, to) } }));
    assert.deepEqual(r.differing, [{ book: "OBA", version: "UHB", count: 1, verses: [{ ref: "1:2", how: "words" }] }]);
    assert.deepEqual([r.matching, r.notChecked], [["3JN"], []]);
    assert.match(text(r), /OUT OF DATE in 1 of 2 books/);
    assert.match(text(r), /needs approval.*refresh-uhb\.mjs/);
    assert.match(text(r), /OBA UHB: 1 verse\(s\) differ: 1:2$/m);
  });
}

test("a changed Greek word is named as UGNT", async () => {
  const r = await checkSourceText(world({ ours: both, door43: { ...both, "3JN": JN3.replace("G35880", "G35881") } }));
  assert.match(text(r), /3JN UGNT: 1 verse\(s\) differ: 1:1$/m);
});

test("a verse on one side only is named, in either direction", async () => {
  const short = OBA.slice(0, OBA.indexOf("\\v 3"));
  const missingHere = await checkSourceText(world({ ours: { OBA: short }, door43: { OBA } }));
  assert.match(text(missingHere), /OBA UHB: 1 verse\(s\) differ: 1:3 not in our copy$/m);
  const missingThere = await checkSourceText(world({ ours: { OBA }, door43: { OBA: short } }));
  assert.match(text(missingThere), /OBA UHB: 1 verse\(s\) differ: 1:3 not on Door43$/m);
});

test("many differing verses: the count is whole, the list is short", async () => {
  const verses = Array.from({ length: 12 }, (_, i) => `\\v ${i + 1}\n\\w ὁ|strong="G35880"\\w*\n`).join("");
  const usfm = `\\id OBA\n\\c 1\n\\p\n${verses}`;
  const r = await checkSourceText(world({ ours: { OBA: usfm }, door43: { OBA: usfm.replaceAll("G35880", "G1") } }));
  assert.match(text(r), /OBA UHB: 12 verse\(s\) differ: 1:1, 1:2, 1:3, 1:4, 1:5, and 7 more$/m);
});

// Each of these must be "not checked": never matching, never differing.
const changed = OBA.replace("H3541", "H3542");
for (const [what, w] of [
  ["the Door43 file fails to download", { body: { OBA: new Error("Door43 HTTP 502") } }],
  ["the Door43 file is cut off", { body: { OBA: OBA.slice(0, -120) } }],
  ["the Door43 file is empty", { body: { OBA: "" } }],
  ["the Door43 file list fails", { treeFails: ["hbo_uhb"] }],
  ["the file is not on Door43", { door43: { "3JN": JN3 } }],
  ["the Door43 file has no verses", { door43: { ...both, OBA: "<html>sign in</html>" } }],
  ["our rows fail to load", { rows: { OBA: new Error("D1 reset") }, door43: { ...both, OBA: changed } }],
  ["our rows come back short", { rows: { OBA: rowsOf(OBA).slice(1) } }],
  ["one of our rows is unreadable", { rows: { OBA: rowsOf(OBA).map((r, i) => (i ? r : { ...r, content_json: "{" })) } }],
  ["we hold no source rows for a loaded book", { ours: { ...both, OBA: null } }],
]) {
  test(`not checked: ${what}`, async () => {
    const r = await checkSourceText(world({ ours: both, door43: both, ...w }));
    assert.deepEqual(r.notChecked.map((u) => u.book), ["OBA"]);
    assert.deepEqual([r.matching, r.differing], [["3JN"], []]);
    assert.match(text(r), /1 books checked, none differ, but \*\*1 NOT CHECKED\*\*/);
    assert.match(text(r), /NOT CHECKED: OBA: \S/);
    assert.doesNotMatch(text(r), /all match/);
  });
}

test("books past the time budget are not checked", async () => {
  const w = world({ ours: both, door43: both });
  const never = (_url, signal) => new Promise((_, no) => signal.addEventListener("abort", () => no(signal.reason)));
  const alive = setTimeout(() => {}, 5000); // AbortSignal.timeout does not hold the process open
  const r = await checkSourceText({ ...w, get: never, budgetMs: 30 });
  clearTimeout(alive);
  assert.deepEqual(r.notChecked.map((u) => u.book), ["3JN", "OBA"]);
  assert.match(text(r), /NOT CHECKED: 3JN, OBA: time budget/);
});

test("no loaded books, or an unreadable book list, throws; a failed check prints unknown", async () => {
  await assert.rejects(checkSourceText(world({ ours: {}, door43: {} })), /no loaded books/);
  await assert.rejects(checkSourceText({ query: async () => { throw new Error("D1 down"); } }), /D1 down/);
  assert.match(text(null), /unknown \(check failed\)/);
});
