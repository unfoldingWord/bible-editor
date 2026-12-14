// Pure decision logic for the note review screen (AI note rewrites): display
// forms, the word diff for both columns, derived status, what an approve sends,
// which rows show, and the plain-English messages for API errors. No React, no
// fetch: unit-tested in noteReview.test.mjs.

import { diffWords, type DiffOp } from "./wordDiff.ts";
import { nfc } from "./hebrew.ts";

export type ReviewStatus = "pending" | "approved" | "edited" | "kept";

// The fields of a NoteReviewItem these helpers read (structural, so tests need
// no api.ts import).
export interface ReviewItemLike {
  id: string;
  status: ReviewStatus;
  base_note: string;
  ai_note: string;
  current_note: string | null;
  current_version: number | null;
  row_gone: boolean;
}

// Notes are markdown stored with a literal backslash-n for line breaks (TSV
// cells). People who edited a note in Bible Editor hold real newlines.
export function display(s: string | null | undefined): string {
  return (s ?? "").replace(/\r\n/g, "\n").replace(/\\n/g, "\n");
}

export function diffSegments(
  currentNote: string | null,
  aiNote: string,
): { current: DiffOp[]; ai: DiffOp[] } {
  const ops = diffWords(display(currentNote), display(aiNote));
  return {
    current: ops.filter((o) => o.type !== "add"),
    ai: ops.filter((o) => o.type !== "del"),
  };
}

// The editor's Hebrew/Greek stack (NoteCard, ScriptureColumn), so pointed
// text renders with the same fonts as the rest of the app.
export const ORIGINAL_FONT_STACK = '"Times New Roman","SBL Hebrew","Cardo",serif';

// True when the note in the editor no longer matches the copy the AI started
// from, i.e. someone edited it after the AI made its copy.
// Once the rewrite is in the note, the difference from the base is the
// rewrite itself, not someone else's edit.
export function changedSinceBase(item: ReviewItemLike): boolean {
  if (item.row_gone || item.current_note == null) return false;
  if (display(item.current_note) === display(item.ai_note)) return false;
  return display(item.current_note) !== display(item.base_note);
}

// The status the row shows. A pending item whose current note already equals
// the AI note reads as approved (derived; nothing is written).
export function effectiveStatus(item: ReviewItemLike): ReviewStatus {
  if (
    item.status === "pending" &&
    !item.row_gone &&
    item.current_note != null &&
    display(item.current_note) === display(item.ai_note)
  ) {
    return "approved";
  }
  return item.status;
}

export type ApproveDecision = { text: string; status: "approved" | "edited" };

// What an approve writes. No edit: the AI note verbatim (ai_note, not its
// display form). An edit: the typed text verbatim, status "edited". If the
// typed text only equals the AI note's display form, it is the AI note
// unchanged: send ai_note verbatim as "approved" (the server requires it).
export function approveDecision(item: Pick<ReviewItemLike, "ai_note">, typed?: string): ApproveDecision {
  if (typed === undefined) return { text: item.ai_note, status: "approved" };
  if (typed === item.ai_note || typed === display(item.ai_note)) {
    return { text: item.ai_note, status: "approved" };
  }
  // Stored the way NoteCard saves a note: line breaks as the TSV's literal \n.
  return { text: typed.replace(/\r?\n/g, "\\n"), status: "edited" };
}

export function canApprove(item: ReviewItemLike, ctx: { locked: boolean; viewer: boolean }): boolean {
  if (ctx.locked || ctx.viewer || item.row_gone || item.current_version == null) return false;
  return item.status === "pending" || item.status === "kept";
}

// Keep current is for a note still waiting for a decision whose current note
// is not already the AI note (then the rewrite is in, and keeping makes no sense).
export function canKeep(item: ReviewItemLike): boolean {
  return item.status === "pending" && !item.row_gone && effectiveStatus(item) !== "approved";
}

// Undo keep needs a note that still exists.
export function canUndoKeep(item: ReviewItemLike): boolean {
  return item.status === "kept" && !item.row_gone;
}

// True when the note already holds the text an approve would write (exact
// string compare). The PATCH is then skipped and only the decision is recorded
// (a PATCH that landed earlier whose resolve call failed).
export function shouldSkipPatch(item: Pick<ReviewItemLike, "current_note">, text: string): boolean {
  return item.current_note != null && item.current_note === text;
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
export function visibleItems<T extends ReviewItemLike>(items: T[], filter: FilterMode, touched: ReadonlySet<string>): T[] {
  if (filter === "all") return items;
  return items.filter((i) => touched.has(i.id) || i.status === "pending");
}

// The row after `from` (or the first row when from < 0) that still needs a
// decision; -1 when none. Wraps once so the last row finds earlier ones.
export function nextPendingIndex(items: ReviewItemLike[], from: number): number {
  const n = items.length;
  for (let step = 1; step <= n; step++) {
    const i = (from + step + n) % n;
    if (i === from) break;
    if (effectiveStatus(items[i]) === "pending" && !items[i].row_gone) return i;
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
export function reviewErrorMessage(e: unknown, step: "patch" | "resolve"): ReviewError {
  const { status, code } = errCode(e);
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
  alreadyApplied: number;
  changedSinceBase: number;
  markedApplied: number;
  missingInEditor: number;
  blankOnBranch: number;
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
    [c.changedSinceBase, "were edited by someone after the AI copied them; they are flagged, and bulk approve skips them"],
    [c.markedApplied, "already had the rewrite applied, so they were marked approved"],
    [c.alreadyApplied, "already match the rewrite in Bible Editor (skipped)"],
    [c.missingInEditor, "not found in Bible Editor, or deleted there (skipped)"],
    [c.blankOnBranch, "blank on the AI branch (skipped)"],
    [c.addedOnBranch, "new on the AI branch (skipped)"],
    [c.removedOnBranch, "missing from the AI branch (informational)"],
  ];
  for (const [n, what] of extra) if (n > 0) lines.push(`${n} ${what}.`);
  lines.push(`${c.unchanged} of ${c.branchRows} branch notes were not rewritten by the AI.`);
  return lines;
}

// The server caps the list of notes with other changed columns at 50.
export const OTHER_COLUMNS_CAP = 50;

export function otherColumnsChangedLine(ids: string[]): string {
  if (ids.length >= OTHER_COLUMNS_CAP) {
    return `Other columns also changed on these notes (first ${OTHER_COLUMNS_CAP} shown): ${ids.join(", ")}`;
  }
  return `The AI also changed other columns (reference, support reference, quote or occurrence) on ${ids.length} ${ids.length === 1 ? "note" : "notes"}; only the note text is reviewed: ${ids.join(", ")}`;
}
