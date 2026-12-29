// Smoke test for replace.ts — smart verse edits that preserve word
// alignment (zaln milestones) where possible.
// Run from web/:
//   node --experimental-strip-types --no-warnings src/lib/replace.test.mjs
//
// Not a test framework; failures exit non-zero. Mirrors
// src/lib/alignment.test.mjs.

import {
  smartEditVerse,
  smartReplaceVerse,
  renumberTargetOccurrences,
  labelRefusalText,
  tokenizePlainText,
  tokenizeEditableText,
  __reanchorMarkersForTest as reanchorMarkers,
  __stripMarkerTokensForTest as stripMarkerTokens,
} from "./replace.ts";
import { extractEditableText, extractPlainText, nestWordLabels, headerLabelText } from "./usfm.ts";
import { analyzeAlignmentDelta } from "./alignmentDelta.ts";
import { OPENING_PUNCT_RE } from "./openingPunct.ts";
import { curlifyVerseContent } from "./curlyVerse.ts";
import { findReplaceVerse, replaceAllInVerse } from "./findReplaceVerse.ts";
import { renderEditableHTML } from "./highlight.ts";
import usfm from "usfm-js";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

let failed = 0;
function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    failed++;
  } else {
    console.log(`  ok: ${msg}`);
  }
}

const w = (text, occ = "1", occs = "1") => ({ text, tag: "w", type: "word", occurrence: occ, occurrences: occs });
const t = (text) => ({ type: "text", text });
const zaln = (strong, children) => ({
  tag: "zaln", type: "milestone", strong, lemma: "x", morph: "x",
  occurrence: "1", occurrences: "1", content: "x", children, endTag: "zaln-e\\*",
});

// \w nodes in document order with the strongs of their \zaln-s ancestors.
function alignedWords(content) {
  const out = [];
  const walk = (nodes, strongs) => {
    for (const n of nodes ?? []) {
      if (!n || typeof n !== "object") continue;
      if (n.type === "word" && n.tag === "w") out.push({ text: n.text, strongs });
      if (Array.isArray(n.children)) {
        walk(n.children, n.tag === "zaln" ? [...strongs, n.strong] : strongs);
      }
    }
  };
  walk(content.verseObjects, []);
  return out;
}

// Nested (compound) alignment: outer \zaln-s whose only child is an inner
// \zaln-s spanning the whole phrase — the UHB/UGNT multi-source shape.
const makeNested = () => ({
  verseObjects: [
    zaln("H1", [zaln("H2", [w("on"), t(" "), w("that"), t(" "), w("day")])]),
    t("."),
  ],
});

// ─── Case 1: nested \zaln-s — insertion inside the compound phrase ──────
{
  console.log("\n[Case 1] Nested \\zaln-s: insertion keeps surrounding text + alignment");
  const r = smartEditVerse(makeNested(), "on that day.", "on that very day.");
  assert(r.plainText === "on that very day.", `plainText is "on that very day." (got ${JSON.stringify(r.plainText)})`);
  const words = alignedWords(r.content);
  const day = words.find((x) => x.text === "day");
  assert(!!day, "'day' survives the edit");
  assert(day && day.strongs.includes("H1") && day.strongs.includes("H2"), "'day' keeps BOTH nested milestone ancestors");
  const on = words.find((x) => x.text === "on");
  assert(on && on.strongs.includes("H1") && on.strongs.includes("H2"), "'on' keeps BOTH nested milestone ancestors");
  const very = words.find((x) => x.text === "very");
  assert(very && very.strongs.length === 0, "inserted 'very' is unaligned");
}

// ─── Case 2: nested \zaln-s — 1→2 word replacement mid-phrase ───────────
{
  console.log("\n[Case 2] Nested \\zaln-s: word-count-changing replacement keeps flanking text");
  const r = smartEditVerse(makeNested(), "on that day.", "on this same day.");
  assert(r.plainText === "on this same day.", `plainText is "on this same day." (got ${JSON.stringify(r.plainText)})`);
  const words = alignedWords(r.content);
  const day = words.find((x) => x.text === "day");
  assert(day && day.strongs.includes("H1") && day.strongs.includes("H2"), "'day' keeps BOTH nested milestone ancestors");
  const on = words.find((x) => x.text === "on");
  assert(on && on.strongs.includes("H1") && on.strongs.includes("H2"), "'on' keeps BOTH nested milestone ancestors");
}

// ─── Case 3: flat control — single-level milestone, same insertion ──────
{
  console.log("\n[Case 3] Flat control: single-level milestone insertion");
  const flat = {
    verseObjects: [zaln("H2", [w("on"), t(" "), w("that"), t(" "), w("day")]), t(".")],
  };
  const r = smartEditVerse(flat, "on that day.", "on that very day.");
  assert(r.plainText === "on that very day.", `plainText is "on that very day." (got ${JSON.stringify(r.plainText)})`);
  const day = alignedWords(r.content).find((x) => x.text === "day");
  assert(day && day.strongs.includes("H2"), "'day' keeps its milestone ancestor");
}

// ─── Case 4: zero-word edits actually apply ──────────────────────────────
{
  console.log("\n[Case 4] Whitespace / punctuation-only edits are not discarded");
  const two = { verseObjects: [w("hello"), t(" "), w("world")] };
  const r = smartEditVerse(two, "hello world", "helloworld");
  assert(r.plainText === "helloworld", `joining two words applies (got ${JSON.stringify(r.plainText)})`);

  const dot = { verseObjects: [w("end"), t(".")] };
  const r2 = smartEditVerse(dot, "end.", "end");
  assert(r2.plainText === "end", `dropping a trailing period applies (got ${JSON.stringify(r2.plainText)})`);
}

// ─── Case 5: word-replacement preserve path still works ──────────────────
{
  console.log("\n[Case 5] Regression: 1:1 word replacement still preserves alignment");
  const flat = {
    verseObjects: [zaln("H2", [w("on"), t(" "), w("that"), t(" "), w("day")]), t(".")],
  };
  const r = smartEditVerse(flat, "on that day.", "on this day.");
  assert(r.plainText === "on this day.", `plainText is "on this day." (got ${JSON.stringify(r.plainText)})`);
  assert(r.preservedAlignment === true, "preservedAlignment stays true on the in-place path");
  const words = alignedWords(r.content);
  const edited = words.find((x) => x.text === "this");
  assert(edited && edited.strongs.length === 0, "edited 'this' is lifted out of the milestone");
  const day = words.find((x) => x.text === "day");
  assert(day && day.strongs.includes("H2"), "unchanged 'day' keeps its milestone");
}

// ─── Case 6: ASCII apostrophe binds a word run ───────────────────────────
{
  console.log("\n[Case 6] Straight apostrophe is an intra-word connector");
  const toks = tokenizePlainText("don't stop");
  const words = toks.filter((n) => n.type === "word").map((n) => n.text);
  assert(words[0] === "don't", `tokenizePlainText keeps "don't" one token (got ${JSON.stringify(words)})`);
  const toksCurly = tokenizePlainText("don’t stop");
  const wordsCurly = toksCurly.filter((n) => n.type === "word").map((n) => n.text);
  assert(wordsCurly[0] === "don’t", "curly apostrophe still binds too");

  // ONLY_WORD_RE derives from WORD_RUN_RE.source — the single-leaf in-place
  // path must accept an apostrophized result as one clean word.
  const verse = { verseObjects: [w("cant"), t(" "), w("go")] };
  const r = smartReplaceVerse(verse, "cant go", /ant/g, 1, 3, "an't");
  assert(r.plainText === "can't go", `single-leaf edit yields "can't go" (got ${JSON.stringify(r.plainText)})`);
  const outWords = alignedWords(r.content).map((x) => x.text);
  assert(outWords[0] === "can't", `"can't" stays a single \\w token (got ${JSON.stringify(outWords)})`);
}

// ─── Case 7: digit insertion snaps to the adjacent number token ──────────
{
  console.log("\n[Case 7] Digit typed against an existing number extends the token");
  const verse = { verseObjects: [w("weighs"), t(" "), w("0"), t(" "), w("shekels")] };
  const r = smartEditVerse(verse, "weighs 0 shekels", "weighs 30 shekels");
  assert(r.plainText === "weighs 30 shekels", `plainText is "weighs 30 shekels" (got ${JSON.stringify(r.plainText)})`);
  const outWords = alignedWords(r.content).map((x) => x.text);
  assert(outWords.includes("30"), `"30" is ONE \\w token, not glued "3"+"0" chips (got ${JSON.stringify(outWords)})`);
  assert(!outWords.includes("3"), "no stray standalone '3' chip");
}

// ─── Case 8: quantified-space user regex must not throw ──────────────────
{
  console.log("\n[Case 8] relaxWhitespace survives regex-mode patterns with quantified spaces");
  // `son {2}of` relaxed naively becomes `son\s+{2}of` — "nothing to repeat".
  const verse = { verseObjects: [w("the"), t(" "), w("son"), t("  "), w("of"), t(" "), w("man")] };
  let r = null;
  let threw = false;
  try {
    r = smartReplaceVerse(verse, "the son  of man", /son {2}of/g, 4, 7, "child");
  } catch {
    threw = true;
  }
  assert(!threw, "smartReplaceVerse does not throw on `son {2}of`");
  assert(r && r.plainText === "the child man", `replacement applies (got ${r && JSON.stringify(r.plainText)})`);

  // ` {1}` matches the single space of normalized plain text — the realistic
  // crash: a match IS found, then relaxWhitespace exploded on replace.
  const verse2 = { verseObjects: [w("the"), t(" "), w("son"), t(" "), w("of"), t(" "), w("man")] };
  let r2 = null;
  let threw2 = false;
  try {
    r2 = smartReplaceVerse(verse2, "the son of man", /son {1}of/g, 4, 6, "child");
  } catch {
    threw2 = true;
  }
  assert(!threw2, "smartReplaceVerse does not throw on `son {1}of`");
  assert(r2 && r2.plainText === "the child man", `replacement applies (got ${r2 && JSON.stringify(r2.plainText)})`);
}

// ─── Case 9: apostrophe typed into a bare top-level word keeps the word ──
{
  console.log("\n[Case 9] Inserting an apostrophe mid-word doesn't delete the word");
  // Bare \w "cant", type "'" between can|t. Previously dropped the straddling
  // leaf and saved just "'". Snap routes it to the in-place word replace.
  const r = smartEditVerse({ verseObjects: [w("cant")] }, "cant", "can't");
  assert(r.plainText === "can't", `plainText is "can't" (got ${JSON.stringify(r.plainText)})`);
  const words = alignedWords(r.content).map((x) => x.text);
  assert(words.length === 1 && words[0] === "can't", `"can't" is ONE \\w token (got ${JSON.stringify(words)})`);
}

// ─── Case 10: punctuation-append in a 1:1 word replace keeps the punctuation ─
{
  console.log("\n[Case 10] Find/replace that only adds punctuation isn't dropped");
  // find "good" → replace "good," — words map 1:1 but the comma must survive.
  const verse = { verseObjects: [w("good"), t(" "), w("word")] };
  const r = smartReplaceVerse(verse, "good word", /good/g, 0, 4, "good,");
  assert(r.plainText === "good, word", `comma survives (got ${JSON.stringify(r.plainText)})`);
}

// ─── Case 11: digit-grouping comma is intra-word (300,000 is ONE token) ──
{
  console.log("\n[Case 11] Grouping comma keeps a large number one token; prose comma splits");
  const numToks = tokenizePlainText("300,000").filter((n) => n.type === "word").map((n) => n.text);
  assert(numToks.length === 1 && numToks[0] === "300,000", `"300,000" tokenizes as one word (got ${JSON.stringify(numToks)})`);
  const multi = tokenizePlainText("300,000 men, 5,000 left").filter((n) => n.type === "word").map((n) => n.text);
  assert(JSON.stringify(multi) === JSON.stringify(["300,000", "men", "5,000", "left"]), `mixed numbers + prose comma (got ${JSON.stringify(multi)})`);
  const prose = tokenizePlainText("apples, oranges").filter((n) => n.type === "word").map((n) => n.text);
  assert(JSON.stringify(prose) === JSON.stringify(["apples", "oranges"]), `prose comma still splits (got ${JSON.stringify(prose)})`);
  // Typing the comma into an existing number snaps to one \w.
  const r = smartEditVerse({ verseObjects: [w("300000")] }, "300000", "300,000");
  const rWords = alignedWords(r.content).map((x) => x.text);
  assert(r.plainText === "300,000" && rWords.length === 1 && rWords[0] === "300,000", `typed grouping comma stays one chip (got ${JSON.stringify(rWords)})`);
}

// ─── Case 12: a space typed into a bare word splits it without losing text ──
{
  console.log("\n[Case 12] Inserting a space into a bare word splits it, no text loss");
  const r = smartEditVerse({ verseObjects: [w("ab")] }, "ab", "a b");
  assert(r.plainText === "a b", `plainText is "a b" (got ${JSON.stringify(r.plainText)})`);
  const words = alignedWords(r.content).map((x) => x.text);
  assert(JSON.stringify(words) === JSON.stringify(["a", "b"]), `splits into "a" + "b" (got ${JSON.stringify(words)})`);
}

// Count \zaln milestone nodes in a verseObjects tree.
function milestoneCount(content) {
  let n = 0;
  const walk = (nodes) => {
    for (const x of nodes ?? []) {
      if (!x || typeof x !== "object") continue;
      if (x.tag === "zaln") n++;
      if (Array.isArray(x.children)) walk(x.children);
    }
  };
  walk(content.verseObjects);
  return n;
}

// ─── Case 13: editing inline \q markers must NOT drop alignment ───────────
// Regression for the HOS 6:1 ULT prod incident: removing poetry markers (the
// trailing \q1 kills the diff's common suffix) ballooned the bounding change
// across the verse and flattened all 10 \zaln milestones. A marker-only edit
// changes no word text, so alignment must survive intact.
{
  console.log("\n[Case 13] Removing \\q markers preserves every \\zaln milestone");
  const q = (tag) => ({ type: "quote", tag });
  // "Come, \q2 for he. \q1" with each content word aligned.
  const verse = {
    verseObjects: [
      zaln("H1", [w("Come")]), t(", "),
      q("q2"),
      zaln("H2", [w("for")]), t(" "), zaln("H3", [w("he")]), t("."),
      q("q1"),
    ],
  };
  const old = extractEditableText(verse);
  assert(old === "Come, \\q2 for he.\\q1", `baseline surfaces markers (got ${JSON.stringify(old)})`);
  // User deletes both \q markers; no word/punctuation changes.
  const r = smartEditVerse(verse, old, "Come, for he.");
  assert(r.preservedAlignment === true, "marker-only removal keeps preservedAlignment true");
  assert(milestoneCount(r.content) === 3, `all 3 milestones survive (got ${milestoneCount(r.content)})`);
  assert(r.plainText === "Come, for he.", `text unchanged (got ${JSON.stringify(r.plainText)})`);
  assert(!r.content.verseObjects.some((n) => n.type === "quote"), "the \\q markers are gone");
  const aligned = alignedWords(r.content).map((x) => x.text);
  assert(JSON.stringify(aligned) === JSON.stringify(["Come", "for", "he"]), `all words stay aligned (got ${JSON.stringify(aligned)})`);
}

// ─── Case 14: moving a \q marker keeps alignment and repositions it ───────
{
  console.log("\n[Case 14] Moving a \\q marker preserves alignment");
  const q = (tag) => ({ type: "quote", tag });
  const verse = {
    verseObjects: [zaln("H1", [w("Come")]), t(", "), q("q2"), zaln("H2", [w("for")]), t(" "), zaln("H3", [w("he")]), t(".")],
  };
  const old = extractEditableText(verse); // "Come, \q2 for he."
  // Move the marker to sit before "he" instead of before "for".
  const r = smartEditVerse(verse, old, "Come, for \\q2 he.");
  assert(r.preservedAlignment === true, "marker move keeps preservedAlignment true");
  assert(milestoneCount(r.content) === 3, `all 3 milestones survive the move (got ${milestoneCount(r.content)})`);
  // Marker now sits between the "for" and "he" milestones (a space text node
  // may separate the marker from "he" — both round-trip to a break before "he").
  const idx = r.content.verseObjects.findIndex((n) => n.type === "quote");
  const forIdx = r.content.verseObjects.findIndex((n) => n.tag === "zaln" && n.strong === "H2");
  const heIdx = r.content.verseObjects.findIndex((n) => n.tag === "zaln" && n.strong === "H3");
  assert(idx > forIdx && idx < heIdx, `marker re-anchored between "for" and "he" (markerIdx ${idx}, forIdx ${forIdx}, heIdx ${heIdx})`);
}

// ─── Case 15: word edit in a verse WITH markers (markers unchanged) ───────
// The word change must preserve alignment AND leave the markers in place —
// the markers must not pollute the diff anchors.
{
  console.log("\n[Case 15] Word edit beside markers keeps alignment and the markers");
  const q = (tag) => ({ type: "quote", tag });
  const verse = {
    verseObjects: [
      zaln("H1", [w("Come")]), t(", "), q("q2"),
      zaln("H2", [w("for")]), t(" "), zaln("H3", [w("he")]), t("."), q("q1"),
    ],
  };
  const old = extractEditableText(verse); // "Come, \q2 for he.\q1"
  // Replace "for" -> "unto"; markers untouched.
  const r = smartEditVerse(verse, old, "Come, \\q2 unto he.\\q1");
  assert(r.plainText === "Come, unto he.", `text edited (got ${JSON.stringify(r.plainText)})`);
  assert(milestoneCount(r.content) === 2, `unchanged words stay aligned, edited word lifted (got ${milestoneCount(r.content)})`);
  const words = alignedWords(r.content);
  assert(words.find((x) => x.text === "Come")?.strongs.includes("H1"), "'Come' keeps alignment");
  assert(words.find((x) => x.text === "he")?.strongs.includes("H3"), "'he' keeps alignment");
  assert(words.find((x) => x.text === "unto")?.strongs.length === 0, "edited 'unto' is unaligned");
  const quotes = r.content.verseObjects.filter((n) => n.type === "quote").map((n) => n.tag);
  assert(JSON.stringify(quotes) === JSON.stringify(["q2", "q1"]), `both markers preserved in place (got ${JSON.stringify(quotes)})`);
}

// ─── Case 15b: a digit-bearing marker typed GLUED to the next word ────────
// "she didn't use the \q2 button" — a hand-typed \q2 with no trailing space
// (\q2destroy) was left as the literal word "q2destroy" because the marker
// regex demanded a non-letter boundary. A numeric suffix makes the marker
// unambiguous, so it's now recognized even when glued. Disambiguation for the
// bare prefixes (\q vs \qa, \p vs \pi) must still hold.
{
  console.log("\n[Case 15b] Digit-bearing marker glued to the next word is recognized");
  const q = (tag) => ({ type: "quote", tag });
  const verse = {
    verseObjects: [zaln("H1", [w("obeying")]), t(" "), zaln("H2", [w("me")]), t(" "), zaln("H3", [w("destroy")]), t(".")],
  };
  const old = extractEditableText(verse); // "obeying me destroy."
  // Type a \q2 with NO trailing space, glued to "destroy".
  const r = smartEditVerse(verse, old, "obeying me \\q2destroy.");
  const quotes = r.content.verseObjects.filter((n) => n.type === "quote").map((n) => n.tag);
  assert(JSON.stringify(quotes) === JSON.stringify(["q2"]), `glued \\q2 becomes a quote marker (got ${JSON.stringify(quotes)})`);
  const words = alignedWords(r.content).map((x) => x.text);
  assert(!words.some((t) => /q2/.test(t)), `no "q2"/"q2destroy" word survives (got ${JSON.stringify(words)})`);
  assert(words.includes("destroy"), `"destroy" stays a word (got ${JSON.stringify(words)})`);

  // tokenizeEditableText directly: glued digit-bearing forms recognized…
  const glued = tokenizeEditableText("a \\q1word \\pi2line \\qm3meter");
  const gluedTags = glued.filter((n) => n.type !== "text" && !(n.type === "word")).map((n) => n.tag);
  assert(
    JSON.stringify(gluedTags) === JSON.stringify(["q1", "pi2", "qm3"]),
    `glued q1/pi2/qm3 all recognized (got ${JSON.stringify(gluedTags)})`,
  );
  // …but bare prefixes must NOT bite into a longer (out-of-set) marker.
  const qa = tokenizeEditableText("text \\qa ZAYIN");
  assert(
    !qa.some((n) => n.type === "quote" && n.tag === "q"),
    `bare \\q does NOT bite \\qa into \\q + "a" (got ${JSON.stringify(qa.map((n) => n.tag ?? n.type))})`,
  );
  const pi = tokenizeEditableText("a \\pc centered \\mi margin");
  const piTags = pi.filter((n) => n.type === "paragraph").map((n) => n.tag);
  assert(
    JSON.stringify(piTags) === JSON.stringify(["pc", "mi"]),
    `\\pc / \\mi win over their \\p / \\m prefixes (got ${JSON.stringify(piTags)})`,
  );
}

// ─── Case 16: combined word edit + marker removal in one save ─────────────
// A single debounced save changes a word AND deletes markers. Unedited words
// must keep alignment; only the edited word unaligns; the markers are gone.
{
  console.log("\n[Case 16] Combined word edit + marker removal preserves alignment");
  const q = (tag) => ({ type: "quote", tag });
  const verse = {
    verseObjects: [
      zaln("H1", [w("Come")]), t(", "), q("q2"),
      zaln("H2", [w("for")]), t(" "), zaln("H3", [w("he")]), t("."), q("q1"),
    ],
  };
  const old = extractEditableText(verse); // "Come, \q2 for he.\q1"
  // Edit "he" -> "they" AND remove both markers.
  const r = smartEditVerse(verse, old, "Come, for they.");
  assert(r.plainText === "Come, for they.", `text edited (got ${JSON.stringify(r.plainText)})`);
  assert(!r.content.verseObjects.some((n) => n.type === "quote"), "both \\q markers removed");
  assert(milestoneCount(r.content) === 2, `'Come' + 'for' stay aligned (got ${milestoneCount(r.content)})`);
  const words = alignedWords(r.content);
  assert(words.find((x) => x.text === "Come")?.strongs.includes("H1"), "'Come' keeps alignment");
  assert(words.find((x) => x.text === "for")?.strongs.includes("H2"), "'for' keeps alignment");
  assert(words.find((x) => x.text === "they")?.strongs.length === 0, "edited 'they' is unaligned");
}

// ─── Case 17: trailing comma typed after an aligned word keeps alignment ──
// Regression: snapDiffToWordBoundaries treated a trailing connector as an
// edge unconditionally, so typing "," after "good" snapped the match onto
// "good" → localized rewrite re-emitted "good" UNALIGNED. The comma binds
// nothing on its far side (a space follows), so it must stay a boundary
// insertion that leaves both surrounding words aligned.
{
  console.log("\n[Case 17] Typing a comma after a word doesn't unalign the word");
  const verse = {
    verseObjects: [zaln("H1", [w("good")]), t(" "), zaln("H2", [w("word")])],
  };
  const r = smartEditVerse(verse, "good word", "good, word");
  assert(r.plainText === "good, word", `plainText is "good, word" (got ${JSON.stringify(r.plainText)})`);
  const words = alignedWords(r.content);
  assert(words.find((x) => x.text === "good")?.strongs.includes("H1"), "'good' keeps alignment");
  assert(words.find((x) => x.text === "word")?.strongs.includes("H2"), "'word' keeps alignment");
}

// ─── Case 18: possessive apostrophe after a name keeps alignment ──────────
// "Moses'" tokenizes as "Moses" + "'" (the apostrophe is followed by a space,
// not a letter, so it does NOT bind into the word). Typing it must not snap
// onto / unalign "Moses".
{
  console.log("\n[Case 18] Typing a possessive apostrophe after a name keeps alignment");
  const verse = {
    verseObjects: [zaln("H1", [w("Moses")]), t(" "), zaln("H2", [w("said")])],
  };
  const r = smartEditVerse(verse, "Moses said", "Moses' said");
  assert(r.plainText === "Moses' said", `plainText is "Moses' said" (got ${JSON.stringify(r.plainText)})`);
  const words = alignedWords(r.content);
  assert(words.find((x) => x.text === "Moses")?.strongs.includes("H1"), "'Moses' keeps alignment");
}

// ─── Case 19: trailing comma after a number doesn't split the number ──────
// The worst case: a trailing list comma after "1,000" snapped mid-number
// (absorbing only the "000" run up to the grouping comma), splitting the
// token AND unaligning it. It must stay "1,000" + a boundary "," .
{
  console.log("\n[Case 19] Typing a list comma after a grouped number keeps it one aligned token");
  const verse = {
    verseObjects: [zaln("H1", [w("1,000")]), t(" "), zaln("H2", [w("men")])],
  };
  const r = smartEditVerse(verse, "1,000 men", "1,000, men");
  assert(r.plainText === "1,000, men", `plainText is "1,000, men" (got ${JSON.stringify(r.plainText)})`);
  const words = alignedWords(r.content);
  const num = words.filter((x) => x.text === "1,000");
  assert(num.length === 1, `"1,000" stays ONE \\w token (got ${JSON.stringify(words.map((x) => x.text))})`);
  assert(num[0]?.strongs.includes("H1"), "'1,000' keeps alignment");
  assert(words.find((x) => x.text === "men")?.strongs.includes("H2"), "'men' keeps alignment");
}

// ─── Case 20: 1:1 word replace across a line-broken (\n) raw stays aligned ─
// Regression: the skeleton check compared whitespace byte-exactly, so a raw
// "on\nthat" vs replacement "on this" (one normalized space) failed the
// check → localized rewrite unaligned even the UNCHANGED "on". Collapsing
// whitespace in the skeleton keeps the preserve path; only the changed word
// unaligns.
{
  console.log("\n[Case 20] 1:1 replace spanning a \\n keeps unchanged words aligned");
  const verse = {
    verseObjects: [
      zaln("H1", [w("on"), t("\n"), w("that")]),
      t(" "),
      zaln("H2", [w("day")]),
    ],
  };
  const r = smartReplaceVerse(verse, "on that day", /on that/g, 0, 7, "on this");
  assert(r.plainText === "on this day", `plainText is "on this day" (got ${JSON.stringify(r.plainText)})`);
  assert(r.preservedAlignment === true, "stays on the alignment-preserving path");
  const words = alignedWords(r.content);
  assert(words.find((x) => x.text === "on")?.strongs.includes("H1"), "unchanged 'on' keeps alignment");
  assert(words.find((x) => x.text === "day")?.strongs.includes("H2"), "'day' keeps alignment");
  assert(words.find((x) => x.text === "this")?.strongs.length === 0, "edited 'this' is unaligned");
}

// ─── Case 21: reconcile keeps trailing punctuation glued to its word ──────
// Regression for the ZEC 6:12 ULT prod corruption. When a word edit shifts the
// word count before a marker, reconcileMarkers re-lays ALL markers. It must
// drop each marker at the START of the next poetic line — AFTER the trailing
// punctuation that belongs to the preceding word — not wedge it before that
// 0-word punctuation text node (which rendered as `saying \q1 :`, `sprout \q1 ,`,
// `Yahweh \q1 .`). A trailing marker (introducing the next verse) stays at the
// very end, after the final period.
{
  console.log("\n[Case 21] Reconcile lands \\q markers after trailing punctuation, not before it");
  const q = (tag) => ({ type: "quote", tag });
  const verse = {
    verseObjects: [
      zaln("H1", [w("saying", "2", "2")]), t(":\n"), q("q1"),
      zaln("H2", [w("Behold")]), t(", "),
      zaln("H3", [w("sprout")]), t(",\n"), q("q1"),
      zaln("H4", [w("and", "2", "2")]), t(" "), zaln("H5", [w("Yahweh", "2", "2")]), t(".\n"),
      q("q1"), // trailing marker that introduces the next verse
    ],
  };
  const old = extractEditableText(verse); // "saying: \q1 Behold, sprout,\q1 and Yahweh.\q1"
  // Insert a word in the first poetic line — shifts the word count before every
  // marker, so markerSignature changes and reconcileMarkers runs.
  const r = smartEditVerse(verse, old, old.replace("\\q1 Behold", "\\q1 now Behold"));
  const vos = r.content.verseObjects;
  // For every \q1, the immediately preceding sibling must be the punctuation
  // text node — i.e. the marker did NOT jump ahead of it.
  const findText = (i) => {
    for (let j = i - 1; j >= 0; j--) {
      if (vos[j].type === "text") return vos[j].text;
      if (vos[j].type === "quote") continue;
      return null; // a milestone/word sits between — punctuation was displaced
    }
    return null;
  };
  let markerIdx = 0;
  vos.forEach((n, i) => {
    if (n.type !== "quote") return;
    markerIdx++;
    const prevText = findText(i);
    assert(
      prevText !== null && /[:,.]/.test(prevText),
      `\\q1 #${markerIdx} follows its trailing punctuation (prev text ${JSON.stringify(prevText)})`,
    );
  });
  // Alignment for every milestone survives the reconcile.
  const words = alignedWords(r.content);
  assert(words.find((x) => x.text === "Yahweh")?.strongs.includes("H5"), "'Yahweh' keeps alignment");
  assert(words.find((x) => x.text === "Behold")?.strongs.includes("H2"), "'Behold' keeps alignment");
}

// ─── Case 22: reconcile keeps a LEADING marker before opening punctuation ──
// Counterpart to Case 21 and the ZEC 13:7 ULT false-positive: an em-dash that
// OPENS the next poetic line (`companion” \q1 —the declaration`) must stay
// AFTER the marker. The closing quote that trails the previous word stays
// before it; the opening dash that leads the new line stays after it.
{
  console.log("\n[Case 22] Reconcile keeps opening punctuation (em-dash) after the marker");
  const q = (tag) => ({ type: "quote", tag });
  const verse = {
    verseObjects: [
      zaln("H1", [w("companion")]), t("”"), t("\n"), q("q1"),
      t("—"), zaln("H2", [w("the")]), t(" "), zaln("H3", [w("declaration")]),
    ],
  };
  const old = extractEditableText(verse); // "companion”\q1 —the declaration"
  // Insert a word before the marker to force a reconcile.
  const r = smartEditVerse(verse, old, old.replace("companion", "companion now"));
  const vos = r.content.verseObjects;
  const qIdx = vos.findIndex((n) => n.type === "quote");
  const dashIdx = vos.findIndex((n) => n.type === "text" && n.text.startsWith("—"));
  const theIdx = vos.findIndex((n) => n.type === "milestone" && n.children?.some((c) => c.text === "the"));
  assert(qIdx >= 0 && dashIdx > qIdx && dashIdx < theIdx, `em-dash stays AFTER the \\q1 and before "the" (q ${qIdx}, dash ${dashIdx}, the ${theIdx})`);
  // The closing quote stayed BEFORE the marker (glued to "companion").
  const quoteBeforeMarker = vos.slice(0, qIdx).some((n) => n.type === "text" && n.text.includes("”"));
  assert(quoteBeforeMarker, "closing quote stays before the marker");
}

// ─── Case 22b: an em-dash typed at the END of a line stays before the marker ──
// The reported prod bug (PRO 6:9-style poetry): the translator types `—` at the
// end of the `\q1` line, right after "city", then saves — and the em-dash jumps
// to the START of the next (`\q2`) line: `city \q2 —(and …`. Counterpart to Case
// 22: there the dash OPENED the next line and had to stay AFTER the marker; here
// the translator put it BEFORE the marker, so it must stay there. The fix honors
// the typed position rather than treating every em-dash as opening punctuation.
{
  console.log("\n[Case 22b] An em-dash typed at a line end stays before the marker");
  const q = (tag) => ({ type: "quote", tag });
  const verse = {
    verseObjects: [
      q("q1"),
      zaln("H1", [w("the")]), t(" "), zaln("H2", [w("city")]), t("\n"), q("q2"),
      t("("), zaln("H3", [w("and")]), t(" "), zaln("H4", [w("wisdom")]), t("),"),
    ],
  };
  const old = extractEditableText(verse); // "\q1 the city \q2 (and wisdom),"
  // Type an em-dash right after "city", before the \q2 marker token.
  const r = smartEditVerse(verse, old, old.replace("city", "city—"));
  const vos = r.content.verseObjects;
  const qIdx = vos.findIndex((n) => n.type === "quote" && n.tag === "q2");
  const dashBeforeMarker = vos.slice(0, qIdx).some((n) => n.type === "text" && n.text.includes("—"));
  const dashAfterMarker = vos.slice(qIdx + 1).some((n) => n.type === "text" && n.text.includes("—"));
  assert(dashBeforeMarker && !dashAfterMarker, `em-dash stays BEFORE the \\q2 (on the line it was typed), not after it (raw ${JSON.stringify(r.plainText)})`);
  // The opening paren that leads the next line stays AFTER the marker.
  const parenAfterMarker = vos.slice(qIdx + 1).some((n) => n.type === "text" && n.text.includes("("));
  assert(parenAfterMarker, "the opening paren stays after the marker (leads the next line)");
  // Alignment is untouched — pure punctuation edit.
  const words = alignedWords(r.content);
  assert(words.find((x) => x.text === "city")?.strongs.includes("H2"), "'city' keeps its alignment");
  assert(words.find((x) => x.text === "and")?.strongs.includes("H3"), "'and' keeps its alignment");
}

// ─── Case 23: opening quote parked on a marker node is surfaced & editable ──
// usfm-js attaches the leading punctuation after a marker (`\q2 “I am…`) to the
// MARKER node's own `text` (ISA 28:12 / 28:15, 151 such nodes in ISA UST alone).
// It used to be invisible in the editor and dropped on reconcile. extractEditableText
// must now surface it, and a far-away word edit must keep it (lifted to a text node).
{
  console.log("\n[Case 23] Quote parked on a \\q marker node is visible and survives edits");
  const qText = (tag, text) => ({ type: "quote", tag, text });
  const verse = {
    verseObjects: [
      zaln("H1", [w("earlier")]), t(",\n"),
      qText("q2", "“"), // ← opening quote on the marker node (usfm-js shape)
      zaln("H2", [w("I"), t(" "), w("am"), t(" "), w("offering")]), t(".”\n"),
    ],
  };
  const old = extractEditableText(verse);
  assert(old.includes("\\q2 “"), `editable baseline surfaces the opening quote (got ${JSON.stringify(old)})`);
  // Edit a far word; the hidden quote must survive, lifted to a text node after the marker.
  const r = smartEditVerse(verse, old, old.replace("earlier", "before"));
  const vos = r.content.verseObjects;
  const qi = vos.findIndex((n) => n.type === "quote");
  assert(typeof vos[qi].text !== "string", "marker node no longer carries text (lifted out)");
  assert(vos[qi + 1]?.type === "text" && vos[qi + 1].text.includes("“"), "the opening quote is now a text node right after the marker");
  assert(r.plainText.includes("“"), `the opening quote is not lost (got ${JSON.stringify(r.plainText)})`);
  // The quoted clause after the marker is untouched, so its alignment survives.
  assert(alignedWords(r.content).find((x) => x.text === "offering")?.strongs.includes("H2"), "the post-quote milestone keeps its alignment");
}

// ─── Case 24: typing an opening quote after a marker lands AFTER it ──────────
// The priority bug: adding `"` in front of the first word of a poetic line must
// not "pop" the quote in front of the \q marker.
{
  console.log("\n[Case 24] Typing a quote after a \\q marker keeps it after the marker");
  const q = (tag) => ({ type: "quote", tag });
  const verse = {
    verseObjects: [
      zaln("H1", [w("says")]), t(":\n"), q("q1"),
      zaln("H2", [w("Behold")]), t(", "), zaln("H3", [w("a"), t(" "), w("man")]), t(".\n"),
    ],
  };
  const old = extractEditableText(verse); // "says: \q1 Behold, a man."
  const r = smartEditVerse(verse, old, old.replace("\\q1 Behold", '\\q1 "Behold'));
  const vos = r.content.verseObjects;
  const qi = vos.findIndex((n) => n.type === "quote");
  const quoteBeforeMarker = vos.slice(0, qi).some((n) => n.type === "text" && n.text.includes('"'));
  assert(!quoteBeforeMarker, "the typed quote did NOT pop in front of the marker");
  assert(vos[qi + 1]?.type === "text" && vos[qi + 1].text.includes('"'), "the typed quote sits in a text node right after the marker");
  assert(alignedWords(r.content).find((x) => x.text === "Behold")?.strongs.includes("H2"), "'Behold' keeps its alignment");
}

// ─── Case 25: a space typed INSIDE an aligned word keeps the whole verse aligned ─
// The "felt bug": inserting a space (or any non-word char) mid-word used to
// partially overlap the \w leaf NESTED inside a \zaln milestone, which bailed
// to a whole-verse flat tokenize — every milestone in the verse vanished.
// Now the straddling leaf is split in place, so only the touched word's
// milestone splits and every OTHER milestone survives.
{
  console.log("\n[Case 25] Mid-word space keeps every other milestone aligned");
  const verse = {
    verseObjects: [
      zaln("H1", [w("alpha")]), t(" "),
      zaln("H2", [w("beta")]), t(" "),
      zaln("H3", [w("gamma")]),
    ],
  };
  const r = smartEditVerse(verse, "alpha beta gamma", "alpha be ta gamma");
  assert(r.plainText === "alpha be ta gamma", `plainText is "alpha be ta gamma" (got ${JSON.stringify(r.plainText)})`);
  assert(milestoneCount(r.content) >= 3, `no full unalign — at least the 3 source milestones survive (got ${milestoneCount(r.content)})`);
  const words = alignedWords(r.content);
  assert(words.find((x) => x.text === "alpha")?.strongs.includes("H1"), "untouched 'alpha' keeps alignment");
  assert(words.find((x) => x.text === "gamma")?.strongs.includes("H3"), "untouched 'gamma' keeps alignment");
  // The split fragments stay inside the original milestone (still aligned).
  assert(words.find((x) => x.text === "be")?.strongs.includes("H2"), "split 'be' fragment stays aligned to H2");
  assert(words.find((x) => x.text === "ta")?.strongs.includes("H2"), "split 'ta' fragment stays aligned to H2");
}

// ─── Case 26: a bracket typed inside an aligned word keeps the verse aligned ─
{
  console.log("\n[Case 26] Mid-word bracket keeps every other milestone aligned");
  const verse = {
    verseObjects: [
      zaln("H1", [w("alpha")]), t(" "),
      zaln("H2", [w("beta")]), t(" "),
      zaln("H3", [w("gamma")]),
    ],
  };
  const r = smartEditVerse(verse, "alpha beta gamma", "alpha be{ta gamma");
  assert(r.plainText === "alpha be{ta gamma", `the bracket survives (got ${JSON.stringify(r.plainText)})`);
  const words = alignedWords(r.content);
  assert(words.find((x) => x.text === "alpha")?.strongs.includes("H1"), "untouched 'alpha' keeps alignment");
  assert(words.find((x) => x.text === "gamma")?.strongs.includes("H3"), "untouched 'gamma' keeps alignment");
  // The inserted "{" is a bare (unaligned) text/token between the fragments.
  assert(milestoneCount(r.content) >= 3, `no full unalign (got ${milestoneCount(r.content)})`);
}

// ─── Case 27: mid-word edit inside a COMPOUND (nested) milestone preserves it ─
// The straddling-leaf split must recurse through nested \zaln-s so a mid-word
// edit inside the inner phrase doesn't collapse the outer alignment either.
{
  console.log("\n[Case 27] Mid-word edit inside nested \\zaln-s keeps both ancestors");
  const r = smartEditVerse(makeNested(), "on that day.", "on th at day.");
  assert(r.plainText === "on th at day.", `plainText is "on th at day." (got ${JSON.stringify(r.plainText)})`);
  const words = alignedWords(r.content);
  assert(words.find((x) => x.text === "on")?.strongs.join() === "H1,H2", "'on' keeps BOTH nested ancestors");
  assert(words.find((x) => x.text === "day")?.strongs.join() === "H1,H2", "'day' keeps BOTH nested ancestors");
  // Split fragments of "that" keep both ancestors too (not flattened to bare).
  assert(words.find((x) => x.text === "th")?.strongs.join() === "H1,H2", "split 'th' keeps both nested ancestors");
  assert(words.find((x) => x.text === "at")?.strongs.join() === "H1,H2", "split 'at' keeps both nested ancestors");
}

// ─── Case 28: inserting a word BEFORE an aligned word keeps the neighbour ─────
// The dominant collateral-unalign bug: inserting "truly" before "the" diffs
// (because both start with "t") as a mid-"the" straddle; snap then absorbed the
// untouched "the" and re-tokenized it UNALIGNED. canonicalizePureInsertion
// slides the insertion onto the word boundary first, so only the new word is
// unaligned and every existing word keeps its alignment.
{
  console.log("\n[Case 28] Inserting a word before an aligned neighbour keeps the neighbour aligned");
  const verse = {
    verseObjects: [
      zaln("H1", [w("In")]), t(" "),
      zaln("H2", [w("the")]), t(" "),
      zaln("H3", [w("day")]),
    ],
  };
  const r = smartEditVerse(verse, "In the day", "In truly the day");
  assert(r.plainText === "In truly the day", `plainText is "In truly the day" (got ${JSON.stringify(r.plainText)})`);
  const words = alignedWords(r.content);
  assert(words.find((x) => x.text === "In")?.strongs.includes("H1"), "'In' keeps alignment");
  assert(words.find((x) => x.text === "the")?.strongs.includes("H2"), "untouched 'the' keeps alignment (was the bug)");
  assert(words.find((x) => x.text === "day")?.strongs.includes("H3"), "'day' keeps alignment");
  assert(words.find((x) => x.text === "truly")?.strongs.length === 0, "inserted 'truly' is unaligned");
}

// ─── Case 29: one→two word edit ("angry" → "also angry") keeps "angry" ─────────
// Same family via the 1→2 word path: the minimal diff aliases on the shared
// leading "a"; without canonicalization "angry" unaligned even though only
// "also" was added in front of it.
{
  console.log("\n[Case 29] Adding a word in front of an aligned word keeps that word aligned");
  const verse = {
    verseObjects: [zaln("H1", [w("was")]), t(" "), zaln("H2", [w("angry")])],
  };
  const r = smartEditVerse(verse, "was angry", "was also angry");
  assert(r.plainText === "was also angry", `plainText is "was also angry" (got ${JSON.stringify(r.plainText)})`);
  const words = alignedWords(r.content);
  assert(words.find((x) => x.text === "was")?.strongs.includes("H1"), "'was' keeps alignment");
  assert(words.find((x) => x.text === "angry")?.strongs.includes("H2"), "untouched 'angry' keeps alignment (was the bug)");
  assert(words.find((x) => x.text === "also")?.strongs.length === 0, "inserted 'also' is unaligned");
}

// ─── Case 30: canonicalization must NOT break a genuine word-extension ─────────
// Guard: "Th" typed before "is" still snaps to one word "This" (no aliased
// non-straddling position exists), and a digit against a number still extends.
{
  console.log("\n[Case 30] Genuine word-extensions still snap (canonicalization is a no-op for them)");
  const r1 = smartEditVerse({ verseObjects: [zaln("H1", [w("is")])] }, "is", "This");
  const w1 = alignedWords(r1.content).map((x) => x.text);
  assert(r1.plainText === "This" && w1.length === 1 && w1[0] === "This", `"Th"+"is" → one "This" (got ${JSON.stringify(w1)})`);
  const r2 = smartEditVerse({ verseObjects: [zaln("H1", [w("weighs")]), t(" "), zaln("H2", [w("0")])] }, "weighs 0", "weighs 30");
  const w2 = alignedWords(r2.content).map((x) => x.text);
  assert(w2.includes("30") && !w2.includes("3"), `digit extends "0"→"30" as one token (got ${JSON.stringify(w2)})`);
}

// ─── Case 31: brackets around an aligned phrase keep every word aligned ───────
// Perry's MIC 5:14 report: wrapping an already-aligned phrase in `{...}` must
// NOT unalign it. The bracket chars change the punctuation skeleton, so the
// preserve path bails; the relayout keeps every \w (and its milestone) and just
// drops the new brackets in as text. Here the whole phrase is ONE milestone
// (the 5:14 shape), brackets land mid-phrase.
{
  console.log("\n[Case 31] Brackets around an aligned phrase (single milestone) keep alignment");
  const verse = {
    verseObjects: [
      zaln("H1", [w("remove"), t(" "), w("the"), t(" "), w("poles"), t(" "), w("worship"), t(" "), w("goddess"), t(" "), w("Asherah")]),
    ],
  };
  const r = smartEditVerse(verse, "remove the poles worship goddess Asherah", "remove the {poles worship goddess} Asherah");
  assert(r.plainText === "remove the {poles worship goddess} Asherah", `brackets survive (got ${JSON.stringify(r.plainText)})`);
  assert(r.preservedAlignment === true, "preservedAlignment stays true");
  const words = alignedWords(r.content);
  assert(words.length === 6 && words.every((x) => x.strongs.includes("H1")), `all 6 words stay aligned to H1 (got ${JSON.stringify(words.map((x) => [x.text, x.strongs]))})`);
}

// ─── Case 32: brackets spanning MULTIPLE milestones keep each word aligned ─────
// MIC 5:5 `{the army of} Assyria`: the bracketed words live in separate
// milestones. The relayout must keep each milestone and splice the brackets at
// the range edges (here `{` before "the", `}` after "of").
{
  console.log("\n[Case 32] Brackets spanning several milestones keep every milestone aligned");
  const verse = {
    verseObjects: [
      zaln("H1", [w("the")]), t(" "), zaln("H2", [w("army")]), t(" "), zaln("H3", [w("of")]), t(" "), zaln("H4", [w("Assyria")]),
    ],
  };
  const r = smartEditVerse(verse, "the army of Assyria", "{the army of} Assyria");
  assert(r.plainText === "{the army of} Assyria", `brackets survive (got ${JSON.stringify(r.plainText)})`);
  assert(r.preservedAlignment === true, "preservedAlignment stays true");
  assert(milestoneCount(r.content) === 4, `all 4 milestones survive (got ${milestoneCount(r.content)})`);
  const words = alignedWords(r.content);
  assert(words.find((x) => x.text === "the")?.strongs.includes("H1"), "'the' keeps alignment");
  assert(words.find((x) => x.text === "of")?.strongs.includes("H3"), "'of' keeps alignment");
  assert(words.find((x) => x.text === "Assyria")?.strongs.includes("H4"), "'Assyria' keeps alignment");
}

// ─── Case 33: wrapping a single aligned word in parentheses keeps it aligned ───
{
  console.log("\n[Case 33] Parenthesising one aligned word keeps it aligned");
  const verse = {
    verseObjects: [zaln("H1", [w("see")]), t(" "), zaln("H2", [w("now")]), t(" "), zaln("H3", [w("this")])],
  };
  const r = smartEditVerse(verse, "see now this", "see (now) this");
  assert(r.plainText === "see (now) this", `parens survive (got ${JSON.stringify(r.plainText)})`);
  const words = alignedWords(r.content);
  assert(words.find((x) => x.text === "now")?.strongs.includes("H2"), "'now' keeps alignment (parens are boundary text)");
  assert(words.find((x) => x.text === "see")?.strongs.includes("H1") && words.find((x) => x.text === "this")?.strongs.includes("H3"), "flanking words keep alignment");
}

// ─── Case 34: moving a period across a \q line break is no longer a no-op ──────
// MIC 5:12 "refuses to move the period": the trailing period sat AFTER the \q1
// line break (`among you \q1 .`), so the period dangled on the next line. Moving
// it onto "you" used to no-op — markerSignature counted only words before the
// marker, which is unchanged by reordering a (word-less) period around it. The
// signature now includes the trailing punctuation, so reconcileMarkers runs and
// re-lays the \q1 after the period. Alignment is untouched.
{
  console.log("\n[Case 34] Moving a period across a \\q marker takes effect and keeps alignment");
  const q = (tag) => ({ type: "quote", tag });
  const verse = {
    verseObjects: [zaln("H1", [w("among"), t(" "), w("you")]), q("q1"), t(".")],
  };
  const old = extractEditableText(verse); // period after the \q1
  const newPlain = old.replace("you" + "\\q1" + " .", "you. " + "\\q1");
  assert(newPlain !== old, `mutation produced a change (old ${JSON.stringify(old)})`);
  const r = smartEditVerse(verse, old, newPlain);
  assert(JSON.stringify(r.content) !== JSON.stringify(verse), "the edit actually changes the content (no longer a no-op)");
  const vos = r.content.verseObjects;
  const qi = vos.findIndex((n) => n.type === "quote" && n.tag === "q1");
  assert(qi >= 0, "the \\q1 marker is still present");
  const periodBefore = vos.slice(0, qi).some((n) => n.type === "text" && n.text.includes("."));
  assert(periodBefore, "the period now sits BEFORE the \\q1 (on the same line as 'you')");
  const words = alignedWords(r.content);
  assert(words.find((x) => x.text === "you")?.strongs.includes("H1") && words.find((x) => x.text === "among")?.strongs.includes("H1"), "alignment survives the period move");
}

// ─── Case 35: insert a word AND add brackets in ONE save (MIC 5:14, the report) ─
// "Fix the whole verse at once": the translator inserts "that" AND wraps the
// phrase in { } in a single edit. The 7 survivors keep their milestone; only
// the new "that" is bare; brackets are text. (Word count changed, so this hits
// the new smartRebuildRange tier, not the equal-count relayout.)
{
  console.log("\n[Case 35] Insert a word + brackets in one save keeps the survivors aligned");
  const verse = {
    verseObjects: [
      zaln("Hthe", [w("the", "1", "2")]), t(" "),
      zaln("Hphr", [w("poles"), t(" "), w("you"), t(" "), w("use"), t(" "), w("to"), t(" "), w("worship"), t(" "), w("the", "2", "2"), t(" "), w("goddess")]), t(" "),
      zaln("Hash", [w("Asherah")]),
    ],
  };
  const old = extractEditableText(verse);
  const r = smartEditVerse(verse, old, "the {poles that you use to worship the goddess} Asherah");
  assert(r.plainText === "the {poles that you use to worship the goddess} Asherah", `plainText exact (got ${JSON.stringify(r.plainText)})`);
  assert(r.preservedAlignment === true, "preservedAlignment is true");
  const words = alignedWords(r.content);
  for (const wd of ["poles", "you", "use", "to", "worship", "goddess"]) assert(words.find((x) => x.text === wd)?.strongs.includes("Hphr"), `'${wd}' keeps Hphr alignment`);
  assert(words.find((x) => x.text === "that")?.strongs.length === 0, "inserted 'that' is unaligned");
  assert(words.find((x) => x.text === "Asherah")?.strongs.includes("Hash"), "'Asherah' keeps alignment");
}

// ─── Case 36: insert a word spanning SEPARATE milestones + brackets ────────────
{
  console.log("\n[Case 36] Insert across separate milestones keeps each milestone aligned");
  const verse = {
    verseObjects: [zaln("H1", [w("the")]), t(" "), zaln("H2", [w("army")]), t(" "), zaln("H3", [w("of")]), t(" "), zaln("H4", [w("Assyria")])],
  };
  const r = smartEditVerse(verse, "the army of Assyria", "{the great army of} Assyria");
  assert(r.plainText === "{the great army of} Assyria", `plainText exact (got ${JSON.stringify(r.plainText)})`);
  const words = alignedWords(r.content);
  assert(words.find((x) => x.text === "the")?.strongs.includes("H1"), "'the' keeps H1");
  assert(words.find((x) => x.text === "army")?.strongs.includes("H2"), "'army' keeps H2");
  assert(words.find((x) => x.text === "of")?.strongs.includes("H3"), "'of' keeps H3");
  assert(words.find((x) => x.text === "great")?.strongs.length === 0, "inserted 'great' is unaligned");
}

// ─── Case 37: insert + bracket inside a NESTED compound milestone ──────────────
// Generalizes Case 27 to a changed word count: on/that/day must keep BOTH
// nested ancestors; the inserted "very" is bare; brackets are text.
{
  console.log("\n[Case 37] Insert + bracket inside nested \\zaln-s keeps both ancestors");
  const r = smartEditVerse(makeNested(), "on that day.", "on that {very} day.");
  assert(r.plainText === "on that {very} day.", `plainText exact (got ${JSON.stringify(r.plainText)})`);
  const words = alignedWords(r.content);
  assert(words.find((x) => x.text === "on")?.strongs.join() === "H1,H2", "'on' keeps BOTH nested ancestors");
  assert(words.find((x) => x.text === "day")?.strongs.join() === "H1,H2", "'day' keeps BOTH nested ancestors");
  assert(words.find((x) => x.text === "that")?.strongs.join() === "H1,H2", "'that' keeps BOTH nested ancestors");
  assert(words.find((x) => x.text === "very")?.strongs.length === 0, "inserted 'very' is unaligned");
}

// ─── Case 38: duplicate-word correctness (LCS, not greedy) ─────────────────────
// A second "the" elsewhere must not be transplanted onto; insert maps cleanly.
{
  console.log("\n[Case 38] Duplicate words: each survivor keeps its OWN milestone; new word bare");
  const verse = {
    verseObjects: [zaln("H1", [w("the", "1", "2")]), t(" "), zaln("H2", [w("king")]), t(" "), zaln("H3", [w("of")]), t(" "), zaln("H4", [w("the", "2", "2")]), t(" "), zaln("H5", [w("land")])],
  };
  const r = smartEditVerse(verse, "the king of the land", "the {good king} of the land");
  assert(r.plainText === "the {good king} of the land", `plainText exact (got ${JSON.stringify(r.plainText)})`);
  const words = alignedWords(r.content);
  assert(words.filter((x) => x.text === "the")[0]?.strongs.includes("H1"), "first 'the' keeps H1");
  assert(words.filter((x) => x.text === "the")[1]?.strongs.includes("H4"), "second 'the' keeps H4 (not transplanted)");
  assert(words.find((x) => x.text === "king")?.strongs.includes("H2"), "'king' keeps H2");
  assert(words.find((x) => x.text === "good")?.strongs.length === 0, "inserted 'good' is unaligned");
}

// ─── Case 39: delete a word + brackets; no empty milestone left behind ─────────
{
  console.log("\n[Case 39] Delete a word + brackets shrinks the milestone, prunes empties");
  const verse = {
    verseObjects: [zaln("H1", [w("poles"), t(" "), w("you"), t(" "), w("use")]), t(" "), zaln("H2", [w("often")])],
  };
  const r = smartEditVerse(verse, "poles you use often", "{poles use} often");
  assert(r.plainText === "{poles use} often", `plainText exact (got ${JSON.stringify(r.plainText)})`);
  const words = alignedWords(r.content);
  assert(!words.some((x) => x.text === "you"), "'you' was deleted");
  assert(words.find((x) => x.text === "poles")?.strongs.includes("H1"), "'poles' keeps H1");
  assert(words.find((x) => x.text === "use")?.strongs.includes("H1"), "'use' keeps H1");
  // no zaln node with zero \w descendants
  const deadMilestone = (nodes) => nodes.some((n) => {
    if (!n || typeof n !== "object") return false;
    if (n.tag === "zaln") { const hasW = JSON.stringify(n).includes('"tag":"w"'); if (!hasW) return true; }
    return Array.isArray(n.children) ? deadMilestone(n.children) : false;
  });
  assert(!deadMilestone(r.content.verseObjects), "no empty \\zaln milestone survives the deletion");
}

// ─── Case 40: split possessive (Yahweh’s / Asherahs) stays aligned ─────────────
// WORD_RUN_RE binds these into one token though the tree stores them as separate
// \w leaves (connector-split or adjacent across a milestone boundary). The word
// UNIT logic must keep them aligned when a sibling word is inserted + bracketed.
{
  console.log("\n[Case 40] Split possessive words stay aligned through a combined edit");
  // connector-split: "Yahweh’s" = \w + ’ + \w in one milestone
  const v1 = { verseObjects: [zaln("H1", [w("Yahweh"), t("’"), w("s")]), t(" "), zaln("H2", [w("people")])] };
  const r1 = smartEditVerse(v1, "Yahweh’s people", "Yahweh’s {chosen people}");
  assert(r1.plainText === "Yahweh’s {chosen people}", `plainText exact (got ${JSON.stringify(r1.plainText)})`);
  const w1 = alignedWords(r1.content);
  assert(w1.find((x) => x.text === "Yahweh")?.strongs.includes("H1") && w1.find((x) => x.text === "s")?.strongs.includes("H1"), "'Yahweh’s' (both leaves) keeps H1");
  assert(w1.find((x) => x.text === "people")?.strongs.includes("H2"), "'people' keeps H2");
  assert(w1.find((x) => x.text === "chosen")?.strongs.length === 0, "inserted 'chosen' is unaligned");
  // adjacent across a milestone boundary: "Asherahs" = \w "Asherah" + \w "s"
  const v2 = { verseObjects: [zaln("H1", [w("your")]), t(" "), zaln("H2", [w("Asherah")]), zaln("H3", [w("s")]), t(" "), zaln("H4", [w("poles")])] };
  const r2 = smartEditVerse(v2, "your Asherahs poles", "your {tall Asherahs} poles");
  assert(r2.plainText === "your {tall Asherahs} poles", `plainText exact (got ${JSON.stringify(r2.plainText)})`);
  const w2 = alignedWords(r2.content);
  assert(w2.find((x) => x.text === "Asherah")?.strongs.includes("H2") && w2.find((x) => x.text === "s")?.strongs.includes("H3"), "'Asherahs' (both milestones) stays aligned");
  assert(w2.find((x) => x.text === "tall")?.strongs.length === 0, "inserted 'tall' is unaligned");
}

// ─── Case 41: combined edit never LOSES text (self-check safety net) ───────────
// A gnarly one-shot insert+replace+delete+brackets must round-trip the typed
// text exactly — if smartRebuildRange can't, it falls back, never corrupts.
{
  console.log("\n[Case 41] Gnarly combined edit preserves text exactly (no loss)");
  const verse = {
    verseObjects: [zaln("H1", [w("alpha")]), t(" "), zaln("H2", [w("beta")]), t(" "), zaln("H3", [w("gamma")]), t(" "), zaln("H4", [w("delta")])],
  };
  // insert "X" before beta, replace gamma→GG, delete delta, wrap in brackets.
  const r = smartEditVerse(verse, "alpha beta gamma delta", "{alpha X beta GG}");
  assert(r.plainText === "{alpha X beta GG}", `text round-trips exactly (got ${JSON.stringify(r.plainText)})`);
  const words = alignedWords(r.content);
  assert(words.find((x) => x.text === "alpha")?.strongs.includes("H1"), "'alpha' keeps H1");
  assert(words.find((x) => x.text === "beta")?.strongs.includes("H2"), "'beta' keeps H2");
  assert(words.find((x) => x.text === "GG")?.strongs.length === 0, "replaced 'GG' is unaligned");
  assert(!words.some((x) => x.text === "delta"), "'delta' was deleted");
}

// Reusable: assert no \zaln milestone is left without a \w descendant.
function noEmptyMilestone(content) {
  const hasWord = (arr) => arr.some((n) => n && typeof n === "object" && ((n.type === "word" && n.tag === "w") || (Array.isArray(n.children) && hasWord(n.children))));
  const walk = (ns) => {
    for (const n of ns ?? []) {
      if (!n || typeof n !== "object") continue;
      if (n.tag === "zaln" && Array.isArray(n.children) && !hasWord(n.children)) return false;
      if (Array.isArray(n.children) && !walk(n.children)) return false;
    }
    return true;
  };
  return walk(content.verseObjects);
}

// ─── Case 42: deleting a word that shares a boundary letter doesn't shatter a neighbour ─
// "conceived again and" → delete "again": the minimal diff aliases on the shared
// 'a' of "again"/"and" and (pre-fix) split the untouched "and" into "a"+"nd"
// with "a" falsely aligned to "again"'s Hebrew. canonicalizePureDeletion slides
// the deletion to the whole-word boundary so "and" survives intact.
{
  console.log("\n[Case 42] Deleting a word doesn't split a boundary-sharing neighbour");
  const verse = {
    verseObjects: [zaln("H1", [w("conceived")]), t(" "), zaln("H2", [w("again")]), t(" "), zaln("H3", [w("and")])],
  };
  const r = smartEditVerse(verse, "conceived again and", "conceived and");
  assert(r.plainText === "conceived and", `plainText exact (got ${JSON.stringify(r.plainText)})`);
  const words = alignedWords(r.content);
  assert(!words.some((x) => x.text === "a" || x.text === "nd"), "no 'a'/'nd' fragments — 'and' stayed whole");
  assert(words.find((x) => x.text === "and")?.strongs.includes("H3"), "'and' keeps its OWN alignment (not 'again's H2)");
  assert(words.find((x) => x.text === "conceived")?.strongs.includes("H1"), "'conceived' keeps alignment");
  assert(!words.some((x) => x.text === "again"), "'again' was deleted");
  assert(noEmptyMilestone(r.content), "no empty \\zaln left by the deletion");
}

// ─── Case 43: replacing the only word of a word+punctuation milestone prunes the husk ─
// The ZEC 1:1 shape: a milestone wraps [w "saying", text ","]. Replacing "saying"
// lifts it out, leaving the milestone wrapping only ",". That wordless \zaln must
// be pruned (else usfm-js serializes a dangling \zaln-s…\*,\zaln-e\*).
{
  console.log("\n[Case 43] Replacing a milestone's only word prunes the wordless husk");
  const verse = {
    verseObjects: [zaln("H1", [w("good")]), t(" "), zaln("H2", [w("saying"), t(",")])],
  };
  const r = smartEditVerse(verse, "good saying,", "good speaking,");
  assert(r.plainText === "good speaking,", `plainText exact (got ${JSON.stringify(r.plainText)})`);
  const words = alignedWords(r.content);
  assert(words.find((x) => x.text === "good")?.strongs.includes("H1"), "'good' keeps alignment");
  assert(words.find((x) => x.text === "speaking")?.strongs.length === 0, "edited 'speaking' is unaligned");
  assert(noEmptyMilestone(r.content), "no wordless \\zaln husk around the trailing comma");
  assert(r.plainText.includes(","), "the trailing comma survives");
}

// ─── Cases 44-47: \qs (Selah) character wrapper — content, not a line marker ─
// usfm-js parses `\qs Selah\qs*` as a `type:"quote"` wrapper (so isInFlowMarker
// matches it) carrying an aligned \zaln milestone around \w "Selah", plus a
// trailing newline text node, and `endTag:"qs*"`. It holds verse CONTENT, not a
// line break — the real HAB 3:3/3:9/3:13 ULT shape. Build the fixture to match.
const qsWrap = (selahStrong = "H5542") => ({
  tag: "qs",
  type: "quote",
  nextChar: "\n",
  endTag: "qs*",
  children: [zaln(selahStrong, [w("Selah")]), t("\n")],
});

// ─── Case 44: editing ELSEWHERE in a \qs verse keeps "Selah" + its alignment ─
// The bug: extractEditableText emitted a literal "\qs" token and didn't surface
// the wrapped word, so the diff baseline lacked "Selah". An edit far from the
// Selah (comma→semicolon) then dropped the whole \qs wrapper.
{
  console.log("\n[Case 44] Edit elsewhere in a \\qs verse preserves Selah + alignment");
  const verse = {
    verseObjects: [zaln("H1", [w("Paran")]), t(", "), qsWrap(), zaln("H2", [w("His")])],
  };
  const baseline = extractEditableText(verse);
  assert(baseline.includes("Selah"), `baseline surfaces "Selah" (got ${JSON.stringify(baseline)})`);
  assert(!baseline.includes("\\qs"), "baseline has no literal \\qs token");
  const r = smartEditVerse(verse, baseline, baseline.replace(", ", "; "));
  const words = alignedWords(r.content);
  const selah = words.find((x) => x.text === "Selah");
  assert(!!selah, "'Selah' survives an edit elsewhere in the verse");
  assert(selah && selah.strongs.includes("H5542"), "'Selah' keeps its \\zaln alignment");
  assert(words.find((x) => x.text === "Paran")?.strongs.includes("H1"), "'Paran' stays aligned");
  assert(words.find((x) => x.text === "His")?.strongs.includes("H2"), "'His' stays aligned");
}

// ─── Case 45: a pure-marker edit in a \qs verse doesn't drop the \qs wrapper ─
// reconcileMarkers filtered out isInFlowMarker nodes; \qs is type:"quote" so it
// was dropped along with Selah. The wrapper must be kept as a content node.
{
  console.log("\n[Case 45] Marker edit in a \\qs verse keeps the \\qs wrapper");
  const verse = {
    verseObjects: [zaln("H1", [w("Paran")]), t(". "), qsWrap(), { type: "quote", tag: "q1" }, zaln("H2", [w("His")])],
  };
  const baseline = extractEditableText(verse);
  const r = smartEditVerse(verse, baseline, baseline.replace(" \\q1", "")); // delete the \q1 line marker
  const words = alignedWords(r.content);
  const selah = words.find((x) => x.text === "Selah");
  assert(!!selah, "'Selah' survives the marker edit");
  assert(selah && selah.strongs.includes("H5542"), "'Selah' keeps its \\zaln alignment");
  assert(words.find((x) => x.text === "His")?.strongs.includes("H2"), "'His' stays aligned");
}

// ─── Case 46: deleting "Selah" near \qs degrades gracefully (no whole-verse unalign) ─
{
  console.log("\n[Case 46] Deleting Selah only unaligns Selah, not the whole verse");
  const verse = {
    verseObjects: [zaln("H1", [w("Paran")]), t(". "), qsWrap(), zaln("H2", [w("His")])],
  };
  const baseline = extractEditableText(verse);
  const r = smartEditVerse(verse, baseline, baseline.replace("Selah ", ""));
  const words = alignedWords(r.content);
  assert(!words.some((x) => x.text === "Selah"), "'Selah' was deleted");
  assert(words.find((x) => x.text === "Paran")?.strongs.includes("H1"), "'Paran' stays aligned");
  assert(words.find((x) => x.text === "His")?.strongs.includes("H2"), "'His' stays aligned (no whole-verse unalign)");
  assert(noEmptyMilestone(r.content), "no wordless \\zaln husk left behind");
}

// ─── Case 47: unclosed legacy \qs (endTag:"") is still treated as content ─
// Older gatewayEdit emitted the wrapper without its close → `{tag:"qs",
// endTag:""}`. isCharacterWrapper matches the known tag defensively, so the
// wrapped word still surfaces and survives an edit elsewhere.
{
  console.log("\n[Case 47] Unclosed legacy \\qs (endTag:'') still surfaces its content");
  const verse = {
    verseObjects: [
      zaln("H1", [w("Paran")]),
      t(", "),
      { tag: "qs", type: "quote", endTag: "", children: [zaln("H5542", [w("Selah")]), t("\n")] },
      zaln("H2", [w("His")]),
    ],
  };
  const baseline = extractEditableText(verse);
  assert(baseline.includes("Selah"), `unclosed \\qs surfaces "Selah" (got ${JSON.stringify(baseline)})`);
  const r = smartEditVerse(verse, baseline, baseline.replace(", ", "; "));
  const selah = alignedWords(r.content).find((x) => x.text === "Selah");
  assert(!!selah, "'Selah' survives the edit");
  assert(selah && selah.strongs.includes("H5542"), "'Selah' keeps its alignment");
}

// Transplant detector: for the ORIGINAL verse, record the set of milestone
// strongs each aligned surface text ever sat under. A result \w is a TRANSPLANT
// iff its innermost milestone strong was never held by ANY aligned instance of
// that surface text originally — i.e. a fragment of one word is now rendered
// aligned to Hebrew it never belonged to. (The instance-LCS check is unreliable
// for duplicate words; this \zaln-tree check is the ground truth.)
function transplantStrongsBySurface(content) {
  const map = new Map();
  const walk = (nodes, strongs) => {
    for (const n of nodes ?? []) {
      if (!n || typeof n !== "object") continue;
      if (n.type === "word" && n.tag === "w" && strongs.length > 0) {
        const set = map.get(n.text) ?? new Set();
        for (const s of strongs) set.add(s);
        map.set(n.text, set);
      }
      if (Array.isArray(n.children)) walk(n.children, n.tag === "zaln" && n.strong ? [...strongs, n.strong] : strongs);
    }
  };
  walk(content.verseObjects, []);
  return map;
}
function transplants(origContent, resultContent) {
  const orig = transplantStrongsBySurface(origContent);
  const out = [];
  for (const wd of alignedWords(resultContent)) {
    if (wd.strongs.length === 0) continue;
    const innermost = wd.strongs[wd.strongs.length - 1];
    const set = orig.get(wd.text);
    if (!set || !set.has(innermost)) out.push({ text: wd.text, strong: innermost });
  }
  return out;
}

// ─── Case 48: swapping two boundary-sharing words never transplants Hebrew ─────
// HOS 7:3 UST shape: swap 'their'/'the' (they share the prefix "the"). The
// minimal diff cut mid-"their", so localizedRewriteVerse split that milestone and
// left "the" inside 'their'/'king's Hebrew (the article showing the Hebrew for
// "king"). snapReplacementToWordBoundaries widens the mid-word replacement to
// whole words so the reordered words go BARE — never onto foreign Hebrew.
{
  console.log("\n[Case 48] Swapping two boundary-sharing words: no Hebrew transplant");
  const verse = {
    verseObjects: [
      zaln("Htheir", [w("their")]), t(" "),
      zaln("Hking", [w("king")]), t(" "),
      zaln("Hthe", [w("the")]), t(" "),
      zaln("Hpeople", [w("people")]),
    ],
  };
  const r = smartEditVerse(verse, "their king the people", "the king their people");
  assert(r.plainText === "the king their people", `plainText exact (got ${JSON.stringify(r.plainText)})`);
  const tp = transplants(verse, r.content);
  assert(tp.length === 0, `no \\w aligned to foreign Hebrew (got ${JSON.stringify(tp)})`);
  const words = alignedWords(r.content);
  // The unmoved 'people' keeps its own alignment; reordered 'the'/'their' go bare.
  assert(words.find((x) => x.text === "people")?.strongs.includes("Hpeople"), "unmoved 'people' keeps alignment");
  assert(!words.some((x) => x.text === "the" && x.strongs.includes("Htheir")), "'the' is NOT transplanted onto 'their's Hebrew");
}

// ─── Case 49: affix-overlap swap (net/dragnet) never transplants Hebrew ────────
// HAB 1:16 ULT shape: 'net' is a suffix of 'dragnet'. Swapping them diffs across
// the shared "net", so the trailing fragment 'net' used to survive inside
// 'dragnet's milestone (l:H4365a). Whole-word snapping drops both milestones.
{
  console.log("\n[Case 49] Affix-overlap swap (net/dragnet): no Hebrew transplant");
  const verse = {
    verseObjects: [
      zaln("Hnet", [w("net")]), t(" "),
      zaln("Hand", [w("and")]), t(" "),
      zaln("Hdragnet", [w("dragnet")]),
    ],
  };
  const r = smartEditVerse(verse, "net and dragnet", "dragnet and net");
  assert(r.plainText === "dragnet and net", `plainText exact (got ${JSON.stringify(r.plainText)})`);
  const tp = transplants(verse, r.content);
  assert(tp.length === 0, `no \\w aligned to foreign Hebrew (got ${JSON.stringify(tp)})`);
  assert(!alignedWords(r.content).some((x) => x.text === "net" && x.strongs.includes("Hdragnet")), "'net' is NOT transplanted onto 'dragnet's Hebrew");
}

// ─── Case 50: single-word mid-word edits still keep their OWN alignment ────────
// Guard that the swap snap is scoped to MULTI-word replacements: a Case-5 / Case-27
// style single-word edit must still keep its fragments aligned to that word's own
// Hebrew (no over-eager widening that unaligns a legitimate in-word edit).
{
  console.log("\n[Case 50] Single-word mid-word edits keep their own alignment (snap is a no-op)");
  // Case-27 shape: "that" → "th at" inside nested \zaln-s — the split fragments
  // are NEW surface texts, so they legitimately inherit "that"'s OWN Hebrew (H1,H2).
  // This is the protected case the swap snap must NOT break: a single-word in-word
  // edit keeps its own alignment rather than going bare.
  const r1 = smartEditVerse(makeNested(), "on that day.", "on th at day.");
  const w1 = alignedWords(r1.content);
  assert(w1.find((x) => x.text === "th")?.strongs.join() === "H1,H2", "split 'th' keeps its OWN nested ancestors (not foreign)");
  assert(w1.find((x) => x.text === "at")?.strongs.join() === "H1,H2", "split 'at' keeps its OWN nested ancestors (not foreign)");
  assert(w1.find((x) => x.text === "on")?.strongs.join() === "H1,H2", "unmoved 'on' keeps both ancestors");
  // Case-5 shape: single-word replace "that" → "this" — edited word lifts, 'day' stays.
  const flat = { verseObjects: [zaln("H2", [w("on"), t(" "), w("that"), t(" "), w("day")]), t(".")] };
  const r2 = smartEditVerse(flat, "on that day.", "on this day.");
  const tp2 = transplants(flat, r2.content);
  assert(tp2.length === 0, `single-word replace makes no transplant (got ${JSON.stringify(tp2)})`);
  assert(alignedWords(r2.content).find((x) => x.text === "day")?.strongs.includes("H2"), "unchanged 'day' keeps alignment");
}

// ─── Case 51: insert a bare word before a marker, next to a boundary- ─────
// sharing milestone word — the neighbour must NOT be corrupted (HAB 1:12/3:1).
{
  console.log("\n[Case 51] Insert bare word before a marker: neighbour word not corrupted");
  // Shape mirrors HAB 1:12 UST: a leading milestone whose text carries a `\n`
  // (so raw whitespace width diverges from the normalized editable baseline),
  // then "...times. \q2 You...". The earlier `\n` is what shifted the raw
  // offset and split "times" into "time"+"s" onto the inserted word.
  const q2 = { type: "quote", tag: "q2" };
  const verse = {
    verseObjects: [
      zaln("H1", [t("\n"), w("from")]),
      t(" "),
      zaln("H6924a", [w("times")]),
      t(". "),
      q2,
      t(" "),
      zaln("H859", [w("You")]),
    ],
  };
  const oldPlain = extractEditableText(verse);
  // Insert " NEWB" immediately after "times", before the period.
  const idx = oldPlain.indexOf("times") + "times".length;
  const newPlain = oldPlain.slice(0, idx) + " NEWB" + oldPlain.slice(idx);
  const r = smartEditVerse(verse, oldPlain, newPlain);
  const words = alignedWords(r.content);
  const texts = words.map((x) => x.text);
  assert(texts.includes("times"), `'times' survives intact (got ${JSON.stringify(texts)})`);
  assert(!texts.includes("time"), "'times' is NOT corrupted to 'time'");
  const times = words.find((x) => x.text === "times");
  assert(times && times.strongs.includes("H6924a"), "'times' keeps its milestone alignment");
  const newb = words.find((x) => x.text === "NEWB");
  assert(newb && newb.strongs.length === 0, "inserted 'NEWB' is a bare unaligned word");
  // 's' must NOT have migrated onto NEWB.
  assert(!texts.includes("s"), "no stray 's' fragment migrated off 'times'");
}

// ─── Case 52: punctuation-only re-punctuation between unchanged words ─────
// keeps every survivor aligned even when the diff edge lands mid-gap (HOS 1:1).
{
  console.log("\n[Case 52] Punct-only edit between unchanged words: survivors stay aligned");
  // "Uzziah, Jotham, Ahaz," — re-punctuated to "(Uzziah); Jotham — Ahaz," —
  // the diff stops after the comma following "Jotham" (mid the ", " text node),
  // which used to drop to localizedRewrite and unalign the untouched names.
  const verse = {
    verseObjects: [
      zaln("H1", [w("Uzziah")]),
      t(", "),
      zaln("H2", [w("Jotham")]),
      t(", "),
      zaln("H3", [w("Ahaz")]),
      t(","),
    ],
  };
  const oldPlain = extractEditableText(verse); // "Uzziah, Jotham, Ahaz,"
  const newPlain = "(Uzziah); Jotham — Ahaz,";
  const r = smartEditVerse(verse, oldPlain, newPlain);
  assert(r.plainText === "(Uzziah); Jotham — Ahaz,", `plainText exact (got ${JSON.stringify(r.plainText)})`);
  assert(r.preservedAlignment === true, "preservedAlignment stays true");
  const words = alignedWords(r.content);
  for (const [name, strong] of [["Uzziah", "H1"], ["Jotham", "H2"], ["Ahaz", "H3"]]) {
    const found = words.find((x) => x.text === name);
    assert(found && found.strongs.includes(strong), `unchanged '${name}' keeps alignment ${strong}`);
  }
}

// ─── Case 53: combined wrap+insert whose range SPANS a \q keeps survivors ──────
// The HAB 3:17 ULT bug: a single save wraps the whole verse in {} AND inserts a
// word, so the bounding edit range crosses inline \q line breaks. rangeIsClean
// used to bail on ANY in-range marker → localizedRewriteVerse re-tokenized the
// whole marker-spanning box UNALIGNED, flattening unchanged survivors at the
// edges (47 aligned → 0). The marker-aware smartRebuildRange now passes inert
// line-break markers through and keeps survivors on BOTH sides aligned.
{
  console.log("\n[Case 53] Wrap+insert spanning a \\q keeps survivors on both sides aligned");
  const q = (tag) => ({ type: "quote", tag });
  const verse = {
    verseObjects: [
      zaln("H1", [w("alpha")]), t(" "), zaln("H2", [w("beta")]), t(",\n"), q("q1"),
      zaln("H3", [w("gamma")]), t(" "), zaln("H4", [w("delta")]),
    ],
  };
  const old = extractEditableText(verse); // "alpha beta,\q1 gamma delta"
  // Insert "X" after alpha AND wrap the whole verse in {} in one save — the
  // bounding range crosses the \q1.
  const newPlain = "{alpha X beta, \\q1 gamma delta}";
  const r = smartEditVerse(verse, old, newPlain);
  assert(r.plainText === "{alpha X beta, gamma delta}", `plainText exact (got ${JSON.stringify(r.plainText)})`);
  const words = alignedWords(r.content);
  // Survivors on the LEFT side of the marker keep alignment.
  assert(words.find((x) => x.text === "alpha")?.strongs.includes("H1"), "left survivor 'alpha' keeps H1");
  assert(words.find((x) => x.text === "beta")?.strongs.includes("H2"), "left survivor 'beta' keeps H2");
  // Survivors on the RIGHT side of the marker keep alignment.
  assert(words.find((x) => x.text === "gamma")?.strongs.includes("H3"), "right survivor 'gamma' keeps H3");
  assert(words.find((x) => x.text === "delta")?.strongs.includes("H4"), "right survivor 'delta' keeps H4");
  assert(words.find((x) => x.text === "X")?.strongs.length === 0, "inserted 'X' is unaligned");
  // The \q1 marker survived.
  assert(r.content.verseObjects.some((n) => n.type === "quote" && n.tag === "q1"), "the \\q1 marker survives the edit");
}

// ─── Case 54: a trailing comma before a \q stays BEFORE the marker ─────────────
// The fidelity guard from the reverted naive fix: smartRebuildRange's gap re-lay
// attaches an inter-word gap as the FOLLOWING word's leading text, which trapped
// a trailing comma INSIDE the next milestone AFTER the marker (`beta \q1 ,`
// instead of `beta, \q1`). Moving a comma across a line break is a CONTENT change
// the project guards against (Cases 21/22). The marker-aware split emits the
// CLOSING run as a bare text node BEFORE the marker, never inside a milestone.
{
  console.log("\n[Case 54] Trailing comma before a \\q stays before the marker (not trapped)");
  const q = (tag) => ({ type: "quote", tag });
  const verse = {
    verseObjects: [
      zaln("H1", [w("alpha")]), t(" "), zaln("H2", [w("beta")]), t(",\n"), q("q1"),
      zaln("H3", [w("gamma")]),
    ],
  };
  const old = extractEditableText(verse); // "alpha beta,\q1 gamma"
  const r = smartEditVerse(verse, old, "{alpha X beta, \\q1 gamma}");
  const vos = r.content.verseObjects;
  const qi = vos.findIndex((n) => n.type === "quote" && n.tag === "q1");
  assert(qi >= 0, "the \\q1 marker is present");
  // The node immediately before the marker (skipping nothing) is a bare text
  // node carrying the comma — the comma is NOT inside the following milestone.
  const prev = vos[qi - 1];
  assert(prev && prev.type === "text" && prev.text.includes(","), `comma is a bare text node right before the marker (prev ${JSON.stringify(prev)})`);
  // The milestone AFTER the marker (gamma) must NOT start with the comma.
  const after = vos[qi + 1];
  const afterFirstText = after && Array.isArray(after.children) ? after.children.find((c) => c.type === "text") : null;
  assert(!afterFirstText || !afterFirstText.text.includes(","), "the comma is NOT trapped inside the following milestone");
  assert(alignedWords(r.content).find((x) => x.text === "gamma")?.strongs.includes("H3"), "'gamma' keeps alignment");
}

// ─── Case 55: opening punctuation after a \q stays AFTER the marker ────────────
// Counterpart to Case 54 / Case 22: an em-dash that OPENS the next poetic line
// (`companion” \q1 —the`) leads the new line, so it must stay AFTER the marker.
// The CLOSING split skips whitespace + closing punctuation only; the leading dash
// stays in the remainder that leads the next word, after the marker.
{
  console.log("\n[Case 55] Opening punctuation after a \\q stays after the marker");
  const q = (tag) => ({ type: "quote", tag });
  const verse = {
    verseObjects: [
      zaln("H1", [w("companion")]), t("”\n"), q("q1"),
      t("—"), zaln("H2", [w("the")]), t(" "), zaln("H3", [w("word")]),
    ],
  };
  const old = extractEditableText(verse); // "companion”\q1 —the word"
  // Wrap + insert spanning the marker.
  const r = smartEditVerse(verse, old, "{companion” \\q1 —the great word}");
  const vos = r.content.verseObjects;
  const qi = vos.findIndex((n) => n.type === "quote" && n.tag === "q1");
  assert(qi >= 0, "the \\q1 marker is present");
  // The closing curly quote stays BEFORE the marker.
  const quoteBefore = vos.slice(0, qi).some((n) => n.type === "text" && n.text.includes("”"));
  assert(quoteBefore, "closing quote ” stays before the marker");
  // The opening em-dash stays AFTER the marker (as a bare text node OR as the
  // leading text of the next milestone — either way it leads the new line). It
  // must NOT have leaked before the marker.
  const dashBeforeMarker = vos.slice(0, qi).some(
    (n) => (n.type === "text" && n.text.includes("—")) ||
           (Array.isArray(n.children) && n.children.some((c) => c.type === "text" && c.text.includes("—"))),
  );
  assert(!dashBeforeMarker, "em-dash did NOT leak before the marker");
  const dashAfterMarker = vos.slice(qi + 1).some(
    (n) => (n.type === "text" && n.text.includes("—")) ||
           (Array.isArray(n.children) && n.children.some((c) => c.type === "text" && c.text.includes("—"))),
  );
  assert(dashAfterMarker, "em-dash stays AFTER the marker (leading the new line)");
  assert(alignedWords(r.content).find((x) => x.text === "companion")?.strongs.includes("H1"), "'companion' keeps alignment");
  assert(alignedWords(r.content).find((x) => x.text === "word")?.strongs.includes("H3"), "'word' keeps alignment");
}

// --- Case 55b: a word edit that ALSO adds a line-ending em-dash keeps the dash
// before the marker -----------------------------------------------------------
// The reported prod class (em-dash typed at the end of a poetic line), but here
// combined with a word change so it routes through the diff tier (smartReplace-
// Verse) rather than the pure-punctuation relayout of Case 22b. Typing the dash
// changes the marker's adjacent punctuation, flipping markerSignature ->
// markersChanged, so Step 2 reconcileMarkers (which honors the typed position,
// #240) owns the placement and keeps the dash on the line it was typed.
{
  console.log("\n[Case 55b] Word edit + line-ending em-dash keeps the dash before the marker");
  const q = (tag) => ({ type: "quote", tag });
  const verse = {
    verseObjects: [
      zaln("H1", [w("the")]), t(" "), zaln("H2", [w("city")]), t("\n"), q("q2"),
      zaln("H3", [w("and")]), t(" "), zaln("H4", [w("wisdom")]),
    ],
  };
  const old = extractEditableText(verse); // "the city \q2 and wisdom"
  // Change "city"->"town" AND append an em-dash at the end of the \q1 line.
  const r = smartEditVerse(verse, old, old.replace("city", "town—"));
  const vos = r.content.verseObjects;
  const qi = vos.findIndex((n) => n.type === "quote" && n.tag === "q2");
  assert(qi >= 0, "the \\q2 marker is present");
  const hasDash = (arr) => arr.some((n) => (n.type === "text" && n.text.includes("—")) || (Array.isArray(n.children) && n.children.some((c) => c.type === "text" && c.text.includes("—"))));
  assert(hasDash(vos.slice(0, qi)) && !hasDash(vos.slice(qi + 1)), `em-dash stays BEFORE the \\q2 marker, on the line it was typed (raw ${JSON.stringify(r.plainText)})`);
  assert(alignedWords(r.content).find((x) => x.text === "and")?.strongs.includes("H3"), "'and' keeps its alignment");
  assert(alignedWords(r.content).find((x) => x.text === "wisdom")?.strongs.includes("H4"), "'wisdom' keeps its alignment");
}

// ─── Case 56: deleting a clause-final word doesn't push its punctuation across a \q ─
// HOS 8:3 shape: a milestone wraps [w "good", text ";"] right before a \q line
// break. Deleting "good" empties that milestone; the leftover ";" must stay a
// bare text node BEFORE the \q (on the previous line), not be wedged after it.
// (Pruning the wordless milestone BEFORE reconcileMarkers is what enables its
// closing-punctuation rule to keep the ";" put — the ZEC 6:12 corruption class.)
{
  console.log("\n[Case 56] Deleting a clause-final word keeps its punctuation before the \\q");
  const q = (tag) => ({ type: "quote", tag });
  const verse = {
    verseObjects: [zaln("H1", [w("rejected")]), t(" "), zaln("H2", [w("good"), t(";")]), t("\n"), q("q2"), zaln("H3", [w("enemy")])],
  };
  const old = extractEditableText(verse);
  const r = smartEditVerse(verse, old, old.replace("good", "").replace(/\s+;/, ";"));
  const vos = r.content.verseObjects;
  const qi = vos.findIndex((n) => n.type === "quote" && n.tag === "q2");
  assert(qi >= 0, "the \\q2 marker survives");
  const semiBefore = vos.slice(0, qi).some((n) => n.type === "text" && n.text.includes(";"));
  const semiAfter = vos.slice(qi + 1).some((n) => n.type === "text" && typeof n.text === "string" && n.text.trimStart().startsWith(";"));
  assert(semiBefore && !semiAfter, "';' stays BEFORE the \\q2 (not pushed onto the next line)");
  assert(!vos.some((n) => n.text === "good") && !alignedWords(r.content).some((x) => x.text === "good"), "'good' was deleted");
  assert(alignedWords(r.content).find((x) => x.text === "enemy")?.strongs.includes("H3"), "'enemy' keeps alignment");
  assert(noEmptyMilestone(r.content), "no empty \\zaln left behind");
}

// ─── Case 57: a \qs wrapper carrying its OWN text survives an unrelated edit ───
// usfm-js's shape for a bare `\qs Selah\qs*` (no inner \zaln) puts "Selah" on the
// wrapper node's `text`. liftMarkerText (run before every edit) must NOT lift it
// out — doing so moves "Selah" OUTSIDE the \qs…\qs* wrapper (`\qs\qs* Selah`),
// corrupting the structure on the next save. Reviewer-reported; complements the
// children-shape \qs coverage in Cases 44–47.
{
  console.log("\n[Case 57] Direct-text \\qs wrapper keeps its content inside the wrapper");
  const verse = {
    verseObjects: [
      zaln("H1", [w("Praise")]), t(". "),
      { type: "quote", tag: "qs", endTag: "qs\\*", text: "Selah" },
      t("\n"), { type: "quote", tag: "q1" },
    ],
  };
  const old = extractEditableText(verse);
  const r = smartEditVerse(verse, old, old.replace("Praise", "Praises")); // unrelated edit, far from \qs
  const qs = r.content.verseObjects.find((n) => n.tag === "qs");
  assert(qs && qs.text === "Selah", "the \\qs node still carries its 'Selah' text (not lifted out)");
  assert(!r.content.verseObjects.some((n) => n.type === "text" && n.text === "Selah"), "'Selah' was NOT lifted to a bare sibling outside the wrapper");
  assert(r.plainText.includes("Selah"), "'Selah' survives in the text");
}

// ─── Case 58: opening + closing quotes added at the verse EDGES keep alignment ─
// ZEC 7:14: the user wraps a whole prose verse in single quotes — `‘` before the
// first word AND `’` before the verse-final `”`. Two disjoint punctuation
// insertions at opposite ends collapse via diffSingleChange into ONE bounding
// change spanning the whole verse, whose right edge lands mid trailing-punct
// leaf. That failed the boundary gate on every preserve/relayout/rebuild tier,
// so it dropped to localizedRewriteVerse and flattened ALL milestones (16→0 in
// prod). The pure-punctuation whole-verse relayout must keep every milestone.
{
  console.log("\n[Case 58] Opening + closing quotes at the verse edges keep all alignment");
  const verse = {
    verseObjects: [
      zaln("H1", [w("For")]), t(" "),
      zaln("H2", [w("I"), t(" "), w("will"), t(" "), w("scatter")]), t(" "),
      zaln("H3", [w("them")]), t(".”\n\n"),
    ],
  };
  const old = extractEditableText(verse); // "For I will scatter them.”"
  const next = ("‘" + old).replace(/\.”/, ".’”"); // ‘…scatter them.’”
  const r = smartEditVerse(verse, old, next);
  assert(r.preservedAlignment === true, "alignment is reported preserved");
  assert(alignedWords(r.content).length === 5, `all 5 \\w survive (got ${alignedWords(r.content).length})`);
  const ms = (n) => (JSON.stringify(n).match(/"milestone"/g) || []).length;
  assert(ms(r.content) === 3, `all 3 milestones survive (got ${ms(r.content)})`);
  assert(r.plainText === "‘For I will scatter them.’”", `text exact (got ${JSON.stringify(r.plainText)})`);
  // The opening quote lands OUTSIDE the first milestone, top level (uW form
  // `\v N “\zaln-s …`), not buried inside the first \zaln.
  const vos = r.content.verseObjects;
  assert(vos[0]?.type === "text" && vos[0].text === "‘", "opening quote is a top-level text node before the first milestone");
  assert(vos[1]?.type === "milestone", "the first milestone immediately follows the opening quote");
  // Structural trailing whitespace (the \n\n before the next verse) is kept.
  assert(JSON.stringify(r.content.verseObjects).includes(".’”\\n\\n"), "trailing \\n\\n structural whitespace is preserved");
}

// ─── Case 59: edge quotes on a verse with a TRAILING marker keep alignment ────
// ZEC 8:3: a prose verse aligned with a verse-final `\q1` line break, wrapped in
// `‘…!’`. The marker is purely TRAILING (no word after it), so the relayout
// must still fire — the old "bail on ANY marker" gate left this at a partial
// unalign (17→3 in prod). Step 2 reconcileMarkers keeps the closing `’` and the
// `\q1` in place. (An INTERIOR marker now also relays — Cases 60/61 — with
// Step 2 reconcileMarkers re-placing the marker.)
{
  console.log("\n[Case 59] Edge quotes on a verse with a trailing \\q1 keep all alignment");
  const verse = {
    verseObjects: [
      zaln("H1", [w("Yahweh"), t(" "), w("says")]), t(" "),
      zaln("H2", [w("this")]), t(": "),
      zaln("H3", [w("I"), t(" "), w("return")]), t("!\n\n"),
      { type: "quote", tag: "q1" },
    ],
  };
  const old = extractEditableText(verse); // "Yahweh says this: I return! \q1"
  const next = old.replace("this: I", "this: ‘I").replace("return!", "return!’");
  const r = smartEditVerse(verse, old, next);
  assert(r.preservedAlignment === true, "alignment reported preserved");
  assert(milestoneCount(r.content) === 3, `all 3 milestones survive (got ${milestoneCount(r.content)})`);
  assert(alignedWords(r.content).find((x) => x.text === "return")?.strongs.includes("H3"), "'return' keeps alignment");
  // plainText (rebuildRaw) excludes markers by design; the editable view surfaces them.
  assert(extractEditableText(r.content) === "Yahweh says this: ‘I return!’ \\q1", `editable text exact incl. trailing marker (got ${JSON.stringify(extractEditableText(r.content))})`);
  // The trailing \q1 stays AFTER the closing quote, last node in the verse.
  const vos = r.content.verseObjects;
  assert(vos[vos.length - 1]?.type === "quote" && vos[vos.length - 1]?.tag === "q1", "the \\q1 marker survives as the final node");
}

// ─── Case 60: an INTERIOR marker relays, reconcile keeps the quote on its side ─
// A marker with words on BOTH sides can have a gap that spans it. The whole-verse
// relayout now fires anyway (it gets the marker-STRIPPED text right); the typed
// `“` lands before the marker in the relayout, but forced Step 2 reconcileMarkers
// re-places the marker so the opening quote stays AFTER it (CLOSING rule). The
// alternative — bailing to the diff path — flattened verses dense with interior
// markers (HOS 9:17, Case 61).
{
  console.log("\n[Case 60] Edge quote on a verse with an INTERIOR marker doesn't pop the quote");
  const verse = {
    verseObjects: [
      zaln("H1", [w("he")]), t(" "), zaln("H2", [w("said")]), t(": "),
      { type: "quote", tag: "q1" },
      zaln("H3", [w("Come")]), t("!"),
    ],
  };
  const old = extractEditableText(verse); // "he said: \q1 Come!"
  const r = smartEditVerse(verse, old, old.replace("\\q1 Come", '\\q1 “Come'));
  const vos = r.content.verseObjects;
  const qi = vos.findIndex((n) => n.type === "quote");
  const quoteBeforeMarker = vos.slice(0, qi).some((n) => n.type === "text" && n.text.includes("“"));
  assert(!quoteBeforeMarker, "the typed quote did NOT pop in front of the marker");
  assert(alignedWords(r.content).find((x) => x.text === "Come")?.strongs.includes("H3"), "'Come' keeps alignment");
}

// ─── Case 61: HOS 9:17 — edge quotes on a verse dense with INTERIOR markers ───
// The reported bug: putting quotes around HOS 9:17 UST (a poetic verse threaded
// with \q2/\q2/\q1 between words) unaligned the WHOLE verse. The old gate bailed
// the relayout on the first interior marker → localizedRewrite flattened every
// \zaln. The relayout now fires across all the markers; Step 2 reconcileMarkers
// re-places each one. All milestones must survive and the markers stay put.
{
  console.log("\n[Case 61] HOS 9:17: edge quotes with multiple interior markers keep all alignment");
  const verse = {
    verseObjects: [
      zaln("H1", [w("Hosea"), t(" "), w("says")]), t(","),
      { type: "quote", tag: "q2" },
      zaln("H2", [w("The"), t(" "), w("God")]), t(" "),
      zaln("H3", [w("will"), t(" "), w("reject"), t(" "), w("them")]), t("."),
      { type: "quote", tag: "q1" },
      zaln("H4", [w("They"), t(" "), w("wander")]), t("."),
    ],
  };
  const before = extractEditableText(verse); // "Hosea says, \q2 The God will reject them. \q1 They wander."
  const after = "“" + before + "”";
  const r = smartEditVerse(verse, before, after);
  assert(r.preservedAlignment, "alignment reported preserved");
  const ms = alignedWords(r.content);
  assert(ms.length === 9, `all 9 \\w survive (got ${ms.length})`);
  assert(ms.find((x) => x.text === "reject")?.strongs.includes("H3"), "'reject' keeps its H3 alignment");
  assert(ms.find((x) => x.text === "wander")?.strongs.includes("H4"), "'wander' keeps its H4 alignment");
  const markers = r.content.verseObjects.filter((n) => n.type === "quote");
  assert(markers.length === 2, `both interior markers survive (got ${markers.length})`);
  // Round-trip: the editable text re-extracted from the result (which re-
  // synthesizes marker-adjacent spacing) must equal what the user typed.
  assert(extractEditableText(r.content) === after,
    `round-trips to the typed text (got ${JSON.stringify(extractEditableText(r.content))})`);
}

// ─── Real-corpus fixtures (parsed from en_ult@e2418e7221 via usfm-js, then ───
// slimmed to the fields the engine reads). NOT hand-fabricated alignment trees:
// these are the verbatim parse of the pre-export DCS baseline that the NUM 24
// alignment-loss investigation traced. Provenance + extraction probe documented
// in the PR; re-derive with usfm.toJSON on 04-NUM.usfm / 13-1CH.usfm.

// 1CH 4:21 — a long genealogy: 33/33 aligned, "of" ×7, "the" ×6, comma-separated
// clauses. The shape the 1CH 4:21 prod report covered (current engine preserves
// 32/33; only the actually-edited word unaligns).
const CH1_4_21 = () => ({"verseObjects":[{"type":"milestone","tag":"zaln","strong":"H1121a","lemma":"בֵּן","morph":"He,Ncmpc","occurrence":"1","occurrences":"1","content":"בְּנֵי֙","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"The","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"sons","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"of","occurrence":"1","occurrences":"7"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"H7956","lemma":"שֵׁלָה","morph":"He,Np","occurrence":"1","occurrences":"1","content":"שֵׁלָ֣ה","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"Shelah","occurrence":"1","occurrences":"1"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"H1121a","lemma":"בֵּן","morph":"He,Ncmsc","occurrence":"1","occurrences":"1","content":"בֶן","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"the","occurrence":"1","occurrences":"6"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"son","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"of","occurrence":"2","occurrences":"7"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"H3063","lemma":"יְהוּדָה","morph":"He,Np","occurrence":"1","occurrences":"1","content":"יְהוּדָ֔ה","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"Judah","occurrence":"1","occurrences":"1"}]},{"type":"text","text":": "},{"type":"milestone","tag":"zaln","strong":"H6147","lemma":"עֵר","morph":"He,Np","occurrence":"1","occurrences":"1","content":"עֵ֚ר","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"Er","occurrence":"1","occurrences":"1"}]},{"type":"text","text":", "},{"type":"milestone","tag":"zaln","strong":"H0001","lemma":"אָב","morph":"He,Ncmsc","occurrence":"1","occurrences":"2","content":"אֲבִ֣י","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"the","occurrence":"2","occurrences":"6"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"father","occurrence":"1","occurrences":"2"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"of","occurrence":"3","occurrences":"7"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"H3922","lemma":"לֵכָה","morph":"He,Np","occurrence":"1","occurrences":"1","content":"לֵכָ֔ה","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"Lekah","occurrence":"1","occurrences":"1"}]},{"type":"text","text":", "},{"type":"milestone","tag":"zaln","strong":"c:H3935","lemma":"לַעְדָּה","morph":"He,C:Np","occurrence":"1","occurrences":"1","content":"וְ⁠לַעְדָּ֖ה","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"and","occurrence":"1","occurrences":"2"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"Laadah","occurrence":"1","occurrences":"1"}]},{"type":"text","text":", "},{"type":"milestone","tag":"zaln","strong":"H0001","lemma":"אָב","morph":"He,Ncmsc","occurrence":"2","occurrences":"2","content":"אֲבִ֣י","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"the","occurrence":"3","occurrences":"6"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"father","occurrence":"2","occurrences":"2"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"of","occurrence":"4","occurrences":"7"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"H4762","lemma":"מַרְאֵשָׁה","morph":"He,Np","occurrence":"1","occurrences":"1","content":"מָרֵשָׁ֑ה","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"Mareshah","occurrence":"1","occurrences":"1"}]},{"type":"text","text":", "},{"type":"milestone","tag":"zaln","strong":"c:H4940","lemma":"מִשְׁפָּחָה","morph":"He,C:Ncfpc","occurrence":"1","occurrences":"1","content":"וּ⁠מִשְׁפְּח֛וֹת","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"and","occurrence":"2","occurrences":"2"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"the","occurrence":"4","occurrences":"6"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"clans","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"of","occurrence":"5","occurrences":"7"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"H1004b","lemma":"בַּיִת","morph":"He,Ncmsc","occurrence":"1","occurrences":"1","content":"בֵּית","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"the","occurrence":"5","occurrences":"6"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"house","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"of","occurrence":"6","occurrences":"7"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"H5656","lemma":"עֲבֹדָה","morph":"He,Ncfsc","occurrence":"1","occurrences":"1","content":"עֲבֹדַ֥ת","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"the","occurrence":"6","occurrences":"6"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"service","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"of","occurrence":"7","occurrences":"7"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"d:H0948","lemma":"בּוּץ","morph":"He,Td:Ncmsa","occurrence":"1","occurrences":"1","content":"הַ⁠בֻּ֖ץ","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"linen","occurrence":"1","occurrences":"1"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"l:H1004b","lemma":"בַּיִת","morph":"He,R:Ncmsc","occurrence":"1","occurrences":"1","content":"לְ⁠בֵ֥ית","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"at","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"Beth","occurrence":"1","occurrences":"1"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"H0791","lemma":"אַשְׁבֵּעַ","morph":"He,Np","occurrence":"1","occurrences":"1","content":"אַשְׁבֵּֽעַ","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"Ashbea","occurrence":"1","occurrences":"1"}]},{"type":"text","text":" \n"}]});

// NUM 24:8 — 35/35 aligned; interleaved with \q1/\q2 line markers. The prod
// edit was a heavy multi-clause rewrite (eat→devour, break→crush, strike→
// shatter, + reordering). The current engine SHOULD keep every untouched word
// aligned and only unalign the words that genuinely changed.
const NUM_24_8 = () => ({"verseObjects":[{"type":"milestone","tag":"zaln","strong":"H0410","lemma":"אֵל","morph":"He,Ncmsa","occurrence":"1","occurrences":"1","content":"אֵ֚ל","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"God","occurrence":"1","occurrences":"1"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"H3318","lemma":"יָצָא","morph":"He,Vhrmsc:Sp3ms","occurrence":"1","occurrences":"1","content":"מוֹצִיא֣⁠וֹ","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"is","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"bringing","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"him","occurrence":"1","occurrences":"2"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"out","occurrence":"1","occurrences":"1"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"m:H4714","lemma":"מִצְרַיִם","morph":"He,R:Np","occurrence":"1","occurrences":"1","content":"מִ⁠מִּצְרַ֔יִם","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"from","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"Egypt","occurrence":"1","occurrences":"1"}]},{"type":"text","text":",\n"},{"type":"quote","tag":"q1"},{"type":"milestone","tag":"zaln","strong":"k:H8443","lemma":"תּוֹעָפָה","morph":"He,R:Ncfpc","occurrence":"1","occurrences":"1","content":"כְּ⁠תוֹעֲפֹ֥ת","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"like","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"the","occurrence":"1","occurrences":"2"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"horns","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"of","occurrence":"1","occurrences":"1"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"H7214","lemma":"רְאֵם","morph":"He,Ncmsa","occurrence":"1","occurrences":"1","content":"רְאֵ֖ם","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"a","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"wild","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"ox","occurrence":"1","occurrences":"1"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"l","lemma":"","morph":"He,R:Sp3ms","occurrence":"1","occurrences":"1","content":"ל֑⁠וֹ","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"for","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"him","occurrence":"2","occurrences":"2"}]},{"type":"text","text":".\n"},{"type":"quote","tag":"q2"},{"type":"milestone","tag":"zaln","strong":"H0398","lemma":"אָכַל","morph":"He,Vqi3ms","occurrence":"1","occurrences":"1","content":"יֹאכַ֞ל","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"He","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"will","occurrence":"1","occurrences":"3"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"eat","occurrence":"1","occurrences":"1"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"H1471a","lemma":"גּוֹי","morph":"He,Ncmpa","occurrence":"1","occurrences":"1","content":"גּוֹיִ֣ם","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"the","occurrence":"2","occurrences":"2"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"nations","occurrence":"1","occurrences":"1"}]},{"type":"text","text":", "},{"type":"milestone","tag":"zaln","strong":"H6862c","lemma":"צַר","morph":"He,Ncmpc:Sp3ms","occurrence":"1","occurrences":"1","content":"צָרָ֗י⁠ו","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"his","occurrence":"1","occurrences":"2"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"enemies","occurrence":"1","occurrences":"1"}]},{"type":"text","text":".\n"},{"type":"quote","tag":"q2"},{"type":"milestone","tag":"zaln","strong":"c:H6106","lemma":"עֶצֶם","morph":"He,C:Ncfpc:Sp3mp","occurrence":"1","occurrences":"1","content":"וְ⁠עַצְמֹתֵי⁠הֶ֛ם","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"And","occurrence":"1","occurrences":"2"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"H1633b","lemma":"גָּרַם","morph":"He,Vpi3ms","occurrence":"1","occurrences":"1","content":"יְגָרֵ֖ם","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"he","occurrence":"1","occurrences":"2"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"will","occurrence":"2","occurrences":"3"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"break","occurrence":"1","occurrences":"1"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"c:H6106","lemma":"עֶצֶם","morph":"He,C:Ncfpc:Sp3mp","occurrence":"1","occurrences":"1","content":"וְ⁠עַצְמֹתֵי⁠הֶ֛ם","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"their","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"bones","occurrence":"1","occurrences":"1"}]},{"type":"text","text":".\n"},{"type":"quote","tag":"q2"},{"type":"milestone","tag":"zaln","strong":"c:H2671","lemma":"חֵץ","morph":"He,C:Ncmpc:Sp3ms","occurrence":"1","occurrences":"1","content":"וְ⁠חִצָּ֥י⁠ו","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"And","occurrence":"2","occurrences":"2"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"H4272","lemma":"מָחַץ","morph":"He,Vqi3ms","occurrence":"1","occurrences":"1","content":"יִמְחָֽץ","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"he","occurrence":"2","occurrences":"2"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"will","occurrence":"3","occurrences":"3"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"strike","occurrence":"1","occurrences":"1"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"c:H2671","lemma":"חֵץ","morph":"He,C:Ncmpc:Sp3ms","occurrence":"1","occurrences":"1","content":"וְ⁠חִצָּ֥י⁠ו","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"his","occurrence":"2","occurrences":"2"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"arrows","occurrence":"1","occurrences":"1"}]},{"type":"text","text":".\n\n"},{"tag":"ts\\*"},{"type":"quote","tag":"q1"}]});

// NUM 24:19 — 15/15 aligned; one interior \q2 and a trailing \m. The prod edit
// changed a word near the START (he→{one}) AND removed the closing quote at the
// verse END (city.” → city.). Investigation fixture for the NUM 24 alignment
// loss. See Case 64 for why this still flattens on the current engine.
const NUM_24_19 = () => ({"verseObjects":[{"type":"milestone","tag":"zaln","strong":"c:H7287a","lemma":"רָדָה","morph":"He,C:Vqj3ms","occurrence":"1","occurrences":"1","content":"וְ⁠יֵ֖רְדְּ","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"And","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"he","occurrence":"1","occurrences":"2"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"will","occurrence":"1","occurrences":"2"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"rule","occurrence":"1","occurrences":"1"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"m:H3290","lemma":"יַעֲקֹב","morph":"He,R:Np","occurrence":"1","occurrences":"1","content":"מִֽ⁠יַּעֲקֹ֑ב","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"from","occurrence":"1","occurrences":"2"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"Jacob","occurrence":"1","occurrences":"1"}]},{"type":"text","text":",\n"},{"type":"quote","tag":"q2"},{"type":"milestone","tag":"zaln","strong":"c:H0006","lemma":"אָבַד","morph":"He,C:Vhq3ms","occurrence":"1","occurrences":"1","content":"וְ⁠הֶֽאֱבִ֥יד","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"and","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"he","occurrence":"2","occurrences":"2"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"will","occurrence":"2","occurrences":"2"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"destroy","occurrence":"1","occurrences":"1"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"H8300","lemma":"שָׂרִיד","morph":"He,Ncmsa","occurrence":"1","occurrences":"1","content":"שָׂרִ֖יד","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"the","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"survivor","occurrence":"1","occurrences":"1"}]},{"type":"text","text":" "},{"type":"milestone","tag":"zaln","strong":"m:H5892b","lemma":"עִיר","morph":"He,R:Ncfsa","occurrence":"1","occurrences":"1","content":"מֵ⁠עִֽיר","endTag":"zaln-e\\*","children":[{"type":"word","tag":"w","text":"from","occurrence":"2","occurrences":"2"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"a","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"type":"word","tag":"w","text":"city","occurrence":"1","occurrences":"1"}]},{"type":"text","text":".”\n\n"},{"tag":"ts\\*"},{"type":"paragraph","tag":"m"}]});

// JER 29:31 UST — 37/37 aligned, no markers; deep compound \zaln nesting (the
// "even though I did not send him" clause is one word run under 5 milestones).
// The prod edit (Perry, 2026-06-19) INSERTED one word mid-verse ("Because" before
// the 2nd "Shemaiah") AND changed the trailing punctuation ("." → ","). That is a
// single WORD-token region plus a SEPARATED punctuation change — see Case 66 for
// why the word-only region count missed it and the verse flattened. Verbatim
// usfm-js parse of en_ust@master 24-JER.usfm \v 31; re-derive with usfm.toJSON.
const JER_29_31 = () => ({"verseObjects":[{"type":"text","text":"“"},{"tag":"zaln","type":"milestone","strong":"H7971","lemma":"שָׁלַח","morph":"He,Vqv2ms","occurrence":"1","occurrences":"1","content":"שְׁלַ֤ח","children":[{"text":"Send","tag":"w","type":"word","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"text":"a","tag":"w","type":"word","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"text":"message","tag":"w","type":"word","occurrence":"1","occurrences":"1"}],"endTag":"zaln-e\\*"},{"type":"text","text":" "},{"tag":"zaln","type":"milestone","strong":"H5921a","lemma":"עַל","morph":"He,R","occurrence":"1","occurrences":"2","content":"עַל","children":[{"tag":"zaln","type":"milestone","strong":"H3605","lemma":"כֹּל","morph":"He,Ncmsc","occurrence":"1","occurrences":"1","content":"כָּל","children":[{"tag":"zaln","type":"milestone","strong":"d:H1473","lemma":"גּוֹלָה","morph":"He,Td:Ncfsa","occurrence":"1","occurrences":"1","content":"הַ⁠גּוֹלָה֙","children":[{"text":"to","tag":"w","type":"word","occurrence":"1","occurrences":"2"},{"type":"text","text":" "},{"text":"all","tag":"w","type":"word","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"text":"the","tag":"w","type":"word","occurrence":"1","occurrences":"2"},{"type":"text","text":" "},{"text":"exiles","tag":"w","type":"word","occurrence":"1","occurrences":"1"}],"endTag":"zaln-e\\*"}],"endTag":"zaln-e\\*"}],"endTag":"zaln-e\\*"},{"type":"text","text":" "},{"tag":"zaln","type":"milestone","strong":"l:H0559","lemma":"אָמַר","morph":"He,R:Vqc","occurrence":"1","occurrences":"1","content":"לֵ⁠אמֹ֔ר","children":[{"text":"and","tag":"w","type":"word","occurrence":"1","occurrences":"2"},{"type":"text","text":" "},{"text":"tell","tag":"w","type":"word","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"text":"them","tag":"w","type":"word","occurrence":"1","occurrences":"1"}],"endTag":"zaln-e\\*"},{"type":"text","text":",\n‘"},{"tag":"zaln","type":"milestone","strong":"H3068","lemma":"יְהֹוָה","morph":"He,Np","occurrence":"1","occurrences":"1","content":"יְהוָ֔ה","children":[{"text":"Yahweh","tag":"w","type":"word","occurrence":"1","occurrences":"1"}],"endTag":"zaln-e\\*"},{"type":"text","text":" "},{"tag":"zaln","type":"milestone","strong":"H3541","lemma":"כֹּה","morph":"He,D","occurrence":"1","occurrences":"1","content":"כֹּ֚ה","children":[{"tag":"zaln","type":"milestone","strong":"H0559","lemma":"אָמַר","morph":"He,Vqp3ms","occurrence":"1","occurrences":"1","content":"אָמַ֣ר","children":[{"text":"says","tag":"w","type":"word","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"text":"this","tag":"w","type":"word","occurrence":"1","occurrences":"1"}],"endTag":"zaln-e\\*"}],"endTag":"zaln-e\\*"},{"type":"text","text":" "},{"tag":"zaln","type":"milestone","strong":"H0413","lemma":"אֵל","morph":"He,R","occurrence":"1","occurrences":"1","content":"אֶל","children":[{"tag":"zaln","type":"milestone","strong":"H8098","lemma":"שְׁמַעְיָה","morph":"He,Np","occurrence":"1","occurrences":"1","content":"שְׁמַעְיָ֖ה","children":[{"tag":"zaln","type":"milestone","strong":"d:H5161","lemma":"נֶחֱלָמִי","morph":"He,Td:Ngmsa","occurrence":"1","occurrences":"1","content":"הַ⁠נֶּחֱלָמִ֑י","children":[{"text":"about","tag":"w","type":"word","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"text":"Shemaiah","tag":"w","type":"word","occurrence":"1","occurrences":"2"},{"type":"text","text":" "},{"text":"the","tag":"w","type":"word","occurrence":"2","occurrences":"2"},{"type":"text","text":" "},{"text":"Nehelamite","tag":"w","type":"word","occurrence":"1","occurrences":"1"}],"endTag":"zaln-e\\*"}],"endTag":"zaln-e\\*"}],"endTag":"zaln-e\\*"},{"type":"text","text":": "},{"tag":"zaln","type":"milestone","strong":"H8098","lemma":"שְׁמַעְיָה","morph":"He,Np","occurrence":"1","occurrences":"1","content":"שְׁמַעְיָ֗ה","children":[{"tag":"zaln","type":"milestone","strong":"H5012","lemma":"נָבָא","morph":"He,VNp3ms","occurrence":"1","occurrences":"1","content":"נִבָּ֨א","children":[{"tag":"zaln","type":"milestone","strong":"l","lemma":"","morph":"He,R:Sp2mp","occurrence":"1","occurrences":"1","content":"לָ⁠כֶ֜ם","children":[{"text":"Shemaiah","tag":"w","type":"word","occurrence":"2","occurrences":"2"},{"type":"text","text":" "},{"text":"has","tag":"w","type":"word","occurrence":"1","occurrences":"2"},{"type":"text","text":" "},{"text":"prophesied","tag":"w","type":"word","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"text":"to","tag":"w","type":"word","occurrence":"2","occurrences":"2"},{"type":"text","text":" "},{"text":"you","tag":"w","type":"word","occurrence":"1","occurrences":"2"}],"endTag":"zaln-e\\*"}],"endTag":"zaln-e\\*"}],"endTag":"zaln-e\\*"},{"type":"text","text":" "},{"tag":"zaln","type":"milestone","strong":"H3282","lemma":"יַעַן","morph":"He,C","occurrence":"1","occurrences":"1","content":"יַ֡עַן","children":[{"tag":"zaln","type":"milestone","strong":"H0834a","lemma":"אֲשֶׁר","morph":"He,Tr","occurrence":"1","occurrences":"1","content":"אֲשֶׁר֩","children":[{"tag":"zaln","type":"milestone","strong":"c:H0589","lemma":"אֲנִי","morph":"He,C:Pp1cs","occurrence":"1","occurrences":"1","content":"וַֽ⁠אֲנִי֙","children":[{"tag":"zaln","type":"milestone","strong":"H3808","lemma":"לֹא","morph":"He,Tn","occurrence":"1","occurrences":"1","content":"לֹ֣א","children":[{"tag":"zaln","type":"milestone","strong":"H7971","lemma":"שָׁלַח","morph":"He,Vqp1cs:Sp3ms","occurrence":"1","occurrences":"1","content":"שְׁלַחְתִּ֔י⁠ו","children":[{"text":"even","tag":"w","type":"word","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"text":"though","tag":"w","type":"word","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"text":"I","tag":"w","type":"word","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"text":"did","tag":"w","type":"word","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"text":"not","tag":"w","type":"word","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"text":"send","tag":"w","type":"word","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"text":"him","tag":"w","type":"word","occurrence":"1","occurrences":"1"}],"endTag":"zaln-e\\*"}],"endTag":"zaln-e\\*"}],"endTag":"zaln-e\\*"}],"endTag":"zaln-e\\*"}],"endTag":"zaln-e\\*"},{"type":"text","text":", "},{"tag":"zaln","type":"milestone","strong":"c:H0982","lemma":"בָּטַח","morph":"He,C:Vhw3ms","occurrence":"1","occurrences":"1","content":"וַ⁠יַּבְטַ֥ח","children":[{"tag":"zaln","type":"milestone","strong":"H0853","lemma":"אֵת","morph":"He,To:Sp2mp","occurrence":"1","occurrences":"1","content":"אֶתְ⁠כֶ֖ם","children":[{"text":"and","tag":"w","type":"word","occurrence":"2","occurrences":"2"},{"type":"text","text":" "},{"text":"he","tag":"w","type":"word","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"text":"has","tag":"w","type":"word","occurrence":"2","occurrences":"2"},{"type":"text","text":" "},{"text":"made","tag":"w","type":"word","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"text":"you","tag":"w","type":"word","occurrence":"2","occurrences":"2"},{"type":"text","text":" "},{"text":"trust","tag":"w","type":"word","occurrence":"1","occurrences":"1"}],"endTag":"zaln-e\\*"}],"endTag":"zaln-e\\*"},{"type":"text","text":" "},{"tag":"zaln","type":"milestone","strong":"H5921a","lemma":"עַל","morph":"He,R","occurrence":"2","occurrences":"2","content":"עַל","children":[{"tag":"zaln","type":"milestone","strong":"H8267","lemma":"שֶׁקֶר","morph":"He,Ncmsa","occurrence":"1","occurrences":"1","content":"שָֽׁקֶר","children":[{"text":"in","tag":"w","type":"word","occurrence":"1","occurrences":"1"},{"type":"text","text":" "},{"text":"lies","tag":"w","type":"word","occurrence":"1","occurrences":"1"}],"endTag":"zaln-e\\*"}],"endTag":"zaln-e\\*"},{"type":"text","text":".\n\n"}]});

function countAligned(content) {
  const aw = alignedWords(content);
  return { aligned: aw.filter((x) => x.strongs.length > 0).length, total: aw.length };
}

// ─── Case 62: 1CH 4:21 genealogy — edge punctuation + 1-char mid edit ────────
// The shape that historically whole-verse-flattened (a dense genealogy with many
// repeated short words). The current engine must keep all but the edited word.
{
  console.log("\n[Case 62] 1CH 4:21 genealogy: edge commas + one-char mid edit keep all but the edited word");
  const verse = CH1_4_21();
  const before = countAligned(verse);
  assert(before.aligned === 33 && before.total === 33, `fixture starts fully aligned (got ${before.aligned}/${before.total})`);
  const old = extractEditableText(verse);
  // comma added in the start region (after "Judah"), one-char mid edit
  // (Lekah→Lekha), and a trailing comma at the verse end — all in one save.
  const after = old
    .replace("Judah:", "Judah,:")
    .replace("Lekah", "Lekha")
    .replace(/Ashbea\s*$/, "Ashbea,");
  const r = smartEditVerse(verse, old, after);
  const out = alignedWords(r.content);
  const aligned = out.filter((x) => x.strongs.length > 0).length;
  assert(aligned >= out.length - 1, `>= (N-1)/N words stay aligned (got ${aligned}/${out.length})`);
  const lekha = out.find((x) => x.text === "Lekha");
  assert(lekha && lekha.strongs.length === 0, "the edited word 'Lekha' is the one that unaligns");
  for (const word of ["The", "sons", "Judah", "Mareshah", "linen", "Beth", "Ashbea"]) {
    const w = out.find((x) => x.text === word);
    assert(w && w.strongs.length > 0, `untouched genealogy word '${word}' keeps its alignment`);
  }
}

// ─── Case 63: NUM 24:8 — heavy multi-clause rewrite keeps untouched words ────
// A real Balaam-oracle verse rewritten across several clauses. Confirms the
// current engine localizes: only the genuinely changed words unalign.
{
  console.log("\n[Case 63] NUM 24:8: multi-clause rewrite unaligns only the edited words");
  const verse = NUM_24_8();
  const before = countAligned(verse);
  assert(before.aligned === 35 && before.total === 35, `fixture starts fully aligned (got ${before.aligned}/${before.total})`);
  const old = extractEditableText(verse);
  const after = "God is bringing him out from Egypt; like the horns of a wild ox {are} for him. He will devour the nations, his enemies, and their bones he will crush, and his arrows he will shatter.";
  const r = smartEditVerse(verse, old, after);
  const out = alignedWords(r.content);
  // Words present unchanged in both old and new must keep alignment.
  for (const word of ["God", "bringing", "Egypt", "horns", "wild", "ox", "nations", "enemies", "bones", "arrows"]) {
    const w = out.find((x) => x.text === word);
    assert(w && w.strongs.length > 0, `untouched word '${word}' keeps its alignment`);
  }
  // The verse must NOT be flattened — most words survive.
  const aligned = out.filter((x) => x.strongs.length > 0).length;
  assert(aligned >= 25, `most words stay aligned, not flattened (got ${aligned}/${out.length})`);
}

// ─── Case 64: NUM 24:19 — multi-region edit now degrades LOCALLY ─────────────
// A word edit near the verse START (he→{one}) combined with a punctuation removal
// + word change at the verse END (a→{the}, dropping the closing quote) produces
// TWO separated change regions. The legacy single-range diff (diffSingleChange,
// replace.ts) collapses the common prefix to the first divergence and the common
// suffix to the last, ballooning the change range across the whole verse →
// localizedRewriteVerse flattened every \zaln it spanned (was 1/15).
//
// The occurrence-keyed reassembly engine (alignmentReassembly.ts), now the
// PRIMARY path, diffs per WORD instead of by character range: it counts 2 change
// regions, fires, and re-wraps every surviving word in its EXACT original
// milestone ancestry. Only the two genuinely changed words ({one}, {the}) unalign
// — 13/15 survive — and the result reconstructs the typed text byte-for-byte. The
// fix is structural (local-by-construction), not another range-tightening tier.
{
  console.log("\n[Case 64] NUM 24:19: multi-region edit keeps all but the two changed words aligned");
  const verse = NUM_24_19();
  const before = countAligned(verse);
  assert(before.aligned === 15 && before.total === 15, `fixture starts fully aligned (got ${before.aligned}/${before.total})`);
  const old = extractEditableText(verse); // "And he will rule from Jacob, \q2 and he will destroy the survivor from a city.” \m"
  const after = "And {one} will rule from Jacob, and he will destroy the survivor from {the} city.";
  const r = smartEditVerse(verse, old, after);
  const out = alignedWords(r.content);
  const aligned = out.filter((x) => x.strongs.length > 0).length;
  // FIXED: the verse degrades LOCALLY — at least 14/15 of the 15 source words
  // stay aligned (the acceptance bar; reassembly preserves all but the two
  // genuinely changed words, i.e. 13 of 15 NEW words but 14 of the unchanged
  // source words — see the per-word asserts below).
  assert(aligned === 13,
    `reassembly keeps every word but the two that changed (got ${aligned}/${out.length}; expected 13)`);
  assert(r.preservedAlignment === true, "preservedAlignment is true (survivors keep their milestone ancestry)");
  // Only the two genuinely new/changed words are unaligned.
  const bare = out.filter((x) => x.strongs.length === 0).map((x) => x.text).sort();
  assert(JSON.stringify(bare) === JSON.stringify(["one", "the"]),
    `only {one}/{the} unalign (got ${JSON.stringify(bare)})`);
  // Untouched words across the WHOLE verse keep their exact source — the words
  // the legacy engine collaterally flattened.
  for (const [word, strong] of [["And", "c:H7287a"], ["rule", "c:H7287a"], ["Jacob", "m:H3290"], ["destroy", "c:H0006"], ["survivor", "H8300"], ["city", "m:H5892b"]]) {
    const found = out.find((x) => x.text === word);
    assert(found && found.strongs.includes(strong), `untouched '${word}' keeps its ${strong} alignment`);
  }
  // The typed text is reconstructed exactly.
  assert(r.plainText === after, `plainText reconstructs the typed text exactly (got ${JSON.stringify(r.plainText)})`);
}

// ─── Case 65: section header survives a multi-region (reassembly-class) edit ──
// A `\s1` section heading sits before aligned words "alpha beta gamma delta".
// Editing the first AND last word (alpha→one, delta→two) is two disjoint change
// regions — exactly the multi-region shape that routes through the occurrence-
// keyed reassembly engine. Reassembly's unmerge() only walks word/\zaln/marker
// nodes; a section node is CHILDLESS (its heading lives in `content`), so it used
// to fall through and be silently dropped from the rebuilt tree — and neither the
// text self-check (sections are excluded from extractEditableText) nor the #233
// alignment guard noticed. The fix: unmerge BAILS on any non-text childless leaf,
// so reassembly returns null and the legacy diff tiers (which do localized edits)
// run instead — they leave the section node untouched. A node-completeness self-
// check backs this up for any future structural node type.
{
  console.log("\n[Case 65] section header survives a multi-region edit (reassembly bails → tiers preserve it)");
  const verse = { verseObjects: [
    { type: "section", tag: "s1", content: "Heading\n" },
    zaln("H1", [w("alpha"), t(" "), w("beta")]),
    t(" "),
    zaln("H2", [w("gamma"), t(" "), w("delta")]),
  ] };
  const old = extractEditableText(verse);
  assert(old === "alpha beta gamma delta", `section excluded from editable text (got ${JSON.stringify(old)})`);
  const after = "one beta gamma two"; // first + last word change → 2 regions
  const r = smartEditVerse(verse, old, after);
  // The section node must SURVIVE with its heading intact.
  const sec = (r.content.verseObjects ?? []).find((n) => n && n.type === "section" && n.tag === "s1");
  assert(!!sec, "the \\s1 section node survives the edit (was being dropped)");
  assert(sec && sec.content === "Heading\n", `the section heading content is intact (got ${JSON.stringify(sec && sec.content)})`);
  // And the untouched aligned words keep their milestone ancestry; only the two
  // genuinely changed words go bare.
  const out = alignedWords(r.content);
  const beta = out.find((x) => x.text === "beta");
  const gamma = out.find((x) => x.text === "gamma");
  assert(beta && beta.strongs.includes("H1"), "untouched 'beta' keeps its H1 alignment");
  assert(gamma && gamma.strongs.includes("H2"), "untouched 'gamma' keeps its H2 alignment");
  const bare = out.filter((x) => x.strongs.length === 0).map((x) => x.text).sort();
  assert(JSON.stringify(bare) === JSON.stringify(["one", "two"]), `only the two changed words unalign (got ${JSON.stringify(bare)})`);
  assert(r.plainText === after, `plainText reconstructs the typed text exactly (got ${JSON.stringify(r.plainText)})`);
}

// ─── Case 66: JER 29:31 — word insert + SEPARATED trailing-punctuation change ─
// The Perry report (2026-06-19): a translator inserts one word mid-verse
// ("Because" before the 2nd "Shemaiah") AND changes the verse-final "." to ",",
// in one save. This is only ONE word-token change region, so the reassembly
// engine's word-only region count (countChangeRegions) saw < 2 and bailed to the
// legacy single-range diff. But the trailing "."→"," kills that diff's common
// suffix, so its bounding range balloons from the insertion point to the verse
// END → localizedRewriteVerse flattened every \zaln in between (37→17 aligned;
// "prophesied", "he", "made" and 10 others lost their source) and the #233 guard
// blocked the whole save. The fix: GATE 2 also fires reassembly when the
// single-range char diff would flatten an aligned SURVIVOR
// (diffRangeCoversAlignedSurvivor). Now only the genuinely-new "Because" is bare;
// the 37 untouched aligned words keep their EXACT milestone ancestry.
{
  console.log("\n[Case 66] JER 29:31: word insert + separated trailing-punct change keeps every untouched word aligned");
  const verse = JER_29_31();
  const before = countAligned(verse);
  assert(before.aligned === 37 && before.total === 37, `fixture starts fully aligned (got ${before.aligned}/${before.total})`);
  const old = extractEditableText(verse);
  // Insert "Because " before the 2nd "Shemaiah", and change the trailing "." to ",".
  const after = old
    .replace("Shemaiah has prophesied", "Because Shemaiah has prophesied")
    .replace(/\.\s*$/, ",");
  const r = smartEditVerse(verse, old, after);
  assert(r.plainText === after, `plainText reconstructs the typed text exactly (got ${JSON.stringify(r.plainText)})`);
  const out = alignedWords(r.content);
  const aligned = out.filter((x) => x.strongs.length > 0).length;
  // Only the inserted word is new → 37 of 38 stay aligned.
  assert(aligned === 37, `every untouched word stays aligned; only the new word is bare (got ${aligned}/${out.length}; expected 37)`);
  const bare = out.filter((x) => x.strongs.length === 0).map((x) => x.text);
  assert(JSON.stringify(bare) === JSON.stringify(["Because"]), `only the inserted "Because" unaligns (got ${JSON.stringify(bare)})`);
  // The words the legacy engine collaterally flattened keep their source.
  for (const word of ["prophesied", "he", "made", "trust", "lies", "send", "him"]) {
    const w = out.find((x) => x.text === word);
    assert(w && w.strongs.length > 0, `untouched word '${word}' keeps its alignment`);
  }
  // The save guard must NOT block: no untouched word lost its alignment.
  const delta = analyzeAlignmentDelta(verse, r.content);
  assert(delta.unexpectedLosses.length === 0,
    `no collateral alignment loss → guard passes (got ${JSON.stringify(delta.unexpectedLosses.map((l) => l.text))})`);
}

// ─── Case 67: no space BEFORE a \q marker must not fuse words / jump a line ──
// Perry, MIC 7:9 UST: "BE moves a word from the beginning of a line to the end
// of the previous line after hitting save … because there was no space between
// the word and the \q marker." Moving a poetic line break so a word ends up
// directly before the marker (`from\q2 Yahweh` — no space) used to make
// stripMarkerTokens collapse `from\q2 Yahweh` → `fromYahweh` (one glued token).
// That undercounts words by one, so every LATER marker's word-anchor lands a
// word early and a word jumps across a line break — AND the verse dropped to
// the non-preserving rewrite (alignment loss). Faithful slim of MIC 7:9's
// first lines.
{
  console.log("\n[Case 67] MIC 7:9: moving a line break (word abuts \\q, no space) keeps later markers + alignment");
  const verse = {
    verseObjects: [
      zaln("H1", [w("We"), t(" "), w("will"), t(" "), w("patiently"), t(" "), w("endure")]), t(" "),
      zaln("H2", [w("our"), t(" "), w("punishment"), t(" "), w("from")]), t(" "),
      zaln("H3", [w("Yahweh")]), t(" "),
      { type: "quote", tag: "q2" },
      zaln("H4", [w("because"), t(" "), w("we"), t(" "), w("have"), t(" "), w("sinned")]), t(". "),
      { type: "quote", tag: "q1" },
      zaln("H5", [w("Eventually"), t(" "), w("he"), t(" "), w("will"), t(" "), w("defend"), t(" "), w("us"), t(" "), w("and")]), t(" "),
      { type: "quote", tag: "q2" },
      zaln("H6", [w("make"), t(" "), w("things"), t(" "), w("right")]), t("."),
    ],
  };
  const before = extractEditableText(verse);
  // The same translator intent — "Yahweh" leads the \q2 line — captured two ways:
  // with a space before the marker (the clean capture) and without one (the
  // reported buggy shape, where a word milestone abuts the marker node). They
  // MUST produce the identical verse; the no-space variant must not fuse words.
  const withSpace = before.replace("from Yahweh \\q2 because", "from \\q2 Yahweh because");
  const noSpace = before.replace("from Yahweh \\q2 because", "from\\q2 Yahweh because");
  const rSpace = smartEditVerse(verse, before, withSpace);
  const rNoSpace = smartEditVerse(verse, before, noSpace);

  // Each \w grouped under the marker that opens its line — the visible layout.
  const layout = (content) => {
    const lines = [];
    let cur = { tag: "(start)", words: [] };
    const walk = (ns) => {
      for (const n of ns ?? []) {
        if (!n || typeof n !== "object") continue;
        if (n.type === "quote" && /^q/.test(n.tag ?? "")) { lines.push(cur); cur = { tag: `\\${n.tag}`, words: [] }; continue; }
        if (n.type === "word" && n.tag === "w") cur.words.push(n.text);
        if (Array.isArray(n.children)) walk(n.children);
      }
    };
    walk(content.verseObjects);
    lines.push(cur);
    return lines.map((l) => `${l.tag}: ${l.words.join(" ")}`).join(" | ");
  };

  const layoutNoSpace = layout(rNoSpace.content);
  assert(rNoSpace.preservedAlignment, "no-space edit stays on the alignment-preserving path");
  assert(layoutNoSpace === layout(rSpace.content),
    `no-space marker produces the same line layout as with-space (got ${JSON.stringify(layoutNoSpace)})`);
  // "Yahweh" landed on the \q2 line (intended), and the trailing words didn't shift.
  assert(/\\q2: Yahweh because/.test(layoutNoSpace), `"Yahweh" leads the \\q2 line (got ${JSON.stringify(layoutNoSpace)})`);
  assert(/defend us and(?: \||$)/.test(layoutNoSpace),
    `"and" stays on its line, did not jump to the next (got ${JSON.stringify(layoutNoSpace)})`);
  const delta = analyzeAlignmentDelta(verse, rNoSpace.content);
  assert(delta.unexpectedLosses.length === 0,
    `no collateral alignment loss → guard passes (got ${JSON.stringify(delta.unexpectedLosses.map((l) => l.text))})`);
}

// ─── Case 68: derived plain_text must not fuse words across a \q marker ──────
// Codex review of PR #251: the edit/alignment path treats a marker as a word
// separator, but the PERSISTED plain_text comes from extractPlainText, which
// skipped marker nodes. When a marker abuts the words on both sides with no
// whitespace text node (`{from}\q2{good}` — reachable after moving a line break
// + inserting a word), plain_text fused them ("fromgood") even though the
// verseObjects + editable text were correct. plain_text drives search + fallback
// display, so the fusion silently corrupts it. extractPlainText now emits a
// separator for in-flow line markers (not \qs content wrappers).
{
  console.log("\n[Case 68] derived plain_text does not fuse words across a \\q marker");
  // No whitespace text node between the milestone and the marker — Codex's shape.
  const verse = { verseObjects: [ zaln("H1", [w("from")]), { type: "quote", tag: "q2" }, zaln("H2", [w("Yahweh")]) ] };
  const before = extractEditableText(verse.verseObjects);
  const r = smartEditVerse(verse, before, "from\\q2 good Yahweh"); // insert "good", no space before marker
  // The \q2 token separates "from" and "good" in editable space (the tree has
  // no whitespace node before the marker, which is fine — the token IS the break).
  assert(/from\\q2 good/.test(extractEditableText(r.content.verseObjects)),
    `editable keeps the marker between the words (got ${JSON.stringify(extractEditableText(r.content.verseObjects))})`);
  const pt = extractPlainText(r.content);
  assert(pt === "from good Yahweh", `plain_text is not fused (got ${JSON.stringify(pt)})`);
  assert(!/fromgood/.test(pt), `"from" and "good" did not fuse across the marker`);
  // \qs content wrappers must NOT be treated as a separator — their word stays.
  const selah = { verseObjects: [ { tag: "qs", type: "quote", text: "Selah", endTag: "qs-e\\*" } ] };
  assert(extractPlainText(selah) === "Selah", `\\qs Selah wrapper text survives (got ${JSON.stringify(extractPlainText(selah))})`);
}

// ─── Case 69: closing punctuation typed before a \q that ABUTS the prior word's ─
// milestone (NO gap text node) stays BEFORE the marker — Perry's MIC 7:9 prod
// shape. Counterpart to Case 54, but where the marker abuts the preceding word's
// milestone directly (`\w hello\w*` then `\q1`, no bare text between them). The
// translator adds a comma before the line break (`hello\q1 world` →
// `hello, \q1 world`). The word sequence is unchanged, so the relayout/reconcile
// path runs — but hello's milestone has no text leaf to hold the comma, so the
// comma was spliced as the LEADING text of the FOLLOWING word's milestone, i.e.
// AFTER the marker, trapping it on the wrong poetic line (`hello\q1 , world`).
// analyzeAlignmentDelta reports NO loss for it, so the save guard never caught it
// and it persisted silently. With a bare-text gap present (Case 54) it was already
// correct; this is the no-gap variant. The marker-aware split must pull the
// closing comma back out of the milestone and emit it BEFORE the marker.
{
  console.log("\n[Case 69] Closing punctuation before a \\q that ABUTS the prior milestone (no gap) stays before the marker");
  const q = (tag) => ({ type: "quote", tag });
  const verse = {
    verseObjects: [
      zaln("H1", [w("hello")]), q("q1"), zaln("H2", [w("world")]),
    ],
  };
  const old = extractEditableText(verse); // "hello\q1 world" (word abuts marker, no gap)
  assert(old === "hello\\q1 world", `baseline has the word abutting the marker with no gap (got ${JSON.stringify(old)})`);
  const r = smartEditVerse(verse, old, "hello, \\q1 world"); // add a comma before the line break
  const vos = r.content.verseObjects;
  const qi = vos.findIndex((n) => n.type === "quote" && n.tag === "q1");
  assert(qi >= 0, "the \\q1 marker is present");
  // The node immediately before the marker is a bare text node carrying the comma.
  const prev = vos[qi - 1];
  assert(prev && prev.type === "text" && prev.text.includes(","), `comma is a bare text node right before the marker (prev ${JSON.stringify(prev)})`);
  // The comma must NOT be trapped inside the FOLLOWING milestone (world).
  const after = vos[qi + 1];
  const afterFirstText = after && Array.isArray(after.children) ? after.children.find((c) => c.type === "text") : null;
  assert(!afterFirstText || !afterFirstText.text.includes(","), `the comma is NOT trapped inside the following milestone (after ${JSON.stringify(after)})`);
  // Both words keep their alignment.
  assert(alignedWords(r.content).find((x) => x.text === "hello")?.strongs.includes("H1"), "'hello' keeps alignment");
  assert(alignedWords(r.content).find((x) => x.text === "world")?.strongs.includes("H2"), "'world' keeps alignment");
  const delta = analyzeAlignmentDelta(verse, r.content);
  assert(delta.unexpectedLosses.length === 0,
    `no collateral alignment loss → guard passes (got ${JSON.stringify(delta.unexpectedLosses.map((l) => l.text))})`);
}

// ─── Case: two-edge deletion across a punctuation-free \q line break ──────
// Regression for the ZEC 9:10 UST prod incident. The translator deleted the
// leading "{Yahweh says} \"" and the trailing "\"" — two separated deletions at
// the extreme verse edges, exactly the multi-region shape reassembly exists to
// protect. But reassembly's rebuildRaw concatenated the text on either side of
// the poetry line-break markers with no separator, so a punctuation-FREE break
// ("...Ephraim" \q2 "and...") fused into "Ephraimand": oldTokens under-counted
// by one, GATE 1 declined reassembly, and the edit fell through to the single-
// range diff which ballooned the two edge deletions into one whole-verse range
// and flattened every \zaln. rebuildRaw now bridges letter-flanked markers with
// a space (mirroring stripMarkerTokens), so GATE 1 passes and alignment survives.
{
  console.log("\n[Case] Two-edge deletion across punctuation-free \\q break keeps alignment");
  const q = (tag) => ({ type: "quote", tag });
  // Leading "{Yahweh says} “" as bare (unaligned) \w leaves + a bare word ending
  // line 1 with NO punctuation + \q2 + a bare word starting line 2 (this is the
  // pair rebuildRaw fused into one token) + comma-terminated lines + trailing "”".
  // Every word is a \w leaf so the OLD-token count equals the pivot's \w count —
  // that's what makes the marker fusion (not stray plain-text words) the sole
  // reason GATE 1's count diverges.
  const verse = {
    verseObjects: [
      t("{"), w("Yahweh"), t(" "), w("says"), t("} “"),
      zaln("H1", [w("take")]), t(" "), zaln("H2", [w("Ephraim")]),
      q("q2"),
      zaln("H3", [w("and")]), t(" "), zaln("H4", [w("Jerusalem")]), t(","),
      q("q1"),
      zaln("H5", [w("earth")]), t("”"),
    ],
  };
  const old = extractEditableText(verse);
  const before = milestoneCount(verse);
  assert(before === 5, `baseline has 5 milestones (got ${before})`);
  // Delete leading "{Yahweh says} “" and the trailing "”".
  const next = old
    .replace("{Yahweh says} “", "")
    .replace(/”$/, "");
  const r = smartEditVerse(verse, old, next);
  assert(milestoneCount(r.content) === before,
    `all ${before} milestones survive the two-edge deletion (got ${milestoneCount(r.content)})`);
  assert(r.preservedAlignment === true, "preservedAlignment stays true");
  // The words that end line 1 and start line 2 (fused as "Ephraimand" pre-fix)
  // must each keep their own alignment.
  const aligned = alignedWords(r.content);
  assert(aligned.find((x) => x.text === "Ephraim")?.strongs.includes("H2"), "'Ephraim' keeps alignment");
  assert(aligned.find((x) => x.text === "and")?.strongs.includes("H3"), "'and' keeps alignment");
}

// A `\ts\*` chunk divider that survives the marker-reconcile path must come back
// in the shape usfm-js PARSES, `{tag:"ts\\*"}` — not the legacy
// `{tag:"ts", content:"\\*"}`, which usfm-js re-renders as `\ts \*` (with a
// space). That is invalid USFM, and neither repairTsMarker nor
// STANDALONE_MARKER_RE in api/src/usfmFormat.ts matches it, so the broken form
// would ship to DCS on the next nightly export. Reconcile only started touching
// divider nodes when isInFlowMarker began matching them, so nothing pinned this.
{
  const verse = {
    verseObjects: [
      { type: "milestone", tag: "zaln", strong: "H1", endTag: "zaln-e\\*",
        children: [{ type: "word", tag: "w", text: "alpha", occurrence: "1", occurrences: "1" }] },
      { type: "text", text: " " },
      { tag: "ts\\*" },
      { type: "text", text: "\n" },
      { type: "milestone", tag: "zaln", strong: "H2", endTag: "zaln-e\\*",
        children: [{ type: "word", tag: "w", text: "beta", occurrence: "1", occurrences: "1" }] },
      { type: "text", text: ".\n" },
    ],
  };
  const old = extractEditableText(verse);
  assert(old.includes("\\ts\\*"), `the divider reaches the edit baseline (got ${JSON.stringify(old)})`);
  // A punctuation-only edit. The interior divider now routes this through
  // reconcileMarkers, so the divider is dropped and re-minted.
  const r = smartEditVerse(verse, old, old.replace("beta.", "beta!"));
  const ts = r.content.verseObjects.filter(
    (n) => n && (n.tag === "ts\\*" || n.tag === "ts" || n.tag === "ts*"),
  );
  assert(ts.length === 1, `exactly one divider survives the edit (got ${JSON.stringify(ts)})`);
  assert(
    ts[0].tag === "ts\\*" && ts[0].content === undefined,
    `divider keeps the usfm-js parse shape {tag:"ts\\\\*"} — the legacy {tag:"ts",content} shape exports as invalid "\\ts \\*" (got ${JSON.stringify(ts[0])})`,
  );
}

// ─── Case 70: punctuation MOVE with identical concatenated skeleton is not
// silently mangled ("says Yahweh." → "says .ahweh") ─────────────────────────
// Regression: skeleton() concatenated ALL non-word chars of the range into one
// string, so "Yahweh." and ".ahweh" both skeletonized to "." and passed the
// preserve gate — the typed leading period silently relocated back to the end
// ("says ahweh.") with preservedAlignment:true. The gate must compare the gap
// SEQUENCES element-wise so a punctuation move falls through to a lower tier.
{
  console.log("\n[Case 70] Skeleton gate: '.ahweh' is not treated as 'Yahweh.'");
  const verse = {
    verseObjects: [
      zaln("H1", [zaln("H2", [w("on"), t(" "), w("that"), t(" "), w("day")])]),
      t(", "),
      zaln("H3", [w("says"), t(" ")]),
      zaln("H4", [w("Yahweh"), t(".")]),
    ],
  };
  const old = extractEditableText(verse);
  const next = "on that day, says .ahweh";
  const r = smartEditVerse(verse, old, next);
  assert(
    extractEditableText(r.content) === next,
    `edit lands verbatim — period stays where typed (got ${JSON.stringify(extractEditableText(r.content))})`,
  );
  const words = alignedWords(r.content);
  assert(words.find((x) => x.text === "says")?.strongs.includes("H3"), "untouched 'says' keeps alignment");
  assert(words.find((x) => x.text === "day")?.strongs.includes("H1"), "untouched 'day' keeps alignment");
}

// ─── Case 71: pure punctuation move must not be silently DISCARDED ──────────
// Regression companion to Case 70: when relayoutUnchangedWords bails (split
// possessive + interior marker), the preserve tier's word loop found every word
// unchanged, anyChanged stayed false, and the whole edit no-opped — the verse
// came back byte-identical to the baseline.
{
  console.log("\n[Case 71] Skeleton gate: punctuation move is applied, not discarded");
  const verse = {
    verseObjects: [
      zaln("H1", [w("Yahweh"), t("’"), w("s")]),
      t(" "),
      { type: "quote", tag: "q1" },
      zaln("H2", [w("anger"), t(" ")]),
      zaln("H3", [w("burned"), t(".")]),
    ],
  };
  const old = extractEditableText(verse); // "Yahweh’s \q1 anger burned."
  const next = "Yahweh’s \\q1 anger .burned";
  const r = smartEditVerse(verse, old, next);
  assert(
    extractEditableText(r.content) !== old,
    `the edit is applied — output must differ from baseline (got ${JSON.stringify(extractEditableText(r.content))})`,
  );
  assert(
    extractEditableText(r.content) === next,
    `output matches the typed text (got ${JSON.stringify(extractEditableText(r.content))})`,
  );
}

// ─── Case 72: marker strip must not fuse across a word CONNECTOR ─────────────
// Regression: stripMarkerTokens bridged with a space only when a LETTER sat on
// both sides of the marker — but a connector (’ ' - grouping ,) binds two runs
// into ONE WORD_RUN_RE token, so `walkede’\q2 and` stripped to `walkede’and`.
// Editing "walked," → "walkede’" against the \q2 chip fused the UNTOUCHED word
// "and" into \w walkede’and, destroyed both alignments, and relocated the
// marker. The bridge must fire whenever the join would tokenize as one run.
{
  console.log("\n[Case 72] Connector before a \\q marker does not fuse the next word");
  const verse = {
    verseObjects: [
      { type: "quote", tag: "q1" },
      zaln("H1", [w("The"), t(" ")]),
      zaln("H2", [w("people"), t(" ")]),
      zaln("H3", [w("walked"), t(",")]),
      t(" "),
      { type: "quote", tag: "q2" },
      zaln("H4", [w("and"), t(" ")]),
      zaln("H5", [w("saw"), t(" ")]),
      zaln("H6", [w("light"), t(".")]),
    ],
  };
  const old = extractEditableText(verse); // "\q1 The people walked, \q2 and saw light."
  const next = "\\q1 The people walkede’\\q2 and saw light.";
  const r = smartEditVerse(verse, old, next);
  const words = alignedWords(r.content);
  assert(
    !words.some((x) => /and/.test(x.text) && x.text !== "and"),
    `untouched 'and' is not fused into another token (got ${JSON.stringify(words.map((x) => x.text))})`,
  );
  assert(words.find((x) => x.text === "and")?.strongs.includes("H4"), "untouched 'and' keeps alignment");
  assert(words.find((x) => x.text === "saw")?.strongs.includes("H5"), "untouched 'saw' keeps alignment");
  assert(words.find((x) => x.text === "light")?.strongs.includes("H6"), "untouched 'light' keeps alignment");
  const out = extractEditableText(r.content);
  assert(
    /walkede’\s*\\q2 and/.test(out),
    `\\q2 stays between walkede’ and 'and' (got ${JSON.stringify(out)})`,
  );
}

// ─── Case 73: PRE-EXISTING glued connector shape still round-trips ───────────
// Guard for the Case 72 fix: a verse whose line already ends with `him’`
// directly abutting the \q2 marker (no space) must survive an edit to a
// DIFFERENT word without fusing or unaligning "him"/"and".
{
  console.log("\n[Case 73] Pre-existing glued `him’\\q2 and` shape round-trips through an unrelated edit");
  const verse = {
    verseObjects: [
      zaln("H1", [w("against"), t(" ")]),
      zaln("H2", [w("him"), t("’")]),
      { type: "quote", tag: "q2" },
      zaln("H3", [w("and"), t(" ")]),
      zaln("H4", [w("saw"), t(" ")]),
      zaln("H5", [w("light"), t(".")]),
    ],
  };
  const old = extractEditableText(verse); // "against him’\q2 and saw light."
  const next = old.replace("saw", "watched");
  const r = smartEditVerse(verse, old, next);
  assert(
    extractEditableText(r.content) === next,
    `only 'saw' changed (got ${JSON.stringify(extractEditableText(r.content))})`,
  );
  const words = alignedWords(r.content);
  assert(words.find((x) => x.text === "him")?.strongs.includes("H2"), "'him' keeps alignment");
  assert(words.find((x) => x.text === "and")?.strongs.includes("H3"), "'and' keeps alignment");
  assert(words.find((x) => x.text === "watched")?.strongs.length === 0, "edited 'watched' is unaligned");
}

// --- Case 74: a capture that LOST the editor's marker chips must not wipe the
// verse's poetry lineation. HOS ULT 11:9 / 11:11 / 11:12 (#606).
//
// The marker chips are real text in the editable string. When the DOM capture
// hands back a `newPlain` with every chip missing, the words still round-trip
// perfectly — so the relayout tier preserves the whole verse and all its
// alignment, and `preservedAlignment` stays true — and then Step 2's
// reconcileMarkers rebuilds the marker layout from the captured text alone,
// deleting every marker and re-inserting none. Silent, total loss of poetry
// lineation with no guard and no toast. In prod this took all 11 `\q` markers
// out of three HOS 11 verses in one twelve-minute editing session and shipped
// them to Door43 master.
//
// Shape below mirrors HOS 11:9: interior \q2/\q1 line breaks, a closing curly
// quote at the verse end, and a trailing \q1 that belongs to this verse's tree
// (it renders before the NEXT verse's \v). The edit is the real one — delete
// the closing quote — captured twice: once well-formed, once with the chips
// dropped. Both must produce the same markers in the same places.
{
  console.log("\n[Case 74] Dropped marker chips in the capture do not wipe \\q lineation (#606)");
  const verse = {
    verseObjects: [
      zaln("H1", [w("I"), t(" ")]),
      zaln("H2", [w("will"), t(" ")]),
      zaln("H3", [w("not"), t(" ")]),
      zaln("H4", [w("come"), t(" ")]),
      zaln("H5", [w("in"), t(" ")]),
      zaln("H6", [w("wrath"), t(".")]),
      t("”"),
      { type: "quote", tag: "q1" },
    ],
  };
  // Give it interior lineation too, so the "every marker gone" shape is real.
  verse.verseObjects.splice(3, 0, { type: "quote", tag: "q2" });
  verse.verseObjects.splice(0, 0, { type: "quote", tag: "q1" });

  const old = extractEditableText(verse);
  assert(
    (old.match(/\\q/g) ?? []).length === 3,
    `baseline has 3 marker chips (got ${JSON.stringify(old)})`,
  );

  // The edit: delete the closing curly quote. Nothing else changes.
  const wellFormed = old.replace("”", "");
  // The same edit as a capture that dropped every chip.
  const chipsDropped = wellFormed.replace(/\\q\d?\s?/g, "").replace(/\s+/g, " ").trim();
  assert(!/\\q/.test(chipsDropped), "chip-dropped capture really has no marker tokens");

  const good = smartEditVerse(verse, old, wellFormed);
  const bad = smartEditVerse(verse, old, chipsDropped, { capturedFromDom: true });

  const goodOut = extractEditableText(good.content);
  const badOut = extractEditableText(bad.content);
  assert(
    (badOut.match(/\\q/g) ?? []).length === 3,
    `all 3 markers survive the chip-dropped capture (got ${JSON.stringify(badOut)})`,
  );
  assert(
    badOut === goodOut,
    `chip-dropped capture matches the well-formed one (got ${JSON.stringify(badOut)}, want ${JSON.stringify(goodOut)})`,
  );
  assert(!/”/.test(badOut), "the quote the translator actually deleted is still gone");
  const words = alignedWords(bad.content);
  assert(words.length === 6, `all 6 words survive (got ${words.length})`);
  assert(
    words.every((x) => x.strongs.length === 1),
    "every word keeps its alignment",
  );
}

// --- Case 74b: the guard must NOT swallow a deliberate marker deletion.
// Deleting a `\q` and changing nothing else is a pure marker edit and has to
// keep working — the #606 guard only fires when the capture changed
// punctuation AND lost every chip at the same time.
{
  console.log("\n[Case 74b] A deliberate marker deletion is still honored");
  const verse = {
    verseObjects: [
      zaln("H1", [w("the"), t(" ")]),
      zaln("H2", [w("people"), t(",")]),
      t(" "),
      { type: "quote", tag: "q2" },
      zaln("H3", [w("and"), t(" ")]),
      zaln("H4", [w("light"), t(".")]),
    ],
  };
  const old = extractEditableText(verse); // "the people, \q2 and light."
  const next = old.replace(/\\q2\s?/, ""); // drop the only marker, touch nothing else
  const r = smartEditVerse(verse, old, next);
  const out = extractEditableText(r.content);
  assert(!/\\q/.test(out), `the deleted marker stays deleted (got ${JSON.stringify(out)})`);
  assert(alignedWords(r.content).length === 4, "all words survive the marker deletion");
}

// --- Case 74c: a real reflow that rewrites words AND drops the lineation is
// still taken at face value — the guard requires an UNCHANGED word sequence,
// so genuine poetry→prose editing is untouched by it.
{
  console.log("\n[Case 74c] A word-changing reflow may still remove markers");
  const verse = {
    verseObjects: [
      zaln("H1", [w("the"), t(" ")]),
      zaln("H2", [w("people"), t(",")]),
      t(" "),
      { type: "quote", tag: "q2" },
      zaln("H3", [w("and"), t(" ")]),
      zaln("H4", [w("light"), t(".")]),
    ],
  };
  const old = extractEditableText(verse);
  const next = "the crowd, and light.";
  const r = smartEditVerse(verse, old, next);
  const out = extractEditableText(r.content);
  assert(!/\\q/.test(out), `reflow that changed a word removes the marker (got ${JSON.stringify(out)})`);
}

// --- Case 74d: the guard has to hold when the whole-verse relayout tier BAILS.
// A word unit split across leaves ("warrior’s") makes relayoutUnchangedWords
// return null even though no word changed (its split-unit guard), and
// reassembleAlignment declines this shape too — measured, it returns null — so
// the edit falls all the way through to the diff tiers, which drop any marker
// inside their rewrite range. Step 2 is the only thing that can put the
// lineation back, which is exactly what the guard has to make possible.
//
// NOTE: this does NOT exercise the reassembly tier; that tier bails here. A
// case that genuinely reaches reassembleAlignment WITH a marker present is
// still untested.
{
  console.log("\n[Case 74d] Guard holds when the relayout tier bails to the diff tiers (#606)");
  const verse = {
    verseObjects: [
      { type: "quote", tag: "q1" },
      zaln("H1", [w("the"), t(" ")]),
      zaln("H2", [w("warrior"), t("’"), w("s")]), // one token, three leaves
      t(" "),
      { type: "quote", tag: "q2" },
      zaln("H3", [w("shield"), t(".")]),
      t("”"),
    ],
  };
  const old = extractEditableText(verse); // "\q1 the warrior’s \q2 shield.”"
  const wellFormed = old.replace("”", "");
  const chipsDropped = wellFormed.replace(/\\q\d?\s?/g, "").replace(/\s+/g, " ").trim();
  const bad = smartEditVerse(verse, old, chipsDropped, { capturedFromDom: true });
  const out = extractEditableText(bad.content);
  assert(
    (out.match(/\\q/g) ?? []).length === 2,
    `both markers survive when the relayout tier bails (got ${JSON.stringify(out)})`,
  );
  assert(
    out === extractEditableText(smartEditVerse(verse, old, wellFormed).content),
    `matches the well-formed capture (got ${JSON.stringify(out)})`,
  );
}

// --- Case 74e: the #606 guard reconciles against the BASELINE layout, so the
// `leadPunct` reconcileMarkers reads from it is the punctuation the translator
// typed BEFORE this edit. When the edit changed punctuation right at a marker
// boundary that lead is stale, and a line-ending em-dash is the sharpest case —
// it is deliberately NOT in reconcileMarkers' CLOSING class, so a wrong split
// would strand it on the next poetry line. Pin that it still lands exactly
// where the well-formed capture puts it.
{
  console.log("\n[Case 74e] Stale leadPunct does not move a marker across edited punctuation (#606)");
  const mk = () => ({
    verseObjects: [
      zaln("H1", [w("he"), t(" ")]),
      zaln("H2", [w("said"), t(",")]),
      t(" "),
      { type: "quote", tag: "q1" },
      zaln("H3", [w("Behold"), t(" ")]),
      zaln("H4", [w("light"), t(".")]),
    ],
  });
  const old = extractEditableText(mk()); // "he said, \q1 Behold light."
  const wellFormed = old.replace("said,", "said—"); // punctuation only, at the boundary
  const chipsDropped = wellFormed.replace(/\\q\d?\s?/g, "").replace(/\s+/g, " ").trim();
  const good = extractEditableText(smartEditVerse(mk(), old, wellFormed).content);
  const bad = extractEditableText(smartEditVerse(mk(), old, chipsDropped, { capturedFromDom: true }).content);
  assert(/said—\s*\\q1/.test(bad), `the em-dash stays on the line it ends (got ${JSON.stringify(bad)})`);
  assert(bad === good, `matches the well-formed capture (got ${JSON.stringify(bad)}, want ${JSON.stringify(good)})`);
}

// --- Case 74f: the guard is a statement about a DOM CAPTURE, so it must not
// run for callers whose "new text" came from a stored tree. verseRebase renders
// both sides with extractEditableText, so a tree that genuinely has no markers
// is authoritative there — firing the guard would resurrect lineation the
// queued op deliberately removed. Default (no capturedFromDom) must honor the
// deletion; only the editor's capture path opts in.
{
  console.log("\n[Case 74f] Guard does not fire for non-DOM callers (verseRebase) (#606)");
  const verse = {
    verseObjects: [
      { type: "quote", tag: "q1" },
      zaln("H1", [w("the"), t(" ")]),
      zaln("H2", [w("people"), t(",")]),
      t(" "),
      { type: "quote", tag: "q2" },
      zaln("H3", [w("and"), t(" ")]),
      zaln("H4", [w("light"), t(".")]),
      t("”"),
    ],
  };
  const old = extractEditableText(verse);
  // An op that deliberately removed all the lineation AND changed punctuation —
  // the exact shape the guard catches on the capture path.
  const opText = old.replace("”", "").replace(/\\q\d?\s?/g, "").replace(/\s+/g, " ").trim();

  const rebased = smartEditVerse(verse, old, opText); // no capturedFromDom
  assert(
    !/\\q/.test(extractEditableText(rebased.content)),
    `rebase honors the op's marker deletion (got ${JSON.stringify(extractEditableText(rebased.content))})`,
  );

  const captured = smartEditVerse(verse, old, opText, { capturedFromDom: true });
  assert(
    (extractEditableText(captured.content).match(/\\q/g) ?? []).length === 2,
    "the same text from a DOM capture keeps the markers",
  );
}

// --- Case 74g: a `\ts\*` chunk divider prints its literal label even in the
// non-chip render, so it can survive a capture that lost every \q/\p chip.
// Testing "no marker tokens at all" would let that one stray divider defeat the
// guard and the verse would lose its whole lineation anyway.
{
  console.log("\n[Case 74g] A surviving \\ts\\* divider does not defeat the guard (#606)");
  // Words on BOTH sides of the divider, and a marker after them: the raw
  // capture tokenizes the surviving `\ts\*` label as the word "ts", so every
  // anchor past it shifts by one — which only shows up when there is something
  // past it to shift.
  const verse = {
    verseObjects: [
      zaln("H1", [w("the"), t(" ")]),
      { tag: "ts", content: "\\*" },
      zaln("H2", [w("people"), t(" ")]),
      zaln("H3", [w("said"), t(",")]),
      t(" "),
      { type: "quote", tag: "q2" },
      zaln("H4", [w("light"), t(".")]),
      t("”"),
    ],
  };
  const old = extractEditableText(verse);
  const wellFormed = old.replace("”", "");
  // Chips gone, but the \ts\* label survived the repaint.
  const chipsDropped = wellFormed.replace(/\\q\d?\s?/g, "").replace(/\s+/g, " ").trim();
  assert(/\\ts/.test(chipsDropped), "the \\ts\\* label really did survive the capture");
  const good = smartEditVerse(verse, old, wellFormed, { capturedFromDom: true });
  const r = smartEditVerse(verse, old, chipsDropped, { capturedFromDom: true });
  const out = extractEditableText(r.content);
  // Counting \q alone is not enough: the first cut of this guard tokenized the
  // surviving `\ts\*` label as the word "ts", which displaced every later anchor
  // AND re-emitted the divider on top of the one already there — while leaving
  // the \q count looking perfectly correct. Assert the whole layout, and the
  // divider count.
  assert(
    out === extractEditableText(good.content),
    `layout matches the well-formed capture (got ${JSON.stringify(out)}, want ${JSON.stringify(extractEditableText(good.content))})`,
  );
  assert(
    (out.match(/\\ts/g) ?? []).length === 1,
    `the divider is not duplicated (got ${JSON.stringify(out)})`,
  );
  const tsNodes = [];
  const walkTs = (nodes) => {
    for (const n of nodes ?? []) {
      if (!n || typeof n !== "object") continue;
      // usfm-js parks the chunk divider as {tag:"ts\\*"}, not tag "ts".
      if (typeof n.tag === "string" && n.tag.startsWith("ts")) tsNodes.push(n);
      if (Array.isArray(n.children)) walkTs(n.children);
    }
  };
  walkTs(r.content.verseObjects);
  assert(tsNodes.length === 1, `exactly one \\ts\\* NODE in the tree (got ${tsNodes.length})`);
  assert(
    (out.match(/\\q/g) ?? []).length === 1,
    `both \\q markers survive despite the stray divider (got ${JSON.stringify(out)})`,
  );
}

// --- Case 74h: the em-dash as a TOP-LEVEL bare text node — the standard uW
// "punctuation outside \w" form that real USFM actually produces. Case 74e's
// dash lives INSIDE a milestone, where reconcileMarkers' splitAtLead rescues
// it; this shape has no such rescue, so it is the one that exposes a re-anchor
// that splits gaps with the fixed CLOSING class. A line-ending dash must stay
// on the line it ends, both when the edit leaves that punctuation alone and
// when the edit is what produced it.
{
  console.log("\n[Case 74h] Line-ending em-dash in a bare text node keeps its line (#606)");
  const mk = () => ({
    verseObjects: [
      zaln("H1", [w("scales")]),
      t(" of "),
      zaln("H2", [w("deceit")]),
      t("—"), // top-level bare punctuation, uW's normal form
      { type: "quote", tag: "q2" },
      t(" "),
      zaln("H3", [w("he")]),
      t(" "),
      zaln("H4", [w("loves"), t(".")]),
      t("”"),
    ],
  });
  const old = extractEditableText(mk());
  assert(/deceit—\s*\\q2/.test(old), `baseline has the dash before the break (got ${JSON.stringify(old)})`);
  // A marker is a zero-width anchor, so whitespace directly around it is
  // cosmetic (it renders as a line break either way). Compare layouts with that
  // whitespace canonicalized; the dash's SIDE of the break is asserted exactly.
  const sameLayout = (a, b) =>
    a.replace(/\s*(\\[a-z0-9\\*]+)\s*/g, " $1 ").replace(/\s+/g, " ").trim() ===
    b.replace(/\s*(\\[a-z0-9\\*]+)\s*/g, " $1 ").replace(/\s+/g, " ").trim();

  // (a) the edit does not touch the dash's gap
  {
    const wellFormed = old.replace("”", "");
    const dropped = wellFormed.replace(/\\q\d?\s?/g, "").replace(/\s+/g, " ").trim();
    const good = extractEditableText(smartEditVerse(mk(), old, wellFormed, { capturedFromDom: true }).content);
    const bad = extractEditableText(smartEditVerse(mk(), old, dropped, { capturedFromDom: true }).content);
    assert(/deceit—\s*\\q2/.test(bad), `untouched: dash stays on its line (got ${JSON.stringify(bad)})`);
    assert(sameLayout(bad, good), `untouched: matches well-formed (got ${JSON.stringify(bad)}, want ${JSON.stringify(good)})`);
  }

  // (b) the edit is what added the dash (gap changed -> CLOSING fallback)
  {
    const plain = { verseObjects: mk().verseObjects.map((n) => (n.type === "text" && n.text === "—" ? t(",") : n)) };
    const base = extractEditableText(plain);
    const wellFormed = base.replace("deceit,", "deceit—").replace("”", "");
    const dropped = wellFormed.replace(/\\q\d?\s?/g, "").replace(/\s+/g, " ").trim();
    const good = extractEditableText(smartEditVerse(plain, base, wellFormed, { capturedFromDom: true }).content);
    const bad = extractEditableText(smartEditVerse(plain, base, dropped, { capturedFromDom: true }).content);
    assert(sameLayout(bad, good), `edited: matches well-formed (got ${JSON.stringify(bad)}, want ${JSON.stringify(good)})`);
    assert((bad.match(/\\q/g) ?? []).length === 1, `edited: the marker survives (got ${JSON.stringify(bad)})`);
  }
}

// --- Case 74i: self-fidelity property. Re-anchoring a verse's OWN marker
// layout onto its OWN marker-stripped text must reproduce that layout exactly.
// Any divergence is punctuation the re-anchor mislaid, and it would show up in
// real verses as a poetry line break drifting across a dash or a quote. Held
// over 4968 real marker-bearing verses (HOS/PRO/ISA/PSA) by
// scripts/hos606-fidelity.mjs; these fixtures keep the property pinned in CI.
{
  console.log("\n[Case 74i] Re-anchoring a layout onto its own stripped text is identity (#606)");
  const layouts = [
    "I will not come in wrath. \\q1",
    "the burning of my nose; \\q2 I will not repeat to destroy Ephraim! \\q1",
    "A merchant—in his hand {are} scales of deceit— \\q2 he loves to oppress. \\q1",
    "when your dread comes like a storm\\q1 and your calamity happens like a whirlwind, \\q1",
    "to receive instruction of insight, \\q1 righteousness and justice; \\ts\\* \\q1",
    "\\q1 “When Israel was a child I loved him, \\q2 and out of Egypt I called my son. \\q1",
    "a little folding of the hands to lie down”— \\q1",
  ];
  for (const layout of layouts) {
    const stripped = stripMarkerTokens(layout).replace(/\s+/g, " ").trim();
    const round = reanchorMarkers(layout, stripped);
    assert(round === layout, `identity for ${JSON.stringify(layout)} (got ${JSON.stringify(round)})`);
  }
}

// --- Case 74j: pins the DOCUMENTED trade-off, BY DESIGN.
//
// A translator who deletes every marker AND changes punctuation in the same save
// is overridden: their marker deletion is reverted. That is deliberate. From the
// text alone this is indistinguishable from a dropped-chip capture, so the only
// choice is which way to be wrong, and the reverse error is the one that
// silently destroyed HOS 11's poetry lineation and shipped it to Door43 (#606).
//
// Two things bound the cost, and both are asserted here:
//   * THE ESCAPE HATCH — deleting markers with NO other change is a pure marker
//     edit, which never reaches the guard and is always honored (Case 74b). So
//     the translator's route is "delete the marks in a save of their own".
//   * THE NOTICE — the result carries `markerCaptureGuarded`, which the Shell
//     save path turns into a toast telling the translator what was restored and
//     how to remove it on purpose. Codex flagged in review of #645 that the
//     override was invisible to users (console.warn reaches developers only);
//     this flag is what makes it visible.
{
  console.log("\n[Case 74j] Deliberate delete-all-markers + punctuation change IS overridden (#606)");
  const verse = {
    verseObjects: [
      zaln("H1", [w("the"), t(" ")]),
      zaln("H2", [w("people"), t(",")]),
      t(" "),
      { type: "quote", tag: "q2" },
      zaln("H3", [w("light"), t(".")]),
      t("”"),
    ],
  };
  const old = extractEditableText(verse);
  // The translator removed the marker AND the closing quote in one save.
  const intentional = old.replace(/\\q\d?\s?/g, "").replace("”", "").replace(/\s+/g, " ").trim();
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (msg) => warnings.push(String(msg));
  let r;
  try { r = smartEditVerse(verse, old, intentional, { capturedFromDom: true }); }
  finally { console.warn = realWarn; }
  const out = extractEditableText(r.content);
  assert(/\\q2/.test(out), `the marker is restored, not deleted (got ${JSON.stringify(out)})`);
  assert(!/”/.test(out), "the punctuation edit is still applied");
  assert(
    warnings.some((x) => x.includes("#606")),
    `the override is announced on console.warn (got ${JSON.stringify(warnings)})`,
  );
  // The flag the Shell save path reads to raise the user-facing toast. Without
  // it the override is invisible to the person it affects.
  assert(
    r.markerCaptureGuarded === true,
    `the result flags the override for the UI (got ${JSON.stringify(r.markerCaptureGuarded)})`,
  );

  // The escape hatch must stay open: the SAME deletion, with no other change,
  // is honored and raises no notice.
  const markersOnly = old.replace(/\\q\d?\s?/g, "").replace(/\s+/g, " ").trim();
  const pure = smartEditVerse(verse, old, markersOnly, { capturedFromDom: true });
  assert(
    !/\\q/.test(extractEditableText(pure.content)),
    `a marker-only deletion is still honored (got ${JSON.stringify(extractEditableText(pure.content))})`,
  );
  assert(!pure.markerCaptureGuarded, "the honored deletion raises no override notice");
}

// --- Case 75: a capture shaped like the INACTIVE book/columns render relocates
// the chunk divider — which is why Save is gated on `isActive` (PR #654) ------
// usfm-js parks a `\ts\*` chunk divider at the END of the verse it follows.
// Book view's INACTIVE composed render deliberately paints the PREVIOUS verse's
// divider at the TOP of this cell (so the divider line runs straight across the
// ULT/UST grid) and strips this verse's own trailing one — see the
// extractTrailingDividers / stripTrailingDividers comments in BookView.tsx. That
// render is display-only: its `textContent` is NOT a valid edit capture.
//
// This case pins what happens if such a capture ever reaches the engine. It is
// not a bug in smartEditVerse — the engine cannot tell a corrupt capture from a
// translator deliberately moving a divider, so it faithfully applies the move.
// The defense has to live in the UI: the Save button renders only for the active
// verse, whose DOM holds the editable chip render (whose textContent DOES match
// extractEditableText). Note especially that the #606 marker-capture guard does
// NOT fire here — divider count in equals divider count out, so a RELOCATION
// looks like an ordinary edit to it.
{
  console.log("\n[Case 75] An inactive-render capture relocates \\ts\\* — Save must stay isActive-gated (#654)");
  const verse = {
    verseObjects: [
      { type: "milestone", tag: "zaln", strong: "H1", endTag: "zaln-e\\*",
        children: [{ type: "word", tag: "w", text: "alpha", occurrence: "1", occurrences: "1" }] },
      { type: "text", text: " " },
      { type: "milestone", tag: "zaln", strong: "H2", endTag: "zaln-e\\*",
        children: [{ type: "word", tag: "w", text: "beta", occurrence: "1", occurrences: "1" }] },
      { type: "text", text: ".\n" },
      // This verse's OWN trailing divider.
      { tag: "ts\\*" },
      { type: "text", text: "\n" },
    ],
  };
  const old = extractEditableText(verse);
  assert(
    /alpha beta\.\s*\\ts\\\*$/.test(old),
    `the edit baseline carries the divider at the END (got ${JSON.stringify(old)})`,
  );
  // What the inactive composed render's textContent looks like: the previous
  // verse's divider leading, this verse's own trailing divider absent.
  const captured = "\\ts\\* alpha beta.";
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (m) => warnings.push(String(m));
  let r;
  try { r = smartEditVerse(verse, old, captured, { capturedFromDom: true }); }
  finally { console.warn = realWarn; }
  const out = extractEditableText(r.content);

  // Not duplicated, not deleted — but MOVED to the front. That relocation is
  // the whole reason Save may not render for an inactive verse.
  const tsNodes = [];
  (function walk(nodes) {
    for (const n of nodes ?? []) {
      if (n && typeof n.tag === "string" && n.tag.startsWith("ts")) tsNodes.push(n);
      if (n && Array.isArray(n.children)) walk(n.children);
    }
  })(r.content.verseObjects);
  assert(
    tsNodes.length === 1,
    `exactly one divider node — the engine neither duplicates nor drops it (got ${JSON.stringify(tsNodes)})`,
  );
  assert(
    tsNodes[0].tag === "ts\\*" && tsNodes[0].content === undefined,
    `divider keeps the usfm-js parse shape {tag:"ts\\\\*"} (got ${JSON.stringify(tsNodes[0])})`,
  );
  assert(
    out.startsWith("\\ts\\*") && !/\\ts\\\*\s*$/.test(out),
    `the divider is RELOCATED to the front by such a capture — the damage the isActive Save gate prevents (got ${JSON.stringify(out)})`,
  );
  // The words themselves are untouched, and their alignment survives — so
  // nothing downstream flags this. The corruption is silent.
  assert(
    r.preservedAlignment === true,
    `alignment is preserved, so the relocation raises no alignment alarm (got ${JSON.stringify(r.preservedAlignment)})`,
  );
  const aligned = alignedWords(r.content);
  assert(
    aligned.find((x) => x.text === "alpha")?.strongs.includes("H1") &&
      aligned.find((x) => x.text === "beta")?.strongs.includes("H2"),
    `both words keep their milestone ancestors (got ${JSON.stringify(aligned)})`,
  );
  // Pin the guard gap explicitly: #606 counts markers, and a move does not
  // change the count, so it cannot be the defense here.
  assert(
    !r.markerCaptureGuarded,
    `the #606 marker-capture guard does NOT catch a relocation (got ${JSON.stringify(r.markerCaptureGuarded)}, warnings ${JSON.stringify(warnings)})`,
  );
}

// True if any top-level (or nested) \zaln milestone's trailing text — after
// its own last \w word leaf, across its whole subtree — matches an opening
// quote/bracket. Mirrors the detector in openingPunct.ts's own test, kept
// independent here so this file doesn't depend on openingPunct.ts internals.
function milestoneTrailingHasOpener(nodes) {
  for (const n of nodes ?? []) {
    if (!n || typeof n !== "object") continue;
    if (n.type === "milestone" && n.tag === "zaln" && Array.isArray(n.children)) {
      const flat = [];
      const flatten = (kids) => {
        for (const k of kids) {
          if (!k || typeof k !== "object") continue;
          if (k.type === "word" && k.tag === "w") flat.push({ kind: "word" });
          else if (k.type === "text") flat.push({ kind: "text", text: k.text ?? "" });
          else if (Array.isArray(k.children)) flatten(k.children);
        }
      };
      flatten(n.children);
      let lastWord = -1;
      flat.forEach((s, i) => { if (s.kind === "word") lastWord = i; });
      const trailing = flat.slice(lastWord + 1).filter((s) => s.kind === "text").map((s) => s.text).join("");
      if (OPENING_PUNCT_RE.test(trailing)) return true;
      if (milestoneTrailingHasOpener(n.children)) return true;
    }
  }
  return false;
}

function countAllMilestones(nodes) {
  let n2 = 0;
  for (const n of nodes ?? []) {
    if (!n || typeof n !== "object") continue;
    if (n.type === "milestone" && n.tag === "zaln") {
      n2++;
      if (Array.isArray(n.children)) n2 += countAllMilestones(n.children);
    }
  }
  return n2;
}

// ─── Case 76: JER 31:18 shape — pure punctuation edit hoists the opener ─────
// AI-correct input shape (opening quote as the leading child of the
// FOLLOWING milestone — the shape the AI pipeline originally stored): a
// straight-quote-to-curly-quote edit is the smallest possible punctuation
// change and exercises the engine's relayout tiers, which historically wrote
// the whole gap (comma + opener) into the PRECEDING milestone's trailing
// text (see JER 31:18 on en_ult master). See JER 31:10 / #<issue tbd>.
{
  console.log("\n[Case 76] JER 31:18 shape: pure punctuation edit ('->‘) never strands an opener inside a milestone");
  const verse = {
    verseObjects: [
      zaln("H1", [w("himself"), t(",")]),
      t(" "),
      zaln("H2", [t("'"), w("You"), t(" "), w("disciplined"), t(" "), w("me")]),
    ],
  };
  const before = countAllMilestones(verse.verseObjects);
  const old = extractEditableText(verse);
  assert(old === "himself, 'You disciplined me", `fixture's editable text is the expected baseline (got ${JSON.stringify(old)})`);
  const after = old.replace("'", "‘");
  const r = smartEditVerse(verse, old, after);
  assert(!milestoneTrailingHasOpener(r.content.verseObjects), "no milestone's trailing leaf matches OPENING_PUNCT_RE");
  const topLevelText = r.content.verseObjects.filter((n) => n && n.type === "text").map((n) => n.text).join("");
  assert(topLevelText.includes("‘"), `the opener lands as top-level text between the milestones (got ${JSON.stringify(r.content.verseObjects)})`);
  assert(countAllMilestones(r.content.verseObjects) === before, `milestone count unchanged (got ${countAllMilestones(r.content.verseObjects)} vs ${before})`);
  assert(extractEditableText(r.content) === after, `editable text === newPlain (got ${JSON.stringify(extractEditableText(r.content))})`);
}

// ─── Case 77: JER 31:10 shape — punctuation edit + a word change together ───
// Same defect class as Case 76, but in the same save as a genuine word edit
// elsewhere in the verse (like JER 31:10's guard->protect) — the combined
// word+punctuation tier (smartRebuildRange) must ALSO avoid stranding the
// opener.
{
  console.log("[Case 77] JER 31:10 shape: punctuation edit + word change in the same save never strands an opener");
  const verse = {
    verseObjects: [
      zaln("H1", [w("and"), t(" "), w("say"), t(",")]),
      t(" "),
      zaln("H2", [t("'"), w("The"), t(" "), w("one"), t(" "), w("scattering")]),
      t(" "),
      zaln("H3", [w("Israel")]),
      t(" "),
      zaln("H4", [w("will"), t(" "), w("gather"), t(" "), w("him")]),
      t(" "),
      zaln("H5", [w("and"), t(" "), w("he"), t(" "), w("will"), t(" "), w("guard"), t(" "), w("him")]),
      t(" "),
      zaln("H6", [w("like"), t(" "), w("a"), t(" "), w("shepherd"), t(" "), w("of")]),
      t(" "),
      zaln("H7", [w("his"), t(" "), w("flock")]),
      t(".'"),
    ],
  };
  const old = extractEditableText(verse);
  const expectedOld =
    "and say, 'The one scattering Israel will gather him and he will guard him like a shepherd of his flock.'";
  assert(old === expectedOld, `fixture's editable text is the expected baseline (got ${JSON.stringify(old)})`);
  const after = old.replace("'The", "‘The").replace("guard", "protect");
  const r = smartEditVerse(verse, old, after);
  assert(!milestoneTrailingHasOpener(r.content.verseObjects), "no milestone's trailing leaf matches OPENING_PUNCT_RE");
  const topLevelText = r.content.verseObjects.filter((n) => n && n.type === "text").map((n) => n.text).join("");
  assert(topLevelText.includes("‘"), `the opener lands as top-level text between the milestones (got ${JSON.stringify(r.content.verseObjects)})`);
  assert(extractEditableText(r.content) === after, `editable text === newPlain (got ${JSON.stringify(extractEditableText(r.content))})`);
}

// ─── Case 78 (F2): smartReplaceVerse's plainText must match the hoisted content ──
// JER-31:18-shaped fixture: H1's own trailing text already carries a stranded
// opener (", ‘") and a `\n` sibling separates it from H2 — smartReplaceVerse
// re-hoists its WHOLE output unconditionally (see the wrapper's own comment),
// so even an edit far from the punctuation (here, "disciplined"->"corrected")
// re-glues the opener to H2 and drops the space the pre-hoist plain text still
// carried. Before the F2 fix this wrapper returned the STALE pre-hoist
// plainText, which would drift from content_json's actual text.
{
  console.log("\n[Case 78] smartReplaceVerse's plainText matches the re-hoisted content (F2)");
  const verse = {
    verseObjects: [
      zaln("H1", [w("himself"), t(", ‘")]),
      t("\n"),
      zaln("H2", [w("You"), t(" "), w("disciplined"), t(" "), w("me")]),
    ],
  };
  const plain = "himself, ‘ You disciplined me";
  const idx = plain.indexOf("disciplined");
  const r = smartReplaceVerse(verse, plain, /disciplined/g, idx, "disciplined".length, "corrected");
  assert(r.plainText === extractPlainText(r.content), `plainText matches the derived text of the hoisted content (got plainText=${JSON.stringify(r.plainText)}, derived=${JSON.stringify(extractPlainText(r.content))})`);
  assert(!/‘ [a-zA-Z]/.test(r.plainText), `plainText no longer has a space between the opener and the following word (got ${JSON.stringify(r.plainText)})`);
}

// ─── Case 79: deleting the gap between two words fuses them into ONE word ───────
// JER 34:5 ULT: "And alas" -> "Alas" diffs as a pure deletion of "nd a" (the
// shared "A" is the common prefix, "las" the common suffix), so BOTH edges cut
// mid-word. canonicalizePureDeletion has no word-clean slide for it and
// snapDiffToWordBoundaries used to return early for deletions, so the localized
// rewrite left a fragment of each word: \w "A" + \w "las" (two chips, two words
// to align) that READ as "Alas". Snap out to whole words, exactly as the
// insertion counterpart (ZEC 5:3) already does.
{
  console.log("\n[Case 79] Deleting the gap between two words fuses them into one \\w");
  const verse = {
    verseObjects: [
      t("“"),
      zaln("H1", [w("And"), t(" "), w("alas")]),
      t(", "),
      zaln("H2", [w("master")]),
      t("!”"),
    ],
  };
  const old = extractEditableText(verse);
  assert(old === "“And alas, master!”", `fixture's editable text is the expected baseline (got ${JSON.stringify(old)})`);
  const after = "“Alas, master!”";
  const r = smartEditVerse(verse, old, after);
  assert(extractEditableText(r.content) === after, `editable text === newPlain (got ${JSON.stringify(extractEditableText(r.content))})`);
  const words = alignedWords(r.content).map((x) => x.text);
  assert(words.join("|") === "Alas|master", `"Alas" is ONE word node, not "A"+"las" (got ${JSON.stringify(words)})`);
  const master = alignedWords(r.content).find((x) => x.text === "master");
  assert(master && master.strongs.includes("H2"), "untouched 'master' keeps its alignment");
}

// A fused deletion inside ONE word's neighbourhood must not disturb words that
// were not touched, and a plain mid-word deletion is unaffected.
{
  console.log("\n[Case 79b] Fusing deletion leaves other aligned words alone; same-word deletion unchanged");
  const verse = {
    verseObjects: [
      zaln("H0", [w("so")]),
      t(" "),
      zaln("H1", [w("And"), t(" "), w("alas")]),
      t(" "),
      zaln("H2", [w("master")]),
    ],
  };
  const old = extractEditableText(verse);
  const r = smartEditVerse(verse, old, "so Alas master");
  const aw = alignedWords(r.content);
  assert(aw.map((x) => x.text).join("|") === "so|Alas|master", `words are so|Alas|master (got ${JSON.stringify(aw.map((x) => x.text))})`);
  assert(aw.find((x) => x.text === "so").strongs.includes("H0"), "'so' keeps its alignment");
  assert(aw.find((x) => x.text === "master").strongs.includes("H2"), "'master' keeps its alignment");
  const verse2 = { verseObjects: [zaln("H1", [w("hello"), t(" "), w("world")])] };
  const r2 = smartEditVerse(verse2, "hello world", "helo world");
  assert(alignedWords(r2.content).map((x) => x.text).join("|") === "helo|world", "deleting one letter inside a word still yields one word");
}

// Case 79c: the widening follows a connector that binds two word characters, so
// a fused token is never cut mid-way (reviewers' hyphen / possessive cases), and
// a gap deletion with no connector or a lone space works the same way.
{
  console.log("\n[Case 79c] Gap deletions next to hyphenated / possessive tokens fuse into one \\w");
  const cases = [
    ["foo-bar baz", "foo-barbaz", [zaln("H1", [w("foo-bar")]), t(" "), zaln("H2", [w("baz")])], "foo-barbaz"],
    ["so Isaiah's book", "so Isaiah'sbook", [zaln("H0", [w("so")]), t(" "), zaln("H1", [w("Isaiah's")]), t(" "), zaln("H2", [w("book")])], "so|Isaiah'sbook"],
    ["so foo bar", "so foobar", [zaln("H0", [w("so")]), t(" "), zaln("H1", [w("foo")]), t(" "), zaln("H2", [w("bar")])], "so|foobar"],
  ];
  for (const [oldText, newText, vo, expected] of cases) {
    const verse = { verseObjects: vo };
    assert(extractEditableText(verse) === oldText, `fixture baseline is ${JSON.stringify(oldText)}`);
    const r = smartEditVerse(verse, oldText, newText);
    assert(extractEditableText(r.content) === newText, `${JSON.stringify(oldText)} -> ${JSON.stringify(newText)}: text round-trips`);
    const got = alignedWords(r.content).map((x) => x.text).join("|");
    assert(got === expected, `${JSON.stringify(newText)} is words ${expected} (got ${got})`);
  }
}

// Case 80: an edit that makes a word appear twice renumbers it 1/2, 2/2 on the
// client (EZK 12:3 UST). The tiers kept the edited leaf's old 1/1, so the
// aligner saw two "removing 1/1" and the second could not be placed. The input
// tree must stay untouched (it is live React state).
{
  console.log("\n[Case 80] remove -> removing next to an existing removing renumbers occurrences");
  const verse = () => ({
    verseObjects: [
      zaln("H1", [w("they", "1", "1"), t(" "), w("remove", "1", "1")]),
      t(" "),
      zaln("H2", [w("it", "1", "2")]),
      t(" and "),
      zaln("H3", [w("removing", "1", "1")]),
      t(" "),
      zaln("H4", [w("it", "2", "2")]),
    ],
  });
  const occOf = (content, re) => {
    const out = [];
    const walk = (nodes) => {
      for (const n of nodes ?? []) {
        if (n?.type === "word" && n.tag === "w" && re.test(n.text)) out.push(`${n.text} ${n.occurrence}/${n.occurrences}`);
        if (Array.isArray(n?.children)) walk(n.children);
      }
    };
    walk(content.verseObjects);
    return out.join(",");
  };
  const input = verse();
  const before = JSON.stringify(input);
  const r = smartEditVerse(input, "they remove it and removing it", "they removing it and removing it");
  const occ = occOf(r.content, /^removing$/);
  assert(occ === "removing 1/2,removing 2/2", `both removing words are numbered 1/2 and 2/2 (got ${occ})`);
  assert(JSON.stringify(input) === before, "the input tree is not mutated");
  const back = smartEditVerse(r.content, "they removing it and removing it", "they remove it and removing it");
  const occ2 = occOf(back.content, /^remov/);
  assert(occ2 === "remove 1/1,removing 1/1", `reverting renumbers back to 1/1 each (got ${occ2})`);
}

// Case 81: an opening quote typed at the start of a \q1 / \p line, where the
// previous milestone holds its own trailing comma (`H1[say ","]`). The
// punctuation relayout wrote the whole gap `,“` into H1's comma leaf, and
// reconcileMarkers only re-split top-level gaps, so the quote stayed before the
// marker, at the end of the previous line. A pasted straight `"` landed the same
// way and the save-time curl, seeing the comma before it, turned it into a
// CLOSING `”` (#1282). The quote must sit after the marker, glued to `The`.
{
  console.log("\n[Case 81] Opening quote typed at the start of a \\q1 / \\p line lands after the marker (#1282)");
  const markers = { q1: { type: "quote", tag: "q1" }, p: { type: "paragraph", tag: "p" } };
  for (const tag of ["q1", "p"]) {
    for (const comma of [true, false]) {
      for (const typed of ["“", '"']) {
        const label = `\\${tag}, ${comma ? "comma" : "no comma"}, typed ${JSON.stringify(typed)}`;
        const verse = {
          verseObjects: [
            zaln("H1", comma ? [w("say"), t(",")] : [w("say")]),
            { ...markers[tag] },
            zaln("H2", [w("The")]),
            t(" "),
            zaln("H3", [w("one")]),
            t("."),
          ],
        };
        const old = extractEditableText(verse);
        const r = smartEditVerse(verse, old, old.replace("The", `${typed}The`), { capturedFromDom: true });
        // The save path curls the engine's result tree (#1273).
        const content = curlifyVerseContent(r.content);
        const sep = comma ? "," : "";
        const wantEditable = `say${sep}\\${tag} “The one.`;
        const gotEditable = extractEditableText(content);
        assert(gotEditable === wantEditable, `${label}: quote is after the marker (got ${JSON.stringify(gotEditable)})`);
        const gotPlain = extractPlainText(content);
        const wantPlain = comma ? "say, “The one." : "say “The one.";
        assert(gotPlain === wantPlain, `${label}: plain text is ${JSON.stringify(wantPlain)} (got ${JSON.stringify(gotPlain)})`);
        const vo = content.verseObjects;
        const h1Text = vo[0].children.filter((c) => c.type === "text").map((c) => c.text).join("");
        assert(h1Text === sep, `${label}: H1 keeps only ${JSON.stringify(sep)} as trailing text (got ${JSON.stringify(h1Text)})`);
        const words = alignedWords(content).map((x) => `${x.text}:${x.strongs.join("/")}`).join("|");
        assert(words === "say:H1|The:H2|one:H3", `${label}: every word keeps its alignment (got ${words})`);
        assert(r.preservedAlignment === true, `${label}: preservedAlignment stays true`);
      }
    }
  }
  // Nested (compound) milestone ending in its own comma: `H0[H1[say ","]]`.
  const nested = {
    verseObjects: [
      zaln("H0", [zaln("H1", [w("say"), t(",")])]),
      { type: "quote", tag: "q1" },
      zaln("H2", [w("The")]),
      t(" "),
      zaln("H3", [w("one")]),
      t("."),
    ],
  };
  const oldN = extractEditableText(nested);
  const rN = smartEditVerse(nested, oldN, oldN.replace("The", '"The'), { capturedFromDom: true });
  const cN = curlifyVerseContent(rN.content);
  const gotN = extractEditableText(cN);
  assert(gotN === "say,\\q1 “The one.", `nested milestone: quote is after the marker (got ${JSON.stringify(gotN)})`);
  const wordsN = alignedWords(cN).map((x) => `${x.text}:${x.strongs.join("/")}`).join("|");
  assert(wordsN === "say:H0/H1|The:H2|one:H3", `nested milestone: every word keeps its alignment (got ${wordsN})`);
  // A typed line-leading em-dash takes the same path.
  const dashBase = {
    verseObjects: [zaln("H1", [w("say"), t(",")]), { type: "quote", tag: "q1" }, zaln("H2", [w("The")]), t(" "), zaln("H3", [w("one")]), t(".")],
  };
  const oldD = extractEditableText(dashBase);
  const gotD = extractEditableText(smartEditVerse(dashBase, oldD, oldD.replace("The", "—The"), { capturedFromDom: true }).content);
  assert(gotD === "say,\\q1 —The one.", `typed em-dash: lands after the marker (got ${JSON.stringify(gotD)})`);
  // A STORED line-leading dash (ZEC 13:7 ULT keeps it as the leading child of the
  // next milestone, after `\n` + `\q1`) must stay on its line when the translator
  // edits punctuation elsewhere in the verse. The relayout used to fold it into
  // the previous milestone's `”` leaf and the reconcile kept it before the marker.
  const stored = {
    verseObjects: [
      zaln("H0", [w("Strike")]), t(" "),
      zaln("H1", [w("my"), t(" "), w("companion"), t("”")]), t("\n"),
      { type: "quote", tag: "q1" },
      zaln("H2", [t("—"), w("the")]), t(" "),
      zaln("H3", [w("declaration")]), t("."),
    ],
  };
  const oldS = extractEditableText(stored);
  const rS = smartEditVerse(stored, oldS, oldS.replace("Strike", "Strike,"), { capturedFromDom: true });
  const gotS = extractEditableText(rS.content);
  assert(/companion”\s*\\q1 —the declaration\.$/.test(gotS), `stored em-dash stays after the marker on an unrelated edit (got ${JSON.stringify(gotS)})`);
  const wordsS = alignedWords(rS.content).map((x) => `${x.text}:${x.strongs.join("/")}`).join("|");
  assert(wordsS === "Strike:H0|my:H1|companion:H1|the:H2|declaration:H3", `stored em-dash: every word keeps its alignment (got ${wordsS})`);
}

// Case 81b: review follow-ups to Case 81 (#1282).
{
  console.log("\n[Case 81b] Text moved past a marker lands after the marker it was typed after (#1282)");
  const brief = (content) =>
    JSON.stringify(
      content.verseObjects.map((n) =>
        n.tag === "zaln" ? n.children.map((k) => k.text).join("") : n.type === "text" ? n.text : `\\${n.tag}`,
      ),
    );
  const tail = () => [zaln("H2", [w("The")]), t(" "), zaln("H3", [w("one")]), t(".")];
  const words = (content) => alignedWords(content).map((x) => `${x.text}:${x.strongs.join("/")}`).join("|");
  // Two markers at one anchor, quote typed BETWEEN them: it stays on the \q1 line.
  {
    const verse = { verseObjects: [zaln("H1", [w("say"), t(",")]), { type: "quote", tag: "q1" }, { type: "quote", tag: "q2" }, ...tail()] };
    const old = extractEditableText(verse);
    const r = smartEditVerse(verse, old, old.replace("\\q2", "“\\q2"), { capturedFromDom: true });
    const got = brief(curlifyVerseContent(r.content));
    const want = JSON.stringify(["say,", "\\q1", "“", "\\q2", "The", " ", "one", "."]);
    assert(got === want, `quote typed between \\q1 and \\q2 stays between them (got ${got})`);
    assert(words(r.content) === "say:H1|The:H2|one:H3", "two markers: every word keeps its alignment");
  }
  // Quote typed after the LAST of two markers lands after both.
  for (const [first, type] of [["p", "paragraph"], ["b", "paragraph"], ["q1", "quote"]]) {
    const second = first === "q1" ? "q2" : "q1";
    const verse = { verseObjects: [zaln("H1", [w("say"), t(",")]), { type, tag: first }, { type: "quote", tag: second }, ...tail()] };
    const old = extractEditableText(verse);
    const r = smartEditVerse(verse, old, old.replace("The", "“The"), { capturedFromDom: true });
    const got = brief(curlifyVerseContent(r.content));
    const want = JSON.stringify(["say,", `\\${first}`, `\\${second}`, "“", "The", " ", "one", "."]);
    assert(got === want, `quote typed after \\${first} \\${second} lands after both (got ${got})`);
    assert(words(r.content) === "say:H1|The:H2|one:H3", `\\${first} \\${second}: every word keeps its alignment`);
  }
  // Never move WORD text out of a milestone: a legacy non-\w word ("and" as a
  // text leaf) trailing the milestone before the marker stays where it is.
  {
    const verse = { verseObjects: [zaln("H1", [w("say"), t(" and")]), { type: "quote", tag: "q1" }, ...tail()] };
    const old = extractEditableText(verse);
    const r = smartEditVerse(verse, old, old.replace("\\q1", "\\q2"), { capturedFromDom: true });
    const got = extractEditableText(r.content);
    assert(got === "say and\\q2 The one.", `word text in the milestone's trailing leaf is not moved (got ${JSON.stringify(got)})`);
  }
}

// Case 82: a word typed at the start of a \q1 line keeps its space when real
// saves have left no top-level text node on one side of the marker (#1286).
// Two save chains reach that: a punctuation edit elsewhere re-lays the gap into
// the previous milestone's comma leaf and prunes the `\n` node (ECC 7:1 UST in
// prod has this shape), and a line break typed before a dash between two aligned
// words leaves the dash as the only text, after the marker. (With no text on
// EITHER side of the marker, see Case 83.)
{
  console.log("\n[Case 82] Word typed at a \\q1 line start keeps its space after real save chains (#1286)");
  const words = (content) => alignedWords(content).map((x) => `${x.text}:${x.strongs.join("/")}`).join("|");
  const save = (content, edit) => {
    const old = extractEditableText(content);
    const next = edit(old);
    assert(next !== old, `edit changes the text (${JSON.stringify(old)})`);
    return curlifyVerseContent(smartEditVerse(content, old, next, { capturedFromDom: true }).content);
  };
  const tail = () => [{ type: "quote", tag: "q1" }, zaln("H2", [w("The")]), t(" "), zaln("H3", [w("one")]), t(".")];
  // Chain 1: the `\n` node is pruned by a punctuation edit elsewhere.
  const stored = { verseObjects: [zaln("H0", [w("Then")]), t(" "), zaln("H1", [w("say"), t(",")]), t("\n"), ...tail()] };
  const relaid = save(stored, (s) => s.replace("Then", "Then,"));
  const vo1 = relaid.verseObjects;
  const qi = vo1.findIndex((n) => n.tag === "q1");
  assert(vo1[qi - 1]?.tag === "zaln", `chain 1 setup: the marker sits right after H1's milestone (got ${JSON.stringify(vo1[qi - 1]?.tag ?? vo1[qi - 1]?.text)})`);
  for (const typed of ['"Word ', "Word "]) {
    const got = extractPlainText(save(relaid, (s) => s.replace("\\q1 The", `\\q1 ${typed}The`)));
    const want = `Then, say, ${typed === "Word " ? "" : "“"}Word The one.`;
    assert(got === want, `chain 1, typed ${JSON.stringify(typed)}: ${JSON.stringify(want)} (got ${JSON.stringify(got)})`);
  }
  const words1 = words(save(relaid, (s) => s.replace("\\q1 The", '\\q1 "Word The')));
  assert(words1 === "Then:H0|say:H1|Word:|The:H2|one:H3", `chain 1: every old word keeps its alignment (got ${words1})`);
  // Chain 2: a line break typed before a dash between two aligned words.
  const dashed = { verseObjects: [zaln("H1", [w("say")]), t("—"), zaln("H2", [w("The")]), t(" "), zaln("H3", [w("one")]), t(".")] };
  const broken = save(dashed, (s) => s.replace("say", "say\\q1 "));
  assert(extractEditableText(broken) === "say\\q1 —The one.", `chain 2 setup: line break before the dash (got ${JSON.stringify(extractEditableText(broken))})`);
  for (const [label, edit, want] of [
    ['"Word before the dash', (s) => s.replace("\\q1 —", '\\q1 "Word —'), "say “Word —The one."],
    ["Word before the dash", (s) => s.replace("\\q1 —", "\\q1 Word —"), "say Word —The one."],
    ["Word after the dash", (s) => s.replace("—The", "—Word The"), "say —Word The one."],
  ]) {
    const out = save(broken, edit);
    const got = extractPlainText(out);
    assert(got === want, `chain 2, ${label}: ${JSON.stringify(want)} (got ${JSON.stringify(got)})`);
    assert(words(out) === "say:H1|Word:|The:H2|one:H3", `chain 2, ${label}: every old word keeps its alignment (got ${words(out)})`);
  }
}

// Case 83: a marker with NO text node on either side (`H1[say] \q1 H2[The]`).
// Real saves reach it: type a line break before a dash between two aligned
// words, then find/replace the dash with nothing. The editable text shows
// `say\q1 The`, and the marker-stripped text the engine diffs reads `say The`,
// but that space exists only in the stripped text (stripMarkerTokens adds it so
// the two words don't fuse); the tree holds `sayThe`. A word inserted at the
// line start took that space as its own separator, so `"Word ` saved as
// `“WordThe` (#1286). A word typed at the END of the previous line fused the
// same way on the other side, `sayWord` (#1294).
{
  console.log("\n[Case 83] Word inserted beside a marker with no text on either side keeps its space (#1286)");
  const words = (content) => alignedWords(content).map((x) => `${x.text}:${x.strongs.join("/")}`).join("|");
  const chunks = (content) => extractEditableText(content).replace(/\\q1/g, " ").trim().split(/\s+/).join(" ");
  const save = (content, edit) => {
    const old = extractEditableText(content);
    const next = edit(old);
    assert(next !== old, `edit changes the text (${JSON.stringify(old)})`);
    return curlifyVerseContent(smartEditVerse(content, old, next, { capturedFromDom: true }).content);
  };
  const dashed = { verseObjects: [zaln("H0", [w("Then")]), t(" "), zaln("H1", [w("say")]), t("—"), zaln("H2", [w("The")]), t(" "), zaln("H3", [w("one")]), t(".")] };
  const broken = save(dashed, (s) => s.replace("say", "say\\q1 "));
  const plain = extractPlainText(broken);
  const bare = findReplaceVerse(broken, plain, /—/g, plain.indexOf("—"), 1, "").content;
  const shape = bare.verseObjects.map((n) => (n.tag === "zaln" ? n.strong : n.type === "text" ? JSON.stringify(n.text) : `\\${n.tag}`)).join(" ");
  assert(shape === 'H0 " " H1 \\q1 H2 " " H3 "."', `setup: no text node either side of the marker (got ${shape})`);
  for (const [label, edit, want] of [
    ['"Word at the line start', (s) => s.replace("\\q1 The", '\\q1 "Word The'), "Then say “Word The one."],
    ["—Word at the line start", (s) => s.replace("\\q1 The", "\\q1 —Word The"), "Then say —Word The one."],
    ["(Word) at the line start", (s) => s.replace("\\q1 The", "\\q1 (Word) The"), "Then say (Word) The one."],
    ["Word at the line start", (s) => s.replace("\\q1 The", "\\q1 Word The"), "Then say Word The one."],
  ]) {
    const out = save(bare, edit);
    assert(chunks(out) === want, `${label}: ${JSON.stringify(want)} (got ${JSON.stringify(extractEditableText(out))})`);
    assert(words(out) === "Then:H0|say:H1|Word:|The:H2|one:H3", `${label}: every old word keeps its alignment (got ${words(out)})`);
  }
  // The issue's own repro, on the synthetic shape.
  const verse = { verseObjects: [zaln("H1", [w("say")]), { type: "quote", tag: "q1" }, zaln("H2", [w("The")]), t(" "), zaln("H3", [w("one")]), t(".")] };
  const got = extractEditableText(save(verse, (s) => s.replace("The", '"Word The')));
  assert(got === "say\\q1 “Word The one.", `issue repro: ${JSON.stringify("say\\q1 “Word The one.")} (got ${JSON.stringify(got)})`);
  // The other side of the marker (#1294): a word typed at the END of the line
  // before the marker took the stripped-only space as its separator and saved
  // fused to the word before it (`sayWord\q1 The`).
  for (const [label, edit, want] of [
    ["Word at the line end", (s) => s.replace("say\\q1 ", "say Word\\q1 "), "Then say Word\\q1 The one."],
    ["Word, at the line end", (s) => s.replace("say\\q1 ", "say Word,\\q1 "), "Then say Word,\\q1 The one."],
  ]) {
    const out = save(bare, edit);
    const got = extractEditableText(out);
    assert(got === want, `${label}: ${JSON.stringify(want)} (got ${JSON.stringify(got)})`);
    assert(words(out) === "Then:H0|say:H1|Word:|The:H2|one:H3", `${label}: every old word keeps its alignment (got ${words(out)})`);
  }
  // The repair separates only where the typed text has a space: a stored
  // possessive (`H2[Yahweh] "’s"`, two top-level nodes that read as one word)
  // stays joined when a marker moves. Moving the marker off the bare seam also
  // used to fuse `the` with `Yahweh` (`theYahweh’s`), the same lost space. (The
  // space before `\\q1` is where reconcileMarkers already puts the gap.)
  const possessive = { verseObjects: [zaln("H0", [w("Then")]), t(" "), zaln("H1", [w("the")]), { type: "quote", tag: "q1" }, zaln("H2", [w("Yahweh")]), t("’s"), t(" "), zaln("H3", [w("word")]), t(".")] };
  const moved = save(possessive, (s) => s.replace("Then the\\q1 ", "Then\\q1 the "));
  assert(extractEditableText(moved) === "Then \\q1 the Yahweh’s word.", `possessive stays joined when the marker moves (got ${JSON.stringify(extractEditableText(moved))})`);
  assert(words(moved) === "Then:H0|the:H1|Yahweh:H2|word:H3", `possessive: every word keeps its alignment (got ${words(moved)})`);
}

// Case 84: find/replace must not leave a \zaln milestone that wraps no \w word
// (#1296). Deleting the comma from `H1[say ", "] \q1` drops to the localized
// rewrite, which split H1 into `H1[say]` + `H1[" "]`; usfm-js exports the second
// as a dangling `\zaln-s …\* \zaln-e\*`. smartEditVerse prunes that shape, the
// find/replace path did not. The leftover whitespace must stay as bare text so
// the words on either side don't fuse.
{
  console.log("\n[Case 84] Find/replace leaves no word-less \\zaln milestone (#1296)");
  const words = (content) => alignedWords(content).map((x) => `${x.text}:${x.strongs.join("/")}`).join("|");
  const deadZaln = (nodes) =>
    (nodes ?? []).some((n) => {
      if (!n || !Array.isArray(n.children)) return false;
      if (n.tag === "zaln" && alignedWords({ verseObjects: n.children }).length === 0) return true;
      return deadZaln(n.children);
    });
  const check = (label, r, wantPlain, wantWords) => {
    const vo = r.content.verseObjects;
    assert(!deadZaln(vo), `${label}: no \\zaln milestone without a \\w word (got ${JSON.stringify(vo)})`);
    const qi = vo.findIndex((n) => n.tag === "q1");
    if (qi >= 0) {
      assert(vo[qi - 1]?.type === "text" && vo[qi - 1]?.text === " ", `${label}: the space before \\q1 is a top-level text node (got ${JSON.stringify(vo[qi - 1])})`);
    }
    assert(r.plainText === wantPlain, `${label}: plain text ${JSON.stringify(wantPlain)} (got ${JSON.stringify(r.plainText)})`);
    assert(extractPlainText(r.content) === r.plainText, `${label}: plainText matches the tree (got ${JSON.stringify(extractPlainText(r.content))})`);
    assert(words(r.content) === wantWords, `${label}: every surviving word keeps its alignment (got ${words(r.content)})`);
  };
  // The issue's repro: replace-all of `,` on the Case 82 chain-1 tree.
  const tail = () => [{ type: "quote", tag: "q1" }, zaln("H2", [w("The")]), t(" "), zaln("H3", [w("one")]), t(".")];
  const stored = { verseObjects: [zaln("H0", [w("Then")]), t(" "), zaln("H1", [w("say"), t(",")]), t("\n"), ...tail()] };
  const old = extractEditableText(stored);
  const relaid = curlifyVerseContent(smartEditVerse(stored, old, old.replace("Then", "Then,"), { capturedFromDom: true }).content);
  const rvo = relaid.verseObjects;
  const rqi = rvo.findIndex((n) => n.tag === "q1");
  const h1 = rvo[rqi - 1];
  assert(
    h1?.tag === "zaln" && h1.strong === "H1" && words({ verseObjects: [h1] }) === "say:H1" && h1.children.at(-1)?.text === ", ",
    `setup: H1 holds say + ", " and sits right before \\q1 (got ${JSON.stringify(h1)})`,
  );
  const relaidPlain = extractPlainText(relaid);
  check("replace-all of ,", replaceAllInVerse(relaid, relaidPlain, /,/g, 10, ""), "Then say The one.", "Then:H0|say:H1|The:H2|one:H3");
  // The same tree built by hand, so the case doesn't depend on the save chain.
  const direct = { verseObjects: [zaln("H0", [w("Then")]), t(" "), zaln("H1", [w("say"), t(", ")]), ...tail()] };
  const dplain = extractPlainText(direct);
  const ci = dplain.indexOf(",");
  check("direct smartReplaceVerse", smartReplaceVerse(direct, dplain, /,/g, ci, 1, ""), "Then say The one.", "Then:H0|say:H1|The:H2|one:H3");
  check("single findReplaceVerse", findReplaceVerse(direct, dplain, /,/g, ci, 1, ""), "Then say The one.", "Then:H0|say:H1|The:H2|one:H3");
  // A deleted word whose milestone also held punctuation: the comma survives as
  // bare text, outside any milestone.
  const punct = { verseObjects: [zaln("H0", [w("Then")]), t(" "), zaln("H1", [w("say"), t(",")]), t(" "), zaln("H2", [w("The")]), t(" "), zaln("H3", [w("one")]), t(".")] };
  const pplain = extractPlainText(punct);
  const pr = smartReplaceVerse(punct, pplain, /say/g, pplain.indexOf("say"), 3, "");
  assert(!deadZaln(pr.content.verseObjects), `deleted word: no \\zaln milestone without a \\w word (got ${JSON.stringify(pr.content.verseObjects)})`);
  assert(/^Then ?, The one\.$/.test(pr.plainText), `deleted word: the comma survives and no words fuse (got ${JSON.stringify(pr.plainText)})`);
  assert(extractPlainText(pr.content) === pr.plainText, `deleted word: plainText matches the tree (got ${JSON.stringify(extractPlainText(pr.content))})`);
  assert(words(pr.content) === "Then:H0|The:H2|one:H3", `deleted word: every surviving word keeps its alignment (got ${words(pr.content)})`);
}

// Case 85: a find/replace that changes only the punctuation after an aligned
// word keeps that word aligned (#1292). Real trees from docs/samples (en_ult
// ZEC, parsed with usfm-js). The match `eyes.` ends one character into the
// top-level `". "` text leaf, so it failed the leaf-boundary gate and fell to
// the localized rewrite, which rebuilt `eyes` unaligned; the save guard then
// refused it as collateral loss.
{
  console.log("\nCase 85: punctuation-only find/replace after an aligned word (#1292)");
  const zecUlt = usfm.toJSON(readFileSync(resolve(repoRoot, "docs/samples/en_ult_38-ZEC.usfm"), "utf8"));
  const verse = (c, v) => ({ verseObjects: JSON.parse(JSON.stringify(zecUlt.chapters[c][v].verseObjects)) });
  const sig = (content) => alignedWords(content).map((x) => `${x.text}:${x.strongs.join("+")}`).join("|");
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const run = (c, v, find, repl, flags = "g") => {
    const content = verse(c, v);
    const plain = extractPlainText(content);
    const i = plain.indexOf(find);
    const r = smartReplaceVerse(content, plain, new RegExp(esc(find), flags), i, find.length, repl);
    return { content, plain, i, r, want: plain.slice(0, i) + repl + plain.slice(i + find.length) };
  };
  const punctOnly = (label, c, v, find, repl) => {
    const { content, plain, i, r, want } = run(c, v, find, repl);
    assert(i >= 0, `${label}: setup: ZEC ${c}:${v} ULT contains ${JSON.stringify(find)}`);
    assert(r.plainText === want, `${label}: plain text is the replaced text (got ${JSON.stringify(r.plainText)})`);
    assert(extractPlainText(r.content) === r.plainText, `${label}: plainText matches the tree`);
    assert(sig(r.content) === sig(content), `${label}: every word keeps its alignment (got ${sig(r.content)})`);
    const delta = analyzeAlignmentDelta(content, r.content);
    assert(delta.unexpectedLosses.length === 0 && delta.afterAligned === delta.beforeAligned,
      `${label}: the save guard sees no loss (${delta.beforeAligned} -> ${delta.afterAligned}, losses ${JSON.stringify(delta.unexpectedLosses)})`);
    const fr = findReplaceVerse(content, plain, new RegExp(esc(find), "g"), i, find.length, repl);
    assert(sig(fr.content) === sig(content), `${label}: findReplaceVerse (the overlay's entry) keeps every word aligned`);
    return r;
  };
  const eyes = punctOnly("eyes. -> eyes!", "3", "9", "eyes.", "eyes!");
  assert(/(^|\|)eyes:H5869a(\||$)/.test(sig(eyes.content)), `eyes. -> eyes!: eyes still sits under H5869a (got ${sig(eyes.content)})`);
  punctOnly("us.’ -> us!’ (ZEC 1:6)", "1", "6", "us.’", "us!’");
  // The match edge lands inside the WORD leaf: the change is still punctuation only.
  punctOnly("yes. -> yes! (mid-word start)", "3", "9", "yes.", "yes!");

  // A window that holds a marker carrying text (usfm-js parks a line-leading
  // `“` on the `\q1` node) must not move the opener into the gap before the
  // line break (review of #1292). Since #1309 the widened relayout takes this
  // window and keeps the opener after the break (Case 88).
  {
    const tw = (text) => ({ text, tag: "w", type: "word", occurrence: "1", occurrences: "1" });
    const tt = (text) => ({ type: "text", text });
    const tz = (strong, children) => ({ tag: "zaln", type: "milestone", strong, children, endTag: "zaln-e\\*" });
    const content = { verseObjects: [tz("H1", [tw("Armies")]), tt(":\n"), { tag: "q1", type: "quote", text: "“" }, tz("H2", [tw("I")]), tt(" "), tz("H3", [tw("go")]), tt(".”")] };
    const plain = extractPlainText(content);
    const i = plain.indexOf("s: “");
    const r = smartReplaceVerse(content, plain, /s: “/g, i, 4, "s, “");
    const ed = extractEditableText(r.content);
    assert(!/“\\q1/.test(ed), `marker carrying an opener: the opener is not moved before the line break (got ${JSON.stringify(ed)})`);
  }

  // Typing the same change already kept alignment (whole-verse relayout tier).
  {
    const content = verse("3", "9");
    const ed = extractEditableText(content);
    const r = smartEditVerse(content, ed, ed.replace("eyes.", "eyes!"));
    assert(sig(r.content) === sig(content), `typed eyes. -> eyes!: every word keeps its alignment (got ${sig(r.content)})`);
  }

  // Guards: a replace that changes a word behaves as before (output pinned from
  // the pre-#1292 engine): only the edited word goes bare, every other word
  // keeps its alignment, and the guard sees no collateral loss.
  const wordChange = (label, find, repl, flags, wantWord) => {
    const { content, r, want } = run("3", "9", find, repl, flags);
    assert(r.plainText === want, `${label}: plain text (got ${JSON.stringify(r.plainText)})`);
    assert(r.preservedAlignment === false, `${label}: reported as not preserving alignment`);
    const expected = sig(content).replace("eyes:H5869a", `${wantWord}:`);
    assert(sig(r.content) === expected, `${label}: only the edited word goes bare (got ${sig(r.content)})`);
    const delta = analyzeAlignmentDelta(content, r.content);
    assert(delta.unexpectedLosses.length === 0 && delta.afterAligned === delta.beforeAligned - 1,
      `${label}: one word unaligned, no collateral loss (${delta.beforeAligned} -> ${delta.afterAligned})`);
  };
  wordChange("eyes. -> eye! (word changed)", "eyes.", "eye!", "g", "eye");
  // A case-insensitive find that recases the word is a word change too.
  wordChange("eyes. -> EYES! (case-insensitive, word recased)", "eyes.", "EYES!", "gi", "EYES");
}

// Case 86: punctuation-only find/replace over a split possessive (#1304). ZEC
// stores `Yahweh’s` as `\w Yahweh\w*’\w s\w*` inside one milestone, so the
// window holds one WORD_RUN_RE token (`’` is a connector) against two `\w`
// pieces. The #1292 widened path compared tokens to pieces 1:1 and bailed, and
// the old path rebuilt the words unaligned (the save guard refused it).
{
  console.log("\nCase 86: punctuation-only find/replace over a split possessive (#1304)");
  const zecUlt = usfm.toJSON(readFileSync(resolve(repoRoot, "docs/samples/en_ult_38-ZEC.usfm"), "utf8"));
  const verse = (c, v) => ({ verseObjects: JSON.parse(JSON.stringify(zecUlt.chapters[c][v].verseObjects)) });
  const sig = (content) => alignedWords(content).map((x) => `${x.text}:${x.strongs.join("+")}`).join("|");
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const punctOnly = (label, content, find, repl) => {
    const plain = extractPlainText(content);
    const i = plain.indexOf(find);
    assert(i >= 0, `${label}: setup: verse contains ${JSON.stringify(find)}`);
    const want = plain.slice(0, i) + repl + plain.slice(i + find.length);
    const r = smartReplaceVerse(JSON.parse(JSON.stringify(content)), plain, new RegExp(esc(find), "g"), i, find.length, repl);
    assert(r.plainText === want, `${label}: plain text is the replaced text (got ${JSON.stringify(r.plainText)})`);
    assert(extractPlainText(r.content) === r.plainText, `${label}: plainText matches the tree`);
    assert(sig(r.content) === sig(content), `${label}: every word keeps its alignment (got ${sig(r.content)})`);
    const delta = analyzeAlignmentDelta(content, r.content);
    assert(delta.unexpectedLosses.length === 0 && delta.afterAligned === delta.beforeAligned,
      `${label}: the save guard sees no loss (${delta.beforeAligned} -> ${delta.afterAligned}, losses ${JSON.stringify(delta.unexpectedLosses.map((l) => l.text))})`);
    const fr = findReplaceVerse(JSON.parse(JSON.stringify(content)), plain, new RegExp(esc(find), "g"), i, find.length, repl);
    assert(sig(fr.content) === sig(content), `${label}: findReplaceVerse (the overlay's entry) keeps every word aligned`);
    return r;
  };

  // The issue's shape: `Yahweh’s` ending a sentence. ZEC has no literal
  // `Yahweh’s.`, so take the real ZEC 9:1 tree and make the text leaf after the
  // H3068 milestone (`of Yahweh’s`) read ". " instead of " ".
  {
    const content = verse("9", "1");
    const at = content.verseObjects.findIndex((n) => n.tag === "zaln" && n.strong === "H3068");
    assert(content.verseObjects[at + 1]?.text === " ", `setup: ZEC 9:1 has a " " leaf after the H3068 milestone`);
    content.verseObjects[at + 1] = { type: "text", text: ". " };
    const r = punctOnly("Yahweh’s. -> Yahweh’s! (ZEC 9:1, sentence end)", content, "Yahweh’s.", "Yahweh’s!");
    assert(/(^|\|)Yahweh:H3068\|s:H3068(\||$)/.test(sig(r.content)), `Yahweh’s. -> Yahweh’s!: both pieces still sit under H3068 (got ${sig(r.content)})`);
    // A match that starts mid-word (`ahweh’s.`) is the same change.
    punctOnly("ahweh’s. -> ahweh’s! (mid-word start)", content, "ahweh’s.", "ahweh’s!");
  }
  // Unmodified real trees: a match that ends inside the next word.
  punctOnly("Yahweh’s w -> Yahweh’s, w (ZEC 9:1)", verse("9", "1"), "Yahweh’s w", "Yahweh’s, w");
  punctOnly("warrior’s s -> warrior’s: s (ZEC 9:13)", verse("9", "13"), "warrior’s s", "warrior’s: s");
  punctOnly("Yahweh’s h -> Yahweh’s—h (ZEC 14:20)", verse("14", "20"), "Yahweh’s h", "Yahweh’s—h");

  // A word change across a split possessive is still a word change: only the
  // changed word goes bare, the possessive keeps its alignment.
  {
    const content = verse("9", "1");
    const plain = extractPlainText(content);
    const i = plain.indexOf("Yahweh’s w");
    const r = smartReplaceVerse(content, plain, /Yahweh’s w/g, i, "Yahweh’s w".length, "Yahweh’s, sw");
    assert(!/(^|\|)word:H1697(\||$)/.test(sig(r.content)), `word change across a possessive: "word" -> "sword" is not kept as "word" (got ${sig(r.content)})`);
    assert(r.plainText.includes("Yahweh’s, sword"), `word change across a possessive: plain text (got ${JSON.stringify(r.plainText)})`);
  }

  // Window shapes the unit walk must not regress (all kept on main too).
  // The window starts on the `’` connector or the `s` piece: inside the window
  // the token is `s`, though the whole unit is `Yahweh’s`.
  punctOnly("’s w -> ’s, w (ZEC 9:1, starts on the connector)", verse("9", "1"), "’s w", "’s, w");
  punctOnly("s w -> s, w (ZEC 9:1, starts on the s piece)", verse("9", "1"), "s w", "s, w");
  // A replace that changes the connector itself: both pieces stay aligned.
  {
    const r = punctOnly("ahweh’ -> ahweh” (ZEC 9:1, connector changed)", verse("9", "1"), "ahweh’", "ahweh”");
    assert(/(^|\|)Yahweh:H3068\|s:H3068(\||$)/.test(sig(r.content)), `ahweh’ -> ahweh”: both pieces still sit under H3068 (got ${sig(r.content)})`);
  }
  // Both match edges on leaf boundaries: the widened path doesn't run.
  punctOnly("Yahweh’s word -> Yahweh’s, word (ZEC 9:1, boundary-aligned)", verse("9", "1"), "Yahweh’s word", "Yahweh’s, word");

  // Shape 2 of #1304: a match that crosses a marker carrying text (usfm-js parks
  // ZEC 1:14's line-leading `“` on the `\q1` node). The opener must not move
  // before the line break. Since #1309 the widened relayout splits the gap at
  // the `\q1` and keeps the `“` on it; Case 88 pins the full result.
  {
    const content = verse("1", "14");
    const plain = extractPlainText(content);
    const find = "s: “";
    const i = plain.indexOf(find);
    assert(i >= 0, `marker window: setup: ZEC 1:14 contains ${JSON.stringify(find)}`);
    const r = smartReplaceVerse(JSON.parse(JSON.stringify(content)), plain, /s: “/g, i, find.length, "s, “");
    assert(r.plainText === plain.slice(0, i) + "s, “" + plain.slice(i + find.length), `marker window: plain text is the replaced text (got ${JSON.stringify(r.plainText)})`);
    const ed = extractEditableText(r.content);
    assert(!/“\s*\\q1/.test(ed), `marker window: the opener is not moved before the line break (got ${JSON.stringify(ed)})`);
  }
}

// Case 87: find/replace beside a marker with no text node on either side (the
// Case 83 shape, `H1[name] \q1 H2[this]`) edits the match the translator
// picked (#1307). The stored plain text reads `name this` (extractPlainText
// puts a space at the marker), but the engine's raw text joins the leaves as
// `namethis`. It counted the match's occurrence in the plain text and took
// that occurrence in raw, so `et` (visible only in `set`) matched across the
// seam first and saved `my namat\q1 his set.`; a phrase spanning the marker
// (`name this`) found nothing in raw and flattened the verse.
{
  console.log("\n[Case 87] Find/replace beside a marker with no text on either side edits the picked match (#1307)");
  const words = (content) => alignedWords(content).map((x) => `${x.text}:${x.strongs.join("/")}`).join("|");
  const markers = (content) => (extractEditableText(content).match(/\\q1/g) ?? []).length;
  // Build the bare-marker tree the way the app reaches it: a line break typed
  // after `name`, before the dash, then the dash replaced with nothing.
  const bareTree = (tail) => {
    const dashed = { verseObjects: [zaln("H0", [w("my")]), t(" "), zaln("H1", [w("name")]), t("—"), zaln("H2", [w("this")]), ...tail] };
    const old = extractEditableText(dashed);
    const broken = curlifyVerseContent(smartEditVerse(dashed, old, old.replace("name", "name\\q1 "), { capturedFromDom: true }).content);
    const p = extractPlainText(broken);
    return findReplaceVerse(broken, p, /—/g, p.indexOf("—"), 1, "").content;
  };
  const bare = bareTree([t(" "), zaln("H3", [w("set")]), t(".")]);
  const shape = bare.verseObjects.map((n) => (n.tag === "zaln" ? n.strong : n.type === "text" ? JSON.stringify(n.text) : `\\${n.tag}`)).join(" ");
  assert(shape === 'H0 " " H1 \\q1 H2 " " H3 "."', `setup: no text node either side of the marker (got ${shape})`);
  const plain = extractPlainText(bare);
  assert(plain === "my name this set.", `setup: stored plain text is spaced (got ${JSON.stringify(plain)})`);
  const clone = (c) => JSON.parse(JSON.stringify(c));
  const one = (label, content, storedPlain, find, re, repl, wantEditable, wantWords, at = storedPlain.indexOf(find)) => {
    for (const [entry, fn] of [["smartReplaceVerse", smartReplaceVerse], ["findReplaceVerse", findReplaceVerse]]) {
      const r = fn(clone(content), storedPlain, re, at, find.length, repl);
      const ed = extractEditableText(r.content);
      assert(ed === wantEditable, `${label} (${entry}): ${JSON.stringify(wantEditable)} (got ${JSON.stringify(ed)})`);
      assert(markers(r.content) === markers(content), `${label} (${entry}): the line break survives`);
      assert(words(r.content) === wantWords, `${label} (${entry}): untouched words keep their alignment (got ${words(r.content)})`);
    }
  };
  // The issue's repro: `et` is visible only in `set`.
  one("et -> at", bare, plain, "et", /et/g, "at", "my name\\q1 this sat.", "my:H0|name:H1|this:H2|sat:");
  // A phrase spanning the marker keeps the marker and every untouched word.
  one("name this -> name that", bare, plain, "name this", /name this/g, "name that", "my name\\q1 that set.", "my:H0|name:H1|that:|set:H3");
  // A replacement the in-place paths can't take (it adds a word) reaches the
  // localized rewrite, which counted occurrences the same way. It keeps the
  // untouched `s` of `set` under H3, as it does in a verse with no marker.
  one("et -> a t (localized rewrite)", bare, plain, "et", /et/g, "a t", "my name\\q1 this sa t.", "my:H0|name:H1|this:H2|s:H3|a:|t:");
  {
    const flat = { verseObjects: [zaln("H0", [w("my")]), t(" "), zaln("H1", [w("name")]), t(" "), zaln("H2", [w("this")]), t(" "), zaln("H3", [w("set")]), t(".")] };
    const fp = extractPlainText(flat);
    const r = smartReplaceVerse(flat, fp, /et/g, fp.indexOf("et"), 2, "a t");
    assert(words(r.content) === "my:H0|name:H1|this:H2|s:H3|a:|t:", `et -> a t: the same alignment as in a verse with no marker (got ${words(r.content)})`);
  }
  // A row saved before #1305 stores the fused text; the match the translator
  // picked there is still the one edited.
  const fused = "my namethis set.";
  one("et -> at on a fused stored row", bare, fused, "et", /et/g, "at", "my name\\q1 this sat.", "my:H0|name:H1|this:H2|sat:", fused.lastIndexOf("et"));
  // Replace all: two real matches after the marker, none across it.
  {
    const two = bareTree([t(" "), zaln("H3", [w("set")]), t(" "), zaln("H4", [w("met")]), t(".")]);
    const p2 = extractPlainText(two);
    const r = replaceAllInVerse(clone(two), p2, /et/g, 2, "at");
    const ed = extractEditableText(r.content);
    assert(ed === "my name\\q1 this sat mat.", `replace all et -> at: ${JSON.stringify("my name\\q1 this sat mat.")} (got ${JSON.stringify(ed)})`);
    assert(words(r.content) === "my:H0|name:H1|this:H2|sat:|mat:", `replace all et -> at: untouched words keep their alignment (got ${words(r.content)})`);
  }
  // The phrase at the marker and again later: the one picked (at the marker) is
  // the one edited. The old occurrence count found nothing at the fused seam and
  // edited the later one.
  {
    const twice = bareTree([t(" "), zaln("H3", [w("set")]), t(" "), zaln("H4", [w("name")]), t(" "), zaln("H5", [w("this")]), t(".")]);
    const p2 = extractPlainText(twice);
    one("name this -> name that at the marker, phrase repeated later", twice, p2, "name this", /name this/g, "name that",
      "my name\\q1 that set name this.", "my:H0|name:H1|that:|set:H3|name:H4|this:H5");
  }
  // Punctuation typed across the marker: no path can keep the line break and
  // the text exact, so the result is the flat rebuild with the exact text (as
  // before), never a wrong text that keeps the marker.
  for (const [find, repl] of [["e t", "e-t"], ["me th", "me, th"]]) {
    const r = smartReplaceVerse(clone(bare), plain, new RegExp(find, "g"), plain.indexOf(find), find.length, repl);
    const want = plain.replace(find, repl);
    assert(extractPlainText(r.content) === want, `${find} -> ${repl} across the marker: text ${JSON.stringify(want)} (got ${JSON.stringify(extractPlainText(r.content))})`);
  }

  // The space at a bare marker exists only in the plain text: the tree has no
  // whitespace there to replace. Replacing it is a no-op for the tree; it must
  // not pick some other whitespace in raw, or flatten the verse (review of #1307).
  {
    const seam = plain.indexOf(" ", plain.indexOf("name"));
    const r = findReplaceVerse(clone(bare), plain, / /g, seam, 1, "_");
    assert(r.plainText === plain && extractEditableText(r.content) === extractEditableText(bare),
      `space at the marker -> _: no-op (got ${JSON.stringify(extractEditableText(r.content))})`);
    const all = replaceAllInVerse(clone(bare), plain, / /g, 3, "_");
    assert(extractPlainText(all.content) === "my_name this_set.", `replace all space -> _: the other spaces are replaced (got ${JSON.stringify(extractPlainText(all.content))})`);
    assert(markers(all.content) === 1, `replace all space -> _: the line break survives (got ${JSON.stringify(extractEditableText(all.content))})`);
  }
  // A typed save reaches the same engine: punctuation typed right after the
  // line-break chip diffs as the stripped-only space -> `—`. That is not a
  // find/replace no-op: the typed character must not be dropped (review of
  // #1307). A `\qs` wrapper keeps the whole-verse relayout tiers out, so the
  // diff tier runs. Main puts the character at the next raw space (`this—set`),
  // wrong but visible; the typed path keeps that behavior here.
  {
    const selah = { verseObjects: [zaln("H0", [w("my")]), t(" "), zaln("H1", [w("name")]), { type: "quote", tag: "q1" }, zaln("H2", [w("this")]), t(" "), zaln("H3", [w("set")]), t(". "),
      { tag: "qs", type: "quote", endTag: "qs*", children: [zaln("H5", [w("Selah")])] }] };
    const old = extractEditableText(selah);
    for (const ch of ["—", ";", ":", ".", "!"]) {
      const r = smartEditVerse(clone(selah), old, old.replace("\\q1 this", `\\q1 ${ch}this`), { capturedFromDom: true });
      const got = extractEditableText(r.content);
      assert(got.split(ch).length === old.split(ch).length + 1, `typed ${ch} after a bare \\q1 is not dropped (got ${JSON.stringify(got)})`);
      assert(words(r.content) === "my:H0|name:H1|this:H2|set:H3|Selah:H5", `typed ${ch} after a bare \\q1: every word keeps its alignment (got ${words(r.content)})`);
    }
  }
  // Replace all where one step changes the tree but nothing visible (removing
  // the space leaf before a marker, which still separates the words): that
  // step is skipped, and the later matches are still replaced.
  {
    const spaced = (tail) => ({ verseObjects: [zaln("H0", [w("my")]), t(" "), zaln("H1", [w("name")]), t(" "), { type: "quote", tag: "q1" }, zaln("H2", [w("this")]), ...tail] });
    const two = spaced([t(" "), zaln("H4", [w("name")]), t(" "), zaln("H5", [w("again")]), t(".")]);
    const p2 = extractPlainText(two);
    assert(p2 === "my name this name again.", `setup: plain text (got ${JSON.stringify(p2)})`);
    const r = replaceAllInVerse(clone(two), p2, /name /g, 2, "name");
    assert(r.plainText === "my name this nameagain.", `replace all "name " -> "name" past an invisible step (got ${JSON.stringify(r.plainText)})`);
    assert(markers(r.content) === 1, `replace all "name " -> "name": the line break survives`);
    // Skipped steps don't use up the replace all's step budget.
    const three = spaced([t(" "), zaln("H4", [w("name")]), t(" "), zaln("H5", [w("one")]), t(" "), zaln("H6", [w("name")]), t(" "), zaln("H7", [w("two")]), t(".")]);
    const p3 = extractPlainText(three);
    const r3 = replaceAllInVerse(clone(three), p3, /name /g, 3, "name");
    assert(r3.plainText === "my name this nameone nametwo.", `replace all, a skipped step then two real ones (got ${JSON.stringify(r3.plainText)})`);
  }
}

// Case 88: a punctuation-only find/replace across a line break keeps the
// line break, and keeps text on the side of it where it was (#1309). ZEC 1:14
// ULT stores `Armies` `":\n"` `\q1` and usfm-js parks the line-leading `“` on
// the `\q1` node. A match that started inside `Armies` (`s: “`) fell to the
// localized rewrite, which dropped the `\q1`; a boundary-aligned match
// (`Armies: “`) took the punctuation relayout, which wrote `, “` into the `:\n`
// leaf and emptied the marker, moving the opener to the previous line. A `\q1`
// with no text (the opener in its own text node) was invisible to the relayout
// and got the same result. ZEC 13:7 has a line-leading `—` after one `\q1` and
// a line-ending `—` before another; each must stay on its own line.
{
  console.log("\nCase 88: punctuation-only find/replace across a line break keeps the line break (#1309)");
  const zecUlt = usfm.toJSON(readFileSync(resolve(repoRoot, "docs/samples/en_ult_38-ZEC.usfm"), "utf8"));
  const verse = (c, v) => ({ verseObjects: JSON.parse(JSON.stringify(zecUlt.chapters[c][v].verseObjects)) });
  const sig = (content) => alignedWords(content).map((x) => `${x.text}:${x.strongs.join("+")}`).join("|");
  const markers = (content) => (extractEditableText(content).match(/\\q\d?/g) ?? []).length;
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const clone = (c) => JSON.parse(JSON.stringify(c));
  // `wantFrom`/`wantTo`: the editable text around the change, before and after.
  const check = (label, content, find, repl, wantFrom, wantTo) => {
    const plain = extractPlainText(content);
    const i = plain.indexOf(find);
    assert(i >= 0, `${label}: setup: verse contains ${JSON.stringify(find)}`);
    const before = extractEditableText(content);
    assert(before.includes(wantFrom), `${label}: setup: editable text contains ${JSON.stringify(wantFrom)}`);
    const wantEditable = before.replace(wantFrom, wantTo);
    const wantPlain = plain.slice(0, i) + repl + plain.slice(i + find.length);
    for (const [entry, fn] of [["smartReplaceVerse", smartReplaceVerse], ["findReplaceVerse", findReplaceVerse]]) {
      const r = fn(clone(content), plain, new RegExp(esc(find), "g"), i, find.length, repl);
      const ed = extractEditableText(r.content);
      assert(ed === wantEditable, `${label} (${entry}): editable text ends ${JSON.stringify(wantTo)} (got ${JSON.stringify(ed.slice(Math.max(0, ed.indexOf(wantTo.slice(0, 4)) - 10)))})`);
      assert(markers(r.content) === markers(content), `${label} (${entry}): every line break survives (${markers(content)} -> ${markers(r.content)})`);
      assert(sig(r.content) === sig(content), `${label} (${entry}): every word keeps its alignment (got ${sig(r.content)})`);
      assert(extractPlainText(r.content) === wantPlain, `${label} (${entry}): plain text is the replaced text (got ${JSON.stringify(extractPlainText(r.content))})`);
      const delta = analyzeAlignmentDelta(content, r.content);
      assert(delta.unexpectedLosses.length === 0 && delta.afterAligned === delta.beforeAligned,
        `${label} (${entry}): the save guard sees no loss (${delta.beforeAligned} -> ${delta.afterAligned})`);
    }
  };

  // Repro 1: the window starts inside `Armies` (the widened path).
  check("repro 1: s: “ -> s, “ (ZEC 1:14)", verse("1", "14"), "s: “", "s, “", "Armies: \\q1 “I", "Armies, \\q1 “I");
  // Repro 2: the window is boundary-aligned.
  check("repro 2: Armies: “ -> Armies, “ (ZEC 1:14)", verse("1", "14"), "Armies: “", "Armies, “", "Armies: \\q1 “I", "Armies, \\q1 “I");
  // The opener itself changed or removed: the new opener (or nothing) follows the line break.
  check("Armies: “ -> Armies: ‘ (ZEC 1:14)", verse("1", "14"), "Armies: “", "Armies: ‘", "Armies: \\q1 “I", "Armies: \\q1 ‘I");
  check("Armies: “ -> Armies; ‘ (ZEC 1:14, both sides changed)", verse("1", "14"), "Armies: “", "Armies; ‘", "Armies: \\q1 “I", "Armies; \\q1 ‘I");
  check("s: “ -> s: (ZEC 1:14, opener removed)", verse("1", "14"), "s: “", "s: ", "Armies: \\q1 “I", "Armies: \\q1 I");

  // Repro 3: the `\q1` carries no text; the opener is its own text node.
  const hand = (first) => ({ verseObjects: [zaln("H1", first), t(":\n"), { tag: "q1", type: "quote" }, t("“"), zaln("H2", [w("I")]), t(" "), zaln("H3", [w("go")]), t(".”")] });
  check("repro 3: rmies: “ -> rmies, “ (textless \\q1)", hand([w("Armies")]), "rmies: “", "rmies, “", "Armies: \\q1 “I", "Armies, \\q1 “I");
  check("repro 3: Armies: “ -> Armies, “ (textless \\q1)", hand([w("Armies")]), "Armies: “", "Armies, “", "Armies: \\q1 “I", "Armies, \\q1 “I");
  check("repro 3: Yahweh’s: “ -> Yahweh’s, “ (textless \\q1, split possessive)", hand([w("Yahweh"), t("’"), w("s")]), "Yahweh’s: “", "Yahweh’s, “", "Yahweh’s: \\q1 “I", "Yahweh’s, \\q1 “I");

  // A match with no word in it (only the gap) crosses the line break too.
  check(": “ -> , “ (ZEC 1:14, gap only)", verse("1", "14"), ": “", ", “", "Armies: \\q1 “I", "Armies, \\q1 “I");
  check(": “ -> , “ (textless \\q1, gap only)", hand([w("Armies")]), ": “", ", “", "Armies: \\q1 “I", "Armies, \\q1 “I");
  check("␣“ -> ␣‘ (textless \\q1, gap only, starts inside the :␤ leaf)", hand([w("Armies")]), " “", " ‘", "Armies: \\q1 “I", "Armies: \\q1 ‘I");

  // An opener added where nothing followed the break goes after it (review of
  // #1309): with no old text after the `\q1`, the whole new gap used to land
  // before it (`Armies: “\q1 I`).
  const bare = { verseObjects: [zaln("H1", [w("Armies")]), t(":\n"), { tag: "q1", type: "quote" }, zaln("H2", [w("I")]), t(" "), zaln("H3", [w("go")]), t(".”")] };
  check("Armies: I -> Armies: “I (textless \\q1, nothing after it)", bare, "Armies: I", "Armies: “I", "Armies: \\q1 I", "Armies: \\q1 “I");
  check("Armies: I -> Armies, “I (textless \\q1, both sides changed)", bare, "Armies: I", "Armies, “I", "Armies: \\q1 I", "Armies, \\q1 “I");
  const emptied = { verseObjects: [zaln("H1", [w("Armies")]), t(":\n"), { tag: "q1", type: "quote", text: "" }, zaln("H2", [w("I")]), t(" "), zaln("H3", [w("go")]), t(".”")] };
  check("Armies: I -> Armies: “I (\\q1 text \"\")", emptied, "Armies: I", "Armies: “I", "Armies: \\q1 I", "Armies: \\q1 “I");
  const q2 = { verseObjects: [zaln("H1", [w("my"), t(" "), w("shepherd"), t(",")]), t("\n"), { tag: "q2", type: "quote" }, zaln("H2", [w("and"), t(" "), w("against")]), t(".")] };
  check("shepherd, and -> shepherd, “and (textless \\q2)", q2, "shepherd, and", "shepherd, “and", "shepherd, \\q2 and", "shepherd, \\q2 “and");
  // Only an added OPENER moves after such a break: a line-ending dash stays
  // before it (the ZEC 8:11 ULT shape `people— \q1 this`).
  const dashEnd = { verseObjects: [zaln("H1", [w("people")]), t("—\n"), { tag: "q1", type: "quote" }, zaln("H2", [w("this")]), t(" "), zaln("H3", [w("is")]), t(".")] };
  check("people— this -> people,— this (line-ending dash, nothing after the \\q1)", dashEnd, "people— this", "people,— this", "people— \\q1 this", "people,— \\q1 this");
  // A character outside the BMP before the break stays before it (review of
  // #1309): the side check compared code points against UTF-16 units.
  const astral = { verseObjects: [zaln("H1", [w("A")]), t("😀\n"), { tag: "q1", type: "quote", text: "“" }, zaln("H2", [w("I")]), t(" "), zaln("H3", [w("go")]), t(".”")] };
  check("😀 “ -> 😀 ‘ (astral character before the break)", astral, "😀 “", "😀 ‘", "A😀 \\q1 “I", "A😀 \\q1 ‘I");

  // A line-leading `—` stays after its `\q1`, a line-ending `—` before its
  // `\q1` (the ZEC 13:7 shapes; the sample file keeps that verse's dashes
  // inside the `\w` words, so these trees store them as text, as the AI
  // pipeline does).
  const leading = { verseObjects: [zaln("H1", [w("companion"), t("”")]), t("\n"), { tag: "q1", type: "quote" }, zaln("H2", [t("—"), w("the")]), t(" "), zaln("H3", [w("declaration")]), t(".")] };
  check("companion” —the -> companion,” —the (line-leading dash)", leading, "companion” —the", "companion,” —the",
    "companion” \\q1 —the", "companion,” \\q1 —the");
  const ending = { verseObjects: [zaln("H1", [w("Armies"), t("—")]), t("\n"), { tag: "q1", type: "quote" }, t("“"), zaln("H2", [w("Strike")]), t(" "), zaln("H3", [w("him")]), t(".”")] };
  check("Armies— “Strike -> Armies— ‘Strike (line-ending dash)", ending, "Armies— “Strike", "Armies— ‘Strike",
    "Armies— \\q1 “Strike", "Armies— \\q1 ‘Strike");
  // Two breaks in one gap (`\p \q1`, the ZEC 13:7 verse end) act as one: the
  // opener stays after both.
  const twoBreaks = { verseObjects: [zaln("H1", [w("say")]), t(",\n"), { tag: "p", type: "paragraph" }, { tag: "q1", type: "quote" }, t("“"), zaln("H2", [w("I")]), t(" "), zaln("H3", [w("go")]), t(".”")] };
  check("say, “I -> say; “I (\\p \\q1)", twoBreaks, "say, “I", "say; “I", "say, \\p \\q1 “I", "say; \\p \\q1 “I");
  // Text between two breaks (not in the samples) keeps both breaks; the text
  // after the first one stays after it.
  {
    const between = { verseObjects: [zaln("H1", [w("say")]), t(",\n"), { tag: "q1", type: "quote", text: "“" }, { tag: "q2", type: "quote" }, zaln("H2", [w("I")]), t(" "), zaln("H3", [w("go")]), t(".”")] };
    const p = extractPlainText(between);
    const r = findReplaceVerse(clone(between), p, /say, “ I/g, p.indexOf("say, “ I"), "say, “ I".length, "say; “ I");
    const ed = extractEditableText(r.content);
    assert(ed === "say; \\q1 “ \\q2 I go.”", `text between two breaks: both breaks kept, opener after the first (got ${JSON.stringify(ed)})`);
    assert(sig(r.content) === sig(between), `text between two breaks: every word keeps its alignment (got ${sig(r.content)})`);
  }
  // A line break with nothing after it: the new punctuation stays before it, as before.
  check("shepherd, and -> shepherd; and (ZEC 13:7, nothing after the \\q2)", verse("13", "7"), "shepherd, and", "shepherd; and",
    "shepherd, \\q2 and", "shepherd; \\q2 and");
}

// Case 89: a typed edit across a bare line marker in a verse that also has a
// line marker right after punctuation (`them.\q1 And`) (#1311, item 2). The
// typed path diffs the marker-stripped text, which puts no space at
// `them.\q1 And` (`them.And`: the two would not fuse), but the exact-text guard
// for a change across the bare seam compared that with the tree's plain text,
// which has a space at every marker (`them. And`). Every typed edit across the
// seam failed the guard and fell to the flat rebuild, which dropped both line
// breaks and unaligned the whole verse. The `\qs` wrapper keeps the reassembly
// and relayout tiers out, so the diff tier runs (as in Case 87).
{
  console.log("\n[Case 89] Typed edit across a bare line marker keeps the line breaks beside punctuation (#1311)");
  const words = (content) => alignedWords(content).map((x) => `${x.text}:${x.strongs.join("/")}`).join("|");
  const markers = (content) => (extractEditableText(content).match(/\\q1/g) ?? []).length;
  const clone = (c) => JSON.parse(JSON.stringify(c));
  const selah = () => ({ tag: "qs", type: "quote", endTag: "qs*", children: [zaln("H9", [w("Selah")])] });
  // `between`: what sits between `them.` and `And`.
  const verse = (between) => ({ verseObjects: [zaln("H0", [w("my")]), t(" "), zaln("H1", [w("name")]), { type: "quote", tag: "q1" }, zaln("H2", [w("this")]),
    t(" "), zaln("H3", [w("them")]), ...between, zaln("H4", [w("And")]), t(" "), zaln("H5", [w("so")]), t(". "), selah()] });
  const tight = verse([t("."), { type: "quote", tag: "q1" }]);
  // Control: a space text node before the second marker, so both texts agree there.
  const spaced = verse([t(". "), { type: "quote", tag: "q1" }]);
  const old = extractEditableText(tight);
  assert(old === "my name\\q1 this them.\\q1 And so. Selah", `setup: editable text (got ${JSON.stringify(old)})`);
  for (const [from, to] of [["name\\q1 this", "nom\\q1 that"], ["name\\q1 this", "nam\\q1 his"]]) {
    const r = smartEditVerse(clone(tight), old, old.replace(from, to), { capturedFromDom: true });
    const got = extractEditableText(r.content);
    const want = old.replace(from, to);
    assert(got === want, `typed ${from} -> ${to}: ${JSON.stringify(want)} (got ${JSON.stringify(got)})`);
    assert(markers(r.content) === 2, `typed ${from} -> ${to}: both line breaks survive`);
    const oldSpaced = extractEditableText(spaced);
    const ctl = smartEditVerse(clone(spaced), oldSpaced, oldSpaced.replace(from, to), { capturedFromDom: true });
    assert(words(r.content) === words(ctl.content),
      `typed ${from} -> ${to}: alignment as with a space before the second marker, ${words(ctl.content)} (got ${words(r.content)})`);
  }
}

// Case 90: a `\sp` speaker label before the match (#1311, item 3). The plain
// and editable texts skip the label (it lives in the header band), but the
// engine's raw text keeps it, so the plain-to-raw mapping failed and the
// fallback counted the match's occurrence in raw, label included. In Song of
// Songs a find for `man` after `\sp The man speaking` edited the label's `man`
// instead (`The woman said boy\q1 the man ran.`), and a bare-seam verse with a
// label before the match got the #1307 wrong-word edit back.
{
  console.log("\n[Case 90] Find/replace and typed edits after a \\sp label edit the picked match (#1311)");
  const words = (content) => alignedWords(content).map((x) => `${x.text}:${x.strongs.join("/")}`).join("|");
  const labels = (content) => JSON.stringify(content.verseObjects.filter((n) => n.tag === "sp" || n.tag === "qa").map((n) => n.text));
  const clone = (c) => JSON.parse(JSON.stringify(c));
  const sp = () => ({ tag: "sp", text: "The man speaking\n" });
  const q1 = () => ({ tag: "q1", type: "quote" });
  const verse = { verseObjects: [zaln("H0", [w("The")]), t(" "), zaln("H1", [w("woman")]), t(" "), zaln("H2", [w("said")]), t("\n"), sp(), q1(),
    zaln("H3", [w("the")]), t(" "), zaln("H4", [w("man")]), t(" "), zaln("H5", [w("ran")]), t(".")] };
  const plain = extractPlainText(verse);
  assert(plain === "The woman said the man ran.", `setup: plain text skips the label (got ${JSON.stringify(plain)})`);
  const at = plain.indexOf(" man") + 1;
  for (const [entry, fn] of [["smartReplaceVerse", smartReplaceVerse], ["findReplaceVerse", findReplaceVerse]]) {
    const r = fn(clone(verse), plain, /man/g, at, 3, "boy");
    const ed = extractEditableText(r.content);
    assert(ed === "The woman said \\q1 the boy ran.", `${entry}: man -> boy after the label edits the picked man (got ${JSON.stringify(ed)})`);
    assert(labels(r.content) === labels(verse), `${entry}: man -> boy: the label is untouched (got ${labels(r.content)})`);
    assert(words(r.content) === "The:H0|woman:H1|said:H2|the:H3|boy:|ran:H5", `${entry}: man -> boy: untouched words keep their alignment (got ${words(r.content)})`);
  }
  // The typed path reaches the same engine.
  {
    const old = extractEditableText(verse);
    const r = smartEditVerse(clone(verse), old, old.replace("the man", "the boy"), { capturedFromDom: true });
    assert(extractEditableText(r.content) === "The woman said \\q1 the boy ran.", `typed the man -> the boy (got ${JSON.stringify(extractEditableText(r.content))})`);
    assert(labels(r.content) === labels(verse), `typed the man -> the boy: the label is untouched (got ${labels(r.content)})`);
    // A word typed at the start of the labelled line. The typed path's
    // marker-free text can't tell this from a word typed at the end of the line
    // before the label; the insertion keeps main's placement (before the
    // label), which is right for the line-end case and wrong here. Only the
    // label is pinned.
    const ins = smartEditVerse(clone(verse), old, old.replace("\\q1 the", "\\q1 now the"), { capturedFromDom: true });
    assert(labels(ins.content) === labels(verse), `typed a word after the label: the label is untouched (got ${labels(ins.content)})`);
  }
  // Deleting the word right before the label (found by the differential:
  // ZEC 8:10 with a label injected, `days` deleted). The deletion's trailing
  // space mapped past the blanked label text, so the range covered the label,
  // the guard refused every result that dropped it, and the flat rebuild lost
  // the label, the line break and every alignment.
  {
    const old = extractEditableText(verse);
    const r = smartEditVerse(clone(verse), old, old.replace("woman said", "woman"), { capturedFromDom: true });
    assert(extractEditableText(r.content) === "The woman \\q1 the man ran.", `typed delete of the word before the label (got ${JSON.stringify(extractEditableText(r.content))})`);
    assert(labels(r.content) === labels(verse), `typed delete before the label: the label is untouched (got ${labels(r.content)})`);
    assert(words(r.content) === "The:H0|woman:H1|the:H3|man:H4|ran:H5", `typed delete before the label: untouched words keep their alignment (got ${words(r.content)})`);
    const f = findReplaceVerse(clone(verse), plain, /said /g, plain.indexOf("said "), 5, "");
    assert(labels(f.content) === labels(verse) && words(f.content) === "The:H0|woman:H1|the:H3|man:H4|ran:H5",
      `find "said " -> "" before the label keeps it and the alignment (got ${labels(f.content)} ${words(f.content)})`);
  }
  // Whitespace next to the label (review of #1311). The label is blanked to
  // spaces for the plain-to-raw walk, so the space after `said` mapped to the
  // `\n` plus the whole label; pulling the start past the label left an empty
  // range, and find/replace made it a silent no-op (main replaced the `\n`).
  // Without the find/replace flag the same range dropped the label.
  {
    const at = plain.indexOf(" ", plain.indexOf("said"));
    for (const re of [/ /g, /\s/g]) {
      const r = findReplaceVerse(clone(verse), plain, re, at, 1, "_");
      assert(extractEditableText(r.content) === "The woman said_\\q1 the man ran." && labels(r.content) === labels(verse),
        `find ${re} after said -> _: replaced, label kept (got ${JSON.stringify(extractEditableText(r.content))} ${labels(r.content)})`);
    }
    const s = smartReplaceVerse(clone(verse), plain, / /g, at, 1, " - ");
    assert(extractEditableText(s.content) === "The woman said - \\q1 the man ran." && labels(s.content) === labels(verse),
      `space after said -> " - " (no find/replace flag): label kept (got ${JSON.stringify(extractEditableText(s.content))} ${labels(s.content)})`);
  }
  // A stale stored plain text (the lockstep walk fails, so the occurrence
  // count in raw runs). #1311 made each space here edit the picked space. Since
  // #1339 a verse with a header label and a stale stored text is refused
  // whatever the pick (Case 96): on this same verse and text, main's count put
  // `man` on `woman` and flattened `\S+`, `said the` and `lady` picks, label
  // and all, and no rule on the verse and its text can keep the spaces while
  // refusing those. So the spaces are refused too, visibly, and untouched.
  {
    const stale = "The lady said the man ran.";
    const nth = (k) => { let at = -1; for (let i = 0; i <= k; i++) at = stale.indexOf(" ", at + 1); return at; };
    for (let k = 0; k < 5; k++) {
      const r = findReplaceVerse(clone(verse), stale, / /g, nth(k), 1, "_");
      assert(r.staleRefused === true && r.plainText === stale && JSON.stringify(r.content) === JSON.stringify(verse),
        `stale plain text, space #${k} -> _: refused, verse untouched (got ${JSON.stringify(r.staleRefused)} ${JSON.stringify(extractEditableText(r.content))} ${labels(r.content)})`);
    }
  }
  // Edge whitespace that touches the label from either side keeps it whole.
  // Since #1354 the label is held aside for the edit, so " the" -> "" gives
  // what the engine gives on the same verse with no label: the "\n" before the
  // \q1 goes with the space (the plain text is the same).
  for (const [find, repl, ed] of [["said ", "", "The woman \\q1 the man ran."], ["said ", "said, ", "The woman said, \\q1 the man ran."], [" the", "", "The woman said\\q1 man ran."]]) {
    const r = findReplaceVerse(clone(verse), plain, new RegExp(find, "g"), plain.indexOf(find), find.length, repl);
    assert(extractEditableText(r.content) === ed && labels(r.content) === labels(verse),
      `${JSON.stringify(find)} -> ${JSON.stringify(repl)} at the label: ${JSON.stringify(ed)}, label whole (got ${JSON.stringify(extractEditableText(r.content))} ${labels(r.content)})`);
    // The same replace on the verse with no label gives the same body.
    const bare = { verseObjects: verse.verseObjects.filter((n) => n.tag !== "sp") };
    const b = findReplaceVerse(clone(bare), plain, new RegExp(find, "g"), plain.indexOf(find), find.length, repl);
    assert(extractEditableText(b.content) === ed && words(b.content) === words(r.content),
      `${JSON.stringify(find)} -> ${JSON.stringify(repl)}: same result as on the verse without the label (got ${JSON.stringify(extractEditableText(b.content))})`);
  }
  // A match whose leading space runs over the label, followed by a line marker
  // carrying its own opener (ISA 13:2 UST with a label injected, found by the
  // label differential: ` {to` -> ``). The start moved past the label, so the
  // raw range lost the match's leading space, which read as a bare seam: the
  // guard refused the result and the verse was flattened, label and all. Main
  // dropped only the `\q2` (whose `{` the replace removed), which #1354
  // refused (the label is anchored to that `\q2`). Since #1361 the `{` is
  // split off the `\q2` before the edit, so the marker stays: the replace
  // saves, the label still before `\q2`, and only `to` leaves its milestone.
  {
    const isaLike = { verseObjects: [zaln("H0", [w("bare")]), t(" "), zaln("H1", [w("hill")]), t("\n"), sp(), { tag: "q2", type: "quote", text: "{" },
      zaln("H2", [w("to"), t(" "), w("signal")]), t("}!\n"), q1(), zaln("H3", [w("Shout")]), t(".")] };
    const p = extractPlainText(isaLike);
    const at = p.indexOf(" {to");
    const warn = console.warn;
    console.warn = () => {};
    const r = findReplaceVerse(clone(isaLike), p, / \{to/g, at, 4, "");
    console.warn = warn;
    assert(!r.labelRefusals && extractPlainText(r.content) === p.replace(" {to", ""), `" {to" -> "" after the label: replaced (got ${JSON.stringify(extractPlainText(r.content))})`);
    assert(labels(r.content) === labels(isaLike), `" {to" -> "" after the label: label kept (got ${labels(r.content)})`);
    const tags = (c) => c.verseObjects.filter((n) => n.tag === "sp" || n.tag === "q1" || n.tag === "q2").map((n) => n.tag).join(" ");
    assert(tags(r.content) === "sp q2 q1" && words(r.content) === "bare:H0|hill:H1|signal:H2|Shout:H3",
      `" {to" -> "" after the label: the \\q2 stays after the label, untouched words aligned (got ${tags(r.content)} ${words(r.content)})`);
  }
  // A match just before the label leaves it alone too.
  {
    const r = findReplaceVerse(clone(verse), plain, /said/g, plain.indexOf("said"), 4, "spoke");
    assert(extractEditableText(r.content) === "The woman spoke \\q1 the man ran.", `said -> spoke before the label (got ${JSON.stringify(extractEditableText(r.content))})`);
    assert(labels(r.content) === labels(verse), `said -> spoke: the label is untouched (got ${labels(r.content)})`);
  }
  // A match that spans the label (and the line break after it) keeps both and
  // every untouched word; main found no such text in raw and flattened the verse.
  {
    const r = findReplaceVerse(clone(verse), plain, /said the/g, plain.indexOf("said the"), 8, "said a");
    assert(extractEditableText(r.content) === "The woman said \\q1 a man ran.", `said the -> said a across the label (got ${JSON.stringify(extractEditableText(r.content))})`);
    assert(labels(r.content) === labels(verse), `said the -> said a: the label is untouched (got ${labels(r.content)})`);
    assert(words(r.content) === "The:H0|woman:H1|said:H2|a:|man:H4|ran:H5", `said the -> said a: untouched words keep their alignment (got ${words(r.content)})`);
  }
  // A bare-seam verse (Case 87's shape) with a label before the match.
  {
    const bare = { verseObjects: [sp(), zaln("H0", [w("my")]), t(" "), zaln("H1", [w("name")]), q1(), zaln("H2", [w("this")]), t(" "), zaln("H3", [w("set")]), t(".")] };
    const p = extractPlainText(bare);
    assert(p === "my name this set.", `setup: bare seam after a label (got ${JSON.stringify(p)})`);
    const r = findReplaceVerse(clone(bare), p, /et/g, p.indexOf("et"), 2, "at");
    assert(extractEditableText(r.content) === "my name\\q1 this sat.", `et -> at after a label and a bare seam (got ${JSON.stringify(extractEditableText(r.content))})`);
    assert(labels(r.content) === labels(bare), `et -> at: the label is untouched (got ${labels(r.content)})`);
    assert(words(r.content) === "my:H0|name:H1|this:H2|sat:", `et -> at: untouched words keep their alignment (got ${words(r.content)})`);
  }
  // `\qa` (the LAM acrostic heading, stored as usfm-js parses it): the plain
  // text keeps its label, so find/replace maps through it. In the samples and
  // in D1 it always ends the verse before the one it heads, so no match comes
  // after it. A typed save moves the label to `content` first (liftMarkerText,
  // #708), so the typed path never sees it in raw. Pinned, not changed.
  {
    const qa = { verseObjects: [zaln("H0", [w("the")]), t(" "), zaln("H1", [w("man")]), t(" "), zaln("H2", [w("ran")]), t(".\n"), { tag: "qa", type: "quote", text: "BETH\n" }, q1()] };
    const p = extractPlainText(qa);
    assert(p === "the man ran. BETH", `setup: \\qa label in the plain text (got ${JSON.stringify(p)})`);
    const r = findReplaceVerse(clone(qa), p, /man/g, p.indexOf("man"), 3, "boy");
    assert(extractPlainText(r.content) === "the boy ran. BETH" && labels(r.content) === labels(qa), `man -> boy before a \\qa label (got ${JSON.stringify(extractPlainText(r.content))} ${labels(r.content)})`);
    const old = extractEditableText(qa);
    const typed = smartEditVerse(clone(qa), old, old.replace("man", "boy"), { capturedFromDom: true });
    const heading = typed.content.verseObjects.find((n) => n.tag === "qa");
    assert(extractEditableText(typed.content) === "the boy ran. \\q1" && heading?.content === "BETH",
      `typed man -> boy before a \\qa label: the label is kept on content (got ${JSON.stringify(extractEditableText(typed.content))} ${JSON.stringify(heading)})`);
  }
}

// Case 91: a find/replace across a bare line marker that changes the word
// count keeps the line break beside the words it did not change (#1311, item
// 1). On Case 87's tree, `name this` -> `name of that`: smartRebuildRange bails
// (raw `namethis` is one token) and the localized rewrite emitted the whole
// replacement and then the zero-width `\q1`, saving `my name of that\q1 set.`.
// The text was exact and the marker count unchanged, so the seam guard kept
// it: the line break moved past two words (and unaligned `name`).
{
  console.log("\n[Case 91] Find/replace across a bare line marker keeps the break beside the untouched words (#1311)");
  const words = (content) => alignedWords(content).map((x) => `${x.text}:${x.strongs.join("/")}`).join("|");
  const markers = (content) => (extractEditableText(content).match(/\\q1/g) ?? []).length;
  const clone = (c) => JSON.parse(JSON.stringify(c));
  const q1 = () => ({ type: "quote", tag: "q1" });
  const aligned = { verseObjects: [zaln("H0", [w("my")]), t(" "), zaln("H1", [w("name")]), q1(), zaln("H2", [w("this")]), t(" "), zaln("H3", [w("set")]), t(".")] };
  const draft = { verseObjects: [w("my"), t(" "), w("name"), q1(), w("this"), t(" "), w("set"), t(".")] };
  const plain = extractPlainText(aligned);
  assert(plain === "my name this set." && extractPlainText(draft) === plain, `setup: plain text (got ${JSON.stringify(plain)})`);
  const run = (label, find, repl, wantEditable, wantWords) => {
    for (const [entry, fn] of [["smartReplaceVerse", smartReplaceVerse], ["findReplaceVerse", findReplaceVerse]]) {
      const r = fn(clone(aligned), plain, new RegExp(find, "g"), plain.indexOf(find), find.length, repl);
      const ed = extractEditableText(r.content);
      assert(ed === wantEditable, `${label} (${entry}): ${JSON.stringify(wantEditable)} (got ${JSON.stringify(ed)})`);
      assert(markers(r.content) === 1, `${label} (${entry}): the line break survives`);
      assert(words(r.content) === wantWords, `${label} (${entry}): untouched words keep their alignment, ${wantWords} (got ${words(r.content)})`);
    }
    // An unaligned draft: the save guard has no alignment to protect here, so
    // the engine's result is what saves.
    const d = findReplaceVerse(clone(draft), plain, new RegExp(find, "g"), plain.indexOf(find), find.length, repl);
    assert(extractEditableText(d.content) === wantEditable, `${label} (unaligned draft): ${JSON.stringify(wantEditable)} (got ${JSON.stringify(extractEditableText(d.content))})`);
  };
  // The issue's repro: `name` is unchanged, so the break stays after it.
  run("name this -> name of that", "name this", "name of that", "my name\\q1 of that set.", "my:H0|name:H1|of:|that:|set:H3");
  // `this` is unchanged, so the break stays before it. (The range rebuild
  // takes this seam since #1361 and writes the space it re-lays before the
  // break; the localized rewrite wrote none.)
  run("name this -> the name this", "name this", "the name this", "my the name \\q1 this set.", "my:H0|the:|name:H1|this:H2|set:H3");
  // No word of the match survives: the break stays between the untouched
  // `my` and `set` (pinned; it lands after the replacement).
  run("name this -> a b c", "name this", "a b c", "my a b c\\q1 set.", "my:H0|a:|b:|c:|set:H3");
  // Deleting the word before the break: `this` is kept, so the break stays
  // before it (main moved it after `this`).
  run("name this -> this", "name this", "this", "my \\q1 this set.", "my:H0|this:H2|set:H3");
  // Deleting the word after it: the break stays after `name`, which keeps its
  // alignment since the range rebuild takes this seam (#1361; it came back
  // unaligned before).
  run("name this -> name", "name this", "name", "my name\\q1 set.", "my:H0|name:H1|set:H3");
  // The same deletion after an opening quote (ZEC 1:2 `“Yahweh\q1 was` with
  // `Yahweh was` -> `was`, found by the differential). No path keeps the
  // break before `this` with the exact text: the narrowed retry gives
  // `“\q1 this`, whose plain text reads `“ this`, not `“this`. The first cut
  // of this fix then fell to the flat rebuild (every break and alignment
  // gone); the result main saved (the break moved after `this`) is used
  // instead. Pinned as main's result, not as the right one.
  {
    const quoted = { verseObjects: [t("“"), zaln("H1", [w("name")]), q1(), zaln("H2", [w("this")]), t(" "), zaln("H3", [w("set")]), t(".")] };
    const qp = extractPlainText(quoted);
    const r = findReplaceVerse(clone(quoted), qp, /name this/g, qp.indexOf("name this"), 9, "this");
    assert(extractEditableText(r.content) === "“this\\q1 set.", `“name this -> “this: not flattened, as main (got ${JSON.stringify(extractEditableText(r.content))})`);
    assert(words(r.content) === "this:|set:H3", `“name this -> “this: alignment as main (got ${words(r.content)})`);
  }
}

// Case 92: the gaps left in the punctuation relayout across a line break after
// #1309 (#1315). Each repro is a find/replace that keeps every word and only
// changes the punctuation beside a line marker; the text must stay on its line.
{
  console.log("\n[Case 92] Punctuation-only find/replace across a line break: the #1309 gaps (#1315)");
  const sig = (content) => alignedWords(content).map((x) => `${x.text}:${x.strongs.join("+")}`).join("|");
  // Every line marker, `\p` and `\ts\*` included (Case 88 counts only `\q`).
  const markers = (content) => (extractEditableText(content).match(/\\(q\d?|p|ts\\\*)(?![a-z])/g) ?? []).join(" ");
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const clone = (c) => JSON.parse(JSON.stringify(c));
  const check = (label, content, find, repl, want) => {
    const plain = extractPlainText(content);
    const i = plain.indexOf(find);
    assert(i >= 0, `${label}: setup: verse contains ${JSON.stringify(find)} (plain ${JSON.stringify(plain)})`);
    const wantPlain = plain.slice(0, i) + repl + plain.slice(i + find.length);
    for (const [entry, fn] of [["smartReplaceVerse", smartReplaceVerse], ["findReplaceVerse", findReplaceVerse]]) {
      const r = fn(clone(content), plain, new RegExp(esc(find), "g"), i, find.length, repl);
      const ed = extractEditableText(r.content);
      assert(ed === want, `${label} (${entry}): ${JSON.stringify(want)} (got ${JSON.stringify(ed)})`);
      assert(markers(r.content) === markers(content), `${label} (${entry}): every line marker survives (${markers(content)} -> ${markers(r.content)})`);
      assert(sig(r.content) === sig(content), `${label} (${entry}): every word keeps its alignment (got ${sig(r.content)})`);
      assert(extractPlainText(r.content) === wantPlain, `${label} (${entry}): plain text is the replaced text (got ${JSON.stringify(extractPlainText(r.content))})`);
      const delta = analyzeAlignmentDelta(content, r.content);
      assert(delta.unexpectedLosses.length === 0 && delta.afterAligned === delta.beforeAligned,
        `${label} (${entry}): the save guard sees no loss (${delta.beforeAligned} -> ${delta.afterAligned})`);
    }
  };
  const Z = (strong, word) =>
    `\\zaln-s |x-strong="${strong}" x-lemma="x" x-morph="x" x-occurrence="1" x-occurrences="1" x-content="x"\\*\\w ${word}|x-occurrence="1" x-occurrences="1"\\w*\\zaln-e\\*`;
  const parsed = (body) => ({ verseObjects: usfm.toJSON(`\\id ZEC\n\\c 1\n\\p\n\\v 1 ${body}\n`).chapters["1"]["1"].verseObjects });

  // Item 1: two breaks with a text leaf between them. usfm-js makes that leaf
  // from a blank line after `\p` (`",\n" \p "\n" \q1("“")`). All the after-text
  // went into the leaf between the breaks and the `\q1` was emptied, so the
  // opener moved off the `\q1` line onto the `\p` line.
  const blankAfterP = parsed(`${Z("H1", "say")},\n\\p\n\n\\q1 “${Z("H2", "I")} ${Z("H3", "go")}.”`);
  assert(extractEditableText(blankAfterP) === "say, \\p \\q1 “I go.”", `item 1: setup: editable text (got ${JSON.stringify(extractEditableText(blankAfterP))})`);
  check("item 1: say, “I -> say; “I (blank line after \\p)", blankAfterP, "say, “I", "say; “I", "say; \\p \\q1 “I go.”");
  check("item 1: say, “I -> say, ‘I (blank line after \\p, opener changed)", blankAfterP, "say, “I", "say, ‘I", "say, \\p \\q1 ‘I go.”");
  // The same blank line with nothing after the `\q1`: an added opener went
  // into the blank leaf, between `\p` and `\q1` (`say, “ I`, on main too).
  const blankAfterPBare = parsed(`${Z("H1", "say")},\n\\p\n\n\\q1 ${Z("H2", "I")} ${Z("H3", "go")}.`);
  check("item 1: say, I -> say, “I (blank line after \\p, bare \\q1)", blankAfterPBare, "say, I", "say, “I", "say, \\p \\q1 “I go.");
  check("item 1: say, I -> say; I (blank line after \\p, bare \\q1)", blankAfterPBare, "say, I", "say; I", "say; \\p \\q1 I go.");

  // Item 2 (pinned, main's behaviour kept): a `\ts\*` stays a split point. The
  // plain text puts a space at a bare `\ts\*` as at a `\q1`, so splitting
  // there is what saves the text that was typed: with `\ts\*` left out of the
  // split, `say; “I` saved as `say; “ I` (the opener written before it).
  const ts = () => ({ tag: "ts\\*", nextChar: "\n" });
  const tsAfter = { verseObjects: [zaln("H1", [w("say")]), t(",\n"), ts(), t("“"), zaln("H2", [w("I")]), t(" "), zaln("H3", [w("go")]), t(".”")] };
  check("item 2 (pin): say, “I -> say; “I (opener after \\ts\\*)", tsAfter, "say, “I", "say; “I", "say; \\ts\\* “I go.”");
  const tsBefore = { verseObjects: [zaln("H1", [w("say")]), t(", “\n"), ts(), zaln("H2", [w("I")]), t(" "), zaln("H3", [w("go")]), t(".”")] };
  check("item 2 (pin): say, “ I -> say; “I (opener glued to the word goes after \\ts\\*)", tsBefore, "say, “ I", "say; “I", "say; \\ts\\* “I go.”");
  check("item 2 (pin): say, “ I -> say; “ I (opener with a space after it stays before \\ts\\*)", tsBefore, "say, “ I", "say; “ I", "say; “ \\ts\\* I go.”");

  // Item 4: an added opener followed by more punctuation (`“—`) after a bare
  // break went before the break; only an opener that ended the gap moved.
  const bareQ1 = { verseObjects: [zaln("H1", [w("people")]), t(":\n"), { tag: "q1", type: "quote" }, zaln("H2", [w("this")]), t(" "), zaln("H3", [w("is")]), t(".")] };
  check("item 4: people: this -> people: “—this (bare \\q1)", bareQ1, "people: this", "people: “—this", "people: \\q1 “—this is.");
  // Its neighbours, as on main: a closing dash, and an opener with a space
  // after it, stay before the break.
  check("item 4: people: this -> people,— this (bare \\q1)", bareQ1, "people: this", "people,— this", "people,— \\q1 this is.");
  check("item 4: people: this -> people: “ this (bare \\q1)", bareQ1, "people: this", "people: “ this", "people: “ \\q1 this is.");

  // Item 5: `¿` opens a Spanish question; it leads the next line's first word
  // like `“`.
  assert(OPENING_PUNCT_RE.test("¿"), "item 5: ¿ is opening punctuation");
  const spanish = { verseObjects: [zaln("H1", [w("dijo")]), t(":\n"), { tag: "q1", type: "quote" }, zaln("H2", [w("Quién")]), t(" "), zaln("H3", [w("es")]), t("?")] };
  check("item 5: dijo: Quién -> dijo: ¿Quién (bare \\q1)", spanish, "dijo: Quién", "dijo: ¿Quién", "dijo: \\q1 ¿Quién es?");

  // Item 6: a `\q1` carrying the opener with no text before it (the seam
  // `say\q1 “I`). With an empty before-text the "before side unchanged" rule
  // always matched and put `, ‘` after the break; the guard refused that, and
  // the fallback dropped the `\q1` and unaligned every word.
  const seam = { verseObjects: [zaln("H1", [w("say")]), { tag: "q1", type: "quote", text: "“" }, zaln("H2", [w("I")]), t(" "), zaln("H3", [w("go")]), t(".”")] };
  check("item 6: say “I -> say, ‘I (seam, \\q1 carries the opener)", seam, "say “I", "say, ‘I", "say, \\q1 ‘I go.”");
  // Its neighbours keep main's layout: with no closing punctuation added,
  // nothing new goes before the break.
  check("item 6 (pin): say “I -> say ‘I (seam)", seam, "say “I", "say ‘I", "say\\q1 ‘I go.”");
  check("item 6 (pin): say “I -> say I (seam)", seam, "say “I", "say I", "say\\q1 I go.”");
}

// Case 93: a find/replace across a line break that sits after punctuation and a
// newline, with a different word count, keeps the break beside the words it did
// not change (#1321, item 1). ZEC 6:13 ULT as seeded stores `throne` `".\n"`
// `\q1` `And he will be`. Raw `throne.\nAnd` reads like the plain text, so the
// #1311 seam guard never ran, and smartRebuildRange's result went through with
// the break moved after the new words and the `"\n"` dropped
// (`throne. So then\q1 he`).
{
  console.log("\n[Case 93] Find/replace across a line break after punctuation keeps the break in place (#1321)");
  const sig = (content) => alignedWords(content).map((x) => `${x.text}:${x.strongs.join("+")}`).join("|");
  const markers = (content) => (extractEditableText(content).match(/\\(q\d?|p|ts\\\*)(?![a-z])/g) ?? []).join(" ");
  const clone = (c) => JSON.parse(JSON.stringify(c));
  const zecUlt = usfm.toJSON(readFileSync(resolve(repoRoot, "docs/samples/en_ult_38-ZEC.usfm"), "utf8"));
  const v613 = { verseObjects: zecUlt.chapters["6"]["13"].verseObjects };
  const plain = extractPlainText(v613);
  const find = "throne. And";
  const at = plain.indexOf(find);
  assert(at >= 0 && extractEditableText(v613).includes("throne. \\q1 And he"), `setup: ZEC 6:13 has the break after "throne." (got ${JSON.stringify(extractEditableText(v613))})`);
  // Every word but the replaced `And` keeps its alignment; `So` and `then` are new.
  const wantSig = sig(v613).replace(/\|And:[^|]*\|he:/, "|So:|then:|he:");
  assert(wantSig !== sig(v613), "setup: the replaced And is aligned");
  for (const [entry, fn] of [["smartReplaceVerse", smartReplaceVerse], ["findReplaceVerse", findReplaceVerse]]) {
    const r = fn(clone(v613), plain, /throne\. And/g, at, find.length, "throne. So then");
    const ed = extractEditableText(r.content);
    assert(ed.includes("throne. \\q1 So then he will be"), `${entry}: the break stays after "throne." (got ${JSON.stringify(ed)})`);
    assert(markers(r.content) === markers(v613), `${entry}: every line marker survives (${markers(v613)} -> ${markers(r.content)})`);
    assert(sig(r.content) === wantSig, `${entry}: untouched words keep their alignment (got ${sig(r.content)})`);
    assert(extractPlainText(r.content) === plain.replace(find, "throne. So then"), `${entry}: plain text is the replaced text`);
  }
  // The same replace when the stored plain text is stale (the lockstep walk
  // misses and the occurrence count runs): no exact result can be checked in
  // the stored text's terms, so the result is main's, never the flat rebuild.
  // Pinned as main's result, not as the right one.
  {
    const stale = plain.replace("Yahweh", "Yahwe");
    const r = findReplaceVerse(clone(v613), stale, /throne\. And/g, stale.indexOf(find), find.length, "throne. So then");
    const ed = extractEditableText(r.content);
    assert(ed.includes("throne. So then\\q1 he will be"), `stale stored text: main's result (got ${JSON.stringify(ed)})`);
    assert(markers(r.content) === markers(v613), `stale stored text: every line marker survives`);
    assert(sig(r.content) === wantSig, `stale stored text: alignment as main (got ${sig(r.content)})`);
  }
  // Same word count (the preserve path): unchanged by this fix.
  {
    const r = findReplaceVerse(clone(v613), plain, /throne\. And/g, at, find.length, "throne. Then");
    assert(extractEditableText(r.content).includes("throne. \\q1 Then he will be"), `throne. And -> throne. Then keeps the break (got ${JSON.stringify(extractEditableText(r.content))})`);
    assert(sig(r.content) === sig(v613).replace(/\|And:[^|]*\|he:/, "|Then:|he:"), `throne. And -> throne. Then: alignment (got ${sig(r.content)})`);
  }
}

// Case 95: a typed edit that adds punctuation at a bare line break (#1321,
// item 3). The exact-text guard picked its coordinates from the original
// verse only: with no `them.\q1 And` seam the stored and stripped texts agree,
// so it read the result's plain text (`name, this`, a space at the marker)
// against the typed text (`name,this`). Every path was refused, and the
// fallback rebuilt `name` and `this` unaligned. The `\qs` wrapper keeps the
// whole-verse tiers out, so the diff tier runs (as in Case 89).
{
  console.log("\n[Case 95] Typed punctuation at a bare line break keeps the untouched words aligned (#1321)");
  const words = (content) => alignedWords(content).map((x) => `${x.text}:${x.strongs.join("/")}`).join("|");
  const clone = (c) => JSON.parse(JSON.stringify(c));
  const selah = () => ({ tag: "qs", type: "quote", endTag: "qs*", children: [zaln("H9", [w("Selah")])] });
  const bare = { verseObjects: [zaln("H0", [w("my")]), t(" "), zaln("H1", [w("name")]), { type: "quote", tag: "q1" }, zaln("H2", [w("this")]), t(" "), zaln("H3", [w("set")]), t(". "), selah()] };
  const old = extractEditableText(bare);
  assert(old === "my name\\q1 this set. Selah", `setup: editable text (got ${JSON.stringify(old)})`);
  for (const [to, wantWords] of [
    ["name,\\q1 this", "my:H0|name:H1|this:H2|set:H3|Selah:H9"],
    // Not covered: `name;\q1 this` (also `:` and `.`) diffs as the stripped-only
    // space -> `;`, exactly like `;` typed after the chip, and takes Case 87's
    // typed fallback (the next raw space: `name\q1 this;set`). The stripped text
    // can't tell the two apart; left as on main.
    // The issue's example: both words change, so only they lose alignment.
    ["names,\\q1 these", "my:H0|names:|these:|set:H3|Selah:H9"],
  ]) {
    const nu = old.replace("name\\q1 this", to);
    const r = smartEditVerse(clone(bare), old, nu, { capturedFromDom: true });
    assert(extractEditableText(r.content) === nu, `typed ${to}: ${JSON.stringify(nu)} (got ${JSON.stringify(extractEditableText(r.content))})`);
    assert(words(r.content) === wantWords, `typed ${to}: ${wantWords} (got ${words(r.content)})`);
  }
}

// Case 96: a stored plain text out of step with a verse that has a header
// label (#1339). The server's extractor used to keep a `\sp` label's text in
// the stored plain text while the editor's skipped it, so a row could read
// `The woman said The man speaking the man ran.` where the tree's own text
// reads `The woman said the man ran.`. Find/replace searches the stored text,
// and the engine's position walk misses on it: its occurrence count then ran,
// landing on another word, in the label, or across it (a guarded range
// flattened the verse). Guessing where the match sits in the tree's text
// failed review twice (a label match edited a body word), so such a verse is
// refused (`staleRefused`, shown in the overlay) for every pick. A verse with
// no header label, or whose stored text is the tree's, takes main's path.
{
  console.log("\n[Case 96] Stale stored plain text beside a header label: a visible refusal, never a guessed word (#1339)");
  const words = (content) => alignedWords(content).map((x) => `${x.text}:${x.strongs.join("/")}`).join("|");
  const labels = (content) => JSON.stringify(content.verseObjects.filter((n) => n.tag === "sp").map((n) => n.text));
  const clone = (c) => JSON.parse(JSON.stringify(c));
  const refused = (verse, r, s, what) => {
    assert(r.staleRefused === true, `${what}: refused with the stale-text flag (got ${JSON.stringify(r.staleRefused)})`);
    assert(r.plainText === s, `${what}: refused, plain text is the stored one (got ${JSON.stringify(r.plainText)})`);
    assert(JSON.stringify(r.content) === JSON.stringify(verse), `${what}: refused, the verse is untouched (got ${JSON.stringify(extractEditableText(r.content))} ${labels(r.content)})`);
  };
  const verse = { verseObjects: [zaln("H0", [w("The")]), t(" "), zaln("H1", [w("woman")]), t(" "), zaln("H2", [w("said")]), t("\n"), { tag: "sp", text: "The man speaking\n" }, { tag: "q1", type: "quote" },
    zaln("H3", [w("the")]), t(" "), zaln("H4", [w("man")]), t(" "), zaln("H5", [w("ran")]), t(".")] };
  const fresh = "The woman said the man ran.";
  assert(extractPlainText(verse) === fresh, `setup: the tree's plain text (got ${JSON.stringify(extractPlainText(verse))})`);
  // The stored text as the server's extractor wrote it: label text inline.
  const withLabel = "The woman said The man speaking the man ran.";
  // An earlier stale word as well (shape 1 of #1339).
  const both = "The lady said The man speaking the man ran.";
  // Shape 1: the body's `man` and the label's `man`, on both stale texts.
  // Main edited `woman` for the label's pick.
  for (const s of [withLabel, both]) {
    const tag = s === both ? "stale word + label text" : "label text inline";
    refused(verse, findReplaceVerse(clone(verse), s, /man/g, s.lastIndexOf("man"), 3, "boy"), s, `${tag}: the body's man -> boy`);
    refused(verse, findReplaceVerse(clone(verse), s, /man/g, s.indexOf("man speaking"), 3, "boy"), s, `${tag}: the label's man -> boy`);
  }
  // Shape 2: `\W+`, `[^a-z]+`, `\S+` (and `.`, `man`, `the`) runs over the
  // label-inline text, including the ones touching the label: every pick is
  // refused, none shifts onto a later word.
  for (const re of [/\W+/g, /[^a-z]+/g, /\S+/g, /./g, /man/g, /the/gi]) {
    for (const m of withLabel.matchAll(re)) {
      refused(verse, findReplaceVerse(clone(verse), withLabel, re, m.index, m[0].length, "X"), withLabel, `label text inline, ${re} #${m.index} ${JSON.stringify(m[0])} -> "X"`);
    }
  }
  // Shape 3: a guarded match across the label (`said the`) on a stale text.
  // Main found no match in raw, isExactReplace's want could not match, and
  // the verse was flattened.
  {
    const lady = "The lady said the man ran.";
    refused(verse, findReplaceVerse(clone(verse), lady, /said the/g, lady.indexOf("said the"), 8, "said a"), lady, "stale text, said the -> said a across the label");
    refused(verse, findReplaceVerse(clone(verse), lady, /\S+/g, lady.indexOf("the"), 3, "a"), lady, "stale text, \\S+ the -> a");
    refused(verse, findReplaceVerse(clone(verse), lady, /lady/g, 4, 4, "girl"), lady, "stale text, the stale word lady -> girl");
  }
  // The reviewer's two-region shape (PR #1345): a label inside the verse and a
  // trailing one, so the stored text differs from the tree's in two places.
  // The shared prefix `The woman said the man ` runs into the first label, so
  // placing by it edited the body's `man` for a pick of the label's `man`.
  {
    const two = { verseObjects: [zaln("H0", [w("The")]), t(" "), zaln("H1", [w("woman")]), t(" "), zaln("H2", [w("said")]), t("\n"), { tag: "sp", text: "the man speaking\n" }, { tag: "q1", type: "quote" },
      zaln("H3", [w("the")]), t(" "), zaln("H4", [w("man")]), t(" "), zaln("H5", [w("ran")]), t(".\n"), { tag: "sp", text: "Narrator\n" }] };
    assert(extractPlainText(two) === fresh, `setup: two labels, the tree's plain text (got ${JSON.stringify(extractPlainText(two))})`);
    const s = "The woman said the man speaking the man ran. Narrator";
    refused(two, findReplaceVerse(clone(two), s, /man/g, s.indexOf("man speaking"), 3, "boy"), s, "two labels: the label's man -> boy");
    refused(two, findReplaceVerse(clone(two), s, /man/g, s.lastIndexOf("man"), 3, "boy"), s, "two labels: the body's man -> boy");
    refused(two, findReplaceVerse(clone(two), s, /Narrator/g, s.indexOf("Narrator"), 8, "Voice"), s, "two labels: the trailing label's Narrator -> Voice");
    refused(two, replaceAllInVerse(clone(two), s, /man/g, 3, "boy"), s, "two labels: replace all man -> boy");
  }
  // Replace all on a stale text beside a label: the whole verse is refused,
  // including when the only matches are in the label's text.
  refused(verse, replaceAllInVerse(clone(verse), withLabel, /man/g, 3, "boy"), withLabel, "replace all man -> boy on the label-inline text");
  refused(verse, replaceAllInVerse(clone(verse), withLabel, /speaking/g, 1, "talking"), withLabel, "replace all speaking (only in the label text)");
  // Not stale: the tree's own text, or only a whitespace difference, takes
  // main's path and edits the picked word.
  for (const s of [fresh, ` ${fresh.replace(" man", "  man")}\n`]) {
    const r = findReplaceVerse(clone(verse), s, /man/g, s.lastIndexOf("man"), 3, "boy");
    assert(r.staleRefused === undefined && extractEditableText(r.content) === "The woman said \\q1 the boy ran." && words(r.content) === "The:H0|woman:H1|said:H2|the:H3|boy:|ran:H5" && labels(r.content) === labels(verse),
      `not stale (${JSON.stringify(s)}): man -> boy as on main (got ${JSON.stringify(extractEditableText(r.content))} ${words(r.content)})`);
    const all = replaceAllInVerse(clone(verse), s, /man/g, 2, "boy");
    assert(all.staleRefused === undefined && extractEditableText(all.content) === "The woboy said \\q1 the boy ran.",
      `not stale (${JSON.stringify(s)}): replace all man -> boy as on main (got ${JSON.stringify(extractEditableText(all.content))})`);
  }
  // A stale text in a verse with no header label is not refused: main's path.
  {
    const plain = { verseObjects: [zaln("H0", [w("The")]), t(" "), zaln("H1", [w("woman")]), t(" "), zaln("H2", [w("said")]), t("\n"), { tag: "q1", type: "quote" },
      zaln("H3", [w("the")]), t(" "), zaln("H4", [w("man")]), t(" "), zaln("H5", [w("ran")]), t(".")] };
    const lady = "The lady said the man ran.";
    const r = findReplaceVerse(clone(plain), lady, /man/g, lady.indexOf("man"), 3, "boy");
    const main = smartReplaceVerse(clone(plain), lady, /man/g, lady.indexOf("man"), 3, "boy", { findReplace: true });
    assert(r.staleRefused === undefined && extractEditableText(r.content) === extractEditableText(main.content),
      `no header label, stale text: as main's engine (got ${JSON.stringify(extractEditableText(r.content))}, main ${JSON.stringify(extractEditableText(main.content))})`);
  }
}

// Case 97: a `\sp` label written as words (#1350). The import nests the label's
// `\w` words into the `sp` node (nestWordLabels), so plain and editable text
// skip them; the engine must too, or its raw text holds the label words and an
// edit lands on the wrong word (the #1311 failure). Real Door43 en_ust SNG 1:1
// (label at the verse end) and 1:4 (four labels, one with \zaln milestones).
// Every edit must leave each label's words exactly as they were. Their
// occurrence numbers are the one thing that may move: Door43 and the export
// count a word over the whole verse, label included, so changing a body "to"
// renumbers the label's "to"s too (the export would do the same). An edit to a
// word no label holds leaves every label byte for byte.
{
  console.log("\n[Case 97] Edits beside a \\sp label written as words leave the label exactly as it was (#1350)");
  const sng = usfm.toJSON(readFileSync(resolve(repoRoot, "api/src/fixtures/sng-sp-labels.usfm.txt"), "utf8")).chapters["1"];
  const verseOf = (v) => ({ verseObjects: nestWordLabels(sng[v].verseObjects) });
  const clone = (c) => JSON.parse(JSON.stringify(c));
  const labels = (content) => JSON.stringify(content.verseObjects.filter((n) => n && n.tag === "sp"));
  const noOcc = (k, v) => (k === "occurrence" || k === "occurrences" ? undefined : v);
  const labelWords = (content) => JSON.stringify(content.verseObjects.filter((n) => n && n.tag === "sp"), noOcc);
  const countedWhole = (content) => renumberTargetOccurrences(content.verseObjects) === content.verseObjects;
  const render = (content) => usfm.toUSFM({ headers: [], chapters: { 1: { 1: content } } }, { forcedNewLines: true });
  const labelBlocks = (content) => content.verseObjects.filter((n) => n && n.tag === "sp").map((n) => render({ verseObjects: [n] }));
  const words = (content) => alignedWords(content).map((x) => `${x.text}:${x.strongs.length}`).join("|");
  const v1 = verseOf("1");
  const v4 = verseOf("4");
  const p1 = extractPlainText(v1);
  const p4 = extractPlainText(v4);
  assert(p1 === "This is King Solomon’s most beautiful song.", `setup: 1:1 plain skips the label (got ${JSON.stringify(p1)})`);

  // Find/replace after a label: "to" in "a king to me" (the label before it
  // holds two "to"s of its own).
  {
    const at = p4.indexOf("king to") + 5;
    for (const [entry, fn] of [["smartReplaceVerse", smartReplaceVerse], ["findReplaceVerse", findReplaceVerse]]) {
      const r = fn(clone(v4), p4, /to/g, at, 2, "for");
      const want = p4.slice(0, at) + "for" + p4.slice(at + 2);
      assert(extractPlainText(r.content) === want, `${entry}: to -> for after the labels edits the picked word (got ${JSON.stringify(extractPlainText(r.content))})`);
      assert(labelWords(r.content) === labelWords(v4), `${entry}: to -> for: every label keeps its words`);
      assert(countedWhole(r.content), `${entry}: to -> for: occurrences are counted over the whole verse, labels included`);
    }
    // "king" is in no label: every label stays byte for byte.
    const k = p4.indexOf("king");
    for (const [entry, fn] of [["smartReplaceVerse", smartReplaceVerse], ["findReplaceVerse", findReplaceVerse]]) {
      const r = fn(clone(v4), p4, /king/g, k, 4, "ruler");
      assert(extractPlainText(r.content) === p4.replace("king", "ruler"), `${entry}: king -> ruler (got ${JSON.stringify(extractPlainText(r.content))})`);
      assert(labels(r.content) === labels(v4), `${entry}: king -> ruler: every label is unchanged`);
      assert(JSON.stringify(labelBlocks(r.content)) === JSON.stringify(labelBlocks(v4)), `${entry}: king -> ruler: the labels render to the same USFM`);
    }
  }
  // Find/replace of the last word before a label at the verse end.
  {
    const at = p1.indexOf("song");
    const r = findReplaceVerse(clone(v1), p1, /song/g, at, 4, "poem");
    assert(extractPlainText(r.content) === "This is King Solomon’s most beautiful poem.", `find song -> poem before the label (got ${JSON.stringify(extractPlainText(r.content))})`);
    assert(labels(r.content) === labels(v1), "find song -> poem: the label is unchanged");
  }
  // Typed edits: a word change after a label, a deletion before one.
  {
    const old = extractEditableText(v4);
    assert(!/speaking/.test(old), `setup: 1:4 editable text skips the labels (got ${JSON.stringify(old)})`);
    const r = smartEditVerse(clone(v4), old, old.replace("king to me", "king for me"), { capturedFromDom: true });
    assert(extractEditableText(r.content) === old.replace("king to me", "king for me"), `typed to -> for (got ${JSON.stringify(extractEditableText(r.content))})`);
    assert(labelWords(r.content) === labelWords(v4) && countedWhole(r.content), "typed to -> for: every label keeps its words; occurrences counted over the whole verse");
    const kr = smartEditVerse(clone(v4), old, old.replace("king", "ruler"), { capturedFromDom: true });
    assert(labels(kr.content) === labels(v4), "typed king -> ruler: every label is unchanged");
    const before = words(v4).split("|").filter((x) => !x.startsWith("to:")).join("|");
    const after = words(r.content).split("|").filter((x) => !x.startsWith("to:") && !x.startsWith("for:")).join("|");
    assert(after === before, `typed to -> for: untouched words keep their alignment (got ${after})`);
    const old1 = extractEditableText(v1);
    const d = smartEditVerse(clone(v1), old1, old1.replace(" beautiful", ""), { capturedFromDom: true });
    assert(extractEditableText(d.content) === old1.replace(" beautiful", ""), `typed delete before the label (got ${JSON.stringify(extractEditableText(d.content))})`);
    assert(labels(d.content) === labels(v1), "typed delete before the label: the label is unchanged");
    // The label still sits just before the `\q1` that opens verse 2's line.
    // The marker tiers re-place the `\q1` right after "song." (the label is
    // invisible to them), i.e. after the label; left there, the export writes
    // `\q1 \sp …` and verse 2 opens inside the speaker label (review of #1350).
    const followerOfLabel = (content) => {
      const vos = content.verseObjects;
      const i = vos.findIndex((n) => n && n.tag === "sp");
      return vos[i + 1]?.tag ?? "end";
    };
    assert(followerOfLabel(v1) === "q1" && followerOfLabel(d.content) === "q1", `typed delete before the label: label still followed by \\q1 (got ${followerOfLabel(d.content)})`);
    // Retyping the whole verse runs the reassembly and diff tiers end to end.
    // Saved with the label in place, or refused; never saved with it moved.
    const all = smartEditVerse(clone(v1), old1, "This is a song by King Solomon.", { capturedFromDom: true });
    assert(labels(all.content) === labels(v1), `typed rewrite of 1:1: the label is unchanged (got ${labels(all.content)})`);
    assert(all.labelRefused === true || followerOfLabel(all.content) === "q1", `typed rewrite of 1:1: label not moved (got ${followerOfLabel(all.content)})`);
    // Where each label sits: the number of top-level line markers before it
    // (so "before the 2nd \q1", not just "before a \q1"; review H4), and the
    // tag of the marker right after it.
    const lineMarker = (n) => n && (n.type === "quote" || n.type === "paragraph" || /^ts/.test(n.tag ?? "")) && n.tag !== "qs";
    const anchors = (content) => {
      const out = [];
      let m = 0;
      content.verseObjects.forEach((n, i, all) => {
        if (n && n.tag === "sp") out.push(`${m}:${all[i + 1]?.tag ?? "end"}`);
        else if (lineMarker(n)) m++;
      });
      return JSON.stringify(out);
    };
    // What the engine does with the same edit on the verse with its labels taken
    // out: the labels must change nothing else.
    const bare = (content) => ({ verseObjects: content.verseObjects.filter((n) => !(n && n.tag === "sp")) });
    const sameAsBare = (content, typedText, result) => {
      const b = bare(content);
      const r = smartEditVerse(clone(b), extractEditableText(b), typedText, { capturedFromDom: true });
      return extractEditableText(result.content) === extractEditableText(r.content);
    };
    // Review G4: two edits on opposite sides of a label, diffed against an
    // older pinned base (a save typed before the previous one landed), are one
    // ordinary save: not refused, both edits in, labels kept in place.
    const two = old.replace("take me to your home", "bring me to your home").replace("like a king", "like a ruler");
    const g4 = smartEditVerse(clone(v4), old, two, { capturedFromDom: true });
    assert(!g4.labelRefused && sameAsBare(v4, two, g4) && labelWords(g4.content) === labelWords(v4) && anchors(g4.content) === anchors(v4),
      `edits on both sides of a label against an old base: saved, labels kept in place (got ${anchors(g4.content)})`);
    // Review H1: a punctuation-only edit used to be refused anywhere in a
    // labelled verse (the whole-verse relayout blanked the label). Far from a
    // label, right before one, and the verse-final one: saved, labels in place.
    for (const [name, base, f] of [
      ["far from a label (quickly; -> quickly,)", v4, (s) => s.replace("quickly;", "quickly,")],
      ["right before a label (bedroom. -> bedroom;)", v4, (s) => s.replace("bedroom. \\q1", "bedroom; \\q1")],
      ["deleting the period before a label", v4, (s) => s.replace("bedroom. \\q1", "bedroom \\q1")],
      ["before the verse-final label (song. -> song!)", v1, (s) => s.replace("song.", "song!")],
    ]) {
      const o = extractEditableText(base);
      const r = smartEditVerse(clone(base), o, f(o), { capturedFromDom: true });
      assert(!r.labelRefused && sameAsBare(base, f(o), r) && labels(r.content) === labels(base) && anchors(r.content) === anchors(base),
        `punctuation ${name}: saved, labels unchanged and in place (got ${anchors(r.content)})`);
    }
    // Review H5: retagging the line marker right after a label (\q1 -> \q2)
    // keeps the label in front of it.
    const retag = old.replace("bedroom. \\q1 We", "bedroom. \\q2 We");
    const rt = smartEditVerse(clone(v4), old, retag, { capturedFromDom: true });
    const wantRetag = JSON.parse(anchors(v4));
    wantRetag[1] = wantRetag[1].replace(":q1", ":q2"); // label 2 sits before that \q1
    assert(!rt.labelRefused && extractEditableText(rt.content) === retag && anchors(rt.content) === JSON.stringify(wantRetag),
      `\\q1 -> \\q2 after a label: saved, label still before it (got ${anchors(rt.content)})`);
    // No change at all hands back the caller's own tree.
    const same = clone(v4);
    assert(smartEditVerse(same, old, old).content === same, "typed no-op: the same tree comes back");
    // The caller's tree (often the pinned base / live React state) is never
    // written to, even when the edit renumbers the label words' occurrences.
    const input = clone(v4);
    const snapshot = JSON.stringify(input);
    const moved = smartEditVerse(input, old, old.replace("king to me", "king for me"), { capturedFromDom: true });
    assert(JSON.stringify(input) === snapshot && labels(moved.content) !== labels(input), "typed to -> for: the input tree is unchanged though the result's label occurrences moved");
    const finput = clone(v4);
    findReplaceVerse(finput, p4, /to/g, p4.indexOf("king to") + 5, 2, "for");
    assert(JSON.stringify(finput) === snapshot, "find to -> for: the input tree is unchanged");
    // A nested label that still carries an empty `text` is a word label too,
    // and comes back with it.
    const withEmpty = clone(v1);
    withEmpty.verseObjects.find((n) => n.tag === "sp").text = "";
    const e = smartEditVerse(clone(withEmpty), old1, old1.replace(" beautiful", ""), { capturedFromDom: true });
    assert(extractEditableText(e.content) === old1.replace(" beautiful", "") && labels(e.content) === labels(withEmpty), `text "" label: edit applied, label kept exactly (got ${labels(e.content)})`);
  }
  // An edit whose range crosses a label. Labels are anchored to the line
  // marker after them, so a replace across one goes through like the same
  // replace across a bare \q1 (H4: each label stays before the same marker).
  // An edit that removes a line marker in a labelled verse can't keep that
  // anchor and is refused: the verse comes back unchanged, flagged.
  {
    const lineMarker = (n) => n && (n.type === "quote" || n.type === "paragraph" || /^ts/.test(n.tag ?? "")) && n.tag !== "qs";
    const anchors = (content) => {
      const out = [];
      let m = 0;
      content.verseObjects.forEach((n, i, all) => {
        if (n && n.tag === "sp") out.push(`${m}:${all[i + 1]?.tag ?? "end"}`);
        else if (lineMarker(n)) m++;
      });
      return JSON.stringify(out);
    };
    const warn = console.warn;
    console.warn = () => {};
    try {
      // "bedroom. We" -> "bedroom; we": before #1360 the engine saved "we" at
      // the end of the previous line, in front of the label ("bedroom; we \sp
      // The woman… \q1 are very happy"), so this was refused. The recased
      // word now keeps its place after the `\q1`, so the replace saves, the
      // label still between "bedroom;" and "we".
      const at = p4.indexOf("bedroom. We");
      const f = findReplaceVerse(clone(v4), p4, /bedroom\. We/g, at, 11, "bedroom; we");
      const fText = extractPlainText(f.content);
      const fUsfm = render(f.content);
      assert(!f.labelRefusals && fText === p4.replace("bedroom. We", "bedroom; we") && labelWords(f.content) === labelWords(v4) && anchors(f.content) === anchors(v4) &&
        /bedroom\|[^\n]*\\zaln-e\\\*; \\sp /.test(fUsfm) && /\n\\q1 \\w we\|/.test(fUsfm),
        `find across a label that recases the word after it: saved, label still before "\\q1 we" (got ${JSON.stringify(fText.slice(90, 140))})`);
      const old = extractEditableText(v4);
      const d = smartEditVerse(clone(v4), old, old.replace("to your home. \\q1 He is like", "like"), { capturedFromDom: true });
      assert(labels(d.content) === labels(v4) && d.labelRefused === true && d.content.verseObjects === v4.verseObjects || (d.labelRefused === true && labels(d.content) === labels(v4)),
        "typed delete of a line marker in a labelled verse: refused (flagged), labels kept");
      const h = p4.indexOf("home. He is");
      const ok = findReplaceVerse(clone(v4), p4, /home\. He is/g, h, 11, "home. She is");
      assert(extractPlainText(ok.content) === p4.replace("home. He is", "home. She is") && labelWords(ok.content) === labelWords(v4), "find across a label, text kept on both sides: replaced, labels kept");
    } finally {
      console.warn = warn;
    }
  }
}

// Case 98: a word label keeps its place in the WORD sequence, not just its
// line-marker ordinal (review round 4 of #1350, item 1). Removing the `\q2`
// before a label and adding one after it keeps the marker count, so a count
// check let the label land mid-speech: before "\q2 a king" instead of before
// "\q1 He is". Each label's anchor marker must sit between the same surviving
// words as before; otherwise the edit is refused with reason "label-moved".
{
  console.log("\n[Case 98] A line marker moved across a word label is refused; ordinary edits around it still save (#1350)");
  const sng = usfm.toJSON(readFileSync(resolve(repoRoot, "api/src/fixtures/sng-sp-labels.usfm.txt"), "utf8")).chapters["1"];
  const v4 = { verseObjects: nestWordLabels(sng["4"].verseObjects) };
  const clone = (c) => JSON.parse(JSON.stringify(c));
  const labels = (content) => JSON.stringify(content.verseObjects.filter((n) => n && n.tag === "sp"));
  const noOcc = (k, v) => (k === "occurrence" || k === "occurrences" ? undefined : v);
  const labelWords = (content) => JSON.stringify(content.verseObjects.filter((n) => n && n.tag === "sp"), noOcc);
  // Each label with the first body word after it and the last before it.
  const around = (content) => {
    const vos = content.verseObjects;
    return JSON.stringify(vos.flatMap((n, i) => {
      if (!(n && n.tag === "sp")) return [];
      const before = extractPlainText({ verseObjects: vos.slice(0, i).filter((x) => !(x && x.tag === "sp")) }).split(" ").pop();
      const after = extractPlainText({ verseObjects: vos.slice(i + 1).filter((x) => !(x && x.tag === "sp")) }).split(" ")[0] ?? "";
      return [`${before}|${after}`];
    }));
  };
  const old = extractEditableText(v4);
  const warn = console.warn;
  console.warn = () => {};
  try {
    for (const [name, typed] of [
      ["\\q2 removed before a label, one added after it", old.replace("quickly; \\q2 take", "quickly; take").replace("He is like a king", "He is like \\q2 a king")],
      ["\\q2 removed after a label, one added before it", old.replace("me; \\q2 I desire", "me; I desire").replace("Take me quickly;", "Take me \\q2 quickly;")],
    ]) {
      assert(typed !== old && (typed.match(/\\q/g) ?? []).length === (old.match(/\\q/g) ?? []).length, `setup: ${name} keeps the marker count`);
      const r = smartEditVerse(clone(v4), old, typed, { capturedFromDom: true });
      assert(r.labelRefused === true && r.labelRefusedReason === "label-moved" && labels(r.content) === labels(v4) && extractEditableText(r.content) === old,
        `${name}: refused as label-moved, verse unchanged (got refused=${r.labelRefused} reason=${r.labelRefusedReason} ${around(r.content)})`);
    }
    // Still saved: a word added at the end of the line before a label, a word
    // added at the start of the line after one, a repeated word ("me" x4)
    // changed next to one; each label keeps its neighbours.
    for (const [name, typed, wantAround] of [
      ["word added before a label", old.replace("your home.", "your lovely home."), (a) => a.replace('"home.|He"', '"home.|He"')],
      ["word added after a label", old.replace("\\q1 He is", "\\q1 Now he is"), (a) => a.replace('"home.|He"', '"home.|Now"')],
      ["repeated word changed beside a label", old.replace("king to me;", "king to us;"), (a) => a],
    ]) {
      const r = smartEditVerse(clone(v4), old, typed, { capturedFromDom: true });
      assert(!r.labelRefused && extractEditableText(r.content) === typed && labelWords(r.content) === labelWords(v4) && around(r.content) === wantAround(around(v4)),
        `${name}: saved, labels in place (got refused=${r.labelRefused} ${around(r.content)})`);
    }
    // A shape refusal (a label not followed by a line marker) says so.
    const odd = clone(v4);
    const i = odd.verseObjects.findIndex((n) => n && n.tag === "sp");
    odd.verseObjects.splice(i + 1, 0, { type: "text", text: "x " });
    const oddText = extractEditableText(odd);
    const s = smartEditVerse(clone(odd), oddText, oddText.replace("quickly;", "quickly,"), { capturedFromDom: true });
    assert(s.labelRefused === true && s.labelRefusedReason === "label-shape", `label followed by text: refused as label-shape (got ${s.labelRefusedReason})`);
    // A line break added in a labelled verse: refused as line-breaks.
    const lb = smartEditVerse(clone(v4), old, old.replace("He is like a king", "He is like \\q2 a king"), { capturedFromDom: true });
    assert(lb.labelRefused === true && lb.labelRefusedReason === "line-breaks", `line break added: refused as line-breaks (got ${lb.labelRefusedReason})`);
    // The toast names the actual reason: only a line-break change says so.
    const texts = ["line-breaks", "label-moved", "label-shape"].map(labelRefusalText);
    assert(new Set(texts).size === 3 && /added or removed/.test(texts[0]) && !/added or removed/.test(texts[1]) && !/added or removed/.test(texts[2]),
      `each refusal reason has its own message (got ${JSON.stringify(texts)})`);
  } finally {
    console.warn = warn;
  }
}

// Case 99: a replace that changes the punctuation before a line break AND the
// case of a word next to it keeps that word on its own side of the break
// (#1360). ZEC 9:10 UST `wars. Your` -> `wars; your` saved `wars; your\q1
// king`: the range rebuild matched words case-sensitively, so `your` was a new
// word, placed after `wars` (before the `\q1`), and `Your` was dropped. The
// position check let it through because the marker sat between "changed" words.
{
  console.log("\n[Case 99] Punctuation + case change beside a line break keeps the word on its own line (#1360)");
  const zecUst = usfm.toJSON(readFileSync(resolve(repoRoot, "docs/samples/en_ust_38-ZEC.usfm"), "utf8"));
  const clone = (c) => JSON.parse(JSON.stringify(c));
  const real = { verseObjects: zecUst.chapters["9"]["10"].verseObjects };
  // The same seam with the words aligned (the sample leaves `wars`/`Your`
  // bare), so the aligned count says something: `they use in wars` under H1,
  // `Your king` under H2, `will` under H3.
  const q1 = { tag: "q1", nextChar: " ", type: "quote" };
  const aligned = {
    verseObjects: [
      t("I break the bows "),
      zaln("H1", [w("they"), t(" "), w("use"), t(" "), w("in"), t(" "), w("wars")]),
      t(".\n"),
      q1,
      zaln("H2", [w("Your"), t(" "), w("king")]),
      t(" "),
      zaln("H3", [w("will")]),
      t(" rule."),
    ],
  };
  // Aligned words only, as `text:strongs`.
  const strongsOf = (content) => alignedWords(content).filter((x) => x.strongs.length).map((x) => `${x.text}:${x.strongs.join("+")}`);
  const run = (content, find, replacement, all = false) => {
    const plain = extractPlainText(content);
    const at = plain.indexOf(find);
    assert(at >= 0, `setup: verse contains ${JSON.stringify(find)}`);
    const re = new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g");
    return all ? replaceAllInVerse(clone(content), plain, re, 1, replacement) : findReplaceVerse(clone(content), plain, re, at, find.length, replacement);
  };
  const around = (content, word) => {
    const ed = extractEditableText(content);
    const i = ed.indexOf(word);
    return ed.slice(i, i + 24);
  };
  // The issue's repro, on the real tree.
  {
    const r = run(real, "wars. Your", "wars; your");
    assert(around(r.content, "wars") === "wars; \\q1 your king will", `ZEC 9:10 UST wars. Your -> wars; your: break stays before "your" (got ${JSON.stringify(around(r.content, "wars"))})`);
    assert(alignedWords(r.content).filter((x) => x.strongs.length).length === alignedWords(real).filter((x) => x.strongs.length).length, "ZEC 9:10 UST: aligned word count unchanged");
  }
  // Aligned: only the recased word leaves its milestone; every other word keeps its strongs.
  for (const [find, replacement, want, recased] of [
    ["wars. Your", "wars; your", "wars; \\q1 your king will", ["your"]],
    // The mirror: the word BEFORE the break is recased.
    ["wars. Your", "Wars; Your", "Wars; \\q1 Your king will", ["Wars"]],
    ["wars. Your", "Wars; your", "Wars; \\q1 your king will", ["Wars", "your"]],
    ["wars. Your king", "wars; your King", "wars; \\q1 your King will", ["your", "King"]],
    // Case only, no punctuation change (the preserve path, already right).
    ["wars. Your", "wars. your", "wars. \\q1 your king will", ["your"]],
  ]) {
    const r = run(aligned, find, replacement);
    assert(around(r.content, find.slice(0, 4).replace("w", replacement[0])) === want,
      `aligned ${find} -> ${replacement}: break stays put (got ${JSON.stringify(extractEditableText(r.content))})`);
    const before = strongsOf(aligned);
    const after = strongsOf(r.content);
    const kept = before.filter((s) => !recased.some((x) => s.toLowerCase().startsWith(`${x.toLowerCase()}:`)));
    assert(kept.every((s) => after.includes(s)) && after.length === before.length - recased.length,
      `aligned ${find} -> ${replacement}: only ${recased.join(", ")} unaligned (before ${JSON.stringify(before)}, after ${JSON.stringify(after)})`);
  }
  // An exact match wins over a case-only one: deleting `the` from `the The
  // cat` must keep the untouched `The` (H2) aligned, not recase `the` (H1)
  // into its place.
  {
    const dup = { verseObjects: [zaln("H1", [w("the")]), t(" "), zaln("H2", [w("The")]), t(" "), zaln("H3", [w("cat")]), t(".")] };
    const r = run(dup, "the The cat.", "The cat;");
    assert(extractPlainText(r.content) === "The cat;" && JSON.stringify(strongsOf(r.content)) === JSON.stringify(["The:H2", "cat:H3"]),
      `the The cat. -> The cat;: exact survivors keep their alignment (got ${JSON.stringify(extractPlainText(r.content))} ${JSON.stringify(strongsOf(r.content))})`);
  }
  // Replace all takes the same path.
  {
    const r = run(aligned, "wars. Your", "wars; your", true);
    assert(around(r.content, "wars") === "wars; \\q1 your king will", `replace all: break stays before "your" (got ${JSON.stringify(around(r.content, "wars"))})`);
  }
}

// #1354 item 3: a `\sp` label written as plain text (`\sp The woman speaking
// to herself`, 4 of the 41 Door43 en_ust SNG labels) must never be dropped or
// blanked by an edit. Before: find "bedroom. We" -> "bedroom; we" across one
// left 0 of SNG 1:4's 4 labels, and a punctuation edit far from any label
// blanked all four texts. The verse is SNG 1:4 with every word label turned
// into the plain-text shape usfm-js gives `\sp text` ({tag:"sp", text}).
{
  console.log("\n[#1354 item 3] An edit never drops or blanks a plain-text \\sp label");
  const sng = usfm.toJSON(readFileSync(resolve(repoRoot, "api/src/fixtures/sng-sp-labels.usfm.txt"), "utf8")).chapters["1"];
  const asPlain = (vos) => vos.map((n) => (n && n.tag === "sp" ? { tag: "sp", text: `${headerLabelText(n)}\n` } : n));
  const v4 = { verseObjects: asPlain(nestWordLabels(sng["4"].verseObjects)) };
  const v1 = { verseObjects: asPlain(nestWordLabels(sng["1"].verseObjects)) };
  const clone = (c) => JSON.parse(JSON.stringify(c));
  const labelTexts = (content) => JSON.stringify(content.verseObjects.filter((n) => n && n.tag === "sp").map((n) => n.text));
  const lineMarker = (n) => n && (n.type === "quote" || n.type === "paragraph" || /^ts/.test(n.tag ?? "")) && n.tag !== "qs";
  const anchors = (content) => {
    const out = [];
    let m = 0;
    content.verseObjects.forEach((n, i, all) => {
      if (n && n.tag === "sp") out.push(`${m}:${all[i + 1]?.tag ?? "end"}`);
      else if (lineMarker(n)) m++;
    });
    return JSON.stringify(out);
  };
  assert(JSON.parse(labelTexts(v4)).length === 4 && JSON.parse(labelTexts(v4)).every((x) => x.length > 5), `setup: 4 plain-text labels (got ${labelTexts(v4)})`);
  const p4 = extractPlainText(v4);
  const old = extractEditableText(v4);
  const warn = console.warn;
  console.warn = () => {};
  try {
    // The reported case: refused (or saved with every label in place).
    const at = p4.indexOf("bedroom. We");
    const f = findReplaceVerse(clone(v4), p4, /bedroom\. We/g, at, 11, "bedroom; we");
    assert(labelTexts(f.content) === labelTexts(v4) && (f.labelRefusals === 1 ? extractPlainText(f.content) === p4 : anchors(f.content) === anchors(v4)),
      `find "bedroom. We" -> "bedroom; we": no label dropped (got ${labelTexts(f.content)}, refused=${f.labelRefusals})`);
    const s = smartReplaceVerse(clone(v4), p4, /bedroom\. We/g, at, 11, "bedroom; we", { findReplace: true });
    assert(labelTexts(s.content) === labelTexts(v4), `smartReplaceVerse across a plain label: no label dropped (got ${labelTexts(s.content)})`);
    const ty = smartEditVerse(clone(v4), old, old.replace("bedroom. \\q1 We", "bedroom; \\q1 we"), { capturedFromDom: true });
    assert(labelTexts(ty.content) === labelTexts(v4), `typed "bedroom. We" -> "bedroom; we": no label dropped (got ${labelTexts(ty.content)})`);
    // Ordinary edits save, every label text and place kept.
    for (const [name, base, f2] of [
      ["punctuation far from a label (quickly; -> quickly,)", v4, (x) => x.replace("quickly;", "quickly,")],
      ["punctuation right before a label (bedroom. -> bedroom;)", v4, (x) => x.replace("bedroom. \\q1", "bedroom; \\q1")],
      ["a word after a label (king to me -> king for me)", v4, (x) => x.replace("king to me", "king for me")],
      ["a word before the verse-final label (song -> poem)", v1, (x) => x.replace("song", "poem")],
    ]) {
      const o = extractEditableText(base);
      const r = smartEditVerse(clone(base), o, f2(o), { capturedFromDom: true });
      assert(!r.labelRefused && extractEditableText(r.content) === f2(o) && labelTexts(r.content) === labelTexts(base) && anchors(r.content) === anchors(base),
        `${name}: saved, labels unchanged and in place (got refused=${r.labelRefused} ${labelTexts(r.content)} ${anchors(r.content)})`);
    }
    const k = p4.indexOf("king");
    const fk = findReplaceVerse(clone(v4), p4, /king/g, k, 4, "ruler");
    assert(extractPlainText(fk.content) === p4.replace("king", "ruler") && labelTexts(fk.content) === labelTexts(v4) && anchors(fk.content) === anchors(v4),
      `find king -> ruler: replaced, labels kept (got ${labelTexts(fk.content)})`);
    // An edit across a label's line marker: refused or kept, never dropped.
    const d = smartEditVerse(clone(v4), old, old.replace("to your home. \\q1 He is like", "like"), { capturedFromDom: true });
    assert(labelTexts(d.content) === labelTexts(v4), `typed delete across a plain label's line marker: no label dropped (got ${labelTexts(d.content)})`);
  } finally {
    console.warn = warn;
  }
}

// #1354 item 4: an edit renumbers a word label's own `x-occurrence` numbers.
// Intended: Door43 and the export count a word over the whole verse, label
// words included, so changing a body "to" moves the label's "to"s down too.
{
  console.log("\n[#1354 item 4] An edit renumbers label words' occurrences over the whole verse (intended)");
  const sng = usfm.toJSON(readFileSync(resolve(repoRoot, "api/src/fixtures/sng-sp-labels.usfm.txt"), "utf8")).chapters["1"];
  const v4 = { verseObjects: nestWordLabels(sng["4"].verseObjects) };
  const labelTo = (content) => content.verseObjects.filter((n) => n && n.tag === "sp").map((l) => {
    const out = [];
    const walk = (ns) => { for (const n of ns ?? []) { if (n?.type === "word" && n.text === "to") out.push(`${n.occurrence}/${n.occurrences}`); if (Array.isArray(n?.children)) walk(n.children); } };
    walk(l.children);
    return out.join(",");
  }).join(" ");
  // Door43: body "to" 1/6, label 1 "to" 2/6, body 3/6 ("king to me"), body
  // 4/6, label 3 "to" 5/6, label 4 (the last, after \ts\*) "to" 6/6.
  assert(labelTo(v4) === "2/6  5/6 6/6", `setup: label "to" occurrences as Door43 numbers them (got ${JSON.stringify(labelTo(v4))})`);
  const old = extractEditableText(v4);
  const r = smartEditVerse(JSON.parse(JSON.stringify(v4)), old, old.replace("king to me", "king for me"), { capturedFromDom: true });
  assert(!r.labelRefused && labelTo(r.content) === "2/5  4/5 5/5", `"king to me" -> "king for me": the label "to"s are renumbered 2/5, 4/5 and 5/5 (got ${JSON.stringify(labelTo(r.content))})`);
}

// Case 100: three more find/replace shapes beside a line break that moved a
// word across it, dropped the `\q1`, or unaligned an untouched word (#1361).
// Each keeps the break before the word that sat after it, and only the words
// the replace changed leave their milestone.
{
  console.log("\n[Case 100] Find/replace beside a bare marker, a marker carrying an opener, and a swapped word keeps the break (#1361)");
  const clone = (c) => JSON.parse(JSON.stringify(c));
  const q1 = (text) => (text === undefined ? { tag: "q1", nextChar: " ", type: "quote" } : { tag: "q1", nextChar: " ", type: "quote", text });
  const strongsOf = (content) => alignedWords(content).filter((x) => x.strongs.length).map((x) => `${x.text}:${x.strongs.join("+")}`);
  const markers = (content) => content.verseObjects.filter((n) => n && n.tag === "q1").length;
  const run = (content, find, replacement) => {
    const plain = extractPlainText(content);
    const at = plain.indexOf(find);
    assert(at >= 0, `setup: verse contains ${JSON.stringify(find)}`);
    const re = new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g");
    return findReplaceVerse(clone(content), plain, re, at, find.length, replacement);
  };
  const check = (label, content, find, replacement, wantRe, unaligned) => {
    const r = run(content, find, replacement);
    const ed = extractEditableText(r.content);
    const plain = extractPlainText(content);
    assert(extractPlainText(r.content) === plain.replace(find, replacement), `${label}: text is the replacement (got ${JSON.stringify(extractPlainText(r.content))})`);
    assert(markers(r.content) === markers(content) && wantRe.test(ed), `${label}: the \\q1 stays before the word after it (got ${JSON.stringify(ed)})`);
    const before = strongsOf(content);
    const after = strongsOf(r.content);
    const kept = before.filter((s) => !unaligned.includes(s.split(":")[0]));
    assert(kept.every((s) => after.includes(s)) && after.length === kept.length,
      `${label}: only ${unaligned.join(", ")} unaligned (before ${JSON.stringify(before)}, after ${JSON.stringify(after)})`);
  };
  // 1. A bare line marker (no text node on either side): the match crosses
  //    the seam, where raw reads `warsYour`.
  const bare = { verseObjects: [t("use in "), zaln("H1", [w("wars")]), q1(), zaln("H2", [w("Your"), t(" "), w("king")]), t(" rules.")] };
  check("bare marker, wars Your -> wars; your", bare, "wars Your", "wars; your", /wars;\s*\\q1 your king rules/, ["Your"]);
  // 2. A line marker carrying the line-leading opener (usfm-js parks `“` on
  //    the `\q1` node, as in ZEC 1:14 ULT).
  const opener = { verseObjects: [t("use in "), zaln("H1", [w("wars")]), t(".\n"), q1("“"), zaln("H2", [w("Your"), t(" "), w("king")]), t(" rules.”")] };
  check("opener marker, wars. “Your -> wars; “your", opener, "wars. “Your", "wars; “your", /wars;\s*\\q1 “your king rules/, ["Your"]);
  check("opener marker, mirror: wars. “Your -> Wars; “Your", opener, "wars. “Your", "Wars; “Your", /Wars;\s*\\q1 “Your king rules/, ["wars"]);
  // The real verse: `Yahweh of Armies:` ⏎ `\q1 “I have been jealous`.
  {
    const zecUlt = usfm.toJSON(readFileSync(resolve(repoRoot, "docs/samples/en_ult_38-ZEC.usfm"), "utf8"));
    const real = { verseObjects: zecUlt.chapters["1"]["14"].verseObjects };
    check("ZEC 1:14 ULT, Armies: “I -> armies; “I", real, "Armies: “I", "armies; “I", /of armies;\s*\\q1 “I have been/, ["Armies"]);
  }
  // With no surviving word the range rebuild can't run; the fallback may
  // move the break but must never drop it (or its opener).
  {
    const r = run(opener, "wars. “Your", "fights; “the");
    assert(markers(r.content) === 1 && extractPlainText(r.content) === "use in fights; “the king rules.”",
      `opener marker, no surviving word: the \\q1 is kept (got ${JSON.stringify(extractEditableText(r.content))})`);
  }
  // 3. A word swapped right after a line break: the new word takes the old
  //    one's place after the break, as the typed path saves it.
  const swap = { verseObjects: [t("use in "), zaln("H1", [w("wars")]), t(".\n"), q1(), zaln("H2", [w("Your"), t(" "), w("king")]), t(" rules.")] };
  check("swap after a break, wars. Your -> wars; The", swap, "wars. Your", "wars; The", /wars;\s*\\q1 The king rules/, ["Your"]);
  check("swap before a break, wars. Your -> fights; Your", swap, "wars. Your", "fights; Your", /fights;\s*\\q1 Your king rules/, ["wars"]);
  // The same swap at a bare marker.
  check("swap at a bare marker, wars Your -> wars; The", bare, "wars Your", "wars; The", /wars;\s*\\q1 The king rules/, ["Your"]);
  // A repeated word in the replaced span (#1361 comment): the recased word
  // that stays after the break is the one before `king`, not the first `your`.
  check("repeated word, wars. Your king -> wars that your enemies started; your king", swap, "wars. Your king",
    "wars that your enemies started; your king", /started;\s*\\q1 your king rules/, ["Your"]);
}

// Case 101: leftovers beside a line break after #1361 (#1369). Each keeps
// every line marker, keeps the break before the word that sat after it, and
// unaligns only the words the replace changed.
{
  console.log("\n[Case 101] Find/replace beside a line break: recased word before it, opener placement, typed saves, edges (#1369)");
  const clone = (c) => JSON.parse(JSON.stringify(c));
  const q1 = (text) => (text === undefined ? { tag: "q1", nextChar: " ", type: "quote" } : { tag: "q1", nextChar: " ", type: "quote", text });
  const b = () => ({ tag: "b", type: "paragraph" });
  const strongsOf = (content) => alignedWords(content).filter((x) => x.strongs.length).map((x) => `${x.text}:${x.strongs.join("+")}`);
  const markers = (content) => content.verseObjects.filter((n) => n && (n.tag === "q1" || n.tag === "b")).length;
  const toUsfm = (content) => usfm.toUSFM({ headers: [], chapters: { 1: { 1: content } } });
  const onlyUnaligned = (label, content, result, unaligned) => {
    const before = strongsOf(content);
    const after = strongsOf(result);
    const kept = before.filter((s) => !unaligned.includes(s.split(":")[0]));
    assert(kept.every((s) => after.includes(s)) && after.length === kept.length,
      `${label}: only ${unaligned.join(", ") || "nothing"} unaligned (before ${JSON.stringify(before)}, after ${JSON.stringify(after)})`);
  };
  const run = (content, find, replacement) => {
    const plain = extractPlainText(content);
    const at = plain.indexOf(find);
    assert(at >= 0, `setup: verse contains ${JSON.stringify(find)}`);
    const re = new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g");
    return findReplaceVerse(clone(content), plain, re, at, find.length, replacement);
  };
  const check = (label, content, find, replacement, wantRe, unaligned) => {
    const r = run(content, find, replacement);
    const ed = extractEditableText(r.content);
    const plain = extractPlainText(content);
    assert(extractPlainText(r.content) === plain.replace(find, replacement), `${label}: text is the replacement (got ${JSON.stringify(extractPlainText(r.content))})`);
    assert(markers(r.content) === markers(content) && wantRe.test(ed), `${label}: every line marker kept, in place (got ${JSON.stringify(ed)})`);
    onlyUnaligned(label, content, r.content, unaligned);
    return r;
  };

  // Item 1: the word before the break is recased too, so the case-blind
  // pairing runs over `[Wars, Your]` with the break between them. `Your` must
  // pair with the `your` right before `king`, not the first one.
  const capSwap = { verseObjects: [t("use in "), zaln("H1", [w("Wars")]), t(".\n"), q1(), zaln("H2", [w("Your"), t(" "), w("king")]), t(" rules.")] };
  check("item 1, Wars. Your king -> wars that your enemies started; your king", capSwap, "Wars. Your king",
    "wars that your enemies started; your king", /use in wars that your enemies started;\s*\\q1 your king rules/, ["Wars", "Your"]);
  const capBare = { verseObjects: [t("use in "), zaln("H1", [w("Wars")]), q1(), zaln("H2", [w("Your"), t(" "), w("king")]), t(" rules.")] };
  check("item 1 at a bare marker, Wars Your king -> wars that your enemies started; your king", capBare, "Wars Your king",
    "wars that your enemies started; your king", /use in wars that your enemies started;\s*\\q1 your king rules/, ["Wars", "Your"]);
  // The real verse (ZEC 9:10 UST `wars.` ⏎ `\q1 Your king`), recasing `wars`.
  {
    const zecUst = usfm.toJSON(readFileSync(resolve(repoRoot, "docs/samples/en_ust_38-ZEC.usfm"), "utf8"));
    const real = { verseObjects: zecUst.chapters["9"]["10"].verseObjects };
    check("item 1, ZEC 9:10 UST wars. Your king -> Wars that your enemies started; your king", real, "wars. Your king",
      "Wars that your enemies started; your king", /in Wars that your enemies started;\s*\\q1 your king will/, ["wars", "Your"]);
  }

  // Item 2: after the opener split, ZEC 1:14 ULT's `“` is re-laid as the
  // leading child of the next milestone (the form the AI pipeline writes),
  // and the untouched `I` keeps its milestone, byte for byte.
  {
    const zecUlt = usfm.toJSON(readFileSync(resolve(repoRoot, "docs/samples/en_ult_38-ZEC.usfm"), "utf8"));
    const real = { verseObjects: zecUlt.chapters["1"]["14"].verseObjects };
    const r = check("item 2, ZEC 1:14 ULT Armies: “I -> armies; “I", real, "Armies: “I", "armies; “I", /of armies;\s*\\q1 “I have been/, ["Armies"]);
    const wI = '\\w I|x-occurrence="1" x-occurrences="1"\\w*';
    const was = toUsfm(real);
    const now = toUsfm(r.content);
    const msI = was.match(/\\zaln-s \|x-strong="H7065"[^*]*\\\*/)?.[0] ?? "(no H7065 milestone)";
    assert(was.includes(`\\zaln-e\\*:\n\\q1 “${msI}${wI}`), `item 2 setup: the original has the opener on the \\q1, before the milestone`);
    assert(now.includes(`\\w*; \\q1${msI}“${wI} `),
      `item 2: the opener leads I inside its milestone, which is unchanged (got ${JSON.stringify(now.slice(now.indexOf("armies") - 2, now.indexOf("armies") + 240))})`);
  }

  // Item 3: an unequal-count swap beside a marker carrying an opener. The
  // opener and the new words stay after the break.
  const opener = { verseObjects: [t("use in "), zaln("H1", [w("wars")]), t(".\n"), q1("“"), zaln("H2", [w("Your"), t(" "), w("king")]), t(" rules.”")] };
  check("item 3, wars. “Your king -> wars; “the great king", opener, "wars. “Your king", "wars; “the great king",
    /use in wars;\s*\\q1 “the great king rules/, ["Your"]);
  check("item 3, wars. “Your -> wars; “the great", opener, "wars. “Your", "wars; “the great",
    /use in wars;\s*\\q1 “the great king rules/, ["Your"]);
  // The rule is for an opener only. With no opener the new words may belong
  // on the line before the break (`throne. \q1 And he` -> `throne for ever;
  // he`), so they keep main's anchoring: pinned as main's results.
  const plainBreak = { verseObjects: [t("use in "), zaln("H1", [w("wars")]), t(".\n"), q1(), zaln("H2", [w("Your"), t(" "), w("king")]), t(" rules.")] };
  check("item 3 without an opener (main's result), wars. Your -> wars; The great", plainBreak, "wars. Your", "wars; The great",
    /use in wars; The great\\q1 king rules/, ["Your"]);
  check("item 3 without an opener (main's result), wars. Your king -> wars and battles; the king", plainBreak, "wars. Your king",
    "wars and battles; the king", /use in wars and battles; the \\q1 king rules/, ["Your"]);
  check("item 3 mirror, wars. Your -> great fights; Your", plainBreak, "wars. Your", "great fights; Your",
    /use in great fights;\s*\\q1 Your king rules/, ["wars"]);
  // #1371, the mirror with an opener: new words that replace only words
  // before the break stay before it, and the line keeps its `“` (it saved
  // `\q1 great fights; “Your king`).
  check("#1371 mirror with an opener, wars. “Your -> great fights; “Your", opener, "wars. “Your", "great fights; “Your",
    /use in great fights;\s*\\q1 “Your king rules/, ["wars"]);
  check("#1371 mirror with an opener, wars. “Your king -> great fights; “Your king", opener, "wars. “Your king", "great fights; “Your king",
    /use in great fights;\s*\\q1 “Your king rules/, ["wars"]);
  const twoOpener = { verseObjects: [t("use in "), zaln("H1", [w("wars")]), t(".\n"), b(), q1("“"), zaln("H2", [w("Your"), t(" "), w("king")]), t(" rules.”")] };
  check("#1371 mirror with two markers, wars. “Your -> great fights; “Your", twoOpener, "wars. “Your", "great fights; “Your",
    /use in great fights;\s*\\b\s*\\q1 “Your king rules/, ["wars"]);
  // Guards, pinned as main's results: the real verse (already right on
  // main), dropped words that straddle the break, and a replacement that
  // drops the opener.
  {
    const zecUlt = usfm.toJSON(readFileSync(resolve(repoRoot, "docs/samples/en_ult_38-ZEC.usfm"), "utf8"));
    const real = { verseObjects: zecUlt.chapters["1"]["14"].verseObjects };
    check("#1371 guard, ZEC 1:14 ULT Armies: “I -> the hosts: “I", real, "Armies: “I", "the hosts: “I",
      /of the hosts:\s*\\q1 “I have been/, ["Armies"]);
    check("#1371 guard, ZEC 1:14 ULT of Armies: “I -> the mighty hosts: “I", real, "of Armies: “I", "the mighty hosts: “I",
      /Yahweh the mighty hosts:\s*\\q1 “I have been/, ["of", "Armies"]);
  }
  check("#1371 guard, dropped words straddle the break, wars. “Your king -> great fights; “the king", opener, "wars. “Your king",
    "great fights; “the king", /use in \\q1 great fights; “the king rules/, ["wars", "Your"]);
  check("#1371 guard, opener dropped, wars. “Your -> great fights; Your", opener, "wars. “Your", "great fights; Your",
    /use in \\q1 great fights; Your king rules/, ["wars"]);
  // #1378: a translator types a straight quote in the Replace box, and
  // find/replace curls only the result tree, so both rules must read a
  // straight `"`/`'` at the start of the new words as the opener it becomes.
  const checkStraight = (label, content, find, replacement, curled, wantRe, unaligned) => {
    const r = run(content, find, replacement);
    const ed = extractEditableText(r.content);
    assert(extractPlainText(r.content) === extractPlainText(content).replace(find, curled), `${label}: text is the curled replacement (got ${JSON.stringify(extractPlainText(r.content))})`);
    assert(markers(r.content) === markers(content) && wantRe.test(ed), `${label}: every line marker kept, in place (got ${JSON.stringify(ed)})`);
    onlyUnaligned(label, content, r.content, unaligned);
  };
  checkStraight("#1378 straight \" (#1369 rule), wars. “Your king -> wars; \"the great king", opener, "wars. “Your king", 'wars; "the great king',
    "wars; “the great king", /use in wars;\s*\\q1 “the great king rules/, ["Your"]);
  checkStraight("#1378 straight \" (#1371 rule), wars. “Your -> great fights; \"Your", opener, "wars. “Your", 'great fights; "Your',
    "great fights; “Your", /use in great fights;\s*\\q1 “Your king rules/, ["wars"]);
  const singleOpener = { verseObjects: [t("use in "), zaln("H1", [w("wars")]), t(".\n"), q1("‘"), zaln("H2", [w("Your"), t(" "), w("king")]), t(" rules.’")] };
  checkStraight("#1378 straight ' (#1369 rule), wars. ‘Your king -> wars; 'the great king", singleOpener, "wars. ‘Your king", "wars; 'the great king",
    "wars; ‘the great king", /use in wars;\s*\\q1 ‘the great king rules/, ["Your"]);
  checkStraight("#1378 straight ' (#1371 rule), wars. ‘Your -> great fights; 'Your", singleOpener, "wars. ‘Your", "great fights; 'Your",
    "great fights; ‘Your", /use in great fights;\s*\\q1 ‘Your king rules/, ["wars"]);
  // Guard: a straight quote right after a word is a closer, not the line's
  // opener, so neither rule fires; pinned as main's result, which matches
  // the curly closer typed directly.
  check("#1378 guard, curly closer (main's result), wars. “Your king -> great fights” king", opener, "wars. “Your king", "great fights” king",
    /use in great \\q1 fights” king rules/, ["wars", "Your"]);
  checkStraight("#1378 guard, straight \" closer, wars. “Your king -> great fights\" king", opener, "wars. “Your king", 'great fights" king',
    "great fights” king", /use in great \\q1 fights” king rules/, ["wars", "Your"]);
  checkStraight("#1378 guard, straight ' closer, wars. “Your king -> great kings' king", opener, "wars. “Your king", "great kings' king",
    "great kings’ king", /use in great \\q1 kings’ king rules/, ["wars", "Your"]);
  // #1380: the opener typed with no space after the punctuation before it
  // (`wars;“the`). The #1369 rule laid the new words after the marker, but
  // the plain text reads a space at every line marker, so the result read
  // `wars; “the`, the exact-text guard refused it, and the narrowed retry
  // saved `wars;“the great\q1 king`. The right layout keeps the typed
  // characters with the marker in the gap; its plain text gains only the
  // marker's own space.
  const checkNoSpace = (label, content, find, replacement, wantPlain, wantRe, unaligned) => {
    const r = run(content, find, replacement);
    const ed = extractEditableText(r.content);
    assert(extractPlainText(r.content) === wantPlain, `${label}: text is the replacement, with the marker's space (got ${JSON.stringify(extractPlainText(r.content))})`);
    assert(markers(r.content) === markers(content) && wantRe.test(ed), `${label}: every line marker kept, before the opener (got ${JSON.stringify(ed)})`);
    onlyUnaligned(label, content, r.content, unaligned);
  };
  checkNoSpace("#1380 no space (#1369 rule), wars. “Your king -> wars;“the great king", opener, "wars. “Your king", "wars;“the great king",
    "use in wars; “the great king rules.”", /use in wars;\\q1 “the great king rules/, ["Your"]);
  checkNoSpace("#1380 no space, single opener (#1369 rule), wars. ‘Your king -> wars;‘the great king", singleOpener, "wars. ‘Your king", "wars;‘the great king",
    "use in wars; ‘the great king rules.’", /use in wars;\\q1 ‘the great king rules/, ["Your"]);
  // Guard: the mirror already saved right (`great fights;\q1 “Your`).
  checkNoSpace("#1380 guard, no space (#1371 rule), wars. “Your -> great fights;“Your", opener, "wars. “Your", "great fights;“Your",
    "use in great fights; “Your king rules.”", /use in great fights;\\q1 “Your king rules/, ["wars"]);
  // Two markers in one gap (`\b \q1 “`): both stay before the opener.
  checkNoSpace("#1380 no space, two markers, wars. “Your king -> wars;“the great king", twoOpener, "wars. “Your king", "wars;“the great king",
    "use in wars; “the great king rules.”", /use in wars;\\b\s*\\q1 “the great king rules/, ["Your"]);
  // #1380 part 2 (decision A): a straight `"` with punctuation before it and
  // a letter right after it curls to an opener, so `;"the` saves exactly as
  // `;“the` typed directly (it saved `wars;”the great \q1 king`).
  checkNoSpace("#1380 straight \" no space (#1369 rule), wars. “Your king -> wars;\"the great king", opener, "wars. “Your king", 'wars;"the great king',
    "use in wars; “the great king rules.”", /use in wars;\\q1 “the great king rules/, ["Your"]);
  checkNoSpace("#1380 straight \" no space (#1371 rule), wars. “Your -> great fights;\"Your", opener, "wars. “Your", 'great fights;"Your',
    "use in great fights; “Your king rules.”", /use in great fights;\\q1 “Your king rules/, ["wars"]);
  // Guard: the change is for `"` only. A straight `'` there still curls to
  // `’` (an apostrophe after punctuation is not read as an opener); pinned as
  // main's results.
  for (const [find, replacement, wantEd] of [
    ["wars. ‘Your king", "wars;'the great king", "use in wars;’the great \\q1 king rules.’"],
    ["wars. ‘Your", "great fights;'Your", "use in \\q1 great fights;’Your king rules.’"],
  ]) {
    const label = `#1380 guard, straight ' no space, ${find} -> ${replacement}`;
    const r = run(singleOpener, find, replacement);
    const ed = extractEditableText(r.content);
    assert(ed === wantEd && markers(r.content) === markers(singleOpener), `${label}: as main (got ${JSON.stringify(ed)})`);
  }
  {
    // Replace-all re-reads the plain text after each step: same layout.
    const label = "#1380 replace-all, wars. “Your king -> wars;“the great king";
    const r = replaceAllInVerse(clone(opener), extractPlainText(opener), /wars\. “Your king/g, 1, "wars;“the great king");
    const ed = extractEditableText(r.content);
    assert(/use in wars;\\q1 “the great king rules/.test(ed), `${label}: marker before the opener (got ${JSON.stringify(ed)})`);
    onlyUnaligned(label, opener, r.content, ["Your"]);
  }
  {
    // The real verse: the opener sits on the `\q1` node, and the verse ends
    // in a second `\q1`, whose space the plain text trims.
    const zecUlt = usfm.toJSON(readFileSync(resolve(repoRoot, "docs/samples/en_ult_38-ZEC.usfm"), "utf8"));
    const real = { verseObjects: zecUlt.chapters["1"]["14"].verseObjects };
    const label = "#1380 no space, ZEC 1:14 ULT Armies: “I have -> Armies;“we truly have";
    const r = run(real, "Armies: “I have", "Armies;“we truly have");
    const ed = extractEditableText(r.content);
    assert(markers(r.content) === markers(real) && /Yahweh of Armies;\\q1 “we truly have been jealous/.test(ed), `${label}: marker before the opener (got ${JSON.stringify(ed)})`);
    const before = strongsOf(real);
    const after = strongsOf(r.content);
    const left = [...before];
    const extra = after.filter((s) => { const i = left.indexOf(s); if (i < 0) return true; left.splice(i, 1); return false; });
    assert(extra.length === 0 && left.length === 1 && left[0].startsWith("I:"), `${label}: only the replaced I unaligned (lost ${JSON.stringify(left)}, extra ${JSON.stringify(extra)})`);
  }
  // Guards, pinned as main's results: the marker's space is allowed only
  // between closing punctuation and an opener, so a no-space gap with no
  // opener, or two words typed as one, still read as main does.
  {
    const bareSay = { verseObjects: [t("I "), zaln("H1", [w("say")]), q1(), zaln("H2", [w("The")]), t(" king.")] };
    for (const [replacement, wantEd] of [["say,The", "I say,The\\q1 king."], ["sayThe", "I sayThe\\q1 king."]]) {
      const label = `#1380 guard, bare marker, say The -> ${replacement}`;
      const r = run(bareSay, "say The", replacement);
      const ed = extractEditableText(r.content);
      assert(ed === wantEd && markers(r.content) === markers(bareSay), `${label}: as main (got ${JSON.stringify(ed)})`);
    }
  }
  {
    const zecUlt = usfm.toJSON(readFileSync(resolve(repoRoot, "docs/samples/en_ult_38-ZEC.usfm"), "utf8"));
    const v613 = { verseObjects: zecUlt.chapters["6"]["13"].verseObjects };
    // The verse holds other aligned `And`s, so count: exactly one word (the
    // replaced `And`) leaves its milestone.
    const label = "item 3 without an opener, ZEC 6:13 ULT throne. And he -> throne for ever; he";
    const r = run(v613, "throne. And he", "throne for ever; he");
    const ed = extractEditableText(r.content);
    assert(markers(r.content) === markers(v613) && /his throne for ever; \\q1 he will be a priest/.test(ed), `${label}: break stays before "he" (got ${JSON.stringify(ed)})`);
    const before = strongsOf(v613);
    const after = strongsOf(r.content);
    const left = [...before];
    const extra = after.filter((s) => { const i = left.indexOf(s); if (i < 0) return true; left.splice(i, 1); return false; });
    assert(extra.length === 0 && left.length === 1 && left[0].startsWith("And:"), `${label}: only the replaced And unaligned (lost ${JSON.stringify(left)}, extra ${JSON.stringify(extra)})`);
  }
  // Marker offsets are read on the tree before the pairing rewrites a leaf:
  // an earlier 1:1 swap that changes a word's length (`A` -> `Mighty`) must
  // not shift the `\q2` into a later gap.
  const q2 = { tag: "q2", nextChar: " ", type: "quote" };
  const shiftedWith = (gap) => ({ verseObjects: [t("use in "), zaln("H1", [w("wars")]), t(".\n"), q1(), zaln("H2", [w("A")]), t(" "), q2,
    zaln("H3", [w("king")]), t(gap), zaln("H4", [w("His")]), t(" "), zaln("H5", [w("reign")]), t(" ends.")] });
  const markers2 = (content) => content.verseObjects.filter((n) => n && (n.tag === "q1" || n.tag === "q2")).length;
  for (const [shifted, find, replacement, wantRe] of [
    [shiftedWith(". "), "wars. A king. His reign", "wars; Mighty king; the great reign", /use in wars; \\q1 Mighty \\q2 king; the great reign ends/],
    // `Valiant` is 6 longer than `A`: a stale offset puts the `\q2` on the `“`.
    [shiftedWith(". “"), "wars. A king. “His reign", "wars; Valiant king; “the great reign", /use in wars; \\q1 Valiant \\q2 king; “the great reign ends/],
  ]) {
    const r = run(shifted, find, replacement);
    const ed = extractEditableText(r.content);
    assert(markers2(r.content) === 2 && wantRe.test(ed), `marker offsets, ${find} -> ${replacement}: markers in place (got ${JSON.stringify(ed)})`);
    onlyUnaligned(`marker offsets, ${find} -> ${replacement}`, shifted, r.content, ["A", "His"]);
  }

  // Item 4: typed saves in a verse the reassembly cannot rebuild (a `\qs`
  // wrapper), so the edit takes the diff tiers. Outcome pins: the typed
  // layout's marker reconcile is what keeps the break here (with the range
  // rebuild's break handling switched off, all of these still pass).
  {
    const qs = () => ({ tag: "qs", type: "quote", endTag: "qs*", children: [zaln("H9", [w("Selah")])] });
    const mk = (sep, first = "wars") => ({ verseObjects: [t("use in "), zaln("H1", [w(first)]), ...sep, zaln("H2", [w("Your"), t(" "), w("king")]), t(" rules. "), qs()] });
    const dot = mk([t(".\n"), q1()]);
    const bareQs = mk([q1()]);
    const openerQs = mk([t(".\n"), q1("“")]);
    const cap = mk([t(".\n"), q1()], "Wars");
    for (const [label, content, from, to, unaligned] of [
      ["#1360 recase after the break", dot, /wars\. \\q1 Your/, "wars; \\q1 your", ["Your"]],
      ["#1361 recase at a bare marker", bareQs, /wars\s*\\q1 Your/, "wars; \\q1 your", ["Your"]],
      ["#1361 recase after an opener marker", openerQs, /wars\. \\q1 “Your/, "wars; \\q1 “your", ["Your"]],
      ["#1361 swap after the break", dot, /wars\. \\q1 Your/, "wars; \\q1 The", ["Your"]],
      ["#1361 swap at a bare marker", bareQs, /wars\s*\\q1 Your/, "wars; \\q1 The", ["Your"]],
      ["item 1 recase on both sides", cap, /Wars\. \\q1 Your king/, "wars that your enemies started; \\q1 your king", ["Wars", "Your"]],
      ["item 3 unequal swap after an opener marker", openerQs, /wars\. \\q1 “Your/, "wars; \\q1 “the great", ["Your"]],
      ["#1371 new words before an opener marker", openerQs, /wars\. \\q1 “Your/, "great fights; \\q1 “Your", ["wars"]],
      ["#1371 new words typed after the opener marker", openerQs, /wars\. \\q1 “Your/, "\\q1 great fights; “Your", ["wars"]],
    ]) {
      const old = extractEditableText(content);
      const want = old.replace(from, to);
      assert(want !== old, `item 4 setup (${label}): the edit applies`);
      const r = smartEditVerse(clone(content), old, want, { capturedFromDom: true });
      assert(extractEditableText(r.content) === want && markers(r.content) === markers(content),
        `item 4, typed ${label}: saved as typed (want ${JSON.stringify(want)}, got ${JSON.stringify(extractEditableText(r.content))})`);
      onlyUnaligned(`item 4, typed ${label}`, content, r.content, unaligned);
    }
  }

  // Item 5: two bare markers at one offset (`wars\b \q1 Your`), and a break
  // at either edge of the gap between two kept words.
  const twoBare = { verseObjects: [t("use in "), zaln("H1", [w("wars")]), b(), q1(), zaln("H2", [w("Your"), t(" "), w("king")]), t(" rules.")] };
  check("item 5, two bare markers, wars Your -> wars; your", twoBare, "wars Your", "wars; your", /use in wars;\s*\\b\s*\\q1 your king rules/, ["Your"]);
  check("item 5, two bare markers, wars Your -> wars; The", twoBare, "wars Your", "wars; The", /use in wars;\s*\\b\s*\\q1 The king rules/, ["Your"]);
  // The break at the gap's right edge: right before the next kept word.
  const rightEdge = { verseObjects: [t("use in "), zaln("H1", [w("wars")]), t(". "), zaln("H2", [w("Your")]), q1(), zaln("H3", [w("king")]), t(" rules.")] };
  check("item 5, break at the gap's right edge, Your king -> The king", rightEdge, "Your king", "The king", /wars\. The\s*\\q1 king rules/, ["Your"]);
  check("item 5, break at the gap's right edge, wars. Your king -> wars; The king", rightEdge, "wars. Your king", "wars; The king", /wars; The\s*\\q1 king rules/, ["Your"]);
  // The break at the gap's left edge: right after the previous kept word.
  check("item 5, break at the gap's left edge, Your king -> Your realm", rightEdge, "Your king", "Your realm", /wars\. Your\s*\\q1 realm rules/, ["king"]);
  const leftEdge = { verseObjects: [t("use in "), zaln("H1", [w("wars")]), q1(), zaln("H2", [w("Your")]), t(" "), zaln("H3", [w("king")]), t(" rules.")] };
  check("item 5, break at the gap's left edge, wars Your king -> wars; The king", leftEdge, "wars Your king", "wars; The king", /use in wars;\s*\\q1 The king rules/, ["Your"]);
}

// Case 102: a footnote at the end of a USFM line (#1372). usfm-js parks the
// line break after `\f*` on the footnote's `nextChar`, so the words on either
// side read as one ("Bodymore."): typing over "more" saved "Bodyless." and
// unaligned both words. Plain, editable and rendered text read the break as a
// space, and the engine edits with it split into a text node of its own, which
// exports the same bytes.
{
  console.log("\n[Case 102] A footnote at the end of a USFM line separates the words on either side (#1372)");
  const clone = (c) => JSON.parse(JSON.stringify(c));
  const strongsOf = (content) => alignedWords(content).filter((x) => x.strongs.length).map((x) => `${x.text}:${x.strongs.join("+")}`);
  const toUsfm = (content) => usfm.toUSFM({ headers: [], chapters: { 1: { 1: content } } });
  const src = String.raw`\c 1
\p
\v 1 \zaln-s |x-strong="H1" x-occurrence="1" x-occurrences="1" x-content="a"\*\w Body|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*\f + \ft note\f*
\zaln-s |x-strong="H2" x-occurrence="1" x-occurrences="1" x-content="b"\*\w more|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*.
`;
  const content = usfm.toJSON(src).chapters["1"]["1"];
  const note = content.verseObjects.find((n) => n.type === "footnote");
  assert(note?.nextChar === "\n", `setup: the line break sits on the footnote's nextChar (got ${JSON.stringify(note?.nextChar)})`);
  const exported = toUsfm(content);
  const old = extractEditableText(content);
  assert(extractPlainText(content) === "Body more.", `plain text reads "Body more." (got ${JSON.stringify(extractPlainText(content))})`);
  assert(old === "Body more.", `editable text reads "Body more." (got ${JSON.stringify(old)})`);
  // The editor diffs the contenteditable's text against the editable text, so
  // the render must hold the same space or every save deletes it.
  const rendered = renderEditableHTML(content.verseObjects, new Set()).replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
  assert(rendered === old, `the editable render reads the same text (got ${JSON.stringify(rendered)})`);
  // No edit: the verse comes back as it was (nothing queued).
  const same = smartEditVerse(content, old, old, { capturedFromDom: true });
  assert(same.content === content, "an unchanged capture returns the verse itself");
  // A typed edit of the word after the footnote.
  const typed = smartEditVerse(clone(content), old, "Body less.", { capturedFromDom: true });
  assert(extractEditableText(typed.content) === "Body less.", `typed more -> less saves "Body less." (got ${JSON.stringify(extractEditableText(typed.content))})`);
  assert(strongsOf(typed.content).join() === "Body:H1", `typed more -> less: Body stays aligned, only "more" unaligned (got ${JSON.stringify(strongsOf(typed.content))})`);
  const typedUsfm = toUsfm(typed.content);
  assert(typedUsfm.includes(String.raw`\w Body|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*\f + \ft note\f*` + "\n" + String.raw`\w less|`),
    `typed more -> less: the footnote and its line break export unchanged (got ${JSON.stringify(typedUsfm)})`);
  // A typed punctuation edit away from the footnote: usfm-js's own toUSFM
  // differs only there and in the line break after `\f*`, which the
  // whole-verse punctuation relayout re-lays as the typed space. The real
  // export (buildUsfm) writes a line break there either way; plainTextParity
  // pins that the export differs only in the edit.
  const away = smartEditVerse(clone(content), old, "Body more!", { capturedFromDom: true });
  assert(toUsfm(away.content) === exported.replace(String.raw`\zaln-e\*.`, String.raw`\zaln-e\*!`).replace(String.raw`\f*` + "\n", String.raw`\f* `),
    `typed . -> !: the export is byte-identical apart from the edit (got ${JSON.stringify(toUsfm(away.content))})`);
  assert(strongsOf(away.content).join() === "Body:H1,more:H2", `typed . -> !: both words stay aligned (got ${JSON.stringify(strongsOf(away.content))})`);
  // Find/replace of the word after the footnote, on the stored plain text.
  const fr = findReplaceVerse(clone(content), "Body more.", /more/g, 5, 4, "less");
  assert(extractPlainText(fr.content) === "Body less." && fr.plainText === "Body less.", `find/replace more -> less saves "Body less." (got ${JSON.stringify(extractPlainText(fr.content))} / ${JSON.stringify(fr.plainText)})`);
  assert(strongsOf(fr.content).join() === "Body:H1", `find/replace more -> less: Body stays aligned (got ${JSON.stringify(strongsOf(fr.content))})`);
  assert(toUsfm(fr.content).includes(String.raw`\f + \ft note\f*` + "\n" + String.raw`\w less|`), `find/replace more -> less: the footnote and its line break export unchanged (got ${JSON.stringify(toUsfm(fr.content))})`);
  // Rows stored before #1372 keep the fused "Bodymore." as their plain text,
  // which find/replace matches on: the engine still finds the right words.
  const staleMore = findReplaceVerse(clone(content), "Bodymore.", /more/g, 4, 4, "less");
  assert(extractPlainText(staleMore.content) === "Body less." && strongsOf(staleMore.content).join() === "Body:H1",
    `stale "Bodymore.": find/replace more -> less saves "Body less." with Body aligned (got ${JSON.stringify(extractPlainText(staleMore.content))}, ${JSON.stringify(strongsOf(staleMore.content))})`);
  const staleBody = findReplaceVerse(clone(content), "Bodymore.", /Body/g, 0, 4, "Some");
  assert(extractPlainText(staleBody.content) === "Some more." && strongsOf(staleBody.content).join() === "more:H2",
    `stale "Bodymore.": find/replace Body -> Some saves "Some more." with more aligned (got ${JSON.stringify(extractPlainText(staleBody.content))}, ${JSON.stringify(strongsOf(staleBody.content))})`);
  const staleAll = replaceAllInVerse(clone(content), "Bodymore.", /more/g, 1, "less");
  assert(extractPlainText(staleAll.content) === "Body less." && strongsOf(staleAll.content).join() === "Body:H1" && toUsfm(staleAll.content).includes(String.raw`\f + \ft note\f*` + "\n" + String.raw`\w less|`),
    `stale "Bodymore.": replace-all more -> less saves "Body less.", Body aligned, footnote kept (got ${JSON.stringify(toUsfm(staleAll.content))})`);
}

// ─── #1401: inline edits in a tCore-aligned bridge keep every x-ref ─────────
// 2CH 9:10-12 UST (Door43 master) counts source occurrences per source verse
// and names that verse on each milestone (x-ref). An inline edit must leave
// every milestone it did not touch exactly as it was, x-ref included.
{
  console.log("\n[#1401] 2CH 9:10-12 UST: inline edits keep x-ref and per-verse counts");
  const raw = readFileSync(resolve(repoRoot, "docs/samples/en_ust_14-2CH-9_10-12.usfm"), "utf8");
  const verse = () => ({ verseObjects: usfm.toJSON(raw).chapters["9"]["10-12"].verseObjects });
  const sourceAttrs = (vo) => {
    const out = [];
    const walk = (ns) => {
      for (const n of ns ?? []) {
        if (n?.tag === "zaln") out.push(`${n.content}|${n.occurrence}/${n.occurrences}|${n.ref}`);
        walk(n?.children);
      }
    };
    walk(vo);
    return out.sort();
  };
  const base = sourceAttrs(verse().verseObjects);
  const oldPlain = extractEditableText(verse().verseObjects);
  // Preserve path: one word for one word.
  const swap = smartEditVerse(verse(), oldPlain, oldPlain.replace("admired", "praised"));
  assert(swap.plainText.includes("praised"), "word swap applied");
  assert(JSON.stringify(sourceAttrs(swap.content.verseObjects)) === JSON.stringify(base),
    "word swap: every milestone keeps its x-ref, x-occurrence and x-occurrences");
  // Localized rewrite: an insertion inside a milestone splits it.
  const ins = smartEditVerse(verse(), oldPlain, oldPlain.replace("many things in Jerusalem", "many fine things in Jerusalem"));
  assert(ins.plainText.includes("many fine things"), "insertion applied");
  const after = sourceAttrs(ins.content.verseObjects);
  assert(after.every((a) => !a.endsWith("|undefined")), "insertion: no milestone loses its x-ref");
  assert(base.every((b) => after.includes(b)), "insertion: every original milestone identity survives");
}

// ─── A \qa acrostic heading written as a word survives a multi-word edit ────
// Door43 writes LAM and PSA 119 headings as `\qa \w AYIN\w*`: an empty `qa`
// node, then the letter as an ordinary word. Reassembly (alignmentReassembly.ts)
// skipped the node as a line marker, and nothing could put it back because `\qa`
// never enters the editable text. Two edits on 2026-12-28 published LAM 3:45 and
// 4:16 ULT with the letter as verse text. Real master bytes, the real edits.
{
  console.log("\n[\\qa word headings] LAM 3:45 and 4:16 ULT keep the acrostic heading");
  const raw = readFileSync(resolve(repoRoot, "docs/samples/en_ult_25-LAM-qa.usfm"), "utf8");
  const verse = (c, v) => ({ verseObjects: usfm.toJSON(raw).chapters[c][v].verseObjects });
  const render = (content) => usfm.toUSFM({ headers: [], chapters: { 1: { 1: content } } }, { forcedNewLines: true });
  const aligned = (content) => alignedWords(content).filter((x) => x.strongs.length > 0).length;
  const check = (name, content, edit, letter, minAligned) => {
    const before = extractEditableText(content);
    const typed = edit(before);
    assert(typed !== before, `${name}: setup, the edit changes the text`);
    const r = smartEditVerse(content, before, typed);
    const out = render(r.content);
    assert((out.match(/\\qa\b/g) ?? []).length === 1, `${name}: exactly one \\qa`);
    assert(out.includes(`\\qa \\w ${letter}|`), `${name}: \\qa sits right before ${letter}`);
    assert(extractEditableText(r.content).replace(/\s+/g, "") === typed.replace(/\s+/g, ""), `${name}: the text is what was typed (got ${JSON.stringify(extractEditableText(r.content))})`);
    assert(aligned(r.content) >= minAligned, `${name}: ${aligned(r.content)} words stay aligned (at least ${minAligned})`);
  };
  check("3:45 words moved", verse("3", "45"), (s) => s.replace("Offscouring and refuse you make us", "You make us offscouring and refuse"), "AYIN", 8);
  check("4:16 clause reworded", verse("4", "16"), (s) => s.replace("and the elders they did not show grace.", "and they did not show grace {to} the elders."), "PE", 30);
  check("3:45 two far-apart words", verse("3", "45"), (s) => s.replace("Offscouring", "Scum").replace("peoples", "nations"), "AYIN", 10);
  // The letter is a heading, not verse text (#1599): it can't be retyped here.
  assert(!extractEditableText(verse("3", "45")).includes("AYIN"), "3:45: the letter is not in the editable text");
}

// ─── The same headings are out of the editable text and held aside (#1599) ──
// `\qa \w AYIN\w*` behaves like `\qa Aleph` (#708): its words are in neither
// the plain nor the editable text, and every edit puts the untouched nodes back
// in front of the line marker that opens the next verse. Real master bytes.
{
  console.log("\n[\\qa word headings] edits hold the heading aside (#1599)");
  const lam = usfm.toJSON(readFileSync(resolve(repoRoot, "docs/samples/en_ult_25-LAM-qa.usfm"), "utf8")).chapters;
  const psa = usfm.toJSON(readFileSync(resolve(repoRoot, "docs/samples/en_ust_19-PSA-119-qa.usfm.txt"), "utf8")).chapters["119"];
  const tree = (v) => ({ verseObjects: v.verseObjects ?? v });
  const lam345 = tree(lam["3"]["45"]);
  const lam416 = tree(lam["4"]["16"]);
  const psa160 = tree(psa["160"]);
  const front = tree(psa["front"]);
  const stripMarkers = (t) => t.replace(/\\(?:ts\\\*|[a-z]+\d*)/g, "");
  const words = (c) => alignedWords(c).filter((x) => x.strongs.length > 0).length;
  const headingNodes = (vo) => {
    const i = vo.findIndex((n) => n.tag === "qa");
    let j = i + 1;
    while (j < vo.length && (vo[j].type === "word" || vo[j].type === "text")) j++;
    return vo.slice(i, j);
  };
  // The heading's own nodes, byte for byte, and the tags of the markers around it.
  const heading = (c) => {
    const vo = c.verseObjects;
    const i = vo.findIndex((n) => n.tag === "qa");
    let j = i + 1;
    while (j < vo.length && (vo[j].type === "word" || vo[j].type === "text")) j++;
    return JSON.stringify({ nodes: vo.slice(i, j), next: vo[j]?.tag ?? null, after: vo.slice(j).map((n) => n.tag ?? n.text), before: vo.slice(0, i).filter((n) => /^(q\d|ts)/.test(n.tag ?? "")).length });
  };
  const nodesOf = (c) => JSON.stringify(JSON.parse(heading(c)).nodes);
  const same = (name, content, edit, lost, sameMarkers = true) => {
    const before = extractEditableText(content);
    const typed = edit(before);
    assert(typed !== before, `${name}: setup, the edit changes the text`);
    const snapshot = JSON.stringify(content);
    const r = smartEditVerse(content, before, typed, { capturedFromDom: true });
    assert(!r.labelRefused, `${name}: not refused`);
    assert(JSON.stringify(content) === snapshot, `${name}: the input tree is not changed`);
    // The heading has no part in the edit: the verse comes out as it does with
    // the heading cut out by hand.
    const cut = (c) => ({ verseObjects: c.verseObjects.filter((n, i, all) => !headingNodes(all).includes(n)) });
    const bare = smartEditVerse(cut(content), before, typed, { capturedFromDom: true });
    assert(extractEditableText(r.content) === extractEditableText(bare.content), `${name}: same text as without the heading (got ${JSON.stringify(extractEditableText(r.content))})`);
    if (sameMarkers) assert(heading(r.content) === heading(content), `${name}: heading in place (got ${heading(r.content)})`);
    else assert(nodesOf(r.content) === nodesOf(content), `${name}: heading nodes unchanged (got ${nodesOf(r.content)})`);
    assert(words(r.content) >= words(content) - lost, `${name}: ${words(r.content)} of ${words(content)} words aligned (may lose ${lost})`);
    const letters = (t) => stripMarkers(t).replace(/\s+/g, "");
    assert(letters(extractEditableText(r.content)) === letters(typed), `${name}: the words are what was typed (got ${JSON.stringify(extractEditableText(r.content))})`);
    return r;
  };

  assert(extractEditableText(lam345) === "Offscouring and refuse you make us \\q2 in the midst of the peoples. \\q1", `LAM 3:45 editable text has no letter (got ${JSON.stringify(extractEditableText(lam345))})`);
  assert(extractPlainText(lam345) === "Offscouring and refuse you make us in the midst of the peoples.", `LAM 3:45 plain text has no letter (got ${JSON.stringify(extractPlainText(lam345))})`);
  assert(extractEditableText(psa160).endsWith("endure forever. \\ts\\* \\q1"), `PSA 119:160 editable text has none of the three heading words (got ${JSON.stringify(extractEditableText(psa160).slice(-50))})`);
  assert(extractEditableText(front) === "\\q1" && extractPlainText(front) === "", "PSA 119 front: only the line marker is editable");

  same("3:45 one word inserted", lam345, (s) => s.replace("the midst", "the very midst"), 0);
  same("3:45 one word deleted", lam345, (s) => s.replace("and refuse ", "refuse "), 1);
  same("3:45 punctuation changed", lam345, (s) => s.replace("peoples.", "peoples!"), 0);
  same("3:45 two places", lam345, (s) => s.replace("Offscouring", "Scum").replace("peoples", "nations"), 2);
  same("3:45 last word replaced", lam345, (s) => s.replace("peoples.", "nations."), 1);
  same("3:45 last word deleted", lam345, (s) => s.replace(" peoples.", "."), 1);
  same("3:45 a word typed at the end of the text", lam345, (s) => s.replace("peoples.", "peoples. Selah"), 0);
  same("3:45 line break removed", lam345, (s) => s.replace("\\q2 ", ""), 0, false);
  same("3:45 line break added", lam345, (s) => s.replace("the peoples", "\\q2 the peoples"), 0, false);
  {
    const r = same("3:45 text typed after the last marker", lam345, (s) => `${s} and more`, 0, false);
    const vo = r.content.verseObjects;
    assert(vo.findIndex((n) => n.tag === "qa") > vo.findIndex((n) => n.text === "more"), "3:45 text typed after the last marker: the heading follows it, so it does not swallow the words");
  }
  {
    const r = same("3:45 last marker removed", lam345, (s) => s.replace(/ \\q1$/, ""), 0, false);
    assert(JSON.parse(heading(r.content)).next === null, "3:45 last marker removed: the heading ends the verse");
  }
  {
    const r = same("3:45 a line marker typed at the end", lam345, (s) => `${s} \\q2`, 0, false);
    assert(JSON.stringify(JSON.parse(heading(r.content)).after.filter((x) => /^q/.test(x))) === '["q1","q2"]', `3:45 a line marker typed at the end: still in front of the same q1 (got ${heading(r.content)})`);
  }
  same("4:16 followed by \\ts\\* then \\q1, word inserted", lam416, (s) => s.replace("did not show", "did surely not show"), 0);
  same("4:16 followed by \\ts\\* then \\q1, two places", lam416, (s) => s.replace("divided", "scattered").replace("grace.", "mercy."), 2);
  same("PSA 119:160 (SIN and SHIN) word inserted", psa160, (s) => s.replace("will endure", "will surely endure"), 0);
  same("PSA 119:160 last word replaced", psa160, (s) => s.replace("forever.", "always."), 1);
  {
    // The heading's own "and" is numbered with the verse's (2 of 2). With the
    // body's "and" gone it is 1 of 1, and nothing else about it changes.
    const before = extractEditableText(psa160);
    const r = smartEditVerse(psa160, before, before.replace("right and will", "right; it will"), { capturedFromDom: true });
    assert(nodesOf(psa160).includes('"text":"and","tag":"w","type":"word","occurrence":"2","occurrences":"2"'), "PSA 119:160: setup, the heading's 'and' is 2 of 2");
    assert(nodesOf(r.content) === nodesOf(psa160).replace('"occurrence":"2","occurrences":"2"', '"occurrence":"1","occurrences":"1"'), `PSA 119:160 body 'and' removed: the heading's is renumbered, no more (got ${nodesOf(r.content)})`);
  }
  same("PSA 119:160 two places", psa160, (s) => s.replace("Everything", "All").replace("forever", "always"), 2);
  {
    const r = same("PSA 119 front: the line marker changed", front, () => "\\q2", 0, false);
    assert(JSON.stringify(r.content.verseObjects.map((n) => n.tag ?? n.type)) === '["qa","w","text","q2"]', `front: heading still first (got ${JSON.stringify(r.content.verseObjects.map((n) => n.tag ?? n.type))})`);
  }

  // Find/replace, one and all: the letter is not found, body matches are.
  {
    const p = extractPlainText(lam345);
    const one = findReplaceVerse(lam345, p, /peoples/g, p.indexOf("peoples"), 7, "nations");
    assert(!one.labelRefusals && !one.staleRefused && one.plainText === p.replace("peoples", "nations"), `find/replace last word (got ${JSON.stringify(one.plainText)})`);
    assert(heading(one.content) === heading(lam345), `find/replace last word: heading in place (got ${heading(one.content)})`);
    const all = replaceAllInVerse(lam345, p, /the/g, 2, "a");
    assert(all.plainText === p.replace(/the/g, "a"), `replace all (got ${JSON.stringify(all.plainText)})`);
    assert(heading(all.content) === heading(lam345), "replace all: heading in place");
  }

  // Review round 1. The tree as "tag", "word" and "aligned words", null for a non-node.
  const shape = (c) => c.verseObjects.filter((n) => !n || n.type !== "text" || /\S/.test(n.text)).map((n) => (n ? n.tag === "zaln" ? "z" : n.text?.trim() || n.tag : null)).join(" ");
  const type = (c, typed) => smartEditVerse(c, extractEditableText(c), typed, { capturedFromDom: true }).content;
  // The server's bridge (mergeVerseObjects): a space between the two verses.
  const join = (a, b) => ({ verseObjects: [...a.verseObjects, { type: "text", text: " " }, ...b.verseObjects] });
  {
    // "the" of the deleted "the peoples." also reads as the next verse's "The",
    // whose milestone holds the words on both sides.
    const row = join(lam345, lam416);
    const before = extractEditableText(row);
    const want = (c) => {
      const vo = c.verseObjects;
      const i = vo.findIndex((n) => n.tag === "qa");
      return vo[i + 1].text === "AYIN" && vo[i + 3].tag === "q1" && extractPlainText({ verseObjects: vo.slice(0, i) }).endsWith("in the midst of") && vo.filter((n) => n.tag === "qa").length === 2;
    };
    assert(before.includes("the peoples. \\q1 The face"), "bridge delete: setup");
    const typed = type(row, before.replace("the peoples. ", ""));
    assert(want(typed), `bridge, last words of the first verse deleted: AYIN stays before its \\q1 (got ${shape(typed)})`);
    const p = extractPlainText(row);
    const found = findReplaceVerse(row, p, /the peoples\. /g, p.indexOf("the peoples. "), 13, "").content;
    assert(want(found), `bridge, the same by find/replace with nothing (got ${shape(found)})`);
  }
  {
    // The whole break after the heading goes back, not only its \\ts\\*: without
    // the \\q1 the next verse is in the \\qa paragraph on Door43.
    const row = join(lam416, psa160);
    const before = extractEditableText(row);
    const near = (c) => shape(c).replace(/^.* qa PE/, "qa PE").slice(0, 20);
    for (const gone of ["\\ts\\* \\q1 Everything", "\\q1 Everything"]) {
      assert(before.includes(gone), "bridge break: setup");
      const typed = type(row, before.replace(gone, "Everything"));
      assert(near(typed).startsWith("qa PE ts\\* q1 z"), `bridge, ${gone.slice(0, 7)} removed after a heading: the break is whole (got ${near(typed)})`);
    }
  }
  {
    // The first word after a heading reworded, its line break gone too.
    const row = join(lam345, lam416);
    const before = extractEditableText(row);
    const split = (c) => extractPlainText({ verseObjects: c.verseObjects.slice(0, c.verseObjects.findIndex((n) => n.tag === "qa")) }).split(" ").slice(-2).join(" ");
    const typed = type(row, before.replace("peoples. \\q1 The face", "peoples. And face"));
    assert(split(typed) === "the peoples.", `bridge, first word of the second verse reworded: it stays after AYIN (got ${shape(typed)})`);
    const last = type(row, before.replace("peoples. \\q1 The face", "nations. The face"));
    assert(split(last) === "the nations.", `bridge, last word of the first verse reworded: it stays before AYIN (got ${shape(last)})`);
    const w = (text) => ({ type: "word", tag: "w", text, occurrence: "1", occurrences: "1" });
    const bare = { verseObjects: [w("peoples"), { type: "text", text: ".\n" }, { type: "quote", tag: "qa" }, w("AYIN"), { type: "text", text: " " }, w("All"), { type: "text", text: " " }, w("enemies")] };
    const both = type(bare, "peoples. Both enemies");
    assert(split(both) === "peoples.", `no break after the heading, the next word reworded (got ${shape(both)})`);
  }
  {
    // Everything cleared, saved, typed again.
    const none = type(lam345, "");
    assert(!none.verseObjects.includes(undefined) && nodesOf(none) === nodesOf(lam345), `cleared: the heading stays (got ${shape(none)})`);
    const again = type(none, "Offscouring you make us.");
    assert(shape(again) === "Offscouring you make us . qa AYIN", `cleared with its \\q1, typed again: the heading follows the words (got ${shape(again)})`);
    // Only the words cleared.
    const bare = type(lam345, "\\q1");
    const back = type(bare, "Offscouring you make us. \\q1");
    assert(shape(back) === "Offscouring you make us . qa AYIN q1", `words cleared, typed again: heading after them, one \\q1 (got ${shape(back)})`);
    const other = type(bare, "Offscouring \\q2 you make us. \\q1");
    assert(shape(other) === "Offscouring q2 you make us . qa AYIN q1", `typed again on two lines (got ${shape(other)})`);
    // The same row read back from the export.
    const out = usfm.toUSFM({ headers: [], chapters: { 1: { 1: bare } } }, { forcedNewLines: true });
    const read = tree(usfm.toJSON(out).chapters["1"]["1"]);
    assert(shape(type(read, "Offscouring you make us. \\q1")) === "Offscouring you make us . qa AYIN q1", "words cleared, exported and imported, typed again");
  }
  {
    // A chapter front: the heading stays first, with no marker nobody typed.
    assert(shape(type(front, "Hello \\q1")) === "qa ALEPH Hello q1", `front, a word before its \\q1 (got ${shape(type(front, "Hello \\q1"))})`);
    const alone = { verseObjects: front.verseObjects.slice(0, 2) };
    const typed = type(alone, "Hello");
    assert(shape(typed) === "qa ALEPH Hello", `front with only the heading, a word typed (got ${shape(typed)})`);
    assert(extractEditableText(typed) === "Hello", `front: the word stays verse text (got ${JSON.stringify(extractEditableText(typed))})`);
  }

  // Two verses bridged into one row: the heading now sits between body words.
  {
    const bridged = { verseObjects: [...lam345.verseObjects, ...lam416.verseObjects] };
    const r = smartEditVerse(bridged, extractEditableText(bridged), extractEditableText(bridged).replace("peoples. ", "nations. "));
    const vo = r.content.verseObjects;
    const i = vo.findIndex((n) => n.tag === "qa");
    assert(extractPlainText({ verseObjects: vo.slice(0, i) }).endsWith("the nations.") && vo[i + 1].text === "AYIN" && vo[i + 3].tag === "q1", "bridge: the first heading stays between the two verses");
    // The break after it can't go: the next verse would become heading text.
    const cut = extractEditableText(bridged).replace("peoples. \\q1 The face", "peoples. The face");
    const c = smartEditVerse(bridged, extractEditableText(bridged), cut).content;
    assert(extractPlainText(c) === extractPlainText(bridged) && c.verseObjects.filter((n) => n.tag === "qa").length === 2, "bridge: removing the break after a heading keeps both headings and every body word");
  }
}

if (failed > 0) {
  console.error(`\n${failed} assertion(s) failed.`);
  process.exit(1);
}
console.log("\nAll replace tests passed.");
