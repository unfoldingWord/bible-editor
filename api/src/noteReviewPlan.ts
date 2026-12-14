// Pure planning for the note-review import (no Env, no DB, so it unit-tests
// without a database). The route in noteReview.ts reads the two TSVs and D1,
// calls planNoteReviewImport, and applies the result to note_review only.
//
// The key safety rule: a note becomes a proposal only if the AI branch's Note
// differs from the Note at the branch's merge base. Comparing branch to
// master or to Bible Editor instead would turn every later human edit into a
// fake "AI rewrite" that an approval could then overwrite.

import { coerceRowId } from "./rowId.ts";

export type TsvRow = Record<string, string>;

export interface EditorRow {
  id: string;
  chapter: number;
  verse: number;
  ref_raw: string;
  note: string | null;
  version: number;
  deleted_at: number | null;
  trashed_at: number | null;
}

export interface ExistingReview {
  id: string;
  status: string;
  /** draft_note IS NOT NULL: a reviewer's saved edit, which a re-import keeps. */
  hasDraft: boolean;
}

export interface ReviewCandidate {
  id: string;
  chapter: number;
  verse: number;
  ref_raw: string;
  base_note: string;
  ai_note: string;
  /** The editor row's note at import time (what Door43 master holds). */
  master_note: string;
}

export interface PlanCounts {
  branchRows: number;
  unchanged: number;
  created: number;
  refreshed: number;
  removed: number;
  alreadyResolved: number;
  hasDraft: number;
  alreadyApplied: number;
  changedSinceBase: number;
  /** Distinct IDs that appear more than once in the branch or base TSV: never proposed, never touched. */
  duplicateId: number;
  markedApplied: number;
  missingInEditor: number;
  blankOnBranch: number;
  addedOnBranch: number;
  removedOnBranch: number;
}

export interface NoteReviewPlan {
  inserts: ReviewCandidate[];
  updates: ReviewCandidate[];
  deletes: string[];
  /** Pending rows whose AI text is already in tn_rows (an approve whose
   *  resolve call was lost): recorded as approved, never deleted. */
  markApplied: Array<ReviewCandidate & { version: number }>;
  counts: PlanCounts;
  otherColumnsChanged: string[];
}

// TSV cells hold a literal two-character `\n`; notes a person edited in the
// editor hold real newlines. Compare on one form.
export function normalizeNoteBreaks(s: string): string {
  return s.replace(/\r\n/g, "\n").replace(/\\n/g, "\n");
}

const OTHER_COLUMNS = ["Reference", "SupportReference", "Quote", "Occurrence"] as const;

export function planNoteReviewImport(input: {
  branchRows: TsvRow[];
  baseRows: TsvRow[];
  editorRows: EditorRow[];
  existing: ExistingReview[];
}): NoteReviewPlan {
  // An ID that appears twice in either file has no single "its row", so the
  // planner cannot tell which copy the AI rewrote: skip it entirely.
  const dupIds = new Set<string>();
  for (const rows of [input.branchRows, input.baseRows]) {
    const seen = new Set<string>();
    for (const r of rows) {
      if (!r.ID) continue;
      const id = coerceRowId(r.ID);
      if (seen.has(id)) dupIds.add(id);
      seen.add(id);
    }
  }
  const baseById = new Map<string, TsvRow>();
  for (const r of input.baseRows) {
    if (r.ID) baseById.set(coerceRowId(r.ID), r);
  }
  const editorById = new Map(input.editorRows.map((r) => [r.id, r]));
  const existingById = new Map(input.existing.map((r) => [r.id, r]));
  const draftedIds = new Set(input.existing.filter((r) => r.status === "pending" && r.hasDraft).map((r) => r.id));

  const counts: PlanCounts = {
    branchRows: input.branchRows.length,
    unchanged: 0,
    created: 0,
    refreshed: 0,
    removed: 0,
    alreadyResolved: 0,
    hasDraft: 0,
    alreadyApplied: 0,
    changedSinceBase: 0,
    duplicateId: dupIds.size,
    markedApplied: 0,
    missingInEditor: 0,
    blankOnBranch: 0,
    addedOnBranch: 0,
    removedOnBranch: 0,
  };
  const otherColumnsChanged: string[] = [];
  const candidates = new Map<string, ReviewCandidate>();
  const branchIds = new Set<string>();
  const applied = new Map<string, ReviewCandidate & { version: number }>();

  for (const b of input.branchRows) {
    if (!b.ID) continue;
    const id = coerceRowId(b.ID);
    if (dupIds.has(id)) continue;
    branchIds.add(id);

    const base = baseById.get(id);
    if (!base) {
      counts.addedOnBranch++;
      continue;
    }
    const aiNote = b.Note ?? "";
    const baseNote = base.Note ?? "";
    if (aiNote === baseNote) {
      counts.unchanged++;
      continue;
    }
    // The apply PATCH rejects a blank note (422), so a blank rewrite is not
    // reviewable.
    if (aiNote.replace(/\\n/g, "\n").trim() === "") {
      counts.blankOnBranch++;
      continue;
    }
    // Only the Note is reviewed; the other columns are flagged so an admin can
    // see the AI touched more than it should have.
    if (OTHER_COLUMNS.some((col) => (b[col] ?? "") !== (base[col] ?? ""))) {
      otherColumnsChanged.push(id);
    }
    const editor = editorById.get(id);
    if (!editor || editor.deleted_at != null || editor.trashed_at != null) {
      counts.missingInEditor++;
      continue;
    }
    if (normalizeNoteBreaks(editor.note ?? "") === normalizeNoteBreaks(aiNote)) {
      counts.alreadyApplied++;
      applied.set(id, {
        id,
        chapter: editor.chapter,
        verse: editor.verse,
        ref_raw: editor.ref_raw,
        base_note: baseNote,
        ai_note: aiNote,
        master_note: editor.note ?? "",
        version: editor.version,
      });
      continue;
    }
    // A person may have changed this note after the AI copied it. Still a
    // proposal (the AI did rewrite it), but approving it would replace that
    // person's edit: the screen flags it and bulk approve skips it. Counted
    // below, only for rows this import inserts or refreshes.
    candidates.set(id, {
      id,
      chapter: editor.chapter,
      verse: editor.verse,
      ref_raw: editor.ref_raw,
      base_note: baseNote,
      ai_note: aiNote,
      master_note: editor.note ?? "",
    });
  }

  for (const id of baseById.keys()) {
    if (!branchIds.has(id) && !dupIds.has(id)) counts.removedOnBranch++;
  }

  const inserts: ReviewCandidate[] = [];
  const updates: ReviewCandidate[] = [];
  for (const cand of candidates.values()) {
    const existing = existingById.get(cand.id);
    const edited = normalizeNoteBreaks(cand.master_note) !== normalizeNoteBreaks(cand.base_note);
    if (existing === undefined) {
      inserts.push(cand);
      counts.created++;
      if (edited) counts.changedSinceBase++;
    } else if (existing.status === "pending" && existing.hasDraft) {
      // A saved draft is the reviewer's work: treated like a decided row.
      counts.hasDraft++;
    } else if (existing.status === "pending") {
      updates.push(cand);
      counts.refreshed++;
      if (edited) counts.changedSinceBase++;
    } else {
      counts.alreadyResolved++;
    }
  }

  // A pending proposal that is no longer a candidate (the AI changed its mind,
  // or the note was applied another way) goes away. Resolved rows stay.
  const deletes: string[] = [];
  const markApplied: Array<ReviewCandidate & { version: number }> = [];
  for (const e of input.existing) {
    if (e.status !== "pending" || candidates.has(e.id) || dupIds.has(e.id)) continue;
    if (draftedIds.has(e.id)) {
      // Kept as is, whether or not it is still a candidate (counted once).
      counts.hasDraft++;
      continue;
    }
    const hit = applied.get(e.id);
    if (hit !== undefined) {
      // Carries the branch's AI text too: what landed is this text, which may
      // differ from the ai_note an earlier import stored.
      markApplied.push(hit);
      counts.markedApplied++;
    } else {
      deletes.push(e.id);
      counts.removed++;
    }
  }

  return { inserts, updates, deletes, markApplied, counts, otherColumnsChanged };
}

export interface CompareCommit {
  sha: string;
  parents?: Array<{ sha?: unknown }>;
}

export type MergeBaseResult =
  | { sha: string }
  | { error: "no_changes" | "ambiguous" };

// Gitea's compare endpoint has no merge_base field, so derive it: the branch's
// own commits are the list; their parents that are not in the list are where
// the branch left master. Exactly one such parent (and a complete list) means
// a plain branch; anything else (merge commits, truncated list) is not safe
// to guess, so the admin passes `base` explicitly.
export function deriveMergeBase(
  commits: CompareCommit[],
  totalCommits: number,
): MergeBaseResult {
  if (totalCommits === 0) return { error: "no_changes" };
  if (commits.length !== totalCommits) return { error: "ambiguous" };
  const inList = new Set(commits.map((c) => c.sha));
  const outside = new Set<string>();
  for (const c of commits) {
    for (const p of c.parents ?? []) {
      // A parent without a string sha can't be read, so the base can't be trusted.
      if (typeof p?.sha !== "string") return { error: "ambiguous" };
      if (!inList.has(p.sha)) outside.add(p.sha);
    }
  }
  if (outside.size !== 1) return { error: "ambiguous" };
  return { sha: [...outside][0] };
}
