// Smart verse-content rewriter for find/replace and inline text edits.
//
// The naive rewrite path collapses the whole verse to a single text token —
// which destroys every `\w` word AND every `\zaln-s` alignment milestone, so
// the aligner ends up with neither targets to drag nor any alignment to
// re-use. This module tries harder, in two tiers:
//
//   1. Preserve path. When the change spans full words and the find/replace
//      strings have matching word counts, rewrite each affected `\w` leaf's
//      text in place. Surrounding (and even containing) `\zaln-s` milestones
//      are untouched.
//   2. Localized rewrite. When the preserve conditions don't hold, drop
//      ONLY the top-level nodes (milestones / bare words / text segments)
//      whose raw text overlaps the change range. Milestones outside the
//      range round-trip verbatim; affected milestones are split into
//      before/after halves around the change, so even partially-preserved
//      milestones keep their source alignment for the surviving children.
//
// Pure insertions (oldLen === 0) and pure deletions (newSubstring === "")
// flow through the localized rewrite path too.

import { foldAcrosticHeadings, unfoldAcrosticHeadings, isTsMilestone, normalizeEditable, isInFlowMarker, isCharacterWrapper, isAcrosticHeading, isHeaderLabelNode, isWordLabelNode, isSpeakerLabelNode, headerLabelText, rewriteHeaderLabel, liftMarkerText, extractPlainText, extractEditableText, noteHasTrailingSpace } from "./usfm.ts";
import { reassembleAlignment } from "./alignmentReassembly.ts";
import { nfc } from "./hebrew.ts";
import { hoistOpeningPunctuation, concatVerseText, OPENING_PUNCT_RE } from "./openingPunct.ts";
import { WORD_CHAR, WORD_RUN_RE } from "./wordRun.ts";
import { curlifyString } from "./curlyQuotes.ts";

export interface SmartReplaceResult {
  content: unknown;
  plainText: string;
  preservedAlignment: boolean;
  // Set when the dropped-marker-chip guard overrode the captured layout and
  // restored the baseline's paragraph/poetry marks (#606). The save path
  // surfaces this to the translator, because the override can also revert a
  // deliberate marker removal — see markerCaptureLooksDropped.
  markerCaptureGuarded?: boolean;
  // Set when the edit was refused because it would change or drop a `\sp`
  // label written as words (withWordLabelsAsText, #1350): `content` is the
  // input, unchanged, and nothing should be saved. `labelRefusedReason` says
  // why, for the message the translator sees.
  labelRefused?: boolean;
  labelRefusedReason?: LabelRefusalReason;
}

// Why withWordLabelsAsText refused an edit (#1350):
//   "line-breaks"  a line break was added or removed in a verse with a label;
//   "label-moved"  a line break moved, so a label would no longer sit between
//                  the same words (or a word would cross it);
//   "label-shape"  the verse has a label that is not followed by a line break,
//                  so no edit to it can keep the label in place;
//   "label-lost"   the edit would drop a label or change its text (#1354).
export type LabelRefusalReason = "line-breaks" | "label-moved" | "label-shape" | "label-lost";

// The words a refusal toast gives for each reason ("Not saved: this edit in
// SNG 1:4 UST <this>.").
export function labelRefusalText(reason: LabelRefusalReason | undefined): string {
  switch (reason) {
    case "line-breaks":
      return "would move a speaker label (a line break added or removed in a verse with a speaker label can't be saved yet)";
    case "label-shape":
      return "is in a verse whose speaker label has no line break after it (such a verse can't be edited here yet)";
    case "label-lost":
      return "would remove or change a speaker label";
    default:
      return "would move a speaker label, or a word to the other side of it";
  }
}

interface Leaf {
  node: Record<string, unknown>;
  start: number;
  end: number;
  // 0 = top-level child of verseObjects. > 0 = nested inside a milestone /
  // wrapper. Top-level text leaves can be split mid-character by the
  // localized rewrite; nested leaves are dropped whole, so a partial
  // overlap on a nested leaf loses text.
  depth: number;
}

function walkLeaves(verseObjects: unknown[]): { raw: string; leaves: Leaf[] } {
  const leaves: Leaf[] = [];
  let pos = 0;
  const walk = (nodes: unknown[], depth: number) => {
    for (const n of nodes ?? []) {
      const o = n as Record<string, unknown> | null;
      if (!o) continue;
      const text = o["text"];
      if (typeof text === "string") {
        leaves.push({ node: o, start: pos, end: pos + text.length, depth });
        pos += text.length;
      }
      const children = o["children"];
      if (Array.isArray(children)) walk(children, depth + 1);
    }
  };
  walk(verseObjects, 0);
  return { raw: leaves.map((l) => String(l.node["text"])).join(""), leaves };
}

function normalize(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function rebuildRaw(verseObjects: unknown[]): string {
  const parts: string[] = [];
  const walk = (nodes: unknown[]) => {
    for (const n of nodes ?? []) {
      const o = n as Record<string, unknown> | null;
      if (!o) continue;
      const text = o["text"];
      if (typeof text === "string") parts.push(text);
      const children = o["children"];
      if (Array.isArray(children)) walk(children);
    }
  };
  walk(verseObjects);
  return parts.join("");
}

function isWordLeaf(node: Record<string, unknown>): boolean {
  return node["type"] === "word" && node["tag"] === "w";
}

// WORD_CHAR / WORD_RUN_RE (the engine's word pattern) live in wordRun.ts, one
// copy shared with alignmentReassembly.ts and curlyVerse.ts (#1301).

// Re-tokenize a plain string into a flat verseObjects-style array. Each
// word run becomes a `\w` node so the aligner has draggable targets;
// whitespace AND punctuation ride along as `text` nodes. Without
// excluding punctuation, inserting a bare `{` (or any non-letter char)
// between two existing words produces a `\w {\w*` token that shows up
// as a draggable alignment chip. Used only when the smart path bails.
export function tokenizePlainText(text: string): unknown[] {
  const out: unknown[] = [];
  const occByWord = new Map<string, number>();
  let last = 0;
  for (const m of text.matchAll(WORD_RUN_RE)) {
    const start = m.index ?? 0;
    if (start > last) {
      out.push({ type: "text", text: text.slice(last, start) });
    }
    const word = m[0];
    const occ = (occByWord.get(word) ?? 0) + 1;
    occByWord.set(word, occ);
    out.push({
      type: "word",
      tag: "w",
      text: word,
      occurrence: String(occ),
      occurrences: "1",
    });
    last = start + word.length;
  }
  if (last < text.length) {
    out.push({ type: "text", text: text.slice(last) });
  }
  return out;
}

// Inline paragraph / poetry / blank / chunk markers, surfaced as visible
// literal "\p" / "\q1" / "\ts\*" tokens in the active-verse contenteditable
// AND recognized in bare text by the aligner. Two alternation branches:
//
//   1. Digit-bearing forms (`pi1-3`, `q1-4`, `qm1-3`): a numeric suffix makes
//      the marker unambiguous — no longer marker can extend it — so it's
//      recognized even when typed glued to the next word (`\q2destroy` →
//      marker `\q2` + "destroy"). This is the gap that left a hand-typed,
//      button-less marker sitting as literal text.
//   2. Bare forms (`pmo`, `pmc`, `pmr`, `cls`, `pm`, `po`, `pr`, `mi`, `nb`,
//      `pc`, `pi`, `qm`, `p`, `m`, `q`, `b`, `ts\*`): these keep the
//      `(?=\s|$|[^a-z0-9])` boundary, because several are a PREFIX of a longer
//      marker — bare `\q` must NOT bite into `\qa`/`\qr` (acrostic/right-
//      aligned, not in this set) nor `\qm`; `\p` must not bite into `\pi`/`\pc`/
//      `\pm`/`\pmo`/`\po`/`\pr`; `\pm` not into `\pmo`/`\pmc`/`\pmr`; `\m` not
//      into `\mi`. Longest-first ordering (`pmo`/`pmc`/`pmr`/`cls` before `pm`/
//      `po`/`pr`, `mi` before `m`, `pi`/`pc` before `p`, `qm` before `q`) keeps
//      the boundary picking the full marker. `ts\\\*` matches the literal
//      `\ts\*` chunk milestone.
//
// The bare set MUST stay in lockstep with PARAGRAPH_TAGS (usfm.ts) — a marker
// listed there but missing here is re-tokenized into a `\w` word on the edit
// round-trip (the `\pmo` bug, #702). marker.test.mjs asserts every
// PARAGRAPH_TAG is recognized here.
//
// The optional trailing \s is consumed (both branches) so the marker token
// doesn't leave a stranded space between marker and following text.
//
// The list family (`\li1`-`\li4`, `\lim1`-`\lim4` digit forms; `\li`, `\lim`,
// `\lh`, `\lf` bare forms) is included for #709 — usfm-js emits them with no
// `type`, so liftMarkerText normalizes them to `type:"paragraph"` markers and
// they must be recognized here too. `\lim*` goes before `\li*` (longest-first)
// so `\lim1`/`\lim` isn't mis-split into `\li` + "m…"; bare `\li` keeps the
// boundary so it can't bite into `\lim`/`\li1`.
const MARKER_TOKEN_RE =
  /\\((?:pi[1-3]|lim[1-4]|li[1-4]|q[1-4]|qm[1-3])|(?:pmo|pmc|pmr|cls|pm|po|pr|lim|lh|lf|li|mi|nb|pc|pi|qm|p|m|q|b|ts\\\*)(?=\s|$|[^a-z0-9]))\s?/g;

// usfm-js distinguishes "paragraph" markers (\p, \m, \mi, \nb, \pi*,
// \pc, \b) from "quote" markers (\q, \q1..q4, \qm*) using different
// `type` fields on the parsed node. `\ts\*` is parsed as `{tag:"ts",
// content:"\\*"}` with no `type` field. Mirror those shapes here so
// re-emitted markers round-trip through usfm.toUSFM in their original
// form.
function nodeForMarker(tag: string): unknown {
  if (tag === "ts\\*") {
    // Emit the shape usfm-js 3.5.0 ITSELF parses `\ts\*` into — the whole marker
    // in the tag. Do NOT "restore" the legacy `{tag:"ts", content:"\\*"}` here:
    // usfm-js renders that as `\ts \*` (with a space), which is invalid USFM, and
    // neither repairTsMarker nor STANDALONE_MARKER_RE in api/src/usfmFormat.ts
    // matches it — so it is neither repaired nor put on its own line, and the
    // broken form ships to DCS on the next nightly export. This became reachable
    // when isInFlowMarker started matching real `\ts\*` nodes: reconcileMarkers
    // now drops and re-mints them, where before it left them untouched.
    return { tag: "ts\\*" };
  }
  const type =
    tag === "q" || /^q[1-4]$/.test(tag) || /^qm[1-3]?$/.test(tag) ? "quote" : "paragraph";
  return { type, tag };
}

// Tokenize editable text that may contain inline marker tokens (\p, \q1,
// \b ...) into a flat verseObjects-style array. Each marker becomes a
// `{type, tag}` node with the right type for its USFM class — the same
// shape the importer / usfm-js produce — so localized rewrites that
// consume this output keep markers in document position. Between
// markers, the segment is fed through tokenizePlainText so word runs
// become `\w` leaves and the aligner still has draggable targets. When
// the input has no markers, the behavior is identical to
// tokenizePlainText.
export function tokenizeEditableText(text: string): unknown[] {
  // Strip zero-width spaces (U+200B). The active-verse editor uses them
  // as caret placeholders in empty marker-led blocks (renderEditableHTML
  // emits `&#8203;`), but they're rendering artifacts, not content —
  // capturing them into the saved verseObjects would accumulate junk on
  // every save and (worse) block marker drift to the next verse.
  const cleaned = text.replace(/​/g, "");
  const out: unknown[] = [];
  let last = 0;
  const re = new RegExp(MARKER_TOKEN_RE.source, MARKER_TOKEN_RE.flags);
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const start = m.index;
    if (start > last) {
      for (const node of tokenizePlainText(cleaned.slice(last, start))) out.push(node);
    }
    const tag = m[1];
    out.push(nodeForMarker(tag));
    last = start + m[0].length;
    if (m[0].length === 0) re.lastIndex++;
  }
  if (last < cleaned.length) {
    for (const node of tokenizePlainText(cleaned.slice(last))) out.push(node);
  }
  return out;
}

// Strip USFM marker tokens from a string so positions in editable text
// can be mapped to positions in raw verseObjects text (which has no
// markers — they're position-anchor nodes with no text payload). Used
// in localizedRewriteVerse to remap pure-insertion positions when
// markers are present in the baseline.
//
// A line marker is a word separator, so dropping it must never FUSE the
// tokens on either side. `word\q2 next` (a word directly before the marker —
// the shape captured when a word milestone abuts the marker node with no
// intervening space, e.g. after the translator moves a poetic line break)
// would collapse to `wordnext`: one glued token instead of two. That
// miscounts every word-anchor downstream — markerSignature / reconcileMarkers
// place markers by words-before, and smartEditVerse diffs the stripped streams
// — so a later marker lands a word early and a word jumps across the line
// break (Perry's "no space between the word and the \q marker" report).
//
// Bridge with a single space ONLY when the join would tokenize as ONE
// WORD_RUN_RE run (joinWouldFuse); collapse to "" otherwise. That covers the
// letter-on-both-sides case AND the intra-word connectors that reach across
// the seam: `walkede’\q2 and` glues to `walkede’and` — one token — so the
// LETTER_RE-only test used here before let an edit against the \q2 chip fuse
// the UNTOUCHED next word into the edited one (both alignments destroyed,
// marker relocated). Separator-punctuation-adjacent markers (`says,\q2`,
// `them.\q1`) keep collapsing to "" — the comma/period already separates the
// words, so a bare "" doesn't miscount, and preserving it avoids churning
// marker-adjacent spacing into the stored tree on every edit. Every consumer
// tolerates the inserted space: word counts and mapStrippedPosToRaw (collapses
// whitespace runs on both sides) are whitespace-insensitive, and
// smartEditVerse wraps the result in normalizeEditable.
function stripMarkerTokens(text: string): string {
  return text.replace(MARKER_TOKEN_RE, (match: string, _tag: string, offset: number) => {
    const left = text.slice(Math.max(0, offset - 2), offset);
    const right = text.slice(offset + match.length, offset + match.length + 2);
    return joinWouldFuse(left, right) ? " " : "";
  });
}

// Would gluing `left + right` (the text on either side of a removed marker)
// bind the chars at the seam into ONE WORD_RUN_RE token? A letter pair is the
// obvious case, but intra-word connectors reach across too: `walkede’` + `and`
// tokenizes as `walkede’and` (apostrophe binds two letter runs, mirroring
// snapDiffToWordBoundaries' connector rule) and `300` + `,000` as `300,000`
// (grouping comma — but ONLY between digits, so `says,` + `and` stays two
// tokens). Decide by actually tokenizing a 2-char window on each side of the
// seam — WORD_RUN_RE itself is the ground truth, so this can't drift from its
// connector rules the way a hand-written char-class check did. Two chars
// suffice: every binding decision involves at most the seam char plus one
// char beyond it on each side.
//
// MIRRORED in alignmentReassembly.ts (rebuildRaw) — the two must agree on when
// a marker separates words, or GATE 1's old-token count diverges from the
// caller's stripped streams. Change both together.
function joinWouldFuse(left: string, right: string): boolean {
  const l = left.slice(-2);
  const joined = l + right.slice(0, 2);
  for (const m of joined.matchAll(WORD_RUN_RE)) {
    const start = m.index ?? 0;
    if (start < l.length && start + m[0].length > l.length) return true;
  }
  return false;
}

// Letters / marks / numbers count as "core" word content — mirrors
// api/src/importParsers.ts:LETTER_RE so the client-side normalize pass
// agrees with the server importer about which trailing chars belong
// inside a `\w` token. Numbers matter because the UST writes literal
// counts (`\w 30\w*`) for measurements.
const LETTER_RE = /[\p{L}\p{M}\p{N}]/u;

function splitWordPunctuation(text: string): { leading: string; core: string; trailing: string } {
  const first = text.search(LETTER_RE);
  if (first < 0) return { leading: text, core: "", trailing: "" };
  let last = first;
  for (let i = text.length - 1; i >= first; i--) {
    if (LETTER_RE.test(text[i])) {
      last = i;
      break;
    }
  }
  return {
    leading: text.slice(0, first),
    core: text.slice(first, last + 1),
    trailing: text.slice(last + 1),
  };
}

// Strip leading / trailing non-letter characters off a `\w` token's text,
// emitting them as adjacent text nodes. Mirrors the server-side
// `normalizeWordPunctuation` in api/src/importParsers.ts so the client
// produces the same shape the importer would have. Runs at the end of
// `smartEditVerse` as defense-in-depth — even if every code path here
// stays punct-clean by construction, this guarantees no `\w` carrying a
// leading quote or trailing dash ever lands in D1 via the save path.
// Also rehabilitates legacy rows that pre-date the import-time fix:
// the user's next save normalizes them.
//
// Walks recursively into children (zaln-s milestones, \qs wrappers).
function normalizeWordPunctuation(verseObjects: unknown[]): unknown[] {
  if (!Array.isArray(verseObjects)) return verseObjects;
  return verseObjects.flatMap((n) => normalizeNode(n));
}

function normalizeNode(node: unknown): unknown[] {
  if (!node || typeof node !== "object") return [node];
  const o = node as Record<string, unknown>;
  if (o["type"] === "word" && o["tag"] === "w" && typeof o["text"] === "string") {
    const text = o["text"];
    const split = splitWordPunctuation(text);
    if (split.leading === "" && split.trailing === "") return [node];
    const out: unknown[] = [];
    if (split.leading) out.push({ type: "text", text: split.leading });
    if (split.core) out.push({ ...o, text: split.core });
    if (split.trailing) out.push({ type: "text", text: split.trailing });
    return out;
  }
  if (Array.isArray(o["children"])) {
    return [{ ...o, children: (o["children"] as unknown[]).flatMap((c) => normalizeNode(c)) }];
  }
  return [node];
}

// Lift any node marked with `__edited` out of every enclosing `\zaln-s`
// ancestor. The marked word becomes a bare `\w` (unaligned) at the
// position the surrounding milestone used to occupy, with the milestone
// split into pre/post halves around it. Non-`\zaln-s` wrappers (`\qs`,
// `\f`, `\p`, etc.) are NOT split — a bare `\w` inside `\qs` but outside
// `\zaln-s` is already unaligned in alignment.ts' state model. The
// `__edited` sentinel is replaced with `__lifted` so outer-level
// `\zaln-s` ancestors keep splitting around the same node; both
// markers are stripped by `stripLiftedMarkers` at the end.
function liftEditedOutOfZaln(nodes: unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const node of nodes) {
    if (!node || typeof node !== "object") {
      out.push(node);
      continue;
    }
    const o = node as Record<string, unknown>;
    if (o["__edited"]) {
      const { __edited: _drop, ...rest } = o as Record<string, unknown> & { __edited?: unknown };
      (rest as Record<string, unknown>)["__lifted"] = true;
      out.push(rest);
      continue;
    }
    if (Array.isArray(o["children"])) {
      const processed = liftEditedOutOfZaln(o["children"] as unknown[]);
      if (o["tag"] === "zaln") {
        // Split processed children around any node marked __lifted; each
        // such node pops up to our level. Surrounding spans become
        // separate copies of this milestone.
        let segment: unknown[] = [];
        const flush = () => {
          if (segment.length > 0) {
            out.push({ ...o, children: segment });
            segment = [];
          }
        };
        for (const child of processed) {
          if (child && typeof child === "object" && (child as Record<string, unknown>)["__lifted"]) {
            flush();
            out.push(child); // keep __lifted so an outer \zaln-s also splits
          } else {
            segment.push(child);
          }
        }
        flush();
      } else {
        // Non-\zaln-s wrapper — children stay nested. Any __lifted child
        // inside a non-zaln wrapper is already structurally unaligned;
        // the marker is no longer load-bearing and stripLiftedMarkers
        // will clear it.
        out.push({ ...o, children: processed });
      }
    } else {
      out.push(node);
    }
  }
  return out;
}

// Strip leftover `__lifted` markers from a fully-processed tree.
function stripLiftedMarkers(nodes: unknown[]): unknown[] {
  return nodes.map((n) => {
    if (!n || typeof n !== "object") return n;
    const { __lifted: _drop, ...rest } = n as Record<string, unknown> & { __lifted?: unknown };
    if (Array.isArray((rest as Record<string, unknown>)["children"])) {
      (rest as Record<string, unknown>)["children"] = stripLiftedMarkers(
        (rest as Record<string, unknown>)["children"] as unknown[],
      );
    }
    return rest;
  });
}

// Rewrite a regex so literal-space chars in the source match `\s+`. Used
// when re-running a plain-text-derived regex against the unnormalized
// `raw` concatenation of leaf text, which may contain `\n` (e.g. before
// `{...}` word-additions) where plain text has a single space.
function relaxWhitespace(regex: RegExp): RegExp {
  const flags = regex.flags.includes("g") ? regex.flags : regex.flags + "g";
  try {
    return new RegExp(regex.source.replace(/ /g, "\\s+"), flags);
  } catch {
    // Raw user patterns (regex-mode Find & Replace) flow through here too,
    // and the blind space rewrite can produce an invalid pattern (`son {2}of`
    // → `son\s+{2}of`, "nothing to repeat"). Fall back to the original; if
    // it then misses in raw, the caller's no-match path tokenizes flat.
    return new RegExp(regex.source, flags);
  }
}

// Find the Nth (1-based) occurrence of `regex` in `text`. Returns null if
// fewer than `n` matches exist.
function nthMatchIn(text: string, regex: RegExp, n: number): { index: number; length: number } | null {
  const local = new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : regex.flags + "g");
  let m: RegExpExecArray | null;
  let count = 0;
  while ((m = local.exec(text)) !== null) {
    count++;
    if (count === n) return { index: m.index, length: m[0].length };
    if (m[0].length === 0) local.lastIndex++;
  }
  return null;
}

// Count how many matches of `regex` appear in `text` strictly before
// position `before`. The active match's plain-text position lets us derive
// "this is the Nth occurrence" without re-running the entire verse search.
function countMatchesBefore(text: string, regex: RegExp, before: number): number {
  const local = new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : regex.flags + "g");
  let n = 0;
  let m: RegExpExecArray | null;
  while ((m = local.exec(text)) !== null) {
    if (m.index >= before) break;
    n++;
    if (m[0].length === 0) local.lastIndex++;
  }
  return n;
}

// Deep-clone the verseObjects tree so callers can swap content without
// mutating shared state.
function cloneVerseObjects(verseObjects: unknown[]): unknown[] {
  return JSON.parse(JSON.stringify(verseObjects)) as unknown[];
}

interface ParentLeaf {
  node: Record<string, unknown>;
  parent: unknown[];
  index: number;
  start: number;
  end: number;
}

// Like walkLeaves, but records each text leaf's parent array + index so the
// caller can splice new siblings in. Position is the running raw-text offset,
// matching walkLeaves / rebuildRaw ordering.
function walkLeavesWithParents(verseObjects: unknown[]): ParentLeaf[] {
  const leaves: ParentLeaf[] = [];
  let pos = 0;
  const walk = (nodes: unknown[]) => {
    for (let i = 0; i < nodes.length; i++) {
      const o = nodes[i] as Record<string, unknown> | null;
      if (!o) continue;
      const text = o["text"];
      if (typeof text === "string") {
        leaves.push({ node: o, parent: nodes, index: i, start: pos, end: pos + text.length });
        pos += text.length;
      }
      const children = o["children"];
      if (Array.isArray(children)) walk(children);
    }
  };
  walk(verseObjects);
  return leaves;
}

// Split a string into the runs of non-word text surrounding each word run.
// For N words returns N+1 gaps: gap[0] leads the first word, gap[i] sits
// between word i-1 and word i, gap[N] trails the last word. Pairs with
// WORD_RUN_RE so the gaps are exactly the punctuation/whitespace the aligner
// does NOT treat as draggable.
function nonWordGaps(text: string): string[] {
  const gaps: string[] = [];
  let last = 0;
  for (const m of text.matchAll(WORD_RUN_RE)) {
    gaps.push(text.slice(last, m.index ?? 0));
    last = (m.index ?? 0) + m[0].length;
  }
  gaps.push(text.slice(last));
  return gaps;
}

// Drop pure empty-text leaves (`{type:"text", text:""}`) the relayout may have
// left behind when one gap absorbed several original text leaves.
function pruneEmptyText(nodes: unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const n of nodes) {
    const o = n as Record<string, unknown> | null;
    if (o && o["type"] === "text" && o["text"] === "" && !o["children"]) continue;
    if (o && Array.isArray(o["children"])) out.push({ ...o, children: pruneEmptyText(o["children"] as unknown[]) });
    else out.push(n);
  }
  return out;
}

// A line-break marker whose sides the punctuation relayout must respect: an
// in-flow `\q*`/`\p`/`\b` node that is not a content wrapper (no children, no
// end tag). It may carry text: usfm-js parks a line-leading opener on it
// (ZEC 1:14 ULT `\q1 “I`), and that text follows the line break.
// A `\ts\*` counts too, on purpose (#1315): the plain text puts a space at a
// bare `\ts\*` as at a `\q1`, so the split is what saves the text that was
// typed. Left out, `say, \ts\* “I` -> `say; “I` wrote the opener before the
// `\ts\*` and saved `say; “ I`. A `\ts\*` inside a split possessive still
// makes the relayout bail, but find can't reach that: the plain text reads
// `Yahweh’ s` there, and the fallback keeps the marker and the alignment.
function isLineBreakMarkerNode(node: unknown): boolean {
  if (!isInFlowMarker(node) || isCharacterWrapper(node)) return false;
  const o = node as Record<string, unknown>;
  if (Array.isArray(o["children"]) && o["children"].length > 0) return false;
  if (typeof o["endTag"] === "string" && o["endTag"] !== "") return false;
  return true;
}

// True when a line-break marker sits strictly inside raw [rawStart, rawEnd).
function rangeHoldsLineBreak(nodes: unknown[], rawStart: number, rawEnd: number): boolean {
  let pos = 0;
  let found = false;
  const walk = (arr: unknown[]) => {
    for (const n of arr) {
      if (found) return;
      const o = n as Record<string, unknown> | null;
      if (!o) continue;
      if (isLineBreakMarkerNode(o) && pos > rawStart && pos < rawEnd) found = true;
      if (typeof o["text"] === "string") pos += (o["text"] as string).length;
      if (Array.isArray(o["children"])) walk(o["children"] as unknown[]);
    }
  };
  walk(nodes);
  return found;
}

// Raw offset of every line-break marker, in document order.
function lineBreakOffsets(nodes: unknown[]): number[] {
  const out: number[] = [];
  let pos = 0;
  const walk = (arr: unknown[]) => {
    for (const n of arr) {
      const o = n as Record<string, unknown> | null;
      if (!o) continue;
      if (isLineBreakMarkerNode(o)) out.push(pos);
      if (typeof o["text"] === "string") pos += (o["text"] as string).length;
      if (Array.isArray(o["children"])) walk(o["children"] as unknown[]);
    }
  };
  walk(nodes);
  return out;
}

// A copy of top-level `nodes` with the text of each line-break marker whose
// text overlaps raw [rawStart, rawEnd) moved to a text node right after it
// (liftMarkerText's split, for those markers only); null when there is none.
function liftLineBreakTextInRange(nodes: unknown[], rawStart: number, rawEnd: number): unknown[] | null {
  let pos = 0;
  let changed = false;
  const out: unknown[] = [];
  for (const n of nodes) {
    const start = pos;
    pos += rebuildRaw([n]).length;
    const o = n as Record<string, unknown> | null;
    const text = o && typeof o["text"] === "string" ? (o["text"] as string) : "";
    if (o && text !== "" && isLineBreakMarkerNode(o) && !isAcrosticHeading(o) && start < rawEnd && pos > rawStart) {
      const { text: _text, ...rest } = o;
      out.push(rest, { type: "text", text });
      changed = true;
    } else {
      out.push(n);
    }
  }
  return changed ? out : null;
}

// Split a new gap's text at a line break, given the old gap's text before and
// after it (#1309). Keep the part the replace did not change on its old side:
// when the new gap still ends with the old after-text (`, “` against `:␤ | “`)
// that stays after the break; else when it still starts with the old
// before-text (`—␤ | “` -> `— ‘`, a line-ending dash) that stays before it.
// When both sides changed, closing punctuation goes before the break and the
// rest after it (splitGapAtMarker). Whitespace matches whitespace: raw holds
// `\n` where the find/replace text holds a space. The `\n` is then saved as
// that space (`:␤` -> `, `); the export's normalizeUsfmFormatting puts the
// marker on its own line and drops the space, so the USFM does not change
// (checked for `\q1` and `\p`, #1315). When nothing followed the old break,
// opening punctuation that leads the new gap's last run without whitespace
// (it leads the next line's first word) goes after the break with whatever
// follows it in that run, and everything else stays before it as before:
// `:␤ |` -> `: “` gives `: | “`, `: “—` gives `: | “—` (#1315), while `—␤ |`
// -> `,— ` keeps the line-ending dash before the break (review of #1309), and
// so does an opener with a space after it.
function splitGapAtOldMarker(gap: string, oldBefore: string, oldAfter: string): { before: string; after: string } {
  if (oldAfter === "") {
    const run = gap.length - (gap.match(/\S*$/u)?.[0].length ?? 0);
    const opener = gap.slice(run).search(OPENING_PUNCT_RE);
    const cut = opener < 0 ? gap.length : run + opener;
    return { before: gap.slice(0, cut), after: gap.slice(cut) };
  }
  // Compare UTF-16 unit by unit, as the slices are cut: a character outside the
  // BMP (`😀`) is two units.
  const same = (a: string, b: string) => {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && !(/\s/.test(a[i]) && /\s/.test(b[i]))) return false;
    return true;
  };
  const cut = gap.length - oldAfter.length;
  if (cut >= 0 && same(gap.slice(cut), oldAfter)) return { before: gap.slice(0, cut), after: gap.slice(cut) };
  const { closing, rest } = splitGapAtMarker(gap);
  // An empty before-text matches every gap, and at the seam `say\q1 “I` it put
  // all of `, ‘` after the break (#1315). There closing punctuation the gap
  // starts with goes before the break; whitespace alone stays after it.
  if (oldBefore === "") return /\S/u.test(closing) ? { before: closing, after: rest } : { before: "", after: gap };
  if (gap.length >= oldBefore.length && same(gap.slice(0, oldBefore.length), oldBefore)) {
    return { before: gap.slice(0, oldBefore.length), after: gap.slice(oldBefore.length) };
  }
  return { before: closing, after: rest };
}

// Punctuation-only relayout. Precondition: within [rawStart, rawEnd] the `\w`
// words are UNCHANGED (same texts, 1:1) and only the surrounding punctuation /
// whitespace differs — a translator wrapping an already-aligned phrase in
// brackets / parentheses / quotes (MIC 5:14 `the {poles … goddess} Asherah`).
// Keep every `\w` leaf (and therefore every enclosing `\zaln` milestone) exactly
// where it is, and re-lay the new punctuation: write each gap's text into the
// first existing text leaf of that gap (emptying any extras), and splice a new
// text node beside the boundary word for a leading / trailing gap that has no
// text leaf inside the range. The words never move, so their alignment survives.
//
// Words are matched as WORD UNITS, as relayoutUnchangedWords does: consecutive
// `\w` leaves plus the connector text between them that together equal one
// WORD_RUN_RE token of `replaceText`. ZEC stores `Yahweh’s` as `\w Yahweh\w*’\w
// s\w*` (#1304); the `’` leaf inside the unit is kept, not overwritten with a
// gap. When every unit is one leaf this is the plain 1:1 walk.
//
// A gap that holds a line break (`\q1`, `\p`, with or without text of its own)
// is split at it (#1309): the text before the break goes into the gap's first
// leaf before it, the text after into the marker's own text or the first leaf
// after it, each spliced in beside the marker when the gap has no such leaf
// (splitGapAtOldMarker picks the split). Writing the whole gap into its first
// leaf moved a line-leading `“` to the end of the previous line. The self-check
// below can't catch that (raw reads the same on either side of a marker), so
// the split has to be right by construction. Returns null (the caller falls
// through) when the leaves don't spell `replaceText`'s words, a line break sits
// inside a word or carries a word, or the rebuilt range isn't `replaceText`.
function relayoutPunctuation(
  input: unknown[],
  rawStart: number,
  rawEnd: number,
  replaceText: string,
): SmartReplaceResult | null {
  // Work on a copy: on a bail the caller's tree must be untouched, because the
  // caller falls through to other paths with it.
  const verseObjects = cloneVerseObjects(input);
  const oldRaw = rebuildRaw(verseObjects);
  const expectedRaw = oldRaw.slice(0, rawStart) + replaceText + oldRaw.slice(rawEnd);
  // Text leaves (as walkLeavesWithParents) plus line-break markers with no
  // text, as zero-width entries, so a gap can be split at them.
  type Item = ParentLeaf & { marker: boolean };
  const items: Item[] = [];
  let pos = 0;
  const walk = (nodes: unknown[]) => {
    for (let i = 0; i < nodes.length; i++) {
      const o = nodes[i] as Record<string, unknown> | null;
      if (!o) continue;
      const marker = isLineBreakMarkerNode(o);
      const text = o["text"];
      const len = typeof text === "string" ? text.length : 0;
      if (typeof text === "string" || marker) items.push({ node: o, parent: nodes, index: i, start: pos, end: pos + len, marker });
      pos += len;
      const children = o["children"];
      if (Array.isArray(children)) walk(children);
    }
  };
  walk(verseObjects);
  // A line break strictly inside the range splits its gap. One at the range
  // start (the match begins with the marker's own text) is an ordinary leaf.
  const splitsGap = (it: Item) => it.marker && it.start > rawStart && it.start < rawEnd;
  const affected = items.filter((l) => splitsGap(l) || (l.start < rawEnd && l.end > rawStart));
  const newWords = [...replaceText.matchAll(WORD_RUN_RE)].map((m) => m[0]);
  const gaps = nonWordGaps(replaceText);
  const textNode = (text: string) => ({ type: "text", text });
  const insertions: { parent: unknown[]; index: number; node: unknown }[] = [];

  // Walk the range once, collecting each gap's leaves and markers; write after.
  const gapItems: Item[][] = [[]];
  const unitFirst: Item[] = []; // first `\w` leaf of each unit
  let lastWord: Item | null = null;
  let wi = 0; // units consumed so far → gaps[wi] is the gap before the next unit
  let inUnit = false; // inside a multi-leaf word unit
  let acc = ""; // text of the current unit so far
  for (const leaf of affected) {
    const text = typeof leaf.node["text"] === "string" ? String(leaf.node["text"]) : "";
    if (splitsGap(leaf)) {
      // A break inside a word unit, or a marker carrying a word, is not a
      // punctuation-only gap.
      if (inUnit || [...text.matchAll(WORD_RUN_RE)].length > 0) return null;
      gapItems[wi].push(leaf);
    } else if (isWordLeaf(leaf.node)) {
      if (!inUnit) {
        if (wi >= newWords.length) return null;
        unitFirst[wi] = leaf;
        inUnit = true;
        acc = text;
      } else {
        acc += text; // the `s` of `Yahweh’s`
      }
      if (acc === newWords[wi]) {
        inUnit = false;
        lastWord = leaf;
        wi++;
        gapItems[wi] = [];
      } else if (!newWords[wi].startsWith(acc)) return null;
    } else if (inUnit) {
      // Connector inside the unit (the `’` of `Yahweh’s`): keep it as is.
      acc += text;
      if (!newWords[wi].startsWith(acc)) return null;
    } else {
      gapItems[wi].push(leaf);
    }
  }
  if (inUnit || wi !== newWords.length) return null;

  const setText = (list: Item[], text: string): boolean => {
    if (list.length === 0) return false;
    list.forEach((it, k) => (it.node["text"] = k === 0 ? text : ""));
    return true;
  };
  const textOf = (list: Item[]) => list.map((it) => String(it.node["text"])).join("");
  for (let g = 0; g <= wi; g++) {
    const entries = gapItems[g];
    const gap = gaps[g] ?? "";
    const firstBreak = entries.findIndex(splitsGap);
    if (firstBreak < 0) {
      if (setText(entries, gap) || !gap) continue;
      // No text leaf in range for this gap: splice it before the unit's first
      // word (the opening "{"), or after the last word for the trailing gap
      // (the closing "}").
      if (g < newWords.length) insertions.push({ parent: unitFirst[g].parent, index: unitFirst[g].index, node: textNode(gap) });
      else if (lastWord) insertions.push({ parent: lastWord.parent, index: lastWord.index + 1, node: textNode(gap) });
      continue;
    }
    // Split at the first break. Everything after it that holds text (a
    // marker's own text included: it follows its line break) is the "after"
    // side, so consecutive breaks (`\p \q1`) act as one. Text between two
    // breaks, a shape the samples don't have, joins the after-text: every
    // marker is kept, which beats bailing to the localized rewrite.
    // Whitespace alone between two breaks is emptied and left out of the
    // after-text (#1315): usfm-js makes a `"\n"` leaf from a blank line after
    // `\p` (`,␤ \p ␤ \q1 “`), and writing the after-text into that leaf put
    // the opener on the `\p` line, off the `\q1` line it leads. The gap's
    // space goes before the first break instead.
    let lastBreak = firstBreak;
    entries.forEach((it, k) => {
      if (splitsGap(it)) lastBreak = k;
    });
    const beforeItems = entries.slice(0, firstBreak);
    const afterItems: Item[] = [];
    for (let k = firstBreak; k < entries.length; k++) {
      const it = entries[k];
      if (typeof it.node["text"] !== "string") continue;
      if (k < lastBreak && /^\s*$/.test(String(it.node["text"]))) it.node["text"] = "";
      else afterItems.push(it);
    }
    const { before, after } = splitGapAtOldMarker(gap, textOf(beforeItems), textOf(afterItems));
    if (!setText(beforeItems, before) && before) {
      const first = entries[firstBreak];
      insertions.push({ parent: first.parent, index: first.index, node: textNode(before) });
    }
    if (!setText(afterItems, after) && after) {
      // Only textless markers (and emptied whitespace) from the first break
      // on: splice after the last break.
      const last = entries[lastBreak];
      insertions.push({ parent: last.parent, index: last.index + 1, node: textNode(after) });
    }
  }

  // Apply splices grouped by array, highest index first so earlier indices in
  // the SAME array stay valid (e.g. "}" after the last word then "{" before the
  // first, both children of one milestone).
  const byArray = new Map<unknown[], { index: number; node: unknown }[]>();
  for (const ins of insertions) {
    const list = byArray.get(ins.parent) ?? [];
    list.push({ index: ins.index, node: ins.node });
    byArray.set(ins.parent, list);
  }
  for (const [arr, list] of byArray) {
    list.sort((a, b) => b.index - a.index);
    for (const ins of list) arr.splice(ins.index, 0, ins.node);
  }

  const pruned = pruneEmptyText(verseObjects);
  const newRaw = rebuildRaw(pruned);
  if (newRaw !== expectedRaw) return null;
  return { content: { verseObjects: pruned }, plainText: normalize(newRaw), preservedAlignment: true };
}

// Index of the top-level node whose subtree contains `target`. Used to splice a
// verse-leading gap OUTSIDE the first milestone (top level), matching the uW
// form `\v N “\zaln-s …` rather than burying the opening quote inside the first
// \zaln. Returns 0 if not found (splice at the very front).
function topLevelIndexOf(verseObjects: unknown[], target: unknown): number {
  const contains = (node: unknown): boolean => {
    if (node === target) return true;
    const ch = (node as { children?: unknown })?.children;
    return Array.isArray(ch) && ch.some(contains);
  };
  for (let i = 0; i < verseObjects.length; i++) {
    if (contains(verseObjects[i])) return i;
  }
  return 0;
}

// Whole-verse punctuation relayout for a PURE punctuation / whitespace edit —
// the word sequence is completely unchanged and only the surrounding
// punctuation / spacing differs. The diff tiers can't always handle this: two
// disjoint edits at the verse edges (adding an opening `‘` before the first
// word AND a closing `’` after the last, ZEC 7:14) collapse via
// diffSingleChange into ONE bounding change spanning the whole verse, whose
// right edge lands mid trailing-punctuation leaf. That fails the
// startsAtBoundary/endsAtBoundary gate on the preserve / relayout / rebuild
// tiers, so the edit drops to localizedRewriteVerse, which flattens every
// \zaln. But the alignment never needs to change here: keep every \w (and its
// milestone) exactly and re-lay the new punctuation across the whole verse.
// Returns null when the words AREN'T identical 1:1 (caller uses the diff tiers)
// or the self-check fails — so a real word edit can never reach this path.
function relayoutUnchangedWords(
  input: unknown[],
  newStripped: string,
): SmartReplaceResult | null {
  // Inline line-break markers (\q1, \p) are zero-width anchors between words.
  // The relayout ignores them (they carry no raw text) and re-lays punctuation
  // over the words; their final placement — including which side of a gap's
  // punctuation each marker lands on — is reconcileMarkers' job, which the
  // caller runs as Step 2 whenever the verse has an INTERIOR marker (one with
  // words on both sides; see hasInteriorInflowMarker). So even an edit whose new
  // punctuation belongs on the far side of an interior marker
  // (`says: \q1 “Behold`) comes out right: the relayout gets the marker-stripped
  // text correct (self-checked below) and reconcileMarkers re-places the marker
  // by word-anchor + the closing-punctuation rule. Earlier this bailed outright
  // on any interior marker, dropping whole-verse punctuation edits (quotes added
  // at both edges of HOS 9:17, which is dense with \q1/\q2) to localizedRewrite,
  // which flattens every \zaln. Character wrappers (`\qs Selah\qs*`) hold aligned
  // CONTENT, not a line break, and are tricky to re-lay around — bail on them
  // outright. (An imported `\ts\*` node IS an in-flow marker as of the chunk-
  // divider fix, so a prose verse carrying an interior divider now takes the
  // reconcile path on a punctuation-only edit. That is safe — nodeForMarker
  // re-mints the divider in its own parsed shape — but it is why nodeForMarker's
  // emitted shape has to be exactly right.)
  const order: ("w" | "m")[] = [];
  let wrapperPresent = false;
  const scan = (nodes: unknown[]): void => {
    for (const n of nodes) {
      if (isInFlowMarker(n)) {
        if (isCharacterWrapper(n)) wrapperPresent = true;
        else order.push("m");
        continue;
      }
      if (isWordLeaf(n as Record<string, unknown>)) order.push("w");
      const ch = (n as { children?: unknown } | null)?.children;
      if (Array.isArray(ch)) scan(ch);
    }
  };
  scan(input);
  if (wrapperPresent) return null;

  const verseObjects = cloneVerseObjects(input);
  const leaves = walkLeavesWithParents(verseObjects);
  const wordLeaves = leaves.filter((l) => isWordLeaf(l.node));
  const newWords = [...newStripped.matchAll(WORD_RUN_RE)].map((m) => m[0]);
  if (wordLeaves.length === 0 || newWords.length === 0) return null;
  // When a marker is present it gets re-placed by Step 2 reconcileMarkers, which
  // anchors each marker by counting words PER content node. A word unit split
  // across node boundaries (a possessive `Abram’s` = `…Abram`|`s`, a hyphenated
  // name) is counted as 2 there but as 1 in the contiguous newPlain, so the
  // marker anchors early and lands a word or two too soon (GEN 13:7's trailing
  // `\p` jumping before "then"). The diff path's localized rewrite re-tokenizes
  // those words contiguous and dodges it, so bail to it when both conditions
  // hold. Marker-free verses (ZEC 7:14) and marker verses with no split units
  // (ZEC 8:3) are unaffected.
  if (order.includes("m") && wordLeaves.length !== newWords.length) return null;

  const gaps = nonWordGaps(newStripped); // N+1 gaps around the N word UNITS
  // extractEditableText whitespace-normalizes, dropping structural whitespace
  // (the `\n\n` before a trailing `\ts\*` / the next verse). The in-place
  // preserve path keeps the trailing text leaf verbatim, so mirror it: re-
  // attach the original leading / trailing whitespace to the boundary gaps.
  const raw = rebuildRaw(verseObjects);
  gaps[0] = (raw.match(/^\s*/)?.[0] ?? "") + gaps[0];
  gaps[gaps.length - 1] = gaps[gaps.length - 1] + (raw.match(/\s*$/)?.[0] ?? "");

  const textNode = (text: string) => ({ type: "text", text });
  const insertions: { parent: unknown[]; index: number; node: unknown }[] = [];
  // Walk leaves, grouping consecutive `\w` leaves (plus the intra-token
  // connector text leaves between them) into UNITS that each equal one
  // WORD_RUN_RE token — so a split possessive (`warrior` + `’` + `s` =
  // "warrior’s") or hyphenated name (`Regem` + `-` + `Melek`) counts as ONE
  // word, matching newWords. Each inter-unit gap is re-laid from the new text;
  // intra-unit connectors stay untouched. Any divergence from a clean
  // punctuation-only edit returns null (→ diff tiers).
  let ti = 0; // unit index → gaps[ti] is the gap before the next unit
  let inUnit = false; // currently consuming a multi-leaf word unit
  let acc = ""; // accumulated text of the current unit
  let gapHasLeaf = false; // a text leaf has already carried gaps[ti]
  for (const leaf of leaves) {
    const text = String(leaf.node["text"]);
    if (isWordLeaf(leaf.node)) {
      if (!inUnit) {
        if (ti >= newWords.length) return null; // more word units than tokens
        if (!gapHasLeaf && gaps[ti]) {
          if (ti === 0) {
            // Verse-leading gap with no existing text leaf → splice OUTSIDE the
            // first milestone at top level (uW `\v N “\zaln-s …` form), not inside.
            insertions.push({ parent: verseObjects, index: topLevelIndexOf(verseObjects, leaf.node), node: textNode(gaps[ti]) });
          } else {
            insertions.push({ parent: leaf.parent, index: leaf.index, node: textNode(gaps[ti]) });
          }
        }
        inUnit = true;
        acc = text;
      } else {
        acc += text; // continuation half (the "s" of "warrior’s")
      }
      if (acc === newWords[ti]) { inUnit = false; ti++; gapHasLeaf = false; }
      else if (!newWords[ti].startsWith(acc)) return null; // diverged from token
    } else if (inUnit) {
      // intra-unit connector (the `’` / `-` between split halves) — keep as-is.
      acc += text;
      if (!newWords[ti].startsWith(acc)) return null;
    } else {
      // inter-unit gap leaf
      leaf.node["text"] = gapHasLeaf ? "" : (gaps[ti] ?? "");
      gapHasLeaf = true;
    }
  }
  if (inUnit || ti !== newWords.length) return null; // didn't map every token cleanly
  // Trailing gap after the last unit with no following text leaf.
  if (!gapHasLeaf && gaps[ti]) {
    const lastWord = wordLeaves[wordLeaves.length - 1];
    insertions.push({ parent: lastWord.parent, index: lastWord.index + 1, node: textNode(gaps[ti]) });
  }

  const byArray = new Map<unknown[], { index: number; node: unknown }[]>();
  for (const ins of insertions) {
    const list = byArray.get(ins.parent) ?? [];
    list.push({ index: ins.index, node: ins.node });
    byArray.set(ins.parent, list);
  }
  for (const [arr, list] of byArray) {
    list.sort((a, b) => b.index - a.index);
    for (const ins of list) arr.splice(ins.index, 0, ins.node);
  }

  const pruned = pruneEmptyText(verseObjects);
  const newRaw = rebuildRaw(pruned);
  // Self-check: the rebuilt verse (markers carry no raw text) must normalize to
  // the new stripped text. Any divergence — exotic node shapes, marker-carried
  // text — bails to the diff tiers rather than risk a wrong tree.
  if (normalize(newRaw) !== normalize(newStripped)) return null;
  return { content: { verseObjects: pruned }, plainText: normalize(newRaw), preservedAlignment: true };
}

// True when the verse has an inert in-flow marker (\q*/\p, NOT a `\qs` content
// wrapper) sitting strictly BETWEEN two words. relayoutUnchangedWords no longer
// positions such markers relative to surrounding punctuation — it just keeps
// the marker-stripped text correct — so when this holds the caller must run
// reconcileMarkers as Step 2 to re-place the marker by word-anchor + the
// closing-punctuation rule, even when markerSignature is unchanged (a quote
// added at the verse edges moves no word count, so markersChanged stays false).
function hasInteriorInflowMarker(verseObjects: unknown[]): boolean {
  const order: ("w" | "m")[] = [];
  const scan = (nodes: unknown[]): void => {
    for (const n of nodes) {
      if (isInFlowMarker(n)) {
        if (!isCharacterWrapper(n)) order.push("m");
        continue;
      }
      if (isWordLeaf(n as Record<string, unknown>)) order.push("w");
      const ch = (n as { children?: unknown } | null)?.children;
      if (Array.isArray(ch)) scan(ch);
    }
  };
  scan(verseObjects);
  const firstW = order.indexOf("w");
  const lastW = order.lastIndexOf("w");
  return firstW !== -1 && order.some((k, i) => k === "m" && i > firstW && i < lastW);
}

// LCS over word surface text. Returns link[j] = the index in `oldWords` that
// `newWords[j]` reuses, or -1 when newWords[j] is a genuinely new word. Each old
// word is claimed at most once, order-preserving (leftmost on ties). LCS (not
// greedy-by-occurrence) is mandatory: greedy silently transplants the WRONG
// source word onto a survivor when a duplicate is deleted from between two equal
// words or words are reordered — unaligning is acceptable, mis-aligning is not.
function lcsLink(oldWords: string[], newWords: string[]): number[] {
  const n = oldWords.length, m = newWords.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] = oldWords[i] === newWords[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const link = new Array<number>(m).fill(-1);
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (oldWords[i] === newWords[j]) { link[j] = i; i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) i++; else j++;
  }
  return link;
}

// lcsLink, rightmost on ties.
function lcsLinkFromRight(oldWords: string[], newWords: string[]): number[] {
  const rev = lcsLink([...oldWords].reverse(), [...newWords].reverse());
  return newWords.map((_, j) => {
    const i = rev[newWords.length - 1 - j];
    return i < 0 ? -1 : oldWords.length - 1 - i;
  });
}

// An inert line-break marker: an in-flow `\q*`/`\p`/`\b` quote/paragraph node
// (NOT a `\qs`/`\f` content wrapper) with zero raw width — no `text`, no
// `children`, no `endTag`. These sit BETWEEN content nodes as pure position
// anchors. smartRebuildRange can re-lay a range that spans them (it splits any
// straddling gap so closing punctuation lands BEFORE the marker), so the range
// rebuild may include them; anything else markerish (a wrapper, a marker
// carrying text/children) must still bail.
function isInertLineBreakMarker(node: unknown): boolean {
  if (!isInFlowMarker(node) || isCharacterWrapper(node)) return false;
  const o = node as Record<string, unknown>;
  if (typeof o["text"] === "string" && o["text"] !== "") return false;
  if (Array.isArray(o["children"]) && o["children"].length > 0) return false;
  if (typeof o["endTag"] === "string" && o["endTag"] !== "") return false;
  return true;
}

// True when [rawStart,rawEnd) contains ONLY \w words, plain text, \zaln
// milestones, and inert line-break markers (\q/\p/\b) — no \qs/\f content
// wrappers, no markers carrying text/children. The range rebuild rewrites the
// region wholesale; it can pass an inert marker through in document position and
// split any gap that straddles it, but anything it can't safely reconstruct
// means: don't fire, fall back.
function rangeIsClean(nodes: unknown[], rawStart: number, rawEnd: number): boolean {
  let pos = 0;
  let clean = true;
  const walk = (arr: unknown[]) => {
    for (const n of arr) {
      if (!clean) return;
      const o = n as Record<string, unknown> | null;
      const startPos = pos;
      if (o && typeof o["text"] === "string") pos += (o["text"] as string).length;
      if (o && Array.isArray(o["children"])) walk(o["children"] as unknown[]);
      const endPos = pos;
      if (!o) continue;
      if (endPos <= rawStart || startPos >= rawEnd) continue; // outside range
      const isWord = o["type"] === "word" && o["tag"] === "w";
      const isText = o["type"] === "text" && typeof o["text"] === "string" && !Array.isArray(o["children"]);
      const isZaln = o["tag"] === "zaln" && Array.isArray(o["children"]);
      // An inert line-break marker is OK (handled by the gap-split below); any
      // OTHER in-flow marker (wrapper / text-bearing) still bails.
      if (isInertLineBreakMarker(n)) continue;
      if (isInFlowMarker(n) || (!isWord && !isText && !isZaln)) { clean = false; return; }
    }
  };
  walk(nodes);
  return clean;
}

// Drop \zaln milestones that, after the rebuild, contain no \w descendant (e.g.
// a milestone whose only word was deleted): promote their remaining children
// (stray punctuation) up a level so no empty alignment wrapper survives.
function pruneDeadMilestones(nodes: unknown[]): unknown[] {
  const hasWord = (arr: unknown[]): boolean =>
    arr.some((n) => {
      const o = n as Record<string, unknown> | null;
      if (!o) return false;
      if (o["type"] === "word" && o["tag"] === "w") return true;
      return Array.isArray(o["children"]) ? hasWord(o["children"] as unknown[]) : false;
    });
  const out: unknown[] = [];
  for (const n of nodes) {
    const o = n as Record<string, unknown> | null;
    if (o && Array.isArray(o["children"])) {
      const kids = pruneDeadMilestones(o["children"] as unknown[]);
      if (o["tag"] === "zaln" && !hasWord(kids)) for (const k of kids) out.push(k);
      else out.push({ ...o, children: kids });
    } else out.push(n);
  }
  return out;
}

// Strip the transient rebuild marks off a node, returning a shallow copy.
function stripRebuildMarks(o: Record<string, unknown>): Record<string, unknown> {
  const { __planned: _p, __gapBefore: _gb, __gapAfter: _ga, __insBefore: _ib, __insAfter: _ia, __drop: _d, __markerClosing: _mc, ...rest } =
    o as Record<string, unknown> & Record<string, unknown>;
  return rest;
}

// Whitespace + closing punctuation that hugs a word's RIGHT edge: the run that
// belongs to the line BEFORE a `\q`/`\p` line break. smartRebuildRange re-lays an
// inter-word gap as the FOLLOWING word's leading text, which lands INSIDE that
// word's milestone, after the marker. Step 2 reconcileMarkers only re-splits
// TOP-LEVEL bare text gaps; it cannot pull closing punctuation back out of a
// milestone, so for milestone-trapped punctuation THIS pre-split is the authority
// and must place it correctly on its own. Closing punctuation trails the previous
// line and goes BEFORE the marker; opening punctuation (and the em-dash, which
// leads as often as it trails) stays AFTER it. This agrees with reconcileMarkers'
// typed-position split (added in #240) for every layout that reaches this tier: a
// line-ending em-dash is the lone shape where the two could disagree, but typing
// one changes the marker's adjacent punctuation, which flips markerSignature ->
// markersChanged, so reconcileMarkers (which honors the typed position) runs and
// owns that placement instead. If such a shape ever did reach here the dash would
// sit after the marker: a cosmetic line-break, never a loss of alignment or text.
const MARKER_CLOSING_RE = /[\s,.;:!?)\]}”’…]/;

// The whole character (code point) at `i`, for curlifyString's look at what
// follows a quote (#1380): a letter outside the BMP is still a letter.
function firstCodePoint(s: string, i: number): string | undefined {
  const cp = s.codePointAt(i);
  return cp === undefined ? undefined : String.fromCodePoint(cp);
}

// Split a gap string into the CLOSING run that trails the previous word (belongs
// BEFORE a line-break marker) and the remainder that leads the next word
// (belongs AFTER it). Mirrors reconcileMarkers' "skip whitespace+closing, drop
// the marker at the first opening-punct/word" rule.
function splitGapAtMarker(gap: string): { closing: string; rest: string } {
  let i = 0;
  while (i < gap.length && MARKER_CLOSING_RE.test(gap[i])) i++;
  return { closing: gap.slice(0, i), rest: gap.slice(i) };
}

// Combined word+punctuation rebuild for a boundary-aligned, marker-free range
// where the word COUNT or word IDENTITIES changed (insert / delete / replace)
// AND/OR punctuation changed — the "fix the whole verse at once" case the four
// tiers above all miss. Survivors (words present unchanged) keep their exact
// milestone ancestry by STAYING IN the cloned tree; new words are spliced in as
// bare `__edited` \w next to a survivor so the existing liftEditedOutOfZaln pops
// them out and splits the milestone around them (handles nesting for free);
// deleted survivors are dropped; the new punctuation is re-laid as gap text.
// A reconstruction self-check guarantees no text is ever lost: on ANY mismatch
// (or any failed gate) it returns null and the caller falls back to the exact
// localizedRewriteVerse that runs today, so a verse is never made worse.
function smartRebuildRange(
  cloned: unknown[],
  raw: string,
  rawStart: number,
  rawEnd: number,
  matchWords: string[],
  replaceText: string,
  replaceWords: string[],
): SmartReplaceResult | null {
  if (!rangeIsClean(cloned, rawStart, rawEnd)) return null;
  if (matchWords.length === 0 || replaceWords.length === 0) return null;

  const leaves = walkLeavesWithParents(cloned);
  const inRange = leaves.filter((l) => l.start < rawEnd && l.end > rawStart);

  // Group in-range \w leaves into WORD UNITS. WORD_RUN_RE can bind several \w
  // leaves into ONE token while the tree stores them apart: a connector splits
  // them (Yahweh’s = \w "Yahweh" + text "’" + \w "s") or they sit adjacent
  // across a milestone boundary (Asherahs = \w "Asherah" + \w "s" in two
  // milestones). Map each matchWord token to the \w leaves whose raw offset
  // falls in its span, so a survivor is reused as a whole unit (all its leaves
  // + interior connector text stay put). Without this, a possessive anywhere in
  // the range defeats the 1:1 leaf↔word assumption and the whole edit unaligns.
  // A line marker with no text beside it fuses the words on either side in raw
  // (`warsYour`, read as `wars Your` from the plain text): cut the token there.
  // Two markers at one offset (`wars\b \q1 Your`) cut it once (#1369).
  const breaks = lineBreakOffsets(cloned);
  const tokens = [...raw.slice(rawStart, rawEnd).matchAll(WORD_RUN_RE)].flatMap((m) => {
    const s = rawStart + (m.index ?? 0);
    const cuts = [s, ...new Set(breaks.filter((p) => p > s && p < s + m[0].length)), s + m[0].length];
    return cuts.slice(1).map((end, i) => ({ start: cuts[i], end }));
  });
  if (tokens.length !== matchWords.length) return null;
  // Top-level line markers and their raw offsets, read before the pairing
  // below rewrites any leaf's text (a 1:1 swap that changes a word's length
  // would shift every later offset off the `tokens` coordinates).
  const topMarkers: { at: number; node: Record<string, unknown> }[] = [];
  for (let i = 0, pos = 0; i < cloned.length; pos += rebuildRaw([cloned[i]]).length, i++)
    if (isInertLineBreakMarker(cloned[i])) topMarkers.push({ at: pos, node: cloned[i] as Record<string, unknown> });
  const units: { leaves: ParentLeaf[] }[] = tokens.map(() => ({ leaves: [] }));
  for (const l of inRange) {
    if (!isWordLeaf(l.node)) continue;
    const k = tokens.findIndex((t) => l.start >= t.start && l.start < t.end);
    if (k < 0) return null; // a \w leaf outside every token span — unexpected
    units[k].leaves.push(l);
  }
  if (units.some((u) => u.leaves.length === 0)) return null; // a word with no \w leaf

  const link = lcsLink(matchWords, replaceWords);
  // A word whose only change is its case (`Your` -> `your`) stays in its own
  // leaf, rewritten and unaligned like the preserve path's edits, instead of
  // being dropped and re-inserted beside the nearest exact survivor: that put
  // a word from after a line break before it (`wars; your\q1 king`, #1360).
  // Exact links win; only the words between two of them are paired, and only
  // a one-leaf unit that spells its token.
  // Beside a line break, two more words keep their old word's leaf (#1361):
  //   - of several case-blind candidates, the one nearest the break: an old
  //     word after the break pairs with the LAST of them (`wars. \q1 Your
  //     king` -> `wars that your enemies started; your king` kept the first
  //     `your` and saved `wars that \q1 your enemies`);
  //   - a swapped word: when the old and new words between two links are
  //     equally many and none matched, they pair in order (`wars. \q1 Your` ->
  //     `wars; The` saved `wars; The\q1`; the typed path keeps the break
  //     before `The`). Unequal counts are left to the nearest survivor.
  const recased = new Set<number>();
  const fold = (s: string) => s.toLowerCase();
  const oneLeaf = (k: number) => units[k].leaves.length === 1 && String(units[k].leaves[0].node["text"]) === matchWords[k];
  const breakIn = (a: number, b: number) => breaks.some((p) => p >= a && p <= b);
  let prevOld = -1;
  for (let j = 0; j < replaceWords.length; j++) {
    if (link[j] >= 0) {
      prevOld = link[j];
      continue;
    }
    let nextJ = j;
    while (nextJ < replaceWords.length && link[nextJ] < 0) nextJ++;
    const nextOld = nextJ < replaceWords.length ? link[nextJ] : matchWords.length;
    const gapOld = Array.from({ length: nextOld - prevOld - 1 }, (_, i) => prevOld + 1 + i);
    const gapStart = prevOld >= 0 ? tokens[prevOld].end : rawStart;
    const gapEnd = nextOld < matchWords.length ? tokens[nextOld].start : rawEnd;
    // Split the gap's old words at its first break: those after it pair from
    // the right, those before it from the left, among the new words left of
    // the first one the after-break words took (#1369: `Wars. \q1 Your king`
    // -> `wars that your enemies started; your king`, both words recased).
    const gapBreak = breaks.find((p) => p >= gapStart && p <= gapEnd);
    const nBefore = gapBreak === undefined ? gapOld.length : gapOld.filter((k) => tokens[k].end <= gapBreak).length;
    const oldFolded = gapOld.map((k) => fold(matchWords[k]));
    const newFolded = replaceWords.slice(j, nextJ).map(fold);
    const right = lcsLinkFromRight(oldFolded.slice(nBefore), newFolded);
    const firstRight = right.findIndex((g) => g >= 0);
    const left = lcsLink(oldFolded.slice(0, nBefore), newFolded.slice(0, firstRight < 0 ? newFolded.length : firstRight));
    const sub = newFolded.map((_, i) => (i < left.length ? left[i] : right[i] >= 0 ? nBefore + right[i] : -1));
    sub.forEach((g, i) => {
      const k = g >= 0 ? gapOld[g] : -1;
      if (k < 0 || !oneLeaf(k)) return;
      link[j + i] = k;
      recased.add(j + i);
    });
    if (sub.every((g) => g < 0) && gapOld.length === nextJ - j && gapOld.every(oneLeaf) && breakIn(gapStart, gapEnd)) {
      gapOld.forEach((k, i) => {
        link[j + i] = k;
        recased.add(j + i);
      });
    }
    j = nextJ - 1; // the loop's next step is the exact link at nextJ (or the end)
  }
  for (const j of recased) {
    const leaf = units[link[j]].leaves[0].node;
    leaf["text"] = replaceWords[j];
    leaf["__edited"] = true;
  }
  if (!link.some((x) => x >= 0)) return null; // no survivor → fall back
  const consumed = new Set<number>(link.filter((x) => x >= 0));
  const gaps = nonWordGaps(replaceText); // m+1 gaps; gaps[j] precedes word j

  // Plan: tag each survivor unit (gapBefore on its first leaf), collect new words.
  const newWords: { j: number; node: Record<string, unknown> }[] = [];
  const trailNode: (Record<string, unknown>)[] = new Array(replaceWords.length);
  for (let j = 0; j < replaceWords.length; j++) {
    if (link[j] >= 0) {
      const u = units[link[j]];
      u.leaves[0].node["__planned"] = true;
      u.leaves[0].node["__gapBefore"] = gaps[j];
      trailNode[j] = u.leaves[u.leaves.length - 1].node;
    } else {
      const node: Record<string, unknown> = { type: "word", tag: "w", text: replaceWords[j], occurrence: "1", occurrences: "1", __edited: true, __gapBefore: gaps[j] };
      newWords.push({ j, node });
      trailNode[j] = node;
    }
  }
  trailNode[replaceWords.length - 1]["__gapAfter"] = gaps[replaceWords.length];

  // Deleted units → drop all their \w leaves. In-range text → dropped (gaps are
  // re-laid fresh) EXCEPT text interior to a SURVIVING unit (its connectors).
  for (let k = 0; k < units.length; k++) if (!consumed.has(k)) for (const l of units[k].leaves) l.node["__drop"] = true;
  const survivorInterior = (l: ParentLeaf): boolean =>
    tokens.some((t, k) => consumed.has(k) && l.start >= t.start && l.end <= t.end);
  for (const l of inRange) if (!isWordLeaf(l.node) && !survivorInterior(l)) l.node["__drop"] = true;

  // Anchor each new word to the nearest survivor unit edge (left unit's LAST leaf
  // → insert after; else right unit's FIRST leaf → insert before), so it lands
  // INSIDE that milestone and liftEditedOutOfZaln splits the milestone around it.
  // A line-leading opener keeps its line: when new words replace old words
  // that all sat after a top-level marker whose line starts with an opener
  // (`\q1 “`, lifted off the marker above), and the new words start with an
  // opener too, they go right after that marker (the last one at that
  // offset) (#1369: `wars. \q1 “Your king` -> `wars; “the great king` saved
  // `wars; “the great \q1 king`). With no opener the new words may belong on
  // the line before (`throne. \q1 And he` -> `throne for ever; he`), so they
  // keep the nearest-survivor anchoring.
  const opensWith = (s: string) => s !== "" && OPENING_PUNCT_RE.test(s[0]);
  // The opener typed before new word j, curled as find/replace will curl
  // the result tree (#1378): a translator types a straight `"`/`'` in the
  // Replace box, and the stored line opener is curly. The new word's first
  // character is passed as what follows, so `;"the` reads as the opener it
  // curls to (#1380).
  const typedLead = (j: number): string => {
    const { closing, rest } = splitGapAtMarker(gaps[j]);
    return curlifyString(rest, closing !== "" ? closing[closing.length - 1] : j > 0 ? replaceWords[j - 1].slice(-1) : undefined, firstCodePoint(replaceWords[j] ?? "", 0));
  };
  const markerBefore = (j: number): Record<string, unknown> | null => {
    let jL = j - 1;
    while (jL >= 0 && link[jL] < 0) jL--;
    let jR = j + 1;
    while (jR < replaceWords.length && link[jR] < 0) jR++;
    const oldL = jL >= 0 ? link[jL] : -1;
    const oldR = jR < replaceWords.length ? link[jR] : matchWords.length;
    if (oldR - oldL < 2) return null; // no old word dropped here
    if (!opensWith(typedLead(jL + 1))) return null;
    const from = oldL >= 0 ? tokens[oldL].end : rawStart;
    const to = tokens[oldL + 1].start;
    const m = topMarkers.filter((x) => x.at >= from && x.at <= to).pop();
    return m && opensWith(raw.slice(m.at, to)) ? m.node : null;
  };
  // The mirror (#1371): new words with no kept word before them, replacing
  // old words that all sat before such a marker, go right before it (the
  // first one at that offset) when the replacement keeps the line's opener
  // right before the first kept word after it (`wars. \q1 “Your king` ->
  // `great fights; “Your king` saved `\q1 great fights; “Your king`).
  const markerAfter = (j: number): Record<string, unknown> | null => {
    let jR = j + 1;
    while (jR < replaceWords.length && link[jR] < 0) jR++;
    const oldR = jR < replaceWords.length ? link[jR] : -1;
    if (oldR < 1) return null; // no kept word after, or no old word dropped before it
    const from = tokens[oldR - 1].end;
    const to = tokens[oldR].start;
    const m = topMarkers.find((x) => x.at >= from && x.at <= to);
    const lead = m ? raw.slice(m.at, to).trim() : "";
    return m && opensWith(lead) && typedLead(jR).trim() === lead ? m.node : null;
  };
  for (const nw of newWords) {
    let anchor: Record<string, unknown> | null = markerBefore(nw.j);
    let key = "__insAfter";
    if (!anchor)
      for (let j2 = nw.j - 1; j2 >= 0; j2--) if (link[j2] >= 0) { const u = units[link[j2]]; anchor = u.leaves[u.leaves.length - 1].node; key = "__insAfter"; break; }
    if (!anchor) { anchor = markerAfter(nw.j); key = "__insBefore"; }
    if (!anchor) for (let j2 = nw.j + 1; j2 < replaceWords.length; j2++) if (link[j2] >= 0) { const u = units[link[j2]]; anchor = u.leaves[0].node; key = "__insBefore"; break; }
    if (!anchor) return null; // unreachable (survivor exists) — be safe
    const list = (anchor[key] as unknown[] | undefined) ?? [];
    list.push(nw.node);
    anchor[key] = list;
  }

  // Marker-straddling gap split. An inert line-break marker (\q/\p/\b) sits at
  // top level BETWEEN two words. The gap between those words was re-laid fresh as
  // the next word's __gapBefore — which is emitted INSIDE that word's milestone,
  // i.e. AFTER the marker, trapping a trailing comma on the wrong side of the
  // line break. Split each such gap on the closing/opening boundary: the CLOSING
  // run (belongs to the previous line) is stashed on the marker as __markerClosing
  // and emitted as a bare text node BEFORE it; the remainder stays __gapBefore and
  // leads the next word AFTER the marker. reconcileMarkers (Step 2) only re-splits top-level bare gaps
  // and honors the typed position, so it leaves this milestone-internal split
  // untouched and agrees with it for the layouts that reach this tier. Walk the top-level
  // nodes in document order (markers only ever sit at top level in aligned source)
  // and, for each marker, find the next word-bearing node carrying __gapBefore.
  const firstGapLeafAfter = (fromIdx: number): Record<string, unknown> | null => {
    for (let i = fromIdx; i < cloned.length; i++) {
      const found = findGapBearer(cloned[i]);
      if (found) return found;
    }
    return null;
  };
  function findGapBearer(node: unknown): Record<string, unknown> | null {
    const o = node as Record<string, unknown> | null;
    if (!o || o["__drop"]) return null;
    // A new word spliced before/after this node carries the leading gap.
    if (Array.isArray(o["__insBefore"]) && (o["__insBefore"] as Record<string, unknown>[])[0]?.["__gapBefore"] !== undefined)
      return (o["__insBefore"] as Record<string, unknown>[])[0];
    if (Object.prototype.hasOwnProperty.call(o, "__gapBefore")) return o;
    if (Array.isArray(o["children"])) {
      for (const c of o["children"] as unknown[]) {
        const found = findGapBearer(c);
        if (found) return found;
      }
    }
    if (Array.isArray(o["__insAfter"]) && (o["__insAfter"] as Record<string, unknown>[])[0]?.["__gapBefore"] !== undefined)
      return (o["__insAfter"] as Record<string, unknown>[])[0];
    return null;
  }
  for (let i = 0; i < cloned.length; i++) {
    const o = cloned[i] as Record<string, unknown> | null;
    if (!o || !isInertLineBreakMarker(o)) continue;
    const bearer = (o["__insAfter"] as Record<string, unknown>[] | undefined)?.[0] ?? firstGapLeafAfter(i + 1);
    if (!bearer) continue; // trailing marker — its preceding word's __gapAfter
                            // already emits before it; nothing to split.
    const gap = String(bearer["__gapBefore"] ?? "");
    const { closing, rest } = splitGapAtMarker(gap);
    o["__markerClosing"] = closing;
    bearer["__gapBefore"] = rest;
  }

  const pushWord = (out: unknown[], nw: Record<string, unknown>) => {
    if (nw["__gapBefore"]) out.push({ type: "text", text: nw["__gapBefore"] });
    out.push({ type: "word", tag: "w", text: nw["text"], occurrence: "1", occurrences: "1", __edited: true });
    if (nw["__gapAfter"]) out.push({ type: "text", text: nw["__gapAfter"] });
  };
  const has = (o: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(o, k);
  const pushNode = (out: unknown[], n: unknown) => {
    const o = n as Record<string, unknown> | null;
    // A survivor \w leaf carrying gap marks (a unit's first leaf has __gapBefore;
    // the range's last word carries __gapAfter — which may be a non-first leaf of
    // a multi-leaf unit). Mid-unit leaves carry no marks → emitted verbatim.
    if (o && (o["__planned"] || has(o, "__gapBefore") || has(o, "__gapAfter"))) {
      if (o["__gapBefore"]) out.push({ type: "text", text: o["__gapBefore"] });
      out.push(stripRebuildMarks(o));
      if (o["__gapAfter"]) out.push({ type: "text", text: o["__gapAfter"] });
    } else if (o && Array.isArray(o["children"])) {
      out.push({ ...stripRebuildMarks(o), children: rebuild(o["children"] as unknown[]) });
    } else {
      out.push(n);
    }
  };
  function rebuild(nodes: unknown[]): unknown[] {
    const out: unknown[] = [];
    for (const n of nodes) {
      const o = n as Record<string, unknown> | null;
      if (o && o["__drop"]) continue;
      // An inert line-break marker: emit its stashed CLOSING punctuation as a
      // bare text node BEFORE it (so a trailing comma stays on the previous
      // line), then the marker verbatim. Its trailing gap leads the next word.
      if (o && isInertLineBreakMarker(o)) {
        if (Array.isArray(o["__insBefore"])) for (const nw of o["__insBefore"] as Record<string, unknown>[]) pushWord(out, nw);
        if (o["__markerClosing"]) out.push({ type: "text", text: o["__markerClosing"] });
        out.push(stripRebuildMarks(o));
        if (Array.isArray(o["__insAfter"])) for (const nw of o["__insAfter"] as Record<string, unknown>[]) pushWord(out, nw);
        continue;
      }
      if (o && Array.isArray(o["__insBefore"])) for (const nw of o["__insBefore"] as Record<string, unknown>[]) pushWord(out, nw);
      pushNode(out, n);
      if (o && Array.isArray(o["__insAfter"])) for (const nw of o["__insAfter"] as Record<string, unknown>[]) pushWord(out, nw);
    }
    return out;
  }

  let outVOs = rebuild(cloned);
  outVOs = stripLiftedMarkers(liftEditedOutOfZaln(outVOs));
  outVOs = pruneDeadMilestones(outVOs);
  outVOs = pruneEmptyText(outVOs);

  // Self-check: the rebuilt raw text must equal exactly what the user typed for
  // this range. Whitespace-collapse is allowed; anything else means a splice bug
  // — discard and let the caller fall back to localizedRewriteVerse.
  const newRaw = rebuildRaw(outVOs);
  const expected = raw.slice(0, rawStart) + replaceText + raw.slice(rawEnd);
  if (normalize(newRaw) !== normalize(expected)) return null;
  return { content: { verseObjects: outVOs }, plainText: normalize(newRaw), preservedAlignment: true };
}

// Renumber target `\w` occurrence/occurrences from document position, as the
// server does on every verse PATCH (api/src/importParsers.ts
// recomputeTargetOccurrences). The edit tiers keep an edited leaf's old numbers
// (remove -> removing stays 1/1), so a verse that now holds the same word twice
// carried two "removing 1/1" until the server round-trip -- and the aligner keys
// target tokens by `text|occurrence`, so the second one was unreachable (EZK
// 12:3 UST). Copy-on-change: untouched nodes keep identity, and the input tree
// (often the live React state) is never mutated.
export function renumberTargetOccurrences(nodes: unknown[]): unknown[] {
  const words: Array<Record<string, unknown>> = [];
  const collect = (list: unknown[]): void => {
    for (const n of list) {
      if (!n || typeof n !== "object") continue;
      const o = n as Record<string, unknown>;
      if (o["type"] === "word" && o["tag"] === "w" && typeof o["text"] === "string") words.push(o);
      else if (Array.isArray(o["children"])) collect(o["children"] as unknown[]);
    }
  };
  collect(nodes);
  const totals = new Map<string, number>();
  for (const w of words) totals.set(w["text"] as string, (totals.get(w["text"] as string) ?? 0) + 1);
  const running = new Map<string, number>();
  const wanted = new Map<Record<string, unknown>, { occurrence: string; occurrences: string }>();
  for (const w of words) {
    const key = w["text"] as string;
    const n = (running.get(key) ?? 0) + 1;
    running.set(key, n);
    const occurrence = String(n);
    const occurrences = String(totals.get(key));
    if (w["occurrence"] !== occurrence || w["occurrences"] !== occurrences) wanted.set(w, { occurrence, occurrences });
  }
  if (wanted.size === 0) return nodes;
  const rebuild = (list: unknown[]): unknown[] =>
    list.map((n) => {
      if (!n || typeof n !== "object") return n;
      const o = n as Record<string, unknown>;
      const fix = wanted.get(o);
      if (fix) return { ...o, ...fix };
      if (Array.isArray(o["children"])) {
        const kids = o["children"] as unknown[];
        const next = rebuild(kids);
        return next.every((k, i) => k === kids[i]) ? n : { ...o, children: next };
      }
      return n;
    });
  return rebuild(nodes);
}

// Smart replace: given the verse content, the plain text the match was
// found in, the regex used, and the literal active-match info, produce a
// new content + plain text. Tries to keep alignment when possible.
// FindReplaceOverlay calls this directly (not through smartEditVerse), so it
// needs its own opening-punctuation hoist rather than relying on
// smartEditVerse's final defense-in-depth block. See JER 31:10 / #777.
export function smartReplaceVerse(
  content: unknown,
  plainText: string,
  regex: RegExp,
  matchStartInPlain: number,
  matchLenInPlain: number,
  replaceText: string,
  options: { findReplace?: boolean; typed?: boolean } = {},
): SmartReplaceResult {
  return withHeadingsAside(content, (shown) => withWordLabelsAsText(
    shown,
    (c) => smartReplaceVerseInner(c, plainText, regex, matchStartInPlain, matchLenInPlain, replaceText, options),
    { speechStart: options.findReplace === true },
  ));
}

// An acrostic heading written as words (`\qa \w AYIN\w*`, foldAcrosticHeadings
// in usfm.ts) is in neither the plain nor the editable text, so the engine must
// not see it: the word tiers would edit or drop the letter, and the marker tiers
// place the line marker after it in front of it (`\q1 \qa AYIN`), which opens
// the next verse inside the heading (#1599). For one edit its nodes are taken out
// of the verse, and then put back untouched. Unlike a `\sp` label
// (withWordLabelsAsText) this never refuses an edit; see putHeadingBack.
function withHeadingsAside(content: unknown, run: (content: unknown) => SmartReplaceResult): SmartReplaceResult {
  const vo = (content as { verseObjects?: unknown[] } | null)?.verseObjects;
  const folded = Array.isArray(vo) ? foldAcrosticHeadings(vo) : vo;
  if (!Array.isArray(folded) || folded === vo) return run(content);
  const held: { heading: unknown; at: number }[] = [];
  const stripped: unknown[] = [];
  for (const n of folded) {
    if ((n as { foldedFrom?: unknown[] }).foldedFrom) held.push({ heading: n, at: stripped.length });
    else stripped.push(n);
  }
  const shown = { ...(content as Record<string, unknown>), verseObjects: stripped };
  const result = run(shown);
  if (result.content === shown) return { ...result, content };
  let out = (result.content as { verseObjects?: unknown[] } | null)?.verseObjects ?? [];
  // Last heading first: an earlier one goes in before it. They stay folded until
  // all are in, so none can land inside another.
  let limit = out.length;
  for (const h of [...held].reverse()) [out, limit] = putHeadingBack(out, h.heading, stripped, h.at, limit);
  return { ...result, content: { ...(result.content as Record<string, unknown>), verseObjects: renumberTargetOccurrences(unfoldAcrosticHeadings(out)) } };
}

const markerTags = (nodes: unknown[]): string[] => nodes.filter((n) => isTopLineMarker(n) && !(n as { foldedFrom?: unknown }).foldedFrom).map((n) => String((n as { tag?: unknown }).tag));

// Puts one held (folded) heading back at or before `limit`; returns the tree and
// where the heading went.
//
// A heading with nothing at all before it opens a chapter front: it stays first.
// Any other heads the verse after the words before it, and always keeps a node
// before it (the "\n" usfm-js reads for an emptied `\v 45`), so a verse whose
// text was cleared is not taken for a front when it is typed again.
//
// Its place is the gap between the same body words as before (all of them, for
// the usual heading), in front of a line marker or at the verse end. Of several
// such places (`\ts\*` then `\q1`), the one that keeps the most line markers on
// the side they were on wins, then the one in front of the same marker.
function putHeadingBack(out: unknown[], heading: unknown, stripped: unknown[], at: number, limit: number): [unknown[], number] {
  const text = (s: string) => ({ type: "text", text: s });
  if (at === 0) return [[heading, ...spacedAfter(heading, out)], 0];
  const old = bodyWordLayout(stripped).words;
  const now = bodyWordLayout(out).words;
  const before = bodyWordLayout(stripped.slice(0, at)).words.length;
  // The words the heading may stand between, as a count of words before it. A
  // deleted word can read as either of two equal ones ("the peoples. The face"),
  // so match from the front and from the back and allow both.
  let min = 0;
  let max = now.length;
  let reworded = false;
  if (before === old.length) min = max;
  else {
    const front = matchWords(old, now);
    const back = matchWords([...old].reverse(), [...now].reverse()).reverse().map((i) => (i < 0 ? i : now.length - 1 - i));
    const lead = (m: number[]) => Math.max(-1, ...m.slice(0, before)) + 1;
    const tail = (m: number[]) => m.slice(before).find((i) => i >= 0) ?? now.length;
    min = Math.min(lead(front), lead(back));
    max = Math.max(tail(front), tail(back));
    // Every word before the heading is still there and the one after it is not:
    // a new word in between replaced that one, so it stays after the heading.
    reworded = front.slice(0, before).every((i) => i >= 0) && front[before] < 0;
  }
  const oldBefore = markerTags(stripped.slice(0, at));
  const oldAfter = markerTags(stripped.slice(at));
  const kept = (a: string[], b: string[]) => matchWords(a, b).filter((i) => i >= 0).length;
  // `off`: words between a place and the allowed range. A milestone can hold the
  // words on both sides, which leaves no place in range: take the nearest.
  let place = { i: limit, off: Infinity, score: -1 };
  let gap = -1;
  let gapWords = -1;
  for (let i = 0; i <= limit; i++) {
    const words = bodyWordLayout(out.slice(0, i)).words.length;
    const off = Math.max(min - words, words - max, 0);
    if (off === 0 && (gap < 0 || !reworded || words === gapWords)) [gap, gapWords] = [i, words];
    if (i < out.length && !isTopLineMarker(out[i])) continue;
    const after = markerTags(out.slice(i));
    const score = 2 * (kept(oldBefore, markerTags(out.slice(0, i))) + kept(oldAfter, after)) + (after[0] === oldAfter[0] ? 1 : 0);
    if (off < place.off || (off === place.off && score > place.score)) place = { i, off, score };
  }
  const i = place.off > 0 && gap >= 0 ? gap : place.i;
  // Only in a row that holds two verses (a bridge): the line break after the
  // heading was removed, so on Door43 the next verse would be heading text. The
  // break goes back, whole: a `\ts\*` alone does not end the heading's line.
  let rest = out.slice(i);
  const broke = lineBreakRun(stripped.slice(at));
  if (broke.length > 0 && before < old.length && bodyWordLayout(rest).words.length > 0 && lineBreakRun(rest).length === 0) {
    const divider = isTsMilestone(rest[0]) ? 1 : 0;
    rest = [...rest.slice(0, divider), ...(divider ? broke.slice(-1) : broke), ...rest.slice(divider)];
  }
  const lead = i === 0 ? [text("\n")] : out.slice(0, i);
  return [[...lead, heading, ...spacedAfter(heading, rest)], lead.length];
}

// The nodes up to and including the first paragraph or poetry marker, when only
// white space and `\ts\*` stand before it; else none.
function lineBreakRun(nodes: unknown[]): unknown[] {
  for (let i = 0; i < nodes.length; i++) {
    if (isTsMilestone(nodes[i])) continue;
    if (isTopLineMarker(nodes[i])) return nodes.slice(0, i + 1);
    const o = nodes[i] as { type?: unknown; text?: unknown } | null;
    if (o?.type !== "text" || /\S/.test(String(o.text ?? ""))) return [];
  }
  return [];
}

// `rest` with a space first when a word would otherwise fuse with the heading's
// last one.
function spacedAfter(heading: unknown, rest: unknown[]): unknown[] {
  const last = (heading as { foldedFrom: { text?: string }[] }).foldedFrom.at(-1);
  const next = rest[0] as { text?: unknown } | undefined;
  if (!next || isTopLineMarker(next) || /\s$/.test(last?.text ?? "") || /^\s/.test(String(next.text ?? ""))) return rest;
  return [{ type: "text", text: " " }, ...rest];
}

// A `\sp` label written as words (#1350) is stored with its `\w` words as the
// label node's `children` (nestWordLabels in usfm.ts). Plain and editable text
// skip the whole node, but every walker in this engine (walkLeaves, rebuildRaw,
// the relayout, reassembly and marker tiers) descends `children` or reads
// `text`, so the label could be edited, blanked or moved: shown as a plain-text
// label (`{tag:"sp", text}`), the whole-verse punctuation relayout overwrote
// its text with gap punctuation (a "; -> ," anywhere in the verse), and the
// marker tiers re-placed the `\q1` after it in front of it.
//
// So the engine never sees a word label. For the length of one edit each one
// is taken out of the verse and anchored to the line marker right after it
// (`\q1`, `\q2`, `\ts\*`: the Nth top-level line marker), or to the verse end.
// USFM ends a `\sp` label at the next paragraph marker, so that is where it
// belongs. After the edit each label goes back in front of the same Nth marker
// (its tag may have changed, `\q1` -> `\q2`), or at the end. The occurrence
// numbers are then recounted over the whole verse, label words included, as
// Door43 and the export count them.
//
// The edit is refused (content and plain text returned unchanged,
// labelRefused, labelRefusedReason) when that can't be done exactly: the number
// of top-level line markers changed (a line break added or removed in a
// labelled verse: "line-breaks"); a label's marker no longer sits between the
// same words ("label-moved"); or a label is followed by something other than a
// line marker or the verse end ("label-shape"). The count alone is not enough:
// removing the `\q2` before a label and adding one after it keeps the count
// but shifts every ordinal, so the label landed mid-speech. Nor is the
// engine's own marker placement: at a line marker with no text beside it,
// find/replace "home He" -> "home; he" saves "he" before the line break,
// which here would put a word of the speech in front of its label (the same
// move at a marker with text beside it, ZEC 9:10 UST "wars. Your" -> "wars;
// your", was fixed in smartRebuildRange, #1360).
//
// A `\sp` label written as plain text (`\sp The woman`, isSpeakerLabelNode) is
// held aside the same way (#1354): shown to the engine, the punctuation
// relayout blanked every such label in the verse, and an edit across one
// ("bedroom. We" -> "bedroom; we", SNG 1:4) dropped all of them. A verse with
// no `\sp` label runs the engine exactly as before.
function isTopLineMarker(n: unknown): boolean {
  return isInFlowMarker(n) && !isCharacterWrapper(n);
}

// The body words of a verse, compared loosely (case and punctuation dropped, so
// "We" and "we", "bedroom." and "bedroom;" are the same word), and for each
// top-level line marker the number of those words before it. extractPlainText
// puts a space at every line marker, so the words before a marker are exactly
// the first ones of the whole verse.
function wordKey(token: string): string {
  return nfc(token).toLowerCase().replace(/[^\p{L}\p{N}\p{M}]/gu, "");
}
function bodyWordLayout(vo: unknown[]): { words: string[]; markerAt: number[] } {
  const keys = (nodes: unknown[]) => extractPlainText({ verseObjects: nodes }).split(" ").map(wordKey).filter(Boolean);
  const markerAt: number[] = [];
  vo.forEach((n, i) => {
    if (isTopLineMarker(n)) markerAt.push(keys(vo.slice(0, i)).length);
  });
  return { words: keys(vo), markerAt };
}

// For each old word, the index of the same word in the new list (or -1): the
// common lead and tail, then a longest common subsequence of the middle.
function matchWords(a: string[], b: string[]): number[] {
  const map = new Array<number>(a.length).fill(-1);
  let lead = 0;
  while (lead < a.length && lead < b.length && a[lead] === b[lead]) map[lead] = lead++;
  let tail = 0;
  while (tail < a.length - lead && tail < b.length - lead && a[a.length - 1 - tail] === b[b.length - 1 - tail]) {
    map[a.length - 1 - tail] = b.length - 1 - tail;
    tail++;
  }
  const am = a.slice(lead, a.length - tail);
  const bm = b.slice(lead, b.length - tail);
  const lcs: number[][] = Array.from({ length: am.length + 1 }, () => new Array<number>(bm.length + 1).fill(0));
  for (let i = am.length - 1; i >= 0; i--) {
    for (let j = bm.length - 1; j >= 0; j--) {
      lcs[i][j] = am[i] === bm[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  for (let i = 0, j = 0; i < am.length && j < bm.length; ) {
    if (am[i] === bm[j]) {
      map[lead + i] = lead + j;
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) i++;
    else j++;
  }
  return map;
}

// True when line marker `ordinal` sits between the same surviving words after
// the edit as before: the nearest kept word before it is still before it, and
// the nearest kept word after it still after it.
function markerKeepsItsWords(before: { words: string[]; markerAt: number[] }, after: { words: string[]; markerAt: number[] }, map: number[], ordinal: number): boolean {
  const p = before.markerAt[ordinal];
  const q = after.markerAt[ordinal];
  for (let i = p - 1; i >= 0; i--) {
    if (map[i] >= 0) {
      if (map[i] >= q) return false;
      break;
    }
  }
  for (let i = p; i < before.words.length; i++) {
    if (map[i] >= 0) {
      if (map[i] < q) return false;
      break;
    }
  }
  return true;
}

// New words that replace the first word(s) after a label's line marker must
// not land before the label (#1366). When the old and new word counts differ,
// the engine anchors the new words to the nearest kept word before them, so
// `home \sp … \q1 He ran` -> `home; she too ran` saved `she too` before the
// label and its line break, in the narrator's line. Which new words start the
// speech can't be told in general (`home again. She`, `home. Yes, she`: no
// punctuation rule separates "added to the narrator's line" from "added to the
// speech"), so nothing is moved. Line marker `ordinal` sits between kept words;
// a word right after it was replaced or removed, and new words now sit before
// it: true (refuse), unless the new words are one for one with the old on each
// side of the break. A plain deletion (no new word before the marker) and a
// recase (the word is kept) are not refused.
function speechStartRefused(
  before: { words: string[]; markerAt: number[] },
  after: { words: string[]; markerAt: number[] },
  map: number[],
  ordinal: number,
): boolean {
  const p = before.markerAt[ordinal];
  const q = after.markerAt[ordinal];
  let a = p - 1;
  while (a >= 0 && map[a] < 0) a--;
  let b = p;
  while (b < before.words.length && map[b] < 0) b++;
  const oldBefore = p - a - 1;
  const oldAfter = b - p;
  const start = a >= 0 ? map[a] + 1 : 0;
  const end = b < before.words.length ? map[b] : after.words.length;
  const newBefore = q - start;
  const newAfter = end - q;
  if (oldAfter === 0 || newBefore <= 0) return false;
  return !(newBefore === oldBefore && newAfter === oldAfter);
}

function withWordLabelsAsText(content: unknown, run: (content: unknown) => SmartReplaceResult, opts: { speechStart?: boolean } = {}): SmartReplaceResult {
  const vo = (content as { verseObjects?: unknown[] } | null)?.verseObjects;
  if (!Array.isArray(vo) || !vo.some(isSpeakerLabelNode)) return run(content);
  const refuse = (reason: LabelRefusalReason, why: string): SmartReplaceResult => {
    console.warn(`[replace] edit refused: it would change a speaker label (${why}) (#1350, #1354).`);
    return { content, plainText: extractPlainText(content), preservedAlignment: true, labelRefused: true, labelRefusedReason: reason };
  };
  // Take the labels out; `anchor` is the ordinal of the line marker that
  // follows (the markers seen so far), or "end". A plain-text label in any
  // other place (not a shape USFM gives, so not in Door43) stays in the verse
  // for the engine, as before #1354; the check at the end still refuses an edit
  // that would drop or change it.
  const labels: { node: unknown; anchor: number | "end" }[] = [];
  const stripped: unknown[] = [];
  let markers = 0;
  for (let i = 0; i < vo.length; i++) {
    const n = vo[i];
    if (isSpeakerLabelNode(n)) {
      let j = i + 1;
      while (j < vo.length && isSpeakerLabelNode(vo[j])) j++;
      if (j >= vo.length) labels.push({ node: n, anchor: "end" });
      else if (isTopLineMarker(vo[j])) labels.push({ node: n, anchor: markers });
      else if (isWordLabelNode(n)) return refuse("label-shape", "a label not followed by a line marker");
      else stripped.push(n);
      continue;
    }
    if (isTopLineMarker(n)) markers++;
    stripped.push(n);
  }
  const shown = { ...(content as Record<string, unknown>), verseObjects: stripped };
  const result = run(shown);
  // The engine changed nothing (it hands its input back): so does this.
  if (result.content === shown) return { ...result, content };
  const out = (result.content as { verseObjects?: unknown[] } | null)?.verseObjects;
  if (!Array.isArray(out)) return refuse("label-shape", "no verse tree");
  const restored: unknown[] = [];
  if (labels.length === 0) restored.push(...out);
  else {
    if (out.filter(isTopLineMarker).length !== markers) return refuse("line-breaks", "the verse's line markers changed");
    const before = bodyWordLayout(stripped);
    const after = bodyWordLayout(out);
    const map = matchWords(before.words, after.words);
    // New words replacing the first word of a speech would sit before its
    // label (#1366): refused unless unambiguous (speechStartRefused). Find/
    // replace only: a typed edit shows the line break, so the translator
    // placed it.
    for (const l of labels) {
      if (!opts.speechStart || l.anchor === "end") continue;
      if (speechStartRefused(before, after, map, l.anchor)) {
        return refuse("label-moved", "new words replacing a speech's first word would sit before its label");
      }
    }
    for (const l of labels) {
      if (l.anchor !== "end" && !markerKeepsItsWords(before, after, map, l.anchor)) {
        return refuse("label-moved", "a label's line marker moved to other words");
      }
    }
    let m = 0;
    for (const n of out) {
      if (isTopLineMarker(n)) {
        for (const l of labels) if (l.anchor === m) restored.push(l.node);
        m++;
      }
      restored.push(n);
    }
    for (const l of labels) if (l.anchor === "end") restored.push(l.node);
  }
  // Every `\sp` label comes back with its text, in order: an edit never drops
  // or blanks one (#1354).
  const spTexts = (nodes: unknown[]) => JSON.stringify(nodes.filter((n) => (n as { tag?: unknown } | null)?.tag === "sp").map(headerLabelText));
  if (spTexts(restored) !== spTexts(vo)) return refuse("label-lost", "a label would be dropped or changed");
  // Renumbering the label words too is intended (#1354): Door43 counts a word
  // over the whole verse, label included, so the export must as well.
  return { ...result, content: { ...(result.content as Record<string, unknown>), verseObjects: renumberTargetOccurrences(restored) } };
}

// A header-band edit (Shell.tsx saveSectionEdit): the `change.index`-th header
// label of the verse (in the order splitSectionHeaders lists them) gets a new
// tag and text, or is removed when `tag` is null. Returns the verse's new
// verseObjects, or `verseObjects` itself when nothing changed.
//
// A `\sp` label written as words keeps its words (#1354): the edit runs the
// edit engine on the label's own words, so each unchanged word keeps its `\w`
// attributes and any `\zaln` around it, and only a changed word loses its
// alignment, the rule a body edit follows. Its footnotes and character markers
// stay. The occurrence numbers are then counted over the whole verse, label
// included, as Door43 counts them. Any other label, a retag (the dropdown
// offers only s1/s2/s3, which hold plain text) or a blank text is written by
// rewriteHeaderLabel as before.
export function editHeaderBand(verseObjects: unknown[], change: { index: number; tag: string | null; text: string }): unknown[] {
  const next: unknown[] = [];
  let changed = false;
  let wordLabel = false;
  let at = 0;
  for (const node of verseObjects) {
    const o = node as Record<string, unknown> | null;
    if (o && isHeaderLabelNode(o) && at++ === change.index) {
      if (isWordLabelNode(o)) wordLabel = true;
      if (change.tag === null) {
        changed = true;
        continue;
      }
      const edited = isWordLabelNode(o) && change.tag === o["tag"] && change.text.trim() !== "" ? editWordLabel(o, change.text) : rewriteHeaderLabel(o, change.tag, change.text);
      if (edited !== o) changed = true;
      next.push(edited);
      continue;
    }
    next.push(node);
  }
  if (!changed) return verseObjects;
  return wordLabel ? renumberTargetOccurrences(next) : next;
}

function editWordLabel(node: Record<string, unknown>, text: string): Record<string, unknown> {
  // usfm-js parks the whitespace after a closed marker (a footnote's `\f*`) on
  // its `nextChar`, which the engine's text skips: the words on either side
  // then read as one, and editing one of them merged both (#1366; `The\f…\f*⏎
  // woman` -> "Thelady"). For the edit that whitespace is a text node of its
  // own, as headerLabelText reads it; usfm-js renders both the same. Only where
  // it is the sole space between them: a text node starting with whitespace
  // after it already parts the words.
  const all = node["children"] as unknown[];
  const kids = all.flatMap((c, i) => {
    const o = c as Record<string, unknown> | null;
    if (!o || o["type"] === "word" || typeof o["nextChar"] !== "string" || !/^\s+$/.test(o["nextChar"] as string)) return [c];
    const next = all[i + 1] as Record<string, unknown> | undefined;
    if (next && next["type"] === "text" && /^\s/.test(String(next["text"] ?? ""))) return [c];
    const { nextChar, ...rest } = o;
    return [rest, { type: "text", text: nextChar }];
  });
  const words = { verseObjects: kids };
  const old = extractEditableText(words);
  if (normalizeEditable(text) === normalizeEditable(old)) return node;
  const result = smartEditVerse(words, old, text);
  const children = (result.content as { verseObjects?: unknown[] } | null)?.verseObjects;
  // The engine handed the words back unchanged (#1366): keep the label as it
  // is, so editHeaderBand returns the verse itself and no save is queued.
  if (!Array.isArray(children) || JSON.stringify(children) === JSON.stringify(kids)) return node;
  return { ...node, children };
}

// usfm-js parks the line break after a footnote's `\f*` on the note's
// `nextChar` (#1372), and every walker in this engine reads only `text`: at the
// end of a USFM line (`\w Body\w*\f + \ft note\f*⏎\w more\w*`) the raw text
// read "Bodymore." while plain and editable text read "Body more.", so a typed
// "more" -> "less" saved "Bodyless." and unaligned both words. For the edit that
// whitespace is a text node of its own, as editWordLabel does for a label
// (#1366); usfm-js exports both shapes as the same bytes. Only where it is the
// sole space: a text node starting with whitespace after the note already
// parts the words. A verse with no such note comes back as the same object.
function splitNoteSeparators(nodes: unknown[]): unknown[] {
  let changed = false;
  const out = nodes.flatMap((c, i) => {
    const o = c as Record<string, unknown> | null;
    if (!o) return [c];
    if (Array.isArray(o["children"])) {
      const kids = splitNoteSeparators(o["children"] as unknown[]);
      if (kids !== o["children"]) {
        changed = true;
        return [{ ...o, children: kids }];
      }
      return [c];
    }
    if (!noteHasTrailingSpace(o)) return [c];
    const next = nodes[i + 1] as Record<string, unknown> | null | undefined;
    if (next && next["type"] === "text" && /^\s/.test(String(next["text"] ?? ""))) return [c];
    changed = true;
    const { nextChar, ...rest } = o;
    return [rest, { type: "text", text: nextChar }];
  });
  return changed ? out : nodes;
}

function withNoteSeparators(content: unknown): unknown {
  const vo = (content as { verseObjects?: unknown[] } | null)?.verseObjects;
  if (!Array.isArray(vo)) return content;
  const split = splitNoteSeparators(vo);
  return split === vo ? content : { ...(content as object), verseObjects: split };
}

function smartReplaceVerseInner(
  content: unknown,
  plainText: string,
  regex: RegExp,
  matchStartInPlain: number,
  matchLenInPlain: number,
  replaceText: string,
  // Find/replace callers (findReplaceVerse.ts) pass `findReplace: true`: a
  // whitespace-only match at a bare marker is then a no-op (see the Impl).
  // Typed saves (smartEditVerse) don't, so a character typed beside the chip
  // keeps the old placement instead of being dropped. They pass `typed: true`
  // instead: `plainText` is then the marker-stripped editable text, which the
  // exact-text guard reads results in (isExactReplace).
  options: { findReplace?: boolean; typed?: boolean } = {},
): SmartReplaceResult {
  content = withNoteSeparators(content);
  const result = smartReplaceVerseImpl(content, plainText, regex, matchStartInPlain, matchLenInPlain, replaceText, options);
  const verseObjectsOut = (result.content as { verseObjects?: unknown[] } | null)?.verseObjects;
  if (Array.isArray(verseObjectsOut)) {
    // Also drop any \zaln milestone left with no \w word, as smartEditVerse's
    // final pass does: the localized rewrite splits a milestone around the
    // change, and the after-half can hold only whitespace or punctuation
    // (deleting the comma from `H1[say ", "] \q1` left `H1[" "]`), which
    // usfm-js exports as a dangling `\zaln-s …\* \zaln-e\*` (#1296). Its
    // children are kept as bare text, so the neighbouring words don't fuse.
    const hoisted = renumberTargetOccurrences(pruneEmptyText(pruneDeadMilestones(hoistOpeningPunctuation(verseObjectsOut))));
    const newContent = { verseObjects: hoisted };
    // The hoist can change the verse's raw text (stepping an opener over a
    // sibling's leading whitespace — see openingPunct.ts), so `result.plainText`
    // (computed before the hoist ran) can go stale. Only recompute when the
    // text actually changed, so every unaffected verse's plainText stays
    // byte-identical to today.
    const textChanged = concatVerseText(verseObjectsOut) !== concatVerseText(hoisted);
    return { ...result, content: newContent, plainText: textChanged ? extractPlainText(newContent) : result.plainText };
  }
  return result;
}

function smartReplaceVerseImpl(
  content: unknown,
  plainText: string,
  regex: RegExp,
  matchStartInPlain: number,
  matchLenInPlain: number,
  replaceText: string,
  options: { findReplace?: boolean; typed?: boolean },
): SmartReplaceResult {
  const verseObjects = (content as { verseObjects?: unknown[] } | null)?.verseObjects;
  // No verseObjects to work with — just rebuild the verse from the new
  // plain text, tokenized.
  if (!Array.isArray(verseObjects)) {
    const before = plainText.slice(0, matchStartInPlain);
    const after = plainText.slice(matchStartInPlain + matchLenInPlain);
    const newPlain = normalize(before + replaceText + after);
    return {
      content: { verseObjects: tokenizeEditableText(newPlain) },
      plainText: newPlain,
      preservedAlignment: false,
    };
  }

  const cloned = cloneVerseObjects(verseObjects);
  const { raw, leaves } = walkLeaves(cloned);
  // Locate the active match in the raw verseObjects concatenation by its
  // position: walk the plain text and raw in lockstep (same characters, any
  // whitespace). Counting the match's occurrence in the plain text and taking
  // that occurrence in raw went wrong beside a line marker with no text node
  // on either side (`H1[name] \q1 H2[this]`, #1307): the stored plain text
  // reads `name this` (extractPlainText puts a space at the marker) but raw
  // reads `namethis`, so `et` matched across the seam first and the save
  // edited `name`/`this` instead of `set`, and a phrase spanning the marker
  // found nothing in raw and flattened the verse. When the two texts' characters
  // don't line up (a stale stored plain text), it falls back to the old
  // occurrence count in raw.
  // Both search a copy of raw with header-label text (`\sp The man speaking`)
  // blanked: raw keeps that text but the plain and editable texts skip it, so
  // the lockstep walk failed after a label and the occurrence count could land
  // in it (`man` edited the label's `man`, #1311). Blanking keeps every offset;
  // see blankHeaderLabels for why the two copies blank it differently.
  const labelFree = blankHeaderLabels(raw, leaves, " ");
  const labelSearch = blankHeaderLabels(raw, leaves, LABEL_FILL);
  const mapped = keepLabelsOutOfEdges(locatePlainRangeInRaw(plainText, labelFree, matchStartInPlain, matchLenInPlain), labelFree, leaves);
  // A whitespace-only match at a marker with no text node beside it: the space
  // is in the plain text only (the marker is the separator), so the tree has
  // nothing to replace. For find/replace, leave the verse as it is; counting
  // occurrences instead would pick some other whitespace in raw, or none and
  // flatten the verse. A typed save gets here when a character is typed right
  // after the line-break chip (the stripped-only space -> `—`); a no-op would
  // drop it, so it keeps the old occurrence count, as before #1307.
  const emptyAtSeam = mapped !== null && mapped.end === mapped.start;
  if (emptyAtSeam && options.findReplace) {
    return { content, plainText, preservedAlignment: true };
  }
  const located = emptyAtSeam ? null : mapped;
  // Raw can contain `\n` (or multi-space) where plainText has a single space —
  // notably around `{...}` word-addition markers and across line-broken
  // `\w` tokens. The strict regex was derived from normalized plainText, so
  // when we search raw, treat each literal space as `\s+` so the same
  // structural match anchors regardless of internal whitespace.
  const rawRegex = relaxWhitespace(regex);
  const rawMatch = located
    ? { index: located.start, length: located.end - located.start }
    : nthMatchIn(labelSearch, rawRegex, countMatchesBefore(plainText, regex, matchStartInPlain) + 1);

  // If the raw search yields nothing (normalization wiped a match, or
  // the match text spans an inline marker token like "\p " that has no
  // counterpart in raw), fall back to the flat tokenized path so we at
  // least produce \w nodes and any embedded markers stay as paragraph
  // nodes.
  if (!rawMatch) {
    const before = plainText.slice(0, matchStartInPlain);
    const after = plainText.slice(matchStartInPlain + matchLenInPlain);
    const newPlain = normalize(before + replaceText + after);
    return {
      content: { verseObjects: tokenizeEditableText(newPlain) },
      plainText: newPlain,
      preservedAlignment: false,
    };
  }

  const rawStart = rawMatch.index;
  const rawEnd = rawStart + rawMatch.length;
  // A line marker carrying a line-leading opener (`\q1 “`, ZEC 1:14 ULT) in
  // the range: the range rebuild can't re-lay a marker's text, and the
  // localized rewrite dropped the marker (`wars. “Your` -> `wars; “your`,
  // #1361). Split the text into a node after the marker, as smartEditVerse
  // does up front (liftMarkerText), and start again on that tree; raw is the
  // same, so the match lands on the same text.
  const lifted = liftLineBreakTextInRange(verseObjects, rawStart, rawEnd);
  if (lifted) return smartReplaceVerseImpl({ verseObjects: lifted }, plainText, regex, matchStartInPlain, matchLenInPlain, replaceText, options);
  // A match that crosses such a marker has a space in the plain text that raw
  // lacks (`name this` against raw `namethis`). Read its words from the plain
  // text, and keep a result only when its visible text is exactly the
  // replacement and its line markers are all still there; otherwise fall to
  // the next path, and last to the flat rebuild the old code reached here.
  const plainMatchText = plainText.slice(matchStartInPlain, matchStartInPlain + matchLenInPlain);
  // An edge pulled back to a header label (keepLabelsOutOfEdges) left the
  // match's whitespace on that side out of the range on purpose; compare
  // without it there, or the leading space of ` {to` after a label reads as a
  // bare seam and the guard flattens a verse main edited (review of #1311).
  let seamText = plainMatchText;
  if (located?.pulledStart) seamText = seamText.replace(/^\s+/, "");
  if (located?.pulledEnd) seamText = seamText.replace(/\s+$/, "");
  let rawSeamText = raw.slice(rawStart, rawEnd);
  if (located?.pulledStart) rawSeamText = rawSeamText.replace(/^\s+/, "");
  if (located?.pulledEnd) rawSeamText = rawSeamText.replace(/\s+$/, "");
  const acrossSeam = located !== null && rawSeamText.replace(/\s+/g, " ") !== seamText.replace(/\s+/g, " ");
  const rawMatchText = acrossSeam ? plainMatchText : raw.slice(rawStart, rawEnd);
  const flatRebuild = (): SmartReplaceResult => {
    const newPlain = normalize(plainText.slice(0, matchStartInPlain) + replaceText + plainText.slice(matchStartInPlain + matchLenInPlain));
    return { content: { verseObjects: tokenizeEditableText(newPlain) }, plainText: newPlain, preservedAlignment: false };
  };
  // A result with the exact text and every marker, but a marker moved past a
  // word the replace kept, is held back so the paths below and the narrowed
  // retry get a chance to keep it in place (#1311). If none does, it is still
  // used, as it was before, rather than the flat rebuild, which drops every
  // line break and alignment.
  let movedMarker: SmartReplaceResult | null = null;
  // A range over a header label's text gets the same guard, so no path drops
  // the label unchecked (a user regex like `.` can still match the search
  // copy's LABEL_FILL when the occurrence count runs).
  const guarded = acrossSeam || rangeTouchesLabel(leaves, rawStart, rawEnd);
  // A range over a line break that does have text beside it (ZEC 6:13 ULT
  // `throne` `".\n"` `\q1` `And`): raw reads like the plain text, so the guard
  // above never ran, and `throne. And` -> `throne. So then` saved the break after
  // the new words (`throne. So then\q1 he`, #1321). Check where each break
  // lands; when one moved past a word the replace kept, try the narrowed retry,
  // and when no retry keeps it in place, use the first result as before. Never
  // the flat rebuild here: every replace across an ordinary line break comes
  // this way. Computed before any path edits `cloned`.
  const breakInRange = !guarded && rangeHoldsLineBreak(cloned, rawStart, rawEnd);
  const keep = (r: SmartReplaceResult | null): SmartReplaceResult | null => {
    if (r && breakInRange && !isExactReplace(verseObjects, r, plainText, matchStartInPlain, matchLenInPlain, replaceText, true, options.typed === true)) {
      return narrowedExact() ?? r;
    }
    if (!r || !guarded) return r;
    if (isExactReplace(verseObjects, r, plainText, matchStartInPlain, matchLenInPlain, replaceText, true, options.typed === true)) return r;
    // Copied: the paths below go on editing `cloned`, which it may share nodes with.
    if (!movedMarker && isExactReplace(verseObjects, r, plainText, matchStartInPlain, matchLenInPlain, replaceText, false, options.typed === true)) {
      const vo = (r.content as { verseObjects?: unknown[] } | null)?.verseObjects;
      movedMarker = Array.isArray(vo) ? { ...r, content: { verseObjects: cloneVerseObjects(vo) } } : r;
    }
    return null;
  };
  // Every path refused a change across the seam. Retry it without the whole
  // words the match and the replacement share at one end, so a marker beside
  // such a word falls outside the change and stays put (`name this` -> `name
  // of that` becomes `this` -> `of that`, after the `\q1`; #1311). The retry
  // must still pass the guard for the whole match; otherwise the held-back
  // result above, and last the flat rebuild.
  const refused = (): SmartReplaceResult => {
    for (const n of narrowedReplaces(plainMatchText, replaceText)) {
      const start = matchStartInPlain + n.trimStart;
      const len = matchLenInPlain - n.trimStart - n.trimEnd;
      const re = new RegExp(plainText.slice(start, start + len).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g");
      const r = keep(smartReplaceVerseImpl(content, plainText, re, start, len, n.replaceText, options));
      if (r) return r;
    }
    return movedMarker ?? flatRebuild();
  };
  // The same narrowed retry for `breakInRange`: a result counts only when it
  // passes the whole match's position check.
  const narrowedExact = (): SmartReplaceResult | null => {
    for (const n of narrowedReplaces(plainMatchText, replaceText)) {
      const start = matchStartInPlain + n.trimStart;
      const len = matchLenInPlain - n.trimStart - n.trimEnd;
      const re = new RegExp(plainText.slice(start, start + len).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g");
      const r = smartReplaceVerseImpl(content, plainText, re, start, len, n.replaceText, options);
      if (r && isExactReplace(verseObjects, r, plainText, matchStartInPlain, matchLenInPlain, replaceText, true, options.typed === true)) return r;
    }
    return null;
  };

  // Smart in-place path requires:
  //   (a) match boundaries align with leaf boundaries — no mid-leaf splits;
  //   (b) word-count parity between find and replace strings;
  //   (c) same number of \w leaves in the affected range as words on
  //       either side, so the 1:1 mapping is unambiguous;
  //   (d) every \w leaf's existing text equals the corresponding word
  //       extracted from rawMatchText — guards against attached punctuation
  //       (e.g. raw `"good,"` parses as text "good" inside a \w then a
  //       sibling text node ",". A naive `split(/\s+/)` would group those
  //       as one token "good," and we'd write "," back into the word leaf.)
  //   (e) at least one word in the match — a zero-word (whitespace /
  //       punctuation-only) change has nothing for the in-place loop to
  //       rewrite, so the edit would be silently discarded; route it to
  //       the localized rewrite instead.
  const affected = leaves.filter((l) => l.start < rawEnd && l.end > rawStart);
  const startsAtBoundary = affected.length > 0 && affected[0].start === rawStart;
  const endsAtBoundary = affected.length > 0 && affected[affected.length - 1].end === rawEnd;
  // Use the same word-run regex as tokenizePlainText so "word characters"
  // (letters / marks / numbers / intra-word `-` `'` `’`) define a word — punctuation
  // doesn't ride along.
  const matchWords = [...rawMatchText.matchAll(WORD_RUN_RE)].map((m) => m[0]);
  const replaceWords = [...replaceText.matchAll(WORD_RUN_RE)].map((m) => m[0]);
  const wordLeaves = affected.filter((l) => isWordLeaf(l.node));
  const wordsMatchLeaves =
    wordLeaves.length === matchWords.length &&
    wordLeaves.every((l, i) => String(l.node["text"]) === matchWords[i]);
  // (f) the NON-word characters (punctuation / inter-word spacing) match too.
  //     The preserve path only rewrites \w leaves and keeps the surrounding
  //     text leaves verbatim, so a punctuation-only difference (find `good`,
  //     replace `good,`) would be silently dropped — the words map 1:1 but the
  //     comma has nowhere to land. Compare the word-stripped skeletons; if they
  //     differ, fall through to the localized rewrite, which re-tokenizes the
  //     region and emits the new punctuation. Collapse whitespace runs first:
  //     `rawMatchText` is sliced from raw leaf text and can carry a `\n` (or a
  //     double space) where the normalized `replaceText` has a single space
  //     (line-broken \w tokens, word-addition `{...}` markers). Without the
  //     collapse a pure 1:1 word replacement spanning such a break fails the
  //     skeleton check and drops to the localized rewrite, which unaligns even
  //     the UNCHANGED words inside the match.
  //
  //     Compare the gaps ELEMENT-WISE, not as one concatenated string:
  //     concatenation is position-blind — "Yahweh." and ".ahweh" both
  //     concatenate to ".", so a punctuation MOVE passed the gate and the
  //     preserve loop (which keeps every non-word text leaf verbatim) either
  //     silently relocated the typed punctuation back to its old slot, or —
  //     when every word was textually unchanged too — discarded the edit
  //     entirely (anyChanged stayed false). Each gap is the run of non-word
  //     chars between two adjacent words (plus the leading/trailing runs),
  //     whitespace-collapsed per the paragraph above.
  const nonWordGaps = (s: string): string[] => {
    const gaps: string[] = [];
    let last = 0;
    for (const m of s.matchAll(WORD_RUN_RE)) {
      const start = m.index ?? 0;
      gaps.push(s.slice(last, start).replace(/\s+/g, " "));
      last = start + m[0].length;
    }
    gaps.push(s.slice(last).replace(/\s+/g, " "));
    return gaps;
  };
  const matchGaps = nonWordGaps(rawMatchText);
  const replaceGaps = nonWordGaps(replaceText);
  const sameSkeleton =
    matchGaps.length === replaceGaps.length && matchGaps.every((g, i) => g === replaceGaps[i]);
  const canPreserve =
    startsAtBoundary &&
    endsAtBoundary &&
    matchWords.length > 0 &&
    matchWords.length === replaceWords.length &&
    wordsMatchLeaves &&
    sameSkeleton;

  if (canPreserve) {
    // 1:1 word mapping. Whitespace text leaves between words stay as-is.
    // Each word leaf whose text actually changes is marked `__edited` so
    // the lift pass below can pop it out of its `\zaln-s` ancestor(s) —
    // a translator's edit invalidates the old alignment, so the new word
    // becomes a bare unaligned chip. Unchanged neighbors stay aligned.
    let anyChanged = false;
    for (let i = 0; i < wordLeaves.length; i++) {
      if (String(wordLeaves[i].node["text"]) !== replaceWords[i]) {
        wordLeaves[i].node["text"] = replaceWords[i];
        wordLeaves[i].node["__edited"] = true;
        anyChanged = true;
      }
    }
    const verseObjectsOut = anyChanged ? stripLiftedMarkers(liftEditedOutOfZaln(cloned)) : cloned;
    const newRaw = rebuildRaw(verseObjectsOut);
    // `cloned` is edited in place, so a refused result can't fall through
    // (the retry starts again from `content`).
    return (
      keep({ content: { verseObjects: verseObjectsOut }, plainText: normalize(newRaw), preservedAlignment: true }) ??
      refused()
    );
  }

  // Single-leaf in-place edit: the change starts and ends within ONE word
  // leaf (e.g. `Praise` → `Praising` types into the middle/end of a single
  // \w word). Splice the new chars directly into that leaf's text. Only
  // safe when the result is a single clean word (no whitespace, no
  // punctuation that would normally split it into multiple \w tokens).
  // Same unalign rule as the preserve path: the edited leaf gets lifted
  // out of its `\zaln-s` ancestor — sibling content like `\qs` / `\f`
  // and the OTHER half of a multi-word milestone survive intact.
  // (Not across a seam: the match there holds a space the leaf doesn't.)
  if (!acrossSeam && affected.length === 1 && isWordLeaf(affected[0].node)) {
    const leaf = affected[0];
    const leafText = String(leaf.node["text"]);
    const newLeafText =
      leafText.slice(0, rawStart - leaf.start) +
      replaceText +
      leafText.slice(rawEnd - leaf.start);
    // Use a local, non-global regex so we don't fight WORD_RUN_RE.lastIndex.
    const ONLY_WORD_RE = new RegExp(`^${WORD_RUN_RE.source}$`, "u");
    if (
      newLeafText.length > 0 &&
      !/\s/.test(newLeafText) &&
      ONLY_WORD_RE.test(newLeafText) &&
      newLeafText !== leafText
    ) {
      leaf.node["text"] = newLeafText;
      leaf.node["__edited"] = true;
      const verseObjectsOut = stripLiftedMarkers(liftEditedOutOfZaln(cloned));
      const newRaw = rebuildRaw(verseObjectsOut);
      return {
        content: { verseObjects: verseObjectsOut },
        plainText: normalize(newRaw),
        preservedAlignment: true,
      };
    }
  }

  // Punctuation-only relayout: the words map 1:1 AND their text is unchanged —
  // the ONLY difference is the surrounding punctuation/whitespace (the preserve
  // path above bailed solely because the skeleton differs). This is a
  // translator wrapping an aligned phrase in brackets / parentheses / quotes
  // (MIC 5:14 `the {poles … goddess} Asherah`). The localized rewrite would
  // re-tokenize the whole range UNALIGNED; instead keep every \w (and its
  // milestone) put and just re-lay the new punctuation around them.
  // Words are compared as WORD_RUN_RE tokens, not 1:1 against the `\w` leaves:
  // relayoutPunctuation maps tokens onto word units itself and returns null
  // when the leaves don't spell them. A split possessive before a line break
  // (`Yahweh’s: \q1 “I`, #1309) otherwise took smartRebuildRange, which writes
  // the range's trailing gap before a line marker that ends the range, moving
  // the opener to the previous line.
  // A match with no word at all (`: “` -> `, “`) takes the relayout too when it
  // crosses a line break; the localized rewrite drops the break (#1309). Other
  // word-less matches keep the localized rewrite, which is fine without one.
  const gapOnlyAtBreak = (start: number, end: number, words: number) =>
    words === 0 && replaceWords.length === 0 && rangeHoldsLineBreak(cloned, start, end);
  const wordsUnchanged =
    startsAtBoundary &&
    endsAtBoundary &&
    (matchWords.length > 0 || gapOnlyAtBreak(rawStart, rawEnd, matchWords.length)) &&
    matchWords.length === replaceWords.length &&
    matchWords.every((mw, i) => mw === replaceWords[i]);
  if (wordsUnchanged) {
    const relaid = keep(relayoutPunctuation(cloned, rawStart, rawEnd, replaceText));
    if (relaid) return relaid;
  }

  // The same punctuation-only change, but a match edge lands INSIDE a leaf
  // (#1292): find `eyes.` ends one character into the top-level `". "` text
  // leaf after the word, so the boundary gate above fails and the localized
  // rewrite rebuilt `eyes` unaligned (the save guard then refused it). Widen
  // the range to the edges of the straddled leaves, carrying their text
  // outside the match into the replacement verbatim, and re-lay punctuation
  // when the words are still unchanged. Words are compared as WORD_RUN_RE
  // tokens; relayoutPunctuation maps them onto the `\w` leaves, so a split
  // possessive (`Yahweh’s` = two `\w` pieces, one token) qualifies (#1304),
  // and it returns null when the leaves don't spell the tokens (a `\w` that
  // still holds punctuation, `Jerusalem.`). A straddled edge must be a `\w`
  // or a plain text leaf, never a marker that carries text. Words are compared
  // on the matched raw text, so a case-insensitive find that recases a word
  // is still a word change and skips this.
  // (Not across a seam: the widened words are read from raw, where the words
  // on either side of the marker are fused.)
  if (!acrossSeam && affected.length > 0 && (!startsAtBoundary || !endsAtBoundary)) {
    const first = affected[0];
    const last = affected[affected.length - 1];
    const plainLeaf = (l: Leaf) => isWordLeaf(l.node) || (l.node["type"] === "text" && !l.node["children"]);
    // Every leaf in the window must be plain or a line-break marker carrying
    // text (usfm-js parks a line-leading `“` on the `\q1` node, ZEC 1:14):
    // relayoutPunctuation keeps that text after the break (#1309). A straddled
    // edge must be plain.
    const windowLeaf = (l: Leaf) => plainLeaf(l) || isLineBreakMarkerNode(l.node);
    if (affected.every(windowLeaf) && (startsAtBoundary || plainLeaf(first)) && (endsAtBoundary || plainLeaf(last))) {
      const widenedMatchWords = [...raw.slice(first.start, last.end).matchAll(WORD_RUN_RE)].map((m) => m[0]);
      const widenedReplace = raw.slice(first.start, rawStart) + replaceText + raw.slice(rawEnd, last.end);
      const widenedReplaceWords = [...widenedReplace.matchAll(WORD_RUN_RE)].map((m) => m[0]);
      const widenedWordsUnchanged =
        (widenedMatchWords.length > 0 || gapOnlyAtBreak(first.start, last.end, widenedMatchWords.length)) &&
        widenedReplaceWords.length === widenedMatchWords.length &&
        widenedMatchWords.every((mw, i) => mw === widenedReplaceWords[i]);
      if (widenedWordsUnchanged) {
        const relaid = relayoutPunctuation(cloned, first.start, last.end, widenedReplace);
        if (relaid) return relaid;
      }
    }
  }

  // Combined word + punctuation edit (the "fix the whole verse at once" flow):
  // the word count / identities changed AND/OR punctuation changed, but the
  // surviving words still map 1:1 onto the old \w leaves. Keep every survivor's
  // alignment, unalign only the genuinely new/changed words, re-lay punctuation.
  // Gated + self-checked; returns null (→ localizedRewriteVerse) on any doubt.
  // No wordsMatchLeaves requirement here: smartRebuildRange forms its own word
  // UNITS (so split possessives like "Yahweh’s" / "Asherahs" are handled) and
  // bails internally if it can't map cleanly.
  if (startsAtBoundary && endsAtBoundary && matchWords.length > 0 && replaceWords.length > 0) {
    const rebuilt = keep(smartRebuildRange(cloned, raw, rawStart, rawEnd, matchWords, replaceText, replaceWords));
    if (rebuilt) return rebuilt;
  }

  // Structural mismatch — fall through to the localized rewrite so only
  // the milestones overlapping the change are destroyed (rather than the
  // whole verse). It rebuilds from `content`, not the `cloned` the paths
  // above may have marked. Hand it the located range so it doesn't recount
  // occurrences itself (#1307).
  const rewritten = localizedRewriteVerse(content, plainText, matchStartInPlain, matchLenInPlain, replaceText, located ?? undefined);
  return keep(rewritten) ?? refused();
}

// Map a match in the plain text (`start`, `len`) to its range in raw, the
// leaves' text joined (walkLeaves / rebuildRaw), by walking both in lockstep:
// non-whitespace characters must agree, whitespace runs of any width (or none,
// at a line marker with no text node beside it) line up with each other.
// Returns null when the characters disagree (the caller falls back to
// counting occurrences) and for an empty match. A whitespace-only match that
// has no whitespace in raw (the space at a bare marker) maps to an empty range.
function locatePlainRangeInRaw(plain: string, raw: string, start: number, len: number): { start: number; end: number } | null {
  if (len <= 0) return null;
  const s = mapStrippedPosToRaw(plain, raw, start);
  const e = mapStrippedPosToRaw(plain, raw, start + len);
  if (s < 0 || e < 0) return null;
  // A match starting on a character starts there in raw too, past any raw
  // whitespace before it (as the old `\s+`-relaxed regex search anchored).
  let rs = s;
  if (!/\s/.test(plain[start])) while (rs < raw.length && /\s/.test(raw[rs])) rs++;
  return { start: rs, end: Math.max(rs, e) };
}

// `raw` (walkLeaves over the same tree) with the text of each header-label
// leaf (`\sp`, `\sr`, `\r`, `\cl`: isHeaderLabelNode) replaced by `fill`, one
// per UTF-16 unit, so raw offsets still hold. The plain and editable texts
// skip that text, so the walk and the searches over raw must too.
//   - The lockstep plain-to-raw walk takes spaces: it collapses whitespace
//     runs, so the label reads as part of the gap it sits in, as in plain text.
//   - A regex search takes LABEL_FILL, which is neither whitespace nor a word
//     character: with spaces, a `\s+` (or a relaxed `said\s+the`) ran through
//     the label, so the occurrence count merged it into a whitespace run and
//     the replace dropped the label (review of #1311).
const LABEL_FILL = "￿";
function blankHeaderLabels(raw: string, leaves: Leaf[], fill: string): string {
  let out = raw;
  for (const l of leaves) {
    if (isHeaderLabelNode(l.node) && l.end > l.start) out = out.slice(0, l.start) + fill.repeat(l.end - l.start) + out.slice(l.end);
  }
  return out;
}

// Is any header label's text inside or across raw [start, end)?
function rangeTouchesLabel(leaves: Leaf[], start: number, end: number): boolean {
  return leaves.some((l) => isHeaderLabelNode(l.node) && l.end > l.start && l.start < end && l.end > start);
}

// A located range whose edge whitespace runs over a blanked header label
// (`said ` -> `` before `\sp The man speaking`): the walk maps that whitespace
// across the blanked text, so the range would cover the label and the replace
// would drop it. Pull the edge back to the label: the start past it when the
// match's text follows the label, otherwise the end to it (a whitespace-only
// match keeps the whitespace before the label, as main replaced). A label with
// matched text on both sides (`said the` around it) stays inside (#1311).
// `pulledStart` / `pulledEnd` say which edge moved: the match's whitespace on
// that side is then not in the range, which must not read as a bare seam.
function keepLabelsOutOfEdges(
  range: { start: number; end: number } | null,
  labelFree: string,
  leaves: Leaf[],
): { start: number; end: number; pulledStart: boolean; pulledEnd: boolean } | null {
  if (!range) return range;
  let { start, end } = range;
  let pulledStart = false;
  let pulledEnd = false;
  for (const l of leaves) {
    if (!isHeaderLabelNode(l.node) || l.end <= l.start || l.end <= start || l.start >= end) continue;
    const textBefore = /\S/.test(labelFree.slice(start, Math.max(start, l.start)));
    const textAfter = /\S/.test(labelFree.slice(Math.min(end, l.end), end));
    if (textBefore && textAfter) continue;
    if (textAfter) {
      start = l.end;
      pulledStart = true;
    } else {
      end = Math.max(start, l.start);
      pulledEnd = true;
    }
  }
  return { start, end: Math.max(start, end), pulledStart, pulledEnd };
}

// Header-label texts in document order (see blankHeaderLabels).
function headerLabelTexts(nodes: unknown[]): string[] {
  const out: string[] = [];
  const walk = (ns: unknown[]) => {
    for (const n of ns ?? []) {
      if (!n || typeof n !== "object") continue;
      if (isHeaderLabelNode(n)) out.push(String((n as Record<string, unknown>)["text"] ?? ""));
      const children = (n as Record<string, unknown>)["children"];
      if (Array.isArray(children)) walk(children);
    }
  };
  walk(nodes);
  return out;
}

// Is `result` exactly the replacement the translator asked for: its visible
// text is the plain text with the match replaced, and every line marker of the
// original verse is still there? Guards the paths that read fused raw text
// when a match crosses a marker with no text node beside it (#1307).
function isExactReplace(
  verseObjects: unknown[],
  result: SmartReplaceResult,
  plainText: string,
  start: number,
  len: number,
  replaceText: string,
  // Also require every line marker to keep its place (below); false checks
  // only the text, the marker count and the labels, as before #1311.
  checkPositions: boolean,
  // smartEditVerse's call: `plainText` is the marker-stripped editable text.
  typed: boolean,
): boolean {
  const want = normalize(plainText.slice(0, start) + replaceText + plainText.slice(start + len));
  const lineMarkers = (nodes: unknown[]): number => {
    let n = 0;
    for (const node of nodes ?? []) {
      if (!node || typeof node !== "object") continue;
      if (isInFlowMarker(node) && !isCharacterWrapper(node)) n++;
      const children = (node as Record<string, unknown>)["children"];
      if (Array.isArray(children)) n += lineMarkers(children);
    }
    return n;
  };
  const out = (result.content as { verseObjects?: unknown[] } | null)?.verseObjects;
  if (!Array.isArray(out)) return false;
  // Read the result in the caller's coordinates. Find/replace passes the
  // tree's plain text, which has a space at every line marker; a typed save
  // (smartEditVerse) passes the marker-stripped editable text, which has one
  // only where the words would otherwise fuse (`them.\q1 And` reads
  // `them.And`). Comparing the typed text with the tree's plain text failed
  // every typed edit across a bare seam in a verse with such a marker, and
  // the flat rebuild dropped all its line breaks (#1311).
  // The two texts agree on a verse with no such marker, so the original alone
  // can't tell them apart; the typed caller says so. A typed edit that adds
  // punctuation at a bare marker (`name\q1 this` -> `name,\q1 this`) types
  // `name,this`, which the plain text reads as `name, this`: every result was
  // refused, and the fallback unaligned `name` and `this` (#1321).
  const strippedText = (c: unknown) => normalize(normalizeEditable(stripMarkerTokens(extractEditableText(c))));
  const original = { verseObjects };
  const typedCoords = (typed || plainText !== extractPlainText(original)) && plainText === strippedText(original);
  const got = typedCoords ? strippedText(result.content) : extractPlainText(result.content);
  // The plain text reads a space at every line marker, so a marker laid in a
  // gap typed with no space (`wars;“the` -> `wars;\q1 “the`) reads `wars;
  // “the`: refusing that left only the narrowed retry, which saved the break
  // after the new words (`wars;“the great\q1 king`, #1380). Allow whitespace
  // the result has beside a marker where the replacement has none only where
  // a line break belongs: after closing punctuation and before an opener
  // (`;|“`). Anywhere else the marker would split a word, trail an opener
  // (`“\q1 I`) or lead a closer (`name\q1 ,`).
  // Typed coordinates have their own marker-space rule (strippedText).
  const textMatches = (): boolean => {
    if (got === want) return true;
    if (typedCoords) return false;
    // Each whitespace run that holds a marker becomes one MARKER_SPACE (a
    // marker with no whitespace beside it drops out), so the walk sees which
    // of got's spaces come from a marker. At the text's edges got is trimmed.
    const MARKER_SPACE = "\u0002";
    const marked = extractPlainText({ verseObjects: withMarkerSentinels(out) })
      .replace(/[\s\u0001]*\u0001[\s\u0001]*/g, (run) => (/\s/.test(run) ? MARKER_SPACE : ""));
    // A straight quote counts as the opener the save curls it to (`;"the`,
    // #1380 part 2).
    const breakSpot = (k: number) =>
      MARKER_CLOSING_RE.test(want[k - 1]) && !/\s/.test(want[k - 1]) && OPENING_PUNCT_RE.test(curlifyString(want[k], want[k - 1], firstCodePoint(want, k + 1)));
    let j = 0;
    for (let i = 0; i < marked.length; i++) {
      const ch = marked[i];
      if (ch === MARKER_SPACE) {
        if (want[j] === " ") j++;
        else if (j > 0 && j < want.length && !breakSpot(j)) return false;
        continue;
      }
      if (ch !== want[j]) return false;
      j++;
    }
    return j === want.length;
  };
  // Neither text shows a header label, so check those separately: a match
  // that spans one (`said the` around `\sp …`) must not rewrite it.
  if (
    !textMatches() ||
    lineMarkers(out) !== lineMarkers(verseObjects) ||
    JSON.stringify(headerLabelTexts(out)) !== JSON.stringify(headerLabelTexts(verseObjects))
  ) {
    return false;
  }
  if (!checkPositions) return true;
  // Each line marker keeps its place beside the words the replace did not
  // change. The count alone let `name this` -> `name of that` save `my name of
  // that\q1 set.`, the break moved past two words (#1311). Positions are counts
  // of non-whitespace characters before the marker, the same in either text.
  // A marker before the change (or after `name`, which both texts start with)
  // keeps its count; one after it shifts by the length change; one between
  // changed words may sit anywhere inside the replacement.
  const coordText = (vo: unknown[]) => (typedCoords ? strippedText({ verseObjects: vo }) : extractPlainText({ verseObjects: vo }));
  const before = markerOffsets(coordText(withMarkerSentinels(verseObjects)));
  const after = markerOffsets(coordText(withMarkerSentinels(out)));
  if (before.length !== after.length) return false;
  const matchText = plainText.slice(start, start + len);
  const s = nonWsCount(plainText.slice(0, start));
  const e = s + nonWsCount(matchText);
  const r = nonWsCount(replaceText);
  const { pre, post } = sharedWordEdges(matchText, replaceText);
  return before.every((n, i) => {
    const m = after[i];
    if (n <= s + pre && m === n) return true;
    if (n >= e - post && m === n + r - (e - s)) return true;
    return n > s + pre && n < e - post && m >= s + pre && m <= s + r - post;
  });
}

// Non-whitespace characters in `s`, by code point.
function nonWsCount(s: string): number {
  let n = 0;
  for (const ch of s) if (!/\s/.test(ch)) n++;
  return n;
}

// A copy of `nodes` with a sentinel text node before every line marker (as
// isExactReplace counts them), so a text extractor shows where each one is.
const MARKER_SENTINEL = "\u0001";
function withMarkerSentinels(nodes: unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const n of nodes ?? []) {
    if (n && typeof n === "object") {
      if (isInFlowMarker(n) && !isCharacterWrapper(n)) out.push({ type: "text", text: MARKER_SENTINEL });
      const children = (n as Record<string, unknown>)["children"];
      out.push(Array.isArray(children) ? { ...(n as Record<string, unknown>), children: withMarkerSentinels(children) } : n);
    } else {
      out.push(n);
    }
  }
  return out;
}

// For each sentinel in `text`, the count of non-whitespace characters before it.
function markerOffsets(text: string): number[] {
  const out: number[] = [];
  let n = 0;
  for (const ch of text) {
    if (ch === MARKER_SENTINEL) out.push(n);
    else if (!/\s/.test(ch)) n++;
  }
  return out;
}

// `s` as alternating gap and word tokens (WORD_RUN_RE), starting and ending
// with a gap, either possibly empty: `name this` -> ["", "name", " ", "this", ""].
function wordTokens(s: string): string[] {
  const out: string[] = [];
  let last = 0;
  for (const m of s.matchAll(WORD_RUN_RE)) {
    const at = m.index ?? 0;
    out.push(s.slice(last, at), m[0]);
    last = at + m[0].length;
  }
  out.push(s.slice(last));
  return out;
}

const sameToken = (a: string, b: string) => a.replace(/\s+/g, " ") === b.replace(/\s+/g, " ");

// How many leading and trailing tokens `a` and `b` share, whole tokens only.
function sharedTokenCounts(a: string[], b: string[]): { lead: number; trail: number } {
  let lead = 0;
  while (lead < a.length && lead < b.length && sameToken(a[lead], b[lead])) lead++;
  let trail = 0;
  while (trail < a.length && trail < b.length && sameToken(a[a.length - 1 - trail], b[b.length - 1 - trail])) trail++;
  return { lead, trail };
}

// The words a match and its replacement share at the start and at the end,
// as non-whitespace character counts (`name this` / `name of that`: 4 and 0).
// A word whose only change is its case counts as shared: it keeps its place
// (#1360), so a marker beside it must too. Without this, a bare marker before
// `Your` in `wars Your` -> `wars; your` had to keep its count right after
// `wars`, before the new `;` (#1361).
function sharedWordEdges(match: string, replacement: string): { pre: number; post: number } {
  const fold = (s: string) => s.toLowerCase();
  const a = wordTokens(match);
  const { lead, trail } = sharedTokenCounts(a.map(fold), wordTokens(replacement).map(fold));
  return {
    pre: nonWsCount(a.slice(0, lead).join("")),
    post: nonWsCount(a.slice(a.length - trail).join("")),
  };
}

// Narrower versions of a replace: the match and the replacement each without
// the whole tokens they share at the start, or else at the end, as long as
// the narrowed match still holds a non-whitespace character. Character counts
// are in the match (`trimStart`, `trimEnd`); `replaceText` is what replaces
// the rest.
function narrowedReplaces(match: string, replacement: string): { trimStart: number; trimEnd: number; replaceText: string }[] {
  const a = wordTokens(match);
  const b = wordTokens(replacement);
  const { lead, trail } = sharedTokenCounts(a, b);
  const out: { trimStart: number; trimEnd: number; replaceText: string }[] = [];
  for (let k = Math.min(lead, a.length - 1); k > 0; k--) {
    const rest = a.slice(k).join("");
    if (!/\S/.test(rest)) continue;
    const trimStart = a.slice(0, k).join("").length;
    // Only a strictly narrower range (an empty leading gap trims nothing), so
    // the retry this feeds always ends.
    if (trimStart > 0) out.push({ trimStart, trimEnd: 0, replaceText: b.slice(k).join("") });
    break;
  }
  for (let k = Math.min(trail, a.length - 1); k > 0; k--) {
    const rest = a.slice(0, a.length - k).join("");
    if (!/\S/.test(rest)) continue;
    const trimEnd = a.slice(a.length - k).join("").length;
    if (trimEnd > 0) out.push({ trimStart: 0, trimEnd, replaceText: b.slice(0, b.length - k).join("") });
    break;
  }
  return out;
}

// Plain-text diff: the smallest contiguous substring change that turns
// `oldText` into `newText`. Returns the start, the length of the deleted
// portion in `oldText`, and the inserted substring. Most user edits boil
// down to exactly one such change (typing into a selection, replacing a
// word, deleting a stretch); for arbitrary multi-region edits we still
// produce a single bounding change, which the localized rewrite handles by
// dropping anything inside that bounding range.
function diffSingleChange(
  oldText: string,
  newText: string,
): { start: number; oldLen: number; newSubstring: string } {
  let prefix = 0;
  const maxPrefix = Math.min(oldText.length, newText.length);
  while (prefix < maxPrefix && oldText[prefix] === newText[prefix]) prefix++;
  let oldSuffix = oldText.length;
  let newSuffix = newText.length;
  while (
    oldSuffix > prefix &&
    newSuffix > prefix &&
    oldText[oldSuffix - 1] === newText[newSuffix - 1]
  ) {
    oldSuffix--;
    newSuffix--;
  }
  return {
    start: prefix,
    oldLen: oldSuffix - prefix,
    newSubstring: newText.slice(prefix, newSuffix),
  };
}

// Letters / marks / numbers that count as the "core" of a word — the same character
// class WORD_RUN_RE builds words from (its intra-word connectors -'’ only
// bind between letters, so they don't matter for a boundary-adjacency test).
const WORD_CORE_RE = new RegExp(WORD_CHAR, "u");

// A minimal diff can report a word edit as a pure insertion: typing "Th"
// immediately before the word "is" diffs as `insert "Th" at offset N`, not
// `replace "is" with "This"`. Left as an insertion, localizedRewriteVerse
// tokenizes the inserted run on its own and emits a SEPARATE \w — so the verse
// ends up with two chips "Th" + "is" instead of one "This" (the ZEC 5:3 bug).
//
// When inserted text abuts existing word characters with no separator, those
// characters form ONE token. Snap the change region outward over the adjacent
// word run(s) so the edit becomes a word REPLACEMENT, which smartReplaceVerse
// rewrites in place on the existing \w leaf (and unaligns it, like any other
// word edit). Returns the diff unchanged when neither side merges — a genuine
// new word, flanked by spaces/punctuation, is left as an insertion.
function snapDiffToWordBoundaries(
  oldText: string,
  newText: string,
  diff: { start: number; oldLen: number; newSubstring: string },
): { start: number; oldLen: number; newSubstring: string } {
  const isCore = (c: string | undefined): boolean => c !== undefined && WORD_CORE_RE.test(c);
  // Intra-word connectors (apostrophe in can't / Isaiah's, hyphen in
  // hello-world, grouping comma in 300,000) bind two core runs into one
  // WORD_RUN_RE token — but ONLY when a core char sits on BOTH sides of the
  // connector. A connector with a core char on just ONE side is ordinary
  // boundary punctuation, not part of a token: a comma or possessive
  // apostrophe typed AFTER a word and before a space (`good,` / `Moses'`), or
  // a trailing grouping comma (`1,000,`). Snapping the match onto the
  // neighbouring word in those cases is wrong — it routes the unchanged word
  // through the localized rewrite, which unaligns it (and for `1,000,` snaps
  // mid-number and splits the token). So a run only "binds" toward a neighbour
  // when its boundary char is core, or is a connector whose OTHER side is core.
  const isConnector = (c: string | undefined): boolean =>
    c === "-" || c === "'" || c === "’" || c === ",";
  const sub = diff.newSubstring;
  const start0 = diff.start;
  const end0 = diff.start + diff.oldLen;
  if (sub.length === 0) {
    // Pure deletion. Nothing is inserted, so nothing merges on the insertion's
    // account — but a deletion whose range holds a gap (a space, a hyphen) and
    // whose BOTH edges sit against word characters pulls two words' remains
    // together: "And alas" -> "Alas" diffs as delete "nd a" (common prefix "A",
    // common suffix "las"). canonicalizePureDeletion already slid it to a
    // word-clean position if one existed, so what reaches here has none. Left
    // mid-word, localizedRewriteVerse keeps a fragment of each word — \w "A" +
    // \w "las", two chips that read as one word (JER 34:5). Snap out to the whole
    // words so it becomes an ordinary word replacement and the fused text
    // tokenizes as one word. A deletion of word characters only, inside ONE
    // word, has no gap in its range and stays as it was; deleting a lone
    // connector or space between word characters (don't -> dont, foo bar ->
    // foobar) does widen, since the result is a single token either way.
    const deleted = oldText.slice(start0, end0);
    if (
      !isCore(oldText[start0 - 1]) ||
      !isCore(oldText[end0]) ||
      ![...deleted].some((c) => !isCore(c))
    ) {
      return diff;
    }
    // Walk out over the whole token: word characters, plus a connector with a
    // word character on BOTH sides (foo-bar, Isaiah's, 300,000). Stopping at
    // the connector would cut the token mid-way and re-create the split.
    let s = start0;
    let e = end0;
    while (s > 0) {
      if (isCore(oldText[s - 1])) s--;
      else if (isConnector(oldText[s - 1]) && isCore(oldText[s - 2]) && isCore(oldText[s])) s--;
      else break;
    }
    while (e < oldText.length) {
      if (isCore(oldText[e])) e++;
      else if (isConnector(oldText[e]) && isCore(oldText[e - 1]) && isCore(oldText[e + 1])) e++;
      else break;
    }
    // Same shared-edge argument as below: the widened range only adds characters
    // common to both texts, so the matching newText window shifts by the delta.
    const newEnd0 = newText.length - (oldText.length - e);
    return { start: s, oldLen: e - s, newSubstring: newText.slice(s, newEnd0) };
  }
  let start = start0;
  let end = end0;
  // A boundary char binds outward if it's core, or a connector whose far side
  // (the next char further INTO the run, or — for a 1-char run — the char on
  // the far side of the change) is also core. Compute both before mutating
  // start/end so the right-edge snap can't disturb the left-edge's lookups.
  const first = sub[0];
  const last = sub[sub.length - 1];
  const bindsLeft =
    isCore(first) ||
    (isConnector(first) && isCore(sub.length > 1 ? sub[1] : oldText[end0]));
  const bindsRight =
    isCore(last) ||
    (isConnector(last) && isCore(sub.length > 1 ? sub[sub.length - 2] : oldText[start0 - 1]));
  // Right edge: inserted run ends in a word char / binding connector that runs
  // straight into the word char after the change → absorb the trailing word.
  if (bindsRight && isCore(oldText[end])) {
    while (end < oldText.length && isCore(oldText[end])) end++;
  }
  // Left edge: inserted run starts with a word char / binding connector that
  // runs straight out of the word char before the change → absorb the leading word.
  if (bindsLeft && isCore(oldText[start - 1])) {
    while (start > 0 && isCore(oldText[start - 1])) start--;
  }
  if (start === start0 && end === end0) return diff;
  // The expansion only ever covers characters shared by oldText / newText (the
  // diff's common prefix on the left, common suffix on the right), so the
  // matching newText window is the same span shifted by the length delta.
  const newEnd = newText.length - (oldText.length - end);
  return { start, oldLen: end - start, newSubstring: newText.slice(start, newEnd) };
}

// A pure insertion has a RANGE of equivalent positions: the inserted block can
// be slid left/right wherever its rotation leaves the result string unchanged.
// diffSingleChange always reports the rightmost such position (it maximizes the
// common prefix). When the inserted text shares a boundary letter with the next
// word, that rightmost position lands MID-word — e.g. inserting "truly " before
// "the" reports `insert "ruly t"` straddling "the" (both start with "t"). snap
// then absorbs the whole "the" into the change, so the localized rewrite re-
// tokenizes "the" UNALIGNED even though the translator only added a word in
// front of it. (Measured: the dominant collateral-unalign family.)
//
// Fix: for a pure insertion, slide the block across all its equivalent
// positions and prefer one where it does NOT straddle a token — using snap
// itself as the straddle oracle (snap leaves a non-straddling insertion
// unchanged). A genuine word-extension ("Th" before "is" → "This", a digit
// against a number, a grouping comma) has NO non-straddling position, so it
// falls through to the original diff and snap handles it exactly as before.
function canonicalizePureInsertion(
  oldText: string,
  newText: string,
  diff: { start: number; oldLen: number; newSubstring: string },
): { start: number; oldLen: number; newSubstring: string } {
  if (diff.oldLen !== 0 || diff.newSubstring.length === 0) return diff;
  const candidates: { start: number; oldLen: number; newSubstring: string }[] = [];
  // Slide left: valid while the block's last char equals the char before it.
  let s = diff.start;
  let b = diff.newSubstring;
  candidates.push({ start: s, oldLen: 0, newSubstring: b });
  while (s > 0 && b[b.length - 1] === oldText[s - 1]) {
    b = oldText[s - 1] + b.slice(0, -1);
    s--;
    candidates.push({ start: s, oldLen: 0, newSubstring: b });
  }
  // Slide right: valid while the block's first char equals the char after it.
  s = diff.start;
  b = diff.newSubstring;
  while (s < oldText.length && b[0] === oldText[s]) {
    b = b.slice(1) + oldText[s];
    s++;
    candidates.push({ start: s, oldLen: 0, newSubstring: b });
  }
  // A position is "clean" when snap finds no token to absorb on either side.
  for (const c of candidates) {
    const snapped = snapDiffToWordBoundaries(oldText, newText, c);
    if (snapped.oldLen === 0 && snapped.start === c.start) return c;
  }
  return diff;
}

// The deletion counterpart of canonicalizePureInsertion. diffSingleChange reports
// the CHARACTER-minimal deletion, which when the deleted word shares a boundary
// letter with a neighbour cuts MID-NEIGHBOUR — e.g. deleting "again" from
// "conceived again and" diffs as delete "gain a" (the "a" of "again" and of
// "and" alias), so localizedRewriteVerse splits the untouched "and" into "a"
// (left inside "again"'s milestone) + "nd". Slide the deleted block across its
// equivalent positions (a rotation that leaves the result unchanged) and pick
// one whose BOTH boundaries sit at word edges, so the range covers a whole word
// and no neighbour is shattered. A deletion with no word-clean position (rare)
// falls through unchanged. (Deletion analogue of the ZEC 5:3 insertion fix.)
function canonicalizePureDeletion(
  oldText: string,
  diff: { start: number; oldLen: number; newSubstring: string },
): { start: number; oldLen: number; newSubstring: string } {
  if (diff.oldLen === 0 || diff.newSubstring.length !== 0) return diff;
  const isCore = (c: string | undefined): boolean => c !== undefined && WORD_CORE_RE.test(c);
  const len = diff.oldLen;
  const straddles = (start: number): boolean =>
    (isCore(oldText[start - 1]) && isCore(oldText[start])) ||
    (isCore(oldText[start + len - 1]) && isCore(oldText[start + len]));
  const candidates: number[] = [diff.start];
  // Slide left: deleting one position earlier is equivalent while the char before
  // the block equals the block's last char.
  let s = diff.start;
  while (s > 0 && oldText[s - 1] === oldText[s + len - 1]) { s--; candidates.push(s); }
  // Slide right: equivalent while the char after the block equals its first char.
  s = diff.start;
  while (s + len < oldText.length && oldText[s + len] === oldText[s]) { s++; candidates.push(s); }
  for (const c of candidates) if (!straddles(c)) return { start: c, oldLen: len, newSubstring: "" };
  return diff;
}

// When two words that SHARE A BOUNDARY LETTER are swapped / reordered (or one is
// an affix of the other), diffSingleChange produces a CHARACTER-minimal bounding
// replacement that cuts MID-WORD — e.g. swapping 'their'/'the' in "their king the"
// diffs as replace "ir king the" → " king their" (the shared "the" stays in the
// common prefix), and 'net'/'dragnet' diffs as replace "net and drag" → "dragnet
// and " (the shared "net" suffix aliases). Left mid-word, smartReplaceVerse's
// boundary gates reject it and it drops to localizedRewriteVerse, which splits a
// milestone mid-word and leaves a FRAGMENT of the OLD word (now carrying the NEW
// word's text) INSIDE the foreign milestone — that fragment renders aligned to
// Hebrew it never belonged to (HOS 7:3, ZEC 7:7, HAB 1:16).
//
// Fix: for a REPLACEMENT whose range straddles a word boundary AND spans MORE
// THAN ONE word, expand both edges out to whole-word boundaries. localizedRewrite
// then drops WHOLE milestones in the range (the reordered words go bare —
// acceptable; reordering legitimately unaligns) instead of transplanting a
// fragment. A SINGLE-word mid-word replacement (Case 5 "that"→"this", or the
// mid-word single-word edits that diff as pure insertions in Cases 25/27) touches
// only one word, so it is left untouched and keeps its own alignment.
function snapReplacementToWordBoundaries(
  oldText: string,
  newText: string,
  diff: { start: number; oldLen: number; newSubstring: string },
): { start: number; oldLen: number; newSubstring: string } {
  if (diff.oldLen === 0 || diff.newSubstring.length === 0) return diff;
  const isCore = (c: string | undefined): boolean => c !== undefined && WORD_CORE_RE.test(c);
  const start0 = diff.start;
  const end0 = diff.start + diff.oldLen;
  const leftMidWord = isCore(oldText[start0 - 1]) && isCore(oldText[start0]);
  const rightMidWord = isCore(oldText[end0 - 1]) && isCore(oldText[end0]);
  if (!leftMidWord && !rightMidWord) return diff; // already on word edges
  // Count how many WORD_RUN_RE tokens the (unexpanded) range overlaps. A single
  // word is a genuine in-word edit — leave it for the in-place / split paths.
  let wordsTouched = 0;
  for (const m of oldText.matchAll(WORD_RUN_RE)) {
    const s = m.index ?? 0;
    const e = s + m[0].length;
    if (s < end0 && e > start0) wordsTouched++;
  }
  if (wordsTouched < 2) return diff;
  // Expand each mid-word edge outward over the rest of its word. These chars sit
  // in the diff's common prefix (left) / suffix (right), so they're identical in
  // oldText / newText — the matching newText window is the same span shifted by
  // the length delta, exactly as snapDiffToWordBoundaries computes it.
  let start = start0;
  let end = end0;
  while (start > 0 && isCore(oldText[start - 1])) start--;
  while (end < oldText.length && isCore(oldText[end])) end++;
  if (start === start0 && end === end0) return diff;
  const newEnd = newText.length - (oldText.length - end);
  return { start, oldLen: end - start, newSubstring: newText.slice(start, newEnd) };
}

// A punctuation-only edit BETWEEN unchanged words can leave the diff's right (or
// left) edge MID-GAP rather than on a word boundary: re-punctuating
// "Uzziah, Jotham, Ahaz," → "(Uzziah); Jotham — Ahaz," diffs as replace
// "Uzziah, Jotham," → "(Uzziah); Jotham —" — the right edge stops after the
// comma that follows "Jotham" (the " Ahaz" tail is common suffix), so it lands
// inside the `", "` text node that separates "Jotham" and "Ahaz". A mid-text-node
// edge fails smartReplaceVerse's `endsAtBoundary` gate, so the words-unchanged
// relayoutPunctuation path never fires and the edit drops to localizedRewrite,
// which unaligns the untouched "Uzziah"/"Jotham" (HOS 1:1).
//
// Fix: when the diff's word SEQUENCE is unchanged (pure punctuation move), expand
// each off-boundary edge to the nearest whole-word boundary — left to the start
// of a word the edge bisects, right to the end of a bisected word OR, when the
// right edge sits in a gap, forward over the next word so the inter-word
// punctuation change is captured as one whole-word range. The expanded chars are
// the diff's common prefix/suffix (identical in both strings), so the matching
// newText window is the same span grown by the same amounts. The range now ends
// on a word boundary and the words stay 1:1, so relayoutPunctuation keeps every
// \w (and its milestone) put. A no-op for anything but a words-unchanged edit, or
// one already on word boundaries.
function snapPunctuationOnlyToWordBoundaries(
  oldText: string,
  newText: string,
  diff: { start: number; oldLen: number; newSubstring: string },
): { start: number; oldLen: number; newSubstring: string } {
  if (diff.oldLen === 0 || diff.newSubstring.length === 0) return diff;
  const start0 = diff.start;
  const end0 = diff.start + diff.oldLen;
  const matchText = oldText.slice(start0, end0);
  const matchWords = [...matchText.matchAll(WORD_RUN_RE)].map((m) => m[0]);
  const replaceWords = [...diff.newSubstring.matchAll(WORD_RUN_RE)].map((m) => m[0]);
  if (matchWords.length === 0) return diff;
  if (matchWords.length !== replaceWords.length) return diff;
  if (!matchWords.every((mw, i) => mw === replaceWords[i])) return diff; // not punct-only
  const runs = [...oldText.matchAll(WORD_RUN_RE)].map((m) => ({ s: m.index ?? 0, e: (m.index ?? 0) + m[0].length }));
  let start = start0;
  let end = end0;
  const leftIn = runs.find((r) => r.s < start0 && r.e > start0);
  if (leftIn) start = leftIn.s;
  const rightIn = runs.find((r) => r.s < end0 && r.e > end0);
  if (rightIn) end = rightIn.e;
  else { const next = runs.find((r) => r.s >= end0); if (next) end = next.e; }
  if (start === start0 && end === end0) return diff;
  // Grown chars are common prefix (left) / suffix (right): identical in newText.
  const rightGrow = end - end0;
  const newStart = start; // left growth is shared prefix → same offset in newText
  const newEnd = (start0 + diff.newSubstring.length) + rightGrow;
  return { start: newStart, oldLen: end - start, newSubstring: newText.slice(newStart, newEnd) };
}

// A stable signature of the inline-marker layout: each marker's tag, the
// number of words that precede it (whitespace-robust), AND the run of
// punctuation that immediately precedes it (the trailing punctuation of the
// previous word). Equal signatures mean the markers weren't touched, so the
// marker reconcile can be skipped; a different signature means a marker was
// added, removed, moved, OR had punctuation moved across it.
//
// The trailing-punctuation term is what catches "move the period to the end of
// the line" edits: a trailing `.`/`,`/`”` on the far side of a `\q` line break
// from its word (`among you \q1 .`) carries the SAME word count before the
// marker whether it sits before or after the marker, so without it the move is
// invisible (markerSignature unchanged → reconcile skipped → the edit no-ops,
// the MIC 5:12 "refuses to move the period" report). Whitespace is trimmed
// first so the term stays whitespace-robust like the word count.
function markerSignature(plain: string): string {
  const re = new RegExp(MARKER_TOKEN_RE.source, MARKER_TOKEN_RE.flags);
  const parts: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(plain)) !== null) {
    const before = stripMarkerTokens(plain.slice(0, m.index));
    const wordsBefore = [...before.matchAll(WORD_RUN_RE)].length;
    const trailPunct = before.replace(/\s+$/u, "").match(/[^\p{L}\p{M}\p{N}\s]+$/u)?.[0] ?? "";
    parts.push(`${m[1]}@${wordsBefore}:${trailPunct}`);
    if (m[0].length === 0) re.lastIndex++;
  }
  return parts.join(",");
}

// Number of inline LINE-BREAK marker tokens (`\q1`, `\p`, `\b`, …) in an
// editable string. `\ts\*` is excluded on purpose: it is a chunk divider whose
// literal label survives the non-chip render, so its presence says nothing
// about whether the editor's chips made it into a capture.
function lineBreakMarkerCount(plain: string): number {
  const re = new RegExp(MARKER_TOKEN_RE.source, MARKER_TOKEN_RE.flags);
  let n = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(plain)) !== null) {
    if (!m[1].startsWith("ts")) n++;
    if (m[0].length === 0) re.lastIndex++;
  }
  return n;
}

// True when `newPlain` looks like a contenteditable capture that LOST the
// editor's marker chips, rather than an edit that deliberately removed them.
//
// Markers live in the editable text as inline chips whose textContent the save
// path reads back. When a capture drops those chips, every word still round-
// trips — so the word tiers preserve the entire verse and all its alignment —
// and then Step 2's reconcileMarkers, which rebuilds the marker layout from the
// captured text ALONE, deletes every marker in the verse and re-inserts none.
// The result is a total, SILENT loss of poetry lineation: `preservedAlignment`
// stays true, so neither the collateral-loss guard nor the unaligned-words
// toast fires. That is exactly what took all 11 `\q` markers out of HOS ULT
// 11:9 / 11:11 / 11:12 in one editing session on 2026-08-11 and shipped them to
// Door43 master, where they sat undetected for a fortnight (#606).
//
// The signature is deliberately narrow: EVERY marker gone, at least one there
// before, and NOT ONE WORD changed. A translator genuinely reflowing poetry
// into prose rewrites words, so that edit still reconciles from the capture. A
// pure marker edit (`oldStripped === newStripped` — deleting a `\q` and nothing
// else) never reaches here; the caller handles it as its own case. What this
// leaves is "the punctuation moved and, at the same instant, all the lineation
// vanished" — which no editing gesture produces, but a dropped chip does.
//
// SCOPE: this covers only the punctuation-only slice. A capture that drops chips
// while ALSO changing a word, or that drops only SOME of them, still loses those
// markers. It has to — from the text alone those are indistinguishable from a
// translator deliberately deleting a marker. This is a backstop, not the cure;
// the root fix is the capture bug (#642).
//
// THE TRADE, accepted deliberately: this ALSO overrides a translator who really
// did mean to delete every mark in a save that changed punctuation as well.
// Their removal is reverted. The ambiguity is fundamental — nothing in the text
// separates the two — so the only choice is which way to be wrong, and the
// reverse error is the one that silently destroyed a chapter's poetry lineation
// and shipped it to Door43. Two things bound the cost:
//   * A marker deletion with NO other change is a PURE marker edit, which never
//     reaches this function and is always honored. "Delete the marks in a save
//     of their own" is the escape hatch.
//   * The save path raises a toast naming what was restored and how to remove it
//     on purpose, so the override is visible to the translator, not just to a
//     developer reading console.warn.
// Codex raised the silent-revert in review of #645; the toast is the answer to
// it. Case 74j pins the behavior so that changing it fails a test.
function markerCaptureLooksDropped(
  oldPlain: string,
  newPlain: string,
  oldStripped: string,
  newStripped: string,
): boolean {
  // Count only LINE-BREAK markers. A `\ts\*` chunk divider prints its literal
  // label even in the non-chip render (highlight.ts:1066), so it can survive a
  // capture that lost every `\q`/`\p` chip — testing "no markers at all" would
  // let one stray divider defeat the whole guard.
  if (lineBreakMarkerCount(oldPlain) === 0) return false;
  if (lineBreakMarkerCount(newPlain) !== 0) return false;
  if (oldStripped === newStripped) return false; // pure marker edit — honor it
  // nfc() so a pure combining-mark-order difference between the tree-derived
  // baseline and the DOM capture cannot read as a changed word (the UHB-vs-NFC
  // hazard hebrew.ts documents). The join character can never appear inside a
  // word token, so the comparison stays injective over the token array.
  const words = (s: string) =>
    nfc([...s.matchAll(WORD_RUN_RE)].map((m) => m[0]).join("\u0000"));
  return words(oldStripped) === words(newStripped);
}

// Punctuation that ENDS a line, so it stays before an anchored line break.
// Mirrors reconcileMarkers' own CLOSING class (whitespace included) so a layout
// built here splits each gap exactly where reconcileMarkers would.
const CLOSING_RUN_RE = /^[\s,.;:!?)\]}”’…]*/u;

// Rebuild the baseline's marker layout ON TOP OF the captured text.
//
// The anchors (how many words precede each marker) come from `oldPlain`, which
// is valid precisely because the guard only fires when the word sequence is
// unchanged. But the punctuation each marker leads is read from `newPlain`, so
// punctuation the translator edited AT a line break is taken from what they
// actually typed. Handing reconcileMarkers `oldPlain` wholesale instead would
// give it a pre-edit `leadPunct`, which can split the gap at the wrong
// character and strand newly typed punctuation on the following line.
const NON_WS = /\s+/g;
const stripWs = (s: string) => s.replace(NON_WS, "");

// One marker's position expressed the way it can be transplanted: which word it
// follows, plus the gap it sat in and where inside that gap it sat — both
// recorded by NON-WHITESPACE content so they survive whitespace normalization.
interface MarkerPlacement {
  tag: string;
  wordsBefore: number;
  leadNonWs: string; // gap content BEFORE the marker
  gapNonWs: string; // the whole gap's content
  padBefore: boolean; // the marker was separated from the text by whitespace
}

// Split an editable string into its marker-free text and the placement of every
// marker in it. Positions are measured in the STRIPPED text, so they are
// directly comparable across two strings that share a word sequence.
function parseLayout(plain: string): { stripped: string; markers: MarkerPlacement[] } {
  const re = new RegExp(MARKER_TOKEN_RE.source, MARKER_TOKEN_RE.flags);
  let stripped = "";
  let last = 0;
  const seen: { tag: string; pos: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(plain)) !== null) {
    stripped += plain.slice(last, m.index);
    // Mirror stripMarkerTokens' anti-fusion rule so the stripped text here and
    // the engine's own newStripped agree on where words begin and end.
    const left = plain.slice(Math.max(0, m.index - 2), m.index);
    const right = plain.slice(m.index + m[0].length, m.index + m[0].length + 2);
    seen.push({ tag: m[1], pos: stripped.length });
    if (joinWouldFuse(left, right)) stripped += " ";
    last = m.index + m[0].length;
    if (m[0].length === 0) re.lastIndex++;
  }
  stripped += plain.slice(last);

  const hits = [...stripped.matchAll(WORD_RUN_RE)];
  const starts = hits.map((h) => h.index ?? 0);
  const ends = hits.map((h) => (h.index ?? 0) + h[0].length);
  const markers = seen.map(({ tag, pos }) => {
    let wordsBefore = 0;
    while (wordsBefore < ends.length && ends[wordsBefore] <= pos) wordsBefore++;
    const gapStart = wordsBefore === 0 ? 0 : ends[wordsBefore - 1];
    const gapEnd = wordsBefore >= starts.length ? stripped.length : starts[wordsBefore];
    const lo = Math.min(gapStart, gapEnd);
    const hi = Math.max(gapStart, gapEnd);
    return {
      tag,
      wordsBefore,
      leadNonWs: stripWs(stripped.slice(lo, Math.min(Math.max(pos, lo), hi))),
      gapNonWs: stripWs(stripped.slice(lo, hi)),
      // extractEditableText separates a marker from preceding text with the
      // tree's own whitespace; a verse-final marker's space is trimmed off the
      // stripped text, so remember it explicitly and re-emit it.
      padBefore: pos === 0 || /\s/.test(stripped[pos - 1] ?? " "),
    };
  });
  return { stripped, markers };
}

function reanchorMarkers(oldPlain: string, newPlain: string): string {
  const base = parseLayout(oldPlain);
  // Build on the capture's MARKER-FREE text and re-emit the baseline's complete
  // marker list. Working off the raw capture instead would (a) tokenize a
  // surviving `\ts\*` label as the word "ts", displacing every anchor after it,
  // and (b) re-emit that divider on top of the one already there.
  const stripped = parseLayout(newPlain).stripped;
  const hits = [...stripped.matchAll(WORD_RUN_RE)];
  const starts = hits.map((h) => h.index ?? 0);
  const ends = hits.map((h) => (h.index ?? 0) + h[0].length);

  const inserts: { pos: number; tag: string; padBefore: boolean }[] = [];
  for (const mk of base.markers) {
    const gapStart = mk.wordsBefore === 0 ? 0 : (ends[mk.wordsBefore - 1] ?? stripped.length);
    const gapEnd = mk.wordsBefore >= starts.length ? stripped.length : starts[mk.wordsBefore];
    const lo = Math.min(gapStart, stripped.length);
    const hi = Math.max(lo, gapEnd);
    const gap = stripped.slice(lo, hi);
    let pos: number;
    if (stripWs(gap) === mk.gapNonWs) {
      // The edit did not touch this gap, so the translator's own placement is
      // still the best answer: replay the baseline's split verbatim, counting
      // non-whitespace characters. This is what keeps a line-ending em-dash on
      // the line it ends — the fixed CLOSING class cannot tell that from a
      // line-OPENING dash, which is precisely what reconcileMarkers' own
      // comment warns about.
      let seenNonWs = 0;
      let i = 0;
      while (i < gap.length && seenNonWs < mk.leadNonWs.length) {
        if (!/\s/.test(gap[i])) seenNonWs++;
        i++;
      }
      // Pull the separating space in front of the marker only if the baseline
      // had one. A marker the translator wrote flush against a word
      // (`storm\q1 and`) sits BEFORE the space stripMarkerTokens synthesizes to
      // keep those two words apart, not after it.
      if (mk.padBefore) while (i < gap.length && /\s/.test(gap[i])) i++;
      pos = lo + i;
    } else if (mk.gapNonWs.length > 0 && mk.leadNonWs === mk.gapNonWs) {
      // The edit changed this gap, but in the baseline the marker sat AFTER all
      // of its punctuation — the break came at the end of the line. Keep that
      // role: put it after the new punctuation too. This is what carries a
      // translator's `deceit,` -> `deceit—` through without stranding the new
      // dash on the next line, which the CLOSING class alone cannot do (it does
      // not contain the dash, and cannot tell a line-ending one from a
      // line-opening one — see reconcileMarkers' own comment).
      pos = hi;
    } else if (mk.leadNonWs === "") {
      // The marker LED its gap's punctuation (an opening quote belongs to the
      // new line), so keep it at the front.
      pos = lo;
    } else {
      // Mixed: punctuation on both sides of the marker, and the edit changed
      // it. Nothing in the baseline describes the new gap, so fall back to the
      // closing-punctuation heuristic.
      pos = lo + (CLOSING_RUN_RE.exec(gap)?.[0].length ?? 0);
    }
    inserts.push({ pos, tag: mk.tag, padBefore: mk.padBefore });
  }

  inserts.sort((a, b) => a.pos - b.pos);
  let out = "";
  let cursor = 0;
  for (const ins of inserts) {
    const at = Math.max(ins.pos, cursor);
    out += stripped.slice(cursor, at);
    if (ins.padBefore && out.length > 0 && !/\s$/.test(out)) out += " ";
    out += `\\${ins.tag} `;
    cursor = at;
  }
  return normalizeEditable(out + stripped.slice(cursor));
}

// Test-only escape hatches for the self-fidelity sweep in
// scripts/hos606-fidelity.mjs and the property test in replace.test.mjs.
// Not part of the module's public surface.
export const __reanchorMarkersForTest = reanchorMarkers;
export const __stripMarkerTokensForTest = stripMarkerTokens;

// Re-lay the inert position markers (\p, \q1, \q2, \ts\*) of a verse to match
// the edited text. Markers ARE text tokens in editable space but have NO raw
// text in the verse tree, so diffing them is what destroys alignment: removing
// the trailing \q1 kills the diff's common suffix, ballooning the change
// across the whole verse so localizedRewriteVerse flattens every \zaln
// milestone. Handle them structurally instead: keep every non-marker node
// (words, text, milestones — and thus all alignment) verbatim, drop the
// existing inert markers, and re-insert the edited verse's markers at their
// new positions. Position is anchored by the number of words that precede each
// marker, which is robust to whitespace differences between editable and raw
// text. A marker whose anchor falls inside a multi-word milestone lands just
// after that milestone rather than splitting it — a cosmetic line-break
// placement at worst, never a loss of alignment or text.
//
// Runs both for pure marker edits and as the second step of a combined
// word+marker edit (after the word change has already been applied to the
// tree); either way the tree's word sequence matches `newPlain`, so the
// word-count anchors line up.
function reconcileMarkers(content: unknown, newPlain: string): SmartReplaceResult {
  const verseObjects = (content as { verseObjects?: unknown[] } | null)?.verseObjects;
  if (!Array.isArray(verseObjects)) {
    return {
      content: { verseObjects: tokenizeEditableText(newPlain) },
      plainText: normalize(newPlain),
      preservedAlignment: false,
    };
  }
  const cloned = cloneVerseObjects(verseObjects);
  // Every node that isn't an inert in-flow marker is kept exactly — this is
  // where the \w words and \zaln milestones live. (Markers only ever sit at
  // top level in aligned source: they wrap milestones, never nest inside one.)
  // Character wrappers (`\qs Selah\qs*`) are `type:"quote"` too, so
  // isInFlowMarker matches them — but they hold aligned content, not a line
  // break; keep them as content nodes or their wrapped word is dropped.
  // `\qa` acrostic headings are `type:"quote"` as well, and are NOT in
  // MARKER_TOKEN_RE (they never enter the editable text) — so if they were
  // dropped here they would never be rebuilt and the heading would be lost.
  // Keep them as content nodes; their label rides along on `content` (#708).
  const contentNodes = cloned.filter(
    (n) => !isInFlowMarker(n) || isCharacterWrapper(n) || isAcrosticHeading(n),
  );

  const countWords = (s: string): number => [...s.matchAll(WORD_RUN_RE)].length;

  // The trailing run of non-word characters (punctuation + whitespace) in
  // `text` — i.e. whatever the translator placed AFTER the last word. `\w`-class
  // chars (letters/marks/numbers + intra-word joiners, the WORD_CHAR set) end the
  // run, so a preceding marker's `q1`/`p` tag can't bleed into it.
  const TRAILING_NONWORD_RE = new RegExp(`[^${WORD_CHAR.slice(1, -1)}]*$`, "u");

  // The edited verse's marker layout, each anchored by how many words precede it,
  // PLUS the punctuation the translator typed immediately before the marker token
  // (`leadPunct`). That captured position is authoritative — it's where the user
  // put the marker relative to the surrounding punctuation — so it drives the
  // gap split below instead of a fixed closing-punctuation heuristic (which can't
  // tell a line-ending em-dash from a line-opening one).
  const markers: { node: unknown; wordsBefore: number; leadPunct: string }[] = [];
  const re = new RegExp(MARKER_TOKEN_RE.source, MARKER_TOKEN_RE.flags);
  let m: RegExpExecArray | null;
  while ((m = re.exec(newPlain)) !== null) {
    const before = newPlain.slice(0, m.index);
    const wordsBefore = countWords(stripMarkerTokens(before));
    const leadPunct = TRAILING_NONWORD_RE.exec(before)?.[0] ?? "";
    markers.push({ node: nodeForMarker(m[1]), wordsBefore, leadPunct });
    if (m[0].length === 0) re.lastIndex++;
  }

  // Walk the content nodes, inserting each marker at the position where the
  // running word count reaches its anchor. The subtlety is WHERE within the
  // punctuation around that boundary the marker lands: a `\q`/`\p` is a line
  // break, so punctuation that trails the anchor word belongs to the previous
  // line and stays BEFORE the marker, while punctuation that leads the next word
  // belongs to the new line and stays AFTER it. The translator already told us
  // which is which — `leadPunct` is exactly the punctuation they typed before the
  // marker token — so we split the gap there. A fixed closing-punctuation class
  // can't make this call: an em-dash ENDS a line as often as it OPENS one
  // (`city—\q2 (and` vs `companion”\q1 —the`), and hard-coding it as
  // "non-closing" stranded every line-ending dash/paren on the next line. CLOSING
  // is the FALLBACK only — used when the captured position can't be matched
  // against the tree gap (e.g. a marker with no surrounding text to anchor it).
  const CLOSING = /[\s,.;:!?)\]}”’…]/;

  // Split a 0-word gap so its prefix equals `leadPunct` — the punctuation the
  // translator put before the marker — tolerating whitespace differences between
  // the captured plain text and the tree's gap. Returns the split index, or -1
  // when `leadPunct`'s non-whitespace run isn't a clean prefix of `gap` (caller
  // falls back to CLOSING).
  const splitAtLead = (gap: string, leadPunct: string): number => {
    const target = leadPunct.replace(/\s+/g, "");
    let i = 0;
    let matched = 0;
    while (i < gap.length && matched < target.length) {
      if (!/\s/.test(gap[i])) {
        if (gap[i] !== target[matched]) return -1; // punctuation diverged
        matched++;
      }
      i++;
    }
    if (matched < target.length) return -1; // gap ran out before matching
    while (i < gap.length && /\s/.test(gap[i])) i++; // pull trailing ws before marker
    return i;
  };
  const isBareText = (n: unknown): n is { type: "text"; text: string } => {
    const o = n as Record<string, unknown> | null;
    return !!o && o["type"] === "text" && typeof o["text"] === "string";
  };
  // Pull the LEADING closing-punctuation run out of a word-bearing milestone
  // (or wrapper) node so it can be re-emitted BEFORE an anchored line-break
  // marker. The no-gap shape that needs this: a `\w hello\w*` milestone abutting
  // the `\q` marker with NO bare text gap between them. When the translator adds
  // closing punctuation before the marker (`hello\q1 world` → `hello, \q1 world`),
  // the relayout/reassembly tiers have nowhere to park the comma in hello's
  // (text-free) milestone, so it lands as the leading text of the FOLLOWING
  // word's milestone — i.e. AFTER the marker, trapped on the wrong line. The
  // bare-gap split below only re-splits TOP-LEVEL bare text gaps; it cannot reach
  // inside a milestone. This does. Honor the marker's typed position (leadPunct)
  // when it cleanly prefixes the leading run; otherwise fall back to the closing-
  // punctuation class (splitGapAtMarker). Returns the extracted closing run and
  // mutates `node` to drop it; returns "" (node untouched) when there's no leading
  // closing-punct child to pull. Opening punctuation / a line-leading em-dash
  // isn't closing, so it stays inside the milestone, after the marker.
  const pullLeadingClosing = (node: unknown, leadPunct: string): string => {
    const o = node as Record<string, unknown> | null;
    if (!o || !Array.isArray(o["children"])) return "";
    const kids = o["children"] as unknown[];
    if (kids.length === 0 || !isBareText(kids[0])) return "";
    const leadText = (kids[0] as { text: string }).text;
    let split = splitAtLead(leadText, leadPunct);
    if (split < 0) {
      const { closing } = splitGapAtMarker(leadText);
      split = closing.length;
    }
    if (split <= 0) return "";
    const closing = leadText.slice(0, split);
    const rest = leadText.slice(split);
    if (rest) (kids[0] as { text: string }).text = rest;
    else kids.shift();
    return closing;
  };
  // The mirror of pullLeadingClosing: text that trails the PREVIOUS milestone's
  // last word but was typed AFTER the marker belongs to the new line. The
  // punctuation relayout writes a whole inter-word gap into the first text leaf
  // it finds, so an opener typed at the start of a `\q1` line lands in the
  // previous milestone's own trailing comma leaf (`H1[say ",“"]`), before the
  // marker, and the save-time curl then reads it as a closing quote (#1282).
  // Split that trailing run at the first marker's `leadPunct` (what the
  // translator typed before it); keep the prefix in the milestone. When several
  // markers flush at this one anchor (`\q1 “\q2`), each later marker's
  // `leadPunct` is the text typed between it and the marker before, so the rest
  // is split the same way: pieces[k] is the text to emit right after marker k.
  // Returns null (node untouched) when any typed position can't be matched,
  // nothing but whitespace would move, or the run holds a letter or digit (a
  // legacy word kept as a text leaf is never pulled out of its milestone).
  const pullTrailingAfterLead = (node: unknown, leads: string[]): string[] | null => {
    const top = (node as { children?: unknown } | null)?.children;
    if (isBareText(node) || !Array.isArray(top)) return null;
    let kids: unknown[] = top;
    // Descend into a nested milestone that ends the node (`H1[H2[w ","]]`).
    while (kids.length > 0 && !isBareText(kids[kids.length - 1])) {
      const inner = (kids[kids.length - 1] as { children?: unknown } | null)?.children;
      if (!Array.isArray(inner)) return null;
      kids = inner;
    }
    let first = kids.length;
    while (first > 0 && isBareText(kids[first - 1])) first--;
    if (first === kids.length || first === 0) return null;
    const leaves = kids.slice(first) as { text: string }[];
    const trailing = leaves.map((l) => l.text).join("");
    let keep = splitAtLead(trailing, leads[0]);
    if (keep < 0) return null;
    let rest = trailing.slice(keep);
    if (rest.trim() === "" || /[\p{L}\p{N}]/u.test(rest)) return null;
    const pieces: string[] = [];
    for (let k = 1; k < leads.length; k++) {
      const split = splitAtLead(rest, leads[k]);
      if (split < 0) return null;
      pieces.push(rest.slice(0, split));
      rest = rest.slice(split);
    }
    pieces.push(rest);
    for (const leaf of leaves) {
      const kept = leaf.text.slice(0, keep);
      keep -= kept.length;
      leaf.text = kept;
    }
    return pieces;
  };
  const out: unknown[] = [];
  let wordCount = 0;
  let mi = 0;
  const flushable = (): boolean =>
    mi < markers.length && markers[mi].wordsBefore <= wordCount;
  let ni = 0;
  while (ni < contentNodes.length) {
    const node = contentNodes[ni];
    const nodeWords = countWords(rawTextOfNode(node));
    if (nodeWords > 0 || !isBareText(node)) {
      // Word-bearing node (or a wordless milestone) — a marker anchored here
      // breaks the line right before it. If this node's leading text is closing
      // punctuation that belongs to the PREVIOUS line (the no-gap milestone shape
      // above), pull it out and emit it BEFORE the marker so it stays on that line.
      // Likewise, text trailing the previous node that was typed AFTER the
      // marker moves past it. Only when the marker anchors exactly at that
      // node's end (not inside a multi-word milestone it merely lands after),
      // and never together with pullLeadingClosing, which would swap the two
      // runs' order in the text.
      let opening: string[] | null = null;
      if (flushable()) {
        if (markers[mi].wordsBefore === wordCount && out.length > 0) {
          const leads: string[] = [];
          for (let j = mi; j < markers.length && markers[j].wordsBefore <= wordCount; j++) {
            leads.push(markers[j].leadPunct);
          }
          opening = pullTrailingAfterLead(out[out.length - 1], leads);
        }
        const closing = opening ? "" : pullLeadingClosing(node, markers[mi].leadPunct);
        if (closing) out.push({ type: "text", text: closing });
      }
      for (let k = 0; flushable(); k++) {
        out.push(markers[mi++].node);
        if (opening?.[k]) out.push({ type: "text", text: opening[k] });
      }
      out.push(node);
      wordCount += nodeWords;
      ni++;
      continue;
    }
    // A run of consecutive 0-word text nodes sits between two words. If no
    // marker anchors in this gap, pass the nodes through untouched. Otherwise
    // split the combined run at the trailing-punctuation / leading-content
    // boundary and drop the pending marker(s) there.
    let combined = "";
    let nj = ni;
    for (; nj < contentNodes.length; nj++) {
      const cn = contentNodes[nj];
      if (!isBareText(cn) || countWords(cn.text) !== 0) break;
      combined += cn.text;
    }
    if (!flushable()) {
      for (let k = ni; k < nj; k++) out.push(contentNodes[k]);
    } else {
      // Honor the marker's typed position (leadPunct) when it cleanly maps onto
      // the tree gap; otherwise fall back to the closing-punctuation heuristic.
      let split = splitAtLead(combined, markers[mi].leadPunct);
      if (split < 0) {
        split = 0;
        while (split < combined.length && CLOSING.test(combined[split])) split++;
      }
      const before = combined.slice(0, split);
      const after = combined.slice(split);
      if (before) out.push({ type: "text", text: before });
      while (flushable()) out.push(markers[mi++].node);
      if (after) out.push({ type: "text", text: after });
    }
    ni = nj;
  }
  while (mi < markers.length) {
    out.push(markers[mi].node);
    mi++;
  }

  const newRaw = rebuildRaw(out);
  return {
    content: { verseObjects: out },
    plainText: normalize(newRaw),
    preservedAlignment: true,
  };
}

// After reconcileMarkers: put back a word separator the edit lost at a seam
// between two top-level nodes (#1294). A marker with no text node on either side
// (`H1[say] \q1 H2[The]`) reads `say The` in the stripped text, but that space
// exists only there (stripMarkerTokens adds it). A word typed at the END of the
// line (`say Word\q1 The`) diffs with the common prefix claiming that space as
// its separator, and once the marker moves past the new word nothing in the tree
// separates it from `say`: it saved as `sayWord`. Only a seam between two
// adjacent content nodes (no marker between them) whose texts fuse into one
// token is touched, and only where `newStripped` has whitespace at that spot, so
// a stored `H1[Yahweh] "’s"` stays joined. If the run after the seam ends in a
// whitespace-only text node right before a marker the translator typed with no
// space before it, that node is the misplaced separator and moves to the seam;
// otherwise a new " " goes in. Returns null when nothing changes, or when the
// tree's text and `newStripped` disagree outside whitespace.
function separateFusedSeams(verseObjects: unknown[], newStripped: string, layout: string): unknown[] | null {
  const isLayoutMarker = (n: unknown): boolean =>
    isInFlowMarker(n) && !isCharacterWrapper(n) && !isAcrosticHeading(n);
  const isWS = (c: string): boolean => /\s/.test(c);
  const raws = verseObjects.map(rawTextOfNode);
  const starts: number[] = [];
  let raw = "";
  for (const r of raws) {
    starts.push(raw.length);
    raw += r;
  }
  // wsBefore[i]: newStripped has whitespace right before the non-whitespace
  // char that raw[i] matches.
  const wsBefore: boolean[] = [];
  let s = 0;
  for (let i = 0; i < raw.length; i++) {
    if (isWS(raw[i])) continue;
    let sawWS = false;
    while (s < newStripped.length && isWS(newStripped[s])) {
      sawWS = true;
      s++;
    }
    if (newStripped[s] !== raw[i]) return null;
    wsBefore[i] = sawWS;
    s++;
  }
  if (newStripped.slice(s).trim() !== "") return null;

  const tokens = [...layout.matchAll(new RegExp(MARKER_TOKEN_RE.source, MARKER_TOKEN_RE.flags))];
  const insertBefore = new Map<number, unknown>();
  const removed = new Set<number>();
  for (let i = 0; i + 1 < verseObjects.length; i++) {
    if (isLayoutMarker(verseObjects[i]) || isLayoutMarker(verseObjects[i + 1])) continue;
    if (!raws[i] || !raws[i + 1] || !joinWouldFuse(raws[i], raws[i + 1])) continue;
    if (!wsBefore[starts[i + 1]]) continue;
    // The first layout marker after the seam; reconcileMarkers emits them in
    // layout order, so its ordinal finds its token in the typed layout.
    let m = i + 2;
    while (m < verseObjects.length && !isLayoutMarker(verseObjects[m])) m++;
    const ws = verseObjects[m - 1] as { type?: unknown; text?: unknown } | undefined;
    const token = tokens[verseObjects.slice(0, m).filter(isLayoutMarker).length];
    const movable =
      m < verseObjects.length && m - 1 > i + 1 && !removed.has(m - 1) &&
      ws?.type === "text" && typeof ws.text === "string" && ws.text.trim() === "" &&
      !!token && (token.index ?? 0) > 0 && !isWS(layout[(token.index ?? 0) - 1]);
    if (movable) removed.add(m - 1);
    insertBefore.set(i + 1, movable ? ws : { type: "text", text: " " });
  }
  if (insertBefore.size === 0) return null;
  const out: unknown[] = [];
  verseObjects.forEach((node, k) => {
    if (insertBefore.has(k)) out.push(insertBefore.get(k));
    if (!removed.has(k)) out.push(node);
  });
  return out;
}

// Top-level entry point for "the user just typed in a contentEditable
// representation of this verse's plain text — please update the
// verseObjects without nuking alignment for unchanged parts."
//
// First we try the preserve path via smartReplaceVerse on the diff; if the
// word counts don't line up, we drop to localizedRewriteVerse.
// A `\sp` label written as words is shown to the engine as a plain-text label
// for the length of the edit (withWordLabelsAsText, #1350).
export function smartEditVerse(
  content: unknown,
  oldPlain: string,
  newPlain: string,
  // Set ONLY by the editor's DOM-capture save path. The dropped-marker-chip
  // guard below is a statement about a contenteditable capture, so it must not
  // run where `newPlain` was derived from a stored TREE — verseRebase renders
  // both sides with extractEditableText, and a tree that genuinely has no
  // markers is authoritative there. Defaults off so every non-DOM caller keeps
  // the old behavior. (#606)
  opts: { capturedFromDom?: boolean } = {},
): SmartReplaceResult {
  return withHeadingsAside(content, (shown) => withWordLabelsAsText(shown, (c) => smartEditVerseInner(c, oldPlain, newPlain, opts)));
}

function smartEditVerseInner(
  content: unknown,
  oldPlain: string,
  newPlain: string,
  opts: { capturedFromDom?: boolean },
): SmartReplaceResult {
  // The diff is character-exact (diffSingleChange), but `oldPlain` is the
  // whitespace-collapsed extractEditableText baseline while `newPlain` is
  // the raw textContent / innerText captured from the contenteditable. A
  // single divergent tail char (trailing space, innerText block-newline,
  // toolbar `&nbsp;`, `&#8203;` placeholder) collapses the common suffix to
  // zero, so the change range balloons to the verse end and the localized
  // rewrite drops every \zaln-s after the edit. Normalize both sides
  // identically so the diff sees only the genuine edit. `oldPlain` already
  // arrives normalized, so this is a no-op on it.
  oldPlain = normalizeEditable(oldPlain);
  newPlain = normalizeEditable(newPlain);
  if (oldPlain === newPlain) {
    return { content, plainText: oldPlain, preservedAlignment: true };
  }

  // usfm-js parks the leading punctuation after a marker (`\q2 “…`) on the
  // marker node's `text`. extractEditableText surfaces it into oldPlain, so the
  // tree must agree or the diff offsets skew (the typed quote "pops" to the
  // wrong side) and reconcileMarkers — which rebuilds markers from the tag
  // alone — would drop it. Split it into a plain text node up front so every
  // tier below sees the same shape the baseline does. No-op once a verse has
  // been saved through here.
  {
    const vo = (content as { verseObjects?: unknown[] } | null)?.verseObjects;
    if (Array.isArray(vo)) content = { verseObjects: liftMarkerText(vo) };
  }
  // The line break after a footnote, as a text node (#1372).
  content = withNoteSeparators(content);

  // Inline markers (\p, \q1, \q2, \ts\*) are surfaced as text tokens in the
  // editable string but are inert position anchors with NO raw text in the
  // verse tree. Diffing them in editable space is what destroys alignment:
  // removing the trailing \q1 kills the diff's common suffix, ballooning the
  // change across the whole verse so localizedRewriteVerse flattens every
  // \zaln milestone. So split the edit into two independent steps:
  //   1. the word/punctuation change, diffed against the MARKER-STRIPPED text
  //      so markers can't move the anchors, applied by the tiers below;
  //   2. a marker-layout reconcile, run only when the markers actually moved.
  // The tree's raw text already excludes markers, so the stripped plain text
  // and the tree's raw coordinates line up, and markers pass through the word
  // tiers untouched (they're zero-width position anchors).
  const oldStripped = normalizeEditable(stripMarkerTokens(oldPlain));
  const newStripped = normalizeEditable(stripMarkerTokens(newPlain));
  // The marker layout Step 2 reconciles against. Normally that is the captured
  // text — but a capture that lost every chip while changing no word is not a
  // marker layout at all (see markerCaptureLooksDropped, #606). Reconciling
  // against it would delete the verse's whole poetry lineation and re-insert
  // nothing. Rebuild the baseline's layout on top of the captured text instead:
  // the word sequence is unchanged, so every anchor still holds, while the
  // punctuation each marker leads comes from what the translator actually typed.
  const captureDroppedMarkers =
    opts.capturedFromDom === true &&
    markerCaptureLooksDropped(oldPlain, newPlain, oldStripped, newStripped);
  const markerLayout = captureDroppedMarkers ? reanchorMarkers(oldPlain, newPlain) : newPlain;
  if (captureDroppedMarkers) {
    // Leave a trace. This overrides what the editor handed us, so when the next
    // marker-loss report arrives the console says whether the guard was the
    // reason the layout differs from the capture.
    console.warn(
      `[replace] capture lost all ${lineBreakMarkerCount(oldPlain)} marker chip(s) with no word change — ` +
        `restoring the baseline layout instead of deleting the verse's lineation (#606).`,
    );
  }
  // When the guard fires the tree may have come from a tier that STRIPS markers
  // (reassembly) or one that drops any marker inside its rewrite range (the diff
  // tiers), so Step 2 has to run to re-place the restored layout — even though
  // comparing the baseline against itself would say "unchanged".
  const markersChanged =
    captureDroppedMarkers || markerSignature(oldPlain) !== markerSignature(markerLayout);

  // Step 1 — word/punctuation edit against the marker-stripped baseline.
  let result: SmartReplaceResult;
  // Pure punctuation / whitespace relayout: when the edit leaves the WHOLE word
  // sequence unchanged, re-lay punctuation over the entire verse with every \w
  // (and \zaln) intact, before the diff tiers run. Catches edits the single-
  // change diff can't localize — opening + closing quotes added at the verse
  // edges collapse into one verse-spanning range that fails the boundary gate
  // and would otherwise flatten every milestone (ZEC 7:14 `‘…’`). Returns null
  // (→ diff tiers) unless every word maps 1:1.
  const contentVo = (content as { verseObjects?: unknown[] } | null)?.verseObjects;
  const relaid =
    oldStripped !== newStripped && Array.isArray(contentVo)
      ? relayoutUnchangedWords(contentVo, newStripped)
      : null;
  // PRIMARY ENGINE — occurrence-keyed reassembly. When a WORD changed (so the
  // pure-punctuation relayout above didn't fire), reassemble the verse word-by-
  // word: every surviving target word (same NFC surface + occurrence) keeps its
  // EXACT original \zaln milestone ancestry; only genuinely new/changed words go
  // bare; punctuation is re-laid. This degrades LOCALLY BY CONSTRUCTION — a two-
  // word edit at opposite ends of the verse (NUM 24:19) can only unalign those
  // two words, never balloon a range and flatten untouched neighbours the way the
  // single-range diff tiers do. Returns null on any structure it can't faithfully
  // rebuild (\qs wrapper, text-bearing marker) or any reconstruction mismatch, so
  // the diff tiers below remain the fallback, and the save guard the backstop.
  // See alignmentReassembly.ts for the ported algorithm + what was NOT ported
  // (gateway-edit's whole-verse flatten fallback).
  const reassembled =
    !relaid && oldStripped !== newStripped && Array.isArray(contentVo)
      ? reassembleAlignment(contentVo, newStripped)
      : null;
  // Both the relayout and reassembly emit a tree with markers STRIPPED — Step 2
  // reconcileMarkers must re-place them. The relayout only needs it for interior
  // markers (edge quotes shift no word count); reassembly drops ALL markers, so
  // it needs Step 2 whenever the verse has any in-flow marker at all.
  const relaidNeedsMarkerReconcile =
    relaid != null && Array.isArray(contentVo) && hasInteriorInflowMarker(contentVo);
  const reassembledNeedsMarkerReconcile =
    reassembled != null && Array.isArray(contentVo) && contentVo.some((n) => isInFlowMarker(n) && !isCharacterWrapper(n));
  if (oldStripped === newStripped) {
    // Pure marker edit — no word/punctuation change to apply.
    result = { content, plainText: oldStripped, preservedAlignment: true };
  } else if (relaid) {
    result = relaid;
  } else if (reassembled) {
    result = {
      content: { verseObjects: reassembled.verseObjects },
      plainText: normalizeEditable(newStripped),
      preservedAlignment: reassembled.preservedAlignment,
    };
  } else {
    const rawDiff = diffSingleChange(oldStripped, newStripped);
    if (rawDiff.oldLen === 0 && rawDiff.newSubstring === "") {
      result = { content, plainText: oldStripped, preservedAlignment: true };
    } else {
      // A word-extending insertion ("Th" typed before "is") diffs as a pure
      // insert; snap it to the adjacent word so it routes through the in-place
      // word-replace path instead of emitting a standalone \w. (ZEC 5:3.)
      // First canonicalize the insertion off any aliased mid-word position so
      // snap only fires for a TRUE word-extension — otherwise inserting a word
      // in front of an aligned neighbour ("truly " before "the") unaligns the
      // untouched neighbour.
      // Symmetrically, a word DELETION can diff mid-neighbour when the deleted
      // word shares a boundary letter with a neighbour (delete "again" from
      // "conceived again and" → delete "gain a", splitting "and"). Slide it to a
      // word-clean range first. Each canonicalizer is a no-op for the other's
      // shape (insertion vs deletion), so chaining is safe.
      // A REPLACEMENT can alias MID-WORD when two boundary-sharing words are
      // swapped/reordered (swap 'their'/'the', affix 'net'/'dragnet'); left
      // mid-word it drops to localizedRewriteVerse and transplants a fragment of
      // one word onto another's milestone. Snap such a multi-word replacement out
      // to whole-word edges so whole milestones drop (reordered words go bare)
      // instead. Single-word replacements (Case 5) and the insertion/deletion
      // shapes are no-ops here, so chaining with the other canonicalizers is safe.
      // A pure PUNCTUATION move between unchanged words can diff with an edge
      // mid-gap (HOS 1:1 "Uzziah, Jotham," → "(Uzziah); Jotham —"); grow it to
      // whole-word boundaries so the words-unchanged relayout path can fire
      // instead of localizedRewrite unaligning the untouched words. No-op for
      // any edit that changes a word, or already on word boundaries — so it
      // chains safely after the other canonicalizers.
      const canon = snapPunctuationOnlyToWordBoundaries(
        oldStripped,
        newStripped,
        snapReplacementToWordBoundaries(
          oldStripped,
          newStripped,
          canonicalizePureDeletion(
            oldStripped,
            canonicalizePureInsertion(oldStripped, newStripped, rawDiff),
          ),
        ),
      );
      const diff = snapDiffToWordBoundaries(oldStripped, newStripped, canon);
      // Word-count-match preserve path lives in smartReplaceVerse.
      if (diff.oldLen > 0) {
        const matchText = oldStripped.slice(diff.start, diff.start + diff.oldLen);
        const escaped = matchText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const re = new RegExp(escaped, "g");
        result = smartReplaceVerseInner(
          content,
          oldStripped,
          re,
          diff.start,
          diff.oldLen,
          diff.newSubstring,
          { typed: true },
        );
      } else {
        // Pure insertion — no matchText, can't do word-count preserve.
        result = localizedRewriteVerse(
          content,
          oldStripped,
          diff.start,
          0,
          diff.newSubstring,
        );
      }
    }
  }

  // Step 2 — re-place inline markers on the (possibly word-edited) tree when
  // their layout changed. The word tiers leave markers where they were, so
  // skip this when the markers weren't touched. Keep the word edit's
  // alignment verdict. Also run it after a whole-verse relayout that crossed an
  // interior marker, to authoritatively re-place that marker (markersChanged can
  // be false there — see relaidNeedsMarkerReconcile). The reassembly engine
  // strips ALL markers from its output, so it ALWAYS needs Step 2 to re-insert
  // them at their new word-anchored positions (reassembledNeedsMarkerReconcile).
  if (markersChanged || relaidNeedsMarkerReconcile || reassembledNeedsMarkerReconcile) {
    // Prune dead milestones BEFORE reconcile. If the word edit emptied a
    // milestone of its `\w` (e.g. deleting the clause-final word whose milestone
    // also held the trailing punctuation), the leftover punctuation must be a
    // BARE text node so reconcileMarkers' closing-punctuation rule keeps it on
    // the previous line. Left as a wordless milestone, reconcile treats it as a
    // content node and wedges the marker BEFORE it — pushing e.g. a clause-final
    // `;` onto the far side of the `\q` line break (the ZEC 6:12 corruption class).
    const rc = (result.content as { verseObjects?: unknown[] } | null)?.verseObjects;
    const preReconcile = Array.isArray(rc) ? { verseObjects: pruneDeadMilestones(rc) } : result.content;
    const reconciled = reconcileMarkers(preReconcile, markerLayout);
    // A word that now ends a line can sit glued to the word before it (#1294).
    const rv = (reconciled.content as { verseObjects?: unknown[] } | null)?.verseObjects;
    const separated = Array.isArray(rv) ? separateFusedSeams(rv, newStripped, markerLayout) : null;
    result = {
      content: separated ? { verseObjects: separated } : reconciled.content,
      plainText: separated ? normalize(rebuildRaw(separated)) : reconciled.plainText,
      preservedAlignment: result.preservedAlignment,
    };
  }
  // Final defense-in-depth: strip any leading/trailing non-letter chars
  // off every `\w` text into adjacent text nodes. Mirrors the server-side
  // normalize on import. Catches legacy rows whose `\w "What\w*`-style
  // punctuation persisted through this edit (it wouldn't be cleaned by
  // the preserve / single-leaf paths since they only touch the changed
  // leaf), so the user's next save heals them.
  const verseObjects = (result.content as { verseObjects?: unknown[] } | null)?.verseObjects;
  if (Array.isArray(verseObjects)) {
    // Drop any `\zaln` milestone that an edit emptied of `\w` words. Lifting an
    // edited/moved/deleted word out of a single-word milestone (the preserve,
    // single-leaf, relayout AND localizedRewrite paths all do this) can leave a
    // milestone wrapping only trailing punctuation/whitespace; usfm-js then
    // serializes a dangling `\zaln-s …\*,\zaln-e\*` around bare text — corrupt
    // alignment on disk. smartRebuildRange prunes its own output, but the other
    // tiers don't, so prune globally here. Then clear any empty text it exposes.
    // Hoist any opening quote/bracket the relayout tiers stranded inside the
    // preceding word's \zaln milestone out to a top-level text node — Door43
    // renders a stray space after it otherwise (see JER 31:10 / #777).
    const normalized = renumberTargetOccurrences(
      pruneEmptyText(pruneDeadMilestones(hoistOpeningPunctuation(normalizeWordPunctuation(verseObjects)))),
    );
    const newContent = { verseObjects: normalized };
    // See smartReplaceVerse's identical guard: the hoist inside this pass can
    // change the verse's raw text (stepping an opener over a sibling's leading
    // whitespace), which would otherwise leave `result.plainText` stale.
    const textChanged = concatVerseText(verseObjects) !== concatVerseText(normalized);
    return {
      ...result,
      content: newContent,
      plainText: textChanged ? extractPlainText(newContent) : result.plainText,
      ...(captureDroppedMarkers ? { markerCaptureGuarded: true } : {}),
    };
  }
  return captureDroppedMarkers ? { ...result, markerCaptureGuarded: true } : result;
}

// Full raw text length of a verseObjects node, recursing into milestone
// children. Top-level node positions in raw text are the running sum of
// this across the verseObjects array.
function rawTextOfNode(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const o = node as Record<string, unknown>;
  let txt = "";
  if (typeof o["text"] === "string") txt += o["text"];
  const children = o["children"];
  if (Array.isArray(children)) {
    for (const c of children) txt += rawTextOfNode(c);
  }
  return txt;
}

// Walk a milestone's children once and partition them by their raw-text
// position relative to the change range. Children entirely before the
// range go into `before`, entirely after into `after`. An overlapping
// child that is itself a milestone / wrapper (nested \zaln-s compound
// alignment) recurses, splitting into before/after halves like the outer
// walk so its descendants outside the range keep their alignment. An
// overlapping leaf is SPLIT at the change boundary: the text before the
// change stays in `before`, the text after stays in `after`, each still
// inside this milestone so it keeps its source alignment (the replaced
// middle is dropped — the outer walk re-emits the new text there).
function partitionMilestoneChildren(
  milestoneNode: Record<string, unknown>,
  milestoneStart: number,
  rawStart: number,
  rawEnd: number,
): { before: unknown[]; after: unknown[] } {
  const before: unknown[] = [];
  const after: unknown[] = [];
  const children = (milestoneNode["children"] as unknown[] | undefined) ?? [];
  let pos = milestoneStart;
  for (const child of children) {
    const len = rawTextOfNode(child).length;
    const childStart = pos;
    const childEnd = pos + len;
    pos = childEnd;
    if (childEnd <= rawStart) {
      before.push(child);
    } else if (childStart >= rawEnd) {
      after.push(child);
    } else {
      const c = child as Record<string, unknown> | null;
      if (!c) continue;
      if (Array.isArray(c["children"]) && (c["children"] as unknown[]).length > 0) {
        const inner = partitionMilestoneChildren(c, childStart, rawStart, rawEnd);
        if (inner.before.length > 0) before.push({ ...c, children: inner.before });
        if (inner.after.length > 0) after.push({ ...c, children: inner.after });
      } else {
        // Overlapping leaf — split it instead of dropping the whole thing.
        // Keeping the unchanged fragments inside this milestone is what stops
        // a mid-word edit (a space / bracket typed inside an aligned word)
        // from flattening the WHOLE verse: only the touched word's milestone
        // is split; every other milestone survives. A \w fragment is re-
        // tokenized so it stays a word; a text fragment stays text. A leaf
        // wholly inside the range yields two empty fragments and is dropped.
        const text = String(c["text"] ?? "");
        const beforeText = text.slice(0, Math.max(0, rawStart - childStart));
        const afterText = text.slice(Math.max(0, rawEnd - childStart));
        const frag = (s: string): unknown[] =>
          c["type"] === "word" && c["tag"] === "w"
            ? tokenizePlainText(s)
            : [{ type: "text", text: s }];
        if (beforeText) for (const n of frag(beforeText)) before.push(n);
        if (afterText) for (const n of frag(afterText)) after.push(n);
      }
    }
  }
  return { before, after };
}

// Map a character position in the whitespace-NORMALIZED, marker-stripped plain
// text to the matching position in the verse's UN-normalized raw concatenation.
// The two diverge in whitespace WIDTH — raw keeps `\n` (line-broken `\w`),
// double spaces, and any leading whitespace that `normalizeEditable` trimmed off
// the plain side — so a pure-insertion offset taken as a raw char-length lands
// short by exactly the accumulated whitespace delta. Left uncorrected, the
// insertion splits the neighbouring word: inserting a bare word before a `\q`
// marker whose preceding `\w` shares the prefix's trailing letter migrates that
// letter onto the new word (HAB 1:12 "times"→"time"+"s", HAB 3:1
// "shigyonoth"→"shigyono"+"th"). Walk both strings in lockstep, matching
// non-whitespace chars by identity and collapsing each whitespace run on either
// side, so positions stay anchored to real content regardless of whitespace
// width. Returns -1 if the non-whitespace streams ever disagree (caller falls
// back to the prefix-length proxy).
function mapStrippedPosToRaw(plain: string, raw: string, pos: number): number {
  const isWS = (c: string | undefined): boolean => c !== undefined && /\s/.test(c);
  let pi = 0;
  let ri = 0;
  while (pi < pos) {
    if (isWS(plain[pi])) {
      while (pi < pos && isWS(plain[pi])) pi++;
      while (ri < raw.length && isWS(raw[ri])) ri++;
    } else {
      while (ri < raw.length && isWS(raw[ri])) ri++;
      if (raw[ri] !== plain[pi]) return -1;
      pi++;
      ri++;
    }
  }
  return ri;
}

// Localized rewrite: walk top-level nodes once, keep those entirely
// outside the change range untouched, split any text node that straddles
// a boundary, and split any milestone that straddles a boundary into a
// before-half + after-half (each wrapping just the children outside the
// range). Insert tokenizeEditableText(newSubstring) at the position of
// the change (so any inline \p / \q1 marker text becomes a paragraph
// node). Milestones that survive keep their source-alignment attributes,
// so any unchanged children continue to align to the same Hebrew word.
function localizedRewriteVerse(
  content: unknown,
  oldPlain: string,
  start: number,
  oldLen: number,
  newSubstring: string,
  // The change's range in raw, when the caller has already located it
  // (smartReplaceVerse, #1307). Without it, an oldLen > 0 change is found by
  // counting occurrences below.
  rawRange?: { start: number; end: number },
): SmartReplaceResult {
  const verseObjects = (content as { verseObjects?: unknown[] } | null)?.verseObjects;
  if (!Array.isArray(verseObjects)) {
    const newPlain = oldPlain.slice(0, start) + newSubstring + oldPlain.slice(start + oldLen);
    return {
      content: { verseObjects: tokenizeEditableText(newPlain) },
      plainText: normalize(newPlain),
      preservedAlignment: false,
    };
  }

  const cloned = cloneVerseObjects(verseObjects);
  const rawTotal = rebuildRaw(cloned);
  // Header-label text blanked, so the occurrence search below skips it as the
  // plain and editable texts do, and no whitespace run reaches through it
  // (see blankHeaderLabels, #1311).
  const labelSearch = blankHeaderLabels(rawTotal, walkLeaves(cloned).leaves, LABEL_FILL);

  // Map plain-text positions to raw-text positions. For oldLen > 0 we find
  // the Nth occurrence of the matchText in raw, treating each literal space
  // in the pattern as `\s+` so we match across leaf-boundary newlines (e.g.
  // raw `"where\n{are} they"` for plain `"where {are} they"`). For pure
  // insertions (oldLen === 0) we'd use the plain position as a rough
  // proxy, but when oldPlain contains inline marker tokens (e.g. "\p ")
  // those chars don't appear in rawTotal — so strip markers from the
  // prefix and use that length instead.
  let rawStart = -1;
  let rawLen = oldLen;
  // A line marker with no text node on either side (`H1[say] \q1 H2[The]`)
  // reads `say The` in the stripped text (stripMarkerTokens adds the space so
  // the two words don't fuse), but the tree holds `sayThe`. The diff's common
  // suffix claims that space, so an insertion at the line start has no
  // separator of its own and lands glued to the next word: `"Word ` typed after
  // `\q1` saved `“WordThe` (#1286). Write the space into the tree after the
  // insertion instead. The insertion lands after the marker, which keeps
  // separating it from the previous line's last word.
  let padRight = false;
  if (oldLen > 0 && rawRange) {
    rawStart = rawRange.start;
    rawLen = rawRange.end - rawRange.start;
  } else if (oldLen > 0) {
    const matchText = oldPlain.slice(start, start + oldLen);
    let occurrence = 1;
    let scan = oldPlain.indexOf(matchText);
    while (scan >= 0 && scan < start) {
      occurrence++;
      scan = oldPlain.indexOf(matchText, scan + 1);
    }
    const escaped = matchText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rawRegex = new RegExp(escaped.replace(/ /g, "\\s+"), "g");
    let m: RegExpExecArray | null;
    let count = 0;
    while ((m = rawRegex.exec(labelSearch)) !== null) {
      count++;
      if (count === occurrence) {
        rawStart = m.index;
        rawLen = m[0].length;
        break;
      }
      if (m[0].length === 0) rawRegex.lastIndex++;
    }
  } else {
    const prefixNoMarkers = stripMarkerTokens(oldPlain.slice(0, start));
    // Anchor by matching content, not raw char-length: raw whitespace width
    // (leading `\n`, line-broken `\w`, double spaces) diverges from the
    // normalized plain prefix, and a raw-length proxy lands short by that
    // delta — splitting the neighbouring word when the insertion abuts it
    // (the letter-migration corruption). Fall back to the length proxy only
    // if the content streams disagree (shouldn't happen for a clean edit).
    // Not label-blanked: the stripped text can't tell an insertion at the end
    // of the line before a `\sp` label from one at the start of the labelled
    // line, and blanking moved the line-end case after the label (measured
    // over the samples with a label injected: 26 line-end insertions went to
    // the wrong side, 7 line-start ones were fixed). Left as on main (#1311).
    const mapped = mapStrippedPosToRaw(prefixNoMarkers, rawTotal, prefixNoMarkers.length);
    rawStart = mapped >= 0 ? mapped : Math.min(prefixNoMarkers.length, rawTotal.length);
    if (mapped >= 0 && newSubstring.length > 0) {
      const isWS = (c: string | undefined): boolean => c !== undefined && /\s/.test(c);
      padRight =
        isWS(oldPlain[start]) &&
        rawStart < rawTotal.length &&
        !isWS(rawTotal[rawStart]) &&
        !isWS(newSubstring[newSubstring.length - 1]);
    }
  }
  if (rawStart < 0) {
    // Couldn't map — bail to flat tokenization so we at least emit \w
    // tokens for the aligner to work with and any embedded markers stay
    // as paragraph nodes.
    const newPlain = oldPlain.slice(0, start) + newSubstring + oldPlain.slice(start + oldLen);
    return {
      content: { verseObjects: tokenizeEditableText(newPlain) },
      plainText: normalize(newPlain),
      preservedAlignment: false,
    };
  }
  const rawEnd = rawStart + rawLen;

  // A nested leaf (a \w / text inside a milestone) that the change only
  // partially overlaps is no longer a problem: partitionMilestoneChildren
  // splits it at the boundary, so its unchanged text survives AND the
  // surrounding milestones keep their alignment. (This used to bail to a
  // whole-verse flat tokenize — "keep text, lose all alignment" — which is
  // exactly what made a mid-word space / bracket unalign the entire verse.)

  const out: unknown[] = [];
  let emittedChange = false;
  const emitChange = () => {
    if (emittedChange) return;
    emittedChange = true;
    if (newSubstring.length > 0) {
      for (const t of tokenizeEditableText(newSubstring)) out.push(t);
    }
    if (padRight) out.push({ type: "text", text: " " });
  };

  let pos = 0;
  for (const node of cloned) {
    const len = rawTextOfNode(node).length;
    const nodeStart = pos;
    const nodeEnd = pos + len;
    pos = nodeEnd;

    if (nodeEnd <= rawStart) {
      out.push(node);
      continue;
    }
    if (nodeStart >= rawEnd) {
      emitChange();
      out.push(node);
      continue;
    }

    const o = node as Record<string, unknown>;
    if (o["type"] === "text" && typeof o["text"] === "string") {
      const fullText = String(o["text"]);
      const before = fullText.slice(0, Math.max(0, rawStart - nodeStart));
      const after = fullText.slice(Math.max(0, rawEnd - nodeStart));
      if (before) out.push({ type: "text", text: before });
      emitChange();
      if (after) out.push({ type: "text", text: after });
    } else if (Array.isArray(o["children"]) && (o["children"] as unknown[]).length > 0) {
      // Milestone (\zaln) or content wrapper (\qs around \zaln, etc.).
      // Partition children by their raw-text position relative to the
      // change range; children that fall entirely outside survive,
      // overlapping children are dropped (their text gets re-emitted by
      // tokenizePlainText). Wrapper attributes are preserved on each
      // surviving half.
      const { before, after } = partitionMilestoneChildren(o, nodeStart, rawStart, rawEnd);
      if (before.length > 0) {
        out.push({ ...o, children: before });
      }
      emitChange();
      if (after.length > 0) {
        out.push({ ...o, children: after });
      }
    } else if (o["type"] === "word" && o["tag"] === "w") {
      // Bare \w at top level overlapping the change. Keep the word's text
      // OUTSIDE the change range — dropping the whole leaf would delete
      // characters the user didn't touch (inserting "'" into "cant" must not
      // lose "can"/"t"; inserting a space into "ab" must keep "a"/"b"). Re-
      // tokenize each surviving fragment around the emitted change.
      const wtext = String(o["text"] ?? "");
      const beforeFrag = wtext.slice(0, Math.max(0, rawStart - nodeStart));
      const afterFrag = wtext.slice(Math.max(0, rawEnd - nodeStart));
      for (const tok of tokenizePlainText(beforeFrag)) out.push(tok);
      emitChange();
      for (const tok of tokenizePlainText(afterFrag)) out.push(tok);
    } else if (typeof o["text"] === "string" && (o["text"] as string).length > 0) {
      // Single-text marker (`\q1 hello`, bare `\qs Selah\qs*` without
      // alignment children). If the change fully covers the marker's
      // text, drop the marker — the user is editing through it.
      // Otherwise preserve verbatim; splitting the marker's text into
      // two adjacent copies (`\qs Se\qs*` + `\qs lah\qs*`) would corrupt
      // the structure.
      if (rawStart <= nodeStart && rawEnd >= nodeEnd) {
        emitChange();
      } else {
        out.push(node);
        emitChange();
      }
    } else {
      // Structural marker with no raw text and no children (\b, \f
      // with `content` only, \ts*, empty \q1, \p). Position-anchor
      // only — preserve verbatim regardless of overlap. A long edit
      // that brackets a footnote should leave the footnote in place,
      // not silently delete it.
      out.push(node);
      emitChange();
    }
  }
  emitChange();

  const newRaw = rebuildRaw(out);
  return {
    content: { verseObjects: out },
    plainText: normalize(newRaw),
    preservedAlignment: false,
  };
}
