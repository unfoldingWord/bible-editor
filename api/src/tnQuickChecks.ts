// Deterministic checks around the quick-note model call, ported from
// bp-assistant (quality-tools.js, tn-tools.js, api/tn-quick.js). No I/O.
// tnQuickParity.test.mjs holds these to the bot's recorded output.

const HEBREW_RTL_RE = /[\u0590-\u05FF\u0600-\u06FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
const HEBREW_CANT_RE = /[\u0591-\u05AF\u2060\u05BE]/g;
const HEBREW_MAQAF = '\u05BE';
const GREEK_RE = /[\u0370-\u03FF\u1F00-\u1FFF]/;
const COMBINING_RE = /[\u0300-\u036F]/g;

function hasSourceScript(s: string): boolean {
  return HEBREW_RTL_RE.test(s) || GREEK_RE.test(s);
}

/** Comparison key: Hebrew minus cantillation, Greek minus accents and case. */
function foldSourceToken(tok: string): string {
  const nfc = tok.normalize('NFC');
  if (GREEK_RE.test(nfc)) {
    return nfc.normalize('NFD').replace(COMBINING_RE, '').normalize('NFC').toLowerCase();
  }
  return nfc.replace(HEBREW_CANT_RE, '');
}

export interface NormalizedQuote {
  quote: string;
  status: "ok" | "partial_match" | "no_source_script" | "no_words_match";
  warnings: { code: string; detail: string }[];
}

/**
 * Match a Hebrew or Greek quote against the verse's own words and join gaps
 * with " & ". Two properties of the UHB drive this: maqaf-joined words are
 * separate \w tokens there, and its combining marks are not in NFC order.
 */
export function normalizeHebrewQuote(rawQuote: string, words: string[]): NormalizedQuote {
  const warnings: NormalizedQuote["warnings"] = [];
  if (!hasSourceScript(rawQuote)) {
    return { quote: rawQuote, status: 'no_source_script', warnings };
  }

  // Split on whitespace and ` & ` first, then on maqaf within each chunk.
  // maqafToPrev marks parts that were maqaf-joined to the preceding part so
  // the output can rejoin them with ־ rather than a space.
  const tokens: { text: string; maqafToPrev: boolean }[] = [];
  for (const chunk of rawQuote.split(/\s+&\s+|\s+/)) {
    const parts = chunk
      .split(HEBREW_MAQAF)
      .map(s => s.trim())
      .filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      tokens.push({ text: parts[i], maqafToPrev: i > 0 });
    }
  }
  if (tokens.length === 0) {
    return { quote: rawQuote, status: 'no_words_match', warnings };
  }

  // Folded once per verse rather than once per (token, word) pair: Greek
  // folding runs two normalize() passes, which is not free over a long verse.
  const foldedWords = words.map(foldSourceToken);

  const matched: { token: string; maqafToPrev: boolean; position: number }[] = [];
  let matchCount = 0;
  for (const tok of tokens) {
    const tokFolded = foldSourceToken(tok.text);
    let pos = -1;
    for (let i = 0; i < words.length; i++) {
      if (words[i] === tok.text || foldedWords[i] === tokFolded) {
        pos = i;
        break;
      }
    }
    if (pos < 0) {
      // Code name is historical and kept for wire compatibility; it now
      // covers Greek (NT) source words as well as Hebrew.
      warnings.push({ code: 'hebrew_word_not_in_verse', detail: tok.text });
    } else {
      matchCount++;
    }
    matched.push({ token: tok.text, maqafToPrev: tok.maqafToPrev, position: pos });
  }

  if (matchCount === 0) {
    return { quote: rawQuote, status: 'no_words_match', warnings };
  }

  const parts: string[] = [];
  for (let i = 0; i < matched.length; i++) {
    const cur = matched[i];
    if (i === 0) {
      parts.push(cur.token);
      continue;
    }
    if (cur.maqafToPrev) {
      // Adjacent maqaf parts are contiguous by construction — restore the
      // maqaf and never insert a discontinuity joiner between them.
      parts.push(HEBREW_MAQAF);
      parts.push(cur.token);
      continue;
    }
    const prev = matched[i - 1];
    const gap = (prev.position >= 0 && cur.position >= 0)
      ? (cur.position - prev.position)
      : 1;
    parts.push(gap > 1 ? ' & ' : ' ');
    parts.push(cur.token);
  }

  const normalized = parts.join('').normalize('NFC');
  const status = matchCount < tokens.length ? 'partial_match' : 'ok';
  return { quote: normalized, status, warnings };
}

// Text folded for matching ({word} keeps the inner word; quotes, dashes, case and
// whitespace are normalized), with each kept character's original offset.
function buildComparableIndex(text: string): { text: string; offsets: number[] } {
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
  fromOriginalIndex = 0,
): { start: number; end: number } | null {
  const hay = buildComparableIndex(haystack);
  const ndl = buildComparableIndex(needle).text;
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
function substituteAT(verse: string, glQuote: string, atText: string): string | null {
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
      const span = findComparableSpan(result, parts[i], searchFrom);
      if (!span) return null;
      result = result.slice(0, span.start) + replacement + result.slice(span.end);
      searchFrom = span.start + replacement.length;
    }
    return result;
  }

  const span = findComparableSpan(verse, glQuote);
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

/** Put each bracketed alternate translation back into the verse and report what does not fit. */
export function checkAtFit(noteText: string, sel: string, verseText: string): string[] {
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
    const preview = substituteAT(verseText, sel, trimmed);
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
