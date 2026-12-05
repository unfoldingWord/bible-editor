import { lostWordsStillBare } from "./alignmentAttentionFilter.ts";

let failed = 0;
function assert(ok, msg) {
  if (!ok) {
    failed++;
    console.error("FAIL:", msg);
  }
}

const w = (text) => ({ type: "word", tag: "w", text, occurrence: "1", occurrences: "1" });
const t = (text) => ({ type: "text", text });
const zaln = (content, children) => ({
  type: "milestone",
  tag: "zaln",
  strong: "H0935",
  occurrence: "1",
  occurrences: "1",
  content,
  children,
});
const json = (verseObjects) => JSON.stringify({ verseObjects });

// EZK 33:21 ULT shapes from prod edit_log (v4 then v5): the nightly export
// flagged "came" as lost; a translator re-aligned it to בָּא the same day.
const bare = json([zaln("הַ⁠פָּלִ֧יט", [w("the"), t(" "), w("fugitive")]), t(" "), w("came"), t(" "), zaln("אֵלַ֨⁠י", [w("to")])]);
const fixed = json([zaln("הַ⁠פָּלִ֧יט", [w("the"), t(" "), w("fugitive")]), t(" "), zaln("בָּא", [w("came")]), t(" "), zaln("אֵלַ֨⁠י", [w("to")])]);

{
  console.log("[alignmentAttentionFilter] a lost word that is still bare keeps the flag");
  assert(lostWordsStillBare(bare, ["came"]) === true, "bare 'came' is still lost");
}
{
  console.log("[alignmentAttentionFilter] a re-aligned word drops the flag");
  assert(lostWordsStillBare(fixed, ["came"]) === false, "aligned 'came' is fixed");
}
{
  console.log("[alignmentAttentionFilter] any one lost word still bare keeps the flag");
  assert(lostWordsStillBare(fixed, ["came", "to", "fugitive"]) === false, "all aligned");
  const partly = json([zaln("בָּא", [w("came")]), t(" "), w("to")]);
  assert(lostWordsStillBare(partly, ["came", "to"]) === true, "'to' still bare");
}
{
  console.log("[alignmentAttentionFilter] a lost word edited out of the verse counts as resolved");
  const reworded = json([zaln("בָּא", [w("arrived")])]);
  assert(lostWordsStillBare(reworded, ["came"]) === false, "word no longer present");
}
{
  console.log("[alignmentAttentionFilter] a lost word replaced by a bare word keeps the flag");
  const rewordedBare = json([w("arrived"), t(" "), zaln("אֵלַ֨⁠י", [w("to")])]);
  assert(lostWordsStillBare(rewordedBare, ["came"]) === true, "replacement word is unaligned");
}
{
  console.log("[alignmentAttentionFilter] same word aligned once and bare once keeps the flag");
  const twice = json([zaln("בָּא", [w("came")]), t(" "), w("came")]);
  assert(lostWordsStillBare(twice, ["came"]) === true, "a bare occurrence remains");
}
{
  console.log("[alignmentAttentionFilter] NFC-insensitive match");
  const decomposed = "café";
  const composed = "café";
  assert(lostWordsStillBare(json([w(decomposed)]), [composed]) === true, "NFD bare word matches NFC lost word");
}
{
  console.log("[alignmentAttentionFilter] no evidence to re-check keeps the flag");
  assert(lostWordsStillBare(null, ["came"]) === true, "missing verse row");
  assert(lostWordsStillBare("{not json", ["came"]) === true, "unparseable content");
  assert(lostWordsStillBare(json([]), ["came"]) === true, "verse with no words at all");
  assert(lostWordsStillBare(fixed, []) === true, "no lost words recorded");
}

if (failed > 0) {
  console.error(`${failed} assertion(s) failed`);
  process.exit(1);
}
console.log("alignmentAttentionFilter: all passed");
