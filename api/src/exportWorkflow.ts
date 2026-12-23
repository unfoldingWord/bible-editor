// Nightly export — Cloudflare Workflow.
//
// Each (book × resource) is its own step. step.do persists results, so a
// transient DCS rate-limit retries that one step instead of restarting the
// whole run. A failed step that exhausts retries fails *the instance*; the
// next cron tick (or a manual /api/exports/run) starts a fresh instance and
// the unaffected resources land normally.
//
// What it produces per (book, resource):
//   1. Renders the file (TSV or USFM) from D1.
//   2. Stores it under R2 at exports/<instanceId>/<book>/<filename> for
//      inspection and as a local-only backup.
//   3. If DCS_SERVICE_TOKEN is set, commits the file to the conventional
//      unfoldingWord repo on the configured branch.
//   4. Records the outcome in export_snapshots so /api/exports can list it.

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { Env } from "./index";
import {
  ALL_RESOURCES,
  attributeTsvShrink,
  branchOverrideAllowed,
  prunableBranches,
  buildExportBranch,
  buildTnTsv,
  buildTqTsv,
  buildTwlTsv,
  buildUsfm,
  closeDcsPr,
  commitToDcs,
  countDuplicateMasterIds,
  deleteDcsBranch,
  describeShrinkRefusal,
  ensureDcsPr,
  exportTsvShrinkRefused,
  findDcsOpenPr,
  parseTsvIds,
  recreateExportBranchFromMaster,
  updateDcsPrBranch,
  usfmAlignmentShrinkRefused,
  buildAlignmentShrinkAlertMessage,
  buildUsfmInvalidAlertMessage,
  classifyAlignmentLossSeverity,
  offenderProvenanceFromLog,
  RESOURCE_TARGETS,
  usfmRevertReport,
  tsvRevertReport,
  partitionRevertEntriesByLineage,
  planRevertReportAlerts,
  importedHeadUnusableReason,
  loadPreImportTsvRows,
  partitionTsvRevertEntriesByImport,
  type ImportedHeadSync,
  type StoredMasterLineage,
  shouldRecordRevertReport,
  shouldComputeRevertEntries,
  loadRevertLineage,
  ledgerProvesNoHumanCommit,
  readUnconfirmedRenders,
  foreignCommitDuringExport,
  exportRevertRaceAlertSource,
  masterIsOurLastPublish,
  priorPublishPointer,
  planKeepMasterRows,
  masterMovedGuardRefuses,
  MASTER_MOVED_REFUSE_THRESHOLD,
  type KeepMasterPlan,
  type KeptMasterRow,
  planKeepMasterVerses,
  masterMovedVerseGuardRefuses,
  keptVerseRefsBetween,
  type KeepMasterVersePlan,
  RECORD_PUSHED_RENDER_SQL,
  isMasterConfirmed,
  lockedPushLanded,
  type AlignmentShrinkResult,
  type OffenderProvenance,
  type Resource,
  type UsfmRevertEntry,
  type TsvRevertEntry,
} from "./export";

// Banner target for export PR failures — same maintainer the post-export
// validator alerts (see postExport.ts ValidatorConfig.alertTargetUsername).
const EXPORT_ALERT_USERNAME = "deferredreward";

// #1403: where the keep-master guard stores D1's own render beside a pushed
// render that kept some of master's rows (see masterMovedGuard).
export function d1RenderKey(r2Key: string): string {
  return `${r2Key}.d1-render`;
}

// Longest id list the d1-render marker stores, per key (droppedids,
// committedids). Two lists plus the shas, the mode and basekey (an r2Key,
// under 100 characters) stay under R2's 2 KB of custom metadata. A longer
// list is left off, never cut: the marker then protects nothing, as before
// #1452. At most MASTER_MOVED_REFUSE_THRESHOLD (20) ids of 4 characters reach
// it, so a list is at most 99 characters in practice.
const MARKER_IDS_CAP = 768;

// IDs whose line differs between D1's render and the bytes pushed for it:
// the rows that push kept from master (#1403 carry mode), plus the rows it
// left out because Door43 had deleted them (#1415).
function keptIdsBetween(d1Render: string, pushed: string): Set<string> {
  const lines = (raw: string) =>
    new Map(raw.split(/\r?\n/).slice(1).filter(Boolean).map((l) => [l.split("\t")[1]?.trim() ?? "", l] as const));
  const a = lines(d1Render);
  const b = lines(pushed);
  const out = new Set<string>();
  for (const [id, line] of b) if (id && a.has(id) && a.get(id) !== line) out.add(id);
  for (const id of a.keys()) if (id && !b.has(id)) out.add(id);
  return out;
}

// IDs in D1's render that the push left out: the rows it dropped because
// Door43 had deleted them (#1415). keptIdsBetween's second half.
function droppedIdsBetween(d1Render: string, pushed: string): Set<string> {
  const ids = (raw: string) => new Set(raw.split(/\r?\n/).slice(1).filter(Boolean).map((l) => l.split("\t")[1]?.trim() ?? ""));
  const pushedIds = ids(pushed);
  const out = new Set<string>();
  for (const id of ids(d1Render)) if (id && !pushedIds.has(id)) out.add(id);
  return out;
}

// "id (ref), …" for the #1403 alerts, capped so a 79-row refusal stays readable.
function describeKeptRows(rows: KeptMasterRow[]): string {
  const shown = rows.slice(0, 12).map((r) => `${r.id} (${r.ref})`);
  return shown.join(", ") + (rows.length > shown.length ? `, and ${rows.length - shown.length} more` : "");
}

// "1:3, 2:6-9, …" for the #1412 verse alerts, capped the same way.
function describeVerseRefs(refs: string[]): string {
  const shown = refs.slice(0, 12);
  return shown.join(", ") + (refs.length > shown.length ? `, and ${refs.length - shown.length} more` : "");
}

// Legacy export branch, superseded by per-(book,resource) contributor branches.
// Pruned best-effort on each export so it doesn't linger; safe to delete since
// the live-snapshot flow is no longer used (its post-export path is dormant).
const LEGACY_EXPORT_BRANCH = "live-snapshot";

// D1 statement-per-batch chunk size for recordExportReverts. Matches the
// WRITE_BATCH convention already used for bulk D1 writes in bookReimport.ts —
// a book's revert report (one row per differing verse/note row) can exceed a
// batch's safe statement count for a big book, where this feature matters most.
const REVERT_WRITE_BATCH = 90;
import { applyTwlSortOrderUpdates } from "./twlSortOrderApply";
import { loadTwTitles } from "./twTitles";
import { loadTwlOrderLocks } from "./twlOrderLocks";
import { runPostExport, VALIDATORS } from "./postExport";
import { appendSystemRecord, reconcileReviewAlert, reviewConditionKey } from "./reviewAlerts.ts";
import { appendSyncRunEvent, syncRunEventKey } from "./syncRunLog.ts";
import {
  CLAIM_EXPORT_REVERT_GENERATION_SQL,
  DELETE_EXPORT_REVERTS_FOR_GENERATION_SQL,
  INSERT_EXPORT_REVERT_FOR_GENERATION_SQL,
  INSERT_EXPORT_RECORD_FOR_GENERATION_SQL,
  RESOLVE_EXPORT_REVERT_PERSISTENCE_FOR_GENERATION_SQL,
  SELECT_EXPORT_REVERT_GENERATION_SQL,
} from "./exportRevertGeneration.ts";
import {
  runChunkedReimport,
  storedResourceSha,
  retireMergeKeptFlags,
  sweepStaleMergeNoBase,
  readVerifiedPushedRenderText,
  masterOrderRows,
  ALL_RESOURCES as REIMPORT_RESOURCES,
} from "./bookReimport";
import { orderRenderedTsvLikeMaster, type LiveOrderRow } from "./tsvVerseOrder";
import { noteLockedPushOnVerseMergeAlert, retireVerseKeptAiMasterFlags } from "./verseMergeConflicts.ts";
import { dcsResourceFile, fetchDcsMasterTextVerified, fileBlobShaAtCommit, fileHeadCommit, repoHeadCommitSha, type ReimportResource } from "./dcsSources";
import { loadPreImportVerses, loadVerseConflictRefs, masterVersesAsImported, partitionUsfmRevertEntriesByImport } from "./revertImportVerses.ts";
import { readLedgerMasterLineage, type LedgerLineageResult } from "./masterLineageLedger.ts";
import { DCS_POLL_FETCH_TIMEOUT_MS } from "./dcsCommitPoll.ts";
import { gitBlobSha, gitBlobShaOrNull, findOurMergeForPr, judgeOwnPublishDecline } from "./ownPublish";
import { classifyMasterCommit, type MasterCommit } from "./masterLineage";
import type { TnRow, TqRow, TwlRow, VerseRow } from "./types";
import { lintUsfmVerses } from "./lint";
import { buildHardRejectAlertMessage, hardRejectRows } from "./hardRejectGuard";
import { validateUsfm, summarizeUsfmIssues } from "./usfmValidate";
import type { UsfmValidationIssue } from "./usfmValidate";
import { shrinkOverrideAllowed } from "./shrinkGuard";
import {
  mergeRefusalOverrideAllowed,
  idBlockedOverrideAllowed,
  staleBaseOverrideAllowed,
  classifyReimportOutcome,
  summarizeReimport,
} from "./reimportSyncGate";
import type { ReimportSummary } from "./reimportSyncGate";
import { readSyncWithhold, staleSkipAlertMessage } from "./syncWithholds";
import { lockedBooksIn } from "./bookLock";
import {
  PUBLISHED_RELEASE_TAG,
  PUBLISHED_BOOKS,
  isPublishedBook,
  pickLatestStableRelease,
  masterTargetedStableRelease,
  publishedBooksFromEntries,
  releaseSetUsable,
  describePublishedDrift,
  lockOverrideAllowed,
  DcsReleaseListSchema,
  type DcsRelease,
} from "./publishedGuard";
import { BOOK_NUMBERS, DCS_OWNER } from "./dcsSources";

export interface ExportParams {
  // Restrict the run to one book. Useful for manual /api/exports/run.
  book?: string;
  // Restrict the run to one resource family.
  resource?: Resource;
  // Force-skip the DCS commit even if a service token is configured. Lets
  // us test the rendering pipeline against R2 without pushing anything live.
  dryDcs?: boolean;
  // Run the post-export validate-and-merge orchestrator (dispatches a Gitea
  // Actions workflow that auto-merges the live-snapshot PR on DCS). The
  // 05:30 UTC cron sets this true; manual /api/exports/run leaves it false
  // so a single-book test export doesn't accidentally trigger a real merge.
  validateAndMerge?: boolean;
  // Self-heal mode: run only the chunked DCS→D1 reimport for every book, then
  // stop before rendering/committing. Used by the 08:00 REIMPORT_CRON (which
  // has no WorkflowStep context of its own). Runs the reimport even without a
  // service token (reads public raw files) — unlike the pre-export sync, which
  // is gated on dcsAllowed.
  reimportOnly?: boolean;
  // Human override for the TSV shrink guard. The guard can't tell a truncated
  // D1 load from a translator deliberately deleting rows, so a legitimate bulk
  // deletion blocks the nightly forever (1CH tq: 55 rows deleted by hand on
  // 2026-07-24, guard reported shrink_55_of_426 as a "truncated fetch"). Only
  // honored for a single explicitly-named book AND resource — a run that omits
  // either (every cron path) can never disable the guard wholesale.
  allowShrink?: boolean;
  // FIX H: human override for the systemic-merge-refusal gate
  // (reimportSyncGate.ts's isSystemicMergeRefusal). A refusal is otherwise
  // unresolvable through the app: saving the flagged verse doesn't make D1
  // equal master, so the next sync recomputes the same refusal and the
  // withheld watermark (and the export skip it causes) persists forever.
  // Same narrow gating as allowShrink: only honored for a single explicitly-
  // named book AND resource, via mergeRefusalOverrideAllowed.
  allowMergeRefusal?: boolean;
  // Issue #473 option A: human override for the conflict_skipped /
  // tombstone_blocked half of reimportSyncGate.ts's shouldRecordResourceSync —
  // the watermark withhold that has no automatic release when a soft-deleted
  // row permanently holds a (book, id) primary-key slot master wants to reissue
  // (see raiseTombstoneBlockAlert). Same narrow gating as allowMergeRefusal:
  // only honored for a single explicitly-named book AND resource, via
  // idBlockedOverrideAllowed. UNLIKE the other overrides here, granting this
  // does not just resume a stalled sync — it consents to Door43 losing the
  // still-blocked row(s) on THIS export, so the caller must have verified the
  // collision is a genuine reissue (or accepted the loss) before setting it.
  allowIdBlocked?: boolean;
  // Issue #639: human override for the stale-base gate (staleBaseGate.ts) — the
  // refusal to adopt a wholesale translationCore re-export whose snapshot
  // predates the state D1 last synced from master. The gate normally releases
  // itself once master is repaired (it is re-judged nightly), so this exists for
  // the one shape that cannot: master keeps the stale tC stamp permanently
  // because the newer work was hand-re-applied on top of the stale export.
  // Same narrow gating as the three above, via staleBaseOverrideAllowed.
  allowStaleBase?: boolean;
  // Human override for the book-lock gate. A locked book (published, or
  // explicitly frozen via book_locks) is withheld from Door43 by the gate in
  // exportOne; this is the escape hatch for pushing a deliberate fix to a
  // frozen book anyway. Only honored for a single explicitly-named book AND
  // resource — same narrow shape as allowShrink above — so no cron path can
  // ever carry it and unfreeze every locked book at once.
  allowLocked?: boolean;
  // Override the generated `{BOOK}-be-{contributors}` branch name with an
  // explicit one, for a correction to a published book that a uW maintainer
  // must review and merge by hand instead of DCS's merge bot doing it. Rejected
  // if it carries `-be-`, and only honored for a single explicitly-named book
  // AND resource — same narrow shape as allowLocked above. See
  // branchOverrideAllowed / exportBranchOverrideValid in export.ts for the full
  // rationale and the two consequences (no DCS validate run; a green combined
  // status that means "nothing ran").
  branchName?: string;
  // Scope the pre-export DCS→D1 reimport step to specific resources. Unlike
  // the singular `resource` above (which scopes the export/render step),
  // `resources` is plural and ONLY affects the reimport step — it exists
  // because the admin "Pull from Door43" control lets a user pick several
  // resources for one book in one go, and firing one Workflow instance per
  // resource would race on the same book's D1 rows.
  resources?: Resource[];
  // Issue #686 item 7: who asked for this reimport, distinct from the Door43
  // commit author `dcs_sync` writes already carry as `last_change_actor`. Set
  // by the admin "Pull from Door43" whole-book dispatch (reimportWorkflowParams
  // in admin.ts) to the clicking operator's user id; absent/null on every cron
  // path (the 05:30 export and the 08:00 REIMPORT_CRON self-heal both create
  // this Workflow with no `userId` at all — see index.ts's `scheduled()`), so
  // edit_log.user_id can finally tell "an operator triggered this sync" apart
  // from "nobody was watching" instead of both reading as the same NULL.
  userId?: number | null;
  // Issue #1503: re-send mode, started on the 10:00 UTC tick when that day's
  // nightly run died part way (nightlyResend.ts). Skips the Door43→D1 sync
  // (the step that ran out of requests) and keeps every export gate: the
  // locked-books step, the lock gate, freshness, shrink and alignment guards.
  // Two differences in exportOne: a (book, resource) with no sync watermark is
  // refused rather than passed (nothing proves D1 holds what Door43 has), and
  // a freshness skip raises no per-book stale alert (the next nightly syncs
  // and exports it; the skip is in the run ledger). See exportOnlyParams for
  // the params such a run keeps.
  exportOnly?: boolean;
}

// Issue #1503: an exportOnly run always covers every book and resource with
// every guard on, so it keeps only the flags that cannot widen it. Dropping
// book/resource/resources also keeps every narrow override (allowLocked,
// allowShrink, branchName, ...) off, since each needs a single named book and
// resource. reimportOnly would contradict it. validateAndMerge is dropped
// because runPostExport reimports a resource after a merge, which is a sync;
// it is dormant today (VALIDATORS is empty), so nothing changes now.
export function exportOnlyParams(params: ExportParams): ExportParams {
  return {
    exportOnly: true,
    ...(params.dryDcs === true ? { dryDcs: true } : {}),
  };
}

export interface StepResult {
  book: string;
  resource: Resource;
  rowCount: number;
  bytes: number;
  r2Key: string | null;
  // The per-(book,resource) DCS branch this resource was committed to, named
  // for the book + its human contributors. null only when nothing was rendered.
  branch: string | null;
  dcsCommitSha: string | null;
  dcsChanged: boolean;
  dcsSkippedReason: string | null;
  // The open PR ensured for this branch (so the DCS validate-and-merge workflow
  // can act on it). null when nothing was pushed, the run was dry, or PR
  // creation failed (see prReason).
  prNumber: number | null;
  prReason: string | null;
}

// #1450: the stable part of an export step error, for the alert message. The
// DCS helpers throw `code: [METHOD ]status <response body>`; the body is
// Gitea's raw text (sometimes HTML) and can change from night to night, which
// would defeat writeAlert's "a dismissed identical message stays dismissed"
// rule (#458). So a `code: [METHOD ]status` prefix is kept alone; any other
// error keeps its first line, capped.
export function stepFailureSummary(reason: string): string {
  const coded = /^([a-z][a-z0-9_]*): ((?:[A-Z]+ )?\d{3})\b/.exec(reason);
  if (coded) return `${coded[1]}: ${coded[2]}`;
  return reason.split("\n")[0].slice(0, 160);
}

const isResource = (s: string): s is Resource => (ALL_RESOURCES as string[]).includes(s);

export class ExportWorkflow extends WorkflowEntrypoint<Env, ExportParams> {
  async run(event: WorkflowEvent<ExportParams>, step: WorkflowStep): Promise<{
    instanceId: string;
    totalSteps: number;
    results: StepResult[];
  }> {
    const workflowRunId = event.instanceId;
    // Issue #858 item 6: the timestamp alone is millisecond-resolution, so two
    // Workflow instances triggered in the same millisecond (a manual re-run
    // racing the cron, say) would mint the identical instanceId. That id is
    // sync_withholds.run_id's generation token (readSyncWithhold/
    // clearSyncWithhold) and clearSyncWithhold now also compares it
    // lexicographically to order overlapping runs — a collision there is a
    // false "same run" match. Appending the real Workflow instance id
    // (globally unique, and — like the timestamp — stable across a replay of
    // this same instance) makes the whole string collision-proof while
    // keeping the human-readable timestamp prefix, and preserves
    // chronological string ordering: two different timestamps still diverge
    // before either suffix is reached.
    const instanceId = `export-${new Date(event.timestamp).toISOString().replace(/[:.]/g, "-")}-${workflowRunId}`;
    const observedAt = event.timestamp.getTime();
    const params = event.payload ?? {};
    await step.do("ledger-run-started", async () =>
      appendSyncRunEvent(this.env, {
        runId: workflowRunId,
        eventKey: syncRunEventKey(workflowRunId, "run_started"),
        eventType: "run_started",
        occurredAt: observedAt,
        status: "started",
        details: {
          book: params.book ?? null,
          resource: params.resource ?? null,
          resources: params.resources ?? null,
          reimportOnly: params.reimportOnly === true,
          exportOnly: params.exportOnly === true,
          validateAndMerge: params.validateAndMerge === true,
          dryDcs: params.dryDcs === true,
        },
      }),
    );
    let result: Awaited<ReturnType<ExportWorkflow["runCore"]>>;
    let ledgerWritten: boolean;
    try {
      result = await this.runCore(event, step, instanceId, observedAt, workflowRunId);
      const counts = this.ledgerCounts(result.results);
      // A reimport-only self-heal run produces no export results, so its per-book
      // sync failures are caught inside runCore and surfaced only via this
      // summary — fold them into the terminal status so the dashboard never
      // reports a failed self-heal as a clean "completed" (#827 review).
      const failureCount = counts.failureCount + result.reimport.failureCount;
      // #1500: a run that skipped its export phase (locked-books failed) is
      // never a clean "completed", even with zero failed items.
      const exportSkipped = result.exportSkipped ?? null;
      const r = result;
      ledgerWritten = await step.do("ledger-run-completed", async () =>
        appendSyncRunEvent(this.env, {
          runId: workflowRunId,
          eventKey: syncRunEventKey(workflowRunId, "run_completed"),
          eventType: "run_completed",
          occurredAt: Date.now(),
          status: failureCount || exportSkipped ? "completed_with_failures" : "completed",
          details: {
            ...counts,
            reimport: r.reimport,
            totalSteps: r.totalSteps,
            ...(exportSkipped ? { exportSkipped } : {}),
          },
        }),
      );
    } catch (error) {
      await step.do("ledger-run-completed", async () =>
        appendSyncRunEvent(this.env, {
          runId: workflowRunId,
          eventKey: syncRunEventKey(workflowRunId, "run_completed"),
          eventType: "run_completed",
          occurredAt: Date.now(),
          status: "failed",
          details: { error: (error instanceof Error ? error.message : String(error)).slice(0, 180) },
        }),
      );
      throw error;
    }
    // #1500: over the per-invocation request cap every D1 write in this run
    // fails quietly (appendSyncRunEvent returns false), so a run that cannot
    // record its own end must not finish as `complete`: the poll cron's
    // detector (nightlyRunWatch.ts) acts only on an errored/terminated
    // instance with run_started and no run_completed. This covers the case
    // where the ledger step RETURNED false; it is thrown outside the try above
    // so that case does not reach the catch's "failed" ledger step. If the
    // ledger step itself THROWS inside the try, the catch still runs and
    // attempts a second, "failed" ledger-run-completed step before rethrowing.
    if (!ledgerWritten) {
      throw new Error(`run_completed ledger write failed for ${workflowRunId}; the run may have hit the request cap`);
    }
    return result;
  }

  // One (book, resource) export as its own retried step. A failure after the
  // retries never throws out of here: it is recorded and returned as an
  // `error:` result so the run goes on to the next pair.
  //
  // #1450: that failure also raises an `export_step_failed:{book}:{resource}`
  // alert, so a Door43 commit failure shows in the app and not only in logs
  // and snapshots. It clears only when a later step reached Door43 and came
  // back clean: it shipped (no skip reason) or found Door43 already matching
  // (`unchanged`, decided after the commit call). A guard skip, a lock skip
  // or a dry run returns before the Door43 write, so it did not re-measure the
  // failure and leaves the alert up. The alert is about Door43 writes
  // failing, not about which branch they went to, so a branchName override
  // run that reaches Door43 cleanly clears it too. The clear removes only rows
  // written in a whole second before this attempt started: a failure an
  // overlapping run wrote after that, or in that same second (created_at has
  // one-second resolution, so the order is unknown), stays until the next
  // clean run.
  // Both the clear and the write sit inside steps that already exist, so the
  // run spends no extra steps.
  private async runExportStep(
    step: WorkflowStep,
    book: string,
    resource: Resource,
    exportPair: () => Promise<StepResult>,
  ): Promise<StepResult> {
    const stepName = `export-${book}-${resource}`;
    const failSource = `export_step_failed:${book}:${resource}`;
    try {
      return await step.do(
        stepName,
        { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" } },
        async () => {
          // system_alerts.created_at is unixepoch() seconds.
          const startedAt = Math.floor(Date.now() / 1000);
          const result = await exportPair();
          const reachedDoor43 = result.dcsSkippedReason == null || result.dcsSkippedReason === "unchanged";
          if (reachedDoor43) await this.endStepFailureEpisode(failSource, startedAt);
          return result;
        },
      );
    } catch (e) {
      // A single (book, resource) failure — most commonly a corrupt/dangling
      // DCS branch ref that ensureBranchVisible can't heal — must not abort
      // the whole instance and starve every other book (the resource-major
      // loop means one bad branch on the first book would otherwise block
      // all later books AND all later resources). Log, record the failure as
      // a snapshot for observability, and continue. Same isolation shape as
      // the pre-export reimport loop above.
      const reason = e instanceof Error ? e.message : String(e);
      console.error("export step failed", { book, resource, error: reason });
      try {
        await step.do(`${stepName}-record-fail`, async () => {
          // writeAlert never throws, so it goes first: a snapshot failure
          // must not cost the alert.
          await this.recordStepFailureAlert(book, resource, reason);
          return this.recordSnapshot(book, resource, null, null, 0, `error:${reason.slice(0, 180)}`);
        });
      } catch {
        /* recording the failure is best-effort; never let it abort the run */
      }
      return {
        book,
        resource,
        rowCount: 0,
        bytes: 0,
        r2Key: null,
        branch: null,
        dcsCommitSha: null,
        dcsChanged: false,
        dcsSkippedReason: `error:${reason.slice(0, 180)}`,
        prNumber: null,
        prReason: null,
      };
    }
  }

  private ledgerCounts(results: StepResult[]) {
    let successCount = 0;
    let skipCount = 0;
    let failureCount = 0;
    for (const result of results) {
      if ((result.dcsSkippedReason ?? "").startsWith("error:")) failureCount++;
      else if (result.dcsSkippedReason) skipCount++;
      else successCount++;
    }
    return { itemCount: results.length, successCount, skipCount, failureCount };
  }

  private async recordLedgerItem(
    step: WorkflowStep,
    stepName: string,
    runId: string,
    occurredAt: number,
    result: StepResult,
    status?: "success" | "skip" | "failure",
  ) {
    const itemStatus = status ?? ((result.dcsSkippedReason ?? "").startsWith("error:")
      ? "failure"
      : result.dcsSkippedReason
        ? "skip"
        : "success");
    await step.do(`ledger-${stepName}-terminal`, async () =>
      appendSyncRunEvent(this.env, {
        runId,
        eventKey: syncRunEventKey(runId, "item_terminal", result.book, result.resource),
        eventType: "item_terminal",
        occurredAt,
        status: itemStatus,
        book: result.book,
        resource: result.resource,
        details: {
          rowCount: result.rowCount,
          bytes: result.bytes,
          dcsChanged: result.dcsChanged,
          dcsSkippedReason: result.dcsSkippedReason,
          branch: result.branch,
          dcsCommitSha: result.dcsCommitSha,
          prNumber: result.prNumber,
          prReason: result.prReason,
        },
      }),
    );
  }

  private async runCore(
    event: WorkflowEvent<ExportParams>,
    step: WorkflowStep,
    instanceId: string,
    alertObservedAt: number,
    workflowRunId: string,
  ): Promise<{
    instanceId: string;
    totalSteps: number;
    results: StepResult[];
    reimport: ReimportSummary;
    exportSkipped?: string | null;
  }> {
    const rawParams = event.payload ?? {};
    const params = rawParams.exportOnly === true ? exportOnlyParams(rawParams) : rawParams;

    // 1. Resolve the books list.
    const books = await step.do("list-books", async () => {
      const stmt = params.book
        ? this.env.DB.prepare(`SELECT book FROM book_imports WHERE book = ?1 ORDER BY book`).bind(params.book)
        : this.env.DB.prepare(`SELECT book FROM book_imports ORDER BY book`);
      const rs = await stmt.all<{ book: string }>();
      return rs.results.map((r) => r.book);
    });

    const resources: Resource[] = params.resource && isResource(params.resource)
      ? [params.resource]
      : ALL_RESOURCES;

    const dcsAllowed = !params.dryDcs && !!this.env.DCS_SERVICE_TOKEN;

    // Shrink-guard override, deliberately narrow: only a run that names ONE book
    // and ONE resource can carry it. Every cron path omits both, so the nightly
    // keeps the guard no matter what params get passed. Both counts are the
    // RESOLVED lists (not the raw params) so an unrecognized book or resource —
    // which widens to every book / ALL_RESOURCES above — fails safe.
    const shrinkOverride = shrinkOverrideAllowed(params, books.length, resources.length);
    if (params.allowShrink === true && !shrinkOverride) {
      console.log("export: allowShrink ignored — requires an explicit single book + resource");
    }

    // FIX H: same narrow gating for the systemic-merge-refusal override —
    // only a run naming exactly one book and one resource may bypass it, and
    // only for that named resource (mergeRefusalOverrideAllowed checks
    // params.resource itself, not just the count).
    const mergeRefusalOverride = params.resource
      ? mergeRefusalOverrideAllowed(params, books.length, resources.length, params.resource)
      : false;
    if (params.allowMergeRefusal === true && !mergeRefusalOverride) {
      console.log("export: allowMergeRefusal ignored — requires an explicit single book + resource");
    }
    // Issue #473 option A: same narrow gating for the id-blocked watermark
    // override — only a run naming exactly one book and one resource may
    // bypass it, and only for that named resource.
    const idBlockedOverride = params.resource
      ? idBlockedOverrideAllowed(params, books.length, resources.length, params.resource)
      : false;
    if (params.allowIdBlocked === true && !idBlockedOverride) {
      console.log("export: allowIdBlocked ignored — requires an explicit single book + resource");
    }
    // Issue #639: same narrow gating for the stale-base gate override — only a
    // run naming exactly one book and one resource may bypass it, and only for
    // that named resource.
    const staleBaseOverride = params.resource
      ? staleBaseOverrideAllowed(params, books.length, resources.length, params.resource)
      : false;
    if (params.allowStaleBase === true && !staleBaseOverride) {
      console.log("export: allowStaleBase ignored — requires an explicit single book + resource");
    }
    // Book-lock override, same narrow shape as shrinkOverride above: only a run
    // naming exactly ONE book and ONE resource can carry it, so every cron path
    // (which omits both) keeps the lock gate no matter what params get passed.
    const lockOverride = lockOverrideAllowed(params, books.length, resources.length);
    if (params.allowLocked === true && !lockOverride) {
      console.log("export: allowLocked ignored — requires an explicit single book + resource");
    }
    // Branch-name override, same narrow shape again. Resolved to a string (not a
    // boolean) so the single call site below can stay a plain `?? generated`.
    const branchOverride = branchOverrideAllowed(params, books.length, resources.length)
      ? (params.branchName as string)
      : null;
    if (params.branchName !== undefined && branchOverride === null) {
      console.log(
        "export: branchName ignored — requires an explicit single book + resource, " +
          "and a git-ref-safe name that does not contain '-be-'",
      );
    }

    // 1b. Sync D1 from current master before rendering. Pulls out-of-band master
    //     edits (other tooling, manual USFM cleanup, the bp-assistant bot) into
    //     D1's *pristine* rows so the export doesn't silently revert them on the
    //     branch; translator-edited rows are skipped by the reimport's pristine
    //     predicate (see bookReimport.ts). Without this, Part 2's reset-onto-
    //     master would make the export look like it's reverting master's edits.
    //
    //     One step.do per book (retries that book alone on a flaky DCS fetch),
    //     wrapped in try/catch so a single book's failure can't abort the whole
    //     export instance — same shape as the post-export reimport loop. Gated
    //     on dcsAllowed: a dry run / no-token run shouldn't mutate D1.
    // Per-book reimport outcomes, surfaced in the run's terminal ledger (#827
    // review): a reimport-only (08:00 self-heal) run whose per-book syncs fail
    // is caught below and never reaches the export results, so without this the
    // ledger would report a clean "completed" and the dashboard's Items/Failed
    // columns (derived from item_terminal events) would show 0/0.
    const reimportOutcomes: Array<{ book: string; status: "success" | "skip" | "failure" }> = [];
    // Issue #1503: an exportOnly re-send skips this whole block, the stale
    // review-flag sweep included (it walks Door43 too).
    if (!params.exportOnly && (dcsAllowed || params.reimportOnly)) {
      // Scope the reimport to `resources` when the caller named specific ones
      // (the admin "Pull from Door43" control), else fall back to the
      // export/render step's singular `resource`, else every resource. Filter
      // through isResource so a bad string can't widen the set — mirroring
      // the resource-resolution hazard above (unrecognized entries there
      // silently widen to ALL_RESOURCES), an explicit `resources` request
      // that filters down to nothing stays empty rather than falling back to
      // everything.
      const reimportResources: Resource[] = params.resources?.length
        ? params.resources.filter(isResource)
        : params.resource && isResource(params.resource)
          ? [params.resource]
          : [...REIMPORT_RESOURCES];
      for (const book of books) {
        try {
          // Chunked + SHA-gated + diff-aware reimport — steps through chapters so
          // a large book can't blow the 10-min step limit, and skips files whose
          // DCS commit SHA is unchanged. See bookReimport.ts:runChunkedReimport.
          const res = await runChunkedReimport(this.env, step, book, instanceId, reimportResources, {
            mergeRefusalOverrideResource: mergeRefusalOverride ? (params.resource as Resource) : undefined,
            idBlockedOverrideResource: idBlockedOverride ? (params.resource as Resource) : undefined,
            staleBaseOverrideResource: staleBaseOverride ? (params.resource as Resource) : undefined,
            // Issue #1006 review: this run's export will push the locked book
            // (exportOne's allowLocked branch) only when the override holds and
            // the run really exports, so only then is the no-base alert told
            // the export does not skip it.
            lockOverrideResource:
              lockOverride && dcsAllowed && !params.reimportOnly ? (params.resource as Resource) : undefined,
            userId: params.userId ?? null,
          });
          // runChunkedReimport resolves normally in three distinct outcomes and
          // the ledger must tell them apart (#833 review) — see
          // classifyReimportOutcome (reimportSyncGate.ts) for the split. Fed
          // res.perResource, NEVER res.totals: a PR review on #836's first
          // version caught that classifying from the book-level SUM breaks
          // isSystemicMergeRefusal's per-resource threshold check (and hides
          // which resource an override applies to) — see that function's doc.
          const status = classifyReimportOutcome(
            res.perResource,
            mergeRefusalOverride ? params.resource : undefined,
            idBlockedOverride ? params.resource : undefined,
          );
          reimportOutcomes.push({ book, status });
        } catch (e) {
          // Lock contention / transient DCS failure / Cloudflare subrequest cap:
          // this book's D1 is now possibly stale relative to master. The
          // freshness gate in exportOne (masterSha vs watermark) refuses to
          // commit a stale render, so a failed sync no longer reverts master —
          // it just skips this book's export until a later sync succeeds. Alert
          // so the failure is visible rather than silently swallowed.
          reimportOutcomes.push({ book, status: "failure" });
          const msg = e instanceof Error ? e.message : String(e);
          console.error("export pre-reimport failed", { book, error: msg });
          try {
            // Short retries (10 seconds a book at most): the engine default
            // backs off for minutes, and one bad night can fail many books.
            await step.do(
              `reimport-fail-alert-${book}`,
              { retries: { limit: 2, delay: "5 seconds", backoff: "constant" } },
              async () => this.recordSyncFailureAlert(book, msg),
            );
          } catch (alertErr) {
            // Alert is best-effort; never let it abort the export run.
            console.error("export sync-failure alert lost", {
              book,
              error: alertErr instanceof Error ? alertErr.message : String(alertErr),
            });
          }
        }
      }

      // 1b-ii. Retire stale merge_no_base flags on books this run never walked
      //        (#683). The per-book work above only reaches #665's auto-clear
      //        for a (book, resource) whose master file moved, so a book that
      //        stops changing keeps showing translators an "Unmerged Door43
      //        edit — verify" warning the system itself can measure false — 12
      //        of them in prod on 2026-09-01, on AMO and ECC. This sweep asks
      //        "which books still carry a flag" instead of "which did we sync";
      //        see sweepStaleMergeNoBase for the budget cap and why it does NOT
      //        subtract the run's own book list.
      //
      //        Its own step.do, at the same altitude as "locked-books" below:
      //        one retryable unit, and once per run rather than per book. (Its
      //        cost is small — a handful of D1 reads and at most
      //        ~60 Gitea fetches. A step.do does not get a fresh subrequest
      //        budget: one run shares one budget across all its steps, #1500;
      //        STATE.md nightly-sync-subrequest-cap.)
      //
      //        TWO GATES beyond the enclosing one, both narrowing:
      //
      //        `!params.dryDcs` — the enclosing `dcsAllowed || reimportOnly`
      //        lets a dryDcs + reimportOnly run through, and dryDcs means "do
      //        not touch Door43 or push anything live". The sweep both walks
      //        Door43 and writes D1, so it must not run there (Codex F6).
      //
      //        FULL NIGHTLY ONLY — no `book`, no `resource`, no `resources`.
      //        The sweep's whole point is to reach pairs the run did NOT visit,
      //        so under a scoped admin run ("Pull from Door43" for one book) it
      //        would clear flags on up to ten unrelated pairs the operator
      //        never asked about (Codex F7). Both crons (05:30 export, 08:00
      //        self-heal) are unscoped and so both sweep; with the CAP-per-day
      //        rotation stride they land on the same day's slice, and the memo
      //        makes the second pass cheap — waste, not harm.
      //
      //        try/catch because a warning that failed to clear is not a reason
      //        to abandon the export that follows.
      const sweepScopeIsFullNightly = !params.book && !params.resource && !params.resources?.length;
      if (!params.dryDcs && sweepScopeIsFullNightly) {
        try {
          await step.do("sweep-stale-review-flags", async () => {
            const noBase = await sweepStaleMergeNoBase(this.env);
            // Same gates, same step: `merge_kept` is a retired flag kind, and
            // every standing one was minted on the measurement that retired it
            // (see retireMergeKeptFlags). D1-only — no Door43 walk.
            const kept = await retireMergeKeptFlags(this.env);
            // Issue #749, the VERSE analogue of the line above: 'keep_ai_master'
            // verse_merge_conflicts rows rest on the same complete no-human
            // lineage and are no longer recorded, so the standing ones are pure
            // banner backlog. Same gates, same step, also D1-only — no Door43
            // walk. It swallows its own failure (returning 0) so a banner row
            // that would not come down cannot cost the export its sweep step.
            const keptVerses = await retireVerseKeptAiMasterFlags(this.env);
            return { noBase, kept, keptVerses };
          });
        } catch (e) {
          console.error("export stale review-flag sweep failed", {
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
    }

    // Self-heal mode (08:00 REIMPORT_CRON): D1 is now synced from DCS; there's
    // nothing to render or commit, so stop before the export steps below.
    if (params.reimportOnly) {
      // A reimport-only self-heal renders no export items, so record one terminal
      // item per book — the dashboard's Items/Failed columns are summed from
      // item_terminal events (admin.ts /sync-runs), and without these a failed
      // self-heal would show 0/0. Per book (not per (book, resource)) keeps a
      // full ~66-book self-heal well under the subrequest budget. Best-effort,
      // like every other ledger write.
      for (const o of reimportOutcomes) {
        try {
          await step.do(`ledger-reimport-${o.book}-terminal`, async () =>
            appendSyncRunEvent(this.env, {
              runId: workflowRunId,
              eventKey: syncRunEventKey(workflowRunId, "item_terminal", o.book),
              eventType: "item_terminal",
              occurredAt: Date.now(),
              status: o.status,
              book: o.book,
              details: { reimportOnly: true },
            }),
          );
        } catch (e) {
          console.error("ledger reimport item record failed", {
            book: o.book,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
      return {
        instanceId,
        totalSteps: 0,
        results: [],
        reimport: summarizeReimport(reimportOutcomes),
      };
    }

    // 1c. Resolve which books are currently locked (published, or explicitly
    //     frozen via book_locks), once per run, in one batched query — not one
    //     query per (book, resource), which would blow the subrequest budget.
    //     Step results are JSON-serialized: a Set would round-trip as `{}`, so
    //     this returns a plain sorted array and is converted back to a Set
    //     below, outside the step.
    //
    //     Issue #1500: if this step fails after its retries (on 2026-12-01 it
    //     hit the per-invocation request cap), the run cannot know which books
    //     are locked. Treating the set as empty would export published books;
    //     treating every book as locked would dress the failure up as ordinary
    //     lock skips. So the whole export phase (section 2, validators
    //     included) is skipped, the run goes on to its end, and run_completed
    //     carries `exportSkipped` with a non-clean status.
    let lockedBooks: Set<string>;
    let exportSkipped: string | null = null;
    try {
      const lockedBooksArr = await step.do("locked-books", async () => {
        const locked = await lockedBooksIn(this.env, books);
        return [...locked].sort();
      });
      lockedBooks = new Set(lockedBooksArr);
      // The lock set was read this run, so a banner a past run raised for
      // failing to read it is stale. Its own best-effort step (not inside
      // locked-books), so a failed clear can never skip the export phase.
      try {
        await step.do("locked-books-alert-clear", async () =>
          this.clearExportAlert("export_locked_books_failed"),
        );
      } catch {
        /* best-effort */
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      exportSkipped = `locked-books failed: ${msg.slice(0, 160)}`;
      // Every book counts as locked, as a second guard should section 2 ever
      // run anyway; the loop below runs over no resources when exportSkipped.
      lockedBooks = new Set(books);
      console.error("export locked-books failed; skipping the export phase", { error: msg });
      try {
        await step.do("locked-books-fail-alert", async () =>
          this.writeAlert(
            "export_locked_books_failed",
            `Benjamin — ${workflowRunId}: could not read which books are locked (${msg.slice(0, 160)}), ` +
              `so no book was exported this run. Edits are safe in the editor; the next run retries.`,
            `${this.env.DCS_BASE_URL}/unfoldingWord`,
          ),
        );
      } catch {
        /* best-effort, like the other failure alerts */
      }
    }

    // 1d. Non-blocking published-release drift detector. Compares DCS's live
    // "latest stable release" listing across all five resource repos against
    // the hardcoded PUBLISHED_BOOKS snapshot the lock gate actually reads (see
    // publishedGuard.ts's header). Deliberately NEVER touches the gate itself —
    // this step only raises/clears an alert so a new unfoldingWord release
    // becomes a reviewed human event (bump PUBLISHED_BOOKS + PUBLISHED_RELEASE_TAG)
    // rather than a silent change in which books export. Gated on dcsAllowed
    // (no service token → no point hitting DCS) and wrapped in try/catch both
    // here and inside the step body, since a step that exhausts its retries
    // fails the whole Workflow instance — this check must never do that.
    if (dcsAllowed) {
      try {
        await step.do("published-drift-check", async () => this.checkPublishedDrift());
      } catch (e) {
        console.error("export published-drift-check failed", { error: e instanceof Error ? e.message : String(e) });
      }
    }

    // 2. One step per (book, resource). step.do persists, so a single flaky
    //    step retries without re-rendering the entire run.
    //
    //    Resource-major ordering: finish all books for one resource, then
    //    run the post-export validator (if one is configured) before moving
    //    on. Without this, a transient failure on TQ/TWL/ULT/UST would block
    //    TN validation from ever firing even after TN successfully pushed.
    const results: StepResult[] = [];
    for (const resource of exportSkipped ? [] : resources) {
      for (const book of books) {
        const stepName = `export-${book}-${resource}`;
        const itemResult = await this.runExportStep(step, book, resource, () =>
          this.exportOne(
            book,
            resource,
            instanceId,
            dcsAllowed,
            shrinkOverride,
            lockedBooks,
            lockOverride,
            branchOverride,
            alertObservedAt,
            params.exportOnly === true,
          ),
        );
        results.push(itemResult);
        // Ledger item_terminal is recorded OUTSIDE the export try/catch above:
        // a telemetry failure here must not re-enter the catch (which would
        // fabricate a second, error-flagged result for an export that actually
        // succeeded) nor abort the run. Best-effort, like every other ledger
        // call. recordLedgerItem derives success/skip/failure from the result.
        try {
          await this.recordLedgerItem(step, stepName, workflowRunId, Date.now(), itemResult);
        } catch (e) {
          console.error("export ledger item record failed", {
            book,
            resource,
            error: e instanceof Error ? e.message : String(e),
          });
        }
        // Issue #1127 (decision B): a lock/push whose commit reached Door43
        // adds one sentence to the book's locked verse-merge alert. A skipped
        // or failed step changes nothing (lockedPushLanded). Its own step, after
        // this run's reimport raised; best-effort, never fails the run.
        const landed = lockedPushLanded(itemResult, {
          allowLocked: lockOverride,
          bookLocked: lockedBooks.has(book),
          branchOverride,
          observedAt: alertObservedAt,
        });
        if (landed) {
          try {
            // The note's observation token, persisted in its own step the way
            // runChunkedReimport persists its own: a replay returns the same
            // value, and it is taken after this run's reimport raised (so it
            // is not dropped as older than that raise). A run that starts
            // later takes a later token. One narrow race remains: a nightly
            // reimport of the same book that took its token before this step
            // and raises after it has that raise dropped as older.
            const noteObservedAt = await step.do(`${stepName}-lock-push-observed`, async () => Date.now());
            await step.do(`${stepName}-lock-push-alert`, async () => {
              await noteLockedPushOnVerseMergeAlert(this.env, book, resource, landed, noteObservedAt);
              return landed;
            });
          } catch (e) {
            console.error("export lock-push alert note failed", {
              book,
              resource,
              error: e instanceof Error ? e.message : String(e),
            });
          }
        }
      }
      // Post-export validate-and-merge is opt-in via params.validateAndMerge.
      // The nightly cron sets it true; manual /api/exports/run defaults to
      // false so a one-off "render and push my single book" test doesn't
      // also kick off the auto-merge workflow on DCS.
      const validatorCfg = VALIDATORS.find((v) => v.resource === resource);
      if (validatorCfg && params.validateAndMerge === true) {
        await runPostExport(this.env, step, validatorCfg, dcsAllowed);
      }
    }

    // 3. Best-effort escalation of integrity issues the export can't auto-fix.
    //    Footnote (\f/\f*) imbalance is real data corruption a translator must
    //    resolve; surface it as an admin banner. Human-decision content issues
    //    (square brackets, Alternate-translation labels) are NOT nagged here —
    //    they're surfaced in-app via the per-book lint indicator
    //    (GET /api/books/:book/lint). Never aborts the run.
    try {
      await step.do("lint-escalate", async () => this.escalateIntegrityIssues(books));
    } catch (e) {
      console.error("export lint-escalate failed", { error: e instanceof Error ? e.message : String(e) });
    }

    return {
      instanceId,
      totalSteps: results.length,
      results,
      reimport: summarizeReimport(reimportOutcomes),
      exportSkipped,
    };
  }

  // Lint each book's rendered scripture for footnote imbalance and raise/clear an
  // admin banner accordingly. Per-book source so a fixed book's alert clears on
  // the next run. Returns a small summary for step observability.
  private async escalateIntegrityIssues(books: string[]): Promise<{ flagged: string[] }> {
    const flagged: string[] = [];
    // Raise a per-book admin banner when `offenders` is non-empty, else clear any
    // stale undismissed alert for that source (the issue was fixed). One source
    // per issue category so they raise/clear independently.
    const raiseOrClear = async (source: string, offenders: string[], makeMsg: (n: number, sample: string) => string): Promise<boolean> => {
      if (offenders.length === 0) {
        await this.env.DB.prepare(
          `DELETE FROM system_alerts WHERE username = ?1 AND source = ?2 AND dismissed_at IS NULL`,
        )
          .bind(EXPORT_ALERT_USERNAME, source)
          .run();
        return false;
      }
      const more = offenders.length > 6 ? `, +${offenders.length - 6} more` : "";
      await this.writeAlert(source, makeMsg(offenders.length, offenders.slice(0, 6).join(", ") + more), `${this.env.DCS_BASE_URL}/unfoldingWord`);
      return true;
    };
    for (const book of books) {
      try {
        const footnoteOffenders: string[] = [];
        const gluedOffenders: string[] = [];
        for (const bv of ["ULT", "UST"]) {
          const rs = await this.env.DB.prepare(
            `SELECT * FROM verses WHERE book = ?1 AND bible_version = ?2 ORDER BY chapter, verse`,
          )
            .bind(book, bv)
            .all<VerseRow>();
          for (const issue of lintUsfmVerses(rs.results ?? [])) {
            if (issue.bucket !== "escalate") continue;
            if (issue.check === "Glued alignment") gluedOffenders.push(`${bv} ${issue.ref}`);
            else footnoteOffenders.push(`${bv} ${issue.ref}`);
          }
        }
        const f = await raiseOrClear(
          `export_lint:${book}`,
          footnoteOffenders,
          (n, s) => `Benjamin — ${book}: ${n} footnote integrity issue(s) the export can't auto-fix (${s}). Fix the \\f/\\f* pairing in these verses.`,
        );
        const g = await raiseOrClear(
          `export_glued:${book}`,
          gluedOffenders,
          (n, s) => `Benjamin — ${book}: ${n} alignment milestone(s) with maqqef/minus-glued source words (${s}). An AI run glued two OL words into one token; open the verse in the aligner (it re-anchors off the UHB) and save, or run the backfill.`,
        );
        if (f || g) flagged.push(book);
      } catch (e) {
        console.error("escalateIntegrityIssues book failed", { book, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return { flagged };
  }

  private async exportOne(
    book: string,
    resource: Resource,
    instanceId: string,
    dcsAllowed: boolean,
    allowShrink: boolean,
    lockedBooks: Set<string>,
    allowLocked: boolean,
    branchOverride: string | null = null,
    alertObservedAt = Date.now(),
    exportOnly = false,
  ): Promise<StepResult> {
    // Clear any undismissed banner the removed blank-field HOLD gate left behind
    // (see the long note further down for why that gate is gone). Its text says
    // this export was BLOCKED and tells the operator to fix the rows and
    // re-export, which is no longer true and would mislead about why a book is
    // or is not on master.
    //
    // Deliberately FIRST, before every early return below. The books carrying
    // such a banner are exactly the ones withheld for many nights, which makes
    // them the likeliest to bail out early on a stale watermark, the shrink
    // guard, or no_rows — and a purely corrective delete has no dependency on
    // any of those outcomes. Also not gated on `dcsAllowed`: the banner is false
    // now regardless of whether anything pushes tonight.
    //
    // Best-effort, matching writeAlert's doctrine that an alert-write failure
    // must never fail the step. This runs for every tn/tq/twl book on every run,
    // so letting a cosmetic DELETE throw out of exportOne could withhold a book
    // from Door43 — precisely the failure this commit exists to remove.
    if (resource === "tn" || resource === "tq" || resource === "twl") {
      try {
        await this.env.DB.prepare(
          `DELETE FROM system_alerts WHERE username = ?1 AND source = ?2 AND dismissed_at IS NULL`,
        )
          .bind(EXPORT_ALERT_USERNAME, `export_blank:${book}:${resource}`)
          .run();
      } catch (err) {
        console.error(`export_blank banner clear failed for ${book} ${resource}:`, err);
      }
    }

    // Book-lock gate. A locked book (published in PUBLISHED_RELEASE_TAG, or
    // explicitly frozen via book_locks) is withheld from Door43 entirely —
    // this is the export-side half of the app's book-lock feature (bookLock.ts
    // also blocks in-app edits). NOT gated on `dcsAllowed`: below this point,
    // buildResource for a twl book can call applyTwlSortOrderUpdates, which
    // writes `twl_rows.sort_order` straight to D1 regardless of whether DCS
    // push is enabled. "Frozen" must mean no D1 write either, not just no
    // Door43 push, so a dry run (dryDcs / no service token) still has to skip
    // a locked book here — it is not true that "a dry run renders to R2 only
    // and can't push anything live," because it can still mutate D1 before it
    // ever gets to the R2/DCS steps. `allowLocked` is the human escape hatch
    // for a deliberate fix to a frozen book, resolved above and already
    // scoped to exactly one named (book, resource).
    if (!allowLocked && lockedBooks.has(book)) {
      // rowCount: 0 here means "never rendered" (we bail before buildResource),
      // NOT "no rows" — the skip reason below carries the actual truth.
      //
      // The reason is derived from the published list rather than from the
      // lock's true `source`, because lockedBooksIn returns a bare Set (one
      // batched query, no per-book source). That makes the reason accurate but
      // not maximally specific: a published book that ALSO has an explicit
      // book_locks row reports `published`, since it genuinely is published.
      // Only the unpublished case is unambiguous, and it is reported exactly.
      const reason = isPublishedBook(book)
        ? `book_locked:published:${PUBLISHED_RELEASE_TAG}`
        : "book_locked:explicit";
      await this.recordLockedSkipSnapshot(book, resource, reason);
      return {
        book,
        resource,
        rowCount: 0,
        bytes: 0,
        r2Key: null,
        branch: null,
        dcsCommitSha: null,
        dcsChanged: false,
        dcsSkippedReason: reason,
        prNumber: null,
        prReason: null,
      };
    }
    if (allowLocked && lockedBooks.has(book)) {
      // A human explicitly cleared the lock guard for this exact (book,
      // resource) — durable record of the bypass, mirroring the shrink-guard
      // override alert above (writeAlert, severity "info": a notice, not a
      // problem).
      //
      // Deliberately NOT gated on `dcsAllowed`: a dry run (dryDcs / no service
      // token) still reaches applyTwlSortOrderUpdates below when the book is a
      // twl, which mutates D1 for a frozen book with nothing reaching Door43 —
      // the one bypass path that used to leave no trace at all (issue #587).
      // The message says whether anything actually pushed, so a dry-run
      // bypass and a live one are distinguishable in the audit trail.
      //
      // kind 'record' (issue #1363): the bypass is something a human chose
      // and that happened as expected — nothing left to decide — so it goes
      // to the admin activity log (GET /api/admin/sync-activity), not the
      // personal sync-warnings badge (GET /api/alerts/me). As 'review', every
      // Lock & push put five info rows (one per resource) in the badge. The
      // separate "locked push landed on Door43" note (issue #1127,
      // lockedPushLanded) stays a review alert, since it fires only when a
      // commit actually reached Door43.
      //
      // The message carries instanceId so each bypass leaves its own row and
      // names its run (issue #514). The event key makes a retried step.do
      // replay of the same run idempotent (INSERT OR IGNORE against the
      // record event_key unique index), since a record row, unlike a review
      // row, is appended rather than replaced.
      await this.writeAlert(
        `export_lock_override:${book}:${resource}`,
        `${book} ${resource.toUpperCase()}: book-lock guard bypassed by explicit request — ` +
          `a human cleared the lock so this export could proceed (${instanceId})` +
          (dcsAllowed ? "." : " (dry run — no Door43 push, but D1 may still have been written)."),
        `${this.env.DCS_BASE_URL}/unfoldingWord`,
        "info",
        "record",
        `${instanceId}:export_lock_override:${book}:${resource}`,
      );
    }

    const built = await this.buildResource(book, resource);

    if (built.content === "") {
      await this.recordSnapshot(book, resource, null, null, built.rowCount, "no_rows");
      return {
        book,
        resource,
        rowCount: built.rowCount,
        bytes: 0,
        r2Key: null,
        branch: null,
        dcsCommitSha: null,
        dcsChanged: false,
        dcsSkippedReason: "no_rows",
        prNumber: null,
        prReason: null,
      };
    }

    // Apply TWL sort order updates computed during export. Persist the sequence
    // so future operations use the optimal ordering from the ULT alignment.
    // Gated on dcsAllowed: `built.content` above is already rendered from the
    // computed order regardless of whether we persist it, so a dry run's
    // output is unaffected by skipping this — but writing it to D1 anyway
    // would mutate a frozen/locked book's stored order with nothing reaching
    // Door43 to review, and (dry run or not) nothing else in this run reads
    // sort_order back from D1 after this point. See issue #587.
    if (built.sortOrderUpdates.length > 0) {
      if (dcsAllowed) {
        await this.applyTwlSortOrderUpdates(book, built.sortOrderUpdates);
      } else {
        console.log(
          `export: dry run — discarding ${built.sortOrderUpdates.length} twl sort_order update(s) for ${book} (not written to D1)`,
        );
      }
    }

    // Book-specific branch named for this resource's human contributors, unless
    // the operator named one explicitly (a published-book fix a maintainer must
    // merge by hand — see branchOverrideAllowed in export.ts).
    const contributors = await this.contributorsFor(book, resource);
    const branch = branchOverride ?? buildExportBranch(book, contributors);
    // Derived from the contributor list itself, NOT by string-matching the
    // branch name — a real DCS user named "mechanical" would make that
    // unreliable (see export.ts's comment above MECHANICAL_CONTRIBUTOR).
    const mechanical = contributors.length === 0;

    // R2 is the local-only backup. Writing here first means a failed DCS
    // commit still leaves a recoverable artifact.
    const target = RESOURCE_TARGETS[resource];
    const filename = target.path(book);
    const r2Key = `exports/${instanceId}/${book}/${resource}/${filename}`;
    await this.env.BLOBS.put(r2Key, built.content, {
      httpMetadata: { contentType: filename.endsWith(".usfm") ? "text/plain" : "text/tab-separated-values" },
    });

    let dcsCommitSha: string | null = null;
    let dcsChanged = false;
    let dcsSkippedReason: string | null = null;
    let prNumber: number | null = null;
    let prReason: string | null = null;
    let prError: string | null = null;

    // Freshness gate — the single guard against clobbering master. The export
    // renders from D1; if master moved past what D1 last synced (the
    // book_resource_syncs watermark), committing this render would REVERT
    // master's out-of-band edits (the exact LAM 2:17 regression: a gatewayEdit
    // alignment landed on master, the pre-export sync failed on the Cloudflare
    // subrequest cap, and the export silently reverted it). So unless we can
    // POSITIVELY confirm master == watermark, skip the commit and alert. Fail
    // CLOSED on uncertainty (can't fetch master SHA) — a one-night skip beats a
    // silent revert. A fresh book with no watermark has nothing to clobber.
    // Only meaningful when we'd actually commit (dcsAllowed); a dry run renders
    // to R2 only and can't clobber anything.
    // Captured before the gate asks Door43: bounds clearStaleSkipAlert below to
    // rows written before this check began (system_alerts.created_at is
    // unixepoch() seconds).
    const gateStartedAt = Math.floor(Date.now() / 1000);
    const fresh = dcsAllowed ? await this.checkMasterFreshness(book, resource) : { ok: true as const, detail: "dry", masterSha: null, watermark: null, headIsOurExport: false };
    // Issue #1503: a re-send skipped the sync, so a pair that has never been
    // synced has nothing proving D1 holds what Door43 has. Refused here; the
    // gate itself (and the nightly's pass for a fresh book) is unchanged.
    const resendNoWatermark = exportOnly && fresh.ok && fresh.detail === "no_watermark";
    if (!fresh.ok || resendNoWatermark) {
      // Issue #1503: a re-send's skip raises no per-book stale alert. The next
      // nightly syncs and exports the pair, and the run ledger records the
      // skip (recordLedgerItem, from dcsSkippedReason below).
      if (!exportOnly) {
        await this.recordStaleSkipAlert(book, resource, fresh.detail, fresh.masterSha, fresh.watermark, instanceId);
      }
      const reason = resendNoWatermark ? "resend_refused:no_watermark" : `stale_master:${fresh.detail}`;
      await this.recordSnapshot(book, resource, null, null, built.rowCount, reason);
      return {
        book,
        resource,
        rowCount: built.rowCount,
        bytes: built.content.length,
        r2Key,
        branch: null,
        dcsCommitSha: null,
        dcsChanged: false,
        dcsSkippedReason: reason,
        prNumber: null,
        prReason: null,
      };
    }
    // Only a measured pass clears: a dry run's `ok` above is synthetic.
    if (dcsAllowed) await this.clearStaleSkipAlert(book, resource, gateStartedAt);

    // Shrink guard — refuse to commit a TSV render that would delete a large
    // fraction of master's rows (truncation backstop; see exportTsvShrinkRefused).
    // Only when we'd actually commit (dcsAllowed) and only for TSV resources,
    // whose row==line model makes the count exact. This is what would have
    // stopped the twl_PSA clobber (4880 rows shipped over master's 7776).
    //
    // The count is taken on what would ship (#1424): when the keep-master
    // plan below leaves out rows Door43 deleted, those rows are not on master,
    // so counting them would hide as many master rows the render lacks. The
    // plan is computed first (it only reads) and applied further down; when
    // it refuses or drops nothing, the count is on the render as before.
    let tsvMasterContentForRevertReport: string | null = null;
    let tsvMasterVerified = false;
    let keepMaster: Awaited<ReturnType<ExportWorkflow["masterMovedGuard"]>> | null = null;
    // The d1-render marker this attempt wrote, put again with committedids
    // once commitToDcs returns (#1455).
    let tsvMarker: { body: string; meta: Record<string, string> } | null = null;
    let shrinkRows = built.rowCount;
    if (dcsAllowed && (resource === "tn" || resource === "tq" || resource === "twl")) {
      const master = await this.fetchTsvMaster(book, resource, fresh.masterSha);
      tsvMasterContentForRevertReport = master?.text ?? null;
      tsvMasterVerified = master?.verified === true;
      // #1495: ship each verse in Door43's note order unless a person
      // reordered it in-app, before any guard below reads the render. The
      // R2 copy at r2Key must hold the bytes that ship, so it is rewritten.
      // An unverified (possibly short) master read is used too: it can only
      // move lines, never change or drop one, and rows it lacks stay after
      // the row they follow in D1, so a short file means less reordering.
      if ((resource === "tn" || resource === "tq") && tsvMasterContentForRevertReport != null) {
        const reordered = await this.keepMasterNoteOrder(book, resource, built.content, tsvMasterContentForRevertReport);
        if (reordered != null) {
          built.content = reordered;
          await this.env.BLOBS.put(r2Key, built.content, {
            httpMetadata: { contentType: "text/tab-separated-values" },
          });
        }
      }
      let shrinkContent = built.content;
      if (tsvMasterContentForRevertReport != null) {
        keepMaster = await this.masterMovedGuard(
          book,
          resource,
          built.content,
          tsvMasterContentForRevertReport,
          r2Key,
          tsvMasterVerified,
        );
        if (keepMaster.measured && !masterMovedGuardRefuses(keepMaster.plan) && keepMaster.plan.dropped.length > 0) {
          shrinkContent = keepMaster.plan.content;
          shrinkRows = built.rowCount - keepMaster.plan.dropped.length;
        }
      }
      const guard = await this.checkTsvShrink(book, resource, shrinkRows, shrinkContent, master);
      if (!guard.ok && allowShrink && guard.detail.startsWith("shrink_")) {
        // Explicit human override for a verified-intentional deletion. Scoped to
        // a real shrink only — "master_unreadable" still fails closed, since an
        // unverifiable master is exactly the case the override can't speak to.
        // Same reasoning excludes "render_ids_unreadable" / "render_inconsistent_*"
        // (FIX 1/2): those mean OUR OWN render disagrees with itself, which a
        // human's "yes, delete those rows" override cannot possibly authorize —
        // so neither detail carries the `shrink_` prefix this gate checks for.
        console.log(
          `export: shrink guard OVERRIDDEN for ${book} ${resource} (${guard.detail}) by explicit allowShrink`,
        );
        // Clear the stale BLOCKED banner for this (book, resource) first. It is a
        // different alert source than the override notice below, so writeAlert's
        // same-source replace would leave it standing — and its text tells the
        // operator to "Re-sync from master, verify the row count, then
        // re-export", which for an intentional deletion would RESURRECT every
        // deleted row. Leaving a banner up that recommends the one destructive
        // wrong move is worse than leaving no banner. Mirrors the raise/clear
        // idiom in escalateIntegrityIssues.
        await this.env.DB.prepare(
          `DELETE FROM system_alerts WHERE username = ?1 AND source = ?2 AND dismissed_at IS NULL`,
        )
          .bind(EXPORT_ALERT_USERNAME, `export_shrink:${book}:${resource}`)
          .run();
        // Durable record of the bypass. A console.log lives only as long as a
        // `wrangler tail` session, and the whole point of the override is that a
        // human authorized a destructive push — that decision needs to outlive
        // the terminal it was typed in. severity "info": this is a notice, not a
        // problem, so it must not read as a failure in the alert banner.
        //
        // Worded for what is true HERE: the guard was cleared. The export can
        // still be stopped further down by the alignment-shrink backstop, USFM
        // validation, or a failed DCS commit, so this must not claim the push
        // happened — a durable record that lies about a destructive action is
        // worse than none.
        await this.writeAlert(
          `export_shrink_override:${book}:${resource}`,
          `${book} ${resource.toUpperCase()}: shrink guard bypassed by explicit request ` +
            `(${guard.detail}) — a render of ${shrinkRows} rows was allowed past master's ` +
            `${guard.masterRows ?? "?"}. A human confirmed the deletion was intentional. ` +
            `Check the export snapshot for whether the push itself then succeeded.`,
          `${this.env.DCS_BASE_URL}/unfoldingWord`,
          "info",
        );
      } else if (guard.ok && guard.detail.startsWith("shrink_")) {
        // Auto-credit path: checkTsvShrink's own unexplained===0 case ships
        // without any human in the loop (every missing row traced to a human
        // deletion tombstone in D1 — the 1CH TQ shape). Two gaps that mirror
        // the allowShrink branch above, both left open before this fix:
        //
        // Defect 2: neither branch of this if/else-if ran for this outcome
        // (guard.ok was true, so the `!guard.ok` arm never fired), which meant
        // a night that had previously BLOCKED (raising the
        // `export_shrink:{book}:{resource}` banner below) and later
        // auto-credits ships silently while that stale banner stays up
        // forever — its text tells the operator to "Re-sync from master,
        // verify the row count, then re-export", which for the now-shipped
        // deliberate deletion would RESURRECT every one of those rows. Clear
        // it, same as the allowShrink branch clears it for its own case.
        //
        // Defect 3: the allowShrink branch reasons that "a console.log lives
        // only as long as a wrangler tail session … that decision needs to
        // outlive the terminal it was typed in" and writes a durable alert
        // for its (human-authorized) bypass. This path is strictly less
        // supervised — no human authorized anything, a night's rows were
        // deleted on the strength of an automatic count-and-tombstone
        // check — yet it used to get only a console.log. Give it the same
        // durable, non-error (severity "info") record.
        await this.env.DB.prepare(
          `DELETE FROM system_alerts WHERE username = ?1 AND source = ?2 AND dismissed_at IS NULL`,
        )
          .bind(EXPORT_ALERT_USERNAME, `export_shrink:${book}:${resource}`)
          .run();
        // Worded for what is true HERE, same discipline as the allowShrink
        // alert: the guard was cleared. The export can still be stopped
        // further down by the alignment-shrink backstop, USFM validation, or a
        // failed DCS commit, so this must not claim the push happened.
        await this.writeAlert(
          `export_shrink_credited:${book}:${resource}`,
          `${book} ${resource.toUpperCase()}: shrink guard auto-credited ${guard.explained ?? "?"} human ` +
            `deletion(s) in D1 (${guard.detail}) — a render of ${shrinkRows} rows was allowed past ` +
            `master's ${guard.masterRows ?? "?"}, with 0 rows unexplained. No human reviewed this; ` +
            `check the export snapshot for whether the push itself then succeeded.`,
          `${this.env.DCS_BASE_URL}/unfoldingWord`,
          "info",
        );
      } else if (!guard.ok) {
        await this.recordShrinkSkipAlert(book, resource, shrinkRows, guard.masterRows, guard.detail, guard.explained, guard.unexplained);
        const reason = `shrink_guard:${guard.detail}`;
        await this.recordSnapshot(book, resource, null, null, built.rowCount, reason);
        return {
          book,
          resource,
          rowCount: built.rowCount,
          bytes: built.content.length,
          r2Key,
          branch: null,
          dcsCommitSha: null,
          dcsChanged: false,
          dcsSkippedReason: reason,
          prNumber: null,
          prReason: null,
        };
      }
    }

    // Keep-master guard (#1403): a row Bible Editor has not changed since its
    // last push that reached master, but that Door43 changed substantively,
    // ships as master's row instead of reverting it. Such a row that Door43
    // deleted is left out instead of added back (#1415), but only when the
    // master read is verified complete or the last push already left it out
    // (#1424). Too many kept-or-dropped rows (or a
    // row Door43 also moved to another verse) refuses the push. Runs before
    // the hard-reject gate so every later step (that gate, the R2 copy,
    // commitToDcs, recordPushedRender, a conflict rebuild, the revert report)
    // sees the one content that actually ships. Not measured (no proven base,
    // unreadable base or master, unparseable TSV) → ships as before. The plan
    // itself was computed above, before the shrink guard (#1424).
    if (keepMaster != null) {
      const guard = keepMaster;
      if (guard.measured) {
        const { plan } = guard;
        if (masterMovedGuardRefuses(plan)) {
          await this.recordMasterMovedRefusal(book, resource, plan);
          const reason = `master_moved_guard:${plan.kept.length}_kept_${plan.moved.length}_moved_${plan.dropped.length}_dropped`;
          await this.recordSnapshot(book, resource, null, null, built.rowCount, reason);
          return {
            book,
            resource,
            rowCount: built.rowCount,
            bytes: built.content.length,
            r2Key,
            branch: null,
            dcsCommitSha: null,
            dcsChanged: false,
            dcsSkippedReason: reason,
            prNumber: null,
            prReason: null,
          };
        }
        await this.clearExportAlert(`export_master_moved:${book}:${resource}`);
        if (plan.kept.length > 0 || plan.dropped.length > 0) {
          const d1Render = built.content;
          built.content = plan.content;
          // Rows exported = rows that ship; dropped rows (#1415) do not.
          built.rowCount -= plan.dropped.length;
          // D1's own render beside the pushed one, so the next export compares
          // D1 against what D1 was (not against the kept rows we pushed), which
          // keeps the kept rows kept (and the dropped rows dropped, #1415)
          // until D1 itself changes them. Tied to the
          // pushed bytes by sha; basesha/basemode let a step.do retry of
          // this instance reuse this run's verdict. Written FIRST: if the put
          // below then fails, the step retries before anything is recorded.
          // droppedids lets that retry keep this run's drops out even when its
          // own master read is unverified (#1452): by then r2Key holds the
          // retry's raw render, so the pushed bytes cannot be read back here.
          // At most MASTER_MOVED_REFUSE_THRESHOLD ids reach this line.
          const pushedSha = await gitBlobSha(built.content);
          const droppedIds = plan.dropped.map((r) => encodeURIComponent(r.id)).join(",");
          const markerMeta: Record<string, string> = {
            pushedsha: pushedSha,
            basesha: guard.baseBlobSha,
            basemode: guard.mode,
            // Which push the base is, not just its bytes: an overlapping
            // instance can record a push with the same sha (#1455).
            ...(guard.baseR2Key ? { basekey: guard.baseR2Key } : {}),
            ...(droppedIds.length > 0 && droppedIds.length <= MARKER_IDS_CAP ? { droppedids: droppedIds } : {}),
          };
          // committedids: the rows this instance's last successful commit
          // left off the branch (#1455), set only after commitToDcs returns.
          // The branch has not changed yet, so a retry carries the previous
          // marker's list over unchanged, on the same base push only.
          const prev = (await this.env.BLOBS.head(d1RenderKey(r2Key)))?.customMetadata;
          if (prev?.committedids && prev.basesha === markerMeta.basesha && prev.basekey === markerMeta.basekey) {
            markerMeta.committedids = prev.committedids;
          }
          await this.env.BLOBS.put(d1RenderKey(r2Key), d1Render, {
            httpMetadata: { contentType: "text/tab-separated-values" },
            // Lowercase keys: R2 metadata travels as HTTP headers in some paths.
            customMetadata: markerMeta,
          });
          tsvMarker = { body: d1Render, meta: markerMeta };
          // The R2 copy at r2Key must hold the bytes that ship: it is the
          // pushed render the next export and the sync read back by hash.
          await this.env.BLOBS.put(r2Key, built.content, {
            httpMetadata: { contentType: "text/tab-separated-values" },
          });
          console.log(
            `export: kept Door43's version of ${plan.kept.length} and left out ${plan.dropped.length} Door43-deleted ` +
              `${book} ${resource} row(s) Bible Editor had not changed (#1403, #1415)`,
          );
          await this.recordKeptMasterRows(book, resource, plan.kept, plan.dropped);
        } else {
          await this.clearExportAlert(`export_kept_master:${book}:${resource}`);
        }
      }
    }

    // Export-revert report for tn/tq/twl is recorded further down, after
    // commitToDcs actually runs — see the comment there for why. (It used to
    // run right here, right after tsvMasterContentForRevertReport was
    // captured, on the false premise that reaching this line meant the
    // export would ship; the hard-reject guard below and the DCS commit
    // itself can still stop it. tsvMasterContentForRevertReport itself is
    // still captured above, from fetchTsvMaster before the shrink guard —
    // only the recording moved.)

    // There is deliberately NO blank required-field HOLD gate here any more.
    //
    // The `blank_field_guard` gate this replaces held an entire book+resource
    // whenever one row had a blank tn note / tq question-response / twl
    // OrigWords-TWLink, on the stated grounds that "DCS's whole-repo validator
    // rejects blank rows, so this render can't merge". That was asserted in five
    // places and never measured, and it is false. In DCS's live validators, all
    // five blank-field checks are raised at severity="warning":
    // `validate_tn_files.py` "Note column cannot be blank", `validate_tq_files.py`
    // Question/Response, `validate_twl_files.py` OrigWords/TWLink. All three
    // share an ErrorCollector whose `has_failures()` reads "Only hard errors
    // decide the exit code. Warnings are advisory: they are printed and
    // annotated, but must not stop a book from merging", and `emit_results`
    // returns `1 if failed else 0`. `merge-be-pr.yaml` then merges on
    // `workflow_run.conclusion == 'success'`, which follows that exit code.
    // Confirming it end to end: en_tn master carries 19 blank-Note rows right
    // now (2CH 5, ECC 8, JER 6) and its push validation is green.
    //
    // So the gate was blocking every other edit in JER/ECC/2CH from reaching
    // Door43 indefinitely to avoid a rejection that does not happen. A blank row
    // is still bad content, and it is still flagged in-app by the blank-field
    // lint (lint.ts) plus the save-path guards (rows.ts 422 blank_note,
    // NoteCard.flushPending) — those are the right place to catch it, before it
    // is ever written. Withholding a whole book afterwards is not.
    //
    // The stale `export_blank:*` banner the old gate left behind is cleared at
    // the top of exportOne, ahead of every early return.
    //
    // The Occurrence column no longer holds a book either, and for the same
    // reason one step further on: Occurrence is not editable anywhere in the UI.
    // Its checks really are hard errors (no `severity` kwarg in the validator
    // files, so they default to "error", fail the run, and the merge bot never
    // merges the PR) — but the alert told translators to "fix the Occurrence on
    // those rows", which they cannot do. Prod held all of DAN TWL on one row
    // (`xf8f`, Occurrence NULL) and all of JER TN on one more (`bfyt`), both
    // arrived-from-master defects. `renderOccurrence` (occurrenceRule.ts) now
    // heals the cell at render time to the one value each validator will accept,
    // so the render is legal by construction and the guard below finds no
    // Occurrence problem. It can still find a malformed twl TWLink (#1324): that
    // is also a Door43 hard error, but it is a real row a translator can fix, so
    // the HOLD names it.
    //
    // For Occurrence the guard stays as a drift backstop: a hit means the renderer and the
    // guard's transcription of the validators have diverged, which IS worth a
    // hold. Note what this shifts — the twl "add word" stub (blank
    // OrigWords/TWLink, NULL occurrence) used to be caught incidentally by its
    // Occurrence and will now ship. That is deliberate and consistent with the
    // paragraphs above: blank OrigWords/TWLink are severity="warning", they merge
    // fine, and lint.ts plus the save-path guards are where a blank row gets
    // caught. Prod carries 0 blank-OrigWords rows today.
    //
    // Unpaired `[ ]` in a tn Note (check 13) no longer holds either: en_tn
    // d6fc28c11c (2026-09-28) made it a severity="warning", so it merges, and
    // lint.ts flags it in-app (issue #1149, which reversed #1015's hold). A
    // clean render clears any stale HELD banner — on a dry run too, since the
    // clear only reads the bytes (the HOLD itself needs dcsAllowed).
    //
    // tq joined for #1336: Door43's straight-quote check is an error in all
    // three TSV validators (twl since #1334). tq has no Occurrence rule, so
    // a straight quote is the only thing that holds it.
    if (resource === "tn" || resource === "tq" || resource === "twl") {
      const rejects = hardRejectRows(resource, built.content);
      if (rejects.length === 0) {
        // The rows were fixed (or deleted): clear the HELD banner so it does not
        // keep naming a row that is already fine. Best-effort, like writeAlert.
        // Bound: an export that returns before this gate (stale_master,
        // shrink_guard, no_rows) leaves the banner until a run reaches here.
        try {
          await this.env.DB.prepare(
            `DELETE FROM system_alerts WHERE username = ?1 AND source = ?2 AND dismissed_at IS NULL`,
          )
            .bind(EXPORT_ALERT_USERNAME, `export_hard_reject:${book}:${resource}`)
            .run();
        } catch (err) {
          console.error(`export_hard_reject banner clear failed for ${book} ${resource}:`, err);
        }
      } else if (dcsAllowed) {
        await this.recordHardRejectAlert(book, resource, rejects);
        const reason = `hard_reject_guard:${rejects.length}`;
        await this.recordSnapshot(book, resource, null, null, built.rowCount, reason);
        return {
          book,
          resource,
          rowCount: built.rowCount,
          bytes: built.content.length,
          r2Key,
          branch: null,
          dcsCommitSha: null,
          dcsChanged: false,
          dcsSkippedReason: reason,
          prNumber: null,
          prReason: null,
        };
      }
    }

    // Alignment-shrink backstop for the scripture (verse) resources. The TSV
    // shrink guard above protects row counts; this protects \zaln word
    // alignment. A verse that lost \zaln milestones on UNTOUCHED words (the
    // 1CH 4:21 / NUM 24 signature) has the same row count but fewer aligned
    // words — invisible to the TSV guard. The interactive guard now catches
    // this at write time, but a verse already regressed in D1 (landed before
    // the guard, or via an ingress path it doesn't cover) would still ship.
    // Conservative: only blocks a verse whose aligned-word count shrank while
    // its plain text is unchanged — a real text rewrite is always allowed.
    //
    // Detecting loss and REFUSING to ship are now separate decisions
    // (classifyAlignmentLossSeverity). A word or two left undragged is worth
    // knowing about, not worth withholding a translator's finished book from
    // Door43 — so that ships with a warning banner and the editor's existing
    // broken-link icon. Only bug-shaped loss (a flattened verse, a gutted
    // verse, systemic scale, a broken render, an unverifiable master) still
    // holds the book back.
    let usfmMasterContentForRevertReport: string | null = null;
    let usfmMasterVerified = false;
    let alignGuard: Awaited<ReturnType<ExportWorkflow["checkUsfmAlignmentShrink"]>> | null = null;
    if (dcsAllowed && (resource === "ult" || resource === "ust")) {
      alignGuard = await this.checkUsfmAlignmentShrink(book, resource, built.content, fresh.masterSha);
      usfmMasterContentForRevertReport = alignGuard.masterContent;
      usfmMasterVerified = alignGuard.masterVerified === true;
    }

    // Keep-master guard for verses (#1412), the ULT/UST half of the #1403
    // block above: a verse Bible Editor has not changed since its last push
    // that reached master, but that Door43 changed substantively, ships as
    // master's verse. More than MASTER_MOVED_REFUSE_THRESHOLD such verses, or
    // one that cannot be placed (Door43 re-bridged, split, removed or doubled
    // it, or its Door43 text does not survive our validator layout), refuses
    // the push. Runs once checkUsfmAlignmentShrink has read
    // master, before that backstop's verdict is acted on and before
    // validateUsfm, so both, the R2 copy, commitToDcs, recordPushedRender and
    // the revert report all judge the content that ships.
    // Not measured (no proven base, unparseable USFM) → ships as before.
    if (dcsAllowed && (resource === "ult" || resource === "ust") && usfmMasterContentForRevertReport != null) {
      const guard = await this.masterMovedVerseGuard(
        book,
        resource,
        built.content,
        usfmMasterContentForRevertReport,
        r2Key,
        usfmMasterVerified,
      );
      if (guard.measured) {
        const { plan } = guard;
        if (masterMovedVerseGuardRefuses(plan)) {
          await this.recordMasterMovedVerseRefusal(book, resource, plan);
          // Nothing ships, but the alignment backstop's measurement of D1's
          // render still clears or records its alert (review A4), worded as
          // not pushed (#1434).
          if (alignGuard) await this.reportAlignmentVerdict(book, resource, alignGuard, { pushed: false });
          const reason = `master_moved_guard:${plan.kept.length}_kept_${plan.cannotPlace.length}_cannot_place`;
          await this.recordSnapshot(book, resource, null, null, built.rowCount, reason);
          return {
            book,
            resource,
            rowCount: built.rowCount,
            bytes: built.content.length,
            r2Key,
            branch: null,
            dcsCommitSha: null,
            dcsChanged: false,
            dcsSkippedReason: reason,
            prNumber: null,
            prReason: null,
          };
        }
        // The ONLY place a refusal alert clears: the guard measured and did
        // not refuse. A not-measured night ships D1's unspliced render, which
        // can carry the very verses the alert warned about, so it must not
        // clear it (#1434). Not from an operator's override branch either:
        // the refusal is about the nightly branch, which that run does not
        // touch (#1434 A1).
        if (branchOverride == null) await this.clearExportAlert(`export_master_moved:${book}:${resource}`);
        if (plan.unspliced.length > 0) {
          console.log(
            `export: found ${plan.unspliced.length} ${book} ${resource} verse(s) Door43 changed and Bible Editor did not ` +
              `(${plan.unspliced.slice(0, 12).join(", ")}), but splicing them changed other verses; ships as before (#1412)`,
          );
        }
        if (plan.kept.length > 0) {
          const d1Render = built.content;
          built.content = plan.content;
          // Same order and metadata as the TSV path: the sibling first, so a
          // failed put below retries before anything is recorded.
          const pushedSha = await gitBlobSha(built.content);
          await this.env.BLOBS.put(d1RenderKey(r2Key), d1Render, {
            httpMetadata: { contentType: "text/plain" },
            customMetadata: { pushedsha: pushedSha, basesha: guard.baseBlobSha, basemode: guard.mode },
          });
          await this.env.BLOBS.put(r2Key, built.content, {
            httpMetadata: { contentType: "text/plain" },
          });
          console.log(
            `export: kept Door43's version of ${plan.kept.length} ${book} ${resource} verse(s) Bible Editor had not changed (#1412)`,
          );
          await this.recordKeptMasterVerses(book, resource, plan.kept);
          // The backstop above judged D1's render. A kept verse is master's,
          // so judge what ships: a verse Door43 aligned that D1 holds flat
          // must not hold the book as lost alignment.
          if (alignGuard) {
            alignGuard = this.alignmentShrinkVerdict(built.content, usfmMasterContentForRevertReport, usfmMasterVerified);
          }
        } else {
          await this.clearExportAlert(`export_kept_master:${book}:${resource}`);
        }
      }
    }

    // Translator-scale loss ships, and its banner says so ("shipped to
    // Door43"), so it is recorded only once that is known: worded as not
    // pushed if the USFM hold gate below stops the push, as shipped after
    // commitToDcs returns (#1448). A commit that throws records nothing; the
    // step.do retry re-runs this whole method and measures again.
    let alignLossToReport: typeof alignGuard = null;
    if (alignGuard && !alignGuard.ok && !classifyAlignmentLossSeverity(alignGuard.offenders ?? []).block) {
      alignLossToReport = alignGuard;
    } else if (alignGuard) {
      const severity = await this.reportAlignmentVerdict(book, resource, alignGuard);
      if (severity?.block) {
        const reason = `align_shrink_guard:${severity.reason}:${alignGuard.detail}`;
        await this.recordSnapshot(book, resource, null, null, built.rowCount, reason);
        return {
          book,
          resource,
          rowCount: built.rowCount,
          bytes: built.content.length,
          r2Key,
          branch: null,
          dcsCommitSha: null,
          dcsChanged: false,
          dcsSkippedReason: reason,
          prNumber: null,
          prReason: null,
        };
      }
    }

    // Export-revert report for ult/ust is recorded further down, after
    // commitToDcs actually runs — see the comment there for why. (It used to
    // run right here, on the false premise that reaching this line meant the
    // export would ship; the USFM validation HOLD gate immediately below, and
    // the DCS commit itself, can still stop it. usfmMasterContentForRevertReport
    // itself is still captured above by checkUsfmAlignmentShrink — only the
    // recording moved.)

    // USFM structural validation HOLD gate for the scripture resources. Ports
    // DCS's own validate_usfm_files.py Check 7 (consecutive paragraph markers)
    // and Check 8 (formatting) and runs them on the FINAL rendered USFM. This is
    // what would have caught the EZK 8/11 front-`\p` pump on OUR write path
    // instead of only after export via DCS CI. The collapse pass in
    // normalizeUsfmFormatting already auto-fixes the common case, so this is the
    // backstop: if a structural corruption our renderer can't self-heal slips
    // through, refuse to ship it to master rather than produce an unmergeable PR.
    // Same skip + alert + snapshot-reason shape as the guards above.
    if (dcsAllowed && (resource === "ult" || resource === "ust")) {
      const issues = validateUsfm(built.content);
      if (issues.length > 0) {
        const summary = summarizeUsfmIssues(issues);
        await this.recordUsfmInvalidSkipAlert(book, resource, issues);
        if (alignLossToReport) await this.reportAlignmentVerdict(book, resource, alignLossToReport, { pushed: false });
        const reason = `usfm_invalid_guard:${issues.length}:${summary}`;
        await this.recordSnapshot(book, resource, null, null, built.rowCount, reason);
        return {
          book,
          resource,
          rowCount: built.rowCount,
          bytes: built.content.length,
          r2Key,
          branch: null,
          dcsCommitSha: null,
          dcsChanged: false,
          dcsSkippedReason: reason,
          prNumber: null,
          prReason: null,
        };
      }
    }

    if (!dcsAllowed) {
      dcsSkippedReason = this.env.DCS_SERVICE_TOKEN ? "dry_run" : "no_service_token";
    } else {
      const owner = this.env.DCS_EXPORT_OWNER ?? "unfoldingWord";
      const dcsCfg = {
        baseUrl: this.env.DCS_BASE_URL,
        token: this.env.DCS_SERVICE_TOKEN!,
        owner,
        repo: target.repo,
        branch,
      };
      const message = `bible-editor export: ${book} ${resource} → ${branch} (${instanceId})`;
      const commit = await commitToDcs(dcsCfg, filename, built.content, message);
      // The branch now holds this render. If the step dies before
      // recordPushedRender, pushed_r2_key still names an older push, so a
      // retry is not seen as one; the marker's committedids tell it which
      // rows this commit left off (#1455). Exactly this attempt's drops: none
      // when it dropped nothing, so a commit that shipped a row back clears
      // it. Also when the commit changed nothing: master then equals this
      // render, so those rows are off master too. Best-effort: when this
      // fails, recordPushedRender below still makes the next attempt a
      // retry, which reads droppedids instead (#1452).
      if (resource === "tn" || resource === "tq" || resource === "twl") {
        try {
          let marker = tsvMarker;
          if (marker == null) {
            // No marker written this attempt: this commit shipped D1's render
            // and dropped nothing, so an earlier attempt's committedids and
            // droppedids both need clearing; a retry would otherwise trust
            // droppedids of the recorded push this commit replaced (#1463).
            // The body is needed to put it.
            const prev = await this.env.BLOBS.head(d1RenderKey(r2Key));
            if (prev?.customMetadata?.committedids || prev?.customMetadata?.droppedids) {
              const obj = await this.env.BLOBS.get(d1RenderKey(r2Key));
              if (obj != null) marker = { body: await obj.text(), meta: { ...(obj.customMetadata ?? {}) } };
            }
          }
          if (
            marker != null &&
            ((marker.meta.committedids ?? "") !== (tsvMarker?.meta.droppedids ?? "") ||
              (tsvMarker == null && marker.meta.droppedids))
          ) {
            const { committedids: _old, ...meta } = marker.meta;
            if (tsvMarker == null) delete meta.droppedids;
            const shipped = tsvMarker?.meta.droppedids;
            await this.env.BLOBS.put(d1RenderKey(r2Key), marker.body, {
              httpMetadata: { contentType: "text/tab-separated-values" },
              customMetadata: shipped ? { ...meta, committedids: shipped } : meta,
            });
          }
        } catch (e) {
          console.error("export: committed marker write failed", {
            book,
            resource,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
      if (alignLossToReport) await this.reportAlignmentVerdict(book, resource, alignLossToReport);
      if (!commit.branchTouched) {
        // Rendered content matches master — nothing to merge. Close any open PR
        // lingering from an earlier night (an edit since reverted in D1, or
        // already merged to master) so empty (0-diff) PRs don't pile up and the
        // validate-and-merge job's worklist stays equal to "books with unmerged
        // edits". We can't delete the branch (the service token lacks
        // branch-delete), but closing the PR is enough; the branch gets a fresh
        // PR the next time this (book, resource) actually diverges from master.
        try {
          const lingering = await findDcsOpenPr(dcsCfg);
          if (lingering != null) await closeDcsPr(dcsCfg, lingering);
        } catch (e) {
          console.error("export close-stale-PR failed", {
            book, resource, repo: target.repo,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
      dcsCommitSha = commit.commitSha || null;
      dcsChanged = commit.changed;
      // ONE write for two facts about this (book, resource), because both are
      // established by the same commitToDcs call and land on the same row:
      //
      //   1. WHAT we just handed Door43 (migration 0048's pushed_blob_sha /
      //      pushed_read_at), so a LATER sync can recognize master's own movement
      //      as ours rather than as a foreign edit — the AMOS revert this fixes.
      //      Always recorded: whichever outcome commitToDcs returned, these exact
      //      bytes are now either already on master (`branchTouched:false`) or on
      //      the `-be-` branch a merge will put there, so "master's bytes equal
      //      this render" always means "master moved by our own publish".
      //   2. Whether master is confirmed to hold it ALREADY (0045's
      //      master_confirmed_at) — see export.ts's isMasterConfirmed for exactly
      //      which commitToDcs outcome qualifies and why the other must not. This
      //      is still the only SAME-RUN confirmation; fact 1 is what lets a later
      //      run confirm a push that merged in between.
      //
      // Merged into a single statement rather than two sequential UPDATEs: this
      // runs once per (book × resource) across the whole fleet on a workflow that
      // is already subrequest-constrained, and the two writes were touching the
      // identical row. Their monotonic guards stay INDEPENDENT inside it (see
      // recordPushedRender) — collapsing them into one shared WHERE clause would
      // have let a stale pushed_read_at suppress a legitimate watermark stamp.
      //
      // `built.readAt` for both, not "now": FIX D — the time D1 was actually READ,
      // so an edit landing between the read and this commit is dated after the
      // watermark instead of being swallowed into the merge ancestor.
      // The base for the export-revert report below: the blob sha of the render
      // we published LAST time. Read HERE — after every early-bail gate, so a
      // night that holds the export never pays for it, and immediately before
      // recordPushedRender replaces the column with tonight's render. By the
      // time the report runs, this row no longer holds the previous publish.
      // See masterIsOurLastPublish.
      // pushed_r2_key (same row, same render) locates that render's bytes for
      // the per-row three-way diff (#870); it is only fetched if a report runs.
      // On a step.do retry whose first attempt already recorded tonight's
      // render, the previous publish lives in prev_* (#995).
      let priorPushedBlobSha: string | null = null;
      let priorPushedR2Key: string | null = null;
      // #1029: renders pushed since master was last confirmed (see migration 0075).
      let unconfirmedRenderShas: string[] | null = null;
      // #1029: where master was last confirmed, read before tonight's push;
      // bounds which bot writes the revert lineage may count.
      let priorConfirmed: { editId: number | null; at: number | null } = { editId: null, at: null };
      // #1231: the lineage the sync persisted, which splits the revert report's
      // alerts into rows a person may have
      // touched and rows that are most likely ours
      // (partitionRevertEntriesByLineage). Null keeps every row in attention.
      let storedLineage: StoredMasterLineage | null = null;
      // #1419: the sync watermark, so the TSV revert report can tell that D1
      // imported the master commit it diffs against
      // (partitionTsvRevertEntriesByImport). Null keeps every row in attention.
      let importedSync: ImportedHeadSync | null = null;
      try {
        const prior = await this.env.DB.prepare(
          `SELECT pushed_blob_sha, pushed_r2_key, prev_pushed_blob_sha, prev_pushed_r2_key,
                  unconfirmed_renders_json, master_confirmed_edit_id, master_confirmed_at,
                  master_lineage_json, master_lineage_sha, master_lineage_confirmed_at,
                  source_sha, origin, synced_at
             FROM book_resource_syncs WHERE book = ?1 AND resource = ?2`,
        )
          .bind(book, resource)
          .first<{
            pushed_blob_sha: string | null;
            pushed_r2_key: string | null;
            prev_pushed_blob_sha: string | null;
            prev_pushed_r2_key: string | null;
            unconfirmed_renders_json: string | null;
            master_confirmed_edit_id: number | null;
            master_confirmed_at: number | null;
            master_lineage_json: string | null;
            master_lineage_sha: string | null;
            master_lineage_confirmed_at: number | null;
            source_sha: string | null;
            origin: string | null;
            synced_at: number | null;
          }>();
        importedSync = prior
          ? { sourceSha: prior.source_sha ?? null, origin: prior.origin ?? null, syncedAt: prior.synced_at ?? null }
          : null;
        priorConfirmed = {
          editId: prior?.master_confirmed_edit_id ?? null,
          at: prior?.master_confirmed_at ?? null,
        };
        storedLineage = prior
          ? {
              json: prior.master_lineage_json ?? null,
              sha: prior.master_lineage_sha ?? null,
              confirmedAt: prior.master_lineage_confirmed_at ?? null,
            }
          : null;
        unconfirmedRenderShas = readUnconfirmedRenders(prior);
        const pointer = priorPublishPointer(prior, r2Key);
        priorPushedBlobSha = pointer.blobSha;
        priorPushedR2Key = pointer.r2Key;
      } catch (e) {
        // Fail open — an unreadable base just means we report as before.
        console.error("export: prior pushed_blob_sha read failed; revert report keeps its unfiltered behaviour", {
          book,
          resource,
          error: e instanceof Error ? e.message : String(e),
        });
      }

      await this.recordPushedRender(
        book,
        resource,
        built.content,
        built.readAt,
        built.editBoundary,
        r2Key,
        commit.contentSha,
        isMasterConfirmed(commit),
      );

      // Export-revert report (observational only — see the "Export-revert
      // report" section in export.ts). Recorded HERE, immediately after the
      // commit itself, not near the shrink/alignment guards that captured
      // master's content earlier in this method: whether this export
      // actually overwrites anything on master is only knowable once
      // commitToDcs has run. The hard-reject guard, the alignment-shrink
      // backstop, and the USFM validation HOLD gate all sit between those
      // guards and here and can still return early with nothing committed —
      // recording used to happen right after the master content was
      // captured, so a book that failed validateUsfm still got an "overwrote
      // master" alert despite pushing nothing.
      //
      // Gated on `dcsChanged`, not merely on reaching this line: dcsChanged
      // is `commit.changed` from the commitToDcs call just above, true only
      // when THIS run pushed new content. A content match
      // (`branchTouched:false`) or a branch that already carried an earlier
      // run's identical commit (`branchTouched:true, changed:false`) means
      // nothing was freshly overwritten tonight — reporting either would be
      // false (nothing changed) or a duplicate of a night that already
      // recorded it. Still no second fetch: usfmMasterContentForRevertReport
      // / tsvMasterContentForRevertReport are the same raw content the
      // shrink/alignment guards captured earlier in this method.
      //
      // Base check (masterIsOurLastPublish): if master still holds exactly the
      // bytes we published last time, nobody else's edit is sitting there, so
      // this export overwrites only our own prior render — there is no hand-edit
      // to have lost and nothing to report. Without it, every night's ordinary
      // translator work on an otherwise-untouched book raised a "overwrote
      // master's current content" alert.
      const masterContentForRevertReport =
        resource === "ult" || resource === "ust"
          ? usfmMasterContentForRevertReport
          : tsvMasterContentForRevertReport;
      // Foreign-commit race (#871): checkMasterFreshness pinned master's head
      // SHA (`fresh.masterSha`) before the shrink/alignment guards took their
      // master snapshot and before commitToDcs's several DCS round trips ran
      // just above. A maintainer hand-edit landing on master anywhere in that
      // window is invisible to every check so far — the snapshot below is
      // already stale with respect to it. Re-resolve master's head SHA now,
      // right after the commit, and only when a report is actually on the
      // table (same gate as the hash below) so an ordinary unchanged night
      // doesn't pay for an extra DCS round trip.
      //
      // This additionally ALERTS on a race; it must not SUPPRESS the report
      // below. The report still diffs against the pinned M0 snapshot, and
      // that diff is correct for what it claims: "did this render change
      // anything master held at M0 that wasn't just our own prior publish".
      // A foreign commit landing afterward doesn't make those findings
      // wrong, it just means there is a SEPARATE, unreported risk — commitToDcs
      // (just above) already re-based the `-be-` branch onto the live master
      // (which may by now include the foreign commit) and PUT our full
      // render over this file, so once Door43's merge bot merges this run's
      // PR, the foreign edit is likely gone from this file, silently, and
      // tomorrow's freshness gate will read that merge as our own publish
      // and never flag it. Skipping the report would also skip its
      // zero-entry clear path (see the comment below) and leave a prior
      // generation's rows and persistence alert looking current — exactly
      // the failure mode this file's `export_revert_persistence` plumbing
      // exists to avoid.
      //
      // Known residual gap: this narrows the window to between the
      // freshness gate and THIS check, not between this check and whenever
      // Door43's merge bot actually merges the resulting PR — a commit
      // landing in that later window, which can run to several minutes, is
      // still invisible to it.
      //
      // Known false-positive risk: a plain SHA mismatch has no own-publish
      // classification (unlike checkMasterFreshness's pre-commit gate, which
      // runs classifyMasterCommit/judgeOwnPublishDecline for exactly this
      // reason). An overlapping run's own merge for this SAME (book,
      // resource) landing inside the window would also read as "foreign"
      // here. Accepted: one scheduled export per book+resource per night
      // makes this rare, and the alert is observational, not blocking — a
      // human reading it can tell the difference from the named SHA.
      //
      // Skipped entirely when `branch === "master"` — an operator
      // `branchName: "master"` override (exports.ts's /run or /lock/push;
      // exportBranchOverrideValid accepts the name, lockPushExportParams only
      // passes it through) that commits straight to master with no PR/merge
      // step. There, commitToDcs's own PUT IS what moves master's head, so a
      // plain SHA compare would raise a false alert on every such run.
      // Known coverage gap: that PUT still lands over master's current file,
      // so a foreign commit inside the window gets no banner on this path.
      if (branch !== "master" && shouldRecordRevertReport(dcsChanged, masterContentForRevertReport)) {
        const postCommitHead = await fileHeadCommit(this.env, target.repo, filename);
        const postCommitSha = postCommitHead?.sha ?? null;
        if (foreignCommitDuringExport(fresh.masterSha, postCommitSha)) {
          await this.recordExportRevertRaceAlert(book, resource, branch, fresh.masterSha, postCommitSha!);
        }
        // An unresolvable comparison (either side null — no watermark, or a
        // transient fetch failure on THIS call) must never read as "clean":
        // it raises nothing here, but it also must never be allowed to
        // clear a standing banner from an earlier night's real race. See
        // recordExportRevertRaceAlert's own comment for why that banner is
        // never auto-cleared at all, by any outcome of this comparison.
      }
      // Hash only when a report is actually on the table. `dcsChanged` is false
      // on every unchanged night — the common steady state — and SHA-1 over a
      // multi-MB USFM or a 7776-row TSV is not free on a Worker this file
      // already treats as CPU- and subrequest-constrained.
      const masterBlobSha =
        dcsChanged && masterContentForRevertReport != null
          ? await gitBlobShaOrNull(masterContentForRevertReport)
          : null;
      // Suppression records ZERO entries rather than skipping the reporter:
      // recordExportRevertReport's empty-list path is the only thing that clears
      // stale export_reverts rows and resolves a standing
      // export_revert_persistence alert, so skipping the call outright would
      // leave a banner stuck forever on exactly the books this check quiets.
      const computeEntries = shouldComputeRevertEntries(
        dcsChanged,
        masterContentForRevertReport,
        masterBlobSha,
        priorPushedBlobSha,
        unconfirmedRenderShas,
        fresh.headIsOurExport,
      );
      // Log only a suppression that really happened: without the ship gate this
      // would announce "suppressed" on nights where no report was ever going to
      // run, which is exactly the unmeasured-cause claim this file forbids.
      if (
        shouldRecordRevertReport(dcsChanged, masterContentForRevertReport) &&
        !computeEntries &&
        masterIsOurLastPublish(masterBlobSha, priorPushedBlobSha)
      ) {
        console.log(
          `export: revert entries suppressed for ${book} ${resource} — master still holds our last publish (${(priorPushedBlobSha ?? "").slice(0, 12)})`,
        );
      } else if (
        shouldRecordRevertReport(dcsChanged, masterContentForRevertReport) &&
        !computeEntries
      ) {
        // #1029: suppressed because master holds an older render of ours that
        // an unmerged export PR has not replaced yet.
        console.log(
          `export: revert entries suppressed for ${book} ${resource} — master holds an older unmerged render of ours (${(masterBlobSha ?? "").slice(0, 12)})`,
        );
      }
      // Per-row base for the three-way diff (#870): master moved somewhere, so
      // report only the rows where it moved, not every row our own translators
      // changed since our last publish. Fetched only here, after the file-level
      // check above declined to suppress — one R2 read, plus a Door43 blob
      // fetch only when the R2 copy is missing — on a subrequest-constrained
      // workflow. Fails open: no base means every differing row is reported.
      //
      // The bytes must hash to pushed_blob_sha before they may suppress
      // anything. The R2 key is per-instance and a step.do retry can rewrite it
      // after recordPushedRender stored the sha, so the key alone does not
      // prove it holds the render the sha describes; a mismatched base could
      // hide a foreign edit, which is the one failure this report cannot have.
      let revertBase: string | null = null;
      if (computeEntries && priorPushedBlobSha != null) {
        try {
          // R2 first, Door43's blob by sha when R2 is missing or holds a
          // different render than the sha describes.
          revertBase = await readVerifiedPushedRenderText(this.env, book, resource, priorPushedR2Key, priorPushedBlobSha);
        } catch (e) {
          console.error("export: last-publish base read failed; revert report lists every differing row", {
            book,
            resource,
            error: e instanceof Error ? e.message : String(e),
          });
        }
        if (revertBase == null) {
          console.log(`export: no last-publish base for ${book} ${resource}; revert report lists every differing row`);
        }
      }
      // #1231 (option B): label reported USFM rows the persisted lineage
      // shows no person touched since master was last confirmed as
      // probablyOurs. Every row is still recorded; only the loud alerts skip
      // probablyOurs. Pinned to the same master commit the report diffs
      // against (fresh.masterSha) and to the confirmed point read before
      // tonight's push; any mismatch or gap, and every TSV row, stays in
      // attention.
      const partitionByLineage = <E extends { ref: string }>(kind: "usfm" | "tsv", entries: E[]) => {
        const n = partitionRevertEntriesByLineage(entries, kind, storedLineage, {
          masterSha: fresh.masterSha,
          confirmedAt: priorConfirmed.at,
        });
        if (entries.length > 0) {
          console.log("export: revert report lineage partition", {
            book,
            resource,
            kind,
            partitioned: n.partitioned,
            reason: n.reason || undefined,
            attention: n.attention.length,
            probablyOurs: n.probablyOurs.length,
          });
        }
        return { attention: n.attention, probablyOurs: n.probablyOurs };
      };
      if (
        (resource === "ult" || resource === "ust") &&
        shouldRecordRevertReport(dcsChanged, usfmMasterContentForRevertReport)
      ) {
        const lineageReport = partitionByLineage(
          "usfm",
          computeEntries
            ? usfmRevertReport(built.content, usfmMasterContentForRevertReport as string, revertBase).entries
            : [],
        );
        // #1439: the verse half of #1419's imported-head partition below. A
        // verse D1 held as the import read it from the very master commit
        // this report diffs against was changed in Bible Editor afterwards:
        // label it probably ours. See revertImportVerses.ts. Any failure
        // keeps every verse in attention.
        let report: {
          attention: Array<UsfmRevertEntry | TsvRevertEntry>;
          probablyOurs: Array<UsfmRevertEntry | TsvRevertEntry>;
          importedHead?: { importedSha: string; rows: ReadonlyArray<UsfmRevertEntry | TsvRevertEntry> };
        } = lineageReport;
        const importReason = importedHeadUnusableReason(importedSync, fresh.masterSha);
        if (lineageReport.attention.length > 0) {
          if (importReason !== "") {
            console.log("export: revert report import partition skipped", { book, resource, reason: importReason });
          } else {
            try {
              const attention = lineageReport.attention as UsfmRevertEntry[];
              const refs = attention.map((e) => e.ref);
              const preImport = await loadPreImportVerses(
                this.env.DB,
                book,
                resource === "ult" ? "ULT" : "UST",
                refs,
                importedSync!.syncedAt as number,
              );
              // Review B1: a conflict row the import recorded stays loud even
              // after an app save resolved it. No column names the run, so
              // the window reaches back to whichever is earlier: a day before
              // synced_at (the run's `now` stamped last_recorded_at before it
              // stamped synced_at; a day covers a nightly Workflow with its
              // retries), or the last confirmed push (every merge decision
              // since master last held our export). Unknown confirm: every row.
              const syncedAt = importedSync!.syncedAt as number;
              const recordedSince = priorConfirmed.at == null ? 0 : Math.min(priorConfirmed.at, syncedAt - 86400);
              const conflicts = await loadVerseConflictRefs(this.env.DB, book, resource, refs, recordedSince);
              const split = partitionUsfmRevertEntriesByImport(
                attention,
                masterVersesAsImported(usfmMasterContentForRevertReport as string),
                preImport,
                conflicts,
              );
              console.log("export: revert report import partition", {
                book,
                resource,
                attention: split.attention.length,
                probablyOurs: split.probablyOurs.length,
              });
              if (split.probablyOurs.length > 0) {
                report = {
                  attention: split.attention,
                  probablyOurs: [...lineageReport.probablyOurs, ...split.probablyOurs],
                  importedHead: { importedSha: importedSync!.sourceSha as string, rows: split.probablyOurs },
                };
              }
            } catch (e) {
              console.error("export: revert report import partition failed; every verse stays in attention", {
                book,
                resource,
                error: e instanceof Error ? e.message : String(e),
              });
            }
          }
        }
        await this.recordExportRevertReport(book, resource, "usfm", report, mechanical, branch, instanceId, alertObservedAt);
      } else if (
        (resource === "tn" || resource === "tq" || resource === "twl") &&
        shouldRecordRevertReport(dcsChanged, tsvMasterContentForRevertReport)
      ) {
        // #1029: rows D1 took from master via a bot push. dcs_reimport is read
        // so a later import supersedes an older ai_pipeline payload
        // (buildRevertLineage), and (#1159) counts as bot lineage itself only
        // when the dcs_commits ledger proves no human commit to this book's
        // file since master was last confirmed. Only read when a report is on
        // the table, tn/tq only; fails open.
        let lineage: Map<string, Array<Record<string, unknown>>> | null = null;
        if (computeEntries && (resource === "tn" || resource === "tq")) {
          // #1159: the ledger read. Any failure leaves it null, which keeps
          // reimport writes out of the lineage (the warning stands).
          let ledger: LedgerLineageResult | null = null;
          const file = dcsResourceFile(book, resource);
          if (file && priorConfirmed.at != null) {
            try {
              // Timeout required: a stalled Door43 connection must not stall
              // the export step (same ceiling as the ledger poller, #853).
              const repoHead = await repoHeadCommitSha(this.env, file.repo, { timeoutMs: DCS_POLL_FETCH_TIMEOUT_MS });
              ledger = await readLedgerMasterLineage(this.env.DB, file.repo, file.path, priorConfirmed.at, repoHead);
              if (!ledgerProvesNoHumanCommit(ledger)) {
                console.log("export: revert lineage keeps reimport writes out (ledger did not prove a human-free window)", {
                  book,
                  resource,
                  reason: ledger.usable ? "human_commit" : ledger.reason,
                });
              }
            } catch (e) {
              console.error("export: revert lineage ledger read failed; reimport writes stay out of the lineage", {
                book,
                resource,
                error: e instanceof Error ? e.message : String(e),
              });
            }
          }
          try {
            lineage = await loadRevertLineage(this.env.DB, resource, book, priorConfirmed, ledger);
          } catch (e) {
            console.error("export: revert lineage read failed; report keeps its unfiltered behaviour", {
              book,
              resource,
              error: e instanceof Error ? e.message : String(e),
            });
          }
        }
        const lineageReport = partitionByLineage(
          "tsv",
          computeEntries
            ? tsvRevertReport(
                built.content,
                tsvMasterContentForRevertReport as string,
                resource as "tn" | "tq" | "twl",
                revertBase,
                lineage,
              ).entries
            : [],
        );
        // #1419: when D1's last sync imported the very master commit this
        // report diffs against, a row D1 held exactly as master has it at that
        // import was changed in Bible Editor afterwards: label it probably
        // ours. See partitionTsvRevertEntriesByImport. Any failure keeps
        // every row in attention.
        let report: {
          attention: Array<UsfmRevertEntry | TsvRevertEntry>;
          probablyOurs: Array<UsfmRevertEntry | TsvRevertEntry>;
          importedHead?: { importedSha: string; rows: ReadonlyArray<UsfmRevertEntry | TsvRevertEntry> };
        } = lineageReport;
        const importReason = importedHeadUnusableReason(importedSync, fresh.masterSha);
        if (lineageReport.attention.length > 0) {
          if (importReason !== "") {
            console.log("export: revert report import partition skipped", { book, resource, reason: importReason });
          } else {
            try {
              const attention = lineageReport.attention as TsvRevertEntry[];
              const preImport = await loadPreImportTsvRows(
                this.env.DB,
                resource as "tn" | "tq" | "twl",
                book,
                attention.flatMap((e) => (typeof e.id === "string" ? [e.id] : [])),
                importedSync!.syncedAt as number,
              );
              const split = partitionTsvRevertEntriesByImport(
                attention,
                resource as "tn" | "tq" | "twl",
                tsvMasterContentForRevertReport as string,
                preImport,
              );
              console.log("export: revert report import partition", {
                book,
                resource,
                attention: split.attention.length,
                probablyOurs: split.probablyOurs.length,
              });
              if (split.probablyOurs.length > 0) {
                report = {
                  attention: split.attention,
                  probablyOurs: [...lineageReport.probablyOurs, ...split.probablyOurs],
                  // Only these rows are worded with the import evidence; any
                  // lineage-labelled rows keep their own reason in the record.
                  importedHead: { importedSha: importedSync!.sourceSha as string, rows: split.probablyOurs },
                };
              }
            } catch (e) {
              console.error("export: revert report import partition failed; every row stays in attention", {
                book,
                resource,
                error: e instanceof Error ? e.message : String(e),
              });
            }
          }
        }
        await this.recordExportRevertReport(book, resource, "tsv", report, mechanical, branch, instanceId, alertObservedAt);
      }

      if (!commit.branchTouched) {
        dcsSkippedReason = "unchanged";
      } else {
        // Prune branches this export superseded: any prior {book}-be-* branch for
        // this (book, resource) whose name changed because the contributor set
        // changed, plus the legacy live-snapshot branch. Best-effort — a prune
        // failure must never fail or retry the export step.
        //
        // SKIPPED under a branch override. The prune's premise is "this run
        // replaces the previous run's branch for the same (book, resource)",
        // which an override run does not: it is a one-off beside the normal
        // lineage. Running it here would delete the normal lineage's OWN
        // branches — it reads `export_snapshots` history for this
        // (book, resource) and deletes every branch that is not this run's, so a
        // one-off override run would take the real `-be-` branch (and its open
        // PR, holding queued edits) with it.
        //
        // The converse hazard — a LATER normal export pruning this override
        // branch out from under the maintainer reviewing it — is handled inside
        // pruneSupersededBranches, which now only deletes branches carrying
        // `-be-`. Both directions have to be closed, because either one silently
        // destroys an open PR.
        if (!branchOverride) {
          await this.pruneSupersededBranches(book, resource, owner, target.repo, branch);
        }

        // Ensure the branch has an open PR into master so the DCS validate-and-
        // merge workflow can act on it (it merges -be- PRs, not bare branches).
        // Best-effort: the commit already succeeded and the snapshot is recorded,
        // so a PR failure must not fail the export — the PR can be opened later.
        //
        // An override branch gets a body that says what it is and warns about the
        // green-status trap, because no DCS check runs on a non-`-be-` branch and
        // "no checks" reports as success (see export.ts's override comment). The
        // maintainer reading this PR must not take green for validated.
        try {
          const pr = await ensureDcsPr(
            dcsCfg,
            // Deliberately says only what is MEASURED. An earlier version titled
            // every override PR "data restoration" and asserted the branch was
            // "restoring translator edits that an earlier sync overwrote" on a
            // "published book" — but staging is offered for any locked book (a
            // book can be locked by an explicit book_locks row without being
            // published) and for any fix, a typo included. Telling a maintainer a
            // specific cause nobody measured is the same failure this codebase
            // has already been bitten by in its alert wording.
            branchOverride
              ? `bible-editor: ${book} ${resource} → master (review requested)`
              : `bible-editor: ${book} ${resource} → master`,
            branchOverride
              ? `Opened by a bible-editor export of ${book} ${resource.toUpperCase()} that was ` +
                  `explicitly staged for review rather than published.\n\n` +
                  `${book} is frozen in the app (published, or locked by hand), so an editor used the ` +
                  `lock override to get this change out. **This branch is deliberately not named ` +
                  `\`*-be-*\`**, which means DCS's validate-and-merge workflow neither validates nor ` +
                  `auto-merges it: merging and, if ${book} is in a release, re-cutting that release are ` +
                  `yours to decide.\n\n` +
                  `⚠️ A green combined status on this PR means **no checks ran**, not that it passed ` +
                  `validation (Gitea counts skipped checks as success). bible-editor ran its own ` +
                  `${resource === "ult" || resource === "ust" ? "USFM" : "TSV"} checks before pushing.\n\n` +
                  `Ask whoever staged it what changed and why — this PR body only knows that review ` +
                  `was requested, not the reason.`
              : `Auto-opened by the bible-editor nightly export so the DCS validate-and-merge workflow can process \`${branch}\`. Holds the latest ${resource.toUpperCase()} edits for ${book}.`,
          );
          prNumber = pr.number;
          prReason = pr.reason;
          if (pr.number != null) {
            // Merge master into the PR head ("update branch"). door43's PATCH
            // git/refs 409s on existing refs, so this is the only thing that
            // actually re-bases a long-lived branch; without it the PR drifts
            // to mergeable:False. Conflicts are expected sometimes — log, never
            // fail the step.
            try {
              const upd = await updateDcsPrBranch(
                { baseUrl: dcsCfg.baseUrl, token: dcsCfg.token, owner, repo: target.repo },
                pr.number,
              );
              if (!upd.ok) {
                console.log("export PR update-branch skipped", {
                  book, resource, repo: target.repo, pr: pr.number, status: upd.status, detail: upd.detail,
                });
                // 409 = genuine merge conflict: the branch drifted from master
                // (an out-of-band master edit to the same rows) and won't
                // auto-merge. D1 is authoritative, so rebuild the branch as a
                // clean child of CURRENT master carrying the SAME rendered file
                // and re-open the PR — diff becomes exactly the D1 delta, no
                // conflict. built.content already passed the freshness + shrink
                // gates above; we reuse it (never re-render). Gated on an admin
                // token; absent → just alert (today's drift behavior). See
                // docs/export-rebase-fix.md.
                if (upd.status === 409) {
                  const recovered = await this.recoverConflictedBranch(
                    book, resource, owner, target.repo, branch, dcsCfg, filename, built.content, message,
                  );
                  if (recovered) {
                    prNumber = recovered.prNumber;
                    prReason = recovered.prReason;
                    // Record the FRESH rebuilt commit, not the stale one from the
                    // (now deleted) conflicted branch — otherwise the snapshot's
                    // commit_sha is wrong and contributorsFor's `commit_sha IS
                    // NOT NULL` cutoff can't advance.
                    if (recovered.commitSha) dcsCommitSha = recovered.commitSha;
                  }
                }
              }
            } catch (e) {
              console.error("export PR update-branch failed", {
                book, resource, repo: target.repo, pr: pr.number,
                error: e instanceof Error ? e.message : String(e),
              });
            }
          }
        } catch (e) {
          prReason = "error";
          prError = (e instanceof Error ? e.message : String(e)).slice(0, 300);
          console.error("export ensure-PR failed", {
            book,
            resource,
            repo: target.repo,
            branch,
            error: prError,
          });
          await this.recordPrFailureAlert(book, resource, target.repo, branch, prError);
        }
      }
    }

    await this.recordSnapshot(book, resource, branch, dcsCommitSha, built.rowCount, dcsSkippedReason, prNumber, prError);
    // The PR that will merge THE render recordPushedRender just recorded, tied to
    // it by its readAt — see recordPushedPr for why a snapshot-time lookup is
    // not a substitute.
    if (prNumber != null) await this.recordPushedPr(book, resource, built.readAt, prNumber);

    return {
      book,
      resource,
      rowCount: built.rowCount,
      bytes: built.content.length,
      r2Key,
      branch,
      dcsCommitSha,
      dcsChanged,
      dcsSkippedReason,
      prNumber,
      prReason,
    };
  }

  private async buildResource(
    book: string,
    resource: Resource,
  ): Promise<{
    content: string;
    rowCount: number;
    sortOrderUpdates: Array<{ id: string; sort_order: number }>;
    // FIX D: the instant D1 was actually read for this render, captured
    // BEFORE any of the awaits below. This is the timestamp that must be
    // stamped as book_resource_syncs.master_confirmed_at — see exportOne's
    // stampMasterConfirmed call — not the time of the eventual DCS commit,
    // several network round trips later. An edit landing in that gap is
    // dated AFTER this readAt, so verseMerge.ts's humanEditedSinceExport
    // check correctly sees it as having happened since this export, instead
    // of (with the old commit-time stamp) falsely predating it and becoming
    // tomorrow's ancestor — the race this fix closes.
    readAt: number;
    // P1.3: the MAX(edit_log.id) high-water-mark at this same D1 read, the
    // PRECISE merge-ancestor boundary (0050's master_confirmed_edit_id) that
    // replaces the 1-second `readAt` cutoff for reconstruction. Captured BEFORE
    // the row reads below, so an edit landing in that tiny window is reflected
    // in the rendered rows but excluded from the ancestor (one edit too old ->
    // at worst a recoverable false conflict), never the reverse. null only when
    // edit_log is empty (a fresh DB) — then the reconstruction keeps the
    // timestamp fallback, which is correct because there is no ancestor to fold.
    editBoundary: number | null;
  }> {
    const readAt = Math.floor(Date.now() / 1000);
    const db = this.env.DB;
    // Capture the edit_log id boundary FIRST, before any row read, so it can
    // only ever exclude (never include) an edit that landed after this instant.
    const boundaryRow = await db.prepare(`SELECT MAX(id) AS m FROM edit_log`).first<{ m: number | null }>();
    const editBoundary = boundaryRow?.m ?? null;
    if (resource === "tn") {
      // trashed_at IS NULL excludes notes pending deletion. The nightly cron
      // promotes trash -> deleted_at before this Workflow's steps read, but
      // this guard also covers anything trashed mid-run (after finalize, before
      // this book's export step).
      const rs = await db
        .prepare(
          `SELECT * FROM tn_rows WHERE book = ?1 AND deleted_at IS NULL AND trashed_at IS NULL
           ORDER BY chapter, verse, sort_order ASC NULLS LAST, id`,
        )
        .bind(book)
        .all<TnRow>();
      return { content: rs.results.length === 0 ? "" : buildTnTsv(rs.results), rowCount: rs.results.length, sortOrderUpdates: [], readAt, editBoundary };
    }
    if (resource === "tq") {
      const rs = await db
        .prepare(
          `SELECT * FROM tq_rows WHERE book = ?1 AND deleted_at IS NULL
           ORDER BY chapter, verse, sort_order ASC NULLS LAST, id`,
        )
        .bind(book)
        .all<TqRow>();
      return { content: rs.results.length === 0 ? "" : buildTqTsv(rs.results), rowCount: rs.results.length, sortOrderUpdates: [], readAt, editBoundary };
    }
    if (resource === "twl") {
      const rs = await db
        .prepare(
          `SELECT * FROM twl_rows WHERE book = ?1 AND deleted_at IS NULL
           ORDER BY chapter, verse, sort_order ASC NULLS LAST, id`,
        )
        .bind(book)
        .all<TwlRow>();
      const ultVerses = await db
        .prepare(
          `SELECT * FROM verses WHERE book = ?1 AND bible_version = ?2
           ORDER BY chapter, verse`,
        )
        .bind(book, "ULT")
        .all<VerseRow>();
      if (rs.results.length === 0) {
        return { content: "", rowCount: 0, sortOrderUpdates: [], readAt, editBoundary };
      }
      // Independent reads; object-literal properties evaluate in order, so
      // awaiting them inline would serialize two D1 round-trips per book.
      const [twTitles, lockedVerses] = await Promise.all([
        loadTwTitles(db),
        loadTwlOrderLocks(db, book),
      ]);
      const result = buildTwlTsv(rs.results, {
        book,
        bibleVersion: "ULT",
        headers: null,
        verses: ultVerses.results,
        twTitles,
        lockedVerses,
      });
      return {
        content: result.tsv,
        rowCount: rs.results.length,
        sortOrderUpdates: result.sortOrderUpdates,
        readAt,
        editBoundary,
      };
    }
    // ult / ust
    const bibleVersion = resource.toUpperCase();
    const rs = await db
      .prepare(
        `SELECT * FROM verses WHERE book = ?1 AND bible_version = ?2
         ORDER BY chapter, verse`,
      )
      .bind(book, bibleVersion)
      .all<VerseRow>();
    if (rs.results.length === 0) return { content: "", rowCount: 0, sortOrderUpdates: [], readAt, editBoundary };
    const headersRow = await db
      .prepare(`SELECT headers_json FROM book_usfm_meta WHERE book = ?1 AND bible_version = ?2`)
      .bind(book, bibleVersion)
      .first<{ headers_json: string }>();
    let headers: unknown[] | null = null;
    if (headersRow) {
      try {
        const parsed = JSON.parse(headersRow.headers_json);
        // `length > 0` matters: an EMPTY array is not nullish, so it would skip
        // buildUsfm's `?? synthesizeHeaders(...)` fallback and render a file with
        // no header block and therefore no blank line anywhere. DCS's Check 8
        // (and our port) skip every line until the first blank one, so that file
        // gets ZERO lines of structural validation while the gate still looks
        // alive because Check 7 keeps running — the same fail-open that the
        // synthesizeHeaders blank line closes. `extractUsfmHeaders` returns null
        // rather than [] so bookImport can't store one, but the seeding scripts
        // (scripts/import-book.mjs, scripts/reimport-ust-from-dcs.mjs) persist
        // `JSON.stringify(json.headers)` unfiltered, so [] is reachable.
        if (Array.isArray(parsed) && parsed.length > 0) headers = parsed;
      } catch {
        headers = null;
      }
    }
    return {
      content: buildUsfm({ book, bibleVersion, headers, verses: rs.results }),
      rowCount: rs.results.length,
      sortOrderUpdates: [],
      readAt,
      editBoundary,
    };
  }

  // Human contributors to one resource of one book, in first-edit order.
  // Drives the export branch name. `source IS NULL` excludes AI-pipeline edits
  // (the only non-null source today is 'ai_pipeline'; see migration 0010).
  //
  //   tn/tq/twl → edit_log.kind matches the resource directly.
  //   ult/ust   → kind='verse'; the bible version lives in the last segment of
  //               row_key ('{book}/{ch}/{v}/{VERSION}'), so match by suffix.
  private async contributorsFor(book: string, resource: Resource): Promise<string[]> {
    const isBible = resource === "ult" || resource === "ust";
    // Only include editors who touched this resource since the last successful
    // export (commit_sha IS NOT NULL). Using COALESCE(..., 0) means "include
    // all edits" when no successful export exists yet.
    const sql = isBible
      ? `SELECT u.dcs_username AS username, MIN(e.created_at) AS first_at
           FROM edit_log e JOIN users u ON u.id = e.user_id
          WHERE e.kind = 'verse' AND e.book = ?1 AND e.source IS NULL
            AND e.row_key LIKE ?2
            AND e.created_at > COALESCE(
              (SELECT committed_at FROM export_snapshots
                WHERE book = ?1 AND resource = ?3 AND commit_sha IS NOT NULL
                ORDER BY committed_at DESC LIMIT 1),
              0
            )
          GROUP BY u.id
          ORDER BY first_at ASC, u.dcs_username ASC`
      : `SELECT u.dcs_username AS username, MIN(e.created_at) AS first_at
           FROM edit_log e JOIN users u ON u.id = e.user_id
          WHERE e.kind = ?1 AND e.book = ?2 AND e.source IS NULL
            AND e.created_at > COALESCE(
              (SELECT committed_at FROM export_snapshots
                WHERE book = ?2 AND resource = ?1 AND commit_sha IS NOT NULL
                ORDER BY committed_at DESC LIMIT 1),
              0
            )
          GROUP BY u.id
          ORDER BY first_at ASC, u.dcs_username ASC`;
    const stmt = isBible
      ? this.env.DB.prepare(sql).bind(book, `${book}/%/${resource.toUpperCase()}`, resource)
      : this.env.DB.prepare(sql).bind(resource, book);
    const rs = await stmt.all<{ username: string; first_at: number }>();
    return rs.results.map((r) => r.username);
  }

  // Apply TWL sort order updates computed during export. Updates only rows in
  // verses where reordering happened, preserving the alignment-based sequence
  // in the database for future operations. This is idempotent: multiple calls
  // with the same updates produce the same result.
  private async applyTwlSortOrderUpdates(
    book: string,
    updates: Array<{ id: string; sort_order: number }>,
  ): Promise<void> {
    // Delegates to the shared helper (twlSortOrderApply.ts) so the export and the
    // reimport canonical post-pass write sort_order identically.
    //
    // #686 review F2: 'system', NOT 'dcs_sync'. This order is computed HERE,
    // from the ULT alignment in D1, by our own nightly — Door43 neither sent it
    // nor asked for it, and the export writes it back before pushing. Labelling
    // it a Door43 sync would tell a translator that Door43 reordered her rows
    // when Bible Editor did, which is precisely the mislabel these columns
    // exist to remove. 'reorder' rather than 'sync_reorder' for the same
    // reason: 'sync_reorder' means "master's file order won", and this is not
    // that. Unattended, so there is no username to name — the actor names the
    // job instead.
    await applyTwlSortOrderUpdates(this.env.DB, book, updates, {
      action: "reorder",
      source: "system",
      actor: "nightly TWL canonical reorder",
    });
  }

  // Delete branches this export's branch replaces. Sources:
  //   1. export_snapshots history — any prior branch we recorded for this
  //      (book, resource) that differs from the current one (a contributor
  //      joined/left and the name changed).
  //   2. The legacy live-snapshot branch.
  // Best-effort: per-branch errors are logged and swallowed so a prune failure
  // never fails the export step (which would also retry the commit).
  private async pruneSupersededBranches(
    book: string,
    resource: Resource,
    owner: string,
    repo: string,
    keepBranch: string,
  ): Promise<void> {
    // Steady-state short-circuit: when the most recent snapshot already
    // recorded this same branch, any superseded branches were already pruned
    // (or 403ed — the service token lacks branch-delete) on a previous night.
    // Skipping stops the per-step DELETE calls that fail forever.
    try {
      const last = await this.env.DB.prepare(
        `SELECT branch FROM export_snapshots
          WHERE book = ?1 AND resource = ?2 AND branch IS NOT NULL
          ORDER BY id DESC LIMIT 1`,
      )
        .bind(book, resource)
        .first<{ branch: string }>();
      if (last?.branch === keepBranch) return;
    } catch (e) {
      console.error("prune: last-snapshot query failed", { book, resource, error: e instanceof Error ? e.message : String(e) });
    }
    let stale: string[] = [];
    try {
      const rs = await this.env.DB.prepare(
        `SELECT DISTINCT branch FROM export_snapshots
          WHERE book = ?1 AND resource = ?2 AND branch IS NOT NULL AND branch <> ?3`,
      )
        .bind(book, resource, keepBranch)
        .all<{ branch: string }>();
      stale = rs.results.map((r) => r.branch);
    } catch (e) {
      console.error("prune: history query failed", { book, resource, error: e instanceof Error ? e.message : String(e) });
    }
    // Only ever prune branches WE generated — see prunableBranches in export.ts
    // for why, and for the test that pins it.
    const targets = prunableBranches(stale, keepBranch, LEGACY_EXPORT_BRANCH);
    for (const b of targets) {
      try {
        await deleteDcsBranch(
          { baseUrl: this.env.DCS_BASE_URL, token: this.env.DCS_SERVICE_TOKEN!, owner, repo },
          b,
        );
      } catch (e) {
        console.error("prune: branch delete failed", { repo, branch: b, error: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  // Recover a conflicted export PR (updateDcsPrBranch 409). D1 is authoritative,
  // so rebuild the drifted branch as a clean child of CURRENT master carrying
  // the same already-rendered file, then re-open the PR. Reuses `content`
  // (already past the freshness + shrink gates in exportOne — never re-renders),
  // so this can't smuggle a stale/partial render past those guards. Gated on the
  // admin token (DCS_TOKEN); without it we can't delete the branch, so we just
  // alert and leave the conflicted PR for a human (today's behavior). Best-effort
  // throughout: any failure alerts rather than failing the export step (the
  // commit + snapshot already succeeded). Returns the new PR info to record, or
  // null when nothing changed. See docs/export-rebase-fix.md.
  private async recoverConflictedBranch(
    book: string,
    resource: Resource,
    owner: string,
    repo: string,
    branch: string,
    dcsCfg: { baseUrl: string; token: string; owner: string; repo: string; branch: string },
    filename: string,
    content: string,
    message: string,
  ): Promise<{ prNumber: number | null; prReason: string; commitSha: string | null } | null> {
    const adminToken = this.env.DCS_TOKEN;
    if (!adminToken) {
      await this.recordPrConflictAlert(book, resource, repo, branch, "no_admin_token");
      return null;
    }
    try {
      const res = await recreateExportBranchFromMaster({
        baseUrl: dcsCfg.baseUrl,
        token: adminToken,
        owner,
        repo,
        branch,
      });
      if (!res.rebuilt) {
        await this.recordPrConflictAlert(book, resource, repo, branch, res.detail);
        return null;
      }
      // Branch is now master HEAD. Re-commit the rendered D1 file (forceBranch:
      // we know it differs from master — that's what conflicted) → one commit,
      // child of master. The delete auto-closed the old PR, so ensureDcsPr mints
      // a fresh one whose diff is exactly the D1 delta.
      const recommit = await commitToDcs(dcsCfg, filename, content, message, { forceBranch: true });
      const pr = await ensureDcsPr(
        dcsCfg,
        `bible-editor: ${book} ${resource} → master`,
        `Rebuilt by the bible-editor nightly export: \`${branch}\` had drifted into a merge ` +
          `conflict with master, so it was recreated as a clean child of current master carrying ` +
          `the authoritative D1 render of ${book} ${resource.toUpperCase()}. Any rows present only on ` +
          `master (not in D1) are intentionally dropped — D1 is authoritative.`,
      );
      await this.recordBranchRebuiltAlert(book, resource, repo, branch, pr.number);
      return { prNumber: pr.number, prReason: `rebuilt:${pr.reason}`, commitSha: recommit.commitSha || null };
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      console.error("export conflict-recovery failed", { book, resource, repo, branch, error: detail });
      await this.recordPrConflictAlert(book, resource, repo, branch, detail.slice(0, 120));
      return null;
    }
  }

  // Records which export PR carries the render recordPushedRender just stored
  // (migration 0061's pushed_pr_number), so the nightly sync can find that
  // render's MERGE on master by the `(#N)` Gitea appends to a squash commit and
  // measure the bytes it landed (bookReimport.ts accountOwnPublishDecline).
  //
  // Guarded on `pushed_read_at = readAt`: two exports of the same pair can
  // overlap and finish out of order — B's newer render wins recordPushedRender's
  // monotonic guard, then slower A opens its PR and reaches here afterwards. A
  // must NOT stamp its PR over B's render, or the sync would compare A's merge
  // against B's blob and read a preserved merge as a rewrite (Codex verify pass
  // on PR #704: the snapshot-order lookup this replaces had exactly that hole).
  // `pushed_pr_read_at` is written alongside, so the sync can tell that the PR
  // belongs to the render currently on the row: recordPushedRender advances
  // pushed_read_at for a newer render WITHOUT clearing these two columns (that
  // statement is the watermark stamp and must not depend on migration 0061), so
  // until the newer PR is stamped — or for good, if its creation fails — the
  // number here is the previous render's. Best-effort: a failed stamp leaves the
  // columns as they were, which the sync reads as "no PR on record for this
  // render → nothing to measure", never as a match or a mismatch.
  private async recordPushedPr(book: string, resource: Resource, readAt: number, prNumber: number): Promise<void> {
    try {
      await this.env.DB.prepare(
        `UPDATE book_resource_syncs SET pushed_pr_number = ?3, pushed_pr_read_at = ?4
          WHERE book = ?1 AND resource = ?2 AND pushed_read_at = ?4`,
      )
        .bind(book, resource, prNumber, readAt)
        .run();
    } catch (e) {
      console.error("export pushed-PR stamp failed (migration 0061 unapplied?)", {
        book,
        resource,
        prNumber,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  private async recordSnapshot(
    book: string,
    resource: Resource,
    branch: string | null,
    commitSha: string | null,
    rowsExported: number,
    skippedReason: string | null,
    prNumber: number | null = null,
    prError: string | null = null,
  ): Promise<void> {
    await this.env.DB.prepare(
      `INSERT INTO export_snapshots (book, resource, branch, commit_sha, rows_exported, error, pr_number, pr_error)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
    )
      .bind(book, resource, branch, commitSha, rowsExported, skippedReason, prNumber, prError)
      .run();
  }

  // Records a `book_locked:*` skip, but only when it would change the last
  // recorded outcome for this (book, resource). GET /api/exports returns only
  // the last 50 snapshot rows (exports.ts), and a locked book repeats the same
  // skip every single night — 54 books × 5 resources of book_locked would bury
  // every real, actionable skip reason (stale_master:, shrink_guard:, …) within
  // a night or two. Read failure fails TOWARD recording (never silently drops a
  // state change) rather than toward staying quiet.
  private async recordLockedSkipSnapshot(book: string, resource: Resource, reason: string): Promise<void> {
    let alreadyRecorded = false;
    try {
      const last = await this.env.DB.prepare(
        `SELECT error FROM export_snapshots WHERE book = ?1 AND resource = ?2 ORDER BY id DESC LIMIT 1`,
      )
        .bind(book, resource)
        .first<{ error: string | null }>();
      alreadyRecorded = last?.error === reason;
    } catch (e) {
      console.error("export locked-skip snapshot read failed; recording anyway", {
        book, resource, error: e instanceof Error ? e.message : String(e),
      });
      alreadyRecorded = false;
    }
    if (alreadyRecorded) return;
    await this.recordSnapshot(book, resource, null, null, 0, reason);
  }

  // Is D1 for this (book, resource) current with master? Compares master's
  // latest file-commit SHA to the book_resource_syncs watermark (what the last
  // successful sync recorded). Returns ok only when we can POSITIVELY confirm
  // freshness:
  //   - no watermark        → fresh book, nothing on master to clobber → ok.
  //   - masterSha == wm      → D1 is current → ok.
  //   - masterSha != wm      → master moved past D1 → STALE → not ok.
  //   - masterSha null (fetch failed) but watermark present → can't confirm →
  //     not ok (fail closed; a skipped night beats a silent revert).
  // Mirror of planAndStageBookResources's SHA gate, used here to gate the
  // EXPORT rather than to skip the reimport.
  private async checkMasterFreshness(
    book: string,
    resource: Resource,
  ): Promise<{
    ok: boolean;
    detail: string;
    masterSha: string | null;
    watermark: string | null;
    // #1029: the file's head commit on master is one of our export merges
    // (classifyMasterCommit, no extra fetch). Gates the lagging-master
    // suppression in shouldComputeRevertEntries.
    headIsOurExport: boolean;
  }> {
    const file = dcsResourceFile(book, resource as ReimportResource);
    // Unknown book/resource → no file to compare; don't block (shouldn't happen
    // for the five real resources).
    if (!file) return { ok: true, detail: "no_file", masterSha: null, watermark: null, headIsOurExport: false };
    const watermark = await storedResourceSha(this.env, book, resource);
    if (!watermark) return { ok: true, detail: "no_watermark", masterSha: null, watermark: null, headIsOurExport: false };
    const head = await fileHeadCommit(this.env, file.repo, file.path);
    if (!head) return { ok: false, detail: "master_sha_unknown", masterSha: null, watermark, headIsOurExport: false };
    const headIsOurExport =
      classifyMasterCommit({ sha: head.sha, message: head.message, authorEmail: head.authorEmail }).kind === "ours";
    if (head.sha === watermark) return { ok: true, detail: "current", masterSha: head.sha, watermark, headIsOurExport };

    // Master moved past the watermark. Normally that means a foreign commit
    // landed and the export must not clobber it (stale_master:master_ahead,
    // below) — but this gate runs BEFORE the export, and source_sha only
    // advances on the NEXT successful sync, so a second export shortly after
    // the FIRST one's PR merges sees exactly this: master's head is our own
    // just-merged squash commit, not a foreign edit (issue #748, measured on
    // DAN TN 2026-09-08 — a real export followed 36s later by a false
    // export_stale alert that a later sync healed on its own). Recognize it
    // the same way accountOwnPublishDecline already does for the reimport
    // side (PR #704): the head's subject carries the export PR's number,
    // which recordPushedPr stamped onto book_resource_syncs for exactly the
    // render that just merged.
    //
    // The subject/PR-number match alone is NOT proof — Door43's merge job, or
    // a manual branch edit, could land that same PR number with DIFFERENT
    // bytes (a rewrite), and treating that as "nothing to revert" would be
    // exactly the stale-D1-silently-reverts-master failure mode this whole
    // gate exists to prevent (PR #750 review). So the match is only a
    // candidate; judgeOwnPublishDecline's byte comparison against
    // pushed_blob_sha — the SAME check accountOwnPublishDecline already makes
    // for the reimport side — decides for real. Only a `preserved` verdict
    // (merge landed exactly the bytes we pushed) counts as current; anything
    // else, including `rewritten`, falls through to master_ahead unchanged.
    const pushedPr = await this.env.DB.prepare(
      `SELECT pushed_pr_number, pushed_blob_sha FROM book_resource_syncs WHERE book = ?1 AND resource = ?2`,
    )
      .bind(book, resource)
      .first<{ pushed_pr_number: number | null; pushed_blob_sha: string | null }>();
    const headCommit: MasterCommit = { sha: head.sha, message: head.message, authorEmail: head.authorEmail };
    const classifiedHead = classifyMasterCommit(headCommit);
    const ownMerge = findOurMergeForPr([classifiedHead], pushedPr?.pushed_pr_number ?? null);
    if (ownMerge.found && pushedPr?.pushed_blob_sha) {
      const mergedBlobSha = await fileBlobShaAtCommit(this.env, file.repo, file.path, head.sha);
      const judged = judgeOwnPublishDecline({
        ourMerge: ownMerge,
        mergedBlobSha,
        pushedBlobSha: pushedPr.pushed_blob_sha,
        newest: classifiedHead,
      });
      if (judged.verdict === "preserved") return { ok: true, detail: "own_publish", masterSha: head.sha, watermark, headIsOurExport };
    }

    return { ok: false, detail: "master_ahead", masterSha: head.sha, watermark, headIsOurExport };
  }

  // Banner alert when the freshness gate skips an export to avoid clobbering
  // master. Same replace-undismissed shape as recordPrFailureAlert.
  //
  // Issue #829: the remedy sentence used to assert an unmeasured cause ("the
  // pre-export sync didn't catch up; re-run the sync") for every skip, even a
  // deliberate withhold (a locked chapter, a systemic-refusal freeze, …) whose
  // own step already knows exactly why and where re-running changes nothing.
  // Reads this SAME run's withhold reason — the reimport-sync step that ran
  // moments earlier in this instance persisted it (bookReimport.ts,
  // syncWithholds.ts) — and states that measured cause instead. Absent a
  // recorded reason, says so rather than guessing one (staleSkipRemedy's `null`
  // branch). Issue #1237: a skip because Door43 did not answer
  // (`master_sha_unknown`) says that, not "D1 is behind" (staleSkipAlertMessage).
  private async recordStaleSkipAlert(
    book: string,
    resource: Resource,
    detail: string,
    masterSha: string | null,
    watermark: string | null,
    instanceId: string,
  ): Promise<void> {
    const source = `export_stale:${book}:${resource}`;
    // readSyncWithhold only trusts a row THIS run wrote — see its doc for why
    // a mismatched instanceId (a stale row from a previous night) must read
    // as "no reason recorded", not as tonight's measured cause.
    const withhold = await readSyncWithhold(this.env, book, resource, instanceId);
    const message = staleSkipAlertMessage(book, resource, detail, masterSha, watermark, withhold);
    await this.writeAlert(source, message, `${this.env.DCS_BASE_URL}/unfoldingWord`);
  }

  // Issue #1364: the freshness gate just passed for this (book, resource), so
  // an undismissed export_stale banner from an earlier night is no longer
  // true. writeAlert only replaces it when a NEW stale alert is written, so
  // without this it stood (red) after the pair exported cleanly. DELETE of the
  // undismissed row, same as the file's other export-alert clears: these rows
  // have no condition_key, so 0066's resolved_at machinery does not apply, and
  // a dismissed row stays as writeAlert's dismissal memory (issue #458).
  // Best-effort like the export_blank clear: a failed DELETE must not fail the
  // export.
  //
  // Only rows written before `gateStartedAt` (this run's gate start, unix
  // seconds): an overlapping run (a manual export alongside the nightly) can
  // see master ahead and write a NEWER stale row while this gate waits on
  // Door43, and that observation is not this run's to retire. Strict `<`
  // because created_at has one-second granularity: a row stamped in the same
  // second as the gate start may be newer, so it is kept, and the cost is an
  // old row surviving until the next passing run. Fails toward keeping the
  // alert. Assumes the Worker and D1 clocks agree to within a second.
  private async clearStaleSkipAlert(book: string, resource: Resource, gateStartedAt: number): Promise<void> {
    try {
      await this.env.DB.prepare(
        `DELETE FROM system_alerts
          WHERE username = ?1 AND source = ?2 AND dismissed_at IS NULL AND created_at < ?3`,
      )
        .bind(EXPORT_ALERT_USERNAME, `export_stale:${book}:${resource}`, gateStartedAt)
        .run();
    } catch (err) {
      console.error(`export_stale banner clear failed for ${book} ${resource}:`, err);
    }
  }

  // Fetch master's current TSV row count and decide whether this render would
  // shrink it dangerously (see export.ts exportTsvShrinkRefused). Fail closed
  // when master can't be read — a truncated master fetch now returns null,
  // verified independently of Content-Length (fetchDcsMasterText cross-checks
  // against the Gitea contents API's own size for the file; see issue #494 —
  // relying on Content-Length alone left a no-Content-Length truncated fetch
  // reading as a legitimately smaller master, which a D1 partial from the
  // SAME correlated truncation could then wave through as "no shrink"), so
  // "unreadable" rightly blocks rather than letting an unverified commit
  // through.
  //
  // `masterSha`: the caller (exportOne) already resolved master's file-commit
  // SHA a moment earlier via checkMasterFreshness, to decide whether D1 is
  // even caught up with master at all. Passing that SAME SHA through here
  // pins fetchDcsMasterText's internal size lookup AND raw fetch to the exact
  // revision the freshness gate just certified, instead of each
  // independently re-resolving "master"'s current tip — which could have
  // moved again in the moments since (round 4 codex review of PR #501 /
  // issue #485: two unpinned reads of a moving ref can describe different
  // revisions, so a truncated read of a newer, bigger file could pass a size
  // check computed against the older, smaller one). null when the freshness
  // gate had no SHA to offer (e.g. a fresh book with no watermark yet) —
  // fetchDcsMasterText then falls back to its unpinned default, same as
  // before this fix.
  //
  // The fetch is its own method (fetchTsvMaster, called inside the per-book
  // step, not a step.do of its own) so the keep-master plan can run on the
  // same bytes before this guard counts what would ship (#1424).
  // null = no master file for this book+resource.
  private async fetchTsvMaster(
    book: string,
    resource: Resource,
    masterSha: string | null,
  ): Promise<{ text: string | null; verified: boolean } | null> {
    const file = dcsResourceFile(book, resource as ReimportResource);
    if (!file) return null;
    return fetchDcsMasterTextVerified(this.env, file.repo, file.path, masterSha ?? undefined);
  }

  private async checkTsvShrink(
    book: string,
    resource: Resource,
    renderedRows: number,
    renderedContent: string,
    master: { text: string | null; verified: boolean } | null,
  ): Promise<{
    ok: boolean;
    detail: string;
    masterRows: number | null;
    explained?: number;
    unexplained?: number;
    // Master's raw TSV as passed in, and whether it is provably the whole
    // file. exportOne no longer reads these (#1424): it takes master from
    // fetchTsvMaster before calling this guard. null whenever master was
    // never actually read (no_file / master_unreadable).
    masterContent: string | null;
    masterVerified?: boolean;
  }> {
    if (!master) return { ok: true, detail: "no_file", masterRows: null, masterContent: null };
    const raw = master.text;
    const masterVerified = master.verified;
    if (raw == null) return { ok: false, detail: "master_unreadable", masterRows: null, masterContent: null };
    // Data rows = non-empty lines minus the header (mirrors parseTsv's model).
    const masterRows = Math.max(0, raw.split(/\r?\n/).filter((l) => l.length > 0).length - 1);
    if (!exportTsvShrinkRefused(renderedRows, masterRows)) {
      return { ok: true, detail: "ok", masterRows, masterContent: raw, masterVerified };
    }

    // Shrink path (rare): don't just refuse on the raw count — attribute the
    // loss. The 1CH TQ incident proved the old unconditional alert wrong:
    // every one of its 62 missing rows carried a HUMAN deletion tombstone in
    // D1 (zero unexplained residual) — a real cleanup of unhelpful genealogy
    // questions, not the twl_PSA truncated-fetch signature
    // (2,896 missing, no tombstones at all). Split "missing" into "D1
    // deliberately removed" (explained) vs "D1 simply doesn't have"
    // (unexplained) via attributeTsvShrink (export.ts).
    const lost = masterRows - renderedRows;
    const masterIds = parseTsvIds(raw);
    if (masterIds == null) {
      // Can't parse master's ID column — never let an unreadable body
      // "explain" a shrink. Fall back to the original count-only refusal.
      return { ok: false, detail: `shrink_${lost}_of_${masterRows}_ids_unreadable`, masterRows, masterContent: raw, masterVerified };
    }

    // Defect 5: fail closed on a master file that itself contains duplicate
    // row IDs (this repo has real history of it — the ISA 48 delete+duplicate
    // incident, the digit-first row-id collision bug). attributeTsvShrink's
    // own bookkeeping collapses masterIds to a Set, so a duplicated id would
    // otherwise be silently counted once — e.g. 464 lines / 402 unique ids,
    // all 402 live, reads as "62 missing, 0 unexplained" and ships, deleting
    // 62 lines unattended. If those duplicate lines carry DIFFERENT content
    // under a colliding id, that's a silent loss of real notes. Attribution
    // is only meaningful when master's IDs are unique in the first place, and
    // a duplicate-id master is itself a defect a human should look at — so
    // refuse before ever calling attributeTsvShrink. Keep the `shrink_` prefix
    // so the allowShrink override gate still recognizes this as a shrink.
    const dupCount = countDuplicateMasterIds(masterIds);
    if (dupCount > 0) {
      return {
        ok: false,
        detail: `shrink_${lost}_of_${masterRows}_master_duplicate_ids_${dupCount}`,
        masterRows,
        masterContent: raw, masterVerified,
      };
    }

    // FIX 1: attribute against the render's OWN ids, not a second D1 read.
    // built.rowCount was captured much earlier in exportOne (before the R2
    // put, contributor lookup, freshness fetch, and the master fetch above),
    // so a fresh D1 query here would be reading D1 at a DIFFERENT point in
    // time than the render — a race that can silently ship the wrong
    // decision (see attributeTsvShrink's `renderedIds` doc comment in
    // export.ts for the concrete scenario). The render itself is the
    // authoritative answer to "is this row in what we're about to commit",
    // so parse the render's ids directly instead.
    //
    // A disagreement here is an inconsistency in OUR OWN render, not a
    // shrink against master — refuse with a detail that deliberately does
    // NOT start with `shrink_` (see the call site in exportOne / FIX 2) so
    // the allowShrink override — which only speaks to "yes, this deletion
    // was intentional" — can never bypass a render that disagrees with
    // itself.
    const renderedIds = parseTsvIds(renderedContent);
    if (renderedIds == null) {
      return { ok: false, detail: "render_ids_unreadable", masterRows, masterContent: raw, masterVerified };
    }
    if (renderedIds.length !== renderedRows) {
      return {
        ok: false,
        detail: `render_inconsistent_${renderedIds.length}_vs_${renderedRows}`,
        masterRows,
        masterContent: raw, masterVerified,
      };
    }

    const table = resource === "tn" ? "tn_rows" : resource === "tq" ? "tq_rows" : "twl_rows";
    const selectTrashed = resource === "tn" ? ", trashed_at" : "";
    const stateRows = await this.env.DB.prepare(
      `SELECT id, deleted_at${selectTrashed} FROM ${table} WHERE book = ?1`,
    )
      .bind(book)
      .all<{ id: string; deleted_at: number | null; trashed_at?: number | null }>();

    // book = ?2 only — no `OR book IS NULL`. The 4-char row ids are unique
    // per book, not globally (migration 0015_composite_row_id.sql), so a
    // pre-0017 book-IS-NULL entry for a delete in one book could credit a
    // same-id row in a different book. This fails closed instead: an
    // uncredited pre-0017 entry just leaves that row unexplained, and
    // pre-0017 entries are purged anyway by the 180-day edit_log retention
    // sweep (index.ts:332-334).
    //
    // `id` (edit_log's own autoincrement PK) is selected so attributeTsvShrink
    // can pick each row_key's newest entry itself (Defect 6) — correctness no
    // longer depends on this query's ordering. ORDER BY id ASC is kept anyway
    // (harmless, and it keeps the intent legible).
    // user_id is selected alongside source so attributeTsvShrink's
    // isHumanIntentRemoval (#580) can judge a repair-script tombstone by
    // whether a real person is attributed to it, rather than by the source
    // string's name.
    const removalsRs = await this.env.DB.prepare(
      `SELECT row_key, source, user_id, id FROM edit_log
        WHERE kind = ?1 AND book = ?2 AND action IN ('delete', 'trash')
        ORDER BY id ASC`,
    )
      .bind(resource, book)
      .all<{ row_key: string; source: string | null; user_id: number | null; id: number }>();

    const { explained, unexplained } = attributeTsvShrink({
      masterIds,
      renderedIds,
      rowStates: stateRows.results,
      removals: removalsRs.results,
      resource: resource as "tn" | "tq" | "twl",
    });

    // No separate "does this guard's D1 read agree with the render" check is
    // needed anymore: attributeTsvShrink derives liveCount directly from
    // `renderedIds`, which is already verified against `renderedRows` above.
    // The race the old cross-check existed for (a second, later D1 read
    // disagreeing with the render) is closed by construction — see
    // `renderedIds` in attributeTsvShrink's doc comment (export.ts).

    // Ship ONLY when unexplained === 0 — never re-judge exportTsvShrinkRefused
    // a second time here. We are already inside the branch where the count
    // guard refused, so gating on unexplained === 0 can only ever RELAX that
    // refusal, never newly block an export that ships today: "we can account
    // for every single missing row" is the only bar that justifies deleting
    // rows from master. (The old code re-judged
    // exportTsvShrinkRefused(masterRows - unexplained, masterRows), which
    // inherited the 25-row/5% floor onto unexplained rows and let up to 25
    // UNEXPLAINED rows — the truncation signature itself — ship silently.)
    if (unexplained === 0) {
      // A durable notice this run auto-credited deletions belongs in
      // wrangler tail, in the same spirit as the allowShrink override log
      // above — a night where the guard let a real shrink through should be
      // visible, even though nothing here needed a human.
      console.log(
        `export: shrink guard auto-credited ${explained} human deletion(s) for ${book} ${resource} ` +
          `(${lost} of ${masterRows} missing) — proceeding`,
      );
      return {
        ok: true,
        detail: `shrink_${lost}_of_${masterRows}_explained_${explained}`,
        masterRows,
        explained,
        unexplained,
        masterContent: raw, masterVerified,
      };
    }
    return {
      ok: false,
      detail: `shrink_${lost}_of_${masterRows}_unexplained_${unexplained}`,
      masterRows,
      explained,
      unexplained,
      masterContent: raw, masterVerified,
    };
  }

  // Fetch master's current USFM and decide whether this ULT/UST render would
  // silently drop \zaln word alignment (the 1CH 4:21 / NUM 24 signature; see
  // export.ts usfmAlignmentShrinkRefused). Fail closed when master can't be
  // read — a truncated master fetch returns null, verified independently of
  // Content-Length the same way checkTsvShrink's fetch is (see issue #494 and
  // fetchDcsMasterText in dcsSources.ts), and an unverifiable master must
  // block rather than let an unchecked render through.
  //
  // `masterSha`: same pinning rationale as checkTsvShrink above — pass the
  // SHA the freshness gate already resolved for this (book, resource) rather
  // than letting this fetch independently re-resolve "master" a second time.
  private async checkUsfmAlignmentShrink(
    book: string,
    resource: Resource,
    renderedUsfm: string,
    masterSha: string | null,
  ): Promise<{
    ok: boolean;
    detail: string;
    offenders?: AlignmentShrinkResult["offenders"];
    // Master's raw USFM, exactly as fetched above — carried out so the caller
    // (exportOne) can build the export-revert report (export.ts's
    // usfmRevertReport) WITHOUT a second fetch. null whenever master was
    // never actually read (no_file / master_unreadable).
    masterContent: string | null;
    // #1412: masterContent is provably the whole file (pinned sha, size
    // matched), the same flag checkTsvShrink carries for #1415.
    masterVerified?: boolean;
  }> {
    const file = dcsResourceFile(book, resource as ReimportResource);
    if (!file) return { ok: true, detail: "no_file", masterContent: null };
    const fetched = await fetchDcsMasterTextVerified(this.env, file.repo, file.path, masterSha ?? undefined);
    const masterUsfm = fetched.text;
    if (masterUsfm == null) return { ok: false, detail: "master_unreadable", masterContent: null };
    return this.alignmentShrinkVerdict(renderedUsfm, masterUsfm, fetched.verified);
  }

  // The alignment backstop's alert and cleanup for one verdict, without the
  // block decision: clears the sticky indicator on a measured clean pass,
  // records the alert on loss, and returns the loss severity (null when
  // clean). Shared by exportOne's normal path and the keep-master verse
  // refusal (#1412 review A4), which returns before that path.
  private async reportAlignmentVerdict(
    book: string,
    resource: Resource,
    guard: { ok: boolean; detail: string; offenders?: AlignmentShrinkResult["offenders"] },
    // pushed:false: another guard already refused tonight's push, so the
    // alert and log must not say the book ships (#1434).
    { pushed = true }: { pushed?: boolean } = {},
  ): Promise<{ block: boolean; reason: string } | null> {
    if (guard.ok && guard.detail === "ok") {
      // Checked this book+resource against master and found no alignment
      // loss — clear any stale rows a PAST export's loss left behind so the
      // app's sticky indicator goes away. `detail === "ok"` (not just
      // `guard.ok`) excludes "no_file" (the book has no ult/ust file at
      // all, so nothing was actually checked) from counting as clean.
      await this.clearAlignmentAttention(book, resource);
      // The banner too: it was only ever replaced by the next night that
      // found loss again, so an old one outlived the loss it named (#1434 A2).
      await this.clearExportAlert(`export_align_shrink:${book}:${resource}`);
    }
    if (guard.ok) return null;
    const severity = classifyAlignmentLossSeverity(guard.offenders ?? []);
    await this.recordAlignmentShrinkSkipAlert(book, resource, guard.detail, guard.offenders ?? [], severity.block, !pushed);
    if (!severity.block && !pushed) {
      console.log(
        `export: not pushing ${book} ${resource} tonight (another guard refused it); also found translator-scale ` +
          `alignment loss (${severity.reason}; ${guard.detail}) — alerted`,
      );
    } else if (!severity.block) {
      // A night where the guard found loss and shipped anyway should be
      // visible in the log, not only in a dismissible banner.
      console.log(
        `export: shipping ${book} ${resource} despite translator-scale alignment loss ` +
          `(${severity.reason}; ${guard.detail}) — alerted, not blocked`,
      );
    }
    return severity;
  }

  // The verdict half of checkUsfmAlignmentShrink, on a master already read.
  // Also re-run on the render the keep-master verse guard produced (#1412).
  private alignmentShrinkVerdict(
    renderedUsfm: string,
    masterUsfm: string,
    masterVerified: boolean,
  ): {
    ok: boolean;
    detail: string;
    offenders?: AlignmentShrinkResult["offenders"];
    masterContent: string | null;
    masterVerified?: boolean;
  } {
    const result = usfmAlignmentShrinkRefused(renderedUsfm, masterUsfm);
    if (result.refused) {
      const sample = result.offenders
        .slice(0, 5)
        .map((o) => {
          const shown = o.lostWords.slice(0, 3).map((w) => `"${w}"`).join(",");
          const extra = o.lostWords.length - 3;
          const more = extra > 0 ? ` (+${extra} more)` : "";
          return `${o.ref}: lost alignment on ${shown}${more}`;
        })
        .join("; ");
      return {
        ok: false,
        detail: `align_loss_${result.offenders.length}:${sample}`,
        offenders: result.offenders,
        masterContent: masterUsfm,
        masterVerified,
      };
    }
    // Master fetched but did not parse: nothing was compared, so this must
    // not surface as detail:"ok" — that detail is what authorizes
    // clearAlignmentAttention, and an absent measurement must never erase
    // prior evidence (STATE.md). Ship decision unchanged (ok:true, as
    // designed for an unprovable loss); only the "measured clean" claim goes.
    if (result.masterUnparseable) {
      return { ok: true, detail: "master_unparseable", masterContent: masterUsfm, masterVerified };
    }
    return { ok: true, detail: "ok", masterContent: masterUsfm, masterVerified };
  }

  // Banner alert when the alignment-shrink backstop finds an ULT/UST verse that
  // lost \zaln alignment. Same replace-undismissed shape as
  // recordShrinkSkipAlert. `blocking` says whether the export was actually
  // withheld — translator-scale loss ships and gets a `warning` banner, so it
  // must not claim the book was blocked, and it must not shout `error` at
  // Benjamin for a word somebody forgot to drag.
  private async recordAlignmentShrinkSkipAlert(
    book: string,
    resource: Resource,
    detail: string,
    offenders: AlignmentShrinkResult["offenders"],
    blocking: boolean,
    notPushed = false,
  ): Promise<void> {
    const source = `export_align_shrink:${book}:${resource}`;
    const label = `${book} ${resource.toUpperCase()}`;
    const provenance = await this.readOffenderProvenance(book, resource, offenders);
    // Every case that must NOT share generic "lost alignment, re-align it"
    // wording — fetch failure, our own broken render, collateral de-alignment,
    // out-of-sync D1 — is enumerated once, with its rationale, above
    // buildAlignmentShrinkAlertMessage in export.ts. None of it changes the
    // refusal decision above, only what the alert says.
    const message = buildAlignmentShrinkAlertMessage({
      label,
      book,
      resource,
      detail,
      offenders,
      provenance,
      blocking,
      notPushed,
    });
    await this.writeAlert(
      source,
      message,
      `${this.env.DCS_BASE_URL}/unfoldingWord`,
      blocking ? "error" : "warning",
    );
    await this.recordAlignmentAttention(book, resource, offenders, provenance);
  }

  // Persist this export's alignment-shrink offenders so the app can render a
  // sticky per-book indicator that survives page reloads (system_alerts above
  // is dismissible and per-user; this isn't). Replace-all per (book,resource):
  // delete then re-insert, same pattern as writeAlert's undismissed-replace,
  // so a book that stops offending goes quiet the next time this fires. Best
  // effort — like writeAlert, a telemetry write must never fail or retry the
  // export, so this is try/catch + console.error, not awaited-critical.
  private async recordAlignmentAttention(
    book: string,
    resource: Resource,
    offenders: AlignmentShrinkResult["offenders"],
    provenance: Map<string, OffenderProvenance>,
  ): Promise<void> {
    // Drop the synthetic `ref: "*"` sentinels (export.ts's unparseable_render /
    // empty_render). They mean OUR OWN render was broken, so no verse was ever
    // compared against master — they are not per-verse evidence, they aren't
    // navigable, and the read endpoint filters them out anyway. Treating them
    // as a snapshot would replace real findings with a row nobody can act on,
    // which is the same erasure the empty-list guard below prevents.
    const perVerse = offenders.filter((o) => o.ref !== "*");
    // An EMPTY offender list here never means "measured and clean" — the clean
    // case is handled by clearAlignmentAttention on the `detail === "ok"` path.
    // It means the guard failed without per-verse detail (master_unreadable:
    // DCS wouldn't give us a readable master), so nothing was compared. Writing
    // the snapshot anyway would DELETE yesterday's real findings and insert
    // nothing, erasing known-broken verses on a night we learned nothing —
    // the export blocks, but the sticky indicator would go quiet, which is
    // exactly the "unmeasured outcome presented as evidence" failure this
    // file's alert wording was already fixed for. Keep the prior evidence.
    if (perVerse.length === 0) return;
    try {
      const statements = [
        this.env.DB.prepare(`DELETE FROM alignment_attention WHERE book = ?1 AND resource = ?2`).bind(
          book,
          resource,
        ),
        ...perVerse.map((o) =>
          this.env.DB.prepare(
            // OR REPLACE, not plain INSERT: the batch is one transaction, so a
            // single duplicate ref in `offenders` would violate the unique
            // index, roll the whole snapshot back, and leave the indicator
            // silently serving the PREVIOUS export's rows with nothing but a
            // console.error. A repeated ref should cost us that one row, not
            // the whole book's findings.
            `INSERT OR REPLACE INTO alignment_attention (book, resource, ref, lost_words, provenance)
             VALUES (?1, ?2, ?3, ?4, ?5)`,
          ).bind(book, resource, o.ref, JSON.stringify(o.lostWords), provenance.get(o.ref) ?? null),
        ),
      ];
      // Batched (not one .run() per offender) — this file has already hit
      // Cloudflare's ~1000-subrequest cap once (see the pre-export sync
      // comment above); a book with many offenders must not repeat that.
      await this.env.DB.batch(statements);
    } catch (e) {
      console.error("export alignment attention write failed", {
        book,
        resource,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  // Clear stale alignment_attention rows for a book+resource that was
  // re-checked against master and found clean. This is the only place rows
  // disappear outside of a fresh offender list replacing them — without it,
  // a translator who fixes every flagged verse would never see the sticky
  // indicator go away. Best-effort, same rationale as recordAlignmentAttention.
  private async clearAlignmentAttention(book: string, resource: Resource): Promise<void> {
    try {
      await this.env.DB.prepare(`DELETE FROM alignment_attention WHERE book = ?1 AND resource = ?2`)
        .bind(book, resource)
        .run();
    } catch (e) {
      console.error("export alignment attention clear failed", {
        book,
        resource,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  // Persist this export's "we overwrote something on master" findings
  // (export.ts's usfmRevertReport / tsvRevertReport) so a maintainer's
  // hand-edit that our render just superseded is visible without waiting for
  // a complaint (see PR #417). Replace-all per (book,resource): DELETE first,
  // then re-insert in REVERT_WRITE_BATCH-sized chunks (same convention as
  // bookReimport.ts's WRITE_BATCH). Called ONLY when there is at least one
  // entry to record — an empty list here never means "measured and clean"
  // (that's clearExportReverts's job on the genuinely-zero-diff path); see
  // recordAlignmentAttention's own comment for why an empty-list write would
  // erase real prior findings.
  //
  // Returns whether the table now reflects `entries` in full, so the caller
  // can decide what the operator-facing alert is allowed to claim. This used
  // to be one `this.env.DB.batch([DELETE, ...INSERTs])` call — one statement
  // per entry plus the DELETE, all in a single transaction — which is exactly
  // what the comment above the old INSERT (this file's OR-REPLACE-avoids-
  // rollback idiom) assumed: one atomic unit, so any oversized report would
  // throw and the `catch` below would silently log it while the alert still
  // told the operator the report was recorded. There is no single-transaction
  // way to keep that atomicity AND stay under D1's per-batch statement cap, so
  // this now chunks under a per-(book,resource) generation claim. Every DELETE
  // and INSERT rechecks the claim, so an overlapping older workflow cannot
  // erase or mix rows into a newer snapshot. A chunk failure remains a visible
  // partial write: the caller receives `failed` and raises the distinct
  // persistence condition rather than claiming the report is complete.
  private async claimExportRevertGeneration(
    book: string,
    resource: Resource,
    generation: string,
    observedAt: number,
  ): Promise<"claimed" | "superseded" | "failed"> {
    try {
      const result = await this.env.DB.prepare(CLAIM_EXPORT_REVERT_GENERATION_SQL)
        .bind(book, resource, generation, observedAt)
        .run();
      return (result.meta?.changes ?? 0) > 0 ? "claimed" : "superseded";
    } catch (e) {
      console.error("export revert generation claim failed", {
        book,
        resource,
        error: e instanceof Error ? e.message : String(e),
      });
      return "failed";
    }
  }

  private async recordExportReverts(
    book: string,
    resource: Resource,
    entries: Array<UsfmRevertEntry | TsvRevertEntry>,
    // #1243: the entries the lineage partition labelled probably ours; each
    // row's probably_ours column is 1 for these, 0 for the rest.
    probablyOurs: ReadonlySet<UsfmRevertEntry | TsvRevertEntry>,
    generation: string,
    observedAt: number,
  ): Promise<"recorded" | "superseded" | "failed"> {
    if (entries.length === 0) return "recorded";
    const claim = await this.claimExportRevertGeneration(book, resource, generation, observedAt);
    if (claim !== "claimed") return claim;
    try {
      await this.env.DB.prepare(DELETE_EXPORT_REVERTS_FOR_GENERATION_SQL)
        .bind(book, resource, generation, observedAt)
        .run();
    } catch (e) {
      console.error("export revert report delete failed", {
        book,
        resource,
        error: e instanceof Error ? e.message : String(e),
      });
      // Old rows (if any) are left standing — stale, but not silently wrong:
      // the caller must not claim this run's findings were recorded.
      return "failed";
    }
    for (let i = 0; i < entries.length; i += REVERT_WRITE_BATCH) {
      const slice = entries.slice(i, i + REVERT_WRITE_BATCH);
      try {
        await this.env.DB.batch(
          slice.map((e) =>
            this.env.DB.prepare(
              // OR REPLACE: each chunk's `.batch()` is still one transaction,
              // so a duplicate ref within THIS chunk would otherwise violate
              // the unique index and roll back the rest of the chunk — same
              // rationale as recordAlignmentAttention's INSERT.
              INSERT_EXPORT_REVERT_FOR_GENERATION_SQL,
            ).bind(
              book,
              resource,
              e.ref,
              e.class,
              "fields" in e && e.fields ? JSON.stringify(e.fields) : null,
              generation,
              observedAt,
              probablyOurs.has(e) ? 1 : 0,
            ),
          ),
        );
      } catch (e) {
        console.error("export revert report insert batch failed", {
          book,
          resource,
          chunkStart: i,
          chunkSize: slice.length,
          error: e instanceof Error ? e.message : String(e),
        });
        return "failed";
      }
    }
    try {
      const current = await this.env.DB.prepare(SELECT_EXPORT_REVERT_GENERATION_SQL)
        .bind(book, resource, generation, observedAt)
        .first<{ ok: number }>();
      return current ? "recorded" : "superseded";
    } catch (e) {
      console.error("export revert generation verify failed", {
        book,
        resource,
        error: e instanceof Error ? e.message : String(e),
      });
      return "failed";
    }
  }

  // Record the render we just handed to Door43 for this (book, resource)
  // (migration 0048's pushed_blob_sha / pushed_read_at) so a LATER sync
  // can recognize master's movement as our own merged publish instead of as a
  // foreign edit. This is the export half of the AMOS revert fix; the sync half
  // is bookReimport.ts's own-publish recognition. See ownPublish.ts for why
  // bytes (a git blob SHA) and not commit authorship/message.
  //
  // `giteaBlobSha` is Gitea's own reported blob sha for the same file
  // (DcsCommitResult.contentSha). We deliberately store OUR locally computed
  // hash, not Gitea's, so both sides of the later comparison come from the same
  // function and the recognition can't be broken by a provider quirk — but we
  // compare the two and log any disagreement, because that disagreement would
  // silently make recognition never fire, and a silent never-fires is precisely
  // how the original watermark bug hid for months.
  //
  // `confirmMaster` also stamps 0045's master_confirmed_at in the SAME statement —
  // see the merged-write rationale at the call site. Both facts come from one
  // commitToDcs result and land on one row, so they cost one write, not two.
  //
  // MONOTONICITY, and why the two guards must stay independent. Both columns move
  // forward only, for the reason stampMasterConfirmed's FIX 7 gives: `readAt` is an
  // earlier D1-read timestamp, not write-time, so two overlapping export instances
  // can arrive here out of order and a slower one must not drag either value
  // backwards. But they are guarded SEPARATELY, via CASE/MAX expressions rather
  // than a shared WHERE clause. A shared clause was the tempting shape and it is
  // wrong: a stale pushed_read_at would then also suppress a perfectly legitimate
  // master_confirmed_at stamp, quietly reintroducing the missed-watermark bug this
  // whole change exists to fix. The CASE on pushed_blob_sha uses the same condition
  // as the MAX on pushed_read_at, so those two never disagree about which render
  // they describe.
  //
  // Best-effort throughout: a failure here costs the next sync its recognition (it
  // falls back to the pre-existing merge), which must never fail the export itself.
  private async recordPushedRender(
    book: string,
    resource: Resource,
    content: string,
    readAt: number,
    // P1.3: MAX(edit_log.id) at this render's D1 read (built.editBoundary). Stored
    // as pushed_edit_id alongside pushed_read_at (the same render) and stamped as
    // master_confirmed_edit_id on the same confirmMaster gate as
    // master_confirmed_at. null only when edit_log is empty.
    editBoundary: number | null,
    // #790: R2 object containing these exact render bytes. Guarded by the
    // same pushed_read_at comparison as the blob/read/edit trio below.
    r2Key: string,
    giteaBlobSha: string,
    confirmMaster: boolean,
  ): Promise<void> {
    try {
      const blobSha = await gitBlobSha(content);
      // Cross-check our locally computed blob sha against Gitea's own, since a
      // silent disagreement would make recognition never fire — the exact shape of
      // failure that let the original bug hide. `contentSha` is legitimately "" for
      // some commitToDcs outcomes (a branch that already held identical content
      // returns `existingSha ?? ""`), which is an ABSENT check, not a passing one;
      // log that distinctly so nobody reads silence as agreement.
      if (!giteaBlobSha) {
        console.log(`export: no Door43 blob sha to cross-check for ${book} ${resource} (storing ours unverified)`);
      } else if (giteaBlobSha !== blobSha) {
        console.warn("export pushed-render blob sha disagrees with Door43's", {
          book,
          resource,
          ours: blobSha,
          dcs: giteaBlobSha,
        });
      }
      const result = await this.env.DB.prepare(
        RECORD_PUSHED_RENDER_SQL,
      )
        .bind(book, resource, blobSha, readAt, confirmMaster ? 1 : 0, editBoundary, r2Key)
        .run();
      if ((result.meta?.changes ?? 0) === 0) {
        // No book_resource_syncs row yet. UPDATE-only is deliberate (origin is NOT
        // NULL with no default — migration 0028), and nothing exports before it is
        // imported, so this is not expected; it just leaves this pair without a
        // record until a later run, the same fail-closed default this table relies
        // on elsewhere ("a missing row means never skip").
        console.log(`export: pushed-render record skipped, no book_resource_syncs row for ${book} ${resource}`);
      }
    } catch (e) {
      console.error("export pushed-render record failed", {
        book,
        resource,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  // Clear stale export_reverts rows for a book+resource with nothing to report
  // this run — distinct from "we never compared" (master unreadable), which
  // must NOT clear yesterday's real findings. Callers are responsible for only
  // invoking this when master was readable AND there is nothing to report.
  //
  // Two ways to reach "nothing to report", both legitimate: the comparison ran
  // and found zero reverts, or shouldComputeRevertEntries declined to compute
  // because master still holds our own last publish, so any difference is our
  // own work and there is nothing of anyone else's to record. Either way the
  // clear states something measured — and the rows are replaced wholesale on
  // every reporting night anyway (recordExportReverts opens with the same
  // DELETE), so a suppressed night destroys nothing a normal night would keep.
  private async clearExportReverts(
    book: string,
    resource: Resource,
    generation: string,
    observedAt: number,
  ): Promise<"recorded" | "superseded" | "failed"> {
    const claim = await this.claimExportRevertGeneration(book, resource, generation, observedAt);
    if (claim !== "claimed") return claim;
    try {
      await this.env.DB.prepare(DELETE_EXPORT_REVERTS_FOR_GENERATION_SQL)
        .bind(book, resource, generation, observedAt)
        .run();
      const current = await this.env.DB.prepare(SELECT_EXPORT_REVERT_GENERATION_SQL)
        .bind(book, resource, generation, observedAt)
        .first<{ ok: number }>();
      return current ? "recorded" : "superseded";
    } catch (e) {
      console.error("export revert report clear failed", {
        book,
        resource,
        error: e instanceof Error ? e.message : String(e),
      });
      return "failed";
    }
  }

  private async resolveExportRevertPersistence(
    book: string,
    resource: Resource,
    generation: string,
    observedAt: number,
  ): Promise<void> {
    try {
      await this.env.DB.prepare(RESOLVE_EXPORT_REVERT_PERSISTENCE_FOR_GENERATION_SQL)
        .bind(
          EXPORT_ALERT_USERNAME,
          `export_revert_persistence:${book}:${resource}`,
          observedAt,
          book,
          resource,
          generation,
        )
        .run();
    } catch (e) {
      // This is banner housekeeping after the DCS commit. Never retry an
      // already-successful publish because the best-effort clear failed.
      console.error("export revert persistence alert clear failed", {
        book,
        resource,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  private async recordExportRevertPersistenceFailure(
    book: string,
    resource: Resource,
    detail: string,
    observedAt: number,
  ): Promise<void> {
    const label = `${book} ${resource.toUpperCase()}`;
    try {
      await reconcileReviewAlert(this.env, {
        username: EXPORT_ALERT_USERNAME,
        source: `export_revert_persistence:${book}:${resource}`,
        conditionKey: reviewConditionKey("export_revert_persistence", { book, resource }, { writeFailed: true }),
        message:
          `${label}: export-revert reporting failed to ${detail} (see worker logs for the D1 error) — ` +
          `the report may now be missing rows or stale. This does not block the export.`,
        severity: "warning",
        linkUrl: `${this.env.DCS_BASE_URL}/unfoldingWord`,
        observedAt,
      });
    } catch (e) {
      console.error("export revert persistence alert failed", {
        book,
        resource,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  // #871: a foreign commit landed on master between checkMasterFreshness
  // pinning its head SHA and commitToDcs finishing its several DCS round
  // trips. Every snapshot this run captured — the shrink/alignment guards'
  // master content, the blob sha shouldComputeRevertEntries compares — is
  // pinned to the now-stale SHA, so the revert report built below from it
  // diffs against bytes that predate the foreign commit and can miss it or
  // blame unrelated rows. This says so directly, as an ADDITIONAL signal
  // alongside that report, not instead of it (see the long comment at the
  // call site for why suppressing the report would be its own bug).
  // severity "warning", same as recordExportRevertReport: this never blocks
  // the export (already shipped by the time this fires) or claims a cause
  // beyond what was measured — only that master moved and by how much.
  //
  // Deliberately never auto-cleared. A "review" alert here follows the
  // sibling skip/guard alerts' convention (recordHardRejectAlert,
  // recordAlignmentShrinkSkipAlert, …): it names an action a human needs to
  // take and stays until a human dismisses it. recordStaleSkipAlert's
  // export_stale banner is now the exception (issue #1364): it is cleared
  // when the freshness gate passes for that pair, because a stale skip pushed
  // nothing and a gate pass is the same authority the export uses to push.
  // This revert-race alert has no such measurement and still is not. An
  // earlier revision auto-deleted this banner on the next run that didn't
  // re-detect a race — which is unsafe twice over: (a) "didn't re-detect"
  // includes "couldn't compare" (no watermark, a transient Door43 read
  // failure), which must never read as "confirmed resolved"; and (b) even a
  // genuinely confirmed-clean comparison deleting the ONE record of a race
  // that needed a human's attention, with nothing else tracking it, is the
  // same failure shape this file elsewhere calls out: "a durable record
  // that lies about a destructive action is worse than none." Leaving it
  // standing costs one extra dismiss-click; auto-clearing it risks losing
  // the only trace of a silently overwritten hand-edit.
  private async recordExportRevertRaceAlert(
    book: string,
    resource: Resource,
    branch: string,
    pinnedSha: string | null,
    foreignSha: string,
  ): Promise<void> {
    const source = exportRevertRaceAlertSource(book, resource, pinnedSha, foreignSha);
    const label = `${book} ${resource.toUpperCase()}`;
    const pinned = (pinnedSha ?? "unknown").slice(0, 8);
    const foreign = foreignSha.slice(0, 8);
    // Not "this self-heals tomorrow": branch `branch`'s PUT carries this
    // run's full render, built from content that predates `foreignSha`. If
    // that foreign commit touched this same file, this run's own PR is at
    // risk of overwriting it once Door43's merge bot merges `branch` —
    // whether the branch was rebased onto master before or after
    // `foreignSha` landed, this render still doesn't contain it either way.
    // Once that merge happens, tomorrow's freshness gate reads it as our
    // own publish and never flags it again — so a human has to look at
    // this one, now, not wait for it to resurface. The export-revert report
    // for this run is still built and still correct for what it measures
    // (the diff against the PINNED snapshot); it simply cannot see
    // `foreignSha`.
    const message =
      `${label}: master moved from ${pinned} to ${foreign} while tonight's export was running, between the ` +
      `freshness check and the DCS commit — a hand-edit may have landed there. This does NOT self-heal: branch ` +
      `\`${branch}\`'s PUT carries this run's full render, built without ${foreign}'s content, so if ${foreign}'s ` +
      `commit touched ${book} ${resource.toUpperCase()}, this run's own PR risks overwriting it once Door43's ` +
      `merge bot merges \`${branch}\` (minutes away, maybe already done) — after which tomorrow's freshness gate ` +
      `reads that merge as our own publish and never flags it. Diff ${pinned}..${foreign} on Door43 now; if it ` +
      `touched this file, recover it from git history after the merge. (The export-revert report for this run ` +
      `still ran against the ${pinned} snapshot — valid for what it covers, it just cannot see ${foreign}.)`;
    await this.writeAlert(source, message, `${this.env.DCS_BASE_URL}/unfoldingWord`, "warning");
  }

  // Build and record the export-revert report for one (book,resource), then
  // write a non-blocking, observational alert naming only what was measured
  // (class breakdown + refs) — never a cause, per this file's established
  // "state only a cause you measured" discipline (see the comment above
  // buildAlignmentShrinkAlertMessage). severity is "warning" ("info" for the
  // #1231 probably-ours record): this never blocks the export, so it must
  // never read as "error". kind is
  // "record" (issue #535): "master moved because we exported, as expected"
  // is nothing to decide, so it belongs in the admin panel's activity log,
  // not a personal alert.
  private async recordExportRevertReport(
    book: string,
    resource: Resource,
    kind: "usfm" | "tsv",
    report: {
      attention: Array<UsfmRevertEntry | TsvRevertEntry>;
      probablyOurs: Array<UsfmRevertEntry | TsvRevertEntry>;
      // #1419: the probablyOurs rows the imported-head partition labelled
      // (the rest are lineage-labelled); planRevertReportAlerts words each
      // group with its own reason.
      importedHead?: { importedSha: string; rows: ReadonlyArray<UsfmRevertEntry | TsvRevertEntry> };
    },
    mechanical: boolean,
    branch: string,
    generation: string,
    observedAt = Date.now(),
  ): Promise<void> {
    // #1231: export_reverts records EVERY entry, attention and probablyOurs
    // alike; nothing is hidden there. Each row's probably_ours column (#1243)
    // and the alerts below tell them apart.
    const entries = [...report.attention, ...report.probablyOurs];
    if (entries.length === 0) {
      const cleared = await this.clearExportReverts(book, resource, generation, observedAt);
      if (cleared === "recorded") {
        await this.resolveExportRevertPersistence(book, resource, generation, observedAt);
      } else if (cleared === "failed") {
        await this.recordExportRevertPersistenceFailure(book, resource, "clear the previous export-revert rows", observedAt);
      }
      return;
    }
    const recorded = await this.recordExportReverts(
      book,
      resource,
      entries,
      new Set(report.probablyOurs),
      generation,
      observedAt,
    );
    if (recorded === "failed") {
      // recordExportReverts already logged the underlying error; the alert
      // must not go on to claim these findings were recorded (see its own
      // comment on why a failed/partial write must not read as success).
      await this.recordExportRevertPersistenceFailure(
        book,
        resource,
        `write ${entries.length} computed finding(s) to export_reverts`,
        observedAt,
      );
      return;
    }
    if (recorded === "superseded") return;
    await this.resolveExportRevertPersistence(book, resource, generation, observedAt);
    // export_revert and mechanical_overwrite name `attention` rows only, so a
    // night whose every row is probablyOurs writes neither; probablyOurs gets
    // one quiet "info" record (revert_probably_ours). See
    // planRevertReportAlerts. The mechanical_overwrite alert's own caveats
    // live on mechanicalOverwriteAlert in export.ts (the 2026-08-10 1CH
    // incident; "mechanical" does not prove someone else's edit). writeAlert
    // is best-effort, so a failed alert write never fails the export.
    const alerts = planRevertReportAlerts({
      book,
      resource,
      kind,
      attention: report.attention,
      probablyOurs: report.probablyOurs,
      mechanical,
      branch,
      generation,
      importedHead: report.importedHead,
    });
    for (const a of alerts) {
      await this.writeAlert(
        a.source,
        a.message,
        `${this.env.DCS_BASE_URL}/unfoldingWord`,
        a.severity,
        "record",
        a.eventKey,
        { book, resource, generation, observedAt },
      );
    }
  }

  // Who owns each offending verse in D1, keyed by the offender's ref. Reads
  // `verses.updated_by` (ownership) alongside bookReimport.ts's `latest_source`
  // sub-select (which of the sync / the AI / a person wrote it last) — see
  // offenderProvenanceFromLog for why ownership has to win over last-writer.
  //
  // Every path that does NOT produce a measurement records `not_checked`
  // rather than leaving the ref to default to `unknown`: a query failure, an
  // unparseable ref, a verse past the cap. "We never looked" and "the edit_log
  // has nothing" are different sentences in the alert, and only the second is
  // a finding.
  private async readOffenderProvenance(
    book: string,
    resource: Resource,
    offenders: AlignmentShrinkResult["offenders"],
  ): Promise<Map<string, OffenderProvenance>> {
    const out = new Map<string, OffenderProvenance>();
    // Only sequence-CHANGED offenders are ever bucketed by provenance, so spend
    // the cap on them — a book-wide collateral de-alignment would otherwise
    // burn all 25 lookups on verses whose wording never consults the result.
    const candidates = offenders.filter((o) => !o.sequenceUnchanged).map((o) => o.ref);
    // A verse-bridge offender's ref is `chapter:start-end` (verseAlignStats
    // keeps the USFM verse key verbatim), but D1 keys the row by the START
    // verse alone — so match the bridge and take its start rather than
    // dropping every bridged verse. Anything else (e.g. a `6a` verse key) is
    // un-lookupable, not un-attributed.
    const refs: string[] = [];
    for (const ref of candidates) {
      if (/^\d+:\d+(-\d+)?$/.test(ref)) refs.push(ref);
      else out.set(ref, "not_checked");
    }
    if (refs.length === 0) return out;
    const LOOKUP_CAP = 25;
    const version = resource.toUpperCase();
    for (const ref of refs.slice(LOOKUP_CAP)) out.set(ref, "not_checked");
    const looked = refs.slice(0, LOOKUP_CAP);
    // Key by `chapter:startVerse` so a bridge and its start verse can't be
    // told apart — if master somehow yields both, neither gets a guess.
    const byKey = new Map<string, string[]>();
    for (const ref of looked) {
      const [ch, v] = ref.split(":");
      const key = `${ch}:${v.split("-")[0]}`;
      byKey.set(key, [...(byKey.get(key) ?? []), ref]);
    }
    for (const ref of looked) out.set(ref, "not_checked");
    const keys = [...byKey.keys()];
    const placeholders = keys.map((_, i) => `?${i + 3}`).join(", ");
    try {
      const rs = await this.env.DB.prepare(
        `SELECT chapter, verse, updated_by,
                (SELECT source FROM edit_log
                  WHERE kind = 'verse'
                    AND row_key = ?1 || '/' || chapter || '/' || verse || '/' || ?2
                    AND (book = ?1 OR book IS NULL)
                    AND action IN ('create', 'update')
                  ORDER BY id DESC LIMIT 1) AS latest_source
           FROM verses
          WHERE book = ?1 AND bible_version = ?2
            AND chapter || ':' || verse IN (${placeholders})`,
      )
        .bind(book, version, ...keys)
        .all<{ chapter: number; verse: number; updated_by: number | null; latest_source: string | null }>();
      for (const row of rs.results) {
        const refsForRow = byKey.get(`${row.chapter}:${row.verse}`);
        if (!refsForRow || refsForRow.length !== 1) continue;
        out.set(refsForRow[0], offenderProvenanceFromLog(row));
      }
    } catch (err) {
      // Leave the looked-at refs on `not_checked` — a failed query measured
      // nothing, and must not be reported as "the edit_log does not say".
      console.log(`export: offender provenance lookup failed for ${book} ${version}: ${String(err)}`);
    }
    return out;
  }

  // Banner alert when the USFM structural validator blocks an ULT/UST export
  // because the render would fail DCS's own validate_usfm_files.py (Check 7
  // consecutive paragraph markers / Check 8 formatting) — the EZK front-`\p`
  // pump signature. Same replace-undismissed shape as recordShrinkSkipAlert.
  private async recordUsfmInvalidSkipAlert(
    book: string,
    resource: Resource,
    issues: UsfmValidationIssue[],
  ): Promise<void> {
    const source = `export_usfm_invalid:${book}:${resource}`;
    // Wording lives in export.ts so it is unit-testable, and so the alert names
    // the rules the validator actually reported instead of asserting the front-\p
    // stack for every outcome. See buildUsfmInvalidAlertMessage.
    const message = buildUsfmInvalidAlertMessage({
      label: `${book} ${resource.toUpperCase()}`,
      issues,
    });
    await this.writeAlert(source, message, `${this.env.DCS_BASE_URL}/unfoldingWord`);
  }

  // #1403: the keep-master guard's base and plan. The base is D1's render for
  // our last push, and it counts in full only when that push provably reached
  // master:
  //   - master_confirmed_at === pushed_read_at: a byte comparison (at push or
  //     by a later sync) found master holding exactly that render; or
  //   - the export PR stamped for that render (pushed_pr_read_at ===
  //     pushed_read_at) has our squash merge in the dcs_commits ledger. This
  //     is the case that matters most: a person editing master right after
  //     our merge defeats the byte comparison. The ledger tracks DCS_OWNER's
  //     repos only, so it proves nothing when exports go to another owner.
  // Otherwise the last push is not a full base. It advances every night
  // whether or not its PR merged, and an unmerged render is our own unshipped
  // work: treating it as base would read "master still has the old text" as
  // "master moved" and keep master over a translator's edit.
  //
  // "carry" mode: an unproven last push that itself kept rows (it has a
  // d1-render sibling) still carries THOSE rows forward. They were measured
  // against a proven base when first kept, and dropping them would push D1's
  // old text over them onto the same branch (a lock & push before the PR
  // merges, or a PR held red for days). Only rows that push kept are planned,
  // against D1's render from that push; new Door43 edits wait for a proven base.
  //
  // When the base push kept rows, d1RenderKey(its r2Key) holds D1's render
  // from that night; comparing against it (not the pushed bytes, which hold
  // master's rows) keeps those rows kept until D1 changes them.
  //
  // A step.do retry of this instance sees its own first attempt in pushed_*
  // (priorPublishPointer then returns prev_*), and the confirmation columns no
  // longer describe that previous render. The first attempt's verdict is
  // reused only when it kept rows, which is exactly when a fallback would push
  // D1's raw render over the guarded branch: it left d1RenderKey(r2Key)
  // carrying the base sha and mode it measured. A retry of an attempt that
  // kept nothing ships as before, the same as that attempt did. When that
  // attempt's push is the one recorded, the retry also keeps out the rows it
  // dropped (the marker's droppedids, #1452), so an unverified master read on
  // the retry does not put them back. An attempt that committed but died
  // before recordPushedRender left the rows that commit dropped in the
  // marker's committedids instead, and an unverified retry keeps them out
  // too (#1455), also when that attempt was itself a retry (#1463).
  private async masterMovedGuard(
    book: string,
    resource: "tn" | "tq" | "twl",
    rendered: string,
    masterTsv: string,
    r2Key: string,
    // masterTsv is provably the whole file: only then may a row master lacks
    // be left out as deleted on Door43 (#1415), apart from a row the base
    // push already left out (#1424; keepMasterBase's droppedKeys).
    masterVerified: boolean,
  ): Promise<
    | { measured: true; plan: KeepMasterPlan; baseBlobSha: string; baseR2Key: string | null; mode: "full" | "carry" }
    | { measured: false; reason: string }
  > {
    const base = await this.keepMasterBase(book, resource, r2Key, masterVerified);
    if (!base.ok) return { measured: false, reason: base.reason };
    try {
      const plan = planKeepMasterRows(
        rendered,
        base.baseText,
        masterTsv,
        resource,
        base.onlyKeys,
        masterVerified,
        base.droppedKeys,
      );
      if (plan == null) return this.keepMasterNotMeasured(book, resource, "unparseable");
      return { measured: true, plan, baseBlobSha: base.baseBlobSha, baseR2Key: base.baseR2Key, mode: base.mode };
    } catch (e) {
      return this.keepMasterFailed(book, resource, e);
    }
  }

  // #1412: the same guard for ULT/UST verses, on the same base.
  private async masterMovedVerseGuard(
    book: string,
    resource: "ult" | "ust",
    rendered: string,
    masterUsfm: string,
    r2Key: string,
    masterVerified: boolean,
  ): Promise<
    | { measured: true; plan: KeepMasterVersePlan; baseBlobSha: string; mode: "full" | "carry" }
    | { measured: false; reason: string }
  > {
    const base = await this.keepMasterBase(book, resource, r2Key, masterVerified);
    if (!base.ok) return { measured: false, reason: base.reason };
    try {
      const plan = planKeepMasterVerses(rendered, base.baseText, masterUsfm, base.onlyKeys, masterVerified);
      if (plan == null) return this.keepMasterNotMeasured(book, resource, "unparseable");
      return { measured: true, plan, baseBlobSha: base.baseBlobSha, mode: base.mode };
    } catch (e) {
      return this.keepMasterFailed(book, resource, e);
    }
  }

  // Issue #1495: the render in Door43's per-verse note order (see
  // orderRenderedTsvLikeMaster), or null when nothing moves. The same
  // ownership rule as the nightly order plan: master owns a verse's order
  // unless a person changed the verse in-app since master_confirmed_at.
  // A failure ships the render as before, like the keep-master guards.
  private async keepMasterNoteOrder(
    book: string,
    resource: "tn" | "tq",
    rendered: string,
    masterTsv: string,
  ): Promise<string | null> {
    try {
      // The rows the render holds: the same filter as buildResource's query.
      // A trashed tn row is left out so its trash stamp (a user change) does
      // not make its verse D1-owned: it ships nowhere, so it carries no order.
      // tq_rows has no trashed_at.
      const from =
        resource === "tn"
          ? "tn_rows WHERE book = ?1 AND deleted_at IS NULL AND trashed_at IS NULL"
          : "tq_rows WHERE book = ?1 AND deleted_at IS NULL";
      const [liveRs, sync] = await Promise.all([
        this.env.DB.prepare(
          `SELECT id, chapter, verse, sort_order, last_change_action, last_change_source, updated_at
             FROM ${from}`,
        )
          .bind(book)
          .all<LiveOrderRow>(),
        this.env.DB.prepare(`SELECT master_confirmed_at FROM book_resource_syncs WHERE book = ?1 AND resource = ?2`)
          .bind(book, resource)
          .first<{ master_confirmed_at: number | null }>(),
      ]);
      const live = (liveRs.results ?? []).map((r) => ({
        ...r,
        id: String(r.id),
        chapter: Number(r.chapter),
        verse: Number(r.verse),
        sort_order: r.sort_order == null ? null : Number(r.sort_order),
        updated_at: r.updated_at == null ? null : Number(r.updated_at),
      }));
      const out = orderRenderedTsvLikeMaster(
        resource,
        rendered,
        masterOrderRows(masterTsv, resource),
        live,
        sync?.master_confirmed_at ?? null,
      );
      if (out.reorderedVerses === 0) return null;
      console.log(
        `export: kept Door43's note order in ${out.reorderedVerses} ${book} ${resource} verse(s) ` +
          `where D1's sort_order disagreed and no one reordered in-app (#1495)`,
      );
      return out.content;
    } catch (e) {
      console.error("export: note-order guard failed; ships as before", {
        book,
        resource,
        error: e instanceof Error ? e.message : String(e),
      });
      return null;
    }
  }

  private keepMasterNotMeasured(book: string, resource: Resource, reason: string): { measured: false; reason: string } {
    console.log(`export: keep-master guard not measured for ${book} ${resource} (${reason}); ships as before`);
    return { measured: false, reason };
  }

  private keepMasterFailed(book: string, resource: Resource, e: unknown): { measured: false; reason: string } {
    console.error("export: keep-master guard failed; ships as before", {
      book,
      resource,
      error: e instanceof Error ? e.message : String(e),
    });
    return { measured: false, reason: "error" };
  }

  // The base selection described above, shared by the row and verse guards.
  // `onlyKeys` (carry mode) holds the row ids, or the verse `chapter:verse`
  // keys, that the unproven base push kept.
  private async keepMasterBase(
    book: string,
    resource: Resource,
    r2Key: string,
    masterVerified: boolean,
  ): Promise<
    | {
        ok: true;
        baseText: string;
        onlyKeys: Set<string> | null;
        // tn/tq/twl ids the base push left out as deleted on Door43 (#1424);
        // null when it dropped none or its pushed bytes could not be read.
        droppedKeys: Set<string> | null;
        baseBlobSha: string;
        baseR2Key: string | null;
        mode: "full" | "carry";
      }
    | { ok: false; reason: string }
  > {
    const notMeasured = (reason: string) => ({ ok: false as const, ...this.keepMasterNotMeasured(book, resource, reason) });
    try {
      const prior = await this.env.DB.prepare(
        `SELECT pushed_blob_sha, pushed_r2_key, prev_pushed_blob_sha, prev_pushed_r2_key,
                pushed_read_at, master_confirmed_at, pushed_pr_number, pushed_pr_read_at
           FROM book_resource_syncs WHERE book = ?1 AND resource = ?2`,
      )
        .bind(book, resource)
        .first<{
          pushed_blob_sha: string | null;
          pushed_r2_key: string | null;
          prev_pushed_blob_sha: string | null;
          prev_pushed_r2_key: string | null;
          pushed_read_at: number | null;
          master_confirmed_at: number | null;
          pushed_pr_number: number | null;
          pushed_pr_read_at: number | null;
        }>();
      if (!prior) return notMeasured("no_sync_row");
      const pointer = priorPublishPointer(prior, r2Key);
      if (pointer.blobSha == null) return notMeasured("no_prior_push");
      const retry = prior.pushed_r2_key != null && prior.pushed_r2_key === r2Key;
      let mode: "full" | "carry" | null = null;
      // tn/tq/twl ids the first attempt of this instance left out, when its
      // push is the one recorded (#1452).
      let ownDropped: string[] = [];
      if (retry) {
        const marker = await this.env.BLOBS.head(d1RenderKey(r2Key));
        const meta = marker?.customMetadata;
        if (meta?.basesha === pointer.blobSha) {
          mode = meta.basemode === "carry" ? "carry" : "full";
          const recorded = prior.pushed_blob_sha != null && meta.pushedsha === prior.pushed_blob_sha;
          if (recorded && meta.droppedids) {
            ownDropped = meta.droppedids.split(",").map((id) => decodeURIComponent(id));
          } else if (!recorded && meta.committedids && meta.basekey != null && meta.basekey === pointer.r2Key) {
            // A later attempt rewrote the marker after the recorded push
            // (#1463). Its droppedids may be planned only, but committedids
            // are the drops of this instance's last commit. Every attempt
            // measured against the same base (pointer is prev_*, which a
            // same-key recordPushedRender leaves alone), so the base check is
            // the non-retry one (#1455).
            ownDropped = meta.committedids.split(",").map((id) => decodeURIComponent(id));
          }
        }
      } else if (prior.pushed_read_at != null && prior.master_confirmed_at === prior.pushed_read_at) {
        mode = "full";
      } else if (
        prior.pushed_read_at != null &&
        prior.pushed_pr_number != null &&
        prior.pushed_pr_read_at === prior.pushed_read_at &&
        (this.env.DCS_EXPORT_OWNER ?? "unfoldingWord") === DCS_OWNER
      ) {
        // The squash subject ends "(#N)" (findOurMergeForPr's match). The
        // needle is built here, not in SQL: a number bound as REAL would
        // concatenate as "77.0". The hour of slack covers clock skew between
        // our D1 read and Door43's merge time.
        const hit = await this.env.DB.prepare(
          `SELECT 1 AS hit FROM dcs_commits
            WHERE repo = ?1 AND classification = 'ours' AND committed_at >= ?3
              AND instr(message, ?2) > 0
            LIMIT 1`,
        )
          .bind(RESOURCE_TARGETS[resource].repo, `(#${prior.pushed_pr_number})`, prior.pushed_read_at - 3600)
          .first<{ hit: number }>();
        if (hit != null) mode = "full";
      }
      // An earlier attempt of this instance that committed but died before
      // recordPushedRender (#1455): pushed_* still names the base it measured
      // against, so the base and mode here are its own; only the rows its
      // last commit left off (committedids) need carrying. Read only when it
      // matters: a verified master read drops
      // them again on its own, and ULT/UST drop nothing.
      // A failed read means no committed drops, not an unmeasured guard: the
      // guard must still keep Door43's edits on this attempt.
      if (!retry && !masterVerified && resource !== "ult" && resource !== "ust") {
        try {
          const meta = (await this.env.BLOBS.head(d1RenderKey(r2Key)))?.customMetadata;
          if (meta?.committedids && meta.basesha === pointer.blobSha && meta.basekey != null && meta.basekey === pointer.r2Key) {
            ownDropped = meta.committedids.split(",").map((id) => decodeURIComponent(id));
          }
        } catch (e) {
          console.error("export: committed-drops marker read failed; none carried", {
            book,
            resource,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
      // D1's render for the base push, when that push kept rows.
      let d1Base: string | null = null;
      if (pointer.r2Key) {
        const d1 = await this.env.BLOBS.get(d1RenderKey(pointer.r2Key));
        if (d1 && d1.customMetadata?.pushedsha === pointer.blobSha) d1Base = await d1.text();
      }
      if (mode == null) {
        if (d1Base == null) return notMeasured("base_not_proven_on_master");
        mode = "carry";
      }
      let baseText = d1Base;
      let onlyKeys: Set<string> | null = null;
      let droppedKeys: Set<string> | null = null;
      const isVerse = resource === "ult" || resource === "ust";
      if (mode === "carry") {
        if (d1Base == null) return notMeasured("carry_base_missing");
        const pushed = await readVerifiedPushedRenderText(this.env, book, resource, pointer.r2Key, pointer.blobSha);
        if (pushed == null) return notMeasured("base_unreadable");
        onlyKeys = isVerse ? keptVerseRefsBetween(d1Base, pushed) : keptIdsBetween(d1Base, pushed);
        if (onlyKeys == null) return notMeasured("base_unreadable");
        if (!isVerse) droppedKeys = droppedIdsBetween(d1Base, pushed);
      } else if (baseText == null) {
        baseText = await readVerifiedPushedRenderText(this.env, book, resource, pointer.r2Key, pointer.blobSha);
      } else if (!isVerse) {
        // A d1-render sibling means the base push kept or dropped rows; its
        // pushed bytes say which it dropped (#1424). Unreadable: none known,
        // so an unverified night ships them as before.
        const pushed = await readVerifiedPushedRenderText(this.env, book, resource, pointer.r2Key, pointer.blobSha);
        if (pushed != null) droppedKeys = droppedIdsBetween(baseText, pushed);
      }
      // A retry also keeps out what its first attempt dropped on a verified
      // read (#1452); the plan still drops one only if ours is unchanged from
      // base and master still lacks it.
      if (ownDropped.length > 0 && !isVerse) droppedKeys = new Set([...(droppedKeys ?? []), ...ownDropped]);
      if (baseText == null) return notMeasured("base_unreadable");
      return { ok: true, baseText, onlyKeys, droppedKeys, baseBlobSha: pointer.blobSha, baseR2Key: pointer.r2Key, mode };
    } catch (e) {
      return { ok: false, ...this.keepMasterFailed(book, resource, e) };
    }
  }

  // Best-effort removal of one undismissed export alert (a condition measured
  // clear this run). Same statement the hard-reject clear uses.
  private async clearExportAlert(source: string): Promise<void> {
    try {
      await this.env.DB.prepare(
        `DELETE FROM system_alerts WHERE username = ?1 AND source = ?2 AND dismissed_at IS NULL`,
      )
        .bind(EXPORT_ALERT_USERNAME, source)
        .run();
    } catch (err) {
      console.error(`export alert clear failed for ${source}:`, err);
    }
  }

  // #1403: the push shipped Door43's version of rows D1 had not changed. D1
  // still holds the older text, so this stays up (re-written each push) until
  // D1 catches up; a person pulling the book from Door43 clears it.
  // #1415: the same banner names rows left out because Door43 deleted them.
  // A pull does not remove such a row from D1 when a person owns it (the sync
  // prunes only unowned rows: softDeleteRemovedTsvRows), so the advice differs.
  private async recordKeptMasterRows(
    book: string,
    resource: Resource,
    kept: KeptMasterRow[],
    dropped: KeptMasterRow[],
  ): Promise<void> {
    const parts: string[] = [];
    if (kept.length > 0) {
      parts.push(
        `kept Door43's version of ${kept.length} row(s) that Bible Editor ` +
          `had not changed since its last push, instead of overwriting them with Bible Editor's older text: ` +
          `${describeKeptRows(kept)}. Bible Editor still shows the older text for these rows. Pull ${book} ` +
          `from Door43 to bring them in; editing one of them in Bible Editor instead makes that edit win on the next push.`,
      );
    }
    if (dropped.length > 0) {
      parts.push(
        `left out ${dropped.length} row(s) that were deleted on Door43 and that Bible Editor had not changed ` +
          `since its last push, instead of adding them back: ${describeKeptRows(dropped)}. Bible Editor still ` +
          `shows these rows. Delete them in Bible Editor to match Door43; editing one of them in Bible Editor ` +
          `instead puts it back on Door43 with the next push.`,
      );
    }
    await this.writeAlert(
      `export_kept_master:${book}:${resource}`,
      `${book} ${resource.toUpperCase()}: ${parts.join(" Also ")}`,
      `${this.env.DCS_BASE_URL}/unfoldingWord`,
      "warning",
    );
  }

  // #1412: the verse version of recordKeptMasterRows. Same source, so it
  // clears the same way (a measured pass with nothing kept).
  private async recordKeptMasterVerses(book: string, resource: Resource, kept: string[]): Promise<void> {
    await this.writeAlert(
      `export_kept_master:${book}:${resource}`,
      `${book} ${resource.toUpperCase()}: kept Door43's version of ${kept.length} verse(s) that Bible Editor had not ` +
        `changed since its last push, instead of overwriting them with Bible Editor's older text: ${describeVerseRefs(kept)}. ` +
        `Bible Editor still shows the older text for these verses. Pull ${book} from Door43 to bring them in; editing ` +
        `one of them in Bible Editor instead makes that edit win on the next push.`,
      `${this.env.DCS_BASE_URL}/unfoldingWord`,
      "warning",
    );
  }

  // #1412: the verse version of recordMasterMovedRefusal.
  private async recordMasterMovedVerseRefusal(book: string, resource: Resource, plan: KeepMasterVersePlan): Promise<void> {
    await this.clearExportAlert(`export_kept_master:${book}:${resource}`);
    const why: string[] = [];
    if (plan.kept.length > MASTER_MOVED_REFUSE_THRESHOLD) {
      why.push(
        `${plan.kept.length} verses is more than ${MASTER_MOVED_REFUSE_THRESHOLD}, which usually means Bible Editor's ` +
          `copy of ${book} is out of date`,
      );
    }
    // Each reason worded for what the plan measured (STATE.md: an alert may
    // only state a measured cause).
    const structure = plan.cannotPlace.filter((u) => u.reason === "structure").map((u) => u.ref);
    const layout = plan.cannotPlace.filter((u) => u.reason === "layout").map((u) => u.ref);
    if (structure.length > 0) {
      why.push(
        `${structure.length} of them Door43 no longer holds as one verse with the same number ` +
          `(re-bridged, split, removed or doubled: ${describeVerseRefs(structure)}), which the export cannot place on its own`,
      );
    }
    if (layout.length > 0) {
      why.push(
        `${layout.length} of them hold a line on Door43 that Door43's USFM check rejects, and laying it out ` +
          `correctly changes the verse (${describeVerseRefs(layout)}), so the export cannot ship Door43's version as it is`,
      );
    }
    const unplaced = plan.cannotPlace.map((u) => u.ref);
    await this.writeAlert(
      `export_master_moved:${book}:${resource}`,
      `${book} ${resource.toUpperCase()}: not pushed to Door43. Door43 has changes to ` +
        `${plan.kept.length + unplaced.length} verse(s) that Bible Editor has not changed since its last push, ` +
        `and pushing would undo them (${why.join("; ")}). Pull ${book} from Door43, check these verses, then push ` +
        `again: ${describeVerseRefs([...unplaced, ...plan.kept])}.`,
      `${this.env.DCS_BASE_URL}/unfoldingWord`,
      "error",
    );
  }

  // #1403: the push was refused because it would undo too many Door43 edits
  // (or one Door43 also moved to another verse).
  private async recordMasterMovedRefusal(book: string, resource: Resource, plan: KeepMasterPlan): Promise<void> {
    // The kept-rows banner from an earlier push is superseded by this one.
    await this.clearExportAlert(`export_kept_master:${book}:${resource}`);
    const why: string[] = [];
    const keptOrDropped = plan.kept.length + plan.dropped.length;
    if (keptOrDropped > MASTER_MOVED_REFUSE_THRESHOLD) {
      why.push(
        `${keptOrDropped} rows is more than ${MASTER_MOVED_REFUSE_THRESHOLD}, which usually means Bible Editor's ` +
          `copy of ${book} is out of date`,
      );
    }
    if (plan.moved.length > 0) {
      why.push(`${plan.moved.length} of them also moved to a different verse on Door43, which the export cannot place on its own`);
    }
    await this.writeAlert(
      `export_master_moved:${book}:${resource}`,
      `${book} ${resource.toUpperCase()}: not pushed to Door43. Door43 ` +
        [
          plan.kept.length + plan.moved.length > 0 ? `has changes to ${plan.kept.length + plan.moved.length} row(s)` : "",
          plan.dropped.length > 0 ? `deleted ${plan.dropped.length} row(s)` : "",
        ]
          .filter(Boolean)
          .join(" and ") +
        ` that Bible Editor has not changed since its last push, and pushing would undo them (${why.join("; ")}). ` +
        `Pull ${book} from Door43, check these rows, then push again: ` +
        `${describeKeptRows([...plan.moved, ...plan.kept, ...plan.dropped])}.` +
        (plan.dropped.length > 0
          ? ` A row deleted on Door43 that a person edited in Bible Editor stays after the pull; delete it in Bible Editor too.`
          : ""),
      `${this.env.DCS_BASE_URL}/unfoldingWord`,
      "error",
    );
  }

  // Banner alert when the shrink guard blocks an export to avoid mass-deleting
  // rows on master (the twl_PSA clobber signature). Same replace-undismissed
  // shape as recordStaleSkipAlert.
  private async recordShrinkSkipAlert(
    book: string,
    resource: Resource,
    renderedRows: number,
    masterRows: number | null,
    detail: string,
    explained?: number,
    unexplained?: number,
  ): Promise<void> {
    const source = `export_shrink:${book}:${resource}`;

    // FIX 3: clear a stale "credited" banner from an earlier night. If night N
    // credited the shrink (unexplained === 0, ships without a human) but the
    // export was then stopped further down (the alignment-shrink backstop, USFM
    // validation, a failed DCS commit) so master still holds the rows, and
    // night N+1's attribution changes and the guard now blocks, an operator
    // would otherwise see two contradicting undismissed banners at once: an
    // error saying this export is BLOCKED, right next to an info banner
    // saying the shrink was already auto-credited and allowed past master.
    // A stale banner that contradicts the current one is worse than none —
    // same idiom as the credited path clearing `export_shrink:*` below.
    await this.env.DB.prepare(
      `DELETE FROM system_alerts WHERE username = ?1 AND source = ?2 AND dismissed_at IS NULL`,
    )
      .bind(EXPORT_ALERT_USERNAME, `export_shrink_credited:${book}:${resource}`)
      .run();

    // The old wording unconditionally claimed "this looks like an incomplete
    // D1 load (truncated fetch), not a real deletion" — which was wrong for
    // 1CH TQ (all 62 of its missing rows carried human deletion tombstones in
    // D1). Say what the numbers actually show instead. Defect 4 moved the
    // detail→explanation mapping into describeShrinkRefusal (export.ts) — a
    // pure, exported, unit-tested function — so an unrecognized refusal kind
    // gets a neutral fallback instead of a guessed (and possibly wrong) cause.
    const { signature, remedy } = describeShrinkRefusal(detail, {
      renderedRows,
      masterRows,
      explained,
      unexplained,
    });
    const message =
      `Benjamin — nightly export BLOCKED ${book} ${resource.toUpperCase()}: the render has ${renderedRows} rows ` +
      `but master has ${masterRows ?? "?"} (${detail}). ${signature} Refusing to shrink master. ${remedy}`;
    await this.writeAlert(source, message, `${this.env.DCS_BASE_URL}/unfoldingWord`);
  }

  // Banner alert when the hard-reject gate holds an export because the render
  // contains a row DCS's validator counts as a real error (a blank or malformed
  // Occurrence, a malformed twl TWLink, or a straight quote in any tn/tq/twl
  // row). Unlike the blank-field banner this replaces, this one states a
  // cause the code measured: it names the offending refs and the validator's own
  // reason for each. Wording claims only that WE refused — the DCS run has not
  // happened, so it must not say DCS rejected anything yet.
  private async recordHardRejectAlert(
    book: string,
    resource: Resource,
    rejects: Array<{ ref: string; rowId: string; reason: string }>,
  ): Promise<void> {
    const source = `export_hard_reject:${book}:${resource}`;
    const message = buildHardRejectAlertMessage(book, resource, rejects);
    await this.writeAlert(source, message, `${this.env.DCS_BASE_URL}/unfoldingWord`);
  }

  // #1450: a clean Door43 night ends the failure, so its rows go, dismissed
  // ones too. clearExportAlert keeps dismissed rows, and writeAlert keeps a
  // condition dismissed while its newest row is dismissed with the same
  // message: a later failure with the same error would then raise nothing.
  // Only rows created strictly before `startedAt` (seconds) go; see
  // runExportStep. Best-effort, like clearExportAlert.
  private async endStepFailureEpisode(source: string, startedAt: number): Promise<void> {
    try {
      await this.env.DB.prepare(
        `DELETE FROM system_alerts WHERE username = ?1 AND source = ?2 AND created_at < ?3`,
      )
        .bind(EXPORT_ALERT_USERNAME, source, startedAt)
        .run();
    } catch (err) {
      console.error(`export alert clear failed for ${source}:`, err);
    }
  }

  // #1450: a (book, resource) export step failed after its retries. The
  // message states only what was measured: the step threw this error. A throw
  // can come after the Door43 write landed, so it does not say whether
  // anything reached Door43. It fires on any run (nightly, manual, dry), so
  // the wording names no night. The error is cut to its stable part (see
  // stepFailureSummary); the full text is in the "export step failed" log.
  private async recordStepFailureAlert(book: string, resource: Resource, reason: string): Promise<void> {
    const message =
      `The export step for ${book} ${resource.toUpperCase()} failed after its retries: ${stepFailureSummary(reason)}. ` +
      `A later export tries again; this clears when one reaches Door43 cleanly. ` +
      `The full error is in the logs; check them and the export snapshot for whether the push landed.`;
    await this.writeAlert(`export_step_failed:${book}:${resource}`, message, `${this.env.DCS_BASE_URL}/unfoldingWord`);
  }

  // Banner alert when the pre-export sync for a book failed outright (e.g. the
  // Cloudflare subrequest cap). The export will skip any book left stale, so
  // this is the heads-up that a manual re-sync is needed. Throws when the write
  // fails, so its step.do retries (#1571).
  private async recordSyncFailureAlert(book: string, detail: string): Promise<void> {
    const source = `export_sync_fail:${book}`;
    const message =
      `Benjamin — nightly pre-export sync failed for ${book}: ${detail.slice(0, 160)}. ` +
      `Any book left behind master is skipped by the freshness gate (not reverted); re-sync ${book} and re-export.`;
    await this.writeAlertOrThrow(source, message, `${this.env.DCS_BASE_URL}/unfoldingWord`);
  }

  // Non-blocking published-release drift detector. Fetches the latest STABLE
  // release (pickLatestStableRelease) in each of the five resource repos, reads
  // that release's book listing, and unions the per-resource published sets
  // into one book-level set (a book published in any one resource blocks all
  // five in the lock gate, so drift is measured at the union). Compares that
  // union against the hardcoded PUBLISHED_BOOKS snapshot.
  //
  // THIS NEVER INFLUENCES THE GATE. exportOne's book-lock gate reads only the
  // hardcoded PUBLISHED_BOOKS / PUBLISHED_RELEASE_TAG constants in
  // publishedGuard.ts — never this method's live result. The whole point of
  // keeping it non-blocking is the reasoning in publishedGuard.ts's header: a
  // failed live lookup can't know which books are actually published, so it
  // would have to either halt every export or silently unblock all of them,
  // both wrong. This step exists purely so a new unfoldingWord release becomes
  // a reviewed human event (bump the two constants, run the tests) rather than
  // a silent change in which books export.
  private async checkPublishedDrift(): Promise<{ status: string }> {
    const owner = this.env.DCS_EXPORT_OWNER ?? "unfoldingWord";
    const candidateBooks = Object.keys(BOOK_NUMBERS);
    const union = new Set<string>();
    // Reportable, not gating: a stable release targeting `master` — see
    // masterTargetedStableRelease's header. pickLatestStableRelease rejects
    // these unconditionally, so without this separate check a future stable
    // master-targeted release would go completely unnoticed while the
    // hardcoded PUBLISHED_BOOKS constant quietly went stale.
    const masterStableFindings: string[] = [];
    let reposRead = 0; // count of repos whose /releases fetch actually succeeded
    for (const resource of ALL_RESOURCES) {
      const repo = RESOURCE_TARGETS[resource].repo;
      const releases = await this.fetchDcsReleases(owner, repo);
      if (!releases) continue; // failed read — not evidence of anything, just skip this repo
      reposRead++;
      const masterStable = masterTargetedStableRelease(releases);
      if (masterStable?.tag_name) {
        masterStableFindings.push(`${repo}@${masterStable.tag_name}`);
      }
      const latest = pickLatestStableRelease(releases);
      if (!latest?.tag_name) continue;
      const names = await this.fetchDcsContentsNames(owner, repo, latest.tag_name);
      if (!names) continue;
      for (const b of publishedBooksFromEntries(names, candidateBooks, resource)) union.add(b);
    }
    if (!releaseSetUsable(union)) {
      // A short listing is a failed/partial read, not evidence of "few books
      // published" — same principle as shrinkGuard's truncated-fetch policy.
      // console.log only; no alert, since we have nothing trustworthy to say.
      //
      // Bail out here, BEFORE touching either alert. This method previously
      // raised/cleared export_published_master_stable unconditionally, ahead
      // of this gate — so an outage that failed every /releases fetch (all
      // `continue`d, masterStableFindings stays empty) would DELETE a real,
      // undismissed master-stable alert on the strength of zero measurement.
      // Per this repo's "absent measurement must not overwrite evidence"
      // rule, an inconclusive run must leave both export_published_* alerts
      // exactly as it found them. reposRead (successful /releases fetches)
      // is threaded through for the same reason even though releaseSetUsable
      // already gates this: it is the more precise signal if this method is
      // ever restructured to raise/clear per-alert instead of bailing whole.
      console.log("export: published-drift-check inconclusive — live release set too small to trust", {
        size: union.size,
        reposRead,
      });
      return { status: "inconclusive" };
    }
    if (masterStableFindings.length > 0) {
      await this.writeAlert(
        "export_published_master_stable",
        `Benjamin — found a STABLE (non-draft, non-prerelease) release targeting ` +
          `\`master\` in: ${masterStableFindings.join(", ")}. pickLatestStableRelease ` +
          `never picks these, so it's not driving the export gate, but a real stable ` +
          `release cut against master is unusual and PUBLISHED_BOOKS may need human review.`,
        `${this.env.DCS_BASE_URL}/unfoldingWord`,
        "warning",
      );
    } else {
      await this.env.DB.prepare(
        `DELETE FROM system_alerts WHERE username = ?1 AND source = ?2 AND dismissed_at IS NULL`,
      )
        .bind(EXPORT_ALERT_USERNAME, "export_published_master_stable")
        .run();
    }
    const drift = describePublishedDrift(PUBLISHED_BOOKS, union);
    if (drift == null) {
      await this.env.DB.prepare(
        `DELETE FROM system_alerts WHERE username = ?1 AND source = ?2 AND dismissed_at IS NULL`,
      )
        .bind(EXPORT_ALERT_USERNAME, "export_published_drift")
        .run();
      return { status: "no_drift" };
    }
    // writeAlert replaces any existing undismissed alert for this source, so no
    // separate DELETE is needed on the drift-found path.
    await this.writeAlert(
      "export_published_drift",
      drift.message,
      `${this.env.DCS_BASE_URL}/unfoldingWord`,
      "warning",
    );
    return { status: "drift" };
  }

  // GET .../releases?draft=false&pre-release=false, newest 5. null on any
  // fetch/parse failure — same authenticated-GET idiom as dcsSources.ts's
  // fileCommitSha (Accept: application/json, service token when present).
  private async fetchDcsReleases(owner: string, repo: string): Promise<DcsRelease[] | null> {
    try {
      const url =
        `${this.env.DCS_BASE_URL}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}` +
        `/releases?draft=false&pre-release=false&limit=5`;
      const headers: Record<string, string> = { Accept: "application/json" };
      if (this.env.DCS_SERVICE_TOKEN) headers.Authorization = `token ${this.env.DCS_SERVICE_TOKEN}`;
      const r = await fetch(url, { headers });
      if (!r.ok) return null;
      const parsed = DcsReleaseListSchema.safeParse(await r.json());
      if (!parsed.success) return null;
      return parsed.data;
    } catch {
      return null;
    }
  }

  // GET .../contents?ref=<tag> — top-level directory listing for one release
  // tag. Returns just the entry names (what publishedBooksFromEntries wants);
  // null on any fetch/parse failure.
  private async fetchDcsContentsNames(owner: string, repo: string, ref: string): Promise<string[] | null> {
    try {
      const url =
        `${this.env.DCS_BASE_URL}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}` +
        `/contents?ref=${encodeURIComponent(ref)}`;
      const headers: Record<string, string> = { Accept: "application/json" };
      if (this.env.DCS_SERVICE_TOKEN) headers.Authorization = `token ${this.env.DCS_SERVICE_TOKEN}`;
      const r = await fetch(url, { headers });
      if (!r.ok) return null;
      const entries = (await r.json()) as Array<{ name?: string }>;
      return entries.map((e) => e.name).filter((n): n is string => typeof n === "string");
    } catch {
      return null;
    }
  }

  // Best-effort alert write: an alert-write failure must never fail or retry
  // the export. The one exception, recordSyncFailureAlert, calls
  // writeAlertOrThrow directly (#1571).
  private async writeAlert(...args: Parameters<ExportWorkflow["writeAlertOrThrow"]>): Promise<void> {
    try {
      await this.writeAlertOrThrow(...args);
    } catch (e) {
      console.error("export alert write failed", { source: args[0], error: e instanceof Error ? e.message : String(e) });
    }
  }

  // Replace-undismissed alert writer shared by the export-side alerts.
  //
  // `kind` (issue #535) routes the row: 'review' (default) is a decision a
  // human still needs to make and stays in the personal banner
  // (GET /api/alerts/me); 'record' is a purely observational record of
  // something that already happened as expected — no action needed — and is
  // admin-panel-only (GET /api/admin/sync-activity). Deliberately not named
  // 'info' — `severity` already has an 'info' value, and reusing the literal
  // for a different axis invites a future caller to bind the wrong
  // parameter. Almost every alert in this file blocks or holds an export and
  // is genuinely actionable, so 'review' stays the default; only callers
  // that explicitly say "this does not block the export" (the revert-report
  // records, the lock-override bypass record) pass 'record'.
  private async writeAlertOrThrow(
    source: string,
    message: string,
    linkUrl: string,
    severity: "error" | "warning" | "info" = "error",
    kind: "review" | "record" = "review",
    eventKey?: string,
    exportGeneration?: { book: string; resource: Resource; generation: string; observedAt: number },
  ): Promise<void> {
    if (kind === "record") {
      if (exportGeneration) {
        await this.env.DB.prepare(INSERT_EXPORT_RECORD_FOR_GENERATION_SQL)
          .bind(
            EXPORT_ALERT_USERNAME,
            severity,
            source,
            message,
            linkUrl,
            eventKey ?? null,
            exportGeneration.book,
            exportGeneration.resource,
            exportGeneration.generation,
            exportGeneration.observedAt,
          )
          .run();
      } else {
        await appendSystemRecord(this.env, {
          username: EXPORT_ALERT_USERNAME,
          source,
          message,
          linkUrl,
          severity,
          eventKey,
        });
      }
      return;
    }
    // Respect a prior dismissal of the *same* condition. Each nightly export
    // re-runs this for still-failing books; if we blindly re-inserted, an
    // alert the user already dismissed would reappear every morning and read
    // as "can't be hidden" (issue #458). So: if the most recent alert for
    // this source was dismissed and carries an identical message, leave it
    // dismissed and skip the insert. A genuinely new condition changes the
    // message (row counts / sample refs / watermarks all vary), which falls
    // through and re-alerts as expected.
    const latest = await this.env.DB.prepare(
      `SELECT message, dismissed_at FROM system_alerts
        WHERE username = ?1 AND source = ?2
        ORDER BY created_at DESC LIMIT 1`,
    )
      .bind(EXPORT_ALERT_USERNAME, source)
      .first<{ message: string; dismissed_at: number | null }>();
    const deleteUndismissed = this.env.DB.prepare(
      `DELETE FROM system_alerts WHERE username = ?1 AND source = ?2 AND dismissed_at IS NULL`,
    ).bind(EXPORT_ALERT_USERNAME, source);
    if (latest && latest.dismissed_at !== null && latest.message === message) {
      await deleteUndismissed.run();
      return;
    }
    // One transaction (#1571): if the delete landed and the insert failed, a
    // retry could read an older dismissed row as `latest` and never re-insert.
    await this.env.DB.batch([
      deleteUndismissed,
      this.env.DB.prepare(
        `INSERT INTO system_alerts (username, severity, source, message, link_url, kind)
         VALUES (?1, ?5, ?2, ?3, ?4, ?6)`,
      ).bind(EXPORT_ALERT_USERNAME, source, message, linkUrl, severity, kind),
    ]);
  }

  // Surface a PR-ensure failure as a banner alert (the SPA polls
  // GET /api/alerts/me). Same shape as postExport.recordFailureAlert: replace
  // any undismissed alert for the same source so consecutive failures don't
  // pile up. Best-effort — an alert-write failure must not fail the step.
  private async recordPrFailureAlert(
    book: string,
    resource: Resource,
    repo: string,
    branch: string,
    detail: string,
  ): Promise<void> {
    const source = `export_pr:${repo}`;
    const message = `Benjamin fix this — nightly export couldn't ensure a PR for ${book} ${resource} (\`${branch}\` on ${repo}): ${detail.slice(0, 160)}`;
    const linkUrl = `${this.env.DCS_BASE_URL}/${this.env.DCS_EXPORT_OWNER ?? "unfoldingWord"}/${repo}/pulls`;
    try {
      await this.env.DB.prepare(
        `DELETE FROM system_alerts
          WHERE username = ?1 AND source = ?2 AND dismissed_at IS NULL`,
      )
        .bind(EXPORT_ALERT_USERNAME, source)
        .run();
      await this.env.DB.prepare(
        `INSERT INTO system_alerts (username, severity, source, message, link_url)
         VALUES (?1, 'error', ?2, ?3, ?4)`,
      )
        .bind(EXPORT_ALERT_USERNAME, source, message, linkUrl)
        .run();
    } catch (e) {
      console.error("export PR alert write failed", {
        book, resource, repo, error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  // Error banner when an export PR conflicted but we could NOT auto-recover —
  // no admin token, the delete was forbidden, or the rebuild threw. The PR is
  // left mergeable:false for a human to reconcile (today's behavior).
  private async recordPrConflictAlert(
    book: string,
    resource: Resource,
    repo: string,
    branch: string,
    detail: string,
  ): Promise<void> {
    const source = `export_conflict:${repo}:${book}:${resource}`;
    const message =
      `Benjamin fix this — nightly export PR for ${book} ${resource.toUpperCase()} (\`${branch}\` on ${repo}) ` +
      `is in merge conflict with master and could NOT be auto-rebuilt (${detail}). Reconcile by hand ` +
      `(merge master, \`git checkout --ours\` the file = D1's render, push), or provision DCS_TOKEN so the ` +
      `export can rebuild the branch automatically.`;
    const linkUrl = `${this.env.DCS_BASE_URL}/${this.env.DCS_EXPORT_OWNER ?? "unfoldingWord"}/${repo}/pulls`;
    await this.writeAlert(source, message, linkUrl, "error");
  }

  // Informational banner when an export PR conflict WAS auto-recovered by
  // rebuilding the branch off master. Surfaces (rather than silently swallows)
  // the D1-authoritative resolution so Benjamin can eyeball the rebuilt PR diff
  // and confirm any master-only rows that got dropped were meant to go.
  private async recordBranchRebuiltAlert(
    book: string,
    resource: Resource,
    repo: string,
    branch: string,
    prNumber: number | null,
  ): Promise<void> {
    const source = `export_rebuilt:${repo}:${book}:${resource}`;
    const prRef = prNumber != null ? `#${prNumber}` : "(PR pending)";
    const message =
      `Heads up — nightly export rebuilt \`${branch}\` (${book} ${resource.toUpperCase()} on ${repo}) onto ` +
      `current master to clear a merge conflict; D1's render is authoritative. Eyeball PR ${prRef} to confirm ` +
      `any master-only rows dropped were intended.`;
    const linkUrl = `${this.env.DCS_BASE_URL}/${this.env.DCS_EXPORT_OWNER ?? "unfoldingWord"}/${repo}/pulls`;
    await this.writeAlert(source, message, linkUrl, "warning");
  }
}
