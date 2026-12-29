// Flag/escalate lint for the bible-editor side — the DCS checks that the export
// normalizers CANNOT auto-fix because they need a human decision. Run pre-export
// (escalate integrity issues to system_alerts) and on demand via
// GET /api/books/:book/lint (the in-app per-book "issues to clean up" flag).
//
// The Worker can't run DCS's Python validators, so this is a focused TS port of
// the judgement-call subset of validate_tn_files.py / validate_usfm_files.py:
//   TN: unmatched/mismatched square brackets (13), an Alternate-translation label
//       with no sentence terminator before it (12), a malformed Reference (6), a
//       malformed rc:// SupportReference (7).
//   USFM: unbalanced \f / \f* footnotes (6), missing verses (5), unmatched
//       curly quotation marks (“ ”).
// The MECHANICAL checks (formatting, trailing \n, straight quotes, label spacing,
// reference order, ids, occurrence) are auto-fixed at export and are NOT linted
// here. See docs/export-validation-cleanup.md.
//
// A second family of checks (issue #438) is hand-ported from
// unfoldingWord/uw-content-validation — NOT taken as a dependency (bundle-size /
// Worker-compat risk); its check inventory was audited and only the checks an
// editor can fix in-app were carried over: paired/unpaired punctuation across a
// book, straight quotes, invisible characters, doubled spaces/punctuation, and
// punctuation-spacing problems. All are bucket `flag` — none of these block a
// DCS push, they are copy-quality problems a proofreader wants surfaced. Checks
// that only make sense against raw USFM markup (marker structure, attributes,
// versification) are deliberately NOT ported — those are better fixed on DCS.

import type { TnRow, TqRow, TwlRow, VerseRow } from "./types";
import { parseVerseContentJson } from "./contentJson.ts";
import { dropAcrosticWords, extractPlainText, isInFlowMarker, isTsMilestone } from "./importParsers.ts";
import { parseRefOrderKey } from "./tsvFormat.ts";
import { isMalformedTwLink, malformedTwLinkHint, origWordsQuoteProblem, tnTqQuoteProblem } from "./twLinkShape.ts";
import { hasOpeningPunctInsideMilestone } from "./openingPunct.ts";
import { bracketProblems } from "./hardRejectGuard.ts";

// Lint checks only read their trees. Keep at most one row's parsed tree while
// running the per-verse checks together; retaining a whole large book's trees
// alongside D1's JSON strings can exceed a Worker's memory limit.
let parsedRow: { row: VerseRow; json: string; value: unknown } | undefined;
function parseLintVerse(row: VerseRow): unknown {
  if (parsedRow?.row === row && parsedRow.json === row.content_json) return parsedRow.value;
  const value = parseVerseContentJson(row);
  parsedRow = { row, json: row.content_json, value };
  return value;
}

export type IssueBucket = "flag" | "escalate";

/** Every check name a LintIssue can carry (#1344). LintIssue.check is typed
 *  from this list, so a new check fails typecheck until it is added here, and
 *  bookLintReport.test.mjs pins the list against LINT_REPORT_VERSION, so the
 *  list cannot change without a version bump. Add, remove or rename a check:
 *  update this list, bump LINT_REPORT_VERSION, update the test's pin. */
export const LINT_CHECK_NAMES = [
  "12. Alternate translation Label",
  "13. Paired Square Bracket",
  "6. Footnote Syntax",
  "6. Reference",
  "7. SupportReference",
  "Adapted note — verify",
  "Alignment declares the wrong occurrence count",
  "Alignment occurrence out of range",
  "Bad character combination",
  "Blank line without paragraph",
  "Chapter opening marker",
  "Doubled punctuation",
  "Doubled space",
  "Empty OrigWords",
  "Empty TWLink",
  "Empty note",
  "Empty question",
  "Empty response",
  "Glued alignment",
  "Invisible character",
  "Kept over Door43 — verify",
  "Malformed TWLink",
  "Merged Door43 edit — verify",
  "Opening punctuation inside alignment",
  "Paired punctuation",
  "Punctuation spacing",
  "Quotation Mark",
  "Quote does not appear in the source verse",
  "Quote is missing word joiners present in the source",
  "Quote parts are discontiguous but not separated by &",
  "Quote repeats a source word",
  "Quote words are not in source order",
  "Reference differs from Door43 — verify",
  "Reused source token",
  "Straight quote",
  "Straight quote in OrigWords",
  "Straight quote in Quote",
  "Straight quote in SupportReference",
  "Unbalanced quotation marks",
  "Unmerged Door43 edit — verify",
] as const;
export type LintCheckName = (typeof LINT_CHECK_NAMES)[number];

export interface LintIssue {
  check: LintCheckName; // DCS check name
  bucket: IssueBucket; // flag = human decision in-app; escalate = admin banner
  ref: string; // chapter:verse (or chapter) for navigation
  rowId?: string; // row id (for jump-to-row)
  message: string;
  // The next three are present ONLY on review_kind-derived issues (the
  // nightly-merge "verify this" flags) — never on the mechanical/USFM
  // integrity checks below, which have no flag to dismiss.
  /** True when this issue can be cleared via POST .../dismiss-review. */
  dismissible?: boolean;
  /** Door43's row value at flag time (review_master_json), or null when the
   *  column/value is absent — read DEFENSIVELY (see reviewSnapshot below), a
   *  separate in-flight PR owns the migration that populates it. */
  door43?: Record<string, unknown> | null;
  /** The live row's own current value for the same per-kind field set. */
  ours?: Record<string, unknown>;
  /** The row's review_kind at the time this issue was built — the client
   *  echoes this back on dismiss so a stale flag never silently clears a
   *  DIFFERENT one the nightly reimport re-stamped in the meantime (see the
   *  "stale dismiss" guard on the dismiss-review route in rows.ts). */
  reviewKind?: string;
  /** The row's review_reason at the time this issue was built — a SECOND
   *  identity token alongside reviewKind. reviewKind alone still lets a
   *  stale dismiss clear a NEWER flag of the SAME kind whose content
   *  changed (a re-stamp with a different reason); reviewReason changes
   *  exactly when the flag's content changes, unlike updated_at (which
   *  moves on unrelated row touches too), so it closes that gap.
   *
   *  ALWAYS present (never omitted) on a dismissible issue, and explicit
   *  `null` is a real, distinct value here — "I saw a flag with no reason"
   *  — not the same as "no token sent at all". Collapsing it to `undefined`
   *  (the absent-vs-wrong trap: see docs/sync-attribution-handoff.md) let a
   *  stale dismiss of a null-reason flag silently clear a LATER same-kind
   *  re-stamp that DID have a reason, because "no token" and "empty token"
   *  both skipped the guard. */
  reviewReason?: string | null;
}

// A required field is "blank" when it is missing or only whitespace. Computed
// dynamically from the live row (NOT persisted as review_kind) so the flag is
// always current and self-clears the instant the field is filled in or the row
// is deleted. This replaces hand-stamping review_kind='blank-note' via SQL.
function isBlankRequired(s: string | null | undefined): boolean {
  return !s || s.trim() === "";
}

// Chapter 0 is ONLY ever legal as the literal "front:intro" (see
// chapterZeroGuard.ts) — a book has no chapter numbered 0 with real verses,
// so "0:1", "0:intro", "0:front" etc. have no valid rendering. The negative
// lookahead excludes a leading "0:" from the three numeric-chapter branches
// while leaving "front:intro" itself untouched (see the ISA ee2w "0:1"
// incident, STATE.md).
const REFERENCE_RE = /^(?:front:intro|(?!0:)\d+:intro|(?!0:)\d+:front|(?!0:)\d+:\d+(?:[,-][\d,:-]*\d+)*)$/;
const SUPPORT_REFERENCE_RE = /^rc:\/\/[^/]+\/[^/]+\/[^/]+\/[^ \\]+$/;
const ALT_LABEL_RE = /Alternat(?:e|ive)( *)([Tt])ranslation/g;

// Port of the JUDGEMENT-CALL subset of validate_alternate_translation_label:
// a label whose preceding text has no sentence terminator (the auto-fix can't
// know which punctuation belongs there). Spacing/spelling/case are auto-fixed at
// export, so they are not reported here.
function altLabelProblems(note: string): string[] {
  const out: string[] = [];
  for (const m of note.matchAll(ALT_LABEL_RE)) {
    const start = m.index ?? 0;
    if (start === 0) continue;
    const precedingTwo = note.slice(Math.max(0, start - 2), start);
    if (precedingTwo === "  ") continue; // double-space → auto-fixed at export
    if (!/^[^a-z] $/.test(precedingTwo)) {
      out.push("An 'Alternate translation' label has no sentence punctuation before it.");
    }
  }
  return out;
}

// The cleanup chip's title for a workflow review flag. It has to be derived from
// `review_kind`, because the outcomes it covers say OPPOSITE things and the chip
// title is the first — often the only — line a translator reads:
//   merge_conflict — Door43's value replaced theirs.
//   merge_kept     — RETIRED kind, no longer minted: theirs was kept over
//                    Door43's on a measured no-human lineage (#540 item 2).
//                    Kept here so a flag still standing between deploy and the
//                    nightly retire sweep titles correctly.
//   ref_moved      — nothing was merged at all; the two sides disagree about
//                    where the row belongs.
//   mirror_kept    — a locked book's nightly mirror kept theirs over Door43's
//                    because they changed it after the last confirmed push
//                    (#1418; lockedMirror.ts).
// Hard-coding "Merged Door43 edit" for every flag, as tq/twl did, told a reader
// of the last two the reverse of what happened. `fallback` preserves each kind's
// pre-existing wording for a flag with no mapping (tn's older "Adapted note").
export function reviewFlagTitle(reviewKind: string | null | undefined, fallback: LintCheckName): LintCheckName {
  switch (reviewKind) {
    case "merge_conflict":
      return "Merged Door43 edit — verify";
    case "merge_kept":
    case "mirror_kept":
      return "Kept over Door43 — verify";
    case "ref_moved":
      return "Reference differs from Door43 — verify";
    default:
      return fallback;
  }
}

// review_master_json (a snapshot of Door43's row value at flag time) is a
// column added by a SEPARATE in-flight PR (migration not yet applied on
// every deploy). Read it DEFENSIVELY: `row.review_master_json` may be
// `undefined` (column doesn't exist yet), NULL (never populated for this
// row), or a JSON string. Any of those — or malformed JSON — yields `null`,
// never a thrown 500. Never reference the column by name in SQL; the caller
// already does `SELECT *`.
function reviewMasterSnapshot(row: Record<string, unknown>): Record<string, unknown> | null {
  const raw = row["review_master_json"];
  if (typeof raw !== "string" || raw === "") return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    // `typeof [] === "object"` in JS — an array is not a row snapshot, so
    // exclude it explicitly rather than let it masquerade as one.
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    // The merge-engine PR (#665) reserves a `_meta` key inside this same
    // column for its OWN bookkeeping (flag timestamps, auto-clear attempt
    // records) — not Door43 row data. Strip it before handing the object
    // back as `door43`, so the UI never renders that bookkeeping as a fake
    // Door43 field. A no-op until #665 lands (the key simply isn't there
    // yet); a shallow delete is correct either way since `_meta` is a
    // reserved top-level key, not nested inside a real field's value.
    const snapshot = { ...(parsed as Record<string, unknown>) };
    delete snapshot["_meta"];
    // Nothing but `_meta` means there is no Door43 snapshot here at all — only
    // bookkeeping. #683's auto-clear memo synthesizes exactly that container on
    // a pre-#653 flag (which by definition never captured master's values), and
    // handing back `{}` would render a Door43 side whose every field is blank:
    // a claim about what Door43 holds that nobody measured. Absent stays absent.
    if (Object.keys(snapshot).length === 0) return null;
    return snapshot;
  } catch {
    return null;
  }
}

// The live row's own value for a per-kind field allowlist — kept narrow so
// `ours` never leaks internal columns (version, updated_by, review_kind,
// etc.) into the lint feed.
function ownFields(row: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) out[f] = row[f] ?? null;
  return out;
}

const TN_REVIEW_FIELDS = ["ref_raw", "support_reference", "quote", "occurrence", "note", "tags"] as const;
const TQ_REVIEW_FIELDS = ["ref_raw", "question", "response", "tags"] as const;
const TWL_REVIEW_FIELDS = ["ref_raw", "orig_words", "occurrence", "tw_link", "tags"] as const;

export function lintTnRows(rows: TnRow[]): LintIssue[] {
  const issues: LintIssue[] = [];
  for (const r of rows) {
    const ref = r.ref_raw;
    if (r.ref_raw && !REFERENCE_RE.test(r.ref_raw)) {
      issues.push({ check: "6. Reference", bucket: "flag", ref, rowId: r.id, message: `Reference '${r.ref_raw}' is not a valid format.` });
    }
    if (r.support_reference && !SUPPORT_REFERENCE_RE.test(r.support_reference)) {
      issues.push({ check: "7. SupportReference", bucket: "flag", ref, rowId: r.id, message: `SupportReference '${r.support_reference}' is not a valid rc:// link.` });
    }
    // Issue #1342: a straight quote is an error-severity check in Door43, and
    // the export writes Quote and SupportReference as stored, so it holds the
    // book's TN export. AI imports and reimports are not gated by the rows API,
    // so this is where such a row first shows.
    const quoteProblems = [
      ["Straight quote in Quote", tnTqQuoteProblem("Quote", r.quote)],
      ["Straight quote in SupportReference", tnTqQuoteProblem("SupportReference", r.support_reference)],
    ] as const;
    for (const [check, problem] of quoteProblems) {
      if (problem) issues.push({ check, bucket: "flag", ref, rowId: r.id, message: problem });
    }
    // A tn row with no note is invalid content: section-header rows carry their
    // `# Heading` text IN the note, so there is no legitimately note-less tn
    // row. DCS's validator agrees but only advisorily — `validate_tn_files.py`
    // raises "Note column cannot be blank" at severity="warning", which by its
    // own ErrorCollector ("Only hard errors decide the exit code") exits 0 and
    // merges. So a blank note DOES reach Door43, which is exactly why this flag
    // matters: nothing downstream will stop it. Use chapter:verse for the ref
    // (jump-to-note loads the chapter parsed from it).
    if (isBlankRequired(r.note)) {
      issues.push({
        check: "Empty note",
        bucket: "flag",
        ref: `${r.chapter}:${r.verse}`,
        rowId: r.id,
        message: "Empty note — DCS only warns, so this row publishes blank on the next export. Add a note or delete the row.",
      });
    }
    const note = r.note ?? "";
    for (const msg of bracketProblems(note)) {
      issues.push({ check: "13. Paired Square Bracket", bucket: "flag", ref, rowId: r.id, message: msg });
    }
    for (const msg of altLabelProblems(note)) {
      issues.push({ check: "12. Alternate translation Label", bucket: "flag", ref, rowId: r.id, message: msg });
    }
    for (const p of textFieldProblems(note)) {
      issues.push({ check: p.check, bucket: "flag", ref, rowId: r.id, message: p.message });
    }
    // Issue #544: a keep_no_base row (no ancestor recoverable, so the nightly
    // merge couldn't check it against a Door43-side edit) gets its own check
    // label — it must not share "Adapted note — verify" (a different meaning:
    // a migrated/adapted note) or say anything was overwritten, since nothing
    // was. Checked BEFORE the generic review_kind fallback below.
    if (r.review_kind === "merge_no_base") {
      issues.push({
        check: "Unmerged Door43 edit — verify",
        bucket: "flag",
        ref: `${r.chapter}:${r.verse}`,
        rowId: r.id,
        message: r.review_reason ?? "No ancestor was recoverable to merge this row against Door43 — verify it.",
        dismissible: true,
        door43: reviewMasterSnapshot(r as unknown as Record<string, unknown>),
        ours: ownFields(r as unknown as Record<string, unknown>, TN_REVIEW_FIELDS),
        reviewKind: r.review_kind,
        reviewReason: r.review_reason,
      });
    } else if (r.review_kind) {
      // Workflow-only review flag for adapted/migrated notes (review_kind set).
      // Not a DCS check — surfaces the human-verify queue in the same chip.
      // Use chapter:verse for the ref (ref_raw can be a stale/adapted range, and
      // jump-to-note loads the chapter parsed from this ref).
      issues.push({
        check: reviewFlagTitle(r.review_kind, "Adapted note — verify"),
        bucket: "flag",
        ref: `${r.chapter}:${r.verse}`,
        rowId: r.id,
        message: r.review_reason ?? "Adapted from a parallel passage — verify the Hebrew quote and wording.",
        dismissible: true,
        door43: reviewMasterSnapshot(r as unknown as Record<string, unknown>),
        ours: ownFields(r as unknown as Record<string, unknown>, TN_REVIEW_FIELDS),
        reviewKind: r.review_kind,
        reviewReason: r.review_reason,
      });
    }
  }
  return issues;
}

// ── Quote resolution against the source verse (#763) ────────────────────────
//
// A tn `quote` must actually be findable in the UHB/UGNT verse it points at.
// Nothing checked this before, which is how 65 unresolvable quotes reached
// Door43 and sat there for two months: the nightly export renders whatever D1
// holds, and unfoldingWord's occurrence checker only sees them post-publish
// (`Occurrence 1 not found for "…"`).
//
// MATCHING RULES — every one of these is calibrated, not guessed. A matcher
// that is too strict buries the real defects in false positives: the first two
// drafts of this check reported 162 and then 6,387 failures across the corpus
// because they mishandled maqqef and then Hebrew paseq / Greek commas. The
// rules below yield 65, and independently reproduce all 10 errors unfoldingWord
// reported for ZEC.
//
//  * Parts split on `&` must each match a CONTIGUOUS run of source words, and
//    must appear in increasing order — that is what `&` means.
//  * Maqqef (U+05BE), paseq (U+05C0), sof pasuq (U+05C3) and ordinary
//    punctuation are separators EQUIVALENT TO A SPACE. en_tn routinely writes a
//    space where the UHB has a maqqef (ZEC 6:8 `אֶל אֶ֣רֶץ` vs UHB
//    `אֶל־אֶ֣רֶץ`); flagging that would be noise, not signal.
//  * Compare NFC-folded. The UHB stores combining marks in legacy
//    dagesh-before-vowel order while quotes are frequently NFC — visually
//    identical, byte-different (see canonizeHebrew.ts and hebrew.ts `nfc()`).
//  * Do NOT fold away U+2060 WORD JOINER. It is a real difference and is the
//    entire reason ZEC 4:10 fails: the quote is `הָאֶ֧בֶן הַבְּדִ֛יל` where the
//    UHB has `הָ⁠אֶ֧בֶן הַ⁠בְּדִ֛יל`. Restoring the two joiners makes it match,
//    so it gets its own message rather than a generic "not found".

// The gap markers a quote may use between discontiguous parts. MUST stay in
// step with GAP in web/src/lib/highlight.ts — the highlighter already accepts
// "…" and "..." alongside "&", and REV 18:7 `r208` uses "…" in prod. Splitting
// on "&" alone reported that working quote as unresolvable, and (worse) the
// "..." spelling came back `confident`, so --repair would have rewritten a
// correct quote.
export const QUOTE_GAP = /[&…]+|\.{3}/;

// Separators carrying no letter content. Word joiner is deliberately absent.
const QUOTE_SEPARATORS = /[־׀׃,.;··:!?"“”'’‘()[\]{}—–-]+/g;
const INVISIBLE_JOINERS = /[⁠‍﻿]/g;

/** NFC, punctuation → single space. Keeps invisible joiners significant. */
function quoteNorm(s: string): string {
  return s.normalize("NFC").replace(QUOTE_SEPARATORS, " ").replace(/\s+/g, " ").trim();
}

/** quoteNorm, plus invisible joiners removed — the LOOKUP fold only. */
function quoteBare(s: string): string {
  return quoteNorm(s).replace(INVISIBLE_JOINERS, "");
}

/**
 * NO folding at all — byte equality against the source `\w` surface.
 *
 * The DATA says this is what translationCore counts. Two worked examples, both
 * from the prod corpus, both declaring `1/1` on each member of a visually
 * identical pair:
 *   DAN 2:10  `כָּ⁠ל` (U+2060 between prefix and stem) and bare `כָּל`
 *   1CH 22:19 `הָֽ⁠אֱלֹהִ֔ים` twice, differing only in combining-mark ORDER
 * If tC folded either difference away it would have numbered them 1/2 and 2/2.
 * It did not, so each byte-distinct surface carries its own occurrence
 * sequence — and any fold here invents a second occurrence and flags a verse
 * with nothing wrong with it. A joiner-stripping fold produced 99 such flags;
 * an NFC fold kept the combining-mark half of them.
 *
 * Note this diverges from `sourceTextTotals` in web/src/lib/sourceOccurrences.ts,
 * which counts under `nfc()`. That function drives the REPAIR, and its folding
 * only ever makes it more conservative (a folded count > 1 falls outside its
 * appears-once rule, so it declines to touch the row). Worth reconciling, but
 * the flag a translator sees must not be a phantom.
 */
function alignFold(s: string): string {
  return s;
}

/** A source word plus the separator that FOLLOWS it in the source text. */
export interface SourceToken {
  text: string;
  /** " " or "־" (maqqef). Preserved so a rebuilt quote keeps the source's own
   *  joining — rebuilding everything space-joined turned `וְ⁠רַב־חֶ֔סֶד` into
   *  `וְ⁠רַב חֶ֔סֶד` in 37 repairs, which resolves fine but needlessly rewrites
   *  the conventional rendering translators read. */
  sep: string;
}

/** Words plus their following separators, in document order. */
function tokensOf(verseObjects: unknown[]): SourceToken[] {
  const out: SourceToken[] = [];
  const walk = (nodes: unknown[]): void => {
    for (const node of nodes) {
      if (!node || typeof node !== "object") continue;
      const o = node as Record<string, unknown>;
      if (o["type"] === "word" && o["tag"] === "w" && typeof o["text"] === "string") {
        out.push({ text: o["text"] as string, sep: " " });
      } else if (o["type"] === "text" && typeof o["text"] === "string") {
        // The separator lives in the text node BETWEEN two words.
        if (out.length && (o["text"] as string).includes("־")) out[out.length - 1].sep = "־";
      } else if (Array.isArray(o["children"])) {
        walk(o["children"] as unknown[]);
      }
    }
  };
  walk(verseObjects);
  return out;
}

/**
 * Source tokens for a verse key, in document order.
 *
 * A source verse that is itself a bridge (` 6-9` → verse=6, verse_end=9) is
 * registered under EVERY verse it covers, so a note anchored at verse 7 finds
 * the bridge that contains it instead of reading as "no source verse".
 */
export function sourceWordsByRef(sourceVerses: VerseRow[]): Map<string, SourceToken[]> {
  const out = new Map<string, SourceToken[]>();
  for (const v of sourceVerses) {
    const vo = verseObjectsOf(v);
    if (!vo.length) continue;
    const toks = tokensOf(vo);
    if (!toks.length) continue;
    const last = Math.max(v.verse, v.verse_end ?? v.verse);
    for (let n = v.verse; n <= last; n++) {
      const key = `${v.chapter}:${n}`;
      if (n === v.verse || !out.has(key)) out.set(key, toks);
    }
  }
  return out;
}

/**
 * Every verse a tn row covers, in order.
 *
 * The row stores only the START verse (`refParts` takes `vs.split("-")[0]`);
 * the real span lives in `ref_raw`. Two shapes occur and BOTH are live:
 *   `1:5-6`      a range  — ignoring it checked a two-verse quote against
 *                verse 5 alone, 185 false positives corpus-wide.
 *   `5:1,3,8,12` a list   — PSA 5:1 row `sbh4` really is this, and searching
 *                only verse 1 reported a correct quote as unresolvable.
 * A chapter-qualified piece (`1:5-1:6`, or a comma entry like `1:6,1:8`) is
 * accepted too, as long as it names THIS row's own chapter. When ANY piece
 * names a DIFFERENT chapter — a dash-range end (`1:6-2:1`) or a bare comma
 * entry (`1:6,2:1`) — the ref genuinely spans two chapters and no
 * same-chapter verse-number list can represent it faithfully — returning
 * `null` for the WHOLE call (not just the offending piece) rather than
 * silently degrading to the start verse, which previously let a
 * confident-looking repair be computed against a too-small word list.
 * Anything else unparseable still degrades to the single start verse rather
 * than guessing.
 */
function refVerseList(
  chapter: number,
  refRaw: string | null | undefined,
  fallback: number,
): number[] | null {
  // Everything after the FIRST colon. `split(":")[1]` truncates a
  // chapter-qualified end: "1:5-1:6" would yield "5-1" and lose the 6.
  const raw = refRaw ?? "";
  const colon = raw.indexOf(":");
  // The ref's OWN leading chapter (before the first colon) must match this
  // row's chapter. A torn row (chapter=1 but ref_raw="2:6") would otherwise
  // have its "2:" silently sliced off below and be searched as 1:6 — a
  // confident repair against the WRONG chapter, the same #769 failure the
  // per-piece guard below catches for later pieces. parseInt tolerates a
  // verse-only ref (no colon → colon<0, skipped) and junk (NaN → not finite
  // → degrade rather than bail).
  if (colon > 0) {
    const leadChapter = parseInt(raw.slice(0, colon), 10);
    if (Number.isFinite(leadChapter) && leadChapter !== chapter) return null;
  }
  const vs = colon < 0 ? "" : raw.slice(colon + 1);
  if (!vs) return [fallback];
  const out: number[] = [];
  for (const piece of vs.split(",")) {
    const [rawStart, rawEnd] = piece.split("-");
    // Either half of a piece may itself be chapter-qualified — not just a
    // dash-range end ("1:5-1:6"/"1:6-2:1"), but also a bare COMMA entry with
    // no dash at all ("1:6,2:1": the second piece is "2:1" with rawEnd
    // undefined, so rawStart alone carries the qualifier). Check every part
    // that has a colon against this row's own chapter; a DIFFERENT chapter
    // means a same-chapter verse-number list cannot represent this span at
    // all, so bail on the WHOLE ref rather than parse a wrong number out of
    // it (the old bug: `"2:1".split(":").pop()` silently yielded `1`).
    for (const part of rawEnd === undefined ? [rawStart] : [rawStart, rawEnd]) {
      if (part && part.split(":").length > 1) {
        const partChapter = parseInt(part.split(":")[0], 10);
        if (Number.isFinite(partChapter) && partChapter !== chapter) return null;
      }
    }
    const start = parseInt((rawStart ?? "").split(":").pop() ?? "", 10);
    if (!Number.isFinite(start)) continue;
    const end = rawEnd === undefined ? start : parseInt(rawEnd.split(":").pop() ?? "", 10);
    if (!Number.isFinite(end) || end < start || end - start > 200) { out.push(start); continue; }
    for (let n = start; n <= end; n++) out.push(n);
  }
  if (!out.length) return [fallback];
  if (!out.includes(fallback)) out.unshift(fallback);
  return [...new Set(out)].sort((a, b) => a - b);
}

/**
 * Source tokens for a tn row, concatenated across every verse it covers.
 *
 * A bridged source verse is registered under each verse of its span, so a
 * ranged ref that lands inside one bridge would otherwise concatenate the same
 * token array once per covered verse — tripling a 3-word verse and making every
 * surface look repeated. Identity de-duplication keeps one copy.
 */
export function wordsForRow(
  byRef: Map<string, SourceToken[]>,
  chapter: number,
  verse: number,
  refRaw: string | null | undefined,
): SourceToken[] {
  const verses = refVerseList(chapter, refRaw, verse);
  // A ref that genuinely spans a different chapter (`1:6-2:1`) cannot be
  // faithfully represented as verse numbers within THIS chapter — bail rather
  // than search a truncated span and risk a confident-looking false match.
  if (verses === null) return [];
  if (verses.length === 1) return byRef.get(`${chapter}:${verses[0]}`) ?? [];
  const out: SourceToken[] = [];
  const seen = new Set<SourceToken[]>();
  for (const n of verses) {
    const w = byRef.get(`${chapter}:${n}`);
    // A gap in the middle of the span means we cannot faithfully reconstruct
    // it — bail rather than flag against a hole.
    if (!w) return [];
    if (seen.has(w)) continue;
    seen.add(w);
    out.push(...w);
  }
  return out;
}

export type QuoteFailureKind = "joiners" | "order" | "duplicate" | "gap" | "absent";

export type QuoteVerdict =
  | { ok: true }
  | {
      ok: false;
      kind: QuoteFailureKind;
      detail: string;
      /** Quote rebuilt in source order. Empty when nothing can be proposed. */
      suggestion: string;
      /**
       * False when a quote word could only be matched by RE-USING a source
       * position already claimed by an earlier word — the mapping is then a
       * guess, and `suggestion` may silently drop a word. 2KI 16:17 is the
       * worked example: the source reads `…אֶת הַ⁠מִּסְגְּרוֹת… ו⁠את הַ⁠כִּיֹּר…`,
       * and the quote spells BOTH object markers `ו⁠את`. The first is a drifted
       * spelling of `אֶת` at position 4, but it matches only position 9, so the
       * pair looks like a duplicate and de-duplicating deletes a real word.
       *
       * In practice this is false for EVERY duplicate, including ones we
       * understand (ZEC 8:1, where the ULT's "And" and "came" both align to
       * וַיְהִי). Nothing in the data separates "the English repeated it" from
       * "this is a misspelling of the word next door", and guessing wrong
       * deletes scripture text — so all 10 corpus-wide duplicates go to a
       * human with the proposal printed. Callers that WRITE must repair only
       * when this is true.
       */
      confident: boolean;
    };

// Resolve one quote against a verse's source words. Returns the FIRST reason it
// fails, chosen to be actionable rather than merely true.
//
// Exported so scripts/scan-tn-quotes.mjs repairs with the SAME rules the lint
// flags by. Two implementations would drift, and the repair would then "fix"
// rows into a shape the lint still rejects.
export function resolveTnQuote(
  quote: string,
  source: ReadonlyArray<string | SourceToken>,
): QuoteVerdict {
  const tokens: SourceToken[] = source.map((w) =>
    typeof w === "string" ? { text: w, sep: " " } : w,
  );
  const words = tokens.map((t) => t.text);
  const hay = ` ${words.map(quoteNorm).join(" ")} `;
  const parts = quote.split(QUOTE_GAP).map((p) => p.trim()).filter(Boolean);

  let cursor = 0;
  let contiguousOk = true;
  for (const part of parts) {
    const needle = ` ${quoteNorm(part)} `;
    const at = hay.indexOf(needle, cursor);
    if (at < 0) { contiguousOk = false; break; }
    cursor = at + needle.length - 1;
  }
  if (contiguousOk) return { ok: true };

  // Failed. Work out WHY by locating each quote word in the verse.
  const bareWords = words.map(quoteBare);
  const qWords = parts.flatMap((p) => quoteNorm(p).split(" ")).filter(Boolean);
  const positions: number[] = [];
  const used = new Set<number>();
  const missing: string[] = [];
  let joinerDrift = false;
  let reusedPosition = false;
  for (const qw of qWords) {
    let pos = bareWords.findIndex((w, i) => !used.has(i) && w === quoteBare(qw));
    if (pos < 0) {
      pos = bareWords.indexOf(quoteBare(qw));
      if (pos >= 0) reusedPosition = true;
    }
    if (pos < 0) { missing.push(qw); continue; }
    used.add(pos);
    positions.push(pos);
    if (quoteNorm(words[pos]) !== qw) joinerDrift = true;
  }

  if (missing.length)
    return {
      ok: false, kind: "absent", suggestion: "", confident: false,
      detail: `not in the verse: ${missing.join(", ")}`,
    };

  const sorted = [...positions].sort((a, b) => a - b);
  const duplicated = new Set(positions).size !== positions.length;
  const misordered = positions.some((p, i) => p !== sorted[i]);

  // Every word present, correct order, no repeats — so the quote is a set of
  // DISCONTIGUOUS spans written as one part. It needs a ` & ` at each gap.
  const suggestion = suggestQuote(positions, tokens);
  // A surface that occurs MORE often in the verse than in the quote means we
  // had to CHOOSE which physical token the quote meant, and the greedy
  // first-unused pick can be wrong in a way no self-check catches. EZK 40:6 is
  // the worked example: the verse has סַ֣ף at positions 12 and 18, the quote
  // uses it once, and picking 12 orphans it away from its neighbours and
  // invents an ` & ` split — where reading it as 18 makes the whole quote one
  // contiguous run. Both "resolve" and both use the same words, so only this
  // check separates them. Ambiguous assignment → a human decides.
  let ambiguousSurface = false;
  const quoteCounts = new Map<string, number>();
  for (const qw of qWords) quoteCounts.set(quoteBare(qw), (quoteCounts.get(quoteBare(qw)) ?? 0) + 1);
  for (const [surface, inQuote] of quoteCounts) {
    let inVerse = 0;
    for (const w of bareWords) if (w === surface) inVerse++;
    if (inVerse > 1 && inVerse > inQuote) { ambiguousSurface = true; break; }
  }

  const confident = !reusedPosition && !ambiguousSurface;
  if (duplicated)
    return { ok: false, kind: "duplicate", suggestion, confident, detail: `a source word is quoted twice; expected: ${suggestion}` };
  if (misordered)
    return { ok: false, kind: "order", suggestion, confident, detail: `words are not in source order; expected: ${suggestion}` };
  if (joinerDrift)
    return { ok: false, kind: "joiners", suggestion, confident, detail: `differs from the source only by invisible word joiners; expected: ${suggestion}` };
  return { ok: false, kind: "gap", suggestion, confident, detail: `discontiguous — separate the parts with " & ": ${suggestion}` };
}

// Rebuild the quote the way quoteBuilder.ts would: unique positions, document
// order, consecutive runs joined by a space, gaps by " & ".
function suggestQuote(positions: number[], tokens: SourceToken[]): string {
  const uniq = [...new Set(positions)].sort((a, b) => a - b);
  if (!uniq.length) return "";
  const runs: number[][] = [];
  let run = [uniq[0]];
  for (let i = 1; i < uniq.length; i++) {
    if (uniq[i] === uniq[i - 1] + 1) run.push(uniq[i]);
    else { runs.push(run); run = [uniq[i]]; }
  }
  runs.push(run);
  // Inside a run, rejoin with the separator the SOURCE uses between those two
  // words (space or maqqef); between runs, the gap marker.
  return runs
    .map((r) => r.map((p, i) => (i === r.length - 1 ? tokens[p].text : tokens[p].text + tokens[p].sep)).join(""))
    .join(" & ");
}

const QUOTE_MESSAGES: Record<QuoteFailureKind, LintCheckName> = {
  joiners: "Quote is missing word joiners present in the source",
  order: "Quote words are not in source order",
  duplicate: "Quote repeats a source word",
  gap: "Quote parts are discontiguous but not separated by &",
  absent: "Quote does not appear in the source verse",
};

/**
 * Flag tn rows whose quote cannot be resolved against the UHB/UGNT verse.
 * `sourceVerses` are the `verses` rows for bible_version UHB (OT) or UGNT (NT).
 * Rows whose verse is missing from `sourceVerses` are SKIPPED, not flagged —
 * absence of a source verse is a different problem and would drown this one.
 */
export function lintTnQuotes(
  rows: TnRow[],
  source: VerseRow[] | Map<string, SourceToken[]>,
): LintIssue[] {
  const byRef = source instanceof Map ? source : sourceWordsByRef(source);
  const issues: LintIssue[] = [];
  for (const r of rows) {
    const quote = r.quote?.trim();
    if (!quote || quote === "*") continue;
    // English support text typed into the quote field is a separate check.
    if (!/[֐-׿Ͱ-Ͽἀ-῿]/.test(quote)) continue;
    const tokens = wordsForRow(byRef, r.chapter, r.verse, r.ref_raw);
    if (!tokens.length) continue;
    const verdict = resolveTnQuote(quote, tokens);
    if (verdict.ok) continue;
    issues.push({
      check: QUOTE_MESSAGES[verdict.kind],
      bucket: "flag",
      ref: `${r.chapter}:${r.verse}`,
      rowId: r.id,
      message: `Quote does not resolve against the source verse — ${verdict.detail}.`,
    });
  }
  return issues;
}

// ── Alignment occurrence invariant (#764) ───────────────────────────────────
//
// For each distinct `x-content` in a verse, `x-occurrences` must equal how many
// times that exact source word occurs in the source verse, and every
// `x-occurrence` must fall in 1..N. Two real defect shapes violate it:
//
//   ULT ZEC 8:1 — `וַ⁠יְהִ֛י` carries occ=1/1 AND occ=2/1. The English needs
//   both "And" and "came", so the aligner invented a second occurrence of a
//   word the UHB has once. That is the upstream cause of the duplicated tn
//   quotes this file's quote lint reports.
//
//   UST ZEC 1:16 — `יְהוָ֗ה` declares x-occurrences=2, but that exact string
//   occurs once; the verse's other Yahweh is spelled with a different accent.
//   UST counts accent-insensitively where the UHB and ULT do not, so a TWL row
//   asking for occurrence 1 misses and reads as "nothing is aligned to it".
//
// Repeated milestones for ONE occurrence are legitimate (discontinuous
// alignment — canonizeHebrew.ts handles them), so this counts DISTINCT
// occurrence values, never milestone instances.
export function lintAlignmentOccurrences(
  verses: VerseRow[],
  source: VerseRow[] | Map<string, SourceToken[]>,
): LintIssue[] {
  const byRef = source instanceof Map ? source : sourceWordsByRef(source);
  const issues: LintIssue[] = [];
  for (const v of verses) {
    const vo = verseObjectsOf(v);
    if (!vo.length) continue;
    // A bridged TARGET verse (` 14-15`) spans several source verses. Counting
    // its milestones against only the first one reports a word that legitimately
    // appears once per verse as over-declared. The source side already handles
    // bridges; this is the matching target-side span.
    const toks = wordsForRow(byRef, v.chapter, v.verse, `${v.chapter}:${v.verse}${
      v.verse_end && v.verse_end > v.verse ? `-${v.verse_end}` : ""
    }`);
    if (!toks.length) continue;
    const counts = new Map<string, number>();
    for (const t of toks) counts.set(alignFold(t.text), (counts.get(alignFold(t.text)) ?? 0) + 1);
    // Inside a target bridge, tCore-aligned published UST (DEU, MAT) counts
    // occurrences per SOURCE verse, so אֶת once in 2CH 9:11 and once in 9:12 is
    // aligned 1/1 twice (#1396). bible-editor's own 2CH data also holds the
    // span convention (1/2, 2/2). A milestone with tCore's x-ref ("9:12") says
    // which source verse it came from and is checked against that verse alone
    // (#1401). One without it (or whose x-ref names no bridged verse holding
    // the word) cannot say, so it passes on any declared total that equals the
    // span count or the count in one bridged source verse, and each occurrence
    // is checked against its own declared total. Null unless the target bridge
    // covers two or more separate source verses; that path is unchanged.
    let perVerse: Map<string, number>[] | null = null;
    const perVerseByRef = new Map<string, Map<string, number>>();
    if (v.verse_end && v.verse_end > v.verse) {
      const seen = new Set<SourceToken[]>();
      const maps: Map<string, number>[] = [];
      for (let n = v.verse; n <= v.verse_end; n++) {
        const w = byRef.get(`${v.chapter}:${n}`);
        if (!w || seen.has(w)) continue;
        seen.add(w);
        const m = new Map<string, number>();
        for (const t of w) m.set(alignFold(t.text), (m.get(alignFold(t.text)) ?? 0) + 1);
        maps.push(m);
        perVerseByRef.set(`${v.chapter}:${n}`, m);
      }
      if (maps.length > 1) perVerse = maps;
    }

    // content → { declared totals seen, occurrence indices seen, per-milestone [occ, total, x-ref] }
    const groups = new Map<string, { totals: Set<number>; occs: Set<number>; pairs: [number, number, string | null][] }>();
    const walk = (nodes: unknown[]): void => {
      for (const node of nodes) {
        if (!node || typeof node !== "object") continue;
        const o = node as Record<string, unknown>;
        if (isZalnMilestone(o)) {
          const content = typeof o["content"] === "string" ? (o["content"] as string) : null;
          if (content) {
            // Key by the counting fold, not the raw bytes: two milestones whose
            // content differs only in NFC form would otherwise form separate
            // groups and each be compared against the merged count.
            const key = alignFold(content);
            const g = groups.get(key) ?? { totals: new Set<number>(), occs: new Set<number>(), pairs: [] };
            const occ = Number(o["occurrence"]);
            const tot = Number(o["occurrences"]);
            if (Number.isFinite(occ)) g.occs.add(occ);
            g.pairs.push([occ, tot, typeof o["ref"] === "string" ? (o["ref"] as string) : null]);
            // A milestone with NO x-occurrences is UNKNOWN, not wrong. Reporting
            // it as "x-occurrences=?" turns missing metadata into a defect the
            // translator cannot act on — the same reasoning zalnLintKey applies
            // to a missing x-occurrence.
            if (Number.isFinite(tot)) g.totals.add(tot);
            groups.set(key, g);
          }
        }
        if (Array.isArray(o["children"])) walk(o["children"] as unknown[]);
      }
    };
    walk(vo);

    for (const [content, g] of groups) {
      const actual = counts.get(alignFold(content)) ?? 0;
      // x-content not in the source verse at all is a different defect; the
      // quote/canonize paths own that one.
      if (!actual) continue;
      const totals = [...g.totals];
      // No milestone in this group declared x-occurrences at all — unknown, not
      // wrong. Reporting "x-occurrences=?" turns missing metadata into a defect
      // a translator cannot act on.
      if (!totals.length) continue;
      if (perVerse) {
        // x-ref'd milestones whose verse is in this bridge and holds the word:
        // checked against that verse's own count (#1401).
        const fold = alignFold(content);
        const ownVerse = new Map<string, { n: number; totals: Set<number>; occs: Set<number> }>();
        const loose: [number, number][] = [];
        for (const [o, t, r] of g.pairs) {
          const n = r ? perVerseByRef.get(r)?.get(fold) : undefined;
          if (!r || !n) { loose.push([o, t]); continue; }
          const e = ownVerse.get(r) ?? { n, totals: new Set<number>(), occs: new Set<number>() };
          if (Number.isFinite(t)) e.totals.add(t);
          if (Number.isFinite(o)) e.occs.add(o);
          ownVerse.set(r, e);
        }
        for (const [r, e] of ownVerse) {
          const wrongOwn = [...e.totals].filter((t) => t !== e.n).sort((a, b) => a - b);
          if (wrongOwn.length) {
            issues.push({
              check: "Alignment declares the wrong occurrence count",
              bucket: "flag",
              ref: `${v.chapter}:${v.verse}`,
              message: `${v.bible_version} aligns "${content}" from ${r} with x-occurrences=${wrongOwn.join("/")}, but source verse ${r} contains it ${e.n} time(s).`,
            });
            continue;
          }
          const badOwn = [...e.occs].filter((o) => o < 1 || o > e.n).sort((a, b) => a - b);
          if (badOwn.length) {
            issues.push({
              check: "Alignment occurrence out of range",
              bucket: "flag",
              ref: `${v.chapter}:${v.verse}`,
              message: `${v.bible_version} aligns "${content}" from ${r} at x-occurrence ${badOwn.join(", ")}, but source verse ${r} contains it only ${e.n} time(s).`,
            });
          }
        }
        // Milestones without a usable x-ref: either convention.
        const looseTotals = [...new Set(loose.map(([, t]) => t).filter((t) => Number.isFinite(t)))];
        if (!looseTotals.length) continue;
        const single = new Set<number>();
        for (const m of perVerse) {
          const n = m.get(fold);
          if (n) single.add(n);
        }
        const wrong = looseTotals.filter((t) => t !== actual && !single.has(t));
        if (wrong.length) {
          issues.push({
            check: "Alignment declares the wrong occurrence count",
            bucket: "flag",
            ref: `${v.chapter}:${v.verse}`,
            message: `${v.bible_version} aligns "${content}" with x-occurrences=${looseTotals.join("/")}, but the bridged source verses contain it ${actual} time(s) in all and ${[...single].sort((a, b) => a - b).join(" or ")} time(s) in any one verse.`,
          });
          continue;
        }
        // Each occurrence against its own milestone's total; a milestone with
        // no total falls back to the span count.
        const bad = [...new Set(loose
          .filter(([o, t]) => Number.isFinite(o) && (o < 1 || o > (Number.isFinite(t) ? t : actual)))
          .map(([o]) => o))].sort((a, b) => a - b);
        if (bad.length) {
          issues.push({
            check: "Alignment occurrence out of range",
            bucket: "flag",
            ref: `${v.chapter}:${v.verse}`,
            message: `${v.bible_version} aligns "${content}" at x-occurrence ${bad.join(", ")}, beyond the x-occurrences its milestone declares.`,
          });
        }
        continue;
      }
      if (totals.length !== 1 || totals[0] !== actual) {
        issues.push({
          check: "Alignment declares the wrong occurrence count",
          bucket: "flag",
          ref: `${v.chapter}:${v.verse}`,
          message: `${v.bible_version} aligns "${content}" with x-occurrences=${totals.join("/") || "?"}, but the source verse contains it ${actual} time(s).`,
        });
        continue;
      }
      const bad = [...g.occs].filter((o) => o < 1 || o > actual).sort((a, b) => a - b);
      if (bad.length) {
        issues.push({
          check: "Alignment occurrence out of range",
          bucket: "flag",
          ref: `${v.chapter}:${v.verse}`,
          message: `${v.bible_version} aligns "${content}" at x-occurrence ${bad.join(", ")}, but the source verse contains it only ${actual} time(s).`,
        });
      }
    }
  }
  return issues;
}

// tq rows: both question and response are REQUIRED. As with the tn note above,
// DCS's `validate_tq_files.py` reports a blank one at severity="warning", so it
// publishes rather than blocks — this lint is the only thing that flags it. (tq
// has no other flag/escalate DCS check the export can't auto-fix, so this is the
// whole tq lint today.)
export function lintTqRows(rows: TqRow[]): LintIssue[] {
  const issues: LintIssue[] = [];
  for (const r of rows) {
    const ref = `${r.chapter}:${r.verse}`;
    if (isBlankRequired(r.question)) {
      issues.push({ check: "Empty question", bucket: "flag", ref, rowId: r.id, message: "Empty question — DCS only warns, so this row publishes blank on the next export. Add a question or delete the row." });
    }
    if (isBlankRequired(r.response)) {
      issues.push({ check: "Empty response", bucket: "flag", ref, rowId: r.id, message: "Empty response — DCS only warns, so this row publishes blank on the next export. Add a response or delete the row." });
    }
    // Issue #1342: see lintTnRows' matching check.
    const quoteProblem = tnTqQuoteProblem("Quote", r.quote);
    if (quoteProblem) {
      issues.push({ check: "Straight quote in Quote", bucket: "flag", ref, rowId: r.id, message: quoteProblem });
    }
    for (const field of [r.question, r.response]) {
      for (const p of textFieldProblems(field ?? "")) {
        issues.push({ check: p.check, bucket: "flag", ref, rowId: r.id, message: p.message });
      }
    }
    // Issue #544: see lintTnRows' matching branch — a keep_no_base row must not
    // reuse "Merged Door43 edit — verify" (that label promises a merge landed;
    // here nothing did) and must not say anything was overwritten.
    if (r.review_kind === "merge_no_base") {
      issues.push({
        check: "Unmerged Door43 edit — verify",
        bucket: "flag",
        ref,
        rowId: r.id,
        message: r.review_reason ?? "No ancestor was recoverable to merge this row against Door43 — verify it.",
        dismissible: true,
        door43: reviewMasterSnapshot(r as unknown as Record<string, unknown>),
        ours: ownFields(r as unknown as Record<string, unknown>, TQ_REVIEW_FIELDS),
        reviewKind: r.review_kind,
        reviewReason: r.review_reason,
      });
    } else if (r.review_kind) {
      // Workflow-only review flag (mirror lintTnRows): set when the nightly
      // Door43->D1 three-way merge adopted a maintainer's edit that conflicted
      // with an app-side edit (tsvMerge.ts). Surfaces in the cleanup chip; the
      // overwritten value is recoverable from row history.
      issues.push({
        check: reviewFlagTitle(r.review_kind, "Merged Door43 edit — verify"),
        bucket: "flag",
        ref,
        rowId: r.id,
        message: r.review_reason ?? "A Door43 edit was merged over your change — verify it.",
        dismissible: true,
        door43: reviewMasterSnapshot(r as unknown as Record<string, unknown>),
        ours: ownFields(r as unknown as Record<string, unknown>, TQ_REVIEW_FIELDS),
        reviewKind: r.review_kind,
        reviewReason: r.review_reason,
      });
    }
  }
  return issues;
}

// twl rows: both OrigWords (orig_words) and TWLink (tw_link) are REQUIRED. Same
// severity story as tn/tq — `validate_twl_files.py` warns on a blank OrigWords
// or TWLink and exits 0, so a blank TWLink publishes as an unresolvable link.
export function lintTwlRows(rows: TwlRow[]): LintIssue[] {
  const issues: LintIssue[] = [];
  for (const r of rows) {
    const ref = `${r.chapter}:${r.verse}`;
    if (isBlankRequired(r.orig_words)) {
      issues.push({ check: "Empty OrigWords", bucket: "flag", ref, rowId: r.id, message: "Empty OrigWords — DCS only warns, so this row publishes blank on the next export. Add the original-language word(s) or delete the row." });
    }
    // Issue #1336: a straight quote is an error-severity check in Door43, and
    // the export writes OrigWords as stored, so it holds the book's TWL export.
    const quoteProblem = origWordsQuoteProblem(r.orig_words);
    if (quoteProblem) {
      issues.push({ check: "Straight quote in OrigWords", bucket: "flag", ref, rowId: r.id, message: quoteProblem });
    }
    // Issue #1316: only null and exactly "" are blank here, matching Door43's
    // `if not twlink`. Whitespace-only fails TWLINK_RE there (a hard error), so
    // it is reported as Malformed below, not as Empty.
    if (r.tw_link == null || r.tw_link === "") {
      issues.push({ check: "Empty TWLink", bucket: "flag", ref, rowId: r.id, message: "Empty TWLink — DCS only warns, so this row publishes with no link on the next export. Add a translationWords link or delete the row." });
    } else if (isMalformedTwLink(r.tw_link)) {
      // Issue #1316: unlike a blank link, a malformed one is a HARD error in
      // validate_twl_files.py, so it blocks the book's whole TWL export.
      issues.push({ check: "Malformed TWLink", bucket: "flag", ref, rowId: r.id, message: `TWLink "${r.tw_link}" is not a valid link, and Door43 will refuse this book's word links until it is fixed. ${malformedTwLinkHint(r.tw_link)}` });
    }
    // Issue #544: see lintTnRows' matching branch.
    if (r.review_kind === "merge_no_base") {
      issues.push({
        check: "Unmerged Door43 edit — verify",
        bucket: "flag",
        ref,
        rowId: r.id,
        message: r.review_reason ?? "No ancestor was recoverable to merge this row against Door43 — verify it.",
        dismissible: true,
        door43: reviewMasterSnapshot(r as unknown as Record<string, unknown>),
        ours: ownFields(r as unknown as Record<string, unknown>, TWL_REVIEW_FIELDS),
        reviewKind: r.review_kind,
        reviewReason: r.review_reason,
      });
    } else if (r.review_kind) {
      // Workflow-only review flag (mirror lintTnRows) — a merged Door43 edit that
      // conflicted with an app-side edit (tsvMerge.ts).
      issues.push({
        check: reviewFlagTitle(r.review_kind, "Merged Door43 edit — verify"),
        bucket: "flag",
        ref,
        rowId: r.id,
        message: r.review_reason ?? "A Door43 edit was merged over your change — verify it.",
        dismissible: true,
        door43: reviewMasterSnapshot(r as unknown as Record<string, unknown>),
        ours: ownFields(r as unknown as Record<string, unknown>, TWL_REVIEW_FIELDS),
        reviewKind: r.review_kind,
        reviewReason: r.review_reason,
      });
    }
  }
  return issues;
}

// Count UNCLOSED footnotes in a verse's parsed nodes. usfm-js represents a
// whole footnote as ONE node `{ tag: "f", ... }`: a balanced `\f … \f*` carries
// a non-empty `endTag` ("f*"), an unclosed footnote has `endTag` "" / missing
// (its inner markers live in `content`, NOT as `\f*` text — so counting `\f*` in
// text would never see the close and would flag every normal footnote). Only a
// footnote node without an endTag is an integrity problem.
function footnoteDelta(nodes: unknown[]): number {
  let delta = 0;
  const walk = (list: unknown[]): void => {
    for (const node of list) {
      if (!node || typeof node !== "object") continue;
      const o = node as Record<string, unknown>;
      if (o["tag"] === "f") {
        const endTag = typeof o["endTag"] === "string" ? (o["endTag"] as string) : "";
        if (!endTag) delta += 1; // open footnote with no matching \f*
      }
      const children = o["children"];
      if (Array.isArray(children)) walk(children);
    }
  };
  walk(nodes);
  return delta;
}

// True when any `\zaln-s` in the verse carries an x-content that spans a
// CROSS-WORD joiner — maqqef (U+05BE), minus (U+2212), or a hyphen/dash. That
// glues two original-language words into one source token (carrying only the
// first word's, often wrong, strong), which strands the joined word in the
// aligner — the AI-aligner defect seen in Amos UST. The web aligner re-anchors
// it off the UHB on open, but the stored data can't self-heal until it is
// touched/back-filled, so we flag it for a human. Excludes the zero-width
// joiners (U+2060/U+200D) that legitimately sit INSIDE one UHB word.
function contentHasGlueJoiner(s: string): boolean {
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? -1;
    if (cp === 0x05be || cp === 0x002d || (cp >= 0x2010 && cp <= 0x2015) || cp === 0x2212) return true;
  }
  return false;
}
function hasGluedMilestone(nodes: unknown[]): boolean {
  const walk = (list: unknown[]): boolean => {
    for (const node of list) {
      if (!node || typeof node !== "object") continue;
      const o = node as Record<string, unknown>;
      if (
        o["type"] === "milestone" && o["tag"] === "zaln" &&
        typeof o["content"] === "string" && contentHasGlueJoiner(o["content"] as string)
      ) {
        return true;
      }
      const children = o["children"];
      if (Array.isArray(children) && walk(children)) return true;
    }
    return false;
  };
  return walk(nodes);
}

// True when the verse's alignment data has one physical source token claimed by
// two or more DISTINCT top-level chains — a data defect that renders as
// "doubled" Hebrew in the aligner (see web/src/lib/alignment.ts
// findReusedSourcePositions and the ZEC 14:8 UST case it documents: a compound
// milestone chain wraps בַּקַּיִץ+וּבָחֹרֶף as "throughout the whole year" AND two
// separate single-word chains wrap the same two tokens again as "in the hot
// season" / "and in the cold season"). Lint has no UHB/UGNT rows, so identity is
// keyed on `nfc(x-content)|x-occurrence` rather than resolved source position —
// each TOP-LEVEL `\zaln-s` is a "chain": itself plus every zaln nested inside it,
// in document order (mirrors how hasGluedMilestone/dropDuplicateSourceMilestones
// treat nested zalns as belonging to their outer chain). A key that appears in
// two chains sharing the SAME full chain key (the joined key sequence) is the
// legitimate one-token-to-N-target-runs split (JER 28:1) — not flagged, since
// that is exactly what the aligner panel's mergeSamePositionGroups fuses into
// one card. Only a key shared across chains with DIFFERING full chain keys is a
// real defect. Scope: this is the ACROSS-chain defect only. A single chain that
// wraps the same token twice (the JER 31:33 shape) dedupes to one key here and
// is not reported — detectDoubledSourceMilestones in web/src/lib/alignment.ts
// owns that one.
//
// This check DISAGREES with the aligner's marker in BOTH directions. Measured
// against the whole of prod D1 — 37 books, 51,848 ULT/UST verses with a source
// verse, via scripts/scan-reused-token-visibility.mjs, before and after the
// chain-signature fix below:
//
//              flagged  both  lint-only  marker-only
//   before        58     20      18          20
//   after         50     19      10          21
//
// The lint-only column is this check's false positives. All of them trace to
// identity here being keyed on RAW x-occurrence while findReusedSourceWordIds
// runs after parseAlignment has reformed occurrences against the real UHB/UGNT.
// The CHAIN SIGNATURE fix closes 8 (JER 33:7, 33:11, 35:3, 35:11, 37:9, 37:10,
// MAT 9:20, ZEC 11:11) — two chains over the SAME tokens used to differ only in
// a raw x-occurrence the reform normalizes away (JER 33:7 writes וַהֲשִׁבֹתִי as
// occurrence 1 in one chain and 2 in the other, of a token the UHB contains
// once). The signature now strips the occurrence suffix before comparing chains,
// so that legitimate one-token-to-two-target-runs split no longer looks like two
// distinct chains.
//
// TRUST THE NUMBERS ABOVE, NOT EARLIER ONES. An earlier revision of this comment
// claimed 63 flagged / 12 lint-only / 4 remaining. Those came from a census
// script that paired verse-BRIDGE target rows (`\v 6-9`) with only their FIRST
// source verse, so the marker ran against a truncated source and spuriously
// "flagged" six verses that are in fact lint-only (1CH 8:8, 1CH 8:12, ACT 1:24,
// JOS 14:3, LEV 24:10, MAT 7:13). The script now pairs the full range via the
// app's own concatSourceRange. Any future figure quoted here must come from that
// fixed script.
//
// UPDATE (#421): the 10 that were DELIBERATELY still flagged — 1CH 8:8,
// 1CH 8:12, 1CH 22:19, ACT 1:24, JOS 14:3, LEV 24:10, MAT 7:13, PSA 71:9,
// REV 4:9 (each stamping two genuinely distinct source tokens with the same
// x-occurrence) plus HAB 1:3 (reversed nesting, below) — are now down to at
// most HAB 1:3. This check now runs the real occurrence reform whenever a
// caller supplies `sourceVerses`/a source map (see resolveChainPositions,
// mirroring web/src/lib/alignment.ts's renumberSourceOccurrences), so a
// resolved key is a real, verse-unique position rather than a raw, possibly
// stale x-occurrence — closing all 9 of the "distinct tokens, same raw
// occurrence" false positives. HAB 1:3 is untouched by design: reform only
// replaces the OCCURRENCE component of a key, and its two chains carry
// different x-content in reversed order, so their (order-sensitive) chain
// signatures still genuinely differ — see the HAB 1:3 note below. Without a
// source (older callers, or a verse with no resolvable UHB/UGNT row) this
// check is exactly as it was: raw (content|occurrence) identity only.
// scan-reused-token-visibility.mjs --remote against prod is how the
// corpus-wide lintOnly/uiOnly figures above get re-measured; not run from
// this cloud session (no prod D1 access) — the last confirmed figures were
// lintOnly=11, uiOnly=26, flaggedButUnrendered=0 (issue #421, 2026-08-16).
//
// A source-token-count suppression (count real source `\w` tokens per NFC
// content, suppress when the source holds at least as many as there are chains
// claiming it) was tried and REVERTED, because it silenced lint on verses the
// marker still flags as real: 1CH 6:78 UST is a genuine defect it would
// suppress (source has וְאֶת three times, the target stamps FOUR milestones,
// marker flags 4 words), while LEV 24:10 UST — the other verse originally
// cited — was NOT a real defect (marker flags 0; it was one of the false
// positives the reform above now closes). The two regression tests below
// (LEV 24:10 / 1CH 6:78 shapes) still pin the pre-reform (no source supplied)
// behaviour for both shapes; separate reform-aware tests confirm the reform
// closes LEV 24:10 while 1CH 6:78 stays flagged.
// The occurrence-insensitive signature has a KNOWN HOLE, and it is accepted
// deliberately, as a CLASS: any two chains whose unique-key lists agree on
// content sequence but differ in one or more occurrence numbers now sign
// identically, so a token they share is not reported. Instances of the class:
//   - `[A|1, B|1]` + `[A|1, B|2]` both sign as "A,B" (the original case below).
//   - `[A|1, A|2]` + `[A|2, A|3]` both sign as "A,A" (share the A|2 token).
//   (`[A|1, A|2]` + `[A|2, A|1]`, same-content reversal, also signs "A,A" but
//   is NO LONGER in the hole: a separate permutation check in
//   hasReusedSourceToken flags it, #1225.)
//   - `[A|1, B|1, C|1]` + `[A|1, B|2, C|1]` both sign as "A,B,C" (the differing
//     occurrence sits in the middle, not at an edge).
// That shape is STRUCTURALLY IDENTICAL to the JER 33:7 split this fix
// exists to stop flagging — chains differing only in one token's occurrence,
// with the shared tokens being the ones at issue. What separates "one alignment
// written twice" from "two alignments both claiming A" is solely whether the
// source contains the differing word once or twice, which is exactly the
// judgement this check cannot make without running the reform. So the choice is
// only WHICH WAY to be wrong, and it was made on measurement: keeping the old
// behaviour costs 8 false positives, this one costs 1 verse. Corpus-wide,
// exactly 9 verses lost their flag here — 8 with the marker clean (real false
// positives) and ONE, JER 37:5 UST, where the marker still flags and renders
// the defect in red. Do not "close" this hole by restoring the full-key
// signature without re-measuring both directions.
//   - HAB 1:3 — NOT an occurrence artefact at all, and NOT an instance of the
//     class above: the two chains carry the SAME keys but with DIFFERENT
//     x-content (אָוֶן vs וְעָמָל) in REVERSED nesting order, so their signatures
//     genuinely differ and this check still flags. Same-content reversal
//     collapses in the signature, but the permutation check in
//     hasReusedSourceToken flags it (#1225).
//     Ruling A on #425 (2026-10-15): reversed nesting IS a defect. The
//     aligner's marker now reads each chain's pre-sort nesting order and flags
//     it too, so both detectors agree on HAB 1:3. Do not make this check sort.
//
// The single verse this fix stops flagging that the
// right reason: its real reuse (שִׁמְעָם claimed by a compound and a standalone)
// is invisible to a check with no source rows in BOTH the old and new logic —
// the old lint=Y came from an unrelated occurrence artefact in the same verse.
//
// Two further mechanisms still push the other way (marker flags, this check
// silent), both rooted in lint never resolving actual source POSITIONS (only
// content+occurrence identity):
//   1. A merged shared prefix hides reuse. findTopLevelZalns treats an outermost
//      `\zaln-s` plus all nesting as one chain; parseAlignment makes a group per
//      word-bearing chain. So `\zaln-s A\*\zaln-s B\*\w x\w*\zaln-e\*\zaln-s
//      C\*\w y\w*\zaln-e\*\zaln-e\*` reports nothing here and flags A there,
//      while the un-merged encoding of the SAME alignment reports it — whether
//      the defect is seen depends on how the writer nested it.
//   2. A milestone with x-content but no x-occurrence is dropped here (see
//      zalnLintKey) where parseAlignment defaults it to 1, which can collapse
//      two differing chain keys into one and silence a real reuse.
// The aligner's marker remains the more reliable of the two for those two
// mechanisms — do not reconcile by weakening the marker. See
// web/src/lib/alignment.ts's comment on findReusedSourceWordIds, which points
// back here rather than restating counts.
function zalnLintKey(node: Record<string, unknown>): string | null {
  const content = node["content"];
  if (typeof content !== "string" || content === "") return null;
  // A MISSING occurrence is unknown, not 1. Defaulting it would key two
  // genuinely distinct occurrences of a repeated word identically and flag a
  // correctly aligned verse. Unkeyable milestones are simply not evidence.
  const occurrence = node["occurrence"];
  if (occurrence === undefined || occurrence === null || occurrence === "") return null;
  // tCore's x-ref ("9:12") inside a bridged verse: the occurrence counts within
  // that source verse, so אֶת 1/1 in 9:11 and אֶת 1/1 in 9:12 are two tokens
  // (#1414). It sits before the `|occurrence` suffix so stripOccurrenceSuffix
  // still strips only the occurrence. U+0002 cannot occur in USFM x-content.
  const ref = node["ref"];
  const verse = typeof ref === "string" && ref !== "" ? `\u0002${ref}` : "";
  return `${content.normalize("NFC")}${verse}|${String(occurrence)}`;
}
function isZalnMilestone(n: unknown): n is Record<string, unknown> {
  return !!n && typeof n === "object" && (n as Record<string, unknown>)["type"] === "milestone" &&
    (n as Record<string, unknown>)["tag"] === "zaln";
}
// Depth-first keys of every zaln in this chain (the node itself, then nested
// zalns reached through it or through non-zaln wrapper children).
function collectZalnChainKeys(node: Record<string, unknown>): string[] {
  const out: string[] = [];
  const key = zalnLintKey(node);
  if (key !== null) out.push(key);
  const children = node["children"];
  if (Array.isArray(children)) out.push(...collectZalnChainKeysFromList(children));
  return out;
}
function collectZalnChainKeysFromList(nodes: unknown[]): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    if (isZalnMilestone(n)) {
      out.push(...collectZalnChainKeys(n));
      continue;
    }
    const children = (n as Record<string, unknown> | null)?.["children"];
    if (Array.isArray(children)) out.push(...collectZalnChainKeysFromList(children));
  }
  return out;
}
// Top-level zaln nodes: the first zaln found on any path is a chain root — its
// own nested zalns are NOT separately collected here (they belong to its chain).
function findTopLevelZalns(nodes: unknown[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const n of nodes) {
    if (isZalnMilestone(n)) {
      out.push(n);
      continue;
    }
    const children = (n as Record<string, unknown> | null)?.["children"];
    if (Array.isArray(children)) out.push(...findTopLevelZalns(children));
  }
  return out;
}
// Strip the trailing `|<occurrence>` off a zalnLintKey, leaving just the NFC
// content. Used to build the chain SIGNATURE (see below) — token IDENTITY
// (chainKeysByToken's map key) keeps the full key including occurrence.
function stripOccurrenceSuffix(key: string): string {
  const i = key.lastIndexOf("|");
  return i === -1 ? key : key.slice(0, i);
}

// A chain word carrying everything resolveChainPositions needs: the raw
// (content|occurrence) identity zalnLintKey already computes, plus the parsed
// occurrence/occurrences needed to re-derive a real source position. Built by
// walking the SAME chain shape as collectZalnChainKeys (self, then nested
// zalns reached through non-zaln wrapper children) — see zalnLintKey for why a
// word with no content or no occurrence contributes nothing.
interface ReusedTokenWord {
  content: string; // NFC
  occurrence: number;
  occurrences: string | undefined;
  rawKey: string; // zalnLintKey(node) — the pre-reform identity
  ref?: string; // x-ref ("9:12"): the bridged source verse it counts within (#1414)
}
function collectZalnChainWords(node: Record<string, unknown>): ReusedTokenWord[] {
  const out: ReusedTokenWord[] = [];
  const rawKey = zalnLintKey(node);
  if (rawKey !== null) {
    const occurrences = node["occurrences"];
    const word: ReusedTokenWord = {
      content: (node["content"] as string).normalize("NFC"),
      occurrence: parseInt(String(node["occurrence"]), 10) || 0,
      occurrences: occurrences === undefined || occurrences === null ? undefined : String(occurrences),
      rawKey,
    };
    if (typeof node["ref"] === "string" && node["ref"] !== "") word.ref = node["ref"];
    out.push(word);
  }
  const children = node["children"];
  if (Array.isArray(children)) out.push(...collectZalnChainWordsFromList(children));
  return out;
}
function collectZalnChainWordsFromList(nodes: unknown[]): ReusedTokenWord[] {
  const out: ReusedTokenWord[] = [];
  for (const n of nodes) {
    if (isZalnMilestone(n)) {
      out.push(...collectZalnChainWords(n as Record<string, unknown>));
      continue;
    }
    const children = (n as Record<string, unknown> | null)?.["children"];
    if (Array.isArray(children)) out.push(...collectZalnChainWordsFromList(children));
  }
  return out;
}

// Re-derive real source POSITIONS for each chain's words, exactly the way
// web/src/lib/alignment.ts's renumberSourceOccurrences + pickBestAssignment do
// for the aligner's own reused-source-word marker (api/ cannot import web/ —
// CLAUDE.md). Simplified for what lint's chain identity actually carries: a
// zalnLintKey has no strong/lemma, only content, so there is no strong-number
// fallback and no synthetic source-coverage augmentation — content-keyed
// candidate resolution against the verse's real UHB/UGNT tokens is the whole
// of it. See the scope comment on hasReusedSourceToken for why this exists.
//
// Returns one key list per chain, same shape hasReusedSourceToken always
// consumed: a reformed key is `content|@position` (a real, verse-unique
// physical token); a chain that could not be reformed (no source supplied, or
// a word whose content matches no real source token) falls back to its raw
// (content|occurrence) identity — byte-identical to pre-reform behaviour.
//
// `srcRefs` (bridged rows only) gives each source token's verse as tCore spells
// x-ref ("9:12"). A word whose x-ref names one of those verses resolves among
// that verse's tokens alone, where its occurrence counts (#1414), mirroring
// occurrenceScope in web/src/lib/alignment.ts; every other word resolves
// across the whole joined source as before.
function resolveChainPositions(
  chains: ReusedTokenWord[][],
  srcTokens: string[],
  srcRefs: string[] | null = null,
): string[][] {
  if (srcTokens.length === 0) return chains.map((words) => words.map((w) => w.rawKey));

  const positionsByContent = new Map<string, number[]>();
  srcTokens.forEach((text, i) => {
    const key = text.normalize("NFC");
    const list = positionsByContent.get(key);
    if (list) list.push(i);
    else positionsByContent.set(key, [i]);
  });
  const refsPresent = new Set(srcRefs ?? []);
  const candidatesFor = (w: ReusedTokenWord): number[] => {
    const all = positionsByContent.get(w.content) ?? [];
    if (!srcRefs || !w.ref || !refsPresent.has(w.ref)) return all;
    return all.filter((i) => srcRefs[i] === w.ref);
  };

  // Highest position already claimed for each surface by an EARLIER chain in
  // this verse (document order) — mirrors renumberSourceOccurrences's cursor,
  // so consecutive chains for a repeated surface walk forward through its
  // tokens instead of piling onto one.
  const cursor = new Map<string, number>();
  const advance = (resolved: { content: string; position: number }[]) => {
    for (const r of resolved) cursor.set(r.content, Math.max(cursor.get(r.content) ?? -1, r.position));
  };

  return chains.map((words) => {
    if (words.length === 0) return [];
    const candidates = words.map(candidatesFor);
    // No anchor for at least one word — never guess; keep the chain's raw
    // identity untouched, same fallback direction as renumberSourceOccurrences.
    if (candidates.some((c) => c.length === 0)) return words.map((w) => w.rawKey);

    // "Current" fast path: a chain's OWN stated occurrence/occurrences are
    // trusted as-is when they already validly index a real, distinct source
    // position — exactly renumberSourceOccurrences's `current` check. This is
    // what lets a chain that is genuinely wrong (its total disagrees with the
    // real source count) fall through to full resolution below, while a
    // chain whose claim already happens to be correct is left alone.
    const current = words.map((w, i) => {
      const pos = candidates[i][w.occurrence - 1];
      if (pos === undefined) return null;
      if (w.occurrences === undefined || w.occurrences !== String(candidates[i].length)) return null;
      return pos;
    });
    const currentOk = current.every((p) => p !== null) && new Set(current).size === current.length;

    let positions: number[];
    if (currentOk) {
      positions = current as number[];
    } else {
      const picked = pickBestPositions(candidates, words.map((w) => w.content), cursor);
      if (!picked) return words.map((w) => w.rawKey); // pathological search space — never guess
      positions = picked;
    }
    advance(words.map((w, i) => ({ content: w.content, position: positions[i] })));
    return words.map((w, i) => `${w.content}|@${positions[i]}`);
  });
}

// Exhaustive search over one chain's candidate positions, ranked exactly as
// web/src/lib/alignment.ts's pickBestAssignment: contiguous span first (a card
// covers one contiguous source run), then no back-step behind an earlier
// same-surface claim, then most words moved past the cursor, then leftmost.
// Chains are 1-3 words with a handful of candidates each, so the search is
// trivial; it refuses (returns null) rather than searching a pathological
// space.
function pickBestPositions(
  candidates: number[][],
  contents: string[],
  cursor: Map<string, number>,
): number[] | null {
  let space = 1;
  for (const c of candidates) space *= c.length;
  if (space > 4096) return null;

  let best: number[] | null = null;
  let bestScore: number[] | null = null;
  const chosen: number[] = [];
  const used = new Set<number>();

  const better = (a: number[], b: number[]) => {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i];
    return false;
  };

  const recurse = (i: number) => {
    if (i === candidates.length) {
      const span = Math.max(...chosen) - Math.min(...chosen);
      let behind = 0;
      let ahead = 0;
      for (let j = 0; j < chosen.length; j++) {
        const seen = cursor.get(contents[j]) ?? -1;
        if (chosen[j] < seen) behind++;
        else if (chosen[j] > seen) ahead++;
      }
      const score = [span, behind, -ahead, Math.min(...chosen)];
      if (!bestScore || better(score, bestScore)) {
        bestScore = score;
        best = [...chosen];
      }
      return;
    }
    for (const pos of candidates[i]) {
      if (used.has(pos)) continue;
      used.add(pos);
      chosen.push(pos);
      recurse(i + 1);
      chosen.pop();
      used.delete(pos);
    }
  };
  recurse(0);
  return best;
}

function hasReusedSourceToken(nodes: unknown[], srcTokens: string[] = [], srcRefs: string[] | null = null): boolean {
  const chains = resolveChainPositions(findTopLevelZalns(nodes).map(collectZalnChainWords), srcTokens, srcRefs);
  const chainKeysByToken = new Map<string, Set<string>>();
  // Same-content reversal (#1225): chains over the SAME full keys in a
  // different nesting order. The occurrence-stripped signature below collapses
  // [A|1,A|2] and [A|2,A|1] to one "A,A", but Ruling A on #425 makes reversed
  // nesting a defect, and the aligner marker flags it. Compared on FULL keys
  // (occurrence kept) as a permutation, so the occurrence-only hole (chains
  // whose key SETS differ, e.g. [A|1,B|1] + [A|1,B|2]) is untouched, and an
  // identical same-order split (same order) is not a reversal.
  const orderBySet = new Map<string, string>();
  for (const keys of chains) {
    const uniqueKeys = [...new Set(keys)];
    if (uniqueKeys.length < 2) continue;
    const order = uniqueKeys.join("\u0001");
    const setKey = [...uniqueKeys].sort().join("\u0001");
    const seen = orderBySet.get(setKey);
    if (seen === undefined) orderBySet.set(setKey, order);
    else if (seen !== order) return true;
  }
  for (const keys of chains) {
    // De-duplicate WITHIN the chain before taking its identity, exactly as
    // findReusedSourceWordIds does per group (`!tokens.includes(k)`). Without
    // this, a chain that wraps one token twice (the JER 31:33 shape) keyed as
    // "A,A" while a standalone claiming that token keyed as "A" — two distinct
    // sequences, so lint flagged a verse the aligner marks nothing on, because
    // the aligner's group had already collapsed to the single key "A". A
    // translator would click through from the lint feed to a clean-looking
    // verse. The within-chain doubling is real but belongs to
    // detectDoubledSourceMilestones (see the scope note above), not here.
    // RESIDUAL: this dedup is occurrence-SENSITIVE (Set(keys) compares full
    // keys, occurrence included), so it only closes the shape where the
    // repeat is numbered IDENTICALLY: [A|1, A|1, B|1] + [A|1, B|1] silences,
    // but [A|1, A|2, B|1] + [A|1, B|1] still flags (1 issue) — verified. That
    // is the AI doubled-source-milestone defect: the source holds A once, the
    // marker dedups it to one position and stays silent, and lint flags a
    // false positive in a class this check explicitly disclaims owning. Not
    // fixed here (and unaffected by the #421 occurrence reform above, which
    // only changes what "occurrence" a key carries, not this dedup step).
    const uniqueKeys = [...new Set(keys)];
    // The chain SIGNATURE strips occurrence before joining (deliberately NOT
    // deduped again — positional multiplicity must survive, so [A|1, A|2]
    // signs as "A,A" not "A"). This is what lets two chains over the SAME
    // tokens that differ only by a raw, un-reformed occurrence number collapse
    // into the same signature instead of registering as two distinct chains
    // (see the scope comment above).
    // Joined with U+0001, not a comma: x-content can itself legally contain a
    // comma (e.g. a source token "A,B"), and joining with "," would let
    // [X|1, "A,B"|1] and [X|1, A|1, B|1] both sign as "X,A,B", silencing a
    // reused X. U+0001 cannot occur in USFM x-content, so it can't collide.
    const signature = uniqueKeys.map(stripOccurrenceSuffix).join("");
    for (const key of uniqueKeys) {
      const set = chainKeysByToken.get(key) ?? new Set<string>();
      set.add(signature);
      chainKeysByToken.set(key, set);
    }
  }
  for (const set of chainKeysByToken.values()) {
    if (set.size >= 2) return true;
  }
  return false;
}

// Paragraph / poetry tags that legitimately open a chapter. Mirror of
// PARAGRAPH_TAGS in web/src/lib/usfm.ts — keep in sync.
//
// `\ts\*` is DELIBERATELY absent: a chunk divider is a translator-section
// milestone, not a line-layout marker, so a chapter whose only leading node is
// `\ts\*` still has no paragraph and must still flag. Character wrappers
// (`\qs Selah\qs*`) are also `type:"quote"` but carry verse CONTENT rather than
// a break — they're excluded by the tag-set test, since `qs` isn't in the set.
// `b` is DELIBERATELY absent, unlike PARAGRAPH_TAGS: `\b` is a blank line, not a
// paragraph opener, so a chapter whose front matter ends in `\b` still needs a
// real `\p`/`\q` and must keep flagging.
const CHAPTER_OPENING_TAGS: ReadonlySet<string> = new Set([
  "p", "m", "mi", "nb", "pi", "pi1", "pi2", "pi3", "pc",
  "q", "q1", "q2", "q3", "q4", "qm", "qm1", "qm2", "qm3",
]);

function isChapterOpeningMarker(node: unknown): boolean {
  const o = node as Record<string, unknown> | null;
  if (!o) return false;
  const t = o["type"];
  if (t !== "paragraph" && t !== "quote") return false;
  const tag = o["tag"];
  return typeof tag === "string" && CHAPTER_OPENING_TAGS.has(tag);
}

// Nodes that carry no verse content and so must not stop the edge scans below.
// This mirrors trailingMarkerRunStart in web/src/lib/usfm.ts — keep the two in
// sync, because the app uses that function to decide which markers introduce the
// next verse, and a lint that disagreed would flag chapters the editor already
// shows as correctly marked (or stay silent on ones it shows as bare).
//
// Transparent: whitespace-only text (including U+200B, which the editor's empty
// -block placeholder leaves behind) and `\ts\*` chunk milestones. The `\ts\*`
// case is the Micah 4 lesson: prod stores tails as `\q1` then `\ts\*`, so a scan
// that stopped at the divider would never see the `\q1` behind it and would
// report a marked chapter as bare. Section headings (`\s1`) are deliberately NOT
// transparent — the app stops at them too, so a `\p` sitting BEFORE a heading
// does not introduce the verse that follows the heading.
function isTransparentToEdgeScan(node: unknown): boolean {
  const o = node as Record<string, unknown> | null;
  if (!o) return false;
  const t = o["text"];
  if (typeof t === "string" && /^[\s​]*$/.test(t)) return true;
  return isTsMilestone(o);
}

// POSITION MATTERS, and getting it wrong makes this lint useless. An opening
// marker only counts if it sits at the boundary between the chapter start and
// verse 1: trailing on the front matter, or leading verse 1 itself. Scanning the
// whole array instead (an `Array.some`) silently passes every poetry chapter,
// because verse 1 of a poetic verse carries its own mid-verse `\q1`/`\q2` line
// breaks — MIC 2:1 UST is exactly that, and it hid a real missing-marker defect.
function endsWithOpeningMarker(nodes: unknown[]): boolean {
  for (let i = nodes.length - 1; i >= 0; i--) {
    if (isChapterOpeningMarker(nodes[i])) return true;
    if (isTransparentToEdgeScan(nodes[i])) continue;
    return false;
  }
  return false;
}

// A verse row's parsed `verseObjects`, or [] when the row is absent or its stored
// JSON is unreadable. Lint must survive a corrupt row rather than throw and take
// the whole book's report down with it — a corrupt intro simply reads as "carries
// no marker", which is the safe direction (it flags for a human to look).
function verseObjectsOf(row: VerseRow | undefined): unknown[] {
  if (!row) return [];
  let parsed: unknown;
  try {
    parsed = parseLintVerse(row);
  } catch {
    return [];
  }
  const vos = (parsed as { verseObjects?: unknown[] })?.verseObjects;
  return Array.isArray(vos) ? vos : [];
}

function startsWithOpeningMarker(nodes: unknown[]): boolean {
  for (const node of nodes) {
    if (isChapterOpeningMarker(node)) return true;
    if (isTransparentToEdgeScan(node)) continue;
    return false;
  }
  return false;
}

// Flag chapters whose verse 1 is not introduced by a paragraph / poetry marker
// (issue #378). USFM puts that marker BEFORE `\v 1`, so usfm-js parks it on the
// chapter-front pseudo-verse that we store as verse 0 — meaning the marker is
// normally the TRAILING content of verse 0, not the leading content of verse 1.
// Two distinct defects produce an unmarked chapter, and both are reported here:
//
//   1. no verse-0 row exists at all (the observed case: MIC 5 ULT, MIC 2 UST) —
//      nothing can hold the marker, and the editor cannot even create it without
//      the verse-0 upsert path in verses.ts;
//   2. a verse-0 row exists but holds no opening marker (e.g. only a `\d` Psalm
//      superscription, or only a `\ts\*` chunk divider).
//
// Checking verse 1's own LEADING nodes as well keeps this from false-positiving
// if usfm-js ever parks the marker inside verse 1 instead of on the front matter.
// Both checks are position-sensitive — see endsWithOpeningMarker for why.
// Bucket is `flag`, not `escalate`: this needs a human to choose WHICH marker
// belongs (`\p` prose vs `\q1` poetry), and it does not corrupt the export.
export function lintChapterOpeningMarkers(verses: VerseRow[]): LintIssue[] {
  const byChapter = new Map<number, { front?: VerseRow; first?: VerseRow }>();
  for (const v of verses) {
    if (v.verse !== 0 && v.verse !== 1) continue;
    const slot = byChapter.get(v.chapter) ?? {};
    if (v.verse === 0) slot.front = v;
    else slot.first = v;
    byChapter.set(v.chapter, slot);
  }
  const issues: LintIssue[] = [];
  for (const chapter of [...byChapter.keys()].sort((a, b) => a - b)) {
    const { front, first } = byChapter.get(chapter)!;
    // A chapter with no verse 1 isn't scripture we can judge (front matter,
    // partial load) — say nothing rather than guess.
    if (!first) continue;
    if (endsWithOpeningMarker(verseObjectsOf(front))) continue;
    if (startsWithOpeningMarker(verseObjectsOf(first))) continue;
    issues.push({
      check: "Chapter opening marker",
      bucket: "flag",
      // Point at the intro row — that's where the fix goes, and it's a valid
      // navigation target even when the row doesn't exist yet.
      ref: `${chapter}:0`,
      message: front
        ? `chapter ${chapter} starts without a paragraph / poetry marker (\\p, \\q1, …) — add one to the chapter intro.`
        : `chapter ${chapter} has no chapter-intro row, so it starts without a paragraph / poetry marker (\\p, \\q1, …) — add one to the chapter intro.`,
    });
  }
  return issues;
}

// Does a node carry text a reader would see? Whitespace-only text (including the
// U+200B the editor's empty-block placeholder leaves behind) does not — the
// trailing `\b` in ECC 2:14 has only a "\n" after it and must not flag.
function nodeCarriesContent(node: unknown): boolean {
  const o = node as Record<string, unknown> | null;
  if (!o) return false;
  const type = o["type"];
  if (type === "text") {
    const text = o["text"];
    return typeof text === "string" && !/^[\s​]*$/.test(text);
  }
  // A word or an alignment milestone (which wraps words) is visible content.
  return type === "word" || type === "milestone";
}

// Flag verse text stranded after a `\b` blank line with no paragraph / poetry
// marker of its own (ECC 2:14, 3:14). `\b` is a spacer, not a render target:
// usfm-js parses `\b` then bare text as a blank-line node followed by a text
// node, and the renderer has no line to hang that text on — it was silently
// DROPPED before the segment fix, and even once rendered it is malformed USFM a
// human must repair by adding the missing `\p`/`\q`. This is the mid-verse
// companion to lintChapterOpeningMarkers, which only inspects the chapter-
// opening boundary (verse 0 trailing / verse 1 leading) and so cannot see an
// orphan deeper in the verse. Bucket `flag`, not `escalate`: a human must
// choose which marker belongs (`\p` prose vs `\q1` poetry), and it does not
// corrupt the export. One flag per verse is enough to send a human there.
export function lintOrphanedBlankText(verses: VerseRow[]): LintIssue[] {
  const issues: LintIssue[] = [];
  for (const v of verses) {
    // blankGoverns = the line the next content would render on is the `\b`
    // blank block, which has no home for it. Mirrors the renderer's segment
    // state (segmentByParagraphs in web/src/lib/highlight.ts): `\b` opens a
    // blank segment; every other in-flow marker — and `\ts\*`, which opens a
    // fresh line of its own — opens a normal one.
    let blankGoverns = false;
    for (const node of verseObjectsOf(v)) {
      if (isTsMilestone(node)) {
        blankGoverns = false;
        continue;
      }
      if (isInFlowMarker(node)) {
        blankGoverns = (node as { tag?: unknown }).tag === "b";
        continue;
      }
      if (blankGoverns && nodeCarriesContent(node)) {
        issues.push({
          check: "Blank line without paragraph",
          bucket: "flag",
          ref: `${v.chapter}:${v.verse}`,
          message: `${v.chapter}:${v.verse} has text after a \\b blank line but no paragraph / poetry marker (\\p, \\q1, …) — add one so the text has a line to render on.`,
        });
        break;
      }
    }
  }
  return issues;
}

// Port of the "matched open/closed quotation marks" judgement call named in
// #438 — narrowed, after two review rounds on PR #483, to the one claim that
// is actually provable from plain text: a CLOSING curly quote (”) with no
// opening quote (“) anywhere earlier in the book. Deliberately narrow in two
// more ways: straight `"` is auto-normalized to curly at export (see
// docs/export-validation-cleanup.md) so it is not linted, and curly single
// quotes (‘ ’) double as apostrophes inside words — a naive pairing check
// cannot tell "don't" from a genuine unmatched single quote.
//
// This deliberately does NOT flag a leftover, never-closed opening quote, and
// deliberately runs BOOK-wide rather than resetting at any boundary. Two real
// ULT/UST conventions make "every opener needs a closer" unprovable from
// plain text alone:
//   - Continuation openers: multi-paragraph dialogue re-opens each paragraph
//     with “ and closes only the final one ("“first paragraph…" "“second
//     paragraph…”") — usfm-js's plain text has no paragraph markers left in
//     it (extractPlainText strips them), so the checker cannot tell a
//     continuation opener from a genuinely unclosed one.
//   - Cross-chapter spans: quoted speech can open near the end of one
//     chapter and close in the next — chapter breaks do not terminate a
//     quotation, so per-chapter scoping (tried and reverted) double-flagged
//     ordinary text at every chapter boundary too.
// A running, never-negative counter sidesteps both: it only ever objects to a
// ” for which there is provably no “ anywhere before it — true regardless of
// how many paragraphs or chapters separate them — and silently accepts any
// number of unconsumed opens. `entries` is sorted defensively (chapter, then
// verse) rather than trusting caller order, since a mis-ordered scan could
// consume a closer against an opener that doesn't actually precede it.
const QUOTATION_MARK_CHECK: LintCheckName = "Quotation Mark";
const PAIRED_PUNCTUATION_CHECK: LintCheckName = "Paired punctuation";

/** The two checks whose result for any verse depends on verses before or after
 *  it in the book (quoteIssues and lintPairedPunctuation). An edit in one
 *  chapter can add or remove one of these issues in ANY chapter, so a
 *  chapter-scoped lint (#888) recomputes them over the whole book and the
 *  client replaces all of them on every merge. Every other check reads one row
 *  (plus that row's own chapter of source text) and is chapter-local. */
export const BOOK_WIDE_CHECKS: ReadonlySet<string> = new Set([QUOTATION_MARK_CHECK, PAIRED_PUNCTUATION_CHECK]);

function quoteIssues(verses: VerseRow[]): LintIssue[] {
  const entries: Array<{ ref: string; chapter: number; verse: number; text: string }> = [];
  for (const v of verses) {
    if (v.verse === 0) continue;
    let parsed: unknown;
    try {
      parsed = parseLintVerse(v);
    } catch {
      continue;
    }
    const vos = (parsed as { verseObjects?: unknown[] })?.verseObjects;
    if (!Array.isArray(vos)) continue;
    entries.push({ ref: `${v.chapter}:${v.verse}`, chapter: v.chapter, verse: v.verse, text: extractPlainText({ verseObjects: dropAcrosticWords(vos) }) });
  }
  entries.sort((a, b) => a.chapter - b.chapter || a.verse - b.verse);

  const issues: LintIssue[] = [];
  let openCount = 0;
  for (const e of entries) {
    for (let i = 0; i < e.text.length; i++) {
      const ch = e.text[i];
      if (ch === "“") {
        openCount++;
      } else if (ch === "”") {
        if (openCount === 0) {
          issues.push({
            check: QUOTATION_MARK_CHECK,
            bucket: "flag",
            ref: e.ref,
            message: `Closing quote '”' at character ${i + 1} has no opening quote anywhere earlier in the book.`,
          });
        } else {
          openCount--;
        }
      }
    }
  }
  return issues;
}

// USFM (ult/ust) integrity lint over the stored verse rows: unbalanced footnotes,
// joiner-glued alignment milestones, reused source tokens, opening punctuation
// stranded inside an alignment milestone, and unmatched curly quotation marks.
// Footnotes/glued-milestones/reused-tokens/opening-punctuation are genuinely
// per-verse; quotation marks are not (see quoteIssues) and are checked once
// across the whole call, not inside this per-verse loop. (Verse-coverage /
// chapter-count are guarded by the export shrink guard and validated
// whole-file downstream; not duplicated here.)
export function lintUsfmVerses(
  verses: VerseRow[],
  source?: VerseRow[] | Map<string, SourceToken[]>,
): LintIssue[] {
  return [...quoteIssues(verses), ...lintUsfmVerseRows(verses, source)];
}

/** Same issue groups/order as the individual checks, with one JSON parse per
 * row for the independent checks. Book-spanning checks still see every verse.
 *
 * `chapter` (#888) limits the chapter-local checks to that chapter's rows; the
 * BOOK_WIDE_CHECKS still run over every verse passed in, so they match an
 * unscoped call exactly. `source` then only needs that chapter: every source
 * lookup is keyed by the row's own chapter (wordsForRow refuses a span into
 * another chapter). Without `chapter` the output is unchanged. */
export function lintTranslationRows(verses: VerseRow[], source: Map<string, SourceToken[]>, chapter?: number) {
  const scoped = chapter === undefined ? verses : verses.filter((v) => v.chapter === chapter);
  const alignment: LintIssue[] = [];
  const usfm: LintIssue[] = quoteIssues(verses);
  const orphaned: LintIssue[] = [];
  const quality: LintIssue[] = [];
  try {
    for (const row of scoped) {
      const rows = [row];
      alignment.push(...lintAlignmentOccurrences(rows, source));
      usfm.push(...lintUsfmVerseRows(rows, source));
      orphaned.push(...lintOrphanedBlankText(rows));
      quality.push(...lintVerseTextQuality(rows));
    }
    return {
      alignment, usfm, orphaned, quality,
      opening: lintChapterOpeningMarkers(scoped),
      punctuation: lintPairedPunctuation(verses),
    };
  } finally {
    parsedRow = undefined;
  }
}

// Each token's verse ("chapter:verse", tCore's x-ref spelling) in the joined
// source of a bridged row, parallel to what wordsForRow returns for the same
// span; null when the two cannot be lined up (a gap, or a source row that is
// itself a bridge covering several of these verses), so the caller keeps
// whole-bridge resolution (#1414).
function bridgeTokenRefs(
  byRef: Map<string, SourceToken[]>,
  chapter: number,
  verse: number,
  verseEnd: number,
  expected: number,
): string[] | null {
  const out: string[] = [];
  const seen = new Set<SourceToken[]>();
  for (let n = verse; n <= verseEnd; n++) {
    const w = byRef.get(`${chapter}:${n}`);
    if (!w || seen.has(w)) return null;
    seen.add(w);
    for (let i = 0; i < w.length; i++) out.push(`${chapter}:${n}`);
  }
  return out.length === expected ? out : null;
}

function lintUsfmVerseRows(
  verses: VerseRow[],
  source?: VerseRow[] | Map<string, SourceToken[]>,
): LintIssue[] {
  // Optional: without it, "Reused source token" falls back to raw
  // (content|occurrence) identity exactly as before this parameter existed
  // (see resolveChainPositions). With it, that check re-derives real source
  // positions the same way the aligner's own marker does (#421).
  const byRef = source ? (source instanceof Map ? source : sourceWordsByRef(source)) : null;
  const issues: LintIssue[] = [];
  for (const v of verses) {
    if (v.verse === 0) continue;
    let parsed: unknown;
    try {
      parsed = parseLintVerse(v);
    } catch {
      continue;
    }
    const vos = (parsed as { verseObjects?: unknown[] })?.verseObjects;
    if (!Array.isArray(vos)) continue;
    const ref = `${v.chapter}:${v.verse}`;
    // Bridged verse ranges resolve the same way lintAlignmentOccurrences does.
    const srcTokens = byRef
      ? wordsForRow(
          byRef,
          v.chapter,
          v.verse,
          `${v.chapter}:${v.verse}${v.verse_end && v.verse_end > v.verse ? `-${v.verse_end}` : ""}`,
        ).map((t) => t.text.normalize("NFC"))
      : [];
    const srcRefs = byRef && v.verse_end && v.verse_end > v.verse ? bridgeTokenRefs(byRef, v.chapter, v.verse, v.verse_end, srcTokens.length) : null;
    const delta = footnoteDelta(vos);
    if (delta !== 0) {
      issues.push({
        check: "6. Footnote Syntax",
        bucket: "escalate",
        ref,
        message: delta > 0 ? `${delta} unclosed footnote(s) (\\f without \\f*).` : `${-delta} extra footnote close(s) (\\f* without \\f).`,
      });
    }
    if (hasGluedMilestone(vos)) {
      issues.push({
        check: "Glued alignment",
        bucket: "escalate",
        ref,
        message: "alignment milestone x-content spans a maqqef/minus (two source words glued into one).",
      });
    }
    if (hasReusedSourceToken(vos, srcTokens, srcRefs)) {
      issues.push({
        check: "Reused source token",
        bucket: "flag",
        ref,
        message: "the same source word is aligned in more than one group (renders as doubled Hebrew); re-align the verse.",
      });
    }
    if (hasOpeningPunctInsideMilestone(vos)) {
      issues.push({
        check: "Opening punctuation inside alignment",
        bucket: "flag",
        ref,
        message: "Opening quote or bracket stored inside the preceding word's alignment; Door43 renders a stray space after it. Fix by editing the verse in the editor (any text change re-lays it) or with scripts/scan-opening-punct.mjs; if a line-break marker (\\q, \\p) follows it, move the quote by hand.",
      });
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Text-quality checks ported from uw-content-validation (issue #438). These run
// over the PROSE a reader sees, not the USFM markup — flattenVerseProse below
// is what defines "prose". Everything here is bucket `flag`: copy-quality
// problems for a proofreader, none of which block a DCS push.
// ---------------------------------------------------------------------------

// Subtrees that carry no reader-facing verse prose. Footnote/cross-ref bodies
// live in the node's `content` STRING (not children), so skipping the node
// skips the body; they are excluded because footnotes quote source-language
// text and references ("1:2") that would false-positive the prose checks.
export const PROSE_EXCLUDED_TAGS: ReadonlySet<string> = new Set(["f", "x", "fe", "ef", "ex", "rem"]);

// Flatten a verse's parsed nodes to the prose a reader sees: word/text node
// text in document order, footnote/cross-ref subtrees dropped, alignment
// milestones transparent (their `content` is SOURCE text and never included).
// Markers can carry text (usfm-js parks an opening quote on the marker node —
// see the usfm-js quirks note in CLAUDE.md), so `text` is taken from every
// non-excluded node, not just word/text nodes.
//
// Break markers emit TWO distinct separators, and lintPairedPunctuation's
// continuation rule depends on the distinction (measured on en_ult ISA 46: the
// stanza re-opening “ sits after `\b`, while ordinary poetry lines are `\q1`s):
//   'U+2029' (paragraph separator) — paragraph-type markers (\p, \b, \m, …) and
//             section heads: positions where an English continuation quote may
//             legitimately re-open.
//   '\n'    — poetry line markers (\q1, \q2, …): a mere line break, NOT a
//             continuation position.
// Both count as \s for the spacing checks, so a line boundary never glues two
// words into a fake "punctuation not followed by space" hit.
export function flattenVerseProse(nodes: unknown[]): string {
  let out = "";
  // Collapse whitespace ACROSS node boundaries: a milestone's inner trailing
  // space plus the following inter-line text node both flatten to spaces, but
  // serialize back to ONE rendered space (measured on JER 23:37 \u2014 raw chapter
  // 23 has zero doubled spaces, the naive flatten reported 17 across JER). A
  // GENUINE doubled space lives inside a single text node and is preserved.
  const append = (s: string): void => {
    if (!s) return;
    if (out !== "" && /\s$/.test(out)) s = s.replace(/^ +/, "");
    out += s;
  };
  const walk = (list: unknown[]): void => {
    for (const node of list) {
      if (!node || typeof node !== "object") continue;
      const o = node as Record<string, unknown>;
      const tag = typeof o["tag"] === "string" ? (o["tag"] as string) : "";
      if (PROSE_EXCLUDED_TAGS.has(tag)) continue;
      const type = o["type"];
      if (type === "paragraph" || type === "section") out += "\u2029";
      else if (type === "quote") out += "\n";
      const text = o["text"];
      if (typeof text === "string") append(text);
      const children = o["children"];
      if (Array.isArray(children)) walk(children);
    }
  };
  walk(nodes);
  return out;
}

// Short context excerpt around a character index, with the invisible characters
// made visible (uw-content-validation's display convention: zero-width → ‡,
// no-break space → ⍽) and line breaks flattened so the excerpt stays one line.
function excerptAround(text: string, index: number, radius = 12): string {
  const start = Math.max(0, index - radius);
  const end = Math.min(text.length, index + radius);
  const raw = (start > 0 ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
  return raw
    .replace(/[\u200B\u2060\u200D]/g, "‡")
    .replace(/[\u00A0\u202F]/g, "⍽")
    // 1:1 replacement (NOT a run-collapse) so a doubled space stays visible
    // in the excerpt of the doubled-space message.
    .replace(/[\n\r\t\u2028\u2029]/g, " ");
}

const INVISIBLE_CHARS: ReadonlyArray<{ ch: string; name: string; hebrewLegal: boolean }> = [
  // hebrewLegal: U+2060/U+200D legitimately sit INSIDE one UHB word (see
  // contentHasGlueJoiner above), so when a note quotes a Hebrew word they are
  // not defects — exempted when either neighbour is Hebrew/Greek.
  { ch: "\u200B", name: "zero-width space", hebrewLegal: false },
  { ch: "\u00A0", name: "no-break space", hebrewLegal: false },
  { ch: "\u202F", name: "narrow no-break space", hebrewLegal: false },
  { ch: "\u2060", name: "word joiner", hebrewLegal: true },
  { ch: "\u200D", name: "zero-width joiner", hebrewLegal: true },
];

function isHebrewOrGreekChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const cp = ch.codePointAt(0) ?? 0;
  return (cp >= 0x0590 && cp <= 0x05ff) || (cp >= 0x0370 && cp <= 0x03ff) || (cp >= 0x1f00 && cp <= 0x1fff);
}

// One message per invisible-character KIND present (not per occurrence — a
// verse pasted with 30 NBSPs is one problem to fix, not 30 rows in the feed).
function invisibleCharProblems(text: string, exemptHebrewJoiners: boolean): string[] {
  const out: string[] = [];
  for (const { ch, name, hebrewLegal } of INVISIBLE_CHARS) {
    let count = 0;
    let first = -1;
    for (let i = text.indexOf(ch); i !== -1; i = text.indexOf(ch, i + 1)) {
      if (exemptHebrewJoiners && hebrewLegal && (isHebrewOrGreekChar(text[i - 1]) || isHebrewOrGreekChar(text[i + 1]))) {
        continue;
      }
      count++;
      if (first === -1) first = i;
    }
    if (count > 0) {
      out.push(
        `${count} invisible ${name}${count > 1 ? "s" : ""} (shown as ${ch === "\u00A0" || ch === "\u202F" ? "⍽" : "‡"}): “${excerptAround(text, first)}” — retype the affected words or replace with regular spaces.`,
      );
    }
  }
  return out;
}

// Doubled sentence punctuation. Quotes are NOT in this list — a stray doubled
// closer is reported (with better wording) by lintPairedPunctuation. '..' gets
// the ellipsis hint from uw-content-validation.
const DOUBLED_PUNCT_CHARS = ",.;:!?";
function doubledPunctProblems(text: string): string[] {
  const out: string[] = [];
  for (const ch of DOUBLED_PUNCT_CHARS) {
    for (let i = text.indexOf(ch + ch); i !== -1; i = text.indexOf(ch + ch, i + 2)) {
      const hint = ch === "." ? " (an ellipsis should be the single … character)" : "";
      out.push(`doubled '${ch}': “${excerptAround(text, i)}”${hint} — remove the extra one.`);
    }
  }
  return out;
}

// Port of the BAD_CHARACTER_REGEXES core from uw-content-validation
// text-handling-functions.js, adapted to run over flattened prose: the
// original allows only ' ' after the mark; prose here contains line-break
// separators, so \s replaces the literal space. Closing quotes / brackets /
// dashes stay allowed exactly as upstream. ':' and ',' allow a following
// digit (times, refs, "1,000"); '.' also allows '.', '/' and digits. A
// following '}' is allowed everywhere — ULT/UST wrap implied text in { }, so
// "{that is,}" is normal (measured: the brace convention was 780+ of the 809
// hits in the first corpus scan).
const PUNCT_SPACING_RES: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: "'?' not followed by a space or closing quote", re: /[?](?![\s"”'’)\]}!—–]|$)/g },
  { label: "'!' not followed by a space or closing quote", re: /[!](?![\s"”'’)\]}—–]|$)/g },
  { label: "',' not followed by a space or digit", re: /[,](?![\s0-9"”'’}—–]|$)/g },
  { label: "':' not followed by a space or digit", re: /[:](?![\s/0-9"”}—–]|$)/g },
  { label: "';' not followed by a space or closing quote", re: /[;](?![\s"”'’}—–]|$)/g },
  { label: "'.' not followed by a space, digit, or closing quote", re: /[.](?![\s./0-9"”'’)\]}—–]|$)/g },
];
// Space directly before closing/sentence punctuation ("word ," / "word ”").
const SPACE_BEFORE_PUNCT_RE = / +([,.;:?!’”)\]}])/g;

function punctSpacingProblems(text: string): string[] {
  const out: string[] = [];
  for (const { label, re } of PUNCT_SPACING_RES) {
    for (const m of text.matchAll(re)) {
      out.push(`${label}: “${excerptAround(text, m.index ?? 0)}” — add the missing space or fix the stray character.`);
    }
  }
  for (const m of text.matchAll(SPACE_BEFORE_PUNCT_RE)) {
    const i = m.index ?? 0;
    // Adjacent closing quotes are conventionally space-separated (JER 27:11
    // ULT ends `.’ ” ’ ” ”`) — a spaced closer PRECEDED by another closer is
    // that convention, not an error.
    if ((m[1] === "’" || m[1] === "”") && /[’”'"]/.test(text[i - 1] ?? "")) continue;
    out.push(`space before '${m[1]}': “${excerptAround(text, i)}” — remove the space.`);
  }
  return out;
}

function doubledSpaceProblems(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/ {2,}/g)) {
    const i = m.index ?? 0;
    // Line-leading runs are indentation, not a doubled space the reader sees —
    // markdown note lists indent nested items with leading spaces (measured:
    // "\n  - item" indentation was nearly all of the 1459 hits in the first
    // corpus scan).
    const before = text[i - 1];
    if (i === 0 || before === "\n" || before === "\u2029") continue;
    out.push(`doubled space: “${excerptAround(text, i)}” — collapse to one space.`);
  }
  return out;
}

// Straight quotes in verse prose. The en resources use typographic marks
// exclusively (“ ” ‘ ’ and the ’ apostrophe), so a straight mark is a typo.
function straightQuoteProblems(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/["']/g)) {
    const ch = m[0];
    const wanted = ch === '"' ? "“ or ”" : "‘, ’, or the apostrophe ’";
    out.push(`straight quote (${ch}): “${excerptAround(text, m.index ?? 0)}” — replace with ${wanted}.`);
  }
  return out;
}

// Per-verse prose quality checks (straight quotes, invisible characters,
// doubled spaces/punctuation, punctuation spacing). Pair balance is NOT here —
// quotations legitimately span verses and chapters, so lintPairedPunctuation
// owns that book-wide.
export function lintVerseTextQuality(verses: VerseRow[]): LintIssue[] {
  const issues: LintIssue[] = [];
  for (const v of verses) {
    if (v.verse === 0) continue;
    const prose = flattenVerseProse(verseObjectsOf(v));
    if (!prose) continue;
    const ref = `${v.chapter}:${v.verse}`;
    const push = (check: LintCheckName, messages: string[]): void => {
      for (const message of messages) issues.push({ check, bucket: "flag", ref, message });
    };
    push("Straight quote", straightQuoteProblems(prose));
    push("Invisible character", invisibleCharProblems(prose, false));
    push("Doubled space", doubledSpaceProblems(prose));
    push("Doubled punctuation", doubledPunctProblems(prose));
    push("Punctuation spacing", punctSpacingProblems(prose));
  }
  return issues;
}

// Paired punctuation across the WHOLE BOOK, in verse order — the
// uw-content-validation matched-pairs check (its plain-text nesting scan),
// re-anchored to per-verse refs so the feed is clickable. Book-wide because
// quotations legitimately span verses and chapters; per-verse counting would
// flag half the direct speech in scripture.
//
// Each pair gets its own INDEPENDENT stack (no cross-pair nesting check): a
// strict single-stack nesting scan reports one real error as a cascade of
// confusing mismatches, and "( spanning a ” boundary" style interleave is not
// reliably an error in typography. Same-mark nesting (“ inside “ via an inner
// ‘ level, Jeremiah-style) is handled naturally by pushing every opener.
//
// English continuation convention: a multi-paragraph quotation re-opens “ at
// each paragraph start WITHOUT closing the previous one, and one final ” closes
// the lot. An opener at line start while the same mark is already open is
// therefore treated as a continuation and NOT pushed. This can hide a real
// unclosed “ that happens to precede a paragraph-initial “ — accepted; the
// alternative flags every multi-paragraph speech in the book.
//
// Single quotes: ’ doubles as the apostrophe, so a ’ with no ‘ open is NEVER
// flagged, and a possessive ’ can silently close a real ‘ (false negative,
// accepted — this mirrors uw-content-validation, which only reports ‘ excess).
const PAIRED_MARKS: ReadonlyArray<{ open: string; close: string; name: string; apostropheAmbiguous?: boolean }> = [
  { open: "“", close: "”", name: "double quotation mark" },
  { open: "‘", close: "’", name: "single quotation mark", apostropheAmbiguous: true },
  { open: "«", close: "»", name: "guillemet" },
  { open: "‹", close: "›", name: "single guillemet" },
  { open: "(", close: ")", name: "parenthesis" },
  { open: "[", close: "]", name: "square bracket" },
  { open: "{", close: "}", name: "brace" },
];

export function lintPairedPunctuation(verses: VerseRow[]): LintIssue[] {
  const issues: LintIssue[] = [];
  const sorted = [...verses].sort((a, b) => a.chapter - b.chapter || a.verse - b.verse);
  type Open = { ref: string; excerpt: string };
  const stacks = new Map<string, Open[]>();
  for (const { open } of PAIRED_MARKS) stacks.set(open, []);
  // True while only whitespace has been seen since the last PARAGRAPH break
  // (U+2029 from flattenVerseProse — \p/\b/\m/section, NOT a \q poetry line
  // break) — the position where a continuation re-opener is legal. Carries
  // ACROSS verse rows: the separator for a break sits at the tail of the
  // previous verse's prose. A chapter boundary is always a paragraph start
  // (its \p may live on a verse-0 row that is missing entirely — that case is
  // lintChapterOpeningMarkers' business, not a reason to mis-flag quotes).
  let atParagraphStart = true;
  let lastChapter = -1;
  for (const v of sorted) {
    const prose = flattenVerseProse(verseObjectsOf(v));
    const ref = `${v.chapter}:${v.verse}`;
    if (v.chapter !== lastChapter) {
      atParagraphStart = true;
      lastChapter = v.chapter;
    }
    for (let i = 0; i < prose.length; i++) {
      const ch = prose[i]!;
      const pairO = PAIRED_MARKS.find((p) => p.open === ch);
      const pairC = PAIRED_MARKS.find((p) => p.close === ch);
      if (pairO) {
        const stack = stacks.get(pairO.open)!;
        if (!(atParagraphStart && stack.length > 0)) {
          stack.push({ ref, excerpt: excerptAround(prose, i) });
        }
      } else if (pairC) {
        const stack = stacks.get(pairC.open)!;
        if (stack.length > 0) {
          stack.pop();
        } else if (!pairC.apostropheAmbiguous) {
          issues.push({
            check: PAIRED_PUNCTUATION_CHECK,
            bucket: "flag",
            ref,
            message: `closing ${pairC.close} has no matching opening ${pairC.open}: “${excerptAround(prose, i)}”.`,
          });
        }
      }
      // Openers stay transparent to paragraph start so a nested continuation
      // re-opening ("“ ‘" at a paragraph start) is recognized for BOTH levels.
      // A '\n' poetry line break neither sets nor clears the state.
      if (ch === "\u2029") atParagraphStart = true;
      else if (!pairO && !/[\s\u200B]/.test(ch)) atParagraphStart = false;
    }
  }
  for (const { open, close, name } of PAIRED_MARKS) {
    for (const o of stacks.get(open)!) {
      issues.push({
        check: PAIRED_PUNCTUATION_CHECK,
        bucket: "flag",
        ref: o.ref,
        message: `opening ${open} (${name}) is never closed — no matching ${close} found by the end of the book: “${o.excerpt}”.`,
      });
    }
  }
  return issues;
}

// Note/question/response text-quality problems (the subset of the verse checks
// that make sense inside a markdown-ish TSV text field). Punctuation-spacing
// is deliberately NOT run here: note text is full of markdown links, rc://
// URIs, and inline code whose punctuation would swamp the feed with false
// positives (uw-content-validation carries a long exception list for exactly
// this; we skip the check instead of porting the list).
const BAD_TEXT_COMBINATIONS = ["\\[\\[", "\\]\\]", "] (http", "] (.", "] (/"] as const;

// Doubled spaces and straight quotes are deliberately NOT checked here: the
// export normalizers auto-fix both in TSV prose cells (normalizeNoteText in
// tsvFormat.ts — normalizeNoteWhitespace + educateQuotes), and the charter at
// the top of this file keeps auto-fixed mechanical issues out of the lint.
// Verse text has no such normalizer, so the verse checks DO cover them.
function textFieldProblems(field: string): Array<{ check: LintCheckName; message: string }> {
  const out: Array<{ check: LintCheckName; message: string }> = [];
  for (const msg of invisibleCharProblems(field, true)) {
    out.push({ check: "Invisible character", message: msg });
  }
  // tC Create bug artifacts and space-broken markdown links, verbatim from
  // uw-content-validation BAD_CHARACTER_COMBINATIONS (a single \[ is legal).
  for (const combo of BAD_TEXT_COMBINATIONS) {
    const i = field.indexOf(combo);
    if (i !== -1) {
      out.push({
        check: "Bad character combination",
        message: `unexpected '${combo}': “${excerptAround(field, i)}” — ${combo.startsWith("]") ? "remove the space inside the markdown link" : "remove the stray backslashes"}.`,
      });
    }
  }
  // Curly-quote balance per field, with [ ] spans masked out first: an
  // Alternate-translation suggestion in brackets deliberately quotes a
  // FRAGMENT of the verse, opening “ without closing (e.g. GEN 2:18
  // `[…declared, “It is not good]` — measured: 5/5 sampled "unbalanced"
  // notes in the first corpus scan were this convention, not defects). Notes
  // don't span rows, so counting the remainder is safe (unlike verse text).
  // ’ doubles as the apostrophe, so only ‘ excess is reported, mirroring
  // uw-content-validation.
  const masked = field.replace(/\[[^\]]*\]/g, "");
  const count = (ch: string): number => masked.split(ch).length - 1;
  const dOpen = count("“");
  const dClose = count("”");
  if (dOpen !== dClose) {
    out.push({
      check: "Unbalanced quotation marks",
      message: `${dOpen} opening “ but ${dClose} closing ” outside of [ ] spans — add the missing mark or remove the extra one.`,
    });
  }
  const sOpen = count("‘");
  const sClose = count("’");
  if (sOpen > sClose) {
    out.push({
      check: "Unbalanced quotation marks",
      message: `${sOpen} opening ‘ but only ${sClose} closing ’ outside of [ ] spans — add the missing closing mark.`,
    });
  }
  return out;
}

// True when a reference parses (used to keep lint robust to odd inputs).
export function refSortable(ref: string): boolean {
  return parseRefOrderKey(ref) !== null;
}
