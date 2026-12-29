// The quote Suggest sends back is saved over the note's quote, so
// normalizeHebrewQuote must not change one that already matches its verse
// (#1588). Verse words are real UGNT/UHB text.

import { normalizeHebrewQuote } from "./tnQuickChecks.ts";

let failed = 0;
function eq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    console.error(`FAIL: ${msg}\n    expected ${JSON.stringify(expected)}\n    got      ${JSON.stringify(actual)}`);
    failed++;
  } else {
    console.log(`  ok: ${msg}`);
  }
}
const nfc = (s) => s.normalize("NFC");
const words = (s) => s.split(" ");

const JN3_1_3 = words("ἐχάρην γὰρ λείαν ἐρχομένων ἀδελφῶν καὶ μαρτυρούντων σου τῇ ἀληθείᾳ καθὼς σὺ ἐν ἀληθείᾳ περιπατεῖς");
const JN3_1_11 = words("ἀγαπητέ μὴ μιμοῦ τὸ κακὸν ἀλλὰ τὸ ἀγαθόν ὁ ἀγαθοποιῶν ἐκ τοῦ Θεοῦ ἐστιν ὁ κακοποιῶν οὐχ ἑώρακεν τὸν Θεόν");
const TIT_1_7 = words("δεῖ γὰρ τὸν ἐπίσκοπον ἀνέγκλητον εἶναι ὡς Θεοῦ οἰκονόμον μὴ αὐθάδη μὴ ὀργίλον μὴ πάροινον μὴ πλήκτην μὴ αἰσχροκερδῆ");
const ZEC_1_13 = words("וַ⁠יַּ֣עַן יְהוָ֗ה אֶת הַ⁠מַּלְאָ֛ךְ הַ⁠דֹּבֵ֥ר בִּ֖⁠י דְּבָרִ֣ים טוֹבִ֑ים דְּבָרִ֖ים נִחֻמִֽים");
const ZEC_1_15 = words("וְ⁠קֶ֤צֶף גָּדוֹל֙ אֲנִ֣י קֹצֵ֔ף עַל הַ⁠גּוֹיִ֖ם הַ⁠שַּֽׁאֲנַנִּ֑ים אֲשֶׁ֤ר אֲנִי֙ קָצַ֣פְתִּי מְּעָ֔ט וְ⁠הֵ֖מָּה עָזְר֥וּ לְ⁠רָעָֽה");

const check = (label, quote, verse, expected, status = "ok", warned = []) => {
  const r = normalizeHebrewQuote(quote, verse);
  eq([r.quote, r.status, r.warnings.map((w) => w.detail)], [nfc(expected), status, warned], label);
};
const unchanged = (label, quote, verse) => check(label, quote, verse, quote);

// ── A quote that matches the verse comes back unchanged ─────────────────────
unchanged("3JN 1:3 second copy of ἀληθείᾳ", "σὺ ἐν ἀληθείᾳ περιπατεῖς", JN3_1_3);
unchanged("3JN 1:3 a real gap", "τῇ ἀληθείᾳ & ἀληθείᾳ", JN3_1_3);
unchanged("TIT 1:7 third μὴ", "μὴ πάροινον", TIT_1_7);
unchanged("ZEC 1:13 second copy of a Hebrew word", "דְּבָרִ֖ים נִחֻמִֽים", ZEC_1_13);
unchanged("ZEC 1:15 a real gap in Hebrew", "אֲנִ֣י קֹצֵ֔ף & אֲנִי֙ קָצַ֣פְתִּי", ZEC_1_15);
unchanged("an ' & ' between neighbouring words stays", "ἐν & ἀληθείᾳ", JN3_1_3);
check("decomposed Greek is only recomposed", "σὺ ἐν ἀληθείᾳ περιπατεῖς".normalize("NFD"), JN3_1_3, "σὺ ἐν ἀληθείᾳ περιπατεῖς");

unchanged("a verse-end mark (׃) still matches its word", "דְּבָרִ֖ים נִחֻמִֽים׃", ZEC_1_13);

// ── A trailing maqaf (the Hebrew hyphen) stays (#1595) ──────────────────────
const ISA_10_12 = words("אֶפְקֹ֗ד עַל פְּרִי גֹ֨דֶל֙ לְבַ֣ב מֶֽלֶךְ אַשּׁ֔וּר");
const ISA_22_11 = words("וְ⁠לֹ֤א הִבַּטְתֶּם֙ אֶל עֹשֶׂ֔י⁠הָ וְ⁠יֹצְרָ֥⁠הּ מֵֽ⁠רָח֖וֹק לֹ֥א רְאִיתֶֽם");
unchanged("ISA 10:12 maqaf ends the quote", "פְּרִי־", ISA_10_12);
unchanged("ISA 22:11 maqaf before a space", "הִבַּטְתֶּם֙ אֶל־ עֹשֶׂ֔י⁠הָ", ISA_22_11);
unchanged("maqaf before a real gap", "עַל־ & גֹ֨דֶל֙", ISA_10_12);
unchanged("maqaf starts a part", "עַל & ־גֹ֨דֶל֙", ISA_10_12);
check("maqaf stays when a gap is added", "עַל־ גֹ֨דֶל֙", ISA_10_12, "עַל־ & גֹ֨דֶל֙");

// ── Greek punctuation: ignored to match, kept in the quote ──────────────────
unchanged("3JN 1:11 comma inside", "μὴ μιμοῦ τὸ κακὸν, ἀλλὰ τὸ ἀγαθόν", JN3_1_11);
unchanged("3JN 1:11 stop between sentences", "τὸ ἀγαθόν. ὁ ἀγαθοποιῶν", JN3_1_11);
unchanged("comma before a real gap", "κακὸν, & ἀγαθόν.", JN3_1_11);

// ── A quote missing its ' & ' gets the fewest gaps, not the first matches ───
check("one gap, not two", "ἐχάρην ἐν ἀληθείᾳ περιπατεῖς", JN3_1_3, "ἐχάρην & ἐν ἀληθείᾳ περιπατεῖς");
check("a missing gap is added beside a given one", "γὰρ & μαρτυρούντων τῇ ἀληθείᾳ", JN3_1_3, "γὰρ & μαρτυρούντων & τῇ ἀληθείᾳ");
check("a given ' & ' with nothing between goes when the quote needs fixing", "ἐχάρην & γὰρ ἀδελφῶν", JN3_1_3, "ἐχάρην γὰρ & ἀδελφῶν");

// ── Words the verse doesn't have, or has in another order ───────────────────
check("unknown word: warned, neighbours joined as given", "σὺ ἐν λόγος & περιπατεῖς", JN3_1_3, "σὺ ἐν λόγος & περιπατεῖς", "partial_match", ["λόγος"]);
{
  // A note on several verses is checked against its first verse only, so the
  // rest of its quote can't be measured: small words of verse 44 match verse 43.
  const MRK_10_43 = words("οὐχ οὕτως δέ ἐστιν ἐν ὑμῖν ἀλλ’ ὃς ἂν θέλῃ μέγας γενέσθαι ἐν ὑμῖν ἔσται ὑμῶν διάκονος");
  check(
    "MRK 10:43-44 gets no gap from a verse it can't be measured against",
    "ὃς ἂν θέλῃ μέγας γενέσθαι ἐν ὑμῖν, ἔσται ὑμῶν διάκονος; καὶ ὃς ἂν θέλῃ ἐν ὑμῖν εἶναι πρῶτος, ἔσται πάντων δοῦλος",
    MRK_10_43,
    "ὃς ἂν θέλῃ μέγας γενέσθαι ἐν ὑμῖν, ἔσται ὑμῶν διάκονος; καὶ ὃς ἂν θέλῃ ἐν ὑμῖν εἶναι πρῶτος, ἔσται πάντων δοῦλος",
    "partial_match",
    ["καὶ", "εἶναι", "πρῶτος,", "πάντων", "δοῦλος"],
  );
}
check("a mark that isn't a word leaves its neighbours joined", "σὺ ׀ ἐν ἀληθείᾳ", JN3_1_3, "σὺ ׀ ἐν ἀληθείᾳ", "partial_match", ["׀"]);
check("out of order: joined with a space", "περιπατεῖς σὺ ἐν", JN3_1_3, "περιπατεῖς σὺ ἐν");
check("more copies than the verse has", "λείαν λείαν", JN3_1_3, "λείαν λείαν");
check("no word in the verse", "λόγος & Θεός", JN3_1_3, "λόγος & Θεός", "no_words_match", ["λόγος", "Θεός"]);

// ── Cost: the longest quote the route accepts, every word repeated ──────────
{
  const quote = Array(250).fill("ὁ").join(" ");
  const started = performance.now();
  normalizeHebrewQuote(quote, Array(600).fill("ὁ"));
  const ms = performance.now() - started;
  eq(ms < 1000, true, `250 copies of one word against 600 (${ms.toFixed(0)} ms)`);
}

if (failed) {
  console.error(`\n${failed} failure(s)`);
  process.exit(1);
}
console.log("\ntnQuickChecks: all passed");
