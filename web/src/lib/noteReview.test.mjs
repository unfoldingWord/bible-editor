import test from "node:test";
import assert from "node:assert/strict";
import {
  display,
  diffSegments,
  changedSinceBase,
  effectiveStatus,
  approveDecision,
  canApprove,
  visibleItems,
  nextPendingIndex,
  shortSupportRef,
  verseTextFor,
  highlightSplit,
  pickVersionKey,
  reviewErrorMessage,
  bulkResultMessage,
  importErrorMessage,
  importSummaryLines,
  LOCKED_MESSAGE,
  canKeep,
  canUndoKeep,
  shouldSkipPatch,
  isTransientError,
  otherColumnsChangedLine,
} from "./noteReview.ts";

const item = (o = {}) => ({
  id: "a1b2",
  status: "pending",
  base_note: "old text",
  ai_note: "new text",
  current_note: "old text",
  current_version: 3,
  row_gone: false,
  ...o,
});

test("display turns literal \\n into real line breaks", () => {
  assert.equal(display("a\\nb"), "a\nb");
  assert.equal(display("a\r\nb"), "a\nb");
  assert.equal(display(null), "");
});

test("diffSegments: current keeps only del/eq, AI keeps only add/eq", () => {
  const { current, ai } = diffSegments("the old note", "the new note");
  assert.equal(current.map((o) => o.text).join(""), "the old note");
  assert.equal(ai.map((o) => o.text).join(""), "the new note");
  assert.ok(current.some((o) => o.type === "del" && o.text === "old"));
  assert.ok(ai.some((o) => o.type === "add" && o.text === "new"));
  assert.ok(!current.some((o) => o.type === "add"));
  assert.ok(!ai.some((o) => o.type === "del"));
});

test("diffSegments compares display forms (literal \\n vs real newline is no change)", () => {
  const { current, ai } = diffSegments("a\nb", "a\\nb");
  assert.ok(current.every((o) => o.type === "eq"));
  assert.ok(ai.every((o) => o.type === "eq"));
});

test("changedSinceBase", () => {
  assert.equal(changedSinceBase(item()), false);
  assert.equal(changedSinceBase(item({ current_note: "edited later" })), true);
  assert.equal(changedSinceBase(item({ base_note: "a\\nb", current_note: "a\nb" })), false);
  assert.equal(changedSinceBase(item({ row_gone: true, current_note: null })), false);
  // After the rewrite lands, current differs from base by the rewrite itself: not a flag.
  assert.equal(changedSinceBase(item({ base_note: "old", ai_note: "new", current_note: "new" })), false);
});

test("effectiveStatus derives approved when the note already equals the AI note", () => {
  assert.equal(effectiveStatus(item()), "pending");
  assert.equal(effectiveStatus(item({ current_note: "new text" })), "approved");
  assert.equal(effectiveStatus(item({ ai_note: "x\\ny", current_note: "x\ny" })), "approved");
  assert.equal(effectiveStatus(item({ status: "kept", current_note: "new text" })), "kept");
  assert.equal(effectiveStatus(item({ row_gone: true, current_note: null })), "pending");
});

test("approveDecision: unedited approve sends ai_note verbatim", () => {
  const it = item({ ai_note: "line one\\nline two" });
  assert.deepEqual(approveDecision(it), { text: "line one\\nline two", status: "approved" });
});

test("approveDecision: edit encodes line breaks as the TSV literal, status edited", () => {
  const it = item({ ai_note: "line one\\nline two" });
  assert.deepEqual(approveDecision(it, "line one\nline 2"), { text: "line one\\nline 2", status: "edited" });
});

test("approveDecision: typed text equal to the AI display form is an unchanged approve", () => {
  const it = item({ ai_note: "line one\\nline two" });
  assert.deepEqual(approveDecision(it, "line one\nline two"), { text: "line one\\nline two", status: "approved" });
});

test("canApprove", () => {
  const ok = { locked: false, viewer: false };
  assert.equal(canApprove(item(), ok), true);
  assert.equal(canApprove(item({ status: "kept" }), ok), true);
  assert.equal(canApprove(item({ status: "approved" }), ok), false);
  assert.equal(canApprove(item(), { locked: true, viewer: false }), false);
  assert.equal(canApprove(item(), { locked: false, viewer: true }), false);
  assert.equal(canApprove(item({ row_gone: true }), ok), false);
  assert.equal(canApprove(item({ current_version: null }), ok), false);
});

test("visibleItems: pending only keeps rows touched this visit", () => {
  const rows = [item({ id: "a" }), item({ id: "b", status: "approved" }), item({ id: "c", status: "kept" })];
  assert.deepEqual(visibleItems(rows, "pending", new Set()).map((r) => r.id), ["a"]);
  assert.deepEqual(visibleItems(rows, "pending", new Set(["b"])).map((r) => r.id), ["a", "b"]);
  assert.deepEqual(visibleItems(rows, "all", new Set()).map((r) => r.id), ["a", "b", "c"]);
});

test("visibleItems: a derived-approved row with DB status pending stays under Pending only", () => {
  const saved = item({ id: "s", current_note: "new text" });
  assert.equal(effectiveStatus(saved), "approved");
  assert.deepEqual(visibleItems([saved], "pending", new Set()).map((r) => r.id), ["s"]);
});

test("shouldSkipPatch: only when the note already equals the text exactly", () => {
  const { text } = approveDecision(item(), undefined);
  assert.equal(shouldSkipPatch(item({ current_note: "new text" }), text), true);
  assert.equal(shouldSkipPatch(item({ current_note: "new text " }), text), false);
  assert.equal(shouldSkipPatch(item({ current_note: "old text" }), text), false);
  assert.equal(shouldSkipPatch(item({ current_note: null }), text), false);
  // The derived-approved row is still approvable (resolve only).
  assert.equal(canApprove(item({ current_note: "new text" }), { locked: false, viewer: false }), true);
});

test("isTransientError: network, timeout and 5xx retry; 4xx does not", () => {
  assert.equal(isTransientError(new Error("request timeout")), true);
  assert.equal(isTransientError({ status: 503 }), true);
  assert.equal(isTransientError({ status: 409, body: { error: "decision_conflict" } }), false);
  assert.equal(isTransientError({ status: 404 }), false);
});

test("canKeep / canUndoKeep", () => {
  assert.equal(canKeep(item()), true);
  assert.equal(canKeep(item({ current_note: "new text" })), false); // already the AI note
  assert.equal(canKeep(item({ row_gone: true })), false);
  assert.equal(canKeep(item({ status: "kept" })), false);
  assert.equal(canUndoKeep(item({ status: "kept" })), true);
  assert.equal(canUndoKeep(item({ status: "kept", row_gone: true })), false);
  assert.equal(canUndoKeep(item()), false);
});

test("importErrorMessage: validation_failed and the 50-note cap line", () => {
  assert.match(importErrorMessage({ status: 400, body: { error: "validation_failed" } }), /40-character commit ID/);
  const fifty = Array.from({ length: 50 }, (_, i) => `n${i}`);
  assert.match(otherColumnsChangedLine(fifty), /^Other columns also changed on these notes \(first 50 shown\): n0, n1/);
  assert.match(otherColumnsChangedLine(["a", "b"]), /on 2 notes; only the note text is reviewed: a, b$/);
  assert.match(otherColumnsChangedLine(["a"]), /on 1 note;/);
});

test("nextPendingIndex finds the next pending row, wrapping once", () => {
  const rows = [
    item({ id: "a" }),
    item({ id: "b", status: "approved" }),
    item({ id: "c" }),
    item({ id: "d", status: "kept" }),
  ];
  assert.equal(nextPendingIndex(rows, 0), 2);
  assert.equal(nextPendingIndex(rows, 2), 0);
  assert.equal(nextPendingIndex(rows, -1), 0);
  const done = [item({ status: "approved" }), item({ status: "kept" })];
  assert.equal(nextPendingIndex(done, 0), -1);
  assert.equal(nextPendingIndex([], -1), -1);
});

test("shortSupportRef", () => {
  assert.equal(shortSupportRef("rc://*/ta/man/translate/figs-metaphor"), "figs-metaphor");
  assert.equal(shortSupportRef("figs-simile"), "figs-simile");
  assert.equal(shortSupportRef(null), "");
});

test("verseTextFor finds singleton and bridge verses", () => {
  const verses = {
    1: { verse: 1, verse_end: null, plain_text: "one" },
    2: { verse: 2, verse_end: 4, plain_text: "two to four" },
  };
  assert.equal(verseTextFor(verses, 1), "one");
  assert.equal(verseTextFor(verses, 3), "two to four");
  assert.equal(verseTextFor(verses, 9), "");
  assert.equal(verseTextFor(undefined, 1), "");
});

test("highlightSplit matches the quote after NFC normalisation", () => {
  const text = "ויאמר יהוה אל משה";
  assert.deepEqual(highlightSplit(text, "יהוה"), { before: "ויאמר ", match: "יהוה", after: " אל משה" });
  assert.equal(highlightSplit(text, "missing"), null);
  assert.equal(highlightSplit(text, ""), null);
  assert.equal(highlightSplit(text, null), null);
  // Decomposed quote vs composed text still matches.
  const composed = "été";
  assert.notEqual(highlightSplit(composed, "ét"), null);
});

test("reviewErrorMessage maps the documented failures", () => {
  const e = (status, error) => ({ status, body: error ? { error } : null });
  assert.equal(reviewErrorMessage(e(409), "patch").reload, true);
  assert.match(reviewErrorMessage(e(409), "patch").message, /Someone else changed this note/);
  assert.equal(reviewErrorMessage(e(423), "patch").message, LOCKED_MESSAGE);
  assert.match(reviewErrorMessage(e(422, "blank_note"), "patch").message, /rewrite is empty/);
  assert.equal(reviewErrorMessage(e(409, "row_moved"), "resolve").reload, true);
  // already_applied and decision_conflict: someone else settled it; reload.
  assert.equal(reviewErrorMessage(e(409, "already_applied"), "resolve").reload, true);
  assert.match(reviewErrorMessage(e(409, "decision_conflict"), "resolve").message, /Another reviewer/);
  assert.equal(reviewErrorMessage(e(409, "something_else"), "resolve").message, "Couldn't save. Try again.");
  assert.equal(reviewErrorMessage(new Error("network"), "patch").message, "Couldn't save. Try again.");
});

test("bulkResultMessage", () => {
  assert.equal(bulkResultMessage("Approved", 8, 10), "Approved 8 of 10; 2 need another look.");
  assert.equal(bulkResultMessage("Approved", 9, 10), "Approved 9 of 10; 1 needs another look.");
  assert.equal(bulkResultMessage("Kept", 3, 3), "Kept 3 of 3.");
});

test("importErrorMessage covers each error code", () => {
  const e = (status, body) => ({ status, body });
  assert.match(importErrorMessage(e(404, { error: "branch_not_found" })), /branch doesn't exist/);
  assert.match(importErrorMessage(e(422, { error: "base_not_derivable", reason: "ambiguous" })), /Enter a base commit/);
  assert.match(importErrorMessage(e(422, { error: "base_not_derivable", reason: "no_changes" })), /no changes/);
  assert.match(importErrorMessage(e(502, { error: "fetch_failed", which: "base" })), /base copy/);
  assert.match(importErrorMessage(e(422, { error: "bad_tsv" })), /ID and Note/);
  assert.match(importErrorMessage(e(502, { error: "dcs_unavailable" })), /Door43 isn't answering/);
  assert.equal(importErrorMessage(new Error("x")), "Import failed. Try again.");
});

test("importSummaryLines leaves out zero extras", () => {
  const c = { branchRows: 100, unchanged: 85, created: 12, refreshed: 3, removed: 0, alreadyResolved: 0, alreadyApplied: 0, missingInEditor: 0, blankOnBranch: 0, addedOnBranch: 0, removedOnBranch: 0 };
  const lines = importSummaryLines(c);
  assert.equal(lines[0], "12 notes to review created, 3 refreshed, 0 removed.");
  assert.equal(lines.length, 2);
  assert.ok(importSummaryLines({ ...c, alreadyResolved: 2 }).some((l) => l.startsWith("2 already reviewed")));
});

test("pickVersionKey ignores case and tries names in order", () => {
  assert.equal(pickVersionKey(["ULT", "UST", "UHB"], ["UHB", "UGNT"]), "UHB");
  assert.equal(pickVersionKey(["ult", "ugnt"], ["UHB", "UGNT"]), "ugnt");
  assert.equal(pickVersionKey(["ULT"], ["UHB", "UGNT"]), null);
});

test("reviewErrorMessage: chapter lock and missing row", () => {
  assert.match(reviewErrorMessage({ status: 409, body: { error: "chapter_locked" } }, "patch").message, /AI run is in progress/);
  assert.equal(reviewErrorMessage({ status: 409, body: { error: "chapter_locked" } }, "patch").reload, false);
  assert.equal(reviewErrorMessage({ status: 404, body: { error: "row_gone" } }, "resolve").reload, true);
});
