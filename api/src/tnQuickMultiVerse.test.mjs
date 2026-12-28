// Suggest on a note covering several verses (#1590): the route checks the
// quote against every covered verse, and the prompt names them all. Real UGNT
// and UHB words; OpenRouter and D1 are stubs.

import { Hono } from "hono";
import { tnQuick } from "./tnQuick.ts";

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

const SOURCE = {
  "MRK 10:43": "οὐχ οὕτως δέ ἐστιν ἐν ὑμῖν ἀλλ’ ὃς ἂν θέλῃ μέγας γενέσθαι ἐν ὑμῖν ἔσται ὑμῶν διάκονος",
  "MRK 10:44": "καὶ ὃς ἂν θέλῃ ἐν ὑμῖν εἶναι πρῶτος ἔσται πάντων δοῦλος",
  "MRK 10:45": "καὶ γὰρ ὁ Υἱὸς τοῦ Ἀνθρώπου οὐκ ἦλθεν διακονηθῆναι ἀλλὰ διακονῆσαι",
  "2CH 30:16": "הַ⁠כֹּֽהֲנִים֙ זֹרְקִ֣ים אֶת הַ⁠דָּ֔ם מִ⁠יַּ֖ד הַ⁠לְוִיִּֽם",
  "2CH 30:17": "כִּי רַבַּ֥ת בַּ⁠קָּהָ֖ל אֲשֶׁ֣ר לֹא הִתְקַדָּ֑שׁוּ",
};
const loaded = [];
const env = {
  OPENROUTER_API_KEY: "test-key",
  DB: {
    prepare: () => ({
      bind: (...a) => ({
        first: async () => {
          const words = SOURCE[`${a[0]} ${a[1]}:${a[3]}`];
          if (a.length === 4) loaded.push(a[3]);
          return words
            ? { content_json: JSON.stringify({ verseObjects: words.split(" ").map((text) => ({ type: "word", text })) }) }
            : null;
        },
      }),
      first: async () => null, // no stored model: the default
    }),
  },
};
globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
let prompt = null;
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith("https://docs.google.com/")) {
    return new Response("ref,type,template\nfigs-parallelism,,These two clauses mean the same thing.");
  }
  prompt = JSON.parse(init.body).messages[1].content;
  return Response.json({ choices: [{ finish_reason: "stop", message: { content: "A note." } }], usage: {} });
};
const app = new Hono();
app.use("*", async (c, next) => {
  c.set("userId", 9);
  c.set("role", "editor");
  await next();
});
app.route("/", tnQuick);
console.log = ((log) => (m) => String(m).startsWith("[tn-quick]") || log(m))(console.log);
const draft = async (body) => {
  prompt = null;
  loaded.length = 0;
  const res = await app.request("/", { method: "POST", body: JSON.stringify(body) }, env);
  return { status: res.status, body: await res.json() };
};

const side = (label) => ({
  selection: `${label} phrase`,
  verse: `${label} text`,
  context: { prev5: [`${label} before`], next5: [`${label} after`] },
});
const MRK_QUOTE =
  "ὃς ἂν θέλῃ μέγας γενέσθαι ἐν ὑμῖν, ἔσται ὑμῶν διάκονος; καὶ ὃς ἂν θέλῃ ἐν ὑμῖν εἶναι πρῶτος, ἔσται πάντων δοῦλος";
const mrk = {
  ref: { book: "MRK", chapter: 10, verse: 43, verses: [43, 44] },
  issueType: "figs-parallelism",
  ult: side("ULT"),
  ust: side("UST"),
  hebrewGuess: MRK_QUOTE,
};
const withRef = (ref, over = {}) => ({ ...mrk, ...over, ref: { ...mrk.ref, ...ref } });

{
  const r = await draft(mrk);
  eq(r, { status: 200, body: { quote: nfc(MRK_QUOTE), note: "A note.", warnings: [] } }, "MRK 10:43-44: no unmatched words, quote unchanged");
  eq(prompt.split("\n")[0], "Reference: MRK 10:43-44 (Mark)", "the reference names both verses");
  eq(
    prompt.split("\n").filter((l) => l.startsWith("ULT v.")),
    ["ULT v. 42: ULT before", "ULT v. 43-44 [TARGET VERSES]: ULT text", "ULT v. 45: ULT after"],
    "context is numbered around both verses",
  );
}
{
  const quote = "הַ⁠כֹּֽהֲנִים֙ זֹרְקִ֣ים אֶת־הַ⁠דָּ֔ם מִ⁠יַּ֖ד הַ⁠לְוִיִּֽם׃ כִּי־רַבַּ֥ת בַּ⁠קָּהָ֖ל אֲשֶׁ֣ר לֹא־הִתְקַדָּ֑שׁוּ";
  const r = await draft({ ...mrk, ref: { book: "2CH", chapter: 30, verse: 16, verses: [16, 17] }, hebrewGuess: quote });
  eq(r.body, { quote: nfc(quote), note: "A note.", warnings: [] }, "2CH 30:16-17: the verse-end mark ׃ is not an unmatched word");
}
{
  // ref "10:43,45": neighbouring words of 43 and 45 have no gap between them.
  const quote = "ὑμῶν διάκονος καὶ γὰρ";
  const r = await draft(withRef({ verses: [43, 45] }, { hebrewGuess: quote }));
  eq([r.body.quote, r.body.warnings], [nfc(quote), []], "a note on verses with a gap is checked against those verses only");
}
{
  // A tab opened before this change sends no list: the first verse alone.
  const r = await draft(withRef({ verses: undefined }));
  eq(
    [r.status, r.body.quote, r.body.warnings.length],
    [200, nfc(MRK_QUOTE), 5],
    "without the list: checked against the first verse, quote still unchanged",
  );
  eq(prompt.split("\n")[0], "Reference: MRK 10:43 (Mark)", "and the prompt names that verse");
  eq(prompt.includes("ULT v. 43 [TARGET VERSE]: ULT text\nULT v. 44: ULT after"), true, "with today's labels");
}
{
  // The list never turns a request away, and never loads more than a bounded span.
  const r = await draft(withRef({ verses: Array.from({ length: 150 }, (_, i) => 43 + i) }));
  eq([r.status, loaded.length <= 20, loaded[0]], [200, true, 43], "a very long list is cut, not refused");
  for (const [label, verses] of [["empty", []], ["another verse", [7, 8]], ["not numbers", ["x"]], ["not a list", 5], ["out of order", [43, 42]]]) {
    const one = await draft(withRef({ verses }));
    eq([one.status, [...loaded], prompt.split("\n")[0]], [200, [43], "Reference: MRK 10:43 (Mark)"], `unusable list (${label}): the one verse`);
  }
}

if (failed) {
  console.error(`\n${failed} failure(s)`);
  process.exit(1);
}
console.log("\ntnQuickMultiVerse: all passed");
