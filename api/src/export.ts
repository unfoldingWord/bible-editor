// Pure builders for the nightly export, plus the Gitea commit primitive.
// No D1 or Workflow knowledge lives here — exportWorkflow.ts orchestrates,
// this module just turns rows into bytes and posts bytes to DCS.

import usfm from "usfm-js";
import type { TnRow, TqRow, TwlRow, VerseRow } from "./types";
import type { LedgerLineageResult } from "./masterLineageLedger.ts";
import { parseVerseContentJson } from "./contentJson.ts";
import { analyzeAlignmentDelta } from "./alignmentDelta.ts";
import { normalizeUsfmFormatting } from "./usfmFormat.ts";
import { normalizeNoteText, sortRowsByReference } from "./tsvFormat.ts";
import { orderTwlRows } from "./twlCanonicalOrder.ts";
import { renderOccurrence } from "./occurrenceRule.ts";
import { validateUsfm, type UsfmValidationIssue, type UsfmValidationRule } from "./usfmValidate.ts";
import { findOverlappingRanges, VerseRangeOverlapError } from "./verseBridge.ts";
import { verseCompareKey } from "./verseMerge.ts";
import type { LockedPush } from "./verseMergeEditorAlerts.ts";
import { masterMayHoldHumanEditForVerse, parseTsvRefColumn, type MasterLineageSummary } from "./masterLineage.ts";
import { EDIT_LOG_RETENTION_SECONDS } from "./editLogSweep.ts";
import { TSV_ANCESTOR_ACTIONS } from "./tsvMerge.ts";

export type Resource = "tn" | "tq" | "twl" | "ult" | "ust";

export const ALL_RESOURCES: Resource[] = ["tn", "tq", "twl", "ult", "ust"];

// Standard unfoldingWord USFM filename prefix.
const BOOK_NUMBERS: Record<string, string> = {
  GEN: "01", EXO: "02", LEV: "03", NUM: "04", DEU: "05", JOS: "06", JDG: "07",
  RUT: "08", "1SA": "09", "2SA": "10", "1KI": "11", "2KI": "12", "1CH": "13",
  "2CH": "14", EZR: "15", NEH: "16", EST: "17", JOB: "18", PSA: "19",
  PRO: "20", ECC: "21", SNG: "22", ISA: "23", JER: "24", LAM: "25",
  EZK: "26", DAN: "27", HOS: "28", JOL: "29", AMO: "30", OBA: "31",
  JON: "32", MIC: "33", NAM: "34", HAB: "35", ZEP: "36", HAG: "37",
  ZEC: "38", MAL: "39",
  MAT: "41", MRK: "42", LUK: "43", JHN: "44", ACT: "45",
  ROM: "46", "1CO": "47", "2CO": "48", GAL: "49", EPH: "50",
  PHP: "51", COL: "52", "1TH": "53", "2TH": "54", "1TI": "55",
  "2TI": "56", TIT: "57", PHM: "58", HEB: "59", JAS: "60",
  "1PE": "61", "2PE": "62", "1JN": "63", "2JN": "64", "3JN": "65",
  JUD: "66", REV: "67",
};

export function usfmFilename(book: string): string {
  const num = BOOK_NUMBERS[book] ?? "00";
  return `${num}-${book}.usfm`;
}

// Book-specific export branch name: `{BOOK}-be-{user1}-{user2}-...`, where the
// usernames are everyone who made a human edit to *this* resource of *this*
// book, in first-edit order (see ExportWorkflow.contributorsFor). `be` = bible
// editor. With no human contributors the name is `{BOOK}-be-mechanical` — the
// synthetic "mechanical" contributor stands in for machine-only changes (e.g. a
// TWL reorder). It is NOT cosmetic: the DCS-side validate workflow triggers on
// `push: branches: ['*-be-*']` (see docs/dcs-workflows/*.validate-be-branch.yaml)
// and the merge workflow re-checks for `-be-` — both requiring the *trailing*
// dash. A suffix-less `{BOOK}-be` matches neither, so those branches were never
// validated and never auto-merged, while Gitea still reported a green combined
// status (no/skipped checks count as success). Keep every branch carrying `-be-`.
//
// "mechanical" is a name, not an authority: nothing reads a contributor list back
// out of a branch name (consumers only take the book, splitting on "-be"), so a
// real DCS user named "mechanical" would be indistinguishable here but harmless.
//
// usernames are sanitized to the git ref-safe set (alphanumerics, dot, dash,
// underscore) so a stray character can't produce an unpushable branch. Our DCS
// usernames are already in that set; this is just belt-and-suspenders.
// Stand-in "username" for a machine-only export (no human contributors).
export const MECHANICAL_CONTRIBUTOR = "mechanical";

export function buildExportBranch(book: string, usernames: string[]): string {
  const safe = usernames
    .map((u) => u.replace(/[^A-Za-z0-9._-]/g, ""))
    .filter((u) => u.length > 0);
  return `${book}-be-${safe.length === 0 ? MECHANICAL_CONTRIBUTOR : safe.join("-")}`;
}

// ── Branch-name override ─────────────────────────────────────────────────────
//
// WHY THIS EXISTS. Everything above is built so a branch carries `-be-` and is
// therefore validated and AUTO-MERGED by DCS's own workflows. There is one case
// where auto-merge is exactly wrong: a correction to a PUBLISHED book. Those
// books are frozen because their content is in a cut release (v91), so a fix to
// them has to land as a branch + PR that a uW maintainer reviews and merges
// himself, then re-releases. `allowLocked` already lets such an export through
// our own gate — but on a `-be-` branch, DCS's `merge-be-pr.yaml` would merge it
// into master without anyone looking, which is the whole thing we are avoiding.
//
// So the override's ONLY purpose is to produce a branch DCS will NOT auto-merge,
// which is why a name carrying `-be-` is rejected rather than sanitized: passing
// one would silently restore the auto-merge it exists to prevent.
//
// TWO CONSEQUENCES THE OPERATOR MUST KNOW, both from the `push: branches:
// ['*-be-*']` trigger in docs/dcs-workflows/*.validate-be-branch.yaml:
//   1. DCS's validate workflow does NOT run on this branch. Our own
//      validateUsfm / shrink-guard / collapse passes are the only gate, so the
//      export must be run with them intact (never with a shrink override
//      stacked on top).
//   2. Gitea will still report a GREEN combined status, because no/skipped
//      checks count as success (the same trap the suffix-less `{BOOK}-be` bug
//      hit). Green here means "nothing ran", not "validated" — the PR body says
//      so, so the maintainer isn't misled.
//
// PRUNING, both directions. pruneSupersededBranches does NOT glob a name shape —
// it reads this (book, resource)'s `export_snapshots` history and deletes every
// branch that is not the run's own. So an override run must not run the prune (it
// would delete the normal lineage's live branch and close its PR), and a later
// normal export must not delete the override branch (a maintainer is reviewing
// it). The second half is enforced there by pruning only branches carrying
// `-be-`; this validator's rejection of `-be-` is what makes that test sound.
const BRANCH_OVERRIDE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export function exportBranchOverrideValid(name: string): boolean {
  if (!BRANCH_OVERRIDE_RE.test(name)) return false;
  // The point of the override (see above) — never an auto-merging branch.
  // Case-INSENSITIVE, which is deliberately stricter than the DCS glob we are
  // guarding against. If that glob is literal, `MIC-BE-x` would not auto-merge
  // and we reject a name that was technically safe — a harmless false refusal. If
  // it ever lowercases the ref, `MIC-BE-x` WOULD auto-merge and a case-sensitive
  // check here would have waved through exactly the branch this rejects. Only one
  // of those two errors can rewrite a released book.
  if (/-be-/i.test(name)) return false;
  // git ref rules the character class alone doesn't cover.
  if (name.endsWith(".lock") || name.endsWith(".") || name.includes("..")) return false;
  return true;
}

// Narrow gating, an EXACT structural mirror of lockOverrideAllowed in
// publishedGuard.ts and shrinkOverrideAllowed in shrinkGuard.ts — read those
// comments too. Both resolved counts (never the raw params) must be exactly 1,
// so an unrecognized book or resource string — which widens to every book /
// ALL_RESOURCES in exportWorkflow's resolution — cannot hand one branch name to
// a multi-book run and collapse several books onto a single branch, each
// overwriting the last. Every cron path omits branchName, so the nightly is
// untouched no matter what params reach it.
// Which of this (book, resource)'s historical branches may pruneSupersededBranches
// DELETE. Pure so the rule is testable without a Workflow context — the method it
// serves is private and reaches DCS, and this decision destroys branches (and,
// through them, open PRs), so it must not be the untested half of that method.
//
// `stale` comes from export_snapshots history, which records EVERY branch we have
// pushed for this pair — including hand-named ones from the `branchName` override,
// which a uW maintainer may be mid-review on. buildExportBranch always emits
// `-be-`; the override refuses it. So that substring is the line between "a branch
// we generated and can recycle" and "someone is using this".
//
// LEGACY_EXPORT_BRANCH is always prunable: it predates the `-be-` scheme and is
// ours by definition.
export function prunableBranches(
  stale: readonly string[],
  keepBranch: string,
  legacyBranch: string,
): string[] {
  return [...new Set([...stale.filter((b) => b.includes("-be-")), legacyBranch])].filter(
    (b) => b && b !== keepBranch,
  );
}

// The export params for one resource of a locked-book push (books.ts's
// POST /:book/lock/push). Pure because the choice it encodes is the whole safety
// property of that route and must not live only inside a handler that needs D1
// and a Workflow binding to exercise.
//
// TWO INTENTS. Without `branchName` this is "publish now": the generated `-be-`
// branch, which is what a lock admin wants after fixing something in a book they
// just re-locked. With `branchName` it is "stage for review".
//
// WHAT ACTUALLY MAKES STAGING SAFE is the branch name alone. `-be-` is the
// substring DCS's own workflows trigger on: the validate workflow fires on
// `push: branches: ['*-be-*']` and the merge bot re-checks for it, so a branch
// without it is neither validated nor merged by anything on their side. Hence the
// hard guard below.
//
// `validateAndMerge` is set consistently with the intent, but do NOT read it as
// the guard: postExport.ts ships `VALIDATORS = []` (TEMP DISABLED 2026-05-21), so
// runPostExport is a no-op today, and even re-enabled it acts on the legacy
// `live-snapshot → master` PR rather than on a staged branch. Stated plainly
// because a future reader trusting this flag as the safety property would be
// trusting nothing.
export function lockPushExportParams(
  book: string,
  resource: Resource,
  branchName?: string,
): { book: string; resource: Resource; allowLocked: true; validateAndMerge: boolean; branchName?: string } {
  if (branchName === undefined) {
    return { book, resource, allowLocked: true, validateAndMerge: true };
  }
  // Defense in depth. Every caller validates first (bookImport.ts's /lock/push,
  // exports.ts's /run, and branchOverrideAllowed downstream), so reaching here
  // with an auto-merging name is a programming error — and the failure it would
  // cause is the precise one staging exists to prevent: a published-book change
  // merged to master with nobody reviewing. Throwing is the only safe direction;
  // falling back to publish-now would silently BE that failure.
  if (!exportBranchOverrideValid(branchName)) {
    throw new Error(`lockPushExportParams: unsafe staging branch ${JSON.stringify(branchName)}`);
  }
  return { book, resource, allowLocked: true, validateAndMerge: false, branchName };
}

// Issue #1127 (decision B): whether one export step of a lock/push (an
// allowLocked run on a locked book) put the app's ULT/UST render on Door43, and
// where. Only a step that committed counts: every guard return, a dry run, an
// `unchanged` render (nothing pushed) and a failed step leave the alert alone.
// `target` is what the branch does next, which decides the alert's wording:
// `auto` is the generated `-be-` branch DCS validates and merges on its own,
// `review` a staging branch nothing merges automatically (lockPushExportParams),
// `master` an explicit branchName:"master" that committed straight to master.
// `date` comes from the run's own timestamp, so a Workflow replay builds the same
// alert condition.
export function lockedPushLanded(
  result: {
    resource: string;
    branch: string | null;
    dcsCommitSha: string | null;
    dcsSkippedReason: string | null;
    prNumber: number | null;
  },
  opts: { allowLocked: boolean; bookLocked: boolean; branchOverride: string | null; observedAt: number },
): LockedPush | null {
  if (!opts.allowLocked || !opts.bookLocked) return null;
  if (result.resource !== "ult" && result.resource !== "ust") return null;
  if (result.dcsSkippedReason != null || !result.dcsCommitSha || !result.branch) return null;
  return {
    date: new Date(opts.observedAt).toISOString().slice(0, 10),
    branch: result.branch,
    prNumber: result.prNumber,
    target: result.branch === "master" ? "master" : opts.branchOverride != null ? "review" : "auto",
  };
}

export function branchOverrideAllowed(
  params: { branchName?: string; book?: string; resource?: string },
  resolvedBookCount: number,
  resolvedResourceCount: number,
): boolean {
  if (typeof params.branchName !== "string" || params.branchName.length === 0) return false;
  if (!exportBranchOverrideValid(params.branchName)) return false;
  if (!params.book || !params.resource) return false;
  return resolvedBookCount === 1 && resolvedResourceCount === 1;
}

// ── TSV builders ─────────────────────────────────────────────────────────────
// Column order matches docs/samples/*.tsv exactly. Downstream tooling is
// positional; reorder and consumers break.

const TN_HEADERS = ["Reference", "ID", "Tags", "SupportReference", "Quote", "Occurrence", "Note"];
const TQ_HEADERS = ["Reference", "ID", "Tags", "Quote", "Occurrence", "Question", "Response"];
const TWL_HEADERS = ["Reference", "ID", "Tags", "OrigWords", "Occurrence", "TWLink"];

// Cell escape: TSV is line-oriented, so tab/newline in a cell would corrupt
// the row. unfoldingWord convention encodes real newlines inside a Note as
// the two-character literal "\n" (already how notes are stored in D1). A bare
// \r (no trailing \n) gets the same escape — it would otherwise pass through.
function tsvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  return String(v).replace(/\r\n/g, "\n").replace(/\r/g, "\\n").replace(/\n/g, "\\n").replace(/\t/g, " ");
}

function tsvLine(cells: unknown[]): string {
  return cells.map(tsvCell).join("\t");
}

// The Occurrence invariant lives in occurrenceRule.ts (pure leaf, shared with
// rows.ts's save path so render-time and save-time cannot drift apart).
// renderOccurrence is the render-time coercion; it applies the same per-kind
// rule as the save path, because Occurrence is not editable in the UI.

// TWL canonical ordering (normalizeWordText / buildUltSequenceMap /
// twlSortPosition / the per-verse sequencing) moved to twlCanonicalOrder.ts so
// the reimport post-pass shares the exact same ordering code path as this
// export. buildTwlTsv below consumes it via orderTwlRows.

// Tags column filter for tn/tq — measured on DCS master 2026-08-10:
// ISSUE:MATCH_FAIL (1,568), at-fit (214), both together (14), keep (1), and
// one garbage "I" (1) — 1,797 rows across ISA, NUM, ECC, DAN, ZEC, HOS, MIC.
// These are stale AI-pipeline diagnostics and no editor surface displays them.
// (bp-assistant still writes e.g. ISSUE:MATCH_FAIL into D1 and master — seen
// 2026-09-28 — so "nothing writes them" is not true, but the column is
// pipeline-owned either way.) The DCS maintainer
// hand-blanks this column before every release ("tags that mean nothing to
// GL/OL translators") and our export puts them back the next night — he's
// done the manual blank at least twice (2026-06-18, 2026-08-07). So tn/tq
// always export an empty Tags column; the stored D1 value is untouched.
// Because the blanking is deliberate, tsvRevertReport ignores the Tags column
// for tn/tq: a Tags-only difference can never be a lost hand-edit (#1029).
//
// This is NOT the translator "keep this note through an AI run" flag — that's
// the `preserve` column (see pipelineImport.ts ~line 1053), not `tags`.
// Because Tags is blanked, master never tells the bot which notes are kept (the
// bot only honors a KEEP value there): the editor sends them as options.kept on
// a notes run instead (keptNotes.ts, issue #1152).
//
// twl keeps its `tags` as-is: Shell.tsx can set a real tag on TWL creation,
// so that column is human-ownable and not part of this stale-diagnostic mess.
//
// Side effect (intended, benign): computeEditedFieldMerge (reimportClassify.ts)
// always adopts master's tags for tn/tq on a per-field merge. Once master's
// tags are blank, that merge will gradually pull blanks back into D1 on
// subsequent syncs — self-healing the stored data over time with no explicit
// sweep needed.
export function exportTags(kind: "tn" | "tq" | "twl", value: string | null | undefined): string {
  if (kind === "twl") return value ?? "";
  return "";
}

export function buildTnTsv(rows: TnRow[]): string {
  const body = sortRowsByReference(rows).map((r) =>
    tsvLine([r.ref_raw, r.id, exportTags("tn", r.tags), r.support_reference, r.quote, renderOccurrence("tn", r.quote, r.occurrence), normalizeNoteText(r.note)]),
  );
  return [TN_HEADERS.join("\t"), ...body].join("\n") + "\n";
}

export function buildTqTsv(rows: TqRow[]): string {
  const body = sortRowsByReference(rows).map((r) =>
    tsvLine([r.ref_raw, r.id, exportTags("tq", r.tags), r.quote, renderOccurrence("tq", r.quote, r.occurrence), normalizeNoteText(r.question), normalizeNoteText(r.response)]),
  );
  return [TQ_HEADERS.join("\t"), ...body].join("\n") + "\n";
}

export interface TwlTsvResult {
  tsv: string;
  sortOrderUpdates: Array<{ id: string; sort_order: number }>;
}

export function buildTwlTsv(rows: TwlRow[], input?: UsfmInputs): TwlTsvResult {
  // Shared per-verse ordering (moved to twlCanonicalOrder.ts). Produces the
  // reference-ordered rows, each row's canonical index within its verse, and the
  // sort_order diff — the identical code path the reimport canonical post-pass
  // uses, so export and reimport agree on canonical order.
  const { referenceOrdered, versePositions, sortOrderUpdates } = orderTwlRows(
    rows,
    input?.verses ?? [],
    input?.twTitles ?? null,
    input?.lockedVerses ?? null,
  );

  const body = referenceOrdered
    .map((row, originalIndex) => ({ row, originalIndex }))
    .sort((a, b) => {
      const sameVerse =
        a.row.chapter === b.row.chapter &&
        a.row.verse === b.row.verse;

      if (sameVerse) {
        const aPos = versePositions.get(a.row.id) ?? a.originalIndex;
        const bPos = versePositions.get(b.row.id) ?? b.originalIndex;

        if (aPos !== bPos) {
          return aPos - bPos;
        }
      }

      return a.originalIndex - b.originalIndex;
    })
    .map(({ row }) =>
      tsvLine([
        row.ref_raw,
        row.id,
        row.tags,
        row.orig_words,
        renderOccurrence("twl", row.orig_words, row.occurrence),
        row.tw_link,
      ]),
    );

  return {
    tsv: [TWL_HEADERS.join("\t"), ...body].join("\n") + "\n",
    sortOrderUpdates,
  };
}

// ── Export shrink guard (truncation backstop) ───────────────────────────────
// Refuse to commit a TSV render that would delete a large fraction of the rows
// currently on master. This is the second line of defense behind fetchText's
// completeness check: the twl_PSA incident shipped a D1 holding 4880 of 7776
// rows over master and silently deleted 2,896. Even if a partial load ever slips
// past the fetch guard, the export must not wipe most of a book off master
// without a human in the loop. A translator legitimately removing >5% of a
// book's rows in a single night is effectively unheard of, so the cost of a
// false positive (one skipped book + a banner alert to review) is negligible
// next to the catastrophe it prevents. Returns true = REFUSE to commit.
//   renderedRows — rows in the about-to-be-committed render (D1 live rows)
//   masterRows   — rows in the current master file (data rows, header excluded)
// Floors: ignore tiny books (>25 rows lost) and require >5% shrink so ordinary
// edits never trip it; PSA lost 2,896 of 7,776 (37%) and trips easily.
export function exportTsvShrinkRefused(renderedRows: number, masterRows: number): boolean {
  if (masterRows <= 0) return false; // nothing on master to protect
  const lost = masterRows - renderedRows;
  if (lost <= 25) return false; // small/no shrink (incl. growth) — fine
  return lost / masterRows > 0.05;
}

// ── Shrink attribution (which of master's rows we can account for) ──────────
// The guard above rightly refuses ANY render that would drop a large share of
// master's rows — but its alert used to unconditionally claim "this looks like
// an incomplete D1 load (truncated fetch), not a real deletion", which was
// wrong for 1CH TQ, where an ID-set diff against production proved all 62 of
// the missing rows carry HUMAN deletion tombstones in D1 (zero unexplained
// residual) — a real, deliberate cleanup of unhelpful genealogy questions,
// not truncation. parseTsvIds pulls master's row IDs out of its raw TSV body
// so the caller (checkTsvShrink) can split "missing" into "D1 deliberately
// removed" vs "D1 simply doesn't have", and judge only the latter half.
//
// Column index 1 is `ID` in all three TSV schemas (see TN_HEADERS/TQ_HEADERS/
// TWL_HEADERS above). Returns null — "unparseable" — when the header or any
// data row doesn't look like what we expect; the caller MUST fall back to the
// count-only guard in that case. Failing closed matters here: a body we can't
// parse must never be allowed to "explain" missing rows.
export function parseTsvIds(raw: string): string[] | null {
  const lines = raw.split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length === 0) return null;
  const header = lines[0].split("\t");
  if (header[1] !== "ID") return null;
  const ids: string[] = [];
  for (const line of lines.slice(1)) {
    const id = line.split("\t")[1]?.trim();
    if (!id) return null;
    ids.push(id);
  }
  return ids;
}

// Defect 5: a duplicated ID within master's own TSV means attribution can't
// tell which physical row owns that ID — collapsing to a Set (as
// attributeTsvShrink does for its own "how many distinct rows are missing"
// bookkeeping) silently treats N duplicate lines as one row, understating the
// real loss. This repo has real history of duplicate/colliding IDs (the ISA 48
// delete+duplicate incident; the digit-first row-id collision bug), so the
// caller (checkTsvShrink) must fail closed on any duplicate BEFORE attempting
// attribution, rather than let attributeTsvShrink's Set quietly dedupe them
// into an explainable loss. Pure so it can be tested directly.
export function countDuplicateMasterIds(masterIds: string[]): number {
  const seen = new Set<string>();
  let duplicates = 0;
  for (const id of masterIds) {
    if (seen.has(id)) duplicates++;
    else seen.add(id);
  }
  return duplicates;
}

// A removal entry's `source` counts as human-authored intent to remove the
// row, unconditionally — by name, not by what it carries in `user_id`. `null`
// is the in-app human delete (rows.ts:861-865) and trash (rows.ts:973-980) —
// both omit the column. `nightly_finalize` (index.ts:262) is
// machine-EXECUTED but human-AUTHORED: it's the nightly promotion of a
// human's trash to a deleted_at tombstone (written with user_id NULL — see
// index.ts:280), so it counts too regardless.
//
// Every OTHER source — a one-off repair script's delete, the ECC ch1
// de-duplication (2026-08-20), a future repair not yet written — is judged by
// `isHumanIntentRemoval` below on what the entry PROVES (a real user_id, on a
// source that isn't a known machine one) rather than on whether its author
// happened to spell the source `data_restoration`, `data_repair`, or
// something not yet invented (#580). This set intentionally stays exactly
// these two names; a new named exception here would recreate the same
// naming-convention trap #580 fixed.
export const HUMAN_INTENT_REMOVAL_SOURCES: ReadonlySet<string | null> = new Set<string | null>([
  null,
  "nightly_finalize",
]);

// Sources whose removal decision is NEVER a person's, however `user_id` reads
// on the entry — checked before the generic user_id fallback in
// isHumanIntentRemoval, so neither can ever credit these:
//   - `dcs_reimport` (bookReimport.ts prune path, e.g. ~line 5116): tombstones
//     write user_id NULL, but even where other dcs_reimport writes bind a
//     userId it is contextual (the row's prior editor), not an attribution of
//     THIS deletion to a person.
//   - `ai_pipeline` (pipelineImport.ts ~line 1253): the delete's user_id is the
//     job's triggering user, not a person who reviewed and chose to remove
//     this specific row — the AI made that call.
export const MACHINE_REMOVAL_SOURCES: ReadonlySet<string> = new Set(["dcs_reimport", "ai_pipeline"]);

// Whether one removal entry proves a human meant to remove this row (#580).
// `null` and `nightly_finalize` are always human intent, by construction (see
// HUMAN_INTENT_REMOVAL_SOURCES above). A known machine source is never human
// intent, whatever `userId` says (see MACHINE_REMOVAL_SOURCES above). Any
// other source — the repair-script bucket, named however its author liked —
// is human intent iff it carries a real `userId`: a person attributed the
// removal to themselves, which is what actually proves intent, rather than a
// naming convention nobody enforces.
export function isHumanIntentRemoval(source: string | null, userId: number | null): boolean {
  if (HUMAN_INTENT_REMOVAL_SOURCES.has(source)) return true;
  if (source !== null && MACHINE_REMOVAL_SOURCES.has(source)) return false;
  return userId != null;
}

// Splits master's row loss into "explained" (D1's newest removal entry for
// the row is human-authored, per HUMAN_INTENT_REMOVAL_SOURCES) vs
// "unexplained" (D1 has no record of the row at all, or its newest removal
// entry is machine-authored) — the truncated-fetch signature, e.g. the
// twl_PSA clobber: 2,896 missing rows with zero tombstones.
//
// Three incidents this must resolve:
//   - 1CH TQ:  62 missing rows, all 62 human tombstones (source NULL), 0
//              unexplained — a real, deliberate cleanup. Must SHIP. (Stated as
//              the invariant, not absolute counts: both master and D1 keep
//              growing, so a "master N / render M" snapshot decays. Validated
//              against prod at 464 master / 402 live, where the 62/62/0 split
//              held exactly.)
//   - twl_PSA: master 7,776 / render 4,880 / 2,896 rows absent from D1
//              entirely, zero tombstones — truncated load. Must BLOCK.
//   - HAB (stale trash): a translator trashes a tn row (source NULL), then
//     untrashes it — the 'trash' edit_log entry stays forever, 'untrash' is a
//     separate entry and does not delete it. Weeks later a truncated-fetch
//     reimport prune tombstones the same row with source='dcs_reimport'. The
//     row is now both currently-removed AND has a human removal entry
//     somewhere in its history — crediting on "any historical human entry"
//     wrongly ships this. Keying on the NEWEST removal entry per row (via
//     `removals`, which the caller MUST pass ordered oldest -> newest so
//     last-write-wins) fixes it: newest is 'dcs_reimport' -> unexplained.
//     (The mirror case — trash(NULL) then nightly_finalize(delete) — has
//     newest 'nightly_finalize', which IS human intent, so it's explained.)
//
// Pure — the caller resolves `rowStates` / `removals` from D1, and
// `renderedIds` from the rendered TSV itself (parseTsvIds).
export function attributeTsvShrink(args: {
  masterIds: string[];
  // IDs parsed (via parseTsvIds) from the RENDERED TSV that is about to be
  // committed. This — not a second D1 read — is the authoritative answer to
  // "is this master row in what we're about to ship": the render is captured
  // once, at one point in time, by buildResource; a fresh D1 query taken
  // later (after the R2 put, contributor lookup, freshness fetch, master
  // fetch) is a DIFFERENT point in time and can disagree with what's actually
  // about to be shipped. Concretely: master holds {A,B}; the render includes
  // A because B was tombstoned by a human. Between render and a later D1
  // read, a translator restores B and deletes A. A re-query would see A
  // removed (credited, since a human entry exists) and B live (skipped) and
  // ship — deleting B, the very row the human just restored. Deriving
  // liveness from the render instead makes this race benign either
  // direction: a row restored after the render was captured is simply absent
  // from the render (and not removed in D1 either) → unexplained → blocks
  // (fail-safe, not silently wrong). A row deleted from D1 after the render
  // was captured is still present in the render → still treated as live →
  // shipping does not delete it (correct, since the render is what's actually
  // being committed).
  renderedIds: string[];
  // Every row for this book+kind, exactly as SELECTed from <kind>_rows. Used
  // ONLY to corroborate that a master row missing from the render was a
  // DELIBERATE removal (D1 currently holds it deleted/trashed) — never to
  // determine liveness; the render alone is the source of truth for that
  // (see `renderedIds` above).
  rowStates: Array<{ id: string; deleted_at: number | null; trashed_at?: number | null }>;
  // edit_log removal entries for this book+kind, action IN ('delete','trash').
  // `id` is edit_log's own autoincrement PK — attributeTsvShrink picks each
  // row_key's newest entry itself (by MAX id), so the caller's query order no
  // longer matters (Defect 6: deleting an `ORDER BY` used to be able to
  // silently break the HAB fix below with every test still green, because the
  // tests hand-built already-sorted arrays. The SQL still orders by id ASC —
  // harmless, and it keeps the intent legible — but correctness doesn't lean
  // on it anymore).
  // `user_id` feeds isHumanIntentRemoval's generic (non-named-source) branch
  // — absent/undefined is normalized to null below, which reads as "nobody
  // attributed this removal to themselves" (never credited on its own).
  removals: Array<{ row_key: string; source: string | null; id: number; user_id?: number | null }>;
  resource: "tn" | "tq" | "twl";
}): { liveCount: number; missing: number; explained: number; unexplained: number } {
  const { masterIds, renderedIds, rowStates, removals, resource } = args;

  // The render is the sole source of "live" — see `renderedIds` doc above.
  const liveIds = new Set(renderedIds);
  const liveCount = liveIds.size;

  // Defect 1: a row may be credited only when D1 actually holds it in a
  // removed state right now — NOT merely because edit_log has some removal
  // entry for the id. An id absent from `rowStates` entirely is the twl_PSA
  // truncated-fetch signature ("D1 has no row at all"), and that is never
  // explainable by an audit entry: a translator can trash(NULL) a tn row and
  // then untrash it, leaving a permanent stale removal entry on a row that is
  // once again live (untrash is a separate action, not itself a removal
  // entry) — or a human delete+restore (rows.ts) leaves the same shape. If
  // that row's id later vanishes from D1 altogether via a truncated load, it
  // must still read as unexplained, whatever edit_log says about its past.
  const removedIds = new Set<string>();
  for (const row of rowStates) {
    const isRemoved = row.deleted_at != null || (resource === "tn" && row.trashed_at != null);
    if (isRemoved) removedIds.add(row.id);
  }

  // Last-write-wins over `removals`, keyed by each entry's own `id` (not
  // arrival order) so out-of-order input can't invert the HAB stale-trash
  // case.
  const newestRemoval = new Map<string, { source: string | null; userId: number | null; id: number }>();
  for (const r of removals) {
    const cur = newestRemoval.get(r.row_key);
    if (!cur || r.id > cur.id) {
      newestRemoval.set(r.row_key, { source: r.source, userId: r.user_id ?? null, id: r.id });
    }
  }

  const uniqueMasterIds = new Set(masterIds);
  let explained = 0;
  let unexplained = 0;
  for (const id of uniqueMasterIds) {
    if (liveIds.has(id)) continue;
    // Both conditions required: D1 must currently hold the row removed, AND
    // its newest removal entry must be human-authored (#580: judged by
    // isHumanIntentRemoval, not by Set membership on the raw source name).
    // Either alone is not enough — see the Defect 1 comment above.
    const newest = removedIds.has(id) ? newestRemoval.get(id) : undefined;
    const isHumanIntent = newest !== undefined && isHumanIntentRemoval(newest.source ?? null, newest.userId);
    if (isHumanIntent) explained++;
    else unexplained++;
  }
  return { liveCount, missing: explained + unexplained, explained, unexplained };
}

// Fix 4: maps a checkTsvShrink refusal `detail` string to the operator-facing
// explanation of what happened and what to do about it. Pulled out as a pure,
// exported function so every refusal kind checkTsvShrink can produce is
// unit-testable directly, rather than only reachable through
// recordShrinkSkipAlert's D1-touching caller (exportWorkflow.ts). The
// previous inline version's fallback branch asserted "Master's ID column
// couldn't be parsed" for ANY unrecognized detail shape — exactly the
// truncated-fetch misdiagnosis this file exists to fix, silently reopened for
// any future refusal kind added to checkTsvShrink without a matching branch
// here. The fallback below is neutral instead: it names the problem as
// "unrecognized" rather than inventing a specific (and possibly wrong) cause.
//
// Note: `render_ids_unreadable` / `render_inconsistent_*` (added alongside
// this function, see FIX 1/2) are deliberately checked for exact/prefix match
// BEFORE the `_ids_unreadable` substring check below — "render_ids_unreadable"
// itself contains the substring "_ids_unreadable", so the more specific check
// must run first or it would be misreported as a MASTER parse failure.
export function describeShrinkRefusal(
  detail: string,
  ctx: { renderedRows: number; masterRows: number | null; explained?: number; unexplained?: number },
): { signature: string; remedy: string } {
  const { masterRows, explained, unexplained } = ctx;
  const lost = masterRows != null ? masterRows - ctx.renderedRows : null;

  if (detail === "master_unreadable") {
    // Master couldn't be FETCHED at all — nothing was parsed, nothing was
    // compared. Distinct from "parsed but the ID column looked wrong".
    return {
      signature: `Master itself couldn't be fetched from DCS, so nothing could be compared at all.`,
      remedy: `Check DCS connectivity/rate limits, then re-export.`,
    };
  }
  if (detail === "render_ids_unreadable") {
    // FIX 2: deliberately NOT `shrink_`-prefixed, so allowShrink's override
    // gate (which only recognizes the `shrink_` prefix as overridable) can
    // never bypass this — same reasoning as `master_unreadable`: a human
    // authorizing "yes, I meant to delete those rows" cannot also be taken as
    // authorizing "and ship a render whose own ID column can't be parsed".
    return {
      signature: `Our own rendered TSV's ID column couldn't be parsed, so the render can't be checked against master at all.`,
      remedy: `Inspect the export snapshot for this book/resource for a malformed render, then re-export.`,
    };
  }
  if (detail.startsWith("render_inconsistent_")) {
    // FIX 2: also NOT `shrink_`-prefixed — an operator's shrink override
    // cannot speak to "our own render disagrees with its own row count",
    // which is a bug in the render, not a deletion needing sign-off.
    return {
      signature:
        `Our own rendered TSV's parsed row count disagrees with the row count captured earlier in the ` +
        `same export run — an inconsistency in OUR render, not a comparison against master.`,
      remedy: `Inspect the export snapshot for this book/resource before re-exporting; this points at a bug in the render itself.`,
    };
  }
  if (detail.includes("_master_duplicate_ids_")) {
    // Defect 5's fail-closed case: master's own ID column has duplicates.
    return {
      signature:
        `Master's file for this book/resource contains duplicate row IDs, so attribution can't tell ` +
        `which physical row owns which ID.`,
      remedy: `Find and resolve the duplicate IDs in master's file, then re-export.`,
    };
  }
  if (detail.includes("_ids_unreadable")) {
    // Master's IDs genuinely couldn't be parsed (bad header / blank ID cell).
    return {
      signature: `Master's ID column couldn't be parsed, so the loss couldn't be attributed.`,
      remedy: `Re-sync from master, verify the row count, then re-export.`,
    };
  }
  if (detail.includes("_unexplained_") && typeof unexplained === "number" && lost != null) {
    // IDs parsed and attribution ran: some (or all) of the loss traces to a
    // human deletion tombstone in D1, but `unexplained` residual remains.
    //
    // Gated on the DETAIL string, not just on `unexplained` being a number.
    // Keying only on the context would hand this attribution wording to any
    // future refusal kind that happens to carry counts, asserting a
    // truncated-load signature nobody measured — the same "state a cause you
    // didn't check" defect this whole function exists to remove. An
    // unrecognized detail must reach the neutral fallback below even when the
    // counts are present.
    // Denominator: `missing` is what attribution actually measured — the SIZE
    // of the master-ID set absent from the render (= explained + unexplained).
    // `lost` is only the row-COUNT delta (masterRows - renderedRows); when the
    // render also ADDS rows (routine), missing = lost + additions, and using
    // `lost` here states impossible arithmetic ("40 of the 30 missing rows…").
    // The block/ship decision (unexplained === 0) was always ID-based and is
    // untouched — this is wording only.
    const missing = (explained ?? 0) + unexplained;
    const additions = missing - lost;
    const explainedNote =
      explained && explained > 0
        ? ` (${explained} of the ${missing} were human deletions in D1 and were credited)`
        : "";
    const additionsNote =
      additions > 0
        ? ` The render also adds ${additions} new row(s), which is why the raw count only shrinks by ${lost}.`
        : "";
    return {
      signature:
        `${unexplained} of the ${missing} missing rows aren't accounted for by any deliberate deletion in ` +
        `D1${explainedNote} — that's the truncated-load signature.${additionsNote}`,
      remedy: `Re-sync from master, verify the row count, then re-export.`,
    };
  }
  // Unrecognized detail shape — neutral fallback, never guess a cause.
  return {
    signature: `Refusal reason not recognized (${detail}); inspect the export snapshot.`,
    remedy: `Inspect the export snapshot, then decide whether to re-export.`,
  };
}

// ── Export alignment-shrink guard (ULT/UST verse backstop) ───────────────────
// The TSV shrink guard above protects row counts; this protects \zaln word
// alignment on the scripture (verse) resources, where the row==line model
// doesn't apply. The motivating incident: a translator's one-word text edit
// collaterally flattened \zaln milestones on UNTOUCHED words (1CH 4:21,
// NUM 24:7/8/16/19/20/24), the regressed verse landed in D1, and the nightly
// export — which has no alignment check — committed the loss to en_ult master.
// The interactive guard (guardBlocksSave) now catches that at write time, but
// this is the export-path backstop for any aligned verse that is ALREADY
// regressed in D1 (e.g. it landed before the interactive guard existed, or via
// an ingress path the guard doesn't cover).
//
// This used to compare a coarse aligned-WORD COUNT and EXEMPT any verse whose
// plain text changed — which exactly skipped the incident verses (1CH 4:21
// "Lekah"→"Lecah" was a genuine text edit PLUS collateral \zaln loss on
// untouched words; the text-changed exemption let it ship). That was the same
// blind spot as the 6980fd72 `wordSequenceUnchanged` narrowing removed from the
// interactive guard. Now it runs the SAME analyzer the write-time guard uses —
// `analyzeAlignmentDelta` — per verse, so the export net and `guardBlocksSave`
// agree on what "collateral loss" means.
//
// REFUSE if any word present in BOTH master and render (matched by surface +
// occurrence via the LCS path) HAD a \zaln source and is now fully bare
// (`reason === "lost"`) — the flatten / collateral-loss signature — REGARDLESS
// of whether the verse's plain text also changed (that's the whole point). A
// re-pointed source on an otherwise-unchanged word (`reason === "changed_source"`)
// is the signature of a LEGITIMATE aligner-panel re-alignment, so it is NOT
// blocked (blocking it would over-correct, the inverse error); it's only logged.
//
// Calibration rationale: a false positive costs one skipped nightly export plus
// the existing "Benjamin fix this" alert (a human adjudicates and re-exports),
// while a false negative ships silent alignment loss to master. So this backstop
// errs toward flagging `lost`. Returns the list of offending verse refs
// (empty = safe to commit).
interface VerseAlignStat {
  alignedWords: number;
  verseObjects: unknown[];
}

function countAlignedWords(nodes: unknown[]): number {
  let count = 0;
  const walk = (list: unknown[], underZaln: boolean): void => {
    for (const node of list) {
      if (!node || typeof node !== "object") continue;
      const o = node as Record<string, unknown>;
      const isZaln = o["type"] === "milestone" && o["tag"] === "zaln";
      const nowUnderZaln = underZaln || isZaln;
      if (underZaln && o["type"] === "word" && o["tag"] === "w" && typeof o["text"] === "string") {
        count++;
      }
      const children = o["children"];
      if (Array.isArray(children)) walk(children, nowUnderZaln);
    }
  };
  walk(nodes, false);
  return count;
}

// Map every verse in a USFM blob to its aligned-word count + parsed verseObjects.
// Keyed "chapter:verse" (verse keys can be "front", "12-13" — kept verbatim).
// The verseObjects array is retained so the caller can re-run the SAME
// word-level analyzer the interactive guard uses (analyzeAlignmentDelta).
// Returns null on a PARSE FAILURE (distinct from a parsed-but-empty blob,
// which returns an empty Map). The caller must distinguish the two: an empty
// Map means "parsed, no verses to compare", but a null means "we can't trust
// this USFM at all" and must fail closed.
function verseAlignStats(usfmText: string): Map<string, VerseAlignStat> | null {
  const stats = new Map<string, VerseAlignStat>();
  let json: { chapters?: Record<string, Record<string, unknown>> };
  try {
    json = usfm.toJSON(usfmText);
  } catch {
    return null; // unparseable → signal failure so the caller can fail closed
  }
  const chapters = json.chapters ?? {};
  for (const chapterKey of Object.keys(chapters)) {
    const chapterObj = chapters[chapterKey] as Record<string, unknown>;
    for (const verseKey of Object.keys(chapterObj)) {
      if (verseKey === "front") continue; // chapter-front (\d titles) — not aligned verse body
      const verseObj = chapterObj[verseKey] as { verseObjects?: unknown[] };
      const vos = Array.isArray(verseObj?.verseObjects) ? verseObj.verseObjects : [];
      stats.set(`${chapterKey}:${verseKey}`, {
        alignedWords: countAlignedWords(vos),
        verseObjects: vos,
      });
    }
  }
  return stats;
}

export interface AlignmentShrinkResult {
  refused: boolean;
  // Master was FETCHED but did not PARSE, so nothing was compared per-verse.
  // The ship decision stays refused:false (we can't prove loss), but the
  // caller must NOT treat this as a clean measurement — mapping it to
  // `detail: "ok"` would clear alignment_attention and erase real prior
  // findings ("an absent measurement must never overwrite evidence", see
  // STATE.md). Latent today (usfm.toJSON doesn't throw on malformed strings),
  // but the trap must stay closed for any future parser.
  masterUnparseable?: boolean;
  // Each offending verse names the words that lost their \zaln source so the
  // alert is actionable (which word to re-align), not just a whole-verse aligned
  // count that reads oddly when a verse simultaneously loses one word's source
  // and gains another's (e.g. 3<3, or even 4>3).
  //
  // `sequenceUnchanged` mirrors analyzeAlignmentDelta's own discriminator
  // (index-matched comparison vs the LCS fallback) so the alert can tell
  // apart two very different situations that both surface as "lost words":
  // true collateral de-alignment on text nobody touched (sequence unchanged
  // — the JER 36:11 shape) vs. D1 and master holding two different revisions
  // of the verse, where the named "lost" words are coincidental surface
  // matches between unrelated sentences (sequence changed — the EZK 40
  // shape). This does NOT change the refusal decision above, only what the
  // alert says.
  offenders: Array<{
    ref: string;
    lostWords: string[];
    sequenceUnchanged: boolean;
    // Master's and the render's aligned-word counts for the verse. Carried so
    // classifyAlignmentLossSeverity can tell "a translator didn't drag one
    // word" from "the verse got flattened" — a couple of loose words is not a
    // reason to hold up everyone else's work, a wiped verse is.
    beforeAligned: number;
    afterAligned: number;
  }>;
}

// NOTE ON THE NAME: `refused` now means "alignment loss detected", not "the
// export is off". Whether loss actually withholds the book from Door43 is
// classifyAlignmentLossSeverity's call, and for translator-scale loss the
// answer is no — see its comment. Detection stayed exactly as strict as it was;
// only the consequence moved.
//
// Compare a rendered ULT/UST USFM against the current master USFM. For each
// verse present in BOTH (added/removed verses are skipped — genuine content
// change, not collateral loss), run `analyzeAlignmentDelta(masterVos,
// renderedVos)` — the SAME analyzer the interactive write-time guard
// (guardBlocksSave) uses — and REFUSE (refused=true) if any unexpected loss has
// `reason === "lost"`: a word matched in both by surface + occurrence that HAD a
// \zaln source on master and is now fully bare in the render. That is the
// flatten / collateral-loss signature, and it fires REGARDLESS of whether the
// verse's plain text also changed (the incident verses were genuine text edits
// PLUS collateral loss — the old plain-text exemption skipped exactly them).
//
// `reason === "changed_source"` (a re-pointed source on an unchanged word) is
// the signature of a LEGITIMATE aligner-panel re-alignment, so it is NOT a
// refusal — blocking it would over-correct. Empty master (fresh book) has
// nothing aligned to lose. Each offender carries the de-aligned words' text
// (the `lost` losses) so the workflow alert can name which words to re-align
// instead of reporting an opaque whole-verse aligned count.
export function usfmAlignmentShrinkRefused(
  renderedUsfm: string,
  masterUsfm: string,
): AlignmentShrinkResult {
  const rendered = verseAlignStats(renderedUsfm);
  const master = verseAlignStats(masterUsfm);
  // An unparseable RENDER must never be treated as safe to ship: with no
  // comparison data every master verse would be skipped and the guard would
  // fail OPEN. A corrupt render is exactly the case we must refuse. Fail closed.
  if (rendered === null) {
    return { refused: true, offenders: [{ ref: "*", lostWords: ["unparseable_render"], sequenceUnchanged: true, beforeAligned: 0, afterAligned: 0 }] };
  }
  // An unparseable MASTER (but a parseable render) leaves us with no baseline to
  // compare against — lower risk (we can't prove loss), so we don't refuse on it,
  // but we must not crash. Treat as no comparison data — and FLAG it, so the
  // caller can't mistake "nothing was measured" for "measured clean" (the
  // detail:"ok" → clearAlignmentAttention path must not fire).
  if (master === null) {
    return { refused: false, masterUnparseable: true, offenders: [] };
  }
  // The reachable fail-open: usfm.toJSON does NOT throw on a malformed USFM
  // *string* (only on non-string input), so an empty or garbled render surfaces
  // here as a zero-verse Map, not null. A render that parsed to ZERO verses
  // while master still HAS aligned verses is a render failure, not a legitimate
  // full deletion — and the per-verse "absent from render → skip" rule below
  // would otherwise wave it through (every master verse skipped → refused:false).
  // Fail closed. (A genuinely empty master — fresh book — has nothing to lose.)
  if (rendered.size === 0) {
    const masterHasAligned = [...master.values()].some((s) => s.alignedWords > 0);
    if (masterHasAligned) {
      return { refused: true, offenders: [{ ref: "*", lostWords: ["empty_render"], sequenceUnchanged: true, beforeAligned: 0, afterAligned: 0 }] };
    }
  }
  const offenders: AlignmentShrinkResult["offenders"] = [];
  for (const [ref, masterStat] of master) {
    if (masterStat.alignedWords === 0) continue; // nothing aligned on master to lose
    const renderedStat = rendered.get(ref);
    if (!renderedStat) continue; // verse removed entirely — content change, not our concern
    const delta = analyzeAlignmentDelta(
      { verseObjects: masterStat.verseObjects },
      { verseObjects: renderedStat.verseObjects },
    );
    // Only a fully-lost \zaln source on a word that still exists is collateral
    // loss. changed_source (re-pointing) is legitimate re-alignment — log, allow.
    const lostWords = delta.unexpectedLosses
      .filter((l) => l.reason === "lost")
      .map((l) => l.text);
    if (lostWords.length === 0) continue;
    offenders.push({
      ref,
      lostWords,
      sequenceUnchanged: delta.wordSequenceUnchanged,
      beforeAligned: delta.beforeAligned,
      afterAligned: delta.afterAligned,
    });
  }
  return { refused: offenders.length > 0, offenders };
}

// Does this alignment loss justify withholding the whole book from Door43?
//
// Policy (Benjamin, 2026-08-04): mostly NO. "An unaligned word or two here or
// there is no reason not to sync to Door43 ... don't hold somebody's work back
// because he didn't drag 'and' to the right spot." The app already flags
// unaligned verses (AlignLinkButton's broken-chain icon) and the nightly alert
// now names the verses, so a translator-scale slip is a thing to KNOW, not a
// thing to embargo a book over. What still blocks is loss that looks like a
// BUG on our side — where shipping means writing damage to master that no
// human chose:
//
//   - a flattened verse: master had real alignment and the render has NONE.
//     That is the whole-verse collapse signature (1CH 4:21 / NUM 24), never
//     something a translator does by hand.
//   - a gutted verse: at least half of a verse's aligned words vanished, and
//     at least FLATTEN_MIN_WORDS of them. Dragging is done one word at a time;
//     losing half a verse at once is not dragging.
//   - systemic scale: more verses or more words than any hand-editing session
//     plausibly produced.
//
// Everything else ships, with a warning alert naming the verses.
const FLATTEN_MIN_WORDS = 5;
const SYSTEMIC_VERSES = 20;
const SYSTEMIC_WORDS = 100;

export function classifyAlignmentLossSeverity(
  offenders: AlignmentShrinkResult["offenders"],
): { block: boolean; reason: string } {
  // No offenders means the caller refused for a non-offender reason (master
  // unreadable) — unverifiable, so it keeps blocking. Same for the synthetic
  // sentinels: a broken render is our bug by definition.
  if (offenders.length === 0) return { block: true, reason: "unverifiable" };
  if (offenders.some((o) => o.ref === "*")) return { block: true, reason: "render_broken" };

  const flattened = offenders.filter(
    (o) => o.afterAligned === 0 && o.beforeAligned >= FLATTEN_MIN_WORDS,
  );
  if (flattened.length > 0) {
    return { block: true, reason: `flattened_${flattened.length}:${flattened.map((o) => o.ref).join(",")}` };
  }
  const gutted = offenders.filter(
    (o) => o.lostWords.length >= FLATTEN_MIN_WORDS && o.lostWords.length * 2 >= o.beforeAligned,
  );
  if (gutted.length > 0) {
    return { block: true, reason: `gutted_${gutted.length}:${gutted.map((o) => o.ref).join(",")}` };
  }
  const totalWords = offenders.reduce((n, o) => n + o.lostWords.length, 0);
  if (offenders.length > SYSTEMIC_VERSES || totalWords > SYSTEMIC_WORDS) {
    return { block: true, reason: `systemic_${offenders.length}v_${totalWords}w` };
  }
  return { block: false, reason: `minor_${offenders.length}v_${totalWords}w` };
}

// Pure classification of `usfmAlignmentShrinkRefused`'s offenders, extracted
// so the nightly alert's wording (exportWorkflow.ts's
// recordAlignmentShrinkSkipAlert) can be tested by the strip-types runner —
// exportWorkflow.ts itself isn't. Three cases the alert must word differently:
//
//   - "none": no offenders at all. Reached from checkUsfmAlignmentShrink's
//     `master_unreadable` path (a fetch failure, not a de-alignment) — with
//     no offenders, generic wording read as "0 verse(s) lost alignment...
//     re-align the affected verse(s)", describing a fetch failure as a
//     translator's mistake with the wrong remedy.
//   - "sentinel": the single `ref: "*"` synthetic offender that
//     usfmAlignmentShrinkRefused emits for `unparseable_render` / `empty_render`
//     — a corrupt or empty RENDER, i.e. a bug in OUR rendering, not anything a
//     translator did. Naming which sentinel it was lets the alert say so.
//   - "genuine": real per-verse offenders, split by `sequenceUnchanged` — the
//     existing collateral-de-alignment vs different-revision distinction.
export type AlignmentShrinkAlertClassification =
  | { kind: "none" }
  | { kind: "sentinel"; which: string }
  | {
      kind: "genuine";
      unchanged: AlignmentShrinkResult["offenders"];
      changed: AlignmentShrinkResult["offenders"];
    };

export function classifyAlignmentShrinkOffenders(
  offenders: AlignmentShrinkResult["offenders"],
): AlignmentShrinkAlertClassification {
  if (offenders.length === 0) return { kind: "none" };
  if (offenders.length === 1 && offenders[0].ref === "*") {
    return { kind: "sentinel", which: offenders[0].lostWords[0] ?? "unknown" };
  }
  return {
    kind: "genuine",
    unchanged: offenders.filter((o) => o.sequenceUnchanged),
    changed: offenders.filter((o) => !o.sequenceUnchanged),
  };
}

// ── Export-revert report ────────────────────────────────────────────────────
//
// The shrink/alignment guards above answer "is it SAFE to commit this render
// over master" and either block or ship. Neither one records WHAT actually
// changed when we do ship — so a maintainer's hand-edit on master (a DCS-side
// USFM cleanup, a manual TSV tweak) that our render legitimately overwrites is
// currently invisible until the maintainer notices and complains (see the
// PR #417 "stop reverting Rich's USFM cleanups" incident). This section is
// purely OBSERVATIONAL: it never blocks, never changes what ships, and reuses
// the master content the guards already fetched — no new network fetch.
//
// Canonicalization used by both report builders below: collapse any run of
// whitespace (spaces, tabs, and the run straddling a line break) to a single
// space, then trim. This mirrors the coarse-grained "is this just reflowing,
// not a content change" test normalizeUsfmFormatting-style passes already use
// elsewhere in this file, without importing that (sensitive, off-limits this
// session) module.
// The revert-report comparison string for USFM is `JSON.stringify(verseObjects)`
// (see verseTextByRef below), and JSON.stringify escapes a real newline/tab/CR
// inside a text field as the two literal characters `\n`/`\t`/`\r`, not an
// actual whitespace character — so a bare `\s+` collapse alone would treat a
// real line-break difference as a NON-whitespace difference and misclassify
// pure reflowing as "substantive". Un-escape those sequences to a space FIRST,
// then collapse the resulting whitespace runs, so "a\nb" (from a real
// line-break) and "a b" (from a real space) canonicalize identically.
//
// Also NFC-normalize (see api/src/canonizeHebrew.ts / web/src/lib/hebrew.ts /
// docs/hebrew-normalization.md): the UHB stores Hebrew combining marks in
// legacy Tanakh order (consonant-dagesh-vowel), while AI-emitted `x-content`/
// `x-lemma` and ZEC/LAM milestones come out in NFC order. Same visible glyph,
// different bytes — without folding this, every combining-mark reorder reads
// as a "content" difference and buries genuine reverts in noise (issue #521:
// ~187 of 193 "substantive" alerts on 2026-08-16 were this plus whitespace).
// `.normalize("NFC")` is a no-op on non-Hebrew text (issue #521's own success
// check wants an unrelated English-word change to still classify substantive).
//
// This is shared with the TSV report below, where a Note/Question/Response
// cell can ALSO legitimately contain a literal two-character "\n" (the
// unfoldingWord convention for a real newline inside a TSV cell — see
// tsvCell/normalizeNoteText). Sharing means a TSV cell that differs only by
// "\n" vs a literal space would canonicalize as equal too (classified
// whitespace_only rather than substantive). Accepted as a narrow, rare edge
// case for a purely observational report — not worth a second, TSV-specific
// canonicalizer.
function canonicalizeForRevertCompare(s: string): string {
  return s.normalize("NFC").replace(/\\[nrt]/g, " ").replace(/\s+/g, " ").trim();
}

// Per-verse text extractor for usfmRevertReport. Deliberately a SEPARATE,
// smaller walk from verseAlignStats above (not a refactor of it): verseAlignStats
// is alignment-sensitive code this session must not touch, and this walk only
// needs "what did this verse serialize to", not aligned-word counts. Returns
// null on a parse failure (mirrors verseAlignStats' contract) so the caller
// can decline to report rather than guess.
//
// The comparison string is `JSON.stringify(verseObjects)` — the verse's full
// parsed structure (text nodes AND \zaln/\w milestones), not just plain text.
// Plain text alone would miss a revert that only changes alignment (a \zaln
// source restored/dropped with the surface text untouched), which is exactly
// the kind of "we silently overwrote a hand-fix" case this report exists to
// surface. Chosen over a raw substring of the original USFM because usfm-js
// round-trips whitespace/line-break placement inconsistently between two
// otherwise-equivalent inputs — comparing the PARSED structure is what lets
// the formatting/substantive split below be meaningful instead of noisy.
// Exported (#1233) so scripts/watchdog/exportRevertCheck.mjs judges "did master move at this ref" with this same split.
export function verseTextByRef(usfmText: string): Map<string, string> | null {
  let json: { chapters?: Record<string, Record<string, unknown>> };
  try {
    json = usfm.toJSON(usfmText);
  } catch {
    return null;
  }
  const out = new Map<string, string>();
  const chapters = json.chapters ?? {};
  for (const chapterKey of Object.keys(chapters)) {
    const chapterObj = chapters[chapterKey] as Record<string, unknown>;
    for (const verseKey of Object.keys(chapterObj)) {
      if (verseKey === "front") continue; // chapter-front (\d titles) — not a verse
      const verseObj = chapterObj[verseKey] as { verseObjects?: unknown[] };
      const vos = Array.isArray(verseObj?.verseObjects) ? verseObj.verseObjects : [];
      out.set(`${chapterKey}:${verseKey}`, JSON.stringify(vos));
    }
  }
  return out;
}

export interface UsfmRevertEntry {
  ref: string;
  class: "formatting" | "substantive";
}

export interface UsfmRevertReport {
  entries: UsfmRevertEntry[];
  totalVerses: number;
}

// Compare a rendered ULT/UST USFM against master's CURRENT USFM (the same
// string `checkUsfmAlignmentShrink` already fetched — see exportWorkflow.ts)
// and report every verse we are about to overwrite that actually differs from
// what master holds right now. A verse present on only one side is NOT
// reported — that is new/removed content, the shrink guard's territory, not a
// "we overwrote something" finding. This NEVER decides whether to ship; it
// runs only after the shrink/alignment guards have already allowed the commit.
//
// `baseUsfm` (#870) is the render we published LAST time (book_resource_syncs
// .pushed_r2_key). When given, a differing verse is reported only if master
// ALSO differs from base there: master == base means master never moved at
// that verse since our last publish, so the difference is our own work since
// then and overwriting it loses nothing. Without this, a book where a bot
// merged one chapter reported every verse our translators had touched across
// the whole book. Equality with base is exact (same parsed structure), not
// canonicalized, so a cosmetic-only move on master still reports. Fails open:
// a null or unparseable base reports every differing verse, as before.
export function usfmRevertReport(
  renderedUsfm: string,
  masterUsfm: string,
  baseUsfm: string | null = null,
): UsfmRevertReport {
  const rendered = verseTextByRef(renderedUsfm);
  const master = verseTextByRef(masterUsfm);
  // Either side failing to parse leaves us with no reliable comparison — this
  // report is observational only, so decline to report rather than guess.
  if (rendered === null || master === null) return { entries: [], totalVerses: 0 };
  const base = baseUsfm == null ? null : verseTextByRef(baseUsfm);
  const entries: UsfmRevertEntry[] = [];
  for (const [ref, masterText] of master) {
    const renderedText = rendered.get(ref);
    if (renderedText === undefined) continue; // verse absent from render — not our concern here
    if (renderedText === masterText) continue; // byte-identical, nothing overwritten
    if (base !== null && base.get(ref) === masterText) continue; // master never moved here — the difference is ours
    const same =
      canonicalizeForRevertCompare(masterText) === canonicalizeForRevertCompare(renderedText) ||
      isOccurrenceRecountOnly(renderedText, masterText);
    entries.push({ ref, class: same ? "formatting" : "substantive" });
  }
  return { entries, totalVerses: master.size };
}

// #1526: the export always renumbers target `\w` x-occurrence/x-occurrences
// (recomputeTargetOccurrences), so a master verse whose counts went stale (e.g.
// a Door43 spelling fix that made two words identical but left both 1/1) differs
// from our render on those attributes alone. That recount loses nobody's work,
// so it is not substantive. Only `\w` target words are excused: `\zaln-s` source
// occurrence is never renumbered, so a difference there stays substantive. And
// only when our values ARE the correct recount of the verse's own words, so a
// render carrying wrong counts is still reported.
function isOccurrenceRecountOnly(renderedText: string, masterText: string): boolean {
  let renderedVos: unknown[];
  let masterVos: unknown[];
  try {
    renderedVos = JSON.parse(renderedText) as unknown[];
    masterVos = JSON.parse(masterText) as unknown[];
  } catch {
    return false;
  }
  const recounted = JSON.parse(renderedText) as unknown[];
  recomputeTargetOccurrences(recounted);
  if (JSON.stringify(recounted) !== renderedText) return false;
  const stripped = (vos: unknown[]) => canonicalizeForRevertCompare(JSON.stringify(stripWordOccurrences(vos)));
  return stripped(renderedVos) === stripped(masterVos);
}

function stripWordOccurrences(nodes: unknown[]): unknown[] {
  return nodes.map((node) => {
    if (!node || typeof node !== "object") return node;
    const o = { ...(node as Record<string, unknown>) };
    if (o["type"] === "word" && o["tag"] === "w") {
      delete o["occurrence"];
      delete o["occurrences"];
    }
    if (Array.isArray(o["children"])) o["children"] = stripWordOccurrences(o["children"] as unknown[]);
    return o;
  });
}

export interface TsvRevertEntry {
  ref: string;
  class: "tags_only" | "whitespace_only" | "substantive";
  fields?: string[];
  /** The row's ID (#1419: partitionTsvRevertEntriesByImport keys on it). Not stored. */
  id?: string;
}

export interface TsvRevertReport {
  entries: TsvRevertEntry[];
  totalRows: number;
}

// Parse a TSV body into a Map from ID (column 1, same convention as
// parseTsvIds) to its full cell array. Returns null on the same "unparseable"
// conditions parseTsvIds fails closed on (bad header, blank ID cell) — this
// report declines to run on data it can't trust rather than guess. Unlike
// parseTsvIds this keeps every cell, not just the ID, since the revert report
// needs the full row to diff field-by-field. A duplicate ID overwrites the
// earlier entry in the Map; duplicate-ID detection is checkTsvShrink's job
// (countDuplicateMasterIds), not this purely-observational report's.
// Exported (#1233) for scripts/watchdog/exportRevertCheck.mjs, same reason as verseTextByRef.
export function parseTsvRowsById(raw: string): Map<string, string[]> | null {
  const lines = raw.split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length === 0) return new Map();
  const header = lines[0].split("\t");
  if (header[1] !== "ID") return null;
  const out = new Map<string, string[]>();
  for (const line of lines.slice(1)) {
    const cells = line.split("\t");
    const id = cells[1]?.trim();
    if (!id) return null;
    out.set(id, cells);
  }
  return out;
}

// Compare a rendered tn/tq/twl TSV against master's CURRENT TSV (the same raw
// string checkTsvShrink already fetched — see exportWorkflow.ts) and report
// every row we are about to overwrite that actually differs from what master
// holds right now, keyed by ID so a row's position doesn't matter. A row
// present on only one side is NOT reported (that's the shrink guard's
// territory). The Reference and ID columns are never treated as a "differing
// field" for classification purposes — Reference just supplies the ref for
// the report (master's own Reference value for that ID), and ID is the join
// key, not content.
//
// `baseTsv` (#870): same three-way filter as usfmRevertReport's `baseUsfm` —
// a differing row is reported only if master's row also differs from our last
// publish's row (every cell, Reference included, compared exactly), and then
// only at the columns master moved (#1533): a column master holds exactly as
// base did is ours to change, unless master moved the row's Reference. A row absent from base is new on master, so it
// counts as moved. Fails open on a null or unparseable base.
// #1533: tsvRevertReport's per-column base filter treats each group as one
// column (TN/TQ Quote+Occurrence; TWL OrigWords+Occurrence+TWLink).
const LINKED_REVERT_COLUMNS: readonly (readonly string[])[] = [
  ["Quote", "Occurrence"],
  ["OrigWords", "Occurrence", "TWLink"],
];

export function tsvRevertReport(
  renderedTsv: string,
  masterTsv: string,
  kind: "tn" | "tq" | "twl",
  baseTsv: string | null = null,
  // #1029: per row (tn/tq), the AI pipeline's payload when it is the row's
  // latest machine write (see buildRevertLineage), in D1 column names. A row
  // whose master cells equal it was written to master by the bot and mirrored
  // into D1, so a later app edit is ours, not a reverted foreign edit.
  lineage: Map<string, Array<Record<string, unknown>>> | null = null,
): TsvRevertReport {
  const headers = kind === "tn" ? TN_HEADERS : kind === "tq" ? TQ_HEADERS : TWL_HEADERS;
  const refIdx = headers.indexOf("Reference");
  const idIdx = headers.indexOf("ID");
  const rendered = parseTsvRowsById(renderedTsv);
  const master = parseTsvRowsById(masterTsv);
  if (rendered === null || master === null) return { entries: [], totalRows: 0 };
  const base = baseTsv == null ? null : parseTsvRowsById(baseTsv);
  const entries: TsvRevertEntry[] = [];
  for (const [id, masterCells] of master) {
    const renderedCells = rendered.get(id);
    if (!renderedCells) continue; // row absent from render — not our concern here
    const baseCells = base?.get(id);
    if (baseCells && baseCells.join("\t") === masterCells.join("\t")) continue; // master never moved here — the difference is ours
    if (lineage && kind !== "twl" && masterMatchesLineage(masterCells, lineage.get(id), kind)) continue;
    const diffFields: string[] = [];
    // #1533: columns master moved since base, by position; null = treat every
    // column as moved (no base row, or master moved the row's Reference).
    let masterMoved: Set<number> | null = null;
    if (baseCells && refKey(masterCells[refIdx]) === refKey(baseCells[refIdx])) {
      masterMoved = new Set();
      for (let i = 0; i < headers.length; i++) {
        if ((masterCells[i] ?? "") !== (baseCells[i] ?? "")) masterMoved.add(i);
      }
      // Columns that only mean something together move together: a new Quote
      // on Door43 with our Occurrence for the old one can point at the wrong word.
      for (const group of LINKED_REVERT_COLUMNS) {
        const idxs = group.map((h) => headers.indexOf(h)).filter((i) => i >= 0);
        if (idxs.some((i) => masterMoved!.has(i))) for (const i of idxs) masterMoved.add(i);
      }
    }
    const tagsIdx = headers.indexOf("Tags");
    for (let i = 0; i < headers.length; i++) {
      if (i === refIdx || i === idIdx) continue;
      // tn/tq Tags are blanked on every export by design (exportTags).
      if (i === tagsIdx && kind !== "twl") continue;
      // #1533: the base filter applies per column too. A column master still
      // holds exactly as base did was not touched on Door43, so a difference
      // there is our own edit, even when master moved another column of the
      // row (ECC TN 2026-12-08: master re-ordered Quote marks, the app edited
      // Note, the export carried both). A row master moved to another
      // Reference keeps the whole-row rule: the move itself is Door43's edit.
      if (masterMoved && !masterMoved.has(i)) continue;
      if ((masterCells[i] ?? "") !== (renderedCells[i] ?? "")) diffFields.push(headers[i]);
    }
    if (diffFields.length === 0) continue; // identical row, nothing overwritten
    const ref = masterCells[refIdx] ?? "";
    if (diffFields.length === 1 && diffFields[0] === "Tags") {
      entries.push({ ref, class: "tags_only", id });
      continue;
    }
    const allWhitespaceOnly = diffFields.every((field) => {
      const i = headers.indexOf(field);
      return (
        canonicalizeForRevertCompare(masterCells[i] ?? "") ===
        canonicalizeForRevertCompare(renderedCells[i] ?? "")
      );
    });
    if (allWhitespaceOnly) {
      entries.push({ ref, class: "whitespace_only", id });
      continue;
    }
    entries.push({ ref, class: "substantive", fields: diffFields, id });
  }
  return { entries, totalRows: master.size };
}

// ── Keep master's row where only master moved (#1403) ─────────────────────
//
// The one export guard that acts on a revert instead of only reporting it.
// Three versions of each tn/tq/twl row:
//   - base: what D1 rendered for our last push that provably reached master
//     (the caller decides "provably"; see ExportWorkflow.masterMovedGuard),
//   - ours: what D1 renders now,
//   - master: Door43 master now.
// When ours still equals base (nobody in Bible Editor changed the row since
// that push) and master differs from base substantively, shipping ours can
// only undo someone else's Door43 edit: the NUM/ECC TN revert of 2026-11-16
// (#1407), where preserved notes had skipped the sync. So the render keeps
// master's row instead.
//
// "Substantive" is the revert report's class (tsvRevertReport): a content
// field differs after canonicalizeForRevertCompare. Whitespace-only and
// Tags-only moves stay ours, as today. "Ours unchanged" ignores only NFC and
// whitespace runs, so a renderer reflow does not switch the guard off but a
// translator's Tags or line-break edit still counts as ours. Reference must be
// byte-equal between ours and base for the row to count as unchanged.
//
// A row Door43 deleted (in base and ours, ours unchanged, absent from master)
// is left out of the render and returned in `dropped` (#1415): shipping ours
// would add back a note someone removed on Door43. The nightly sync prunes
// such a row from D1 only when no person owns it (softDeleteRemovedTsvRows in
// bookReimport.ts), so a human-edited or preserved row deleted on Door43 stays
// in D1 and reaches this point. Dropped rows count with kept rows toward
// MASTER_MOVED_REFUSE_THRESHOLD. Only when the caller proves master's file was
// read whole (`masterComplete`): a truncated read must not delete rows. The
// one exception is a row the base push itself already left out
// (`previouslyDropped`, #1424): keeping it out changes nothing on the branch.
//
// A row Door43 moved to another Reference (with or without a text change) is
// NOT kept: substituting it in place would leave it under the wrong verse in
// our ordering, and shipping ours would undo the move. It is returned in
// `moved`, and the caller refuses the push so a person decides.
//
// Only IDs that appear exactly once in all three files are considered. Fails
// open (null) when any side does not parse, so the caller ships as today.
export interface KeptMasterRow {
  id: string;
  ref: string;
  fields: string[];
}

export interface KeepMasterPlan {
  // `rendered` with each kept row's line replaced by master's line and each
  // dropped row's line removed. Equal to `rendered` when nothing is kept or
  // dropped.
  content: string;
  kept: KeptMasterRow[];
  moved: KeptMasterRow[];
  // Rows Door43 deleted that Bible Editor had not changed (#1415). `fields`
  // is empty; `ref` is ours.
  dropped: KeptMasterRow[];
}

// More kept (or dropped) rows than this in one book+resource means D1 is badly out of date
// for it (a missed sync, not one person's fix), so the push is refused and a
// person re-syncs first (#1403).
export const MASTER_MOVED_REFUSE_THRESHOLD = 20;

// A Reference compared for meaning: whitespace and the dash used in a range
// ("1:1-3" vs "1:1–3") are formatting, and must not read as a Door43 move,
// which refuses the whole push.
function refKey(ref: string | undefined): string {
  return (ref ?? "").normalize("NFC").replace(/\s+/g, "").replace(/[‐-―−]/g, "-");
}

// Null unless the header starts with exactly `headers`: the plan indexes cells
// by position and splices master's raw line into ours, so a reordered or
// foreign column layout must not be read as ours.
function tsvRowsByUniqueId(
  raw: string,
  headers: readonly string[],
): { rows: Map<string, string[]>; dupes: Set<string> } | null {
  const lines = raw.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length === 0) return null;
  if (lines[0].split("\t").slice(0, headers.length).join("\t") !== headers.join("\t")) return null;
  const rows = new Map<string, string[]>();
  const dupes = new Set<string>();
  for (const line of lines.slice(1)) {
    const cells = line.split("\t");
    const id = cells[1]?.trim();
    if (!id) return null;
    if (rows.has(id)) dupes.add(id);
    rows.set(id, cells);
  }
  return { rows, dupes };
}

export function planKeepMasterRows(
  renderedTsv: string,
  baseTsv: string,
  masterTsv: string,
  kind: "tn" | "tq" | "twl",
  // Restrict the plan to these IDs (the rows an unproven push kept; see
  // ExportWorkflow.masterMovedGuard). Absent = every row.
  onlyIds: ReadonlySet<string> | null = null,
  // masterTsv is provably the whole file (fetchDcsMasterTextVerified). Rows
  // master lacks are dropped only then (#1415), or when `previouslyDropped`
  // holds them (#1424); otherwise they ship as before.
  masterComplete = false,
  // IDs the base push itself left out as deleted on Door43 (#1424). On a
  // night the master read is not proven complete, such a row that master
  // still lacks stays out: shipping it would add back on Door43 a row the
  // branch already left out, and the next verified night would delete it
  // again. Only a row ours still holds unchanged from base, as for any drop.
  previouslyDropped: ReadonlySet<string> | null = null,
): KeepMasterPlan | null {
  const headers = kind === "tn" ? TN_HEADERS : kind === "tq" ? TQ_HEADERS : TWL_HEADERS;
  const refIdx = headers.indexOf("Reference");
  const tagsIdx = headers.indexOf("Tags");
  const contentIdx = headers
    .map((h, i) => (h === "Reference" || h === "ID" || h === "Tags" ? -1 : i))
    .filter((i) => i >= 0);
  const ours = tsvRowsByUniqueId(renderedTsv, headers);
  const base = tsvRowsByUniqueId(baseTsv, headers);
  const master = tsvRowsByUniqueId(masterTsv, headers);
  if (ours === null || base === null || master === null) return null;
  // Did master move? The revert report's "substantive" test.
  const same = (a: string[], b: string[], i: number) =>
    canonicalizeForRevertCompare(a[i] ?? "") === canonicalizeForRevertCompare(b[i] ?? "");
  // Did we move? Stricter: only NFC and whitespace runs are ignored (renderer
  // churn). A literal `\n` line break and a Tags edit are a translator's
  // change and must still ship.
  const ourCanon = (s: string) => s.normalize("NFC").replace(/\s+/g, " ").trim();
  const oursSame = (a: string[], b: string[], i: number) => ourCanon(a[i] ?? "") === ourCanon(b[i] ?? "");
  const kept: KeptMasterRow[] = [];
  const moved: KeptMasterRow[] = [];
  const dropped: KeptMasterRow[] = [];
  const keepLine = new Map<string, string>();
  for (const [id, oursCells] of ours.rows) {
    if (onlyIds && !onlyIds.has(id)) continue;
    if (ours.dupes.has(id) || base.dupes.has(id) || master.dupes.has(id)) continue;
    const baseCells = base.rows.get(id);
    const masterCells = master.rows.get(id);
    if (!baseCells) continue; // new in ours: ships
    const oursUnchanged =
      refKey(oursCells[refIdx]) === refKey(baseCells[refIdx]) &&
      [...contentIdx, tagsIdx].every((i) => oursSame(oursCells, baseCells, i));
    if (!oursUnchanged) continue; // we changed it: today's behaviour
    if (!masterCells) {
      // Only Door43 deleted it (#1415): leave it out rather than add it back.
      // A master read not proven complete could just be short: ship as
      // before, unless the base push already left this row out (#1424).
      if (!masterComplete && !previouslyDropped?.has(id)) continue;
      dropped.push({ id, ref: oursCells[refIdx] ?? "", fields: [] });
      keepLine.set(id, "");
      continue;
    }
    const fields = contentIdx.filter((i) => !same(masterCells, baseCells, i)).map((i) => headers[i]);
    const refMoved = refKey(masterCells[refIdx]) !== refKey(baseCells[refIdx]);
    if (fields.length === 0 && !refMoved) continue; // master did not move substantively
    const row = { id, ref: masterCells[refIdx] ?? "", fields: refMoved ? ["Reference", ...fields] : fields };
    if (refMoved) {
      // Door43 put this row under another verse; we cannot place it in our
      // order, and shipping ours would undo the move. A person decides.
      moved.push(row);
      continue;
    }
    kept.push(row);
    const line = masterCells.slice();
    // tn/tq Tags are blanked on every export (exportTags); keep that true here.
    line[tagsIdx] = exportTags(kind, line[tagsIdx]);
    keepLine.set(id, line.join("\t"));
  }
  if (keepLine.size === 0) return { content: renderedTsv, kept, moved, dropped };
  const lines = renderedTsv.split("\n");
  const out: string[] = [lines[0]];
  for (let i = 1; i < lines.length; i++) {
    const id = lines[i].split("\t")[1]?.trim();
    const replacement = id ? keepLine.get(id) : undefined;
    if (replacement === undefined) out.push(lines[i]);
    else if (replacement !== "") out.push(lines[i].endsWith("\r") ? replacement + "\r" : replacement);
    // "" = a dropped row: its line is left out.
  }
  return { content: out.join("\n"), kept, moved, dropped };
}

// Ship, keep, or refuse (#1403). Separate from planKeepMasterRows so the
// threshold is one tested decision: any `moved` row, or more than
// MASTER_MOVED_REFUSE_THRESHOLD kept-or-dropped rows (#1415), refuses the push.
export function masterMovedGuardRefuses(plan: Pick<KeepMasterPlan, "kept" | "moved" | "dropped">): boolean {
  return plan.moved.length > 0 || plan.kept.length + plan.dropped.length > MASTER_MOVED_REFUSE_THRESHOLD;
}

// ── Keep master's ULT/UST verse where only master moved (#1412) ───────────
//
// The verse half of planKeepMasterRows, with the same three versions per
// verse (base = D1's render for our last push that reached master, ours =
// D1's render now, master = Door43 now) and the same policy: when ours still
// equals base and master differs from base substantively, ship master's
// verse instead of reverting it.
//
// Verse renders do not round-trip (STATE.md: 16-19% of verses come back with
// a different tree), so both tests go through verseMerge.ts's comparison
// masks (verseCompareKey: whitespace runs, `\w` occurrence numbers, empty
// text nodes, key order). "Ours unchanged" is the masked compare alone.
// "Master moved substantively" also folds NFC and escaped whitespace
// (canonicalizeForRevertCompare, the revert report's formatting/substantive
// split), so a master that differs only in Hebrew mark order or layout stays
// ours, as today.
//
// A verse is keyed `chapter:verse` as verseTextByRef keys it, so a bridge is
// one key ("3:6-9") and counts as one verse toward
// MASTER_MOVED_REFUSE_THRESHOLD. Only a key present exactly once in all three
// files is kept. A verse we did not change that master no longer holds under
// the same key (Door43 re-bridged, split or deleted it) or holds twice cannot
// be placed by key: it is returned in `cannotPlace` and the caller refuses
// the push, like a `moved` TSV row. A missing key counts only when master
// holds an overlapping verse in that chapter or the master read is proven
// whole; otherwise a short read could pose as a deletion, so it ships as
// before.
//
// The substitution splices master's own text for the verse, from its `\v`
// marker up to the next `\v` or `\c`, which is exactly the span usfm-js
// assigns to that verse (its `\zaln` milestones, words, and the paragraph or
// poetry markers before the next verse). Re-rendering the whole book through
// usfm-js would instead rewrite the verses that do not round-trip. Only when
// master's bytes bring in a line validateUsfm rejects is the result laid out
// by normalizeUsfmFormatting. The result is then parsed again: every other
// verse must parse to ours exactly, or nothing is kept (`unspliced`, the
// caller ships as before); a kept verse that no longer reads as master's
// under the same lens goes to `cannotPlace` with reason "layout". Fails open
// (null) on any parse failure.
export interface UnplaceableVerse {
  ref: string;
  // "structure": master no longer holds this key once (re-bridged, split,
  // removed or doubled). "layout": master's text for it does not survive our
  // validator layout as the same verse.
  reason: "structure" | "layout";
}

export interface KeepMasterVersePlan {
  // `rendered` with each kept verse's text replaced by master's. Equal to
  // `rendered` when nothing is kept.
  content: string;
  // `chapter:verse` keys, in document order.
  kept: string[];
  cannotPlace: UnplaceableVerse[];
  // Verses found kept-worthy whose splice failed its own proof (another
  // verse came out changed). Nothing is kept then and the export ships as
  // before; the caller logs that Door43 edits were found. [] otherwise.
  unspliced: string[];
}

interface UsfmVerseSpans {
  spans: Map<string, { start: number; end: number }>;
  dupes: Set<string>;
  // Each chapter's verse ranges, for the overlap test.
  ranges: Map<string, Array<{ lo: number; hi: number }>>;
}

// Where each verse sits in raw USFM: its `\v` marker up to the next `\v` or
// `\c` marker (or the end). `\va`, `\vp`, `\ca`, `\cl` do not match (a letter
// follows the marker name, not whitespace). Null when a marker's number is not
// a plain verse or range, or a verse comes before any chapter.
function usfmVerseSpans(text: string): UsfmVerseSpans | null {
  const marks: Array<{ at: number; kind: "c" | "v"; num: string }> = [];
  for (const m of text.matchAll(/\\([cv])\s+(\S+)/g)) {
    marks.push({ at: m.index ?? 0, kind: m[1] as "c" | "v", num: m[2] });
  }
  const spans = new Map<string, { start: number; end: number }>();
  const dupes = new Set<string>();
  const ranges = new Map<string, Array<{ lo: number; hi: number }>>();
  let chapter: string | null = null;
  for (let i = 0; i < marks.length; i++) {
    const { at, kind, num } = marks[i];
    if (kind === "c") {
      if (!/^\d+$/.test(num)) return null;
      chapter = String(Number(num));
      continue;
    }
    const v = num.match(/^(\d+)(?:-(\d+))?$/);
    if (!v || chapter == null) return null;
    const ref = `${chapter}:${num}`;
    if (spans.has(ref)) dupes.add(ref);
    spans.set(ref, { start: at, end: i + 1 < marks.length ? marks[i + 1].at : text.length });
    const lo = Number(v[1]);
    const list = ranges.get(chapter) ?? [];
    list.push({ lo, hi: v[2] ? Math.max(lo, Number(v[2])) : lo });
    ranges.set(chapter, list);
  }
  return { spans, dupes, ranges };
}

function verseRefRange(ref: string): { chapter: string; lo: number; hi: number } {
  const [chapter, verse] = ref.split(":");
  const [a, b] = verse.split("-").map(Number);
  return { chapter, lo: a, hi: b != null && b > a ? b : a };
}

export function planKeepMasterVerses(
  renderedUsfm: string,
  baseUsfm: string,
  masterUsfm: string,
  // Restrict the plan to these keys (the verses an unproven push kept; see
  // ExportWorkflow's keep-master base selection). Absent = every verse.
  onlyRefs: ReadonlySet<string> | null = null,
  // masterUsfm is provably the whole file. Only then is any verse kept: a
  // truncated read can end inside its last verse and still parse, and that
  // partial verse would read as a Door43 edit (review A1). Also only then does
  // a verse master lacks with nothing overlapping it count as one Door43
  // removed.
  masterComplete = false,
): KeepMasterVersePlan | null {
  // Master still holds the base byte for byte: no verse moved on Door43, so
  // nothing can be kept or misplaced. Skips five whole-book parses on the
  // usual night (review A3).
  if (masterUsfm === baseUsfm) return { content: renderedUsfm, kept: [], cannotPlace: [], unspliced: [] };
  const oursText = verseTextByRef(renderedUsfm);
  const baseText = verseTextByRef(baseUsfm);
  const masterText = verseTextByRef(masterUsfm);
  const ours = usfmVerseSpans(renderedUsfm);
  const base = usfmVerseSpans(baseUsfm);
  const master = usfmVerseSpans(masterUsfm);
  if (!oursText || !baseText || !masterText || !ours || !base || !master) return null;
  // The span scan and usfm-js must agree on which verses exist, or a splice
  // could land somewhere usfm-js does not put that verse.
  const sameKeys = (a: Map<string, unknown>, b: Map<string, unknown>) =>
    a.size === b.size && [...a.keys()].every((k) => b.has(k));
  if (!sameKeys(oursText, ours.spans) || !sameKeys(baseText, base.spans) || !sameKeys(masterText, master.spans)) {
    return null;
  }
  const masked = (json: string) => verseCompareKey(json);
  const kept: string[] = [];
  const cannotPlace: UnplaceableVerse[] = [];
  for (const ref of ours.spans.keys()) {
    if (onlyRefs && !onlyRefs.has(ref)) continue;
    if (ours.dupes.has(ref) || base.dupes.has(ref)) continue;
    const b = baseText.get(ref);
    if (b === undefined) continue; // new in ours: ships
    const oursKey = masked(oursText.get(ref)!);
    const baseKey = masked(b);
    if (oursKey === null || baseKey === null || oursKey !== baseKey) continue; // we changed it: ships
    const m = masterText.get(ref);
    if (m === undefined || master.dupes.has(ref)) {
      const { chapter, lo, hi } = verseRefRange(ref);
      const overlaps = (master.ranges.get(chapter) ?? []).some((r) => r.lo <= hi && lo <= r.hi);
      if (master.dupes.has(ref) || overlaps || masterComplete) cannotPlace.push({ ref, reason: "structure" });
      continue;
    }
    const masterKey = masked(m);
    if (masterKey === null) continue;
    if (canonicalizeForRevertCompare(masterKey) === canonicalizeForRevertCompare(baseKey)) continue; // no substantive move
    if (!masterComplete) continue; // an unproven read may be cut short: ships as before
    kept.push(ref);
  }
  // A refusal measured here stands whatever the splice would do (review A2):
  // nothing ships, so there is nothing to splice.
  if (kept.length === 0 || cannotPlace.length > 0 || kept.length > MASTER_MOVED_REFUSE_THRESHOLD) {
    return { content: renderedUsfm, kept, cannotPlace, unspliced: [] };
  }
  const keptSet = new Set(kept);
  let out = "";
  let at = 0;
  for (const [ref, span] of ours.spans) {
    if (!keptSet.has(ref)) continue;
    const from = master.spans.get(ref)!;
    // Verbatim, trailing whitespace included: usfm-js parks the whitespace
    // after a `\ts*` on the node itself (1CH 1:45 ULT on Door43 ends
    // `\ts*  \v 46`), so trimming or adding to it changes the verse. Only a
    // master verse ending its file with no whitespace at all gets a line break,
    // which our next `\v`/`\c` needs.
    let piece = masterUsfm.slice(from.start, from.end);
    if (span.end < renderedUsfm.length && !/\s$/.test(piece)) piece += "\n";
    out += renderedUsfm.slice(at, span.start) + piece;
    at = span.end;
  }
  out += renderedUsfm.slice(at);
  // Master's bytes as they are, so the push matches master at those verses
  // and the revert report finds nothing there. Only when that brings in a
  // line Door43's validator rejects (1CH 1:45 ULT's `\ts*  \v 46`), which
  // would hold the whole book, is the result laid out by our normalizer; a
  // verse that then no longer reads as master's cannot be placed (below).
  if (validateUsfm(out).length > validateUsfm(renderedUsfm).length) out = normalizeUsfmFormatting(out);
  // Proof the result is what a verse-object swap would give: every verse we
  // did not keep parses to ours byte for byte (else not measured), and each
  // kept verse to master's tree under the same lens that found it moved. A
  // kept verse the layout changed beyond that cannot be shipped as master's,
  // so it cannot be placed.
  const result = verseTextByRef(out);
  const unspliced: KeepMasterVersePlan = { content: renderedUsfm, kept: [], cannotPlace: [], unspliced: kept };
  if (!result || !sameKeys(result, oursText)) return unspliced;
  const lens = (json: string) => {
    const k = masked(json);
    return k === null ? null : canonicalizeForRevertCompare(k);
  };
  const placed: string[] = [];
  for (const ref of ours.spans.keys()) {
    const json = result.get(ref)!;
    if (keptSet.has(ref)) {
      const got = lens(json);
      if (got !== null && got === lens(masterText.get(ref)!)) placed.push(ref);
      else cannotPlace.push({ ref, reason: "layout" });
    } else if (json !== oursText.get(ref)) {
      return unspliced;
    }
  }
  return { content: out, kept: placed, cannotPlace, unspliced: [] };
}

// Same decision as masterMovedGuardRefuses, for verses: any verse that cannot
// be placed, or more than MASTER_MOVED_REFUSE_THRESHOLD kept verses, refuses.
export function masterMovedVerseGuardRefuses(plan: Pick<KeepMasterVersePlan, "kept" | "cannotPlace">): boolean {
  return plan.cannotPlace.length > 0 || plan.kept.length > MASTER_MOVED_REFUSE_THRESHOLD;
}

// The verse keys whose text differs between D1's render for a push and the
// bytes that push shipped: the verses that push kept from master. Null when
// either does not parse.
export function keptVerseRefsBetween(d1Render: string, pushed: string): Set<string> | null {
  const a = verseTextByRef(d1Render);
  const b = verseTextByRef(pushed);
  if (!a || !b) return null;
  const out = new Set<string>();
  for (const [ref, json] of a) if (b.get(ref) !== json) out.add(ref);
  return out;
}

// ── Partitioning the revert report by master's measured lineage (#1231) ───
//
// The per-row base above is our LAST push. When that push never merged,
// master never held it, so every verse our translators changed between the
// render master last held and that push reads as "master moved here" (EZK
// UST, alert 1327: 11 false rows). Adding more of our renders as bases was
// tried in #1232 and rejected: it can hide a person's revert to older text,
// and still false-alarms on merged-but-unconfirmed renders.
//
// Instead, ask the lineage the nightly sync already measured and persisted
// (book_resource_syncs.master_lineage_*, written by bookReimport.ts's
// persistMasterLineage): which verses did a person touch on master since it
// was last confirmed holding our render? A reported row whose ref no person
// touched most likely holds our own render's text, so overwriting it loses
// nothing.
//
// Option B on #1231 (Benjamin's decision): nothing is dropped. Every row is
// still recorded in export_reverts; the partition only decides which rows the
// loud export_revert / mechanical_overwrite alerts name (`attention`) and
// which go into one quiet record alert (`probablyOurs`). Option A (#1234)
// dropped the probablyOurs rows and was rejected: the report is the one check
// independent of the lineage the verse merge also trusts, so a lineage blind
// spot must still leave a visible record.
//
// USFM only (ult/ust). TSV (tn/tq/twl) rows all stay in `attention`, because
// a TSV row's Reference can move: a row a person edited at 5:2 that a later
// commit of ours moved to 5:3 reports under 5:3, which is not in humanRefs,
// and would be mislabelled ours (Codex F2 on #1234). Keying TSV by row ID
// would fix that and is not done here.
//
// The partition runs only when ALL of these hold; anything else puts every
// row in `attention` (today's full report):
//   - the lineage parses as an object, its walk is complete
//     (`incomplete === false`), it found a human commit
//     (`hasHumanCommit` and `mayHoldHumanEdit` both true), and every human
//     commit was mapped to refs (`refsComplete === true`). A window with NO
//     human commit persists `refsComplete: false` by construction, so it keeps
//     the full report too; that is the conservative direction.
//   - `counts.ai === 0`: only human commits are mapped to refs, so an AI
//     pipeline push in the window could have moved any verse unmeasured.
//   - `master_lineage_sha` equals the master commit the report diffs against
//     (`fresh.masterSha`, the file head the master text was fetched at). Both
//     must be non-empty strings: two nulls are not a match.
//   - `master_lineage_confirmed_at` equals master_confirmed_at as read before
//     tonight's push, so the walk covers the window back to the render master
//     was last confirmed holding. Both must be finite numbers.
//
// Per row, refs are expanded with masterLineage.ts's own parseTsvRefColumn
// (USFM "3:14-15" bridges included) and the row needs attention if any verse
// may hold a human edit (masterMayHoldHumanEditForVerse, which itself fails
// closed on a malformed ref set). A ref that will not parse needs attention.
//
// Known limit: an `ours` commit is trusted to carry our own render. A person
// who edited our `-be-` branch before it merged is hidden inside our squash
// commit; that hazard is shared with every other lineage reader here.
export interface StoredMasterLineage {
  json: string | null;
  sha: string | null;
  confirmedAt: number | null;
}

export interface RevertLineagePartition<E> {
  /** Rows a person may have touched, or every row when the lineage is unusable. */
  attention: E[];
  /** Rows the lineage shows no person touched: most likely our own work. */
  probablyOurs: E[];
  partitioned: boolean;
  /** Why the partition did not run, for the log. Empty when it ran. */
  reason: string;
}

function usableRevertLineage(
  masterLineage: StoredMasterLineage | null,
  current: { masterSha: string | null; confirmedAt: number | null },
): { lineage: MasterLineageSummary | null; reason: string } {
  if (masterLineage == null || masterLineage.json == null) return { lineage: null, reason: "no_lineage" };
  const { sha, confirmedAt } = masterLineage;
  if (typeof sha !== "string" || sha.length === 0 || typeof current.masterSha !== "string" || current.masterSha.length === 0) {
    return { lineage: null, reason: "sha_unknown" };
  }
  if (sha !== current.masterSha) return { lineage: null, reason: "lineage_stale" };
  if (
    typeof confirmedAt !== "number" ||
    !Number.isFinite(confirmedAt) ||
    typeof current.confirmedAt !== "number" ||
    !Number.isFinite(current.confirmedAt)
  ) {
    return { lineage: null, reason: "confirmed_unknown" };
  }
  if (confirmedAt !== current.confirmedAt) return { lineage: null, reason: "confirmed_moved" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(masterLineage.json);
  } catch {
    return { lineage: null, reason: "unparseable" };
  }
  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) return { lineage: null, reason: "unparseable" };
  const l = parsed as Partial<MasterLineageSummary>;
  if (l.incomplete !== false) return { lineage: null, reason: "incomplete" };
  if (l.hasHumanCommit !== true || l.mayHoldHumanEdit !== true) return { lineage: null, reason: "no_human_refs" };
  if (l.refsComplete !== true || !Array.isArray(l.humanRefs) || l.humanRefs.length === 0) {
    return { lineage: null, reason: "refs_incomplete" };
  }
  // masterMayHoldHumanEditForVerse would keep every row on a malformed set
  // anyway; refusing here makes the log say so instead of "narrowed".
  if (!l.humanRefs.every((r) => typeof r === "string" && /^\d+:(?:\d+|\*)$/.test(r))) {
    return { lineage: null, reason: "refs_malformed" };
  }
  const ai = (l.counts as { ai?: unknown } | undefined)?.ai;
  if (typeof ai !== "number" || ai !== 0) return { lineage: null, reason: "ai_commit_or_unknown" };
  return { lineage: l as MasterLineageSummary, reason: "" };
}

export function partitionRevertEntriesByLineage<E extends { ref: string }>(
  entries: E[],
  kind: "usfm" | "tsv",
  masterLineage: StoredMasterLineage | null,
  current: { masterSha: string | null; confirmedAt: number | null },
): RevertLineagePartition<E> {
  // TSV References can move between commits; see the header comment.
  if (kind === "tsv") return { attention: entries, probablyOurs: [], partitioned: false, reason: "tsv_not_partitioned" };
  const { lineage, reason } = usableRevertLineage(masterLineage, current);
  if (lineage === null) return { attention: entries, probablyOurs: [], partitioned: false, reason };
  const attention: E[] = [];
  const probablyOurs: E[] = [];
  for (const e of entries) {
    const keys = typeof e.ref === "string" ? parseTsvRefColumn(e.ref) : null;
    const touched =
      keys === null ||
      keys.some((key) => {
        const [c, v] = key.split(":").map(Number);
        return masterMayHoldHumanEditForVerse(lineage, c, v);
      });
    (touched ? attention : probablyOurs).push(e);
  }
  return { attention, probablyOurs, partitioned: true, reason: "" };
}

// The alerts one export-revert report writes, as data so the choice is
// testable. exportWorkflow.ts's recordExportRevertReport writes them after
// every entry, attention and probablyOurs alike, is recorded in
// export_reverts. The loud alerts (export_revert, mechanical_overwrite) are
// built from `attention` only, so a night whose every row is probablyOurs
// writes neither. probablyOurs gets one quiet record alert of its own, whose
// source must not start with `export_revert`: the sync watchdog
// (scripts/watchdog/collect.mjs) checks every `export_revert:` alert against
// Door43.
export interface RevertReportAlert {
  source: string;
  message: string;
  severity: "warning" | "info";
  eventKey: string;
}

// List every probably-ours ref in the record (#1231 review F1), with a cap only
// so a pathological night cannot write an unbounded message. Since #1243 each
// export_reverts row also stores its label (probably_ours); this list stays the
// watchdog's fallback for rows written before that column existed.
const PROBABLY_OURS_LISTED_REFS = 300;

export function planRevertReportAlerts(p: {
  book: string;
  resource: Resource;
  kind: "usfm" | "tsv";
  attention: Array<UsfmRevertEntry | TsvRevertEntry>;
  probablyOurs: Array<UsfmRevertEntry | TsvRevertEntry>;
  mechanical: boolean;
  branch: string;
  generation: string;
  /**
   * #1419: the subset of `probablyOurs` labelled by the imported-head evidence
   * (partitionTsvRevertEntriesByImport; for verses, #1439,
   * revertImportVerses.ts's partitionUsfmRevertEntriesByImport), with the
   * Door43 commit D1 imported.
   * Every other probablyOurs row is ours by the persisted master lineage
   * (#1231). The record names each group with its own reason.
   */
  importedHead?: { importedSha: string; rows: ReadonlyArray<UsfmRevertEntry | TsvRevertEntry> };
}): RevertReportAlert[] {
  const { book, resource, kind, attention, probablyOurs, mechanical, branch, generation } = p;
  const label = `${book} ${resource.toUpperCase()}`;
  const sample = (list: Array<{ ref: string }>, n = 10) =>
    `${list.slice(0, n).map((e) => e.ref).join(", ")}${list.length > n ? ` (+${list.length - n} more)` : ""}`;
  const out: RevertReportAlert[] = [];
  if (attention.length > 0) {
    const byClass = new Map<string, number>();
    for (const e of attention) byClass.set(e.class, (byClass.get(e.class) ?? 0) + 1);
    const breakdown = [...byClass.entries()].map(([cls, n]) => `${n} ${cls}`).join(", ");
    const severity =
      kind === "usfm"
        ? classifyRevertSeverity(attention as UsfmRevertEntry[], [])
        : classifyRevertSeverity([], attention as TsvRevertEntry[]);
    const escalateNote = severity.escalate
      ? ` This is a larger-than-usual number of reverts for one export (${severity.reason}).`
      : "";
    out.push({
      source: `export_revert:${book}:${resource}`,
      message:
        `${label} shipped to Door43 and overwrote master's current content on ${attention.length} row(s)/verse(s) ` +
        `(${breakdown}): ${sample(attention)}.${escalateNote} This does not block ` +
        `the export; it is a record of what changed on master, in case a hand-edit there was lost.`,
      severity: "warning",
      eventKey: `${generation}:export_revert:${book}:${resource}`,
    });
    // "mechanical" means no HUMAN contributor was recorded for this
    // book+resource since the last export; see mechanicalOverwriteAlert's
    // comment for what that does and does not prove. Distinct `source` so it
    // never collides with the export_revert alert above.
    const mechAlert =
      kind === "usfm"
        ? mechanicalOverwriteAlert(mechanical, attention as UsfmRevertEntry[], [])
        : mechanicalOverwriteAlert(mechanical, [], attention as TsvRevertEntry[]);
    if (mechAlert.alert) {
      out.push({
        source: `mechanical_overwrite:${book}:${resource}`,
        message: `${label}: ${mechAlert.reason} Branch \`${branch}\`, first refs: ${sample(attention)}. This does not block the export.`,
        severity: "warning",
        eventKey: `${generation}:mechanical_overwrite:${book}:${resource}`,
      });
    }
  }
  if (probablyOurs.length > 0) {
    // Every wording keeps the anchors scripts/watchdog/exportRevertCheck.mjs
    // (probablyOursList) parses: "on N verse(s)|row(s) that … not a lost
    // hand-edit: <refs>. The stored Door43 edit history ".
    // Each Reference once: several TSV rows can share one, and the watchdog's
    // fallback parser matches listed refs against export_reverts, which holds
    // one row per ref.
    const uniqueRefs = (list: ReadonlyArray<{ ref: string }>) => [...new Map(list.map((e) => [e.ref, e])).values()];
    const importedSet = new Set<unknown>(p.importedHead?.rows ?? []);
    const imported = probablyOurs.filter((e) => importedSet.has(e));
    const byLineage = probablyOurs.filter((e) => !importedSet.has(e));
    // A verse (#1439) is matched against master's verse as the import read it
    // (revertImportVerses.ts), not byte for byte against master's file, so it
    // does not claim "exactly as master has it".
    const held = kind === "usfm" ? "as that import read it from master" : "exactly as master has it";
    const importReason = (subject: string) =>
      `Bible Editor imported master's current file (Door43 commit ${(p.importedHead?.importedSha ?? "").slice(0, 10)}, ` +
      `which master still held at export) and held ${subject} ${held}, so every difference is an edit ` +
      `made in Bible Editor after that import.`;
    const [all, each] = kind === "usfm" ? ["each of these verses", "each verse"] : ["each of these rows", "each row"];
    const why =
      imported.length === 0
        ? `The stored Door43 edit history shows no person touched these verses since master last held our export.`
        : byLineage.length === 0
          ? `The stored Door43 edit history and sync record show ${importReason(all)}`
          : `The stored Door43 edit history gives two reasons. No person touched ` +
            `${sample(uniqueRefs(byLineage), PROBABLY_OURS_LISTED_REFS)} since master last held our export. ` +
            `For ${sample(uniqueRefs(imported), PROBABLY_OURS_LISTED_REFS)}, the sync record shows ${importReason(each)}`;
    const unit = imported.length > 0 && kind === "tsv" ? "row(s)" : "verse(s)";
    out.push({
      source: `revert_probably_ours:${book}:${resource}`,
      message:
        `${label}: tonight's export replaced master's text on ${probablyOurs.length} ${unit} that are most likely ` +
        `our translators' own work, not a lost hand-edit: ${sample(uniqueRefs(probablyOurs), PROBABLY_OURS_LISTED_REFS)}. ${why} ` +
        `They are included in tonight's ` +
        `export-revert records for ${label}; nothing to do unless you expected a hand-edit at one of them.`,
      severity: "info",
      eventKey: `${generation}:revert_probably_ours:${book}:${resource}`,
    });
  }
  return out;
}

// ── Revert report after D1 imported master's current file (#1419) ─────────
//
// The 2CH TN false alarm (alert 1458, 2026-11-18): a person committed to
// master, the nightly reimport adopted that file, translators edited rows in
// Bible Editor, and the export's revert report called those edits Door43
// overwrites. The lineage relaxations above do not cover it: #1231 does not
// partition TSV, and #1159 counts reimport writes only when no PERSON
// committed to the file.
//
// The evidence used here instead, all of it required:
//   1. File level (importedHeadUnusableReason): book_resource_syncs has
//      origin 'reimport' and source_sha equal to the master commit the report
//      diffs against (fresh.masterSha). A clean reimport stamps that pair only
//      when nothing was withheld (bookReimport.ts recordResourceSync); a
//      withheld one stamps a sentinel sha that never matches. So master has
//      not moved since the import read it.
//   2. Row level (partitionTsvRevertEntriesByImport): D1's own row as of the
//      import (loadPreImportTsvRows) equals master's row now on Reference and
//      every content field. tq/twl read it from the latest edit_log write at
//      or before synced_at, so only a full ParsedTsvRow payload can match. tn
//      adds up the row's history to that point (foldPreImportTnRow, #1608),
//      because a merge adoption logs only the fields it wrote.
// Together: D1 held master's exact row after the import and master has not
// moved since, so whatever the render now changes was edited in Bible Editor
// after the import. That row is labelled probably ours (nothing is dropped,
// #1231 option B).
//
// A row the import did NOT take from master stays in attention, because D1's
// own text differs from master's, a review-flag write (merge_conflict /
// merge_no_base / ref_moved) stands, or nothing was logged at all: protected
// rows (preserve / hint) the reimport skips, conflicts it kept D1's side of,
// rows seeded without an edit_log entry. A live review_kind is NOT the test:
// any content PATCH clears it (contentPatchClauses.ts), and the rows this
// relaxes are exactly the ones edited after the import.
//
// Prose cells (Note / Question / Response) compare after normalizeNoteText and
// canonicalizeForRevertCompare on both sides, so master's trailing literal
// "\n" or doubled spaces that the import stored normalised still match; every
// other cell compares exactly (tsvCell). Decided per Reference, not per row:
// export_reverts is unique on (book, resource, ref), so one loud row at a ref
// keeps every row at that ref loud.
//
// Known limit: an unlogged content write to a row (a script, a manual SQL fix)
// is invisible here unless a later entry's version shows the gap (tn), so the
// logged row can disagree with what D1 actually held. Every edit_log reader
// shares that hazard.
export interface ImportedHeadSync {
  sourceSha: string | null;
  origin: string | null;
  syncedAt: number | null;
}

/** "" when D1's last sync provably imported the master commit being diffed. */
export function importedHeadUnusableReason(sync: ImportedHeadSync | null, masterSha: string | null): string {
  if (sync == null) return "no_sync_row";
  if (sync.origin !== "reimport") return "not_a_reimport";
  if (typeof sync.sourceSha !== "string" || sync.sourceSha.length === 0) return "sha_unknown";
  if (typeof masterSha !== "string" || masterSha.length === 0) return "sha_unknown";
  if (sync.sourceSha !== masterSha) return "master_moved_since_import";
  if (typeof sync.syncedAt !== "number" || !Number.isFinite(sync.syncedAt)) return "synced_at_unknown";
  return "";
}

const IMPORT_MATCH_FIELDS: Record<"tn" | "tq" | "twl", Array<[string, string]>> = {
  tn: [["SupportReference", "support_reference"], ["Quote", "quote"], ["Occurrence", "occurrence"], ["Note", "note"]],
  tq: [["Quote", "quote"], ["Occurrence", "occurrence"], ["Question", "question"], ["Response", "response"]],
  // TWL Tags ship as-is (only tn/tq blank them), so they count here.
  twl: [["Tags", "tags"], ["OrigWords", "orig_words"], ["Occurrence", "occurrence"], ["TWLink", "tw_link"]],
};
const PROSE_KEYS = new Set(["note", "question", "response"]);

function proseKey(v: string | null): string {
  return canonicalizeForRevertCompare(normalizeNoteText(v) ?? "");
}

// True when a pre-import edit_log payload is master's row: same Reference
// (payload.refRaw) and every content field present and equal. Fails closed.
export function preImportRowMatchesMaster(
  masterCells: string[],
  payload: Record<string, unknown> | null | undefined,
  kind: "tn" | "tq" | "twl",
): boolean {
  if (payload == null || typeof payload !== "object") return false;
  const headers = kind === "tn" ? TN_HEADERS : kind === "tq" ? TQ_HEADERS : TWL_HEADERS;
  const masterRef = masterCells[headers.indexOf("Reference")] ?? "";
  if (typeof payload.refRaw !== "string" || payload.refRaw.trim() !== masterRef.trim()) return false;
  return IMPORT_MATCH_FIELDS[kind].every(([header, key]) => {
    if (!(key in payload)) return false;
    const v = payload[key];
    const m = masterCells[headers.indexOf(header)] ?? "";
    if (PROSE_KEYS.has(key)) {
      if (v != null && typeof v !== "string") return false;
      return proseKey(v as string | null) === proseKey(m);
    }
    return tsvCell(v) === m;
  });
}

export function partitionTsvRevertEntriesByImport<E extends { ref: string; id?: string }>(
  entries: E[],
  kind: "tn" | "tq" | "twl",
  masterTsv: string,
  preImport: ReadonlyMap<string, Record<string, unknown> | null>,
): { attention: E[]; probablyOurs: E[] } {
  const master = parseTsvRowsById(masterTsv);
  if (master === null) return { attention: entries, probablyOurs: [] };
  const ours = (e: E): boolean =>
    typeof e.id === "string" &&
    master.has(e.id) &&
    preImportRowMatchesMaster(master.get(e.id) as string[], preImport.get(e.id), kind);
  const loudRefs = new Set(entries.filter((e) => !ours(e)).map((e) => e.ref));
  const attention: E[] = [];
  const probablyOurs: E[] = [];
  for (const e of entries) (loudRefs.has(e.ref) ? attention : probablyOurs).push(e);
  return { attention, probablyOurs };
}

export interface TnHistoryEntry {
  action: string;
  payload_json: string | null;
  book: string | null;
  prev_version: number | null;
  new_version: number | null;
  created_at: number;
}

const TN_CONTENT_ACTIONS: ReadonlySet<string> = new Set(TSV_ANCESTOR_ACTIONS);
// Actions that never change a compared cell. Any other action is treated as one
// that may: "same version" is no guide, the nightly trash finalize logs a
// 'delete' without a version bump.
const TN_HARMLESS_ACTIONS: ReadonlySet<string> = new Set([
  "trash", "untrash", "preserve", "unpreserve", "hint", "unhint", "dismiss_review", "sync_clear_review",
]);
const TN_ROW_KEYS: ReadonlyMap<string, string> = new Map([
  ["refRaw", "refRaw"], ["ref_raw", "refRaw"],
  ["support_reference", "support_reference"], ["supportReference", "support_reference"],
  ["quote", "quote"], ["occurrence", "occurrence"], ["note", "note"],
]);
const TN_UNCOMPARED_KEYS: ReadonlySet<string> = new Set(["chapter", "verse", "tags", "sort_order"]);

// The compared cells one tn payload states, under preImportRowMatchesMaster's
// names with values as logged; null when it cannot be read. `explained` is
// false when the payload holds anything else, because the write may then have
// changed a cell without stating its value: prod has {repair, field: "quote"}
// and {field: "note", action: "stripped ..."}. That also keeps a review-flagged
// merge write (review_kind) loud, as ULT/UST do (revertImportVerses.ts).
function tnPayloadCells(json: string | null): { cells: Record<string, unknown>; explained: boolean } | null {
  let p: unknown;
  try {
    p = JSON.parse(json ?? "null");
  } catch {
    return null;
  }
  if (!p || typeof p !== "object" || Array.isArray(p)) return null;
  let explained = true;
  let stated = Object.entries(p);
  // A data repair logs its writes as fields: [{field, from, to}] beside notes.
  const { fields } = p as { fields?: unknown };
  if (Array.isArray(fields)) {
    // A compared column logged directly beside the list has no known meaning.
    if (stated.some(([key]) => TN_ROW_KEYS.has(key))) explained = false;
    stated = [];
    for (const f of fields as Array<{ field?: unknown; to?: unknown } | null>) {
      if (f && typeof f.field === "string" && "to" in f) stated.push([f.field, f.to]);
      else explained = false;
    }
  }
  // A write that raised a review flag is no evidence even when it states every
  // cell: it must not start the proof either.
  if (stated.some(([key, value]) => key === "review_kind" && value != null)) return null;
  const cells: Record<string, unknown> = {};
  for (const [key, value] of stated) {
    const cell = TN_ROW_KEYS.get(key);
    if (cell === undefined) {
      if (!TN_UNCOMPARED_KEYS.has(key)) explained = false;
    } else if (cell !== "refRaw" || typeof value === "string") {
      cells[cell] = value;
    } else if (value !== null) {
      explained = false;
    }
    // A null Reference means "unchanged": the hint expansion writes
    // COALESCE(?, ref_raw). Every other column is written as logged.
  }
  return { cells, explained };
}

// #1608: one tn row as its edit_log entries (oldest first) left it at
// `syncedAt`, or null when they do not prove it. The row starts at a `create` (a reclaimed ID logs
// a new one) or at a payload stating every compared cell, and each later write
// is laid over it. Unlike tsvMerge.ts's ancestor folds, which skip an entry
// they cannot read, any such entry here ends the proof until the next start:
// an unreadable payload, a NULL book (maybe another book's row), a delete or
// unknown action, or a prev_version that is not the version reached (checked
// on the first entry after syncedAt too, which shows an unlogged last write).
// Cells no entry stated are left out, which preImportRowMatchesMaster fails.
//
// A `create` logged as version NULL -> 1 on top of version 2 or later, with no
// delete between, is no start either: scripts/backfill-edit-log.mjs logged
// original rows' creates after their edits (36 tn rows in prod, 2026-12-30).
export function foldPreImportTnRow(
  entries: ReadonlyArray<TnHistoryEntry>,
  syncedAt: number,
): Record<string, unknown> | null {
  let row: Record<string, unknown> | null = null;
  let version: number | null = null;
  let deleted = false;
  for (const e of entries) {
    const follows = typeof e.prev_version === "number" && e.prev_version === version;
    if (e.created_at > syncedAt) {
      if (e.prev_version == null) continue;
      return follows ? row : null;
    }
    if (TN_HARMLESS_ACTIONS.has(e.action)) {
      if (e.prev_version != null && !follows) row = null;
      continue;
    }
    const write = TN_CONTENT_ACTIONS.has(e.action) && e.book != null ? tnPayloadCells(e.payload_json) : null;
    const lateCreate = e.action === "create" && e.prev_version == null && !deleted && version != null && version > 1;
    if (lateCreate) {
      row = null;
    } else if (write && (e.action === "create" || [...TN_ROW_KEYS.values()].every((k) => k in write.cells))) {
      row = write.cells;
    } else if (row && write?.explained && follows) {
      Object.assign(row, write.cells);
    } else {
      row = null;
    }
    version = e.new_version;
    deleted = e.action === "delete" || e.action === "tombstone_swept";
  }
  return row;
}

// D1's own row as of the import, per ID. tn: foldPreImportTnRow over the row's
// history. tq/twl: the payload of the latest entry at or before `syncedAt`, or
// null when it is not a create / update / restore with a parseable object
// payload. IDs with no entry by then are absent. Read only for the reported rows,
// in chunks under D1's 100-parameter limit, one read per chunk.
//
// The hourly edit_log sweep (editLogSweep.ts) deletes tq/twl entries older
// than EDIT_LOG_RETENTION_SECONDS but keeps each live row's 'create' forever,
// so for those kinds an aged entry may be the survivor of a swept later edit:
// "latest surviving" is then not "latest". A tq/twl entry within a day of the
// retention cutoff, or older, is no evidence: the day of slack covers the
// sweep's own clock, so anything the sweep may already have reached counts
// as aged. tn history is never swept, which is why only tn is folded.
const PRE_IMPORT_ID_CHUNK = 90;
export async function loadPreImportTsvRows(
  db: D1Database,
  kind: "tn" | "tq" | "twl",
  book: string,
  ids: string[],
  syncedAt: number,
  nowS: number = Math.floor(Date.now() / 1000),
): Promise<Map<string, Record<string, unknown> | null>> {
  const sweepFloor = nowS - EDIT_LOG_RETENTION_SECONDS + 86400;
  const out = new Map<string, Record<string, unknown> | null>();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += PRE_IMPORT_ID_CHUNK) {
    const chunk = unique.slice(i, i + PRE_IMPORT_ID_CHUNK);
    if (kind === "tn") {
      const marks = chunk.map((_, j) => `?${j + 3}`).join(", ");
      const { results } = await db
        .prepare(
          `SELECT row_key, action, payload_json, book, prev_version, new_version, created_at
             FROM edit_log
            WHERE kind = ?1 AND (book = ?2 OR book IS NULL) AND row_key IN (${marks})
            ORDER BY id ASC`,
        )
        .bind(kind, book, ...chunk)
        .all<TnHistoryEntry & { row_key: string }>();
      const byId = new Map<string, TnHistoryEntry[]>();
      for (const r of results ?? []) byId.set(r.row_key, [...(byId.get(r.row_key) ?? []), r]);
      for (const [id, entries] of byId) {
        if (entries.some((e) => e.created_at <= syncedAt)) out.set(id, foldPreImportTnRow(entries, syncedAt));
      }
      continue;
    }
    const marks = chunk.map((_, j) => `?${j + 4}`).join(", ");
    const { results } = await db
      .prepare(
        `SELECT e.row_key, e.action, e.payload_json, e.created_at
           FROM edit_log e
          WHERE e.kind = ?1 AND e.book = ?2 AND e.row_key IN (${marks})
            AND e.id = (SELECT MAX(x.id) FROM edit_log x
                         WHERE x.kind = ?1 AND x.book = ?2 AND x.row_key = e.row_key AND x.created_at <= ?3)`,
      )
      .bind(kind, book, syncedAt, ...chunk)
      .all<{ row_key: string; action: string; payload_json: string | null; created_at: number }>();
    for (const r of results ?? []) {
      let payload: Record<string, unknown> | null = null;
      const aged = !(Number(r.created_at) >= sweepFloor);
      if (!aged && (r.action === "create" || r.action === "update" || r.action === "restore") && r.payload_json != null) {
        try {
          const p = JSON.parse(r.payload_json);
          if (p && typeof p === "object" && !Array.isArray(p)) payload = p as Record<string, unknown>;
        } catch {
          /* unparseable payload: no evidence */
        }
      }
      out.set(r.row_key, payload);
    }
  }
  return out;
}

const LINEAGE_FIELDS: Record<"tn" | "tq", Array<[string, string]>> = {
  tn: [["SupportReference", "support_reference"], ["Quote", "quote"], ["Occurrence", "occurrence"], ["Note", "note"]],
  tq: [["Quote", "quote"], ["Occurrence", "occurrence"], ["Question", "question"], ["Response", "response"]],
};

// Builds tsvRevertReport's `lineage` map from edit_log rows (ordered by id
// ascending) for one (book, kind). Per row, only the LATEST machine write
// (any non-NULL source, any action: create, update, restore, delete, ...)
// counts, and only when it is an ai_pipeline create/update: dcs_reimport also
// mirrors human Door43 edits, and a human can restore an older bot value on
// Door43, so neither may hide a row from the report. App edits (source NULL)
// do not supersede: a translator editing the bot's row is the case this serves.
//
// #1159: `reimportIsBotOnly` lifts the dcs_reimport half of that rule. It is
// true only when the dcs_commits ledger proves no human commit touched this
// book's file since master was last confirmed (ledgerProvesNoHumanCommit), so
// every reimport create/update in that window mirrors a bot or our own push.
// A bot push the reimport adopted and an editor then improved in the app is
// the case it serves. A restore still never counts, and master's cells must
// still equal the payload, so a row master changed again still reports.
//
// The bot write must also be NEWER than where master was last confirmed
// (edit_log id > master_confirmed_edit_id, or created_at > master_confirmed_at
// when the id is NULL — strict, because a write in the same second as the
// render's D1 read may be inside that render; neither known -> nothing
// counts). A bot write at or
// before that point already reached master inside a confirmed render of ours,
// so master holding it again now is a revert (bot X -> app Y exported and
// confirmed -> app Z -> human restores X), not the bot push the app edit is
// layered on. The #1029 case is unaffected: there the bot push lands after
// our last confirmed publish.
export function buildRevertLineage(
  rows: ReadonlyArray<{
    id: number;
    row_key: string;
    source: string | null;
    action: string;
    payload_json: string | null;
    created_at: number;
  }>,
  confirmed: { editId: number | null; at: number | null },
  reimportIsBotOnly = false,
): Map<string, Array<Record<string, unknown>>> {
  const latest = new Map<string, (typeof rows)[number]>();
  for (const r of rows) if (r.source != null) latest.set(r.row_key, r);
  const afterConfirmed = (r: (typeof rows)[number]): boolean =>
    confirmed.editId != null ? r.id > confirmed.editId : confirmed.at != null ? r.created_at > confirmed.at : false;
  const botSource = (s: string | null): boolean => s === "ai_pipeline" || (reimportIsBotOnly && s === "dcs_reimport");
  const lineage = new Map<string, Array<Record<string, unknown>>>();
  for (const [rowKey, r] of latest) {
    if (!botSource(r.source) || (r.action !== "create" && r.action !== "update") || r.payload_json == null) continue;
    if (!afterConfirmed(r)) continue;
    try {
      const p = JSON.parse(r.payload_json);
      if (p && typeof p === "object") lineage.set(rowKey, [p as Record<string, unknown>]);
    } catch {
      /* skip unparseable payload */
    }
  }
  return lineage;
}

// #1159: true only when a ledger read (readLedgerMasterLineage over the book's
// file, windowed from master_confirmed_at) is complete and found no human
// commit. Book-level on purpose: any human commit to the file keeps every
// row's warning. A missing, stale, gapped or too-young ledger is not usable,
// so it answers false and the warning stands.
export function ledgerProvesNoHumanCommit(ledger: LedgerLineageResult | null): boolean {
  return ledger != null && ledger.usable === true && ledger.lineage != null && ledger.lineage.incomplete === false && ledger.lineage.hasHumanCommit === false;
}

// Reads the tn/tq revert lineage for one (book, kind) from edit_log.
// `confirmed` is the pair's master_confirmed_edit_id / master_confirmed_at as
// read before tonight's push. `ledger` is the dcs_commits read for the book's
// file over the window starting at `confirmed.at` (#1159); null, or anything
// short of a proven human-free window, keeps dcs_reimport writes out.
export async function loadRevertLineage(
  db: D1Database,
  kind: "tn" | "tq",
  book: string,
  confirmed: { editId: number | null; at: number | null },
  ledger: LedgerLineageResult | null = null,
): Promise<Map<string, Array<Record<string, unknown>>>> {
  const reimportIsBotOnly = ledgerProvesNoHumanCommit(ledger);
  // Every machine write for the book, so a later one of any action supersedes
  // an older bot payload. Payloads are only needed for rows that can count:
  // ai_pipeline always, dcs_reimport only under a clean ledger and only past
  // the confirmed point (a bootstrapped book holds thousands of full-row
  // reimport payloads that buildRevertLineage's afterConfirmed would drop).
  const { results } = await db
    .prepare(
      `SELECT id, row_key, source, action, created_at,
              CASE WHEN source = 'ai_pipeline'
                     OR (?3 = 1 AND source = 'dcs_reimport'
                         AND CASE WHEN ?4 IS NOT NULL THEN id > ?4 ELSE created_at > ?5 END)
                   THEN payload_json END AS payload_json
         FROM edit_log
        WHERE kind = ?1 AND book = ?2 AND source IS NOT NULL
        ORDER BY id`,
    )
    .bind(kind, book, reimportIsBotOnly ? 1 : 0, confirmed.editId, confirmed.at)
    .all<{
      id: number;
      row_key: string;
      source: string | null;
      action: string;
      payload_json: string | null;
      created_at: number;
    }>();
  return buildRevertLineage(results ?? [], confirmed, reimportIsBotOnly);
}

// True when master's row equals (on every content column) a full-row edit_log
// payload from the machine lineage. Payloads missing a content field never
// match (fail open).
function masterMatchesLineage(
  masterCells: string[],
  payloads: Array<Record<string, unknown>> | undefined,
  kind: "tn" | "tq",
): boolean {
  if (!payloads) return false;
  const headers = kind === "tn" ? TN_HEADERS : TQ_HEADERS;
  const fields = LINEAGE_FIELDS[kind];
  return payloads.some((p) =>
    fields.every(([header, key]) => {
      if (!(key in p)) return false;
      const isProse = key === "note" || key === "question" || key === "response";
      // A non-string prose field never matches (fail open) instead of throwing.
      if (isProse && p[key] != null && typeof p[key] !== "string") return false;
      const v = isProse ? normalizeNoteText(p[key] as string | null) : p[key];
      return tsvCell(v) === (masterCells[headers.indexOf(header)] ?? "");
    }),
  );
}

// Whether exportWorkflow.ts's exportOne should build and record an export-
// revert report for this (book, resource) THIS run. Pulled out as a pure,
// testable decision because the two inputs are easy to get backwards:
//
// - `dcsChanged` must be `commit.changed` from THIS run's `commitToDcs` call,
//   not merely "we reached the code that calls commitToDcs". A content match
//   (`branchTouched:false`) or a branch that already carried an earlier run's
//   identical commit (`branchTouched:true, changed:false`) means nothing was
//   freshly overwritten tonight — recording anyway would either be false
//   (nothing changed) or a duplicate of a night that already recorded it.
// - `masterContent` must be the SAME raw master content the shrink/alignment
//   guards captured earlier in exportOne (no second fetch) — `null` means
//   master was unreadable when they ran, so there is nothing to diff against.
//
// Both conditions must hold: a `dcsChanged:true` run with `masterContent:null`
// means we shipped but never got a trustworthy master snapshot to compare
// against (declines to report rather than guess, same as usfmRevertReport /
// tsvRevertReport's own null-parse contract).
export function shouldRecordRevertReport(dcsChanged: boolean, masterContent: string | null): boolean {
  return dcsChanged && masterContent != null;
}

// Did master stand, byte for byte, on the render WE last published — i.e. has
// nobody else's edit landed on it since?
//
// This is the base check the revert report was missing. Without it the report
// flags every difference between our new render and master, which on a book
// nobody else touches is just *our own translators' work since last night* —
// exactly what the export exists to ship. Measured 2026-09-22: ECC UST raised
// "overwrote master's current content on 23 row(s) ... systemic_23_substantive
// _reverts" while `git.door43.org` history showed the only commits to
// `21-ECC.usfm` between our 09-20 and 09-22 exports were our own. Nothing was
// at risk; the 23 rows were one translator's evening in ECC 7.
//
// The report's whole stated purpose is "in case a hand-edit there was lost".
// If master holds precisely the bytes we last pushed, no hand-edit exists there
// outside our own lineage, so there is nothing to lose and nothing to report.
//
// Fails OPEN — both shas must be present AND equal to suppress. A missing
// `pushedBlobSha` (never published, or migration 0048 unapplied) or an
// unhashable master keeps today's behaviour, because an unknown base cannot
// prove master is safe to overwrite. That direction matters: a false alarm
// costs attention, a missed revert costs someone's work.
export interface PushedRenderPointer {
  blobSha: string | null;
  r2Key: string | null;
}

// Which render counts as "the one we published last time" for an export that
// is about to write `thisRenderKey` (#995).
//
// A step.do retry re-runs the whole export step. If the first attempt already
// reached recordPushedRender, pushed_* now describes THAT attempt's render,
// which is tonight's own render, not the previous publish. Using it as the
// revert base makes base == rendered at every verse, so the report lists every
// verse our translators changed as an overwrite of master. The R2 key is
// deterministic per instance+book+resource, so a stored key equal to the one
// this attempt writes is exactly the same-instance case; recordPushedRender
// kept the real previous pair in prev_* for it.
export function priorPublishPointer(
  row: {
    pushed_blob_sha: string | null;
    pushed_r2_key: string | null;
    prev_pushed_blob_sha: string | null;
    prev_pushed_r2_key: string | null;
  } | null,
  thisRenderKey: string,
): PushedRenderPointer {
  if (row == null) return { blobSha: null, r2Key: null };
  if (row.pushed_r2_key != null && row.pushed_r2_key === thisRenderKey) {
    return { blobSha: row.prev_pushed_blob_sha, r2Key: row.prev_pushed_r2_key };
  }
  return { blobSha: row.pushed_blob_sha, r2Key: row.pushed_r2_key };
}

// recordPushedRender's UPDATE (exportWorkflow.ts), kept here so a test can run
// it against the real schema: the workflow module imports cloudflare:workers,
// which plain node cannot load. Binds: ?1 book, ?2 resource, ?3 blob sha,
// ?4 D1 read time, ?5 confirmMaster (1/0), ?6 edit_log boundary, ?7 R2 key.
export const RECORD_PUSHED_RENDER_SQL = `UPDATE book_resource_syncs
      SET -- #995: keep the outgoing render as the previous publish, but only
          -- when the incoming render is from another export instance. A
          -- same-instance step retry writes the same ?7 key again, and
          -- must leave prev_* pointing at the real previous publish.
          -- SET expressions read the pre-UPDATE row, so these see the
          -- outgoing pushed_* values.
          prev_pushed_blob_sha =
            CASE WHEN (pushed_read_at IS NULL OR pushed_read_at <= ?4) AND pushed_r2_key IS NOT ?7
                 THEN pushed_blob_sha ELSE prev_pushed_blob_sha END,
          prev_pushed_r2_key =
            CASE WHEN (pushed_read_at IS NULL OR pushed_read_at <= ?4) AND pushed_r2_key IS NOT ?7
                 THEN pushed_r2_key ELSE prev_pushed_r2_key END,
          pushed_blob_sha =
            CASE WHEN pushed_read_at IS NULL OR pushed_read_at <= ?4 THEN ?3 ELSE pushed_blob_sha END,
          pushed_read_at = MAX(COALESCE(pushed_read_at, 0), ?4),
          -- P1.3: store this render's edit_log id boundary next to its
          -- blob/read-time, guarded IDENTICALLY to pushed_blob_sha so the
          -- trio always describes ONE render. markOwnPublishConverged
          -- promotes it into master_confirmed_edit_id when a later sync
          -- recognizes this render on master (the steady-state path).
          pushed_edit_id =
            CASE WHEN pushed_read_at IS NULL OR pushed_read_at <= ?4 THEN ?6 ELSE pushed_edit_id END,
          pushed_r2_key =
            CASE WHEN pushed_read_at IS NULL OR pushed_read_at <= ?4 THEN ?7 ELSE pushed_r2_key END,
          -- #1029: every render pushed since master was last confirmed (this
          -- render alone once confirmed), so a lagging master that still holds
          -- an older unmerged-PR render is recognised as ours. Capped at 10.
          unconfirmed_renders_json =
            CASE WHEN pushed_read_at IS NULL OR pushed_read_at <= ?4
                 THEN CASE WHEN ?5 = 1 THEN json_array(?3)
                      -- Stored oldest-first. Drop any earlier copy of this sha
                      -- (same bytes pushed again) and append it as newest, take
                      -- the 10 newest by position, then re-sort ascending so the
                      -- next push appends after them.
                      ELSE (SELECT json_group_array(value) FROM
                              (SELECT value FROM
                                 (SELECT k, value FROM
                                    (SELECT key AS k, value
                                       -- A NULL list (first push since 0075) is
                                       -- seeded with the prior pushed renders.
                                       FROM json_each(COALESCE(unconfirmed_renders_json,
                                              CASE WHEN prev_pushed_blob_sha IS NOT NULL
                                                        AND prev_pushed_blob_sha IS NOT pushed_blob_sha
                                                   THEN json_array(prev_pushed_blob_sha, pushed_blob_sha)
                                                   WHEN pushed_blob_sha IS NOT NULL THEN json_array(pushed_blob_sha)
                                                   ELSE '[]' END))
                                      WHERE value IS NOT ?3
                                     UNION ALL SELECT 2147483647 AS k, ?3 AS value)
                                  ORDER BY k DESC LIMIT 10)
                               ORDER BY k ASC))
                      END
                 ELSE unconfirmed_renders_json END,
          master_confirmed_at =
            CASE WHEN ?5 = 1 THEN MAX(COALESCE(master_confirmed_at, 0), ?4) ELSE master_confirmed_at END,
          -- Shadow master_confirmed_at, but ONLY when this render is the
          -- newest confirmed one (?4 >= the stored master_confirmed_at).
          -- Without that gate the two columns are MAX'd independently, and a
          -- delayed OLDER render arriving while master_confirmed_edit_id is
          -- still NULL (warm-up) would advance the id to the old render's
          -- boundary (MAX(0, old) = old) while the timestamp stays at the
          -- newer render (MAX keeps it) — the two would then describe
          -- DIFFERENT renders and reconstruction (which prefers the id) would
          -- fold too old an ancestor, reintroducing the false-conflict this
          -- migration removes. The non-null guard additionally stops an empty
          -- edit_log (?6 NULL) from coercing this to a bogus 0. When the gate
          -- passes, ?6 >= the stored id (readAt and MAX(id) move together per
          -- build), so MAX here equals a direct assign but also can't regress.
          master_confirmed_edit_id =
            CASE WHEN ?5 = 1 AND ?6 IS NOT NULL AND ?4 >= COALESCE(master_confirmed_at, 0)
                 THEN MAX(COALESCE(master_confirmed_edit_id, 0), ?6)
                 ELSE master_confirmed_edit_id END
    WHERE book = ?1 AND resource = ?2`;

export function masterIsOurLastPublish(
  masterBlobSha: string | null,
  pushedBlobSha: string | null,
): boolean {
  return masterBlobSha != null && pushedBlobSha != null && masterBlobSha === pushedBlobSha;
}

// Are there reverts worth COMPUTING for this publish? Both call sites in
// exportOne consult this rather than composing the two predicates inline, so
// the composition itself is covered by tests — an inverted `!` on the base
// check would otherwise blank every report on every book and no unit test
// would notice.
//
// Note what this does NOT gate: whether recordExportRevertReport is called at
// all. It still is, with an empty entry list, because the zero-entry path is
// the only thing that clears stale export_reverts rows and resolves a standing
// export_revert_persistence alert. Skipping the call outright would leave both
// stuck forever on any book that reaches the steady state this check detects.
//
// Two bounds worth stating, both of which merely cost suppression (the alert
// fires as it does today) rather than hiding anything:
//
//  - `masterBlobSha` hashes the snapshot the shrink guards captured, pinned to
//    the SHA the freshness gate resolved BEFORE commitToDcs ran. A commit
//    landing on master inside that window is invisible here — but it is equally
//    invisible to the unfiltered comparison this gate wraps, which diffs
//    against that same pinned snapshot. Neither sees it.
//  - `pushedBlobSha` advances every night whether or not the export PR merged,
//    so master lagging behind an unmerged PR reads as "moved" — handled by
//    `unconfirmedRenderShas` (#1029): every render pushed since master was last
//    confirmed also counts as "our own bytes".
//
// #1029: the unconfirmed-render list as read from book_resource_syncs before
// tonight's push. Unparseable or non-array JSON reads as no list (fails open).
// A NULL list (a pair whose first push since migration 0075 has not happened
// yet) is seeded from the last two pushed renders, so a book already lagging
// at deploy time is covered; the suppression is still gated on master's head
// being our export merge.
export function readUnconfirmedRenders(
  prior: {
    unconfirmed_renders_json: string | null;
    prev_pushed_blob_sha: string | null;
    pushed_blob_sha: string | null;
  } | null,
): string[] | null {
  if (!prior) return null;
  if (prior.unconfirmed_renders_json == null) {
    const seed = [prior.prev_pushed_blob_sha, prior.pushed_blob_sha].filter((x): x is string => typeof x === "string");
    return seed.length ? [...new Set(seed)] : null;
  }
  try {
    const parsed: unknown = JSON.parse(prior.unconfirmed_renders_json);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : null;
  } catch {
    return null;
  }
}

// And what suppression cannot hide: rows or verses present on master but absent
// from our render are skipped by usfmRevertReport/tsvRevertReport outright
// ("not our concern here"), so a render that DELETES master content was never
// this report's job — the shrink guards own that, and mechanicalOverwriteAlert
// owns the zero-contributor render. Both are untouched by this check.
export function shouldComputeRevertEntries(
  dcsChanged: boolean,
  masterContent: string | null,
  masterBlobSha: string | null,
  pushedBlobSha: string | null,
  // #1029: blob shas of every render we pushed since master was last
  // confirmed (book_resource_syncs.unconfirmed_renders_json). Master equal to
  // any of them is still our own bytes, just lagging an unmerged export PR.
  unconfirmedRenderShas: readonly string[] | null = null,
  // #1029: whether the commit that last touched this file on master (the one
  // the freshness gate resolved) is one of our export merges. Bytes alone
  // cannot tell "lagging behind our unmerged PR" from "a human reverted our
  // newer merge back to older bytes of ours"; only a lagging master still has
  // our export merge as the file's head. Unknown -> false (report).
  masterHeadIsOurExport = false,
): boolean {
  if (!shouldRecordRevertReport(dcsChanged, masterContent)) return false;
  if (masterHeadIsOurExport && masterBlobSha != null && unconfirmedRenderShas?.includes(masterBlobSha)) return false;
  return !masterIsOurLastPublish(masterBlobSha, pushedBlobSha);
}

// Did a foreign commit land on master in the window none of the checks above
// can see (issue #871)? checkMasterFreshness resolves master's head file-
// commit SHA (`pinnedMasterSha`) once, BEFORE the shrink/alignment guards take
// their master snapshot and BEFORE commitToDcs's several DCS round trips run.
// Every one of those — the guards' snapshot, `shouldComputeRevertEntries`'s
// `masterBlobSha`, the eventual revert-report diff — is pinned to that same
// moment. A maintainer hand-edit landing on master anywhere in that window is
// invisible to all of them: the pinned snapshot already holds pre-edit
// content, so a revert report built from it would diff against bytes that
// predate the edit and either miss it entirely or blame unrelated rows.
//
// Re-resolving master's head SHA immediately after commitToDcs (exportOne's
// job, not this function's) is the only way to notice the snapshot went
// stale mid-run. This is the pure comparison that decides it: exportOne
// should treat a report as unsafe to build only when the post-commit head is
// a KNOWN, DIFFERENT sha from the one the gate pinned.
//
// Fails CLOSED like the freshness gate itself, but in the opposite direction
// of "safe": an unresolvable post-commit head does not prove nothing landed,
// but there is also nothing to compare it against, so this returns `false`
// (not a foreign commit) rather than block a report on missing information —
// the report then proceeds exactly as it did before this check existed. Only
// an actual, different, non-null head SHA counts as a race.
export function foreignCommitDuringExport(
  pinnedMasterSha: string | null,
  headAfterCommitSha: string | null,
): boolean {
  return (
    pinnedMasterSha != null &&
    headAfterCommitSha != null &&
    headAfterCommitSha !== pinnedMasterSha
  );
}

// The system_alerts source for one #871 race banner. Unique per race, not per
// (book, resource): writeAlert deletes every undismissed alert with the same
// source before it inserts, and this banner is never auto-cleared, so a fixed
// per-pair source would let a second race on a later night erase the first,
// still-undismissed banner (the only record of the pinned..foreign range a
// human has to check). The same race re-detected keeps its source, so a re-run
// replaces it in place and a dismissal of that exact race still sticks.
export function exportRevertRaceAlertSource(
  book: string,
  resource: string,
  pinnedSha: string | null,
  foreignSha: string,
): string {
  return `export_revert_race:${book}:${resource}:${pinnedSha ?? "unknown"}:${foreignSha}`;
}

// Does the number of substantive reverts this export is about to make justify
// escalating the alert's wording beyond routine? This NEVER blocks the export
// — there is no `block` field, only `escalate` — because a revert report is
// evidence about what happened, not a safety guard; classifyAlignmentLossSeverity
// and the shrink guards already own the ship/no-ship decision and this must
// not second-guess them.
//
// Threshold: more than 15 substantive entries (usfm + tsv combined) across one
// (book,resource) export. Chosen the same way SYSTEMIC_VERSES/SYSTEMIC_WORDS
// were above: a handful of substantive reverts is plausibly a maintainer's
// hand-edit or two that our render legitimately supersedes (normal churn); a
// double-digit pile in one run reads more like our render systematically
// clobbering content nobody meant to lose, which is worth Benjamin's attention
// even though it still ships. (A row only master moved is kept as master's,
// before this report runs: the keep-master guard, #1403. What reaches this
// report is a row we changed too, or one the guard could not measure.)
const SYSTEMIC_REVERTS = 15;

export function classifyRevertSeverity(
  usfmEntries: UsfmRevertEntry[],
  tsvEntries: TsvRevertEntry[],
): { escalate: boolean; reason: string } {
  const substantive =
    usfmEntries.filter((e) => e.class === "substantive").length +
    tsvEntries.filter((e) => e.class === "substantive").length;
  if (substantive > SYSTEMIC_REVERTS) {
    return { escalate: true, reason: `systemic_${substantive}_substantive_reverts` };
  }
  return { escalate: false, reason: `routine_${substantive}_substantive_reverts` };
}

// Whether THIS commitToDcs result is positive, freshly-measured proof that
// Door43 master already holds our rendered content for this (book,
// resource) — the trustworthy "last published to master" ancestor cutoff
// verseMerge.ts's three-way merge needs (see migration 0045's
// master_confirmed_at header for the full rationale).
//
// `branchTouched === false` fires from exactly ONE place in commitToDcs:
// its own pre-check ("First compare the rendered content against MASTER...
// return changed=false WITHOUT creating/resetting the branch"). That is a
// live GET against master, done THIS run, whose result was byte-identical
// to our render — the one case that actually proves master holds this
// content.
//
// `branchTouched === true` covers both directions of "not proven" and both
// must return false here:
//   - `changed: true` — we just pushed NEW content to the export branch
//     because it differed from master. Substantive divergence; master does
//     NOT hold this content (yet, and maybe never — the branch may not
//     merge).
//   - `changed: false` — content already matched the BRANCH's last commit
//     (an open, possibly-unmerged `-be-` PR), not master itself. This is
//     the trap the task spec warned about: it looks like "nothing to do"
//     but master was never re-read this run, so it must not be read as
//     confirmation.
//
// There is no "comparison not performed" flag on DcsCommitResult because an
// unreadable master makes commitToDcs itself throw (dcs_lookup_failed)
// before any result exists — exportWorkflow.ts's caller never reaches the
// stamp call on that path, which is the fail-closed behavior by
// construction, not something this predicate needs to encode.
export function isMasterConfirmed(commit: Pick<DcsCommitResult, "branchTouched">): boolean {
  return commit.branchTouched === false;
}

// "mechanical" means no HUMAN on our side edited this book+resource since the
// last export (see MECHANICAL_CONTRIBUTOR above and contributorsFor's
// `e.source IS NULL` filter). That does NOT mean nobody on our side wrote to
// it — the AI pipeline (source='ai_pipeline') and the nightly reimport itself
// (source='dcs_reimport') both write verses with no contributor recorded, so
// a mechanical export pushing our OWN AI-authored or reimport-reconciled
// content is indistinguishable from one pushing over a stranger's hand-edit.
// This alert can therefore only state what it actually measured: no human
// contributor was recorded, and N rows differ substantively from master. It
// must NOT assert the cause — this repo has a standing lesson (see
// "Absent measurement ≠ evidence" / "Alert must only state a measured
// cause") that a self-inflicted defect (this file's own class of finding)
// is exactly a claim manufactured from what was NOT checked. The
// 2026-08-10 1CH incident that first motivated this alert is a real example
// of the "somebody else's out-of-band work" case, but it is not the only
// explanation this predicate's inputs can produce, so it must not be stated
// as settled.
//
// This is purely observational, same as classifyRevertSeverity: no `block`
// field, and it is not used to gate shipping. The one export step that does
// act on this kind of revert is the keep-master guard (#1403,
// planKeepMasterRows), and only for a tn/tq/twl row Bible Editor provably did
// not change since a push that reached master; everything this alert sees
// still ships. Formatting/tags_only/
// whitespace_only reverts are excluded on purpose — those are cosmetic
// normalization we'd expect to win regardless of who last touched the row.
export function mechanicalOverwriteAlert(
  mechanical: boolean,
  usfmEntries: UsfmRevertEntry[],
  tsvEntries: TsvRevertEntry[],
): { alert: boolean; substantive: number; reason: string } {
  const substantive =
    usfmEntries.filter((e) => e.class === "substantive").length +
    tsvEntries.filter((e) => e.class === "substantive").length;
  const alert = mechanical && substantive > 0;
  const reason = alert
    ? `${substantive} verse${substantive === 1 ? "" : "s"} changed on a mechanical export (no HUMAN contributor was ` +
      `recorded for this book+resource since the last export) and differ substantively from master. The cause is ` +
      `undetermined: our own AI-pipeline or reimport writes would also present this way (zero recorded ` +
      `contributors), so this is not necessarily somebody else's edit on master.`
    : `not_alerting_mechanical_${mechanical}_substantive_${substantive}`;
  return { alert, substantive, reason };
}

// What D1 last recorded as the writer of an offending verse, read from the
// `kind='verse'` edit_log (the same provenance signal bookReimport.ts's
// `latest_source` sub-select uses): a human edit in the editor logs no
// `source`, the nightly DCS sync logs `dcs_reimport`, the AI pipeline logs
// `ai_pipeline`.
// `not_checked` is NOT a measurement: it marks an offender the caller never
// looked up (past its IN-list cap). Reporting those as `unknown` would let our
// own cap manufacture a finding — "edit_log does not say who wrote them" — of
// exactly the kind this whole change exists to stop.
export type OffenderProvenance = "human_edit" | "sync_write" | "ai_write" | "unknown" | "not_checked";

// Ownership first, last-writer second — deliberately, because the last writer
// alone lies. The reimport's "source-attr reconcile" step rewrites verses a
// TRANSLATOR owns (bookReimport.ts leaves `updated_by` set on purpose) and logs
// them through logEditStmt, which hardcodes source=dcs_reimport. Reading only
// the newest edit_log row would therefore call a translator's verse a sync
// write and tell Benjamin to re-sync it from master — destroying the very
// revision the guard stopped to protect. `verses.updated_by` is the codebase's
// own ownership signal (it is what isReimportableRow gates on), so it decides,
// and the edit_log source only distinguishes the AI from a person.
export function offenderProvenanceFromLog(row: {
  updated_by: number | null;
  latest_source: string | null;
} | null | undefined): OffenderProvenance {
  if (!row) return "unknown";
  // The AI pipeline is neither the sync nor a translator: D1 DOES hold a
  // revision master lacks, so "re-sync from master" would discard the AI's
  // work — and AI-written verses are the known home of real alignment
  // corruption (U+FFFD in \zaln-s, MIC 6:10 orphan \zaln-e, maqqef fusion),
  // the last place to advise against re-aligning.
  if (row.latest_source === "ai_pipeline") return "ai_write";
  if (row.updated_by != null) return "human_edit";
  // Master-owned. Only the reimport's own marker earns the "the sync wrote it,
  // so master is authoritative" claim; anything else is an unrecognised writer
  // and must not be asserted as the sync (an allowlist, not a catch-all).
  if (row.latest_source === "dcs_reimport") return "sync_write";
  return "unknown";
}

function describeOffenders(offenders: AlignmentShrinkResult["offenders"], limit = 5): string {
  const shown = offenders
    .slice(0, limit)
    .map((o) => {
      const words = o.lostWords.slice(0, 3).map((w) => `"${w}"`).join(", ");
      const extra = o.lostWords.length - 3;
      return `${o.ref} (${words}${extra > 0 ? ` +${extra} more` : ""})`;
    })
    .join("; ");
  const rest = offenders.length - limit;
  return rest > 0 ? `${shown}; +${rest} more verse(s)` : shown;
}

// Build the nightly alignment-shrink alert text.
//
// The rule this function exists to enforce: **the alert may only state a cause
// it actually measured.** The previous wording asserted, for every offender
// whose word SEQUENCE differed from master, that "D1 and master hold DIFFERENT
// REVISIONS ... not a translator's mistake ... re-sync, NOT re-align". A
// changed sequence does not establish that. A translator editing a verse in the
// editor changes the sequence too — and that case (a genuine text edit PLUS
// collateral de-alignment) is precisely the 1CH 4:21 / NUM 24 incident this
// whole guard was built for. Telling Benjamin "not a translator's mistake" and
// pointing him at the sync made the alert a false negative for real alignment
// loss on an edited verse.
//
// So the sequence-changed group is now split by a signal we DO measure: who
// last wrote the verse in D1, per the edit_log. Last written by the sync →
// D1 never carried a translator revision, so a sequence difference against
// master really is a stale/skipped sync. Last written by a human → the
// revision is ours and the lost \zaln sources are real. Unknown → say so and
// name both, rather than pick one.
export function buildAlignmentShrinkAlertMessage(args: {
  label: string;
  book: string;
  resource: string;
  detail: string;
  offenders: AlignmentShrinkResult["offenders"];
  provenance: Map<string, OffenderProvenance>;
  // False when the export SHIPPED anyway (the loss was translator-scale). The
  // alert then reports a thing to fix, not a thing that stopped the world —
  // wording it as "BLOCKED" when nothing was blocked would be its own
  // unmeasured claim.
  blocking: boolean;
  // True when another guard (the keep-master verse refusal, #1412) already
  // stopped tonight's push before this loss was judged. A non-blocking alert
  // must then not claim the book shipped (#1434).
  notPushed?: boolean;
}): string {
  const { label, book, resource, detail, offenders, provenance, blocking, notPushed = false } = args;
  const classification = classifyAlignmentShrinkOffenders(offenders);
  const head = blocking
    ? `Benjamin fix this — nightly export BLOCKED ${label}: `
    : notPushed
      ? `${label} was not pushed to Door43 by the export that found this, for another reason (see its own alert), and also has alignment to fix: `
      : `${label} shipped to Door43, but with alignment to fix: `;

  if (classification.kind === "none") {
    return (
      `${head}could not verify the render against master (${detail}) — this is a DCS connectivity / ` +
      `fetch problem, not an alignment mistake. Inspect the export run (wrangler tail / DCS status), ` +
      `then re-export once master is readable again. No verse needs re-aligning.`
    );
  }
  if (classification.kind === "sentinel") {
    return (
      `${head}the render itself was ${classification.which === "empty_render" ? "EMPTY" : "UNPARSEABLE"} ` +
      `(${detail}). This points at a bug in OUR render, not at anything a translator needs to re-align. ` +
      `Inspect the export run's output for ${book} ${resource.toUpperCase()} before re-exporting.`
    );
  }

  const { unchanged, changed } = classification;
  const bucket = (kind: OffenderProvenance) =>
    changed.filter((o) => (provenance.get(o.ref) ?? "unknown") === kind);
  const humanEdited = bucket("human_edit");
  const syncWritten = bucket("sync_write");
  const aiWritten = bucket("ai_write");
  const unknown = bucket("unknown");
  const notChecked = bucket("not_checked");

  const parts: string[] = [];
  if (unchanged.length > 0) {
    parts.push(
      `${unchanged.length} verse(s) lost \\zaln word alignment on text that is UNCHANGED — ` +
        `${describeOffenders(unchanged)}. The words match master's, in the same order (punctuation and ` +
        `markup were not compared), but those words are no longer aligned. The cause was not checked; ` +
        `possible causes include a person editing a word and then typing it back (the editor ` +
        `intentionally unaligns an edited word), or collateral loss from an edit elsewhere in the verse ` +
        `(the 1CH 4:21 / NUM 24 / JER 36:11 signature). ` +
        `Re-align those verse(s) in the editor, then re-export.`,
    );
  }
  if (humanEdited.length > 0) {
    parts.push(
      `${humanEdited.length} verse(s) lost \\zaln word alignment on text that ALSO changed, and D1's ` +
        `edit_log says a person last edited them in the editor — ${describeOffenders(humanEdited)}. ` +
        `The revision is ours, so this is real collateral de-alignment from that edit. Re-align those ` +
        `verse(s), then re-export.`,
    );
  }
  if (syncWritten.length > 0) {
    parts.push(
      `${syncWritten.length} verse(s) lost \\zaln word alignment on text that ALSO changed, but D1's ` +
        `edit_log says the nightly DCS sync — not a person — last wrote them, so D1 holds no translator ` +
        `revision of them: D1 and master are out of sync (the EZK 40 signature), and the named words are ` +
        `coincidental surface matches between two different sentences rather than words anyone de-aligned — ` +
        `${describeOffenders(syncWritten)}. Re-sync ${label} from master rather than re-aligning.`,
    );
  }
  if (aiWritten.length > 0) {
    parts.push(
      `${aiWritten.length} verse(s) lost \\zaln word alignment on text that ALSO changed, and D1's edit_log ` +
        `says the AI pipeline last wrote them — ${describeOffenders(aiWritten)}. D1 holds a revision master ` +
        `does NOT, so do not re-sync from master (that would discard the AI's work). Inspect the AI output ` +
        `for alignment damage and re-align, then re-export.`,
    );
  }
  if (unknown.length > 0) {
    parts.push(
      `${unknown.length} verse(s) lost \\zaln word alignment on text that ALSO changed, and D1's edit_log ` +
        `does not say who last wrote them — ${describeOffenders(unknown)}. This is EITHER real ` +
        `de-alignment from an edit (re-align) OR D1 drifting out of sync with master (re-sync); open the ` +
        `verse(s) and compare against master before choosing.`,
    );
  }
  if (notChecked.length > 0) {
    parts.push(
      `a further ${notChecked.length} verse(s) also lost \\zaln word alignment and were NOT attributed — ` +
        `${describeOffenders(notChecked, 3)}. Nothing was measured for these (the lookup is capped, and it ` +
        `skips or gives up rather than guess), so treat the causes above as covering only the verses they name.`,
    );
  }
  const tail = blocking
    ? ""
    : notPushed
      ? ` This alignment loss alone would not hold the book back; the affected verses show the broken-link icon in the editor.`
      : ` Nothing is held up — the book is on Door43 and the affected verses show the broken-link icon in the editor.`;
  return `${head}${parts.join(" SEPARATELY, ")}${tail}`;
}

// Per-RULE remedy for the USFM structural HOLD gate. Keyed by the rule the
// validator actually reported, because the wording this replaces asserted ONE
// cause for every outcome: "This is the EZK front-\p stacked-marker signature …
// Inspect the chapter for stacked \p/\m markers". For a `multiple-verses-per-line`
// or `invalid-content-before-verse` issue that named the wrong defect AND sent
// Benjamin looking for a marker stack that isn't there — the same
// unmeasured-cause failure the alignment alert above was rewritten to stop.
const USFM_RULE_GUIDANCE: Record<UsfmValidationRule, string> = {
  // Deliberately does NOT mention the EZK front-\p pump or a "duplicate marker",
  // because by the time this gate runs neither is reachable: validateUsfm sees the
  // output of normalizeUsfmFormatting, and collapseConsecutiveParagraphMarkers has
  // already dropped every run of IDENTICAL markers (`if (prevParagraph === s)
  // continue`), blank-separated runs included. What survives to be reported is
  // only a MIXED adjacency, which usfmFormat.ts leaves alone on purpose ("a
  // genuinely mixed \p/\m adjacency is left intact for the validator to HOLD on"
  // — it will not guess which marker to drop). Telling Benjamin to delete a
  // duplicate would point him at a marker pair that cannot occur and hide the one
  // that did.
  "consecutive-paragraph-markers":
    "two DIFFERENT paragraph markers (\\p/\\m/\\pi/\\mi/\\nb/\\cls) back to back with no content " +
    "between them — identical ones are auto-collapsed before this check, so this is a mixed " +
    "adjacency the renderer deliberately would not guess at. Open the chapter and decide which " +
    "of the two markers belongs",
  "chapter-marker-not-isolated": "a \\c chapter marker sharing its line with other content",
  "paragraph-marker-not-isolated": "a \\p marker sharing its line with other content",
  "ts-marker-not-isolated":
    "a \\ts\\* section-chunk milestone fused onto a content line — the LAM \\ts\\* pump shape",
  "b-marker-not-isolated": "a \\b marker sharing its line with other content",
  "b-marker-after-ts": "a \\b marker placed immediately after \\ts\\* instead of before it",
  "multiple-verses-per-line": "more than one \\v marker on a single line",
  "invalid-content-before-verse":
    "text before a \\v marker on its line — usually a stray quote or leftover prose from the " +
    "previous verse parked on the marker (the usfm-js leading-text shape), not a marker problem",
};

// Build the nightly USFM-structural-HOLD alert text.
//
// Same rule as buildAlignmentShrinkAlertMessage: **state only a cause we
// measured.** Here that means naming the rules the validator actually returned
// and giving each one its own remedy, instead of asserting the \p stack every
// time.
//
// It also says plainly WHY this gate still blocks, which is itself a measured
// fact rather than an assumption: unlike the tn/tq/twl validators (whose
// blank-field checks are severity="warning", which is why that gate was removed),
// DCS's validate_usfm_files.py has no warning tier at all — its ValidationError
// carries no severity field, so every Check 7/8 issue counts toward the exit code.
// `merge-be-pr.yaml` merges only on `workflow_run.conclusion == 'success'`, so
// shipping this render would NOT publish the book; it would produce a red `-be-`
// PR that never merges. Blocking withholds nothing that shipping would have
// delivered — it just names the reason.
export function buildUsfmInvalidAlertMessage(args: {
  label: string;
  issues: UsfmValidationIssue[];
}): string {
  const { label, issues } = args;
  // No issues means the caller invoked this without a finding. Say exactly that
  // rather than describe a defect we did not measure.
  if (issues.length === 0) {
    return (
      `Benjamin fix this — nightly export BLOCKED ${label}: the USFM structural check reported no ` +
      `specific issue, so there is nothing here to name. This is a bug in the export gate itself, not ` +
      `in the book. Inspect the export run (wrangler tail) for ${label}.`
    );
  }

  const byRule = new Map<UsfmValidationRule, UsfmValidationIssue[]>();
  for (const it of issues) {
    const bucket = byRule.get(it.rule);
    if (bucket) bucket.push(it);
    else byRule.set(it.rule, [it]);
  }

  const parts = [...byRule.entries()].map(([rule, found]) => {
    const where = found
      .slice(0, 3)
      .map((i) => `line ${i.line}${i.ref ? ` (${i.ref})` : ""}`)
      .join(", ");
    const more = found.length - 3;
    return (
      `${found.length}× ${rule} — ${USFM_RULE_GUIDANCE[rule]}. ` +
      `At ${where}${more > 0 ? ` +${more} more` : ""}`
    );
  });

  return (
    `Benjamin fix this — nightly export BLOCKED ${label}: the rendered USFM would fail DCS's ` +
    `validate-usfm-files, which has no warning tier — every issue below is a hard error, so the ` +
    `\`-be-\` PR check would go red and the merge bot would never merge it. Shipping would not publish ` +
    `the book. ${parts.join(" ALSO, ")}. Fix in the editor, then re-export.`
  );
}

// ── USFM rebuilder ───────────────────────────────────────────────────────────

export interface UsfmInputs {
  book: string;
  bibleVersion: string;
  headers: unknown[] | null;   // usfm-js headers array, or null to synthesize
  verses: VerseRow[];
  // tw_link → TW article title, for canonical TWL headword anchoring (see
  // twlCanonicalOrder.ts). Only buildTwlTsv reads it; omitted/empty means
  // ordering falls back to its pre-headword behaviour.
  twTitles?: Map<string, string>;
  // Verses (keys `${chapter}:${verse}`) whose TWL order is manually locked
  // (twl_order_locks via twlOrderLocks.ts). Only buildTwlTsv reads it;
  // omitted/empty means every verse is canonically reordered as before.
  lockedVerses?: Set<string> | null;
}

// Mirror of `recomputeTargetOccurrences` in importParsers.ts (kept local to
// avoid a cross-module value import — export.ts is loaded by the node
// strip-types test runner, which can't resolve extensionless `.ts` imports;
// see import-book.mjs for the same mirror-with-pointer pattern). Renumbers
// target `\w` occurrence/occurrences from document position so a stale stored
// row never ships invalid USFM to DCS. Source `\zaln-s` milestone occurrence
// lives on the milestone, not on `\w`, so it is never touched. No-op on clean
// verses. Mutates `verseObjects` in place.
function recomputeTargetOccurrences(verseObjects: unknown[]): void {
  if (!Array.isArray(verseObjects)) return;
  const words: Array<Record<string, unknown>> = [];
  const collect = (nodes: unknown[]): void => {
    for (const node of nodes) {
      if (!node || typeof node !== "object") continue;
      const o = node as Record<string, unknown>;
      if (o["type"] === "word" && o["tag"] === "w" && typeof o["text"] === "string") {
        words.push(o);
      } else if (Array.isArray(o["children"])) {
        collect(o["children"] as unknown[]);
      }
    }
  };
  collect(verseObjects);
  const totals = new Map<string, number>();
  for (const w of words) {
    const key = String(w["text"]);
    totals.set(key, (totals.get(key) ?? 0) + 1);
  }
  const running = new Map<string, number>();
  for (const w of words) {
    const key = String(w["text"]);
    const n = (running.get(key) ?? 0) + 1;
    running.set(key, n);
    w["occurrence"] = String(n);
    w["occurrences"] = String(totals.get(key) ?? 1);
  }
}

// Ensure every `\zaln-s` alignment milestone carries an `x-lemma` attribute,
// defaulting to "" when the stored node has no `lemma` key at all. Fixes a
// real defect: web/src/lib/alignment.ts's buildMilestone deliberately skips
// the `lemma` key when it was absent on the source word (so usfm-js doesn't
// invent spurious `x-foo=""` attrs for every key) — but for Hebrew clitic
// preposition+suffix tokens whose UHB entry legitimately carries `lemma=""`,
// an ABSENT attribute is invalid, not merely empty. Measured against
// unfoldingWord's uw-content-validation on the real instance at
// en_ult/33-MIC.usfm:419 (MIC 1:15): with `x-lemma` absent, both priority 834
// ("Seems too few translation \zaln-s attributes") and priority 806
// ("Aligned x-lemma doesn't match original") fire (>= the 800 severe
// threshold); inserting `x-lemma=""` in canonical position (immediately after
// `x-strong`) clears BOTH, down to 0 notices on that line. Inserting a
// fabricated value in canonical position clears only 834 (806 still fires,
// since UHB's lemma there is legitimately empty). Position is NOT cosmetic —
// re-run against the real library confirmed appending `x-lemma=""` at the
// END of the attribute list (after x-content) is actively worse than doing
// nothing: it doesn't reliably clear 834/806 and it trips FIVE new priority
// 825-829 "Unexpected Nth \zaln-s attribute" notices, because the library's
// attribute parser is itself positional. So the fix must insert in the
// attribute's normal (`strong`, `lemma`, `morph`, `occurrence`, `occurrences`,
// `content`) position, with an empty value, never an invented one and never
// appended at the end.
// Detects milestones the same way web/src/lib/alignment.ts's nodeIsZaln does
// (type "milestone", tag "zaln"). Only touches `lemma`; never overwrites an
// existing value (including an existing ""). Rebuilds key order ONLY on the
// nodes actually missing `lemma` — a milestone that already carries a lemma
// (the overwhelming majority) is left as the exact same object, so this can
// never produce a corpus-wide attribute-order diff. Mutates `verseObjects`
// in place (replacing fixed nodes by array index; children arrays keep their
// own identity so nested milestones are still found).
function ensureZalnLemmaAttr(verseObjects: unknown[]): void {
  if (!Array.isArray(verseObjects)) return;
  const walk = (nodes: unknown[]): void => {
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (!node || typeof node !== "object") continue;
      const o = node as Record<string, unknown>;
      if (o["type"] === "milestone" && o["tag"] === "zaln" && o["lemma"] === undefined) {
        // Rebuild with the same keys in the same relative order, splicing
        // `lemma` in right after `strong` (falling back to appending it if
        // the milestone has no `strong` key at all — degenerate, but still
        // better than shipping without `x-lemma`).
        const rebuilt: Record<string, unknown> = {};
        let insertedLemma = false;
        for (const [k, v] of Object.entries(o)) {
          rebuilt[k] = v;
          if (k === "strong") {
            rebuilt["lemma"] = "";
            insertedLemma = true;
          }
        }
        if (!insertedLemma) rebuilt["lemma"] = "";
        nodes[i] = rebuilt;
        if (Array.isArray(rebuilt["children"])) walk(rebuilt["children"] as unknown[]);
        continue;
      }
      if (Array.isArray(o["children"])) walk(o["children"] as unknown[]);
    }
  };
  walk(verseObjects);
}

// Drop a junk marker node whose whole content is `\w` ATTRIBUTE RESIDUE.
//
// Second line of defence for issue #481. A `\w` on master whose attribute
// section carries a stray backslash — `\w Judah.”|\x-occurrence="1"
// x-occurrences="1"\w*` — used to parse (usfm-js reads the `\x` as a marker
// opener) into a junk sibling `{tag:"x", content:"-occurrence=\"1\"
// x-occurrences=\"1\""}` next to the word. Rendering that node back out emits
// a REAL cross-reference (`\x -occurrence="1" x-occurrences="1"\x*`), which is
// how four invalid `\x` markers reached en_ust/24-JER.usfm master.
// importParsers.sanitizeWordAttributes now repairs the raw USFM before it is
// ever parsed, so no new junk node can be created — but rows already stored in
// D1 from an earlier ingest still hold one, and export is the last gate before
// master. Drop them here too.
//
// Deliberately narrow: only a childless, text-less marker node whose ENTIRE
// content is a `key="value"` attribute list. Real `\x` / `\f` content always
// carries its own inner markers (`\xo`, `\xt`, `\ft`), and real character-style
// content is prose — neither matches. Word, text and milestone nodes are never
// candidates, so this cannot touch alignment: the surviving `\w` keeps its
// occurrence numbers from recomputeTargetOccurrences, which runs first.
const ATTR_RESIDUE_RE = /^[A-Za-z-]*=\s*"[^"]*"(?:\s+[A-Za-z][\w-]*\s*=\s*"[^"]*")*$/;

function isWordAttrResidue(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const o = node as Record<string, unknown>;
  if (typeof o["tag"] !== "string") return false;
  if (o["type"] === "text" || o["type"] === "word" || o["type"] === "milestone") return false;
  if (Array.isArray(o["children"]) || typeof o["text"] === "string") return false;
  return typeof o["content"] === "string" && ATTR_RESIDUE_RE.test(o["content"]);
}

// Returns the number of residue nodes removed. Mutates `verseObjects` in place
// (children arrays keep their identity, so nested milestones are still walked).
function dropWordAttrResidue(verseObjects: unknown[]): number {
  if (!Array.isArray(verseObjects)) return 0;
  let dropped = 0;
  for (let i = verseObjects.length - 1; i >= 0; i--) {
    const node = verseObjects[i];
    if (isWordAttrResidue(node)) {
      verseObjects.splice(i, 1);
      dropped++;
      continue;
    }
    if (node && typeof node === "object") {
      const children = (node as Record<string, unknown>)["children"];
      if (Array.isArray(children)) dropped += dropWordAttrResidue(children);
    }
  }
  return dropped;
}

export function buildUsfm(input: UsfmInputs): string {
  // Issue #727: refuse to render a chapter whose verse rows cover intersecting
  // ranges. A `(verse=1, verse_end=2)` row beside a `(verse=2)` row would build
  // the keys "1-2" AND "2" in the same chapter object below, and usfm-js emits
  // both — `\v 1-2` followed by `\v 2` — as if it were valid USFM. The verses
  // primary key cannot prevent that shape (it keys on the START verse only), so
  // this is the export's own structural gate: throw, and the export step for
  // this `book × resource` fails loudly instead of committing corrupt USFM to
  // Door43. The nightly reimport runs the same check post-apply and withholds
  // the watermark (bookReimport.ts applyVerseRows, counts.structure_overlap),
  // so a chapter in this state is caught on the night it happens, not only when
  // the export later refuses it.
  const rowsByChapter = new Map<number, VerseRow[]>();
  for (const v of input.verses) {
    const list = rowsByChapter.get(v.chapter);
    if (list) list.push(v);
    else rowsByChapter.set(v.chapter, [v]);
  }
  for (const [chapter, rows] of rowsByChapter) {
    const pairs = findOverlappingRanges(rows);
    if (pairs.length > 0) throw new VerseRangeOverlapError(input.book, input.bibleVersion, chapter, pairs);
  }

  // Group verses by chapter, parsing the stored JSON. Corrupt content fails
  // the export; a partial book is worse than no nightly snapshot.
  const chapters: Record<string, Record<string, unknown>> = {};
  for (const v of input.verses) {
    const parsed = parseVerseContentJson(v);
    // Emit valid occurrence numbering even when the stored row is stale.
    // Malformed target `\w` occurrence/occurrences (every "1", colliding
    // (text,occurrence) pairs) would otherwise ship invalid USFM to DCS for
    // any verse not yet re-saved through the self-healing write path. Recompute
    // from document position here so the exported snapshot is always correct;
    // no-op on clean verses, and source text (UHB/UGNT) is left untouched.
    const bv = input.bibleVersion.toUpperCase();
    if ((bv === "ULT" || bv === "UST") && parsed && typeof parsed === "object") {
      const vos = (parsed as { verseObjects?: unknown[] }).verseObjects;
      if (Array.isArray(vos)) {
        recomputeTargetOccurrences(vos);
        ensureZalnLemmaAttr(vos);
        // Never ship `\w` attribute residue back to master as a fake `\x`
        // cross-reference (issue #481). No-op on clean verses.
        dropWordAttrResidue(vos);
      }
    }
    const ch = String(v.chapter);
    if (!chapters[ch]) chapters[ch] = {};
    // verse 0 stores the chapter-front pseudo-verse (e.g. `\d` Psalm
    // titles). usfm-js's emitter expects the literal key "front" there;
    // a numeric "0" key wouldn't be recognised and the content would
    // emit incorrectly. See importParsers.ts:extractVersesForRange.
    //
    // Multi-verse blocks (`\v 6-9 <combined>`) are stored as one row with
    // verse=6 and verse_end=9. Round-trip them by reconstructing the
    // hyphenated key — usfm-js.toUSFM emits the `-9` portion verbatim.
    const verseKey =
      v.verse === 0
        ? "front"
        : v.verse_end != null && v.verse_end > v.verse
          ? `${v.verse}-${v.verse_end}`
          : String(v.verse);
    chapters[ch][verseKey] = parsed;
  }

  const headers = input.headers ?? synthesizeHeaders(input.book, input.bibleVersion);
  // usfm-js wants { headers, chapters } where chapters is keyed by string and
  // each chapter's verses are keyed by string. We built it that way above.
  const usfmInput = { headers, chapters };
  const rendered = usfm.toUSFM(usfmInput as unknown as { chapters: Record<string, unknown> }, {
    forcedNewLines: true,
  });
  // usfm-js's line layout doesn't match DCS Check 8 (blank lines, own-line
  // markers, `\v` line breaks, `\ts*` repair). Reflow to the DCS convention so
  // the exported snapshot is valid by construction. Inert markers/whitespace
  // only — alignment is untouched. See usfmFormat.ts.
  return normalizeUsfmFormatting(rendered);
}

function synthesizeHeaders(book: string, bibleVersion: string): unknown[] {
  return [
    { tag: "id", content: `${book} ${bibleVersion} — bible-editor export` },
    { tag: "usfm", content: "3.0" },
    { tag: "ide", content: "UTF-8" },
    { tag: "h", content: book },
    { tag: "toc1", content: book },
    { tag: "toc2", content: book },
    { tag: "toc3", content: book.toLowerCase() },
    { tag: "mt1", content: book },
    // BLANK LINE after the header — structural, not cosmetic. Real en_ult/en_ust
    // master files all carry one here (line 9, right before the first `\ts\*`;
    // verified across 34 books), and usfm-js round-trips it as this empty text
    // node. Two things key off it, and BOTH fail open without it:
    //
    //   - DCS's `validate_usfm_formatting` (Check 8) skips every line until the
    //     first blank one and never re-enters header mode. No blank line means
    //     Check 8 inspects ZERO lines — so neither DCS nor our ported HOLD gate
    //     validates the body at all, while the gate still looks alive because
    //     Check 7 keeps running.
    //   - `blankLinePass` (usfmFormat.ts) has the same `inHeader` latch, so it
    //     never reflows the body to DCS's line layout either.
    //
    // This path is reached whenever `book_usfm_meta.headers_json` is missing or
    // unparseable (exportWorkflow.ts swallows the parse error and passes null),
    // which an interrupted book import can leave behind — bookImport.ts DELETEs
    // the meta rows before re-inserting them.
    { type: "text", text: "" },
  ];
}

// ── Resource → repo + path conventions ───────────────────────────────────────
// unfoldingWord splits each resource into its own repo. The exporter assumes
// the same convention; if a deploy ever needs different repo names, the names
// can be overridden via env (see exportWorkflow.ts).

export interface ResourceTarget {
  repo: string;
  path: (book: string) => string;
  bibleVersion?: string;
}

export const RESOURCE_TARGETS: Record<Resource, ResourceTarget> = {
  tn:  { repo: "en_tn",  path: (b) => `tn_${b}.tsv` },
  tq:  { repo: "en_tq",  path: (b) => `tq_${b}.tsv` },
  twl: { repo: "en_twl", path: (b) => `twl_${b}.tsv` },
  ult: { repo: "en_ult", path: usfmFilename, bibleVersion: "ULT" },
  ust: { repo: "en_ust", path: usfmFilename, bibleVersion: "UST" },
};

// ── Gitea contents API ───────────────────────────────────────────────────────

export interface DcsCommitConfig {
  baseUrl: string;
  token: string;
  owner: string;
  repo: string;
  branch: string;
}

export interface DcsCommitResult {
  contentSha: string;
  commitSha: string;
  changed: boolean;       // false when the file is already at this content
  // false when the rendered content already matches master and the export
  // branch was never created/reset/committed to. Untouched (book × resource)
  // pairs must not mint junk `-be-` branches — the service token can't
  // delete them. Callers skip prune/PR work when this is false.
  branchTouched: boolean;
}

// Encode a UTF-8 string as base64 (the Gitea contents API expects base64).
// Works in fixed byte chunks (#1182): building the binary string one byte at
// a time left ~6M one-character strings live for JER UST (~200 MB in Node,
// past the Worker's 128 MB). The chunk is a multiple of 3 bytes, so each
// chunk's base64 has no padding and the joined result is byte-identical to
// btoa over the whole input.
const BASE64_CHUNK_BYTES = 3 * 8192;
export function utf8ToBase64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_BYTES) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK_BYTES))));
  }
  return parts.join("");
}

// Force the export branch to point at the repo's current master HEAD, creating
// it from master if it doesn't exist yet. This is what keeps the nightly PR
// mergeable: the export branch is always a *direct child of current master*, so
// the PR diff is exactly the rendered delta (the human edits) rather than a
// 3-way merge against a frozen merge-base. Without it the branch's base freezes
// the day it was cut and drifts into conflict as master moves underneath it.
//
// PATCH git/refs/{ref} uses `git update-ref` semantics (a `target` SHA, no force
// flag in the option — non-fast-forward moves are allowed), so resetting a
// diverged branch back onto master is a single call that PRESERVES any open PR.
// (delete+recreate would close the PR, so we don't do that.)
async function resetExportBranchToMaster(config: DcsCommitConfig): Promise<void> {
  const headers: Record<string, string> = {
    Authorization: `token ${config.token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  const repoBase = `${config.baseUrl}/api/v1/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;

  const masterRes = await fetch(`${repoBase}/git/refs/heads/master`, { method: "GET", headers });
  if (!masterRes.ok) {
    throw new Error(`dcs_master_ref_failed: ${masterRes.status} ${await masterRes.text()}`);
  }
  // An exact ref match may come back as a single object or a one-element array.
  const refData = (await masterRes.json()) as
    | { object?: { sha?: string } }
    | Array<{ object?: { sha?: string } }>;
  const masterSha = Array.isArray(refData) ? refData[0]?.object?.sha : refData.object?.sha;
  if (!masterSha) throw new Error("dcs_master_ref_missing_sha");

  // Try to reset the export branch ref onto master. Happy path; preserves any
  // open PR (delete+recreate would close it).
  const patchRes = await fetch(
    `${repoBase}/git/refs/heads/${encodeURIComponent(config.branch)}`,
    { method: "PATCH", headers, body: JSON.stringify({ target: masterSha }) },
  );
  if (patchRes.ok) {
    await ensureBranchVisible(repoBase, headers, config.branch);
    return;
  }
  // 404 → the branch doesn't exist yet: create it from master.
  if (patchRes.status === 404) {
    await createBranchFromMaster(repoBase, headers, config.branch);
    await ensureBranchVisible(repoBase, headers, config.branch);
    return;
  }
  // 409 / 422 → the ref already exists and Gitea rejected the update via this
  // path (observed: 409 "reference already exists"). The branch being PRESENT
  // is all the commit below needs; it re-bases onto master on a later run. We
  // must NOT throw here (throwing wedged every retry once the branch existed —
  // the ISA-be-* failure) and must NOT delete (that closes the open PR).
  // Confirm it exists, creating only in the contradictory case where the GET
  // reports it actually absent.
  if (patchRes.status === 409 || patchRes.status === 422) {
    if (!(await branchExists(repoBase, headers, config.branch))) {
      await createBranchFromMaster(repoBase, headers, config.branch);
    }
    await ensureBranchVisible(repoBase, headers, config.branch);
    return;
  }
  throw new Error(`dcs_branch_ensure_failed: ${patchRes.status} ${await patchRes.text()}`);
}

// POST a new branch off master. 409 = a concurrent run already created it
// (benign). Any other non-ok status is a real failure.
async function createBranchFromMaster(
  repoBase: string,
  headers: Record<string, string>,
  branch: string,
): Promise<void> {
  const createRes = await fetch(`${repoBase}/branches`, {
    method: "POST",
    headers,
    body: JSON.stringify({ new_branch_name: branch, old_branch_name: "master" }),
  });
  if (!createRes.ok && createRes.status !== 409) {
    throw new Error(`dcs_branch_create_failed: ${createRes.status} ${await createRes.text()}`);
  }
}

// GET /branches/:branch → true on 200, false on 404. Other statuses throw.
async function branchExists(
  repoBase: string,
  headers: Record<string, string>,
  branch: string,
): Promise<boolean> {
  const res = await fetch(`${repoBase}/branches/${encodeURIComponent(branch)}`, {
    method: "GET",
    headers,
  });
  if (res.ok) return true;
  if (res.status === 404) return false;
  throw new Error(`dcs_branch_get_failed: ${res.status} ${await res.text()}`);
}

// Ensure the branch is a valid, visible branch before the commit. Gitea can be
// read-after-write inconsistent right after a create, so we poll. If it never
// appears but a dangling ref exists (the ref is present yet GET /branches
// 404s — a corrupt leftover from an earlier botched push, e.g. the original
// ISA-be failure), delete the ref, recreate the branch from master, and
// re-poll. Throw dcs_branch_not_visible only if it still can't be made usable:
// a failed step retries, which beats committing to nowhere.
async function ensureBranchVisible(
  repoBase: string,
  headers: Record<string, string>,
  branch: string,
): Promise<void> {
  if (await pollBranchVisible(repoBase, headers, branch)) return;
  if (await refExists(repoBase, headers, branch)) {
    await deleteDanglingRef(repoBase, headers, branch);
    await createBranchFromMaster(repoBase, headers, branch);
    if (await pollBranchVisible(repoBase, headers, branch)) return;
  }
  throw new Error(`dcs_branch_not_visible: ${branch}`);
}

async function pollBranchVisible(
  repoBase: string,
  headers: Record<string, string>,
  branch: string,
): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`${repoBase}/branches/${encodeURIComponent(branch)}`, {
      method: "GET",
      headers,
    });
    if (res.ok) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

// True if refs/heads/:branch exists at the git level — including the corrupt
// case where the ref is present but it's not a valid (visible) branch.
async function refExists(
  repoBase: string,
  headers: Record<string, string>,
  branch: string,
): Promise<boolean> {
  const res = await fetch(`${repoBase}/git/refs/heads/${encodeURIComponent(branch)}`, {
    method: "GET",
    headers,
  });
  return res.ok;
}

// Remove a dangling ref so a clean branch can be recreated from master. Try the
// git-refs API first (it can delete a ref that has no valid branch), then the
// branches API as a fallback. Best-effort: if both fail, the recreate will too
// and ensureBranchVisible throws.
async function deleteDanglingRef(
  repoBase: string,
  headers: Record<string, string>,
  branch: string,
): Promise<void> {
  const refDel = await fetch(`${repoBase}/git/refs/heads/${encodeURIComponent(branch)}`, {
    method: "DELETE",
    headers,
  });
  if (refDel.ok || refDel.status === 404) return;
  await fetch(`${repoBase}/branches/${encodeURIComponent(branch)}`, {
    method: "DELETE",
    headers,
  });
}

// GET the file at a ref, returning its blob SHA and whitespace-stripped
// base64 content (Gitea wraps base64 lines). null = the file doesn't exist
// at that ref (404). Shared by the master pre-check and the branch lookup in
// commitToDcs so both use identical comparison semantics.
async function getDcsFileBase64(
  base: string,
  headers: Record<string, string>,
  ref: string,
): Promise<{ sha: string | null; base64: string | null } | null> {
  const res = await fetch(`${base}?ref=${encodeURIComponent(ref)}`, { method: "GET", headers });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`dcs_lookup_failed: ${res.status} ${await res.text()}`);
  }
  const data = (await res.json()) as { sha?: string; content?: string; encoding?: string };
  return {
    sha: data.sha ?? null,
    base64:
      data.encoding === "base64" && typeof data.content === "string"
        ? data.content.replace(/\s+/g, "")
        : null,
  };
}

// PUT /api/v1/repos/:owner/:repo/contents/:path
// - First compare the rendered content against MASTER. A match means nothing
//   to export: return changed=false WITHOUT creating/resetting the branch —
//   untouched (book × resource) pairs used to mint junk `-be-` branches that
//   the token can't delete. opts.forceBranch skips this pre-check (used when
//   a lingering open PR needs its diff collapsed even though master matches).
// - When changed (or forced): reset the branch onto master, GET to discover
//   the existing SHA on the branch (404 = new file), no-op if the branch file
//   already matches, else PUT/POST.
// - Returns the new content SHA + the resulting commit SHA so the caller can
//   record both for traceability.
export async function commitToDcs(
  config: DcsCommitConfig,
  path: string,
  content: string,
  message: string,
  opts?: { forceBranch?: boolean },
): Promise<DcsCommitResult> {
  const headers: Record<string, string> = {
    Authorization: `token ${config.token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  const base = `${config.baseUrl}/api/v1/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/contents/${path.split("/").map(encodeURIComponent).join("/")}`;

  const contentBase64 = utf8ToBase64(content);
  if (!opts?.forceBranch) {
    const masterFile = await getDcsFileBase64(base, headers, "master");
    if (masterFile?.base64 != null && masterFile.base64 === contentBase64) {
      return { contentSha: masterFile.sha ?? "", commitSha: "", changed: false, branchTouched: false };
    }
  }

  // Re-base the export branch onto current master before reading/committing, so
  // the resulting PR is a clean child of master, not a stale 3-way merge.
  await resetExportBranchToMaster(config);

  // Lookup existing SHA for this path on this branch.
  const branchFile = await getDcsFileBase64(base, headers, config.branch);
  const existingSha = branchFile?.sha ?? null;
  const existingBase64 = branchFile?.base64 ?? null;

  // No-op when the branch file already matches (last night's commit, PR
  // still open). Saves a commit per nightly run.
  if (existingBase64 !== null && existingBase64 === contentBase64) {
    return { contentSha: existingSha ?? "", commitSha: "", changed: false, branchTouched: true };
  }

  const body: Record<string, unknown> = {
    message,
    branch: config.branch,
    content: contentBase64,
  };
  if (existingSha) body.sha = existingSha;

  // resetExportBranchToMaster ensured the branch exists and is visible
  // (idempotent across 200/404/409/422), so a commit failure here is a real
  // error rather than a missing or racing branch.
  const method = existingSha ? "PUT" : "POST";
  const res = await fetch(base, { method, headers, body: JSON.stringify(body) });
  if (!res.ok) {
    throw new Error(`dcs_commit_failed: ${method} ${res.status} ${await res.text()}`);
  }
  const data = (await res.json()) as {
    content?: { sha?: string };
    commit?: { sha?: string };
  };
  return {
    contentSha: data.content?.sha ?? "",
    commitSha: data.commit?.sha ?? "",
    changed: true,
    branchTouched: true,
  };
}

// Rebuild a drifted export branch as a fresh child of CURRENT master so its PR
// stops conflicting. This is the only mechanism that actually resets a branch's
// frozen merge-base on door43: `PATCH /git/refs` can't re-base an existing ref
// (fork existence-guard bug — see resetExportBranchToMaster) and the contents
// API only makes single-parent commits, so we delete + recreate. That needs
// branch-delete scope (the export's DCS_SERVICE_TOKEN 403s — pass an admin PAT
// in config.token). Deleting the head branch auto-CLOSES its open PR; the caller
// re-commits the rendered D1 file (forceBranch) and re-opens a fresh,
// conflict-free PR. The branch comes back as a direct child of master, so the
// new PR diff is exactly the D1 delta. Returns rebuilt=false WITHOUT throwing if
// the delete was forbidden (403) or otherwise failed, so the caller can fall
// back to alerting rather than failing the export step. See
// docs/export-rebase-fix.md.
export async function recreateExportBranchFromMaster(
  config: DcsCommitConfig,
): Promise<{ rebuilt: boolean; detail: string }> {
  const headers: Record<string, string> = {
    Authorization: `token ${config.token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  const repoBase = `${config.baseUrl}/api/v1/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;

  // Delete the diverged branch (needs branch-delete scope). 404 = already gone,
  // which is fine — we recreate it below either way. A 403 means the token can't
  // delete; surface it so the caller alerts instead of throwing.
  const del = await fetch(
    `${repoBase}/branches/${encodeURIComponent(config.branch)}`,
    { method: "DELETE", headers },
  );
  if (!del.ok && del.status !== 404 && del.status !== 204) {
    return { rebuilt: false, detail: `delete_${del.status}` };
  }

  // Recreate from master HEAD (createBranchFromMaster swallows a benign 409),
  // then poll until it's a visible branch the commit can target.
  await createBranchFromMaster(repoBase, headers, config.branch);
  await ensureBranchVisible(repoBase, headers, config.branch);
  return { rebuilt: true, detail: "rebuilt" };
}

// DELETE /api/v1/repos/:owner/:repo/branches/:branch
// Best-effort: returns true if the branch was deleted, false if it was already
// gone (404). Any other status throws so the caller can log it. Used by the
// export workflow to prune branches it superseded (a contributor-set change
// renames the branch) plus the legacy `live-snapshot` branch.
export async function deleteDcsBranch(
  config: Omit<DcsCommitConfig, "branch">,
  branch: string,
): Promise<boolean> {
  const headers: Record<string, string> = {
    Authorization: `token ${config.token}`,
    Accept: "application/json",
  };
  const url = `${config.baseUrl}/api/v1/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/branches/${encodeURIComponent(branch)}`;
  const res = await fetch(url, { method: "DELETE", headers });
  if (res.ok || res.status === 204) return true;
  if (res.status === 404) return false;
  throw new Error(`dcs_branch_delete_failed: ${res.status} ${await res.text()}`);
}

// Ensure an OPEN pull request exists from `branch` into `base` (default
// "master"). The DCS-side validate-and-merge workflow operates on `-be-` *PRs*
// (it merges the mergeable ones nightly), not on bare branches — so the export
// opens a PR for each branch it pushes, otherwise the branch sits there unmerged
// until someone makes one by hand.
//
// Idempotent: returns the existing open PR if there is one, creates it
// otherwise. HTTP 422 from the create is treated as a benign no-op — it means
// either "no commits between" (the branch matches master, nothing to merge) or
// a PR was opened by a racing run between our lookup and create. HTTP 409 is
// Gitea's "PR already exists" (ErrPullRequestAlreadyExists) and gets the same
// re-lookup treatment.
export interface DcsPrConfig {
  baseUrl: string;
  token: string;
  owner: string;
  repo: string;
  branch: string;   // head
  base?: string;    // default "master"
}

export interface DcsPrResult {
  number: number | null;
  created: boolean;
  reason: "head_equals_base" | "existing" | "created" | "created_after_5xx" | "raced" | "no_diff";
}

function dcsPrHeaders(token: string): Record<string, string> {
  return {
    Authorization: `token ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

// Exact lookup: GET /repos/{owner}/{repo}/pulls/{base}/{head}. Fast path for
// the common case, but door43 has a confirmed quirk: this endpoint returns
// the OLDEST PR ever opened for a given base/head pair, regardless of state —
// not the open one. A branch that has had multiple PRs over its life (closed,
// reopened under a new PR, etc.) makes the exact lookup return a closed PR
// while a real open PR exists further back in history. Live evidence:
// DAN-be-justplainjane47 had 6 PRs (7347, 7351, 7357, 7365, 7375, 7382); the
// exact lookup returned #7347 (closed, oldest) while #7382 was open. When
// that happens, ensureDcsPr's create 409s/422s ("already exists"), the
// re-lookup hits the same stale result, and the export silently treats the
// branch as having no PR (never rebasing it, never running conflict
// recovery) with no alert ever written.
//
// So: use the exact lookup as the fast path, and only fall back to a paged
// scan of /pulls?state=open (matching on head ref) when the exact lookup
// 404s or returns a non-open PR. The paged scan is intentionally NOT the
// default path — it was the original approach and got replaced because DCS
// caps each page at 50, so an existing PR could fall off page 1 and the
// create would 409 every night; paging bounded to 20 pages (1000 open PRs,
// far beyond real usage) plus running it only as a fallback keeps that
// subrequest cost negligible.
export async function findDcsOpenPr(config: DcsPrConfig): Promise<number | null> {
  const base = config.base ?? "master";
  const apiBase = `${config.baseUrl}/api/v1/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;
  const res = await fetch(
    `${apiBase}/pulls/${encodeURIComponent(base)}/${encodeURIComponent(config.branch)}`,
    { method: "GET", headers: dcsPrHeaders(config.token) },
  );
  if (res.ok) {
    const pr = (await res.json()) as { number?: number; state?: string };
    if (pr.state === "open" && typeof pr.number === "number") return pr.number;
  } else if (res.status !== 404) {
    throw new Error(`dcs_pull_lookup_failed: ${res.status} ${await res.text()}`);
  }

  // Fallback: paged scan of open PRs (via listOpenPrs), matching on head ref
  // and base ref. listOpenPrs already applies the same-repo guard and the
  // state==="open" check documented there. Parity with the fast path above,
  // which requires state === "open" before trusting a number — not a
  // demonstrated door43 defect, just matching the same guard here since
  // `?state=open` is a request filter, not a promise.
  const openPrs = await listOpenPrs(config);
  const match = openPrs.find((pr) => pr.headRef === config.branch && pr.baseRef === base);
  return match ? match.number : null;
}

export interface DcsOpenPr {
  number: number;
  title: string;
  headRef: string;
  headSha: string;
  baseRef: string;
  htmlUrl: string;
  mergeable: boolean | null;
  updatedAt: string | null;
  createdAt: string | null;
}

// Pages GET /pulls?state=open for one repo, returning every open PR whose head
// lives in the SAME repo (see same-repo guard below) — no branch filtering;
// callers (findDcsOpenPr, the admin PR list) filter the result themselves.
// Gitea clamps the requested `limit` to an instance-configurable
// MaxResponseItems, so a page is NOT guaranteed to come back with exactly
// `limit` items even when more pages remain — measured against door43
// 2026-08-03: `?state=all&limit=10/50/100` returned 10/50/100 respectively,
// i.e. its clamp is at least 100 today, but we don't rely on that holding.
// Terminate only on a genuinely empty page; `maxPages` is the real backstop
// against an unbounded loop.
export async function listOpenPrs(config: {
  baseUrl: string;
  token: string;
  owner: string;
  repo: string;
  /** Optional deadline for the WHOLE paged list (one signal shared by every
   *  page), so a hung Door43 cannot hold the caller. Omitted = no timeout,
   *  which is every pre-existing caller's behavior. A timeout throws. */
  timeoutMs?: number;
}): Promise<DcsOpenPr[]> {
  const apiBase = `${config.baseUrl}/api/v1/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;
  const limit = 50;
  const maxPages = 20;
  const sameRepo = `${config.owner}/${config.repo}`;
  const out: DcsOpenPr[] = [];
  const signal = config.timeoutMs ? AbortSignal.timeout(config.timeoutMs) : undefined;
  for (let page = 1; page <= maxPages; page++) {
    const listRes = await fetch(
      `${apiBase}/pulls?state=open&limit=${limit}&page=${page}`,
      { method: "GET", headers: dcsPrHeaders(config.token), ...(signal ? { signal } : {}) },
    );
    if (!listRes.ok) {
      throw new Error(`dcs_pull_list_failed: ${listRes.status} ${await listRes.text()}`);
    }
    let items: Array<{
      number?: number;
      title?: string;
      state?: string;
      head?: { ref?: string; sha?: string; repo?: { full_name?: string } };
      base?: { ref?: string };
      html_url?: string;
      mergeable?: boolean | null;
      updated_at?: string;
      created_at?: string;
    }>;
    try {
      items = await listRes.json();
    } catch {
      throw new Error(`dcs_pull_list_failed: non_array_body (JSON parse error)`);
    }
    if (!Array.isArray(items)) {
      throw new Error(`dcs_pull_list_failed: non_array_body`);
    }
    // Same-repo guard: `?state=open` on this repo's /pulls endpoint also
    // returns PRs opened FROM forks, whose `head.ref` is the bare branch
    // name — the exact lookup could never do this (Gitea requires a
    // `user:branch` head for cross-repo PRs there), so this is a new
    // exposure introduced by the fallback. Without this guard, a
    // same-named branch in any contributor's fork would match and we'd
    // return a stranger's PR number, then run writes (close/update/rebase)
    // against it. A missing/undefined head.repo is NOT a match (fail closed).
    for (const pr of items) {
      if (
        pr.state === "open" &&
        typeof pr.number === "number" &&
        pr.head?.repo?.full_name === sameRepo &&
        pr.head?.ref &&
        pr.base?.ref
      ) {
        out.push({
          number: pr.number,
          title: pr.title ?? "",
          headRef: pr.head.ref,
          headSha: pr.head.sha ?? "",
          baseRef: pr.base.ref,
          htmlUrl: pr.html_url ?? "",
          mergeable: pr.mergeable ?? null,
          updatedAt: pr.updated_at ?? null,
          createdAt: pr.created_at ?? null,
        });
      }
    }
    if (items.length === 0) break;
  }
  return out;
}

// GET /commits/{sha}/status — the combined check status for a commit (used by
// the admin PR list to show CI state without the caller having to know Gitea's
// status shapes). Never throws: any non-200 or unparseable body returns null
// so one flaky repo can't take down the whole /api/admin/prs response.
export async function getCommitStatus(
  config: { baseUrl: string; token: string; owner: string; repo: string },
  sha: string,
  opts: { timeoutMs?: number } = {},
): Promise<string | null> {
  const apiBase = `${config.baseUrl}/api/v1/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;
  try {
    // A timeout lands in the catch below: null, like any other failed read.
    const res = await fetch(`${apiBase}/commits/${encodeURIComponent(sha)}/status`, {
      method: "GET",
      headers: dcsPrHeaders(config.token),
      ...(opts.timeoutMs ? { signal: AbortSignal.timeout(opts.timeoutMs) } : {}),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { state?: string };
    return typeof data.state === "string" ? data.state : null;
  } catch {
    return null;
  }
}

export async function ensureDcsPr(
  config: DcsPrConfig,
  title: string,
  body: string,
): Promise<DcsPrResult> {
  const base = config.base ?? "master";
  if (config.branch === base) return { number: null, created: false, reason: "head_equals_base" };

  const apiBase = `${config.baseUrl}/api/v1/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;

  const existing = await findDcsOpenPr(config);
  if (existing != null) return { number: existing, created: false, reason: "existing" };

  const createRes = await fetch(`${apiBase}/pulls`, {
    method: "POST",
    headers: dcsPrHeaders(config.token),
    body: JSON.stringify({ head: config.branch, base, title, body }),
  });
  if (createRes.ok) {
    const created = (await createRes.json()) as { number?: number };
    return { number: created.number ?? null, created: true, reason: "created" };
  }
  if (createRes.status === 422 || createRes.status === 409) {
    const raced = await findDcsOpenPr(config);
    return raced != null
      ? { number: raced, created: false, reason: "raced" }
      : { number: null, created: false, reason: "no_diff" };
  }
  const failure = `dcs_pull_create_failed: ${createRes.status} ${await createRes.text()}`;
  // A 5xx from the create can be a gateway timeout in front of a create that
  // Gitea committed anyway (2CH UST 2026-10-27: a 504, yet PR #4828 opened and
  // merged, issue #1236). Look once more; only an open PR for this exact head
  // counts. A failed or empty lookup keeps the original error. `created` stays
  // false: the lookup cannot tell our create from a concurrent one.
  if (createRes.status >= 500) {
    const after = await findDcsOpenPr(config).catch(() => null);
    if (after != null) return { number: after, created: false, reason: "created_after_5xx" };
  }
  throw new Error(failure);
}

// POST /repos/{owner}/{repo}/pulls/{index}/update — "merge base into head"
// (Gitea's update-branch button). Heals merge-base drift on long-lived export
// branches: door43's PATCH git/refs 409s whenever the ref exists (fork bug —
// UpdateGitRef carries CreateGitRef's existence guard un-negated), so
// resetExportBranchToMaster never actually re-bases an existing branch and
// its PR drifts to mergeable:False. Default style (merge); the route takes no
// body. Never throws on an HTTP status — expected non-fatal outcomes are 409
// (merge conflict) and 422 (PR merged/closed); callers log and move on.
export async function updateDcsPrBranch(
  config: Omit<DcsCommitConfig, "branch">,
  prNumber: number,
): Promise<{ ok: boolean; status: number; detail: string }> {
  const url = `${config.baseUrl}/api/v1/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/pulls/${prNumber}/update`;
  const res = await fetch(url, { method: "POST", headers: dcsPrHeaders(config.token) });
  if (res.ok) return { ok: true, status: res.status, detail: "" };
  return { ok: false, status: res.status, detail: (await res.text()).slice(0, 200) };
}

// PATCH /repos/{owner}/{repo}/pulls/{index} { state: "closed" } — close a PR the
// export opened once its head no longer diverges from master (rendered content
// matches master, so there is nothing to merge). The service token owns these
// PRs, so it can close them even though it can't delete the branch. Closing
// keeps the open-PR set equal to "books with unmerged edits" so empty (0-diff)
// PRs don't accumulate. Never throws on an HTTP status — 404 (already gone) and
// 422 are non-fatal; callers log and move on.
export async function closeDcsPr(
  config: Omit<DcsCommitConfig, "branch">,
  prNumber: number,
): Promise<{ ok: boolean; status: number; detail: string }> {
  const url = `${config.baseUrl}/api/v1/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/pulls/${prNumber}`;
  const res = await fetch(url, {
    method: "PATCH",
    headers: dcsPrHeaders(config.token),
    body: JSON.stringify({ state: "closed" }),
  });
  if (res.ok) return { ok: true, status: res.status, detail: "" };
  return { ok: false, status: res.status, detail: (await res.text()).slice(0, 200) };
}
