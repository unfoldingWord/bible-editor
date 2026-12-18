// Pure decision logic for the note review screen (AI note rewrites): display
// forms, the word diff for both columns (left = master, always; right = the
// working copy), derived status, what an approve sends,
// which rows show, and the plain-English messages for API errors. No React, no
// fetch: unit-tested in noteReview.test.mjs.

import { diffWords, type DiffOp } from "./wordDiff.ts";
import { nfc } from "./hebrew.ts";

export type ReviewStatus = "pending" | "approved" | "edited" | "kept" | "removed";

// The fields of a NoteReviewItem these helpers read (structural, so tests need
// no api.ts import).
export interface ReviewItemLike {
  id: string;
  status: ReviewStatus;
  base_note: string;
  ai_note: string;
  /** The type the AI proposes, only when it changed it (absent/null: type kept). */
  ai_support_reference?: string | null;
  /** The AI's reviewer tags cell, or null. */
  ai_tags?: string | null;
  /** The note as it stood in Bible Editor at import = master (verbatim). */
  master_note: string;
  /** A reviewer's saved, not yet approved edit (verbatim), or null. */
  draft_note: string | null;
  draft_by_username?: string | null;
  current_note: string | null;
  current_version: number | null;
  row_gone: boolean;
  /** The tn row is in the trash (absent in older fixtures). */
  row_trashed?: boolean;
  /** What undo puts back after an approve (null or absent: master_note). */
  replaced_note?: string | null;
  /** Note types (SupportReference); absent in older fixtures, read as "no change". */
  master_support_reference?: string | null;
  draft_support_reference?: string | null;
  current_support_reference?: string | null;
  replaced_support_reference?: string | null;
  resolved_version?: number | null;
}

// Notes are markdown stored with a literal backslash-n for line breaks (TSV
// cells). People who edited a note in Bible Editor hold real newlines.
export function display(s: string | null | undefined): string {
  return (s ?? "").replace(/\r\n/g, "\n").replace(/\\n/g, "\n");
}

// The word diff, master (left) against the right column's text. Left keeps
// only del/eq ops, right keeps only add/eq ops.
export function diffSegments(
  masterNote: string | null,
  rightNote: string | null,
): { master: DiffOp[]; right: DiffOp[] } {
  const ops = diffWords(display(masterNote), display(rightNote));
  return {
    master: ops.filter((o) => o.type !== "add"),
    right: ops.filter((o) => o.type !== "del"),
  };
}

// The text an approve lands and the editor opens on: the reviewer's saved
// edit if there is one, else the AI rewrite (verbatim TSV form). A note the AI
// only flagged proposes no text: its working copy is the note as it is now,
// so approving it never puts back an older text someone has since edited.
export function workingText(
  item: Pick<ReviewItemLike, "draft_note" | "ai_note"> & Partial<Pick<ReviewItemLike, "base_note" | "current_note" | "master_note">>,
): string {
  if (item.draft_note != null) return item.draft_note;
  if (item.base_note !== undefined && aiTextUnchanged({ ai_note: item.ai_note, base_note: item.base_note })) {
    return item.current_note ?? item.master_note ?? item.ai_note;
  }
  return item.ai_note;
}

// The AI left the text alone (it may still have changed the type). Its text
// is then the branch's copy, which can be older than the note now, so the
// note as it is stands in for it (the server's aiTextUnchanged).
export function aiTextUnchanged(item: Pick<ReviewItemLike, "ai_note" | "base_note">): boolean {
  return display(item.ai_note) === display(item.base_note);
}

// Note types compare with a missing type as "".
export function sameType(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a ?? "") === (b ?? "");
}

// The note's type now (in the editor), falling back to the import-time type
// when the item does not carry it.
function liveType(item: ReviewItemLike): string | null {
  if (item.current_note != null && item.current_support_reference !== undefined) return item.current_support_reference;
  return item.master_support_reference ?? null;
}

// The type that goes with workingText: the saved edit's, else the AI's type
// when it changed it, else the note's own type as it is now (so approving
// never undoes a type set in the editor).
export function workingType(item: ReviewItemLike): string | null {
  if (item.draft_note != null) return item.draft_support_reference ?? null;
  return item.ai_support_reference ?? liveType(item);
}

// The AI only tagged this note: its text and type are unchanged, and a person
// is asked to check it as it is ("flagged, not rewritten").
export function isFlaggedOnly(item: Pick<ReviewItemLike, "ai_note" | "base_note" | "ai_support_reference">): boolean {
  return item.ai_support_reference == null && aiTextUnchanged(item);
}

// A Tags cell as its tags, in order, without blanks or repeats (the server's
// splitTags).
export function splitTags(cell: string | null | undefined): string[] {
  const out: string[] = [];
  for (const t of (cell ?? "").split(";")) {
    const tag = t.trim();
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out;
}

// The type shown with rightText.
export function rightType(item: ReviewItemLike): string | null {
  if (item.status === "pending" || item.current_note == null) return workingType(item);
  return liveType(item);
}

// The type an approve is measured against: for a note already approved, the
// one its first approve replaced; otherwise the note's type now.
function baseType(item: ReviewItemLike): string | null {
  if (item.status === "approved" || item.status === "edited") {
    return (item.replaced_note != null ? item.replaced_support_reference : item.master_support_reference) ?? null;
  }
  return liveType(item);
}

// The right column's text (verbatim). While the note still waits for a
// decision it is the working copy. After a decision it is what is in the note
// now: the approved text, or for a kept note master's own text, so the row
// shows no change. Undo keep brings the working copy back.
export function rightText(item: ReviewItemLike): string {
  if (item.status === "kept" || item.status === "removed") return item.current_note ?? item.master_note;
  if (item.status === "pending" || item.current_note == null) return workingText(item);
  return item.current_note;
}

// A pending note with a reviewer's saved edit ("Edited, not approved").
export function hasDraft(item: Pick<ReviewItemLike, "status" | "draft_note">): boolean {
  return item.status === "pending" && item.draft_note != null;
}

// One state per row, with one word for it everywhere (chip, caption, footer).
export type RowState = "review" | "saved" | "notRecorded" | "approved" | "approvedEdited" | "kept" | "removed" | "gone";

export function rowState(item: ReviewItemLike): RowState {
  if (item.status === "removed") return "removed";
  if (item.row_gone) return "gone";
  if (item.status === "kept") return "kept";
  if (item.status === "approved") return "approved";
  if (item.status === "edited") return "approvedEdited";
  if (effectiveStatus(item) === "approved") return "notRecorded";
  if (item.draft_note != null) return "saved";
  return "review";
}

export const STATE_LABEL: Record<RowState, string> = {
  review: "To review",
  saved: "Saved, not approved",
  notRecorded: "Saved, not recorded",
  approved: "Approved",
  approvedEdited: "Approved with edits",
  kept: "Kept original",
  removed: "Removed",
  gone: "Deleted elsewhere",
};

// The small caption above a row's right-cell text: what the text in it is.
export function rowCaption(item: ReviewItemLike): string {
  switch (rowState(item)) {
    case "saved":
      return item.draft_by_username ? `Edited by ${item.draft_by_username}, saved but not approved` : "Edited, saved but not approved";
    case "notRecorded":
      return "In the note, but the approval wasn't recorded";
    case "approved":
      return "AI rewrite, approved: this is the note now";
    case "approvedEdited":
      return "Edited and approved: this is the note now";
    case "kept":
      return "Original kept: the AI rewrite was not used";
    case "removed":
      if (item.row_gone) return "Removed: deleted for good by the nightly sync";
      if (item.row_trashed === false) return "Removed here, but restored in the editor. Undo to review it again";
      return "This note will be deleted. Undo brings it back";
    case "gone":
      return "This note was deleted in Bible Editor";
    default:
      return isFlaggedOnly(item)
        ? "Not rewritten: the AI flagged it for a person to check (click to edit)"
        : "AI rewrite (click to edit)";
  }
}

// The editor's Hebrew/Greek stack (NoteCard, ScriptureColumn), so pointed
// text renders with the same fonts as the rest of the app.
export const ORIGINAL_FONT_STACK = '"Times New Roman","SBL Hebrew","Cardo",serif';

// True when approving would replace something: the note in the editor changed
// since it was imported for review (it no longer equals master), or it was
// edited after the AI branch was cut (the AI's starting copy is not master).
// Not flagged once the text to land is already in the note (an approve then
// only records the decision), and never for a decided row.
export function editedSinceImport(item: ReviewItemLike): boolean {
  if (item.status !== "pending" || item.row_gone || item.current_note == null) return false;
  // A type changed in the editor since import, which the type to land (a saved
  // edit's, or the AI's) would replace.
  if (item.current_support_reference !== undefined &&
      !sameType(item.current_support_reference, item.master_support_reference) &&
      !sameType(item.current_support_reference, workingType(item))) return true;
  if (display(item.current_note) === display(workingText(item))) return false;
  return display(item.current_note) !== display(item.master_note) || display(item.base_note) !== display(item.master_note);
}

// The status the row shows. A pending item whose current note already equals
// the text to land (and is not just master) reads as approved (derived;
// nothing is written).
export function effectiveStatus(item: ReviewItemLike): ReviewStatus {
  if (
    item.status === "pending" &&
    !item.row_gone &&
    item.current_note != null &&
    display(item.current_note) === display(workingText(item)) &&
    (item.current_support_reference === undefined || sameType(item.current_support_reference, workingType(item))) &&
    !isFlaggedOnly(item) &&
    (display(item.current_note) !== display(item.master_note) || item.ai_support_reference != null)
  ) {
    return "approved";
  }
  return item.status;
}

export type ApproveDecision = { text: string; type: string | null; status: "approved" | "edited" };

// What an approve writes. No edit: the working text verbatim (the saved edit,
// else ai_note; not its display form). Typed text that only equals the working
// text's display form is that text unchanged. Anything else is stored the way
// NoteCard saves a note (line breaks as the TSV's literal \n). The status is
// "approved" iff the text equals the AI rewrite, else "edited" (the server
// records it the same way).
export function approveDecision(item: ReviewItemLike, typed?: string, typedType?: string | null): ApproveDecision {
  const working = workingText(item);
  const text =
    typed === undefined || typed === working || typed === display(working) ? working : typed.replace(/\r?\n/g, "\\n");
  const type = typedType === undefined ? workingType(item) : typedType;
  // When the AI left the text alone, its proposal is the text the approve
  // replaces: the note now, or for an approved note what undo puts back.
  const approvedNow = item.status === "approved" || item.status === "edited";
  const aiText = aiTextUnchanged(item) ? (approvedNow ? undoTarget(item) : (item.current_note ?? item.master_note)) : item.ai_note;
  const sameAsAi = !isFlaggedOnly(item) && display(text) === display(aiText) && sameType(type, item.ai_support_reference ?? baseType(item));
  return { text, type, status: sameAsAi ? "approved" : "edited" };
}

type Ctx = { locked: boolean; viewer: boolean };

// The text box can be opened: a note waiting for a decision, or an approved
// note (saving it changes the note and keeps it approved). Kept and removed
// notes are undone first.
export function canEdit(item: ReviewItemLike, ctx: Ctx): boolean {
  if (ctx.locked || ctx.viewer || item.row_gone || item.current_version == null) return false;
  return item.status === "pending" || item.status === "approved" || item.status === "edited";
}

// The text the editor opens on: the same text the row shows.
export function editorText(item: ReviewItemLike): string {
  return display(rightText(item));
}

// Any decision can be undone back to "To review".
export function canUndo(item: ReviewItemLike, ctx: Ctx): boolean {
  if (ctx.locked || ctx.viewer || item.row_gone) return false;
  return item.status !== "pending";
}

// What undoing an approve puts back in the note.
export function undoTarget(item: ReviewItemLike): string {
  return item.replaced_note ?? item.master_note;
}

// The type undoing an approve puts back.
export function undoTargetType(item: ReviewItemLike): string | null {
  return (item.replaced_note != null ? item.replaced_support_reference : item.master_support_reference) ?? null;
}

// Remove: any note not already removed (an approved one is undone first).
export function canRemove(item: ReviewItemLike, ctx: Ctx): boolean {
  if (ctx.locked || ctx.viewer || item.row_gone || item.current_version == null) return false;
  return item.status !== "removed";
}

export function canApprove(item: ReviewItemLike, ctx: { locked: boolean; viewer: boolean }): boolean {
  if (ctx.locked || ctx.viewer || item.row_gone || item.current_version == null) return false;
  return item.status === "pending" || item.status === "kept";
}

// Save without approving: only a pending note, and it writes note_review
// only (never tn_rows), so the row's version is not needed.
export function canSaveDraft(item: ReviewItemLike, ctx: { locked: boolean; viewer: boolean }): boolean {
  return !ctx.locked && !ctx.viewer && !item.row_gone && item.status === "pending";
}

// Keep master is for a note still waiting for a decision whose text to land
// (the AI rewrite or the saved edit) is not already in the note: then it has
// landed, and keeping makes no sense. The server refuses the same cases.
export function canKeep(item: ReviewItemLike): boolean {
  if (item.row_gone || item.status === "kept") return false;
  // An approved or removed note is undone first, then kept.
  if (item.status !== "pending") return true;
  if (effectiveStatus(item) === "approved") return false;
  if (item.current_note != null) {
    const cur = display(item.current_note);
    // The server refuses the same cases. A note the AI only flagged proposes
    // no change, so its text being in the note says nothing.
    // A rewrite has landed when its text is in the note; a type-only change
    // when its type is.
    const aiLanded = aiTextUnchanged(item)
      ? item.ai_support_reference != null &&
        item.current_support_reference !== undefined &&
        sameType(item.current_support_reference, item.ai_support_reference)
      : cur === display(item.ai_note);
    const draftLanded = item.draft_note != null && cur === display(item.draft_note) && cur !== display(item.master_note);
    if (aiLanded || draftLanded) return false;
  }
  return true;
}


// True when the note already holds the text an approve would write (exact
// string compare). The PATCH is then skipped and only the decision is recorded
// (a PATCH that landed earlier whose resolve call failed).
export function shouldSkipPatch(item: ReviewItemLike, text: string, type?: string | null): boolean {
  if (item.current_note == null || item.current_note !== text) return false;
  return type === undefined || item.current_support_reference === undefined || sameType(item.current_support_reference, type);
}

// A failure worth one retry: no HTTP answer at all (network, timeout) or a 5xx.
export function isTransientError(e: unknown): boolean {
  const { status } = errCode(e);
  return status == null || status >= 500;
}

export const NOT_RECORDED_MESSAGE =
  "The note was saved, but your decision wasn't recorded. Press Approve again to record it.";

export type FilterMode = "pending" | "all";

// Rows shown for the filter. A row resolved during this visit (touched) stays
// listed under "Pending only" until the chapter is reloaded or the filter
// changes, so the cursor does not jump. A row whose database status is still
// pending stays too, even when its note already equals the rewrite (saved but
// not recorded): it still needs its decision recorded.
// The tag filter's value for "notes the AI did not rewrite but flagged for a
// person to check" (not a tag the AI writes).
export const NOT_REWRITTEN_FILTER = "__not-rewritten__";
// ... and for "only the notes the AI rewrote" (hides the not rewritten ones).
export const REWRITTEN_FILTER = "__rewritten__";

export type RewriteKind = "any" | "rewritten" | "not-rewritten";

// The tag filter's value for one AI tag, optionally narrowed to the notes the
// AI rewrote or only flagged ("human review, not rewritten").
export function tagFilterValue(tag: string, kind: RewriteKind = "any"): string {
  return kind === "any" ? tag : `${tag}::${kind}`;
}

// Read a tag filter value back: which tag (null for any) and which notes.
export function parseTagFilter(value: string | null): { tag: string | null; kind: RewriteKind } {
  if (value == null) return { tag: null, kind: "any" };
  if (value === NOT_REWRITTEN_FILTER) return { tag: null, kind: "not-rewritten" };
  if (value === REWRITTEN_FILTER) return { tag: null, kind: "rewritten" };
  for (const kind of ["rewritten", "not-rewritten"] as const) {
    if (value.endsWith(`::${kind}`)) return { tag: value.slice(0, -kind.length - 2), kind };
  }
  return { tag: value, kind: "any" };
}

// The filter in words, for the empty-list message ("notes tagged "x" the AI rewrote").
export function tagFilterLabel(value: string | null): string {
  const { tag, kind } = parseTagFilter(value);
  const which = kind === "rewritten" ? " the AI rewrote" : kind === "not-rewritten" ? " the AI flagged but did not rewrite" : "";
  return tag == null ? `notes${which}` : `notes tagged "${tag}"${which}`;
}

// With a tag picked, only notes carrying that AI tag show; NOT_REWRITTEN_FILTER
// keeps only notes the AI only flagged, REWRITTEN_FILTER only the others, and
// a tag can be narrowed the same way (tagFilterValue).
export function visibleItems<T extends ReviewItemLike>(
  items: T[],
  filter: FilterMode,
  touched: ReadonlySet<string>,
  tagFilter: string | null = null,
): T[] {
  const { tag, kind } = parseTagFilter(tagFilter);
  const tagged = items.filter(
    (i) =>
      (tag == null || splitTags(i.ai_tags).includes(tag)) &&
      (kind === "any" || (kind === "not-rewritten") === isFlaggedOnly(i)),
  );
  if (filter === "all") return tagged;
  return tagged.filter((i) => touched.has(i.id) || i.status === "pending");
}

// The row after `from` (or the first row when from < 0) that still needs a
// decision; -1 when none. Wraps once so the last row finds earlier ones. The
// database status decides: a row saved but not recorded (it reads approved)
// still needs its decision.
export function nextPendingIndex(items: ReviewItemLike[], from: number): number {
  const n = items.length;
  for (let step = 1; step <= n; step++) {
    const i = (from + step + n) % n;
    if (i === from) break;
    if (items[i].status === "pending" && !items[i].row_gone) return i;
  }
  return -1;
}

// `rc://*/ta/man/translate/figs-metaphor` -> `figs-metaphor`.
export function shortSupportRef(s: string | null | undefined): string {
  if (!s) return "";
  const parts = s.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

// A verse's text for one Bible version: the row whose verse equals v, or the
// bridge row (verse <= v <= verse_end) that covers it.
export function verseTextFor(
  verses: Record<number, { verse: number; verse_end: number | null; plain_text: string | null }> | undefined,
  v: number,
): string {
  if (!verses) return "";
  const rows = Object.values(verses);
  const hit =
    rows.find((r) => r.verse === v) ??
    rows.find((r) => r.verse_end != null && r.verse <= v && v <= r.verse_end);
  return hit?.plain_text ?? "";
}

// The key in a chapter's verses map for a Bible version, ignoring case
// ("ULT"/"ult"). Tries each name in order; null when none exists.
export function pickVersionKey(keys: string[], names: string[]): string | null {
  for (const n of names) {
    const hit = keys.find((k) => k.toUpperCase() === n.toUpperCase());
    if (hit) return hit;
  }
  return null;
}

// Split `text` around an exact (NFC-normalised) occurrence of `quote`, or null
// when the quote is empty or not found verbatim (ellipsis quotes, gaps).
export function highlightSplit(text: string, quote: string | null | undefined): { before: string; match: string; after: string } | null {
  const q = nfc((quote ?? "").trim());
  if (!q) return null;
  const t = nfc(text);
  const at = t.indexOf(q);
  if (at < 0) return null;
  return { before: t.slice(0, at), match: q, after: t.slice(at + q.length) };
}

export const LOCKED_MESSAGE =
  "This book is locked, so notes can't be changed. An admin must unlock it before rewrites can be approved.";

export interface ReviewError {
  message: string;
  /** The row or its note moved: reload the chapter. */
  reload: boolean;
}

function errCode(e: unknown): { status: number | null; code: string | null } {
  const status = typeof (e as { status?: unknown })?.status === "number" ? (e as { status: number }).status : null;
  const body = (e as { body?: unknown })?.body;
  const code =
    body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string"
      ? (body as { error: string }).error
      : null;
  return { status, code };
}

// Maps a failed PATCH (writing the note) or resolve call to a message.
export function reviewErrorMessage(e: unknown, step: "patch" | "resolve" | "draft"): ReviewError {
  const { status, code } = errCode(e);
  if (step === "draft") {
    if (status === 409) return { message: "Another reviewer changed this note. Reloaded.", reload: true };
    if (status === 404) return { message: "This note no longer exists. The list has been reloaded.", reload: true };
    if (status === 400) return { message: "The note can't be empty.", reload: false };
    return { message: "Couldn't save. Try again.", reload: false };
  }
  if (status === 423) return { message: LOCKED_MESSAGE, reload: false };
  if (status === 409 && code === "chapter_locked") {
    return { message: "An AI run is in progress on this chapter. Try again when it finishes.", reload: false };
  }
  if (status === 404) {
    return { message: "This note no longer exists. The list has been reloaded.", reload: true };
  }
  if (status === 422 && code === "blank_note") {
    return { message: "The rewrite is empty, so it can't be applied.", reload: false };
  }
  if (step === "patch" && status === 409) {
    return { message: "Someone else changed this note. It has been reloaded; check it again.", reload: true };
  }
  if (step === "resolve" && status === 409 && code === "decision_conflict") {
    return { message: "Another reviewer decided this note at the same time. The list has been reloaded.", reload: true };
  }
  if (step === "resolve" && status === 409 && code === "already_applied") {
    return { message: "This rewrite is already applied to the note. The list has been reloaded.", reload: true };
  }
  if (step === "resolve" && status === 409 && (code === "not_reverted" || code === "still_removed" || code === "not_removed")) {
    return { message: "The note didn't change the way the undo expected. The list has been reloaded; check it again.", reload: true };
  }
  if (step === "resolve" && status === 409 && code === "row_moved") {
    return { message: "Someone else changed this note. It has been reloaded; check it again.", reload: true };
  }
  return { message: "Couldn't save. Try again.", reload: false };
}

export function bulkResultMessage(verb: "Approved" | "Kept", done: number, total: number): string {
  const left = total - done;
  if (left === 0) return `${verb} ${done} of ${total}.`;
  return `${verb} ${done} of ${total}; ${left} need${left === 1 ? "s" : ""} another look.`;
}

// ── admin import card ────────────────────────────────────────────────────

export function importErrorMessage(e: unknown): string {
  const { status, code } = errCode(e);
  const body = (e as { body?: { reason?: unknown; which?: unknown } })?.body;
  if (status === 400 && code === "validation_failed") {
    return "Check the branch name, and that the base commit is a full 40-character commit ID.";
  }
  if (code === "branch_not_found") return "That branch doesn't exist in the Door43 tN repository. Check the spelling.";
  if (code === "base_not_derivable") {
    const reason = body && typeof body === "object" ? body.reason : null;
    if (reason === "no_changes") return "That branch has no changes compared with master, so there is nothing to import.";
    return "Couldn't work out which master commit the branch started from. Enter a base commit and try again.";
  }
  if (code === "fetch_failed") {
    const which = body && typeof body === "object" ? body.which : null;
    const what = which === "base" ? "the base copy" : which === "branch" ? "the branch copy" : "one of the files";
    return `Couldn't read ${what} of this book's notes from Door43. Try again.`;
  }
  if (code === "bad_tsv") return "The notes file on that branch isn't in the expected format (it needs ID and Note columns).";
  if (code === "dcs_unavailable") return "Door43 isn't answering right now. Try again in a few minutes.";
  if (code === "unknown_book") return "That isn't a book code we recognise.";
  if (status === 403) return "Only admins can import AI note rewrites.";
  return "Import failed. Try again.";
}

export interface ImportCountsLike {
  branchRows: number;
  unchanged: number;
  created: number;
  refreshed: number;
  removed: number;
  alreadyResolved: number;
  hasDraft: number;
  alreadyApplied: number;
  changedSinceBase: number;
  markedApplied: number;
  missingInEditor: number;
  blankOnBranch: number;
  flagged?: number;
  retyped?: number;
  addedOnBranch: number;
  removedOnBranch: number;
}

// Plain lines for the import result; zero-count extras are left out.
export function importSummaryLines(c: ImportCountsLike): string[] {
  const lines = [
    `${c.created} ${c.created === 1 ? "note" : "notes"} to review created, ${c.refreshed} refreshed, ${c.removed} removed.`,
  ];
  const extra: Array<[number, string]> = [
    [c.alreadyResolved, "already reviewed (left as they are)"],
    [c.hasDraft, "have a saved edit that isn't approved yet (left as they are)"],
    [c.changedSinceBase, "were edited by someone after the AI copied them; they are flagged, and bulk approve skips them"],
    [c.markedApplied, "already had the rewrite applied, so they were marked approved"],
    [c.alreadyApplied, "already match the rewrite in Bible Editor (skipped)"],
    [c.missingInEditor, "not found in Bible Editor, or deleted there (skipped)"],
    [c.blankOnBranch, "blank on the AI branch (skipped)"],
    [c.flagged ?? 0, "were not rewritten but tagged by the AI for a person to check (queued as flagged)"],
    [c.retyped ?? 0, "rewrites also change the note type (the new type is proposed with the text)"],
    [c.addedOnBranch, "new on the AI branch (skipped)"],
    [c.removedOnBranch, "missing from the AI branch (informational)"],
  ];
  for (const [n, what] of extra) if (n > 0) lines.push(`${n} ${what}.`);
  lines.push(`${c.unchanged} of ${c.branchRows} branch notes were not changed or tagged by the AI.`);
  return lines;
}

// The server caps the list of notes with other changed columns at 50.
export const OTHER_COLUMNS_CAP = 50;

export function otherColumnsChangedLine(ids: string[]): string {
  if (ids.length >= OTHER_COLUMNS_CAP) {
    return `Other columns also changed on these notes (first ${OTHER_COLUMNS_CAP} shown): ${ids.join(", ")}`;
  }
  return `The AI also changed other columns (reference, quote or occurrence) on ${ids.length} ${ids.length === 1 ? "note" : "notes"}; only the note text and type are reviewed: ${ids.join(", ")}`;
}
