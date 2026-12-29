// Tests for scripts/watchdog/exportMarkerCheck.mjs (issues #1602, #1603). No D1, no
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

test("a different note or heading next door is a loss, not a move", () => {
  const usfm = (one, two) => `\\c 1\n\\v 1 a${one}\n\\v 2 b${two}\n\\v 3 c\n`;
  const old = "\\f + \\ft Old \\fqa note\\fqa*.\\f*";
  const other = "\\f + \\ft Another\\f*";
  assert.deepEqual(lost(usfm(old, ""), usfm("", other)), ["1:1 \\f 1->0"]);
  assert.deepEqual(moved(usfm(old, ""), usfm("", other)), []);
  // Two notes in the verse: the one that left is the one looked for next door.
  assert.deepEqual(moved(usfm(old + other, ""), usfm(other, old)), ["1:1 \\f to 1:2"]);
  assert.deepEqual(lost(usfm(old + other, ""), usfm(old, old)), ["1:1 \\f 2->1"]);
  // A word-marked heading matches on its words, whatever its attributes or line breaks.
  const qa = (w, n) => `\n\\qa \\w ${w}|x-occurrence="${n}" x-occurrences="${n}"\\w*`;
  assert.deepEqual(moved(usfm(qa("AYIN", 1), ""), usfm("", qa("AYIN", 2))), ["1:1 \\qa to 1:2"]);
  assert.deepEqual(lost(usfm(qa("AYIN", 1), ""), usfm("", qa("PE", 1))), ["1:1 \\qa 1->0"]);
  const d = (sep) => `\n\\d \\w A|x-occurrence="1"\\w*${sep}\\w psalm|x-occurrence="1"\\w*\n\\q1`;
  assert.deepEqual(moved(usfm(d("\n"), ""), usfm("", d(" "))), ["1:1 \\d to 1:2"]);
  assert.deepEqual(lost(usfm(d("\n"), ""), usfm("", "\n\\d \\w A\\w*\n\\w song\\w*")), ["1:1 \\d 1->0"]);
});

test("an absurd verse bridge is refused", () => {
  const bad = "\\c 1\n\\v 5-60000000 a\n";
  assert.throws(() => compareMarkers(bad, bad), /1:5-60000000 .*typo/);
});

test("a file with no verses, or one that stops early, is refused rather than compared", () => {
  assert.throws(() => compareMarkers("", AFTER), /no verses/);
  assert.throws(() => compareMarkers(BEFORE, "<html>"), /no verses/);
  assert.throws(() => compareMarkers(BEFORE.slice(0, BEFORE.indexOf("\\c 4")), AFTER), /end at different verses \(3:46, 4:17\)/);
});

const sha = (c) => c.repeat(40);
const commit = (id, subject, parents, created = "2026-12-29T05:46:55Z") => ({
  sha: sha(id), created, commit: { message: subject }, parents: parents.map((p) => ({ sha: sha(p) })),
});
const MERGE = commit("a", "bible-editor: LAM ult → master (#7192)\n\nCo-authored-by: x", ["b"]);
const OLD = commit("0", "Older human edit", ["1"], "2026-12-20T00:00:00Z");
// `pages`: en_ult's master, newest first, one array per page; en_ust has only an
// old commit. `files`: sha letter -> text. A sha it lacks throws, so a wrong
// "before" fails.
const door43 = (pages, files = { a: AFTER, b: BEFORE }) => ({
  commits: (repo, page) => (repo === "en_ult" ? pages[page - 1] : page === 1 ? [OLD] : null) ?? [],
  fileAt: (_repo, _path, s) => {
    if (files[s[0]] == null) throw new Error(`Door43 has no ${s}`);
    return { text: files[s[0]], blobSha: `blob of ${files[s[0]]}` };
  },
});
const NOW = Date.parse("2026-12-31T08:17:00Z"); // every window in these tests is closed
const check = (io, opts, day = "2026-12-29") => checkExportMarkers(day, io, { now: () => NOW, ...opts });
const text = (r) => exportMarkerLines(r).join("\n");

test("the merge is compared with its first parent, not with the next commit in the list", () => {
  // The next listed commit is a side-branch commit that never was master.
  const r = check(door43([[commit("d", "Later human edit", ["a"]), MERGE, commit("c", "Side branch", ["e"]), OLD]]));
  assert.equal(r.length, 1);
  assert.deepEqual([r[0].status, r[0].prNumber, r[0].mergeSha, r[0].beforeSha], ["checked", 7192, sha("a"), sha("b")]);
  assert.deepEqual(r[0].lost.map((d) => d.ref), ["3:45", "4:16"]);
  assert.match(text(r), /CHECK THIS/);
  assert.match(text(r), /LAM ULT \(PR #7192\): 3:45 \\qa 1->0; 4:16 \\qa 1->0/);
});

test("our export merges are recognised by subject, whichever run sent them and however they were merged", () => {
  for (const [subject, parents] of [
    ["bible-editor: LAM ult → master (review requested) (#7192)", ["b"]], // a lock push staged for review
    ["Merge pull request 'bible-editor: LAM ult → master' (#7192) from LAM-be-x into master", ["b", "c"]],
  ]) {
    const r = check(door43([[commit("a", subject, parents), OLD]]));
    assert.deepEqual(r.map((x) => [x.book, x.resource, x.prNumber, x.lost?.length]), [["LAM", "ult", 7192, 2]], subject);
  }
  for (const subject of [
    'Revert "bible-editor: LAM ult → master (#7192)"',
    "bible-editor export: LAM ult → LAM-be-x (export-1)",
    "Merge auto-x-LAM into master by x (#7193)",
  ]) {
    assert.deepEqual(check(door43([[commit("a", subject, ["b"]), OLD]])), [], subject);
  }
});

test("every merge falls in exactly one watchdog day, the day it landed", () => {
  const times = [
    "2026-12-28T06:59:59Z",
    "2026-12-28T07:00:00Z",
    "2026-12-28T19:37:46Z", // a daytime export
    "2026-12-29T01:46:55-05:00", // 06:46:55 UTC
    "2026-12-29T07:00:00Z",
  ];
  const list = times.map((t, i) => commit("abcde"[i], `bible-editor: LAM ult → master (#${i + 1})`, ["0"], t)).reverse();
  const io = door43([[...list, OLD]], { 0: BEFORE, a: AFTER, b: AFTER, c: AFTER, d: AFTER, e: AFTER });
  const days = ["2026-12-28", "2026-12-29", "2026-12-30"].map((d) => check(io, {}, d).map((r) => r.prNumber));
  assert.deepEqual(days, [[1], [4, 3, 2], [5]]); // the newest first
  assert.throws(() => check(io, {}, "2026-13-45"), /not a date/);
});

test("the walk goes on until a whole page is older than the window, and lists a merge once", () => {
  const asked = [];
  const walk = (pages) => {
    const io = door43(pages);
    asked.length = 0;
    return check({ ...io, commits: (repo, page) => (repo === "en_ult" && asked.push(page), io.commits(repo, page)) });
  };
  // An old side-branch commit first; the merge again after a commit landed between two reads.
  assert.deepEqual(walk([[OLD, MERGE], [MERGE, OLD], [OLD], [MERGE]]).map((r) => r.prNumber), [7192]);
  assert.deepEqual(asked, [1, 2, 3]);
  // The list ends: complete once something older was seen, a problem before that.
  assert.deepEqual(walk([[MERGE, OLD]]).map((r) => r.status), ["checked"]);
  const early = walk([[MERGE]]);
  assert.deepEqual(early.map((r) => r.status), ["checked", "incomplete"]);
  assert.match(text(early), /NOT CHECKED: the list of en_ult exports may be incomplete: Door43 listed no commits on page 2/);
});

test("a walk that does not reach the start of the window is not checked, and keeps what it found", () => {
  const io = door43([]);
  const endless = { ...io, commits: (repo, page) => (repo === "en_ult" ? [MERGE] : io.commits(repo, page)) };
  const r = check(endless);
  assert.deepEqual(r.map((x) => x.status), ["checked", "incomplete"]);
  assert.match(text(r), /1 export\(s\) checked, .*\. Also \*\*the list of exports may be incomplete\*\*, so not a clean result/);
  assert.match(text(r), /NOT CHECKED: the list of en_ult exports may be incomplete: 40 pages of commits did not reach 2026-12-28T07:00/);
  assert.match(text(r), /3:45/);
});

test("a failed walk of one repo does not hide the other", () => {
  const io = door43([[MERGE, OLD]]);
  for (const [commits, reason] of [
    [() => { throw new Error("HTTP 502"); }, /HTTP 502/],
    [() => [], /no commits/],
    [() => [{ ...OLD, created: undefined }], /no readable date/],
  ]) {
    const r = check({ ...io, commits: (repo, page) => (repo === "en_ust" ? commits() : io.commits(repo, page)) });
    assert.deepEqual(r.map((x) => x.status), ["checked", "incomplete"]);
    assert.match(text(r), /NOT CHECKED: the list of en_ust exports may be incomplete: /);
    assert.match(text(r), reason);
    assert.match(text(r), /3:45/);
  }
});

test("anything that stops the comparison reads as not checked, never as clean", () => {
  const cases = [
    [door43([[MERGE, OLD]], { a: AFTER, b: BEFORE + "\\v 18-999 x" }), /4:18-999/],
    [door43([[{ ...MERGE, parents: [] }, OLD]]), /no parent/],
    [door43([[MERGE, OLD]], { a: AFTER }), /Door43 has no b/],
    [door43([[MERGE, OLD]], { a: AFTER, b: AFTER }), /same file/],
    [door43([[commit("a", "bible-editor: XXX ult → master (#7192)", ["b"]), OLD]]), /no Door43 file/],
  ];
  for (const [io, reason] of cases) {
    const out = check(io);
    assert.deepEqual(out.map((r) => r.status), ["not_checked"], String(reason));
    assert.match(out[0].reason, reason);
    assert.match(text(out), /\*\*1 NOT CHECKED\*\*, so not a clean result/);
    assert.match(text(out), reason);
  }
});

test("nothing checked never reads as none", () => {
  const down = check({ ...door43([]), commits: () => { throw new Error("HTTP 502"); } });
  assert.match(text(down), /UTC: 0 export\(s\) checked, but \*\*the list of exports may be incomplete\*\*, so not a clean result\n/);
  const both = check({ ...door43([[MERGE]], {}) });
  assert.match(text(both), /UTC: 0 export\(s\) checked, but \*\*1 NOT CHECKED, and the list of exports may be incomplete\*\*, so not a clean result\n/);
  assert.doesNotMatch(text(down) + text(both), /none/);
});

test("a window that has not closed yet says so", () => {
  const at = (iso) => check(door43([[OLD]]), { now: () => Date.parse(iso) });
  assert.match(text(at("2026-12-29T06:59:59Z")), /NOT CHECKED: the window is still open until 2026-12-29T07:00:00.000Z/);
  assert.doesNotMatch(text(at("2026-12-29T06:59:59Z")), /none/);
  assert.match(text(at("2026-12-29T07:00:00Z")), /none merged$/);
});

test("an export-like title that is not recognised is named, not dropped", () => {
  for (const subject of ["bible-editor: LAM ult -> master (#7192)", "Merge pull request 'bible-editor v2 LAM' (#7192) from LAM-be-x into master"]) {
    const r = text(check(door43([[commit("a", subject, ["b"]), OLD]])));
    assert.ok(r.includes(`NOT CHECKED: title not recognised as an export in en_ult, commit aaaaaaaaaa: ${subject}`), r);
    assert.doesNotMatch(r, /none/);
  }
  // Outside the window it is another day's business.
  assert.deepEqual(check(door43([[{ ...OLD, commit: { message: "bible-editor: x" } }]])), []);
});

const SECOND = commit("c", "bible-editor: LAM ult → master (#7200)", ["a"], "2026-12-29T06:10:00Z");

test("two exports of one file are each compared, and one failing does not hide the other", () => {
  const io = (c) => door43([[SECOND, MERGE, OLD]], { a: AFTER, b: BEFORE, c });
  assert.deepEqual(check(io(AFTER.replace("\\qa", ""))).map((x) => [x.prNumber, x.lost.length]), [[7200, 1], [7192, 2]]);
  assert.deepEqual(check(io(undefined)).map((x) => [x.prNumber, x.status]), [[7200, "not_checked"], [7192, "checked"]]);
});

test("exports left when the time is up are not checked", () => {
  let t = 0;
  const io = door43([[SECOND, MERGE, OLD]], { a: AFTER, b: BEFORE, c: AFTER + "\n" });
  const slow = { ...io, fileAt: (...a) => ((t += 30_000), io.fileAt(...a)) };
  const r = check(slow, { budgetMs: 50_000, now: () => NOW + t });
  assert.deepEqual(r.map((x) => x.status), ["checked", "not_checked"]);
  assert.match(text(r), /NOT CHECKED: LAM ULT \(PR #7192\): time limit of 50s used up/);
  // The walks count too: en_ult's second page and all of en_ust are not read.
  t = 0;
  const walk = check({ ...io, commits: (...a) => ((t += 60_000), io.commits(...a)) }, { budgetMs: 50_000, now: () => NOW + t });
  assert.deepEqual(walk.map((x) => x.status), ["not_checked", "not_checked", "incomplete", "incomplete"]);
  assert.match(text(walk), /en_ust exports may be incomplete: time limit of 50s used up/);
  assert.equal(t, 60_000);
});

test("headline: clean, moved, none merged, failed check", () => {
  const clean = check(door43([[MERGE, OLD]], { a: BEFORE, b: AFTER }));
  assert.match(text(clean), /1 export\(s\) checked, none$/);
  const one = "\\c 1\n\\v 1 a\n\\s T\n\\v 2 b\n";
  const movedOnly = check(door43([[MERGE, OLD]], { a: "\\c 1\n\\v 1 a\n\\v 2 b\n\\s T\n", b: one }));
  assert.match(text(movedOnly), /1 export\(s\) checked, 0 lost, 1 moved to a neighbouring verse\n  - Moved, not lost: LAM ULT/);
  assert.match(text(check(door43([[OLD]]))), /merged to Door43 in the 24 hours to 07:00 UTC: none merged$/);
  assert.match(text(null), /unknown \(check failed\)/);
});
