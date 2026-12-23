// Non-destructive per-chapter, per-resource re-import from Door43.
//
// The bootstrap path (bookImport.ts) wipes the book and re-inserts. This
// module is the maintenance lane: pull fresh content from DCS for selected
// chapters / resources without clobbering rows a translator has edited.
//
// Don't-clobber rule (canonical): a row is "safe to overwrite" iff no HUMAN
// owns it. Two admissible cases (see isReimportableRow in reimportClassify.ts):
//   1. pristine — never touched at all (updated_by IS NULL), plus the human-owned
//      protections clear:
//        tn:  deleted_at IS NULL AND trashed_at IS NULL AND preserve = 0 AND hint = 0
//        tq:  deleted_at IS NULL
//        twl: deleted_at IS NULL
//      (trashed_at: a note pending deletion is never overwritten/resurrected by a
//      reimport — it's promoted to a deleted_at tombstone by the nightly job.)
//   2. AI-only — the AI pipeline wrote the row (so updated_by is the pipeline
//      starter's id) but no human has edited it since: the latest content-bearing
//      edit_log entry is source='ai_pipeline'. This coarse signal is what the AI
//      pipeline sweep (pipelineImport.ts deleteUnkeptTns) used before #1152 PR B;
//      the sweep now uses classifyKept (keptNotes.ts) and this reimport rule
//      stays deliberately more conservative (it keeps more). An AI-only row is
//      re-seeded from master exactly like a pristine one AND reclaimed to
//      master-owned (updated_by → NULL), counted as `reimported_ai` (NOT the
//      misleading `skipped_edited`). Its write is guarded by version-CAS + the
//      same protection re-assertion so a human edit landing mid-import can't be
//      clobbered (a human PATCH bumps version and writes a null/manual-source
//      edit_log row, so the row stops being AI-only).
// A genuinely human-edited row (latest edit_log source null/manual) is SKIPPED,
// not merged or warned about.
//
// This distinction closes the recurring "N skipped (already edited)" mislabel on
// every AI-touched book: before, updated_by != null alone marked a row edited, so
// AI-generated rows no human had touched were never re-seeded from master.
//
// Concurrency:
//   - book_import_locks is reused (per-book serialization). A second caller
//     gets 409 in_progress.
//   - Active AI pipelines on a chapter cause that chapter to be skipped
//     (counted as skipped_locked) — the AI run would overwrite us anyway.
//   - The UPDATE-WHERE-pristine predicate is the real race guard: if a user
//     edits mid-import, their PATCH bumps updated_by and our UPDATE matches
//     0 rows. No SELECT-then-UPDATE window.

import type { Env } from "./index";
import type { WorkflowStep } from "cloudflare:workers";
import {
  dcsUrls,
  dcsResourceFile,
  dcsRawUrl,
  fileCommitSha,
  fetchText,
  fetchDcsMasterTextVerified,
  fetchHumanTouchedRefs,
  fetchCommitParents,
  listMasterCommitsSince,
  repoHeadCommitSha,
  NT_BOOKS,
  type MasterCommitPage,
} from "./dcsSources";
import {
  classifyMasterCommit,
  compactLineage,
  LINEAGE_EVIDENCE_CAP,
  LINEAGE_REFINE_MAX_HUMAN_COMMITS,
  humanCommitEvidenceClause,
  stripHumanCommitEvidence,
  masterMayHoldHumanEdit,
  masterMayHoldHumanEditForVerse,
  summarizeLineage,
  completeHumanRefEvidenceTouches,
  humanRefEvidenceAtRef,
  type ClassifiedCommit,
  type HumanRefEvidence,
  type MasterLineageSummary,
} from "./masterLineage.ts";
import { readLedgerMasterLineage } from "./masterLineageLedger.ts";
import { DCS_POLL_FETCH_TIMEOUT_MS } from "./dcsCommitPoll.ts";
import {
  findOurMergeForPr,
  gitBlobShaOrNull,
  judgeLineageStampAncestry,
  judgeOwnPublishDecline,
  recognizeOwnPublish,
  type OwnPublishDeclineVerdict,
  type OwnPublishResult,
} from "./ownPublish";
import { fileBlobShaAtCommit } from "./dcsSources";
import {
  collectSourceWords,
  extractVersesForRange,
  healReplacementChars,
  makeVerseSortOrder,
  parseTsv,
  reconcileSourceAttrsFromMaster,
  refParts,
  type SourceWord,
  type VerseExtract,
} from "./importParsers";
import { bookChapterLocks, lockedResourcesForChapter, lockedResourceFor } from "./chapterLock";
import { coerceRowId } from "./rowId";
import { planTnContentDedup } from "./tnDedup";
import { isCatastrophicTsvShrink } from "./shrinkGuard";
import {
  classifyReimportRow,
  isReimportableRow,
  computeEditedFieldMerge,
  isReissuedTombstone,
  AI_SOURCE,
  preservedRowMasterAuthor,
  type PreservedRowMasterAuthor,
} from "./reimportClassify";
import {
  classifyTsvRefMove,
  tsvRefMoved,
  computeTsvMerge,
  detectTornTsvRef,
  advanceTsvBaseThroughSyncWrites,
  foldTsvBase,
  foldTsvRefBase,
  TSV_ANCESTOR_ACTIONS_SQL,
  type TsvMergeSide,
  type TsvRefSide,
  type TsvEditLogEntry,
} from "./tsvMerge.ts";
import {
  shouldRecordResourceSync,
  isSystemicMergeRefusal,
  isKeptOverDoor43AtScale,
  computeWithholdReason,
} from "./reimportSyncGate";
import { recordSyncWithhold, clearSyncWithhold } from "./syncWithholds";
import { evaluateStaleBaseReplacement, type StaleBaseHold } from "./staleBaseGate";
import { recordStaleBaseHold, raiseStaleBaseHoldAlert, clearStaleBaseHold } from "./staleBaseHolds";
import { computeTwlSortOrderUpdates } from "./twlCanonicalOrder";
import { applyTwlSortOrderUpdates } from "./twlSortOrderApply";
import { orderChangedChapters, planVerseSortOrders, verseOrderKey, type IncomingOrderRow, type LiveOrderRow, type VerseOrderPlan } from "./tsvVerseOrder";
import {
  MIRROR_KEPT,
  MIRROR_NON_CONTENT_ACTIONS,
  planLockedMirror,
  type MirrorKeepReason,
  type MirrorMasterRow,
  type MirrorStoredRow,
} from "./lockedMirror.ts";
import { loadTwTitles } from "./twTitles";
import { loadTwlOrderLocks } from "./twlOrderLocks";
import type { TwlRow, VerseRow, CheckLane } from "./types";
import {
  collapseWhitespaceForCompare,
  computeVerseMerge,
  type VerseMergeAction,
  verseContentConverged,
  type VerseMergeResult,
} from "./verseMerge.ts";
import { NO_BASE_REF_DISPLAY, type NoBaseVerseRef } from "./verseMergeEditorAlerts.ts";
import { verseContentJsonFromPayload } from "./verseHistory.ts";
import { canonizeAlignmentSource } from "./canonizeHebrew.ts";
// The export's own renderer, used ONLY as a read-only comparison oracle by
// isNormalizedNoopVerseWrite (issue #609). export.ts does not import this module,
// so this stays a one-way dependency.
import { buildUsfm } from "./export.ts";
import {
  recordVerseMergeConflicts,
  confirmAdoptedConflicts,
  deleteLostAdoptionConflicts,
  raiseVerseMergeConflictAlert,
  resolveConvergedVerseMergeConflicts,
  activeKeptVerseMergeConflictRefs,
  rollBackDeadAttemptConflicts,
  settleLandedConflictStmt,
  STALE_SPECULATION_SECONDS,
} from "./verseMergeConflicts.ts";
import { refineAdoptConflictForVisibleChange } from "./visibleAdoptionChange.ts";
import { lanesForAdoption, reopenLaneChecksBulk } from "./laneReopen.ts";
import { appendSystemRecord, reconcileReviewAlert, resolveReviewAlert, reviewConditionKey } from "./reviewAlerts.ts";
// Issue #686: the row-level "what/where/who" provenance columns (migration
// 0060). `door43Actor` is the ONLY way this file names a Door43 commit author —
// never build that string by hand — and it is measured-or-nothing: it names an
// author only when THIS run's lineage actually found one (see rowProvenance.ts
// for the full attribution-honesty rule this repo already enforces elsewhere).
import {
  provenanceSet,
  provenanceValues,
  door43Actor,
  DOOR43_ACTOR_UNMEASURED,
  type RowProvenance,
} from "./rowProvenance.ts";
// REIMPORT_CHAPTER_CHUNK / reimportChunkBoundaries live in their own
// zero-dependency module (reimportChunkPlan.ts) so the chunk-boundary math —
// including the chapter-0 handling — is unit-testable directly under plain
// node; re-exported below so every existing internal/external reference keeps
// working unchanged.
import { REIMPORT_CHAPTER_CHUNK, reimportChunkBoundaries } from "./reimportChunkPlan";
import {
  DELETE_VERSE_LANE_CHECKS_RANGE_SQL,
  DELETE_VERSE_STATUSES_RANGE_SQL,
  findOverlappingRanges,
  formatVerseRange,
  hasVerseObjectsArray,
  isBridge,
  mergeVerseObjects,
  verseRangeEnd,
  verseVersionFloorSql,
} from "./verseBridge.ts";
import { isAboveBoundary, planStructure, structureKey, type StructureAdoption, type StructuralEdit } from "./verseStructure.ts";
import { effectiveBookLock } from "./bookLock.ts";
import { EDIT_LOG_RETENTION_SECONDS } from "./editLogSweep.ts";

export type Resource = "ult" | "ust" | "tn" | "tq" | "twl";

export const ALL_RESOURCES: readonly Resource[] = ["ult", "ust", "tn", "tq", "twl"];

export { REIMPORT_CHAPTER_CHUNK, reimportChunkBoundaries };

// Max statements per env.DB.batch() write. D1 caps a batch at 100 statements and
// 100 bound params per statement; 90 stays safely under both. The batched
// applyTsvRows / applyVerseRows paths exist to keep the nightly DCS→D1 sync under
// the per-invocation subrequest cap — DO NOT revert them to a per-row loop. That
// exact regression (PR #180 batched them → a later refactor un-batched them →
// PR #195 re-batched) silently reintroduced the cap once. See bookReimport's
// section header + the nightly-sync-subrequest-cap entry in STATE.md
// (Lessons learned).
// Row table per TSV kind. Every other statement in this file hard-codes its
// table inside a per-kind branch; the flag clear (issue #588) is identical for
// all three, so it interpolates from here rather than repeating itself.
const TSV_TABLE: Record<"tn" | "tq" | "twl", string> = {
  tn: "tn_rows",
  tq: "tq_rows",
  twl: "twl_rows",
};

const WRITE_BATCH = 90;

export interface ReimportCounts {
  updated: number;
  // AI-only rows (written by the AI pipeline, never human-edited) that were
  // overwritten from master and reclaimed to master-owned (updated_by → NULL).
  // Tracked separately from `updated` (pristine rows) so the summary can say
  // "N refreshed (AI-generated)" instead of the old, misleading "N skipped
  // (already edited)". See isReimportableRow / the header don't-clobber rule.
  reimported_ai: number;
  inserted: number;
  // Pristine rows soft-deleted because master no longer carries their id. Only
  // the TSV resources populate this (verses are never row-deleted on reimport).
  deleted: number;
  // TSV rows that stayed human-owned (updated_by untouched) but had one or
  // more never-human-owned or whitespace-only fields (tags; note/question/
  // response when the only difference is incidental whitespace) synced in
  // from master. See computeEditedFieldMerge in reimportClassify.ts. Distinct
  // from skipped_edited/reimported_ai — the row is neither a no-op skip nor
  // reclaimed to master ownership.
  merged_fields: number;
  // Pristine tn/tq/twl row whose CONTENT matched master exactly but whose
  // sort_order did not, and whose order master owns (tq, or a tn/twl row with
  // no stored sort_order to preserve — see classifyReimportRow's
  // preserveLocalOrder). Written via a version-neutral sort_order-only
  // statement — no version bump, no edit_log row, same shape as the
  // ref_moved flag clear — because a reordering is not a translator-visible
  // content change and must not cost an open editor's If-Match a 409 (issue
  // #610). Tracked separately from `updated` so a run summary can tell "N
  // rows' content changed" from "N rows just moved".
  reordered: number;
  skipped_edited: number;
  skipped_locked: number;
  // Chapters skipped this run because an active AI pipeline job held the
  // chapter lock — DISTINCT from skipped_locked, which also counts row-level
  // prune skips (softDeleteRemovedTsvRows) that are not a sync-freshness
  // concern. Together with prune_locked below, this gates the (book,
  // resource) watermark stamp — see shouldRecordResourceSync / the EZK 40
  // incident at the sync step.
  chapters_locked: number;
  // Row-level prune skips this run because an active AI pipeline job held
  // the chapter lock during softDeleteRemovedTsvRows (the reimport-prune-*
  // Workflow step, a LATER step than the chunk-apply steps that populate
  // chapters_locked above). A lock that starts after the chunk step finishes
  // but is still held during the prune step leaves chapters_locked === 0 —
  // the apply phase never saw it — yet the prune for that chapter never ran,
  // so the row-deletion side of this resource's sync is still stale. Gate on
  // BOTH counters, not just chapters_locked, or the watermark can still be
  // stamped for a resource whose prune phase was incomplete.
  prune_locked: number;
  skipped_noop: number;
  // Issue #609. A PRISTINE (updated_by IS NULL) or AI-ONLY verse whose incoming
  // master bytes differ from D1's, but where BOTH the stableKey lens AND the
  // export's own renderer say the difference is invisible — render round-trip
  // whitespace, a marker's `nextChar` flipping " " <-> "\n", target-`\w` occurrence
  // renumbering, empty-vs-absent text nodes. No write, no version bump, no
  // edit_log row. See isNormalizedNoopVerseWrite for why both conditions are
  // required.
  //
  // Why it is separate from `skipped_noop`: that counter means "master and D1 are
  // byte-identical", a fact nobody has to think about. This one means "we chose
  // NOT to store a real byte difference" — weaker than it sounds, since the render
  // check proves the export emits the same bytes either way, but still a decision
  // rather than an observation, and one worth being able to see. Folding the two
  // together would hide it, which is the failure mode STATE.md's "absent
  // measurement is not evidence" lesson is about — so this counter is ALSO
  // reported by summarizeReimport (web/src/lib/reimportSummary.ts) and logged with
  // its refs on the nightly path, not just dumped in the admin counters. verses
  // only — TSV rows have their own lens (tsvMerge.ts) on their own paths.
  skipped_normalized: number;
  // Incoming row not inserted because an identical-content row already exists
  // (Guard 2, content-dedup). Tracked separately from skipped_noop so the guard
  // firing is visible in the reimport summary / logs.
  skipped_dup: number;
  // ── Issue #427, option 2: the silent tombstone-PK drop, made visible ──────
  //
  // A master row this run intended to INSERT whose `INSERT ... ON CONFLICT(id,
  // book) DO NOTHING` wrote 0 rows — the (book, id) slot was already taken by a
  // row the in-memory diff didn't see (in practice a tombstone; soft deletes
  // keep their primary key forever). Previously folded into `skipped_noop` with
  // a "raced" comment, which asserted a cause the code had not measured. The
  // narrower of the two drop routes: applyTsvRows' `existing` read does NOT
  // filter `deleted_at IS NULL`, so a known tombstone reaches the tombstone
  // branch below and never gets here — this counter is the backstop for a slot
  // taken between the read and the insert.
  conflict_skipped: number;
  // A master row dropped by the TOMBSTONE branch of applyTsvRows where master
  // carries that id at a DIFFERENT reference than the tombstone holds — i.e.
  // the id has been reissued to a genuinely different row, so master's row is
  // real and is being silently lost. This is the route the 1CH 23 tQ incident
  // actually took (six ids tombstoned at 1CH 5:x, reissued by bp-assistant at
  // 1CH 23:x, dropped with no error and no counter while the watermark
  // certified the book in sync). See isReissuedTombstone in reimportClassify.ts
  // for the discriminator and why a SAME-reference tombstone is deliberately
  // NOT counted (that skip is what preserves a delete pending export).
  //
  // These rows are ALSO counted in `skipped_edited`, which is left untouched so
  // no existing reader changes meaning; this is the specific, gating subset of
  // it. (`skipped_noop` DID change meaning: the PK-conflict case used to be
  // folded into it and no longer is. Readers: reimportSummary.ts's "N unchanged"
  // and AdminPanel's counter dump.)
  //
  // Issue #427's option 1 (reclaim a reissued id) has SHIPPED — see
  // `tombstone_reclaimed` below and the tombstone branch of applyTsvRows. This
  // counter no longer means "master's row was dropped and we only reported it";
  // for a reissued tombstone the reimport now ATTEMPTS the reclaim in the same
  // run, and `tombstone_blocked` only still increments for that row when the
  // reclaim itself lost the version-CAS race (something touched the tombstoned
  // row between the read and the write) — a residual, expected-to-self-heal-on-
  // retry case, kept here rather than silently dropped so a lost race is never
  // quieter than the pre-reclaim behavior. `conflict_skipped` above is unrelated
  // to reclaim (it's the INSERT-path race) and still behaves exactly as before.
  //
  // NOTE the asymmetry with tsvMerge.ts's `tsvRefMoved`, which answers a
  // similar-sounding question for LIVE rows and also withholds (via
  // apply_incomplete). The two deliberately differ: tsvRefMoved treats any
  // ref_raw difference as a move, including whitespace and a null-vs-populated
  // ref_raw, because for a live row the safe direction is to flag. Here the safe
  // direction is the opposite — a false positive used to freeze the book's
  // export with no automatic release; now it drives an actual reclaim instead
  // (see isReissuedTombstone's KNOWN FALSE POSITIVE note in reimportClassify.ts
  // for what that means) — so isReissuedTombstone normalizes whitespace and
  // falls back to chapter/verse. Keep them separate; do not "unify" one into the
  // other without re-deciding which direction each should fail.
  tombstone_blocked: number;
  // ── Issue #427, option 1: reclaim a reissued tombstone's slot ────────────────
  //
  // A tombstoned row master's file now carries at a DIFFERENT reference (see
  // isReissuedTombstone) — the exact condition that used to only increment
  // tombstone_blocked and freeze the export — is now RECLAIMED: master's
  // incoming row is written into the freed-up (book, id) slot (deleted_at
  // cleared, content/ref/chapter/verse/sort_order set to master's, version
  // bumped, updated_by reset to NULL so the row is master-owned going forward).
  // The old tombstoned row's content and protection flags (trashed_at/preserve/
  // hint/updated_by) are irrelevant to this decision — master's new row is a
  // completely different logical entity being written into a slot the old row
  // merely happened to vacate, not a continuation of it. See the "Batch the
  // reclaims" write site for the CAS guard this relies on, and the lost-CAS
  // fallback that still counts tombstone_blocked (never a silent drop).
  // Audited as "create" (edit_log): from this slot's new life's perspective,
  // master's row IS a fresh row. Does NOT gate the watermark by itself — a
  // landed reclaim means master's content IS now in D1, so there is nothing
  // left to withhold for; only the lost-CAS fallback (tombstone_blocked) does.
  tombstone_reclaimed: number;
  // Human-readable identification of the rows the two counters above dropped —
  // resource, id, and both references. Capped at BLOCKED_SAMPLE_CAP because the
  // failure mode is a whole book's ids being re-minted at once, and this rides
  // in a Workflow step result and an alert message. Diagnostic ONLY: it is not
  // consulted by any gate, so a truncated or absent list can never change a
  // watermark decision — the counters do that. It exists because withholding a
  // watermark with no automatic release (see the reimport-sync step) is only
  // actionable if a human is told WHICH rows to go fix.
  blocked_samples?: string[];
  // Pristine tombstone that master still carries, brought back to life because
  // an earlier reimport prune had erroneously soft-deleted it (the HAB tn
  // truncated-fetch incident). Human-deleted/trashed rows are never resurrected.
  resurrected: number;
  // Edited verse (updated_by != null) whose SOURCE-owned `\zaln-s` attributes
  // (x-content/x-lemma/x-morph) were reconciled from master while preserving the
  // translator's target text + grouping. Stops the nightly export from reverting
  // a curated original-language fix on an edited verse (the NUM 20–22 incident).
  // verses only — TSV rows have no source attrs.
  source_attr_reconciled: number;
  // Source-attr divergence on an edited verse that could NOT be uniquely
  // reconciled (master ambiguous for the source key). Left as-is, logged so the
  // residual potential clobber is visible. Normally zero.
  source_attr_divergent: number;
  // Issue #641: edited verses whose master copy had not moved since our own
  // confirmed publish (keep_master_unchanged / keep_converged), so the
  // source-attr reconcile was skipped. Counted so the suppression stays
  // visible: a spike here means ancestor recovery is over-reporting
  // "master unchanged", not that there was nothing to reconcile.
  source_attr_reconcile_skipped: number;
  // twl rows whose sort_order was rewritten by the canonical post-pass to match
  // the ULT-position ordering (the same order the nightly export computes). Lets
  // the reimport adopt canonical order back into D1 for content-identical rows
  // that classifyReimportRow otherwise preserves as a local reorder. Book-level
  // pass, tallied onto perResource.twl.
  twl_reordered: number;
  // Verse OR TSV row whose content was adopted from master via a three-way
  // merge — either action "adopt" (master moved, we didn't) or "adopt_conflict"
  // (both moved; master won, flagged for review — see merge_conflicts).
  // Incremented only when the version-CAS write actually landed. verses use
  // computeVerseMerge (verseMerge.ts); tn/tq/twl use computeTsvMerge
  // (tsvMerge.ts). See the 1CH incident this class of fix addresses.
  merge_adopted: number;
  // Verse flagged for human review after a merge: action "adopt_conflict"
  // (both D1 and master moved since the ancestor) or "keep_alignment_refused"
  // (adopting master would lose alignment). Deliberately EXCLUDES a clean
  // "adopt" (master moved, we didn't) and "adopt_no_visible_change" (issue
  // #633: both sides moved by stableKey but plain text + alignment groups
  // match) — those need no human judgment, so they are recorded in
  // verse_merge_conflicts as an audit trail only (see
  // recordVerseMergeConflicts) but never counted here or in the banner alert.
  // Recording is best-effort — see merge_record_failed for when it fails. An
  // "adopt_conflict" whose version-CAS write was LOST is not counted or
  // recorded: nothing was overwritten, so there is nothing yet for a human to
  // recover. verses AND tsv — for tn/tq/twl an adopt_conflict sets the row's
  // review_kind/review_reason (migration 0047), surfaced by the cleanup chip
  // (lint.ts) rather than the verse banner.
  merge_conflicts: number;
  // The rows this run flagged for HUMAN review as a merge conflict — exactly what
  // the "Pull from Door43" summary renders as "flagged for review (merge
  // conflict)". Its own counter, not merge_conflicts minus merge_kept_ai, because
  // that subtraction was never valid on the TSV side: there merge_conflicts counts
  // only an adopting write while a kept-ALONE row lands in merge_kept_ai and
  // nowhere in merge_conflicts — so one master-wins flag plus one kept-alone row
  // cancelled to zero and hid a real flag (#706). Counts:
  //   - TSV: an adopt_conflict write that actually landed (master won the
  //     contested field), EXCLUDING a mixed row that also kept a contested field
  //     for D1 (keptAiConflict) — that row mints no review flag.
  //   - verses: every landed liveConflict, i.e. adopt_conflict PLUS the
  //     D1-kept-but-flagged outcomes (keep_alignment_refused,
  //     source_attr_divergent, keep_local_structure). This matches the pre-#706
  //     render for verses exactly.
  // Never counts keep_ai_master (that is merge_kept_ai, its own summary line).
  // Since #749 the verse side no longer records that action at all, so both sides
  // now agree: a kept-alone outcome is in merge_kept_ai and nowhere else.
  merge_master_wins: number;
  // Verse whose merge resolved to "adopt", but the bytes that would actually be
  // STORED turned out identical to the bytes already stored — so nothing was
  // written at all (issue #539). Not folded into skipped_noop: a plain no-op
  // never reached a merge, and this counter is the only way to see how often the
  // sync decides to adopt something D1 already holds. It must NOT withhold the
  // watermark the way a lost-CAS adoption does: D1 already holds master's bytes
  // for this verse, so nothing is stale for the export to revert and there is
  // nothing to retry.
  //
  // VERSES ONLY, deliberately. The TSV edited-write path cannot produce this
  // outcome: computeTsvMerge only adopts a field whose LENSED compare form
  // differs, and a lens can only widen "equal", so an adopted value is never
  // byte-equal to the stored one. A prune+skip was written for that path and
  // removed again — it could never fire, nothing exercised it, and an inert
  // path that can still misreport merge_adopted is not worth carrying.
  merge_noop_skipped: number;
  // Verse where computeVerseMerge returned "keep_alignment_refused" — master's
  // edit was NOT adopted because doing so would lose alignment on words
  // neither side touched. A subset of merge_conflicts (every refusal needs a
  // human) tracked separately so the reason breakdown is visible. verses only.
  merge_refused: number;
  // Row or verse where both sides moved since the ancestor but the commit
  // lineage found NO human commit on master's side, so D1 won and the
  // collision was flagged instead (#540 item 2, verseMerge/tsvMerge's
  // "keep_ai_master"). Tracked separately for two reasons: it is the counter
  // that says whether the AI-vs-human policy is actually firing in production,
  // and it must never be folded into merge_refused, which freezes the resource's
  // export at 5 (see isSystemicMergeRefusal — freezing here would strand the very
  // edit this outcome protected). verses AND tsv.
  //
  // It is NOT a subset of merge_conflicts on either side. On the TSV side
  // merge_conflicts is incremented only for a write that also adopted a field,
  // and a kept-only row adopts nothing; on the verse side it WAS a subset until
  // issue #749 stopped recording the outcome in verse_merge_conflicts (nothing
  // is taken from Door43, so there was nothing for the banner to ask), and it is
  // now excluded there too. It also counts DECISIONS, incremented before the write — a
  // row that then loses the version-CAS race, or whose flag text is unchanged
  // from last night and so writes nothing, is counted here and skipped_edited
  // too.
  merge_kept_ai: number;
  // Issue #1347: a preserved tn row whose Door43 side moved, where the sync
  // could not tell whether a person or the AI note writer moved it. D1's text
  // was kept and the row flagged (review_kind 'merge_no_base') instead of
  // adopting. Counts decisions, like merge_kept_ai: it recurs each night the
  // condition holds, even after the flag is already standing.
  preserved_held: number;
  // Verse where computeVerseMerge returned "keep_no_base" — no ancestor was
  // recoverable for this specific verse (edit_log aged past the 180-day
  // retention, or the verse has no edit_log row before book_resource_syncs.
  // master_confirmed_at). D1 is kept, matching the pre-existing safe default.
  // Only counted when this book+resource HAS a master_confirmed_at watermark
  // at all; a book/resource never positively confirmed in master skips the
  // merge entirely and counts nothing here. verses AND tsv (computeTsvMerge
  // returns keep_no_base for a whole-row ancestor that couldn't be
  // reconstructed, e.g. edit_log aged out). NOTE (known residual, deliberately
  // NOT gated on): merge_no_base does not withhold the watermark, so a genuinely
  // unattributable differing row is still kept-and-reverted — the pre-existing
  // warm-up tradeoff, left as a flagged follow-up (see the failed-adoption-write
  // gate, apply_incomplete, which IS gated).
  merge_no_base: number;
  // tn/tq/twl rows that reached keep_no_base and would have been flagged
  // `merge_no_base`, but were NOT, because this run's commit-lineage walk was
  // complete and found no human commit behind master's side of the row (#653).
  // The merge outcome is unchanged (D1 is kept either way) — only the flag is
  // withheld, and only on a positive measurement. Counted so a night that
  // silently raised nothing is still distinguishable from a night with nothing
  // to raise; merge_no_base above stays the authoritative outcome count and
  // includes these rows. tsv only.
  merge_no_base_mint_skipped: number;
  // Standing `merge_no_base` flags this run RETIRED, because a complete,
  // human-free commit walk covering each flag's own window disproved its claim
  // (#653, clearResolvedMergeNoBase). Seeded per (book, resource) from the run
  // that did the walk, never per chapter. The durable record is the
  // `sync_clear_review` edit_log row written with each clear; this counter is
  // the summary line. tsv only.
  merge_no_base_cleared: number;
  // The `chapter:verse` refs behind `merge_no_base`, so the banner can NAME the
  // verses it admits tonight's export may overwrite instead of reporting a bare
  // integer. Capped at NO_BASE_REF_CAP: this is a diagnostic list that gates
  // nothing (merge_no_base stays the authoritative count), and it rides back
  // through a Workflow step's serialized return value, so it must stay small.
  // verses only - the TSV side shares `merge_no_base` but has no banner.
  merge_no_base_refs?: string[];
  // The SAME keep_no_base verses as merge_no_base_refs, but UNCAPPED and each
  // carrying its current D1 version (issue #544) - the input
  // raiseVerseMergeConflictAlert's editor fan-out needs to attribute every
  // affected verse to the human who last edited it (verseMergeEditorAlerts.ts's
  // groupNoBaseVersesByEditor), not just the first NO_BASE_REF_DISPLAY of them.
  // Capped separately (NO_BASE_EDITOR_REF_CAP) - generously, since unlike the
  // display sample this list must not silently drop a translator's verse, but
  // still bounded so a pathological book can't blow up a Workflow step's
  // serialized return value. verses only.
  merge_no_base_editor_refs?: NoBaseVerseRef[];
  // Reference-move attribution (issue #540 item 3), split by WHO moved so a run
  // summary can distinguish "we published a move" from "master moved under us".
  // Only ref_moved_theirs / _both / _unattributable / _ours_conflict withhold the
  // watermark; ref_moved_ours is an ordinary exportable edit and is counted purely
  // so the livelock this replaced stays visible if it ever comes back.
  ref_moved_ours: number;
  // ours_moved that STILL held, because master edited the row surface in the same
  // window - a genuine two-sided change, not the livelock. Counted apart from
  // ref_moved_ours so the livelock canary is not diluted by rows that held.
  ref_moved_ours_conflict: number;
  ref_moved_theirs: number;
  ref_moved_both: number;
  ref_moved_unattributable: number;
  // Rows whose reference-move flag this run CLEARED by the version-neutral write,
  // because the two sides now agree (issue #588). Not a move and not a merge: a
  // flag-only write that makes a resolved cleanup chip disappear. That write
  // serves the no-op path plus protected tn rows on the edited path (whose clear
  // cannot ride a content write — the protection predicate would 0-change it).
  // A non-protected edited row's clear is NOT counted here: it rides a content
  // write whose outcome is already counted (merge_adopted / merged_fields /
  // skipped_edited on a lost CAS), and double-counting it would make this number
  // stop meaning "chips that disappeared for free".
  ref_moved_resolved: number;
  // A row whose `ref_raw` had already drifted from its own stored `chapter`/
  // `verse` (issue #672) — an in-app cross-chapter REF retype, which rows.ts
  // deliberately never writes to `chapter` — got its stored columns rewritten
  // to match `ref_raw`. Independent of ref_moved_*: this is D1 healing its own
  // bookkeeping, not an attribution of who moved what against master.
  ref_healed: number;
  // Human-edited verse that DIFFERS from master but could not be adjudicated
  // at all, because this book+resource has no `master_confirmed_at` watermark
  // yet (migration 0045 adds the column and does not backfill it — only the
  // export can measure that master holds our render). D1 is kept and the
  // export will revert master, exactly as before this fix: the merge is INERT
  // for this book+resource until one export cycle observes convergence.
  // Counted so "the merge never fires here" is distinguishable from "nothing
  // to merge". verses only.
  merge_unavailable: number;
  // Verse where computeVerseMerge returned "keep_converged" (ours/theirs
  // matched after verseMerge.ts's whitespace-insensitive normalization) but
  // the RAW content_json strings actually differed — a genuine, cosmetic-only
  // Door43 edit (e.g. a missing space added after a comma) that this
  // normalization treats as "no change" and is therefore silently reverted
  // by every nightly export. See verseMerge.ts's FIX 5 correction for why
  // this class exists and can't be "handled on the export side" as an
  // earlier, false comment claimed. verses only.
  merge_cosmetic_ignored: number;
  // A raw-byte-only Door43 change that would otherwise have been ignored, but
  // whose exact verse/range was positively attributed to a human Door43 edit
  // by a COMPLETE lineage ref map. The exact master bytes were adopted through
  // the normal version-CAS lane; this is deliberately separate from
  // merge_adopted so the small, evidence-gated exception stays observable.
  // verses only.
  merge_cosmetic_adopted: number;
  // Issue #789: standing `keep_alignment_refused` / `source_attr_divergent` /
  // `keep_local_structure` verse_merge_conflicts rows this run RESOLVED
  // because the verse converged with master (`keep_converged` /
  // `keep_master_unchanged` — see resolveConvergedVerseMergeConflicts). Those
  // three outcomes never re-record a row on their own, so without this a
  // standing refusal sat in the "Sync flagged" banner long after the sync
  // stopped disagreeing about that verse. Counted so a night that quietly
  // cleared backlog is visible in the summary, not just inferable from the
  // banner's count dropping. verses only.
  merge_conflicts_resolved_on_convergence: number;
  // Master's bytes for this (book, resource) were EXACTLY the render the export
  // last pushed, so master moved because our own `-be-` branch merged and the
  // merge ancestor cutoff (master_confirmed_at) was advanced to that render's
  // D1-read time. 0 or 1 per resource per run, and counted ONLY when the stamp
  // actually landed (see markOwnPublishConverged).
  //
  // What follows the recognition differs by path, deliberately: the nightly cron
  // ALSO skips the resource's row work entirely, while the user/admin "Pull from
  // Door43" route only advances the watermark and then imports as usual (see the
  // comment at that call site for why a human's explicit pull must not be
  // silently skipped).
  //
  // Counted so "converged with our own publish" is distinguishable in the
  // reimport summary from "master's SHA was unchanged" and from "nothing
  // happened" — the pre-fix behavior for this exact case was an `adopt_conflict`
  // storm that silently reverted app edits, so this class firing is the
  // observable evidence the fix is working. See ownPublish.ts.
  own_publish_converged: number;
  // Set true when recordVerseMergeConflicts (verseMergeConflicts.ts) failed to
  // durably write one or more of this run's merge_conflicts rows — see its
  // boolean return. The book-level alert (raiseVerseMergeConflictAlert) reads
  // this so it can say the table may be missing rows instead of silently
  // treating a write failure as "nothing to report". verses only.
  merge_record_failed?: boolean;
  // Issue #639. 0 or 1 per resource per run: master's file was REFUSED whole
  // because it is a wholesale translationCore re-export taken from a snapshot
  // older than the state D1 last adopted from master — adopting it would revert
  // everything that landed in between (the 2CH ULT incident, 2026-08-26). No
  // verses were applied and the watermark was withheld, so the export cannot
  // republish the revert. Seeded from the plan (NOT from a chunk), because the
  // decision is file-level and is made at staging time, before any chapter runs.
  //
  // The counter is the cheap summary line, never the record: see
  // stale_base_holds (migration 0056) and the `reimport_stale_base:` banner for
  // the durable, queryable half. Per the #609 precedent, a counter alone on
  // this path is discarded by exportWorkflow.ts and invisible outside
  // `wrangler tail`.
  stale_base_held: number;
  // Issue #639 (F7). The mirror of stale_base_held: the gate fired and an
  // operator's explicit `allowStaleBase` override adopted master anyway. Counted
  // separately and never folded into stale_base_held, because a USED override is
  // the more alarming of the two — a refusal changed nothing, this one published
  // a known revert — and a single counter would let the loud case hide inside
  // the quiet one. See stale_base_holds.reason = 'stale_tc_reexport_overridden'
  // for the durable half.
  stale_base_overridden: number;
  // Issue #1033. 0 or 1 per resource per run: the resource was staged
  // `changed: true` but its master commit SHA could not be read
  // (fileCommitSha returned null), so the reimport-sync step applies the
  // content yet skips recordResourceSync (`if (!e.masterSha) continue;`) — the
  // watermark is NOT stamped. Seeded from the plan like stale_base_held. Read
  // only by classifyReimportOutcome (reimportSyncGate.ts) so the run ledger
  // does not record a success the watermark never certified; it gates nothing.
  master_sha_unknown: number;
  // Issue #1035. Three more 0-or-1-per-resource plan outcomes that leave the
  // watermark unstamped, each on its own counter because a blanket "null
  // masterSha means failure" rule would misread the no-file entry and the
  // stale-base hold, which also carry a null SHA. Same posture as
  // master_sha_unknown: seeded from the plan, read only by
  // classifyReimportOutcome, gates nothing (the export freshness gate already
  // compares against source_sha).
  //   own_publish_unstamped — own-publish recognized, but source_sha did not
  //     move: masterSha was null (markOwnPublishConverged's COALESCE kept the
  //     old value) or the stamp's UPDATE did not land.
  //   fetch_failed — master's file could not be fetched (DCS 404 / error).
  //   tsv_truncated — the TSV fetch looked truncated (tsvFetchLooksTruncated).
  own_publish_unstamped: number;
  fetch_failed: number;
  tsv_truncated: number;
  // Issue #727. Pairs of verse rows, in chapters this run touched, whose
  // [verse, verse_end] ranges intersect (a `1-2` bridge beside a standalone `2`)
  // as found by applyVerseRows's post-apply structural audit. The export refuses
  // to render such a chapter (VerseRangeOverlapError), so any nonzero value
  // withholds the (book, resource) watermark in shouldRecordResourceSync — the
  // same fail-safe direction as merge_record_failed / apply_incomplete. Counted
  // rather than boolean so the summary can say how many. verses only.
  structure_overlap: number;
  // Issue #728. Verse-bridge STRUCTURE reconciled against master as its own
  // dimension (verseStructure.ts planStructure) per connected component of
  // intersecting [verse, verse_end] ranges. One count per COMPONENT, not per
  // verse. verses only.
  //   structure_kept_local   — D1's structure is not yet exported (its newest
  //                            'bridge'/'split' edit_log row is above the
  //                            master-confirmed boundary): kept; master's rows skipped.
  //   structure_adopted      — master's structure landed in D1 (a split or a bridge).
  //   structure_refused      — master's structure diverged from what we exported
  //                            and was NOT taken: the lineage proved no human moved
  //                            master, the shape was not a pure bridge/split, or the
  //                            anchor row's own content merge refused. Flagged
  //                            keep_local_structure. Deliberately NOT folded into
  //                            merge_refused (#726 decision D3, same reasoning as
  //                            keep_ai_master): when we keep a local structure the
  //                            export is how it reaches Door43, and freezing that
  //                            export at five would strand it.
  //   structure_unclassified — no watermark, so local vs exported cannot be told:
  //                            kept D1 and skipped master's rows (the pre-#728
  //                            bridgeCover behaviour), counted so it is visible —
  //                            the mirror of merge_unavailable.
  structure_kept_local: number;
  structure_adopted: number;
  structure_refused: number;
  structure_unclassified: number;
  dcs_404: number;
  errors: string[];
  // Set when this object (or an object folded into it via addCounts) was
  // missing `chapters_locked`/`prune_locked` — the legacy/malformed-object
  // case described on shouldRecordResourceSync. addCounts's `?? 0` numeric
  // coercion keeps the running totals sane for logging, but it also erases
  // the "field was absent" signal the gate needs — a replayed pre-fix chunk
  // result would otherwise launder into a PRESENT zero at the aggregate
  // level and stamp the watermark for data we have no evidence is current.
  // This flag survives that coercion so shouldRecordResourceSync can still
  // withhold on the aggregate, not just on a raw, un-aggregated counts object.
  counts_incomplete?: boolean;
  // Set true when a CORRECTNESS-BEARING adoption write batch THREW (a D1
  // batch() error, not a lost CAS race) — the verse master-adoption batch, the
  // verse source-attr reconcile batch, or the TSV three-way merge batch. Those
  // batches adopt a maintainer's out-of-band Door43 correction into D1; if the
  // write throws, D1 stays stale but the rest of the run continues, and without
  // this taint the (book, resource) watermark would still be stamped — so
  // tonight's export renders stale D1 over master (reverting the correction)
  // and the SHA match makes planAndStageBookResources skip this resource on the
  // NEXT run, so it never retries. Gated on at the reimport-sync step alongside
  // chapters_locked / prune_locked / merge_record_failed / systemic refusals
  // (the failed-adoption-write hole Codex flagged in the shipped verse merge).
  // A lost CAS race is NOT this — that's an honest skipped_edited (a human wrote
  // first; nothing of theirs was clobbered). Only a thrown batch sets it.
  apply_incomplete?: boolean;
  // Issue #1418, diagnostic only (gates nothing): rows the locked-book mirror
  // pass changed to match Door43 master (content writes, inserts, removals,
  // reorders), and pending rows it kept and flagged mirror_kept instead.
  mirrored?: number;
  mirror_kept?: number;
}

export interface ReimportResult {
  book: string;
  perResource: Record<Resource, ReimportCounts>;
  totals: ReimportCounts;
}

const REIMPORT_SOURCE = "dcs_reimport";

// Issue #727: the version a reimport INSERT (re)creates a verse row at — see
// verseVersionFloorSql in verseBridge.ts. Two spellings of ONE expression for
// the two bind layouts it appears in (the verses INSERT binds book ?1, chapter
// ?2, verse ?3, bible_version ?5; its audit row binds book ?2 and appends
// chapter ?6, verse ?7, bible_version ?8 after its own five). No live
// predecessor row exists on this path, so the floor is a literal 0.
const REIMPORT_INSERT_VERSE_VERSION_SQL = verseVersionFloorSql({
  book: "?1", chapter: "?2", verse: "?3", bibleVersion: "?5", floor: "0",
});
const REIMPORT_LOG_VERSE_VERSION_SQL = verseVersionFloorSql({
  book: "?2", chapter: "?6", verse: "?7", bibleVersion: "?8", floor: "0",
});

// Cap on ReimportCounts.blocked_samples. Also caps the per-row console.warn at
// each drop site: a mass id-reissue would otherwise emit one Workers log line
// per row, and the per-resource summary at the reimport-sync step already
// carries the total.
// One row's reconstructed ancestor: the content the field merge attributes
// against, and the reference classifyTsvRefMove attributes against. Folded
// together from a single edit_log read (see reconstructTsvBases).
interface TsvBaseRecord {
  content: TsvMergeSide | null;
  ref: TsvRefSide | null;
  /**
   * #653: the content ancestor came from the create-as-ancestor FALLBACK (a
   * `create` above the export boundary), not from the bounded history. Such a
   * base may exonerate but never convict — see computeTsvMerge's
   * `baseProvisional`. Always false for a bounded base, and `ref` is null
   * whenever this is true (the reference decision never sees a provisional
   * ancestor).
   */
  provisional: boolean;
}

const BLOCKED_SAMPLE_CAP = 20;

// Cap on ReimportCounts.merge_no_base_refs. Deliberately EQUAL to the banner's
// display cap: that sentence is the only consumer (AdminPanel's nonZeroCounts
// type-filters the array out of the admin result view), so anything collected
// beyond it would ride through every Workflow step's serialized return value
// only to be sliced off. A book-wide no-ancestor state is real - EZK/JER carry
// 34-59 such verses per resource today - so the count, not the list, is what
// has to survive; it does, independently.
const NO_BASE_REF_CAP = NO_BASE_REF_DISPLAY;

// Cap on ReimportCounts.merge_no_base_editor_refs (issue #544). Deliberately
// far above any observed count (EZK/JER carry 34-59 keep_no_base verses per
// resource today, per NO_BASE_REF_CAP's comment above) - unlike that display
// cap, every verse here needs to reach an editor, so this cap exists only to
// bound the worst-case Workflow-step serialized return value, not to shrink
// a display list.
export const NO_BASE_EDITOR_REF_CAP = 200;

// Cap on the per-row "we attributed this move to the app" log lines. While one
// held row keeps a resource stuck, every other moved row in the book would
// otherwise log an object every night; the counters carry the totals.
const REF_MOVE_LOG_CAP = 20;
// Same cap for the per-row "kept over Door43" log in applyTsvRows — see the
// keep_ai_master branch; the run's merge_kept_ai counter is authoritative.
const KEPT_LOG_CAP = 20;

// Record one dropped row's identification, and log it, both capped. Kept as one
// helper so the cap can never be applied to the list but forgotten on the log.
function noteBlockedSample(counts: ReimportCounts, sample: string): void {
  const samples = (counts.blocked_samples ??= []);
  if (samples.length >= BLOCKED_SAMPLE_CAP) return;
  samples.push(sample);
  console.warn("reimport: master row not imported — id already held in D1", { sample });
}

function zeroCounts(): ReimportCounts {
  return {
    updated: 0,
    reimported_ai: 0,
    inserted: 0,
    deleted: 0,
    merged_fields: 0,
    reordered: 0,
    skipped_edited: 0,
    skipped_locked: 0,
    chapters_locked: 0,
    prune_locked: 0,
    skipped_noop: 0,
    skipped_normalized: 0,
    skipped_dup: 0,
    conflict_skipped: 0,
    tombstone_blocked: 0,
    tombstone_reclaimed: 0,
    resurrected: 0,
    source_attr_reconciled: 0,
    source_attr_divergent: 0,
    source_attr_reconcile_skipped: 0,
    twl_reordered: 0,
    merge_adopted: 0,
    merge_conflicts: 0,
    merge_master_wins: 0,
    merge_noop_skipped: 0,
    merge_refused: 0,
    merge_kept_ai: 0,
    preserved_held: 0,
    merge_no_base: 0,
    merge_no_base_mint_skipped: 0,
    merge_no_base_cleared: 0,
    merge_no_base_refs: [],
    merge_no_base_editor_refs: [],
    ref_moved_ours: 0,
    ref_moved_ours_conflict: 0,
    ref_moved_theirs: 0,
    ref_moved_both: 0,
    ref_moved_unattributable: 0,
    ref_moved_resolved: 0,
    ref_healed: 0,
    merge_unavailable: 0,
    merge_cosmetic_ignored: 0,
    merge_cosmetic_adopted: 0,
    merge_conflicts_resolved_on_convergence: 0,
    own_publish_converged: 0,
    merge_record_failed: false,
    stale_base_held: 0,
    stale_base_overridden: 0,
    master_sha_unknown: 0,
    own_publish_unstamped: 0,
    fetch_failed: 0,
    tsv_truncated: 0,
    structure_overlap: 0,
    structure_kept_local: 0,
    structure_adopted: 0,
    structure_refused: 0,
    structure_unclassified: 0,
    dcs_404: 0,
    errors: [],
    counts_incomplete: false,
    apply_incomplete: false,
  };
}

// Test-only aliases (reimportJourney.test.mjs). The aggregation step is where an
// absent counter could be laundered into a present zero, so the journey test has
// to fold through the REAL addCounts rather than re-implement it.
export const zeroCountsForTest = (): ReimportCounts => zeroCounts();
export const addCountsForTest = (into: ReimportCounts, from: ReimportCounts): void => addCounts(into, from);
export const raiseTombstoneBlockAlertForTest = (
  env: Env,
  book: string,
  resource: Resource,
  counts: ReimportCounts,
  overridden: boolean = false,
  observedAt = Date.now(),
): Promise<void> => raiseTombstoneBlockAlert(env, book, resource, counts, overridden, observedAt);
// aiRowDiffGate.test.mjs (issue #485 P1 follow-up): softDeleteRemovedTsvRows is
// the prune half of the diff gate — this alias lets the test drive the REAL
// prune against the real SQL (same rationale as the aliases above) to confirm
// a gate-flagged chapter is actually processed, not just flagged.
export const softDeleteRemovedTsvRowsForTest = (
  env: Env,
  book: string,
  kind: TsvKind,
  rawTsv: string,
  candidateChapters: number[],
  // Second P1 follow-up: threaded through so the test can drive both the
  // verified-complete widened-coverage case AND the unverified conservative
  // fallback case against the REAL function — see softDeleteRemovedTsvRows.
  verifiedComplete: boolean,
  // Issue #832: the (book, kind) merge-ancestor cutoff, so the test can drive
  // both the "already exported" and "not yet exported" AI-only-row cases
  // against the REAL function. Required (no default) so a test can't
  // silently fall back to "never confirmed" without saying so.
  cutoff: MergeCutoff | null,
): Promise<{ deleted: number; skippedLocked: number }> =>
  softDeleteRemovedTsvRows(env, book, kind, rawTsv, candidateChapters, verifiedComplete, cutoff);
// tombstoneSweep.test.mjs (issue #427 option 3): same rationale as the alias
// above — lets the test drive the REAL sweepObsoleteTombstones (hard-delete +
// gated audit row) against the real SQL instead of proving only that SQLite
// behaves the way a hand-copied statement claims it does.
export const sweepObsoleteTombstonesForTest = (
  env: Env,
  book: string,
  kind: TsvKind,
  rawTsv: string,
  verifiedComplete: boolean,
): Promise<{ swept: number }> => sweepObsoleteTombstones(env, book, kind, rawTsv, verifiedComplete);
// Issue #604: lets the test drive the REAL hasDueTombstones predicate (a
// cheap `LIMIT 1` existence check, not the sweep itself) against the real
// SQL — same rationale as the alias above.
export const hasDueTombstonesForTest = (
  env: Env,
  book: string,
  kind: TsvKind,
): Promise<boolean> => hasDueTombstones(env, book, kind);
// Issue #604: lets the test drive the REAL runTombstoneSweep — the exact
// step-do'd body runChunkedReimport calls from both the changed-empty
// early-out and the normal flow — against the real sqlite schema with a fake
// WorkflowStep and a Map-backed fake env.BLOBS, without mocking any Door43
// fetch. This proves "given entries staged only for the sweep (simulating a
// SHA-matched-but-due resource), the sweep still runs and clears the
// tombstone" end to end.
export const runTombstoneSweepForTest = (
  env: Env,
  step: WorkflowStep,
  book: string,
  candidates: StagedResource[],
): Promise<void> => runTombstoneSweep(env, step, book, candidates);
// The completeness gate softDeleteRemovedTsvRows' coverage fix relies on its
// callers already having run — exposed so the control test can prove the gate
// itself still catches a truncated fetch (the safety invariant the coverage
// fix must not weaken), independent of the prune's own behavior.
export const tsvFetchLooksTruncatedForTest = (
  env: Env,
  book: string,
  kind: TsvKind,
  raw: string,
): Promise<boolean> => tsvFetchLooksTruncated(env, book, kind, raw);
// applyVerseRows itself has no D1-mock test harness above this module (see
// verseMerge.test.mjs's note on collapseWhitespaceForCompare) — exposed here,
// same convention as zeroCountsForTest, so applyVerseRows.test.mjs can drive
// the real chunked-batch write path against a real SQLite-backed env.DB.
export const applyVerseRowsForTest = (
  env: Env,
  book: string,
  bibleVersion: "ULT" | "UST",
  verses: VerseExtract[],
  userId: number | null,
  cutoff: MergeCutoff | null,
  broadcastLaneReopens?: boolean,
  runId?: string,
): Promise<ReimportCounts> =>
  applyVerseRows(env, book, bibleVersion, verses, userId, cutoff, broadcastLaneReopens, runId);
export const clearTombstoneBlockAlertForTest = (
  env: Env,
  book: string,
  resource: Resource,
  observedAt = Date.now(),
): Promise<void> => clearTombstoneBlockAlert(env, book, resource, observedAt);
// persistMasterLineage's own DB write, exposed directly so
// masterLineagePersist.test.mjs can drive the UPSERT (both the update-existing-
// row path and the insert-when-absent fallback) against a real SQLite-backed
// env.DB without re-fetching from DCS.
// Issue #639. Test seam for the stale-base gate's real staging decision — the
// gate lives inside planAndStageBookResources because that is the only place
// master's incoming bytes and the previous watermark are both in hand, so a
// test that stubs `fetch` and drives this replays the actual 2CH shape rather
// than re-implementing it. See staleBaseGate.test.mjs.
export const planAndStageBookResourcesForTest = (
  env: Env,
  book: string,
  resources: Resource[],
  instanceId: string,
  staleBaseOverrideResource?: Resource,
  lockOverrideResource?: Resource,
): Promise<ReimportPlan> =>
  planAndStageBookResources(env, book, resources, instanceId, staleBaseOverrideResource, undefined, lockOverrideResource);

export const persistMasterLineageForTest = (
  env: Env,
  book: string,
  resource: Resource,
  summary: MasterLineageSummary,
  asOfSha: string | null,
  confirmedEditId: number | null = null,
  confirmedAt: number | null = null,
): Promise<void> =>
  persistMasterLineage(env, book, resource, summary, asOfSha, confirmedEditId, confirmedAt);

function addCounts(into: ReimportCounts, from: ReimportCounts): void {
  into.updated += from.updated;
  into.reimported_ai += from.reimported_ai;
  into.inserted += from.inserted;
  into.deleted += from.deleted;
  into.merged_fields += from.merged_fields ?? 0;
  into.reordered += from.reordered ?? 0;
  into.skipped_edited += from.skipped_edited;
  into.skipped_locked += from.skipped_locked;
  // `?? 0` guards a `from` object memoized by a Workflow instance that began
  // before these two fields existed — `step.do` replays its stored result
  // verbatim on resume, so an in-flight instance can hand addCounts an object
  // with `chapters_locked`/`prune_locked` simply absent (not 0). Without the
  // coercion, `into.x += undefined` poisons the running total to NaN for the
  // rest of this merge chain. That said, the coercion itself launders "field
  // absent" into "field present and zero" for the AGGREGATE object — exactly
  // the "no-evidence into a green light" mistake shouldRecordResourceSync's
  // own comment warns about, one layer up. A raw, un-aggregated counts object
  // still shows the absence directly (shouldRecordResourceSync's undefined
  // check catches that route), but once addCounts folds a legacy/replayed
  // chunk into `into`, the absence is gone and the gate would see a present
  // zero and stamp. So the incompleteness is recorded separately, on
  // `counts_incomplete`, which survives the coercion below and is checked by
  // the gate in addition to its direct-absence check.
  //
  // `conflict_skipped` / `tombstone_blocked` (issue #427) join that list for
  // exactly the same reason, and it matters more for them than for the two
  // above: those two fields did not exist before this change, so EVERY chunk
  // result memoized by a Workflow instance that started pre-deploy is missing
  // them. If their absence only coerced to zero, a run that dropped rows to a
  // tombstone collision mid-deploy would aggregate to a clean present-zero and
  // stamp the watermark — the precise laundering this taint flag exists to stop.
  const incomplete =
    from.chapters_locked === undefined ||
    from.prune_locked === undefined ||
    from.conflict_skipped === undefined ||
    from.tombstone_blocked === undefined;
  into.counts_incomplete = Boolean(into.counts_incomplete || from.counts_incomplete || incomplete);
  into.chapters_locked += from.chapters_locked ?? 0;
  into.prune_locked += from.prune_locked ?? 0;
  into.skipped_noop += from.skipped_noop;
  // `?? 0` for the same reason tombstone_reclaimed uses it: a chunk result
  // serialized by a Worker version that predates this field must not become a
  // NaN. It gates nothing (a suppressed write leaves D1 holding content the lens
  // says already matches master, so there is nothing stale for the export to
  // revert and nothing to retry), so it deliberately stays out of the
  // `incomplete` taint check above.
  into.skipped_normalized += from.skipped_normalized ?? 0;
  into.skipped_dup += from.skipped_dup;
  into.conflict_skipped += from.conflict_skipped ?? 0;
  into.tombstone_blocked += from.tombstone_blocked ?? 0;
  // tombstone_reclaimed (issue #427, option 1) deliberately does NOT join the
  // `incomplete` taint check above, mirroring tombstones_swept/tombstones_locked
  // (option 3): a landed reclaim means master's content IS now in D1, so there
  // is no watermark decision here for an absent-vs-zero distinction to protect
  // — only the lost-CAS fallback (which still increments tombstone_blocked,
  // already covered above) withholds. Plain `?? 0` coercion is the right and
  // sufficient handling for a legacy/replayed chunk result that predates this
  // field.
  into.tombstone_reclaimed += from.tombstone_reclaimed ?? 0;
  // Diagnostic list, merged under the same cap. Never gates anything, so a
  // truncation here cannot affect a watermark decision.
  if (from.blocked_samples?.length) {
    const into_ = (into.blocked_samples ??= []);
    for (const s of from.blocked_samples) {
      if (into_.length >= BLOCKED_SAMPLE_CAP) break;
      into_.push(s);
    }
  }
  into.resurrected += from.resurrected;
  into.source_attr_reconciled += from.source_attr_reconciled;
  into.source_attr_divergent += from.source_attr_divergent;
  into.source_attr_reconcile_skipped += from.source_attr_reconcile_skipped;
  into.twl_reordered += from.twl_reordered;
  into.merge_adopted += from.merge_adopted ?? 0;
  into.merge_conflicts += from.merge_conflicts ?? 0;
  into.merge_master_wins += from.merge_master_wins ?? 0;
  into.merge_noop_skipped += from.merge_noop_skipped ?? 0;
  into.merge_refused += from.merge_refused ?? 0;
  into.merge_kept_ai += from.merge_kept_ai ?? 0;
  into.preserved_held += from.preserved_held ?? 0;
  into.merge_no_base += from.merge_no_base ?? 0;
  into.merge_no_base_mint_skipped += from.merge_no_base_mint_skipped ?? 0;
  into.merge_no_base_cleared += from.merge_no_base_cleared ?? 0;
  // Same shape as blocked_samples above: diagnostic, capped, gates nothing. A
  // chunk memoized before this field existed contributes no refs while still
  // contributing its count, which is why the banner reports the count as
  // authoritative and the refs as a sample.
  if (from.merge_no_base_refs?.length) {
    const into_ = (into.merge_no_base_refs ??= []);
    for (const r of from.merge_no_base_refs) {
      if (into_.length >= NO_BASE_REF_CAP) break;
      into_.push(r);
    }
  }
  // Same shape, same tolerance for a chunk memoized before the field existed -
  // see merge_no_base_refs just above. Capped separately (NO_BASE_EDITOR_REF_CAP)
  // since this list feeds editor attribution, not just the admin sentence.
  if (from.merge_no_base_editor_refs?.length) {
    const into_ = (into.merge_no_base_editor_refs ??= []);
    for (const r of from.merge_no_base_editor_refs) {
      if (into_.length >= NO_BASE_EDITOR_REF_CAP) break;
      into_.push(r);
    }
  }
  into.ref_moved_ours += from.ref_moved_ours ?? 0;
  into.ref_moved_ours_conflict += from.ref_moved_ours_conflict ?? 0;
  into.ref_moved_theirs += from.ref_moved_theirs ?? 0;
  into.ref_moved_both += from.ref_moved_both ?? 0;
  into.ref_moved_unattributable += from.ref_moved_unattributable ?? 0;
  into.ref_moved_resolved += from.ref_moved_resolved ?? 0;
  into.ref_healed += from.ref_healed ?? 0;
  into.merge_unavailable += from.merge_unavailable ?? 0;
  into.merge_cosmetic_ignored += from.merge_cosmetic_ignored ?? 0;
  into.merge_cosmetic_adopted += from.merge_cosmetic_adopted ?? 0;
  into.merge_conflicts_resolved_on_convergence += from.merge_conflicts_resolved_on_convergence ?? 0;
  into.own_publish_converged += from.own_publish_converged ?? 0;
  into.merge_record_failed = Boolean(into.merge_record_failed || from.merge_record_failed);
  into.apply_incomplete = Boolean(into.apply_incomplete || from.apply_incomplete);
  if (from.mirrored) into.mirrored = (into.mirrored ?? 0) + from.mirrored;
  if (from.mirror_kept) into.mirror_kept = (into.mirror_kept ?? 0) + from.mirror_kept;
  // `?? 0` for the same reason as every other counter here: a Workflow instance
  // that began before this shipped replays a memoized step result with no such
  // field. Unlike chapters_locked / prune_locked this one gates nothing (the
  // hold rides on the plan entry, not on the counts), so the coercion cannot
  // launder an absent measurement into a green light.
  into.stale_base_held += from.stale_base_held ?? 0;
  into.stale_base_overridden += from.stale_base_overridden ?? 0;
  into.master_sha_unknown += from.master_sha_unknown ?? 0;
  into.own_publish_unstamped += from.own_publish_unstamped ?? 0;
  into.fetch_failed += from.fetch_failed ?? 0;
  into.tsv_truncated += from.tsv_truncated ?? 0;
  // `?? 0` again for replayed pre-#727 chunk results. Safe here for the reason
  // shouldRecordResourceSync's doc gives: this is a positive end-of-chunk
  // measurement whose absence means "not measured on an older code path", and
  // zero overlaps is the state the check exists to confirm, not to assume away.
  into.structure_overlap += from.structure_overlap ?? 0;
  // Issue #728: same `?? 0` posture as structure_overlap (a replayed pre-#728
  // chunk result never measured them); none of the four gates anything.
  into.structure_kept_local += from.structure_kept_local ?? 0;
  into.structure_adopted += from.structure_adopted ?? 0;
  into.structure_refused += from.structure_refused ?? 0;
  into.structure_unclassified += from.structure_unclassified ?? 0;
  into.dcs_404 += from.dcs_404;
  if (from.errors.length) into.errors.push(...from.errors);
}

// Recompute + persist canonical TWL sort_order for a whole book from the CURRENT
// ULT alignment — the SAME diff the nightly export computes
// (computeTwlSortOrderUpdates). TWL order is derived from ULT word position, not
// preserved: classifyReimportRow deliberately no-ops a content-identical twl row's
// sort_order (the HOS reorder-revert fix), so canonical order is owned here.
// Verses locked in twl_order_locks (a translator manually reordered them) are
// excluded — their stored sort_order stands untouched. Positional metadata
// only — never touches content/updated_by, never logs edit history; idempotent
// (empty diff when already canonical). Callers must have ULT verses current in
// D1 first. Returns the number of rows re-sequenced.
async function canonicalizeTwlOrder(env: Env, book: string): Promise<number> {
  const twlRows = await env.DB.prepare(
    `SELECT * FROM twl_rows WHERE book = ?1 AND deleted_at IS NULL
     ORDER BY chapter, verse, sort_order ASC NULLS LAST, id`,
  )
    .bind(book)
    .all<TwlRow>();
  const ultVerses = await env.DB.prepare(
    `SELECT * FROM verses WHERE book = ?1 AND bible_version = 'ULT'
     ORDER BY chapter, verse`,
  )
    .bind(book)
    .all<VerseRow>();
  // Independent reads — awaiting them in the argument list would serialize two
  // D1 round-trips per book for no reason.
  const [twTitles, lockedVerses] = await Promise.all([
    loadTwTitles(env.DB),
    loadTwlOrderLocks(env.DB, book),
  ]);
  const updates = computeTwlSortOrderUpdates(
    twlRows.results,
    ultVerses.results,
    twTitles,
    lockedVerses,
  );
  // #686: the one caller of this helper that IS a Door43 sync — the nightly
  // reimport's canonical post-pass, re-deriving order after master's file
  // landed. The other two state 'system' (the export's own computed order) and
  // 'user' (an interactive order-lock dismiss); the parameter is required so
  // that distinction can never be inherited by accident.
  await applyTwlSortOrderUpdates(env.DB, book, updates, {
    action: "sync_reorder",
    source: "dcs_sync",
    actor: DOOR43_ACTOR_UNMEASURED,
  });
  return updates.length;
}

export class BookNotImportedError extends Error {
  book: string;
  constructor(book: string) {
    super(`book not imported: ${book}`);
    this.book = book;
  }
}

export class ImportInProgressError extends Error {
  book: string;
  constructor(book: string) {
    super(`import in progress for ${book}`);
    this.book = book;
  }
}

export async function reimportBookFromDcs(
  env: Env,
  book: string,
  chapters: number[],
  resources: Resource[],
  userId: number | null,
  // Issue #639 (F2): `staleBaseOverrideResource` is the admin's explicit consent
  // to adopt a file the stale-base gate would refuse. Absent, this route runs the
  // SAME gate as the nightly — see runReimport's call to
  // evaluateStaleBaseReplacement for why leaving it unguarded made the nightly's
  // own banner an instruction to do the damage by hand.
  //
  // A NAMED RESOURCE, not a boolean. As a boolean it applied to every verse
  // resource in the request, so one `allowStaleBase: true` alongside
  // `["ult","ust"]` force-adopted BOTH wholesale stale re-exports off a single
  // consent. The route also rejects a multi-resource request carrying the flag
  // (see admin.ts), but the type is what makes over-applying impossible rather
  // than merely unreachable.
  _opts: { source: "user" | "cron"; staleBaseOverrideResource?: Resource },
): Promise<ReimportResult> {
  const urls = dcsUrls(env, book);
  if (!urls) throw new Error(`unknown book: ${book}`);

  // Re-import is the maintenance lane — book must already be bootstrapped.
  // The first-time path (bookImport.ts POST /:book/import) handles the
  // wipe-and-load case; re-running it post-edits would clobber everything.
  const imported = await env.DB.prepare(
    `SELECT 1 FROM book_imports WHERE book = ?1`,
  )
    .bind(book)
    .first();
  if (!imported) throw new BookNotImportedError(book);

  // Reuse the per-book lock (same table the first-time import uses + the
  // */5 stale sweep cleans up). A second concurrent re-import on the same
  // book gets a 409 from the caller. A first-time import racing a re-import
  // on the same book is also blocked — that's the safe answer.
  const startedAt = Math.floor(Date.now() / 1000);
  const lock = await env.DB.prepare(
    `INSERT OR IGNORE INTO book_import_locks (book, started_at, started_by)
     VALUES (?1, ?2, ?3)`,
  )
    .bind(book, startedAt, userId)
    .run();
  if (!lock.meta.changes) throw new ImportInProgressError(book);

  try {
    return await runReimport(env, book, chapters, resources, userId, _opts.staleBaseOverrideResource);
  } finally {
    await env.DB.prepare(`DELETE FROM book_import_locks WHERE book = ?1`)
      .bind(book)
      .run();
  }
}

async function runReimport(
  env: Env,
  book: string,
  chapters: number[],
  resources: Resource[],
  userId: number | null,
  // Issue #639. Names the ONE resource an operator consented to force-adopt past
  // the stale-base gate, or undefined to run the gate for everything. Never a
  // boolean — see reimportBookFromDcs's doc for the over-application this shape
  // rules out.
  staleBaseOverrideResource?: Resource,
): Promise<ReimportResult> {
  const alertObservedAt = Date.now();
  const urls = dcsUrls(env, book)!;

  // Fetch each requested resource once at the book level. ULT/UST/TN/TQ/TWL
  // are whole-book files; chapter filtering happens after parse.
  const want = new Set(resources);
  // TSV resources go through fetchTsvMasterVerified (issue #485, second P1
  // follow-up) rather than plain fetchText: softDeleteRemovedTsvRows' widened
  // coveredChapters needs to know whether THIS fetch carried the independent
  // completeness proof fetchDcsMasterText provides — see fetchTsvMasterVerified
  // and softDeleteRemovedTsvRows for the full rationale. ULT/UST stay on
  // fetchText: verses are never row-pruned by chapter absence, so there is
  // nothing here that needs the stronger guarantee.
  const tnFile = dcsResourceFile(book, "tn");
  const tqFile = dcsResourceFile(book, "tq");
  const twlFile = dcsResourceFile(book, "twl");
  // `let` for the two verse files: the stale-base gate below (issue #639, F2)
  // nulls a refused resource out, exactly as the TSV truncation gate does for
  // tn/tq/twl a few lines further down.
  let [ultRaw, ustRaw] = [null as string | null, null as string | null];
  // #1063: resolve master's file-commit SHA BEFORE the verse fetch and fetch
  // pinned to it (the nightly's pattern), so the lineage walk below can withhold
  // #658's stamp for a merge that landed after this file was read (#1058). A
  // null SHA falls back to the unpinned URL and withholds the stamp. TSV stays
  // unpinned: a pinned TSV fetch is completeness-verified, which widens the prune.
  const ultFile = dcsResourceFile(book, "ult");
  const ustFile = dcsResourceFile(book, "ust");
  const [ultSha, ustSha] = await Promise.all([
    want.has("ult") && ultFile ? fileCommitSha(env, ultFile.repo, ultFile.path) : Promise.resolve(null),
    want.has("ust") && ustFile ? fileCommitSha(env, ustFile.repo, ustFile.path) : Promise.resolve(null),
  ]);
  const verseUrl = (file: { repo: string; path: string } | null, sha: string | null, fallback: string) =>
    file ? dcsRawUrl(env, file.repo, file.path, sha ?? undefined) : fallback;
  const [ultFetched, ustFetched, tnFetch, tqFetch, twlFetch] = await Promise.all([
    want.has("ult") ? fetchText(verseUrl(ultFile, ultSha, urls.ult)) : Promise.resolve(null),
    want.has("ust") ? fetchText(verseUrl(ustFile, ustSha, urls.ust)) : Promise.resolve(null),
    want.has("tn") && tnFile
      ? fetchTsvMasterVerified(env, tnFile.repo, tnFile.path)
      : Promise.resolve({ raw: null, verifiedComplete: false }),
    want.has("tq") && tqFile
      ? fetchTsvMasterVerified(env, tqFile.repo, tqFile.path)
      : Promise.resolve({ raw: null, verifiedComplete: false }),
    want.has("twl") && twlFile
      ? fetchTsvMasterVerified(env, twlFile.repo, twlFile.path)
      : Promise.resolve({ raw: null, verifiedComplete: false }),
  ]);
  ultRaw = ultFetched;
  ustRaw = ustFetched;
  let tnRaw = tnFetch.raw;
  let tqRaw = tqFetch.raw;
  let twlRaw = twlFetch.raw;
  // Tracks whether the (possibly still-live) raw text above carries the
  // positive completeness proof — read by softDeleteRemovedTsvRows below.
  // tsvFetchLooksTruncated nulling `raw` out (just below) makes these moot for
  // that resource (the prune loop already skips a null raw), so they don't
  // need to be reset in lockstep.
  const tnVerifiedComplete = tnFetch.verifiedComplete;
  const tqVerifiedComplete = tqFetch.verifiedComplete;
  const twlVerifiedComplete = twlFetch.verifiedComplete;

  // Completeness gate (TSV only). A truncated master fetch that slipped past
  // fetchText (e.g. a no-Content-Length partial body — the HAB tn incident)
  // parses to far fewer rows than the book holds live in D1. Treat it as
  // not-fetched so it can't drive the apply OR the prune; the existing dcs_404
  // tally below records the miss. Verses are exempt (never row-pruned; a short
  // USFM just no-ops its missing chapters).
  if (tnRaw && (await tsvFetchLooksTruncated(env, book, "tn", tnRaw))) tnRaw = null;
  if (tqRaw && (await tsvFetchLooksTruncated(env, book, "tq", tqRaw))) tqRaw = null;
  if (twlRaw && (await tsvFetchLooksTruncated(env, book, "twl", twlRaw))) twlRaw = null;

  const perResource: Record<Resource, ReimportCounts> = {
    ult: zeroCounts(),
    ust: zeroCounts(),
    tn: zeroCounts(),
    tq: zeroCounts(),
    twl: zeroCounts(),
  };
  const totals = zeroCounts();

  // Mark DCS-missing resources up front (one 404 per requested resource,
  // not per chapter). If a resource wasn't requested, leave counts at zero.
  if (want.has("ult") && !ultRaw) perResource.ult.dcs_404++;
  if (want.has("ust") && !ustRaw) perResource.ust.dcs_404++;
  if (want.has("tn") && !tnRaw) perResource.tn.dcs_404++;
  if (want.has("tq") && !tqRaw) perResource.tq.dcs_404++;
  if (want.has("twl") && !twlRaw) perResource.twl.dcs_404++;

  // ── Stale-base gate on the human "Pull from Door43" route (issue #639, F2) ──
  //
  // This route was originally left unguarded on the reasoning that a human
  // explicitly asking to pull master IS the consent an override encodes. That
  // was wrong, and dangerously so: the nightly's own refusal banner tells the
  // operator to go fix master, and the most natural next thing to click is
  // exactly this button. An unguarded route here turns the gate's own alert into
  // an instruction to perform the adoption it just refused — by hand, with no
  // record, and with the watermark advanced so the export republishes it.
  //
  // So the same measurement runs here, with the same outcome (the resource's raw
  // text is dropped, so nothing is applied and nothing downstream stamps for it),
  // and the SAME durable record + banner. The difference from the nightly is only
  // in how it is released: the override names its resource, resolved by the admin
  // route (which rejects a multi-resource request carrying the flag) rather than
  // computed from an export run's book/resource scoping.
  //
  // Runs AFTER the dcs_404 tally (a refusal is not a missing file and must not be
  // reported as one) and BEFORE the own-publish loop (which advances
  // master_confirmed_at — nothing should be advanced for a resource we are
  // refusing).
  for (const resource of ["ult", "ust"] as const) {
    const raw = resource === "ult" ? ultRaw : ustRaw;
    if (!want.has(resource) || raw == null) continue;
    const file = dcsResourceFile(book, resource);
    if (!file) continue;
    const state = await resourceSyncState(env, book, resource);
    // This route has no SHA gate of its own; the SHA resolved before the fetch
    // (#1063) is the commit this file was read at.
    const masterSha = resource === "ult" ? ultSha : ustSha;
    const { decision, hold } = await evaluateStaleBaseReplacement(env, {
      book,
      resource,
      repo: file.repo,
      path: file.path,
      raw,
      masterSha,
      previousSha: state.sourceSha,
      syncedAt: state.syncedAt,
    });
    if (!hold) {
      console.log("reimport (user pull) stale-base check", { book, resource, reason: decision.reason });
      continue;
    }
    const now = Math.floor(Date.now() / 1000);
    // Per-resource: an operator who released ULT has said nothing about UST.
    const overridden = staleBaseOverrideResource === resource;
    const ok = await recordStaleBaseHold(
      env,
      hold,
      overridden ? "stale_tc_reexport_overridden" : "stale_tc_reexport",
      now,
    );
    await raiseStaleBaseHoldAlert(env, hold, !ok, overridden, alertObservedAt);
    console.warn("reimport (user pull): master file is a wholesale re-export from a stale translationCore base (#639)", {
      book,
      resource,
      masterSha,
      previousSha: hold.previousSha,
      incomingTcExportAt: hold.incomingTcExportAt,
      previousTcExportAt: hold.previousTcExportAt,
      syncedAt: hold.syncedAt,
      action: overridden ? "FORCE-RELEASED by operator — adopting anyway" : "REFUSED",
    });
    if (overridden) {
      perResource[resource].stale_base_overridden++;
      continue;
    }
    perResource[resource].stale_base_held++;
    // Drop the file: every downstream `want.has(r) && rRaw` guard then skips this
    // resource, so no verse is written and no watermark moves for it.
    if (resource === "ult") ultRaw = null;
    else ustRaw = null;
  }

  // Own-publish recognition on the user/admin "Pull from Door43" route (see
  // ownPublish.ts / the AMOS revert this fixes). This path runs the identical
  // per-verse merge as the nightly cron and could revert an app edit the same
  // way, so it needs the same corrected merge ancestor.
  //
  // DELIBERATELY WEAKER THAN THE NIGHTLY PATH: this only advances the watermark,
  // it does NOT skip the resource. A human explicitly asked to pull master, and
  // "recognized, so we did nothing" both violates that request and removes a real
  // capability — pulling master is how a bad D1 state gets restored from the last
  // good published render, and pristine/AI-owned rows are refreshed from master by
  // the normal row loop below. Skipping here would silently disable that repair
  // route during the window before the next export push. Stamping alone is enough
  // for the attribution the bug was about: with the ancestor corrected to the
  // render master actually holds, an edited verse gets `keep_master_unchanged`
  // instead of `adopt_conflict`, so the app edit survives while pristine rows
  // still refresh. Every other guard in this system offers a human an override;
  // this path IS the human, so it gets the correction without the veto.
  //
  // This now protects BOTH merges. PR #444 added the TSV three-way merge for
  // edited tn/tq/twl rows (tsvMerge.ts), and it reads the SAME ancestor cutoff —
  // reconstructTsvBases folds edit_log up to `created_at < master_confirmed_at`.
  // So the stale watermark this PR fixes was silently breaking that merge in
  // exactly the same way it broke the verse merge: our own merged export read as
  // a foreign edit, and an app-edited note/question/link overwritten by
  // `adopt_conflict`. The stamp below lands BEFORE the getMasterConfirmedAt reads
  // for all five resources, which is why it must stay above them.
  //
  // Runs AFTER the dcs_404 tally above (recognition must not affect what is
  // reported missing) and BEFORE the ancestor-cutoff reads below, which is the
  // whole point — those reads must see the advanced watermark. `masterSha` is not
  // available on this route (no SHA gate here), so source_sha is left untouched.
  // Read-only view of this run's fetched files — recognition never rewrites them
  // (that is the nightly path's behavior, deliberately not this one), so a plain
  // snapshot is enough and the raw variables below stay the single source of truth.
  const fetchedRaw: Record<Resource, string | null> = {
    ult: ultRaw, ust: ustRaw, tn: tnRaw, tq: tqRaw, twl: twlRaw,
  };
  // Which resources still need a "who moved master" walk (#540 item 1). Recorded
  // here rather than fetched here: the walk is bounded by this pair's
  // `master_confirmed_at`, which is read below — and it must be read AFTER the
  // own-publish stamp lands, or the walk would start from a watermark this run
  // has already superseded. A resource recognized as our own publish is skipped
  // entirely: recognition means master did not move under us at all.
  const needsLineage = new Set<Resource>();
  // The pairs whose decline was a measured byte difference, with the state the
  // comparison ran against — handed to the walk so it can say why master differs
  // (accountOwnPublishDecline). Same gate as the nightly path.
  const ownDeclines = new Map<Resource, ResourceSyncState>();
  for (const resource of ALL_RESOURCES) {
    const raw = fetchedRaw[resource];
    if (!want.has(resource) || raw == null) continue;
    const state = await resourceSyncState(env, book, resource);
    const own = await recognizePushedRender(raw, state);
    if (!own.recognized) {
      needsLineage.add(resource);
      if (own.reason === "content_differs") ownDeclines.set(resource, state);
      continue;
    }
    const stamped = await markOwnPublishConverged(
      env,
      book,
      resource,
      own.readAt,
      state.pushedEditId,
      null,
      alertObservedAt,
    );
    if (stamped) perResource[resource].own_publish_converged++;
    console.log("reimport recognized master's movement as our own publish", {
      book,
      resource,
      confirmedAt: own.readAt,
      stamped,
      skipped: false,
    });
  }

  // FIX 1 (hoist): read the verse-merge ancestor cutoff ONCE per (book,
  // resource) for this whole run, not once per chapter — see
  // getMasterConfirmedAt. 2 reads total for this run (ult + ust), down from
  // one per chapter.
  // Carries this run's lineage alongside the cutoff — one object per pair, so a
  // merge call site cannot receive an ancestor without the attribution that goes
  // with it, and so the walk is bounded by the very watermark the ancestor is
  // reconstructed from (see loadMasterLineage).
  const withLineage = async (cutoff: MergeCutoff | null, resource: Resource): Promise<MergeCutoff | null> => {
    if (cutoff == null) return null;
    // #653: the same walk retires resolved merge_no_base flags, and the count
    // has to reach this run's summary — it is per (book, resource), so it is
    // added once here rather than inside the per-chapter row loops.
    const stats = { noBaseCleared: 0 };
    const lineage = needsLineage.has(resource)
      ? await loadMasterLineage(
          env,
          book,
          resource,
          cutoff.confirmedAt,
          cutoff.editId,
          stats,
          ownDeclines.get(resource) ?? null,
          alertObservedAt,
          // #1063: the verse files were fetched pinned; #658 may only stamp a
          // merge at or before that commit. TSV keeps the unpinned behavior:
          // its cutoff below is the pre-walk read, so a stamp cannot reach it.
          resource === "ult" ? ultSha : resource === "ust" ? ustSha : undefined,
        )
      : null;
    perResource[resource].merge_no_base_cleared += stats.noBaseCleared;
    // #658 may advance the boundary inside loadMasterLineage. Re-read verse
    // resources afterward so this same user-triggered run sees it, and attach
    // #790's exact confirmed-render bases once for all chapter calls.
    const current = resource === "ult" || resource === "ust"
      ? await getMasterConfirmedAt(env, book, resource, true)
      : cutoff;
    // #1005: our newer, not-yet-confirmed publish, when the lineage shows it
    // landed. Reads nothing unless the lineage could let it matter.
    const unconfirmedPublish = await loadUnconfirmedPublishVerses(env, book, resource, lineage);
    return { ...current, lineage, unconfirmedPublish };
  };

  const masterConfirmedAtUlt = await withLineage(
    want.has("ult") && ultRaw ? await getMasterConfirmedAt(env, book, "ult") : null,
    "ult",
  );
  const masterConfirmedAtUst = await withLineage(
    want.has("ust") && ustRaw ? await getMasterConfirmedAt(env, book, "ust") : null,
    "ust",
  );
  // TSV merge ancestor cutoffs — same once-per-run hoist as ult/ust above (the
  // three-way merge for edited tn/tq/twl rows reads this in applyTsvRows). NULL
  // means this (book, resource) has never been positively confirmed on master,
  // so the merge stays inert and edited rows behave exactly as before.
  const masterConfirmedAtTn = await withLineage(
    want.has("tn") && tnRaw ? await getMasterConfirmedAt(env, book, "tn") : null,
    "tn",
  );
  const masterConfirmedAtTq = await withLineage(
    want.has("tq") && tqRaw ? await getMasterConfirmedAt(env, book, "tq") : null,
    "tq",
  );
  const masterConfirmedAtTwl = await withLineage(
    want.has("twl") && twlRaw ? await getMasterConfirmedAt(env, book, "twl") : null,
    "twl",
  );

  // P2.5 (subrequest budget): apply the TSV resources at the BOOK level, not per
  // chapter. The three-way merge for edited tn/tq/twl rows does one batched
  // edit_log read (reconstructTsvBases) per applyTsvRows call; calling it once per
  // chapter meant one such read per chapter with edited candidates, and this
  // (unchunked) full-book path — the user "Pull from Door43" route AND the
  // post-export reimport (postExport.ts submits every chapter; it runs inside
  // ExportWorkflow, so it would spend from that run's shared budget, but it is
  // dormant while VALIDATORS is empty) — was already near the ~1000-subrequest
  // cap on the largest books (PSA ~151 ch). applyTsvRows is
  // chapter-independent (makeVerseSortOrder is a per-verse ordinal; tnContentKey
  // includes chapter/verse so book-scope dedup is identical to per-chapter), so
  // one call over all non-locked chapters' rows yields the same result at a fixed
  // read cost. Verses stay per-chapter: applyVerseRows folds its ancestor via a
  // sub-select in the row read (no separate reconstruction read to hoist).
  // Issue #828: per-RESOURCE, not per-chapter — a `tqs` run owns tq and nothing
  // else. One set per TSV kind, because collectTsvRows below filters each kind's
  // rows independently and a chapter can be locked for one kind and open for
  // another.
  const nonLockedChapters: Record<TsvKind, Set<number>> = { tn: new Set(), tq: new Set(), twl: new Set() };
  // Issue #1137 (review A3): this path is never retried, so a pull that died
  // between a verse's speculative conflict upsert and its CAS (a 502) leaves
  // that unlanded claim for no one to clean up. Before writing, roll back any
  // run's unsettled capture in these chapters older than
  // STALE_SPECULATION_SECONDS (no live run can own one that old). The run id
  // is fresh, so it matches no row: only stale captures qualify. One batch.
  const pullVerseResources = (["ult", "ust"] as const).filter((r) => want.has(r) && (r === "ult" ? ultRaw : ustRaw));
  if (pullVerseResources.length > 0 && chapters.length > 0) {
    await rollBackDeadAttemptConflicts(
      env, book, [...pullVerseResources], Math.min(...chapters), Math.max(...chapters), crypto.randomUUID(),
      Math.floor(Date.now() / 1000) - STALE_SPECULATION_SECONDS,
    );
  }
  for (const chapter of chapters) {
    const lockedRes = await lockedResourcesForChapter(env, book, chapter);
    for (const r of resources) {
      if (!lockedRes.has(lockedResourceFor(r))) continue;
      perResource[r].skipped_locked++;
      perResource[r].chapters_locked++;
    }
    for (const kind of ["tn", "tq", "twl"] as TsvKind[]) {
      if (!lockedRes.has(kind)) nonLockedChapters[kind].add(chapter);
    }
    if (lockedRes.has("verse")) continue;

    if (want.has("ult") && ultRaw) {
      const c = await reimportVersesForChapter(env, book, chapter, ultRaw, "ULT", userId, masterConfirmedAtUlt);
      addCounts(perResource.ult, c);
    }
    if (want.has("ust") && ustRaw) {
      const c = await reimportVersesForChapter(env, book, chapter, ustRaw, "UST", userId, masterConfirmedAtUst);
      addCounts(perResource.ust, c);
    }
  }

  // Parse each TSV file ONCE and collect the rows for the non-locked requested
  // chapters, then a single applyTsvRows per kind. Parsing once (not once per
  // chapter, as the old rowsForChapter loop did) also drops the repeated
  // whole-file parseTsv the chunked path already avoids for the same CPU reason.
  const collectTsvRows = (raw: string, kind: TsvKind): ParsedTsvRow[] => {
    const rows: ParsedTsvRow[] = [];
    for (const r of parseTsv(raw).rows) {
      const p = parseTsvRow(r, kind);
      if (p && nonLockedChapters[kind].has(p.chapter)) rows.push(p);
    }
    return rows;
  };
  if (want.has("tn") && tnRaw) {
    addCounts(perResource.tn, await applyTsvRows(env, book, "tn", collectTsvRows(tnRaw, "tn"), userId, masterConfirmedAtTn));
  }
  if (want.has("tq") && tqRaw) {
    addCounts(perResource.tq, await applyTsvRows(env, book, "tq", collectTsvRows(tqRaw, "tq"), userId, masterConfirmedAtTq));
  }
  if (want.has("twl") && twlRaw) {
    addCounts(perResource.twl, await applyTsvRows(env, book, "twl", collectTsvRows(twlRaw, "twl"), userId, masterConfirmedAtTwl));
  }

  // Issue #427, option 3: sweep tombstones whose id no longer appears
  // anywhere in master's file for this book — see sweepObsoleteTombstones for
  // why this is disjoint from applyTsvRows' own tombstone branch above. Runs
  // against the WHOLE book's raw text (not `collectTsvRows`' nonLockedChapters
  // filter) — a locked chapter's rows are still on master, just not applied
  // to D1 this run, and still count as "present" for sweep purposes.
  if (want.has("tn") && tnRaw) {
    const res = await sweepObsoleteTombstones(env, book, "tn", tnRaw, tnVerifiedComplete);
    if (res.swept > 0) console.log("reimport swept obsolete tn tombstones", { book, swept: res.swept });
  }
  if (want.has("tq") && tqRaw) {
    const res = await sweepObsoleteTombstones(env, book, "tq", tqRaw, tqVerifiedComplete);
    if (res.swept > 0) console.log("reimport swept obsolete tq tombstones", { book, swept: res.swept });
  }
  if (want.has("twl") && twlRaw) {
    const res = await sweepObsoleteTombstones(env, book, "twl", twlRaw, twlVerifiedComplete);
    if (res.swept > 0) console.log("reimport swept obsolete twl tombstones", { book, swept: res.swept });
  }

  // FIX 4: fire the verse-merge-conflict banner once per (book, resource) for
  // this whole run, not once per chapter (a per-chapter DELETE-then-INSERT
  // alert would have chapter N's alert erase chapter N-1's — see
  // raiseVerseMergeConflictAlert's own comment). It derives its content by
  // reading verse_merge_conflicts directly, so it also reports conflicts that
  // survived from an earlier run.
  if (want.has("ult")) {
    await raiseVerseMergeConflictAlert(env, book, "ult", {
      recordingFailed: perResource.ult.merge_record_failed === true,
      noBaseCount: perResource.ult.merge_no_base,
      noBaseRefs: perResource.ult.merge_no_base_refs,
      bookLocked: () => bookLockedForAlert(env, book, "ult"),
      noBaseEditorRefs: perResource.ult.merge_no_base_editor_refs,
      observedAt: alertObservedAt,
    });
  }
  if (want.has("ust")) {
    await raiseVerseMergeConflictAlert(env, book, "ust", {
      recordingFailed: perResource.ust.merge_record_failed === true,
      noBaseCount: perResource.ust.merge_no_base,
      noBaseRefs: perResource.ust.merge_no_base_refs,
      bookLocked: () => bookLockedForAlert(env, book, "ust"),
      noBaseEditorRefs: perResource.ust.merge_no_base_editor_refs,
      observedAt: alertObservedAt,
    });
  }

  // Soft-delete pristine rows whose ids master no longer carries — for the
  // chapters this run touched. The nightly runChunkedReimport already does
  // this; the user-triggered path must too, or an out-of-band master deletion
  // (e.g. a Zulip-run AI rewrite that replaced a verse's notes with new ids,
  // imported via this route) leaves the old ids orphaned in D1 with no human
  // edit to protect them — they then export back onto master as resurrected
  // rows. softDeleteRemovedTsvRows compares against the WHOLE file's id set and
  // only touches pristine rows in covered chapters (see its guardrails).
  const tsvRawByKind: Record<TsvKind, string | null> = { tn: tnRaw, tq: tqRaw, twl: twlRaw };
  const tsvVerifiedByKind: Record<TsvKind, boolean> = {
    tn: tnVerifiedComplete,
    tq: tqVerifiedComplete,
    twl: twlVerifiedComplete,
  };
  // Issue #832: the same merge-ancestor cutoffs already hoisted above for
  // applyTsvRows' three-way merge, reused here so the prune can tell whether
  // an AI-only row's newest edit has actually reached a confirmed export yet.
  const tsvCutoffByKind: Record<TsvKind, MergeCutoff | null> = {
    tn: masterConfirmedAtTn,
    tq: masterConfirmedAtTq,
    twl: masterConfirmedAtTwl,
  };
  for (const kind of ["tn", "tq", "twl"] as TsvKind[]) {
    const raw = tsvRawByKind[kind];
    if (!want.has(kind) || !raw) continue;
    try {
      const res = await softDeleteRemovedTsvRows(
        env,
        book,
        kind,
        raw,
        chapters,
        tsvVerifiedByKind[kind],
        tsvCutoffByKind[kind],
      );
      perResource[kind].deleted += res.deleted;
      perResource[kind].skipped_locked += res.skippedLocked;
    } catch (e) {
      perResource[kind].errors.push(`${kind} prune: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Canonical TWL order post-pass. classifyReimportRow deliberately PRESERVES a
  // content-identical twl row's local sort_order (the HOS reorder-revert fix), so
  // a content-identical-but-misordered file never adopts canonical order through
  // the row loop. Order is instead owned by this pass: now that D1's ULT verses
  // are current (all resources applied above), recompute the ULT-position
  // ordering — the SAME diff the nightly export computes
  // (computeTwlSortOrderUpdates) — and write it. Reads twl rows + ULT from D1 (no
  // dependency on twlRaw), so it also runs on a ULT-ONLY import: re-aligning the
  // ULT changes the canonical order, and D1's twl sort_order must follow. Mirrors
  // the nightly `twl || ult` gate.
  if (want.has("twl") || want.has("ult")) {
    try {
      perResource.twl.twl_reordered += await canonicalizeTwlOrder(env, book);
    } catch (e) {
      perResource.twl.errors.push(`twl canonical order: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  for (const r of resources) addCounts(totals, perResource[r]);

  return { book, perResource, totals };
}

// ── TSV resources (tn / tq / twl) ──────────────────────────────────────────

type TsvKind = "tn" | "tq" | "twl";

interface ParsedTsvRow {
  id: string;
  // True when `id` is NOT master's literal ID — parseTsvRow rewrote a malformed
  // one through coerceRowId (rowId.ts). Issue #427: this must suppress the
  // tombstone/conflict *blocked* counters. coerceRowId is a hash, so two
  // different malformed master IDs can (rarely, since #428) land on the
  // same coerced value, and a coerced ID can land on an unrelated tombstone.
  // Neither is "master reissued this ID to a different row" — the coerced ID was
  // never the row's identity in the first place, so the reissue inference is
  // meaningless for it. Counting those as blocked would withhold the watermark,
  // and that withhold has no automatic release (see raiseTombstoneBlockAlert),
  // so a documented-benign coercion no-op would freeze the book's export.
  idCoerced?: boolean;
  refRaw: string;
  chapter: number;
  verse: number;
  occurrence: number | null;
  tags: string | null;
  // tn-specific
  support_reference?: string | null;
  quote?: string | null;
  note?: string | null;
  // tq-specific
  question?: string | null;
  response?: string | null;
  // twl-specific
  orig_words?: string | null;
  tw_link?: string | null;
}

// Normalize one raw TSV record into a ParsedTsvRow (no chapter filter). Shared
// by the reimport row loops (runReimport's collectTsvRows + reimportStagedChunk)
// and changedTsvChapters (the diff gate) so they agree exactly on field
// normalization — otherwise the gate could mis-classify a chapter as unchanged.
// Returns null for a row with no ID.
function parseTsvRow(r: Record<string, string>, kind: TsvKind): ParsedTsvRow | null {
  const rawId = r["ID"];
  if (!rawId) return null;
  // Guard 1 (defense-in-depth): coerce a malformed master id (e.g. the
  // digit-first ids an old newRowId bug minted before PR #225) to a valid one
  // BEFORE it's used anywhere. Coercing in this single shared normalizer is what
  // keeps the three reimport consumers consistent — the apply path's by-id read,
  // the diff gate (changedTsvChapters), and the prune (softDeleteRemovedTsvRows)
  // all see the SAME coerced id, so an inserted-under-coerced-id row is never
  // mistaken by the prune for a row master "no longer carries" and deleted. The
  // coercion is deterministic, so it's idempotent across nights and a no-op for
  // every well-formed id. (storedTsvRowToParsed deliberately does NOT coerce, so
  // a legacy bad id already in D1 mismatches the coerced incoming id, re-runs the
  // chapter, and self-heals: insert coerced + prune removes the stale raw id.)
  const id = coerceRowId(rawId);
  const refRaw = r["Reference"] ?? "";
  const [ch, v] = refParts(refRaw);
  const occRaw = r["Occurrence"];
  const occurrence = occRaw === "" || occRaw == null ? null : parseInt(occRaw, 10) || 0;
  const base: ParsedTsvRow = {
    id,
    // Record that the id is ours, not master's — see ParsedTsvRow.idCoerced.
    // coerceRowId is a strict no-op for a well-formed id, so this is false for
    // essentially every real row.
    idCoerced: id !== rawId,
    refRaw,
    chapter: ch,
    verse: v,
    occurrence,
    tags: r["Tags"] || null,
  };
  if (kind === "tn") {
    base.support_reference = r["SupportReference"] || null;
    base.quote = r["Quote"] || null;
    base.note = r["Note"] || null;
  } else if (kind === "tq") {
    base.quote = r["Quote"] || null;
    base.question = r["Question"] || null;
    base.response = r["Response"] || null;
  } else {
    base.orig_words = r["OrigWords"] || null;
    base.tw_link = r["TWLink"] || null;
  }
  return base;
}
// #1419: export.ts's revert report matches these payloads (as logged to
// edit_log) against master's row; revertImportPayloadShape.test.mjs pins that.
export const parseTsvRowForTest = (r: Record<string, string>, kind: TsvKind): ParsedTsvRow | null => parseTsvRow(r, kind);

// Master's tn/tq rows in file order, read with the reimport's own normalizer
// so the export's order guard (orderRenderedTsvLikeMaster, #1495) places
// every row in the same verse the nightly order plan does.
export function masterOrderRows(rawTsv: string, kind: "tn" | "tq"): IncomingOrderRow[] {
  const out: IncomingOrderRow[] = [];
  for (const r of parseTsv(rawTsv).rows) {
    const p = parseTsvRow(r, kind);
    if (p && p.chapter >= 0) out.push({ id: p.id, chapter: p.chapter, verse: p.verse });
  }
  return out;
}


// Upsert already-parsed TSV rows (any chapters). Batched to save subrequests,
// which every step of a nightly run shares (#1500): ONE chunked read of the
// current rows, an in-memory diff, then env.DB.batch() of the pristine UPDATEs
// (+ their edit_log rows). New rows are rare in a reimport, so inserts stay a per-row path. The
// old per-row UPDATE loop issued ~5 D1 calls per row and blew the cap on
// large books — DO NOT revert it (PR #180 batched this; a later refactor
// reverted it; PR #195 re-batched). See the nightly-sync-subrequest-cap entry
// in STATE.md (Lessons learned).
//
// sort_order: for tn/tq, a whole-verse plan made before any write
// (planVerseSortOrders, tsvVerseOrder.ts, issue #1404): a verse whose D1 order
// already matches master keeps its numbers, a verse that disagrees is
// renumbered as a whole, and a verse a person changed in-app since the last
// confirmed export keeps D1's order. twl keeps the per-verse file ordinal
// (makeVerseSortOrder); its canonical post-pass owns twl order. The pristine guard +
// version-CAS stay ON each UPDATE, so a translator edit landing between the read
// and the batch matches 0 rows (no clobber) and is counted skipped_edited.
// Exported for the integration test ONLY (reimportJourney.test.mjs). Issue #427:
// the tombstone-collision claims were previously asserted by a test that
// hand-copied this function's SQL, which proves nothing if the real SQL later
// drifts — notably the `existing` read's deliberate absence of a
// `deleted_at IS NULL` filter, which is the whole reason a tombstoned id reaches
// the tombstone branch instead of the insert. Driving the real function is what
// makes that claim drift-detecting. Not part of the module's public API.
export async function applyTsvRows(
  env: Env,
  book: string,
  kind: TsvKind,
  incoming: ParsedTsvRow[],
  userId: number | null,
  // Three-way merge ancestor cutoff for this (book, resource), hoisted once per
  // run by the caller (getMasterConfirmedAt). `confirmedAt` NULL — or the whole
  // object null (resource not present this run) — means never positively
  // confirmed on master: the three-way merge for edited rows stays inert and
  // they fall back to the pre-existing ancestor-free computeEditedFieldMerge,
  // exactly as before. `editId` (P1.3) is the precise id boundary when present.
  cutoff: MergeCutoff | null = null,
): Promise<ReimportCounts> {
  const counts = zeroCounts();
  if (incoming.length === 0) return counts;
  const now = Math.floor(Date.now() / 1000);
  const masterConfirmedAt = cutoff?.confirmedAt ?? null;
  const masterEditId = cutoff?.editId ?? null;
  // Door43 master is authoritative for a locked book's tn/tq/twl merge too
  // (issue #950 — verseMerge.ts step 3b's rule for verse content, mirrored
  // here for TSV fields). Read here, just before the row read below, not
  // carried on the cutoff — same reasoning as applyVerseRows's own copy of
  // this line: the cutoff can be minutes old in the chunked nightly, and a
  // lock or unlock in between must be honored. Gated on masterConfirmedAt so
  // an (book, resource) never yet confirmed on master still falls back to the
  // pre-existing ancestor-free handling exactly as before this fix.
  const bookLocked = masterConfirmedAt != null && (await effectiveBookLock(env, book)) != null;
  // #686, hoisted ONCE per (book, kind) rather than evaluated per row. The
  // lineage is measured once per (book, resource) per run and rides in on the
  // cutoff, so every row in this call gets the identical string — and the
  // per-row form ran displayAuthor's regex passes over every author for every
  // row in a book (thousands, for a late-alphabet TSV). Nothing about the
  // value is row-specific; see the granularity note on door43Actor.
  const door43 = door43Actor(cutoff?.lineage);

  // One read of the comparable + pristine-predicate columns for the incoming
  // ids (chunked under the 100 bound-param limit) so classification is in memory.
  const pristineCols =
    kind === "tn"
      ? "version, updated_by, deleted_at, trashed_at, preserve, hint"
      : "version, updated_by, deleted_at";
  const existing = new Map<string, Record<string, unknown>>();
  const ids = incoming.map((r) => r.id);
  for (let i = 0; i < ids.length; i += WRITE_BATCH) {
    const slice = ids.slice(i, i + WRITE_BATCH);
    // ?1 = book, ?2 = kind (edit_log.kind = the resource name), ids from ?3.
    const inClause = slice.map((_, j) => `?${j + 3}`).join(", ");
    // latest_source: source of the latest content-bearing edit_log entry, so we
    // can tell an AI-only row (updated_by set, latest source = ai_pipeline) apart
    // from a human edit. Same subquery deleteUnkeptTns used before it moved to classifyKept.
    const rs = await env.DB.prepare(
      // review_reason is selected alongside review_kind because two flag writers
      // below compare against it to avoid re-writing an identical message every
      // night — and a version bump is not free (#539). Without the column those
      // comparisons run against `undefined` and never short-circuit.
      // review_master_json is selected for the same two writers (#1258): a
      // re-stamp of the same kind of flag keeps the first mint's `_meta.flag_at`
      // (snapshotMint), so it has to read the snapshot already on the row.
      `SELECT id, ${TSV_STORED_COLS[kind]}, sort_order, ${pristineCols}, review_kind, review_reason, review_master_json,
              (SELECT source FROM edit_log
                 WHERE kind = ?2 AND row_key = ${kind}_rows.id
                   AND (book = ?1 OR book IS NULL)
                   AND action IN ('create', 'update')
                 ORDER BY id DESC LIMIT 1) AS latest_source
         FROM ${kind}_rows WHERE book = ?1 AND id IN (${inClause})`,
    )
      .bind(book, kind, ...slice)
      .all<Record<string, unknown>>();
    for (const row of rs.results) existing.set(String(row.id), row);
  }

  // Guard 2 (defense-in-depth, TN only): content-dedup. Prevents the AI-note
  // duplication round-trip (see tnDedup.ts). Decide up front which insert
  // candidates duplicate a row that will already exist LIVE + PRISTINE under a
  // different id — the decision is pure (no extra D1 read), off the by-id
  // `existing` map we just loaded.
  let skipDupIdx = new Set<number>();
  if (kind === "tn") {
    const existsAnyId = new Set(existing.keys());
    const existsPristineId = new Set(
      [...existing].filter(([, cur]) => isPristineTsv(kind, cur)).map(([id]) => id),
    );
    skipDupIdx = planTnContentDedup(incoming, existsPristineId, existsAnyId);
  }

  // Issue #1404: plan every tn/tq verse's numbering as a whole before any
  // write (see tsvVerseOrder.ts). Needs every LIVE row in the incoming
  // chapters, not only the incoming ids: a note created in-app and not yet
  // exported is in D1's verse but not in master's, and it has to keep its
  // place when the verse is renumbered. One read per call (one chapter on the
  // nightly path, the whole book on runReimport). twl is left out: its
  // canonical post-pass (canonicalizeTwlOrder) owns twl order.
  let orderPlan: VerseOrderPlan | null = null;
  let liveForOrder: LiveOrderRow[] = [];
  if (kind !== "twl") {
    let minCh = Infinity;
    let maxCh = -Infinity;
    for (const r of incoming) {
      if (r.chapter < minCh) minCh = r.chapter;
      if (r.chapter > maxCh) maxCh = r.chapter;
    }
    const rs = await env.DB.prepare(
      `SELECT id, chapter, verse, sort_order, last_change_action, last_change_source, updated_at
         FROM ${TSV_TABLE[kind]} WHERE book = ?1 AND chapter BETWEEN ?2 AND ?3 AND deleted_at IS NULL`,
    )
      .bind(book, minCh, maxCh)
      .all<LiveOrderRow>();
    liveForOrder = (rs.results ?? []).map((r) => ({
      ...r,
      id: String(r.id),
      chapter: Number(r.chapter),
      verse: Number(r.verse),
      sort_order: r.sort_order == null ? null : Number(r.sort_order),
      updated_at: r.updated_at == null ? null : Number(r.updated_at),
    }));
    orderPlan = planVerseSortOrders(kind, incoming, liveForOrder, masterConfirmedAt);
    if (orderPlan.localOwnedVerses > 0 || orderPlan.renumberedVerses > 0) {
      console.log("reimport: verse order plan", {
        book,
        resource: kind,
        renumberedVerses: orderPlan.renumberedVerses,
        localOwnedVerses: orderPlan.localOwnedVerses,
      });
    }
  }

  // Classify. Inserts run per-row (DCS-new rows are rare); updates +
  // resurrections are batched.
  const nextSort = makeVerseSortOrder();
  const updates: Array<{ row: ParsedTsvRow; sortOrder: number; oldVersion: number }> = [];
  // Pristine rows whose content already matched master and whose sort_order
  // master owns (tq, or a tn/twl row with no stored order to preserve) but
  // diverged from file order. Deliberately NOT folded into `updates` — that
  // batch's statement rewrites every content column and bumps version; this
  // is a version-neutral sort_order-only write, same shape as `flagClears`
  // (issue #610). A row whose content also diverged still takes the full
  // `updates` write, order included.
  const reorders: Array<{ id: string; sortOrder: number; oldVersion: number }> = [];
  // AI-only rows to re-seed from master AND reclaim to master-owned (updated_by
  // → NULL). Written under a relaxed guard (version-CAS + protection re-assert)
  // in their own batch so the pristine UPDATE's `updated_by IS NULL` guard stays
  // untouched. Counted `reimported_ai`.
  const aiReseeds: Array<{ row: ParsedTsvRow; sortOrder: number; oldVersion: number }> = [];
  const resurrects: Array<{ row: ParsedTsvRow; sortOrder: number; oldVersion: number }> = [];
  // Issue #427, option 1: reissued tombstones whose slot master's row will
  // reclaim. Deliberately its OWN array, not folded into `resurrects` — reclaim
  // is semantically different (see the tombstone branch below and the "Batch
  // the reclaims" write site): resurrect only fires for a narrow self-heal case
  // (pristine content AND the last delete was a reimport prune bug) and keeps
  // the pristine guard (trashed_at/preserve/hint); reclaim fires for ANY
  // tombstone regardless of how/why it was deleted, because the row being
  // written is a completely different logical entity from whatever the
  // tombstone used to protect.
  const reclaims: Array<{ row: ParsedTsvRow; sortOrder: number; oldVersion: number }> = [];
  // Rows classified "edited" (human-owned) that diverge from master. Deferred
  // and resolved AFTER this loop so the three-way-merge ancestor can be
  // reconstructed for all of them in ONE batched edit_log read
  // (reconstructTsvBases), not one read per row — the subrequest-budget
  // discipline this whole function exists for. Each resolves to either a merge
  // write (adopt master's field(s)) or a plain skipped_edited.
  const editedCandidates: Array<{ row: ParsedTsvRow; cur: Record<string, unknown> }> = [];
  // Ids of rows carrying a review_kind='ref_moved' flag that this run resolved:
  // master and D1 now agree on the reference, so the flag has nothing left to
  // report (issue #588). Collected rather than written inline for the same
  // subrequest-budget reason as every other array here, and written by its own
  // small batch below — deliberately NOT folded into `updates`, whose statement
  // adopts master's content and bumps the version.
  const flagClears: string[] = [];
  // Combined writes for edited rows: the union of the three-way merge's adopted
  // SUBSTANTIVE fields (tsvMerge.ts) and the ancestor-free computeEditedFieldMerge
  // fields (tags / whitespace-only note), plus review_kind/review_reason on a
  // both-sides-changed conflict. One write per row so two writers never race the
  // same version. version-CAS + re-asserted protections; updated_by untouched
  // (the row stays human-owned — the next sync then sees D1==master and no-ops).
  const editedWrites: Array<{
    id: string;
    oldVersion: number;
    chapter: number;
    verse: number;
    fields: Record<string, unknown>;
    conflict: boolean;
    // A substantive three-way adoption landed in this write (drives merge_adopted
    // + the lost-CAS watermark withhold).
    adopted: boolean;
    // The ancestor-free field merge (tags / whitespace note) contributed fields
    // to this write — tallied as merged_fields INDEPENDENTLY of adopted.
    heuristic: boolean;
    // A contested field on this row was kept from D1 because no human commit
    // was behind master's side (#540 item 2). Carried only so the adoption log
    // line can say a mixed row is mixed.
    keptAiConflict?: boolean;
    // Issue #672: this write includes a torn-row chapter/verse correction
    // (`fields.chapter`/`fields.verse`, sourced from the row's own ref_raw,
    // never from master's). Drives ref_healed + the lost-CAS watermark
    // withhold, same shape as `adopted`.
    healedRef: boolean;
    // The heal is the ONLY thing this write does — no adopted/flagged content,
    // no heuristic merge. Selects the "ref_heal"/"system" provenance stamp
    // instead of this batch's "sync_merge"/"dcs_sync"/door43 one, so a pure
    // D1 self-correction is never misattributed to a Door43 commit.
    pureHeal: boolean;
    // #1347: this write was decided under the preserved-row gate (a person
    // moved master, or the author is unknown and this write is only the flag),
    // so its WHERE drops `preserve = 0` and keeps every other protection and the
    // version CAS. False for every other row, whose WHERE still re-asserts
    // preserve = 0: a preserve toggle does not bump version, so that predicate
    // is what stops a write decided on an unpreserved row (an AI one-sided
    // adopt, say) from landing on a note preserved mid-run.
    allowPreserved: boolean;
  }> = [];
  // Ids this pass has already INSERTED. `existing` is read once, before the
  // loop, and is never updated afterwards — so if master's own file carries the
  // same id twice, the second occurrence still finds nothing in `existing`,
  // reaches the insert, and is refused by ON CONFLICT with 0 changes. That is a
  // duplicate id ON MASTER, not a primary-key collision with a tombstone, and it
  // must NOT be counted as conflict_skipped: conflict_skipped withholds the
  // watermark, and a duplicate id never clears by itself, so mislabelling it
  // would freeze that book's export indefinitely over a cosmetic condition the
  // old code (rightly) treated as harmless. This repo has shipped duplicated
  // master rows before (the ISA 48 delete+dup repair, the AI TN duplication
  // round-trip), so the case is real, not theoretical. Caught BEFORE the insert
  // so the two causes never share a counter.
  const insertedThisPass = new Set<string>();
  for (let i = 0; i < incoming.length; i++) {
    const row = incoming[i];
    // nextSort runs for every row so the twl ordinal (and the tn/tq fallback,
    // when the plan leaves a row out) still counts from the verse's first row.
    const fileSort = nextSort(row.chapter, row.verse);
    const sortOrder = orderPlan?.planned.get(verseOrderKey(row.id, row.chapter, row.verse)) ?? fileSort;
    const cur = existing.get(row.id);
    if (!cur) {
      if (insertedThisPass.has(row.id)) {
        counts.skipped_dup++;
        console.warn("reimport: master file carries this id more than once", {
          book,
          resource: kind,
          id: row.id,
          ref: row.refRaw,
        });
        continue;
      }
      if (skipDupIdx.has(i)) {
        counts.skipped_dup++;
        console.warn("reimport: skipped duplicate-content tn row", {
          book,
          id: row.id,
          chapter: row.chapter,
          verse: row.verse,
        });
        continue;
      }
      try {
        // #686: master's row is new to D1 — a sync_merge, attributed to
        // whichever Door43 author this run's lineage actually measured (never
        // guessed; door43Actor falls back to the honest "Door43 sync" when
        // nobody was).
        const outcome = await tryInsertTsvRow(env, book, kind, row, sortOrder, {
          action: "sync_merge",
          source: "dcs_sync",
          actor: door43,
        });
        if (outcome === "inserted") {
          counts.inserted++;
          insertedThisPass.add(row.id);
          await logEdit(env, kind, row.id, book, userId, null, 1, "create", row);
        } else if (outcome === "unknown") {
          // D1 reported no row count, so we do not know whether this row landed.
          // Do NOT call that a conflict: `conflict_skipped` withholds the
          // watermark and a mis-read here would freeze the book's export on a
          // run where nothing was wrong. Taint the run instead — same "absent
          // measurement must not be laundered into a value" rule the rest of
          // this file follows, applied in the red direction as well as the green.
          counts.counts_incomplete = true;
          console.warn("reimport: insert returned no row count — treating as unknown, not as a conflict", {
            book,
            resource: kind,
            id: row.id,
          });
        } else if (row.idCoerced) {
          // The (book, id) slot is taken, but this id is OURS — coerceRowId
          // hashed a malformed master id into a new one, so a collision
          // here says nothing about master reissuing anything. Documented-benign
          // no-op (see ParsedTsvRow.idCoerced); count it as a duplicate, never as
          // a blocked drop, or a coercion collision would freeze the export.
          counts.skipped_dup++;
          console.warn("reimport: coerced id collided — benign, not counted as blocked", {
            book,
            resource: kind,
            coercedId: row.id,
            ref: row.refRaw,
          });
        } else {
          // 0 rows written by `ON CONFLICT(id, book) DO NOTHING` on a row the
          // diff said to insert, and NOT a duplicate id within master's own file
          // (that is caught above). The (book, id) slot is held by something the
          // `existing` read didn't return — in practice a row created between
          // the read and this insert. Issue #427 — count it as a conflict skip
          // and let it withhold the watermark. The old code called this "raced"
          // and folded it into skipped_noop, which both asserted an unmeasured
          // cause and hid a real drop inside a benign counter.
          counts.conflict_skipped++;
          noteBlockedSample(counts, `${kind} ${row.id} @ ${row.refRaw} (id already taken)`);
        }
      } catch (e) {
        counts.errors.push(`${kind} ${row.id}: ${e instanceof Error ? e.message : String(e)}`);
      }
      continue;
    }
    // Tombstone master still carries. Normally a deleted row stays dead — but an
    // erroneous earlier prune (the HAB tn truncated-fetch incident: a short
    // master fetch soft-deleted 559 pristine rows master never actually dropped)
    // leaves a row that should still exist. Resurrect ONLY a pristine tombstone
    // whose latest delete was a reimport prune (source='dcs_reimport'); a
    // human-deleted/trashed row (or any non-reimport delete) stays dead. Must run
    // BEFORE the no-op check below: a tombstone whose content already matches
    // master still needs deleted_at cleared, so it can never be a no-op. See
    // tsvFetchLooksTruncated — this is the self-heal half of the same fix (the
    // gate stops new damage; this revives rows a past truncation already killed).
    if (cur.deleted_at != null) {
      if (isPristineTombstone(kind, cur) && (await lastTsvDeleteWasReimport(env, kind, row.id, book))) {
        resurrects.push({ row, sortOrder, oldVersion: Number(cur.version) });
      } else if (
        // Issue #427, option 1. The tombstone keeps its (book, id) primary key
        // forever, so master's row for that id cannot land via the normal INSERT
        // path — and that is CORRECT when master still carries it at the same
        // reference (a delete awaiting export: reclaiming there would resurrect
        // every pending deletion on the next nightly run). When master carries it
        // at a DIFFERENT reference the id has been reissued to a genuinely
        // different row, and master is authoritative for a row it still carries
        // — so RECLAIM the slot (batched below) instead of dropping it.
        // `!row.idCoerced` first: for a coerced id the "master reissued this id
        // to a different row" inference is meaningless — the id is ours, derived
        // from a hash, so landing on an unrelated tombstone at a
        // different reference is an expected collision, not evidence master
        // moved anything. Reclaiming (or counting it blocked) would either
        // corrupt an unrelated row or freeze the export over a documented-benign
        // no-op. See ParsedTsvRow.idCoerced.
        !row.idCoerced &&
        isReissuedTombstone(
          { refRaw: (cur.ref_raw as string | null) ?? null, chapter: Number(cur.chapter), verse: Number(cur.verse) },
          { refRaw: row.refRaw, chapter: row.chapter, verse: row.verse },
        )
      ) {
        reclaims.push({ row, sortOrder, oldVersion: Number(cur.version) });
      } else {
        // Same-reference tombstone (a delete awaiting export) — stays dead,
        // exactly as before this fix. Not counted tombstone_blocked: that would
        // withhold the watermark for a condition that clears itself once
        // tonight's export runs.
        counts.skipped_edited++;
      }
      continue;
    }
    // Classify content vs sort_order independently. A divergent sort_order on a
    // content-identical tn/twl row that already carries an order is a local
    // in-app reorder (rows.ts writes sort_order via a non-versioning fast path);
    // order flows app→master via the nightly export, so we must NOT adopt
    // master's file order and revert it — the HOS 11 TN / HOS 12 TWL
    // reorder-revert bug. That preservation is SCOPED: tq has no in-app reorder
    // (master owns its order), and a NULL sort_order has no order to preserve
    // (it must still be repaired to file order). Both fall through to the normal
    // adopt-from-master path. See classifyReimportRow for the full rationale.
    // NOTE: for twl this only preserves the row through the loop; canonical
    // (ULT-position) order is (re)asserted afterwards by the twl canonical
    // post-pass in runReimport, which owns twl sort_order. For tn, the noop
    // only keeps this row out of the content write: the verse's order is
    // decided by the whole-verse plan above, and the sort-only batch at the
    // end of this function applies it (issue #1404).
    const contentMatches =
      tsvRowSignature(kind, storedTsvRowToParsed(kind, cur)) === tsvRowSignature(kind, row);
    const sortMatches = (cur.sort_order == null ? null : Number(cur.sort_order)) === sortOrder;
    const preserveLocalOrder = (kind === "tn" || kind === "twl") && cur.sort_order != null;
    // "reimportable" spans pristine AND AI-only (see isReimportableRow); aiOnly
    // is the AI-only sub-case (updated_by set but latest edit_log source is AI).
    const reimportable = isReimportableRow({
      updated_by: cur.updated_by as number | null,
      latestSource: (cur.latest_source as string | null) ?? null,
      deleted_at: cur.deleted_at as number | null,
      trashed_at: cur.trashed_at as number | null,
      preserve: cur.preserve as number | null,
      hint: cur.hint as number | null,
      kind,
    });
    const aiOnly = reimportable && cur.updated_by != null;
    // Reorder interaction (by design, not a gap): a pure reorder writes only
    // sort_order via the rows.ts fast path — no version bump, no edit_log — so a
    // reordered AI row stays "AI-only". That's intended: reorder is transient
    // last-write-wins (rows.ts), and a HUMAN content edit is NOT transient — it
    // takes the versioning PATCH path, which logs a source=NULL edit_log row,
    // flipping isReimportableRow false (never re-seeded). For a content-IDENTICAL
    // reordered AI row, `contentMatches && preserveLocalOrder → noop` fires below
    // BEFORE the aiOnly re-seed, so the reorder is preserved (the reorder-revert
    // fix). Only a reordered AI row whose CONTENT also drifted on master takes
    // master wholesale (content + file order) — the re-seed we want.
    let fate = classifyReimportRow(contentMatches, sortMatches, reimportable, preserveLocalOrder, aiOnly);
    // #1411: an AI-only row whose content already equals master's and whose
    // only difference is order (a tq row, or a tn row with a NULL number) is
    // not re-seeded: that is a version bump, an edit_log row and a 409 for an
    // open editor over an order change. The whole-verse plan's sort-only
    // batch at the end of this function moves it instead.
    if (fate === "update_ai" && contentMatches && orderPlan != null) fate = "noop";
    if (fate === "noop") {
      counts.skipped_noop++;
      // A resolved reference-move flag has to be cleared HERE, on the no-op path,
      // because this is where the resolved row actually lands (issue #588). Both
      // no-op shapes prove the references agree: tsvRowSignature covers
      // chapter/verse/ref_raw, so `contentMatches` is itself the measurement. And
      // a row whose reference AND content now match master is a no-op by
      // definition, so it never reaches the edited-candidate resolution below —
      // which is why clearing the flag only there (the first cut of this fix)
      // left the chip standing for every tn/twl row and for any tq row whose
      // sort_order happened to match file order.
      //
      // Deliberately NOT a normal write: no version bump and no edit_log entry,
      // matching the in-app acknowledgement in rows.ts ("no version bump, like a
      // bit-toggle"). Nothing about the row's content changed, and bumping the
      // version would invalidate an open editor's If-Match and cost a 409 for a
      // flag nobody needs to see. Guarded on 'ref_moved' so it can never drop an
      // unacknowledged merge_conflict / merge_no_base (or a merge_kept still
      // standing from before that kind was retired — the nightly sweep owns those).
      //
      // Applies to protected tn rows (trashed/preserve/hint) too: the protections
      // exist to stop master overwriting CONTENT, and this write touches none —
      // while a preserved row is exactly the one nobody will edit again, so the
      // stale chip would otherwise be permanent.
      //
      // What this does NOT reach, and why that is survivable: the nightly staging
      // gate skips a whole (book, resource) whose Door43 file SHA is unchanged
      // (see reimportStagedChunk), so this code does not even run on a quiet
      // file. The route that leaves a flag stale WITHOUT touching master is a
      // translator moving the row in-app to match — and that move is a versioned
      // content PATCH, which clears review_kind at the moment it lands
      // (contentPatchClauses.ts). So the flag this branch exists for is one
      // resolved from master's side or raised over a reference that already
      // agreed; either way master moved, the SHA differs, and the resource is
      // staged. A flag left stale with neither side moving again clears on the
      // next manual "Pull from Door43", which reads every file unconditionally.
      if (cur.review_kind === "ref_moved") flagClears.push(row.id);
      continue;
    }
    if (fate === "edited") {
      // Human-owned and divergent. Defer — the three-way merge against the
      // reconstructed ancestor + the ancestor-free field merge both run after
      // the loop (resolveEditedCandidates), so the ancestor read is batched.
      editedCandidates.push({ row, cur });
      continue;
    }
    if (fate === "update_ai") {
      aiReseeds.push({ row, sortOrder, oldVersion: Number(cur.version) });
      continue;
    }
    // fate === "update": either content genuinely diverged, or content matched
    // and only the (master-owned) sort_order diverged — classifyReimportRow
    // returns "update" for both (see its own comment). Only the latter is
    // version-neutral (issue #610): `contentMatches` here is exactly the
    // classifier's own signal, already computed above.
    if (contentMatches) {
      reorders.push({ id: row.id, sortOrder, oldVersion: Number(cur.version) });
      continue;
    }
    updates.push({ row, sortOrder, oldVersion: Number(cur.version) });
  }

  // Resolve the deferred edited candidates (the whole point of this fix — an
  // out-of-band Door43 edit to an app-edited tn/tq/twl row must be ADOPTED or
  // flagged, never silently kept-and-reverted). Reconstruct the three-way-merge
  // ancestor for ALL of them in ONE batched edit_log read, then per row combine
  // the substantive three-way merge with the ancestor-free tags/whitespace merge
  // into a single write (so two writers never race one row's version).
  if (editedCandidates.length > 0) {
    // Ancestor is only recoverable once this (book, resource) has been
    // positively confirmed on master. Until then the three-way merge is inert
    // and rows fall back to computeEditedFieldMerge exactly as before this fix.
    const bases =
      masterConfirmedAt != null
        ? await reconstructTsvBases(
            // The sync's own writes above the boundary advance the content
            // ancestor on every book (#1090 locked, #1536 unlocked): a lock
            // freezes the boundary, and two Door43 pulls with no export
            // between them leave it just as still.
            env, book, kind, editedCandidates.map((c) => c.row.id), masterConfirmedAt, masterEditId,
            // #1461: a version the surviving history cannot reach is a gap.
            new Map(editedCandidates.map((c) => [c.row.id, Number(c.cur.version)])),
          )
        : new Map<string, TsvBaseRecord>();
    for (const { row, cur } of editedCandidates) {
      const fields: Record<string, unknown> = {};
      let conflict = false;
      let conflictFields: string[] = [];
      let adopted = false;
      // The conflict was resolved D1-wins because master's side had no human
      // commit behind it (#540 item 2) — the review message has to say that,
      // not the opposite.
      let keptAiConflict = false;

      // A human-protected tn row (preserve/hint/trashed — deleted_at is already
      // handled at the tombstone branch) must NEVER be overwritten from master,
      // exactly as computeEditedFieldMerge enforces for the heuristic path —
      // except a preserve-only row whose master side a person moved (#1347,
      // `preservedAuthor` below), which merges and writes with its own WHERE. The
      // three-way merge has no protection gate of its own, and buildTsvEditedWrite
      // Stmt's WHERE re-asserts these — so if we let a protected row become an
      // adopt, the write correctly 0-changes, but the lost-CAS branch below would
      // then read that as a race and set apply_incomplete FOREVER (re-staging the
      // whole resource nightly). Skip the three-way merge for a protected row so
      // it stays a clean skipped_edited, no watermark impact (cold-review #1).
      const protectedRow =
        kind === "tn" &&
        (cur.trashed_at != null || Number(cur.preserve ?? 0) !== 0 || Number(cur.hint ?? 0) !== 0);

      // Issue #1347, decision A (Benjamin, 2026-11-13): `preserve` blocks the AI
      // note writer only. A row protected by preserve ALONE (not hint, not
      // trashed) goes through the three-way merge when a person moved master's
      // side ("human": adopt, or master wins + merge_conflict, preserve kept) or
      // when the author cannot be told ("unknown": D1 kept and the row flagged,
      // below). "no_human" — only the AI note writer or our own export moved
      // master — keeps the pre-#1347 skip. See preservedRowMasterAuthor.
      //
      // Only when the two sides agree on the reference: classifyTsvRefMove
      // never holds a protected row, so a merge here would adopt master's
      // quote+occurrence at D1's verse with no hold — the mis-anchored pair
      // block (a)'s own comment warns about. Such a row keeps today's skip.
      // `protectedRow` itself is unchanged: the reference-move policy, the
      // ref_moved flag clear and the torn-row heal still treat this row as
      // protected.
      const preserveOnly =
        kind === "tn" && cur.trashed_at == null && Number(cur.hint ?? 0) === 0 && Number(cur.preserve ?? 0) !== 0;
      const preservedAuthor: PreservedRowMasterAuthor | null =
        preserveOnly && masterConfirmedAt != null && !tsvRefMoved(cur, row, false)
          ? preservedRowMasterAuthor(cutoff?.lineage, [
              { chapter: row.chapter, verse: row.verse },
              { chapter: Number(cur.chapter), verse: Number(cur.verse) },
            ])
          : null;
      const mergePreserved = preservedAuthor === "human" || preservedAuthor === "unknown";
      // Set below when an "unknown" row's merge would have written master's
      // value: nothing of master's is written, and the row is flagged instead.
      let heldPreserved = false;

      // Does master's side of THIS row possibly carry a human's own edit?
      // Hoisted out of the merge call below (its full rationale is there).
      const masterMayHoldHuman =
        masterMayHoldHumanEditForVerse(cutoff?.lineage, row.chapter, row.verse) ||
        masterMayHoldHumanEditForVerse(cutoff?.lineage, Number(cur.chapter), Number(cur.verse));

      // The same question at FILE level, for the merge_no_base mint gate.
      // Deliberately NOT the per-row narrowing above (#607/#557), even though
      // it is sitting right there: narrowing exists to let master win a
      // conflict on a verse a human demonstrably did not touch, and its
      // evidence is a hunk-to-verse mapping that can be complete for the file
      // while saying nothing useful about one row. WITHHOLDING A WARNING is
      // the same user-visible act as clearing one, and clearResolvedMergeNoBase
      // already refuses to clear on narrowed evidence — so the mint gate reads
      // the same tier, and the two can never disagree about one row. Only an
      // explicit `false` gates it: absent, incomplete and "nobody looked" all
      // keep today's behavior (masterMayHoldHumanEdit's own fail-safe).
      const fileMayHoldHuman = masterMayHoldHumanEdit(cutoff?.lineage);

      // (a) Substantive three-way merge (quote/note/support_reference /
      //     orig_words/tw_link/question/response), attributed against the
      //     reconstructed ancestor. Only when a watermark exists for this run.
      if (masterConfirmedAt != null && (!protectedRow || mergePreserved)) {
        const merge = computeTsvMerge(
          kind,
          bases.get(row.id)?.content ?? null,
          parsedRowToMergeSide(kind, storedTsvRowToParsed(kind, cur)),
          parsedRowToMergeSide(kind, row),
          // #540 item 2, narrowed per row by #607 (the tn/tq/twl half of
          // #557's per-verse narrowing). Always via the helper: an incomplete
          // lineage walk must protect master exactly like a found human
          // commit, and only masterMayHoldHumanEditForVerse encodes that. No
          // verseEnd — a TSV bridge ("40:5-6") already collapses to its first
          // verse in `row.chapter`/`row.verse` (refParts), and refsTouchedInTsv
          // expands that same bridge into every verse it covers when the row
          // itself is the one a human commit touched, so the single-verse
          // lookup still finds it.
          //
          // Asked at BOTH `row`'s ref (master's ref for this id as of the
          // fresh HEAD parse) AND `cur`'s (D1's own last-known ref for the
          // same id) — OR'd, never AND'd, so this can only ever ADD
          // protection, never remove it. They can genuinely differ: the
          // per-ref evidence is keyed to whatever ref a human's commit
          // recorded AT THAT COMMIT, but a later bot/AI commit can move a
          // row's Reference before this run's HEAD parse (a real,
          // independently-tracked phenomenon — see the review_kind
          // 'ref_moved' handling above, issue #588). Asking only `row`'s
          // current ref would miss evidence recorded under the OLD one and
          // wrongly let master win; asking `cur`'s too catches that case
          // without weakening the other.
          {
            masterMayHoldHumanEdit: masterMayHoldHuman,
            // #653: a create-as-ancestor base may exonerate, never convict.
            baseProvisional: bases.get(row.id)?.provisional === true,
            // #950: master is authoritative for a both-moved field while the
            // book is locked, same as verseMerge.ts's masterAuthoritative.
            bookLocked,
          },
        );
        if (merge.action === "keep_no_base") {
          counts.merge_no_base++;
          // Issue #544: unlike the verse side, a keep_no_base tn/tq/twl row got
          // NO visible surface at all - merge_no_base is a shared counter with
          // no banner for TSV (see this field's own doc comment above), and
          // this table has no verse_merge_conflicts-style audit row either. Flag
          // the row itself (review_kind='merge_no_base'), the same cleanup-chip
          // mechanism lint.ts already surfaces every other TSV merge outcome
          // through. Only raise over nothing so we never overwrite a stronger
          // flag (ref_moved / merge_conflict) - ref_moved precedence - and so
          // re-running an unchanged sync never re-sets a field that's already
          // set (issue #539's version-inflation constraint). Cleared the normal
          // way: any human edit to the row clears review_kind (contentPatchClauses.ts).
          //
          // LINEAGE GATE (#653). The flag's entire claim is "a human Door43
          // edit could not be ruled out". When the run's FILE-level
          // commit-lineage walk is COMPLETE and holds no human commit, one WAS
          // ruled out, and the flag would be telling a translator to check
          // something that is measurably not there. All 79 prod flags on
          // 2026-08-30 were this shape. Only an explicit false skips: an
          // incomplete walk, a run that never looked, and a summary missing the
          // field all still mint, exactly as before.
          //
          // The skip is counted only when a flag WOULD have been written. A row
          // already carrying one had nothing to skip (and a row carrying a
          // STRONGER flag was never a candidate), so counting it would report
          // the same row every night as a fresh withholding.
          if (!fileMayHoldHuman) {
            if (cur.review_kind == null) counts.merge_no_base_mint_skipped++;
          } else if (cur.review_kind == null) {
            fields.review_kind = "merge_no_base";
            // THREE variants, because there are three different things that get
            // us here and each message may state only the one that was measured
            // (the standing alert-wording rule). Outcome and remedy lead, because
            // the cleanup chip clamps this to two lines (BookLintIndicator).
            const lin = cutoff?.lineage;
            // #684: WHO and WHEN, for the one variant that measured a human
            // commit. Empty for every other case — no lineage, an incomplete
            // walk, no human found, or a snapshot persisted before #684 carried
            // identity — and an empty string leaves the wording exactly as it
            // was (see describeHumanCommits). File-scoped, because that is the
            // scope of the walk: these commits touched this book's file, which
            // is the same evidence the mint gate itself reads.
            const who = humanCommitEvidenceClause(lin);
            //
            // Every variant says HUMAN, because that is the predicate both the
            // gate above and the auto-clear actually measure: an AI/bot commit
            // on Door43 is deliberately not protected (#540 item 2's policy —
            // pipeline output must not beat a later human edit), so calling it
            // "an out-of-band Door43 edit" would name a condition the code does
            // not act on and send a translator to check something the system
            // has already decided against.
            const opening =
              "Nothing was overwritten. Check this row against Door43's version, because the next export that " +
              "runs for this file writes what is here now. Why: no earlier version of this row survives to " +
              "compare against, and ";
            fields.review_reason =
              lin == null
                ? // Nobody walked master's history this run at all — saying it
                  // "could not be read" would name a failure that never happened.
                  opening + "Door43's history for this file was not examined, so a human Door43 edit cannot " +
                    "be ruled out."
                : lin.incomplete === false && lin.hasHumanCommit === true
                  ? opening + "a Door43 editor changed this file since the last confirmed publish, so the sync " +
                      "could not tell which side changed it." + who
                  : opening + "Door43's history for this file could not be read in full, so a human Door43 " +
                      "edit cannot be ruled out.";
            // The snapshot carries the window this flag is ABOUT (see
            // masterReviewSnapshot): the clear may not retire it on a walk that
            // does not cover that window.
            fields.review_master_json = masterReviewSnapshot(kind, row, { at: now, since: masterConfirmedAt });
          }
        }
        // #1347: a preserved row whose master side moved, by an author the
        // lineage cannot name (decision A: "when the system can't tell who made
        // a change, it keeps the editor's text and flags the note"). Nothing of
        // master's is written; adopt and conflict handling below are skipped.
        //
        // The flag reuses 'merge_no_base' on purpose: its chip title
        // ("Unmerged Door43 edit — verify") and its outcome (nothing was
        // overwritten, the next export writes D1) are both true here, and its
        // auto-clear (clearResolvedMergeNoBase) retires it only when a complete
        // walk of the flag's window finds no human commit. That can retire a
        // flag held for an INCOMPLETE walk (a later complete walk shows only AI
        // or our export moved master, so holding was right). A flag held for a
        // window with human-counted commits in it (human + AI, or a commit that
        // is not positively human) is never retired that way: it stands until a
        // translator acts on it, or until a later night adopts the row as a
        // person's fix (which clears it, below). Its message leads with its own
        // outcome. Raised only over no flag, so a rerun never re-stamps it
        // (#539's version rule).
        heldPreserved = preservedAuthor === "unknown" && (merge.adopt || merge.conflict);
        if (heldPreserved) {
          counts.preserved_held++;
          if (cur.review_kind == null) {
            fields.review_kind = "merge_no_base";
            fields.review_reason =
              PRESERVED_HELD_REASON_PREFIX + ", and Door43 has a different version. If Door43's version is a " +
              "person's fix, change the note here to match it; the next export that runs for this file writes " +
              "what is here now. Why: Preserve blocks only the AI note writer, and the sync could not tell " +
              "whether a person or the AI note writer made this Door43 change.";
            fields.review_master_json = masterReviewSnapshot(kind, row, { at: now, since: masterConfirmedAt });
          }
        }
        // #540 item 2: both sides moved a field, and the lineage found no human
        // commit behind master's side, so D1 keeps that field. See the counter's
        // declaration for why this must never join merge_refused.
        if (!heldPreserved && merge.action === "keep_ai_master") {
          counts.merge_kept_ai++;
          keptAiConflict = true;
        }
        if (!heldPreserved && merge.adopt) {
          adopted = true;
          Object.assign(fields, merge.writeFields);
          // Occurrence is excluded from the field merge (renderOccurrence
          // coercion), but adopting a NEW quote/orig_words surface while keeping
          // D1's occurrence — chosen for the OLD surface — can synthesize an
          // invalid (surface, occurrence) pair that hard-rejects on export
          // (cold-review #2). When the surface is adopted, co-adopt master's
          // rendered occurrence: it is the matched pair DCS itself accepted.
          const surfaceField = kind === "twl" ? "orig_words" : "quote";
          if (surfaceField in fields) fields.occurrence = row.occurrence ?? null;
        }
        // OUTSIDE the `merge.adopt` branch deliberately. A collision needs a
        // human whichever side won it, and keep_ai_master can win one for D1
        // while writing no content field at all — nesting this under `adopt`
        // (as it was when adopt_conflict was the only conflicting outcome)
        // would drop the flag for exactly the rows this policy protects.
        if (!heldPreserved && merge.conflict) {
          conflict = true;
          conflictFields = merge.conflictFields;
        }
      }

      // (b) Ancestor-free field merge — tags (kind-specific rules) and
      //     whitespace-only note/question/response churn. Owns fields the
      //     three-way merge deliberately does not (tsvMerge.ts FIELDS_BY_KIND).
      const heur = computeEditedFieldMerge(
        kind,
        {
          tags: (cur.tags as string | null) ?? null,
          note: kind === "tn" ? ((cur.note as string | null) ?? null) : undefined,
          question: kind === "tq" ? ((cur.question as string | null) ?? null) : undefined,
          response: kind === "tq" ? ((cur.response as string | null) ?? null) : undefined,
        },
        {
          tags: row.tags,
          note: kind === "tn" ? (row.note ?? null) : undefined,
          question: kind === "tq" ? (row.question ?? null) : undefined,
          response: kind === "tq" ? (row.response ?? null) : undefined,
        },
        {
          deleted_at: cur.deleted_at as number | null,
          trashed_at: cur.trashed_at as number | null,
          // #1347: a preserved row whose master side a person moved takes the
          // same tags/whitespace merge as any human-edited row. Every other
          // preserved row stays protected, as before.
          preserve: preservedAuthor === "human" ? 0 : (cur.preserve as number | null),
          hint: cur.hint as number | null,
        },
      );
      // The two mergers own DISJOINT fields, so a key can't come from both — but
      // if a future field ever overlaps, the ancestor-attributed three-way value
      // wins (it is the stronger signal), so only add heuristic keys not present.
      let heuristic = false;
      if (heur) for (const [k, v] of Object.entries(heur)) if (!(k in fields)) { fields[k] = v; heuristic = true; }

      // This row's Reference differs between D1 and master (same id, different
      // chapter/verse/ref_raw). The field merge can't safely MOVE a row — a
      // chapter change relocates it out of the chapter this reimport is
      // processing and needs the quote re-anchored to the new verse's source (a
      // validated move, tracked as a follow-up, #454) — so a move is never
      // auto-adopted from master. What changes here (issue #540 item 3) is WHO
      // the difference is attributed to: this used to assume master moved it,
      // which is wrong exactly when the app moved it, and wrong in a
      // self-perpetuating way — the flag told the translator to undo her own
      // move, and apply_incomplete withheld the watermark so the export could
      // never ship it, so the same wrong flag returned every night (AMO tq,
      // blocked from 2026-08-17). See classifyTsvRefMove.
      const refBase = bases.get(row.id)?.ref ?? null;
      const refMove = classifyTsvRefMove(cur, row, refBase, protectedRow);
      // #547 item 1 (attempted, then reverted — PR #854 multi-model review,
      // 2026-09-21): classifyTsvRefMove is a single-snapshot ancestor compare
      // and cannot see master moving away from the ancestor and back to it
      // within one watermark window (a maintainer's 1:2 -> 1:6 -> 1:2 leaves
      // master's CURRENT ref_raw equal to the ancestor's, so this still reads
      // as a pure `ours_moved` app-side move). An escalation keyed on
      // completeHumanRefEvidenceTouches(cutoff?.lineage, refBase.chapter,
      // refBase.verse) was tried here, but that evidence is VERSE-scoped, not
      // ROW-scoped: refsTouchedInTsv (masterLineage.ts) maps a human commit's
      // diff to every TSV line's Reference column with no id filter, so it
      // fires just as reliably when a Door43 editor touches a DIFFERENT
      // row/note that happens to share this row's ancestor verse — routine
      // for tn/tq, which carry several rows per verse. That escalation would
      // falsely hold THIS row's legitimate app-side move every night the
      // unrelated neighbor stays in the lineage window — the same livelock
      // shape as the AMO tq incident this classifier exists to prevent (#540
      // item 3), just relocated. A correct fix needs per-row lineage evidence
      // (the id each human commit's diff actually touched, not merely the
      // ref), which the current evidence-gathering pipeline does not carry —
      // a deliberate addition to shared, persisted lineage infrastructure,
      // not a safe change to make here. Left as an open follow-up on #547
      // item 1; do not reintroduce a ref-level-only escalation.
      // Do the two sides actually hold the same reference? Asked separately from
      // the attribution above, and with the protection argument forced off, so the
      // answer is a measurement even for a protected row (see the stale-flag clear
      // below, which is the only thing that needs it).
      const refsAgree = !tsvRefMoved(cur, row, false);
      // The surface field the content merge may have just adopted from master.
      // It matters to the reference decision: master's `occurrence` is co-adopted
      // with it (see block (a)) and is matched to MASTER's verse, so a row D1 has
      // re-anchored elsewhere would publish a surface+occurrence pair anchored to
      // the wrong verse.
      const surfaceField = kind === "twl" ? "orig_words" : "quote";
      const adoptedSurface = adopted && surfaceField in fields;

      // #1258: the `mint` for a ref_moved or merge_conflict snapshot. A write
      // over a flag of the SAME kind is a re-stamp (only the reason changed),
      // so it keeps that flag's recorded mint and the flag's age is not reset.
      // Anything else (no flag, another kind, or a flag raised before mints
      // were recorded on these kinds) is a mint now, bounded by this run's
      // watermark, exactly as the merge_no_base mint above.
      const keptOrNewMint = (reviewKind: string): { at: number; since: number | null } =>
        (cur.review_kind === reviewKind ? snapshotMint(cur.review_master_json as string | null) : null) ??
        { at: now, since: masterConfirmedAt };

      // Only ever raise a ref_moved flag over nothing or over an existing
      // ref_moved. A `merge_conflict` set by the block below (or by a previous
      // run and not yet acknowledged) says something this one does not and must
      // not be silently replaced. Rewriting the reason only when it actually
      // changed keeps this from churning a version every night.
      const flagRefMoved = (reason: string): void => {
        if (cur.review_kind != null && cur.review_kind !== "ref_moved") return;
        if (cur.review_reason === reason) return;
        fields.review_kind = "ref_moved";
        fields.review_reason = reason;
        // #653: the reference this flag is ABOUT is master's, and the row in
        // front of the translator carries D1's. Record master's side with the
        // flag. Inside the dedup guard above deliberately — a night that writes
        // no new flag writes no new snapshot either, so this cannot re-bump a
        // version on its own.
        //
        // #1258: the mint is recorded here too, and a re-worded ref_moved keeps
        // the first one's (keptOrNewMint), so the flag's age survives a re-stamp.
        fields.review_master_json = masterReviewSnapshot(kind, row, keptOrNewMint("ref_moved"));
      };

      if (refMove === "ours_moved" && !adoptedSurface) {
        // D1 moved, master still holds the ancestor, and master did not touch
        // the surface: an ordinary app edit the export exists to publish. No
        // flag, no hold. This is the ONE outcome that lets the export write over
        // master's location, so it is the only place a mis-attribution costs
        // data — and it is otherwise silent (no alert, and deliberately not in
        // the run summary, since a move we made is not something to review). Log
        // it so a wrong attribution is diagnosable from worker logs rather than
        // only from its damage. Capped: while one held row keeps the resource
        // stuck, every other moved row in the book would otherwise log nightly.
        if (counts.ref_moved_ours < REF_MOVE_LOG_CAP) {
          // `possibleMasterActivityAtAncestorRef`: best-effort visibility only
          // (see the comment above classifyTsvRefMove's call) — VERSE-scoped
          // evidence, not proof this row's own history has an intermediate
          // move. Never used to change the outcome. Tri-state (#874): `null`
          // means the evidence could not answer (no usable ancestor ref, or a
          // missing/incomplete/malformed lineage), `false` means a complete
          // lineage was checked and showed no human touch at that verse.
          const possibleMasterActivityAtAncestorRef = humanRefEvidenceAtRef(
            cutoff?.lineage,
            refBase?.chapter,
            refBase?.verse,
          );
          console.log("reimport: reference move attributed to the app; publishing it", {
            book,
            kind,
            id: row.id,
            ours: `${cur.chapter}:${cur.verse} ${(cur.ref_raw as string | null) ?? ""}`,
            theirs: `${row.chapter}:${row.verse} ${row.refRaw ?? ""}`,
            base: refBase,
            possibleMasterActivityAtAncestorRef,
          });
        }
        // Clear a flag a previous run raised by mis-attributing this same move —
        // otherwise the row keeps telling its author to undo work that was never
        // wrong. Once: the flag is gone next run, so it cannot churn versions.
        // Guarded on 'ref_moved', so it can never clear a merge_conflict.
        if (cur.review_kind === "ref_moved") {
          fields.review_kind = null;
          fields.review_reason = null;
          fields.review_master_json = null;
        }
        counts.ref_moved_ours++;
      } else if (refsAgree && cur.review_kind === "ref_moved") {
        // The two sides AGREE now — the translator moved the row in-app to match
        // Door43, or master moved back — and a flag from an earlier run is still
        // sitting on the row — while some OTHER column still diverges, which is
        // what made this row an edited candidate rather than a no-op. (The
        // resolved-and-otherwise-identical row never reaches here; it is cleared
        // on the no-op path above, which is where it lands.) Before issue #588
        // neither site cleared it — the only clear lived in the `ours_moved`
        // branch — so a resolved reference kept its cleanup chip forever, reading
        // "Reference differs from Door43 — verify" with nothing left to differ and
        // no way to dismiss it (the tn/tq/twl save button is disabled unless the
        // row is dirty, so a translator cannot even produce the no-op re-save that
        // rows.ts accepts as an acknowledgement). Observed on AMO tq 3:14,
        // reported 2026-08-21.
        //
        // Guarded on 'ref_moved' exactly like the other clear, so it can never
        // drop an unacknowledged merge_conflict (or a pre-retirement merge_kept).
        //
        // The condition is MEASURED agreement (tsvRefMoved with the protection
        // argument forced off), not the classifier's "none". For a protected tn
        // row classifyTsvRefMove returns "none" by POLICY without comparing
        // anything, so keying on it would have to exclude protected rows to avoid
        // clearing a flag whose references still differ — and excluding them then
        // stranded the chip forever on exactly the rows nobody will edit again
        // (PR #589 review). Comparing the references directly separates the two
        // cases instead: agreement clears, disagreement falls through to the hold
        // below.
        //
        // A protected row's clear cannot ride the normal write: buildTsvEdited
        // WriteStmt's WHERE re-asserts `trashed_at IS NULL AND preserve = 0 AND
        // hint = 0`, so it would 0-change and then read as a lost CAS. Route it to
        // the same version-neutral statement the no-op path uses, which carries no
        // protection predicate because it writes no content.
        if (protectedRow) flagClears.push(row.id);
        else {
          fields.review_kind = null;
          fields.review_reason = null;
          fields.review_master_json = null;
        }
      } else if (refMove !== "none") {
        // Everything else HOLDS: withhold the resource watermark
        // (apply_incomplete) so the export cannot write D1's location over
        // master, and flag the row for a human.
        //
        // `ours_moved` lands here too when master edited the surface in the same
        // window. That is a genuine two-sided change, not the livelock: block (a)
        // has no reference gate, so it has already adopted master's surface plus
        // master's occurrence, a pair anchored to master's verse rather than the
        // one D1 moved to. Publishing that would either mis-anchor the quote or
        // hard-reject on export (the occurrence column, per this repo's own
        // history). Holding is exactly what `main` did for this shape, so the
        // only behavior this change moves is the pure move — which is the
        // livelock and nothing else.
        counts.apply_incomplete = true;
        if (refMove === "ours_moved") counts.ref_moved_ours_conflict++;
        else if (refMove === "theirs_moved") counts.ref_moved_theirs++;
        else if (refMove === "both_moved") counts.ref_moved_both++;
        else counts.ref_moved_unattributable++;

        // Each message states only what was measured — "a Door43 editor moved
        // this" is a claim we may make only when the ancestor proves master is
        // the side that moved (the standing alert-wording rule). Each also has
        // to be honest about what actually RELEASES the hold: the export stays
        // withheld until this row's reference matches Door43's, so a message
        // offering a free choice ("pick the one you want") would promise a
        // resolution the system does not deliver.
        const hold = "Until this row's reference matches Door43's, this book's export stays on hold.";
        if (refMove === "ours_moved") {
          flagRefMoved(
            `You moved this row to a different verse/reference here, and Door43 edited its ` +
              `${surfaceField === "quote" ? "Quote" : "OrigWords"} in the same window. Door43's text was taken, ` +
              `but it is anchored to Door43's verse — check it against the verse you moved this to. ${hold}`,
          );
        } else if (refMove === "theirs_moved") {
          flagRefMoved(
            "A Door43 editor moved this row to a different verse/reference. " +
              `Move it here in the app to match. ${hold}`,
          );
        } else if (refMove === "both_moved") {
          flagRefMoved(
            "This row was moved to a different verse/reference here AND on Door43, to different places. " +
              `${hold} To publish yours instead, change it on Door43 as well.`,
          );
        } else if (masterConfirmedAt == null) {
          // No watermark at all: no ancestor was even looked up. Saying "the
          // edit history never captured it" would name a cause we never measured.
          flagRefMoved(
            `This row sits at a different verse/reference here than on Door43. This book's ${kind.toUpperCase()} ` +
              `file has not yet been confirmed as holding one of our exports, so the sync has no baseline to ` +
              `say which side moved. ${hold}`,
          );
        } else if (refBase == null) {
          // A watermark exists but no usable edit-history entry survives before
          // it — distinct from "an entry survives but never recorded this
          // column", which is the branch below.
          flagRefMoved(
            "This row sits at a different verse/reference here than on Door43, and no edit history survives " +
              `from before the last confirmed publish, so the sync cannot say which side moved. ${hold}`,
          );
        } else {
          flagRefMoved(
            "This row sits at a different verse/reference here than on Door43, and the recorded edit history " +
              `never captured the part of the reference that differs, so the sync cannot say which side ` +
              `moved. ${hold}`,
          );
        }
      }

      // A keep_ai_master conflict (#540 item 2) — both sides changed the field,
      // and a COMPLETE lineage walk found no Door43 editor's commit behind
      // master's side — is decided on evidence and asks nothing of a translator:
      // the app-side edit stands, and the next export that runs for this file
      // writes it to Door43. Until 2026-09-02 this minted a `merge_kept` review
      // flag ("Kept over Door43 — verify") on every such row, and prod showed
      // what that asked of a proofreader: JER tq 3:6, 3:8 and 3:19 sat flagged
      // from 08-29, because bp-assistant's evening AI push of that chapter was
      // master's side of the conflict — a fact the flag's own text stated while
      // asking for a human "verify" anyway. The policy stands (the app-side edit
      // is the human's, master's side is AI or our own render, so the human's
      // version wins); what changes is that the outcome is no longer a per-row
      // warning. It is still counted (merge_kept_ai, above) into the run summary,
      // and logged per row here WITH master's values, so it can be checked from
      // the nightly tail rather than believed — the same evidence the flag's
      // review_master_json used to carry.
      //
      // A kept-ALONE row therefore writes nothing: no flag, no version bump, so
      // it never 409s an open tab (#539) and recurs harmlessly each night until
      // the export publishes it. A row that also adopted a field master moved on
      // its own still writes that adoption. A row the reference-move branch just
      // flagged and HELD keeps that flag, as before: the hold's message is the
      // only thing telling the translator why this whole book+resource stopped
      // exporting.
      // Capped like the ref_moved_ours log (REF_MOVE_LOG_CAP): an AI re-run over
      // a chapter of human-edited rows yields dozens of kept rows, every night
      // until the export publishes them, and each line carries master's text.
      // merge_kept_ai (already incremented above) is the authoritative count.
      if (keptAiConflict && counts.merge_kept_ai <= KEPT_LOG_CAP) {
        console.log("reimport merge kept the app's value over Door43's: no Door43 editor commit measured behind master", {
          book,
          kind,
          id: row.id,
          keptFields: conflictFields,
          adoptedOtherFields: adopted,
          master: masterReviewSnapshot(kind, row),
        });
      }
      // A master-wins conflict flags the row for in-app review (the cleanup
      // chip, lint.ts) — atomic with the content write, so the flag can never be
      // lost separately from the overwrite. The overwritten value is retained in
      // edit_log (recoverable by an admin) — worded without promising a per-row
      // history UI or naming internal columns (cold-review #5).
      if (conflict && !keptAiConflict) {
        const labels = conflictFields.map((f) => TSV_FIELD_LABELS[f] ?? f);
        // #684: the identity behind master's side. Empty whenever identity was
        // not measured (absent lineage, incomplete walk, pre-#684 snapshot),
        // which leaves the message byte-identical to what it was.
        //
        // File-scoped, and said so: the walk sees commits to this book's file,
        // not to this row. Naming them as this row's own edit would be a claim
        // the measurement does not make.
        const whoConflict = humanCommitEvidenceClause(cutoff?.lineage);
        // #1090: "a different change saved in the app", not "your app-side
        // change". What was measured is that D1's value differs from the
        // ancestor; the writer can be a translator or an AI auto-apply, so
        // the text claims neither.
        const reason =
          `A Door43 edit to this row's ${labels.join(" and ")} was merged over a different change saved in the app. ` +
          `Please double-check it.` +
          whoConflict;
        const reviewKind = "merge_conflict";
        // The dedup guard compares the reason WITHOUT its #684 identity clause,
        // on both sides (cold review F1).
        //
        // The clause names commits, and which commits it names drifts on its own
        // — a new Door43 commit lands, or the watermark the walk is bounded by
        // advances, and the same finding renders different text. Compared whole,
        // that drift reads as "the message changed" on a row whose finding did
        // not change, and this branch would then rewrite review_reason and
        // review_master_json. Every write here bumps the row's version, and a
        // version bump on a row nobody touched 409s the outbox op of any tab
        // holding it (the standing rule: versions don't bump unless something
        // actually changed, #539). Stripping the clause from both sides makes
        // this decision byte-identical to its pre-#684 behavior for any base
        // reason that matches, whatever the identity is doing.
        //
        // A row with NO flag yet compares "" against the base reason, so a mint
        // still writes the full text WITH the identity — which is the whole
        // point of #684. Only a re-examination of an already-correct flag is
        // suppressed, and the identity it keeps is the one measured when the
        // finding was first made, which is the honest one for that finding.
        const sameFinding =
          cur.review_kind === reviewKind &&
          stripHumanCommitEvidence(cur.review_reason) === stripHumanCommitEvidence(reason);
        if (!sameFinding) {
          fields.review_kind = reviewKind;
          fields.review_reason = reason;
          // #653: master's own values for the row, so "Door43's edit was merged
          // over yours" can be checked rather than believed. Inside the dedup
          // guard for the same reason as flagRefMoved's. #1258: with its mint,
          // kept from the existing flag when this only re-words a merge_conflict.
          fields.review_master_json = masterReviewSnapshot(kind, row, keptOrNewMint(reviewKind));
        }
      }

      // #1347 review F3: an earlier night held this preserved row ("Kept this
      // preserved note's text…"), and tonight a person's Door43 change was
      // adopted. That flag now says the reverse of what the row holds, so the
      // adopting write clears it. Only that flavor (a generic merge_no_base or
      // any other flag stays), and only when nothing above already set a flag
      // in this write (a both-changed adoption replaces it with merge_conflict).
      if (
        preservedAuthor === "human" &&
        adopted &&
        !("review_kind" in fields) &&
        cur.review_kind === "merge_no_base" &&
        typeof cur.review_reason === "string" &&
        cur.review_reason.startsWith(PRESERVED_HELD_REASON_PREFIX)
      ) {
        fields.review_kind = null;
        fields.review_reason = null;
        fields.review_master_json = null;
      }

      // Torn-row self-heal (issue #672). Detected HERE, at `cur`'s TRUE
      // unmutated version, and folded into the SAME write this row already
      // gets (or becomes one, if it would otherwise have had nothing to
      // write) — never a separate write queued for later. Two Codex review
      // rounds on PR #681 shaped this:
      //   - round 1: an earlier version detected the tear up front and
      //     bumped an in-memory `cur.version` optimistically, so a LATER
      //     write derived from that same stale `cur` could CAS-match a
      //     version a CONCURRENT PATCH had advanced to, silently overwriting
      //     it. Detecting here, once, right before the one write this row's
      //     resolution produces, removes the second write entirely — there
      //     is nothing left for an optimistic version bump to mislead.
      //   - round 2: an earlier version of THIS fix deferred the heal to a
      //     later run whenever `fields` was already non-empty, reasoning
      //     that `updates`/`update_ai`/`resurrect` write master's own
      //     self-consistent chapter/verse as a side effect. True for THOSE
      //     fates — but a torn row is always human-owned (the retype PATCH
      //     set updated_by), so it can only ever reach fate "edited", never
      //     "update"/"update_ai" (both require isReimportableRow). A
      //     deferred heal therefore had nothing else to land on, and the
      //     nightly staging gate skips a whole (book, resource) whose Door43
      //     file SHA is unchanged (reimportStagedChunk) — so a row deferred
      //     because it also had a genuine adopt/flag this run could go
      //     PERMANENTLY unrevisited once master stopped moving, the exact
      //     "permanent and silent" failure #672 is about. Folding into the
      //     SAME write converges every torn row in the pass that finds it,
      //     content question or not.
      //
      // Skipped for a PROTECTED tn row (trashed/preserve/hint): those bits
      // are baked into buildTsvEditedWriteStmt's WHERE (this write shares the
      // same protection predicate the three-way merge itself is gated on),
      // so a heal attempted there would 0-change every single run — not a
      // transient race, a standing block — and (per the apply_incomplete
      // handling below) would withhold this resource's export watermark
      // forever over a correction that can never land. Left torn instead,
      // same as before this fix; nothing here makes a protected row worse.
      const torn = protectedRow
        ? null
        : detectTornTsvRef((cur.ref_raw as string | null) ?? null, Number(cur.chapter), Number(cur.verse));
      // A PURE heal — nothing else in `fields` yet — gets its own provenance
      // (#686) rather than inheriting this batch's "sync_merge"/"dcs_sync"/
      // door43 stamp below: no Door43 commit produced this correction, D1 is
      // fixing its own bookkeeping, and stamping it as a Door43 sync would be
      // exactly the kind of misattribution #686 exists to prevent. A row that
      // ALSO adopts/flags a real master change keeps the sync_merge stamp —
      // the heal rides along as a bonus correction, same as a heuristic
      // tags/whitespace merge already does.
      const pureHeal = torn !== null && Object.keys(fields).length === 0;
      if (torn) {
        fields.chapter = torn.chapter;
        fields.verse = torn.verse;
      }

      if (Object.keys(fields).length === 0) {
        counts.skipped_edited++;
        continue;
      }
      editedWrites.push({
        id: row.id,
        oldVersion: Number(cur.version),
        chapter: row.chapter,
        verse: row.verse,
        fields,
        conflict,
        adopted,
        heuristic,
        keptAiConflict,
        healedRef: torn !== null,
        pureHeal,
        allowPreserved: mergePreserved,
      });
    }
  }

  // Clear the reference-move flags this run resolved (issue #588). Its own tiny
  // batch, and deliberately the simplest statement in this function: it sets only
  // review_kind/review_reason, never touches content, never bumps `version`, and
  // writes no edit_log row — see the collection site for why. No version-CAS is
  // needed (there is no lost update to guard: the statement's own
  // `review_kind = 'ref_moved'` predicate means a concurrent write that replaced
  // the flag with a merge_conflict, or acknowledged it in-app, simply 0-changes),
  // and `deleted_at IS NULL` keeps it off a tombstone. A batch() error is
  // recorded and skipped: the flag is re-detected next run.
  for (let i = 0; i < flagClears.length; i += WRITE_BATCH) {
    const slice = flagClears.slice(i, i + WRITE_BATCH);
    try {
      const results = await env.DB.batch(
        slice.map((id) =>
          env.DB.prepare(
            `UPDATE ${TSV_TABLE[kind]} SET review_kind = NULL, review_reason = NULL, review_master_json = NULL, updated_at = ?1, ${provenanceSet(4)}
               WHERE id = ?2 AND book = ?3 AND review_kind = 'ref_moved' AND deleted_at IS NULL`,
            // #686: clearing our own review flag once master and D1 agree is
            // housekeeping the reimport does to itself, not an authored Door43
            // change — DOOR43_ACTOR_UNMEASURED, never the measured-author
            // string in `door43`.
          ).bind(now, id, book, ...provenanceValues({ action: "review_clear", source: "dcs_sync", actor: DOOR43_ACTOR_UNMEASURED })),
        ),
      );
      results.forEach((r) => {
        if ((r?.meta.changes ?? 0) > 0) counts.ref_moved_resolved++;
      });
    } catch (e) {
      counts.errors.push(`flag clear batch: ${String(e)}`);
    }
  }

  // Batch the sort_order-only reorders (issue #610): a pristine row whose
  // content already matched master and whose file order master owns (tq, or a
  // tn/twl row with no locally-preserved sort_order). Version-neutral, same
  // shape as the flagClears batch above and rows.ts's in-app reorder fast
  // path: no version bump, no edit_log row, because not one character of
  // content is changing. version-CAS still guards against a concurrent write
  // (a content edit, or an in-app drag) landing between the read and this
  // batch — that 0-changes here and the row is left for next run rather than
  // silently reverting whatever won the race.
  const reorderPristine =
    kind === "tn"
      ? "updated_by IS NULL AND deleted_at IS NULL AND trashed_at IS NULL AND preserve = 0 AND hint = 0"
      : "updated_by IS NULL AND deleted_at IS NULL";
  for (let i = 0; i < reorders.length; i += WRITE_BATCH) {
    const slice = reorders.slice(i, i + WRITE_BATCH);
    try {
      const results = await env.DB.batch(
        slice.map((u) =>
          env.DB.prepare(
            // #686: sync_reorder — file-order-only, attributed to whichever
            // Door43 author this run's lineage measured.
            `UPDATE ${TSV_TABLE[kind]} SET sort_order = ?1, updated_at = ?2, ${provenanceSet(6)}
               WHERE id = ?3 AND book = ?4 AND ${reorderPristine} AND version = ?5`,
          ).bind(
            u.sortOrder, now, u.id, book, u.oldVersion,
            ...provenanceValues({ action: "sync_reorder", source: "dcs_sync", actor: door43 }),
          ),
        ),
      );
      results.forEach((r) => {
        if ((r?.meta.changes ?? 0) > 0) counts.reordered++;
        else counts.skipped_edited++;
      });
    } catch (e) {
      counts.errors.push(`${kind} reorder batch: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Batch the pristine UPDATEs, then audit only the ones that actually applied
  // (meta.changes > 0 — a row edited between read and batch fails the pristine +
  // version-CAS guard and is counted skipped_edited). On a batch() error record
  // it and move on; the chunk step retries and the next sync catches up.
  for (let i = 0; i < updates.length; i += WRITE_BATCH) {
    const slice = updates.slice(i, i + WRITE_BATCH);
    try {
      const results = await env.DB.batch(
        // #686: pristine master overwrite — sync_merge, attributed to
        // whichever Door43 author this run's lineage measured.
        slice.map((u) =>
          buildTsvUpdateStmt(env, book, kind, u.row, u.sortOrder, u.oldVersion, now, false, false, false, {
            action: "sync_merge",
            source: "dcs_sync",
            actor: door43,
          }),
        ),
      );
      const logs: D1PreparedStatement[] = [];
      slice.forEach((u, j) => {
        if ((results[j]?.meta.changes ?? 0) > 0) {
          counts.updated++;
          logs.push(logEditStmt(env, kind, u.row.id, book, userId, u.oldVersion, u.oldVersion + 1, "update", u.row));
        } else {
          counts.skipped_edited++;
        }
      });
      if (logs.length) await env.DB.batch(logs);
    } catch (e) {
      counts.errors.push(`${kind} update batch: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Batch the AI-only re-seeds (overwrite from master + reclaim to master-owned).
  // Relaxed guard vs the pristine UPDATE: no `updated_by IS NULL` (the row IS
  // AI-owned), but version-CAS (`AND version = oldVersion`) PLUS re-asserted
  // protections (deleted_at/trashed_at/preserve/hint) still fire — a human edit
  // landing between the read and the batch bumps version → 0 rows changed →
  // counted skipped_edited, never clobbered. `updated_by = NULL` in the SET
  // returns the row to master-owned. Audited as 'update'.
  for (let i = 0; i < aiReseeds.length; i += WRITE_BATCH) {
    const slice = aiReseeds.slice(i, i + WRITE_BATCH);
    try {
      const results = await env.DB.batch(
        // #686: AI-only re-seed + reclaim to master-owned — sync_reseed.
        slice.map((u) =>
          buildTsvUpdateStmt(env, book, kind, u.row, u.sortOrder, u.oldVersion, now, false, true, false, {
            action: "sync_reseed",
            source: "dcs_sync",
            actor: door43,
          }),
        ),
      );
      const logs: D1PreparedStatement[] = [];
      slice.forEach((u, j) => {
        if ((results[j]?.meta.changes ?? 0) > 0) {
          counts.reimported_ai++;
          logs.push(logEditStmt(env, kind, u.row.id, book, userId, u.oldVersion, u.oldVersion + 1, "update", u.row));
        } else {
          counts.skipped_edited++;
        }
      });
      if (logs.length) await env.DB.batch(logs);
    } catch (e) {
      counts.errors.push(`${kind} ai-reseed batch: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Batch the resurrections (clear deleted_at + bring content to master). Same
  // version-CAS + pristine guard as the UPDATE path, but flipped to require a
  // tombstone (deleted_at IS NOT NULL); a row a human deleted/edited between the
  // read and the batch matches 0 rows and is counted skipped_edited. updated_by
  // stays NULL so the row remains reimport-owned. Audited as 'restore'.
  for (let i = 0; i < resurrects.length; i += WRITE_BATCH) {
    const slice = resurrects.slice(i, i + WRITE_BATCH);
    try {
      const results = await env.DB.batch(
        // #686: self-heal resurrection of a pristine tombstone — sync_reseed.
        slice.map((u) =>
          buildTsvUpdateStmt(env, book, kind, u.row, u.sortOrder, u.oldVersion, now, true, false, false, {
            action: "sync_reseed",
            source: "dcs_sync",
            actor: door43,
          }),
        ),
      );
      const logs: D1PreparedStatement[] = [];
      slice.forEach((u, j) => {
        if ((results[j]?.meta.changes ?? 0) > 0) {
          counts.resurrected++;
          console.warn("reimport: resurrected pristine tombstone master still carries", {
            book,
            kind,
            id: u.row.id,
            chapter: u.row.chapter,
            verse: u.row.verse,
          });
          logs.push(logEditStmt(env, kind, u.row.id, book, userId, u.oldVersion, u.oldVersion + 1, "restore", u.row));
        } else {
          counts.skipped_edited++;
        }
      });
      if (logs.length) await env.DB.batch(logs);
    } catch (e) {
      counts.errors.push(`${kind} resurrect batch: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Batch the reclaims (issue #427, option 1: overwrite a reissued tombstone's
  // slot with master's row — deliberately its own write, not folded into the
  // resurrect batch above). The guard is narrower than every other write in
  // this file on purpose: `deleted_at IS NOT NULL AND version = oldVersion`
  // ONLY — no `updated_by IS NULL` / trashed_at / preserve / hint re-assertion.
  // Those flags describe the OLD tombstoned row's protection state, and reclaim
  // discards that row's content wholesale in favor of master's — a completely
  // different logical row moving into a primary-key slot the old row merely
  // happened to vacate, not a continuation of it, so re-asserting its
  // protections would be checking the wrong row. version-CAS is still the full
  // safety net: a concurrent modification to the SAME tombstoned row (another
  // writer's resurrect/reclaim/edit landing between the read and this batch)
  // bumps its version and fails the CAS — that is NOT silently dropped (the
  // whole point of this fix is to stop silent drops): it falls back to
  // `tombstone_blocked`, exactly the pre-reclaim safety net, so a lost race is
  // never quieter than before this change. `updated_by = NULL` in the SET
  // starts master's row life master-owned, same as a fresh insert. Audited as
  // "create" — from this slot's new life's perspective, master's row IS a
  // fresh row, not an update to whatever used to occupy the slot.
  // RECLAIM_PAIR_BATCH (half of WRITE_BATCH): each reclaim now travels as TWO
  // statements — the write immediately followed by its own SQL-`changes()`-
  // gated edit_log INSERT (gatedLogEditStmt) — in the SAME batch() call, so
  // chunking halves to stay within D1's ≤100-statement cap. This keeps the
  // write and its audit row atomic (Codex review on PR #506, round 2): the
  // audit row IS the boundary rowHistoryBoundary.ts relies on to hide the
  // dead tombstoned row's history from the reclaimed row, so a write that
  // landed with no matching log would leave that boundary permanently
  // missing — a RETRY can't repair it, because a reclaimed row is no longer a
  // tombstone and won't hit this branch again next run. Previously (like
  // applyVerseRows' pristine batch before its own PR #496 review fix) the
  // write batch and a follow-up JS-gated log batch were two separate
  // env.DB.batch() calls, so a write batch that landed while the log batch
  // failed independently would go on to be counted `tombstone_reclaimed`
  // ANYWAY (the JS check only asked whether the WRITE landed) — content
  // correct, but boundary silently missing forever.
  const RECLAIM_PAIR_BATCH = Math.floor(WRITE_BATCH / 2);
  for (let i = 0; i < reclaims.length; i += RECLAIM_PAIR_BATCH) {
    const slice = reclaims.slice(i, i + RECLAIM_PAIR_BATCH);
    const stmts: D1PreparedStatement[] = [];
    for (const u of slice) {
      stmts.push(
        // #686: reissued-tombstone slot reclaim — sync_reseed (a fresh life
        // for the slot, same category as an AI-only re-seed).
        buildTsvUpdateStmt(env, book, kind, u.row, u.sortOrder, u.oldVersion, now, false, false, true, {
          action: "sync_reseed",
          source: "dcs_sync",
          actor: door43,
        }),
        gatedLogEditStmt(env, kind, u.row.id, book, userId, u.oldVersion, u.oldVersion + 1, "create", u.row),
      );
    }
    try {
      const results = await env.DB.batch(stmts);
      slice.forEach((u, j) => {
        if ((results[j * 2]?.meta.changes ?? 0) > 0) {
          counts.tombstone_reclaimed++;
          console.warn("reimport: reclaimed reissued tombstone slot for master's row", {
            book,
            kind,
            id: u.row.id,
            chapter: u.row.chapter,
            verse: u.row.verse,
          });
        } else {
          // Lost the version-CAS race — something touched this tombstoned row
          // between the read and this batch. Fall back to the pre-reclaim
          // safety net so a lost race is never silently dropped: count it
          // tombstone_blocked (withholds the watermark) exactly as if reclaim
          // had never been attempted for this row. The paired log statement
          // also no-ops (its own `changes() > 0` gate sees the write's 0), so
          // no phantom audit row lands for a reclaim that didn't happen.
          counts.tombstone_blocked++;
          noteBlockedSample(
            counts,
            `${kind} ${u.row.id}: reclaim lost the version-CAS race, deleted row now reissued at ${u.row.refRaw}`,
          );
        }
      });
    } catch (e) {
      // Correctness-bearing, same as the edited-merge and verse master-adoption
      // batches below/above: a thrown batch is one D1 transaction that never
      // committed, so NEITHER the write NOR its paired log landed for this
      // whole slice — this run must not be certified in sync, or the
      // reimport-sync step stamps the watermark over still-missing content
      // and the nightly export never retries (Codex review on PR #506).
      // Taint apply_incomplete so shouldRecordResourceSync withholds it; the
      // next sync retries this same slice from scratch (still tombstoned,
      // since nothing landed).
      counts.apply_incomplete = true;
      counts.errors.push(`${kind} reclaim batch: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Batch the combined edited-row merges (three-way adoptions unioned with the
  // ancestor-free tags/whitespace field merge). Modeled on the verse
  // master-adoption batch (applyVerseRows step 7): version-CAS UPDATE (`AND
  // version = oldVersion`), the SAME protections isReimportableRow checks
  // re-asserted at write time, and updated_by is NEVER touched — the row stays
  // human-owned (so the NEXT sync sees D1==master and no-ops). A human PATCH
  // landing between the read and this batch bumps version → 0 rows changed →
  // counted skipped_edited (no clobber). Counters: merge_adopted for a landed
  // three-way adoption (merge_conflicts for its both-changed subset),
  // merged_fields for a heuristic-only write. A THROWN batch taints
  // apply_incomplete so the reimport-sync step withholds this resource's
  // watermark — the failed-adoption-write gate (Codex): without it, a stale D1
  // would be certified in-sync and the export would revert master, un-retried.
  for (let i = 0; i < editedWrites.length; i += WRITE_BATCH) {
    const slice = editedWrites.slice(i, i + WRITE_BATCH);
    try {
      const results = await env.DB.batch(
        // #686: the three-way merge / master-adoption write on a human-edited
        // row — the key attribution site. sync_merge, and the actor MUST be
        // the measured author (never a fallback built here). A PURE torn-row
        // heal (#672) gets its own "ref_heal"/"system" stamp instead — D1
        // correcting its own bookkeeping, not anything Door43 held, so
        // crediting the Door43 commit author would misattribute it.
        slice.map((u) =>
          buildTsvEditedWriteStmt(
            env, book, kind, u.id, u.fields, u.oldVersion, now,
            u.pureHeal ? { action: "ref_heal", source: "system", actor: null } : { action: "sync_merge", source: "dcs_sync", actor: door43 },
            u.allowPreserved,
          ),
        ),
      );
      const logs: D1PreparedStatement[] = [];
      slice.forEach((u, j) => {
        if ((results[j]?.meta.changes ?? 0) > 0) {
          if (u.adopted) {
            counts.merge_adopted++;
            if (u.conflict) {
              counts.merge_conflicts++;
              // The merge_conflict review flag (set above only when
              // `conflict && !keptAiConflict`) is what "flagged for review" counts.
              // A mixed row that adopted one field but KEPT a contested one for D1
              // mints no flag, so it must not inflate merge_master_wins (#706).
              if (!u.keptAiConflict) counts.merge_master_wins++;
            }
            // `keptConflict` distinguishes the mixed row: master's value landed
            // for a field we never touched, while a CONTESTED field on the same
            // row was kept from D1 (#540 item 2). Without it this line reads as
            // "master's correction won" for a row where it half did.
            console.warn("reimport: adopted master's out-of-band TSV correction over D1 (tsvMerge)", {
              book, kind, id: u.id, chapter: u.chapter, verse: u.verse, conflict: u.conflict,
              keptConflict: u.keptAiConflict === true,
            });
          }
          // merged_fields is INDEPENDENT of merge_adopted: a row can both adopt a
          // substantive master edit AND fold in a tags/whitespace field-merge, and
          // the pre-existing heuristic-merge tally must not be lost to the adoption
          // branch (Codex P3.7).
          if (u.heuristic) counts.merged_fields++;
          // ref_healed is INDEPENDENT of both — a row can adopt a master field
          // AND carry a chapter/verse correction in the same write (issue #672).
          if (u.healedRef) {
            counts.ref_healed++;
            console.log("reimport: healed a torn row's stored chapter/verse to match its own ref_raw", {
              book, kind, id: u.id, chapter: u.fields.chapter, verse: u.fields.verse,
            });
          }
          logs.push(logEditStmt(env, kind, u.id, book, userId, u.oldVersion, u.oldVersion + 1, "update", u.fields));
        } else {
          // Lost the version-CAS race — a human PATCH landed between the read and
          // this batch. Nothing of theirs was clobbered (skipped_edited). BUT if
          // this was an ADOPTION, master's correction did NOT land in D1 and the
          // field is still stale, so the watermark must be withheld or the export
          // reverts master with no retry (Codex P1.2 — the CAS-race twin of the
          // thrown-batch gate). A lost heuristic-only write is not data loss.
          // A lost heal (#672) is the SAME shape as a lost adoption: the
          // correction did not land, and — unlike a heuristic-only write —
          // there is nothing else that will ever re-detect and retry it except
          // the reimport itself, so it must withhold the watermark too, or the
          // SHA-skip gate could make this the row's last chance for a long time
          // (Codex re-review round 2 on PR #681).
          //
          // A `keep_ai_master` row (u.conflict true, u.adopted false — see the
          // `merge.conflict` block above) can lose this same race with NOTHING
          // else to show for it: the review_kind/review_reason flag IS the whole
          // write, so a lost CAS here reports nowhere this run (#552 item 1,
          // decided rather than left an accident of the adopted-only branch
          // below). Left this way deliberately: the conflict this flag exists to
          // surface is recomputed from D1/master on every run, so it either
          // still holds next sync (and gets flagged then) or the human's own
          // edit that won this race resolved it — either way there is nothing
          // to retry, unlike an adoption's stale, unreachable-by-recompute field.
          counts.skipped_edited++;
          if (u.adopted || u.healedRef) {
            counts.apply_incomplete = true;
            console.warn("reimport: TSV master-adoption or ref-heal lost the version-CAS race; withholding watermark for retry", {
              book, kind, id: u.id, chapter: u.chapter, verse: u.verse, healedRef: u.healedRef,
            });
          }
        }
      });
      if (logs.length) await env.DB.batch(logs);
    } catch (e) {
      counts.apply_incomplete = true;
      counts.errors.push(`${kind} edited-merge batch: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Issue #1404: apply the whole-verse order plan to every live row whose
  // number still differs from it: content-identical rows, rows a person edited
  // (m53p in NUM 1:2), protected rows, D1-only rows, and any row whose own
  // write above lost its version-CAS race (otherwise that one row would keep
  // its old-scale number while its siblings moved). A row whose write above
  // already landed its planned number fails the `sort_order IS` guard and is
  // left alone. Before this, rows nobody rewrote kept an older import's number
  // while rewritten rows took master position x 100, and the mixed scales
  // scrambled the verse.
  //
  // sort_order ONLY: no version bump and no edit_log row (#687: order is not
  // content), and deliberately no `updated_at` or provenance stamp either,
  // unlike the sort-only batch above. Provenance here is load-bearing:
  // keptNotes.ts isDoor43PersonChange keeps a note out of AI replacement only
  // while its last change is a named-person Door43 sync_merge, and
  // planVerseSortOrders reads a person's recent in-app change from
  // last_change_source/updated_at. Restamping a whole verse would erase both.
  //
  // The WHERE pins the verse and the number this run read, because an in-app
  // drag does not bump version: a drag (or a move) landing after the read
  // leaves that row's write at 0 changes.
  if (orderPlan) {
    const verseReorders: Array<{ r: LiveOrderRow; sortOrder: number }> = [];
    for (const r of liveForOrder) {
      const p = orderPlan.planned.get(verseOrderKey(r.id, r.chapter, r.verse));
      if (p != null && p !== r.sort_order) verseReorders.push({ r, sortOrder: p });
    }
    for (let i = 0; i < verseReorders.length; i += WRITE_BATCH) {
      const slice = verseReorders.slice(i, i + WRITE_BATCH);
      try {
        const results = await env.DB.batch(
          slice.map(({ r, sortOrder }) =>
            env.DB.prepare(
              `UPDATE ${TSV_TABLE[kind]} SET sort_order = ?1
                 WHERE id = ?2 AND book = ?3 AND deleted_at IS NULL
                   AND chapter = ?4 AND verse = ?5 AND sort_order IS ?6`,
            ).bind(sortOrder, r.id, book, r.chapter, r.verse, r.sort_order),
          ),
        );
        results.forEach((res) => {
          if ((res?.meta.changes ?? 0) > 0) counts.reordered++;
        });
      } catch (e) {
        // Withhold the watermark: the SHA gate would otherwise skip this
        // chapter until master changes again, and tonight's export would push
        // the uncorrected order to master (Codex review).
        counts.apply_incomplete = true;
        counts.errors.push(`${kind} verse reorder batch: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  return counts;
}

// Columns buildTsvEditedWriteStmt may write per kind. An allowlist (not
// Object.keys of caller input) so a stray/injected key can never reach the SQL.
// Common to all kinds: tags, occurrence, and the review flags. `sort_order`
// and `updated_by` are deliberately absent (never merged from master).
// `chapter`/`verse` ARE in this allowlist, but only ONE caller ever sets
// them: the torn-row self-heal (issue #672), sourced from the row's OWN
// ref_raw via detectTornTsvRef — never from master's incoming row. Identity
// otherwise stays exactly what it always was here: never adopted FROM master.
// Human-friendly names for the merge fields, for the conflict review_reason
// (never expose a raw DB column name to a translator).
// #1347: the opening of the review_reason a held preserved row is flagged with
// (merge_no_base). Shared by the mint and by the clear that retires it when a
// later night adopts the row, so the clear can tell this flavor apart.
const PRESERVED_HELD_REASON_PREFIX = "Kept this preserved note's text";

const TSV_FIELD_LABELS: Record<string, string> = {
  quote: "quote",
  note: "note",
  support_reference: "support reference",
  question: "question",
  response: "response",
  orig_words: "original words",
  tw_link: "translationWords link",
};

const TSV_MERGE_WRITE_COLS: Record<TsvKind, Set<string>> = {
  tn: new Set(["quote", "note", "occurrence", "support_reference", "tags", "review_kind", "review_reason", "review_master_json", "chapter", "verse"]),
  tq: new Set(["quote", "question", "response", "occurrence", "tags", "review_kind", "review_reason", "review_master_json", "chapter", "verse"]),
  twl: new Set(["orig_words", "tw_link", "occurrence", "tags", "review_kind", "review_reason", "review_master_json", "chapter", "verse"]),
};

// Build (don't run) the combined merge UPDATE for one edited TSV row, for
// env.DB.batch(). Writes only the allowlisted columns present in `fields` (the
// union of the three-way merge's adopted fields, the ancestor-free field merge,
// and review_kind/review_reason on a conflict); every other column, including
// sort_order, is left exactly as the human left it. version-CAS (`AND version =
// oldVersion`) is the concurrency guard — NOT `updated_by IS NULL` (the row IS
// human-owned) — and updated_by is never in the SET, so the row stays
// attributed to that human. The same protections isReimportableRow checks are
// re-asserted in the WHERE clause so a delete/trash/preserve/hint change landing
// between the read and this batch blocks the write rather than racing it
// (preserve excepted for a write decided under #1347's preserved-row gate —
// see `allowPreserved`).
// `provenance` (issue #686): this is the KEY attribution site — the one write
// where master's content actually overwrites a human-owned row (the three-way
// merge adoption). The actor must be the measured commit author, never a
// fallback string built here; the caller passes its hoisted `door43` value.
function buildTsvEditedWriteStmt(
  env: Env,
  book: string,
  kind: TsvKind,
  id: string,
  fields: Record<string, unknown>,
  oldVersion: number,
  now: number,
  provenance: RowProvenance,
  // #1347: true only for a write applyTsvRows decided under the preserved-row
  // gate (see its editedWrites entry). Drops `preserve = 0` from the WHERE and
  // nothing else: deleted/trashed/hint and the version CAS stay.
  allowPreserved = false,
): D1PreparedStatement {
  const allowed = TSV_MERGE_WRITE_COLS[kind];
  const cols = Object.keys(fields).filter((c) => allowed.has(c));
  const binds: unknown[] = [];
  let p = 1;
  const setClauses = cols.map((c) => {
    binds.push(fields[c] ?? null);
    return `${c} = ?${p++}`;
  });
  setClauses.push(`version = version + 1`, `updated_at = ?${p}`);
  binds.push(now);
  p++;
  // The "current: vN (restored)" chip reads restored_from_version, which says
  // where the row's CURRENT content came from. This write replaces some of that
  // content with master's, so the marker no longer describes the row and has to
  // go, or the chip keeps pointing a translator at a version whose text is no
  // longer what she is looking at (issue #539 item 4). Scoped to writes that
  // actually move TEXT content: a review_kind/review_reason-only write changes
  // none, and neither does a torn-row chapter/verse correction (issue #672) —
  // it relocates the row, it does not touch a single character of what the
  // chip is describing — so both stay excluded and the marker survives.
  const NON_CONTENT_COLS = new Set(["review_kind", "review_reason", "review_master_json", "chapter", "verse"]);
  if (cols.some((c) => !NON_CONTENT_COLS.has(c))) {
    setClauses.push(`restored_from_version = NULL`);
  }
  const protection =
    kind === "tn"
      ? allowPreserved
        ? `deleted_at IS NULL AND trashed_at IS NULL AND hint = 0`
        : `deleted_at IS NULL AND trashed_at IS NULL AND preserve = 0 AND hint = 0`
      : `deleted_at IS NULL`;
  const idParam = p++;
  const bookParam = p++;
  const versionParam = p++;
  binds.push(id, book, oldVersion);
  // Provenance params go LAST — after id/book/version — so they never disturb
  // the hand-counted numbers those WHERE params were just assigned above.
  const provenanceParam = p;
  setClauses.push(provenanceSet(provenanceParam));
  binds.push(...provenanceValues(provenance));
  return env.DB.prepare(
    `UPDATE ${kind}_rows
        SET ${setClauses.join(", ")}
      WHERE id = ?${idParam} AND book = ?${bookParam} AND ${protection} AND version = ?${versionParam}`,
  ).bind(...binds);
}

// Map a ParsedTsvRow to the TsvMergeSide subset this kind merges (substantive
// content only — tags is owned by computeEditedFieldMerge, sort_order/identity
// are never merged). Used for both `ours` (via storedTsvRowToParsed) and
// `theirs` (the incoming master row).
function parsedRowToMergeSide(kind: TsvKind, row: ParsedTsvRow): TsvMergeSide {
  if (kind === "tn") {
    return { quote: row.quote ?? null, note: row.note ?? null, occurrence: row.occurrence, support_reference: row.support_reference ?? null };
  }
  if (kind === "tq") {
    return { quote: row.quote ?? null, question: row.question ?? null, response: row.response ?? null, occurrence: row.occurrence };
  }
  return { orig_words: row.orig_words ?? null, occurrence: row.occurrence, tw_link: row.tw_link ?? null };
}

// What Door43 actually held for this row, at the moment a review flag was
// raised over it (#653, migration 0057). Written at every tn/tq/twl flag mint
// and cleared everywhere review_kind is cleared, so a translator reading "your
// value was kept / could not be checked" can see the value it was measured
// against instead of taking it on trust.
//
// EXACTLY the field set lint.ts's review feed reads back per kind (#664's
// TN/TQ/TWL_REVIEW_FIELDS), so the "Door43's row value" panel shows every
// field it compares and nothing it does not. Deliberately NOT
// FIELDS_BY_KIND: that is the MERGEABLE set, which differs in both
// directions — it omits `tags` (owned by computeEditedFieldMerge) and
// carries tq `quote`/`occurrence`, which the feed does not display.
const REVIEW_SNAPSHOT_FIELDS: Record<TsvKind, readonly string[]> = {
  tn: ["ref_raw", "support_reference", "quote", "occurrence", "note", "tags"],
  tq: ["ref_raw", "question", "response", "tags"],
  twl: ["ref_raw", "orig_words", "occurrence", "tw_link", "tags"],
};

// What Door43 held for this row when a review flag was raised over it.
// Display evidence only — nothing reads it back into a merge decision, which
// is why it is JSON rather than columns.
//
// `mint` is BOOKKEEPING, and it lives under a reserved `_meta` key rather than
// beside the fields: #664 emits this object verbatim as the lint feed's
// "Door43's row value", so a top-level `flag_since` would render as a Door43
// column that does not exist. `_meta` is stripped there.
//
// It records when the flag was raised (`flag_at`) and, load-bearing, the
// watermark its claim is bounded by (`flag_since` — master_confirmed_at as of
// that run). The auto-clear needs the latter and cannot get it any other way:
// the row's `updated_at` is NOT the mint time (rows.ts's non-versioning fast
// paths — a reorder drag, a preserve/hint/trash toggle — move it and
// deliberately leave review_kind standing), and even a true mint time is the
// wrong end of the range, since the commit that could justify the flag may sit
// anywhere back to that run's watermark.
//
// On a same-kind re-stamp (#1258, keptOrNewMint) the Door43 values are
// tonight's while `_meta.flag_at` / `flag_since` stay the first mint's, so
// flag_at is the flag's age, not the time these values were captured.
function masterReviewSnapshot(
  kind: TsvKind,
  row: ParsedTsvRow,
  mint?: { at: number; since: number | null },
): string {
  const parsed = row as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const f of REVIEW_SNAPSHOT_FIELDS[kind]) {
    // ParsedTsvRow spells this one field camelCase; every other name matches.
    out[f] = (f === "ref_raw" ? (row.refRaw ?? null) : (parsed[f] ?? null)) as unknown;
  }
  if (mint) out._meta = { flag_at: mint.at, flag_since: mint.since };
  return JSON.stringify(out);
}

// Read the mint bookkeeping back out of a stored snapshot. Returns null for
// anything that is not a usable number — an absent, unparseable or pre-#653
// snapshot has no window, and `Number(null)`/`Number("")` would turn that
// absence into epoch 0, the most permissive window there is.
function snapshotFlagSince(json: string | null): number | null {
  if (!json) return null;
  try {
    const p = JSON.parse(json);
    if (!p || typeof p !== "object" || Array.isArray(p)) return null;
    const meta = (p as Record<string, unknown>)._meta;
    if (!meta || typeof meta !== "object") return null;
    const since = (meta as Record<string, unknown>).flag_since;
    return typeof since === "number" && Number.isFinite(since) ? since : null;
  } catch {
    return null;
  }
}

// The whole mint a stored snapshot carries, for a re-stamp to keep (#1258).
// Null unless `flag_at` is a usable number, for the same reason as above. A
// `flag_since` that is not a number comes back null (the mint recorded no
// watermark), never a coerced 0.
function snapshotMint(json: string | null): { at: number; since: number | null } | null {
  if (!json) return null;
  try {
    const p = JSON.parse(json);
    if (!p || typeof p !== "object" || Array.isArray(p)) return null;
    const meta = (p as Record<string, unknown>)._meta;
    if (!meta || typeof meta !== "object") return null;
    const { flag_at: at, flag_since: since } = meta as Record<string, unknown>;
    if (typeof at !== "number" || !Number.isFinite(at)) return null;
    return { at, since: typeof since === "number" && Number.isFinite(since) ? since : null };
  } catch {
    return null;
  }
}

// The master sha a previous clearing attempt was BLOCKED at, from the same
// `_meta`. While master's tip is unchanged, re-walking would re-measure the
// identical range and reach the identical answer — so the memo is what stops
// an unclearable flag paying for a Gitea walk every night forever.
function snapshotBlockedSha(json: string | null): string | null {
  if (!json) return null;
  try {
    const p = JSON.parse(json);
    if (!p || typeof p !== "object" || Array.isArray(p)) return null;
    const meta = (p as Record<string, unknown>)._meta;
    if (!meta || typeof meta !== "object") return null;
    const sha = (meta as Record<string, unknown>).clear_blocked_sha;
    return typeof sha === "string" && sha.length > 0 ? sha : null;
  } catch {
    return null;
  }
}

// Rewrite a stored snapshot's `_meta.clear_blocked_sha`, leaving every Door43
// field untouched. Returns null when the snapshot cannot be parsed (nothing to
// annotate — that row simply keeps paying, which is the safe direction).
//
// A NULL snapshot gets a SYNTHESIZED container (#683). Before the sweep, a
// pre-#653 flag could never reach the memo at all — it was skipped for want of
// a window long before this — so "nothing to annotate" was the whole story.
// Now those flags DO get walked (see NoBaseFallbackWindow), and a blocked
// attempt on one has to be recordable or the sweep re-buys the same answer
// every night for exactly the flags it was added to serve. The container holds
// `_meta` and nothing else: it is bookkeeping about the flag, and it must never
// read as "Door43 held blank values for this row" — lint.ts's
// reviewMasterSnapshot strips `_meta` and now returns null for what is left,
// so the UI still shows no Door43 side, which is the truth here (no snapshot
// was ever taken). snapshotFlagSince stays null on it too, so the row keeps
// coming back through the fallback path rather than acquiring a fake window.
function withBlockedSha(json: string | null, sha: string): string | null {
  if (!json) return JSON.stringify({ _meta: { clear_blocked_sha: sha } });
  try {
    const p = JSON.parse(json);
    if (!p || typeof p !== "object" || Array.isArray(p)) return null;
    const obj = p as Record<string, unknown>;
    const meta = obj._meta && typeof obj._meta === "object" ? (obj._meta as Record<string, unknown>) : {};
    obj._meta = { ...meta, clear_blocked_sha: sha };
    return JSON.stringify(obj);
  } catch {
    return null;
  }
}

// One book-known edit_log entry of a row, for sweptHistoryCut. A version or
// timestamp that is missing or not a finite number is null, never a coerced 0.
interface SweptChainEntry {
  id: number;
  action: string;
  prev: number | null;
  next: number | null;
  at: number | null;
}

// Where a row's surviving edit_log history has a gap the retention sweep could
// have made (#1461; reconstructTsvBases explains why it matters). `chain` is
// every book-known entry of the row, ordered by id; `rowVersion` is the row's
// current version. Returns null when there is no such gap, else the edit_log id
// from which the history can be trusted (entries below it are dropped), or
// +Infinity when the gap is after the last entry.
//
// A `create` restarts the chain at its new_version (a reclaim starts a new
// life). Any other entry with both versions must continue it: prev_version
// equal to the version reached so far. An entry missing either version
// (sync_clear_review, tombstone_swept) moves nothing, and is not the gate
// either: what the gate tests is the entry that last SET the version, whatever
// un-versioned entries sit between it and the gap (a recent clear says nothing
// about what was deleted before it). A gap whose versions are unknown is not
// claimed, which leaves the fold as it was.
//
// A gap counts only when its missing entries must lie AT OR BELOW the export
// boundary, i.e. inside what the bounded fold reads:
//   - the sweep removes nothing younger than `horizon`, so the entry that set
//     the version before the gap must be older than it (else no sweep gap);
//   - and either the next surviving versioned entry is itself at or below the
//     boundary (the missing ones sit between, so below it too), or
//     `boundaryFresh`: the boundary was read after `horizon`, so every entry
//     old enough to have been swept was created before the read and is below
//     it (master_confirmed_at and master_confirmed_edit_id come from the same
//     D1 read).
// Otherwise (a tail gap, or a gap reaching above the boundary, under a boundary
// older than the horizon) the missing entries may all be above the boundary,
// where the fold never read them, and the gap is not counted.
function sweptHistoryCut(
  chain: readonly SweptChainEntry[],
  rowVersion: number | null,
  horizon: number,
  atOrBelowBoundary: (e: SweptChainEntry) => boolean,
  boundaryFresh: boolean,
): number | null {
  const sweepCouldFollow = (e: SweptChainEntry) => e.at != null && e.at < horizon;
  let cut: number | null = null;
  let version: number | null = null;
  let setBy: SweptChainEntry | null = null; // the entry that set `version`
  for (const e of chain) {
    if (e.action === "create") {
      version = e.next;
      setBy = e;
    } else if (e.prev != null && e.next != null) {
      if (
        version != null && setBy != null && e.prev !== version && sweepCouldFollow(setBy) &&
        (boundaryFresh || atOrBelowBoundary(e))
      ) {
        cut = e.id;
      }
      version = e.next;
      setBy = e;
    }
  }
  if (
    rowVersion != null && version != null && setBy != null && rowVersion !== version &&
    sweepCouldFollow(setBy) && boundaryFresh
  ) {
    cut = Number.POSITIVE_INFINITY;
  }
  return cut;
}

// Reconstruct the three-way-merge ancestor for a set of edited TSV rows: the row
// content D1 held as of the master-confirmed watermark (`cutoff`), which is what
// the export rendered to master. Because a human TSV edit logs only the CHANGED
// fields (rows.ts PATCH) while a create/reimport/restore logs the full row, the
// ancestor is FOLDED from the row's edit_log history up to the cutoff (see
// foldTsvBase). Batched under the bound-param limit; one read per WRITE_BATCH ids
// regardless of how long each row's history is. A row with no content-bearing
// history before the cutoff falls back to its own `create` entry (#653, see the
// fallback block below); a row with neither maps to null (caller keeps D1 as
// keep_no_base).
//
// PRECISE BOUNDARY (Codex P1.3, fixed). When `boundaryId` is non-null the fold
// cuts at `id <= boundaryId` — the MAX(edit_log.id) the export captured at its D1
// read (0050's master_confirmed_edit_id) — instead of `created_at < cutoff`.
// edit_log.id is a monotonic AUTOINCREMENT, so an edit committed in the SAME
// second as the export read (which `created_at < cutoff` wrongly excluded, making
// the ancestor one edit too old and a later D1 edit read as a false both-changed
// conflict) now lands on the correct side of the boundary. `boundaryId` is null
// only during warm-up (a row confirmed before 0050 was stamped); then it falls
// back to the pre-P1.3 `created_at < cutoff` timestamp, unchanged.
//
// SUBREQUEST BUDGET (Codex P2.5): this adds ONE batched read per chapter that has
// edited candidates, and only when a watermark exists. The nightly path is
// chunked (reimportStagedChunk, 8 chapters/step), which bounds each step, but
// every step's reads count against the one budget the whole Workflow run shares
// (#1500; STATE.md nightly-sync-subrequest-cap). The
// UNCHUNKED full-book paths — user-triggered runReimport and the post-export
// reimport (postExport.ts submits every chapter to reimportBookFromDcs; it runs
// inside ExportWorkflow, so it would spend from that run's shared budget, but it
// is dormant while VALIDATORS is empty) — were already near the
// ~1000-subrequest cap for the largest books (PSA ~151 ch) before this change; the conditional read here adds to that worst case. Left as
// a follow-up: hoist ancestor reconstruction to the book level (collect all
// edited-candidate ids across chapters, one batched read) so the full-book paths
// pay a fixed, not per-chapter, cost. The sync-write overlay (#1090, #1536)
// rides that same read, which also returns the entries above the boundary but
// only the sync's own ('dcs_reimport') writes, so it adds no subrequest on any
// book: a locked book now makes one read per batch here, not two.
async function reconstructTsvBases(
  env: Env,
  book: string,
  kind: TsvKind,
  ids: string[],
  cutoff: number,
  boundaryId: number | null,
  rowVersions: ReadonlyMap<string, number> = new Map(),
): Promise<Map<string, TsvBaseRecord>> {
  const out = new Map<string, TsvBaseRecord>();
  const entriesById = new Map<string, TsvEditLogEntry[]>();
  // edit_log ids of entriesById's entries, index for index, so a swept-history
  // cut (#1461, below) can drop the entries before a gap.
  const entryLogIds = new Map<string, number[]>();
  // The row's content entries ABOVE the boundary, with their edit_log source,
  // for the sync-write overlay below (#1090, #1536). Same read as the bounded
  // entries: one query returns the bounded entries plus the sync's writes above
  // the boundary, and the split happens here, so the overlay costs no extra
  // subrequest.
  const postBoundaryById = new Map<string, TsvEditLogEntry[]>();
  // P1.3: cut at the precise id boundary when we have one, else the timestamp.
  // The two predicates below are exact complements of the old SQL clauses
  // (`id <= ?` / `created_at < ?` and `id > ?` / `created_at >= ?`); an entry
  // with no readable created_at matched neither in SQL and matches neither here.
  const boundaryClause = boundaryId != null ? `id <= ?3` : `created_at < ?3`;
  const boundaryBind = boundaryId != null ? boundaryId : cutoff;
  const isBounded = (r: { id: number; created_at: number | null }): boolean | null => {
    if (boundaryId != null) return r.id <= boundaryId;
    if (typeof r.created_at !== "number" || !Number.isFinite(r.created_at)) return null;
    return r.created_at < cutoff;
  };
  for (let i = 0; i < ids.length; i += WRITE_BATCH) {
    const slice = ids.slice(i, i + WRITE_BATCH);
    // ?1 book, ?2 kind, ?3 boundary (id or created_at), ids from ?4. Ordered by
    // (row_key, id) so each group folds oldest→newest. `id` is monotonic per row,
    // so it is a valid chronological tiebreak within a row_key even at identical
    // created_at. Above the boundary only the sync's own writes come back: the
    // overlay reads nothing else, and an unswept tn row's app/AI history can be
    // long.
    const inClause = slice.map((_, j) => `?${j + 4}`).join(", ");
    const rs = await env.DB.prepare(
      `SELECT row_key, id, created_at, action, payload_json, book, source FROM edit_log
        WHERE kind = ?2 AND (book = ?1 OR book IS NULL)
          AND action IN (${TSV_ANCESTOR_ACTIONS_SQL})
          AND (${boundaryClause} OR source = '${REIMPORT_SOURCE}')
          AND row_key IN (${inClause})
        ORDER BY row_key ASC, id ASC`,
    )
      .bind(book, kind, boundaryBind, ...slice)
      .all<{
        row_key: string;
        id: number;
        created_at: number | null;
        action: string;
        payload_json: string | null;
        book: string | null;
        source: string | null;
      }>();
    for (const r of rs.results) {
      const bounded = isBounded(r);
      if (bounded == null) continue;
      let payload: Record<string, unknown> | null = null;
      if (r.payload_json) {
        try {
          const p = JSON.parse(r.payload_json);
          if (p && typeof p === "object" && !Array.isArray(p)) payload = p as Record<string, unknown>;
        } catch {
          /* unparseable payload — treat as no content for this entry */
        }
      }
      if (!bounded) {
        const above = postBoundaryById.get(r.row_key) ?? [];
        above.push({ action: r.action, payload, bookKnown: r.book != null, source: r.source });
        postBoundaryById.set(r.row_key, above);
        continue;
      }
      const list = entriesById.get(r.row_key) ?? [];
      list.push({ action: r.action, payload, bookKnown: r.book != null });
      entriesById.set(r.row_key, list);
      const logIds = entryLogIds.get(r.row_key) ?? [];
      logIds.push(r.id);
      entryLogIds.set(r.row_key, logIds);
    }
  }
  // CREATE-AS-ANCESTOR FALLBACK (#653). A row whose bounded candidate set is
  // EMPTY entered D1 entirely after the boundary — 79 prod rows are in exactly
  // this state (JER tn 66, AMO tn 8, ECC tq 3, AMO tq 2, measured 2026-08-30):
  // bp-assistant pushed AI notes to master in the evening, the reimport created
  // them in D1, a translator then edited them in the app. Every one was flagged
  // merge_no_base for want of an ancestor that was sitting one id above the
  // boundary the whole time.
  //
  // A row absent from D1 at the boundary has no EARLIER state to miss, so
  // nothing is being skipped over here: its `create` payload IS the content it
  // entered D1 with (master's own imported row, or a translator's new row), and
  // that is a true shared ancestor of both sides. Only the create is folded —
  // never a later update, which is precisely the app-side edit being merged.
  //
  // THE ENTRY CONDITION IS LIFECYCLE, NOT EMPTINESS — and that is a fix to a
  // hole `main` already had, not merely a restoration of it. (book, id) can be
  // reused: the tombstone machinery reclaims an id, and a reclaim logs a SECOND
  // `create` for the same row_key. So a slot can hold an OLD life's
  // create/updates BELOW the boundary while the current life's reclaim-create
  // sits ABOVE it. Keying on "the bounded set is empty" would leave that row on
  // the bounded fold, which folds the dead row's payload into a fully-trusted,
  // NON-provisional ancestor — obsolete base, translator's current value and
  // master all differing, read as a both-changed conflict, and master-wins then
  // writes over the translator whenever the lineage is incomplete or holds a
  // human commit. That is exactly the overwrite the provisional floor exists to
  // stop, reached on the one path that bypasses it.
  //
  // So: when the row's NEWEST book-known `create` sits ABOVE the boundary,
  // everything below it belongs to a previous lifecycle and is DISCARDED — the
  // current-life create becomes the base, provisional, exonerate-only. A row
  // whose newest create sits at or below the boundary is a normal row and keeps
  // today's bounded, fully-trusted fold, untouched.
  //
  // NEWEST, never oldest, for the same reason: the newest create is the current
  // life's entry into D1, and for the overwhelmingly common single-create row
  // the two are the same entry.
  //
  // A NULL-book entry is skipped outright rather than merely being refused by
  // the folds later. Ids are unique only per (book, id) and prod holds ~7,689
  // book-NULL tn/tq/twl edit_log rows, so another book's create can carry the
  // same short id; letting one win the pick would leave the fold with a single
  // entry it then discards (bookKnown === false), and the row would silently
  // keep the very keep_no_base this fallback exists to remove.
  //
  // CONTENT ONLY — the recovered create never reaches the REFERENCE fold. A
  // reference ancestor decides classifyTsvRefMove, whose `ours_moved` outcome
  // is the one place in this file where the export writes D1's location over
  // master's; today a row with no reference ancestor is `unattributable` and
  // HOLDS. Feeding a provisional base in there would convert a fail-safe hold
  // into the single outcome that can cost data on a mis-attribution, on an
  // ancestor recovered from the boundary that just failed. The content merge
  // has a floor for exactly this (computeTsvMerge's `baseProvisional`); the
  // reference decision has none, so it keeps seeing bounded entries only.
  //
  // COST: one extra batched read per WRITE_BATCH ids, now unconditional rather
  // than only for ids the bounded read missed — the lifecycle question cannot be
  // answered without asking it. Same order of magnitude as the bounded read it
  // sits beside, and it reads at most one `create` row per candidate id.
  //
  // For tq the same read also returns every OTHER book-known entry of the row
  // (payload only on creates), for the swept-history check below (#1461). Same
  // read count; tn and twl keep the create-only read.
  const checkSweptHistory = kind === "tq";
  const versionChain = new Map<string, SweptChainEntry[]>();
  const currentLifeCreate = new Map<string, { aboveBoundary: boolean; entry: TsvEditLogEntry }>();
  for (let i = 0; i < ids.length; i += WRITE_BATCH) {
    const slice = ids.slice(i, i + WRITE_BATCH);
    const inClause = slice.map((_, j) => `?${j + 3}`).join(", ");
    const rs = await env.DB.prepare(
      `SELECT row_key, id, created_at, action, prev_version, new_version,
              CASE WHEN action = 'create' THEN payload_json END AS payload_json, book FROM edit_log
        WHERE kind = ?2 AND book = ?1
          ${checkSweptHistory ? "" : "AND action = 'create'"}
          AND row_key IN (${inClause})
        ORDER BY row_key ASC, id ASC`,
    )
      .bind(book, kind, ...slice)
      .all<{
        row_key: string;
        id: number | null;
        created_at: number | null;
        action: string;
        prev_version: number | null;
        new_version: number | null;
        payload_json: string | null;
        book: string | null;
      }>();
    for (const r of rs.results) {
      if (checkSweptHistory && typeof r.id === "number" && Number.isFinite(r.id)) {
        const chain = versionChain.get(r.row_key) ?? [];
        chain.push({
          id: r.id,
          action: r.action,
          prev: typeof r.prev_version === "number" && Number.isFinite(r.prev_version) ? r.prev_version : null,
          next: typeof r.new_version === "number" && Number.isFinite(r.new_version) ? r.new_version : null,
          at: typeof r.created_at === "number" && Number.isFinite(r.created_at) ? r.created_at : null,
        });
        versionChain.set(r.row_key, chain);
      }
      if (r.action !== "create") continue;
      // NEWEST create per row_key: the ORDER BY is ascending, so each row seen
      // replaces the previous one and the last write wins.
      let payload: Record<string, unknown> | null = null;
      if (r.payload_json) {
        try {
          const p = JSON.parse(r.payload_json);
          if (p && typeof p === "object" && !Array.isArray(p)) payload = p as Record<string, unknown>;
        } catch {
          /* unparseable payload — treat as no content for this entry */
        }
      }
      // Is this create OUTSIDE the bounded fold's own cut? Asked with the exact
      // comparison the bounded query makes — `id <= boundaryId`, or
      // `created_at < cutoff` during 0050's warm-up — so the two can never
      // disagree about which side of the line an entry falls on.
      //
      // ABSENT IS NOT ABOVE. A missing or non-numeric id/created_at cannot be
      // PROVEN to sit above the boundary, and `Number(null)` is a finite 0 that
      // would answer "below" for one comparison and "above" for the other. So
      // an unreadable value answers `false` explicitly — the row keeps the
      // bounded fold, which is main's behavior, rather than being reclassified
      // on a coercion.
      const entryId = typeof r.id === "number" && Number.isFinite(r.id) ? r.id : null;
      const entryAt = typeof r.created_at === "number" && Number.isFinite(r.created_at) ? r.created_at : null;
      const aboveBoundary =
        boundaryId != null
          ? entryId != null && !(entryId <= boundaryId)
          : entryAt != null && !(entryAt < cutoff);
      currentLifeCreate.set(r.row_key, {
        aboveBoundary,
        entry: { action: r.action, payload, bookKnown: r.book != null },
      });
    }
  }
  const provisionalIds = new Set<string>();
  for (const id of ids) {
    const create = currentLifeCreate.get(id);
    if (create?.aboveBoundary) {
      // The current life began after the boundary: whatever the bounded read
      // returned for this id belongs to a previous life of the slot (or to
      // nothing at all) and is discarded wholesale.
      entriesById.set(id, [create.entry]);
      provisionalIds.add(id);
    }
  }
  // SWEPT HISTORY (#1461), tq only. The hourly retention sweep (editLogSweep.ts)
  // deletes tq/twl entries older than EDIT_LOG_RETENTION_SECONDS but keeps each
  // live row's newest `create` (its branch 6). A row whose later updates were
  // swept then folds the create ALONE, and a create is present-but-WRONG for
  // every field a swept update changed — the dangerous failure (STATE.md:
  // "absent" and "wrong" are opposite failures). Measured repro: master's
  // exported value read as moved, adopt_conflict over a newer in-app edit.
  //
  // The signal is the row's version chain. On tq every version bump is a
  // logged write with prev/new versions (PATCH update/restore/delete, reimport
  // update/restore/create, the merge's own writes, AI apply). So a surviving
  // entry whose prev_version skips past the version the chain had reached, or
  // a row version the chain never reaches, means a version-bumping entry is
  // missing. sweptHistoryCut drops every entry before such a gap, from both
  // folds, so every field no surviving entry after the gap carries comes out
  // absent (no_base, D1 kept and flagged), and stays absent: the create is
  // never swept, so later nights cut at the same place.
  //
  // NOT EVERY BUMP IS CONTENT. review_clear and reorder write no version and
  // dismiss_review logs prev = new, so those never read as gaps. But a
  // flag-only merge write (a keep_no_base or conflict mint) goes through
  // buildTsvEditedWriteStmt, which bumps the version and logs an `update`
  // holding only review fields. While it survives it continues the chain; once
  // swept it reads as a gap, a false merge_no_base. That is the safe failure,
  // and it is rare (measured 2026-11-20: at most 13 of prod's 5,650
  // version-bumping tq updates carry no merge or reference field).
  //
  // Only gaps the SWEEP could have made INSIDE THE BOUNDED FOLD count (see
  // sweptHistoryCut): an old logging quirk never strips an ancestor that is
  // merely old, and a swept entry above the boundary, which the fold never
  // read, never strips a correct one. That leaves one ambiguous shape: a gap
  // reaching above a boundary older than the horizon, whose missing entries
  // may sit on either side. It keeps the old fold. Such a boundary means the
  // export has been frozen for 180+ days: a locked book (whose Door43 side is
  // authoritative and which the locked mirror, #1418, reconciles nightly) or a
  // stuck export. On a tq export stuck 180+ days this shape keeps the
  // pre-#1461 behavior (a stale create can still be folded), so
  // raiseEditLogSweepBoundaryAlerts warns about a stuck tq/twl boundary on an
  // unlocked book two weeks before it gets there (#1467).
  // Counting those gaps would flag every such row merge_no_base once its
  // post-boundary history aged out.
  //
  // #653 provisional rows are left alone: their base is the above-boundary
  // create, and #653 never folds anything after it, so a sweep removes nothing
  // that base read. (They exist only under a boundary behind the create; a
  // gap after an old create there is the ambiguous shape anyway.)
  //
  // Not applied to twl: measured 2026-11-20, twlSortOrderApply bumped twl
  // versions on pure reorders WITHOUT an edit_log entry from 3005039
  // (2026-07-13) until #687 (ebc2b76, 2026-09-03), so half of JER's
  // create-only twl rows sit above version 1 with nothing swept. tn is never
  // swept (#1057).
  if (checkSweptHistory) {
    const horizon = Math.floor(Date.now() / 1000) - EDIT_LOG_RETENTION_SECONDS;
    const boundaryFresh = cutoff >= horizon;
    const atOrBelowBoundary = (e: SweptChainEntry) =>
      boundaryId != null ? e.id <= boundaryId : e.at != null && e.at < cutoff;
    for (const id of ids) {
      if (provisionalIds.has(id)) continue;
      const rowVersion = rowVersions.get(id);
      const version = typeof rowVersion === "number" && Number.isFinite(rowVersion) ? rowVersion : null;
      const chain = versionChain.get(id) ?? [];
      const cut = sweptHistoryCut(chain, version, horizon, atOrBelowBoundary, boundaryFresh);
      if (cut == null) continue;
      const entries = entriesById.get(id) ?? [];
      const logIds = entryLogIds.get(id) ?? [];
      entriesById.set(id, entries.filter((_, k) => logIds[k] >= cut));
    }
  }
  // ADVANCE THROUGH THE SYNC'S OWN WRITES (#1090 locked books; #1536 all
  // books). The boundary moves only when an export confirms master, so any
  // Door43 pull between two exports (a locked book's every night, or a manual
  // "Pull from Door43" on an unlocked one) leaves the sync's earlier writes
  // above it. advanceTsvBaseThroughSyncWrites (tsvMerge.ts) overlays only those
  // ('dcs_reimport') writes from postBoundaryById onto the content ancestor.
  // Not applied to a provisional row (#653): its base already sits above the
  // boundary and may only exonerate, a rule this does not revisit. Not applied
  // to the reference ancestor either, which keeps bounded entries only, for the
  // reason the fallback block above gives.
  for (const id of ids) {
    const entries = entriesById.get(id) ?? [];
    const provisional = provisionalIds.has(id);
    const content = foldTsvBase(kind, entries);
    // Both folds read the SAME entries whenever the entries are BOUNDED — the
    // reference ancestor then costs no extra D1 read, which is what keeps it
    // affordable on the unchunked full-book paths this function's header
    // already flags as near the subrequest cap. A provisional (fallback) entry
    // feeds the content fold alone; the reference fold is given nothing, so its
    // ancestor stays null and a reference difference keeps holding.
    // Per-field graceful degradation is unchanged: a create that never carried
    // a field leaves that field absent, which computeTsvMerge reads as
    // unattributable (no_base) for that field alone.
    out.set(id, {
      content: provisional ? content : advanceTsvBaseThroughSyncWrites(kind, content, postBoundaryById.get(id) ?? []),
      ref: provisional ? null : foldTsvRefBase(entries),
      provisional,
    });
  }
  return out;
}

// Outcome of one `INSERT ... ON CONFLICT(id, book) DO NOTHING`.
//
// Deliberately TRI-state rather than a boolean (issue #427). The signal is
// D1's `meta.changes`, and the old `(r.meta.changes ?? 0) > 0` collapsed two
// very different situations into "not inserted": a real 0 (the primary key was
// taken — a measured conflict) and `undefined` (D1 did not report a row count
// at all). Since these counters now WITHHOLD the sync watermark, and that
// withhold has no automatic release, treating an unreported count as a measured
// conflict would recount every successful insert as a drop and freeze the book's
// export on a run where nothing was actually wrong.
//
// So: "unknown" is reported separately and taints the run (counts_incomplete)
// instead of asserting a conflict. That is the same direction the rest of this
// file takes — an absent measurement must never be laundered into a value, in
// EITHER direction (not into a green "0", and not into a red "conflict").
//
// NOTE the node:sqlite integration tests prove SQLite's semantics here, not
// D1's. They are strong evidence for the ON CONFLICT behavior but they cannot
// prove what D1 puts in `meta.changes`, which is exactly why this branch exists.
type TsvInsertOutcome = "inserted" | "conflict" | "unknown";

// The one place `meta.changes` is interpreted, so the undefined case cannot be
// re-collapsed at one of the three call sites and not the others.
function insertOutcome(r: { meta?: { changes?: number } }): TsvInsertOutcome {
  const changes = r.meta?.changes;
  if (changes === undefined || changes === null || !Number.isFinite(changes)) return "unknown";
  return changes > 0 ? "inserted" : "conflict";
}

// Returns "inserted" if the row was written, "conflict" if the (book, id) slot
// was already taken, "unknown" if D1 reported no row count (caller must not
// treat that as either).
//
// `provenance` rides the SAME INSERT (issue #686, constraint: one statement per
// row) — the caller (applyTsvRows) already knows whether this run's lineage
// measured a Door43 author, so the three columns are appended to each kind's
// column/VALUES list rather than costing a second write.
async function tryInsertTsvRow(
  env: Env,
  book: string,
  kind: TsvKind,
  row: ParsedTsvRow,
  sortOrder: number,
  provenance: RowProvenance,
): Promise<TsvInsertOutcome> {
  return insertOutcome(await buildTsvInsertStmt(env, book, kind, row, sortOrder, provenance).run());
}

// The INSERT tryInsertTsvRow runs, as an unexecuted statement, so the locked
// mirror (#1418) can batch inserts with their gated audit rows.
function buildTsvInsertStmt(
  env: Env,
  book: string,
  kind: TsvKind,
  row: ParsedTsvRow,
  sortOrder: number,
  provenance: RowProvenance,
): D1PreparedStatement {
  if (kind === "tn") {
    return env.DB.prepare(
      `INSERT INTO tn_rows
         (id, book, chapter, verse, ref_raw, tags, support_reference, quote, occurrence, note, sort_order,
          last_change_action, last_change_source, last_change_actor)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
       ON CONFLICT(id, book) DO NOTHING`,
    )
      .bind(
        row.id, book, row.chapter, row.verse, row.refRaw,
        row.tags, row.support_reference ?? null, row.quote ?? null,
        row.occurrence, row.note ?? null, sortOrder,
        ...provenanceValues(provenance),
      );
  }
  if (kind === "tq") {
    return env.DB.prepare(
      `INSERT INTO tq_rows
         (id, book, chapter, verse, ref_raw, tags, quote, occurrence, question, response, sort_order,
          last_change_action, last_change_source, last_change_actor)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
       ON CONFLICT(id, book) DO NOTHING`,
    )
      .bind(
        row.id, book, row.chapter, row.verse, row.refRaw,
        row.tags, row.quote ?? null, row.occurrence,
        row.question ?? null, row.response ?? null, sortOrder,
        ...provenanceValues(provenance),
      );
  }
  return env.DB.prepare(
    `INSERT INTO twl_rows
       (id, book, chapter, verse, ref_raw, tags, orig_words, occurrence, tw_link, sort_order,
        last_change_action, last_change_source, last_change_actor)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
     ON CONFLICT(id, book) DO NOTHING`,
  )
    .bind(
      row.id, book, row.chapter, row.verse, row.refRaw,
      row.tags, row.orig_words ?? null, row.occurrence, row.tw_link ?? null, sortOrder,
      ...provenanceValues(provenance),
    );
}

// True iff this stored row has never been touched by a human and isn't pending
// deletion — i.e. safe for the reimport to overwrite. In-memory mirror of the
// pristine SQL predicate, evaluated against the batched read.
function isPristineTsv(kind: TsvKind, row: Record<string, unknown>): boolean {
  if (row.updated_by != null) return false;
  if (row.deleted_at != null) return false;
  if (kind === "tn") {
    if (row.trashed_at != null) return false;
    if (Number(row.preserve ?? 0) !== 0) return false;
    if (Number(row.hint ?? 0) !== 0) return false;
  }
  return true;
}

// True iff this stored row is a TOMBSTONE that is otherwise pristine — deleted,
// but never human-edited, not in the trash queue, no preserve/hint. Mirror of
// isPristineTsv with the deleted_at test INVERTED. Column-shape only: it does
// NOT prove WHO deleted the row. A human trash promoted by the nightly job sets
// `deleted_at = trashed_at, trashed_at = NULL` and never touches updated_by, so
// it is column-identical to a reimport prune here — the caller MUST also gate on
// lastTsvDeleteWasReimport to keep human deletions dead.
function isPristineTombstone(kind: TsvKind, row: Record<string, unknown>): boolean {
  if (row.deleted_at == null) return false;
  if (row.updated_by != null) return false;
  if (kind === "tn") {
    if (row.trashed_at != null) return false;
    if (Number(row.preserve ?? 0) !== 0) return false;
    if (Number(row.hint ?? 0) !== 0) return false;
  }
  return true;
}

// True iff the most recent 'delete' on this row was a reimport prune
// (source='dcs_reimport'), not a human trash-finalize ('nightly_finalize') or
// any other delete. This is the ONLY signal that separates an erroneous
// truncated-fetch prune (resurrect it) from a human deletion (keep it dead),
// because the nightly trash promotion erases the column-level trace. One indexed
// read (edit_log_row covers kind, row_key); resurrection candidates are rare
// (normally zero — a tombstone whose id master still carries).
async function lastTsvDeleteWasReimport(
  env: Env,
  kind: TsvKind,
  id: string,
  book: string,
): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT source FROM edit_log
      WHERE kind = ?1 AND row_key = ?2 AND book = ?3 AND action = 'delete'
      ORDER BY id DESC LIMIT 1`,
  )
    .bind(kind, id, book)
    .first<{ source: string | null }>();
  return row?.source === REIMPORT_SOURCE;
}

// ── Verified-complete TSV master fetch (issue #485, second P1 follow-up) ───
// Codex re-review of b826dcb: that commit let softDeleteRemovedTsvRows treat
// ANY chapter absent from the incoming body as "master emptied it" (extending
// coveredChapters to every chapter still holding a live D1 row), gated only on
// the caller already having survived tsvFetchLooksTruncated. But
// tsvFetchLooksTruncated/isCatastrophicTsvShrink is a LOSS-PERCENTAGE
// heuristic (rejects >50% loss, and no-ops below SHRINK_GUARD_MIN_LIVE) — not
// a positive completeness guarantee. A partial fetch that happens to pass it
// (60 of 100 rows, or any book under the small-file floor) would still widen
// coveredChapters over chapters the (partial) body never mentions, and the
// prune would tombstone every pristine/AI-owned row in them — exactly the
// blast radius the review flagged.
//
// PR #502 (issue #494) added fetchDcsMasterTextVerified/dcsFileSize: an
// INDEPENDENT positive proof, cross-checking the downloaded byte count
// against Gitea's own contents-API-recorded size for the file (not just a
// possibly-absent Content-Length), fail-closed (null/false) on a persistent
// short read. This thin adapter renames its `{text, verified}` result to the
// `raw`/`verifiedComplete` shape the rest of this module's TSV-fetch call
// sites already use — nothing more.
//
// FINAL P1 follow-up (a later codex re-review of THIS fix's first version):
// the original version of this function made its OWN separate dcsFileSize()
// call and then called fetchDcsMasterText() (which does its own, separately
// -timed, internal dcsFileSize() call) — two independent network round trips
// to the same "is the size available right now" question, which can
// disagree. `verifiedComplete` was computed from THIS function's own probe,
// not from whatever fetchDcsMasterText's internal probe actually used to
// check the bytes it returned — so `verifiedComplete: true` could land
// alongside a `raw` whose own completeness check never actually ran (that
// internal probe could have failed transiently even though this one
// succeeded). fetchDcsMasterTextVerified closes that gap: the verified flag
// is computed INSIDE the one function that performs the fetch and the check,
// from the exact apiSize/buffer it used — no second, separately-timed probe,
// so "verified" and "raw" can never desynchronize.
//
// THIRD P1 follow-up (round 4 codex re-review of bbb7b25): a same-function
// probe still isn't a same-REVISION proof. `verifiedComplete` used to be
// obtainable even when master's tip moved between fetchDcsMasterTextVerified's
// internal size lookup and its raw fetch, because both of those defaulted to
// the mutable "master" ref — describing "master's tip whenever each request
// happened to land", not one fixed commit. `ref` (this book+resource's file
// SHA, already resolved by planAndStageBookResources's SHA-gate check just
// above this function's one call site — see masterSha there) pins BOTH the
// size lookup and the raw fetch to that exact revision, so `verifiedComplete`
// now means "this SHA's size and this SHA's bytes agreed", not just "some
// size and some bytes agreed". Falls back to fetchDcsMasterTextVerified's own
// unpinned default when the caller has no SHA yet (fileCommitSha failed
// transiently) — verifiedComplete then stays honestly false, never true on an
// unpinned ref (see isPinnedCommitSha in dcsSources.ts).
async function fetchTsvMasterVerified(
  env: Env,
  repo: string,
  path: string,
  ref?: string,
): Promise<{ raw: string | null; verifiedComplete: boolean }> {
  // `ref` undefined falls through to fetchDcsMasterTextVerified's own default
  // ("master", never verified) — a plain JS default-parameter substitution,
  // not a branch worth writing out here.
  const { text, verified } = await fetchDcsMasterTextVerified(env, repo, path, ref);
  return { raw: text, verifiedComplete: verified };
}

// ── Truncated-fetch completeness gate ───────────────────────────────────────
// Does this fetched TSV body look truncated relative to what D1 already holds?
// Compares parsed incoming rows (valid-id only, same normalizer the apply path
// uses) against live (non-deleted) D1 rows for the book/resource. Returns true
// → caller treats the fetch as failed (no apply / no prune / no watermark).
async function tsvFetchLooksTruncated(
  env: Env,
  book: string,
  kind: TsvKind,
  raw: string,
): Promise<boolean> {
  const liveRow = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM ${kind}_rows WHERE book = ?1 AND deleted_at IS NULL`,
  )
    .bind(book)
    .first<{ n: number }>();
  const live = Number(liveRow?.n ?? 0);
  let incoming = 0;
  for (const r of parseTsv(raw).rows) if (parseTsvRow(r, kind)) incoming++;
  if (!isCatastrophicTsvShrink(live, incoming)) return false;
  console.error(
    "reimport: incoming TSV is a catastrophic shrink vs live D1 — treating as a truncated fetch (no apply/prune/watermark)",
    { book, kind, liveRows: live, incomingRows: incoming },
  );
  return true;
}

// Build (don't run) the pristine UPDATE for one TSV row, for env.DB.batch().
// version-CAS (`AND version = oldVersion`) + the pristine predicate keep the
// write safe: a row a translator edited between the read and the batch matches
// 0 rows (meta.changes 0 → caller counts skipped_edited; no clobber, no audit).
// updated_by stays NULL so future re-imports still see the row as overwritable.
// `resurrect` flips the deleted_at guard: a normal pristine UPDATE requires a
// LIVE row (deleted_at IS NULL); a resurrection requires a TOMBSTONE
// (deleted_at IS NOT NULL) and clears it in the SET. `reseedAi` (mutually
// exclusive with resurrect and reclaim) is the AI-only re-seed: it DROPS the
// `updated_by IS NULL` guard (the row is AI-owned) and sets `updated_by = NULL`
// to reclaim it to master-owned — safety now rests on the version-CAS + the
// retained deleted_at/trashed_at/preserve/hint re-assertions.
// `reclaim` (mutually exclusive with resurrect and reseedAi; issue #427, option
// 1) is the reissued-tombstone slot reclaim: like resurrect it requires a
// TOMBSTONE (deleted_at IS NOT NULL) and clears it, but UNLIKE every other mode
// it drops the trashed_at/preserve/hint re-assertion entirely (`pristine`
// collapses to just the deletedGuard) — those flags describe the OLD
// tombstoned row's protection state, and master's incoming row is a
// completely different logical entity moving into a slot the old row merely
// vacated, not a continuation of it, so re-asserting them would be checking
// the wrong row's history. For the SAME reason, a tn reclaim also explicitly
// CLEARS trashed_at/preserve/hint in the SET (`clearProtections` below), and
// EVERY kind's reclaim clears review_kind/review_reason (`clearReviewMeta`
// below) — rather than leaving whatever the tombstoned row happened to hold.
// Neither column is part of the pristine guard's WHERE for reclaim, so
// nothing else would ever reset them, and a human's "flag for review" intent
// for the OLD content must never silently apply to master's new content.
// (restored_from_version is cleared too, but by `clearRestored` below, which
// is unconditional — see its own comment: every mode this function builds
// replaces content, so the chip is stale on all of them, not reclaim alone.)
// It also drops the `updated_by IS NULL` guard (like reseedAi) and
// sets `updated_by = NULL`, starting master's row master-owned.
// version-CAS is the only guard reclaim keeps, and it is load-bearing: a
// concurrent write to the SAME tombstoned row between the read and this batch
// still fails the CAS and is caught by the caller (falls back to
// tombstone_blocked, never a silent drop). Bound-param positions are identical
// in all modes (the `= NULL` clauses carry no param), so the .bind() lists
// below are unchanged.
// `provenance` (issue #686): each of this function's four call sites states
// its own action (pristine → sync_merge; aiReseed/resurrect/reclaim →
// sync_reseed) and actor, appended to the END of the existing bind list at
// fresh, higher-numbered params — never renumbering the hand-counted params
// above — so the SET clause can reference them without disturbing any
// existing `?N`.
function buildTsvUpdateStmt(
  env: Env,
  book: string,
  kind: TsvKind,
  row: ParsedTsvRow,
  sortOrder: number,
  oldVersion: number,
  now: number,
  resurrect = false,
  reseedAi = false,
  reclaim = false,
  provenance: RowProvenance,
): D1PreparedStatement {
  const deletedGuard = resurrect || reclaim ? "deleted_at IS NOT NULL" : "deleted_at IS NULL";
  const ownerGuard = reseedAi || reclaim ? "" : "updated_by IS NULL AND ";
  const pristine = reclaim
    ? deletedGuard
    : kind === "tn"
      ? `${ownerGuard}${deletedGuard} AND trashed_at IS NULL AND preserve = 0 AND hint = 0`
      : `${ownerGuard}${deletedGuard}`;
  const clearDeleted = resurrect || reclaim ? "deleted_at = NULL, " : "";
  const clearOwner = reseedAi || reclaim ? "updated_by = NULL, " : "";
  // Reclaim ONLY (tn): master's row is starting a fresh life in this slot, the
  // same as a brand-new INSERT would (whose columns default to NULL/0 — see
  // tryInsertTsvRow, which never sets these three either). A tombstoned row's
  // trashed_at/preserve/hint describe intent a human set for the OLD content
  // (the trash queue, "protect from the AI sweep", "queue as an AI hint") —
  // carrying any of those forward onto master's unrelated new content would be
  // applying a human's decision to a row they never made it about. Every other
  // mode leaves these three columns alone (there's nothing to clear: the
  // pristine guard above already requires them clear before a normal
  // UPDATE/resurrect/reseed can proceed at all).
  const clearProtections = reclaim && kind === "tn" ? "trashed_at = NULL, preserve = 0, hint = 0, " : "";
  // Reclaim ONLY, both kinds below: review_kind/review_reason (the
  // flag-for-review markers — e.g. 'ref_moved', a keep_alignment_refused-style
  // note) describe the OLD tombstoned row, same rationale as clearProtections
  // above. Left uncleared, a human's stale "this needs review because X"
  // carries onto master's unrelated new content with no way to tell it's
  // wrong. Fresh-insert default is NULL (tryInsertTsvRow never sets it).
  const clearReviewMeta = reclaim ? "review_kind = NULL, review_reason = NULL, review_master_json = NULL, " : "";
  // EVERY mode this function builds (update, resurrect, reseedAi, reclaim)
  // replaces the row's content wholesale and bumps version — that's the
  // function's whole job — so restored_from_version (the "v{N} (restored)"
  // chip) is stale by construction whichever path got here: reclaim's OLD
  // tombstoned row and update/resurrect/reseedAi's freshly-overwritten
  // content both describe words that no longer match what the chip claims.
  // Previously cleared on the reclaim path only, leaving it stale on the
  // other three (issue #616) — the version-neutral sort_order-only reorder
  // write (issue #610) deliberately does NOT go through this function, so it
  // is unaffected: a reorder changes no content and must leave the chip alone.
  const clearRestored = "restored_from_version = NULL, ";
  const newVersion = oldVersion + 1;
  if (kind === "tn") {
    return env.DB.prepare(
      `UPDATE tn_rows
          SET ${clearDeleted}${clearOwner}${clearProtections}${clearReviewMeta}${clearRestored}ref_raw = ?1, chapter = ?2, verse = ?3, tags = ?4,
              support_reference = ?5, quote = ?6, occurrence = ?7, note = ?8,
              sort_order = ?9, version = ?10, updated_at = ?11, ${provenanceSet(15)}
        WHERE id = ?12 AND book = ?13 AND ${pristine} AND version = ?14`,
    ).bind(
      row.refRaw, row.chapter, row.verse, row.tags,
      row.support_reference ?? null, row.quote ?? null, row.occurrence, row.note ?? null,
      sortOrder, newVersion, now, row.id, book, oldVersion,
      ...provenanceValues(provenance),
    );
  }
  if (kind === "tq") {
    return env.DB.prepare(
      `UPDATE tq_rows
          SET ${clearDeleted}${clearOwner}${clearReviewMeta}${clearRestored}ref_raw = ?1, chapter = ?2, verse = ?3, tags = ?4,
              quote = ?5, occurrence = ?6, question = ?7, response = ?8,
              sort_order = ?9, version = ?10, updated_at = ?11, ${provenanceSet(15)}
        WHERE id = ?12 AND book = ?13 AND ${pristine} AND version = ?14`,
    ).bind(
      row.refRaw, row.chapter, row.verse, row.tags,
      row.quote ?? null, row.occurrence, row.question ?? null, row.response ?? null,
      sortOrder, newVersion, now, row.id, book, oldVersion,
      ...provenanceValues(provenance),
    );
  }
  return env.DB.prepare(
    `UPDATE twl_rows
        SET ${clearDeleted}${clearOwner}${clearReviewMeta}${clearRestored}ref_raw = ?1, chapter = ?2, verse = ?3, tags = ?4,
            orig_words = ?5, occurrence = ?6, tw_link = ?7,
            sort_order = ?8, version = ?9, updated_at = ?10, ${provenanceSet(14)}
      WHERE id = ?11 AND book = ?12 AND ${pristine} AND version = ?13`,
  ).bind(
    row.refRaw, row.chapter, row.verse, row.tags,
    row.orig_words ?? null, row.occurrence, row.tw_link ?? null,
    sortOrder, newVersion, now, row.id, book, oldVersion,
    ...provenanceValues(provenance),
  );
}

// edit_log INSERT as a statement, for batching alongside the writes it audits.
// Same columns as logEdit (which stays for the per-row insert path).
function logEditStmt(
  env: Env,
  kind: "tn" | "tq" | "twl" | "verse",
  rowKey: string,
  book: string,
  userId: number | null,
  prevVersion: number | null,
  newVersion: number,
  action: "create" | "update" | "restore",
  payload: unknown,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO edit_log
       (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, source)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
  ).bind(kind, rowKey, book, userId, prevVersion, newVersion, action, JSON.stringify(payload), REIMPORT_SOURCE);
}

// SQL-`changes()`-gated sibling of logEditStmt, for a write+log pair that MUST
// travel in the SAME env.DB.batch() call, immediately adjacent (write, then
// this). D1 batches are transactional but are NOT one INSERT — two separate
// batch() calls (write batch, then a JS-meta.changes-gated log batch) can
// commit the first and lose the second independently, leaving a write with no
// audit row. `changes()` reflects the immediately-preceding statement in the
// SAME batch, so this only inserts when that statement actually changed a
// row — never a phantom audit row for a write that lost its guard/CAS. Same
// pattern as applyVerseRows' pristine batch (PR #496 review fix, commit
// 9dad85d) — reused here for the reclaim batch (PR #506 review), which needs
// the same guarantee: a reclaim's audit row is also a history BOUNDARY
// (rowHistoryBoundary.ts) that must never land without the write it belongs
// to, or vice versa.
function gatedLogEditStmt(
  env: Env,
  kind: "tn" | "tq" | "twl" | "verse",
  rowKey: string,
  book: string,
  userId: number | null,
  prevVersion: number | null,
  newVersion: number,
  action: "create" | "update" | "restore" | "sync_clear_review",
  payload: unknown,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO edit_log
       (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, source)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
      WHERE changes() > 0`,
  ).bind(kind, rowKey, book, userId, prevVersion, newVersion, action, JSON.stringify(payload), REIMPORT_SOURCE);
}

// ── Verses (ULT / UST) ─────────────────────────────────────────────────────

async function reimportVersesForChapter(
  env: Env,
  book: string,
  chapter: number,
  rawUsfm: string,
  bibleVersion: "ULT" | "UST",
  userId: number | null,
  cutoff: MergeCutoff | null,
): Promise<ReimportCounts> {
  // broadcastLaneReopens: true — this is the user-triggered runReimport path
  // (POST /:book/reimport), where a human is watching this request. See
  // applyVerseRows's parameter doc.
  return applyVerseRows(
    env,
    book,
    bibleVersion,
    extractVersesForRange(rawUsfm, chapter, chapter),
    userId,
    cutoff,
    true,
  );
}

// FIX 9: source words for a target verse, unioned across a verse bridge
// (verseEnd) so a bridged adopted verse matches source words from every verse
// it spans — mirrors pipelineImport.ts's sourceWordsForRange, adapted to this
// module's `${chapter}:${verse}` string-keyed map.
function sourceWordsForVerseRange(
  map: Map<string, SourceWord[]>,
  chapter: number,
  verse: number,
  verseEnd: number | null,
): SourceWord[] {
  const end = verseEnd != null && verseEnd >= verse ? verseEnd : verse;
  if (end === verse) return map.get(`${chapter}:${verse}`) ?? [];
  const out: SourceWord[] = [];
  for (let v = verse; v <= end; v++) {
    const ws = map.get(`${chapter}:${v}`);
    if (ws) out.push(...ws);
  }
  return out;
}

// The verse-merge ancestor cutoff for one (book, resource):
// book_resource_syncs.master_confirmed_at, stamped ONLY on a positive
// measurement that master holds our rendered output. There are now TWO such
// measurements, and both are real GETs of master's bytes:
//   1. exportWorkflow.ts's stampMasterConfirmed — commitToDcs's pre-check found
//      master already byte-identical to tonight's render (isMasterConfirmed).
//   2. markOwnPublishConverged (this file) — a LATER sync hashed master's bytes
//      and got the git blob sha of the render we recorded at push time, so
//      master moved by the merge of our own `-be-` branch. Measurement (1) alone
//      is what caused the AMOS revert: it can only ever fire on a night we
//      pushed NOTHING, so every night the export actually pushed left the
//      watermark behind while master moved. See ownPublish.ts.
// This is still NOT "when we last pushed to a `-be-` branch": an unmerged branch
// push is routine here and is not proof master moved, and attributing against it
// was the root cause of the 1CH incident (see verseMerge.ts's header).
//
// `confirmedAt` NULL means "never positively
// confirmed" and callers MUST skip the merge entirely for that case — never
// treat "not yet confirmed" as "nothing changed" (identical in effect to a
// missing watermark row before this fix). Constant per (book, resource) for
// an entire reimport run, so callers read it ONCE per run/step rather than
// once per chapter — see the call sites in runReimport and
// reimportStagedChunk for where the hoisting lands.
//
// P1.3: also returns `editId` — 0050's master_confirmed_edit_id, the PRECISE
// edit_log id boundary of the confirmed render. When non-null the reconstruction
// folds `id <= editId` (immune to the 1-second `created_at` granularity that let
// a same-second-as-the-export-read edit fall out of the ancestor); when null
// (warm-up: an existing row confirmed before 0050, not yet re-stamped) the
// reconstruction falls back to `created_at < confirmedAt`, the pre-P1.3 behavior.
interface MergeCutoff {
  confirmedAt: number | null;
  editId: number | null;
  // #790: exact per-verse content parsed from the pushed render whose
  // read/edit boundary is identical to this confirmed boundary. Absent means
  // the artifact could not be proven/read; callers then keep keep_no_base.
  confirmedVerseBases?: Map<string, string> | null;
  /**
   * WHO moved master's file for this (book, resource) since the ancestor —
   * issue #540 item 1. Fetched once per pair per run at the only place that
   * already holds master's sha (planAndStageBookResources / runReimport's
   * own-publish loop, both via loadMasterLineage), then carried here so both
   * merges can ask the one question that decides a both-changed conflict.
   *
   * ABSENT (undefined) means nobody looked, which masterMayHoldHumanEdit reads
   * as "a human may have" — today's behavior. Never read this field directly;
   * pass it to that helper. See masterLineage.ts.
   */
  lineage?: MasterLineageSummary | null;
  /**
   * Issue #1005: our LAST pushed render, when it is newer than the confirmed
   * boundary above (the watermark lags it). Hash-verified against
   * pushed_blob_sha and tied to the PR recorded for that exact render. Used
   * ONLY to widen #788's "no app edit since export" condition — see
   * d1MatchesShippedUnconfirmedPublish. Absent/null means not proven.
   */
  unconfirmedPublish?: UnconfirmedPublishVerses | null;
}

// Issue #1005. `confirmedAt` / `editId` are the confirmed boundary this render
// was measured as NEWER than; a cutoff with a different boundary must ignore it.
interface UnconfirmedPublishVerses {
  confirmedAt: number | null;
  editId: number | null;
  prNumber: number;
  verses: Map<string, { contentJson: string; verseEnd: number | null }>;
}

// Issue #1005: the "no app edit since export" condition of #788's cosmetic
// adoption is bounded by master_confirmed_at, which can lag one publish behind:
// our newest render merged, and a human commit landed on top of it before any
// sync could positively confirm it. An app edit between the two publishes then
// reads as "unpublished" although master already holds it. This answers the
// condition's actual question — "does D1 hold anything master does not?" — from
// that newer publish instead, and only when ALL of these hold:
//   * the render is hash-verified and newer than this cutoff's boundary
//     (loadUnconfirmedPublishVerses);
//   * a COMPLETE lineage walk lists that render's own PR among its `ours`
//     commits, i.e. it demonstrably landed on master inside the window;
//   * D1's current verse equals that render's verse, byte-for-byte or through
//     the real export renderer (same grouping).
// Anything absent, stale or mismatched returns false: the existing
// merge_cosmetic_ignored path is the fail-closed default. This never replaces
// the watermark check; the caller consults it only when that check failed.
function d1MatchesShippedUnconfirmedPublish(
  book: string,
  bibleVersion: string,
  cutoff: MergeCutoff | null | undefined,
  ex: { content_json: string; verse_end?: number | null },
  v: VerseExtract,
): boolean {
  const pub = cutoff?.unconfirmedPublish;
  if (cutoff == null || pub == null) return false;
  if (pub.confirmedAt !== cutoff.confirmedAt || pub.editId !== cutoff.editId) return false;
  const lineage = cutoff.lineage;
  if (
    lineage == null ||
    lineage.incomplete !== false ||
    !Array.isArray(lineage.oursPrNumbers) ||
    !lineage.oursPrNumbers.includes(pub.prNumber)
  ) return false;
  const shipped = pub.verses.get(`${v.chapter}:${v.verse}`);
  if (shipped == null || (shipped.verseEnd ?? null) !== (ex.verse_end ?? null)) return false;
  if (shipped.contentJson === ex.content_json) return true;
  const ours = exportRenderForVerse(book, bibleVersion, v, ex.content_json);
  const published = exportRenderForVerse(book, bibleVersion, v, shipped.contentJson);
  return ours !== null && published !== null && ours === published;
}

// Issue #1005: loads our last pushed render's verses when it is a publish the
// merge boundary has not caught up to. Gated first on the lineage (no complete
// human-ref evidence, or our PR not among `ours`, means the widening can never
// fire, so nothing is read). The bytes must hash to pushed_blob_sha, exactly as
// the export's revert-report base requires (readVerifiedPushedRenderText).
async function loadUnconfirmedPublishVerses(
  env: Env,
  book: string,
  resource: Resource,
  lineage: MasterLineageSummary | null | undefined,
): Promise<UnconfirmedPublishVerses | null> {
  if (resource !== "ult" && resource !== "ust") return null;
  if (
    lineage == null ||
    lineage.incomplete !== false ||
    lineage.refsComplete !== true ||
    !Array.isArray(lineage.oursPrNumbers) ||
    lineage.oursPrNumbers.length === 0
  ) return null;
  try {
    const row = await env.DB.prepare(
      `SELECT master_confirmed_at, master_confirmed_edit_id, pushed_blob_sha, pushed_read_at,
              pushed_r2_key, pushed_pr_number, pushed_pr_read_at
         FROM book_resource_syncs WHERE book = ?1 AND resource = ?2`,
    )
      .bind(book, resource)
      .first<{
        master_confirmed_at: number | null;
        master_confirmed_edit_id: number | null;
        pushed_blob_sha: string | null;
        pushed_read_at: number | null;
        pushed_r2_key: string | null;
        pushed_pr_number: number | null;
        pushed_pr_read_at: number | null;
      }>();
    if (
      row == null ||
      row.master_confirmed_at == null ||
      row.pushed_blob_sha == null ||
      row.pushed_read_at == null ||
      row.pushed_read_at <= row.master_confirmed_at ||
      // The PR on the row counts only when it belongs to THIS render (same
      // pairing rule as accountOwnPublishDecline).
      row.pushed_pr_number == null ||
      row.pushed_pr_read_at !== row.pushed_read_at ||
      !lineage.oursPrNumbers.includes(row.pushed_pr_number)
    ) return null;
    const raw = await readVerifiedPushedRenderText(env, book, resource, row.pushed_r2_key, row.pushed_blob_sha);
    if (raw == null) return null;
    const verses = new Map<string, { contentJson: string; verseEnd: number | null }>();
    for (const verse of extractVersesForRange(raw, 0, 999)) {
      verses.set(`${verse.chapter}:${verse.verse}`, { contentJson: verse.contentJson, verseEnd: verse.verseEnd ?? null });
    }
    if (verses.size === 0) return null;
    return {
      confirmedAt: row.master_confirmed_at,
      editId: row.master_confirmed_edit_id,
      prNumber: row.pushed_pr_number,
      verses,
    };
  } catch (e) {
    console.error("reimport: unconfirmed-publish render unavailable — #1005 widening disabled for this run", {
      book,
      resource,
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}

// Issue #1005 staging form: Maps do not survive JSON, so the nightly path stages
// this as plain objects beside #790's confirmed bases and revives it per chunk.
function serializeUnconfirmedPublish(p: UnconfirmedPublishVerses): unknown {
  return { confirmedAt: p.confirmedAt, editId: p.editId, prNumber: p.prNumber, verses: Object.fromEntries(p.verses) };
}

function reviveUnconfirmedPublish(raw: unknown): UnconfirmedPublishVerses | null {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const p = raw as { confirmedAt?: unknown; editId?: unknown; prNumber?: unknown; verses?: unknown };
  if (typeof p.confirmedAt !== "number" && p.confirmedAt !== null) return null;
  if (typeof p.editId !== "number" && p.editId !== null) return null;
  if (typeof p.prNumber !== "number" || !Number.isSafeInteger(p.prNumber) || p.prNumber <= 0) return null;
  if (p.verses == null || typeof p.verses !== "object" || Array.isArray(p.verses)) return null;
  const verses = new Map<string, { contentJson: string; verseEnd: number | null }>();
  for (const [key, value] of Object.entries(p.verses as Record<string, unknown>)) {
    if (value == null || typeof value !== "object") continue;
    const { contentJson, verseEnd } = value as { contentJson?: unknown; verseEnd?: unknown };
    if (typeof contentJson !== "string") continue;
    if (typeof verseEnd !== "number" && verseEnd !== null) continue;
    verses.set(key, { contentJson, verseEnd });
  }
  return verses.size > 0
    ? { confirmedAt: p.confirmedAt as number | null, editId: p.editId as number | null, prNumber: p.prNumber, verses }
    : null;
}

// Issue #788: stableKey intentionally treats whitespace-only content changes as
// converged, which is the right default for render/reparse churn. There is one
// narrow exception: a complete lineage walk can positively prove that a human
// Door43 commit touched this exact verse (or one verse covered by its bridge).
// Only then may we preserve the human's exact master bytes instead of exporting
// D1's cosmetic form back over them. Every absent, old, incomplete, malformed,
// or non-matching evidence shape returns false: the ordinary
// merge_cosmetic_ignored path is the fail-closed default.
function hasCompleteHumanRefEvidenceForVerse(
  lineage: MasterLineageSummary | null | undefined,
  chapter: number,
  verse: number,
  verseEnd: number | null | undefined,
): boolean {
  // The shared helper validates the ENTIRE ref set, not just the matching
  // entry. One malformed ref means the evidence is incomplete and cannot
  // authorize an overwrite.
  return completeHumanRefEvidenceTouches(lineage, chapter, verse, verseEnd);
}

async function readPushedBlobText(env: Env, repo: string, sha: string): Promise<string | null> {
  // Gitea's git-blob endpoint requires the full object id. Refuse abbreviated
  // or malformed values rather than letting a provider resolve a different
  // object than the one recordPushedRender measured.
  if (!/^[0-9a-f]{40}$/i.test(sha)) return null;
  try {
    const base = (env.DCS_BASE_URL ?? "https://git.door43.org").replace(/\/$/, "");
    const response = await fetch(
      `${base}/api/v1/repos/unfoldingWord/${encodeURIComponent(repo)}/git/blobs/${sha}`,
      env.DCS_SERVICE_TOKEN ? { headers: { Authorization: `token ${env.DCS_SERVICE_TOKEN}` } } : undefined,
    );
    if (!response.ok) return null;
    const body = await response.json<{ content?: string; encoding?: string }>();
    if (body.encoding !== "base64" || typeof body.content !== "string") return null;
    const binary = atob(body.content.replace(/\s/g, ""));
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8").decode(bytes);
  } catch {
    return null;
  }
}

// The exact bytes of the render book_resource_syncs says we last pushed: the
// R2 copy (#790) first, Door43's blob by sha when that key is missing. Also
// the base for the export-revert report's three-way diff (#870). null when
// neither is readable; callers fail open on that.
export async function readPushedRenderText(
  env: Env,
  book: string,
  resource: Resource,
  r2Key: string | null,
  blobSha: string | null,
): Promise<string | null> {
  let raw = r2Key ? await readStaged(env, r2Key) : null;
  if (raw == null && blobSha) {
    const file = dcsResourceFile(book, resource);
    raw = file ? await readPushedBlobText(env, file.repo, blobSha) : null;
  }
  return raw;
}

// readPushedRenderText, but only bytes that hash to `blobSha`. The R2 key is
// per-instance and a step.do retry can rewrite it after recordPushedRender
// stored the sha, so the key alone does not prove it holds the render the sha
// describes; on a mismatch Door43 still serves the exact blob by sha. null
// when neither source yields the measured bytes. Shared by the export's
// revert-report base (#870) and the #1005 cosmetic-adoption widening.
export async function readVerifiedPushedRenderText(
  env: Env,
  book: string,
  resource: Resource,
  r2Key: string | null,
  blobSha: string | null,
): Promise<string | null> {
  if (blobSha == null) return null;
  const raw = await readPushedRenderText(env, book, resource, r2Key, blobSha);
  if (raw != null && (await gitBlobShaOrNull(raw)) === blobSha) return raw;
  if (raw != null && r2Key != null) {
    console.warn(`R2 last-publish render for ${book} ${resource} does not hash to pushed_blob_sha; trying Door43`);
    const fromDcs = await readPushedRenderText(env, book, resource, null, blobSha);
    if (fromDcs != null && (await gitBlobShaOrNull(fromDcs)) === blobSha) return fromDcs;
  }
  return null;
}

async function confirmedVerseBases(
  env: Env,
  book: string,
  resource: "ult" | "ust",
  row: {
    master_confirmed_at: number | null;
    master_confirmed_edit_id: number | null;
    pushed_blob_sha: string | null;
    pushed_read_at: number | null;
    pushed_edit_id: number | null;
    pushed_r2_key: string | null;
  },
): Promise<Map<string, string> | null> {
  if (
    row.master_confirmed_at == null ||
    row.pushed_read_at !== row.master_confirmed_at ||
    row.pushed_edit_id !== row.master_confirmed_edit_id ||
    row.pushed_blob_sha == null
  ) return null;

  const raw = await readPushedRenderText(env, book, resource, row.pushed_r2_key, row.pushed_blob_sha);
  if (raw == null) return null;
  try {
    const bases = new Map<string, string>();
    for (const verse of extractVersesForRange(raw, 0, 999)) {
      bases.set(`${verse.chapter}:${verse.verse}`, verse.contentJson);
    }
    return bases.size > 0 ? bases : null;
  } catch {
    return null;
  }
}

async function getMasterConfirmedAt(
  env: Env,
  book: string,
  resource: string,
  includeConfirmedVerseBases: boolean = false,
): Promise<MergeCutoff> {
  try {
    const row = await env.DB.prepare(
      `SELECT master_confirmed_at, master_confirmed_edit_id, pushed_blob_sha, pushed_read_at,
              pushed_edit_id, pushed_r2_key
         FROM book_resource_syncs WHERE book = ?1 AND resource = ?2`,
    )
      .bind(book, resource)
      .first<{
        master_confirmed_at: number | null;
        master_confirmed_edit_id: number | null;
        pushed_blob_sha: string | null;
        pushed_read_at: number | null;
        pushed_edit_id: number | null;
        pushed_r2_key: string | null;
      }>();
    const cutoff: MergeCutoff = {
      confirmedAt: row?.master_confirmed_at ?? null,
      editId: row?.master_confirmed_edit_id ?? null,
    };
    if (includeConfirmedVerseBases && row && (resource === "ult" || resource === "ust")) {
      cutoff.confirmedVerseBases = await confirmedVerseBases(env, book, resource, row);
    }
    return cutoff;
  } catch (e) {
    // 0064 may lag the Worker during a deploy. Preserve 0050's precise edit-id
    // boundary and disable only the confirmed-render fallback until the new
    // column lands; dropping straight to timestamps would unnecessarily reopen
    // the same-second attribution hole 0050 closed.
    console.error("reimport: pushed_r2_key read failed (migration 0064 unapplied?) — confirmed-render fallback disabled", {
      book,
      resource,
      error: e instanceof Error ? e.message : String(e),
    });
    try {
      const row = await env.DB.prepare(
        `SELECT master_confirmed_at, master_confirmed_edit_id
           FROM book_resource_syncs WHERE book = ?1 AND resource = ?2`,
      )
        .bind(book, resource)
        .first<{ master_confirmed_at: number | null; master_confirmed_edit_id: number | null }>();
      return {
        confirmedAt: row?.master_confirmed_at ?? null,
        editId: row?.master_confirmed_edit_id ?? null,
      };
    } catch (e2) {
      // 0050 itself has not landed: retain the older timestamp-only fallback.
      console.error("reimport: master_confirmed_edit_id read failed (migration 0050 unapplied?) — merge boundary degraded to the second-granularity timestamp", {
        book,
        resource,
        error: e2 instanceof Error ? e2.message : String(e2),
      });
      const row = await env.DB.prepare(
        `SELECT master_confirmed_at FROM book_resource_syncs WHERE book = ?1 AND resource = ?2`,
      )
        .bind(book, resource)
        .first<{ master_confirmed_at: number | null }>();
      return { confirmedAt: row?.master_confirmed_at ?? null, editId: null };
    }
  }
}

export const getMasterConfirmedAtForTest = (
  env: Env,
  book: string,
  resource: string,
  includeConfirmedVerseBases: boolean = false,
): Promise<MergeCutoff> => getMasterConfirmedAt(env, book, resource, includeConfirmedVerseBases);

// Who moved master's file for this (book, resource) since the merge's ancestor
// (#540 item 1). One Gitea call per page, default budget 5 pages (~250 commits)
// — and only ever called where master's sha has ALREADY been observed to move,
// which is the same condition that gates the file fetch itself, so a quiet
// resource costs nothing.
//
// BOUNDED BY `master_confirmed_at`, NOT BY `source_sha`. Those are different
// points in master's history and they drift apart by design: recordResourceSync
// advances source_sha at the end of any successful reimport, while
// master_confirmed_at moves only on a positive measurement that master holds our
// render — so source_sha is routinely NEWER. A sha-bounded walk skips every
// commit between the two, and a human commit hiding in that gap, reported as "no
// human found", is the one answer that unblocks an overwrite. The bound has to be
// the same point the merge attributes CONTENT against, which is the watermark.
// (See dcsSources.ts's "WHICH BOUNDARY" note. The first version of this wiring
// passed source_sha and was wrong for exactly this reason.)
//
// Returns null when there is nothing to ask about: no resource file, or no
// watermark — and with no watermark both merges are inert anyway, so there is no
// decision for a lineage to inform. Every other failure comes back as a summary
// flagged `incomplete`, which masterMayHoldHumanEdit treats exactly like a found
// human commit: a fetch that fell over must never read as "no human touched this".
// Per-run side effects of one lineage walk, reported through an out-param (see
// `stats` below). `lineageConfirmed` (#1048) is set only when #658's stamp
// (markLineageConfirmedConverged) landed during this walk, carrying the render
// boundary it stamped.
type LineageStats = {
  noBaseCleared: number;
  lineageConfirmed?: { readAt: number; editId: number | null };
};

async function loadMasterLineage(
  env: Env,
  book: string,
  resource: Resource,
  confirmedAt: number | null,
  confirmedEditId: number | null = null,
  // #653: out-param for the merge_no_base flags this run's walk retired. The
  // clear happens here (this is the one place per (book, resource) per run that
  // holds a walk), but it has to be REPORTED through the same ReimportCounts
  // every other outcome travels in, and this function's return value is a
  // lineage summary that is persisted and serialized into Workflow steps —
  // carrying a per-run side-effect count on it would leak into both.
  stats?: LineageStats,
  // Non-null when own-publish recognition declined tonight with `content_differs`
  // for this pair: the sync state that comparison ran against. The walk fetched
  // here is the evidence that attributes the decline (accountOwnPublishDecline),
  // so it is judged here rather than paying a second Gitea fetch for it.
  ownDecline: ResourceSyncState | null = null,
  observedAt = Date.now(),
  // #1058: the master commit the caller's file was fetched at, so #658's stamp
  // is only accepted for a merge that file can contain. See
  // accountOwnPublishDecline's `pinnedSha`.
  pinnedSha?: string | null,
): Promise<MasterLineageSummary | null> {
  const file = dcsResourceFile(book, resource);
  if (!file) return null;
  if (confirmedAt == null) {
    // No watermark, so no lineage to compute — but the decline still has to be
    // accounted for, on its own walk. A pair whose very first merge is being
    // rewritten never GETS a watermark (recognition never fires), so gating the
    // detector on one would leave it blind for exactly the pairs it exists for
    // (cold review F3 / Codex P1 on this change).
    if (ownDecline) await accountOwnPublishDecline(env, book, resource, file, null, ownDecline, observedAt, stats, pinnedSha);
    return null;
  }
  // Prefer the repo-scoped ledger when it can prove a current, gap-free,
  // complete window. The live path below remains the fallback: old ledger
  // rows, a stale poll tip, a gap, or any malformed/capped file list must not
  // become a false "no human" answer. The repo-head probe is necessary because
  // this resource's file head can be older than a human edit to another file in
  // the same tracked repo.
  try {
    const repoHead = await repoHeadCommitSha(env, file.repo);
    const ledger = await readLedgerMasterLineage(env.DB, file.repo, file.path, confirmedAt, repoHead);
    if (ledger.usable && ledger.lineage) {
      const classified = ledger.lineage.commits;
      const ledgerPage: MasterCommitPage = {
        commits: classified,
        incomplete: false,
        incompleteReason: "",
      };
      if (ownDecline) {
        await accountOwnPublishDecline(env, book, resource, file, ledgerPage, ownDecline, observedAt, stats, pinnedSha, ledger.repoParents);
      }
      const humans = classified.filter((c) => c.kind === "human");
      let humanRefs: HumanRefEvidence | null = null;
      if (humans.length > 0 && humans.length <= LINEAGE_REFINE_MAX_HUMAN_COMMITS) {
        // #1348: our export commits in the window, so a Door43 merge over one
        // is not credited with the export's own verses. #1351: the window
        // bound lets a merge whose export is only an ancestor of its second
        // parent be proven so, with one listing per parent.
        const oursShas = classified.filter((c) => c.kind === "ours").map((c) => c.sha);
        humanRefs = await fetchHumanTouchedRefs(env, file.repo, file.path, humans, oursShas, { sinceTime: confirmedAt });
      }
      const summary = compactLineage(summarizeLineage(classified, {
        incomplete: false,
        incompleteReason: "",
        humanRefs,
      }));
      console.log("reimport master lineage", {
        book,
        resource,
        source: "ledger",
        confirmedAt,
        mayHoldHumanEdit: summary.mayHoldHumanEdit,
        ...summary.counts,
        incomplete: summary.incomplete,
        incompleteReason: summary.incompleteReason,
        humanShas: summary.humanShas,
        refsComplete: summary.refsComplete,
        refCount: summary.humanRefs?.length ?? 0,
      });
      const asOfSha = classified[0]?.sha ?? null;
      await persistMasterLineage(env, book, resource, summary, asOfSha, confirmedEditId, confirmedAt);
      if (resource === "tn" || resource === "tq" || resource === "twl") {
        const cleared = await clearResolvedMergeNoBase(
          env,
          book,
          resource,
          confirmedAt,
          ledgerPage,
          file,
          asOfSha,
          null,
          repoHead,
        );
        if (stats) stats.noBaseCleared += cleared;
      }
      return summary;
    }
    console.log("reimport master lineage ledger unavailable; using live walk", {
      book,
      resource,
      reason: ledger.reason,
    });
  } catch (error) {
    // A ledger migration/read failure must never disable the established live
    // attribution path. This is deliberately fail-closed for ledger use, not
    // fail-open for the merge decision.
    console.warn("reimport master lineage ledger read failed; using live walk", {
      book,
      resource,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  const page = await listMasterCommitsSince(env, file.repo, file.path, null, { sinceTime: confirmedAt });
  if (ownDecline) await accountOwnPublishDecline(env, book, resource, file, page, ownDecline, observedAt, stats, pinnedSha);
  const commits = page.commits.map(classifyMasterCommit);
  // #557: narrow "a human touched this file" to "a human touched THIS verse",
  // but only where it is affordable and only where the file-level answer is
  // actually in play. Skipped when the walk itself was incomplete (that already
  // protects master, and nothing measured here can un-protect it), when no
  // human commit is in the window (there is nothing to narrow), and when there
  // are more human commits than LINEAGE_REFINE_MAX_HUMAN_COMMITS is willing to
  // pay two subrequests each for. Every skip and every failure leaves the
  // file-level answer standing.
  const humans = commits.filter((c) => c.kind === "human");
  let humanRefs: HumanRefEvidence | null = null;
  if (!page.incomplete && humans.length > 0 && humans.length <= LINEAGE_REFINE_MAX_HUMAN_COMMITS) {
    // #1348: see the ledger branch above.
    const oursShas = commits.filter((c) => c.kind === "ours").map((c) => c.sha);
    humanRefs = await fetchHumanTouchedRefs(env, file.repo, file.path, humans, oursShas, { sinceTime: confirmedAt });
  }
  const lineage = summarizeLineage(commits, {
    incomplete: page.incomplete,
    incompleteReason: page.incompleteReason,
    humanRefs,
  });
  const summary = compactLineage(lineage);
  // Logged for every pair that fetched one, not just the ones that changed a
  // decision: "the merge kept D1 because only the pipeline moved master" is a
  // claim, and this is the measurement behind it.
  console.log("reimport master lineage", {
    book,
    resource,
    confirmedAt,
    mayHoldHumanEdit: summary.mayHoldHumanEdit,
    ...summary.counts,
    incomplete: summary.incomplete,
    incompleteReason: summary.incompleteReason,
    humanShas: summary.humanShas,
    // #684: the identity behind those shas, so a nightly tail shows WHO moved
    // master and not only that somebody did.
    humanCommits: summary.humanCommits,
    // #557. `refsComplete: false` is not a failure to report as one — it is the
    // file-level answer standing, which is what shipped before. `refsReason`
    // names which of the two it is. The refs themselves are truncated here (the
    // count is authoritative, and the whole set is persisted below) so a nightly
    // tail stays readable.
    refsComplete: summary.refsComplete,
    refsReason: summary.refsReason,
    refCount: summary.humanRefs?.length ?? 0,
    humanRefs: summary.humanRefs?.slice(0, 12),
  });
  // page.commits is newest-first (see listMasterCommitsSince) — its first
  // entry is the far end of the walk, i.e. the master commit this summary was
  // computed as of. Empty when nothing on master moved this file since the
  // watermark; null is honest there rather than a stale prior sha.
  const asOfSha = page.commits[0]?.sha ?? null;
  await persistMasterLineage(env, book, resource, summary, asOfSha, confirmedEditId, confirmedAt);
  // #653: this walk is also the evidence that RETIRES merge_no_base flags an
  // earlier run raised for want of one. Only for the TSV kinds (the verse side
  // has no such row flag), and only while such flags exist.
  if (resource === "tn" || resource === "tq" || resource === "twl") {
    const cleared = await clearResolvedMergeNoBase(env, book, resource, confirmedAt, page, file, asOfSha);
    if (stats) stats.noBaseCleared += cleared;
  }
  return summary;
}

// How far back a clearing walk is willing to reach. `flag_since` is frozen at
// the mint while master_confirmed_at keeps advancing, so an UNCLEARABLE flag's
// window widens by a day every day — and a widening walk is one that eventually
// outgrows listMasterCommitsSince's page budget, becomes permanently
// `page_cap`, and pays five Gitea fetches a night forever for an answer it can
// never reach. The nightly has already died once on Cloudflare's ~1000
// subrequest cap. Past this bound the flag is left to the dismiss path instead:
// 30 days is comfortably longer than any observed mint-to-clear gap (the prod
// backlog's oldest is ~5 days) and well inside 250 commits for these files.
const NO_BASE_CLEAR_MAX_WINDOW_SECONDS = 30 * 24 * 3600;

// How far BEFORE `master_lineage_computed_at` a tier-2 walk starts, to cover the
// seam between the stored walk's fetch and the persist that stamped that
// timestamp. See NoBaseFallbackWindow's "THE SECONDS-WIDE SEAM": widening a walk
// can only push toward refusal, so a generous day costs at most an extra page.
const NO_BASE_TIER2_SLACK_SECONDS = 86400;

// WHERE A PRE-#653 FLAG'S WINDOW COMES FROM (#683), and why it is not
// `updated_at`.
//
// A flag minted before migration 0057 has review_master_json NULL — no
// `flag_since`, so the clear above counts it `skippedNoWindow` forever. In prod
// on 2026-09-01 that was 12 flags (tn AMO ×7, tq AMO ×2, tq ECC ×3) the system
// itself holds the evidence to exonerate, and no human had dismissed.
//
// The obvious-looking source is the row's own `updated_at`, and it is WRONG in
// the one direction that matters. The mint is guarded on `cur.review_kind ==
// null`, so a flag is written once — but rows.ts's NON-VERSIONING fast paths
// (reorder drag `SET sort_order = ?1, updated_at = ?2`, rows.ts:815; the
// preserve/hint bit toggles, rows.ts:1244; the trash toggles, rows.ts:1317 and
// :1338) move `updated_at` and deliberately leave review_kind standing. So
// `updated_at >= mint`, never `==`, and a window that starts at `updated_at`
// can start AFTER the human commit the flag is about — reporting "no human
// found" over a range that never contained it. That is the one answer that
// retires a true warning, so this path does not use `updated_at` at all.
//
// It uses the evidence the mint run itself persisted for the (book, resource)
// pair (migrations 0054 + 0058, written by persistMasterLineage):
//
//   windowStart = master_lineage_confirmed_at — the watermark THAT walk was
//                 bounded by, i.e. the same `flag_since` a post-#653 mint would
//                 have written into the snapshot.
//   computedAt  = master_lineage_computed_at — when that walk ran.
//
// The safety argument is one inequality, and it is STRICT. persistMasterLineage
// is last-run-wins, so `computedAt` is the LATEST lineage this pair has. If
// `computedAt < mintAt` then no lineage was computed after the mint, so the
// persisted watermark is the one that was in effect at the mint (the mint run
// walks, persists, and then merges — bookReimport.ts:3737 before :3742), and a
// walk from it covers the flag's whole claim. If `computedAt >= mintAt` the pair
// may have been re-walked since and that evidence is gone: the watermark may
// have advanced past the flag's own, so the derivation is REFUSED and the flag
// keeps the dismiss path.
//
// EQUALITY IS A REFUSAL (Codex P1). Both timestamps are unix SECONDS, so
// `computedAt == mintAt` is ambiguous: it is equally consistent with the mint
// run's own walk (persisted a fraction of a second before the merge wrote the
// flag) and with a LATER run that re-walked inside the same second the mint
// landed in. Only the second reading is unsafe, and nothing at this resolution
// can tell them apart — so the ambiguous case is refused. It costs nothing
// real: the whole measured backlog clears the bar with 10, 10 and 2 seconds of
// margin (AMO tn 1787981649 vs 1787981661, AMO tq 1787981651 vs 1787981661,
// ECC tq 1787463089 vs 1787463091). That is why this is the sweep's tool and not the visited
// path's — a run that just walked has already overwritten `computedAt` with
// `now`, and correctly gets no fallback window.
//
// `mintAt` therefore has to be immutable, which rules `updated_at` out a second
// time. It comes from edit_log: the mint writes an `action = 'update'` row whose
// payload is the merge write object verbatim, containing
// `"review_kind":"merge_no_base"` (logEditStmt at bookReimport.ts:2668). MIN()
// over those rows is used, so a row that was minted, cleared and re-minted
// resolves to the FIRST mint — an earlier bound, i.e. a longer walk, which can
// only make clearing harder. A flag whose mint log is absent (the log goes in a
// second batch, so a lost log batch is possible; editLogSweep.ts also deletes
// tq/twl `update` rows past 180 days, though never tn ones since #1057) gets NO
// window and is skipped, exactly as today.
//
// Every other guard is untouched and still applies to the derived window: the
// 30-day bound (measured on the watermark, same as `flag_since`), a COMPLETE
// walk required, zero human commits required, and the blocked-sha memo.
//
// TWO EVIDENCE TIERS, because the first one is empty for the flags this was
// built for. Measured read-only in prod after the above shipped: all three
// backlog pairs (AMO tn, AMO tq, ECC tq) have master_lineage_confirmed_at NULL.
// Migration 0058 added that column on 2026-08-31 and it only fills on a run
// AFTER that deploy — and these pairs are in the backlog precisely because no
// run has visited them since. So `confirmed_at` can never arrive for them, and
// a derivation that needs it drains nothing.
//
//   TIER 1 `confirmed_at` — windowStart = master_lineage_confirmed_at, the
//     watermark the mint run's walk was bounded by. Strongest: it is literally
//     the `flag_since` a post-#653 mint would have recorded.
//
//   TIER 2 `computed_at_clean` — confirmed_at NULL, so use
//     master_lineage_computed_at (0054, present since well before the backlog)
//     — but ONLY when the pair's stored verdict is clean on all three fields:
//     `incomplete === false && hasHumanCommit === false && mayHoldHumanEdit ===
//     false`. Anything else (a missing field, an unparseable summary, an
//     incomplete walk, a human commit, or "nobody looked") refuses the tier.
//
// WHY TIER 2 COVERS THE FLAG'S CLAIM. `computed_at` is NOT a watermark, so on
// its own it is exactly the too-late start this whole comment warns about — the
// flag's claim reaches back to the mint run's watermark, which is older. What
// closes that older half is the STORED VERDICT: the same
// `computedAt < mintAt` inequality that admits tier 1 proves (with
// last-run-wins persistence) that the stored verdict IS the mint run's own
// measurement, and that measurement was a COMPLETE walk over
// [its watermark → computed_at] that found zero human commits. So the older
// half of the range is already covered by evidence, recorded at the time, by
// the very run that raised the flag. The clear's own fresh walk then covers
// [computed_at → now] under the identical complete-and-human-free requirement.
// The union of the two spans the flag's whole claim with a measurement at every
// point, which is the only thing that has ever justified a clear here.
//
// The stored verdict ALONE is not sufficient and is never used that way:
// commits landing in the seconds between `computed_at` and the mint (the prod
// gap is 10, 10 and 2 seconds), and everything since, are ruled out only by the
// fresh walk. Tier 2 shortens the fresh walk; it does not replace it.
//
// THE SECONDS-WIDE SEAM, and the slack that closes it. The two halves do not
// actually meet at a point: the stored walk's evidence ends at its FETCH, while
// `computed_at` is stamped later at persist — after summarizeLineage and, when
// it runs, fetchHumanTouchedRefs' extra round-trips. A commit whose author date
// falls in that seam is behind the fresh walk's start and ahead of the stored
// walk's end, so neither would see it. So the tier-2 walk starts a whole day
// EARLIER than `computed_at` (NO_BASE_TIER2_SLACK_SECONDS). Widening a walk can
// only ever push toward refusal — re-seeing commits the stored walk already
// measured costs at most one more page and can add a human commit, never remove
// one — so the slack is free in the only direction that matters. A day also
// absorbs modest author-date backdating.
//
// A SHARED LIMIT, NOT THIS TIER'S — CLOSED FOR THE LEDGER, NOT THE LIVE WALK. Every
// date-bounded walk here (listMasterCommitsSince's sinceTime) compares
// COMMITTER date, not author date (see that function's own comment), which
// already closes the rebase/cherry-pick class of backdating: those move the
// committer date to landing time even though the author date stays old. The
// walk below (whichever tier supplied `windowStart`) now also tries the
// dcs_commits ledger first — the same pattern loadMasterLineage (above)
// already uses for the mint gate — which buys the same committer-date answer
// from a store PROVEN gap-free by sha-continuity polling, without a live
// Gitea round trip and its failure modes (timeouts, page caps). A PLAIN late
// push, where the commit is locally authored AND committed days before it
// reaches Door43 so neither timestamp ever moves, can be seen only through
// the ledger: readLedgerMasterLineage also admits a row whose `seen_at` is
// after the window start (#691). seen_at is the poll that recorded the row,
// so it is an upper bound on arrival: a poll's lag (or an outage) can add a
// row that landed just before the window. A backfilled row's seen_at is
// capped at its own commit date (dcsCommitBackfill.ts), so a commit pushed
// late into a gap's hole can be missed as a late push. The
// live-walk fallback (ledger unusable: stale tip, open gap, no coverage
// floor) cannot see a plain late push at all, because Gitea exposes no push
// time.
interface NoBaseFallbackWindow {
  /** Where the walk must start: see the tier notes above. */
  windowStart: number;
  /** book_resource_syncs.master_lineage_computed_at for this pair. */
  computedAt: number;
  /** Which tier supplied `windowStart` — carried into the audit evidence. */
  tier: "confirmed_at" | "computed_at_clean";
}

// Is a pair's PERSISTED lineage verdict clean on every axis? Only an explicit
// `false` on all three counts as clean — the same fail-safe shape
// masterMayHoldHumanEdit enforces for the live summary, restated here because
// this reads a JSON blob out of D1 where a field can simply be missing (an
// older summary shape, a truncated write) and `!undefined` would read as
// "measured false". Nobody-looked, could-not-read and found-a-human all refuse.
function persistedLineageVerdictIsClean(json: string | null): boolean {
  if (!json) return false;
  try {
    const p = JSON.parse(json);
    if (!p || typeof p !== "object" || Array.isArray(p)) return false;
    const s = p as Record<string, unknown>;
    return s.incomplete === false && s.hasHumanCommit === false && s.mayHoldHumanEdit === false;
  } catch {
    return false;
  }
}

// The immutable mint time for each of `ids`, from the mint's own edit_log row.
// See NoBaseFallbackWindow's note for why this and not `updated_at`. Indexed by
// `edit_log_row_by_book (kind, book, row_key)` (migration 0017), one seek per
// id, chunked at MINT_LOOKUP_BATCH to stay under D1's 100-bound-param cap
// (kind + book + one param per id). Never throws: a failure here must
// leave the rest of the clear (post-#653 flags included) running, and an empty
// map degrades to exactly today's `skippedNoWindow`.
async function mintTimesFromEditLog(
  env: Env,
  kind: TsvKind,
  book: string,
  ids: string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  try {
    for (let i = 0; i < ids.length; i += MINT_LOOKUP_BATCH) {
      const slice = ids.slice(i, i + MINT_LOOKUP_BATCH);
      const ph = slice.map((_, j) => `?${j + 3}`).join(",");
      const rs = await env.DB.prepare(
        `SELECT row_key, MIN(created_at) AS mint_at FROM edit_log
          WHERE kind = ?1 AND book = ?2 AND row_key IN (${ph})
            AND action = 'update'
            AND payload_json LIKE '%"review_kind":"merge_no_base"%'
          GROUP BY row_key`,
      )
        .bind(kind, book, ...slice)
        .all<{ row_key: string; mint_at: number | null }>();
      for (const r of rs.results) {
        if (typeof r.mint_at === "number" && Number.isFinite(r.mint_at)) out.set(String(r.row_key), r.mint_at);
      }
    }
  } catch (e) {
    console.error("reimport merge_no_base clear: mint-time lookup failed", {
      book,
      kind,
      error: e instanceof Error ? e.message : String(e),
    });
    return new Map();
  }
  return out;
}

// Ids per mint-lookup statement. D1 caps a statement at 100 BOUND PARAMS and
// this one binds kind + book + one per id, so the ceiling is 98 — and the repo
// convention for batched D1 statements here is 90 (see WRITE_BATCH). Over the
// cap the statement throws, mintTimesFromEditLog returns an empty map, and the
// whole pair silently loses its derivation — which is exactly what 100 did
// (Codex F2).
const MINT_LOOKUP_BATCH = 90;

// Retire the merge_no_base flags on a (book, kind) that the commit history now
// disproves (#653).
//
// A merge_no_base flag claims exactly one thing: "a human Door43 edit to this
// row could not be ruled out". It is set once and then has no way to clear
// except a human editing the row — so 79 of them were still standing in prod on
// 2026-08-30 over rows nobody needs to look at, on files whose complete Door43
// history since the flags were raised holds nothing but our own exports and
// bp-assistant pushes. That is the claim being MEASURED false, so the flags go.
//
// THE WINDOW IS THE WHOLE SAFETY ARGUMENT, and it is not derivable from the
// row. A flag raised on run R is about master's history since R's own watermark
// (master_confirmed_at at that moment), so a walk that starts later than that
// watermark can report "no human commit" while the human commit sits just
// behind its start. The row's `updated_at` is no help and is actively
// misleading: the non-versioning fast paths in rows.ts (a reorder drag, a
// preserve/hint/trash toggle) move it and deliberately leave review_kind
// standing, so a flag from June can carry an August timestamp. So the window is
// taken from the flag itself — `flag_since` in review_master_json, written at
// the mint (masterReviewSnapshot) — and a flag that does not carry one is NOT
// cleared. That deliberately excludes every flag minted before this shipped,
// including the 79: an absent measurement may not be laundered into a clean
// one, and those have the dismiss path instead.
//
// The rest is the same fail-safe as everywhere else here: an INCOMPLETE walk
// clears nothing ("we could not read the history" is not "no human touched
// it"), and one human commit in the window clears nothing. Asked at FILE level,
// not per row — the per-ref narrowing (#557/#607) exists to let master win a
// conflict more narrowly, and using it to clear a warning would let one
// unmapped hunk retire a flag it never covered.
//
// Cost, and why it self-extinguishes. One indexed D1 read per (book, kind) per
// run that loads a lineage (migration 0057's partial index covers it), and NO
// Gitea fetch unless clearable flags exist AND the run's own walk starts later
// than the oldest of their windows. Two bounds stop an unclearable flag paying
// that forever: a window older than NO_BASE_CLEAR_MAX_WINDOW_SECONDS is not
// walked at all, and a blocked attempt is MEMOIZED against master's tip sha in
// the flag's own `_meta`, so re-running against an unchanged master costs zero
// fetches. Never throws: a failure here must not take down a reimport, and the
// flags simply stand for another night.
//
// Ledger-first, live-fallback (#691), the one Gitea-facing helper this walk
// needs. Split out of clearResolvedMergeNoBase itself so the ledger attempt's
// own try/catch cannot weaken the caller's null-narrowing of `walk` — the
// caller does one unconditional `walk = await this(...)`, exactly the shape
// it already relied on before this existed. See its call site's comment for
// what the ledger buys and what it still cannot prove.
//
// Returns the repo head the ledger read was validated against alongside the
// page (#853/#867 reconciliation): a page this function builds from the
// ledger is repo-scoped exactly like the reused `walked` parameter can be, so
// the caller needs the same `ledgerRepoHead` signal to route it through the
// #861 fixes (classification trust, walkTip/tipNow scope) instead of the
// live/path-scoped handling. Null means "this call fell back to a live,
// path-scoped fetch" — never a ledger-sourced page paired with a missing head.
async function masterCommitsSinceViaLedgerOrLive(
  env: Env,
  file: { repo: string; path: string },
  windowStart: number,
  book: string,
  kind: TsvKind,
): Promise<{ page: MasterCommitPage; ledgerRepoHead: string | null }> {
  try {
    // Timeout required, not opt-in (review finding on #853): this sweep shares
    // its Workflow step's runtime budget across up to NO_BASE_SWEEP_MAX_PAIRS
    // pairs, so an unbounded probe here — Door43 accepting the connection and
    // then stalling, never erroring — would stall the whole step short of its
    // promised live fallback rather than just costing one more fetch. Same
    // ceiling as the ledger poller's own fetches (DCS_POLL_FETCH_TIMEOUT_MS).
    const repoHead = await repoHeadCommitSha(env, file.repo, { timeoutMs: DCS_POLL_FETCH_TIMEOUT_MS });
    const ledger = await readLedgerMasterLineage(env.DB, file.repo, file.path, windowStart, repoHead);
    if (ledger.usable && ledger.lineage) {
      console.log("reimport merge_no_base clear: walk source", { book, kind, source: "ledger" });
      return {
        page: { commits: ledger.lineage.commits, incomplete: false, incompleteReason: "" },
        ledgerRepoHead: repoHead,
      };
    }
    console.log("reimport merge_no_base clear: ledger unavailable for walk; using live walk", {
      book,
      kind,
      reason: ledger.reason,
    });
  } catch (error) {
    // Same fail-closed-for-ledger-use posture as loadMasterLineage: a ledger
    // read failure must never disable the established live attribution path.
    console.warn("reimport merge_no_base clear: ledger read failed; using live walk", {
      book,
      kind,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  const page = await listMasterCommitsSince(env, file.repo, file.path, null, { sinceTime: windowStart });
  return { page, ledgerRepoHead: null };
}

async function clearResolvedMergeNoBase(
  env: Env,
  book: string,
  kind: TsvKind,
  // The run's own walk, and where it started. BOTH null when the caller holds
  // no walk to reuse — the #683 sweep, which reaches pairs precisely because no
  // run walked them. Then the clear always fetches its own walk, bounded by the
  // flags' own windows exactly as the reuse path is.
  walkStart: number | null,
  walked: MasterCommitPage | null,
  file: { repo: string; path: string },
  // Master's tip sha for this file as of the run's own walk, or null when
  // nothing moved it since the watermark. Only used to memoize a blocked
  // attempt; a null simply means this run cannot memoize.
  masterSha: string | null,
  // Only the sweep passes this: where a pre-#653 flag's window may be derived
  // from, and under what proof. See NoBaseFallbackWindow. Absent (the visited
  // path) leaves this function's behavior byte-for-byte what #665 shipped.
  fallback: NoBaseFallbackWindow | null = null,
  // Issue #861: non-null ONLY when `walked` came from readLedgerMasterLineage
  // (repo-scoped Gitea history, which — unlike the path-scoped history
  // listMasterCommitsSince fetches — includes Gitea merge-wrapper commits).
  // `walked.commits[0]?.sha` can then be a merge sha that path-scoped history
  // never shows at all (see masterLineage.ts note 4), so comparing it against
  // a path-scoped recheck spuriously reads as "master moved" every time. The
  // caller already fetched this exact sha to validate the ledger read
  // (readLedgerMasterLineage requires it to equal dcs_repo_polls.last_sha), so
  // passing it through costs nothing extra and lets both halves of the
  // walk/recheck comparison stay in the same (repo-scoped) history.
  ledgerRepoHead: string | null = null,
): Promise<number> {
  try {
    const rs = await env.DB.prepare(
      `SELECT id, review_master_json FROM ${TSV_TABLE[kind]}
        WHERE book = ?1 AND review_kind = 'merge_no_base' AND deleted_at IS NULL`,
    )
      .bind(book)
      .all<{ id: string; review_master_json: string | null }>();
    const flagged = rs.results.length;
    if (flagged === 0) return 0;

    const now = Math.floor(Date.now() / 1000);
    const clearable: string[] = [];
    let windowStart: number | null = null;
    let skippedNoWindow = 0;
    let skippedStale = 0;
    let skippedMemo = 0;
    let derivedWindows = 0;
    // Which rows' windows were DERIVED (fallback) rather than carried by the
    // flag itself. Per row, because the audit payload is per row: a row holding
    // its own flag_since must not be stamped with a tier it never used.
    const derivedIds = new Set<string>();

    // #683: only the sweep passes a fallback, and only the flags with no window
    // of their own can use one — so the mint-time lookup is paid only when both
    // are true. `derivable` maps a row id to the derived window; anything not in
    // it keeps counting as skippedNoWindow, unchanged.
    const derivable = new Map<string, number>();
    if (fallback != null) {
      const noWindowIds = rs.results.filter((r) => snapshotFlagSince(r.review_master_json) == null).map((r) => r.id);
      if (noWindowIds.length > 0) {
        const mints = await mintTimesFromEditLog(env, kind, book, noWindowIds);
        for (const id of noWindowIds) {
          const mintAt = mints.get(id);
          // The inequality the whole derivation rests on: the persisted lineage
          // must NOT be newer than the mint, or its watermark is not the one
          // this flag's claim is bounded by. See NoBaseFallbackWindow.
          if (mintAt != null && fallback.computedAt < mintAt) derivable.set(id, fallback.windowStart);
        }
      }
    }

    // PASS A — which flags have a walkable window at all, and where does it
    // start. No Gitea call happens here: everything is read from the flag or
    // from the pair's own persisted lineage, so a pair with nothing to do stays
    // free. `derivedIds` records only the rows whose window came from the
    // fallback AND survived to a real attempt (Codex F5) — counting the ones
    // that were skipped for staleness or a memo hit would report a derivation
    // that never happened.
    const candidates: Array<{ id: string; since: number; derived: boolean }> = [];
    for (const r of rs.results) {
      const own = snapshotFlagSince(r.review_master_json);
      const since = own ?? derivable.get(r.id) ?? null;
      if (since == null) {
        skippedNoWindow++; // pre-#653 flag with no derivable window, or a snapshot we cannot read
        continue;
      }
      if (now - since > NO_BASE_CLEAR_MAX_WINDOW_SECONDS) {
        skippedStale++; // too far back to walk — see the bound's own comment
        continue;
      }
      candidates.push({ id: r.id, since, derived: own == null });
    }

    // THE MEMO KEY MUST BE A TIP THAT MOVES WHEN MASTER MOVES (Codex F3). The
    // visited path hands in the sha its own walk just observed, which is exactly
    // that. The sweep cannot: an unvisited pair's stored `master_lineage_sha` is
    // frozen at whatever the last visiting run saw, so memoizing against it
    // would (a) never invalidate — one flaky Gitea night would skip that pair
    // for good, even after a Door43 human edit landed — and (b) be unavailable
    // at all when the stored sha is NULL, leaving the pair paying a full 5-page
    // walk every night. So when no tip is supplied, ONE page is fetched here to
    // learn master's current tip for this file, and that is the memo key for
    // both the read below and any write later. It is a single subrequest, taken
    // only when a pair actually has candidates, and it buys the right to skip
    // the up-to-5-page walk entirely on a memo hit. Prefer `ledgerRepoHead`
    // over `masterSha` when both are available: `masterSha` on the ledger path
    // is the ledger's own repo-scoped file sha (issue #861 — same scope
    // mismatch as `walkTip`/`tipNow` below), while `ledgerRepoHead` is the
    // repo head the caller already validated the ledger read against.
    let tip = ledgerRepoHead ?? masterSha;
    if (tip == null && candidates.length > 0) {
      const probe = await listMasterCommitsSince(env, file.repo, file.path, null, {
        sinceTime: Math.min(...candidates.map((c) => c.since)),
        pageLimit: 1,
      });
      // A failed probe simply means this run cannot memoize (tip stays null) —
      // never a reason to skip a clear, because the walk and the pre-write
      // recheck below both still have to pass on their own evidence.
      tip = probe.commits[0]?.sha ?? null;
    }

    // PASS B — drop the candidates a previous attempt already answered against
    // this exact tip, and take the window from what is left.
    for (const c of candidates) {
      const row = rs.results.find((r) => r.id === c.id);
      if (tip != null && snapshotBlockedSha(row?.review_master_json ?? null) === tip) {
        skippedMemo++;
        continue;
      }
      clearable.push(c.id);
      if (c.derived) {
        derivedIds.add(c.id);
        derivedWindows++;
      }
      windowStart = windowStart == null ? c.since : Math.min(windowStart, c.since);
    }
    if (clearable.length === 0 || windowStart == null) {
      console.log("reimport merge_no_base clear: nothing walkable", {
        book,
        kind,
        flagged,
        skippedNoWindow,
        skippedStale,
        skippedMemo,
        derivedWindows,
      });
      return 0;
    }

    // Reuse the run's walk when it already reaches back past every window —
    // then the clear costs no extra Gitea fetch at all. A caller with no walk
    // (the sweep) always fetches; that is the point of it.
    let walk = walked;
    // The lower bound the walk we end up using was ACTUALLY taken with. The
    // staleness recheck below has to re-ask under the same bound: page 1 is
    // newest-first either way, but a reused run walk starts EARLIER than
    // `windowStart`, so its newest commit can itself be older than
    // `windowStart` — and a recheck bounded by `windowStart` would then see an
    // empty page and read "no commits" as "the tip moved".
    let walkSince = walkStart ?? windowStart;
    // Whether `walk`, AS ACTUALLY USED BELOW, is the repo-scoped ledger page —
    // not merely whether the caller passed one. The branch just below can
    // replace `walk` with a fresh fetch even when `walked` was ledger-sourced
    // (a flag whose own window starts earlier than the ledger read's
    // confirmedAt bound); that fresh fetch can ITSELF be ledger-sourced too
    // (masterCommitsSinceViaLedgerOrLive tries the ledger first), so this is
    // reassigned from what that call actually returns, not forced to false —
    // otherwise the #861 fixes below would silently stop applying to the one
    // caller (the #683 sweep) that always takes this branch.
    let ledgerSourcedWalk = ledgerRepoHead != null;
    if (walk == null || walkStart == null || walkStart > windowStart) {
      // Ledger-first, live-fallback (#691) — the exact pattern already proven
      // for the mint gate in loadMasterLineage, above. readLedgerMasterLineage
      // fails closed on anything but a current, gap-free ledger whose coverage
      // reaches back to windowStart, so trying it here is always safe: worst
      // case it refuses and the live walk below runs exactly as it always has.
      // What it buys when it IS usable: the committer-date answer the live
      // walk would give, plus commits first seen (seen_at) after windowStart,
      // from a store already proven gap-free by sha-continuity polling — so
      // this survives a live Gitea hiccup (a timeout or page cap) that would
      // otherwise force a refusal. See NoBaseFallbackWindow's comment for the
      // limit: the ledger can catch a PLAIN late push (author and committer
      // date both unmoved); the live-walk fallback cannot.
      const fetched = await masterCommitsSinceViaLedgerOrLive(env, file, windowStart, book, kind);
      walk = fetched.page;
      walkSince = windowStart;
      ledgerSourcedWalk = fetched.ledgerRepoHead != null;
      ledgerRepoHead = fetched.ledgerRepoHead;
    }
    // A blocked outcome is recorded on the rows themselves, keyed by master's
    // tip, so tonight's answer is not re-bought tomorrow for an unchanged file.
    const memoBlocked = async (reason: string): Promise<void> => {
      // `tip` not `masterSha`: on the sweep path this is the freshly probed tip
      // (Codex F3), which self-invalidates as master moves; on the visited path
      // the two are the same value.
      if (tip == null) return;
      const stmts: D1PreparedStatement[] = [];
      for (const r of rs.results) {
        if (!clearable.includes(r.id)) continue;
        const next = withBlockedSha(r.review_master_json, tip);
        if (next == null) continue;
        stmts.push(
          env.DB.prepare(
            // review_master_json ONLY: no version bump, no updated_at move, and
            // guarded on the flag still being the one we measured. This is
            // bookkeeping about the flag, not a change to the row or to what
            // the flag says.
            //
            // #686: deliberately NOT stamped with provenance. This memo does not
            // move the row's own timestamps or content, so it cannot be read as
            // "the last thing that happened to this row" — stamping it would
            // overwrite a real prior change's provenance with a memo about a
            // blocked review-clear ATTEMPT, which is a lie about what last
            // touched the row.
            `UPDATE ${TSV_TABLE[kind]} SET review_master_json = ?1
              WHERE id = ?2 AND book = ?3 AND review_kind = 'merge_no_base' AND deleted_at IS NULL`,
          ).bind(next, r.id, book),
        );
      }
      for (let i = 0; i < stmts.length; i += WRITE_BATCH) {
        await env.DB.batch(stmts.slice(i, i + WRITE_BATCH));
      }
      console.log("reimport merge_no_base clear: memoized a blocked attempt", { book, kind, reason, tip });
    };
    if (walk.incomplete) {
      console.log("reimport merge_no_base clear: skipped, lineage walk incomplete", {
        book,
        kind,
        flagged,
        reason: walk.incompleteReason,
      });
      await memoBlocked(`incomplete:${walk.incompleteReason}`);
      return 0;
    }
    // #861 (found while fixing the walkTip/tipNow scope mismatch below): a
    // ledger-sourced walk's commits are ALREADY classified — correctly, via
    // classifyForLedger, which unwraps a Gitea merge-wrapper subject
    // ("Merge pull request 'bible-editor: …' from … into master") before
    // testing it — and stored as such in dcs_commits.classification. Re-running
    // plain classifyMasterCommit on it (as this line did) reclassifies from the
    // WRAPPER subject alone, which OURS_PREFIX never matches, so the routine
    // "our own nightly export merge" commit that is the whole reason #861 exists
    // fails safe to `human` here and blocks the clear before it ever reaches the
    // walkTip/tipNow comparison — the same fail-safe direction as everywhere
    // else in this function, just one check too early. loadMasterLineage's own
    // ledger branch (a few dozen lines above this function, same file) already
    // gets this right — `classified.filter((c) => c.kind === "human")`, no
    // reclassification — so a live/path-scoped walk (which per masterLineage.ts
    // note 4 never contains a merge-wrapper commit at all) is the only case
    // that needs classifyMasterCommit run fresh.
    const humans = (ledgerSourcedWalk ? (walk.commits as ClassifiedCommit[]) : walk.commits.map(classifyMasterCommit))
      .filter((c) => c.kind === "human");
    if (humans.length > 0) {
      console.log("reimport merge_no_base clear: skipped, a human commit is in the window", {
        book,
        kind,
        flagged,
        humanShas: humans.slice(0, LINEAGE_EVIDENCE_CAP).map((c) => c.sha),
      });
      await memoBlocked("human_commit");
      return 0;
    }

    // THE WALK'S EVIDENCE MUST STILL BE TRUE WHEN THE WRITE LANDS (Codex P0 on
    // #683). Everything above measures Door43's history and then writes to D1,
    // and the two are minutes apart on a slow nightly. The final UPDATE's
    // `review_kind = 'merge_no_base'` re-assertion does NOT cover this: it is a
    // D1 race guard, and a human pushing to Door43 changes nothing in D1 for it
    // to catch. Worse, the flag would not be re-minted in the meantime — the
    // mint is guarded on `cur.review_kind == null`, and this row still holds a
    // flag — so a stale clear erases the one warning that would have sent a
    // translator to look at the edit it is about, and the next export writes
    // over it.
    //
    // So the tip is re-read immediately before the batch, under the SAME bound
    // the walk used, and the clear is abandoned unless master's newest commit
    // for this file is still the one the walk covered. Costs one subrequest per
    // pair that is actually about to clear — after every other gate, in a steady
    // state where clearing is rare — and it protects the VISITED path too, since
    // that path runs through this same function.
    //
    // Fails toward keeping the flag in every ambiguous case: an unreadable
    // recheck (fetch failure, HTTP error, an empty page that reports itself
    // incomplete) aborts exactly like a moved tip. Nothing is memoized on an
    // abort: the memo's premise is "the answer cannot have changed while master
    // is unchanged", and a tip that just moved is the opposite of that —
    // memoizing the old sha would be a lie about what was measured, and
    // memoizing the new one would suppress tomorrow's legitimate re-walk.
    //
    // THE RACE IS NARROWED, NOT CLOSED, and that is a deliberate accept. D1
    // cannot condition a write on Door43's state atomically — there is no
    // cross-system transaction to be had — so a commit landing between this
    // recheck and the batch below is still measured as absent. Two reasons that
    // residue is acceptable, both checked rather than assumed:
    //
    //   (a) It STRICTLY TIGHTENS what already shipped. #665's clear (commit
    //       c0b1e4f8) ran walk → human-commit check → env.DB.batch with no tip
    //       re-read anywhere between, so the live exposure was the whole
    //       walk-to-write span — minutes on a slow nightly, and longer on the
    //       sweep, which walks up to five pages. This shrinks that to the gap
    //       between two adjacent statements.
    //
    //   (b) The consequence is BOUNDED, not permanent. A human commit moves the
    //       file's commit sha, and the nightly skips a resource ONLY on a
    //       positive sha match (:7468, "fail-open: null/unknown → reimport"), so
    //       the next run does not sha-skip this pair. It cannot have quietly
    //       advanced the watermark past that commit either. Both writers of
    //       master_confirmed_at are gated on master's BYTES equalling a render of
    //       ours: the export path stamps it only when the pre-commit comparison
    //       finds master already byte-identical to what it was about to write
    //       (exportWorkflow.ts:2254, via export.ts:2089's `branchTouched:
    //       false`), and the reimport path only through markOwnPublishConverged
    //       (:6822), reached only when recognizeOwnPublish matches master's blob
    //       against our last pushed render (:7573, ownPublish.ts:156 declines
    //       with `content_differs`). An ordinary human edit changes those bytes,
    //       so both decline and the watermark stays frozen behind the commit.
    //       The revisit's lineage walk is bounded by that same frozen watermark
    //       (:3689), so the commit — newer than it by construction — is inside
    //       the window, where masterMayHoldHumanEdit picks it up (:1960) and the
    //       mint gate can re-mint over the NULL review_kind this clear wrote.
    //
    // Qualifications on (b), none of which make it circular but all of which
    // make it CONDITIONAL — verified, not assumed:
    //   · The gate is "master's blob differs from our last pushed render", not
    //     "a human committed". A human commit that lands on exactly our bytes
    //     (a revert to our render, most plausibly) is recognized as our own
    //     publish, the watermark DOES advance, and the pair is skipped at :7573.
    //     That case is also the one where there is least to warn about, but it
    //     is not nothing.
    //   · A moved sha means "not sha-skipped", not "merged": a null fetch
    //     (:7542), a truncated TSV (:7634) or own-publish recognition all still
    //     emit `changed: false` and reach no merge that night.
    //   · The re-mint additionally needs the row to still be an edited candidate
    //     (:1912), not preserve/hint/trashed-protected (:1965), the pair to have
    //     a watermark at all (:3701), and the merge to again produce
    //     `keep_no_base` (:1999). What (b) really guarantees is that the human's
    //     commit becomes VISIBLE to the next run's gate — restoring the
    //     protection the flag stood for — not that the identical flag reappears.
    //   · The revisit's walk inherits the narrowed residual described in
    //     NoBaseFallbackWindow's #691 note: committer-date backdating (a
    //     rebase or cherry-pick) is caught, live or via the ledger the
    //     revisit's own gate already tries first; a PLAIN late push — author
    //     AND committer date both unmoved — is caught by the ledger's seen_at
    //     but still invisible to the live fallback (issue #691).
    //
    // #861: when `walk` is the repo-scoped ledger page, `walk.commits[0]?.sha`
    // can be a Gitea merge-wrapper commit — exactly the shape our own nightly
    // export merges take (see masterLineage.ts note 4) — which path-scoped
    // history (what listMasterCommitsSince fetches) never shows at all. That
    // made this recheck compare two shas from different Gitea history scopes
    // and spuriously read "master moved" on the common case of a window whose
    // newest relevant activity is one of our own merges. So when the walk is
    // ledger-sourced, keep BOTH sides of the comparison in that same
    // repo-scoped history: walkTip is the repo head the caller already proved
    // the ledger read against, and the recheck re-probes that same repo head
    // live rather than asking path-scoped history for a sha it may not carry.
    let walkTip: string | null;
    let tipNow: string | null;
    if (ledgerSourcedWalk) {
      walkTip = ledgerRepoHead;
      tipNow = await repoHeadCommitSha(env, file.repo);
      if (tipNow == null) {
        console.log("reimport merge_no_base clear: skipped, master tip could not be re-read before the write", {
          book,
          kind,
          flagged,
          reason: "repo_head_unavailable",
        });
        return 0;
      }
    } else {
      walkTip = walk.commits[0]?.sha ?? null;
      const recheck = await listMasterCommitsSince(env, file.repo, file.path, null, {
        sinceTime: walkSince,
        // Only the newest commit is needed, so this never pays the 5-page budget.
        pageLimit: 1,
      });
      if (recheck.commits.length === 0 && recheck.incomplete) {
        console.log("reimport merge_no_base clear: skipped, master tip could not be re-read before the write", {
          book,
          kind,
          flagged,
          reason: recheck.incompleteReason,
        });
        return 0;
      }
      tipNow = recheck.commits[0]?.sha ?? null;
    }
    if (tipNow !== walkTip) {
      console.log("reimport merge_no_base clear: skipped, master moved between the walk and the write", {
        book,
        kind,
        flagged,
        walkTip,
        tipNow,
      });
      return 0;
    }

    // Same write shape as the ref_moved clear above: one statement per row in
    // batches, guarded on the flag being retired (so a run that raised a
    // stronger flag in between 0-changes), no version bump and no version-CAS
    // (there is no lost update to guard — nothing about the row's content
    // moves), never on a tombstone. By id, not by predicate: the ids are
    // exactly the rows whose own window this walk covered. The `review_kind =
    // 'merge_no_base'` re-assertion is therefore a RACE guard only — it cannot
    // fire on the id list itself — and it is what makes a stronger flag raised
    // between the SELECT and this batch 0-change instead of being swept up.
    //
    // Each clear is PAIRED with an edit_log row, in the same batch and
    // immediately after its UPDATE, via gatedLogEditStmt — every incident in
    // this repo is reconstructed from edit_log, and a warning that disappears
    // with nothing but a console line behind it is exactly the shape nobody can
    // audit six weeks later. The payload carries what was cleared AND the
    // evidence that justified it. `sync_clear_review` (sibling of #664's
    // `dismiss_review`) is deliberately outside every content-fold action list
    // — the two ancestor folds take create/update/restore, the verse fold adds
    // baseline — so an audit row can never be mistaken for row content.
    const kindCounts = { ours: 0, ai: 0, human: 0 };
    // #861: same reclassification hazard as the `humans` filter above — a
    // ledger-sourced walk's commits are ALREADY correctly classified (via
    // classifyForLedger's merge-wrapper unwrap), so re-running plain
    // classifyMasterCommit on them here would count our own nightly export
    // merge as `human` and stamp this audit row's evidence with a human commit
    // the decision above deliberately did not see. Trust the stored
    // classification for a ledger-sourced walk, exactly as the filter does.
    for (const c of ledgerSourcedWalk ? (walk.commits as ClassifiedCommit[]) : walk.commits.map(classifyMasterCommit))
      kindCounts[c.kind]++;
    const evidence = {
      window_start: windowStart,
      walked_sha: tip,
      commits: walk.commits.length,
      ...kindCounts,
      // #683: how many of these flags had no window of their own and were
      // walked against one derived from the mint run's persisted lineage. An
      // audit row has to say which evidence retired the flag, and "the window
      // came from somewhere other than the flag" is part of that — including
      // WHICH tier supplied it, since the two rest on different arguments (see
      // NoBaseFallbackWindow). Null when no window was derived at all.
      derived_windows: derivedWindows,
    };
    const byId = new Map(rs.results.map((r) => [r.id, r] as const));
    let cleared = 0;
    // CLEAR_PAIR_BATCH (half of WRITE_BATCH): each clear travels as TWO
    // statements (the UPDATE and its gatedLogEditStmt audit INSERT), so a
    // full-WRITE_BATCH slice would be 180 statements — over D1's 100-per-batch
    // cap, which would throw and drop the whole slice (the catch below returns
    // 0 and the flags stay standing). Same halving as RECLAIM_PAIR_BATCH,
    // PRISTINE_PAIR_BATCH, SWEEP_PAIR_BATCH and retireMergeKeptFlags.
    const CLEAR_PAIR_BATCH = Math.floor(WRITE_BATCH / 2);
    for (let i = 0; i < clearable.length; i += CLEAR_PAIR_BATCH) {
      const slice = clearable.slice(i, i + CLEAR_PAIR_BATCH);
      const stmts: D1PreparedStatement[] = [];
      for (const id of slice) {
        stmts.push(
          env.DB.prepare(
            // #686: review_clear — this is OUR housekeeping (retiring a flag a
            // completed lineage walk just cleared), not an authored Door43
            // change, so DOOR43_ACTOR_UNMEASURED even though `walk` above did
            // measure a lineage — the walk's job here was to justify the
            // clear, not to author a content change on the row.
            `UPDATE ${TSV_TABLE[kind]}
                SET review_kind = NULL, review_reason = NULL, review_master_json = NULL, updated_at = ?1, ${provenanceSet(4)}
              WHERE id = ?2 AND book = ?3 AND review_kind = 'merge_no_base' AND deleted_at IS NULL`,
          ).bind(now, id, book, ...provenanceValues({ action: "review_clear", source: "dcs_sync", actor: DOOR43_ACTOR_UNMEASURED })),
        );
        stmts.push(
          gatedLogEditStmt(env, kind, id, book, null, null, 0, "sync_clear_review", {
            review_kind: "merge_no_base",
            review_reason: null,
            review_master_json: byId.get(id)?.review_master_json ?? null,
            // PER ROW (Codex F5): which evidence supplied THIS row's window.
            // "flag_since" is a row carrying its own recorded window; the two
            // fallback tiers are #683's derivations. One shared field would tell
            // a future incident reader that a row rested on evidence it never
            // touched.
            evidence: { ...evidence, window_tier: derivedIds.has(id) ? (fallback?.tier ?? null) : "flag_since" },
          }),
        );
      }
      const results = await env.DB.batch(stmts);
      // Two statements per row, UPDATE first: only the UPDATEs are counted.
      results.forEach((r, j) => {
        if (j % 2 === 0 && (r?.meta.changes ?? 0) > 0) cleared++;
      });
    }
    console.log("reimport merge_no_base clear", {
      book,
      kind,
      flagged,
      clearable: clearable.length,
      cleared,
      skippedNoWindow,
      skippedStale,
      skippedMemo,
      ...evidence,
    });
    return cleared;
  } catch (e) {
    console.error("reimport merge_no_base clear failed", {
      book,
      kind,
      error: e instanceof Error ? e.message : String(e),
    });
    return 0;
  }
}

// Lets reimportJourney.test.mjs drive the REAL clear (its SQL included) against
// the real schema — same rationale as the other *ForTest aliases above.
export const clearResolvedMergeNoBaseForTest = (
  env: Env,
  book: string,
  kind: TsvKind,
  walkStart: number | null,
  walked: MasterCommitPage | null,
  file: { repo: string; path: string },
  masterSha: string | null = null,
  fallback: NoBaseFallbackWindow | null = null,
  ledgerRepoHead: string | null = null,
): Promise<number> =>
  clearResolvedMergeNoBase(env, book, kind, walkStart, walked, file, masterSha, fallback, ledgerRepoHead);

// How many (book, kind) pairs one sweep will hand to the clear. THE BUDGET
// GUARANTEE, and the reason the sweep can be unconditional. Measured cost of one
// swept pair, worst case:
//
//   D1:    1 lineage read (book_resource_syncs) + 1 flagged-row read + 1
//          mint-time read (only for flags with no window of their own) + up to
//          2 ledger reads (readLedgerMasterLineage's dcs_repo_polls +
//          dcs_commits queries, #691, paid whenever the ledger-first attempt
//          runs — the same condition as the repo-head probe below) + one
//          write batch per WRITE_BATCH slice of rows it clears or memoizes.
//   Gitea: 0 on a pair with nothing walkable; otherwise FOUR components —
//          1 tip probe (the memo key, always paid once a pair has candidates)
//          + 1 repo-head probe for the ledger-first attempt (#691; the ledger
//          read itself is a D1 read, counted above, but proving it usable
//          needs the live repo head) + up to listMasterCommitsSince's 5-page
//          walk when the ledger is not usable (skipped entirely on a memo
//          hit, or when the ledger supplies the walk) + 1 pre-write tip
//          recheck (only for a pair that survives every gate and reaches the
//          write). So 8 at worst per pair, 1 on a memo hit.
//
// So a full sweep is bounded at roughly 50 D1 reads, a handful of write batches,
// and up to 80 Gitea fetches (10 pairs x 8) however many books hold flags. Plus the three
// DISTINCT-book queries that find the pairs in the first place. The nightly has
// already died once on Cloudflare's ~1000-subrequest cap. This runs in its own
// Workflow step (exportWorkflow.ts), but a step does not get a fresh budget: one
// Workflow run shares one subrequest budget across all its steps (#1500; STATE.md
// nightly-sync-subrequest-cap), so these totals are spent from the same budget
// as every book's steps. The totals above are small.
//
// The cap is a per-night ration, not a permanent ceiling: the start offset
// advances by a WHOLE CAP per day (see the sweep), so N flagged pairs are fully
// covered every ceil(N/CAP) nights. Advancing by one pair per day instead — the
// first version of this — left an unlucky pair waiting ~N-CAP nights, long
// enough to age past the 30-day walk bound and become permanently unclearable
// without ever having been examined. A fixed order is worse still: the first ten
// unclearable pairs would starve the eleventh forever. Pairs that stay
// unclearable memoize against master's tip and then cost no fetch on their turn,
// so the steady state converges to "cheap" rather than to "capped".
const NO_BASE_SWEEP_MAX_PAIRS = 10;

// Sweep the (book, kind) pairs that still hold merge_no_base flags but no run
// visited (#683).
//
// #665's auto-clear lives inside loadMasterLineage, which the nightly reaches
// only for a (book, resource) whose master file MOVED — so a book that stops
// changing can never heal its own flags. Prod on 2026-09-01: 12 flags on AMO
// and ECC, both quiet since the runs that minted them (2026-08-29 and
// 2026-08-23), each pair's own persisted lineage showing a COMPLETE walk with
// human = 0. The evidence to retire them existed; nothing was ever going to
// look at it again.
//
// This asks the question the other way round: not "which books did we sync",
// but "which books still carry a flag". Migration 0057's partial indexes
// (`ON <table>(book) WHERE review_kind IS NOT NULL`) make that a scan of the
// flagged rows alone, and the steady state it is built for is zero rows.
//
// NO VISITED-SET EXCLUSION, deliberately. "Visited" is the wrong predicate — a
// book the run visited without WALKING (its sha did not move) is exactly the
// case this exists for, so subtracting the run's book list would subtract AMO
// and ECC too. Double work is instead prevented by the two things that are
// already true after a visited pair's clear ran: a cleared flag is gone (so the
// pair is not in this query's results at all), and a BLOCKED one carries the
// memo keyed to master's tip sha — the very sha this sweep passes back in from
// `master_lineage_sha`, which the visited run just refreshed. So a pair the
// nightly already handled costs one D1 read here and no fetch.
//
// Fail-soft at every level, like the clear itself: one kind's query or one
// pair's clear failing must not take the nightly down, and the flags simply
// stand for another night.
//
// KNOWN, SHARED WITH THE VISITED PATH: this does not consult book_locks or the
// published-book gate, so it can retire a flag on a locked or published book.
// That is pre-existing behavior — #665's clear, which runs inside the nightly
// reimport, has never consulted them either, and clearing a flag changes no
// exported content — but it is a real question about who may quiet a warning on
// a frozen book, and it belongs with the locks work rather than here.
export async function sweepStaleMergeNoBase(env: Env): Promise<{ pairs: number; swept: number; cleared: number }> {
  const kinds: TsvKind[] = ["tn", "tq", "twl"];
  const pairs: Array<{ book: string; kind: TsvKind }> = [];
  for (const kind of kinds) {
    try {
      const rs = await env.DB.prepare(
        `SELECT DISTINCT book FROM ${TSV_TABLE[kind]}
          WHERE review_kind = 'merge_no_base' AND deleted_at IS NULL`,
      ).all<{ book: string }>();
      for (const r of rs.results) if (r.book) pairs.push({ book: String(r.book), kind });
    } catch (e) {
      console.error("merge_no_base sweep: flagged-book query failed", {
        kind,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  if (pairs.length === 0) return { pairs: 0, swept: 0, cleared: 0 };

  // Deterministic order, rotated by a WHOLE CAP per day so consecutive nights
  // cover disjoint slices and every pair is reached within ceil(N/CAP) nights.
  // (Rotating by one pair per day, as this first did, leaves the pair just past
  // the cap waiting ~N-CAP nights — long enough to age past the 30-day walk
  // bound before anything ever looks at it.)
  pairs.sort((a, b) => (a.book === b.book ? a.kind.localeCompare(b.kind) : a.book.localeCompare(b.book)));
  const offset = (Math.floor(Date.now() / 1000 / 86400) * NO_BASE_SWEEP_MAX_PAIRS) % pairs.length;
  const turn = [...pairs.slice(offset), ...pairs.slice(0, offset)].slice(0, NO_BASE_SWEEP_MAX_PAIRS);

  let cleared = 0;
  let swept = 0;
  for (const { book, kind } of turn) {
    try {
      const file = dcsResourceFile(book, kind);
      if (!file) continue; // no resource file for this pair — nothing to walk
      // The mint run's own persisted evidence: the watermark its walk was
      // bounded by, when it ran, and master's tip as of it. All three come from
      // one indexed read; see NoBaseFallbackWindow for what makes them usable
      // and the memo note above for why the sha is the right memo key here.
      let lineage: {
        master_lineage_confirmed_at: number | null;
        master_lineage_computed_at: number | null;
        master_lineage_sha: string | null;
        master_lineage_json: string | null;
      } | null = null;
      try {
        lineage =
          (await env.DB.prepare(
            `SELECT master_lineage_confirmed_at, master_lineage_computed_at, master_lineage_sha, master_lineage_json
               FROM book_resource_syncs WHERE book = ?1 AND resource = ?2`,
          )
            .bind(book, kind)
            .first<{
              master_lineage_confirmed_at: number | null;
              master_lineage_computed_at: number | null;
              master_lineage_sha: string | null;
              master_lineage_json: string | null;
            }>()) ?? null;
      } catch (e) {
        // 0054/0058 unapplied (deploy raced its migration). The sweep still runs
        // for flags that carry their own window; only the derivation is lost.
        console.error("merge_no_base sweep: lineage read failed (migrations 0054/0058 unapplied?)", {
          book,
          kind,
          error: e instanceof Error ? e.message : String(e),
        });
      }
      const w = lineage?.master_lineage_confirmed_at ?? null;
      const c = lineage?.master_lineage_computed_at ?? null;
      // Tier 1 when the mint run's watermark is on record; tier 2 when it is
      // not (0058 postdates these flags) and the mint run's own verdict was
      // clean on all three axes. `computedAt` stays the same value in both
      // tiers — it is what the `computedAt < mintAt` proof is about — while
      // `windowStart` is what changes. See NoBaseFallbackWindow.
      const fallback: NoBaseFallbackWindow | null =
        c == null
          ? null
          : w != null
            ? { windowStart: w, computedAt: c, tier: "confirmed_at" }
            : persistedLineageVerdictIsClean(lineage?.master_lineage_json ?? null)
              ? // Start a day before the stored walk's own stamp, so the seam
                // between its fetch and its persist cannot hide a commit from
                // both halves of the argument.
                { windowStart: c - NO_BASE_TIER2_SLACK_SECONDS, computedAt: c, tier: "computed_at_clean" }
              : null;
      swept++;
      cleared += await clearResolvedMergeNoBase(
        env,
        book,
        kind,
        null,
        null,
        file,
        // NO memo key from here (Codex F3). The stored master_lineage_sha is
        // frozen at the last visiting run, and an unvisited pair never
        // refreshes it — memoizing against it would skip the pair forever after
        // one flaky night. Passing null makes the clear probe master's CURRENT
        // tip for itself, which self-invalidates as master moves.
        null,
        fallback,
      );
    } catch (e) {
      console.error("merge_no_base sweep: pair failed", {
        book,
        kind,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  console.log("merge_no_base sweep", { flaggedPairs: pairs.length, offset, swept, cleared });
  return { pairs: pairs.length, swept, cleared };
}

// Retire every standing `merge_kept` flag. The kind is no longer minted (see the
// keep_ai_master branch in applyTsvRows): a kept-over-Door43 outcome was decided
// on a complete lineage walk that found no Door43 editor's commit behind master's
// side, so the flag asked a translator to verify a finding the system had already
// measured — prod's three JER tq rows (3:6, 3:8, 3:19, flagged 2026-08-29 against
// bp-assistant's evening AI push) are the case that retired it. Every row this
// touches was minted under exactly that condition, which is why, unlike
// clearResolvedMergeNoBase, no re-walk is needed to justify the clear: the mint
// itself was the measurement.
//
// Same write shape as that clear: no version bump (nothing about the row's
// content moves), guarded on the flag still being `merge_kept` so a stronger flag
// raised in between 0-changes, never on a tombstone, and PAIRED with an edit_log
// `sync_clear_review` row carrying the retired flag and its snapshot — a warning
// that disappears with nothing but a console line behind it is the shape nobody
// can audit later. Runs inside the nightly sweep step (exportWorkflow.ts), so it
// is unscoped-nightly-only and skipped on dryDcs like the sweep it rides with.
// Cheap and self-limiting: one SELECT per kind, one write batch per WRITE_BATCH
// rows, and once the backlog is gone every night's SELECT comes back empty.
const MERGE_KEPT_RETIRE_ACTOR = "nightly merge_kept flag retirement";

export async function retireMergeKeptFlags(env: Env): Promise<{ flagged: number; cleared: number }> {
  const kinds: TsvKind[] = ["tn", "tq", "twl"];
  let flagged = 0;
  let cleared = 0;
  const now = Math.floor(Date.now() / 1000);
  for (const kind of kinds) {
    try {
      const rs = await env.DB.prepare(
        `SELECT id, book, review_reason, review_master_json FROM ${TSV_TABLE[kind]}
          WHERE review_kind = 'merge_kept' AND deleted_at IS NULL`,
      ).all<{ id: string; book: string; review_reason: string | null; review_master_json: string | null }>();
      flagged += rs.results.length;
      // Two statements per row (UPDATE + audit INSERT), so the slice is HALF
      // WRITE_BATCH: D1 caps one batch() at 100 statements, and a 90-row slice
      // would be 180 (Codex review). Same halving as RECLAIM_PAIR_BATCH.
      const pairBatch = Math.floor(WRITE_BATCH / 2);
      for (let i = 0; i < rs.results.length; i += pairBatch) {
        const slice = rs.results.slice(i, i + pairBatch);
        const stmts: D1PreparedStatement[] = [];
        for (const r of slice) {
          stmts.push(
            env.DB.prepare(
              // #686: review_clear by an unattended code-policy sweep. Door43 had
              // no part in this write (nothing was walked, nothing on master is
              // being reported), so `system` with the job named as actor — the
              // same shape as the nightly TWL reorder — rather than the
              // `dcs_sync` / "Door43 sync" the lineage-justified clears use.
              `UPDATE ${TSV_TABLE[kind]}
                  SET review_kind = NULL, review_reason = NULL, review_master_json = NULL, updated_at = ?1, ${provenanceSet(4)}
                WHERE id = ?2 AND book = ?3 AND review_kind = 'merge_kept' AND deleted_at IS NULL`,
            ).bind(now, r.id, r.book, ...provenanceValues({ action: "review_clear", source: "system", actor: MERGE_KEPT_RETIRE_ACTOR })),
          );
          stmts.push(
            gatedLogEditStmt(env, kind, r.id, r.book, null, null, 0, "sync_clear_review", {
              review_kind: "merge_kept",
              review_reason: r.review_reason,
              review_master_json: r.review_master_json,
              evidence: {
                retired_kind: true,
                reason:
                  "merge_kept is no longer minted: the kept-over-Door43 outcome was decided on a complete " +
                  "lineage walk with no Door43 editor commit behind master's side, so the flag asked a " +
                  "translator to verify an already-measured finding",
              },
            }),
          );
        }
        const results = await env.DB.batch(stmts);
        // Two statements per row, UPDATE first: only the UPDATEs are counted.
        results.forEach((r, j) => {
          if (j % 2 === 0 && (r?.meta.changes ?? 0) > 0) cleared++;
        });
      }
    } catch (e) {
      console.error("merge_kept retire: failed", {
        kind,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  if (flagged > 0) console.log("merge_kept retire", { flagged, cleared });
  return { flagged, cleared };
}

// Durable counterpart to the console.log above — see 0054_master_lineage_snapshot.sql
// and, for the two boundary columns, 0058_master_lineage_confirmed_boundary.sql.
// Last-run-wins on the same (book, resource) row every other watermark here
// already keys on. Never blocks the caller: a write failure here must not
// fail a reimport whose only mistake was wanting its evidence remembered.
//
// `confirmedEditId` / `confirmedAt` (issue #661) are the master_confirmed_edit_id
// / master_confirmed_at values THIS RUN's lineage walk was bounded by — i.e.
// the boundary in effect at snapshot/stage time — copied into
// master_lineage_confirmed_edit_id / master_lineage_confirmed_at atomically
// with the snapshot. NOTE this is not necessarily the boundary any given
// chunk's merges actually ran on: reimportStagedChunk re-reads
// getMasterConfirmedAt fresh per chunk step (see its "FIX 1 (hoist)" comment),
// so a later chunk's merges can run on a later watermark than the one pinned
// here. What this column answers is "what boundary was in effect when this
// snapshot was computed", not "what boundary every merge for this run used"
// (see #653). Written verbatim, including null — loadMasterLineage
// never runs with confirmedAt null, but persistMasterLineageForTest and any
// future caller should not have that assumption silently baked into this
// function too.
//
// UPSERT, not a plain UPDATE: loadMasterLineage only ever runs with a non-null
// confirmedAt, which today always traces back to an existing row's
// master_confirmed_at — so the INSERT branch should not fire in the current
// call graph. Written as an upsert anyway (matching recordResourceSync's own
// pattern below) so a future caller, or a row deleted/recreated between the
// confirmedAt read and this write, still records the evidence instead of
// silently no-oping. origin = 'lineage_only' on the insert path is honest
// about why the row exists — NOT a real sync — and leaves source_sha NULL, so
// planAndStageBookResources's SHA skip-gate still fails open to a full
// reimport for this pair, same as a genuinely missing row.
async function persistMasterLineage(
  env: Env,
  book: string,
  resource: Resource,
  summary: MasterLineageSummary,
  asOfSha: string | null,
  confirmedEditId: number | null = null,
  confirmedAt: number | null = null,
): Promise<void> {
  try {
    try {
      await env.DB.prepare(
        `INSERT INTO book_resource_syncs
           (book, resource, origin, synced_at, master_lineage_json, master_lineage_sha, master_lineage_computed_at,
            master_lineage_confirmed_edit_id, master_lineage_confirmed_at)
         VALUES (?1, ?2, 'lineage_only', unixepoch(), ?3, ?4, unixepoch(), ?5, ?6)
         ON CONFLICT(book, resource) DO UPDATE SET
           master_lineage_json = excluded.master_lineage_json,
           master_lineage_sha = excluded.master_lineage_sha,
           master_lineage_computed_at = excluded.master_lineage_computed_at,
           master_lineage_confirmed_edit_id = excluded.master_lineage_confirmed_edit_id,
           master_lineage_confirmed_at = excluded.master_lineage_confirmed_at`,
      )
        .bind(book, resource, JSON.stringify(summary), asOfSha, confirmedEditId, confirmedAt)
        .run();
    } catch (e) {
      // 0058 not applied yet (deploy raced its migration — same class as
      // getMasterConfirmedAt's 0050 fallback above). Retry with the pre-#661
      // column set so a deploy that outruns the migration doesn't silently
      // stop persisting the 0054 snapshot columns too — only the two new
      // boundary columns are dropped, and only until 0058 lands.
      if (!(e instanceof Error) || !/no column named master_lineage_confirmed/.test(e.message)) {
        throw e;
      }
      console.error("reimport master lineage persist: boundary columns unavailable (migration 0058 unapplied?) — falling back to the pre-#661 column set", {
        book,
        resource,
        error: e.message,
      });
      await env.DB.prepare(
        `INSERT INTO book_resource_syncs
           (book, resource, origin, synced_at, master_lineage_json, master_lineage_sha, master_lineage_computed_at)
         VALUES (?1, ?2, 'lineage_only', unixepoch(), ?3, ?4, unixepoch())
         ON CONFLICT(book, resource) DO UPDATE SET
           master_lineage_json = excluded.master_lineage_json,
           master_lineage_sha = excluded.master_lineage_sha,
           master_lineage_computed_at = excluded.master_lineage_computed_at`,
      )
        .bind(book, resource, JSON.stringify(summary), asOfSha)
        .run();
    }
  } catch (e) {
    console.error("reimport failed to persist master lineage", {
      book,
      resource,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

// Heal AI-mangled U+FFFD in `\zaln-s` source attributes (x-content / x-lemma /
// x-morph) on the incoming verses, reconstructing from the parallel UHB/UGNT row
// in D1, BEFORE the diff/write so the repaired (clean) content lands instead of
// re-importing upstream's garbled bytes. Gated on a string `.includes("�")`, so
// the source lookup only runs for the rare verse that carries the defect — no
// extra subrequests on clean chapters (which is every chapter in steady state).
// Structure-preserving (see healReplacementChars): only attribute strings change,
// so plain_text/verse_end are untouched and nothing unaligns. Mutates each
// affected verse's contentJson in place (the same objects the write + per-row
// fallback reuse).
async function healIncomingReplacementChars(
  env: Env,
  book: string,
  bibleVersion: "ULT" | "UST",
  verses: VerseExtract[],
): Promise<void> {
  const need = verses.filter((v) => v.contentJson.includes("�"));
  if (need.length === 0) return;
  const srcVersion = NT_BOOKS.has(book) ? "UGNT" : "UHB";
  const chapters = [...new Set(need.map((v) => v.chapter))];
  const ph = chapters.map((_c, i) => `?${i + 3}`).join(", ");
  const rs = await env.DB.prepare(
    `SELECT chapter, verse, content_json FROM verses
      WHERE book = ?1 AND bible_version = ?2 AND chapter IN (${ph})`,
  )
    .bind(book, srcVersion, ...chapters)
    .all<{ chapter: number; verse: number; content_json: string }>();
  const srcByKey = new Map<string, SourceWord[]>();
  for (const r of rs.results ?? []) {
    try {
      const vo = (JSON.parse(r.content_json) as { verseObjects?: unknown[] }).verseObjects ?? [];
      srcByKey.set(`${r.chapter}:${r.verse}`, collectSourceWords(vo));
    } catch {
      /* unparseable source row — leave the target's FFFD unrepaired */
    }
  }
  for (const v of need) {
    let parsed: { verseObjects?: unknown[] };
    try {
      parsed = JSON.parse(v.contentJson) as { verseObjects?: unknown[] };
    } catch {
      continue;
    }
    const report = healReplacementChars(parsed.verseObjects ?? [], srcByKey.get(`${v.chapter}:${v.verse}`) ?? []);
    if (report.repaired.length > 0) v.contentJson = JSON.stringify(parsed);
    if (report.unrepaired.length > 0) {
      console.warn("reimport: unrepaired U+FFFD in alignment source attrs", {
        book,
        bibleVersion,
        chapter: v.chapter,
        verse: v.verse,
        unrepaired: report.unrepaired,
      });
    }
  }
}

// Reconcile the source-owned `\zaln-s` attributes (x-content/x-lemma/x-morph) of
// an EDITED verse against the incoming master verse, returning the merged
// content_json (translator's target text + grouping preserved, source spelling
// adopted from master) plus a count of source divergences that couldn't be
// uniquely reconciled. `changed` is false (json === d1Json) when nothing applied.
// Unparseable input is treated as a no-op (changed:false) so a malformed row can
// never throw out of the verse diff loop. `sourceWords` (UHB/UGNT) keeps D1
// values that match the source when master's do not (#946). See reconcileSourceAttrsFromMaster.
function reconcileEditedVerseSourceAttrs(
  d1Json: string,
  masterJson: string,
  sourceWords: SourceWord[] = [],
): { changed: boolean; json: string; divergent: number } {
  let d1Parsed: { verseObjects?: unknown[] };
  let masterParsed: { verseObjects?: unknown[] };
  try {
    d1Parsed = JSON.parse(d1Json) as { verseObjects?: unknown[] };
    masterParsed = JSON.parse(masterJson) as { verseObjects?: unknown[] };
  } catch {
    return { changed: false, json: d1Json, divergent: 0 };
  }
  const report = reconcileSourceAttrsFromMaster(d1Parsed.verseObjects ?? [], masterParsed.verseObjects ?? [], sourceWords);
  const changed = report.reconciled.length > 0;
  return { changed, json: changed ? JSON.stringify(d1Parsed) : d1Json, divergent: report.divergent.length };
}

// Per-verse upsert over already-parsed verses (keys off each verse's own
// chapter, so it works across a whole chunk range). Batched: ONE read of the
// current rows for these verses' chapters, an in-memory diff, then WRITE_BATCH
// (90) -sized batch() calls of the INSERT/UPDATE writes, each followed by its
// own edit_log batch. This collapses the old 2–5 D1 round-trips PER VERSE
// (insert-probe + select + update + version re-select + edit_log) down to a
// couple of subrequests per WRITE_BATCH-sized chunk — the fix for the nightly
// sync blowing the 10k-per-invocation subrequest budget on large books (PSA's
// ~5k ULT+UST verses alone exceeded it, starving every later book). Chunking
// (rather than one unchunked batch() for the whole chapter) matters on its own:
// D1 caps a single batch at 100 statements, same as every other write site in
// this file — an unchunked call on a chapter with >50 changed verses (e.g. a
// chapter-wide master change to PSA 119) would throw and silently degrade to
// the per-row fallback for the WHOLE chapter, blowing the very subrequest
// budget this batching exists to protect. content_json / plain_text /
// verse_end are stored byte-for-byte exactly as extractVersesForRange
// produced them; nothing about the USFM parse changes. The pristine guard
// (updated_by IS NULL) stays ON each UPDATE, so a translator edit landing
// between the read and the batch matches 0 rows — no clobber, and that
// statement's own meta.changes is what routes it to skipped_edited rather
// than counting a phantom update. On a slice's batch error we fall back to
// the isolated per-row path for just that slice, so one bad verse — or one
// oversized chapter — can't sink the whole book.
// An EDITED verse (updated_by != null) is NOT overwritten, but its source-owned
// `\zaln-s` attributes (x-content/x-lemma/x-morph) are reconciled from master in
// a separate version-CAS batch (see reconcileEditedVerseSourceAttrs) so a curated
// original-language fix isn't reverted by re-exporting stale source bytes. A D1
// value that already matches the UHB/UGNT is kept over one that does not (#946).
// DO NOT revert this to a per-row loop: that regression silently reintroduced
// the subrequest cap once (PR #180 batched it → a refactor un-batched it → PR
// #195 re-batched). See the nightly-sync-subrequest-cap entry in STATE.md
// (Lessons learned).
// Issue #609: is this master-vs-D1 difference on a PRISTINE or AI-ONLY verse
// provably a no-op — invisible in D1 AND invisible in what we publish?
//
// TWO NECESSARY CONDITIONS, ANDed. Both must say "no change" to suppress a write.
//
//   (1) The stableKey lens the edited path already uses (verseContentConverged).
//   (2) The EXPORT'S OWN RENDERER emits identical bytes for both trees.
//
// WHY (2) EXISTS — review finding F1, measured, not theorized. The lens alone is
// NOT a safe arbiter here, because two of the whitespace shapes it normalizes away
// are load-bearing in the rendered USFM:
//   - a text node `"and"` vs `"and "` immediately before a `\w` renders as
//     `and\w God\w*` vs `and\n\w God\w*` — the first FUSES the word onto the
//     marker (the PR #417 / stripMarkerTokens marker-fusion class);
//   - a whitespace-only separator text node between two `\w` nodes renders as
//     `\w*\w` vs `\w*\n\w`, same fusion.
// usfmFormat.ts's insertSpaceAfterGluedMarker does NOT repair either (its regex is
// anchored to a leading poetry marker). Suppressing those would let D1 keep a
// fused-token tree that the next export publishes as corrupt USFM.
//
// WHY (2) IS THE RIGHT ARBITER, and why it is not merely a stricter version of
// (1): buildUsfm is the ONLY thing that turns D1 content into the bytes we push to
// Door43. So "would the export emit different bytes for these two trees?" is
// exactly the question a suppression has to answer, and it is answered by running
// the real renderer rather than by reasoning about which differences ought to
// matter. Measured on the 11 shapes in applyVerseRows.test.mjs: it separates every
// documented artifact (nextChar " "/"\n", blank-line reflow absorbed into a text
// node, target `\w` occurrence renumber, empty-vs-absent text node) from every
// render-load-bearing difference.
//
// WHY BOTH, rather than (2) alone. Export-render equality is not a superset of the
// lens — the two disagree in BOTH directions. `\p` marker PILEUP (the EZK/2/0/UST
// shape) renders identically, because normalizeUsfmFormatting collapses the
// duplicate marker; so (2) alone would suppress it, and #609 explicitly requires
// that a genuinely growing content difference keep writing. Under the AND it does:
// (1) sees the extra node, says "different", and (2) is never consulted. The AND
// is monotone — it can only ever suppress FEWER writes than either condition on
// its own.
//
// WHAT THIS BUYS, beyond correctness: every suppressed difference is now
// export-invisible BY CONSTRUCTION. The cost the first draft of this change had to
// escalate — "a genuinely whitespace-only Door43 edit stops being adopted and is
// reverted by the next export" — cannot arise, because a difference we suppress is
// one the export renders identically either way. A whitespace edit that DOES
// survive our render now writes.
//
// Called only after the cheap raw byte comparison has already said "different", so
// neither condition is paid for the overwhelmingly common no-change verse, and (2)
// is paid only for the artifact population. Measured: 0.166 ms per render, 0.33 ms
// per suppressed verse, ~0.8 s worst case for an entire PSA-sized book across
// chunked Workflow steps.
//
// SAFETY DIRECTION, deliberately one-way: this function may only ever return
// true for a difference that is provably invisible; every uncertainty returns
// false and the caller writes, which is the pre-fix behavior.
//   - `verse_end` is compared EXACTLY. It is a bridge boundary (`\v 14-15`), not
//     text, and there is no artifact class that perturbs it — a difference there
//     is always real.
//   - `plain_text` goes through collapseWhitespaceForCompare rather than an exact
//     compare. It is derived from content_json, so once the trees are lens-equal
//     the only differences it can still carry are the whitespace the same lens
//     already collapses inside the tree. An exact compare here would re-introduce
//     the churn on the very artifact (a trailing newline absorbed into the
//     following text node) this fix exists to suppress. It is D1's STORED
//     plain_text, deliberately, not one recomputed from D1's content_json: a
//     stored value that has drifted from its own tree then differs from master's
//     and we WRITE, which both repairs the drift and is the safe direction. The
//     mirror-image shape (D1's tree corrupted while its stored plain_text still
//     reads correctly) would be suppressed instead — no live write path was found
//     that produces it on a PRISTINE row, so it is recorded here as a known
//     latent, not defended as impossible.
//   - `content_json` goes through verseContentConverged (verseMerge.ts's
//     stableKey), whose per-rule safety arguments live in that module.
// Nothing here changes what is WRITTEN — only whether a write happens at all.
function isNormalizedNoopVerseWrite(
  book: string,
  bibleVersion: string,
  ex: { content_json: string; plain_text: string | null; verse_end: number | null },
  v: VerseExtract,
): boolean {
  if ((ex.verse_end ?? null) !== (v.verseEnd ?? null)) return false;
  if (collapseWhitespaceForCompare(ex.plain_text ?? null) !== collapseWhitespaceForCompare(v.plainText ?? null)) {
    return false;
  }
  if (!verseContentConverged(ex.content_json, v.contentJson)) return false;
  // Condition (2). Only reached for a difference the lens already called
  // invisible, so this is the final safety check, never the primary filter.
  const oursUsfm = exportRenderForVerse(book, bibleVersion, v, ex.content_json);
  const theirsUsfm = exportRenderForVerse(book, bibleVersion, v, v.contentJson);
  return oursUsfm !== null && theirsUsfm !== null && oursUsfm === theirsUsfm;
}

// One verse through the real export renderer. Returns null when the render fails
// — a corrupt tree is exactly when we must NOT claim two verses are equivalent, so
// every caller reads null as "different" and writes. `headers: null` makes buildUsfm
// synthesize a header block; it is identical on both sides of the comparison and
// cancels out. Nothing here is stored: this render exists only to be compared and
// thrown away.
function exportRenderForVerse(
  book: string,
  bibleVersion: string,
  v: VerseExtract,
  contentJson: string,
): string | null {
  try {
    return buildUsfm({
      book,
      bibleVersion,
      headers: null,
      verses: [
        {
          book,
          chapter: v.chapter,
          verse: v.verse,
          verse_end: v.verseEnd ?? null,
          bible_version: bibleVersion,
          content_json: contentJson,
          plain_text: null,
          version: 1,
          updated_by: null,
          updated_at: 0,
        },
      ],
    });
  } catch {
    return null;
  }
}

// One row of applyVerseRows's `existing` read. The three optional columns are
// present only when a watermark exists (see mergeCols there); structural_edit_*
// (issue #728) is the newest 'bridge'/'split' edit_log row on the start key.
interface ExistingVerseRow {
  chapter: number;
  verse: number;
  content_json: string;
  plain_text: string | null;
  verse_end: number | null;
  version: number;
  updated_by: number | null;
  latest_source: string | null;
  base_payload?: string | null;
  base_row_exists?: number | null;
  restore_master_version?: number | null;
  human_edit_after_export?: number | null;
  structural_edit_id?: number | null;
  structural_edit_at?: number | null;
}

// Issue #1472: the merge base for a verse a historical data repair set to
// master's text. scripts/restore-master-verses.mjs (before #822/#823) logged
// that as `restore_master_verse` with no content, and only after its
// version-checked write landed, so when that row is the newest content-or-repair
// row at/below the boundary and its new_version still equals the verse's
// version, D1 holds master's text as of the repair. The base is then the
// confirmed render for the verse when one exists, else D1's own content.
// Locked books only (master-authoritative); an unlocked book keeps the older
// logged ancestor, which leaves the #540 keep_ai_master policy untouched.
// Returns null when the case does not apply, so callers fall back as before.
function repairedToMasterBase(
  row: ExistingVerseRow,
  bookLocked: boolean,
  confirmedBases: Map<string, string> | null | undefined,
  chapter: number,
  verse: number,
): string | null {
  if (!bookLocked || row.restore_master_version == null) return null;
  if (Number(row.restore_master_version) !== Number(row.version)) return null;
  return confirmedBases?.get(`${chapter}:${verse}`) ?? row.content_json;
}

// Issue #728: the anchor row of a structural adoption, with the content the
// ordinary path DECIDED for it, lifted out of that path's batch so step 7s can
// write it under guards that also hold the component's other rows still. `mode`
// is which path decided (and which counter the landed write belongs to):
// pristine (step 3), ai_reseed (step 5), merge (step 7), or converged — the
// content merge found master's words lens-equal to ours and only the grouping
// differs, so master's bytes are written for the structure alone.
interface StructureAnchorWrite {
  adoption: StructureAdoption<ExistingVerseRow, VerseExtract>;
  v: VerseExtract;
  oldVersion: number;
  mode: "pristine" | "ai_reseed" | "merge" | "converged";
  contentJson: string;
  plainText: string | null;
}

// Master's rows over a split bridge's whole range, joined the way the bridge
// route joins two verses (mergeVerseObjects) — what rule 4 of computeVerseMerge
// measures alignment against for the anchor (VerseMergeInput.theirsForAlignment).
// null when any part is not a { verseObjects: [...] } tree: the merge then
// treats it as unparseable and refuses, the fail-closed direction.
function joinVerseContentJson(parts: string[]): string | null {
  let acc: unknown[] | null = null;
  for (const p of parts) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(p);
    } catch {
      return null;
    }
    if (!hasVerseObjectsArray(parsed)) return null;
    const vos = (parsed as { verseObjects: unknown[] }).verseObjects;
    acc = acc === null ? [...vos] : mergeVerseObjects(acc, vos);
  }
  return acc === null ? null : JSON.stringify({ verseObjects: acc });
}

// Issue #728: the statements for ONE structural adoption, in batch order —
// anchor UPDATE, its audit row, then (write, audit) per absorbed or recreated
// row. See step 7s in applyVerseRows for the no-overlap argument these guards
// carry, and verses.ts's bridge/split routes for the in-app twins.
function buildStructureAdoptionStmts(
  env: Env,
  book: string,
  bibleVersion: string,
  userId: number | null,
  now: number,
  door43: string,
  aw: StructureAnchorWrite,
): D1PreparedStatement[] {
  const ad = aw.adoption;
  const action = ad.kind === "bridge" ? "sync_bridge" : "sync_split";
  const anchorKey = `${book}/${ad.chapter}/${ad.anchor.verse}/${bibleVersion}`;
  const newVersion = aw.oldVersion + 1;
  const stmts: D1PreparedStatement[] = [];

  // Anchor UPDATE. Binds: ?1 content ?2 plain ?3 verse_end ?4 now ?5 book ?6
  // chapter ?7 verse ?8 bible_version ?9 read version ?10-12 provenance, then
  // for a bridge (verse, version) per absorbed row from ?13. The pristine path's
  // own guard (updated_by IS NULL) is kept on top of the version CAS; the
  // AI-reseed path's reclaim (updated_by = NULL) is kept too.
  const guards: string[] = [];
  const extra: unknown[] = [];
  if (aw.mode === "pristine") guards.push("AND updated_by IS NULL");
  if (ad.kind === "bridge") {
    let p = 13;
    const inList: string[] = [];
    for (const row of ad.absorbed) {
      guards.push(
        `AND EXISTS (SELECT 1 FROM verses WHERE book = ?5 AND chapter = ?6 AND bible_version = ?8 AND verse = ?${p} AND version = ?${p + 1})`,
      );
      inList.push(`?${p}`);
      extra.push(row.verse, row.version);
      p += 2;
    }
    // Nothing else may sit in the widened range: a row that appeared between
    // the read and this batch is neither absorbed nor accounted for.
    guards.push(
      `AND NOT EXISTS (SELECT 1 FROM verses WHERE book = ?5 AND chapter = ?6 AND bible_version = ?8
                         AND verse > ?7 AND verse <= ?3 AND verse NOT IN (${inList.join(", ")}))`,
    );
  }
  const reclaim = aw.mode === "ai_reseed" ? "updated_by = NULL, " : "";
  stmts.push(
    env.DB.prepare(
      `UPDATE verses
          SET content_json = ?1, plain_text = ?2, verse_end = ?3, ${reclaim}version = version + 1,
              updated_at = ?4, ${provenanceSet(10)}
        WHERE book = ?5 AND chapter = ?6 AND verse = ?7 AND bible_version = ?8
          AND version = ?9 ${guards.join(" ")}`,
    ).bind(
      aw.contentJson, aw.plainText, ad.anchorMaster.verseEnd, now, book, ad.chapter, ad.anchor.verse, bibleVersion, aw.oldVersion,
      ...provenanceValues({ action, source: "dcs_sync", actor: door43 }),
      ...extra,
    ),
  );
  // Anchor audit: 'update' like every reimport content write (the payload's
  // verse_end records the grouping change). Deliberately NOT 'bridge'/'split':
  // those actions mean a HUMAN restructured in the app, and are what
  // planStructure reads to classify a structure as local.
  stmts.push(
    env.DB.prepare(
      `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, source)
       SELECT 'verse', ?1, ?2, ?3, ?4, ?5, 'update', ?6, ?7 WHERE changes() > 0`,
    ).bind(
      anchorKey, book, userId, aw.oldVersion, newVersion,
      JSON.stringify({ plain_text: aw.plainText, content: aw.contentJson, verse_end: ad.anchorMaster.verseEnd }),
      REIMPORT_SOURCE,
    ),
  );

  // Absorbed rows: DELETE under the row's own CAS AND the anchor now covering
  // it at its new version; audit 'delete' with the content (mirror of
  // verses.ts's bridge route — prev_version = the deleted version, new_version
  // NULL, payload { content, absorbed_into }). source is the sync's, so a
  // later recreation of this key never reads the row as a human edit.
  for (const row of ad.absorbed) {
    let content: unknown = row.content_json;
    try {
      content = JSON.parse(row.content_json);
    } catch {
      /* keep the raw string — still recoverable */
    }
    stmts.push(
      env.DB.prepare(
        `DELETE FROM verses
          WHERE book = ?1 AND chapter = ?2 AND verse = ?3 AND bible_version = ?4 AND version = ?5
            AND EXISTS (SELECT 1 FROM verses
                         WHERE book = ?1 AND chapter = ?2 AND bible_version = ?4
                           AND verse = ?6 AND version = ?7 AND verse_end >= ?8)`,
      ).bind(book, ad.chapter, row.verse, bibleVersion, row.version, ad.anchor.verse, newVersion, verseRangeEnd(row)),
    );
    stmts.push(
      env.DB.prepare(
        `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, source)
         SELECT 'verse', ?1, ?2, ?3, ?4, NULL, 'delete', ?5, ?6 WHERE changes() > 0`,
      ).bind(
        `${book}/${ad.chapter}/${row.verse}/${bibleVersion}`, book, userId, row.version,
        JSON.stringify({ content, plain_text: row.plain_text, verse_end: row.verse_end, absorbed_into: ad.anchor.verse }),
        REIMPORT_SOURCE,
      ),
    );
  }

  // Recreated rows: INSERT master's verse at the shared version floor (#727),
  // only while the anchor at its new version no longer covers it and no other
  // row does either. Binds ?1-?10 as the pristine INSERT (so
  // REIMPORT_INSERT_VERSE_VERSION_SQL's ?1/?2/?3/?5 line up), then ?11 anchor
  // verse, ?12 anchor new version. The audit row re-evaluates the same floor.
  for (const m of ad.recreated) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text,
           version, last_change_action, last_change_source, last_change_actor)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7,
           ${REIMPORT_INSERT_VERSE_VERSION_SQL},
           ?8, ?9, ?10
          WHERE EXISTS (SELECT 1 FROM verses
                         WHERE book = ?1 AND chapter = ?2 AND bible_version = ?5
                           AND verse = ?11 AND version = ?12 AND COALESCE(verse_end, verse) < ?3)
            AND NOT EXISTS (SELECT 1 FROM verses
                             WHERE book = ?1 AND chapter = ?2 AND bible_version = ?5
                               AND verse <= COALESCE(?4, ?3) AND COALESCE(verse_end, verse) >= ?3)
         ON CONFLICT(book, chapter, verse, bible_version) DO NOTHING`,
      ).bind(
        book, ad.chapter, m.verse, m.verseEnd, bibleVersion, m.contentJson, m.plainText,
        ...provenanceValues({ action, source: "dcs_sync", actor: door43 }),
        ad.anchor.verse, newVersion,
      ),
    );
    stmts.push(
      env.DB.prepare(
        `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, source)
         SELECT 'verse', ?1, ?2, ?3, NULL,
           ${REIMPORT_LOG_VERSE_VERSION_SQL},
           'create', ?4, ?5
          WHERE changes() > 0`,
      ).bind(
        `${book}/${ad.chapter}/${m.verse}/${bibleVersion}`, book, userId,
        JSON.stringify({ plain_text: m.plainText, content: m.contentJson }), REIMPORT_SOURCE,
        ad.chapter, m.verse, bibleVersion,
      ),
    );
  }
  return stmts;
}

// Issue #1137: one structure component's statements as the CAS batch sends
// them: buildStructureAdoptionStmts's anchor write and its edit_log row, then
// ONE settleLandedConflictStmt for the anchor and every absorbed row, then the
// rest (per absorbed row: delete, log; per recreated row: insert, log).
// Results: anchor at +0, absorbed row j at +3 + 2j, recreated row j at
// +3 + 2(absorbed + j). The settle is gated on the anchor's log row, and that
// is exact for the absorbed rows too: within the batch's one transaction the
// anchor lands only if every absorbed row is still at its read version
// (buildStructureAdoptionStmts's bridge guards), and each delete then needs
// only that and the anchor at its new version, covering it. One statement,
// not one per row (#1137 review C1), so a component costs one more than
// before: 3 + 2 × (absorbed + recreated), at most 83 for
// MAX_STRUCTURE_COMPONENT_ROWS (40), under D1's 100 per batch. The statement
// after the settle (an absorbed delete or a recreated insert) does not read
// changes().
function structureComponentSize(aw: StructureAnchorWrite): number {
  return 3 + 2 * (aw.adoption.absorbed.length + aw.adoption.recreated.length);
}

function structureComponentStmts(
  env: Env,
  book: string,
  bibleVersion: string,
  resource: string,
  userId: number | null,
  now: number,
  door43: string,
  aw: StructureAnchorWrite,
): D1PreparedStatement[] {
  const built = buildStructureAdoptionStmts(env, book, bibleVersion, userId, now, door43, aw);
  const ad = aw.adoption;
  const settle = settleLandedConflictStmt(env, book, resource, [
    { chapter: ad.chapter, verse: ad.anchor.verse },
    ...ad.absorbed.map((row) => ({ chapter: ad.chapter, verse: row.verse })),
  ]);
  return [built[0], built[1], settle, ...built.slice(2)];
}

export const structureComponentForTest = { size: structureComponentSize, stmts: structureComponentStmts };

/**
 * The SELECT applyVerseRows uses to read the current rows of the verses it is
 * about to apply. `?1` book, `?2` bible_version, `?3..` the chapters. When
 * `merge` is set (a confirmed export watermark exists) the merge-ancestor
 * columns are appended; they bind the boundary at `?(chapterCount + 3)` (an
 * edit_log id when `merge.idBoundary`, else a unix time) and the baseline
 * boundary (a unix time) right after it. Exported for verseReadPlan.test.mjs.
 */
export function existingVerseRowsSql(
  chapterCount: number,
  merge: { idBoundary: boolean } | null,
): string {
  const chPlaceholders = Array.from({ length: chapterCount }, (_, i) => `?${i + 3}`).join(", ");
  // Issue #1386: base_payload and base_row_exists name edit_log_row. Their
  // `OR (action = 'baseline' AND created_at < ?)` arm is indexable on its own
  // through edit_log_kind_action_created (migration 0073, for the sweep), so
  // without the hint SQLite plans a MULTI-INDEX OR whose baseline arm walks
  // every kind='verse' baseline row in the table for each verse, then filters
  // on row_key. Measured on prod 2026-11-15, PSA ULT ch33 (23 verses): 153,179
  // rows read and 694 ms unhinted, 61 rows and 0.5 ms hinted, same result. At
  // that cost the nightly's chunk steps tripped "D1 DB is overloaded". Pinned
  // by verseReadPlan.test.mjs.
  const boundaryParam = chapterCount + 3;
  const baseBoundary = merge?.idBoundary ? `id <= ?${boundaryParam}` : `created_at < ?${boundaryParam}`;
  const sinceBoundary = merge?.idBoundary ? `id > ?${boundaryParam}` : `created_at >= ?${boundaryParam}`;
  // Issue #537: `pipelineImport.ts` writes a content-bearing `action='baseline'`
  // row (the pre-AI content) whose `created_at` is deliberately back-dated to
  // that content's own timestamp, but whose `id` is assigned at AI-run time —
  // so a baseline row's id is NOT chronological with its content, and the
  // id-based `baseBoundary` above wrongly excludes it even when its real,
  // back-dated timestamp predates the watermark. `baseline` rows are therefore
  // matched on a parallel, always-timestamp boundary (never the id boundary,
  // which cannot see them correctly). base_payload orders the combined
  // candidates by `created_at DESC, id DESC` rather than `id DESC` alone —
  // for the pre-existing `create`/`update` candidates this is equivalent (id
  // is monotonic with created_at within one row's real-time history), and it
  // lets a `baseline` row compete honestly against them for "most recent
  // ancestor at/before the watermark". Measured against prod: 186 of 190
  // verses that were permanently `keep_no_base` recover a real ancestor this
  // way (see issue #537's comment thread for the corpus table).
  const baselineBoundaryParam = boundaryParam + 1;
  // Issue #727: `'bridge'` and `'split'` (verses.ts) are content-bearing —
  // their payload holds the verse's full content at that version, in the same
  // object shape verseHistory.ts's normalizeContent already absorbs — and
  // human-authored (source NULL). They belong in BOTH sub-selects: as an
  // ancestor candidate for base_payload (a bridge's payload is the last state
  // both sides agreed on when nothing else was written since), and as the
  // newest content row for latest_source (a human bridging an AI-drafted verse
  // takes ownership of it; left out, the AI 'update' beneath it was the newest
  // visible row and the verse re-seeded wholesale from master, un-bridging it).
  // The TSV latest_source copies elsewhere in this file are untouched — those
  // actions never occur on tn/tq/twl rows.
  const mergeCols =
    merge != null
      ? `,
            (SELECT payload_json FROM edit_log INDEXED BY edit_log_row
               WHERE kind = 'verse'
                 AND row_key = ?1 || '/' || chapter || '/' || verse || '/' || ?2
                 AND (book = ?1 OR book IS NULL)
                 AND (
                   (action IN ('create', 'update', 'bridge', 'split') AND ${baseBoundary})
                   OR (action = 'baseline' AND created_at < ?${baselineBoundaryParam})
               )
               ORDER BY created_at DESC, id DESC LIMIT 1) AS base_payload,
            EXISTS (
              SELECT 1 FROM edit_log INDEXED BY edit_log_row
               WHERE kind = 'verse'
                 AND row_key = ?1 || '/' || chapter || '/' || verse || '/' || ?2
                 AND (book = ?1 OR book IS NULL)
                 AND (
                   (action IN ('create', 'update', 'bridge', 'split') AND ${baseBoundary})
                   OR (action = 'baseline' AND created_at < ?${baselineBoundaryParam})
                 )
            ) AS base_row_exists,
            -- Issue #1472: new_version of the newest content-or-repair row
            -- at/below the boundary when that row is a data repair's
            -- 'restore_master_verse' (payload carries no content), else NULL.
            -- See repairedToMasterBase. One action IN arm, no OR: no
            -- MULTI-INDEX OR to fear, and the hint keeps it on edit_log_row.
            (SELECT CASE WHEN action = 'restore_master_verse' THEN new_version END
               FROM edit_log INDEXED BY edit_log_row
               WHERE kind = 'verse'
                 AND row_key = ?1 || '/' || chapter || '/' || verse || '/' || ?2
                 AND (book = ?1 OR book IS NULL)
                 AND action IN ('create', 'update', 'bridge', 'split', 'restore_master_verse')
                 AND ${baseBoundary}
               ORDER BY created_at DESC, id DESC LIMIT 1) AS restore_master_version,
            EXISTS (
              SELECT 1 FROM edit_log
               WHERE kind = 'verse'
                 AND row_key = ?1 || '/' || chapter || '/' || verse || '/' || ?2
                 AND (book = ?1 OR book IS NULL)
                 AND source IS NULL
                 -- Issue #537 fallout: a 'baseline' row is pipelineImport.ts's
                 -- own pre-AI snapshot (user_id NULL, source NULL, but never a
                 -- human touching the row), and its id is assigned at AI-run
                 -- time regardless of how old its (back-dated) content is. Left
                 -- unfiltered, recovering it as base_payload above would ALSO
                 -- make it satisfy this "human edited since export" probe on
                 -- its own id, defeating the clean case-5 adopt in
                 -- computeVerseMerge and forcing every recovered-ancestor verse
                 -- through the conflict-flagged both_changed path for no real
                 -- reason — D1 never moved. Excluded here the same way it is
                 -- deliberately INCLUDED, on its own timestamp boundary, above.
                 AND action <> 'baseline'
                 AND ${sinceBoundary}
            ) AS human_edit_after_export,
            (SELECT id FROM edit_log
               WHERE kind = 'verse'
                 AND row_key = ?1 || '/' || chapter || '/' || verse || '/' || ?2
                 AND (book = ?1 OR book IS NULL)
                 AND action IN ('bridge', 'split')
               ORDER BY id DESC LIMIT 1) AS structural_edit_id,
            (SELECT created_at FROM edit_log
               WHERE kind = 'verse'
                 AND row_key = ?1 || '/' || chapter || '/' || verse || '/' || ?2
                 AND (book = ?1 OR book IS NULL)
                 AND action IN ('bridge', 'split')
               ORDER BY id DESC LIMIT 1) AS structural_edit_at`
      : "";
  return `SELECT chapter, verse, content_json, plain_text, verse_end, version, updated_by,
            (SELECT source FROM edit_log
               WHERE kind = 'verse'
                 AND row_key = ?1 || '/' || chapter || '/' || verse || '/' || ?2
                 AND (book = ?1 OR book IS NULL)
                 AND action IN ('create', 'update', 'bridge', 'split')
               ORDER BY id DESC LIMIT 1) AS latest_source${mergeCols}
       FROM verses
      WHERE book = ?1 AND bible_version = ?2 AND chapter IN (${chPlaceholders})`;
}

async function applyVerseRows(
  env: Env,
  book: string,
  bibleVersion: "ULT" | "UST",
  verses: VerseExtract[],
  userId: number | null,
  cutoff: MergeCutoff | null,
  // FIX 3: whether the master-adoption lane-reopen step (7a below) should
  // fire the best-effort broadcastChapter live-tab notification. The DELETE
  // that actually reopens the checkoff (the correctness-bearing half) always
  // runs regardless of this flag — see reopenLaneChecksBulk. true for the
  // user-triggered path (reimportVersesForChapter, inside runReimport —
  // someone IS watching that request). false for the nightly chunked path
  // (reimportStagedChunk) — WS messages are hints (CLAUDE.md) and nobody has
  // a tab open at 05:30 UTC, so there is nothing to notify and this
  // eliminates that path's broadcast subrequests entirely rather than
  // relying on a per-call cap. Defaults true so any caller that forgets to
  // pass it keeps the pre-existing (safer, notifying) behavior.
  broadcastLaneReopens: boolean = true,
  // Issue #1137: names this logical run, stable across Workflow step retries
  // (the nightly path passes one per Workflow run and book). It marks the
  // speculative verse_merge_conflicts rows step 6b writes, so 7b and a retry's
  // roll-back (rollBackDeadAttemptConflicts) settle only this run's own.
  // Omitted (a UI pull, which is never retried), the call mints its own.
  runId?: string,
): Promise<ReimportCounts> {
  const counts = zeroCounts();
  if (verses.length === 0) return counts;
  const run = runId ?? crypto.randomUUID();

  // Heal AI-mangled U+FFFD source attributes before the diff so we never write
  // (or no-op against) upstream's garbled bytes. No-op + zero extra reads unless
  // an incoming verse actually carries the defect.
  await healIncomingReplacementChars(env, book, bibleVersion, verses);

  const now = Math.floor(Date.now() / 1000);
  // #686, hoisted once per call for the same reason as applyTsvRows's copy: the
  // lineage is per (book, resource) per run, so the value is identical for
  // every verse here and the per-row form re-ran the name sanitation for each.
  const door43 = door43Actor(cutoff?.lineage);

  // 1. Read the current rows for exactly these verses' chapters in ONE query
  //    (callers pass a single chapter's verses, so the IN list is tiny).
  const chapters = [...new Set(verses.map((v) => v.chapter))];

  // 1a. FIX 1: the verse-merge ancestor cutoff for this (book, resource) —
  // passed in by the caller (getMasterConfirmedAt), which reads it ONCE per
  // run/step rather than once per chapter (see runReimport / reimportStagedChunk).
  // NULL means never positively confirmed in master: skip the merge entirely
  // below and leave today's edited-verse handling
  // (reconcileEditedVerseSourceAttrs) exactly as it was — identical to the
  // pre-fix "no watermark row" behavior, never treated as "nothing changed".
  const resource = bibleVersion.toLowerCase();
  const lastExportAt = cutoff?.confirmedAt ?? null;
  // Door43 master is authoritative for a locked book (verseMerge.ts step 3b).
  // Read here, just before the row read below, not carried on the cutoff: the
  // cutoff can be minutes old in the chunked nightly, and a lock or unlock in
  // between must be honored. An app edit after the row read is caught by the
  // adoption's version CAS. Not caught: a failed read fails this apply like
  // the row read would, so the Workflow step retries instead of the run
  // quietly merging a locked book as unlocked and stamping the watermark.
  const bookLocked = lastExportAt != null && (await effectiveBookLock(env, book)) != null;
  // P1.3: precise id boundary when present; both sub-selects swap to it together.
  const masterEditId = cutoff?.editId ?? null;

  // The two merge-ancestor sub-selects are appended only when a watermark
  // exists, so a book/resource with no successful export ever pays no extra
  // read and behaves identically to before this change. When a precise id
  // boundary exists (P1.3) both sub-selects cut on `id <= / > ?N` instead of
  // `created_at < / >= ?N`, so a same-second-as-the-export-read edit is
  // attributed correctly; ?N carries either value.
  const boundaryBind = masterEditId != null ? masterEditId : lastExportAt;
  const existingBind: unknown[] =
    lastExportAt != null
      ? [book, bibleVersion, ...chapters, boundaryBind, lastExportAt]
      : [book, bibleVersion, ...chapters];
  const existingRs = await env.DB.prepare(
    existingVerseRowsSql(chapters.length, lastExportAt != null ? { idBoundary: masterEditId != null } : null),
  )
    .bind(...existingBind)
    .all<ExistingVerseRow>();
  const existing = new Map<string, ExistingVerseRow>();
  for (const r of existingRs.results) existing.set(`${r.chapter}:${r.verse}`, r);


  // 2. Diff in memory. Stage a write only for verses that are new or
  //    pristine-and-changed; count no-ops / edited rows straight from the
  //    read. inserted/updated are tallied per-statement from meta.changes once
  //    each chunk's batch commits (see step 3) — never assumed up front, since
  //    an INSERT can lose an ON CONFLICT DO NOTHING race and an UPDATE can lose
  //    its `updated_by IS NULL` guard to a concurrent edit.
  let pristineWrites: Array<{
    v: VerseExtract;
    isInsert: boolean;
    stmt: D1PreparedStatement;
    // The audit row, gated on SQL-side `changes() > 0` (not a JS check after
    // the fact) so it MUST land in the exact same batch() call as `stmt`,
    // immediately after it — D1 batches are transactional, so this keeps the
    // write and its audit row atomic: either both commit or neither does.
    // Splitting them into two separate batch() calls (write batch, then a
    // JS-gated log batch) was tried and reverted — a log-batch failure after
    // a landed write batch left version-bumped verses with no edit_log row,
    // and the per-row fallback couldn't recover them (it would see the
    // content already matching and count a no-op). See step 3 below.
    logStmt: D1PreparedStatement;
  }> = [];
  // Edited verses whose source-owned alignment attrs were reconciled from master
  // (target text + grouping unchanged). Written in a separate version-CAS batch.
  // `d1Json` / `d1VerseEnd` are D1's side as read, for step 4a's second look.
  let sourceReconciles: Array<{
    v: VerseExtract; mergedJson: string; oldVersion: number; plainText: string | null;
    d1Json: string; d1VerseEnd: number | null;
  }> = [];
  // AI-only verses (updated_by set but written by the AI pipeline, never
  // human-edited) to re-seed fully from master + reclaim to master-owned. Written
  // in a version-CAS batch below (the main batch's UPDATE guards on
  // `updated_by IS NULL`, which an AI-only verse fails). Counted `reimported_ai`.
  let aiReseeds: Array<{ v: VerseExtract; oldVersion: number }> = [];
  // Edited verses whose content is being ADOPTED from master via
  // computeVerseMerge (master moved out-of-band on Door43, D1 did not — or
  // both moved and master wins with a flagged conflict). Written in a
  // separate version-CAS batch below; updated_by is deliberately left set
  // (see the write batch's comment). See verseMerge.ts / the 1CH incident.
  let masterAdoptions: Array<{
    v: VerseExtract;
    oldVersion: number;
    merge: VerseMergeResult;
    // #788's evidence-gated exception for a human Door43 whitespace-only edit.
    // Kept explicit rather than inferred from merge.reason when the CAS lands,
    // so the counter remains tied to an actual write, never just a decision.
    cosmeticHuman: boolean;
    plainText: string | null;
    // FIX 8: D1's content before this adoption, so the lane-reopen decision
    // (lanesToReopenOnVerseEdit) can tell whether the adoption actually
    // changed a word, same as verses.ts's PATCH route does for a normal save.
    beforeContentJson: string;
    // FIX A / Task 3: D1's plain_text before this adoption, so the reopen
    // step can additionally skip when the ADOPTED text is identical to what
    // was already there (a spurious "adopt" purely from render→reparse
    // churn — e.g. the occurrence/nextChar artifacts FIX A closes at the
    // content_json level — must not delete a checker's text sign-off for a
    // change that never touched the verse's actual text).
    beforePlainText: string | null;
    // D1's verse_end before this adoption. Carried for the same reason as the
    // two above, but for the no-change guard in step 7 rather than the lane
    // reopen: the adoption write sets content_json, plain_text AND verse_end, so
    // all three have to be compared before it can be called a no-op (issue #539).
    beforeVerseEnd: number | null;
    // Master's content as it arrived, before step 6 canonizes `v.contentJson`
    // in place. The no-op guard needs it to tell a mark-order-only difference
    // (issue #977) from a source fix that canonize folded back.
    rawMasterContentJson: string;
  }> = [];
  // Issue #609 (review F6): the `chapter:verse` refs whose write this run
  // suppressed as a normalized no-op. The user-triggered path reports the COUNT in
  // the snackbar, but the nightly cron has no snackbar and nobody watching — a
  // counter alone in a Workflow step result cannot tell an operator WHICH verses
  // the sync declined to adopt, which is the first thing anyone debugging "Door43
  // says X and the app says Y" needs. Logged (capped) at the end of the diff,
  // mirroring the #539 no-op guard's own log. Diagnostic only: gates nothing.
  const suppressedRefs: string[] = [];
  // Verses needing a durable record after this run's merge — EVERY landed
  // adoption ("adopt" | "adopt_conflict"), every alignment refusal
  // ("keep_alignment_refused"), and every edited verse whose source-owned
  // `\zaln-s` fix on master couldn't be uniquely reconciled
  // ("source_attr_divergent" — kept D1, nothing overwritten, adopted:false).
  // FIX 2: a clean "adopt" is included here too
  // (not just the two that need human judgment) so every overwrite of
  // human-owned text has a recovery pointer — see recordVerseMergeConflicts.
  // The human-facing banner (raiseVerseMergeConflictAlert) still filters this
  // down to only "adopt_conflict"/"keep_alignment_refused" so it stays
  // actionable; see the book-level call sites.
  // `overwrittenVersion` is the version a human can find the replaced text at
  // in that verse's history — so it is only meaningful when we actually
  // overwrote something. It stays null on a refusal (we kept D1; nothing was
  // replaced), and an adopted row is only PERSISTED once its version-CAS write
  // is confirmed to have landed (FIX 3: the tentative row written before the
  // batch is deleted again if the CAS is lost) — claiming we overwrote a
  // version we did not would point a reviewer at the wrong text.
  const mergeConflicts: Array<{
    chapter: number;
    verse: number;
    action: string;
    reason: string;
    overwrittenVersion: number | null;
    alignment: VerseMergeResult["alignment"] | null;
    adopted: boolean;
    // See issue #507's version guard on UPSERT_VERSE_MERGE_CONFLICT_SQL.
    observedVersion: number | null;
  }> = [];
  // Issue #789: verses this run measured as `keep_converged` /
  // `keep_master_unchanged` — computeVerseMerge's two clean outcomes, which
  // (unlike every action pushed to mergeConflicts above) never mint or
  // re-record a verse_merge_conflicts row of their own. Passed to
  // resolveConvergedVerseMergeConflicts after the loop below, which resolves
  // any STANDING keep_alignment_refused / source_attr_divergent /
  // keep_local_structure row for exactly these refs — see that function's doc
  // comment for why the whole set is collected here rather than checked
  // per-verse against the backlog inline.
  const convergedRefs: Array<{ chapter: number; verse: number }> = [];
  // 2-pre. Issue #728: reconcile verse-bridge STRUCTURE as its own dimension,
  // per chapter, BEFORE any content decision. See verseStructure.ts's header for
  // the design (#726) and the four shapes. This replaces PR #721's `bridgeCover`
  // skip, which handled only the local-bridge shape and could not tell a local
  // bridge from an exported one a human had since un-bridged on Door43 — that
  // edit was skipped here and silently reverted by the next export.
  const structuralEdits = new Map<string, StructuralEdit>();
  for (const r of existingRs.results) {
    if (r.structural_edit_id != null) {
      structuralEdits.set(structureKey(r.chapter, r.verse), {
        id: Number(r.structural_edit_id),
        createdAt: Number(r.structural_edit_at ?? 0),
      });
    }
  }
  const plan = planStructure(existingRs.results, verses, cutoff, structuralEdits, bookLocked);
  counts.structure_unclassified += plan.unclassified;
  counts.structure_kept_local += plan.keptLocal.length;
  counts.structure_refused += plan.conflicts.length;
  // Anchors — each adoption's start row — keyed like `existing`. The content
  // loop below DECIDES each anchor through its ordinary path (pristine /
  // AI-reseed / computeVerseMerge, so an un-bridge with unchanged words is a
  // clean adopt and an app edit since the export keeps its adopt_conflict
  // recovery pointer); step 7s then performs the write, under guards that hold
  // the component's absorbed/recreated rows still at the same time.
  const anchorByKey = new Map<string, StructureAdoption<ExistingVerseRow, VerseExtract>>();
  for (const a of plan.adoptions) anchorByKey.set(structureKey(a.chapter, a.anchor.verse), a);
  // A standing keep_local_structure row must retire when the two sides later
  // have the same range again, even if this verse is pristine and therefore
  // never enters computeVerseMerge's edited-row convergence branch. Any key
  // owned by the plan is still divergent or being adopted and is excluded.
  const structurallyConvergedRefs: Array<{ chapter: number; verse: number }> = [];
  for (const v of verses) {
    const key = structureKey(v.chapter, v.verse);
    const ex = existing.get(key);
    if (
      ex != null &&
      (ex.verse_end ?? null) === (v.verseEnd ?? null) &&
      !plan.skipMasterKeys.has(key) &&
      !anchorByKey.has(key)
    ) {
      structurallyConvergedRefs.push({ chapter: v.chapter, verse: v.verse });
    }
  }
  // For a 'split' anchor, what rule 4 of computeVerseMerge measures alignment
  // against: master's rows over the bridge's WHOLE range, joined the way the
  // bridge route joins verses. Verse-to-verse, every un-bridge would look like
  // losing half its alignment — see VerseMergeInput.theirsForAlignment.
  const structureAlignmentTheirs = new Map<string, string>();
  for (const a of plan.adoptions) {
    if (a.kind !== "split") continue;
    const joined = joinVerseContentJson([a.anchorMaster, ...a.recreated].map((m) => m.contentJson));
    if (joined != null) structureAlignmentTheirs.set(structureKey(a.chapter, a.anchor.verse), joined);
  }
  // Anchors whose content merge decided NOT to adopt, so step 7s can tell
  // "the content path refused" from "the content path staged a write", and so
  // a keep_converged anchor (same words, different grouping) still has its
  // structure adopted.
  const anchorKeep = new Map<string, VerseMergeResult>();
  const structureSkippedRefs: string[] = [];
  // keep_local_structure flags for refused components. PRECEDENCE with content
  // flags — verse_merge_conflicts is unique per (book, resource, chapter, verse):
  // a structure flag is only ever pushed for a verse the content loop SKIPS
  // (a refused or kept-local component skips every master row it covers), or,
  // for an anchor whose content merge refused (step 7s), only when the content
  // path pushed no row of its own for that verse. The two never collide.
  for (const c of plan.conflicts) {
    mergeConflicts.push({
      chapter: c.chapter,
      verse: c.verse,
      action: "keep_local_structure",
      reason: c.reason,
      overwrittenVersion: null,
      alignment: null,
      adopted: false,
      observedVersion: c.observedVersion,
    });
    console.warn("reimport: kept D1's verse structure over master's (issue #728)", {
      book, bibleVersion, chapter: c.chapter, verse: c.verse, verseEnd: c.verseEnd, reason: c.reason,
    });
  }
  // master_moved_under_local_bridge. A LOCAL bridge hides master's per-verse
  // rows until the export publishes it; if master's text for one of those
  // verses moved meanwhile, the export writes the bridge over that edit and
  // nothing would say so. Compare each hidden master verse to the ancestor we
  // published: for the start verse that is the row's base_payload (newest
  // content row at/below the boundary — pre-bridge, for a local bridge); for an
  // absorbed verse it is the bridge's own 'delete' audit payload (verses.ts),
  // read in ONE query per ≤WRITE_BATCH keys and only when a local bridge exists
  // at all — a normal night pays nothing. No recoverable ancestor → no evidence
  // → no flag (the keep_no_base posture; the count still says a bridge was kept).
  //
  // Review F4: base_payload is NULL for a start verse the bootstrap import
  // wrote (no edit_log row at all) and nobody edited before bridging — the
  // common shape, since the import writes no audit rows. The same query then
  // also fetches the newest 'bridge' row on that key: since this fix the bridge
  // route stores `start_before`, the start row's content before the merge,
  // which is that verse's last published state when nothing else was written
  // below the boundary. Only taken when that row IS the key's newest structural
  // edit and is itself local (isAboveBoundary — the planner's own test), so an
  // exported bridge's pre-merge text can never pose as the ancestor of a master
  // range that still agrees with it. A local edit above the boundary that
  // preceded the bridge would make start_before post-edit text and a flag
  // spurious — accepted: a spurious review flag on a kept structure is the
  // fail-safe direction, a silent export over Door43's moved text is not.
  // Pre-fix bridge rows carry no start_before → no evidence → no flag, as before.
  {
    const lookups: Array<{
      chapter: number; m: VerseExtract; observedVersion: number | null;
      kind: "absorbed" | "start"; structuralEditId?: number;
    }> = [];
    for (const kl of plan.keptLocal) {
      for (const m of kl.masterVerses) {
        const same = kl.d1Rows.find((r) => r.verse === m.verse);
        if (same) {
          const loggedAncestor = verseContentJsonFromPayload(same.base_payload ?? null);
          const renderedAncestor = Number(same.base_row_exists ?? 0) === 0
            ? cutoff?.confirmedVerseBases?.get(`${kl.chapter}:${m.verse}`) ?? null
            : null;
          const ancestor =
            repairedToMasterBase(same, bookLocked, cutoff?.confirmedVerseBases, kl.chapter, m.verse) ??
            loggedAncestor ?? renderedAncestor;
          if (ancestor != null) {
            if (!verseContentConverged(ancestor, m.contentJson)) {
              mergeConflicts.push({
                chapter: kl.chapter, verse: m.verse, action: "keep_local_structure",
                reason: "master_moved_under_local_bridge", overwrittenVersion: null, alignment: null,
                adopted: false, observedVersion: same.version,
              });
            }
          } else if (isBridge(same) && same.structural_edit_id != null && cutoff != null) {
            const e = structuralEdits.get(structureKey(kl.chapter, same.verse));
            if (e && isAboveBoundary(e, cutoff)) {
              lookups.push({ chapter: kl.chapter, m, observedVersion: same.version, kind: "start", structuralEditId: e.id });
            }
          }
        } else {
          const cover = kl.d1Rows.find((r) => r.verse < m.verse && verseRangeEnd(r) >= m.verse);
          lookups.push({ chapter: kl.chapter, m, observedVersion: cover?.version ?? null, kind: "absorbed" });
        }
      }
    }
    if (lookups.length > 0) {
      // Newest row per (action, key): 'delete' for an absorbed verse, 'bridge'
      // for a start verse. One row's action never answers for the other.
      const payloads = new Map<string, { id: number; payload_json: string | null }>();
      for (let i = 0; i < lookups.length; i += WRITE_BATCH) {
        const slice = lookups.slice(i, i + WRITE_BATCH);
        const keys = slice.map((l) => `${book}/${l.chapter}/${l.m.verse}/${bibleVersion}`);
        const ph = keys.map((_, j) => `?${j + 2}`).join(", ");
        const rs = await env.DB.prepare(
          `SELECT id, action, row_key, payload_json FROM edit_log
            WHERE kind = 'verse' AND action IN ('delete', 'bridge') AND (book = ?1 OR book IS NULL)
              AND row_key IN (${ph})
            ORDER BY id DESC`,
        )
          .bind(book, ...keys)
          .all<{ id: number; action: string; row_key: string; payload_json: string | null }>();
        for (const r of rs.results ?? []) {
          const k = `${r.action}|${r.row_key}`;
          if (!payloads.has(k)) payloads.set(k, { id: Number(r.id), payload_json: r.payload_json });
        }
      }
      for (const l of lookups) {
        const rowKey = `${book}/${l.chapter}/${l.m.verse}/${bibleVersion}`;
        let ancestor: string | null = null;
        if (l.kind === "absorbed") {
          ancestor = verseContentJsonFromPayload(payloads.get(`delete|${rowKey}`)?.payload_json ?? null);
        } else {
          const br = payloads.get(`bridge|${rowKey}`);
          if (br && br.id === l.structuralEditId) ancestor = verseContentJsonFromPayload(br.payload_json, "start_before");
        }
        if (ancestor != null && !verseContentConverged(ancestor, l.m.contentJson)) {
          mergeConflicts.push({
            chapter: l.chapter, verse: l.m.verse, action: "keep_local_structure",
            reason: "master_moved_under_local_bridge", overwrittenVersion: null, alignment: null,
            adopted: false, observedVersion: l.observedVersion,
          });
        }
      }
    }
  }
  // Absorbed rows a human edited since the render: their text is about to be
  // DELETED (recoverable from the 'delete' audit row step 7s writes), so leave
  // the same adopt_conflict recovery pointer an overwritten verse gets. Pushed
  // BEFORE step 6b so the row is written speculatively like every adoption's;
  // step 7s adds the key to adoptionsApplied only when the DELETE lands, and 7b
  // deletes the speculative row otherwise.
  for (const a of plan.adoptions) {
    for (const row of a.absorbed) {
      if (Number(row.human_edit_after_export ?? 0) === 0) continue;
      mergeConflicts.push({
        chapter: a.chapter, verse: row.verse, action: "adopt_conflict", reason: "structure_absorbed_human_edit",
        overwrittenVersion: row.version, alignment: null, adopted: true, observedVersion: row.version,
      });
    }
  }
  for (const v of verses) {
    // Issue #728: a master verse the structure planner owns — hidden under a
    // kept-local / unclassified / refused component, or a range step 7s will
    // INSERT itself. Writing it here would put a second row under a verse a D1
    // bridge covers (the overlap shape the guards PR refuses to export).
    if (plan.skipMasterKeys.has(structureKey(v.chapter, v.verse))) {
      structureSkippedRefs.push(`${v.chapter}:${v.verse}`);
      continue;
    }
    const ex = existing.get(`${v.chapter}:${v.verse}`);
    if (!ex) {
      const rowKey = `${book}/${v.chapter}/${v.verse}/${bibleVersion}`;
      pristineWrites.push({
        v,
        isInsert: true,
        // #686: verse absent from D1 entirely — sync_merge, attributed to
        // whichever Door43 author this run's lineage measured.
        // Issue #727: `version` is NOT the column default. Before bridges no
        // verse row was ever deleted and recreated except by a full import;
        // now a bridge deletes the absorbed verse's row while master still
        // carries it, and this INSERT is how it can come back. Recreated at 1,
        // a stale `If-Match: 1` in a tab's outbox would pass CAS against it.
        // Start strictly above the verse's edit_log high-water instead — the
        // same expression SPLIT_INSERT_VERSES_RANGE_SQL uses (verseBridge.ts).
        // A verse with no history still starts at MAX(0, 0) + 1 = 1.
        stmt: env.DB.prepare(
          `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text,
             version, last_change_action, last_change_source, last_change_actor)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7,
             ${REIMPORT_INSERT_VERSE_VERSION_SQL},
             ?8, ?9, ?10)
           ON CONFLICT(book, chapter, verse, bible_version) DO NOTHING`,
        ).bind(
          book, v.chapter, v.verse, v.verseEnd, bibleVersion, v.contentJson, v.plainText,
          ...provenanceValues({ action: "sync_merge", source: "dcs_sync", actor: door43 }),
        ),
        // Conditional on the INSERT actually landing: ON CONFLICT DO NOTHING
        // means a verse that already exists (created between our read and
        // this batch) inserts 0 rows — don't log a phantom restorable v1.
        // new_version re-evaluates the same floor expression against edit_log
        // as it stood before this batch (no create row exists yet), so it
        // equals the row's version by construction — see verseVersionFloorSql.
        logStmt: env.DB.prepare(
          `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, source)
           SELECT 'verse', ?1, ?2, ?3, NULL,
             ${REIMPORT_LOG_VERSE_VERSION_SQL},
             'create', ?4, ?5
            WHERE changes() > 0`,
        ).bind(
          rowKey, book, userId, JSON.stringify({ plain_text: v.plainText, content: v.contentJson }), REIMPORT_SOURCE,
          v.chapter, v.verse, bibleVersion,
        ),
      });
      continue;
    }
    if (ex.updated_by != null) {
      // updated_by is set — but by WHOM? An AI-only verse (the AI pipeline wrote
      // it, no human has edited it since: latest content edit_log source is
      // ai_pipeline) is NOT translator-owned, so re-seed it fully from master and
      // reclaim it to master-owned (updated_by → NULL) — the fix for AI-generated
      // verses being wrongly reported "skipped (already edited)".
      const aiOnly = isReimportableRow({
        updated_by: ex.updated_by,
        latestSource: ex.latest_source ?? null,
        deleted_at: null,
        kind: "verse",
      });
      if (aiOnly) {
        if (
          ex.content_json === v.contentJson &&
          (ex.plain_text ?? null) === (v.plainText ?? null) &&
          (ex.verse_end ?? null) === (v.verseEnd ?? null)
        ) {
          counts.skipped_noop++;
        } else if (isNormalizedNoopVerseWrite(book, bibleVersion, ex, v)) {
          suppressedRefs.push(`${v.chapter}:${v.verse}`);
          // Issue #609. Raw bytes differ, the lens says nothing did. Skipping the
          // re-seed also skips its ownership reclaim (updated_by -> NULL), so this
          // verse stays AI-owned indefinitely — not just for one night, since
          // isReimportableRow routes it back here and reaches the same decision
          // until master or D1 actually moves. Stated plainly rather than sold as
          // harmless: the byte-equal branch directly above has always deferred the
          // reclaim the same way for the same class of verse, and nothing found
          // reads `verses.updated_by` for a verse in a way this changes (export's
          // offender provenance keys off edit_log's latest_source, which is
          // unaffected) — but this does extend that deferral to a wider set.
          counts.skipped_normalized++;
        } else {
          aiReseeds.push({ v, oldVersion: ex.version });
        }
        continue;
      }
      // Genuinely human-edited verse — but "edited in the app" and "master
      // never moved" are independent facts. computeVerseMerge attributes a
      // D1/master difference using the recovered ancestor: if master moved
      // out-of-band on Door43 (a maintainer's direct correction) and D1 did
      // not, that correction must be adopted instead of silently reverted by
      // the next export (the 1CH incident, 2026-08-11). Only attempted when
      // this book+resource has a master_confirmed_at watermark at all — see
      // 1a above.
      // WARM-UP, and it must not be silent. `master_confirmed_at` starts NULL
      // for every existing (book, resource) — migration 0045 adds the column
      // and deliberately does not backfill it, because there is no honest value
      // to invent: only the export can MEASURE that master holds our render.
      // Until the first export stamps it, the merge cannot run, this verse
      // keeps D1, and the export will revert master exactly as it did before
      // this fix. That is the pre-existing behavior rather than a new bug, but
      // it means the fix is INERT for a book+resource until one export cycle
      // observes convergence — so count it. An absent measurement that nobody
      // can see is how the watermark-laundering and stale-skip incidents got
      // missed (see STATE.md); leaving this uncounted would make "the merge
      // never fires on this book" indistinguishable from "nothing to merge".
      if (lastExportAt == null) {
        if (ex.content_json !== v.contentJson) counts.merge_unavailable++;
      }
      // Issue #641: the merge outcome, kept for the source-attr reconcile gate
      // below. null when no cutoff exists (no merge ran).
      let mergeAction: VerseMergeAction | null = null;
      if (lastExportAt != null) {
        // #790: bootstrap import writes no verse audit rows. If this verse's
        // first content row landed only after the confirmed boundary, the
        // ordinary fold has no ancestor even though the exact confirmed render
        // does. Use that render only when SQL proves there was NO eligible row
        // at/below the boundary; a present-but-bad payload must remain unknown.
        const loggedBase = verseContentJsonFromPayload(ex.base_payload ?? null);
        const confirmedBase = Number(ex.base_row_exists ?? 0) === 0
          ? cutoff?.confirmedVerseBases?.get(`${v.chapter}:${v.verse}`) ?? null
          : null;
        const merge = computeVerseMerge({
          base: repairedToMasterBase(ex, bookLocked, cutoff?.confirmedVerseBases, v.chapter, v.verse) ??
            loggedBase ?? confirmedBase,
          ours: ex.content_json,
          theirs: v.contentJson,
          humanEditedSinceExport: Number(ex.human_edit_after_export ?? 0) !== 0,
          // #540 item 2, narrowed per verse by #557. Always the helper, never
          // `cutoff.lineage.hasHumanCommit` — an incomplete walk must protect
          // master exactly like a found human commit, and only this function
          // knows that. The per-verse form answers the file-level question
          // unless a COMPLETE map of every human commit's hunks says this verse
          // is not one they touched: Rich's JER chapter 23 + 31 marker fixes
          // must not authorize reverting an app edit in chapter 40. `v.verseEnd`
          // is passed because a bridged row (`\v 14-15`) is ONE row covering two
          // verses — asking only about its start verse would leave it
          // unprotected when the human's hunk landed in the second half.
          masterMayHoldHumanEdit: masterMayHoldHumanEditForVerse(
            cutoff?.lineage,
            v.chapter,
            v.verse,
            v.verseEnd,
          ),
          // Issue #728: set only for the anchor of a bridge master has split.
          theirsForAlignment: structureAlignmentTheirs.get(structureKey(v.chapter, v.verse)),
          masterAuthoritative: bookLocked,
        });
        mergeAction = merge.action;
        // Issue #728: an anchor the content merge did NOT adopt — step 7s decides
        // whether the structure can still follow master (keep_converged) or the
        // component is kept whole and counted structure_refused.
        if (!merge.adopt && anchorByKey.has(structureKey(v.chapter, v.verse))) {
          anchorKeep.set(structureKey(v.chapter, v.verse), merge);
        }
        if (merge.action === "keep_no_base") {
          counts.merge_no_base++;
          // Name the verse, capped. keep_no_base writes no verse_merge_conflicts
          // row (that table only holds adjudicated outcomes), so without this the
          // banner's own admission — "a Door43-side change to them will still be
          // overwritten by tonight's export" — points at nothing a human can open.
          const refs = (counts.merge_no_base_refs ??= []);
          if (refs.length < NO_BASE_REF_CAP) refs.push(`${v.chapter}:${v.verse}`);
          // Issue #544: the SAME verse, uncapped, carrying its CURRENT D1
          // version (ex.version, not yet touched by this run — keep_no_base
          // writes nothing) so raiseVerseMergeConflictAlert can attribute it to
          // the human who last edited it via edit_log, the same way an
          // overwritten verse is attributed via overwrittenVersion. Reachable
          // here only for a verse already established as genuinely human-edited
          // — see the `aiOnly` branch above, which `continue`s before this ever
          // runs — so ex.version's edit_log row is that human's edit.
          const editorRefs = (counts.merge_no_base_editor_refs ??= []);
          if (editorRefs.length < NO_BASE_EDITOR_REF_CAP) {
            editorRefs.push({ chapter: v.chapter, verse: v.verse, version: ex.version });
          }
        }
        if (merge.action === "keep_alignment_refused") counts.merge_refused++;
        // Deliberately NOT folded into merge_refused: that counter feeds
        // isSystemicMergeRefusal, which freezes the whole (book, resource)
        // export once five verses hit it. Freezing is exactly wrong here — the
        // export is how the human edit this outcome just protected reaches
        // Door43, and withholding it would re-create the livelock #543 killed on
        // the TSV side. Counted separately so the class is still visible.
        // `merge.adopt` is false for keep_ai_master (same as keep_alignment_refused
        // above), so it falls through past the `merge.adopt` branch below to the
        // ordinary edited-verse path — including reconcileEditedVerseSourceAttrs,
        // which still pulls master's x-content/x-lemma/x-morph onto this verse's
        // `\zaln-s` milestones (#552 item 2, decided rather than left an accident
        // of fall-through order). Kept deliberately, not just inherited: we refuse
        // master's TARGET text here because it's AI-authored with no human commit
        // behind it, but the original-language source attributes are source-owned,
        // not translator-owned — the same reasoning keep_alignment_refused already
        // relies on (the NUM 20–22 combining-mark correction is the case that
        // reconcile exists for). Refusing the target text is not a reason to also
        // refuse an unrelated, source-owned correction on the same verse.
        if (merge.action === "keep_ai_master") {
          counts.merge_kept_ai++;
          // Issue #749, the verse analogue of #703's TSV change (see the
          // keep_ai_master branch in applyTsvRows, and retireVerseKeptAiMasterFlags
          // for the retirement of the rows this used to mint). Until now this
          // outcome ALSO wrote a verse_merge_conflicts row, so it stood in the
          // "Sync flagged N verse(s)" banner forever — a row only leaves that
          // banner when a human edits or dismisses the verse. But the outcome
          // rests on a COMPLETE lineage walk that found no Door43 editor's commit
          // behind master's side, and the banner's own sentence said exactly
          // that while asking a translator to look anyway. Nothing was taken from
          // Door43, so there is nothing to recover; the next export publishes D1
          // over master, which is the intended result. Prod on 2026-09-09: EZK
          // ULT 19 rows standing since 08-19, EZK UST 15 since 08-26, JER ULT 3
          // since 09-03 — the majority of that banner, re-raised every time an
          // unrelated flag changed the message.
          //
          // The outcome is still COUNTED (merge_kept_ai, the authoritative
          // number, its own summary line) and logged per verse here, capped by
          // the same KEPT_LOG_CAP the TSV side uses, so it stays checkable from
          // the nightly tail rather than asked of a translator. Cheap by design:
          // the ref and the measured reason, no verse content and no extra read
          // — an AI re-run over a chapter of human-edited verses yields dozens of
          // these every night until the export publishes them.
          if (counts.merge_kept_ai <= KEPT_LOG_CAP) {
            console.log(
              "reimport merge kept the app's verse over Door43's: no Door43 editor commit measured behind master",
              {
                book,
                resource: bibleVersion,
                ref: `${v.chapter}:${v.verse}`,
                reason: merge.reason,
                version: ex.version,
              },
            );
          }
        }
        // #788: converged-per-stableKey but raw bytes differ is normally the
        // render/reparse-churn case, so keep D1. The sole exception requires
        // positive, COMPLETE evidence that a human Door43 commit touched this
        // exact verse/range, no human app edit landed after the export boundary,
        // and the grouping is exactly unchanged. This preserves a maintainer's
        // intentional punctuation/spacing bytes without opening a generic
        // cosmetic-write lane that would churn checkoffs or race a translator.
        //
        // Issue #1005: "no human app edit after the export boundary" is answered
        // by the master_confirmed_at probe first, as before. Only when that probe
        // found an edit AND everything else already holds is it asked again of
        // our newer, not-yet-confirmed publish: if master demonstrably merged it
        // and D1 still equals it at this verse, the edit the probe saw already
        // shipped, and D1 holds nothing master lacks.
        const cosmeticHumanCandidate =
          merge.action === "keep_converged" &&
          ex.content_json !== v.contentJson &&
          (ex.verse_end ?? null) === (v.verseEnd ?? null) &&
          hasCompleteHumanRefEvidenceForVerse(cutoff?.lineage, v.chapter, v.verse, v.verseEnd);
        const noEditSinceConfirmed = Number(ex.human_edit_after_export ?? 0) === 0;
        const editAlreadyShipped =
          cosmeticHumanCandidate &&
          !noEditSinceConfirmed &&
          d1MatchesShippedUnconfirmedPublish(book, bibleVersion, cutoff, ex, v);
        if (editAlreadyShipped) {
          console.log("reimport cosmetic_human: app edit after the lagging watermark was already shipped in our unconfirmed publish", {
            book,
            resource: bibleVersion,
            ref: `${v.chapter}:${v.verse}`,
            prNumber: cutoff?.unconfirmedPublish?.prNumber ?? null,
            version: ex.version,
          });
        }
        const cosmeticHumanAdopt = cosmeticHumanCandidate && (noEditSinceConfirmed || editAlreadyShipped);
        if (merge.action === "keep_converged" && ex.content_json !== v.contentJson && !cosmeticHumanAdopt) {
          counts.merge_cosmetic_ignored++;
        }
        // FIX 2: record EVERY landed adoption ("adopt" | "adopt_conflict"),
        // not just the conflicted ones — see mergeConflicts's declaration
        // above for why. merge.conflict alone would miss the clean "adopt"
        // case (master moved, we didn't); merge.adopt covers it.
        //
        // Issue #749: `keep_ai_master` is the one excluded action. It reports
        // `conflict: true` (verseMerge.ts) because a human's edit collided with
        // master's, and that stays true — but the collision was already
        // adjudicated on complete evidence with nothing taken from Door43, so
        // it mints no durable row for a translator to clear. See the counter +
        // log above; the run summary still carries it as merge_kept_ai.
        if ((merge.conflict || merge.adopt || cosmeticHumanAdopt) && merge.action !== "keep_ai_master") {
          mergeConflicts.push({
            chapter: v.chapter,
            verse: v.verse,
            // This is an audit-only `adopt`, deliberately excluded from the
            // alertable-action query just like every clean master adoption.
            action: cosmeticHumanAdopt ? "adopt" : merge.action,
            reason: cosmeticHumanAdopt ? "cosmetic_human" : merge.reason,
            overwrittenVersion: (merge.adopt || cosmeticHumanAdopt) ? ex.version : null,
            alignment: merge.alignment ?? null,
            adopted: merge.adopt || cosmeticHumanAdopt,
            // See issue #507: the version this verse's merge outcome was
            // detected at, so the speculative upsert's reactivation carve-out
            // (keep_alignment_refused / source_attr_divergent /
            // keep_local_structure) can tell a stale re-detection from a fresh
            // one. Unused (and harmless) for 'adopt' / 'adopt_conflict'.
            observedVersion: ex.version,
          });
        }
        if (merge.adopt || cosmeticHumanAdopt) {
          masterAdoptions.push({
            v,
            oldVersion: ex.version,
            merge: cosmeticHumanAdopt
              ? { ...merge, action: "adopt", adopt: true, conflict: false, reason: "cosmetic_human" }
              : merge,
            cosmeticHuman: cosmeticHumanAdopt,
            plainText: v.plainText,
            beforeContentJson: ex.content_json,
            beforePlainText: ex.plain_text,
            beforeVerseEnd: ex.verse_end ?? null,
            rawMasterContentJson: v.contentJson,
          });
          continue;
        }
      }
      // Otherwise the translator owns the target text + grouping, so we never
      // overwrite the verse wholesale. BUT the original-language source
      // attributes on its `\zaln-s` milestones (x-content/x-lemma/x-morph) are
      // SOURCE-owned, not translator-owned — reconcile just those from master
      // so a curated source fix (e.g. the NUM 20–22 combining-mark correction)
      // isn't reverted when the nightly export re-renders this verse. Staged into
      // a separate version-CAS batch below; if nothing reconciled it stays a plain
      // edited skip. (verses analogue of the TWL-PSA / Hebrew-NFC clobber class.)
      // Issue #641: master has not moved since our own confirmed publish
      // (`keep_master_unchanged`: theirs == base) or already matches D1
      // (`keep_converged`). Nothing on master can be a Door43 source fix in
      // either case — master's `\zaln-s` attrs ARE our own last render — so the
      // two-way reconcile below would only be comparing the translator's in-app
      // alignment against our stale bytes. With a repeated source word that
      // read as "Door43's fix could not be placed" and minted a
      // source_attr_ambiguous flag the editor could never clear (their next save
      // resolved it, the next nightly re-minted it): EZK UST 22:26 / 33:9 /
      // 45:11–12 on 2026-09-09, chapters no Door43 commit had touched. Skip the
      // reconcile; `keep_no_base` (no ancestor, can't tell) and real master
      // movement (the NUM 20–22 combining-mark fix) keep today's behavior.
      if (mergeAction === "keep_master_unchanged" || mergeAction === "keep_converged") {
        counts.skipped_edited++;
        counts.source_attr_reconcile_skipped++;
        // Issue #789: this verse converged with master, so any standing
        // keep_alignment_refused / source_attr_divergent / keep_local_structure
        // row for it is stale — resolved (if one exists) after the loop below.
        convergedRefs.push({ chapter: v.chapter, verse: v.verse });
        continue;
      }
      const rec = reconcileEditedVerseSourceAttrs(ex.content_json, v.contentJson);
      if (rec.divergent > 0) {
        counts.source_attr_divergent += rec.divergent;
        console.warn("reimport: source-attr divergence on edited verse couldn't be uniquely reconciled from master", {
          book, bibleVersion, chapter: v.chapter, verse: v.verse, divergent: rec.divergent,
        });
        // Make the un-adopted master source fix VISIBLE instead of only a
        // counter + log line. The reconcile refused to adopt because the same
        // source word repeats in this verse (EZK 40's architectural terms) — so
        // master's curated original-language fix stays un-applied and tonight's
        // export will render D1's stale source bytes back over master, silently
        // reverting it (the [[project_edited_row_skips_master_edit]] class).
        // Record a keep-D1 conflict — nothing was overwritten, so
        // overwrittenVersion is null (same invariant as keep_alignment_refused)
        // — so it lands in verse_merge_conflicts and the review banner. One row
        // per verse regardless of how many (key, attr) pairs diverged; adopted
        // is false, so it never enters the master-adoption CAS/cleanup dance and
        // it does NOT feed the systemic-refusal watermark gate (merge_refused) —
        // so divergences at scale never freeze the book's export. (A transient
        // D1 failure while RECORDING these rows still withholds the watermark
        // for one self-healing night via merge_record_failed — the fail-safe
        // every conflict recording shares, protective, not a freeze.) Keep D1,
        // surface it. Re-detection reactivates a flag a human resolved without
        // fixing the source (see UPSERT_VERSE_MERGE_CONFLICT_SQL's carve-out).
        mergeConflicts.push({
          chapter: v.chapter,
          verse: v.verse,
          action: "source_attr_divergent",
          reason: "source_attr_ambiguous",
          overwrittenVersion: null,
          alignment: null,
          adopted: false,
          // See issue #507: the version this divergence was detected at.
          observedVersion: ex.version,
        });
      }
      if (rec.changed) {
        sourceReconciles.push({
          v, mergedJson: rec.json, oldVersion: ex.version, plainText: ex.plain_text,
          d1Json: ex.content_json, d1VerseEnd: ex.verse_end ?? null,
        });
      } else {
        counts.skipped_edited++;
      }
      continue;
    }
    if (
      ex.content_json === v.contentJson &&
      (ex.plain_text ?? null) === (v.plainText ?? null) &&
      (ex.verse_end ?? null) === (v.verseEnd ?? null)
    ) {
      counts.skipped_noop++;
      continue;
    }
    // Issue #609. The raw comparison above is the cheap fast path; this is the
    // same difference seen through the lens the edited path already trusts. A
    // pristine verse is the majority of the corpus, and before this branch one
    // whose render→reparse does not settle was rewritten and version-bumped for a
    // change nobody could see — a fresh version, a fresh edit_log row and every
    // open tab's If-Match invalidated. See verseMerge.ts's `verseContentConverged`
    // for the measured size of that class (smaller than "every verse every night"
    // — round trips converge) and for the cost this suppression accepts.
    if (isNormalizedNoopVerseWrite(book, bibleVersion, ex, v)) {
      counts.skipped_normalized++;
      suppressedRefs.push(`${v.chapter}:${v.verse}`);
      continue;
    }
    // Pristine + changed → update. The guard stays on the UPDATE; new_version is
    // ex.version + 1 because the update only applies while the row is untouched.
    {
      const rowKey = `${book}/${v.chapter}/${v.verse}/${bibleVersion}`;
      pristineWrites.push({
        v,
        isInsert: false,
        // #686: pristine verse overwrite from master — sync_merge, attributed
        // to whichever Door43 author this run's lineage measured.
        stmt: env.DB.prepare(
          `UPDATE verses
              SET content_json = ?1, plain_text = ?2, verse_end = ?3,
                  version = version + 1, updated_at = ?4, ${provenanceSet(9)}
            WHERE book = ?5 AND chapter = ?6 AND verse = ?7 AND bible_version = ?8
              AND updated_by IS NULL`,
        ).bind(
          v.contentJson, v.plainText, v.verseEnd, now, book, v.chapter, v.verse, bibleVersion,
          ...provenanceValues({ action: "sync_merge", source: "dcs_sync", actor: door43 }),
        ),
        // Conditional on the UPDATE actually landing. The UPDATE is guarded
        // on `updated_by IS NULL`, so if an editor touched this verse between
        // our read and this batch the UPDATE matches 0 rows — but the
        // content we'd log never landed. An unconditional insert would
        // record a phantom restorable version carrying stale DCS content.
        logStmt: env.DB.prepare(
          `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, source)
           SELECT 'verse', ?1, ?2, ?3, ?4, ?5, 'update', ?6, ?7
            WHERE changes() > 0`,
        ).bind(rowKey, book, userId, ex.version, ex.version + 1, JSON.stringify({ plain_text: v.plainText, content: v.contentJson }), REIMPORT_SOURCE),
      });
    }
  }

  // Issue #789: resolve any standing keep_alignment_refused /
  // source_attr_divergent / keep_local_structure row for a verse this run
  // measured as converged. Independent of every write batch below (no CAS,
  // no recordFailed gate) — a fresh conflict this SAME run would have pushed
  // the verse into masterAdoptions/mergeConflicts instead of convergedRefs,
  // so there is no ordering dependency to protect.
  const allConvergedRefs = [...new Map(
    [...structurallyConvergedRefs, ...convergedRefs].map((r) => [structureKey(r.chapter, r.verse), r]),
  ).values()];
  if (allConvergedRefs.length > 0) {
    const { resolved } = await resolveConvergedVerseMergeConflicts(env, book, resource, allConvergedRefs);
    counts.merge_conflicts_resolved_on_convergence += resolved;
  }

  if (suppressedRefs.length > 0) {
    console.log("reimport: skipped verse write(s) the export would render identically (issue #609)", {
      book, bibleVersion, verses: suppressedRefs.slice(0, 10), total: suppressedRefs.length,
    });
  }

  if (structureSkippedRefs.length > 0) {
    console.log("reimport: skipped master verse(s) the structure planner kept from the content path (issue #728)", {
      book, bibleVersion, verses: structureSkippedRefs.slice(0, 10), total: structureSkippedRefs.length,
      keptLocal: plan.keptLocal.length, unclassified: plan.unclassified, refused: plan.conflicts.length,
    });
  }

  // Issue #728: anchor writes the pristine and AI-reseed paths staged are lifted
  // out of their batches — step 7s writes them, in the same batch() as the
  // component's absorbed/recreated rows and gated on those rows' versions, so
  // the anchor can never widen over a row that is not deleted in the same
  // transaction (nor shrink without its freed verses being recreated). Merge-
  // path anchors stay in masterAdoptions through steps 6 / 6b-pre / 6a and are
  // collected at 7s.
  const anchorWrites = new Map<string, StructureAnchorWrite>();
  if (anchorByKey.size > 0) {
    pristineWrites = pristineWrites.filter((w) => {
      const k = structureKey(w.v.chapter, w.v.verse);
      const ad = anchorByKey.get(k);
      if (!ad || w.isInsert) return true;
      anchorWrites.set(k, {
        adoption: ad, v: w.v, oldVersion: ad.anchor.version, mode: "pristine",
        contentJson: w.v.contentJson, plainText: w.v.plainText,
      });
      return false;
    });
    aiReseeds = aiReseeds.filter((u) => {
      const k = structureKey(u.v.chapter, u.v.verse);
      const ad = anchorByKey.get(k);
      if (!ad) return true;
      anchorWrites.set(k, {
        adoption: ad, v: u.v, oldVersion: u.oldVersion, mode: "ai_reseed",
        contentJson: u.v.contentJson, plainText: u.v.plainText,
      });
      return false;
    });
  }

  // 3. Chunked batches for all pristine INSERT/UPDATE writes, each verse's
  //    write statement immediately followed by its own SQL-`changes()`-gated
  //    audit row IN THE SAME batch() call — two statements per verse, so
  //    chunked at PRISTINE_PAIR_BATCH (half of WRITE_BATCH) to stay within
  //    the same ≤100-statement D1 cap this file asserts everywhere else.
  //    Keeping the write and its audit row in one atomic batch (rather than
  //    a separate follow-up batch of logs) matters: a batch() call is one D1
  //    transaction, so either both land or neither does. Splitting them
  //    across two batch() calls was tried and reverted — if the (separate)
  //    log batch failed after the write batch had already landed, the catch
  //    below would fall back to the per-row path, which would see the
  //    content already matching and count a silent no-op, permanently
  //    losing the audit row for a verse whose version really did bump.
  //    changes() reflects the immediately-preceding statement, so a lost
  //    race (ON CONFLICT DO NOTHING on the INSERT; the `updated_by IS NULL`
  //    guard losing to a concurrent edit on the UPDATE) is never logged as a
  //    phantom restorable version and never counted as inserted/updated — a
  //    lost UPDATE is routed to skipped_edited (mirrors the aiReseeds/
  //    sourceReconciles batches below); a lost INSERT is routed to
  //    skipped_noop (the verse now exists, same as reading it fresh would
  //    have shown). On a slice failure, only that slice falls back to the
  //    isolated per-row path so one bad verse — or one oversized chapter's
  //    worth of verses — can't sink the whole book.
  const PRISTINE_PAIR_BATCH = Math.floor(WRITE_BATCH / 2);
  for (let i = 0; i < pristineWrites.length; i += PRISTINE_PAIR_BATCH) {
    const slice = pristineWrites.slice(i, i + PRISTINE_PAIR_BATCH);
    const stmts: D1PreparedStatement[] = [];
    for (const w of slice) stmts.push(w.stmt, w.logStmt);
    try {
      const results = await env.DB.batch(stmts);
      slice.forEach((w, j) => {
        const changed = (results[j * 2]?.meta.changes ?? 0) > 0;
        if (!changed) {
          if (w.isInsert) counts.skipped_noop++;
          else counts.skipped_edited++;
          return;
        }
        if (w.isInsert) counts.inserted++;
        else counts.updated++;
      });
    } catch (e) {
      console.error("reimport verse batch failed; falling back per-row", {
        book,
        bibleVersion,
        chapters,
        error: e instanceof Error ? e.message : String(e),
      });
      addCounts(counts, await applyVerseRowsPerRow(env, book, bibleVersion, slice.map((w) => w.v), userId));
    }
  }

  // 4a. Issue #946: redo each staged reconcile against the UHB/UGNT, so a D1
  //     value that already matches the source is not replaced by one from
  //     master that does not. A verse with nothing left to change is a plain edited skip:
  //     no write, no version bump, no edit_log row. One read, and only when
  //     something is staged. A verse with no source words loaded keeps the
  //     reconcile as staged. applyVerseRowsPerRow needs no twin: it never
  //     reconciles source attrs.
  if (sourceReconciles.length > 0) {
    const recChapters = [...new Set(sourceReconciles.map((u) => u.v.chapter))];
    const srcPh = recChapters.map((_c, i) => `?${i + 3}`).join(", ");
    const srcRs = await env.DB.prepare(
      `SELECT chapter, verse, content_json FROM verses
        WHERE book = ?1 AND bible_version = ?2 AND chapter IN (${srcPh})`,
    )
      .bind(book, NT_BOOKS.has(book) ? "UGNT" : "UHB", ...recChapters)
      .all<{ chapter: number; verse: number; content_json: string }>();
    const srcByKey = new Map<string, SourceWord[]>();
    for (const r of srcRs.results ?? []) {
      try {
        const vo = (JSON.parse(r.content_json) as { verseObjects?: unknown[] }).verseObjects ?? [];
        srcByKey.set(`${r.chapter}:${r.verse}`, collectSourceWords(vo));
      } catch {
        /* unparseable source row — reconcile this verse as staged */
      }
    }
    sourceReconciles = sourceReconciles.filter((u) => {
      const words = sourceWordsForVerseRange(srcByKey, u.v.chapter, u.v.verse, u.d1VerseEnd);
      const rec = reconcileEditedVerseSourceAttrs(u.d1Json, u.v.contentJson, words);
      u.mergedJson = rec.json;
      if (!rec.changed) counts.skipped_edited++;
      return rec.changed;
    });
  }

  // 4. Reconcile source-owned alignment attrs on edited verses. Separate batch:
  //    the UPDATE is guarded on version-CAS (`AND version = oldVersion`) but
  //    intentionally NOT on `updated_by IS NULL` — the verse IS edited; only its
  //    source spelling syncs, and updated_by is left untouched so the row stays
  //    translator-owned. A translator edit landing between the read and the batch
  //    bumps version → matches 0 rows → counted skipped_edited (no clobber).
  //    Audited only when the UPDATE actually applied (meta.changes > 0).
  for (let i = 0; i < sourceReconciles.length; i += WRITE_BATCH) {
    const slice = sourceReconciles.slice(i, i + WRITE_BATCH);
    try {
      const results = await env.DB.batch(
        // #686: source-attribute reconcile on an edited verse (spelling only,
        // never the translator's target text) — sync_merge, attributed to
        // whichever Door43 author this run's lineage measured.
        slice.map((u) =>
          env.DB.prepare(
            `UPDATE verses
                SET content_json = ?1, version = version + 1, updated_at = ?2, ${provenanceSet(8)}
              WHERE book = ?3 AND chapter = ?4 AND verse = ?5 AND bible_version = ?6
                AND version = ?7`,
          ).bind(
            u.mergedJson, now, book, u.v.chapter, u.v.verse, bibleVersion, u.oldVersion,
            ...provenanceValues({ action: "sync_merge", source: "dcs_sync", actor: door43 }),
          ),
        ),
      );
      const logs: D1PreparedStatement[] = [];
      slice.forEach((u, j) => {
        if ((results[j]?.meta.changes ?? 0) > 0) {
          counts.source_attr_reconciled++;
          console.warn("reimport: reconciled source-owned \\zaln attrs on edited verse from master", {
            book, bibleVersion, chapter: u.v.chapter, verse: u.v.verse,
          });
          logs.push(
            logEditStmt(
              env, "verse",
              `${book}/${u.v.chapter}/${u.v.verse}/${bibleVersion}`,
              book, userId, u.oldVersion, u.oldVersion + 1, "update",
              { plain_text: u.plainText, content: u.mergedJson },
            ),
          );
        } else {
          counts.skipped_edited++;
        }
      });
      if (logs.length) await env.DB.batch(logs);
    } catch (e) {
      // Correctness-bearing: this batch syncs a curated source fix onto an
      // edited verse. A thrown batch leaves D1 stale — taint so the watermark
      // is withheld and the export doesn't revert master un-retried.
      counts.apply_incomplete = true;
      counts.errors.push(`verse source-attr reconcile batch: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 5. Re-seed AI-only verses from master + reclaim to master-owned. Separate
  //    batch: version-CAS-guarded (`AND version = oldVersion`), NOT
  //    `updated_by IS NULL` — the verse IS AI-owned, and we set `updated_by = NULL`
  //    to return it to master-owned. A human edit landing between the read and the
  //    batch bumps version → 0 rows → counted skipped_edited (no clobber). Audited
  //    only when the UPDATE actually applied.
  for (let i = 0; i < aiReseeds.length; i += WRITE_BATCH) {
    const slice = aiReseeds.slice(i, i + WRITE_BATCH);
    try {
      const results = await env.DB.batch(
        // #686: AI-only verse re-seed + reclaim to master-owned — sync_reseed.
        slice.map((u) =>
          env.DB.prepare(
            `UPDATE verses
                SET content_json = ?1, plain_text = ?2, verse_end = ?3,
                    updated_by = NULL, version = version + 1, updated_at = ?4, ${provenanceSet(10)}
              WHERE book = ?5 AND chapter = ?6 AND verse = ?7 AND bible_version = ?8
                AND version = ?9`,
          ).bind(
            u.v.contentJson, u.v.plainText, u.v.verseEnd, now, book, u.v.chapter, u.v.verse, bibleVersion, u.oldVersion,
            ...provenanceValues({ action: "sync_reseed", source: "dcs_sync", actor: door43 }),
          ),
        ),
      );
      const logs: D1PreparedStatement[] = [];
      slice.forEach((u, j) => {
        if ((results[j]?.meta.changes ?? 0) > 0) {
          counts.reimported_ai++;
          logs.push(
            logEditStmt(
              env, "verse",
              `${book}/${u.v.chapter}/${u.v.verse}/${bibleVersion}`,
              book, userId, u.oldVersion, u.oldVersion + 1, "update",
              { plain_text: u.v.plainText, content: u.v.contentJson },
            ),
          );
        } else {
          counts.skipped_edited++;
        }
      });
      if (logs.length) await env.DB.batch(logs);
    } catch (e) {
      counts.errors.push(`verse ai-reseed batch: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 6. Canonize Hebrew/Greek alignment source attrs on adopted master content
  // BEFORE writing it. Adopted bytes come straight from master and may carry
  // legacy (non-UHB) combining-mark order in `\zaln-s` x-content/x-lemma — the
  // same corruption class as the NUM 20–22 incident. Gated on
  // masterAdoptions.length so a normal night with nothing to adopt pays zero
  // extra reads. Restricted to the chapters actually present in
  // masterAdoptions. A verse whose source words aren't available is left
  // as-is rather than guessed — canonizeAlignmentSource is itself fail-closed
  // on ambiguity, but skipping here also avoids the query when nothing needs
  // it. Mutates each adoption's v.contentJson in place, same convention as
  // healIncomingReplacementChars above.
  if (masterAdoptions.length > 0) {
    const adoptChapters = [...new Set(masterAdoptions.map((a) => a.v.chapter))];
    const srcVersion = NT_BOOKS.has(book) ? "UGNT" : "UHB";
    const srcPh = adoptChapters.map((_c, i) => `?${i + 3}`).join(", ");
    const srcRs = await env.DB.prepare(
      `SELECT chapter, verse, content_json FROM verses
        WHERE book = ?1 AND bible_version = ?2 AND chapter IN (${srcPh})`,
    )
      .bind(book, srcVersion, ...adoptChapters)
      .all<{ chapter: number; verse: number; content_json: string }>();
    const srcByKey = new Map<string, SourceWord[]>();
    for (const r of srcRs.results ?? []) {
      try {
        const vo = (JSON.parse(r.content_json) as { verseObjects?: unknown[] }).verseObjects ?? [];
        srcByKey.set(`${r.chapter}:${r.verse}`, collectSourceWords(vo));
      } catch {
        /* unparseable source row — leave this verse's adopted content uncanonized */
      }
    }
    for (const a of masterAdoptions) {
      // FIX 9: union source words across the verse's FULL bridge range
      // (v.verseEnd), mirroring pipelineImport.ts's sourceWordsForRange — a
      // bridged adopted verse otherwise only ever matched its FIRST verse's
      // source words, leaving the rest of the bridge uncanonized (fail-open,
      // not corrupting).
      const words = sourceWordsForVerseRange(srcByKey, a.v.chapter, a.v.verse, a.v.verseEnd);
      if (words.length === 0) continue; // source words unavailable — don't guess
      try {
        const parsed = JSON.parse(a.v.contentJson) as { verseObjects?: unknown[] };
        if (Array.isArray(parsed.verseObjects)) {
          canonizeAlignmentSource(parsed.verseObjects, words);
          a.v.contentJson = JSON.stringify(parsed);
        }
      } catch {
        /* unparseable adopted content — leave as-is */
      }
    }
  }

  // 6b-pre. NO-CHANGE GUARD (issue #539). An adoption whose final bytes turn out to
  // be the bytes already stored must not be written: it would bump the version,
  // write an edit_log row and invalidate every open tab's If-Match while
  // changing nothing a translator could see — and, unlike a one-off, it recurs
  // EVERY night, because neither side moves. That is the version-inflation
  // engine on the verse side.
  //
  // WHY IT MUST RUN HERE, after step 6. computeVerseMerge decided "adopt" on
  // master's bytes as they arrived. Two normalizers then rewrite those bytes
  // toward D1's: healIncomingReplacementChars (step 0) and, just above,
  // canonizeAlignmentSource, which replaces master's `\zaln-s` x-content /
  // x-lemma / x-morph with the canonical source-word bytes D1 already holds.
  // When master's ONLY divergence was in those source attributes — the NUM
  // 20-22 combining-mark class, master NFC vs D1's UHB byte order — canonizing
  // lands exactly on D1's stored string. The merge was right to call that a
  // difference in what arrived; it is no longer a difference in what we would
  // store.
  //
  // WHICH BYTES ARE COMPARED, precisely: `a.v.contentJson` / `a.plainText` /
  // `a.v.verseEnd` are the three values the UPDATE in step 7 binds, against
  // `beforeContentJson` / `beforePlainText` / `beforeVerseEnd`, which are the
  // `content_json` / `plain_text` / `verse_end` columns straight off this
  // function's `existing` SELECT. Both sides are storage bytes; NOTHING is
  // rendered to USFM and re-parsed on either side. That matters: `extract(
  // render(x)) !== x` for 16-19% of real verses in this repo, so a comparison
  // that rendered either side would report a difference for verses that have
  // none — manufacturing exactly the adopts this guard exists to remove — and
  // could equally hide a real one. Byte equality is also deliberately strict
  // (no key-order or whitespace lens like verseMerge's stableKey): a lens can
  // only ever make a genuine change look like none, and skipping a genuine
  // adoption would let the export revert master.
  //
  // NOT A CONTRADICTION with issue #609's guard on the pristine/AI-only branches,
  // which DOES use a lens — the two answer different questions, and the difference
  // is load-bearing rather than incidental:
  //   - HERE the merge has already decided master moved and D1 must change. The
  //     only question left is whether the bytes about to be stored differ from the
  //     bytes already stored. Both sides are D1-storage bytes; a lens could only
  //     lose information, so strict equality is right.
  //   - THERE the question is whether master's arriving bytes represent a change
  //     at all, against a D1 side that never went through the merge. The two sides
  //     are NOT comparable byte-for-byte (that is the render round-trip gap), so a
  //     lens is unavoidable — and #609's guard therefore does not stop at the lens:
  //     it additionally requires the EXPORT'S OWN RENDERER to emit identical bytes
  //     for both trees, which is what makes its suppressions provably invisible
  //     rather than merely lens-invisible. This guard needs no such check, because
  //     it is not suppressing a difference — it is declining to rewrite identical
  //     bytes.
  if (masterAdoptions.length > 0) {
    const noopVerses = new Set<string>();
    // Issue #977: no-op verses where master, as it arrived, differs from D1 only
    // in Hebrew combining-mark order (master NFC, D1 the UHB order canonize
    // stores). That is not the folded-back source fix described below: D1
    // already holds exactly the bytes canonize makes of master, and master
    // carries no other change, so there is nothing for a human to see.
    const markOrderOnly = new Set<string>();
    for (const a of masterAdoptions) {
      if (
        a.v.contentJson === a.beforeContentJson &&
        (a.plainText ?? null) === (a.beforePlainText ?? null) &&
        (a.v.verseEnd ?? null) === (a.beforeVerseEnd ?? null)
      ) {
        const key = `${a.v.chapter}:${a.v.verse}`;
        noopVerses.add(key);
        if (verseContentConverged(a.rawMasterContentJson.normalize("NFC"), a.beforeContentJson.normalize("NFC"))) {
          markOrderOnly.add(key);
        }
      }
    }
    if (noopVerses.size > 0) {
      counts.merge_noop_skipped += noopVerses.size;
      // What happens to the tentative verse_merge_conflicts row 6b is about to
      // write, and why the two cases differ.
      //
      // A clean "adopt" (master moved, D1 did not): DROP it. Its whole content
      // is `overwrittenVersion`, a pointer at "the text we replaced", and
      // nothing was replaced — the same invariant the lost-CAS cleanup below
      // enforces, applied one step earlier so the row is never written rather
      // than written and deleted. Nothing needs a human: both sides agree.
      //
      // A CONFLICTED adopt (`merge.conflict`, i.e. adopt_conflict — both sides
      // moved since the ancestor): KEEP it, with `overwrittenVersion` cleared to
      // null and `adopted` false so it never claims an overwrite that did not
      // happen. There IS something a human should see here, and this is the one
      // shape where the no-op is not benign: if master's out-of-band fix lived
      // in the `\zaln-s` source attributes and D1's UHB row is stale,
      // canonizeAlignmentSource rewrote that fix back to D1's stale bytes, which
      // is exactly why the bytes now match. The stored data is no worse than it
      // was before this guard (the same stale bytes would have been written) —
      // but dropping the row would also drop the review-banner entry
      // raiseVerseMergeConflictAlert raises from it, and the condition recurs
      // every night, silently. Keeping it costs one idempotent upsert.
      //
      // The set is keyed `${chapter}:${verse}`, so this removes ALL matching
      // entries for a verse rather than the specific adoption. That is correct
      // today — the loop above pushes at most one mergeConflicts entry per verse
      // — and is the same keying masterAdoptions/adoptionsApplied already use
      // throughout this function; it would need revisiting if a verse could ever
      // carry two.
      for (let i = mergeConflicts.length - 1; i >= 0; i--) {
        const mc = mergeConflicts[i];
        if (!mc.adopted || !noopVerses.has(`${mc.chapter}:${mc.verse}`)) continue;
        if (mc.action === "adopt" || markOrderOnly.has(`${mc.chapter}:${mc.verse}`)) {
          mergeConflicts.splice(i, 1);
        } else {
          mc.adopted = false;
          mc.overwrittenVersion = null;
        }
      }
      masterAdoptions = masterAdoptions.filter((a) => !noopVerses.has(`${a.v.chapter}:${a.v.verse}`));
      console.log("reimport: skipped verse adoption(s) whose adopted bytes already matched D1", {
        book, bibleVersion, verses: [...noopVerses].slice(0, 10), total: noopVerses.size,
      });
    }
  }

  // 6a. Issue #633: refine adopt_conflict on the VISIBLE axes (plain text +
  // alignment groups) using the post-canonize bytes we are about to store.
  // Runs AFTER the #539 no-op guard so a conflicted byte-no-op (source-attr
  // collision that canonize folded back onto D1) keeps its adopt_conflict
  // review row — refining first would reclassify that case as
  // adopt_no_visible_change and #539 would drop it. Only rows still marked
  // adopted (a real write is about to land) are refined: when wording and
  // groups match, the audit row becomes `adopt_no_visible_change` and stays
  // out of the editor-facing banner; when they differ, the reason names
  // wording vs alignment.
  if (masterAdoptions.length > 0) {
    for (const a of masterAdoptions) {
      if (a.merge.action !== "adopt_conflict") continue;
      const mc = mergeConflicts.find(
        (row) => row.chapter === a.v.chapter && row.verse === a.v.verse && row.adopted,
      );
      if (!mc || mc.action !== "adopt_conflict") continue;
      // Issue #1081: for a split anchor, `beforeContentJson` is D1's WHOLE
      // bridged row, while `a.v.contentJson` is only master's anchor piece.
      // Compare the bridge with everything this adoption stores over its range:
      // the post-canonize anchor plus the recreated rows step 7s inserts, joined
      // the way joinVerseContentJson joins them (a space between pieces, which
      // both visible axes ignore). A null join (an off-shape piece) is passed as
      // null, which the classifier reads as every axis changed: fail-closed.
      // Issue #1086, the mirror: for a bridge anchor, `beforeContentJson` is
      // only D1's anchor verse while `a.v.contentJson` is master's whole bridge,
      // so the before side is the anchor joined with the rows the bridge absorbs
      // (read by the same `existing` SELECT), with the same null fail-closed.
      const ad = anchorByKey.get(structureKey(a.v.chapter, a.v.verse));
      const before = ad?.kind === "bridge"
        ? joinVerseContentJson([a.beforeContentJson, ...ad.absorbed.map((r) => r.content_json)])
        : a.beforeContentJson;
      const after = ad?.kind === "split"
        ? joinVerseContentJson([a.v.contentJson, ...ad.recreated.map((m) => m.contentJson)])
        : a.v.contentJson;
      const refined = refineAdoptConflictForVisibleChange(
        "adopt_conflict",
        a.merge.reason,
        before,
        after,
      );
      mc.action = refined.action;
      mc.reason = refined.reason;
    }
  }

  // 6b. FIX 3: write EVERY merge-conflict row (including tentative "adopt"
  // rows whose CAS hasn't run yet) BEFORE the adoption batch below, not
  // after. `applyVerseRows` runs inside a Workflow `step.do` that retries on
  // failure — if the write batch below lands but the isolate dies before the
  // OLD post-write recording ran, a retry re-reads D1 (now equal to master),
  // computes `keep_converged`, and nothing is ever recorded even though the
  // overwrite already happened. Writing first means the failure mode inverts
  // to "a spurious flag for a write that turns out lost" (harmless — cleaned
  // up just below) instead of "a lost write with no recovery pointer at all".
  // recordVerseMergeConflicts's INSERT is idempotent (ON CONFLICT DO UPDATE),
  // so writing here and again if this call retries is safe.
  let recordFailed = false;
  if (mergeConflicts.length > 0) {
    const allConflictRows = mergeConflicts.map((mc) => ({
      chapter: mc.chapter,
      verse: mc.verse,
      action: mc.action,
      reason: mc.reason,
      overwrittenVersion: mc.overwrittenVersion,
      alignment: mc.alignment,
      observedVersion: mc.observedVersion,
    }));
    // Issue #1137: `run` makes each adoption row record, durably, what it said
    // before this run's speculation, for 7b (or a retry) to put back.
    const recorded = await recordVerseMergeConflicts(env, book, resource, bibleVersion, allConflictRows, now, run);
    if (!recorded) recordFailed = true;
  }

  // 7. Write master adoptions — a human's out-of-band correction on Door43
  // master (or master's side of a both-sides-moved conflict), adopted into
  // D1. Mirrors the source-attr reconcile batch above exactly: version-CAS
  // guard, changes()-gated counter + audit, logs flushed in a separate batch.
  // merge_adopted counts only writes that actually landed; a lost CAS race
  // falls to skipped_edited, same as every other batch here. updated_by is
  // deliberately LEFT SET — we are not erasing the fact a human once owned
  // this verse, and leaving it set means the NEXT sync still routes through
  // computeVerseMerge (which will see D1 now equals master and return
  // keep_converged, writing nothing).
  // Which adoptions actually landed, so the cleanup below only keeps rows for
  // verses we really overwrote — a lost CAS race means a human wrote the
  // verse between our read and our write, so nothing of theirs was replaced
  // and there is nothing yet to review. The next sync re-evaluates that verse
  // from scratch.
  //
  // FIX B: an overwrite must never land without its recovery pointer. If
  // step 6b's recordVerseMergeConflicts write just failed (recordFailed),
  // some or all of these adoptions have no durable verse_merge_conflicts row
  // — writing the CAS batch anyway would overwrite human-owned text with
  // nothing but a vague book-level banner pointing a reviewer nowhere. Fail
  // closed: skip the whole adoption write batch for this call.
  //
  // FIX 1 CORRECTION: this comment previously claimed "nothing is lost by
  // skipping — masterAdoptions is recomputed fresh on the next sync." That
  // was false as written: skipping here did NOT, by itself, stop tonight's
  // export from rendering D1's un-adopted content over master (reverting
  // the maintainer's correction), and once that export stamped a fresh SHA
  // watermark, the NEXT run's planAndStageBookResources SHA-skip gate would
  // treat this resource as unchanged and never retry it at all — the same
  // silent-revert shape as the 1CH incident this PR exists to fix, just
  // relocated to the recording-failure path. The actual fix lives in the
  // caller: `runChunkedReimport`'s `reimport-sync-${book}` step now
  // withholds the sync watermark for any resource whose
  // `merge_record_failed` is set (alongside the existing chapters_locked /
  // prune_locked / systemic-refusal gates), which is what makes "the next
  // sync recomputes masterAdoptions fresh and retries" actually true.
  // counts.merge_adopted and adoptionsApplied simply stay at whatever they
  // already were (0 / empty here), which is honest: nothing was written
  // this call. Separately: these skipped verses land in NO counter and NO
  // `counts.errors` entry below this point on their own — see the
  // `counts.errors.push` / `counts.skipped_edited` bump right after this
  // log, added so they're accounted for rather than invisible (FIX 8).
  const adoptionsApplied = new Set<string>();
  // Issue #728: anchors of a structural adoption are written by step 7s, not
  // here; they stay in masterAdoptions so 7a/7b (lane reopen, lost-CAS cleanup)
  // still see them through adoptionsApplied.
  const contentOnlyAdoptions = masterAdoptions.filter((a) => !anchorByKey.has(structureKey(a.v.chapter, a.v.verse)));
  if (recordFailed && masterAdoptions.length > 0) {
    console.error("reimport: skipping master-adoption write batch — merge-conflict recording failed this run", {
      book, bibleVersion, skipped: masterAdoptions.length,
    });
    // FIX 8: these verses were skipped this call and previously landed in NO
    // counter — not merge_adopted, not merge_conflicts, not errors — making
    // the skip invisible to anyone reading counts alone (the console.error
    // above is easy to miss). skipped_edited already means "nothing written
    // this call, existing content stands" for every other lost-write path in
    // this function (a lost CAS race below, a lost source-attr-reconcile
    // race in step 4); this is the same outcome for the same reason.
    counts.skipped_edited += masterAdoptions.length;
    counts.errors.push(
      `verse master-adoption batch skipped for ${masterAdoptions.length} verse(s) in ${book} ${bibleVersion}: ` +
        `merge-conflict recording failed this run (see merge_record_failed)`,
    );
  } else {
    // Each version-CAS write is immediately followed by its changes()-gated
    // edit_log row in the SAME transactional D1 batch. The audit payload is a
    // recovery boundary, not optional telemetry: a write batch followed by a
    // separate log batch can commit the new verse bytes and then lose history
    // permanently. Pairing also guarantees a lost CAS mints no phantom log.
    //
    // Issue #1137: each pair is followed by settleLandedConflictStmt, gated on
    // the pair's edit_log row (changes() > 0), so it drops the speculative
    // capture of that verse's conflict row only when this write landed, in
    // the same transaction as the write. An attempt that dies right after
    // this batch leaves no unsettled row for a retry to roll back as if the
    // overwrite had never happened; a lost CAS leaves the capture for 7b.
    const ADOPTION_PAIR_BATCH = Math.floor(WRITE_BATCH / 3);
    for (let i = 0; i < contentOnlyAdoptions.length; i += ADOPTION_PAIR_BATCH) {
      const slice = contentOnlyAdoptions.slice(i, i + ADOPTION_PAIR_BATCH);
      try {
        const results = await env.DB.batch([
          // #686: master-adoption of an out-of-band Door43 correction over a
          // human-edited verse — the second key attribution site. sync_merge,
          // and the actor MUST be the measured commit author (never a
          // fallback built here) — this is the write computeVerseMerge only
          // reaches when the human's own edit did NOT explain the difference.
          ...slice.flatMap((a) => [
            env.DB.prepare(
              `UPDATE verses
                  SET content_json = ?1, plain_text = ?2, verse_end = ?3,
                      version = version + 1, updated_at = ?4, ${provenanceSet(10)}
                WHERE book = ?5 AND chapter = ?6 AND verse = ?7 AND bible_version = ?8
                  AND version = ?9`,
            ).bind(
              a.v.contentJson, a.plainText, a.v.verseEnd, now, book, a.v.chapter, a.v.verse, bibleVersion, a.oldVersion,
              ...provenanceValues({ action: "sync_merge", source: "dcs_sync", actor: door43 }),
            ),
            gatedLogEditStmt(
              env, "verse",
              `${book}/${a.v.chapter}/${a.v.verse}/${bibleVersion}`,
              book, userId, a.oldVersion, a.oldVersion + 1, "update",
              { plain_text: a.plainText, content: a.v.contentJson },
            ),
            settleLandedConflictStmt(env, book, resource, [a.v]),
          ]),
        ]);
        slice.forEach((a, j) => {
          if ((results[j * 3]?.meta.changes ?? 0) > 0) {
            counts.merge_adopted++;
            if (a.cosmeticHuman) counts.merge_cosmetic_adopted++;
            adoptionsApplied.add(`${a.v.chapter}:${a.v.verse}`);
            console.warn(a.cosmeticHuman
              ? "reimport: adopted a positively-attributed human cosmetic Door43 edit over D1 (issue #788)"
              : "reimport: adopted master's out-of-band correction over D1 (verseMerge)", {
              book, bibleVersion, chapter: a.v.chapter, verse: a.v.verse, action: a.merge.action, reason: a.merge.reason,
              ...(a.cosmeticHuman ? { candidateHumanShas: cutoff?.lineage?.humanShas ?? [] } : {}),
            });
          } else {
            // Lost the version-CAS race — a human wrote this verse between our
            // read and this batch. Master's correction did NOT land, so D1 is
            // still stale for it: withhold the watermark or the export reverts
            // master with no retry (Codex P1.2 — the CAS-race twin of the thrown-
            // batch gate; previously only skipped_edited, which does not gate).
            counts.skipped_edited++;
            counts.apply_incomplete = true;
            console.warn("reimport: verse master-adoption lost the version-CAS race; withholding watermark for retry", {
              book, bibleVersion, chapter: a.v.chapter, verse: a.v.verse,
            });
          }
        });
      } catch (e) {
        // Correctness-bearing: this batch adopts a maintainer's out-of-band
        // Door43 correction into D1. A thrown batch leaves D1 stale — taint so
        // the reimport-sync step withholds this resource's watermark (Codex's
        // failed-adoption-write gate), instead of certifying stale D1 in-sync
        // and letting the export revert master with no retry.
        counts.apply_incomplete = true;
        counts.errors.push(`verse master-adoption batch: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  // 7s. Issue #728: STRUCTURAL adoptions — master's verse grouping landing in
  // D1. One component per unit, every statement version-CAS'd, audit rows
  // adjacent and gated on changes() > 0 in the SAME batch() (the pristine-pair
  // rule of step 3), apply_incomplete on a thrown batch (step 7's rule). Runs
  // after every content batch because the anchor's CONTENT was decided there
  // (and for the merge path, recorded speculatively in 6b); runs before 7a/7b so
  // landed anchors join adoptionsApplied for the lane reopen and the lost-CAS
  // cleanup exactly like a step-7 adoption.
  //
  // The no-overlap argument, per shape (see buildStructureAdoptionStmts):
  //   bridge — the anchor UPDATE widens verse_end only if EVERY absorbed row is
  //            still at its read version and nothing else sits in the widened
  //            range; each DELETE then requires the anchor at its new version
  //            covering it. Inside one D1 transaction those cannot diverge.
  //   split  — the anchor UPDATE narrows verse_end under its own CAS; each
  //            recreated INSERT requires the anchor at its new version NOT
  //            covering the verse, and no other row covering it either.
  // A lost anchor CAS writes nothing at all. A landed anchor whose sub-row
  // did not land can only leave a GAP (a verse master still carries, which the
  // next night's plain insert / absorb closes) — never two rows on one verse —
  // and is counted apply_incomplete so the watermark is withheld for the retry.
  const landedBridgeAdoptions: Array<StructureAdoption<ExistingVerseRow, VerseExtract>> = [];
  const recordFailedAtStep7 = recordFailed;
  if (plan.adoptions.length > 0) {
    for (const a of masterAdoptions) {
      const k = structureKey(a.v.chapter, a.v.verse);
      const ad = anchorByKey.get(k);
      if (ad && !anchorWrites.has(k)) {
        anchorWrites.set(k, {
          adoption: ad, v: a.v, oldVersion: a.oldVersion, mode: "merge",
          contentJson: a.v.contentJson, plainText: a.plainText,
        });
      }
    }
    const staged: StructureAnchorWrite[] = [];
    const lateFlags: typeof mergeConflicts = [];
    for (const ad of plan.adoptions) {
      const k = structureKey(ad.chapter, ad.anchor.verse);
      let aw = anchorWrites.get(k);
      if (!aw) {
        const kept = anchorKeep.get(k);
        const m = verses.find((v) => v.chapter === ad.chapter && v.verse === ad.anchor.verse);
        if (kept?.action === "keep_converged" && m) {
          // Same words, different grouping: master's content is lens-equal to
          // D1's, so writing master's bytes with master's verse_end adopts the
          // structure without changing anything a translator can see.
          aw = {
            adoption: ad, v: m, oldVersion: ad.anchor.version, mode: "converged",
            contentJson: m.contentJson, plainText: m.plainText,
          };
        } else {
          // The content merge refused the anchor (keep_alignment_refused /
          // keep_ai_master / keep_no_base / keep_master_unchanged). A component
          // cannot follow master's structure without its anchor, so it is kept
          // whole — nothing structural is written, so no overlap can result. The
          // content path's own flag (if it wrote one) takes precedence on this
          // verse; otherwise a keep_local_structure flag names the merge action.
          // Recorded now because step 6b has already run.
          //
          // Issue #749 note: a keep_ai_master anchor now writes no content flag,
          // so such a verse falls to the `otherwise` and mints
          // keep_local_structure with reason `anchor_keep_ai_master`. That is the
          // intended reading, not a leak of the retired flag: the STRUCTURE
          // dimension is separate from who won the target text, D1's grouping
          // still differs from Door43's, and the next export writes ours over
          // theirs — the same live condition `master_moved_non_human` already
          // reports. Reachable only when master actually re-grouped the verses.
          counts.structure_refused++;
          if (!mergeConflicts.some((mc) => mc.chapter === ad.chapter && mc.verse === ad.anchor.verse)) {
            const flag = {
              chapter: ad.chapter, verse: ad.anchor.verse, action: "keep_local_structure",
              reason: `anchor_${kept?.action ?? "unwritten"}`, overwrittenVersion: null,
              alignment: null, adopted: false, observedVersion: ad.anchor.version,
            };
            mergeConflicts.push(flag);
            lateFlags.push(flag);
          }
          console.warn("reimport: kept D1's verse structure — the anchor's content merge refused (issue #728)", {
            book, bibleVersion, chapter: ad.chapter, verse: ad.anchor.verse, kind: ad.kind, merge: kept?.action ?? null,
          });
          continue;
        }
      }
      staged.push(aw);
    }
    if (lateFlags.length > 0) {
      const ok = await recordVerseMergeConflicts(
        env, book, resource, bibleVersion,
        lateFlags.map((mc) => ({
          chapter: mc.chapter, verse: mc.verse, action: mc.action, reason: mc.reason,
          overwrittenVersion: mc.overwrittenVersion, alignment: mc.alignment, observedVersion: mc.observedVersion,
        })),
        now,
      );
      if (!ok) recordFailed = true;
    }
    // Review F2: when conflict recording failed, write NOTHING structural this
    // run — every mode, not just 'merge' (mirror of step 7). A bridge anchor in
    // pristine / ai_reseed / converged mode still DELETEs its absorbed rows, and
    // an absorbed row a human edited has only its speculative adopt_conflict
    // pointer (structure_absorbed_human_edit, pushed before 6b) to say so; with
    // that upsert lost, deleting the row would leave no recovery pointer and no
    // way for the retry to re-detect it (the row is gone). merge_record_failed
    // withholds the watermark, so the next run recomputes and retries. Anchors
    // in 'merge' mode were already counted/reported by step 7's branch when it
    // saw recordFailed; the rest (and all of them if only the lateFlags write
    // failed) are counted here.
    if (recordFailed && staged.length > 0) {
      const uncounted = staged.filter((aw) => aw.mode !== "merge" || !recordFailedAtStep7);
      if (uncounted.length > 0) {
        counts.skipped_edited += uncounted.length;
        counts.errors.push(
          `verse structure-adoption batch skipped for ${uncounted.length} component(s) in ${book} ${bibleVersion}: ` +
            `merge-conflict recording failed this run (see merge_record_failed)`,
        );
      }
      console.error("reimport: skipping verse structure-adoption batch — merge-conflict recording failed this run (issue #728)", {
        book, bibleVersion, skipped: staged.length,
      });
      staged.length = 0;
    }

    // Chunk whole components into ≤WRITE_BATCH-statement batches. A component
    // never straddles two batch() calls (its audit rows chain on changes()).
    const groups: StructureAnchorWrite[][] = [];
    let group: StructureAnchorWrite[] = [];
    let groupSize = 0;
    for (const aw of staged) {
      const size = structureComponentSize(aw);
      if (group.length > 0 && groupSize + size > WRITE_BATCH) {
        groups.push(group);
        group = [];
        groupSize = 0;
      }
      group.push(aw);
      groupSize += size;
    }
    if (group.length > 0) groups.push(group);

    for (const g of groups) {
      const stmts: D1PreparedStatement[] = [];
      const offsets: number[] = [];
      for (const aw of g) {
        offsets.push(stmts.length);
        stmts.push(...structureComponentStmts(env, book, bibleVersion, resource, userId, now, door43, aw));
      }
      try {
        const results = await env.DB.batch(stmts);
        g.forEach((aw, gi) => {
          const off = offsets[gi];
          const ad = aw.adoption;
          const k = structureKey(ad.chapter, ad.anchor.verse);
          if ((results[off]?.meta.changes ?? 0) === 0) {
            // Lost the anchor's CAS (or, for a bridge, an absorbed row moved):
            // nothing in the component was written. skipped_edited like every
            // lost-CAS content path, AND apply_incomplete in EVERY mode (review
            // F1; step 7's Codex P1.2 rule): master's re-structuring did not
            // land, so stamping the watermark would let the export republish
            // D1's structure over Door43's with no retry — the mode the
            // anchor's CONTENT was decided in says nothing about that.
            counts.skipped_edited++;
            counts.apply_incomplete = true;
            console.warn("reimport: verse structure adoption lost its version-CAS race; nothing written (issue #728)", {
              book, bibleVersion, chapter: ad.chapter, verse: ad.anchor.verse, kind: ad.kind, mode: aw.mode,
            });
            return;
          }
          if (aw.mode === "pristine") counts.updated++;
          else if (aw.mode === "ai_reseed") counts.reimported_ai++;
          else if (aw.mode === "merge") {
            counts.merge_adopted++;
            adoptionsApplied.add(k);
          }
          let subs = 0;
          let landed = 0;
          ad.absorbed.forEach((row, j) => {
            subs++;
            if ((results[off + 3 + 2 * j]?.meta.changes ?? 0) > 0) {
              landed++;
              adoptionsApplied.add(structureKey(ad.chapter, row.verse));
            }
          });
          ad.recreated.forEach((_m, j) => {
            subs++;
            if ((results[off + 3 + 2 * (ad.absorbed.length + j)]?.meta.changes ?? 0) > 0) landed++;
          });
          if (landed === subs) {
            counts.structure_adopted++;
            if (ad.kind === "bridge") landedBridgeAdoptions.push(ad);
          } else {
            counts.apply_incomplete = true;
            counts.errors.push(
              `verse structure adoption ${book} ${bibleVersion} ${ad.chapter}:${ad.anchor.verse} (${ad.kind}): ` +
                `anchor landed but ${subs - landed} of ${subs} structural row(s) did not`,
            );
          }
          console.warn("reimport: adopted master's verse structure over D1's (issue #728)", {
            book, bibleVersion, chapter: ad.chapter, verse: ad.anchor.verse, kind: ad.kind, mode: aw.mode,
            verseEnd: ad.anchorMaster.verseEnd, absorbed: ad.absorbed.map((r) => r.verse), recreated: ad.recreated.map((m) => m.verse),
          });
        });
      } catch (e) {
        // Correctness-bearing, like step 7: master's re-structuring did not land
        // and the export would revert it unretried without the taint.
        counts.apply_incomplete = true;
        counts.errors.push(`verse structure-adoption batch: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    // Post-confirm, best-effort, never chained (mirror of the bridge route):
    // statuses and lane checks keyed at verses that no longer have a row.
    if (landedBridgeAdoptions.length > 0) {
      try {
        await env.DB.batch(
          landedBridgeAdoptions.flatMap((ad) => {
            const from = ad.absorbed[0].verse;
            const to = Math.max(...ad.absorbed.map((r) => verseRangeEnd(r)));
            return [
              env.DB.prepare(DELETE_VERSE_STATUSES_RANGE_SQL).bind(book, ad.chapter, from, to),
              env.DB.prepare(DELETE_VERSE_LANE_CHECKS_RANGE_SQL).bind(book, ad.chapter, from, to),
            ];
          }),
        );
      } catch {
        // orphan cleanup is non-critical — same posture as verses.ts's bridge route.
      }
    }
  }

  // 7a. FIX 8: adopting master's edit changes words, but it happens on the
  // Workflow's write path, not verses.ts's PATCH route — so the checkoff-
  // reopen logic a normal save triggers (lanesToReopenOnVerseEdit /
  // reopenLaneChecks) never runs for it. Run it here for every LANDED
  // adoption (bounded by adoptionsApplied — a lost CAS race changed nothing,
  // so there's nothing to reopen). A parse failure on either side is treated
  // as "assume the words changed" (the safe direction — a stale check
  // surviving an edit is the failure mode this exists to close) rather than
  // thrown.
  //
  // FIX 4 CORRECTION: computing `lanes` used to happen AFTER an early return
  // that fired whenever the adopted content's plain text matched what was
  // there before (collapseWhitespaceForCompare, same rule as FIX A) — Task
  // 3's guard against deleting a checker's 'text' sign-off for a spurious
  // "adopt" that never actually changed the verse's text. But that early
  // return skipped `lanesToReopenOnVerseEdit` entirely, so it ALSO dropped
  // the 'tw' (Words) lane for any adoption whose `\w` TOKENIZATION changed
  // while its plain text did not — e.g. D1 [w("and"), text " ", w("the")]
  // vs master [w("and the")]: identical plain text ("and the"), but
  // `wordSequenceUnchanged: false`, so `lanesToReopenOnVerseEdit("ULT",
  // false)` should return `["text", "tw"]` and reopen Words. The old guard
  // fired first and reopened neither, leaving a Words checkoff signed off
  // against a changed aligned-word set. Fix: compute wordSequenceUnchanged
  // and the candidate lanes UNCONDITIONALLY, then drop only the 'text' lane
  // when plain text didn't change — 'tw' stays gated purely on
  // wordSequenceUnchanged, as lanesToReopenOnVerseEdit intends. Note:
  // plain_text is already whitespace-collapsed at extraction time
  // (importParsers.ts's collectPlainText, ~line 980), so
  // collapseWhitespaceForCompare here is defensive only, not the primary
  // equality check.
  //
  // FIX 3: the correctness-bearing DELETE and the best-effort broadcast are
  // both now issued via reopenLaneChecksBulk (laneReopen.ts), which batches
  // the DELETEs (one subrequest per REOPEN_WRITE_BATCH-sized slice, not one
  // per verse) and applies LANE_REOPEN_BROADCAST_CAP across this whole call.
  // `broadcastLaneReopens` (this function's parameter) controls whether the
  // broadcast half fires at all — see its own doc for which caller passes
  // which value and why.
  const landedAdoptions = masterAdoptions.filter((a) => adoptionsApplied.has(`${a.v.chapter}:${a.v.verse}`));

  // 7a-confirm. Two-phase reactivation, CONFIRMING half (2026-08-15 Codex
  // second-opinion review fix): step 6b's recordVerseMergeConflicts upsert
  // above runs SPECULATIVELY, before this CAS batch, and deliberately does
  // NOT clear resolved_at/resolved_by — only a LANDED adoption may do that,
  // so a verse whose adoption LOSES its CAS race never falsely reactivates a
  // conflict that was never actually overwritten. Scoped to `landedAdoptions`
  // only (never the lost ones, which deleteLostAdoptionConflicts below
  // handles on its own, disjoint ref set). See confirmAdoptedConflicts's and
  // verseMergeConflictSql.ts's UPSERT_VERSE_MERGE_CONFLICT_SQL doc comments
  // for the full incident this closes.
  //
  // Review F3: the confirm set is every speculative ADOPTED row whose write
  // landed — the exact complement of 7b's deleteLostAdoptionConflicts filter
  // below — not `landedAdoptions`, which only sees masterAdoptions. Step 7s adds
  // an absorbed row's key to adoptionsApplied when its DELETE lands, and its
  // structure_absorbed_human_edit pointer is an adopt_conflict like any other:
  // left unconfirmed, a previously resolved row on that verse kept its stale
  // resolved_at and the banner (resolved_at IS NULL) never showed the pointer.
  //
  // Only THIS run's own adopt_conflict (after the 6a refinement) may reactivate
  // a resolved row, because only it is a new overwrite a human must look at.
  // The upsert keeps a stored adopt_conflict's action when tonight's outcome is
  // a clean adopt or adopt_no_visible_change, so confirming those reactivated a
  // row a human had already resolved, with its old recovery pointer, and
  // re-raised the alert every night Door43 touched the verse again: a locked
  // book's `book_locked` adoptions, and markers-only changes such as restored
  // `\ts\*` (ZEC 1:17 ULT, 2026-09-24). A new row needs no confirm; it is
  // inserted unresolved.
  const confirmRefs = mergeConflicts
    .filter((mc) => mc.adopted && mc.action === "adopt_conflict" && adoptionsApplied.has(`${mc.chapter}:${mc.verse}`))
    .map((mc) => ({ chapter: mc.chapter, verse: mc.verse, overwrittenVersion: mc.overwrittenVersion, alignment: mc.alignment }));
  if (confirmRefs.length > 0) {
    await confirmAdoptedConflicts(env, book, resource, confirmRefs, now);
  }

  const reopenEntries: Array<{ chapter: number; verse: number; verseEnd?: number | null; lanes: CheckLane[] }> = [];
  for (const a of landedAdoptions) {
    const lanes = lanesForAdoption(bibleVersion, a.beforePlainText, a.plainText, a.beforeContentJson, a.v.contentJson);
    if (lanes.length === 0) {
      console.log("reimport: skipped lane reopen — adoption changed neither plain_text nor word sequence", {
        book, bibleVersion, chapter: a.v.chapter, verse: a.v.verse,
      });
      continue;
    }
    // #1205: a range row's adoption changes the text of every verse it covers,
    // before or after the adoption (master may regroup the range).
    reopenEntries.push({
      chapter: a.v.chapter,
      verse: a.v.verse,
      verseEnd: Math.max(a.v.verseEnd ?? a.v.verse, a.beforeVerseEnd ?? a.v.verse),
      lanes,
    });
  }
  await reopenLaneChecksBulk(env, book, reopenEntries, broadcastLaneReopens);

  // 7b. FIX 3 (cleanup half): the CAS batch above may have lost the race on
  // some adoptions (a human wrote the verse first). Their conflict row was
  // written speculatively in step 6b before we knew that — undo it now so
  // it never misdirects a reviewer to a version that still holds their
  // current text. Issues #1132/#1137: "undo" means delete a row 6b created,
  // and put a row that existed before 6b back as 6b found it (from the
  // capture its upsert stored on the row), so an earlier night's unreviewed
  // alert is not lost to tonight's race. Refused
  // verses (never attempted a write) are untouched —
  // `mc.adopted` is false for `keep_alignment_refused`, and
  // deleteLostAdoptionConflicts is additionally scoped to
  // `action IN ('adopt', 'adopt_conflict', 'adopt_no_visible_change')` as a second, independent guard.
  //
  // FIX 2 CORRECTION: this used to force `lostAdoptionRefs = []` whenever
  // `recordFailed`, on the theory that step 7's adoption-write batch never
  // ran, so nothing here could distinguish "never attempted" from "tried and
  // lost the race" — and running the cleanup would erase whatever
  // verse_merge_conflicts rows DID land from step 6b's WRITE_BATCH-sized
  // slices before the failing slice. That reasoning protected the wrong
  // thing: recordVerseMergeConflicts can fail on batch k>1 with batches
  // 1..k-1 already persisted, and step 7 above skips the ENTIRE adoption
  // write batch when recordFailed (not just the un-recorded slice) — so
  // EVERY row from those earlier-persisted slices asserts
  // `overwritten_version = ex.version` for a verse whose CAS write was never
  // attempted at all. That is a false claim, not evidence worth preserving —
  // it would point a reviewer at a version as "replaced" when the replacement
  // never happened. Since adoptionsApplied is provably empty on the
  // recordFailed path (step 7's else-branch, which is the only place
  // anything gets added to it, never runs), the plain filter below already
  // selects every planned adoption ref in that case — there is no special
  // case left to write; forcing `[]` was actively wrong.
  const lostAdoptionRefs = mergeConflicts
    .filter((mc) => mc.adopted && !adoptionsApplied.has(`${mc.chapter}:${mc.verse}`))
    .map((mc) => ({ chapter: mc.chapter, verse: mc.verse }));
  if (lostAdoptionRefs.length > 0) {
    // Same `run` passed to step 6b's recordVerseMergeConflicts call above:
    // only rows whose speculation this run still owns are undone (see that
    // function's doc comment).
    await deleteLostAdoptionConflicts(env, book, resource, lostAdoptionRefs, run);
  }

  // 8. Tally this run's landed merge conflicts. FIX 2: excludes a clean
  // "adopt" (master moved, we didn't) — that case needs no human judgment, so
  // it is durably recorded (step 6b, for the audit trail) but not counted
  // here, matching the banner alert's filter (see the book-level call sites
  // in runReimport / runChunkedReimport, which read verse_merge_conflicts
  // directly rather than the rows this call staged). Issue #633: also excludes
  // "adopt_no_visible_change" — same audit-only intent; counting it here would
  // make the UI reimport summary say "flagged for review (merge conflict)" for
  // a cosmetic write. FIX 5: this run's recording failure (if any) is surfaced
  // via merge_record_failed so the caller can fold it into the book-level alert
  // instead of silently letting the "Recorded durably" claim go unverified.
  const liveConflicts = mergeConflicts.filter(
    (mc) =>
      (!mc.adopted || adoptionsApplied.has(`${mc.chapter}:${mc.verse}`)) &&
      mc.action !== "adopt" &&
      mc.action !== "adopt_no_visible_change",
  );
  counts.merge_conflicts += liveConflicts.length;
  // The rows a human must review — every landed conflict EXCEPT keep_ai_master,
  // which is D1-wins and reported on its own summary line (#706). Since #749
  // that action never enters `mergeConflicts` in the first place (see the push
  // above), so this filter matches nothing on the verse side today; it is kept
  // as a belt-and-braces guard, because the counter's contract is "conflicts a
  // human must review" and a future caller pushing the action back in must not
  // silently inflate it. It stays a distinct counter (rather than
  // `merge_conflicts - merge_kept_ai`) so the TSV side, where the two counters
  // do not nest, can report the same fact without the subtraction cancelling a
  // real flag against an unrelated kept-alone row.
  counts.merge_master_wins += liveConflicts.filter(
    (mc) => mc.action !== "keep_ai_master",
  ).length;
  if (recordFailed) counts.merge_record_failed = true;

  // 9. Issue #727: structural post-check. Every chapter this call touched must
  //    still cover DISJOINT verse ranges — a `1-2` bridge beside a standalone
  //    `2` would render as `\v 1-2` + `\v 2` (buildUsfm now refuses it with
  //    VerseRangeOverlapError, so the export for this resource would fail every
  //    night until someone noticed). Checked HERE, after every write batch, so
  //    the night it happens is the night it is counted: `structure_overlap`
  //    withholds the (book, resource) watermark in shouldRecordResourceSync.
  //    ONE query per touched chapter (not per verse) — the same subrequest
  //    budget every batch in this function is sized against. Read-only and
  //    diagnostic: it never edits rows, since which of the two rows is the
  //    corrupt one is a human call.
  for (const ch of chapters) {
    const rs = await env.DB.prepare(
      `SELECT verse, verse_end FROM verses
        WHERE book = ?1 AND bible_version = ?2 AND chapter = ?3
        ORDER BY verse ASC, verse_end ASC`,
    )
      .bind(book, bibleVersion, ch)
      .all<{ verse: number; verse_end: number | null }>();
    const pairs = findOverlappingRanges(rs.results);
    if (pairs.length === 0) continue;
    counts.structure_overlap += pairs.length;
    console.error("reimport: chapter left with OVERLAPPING verse ranges — watermark withheld (issue #727)", {
      book, bibleVersion, chapter: ch,
      overlaps: pairs.map((p) => `${formatVerseRange(p.a)} ∩ ${formatVerseRange(p.b)}`),
    });
  }

  return counts;
}

// Per-row upsert fallback — the original, error-isolated implementation. Invoked
// only when the batched applyVerseRows hits an atomic batch() error, so one bad
// verse can't sink a whole chapter. Keys off each verse's own chapter.
//
// Issue #728: this path receives no MergeCutoff and does NOT run planStructure.
// It is structure-safe by construction rather than by planning: the slice it
// receives is the failed step-3 slice, from which applyVerseRows has already
// removed every master verse the planner owns (skipMasterKeys) and every
// structural anchor (lifted into step 7s). What remains are verses whose
// components agreed on both sides, so copying verse_end from master here is a
// no-op structurally. If a future caller ever hands this function raw master
// verses, that guarantee is gone — plan first.
async function applyVerseRowsPerRow(
  env: Env,
  book: string,
  bibleVersion: "ULT" | "UST",
  verses: VerseExtract[],
  userId: number | null,
): Promise<ReimportCounts> {
  const counts = zeroCounts();
  if (verses.length === 0) return counts;

  const now = Math.floor(Date.now() / 1000);
  for (const v of verses) {
    try {
      // Try insert first; cheap signal for "doesn't exist locally".
      //
      // #686: sync_merge, DOOR43_ACTOR_UNMEASURED. This per-row fallback path
      // (only reached when the batched applyVerseRows path threw) has no
      // MergeCutoff/lineage in scope — it is not worth threading one through
      // just to name an author on the rare fallback slice.
      // Issue #727: same version floor as the batched INSERT above (see
      // REIMPORT_INSERT_VERSE_VERSION_SQL) — this fallback re-mints the same
      // rows and would otherwise re-open the stale-If-Match hole on them.
      const ins = await env.DB.prepare(
        `INSERT INTO verses (book, chapter, verse, verse_end, bible_version, content_json, plain_text,
           version, last_change_action, last_change_source, last_change_actor)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7,
           ${REIMPORT_INSERT_VERSE_VERSION_SQL},
           ?8, ?9, ?10)
         ON CONFLICT(book, chapter, verse, bible_version) DO NOTHING`,
      )
        .bind(
          book, v.chapter, v.verse, v.verseEnd, bibleVersion, v.contentJson, v.plainText,
          ...provenanceValues({ action: "sync_merge", source: "dcs_sync", actor: DOOR43_ACTOR_UNMEASURED }),
        )
        .run();
      if ((ins.meta.changes ?? 0) > 0) {
        counts.inserted++;
        // Read the minted version back so the audit row is truthful (the
        // batched path computes it in SQL; here the INSERT has already landed,
        // so the floor expression would now read one too high).
        const minted = await env.DB.prepare(
          `SELECT version FROM verses WHERE book = ?1 AND chapter = ?2 AND verse = ?3 AND bible_version = ?4`,
        )
          .bind(book, v.chapter, v.verse, bibleVersion)
          .first<{ version: number }>();
        await logEdit(
          env, "verse",
          `${book}/${v.chapter}/${v.verse}/${bibleVersion}`,
          book, userId, null, minted?.version ?? 1, "create",
          { plain_text: v.plainText, content: v.contentJson },
        );
        continue;
      }
      // Exists locally — SELECT first so we can short-circuit on byte-equal
      // content. content_json is produced by extractVersesForRange in both
      // directions (bootstrap + reimport), so byte-compare is stable for
      // pristine rows. version/updated_by/latest_source drive the pristine vs
      // AI-only vs human-edited classification (mirrors the batched path).
      const existing = await env.DB.prepare(
        `SELECT content_json, plain_text, verse_end, version, updated_by,
                (SELECT source FROM edit_log
                   WHERE kind = 'verse'
                     AND row_key = ?1 || '/' || ?2 || '/' || ?3 || '/' || ?4
                     AND (book = ?1 OR book IS NULL)
                     AND action IN ('create', 'update', 'bridge', 'split')
                   ORDER BY id DESC LIMIT 1) AS latest_source
           FROM verses
          WHERE book = ?1 AND chapter = ?2 AND verse = ?3 AND bible_version = ?4`,
      )
        .bind(book, v.chapter, v.verse, bibleVersion)
        .first<{
          content_json: string;
          plain_text: string | null;
          verse_end: number | null;
          version: number;
          updated_by: number | null;
          latest_source: string | null;
        }>();
      // Issue #609 deliberately does NOT add its normalization lens here, and this
      // is not drift-by-omission: this function is only ever called with verses
      // the batched path had ALREADY staged for a write, so a verse the lens
      // suppressed can never reach it, and adding the lens here would change
      // nothing except which counter a human-edited verse lands in. If that
      // calling contract ever changes — if this becomes reachable for verses the
      // batched diff skipped — this comparison has to grow the same lens the
      // pristine/AI-only branches use (isNormalizedNoopVerseWrite) or the churn
      // comes back through the fallback.
      if (
        existing &&
        existing.content_json === v.contentJson &&
        (existing.plain_text ?? null) === (v.plainText ?? null) &&
        (existing.verse_end ?? null) === (v.verseEnd ?? null)
      ) {
        counts.skipped_noop++;
        continue;
      }
      // AI-only verse (updated_by set, latest content edit_log source is AI):
      // re-seed from master + reclaim to master-owned via a version-CAS UPDATE
      // (no `updated_by IS NULL` guard). A human edit landing first bumps version
      // → 0 rows → skipped_edited. Human-edited verses fall through to the
      // pristine UPDATE below, whose `updated_by IS NULL` guard skips them.
      const aiOnly =
        existing != null &&
        existing.updated_by != null &&
        isReimportableRow({
          updated_by: existing.updated_by,
          latestSource: existing.latest_source ?? null,
          deleted_at: null,
          kind: "verse",
        });
      if (aiOnly) {
        // #686: sync_reseed, DOOR43_ACTOR_UNMEASURED — same fallback-path
        // reasoning as the insert above.
        const upd = await env.DB.prepare(
          `UPDATE verses
              SET content_json = ?1, plain_text = ?2, verse_end = ?3,
                  updated_by = NULL, version = version + 1, updated_at = ?4, ${provenanceSet(10)}
            WHERE book = ?5 AND chapter = ?6 AND verse = ?7 AND bible_version = ?8
              AND version = ?9`,
        )
          .bind(
            v.contentJson, v.plainText, v.verseEnd, now, book, v.chapter, v.verse, bibleVersion, existing!.version,
            ...provenanceValues({ action: "sync_reseed", source: "dcs_sync", actor: DOOR43_ACTOR_UNMEASURED }),
          )
          .run();
        if ((upd.meta.changes ?? 0) > 0) {
          counts.reimported_ai++;
          await logEdit(
            env, "verse",
            `${book}/${v.chapter}/${v.verse}/${bibleVersion}`,
            book, userId, existing!.version, existing!.version + 1, "update",
            { plain_text: v.plainText, content: v.contentJson },
          );
        } else {
          counts.skipped_edited++;
        }
        continue;
      }
      // #686: sync_merge, DOOR43_ACTOR_UNMEASURED — same fallback-path
      // reasoning as the insert above.
      const upd = await env.DB.prepare(
        `UPDATE verses
            SET content_json = ?1, plain_text = ?2, verse_end = ?3,
                version = version + 1, updated_at = ?4, ${provenanceSet(9)}
          WHERE book = ?5 AND chapter = ?6 AND verse = ?7 AND bible_version = ?8
            AND updated_by IS NULL`,
      )
        .bind(
          v.contentJson, v.plainText, v.verseEnd, now, book, v.chapter, v.verse, bibleVersion,
          ...provenanceValues({ action: "sync_merge", source: "dcs_sync", actor: DOOR43_ACTOR_UNMEASURED }),
        )
        .run();
      if ((upd.meta.changes ?? 0) > 0) {
        counts.updated++;
        const got = await env.DB.prepare(
          `SELECT version FROM verses
            WHERE book = ?1 AND chapter = ?2 AND verse = ?3 AND bible_version = ?4`,
        )
          .bind(book, v.chapter, v.verse, bibleVersion)
          .first<{ version: number }>();
        if (got) {
          await logEdit(
            env, "verse",
            `${book}/${v.chapter}/${v.verse}/${bibleVersion}`,
            book, userId, got.version - 1, got.version, "update",
            { plain_text: v.plainText, content: v.contentJson },
          );
        }
      } else {
        counts.skipped_edited++;
      }
    } catch (e) {
      counts.errors.push(
        `verse ${bibleVersion} ${book} ${v.chapter}:${v.verse}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  return counts;
}

// ── Audit ──────────────────────────────────────────────────────────────────

async function logEdit(
  env: Env,
  kind: "tn" | "tq" | "twl" | "verse",
  rowKey: string,
  book: string,
  userId: number | null,
  prevVersion: number | null,
  newVersion: number,
  action: "create" | "update",
  payload: unknown,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO edit_log
       (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, source)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
  )
    .bind(kind, rowKey, book, userId, prevVersion, newVersion, action, JSON.stringify(payload), REIMPORT_SOURCE)
    .run();
}

// ── Chunked, SHA-gated, diff-aware reimport (Workflow path) ─────────────────
//
// reimportBookFromDcs (above) runs in one call and is used by the HTTP route
// (client-supplied chapters) + first-time bootstrap. It is NOT safe inside a
// Cloudflare Workflow step for a large book — per-chapter re-parse + sequential
// D1 round-trips blow the 600 000 ms step limit (what failed on Isaiah). The
// functions below run the same row-level logic but:
//   1. skip a whole (book,resource) when its DCS file commit SHA is unchanged,
//   2. fetch each changed file once and stage it to R2,
//   3. process chapters in REIMPORT_CHAPTER_CHUNK-sized Workflow steps,
//   4. for TSV, skip chapters whose pristine content already matches DCS.
// No per-book lock is taken: a Workflow step REPLAYS on retry, so a held lock
// would self-deadlock; the pristine `WHERE updated_by IS NULL ...` UPDATE guard
// (unchanged) is the real protection against clobbering a concurrent edit.

interface StagedResource {
  resource: Resource;
  changed: boolean;        // false → SHA unchanged, DCS 404, or own-publish
  masterSha: string | null;
  r2Key: string | null;    // staged file location when changed
  // True when master's bytes were EXACTLY the render we last pushed, so
  // master's movement was the merge of our own export and there is no foreign
  // edit to merge — see ownPublish.ts and markOwnPublishConverged. Implies
  // `changed: false`, but for a completely different reason than a SHA match or
  // a 404, so it is reported separately (own_publish_converged).
  ownPublish?: boolean;
  // TSV resources only (issue #485, second P1 follow-up): true when this
  // staged file's fetch carried fetchDcsMasterText's independent completeness
  // proof — see fetchTsvMasterVerified and softDeleteRemovedTsvRows. Always
  // false for ult/ust (unused there; verses are never row-pruned by chapter
  // absence) and for any entry where changed is false (nothing staged).
  verifiedComplete: boolean;
  // Who moved master's file since `sync.sourceSha` (#540 item 1), measured here
  // because this is the only place in the nightly path that talks to DCS per
  // pair — and measured only for a resource that is actually being staged, so a
  // SHA-unchanged or own-publish resource costs nothing. Rides the plan's
  // `step.do` result into every chunk step, which is what keeps it one fetch per
  // pair per run rather than one per chunk.
  //
  // Absent on a plan replayed from a Workflow instance that started before this
  // shipped; masterMayHoldHumanEdit reads that absence as "a human may have",
  // which is the pre-existing behavior.
  lineage?: MasterLineageSummary | null;
  // #790: ref -> content_json map parsed once in the plan step from the exact
  // render at the confirmed boundary. Chunk steps consume this compact JSON
  // instead of reparsing a historical whole-book USFM file.
  confirmedBaseR2Key?: string | null;
  // #653: merge_no_base flags the SAME walk retired for this (book, resource).
  // Seeded into the run summary from the plan, not from a chunk — the clear is
  // per pair and happens at staging time, so counting it in a chunk would
  // either multiply it by the chunk count or be lost on a Workflow replay that
  // re-serves the memoized plan. Absent on a plan staged before this shipped.
  noBaseCleared?: number;
  // Issue #639. Set when the stale-base gate REFUSED this resource's incoming
  // file: master presents a wholesale translationCore re-export taken from a
  // snapshot older than the state D1 last adopted. Implies `changed: false` AND
  // `masterSha: null`, deliberately and for two different reasons —
  //   * `changed: false` keeps reimportStagedChunk from applying a single verse,
  //     so D1 keeps the content it already has and nothing is version-bumped
  //     (strictly better than adopting and relying on the export to hold);
  //   * `masterSha: null` mirrors the TSV truncation gate above: the sync step
  //     only stamps a watermark for an entry carrying a real SHA, so the
  //     watermark stays where it was and checkMasterFreshness reports
  //     `master_ahead`, which stops tonight's export from republishing the
  //     revert.
  // The value is a plain JSON object because it rides a Workflow step's
  // serialized return value into runChunkedReimport's sync step, which is where
  // the durable record and the banner are written.
  staleBaseHold?: StaleBaseHold | null;
  // Issue #639. The MIRROR of staleBaseHold: the gate fired and the operator's
  // narrow `allowStaleBase` override let it through anyway, so this entry is
  // `changed: true` and master WILL be adopted. Carried so the sync step can
  // still write the durable record and raise the force-released banner —
  // an override that consents to a risk must leave a record of having been
  // used, exactly like idBlockedOverride's raise-instead-of-clear.
  staleBaseOverridden?: StaleBaseHold | null;
  // Issue #1035. Which unstamped branch produced this entry, so the run ledger
  // can tell them apart from the no-file entry (also `changed: false`,
  // `masterSha: null`, and not a failure). Absent on a plan replayed from a
  // Workflow instance that started before this shipped, which reads as the old
  // behavior (ledger success); nothing gates on these.
  ownPublishUnstamped?: boolean;
  // Issue #1418: set on a tn/tq/twl entry of a LOCKED book whose master file
  // was staged for the mirror pass (mirrorLockedTsv). Staged whatever the SHA
  // says, so a locked book whose D1 drifted from a quiet master still heals.
  // `cutoff` is the confirmed-push boundary paired with that fetch; a pending
  // row is one changed in the app after it. Absent = no mirror for this entry.
  mirror?: {
    r2Key: string;
    verifiedComplete: boolean;
    cutoff: { confirmedAt: number | null; editId: number | null };
  } | null;
  fetchFailed?: boolean;
  tsvTruncated?: boolean;
  // Issue #857: this pair's merge-ancestor boundary (getMasterConfirmedAt),
  // read while staging THIS file and after loadMasterLineage (which can
  // itself advance it via #658). The prune step judges the staged file
  // against this, not a fresh read: another Workflow instance can export an
  // AI-only row and advance the watermark while the chunk steps run, and a
  // newer boundary against this older file makes that row look exported and
  // then removed on master, so the prune would delete it. For TSV kinds the
  // value is the boundary read before the fetch plus this run's own lineage
  // stamp, so an outside advance in that window is dropped and the value never
  // certifies more than the fetch-time boundary plus this run's own confirmed
  // render (#1048, pairStagedTsvCutoff). Only the two
  // boundary fields, so the memoized plan stays plain JSON. Absent on a plan
  // replayed from an instance that started before this shipped; the prune
  // then falls back to a fresh read.
  stagedCutoff?: { confirmedAt: number | null; editId: number | null };
}

// The run-summary counters decided at staging time, seeded from the memoized
// plan (see the call site in runChunkedReimport for why seeding happens out
// here and not inside a step).
function seedPerResourceFromPlan(entries: StagedResource[]): Record<Resource, ReimportCounts> {
  const perResource = freshPerResource();
  for (const e of entries) {
    if (e.ownPublish) perResource[e.resource].own_publish_converged++;
    // Issue #639. Seeded from the PLAN, not from a chunk: the refusal is
    // file-level and was decided at staging time, and seeding it out here (not
    // inside a `step.do`) keeps it correct across a Workflow replay, which
    // re-serves the memoized plan but does NOT re-run any closure that mutated
    // `perResource` from inside a step.
    // #653: same seeding rationale as own_publish_converged above — the clear
    // ran inside the plan step, so its count comes from the plan.
    if (e.noBaseCleared) perResource[e.resource].merge_no_base_cleared += e.noBaseCleared;
    if (e.staleBaseHold) perResource[e.resource].stale_base_held++;
    if (e.staleBaseOverridden) perResource[e.resource].stale_base_overridden++;
    // Issue #1033: same plan-seeding rationale. The sync step's
    // `if (!e.masterSha) continue;` leaves this resource unstamped.
    if (e.changed && !e.masterSha) perResource[e.resource].master_sha_unknown++;
    // Issue #1035: same plan-seeding rationale; each flag marks a branch that
    // left source_sha unstamped (see StagedResource).
    if (e.ownPublishUnstamped) perResource[e.resource].own_publish_unstamped++;
    if (e.fetchFailed) perResource[e.resource].fetch_failed++;
    if (e.tsvTruncated) perResource[e.resource].tsv_truncated++;
  }
  return perResource;
}

export const seedPerResourceFromPlanForTest = seedPerResourceFromPlan;

interface ReimportPlan {
  maxChapter: number;
  entries: StagedResource[];
}

function freshPerResource(): Record<Resource, ReimportCounts> {
  return { ult: zeroCounts(), ust: zeroCounts(), tn: zeroCounts(), tq: zeroCounts(), twl: zeroCounts() };
}

function mergePerResource(
  into: Record<Resource, ReimportCounts>,
  from: Record<Resource, ReimportCounts>,
): void {
  for (const r of ALL_RESOURCES) addCounts(into[r], from[r]);
}

async function readStaged(env: Env, key: string): Promise<string | null> {
  const obj = await env.BLOBS.get(key);
  return obj ? await obj.text() : null;
}

// Upsert the per-(book,resource) sync watermark. `origin` is provenance only;
// only 'import'/'reimport' watermarks are written as skip gates.
//
// This union does NOT enumerate every value the column can hold:
// markOwnPublishConverged writes 'own_publish' via its own direct UPDATE (it
// must not touch source_sha's other fields the way this upsert does), and
// migration 0028's schema comment predates both that and 'reimport_withheld'.
// The column has no CHECK constraint and its only reader renders it as a raw
// string (admin.ts → AdminPanel's `origin:` caption), so this is a
// documentation gap rather than a correctness one.
export async function recordResourceSync(
  env: Env,
  book: string,
  resource: Resource,
  sha: string,
  origin: "import" | "reimport" | "export" | "reimport_withheld",
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO book_resource_syncs (book, resource, source_sha, synced_at, origin)
     VALUES (?1, ?2, ?3, unixepoch(), ?4)
     ON CONFLICT(book, resource) DO UPDATE SET
       source_sha = excluded.source_sha,
       synced_at = excluded.synced_at,
       origin = excluded.origin`,
  )
    .bind(book, resource, sha, origin)
    .run();
}

// One (book, resource) sync row, including migration 0048's record of what the
// export last published. Read as ONE row rather than as separate
// storedResourceSha + pushed-render queries: planAndStageBookResources runs
// per resource inside the nightly Workflow step, and the whole reason that
// method is shaped the way it is is the Cloudflare subrequest budget (see the
// nightly-sync-subrequest-cap lesson in STATE.md) — this keeps the own-publish
// recognition free of any extra D1 round trip.
export interface ResourceSyncState {
  sourceSha: string | null;
  // When we last stamped this pair's watermark, i.e. when D1 adopted
  // `sourceSha` (migration 0028, so present in every fallback tier below except
  // the source_sha-only one). Read here rather than in a separate query for the
  // same subrequest-budget reason the rest of this row is: it feeds the
  // stale-base gate (issue #639, staleBaseGate.ts), which needs "the newest
  // master state D1 holds" as its reference point.
  syncedAt: number | null;
  pushedBlobSha: string | null;
  pushedReadAt: number | null;
  // P1.3: the edit_log id boundary (0050's pushed_edit_id) of the render
  // pushedBlobSha/pushedReadAt describe. Read from the SAME row snapshot as
  // pushedReadAt so, on recognition, markOwnPublishConverged can stamp
  // master_confirmed_edit_id from the same render pushedReadAt stamps
  // master_confirmed_at — the two can never drift to different renders.
  pushedEditId: number | null;
  /** Consecutive byte-comparison declines — see migration 0048's column doc. */
  declines: number;
}

// Reads columns added by migration 0048, so a failure is handled — but NARROWLY,
// and this is the important part.
//
// The hazard: if the code ships before its migration is applied (`wrangler deploy
// --env production` without `db:migrate:remote`, or a failed remote migration),
// this SELECT throws `no such column`. This repo has been bitten by exactly that
// shape before (0036 unapplied → /api/chapters/* 500s).
//
// The FIRST version of this guard returned an all-null state on any error, which
// was a worse bug than the one it prevented: `sourceSha: null` also disables the
// PRE-EXISTING SHA skip gate below, so during a migration lag every book would
// fully re-fetch and re-import every night — straight into the Cloudflare
// subrequest cap, which starves later books, leaves D1 stale, and lets the export
// render stale data over master. That is the exact incident class this PR exists
// to close, re-introduced through the back door.
//
// So: on failure, fall back to the pre-0048 single-column query. If THAT succeeds,
// the schema is genuinely behind — the SHA gate keeps working at full strength and
// only own-publish recognition goes inert until the migration lands. If it ALSO
// fails, this is not a schema problem but a real D1 fault, and the throw is left
// to propagate: on the nightly path that hands it to the wrapping `step.do` for
// retry-with-backoff (a transient fault should be retried, not silently degraded),
// and on the user path it surfaces as a failed pull, which is the pre-existing
// behavior for a broken database.
//
// Logged loudly either way, because silently-disabled recognition is how the
// original watermark bug survived for months.
async function resourceSyncState(env: Env, book: string, resource: Resource): Promise<ResourceSyncState> {
  try {
    const row = await env.DB.prepare(
      `SELECT source_sha, synced_at, pushed_blob_sha, pushed_read_at, pushed_edit_id, own_publish_declines
         FROM book_resource_syncs WHERE book = ?1 AND resource = ?2`,
    )
      .bind(book, resource)
      .first<{
        source_sha: string | null;
        synced_at: number | null;
        pushed_blob_sha: string | null;
        pushed_read_at: number | null;
        pushed_edit_id: number | null;
        own_publish_declines: number | null;
      }>();
    return {
      sourceSha: row?.source_sha ?? null,
      syncedAt: row?.synced_at ?? null,
      pushedBlobSha: row?.pushed_blob_sha ?? null,
      pushedReadAt: row?.pushed_read_at ?? null,
      pushedEditId: row?.pushed_edit_id ?? null,
      declines: row?.own_publish_declines ?? 0,
    };
  } catch (e) {
    console.error("reimport sync-state read failed; retrying without 0050's pushed_edit_id", {
      book,
      resource,
      error: e instanceof Error ? e.message : String(e),
    });
    // 0050 may lag 0048 (deploy raced its migration). Retry the 0048-era read so
    // own-publish recognition stays ON — only the PRECISE boundary degrades to
    // null (reconstruction falls back to the timestamp). A missing 0050 column
    // must NOT disable the AMOS-revert fix 0048 provides: turning recognition off
    // fleet-wide is exactly the failure this whole area exists to prevent, so it
    // is reserved for the case where even the 0048 columns are absent.
    try {
      const row = await env.DB.prepare(
        `SELECT source_sha, synced_at, pushed_blob_sha, pushed_read_at, own_publish_declines
           FROM book_resource_syncs WHERE book = ?1 AND resource = ?2`,
      )
        .bind(book, resource)
        .first<{
          source_sha: string | null;
          synced_at: number | null;
          pushed_blob_sha: string | null;
          pushed_read_at: number | null;
          own_publish_declines: number | null;
        }>();
      console.error("reimport: migration 0050 appears unapplied — precise merge boundary OFF (timestamp fallback), own-publish recognition intact", {
        book,
        resource,
      });
      return {
        sourceSha: row?.source_sha ?? null,
        syncedAt: row?.synced_at ?? null,
        pushedBlobSha: row?.pushed_blob_sha ?? null,
        pushedReadAt: row?.pushed_read_at ?? null,
        pushedEditId: null,
        declines: row?.own_publish_declines ?? 0,
      };
    } catch (e2) {
      console.error("reimport sync-state 0048 read also failed; retrying source_sha only", {
        book,
        resource,
        error: e2 instanceof Error ? e2.message : String(e2),
      });
      // Even the 0048 columns are gone — a genuinely behind schema (or a real D1
      // fault, in which case storedResourceSha throws and propagates to the
      // step.do retry / failed request, NOT a fleet-wide full reimport). SHA gate
      // stays intact; only own-publish recognition goes off until the migration
      // lands.
      const sourceSha = await storedResourceSha(env, book, resource);
      console.error("reimport: migration 0048/0050 appears unapplied — own-publish recognition is OFF, SHA gate intact", {
        book,
        resource,
      });
      // syncedAt: null degrades the stale-base gate to its fail-open branch
      // ("no_synced_at") for as long as the schema is behind — the same
      // direction every other degradation in this function takes, and the
      // pre-existing adopt behavior.
      return { sourceSha, syncedAt: null, pushedBlobSha: null, pushedReadAt: null, pushedEditId: null, declines: 0 };
    }
  }
}

// Same maintainer the other reimport/export alerts target — see
// verseMergeConflicts.ts's ALERT_USERNAME and exportWorkflow.ts's
// EXPORT_ALERT_USERNAME, both local copies for the same reason. Keep in sync.
const OWN_PUBLISH_ALERT_USERNAME = "deferredreward";

// Consecutive MEASURED rewrites (accountOwnPublishDecline's "rewritten" verdict:
// our own merge is master's newest commit to the file and the bytes still differ)
// before we raise a banner. Declines that a Door43 editor's or the bot's commit
// explains no longer count at all — they were what tripped this banner for JER
// tq on 2026-09-01, three nights of evening AI pushes in a row — so a single
// rewrite is already strong evidence. Three stays as the bar anyway: one night's
// verdict rests on one author date and one classification, and the banner asks a
// human to act on it.
const OWN_PUBLISH_INERT_THRESHOLD = 3;

// The ONE place both entry paths run the byte comparison, so the nightly cron and
// the admin "Pull from Door43" route cannot drift apart on how recognition is
// decided or accounted for. What each does with the verdict still differs, and
// deliberately (see the call sites) — this owns the decision, not the response.
//
// The decline bookkeeping that makes the fix's own inertness visible does NOT
// live here any more: a `content_differs` verdict is attributed later the same
// run, from the lineage walk (accountOwnPublishDecline, called by
// loadMasterLineage), because only the walk can say WHY master differs. A
// recognition still resets the counter for free, inside the watermark UPDATE.
async function recognizePushedRender(raw: string, sync: ResourceSyncState): Promise<OwnPublishResult> {
  // Warm-up short-circuit: with nothing recorded to compare against the verdict is
  // fixed regardless of the bytes, so don't hash a whole book file to learn it.
  if (!sync.pushedBlobSha) return { recognized: false, readAt: null, reason: "no_pushed_render" };

  return recognizeOwnPublish({
    masterBlobSha: await gitBlobShaOrNull(raw),
    pushedBlobSha: sync.pushedBlobSha,
    pushedReadAt: sync.pushedReadAt,
  });
}

// Attribute tonight's `content_differs` decline by MEASURING the merge of our
// push (findOurMergeAfterRead + judgeOwnPublishDecline in ownPublish.ts have the
// argument), and keep the measured-rewrite counter that drives the inert banner:
//   preserved  — the merge of our push holds exactly the bytes we pushed, so the
//                merge job is proven not to be rewriting this file; tonight's
//                mismatch is whatever landed after it (named from the walk).
//                Counter to 0, and any standing banner comes down — this is the
//                one observation that refutes the banner's claim.
//   rewritten  — the merge of our push holds other bytes: the merge job changed
//                what we pushed, measured directly, whatever landed afterwards.
//                Counter +1; on crossing the threshold, the banner.
//   unmeasured — nothing to say tonight (walk empty, tonight's branch not merged
//                yet, missing dates, tree read failed). The counter does not move
//                on absence, in either direction.
// The walk is the lineage walk when the pair has one (its window starts at
// master_confirmed_at, which is always older than pushed_read_at), and a fresh
// one from pushed_read_at when it does not. The blob read is one tree fetch per
// declining pair per night, only when a merge after the read exists.
//
// Only `content_differs` reaches here (the call sites gate on it). The other
// declines mean the comparison never really ran (unhashable master, half-written
// row), and counting "we couldn't measure" as "we measured a difference" is the
// absent-measurement-as-evidence mistake this codebase has a standing rule
// against. Best-effort throughout: this is observability, and it must never fail
// a sync that is otherwise doing its job correctly.
// #1349: Door43 reads one #658 stamp may spend on parent lookups when the walk
// holds a human commit (judgeLineageStampAncestry). Each read is one commit's
// own parents: one subrequest, timed out at DCS_POLL_FETCH_TIMEOUT_MS, and the
// first failure ends the judgment, so a hanging Door43 costs one timeout.
// Measured needs on the live path (2026-11-12/13): 2CH twl 12 (1 above our
// merge, 11 for the chain of other books' exports back to #1012 below it),
// EZK tn night 1: 15 (6 above, 9 below). Past the cap the stamp is withheld,
// never assumed. 20 reads is 20 subrequests per declined (book, resource)
// pair, the same ceiling the earlier cut (10 reads of up to 2 subrequests
// each) was sized to. From the ledger the chain is free.
const MAX_LINEAGE_ANCESTRY_READS = 20;

async function accountOwnPublishDecline(
  env: Env,
  book: string,
  resource: Resource,
  file: { repo: string; path: string },
  walked: MasterCommitPage | null,
  sync: ResourceSyncState,
  observedAt = Date.now(),
  stats?: LineageStats,
  // #1058: the master commit the caller's file was fetched at. The walk reads
  // master's CURRENT tip, so our merge can be in it yet newer than that file;
  // #658's stamp is then withheld (see below). `undefined` means the caller did
  // not pin its file and keeps the unpinned behavior; `null` means it pinned
  // but the sha is unknown, which proves nothing.
  pinnedSha?: string | null,
  // #1349: the ledger's recorded parents for every repo commit in its window
  // (readLedgerMasterLineage's repoParents), when the walk came from it.
  repoParents?: ReadonlyMap<string, readonly string[] | null>,
): Promise<void> {
  const source = `own_publish_inert:${book}:${resource}`;
  try {
    if (!sync.pushedBlobSha) return; // content_differs implies a pushed render; defensive only
    // ONE read of the row, taken now: the render (blob, read time), the counter,
    // and the export PR stamped for that render (exportWorkflow.ts recordPushedPr;
    // migration 0061). All from the same statement so an export landing between
    // the comparison's earlier read of `sync` and this point cannot pair one
    // render's blob with another render's PR (Codex verify pass on PR #704). The
    // PR counts only when its pushed_pr_read_at equals the row's pushed_read_at:
    // recordPushedRender advances the render without clearing the PR columns, so
    // a mismatch means the PR on the row belongs to the PREVIOUS render — the
    // current push has no PR on record (yet, or ever, if creation failed), and
    // there is no merge to look for. Not derived from export_snapshots by time,
    // either: two overlapping exports can record their snapshots out of order.
    const row = await env.DB.prepare(
      `SELECT pushed_blob_sha, pushed_read_at, pushed_edit_id, own_publish_declines, pushed_pr_number, pushed_pr_read_at
         FROM book_resource_syncs WHERE book = ?1 AND resource = ?2`,
    )
      .bind(book, resource)
      .first<{
        pushed_blob_sha: string | null;
        pushed_read_at: number | null;
        pushed_edit_id: number | null;
        own_publish_declines: number | null;
        pushed_pr_number: number | null;
        pushed_pr_read_at: number | null;
      }>();
    const pushedBlobSha = row?.pushed_blob_sha ?? null;
    const pushedReadAt = row?.pushed_read_at ?? null;
    const pushedEditId = row?.pushed_edit_id ?? null;
    const prior = row?.own_publish_declines ?? 0;
    if (!pushedBlobSha) return;
    // The comparison that declined ran against `sync`; if the row's render has
    // moved since, tonight's `content_differs` was about a render that is no
    // longer the one on the row — nothing to attribute to it.
    if (
      pushedBlobSha !== sync.pushedBlobSha ||
      pushedReadAt !== sync.pushedReadAt ||
      pushedEditId !== sync.pushedEditId
    ) {
      console.log("reimport own-publish decline unmeasured: the pushed render moved during the run", {
        book,
        resource,
        comparedBlobSha: sync.pushedBlobSha,
        rowBlobSha: pushedBlobSha,
        comparedReadAt: sync.pushedReadAt,
        rowReadAt: pushedReadAt,
        comparedEditId: sync.pushedEditId,
        rowEditId: pushedEditId,
      });
      return;
    }
    const prNumber =
      row?.pushed_pr_number != null && row.pushed_pr_read_at != null && row.pushed_pr_read_at === pushedReadAt
        ? row.pushed_pr_number
        : null;
    const page =
      walked ??
      (pushedReadAt == null
        ? { commits: [], incomplete: true, incompleteReason: "no_pushed_read_at" }
        : await listMasterCommitsSince(env, file.repo, file.path, null, {
            sinceTime: pushedReadAt,
            pageLimit: 2,
          }));
    const commits = page.commits.map(classifyMasterCommit);
    const ourMerge = findOurMergeForPr(commits, prNumber);
    const mergedBlobSha = ourMerge.found ? await fileBlobShaAtCommit(env, file.repo, file.path, ourMerge.commit.sha) : null;
    const judged = judgeOwnPublishDecline({
      ourMerge,
      mergedBlobSha,
      pushedBlobSha,
      newest: commits[0],
    });

    if (judged.verdict === "unmeasured") {
      console.log("reimport own-publish decline unmeasured: counter unchanged", {
        book,
        resource,
        reason: judged.reason,
        prNumber,
        measuredRewrites: prior,
        pushedReadAt,
        walkedFrom: walked ? "lineage" : "pushed_read_at",
      });
      return;
    }
    if (judged.verdict === "preserved") {
      // #658: a preserved own merge plus a complete walk proves the pushed
      // render is a safe ancestor even though a later commit made the current
      // whole-file bytes differ. Since #1349 a walk holding a human commit
      // stamps only when every commit around our merge is proven by parent
      // links (see the ancestry judge below). Use the pushed render's captured
      // edit boundary, never an edit id observed during reimport. This happens
      // before getMasterConfirmedAt is re-read for chunk apply, so tonight's
      // merge can recover the newly confirmed ancestor. Absent/incomplete/
      // unproven evidence deliberately declines to the conservative behavior.
      //
      // #1058: and only when our merge is at or before the commit the caller's
      // file was fetched at. Otherwise the stamp certifies a render that file
      // predates, and the TSV prune deletes that render's AI-only rows. The
      // walk is newest first (git order on the live path, committed_at on the
      // ledger), so "at or before" is "at or after the pinned sha's position";
      // a pinned sha missing from the walk proves nothing. Withholding is the
      // safe direction: next night's file head is at or after this merge.
      const mergeIdx = commits.findIndex((c) => c.sha === judged.mergeSha);
      const pinIdx = pinnedSha == null ? -1 : commits.findIndex((c) => c.sha === pinnedSha);
      const mergeInPinnedFile = pinnedSha === undefined || (pinIdx >= 0 && mergeIdx >= pinIdx);
      if (!mergeInPinnedFile) {
        console.log("reimport #658 stamp withheld: our merge is not at or before the fetched file's commit (#1058)", {
          book,
          resource,
          mergeSha: judged.mergeSha,
          pinnedSha,
          pinnedInWalk: pinIdx >= 0,
        });
      }
      // #1349: with a human commit in the walk, the stamp needs every commit
      // around our merge proven by complete parent lists (see
      // judgeLineageStampAncestry); with none, the walk alone decides, as
      // before #1349. Each Door43 lookup is timed out like the ledger poll's
      // reads, and a failure only withholds the stamp, never fails the sync.
      const ancestry =
        mergeInPinnedFile && !page.incomplete && pushedReadAt != null
          ? await judgeLineageStampAncestry(commits, judged.mergeSha, {
              repoParents,
              readParents: async (sha) => {
                try {
                  return await fetchCommitParents(env, file.repo, sha, { timeoutMs: DCS_POLL_FETCH_TIMEOUT_MS });
                } catch {
                  return null;
                }
              },
              maxReads: MAX_LINEAGE_ANCESTRY_READS,
            })
          : null;
      if (ancestry && !ancestry.ok) {
        console.log("reimport #658 stamp withheld: the commits around our merge are not proven to build on it (#1349)", {
          book,
          resource,
          mergeSha: judged.mergeSha,
          reason: ancestry.reason,
          sha: ancestry.sha,
          ancestryReads: ancestry.ancestryReads,
        });
      }
      const lineageConfirmed =
        ancestry?.ok === true && pushedReadAt != null
          ? await markLineageConfirmedConverged(env, book, resource, {
              pushedBlobSha,
              pushedReadAt,
              pushedEditId,
            }, observedAt)
          : false;
      // #1048: report the stamp to planAndStageBookResources, which has to tell
      // this run's own advance apart from a concurrent export's.
      if (lineageConfirmed && stats && pushedReadAt != null) {
        stats.lineageConfirmed = { readAt: pushedReadAt, editId: pushedEditId };
      }
      await env.DB.prepare(
        `UPDATE book_resource_syncs SET own_publish_declines = 0, own_publish_rewrite_sha = NULL
          WHERE book = ?1 AND resource = ?2 AND (own_publish_declines <> 0 OR own_publish_rewrite_sha IS NOT NULL)`,
      )
        .bind(book, resource)
        .run();
      await resolveReviewAlert(env, source, undefined, OWN_PUBLISH_ALERT_USERNAME, observedAt);
      console.log("reimport own-publish decline explained: our merge landed our exact bytes; a later commit moved the file", {
        book,
        resource,
        prNumber,
        mergeSha: judged.mergeSha,
        mergeDate: judged.mergeDate,
        pushedBlobSha: sync.pushedBlobSha,
        newestKind: judged.newest?.kind ?? null,
        newestSha: judged.newest?.sha ?? null,
        newestAuthor: judged.newest?.author ?? null,
        newestDate: judged.newest?.date ?? null,
        resetFrom: prior,
        lineageComplete: !page.incomplete,
        lineageHumanCommits: commits.filter((commit) => commit.kind === "human").length,
        lineageConfirmed,
        ancestryReads: ancestry?.ancestryReads ?? null,
      });
      return;
    }
    // Count each rewritten MERGE once (0061's own_publish_rewrite_sha): the same
    // merge measured again — by a retried Workflow step tonight, or on later
    // nights when no new export pushed (locked book, nothing changed) — adds
    // nothing. Atomic in the same statement, so a retry cannot double-count.
    const bumped = await env.DB.prepare(
      `UPDATE book_resource_syncs
          SET own_publish_declines = own_publish_declines + 1, own_publish_rewrite_sha = ?3
        WHERE book = ?1 AND resource = ?2 AND (own_publish_rewrite_sha IS NULL OR own_publish_rewrite_sha <> ?3)
        RETURNING own_publish_declines`,
    )
      .bind(book, resource, judged.mergeSha)
      .first<{ own_publish_declines: number }>();
    if (!bumped) {
      console.log("reimport own-publish decline: this rewritten merge was already counted", {
        book,
        resource,
        mergeSha: judged.mergeSha,
        measuredRewrites: prior,
      });
      return;
    }
    const next = bumped.own_publish_declines;
    console.log("reimport own-publish decline measured as a rewrite: the merge of our push holds different bytes", {
      book,
      resource,
      prNumber,
      mergeSha: judged.mergeSha,
      mergeDate: judged.mergeDate,
      mergedBlobSha: judged.mergedBlobSha,
      pushedBlobSha: sync.pushedBlobSha,
      measuredRewrites: next,
    });
    // Raise on the CROSSING only (prior below, next at or above), so a standing
    // state does not re-raise nightly — and a dismissed banner stays dismissed
    // until a preserved/recognized night resets the count and it climbs again.
    if (prior < OWN_PUBLISH_INERT_THRESHOLD && next >= OWN_PUBLISH_INERT_THRESHOLD) {
      await raiseOwnPublishInertAlert(env, book, resource, next, sync, judged, observedAt);
    }
  } catch (e) {
    console.error("reimport own-publish decline accounting failed", {
      book,
      resource,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

// Lets reimportJourney.test.mjs drive the REAL accounting (its SQL and its
// Gitea reads, against a mocked fetch) — same rationale as the other *ForTest
// aliases above.
export const accountOwnPublishDeclineForTest = (
  env: Env,
  book: string,
  resource: Resource,
  file: { repo: string; path: string },
  walked: MasterCommitPage | null,
  sync: ResourceSyncState,
  observedAt = Date.now(),
  pinnedSha?: string | null,
  repoParents?: ReadonlyMap<string, readonly string[] | null>,
): Promise<void> => accountOwnPublishDecline(env, book, resource, file, walked, sync, observedAt, undefined, pinnedSha, repoParents);

// Banner for issue #427's withhold. This one NEEDS an alert in a way the
// lock-held withholds do not, and the difference is the whole reason it exists:
// a chapter lock clears when the AI job finishes, so that withhold releases
// itself overnight. Before option 1 shipped, a reissued tombstone did not: it
// blocked EVERY run, forever, until a human acted — the soft-deleted row keeps
// its (book, id) slot forever, master keeps carrying that id, and every
// subsequent night re-stages the file (the SHA gate cannot skip it — the
// watermark was never advanced), re-drops the same rows, and re-withholds.
//
// Issue #427's option 1 (reclaim a reissued id) has now SHIPPED — see the
// tombstone branch of applyTsvRows and the "Batch the reclaims" write site —
// and runs automatically, in the SAME run a reissued tombstone is first
// detected, so the common case this alert used to describe no longer produces
// a `tombstone_blocked` count at all: master's row lands, reclaimed, same
// night. `tombstone_blocked` now fires ONLY for the residual: a reclaim
// attempt that LOST the version-CAS race against a concurrent writer touching
// the SAME tombstoned row between the read and the write. Unlike the pre-fix
// permanent freeze, that is expected to self-heal on the NEXT sync once the
// race that caused it has resolved — but "usually self-heals" is not the same
// as "guaranteed to clear silently," so this alert still fires for it.
// `conflict_skipped` (the OTHER half of this alert — an INSERT-path race
// against a row the in-memory diff never saw) is unrelated to option 1 and
// keeps its original semantics and its original "does not clear on its own"
// framing.
//
// The freeze itself is still the correct fail-safe direction while either
// count is nonzero — exporting instead would render a D1 that is short of
// master back over master, deleting master's rows, which is the original 1CH
// failure — but a freeze nobody is told about is not safe, it is just quiet.
// The existing freshness-gate banner (exportWorkflow.ts's recordStaleSkipAlert)
// fires too, and its advice — "re-run the sync, then re-export" — cannot
// possibly work for the conflict_skipped half, because re-running the sync
// re-encounters the same collision. So this alert names the measured cause and
// the rows, and gives a remedy that can actually clear it.
//
// The wording states only what the code measured: the counters, and the sampled
// rows themselves. It does NOT claim which of the two situations produced any
// given `tombstone_blocked` row (an id genuinely re-minted for a new row, versus
// a maintainer re-anchoring the Reference of a row we had deleted) — the
// reference test cannot separate those, and asserting either would repeat the
// mistake this repo has a standing lesson about. That ambiguity now drives an
// actual reclaim WRITE rather than merely a freeze — see isReissuedTombstone's
// KNOWN FALSE POSITIVE note in reimportClassify.ts for what that means.

// #540 item 2's scale telemetry. A handful of kept-over-Door43 rows is the policy
// working; a book-full of them has the shape of every incident this area exists
// to prevent — and unlike a refusal, this outcome PUBLISHES over Door43 rather
// than holding. See isKeptOverDoor43AtScale for why it records instead of
// freezing.
//
// Claims only the measurement: how many rows, in which (book, resource), and
// what the walk actually found. It does not say whether a human edited Door43 —
// the walk sees commits, not intent.
async function raiseKeptOverDoor43Alert(
  env: Env,
  book: string,
  resource: Resource,
  kept: number,
  eventKey?: string,
): Promise<void> {
  const source = `reimport_kept_over_door43:${book}:${resource}`;
  const res = resource.toUpperCase();
  const message =
    `Benjamin — tonight's Door43 sync kept the app's version over Door43's on ${kept} ${book} ${res} ` +
    `row(s)/verse(s). For each one, both sides had changed since the last confirmed publish AND every ` +
    `Door43 commit to that file since then came from Bible Editor's own export or the unfoldingWord bot ` +
    `account — no commit from a Door43 editor's own account was found. That is the intended policy ` +
    `(AI-written content on Door43 does not overwrite a later app edit), but at this many rows it is ` +
    `worth a look before the next export writes them to Door43: the same count would appear if the commit ` +
    `classification were wrong — a second bot identity, or a rewritten history on Door43. TSV rows carry ` +
    `no review flag for this (the outcome was measured, not inferred); each is logged in the nightly tail ` +
    `as "reimport merge kept the app's value over Door43's" with Door43's values. The verses are in ` +
    `${book}'s merge-review banner.`;
  try {
    if (kept > 0) {
      await appendSystemRecord(env, {
        username: OWN_PUBLISH_ALERT_USERNAME,
        source,
        message,
        severity: "warning",
        eventKey,
      });
    }
  } catch (e) {
    // Best-effort, like every other telemetry helper here: a failed record must
    // never fail the reimport, and this one gates nothing.
    console.error("reimport kept-over-Door43 alert failed", {
      book,
      resource,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

// `overridden` (issue #473 option A): the caller granted allowIdBlocked for
// this exact resource, so the watermark was recorded and tonight's export
// WILL publish. This is a materially different message from the ordinary
// withhold below — it must not say "will NOT export until this is cleared"
// when the opposite just happened. See idBlockedOverrideAllowed /
// shouldRecordResourceSync's idBlockedOverride doc comment.
async function raiseTombstoneBlockAlert(
  env: Env,
  book: string,
  resource: Resource,
  counts: ReimportCounts,
  overridden: boolean = false,
  observedAt = Date.now(),
): Promise<void> {
  const blocked = counts.tombstone_blocked ?? 0;
  const conflicts = counts.conflict_skipped ?? 0;
  const samples = counts.blocked_samples ?? [];
  const source = `reimport_id_blocked:${book}:${resource}`;
  const shown = samples.slice(0, 10);
  const more = blocked + conflicts - shown.length;
  const message = overridden
    ? `Benjamin — the ID-blocked watermark withhold for ${book} ${resource.toUpperCase()} was force-released ` +
      `by explicit request (allowIdBlocked). ${blocked + conflicts} row(s) whose IDs are still held in our ` +
      `database by soft-deleted rows were NOT imported and are still MISSING from the app — Door43 still ` +
      `carries them, and tonight's export WILL delete them from master, because the sync watermark was ` +
      `recorded anyway. Affected: ${shown.join(" | ")}${more > 0 ? ` (and ${more} more)` : ""}. If this was ` +
      `not a deliberate, verified reissue, restore the soft-deleted row(s) before the next export runs.`
    : `Benjamin — tonight's Door43 sync could not import ${blocked + conflicts} ${book} ` +
      `${resource.toUpperCase()} row(s) because their IDs are still held in our database by ` +
      `soft-deleted rows (a deleted row keeps its ID for that book permanently). Those rows are ` +
      `MISSING from the app, so ${book} ${resource.toUpperCase()} has been left marked out of sync and ` +
      `will NOT export to Door43 until this is cleared — otherwise the export would delete those same ` +
      `rows from Door43. ` +
      (blocked > 0
        ? `${blocked} lost the automatic reclaim's version-CAS race against a concurrent writer on the ` +
          `same deleted row (usually clears on its own next sync, once that race resolves)`
        : "") +
      (blocked > 0 && conflicts > 0 ? "; " : "") +
      (conflicts > 0 ? `${conflicts} refused by the database as an ID already in use` : "") +
      `. Affected: ${shown.join(" | ")}${more > 0 ? ` (and ${more} more)` : ""}. ` +
      (conflicts > 0
        ? `The ID-already-in-use row(s) do NOT clear on their own — the next sync hits the same collision; ` +
          `give the affected row(s) a different ID on Door43. `
        : "") +
      (blocked > 0
        ? `The reclaim-race row(s) above should resolve automatically; if this persists across multiple ` +
          `nights for the same row, something is wrong with the automatic reclaim (GitHub issue #427, ` +
          `option 1) and it needs a human look.`
        : "") +
      ` An explicit-override escape hatch exists (allowIdBlocked on POST /api/exports/run) for a ` +
      `verified-genuine reissue — see GitHub issue #473.`;
  try {
    await reconcileReviewAlert(env, {
      username: OWN_PUBLISH_ALERT_USERNAME,
      source,
      conditionKey: reviewConditionKey("reimport_id_blocked", { book, resource }, {
        tombstoneRace: blocked > 0,
        idCollision: conflicts > 0,
        overridden,
      }),
      message,
      severity: overridden ? "warning" : "error",
      observedAt,
    });
  } catch (e) {
    // Best-effort, exactly like every other alert helper here: a failed banner
    // must never fail the reimport. The withhold itself already happened.
    console.error("reimport tombstone-block alert failed", {
      book,
      resource,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

// Clears a resource's reimport_id_blocked alert (raiseTombstoneBlockAlert)
// once its sync actually succeeds and a watermark is recorded. The alert's
// own text promises the reclaim-race half of the count "usually clears on
// its own next sync" — but until this function existed, the ONLY place that
// resolved the alert was inside raiseTombstoneBlockAlert itself, which fires only
// while the resource is STILL withheld. A resource that recovers next run
// never calls it again, so a resolved alert stayed active in the banner
// forever, falsely claiming the resource was still out of sync (Codex review
// on PR #506, round 3). Called from the sync-success branch in
// runChunkedReimport, immediately after recordResourceSync lands — see
// clearTombstoneBlockAlertForTest for the reimportJourney.test.mjs coverage.
// Best-effort like every other alert helper here: a failed cleanup must
// never fail the reimport, and clearing an alert that doesn't exist (the
// common case — most resources never had one) is a harmless no-op resolve.
async function clearTombstoneBlockAlert(env: Env, book: string, resource: Resource, observedAt = Date.now()): Promise<void> {
  const source = `reimport_id_blocked:${book}:${resource}`;
  try {
    await resolveReviewAlert(env, source, undefined, OWN_PUBLISH_ALERT_USERNAME, observedAt);
  } catch (e) {
    console.error("reimport tombstone-block alert clear failed", {
      book,
      resource,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

// Banner for "the merge keeps changing our bytes." Raised by accountOwnPublishDecline
// on the night the measured-rewrite counter CROSSES the threshold (once per climb —
// the counter keeps climbing while the state persists, but the banner is not
// rewritten nightly, and a dismissed one stays dismissed until the count resets and
// climbs again). It comes down on the first byte match (markOwnPublishConverged) or
// the first night the merge of our push is measured to hold our exact bytes
// (accountOwnPublishDecline's `preserved`).
//
// The wording states ONLY what was measured, and this banner now has a measurement
// to state: the file's blob sha at the master commit that merged our push is not
// the blob sha we pushed. That is the merge job changing our content — whatever an
// editor or the bot did afterwards — so the text names the cause, its consequence,
// and the shas that let a human confirm it, instead of listing two explanations
// and asking for a `git hash-object`. "Measured on N syncs" rather than "N in a
// row": nights the merge had not landed yet, or the tree read failed, are not
// counted either way and may sit between the measured ones.
async function raiseOwnPublishInertAlert(
  env: Env,
  book: string,
  resource: Resource,
  rewrites: number,
  sync: ResourceSyncState,
  judged: Extract<OwnPublishDeclineVerdict, { verdict: "rewritten" }>,
  observedAt = Date.now(),
): Promise<void> {
  const source = `own_publish_inert:${book}:${resource}`;
  const message =
    `Benjamin — on ${rewrites} nightly syncs since the last time Door43's ${book} ${resource.toUpperCase()} file ` +
    `matched our export, the merge of our own push has landed with different bytes from the ones we pushed. ` +
    `Latest: master commit ${judged.mergeSha.slice(0, 12)}${judged.mergeDate ? ` (${judged.mergeDate.slice(0, 10)})` : ""} ` +
    `holds blob ${judged.mergedBlobSha.slice(0, 12)}; we pushed blob ${(sync.pushedBlobSha ?? "none").slice(0, 12)}. ` +
    `That is Door43's validate-and-merge job changing the file as it merges — measured at the merge commit itself, ` +
    `so it is not an editor's or the bot's later commit. While that holds, master never reads as our own render, ` +
    `the merge-ancestor watermark for this file stays frozen, and the protection against the nightly sync ` +
    `reverting editor work is inert for it. Confirm with \`git hash-object\` on the file at that commit. This ` +
    `clears itself the first night the merge of our push holds our exact bytes.`;
  try {
    await reconcileReviewAlert(env, {
      username: OWN_PUBLISH_ALERT_USERNAME,
      source,
      conditionKey: reviewConditionKey("own_publish_inert", { book, resource }, {
        rewrittenMerge: judged.mergeSha,
      }),
      message,
      severity: "warning",
      observedAt,
    });
  } catch (e) {
    console.error("reimport own-publish inert alert failed", {
      book,
      resource,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

// Master's current bytes for this (book, resource) ARE the render we last
// pushed: master moved only because our own `-be-` branch merged. Advance the
// merge ancestor cutoff (0045's master_confirmed_at) to that render's D1-read
// time, and record master's commit SHA as this resource's sync watermark.
//
// Both halves are load-bearing and must happen together:
//   - master_confirmed_at is what makes the NEXT genuine foreign edit
//     attributable (verseMerge.ts). Advanced with MAX(), never backwards, for
//     the same reason exportWorkflow.ts's stampMasterConfirmed uses MAX (FIX 7
//     there): overlapping runs can arrive out of order, and a watermark moved
//     backwards turns a master that never moved into an `adopt_conflict`.
//   - source_sha must be recorded even though we are SKIPPING this resource's
//     row work, because the export's freshness gate (checkMasterFreshness)
//     compares master's SHA against it. Leaving it behind would make tonight's
//     export report `master_ahead` and skip the book with an `export_stale`
//     alert — a converged resource would freeze its own export. `masterSha`
//     null (the SHA lookup failed) leaves the stored value untouched via
//     COALESCE rather than writing a null over a real watermark.
//
// This deliberately does NOT consult the watermark-withholding gates that the
// reimport-sync step applies — shouldRecordResourceSync's locked-chapter check
// (the EZK 40 lesson: "a watermark must not certify data it didn't apply") or
// #444's `apply_incomplete` (an adoption batch that threw or lost its CAS race).
// That is sound here rather than an oversight, and for one reason that covers
// both: every one of those gates exists because SOME WRITE WE ATTEMPTED did not
// land, leaving D1 behind master. This branch attempts no writes at all. Master's
// whole-file bytes are our own render of the whole book, so master demonstrably
// holds nothing D1 lacks — there is no chapter, locked or not, and no adoption,
// failed or otherwise, whose content we failed to apply. D1 may be AHEAD of
// master (app edits since pushed_read_at), which is the normal state and is what
// tonight's export is for.
//
// UPDATE-only, never INSERT, for exactly the reason stampMasterConfirmed gives:
// `origin` is NOT NULL with no default (migration 0028). A row is guaranteed to
// exist here anyway — this path is only reachable when pushed_blob_sha is
// non-null, and only the export writes that, onto an existing row.
//
// Returns whether the write actually landed. Callers MUST NOT report a stamp they
// didn't get: a 0-row UPDATE (row deleted between the read and here, or the
// statement failing) would otherwise leave master_confirmed_at stuck while the
// run reported "converged" — the same invisible-failure shape as the bug this
// fixes, repeating silently every night. The caller still skips the resource's
// row work on a failed stamp (nothing on master needs importing either way, so
// skipping cannot lose data); what it must not do is claim the watermark moved.
//
// Idempotent, which matters because the nightly caller sits inside a retried
// Workflow step: MAX()/COALESCE() make a re-run a no-op, and if a retry declines
// where the first attempt recognized (master moved in between), the
// already-advanced watermark is still truthful — master did hold that render at
// first-attempt time.
async function markOwnPublishConverged(
  env: Env,
  book: string,
  resource: Resource,
  readAt: number,
  // P1.3: 0050's pushed_edit_id from the SAME sync snapshot readAt (=
  // pushed_read_at) came from, so master_confirmed_edit_id is advanced from the
  // identical render master_confirmed_at is. null (warm-up / empty edit_log)
  // leaves the boundary untouched -> reconstruction falls back to the timestamp.
  pushedEditId: number | null,
  masterSha: string | null,
  observedAt = Date.now(),
): Promise<boolean> {
  try {
    const result = await env.DB.prepare(
      `UPDATE book_resource_syncs
          SET master_confirmed_at = MAX(COALESCE(master_confirmed_at, 0), ?3),
              -- P1.3: shadow master_confirmed_at with the precise id boundary of
              -- the SAME recognized render — but ONLY when this render is the
              -- newest (?3 >= the stored master_confirmed_at). Without that gate a
              -- delayed OLDER recognition arriving while master_confirmed_edit_id
              -- is still NULL (warm-up) would advance the id to the old render's
              -- boundary while the timestamp keeps the newer render's value, so the
              -- two would describe DIFFERENT renders and reconstruction (which
              -- prefers the id) would fold too old an ancestor. The non-null guard
              -- also stops a null from coercing this to a bogus 0.
              master_confirmed_edit_id =
                CASE WHEN ?5 IS NOT NULL AND ?3 >= COALESCE(master_confirmed_at, 0)
                     THEN MAX(COALESCE(master_confirmed_edit_id, 0), ?5)
                     ELSE master_confirmed_edit_id END,
              source_sha = COALESCE(?4, source_sha),
              synced_at = unixepoch(),
              -- Claim authorship of the watermark only when this call actually
              -- WROTE one. On the admin-pull path masterSha is null, so source_sha
              -- is untouched and overwriting 'reimport' with 'own_publish' would
              -- misreport which run established the watermark the admin panel
              -- shows.
              origin = CASE WHEN ?4 IS NOT NULL THEN 'own_publish' ELSE origin END,
              -- #1029: master is confirmed at this render, so older renders no
              -- longer count as "master lagging". Only when ?3 is still the
              -- current pushed render (a newer push since the read keeps the list).
              unconfirmed_renders_json =
                CASE WHEN pushed_read_at = ?3 AND pushed_blob_sha IS NOT NULL
                     THEN json_array(pushed_blob_sha) ELSE unconfirmed_renders_json END,
              -- Free reset of the inertness detector: a match is exactly the
              -- evidence that recognition is working for this (book, resource).
              own_publish_declines = 0
        WHERE book = ?1 AND resource = ?2`,
    )
      .bind(book, resource, readAt, masterSha, pushedEditId)
      .run();
    if ((result.meta?.changes ?? 0) === 0) {
      console.error("reimport own-publish stamp changed no rows; watermark NOT advanced", {
        book,
        resource,
        readAt,
      });
      return false;
    }
    // Clear any standing inertness banner — the counter is back to 0, so the
    // banner's premise ("keeps differing") is no longer true. Best-effort.
    try {
      await resolveReviewAlert(env, `own_publish_inert:${book}:${resource}`, undefined, OWN_PUBLISH_ALERT_USERNAME, observedAt);
    } catch {
      /* the banner is stale, not wrong-headed; never fail a good sync over it */
    }
    return true;
  } catch (e) {
    console.error("reimport own-publish stamp failed; watermark NOT advanced", {
      book,
      resource,
      error: e instanceof Error ? e.message : String(e),
    });
    return false;
  }
}

// #658. Byte equality is the strongest own-publish proof, but it legitimately
// fails when an AI commit lands after our merge. When a COMPLETE, human-free
// lineage walk also proves that our merge preserved the exact pushed blob, that
// render is an equally sound ancestor. Stamp it before base reconstruction so
// the current run can use it. The exact pushed-render CAS prevents a concurrent
// export from pairing one render's timestamp with another render's edit id.
async function markLineageConfirmedConverged(
  env: Env,
  book: string,
  resource: Resource,
  candidate: {
    pushedBlobSha: string;
    pushedReadAt: number;
    pushedEditId: number | null;
  },
  observedAt = Date.now(),
): Promise<boolean> {
  const result = await env.DB.prepare(
    `UPDATE book_resource_syncs
        SET master_confirmed_at = MAX(COALESCE(master_confirmed_at, 0), ?3),
            master_confirmed_edit_id =
              CASE WHEN ?4 IS NOT NULL AND ?3 >= COALESCE(master_confirmed_at, 0)
                   THEN MAX(COALESCE(master_confirmed_edit_id, 0), ?4)
                   ELSE master_confirmed_edit_id END,
            own_publish_declines = 0,
            own_publish_rewrite_sha = NULL,
            -- #1029: confirmed at this render (the CAS below pins it), so older
            -- renders no longer count as "master lagging".
            unconfirmed_renders_json = json_array(?5)
      WHERE book = ?1 AND resource = ?2
        AND pushed_blob_sha = ?5
        AND pushed_read_at = ?3
        AND pushed_edit_id IS ?4`,
  )
    .bind(
      book,
      resource,
      candidate.pushedReadAt,
      candidate.pushedEditId,
      candidate.pushedBlobSha,
    )
    .run();
  const stamped = (result.meta?.changes ?? 0) > 0;
  if (stamped) {
    await resolveReviewAlert(env, `own_publish_inert:${book}:${resource}`, undefined, OWN_PUBLISH_ALERT_USERNAME, observedAt);
  }
  return stamped;
}

export const markLineageConfirmedConvergedForTest = (
  env: Env,
  book: string,
  resource: Resource,
  candidate: { pushedBlobSha: string; pushedReadAt: number; pushedEditId: number | null },
): Promise<boolean> => markLineageConfirmedConverged(env, book, resource, candidate);

export const markOwnPublishConvergedForTest = (
  env: Env,
  book: string,
  resource: Resource,
  readAt: number,
  pushedEditId: number | null,
  masterSha: string | null,
): Promise<boolean> => markOwnPublishConverged(env, book, resource, readAt, pushedEditId, masterSha);

export async function storedResourceSha(env: Env, book: string, resource: Resource): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT source_sha FROM book_resource_syncs WHERE book = ?1 AND resource = ?2`,
  )
    .bind(book, resource)
    .first<{ source_sha: string | null }>();
  return row?.source_sha ?? null;
}

// Sentinel SHA that can never equal a real git commit SHA. Written by
// recordWithheldSyncIfAbsent below when a (book, resource) has NO existing
// watermark row and this run is withholding the stamp (a locked chapter —
// see shouldRecordResourceSync). Consequences, both intentional:
//   - checkMasterFreshness (exportWorkflow.ts) compares this sentinel against
//     master's real SHA, which never matches → returns `master_ahead` instead
//     of the current `no_watermark` (which returns ok:true and bypasses the
//     freshness gate entirely) → the export honestly skips with `export_stale`.
//   - planAndStageBookResources's SHA skip-gate (`fileCommitSha === stored`)
//     also never matches this sentinel → the file is re-fetched and staged
//     again next night, which is the desired retry.
// A real SHA recorded later via recordResourceSync's normal upsert overwrites
// this sentinel with no special handling — same UPSERT, no code path cares
// which sha was there before.
const WITHHELD_SYNC_SENTINEL_SHA = "withheld";

// Guarantee the freshness gate has SOMETHING to compare against for a
// (book, resource) whose watermark stamp we're withholding this run. Without
// this, a book with no `book_resource_syncs` row at all (seeded imports whose
// fetch-time SHA came back null — see bookImport.ts; or scripts/import-book.mjs,
// which never writes one) sees withholding change nothing: checkMasterFreshness
// reports `no_watermark` (ok:true) either way, and the export proceeds on
// stale D1 data indefinitely — the EZK 40 outcome this branch exists to
// prevent, just reached from "no watermark" instead of "stale watermark".
//
// Deliberately a no-op when a row already exists (real OR previously
// withheld) — see storedResourceSha's contract: an older real SHA already
// yields `master_ahead` on its own, which is correct and prints a genuine
// "synced" SHA in the alert; overwriting it here would throw that useful
// information away for no benefit.
export async function recordWithheldSyncIfAbsent(env: Env, book: string, resource: Resource): Promise<void> {
  const existing = await storedResourceSha(env, book, resource);
  if (existing) return;
  await recordResourceSync(env, book, resource, WITHHELD_SYNC_SENTINEL_SHA, "reimport_withheld");
}

// Comparable-field signature for a normalized TSV row. MUST cover exactly the
// columns applyTsvRows' no-op check compares (same fields, same null
// normalization) — note sort_order is NOT in the signature; applyTsvRows checks
// it separately — so a signature + sort_order match is equivalent to a no-op.
function tsvRowSignature(kind: TsvKind, r: ParsedTsvRow): string {
  const f =
    kind === "tn"
      ? [r.refRaw, r.chapter, r.verse, r.tags ?? null, r.support_reference ?? null, r.quote ?? null, r.occurrence ?? null, r.note ?? null]
      : kind === "tq"
        ? [r.refRaw, r.chapter, r.verse, r.tags ?? null, r.quote ?? null, r.occurrence ?? null, r.question ?? null, r.response ?? null]
        : [r.refRaw, r.chapter, r.verse, r.tags ?? null, r.orig_words ?? null, r.occurrence ?? null, r.tw_link ?? null];
  return JSON.stringify(f);
}

const TSV_STORED_COLS: Record<TsvKind, string> = {
  tn: "ref_raw, chapter, verse, tags, support_reference, quote, occurrence, note",
  tq: "ref_raw, chapter, verse, tags, quote, occurrence, question, response",
  twl: "ref_raw, chapter, verse, tags, orig_words, occurrence, tw_link",
};

// Build a ParsedTsvRow from a stored D1 row so it yields the same signature an
// incoming TSV row would.
function storedTsvRowToParsed(kind: TsvKind, row: Record<string, unknown>): ParsedTsvRow {
  const base: ParsedTsvRow = {
    id: String(row.id),
    refRaw: (row.ref_raw as string | null) ?? "",
    chapter: Number(row.chapter),
    verse: Number(row.verse),
    occurrence: (row.occurrence as number | null) ?? null,
    tags: (row.tags as string | null) ?? null,
  };
  if (kind === "tn") {
    base.support_reference = (row.support_reference as string | null) ?? null;
    base.quote = (row.quote as string | null) ?? null;
    base.note = (row.note as string | null) ?? null;
  } else if (kind === "tq") {
    base.quote = (row.quote as string | null) ?? null;
    base.question = (row.question as string | null) ?? null;
    base.response = (row.response as string | null) ?? null;
  } else {
    base.orig_words = (row.orig_words as string | null) ?? null;
    base.tw_link = (row.tw_link as string | null) ?? null;
  }
  return base;
}

// Chapters whose pristine D1 content differs from the incoming DCS TSV. A
// chapter is "unchanged" (skippable) ONLY when its incoming {id → signature}
// map equals its stored-pristine map exactly AND every live D1 id in the
// chapter is still present in the incoming file (see the liveIds pass below).
// Detects add/change/delete and id moves; errs toward "changed" whenever an
// edited (non-pristine) row is present (excluded from the stored map → chapter
// re-runs, edited row skipped harmlessly). A perf filter — it can never skip a
// real update.
//
// Issue #485: the pristine-only comparison above is blind to a master-side
// deletion of an AI-only row (updated_by set, latest edit_log source =
// ai_pipeline — softDeleteRemovedTsvRows's own header explains why that row is
// still prunable). Such a row is excluded from BOTH the incoming map (master
// dropped it) and the stored-pristine map (it was never pristine), so the two
// maps can still match exactly and the chapter reads as "unchanged" — the
// prune that depends on `changed` then never runs for that chapter, and the
// row lives on in D1 to be re-exported to master every night, silently
// reverting the deletion forever. The liveIds pass below closes that hole: it
// reads every LIVE (non-tombstoned) id in the chapter — pristine, AI-only, and
// human-edited alike — and flags the chapter as changed if any of those ids is
// absent from the incoming file, regardless of whether that id ever
// contributed to the pristine signature comparison. Flagging on a missing
// human-edited id is harmless — softDeleteRemovedTsvRows's own
// isReimportableRow check refuses to prune it — so this only ever widens
// "changed", never narrows it.
//
// Issue #1411: the signature leaves out sort_order, so a chapter whose only
// Door43 change is note order read as unchanged and master's order never
// reached D1. With `order` (tn/tq on a book the locked mirror does not own),
// a chapter is also changed when master's file would move a row in one of its
// verses (orderChangedChapters: the same per-verse decision applyTsvRows'
// order plan makes, so a verse a person reordered in-app since the last
// confirmed export, `order.confirmedAt`, does not count). The chapter then
// takes the ordinary apply, whose batched sort-only writes do the reorder.
export async function changedTsvChapters(
  env: Env,
  book: string,
  kind: TsvKind,
  rawTsv: string,
  order?: { confirmedAt: number | null },
): Promise<Set<number>> {
  const pristine =
    kind === "tn"
      ? `updated_by IS NULL AND deleted_at IS NULL AND trashed_at IS NULL AND preserve = 0 AND hint = 0`
      : `updated_by IS NULL AND deleted_at IS NULL`;
  // Mirrors softDeleteRemovedTsvRows' selectProtections: every row eligible
  // for pruning consideration (pristine OR non-pristine), excluding rows
  // already tombstoned/trashed/preserved/hinted — those aren't "live" and
  // their absence from the incoming file is expected, not a deletion to catch.
  const live =
    kind === "tn"
      ? `deleted_at IS NULL AND trashed_at IS NULL AND preserve = 0 AND hint = 0`
      : `deleted_at IS NULL`;

  // Chapter 0 (refParts("front:intro") in importParsers.ts) is a real,
  // syncable chapter — a book-level intro TN/TQ/TWL row — NOT a sentinel to
  // exclude. The old `< 1` guard here excluded it from both maps, so a
  // chapter-0 row could never be seen as "changed" and this diff gate never
  // planned it for reimport: the export pushes D1's chapter-0 rows to master
  // every night, but a hand-edit made directly on master never came back,
  // reverted forever (a DCS maintainer's front:intro edits survived 0/2
  // nights). `< 0` keeps the defensive floor (parseTsvRow/refParts never
  // actually yields negative, but a malformed ref still shouldn't crash this)
  // while letting chapter 0 flow through like any other chapter.
  const incoming = new Map<number, Map<string, string>>();
  const incomingOrder: ParsedTsvRow[] = [];
  for (const r of parseTsv(rawTsv).rows) {
    const p = parseTsvRow(r, kind);
    if (!p || p.chapter < 0) continue;
    let m = incoming.get(p.chapter);
    if (!m) incoming.set(p.chapter, (m = new Map()));
    m.set(p.id, tsvRowSignature(kind, p));
    incomingOrder.push(p);
  }

  const stored = new Map<number, Map<string, string>>();
  const res = await env.DB.prepare(
    `SELECT id, ${TSV_STORED_COLS[kind]} FROM ${kind}_rows WHERE book = ?1 AND ${pristine}`,
  )
    .bind(book)
    .all<Record<string, unknown>>();
  for (const row of res.results) {
    const p = storedTsvRowToParsed(kind, row);
    if (p.chapter < 0) continue;
    let m = stored.get(p.chapter);
    if (!m) stored.set(p.chapter, (m = new Map()));
    m.set(p.id, tsvRowSignature(kind, p));
  }

  // Second, wider read: every live id per chapter (not just pristine), so an
  // AI-only (or human-edited) row's id is still visible to this gate even
  // though it's excluded from the pristine signature maps above. See the
  // issue #485 note on this function.
  const liveIds = new Map<number, Set<string>>();
  const liveRes = await env.DB.prepare(
    `SELECT id, chapter FROM ${kind}_rows WHERE book = ?1 AND ${live}`,
  )
    .bind(book)
    .all<{ id: string; chapter: number }>();
  for (const row of liveRes.results ?? []) {
    const ch = Number(row.chapter);
    if (ch < 0) continue;
    let s = liveIds.get(ch);
    if (!s) liveIds.set(ch, (s = new Set()));
    s.add(String(row.id));
  }

  const changed = new Set<number>();
  for (const ch of new Set<number>([...incoming.keys(), ...stored.keys(), ...liveIds.keys()])) {
    const a = incoming.get(ch) ?? new Map<string, string>();
    const b = stored.get(ch) ?? new Map<string, string>();
    let same = a.size === b.size;
    if (same) {
      for (const [id, sig] of a) {
        if (b.get(id) !== sig) { same = false; break; }
      }
    }
    // A live D1 id (pristine or not) that master no longer carries is always a
    // change, even when the pristine-only comparison above already agreed —
    // this is the additive check that catches an AI-only row's deletion.
    if (same) {
      for (const id of liveIds.get(ch) ?? []) {
        if (!a.has(id)) { same = false; break; }
      }
    }
    if (!same) changed.add(ch);
  }

  // #1411: order-only chapters. One read of every live row, the same set
  // applyTsvRows plans over (`deleted_at IS NULL`, trashed rows included).
  if (order && kind !== "twl") {
    const rs = await env.DB.prepare(
      `SELECT id, chapter, verse, sort_order, last_change_action, last_change_source, updated_at
         FROM ${TSV_TABLE[kind]} WHERE book = ?1 AND deleted_at IS NULL`,
    )
      .bind(book)
      .all<LiveOrderRow>();
    const live = (rs.results ?? []).map((r) => ({
      ...r,
      id: String(r.id),
      chapter: Number(r.chapter),
      verse: Number(r.verse),
      sort_order: r.sort_order == null ? null : Number(r.sort_order),
      updated_at: r.updated_at == null ? null : Number(r.updated_at),
    }));
    for (const ch of orderChangedChapters(kind, incomingOrder, live, order.confirmedAt)) changed.add(ch);
  }
  return changed;
}

// Soft-delete rows no HUMAN owns that master no longer carries, so the nightly
// export can't resurrect an out-of-band deletion. Mirrors pipelineImport.ts
// deleteUnkeptTns and the app's DELETE handler shape (rows.ts): set
// deleted_at, bump version, audit a 'delete'. "No human owns it" spans both
// pristine (updated_by IS NULL) AND AI-only rows (updated_by set but the latest
// content edit_log source is ai_pipeline) — the same isReimportableRow rule the
// apply path uses, so a row the AI wrote and master later dropped is pruned
// instead of lingering and re-exporting (the apply/prune consistency the
// reimported_ai fix would otherwise miss). Conservative on every axis: only
// chapters the incoming file covers (a chapter master emptied entirely also
// counts as "covered" when it still holds a live D1 row AND this fetch carried
// a positive, independent completeness proof — see `verifiedComplete` and the
// coverage extension inside, the issue #485 P1 follow-ups) AND the diff gate
// flagged as changed (a deletion always flags its chapter), never under an
// active pipeline lock, and the WRITE re-asserts version-CAS + the
// deleted/trashed/preserve/hint protections (NOT updated_by IS NULL — an
// AI-only row carries the starter's id, exactly as deleteUnkeptTns notes) so a
// human edit landing after the SELECT bumps version → 0 rows → skipped.
// updated_by → NULL reclaims the tombstone to reimport-owned. The id
// comparison is against the WHOLE file's id set so a row the update path just
// moved to another chapter isn't mistaken for removed.
// Issue #832: has an AI-only row's newest content edit actually reached a
// CONFIRMED export yet? Mirrors the id/timestamp fallback applyVerseRows'
// baseBoundary already uses for the verse three-way merge: the precise
// edit_log id boundary (0050's master_confirmed_edit_id) when available,
// else the coarser confirmedAt timestamp. `cutoff` null (this (book, resource)
// has never been positively confirmed on master at all) and the row's latest
// edit landing AFTER whichever boundary IS available both mean "D1 holds
// content master has not had the chance to see yet" — must NOT be pruned.
function aiRowContentIsExported(
  cutoff: MergeCutoff | null,
  latestEditId: number | null,
  latestEditCreatedAt: number | null,
): boolean {
  if (cutoff == null || cutoff.confirmedAt == null) return false;
  if (cutoff.editId != null) return latestEditId != null && latestEditId <= cutoff.editId;
  return latestEditCreatedAt != null && latestEditCreatedAt < cutoff.confirmedAt;
}

async function softDeleteRemovedTsvRows(
  env: Env,
  book: string,
  kind: TsvKind,
  rawTsv: string,
  candidateChapters: number[],
  // Second P1 follow-up (codex re-review of b826dcb): true only when the caller's
  // rawTsv came from fetchTsvMasterVerified with an independent positive
  // completeness proof (see there). Gates the coveredChapters widening below —
  // without it, tsvFetchLooksTruncated's loss-percentage heuristic alone is not
  // enough to trust "absent from the body" as "master emptied this chapter".
  verifiedComplete: boolean,
  // Issue #832: this (book, kind)'s merge-ancestor cutoff (getMasterConfirmedAt),
  // the same one applyTsvRows uses for the three-way edited-row merge. Used
  // ONLY to gate pruning an AI-only row (see aiRowContentIsExported below) — a
  // pristine row was never written by anything this run needs to protect, so
  // it prunes exactly as before regardless of `cutoff`.
  cutoff: MergeCutoff | null,
): Promise<{ deleted: number; skippedLocked: number }> {
  const incomingIds = new Set<string>();
  const coveredChapters = new Set<number>();
  for (const r of parseTsv(rawTsv).rows) {
    const p = parseTsvRow(r, kind);
    if (!p) continue;
    incomingIds.add(p.id);
    // >= 0, not >= 1: chapter 0 (refParts("front:intro")) is a real chapter
    // whose deletions must prune too — see changedTsvChapters above for the
    // one-way-sync bug this is the delete-side half of.
    if (p.chapter >= 0) coveredChapters.add(p.chapter);
  }
  // Defensive: an empty or garbled file must never sweep a book clean.
  if (incomingIds.size === 0) return { deleted: 0, skippedLocked: 0 };

  // SELECT filters the human-owned protections that are stable columns
  // (deleted/trashed/preserve/hint) but NOT updated_by — an AI-only row carries
  // the starter's id yet is still prunable. latest_source separates AI-only from
  // a human edit (isReimportableRow decides). The WRITE guard below re-asserts
  // the same protections + version-CAS (deleteUnkeptTns pattern).
  const selectProtections =
    kind === "tn"
      ? `deleted_at IS NULL AND trashed_at IS NULL AND preserve = 0 AND hint = 0`
      : `deleted_at IS NULL`;

  // Issue #485 P1 follow-up (codex review on PR #501): a chapter master
  // emptied COMPLETELY — zero incoming rows for that (book, kind, chapter) —
  // never lands in coveredChapters above, so it was skipped by the loop below
  // even after changedTsvChapters' liveIds pass correctly flagged it as
  // changed (this is exactly what happens when the deleted AI-only row was
  // the LAST row in its chapter). That left issue #485 half-fixed: the common
  // case (chapter keeps other rows) prunes correctly, but a fully-emptied
  // chapter's deletion still got resurrected every night.
  //
  // SECOND P1 follow-up (codex re-review of b826dcb): the original version of
  // this extension trusted "the caller already ran tsvFetchLooksTruncated" as
  // sufficient proof a body-absent chapter was genuinely emptied. It is not —
  // tsvFetchLooksTruncated/isCatastrophicTsvShrink is a LOSS-PERCENTAGE
  // heuristic (rejects >50% loss vs live D1, and no-ops entirely below
  // SHRINK_GUARD_MIN_LIVE), not a positive completeness guarantee. A partial
  // fetch that happens to pass that heuristic (e.g. 60 of 100 rows, or any
  // book under the small-file floor) would still widen coveredChapters over
  // chapters the partial body simply never reached, and the prune would then
  // tombstone every pristine/AI-owned row in them — the review's exact
  // "blast radius" finding. So this extension now ALSO requires
  // `verifiedComplete`: true only when the caller's rawTsv came from
  // fetchTsvMasterVerified with fetchDcsMasterText's independent Gitea
  // contents-API byte-count cross-check actually available for this fetch
  // (see fetchTsvMasterVerified above and PR #502 / issue #494). That is a
  // POSITIVE proof the body is the whole file, not a loss-percentage guess.
  //
  // Without `verifiedComplete`, coveredChapters falls back to the original
  // conservative behavior (only chapters with rows actually present in the
  // incoming body) — correct but conservative, matching pre-b826dcb
  // behavior for that fetch: a chapter master genuinely emptied is missed
  // until a verified-complete fetch catches it, rather than risking pruning a
  // chapter an unverified partial fetch merely failed to mention.
  //
  // When verified, extend coverage to every chapter that currently holds a
  // LIVE D1 row for this (book, kind): that is the only shape of
  // "flagged-changed but empty-in-incoming" this prune ever needs to reach —
  // a chapter with no live rows has nothing to prune regardless. Read as ONE
  // batched DISTINCT-chapter query (not one query per candidate chapter) so
  // the subrequest cost stays flat no matter how many chapters
  // candidateChapters spans — postExport's runReimport call passes the WHOLE
  // book's chapter range on every run.
  if (verifiedComplete) {
    const liveChaptersRes = await env.DB.prepare(
      `SELECT DISTINCT chapter FROM ${kind}_rows WHERE book = ?1 AND ${selectProtections}`,
    )
      .bind(book)
      .all<{ chapter: number }>();
    for (const row of liveChaptersRes.results ?? []) {
      const ch = Number(row.chapter);
      if (ch >= 0) coveredChapters.add(ch);
    }
  }

  const writeGuard =
    kind === "tn"
      ? `deleted_at IS NULL AND trashed_at IS NULL AND preserve = 0 AND hint = 0 AND version = ?4`
      : `deleted_at IS NULL AND version = ?4`;
  const now = Math.floor(Date.now() / 1000);
  let deleted = 0;
  let skippedLocked = 0;
  for (const ch of candidateChapters) {
    if (!coveredChapters.has(ch)) continue;
    // #828: only a job that writes THIS kind blocks pruning it.
    if ((await lockedResourcesForChapter(env, book, ch)).has(lockedResourceFor(kind))) {
      skippedLocked++;
      continue;
    }
    const rs = await env.DB.prepare(
      `SELECT id, version, updated_by,
              (SELECT source FROM edit_log
                 WHERE kind = ?3 AND row_key = ${kind}_rows.id
                   AND (book = ?1 OR book IS NULL)
                   AND action IN ('create', 'update')
                 ORDER BY id DESC LIMIT 1) AS latest_source,
              (SELECT id FROM edit_log
                 WHERE kind = ?3 AND row_key = ${kind}_rows.id
                   AND (book = ?1 OR book IS NULL)
                   AND action IN ('create', 'update')
                 ORDER BY id DESC LIMIT 1) AS latest_edit_id,
              (SELECT created_at FROM edit_log
                 WHERE kind = ?3 AND row_key = ${kind}_rows.id
                   AND (book = ?1 OR book IS NULL)
                   AND action IN ('create', 'update')
                 ORDER BY id DESC LIMIT 1) AS latest_edit_created_at
         FROM ${kind}_rows WHERE book = ?1 AND chapter = ?2 AND ${selectProtections}`,
    )
      .bind(book, ch, kind)
      .all<{
        id: string;
        version: number;
        updated_by: number | null;
        latest_source: string | null;
        latest_edit_id: number | null;
        latest_edit_created_at: number | null;
      }>();
    const targets = (rs.results ?? []).filter((r) => {
      if (incomingIds.has(r.id)) return false;
      if (
        !isReimportableRow({
          updated_by: r.updated_by,
          latestSource: r.latest_source ?? null,
          deleted_at: null,
          trashed_at: null,
          preserve: 0,
          hint: 0,
          kind,
        })
      )
        return false;
      // Issue #832: an AI-only row (pristine rows have nothing pending) is
      // prunable only once ITS own newest content edit has reached a
      // confirmed export — otherwise this would delete content master has
      // never had the chance to see.
      if (r.latest_source === AI_SOURCE) {
        return aiRowContentIsExported(cutoff, r.latest_edit_id, r.latest_edit_created_at);
      }
      return true;
    });
    for (const t of targets) {
      // updated_by → NULL reclaims the tombstone to reimport-owned; version-CAS
      // (?4) + the re-asserted protections abort if a human touched the row
      // between the SELECT and here (bumps version → 0 rows changed).
      // #686: sync_prune. `cutoff` (issue #832) only gates AI-only eligibility
      // above — it carries no per-row lineage/author signal, so there is still
      // nothing here to name an author from, hence DOOR43_ACTOR_UNMEASURED.
      const upd = await env.DB.prepare(
        `UPDATE ${kind}_rows
            SET deleted_at = ?1, updated_by = NULL, version = version + 1, updated_at = ?1, ${provenanceSet(5)}
          WHERE id = ?2 AND book = ?3 AND ${writeGuard}`,
      )
        .bind(now, t.id, book, t.version, ...provenanceValues({ action: "sync_prune", source: "dcs_sync", actor: DOOR43_ACTOR_UNMEASURED }))
        .run();
      if (!upd.meta.changes) continue;
      deleted++;
      await env.DB.prepare(
        `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, source)
         VALUES (?1, ?2, ?3, NULL, ?4, ?5, 'delete', ?6)`,
      )
        .bind(kind, t.id, book, t.version, t.version + 1, REIMPORT_SOURCE)
        .run();
    }
  }
  return { deleted, skippedLocked };
}

// ── Issue #1418: locked book = Door43 is master ────────────────────────────
//
// For a LOCKED book (effectiveBookLock), make D1's rows for one TSV kind equal
// master's file: text, order (tn/tq), additions and deletions. One exception:
// a row changed in Bible Editor after the last confirmed push is kept as it is
// and flagged `mirror_kept`. Runs as its own nightly step AFTER the ordinary
// apply + prune, so for every book the merge runs exactly as before and this
// pass only closes what the merge leaves different on a locked book (the
// order-only chapters the diff gate skips, #1411; Door43 deletions of rows a
// person once edited, which the prune refuses, #1415; edited rows the merge
// kept or flagged). lockedMirror.ts holds the plan itself.
//
// "Pending" (kept) is decided from two records, either one sufficient, so the
// test fails toward keeping:
//   - edit_log: any entry for the row past the confirmed boundary (id past
//     `cutoff.editId`, else created_at at or past `cutoff.confirmedAt`) that
//     the sync did not write (source 'dcs_reimport') and whose action changes
//     what the export renders (not in MIRROR_NON_CONTENT_ACTIONS: flag
//     acknowledgments and the preserve/hint bits, #1428). A person's
//     PATCH/create/delete/trash/untrash, an AI apply, a bootstrap import: all
//     keep the row.
//   - row provenance: last_change_source 'user' or 'ai_pipeline' with
//     updated_at at or past confirmedAt (same second keeps), unless the last
//     action is a non-content one (were a dismissal pending, dismissing a
//     mirror_kept flag would keep the row over Door43 for good). This catches
//     the in-app reorder, which writes no edit_log row. A preserve/hint
//     stamp can hide such a reorder (those rows were pending, order and all,
//     before #1428), so that row's verse keeps D1's order (holdOrder) while
//     its content follows master. A flag dismissal does not hold order, as
//     before #1428.
// The flag writes below touch neither record (no edit_log row, no provenance,
// no updated_at), so a kept row still reads as pending the next night.
// A person who dismissed the mirror_kept flag after the boundary (the
// dismiss_review payload names the kind) keeps the row unflagged (#1428).
//
// Fail-safe skips (the merge result stands): no confirmed boundary at all, the
// book no longer locked (or the lock read failed), an empty master file.
// Deletions additionally need a verifiedComplete fetch. A chapter a pipeline
// job holds for this kind is left alone and counted into prune_locked, like
// the prune. A thrown write batch sets apply_incomplete.
export interface LockedMirrorResult {
  skipped?: "no_boundary" | "not_locked" | "empty_master";
  mirrored: number;
  kept: number;
  skippedLocked: number;
  removeUnverified: number;
  lostCas: number;
  /** Rows the plan still has to write after this step's cap. */
  remaining: number;
  applyIncomplete: boolean;
}

// Per-step bound on the mirror's writes. A batch is one subrequest; 45 rows
// (up to 90 statements, a write plus its audit row) match the merge's
// WRITE_BATCH of 90. 2000 rows is 45 batches, so a step costs about six reads
// plus 45 batches. That cost is not isolated per step: it counts against the
// one subrequest budget the whole Workflow run shares across all its steps
// (#1500 died near ~1000; whether #1505's higher limit lifts that is unproven,
// STATE.md nightly-sync-subrequest-cap).
const MIRROR_ROWS_PER_BATCH = Math.floor(WRITE_BATCH / 2);
let MIRROR_ROWS_PER_STEP = 2000;
// Test-only (lockedMirrorJourney.test.mjs): shrink the per-step cap so a
// small fixture exercises the multi-step path. Returns the previous value.
export function setMirrorRowsPerStepForTest(n: number): number {
  const prev = MIRROR_ROWS_PER_STEP;
  MIRROR_ROWS_PER_STEP = n;
  return prev;
}
// Steps per (book, kind) per night: 10 x 2000 rows covers a whole-book
// rewrite of the largest file (PSA tn). Past that, the rest waits a night.
const MIRROR_MAX_STEPS = 10;

// tn/tq Tags are left out on purpose: the export blanks that column on every
// push (exportTags, export.ts), so master's blank says nothing about D1's
// value, and copying it would wipe app-side markers (ISSUE:MATCH_FAIL) on
// every tagged row. twl exports its tags, so master owns them.
const MIRROR_CONTENT_COLS: Record<TsvKind, readonly string[]> = {
  tn: ["support_reference", "quote", "occurrence", "note"],
  tq: ["quote", "occurrence", "question", "response"],
  twl: ["tags", "orig_words", "occurrence", "tw_link"],
};

function mirrorSignature(kind: TsvKind, row: ParsedTsvRow): string {
  return tsvRowSignature(kind, kind === "twl" ? row : { ...row, tags: null });
}

function mirrorKeptReason(reason: MirrorKeepReason): string {
  return reason === "not_on_door43"
    ? "Locked book: this row is not on Door43. It was added or changed in Bible Editor after the last confirmed push, so the nightly sync kept it. Check that the push carrying it merges."
    : "Locked book: Door43 differs from this row. It was changed in Bible Editor after the last confirmed push, so the nightly sync kept it instead of taking Door43's version. Check that the push carrying it merges.";
}

async function mirrorLockedTsv(
  env: Env,
  book: string,
  kind: TsvKind,
  rawTsv: string,
  cutoff: { confirmedAt: number | null; editId: number | null },
  verifiedComplete: boolean,
): Promise<LockedMirrorResult> {
  const out: LockedMirrorResult = {
    mirrored: 0, kept: 0, skippedLocked: 0, removeUnverified: 0, lostCas: 0, remaining: 0, applyIncomplete: false,
  };
  const confirmedAt = cutoff.confirmedAt;
  if (confirmedAt == null) return { ...out, skipped: "no_boundary" };
  let locked = false;
  try {
    locked = (await effectiveBookLock(env, book)) != null;
  } catch (e) {
    console.error("reimport locked mirror: lock read failed; leaving the merge result", {
      book, resource: kind, error: e instanceof Error ? e.message : String(e),
    });
  }
  if (!locked) return { ...out, skipped: "not_locked" };

  const masterRows = new Map<string, ParsedTsvRow>();
  const masterList: MirrorMasterRow[] = [];
  for (const r of parseTsv(rawTsv).rows) {
    const p = parseTsvRow(r, kind);
    if (!p || p.chapter < 0) continue;
    if (!masterRows.has(p.id)) masterRows.set(p.id, p);
    masterList.push({ id: p.id, chapter: p.chapter, verse: p.verse, sig: mirrorSignature(kind, p) });
  }
  if (masterList.length === 0) return { ...out, skipped: "empty_master" };

  const table = TSV_TABLE[kind];
  const storedRs = await env.DB.prepare(
    `SELECT id, ${TSV_STORED_COLS[kind]}, sort_order, version, deleted_at${kind === "tn" ? ", trashed_at" : ""},
            review_kind, review_reason, review_master_json, last_change_source, last_change_action, updated_at
       FROM ${table} WHERE book = ?1`,
  )
    .bind(book)
    .all<Record<string, unknown>>();

  // `book = ?2` without the legacy `OR book IS NULL` arm: every write path has
  // set edit_log.book since migration 0017 backfilled it, a pending edit is by
  // definition recent, and the plain equality lets this use
  // edit_log_row_by_book (kind, book, row_key) instead of scanning the kind.
  // editLogSweep.ts branch (9) keeps these entries past the 180-day sweep for
  // tq/twl (#1457) with the same filters: change one, change the other.
  const nonContentSql = MIRROR_NON_CONTENT_ACTIONS.map((a) => `'${a}'`).join(", ");
  const pendingRs = await env.DB.prepare(
    `SELECT DISTINCT row_key FROM edit_log
      WHERE kind = ?1 AND book = ?2 AND ${cutoff.editId != null ? "id > ?3" : "created_at >= ?3"}
        AND (source IS NULL OR source <> '${REIMPORT_SOURCE}')
        AND action NOT IN (${nonContentSql})`,
  )
    .bind(kind, book, cutoff.editId ?? confirmedAt)
    .all<{ row_key: string }>();
  const pendingIds = new Set((pendingRs.results ?? []).map((r) => String(r.row_key)));
  // Rows whose mirror_kept flag a person dismissed since the boundary.
  const dismissedRs = await env.DB.prepare(
    `SELECT DISTINCT row_key FROM edit_log
      WHERE kind = ?1 AND book = ?2 AND ${cutoff.editId != null ? "id > ?3" : "created_at >= ?3"}
        AND action = 'dismiss_review'
        AND payload_json LIKE '%"review_kind":"${MIRROR_KEPT}"%'`,
  )
    .bind(kind, book, cutoff.editId ?? confirmedAt)
    .all<{ row_key: string }>();
  const dismissedIds = new Set((dismissedRs.results ?? []).map((r) => String(r.row_key)));

  const byId = new Map<string, Record<string, unknown>>();
  const stored: MirrorStoredRow[] = [];
  for (const row of storedRs.results ?? []) {
    const id = String(row.id);
    byId.set(id, row);
    const src = (row.last_change_source as string | null) ?? null;
    const action = (row.last_change_action as string | null) ?? null;
    const nonContent = action != null && MIRROR_NON_CONTENT_ACTIONS.includes(action);
    const updatedAt = row.updated_at == null ? null : Number(row.updated_at);
    const stampedSince = (src === "user" || src === AI_SOURCE) && updatedAt != null && updatedAt >= confirmedAt;
    stored.push({
      id,
      chapter: Number(row.chapter),
      verse: Number(row.verse),
      sig: mirrorSignature(kind, storedTsvRowToParsed(kind, row)),
      sort_order: row.sort_order == null ? null : Number(row.sort_order),
      removed: row.deleted_at != null || (kind === "tn" && row.trashed_at != null),
      pending: pendingIds.has(id) || (stampedSince && !nonContent),
      holdOrder: stampedSince && nonContent && action !== "dismiss_review" && action !== "review_clear",
      review_kind: (row.review_kind as string | null) ?? null,
    });
  }

  const plan = planLockedMirror(masterList, stored, kind !== "twl");

  // A pipeline job that writes this kind owns its chapter (#828), as in the
  // prune. One book-wide read (two at most), not one per chapter.
  const chaptersOf = (id: string): number[] => {
    const chs: number[] = [];
    const m = masterRows.get(id);
    if (m) chs.push(m.chapter);
    const s = byId.get(id);
    if (s) chs.push(Number(s.chapter));
    return chs;
  };
  const locksFor = await bookChapterLocks(env, book);
  const lockedResource = lockedResourceFor(kind);
  const lockedChapters = new Set<number>();
  const free = (id: string) => {
    let ok = true;
    for (const ch of chaptersOf(id)) {
      if (locksFor(ch).has(lockedResource)) {
        lockedChapters.add(ch);
        ok = false;
      }
    }
    return ok;
  };

  const now = Math.floor(Date.now() / 1000);
  const syncMerge: RowProvenance = { action: "sync_merge", source: "dcs_sync", actor: DOOR43_ACTOR_UNMEASURED };
  // Every row this pass would write, in order: content, inserts, removals,
  // reorders, flags. Each entry is one row's statements (the write, then its
  // changes()-gated audit row when it has one), so a row and its audit travel
  // in the same batch. `tally` rows count as mirrored when the write changed a
  // row (else: a lost CAS).
  const ops: Array<{ stmts: D1PreparedStatement[]; tally: boolean }> = [];

  // 1. Content (and resurrection) to master's value. Clears review flags: the
  //    row now says what Door43 says, so a merge flag about it is stale.
  //    updated_by is left alone: who once owned the row still matters to the
  //    AI-run rules (keptNotes.ts) if the book is ever unlocked.
  const cols = MIRROR_CONTENT_COLS[kind];
  const setContent = cols.map((c, i) => `${c} = ?${i + 7}`).join(", ");
  const p = 7 + cols.length;
  for (const id of plan.write) {
    if (!free(id)) continue;
    const m = masterRows.get(id) as ParsedTsvRow;
    const s = byId.get(id) as Record<string, unknown>;
    const oldVersion = Number(s.version);
    const sortOrder = plan.sortOrder.get(id) ?? (s.sort_order == null ? null : Number(s.sort_order));
    const values = cols.map((c) => (m as unknown as Record<string, unknown>)[c] ?? null);
    ops.push({
      tally: true,
      stmts: [
        env.DB.prepare(
          `UPDATE ${table}
              SET deleted_at = NULL${kind === "tn" ? ", trashed_at = NULL" : ""},
                  review_kind = NULL, review_reason = NULL, review_master_json = NULL, restored_from_version = NULL,
                  ref_raw = ?1, chapter = ?2, verse = ?3, sort_order = ?4, version = ?5, updated_at = ?6, ${setContent},
                  ${provenanceSet(p + 3)}
            WHERE id = ?${p} AND book = ?${p + 1} AND version = ?${p + 2}`,
        ).bind(
          m.refRaw, m.chapter, m.verse, sortOrder, oldVersion + 1, now, ...values,
          id, book, oldVersion, ...provenanceValues(syncMerge),
        ),
        gatedLogEditStmt(env, kind, id, book, null, oldVersion, oldVersion + 1, s.deleted_at != null ? "restore" : "update", m),
      ],
    });
  }

  // 2. Rows master has and D1 has no row for. ON CONFLICT DO NOTHING, so a
  //    slot taken since the read is a 0-change (lost CAS), never an overwrite.
  for (const id of plan.insert) {
    if (!free(id)) continue;
    const m = masterRows.get(id) as ParsedTsvRow;
    ops.push({
      tally: true,
      stmts: [
        buildTsvInsertStmt(env, book, kind, m, plan.sortOrder.get(id) ?? 100, syncMerge),
        gatedLogEditStmt(env, kind, id, book, null, null, 1, "create", m),
      ],
    });
  }

  // 3. Rows master no longer carries. Only on a fetch positively proven whole:
  //    an id merely missing from a partial body is not a Door43 deletion.
  for (const id of plan.remove) {
    if (!free(id)) continue;
    if (!verifiedComplete) {
      out.removeUnverified++;
      continue;
    }
    const oldVersion = Number((byId.get(id) as Record<string, unknown>).version);
    ops.push({
      tally: true,
      stmts: [
        env.DB.prepare(
          `UPDATE ${table}
              SET deleted_at = ?1, version = version + 1, updated_at = ?1, ${provenanceSet(5)}
            WHERE id = ?2 AND book = ?3 AND deleted_at IS NULL AND version = ?4`,
        ).bind(now, id, book, oldVersion, ...provenanceValues({ action: "sync_prune", source: "dcs_sync", actor: DOOR43_ACTOR_UNMEASURED })),
        env.DB.prepare(
          `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, source)
           SELECT ?1, ?2, ?3, NULL, ?4, ?5, 'delete', ?6 WHERE changes() > 0`,
        ).bind(kind, id, book, oldVersion, oldVersion + 1, REIMPORT_SOURCE),
      ],
    });
  }

  // 4. Order only (tn/tq), for rows whose content already matched.
  //    Version-neutral like the merge's own reorder batch (#610).
  const written = new Set([...plan.write, ...plan.insert]);
  for (const [id, n] of plan.sortOrder) {
    const s = byId.get(id);
    if (!s || written.has(id) || !free(id)) continue;
    ops.push({
      tally: true,
      stmts: [
        env.DB.prepare(
          `UPDATE ${table} SET sort_order = ?1, updated_at = ?2, ${provenanceSet(6)}
            WHERE id = ?3 AND book = ?4 AND deleted_at IS NULL AND version = ?5`,
        ).bind(n, now, id, book, Number(s.version), ...provenanceValues({ action: "sync_reorder", source: "dcs_sync", actor: DOOR43_ACTOR_UNMEASURED })),
      ],
    });
  }

  // 5. Flags. Neither write bumps version, stamps provenance or updated_at, or
  //    logs to edit_log, so the kept row still reads as pending tomorrow. An
  //    identical standing flag is not rewritten.
  // `kept` counts the rows that end up carrying the flag (standing or written).
  for (const k of plan.keep) {
    if (!free(k.id)) continue;
    if (k.reason === "deleted_in_app") continue; // a tombstone shows no flag
    if (dismissedIds.has(k.id)) continue; // kept, but the person dismissed the flag
    out.kept++;
    const s = byId.get(k.id) as Record<string, unknown>;
    const reason = mirrorKeptReason(k.reason);
    const m = masterRows.get(k.id);
    const snapshot = m ? masterReviewSnapshot(kind, m) : null;
    // Rewritten when Door43 moved again, so the popup's Door43 side is current.
    if (s.review_kind === MIRROR_KEPT && s.review_reason === reason && (s.review_master_json ?? null) === snapshot) continue;
    ops.push({
      tally: false,
      stmts: [
        env.DB.prepare(
          `UPDATE ${table} SET review_kind = '${MIRROR_KEPT}', review_reason = ?1, review_master_json = ?2
            WHERE id = ?3 AND book = ?4 AND deleted_at IS NULL`,
        ).bind(reason, snapshot, k.id, book),
      ],
    });
  }
  for (const id of plan.clearFlag) {
    if (!free(id)) continue;
    ops.push({
      tally: false,
      stmts: [
        env.DB.prepare(
          `UPDATE ${table} SET review_kind = NULL, review_reason = NULL, review_master_json = NULL
            WHERE id = ?1 AND book = ?2 AND review_kind = '${MIRROR_KEPT}'`,
        ).bind(id, book),
      ],
    });
  }
  out.skippedLocked = lockedChapters.size;

  // Bounded per step (the subrequest budget is shared by the whole Workflow
  // run, STATE.md nightly-sync-subrequest-cap): at most
  // MIRROR_ROWS_PER_STEP rows, MIRROR_ROWS_PER_BATCH to a batch (one
  // subrequest each). The caller re-runs this step, re-planning from fresh D1,
  // while rows remain; whatever is left after its last step is reported
  // incomplete and continues the next night.
  const take = ops.slice(0, MIRROR_ROWS_PER_STEP);
  out.remaining = ops.length - take.length;
  for (let i = 0; i < take.length; i += MIRROR_ROWS_PER_BATCH) {
    const slice = take.slice(i, i + MIRROR_ROWS_PER_BATCH);
    try {
      const results = await env.DB.batch(slice.flatMap((o) => o.stmts));
      let k = 0;
      for (const o of slice) {
        if (o.tally) {
          if ((results[k]?.meta.changes ?? 0) > 0) out.mirrored++;
          else out.lostCas++;
        }
        k += o.stmts.length;
      }
    } catch (e) {
      out.applyIncomplete = true;
      console.error("reimport locked mirror: write batch failed", {
        book, resource: kind, error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  if (out.mirrored > 0 || out.kept > 0 || out.skippedLocked > 0 || out.removeUnverified > 0 || out.lostCas > 0 || out.remaining > 0 || out.applyIncomplete) {
    console.log("reimport locked mirror", { book, resource: kind, ...out });
  }
  return out;
}

// Issue #427, option 3: sweep a tombstone whose id no longer appears ANYWHERE
// in master's file for this book — pure dead weight. Mutually exclusive with
// applyTsvRows' tombstone branch above by construction: that branch only ever
// leaves a row tombstoned when master DOES still carry the id (same
// reference: a pending delete not yet exported, deliberately left dead;
// different reference: reissued, and RECLAIMED rather than left dead). An id
// absent from master's file entirely is neither of those — it's a slot
// nothing will ever again read the delete-preservation semantics for.
//
// Hard-deletes rather than another soft delete: the row is ALREADY a
// tombstone, invisible to every reader, so there is nothing left to preserve
// by keeping the row around — only the (book, id) primary key it still
// occupies. If master ever reissues this exact id later, it lands via the
// ordinary INSERT path (tryInsertTsvRow) and gets a fresh 'create' edit_log
// entry that carries every field — the same "later create resets every
// field" property boundHistoryToLastCreate and foldTsvBase already rely on
// for a reclaimed slot (see rowHistoryBoundary.ts) — so no special fold
// boundary is needed for a swept-then-reissued id either.
//
// Conservative on two axes, because a hard delete can't be un-swept the way a
// soft delete can:
//  - `verifiedComplete` gate, same reasoning as softDeleteRemovedTsvRows'
//    coverage widening just above: an id merely missing from a partial or
//    truncated body is not proof master dropped it — tsvFetchLooksTruncated
//    is a loss-percentage heuristic, not a positive completeness guarantee.
//    Every caller of this function already ran the truncation gate before
//    `rawTsv` reaches here (planAndStageBookResources / runReimport null out
//    a truncated fetch before it's ever staged or applied), so this is
//    defense in depth, not the only guard.
//  - TOMBSTONE_SWEEP_GRACE_SECONDS: only a tombstone at least this old is
//    swept, so a row THIS SAME run's prune pass (softDeleteRemovedTsvRows)
//    just tombstoned is never purged in the same breath — it gets a full
//    retention window during which a bug in that prune could still be caught
//    before the row becomes unrecoverable.
const TOMBSTONE_SWEEP_GRACE_SECONDS = 7 * 24 * 60 * 60;

async function sweepObsoleteTombstones(
  env: Env,
  book: string,
  kind: TsvKind,
  rawTsv: string,
  verifiedComplete: boolean,
): Promise<{ swept: number }> {
  if (!verifiedComplete) return { swept: 0 };
  const incomingIds = new Set<string>();
  for (const r of parseTsv(rawTsv).rows) {
    const p = parseTsvRow(r, kind);
    if (p) incomingIds.add(p.id);
  }
  // Defensive, mirrors softDeleteRemovedTsvRows: an empty/garbled file must
  // never be read as "master dropped everything".
  if (incomingIds.size === 0) return { swept: 0 };

  const cutoff = Math.floor(Date.now() / 1000) - TOMBSTONE_SWEEP_GRACE_SECONDS;
  const rs = await env.DB.prepare(
    `SELECT id, version FROM ${kind}_rows WHERE book = ?1 AND deleted_at IS NOT NULL AND deleted_at < ?2`,
  )
    .bind(book, cutoff)
    .all<{ id: string; version: number }>();
  const targets = (rs.results ?? []).filter((r) => !incomingIds.has(String(r.id)));
  if (targets.length === 0) return { swept: 0 };

  let swept = 0;
  // Each row costs two statements (delete + gated log), same halving as the
  // reclaim batch above, for the same reason: stay under D1's per-batch
  // statement cap.
  const SWEEP_PAIR_BATCH = Math.floor(WRITE_BATCH / 2);
  for (let i = 0; i < targets.length; i += SWEEP_PAIR_BATCH) {
    const slice = targets.slice(i, i + SWEEP_PAIR_BATCH);
    const stmts: D1PreparedStatement[] = [];
    for (const t of slice) {
      stmts.push(
        // Compare-and-set on BOTH scan conditions, not just "still a
        // tombstone": between the SELECT above and this DELETE, a concurrent
        // reclaim could clear deleted_at and a fresh delete could re-set it,
        // and a bare `deleted_at IS NOT NULL` would then hard-delete a
        // BRAND-NEW tombstone — bypassing the grace period entirely and
        // auditing a stale version. Re-asserting `deleted_at < cutoff` and
        // `version = <scanned>` makes the row we delete provably the row we
        // scanned; anything changed since simply matches 0 rows, which the
        // changes() gate below already handles as "lost a race".
        env.DB.prepare(
          `DELETE FROM ${kind}_rows
             WHERE book = ?1 AND id = ?2
               AND deleted_at IS NOT NULL AND deleted_at < ?3
               AND version = ?4`,
        ).bind(book, t.id, cutoff, t.version),
        // SQL-`changes()`-gated, same idiom as gatedLogEditStmt: only audits a
        // sweep that actually landed a row's worth of DELETE — never a
        // phantom row for one that lost a race (e.g. a concurrent
        // resurrect/reclaim clearing deleted_at first, which makes the
        // DELETE above match 0 rows).
        env.DB.prepare(
          `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, source)
           SELECT ?1, ?2, ?3, NULL, ?4, NULL, 'tombstone_swept', ?5
            WHERE changes() > 0`,
        ).bind(kind, t.id, book, t.version, REIMPORT_SOURCE),
      );
    }
    try {
      const results = await env.DB.batch(stmts);
      slice.forEach((_t, j) => {
        if ((results[j * 2]?.meta.changes ?? 0) > 0) swept++;
      });
    } catch (e) {
      console.warn("reimport: tombstone sweep batch failed", {
        book,
        kind,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return { swept };
}

// Issue #604: sweepObsoleteTombstones above is only ever reached for an entry
// in runChunkedReimport's `changed`/`sweepCandidates` list — but on the most
// common night (every requested resource is SHA-unchanged or recognized as
// our own publish), NOTHING is `changed`, and the function used to return
// before the sweep loop entirely. Worse, even a run that DID reach the sweep
// loop only iterated `changed`, so a resource that was SHA-skipped never got
// its tombstones checked, indefinitely — the sweep was starved exactly on the
// nights it would otherwise run. This is a cheap `LIMIT 1` existence check
// planAndStageBookResources uses to decide, ONLY for a SHA-unchanged or
// own-publish TSV resource, whether it's worth paying for a fresh fetch (SHA-
// match branch) or staging bytes already in hand (own-publish branch) purely
// so the sweep below can run against them. No network I/O — this never talks
// to DCS, so it costs nothing on the (overwhelmingly common) night no
// tombstone is due.
async function hasDueTombstones(env: Env, book: string, kind: TsvKind): Promise<boolean> {
  const cutoff = Math.floor(Date.now() / 1000) - TOMBSTONE_SWEEP_GRACE_SECONDS;
  const row = await env.DB.prepare(
    `SELECT 1 AS x FROM ${kind}_rows WHERE book = ?1 AND deleted_at IS NOT NULL AND deleted_at < ?2 LIMIT 1`,
  )
    .bind(book, cutoff)
    .first<{ x: number }>();
  return row != null;
}

// Issue #604: the sweep step-do body itself, extracted to a top-level
// function (rather than left as a closure inside runChunkedReimport) so both
// of that function's call sites — the changed-empty early-out and the normal
// flow further down — run the exact same steps, and so a *ForTest wrapper can
// drive it directly with a fake WorkflowStep + real sqlite, the same pattern
// as sweepObsoleteTombstonesForTest above. `candidates` is expected to
// already be filtered to entries with a non-null r2Key (the `!r2Key`
// continue below is defense in depth, not the primary filter — see
// runChunkedReimport's `sweepCandidates`).
async function runTombstoneSweep(
  env: Env,
  step: WorkflowStep,
  book: string,
  candidates: StagedResource[],
): Promise<void> {
  for (const e of candidates) {
    const kind = e.resource as TsvKind;
    const r2Key = e.r2Key;
    if (!r2Key) continue;
    const verifiedComplete = e.verifiedComplete;
    const res = await step.do(`reimport-tombsweep-${book}-${kind}`, async () => {
      const raw = await readStaged(env, r2Key);
      if (raw == null) return { swept: 0 };
      return sweepObsoleteTombstones(env, book, kind, raw, verifiedComplete);
    });
    if (res.swept > 0) {
      console.log("reimport swept obsolete tombstones (id absent from master entirely)", {
        book,
        resource: kind,
        swept: res.swept,
      });
    }
  }
}

// Issue #1048. The TSV prune judges the staged file against stagedCutoff, so
// the two must describe the same instant. The file is fetched before
// loadMasterLineage and the cutoff is read after it (it must be: #658 can
// legitimately advance the boundary inside that walk, #866 F2). Anything else
// that moves the boundary in that window, such as a concurrent export
// confirming AI-only row X, pairs a file without X with a cutoff that covers X,
// and the prune deletes X.
//
// So the paired cutoff is the fetch-time cutoff with this run's own #658 stamp
// (if any) applied, computed the way markLineageConfirmedConverged's UPDATE
// computes it. On an ordinary run that equals the post-lineage read. Any other
// post-lineage value means a writer outside this run also moved it; its
// advance is dropped but the run's own stamp is kept, since dropping that too
// would reopen the #866 F2 resurrection. The invariant: the paired cutoff
// never certifies more than the fetch-time cutoff plus this run's own
// confirmed render, both of which the staged file reflects. It is usually no
// newer than the post-lineage read either, but not always: an outside confirm
// with a null edit id can move master_confirmed_at past this run's
// pushed_read_at before the #658 stamp, so the stamp's SQL edit-id gate fails
// and the row keeps the fetch-time edit id, while the paired edit id is the
// own stamp's higher one. The extra rows that certifies are exactly those in
// this run's own confirmed render, which the prune may judge.
function pairStagedTsvCutoff(
  fetchCutoff: { confirmedAt: number | null; editId: number | null },
  postLineage: { confirmedAt: number | null; editId: number | null },
  ownStamp: { readAt: number; editId: number | null } | null,
  log: { book: string; resource: Resource; masterSha: string | null },
): { confirmedAt: number | null; editId: number | null } {
  let expected = fetchCutoff;
  if (ownStamp) {
    const prior = fetchCutoff.confirmedAt ?? 0;
    expected = {
      confirmedAt: Math.max(prior, ownStamp.readAt),
      editId: ownStamp.editId != null && ownStamp.readAt >= prior
        ? Math.max(fetchCutoff.editId ?? 0, ownStamp.editId)
        : fetchCutoff.editId,
    };
  }
  if (postLineage.confirmedAt !== expected.confirmedAt || postLineage.editId !== expected.editId) {
    console.warn("reimport: prune cutoff moved between the master fetch and the post-lineage read by a writer outside this run; pruning against the fetch-time cutoff plus this run's own lineage stamp (#1048)", {
      ...log,
      fetchCutoff,
      postLineage,
      ownStamp,
      paired: expected,
    });
  }
  return expected;
}

// SHA-gate each requested resource and stage the changed ones to R2. Returns
// the book's chapter extent + a manifest the chunk steps read from.
async function planAndStageBookResources(
  env: Env,
  book: string,
  resources: Resource[],
  instanceId: string,
  // Issue #639. When it names this resource, the stale-base gate still MEASURES
  // and still records, but adopts instead of refusing — see
  // staleBaseOverrideAllowed for the narrow gating and for why the record is
  // written anyway rather than skipped because an operator approved.
  staleBaseOverrideResource?: Resource,
  alertObservedAt = Date.now(),
  // Issue #1110 review: runChunkedReimport's `lockOverrideResource`, for the
  // own-publish convergence re-raise below (see bookLockedForAlert).
  lockOverrideResource?: Resource,
): Promise<ReimportPlan> {
  const maxRow = await env.DB
    .prepare(`SELECT MAX(chapter) AS m FROM verses WHERE book = ?1`)
    .bind(book)
    .first<{ m: number | null }>();
  const maxChapter = maxRow?.m ?? 0;
  if (maxChapter < 1) return { maxChapter, entries: [] };

  // Issue #1418: a locked book's tn/tq/twl files are staged for the mirror pass
  // (mirrorLockedTsv) every night, whatever the SHA says. A failed lock read
  // stages nothing extra: the ordinary merge then runs exactly as before.
  let mirrorBook = false;
  try {
    mirrorBook = (await effectiveBookLock(env, book)) != null;
  } catch (e) {
    console.error("reimport: lock read failed; no locked-book mirror tonight", {
      book,
      error: e instanceof Error ? e.message : String(e),
    });
  }

  const entries: StagedResource[] = [];
  for (const resource of resources) {
    const file = dcsResourceFile(book, resource);
    if (!file) { entries.push({ resource, changed: false, masterSha: null, r2Key: null, verifiedComplete: false }); continue; }

    // Hoisted above the SHA-match check below (issue #604) so both the
    // SHA-match and own-publish `changed: false` branches can decide whether
    // it's worth staging a file purely for the tombstone sweep. Was
    // previously computed just below, right where the actual fetch happens.
    const isTsv = resource === "tn" || resource === "tq" || resource === "twl";
    // #1418. Not for the one resource an admin lock/push run is about to push
    // from D1 (lockOverrideResource): that run keeps its old behavior.
    const mirrorWanted = isTsv && mirrorBook && lockOverrideResource !== resource;
    // Stage a fetched master body for the mirror under its own key (the
    // tombstone sweep keeps reading only `r2Key`). A body the truncation gate
    // distrusts is not staged, so nothing is mirrored from it.
    const stageMirror = async (
      body: string,
      verified: boolean,
      cutoff: { confirmedAt: number | null; editId: number | null },
    ): Promise<StagedResource["mirror"]> => {
      if (await tsvFetchLooksTruncated(env, book, resource as TsvKind, body)) return null;
      const key = `reimport-stage/${instanceId}/${book}/${resource}-mirror`;
      await env.BLOBS.put(key, body);
      return { r2Key: key, verifiedComplete: verified, cutoff };
    };

    // #1048: the prune cutoff as it stood BEFORE master's sha is resolved and
    // its file fetched. Any render this boundary certifies was confirmed on
    // master before that sha, so the file fetched below holds its rows (or a
    // later real deletion of them). See pairStagedTsvCutoff.
    const fetchCutoff = isTsv ? await getMasterConfirmedAt(env, book, resource) : null;
    const masterSha = await fileCommitSha(env, file.repo, file.path);
    const sync = await resourceSyncState(env, book, resource);
    const shaMatches = Boolean(masterSha && sync.sourceSha && masterSha === sync.sourceSha);
    // #789 production verification: a normal reimport after the cleanup fix
    // still skipped every old row because the resource SHA was already current.
    // Pay one indexed read only for SHA-matched verse resources; a non-empty
    // backlog bypasses the fast path and gets remeasured through applyVerseRows.
    const convergenceBacklog = shaMatches && !isTsv
      ? await activeKeptVerseMergeConflictRefs(env, book, resource)
      : [];
    // Skip ONLY on a positive SHA match (fail-open: null/unknown → reimport).
    if (shaMatches && convergenceBacklog.length === 0) {
      // Issue #1418: a locked book's quiet file is still fetched, so D1 that
      // drifted from master while its SHA stood still (an order-only commit
      // the diff gate skipped, a deletion the prune refused) heals tonight.
      // `fetchCutoff` was read before the fetch: the older boundary, which can
      // only make more rows read as pending (kept).
      if (mirrorWanted) {
        const fetched = await fetchTsvMasterVerified(env, file.repo, file.path, masterSha ?? undefined);
        if (fetched.raw != null) {
          const mirror = await stageMirror(fetched.raw, fetched.verifiedComplete, {
            confirmedAt: fetchCutoff?.confirmedAt ?? null,
            editId: fetchCutoff?.editId ?? null,
          });
          let r2Key: string | null = null;
          if (await hasDueTombstones(env, book, resource as TsvKind)) {
            r2Key = `reimport-stage/${instanceId}/${book}/${resource}`;
            await env.BLOBS.put(r2Key, fetched.raw);
          }
          entries.push({
            resource,
            changed: false,
            masterSha,
            r2Key,
            verifiedComplete: r2Key != null && fetched.verifiedComplete,
            mirror,
          });
          continue;
        }
      }
      // Issue #604: a SHA-unchanged TSV resource is otherwise permanently
      // invisible to the tombstone sweep — runChunkedReimport only ever looks
      // at staged entries, and this resource has nothing staged. Pay for a
      // fresh fetch here ONLY when a tombstone is actually due for this
      // (book, kind); tombstones are rare and this predicate is a single
      // cheap `LIMIT 1` D1 read (same query shape sweepObsoleteTombstones
      // itself already runs, just capped to one row), so the overwhelmingly
      // common night (nothing due) costs one D1 read and no new fetch to
      // Door43 — the SHA-skip
      // gate's whole point (avoiding a fetch-and-diff every night) still
      // holds for every pair with nothing due.
      if (isTsv && (await hasDueTombstones(env, book, resource as TsvKind))) {
        const fetched = await fetchTsvMasterVerified(env, file.repo, file.path, masterSha ?? undefined);
        if (fetched.raw != null) {
          const r2Key = `reimport-stage/${instanceId}/${book}/${resource}`;
          await env.BLOBS.put(r2Key, fetched.raw);
          entries.push({
            resource,
            changed: false,
            masterSha,
            r2Key,
            verifiedComplete: fetched.verifiedComplete,
          });
          continue;
        }
        // fetched.raw == null (DCS 404/error): nothing to sweep against
        // tonight, fall through to the ordinary SHA-match skip below.
      }
      // F6. A stale-base hold is normally released by the sync step, but that
      // step only ever sees `changed` entries — and there are two ways a held
      // pair converges WITHOUT ever being staged again, both of which land here
      // and would otherwise leave the row active and the banner up forever:
      //
      //   1. FORCE-RELEASED last night. The override stamped source_sha =
      //      masterSha and deliberately skipped the clear (so it could not
      //      delete the record of its own override). Tonight master is
      //      unchanged, so this SHA-match branch is the only code that runs for
      //      this pair, tonight and every night after.
      //   2. REPAIRED BY FORCE-PUSH. Someone reset master's file back to
      //      exactly the revision we last synced, so master and the watermark
      //      agree again and the file is never re-fetched or re-judged.
      //
      // Both mean "master and D1 agree", which is the same convergence the sync
      // step's clear responds to. Verse resources only — there are no TSV holds.
      if (resource === "ult" || resource === "ust") {
        await clearStaleBaseHold(env, book, resource, Math.floor(Date.now() / 1000), alertObservedAt);
      }
      entries.push({ resource, changed: false, masterSha, r2Key: null, verifiedComplete: false });
      continue;
    }

    // TSV resources go through fetchTsvMasterVerified (issue #485, second P1
    // follow-up) so softDeleteRemovedTsvRows can know whether THIS fetch
    // carried fetchDcsMasterText's independent completeness proof — see
    // fetchTsvMasterVerified and softDeleteRemovedTsvRows. ULT/UST stay on
    // plain fetchText: verses are never row-pruned by chapter absence.
    // Both branches pin to `masterSha` — the exact commit SHA the SHA-gate
    // check just above already resolved for this (book, resource) — rather
    // than re-resolving "master"'s current tip independently inside the
    // fetch. See fetchTsvMasterVerified's third-P1-follow-up comment and
    // dcsRawUrl in dcsSources.ts. `masterSha` can be null (fileCommitSha
    // failed transiently); both calls fall back to their unpinned defaults in
    // that case, same as before this fix. (`isTsv` itself is hoisted above
    // the SHA-match check above — issue #604.)
    let raw: string | null;
    let verifiedComplete = false;
    if (isTsv) {
      const fetched = await fetchTsvMasterVerified(env, file.repo, file.path, masterSha ?? undefined);
      raw = fetched.raw;
      verifiedComplete = fetched.verifiedComplete;
    } else {
      raw = await fetchText(dcsRawUrl(env, file.repo, file.path, masterSha ?? undefined));
    }
    if (raw == null) {
      // DCS 404 / fetch error → nothing to import, no watermark.
      entries.push({ resource, changed: false, masterSha: null, r2Key: null, verifiedComplete: false, fetchFailed: true });
      continue;
    }

    // Own-publish recognition — the AMOS revert fix. Master's file SHA moved,
    // but if its BYTES are exactly the render we last pushed, master moved
    // because OUR `-be-` branch merged, not because anyone edited master. There
    // is then nothing foreign to merge: advance the merge ancestor cutoff to
    // that render's D1-read time, record master's SHA so the export's freshness
    // gate still passes, and skip this resource's row work entirely. Without
    // this, the per-verse merge reads our own merged export as a foreign edit
    // and `adopt_conflict` overwrites every app edit made since (verseMerge.ts
    // step 6). See ownPublish.ts for the full incident and the fail-safe
    // argument; recognition can only ever DECLINE into the pre-existing merge.
    //
    // Skipping is right for the TSV resources too, and for the same reason, not
    // by accident: #444's three-way merge for edited tn/tq/twl rows exists to
    // adopt FOREIGN Door43 edits into rows a translator has touched. When
    // master's bytes are byte-for-byte our own last render, there is no foreign
    // edit in that file to adopt — running the merge could only re-adjudicate our
    // own content. The watermark stamped just below is what that merge reads as
    // its ancestor, so this both skips tonight's no-op and repairs the
    // attribution for the next night that DOES carry a real Door43 edit.
    //
    // Placed BEFORE the truncation gate below deliberately: an exact whole-file
    // byte match against our own render is strictly stronger evidence of
    // completeness than that gate's row-count heuristic, and running first
    // saves its D1 count query on a converged resource.
    const own = await recognizePushedRender(raw, sync);
    if (own.recognized) {
      const stamped = await markOwnPublishConverged(
        env,
        book,
        resource,
        own.readAt,
        sync.pushedEditId,
        masterSha,
        alertObservedAt,
      );
      // Whole-file equality to our pushed render is stronger than per-verse
      // convergence: no foreign master value remains for any kept-D1 warning
      // to protect. Retire the backlog even though this branch correctly skips
      // applyVerseRows, then rederive the banner if other conflict classes stay.
      if (convergenceBacklog.length > 0) {
        await resolveConvergedVerseMergeConflicts(env, book, resource, convergenceBacklog);
        await raiseVerseMergeConflictAlert(env, book, resource, {
          recordingFailed: false,
          noBaseCount: 0,
          noBaseRefs: [],
          noBaseEditorRefs: [],
          // Issue #1110 review: the rows left standing can still carry
          // lock-dependent sentences, and on a book whose resources are all
          // unchanged this is the run's last raise.
          bookLocked: () => bookLockedForAlert(env, book, resource, lockOverrideResource),
          observedAt: alertObservedAt,
        });
      }
      console.log("reimport recognized master's movement as our own publish", {
        book,
        resource,
        masterSha,
        confirmedAt: own.readAt,
        stamped,
      });
      // `ownPublish` is reported only when the stamp actually landed — see
      // markOwnPublishConverged's contract. The resource is skipped either way
      // (master holds our own render, so there is nothing to import), but a run
      // must not report a watermark advance it did not get.
      //
      // Issue #604: same tombstone-starvation concern as the SHA-match branch
      // above, but cheaper — `raw` and `verifiedComplete` are already in scope
      // from the TSV fetch a few lines up (own-publish recognition needed
      // master's bytes to compare against), so staging them for the sweep
      // costs no new fetch at all, just an R2 put gated on a tombstone
      // actually being due.
      let sweepR2Key: string | null = null;
      let sweepVerifiedComplete = false;
      if (isTsv && (await hasDueTombstones(env, book, resource as TsvKind))) {
        sweepR2Key = `reimport-stage/${instanceId}/${book}/${resource}`;
        await env.BLOBS.put(sweepR2Key, raw);
        sweepVerifiedComplete = verifiedComplete;
      }
      // #1418: master is our own render, so the mirror normally has nothing to
      // do; staged anyway so drift from before that render still heals. The
      // boundary is re-read: it just moved to the render's read time (or, if
      // the stamp missed, it is the older one, which keeps more rows).
      let mirror: StagedResource["mirror"] = null;
      if (mirrorWanted) {
        const c = await getMasterConfirmedAt(env, book, resource);
        mirror = await stageMirror(raw, verifiedComplete, { confirmedAt: c.confirmedAt, editId: c.editId });
      }
      entries.push({
        resource,
        changed: false,
        masterSha,
        r2Key: sweepR2Key,
        ownPublish: stamped,
        verifiedComplete: sweepVerifiedComplete,
        // #1035: source_sha moved only if the UPDATE landed AND carried a SHA.
        ownPublishUnstamped: !stamped || !masterSha,
        mirror,
      });
      continue;
    }
    if (own.reason === "content_differs") {
      // A decline here is EITHER the correct answer (a genuine foreign commit on
      // master, which is what the three-way merge is for) OR the one way this fix
      // could be quietly inert: if the DCS validate-and-merge Action rewrites the
      // file on merge — reformatting, re-encoding, normalizing line endings —
      // master's bytes would never equal ours and recognition would never fire,
      // with no symptom other than the AMOS reverts continuing. The two are
      // indistinguishable from the bytes alone, so this logs the fact and leaves
      // the cause to the lineage walk below (loadMasterLineage →
      // accountOwnPublishDecline), whose newest commit says which it was.
      console.log("reimport own-publish declined: master differs from our last render", {
        book,
        resource,
        masterSha,
      });
    }

    // Completeness gate (TSV only). A truncated body must NOT be staged or get a
    // watermark — otherwise it prunes the book AND certifies it "in sync",
    // hiding the damage (the HAB tn incident). masterSha:null here is critical:
    // the reimport-sync step only stamps watermarks for entries with a masterSha.
    if (isTsv && (await tsvFetchLooksTruncated(env, book, resource, raw))) {
      entries.push({ resource, changed: false, masterSha: null, r2Key: null, verifiedComplete: false, tsvTruncated: true });
      continue;
    }
    // Stale-base gate (issue #639), verse resources only — the signal it reads
    // is the USFM `\id` line's translationCore export stamp, which TSV has no
    // equivalent of. Placed HERE, after own-publish recognition and the
    // truncation gate, because those two answer "is there anything foreign to
    // look at" and this one answers "is what we are looking at a step
    // BACKWARDS". Costs one ranged Door43 read (a kilobyte) per verse file that
    // actually moved tonight, and nothing at all for a SHA-unchanged or
    // own-publish resource — those returned above. See staleBaseGate.ts for the
    // corpus evidence behind each conjunct.
    let staleBaseOverridden: StaleBaseHold | null = null;
    if (!isTsv) {
      const { decision, hold } = await evaluateStaleBaseReplacement(env, {
        book,
        resource,
        repo: file.repo,
        path: file.path,
        raw,
        masterSha,
        previousSha: sync.sourceSha,
        syncedAt: sync.syncedAt,
      });
      if (hold) {
        const overridden = staleBaseOverrideResource === resource;
        console.warn("reimport: master file is a wholesale re-export from a stale translationCore base (#639)", {
          book,
          resource,
          masterSha,
          previousSha: hold.previousSha,
          incomingTcExportAt: hold.incomingTcExportAt,
          previousTcExportAt: hold.previousTcExportAt,
          syncedAt: hold.syncedAt,
          action: overridden ? "FORCE-RELEASED by operator — adopting anyway" : "REFUSED",
        });
        if (!overridden) {
          entries.push({
            resource,
            changed: false,
            masterSha: null,
            r2Key: null,
            verifiedComplete: false,
            staleBaseHold: hold,
          });
          continue;
        }
        // Force-released: fall through and stage exactly as if the gate had not
        // fired, but carry the evidence so the sync step still writes the
        // durable record and raises the force-released banner. An override that
        // consents to a risk must leave a record OF having been used — the same
        // invariant idBlockedOverride's raise-instead-of-clear encodes.
        staleBaseOverridden = hold;
      }
      // Logged on every verse file that moved, not just the refusals: "we
      // checked and master is not a stale replacement" is a claim, and this is
      // the measurement behind it (same rule as the master-lineage log below).
      console.log("reimport stale-base check", {
        book,
        resource,
        reason: decision.reason,
        incomingTcExportAt: decision.incomingTcExportAt,
        previousTcExportAt: decision.previousTcExportAt,
        syncedAt: decision.syncedAt,
      });
    }
    // Master's file moved, and it was not our own render coming back — so
    // SOMEONE moved it, and both merges are about to need to know who (#540
    // item 1). This is the one point in the nightly path that talks to DCS per
    // pair, so the walk happens here, once, and rides the plan into every chunk
    // step. The extra D1 read buys the correct boundary: the walk must start
    // where the merge's ancestor sits (`master_confirmed_at`), not at
    // `sync.sourceSha`, which this very function is about to move past it.
    const noBaseStats: LineageStats = { noBaseCleared: 0 };
    const stageCutoff = await getMasterConfirmedAt(env, book, resource);
    const lineage = await loadMasterLineage(
      env,
      book,
      resource,
      stageCutoff.confirmedAt,
      stageCutoff.editId,
      noBaseStats,
      // Tonight's own-publish decline, for the walk to attribute — only the
      // verdict that means "we measured a difference" (see accountOwnPublishDecline).
      own.reason === "content_differs" ? sync : null,
      alertObservedAt,
      // #1058: the file above was fetched at masterSha; #658 may only stamp a
      // merge at or before it.
      masterSha,
    );
    let confirmedBaseR2Key: string | null = null;
    // #857: read after loadMasterLineage, not reused from `stageCutoff` —
    // #658 can advance the boundary inside that call, and a pre-lineage value
    // would make the prune keep a row this run just confirmed exported.
    let stagedCutoff: { confirmedAt: number | null; editId: number | null };
    if (resource === "ult" || resource === "ust") {
      // loadMasterLineage may have advanced the boundary via #658. Parse the
      // exact confirmed render once now, then stage only its compact verse map
      // for all later chunk steps.
      const confirmed = await getMasterConfirmedAt(env, book, resource, true);
      stagedCutoff = { confirmedAt: confirmed.confirmedAt, editId: confirmed.editId };
      // #1005: our newer, not-yet-confirmed publish rides the same staged
      // object (reviveUnconfirmedPublish on the chunk side). Mutually exclusive
      // with the #790 bases in practice: those need the pushed render to BE
      // the confirmed one, this needs it to be newer.
      const unconfirmedPublish = await loadUnconfirmedPublishVerses(env, book, resource, lineage);
      if (confirmed.confirmedVerseBases?.size || unconfirmedPublish) {
        confirmedBaseR2Key = `reimport-stage/${instanceId}/${book}/${resource}-confirmed-bases`;
        await env.BLOBS.put(
          confirmedBaseR2Key,
          JSON.stringify({
            confirmedAt: confirmed.confirmedAt,
            editId: confirmed.editId,
            bases: Object.fromEntries(confirmed.confirmedVerseBases ?? new Map()),
            ...(unconfirmedPublish ? { unconfirmedPublish: serializeUnconfirmedPublish(unconfirmedPublish) } : {}),
          }),
          { httpMetadata: { contentType: "application/json" } },
        );
      }
    } else {
      const confirmed = await getMasterConfirmedAt(env, book, resource);
      stagedCutoff = pairStagedTsvCutoff(
        fetchCutoff ?? { confirmedAt: null, editId: null },
        { confirmedAt: confirmed.confirmedAt, editId: confirmed.editId },
        noBaseStats.lineageConfirmed ?? null,
        { book, resource, masterSha },
      );
    }
    const r2Key = `reimport-stage/${instanceId}/${book}/${resource}`;
    await env.BLOBS.put(r2Key, raw);
    entries.push({
      resource,
      changed: true,
      masterSha,
      r2Key,
      verifiedComplete,
      lineage,
      confirmedBaseR2Key,
      stagedCutoff,
      noBaseCleared: noBaseStats.noBaseCleared,
      // Null on every ordinary night. Non-null ONLY on a force-released
      // stale-base adoption — see the gate above and staleBaseOverridden below.
      staleBaseOverridden,
      // #1418: the same staged file and the same paired boundary the prune uses.
      mirror: mirrorWanted ? { r2Key, verifiedComplete, cutoff: stagedCutoff } : null,
    });
  }
  return { maxChapter, entries };
}

function confirmedBasesForCutoff(
  stagedBase: { confirmedAt: number | null; editId: number | null; bases: Map<string, string> } | undefined,
  cutoff: { confirmedAt: number | null; editId: number | null },
): Map<string, string> | null {
  return stagedBase && stagedBase.bases.size > 0 &&
      stagedBase.confirmedAt === cutoff.confirmedAt && stagedBase.editId === cutoff.editId
    ? stagedBase.bases
    : null;
}

export const confirmedBasesForCutoffForTest = confirmedBasesForCutoff;

// Reimport one chapter range from staged files. Reads each staged file once,
// then loops chapters. TSV chapters absent from changedTsv[kind] are skipped.
async function reimportStagedChunk(
  env: Env,
  book: string,
  startChapter: number,
  endChapter: number,
  staged: StagedResource[],
  changedTsv: Partial<Record<TsvKind, number[]>>,
  userId: number | null,
  // Issue #1137: the run's id, stable across this step's retries (see
  // applyVerseRows's runId).
  runId?: string,
): Promise<Record<Resource, ReimportCounts>> {
  const perResource = freshPerResource();

  // Issue #1137: before this attempt writes anything, settle whatever an
  // earlier, dead attempt of this same step (or any dead run, after
  // STALE_SPECULATION_SECONDS) left speculative in these chapters
  // (rollBackDeadAttemptConflicts): an overwrite that never landed is put
  // back, so a retry that no longer adopts a verse leaves no pointer to it.
  // One D1 batch per attempt, only when this chunk applies verse rows.
  const verseResources = staged.filter((e) => e.changed && (e.resource === "ult" || e.resource === "ust")).map((e) => e.resource);
  if (runId && verseResources.length > 0) {
    await rollBackDeadAttemptConflicts(
      env, book, verseResources, startChapter, endChapter, runId,
      Math.floor(Date.now() / 1000) - STALE_SPECULATION_SECONDS,
    );
  }

  // Read + parse each staged file ONCE for the whole chunk (not per chapter).
  // The old per-chapter calls re-parsed the entire book each time (usfm.toJSON
  // / parseTsv), which tripped the per-step CPU limit on large books.
  const rawByResource: Partial<Record<Resource, string>> = {};
  for (const e of staged) {
    if (!e.changed || !e.r2Key) continue;
    const raw = await readStaged(env, e.r2Key);
    if (raw != null) rawByResource[e.resource] = raw;
  }

  const confirmedBasesByResource: Partial<Record<"ult" | "ust", {
    confirmedAt: number | null;
    editId: number | null;
    bases: Map<string, string>;
  }>> = {};
  // #1005: staged beside the #790 bases; gated per cutoff in withLineage below.
  const unconfirmedPublishByResource: Partial<Record<"ult" | "ust", UnconfirmedPublishVerses>> = {};
  for (const resource of ["ult", "ust"] as const) {
    const key = staged.find((e) => e.resource === resource)?.confirmedBaseR2Key;
    if (!key) continue;
    const json = await readStaged(env, key);
    if (json == null) continue;
    try {
      const parsed = JSON.parse(json) as { confirmedAt?: unknown; editId?: unknown; bases?: unknown; unconfirmedPublish?: unknown };
      const unconfirmed = reviveUnconfirmedPublish(parsed.unconfirmedPublish);
      if (unconfirmed) unconfirmedPublishByResource[resource] = unconfirmed;
      if ((typeof parsed.confirmedAt !== "number" && parsed.confirmedAt !== null) ||
          (typeof parsed.editId !== "number" && parsed.editId !== null) ||
          parsed.bases == null || typeof parsed.bases !== "object" || Array.isArray(parsed.bases)) continue;
      confirmedBasesByResource[resource] = {
        confirmedAt: parsed.confirmedAt,
        editId: parsed.editId,
        bases: new Map(
          Object.entries(parsed.bases as Record<string, unknown>)
            .filter((entry): entry is [string, string] => typeof entry[1] === "string"),
        ),
      };
    } catch {
      // Fail closed: an unreadable staged base leaves keep_no_base unchanged.
    }
  }

  // USFM: one parse of the chunk range per version, grouped by chapter.
  const versesByChapter: Partial<Record<"ult" | "ust", Map<number, VerseExtract[]>>> = {};
  for (const resource of ["ult", "ust"] as const) {
    const raw = rawByResource[resource];
    if (!raw) continue;
    const byCh = new Map<number, VerseExtract[]>();
    for (const ve of extractVersesForRange(raw, startChapter, endChapter)) {
      let arr = byCh.get(ve.chapter);
      if (!arr) byCh.set(ve.chapter, (arr = []));
      arr.push(ve);
    }
    versesByChapter[resource] = byCh;
  }

  // TSV: one parse per kind, grouped by chapter (within the chunk range).
  // No chapter-0 special case needed here: this range filter is generic on
  // whatever [startChapter, endChapter] the caller passes, and
  // runChunkedReimport's first chunk now passes startChapter=0 (see
  // reimportChunkBoundaries) so a front:intro row (chapter 0) already falls
  // inside the range without touching this comparison.
  const rowsByChapter: Partial<Record<TsvKind, Map<number, ParsedTsvRow[]>>> = {};
  for (const kind of ["tn", "tq", "twl"] as TsvKind[]) {
    const raw = rawByResource[kind];
    if (!raw) continue;
    const byCh = new Map<number, ParsedTsvRow[]>();
    for (const r of parseTsv(raw).rows) {
      const p = parseTsvRow(r, kind);
      if (!p || p.chapter < startChapter || p.chapter > endChapter) continue;
      let arr = byCh.get(p.chapter);
      if (!arr) byCh.set(p.chapter, (arr = []));
      arr.push(p);
    }
    rowsByChapter[kind] = byCh;
  }

  const changedSets: Partial<Record<TsvKind, Set<number>>> = {};
  for (const k of ["tn", "tq", "twl"] as TsvKind[]) {
    if (changedTsv[k]) changedSets[k] = new Set(changedTsv[k]);
  }

  // FIX 1 (hoist): read the verse-merge ancestor cutoff ONCE per resource for
  // this whole chunk step, not once per chapter — see getMasterConfirmedAt.
  // Up to 2 reads per step (ult + ust), down from up to ~18 (REIMPORT_CHAPTER_
  // CHUNK=8 chapters, +1 for chapter 0 on the first chunk, × 2 resources).
  // The lineage rides in on the plan (#540 item 1) — measured ONCE per pair at
  // stage time, not re-fetched per chunk, which is what keeps this at one Gitea
  // walk per (book, resource) per night. `?? null` is not a coercion of a
  // measured value: an entry from a plan staged before this shipped simply has
  // no field, and null means "nobody looked", which is the protective answer.
  const lineageOf = (resource: Resource): MasterLineageSummary | null =>
    staged.find((e) => e.resource === resource)?.lineage ?? null;
  const withLineage = (cutoff: MergeCutoff | null, resource: Resource): MergeCutoff | null =>
    cutoff == null
      ? null
      : {
          ...cutoff,
          lineage: lineageOf(resource),
          confirmedVerseBases: resource === "ult" || resource === "ust"
            ? confirmedBasesForCutoff(confirmedBasesByResource[resource], cutoff)
            : undefined,
          // d1MatchesShippedUnconfirmedPublish re-checks the boundary match.
          unconfirmedPublish: resource === "ult" || resource === "ust"
            ? unconfirmedPublishByResource[resource] ?? null
            : undefined,
        };

  const masterConfirmedAtUlt = withLineage(
    versesByChapter.ult ? await getMasterConfirmedAt(env, book, "ult") : null,
    "ult",
  );
  const masterConfirmedAtUst = withLineage(
    versesByChapter.ust ? await getMasterConfirmedAt(env, book, "ust") : null,
    "ust",
  );
  // Same hoist for the TSV three-way merge ancestor cutoffs — once per chunk
  // step, read only for a kind that actually has rows staged this chunk.
  const masterConfirmedAtTsv: Record<TsvKind, MergeCutoff | null> = {
    tn: withLineage(rowsByChapter.tn ? await getMasterConfirmedAt(env, book, "tn") : null, "tn"),
    tq: withLineage(rowsByChapter.tq ? await getMasterConfirmedAt(env, book, "tq") : null, "tq"),
    twl: withLineage(rowsByChapter.twl ? await getMasterConfirmedAt(env, book, "twl") : null, "twl"),
  };

  for (let chapter = startChapter; chapter <= endChapter; chapter++) {
    // Issue #828: the lock is per RESOURCE, not per chapter. A `tqs` run writes
    // tq_rows and nothing else (PIPELINE_WRITES), so it must not stop ult/ust/tn
    // from absorbing master — on 2026-09-17 a JER 25 tqs job left open for ten
    // hours withheld the watermark for exactly the three resources it does not
    // write, and the nightly export then skipped JER TN/ULT/UST as stale. One
    // query per chapter, same cost as the resource-blind call this replaces.
    const lockedRes = await lockedResourcesForChapter(env, book, chapter);
    for (const e of staged) {
      if (!e.changed) continue;
      if (!lockedRes.has(lockedResourceFor(e.resource))) continue;
      perResource[e.resource].skipped_locked++;
      // chapters_locked gates the sync watermark (shouldRecordResourceSync)
      // — it must be truthful, or a lock on a chapter with no real work for
      // a given resource would stall that resource's watermark for nothing
      // (over-withholding: up to 5 export_stale alerts/night for 1 locked
      // chapter). For the TSV kinds we can check EXACTLY what the row loop
      // below would have done: it skips a chapter when `changedSets[kind]`
      // exists and doesn't contain the chapter (line ~1968's `continue`).
      // Mirror that condition here — increment only when this kind actually
      // had work in the locked chapter.
      //
      // ult/ust are deliberately left unconditional (fail-safe): unlike a
      // TSV kind's precomputed changed-chapter set, "did this chapter have
      // any verses to write" isn't available here as an equally exact
      // check, and the safe direction on uncertainty is to withhold, not
      // to stamp.
      if (e.resource === "ult" || e.resource === "ust") {
        perResource[e.resource].chapters_locked++;
        continue;
      }
      const set = changedSets[e.resource as TsvKind];
      if (!set || set.has(chapter)) perResource[e.resource].chapters_locked++;
    }
    for (const kind of ["tn", "tq", "twl"] as TsvKind[]) {
      if (lockedRes.has(kind)) continue;  // #828: a job that writes this kind owns the chapter
      const byCh = rowsByChapter[kind];
      if (!byCh) continue;
      const set = changedSets[kind];
      if (set && !set.has(chapter)) continue;  // chapter unchanged — skip the row loop
      addCounts(perResource[kind], await applyTsvRows(env, book, kind, byCh.get(chapter) ?? [], userId, masterConfirmedAtTsv[kind]));
    }
    // broadcastLaneReopens: false — this is the nightly chunked path
    // (reimportStagedChunk). WS messages are hints (CLAUDE.md) and nobody
    // has a tab open at 05:30 UTC, so the live-tab notification is skipped
    // entirely here; the checkoff-reopening DELETE still runs regardless.
    // See applyVerseRows's parameter doc.
    if (versesByChapter.ult && !lockedRes.has("verse")) {
      addCounts(
        perResource.ult,
        await applyVerseRows(
          env, book, "ULT", versesByChapter.ult.get(chapter) ?? [], userId, masterConfirmedAtUlt, false, runId,
        ),
      );
    }
    if (versesByChapter.ust && !lockedRes.has("verse")) {
      addCounts(
        perResource.ust,
        await applyVerseRows(
          env, book, "UST", versesByChapter.ust.get(chapter) ?? [], userId, masterConfirmedAtUst, false, runId,
        ),
      );
    }
  }
  return perResource;
}

// Issues #1006 / #1110: whether a resource's verse-merge alert should use the
// locked-book wording ("the export skips it") instead of "tonight's export
// will write", for its no-base and kept-row sentences. True only when the book
// is locked as the alert is raised (an unlock part-way through the run means
// the export will not skip it), and this run is not an admin lock/push for
// this resource (that run's export pushes D1 over Door43). A failed lock read
// falls back to the overwrite warning, the wording that asks someone to act,
// and never fails the alert. Passed to the alert as a reader, so it costs a D1
// read only when the alert has a sentence that depends on the lock.
export async function bookLockedForAlert(
  env: Env,
  book: string,
  resource: Resource,
  lockOverrideResource?: Resource,
): Promise<boolean> {
  if (lockOverrideResource === resource) return false;
  try {
    return (await effectiveBookLock(env, book)) != null;
  } catch (e) {
    console.error("reimport merge alert: lock re-read failed; using the unlocked wording", {
      book,
      resource,
      error: e instanceof Error ? e.message : String(e),
    });
    return false;
  }
}

// Issue #1418: run the locked-book mirror (mirrorLockedTsv) for every entry the
// plan staged one for, after the ordinary apply and prune. Each kind runs as up
// to MIRROR_MAX_STEPS steps; each step re-plans from fresh D1 and writes at
// most MIRROR_ROWS_PER_STEP rows, so a whole-book drift spreads over steps
// instead of landing in one step. Every step still spends from the one
// subrequest budget the whole Workflow run shares (#1500; STATE.md
// nightly-sync-subrequest-cap).
//
// A mirror that did not finish leaves the (book, kind) watermark uncertified:
// a pipeline-held chapter, a write batch that threw, a write that lost its
// version check in the last step, a removal skipped on an unproven fetch, rows left past the last step, a missing staged file, or a
// step that threw after its retries (caught here, so the book's remaining
// steps still run). For an entry in `changed`, that rides perResource into the
// reimport-sync step's own gate (prune_locked / apply_incomplete). An entry
// NOT in `changed` never reaches that step, and its stored watermark already
// matches master's SHA, which would certify D1 as in step with master while it
// still holds drift (and let a later lock & push export write that drift over
// Door43). So for those, this writes the withheld sentinel over the watermark
// and records why: the freshness gate then refuses, and tomorrow's SHA check
// re-stages the file through the full merge.
async function runLockedMirrors(
  env: Env,
  step: WorkflowStep,
  book: string,
  entries: StagedResource[],
  perResource: Record<Resource, ReimportCounts>,
  instanceId: string,
  alertObservedAt: number,
): Promise<void> {
  for (const e of entries) {
    const kind = e.resource;
    const mirror = e.mirror;
    if (kind === "ult" || kind === "ust" || !mirror) continue;
    let incomplete = false;
    let lockedChapters = 0;
    let kept = 0;
    for (let n = 0; n < MIRROR_MAX_STEPS; n++) {
      let res: LockedMirrorResult | null;
      try {
        res = await step.do(`reimport-mirror-${book}-${kind}-${n}`, async () => {
          const raw = await readStaged(env, mirror.r2Key);
          if (raw == null) return null;
          return mirrorLockedTsv(env, book, kind, raw, mirror.cutoff, mirror.verifiedComplete);
        });
      } catch (err) {
        console.error("reimport locked mirror: step failed; watermark left uncertified", {
          book, resource: kind, step: n, error: err instanceof Error ? err.message : String(err),
        });
        incomplete = true;
        break;
      }
      if (!res) {
        incomplete = true;
        break;
      }
      // #1411: the book was locked when this run staged the file, so the
      // chapter gate left Door43's order to the mirror. Unlocked since (or
      // the lock read failed), the mirror did nothing and an order-only
      // chapter went unapplied: withhold the watermark so the next night
      // re-stages the file through the ordinary path and its order gate.
      if (res.skipped === "not_locked") {
        incomplete = true;
        break;
      }
      if (res.mirrored > 0) perResource[kind].mirrored = (perResource[kind].mirrored ?? 0) + res.mirrored;
      lockedChapters = Math.max(lockedChapters, res.skippedLocked);
      kept = res.kept; // re-counted by every step's plan: the last one stands
      if (res.applyIncomplete || res.removeUnverified > 0) incomplete = true;
      if (res.remaining === 0) {
        // A write that lost its version check left that row drifted (#1428).
        // An earlier step's loss is re-planned by the next step; the last
        // step's is not, so tonight cannot certify the watermark.
        if (res.lostCas > 0) incomplete = true;
        break;
      }
      if (n === MIRROR_MAX_STEPS - 1) incomplete = true;
    }
    if (kept > 0) perResource[kind].mirror_kept = (perResource[kind].mirror_kept ?? 0) + kept;
    if (lockedChapters > 0) perResource[kind].prune_locked += lockedChapters;
    if (incomplete) perResource[kind].apply_incomplete = true;
    if ((incomplete || lockedChapters > 0) && !e.changed) {
      await step.do(`reimport-mirror-withhold-${book}-${kind}`, async () => {
        await recordResourceSync(env, book, kind, WITHHELD_SYNC_SENTINEL_SHA, "reimport_withheld");
        await recordSyncWithhold(
          env,
          book,
          kind,
          lockedChapters > 0 ? "prune_locked" : "apply_incomplete",
          lockedChapters,
          alertObservedAt,
          instanceId,
        );
        console.warn("reimport locked mirror incomplete: watermark withheld", { book, resource: kind });
      });
    }
  }
}

// Orchestrate a chunked, SHA-gated, diff-aware reimport of one book as a series
// of Workflow steps. Lock-free (see section header). Returns aggregate counts.
export async function runChunkedReimport(
  env: Env,
  step: WorkflowStep,
  book: string,
  instanceId: string,
  resources: Resource[],
  // FIX H: `mergeRefusalOverrideResource` — when set, isSystemicMergeRefusal
  // is forced open for exactly this ONE resource (never wholesale — see
  // reimportSyncGate.ts's mergeRefusalOverrideAllowed, which the caller
  // (exportWorkflow.ts) uses to compute this, gated on the run naming
  // exactly one book AND one resource). Undefined/omitted preserves the
  // pre-existing behavior for every cron path.
  // Issue #473 option A: `idBlockedOverrideResource` — when set, the
  // conflict_skipped/tombstone_blocked half of shouldRecordResourceSync is
  // forced open for exactly this ONE resource, computed the same narrow way
  // by exportWorkflow.ts's idBlockedOverrideAllowed. Undefined/omitted
  // preserves the pre-existing behavior for every cron path.
  // Issue #639: `staleBaseOverrideResource` — when set, the stale-base gate is
  // forced open for exactly this ONE resource, computed the same narrow way by
  // exportWorkflow.ts's staleBaseOverrideAllowed. Undefined/omitted preserves
  // the pre-existing behavior for every cron path. Unlike the two above, this
  // one has to reach planAndStageBookResources rather than the sync step: the
  // gate decides at STAGING time (it is what withholds the file from the chunk
  // steps in the first place), so a sync-step-only override would leave D1
  // un-updated while stamping the watermark — the worst of both.
  // `userId` — issue #686 item 7: attributed to the operator who dispatched
  // this run (admin.ts's `reimportWorkflowParams`, whole-book "Pull from
  // Door43"), null/undefined on every cron path. Threaded only into the
  // edit_log `user_id` column via reimportStagedChunk — it never reaches a
  // row's own `updated_by`/pristine columns (sync writes clear or leave those
  // alone regardless of who triggered the run), so this cannot affect
  // isPristineTsv or any pristine-write predicate.
  // `lockOverrideResource` — issue #1006 review: set by exportWorkflow.ts only
  // when this run's export will push this ONE resource of a locked book
  // (an admin lock/push, allowLocked). It changes only the verse-merge alert's
  // lock wording: that export does write D1 over Door43, so the alert must not say
  // the export skips the book.
  opts: {
    chunk?: number;
    mergeRefusalOverrideResource?: Resource;
    idBlockedOverrideResource?: Resource;
    staleBaseOverrideResource?: Resource;
    lockOverrideResource?: Resource;
    userId?: number | null;
  } = {},
): Promise<ReimportResult> {
  const chunkSize = opts.chunk ?? REIMPORT_CHAPTER_CHUNK;
  // Persist the measurement generation as its own Workflow step. `run()` can
  // be replayed after an eviction, so a plain Date.now() outside step.do would
  // change during the same logical run and could let a replay look newer than
  // a genuinely later workflow. The durable step returns the original token
  // on replay; a later-finishing older run therefore cannot replace a newer
  // run's alert state.
  const alertObservedAt = await step.do(
    `reimport-alert-observed-${book}`,
    async () => Date.now(),
  );

  const plan = await step.do(
    `reimport-fetch-${book}`,
    { retries: { limit: 2, delay: "10 seconds", backoff: "exponential" } },
    async () =>
      planAndStageBookResources(
        env,
        book,
        resources,
        instanceId,
        opts.staleBaseOverrideResource,
        alertObservedAt,
        opts.lockOverrideResource,
      ),
  );

  // Own-publish recognition already ran inside planAndStageBookResources (it
  // needs master's fetched bytes, which only exist there) and already advanced
  // the watermark + source_sha for each converged resource. All that is left
  // here is to REPORT it — and that has to happen before the early return
  // below, because "every changed resource turned out to be our own publish" is
  // the single most common shape of this fix firing: `changed` is then empty and
  // an unadorned emptyResult would report the night as "nothing happened".
  const perResource = seedPerResourceFromPlan(plan.entries);

  // Issue #639: the durable half of a stale-base refusal — a queryable row plus
  // a banner. In its OWN step, ahead of every early return below, because a
  // refusal sets `changed: false` and both early returns (`maxChapter < 1`, and
  // `changed.length === 0` when every verse resource was refused) would
  // otherwise drop the whole book's refusal on the floor and leave the watermark
  // withheld with nothing saying why.
  //
  // F9: deliberately NO recordWithheldSyncIfAbsent here. FIX B calls it in the
  // sync step because a pair with no watermark row makes checkMasterFreshness
  // answer `no_watermark` (ok:true) and the export runs on stale data. That
  // precondition is UNREACHABLE for a stale-base hold: a hold requires a real
  // 40-hex `previousSha` AND a non-null `syncedAt` (see
  // evaluateStaleBaseReplacement's short-circuits), both of which come from an
  // existing book_resource_syncs row — so the sentinel write could only ever
  // no-op. Calling it anyway would be a line of code whose justifying comment
  // is false, which is worse than not calling it.
  // ORDERING NOTE for the force-released case: this step runs BEFORE the chunk
  // apply steps, so the "adopted, the export will publish this" banner is
  // written before the adoption has actually landed. That is deliberate and is
  // the safer of the two directions. Deferring it to the sync step would read
  // more truthfully, but the sync step is skippable — a chapter lock, a systemic
  // refusal, a thrown adoption batch all `continue` past it — and an override
  // that consents to a data-loss risk must leave a record of having been used
  // even on a run that then went sideways. A banner that slightly leads reality
  // beats an override with no trace.
  const staleBaseEvents = plan.entries.filter((e) => e.staleBaseHold != null || e.staleBaseOverridden != null);
  if (staleBaseEvents.length > 0) {
    await step.do(`reimport-stalebase-${book}`, async () => {
      const now = Math.floor(Date.now() / 1000);
      const recorded: string[] = [];
      for (const e of staleBaseEvents) {
        const overridden = e.staleBaseOverridden != null;
        const hold = (e.staleBaseHold ?? e.staleBaseOverridden) as StaleBaseHold;
        const ok = await recordStaleBaseHold(env, hold, overridden ? "stale_tc_reexport_overridden" : "stale_tc_reexport", now);
        await raiseStaleBaseHoldAlert(env, hold, !ok, overridden, alertObservedAt);
        recorded.push(`${e.resource}:${overridden ? "force_released" : "refused"}:${ok ? "recorded" : "record_failed"}`);
      }
      console.warn("reimport stale-base gate fired (#639)", { book, recorded });
      return { held: recorded };
    });
  }

  const changed = plan.entries.filter((e) => e.changed);
  // Issue #604: every `changed:true` entry always carries an `r2Key` (see
  // planAndStageBookResources), so this is a strict superset of `changed`
  // restricted to the TSV kinds the sweep applies to — it also picks up the
  // SHA-match/own-publish `changed:false` entries that planAndStageBookResources
  // staged purely because a tombstone was due (`hasDueTombstones`). ult/ust
  // excluded: the sweep has never applied to them (verses aren't row-pruned
  // by chapter absence, so there's nothing for them to sweep).
  const sweepCandidates = plan.entries.filter(
    (e) => e.resource !== "ult" && e.resource !== "ust" && e.r2Key != null,
  );

  if (plan.maxChapter < 1) {
    const totals = zeroCounts();
    for (const r of ALL_RESOURCES) addCounts(totals, perResource[r]);
    return { book, perResource, totals };
  }

  if (changed.length === 0) {
    // Issue #604: this is the common shape the bug report is about — every
    // requested resource was SHA-unchanged or recognized as our own publish,
    // so there is genuinely nothing to reimport (chunk-apply / mergealert /
    // prune / twlorder / sync-watermark all require `changed` and correctly
    // stay skipped). But `sweepCandidates` can be non-empty here: a resource
    // whose file was staged ONLY because hasDueTombstones was true still
    // needs its sweep to run, or the tombstone is starved again tonight.
    // #1418: a locked book is mirrored even on a night nothing changed.
    await runLockedMirrors(env, step, book, plan.entries, perResource, instanceId, alertObservedAt);
    const mirrorKeys = plan.entries.filter((e) => e.mirror && e.mirror.r2Key !== e.r2Key);
    if (sweepCandidates.length > 0 || mirrorKeys.length > 0) {
      await runTombstoneSweep(env, step, book, sweepCandidates);
      // Same best-effort R2 cleanup as the normal-flow cleanup step below —
      // these entries were staged in planAndStageBookResources purely for
      // this sweep and would otherwise never be deleted (the normal cleanup
      // step is skipped along with everything else on this path).
      await step.do(`reimport-cleanup-${book}`, async () => {
        let cleaned = 0;
        for (const e of sweepCandidates) {
          if (e.r2Key) {
            try {
              await env.BLOBS.delete(e.r2Key);
              cleaned++;
            } catch {
              /* best-effort */
            }
          }
        }
        for (const e of mirrorKeys) {
          try { await env.BLOBS.delete((e.mirror as { r2Key: string }).r2Key); cleaned++; } catch { /* best-effort */ }
        }
        return { cleaned };
      });
    }
    const totals = zeroCounts();
    for (const r of ALL_RESOURCES) addCounts(totals, perResource[r]);
    return { book, perResource, totals };
  }

  // Per-changed-TSV: which chapters actually differ (so chunks skip the rest).
  const changedTsv = await step.do(`reimport-tsvgate-${book}`, async () => {
    const out: Partial<Record<TsvKind, number[]>> = {};
    for (const e of changed) {
      if (e.resource === "ult" || e.resource === "ust" || !e.r2Key) continue;
      const raw = await readStaged(env, e.r2Key);
      if (raw == null) continue;
      // #1411: order-only chapters too, except where the locked-book mirror
      // (#1418) owns this file: it applies Door43's order itself, so the
      // apply path must not reorder the same rows first. Same cutoff the
      // chunk's applyTsvRows reads for its order plan.
      const order = e.resource !== "twl" && !e.mirror
        ? { confirmedAt: (await getMasterConfirmedAt(env, book, e.resource)).confirmedAt ?? null }
        : undefined;
      out[e.resource] = [...(await changedTsvChapters(env, book, e.resource, raw, order))];
    }
    return out;
  });

  for (const { start, end } of reimportChunkBoundaries(plan.maxChapter, chunkSize)) {
    const counts = await step.do(
      `reimport-${book}-ch${start}-${end}`,
      { retries: { limit: 2, delay: "10 seconds", backoff: "exponential" } },
      async () => reimportStagedChunk(
        env, book, start, end, changed, changedTsv, opts.userId ?? null, `${instanceId}:${book}:${alertObservedAt}`,
      ),
    );
    mergePerResource(perResource, counts);
  }

  // FIX 4: fire the verse-merge-conflict banner once per (book, resource) for
  // this whole run, not once per chunk — a per-chunk DELETE-then-INSERT alert
  // would have the last chunk's alert erase every earlier chunk's (see
  // raiseVerseMergeConflictAlert's own comment). It derives its content by
  // reading verse_merge_conflicts directly, so it also reports conflicts that
  // survived from an earlier run.
  await step.do(`reimport-mergealert-${book}`, async () => {
    for (const e of changed) {
      if (e.resource !== "ult" && e.resource !== "ust") continue;
      await raiseVerseMergeConflictAlert(env, book, e.resource, {
        recordingFailed: perResource[e.resource].merge_record_failed === true,
        noBaseCount: perResource[e.resource].merge_no_base,
        noBaseRefs: perResource[e.resource].merge_no_base_refs,
        bookLocked: () => bookLockedForAlert(env, book, e.resource, opts.lockOverrideResource),
        noBaseEditorRefs: perResource[e.resource].merge_no_base_editor_refs,
        observedAt: alertObservedAt,
      });
    }
  });

  // After applying each changed TSV file, soft-delete pristine rows whose ids
  // master no longer carries — otherwise the next export branch resurrects
  // out-of-band deletions. See softDeleteRemovedTsvRows for the guardrails.
  // Runs before the staged-R2 cleanup step so the file is still readable.
  for (const e of changed) {
    const kind = e.resource;
    if (kind === "ult" || kind === "ust" || !e.r2Key) continue;
    const chs = changedTsv[kind];
    if (!chs || chs.length === 0) continue;
    const r2Key = e.r2Key;
    const verifiedComplete = e.verifiedComplete;
    const stagedCutoff = e.stagedCutoff;
    const res = await step.do(`reimport-prune-${book}-${kind}`, async () => {
      const raw = await readStaged(env, r2Key);
      if (raw == null) return { deleted: 0, skippedLocked: 0 };
      // Issue #832 / #857: judge the staged file against the boundary read
      // when it was staged (see StagedResource.stagedCutoff), not a fresh
      // read here — the chunk steps above give another Workflow instance time
      // to advance it. The fresh read is only for a plan memoized before
      // stagedCutoff existed.
      const cutoff = stagedCutoff ?? (await getMasterConfirmedAt(env, book, kind));
      const res = await softDeleteRemovedTsvRows(env, book, kind, raw, chs, verifiedComplete, cutoff);
      if (res.deleted > 0 || res.skippedLocked > 0) {
        console.log("reimport pruned rows removed on master", { book, resource: kind, ...res });
      }
      return res;
    });
    // Feed the prune's own lock skips into the watermark gate (FIX A / the
    // prune-phase half of shouldRecordResourceSync) — this step runs LATER
    // than the chunk-apply steps above, so a lock that starts after those
    // steps finish but is still held here is invisible to chapters_locked.
    if (res.skippedLocked > 0) perResource[kind].prune_locked += res.skippedLocked;
  }

  // Issue #427, option 3: sweep tombstones whose id no longer appears
  // anywhere in master's file — see sweepObsoleteTombstones's header for the
  // disjointness argument with the prune loop above (that loop tombstones a
  // row master no longer carries; this one hard-deletes a tombstone that was
  // ALREADY dead and stayed unclaimed). Deliberately NOT gated on
  // changedTsv[kind] the way the prune loop is: an old, otherwise-quiet
  // chapter can still hold a tombstone worth sweeping even when nothing in it
  // changed tonight — the file only needs to have been re-fetched this run to
  // prove the id's absence, which `e.r2Key` already tells us it was.
  //
  // Issue #604: iterates `sweepCandidates`, not `changed` — a resource that
  // was SHA-matched or own-publish-recognized (so `changed:false`) can still
  // be in `sweepCandidates` when planAndStageBookResources staged it purely
  // because a tombstone was due. Every `changed:true` TSV entry is trivially
  // included too (`r2Key` is always set when `changed:true`), so this is a
  // strict superset of the old iteration, not a narrower one.
  await runTombstoneSweep(env, step, book, sweepCandidates);

  // Issue #1418: for a locked book, make D1 equal Door43 master now that the
  // merge and prune have run (see mirrorLockedTsv). Before the twl
  // canonical-order pass, which still owns twl order.
  await runLockedMirrors(env, step, book, plan.entries, perResource, instanceId, alertObservedAt);

  // Canonical TWL order: recompute the ULT-position ordering for the book now
  // that this run's ULT + twl changes are applied. The export step canonicalizes
  // too, but a twl file whose content didn't change is freshness-skipped at
  // export — so an upstream ULT re-alignment (twl file untouched) would otherwise
  // never re-sequence twl in D1. Idempotent (empty diff when already canonical);
  // positional metadata only. Runs only when this night touched twl or ult.
  if (changed.some((e) => e.resource === "twl" || e.resource === "ult")) {
    const r = await step.do(`reimport-twlorder-${book}`, async () => ({
      reordered: await canonicalizeTwlOrder(env, book),
    }));
    perResource.twl.twl_reordered += r.reordered;
  }

  // Record fetch-time SHAs for resources that ran (so a later night can skip)
  // — EXCEPT for a resource with chapters_locked > 0. A watermark must not
  // certify data it didn't apply (the same principle as the truncated-fetch
  // completeness gate in planAndStageBookResources above, for the HAB tn
  // incident): if a chapter was skipped this run because a pipeline job held
  // its lock, that resource's D1 rows for that chapter are stale even though
  // the rest of the book is current. Stamping the watermark anyway is exactly
  // what happened to EZK 40 UST — D1 stayed on a 2026-06-10 revision while
  // the watermark certified the book "in sync at master's SHA" after
  // bp-assistant pushed an entirely new chapter 40 on 2026-08-01. The nightly
  // export's freshness gate (checkMasterFreshness) trusted that stamp and
  // rendered the stale chapter over master's new one; only the alignment-
  // shrink backstop caught it, and it reported a misleading word-level
  // "align_loss" alert instead of the real "different revision" problem.
  //
  // Withholding the stamp here means the next export's freshness gate sees
  // `master_ahead` and skips the export with an honest `export_stale` alert
  // naming the book, instead of exporting stale data. If a chapter stayed
  // locked forever the book would never export — that is fail-safe (better
  // than reverting master), and it stays visible via the export_stale alert
  // rather than silently certifying stale data. (The stuck-lock root cause is
  // separately fixed in PR #393.)
  await step.do(`reimport-sync-${book}`, async () => {
    let recorded = 0;
    const withheld: string[] = [];
    for (const e of changed) {
      // FINDING 1: consult the gate BEFORE the masterSha check, not after. A
      // resource can be staged `changed: true` with `masterSha: null`
      // (planAndStageBookResources: fetchText() succeeded but fileCommitSha()
      // returned null) even when work for it was skipped this run for a held
      // chapter lock. The old order did `if (!e.masterSha) continue;` first,
      // so that case fell through this loop entirely — no stamp (fine), but
      // also no withheld sentinel written. For a (book, resource) with no
      // existing watermark row, checkMasterFreshness then returns
      // `{ ok: true, detail: "no_watermark" }` and the export proceeds,
      // pushing the stale locked-chapter data over master. An unknown
      // masterSha must never be allowed to skip past the withholding — only
      // a resource that both PASSES the gate and has a real masterSha may be
      // recorded as synced.
      // FIX 7: withhold the watermark once this run's alignment-refused
      // verses for this resource look systemic (>= SYSTEMIC_MERGE_REFUSAL_
      // THRESHOLD), same direction as the existing chapters_locked/
      // prune_locked gates — a maintainer's work is being reverted at scale,
      // so tonight's export must not run against it. Consulted alongside the
      // existing gate (either firing withholds), never instead of it.
      // FIX H: the override, when the caller granted it for exactly this
      // resource, forces isSystemicMergeRefusal open for this run only — see
      // opts.mergeRefusalOverrideResource's doc above.
      const refusalOverride = opts.mergeRefusalOverrideResource === e.resource;
      const systemicRefusals = isSystemicMergeRefusal(
        perResource[e.resource].merge_refused ?? 0,
        undefined,
        refusalOverride,
      );
      // The recording-failure bit is needed below both for the withhold gate
      // and for deciding whether a zero kept count is measured. An incomplete
      // aggregate must not clear a standing alert.
      const mergeRecordFailed = perResource[e.resource].merge_record_failed === true;
      // #540 item 2's scale telemetry, recorded OUTSIDE the withhold branch
      // below and gating nothing: keeping the app's version at scale does not
      // make the resource unsafe to export — it records what was measured
      // before the export publishes those rows to Door43.
      const keptOverDoor43 = perResource[e.resource].merge_kept_ai ?? 0;
      if (!mergeRecordFailed && perResource[e.resource].counts_incomplete !== true) {
        if (isKeptOverDoor43AtScale(keptOverDoor43)) {
          await raiseKeptOverDoor43Alert(
            env,
            book,
            e.resource,
            keptOverDoor43,
            `${instanceId}:reimport_kept_over_door43:${book}:${e.resource}`,
          );
        }
      }
      // FIX 1: withhold the watermark when this run's merge-conflict
      // recording failed for this resource (applyVerseRows step 6b —
      // recordVerseMergeConflicts returned false, so the whole adoption
      // write batch was skipped in step 7). Without this, nothing stopped
      // master's SHA from being stamped anyway: tonight's export would then
      // render D1's un-adopted content back over master (reverting the
      // maintainer's correction — the exact 1CH-shaped revert this PR
      // exists to fix), and the SHA watermark would make the NEXT run's
      // planAndStageBookResources skip this resource entirely (its
      // fileCommitSha === stored check matches), so there would never be a
      // retry. See applyVerseRows's FIX 1 comment at the `masterAdoptions`
      // skip site for the other half of this fix.
      // Withhold when a correctness-bearing adoption WRITE threw this run
      // (apply_incomplete) — verse master-adoption / source-attr reconcile /
      // TSV three-way merge. D1 is stale for those rows; stamping would certify
      // it in-sync and the export would revert master with no retry (Codex's
      // failed-adoption-write gate). Sibling to the other withhold conditions.
      const applyIncomplete = perResource[e.resource].apply_incomplete === true;
      // Issue #727: `structure_overlap` (a chapter left with intersecting verse
      // ranges) is NOT a separate line here — it rides inside
      // shouldRecordResourceSync on the perResource aggregate, unconditionally,
      // so the idBlockedOverride below cannot open it.
      // Issue #427: master rows this run dropped because a tombstone (or any
      // other holder) already owns their (book, id) primary key. Folded into
      // shouldRecordResourceSync rather than checked separately here, so the
      // aggregation-laundering guard (counts_incomplete) covers them too.
      // Issue #473 option A: the override, when the caller granted it for
      // exactly this resource, forces shouldRecordResourceSync's
      // conflict_skipped/tombstone_blocked check open for this run only — see
      // opts.idBlockedOverrideResource's doc above. It never touches the OTHER
      // three withhold conditions on this line (systemicRefusals,
      // mergeRecordFailed, applyIncomplete stay unconditional).
      const idBlockedOverride = opts.idBlockedOverrideResource === e.resource;
      const dropped =
        (perResource[e.resource].conflict_skipped ?? 0) + (perResource[e.resource].tombstone_blocked ?? 0);
      // Issue #829: same four conditions as the `if` below, computed as WHICH
      // one fired rather than just whether one did — see computeWithholdReason's
      // doc for why this mirrors, rather than replaces, the gate immediately
      // after it.
      const withholdReason = computeWithholdReason(
        perResource[e.resource],
        idBlockedOverride,
        systemicRefusals,
        mergeRecordFailed,
        applyIncomplete,
      );
      if (
        !shouldRecordResourceSync(perResource[e.resource], idBlockedOverride) ||
        systemicRefusals ||
        mergeRecordFailed ||
        applyIncomplete
      ) {
        withheld.push(e.resource);
        if (dropped > 0) {
          await raiseTombstoneBlockAlert(env, book, e.resource, perResource[e.resource], false, alertObservedAt);
        }
        // FIX B: a book whose (book, resource) has NO existing watermark row
        // (e.g. seeded by scripts/import-book.mjs, or whose import-time SHA
        // fetch returned null — bookImport.ts) would otherwise have withholding
        // change nothing — checkMasterFreshness still reports `no_watermark`
        // (ok:true) and the export proceeds on stale data indefinitely. Write a
        // sentinel that can never match a real master SHA so the freshness gate
        // has something to refuse against. No-op when a real (or previously
        // withheld) row already exists — see recordWithheldSyncIfAbsent.
        await recordWithheldSyncIfAbsent(env, book, e.resource);
        // Issue #829: persist WHY, so recordStaleSkipAlert can name the real
        // cause instead of guessing. withholdReason is always non-null here —
        // it mirrors the `if` above exactly — but a defensive fallback keeps
        // this write from ever asserting a cause it didn't measure.
        await recordSyncWithhold(
          env,
          book,
          e.resource,
          withholdReason?.reason ?? "counts_incomplete",
          withholdReason?.count ?? 0,
          alertObservedAt,
          instanceId,
        );
        continue;
      }
      if (!e.masterSha) continue;
      await recordResourceSync(env, book, e.resource, e.masterSha, "reimport");
      recorded++;
      // This pair just reached a clean stamp, so it was NOT withheld above —
      // release any reason left over from a past run (issue #829). `instanceId`
      // guards the delete against an overlapping older run's clear stomping on
      // a newer run's already-recorded reason — see clearSyncWithhold's doc.
      await clearSyncWithhold(env, book, e.resource, instanceId);
      // Issue #473 option A: the override let a nonzero drop count through to
      // a recorded sync above — raise the distinct "force-released, Door43
      // will lose these rows" alert instead of clearing it. Ordered AFTER
      // recordResourceSync (so the durable record reflects what actually
      // happened) and INSTEAD OF clearTombstoneBlockAlert below (which would
      // otherwise immediately resolve the very alert this just wrote — both
      // share the same `reimport_id_blocked:${book}:${resource}` source).
      if (idBlockedOverride && dropped > 0) {
        await raiseTombstoneBlockAlert(env, book, e.resource, perResource[e.resource], true, alertObservedAt);
        continue;
      }
      // The resource just synced cleanly (it reached here, so it was NOT
      // withheld above) — clear any stale reimport_id_blocked alert from a
      // past run's tombstone_blocked/conflict_skipped count. See
      // clearTombstoneBlockAlert's doc comment for why this can't live inside
      // raiseTombstoneBlockAlert itself.
      await clearTombstoneBlockAlert(env, book, e.resource, alertObservedAt);
      // Issue #639: same shape, same reason. This resource reached a clean
      // stamp, so master no longer presents the stale replacement — either it
      // was repaired upstream or a newer revision superseded it. Release the
      // holds and drop the banner. This is the gate's PRIMARY exit: it needs no
      // human override endpoint, because the watermark stays withheld only for
      // as long as master's tip is still the offending revision, and the file
      // is re-staged and re-judged every night until it isn't.
      //
      // Skipped for a FORCE-RELEASED entry, for the reason the idBlockedOverride
      // branch just above documents: both share the same alert source, so
      // clearing here would immediately delete the "force-released, the export
      // will publish this" banner the stale-base step wrote moments ago, and
      // resolve the record of the override along with it.
      if ((e.resource === "ult" || e.resource === "ust") && e.staleBaseOverridden == null) {
        await clearStaleBaseHold(env, book, e.resource, Math.floor(Date.now() / 1000), alertObservedAt);
      }
    }
    if (withheld.length) {
      // Not always "chapter lock held" any more — also fires for systemic
      // alignment refusals and for a merge-conflict recording failure (FIX 1).
      console.log("reimport withheld sync watermark", { book, withheld });
    }
    return { recorded, withheld };
  });

  // Best-effort cleanup of staged R2 objects. Issue #604: iterates
  // `plan.entries` directly (not `changed`) so a `changed:false`
  // sweep-only entry's staged file — which `sweepCandidates` picked up above
  // but which the `changed`-filtered loops in this function never touch — is
  // still deleted rather than leaked in R2 forever. Every `changed:true`
  // entry is included too (`r2Key` is always set when `changed:true`), so
  // this cleans up strictly more than before, never less.
  await step.do(`reimport-cleanup-${book}`, async () => {
    let cleaned = 0;
    for (const e of plan.entries) {
      if (e.r2Key) { try { await env.BLOBS.delete(e.r2Key); cleaned++; } catch { /* best-effort */ } }
      if (e.confirmedBaseR2Key) {
        try { await env.BLOBS.delete(e.confirmedBaseR2Key); cleaned++; } catch { /* best-effort */ }
      }
      if (e.mirror && e.mirror.r2Key !== e.r2Key) {
        try { await env.BLOBS.delete(e.mirror.r2Key); cleaned++; } catch { /* best-effort */ }
      }
    }
    return { cleaned };
  });

  const totals = zeroCounts();
  for (const r of ALL_RESOURCES) addCounts(totals, perResource[r]);
  return { book, perResource, totals };
}
