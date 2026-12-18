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
  /** The note's type now (absent in older tests: read as unknown). */
  support_reference?: string | null;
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
  /** The branch's type, only when the AI changed it; null = type kept. */
  ai_support_reference: string | null;
  /** The branch's Tags cell, only when the AI added or changed it; null = none. */
  ai_tags: string | null;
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
  /** Rows the AI only tagged (Note and type unchanged): queued as "flagged, not rewritten". */
  flagged: number;
  /** Rewrites whose type the AI also changed. */
  retyped: number;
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

// SupportReference and Tags are reviewed too (the AI type is proposed with the
// text; tags show on the screen), so they are not "other" columns.
// A Tags cell ("human review; needs alternate translation") as its tags, in
// order, without blanks or repeats.
export function splitTags(cell: string | null | undefined): string[] {
  const out: string[] = [];
  for (const t of (cell ?? "").split(";")) {
    const tag = t.trim();
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out;
}

const OTHER_COLUMNS = ["Reference", "Quote", "Occurrence"] as const;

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
    flagged: 0,
    retyped: 0,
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
    // Line-break form alone (\n vs a real break) is not a change.
    const noteChanged = normalizeNoteBreaks(aiNote) !== normalizeNoteBreaks(baseNote);
    const aiType = (b.SupportReference ?? "") !== (base.SupportReference ?? "") ? (b.SupportReference ?? "") : null;
    const tags = (b.Tags ?? "").trim();
    const aiTags = tags !== "" && tags !== (base.Tags ?? "").trim() ? tags : null;
    if (!noteChanged && aiType === null && aiTags === null) {
      counts.unchanged++;
      continue;
    }
    // The apply PATCH rejects a blank note (422), so a blank rewrite is not
    // reviewable.
    if (aiNote.replace(/\\n/g, "\n").trim() === "") {
      counts.blankOnBranch++;
      continue;
    }
    // Only the Note, its type and the tags are reviewed; the other columns are
    // flagged so an admin can see the AI touched more than it should have.
    if (OTHER_COLUMNS.some((col) => (b[col] ?? "") !== (base[col] ?? ""))) {
      otherColumnsChanged.push(id);
    }
    const editor = editorById.get(id);
    if (!editor || editor.deleted_at != null || editor.trashed_at != null) {
      counts.missingInEditor++;
      continue;
    }
    // Only tagged: a person is asked to look at the note as it is.
    const flaggedOnly = !noteChanged && aiType === null;
    const typeLanded =
      aiType === null || (editor.support_reference !== undefined && (editor.support_reference ?? "") === aiType);
    // A type-only change has landed once its type is in the note, whatever the text.
    const textLanded = !noteChanged || normalizeNoteBreaks(editor.note ?? "") === normalizeNoteBreaks(aiNote);
    if (!flaggedOnly && typeLanded && textLanded) {
      counts.alreadyApplied++;
      applied.set(id, {
        id,
        chapter: editor.chapter,
        verse: editor.verse,
        ref_raw: editor.ref_raw,
        base_note: baseNote,
        ai_note: aiNote,
        master_note: editor.note ?? "",
        ai_support_reference: aiType,
        ai_tags: aiTags,
        version: editor.version,
      });
      continue;
    }
    if (flaggedOnly) counts.flagged++;
    else if (aiType !== null) counts.retyped++;
    candidates.set(id, {
      id,
      chapter: editor.chapter,
      verse: editor.verse,
      ref_raw: editor.ref_raw,
      base_note: baseNote,
      ai_note: aiNote,
      master_note: editor.note ?? "",
      ai_support_reference: aiType,
      ai_tags: aiTags,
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
