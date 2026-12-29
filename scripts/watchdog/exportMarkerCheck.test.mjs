// Tests for scripts/watchdog/exportMarkerCheck.mjs (issue #1602). No D1, no
// network: the Door43 reads are fakes. Run by `npm run test:scripts`, or alone
// from the repo root:
//   node --experimental-strip-types --no-warnings scripts/watchdog/exportMarkerCheck.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { checkExportMarkers, compareMarkers, exportMarkerLines } from "./exportMarkerCheck.mjs";

// Door43's en_ult 25-LAM.usfm before and after our PR #7192 (2026-12-29), cut
// to 3:45-46 and 4:16-17.
const fixture = (side) => fs.readFileSync(new URL(`./fixtures/lam-ult-7192-${side}.usfm.txt`, import.meta.url), "utf8");
const BEFORE = fixture("before");
const AFTER = fixture("after");
const lost = (a, b) => compareMarkers(a, b).lost.map((d) => `${d.ref} ${d.marker} ${d.before}->${d.after}`);
const moved = (a, b) => compareMarkers(a, b).moved.map((d) => `${d.ref} ${d.marker} to ${d.to}`);

test("the 2026-12-29 LAM export: both lost acrostic headings are named, nothing else", () => {
  assert.deepEqual(compareMarkers(BEFORE, AFTER), {
    lost: [
      { ref: "3:45", marker: "\\qa", before: 1, after: 0 },
      { ref: "4:16", marker: "\\qa", before: 1, after: 0 },
    ],
    moved: [],
  });
  assert.deepEqual(compareMarkers(BEFORE, BEFORE), { lost: [], moved: [] });
  assert.deepEqual(compareMarkers(AFTER, BEFORE), { lost: [], moved: [] }); // gains are not drops
});

test("each watched marker is counted by its own name only", () => {
  const usfm = (body) => `\\c 1\n\\p\n\\v 1 a ${body}\n\\v 2 b\n`;
  for (const [body, marker] of [
    ["\\qa ALEPH", "\\qa"], ["\\d A psalm", "\\d"], ["\\s Title", "\\s"], ["\\s1 Title", "\\s"], ["\\sp Job", "\\sp"],
    ["\\r (Ps 1)", "\\r"], ["\\ms1 Book One", "\\ms"], ["\\f + \\ft note \\fqa word\\f*", "\\f"],
  ]) {
    assert.deepEqual(lost(usfm(body), usfm("")), [`1:1 ${marker} 1->0`], body);
  }
  for (const body of ["\\q1", "\\q2", "\\qs Selah\\qs*", "\\p", "\\b", "\\ts\\*", "\\s5", "\\zaln-s |x-strong=\"H1\"\\*x\\zaln-e\\*", "\\rq x\\rq*", "\\sr x"]) {
    assert.deepEqual(lost(usfm(body), usfm("")), [], body);
  }
  assert.deepEqual(lost(usfm("\\s1 Title"), usfm("\\s2 Title")), []); // a level change keeps the heading
  assert.deepEqual(lost(usfm("\\f + \\ft a\\f* \\f + \\ft b\\f*"), usfm("\\f + \\ft a\\f*")), ["1:1 \\f 2->1"]);
});

test("headings at a chapter's front and before chapter 1", () => {
  assert.deepEqual(lost("\\c 3\n\\d A psalm\n\\v 1 a\n", "\\c 3\n\\v 1 a\n"), ["3:front \\d 1->0"]);
  assert.deepEqual(lost("\\ms Book\n\\c 1\n\\v 1 a\n", "\\c 1\n\\v 1 a\n"), ["front \\ms 1->0"]);
});

test("a heading that moved to the neighbouring verse is moved, not lost", () => {
  const a = "\\c 1\n\\v 1 a\n\\s1 T\n\\v 2 b\n\\v 3 c\n\\c 2\n\\v 1 d\n";
  assert.deepEqual(moved(a, "\\c 1\n\\v 1 a\n\\v 2 b\n\\s1 T\n\\v 3 c\n\\c 2\n\\v 1 d\n"), ["1:1 \\s to 1:2"]);
  assert.deepEqual(lost(a, "\\c 1\n\\v 1 a\n\\v 2 b\n\\s1 T\n\\v 3 c\n\\c 2\n\\v 1 d\n"), []);
  // Two verses away, or another marker gained next door, is still a loss.
  assert.deepEqual(lost(a, "\\c 1\n\\v 1 a\n\\v 2 b\n\\v 3 c\n\\s1 T\n\\c 2\n\\v 1 d\n"), ["1:1 \\s 1->0"]);
  assert.deepEqual(lost(a, "\\c 1\n\\v 1 a\n\\v 2 b\n\\qa T\n\\v 3 c\n\\c 2\n\\v 1 d\n"), ["1:1 \\s 1->0"]);
  // Over a chapter line, and into a verse bridge.
  assert.deepEqual(moved("\\c 1\n\\v 1 a\n\\s T\n\\c 2\n\\v 1 b\n", "\\c 1\n\\v 1 a\n\\c 2\n\\s T\n\\v 1 b\n"), ["1:1 \\s to 2:front"]);
  assert.deepEqual(
    moved("\\c 1\n\\v 1 a\n\\v 2 b\n\\v 3 c\\f + \\ft n\\f*\n", "\\c 1\n\\v 1-3 a b c\\f + \\ft n\\f*\n"),
    ["1:3 \\f to 1:1-3"],
  );
  // One gain accounts for one drop only.
  const two = "\\c 1\n\\v 1 a\\f + \\ft x\\f*\n\\v 2 b\n\\v 3 c\\f + \\ft y\\f*\n";
  const one = "\\c 1\n\\v 1 a\n\\v 2 b\\f + \\ft x\\f*\n\\v 3 c\n";
  assert.deepEqual([moved(two, one), lost(two, one)], [["1:1 \\f to 1:2"], ["1:3 \\f 1->0"]]);
});

test("a file with no verses, or one that stops early, is refused rather than compared", () => {
  assert.throws(() => compareMarkers("", AFTER), /no verses/);
  assert.throws(() => compareMarkers(BEFORE, "<html>"), /no verses/);
  assert.throws(() => compareMarkers(BEFORE.slice(0, BEFORE.indexOf("\\c 4")), AFTER), /end at different verses \(3:46, 4:17\)/);
});

const sha = (c) => c.repeat(40);
const row = (over = {}, book = "LAM", resource = "ult") => ({
  book, resource, details_json: JSON.stringify({ dcsChanged: true, prNumber: 7192, ...over }),
});
const commit = (id, subject, parents) => ({ sha: sha(id), commit: { message: subject }, parents: parents.map((p) => ({ sha: sha(p) })) });
const MERGE = commit("a", "bible-editor: LAM ult → master (#7192)\n\nCo-authored-by: x", ["b"]);
// `files`: sha letter -> text. A sha it lacks throws, so a wrong "before" fails.
const door43 = (commits, files = { a: AFTER, b: BEFORE }) => ({
  commits: () => commits,
  fileAt: (_repo, _path, s) => {
    if (files[s[0]] == null) throw new Error(`Door43 has no ${s}`);
    return { text: files[s[0]], blobSha: `blob-${files[s[0]].length}` };
  },
});
const text = (r) => exportMarkerLines(r).join("\n");

test("the merge is compared with its first parent, not with the next commit in the file's history", () => {
  // The next listed commit is a side-branch commit that never was master.
  const r = checkExportMarkers([row()], door43([commit("d", "Later human edit", ["a"]), MERGE, commit("c", "Side branch", ["e"])]));
  assert.equal(r[0].status, "checked");
  assert.deepEqual([r[0].mergeSha, r[0].beforeSha], [sha("a"), sha("b")]);
  assert.deepEqual(r[0].lost.map((d) => d.ref), ["3:45", "4:16"]);
  assert.match(text(r), /CHECK THIS/);
  assert.match(text(r), /LAM ULT \(PR #7192\): 3:45 \\qa 1->0; 4:16 \\qa 1->0/);
});

test("anything that stops the comparison reads as not checked, never as clean", () => {
  const cases = [
    [row({ prNumber: null, prReason: "error" }), door43([MERGE]), /no pull request number/],
    [{ ...row(), details_json: null }, door43([MERGE]), /no pull request number/],
    [{ ...row(), details_json: "{" }, door43([MERGE]), /JSON/],
    [row(), door43([commit("c", "bible-editor: LAM ult → master (#719)", ["b"])]), /PR #7192 not found/],
    [row(), door43([commit("c", 'Revert "bible-editor: LAM ult → master (#7192)"', ["b"])]), /PR #7192 not found/],
    [row(), door43([{ ...MERGE, parents: [] }]), /no parent/],
    [row(), door43([MERGE], { a: AFTER }), /Door43 has no b/],
    [row(), door43([MERGE], { a: AFTER, b: AFTER }), /same file/],
    [row(), { ...door43([]), commits: () => { throw new Error("HTTP 502"); } }, /HTTP 502/],
  ];
  for (const [r, io, reason] of cases) {
    const out = checkExportMarkers([r], io);
    assert.equal(out[0].status, "not_checked", String(reason));
    assert.match(out[0].reason, reason);
    assert.match(text(out), /\*\*1 NOT CHECKED\*\*, so not a clean result/);
    assert.match(text(out), reason);
  }
});

test("one failing export does not hide the others", () => {
  const r = checkExportMarkers([row({ prNumber: null }, "JER"), row()], door43([MERGE]));
  assert.deepEqual(r.map((x) => x.status), ["not_checked", "checked"]);
  assert.match(text(r), /3:45/);
  assert.match(text(r), /JER ULT.*no pull request number/);
});

test("an export with no Door43 change is not an error, and a clean night says so", () => {
  const same = checkExportMarkers([row({ dcsChanged: false, prNumber: null })], door43([]));
  assert.equal(same[0].status, "unchanged");
  assert.doesNotMatch(text(same), /NOT CHECKED|CHECK THIS/);
  const clean = checkExportMarkers([row()], door43([MERGE], { a: BEFORE, b: AFTER }));
  assert.match(text(clean), /1 export\(s\) checked, none$/);
  assert.match(text([]), /no ULT\/UST exports recorded/);
  assert.match(text(null), /unknown \(check failed\)/);
});
