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
import { buildTnQuickRequest } from "./tnQuickRequest.ts";
import { nfc } from "./hebrew.ts";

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

if (failed) {
  console.error(`\n${failed} failure(s)`);
  process.exit(1);
}
console.log("\nall tnQuickRequest tests passed");
