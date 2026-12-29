// Tests for scripts/watchdog/exportMarkerCheck.mjs (issues #1602, #1603). No D1, no
// network: the Door43 reads are fakes. Run by `npm run test:scripts`, or alone
// from the repo root:
//   node --experimental-strip-types --no-warnings scripts/watchdog/exportMarkerCheck.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { checkExportMarkers, compareMarkers, exportItemsSql, exportMarkerLines } from "./exportMarkerCheck.mjs";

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
const T = Date.parse("2026-12-29T05:45:00Z");
const row = (over = {}, book = "LAM", resource = "ult") => ({
  run_id: "nightly-2026-12-29", tonight: 1, occurred_at: T,
  book, resource, status: "success", details_json: JSON.stringify({ dcsChanged: true, prNumber: 7192, ...over }),
});
// The same row as another run recorded it, `hours` before the nightly's.
const from = (run_id, hours, r) => ({ ...r, run_id, tonight: 0, occurred_at: T - hours * 3_600_000 });
const commit = (id, subject, parents) => ({ sha: sha(id), commit: { message: subject }, parents: parents.map((p) => ({ sha: sha(p) })) });
const MERGE = commit("a", "bible-editor: LAM ult → master (#7192)\n\nCo-authored-by: x", ["b"]);
// `files`: sha letter -> text. A sha it lacks throws, so a wrong "before" fails.
const door43 = (commits, files = { a: AFTER, b: BEFORE }) => ({
  commits: () => commits,
  fileAt: (_repo, _path, s) => {
    if (files[s[0]] == null) throw new Error(`Door43 has no ${s}`);
    return { text: files[s[0]], blobSha: `blob of ${files[s[0]]}` };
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
    [row({ prNumber: null, dcsChanged: false }), door43([MERGE]), /no pull request number/],
    [{ ...row({ prNumber: null, dcsSkippedReason: "error:Worker exceeded memory limit." }), status: "failure" }, door43([MERGE]),
      /export failed: error:Worker exceeded memory limit/],
    [row(), door43([MERGE], { a: AFTER, b: BEFORE + "\\v 18-999 x" }), /4:18-999/],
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

test("an export whose branch already held the bytes is still compared when its PR merged", () => {
  // dcsChanged false: last night's open PR already carried this file, and it can merge tonight.
  const r = checkExportMarkers([row({ dcsChanged: false })], door43([MERGE]));
  assert.deepEqual([r[0].status, r[0].lost.map((d) => d.ref)], ["checked", ["3:45", "4:16"]]);
});

// Runs the real statement on an in-memory ledger.
function selected(day, rows) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE sync_run_log (run_id, event_type, status, book, resource, details_json, occurred_at INTEGER)");
  const put = db.prepare("INSERT INTO sync_run_log VALUES (?, ?, ?, ?, ?, '{}', ?)");
  for (const [run, at, { type = "item_terminal", status = "success", book = "EZK", resource = "ult" } = {}] of rows) {
    put.run(run, type, status, book, resource, Date.parse(at));
  }
  return db.prepare(exportItemsSql(day)).all();
}

test("daytime exports, lock pushes and yesterday's re-send are read with the nightly, which comes first", () => {
  const rows = selected("2026-12-08", [
    ["manual-2026-12-07T19-35-08-260Z", "2026-12-07T19:35:41Z"],
    ["resend-2026-12-07", "2026-12-07T10:04:00Z", { book: "AMO" }],
    ["lock-push-AMO-ust-x", "2026-12-07T21:41:00Z", { book: "AMO", resource: "ust" }],
    ["nightly-2026-12-08", "2026-12-08T05:44:00Z", { book: "ZEC" }],
    ["nightly-2026-12-08", "2026-12-08T05:45:00Z", { book: "ISA", status: "skip" }],
    ["nightly-2026-12-08", "2026-12-08T05:46:00Z", { resource: "tn" }],
    ["nightly-2026-12-08", "2026-12-08T05:47:00Z", { type: "run_completed" }],
  ]);
  assert.deepEqual(rows.map((r) => [r.run_id, r.tonight]), [
    ["nightly-2026-12-08", 1],
    ["resend-2026-12-07", 0],
    ["manual-2026-12-07T19-35-08-260Z", 0],
    ["lock-push-AMO-ust-x", 0],
  ]);
});

test("every export falls in exactly one watchdog day", () => {
  const rows = [
    ["nightly-2026-12-07", "2026-12-07T06:59:59.999Z"],
    ["nightly-2026-12-07", "2026-12-07T07:00:00.000Z"], // a nightly that ran long: the next day's check has it
    ["resend-2026-12-07", "2026-12-07T10:04:00Z"],
    ["manual-a", "2026-12-08T00:00:00Z"],
    ["manual-b", "2026-12-08T06:59:59.999Z"],
    ["manual-c", "2026-12-08T07:00:00.000Z"],
  ];
  const days = ["2026-12-07", "2026-12-08", "2026-12-09"].map((d) => selected(d, rows).map((r) => r.occurred_at));
  assert.deepEqual(days.map((d) => d.length), [1, 4, 1]);
  assert.deepEqual(days.flat().sort(), rows.map(([, at]) => Date.parse(at)).sort());
});

test("a daytime export and yesterday's re-send are compared, and named by their run", () => {
  const manual = commit("c", "bible-editor: LAM ult → master (#7200)", ["a"]);
  const io = door43([manual, MERGE], { a: AFTER, b: BEFORE, c: AFTER.replace("\\qa", "") });
  const r = checkExportMarkers([from("resend-2026-12-28", 19, row()), from("manual-2026-12-28T19-35-08-260Z", 10, row({ prNumber: 7200 }))], io);
  assert.deepEqual(r.map((x) => [x.prNumber, x.lost.length]), [[7192, 2], [7200, 1]]);
  assert.match(text(r), /LAM ULT \(PR #7192, resend-2026-12-28\): 3:45/);
  assert.match(text(r), /LAM ULT \(PR #7200, manual-2026-12-28T19-35-08-260Z\): /);
  assert.doesNotMatch(text(r), /none removed/);
  // A clean one is still listed; the nightly's own exports are not.
  const clean = checkExportMarkers([row(), from("manual-x", 10, row({ prNumber: 7200 }))], door43([manual, MERGE], { a: AFTER, b: AFTER + " ", c: AFTER + "\n" }));
  assert.match(text(clean), /2 export\(s\) checked, none\n  - Also checked, sent outside the nightly run, none removed: LAM ULT \(PR #7200, manual-x\)$/);
});

test("a PR pushed by day and again by the nightly is counted once, a failure does not hide it", () => {
  const failed = { ...row({ prNumber: null, dcsSkippedReason: "error:x" }), status: "failure" };
  const r = checkExportMarkers([failed, row({ dcsChanged: false }), from("manual-x", 10, row())], door43([MERGE]));
  assert.deepEqual(r.map((x) => [x.status, x.run]), [["not_checked", null], ["checked", null]]);
  const other = checkExportMarkers([failed, from("manual-x", 10, row())], door43([MERGE]));
  assert.deepEqual(other.map((x) => [x.status, x.run]), [["not_checked", null], ["checked", "manual-x"]]);
});

test("an unmerged PR is quiet only when a later export of the same file was checked", () => {
  const old = (hours) => from("manual-x", hours, row({ prNumber: 7069, branch: "LAM-be-x" }));
  const r = checkExportMarkers([row(), old(10)], door43([MERGE], { a: BEFORE, b: AFTER }));
  assert.deepEqual(r.map((x) => x.status), ["checked", "replaced"]);
  assert.match(text(r), /1 export\(s\) checked, none\n  - Not merged, replaced by a later export: LAM ULT \(PR #7069, manual-x\) by PR #7192$/);
  assert.doesNotMatch(text(r), /NOT CHECKED/);
  // Later than the checked one, another file, the later one not checked either, or staged for review: still loud.
  for (const [rows, io] of [
    [[row(), old(-1)], door43([MERGE])],
    [[row(), { ...old(10), resource: "ust" }], door43([MERGE])],
    [[row(), old(10)], door43([MERGE], { a: AFTER })],
    [[row(), from("manual-x", 10, row({ prNumber: 7069, branch: "restore-LAM" }))], door43([MERGE])],
  ]) {
    const out = checkExportMarkers(rows, io);
    assert.equal(out[1].status, "not_checked");
    assert.match(text(out), /NOT CHECKED: LAM U[LS]T \(PR #7069, manual-x\): the merge of PR #7069 not found/);
  }
});

test("exports left when the time is up are not checked", () => {
  let t = 0;
  const io = door43([MERGE]);
  const slow = { ...io, commits: () => ((t += 60_000), io.commits()) };
  const r = checkExportMarkers([row(), row({ prNumber: 1 }, "JER")], slow, { budgetMs: 50_000, now: () => t });
  assert.deepEqual(r.map((x) => x.status), ["checked", "not_checked"]);
  assert.match(text(r), /NOT CHECKED: JER ULT \(PR #1\): time limit of 50s used up/);
});

test("headline: clean, moved, no exports, failed check", () => {
  const clean = checkExportMarkers([row()], door43([MERGE], { a: BEFORE, b: AFTER }));
  assert.match(text(clean), /1 export\(s\) checked, none$/);
  const one = "\\c 1\n\\v 1 a\n\\s T\n\\v 2 b\n";
  const movedOnly = checkExportMarkers([row()], door43([MERGE], { a: "\\c 1\n\\v 1 a\n\\v 2 b\n\\s T\n", b: one }));
  assert.match(text(movedOnly), /1 export\(s\) checked, 0 lost, 1 moved to a neighbouring verse\n  - Moved, not lost: LAM ULT/);
  assert.match(text([]), /no ULT\/UST exports recorded/);
  assert.match(text(null), /unknown \(check failed\)/);
});
