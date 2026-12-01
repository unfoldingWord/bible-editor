// The menu's footnote list (api/src/footnotes.ts) must list exactly the notes
// the verse's footnote band shows (web/src/lib/footnotes.ts listBodyFootnotes):
// a proofreader clicks a list entry and expects to find that note in the band.
// The two copies exist because the Worker and the web bundle are built
// separately; this feeds both the same trees and asserts the same output.
//
// Run from api/: node --experimental-strip-types --no-warnings src/footnotesParity.test.mjs

import assert from "node:assert/strict";
import usfm from "usfm-js";
import { bookFootnotes, listBodyFootnotes as apiList } from "./footnotes.ts";
import { listBodyFootnotes as webList } from "../../web/src/lib/footnotes.ts";

const fromUsfm = (body) => {
  const json = usfm.toJSON(`\\id EZK\n\\c 1\n\\p\n\\v 1 ${body}\n`);
  return json.chapters["1"]["1"].verseObjects;
};

const cases = {
  // EZK 7:5's shape: an unclosed \fqa inside a closed note.
  "inner marker unclosed": fromUsfm("Thus says the Lord\\f + \\ft Some versions read \\fqa Disaster after disaster\\f* comes.\n\\q1"),
  "closed fqa": fromUsfm("toward Diblah\\f + \\ft Instead of \\fqa Diblah\\fqa*, some read \\fqa Riblah\\fqa*.\\f*."),
  "two notes": fromUsfm("one\\f + \\ft first\\f* two\\f + \\ft second\\f* three"),
  "cross ref": fromUsfm("text\\x - \\xo 1:1 \\xt Gen 1:1\\x* more"),
  "no notes": fromUsfm("plain words only"),
  // Hand-built: a note nested in a milestone, a split piece, a \sp label note.
  "nested": [
    { tag: "zaln", type: "milestone", children: [{ type: "word", tag: "w", text: "word" }, { tag: "f", type: "footnote", content: "+ \\ft inside", endTag: "f*" }], endTag: "zaln-e\\*" },
  ],
  "footnote type, odd tag": [{ type: "text", text: "a" }, { tag: "fe", type: "footnote", content: "+ \\ft endnote", endTag: "fe*" }, { tag: "zz", type: "footnote", content: "+ \\ft odd" }],
  "split piece": [{ tag: "f", type: "footnote", content: "+ ", nesting: 1 }, { tag: "ft", content: "x" }],
  "label note": [
    { tag: "sp", children: [{ type: "text", text: "Woman" }, { tag: "f", type: "footnote", content: "+ \\ft label", endTag: "f*" }], endTag: "" },
    { type: "text", text: "body" },
  ],
};

// The band's list also carries `openPhrase` (#1498), a chip hint the menu
// deliberately leaves out; parity covers the fields both lists share.
const shared = (notes) => notes.map(({ tag, text }) => ({ tag, text }));

let n = 0;
for (const [name, vos] of Object.entries(cases)) {
  assert.deepEqual(apiList(vos), shared(webList(vos)), `api and web lists agree: ${name}`);
  n++;
}
assert.equal(apiList(cases["two notes"]).length, 2, "two notes listed");
assert.equal(apiList(cases["nested"]).length, 1, "nested note listed");
assert.equal(apiList(cases["split piece"]).length, 0, "split piece not listed");
assert.equal(apiList(cases["label note"]).length, 0, "label note not listed");
assert.ok(apiList(cases["closed fqa"])[0].text.startsWith("Instead of Diblah,"), "display text drops markers");

// bookFootnotes: book order, ULT before UST in a verse, bridge refs, the
// JSON prefilter does not hide a note, a corrupt row is skipped.
const row = (chapter, verse, verseObjects, verse_end = null) => ({
  book: "EZK", chapter, verse, verse_end, bible_version: "ULT", version: 1,
  content_json: typeof verseObjects === "string" ? verseObjects : JSON.stringify({ verseObjects }),
});
const list = bookFootnotes(
  [row(2, 1, cases["two notes"]), row(1, 6, cases["closed fqa"], 7), row(1, 1, cases["no notes"]), row(1, 2, "{not json")],
  [row(1, 6, cases["cross ref"]), row(1, 3, cases["nested"])],
);
assert.deepEqual(
  list.map((f) => `${f.resource} ${f.ref} ${f.tag}`),
  ["ust 1:3 f", "ult 1:6-7 f", "ust 1:6 x", "ult 2:1 f", "ult 2:1 f"],
  "book order, ULT first within a verse",
);
for (const [name, vos] of Object.entries(cases)) {
  assert.equal(bookFootnotes([row(1, 1, vos)], []).length, webList(vos).length, `prefilter keeps every note: ${name}`);
  n++;
}

console.log(`footnotesParity: ${n} cases passed`);
