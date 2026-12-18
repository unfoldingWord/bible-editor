// Unit tests for the note-review import planner (noteReviewPlan.ts).
// Run from api/: node --experimental-strip-types --no-warnings src/noteReviewPlan.test.mjs
import { planNoteReviewImport, deriveMergeBase, splitTags } from "./noteReviewPlan.ts";

let failed = 0;
function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    failed++;
  } else {
    console.log(`  ok: ${msg}`);
  }
}

const tsv = (id, note, over = {}) => ({
  Reference: "1:1", ID: id, Tags: "", SupportReference: "", Quote: "", Occurrence: "1", Note: note, ...over,
});
const ed = (id, note, over = {}) => ({
  id, chapter: 1, verse: 1, ref_raw: "1:1", note, version: 1, deleted_at: null, trashed_at: null, ...over,
});
const plan = (o) => planNoteReviewImport({ branchRows: [], baseRows: [], editorRows: [], existing: [], ...o });

// Key safety rule: AI did not change the note, editor note differs (a human
// edited it after the branch was cut) -> never a proposal.
{
  const p = plan({
    branchRows: [tsv("aaaa", "orig")],
    baseRows: [tsv("aaaa", "orig")],
    editorRows: [ed("aaaa", "human edit later")],
  });
  assert(p.inserts.length === 0 && p.counts.unchanged === 1, "AI-unchanged note skipped even when editor note differs");
}

// Rewritten note becomes a candidate, with editor row's position fields.
{
  const p = plan({
    branchRows: [tsv("aaaa", "new")],
    baseRows: [tsv("aaaa", "orig")],
    editorRows: [ed("aaaa", "orig", { chapter: 3, verse: 7, ref_raw: "3:7" })],
  });
  assert(p.inserts.length === 1 && p.counts.created === 1, "rewritten note becomes an insert");
  const i = p.inserts[0];
  assert(i.base_note === "orig" && i.ai_note === "new" && i.chapter === 3 && i.verse === 7 && i.ref_raw === "3:7",
    "candidate carries base/ai notes and the editor row's ref");
}

// Blank branch note.
{
  const p = plan({
    branchRows: [tsv("aaaa", " \\n ")],
    baseRows: [tsv("aaaa", "orig")],
    editorRows: [ed("aaaa", "orig")],
  });
  assert(p.inserts.length === 0 && p.counts.blankOnBranch === 1, "blank branch note skipped and counted");
}

// A note a reviewer removed (row trashed, status removed) is left alone by a
// re-import: not deleted, not refreshed, not re-proposed.
{
  const p = plan({
    branchRows: [tsv("aaaa", "new")],
    baseRows: [tsv("aaaa", "orig")],
    editorRows: [ed("aaaa", "orig", { trashed_at: 1 })],
    existing: [{ id: "aaaa", status: "removed", hasDraft: false }],
  });
  assert(p.inserts.length === 0 && p.updates.length === 0 && p.deletes.length === 0 && p.markApplied.length === 0,
    "removed note untouched by re-import");
}

// Missing / deleted / trashed editor rows.
{
  const p = plan({
    branchRows: [tsv("aaaa", "n1"), tsv("bbbb", "n2"), tsv("cccc", "n3")],
    baseRows: [tsv("aaaa", "o"), tsv("bbbb", "o"), tsv("cccc", "o")],
    editorRows: [ed("bbbb", "o", { deleted_at: 5 }), ed("cccc", "o", { trashed_at: 5 })],
  });
  assert(p.inserts.length === 0 && p.counts.missingInEditor === 3, "missing, deleted and trashed editor rows skipped");
}

// alreadyApplied: literal \n in TSV vs real newline in D1.
{
  const p = plan({
    branchRows: [tsv("aaaa", "line one\\nline two")],
    baseRows: [tsv("aaaa", "old")],
    editorRows: [ed("aaaa", "line one\nline two")],
  });
  assert(p.inserts.length === 0 && p.counts.alreadyApplied === 1, "alreadyApplied matches literal \\n against real newline");
  const q = plan({
    branchRows: [tsv("aaaa", "x")],
    baseRows: [tsv("aaaa", "old")],
    editorRows: [ed("aaaa", "x")],
  });
  assert(q.counts.alreadyApplied === 1, "alreadyApplied on identical text");
}

// Existing rows.
{
  const p = plan({
    branchRows: [tsv("aaaa", "n1"), tsv("bbbb", "n2")],
    baseRows: [tsv("aaaa", "o"), tsv("bbbb", "o")],
    editorRows: [ed("aaaa", "o"), ed("bbbb", "o")],
    existing: [{ id: "aaaa", status: "approved", hasDraft: false }, { id: "bbbb", status: "pending", hasDraft: false }],
  });
  assert(p.inserts.length === 0 && p.updates.length === 1 && p.updates[0].id === "bbbb", "existing pending is refreshed");
  assert(p.counts.alreadyResolved === 1 && p.counts.refreshed === 1, "existing non-pending untouched and counted");
  assert(!p.updates.some((u) => u.id === "aaaa") && !p.deletes.includes("aaaa"), "non-pending row has no write");
}
{
  const p = plan({
    branchRows: [tsv("aaaa", "o")],
    baseRows: [tsv("aaaa", "o")],
    editorRows: [ed("aaaa", "o")],
    existing: [{ id: "aaaa", status: "pending", hasDraft: false }, { id: "bbbb", status: "kept", hasDraft: false }, { id: "cccc", status: "edited", hasDraft: false }],
  });
  assert(p.deletes.length === 1 && p.deletes[0] === "aaaa" && p.counts.removed === 1, "stale pending deleted; resolved rows never deleted");
}

// otherColumnsChanged.
{
  const p = plan({
    branchRows: [tsv("aaaa", "n", { Quote: "changed" }), tsv("bbbb", "n")],
    baseRows: [tsv("aaaa", "o"), tsv("bbbb", "o")],
    editorRows: [ed("aaaa", "o"), ed("bbbb", "o")],
  });
  assert(p.otherColumnsChanged.length === 1 && p.otherColumnsChanged[0] === "aaaa", "otherColumnsChanged lists the row");
  assert(p.inserts.length === 2, "otherColumnsChanged row is still a proposal");
}

// A pending row whose AI text already landed (resolve call lost) is marked
// applied with the editor's version, never deleted.
{
  const p = plan({
    branchRows: [tsv("aaaa", "new")],
    baseRows: [tsv("aaaa", "orig")],
    editorRows: [ed("aaaa", "new", { version: 4 })],
    existing: [{ id: "aaaa", status: "pending", hasDraft: false }],
  });
  assert(p.deletes.length === 0 && p.markApplied.length === 1 && p.markApplied[0].version === 4 && p.markApplied[0].ai_note === "new"
    && p.counts.markedApplied === 1, "pending row already applied is marked approved, not deleted");
}

// Human edited the note after the cut AND the AI rewrote it: still a proposal,
// counted so the import result says how many need care.
{
  const p = plan({
    branchRows: [tsv("aaaa", "ai text"), tsv("bbbb", "ai b")],
    baseRows: [tsv("aaaa", "orig"), tsv("bbbb", "orig b")],
    editorRows: [ed("aaaa", "orig plus human fix"), ed("bbbb", "orig b")],
  });
  assert(p.inserts.length === 2 && p.counts.changedSinceBase === 1, "changedSinceBase counts only notes edited after the cut");
}

// addedOnBranch / removedOnBranch.
{
  const p = plan({
    branchRows: [tsv("aaaa", "n"), tsv("zzzz", "brand new")],
    baseRows: [tsv("aaaa", "o"), tsv("gone", "o")],
    editorRows: [ed("aaaa", "o")],
  });
  assert(p.counts.addedOnBranch === 1 && p.counts.removedOnBranch === 1 && p.counts.branchRows === 2,
    "addedOnBranch / removedOnBranch / branchRows counts");
  assert(p.inserts.length === 1 && p.inserts[0].id === "aaaa", "added row is not a proposal");
}

// master_note: inserts and refreshes carry the editor row's current note.
{
  const p = plan({
    branchRows: [tsv("aaaa", "n1"), tsv("bbbb", "n2")],
    baseRows: [tsv("aaaa", "o"), tsv("bbbb", "o")],
    editorRows: [ed("aaaa", "master a"), ed("bbbb", "master b")],
    existing: [{ id: "bbbb", status: "pending", hasDraft: false }],
  });
  assert(p.inserts[0].id === "aaaa" && p.inserts[0].master_note === "master a", "insert carries master_note");
  assert(p.updates[0].id === "bbbb" && p.updates[0].master_note === "master b", "refresh of a pending row without a draft updates master_note");
}

// A pending row with a saved draft is left alone, like a decided row.
{
  const p = plan({
    branchRows: [tsv("aaaa", "ai changed again")],
    baseRows: [tsv("aaaa", "o")],
    editorRows: [ed("aaaa", "o")],
    existing: [{ id: "aaaa", status: "pending", hasDraft: true }],
  });
  assert(p.updates.length === 0 && p.inserts.length === 0 && p.deletes.length === 0 && p.markApplied.length === 0,
    "drafted row survives a re-import where the branch changed");
  assert(p.counts.hasDraft === 1 && p.counts.refreshed === 0, "drafted row counted as hasDraft, not refreshed");
}
{
  const p = plan({
    branchRows: [tsv("aaaa", "o")],
    baseRows: [tsv("aaaa", "o")],
    editorRows: [ed("aaaa", "o")],
    existing: [{ id: "aaaa", status: "pending", hasDraft: true }],
  });
  assert(p.deletes.length === 0 && p.counts.hasDraft === 1 && p.counts.removed === 0,
    "drafted row survives a re-import where it stopped being a candidate");
}
{
  const p = plan({
    branchRows: [tsv("aaaa", "new")],
    baseRows: [tsv("aaaa", "orig")],
    editorRows: [ed("aaaa", "new", { version: 4 })],
    existing: [{ id: "aaaa", status: "pending", hasDraft: true }],
  });
  assert(p.markApplied.length === 0 && p.deletes.length === 0 && p.counts.hasDraft === 1,
    "drafted row is not marked applied even when the AI text is already in the editor");
}

// deriveMergeBase.
{
  const r = deriveMergeBase([{ sha: "c2", parents: [{ sha: "c1" }] }, { sha: "c1", parents: [{ sha: "base" }] }], 2);
  assert(r.sha === "base", "single parent outside the list is the merge base");
  const m = deriveMergeBase([
    { sha: "m", parents: [{ sha: "c1" }, { sha: "other" }] },
    { sha: "c1", parents: [{ sha: "base" }] },
  ], 2);
  assert(m.error === "ambiguous", "merge commit with two outside parents is ambiguous");
  const t = deriveMergeBase([{ sha: "c1", parents: [{ sha: "base" }] }], 5);
  assert(t.error === "ambiguous", "truncated list is ambiguous");
  const z = deriveMergeBase([], 0);
  assert(z.error === "no_changes", "zero commits is no_changes");
}

// A1: duplicate IDs in branch or base are never proposed and never touch an existing row.
{
  const p = plan({
    branchRows: [tsv("aaaa", "n1"), tsv("aaaa", "n1b"), tsv("bbbb", "n2"), tsv("cccc", "n3")],
    baseRows: [tsv("aaaa", "o"), tsv("bbbb", "o"), tsv("bbbb", "o2"), tsv("cccc", "o")],
    editorRows: [ed("aaaa", "o"), ed("bbbb", "o"), ed("cccc", "o")],
    existing: [{ id: "aaaa", status: "pending", hasDraft: false }, { id: "bbbb", status: "pending", hasDraft: false }],
  });
  assert(p.inserts.length === 1 && p.inserts[0].id === "cccc", "duplicate IDs (branch or base) are not proposed");
  assert(p.updates.length === 0 && p.deletes.length === 0 && p.markApplied.length === 0, "duplicate IDs: existing rows neither refreshed nor deleted");
  assert(p.counts.duplicateId === 2, "duplicateId counts distinct duplicated IDs");
}

// A6: changedSinceBase counts only rows the import inserts or refreshes.
{
  const p = plan({
    branchRows: [tsv("aaaa", "ai a"), tsv("bbbb", "ai b"), tsv("cccc", "ai c")],
    baseRows: [tsv("aaaa", "o"), tsv("bbbb", "o"), tsv("cccc", "o")],
    editorRows: [ed("aaaa", "human a"), ed("bbbb", "human b"), ed("cccc", "human c")],
    existing: [
      { id: "aaaa", status: "approved", hasDraft: false },
      { id: "bbbb", status: "pending", hasDraft: true },
      { id: "cccc", status: "pending", hasDraft: false },
    ],
  });
  assert(p.counts.changedSinceBase === 1 && p.updates.length === 1 && p.updates[0].id === "cccc",
    "changedSinceBase ignores resolved and drafted rows");
}

// A7: any parent without a string sha makes the base ambiguous.
{
  const r = deriveMergeBase([{ sha: "c1", parents: [{}] }], 1);
  assert(r.error === "ambiguous", "parent without a sha is ambiguous, not a base");
  const q = deriveMergeBase([{ sha: "c1", parents: [{ sha: 5 }, { sha: "base" }] }], 1);
  assert(q.error === "ambiguous", "a malformed parent next to a good one is still ambiguous");
}

// The AI's type comes with the rewrite; the type alone is not an "other column".
{
  const p = plan({
    branchRows: [tsv("aaaa", "new", { SupportReference: "rc://*/ta/man/translate/figs-explicit" })],
    baseRows: [tsv("aaaa", "orig", { SupportReference: "rc://*/ta/man/translate/figs-idiom" })],
    editorRows: [ed("aaaa", "orig", { support_reference: "rc://*/ta/man/translate/figs-idiom" })],
  });
  assert(p.inserts.length === 1 && p.inserts[0].ai_support_reference === "rc://*/ta/man/translate/figs-explicit",
    "a changed type is stored as the AI's type");
  assert(p.counts.retyped === 1 && p.otherColumnsChanged.length === 0, "retyped counted, not an other-column change");
}
// Same type on the branch: ai_support_reference stays null.
{
  const p = plan({
    branchRows: [tsv("aaaa", "new", { SupportReference: "x" })],
    baseRows: [tsv("aaaa", "orig", { SupportReference: "x" })],
    editorRows: [ed("aaaa", "orig")],
  });
  assert(p.inserts[0].ai_support_reference === null && p.inserts[0].ai_tags === null, "unchanged type and blank tags store null");
}
// Tags only: queued as flagged, never "already applied".
{
  const p = plan({
    branchRows: [tsv("aaaa", "orig", { Tags: "human review" })],
    baseRows: [tsv("aaaa", "orig")],
    editorRows: [ed("aaaa", "orig")],
  });
  assert(p.inserts.length === 1 && p.counts.flagged === 1 && p.counts.alreadyApplied === 0,
    "a tagged, unchanged note is queued as flagged");
  assert(p.inserts[0].ai_note === "orig" && p.inserts[0].ai_tags === "human review", "flagged row carries the tags and its own text");
}
// Rewrite with tags keeps the tags.
{
  const p = plan({
    branchRows: [tsv("aaaa", "new", { Tags: "human review; needs alternate translation" })],
    baseRows: [tsv("aaaa", "orig")],
    editorRows: [ed("aaaa", "orig")],
  });
  assert(p.inserts[0].ai_tags === "human review; needs alternate translation" && p.counts.flagged === 0, "rewrite keeps its tags");
}
// Text landed but the AI's type did not: still a proposal.
{
  const p = plan({
    branchRows: [tsv("aaaa", "new", { SupportReference: "b" })],
    baseRows: [tsv("aaaa", "orig", { SupportReference: "a" })],
    editorRows: [ed("aaaa", "new", { support_reference: "a" })],
  });
  assert(p.inserts.length === 1 && p.counts.alreadyApplied === 0, "text in the note without the AI type is not applied");
  const q = plan({
    branchRows: [tsv("aaaa", "new", { SupportReference: "b" })],
    baseRows: [tsv("aaaa", "orig", { SupportReference: "a" })],
    editorRows: [ed("aaaa", "new", { support_reference: "b" })],
  });
  assert(q.inserts.length === 0 && q.counts.alreadyApplied === 1, "text and AI type both in the note: already applied");
}
// Tags only, but someone edited the note after the AI's copy: still queued
// (flagged), and the edit is counted so the screen can show it.
{
  const p = plan({
    branchRows: [tsv("aaaa", "orig", { Tags: "human review" })],
    baseRows: [tsv("aaaa", "orig")],
    editorRows: [ed("aaaa", "human edit later")],
  });
  assert(p.inserts.length === 1 && p.counts.flagged === 1 && p.counts.changedSinceBase === 1 && p.counts.alreadyApplied === 0,
    "flagged note edited since base: queued, counted as changed");
  assert(p.inserts[0].master_note === "human edit later", "flagged row records the edited note as master");
}
// Type-only change whose type is already in an edited note: already applied.
{
  const p = plan({
    branchRows: [tsv("aaaa", "orig", { SupportReference: "b" })],
    baseRows: [tsv("aaaa", "orig", { SupportReference: "a" })],
    editorRows: [ed("aaaa", "edited later", { support_reference: "b" })],
  });
  assert(p.counts.alreadyApplied === 1 && p.inserts.length === 0, "type-only change with its type in the note is applied");
}
// A line-break form change alone is not a rewrite.
{
  const p = plan({
    branchRows: [tsv("aaaa", "one\\ntwo")],
    baseRows: [tsv("aaaa", "one\ntwo")],
    editorRows: [ed("aaaa", "one\ntwo")],
  });
  assert(p.counts.unchanged === 1 && p.inserts.length === 0, "line-break form alone is unchanged");
}
// A blank note is never queued, even for a type-only change.
{
  const p = plan({
    branchRows: [tsv("aaaa", "", { SupportReference: "b" })],
    baseRows: [tsv("aaaa", "", { SupportReference: "a" })],
    editorRows: [ed("aaaa", "")],
  });
  assert(p.counts.blankOnBranch === 1 && p.inserts.length === 0, "blank type-only change skipped");
}
assert(JSON.stringify(splitTags(" human review;needs alternate translation; human review ;")) ===
  JSON.stringify(["human review", "needs alternate translation"]), "splitTags trims, drops blanks and repeats");

if (failed) {
  console.error(`\n${failed} failure(s)`);
  process.exit(1);
}
console.log("\nall ok");
