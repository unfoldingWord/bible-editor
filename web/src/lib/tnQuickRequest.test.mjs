// buildTnQuickRequest on a bridged ULT/UST row (issue #968). Run from web/:
//   node --experimental-strip-types --no-warnings src/lib/tnQuickRequest.test.mjs
//
// A note's occurrence counts within its own verse, but a bridge numbered
// ACROSS its span stamps the verse-2 copy of a repeated Hebrew word as 2/2.
// The English sent to the AI must be the English aligned to the note's own
// verse's copy.

import usfm from "usfm-js";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as tnQuickRequest from "./tnQuickRequest.ts";
import { nfc } from "./hebrew.ts";

const { buildTnQuickRequest, quoteToSave = () => "(no quoteToSave)" } = tnQuickRequest;

let failed = 0;
function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    failed++;
  } else {
    console.log(`  ok: ${msg}`);
  }
}

const vo = (raw) => {
  const json = usfm.toJSON(raw);
  const ch = Object.keys(json.chapters)[0];
  return Object.fromEntries(
    Object.entries(json.chapters[ch]).filter(([k]) => /^\d/.test(k)).map(([k, v]) => [k, v.verseObjects]),
  );
};
const mk = (verse, verseEnd, verseObjects, bv, plain) => ({
  book: "ZEC", chapter: 1, verse, verse_end: verseEnd, bible_version: bv,
  plain_text: plain, version: 1, updated_by: null, updated_at: 0, content: { verseObjects },
});

const YHWH = "יְהוָה";
const src = vo(String.raw`\id ZEC
\c 1
\v 1 \w יְהוָה|lemma="יְהוָה" strong="H3068" x-morph="He,Np"\w*
\v 2 \w יְהוָה|lemma="יְהוָה" strong="H3068" x-morph="He,Np"\w*
`);
const uhb = { 1: mk(1, null, src["1"], "UHB", ""), 2: mk(2, null, src["2"], "UHB", "") };
const Z = (occ, occs, gloss) =>
  String.raw`\zaln-s |x-strong="H3068" x-lemma="יְהוָה" x-morph="He,Np" x-occurrence="${occ}" x-occurrences="${occs}" x-content="יְהוָה"\*\w ${gloss}|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*`;
const bridgeRow = (bv, body, plain) => {
  const parsed = vo(`\\id ZEC\n\\c 1\n\\v 1-2 ${body}\n`);
  return mk(1, 2, parsed["1-2"] ?? parsed["1"], bv, plain);
};
const note = (verse, occurrence = 1) => ({
  id: "t1", book: "ZEC", chapter: 1, verse, ref_raw: `1:${verse}`,
  support_reference: "rc://*/ta/man/translate/figs-explicit", quote: YHWH, occurrence,
});

console.log("\n[Case] across-span bridge: TN on verse 2 gets verse 2's English (#968)");
{
  const data = {
    verses: {
      ULT: { 1: bridgeRow("ULT", `${Z(1, 2, "Yahweh")} spoke; ${Z(2, 2, "LORD")}`, "Yahweh spoke; LORD") },
      UST: { 1: bridgeRow("UST", `${Z(1, 2, "He")} said; ${Z(2, 2, "God")}`, "He said; God") },
      UHB: uhb,
    },
  };
  const v2 = buildTnQuickRequest(note(2), data);
  assert(v2.ok && v2.request.ult.selection === "LORD", `ULT selection is LORD (got ${v2.ok ? v2.request.ult.selection : v2.error.reason})`);
  assert(v2.ok && v2.request.ust.selection === "God", `UST selection is God (got ${v2.ok ? v2.request.ust.selection : v2.error.reason})`);
  const v1 = buildTnQuickRequest(note(1), data);
  assert(v1.ok && v1.request.ult.selection === "Yahweh", `TN on verse 1 gets Yahweh (got ${v1.ok ? v1.request.ult.selection : v1.error.reason})`);
}

console.log("\n[Case] the request reads the row's occurrence: 2 picks the second copy's English (#1556)");
{
  // Shell builds the AI row from the card's live occurrence (a translate pick
  // that changed it, even while the edit pin is held behind the cached row);
  // the builder must choose the English from whatever occurrence it is given.
  const two = vo(String.raw`\id ZEC
\c 1
\v 3 \w יְהוָה|lemma="יְהוָה" strong="H3068" x-morph="He,Np"\w* \w יְהוָה|lemma="יְהוָה" strong="H3068" x-morph="He,Np"\w*
`);
  const ult = vo(`\\id ZEC\n\\c 1\n\\v 3 ${Z(1, 2, "Yahweh")} spoke; ${Z(2, 2, "LORD")}\n`);
  const ust = vo(`\\id ZEC\n\\c 1\n\\v 3 ${Z(1, 2, "He")} said; ${Z(2, 2, "God")}\n`);
  const data = {
    verses: {
      ULT: { 3: mk(3, null, ult["3"], "ULT", "Yahweh spoke; LORD") },
      UST: { 3: mk(3, null, ust["3"], "UST", "He said; God") },
      UHB: { 3: mk(3, null, two["3"], "UHB", "") },
    },
  };
  const o2 = buildTnQuickRequest(note(3, 2), data);
  assert(o2.ok && o2.request.ult.selection === "LORD", `occurrence 2: ULT LORD (got ${o2.ok ? o2.request.ult.selection : o2.error.reason})`);
  assert(o2.ok && o2.request.ust.selection === "God", `occurrence 2: UST God (got ${o2.ok ? o2.request.ust.selection : o2.error.reason})`);
  const o1 = buildTnQuickRequest(note(3, 1), data);
  assert(o1.ok && o1.request.ult.selection === "Yahweh", `occurrence 1: ULT Yahweh (got ${o1.ok ? o1.request.ult.selection : o1.error.reason})`);
  assert(o1.ok && o1.request.ust.selection === "He", `occurrence 1: UST He (got ${o1.ok ? o1.request.ust.selection : o1.error.reason})`);
}

console.log("\n[Case] per-verse-numbered bridge keeps main's result (#968)");
{
  // 1/1 in each verse: which milestone is verse 2's is unknowable from the
  // numbering, so the lookup stays as on main (both copies).
  const data = {
    verses: {
      ULT: { 1: bridgeRow("ULT", `${Z(1, 1, "Yahweh")} spoke; ${Z(1, 1, "LORD")}`, "Yahweh spoke; LORD") },
      UST: { 1: bridgeRow("UST", `${Z(1, 1, "He")} said; ${Z(1, 1, "God")}`, "He said; God") },
      UHB: uhb,
    },
  };
  const v2 = buildTnQuickRequest(note(2), data);
  assert(v2.ok && v2.request.ult.selection === "Yahweh LORD", `unchanged: both copies (got ${v2.ok ? v2.request.ult.selection : v2.error.reason})`);
}

console.log("\n[Case] single verse unchanged (#968)");
{
  const parsed = vo(`\\id ZEC\n\\c 1\n\\v 2 ${Z(1, 1, "LORD")} spoke\n`);
  const data = {
    verses: {
      ULT: { 2: mk(2, null, parsed["2"], "ULT", "LORD spoke") },
      UST: { 2: mk(2, null, parsed["2"], "UST", "LORD spoke") },
      UHB: uhb,
    },
  };
  const v2 = buildTnQuickRequest(note(2), data);
  assert(v2.ok && v2.request.ult.selection === "LORD", `single verse: LORD (got ${v2.ok ? v2.request.ult.selection : v2.error.reason})`);
}

// --- English input on a bridge with x-ref (#1426) ---------------------------
// Real Door43 data: 2CH UST 9:10-12 is one bridged row whose milestones count
// per source verse and name it in x-ref (אֶת 1/1 x-ref 9:11 twice, אֶת 1/1
// x-ref 9:12); the ULT keeps 9:10, 9:11 and 9:12 separate. An English quote
// typed on 9:12 must send only 9:12's UST English to the AI.
{
  const here = dirname(fileURLToPath(import.meta.url));
  const samples = resolve(here, "../../../docs/samples");
  const read = (f) => readFileSync(resolve(samples, f), "utf8");
  const plainOfVo = (vo) => {
    const out = [];
    const walk = (ns) => { for (const n of ns ?? []) { if (n?.type === "word") out.push(n.text); else if (n?.children) walk(n.children); } };
    walk(vo);
    return out.join(" ");
  };
  const row2ch = (verse, verseEnd, verseObjects, bv) => ({
    book: "2CH", chapter: 9, verse, verse_end: verseEnd, bible_version: bv,
    plain_text: plainOfVo(verseObjects), version: 1, updated_by: null, updated_at: 0, content: { verseObjects },
  });
  const uhbJson = usfm.toJSON(read("hbo_uhb_14-2CH-9_10-12.usfm"));
  const ultJson = usfm.toJSON(read("en_ult_14-2CH-9_10-12.usfm"));
  const UHB = {};
  const ULT = {};
  for (const v of [10, 11, 12]) {
    UHB[v] = row2ch(v, null, uhbJson.chapters["9"][String(v)].verseObjects, "UHB");
    ULT[v] = row2ch(v, null, ultJson.chapters["9"][String(v)].verseObjects, "ULT");
  }
  const ustBridge = (raw) => row2ch(10, 12, usfm.toJSON(raw).chapters["9"]["10-12"].verseObjects, "UST");
  const ustRaw = read("en_ust_14-2CH-9_10-12.usfm");
  const note2ch = (verse, quote) => ({
    id: "t1", book: "2CH", chapter: 9, verse, ref_raw: `9:${verse}`,
    support_reference: "rc://*/ta/man/translate/figs-explicit", quote, occurrence: 1,
  });

  console.log("\n[Case] English input on 9:12: UST selection is 9:12's English only (#1426)");
  {
    const data = { verses: { ULT, UST: { 10: ustBridge(ustRaw) }, UHB } };
    const r = buildTnQuickRequest(note2ch(12, "all"), data);
    assert(
      r.ok && r.request.ust.selection === "many things in Jerusalem",
      `UST selection leaves out 9:11's "that wood … it" (got ${r.ok ? JSON.stringify(r.request.ust.selection) : r.error.reason})`,
    );
  }

  console.log("\n[Case] English input on a bridged ULT with x-ref finds the note's own verse's Hebrew (#1426)");
  {
    // The UST bridge stands in for a bridged ULT. "King Solomon" occurs in
    // 9:12 first (document order), then 9:10 and 9:11; a 9:11 note must
    // derive 9:11's הַמֶּלֶךְ, not 9:12's וְהַמֶּלֶךְ שְׁלֹמֹה.
    const data = { verses: { ULT: { 10: { ...ustBridge(ustRaw), bible_version: "ULT" } }, UST: { 10: ustBridge(ustRaw) }, UHB } };
    const r = buildTnQuickRequest(note2ch(11, "King Solomon"), data);
    assert(
      r.ok && nfc(r.request.hebrewGuess) === nfc("הַ֠⁠מֶּלֶךְ"),
      `hebrewGuess is 9:11's הַמֶּלֶךְ (got ${r.ok ? JSON.stringify(r.request.hebrewGuess) : r.error.reason})`,
    );
    assert(
      r.ok && r.request.ust.selection === "King Solomon He",
      `UST selection is 9:11's English (got ${r.ok ? JSON.stringify(r.request.ust.selection) : r.error.reason})`,
    );
  }

  console.log("\n[Case] a note spanning the bridge keeps the unscoped English lookup (#1426)");
  {
    // ref 9:10-12 may quote any of the three verses, so 9:12's English must
    // still be found for a note stored on 9:10.
    const data = { verses: { ULT: { 10: { ...ustBridge(ustRaw), bible_version: "ULT" } }, UST: { 10: ustBridge(ustRaw) }, UHB } };
    const r = buildTnQuickRequest({ ...note2ch(10, "many things in Jerusalem"), ref_raw: "9:10-12" }, data);
    assert(
      r.ok && nfc(r.request.hebrewGuess).includes(nfc("כָּל")),
      `range note: 9:12's English still derives its Hebrew (got ${r.ok ? JSON.stringify(r.request.hebrewGuess) : r.error.reason})`,
    );
  }

  console.log("\n[Case] English input on a bridge WITHOUT x-ref is unchanged (#1426)");
  {
    const data = { verses: { ULT, UST: { 10: ustBridge(ustRaw.replace(/ x-ref="[^"]*"/g, "")) }, UHB } };
    const r = buildTnQuickRequest(note2ch(12, "all"), data);
    assert(
      r.ok && r.request.ust.selection === "many things in Jerusalem that wood it",
      `no x-ref: whole-bridge match as before (got ${r.ok ? JSON.stringify(r.request.ust.selection) : r.error.reason})`,
    );
  }
}

// --- English input builds a source-ordered hebrewGuess (#1476) --------------
// findSourceForTargetText returned the Hebrew in ULT (English) order and
// dropped a repeated word's second copy; a bot that echoed that guess back
// saved a quote the lint flags "Quote words are not in source order". Real
// ZEC fixtures.
{
  const samples = resolve(dirname(fileURLToPath(import.meta.url)), "../../../docs/samples");
  const load = (f) => usfm.toJSON(readFileSync(resolve(samples, f), "utf8")).chapters;
  const ultZ = load("en_ult_38-ZEC.usfm");
  const ustZ = load("en_ust_38-ZEC.usfm");
  const uhbZ = load("hbo_uhb_38-ZEC.usfm");
  const plainOfVo = (vo) => {
    const out = [];
    const walk = (ns) => { for (const n of ns ?? []) { if (n?.type === "word") out.push(n.text); else if (n?.children) walk(n.children); } };
    walk(vo);
    return out.join(" ");
  };
  const zrow = (c, v, bv, chapters) => ({
    book: "ZEC", chapter: c, verse: v, verse_end: null, bible_version: bv,
    plain_text: plainOfVo(chapters[c][v].verseObjects), version: 1, updated_by: null, updated_at: 0,
    content: { verseObjects: chapters[c][v].verseObjects },
  });
  const zdata = (c, v, withUhb = true) => ({
    verses: {
      ULT: { [v]: zrow(c, v, "ULT", ultZ) },
      UST: { [v]: zrow(c, v, "UST", ustZ) },
      ...(withUhb ? { UHB: { [v]: zrow(c, v, "UHB", uhbZ) } } : {}),
    },
  });
  const znote = (c, v, quote) => ({
    id: "t1", book: "ZEC", chapter: c, verse: v, ref_raw: `${c}:${v}`,
    support_reference: "rc://*/ta/man/translate/figs-explicit", quote, occurrence: 1,
  });
  const show = (r, f) => (r.ok ? JSON.stringify(f(r.request)) : r.error.reason);

  console.log("\n[Case] ZEC 1:2 'Yahweh was angry' → source-ordered hebrewGuess (#1476)");
  {
    const r = buildTnQuickRequest(znote(1, 2, "Yahweh was angry"), zdata(1, 2));
    assert(
      r.ok && nfc(r.request.hebrewGuess) === nfc("קָצַ֧ף יְהוָ֛ה"),
      `hebrewGuess is קָצַף יְהוָה (got ${show(r, (q) => q.hebrewGuess)})`,
    );
    assert(
      r.ok && r.request.ust.selection === "Yahweh was very angry",
      `UST selection is "Yahweh was very angry" (got ${show(r, (q) => q.ust.selection)})`,
    );
    assert(r.ok && r.request.ult.selection === "Yahweh was angry", "ULT selection is the typed English");
  }

  console.log("\n[Case] ZEC 1:1 keeps a repeated word's second copy (#1476)");
  {
    const r = buildTnQuickRequest(znote(1, 1, "of Berechiah son of Iddo the"), zdata(1, 1));
    assert(
      r.ok && nfc(r.request.hebrewGuess) === nfc("בֶּן־בֶּ֣רֶכְיָ֔ה בֶּן־עִדּ֥וֹ הַ⁠נָּבִ֖יא"),
      `hebrewGuess has both בֶּן (got ${show(r, (q) => q.hebrewGuess)})`,
    );
  }

  console.log("\n[Case] a gapped guess (' & ') at occurrence 1 still finds the UST English (#1476)");
  {
    // ZEC 3:8 ULT "a sign for": מוֹפֵת, then (after הֵמָּה) the SECOND כִּי.
    // The UST's "because" is the FIRST כִּי, so it must stay out.
    const r = buildTnQuickRequest(znote(3, 8, "a sign for"), zdata(3, 8));
    assert(
      r.ok && nfc(r.request.hebrewGuess) === nfc("מוֹפֵ֖ת & כִּֽי"),
      `hebrewGuess is מוֹפֵת & כִּי (got ${show(r, (q) => q.hebrewGuess)})`,
    );
    assert(
      r.ok && r.request.ust.selection.startsWith("you are all living signs") && !r.request.ust.selection.includes("because"),
      `UST selection is the second כִּי's English, not "because" (got ${show(r, (q) => q.ust.selection)})`,
    );
  }

  console.log("\n[Case] a Hebrew quote keeps its ' & ' in hebrewGuess (#1588)");
  {
    // The server returns the quote it was sent and the app saves it.
    const quote = "אֲנִ֣י קֹצֵ֔ף & אֲנִי֙ קָצַ֣פְתִּי";
    const r = buildTnQuickRequest(znote(1, 15, quote), zdata(1, 15));
    assert(
      r.ok && nfc(r.request.hebrewGuess) === nfc(quote),
      `hebrewGuess is the quote as written (got ${show(r, (q) => q.hebrewGuess)})`,
    );
  }

  console.log("\n[Case] no UHB verse → falls back to the old lookup (#1476)");
  {
    const r = buildTnQuickRequest(znote(1, 2, "Yahweh was angry"), zdata(1, 2, false));
    assert(
      r.ok && nfc(r.request.hebrewGuess) === nfc("יְהוָ֛ה קָצַ֧ף"),
      `fallback keeps the English-order lookup (got ${show(r, (q) => q.hebrewGuess)})`,
    );
  }
}

// --- Greek quote on a New Testament note (#1584) ----------------------------
// Real Door43 text of 3JN 1:3 (en_ult, en_ust, el-x-koine_ugnt). An NT chapter
// carries UGNT and no UHB key. Every selection is checked exactly: a failed
// lookup falls back to the whole verse and still returns ok:true. ἀληθείᾳ
// stands in the verse twice, with different English for each copy.
{
  const ULT_3JN = String.raw`\id 3JN
\c 1
\v 3 \zaln-s |x-strong="G10630" x-lemma="γάρ" x-morph="Gr,CC,,,,,,,," x-occurrence="1" x-occurrences="1" x-content="γὰρ"\*\w For|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*
\zaln-s |x-strong="G54630" x-lemma="χαίρω" x-morph="Gr,V,IAP1,,S," x-occurrence="1" x-occurrences="1" x-content="ἐχάρην"\*\w I|x-occurrence="1" x-occurrences="1"\w*
\w rejoiced|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*
\zaln-s |x-strong="G30290" x-lemma="λείαν" x-morph="Gr,D,,,,,,,,," x-occurrence="1" x-occurrences="1" x-content="λείαν"\*\w greatly|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*
\zaln-s |x-strong="G20640" x-lemma="ἔρχομαι" x-morph="Gr,V,PPM,GMP," x-occurrence="1" x-occurrences="1" x-content="ἐρχομένων"\*\w when|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*
\zaln-s |x-strong="G00800" x-lemma="ἀδελφός" x-morph="Gr,N,,,,,GMP," x-occurrence="1" x-occurrences="1" x-content="ἀδελφῶν"\*\w brothers|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*
\zaln-s |x-strong="G20640" x-lemma="ἔρχομαι" x-morph="Gr,V,PPM,GMP," x-occurrence="1" x-occurrences="1" x-content="ἐρχομένων"\*\w came|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*
\zaln-s |x-strong="G25320" x-lemma="καί" x-morph="Gr,CC,,,,,,,," x-occurrence="1" x-occurrences="1" x-content="καὶ"\*\w and|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*
\zaln-s |x-strong="G31400" x-lemma="μαρτυρέω" x-morph="Gr,V,PPA,GMP," x-occurrence="1" x-occurrences="1" x-content="μαρτυρούντων"\*\w attested|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*
\zaln-s |x-strong="G35880" x-lemma="ὁ" x-morph="Gr,EA,,,,DFS," x-occurrence="1" x-occurrences="1" x-content="τῇ"\*\zaln-s |x-strong="G02250" x-lemma="ἀλήθεια" x-morph="Gr,N,,,,,DFS," x-occurrence="1" x-occurrences="2" x-content="ἀληθείᾳ"\*\w to|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*\zaln-e\*
\zaln-s |x-strong="G47710" x-lemma="σύ" x-morph="Gr,RP,,,2G,S," x-occurrence="1" x-occurrences="1" x-content="σου"\*\w your|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*
\zaln-s |x-strong="G35880" x-lemma="ὁ" x-morph="Gr,EA,,,,DFS," x-occurrence="1" x-occurrences="1" x-content="τῇ"\*\zaln-s |x-strong="G02250" x-lemma="ἀλήθεια" x-morph="Gr,N,,,,,DFS," x-occurrence="1" x-occurrences="2" x-content="ἀληθείᾳ"\*\w truth|x-occurrence="1" x-occurrences="2"\w*\zaln-e\*\zaln-e\*,
\zaln-s |x-strong="G25310" x-lemma="καθώς" x-morph="Gr,D,,,,,,,,," x-occurrence="1" x-occurrences="1" x-content="καθὼς"\*\w just|x-occurrence="1" x-occurrences="1"\w*
\w as|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*
\zaln-s |x-strong="G47710" x-lemma="σύ" x-morph="Gr,RP,,,2N,S," x-occurrence="1" x-occurrences="1" x-content="σὺ"\*\w you|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*
\zaln-s |x-strong="G40430" x-lemma="περιπατέω" x-morph="Gr,V,IPA2,,S," x-occurrence="1" x-occurrences="1" x-content="περιπατεῖς"\*\w are|x-occurrence="1" x-occurrences="1"\w*
\w walking|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*
\zaln-s |x-strong="G17220" x-lemma="ἐν" x-morph="Gr,P,,,,,D,,," x-occurrence="1" x-occurrences="1" x-content="ἐν"\*\w in|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*
\zaln-s |x-strong="G02250" x-lemma="ἀλήθεια" x-morph="Gr,N,,,,,DFS," x-occurrence="2" x-occurrences="2" x-content="ἀληθείᾳ"\*\w truth|x-occurrence="2" x-occurrences="2"\w*\zaln-e\*.
`;
  const UST_3JN = String.raw`\id 3JN
\c 1
\v 3 \zaln-s |x-strong="G10630" x-lemma="γάρ" x-morph="Gr,CC,,,,,,,," x-occurrence="1" x-occurrences="1" x-content="γὰρ"\*\w I|x-occurrence="1" x-occurrences="1"\w*
\w know|x-occurrence="1" x-occurrences="1"\w*
\w that|x-occurrence="1" x-occurrences="2"\w*
\w you|x-occurrence="1" x-occurrences="2"\w*
\w are|x-occurrence="1" x-occurrences="1"\w*
\w healthy|x-occurrence="1" x-occurrences="1"\w*
\w in|x-occurrence="1" x-occurrences="1"\w*
\w respect|x-occurrence="1" x-occurrences="1"\w*
\w to|x-occurrence="1" x-occurrences="2"\w*
\w God|x-occurrence="1" x-occurrences="1"\w*
\w because|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*
\zaln-s |x-strong="G00800" x-lemma="ἀδελφός" x-morph="Gr,N,,,,,GMP," x-occurrence="1" x-occurrences="1" x-content="ἀδελφῶν"\*\w some|x-occurrence="1" x-occurrences="1"\w*
\w fellow|x-occurrence="1" x-occurrences="1"\w*
\w believers|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*
\zaln-s |x-strong="G20640" x-lemma="ἔρχομαι" x-morph="Gr,V,PPM,GMP," x-occurrence="1" x-occurrences="1" x-content="ἐρχομένων"\*\w came|x-occurrence="1" x-occurrences="1"\w*
\w here|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*
\zaln-s |x-strong="G25320" x-lemma="καί" x-morph="Gr,CC,,,,,,,," x-occurrence="1" x-occurrences="1" x-content="καὶ"\*\w and|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*
\zaln-s |x-strong="G31400" x-lemma="μαρτυρέω" x-morph="Gr,V,PPA,GMP," x-occurrence="1" x-occurrences="1" x-content="μαρτυρούντων"\*\w told|x-occurrence="1" x-occurrences="1"\w*
\w me|x-occurrence="1" x-occurrences="2"\w*
\w about|x-occurrence="1" x-occurrences="2"\w*\zaln-e\*
\zaln-s |x-strong="G47710" x-lemma="σύ" x-morph="Gr,RP,,,2G,S," x-occurrence="1" x-occurrences="1" x-content="σου"\*\w your|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*
\zaln-s |x-strong="G35880" x-lemma="ὁ" x-morph="Gr,EA,,,,DFS," x-occurrence="1" x-occurrences="1" x-content="τῇ"\*\zaln-s |x-strong="G02250" x-lemma="ἀλήθεια" x-morph="Gr,N,,,,,DFS," x-occurrence="1" x-occurrences="2" x-content="ἀληθείᾳ"\*\w truthful|x-occurrence="1" x-occurrences="1"\w*
\w way|x-occurrence="1" x-occurrences="1"\w*
\w of|x-occurrence="1" x-occurrences="1"\w*
\w living|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*\zaln-e\*.
\zaln-s |x-strong="G25310" x-lemma="καθώς" x-morph="Gr,D,,,,,,,,," x-occurrence="1" x-occurrences="1" x-content="καθὼς"\*\w They|x-occurrence="1" x-occurrences="1"\w*
\w said|x-occurrence="1" x-occurrences="1"\w*
\w that|x-occurrence="2" x-occurrences="2"\w*\zaln-e\*
\zaln-s |x-strong="G47710" x-lemma="σύ" x-morph="Gr,RP,,,2N,S," x-occurrence="1" x-occurrences="1" x-content="σὺ"\*\w you|x-occurrence="2" x-occurrences="2"\w*\zaln-e\*
\zaln-s |x-strong="G40430" x-lemma="περιπατέω" x-morph="Gr,V,IPA2,,S," x-occurrence="1" x-occurrences="1" x-content="περιπατεῖς"\*\w live|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*
\zaln-s |x-strong="G17220" x-lemma="ἐν" x-morph="Gr,P,,,,,D,,," x-occurrence="1" x-occurrences="1" x-content="ἐν"\*\w according|x-occurrence="1" x-occurrences="1"\w*
\w to|x-occurrence="2" x-occurrences="2"\w*\zaln-e\*
\zaln-s |x-strong="G02250" x-lemma="ἀλήθεια" x-morph="Gr,N,,,,,DFS," x-occurrence="2" x-occurrences="2" x-content="ἀληθείᾳ"\*\w the|x-occurrence="1" x-occurrences="1"\w*
\w true|x-occurrence="1" x-occurrences="1"\w*
\w message|x-occurrence="1" x-occurrences="1"\w*
\w about|x-occurrence="2" x-occurrences="2"\w*
\w Jesus|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*.
\zaln-s |x-strong="G54630" x-lemma="χαίρω" x-morph="Gr,V,IAP1,,S," x-occurrence="1" x-occurrences="1" x-content="ἐχάρην"\*\w That|x-occurrence="1" x-occurrences="1"\w*
\w makes|x-occurrence="1" x-occurrences="1"\w*
\w me|x-occurrence="2" x-occurrences="2"\w*\zaln-e\*
\zaln-s |x-strong="G30290" x-lemma="λείαν" x-morph="Gr,D,,,,,,,,," x-occurrence="1" x-occurrences="1" x-content="λείαν"\*\w very|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*
\zaln-s |x-strong="G54630" x-lemma="χαίρω" x-morph="Gr,V,IAP1,,S," x-occurrence="1" x-occurrences="1" x-content="ἐχάρην"\*\w happy|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*.
`;
  const UGNT_3JN = String.raw`\id 3JN
\c 1
\v 3
\w ἐχάρην|lemma="χαίρω" strong="G54630" x-morph="Gr,V,IAP1,,S,"\w*
\w γὰρ|lemma="γάρ" strong="G10630" x-morph="Gr,CC,,,,,,,,"\w*
\w λείαν|lemma="λείαν" strong="G30290" x-morph="Gr,D,,,,,,,,,"\w*
\w ἐρχομένων|lemma="ἔρχομαι" strong="G20640" x-morph="Gr,V,PPM,GMP,"\w*
\w ἀδελφῶν|lemma="ἀδελφός" strong="G00800" x-morph="Gr,N,,,,,GMP,"\w*
\w καὶ|lemma="καί" strong="G25320" x-morph="Gr,CC,,,,,,,,"\w*
\w μαρτυρούντων|lemma="μαρτυρέω" strong="G31400" x-morph="Gr,V,PPA,GMP,"\w*
\w σου|lemma="σύ" strong="G47710" x-morph="Gr,RP,,,2G,S,"\w*
\w τῇ|lemma="ὁ" strong="G35880" x-morph="Gr,EA,,,,DFS,"\w*
\w ἀληθείᾳ|lemma="ἀλήθεια" strong="G02250" x-morph="Gr,N,,,,,DFS,"\w*,
\w καθὼς|lemma="καθώς" strong="G25310" x-morph="Gr,D,,,,,,,,,"\w*
\w σὺ|lemma="σύ" strong="G47710" x-morph="Gr,RP,,,2N,S,"\w*
\w ἐν|lemma="ἐν" strong="G17220" x-morph="Gr,P,,,,,D,,,"\w*
\w ἀληθείᾳ|lemma="ἀλήθεια" strong="G02250" x-morph="Gr,N,,,,,DFS,"\w*
\w περιπατεῖς|lemma="περιπατέω" strong="G40430" x-morph="Gr,V,IPA2,,S,"\w*.
`;
  const row3jn = (bv, raw, plain) => ({
    ...mk(3, null, vo(raw)["3"], bv, plain), book: "3JN",
  });
  const ULT_PLAIN = "For I rejoiced greatly when brothers came and attested to your truth, just as you are walking in truth.";
  const data = {
    verses: {
      ULT: { 3: row3jn("ULT", ULT_3JN, ULT_PLAIN) },
      UST: { 3: row3jn("UST", UST_3JN, "I know that you are healthy in respect to God because some fellow believers came here and told me about your truthful way of living. They said that you live according to the true message about Jesus. That makes me very happy.") },
      UGNT: { 3: row3jn("UGNT", UGNT_3JN, "") },
    },
  };
  const gnote = (quote, occurrence = 1) => ({
    id: "t1", book: "3JN", chapter: 1, verse: 3, ref_raw: "1:3",
    support_reference: "rc://*/ta/man/translate/figs-metaphor", quote, occurrence,
  });
  const check = (label, r, want) => {
    const got = r.ok
      ? { ult: r.request.ult.selection, ust: r.request.ust.selection, guess: r.request.hebrewGuess }
      : { error: r.error.reason };
    assert(JSON.stringify(got) === JSON.stringify(want), `${label} (got ${JSON.stringify(got)})`);
  };

  console.log("\n[Case] Greek quote: selections are the aligned English, hebrewGuess is the Greek (#1584)");
  check("contiguous quote", buildTnQuickRequest(gnote("σὺ ἐν ἀληθείᾳ περιπατεῖς"), data), {
    ult: "you are walking in truth",
    ust: "you live according to the true message about Jesus",
    guess: "σὺ ἐν ἀληθείᾳ περιπατεῖς",
  });
  check("decomposed (NFD) quote", buildTnQuickRequest(gnote("σὺ ἐν ἀληθείᾳ περιπατεῖς".normalize("NFD")), data), {
    ult: "you are walking in truth",
    ust: "you live according to the true message about Jesus",
    guess: "σὺ ἐν ἀληθείᾳ περιπατεῖς".normalize("NFD"),
  });
  check("' & ' gap", buildTnQuickRequest(gnote("τῇ ἀληθείᾳ & ἀληθείᾳ"), data), {
    ult: "to truth truth",
    ust: "truthful way of living the true message about Jesus",
    guess: "τῇ ἀληθείᾳ & ἀληθείᾳ",
  });
  check("occurrence 1", buildTnQuickRequest(gnote("ἀληθείᾳ", 1), data), {
    ult: "to truth", ust: "truthful way of living", guess: "ἀληθείᾳ",
  });
  check("occurrence 2", buildTnQuickRequest(gnote("ἀληθείᾳ", 2), data), {
    ult: "truth", ust: "the true message about Jesus", guess: "ἀληθείᾳ",
  });

  console.log("\n[Case] punctuation in a Greek quote doesn't lose words from the selections (#1584)");
  // en_tn quotes carry the verse's commas and stops; the UGNT keeps them
  // outside its words. hebrewGuess keeps them, so the saved quote does too.
  check("comma inside the quote", buildTnQuickRequest(gnote("ἀληθείᾳ, καθὼς σὺ"), data), {
    ult: "to truth just as you",
    ust: "truthful way of living They said that you",
    guess: "ἀληθείᾳ, καθὼς σὺ",
  });
  check("full stop at the end", buildTnQuickRequest(gnote("ἐν ἀληθείᾳ περιπατεῖς."), data), {
    ult: "are walking in truth",
    ust: "live according to the true message about Jesus",
    guess: "ἐν ἀληθείᾳ περιπατεῖς.",
  });
  check("a '...' gap is still a gap", buildTnQuickRequest(gnote("τῇ ἀληθείᾳ, ... ἀληθείᾳ"), data), {
    ult: "to truth truth",
    ust: "truthful way of living the true message about Jesus",
    guess: "τῇ ἀληθείᾳ, & ἀληθείᾳ",
  });
  check("so is '…', and one at the end is dropped", buildTnQuickRequest(gnote("τῇ ἀληθείᾳ…ἀληθείᾳ …"), data), {
    ult: "to truth truth",
    ust: "truthful way of living the true message about Jesus",
    guess: "τῇ ἀληθείᾳ & ἀληθείᾳ",
  });

  console.log("\n[Case] English input on an NT verse still derives the Greek (#1584)");
  check("English quote", buildTnQuickRequest(gnote("in truth"), data), {
    ult: "in truth", ust: "according to the true message about Jesus", guess: "ἐν ἀληθείᾳ",
  });

  console.log("\n[Case] Greek quote on an across-span bridge gets its own verse's English (#1584)");
  {
    const G = (occ, gloss) =>
      String.raw`\zaln-s |x-strong="G02250" x-lemma="ἀλήθεια" x-morph="Gr,N,,,,,DFS," x-occurrence="${occ}" x-occurrences="2" x-content="ἀληθείᾳ"\*\w ${gloss}|x-occurrence="1" x-occurrences="1"\w*\zaln-e\*`;
    const g = vo(String.raw`\id 3JN
\c 1
\v 1 \w ἀληθείᾳ|lemma="ἀλήθεια" strong="G02250" x-morph="Gr,N,,,,,DFS,"\w*
\v 2 \w ἀληθείᾳ|lemma="ἀλήθεια" strong="G02250" x-morph="Gr,N,,,,,DFS,"\w*
`);
    const bridged = {
      verses: {
        ULT: { 1: bridgeRow("ULT", `${G(1, "truth")} came; ${G(2, "honesty")}`, "truth came; honesty") },
        UST: { 1: bridgeRow("UST", `${G(1, "fact")} came; ${G(2, "candor")}`, "fact came; candor") },
        UGNT: { 1: mk(1, null, g["1"], "UGNT", ""), 2: mk(2, null, g["2"], "UGNT", "") },
      },
    };
    check("note on verse 2", buildTnQuickRequest({ ...gnote("ἀληθείᾳ"), verse: 2, ref_raw: "1:2" }, bridged), {
      ult: "honesty", ust: "candor", guess: "ἀληθείᾳ",
    });
  }
}

// --- A note on several verses (#1590) ---------------------------------------
// Real Door43 notes and text. ULT and UST rows number their alignment per
// verse, so MRK 10:44's "ὃς 1/1" must not be read as 10:43's. The 3JN UST is
// one bridged row (\v 6-7) whose English runs in neither verse's order.
{
  const fixtures = JSON.parse(readFileSync(new URL("./tnQuickMultiVerse.fixtures.json", import.meta.url), "utf8"));
  const fixture = (id) => fixtures.find((f) => f.id === id);
  const byStart = (f, raw, bv) => {
    const verses = usfm.toJSON(`\\id ${f.book}\n\\c ${f.chapter}\n${raw}`).chapters[f.chapter];
    const out = {};
    for (const [key, v] of Object.entries(verses)) {
      const [start, end] = key.split("-").map(Number);
      out[start] = { ...mk(start, end ?? null, v.verseObjects, bv, null), book: f.book, chapter: f.chapter };
    }
    return out;
  };
  const dataOf = (f) => ({
    verses: {
      ULT: byStart(f, f.ULT, "ULT"),
      UST: byStart(f, f.UST, "UST"),
      ...(f.book === "2CH" ? { UHB: byStart(f, f.source, "UHB") } : { UGNT: byStart(f, f.source, "UGNT") }),
    },
  });
  const noteOf = (f, over = {}) => ({
    id: f.id, book: f.book, chapter: f.chapter, verse: parseInt(f.ref.split(":")[1], 10), ref_raw: f.ref,
    support_reference: f.supportReference, quote: f.quote, occurrence: f.occurrence, ...over,
  });
  const eq = (got, want, label) =>
    assert(JSON.stringify(got) === JSON.stringify(want), `${label}\n      got ${JSON.stringify(got)}`);
  const picked = (r) => (r.ok
    ? { verses: r.request.ref.verses, ult: r.request.ult.selection, ust: r.request.ust.selection }
    : r.error.reason);

  console.log("\n[Case] a two-verse note sends the quote's English from both verses (#1590)");
  for (const [id, verses, ult, ust] of [
    [
      "rt9h", [43, 44],
      "whoever desires to become great among you will be your servant and whoever desires to be first among you will be a slave of all",
      "when one of you wants to be important that person must serve the others Likewise when one of you wants to be most important that person must work for all the others",
    ],
    [
      "jfun", [6, 7],
      "whom you will do well to send on worthily of God for they went out for the sake of the name receiving nothing from the Gentiles",
      "Such people are traveling in order to be obedient to Jesus and they have decided to allow only fellow believers to help them as they travel Therefore it is good that you give such people what they need for traveling in a generous way that honors God",
    ],
    [
      "j2l7", [16, 17],
      "The priests were sprinkling the blood from the hand of the Levites for many were in the assembly who had not consecrated themselves",
      "The Levites handed them bowls containing the blood from lambs they had killed and the priests sprinkled that blood on the altar The Levites had killed those lambs because many people in the crowd had not become ritually clean",
    ],
  ]) {
    const f = fixture(id);
    const r = buildTnQuickRequest(noteOf(f), dataOf(f));
    eq(picked(r), { verses, ult, ust }, `${f.book} ${f.ref}`);
    assert(r.ok && nfc(r.request.hebrewGuess) === nfc(f.quote), `${f.book} ${f.ref}: the quote goes out as written`);
  }

  const mrk = fixture("rt9h");
  console.log("\n[Case] the verse text is every covered verse, and context starts after the last one (#1590)");
  {
    const data = dataOf(mrk);
    data.verses.ULT[42] = mk(42, null, [], "ULT", "before");
    data.verses.ULT[45] = mk(45, null, [], "ULT", "after");
    const r = buildTnQuickRequest(noteOf(mrk), data);
    eq(r.ok && r.request.ult.verse, "But it is not this way among you. Instead, whoever desires to become great among you will be your servant, and whoever desires to be first among you will be a slave of all.", "both verses' ULT");
    eq(r.ok && r.request.ult.context, { prev5: ["before"], next5: ["after"] }, "ULT context");
  }
  {
    const f = fixture("jfun");
    const r = buildTnQuickRequest(noteOf(f), dataOf(f));
    assert(r.ok && r.request.ust.verse.split("Some of them").length === 2, "a bridged row covering both verses is sent once");
  }

  console.log("\n[Case] a note on one verse sends no verse list (#1590)");
  {
    const r = buildTnQuickRequest(noteOf(mrk, { ref_raw: "10:44", verse: 44, quote: "ὃς ἂν θέλῃ ἐν ὑμῖν" }), dataOf(mrk));
    eq(r.ok && r.request.ref, { book: "MRK", chapter: 10, verse: 44 }, "ref");
    eq(r.ok && r.request.ult.selection, "whoever desires among you", "selection");
  }

  console.log("\n[Case] a repeated word is counted from the first covered verse (#1590)");
  for (const [quote, occurrence, ult] of [
    ["ἐν ὑμῖν", 1, "among you"],
    ["ἐν ὑμῖν, ἔσται", 1, "among you will be"], // 10:43's second copy
    ["ὃς ἂν θέλῃ", 2, "whoever desires"], // 10:44's
    ["διάκονος; καὶ ὃς & ἔσται", 1, "servant and whoever will be"], // 10:44's ἔσται, not 10:43's
    ["ἔσται", -1, "will be will be"], // every copy
  ]) {
    const r = buildTnQuickRequest(noteOf(mrk, { quote, occurrence }), dataOf(mrk));
    eq(picked(r).ult, ult, `${quote} (${occurrence})`);
    assert(r.ok && r.request.ref.verses?.length === 2, "both verses listed");
  }

  console.log("\n[Case] English typed from both verses finds both verses' source (#1590)");
  {
    const r = buildTnQuickRequest(noteOf(mrk, { quote: "will be your servant, and whoever desires to be first" }), dataOf(mrk));
    eq(
      r.ok && [r.request.hebrewGuess, r.request.ust.selection],
      [
        "ἔσται ὑμῶν διάκονος & καὶ ὃς ἂν θέλῃ & εἶναι πρῶτος",
        "that person must serve the others Likewise when one wants to be most important",
      ],
      "guess and UST",
    );
    const later = buildTnQuickRequest(noteOf(mrk, { quote: "among you will be a slave" }), dataOf(mrk));
    eq(
      later.ok && [later.request.hebrewGuess, later.request.ust.selection],
      ["ἐν ὑμῖν & ἔσται & δοῦλος", "of you that person must work for"],
      "English of the second verse only: the UST is that verse's too",
    );
  }

  // Three one-word verses, each with its own English for the same Hebrew word.
  const three = {
    verses: {
      ULT: {}, UST: {},
      UHB: { 1: uhb[1], 2: mk(2, null, src["1"], "UHB", null), 3: mk(3, null, src["1"], "UHB", null) },
    },
  };
  ["one", "two", "three"].forEach((g, i) => {
    three.verses.ULT[i + 1] = mk(i + 1, null, vo(`\\id ZEC\n\\c 1\n\\v 1 ${Z(1, 1, `L${g}`)}\n`)["1"], "ULT", null);
    three.verses.UST[i + 1] = mk(i + 1, null, vo(`\\id ZEC\n\\c 1\n\\v 1 ${Z(1, 1, `S${g}`)}\n`)["1"], "UST", null);
  });
  const znote = (ref, quote, occurrence = 1) => ({ ...note(parseInt(ref.split(":")[1], 10), occurrence), ref_raw: ref, quote });

  console.log("\n[Case] a note on verses with a gap leaves the middle verse's words out (#1590)");
  {
    const r = buildTnQuickRequest(znote("1:1,3", `${YHWH} & ${YHWH}`), three);
    eq(picked(r), { verses: [1, 3], ult: "Lone Lthree", ust: "Sone Sthree" }, "ref 1:1,3");
    eq(r.ok && r.request.ult.verse, "Lone Ltwo Lthree", "the text runs straight through");
  }

  console.log("\n[Case] a UST bridge that only partly overlaps the note (#1590)");
  for (const [style, bridge] of [
    ["numbered across the bridge", `${Z(1, 2, "Sone")} ${Z(2, 2, "Stwo")}`],
    ["x-ref per verse", `${Z(1, 1, "Sone")} ${Z(1, 1, "Stwo")}`.replace("x-content", 'x-ref="1:1" x-content').replace(/x-content(?!.*x-content)/, 'x-ref="1:2" x-content')],
  ]) {
    const data = { verses: { ...three.verses, UST: { 1: bridgeRow("UST", bridge, null), 3: three.verses.UST[3] } } };
    const r = buildTnQuickRequest(znote("1:2-3", `${YHWH} ${YHWH}`), data);
    eq(picked(r), { verses: [2, 3], ult: "Ltwo Lthree", ust: "Stwo Sthree" }, `${style}: verse 1's English stays out`);
    eq(r.ok && r.request.ust.verse, "Sone Stwo Sthree", `${style}: the whole bridge is sent as text`);
    // The same bridge running past the end of the note instead: \v 2-3, note 1:1-2.
    const shifted = { ...bridgeRow("UST", bridge.replace('"1:2"', '"1:3"').replace('"1:1"', '"1:2"'), null), verse: 2, verse_end: 3 };
    const past = { verses: { ...three.verses, UST: { 1: mk(1, null, vo(`\\id ZEC\n\\c 1\n\\v 1 ${Z(1, 1, "Szero")}\n`)["1"], "UST", null), 2: shifted } } };
    eq(
      picked(buildTnQuickRequest(znote("1:1-2", `${YHWH} ${YHWH}`), past)),
      { verses: [1, 2], ult: "Lone Ltwo", ust: "Szero Sone" },
      `${style}: a bridge past the note's end keeps verse 3's English out`,
    );
  }

  console.log("\n[Case] a span that can't be sent whole falls back to the one-verse request (#1590)");
  {
    const oneVerse = (n, data) => JSON.stringify(buildTnQuickRequest({ ...n, ref_raw: `1:${n.verse}` }, data));
    const same = (n, data, label) => {
      const got = buildTnQuickRequest(n, data);
      assert(got.ok && JSON.stringify(got) === oneVerse(n, data), `${label} (got ${JSON.stringify(got).slice(0, 120)})`);
    };
    const without = (bv, v) => {
      const rows = { ...three.verses[bv] };
      delete rows[v];
      return { verses: { ...three.verses, [bv]: rows } };
    };
    for (const bv of ["ULT", "UST", "UHB"]) same(znote("1:1-2", YHWH), without(bv, 2), `${bv} lacks verse 2`);
    const empty = { ...three.verses.UST, 2: mk(2, null, [], "UST", null) };
    same(znote("1:1-2", YHWH), { verses: { ...three.verses, UST: empty } }, "verse 2 has no UST text yet");
    same(znote("1:1-400", YHWH), three, "a reference past the end of the chapter");
    const long = { ...three.verses.UST, 2: { ...three.verses.UST[2], plain_text: "x".repeat(2999) } };
    same(znote("1:1-2", YHWH), { verses: { ...three.verses, UST: long } }, "joined text over the route's limit");
  }
}

// --- A source quote over the route's 500 characters (#1592) -----------------
// Real case: DEU 10:6-9 kwb8, 581 characters. The route takes 500, and the
// quote it returns is saved over the note's, so a cut request carries the
// quote to save instead (keepQuote).
{
  // 120 distinct 5-letter words, 60 a verse: 719 characters joined.
  const LETTERS = "אבגדהוזחטי";
  const heb = (i) => `ש${LETTERS[Math.floor(i / 100)]}${LETTERS[Math.floor(i / 10) % 10]}${LETTERS[i % 10]}ת`;
  const all = Array.from({ length: 120 }, (_, i) => i);
  const verseOf = (bv, v, from, to) => {
    const body = all.slice(from, to).map((i) =>
      bv === "UHB"
        ? `\\w ${heb(i)}|lemma="${heb(i)}" strong="H${i + 1}" x-morph="He,Np"\\w*`
        : `\\zaln-s |x-strong="H${i + 1}" x-lemma="${heb(i)}" x-morph="He,Np" x-occurrence="1" x-occurrences="1" x-content="${heb(i)}"\\*\\w e${i}|x-occurrence="1" x-occurrences="1"\\w*\\zaln-e\\*`,
    ).join(" ");
    return mk(v, null, vo(`\\id ZEC\n\\c 1\n\\v ${v} ${body}\n`)[v], bv, null);
  };
  const dataFor = (perVerse) => ({
    verses: Object.fromEntries(["ULT", "UST", "UHB"].map((bv) => [
      bv,
      Object.fromEntries(Array.from({ length: 120 / perVerse }, (_, k) => [k + 1, verseOf(bv, k + 1, k * perVerse, (k + 1) * perVerse)])),
    ])),
  });
  const full = all.map(heb).join(" ");
  const english = all.map((i) => `e${i}`).join(" ");
  const words = new Set(all.map(heb));

  // English typed across a verse break gets a gap marker there, at any length.
  const twoVerses = `${all.slice(0, 60).map(heb).join(" ")} & ${all.slice(60).map(heb).join(" ")}`;
  for (const [label, ref_raw, data, derived] of [
    ["one verse", "1:1", dataFor(120), full],
    ["two verses", "1:1-2", dataFor(60), twoVerses],
  ]) {
    console.log(`\n[Case] a quote over 500 characters is kept whole: ${label} (#1592)`);
    for (const [kind, quote, want] of [
      ["source quote", full, full],
      ["source quote with a gap marker", full.replace(" ", "\u2026"), full.replace(" ", "\u2026")],
      ["English quote", english, derived],
    ]) {
      const r = buildTnQuickRequest({ ...note(1), ref_raw, quote }, data);
      const guess = r.ok ? r.request.hebrewGuess : "";
      assert(r.ok && !!r.request.ref.verses === (ref_raw === "1:1-2"), `${kind}: the ${label} path built it`);
      assert(r.ok && r.keepQuote === want, `${kind}: the full quote is kept (got ${r.ok ? `${r.keepQuote?.length} of ${want.length} characters` : r.error.reason})`);
      assert(guess.length > 400 && guess.length <= 500, `${kind}: the sent guess fits the route (${guess.length})`);
      assert(guess.split(/ (?:& )?/).every((w) => words.has(w)), `${kind}: the sent guess ends on a whole word (…${guess.slice(-6)})`);
    }

    console.log(`\n[Case] a quote within 500 characters is sent as before: ${label} (#1592)`);
    const fits = all.slice(0, 83).map(heb).join(" "); // 497 characters
    for (const [quote, want] of [[fits, fits], [`${fits}שאא`, `${fits}שאא`], ["e59 e60", `${heb(59)}${derived === full ? "" : " &"} ${heb(60)}`]]) {
      const r = buildTnQuickRequest({ ...note(1), ref_raw, quote }, data);
      assert(r.ok && r.request.hebrewGuess === want, `${want.length} characters sent whole`);
      assert(r.ok && !("keepQuote" in r), `${want.length} characters: the returned quote is saved`);
    }
  }
}

// --- English over the route's 500 characters (#1596) ------------------------
{
  console.log("\n[Case] a long selection from several verses is cut at a word's end (#1596)");
  const long = (g) => Array.from({ length: 60 }, (_, i) => `${g}word${i}`).join(" ");
  const row = (bv, v, g) => mk(v, null, vo(`\\id ZEC\n\\c 1\n\\v 1 ${Z(1, 1, g)}\n`)["1"], bv, null);
  const data = { verses: {
    UHB: uhb,
    ULT: { 1: row("ULT", 1, long("L")), 2: row("ULT", 2, long("M")) },
    UST: { 1: row("UST", 1, long("S")), 2: row("UST", 2, long("T")) },
  } };
  const r = buildTnQuickRequest({ ...note(1), ref_raw: "1:1-2", quote: `${YHWH} & ${YHWH}` }, data);
  assert(r.ok && r.request.ref.verses?.length === 2, "both verses sent");
  for (const [side, full] of [["ult", `${long("L")} ${long("M")}`], ["ust", `${long("S")} ${long("T")}`]]) {
    const got = r.ok ? r.request[side].selection : "";
    assert(got.length <= 500 && got.length > 480 && `${full} `.startsWith(`${got} `), `${side}: whole words only (${got.length} characters, …${got.slice(-9)})`);
  }
}

// --- Which quote a draft saves (#1595) --------------------------------------
// The Worker answers in Unicode NFC; the UHB and en_tn keep an older mark
// order. The words are ZEC 1:15.
{
  console.log("\n[Case] the note's own quote is saved when nothing in it was fixed (#1595)");
  const eq = (got, want, label) => assert(got === want, got === want ? label : `${label} (got ${JSON.stringify(got)})`);
  // The UHB puts the dagesh (U+05BC) before the vowel; NFC puts it after.
  const zec = ["אֲנִ֣י", "קֹצֵ֔ף", "עַל", "הַ⁠גּוֹיִ֖ם", "הַ⁠שַּֽׁאֲנַנִּ֑ים"]
    .map((w) => nfc(w).replace(/([\u05B0-\u05BB])(\u05BC)/g, "$2$1"));
  const row = (bv, body) => mk(1, null, vo(`\\id ZEC\n\\c 1\n\\v 1 ${body}\n`)["1"], bv, null);
  const target = (bv) => row(bv, zec.map((w, i) =>
    `\\zaln-s |x-strong="H${i + 1}" x-lemma="${w}" x-morph="He,Np" x-occurrence="1" x-occurrences="1" x-content="${w}"\\*\\w e${i}|x-occurrence="1" x-occurrences="1"\\w*\\zaln-e\\*`).join(" "));
  const data = { verses: {
    UHB: { 1: row("UHB", zec.map((w, i) => `\\w ${w}|lemma="${w}" strong="H${i + 1}" x-morph="He,Np"\\w*`).join(" ")) },
    ULT: { 1: target("ULT") },
    UST: { 1: target("UST") },
  } };
  const build = (quote) => buildTnQuickRequest({ ...note(1), quote }, data);
  const own = `${zec[3]} ${zec[4]}`;
  assert(own !== nfc(own), "the fixture is not in NFC order");

  eq(quoteToSave(own, build(own), nfc(own)), own, "UHB-order quote: its own bytes");
  eq(quoteToSave(nfc(own), build(nfc(own)), nfc(own)), nfc(own), "a quote already in NFC stays in NFC");
  const maqaf = `${zec[2]}\u05BE${zec[3]}`;
  eq(quoteToSave(maqaf, build(maqaf), nfc(maqaf)), maqaf, "maqaf-joined quote: its own bytes");
  const spaced = ` ${zec[0]} &  ${zec[4]} `;
  eq(quoteToSave(spaced, build(spaced), nfc(`${zec[0]} & ${zec[4]}`)), spaced, "stray spaces are not a reason to rewrite it");

  const unmarked = `${zec[0]} ${zec[3]}`;
  const fixed = nfc(`${zec[0]} & ${zec[3]}`);
  eq(quoteToSave(unmarked, build(unmarked), fixed), fixed, "a gap the Worker added is saved");
  const dots = `${zec[0]} … ${zec[3]}`;
  eq(nfc(quoteToSave(dots, build(dots), fixed)), fixed, "an old gap marker still becomes ' & '");

  eq(quoteToSave("e3 e4", build("e3 e4"), nfc(own)), own, "typed English: the source verse's own bytes");
  const long = Array(40).fill(own).join(" ");
  const cut = build(long);
  assert(cut.ok && !!cut.keepQuote, "a long quote is cut to send");
  eq(quoteToSave(long, cut, nfc(cut.request.hebrewGuess)), long, "a long quote: whole, in its own bytes");
}

if (failed) {
  console.error(`\n${failed} failure(s)`);
  process.exit(1);
}
console.log("\nall tnQuickRequest tests passed");
