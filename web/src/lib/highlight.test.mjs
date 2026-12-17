// Regression tests for the OL-anchored ULT/UST highlight join in highlight.ts.
// Run from web/:
//   node --experimental-strip-types --no-warnings src/lib/highlight.test.mjs
//
// Both cases below come from ZEC 11:16 (issue #371), where the figs-litany note
// quoting the whole second sentence left "the meat of" and "their hooves" dark
// in the UST and the 2nd/4th "not" dark in the ULT.

import {
  collectSourceWords,
  findSourceHighlights,
  findTargetHighlights,
  isPaintableHtml,
  leadingBreakClass,
  overlayFindMarks,
  pinSourceOccurrences,
  renderEditableHTML,
  renderHighlightedHTML,
  surfaceTotalsFromTokens,
} from "./highlight.ts";
import { extractEditableText, extractTrailingMarkers } from "./usfm.ts";
import { buildQuoteFromSelection, selectionFromQuote, tokenKey, collectTargetTokens } from "./quoteBuilder.ts";
import { extractTargetSelectionText, findSourceForTargetText } from "./highlight.ts";
import { nfc } from "./hebrew.ts";
import { rowHighlightsFor } from "./verseRange.ts";
import usfm from "usfm-js";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

let failed = 0;
function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    failed++;
  } else {
    console.log(`  ok: ${msg}`);
  }
}

// UHB/UGNT `\w` as imported: NO x-occurrence attribute (hbo_uhb master has none).
const src = (text) => ({ type: "word", tag: "w", text });
// GL `\w` inside an alignment span.
const tgt = (text, occurrence = 1) => ({
  type: "word",
  tag: "w",
  text,
  occurrence: String(occurrence),
});
const zaln = (content, occurrence, occurrences, children) => ({
  type: "milestone",
  tag: "zaln",
  content,
  occurrence: String(occurrence),
  occurrences: String(occurrences),
  children,
});

const lit = (vo, quote, occurrence, source) =>
  [...findTargetHighlights(vo, quote, occurrence, source)].map((k) => k.split("|")[0]).sort();

// --- 1. Repeated source word: the join must use the COUNTED surface
// occurrence, because the OL tokens carry no x-occurrence of their own.
{
  const source = [
    src("הַ⁠נַּ֣עַר"),
    src("לֹֽא"),
    src("יִפְקֹד֙"),
    src("לֹֽא"),
    src("יְבַקֵּ֔שׁ"),
  ];
  const target = [
    zaln("לֹֽא", 1, 2, [tgt("attend-not")]),
    zaln("לֹֽא", 2, 2, [tgt("seek-not")]),
    zaln("יְבַקֵּ֔שׁ", 1, 1, [tgt("seek")]),
  ];
  const got = lit(target, "לֹֽא יְבַקֵּ֔שׁ", 1, source);
  assert(
    JSON.stringify(got) === JSON.stringify(["seek", "seek-not"]),
    `2nd לֹֽא lights only its own span, got ${JSON.stringify(got)}`,
  );
}

// --- 2. Impossible x-occurrence on a once-occurring source word. ZEC 11:16 UST
// stamps וּבְשַׂר as BOTH 1/2 and 2/2, so clamping into [1, occurrences] is a
// no-op and the continuation span never joins. The OL verse says the word
// occurs once, so both spans are the same logical token.
{
  const source = [src("וּ⁠בְשַׂ֤ר"), src("הַ⁠בְּרִיאָה֙")];
  const target = [
    zaln("וּ⁠בְשַׂ֤ר", 1, 2, [tgt("Instead")]),
    zaln("וּ⁠בְשַׂ֤ר", 2, 2, [tgt("meat")]),
    zaln("הַ⁠בְּרִיאָה֙", 1, 1, [tgt("fattest")]),
  ];
  const got = lit(target, "וּ⁠בְשַׂ֤ר", 1, source);
  assert(
    JSON.stringify(got) === JSON.stringify(["Instead", "meat"]),
    `split gloss stamped 1/2 + 2/2 lights both halves, got ${JSON.stringify(got)}`,
  );
}

// --- 3. Guard: a GENUINE repeat must still resolve per-instance. Same 1/2 +
// 2/2 stamping, but the source really does carry the word twice, so the clamp
// must NOT fold them together.
{
  const source = [src("לֹ֣א"), src("יְרַפֵּ֑א"), src("לֹ֣א"), src("יְכַלְכֵּ֔ל")];
  const target = [
    zaln("לֹ֣א", 1, 2, [tgt("heal-not")]),
    zaln("לֹ֣א", 2, 2, [tgt("sustain-not")]),
    zaln("יְכַלְכֵּ֔ל", 1, 1, [tgt("sustain")]),
  ];
  const got = lit(target, "לֹ֣א יְכַלְכֵּ֔ל", 1, source);
  assert(
    JSON.stringify(got) === JSON.stringify(["sustain", "sustain-not"]),
    `genuine repeat stays per-instance, got ${JSON.stringify(got)}`,
  );
}

// --- 4. Guard: with no OL verse the degraded GL-only set match is unchanged —
// no true source count is knowable, so nothing is clamped or renumbered.
{
  const target = [
    zaln("וּ⁠בְשַׂ֤ר", 1, 2, [tgt("Instead")]),
    zaln("וּ⁠בְשַׂ֤ר", 2, 2, [tgt("meat")]),
  ];
  const got = lit(target, "וּ⁠בְשַׂ֤ר", 1, undefined);
  assert(
    JSON.stringify(got) === JSON.stringify(["Instead"]),
    `no source verse degrades to the GL-only match, got ${JSON.stringify(got)}`,
  );
}

// --- 5. Guard: an AMBIGUOUS over-claim must not drag in a neighbour span. The
// source holds לֹ֣א twice but the GL stamps three spans (1/3, 2/3, 3/3). Which
// physical token span 3 meant is unknowable, so it must NOT be clamped onto
// span 2 — same restraint lib/sourceOccurrences.ts shows for trueTotal > 1.
{
  const source = [src("לֹ֣א"), src("יְרַפֵּ֑א"), src("לֹ֣א"), src("יְכַלְכֵּ֔ל")];
  const target = [
    zaln("לֹ֣א", 1, 3, [tgt("a")]),
    zaln("לֹ֣א", 2, 3, [tgt("b")]),
    zaln("לֹ֣א", 3, 3, [tgt("c")]),
    zaln("יְכַלְכֵּ֔ל", 1, 1, [tgt("sustain")]),
  ];
  const got = lit(target, "לֹ֣א יְכַלְכֵּ֔ל", 1, source);
  assert(
    JSON.stringify(got) === JSON.stringify(["b", "sustain"]),
    `ambiguous over-claim doesn't merge onto a neighbour, got ${JSON.stringify(got)}`,
  );
}

// --- 6. Guard: quoting an instance the GL never aligned must light NOTHING,
// not the other instance's words. The OL holds לֹֽא twice but only the first is
// aligned; lighting "not-one" for a quote on the second would be a confidently
// wrong highlight (and a wrong AI selection payload via
// extractTargetSelectionText). Silence is the honest answer.
{
  const source = [src("לֹֽא"), src("יִפְקֹד֙"), src("לֹֽא"), src("יְבַקֵּ֔שׁ")];
  const target = [zaln("לֹֽא", 1, 1, [tgt("not-one")]), zaln("יִפְקֹד֙", 1, 1, [tgt("attend")])];
  const got = lit(target, "לֹֽא", 2, source);
  assert(
    JSON.stringify(got) === JSON.stringify([]),
    `unaligned 2nd instance lights nothing, not the 1st, got ${JSON.stringify(got)}`,
  );
}

// --- 3. leadingBreakClass and `\ts\*` chunk dividers.
//
// The old implementation tested `tag === "ts"`, which cannot match usfm-js
// 3.5.0's real shape `{tag:"ts\\*"}` (the Micah 4 bug class). These cases pin
// both the marker-shape handling and — more importantly — the upstream contract
// that keeps the divider branch unreachable in the first place.
{
  // Every `\ts\*` shape usfm-js has produced.
  const shapes = [
    ["usfm-js 3.5.0", { tag: "ts\\*" }],
    ["editor-written", { tag: "ts*" }],
    ["legacy", { tag: "ts", content: "\\*" }],
  ];

  for (const [label, ts] of shapes) {
    assert(
      leadingBreakClass([ts]) === "be-line",
      `${label} \\ts\\* alone → plain block break, not be-ts / be-para (got ${JSON.stringify(leadingBreakClass([ts]))})`,
    );
    // A real line marker behind the divider still wins: it is the marker that
    // determines the verse's indent, and be-ts must never reach the span.
    assert(
      leadingBreakClass([{ type: "quote", tag: "q1" }, ts]) === "be-q be-q-1",
      `${label}: \\q1 then \\ts\\* → q1 indent wins`,
    );
  }

  // The contract that makes the divider branch dead code from DocColumn's one
  // call site: `\ts\*` marks a boundary AT the point it sits, so it never drifts
  // onto the next verse. This is the prod Micah 4 tail shape (`\q1` `\ts\*`).
  const drift = extractTrailingMarkers([
    { type: "text", text: "word" },
    { type: "quote", tag: "q1" },
    { tag: "ts\\*" },
  ]);
  assert(
    JSON.stringify(drift) === JSON.stringify([{ type: "quote", tag: "q1" }]),
    `extractTrailingMarkers drifts the \\q1 behind a \\ts\\* but not the divider (got ${JSON.stringify(drift)})`,
  );
  assert(
    leadingBreakClass(drift) === "be-q be-q-1",
    "Micah 4 tail: active verse keeps its \\q1 poetry indent",
  );

  assert(leadingBreakClass([]) === "", "no drifted markers → no class");
  assert(leadingBreakClass(null) === "", "null markers → no class");
  assert(
    leadingBreakClass([{ type: "paragraph", tag: "b" }]) === "be-line",
    "\\b blank marker → be-line, not be-blank",
  );
}

// --- 6b. ECC 2:14 / 3:14 (\b display bug): usfm-js parses a blank line
// followed by real verse text (with no intervening \p/\q) as a `\b`
// paragraph node then a bare text node. The blank segment discards its
// html, so before the fix the following text vanished from the rich
// render even though extractPlainText kept it. The text must survive on
// its own line, and the \b must still emit its empty blank block.
{
  const verseObjects = [
    { type: "text", text: "The wise, his eyes are in his head,\n" },
    { type: "quote", tag: "q2", text: "but the fool in the darkness is walking.\n" },
    { type: "paragraph", tag: "b", nextChar: "\n" },
    { type: "text", text: "But I know, even I, that one happening will happen to both of them.\n" },
    { type: "paragraph", tag: "b", nextChar: "\n" },
  ];
  const html = renderHighlightedHTML(verseObjects, new Set());
  assert(
    html.includes("But I know, even I, that one happening will happen to both of them."),
    `text after \\b is rendered, not swallowed by the blank segment (got ${JSON.stringify(html)})`,
  );
  assert(
    html.includes("be-blank"),
    `\\b still emits its blank block (got ${JSON.stringify(html)})`,
  );
  // The post-\b text lands on its own line (unmarked continuation → be-line),
  // not inside the be-blank block.
  assert(
    /<div class="be-line">But I know/.test(html),
    `post-\\b text renders on its own be-line, outside the blank block (got ${JSON.stringify(html)})`,
  );
}

// --- 7-11. DAN 6:3 (issue: note `fhez`). כָּל appears twice: כָּ⁠ל (with
// U+2060 WORD JOINER) then bare כָּל. matchNorm strips the joiner, so both
// UHB tokens — and both ULT `\zaln-s` milestones, each legitimately stamped
// occurrence="1"/occurrences="1" before folding — collapse to the same
// (content, occurrence) key. Without pinning, quoting the FIRST instance lit
// BOTH milestones' targets ("all before that" AND "all of"); picking the
// first three source words phantom-selected the second כָּל too, producing
// "כָּ⁠ל־קֳבֵ֗ל דִּ֣י & כָּל". nfc() (which preserves the joiner, unlike
// matchNorm) tells the two apart.
const JOIN = "⁠";
{
  const source = [
    src("א"),
    src(`כ${JOIN}ל`), // 1st כל — WITH word joiner
    src("ב"),
    src("כל"), // 2nd כל — WITHOUT word joiner
    src("ג"),
  ];
  const target = [
    zaln(`כ${JOIN}ל`, 1, 1, [tgt("all")]),
    zaln("כל", 1, 1, [tgt("every")]),
  ];

  // --- 7. Quote resolving to the FIRST instance highlights only the first
  // milestone's target words.
  {
    const got = lit(target, "כל", 1, source);
    assert(JSON.stringify(got) === JSON.stringify(["all"]), `1st כל lights only "all", got ${JSON.stringify(got)}`);
  }

  // --- 8. Quote resolving to the SECOND instance highlights only the
  // second's.
  {
    const got = lit(target, "כל", 2, source);
    assert(
      JSON.stringify(got) === JSON.stringify(["every"]),
      `2nd כל lights only "every", got ${JSON.stringify(got)}`,
    );
  }

  // --- 9. Guard: a genuine split gloss (two milestones with IDENTICAL raw
  // content for one source token) must still MERGE and light both fragments
  // — pinning must not fire when the milestones' nfc(content) aren't
  // pairwise distinct, even though the source holds the surface twice.
  {
    const splitTarget = [zaln("כל", 1, 1, [tgt("partA")]), zaln("כל", 1, 1, [tgt("partB")])];
    const got = lit(splitTarget, "כל", 1, source);
    assert(
      JSON.stringify(got) === JSON.stringify(["partA", "partB"]),
      `identical-content split gloss still merges, got ${JSON.stringify(got)}`,
    );
  }

  // --- 10. collectUhbWords / buildQuoteFromSelection: selecting the first
  // three words yields a quote with occurrence 1 and NO "& כל" tail (the old
  // bug: reading the always-1 x-occurrence attribute keyed both כל tokens
  // identically, so the phantom 2nd instance always tagged along).
  {
    const wordSep = (t) => ({ type: "text", text: t });
    const verseObjects = [
      src("א"),
      wordSep(" "),
      src(`כ${JOIN}ל`),
      wordSep(" "),
      src("ב"),
      wordSep(" "),
      src("כל"),
      wordSep(" "),
      src("ג"),
    ];
    const selectedKeys = new Set([tokenKey("א", 1), tokenKey(`כ${JOIN}ל`, 1), tokenKey("ב", 1)]);
    const built = buildQuoteFromSelection(verseObjects, selectedKeys);
    assert(built?.occurrence === 1, `built occurrence is 1, got ${JSON.stringify(built)}`);
    assert(
      built?.quote === `א ${`כ${JOIN}ל`} ב`,
      `built quote has no phantom "& כל" tail, got ${JSON.stringify(built?.quote)}`,
    );
    assert(!built?.quote.includes("&"), `built quote has no gap marker, got ${JSON.stringify(built?.quote)}`);

    // --- 11. selectionFromQuote on that stored quote pre-seeds exactly the
    // 3 ORIGINAL keys, not 4 (the old bug: the picker opening on this quote
    // would pre-select both כל tokens) — and not merely 3 of ANY keys, which
    // would still pass if the WRONG כל (the bare one, "ב"'s neighbour "כל")
    // were seeded instead of the joined כ⁠ל.
    const reseeded = selectionFromQuote(verseObjects, built.quote, built.occurrence);
    const expectedKeys = new Set([tokenKey("א", 1), tokenKey(`כ${JOIN}ל`, 1), tokenKey("ב", 1)]);
    assert(
      reseeded.size === expectedKeys.size &&
        [...expectedKeys].every((k) => reseeded.has(k)),
      `selectionFromQuote pre-seeds exactly {${[...expectedKeys].join(", ")}}, got {${[...reseeded].join(", ")}}`,
    );
  }
}

// --- 12. pinSourceOccurrences corroboration guard: a LONE milestone for an
// ambiguous (2-occurrence) source surface must NOT be pinned — one raw
// x-content match is an unverified claim (AI mangling can drop a word's
// joiner, e.g. writing כ⁠ל bare as כל, which would then nfc-match the WRONG
// token). Two competing milestones for the same surface corroborate each
// other (each nfc-matches a distinct token) and still pin, exactly as before
// this guard existed.
{
  const sourceTokens = [
    { text: `כ${JOIN}ל`, occurrence: 1, surfaceOccurrence: 1 },
    { text: "כל", occurrence: 1, surfaceOccurrence: 2 },
  ];
  const sourceTotals = surfaceTotalsFromTokens(sourceTokens);

  const lonePins = pinSourceOccurrences(["כל"], sourceTotals, sourceTokens);
  assert(
    lonePins.size === 0,
    `lone milestone for an ambiguous surface is not pinned, got ${JSON.stringify([...lonePins])}`,
  );

  const corroboratedPins = pinSourceOccurrences([`כ${JOIN}ל`, "כל"], sourceTotals, sourceTokens);
  assert(
    corroboratedPins.get(0) === 1 && corroboratedPins.get(1) === 2,
    `two corroborating milestones still pin to their distinct tokens, got ${JSON.stringify([...corroboratedPins])}`,
  );
}

// --- 13. collectTargetTokens (picker) applies the SAME appears-once
// collapse as collectMilestoneRuns' Pass 3 (ZEC 11:16 shape): the source
// holds וּ⁠בְשַׂר exactly once, but the UST stamps two milestones for it
// (occurrence="1"/occurrences="2" and "2"/"2" — both fields inflated). Both
// picker tokens must key to `…|1`, matching what the highlighter lights, so
// clicking either English word in the picker selects the one real UHB token.
{
  const sourceVerseObjects = [src("וּ⁠בְשַׂ֤ר")];
  const verseObjects = [
    zaln("וּ⁠בְשַׂ֤ר", 1, 2, [tgt("Instead")]),
    zaln("וּ⁠בְשַׂ֤ר", 2, 2, [tgt("meat")]),
  ];
  const tokens = collectTargetTokens(verseObjects, sourceVerseObjects);
  const expectedKey = tokenKey("וּ⁠בְשַׂ֤ר", 1);
  assert(
    tokens.length === 2 && tokens.every((t) => t.sources[0]?.key === expectedKey),
    `picker keys both split-gloss words to the same appears-once collapsed key, got ${JSON.stringify(
      tokens.map((t) => t.sources[0]?.key),
    )}`,
  );
}

// --- 14. isPaintableHtml (#529): an empty-string render must not be
// mistaken for real paintable content, or the paint effects in
// ScriptureColumn/DocColumn/BookView write it into the DOM and blank the
// pane with no way to type the text back.
{
  assert(isPaintableHtml("<div>hi</div>") === true, "non-empty HTML is paintable");
  assert(isPaintableHtml("") === false, "empty string is not paintable");
  assert(isPaintableHtml("   ") === false, "whitespace-only string is not paintable");
  assert(isPaintableHtml(null) === false, "null is not paintable");
  assert(isPaintableHtml(undefined) === false, "undefined is not paintable");
}

// --- 15. renderHighlightedHTML / renderEditableHTML on an empty verseObjects
// tree both render to "" (#529's source of the empty-string bug) — callers
// must treat that as isPaintableHtml(...) === false and fall back to
// plain_text rather than paint it.
{
  assert(renderHighlightedHTML([], new Set()) === "", "renderHighlightedHTML([]) is empty");
  assert(renderEditableHTML([], new Set()) === "", "renderEditableHTML([]) is empty");
  assert(extractEditableText([]) === "", "extractEditableText([]) is empty");
  assert(
    !isPaintableHtml(renderHighlightedHTML([], new Set())),
    "empty-tree render is correctly classified as not paintable",
  );
}

// --- 16. isPaintableHtml (#568): a marker-only tree (e.g. a lone \q1 with
// no following text) does NOT render to "" — segmentsToHtml fills the empty
// block with a zero-width space so contenteditable has a caret slot,
// producing non-empty-but-invisible markup. That must still count as not
// paintable so read-only paths fall back to plain_text instead of painting
// a text-free pane.
{
  const markerOnly = [{ type: "paragraph", tag: "q1" }];
  const rendered = renderHighlightedHTML(markerOnly, new Set());
  assert(rendered !== "", "marker-only render is non-empty markup (the #568 trap)");
  assert(
    !isPaintableHtml(rendered),
    `marker-only render with no visible text is correctly classified as not paintable, got ${JSON.stringify(rendered)}`,
  );
  assert(isPaintableHtml("<div>&nbsp;</div>") === false, "nbsp-only markup is not paintable");
  assert(isPaintableHtml("<div>hi</div>") === true, "markup with real text is still paintable");
}

// --- 17. overlayFindMarks (#642): the Find overlay must paint match marks
// onto the chip-bearing render, not substitute marker-free plain text for
// it — the editable cell stays contentEditable throughout, so whatever HTML
// lands here is exactly what a keystroke's save capture reads back. A
// marker-free substitute would delete every `\q`/`\p` chip from that
// capture the moment Find is open.
{
  const verseObjects = [
    { type: "paragraph", tag: "q1" },
    { type: "text", text: "For the LORD is good to those who wait." },
  ];
  const chipHtml = renderEditableHTML(verseObjects, new Set());
  const stripped = chipHtml.replace(/<[^>]*>/g, "");
  assert(
    stripped.includes("\\q1"),
    `sanity: the chip render's own textContent carries the \\q1 chip (got ${JSON.stringify(stripped)})`,
  );

  const painted = overlayFindMarks(chipHtml, /good/gi, null);
  const paintedText = painted.replace(/<[^>]*>/g, "");
  assert(
    paintedText.includes("\\q1"),
    `painted HTML's textContent still carries the \\q1 chip (got ${JSON.stringify(paintedText)})`,
  );
  assert(
    paintedText === stripped,
    `painting find marks changes only markup, never the underlying textContent a save capture reads (before=${JSON.stringify(stripped)}, after=${JSON.stringify(paintedText)})`,
  );
  assert(
    painted.includes('<mark class="be-find">good</mark>'),
    `the match is wrapped in a be-find mark (got ${JSON.stringify(painted)})`,
  );
}

// --- 18. overlayFindMarks: activeRange still flags the right occurrence as
// `be-find-active` when the run has no leading markers (the common case —
// verses with markers are documented as a known coordinate-mismatch, since
// activeRange is computed against marker-free plain_text).
{
  const verseObjects = [{ type: "text", text: "good news, very good." }];
  const chipHtml = renderEditableHTML(verseObjects, new Set());
  const painted = overlayFindMarks(chipHtml, /good/gi, { start: 16, end: 20 });
  const activeMarks = (painted.match(/<mark class="be-find be-find-active">good<\/mark>/g) || []).length;
  const plainMarks = (painted.match(/<mark class="be-find">good<\/mark>/g) || []).length;
  assert(activeMarks === 1, `exactly one occurrence is flagged active (got ${activeMarks} in ${JSON.stringify(painted)})`);
  assert(plainMarks === 1, `the other occurrence is flagged non-active (got ${plainMarks} in ${JSON.stringify(painted)})`);
}

// --- 19. overlayFindMarks: a match that would span two text runs (crossing
// a chip's own tag markup) is left undecorated rather than force-split —
// decoration only, and a botched split risks corrupting the markup a save
// capture reads.
{
  const html = '<span class="be-tok" data-tag="p">a</span>bc';
  const painted = overlayFindMarks(html, /ab/, null);
  assert(
    painted.replace(/<[^>]*>/g, "") === "abc",
    `textContent is unchanged when a match is skipped (got ${JSON.stringify(painted)})`,
  );
  assert(
    !painted.includes("<mark"),
    `no mark is inserted when the match would split a chip's markup (got ${JSON.stringify(painted)})`,
  );
}

// --- 20. overlayFindMarks: escaped punctuation round-trips through the
// decode/re-escape untouched (the entity decoder only understands this
// module's own fixed escaping, so a mismatch here would corrupt text).
{
  const verseObjects = [{ type: "text", text: `A & "B" good` }];
  const chipHtml = renderEditableHTML(verseObjects, new Set());
  const painted = overlayFindMarks(chipHtml, /good/, null);
  const strippedBefore = chipHtml.replace(/<[^>]*>/g, "");
  const strippedAfter = painted.replace(/<[^>]*>/g, "");
  assert(
    strippedAfter === strippedBefore,
    `textContent is byte-identical before/after painting (before=${JSON.stringify(strippedBefore)}, after=${JSON.stringify(strippedAfter)})`,
  );
}

// --- 21. overlayFindMarks (#646 review F2): `activeRange` arrives in
// marker-free plain_text coordinates, but the chip render carries the
// literal "\q1 " label — 4 characters that exist in no plain_text. Without
// translating between the two, `be-find-active` lands on the wrong
// occurrence (or, as here, on none at all) in every marker-bearing verse.
{
  const verseObjects = [
    { type: "paragraph", tag: "q1" },
    { type: "text", text: "good news, very good." },
  ];
  const chipHtml = renderEditableHTML(verseObjects, new Set());
  // plain_text for this verse is "good news, very good." — the second "good"
  // sits at 16 there, and at 20 in the chip render.
  const painted = overlayFindMarks(chipHtml, /good/gi, { start: 16, end: 20 });
  const actives = painted.match(/<mark class="be-find be-find-active">good<\/mark>/g) || [];
  assert(actives.length === 1, `exactly one occurrence is flagged active (got ${actives.length} in ${JSON.stringify(painted)})`);
  // The active one must be the SECOND — assert on position, not just count.
  const activeAt = painted.indexOf('<mark class="be-find be-find-active">');
  const plainAt = painted.indexOf('<mark class="be-find">');
  assert(
    plainAt !== -1 && plainAt < activeAt,
    `the ACTIVE mark is the second occurrence, not the first (got ${JSON.stringify(painted)})`,
  );
  assert(
    painted.replace(/<[^>]*>/g, "").includes("\\q1"),
    `the \\q1 chip survives the paint (got ${JSON.stringify(painted.replace(/<[^>]*>/g, ""))})`,
  );
}

// --- 22. overlayFindMarks (#646 review F3): a query that matches inside a
// chip's own literal label ("q" in "\q1") must not paint there. The chip is
// editor chrome, not verse text; the Find overlay counted no such match, so
// decorating one shows a hit the results list does not have.
{
  const verseObjects = [
    { type: "paragraph", tag: "q1" },
    { type: "text", text: "quiet waters" },
  ];
  const chipHtml = renderEditableHTML(verseObjects, new Set());
  const painted = overlayFindMarks(chipHtml, /q/gi, null);
  const marks = painted.match(/<mark class="be-find[^"]*">/g) || [];
  assert(marks.length === 1, `only the verse-text hit is painted, not the chip label (got ${marks.length} in ${JSON.stringify(painted)})`);
  assert(
    painted.includes('<span class="be-tok be-tok-q1" data-tag="q1">\\q1</span>'),
    `the chip label is left byte-for-byte alone (got ${JSON.stringify(painted)})`,
  );
}

// --- 23. overlayFindMarks (#646 review F1): note highlights split the chip
// render into separate text runs, and a find hit crossing a run boundary is
// deliberately skipped (see 19). So a multi-word query spanning a
// note-highlighted word paints NOTHING unless the editable cell renders with
// an empty highlight set while Find is open. This pins both halves: the
// highlighted render drops the phrase, the find-open render keeps it.
{
  const verseObjects = [
    { type: "text", text: "hold " },
    tgt("fast", 1),
    { type: "text", text: " to hope" },
  ];
  const withNoteHl = renderEditableHTML(verseObjects, new Set(["fast|1"]));
  assert(
    withNoteHl.includes('<mark class="be-hl">fast</mark>'),
    `sanity: the note highlight splits the run (got ${JSON.stringify(withNoteHl)})`,
  );
  const paintedOverHl = overlayFindMarks(withNoteHl, /hold fast/gi, null);
  assert(
    !paintedOverHl.includes("be-find"),
    `a phrase crossing a note highlight cannot be painted — which is why the cell must drop note highlights while Find is open (got ${JSON.stringify(paintedOverHl)})`,
  );

  const findOpen = renderEditableHTML(verseObjects, new Set());
  const painted = overlayFindMarks(findOpen, /hold fast/gi, null);
  assert(
    painted.includes('<mark class="be-find">hold fast</mark>'),
    `with no note highlights in the way the phrase paints (got ${JSON.stringify(painted)})`,
  );
}

// --- 24. isPaintableHtml (#646 review F5, #568 trap): a literal zero-width
// space must classify exactly like the `&#8203;` entity it decodes from.
// overlayFindMarks re-escapes the runs it touches, turning entities into
// literal characters — if only the entity form counted as invisible, a
// painted render could be judged "paintable" where its unpainted twin is not,
// and the pane would paint text-free markup.
{
  assert(
    isPaintableHtml('<div class="be-q-1">&#8203;</div>') === false,
    "the entity form of a caret-filler-only render is not paintable",
  );
  assert(
    isPaintableHtml('<div class="be-q-1">​</div>') === false,
    "the literal-character form classifies identically",
  );
  assert(
    isPaintableHtml('<div class="be-q-1">​word</div>') === true,
    "a filler next to real text is still paintable",
  );
}

// --- 25. \d (Psalm superscription): usfm-js 3.5.0 emits a real `\d` as
// `{tag:"d", text}` with NO `type` field (only \s/\s1…\s5 get
// `type:"section"`). The old `type:"section" && tag:"d"` gate in both the
// renderer and the source-word matchers never matched real data, so a
// superscription silently dropped out of render/highlighting entirely —
// while extractEditableText (usfm.ts) still included its text — the classic
// content-drop-on-save signature. Ported from downstream fixes #398/#410.
{
  const psalmTitle = { tag: "d", text: "For the director. A psalm of David." };
  const verseObjects = [psalmTitle, { type: "text", text: " " }, tgt("word", 1)];

  const rendered = renderHighlightedHTML(verseObjects, new Set());
  assert(
    rendered.includes('<span class="be-d">For the director. A psalm of David.</span>'),
    `a real (typeless) \\d node renders inside .be-d instead of being dropped (got ${JSON.stringify(rendered)})`,
  );
  const editable = renderEditableHTML(verseObjects, new Set());
  assert(
    editable.includes("For the director. A psalm of David."),
    `the editable render keeps the superscription text too (got ${JSON.stringify(editable)})`,
  );

  const sourceWithTitle = [{ tag: "d", children: [src("סֶלָה")] }];
  const words = collectSourceWords(sourceWithTitle);
  assert(
    words.length === 1 && words[0].text === "סֶלָה",
    `collectSourceWords descends a real \\d node's children (got ${JSON.stringify(words)})`,
  );
}

// --- 26. \qs (Selah): usfm-js parses `\qs Selah\qs*` — or the production
// ULT shape `\qs \zaln-s ... \w Selah\w* \zaln-e\* \qs*` — as `{type:"quote",
// tag:"qs", ...}`, the SAME shape as a `\q1`/`\q2` poetry LINE marker.
// isInFlowMarker matched \qs too, so before this fix it fell into the
// generic marker branch, which `continue`s WITHOUT ever walking the node's
// children — silently dropping "Selah" from both renders while
// extractEditableText (which already special-cased isCharacterWrapper) kept
// it. Ported from downstream fix #391 (docs/usfm-alignment-audit.md §1).
{
  const verseObjects = [
    tgt("Praise", 1),
    { type: "text", text: " " },
    { type: "quote", tag: "qs", endTag: "qs*", children: [{ type: "text", text: "Selah" }] },
  ];
  const rendered = renderHighlightedHTML(verseObjects, new Set());
  assert(
    rendered.includes('<span class="be-qs">Selah</span>'),
    `\\qs content renders inline inside .be-qs instead of opening an empty paragraph segment (got ${JSON.stringify(rendered)})`,
  );
  const editable = renderEditableHTML(verseObjects, new Set());
  assert(editable.includes("Selah"), `the editable render keeps "Selah" too (got ${JSON.stringify(editable)})`);
  assert(
    extractEditableText({ verseObjects }).includes("Selah"),
    "sanity: the edit baseline already included Selah before this fix (usfm.ts)",
  );

  const sourceSelah = [{ type: "quote", tag: "qs", endTag: "qs*", children: [src("סֶלָה")] }];
  const words = collectSourceWords(sourceSelah);
  assert(
    words.length === 1 && words[0].text === "סֶלָה",
    `collectSourceWords descends a \\qs wrapper's children (got ${JSON.stringify(words)})`,
  );
}

// --- 27. \b / \ts\* trailing-space parity: extractEditableText emits a
// trailing space after these markers ("\\b ", "\\ts\\* ") but the editable
// chip renderer omitted it — one space short of the baseline, which can fire
// a phantom PATCH with no real content change. Ported from downstream #400.
{
  const verseObjects = [tgt("before", 1), { type: "paragraph", tag: "b" }, tgt("after", 1)];
  const editable = renderEditableHTML(verseObjects, new Set());
  const baseline = extractEditableText({ verseObjects });
  assert(baseline.includes("\\b "), `sanity: the baseline has a trailing space after \\b (got ${JSON.stringify(baseline)})`);
  assert(
    editable.includes('be-tok-b" data-tag="b">\\b</span> '),
    `the \\b chip carries the same trailing space as the baseline (got ${JSON.stringify(editable)})`,
  );
}
{
  const verseObjects = [tgt("before", 1), { tag: "ts\\*" }, tgt("after", 1)];
  const editable = renderEditableHTML(verseObjects, new Set());
  const baseline = extractEditableText({ verseObjects });
  assert(baseline.includes("\\ts\\* "), `sanity: the baseline has a trailing space after \\ts\\* (got ${JSON.stringify(baseline)})`);
  assert(
    editable.includes("\\ts\\*</span> "),
    `the \\ts\\* chip carries the same trailing space as the baseline (got ${JSON.stringify(editable)})`,
  );
}

// --- 28. Spanning TN quote ("A & B"): per-group match lights only groups
// present in THIS verse. Singleton typos stay dark (partialGroups off).
{
  const v11 = [src("שַׁאֲנַ֣ן"), src("מוֹאָ֔ב"), src("מִנְּעוּרָ֑יו")];
  const v12 = [src("לָכֵ֛ן"), src("הִנֵּֽה"), src("יָמִ֥ים")];
  const spanQuote = "שַׁאֲנַ֣ן מוֹאָ֔ב מִנְּעוּרָ֑יו & לָכֵ֛ן הִנֵּֽה יָמִ֥ים";
  const pasteQuote = "שַׁאֲנַ֣ן מוֹאָ֔ב מִנְּעוּרָ֑יו\nלָכֵ֛ן הִנֵּֽה יָמִ֥ים";

  const lit11 = [...findSourceHighlights(v11, spanQuote, 1, true)].map((x) => x.split("|")[0]);
  const lit12 = [...findSourceHighlights(v12, spanQuote, 1, true)].map((x) => x.split("|")[0]);
  assert(
    lit11.length === 3 && lit11.includes("שַׁאֲנַ֣ן") && !lit11.includes("לָכֵ֛ן"),
    `v11 lights its group only (got ${JSON.stringify(lit11)})`,
  );
  assert(
    lit12.length === 3 && lit12.includes("לָכֵ֛ן") && !lit12.includes("מוֹאָ֔ב"),
    `v12 lights its group only (got ${JSON.stringify(lit12)})`,
  );

  const paste12 = [...findSourceHighlights(v12, pasteQuote, 1, true)].map((x) => x.split("|")[0]);
  assert(
    paste12.length === 3 && paste12.includes("יָמִ֥ים"),
    `newline-separated paste lights v12 group (got ${JSON.stringify(paste12)})`,
  );

  const typo = "שַׁאֲנַ֣ן מוֹאָ֔ב ZZZ מִנְּעוּרָ֑יו";
  assert(
    findSourceHighlights(v11, typo, 1, false).size === 0,
    "singleton typo with partialGroups off stays dark",
  );
  const soft = [...findSourceHighlights(v11, typo, 1, true)].map((x) => x.split("|")[0]);
  assert(
    soft.length === 0,
    `partialGroups still requires full groups (typo group must not soft-match; got ${JSON.stringify(soft)})`,
  );

  // occurrence -1 = every match of groups present in this verse (ULT/UST
  // OL-join uses surfaceOccurrence, so repeats must all be selected).
  const v11Repeat = [
    src("שַׁאֲנַ֣ן"),
    src("מוֹאָ֔ב"),
    src("מִנְּעוּרָ֑יו"),
    src("שַׁאֲנַ֣ן"),
    src("מוֹאָ֔ב"),
    src("מִנְּעוּרָ֑יו"),
  ];
  const v11Target = [
    zaln("שַׁאֲנַ֣ן", 1, 2, [tgt("quiet1")]),
    zaln("מוֹאָ֔ב", 1, 2, [tgt("Moab1")]),
    zaln("מִנְּעוּרָ֑יו", 1, 2, [tgt("youth1")]),
    zaln("שַׁאֲנַ֣ן", 2, 2, [tgt("quiet2")]),
    zaln("מוֹאָ֔ב", 2, 2, [tgt("Moab2")]),
    zaln("מִנְּעוּרָ֑יו", 2, 2, [tgt("youth2")]),
  ];
  const lit1 = [...findTargetHighlights(v11Target, spanQuote, 1, v11Repeat, true)].map(
    (x) => x.split("|")[0],
  );
  const litAll = [...findTargetHighlights(v11Target, spanQuote, -1, v11Repeat, true)].map(
    (x) => x.split("|")[0],
  );
  assert(
    lit1.length === 3 && lit1.includes("quiet1") && !lit1.includes("quiet2"),
    `occurrence 1 lights only the first first-group match (got ${JSON.stringify(lit1)})`,
  );
  assert(
    litAll.length === 6 && litAll.includes("quiet1") && litAll.includes("quiet2"),
    `occurrence -1 lights every first-group match (got ${JSON.stringify(litAll)})`,
  );
}

// --- x-ref inside a bridged target verse (#1414) ----------------------------
// 2CH UST 9:10-12 (real Door43 data) counts each Hebrew word per SOURCE verse
// and names that verse in x-ref: אֶת 1/1 x-ref 9:11 (twice, a split gloss) and
// אֶת 1/1 x-ref 9:12. A note on one verse's אֶת joins against that verse's UHB
// alone (rowHighlightsFor), so without x-ref every אֶת milestone keys as
// אֶת|1 and the note lights the English of both verses.
{
  console.log("\n[x-ref] 2CH 9:10-12: a note lights only its own verse's English");
  const here = dirname(fileURLToPath(import.meta.url));
  const samples = resolve(here, "../../../docs/samples");
  const ust = usfm.toJSON(readFileSync(resolve(samples, "en_ust_14-2CH-9_10-12.usfm"), "utf8"));
  const uhb = usfm.toJSON(readFileSync(resolve(samples, "hbo_uhb_14-2CH-9_10-12.usfm"), "utf8"));
  const sourceByVerse = {};
  for (const v of [10, 11, 12]) {
    sourceByVerse[v] = { chapter: 9, verse: v, verse_end: null, content: { verseObjects: uhb.chapters["9"][String(v)].verseObjects } };
  }
  const ustVo = ust.chapters["9"]["10-12"].verseObjects;
  const target = { chapter: 9, verse: 10, verse_end: 12, content: { verseObjects: ustVo } };
  const words = (set) => [...set].map((key) => key.split("|")[0]).sort();
  const v12 = ["Jerusalem", "in", "many", "things"];
  const v11 = ["it", "that", "wood"];

  const lit12 = words(rowHighlightsFor("UST", target, "אֶת", 1, sourceByVerse, 12));
  assert(JSON.stringify(lit12) === JSON.stringify(v12), `note on 9:12 אֶת lights only 9:12's English (got ${JSON.stringify(lit12)})`);
  const lit11 = words(rowHighlightsFor("UST", target, "אֶת", 1, sourceByVerse, 11));
  assert(JSON.stringify(lit11) === JSON.stringify(v11), `note on 9:11 אֶת lights both 9:11 split-gloss spans and nothing from 9:12 (got ${JSON.stringify(lit11)})`);

  // A note of unknown verse joins the start verse unscoped, as before: אֶת is
  // not in 9:10, so it still lights through the GL-only fallback.
  const litNull = words(rowHighlightsFor("UST", target, "אֶת", 1, sourceByVerse, null));
  assert(
    JSON.stringify(litNull) === JSON.stringify(["Jerusalem", "in", "it", "many", "that", "things", "wood"]),
    `a note with no verse is not scoped (got ${JSON.stringify(litNull)})`,
  );

  // Word-gloss preview / TN Quick join a later-verse note on its own verse too.
  const gloss12 = extractTargetSelectionText(ustVo, "אֶת", 1, sourceByVerse[12].content.verseObjects, { sourceRef: "9:12" });
  assert(gloss12 === "many things in Jerusalem", `selection text for 9:12 אֶת is 9:12's English only (got ${JSON.stringify(gloss12)})`);

  // Quote picker: each verse block maps an English chip to its own verse's אֶת.
  const etKey = tokenKey("אֶת", 1);
  const etWords = (sourceRef, v) =>
    collectTargetTokens(ustVo, sourceByVerse[v].content.verseObjects, sourceRef)
      .filter((t) => t.sources.some((s) => s.key === etKey))
      .map((t) => t.text)
      .sort();
  const p12 = etWords("9:12", 12);
  const p11 = etWords("9:11", 11);
  assert(JSON.stringify(p12) === JSON.stringify(v12), `picker v12 block: אֶת chips are 9:12's English (got ${JSON.stringify(p12)})`);
  assert(JSON.stringify(p11) === JSON.stringify(v11), `picker v11 block: אֶת chips are 9:11's English (got ${JSON.stringify(p11)})`);
}

// Milestones WITHOUT x-ref keep the whole-bridge behaviour: the same verse with
// every x-ref stripped lights what it did before #1414.
{
  console.log("\n[x-ref] a bridge without x-ref is unchanged");
  const here = dirname(fileURLToPath(import.meta.url));
  const samples = resolve(here, "../../../docs/samples");
  const raw = readFileSync(resolve(samples, "en_ust_14-2CH-9_10-12.usfm"), "utf8").replace(/ x-ref="[^"]*"/g, "");
  const ust = usfm.toJSON(raw);
  const uhb = usfm.toJSON(readFileSync(resolve(samples, "hbo_uhb_14-2CH-9_10-12.usfm"), "utf8"));
  const sourceByVerse = {};
  for (const v of [10, 11, 12]) {
    sourceByVerse[v] = { chapter: 9, verse: v, verse_end: null, content: { verseObjects: uhb.chapters["9"][String(v)].verseObjects } };
  }
  const target = { chapter: 9, verse: 10, verse_end: 12, content: { verseObjects: ust.chapters["9"]["10-12"].verseObjects } };
  const lit = [...rowHighlightsFor("UST", target, "אֶת", 1, sourceByVerse, 12)].map((key) => key.split("|")[0]).sort();
  assert(
    JSON.stringify(lit) === JSON.stringify(["Jerusalem", "in", "it", "many", "that", "things", "wood"]),
    `without x-ref every אֶת 1/1 still lights (got ${JSON.stringify(lit)})`,
  );
  // English → Hebrew lookup ignores sourceRef when no milestone carries x-ref.
  const ks = findSourceForTargetText(ust.chapters["9"]["10-12"].verseObjects, "King Solomon", "9:11");
  assert(nfc(ks) === nfc("וְ⁠הַ⁠מֶּ֨לֶךְ שְׁלֹמֹ֜ה"), `without x-ref the first "King Solomon" (9:12's) still wins (got ${JSON.stringify(ks)})`);
}

// English → Hebrew (TN Quick's English input, #1426): in a bridged row with
// x-ref, "King Solomon" is 9:12's first in document order, then 9:10's and
// 9:11's. Scoped to 9:11, only 9:11's English can match; the words of the
// other verses still break a run rather than joining across them.
{
  console.log("\n[x-ref] findSourceForTargetText stays in the named verse (#1426)");
  const here = dirname(fileURLToPath(import.meta.url));
  const samples = resolve(here, "../../../docs/samples");
  const ustVo = usfm.toJSON(readFileSync(resolve(samples, "en_ust_14-2CH-9_10-12.usfm"), "utf8")).chapters["9"]["10-12"].verseObjects;
  const unscoped = findSourceForTargetText(ustVo, "King Solomon");
  assert(nfc(unscoped) === nfc("וְ⁠הַ⁠מֶּ֨לֶךְ שְׁלֹמֹ֜ה"), `unscoped: first match (9:12) as before (got ${JSON.stringify(unscoped)})`);
  const s11 = findSourceForTargetText(ustVo, "King Solomon", "9:11");
  assert(nfc(s11) === nfc("הַ֠⁠מֶּלֶךְ"), `scoped to 9:11: 9:11's הַמֶּלֶךְ (got ${JSON.stringify(s11)})`);
  const s10 = findSourceForTargetText(ustVo, "King Solomon", "9:10");
  assert(nfc(s10) === nfc("שְׁלֹמֹ֔ה"), `scoped to 9:10: only "Solomon" there aligns as King Solomon (got ${JSON.stringify(s10)})`);
  const none = findSourceForTargetText(ustVo, "many things", "9:11");
  assert(none === "", `9:12's English finds nothing when scoped to 9:11 (got ${JSON.stringify(none)})`);
}

// Paseq (׀) and sof pasuq (׃) in a quote are punctuation, not words (#1559).
// UHB carries them as plain text nodes, so a quote that keeps one used to fail
// the exact source match and fall back to occurrence-1-only lookup: 1CH 28:1's
// whole-verse note lit only the FIRST שָׂרֵי and left the second one dark.
{
  console.log("\n[paseq] ׀ and ׃ in a quote are separators (#1559)");
  const source = [
    src("שָׂרֵ֣י"),
    src("יִשְׂרָאֵ֡ל"),
    src("שָׂרֵ֣י"),
    src("רְכוּשׁ"),
    { type: "text", text: " ׀ " },
    src("לַ⁠מֶּ֨לֶךְ"),
    { type: "text", text: "׃" },
  ];
  const target = [
    zaln("שָׂרֵ֣י", 1, 2, [tgt("leaders")]),
    zaln("יִשְׂרָאֵ֡ל", 1, 1, [tgt("Israel")]),
    zaln("שָׂרֵ֣י", 2, 2, [tgt("officers")]),
    zaln("רְכוּשׁ", 1, 1, [tgt("property")]),
    zaln("לַ⁠מֶּ֨לֶךְ", 1, 1, [tgt("king")]),
  ];
  const want = JSON.stringify(["Israel", "king", "leaders", "officers", "property"]);
  const quote = "שָׂרֵ֣י יִשְׂרָאֵ֡ל שָׂרֵ֣י רְכוּשׁ ׀ לַ⁠מֶּ֨לֶךְ׃";
  const got = lit(target, quote, 1, source);
  assert(JSON.stringify(got) === want, `quote with ׀ and ׃ lights every aligned word, got ${JSON.stringify(got)}`);
  const sel = selectionFromQuote(source, quote, 1);
  assert(sel.size === 5, `selectionFromQuote resolves all 5 source words, got ${sel.size}`);
}

if (failed) {
  console.error(`\n${failed} test(s) failed`);
  process.exit(1);
}
console.log("\nAll highlight tests passed.");
