// Deterministic checks around the quick-note model call, ported from
// bp-assistant (quality-tools.js, tn-tools.js, api/tn-quick.js). No I/O.
// tnQuickParity.test.mjs holds these to the bot's recorded output.

const HEBREW_RTL_RE = /[\u0590-\u05FF\u0600-\u06FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
// \u05C3 ends a verse; a quote running into the next verse carries it, the UHB
// keeps it outside its words.
const HEBREW_CANT_RE = /[\u0591-\u05AF\u2060\u05BE\u05C3]/g;
const HEBREW_MAQAF = '\u05BE';
const GREEK_RE = /[\u0370-\u03FF\u1F00-\u1FFF]/;
const COMBINING_RE = /[\u0300-\u036F]/g;
// en_tn quotes keep the verse's commas and stops; the UGNT holds them outside
// its words. \u2019 stays: it ends an elided word (κατ’).
const EDGE_PUNCTUATION_RE = /^[^\p{L}\p{M}\u2019]+|[^\p{L}\p{M}\u2019]+$/gu;

function hasSourceScript(s: string): boolean {
  return HEBREW_RTL_RE.test(s) || GREEK_RE.test(s);
}

/** Comparison key: Hebrew minus cantillation and verse-end mark, Greek minus accents, case and edge punctuation. */
function foldSourceToken(tok: string): string {
  const nfc = tok.normalize('NFC');
  if (GREEK_RE.test(nfc)) {
    return nfc.replace(EDGE_PUNCTUATION_RE, '').normalize('NFD').replace(COMBINING_RE, '').normalize('NFC').toLowerCase();
  }
  return nfc.replace(HEBREW_CANT_RE, '');
}

export interface NormalizedQuote {
  quote: string;
  status: "ok" | "partial_match" | "no_source_script" | "no_words_match";
  warnings: { code: string; detail: string }[];
}

interface QuoteToken {
  text: string;
  lead: string; // a maqaf before or after it that joins it to no other word
  trail: string;
  maqafToPrev: boolean; // maqaf-joined to the token before it
  gapBefore: boolean; // the caller put " & " before it
}

// Costs of joining two quote words, each outweighing any number of the next.
const OUT_OF_ORDER = 1_000_000;
const ADDED_GAP = 1_000;
const EMPTY_GAP = 1; // the caller's " & " with no word in it

/**
 * Give each quote word one of the verse positions it matches (-1 for none), so
 * the quote reads in verse order with the fewest gaps the caller didn't mark.
 * A repeated word's first copy is often the wrong one (#1588).
 *
 * `candidates[t]` lists token t's verse positions, ascending. One pass over the
 * verse per token, so the cost is tokens x verse length.
 */
function placeTokens(
  tokens: QuoteToken[],
  candidates: number[][],
  verseLength: number,
): { positions: number[]; cost: number } {
  const positions: number[] = tokens.map(() => -1);
  const steps: { token: number; from: Int32Array }[] = [];
  let costs: Float64Array | null = null; // best cost with the last matched token at each position
  let lastToken = -1;
  let gapMarked = false;

  tokens.forEach((tok, t) => {
    gapMarked ||= tok.gapBefore;
    if (candidates[t].length === 0) return;
    const next = new Float64Array(verseLength).fill(Infinity);
    const from = new Int32Array(verseLength).fill(-1);
    if (!costs) {
      for (const b of candidates[t]) next[b] = 0;
    } else {
      const prev = costs;
      // Unmatched words in between may each stand for one word of the verse.
      const reach = t - lastToken;
      // backward[b]: cheapest previous position at or after b.
      const backward = new Int32Array(verseLength + 1).fill(-1);
      for (let a = verseLength - 1; a >= 0; a--) {
        const best = backward[a + 1];
        backward[a] = prev[a] < Infinity && (best < 0 || prev[a] <= prev[best]) ? a : best;
      }
      let far = -1; // cheapest previous position more than `reach` words back
      let scanned = 0;
      for (const b of candidates[t]) {
        const consider = (a: number, joinCost: number) => {
          if (a >= 0 && prev[a] + joinCost < next[b]) {
            next[b] = prev[a] + joinCost;
            from[b] = a;
          }
        };
        for (; scanned < b - reach; scanned++) {
          if (prev[scanned] < Infinity && (far < 0 || prev[scanned] < prev[far])) far = scanned;
        }
        for (let a = Math.max(0, b - reach); a < b; a++) {
          consider(a, gapMarked && b - a === 1 ? EMPTY_GAP : 0);
        }
        consider(far, gapMarked ? 0 : ADDED_GAP);
        consider(backward[b], OUT_OF_ORDER);
      }
    }
    costs = next;
    steps.push({ token: t, from });
    lastToken = t;
    gapMarked = false;
  });

  if (!costs) return { positions, cost: 0 };
  const final: Float64Array = costs;
  let at = candidates[lastToken].reduce((best, b) => (final[b] < final[best] ? b : best));
  const cost = final[at];
  for (let i = steps.length - 1; i >= 0; i--) {
    positions[steps[i].token] = at;
    at = steps[i].from[at];
  }
  return { positions, cost };
}

/**
 * Match a Hebrew or Greek quote against the verse's own words and join gaps
 * with " & ". The app saves the result over the note's quote, so one whose
 * " & "-separated parts already match the verse comes back as it was, in NFC.
 * Two properties of the UHB drive this: maqaf-joined words are separate \w
 * tokens there, and its combining marks are not in NFC order.
 */
export function normalizeHebrewQuote(rawQuote: string, words: string[]): NormalizedQuote {
  const warnings: NormalizedQuote["warnings"] = [];
  if (!hasSourceScript(rawQuote)) {
    return { quote: rawQuote, status: 'no_source_script', warnings };
  }

  // Split on ` & ` and whitespace first, then on maqaf within each chunk, so
  // the output can rejoin maqaf-joined parts with ־ rather than a space.
  const tokens: QuoteToken[] = [];
  for (const segment of rawQuote.split('&')) {
    let gapBefore = tokens.length > 0;
    for (const chunk of segment.split(/\s+/)) {
      const parts = chunk
        .split(HEBREW_MAQAF)
        .map(s => s.trim())
        .filter(Boolean);
      parts.forEach((text, i) => {
        tokens.push({
          text,
          lead: i === 0 && chunk.startsWith(HEBREW_MAQAF) ? HEBREW_MAQAF : '',
          trail: i === parts.length - 1 && chunk.endsWith(HEBREW_MAQAF) ? HEBREW_MAQAF : '',
          maqafToPrev: i > 0,
          gapBefore,
        });
        gapBefore = false;
      });
    }
  }
  if (tokens.length === 0) {
    return { quote: rawQuote, status: 'no_words_match', warnings };
  }

  const positionsByWord = new Map<string, number[]>();
  words.forEach((word, i) => {
    const key = foldSourceToken(word);
    const list = positionsByWord.get(key);
    if (list) list.push(i);
    else positionsByWord.set(key, [i]);
  });
  const candidates = tokens.map((tok) => positionsByWord.get(foldSourceToken(tok.text)) ?? []);
  tokens.forEach((tok, i) => {
    // Code name is historical and kept for wire compatibility; it now
    // covers Greek (NT) source words as well as Hebrew.
    if (candidates[i].length === 0) warnings.push({ code: 'hebrew_word_not_in_verse', detail: tok.text });
  });
  const matchCount = tokens.length - warnings.length;
  if (matchCount === 0) {
    return { quote: rawQuote, status: 'no_words_match', warnings };
  }

  const { positions, cost } = placeTokens(tokens, candidates, words.length);
  // A quote with words this verse lacks (a note on several verses is checked
  // against its first verse only) can't be measured, so it keeps its own gaps.
  const keepGaps = cost < ADDED_GAP || matchCount < tokens.length;

  const written = (tok: QuoteToken) => tok.lead + tok.text + tok.trail;
  const parts: string[] = [written(tokens[0])];
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.maqafToPrev) {
      // Adjacent maqaf parts are contiguous by construction — restore the
      // maqaf and never insert a discontinuity joiner between them.
      parts.push(HEBREW_MAQAF, written(tok));
      continue;
    }
    // 0 when either word isn't in the verse: nothing to measure.
    const step = positions[i] >= 0 && positions[i - 1] >= 0 ? positions[i] - positions[i - 1] : 0;
    // The caller's own " & " goes only from a quote that needs fixing anyway,
    // where the verse has nothing between the two words.
    const gap = keepGaps ? tok.gapBefore : step > 1 || (tok.gapBefore && step !== 1);
    parts.push(gap ? ' & ' : ' ', written(tok));
  }

  const normalized = parts.join('').normalize('NFC');
  const status = matchCount < tokens.length ? 'partial_match' : 'ok';
  return { quote: normalized, status, warnings };
}

const WORD_CHAR_RE = /[\p{L}\p{M}\p{N}]/u;

// Text folded for matching ({word} keeps the inner word; quotes, dashes, case and
// whitespace are normalized), with each kept character's original offset.
// `wordsOnly` also reads punctuation around words as a space.
function buildComparableIndex(text: string, wordsOnly: boolean): { text: string; offsets: number[] } {
  const normalizedChars: string[] = [];
  const offsets: number[] = [];
  let pendingSpace = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{') {
      const end = text.indexOf('}', i + 1);
      if (end !== -1) {
        for (let j = i + 1; j < end; j++) {
          const inner = text[j];
          if (/\s/.test(inner)) {
            pendingSpace = normalizedChars.length > 0;
            continue;
          }
          if (pendingSpace && normalizedChars.length > 0 && normalizedChars[normalizedChars.length - 1] !== ' ') {
            normalizedChars.push(' ');
            offsets.push(j);
          }
          pendingSpace = false;
          normalizedChars.push(inner.toLowerCase());
          offsets.push(j);
        }
        i = end;
        continue;
      }
    }

    let next = ch;
    if (/[\u2018\u2019]/.test(ch)) next = '\'';
    else if (/[\u201C\u201D]/.test(ch)) next = '"';
    else if (/[\u2010-\u2015]/.test(ch)) next = '-';
    if (wordsOnly && !WORD_CHAR_RE.test(ch)) {
      // An apostrophe or hyphen inside a word (king’s) belongs to it; a dash doesn't.
      const inWord = /['\u2019\u2010\u2011-]/.test(ch) && WORD_CHAR_RE.test(text[i - 1] ?? '') && WORD_CHAR_RE.test(text[i + 1] ?? '');
      if (!inWord) next = ' ';
    }

    if (/\s/.test(next)) {
      pendingSpace = normalizedChars.length > 0;
      continue;
    }
    if (pendingSpace && normalizedChars.length > 0 && normalizedChars[normalizedChars.length - 1] !== ' ') {
      normalizedChars.push(' ');
      offsets.push(i);
    }
    pendingSpace = false;
    normalizedChars.push(next.toLowerCase());
    offsets.push(i);
  }

  while (normalizedChars[0] === ' ') {
    normalizedChars.shift();
    offsets.shift();
  }
  while (normalizedChars[normalizedChars.length - 1] === ' ') {
    normalizedChars.pop();
    offsets.pop();
  }

  return { text: normalizedChars.join(''), offsets };
}

function findComparableSpan(
  haystack: string,
  needle: string,
  wordsOnly: boolean,
  fromOriginalIndex = 0,
): { start: number; end: number } | null {
  const hay = buildComparableIndex(haystack, wordsOnly);
  const ndl = buildComparableIndex(needle, wordsOnly).text;
  if (!hay.text || !ndl) return null;

  let fromNormalizedIndex = 0;
  while (fromNormalizedIndex < hay.offsets.length && hay.offsets[fromNormalizedIndex] < fromOriginalIndex) {
    fromNormalizedIndex++;
  }
  const idx = hay.text.indexOf(ndl, fromNormalizedIndex);
  if (idx === -1) return null;
  return {
    start: hay.offsets[idx],
    end: hay.offsets[idx + ndl.length - 1] + 1,
  };
}

/** The verse with the quoted phrase replaced by the alternate translation, or null if not found. */
function substituteAT(verse: string, glQuote: string, atText: string, wordsOnly: boolean): string | null {
  if (!verse || !glQuote || !atText) return null;

  const ellipsis = '\u2026';
  if (/(?:\u2026|\.{3}| & )/.test(glQuote)) {
    const separator = glQuote.includes(ellipsis) ? ellipsis : (glQuote.includes('...') ? '...' : ' & ');
    const parts = glQuote.split(separator).map(p => p.trim()).filter(Boolean);
    const atParts = atText.includes(ellipsis)
      ? atText.split(ellipsis).map(p => p.trim())
      : atText.includes('...')
        ? atText.split('...').map(p => p.trim())
        : atText.includes(' & ')
          ? atText.split(' & ').map(p => p.trim())
          : [atText];

    let result = verse;
    let searchFrom = 0;
    for (let i = 0; i < parts.length; i++) {
      const replacement = atParts[i] || atParts[atParts.length - 1] || '';
      const span = findComparableSpan(result, parts[i], wordsOnly, searchFrom);
      if (!span) return null;
      result = result.slice(0, span.start) + replacement + result.slice(span.end);
      searchFrom = span.start + replacement.length;
    }
    return result;
  }

  const span = findComparableSpan(verse, glQuote, wordsOnly);
  if (!span) return null;
  return verse.slice(0, span.start) + atText + verse.slice(span.end);
}

/** Notes carry no {supplied-word} braces; keep the words. */
export function stripNoteBraces(text: string): string {
  return text.replace(/[{}]/g, '');
}

const AT_LABEL_RE = /Alternate translations?:/i;
const AT_BRACKET_RE = /Alternate translations?:\s*\[([^\]]*)\]/gi;
const DISCONTINUOUS_RE = /(?:\u2026|\.{3}| & )/;

/**
 * Put each bracketed alternate translation back into the verse and report what
 * does not fit. The app's selection is the verse's words without punctuation;
 * `wordsOnly` finds it across the punctuation it skips (#1596). One-verse notes
 * keep the bot's stricter match, which the parity test holds.
 */
export function checkAtFit(noteText: string, sel: string, verseText: string, wordsOnly = false): string[] {
  const warnings: string[] = [];
  if (!noteText || !sel || !verseText) return warnings;

  const ats = [...noteText.matchAll(AT_BRACKET_RE)].map((m) => m[1]);

  // A note may legitimately carry no AT (e.g. the "as the UST does" exception),
  // but "Alternate translation:" without brackets is a formatting miss that
  // costs the editor the substitution.
  if (ats.length === 0) {
    if (AT_LABEL_RE.test(noteText)) {
      warnings.push('at_fit: note offers an alternate translation but it is not enclosed in square brackets');
    }
    return warnings;
  }

  for (const at of ats) {
    const trimmed = at.trim();
    if (!trimmed) {
      warnings.push('at_fit: alternate translation brackets are empty');
      continue;
    }
    // A discontinuous selection needs a matching separator in the AT, or
    // substitution drops the same text into both spans.
    if (DISCONTINUOUS_RE.test(sel) && !DISCONTINUOUS_RE.test(trimmed)) {
      warnings.push(`at_fit: selected phrase is discontinuous but the alternate translation "${trimmed}" has no \u2026 between the parts`);
      continue;
    }
    const preview = substituteAT(verseText, sel, trimmed, wordsOnly);
    if (preview === null) {
      warnings.push(`at_fit: could not substitute "${trimmed}" — the selected phrase was not found in the ULT verse`);
      continue;
    }
    if (/ {2}/.test(preview) && !/ {2}/.test(verseText)) {
      warnings.push(`at_fit_spacing: substituting "${trimmed}" leaves a doubled space in the verse`);
    }
    if (/^[A-Z]/.test(verseText.trim()) && /^[a-z]/.test(preview.trim())) {
      warnings.push(`at_fit_capitalization: substituting "${trimmed}" leaves the verse starting with a lowercase word`);
    }
    // The style rules put no punctuation at the end of the brackets; an
    // ellipsis is the exception, since it joins the parts of a discontinuous AT.
    if (/[.!?]$/.test(trimmed) && !/(?:…|\.{3})$/.test(trimmed)) {
      warnings.push(`at_fit_punctuation: alternate translation "${trimmed}" ends with sentence punctuation inside the brackets`);
    }
  }
  return warnings;
}
