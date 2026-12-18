import test from "node:test";
import assert from "node:assert/strict";
import {
  display,
  diffSegments,
  editedSinceImport,
  workingText,
  rightText,
  rowCaption,
  hasDraft,
  canSaveDraft,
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
  canEdit,
  canUndo,
  canRemove,
  undoTarget,
  editorText,
  rowState,
  workingType,
  rightType,
  undoTargetType,
  shouldSkipPatch,
  isTransientError,
  otherColumnsChangedLine,
  isFlaggedOnly,
  splitTags,
} from "./noteReview.ts";

const item = (o = {}) => ({
  id: "a1b2",
  status: "pending",
  base_note: "old text",
  ai_note: "new text",
  master_note: "old text",
  draft_note: null,
  draft_by_username: null,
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

test("diffSegments: master keeps only del/eq, right keeps only add/eq", () => {
  const { master, right } = diffSegments("the old note", "the new note");
  assert.equal(master.map((o) => o.text).join(""), "the old note");
  assert.equal(right.map((o) => o.text).join(""), "the new note");
  assert.ok(master.some((o) => o.type === "del" && o.text === "old"));
  assert.ok(right.some((o) => o.type === "add" && o.text === "new"));
  assert.ok(!master.some((o) => o.type === "add"));
  assert.ok(!right.some((o) => o.type === "del"));
});

test("diffSegments compares display forms (literal \\n vs real newline is no change)", () => {
  const { master, right } = diffSegments("a\nb", "a\\nb");
  assert.ok(master.every((o) => o.type === "eq"));
  assert.ok(right.every((o) => o.type === "eq"));
});

test("rightText: working copy while undecided, what landed after a decision", () => {
  assert.equal(rightText(item()), "new text");
  assert.equal(rightText(item({ draft_note: "my edit" })), "my edit");
  // Kept: the right column shows the note as it is (master), not the rewrite.
  assert.equal(rightText(item({ status: "kept", draft_note: "my edit", current_note: "master now" })), "master now");
  assert.equal(rightText(item({ status: "kept", current_note: null })), "old text");
  assert.equal(rightText(item({ status: "approved", current_note: "landed" })), "landed");
  assert.equal(rightText(item({ status: "edited", current_note: "landed", draft_note: "other" })), "landed");
  assert.equal(workingText(item({ draft_note: "my edit" })), "my edit");
});

test("hasDraft / rowCaption: draft chip only on a pending note with a saved edit", () => {
  assert.equal(hasDraft(item()), false);
  assert.equal(hasDraft(item({ draft_note: "my edit" })), true);
  assert.equal(hasDraft(item({ status: "approved", draft_note: "my edit" })), false);
  assert.equal(rowCaption(item()), "AI rewrite (click to edit)");
  assert.equal(rowCaption(item({ draft_note: "x", draft_by_username: "ann" })), "Edited by ann, saved but not approved");
  assert.equal(rowCaption(item({ draft_note: "x" })), "Edited, saved but not approved");
  assert.equal(rowCaption(item({ status: "approved", current_note: "new text" })), "AI rewrite, approved: this is the note now");
  assert.equal(rowCaption(item({ status: "edited", current_note: "mine" })), "Edited and approved: this is the note now");
  assert.equal(rowCaption(item({ status: "kept" })), "Original kept: the AI rewrite was not used");
  // A draft left over on a decided row is not shown as the row's state.
  assert.equal(rowCaption(item({ status: "kept", draft_note: "x", draft_by_username: "ann" })), "Original kept: the AI rewrite was not used");
});

test("editedSinceImport: pending and the note moved since import or since the branch cut", () => {
  assert.equal(editedSinceImport(item()), false);
  assert.equal(editedSinceImport(item({ current_note: "edited later" })), true);
  // base differs from master: edited after the branch was cut.
  assert.equal(editedSinceImport(item({ base_note: "older", current_note: "old text" })), true);
  assert.equal(editedSinceImport(item({ master_note: "a\nb", base_note: "a\\nb", current_note: "a\\nb" })), false);
  assert.equal(editedSinceImport(item({ row_gone: true, current_note: null })), false);
  assert.equal(editedSinceImport(item({ status: "approved", current_note: "edited later" })), false);
  // The text to land is already in the note: nothing to replace.
  assert.equal(editedSinceImport(item({ current_note: "new text" })), false);
  assert.equal(editedSinceImport(item({ draft_note: "mine", current_note: "mine" })), false);
  // A draft does not hide a note that moved.
  assert.equal(editedSinceImport(item({ draft_note: "mine", current_note: "edited later" })), true);
});

test("effectiveStatus derives approved when the note already equals the text to land", () => {
  assert.equal(effectiveStatus(item()), "pending");
  assert.equal(effectiveStatus(item({ current_note: "new text" })), "approved");
  assert.equal(effectiveStatus(item({ ai_note: "x\\ny", current_note: "x\ny" })), "approved");
  assert.equal(effectiveStatus(item({ status: "kept", current_note: "new text" })), "kept");
  assert.equal(effectiveStatus(item({ row_gone: true, current_note: null })), "pending");
  // With a draft the AI text landing is not "approved": the draft is what would land.
  assert.equal(effectiveStatus(item({ draft_note: "mine", current_note: "new text" })), "pending");
  assert.equal(effectiveStatus(item({ draft_note: "mine", current_note: "mine" })), "approved");
  // A text equal to master is not a landed rewrite.
  assert.equal(effectiveStatus(item({ draft_note: "old text", current_note: "old text" })), "pending");
});

test("approveDecision: unedited approve sends ai_note verbatim", () => {
  const it = item({ ai_note: "line one\\nline two" });
  assert.deepEqual(approveDecision(it), { text: "line one\\nline two", type: null, status: "approved" });
});

test("approveDecision: with a saved edit, approve lands the edit (edited unless it equals the AI text)", () => {
  const it = item({ draft_note: "my\\nedit" });
  assert.deepEqual(approveDecision(it), { text: "my\\nedit", type: null, status: "edited" });
  assert.deepEqual(approveDecision(it, "my\nedit"), { text: "my\\nedit", type: null, status: "edited" });
  assert.deepEqual(approveDecision(it, "other"), { text: "other", type: null, status: "edited" });
  // Typing the AI text back is an unchanged approve.
  assert.deepEqual(approveDecision(it, "new text"), { text: "new text", type: null, status: "approved" });
});

test("approveDecision: edit encodes line breaks as the TSV literal, status edited", () => {
  const it = item({ ai_note: "line one\\nline two" });
  assert.deepEqual(approveDecision(it, "line one\nline 2"), { text: "line one\\nline 2", type: null, status: "edited" });
});

test("approveDecision: typed text equal to the AI display form is an unchanged approve", () => {
  const it = item({ ai_note: "line one\\nline two" });
  assert.deepEqual(approveDecision(it, "line one\nline two"), { text: "line one\\nline two", type: null, status: "approved" });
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

test("shouldSkipPatch with a draft compares against the draft text", () => {
  const it = item({ draft_note: "mine", current_note: "mine" });
  const { text } = approveDecision(it);
  assert.equal(text, "mine");
  assert.equal(shouldSkipPatch(it, text), true);
  // The AI text in the note does not satisfy a draft approve.
  assert.equal(shouldSkipPatch(item({ draft_note: "mine", current_note: "new text" }), "mine"), false);
});

test("canSaveDraft: pending only, not locked, not a viewer", () => {
  const ok = { locked: false, viewer: false };
  assert.equal(canSaveDraft(item(), ok), true);
  assert.equal(canSaveDraft(item({ status: "kept" }), ok), false);
  assert.equal(canSaveDraft(item({ status: "approved" }), ok), false);
  assert.equal(canSaveDraft(item({ row_gone: true }), ok), false);
  assert.equal(canSaveDraft(item(), { locked: true, viewer: false }), false);
  assert.equal(canSaveDraft(item(), { locked: false, viewer: true }), false);
});

test("reviewErrorMessage for a draft save", () => {
  const e = (status, error) => ({ status, body: error ? { error } : null });
  const r = reviewErrorMessage(e(409, "decision_conflict"), "draft");
  assert.equal(r.message, "Another reviewer changed this note. Reloaded.");
  assert.equal(r.reload, true);
  assert.equal(reviewErrorMessage(e(400, "validation_failed"), "draft").reload, false);
  assert.equal(reviewErrorMessage(new Error("net"), "draft").message, "Couldn't save. Try again.");
});

test("canKeep / canUndo / canEdit / canRemove: every decision can be changed", () => {
  assert.equal(canKeep(item()), true);
  assert.equal(canKeep(item({ current_note: "new text" })), false); // the text to land is in the note
  assert.equal(canKeep(item({ draft_note: "mine", current_note: "mine" })), false);
  // The server refuses a keep when the AI text or the saved edit is already in the note.
  assert.equal(canKeep(item({ draft_note: "mine", current_note: "new text" })), false);
  assert.equal(canKeep(item({ draft_note: "mine", current_note: "x\\ny" })), true);
  assert.equal(canKeep(item({ ai_note: "x\\ny", draft_note: "mine", current_note: "x\ny" })), false);
  assert.equal(canKeep(item({ row_gone: true })), false);
  assert.equal(canKeep(item({ status: "kept" })), false);
  // An approved or removed note is undone first, then kept.
  assert.equal(canKeep(item({ status: "approved", current_note: "new text" })), true);
  assert.equal(canKeep(item({ status: "removed" })), true);
  const ctx = { locked: false, viewer: false };
  assert.equal(canUndo(item({ status: "kept" }), ctx), true);
  assert.equal(canUndo(item({ status: "approved" }), ctx), true);
  assert.equal(canUndo(item({ status: "removed" }), ctx), true);
  assert.equal(canUndo(item({ status: "kept", row_gone: true }), ctx), false);
  assert.equal(canUndo(item(), ctx), false);
  assert.equal(canUndo(item({ status: "approved" }), { locked: true, viewer: false }), false);
  assert.equal(canEdit(item({ status: "edited", current_note: "mine" }), ctx), true);
  assert.equal(canEdit(item({ status: "kept" }), ctx), false);
  assert.equal(canEdit(item({ status: "removed" }), ctx), false);
  assert.equal(canEdit(item(), { locked: false, viewer: true }), false);
  assert.equal(canRemove(item({ status: "approved" }), ctx), true);
  assert.equal(canRemove(item({ status: "removed" }), ctx), false);
});

test("undoTarget: what the approve replaced, else the original", () => {
  assert.equal(undoTarget(item({ status: "approved", replaced_note: "someone's edit" })), "someone's edit");
  assert.equal(undoTarget(item({ status: "approved" })), "old text");
});

test("note type: a changed type is an edit, and the type goes with the text", () => {
  const typed = item({ master_support_reference: "rc://a", current_support_reference: "rc://a" });
  assert.deepEqual(approveDecision(typed), { text: "new text", type: "rc://a", status: "approved" });
  assert.deepEqual(approveDecision(typed, "new text", "rc://b"), { text: "new text", type: "rc://b", status: "edited" });
  const drafted = { ...typed, draft_note: "new text", draft_support_reference: "rc://b" };
  assert.equal(workingType(drafted), "rc://b");
  assert.equal(rightType(drafted), "rc://b");
  assert.equal(rowState(drafted), "saved");
  assert.equal(shouldSkipPatch({ ...typed, current_note: "new text" }, "new text", "rc://b"), false);
  assert.equal(shouldSkipPatch({ ...typed, current_note: "new text" }, "new text", "rc://a"), true);
  assert.equal(undoTargetType({ ...typed, status: "approved", replaced_note: "x", replaced_support_reference: "rc://c" }), "rc://c");
  assert.equal(undoTargetType({ ...typed, status: "approved" }), "rc://a");
});

test("note type: the note's type now is the baseline, not the import-time type", () => {
  // Someone set rc://z in the editor after import: approving keeps it and is not an edit.
  const moved = item({ master_support_reference: "rc://a", current_support_reference: "rc://z" });
  assert.equal(workingType(moved), "rc://z");
  assert.deepEqual(approveDecision(moved), { text: "new text", type: "rc://z", status: "approved" });
  // An approve that cleared the type shows no type, not the original.
  const cleared = item({ status: "edited", current_note: "new text", master_support_reference: "rc://a", current_support_reference: null });
  assert.equal(rightType(cleared), null);
  // A saved edit's type would replace one set in the editor since: warn.
  assert.equal(editedSinceImport({ ...moved, draft_note: "mine", draft_support_reference: "rc://b", current_note: "old" }), true);
});

test("rowState and the editor open on the text the row shows", () => {
  assert.equal(rowState(item()), "review");
  assert.equal(rowState(item({ draft_note: "mine" })), "saved");
  assert.equal(rowState(item({ current_note: "new text" })), "notRecorded");
  assert.equal(rowState(item({ status: "approved", current_note: "new text" })), "approved");
  assert.equal(rowState(item({ status: "edited", current_note: "mine" })), "approvedEdited");
  assert.equal(rowState(item({ status: "kept" })), "kept");
  assert.equal(rowState(item({ status: "removed" })), "removed");
  assert.equal(rowState(item({ row_gone: true })), "gone");
  assert.equal(editorText(item()), "new text");
  assert.equal(editorText(item({ status: "edited", current_note: "a\\nb" })), "a\nb");
  assert.equal(editorText(item({ status: "kept", current_note: "old text" })), "old text");
});

test("importErrorMessage: validation_failed and the 50-note cap line", () => {
  assert.match(importErrorMessage({ status: 400, body: { error: "validation_failed" } }), /40-character commit ID/);
  const fifty = Array.from({ length: 50 }, (_, i) => `n${i}`);
  assert.match(otherColumnsChangedLine(fifty), /^Other columns also changed on these notes \(first 50 shown\): n0, n1/);
  assert.match(otherColumnsChangedLine(["a", "b"]), /on 2 notes; only the note text and type are reviewed: a, b$/);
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
  // Saved but not recorded (reads approved, database status pending): still next.
  const saved = [item({ id: "a", status: "approved" }), item({ id: "b", current_note: "new text" })];
  assert.equal(effectiveStatus(saved[1]), "approved");
  assert.equal(nextPendingIndex(saved, 0), 1);
  assert.equal(nextPendingIndex(saved, -1), 1);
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
  const c = { branchRows: 100, unchanged: 85, created: 12, refreshed: 3, removed: 0, alreadyResolved: 0, hasDraft: 0, alreadyApplied: 0, missingInEditor: 0, blankOnBranch: 0, addedOnBranch: 0, removedOnBranch: 0 };
  const lines = importSummaryLines(c);
  assert.equal(lines[0], "12 notes to review created, 3 refreshed, 0 removed.");
  assert.equal(lines.length, 2);
  assert.ok(importSummaryLines({ ...c, hasDraft: 2 }).some((l) => l.startsWith("2 have a saved edit")));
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

// ── AI type, tags and flagged notes ──────────────────────────────────────

const A = "rc://*/ta/man/translate/figs-idiom";
const B = "rc://*/ta/man/translate/figs-explicit";

test("the AI's type is the proposed type and approving it as is records approved", () => {
  const it = item({ ai_support_reference: B, master_support_reference: A, current_support_reference: A });
  assert.equal(workingType(it), B);
  assert.equal(rightType(it), B);
  assert.deepEqual(approveDecision(it), { text: "new text", type: B, status: "approved" });
  // Putting the old type back is an edit.
  assert.equal(approveDecision(it, undefined, A).status, "edited");
});

test("no AI type: the note's own type stays the proposed type", () => {
  const it = item({ ai_support_reference: null, master_support_reference: A, current_support_reference: A });
  assert.equal(workingType(it), A);
  assert.equal(approveDecision(it).status, "approved");
});

test("a saved edit's type wins over the AI's type", () => {
  const it = item({ ai_support_reference: B, draft_note: "mine", draft_support_reference: A, current_support_reference: A });
  assert.equal(workingType(it), A);
});

test("a flagged-only note: not rewritten, keepable, never reads approved", () => {
  const it = item({ ai_note: "old text", ai_tags: "human review" });
  assert.ok(isFlaggedOnly(it));
  assert.ok(canKeep(it));
  assert.equal(effectiveStatus(it), "pending");
  assert.match(rowCaption(it), /Not rewritten/);
  assert.ok(!isFlaggedOnly(item()));
  assert.ok(!isFlaggedOnly(item({ ai_note: "old text", ai_support_reference: B })));
});

test("a rewrite whose text landed without the AI type: pending, but not keepable (the server refuses too)", () => {
  const it = item({ current_note: "new text", ai_support_reference: B, current_support_reference: A, master_support_reference: A });
  assert.ok(!canKeep(it));
  assert.equal(effectiveStatus(it), "pending");
  const landed = item({ current_note: "new text", ai_support_reference: B, current_support_reference: B, master_support_reference: A });
  assert.ok(!canKeep(landed));
  assert.equal(effectiveStatus(landed), "approved");
});

test("a type-only AI change reads approved once the type landed", () => {
  const it = item({ ai_note: "old text", ai_support_reference: B, current_support_reference: B, master_support_reference: A });
  assert.ok(!isFlaggedOnly(it));
  assert.equal(effectiveStatus(it), "approved");
});

test("tag filter keeps only notes carrying the tag", () => {
  const rows = [
    item({ id: "a", ai_tags: "human review; needs alternate translation" }),
    item({ id: "b", ai_tags: "human review" }),
    item({ id: "c", ai_tags: null }),
    item({ id: "d", ai_tags: "needs alternate translation", status: "approved" }),
  ];
  const ids = (xs) => xs.map((x) => x.id).join(",");
  assert.equal(ids(visibleItems(rows, "all", new Set(), "needs alternate translation")), "a,d");
  assert.equal(ids(visibleItems(rows, "pending", new Set(), "needs alternate translation")), "a");
  assert.equal(ids(visibleItems(rows, "all", new Set())), "a,b,c,d");
  assert.deepEqual(splitTags(" a; b ;a;"), ["a", "b"]);
});

test("import summary reports flagged and retyped notes", () => {
  const base = { branchRows: 10, unchanged: 5, created: 4, refreshed: 0, removed: 0, alreadyResolved: 0, hasDraft: 0,
    alreadyApplied: 0, changedSinceBase: 0, markedApplied: 0, missingInEditor: 0, blankOnBranch: 0, addedOnBranch: 0, removedOnBranch: 0 };
  const lines = importSummaryLines({ ...base, flagged: 2, retyped: 1 }).join(" | ");
  assert.match(lines, /2 were not rewritten but tagged/);
  assert.match(lines, /1 rewrites also change the note type/);
});

test("a flagged note edited elsewhere: approving lands the note as it is now, nothing older", () => {
  const it = item({ ai_note: "old text", base_note: "old text", master_note: "old text", current_note: "edited later", ai_tags: "human review" });
  assert.equal(workingText(it), "edited later");
  assert.equal(approveDecision(it).text, "edited later");
  assert.equal(rightText(it), "edited later");
  assert.ok(!editedSinceImport(it));
  assert.ok(shouldSkipPatch(it, approveDecision(it).text));
});

test("a retyped rewrite over a type changed in the editor since import is flagged", () => {
  const it = item({ ai_support_reference: B, master_support_reference: A, current_support_reference: "rc://*/ta/man/translate/figs-other" });
  assert.ok(editedSinceImport(it));
  assert.ok(!editedSinceImport(item({ ai_support_reference: B, master_support_reference: A, current_support_reference: A })));
});

test("a type-only AI change on a note edited later keeps the edited text", () => {
  const it = item({ ai_note: "old text", base_note: "old text", current_note: "edited later", ai_support_reference: B,
    master_support_reference: A, current_support_reference: A });
  assert.equal(workingText(it), "edited later");
  assert.deepEqual(approveDecision(it), { text: "edited later", type: B, status: "approved" });
  assert.ok(canKeep(it));
  const landed = { ...it, current_support_reference: B };
  assert.ok(!canKeep(landed));
  assert.equal(effectiveStatus(landed), "approved");
});

test("the Not rewritten filter keeps only notes the AI only flagged", async () => {
  const { NOT_REWRITTEN_FILTER } = await import("./noteReview.ts");
  const rows = [
    item({ id: "a", ai_note: "old text", ai_tags: "human review" }),
    item({ id: "b", ai_tags: "human review" }),
    item({ id: "c", ai_note: "old text", ai_support_reference: "rc://x", ai_tags: "issue changed" }),
  ];
  assert.deepEqual(visibleItems(rows, "all", new Set(), NOT_REWRITTEN_FILTER).map((r) => r.id), ["a"]);
});

test("rewritten and not rewritten filters, alone and per tag", async () => {
  const { NOT_REWRITTEN_FILTER, REWRITTEN_FILTER, tagFilterValue, parseTagFilter, tagFilterLabel } = await import("./noteReview.ts");
  const rows = [
    item({ id: "a", ai_note: "old text", ai_tags: "human review" }), // flagged only
    item({ id: "b", ai_tags: "human review" }), // rewritten, tagged
    item({ id: "c", ai_note: "old text", ai_support_reference: "rc://x", ai_tags: "issue changed" }), // type only
    item({ id: "d" }), // rewritten, no tag
  ];
  const ids = (f) => visibleItems(rows, "all", new Set(), f).map((r) => r.id);
  assert.deepEqual(ids(REWRITTEN_FILTER), ["b", "c", "d"]);
  assert.deepEqual(ids(NOT_REWRITTEN_FILTER), ["a"]);
  assert.deepEqual(ids(tagFilterValue("human review")), ["a", "b"]);
  assert.deepEqual(ids(tagFilterValue("human review", "rewritten")), ["b"]);
  assert.deepEqual(ids(tagFilterValue("human review", "not-rewritten")), ["a"]);
  assert.deepEqual(parseTagFilter(tagFilterValue("human review", "not-rewritten")), { tag: "human review", kind: "not-rewritten" });
  assert.deepEqual(parseTagFilter(null), { tag: null, kind: "any" });
  assert.equal(tagFilterLabel(tagFilterValue("human review", "rewritten")), 'notes tagged "human review" the AI rewrote');
  assert.equal(tagFilterLabel(NOT_REWRITTEN_FILTER), "notes the AI flagged but did not rewrite");
});
