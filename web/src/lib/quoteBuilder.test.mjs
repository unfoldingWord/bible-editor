// Tests for quoteBuilder.ts — the quote-picker token walk and the
// selection <-> quote round trip.
// Run from web/:
//   node --experimental-strip-types --no-warnings src/lib/quoteBuilder.test.mjs
//
// Not a test framework; failures exit non-zero. Mirrors src/lib/replace.test.mjs.

import {
  collectTargetTokens,
  buildQuoteFromSelection,
  buildQuoteFromSegments,
  selectionFromQuote,
  selectionFromSegments,
  tokenKey,
  verseScopedKey,
  sourceQuoteForTargetText,
  sourceQuoteForBridgedTarget,
} from "./quoteBuilder.ts";
import { matchNorm } from "./highlight.ts";
import { resolveTnQuote } from "../../../api/src/lint.ts";
import { nfc } from "./hebrew.ts";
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

const w = (text, occ = "1", occs = "1") => ({ text, tag: "w", type: "word", occurrence: occ, occurrences: occs });
const t = (text) => ({ type: "text", text });
const zaln = (content, children) => ({
  tag: "zaln", type: "milestone", content, occurrence: "1", occurrences: "1", children, endTag: "zaln-e\\*",
});
// Real ULT/UST shape (HAB 3:3/3:9/3:13): `\qs Selah\zaln-s ...\*\w Selah\w*\zaln-e\*\qs*`
// parses to a `type:"quote"` wrapper (`isCharacterWrapper` in usfm.ts) whose
// children hold the aligned \zaln milestone. Mirrors replace.test.mjs's `qsWrap`.
const qsWrap = (selahContent, children) => ({
  tag: "qs", type: "quote", nextChar: "\n", endTag: "qs*",
  children: [zaln(selahContent, children), t("\n")],
});
const sourceWord = (text) => ({ type: "word", tag: "w", text });

// ─── Case: qs -> zaln -> w is not silently skipped ────────────────────────
// Bug (#673): collectTargetTokens' walk only recognized "milestone"/"zaln"
// and "word"/"w" node types (plus the \d section special-case). A \qs
// wrapper is type:"quote", tag:"qs" — none of those branches matched, so the
// walk fell through and never descended into it, dropping the milestone AND
// the word beneath it entirely. A translator could see Selah highlighted
// (highlight.ts's matcher already descends \qs) but the picker offered no
// token to select it with.
{
  console.log("\n[qs descent] Selah nested in a \\qs wrapper is collected");
  const verseObjects = [
    zaln("Praise", [w("Praise")]),
    t(" "),
    qsWrap("Selah", [w("Selah")]),
  ];
  const sourceVerseObjects = [sourceWord("Praise"), sourceWord("Selah")];

  const tokens = collectTargetTokens(verseObjects, sourceVerseObjects);
  const texts = tokens.map((tk) => tk.text);
  assert(texts.includes("Praise"), `outer (non-qs) word still collected (got ${JSON.stringify(texts)})`);

  const selah = tokens.find((tk) => tk.text === "Selah");
  assert(!!selah, `Selah nested inside \\qs is collected (got ${JSON.stringify(texts)})`);
  assert(
    !!selah && selah.sources.length === 1 && selah.sources[0].key === tokenKey("Selah", 1),
    `Selah's source ancestor is the \\zaln milestone inside \\qs (got ${JSON.stringify(selah?.sources)})`,
  );
}

// ─── Case: unaligned same-line \qs (no children) is still a no-op ────────
// `\qs Selah\qs*` with the text parked on the node itself (no \zaln/\w
// children) has nothing to descend into — must not throw, must contribute
// no phantom token.
{
  console.log("\n[qs descent] unaligned same-line \\qs (no children) is a no-op, not a crash");
  const verseObjects = [zaln("Praise", [w("Praise")]), { tag: "qs", type: "quote", text: "Selah", endTag: "qs*" }];
  const tokens = collectTargetTokens(verseObjects, [sourceWord("Praise")]);
  assert(tokens.length === 1 && tokens[0].text === "Praise", `no phantom token from the childless \\qs (got ${JSON.stringify(tokens)})`);
}

// ─── Case: picker selection of the qs-nested word round-trips through
// buildQuoteFromSelection to the same quote/occurrence the source side sees ─
// Ties collectTargetTokens' picker-side key to the source-side (UHB/UGNT)
// selection path used to actually build the saved quote.
{
  console.log("\n[qs descent] selecting the qs-nested source key builds the right quote");
  const verseObjects = [zaln("Praise", [w("Praise")]), t(" "), qsWrap("Selah", [w("Selah")])];
  const sourceVerseObjects = [sourceWord("Praise"), sourceWord("Selah")];

  const tokens = collectTargetTokens(verseObjects, sourceVerseObjects);
  const selah = tokens.find((tk) => tk.text === "Selah");
  const selectedKeys = new Set(selah.sources.map((s) => s.key));

  const built = buildQuoteFromSelection(sourceVerseObjects, selectedKeys);
  assert(!!built && built.quote === "Selah" && built.occurrence === 1, `built quote from qs-nested selection (got ${JSON.stringify(built)})`);

  // And the reverse: a stored quote/occurrence for the qs-nested word
  // pre-seeds the same key the picker exposes on that token.
  const preseeded = selectionFromQuote(sourceVerseObjects, "Selah", 1);
  assert(
    preseeded.size === 1 && preseeded.has(selah.sources[0].key),
    `selectionFromQuote pre-seeds the qs-nested word's key (got ${JSON.stringify([...preseeded])})`,
  );
}

// ─── Multi-verse: pick Hebrew from two verses of a bridged TN ref ─────────
{
  console.log("\n[multi-verse] buildQuoteFromSegments joins per-verse sub-quotes with &");
  const v11 = [sourceWord("Alpha"), t(" "), sourceWord("Beta")];
  const v12 = [sourceWord("Gamma"), t(" "), sourceWord("Delta")];
  const segments = [
    { verse: 11, uhb: v11, ult: null, ust: null },
    { verse: 12, uhb: v12, ult: null, ust: null },
  ];
  const selected = new Set([
    verseScopedKey(11, tokenKey("Alpha", 1)),
    verseScopedKey(11, tokenKey("Beta", 1)),
    verseScopedKey(12, tokenKey("Delta", 1)),
  ]);
  const built = buildQuoteFromSegments(segments, selected);
  assert(!!built, "multi-verse build returns a quote");
  assert(
    built.quote === "Alpha Beta & Delta",
    `joined quote is "Alpha Beta & Delta" (got ${JSON.stringify(built?.quote)})`,
  );
  assert(built.occurrence === 1, `occurrence from first contributing verse (got ${built?.occurrence})`);
}

{
  console.log("\n[multi-verse] verse-scoped keys keep same-surface|occ from colliding");
  const v11 = [sourceWord("Same")];
  const v12 = [sourceWord("Same")];
  const segments = [
    { verse: 11, uhb: v11, ult: null, ust: null },
    { verse: 12, uhb: v12, ult: null, ust: null },
  ];
  const selected = new Set([verseScopedKey(12, tokenKey("Same", 1))]);
  const built = buildQuoteFromSegments(segments, selected);
  assert(
    !!built && built.quote === "Same",
    `only the scoped verse contributes (got ${JSON.stringify(built)})`,
  );
}

{
  console.log("\n[multi-verse] selectionFromSegments pre-seeds across verses");
  const v11 = [sourceWord("Alpha"), t(" "), sourceWord("Beta")];
  const v12 = [sourceWord("Gamma"), t(" "), sourceWord("Delta")];
  const segments = [
    { verse: 11, uhb: v11, ult: null, ust: null },
    { verse: 12, uhb: v12, ult: null, ust: null },
  ];
  const seeded = selectionFromSegments(segments, "Alpha Beta & Delta", 1);
  assert(
    seeded.has(verseScopedKey(11, tokenKey("Alpha", 1))) &&
      seeded.has(verseScopedKey(11, tokenKey("Beta", 1))) &&
      seeded.has(verseScopedKey(12, tokenKey("Delta", 1))),
    `pre-seed covers both verses (got ${JSON.stringify([...seeded])})`,
  );
  assert(!seeded.has(verseScopedKey(12, tokenKey("Gamma", 1))), "unselected Gamma stays off");
}

{
  console.log("\n[multi-verse] single-segment path is unchanged");
  const v5 = [sourceWord("Only")];
  const segments = [{ verse: 5, uhb: v5, ult: null, ust: null }];
  const selected = new Set([verseScopedKey(5, tokenKey("Only", 1))]);
  const built = buildQuoteFromSegments(segments, selected);
  assert(!!built && built.quote === "Only" && built.occurrence === 1, `singleton via segments (got ${JSON.stringify(built)})`);
  const seeded = selectionFromSegments(segments, "Only", 1);
  assert(seeded.has(verseScopedKey(5, tokenKey("Only", 1))), "singleton pre-seed scopes the key");
}

// Translate button: ULT English → Hebrew quote in SOURCE order. The old
// lookup (findSourceForTargetText) emitted the Hebrew in ENGLISH order, so
// "Yahweh was angry" became יְהוָה קָצַף and the lint flagged "Quote words are
// not in source order"; it also dropped a repeated word's second occurrence
// (ZEC 1:1's second בֶּן). Real ZEC fixtures, checked with the lint's own rule.
{
  console.log("\n[translate] English quote → source-ordered Hebrew");
  const samples = resolve(dirname(fileURLToPath(import.meta.url)), "../../../docs/samples");
  const ult = usfm.toJSON(readFileSync(resolve(samples, "en_ult_38-ZEC.usfm"), "utf8")).chapters;
  const uhb = usfm.toJSON(readFileSync(resolve(samples, "hbo_uhb_38-ZEC.usfm"), "utf8")).chapters;
  const words = (vo) => {
    const out = [];
    const walk = (ns) => { for (const n of ns ?? []) { if (n.type === "word" && n.tag === "w") out.push(n.text); walk(n.children); } };
    walk(vo);
    return out;
  };
  const cases = [
    ["1", "2", "Yahweh was angry", "קָצַ֧ף יְהוָ֛ה"],
    ["1", "1", "of Berechiah son of Iddo the", "בֶּן־בֶּ֣רֶכְיָ֔ה בֶּן־עִדּ֥וֹ הַ⁠נָּבִ֖יא"],
  ];
  for (const [c, v, english, want] of cases) {
    const got = sourceQuoteForTargetText(ult[c][v].verseObjects, english, uhb[c][v].verseObjects)?.quote ?? "";
    assert(nfc(got) === nfc(want), `ZEC ${c}:${v} "${english}" → ${want} (got ${JSON.stringify(got)})`);
    const verdict = resolveTnQuote(got, words(uhb[c][v].verseObjects));
    assert(verdict.ok, `ZEC ${c}:${v} result passes the quote lint (${verdict.detail ?? "ok"})`);
  }
  assert(
    sourceQuoteForTargetText(ult["1"]["2"].verseObjects, "Yahweh was angry", undefined) === null,
    "no source verse → null, so the caller falls back",
  );

  // Occurrence (#1475): ZEC 11:3 holds ק֚וֹל twice. "The voice" is aligned to
  // the second one, so the quote must carry occurrence 2 — the translate button
  // used to keep the row's old occurrence (usually 1) and point at the first.
  const voice = sourceQuoteForTargetText(ult["11"]["3"].verseObjects, "The voice", uhb["11"]["3"].verseObjects);
  assert(
    nfc(voice?.quote ?? "") === nfc("ק֚וֹל") && voice?.occurrence === 2,
    `ZEC 11:3 "The voice" → ק֚וֹל occurrence 2 (got ${JSON.stringify(voice)})`,
  );
  const angry = sourceQuoteForTargetText(ult["1"]["2"].verseObjects, "Yahweh was angry", uhb["1"]["2"].verseObjects);
  assert(angry?.occurrence === 1, `ZEC 1:2 single instance → occurrence 1 (got ${JSON.stringify(angry)})`);

  // Bridged row with x-ref (#1426): scoped to one verse, only that verse's
  // English matches, and another verse's words still break a run.
  const ust = usfm.toJSON(readFileSync(resolve(samples, "en_ust_14-2CH-9_10-12.usfm"), "utf8")).chapters["9"]["10-12"].verseObjects;
  const uhb2ch = usfm.toJSON(readFileSync(resolve(samples, "hbo_uhb_14-2CH-9_10-12.usfm"), "utf8")).chapters["9"];
  const s11 = sourceQuoteForTargetText(ust, "King Solomon", uhb2ch["11"].verseObjects, "9:11")?.quote ?? "";
  assert(nfc(s11) === nfc("הַ֠⁠מֶּלֶךְ"), `x-ref 9:11: 9:11's הַמֶּלֶךְ (got ${JSON.stringify(s11)})`);
  const none = sourceQuoteForTargetText(ust, "many things", uhb2ch["11"].verseObjects, "9:11");
  assert(none === null, `x-ref 9:11: 9:12's English finds nothing (got ${JSON.stringify(none)})`);
}

// Translate button on a bridged ULT row (#1477): each English word is built
// against its own source verse, so a note covering the whole bridge (or a
// bridge without x-ref) still gets a source-ordered quote. Both אֶת in the
// span (9:11, 9:12) are 1/1 per verse, which a joined source would confuse.
{
  console.log("\n[translate] bridged rows: per-verse source quotes");
  const samples = resolve(dirname(fileURLToPath(import.meta.url)), "../../../docs/samples");
  const uhb = usfm.toJSON(readFileSync(resolve(samples, "hbo_uhb_14-2CH-9_10-12.usfm"), "utf8")).chapters["9"];
  const ultText = readFileSync(resolve(samples, "en_ult_14-2CH-9_10-12.usfm"), "utf8");
  const ultVerses = () => usfm.toJSON(ultText).chapters["9"];
  const span = [10, 11, 12];
  const sources = span.map((v) => ({ verse: v, ref: `9:${v}`, uhb: uhb[String(v)].verseObjects }));
  const all = [10, 11, 12];
  const words = (vo) => {
    const out = [];
    const walk = (ns) => { for (const n of ns ?? []) { if (n.type === "word" && n.tag === "w") out.push(n.text); walk(n.children); } };
    walk(vo);
    return out;
  };
  const eachMilestone = (nodes, fn) => {
    for (const n of nodes ?? []) {
      if (n.type === "milestone" && n.tag === "zaln") fn(n);
      eachMilestone(n.children, fn);
    }
  };
  // The en_ult sample is three ordinary verses; join them into a 10-12 row
  // the way each kind of bridge numbers its milestones.
  const xrefBridge = () => {
    const vs = ultVerses();
    return span.flatMap((v) => {
      const vo = vs[String(v)].verseObjects;
      eachMilestone(vo, (m) => { m.ref = `9:${v}`; });
      return vo;
    });
  };
  // Older bridges: no x-ref, occurrences counted across the whole span.
  const spanBridge = () => {
    const vs = ultVerses();
    const perVerse = span.map((v) => {
      const m = new Map();
      for (const w of words(uhb[String(v)].verseObjects)) m.set(matchNorm(w), (m.get(matchNorm(w)) ?? 0) + 1);
      return m;
    });
    const total = (k) => perVerse.reduce((n, m) => n + (m.get(k) ?? 0), 0);
    return span.flatMap((v, i) => {
      const vo = vs[String(v)].verseObjects;
      eachMilestone(vo, (m) => {
        const k = matchNorm(m.content);
        const before = perVerse.slice(0, i).reduce((n, pm) => n + (pm.get(k) ?? 0), 0);
        m.occurrence = String(before + (parseInt(m.occurrence, 10) || 1));
        m.occurrences = String(total(k) || 1);
      });
      return vo;
    });
  };
  // Numbered per verse with no x-ref: which אֶת a milestone means is unknowable.
  const plainBridge = () => {
    const vs = ultVerses();
    return span.flatMap((v) => vs[String(v)].verseObjects);
  };
  // What the single-verse path builds on the unbridged sample: the oracle.
  const single = (v, english) =>
    sourceQuoteForTargetText(ultVerses()[String(v)].verseObjects, english, uhb[String(v)].verseObjects)?.quote ?? "";
  const spanWords = span.flatMap((v) => words(uhb[String(v)].verseObjects));

  const q12 = "gave to the Queen of Sheba all of her desire";
  const want12 = single(12, q12);
  assert(want12.includes("אֶת"), `9:12 oracle includes its אֶת (got ${JSON.stringify(want12)})`);
  for (const [label, row] of [["x-ref", xrefBridge()], ["span-numbered", spanBridge()]]) {
    const got = sourceQuoteForBridgedTarget(row, q12, sources, all)?.quote ?? "";
    assert(nfc(got) === nfc(want12), `${label} bridge, unscoped: 9:12's English → 9:12's Hebrew (got ${JSON.stringify(got)})`);
    const verdict = resolveTnQuote(got, words(uhb["12"].verseObjects));
    assert(verdict.ok, `${label} bridge: result passes the quote lint on 9:12 (${verdict.detail ?? "ok"})`);
    const scoped = sourceQuoteForBridgedTarget(row, "her desire", sources, [11]);
    assert(scoped === null, `${label} bridge scoped to 9:11: 9:12's English finds nothing (got ${JSON.stringify(scoped)})`);
    const own = sourceQuoteForBridgedTarget(row, q12, sources, [12])?.quote ?? "";
    assert(nfc(own) === nfc(want12), `${label} bridge scoped to 9:12: same quote (got ${JSON.stringify(own)})`);

    // A run crossing the verse boundary: one sub-quote per verse, " & ".
    const cross = "in the land of Judah And King Solomon gave";
    const wantCross = `${single(11, "in the land of Judah")} & ${single(12, "And King Solomon gave")}`;
    const gotCross = sourceQuoteForBridgedTarget(row, cross, sources, all)?.quote ?? "";
    assert(nfc(gotCross) === nfc(wantCross), `${label} bridge: 9:11-12 run → per-verse sub-quotes (got ${JSON.stringify(gotCross)})`);
    const crossVerdict = resolveTnQuote(gotCross, spanWords);
    assert(crossVerdict.ok, `${label} bridge: cross-verse quote passes the lint on 9:10-12 (${crossVerdict.detail ?? "ok"})`);
  }
  const ambiguous = sourceQuoteForBridgedTarget(plainBridge(), q12, sources, all);
  assert(ambiguous === null, `per-verse bridge without x-ref: אֶת is ambiguous → null (got ${JSON.stringify(ambiguous)})`);
  // Shell then tries the own-verse build for a single-verse note (#1478's path).
  const ownVerse = sourceQuoteForTargetText(plainBridge(), q12, uhb["12"].verseObjects, "9:12")?.quote ?? "";
  assert(nfc(ownVerse) === nfc(want12), `per-verse bridge, note on 9:12: own-verse fallback still builds it (got ${JSON.stringify(ownVerse)})`);
  const missing = sourceQuoteForBridgedTarget(xrefBridge(), q12, [sources[0], { ...sources[1], uhb: undefined }, sources[2]], all);
  assert(missing === null, `a source verse of the span missing → null (got ${JSON.stringify(missing)})`);

  // Real tCore bridge (#1401): "many things" is אֶת כָּל x-ref 9:12. Unscoped
  // it must land on 9:12's אֶת, same as the scoped single-verse lookup.
  const ust = usfm.toJSON(readFileSync(resolve(samples, "en_ust_14-2CH-9_10-12.usfm"), "utf8")).chapters["9"]["10-12"].verseObjects;
  const ustScoped = sourceQuoteForTargetText(ust, "many things", uhb["12"].verseObjects, "9:12")?.quote ?? "";
  const ustAll = sourceQuoteForBridgedTarget(ust, "many things", sources, all)?.quote ?? "";
  assert(nfc(ustAll) === nfc("אֶת־כָּל"), `UST bridge, unscoped: "many things" → 9:12's אֶת־כָּל (got ${JSON.stringify(ustAll)})`);
  assert(nfc(ustAll) === nfc(ustScoped), `UST bridge: unscoped matches the scoped 9:12 lookup (${JSON.stringify(ustScoped)})`);

  // The occurrence it saves is the quote picker's (#1483): per source verse,
  // from the first verse the quote draws on (buildQuoteFromSegments).
  console.log("\n[translate] bridged rows: occurrence matches the quote picker (#1483)");
  const segments = (src) => span.map((v) => ({ verse: v, uhb: src[String(v)].verseObjects, ult: null, ust: null }));
  const want12Occ = sourceQuoteForTargetText(ultVerses()["12"].verseObjects, q12, uhb["12"].verseObjects)?.occurrence;
  assert(want12Occ === 1, `9:12 oracle occurrence is 1 (got ${want12Occ})`);
  // 9:12's "what" is אֲשֶׁר, the span's second (9:10's "who" is the first).
  // Per verse it is 9:12's first, so the occurrence is 1, not the span's 2.
  const asher = matchNorm("אֲשֶׁר");
  assert(spanWords.filter((w) => matchNorm(w) === asher).length === 2, `the span holds אֲשֶׁר twice`);
  assert(words(uhb["10"].verseObjects).some((w) => matchNorm(w) === asher), `9:10 holds the first אֲשֶׁר`);
  for (const [label, row] of [["x-ref", xrefBridge()], ["span-numbered", spanBridge()]]) {
    const got = sourceQuoteForBridgedTarget(row, q12, sources, all);
    assert(got?.occurrence === want12Occ, `${label} bridge: 9:12's quote carries 9:12's own occurrence ${want12Occ} (got ${JSON.stringify(got)})`);
    const what = sourceQuoteForBridgedTarget(row, "what", sources, all);
    assert(
      matchNorm(what?.quote ?? "") === asher && what?.occurrence === 1,
      `${label} bridge: "what" → 9:12's אֲשֶׁר, occurrence 1 in 9:12, not the span's 2 (got ${JSON.stringify(what)})`,
    );
  }

  // A word the verse holds twice, English matching only its second copy. The
  // sample has no such word, so 9:12 gets a second שְׁבָא, aligned to "Sheba"
  // followed by an unaligned "again" that only the second copy has.
  const findWord = (nodes, pred) => {
    for (const n of nodes ?? []) {
      if (pred(n)) return n;
      const hit = findWord(n.children, pred);
      if (hit) return hit;
    }
    return null;
  };
  const isSheba = (n) => matchNorm(n.text ?? n.content ?? "") === matchNorm("שְׁבָ֗א");
  const uhbRep = usfm.toJSON(readFileSync(resolve(samples, "hbo_uhb_14-2CH-9_10-12.usfm"), "utf8")).chapters["9"];
  const shebaW = findWord(uhbRep["12"].verseObjects, (n) => n.tag === "w" && isSheba(n));
  uhbRep["12"].verseObjects.push({ type: "text", text: " " }, structuredClone(shebaW));
  const repSources = span.map((v) => ({ verse: v, ref: `9:${v}`, uhb: uhbRep[String(v)].verseObjects }));
  const repeatVerses = (ref) => {
    const vs = ultVerses();
    const vo12 = vs["12"].verseObjects;
    const ms = findWord(vo12, (n) => n.type === "milestone" && isSheba(n));
    ms.occurrences = "2";
    const copy = structuredClone(ms);
    copy.occurrence = "2";
    vo12.push({ type: "text", text: " " }, copy, { type: "text", text: " " }, { type: "word", tag: "w", text: "again", occurrence: "1", occurrences: "1" });
    return span.flatMap((v) => {
      const vo = vs[String(v)].verseObjects;
      if (ref) eachMilestone(vo, (m) => { m.ref = `9:${v}`; });
      return vo;
    });
  };
  const wantRep = buildQuoteFromSegments(segments(uhbRep), new Set([verseScopedKey(12, tokenKey(shebaW.text, 2))]));
  assert(wantRep?.occurrence === 2, `picker oracle: the second שְׁבָא is occurrence 2 (got ${JSON.stringify(wantRep)})`);
  // With x-ref, and span-numbered (שְׁבָא is only in 9:12, so 2/2 either way).
  for (const [label, row] of [["x-ref", repeatVerses(true)], ["span-numbered", repeatVerses(false)]]) {
    const got = sourceQuoteForBridgedTarget(row, "Sheba again", repSources, all);
    assert(
      nfc(got?.quote ?? "") === nfc(wantRep.quote) && got?.occurrence === wantRep.occurrence,
      `${label} bridge: "Sheba again" → the second שְׁבָא, as the picker saves it (got ${JSON.stringify(got)})`,
    );
  }
}

// ─── Case: words inside a typeless \d (Psalm title) are collected (#1479) ──
// usfm-js 3.5.0 parses a real `\d` as `{tag:"d"}` with NO `type` (see
// highlight.test.mjs case 25). collectTargetTokens only descended
// `type:"section" && tag:"d"`, so aligned words nested under such a node were
// invisible to the picker and the translate button, while the highlighter
// (nodeIsPsalmTitle, tag-only) found them.
{
  console.log("\n[psalm title] words nested in a typeless \\d node are collected");
  const david = "לְדָוִד";
  const target = [{ tag: "d", children: [zaln(david, [w("Of"), t(" "), w("David")])] }];
  const source = [sourceWord(david)];
  const toks = collectTargetTokens(target, source);
  assert(
    toks.map((x) => x.text).join(" ") === "Of David",
    `collectTargetTokens descends a typeless \\d (got ${JSON.stringify(toks.map((x) => x.text))})`,
  );
  const got = sourceQuoteForTargetText(target, "Of David", source);
  assert(
    nfc(got?.quote ?? "") === nfc(david),
    `sourceQuoteForTargetText finds the source word under a typeless \\d (got ${JSON.stringify(got)})`,
  );
  // A legacy `{type:"section", tag:"d"}` node still descends.
  const legacy = [{ type: "section", tag: "d", children: [zaln(david, [w("David")])] }];
  assert(
    nfc(sourceQuoteForTargetText(legacy, "David", source)?.quote ?? "") === nfc(david),
    "legacy type:\"section\" \\d still descends",
  );
}

if (failed > 0) {
  console.error(`\n${failed} assertion(s) failed.`);
  process.exit(1);
}
console.log("\nAll quoteBuilder tests passed.");
