// Tests for listBodyFootnotes / deleteBodyFootnote (#1490). Run from web/:
//   node --experimental-strip-types --no-warnings src/lib/footnotes.test.mjs
// Not a framework; failures exit non-zero. Mirrors alignment.test.mjs.

import usfm from "usfm-js";
import { listBodyFootnotes, deleteBodyFootnote, openFootnotePhrase } from "./footnotes.ts";
import { extractPlainText } from "./usfm.ts";

let failed = 0;
function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    failed++;
  } else {
    console.log(`  ok: ${msg}`);
  }
}

const HEAD = "\\id EZK\n\\usfm 3.0\n\\c 1\n";
// The verseObjects of verse `v` from a USFM chapter body.
function verse(body, v = "1") {
  return usfm.toJSON(HEAD + body).chapters["1"][v].verseObjects;
}
function render(verseObjects, nextVerse) {
  const chapter = { "1": { verseObjects } };
  if (nextVerse) chapter["2"] = { verseObjects: nextVerse };
  return usfm.toUSFM({ headers: [], chapters: { "1": chapter } }, { forcedNewLines: true });
}

// ─── EZK 6:14 shape: the note ends the verse, after a `\ts\*` ───────────────
{
  const vo = verse(
    "\\v 1 from the wilderness to Diblah, throughout every dwelling.\n\\ts\\*\n" +
      "\\f + \\ft Instead of \\fqa Diblah\\fqa*, some ancient copies have \\fqa Riblah\\fqa*.\\f*\n\\v 2 Next.\n",
  );
  const notes = listBodyFootnotes(vo);
  assert(notes.length === 1 && notes[0].tag === "f", "6:14 shape: one footnote listed");
  assert(notes[0].text.startsWith("Instead of Diblah"), "6:14 shape: readable text without markers");
  const next = deleteBodyFootnote(vo, 0);
  assert(next !== null && listBodyFootnotes(next).length === 0, "6:14 shape: deleted");
  assert(extractPlainText(next) === extractPlainText(vo), "6:14 shape: plain text unchanged");
  const out = render(next);
  assert(!out.includes("\\f"), "6:14 shape: export has no footnote");
  assert(out.includes("\\ts\\*"), "6:14 shape: chunk marker kept");
  assert(next.every((n) => vo.includes(n)), "6:14 shape: every other node kept by reference");
}

// ─── EZK 7:5 shape: an unclosed \fqa note on the \q1 line before \v 6 ───────
{
  const vo = verse(
    "\\v 1 Thus says the Lord Yahweh,\n\\q1 Disaster! Unique disaster!\n\\q2 Behold! It is coming.\n\n" +
      "\\q1 \\f + \\ft Instead of \\fqa Disaster! A unique disaster!\\fqa* some ancient copies have \\fqa Disaster after disaster\\f*\n" +
      "\\v 2 An end comes!\n",
  );
  const v2 = verse("\\v 1 x\n\\v 2 An end comes!\n", "2");
  assert(listBodyFootnotes(vo).length === 1, "7:5 shape: malformed note still listed");
  const next = deleteBodyFootnote(vo, 0);
  const out = render(next, v2);
  assert(!out.includes("\\f"), "7:5 shape: export has no footnote");
  assert(out.includes("\\q1\n\\v 2 An end comes!"), "7:5 shape: export reads \\q1, line break, \\v 2");
  assert(extractPlainText(next) === extractPlainText(vo), "7:5 shape: plain text unchanged");
}

// ─── A note at the end of a USFM line keeps the words apart (#1372) ─────────
{
  const vo = verse("\\v 1 \\w Body\\w*\\f + \\ft note\\f*\n\\w more\\w*.\n");
  assert(extractPlainText(vo) === "Body more.", "line-end note: plain text reads two words before");
  const next = deleteBodyFootnote(vo, 0);
  assert(extractPlainText(next) === "Body more.", "line-end note: words not glued after delete");
  const out = render(next);
  assert(/Body\\w\*\s+\\w more/.test(out), "line-end note: export keeps the separator");
}

// ─── A note nested in an alignment milestone ────────────────────────────────
// Built by hand: usfm-js's toJSON splits a `\f` met inside `\zaln-s` into
// pieces, but the trees this app writes hold it whole inside `children`.
{
  const w = (text) => ({ text, tag: "w", type: "word", occurrence: "1", occurrences: "1" });
  const zaln = (strong, content, children) => ({
    tag: "zaln", type: "milestone", strong, lemma: "a", morph: "He,Ncmsa",
    occurrence: "1", occurrences: "1", content, children, endTag: "\\zaln-e\\*",
  });
  const second = zaln("H2", "ב", [w("all")]);
  const vo = [
    zaln("H1", "א", [w("Diblah"), { tag: "f", type: "footnote", content: "+ \\ft note", endTag: "f*", nextChar: "\n" }, w("town")]),
    { type: "text", text: ", " },
    second,
    { type: "text", text: "." },
  ];
  const notes = listBodyFootnotes(vo);
  assert(notes.length === 1 && notes[0].text === "note", "nested: note inside \\zaln-s listed");
  const next = deleteBodyFootnote(vo, 0);
  assert(listBodyFootnotes(next).length === 0, "nested: deleted");
  assert(extractPlainText(next) === "Diblah town, all.", "nested: words not glued, plain text unchanged");
  assert(next[2] === second && next[1] === vo[1], "nested: untouched nodes kept by reference");
  const out = render(next);
  assert(out.includes('x-strong="H1"') && out.includes('x-strong="H2"'), "nested: both alignments kept");
  assert(!out.includes("\\f"), "nested: export has no footnote");
}

// ─── A note usfm-js split into pieces inside a milestone is not offered ─────
{
  const vo = verse(
    '\\v 1 \\zaln-s |x-strong="H1" x-lemma="a" x-morph="He,Ncmsa" x-occurrence="1" x-occurrences="1" x-content="א"\\*' +
      '\\w Diblah|x-occurrence="1" x-occurrences="1"\\w*\\f + \\ft note\\f*\n\\w town|x-occurrence="1" x-occurrences="1"\\w*\\zaln-e\\*,\n',
  );
  assert(listBodyFootnotes(vo).length === 0, "split note: not listed");
  assert(deleteBodyFootnote(vo, 0) === null, "split note: nothing deleted");
}

// ─── Several notes: the index names the right one ──────────────────────────
{
  const vo = verse("\\v 1 One\\f + \\ft first\\f* two\\f + \\ft second\\f* three.\n");
  const next = deleteBodyFootnote(vo, 1);
  const left = listBodyFootnotes(next);
  assert(left.length === 1 && left[0].text === "first", "two notes: deleting index 1 keeps the first");
  assert(deleteBodyFootnote(vo, 2) === null, "out-of-range index: null, nothing changed");
}

// ─── A note inside a `\sp` speaker label is the label's, not the body's ─────
{
  const vo = [
    { tag: "sp", children: [{ type: "text", text: "The woman" }, { tag: "f", type: "footnote", content: "+ \\ft label note", endTag: "f*" }] },
    { type: "text", text: "Body text." },
  ];
  assert(listBodyFootnotes(vo).length === 0, "label note: not listed in the body band");
  assert(deleteBodyFootnote(vo, 0) === null, "label note: cannot be deleted from the body band");
}

// ─── Open phrase markers (#1498): flagged, rule B ───────────────────────────
{
  // EZK 7:5 as it stood: the second \fqa never closes before \f*.
  const ezk = verse(
    "\\v 1 Disaster!\n\\q1 \\f + \\ft Instead of \\fqa Disaster! A unique disaster!\\fqa* some ancient copies have \\fqa Disaster after disaster\\f*\n\\v 2 End.\n",
  );
  const ezkNotes = listBodyFootnotes(ezk);
  assert(ezkNotes.length === 1 && ezkNotes[0].openPhrase === "fqa", "open phrase: EZK 7:5 mixed shape names \\fqa");
  assert(openFootnotePhrase("+ \\ft Or \\fqa Disaster after disaster") === "fqa", "open phrase: \\fqa with no \\fqa* anywhere");
  assert(openFootnotePhrase("+ \\fq Boaz \\ft means strength.") === "fq", "open phrase: RUT-style \\fq ended by \\ft is flagged");
  assert(openFootnotePhrase("+ \\fk kinsman \\fq x") === "fk", "open phrase: first unclosed marker is named");
  assert(openFootnotePhrase("+ \\ft Or \\+fqa Riblah") === "fqa", "open phrase: plus-prefixed \\+fqa counts");
  assert(openFootnotePhrase("+ \\ft Instead of \\fqa Diblah\\fqa*, some have \\fqa Riblah\\fqa*.") === undefined, "open phrase: closed \\fqa not flagged");
  assert(openFootnotePhrase("+ \\ft Or \\+fqa Riblah\\+fqa*.") === undefined, "open phrase: closed \\+fqa not flagged");
  assert(openFootnotePhrase("+ \\fq say \\+nd Yahweh\\+nd* here\\fq* \\ft x") === undefined, "open phrase: nested \\+nd inside a closed \\fq not flagged");
  assert(openFootnotePhrase("+ \\ft plain note only") === undefined, "open phrase: plain \\ft not flagged");
  assert(openFootnotePhrase("+ \\fr 1:2 \\ft note") === undefined, "open phrase: \\fr reference is not a phrase marker");
  const plain = listBodyFootnotes(verse("\\v 1 One\\f + \\ft first\\f* two.\n"));
  assert(plain.length === 1 && plain[0].openPhrase === undefined && !("openPhrase" in plain[0]), "open phrase: plain note has no openPhrase field");
}

if (failed) {
  console.error(`\n${failed} test(s) failed`);
  process.exit(1);
}
console.log("\nfootnotes: all passed");
