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
} from "./quoteBuilder.ts";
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

if (failed > 0) {
  console.error(`\n${failed} assertion(s) failed.`);
  process.exit(1);
}
console.log("\nAll quoteBuilder tests passed.");
