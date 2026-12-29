// An acrostic heading written as words (`\qa \w AYIN|…\w*`) is a heading to every
// reader in the web app, while the stored tree keeps its flat shape (#1599).
// Real master bytes. The edit cases are in replace.test.mjs. Run from web/:
//   node --experimental-strip-types --no-warnings src/lib/acrosticHeading.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import usfm from "usfm-js";
import {
  dropTypedHeadingLetter,
  extractEditableText,
  extractPlainText,
  extractTrailingMarkers,
  foldAcrosticHeadings,
  stripTrailingMarkers,
  unfoldAcrosticHeadings,
  withBodyPlainText,
} from "./usfm.ts";
import { overlayFindMarks, renderEditableHTML, renderHighlightedHTML } from "./highlight.ts";
import { parseAlignment, serializeAlignment } from "./alignment.ts";
import { collectTargetTokens } from "./quoteBuilder.ts";
import { renderPrintPreviewHtml } from "./printPreview.ts";
import { buildChapterClipboard } from "./chapterCopy.ts";
import { chapterHeightKey } from "./chapterHeightKey.ts";
import { applyStep } from "./verseStructure.ts";
import { smartEditVerse } from "./replace.ts";
import { api } from "../sync/api.ts";

const samples = resolve(dirname(fileURLToPath(import.meta.url)), "../../../docs/samples");
const chaptersOf = (file) => usfm.toJSON(readFileSync(resolve(samples, file), "utf8")).chapters;
const lam = chaptersOf("en_ult_25-LAM-qa.usfm");
const psa = chaptersOf("en_ust_19-PSA-119-qa.usfm.txt")["119"];
const ayin = lam["3"]["45"].verseObjects;
const pe = lam["4"]["16"].verseObjects;
const shin = psa["160"].verseObjects;
const front = psa.front.verseObjects ?? psa.front;
const next = [{ type: "text", text: "All our enemies open their mouths." }];
const dto = (verse, vo, extra = {}) => ({
  book: "LAM", chapter: 3, verse, verse_end: null, bible_version: "ULT",
  plain_text: null, version: 1, updated_by: null, updated_at: 0, content: { verseObjects: vo }, ...extra,
});

// The fold is a view: it goes back to the very same nodes, and is stable.
for (const vo of [ayin, pe, shin, front]) {
  const before = JSON.stringify(vo);
  const folded = foldAcrosticHeadings(vo);
  assert.notEqual(folded, vo);
  assert.equal(foldAcrosticHeadings(folded), folded);
  assert.deepEqual(unfoldAcrosticHeadings(folded), vo);
  assert.equal(JSON.stringify(vo), before);
}
assert.deepEqual(foldAcrosticHeadings(shin).filter((n) => n.tag === "qa").map((n) => n.content), ["SIN and SHIN"]);
// Not a heading written as words: the same array back.
const w = (text) => ({ type: "word", tag: "w", text, occurrence: "1", occurrences: "1" });
const qa = { type: "quote", tag: "qa" };
const zaln = { type: "milestone", tag: "zaln", strong: "H1", content: "א", children: [w("Ayin")] };
for (const vo of [
  [{ ...qa, text: "Aleph\n" }, { type: "quote", tag: "q1" }],
  [{ ...qa, content: "Aleph" }, w("body")],
  [qa, { type: "quote", tag: "q1" }, w("body")],
  [qa, zaln, { type: "quote", tag: "q1" }],
  [w("body")],
]) assert.equal(foldAcrosticHeadings(vo), vo);

// The label is a letter name (or two with "and"); words after it are verse text.
{
  const t = (text) => ({ type: "text", text });
  const q2 = { type: "quote", tag: "q2" };
  const label = (vo) => foldAcrosticHeadings(vo).find((n) => n.foldedFrom)?.content;
  const open = [qa, w("ALEPH"), t(" "), w("How"), t(" "), w("fortunate"), q2, w("rest")];
  assert.equal(label(open), "ALEPH");
  assert.equal(extractEditableText(open), "How fortunate\\q2 rest");
  assert.deepEqual(unfoldAcrosticHeadings(foldAcrosticHeadings(open)), open);
  assert.equal(label([qa, w("SIN"), t(" "), w("and"), t(" "), w("SHIN"), t("\n"), q2]), "SIN and SHIN");
  assert.equal(label([qa, w("SIN"), t(" "), w("and"), t(" "), w("he"), q2]), "SIN");
  assert.equal(label([qa, w("AYIN"), t("\n"), zaln, q2]), "AYIN");
  assert.equal(extractPlainText([w("peoples"), qa, w("AYIN"), t("\n"), w("The")]), "peoples The");
  for (const vo of [[qa, w("How"), q2], [qa, w("He"), t(" "), w("ran"), q2], [qa, w("AYIN"), t(". "), w("x")]]) assert.equal(foldAcrosticHeadings(vo), vo);
}

// Read views: the letter heads the NEXT verse, once.
{
  const drift = extractTrailingMarkers(ayin);
  assert.deepEqual(drift.map((n) => n.tag), ["qa", "q1"]);
  const own = renderHighlightedHTML(stripTrailingMarkers(ayin), new Set());
  assert.ok(!own.includes("AYIN"), own);
  const html = renderHighlightedHTML([...drift, ...next], new Set());
  assert.match(html, /^<div class="be-qa be-qa-words">AYIN<\/div><div class="[^"]*">All our enemies/);
  // Find: the heading is in no plain_text, so it is no hit and shifts no offset.
  const text = extractPlainText(next);
  const at = text.indexOf("enemies");
  assert.ok(overlayFindMarks(html, /enemies/g, { start: at, end: at + 7 }).includes("be-find-active"));
  assert.ok(!overlayFindMarks(html, /AYIN/g, null).includes("be-find"));
}

// The edit box holds exactly the editable text, without the letter.
for (const vo of [ayin, pe, shin, front]) {
  const text = renderEditableHTML(vo, new Set()).replace(/<[^>]*>/g, "").replace(/&#8203;/g, "").replace(/\s+/g, " ").trim();
  assert.equal(text, extractEditableText(vo));
  assert.ok(!/AYIN|PE\b|SHIN|ALEPH/.test(text), text);
}

// Aligner and picker: no word for the letter; a save writes its nodes back as
// they were (it may move a full stop out of a milestone, as for any verse).
for (const vo of [ayin, pe, shin]) {
  const state = parseAlignment(vo, null);
  assert.ok(!state.unaligned.some((u) => /^(AYIN|PE|SIN|SHIN)$/.test(u.text)));
  const fromHeading = (nodes) => JSON.stringify(nodes.slice(nodes.findIndex((n) => n.tag === "qa")));
  assert.equal(fromHeading(serializeAlignment(state)), fromHeading(vo));
  assert.ok(!collectTargetTokens(vo).some((t) => /^(AYIN|PE|SIN|SHIN)$/.test(t.text)));
}

// Print preview and chapter copy: a line of its own before the next verse.
{
  const verses = [dto(45, ayin), dto(46, next)];
  const html = renderPrintPreviewHtml({ verses });
  assert.match(html, /<p class="paras_usfm_qa">(<span[^>]*>[^<]*<\/span>)?AYIN<\/p>/);
  assert.ok(html.indexOf("peoples") < html.indexOf("AYIN") && html.indexOf("AYIN") < html.indexOf("All our"));
  const { text } = buildChapterClipboard("LAM", 3, [{ version: "ULT", verses }]);
  assert.match(text, /peoples\.\n *AYIN\n *46 All our/);
}

// Row plain_text: without the letter wherever the row comes from.
{
  const stored = "Offscouring and refuse you make us in the midst of the peoples. AYIN";
  const row = dto(45, ayin, { plain_text: stored });
  const body = stored.replace(" AYIN", "");
  assert.equal(withBodyPlainText(row).plain_text, body);
  assert.equal(withBodyPlainText(row).content, row.content);
  const plain = dto(46, next, { plain_text: "x" });
  assert.equal(withBodyPlainText(plain), plain);
  // A height key that ignored the letter's text would not re-lay-out on a change.
  const other = JSON.parse(JSON.stringify(ayin).replace('"AYIN"', '"PE AND AYIN"'));
  const key = (vo) => chapterHeightKey({ ULT: { 45: withBodyPlainText(dto(45, vo)) } }, ["ULT"], [45]);
  assert.notEqual(key(ayin), key(other));

  const chapter = {
    book: "LAM", chapter: 3, tn: [], tq: [], twl: [], verse_statuses: {},
    verses: { ULT: { 45: row, 46: plain } },
  };
  globalThis.fetch = async (url) =>
    new Response(JSON.stringify(String(url).includes("/history") ? { versions: [{ ...row, version: 1 }, { version: 0, content: null, plain_text: stored }] } : chapter), { status: 200, headers: { "content-type": "application/json" } });
  const loaded = await api.getChapter("LAM", 3);
  assert.equal(loaded.verses.ULT[45].plain_text, body);
  assert.equal(loaded.verses.ULT[46].plain_text, "x");
  const history = await api.getVerseHistory("LAM", 3, 45, "ULT");
  assert.deepEqual(history.versions.map((v) => v.plain_text), [body, stored]);
  // A WebSocket event or PATCH result.
  const after = applyStep(loaded, { type: "updated", bibleVersion: "ULT", verse: { ...row, version: 2 } });
  assert.equal(after.verses.ULT[45].version, 2);
  assert.equal(after.verses.ULT[45].plain_text, body);
}

// A draft typed before #1599 holds the letter. Saving it must not add the letter
// as verse text; a draft typed since is unchanged.
{
  const base = { verseObjects: ayin };
  const now = extractEditableText(ayin);
  const old = now.replace("peoples. \\q1", "peoples. AYIN \\q1");
  assert.equal(dropTypedHeadingLetter(base, old), now);
  assert.equal(dropTypedHeadingLetter(base, now), now);
  const typed = dropTypedHeadingLetter(base, old.replace("refuse", "garbage"));
  const saved = smartEditVerse(base, now, typed).content;
  assert.equal(extractPlainText(saved), "Offscouring and garbage you make us in the midst of the peoples.");
  assert.equal(JSON.stringify(saved.verseObjects.slice(-4)), JSON.stringify(ayin.slice(-4)));
  const oldPe = extractEditableText(pe).replace(" \\ts\\*", " PE \\ts\\*");
  assert.equal(dropTypedHeadingLetter({ verseObjects: pe }, oldPe), extractEditableText(pe));
  const oldShin = extractEditableText(shin).replace(" \\q1", " SIN and SHIN \\q1");
  assert.equal(dropTypedHeadingLetter({ verseObjects: shin }, oldShin), extractEditableText(shin));
  assert.equal(dropTypedHeadingLetter({ verseObjects: front }, "ALEPH \\q1"), "\\q1");
  // Two verses in one row, both headings; and typing after the last marker.
  const row = { verseObjects: [...ayin, { type: "text", text: " " }, ...pe] };
  const rowNow = extractEditableText(row);
  const rowOld = rowNow.replace("peoples. \\q1", "peoples. AYIN \\q1").replace(" \\ts\\*", " PE \\ts\\*");
  assert.notEqual(rowOld, rowNow);
  assert.equal(dropTypedHeadingLetter(row, rowOld), rowNow);
  assert.equal(dropTypedHeadingLetter(base, `${old} and more`), `${now} and more`);
  // Not sure which one is the heading's, or no longer where it stood: left alone.
  for (const unsure of [now.replace("peoples. \\q1", "peoples. AYIN \\q2 AYIN \\q1"), now.replace("\\q1", "AYIN and more")])
    assert.equal(dropTypedHeadingLetter(base, unsure), unsure);
  // The letter's name inside the verse is the translator's own text.
  const inside = now.replace("the peoples", "AYIN the peoples");
  assert.equal(dropTypedHeadingLetter(base, inside), inside);
  assert.equal(dropTypedHeadingLetter({ verseObjects: next }, "ends in AYIN"), "ends in AYIN");
}

console.log("All acrostic heading tests passed.");
