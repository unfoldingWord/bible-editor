// Build a TnQuickRequest payload from a translation-note row and the
// chapter it lives in. Pure — everything it sends is already in the loaded
// ChapterPayload.
//
// Two flows depending on what the user has put in the QUOTE field:
//
//   English mode (typical first-time path): user typed the English
//   support phrase from ULT into QUOTE before clicking sparkles. The
//   English IS `ult.selection`; we look it up against the ULT
//   alignment to derive `hebrewGuess`, then use that Hebrew to find
//   the parallel `ust.selection`. If the English doesn't align to
//   anything, fail fast — the Worker would 422 no_rtl on an empty guess
//   and the user deserves a clearer message.
//
//   Source mode (regenerate path): after the AI has run once, and on
//   every imported note, QUOTE contains Hebrew (OT) or Greek (NT). We
//   use that quote as `hebrewGuess` and derive ULT/UST selections from
//   it via the same alignment lookup that drives verse highlighting.
//   Lets a translator tweak the issue type and re-run without retyping
//   English.
//
// "Hebrew" in the names below means the source text, Hebrew or Greek; the
// request field is `hebrewGuess` for both.
//
// Context: prev/next 5 verses within the current chapter; we don't
// fetch neighboring chapters here (spec allows shorter arrays at
// chapter edges).

import type { ChapterPayload, TnRow, TnQuickRequest, VerseDto } from "../sync/api";
import { canonizeQuote, type SourceWord } from "./canonizeQuote.ts";
import {
  extractTargetSelectionText,
  findSourceForTargetText,
  nodeIsWord,
} from "./highlight.ts";
import { sourceQuoteForTargetText } from "./quoteBuilder.ts";
import { shortSupport } from "./supportReference.ts";
import { extractPlainText } from "./usfm.ts";
import { bridgeNoteAnchor, buildVerseIndex, isRangeRow, noteCoveredVerses } from "./verseRange.ts";

const CONTEXT_WINDOW = 5;
const HEBREW_GAP = /[&…]+|\.{3}/g;
// Hebrew block; Greek and Greek Extended blocks. Presence of even one char
// flips us into "regenerate from the existing source quote" mode.
const HEBREW_CHAR = /[\u0590-\u05FF]/;
const GREEK_CHAR = /[\u0370-\u03FF\u1F00-\u1FFF]/;

function hasSourceScript(s: string): boolean {
  return HEBREW_CHAR.test(s) || GREEK_CHAR.test(s);
}

// Fallback for when `v.plain_text` is missing — walks the raw verseObjects
// tree with the SAME shared extractPlainText usfm.ts uses for the import
// path and the alignment save path, so this rare fallback can't drift into
// its own bugs (the previous local copy didn't descend `\d`/`\qs`, so a
// Psalm superscription or Selah silently dropped out of the AI prompt).
function plainOf(v: VerseDto | undefined): string {
  if (!v) return "";
  if (v.plain_text) return v.plain_text;
  const vo = (v.content as { verseObjects?: unknown[] } | null)?.verseObjects;
  return Array.isArray(vo) ? extractPlainText(vo) : "";
}

function verseObjectsOf(v: VerseDto | undefined): unknown[] | null {
  if (!v) return null;
  const vo = (v.content as { verseObjects?: unknown[] } | null)?.verseObjects;
  return Array.isArray(vo) ? vo : null;
}

// Every UHB `\w` in the verse (descending through milestones), as the
// SourceWord shape canonizeQuote keys on.
function sourceWordsOf(nodes: unknown[]): SourceWord[] {
  const out: SourceWord[] = [];
  for (const n of nodes) {
    const o = n as Record<string, unknown> | null;
    if (!o || typeof o !== "object") continue;
    if (nodeIsWord(o)) {
      out.push({
        text: String(o["text"] ?? ""),
        strong: String(o["strong"] ?? ""),
        lemma: String(o["lemma"] ?? ""),
        morph: String(o["morph"] ?? ""),
      });
    } else if (Array.isArray(o["children"])) {
      out.push(...sourceWordsOf(o["children"] as unknown[]));
    }
  }
  return out;
}

function gatherContext(
  byVerse: Record<number, VerseDto> | undefined,
  verse: number,
): { prev5: string[]; next5: string[] } {
  if (!byVerse) return { prev5: [], next5: [] };
  const prev5: string[] = [];
  for (let v = Math.max(1, verse - CONTEXT_WINDOW); v < verse; v++) {
    const text = plainOf(byVerse[v]);
    if (text) prev5.push(text);
  }
  const next5: string[] = [];
  for (let v = verse + 1; v <= verse + CONTEXT_WINDOW; v++) {
    if (!byVerse[v]) break;
    const text = plainOf(byVerse[v]);
    if (text) next5.push(text);
  }
  return { prev5, next5 };
}

// Every gap marker becomes " & ". The gap must reach the Worker: the quote it
// returns is saved over the note's (#1588).
function cleanHebrew(quote: string): string {
  return quote
    .split(HEBREW_GAP)
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" & ");
}

// en_tn quotes keep the Greek verse's punctuation ("ἀληθείᾳ, καθὼς"), but the
// UGNT stores it outside its words, so a word with a comma attached matches
// nothing there and its English drops out of the selection. For the lookup
// only. ’ stays: it is part of an elided word (κατ’). "..." is a gap marker.
const GREEK_PUNCTUATION = /[,;:?!()—]|(?<!\.)\.(?!\.)/g;

function quoteForLookup(quote: string): string {
  return GREEK_CHAR.test(quote) ? quote.replace(GREEK_PUNCTUATION, " ") : quote;
}

export interface BuildTnQuickRequestError {
  reason:
    | "missing_support_reference"
    | "missing_quote"
    | "missing_ult_verse"
    | "missing_ust_verse"
    | "hebrew_not_found";
}

export type BuildTnQuickRequestResult =
  | { ok: true; request: TnQuickRequest }
  | { ok: false; error: BuildTnQuickRequestError };

export function buildTnQuickRequest(
  row: TnRow,
  data: ChapterPayload,
): BuildTnQuickRequestResult {
  if (!row.support_reference) {
    return { ok: false, error: { reason: "missing_support_reference" } };
  }
  const rawQuote = (row.quote ?? "").trim();
  if (!rawQuote) {
    return { ok: false, error: { reason: "missing_quote" } };
  }

  const ultByVerse = data.verses.ULT;
  const ustByVerse = data.verses.UST;
  // Resolve through the expanded index — verses[bv] is keyed by verse_start,
  // so a direct [row.verse] lookup misses bridged ranges (\v 8-9).
  const ultVerse = buildVerseIndex(ultByVerse)[row.verse];
  const ustVerse = buildVerseIndex(ustByVerse)[row.verse];

  const ultText = plainOf(ultVerse);
  const ustText = plainOf(ustVerse);
  if (!ultText) return { ok: false, error: { reason: "missing_ult_verse" } };
  if (!ustText) return { ok: false, error: { reason: "missing_ust_verse" } };

  const ultVo = verseObjectsOf(ultVerse);
  const ustVo = verseObjectsOf(ustVerse);
  // UHB/UGNT verse for OL-anchoring the selection lookups — without it,
  // extractTargetSelectionText permanently degrades to GL-only matching
  // even though the source is already in the payload.
  const sourceByVerse = data.verses.UHB ?? data.verses.UGNT;
  const sourceVo = verseObjectsOf(buildVerseIndex(sourceByVerse)[row.verse]) ?? undefined;
  // A bridged ULT/UST row numbered across its span joins on the whole
  // bridge's source with a shifted occurrence (#968); anything else keeps
  // the note's own verse and occurrence.
  // A bridged row joined on the note's own verse: name that verse so x-ref'd
  // words of the bridge's other verses stay out (#1414, #1426).
  const sourceRefFor = (target: VerseDto | undefined): string | undefined =>
    target && isRangeRow(target) ? `${target.chapter}:${row.verse}` : undefined;
  const selectionFor = (target: VerseDto | undefined, vo: unknown[], quote: string, occurrence: number): string => {
    const anchor = bridgeNoteAnchor(sourceByVerse, target, row.verse, quote, occurrence);
    if (anchor) {
      return extractTargetSelectionText(vo, quote, anchor.occurrence, verseObjectsOf(anchor.source) ?? undefined);
    }
    const sourceRef = sourceRefFor(target);
    return extractTargetSelectionText(vo, quote, occurrence, sourceVo, sourceRef ? { sourceRef } : undefined);
  };

  let ultSelection: string;
  let ustSelection: string;
  let hebrewGuess: string;

  if (hasSourceScript(rawQuote)) {
    // Regenerate path: the row already has a Hebrew or Greek quote
    // (from a previous AI run or the import). Derive English from the same
    // alignment that drives highlighting.
    const occurrence = row.occurrence ?? 1;
    const lookup = quoteForLookup(rawQuote);
    hebrewGuess = cleanHebrew(rawQuote);
    ultSelection = (ultVo && selectionFor(ultVerse, ultVo, lookup, occurrence)) || ultText.slice(0, 500);
    ustSelection = (ustVo && selectionFor(ustVerse, ustVo, lookup, occurrence)) || ustText.slice(0, 500);
  } else {
    // English path: user typed English from ULT. The English IS the
    // ULT selection; look it up against ULT alignment for the Hebrew
    // guess, then use the Hebrew to find the parallel UST phrase.
    if (!ultVo) {
      return { ok: false, error: { reason: "hebrew_not_found" } };
    }
    // A note spanning several verses may quote any of them, so only a
    // one-verse note scopes the English lookup to its verse.
    const oneVerse = noteCoveredVerses(row).length <= 1;
    const ultSourceRef = oneVerse ? sourceRefFor(ultVerse) : undefined;
    // Build the Hebrew in SOURCE order with " & " at gaps, as the Quote
    // field's translate button does (#1476): findSourceForTargetText returns
    // it in English order and drops a repeated word's second copy, so a bot
    // that echoed the guess back saved a quote the lint flags. A bridged ULT
    // row not scoped to one verse could match another verse's English, which
    // this one source verse would misplace, so it keeps the old lookup, as
    // does any English whose alignment doesn't map onto the source verse.
    const unscopedBridge = !!ultVerse && isRangeRow(ultVerse) && ultSourceRef === undefined;
    const derivedHebrew =
      (unscopedBridge ? "" : sourceQuoteForTargetText(ultVo, rawQuote, sourceVo, ultSourceRef)?.quote) ||
      findSourceForTargetText(ultVo, rawQuote, ultSourceRef);
    if (!derivedHebrew) {
      return { ok: false, error: { reason: "hebrew_not_found" } };
    }
    hebrewGuess = derivedHebrew;
    ultSelection = rawQuote;
    const ustSourceRef = oneVerse ? sourceRefFor(ustVerse) : undefined;
    ustSelection =
      (ustVo &&
        extractTargetSelectionText(ustVo, derivedHebrew, 1, sourceVo, ustSourceRef ? { sourceRef: ustSourceRef } : undefined)) ||
      ustText.slice(0, 500);
  }

  // The Worker's quote check (api/src/tnQuickChecks.ts) compares hebrewGuess to the UHB byte-for-byte
  // (no NFC), so an NFC-ordered word would be silently dropped. Rewrite each
  // word to the UHB's exact bytes (issue #959). Request-only: nothing stored
  // changes. No UHB words (NT book) → canonizeQuote returns it unchanged. The
  // validator checks the leading verse only, so a bridged row matches that
  // verse on the exact tier alone (strict): a consonant-only match could turn
  // a later verse's word into a leading-verse look-alike.
  const uhbVo = verseObjectsOf(buildVerseIndex(data.verses.UHB)[row.verse]);
  hebrewGuess = canonizeQuote(hebrewGuess, uhbVo ? sourceWordsOf(uhbVo) : [], {
    strict: noteCoveredVerses(row).length > 1,
  });

  const ultCtx = gatherContext(ultByVerse, row.verse);
  const ustCtx = gatherContext(ustByVerse, row.verse);

  const request: TnQuickRequest = {
    ref: {
      book: row.book,
      chapter: row.chapter,
      verse: row.verse,
    },
    issueType: shortSupport(row.support_reference),
    ult: {
      selection: ultSelection.slice(0, 500),
      verse: ultText,
      context: ultCtx,
    },
    ust: {
      selection: ustSelection.slice(0, 500),
      verse: ustText,
      context: ustCtx,
    },
    hebrewGuess: hebrewGuess.slice(0, 500),
  };

  return { ok: true, request };
}
