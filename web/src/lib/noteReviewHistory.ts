// The review screen's version history for one note, shaped for
// RowHistoryDialog: the original note, the AI rewrite, then every saved edit
// and approved text (note_review_history), oldest first, numbered 1, 2, 3...
// in that order so the dialog's newest-first sort is also time order.

import type { HistoryFieldSpec } from "../components/rowHistoryFields";
import type { NoteReviewHistoryEntry, RowHistoryEntry } from "../sync/api";
import { display, isFlaggedOnly, rightText, rightType, sameType, type ReviewItemLike } from "./noteReview.ts";

export const REVIEW_HISTORY_FIELDS: HistoryFieldSpec[] = [
  { key: "support_reference", label: "Note type", raw: true },
  { key: "note", label: "Note", dividerBefore: true },
];

type Item = ReviewItemLike & { imported_at: number };

export function reviewHistoryVersions(item: Item, entries: NoteReviewHistoryEntry[]): RowHistoryEntry[] {
  const base = (version: number, label: string, note: string, type: string | null, at: number, username: string | null): RowHistoryEntry => ({
    version,
    action: "update",
    created_at: at,
    user: username ? { id: 0, username, full_name: null } : null,
    patch: {},
    snapshot: { note, support_reference: type },
    synthetic: true,
    restored_from_version: null,
    label,
  });
  const type0 = item.master_support_reference ?? null;
  const out = [base(1, "Original", item.master_note, type0, item.imported_at, "note before review")];
  // A note the AI only flagged has no rewrite to list. A rewrite carries the
  // AI's type when it changed it.
  if (!isFlaggedOnly(item)) {
    // A type-only change keeps the note's text (the branch's copy may be older).
    const text = display(item.ai_note) === display(item.base_note) ? item.master_note : item.ai_note;
    out.push(base(2, "AI rewrite", text, item.ai_support_reference ?? type0, item.imported_at, "AI rewrite branch"));
  }
  const first = out.length + 1;
  entries.forEach((e, i) =>
    out.push(base(i + first, e.action === "approved" ? "Approved" : "Saved edit", e.note, e.support_reference, e.created_at, e.username)),
  );
  return out;
}

// The entry matching what the row shows now (the newest one with the same
// text and type), so the dialog marks it current and diffs against it.
export function currentHistoryVersion(item: ReviewItemLike, versions: RowHistoryEntry[]): number {
  const text = display(rightText(item));
  const type = rightType(item);
  for (let i = versions.length - 1; i >= 0; i--) {
    const s = versions[i].snapshot as { note?: string; support_reference?: string | null };
    if (display(s.note ?? "") === text && sameType(s.support_reference, type)) return versions[i].version;
  }
  return versions[versions.length - 1].version;
}
