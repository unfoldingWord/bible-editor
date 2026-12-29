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
// A note on several verses ("10:43-44") sends every verse's text and looks its
// quote up across all of them (buildMultiVerseRequest, #1590).
//
// Context: prev/next 5 verses within the current chapter; we don't
// fetch neighboring chapters here (spec allows shorter arrays at
// chapter edges).

import type { ChapterPayload, TnRow, TnQuickRequest, VerseDto } from "../sync/api";
import { canonizeQuote, type SourceWord } from "./canonizeQuote.ts";
import {
  collectBareWords,
  extractTargetSelectionText,
  findSourceForTargetText,
  findTargetHighlights,
  matchNorm,
  matchSourceTokens,
  nodeIsWord,
  surfaceTotalsFromTokens,
  targetTextOf,
  type HighlightKey,
} from "./highlight.ts";
import {
  buildQuoteFromSelection,
  sourceQuoteForBridgedTarget,
  sourceQuoteForTargetText,
  tokenKey,
} from "./quoteBuilder.ts";
import { nfc } from "./hebrew.ts";
import { shortSupport } from "./supportReference.ts";
import { extractPlainText } from "./usfm.ts";
import { bridgeNoteAnchor, buildVerseIndex, isRangeRow, noteCoveredVerses, verseSpan } from "./verseRange.ts";

const CONTEXT_WINDOW = 5;
// The route's limits (api/src/tnQuick.ts). Real notes reach 5 verses and 7 KB,
// so a note past one of these just gets the one-verse request.
const MAX_VERSES = 20;
const MAX_TEXT = 3000;
const MAX_GUESS = 500;
const MAX_SELECTION = 500;
const MAX_BODY_BYTES = 32 * 1024;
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
  lastVerse = verse,
): { prev5: string[]; next5: string[] } {
  if (!byVerse) return { prev5: [], next5: [] };
  const prev5: string[] = [];
  for (let v = Math.max(1, verse - CONTEXT_WINDOW); v < verse; v++) {
    const text = plainOf(byVerse[v]);
    if (text) prev5.push(text);
  }
  const next5: string[] = [];
  for (let v = lastVerse + 1; v <= lastVerse + CONTEXT_WINDOW; v++) {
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

// `keepQuote` is there only when the source quote was too long to send whole:
// quoteToSave takes it in place of the quote the Worker returns, which is cut
// (#1592).
export type BuildTnQuickRequestResult =
  | { ok: true; request: TnQuickRequest; keepQuote?: string }
  | { ok: false; error: BuildTnQuickRequestError };

// The guess to send, cut at a word's end when it is over the route's limit. A cut
// one comes with the quote to keep: the note's own, or for typed English the
// whole derived quote.
function fitGuess(guess: string, rawQuote: string): { hebrewGuess: string; keepQuote?: string } {
  if (guess.length <= MAX_GUESS) return { hebrewGuess: guess };
  const wordEnd = Math.max(guess.lastIndexOf(" ", MAX_GUESS), guess.lastIndexOf("\u05BE", MAX_GUESS));
  return {
    hebrewGuess: guess.slice(0, wordEnd > 0 ? wordEnd : MAX_GUESS).replace(/[ &]+$/, ""),
    keepQuote: hasSourceScript(rawQuote) ? rawQuote : guess,
  };
}

// English over the route's limit, cut at a word's end.
function cutAtWord(text: string): string {
  if (text.length <= MAX_SELECTION) return text;
  const wordEnd = text.lastIndexOf(" ", MAX_SELECTION);
  return text.slice(0, wordEnd > 0 ? wordEnd : MAX_SELECTION);
}

// The quote to save with a draft. The Worker answers in NFC, but the UHB and
// en_tn keep an older mark order, so saving its answer rewrites a correct quote
// with no visible change (#1595). When the Worker fixed nothing, this is the
// note's own quote (`own`), byte for byte and stray spaces included, or for
// typed English the source words as they were sent. A quote it did fix is saved
// as it came back.
export function quoteToSave(
  own: string,
  built: { request: TnQuickRequest; keepQuote?: string },
  returned: string,
): string {
  const result = built.keepQuote ?? returned;
  const form = (s: string) => nfc(s).replace(/\s+/g, " ").trim();
  return [own, built.request.hebrewGuess].find((q) => form(q) === form(result)) ?? result;
}

// One verse a multi-verse note covers, with its source words' node tree.
interface CoveredVerse {
  verse: number;
  ref: string; // "chapter:verse", as tCore spells a milestone's x-ref
  source: unknown[];
}

// `quote`'s words, resolved across the covered verses joined in order, as one
// sub-quote per verse with its occurrence counted in that verse. The alignment
// numbers a word's copies per verse, so the joined quote can't be looked up in
// the ULT directly: verse 44's ὃς 1/1 would read as verse 43's.
function quoteByVerse(
  covered: CoveredVerse[],
  quote: string,
  occurrence: number,
): { verse: number; ref: string; source: unknown[]; quote: string; occurrence: number }[] {
  const totals = covered.map((c) => surfaceTotalsFromTokens(collectBareWords(c.source)));
  const keys = covered.map(() => new Set<HighlightKey>());
  for (const t of matchSourceTokens(covered.flatMap((c) => c.source), quote, occurrence)) {
    let nth = t.surfaceOccurrence ?? t.occurrence;
    for (let i = 0; i < covered.length; i++) {
      const here = totals[i].get(matchNorm(t.text)) ?? 0;
      if (nth <= here) {
        keys[i].add(tokenKey(t.text, nth));
        break;
      }
      nth -= here;
    }
  }
  return covered.flatMap((c, i) => {
    const built = buildQuoteFromSelection(c.source, keys[i]);
    return built ? [{ ...c, quote: built.quote, occurrence: built.occurrence ?? 1 }] : [];
  });
}

// The request for a note on several verses, or null when it can't be sent
// whole (a verse isn't loaded or is empty, the quote doesn't resolve across the verses, or
// a route limit is passed); the caller then sends the one-verse request.
function buildMultiVerseRequest(
  row: TnRow,
  supportReference: string,
  rawQuote: string,
  data: ChapterPayload,
): Extract<BuildTnQuickRequestResult, { ok: true }> | null {
  const verses = noteCoveredVerses(row);
  if (verses.length < 2 || verses.length > MAX_VERSES || verses[0] !== row.verse) return null;
  const last = verses[verses.length - 1];
  const sourceByVerse = data.verses.UHB ?? data.verses.UGNT;
  const sourceIndex = buildVerseIndex(sourceByVerse);

  const covered: CoveredVerse[] = [];
  for (const verse of verses) {
    const source = verseObjectsOf(sourceIndex[verse]);
    if (!source) return null;
    covered.push({ verse, ref: `${row.chapter}:${verse}`, source });
  }

  // The ULT or UST rows from the first covered verse through the last, each
  // bridged row once. A gap ("10:3,5") keeps its middle verse in the text, but
  // no quoted word is looked up there.
  const targetSide = (byVerse: Record<number, VerseDto> | undefined) => {
    const index = buildVerseIndex(byVerse);
    if (verses.some((v) => !plainOf(index[v]))) return null;
    const rows = new Set<VerseDto>();
    for (let v = row.verse; v <= last; v++) if (index[v]) rows.add(index[v]);
    const text = [...rows].map(plainOf).filter(Boolean).join(" ");
    const selection = (quote: string, occurrence: number, from = verses): string => {
      const parts = quoteByVerse(covered.filter((c) => from.includes(c.verse)), quote, occurrence);
      return [...rows]
        .map((target) => {
          const vo = verseObjectsOf(target) ?? [];
          const lit = new Set<HighlightKey>();
          for (const p of parts) {
            if (index[p.verse] !== target) continue;
            // Same bridge rules as the one-verse lookup below.
            const anchor = bridgeNoteAnchor(sourceByVerse, target, p.verse, p.quote, p.occurrence);
            const found = anchor
              ? findTargetHighlights(vo, p.quote, anchor.occurrence, verseObjectsOf(anchor.source) ?? undefined)
              : findTargetHighlights(vo, p.quote, p.occurrence, p.source, false, isRangeRow(target) ? p.ref : undefined);
            for (const key of found) lit.add(key);
          }
          return targetTextOf(vo, lit);
        })
        .filter(Boolean)
        .join(" ");
    };
    return { rows: [...rows], text, selection, context: gatherContext(byVerse, row.verse, last) };
  };
  const ult = targetSide(data.verses.ULT);
  const ust = targetSide(data.verses.UST);
  if (!ult || !ust) return null;

  let guess: string;
  let ultSelection: string;
  let ustSelection: string;
  if (hasSourceScript(rawQuote)) {
    const lookup = quoteForLookup(rawQuote);
    const occurrence = row.occurrence ?? 1;
    guess = cleanHebrew(rawQuote);
    ultSelection = ult.selection(lookup, occurrence);
    ustSelection = ust.selection(lookup, occurrence);
  } else {
    // Give each milestone the x-ref tCore writes inside a bridge, so the
    // bridge lookup places every English word in its own verse.
    const joined = ult.rows.flatMap((r) => {
      const vo = verseObjectsOf(r) ?? [];
      return isRangeRow(r) ? vo : withRef(vo, `${r.chapter}:${r.verse}`);
    });
    const span: { verse: number; ref: string; uhb: unknown[] | null }[] = [];
    const [first] = verseSpan(ult.rows[0]);
    const [, end] = verseSpan(ult.rows[ult.rows.length - 1]);
    for (let v = first; v <= end; v++) {
      span.push({ verse: v, ref: `${row.chapter}:${v}`, uhb: verseObjectsOf(sourceIndex[v]) });
    }
    const lookup = (allowed: number[]) => sourceQuoteForBridgedTarget(joined, rawQuote, span, allowed);
    const built = lookup(verses);
    if (!built?.quote) return null;
    // Narrow to the verses the English came from: the built occurrence counts
    // from the first of them, and a gapped quote could otherwise start on an
    // earlier verse's copy of its first word.
    const same = (allowed: number[]) => {
      const b = lookup(allowed);
      return b?.quote === built.quote && b.occurrence === built.occurrence;
    };
    let from = verses;
    while (from.length > 1 && same(from.slice(0, -1))) from = from.slice(0, -1);
    while (from.length > 1 && same(from.slice(1))) from = from.slice(1);
    guess = built.quote;
    ultSelection = rawQuote;
    ustSelection = ust.selection(guess, built.occurrence ?? 1, from);
  }
  if (!ultSelection) return null;

  // Strict, as for a one-verse request on such a note: a consonant-only
  // match could turn one verse's word into another's look-alike.
  const { hebrewGuess, ...kept } = fitGuess(
    canonizeQuote(guess, covered.flatMap((c) => sourceWordsOf(c.source)), { strict: true }),
    rawQuote,
  );
  const request: TnQuickRequest = {
    ref: { book: row.book, chapter: row.chapter, verse: row.verse, verses },
    issueType: shortSupport(supportReference),
    ult: { selection: cutAtWord(ultSelection), verse: ult.text, context: ult.context },
    ust: { selection: cutAtWord(ustSelection || ust.text), verse: ust.text, context: ust.context },
    hebrewGuess,
  };
  const texts = [request.ult, request.ust].flatMap((s) => [s.verse, ...s.context.prev5, ...s.context.next5]);
  if (texts.some((t) => t.length > MAX_TEXT)) return null;
  if (new TextEncoder().encode(JSON.stringify(request)).length > MAX_BODY_BYTES) return null;
  return { ok: true, request, ...kept };
}

// A copy of a target tree with every alignment milestone naming `ref`.
function withRef(nodes: unknown[], ref: string): unknown[] {
  return nodes.map((n) => {
    const o = n as Record<string, unknown> | null;
    if (!o || !Array.isArray(o["children"])) return n;
    const copy: Record<string, unknown> = { ...o, children: withRef(o["children"] as unknown[], ref) };
    if (o["type"] === "milestone" && o["tag"] === "zaln") copy["ref"] = ref;
    return copy;
  });
}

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
  const multiVerse = buildMultiVerseRequest(row, row.support_reference, rawQuote, data);
  if (multiVerse) return multiVerse;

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

  const { hebrewGuess: sentGuess, ...kept } = fitGuess(hebrewGuess, rawQuote);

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
    hebrewGuess: sentGuess,
  };

  return { ok: true, request, ...kept };
}
