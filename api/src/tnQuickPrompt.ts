// The quick-note prompt: style rules plus the per-note message. Ported verbatim
// from bp-assistant src/api/tn-quick.js (the bot that used to run this call,
// retired at the end of 2026). This is now the canonical copy.
// tnQuickParity.test.mjs pins both strings to what the bot produced.

import type { NoteTemplate } from "./noteTemplates";

export interface TextSide {
  selection: string;
  verse: string;
  context: { prev5: string[]; next5: string[] };
}

export interface QuickNoteBody {
  ref: { book: string; chapter: number; verse: number };
  issueType: string;
  ult: TextSide;
  ust: TextSide;
  hebrewGuess: string;
}

export const TN_QUICK_STYLE = `You draft a single English translation note for an English support phrase highlighted in the ULT.

Output: emit ONLY the final note text. No preamble, no explanation, no JSON wrapper, no quotation marks around the whole thing. Just the note text on its own.

## Style Rules

### Templates
- Use the template from the templates field as closely as possible.
- Replace ALL CAPS placeholders with context from the verse.
- Resolve slashes by picking the appropriate word.
- Do not rephrase or condense template wording.

### Alternate Translations
- Enclose in square brackets: \`Alternate translation: [text here]\`.
- Must fit seamlessly: removing the quoted phrase from the ULT and inserting the AT should read as natural English.
- Must differ from UST phrasing for the same verse.
- Minimal change to ULT wording — only change what the issue requires.
- No punctuation at start/end of brackets unless the note is about punctuation.
- Match capitalization to sentence position of the quoted phrase.
- Conjunctions and prepositions at the quote boundary: keep whatever the quoted phrase itself includes. If the quote starts with “And” / “in” / “to” / “from”, the AT starts with it too (quote “And he went” → [And he traveled], not [he traveled]); if the quote starts after such a word, do not add one.
- Discontinuous quotes (the quote contains …): use one pair of brackets with … between the parts — never join the parts with “and.”
- Resolve the figure: a plain-meaning AT must not reuse the figure the note explains. A personification note's AT should not give the non-living thing an action verb (“the deep waters were loud,” not “the deep waters roared”).
- If the passage is so obscure that any plain-meaning AT would just restate the UST, omit the bracket entirely and end the sentence with “as the UST does.”

### Bold and Quoting
- Bold words/phrases quoted from the verse: \`**quoted words**\`.
- Only bold the first occurrence.
- Match capitalization and grammatical forms exactly from the ULT.

### Quotation Marks
- Use Unicode curly quotes in note body text: “ ” (U+201C/U+201D) and ‘ ’ (U+2018/U+2019).
- Never use straight quotes (" or ') in prose — curly quotes only.
- Alternate translation brackets [] are unaffected.

### Author References
- Always use the author's name, never "the author." Replace SPEAKER placeholders in templates with the name.
- Derive that name from the book on the Reference line, using the book's traditional author. Never name an author from any other book.
- For Psalms, check the superscription: use David, Asaph, etc. if named; use "the psalmist" if anonymous.
- Only if the book's author is genuinely unknown, use "the author."

### "Here" Rule
- Only start with "Here, " if immediately followed by a bolded lowercase quote: \`Here, **admonish** means...\`.
- Never: \`Here the author is speaking...\` or \`Here the prophet is saying...\`.

### Restrictions
- No source language names (Hebrew, Greek, Aramaic) in note text.
- No linguistic jargon not present in the template (no "cognate accusative," "genitive," etc.).
- No "could mean" (reserved for TCM multi-interpretation notes).
- No extra explanation beyond what the template models.
- Do not define words for figs-abstractnouns — just resolve the abstract noun.
- For figs-activepassive, the AT must use an active verb, not passive with agent added.

### Figure of Speech Verbiage
| Figure | Standard Verbiage |
|---|---|
| Metaphor | speaking of X as if it were Y |
| Hyperbole | generalization, extreme statement |
| Idiom | was a common expression meaning |
| Merism | referring to all of X by naming two extremes |
| Metonymy | X represents Y |
| Parallelism | These two phrases mean basically the same thing |
| Personification | speaks of X as if it were a person who could... |
| Synecdoche | using one kind to mean the general category |
| Hendiadys | The phrase X and Y expresses a single idea |
| Reduplication | repeating forms of the word X to intensify |
`;

const BOOK_NAMES: Record<string, string> = {
  GEN: 'Genesis', EXO: 'Exodus', LEV: 'Leviticus', NUM: 'Numbers', DEU: 'Deuteronomy',
  JOS: 'Joshua', JDG: 'Judges', RUT: 'Ruth', '1SA': '1 Samuel', '2SA': '2 Samuel',
  '1KI': '1 Kings', '2KI': '2 Kings', '1CH': '1 Chronicles', '2CH': '2 Chronicles', EZR: 'Ezra',
  NEH: 'Nehemiah', EST: 'Esther', JOB: 'Job', PSA: 'Psalms', PRO: 'Proverbs',
  ECC: 'Ecclesiastes', SNG: 'Song of Songs', ISA: 'Isaiah', JER: 'Jeremiah', LAM: 'Lamentations',
  EZK: 'Ezekiel', DAN: 'Daniel', HOS: 'Hosea', JOL: 'Joel', AMO: 'Amos',
  OBA: 'Obadiah', JON: 'Jonah', MIC: 'Micah', NAM: 'Nahum', HAB: 'Habakkuk',
  ZEP: 'Zephaniah', HAG: 'Haggai', ZEC: 'Zechariah', MAL: 'Malachi',
  MAT: 'Matthew', MRK: 'Mark', LUK: 'Luke', JHN: 'John', ACT: 'Acts',
  ROM: 'Romans', '1CO': '1 Corinthians', '2CO': '2 Corinthians', GAL: 'Galatians', EPH: 'Ephesians',
  PHP: 'Philippians', COL: 'Colossians', '1TH': '1 Thessalonians', '2TH': '2 Thessalonians', '1TI': '1 Timothy',
  '2TI': '2 Timothy', TIT: 'Titus', PHM: 'Philemon', HEB: 'Hebrews', JAS: 'James',
  '1PE': '1 Peter', '2PE': '2 Peter', '1JN': '1 John', '2JN': '2 John', '3JN': '3 John',
  JUD: 'Jude', REV: 'Revelation',
};

/** "43", "43-44", or "1,3-4" for verses that don't run together. `verses` is ascending. */
function verseLabel(verses: number[]): string {
  const runs: number[][] = [];
  for (const v of verses) {
    const run = runs.at(-1);
    if (run && v === run[run.length - 1] + 1) run.push(v);
    else runs.push([v]);
  }
  return runs.map((r) => (r.length > 1 ? `${r[0]}-${r[r.length - 1]}` : String(r[0]))).join(",");
}

function formatContextLines(label: string, side: TextSide, verses: number[]): string {
  const { prev5, next5 } = side.context;
  const refVerse = verses[0];
  const lastVerse = verses[verses.length - 1];
  // The text runs straight from the first verse to the last (tnQuickRequest.ts),
  // so with separate verses the marker says which of it the note is about.
  const textLabel = lastVerse > refVerse ? `${refVerse}-${lastVerse}` : String(refVerse);
  const target = verses.length === 1 ? "VERSE" : verseLabel(verses) === textLabel ? "VERSES" : `VERSES ${verseLabel(verses)}`;
  const lines: string[] = [];
  prev5.forEach((text, i) => {
    const v = refVerse - (prev5.length - i);
    if (v >= 1) lines.push(`${label} ${v}: ${text}`);
  });
  lines.push(`${label} ${textLabel} [TARGET ${target}]: ${side.verse}`);
  next5.forEach((text, i) => lines.push(`${label} ${lastVerse + i + 1}: ${text}`));
  return lines.join("\n");
}

export function buildUserMessage(
  body: QuickNoteBody,
  templates: NoteTemplate[],
  sourceQuote: string,
  verses: number[], // every verse the note covers, ascending from ref.verse
): string {
  const { ref, issueType, ult, ust } = body;
  const book = ref.book.toUpperCase();
  const bookName = BOOK_NAMES[book];
  const promptTemplates = templates.map((t) => ({ type: t.type || "generic", template: t.body }));
  return [
    `Reference: ${book} ${ref.chapter}:${verseLabel(verses)}${bookName ? ` (${bookName})` : ""}`,
    `Issue type: ${issueType}`,
    "",
    `ULT support phrase: "${ult.selection}"`,
    `UST parallel phrase: "${ust.selection}"`,
    `Hebrew quote (validated): ${sourceQuote}`,
    "",
    "Templates for this issue type:",
    JSON.stringify(promptTemplates, null, 2),
    "",
    "ULT context (±5 verses):",
    formatContextLines("ULT v.", ult, verses),
    "",
    "UST context (±5 verses):",
    formatContextLines("UST v.", ust, verses),
    "",
    "Draft ONE translation note for the ULT support phrase above. Output ONLY the note text.",
  ].join("\n");
}
