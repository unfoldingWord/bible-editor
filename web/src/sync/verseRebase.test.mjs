// Tests for web/src/sync/verseRebase.ts — rebasing a verse PATCH op onto a
// newer server row before re-arming it (issue #564).
//
// The defect: outbox.resolveConflict and threadVersionToSiblings re-armed a
// verse op by bumping expectedVersion and re-sending the op's content
// VERBATIM. That content was diffed from a baseline older than the server
// row, so a genuinely concurrent save produced one of two bad outcomes:
//   - stale content DROPS alignments the server row has → the server's
//     guardBlocksSave refuses and the translator can only discard the edit;
//   - stale content CARRIES alignments/text the server moved past → 200,
//     silently reverting the other party's work.
//
// rebaseVersePatch re-applies the op's TEXT INTENT onto the server's current
// tree via smartEditVerse instead. These tests pin both directions from the
// issue: (a) the rebase preserves the server's concurrent alignments while
// applying the text edit, and (b) content that genuinely drops server
// alignments is still refused truthfully — the guard predicate fires on it
// (the server-side backstop is unchanged; when the rebase falls back to
// verbatim, that refusal is exactly what the translator sees).
//
// Run from web/:
//   node --experimental-strip-types --no-warnings src/sync/verseRebase.test.mjs

import assert from "node:assert/strict";
import { rebaseVersePatch } from "./verseRebase.ts";
import { smartEditVerse } from "../lib/replace.ts";
import { analyzeAlignmentDelta, guardBlocksSave } from "../lib/alignmentDelta.ts";
import { extractEditableText } from "../lib/usfm.ts";

let passed = 0;
const check = (cond, msg) => {
  assert.ok(cond, msg);
  console.log(`  ok: ${msg}`);
  passed++;
};

// Fixture helpers — same shapes as lib/replace.test.mjs.
const w = (text, occ = "1", occs = "1") => ({ text, tag: "w", type: "word", occurrence: occ, occurrences: occs });
const t = (text) => ({ type: "text", text });
const zaln = (strong, children) => ({
  tag: "zaln", type: "milestone", strong, lemma: "x", morph: "x",
  occurrence: "1", occurrences: "1", content: "x", children, endTag: "zaln-e\\*",
});

// [word text, zaln source chain (strongs, ">"-joined) or null] in document order.
function wordSources(content) {
  const out = [];
  const walk = (nodes, chain) => {
    for (const n of nodes ?? []) {
      if (!n || typeof n !== "object") continue;
      const isZ = n.type === "milestone" && n.tag === "zaln";
      const next = isZ ? [...chain, n.strong] : chain;
      if (n.type === "word" && n.tag === "w") out.push([n.text, next.join(">") || null]);
      if (Array.isArray(n.children)) walk(n.children, next);
    }
  };
  walk(content?.verseObjects ?? content, []);
  return out;
}
const sourceOf = (content, word) => (wordSources(content).find(([tx]) => tx === word) ?? [])[1] ?? null;

// ── Direction (a): rebase preserves the server's concurrent alignments ──────
//
// Timeline: op's baseline had "clearly" UNALIGNED; the user edited sees→saw.
// Concurrently another party aligned "clearly" (H3) on the server. Verbatim
// re-send would drop H3 → refused (`unexpected_alignment_loss`); the rebase
// applies the text edit onto the server tree so "clearly" keeps H3.
{
  console.log("\n[a] Rebase applies the text edit while keeping the server's concurrent alignment");
  const server = { verseObjects: [zaln("H1", [w("he")]), t(" "), zaln("H2", [w("sees")]), t(" "), zaln("H3", [w("clearly")])] };
  const stale = { verseObjects: [zaln("H1", [w("he")]), t(" "), w("saw"), t(" "), w("clearly")] };

  // Pre-fix repro: the verbatim content is exactly what the server guard
  // refuses — this is also direction (b)'s truth-check: whenever the rebase
  // has to fall back to verbatim, alignment-dropping content is still refused.
  const verbatimDelta = analyzeAlignmentDelta(server, stale);
  check(
    guardBlocksSave(verbatimDelta, "text_edit") === true,
    "verbatim stale content drops the server's H3 → guard refuses (the pre-#564 dead end / the truthful refusal when rebase falls back)",
  );
  check(
    verbatimDelta.unexpectedLosses.some((l) => l.text === "clearly"),
    "the verbatim refusal names the collaterally-dropped word",
  );

  const out = rebaseVersePatch({ content: stale, plain_text: "he saw clearly", alignment_intent: "text_edit" }, server);
  check(out.kind === "rebased", "text_edit op rebases");
  check(extractEditableText(out.patch.content) === "he saw clearly", "the op's text edit (sees→saw) is applied");
  check(sourceOf(out.patch.content, "clearly") === "H3", "the server's concurrent alignment on 'clearly' survives");
  check(sourceOf(out.patch.content, "he") === "H1", "untouched 'he' keeps its alignment");
  check(out.patch.plain_text === "he saw clearly", "plain_text is recomputed from the rebased tree");
  check(
    guardBlocksSave(analyzeAlignmentDelta(server, out.patch.content), "text_edit") === false,
    "the rebased content passes the server guard (previously-refused save now lands)",
  );
}

// ── Direction (b), quiet twin: stale content must not RESURRECT alignments
// (or text) the server row moved past ──────────────────────────────────────
//
// Timeline: op's baseline had "he" aligned (H1); the server has since
// unaligned it. The op's text edit is clearly→plainly. Verbatim re-send
// would 200 and silently re-add H1, reverting the other party's work; the
// rebase starts from the server tree, so "he" stays bare.
{
  console.log("\n[b] Rebase does not resurrect alignments the server dropped");
  const server = { verseObjects: [w("he"), t(" "), zaln("H2", [w("sees")]), t(" "), w("clearly")] };
  const stale = { verseObjects: [zaln("H1", [w("he")]), t(" "), zaln("H2", [w("sees")]), t(" "), w("plainly")] };
  const out = rebaseVersePatch({ content: stale, alignment_intent: "text_edit" }, server);
  check(out.kind === "rebased", "text_edit op rebases");
  check(extractEditableText(out.patch.content) === "he sees plainly", "the op's text edit (clearly→plainly) is applied");
  check(sourceOf(out.patch.content, "he") === null, "'he' stays unaligned — the server's removal is respected");
  check(sourceOf(out.patch.content, "sees") === "H2", "'sees' keeps the alignment both sides agree on");
}

// ── Text already identical: the op adopts the server tree wholesale ────────
//
// The purest quiet-twin fix: with no text delta left to apply, the rebased
// content IS the server's — a stale resend can no longer revert the server's
// alignment state under a clean If-Match.
{
  console.log("\n[c] Same text → rebase adopts the server's tree (no stale-alignment resend)");
  const server = { verseObjects: [w("he"), t(" "), zaln("H2", [w("sees")]), t(" "), w("plainly")] };
  const stale = { verseObjects: [zaln("H1", [w("he")]), t(" "), zaln("H2", [w("sees")]), t(" "), w("plainly")] };
  const out = rebaseVersePatch({ content: stale, alignment_intent: "text_edit" }, server);
  check(out.kind === "rebased", "same-text op still rebases");
  check(
    JSON.stringify(wordSources(out.patch.content)) === JSON.stringify(wordSources(server)),
    "rebased word alignments equal the server's exactly",
  );
}

// ── alignment_edit ops: structure is the intent, so no text-space rebase ───
{
  console.log("\n[d] alignment_edit: verbatim on same text, refuse_thread across a text change");
  const opContent = { verseObjects: [zaln("H1", [w("he")]), t(" "), zaln("H2", [w("sees")]), t(" "), w("plainly")] };
  const serverSameText = { verseObjects: [w("he"), t(" "), w("sees"), t(" "), w("plainly")] };
  const serverNewText = { verseObjects: [w("he"), t(" "), w("saw"), t(" "), w("plainly")] };
  check(
    rebaseVersePatch({ content: opContent, alignment_intent: "alignment_edit" }, serverSameText).kind === "verbatim",
    "text unchanged → the alignment work re-sends verbatim (last-write-wins on alignment)",
  );
  check(
    rebaseVersePatch({ content: opContent, alignment_intent: "alignment_edit" }, serverNewText).kind === "refuse_thread",
    "text changed → refuse to auto-thread (a verbatim resend would silently revert the text, guard-exempt)",
  );
}

// ── confirmed_text_edit: rebases like text_edit, keeps its own intent ──────
//
// Issue #575: the escalated "Save anyway" flow (Shell.tsx's pendingAlignmentLoss
// confirm) re-enqueues a text edit with alignment_intent "confirmed_text_edit"
// rather than "alignment_edit" — its intent is the TEXT, not an alignment
// structure. rebaseVersePatch has no special-case branch for it, so it falls
// through to the same text-space rebase as text_edit (unlike alignment_edit,
// which is intentionally NOT rebased in text space — see [d] above). The
// rebased patch must also keep the guard-exempt intent, so a still-colliding
// rebase lands as the user already confirmed rather than tripping the guard
// again on the server.
{
  console.log("\n[d2] confirmed_text_edit rebases like text_edit and preserves its intent");
  const server = { verseObjects: [zaln("H1", [w("he")]), t(" "), zaln("H2", [w("sees")]), t(" "), zaln("H3", [w("clearly")])] };
  const stale = { verseObjects: [zaln("H1", [w("he")]), t(" "), w("saw"), t(" "), w("clearly")] };
  const out = rebaseVersePatch(
    { content: stale, plain_text: "he saw clearly", alignment_intent: "confirmed_text_edit" },
    server,
  );
  check(out.kind === "rebased", "confirmed_text_edit op rebases (not refuse_thread/verbatim like alignment_edit)");
  check(extractEditableText(out.patch.content) === "he saw clearly", "the op's text edit (sees→saw) is applied");
  check(sourceOf(out.patch.content, "clearly") === "H3", "the server's concurrent alignment on 'clearly' survives");
  check(
    out.patch.alignment_intent === "confirmed_text_edit",
    "the rebased patch keeps the confirmed_text_edit intent (guard-exempt if it still collides)",
  );
}

// ── Hebrew: combining-mark order is not a text change ──────────────────────
//
// UHB stores consonant-DAGESH-vowel; NFC canonical order puts the vowel
// first. Same text to a translator — the alignment_edit gate must compare
// via nfc() or every UHB-order verse would spuriously refuse_thread.
{
  console.log("\n[e] Hebrew combining-mark order compares equal via nfc()");
  const legacy = String.fromCharCode(0x05d1, 0x05bc, 0x05b4); // bet, dagesh, hiriq (UHB order)
  const canon = legacy.normalize("NFC"); // bet, hiriq, dagesh
  assert.notEqual(legacy, canon, "fixture sanity: the raw byte orders differ");
  const server = { verseObjects: [zaln("H1", [w(canon)])] };
  const stale = { verseObjects: [zaln("H1", [w(legacy)])] };
  check(
    extractEditableText(server) !== extractEditableText(stale),
    "raw editable texts differ (byte order)",
  );
  check(
    rebaseVersePatch({ content: stale, alignment_intent: "alignment_edit" }, server).kind === "verbatim",
    "alignment_edit across a pure mark-order difference is NOT treated as a text change",
  );
}

// ── Hebrew, text path: mark-order-only difference must not run the engine ──
//
// smartEditVerse's own no-op branch compares RAW strings, so a UHB-order op
// against an NFC-order server row would look like a real edit to it. The
// rebase's nfc gate short-circuits first, adopting the server tree wholesale
// — no phantom diff, no mark churn on untouched words.
{
  console.log("\n[e2] text_edit across a pure mark-order difference adopts the server tree");
  const legacy = String.fromCharCode(0x05d1, 0x05bc, 0x05b4); // bet, dagesh, hiriq (UHB order)
  const canon = legacy.normalize("NFC"); // bet, hiriq, dagesh
  const server = { verseObjects: [zaln("H1", [w(canon)])] };
  const stale = { verseObjects: [w(legacy)] }; // stale baseline had it unaligned too
  const out = rebaseVersePatch({ content: stale, alignment_intent: "text_edit" }, server);
  check(out.kind === "rebased", "text_edit op with nfc-equal text still rebases");
  check(
    JSON.stringify(out.patch.content) === JSON.stringify(server),
    "the server tree is adopted byte-for-byte (alignment and mark order both the server's)",
  );
}

// ── Conservative fall-throughs ──────────────────────────────────────────────
{
  console.log("\n[f] Non-rebasable shapes fall back to verbatim");
  const content = { verseObjects: [zaln("H1", [w("he")])] };
  check(
    rebaseVersePatch({ content, alignment_intent: "section_edit" }, content).kind === "verbatim",
    "section_edit stays verbatim (\\s edits are invisible to the text-space rebase)",
  );
  check(
    rebaseVersePatch({ plain_text: "x" }, content).kind === "verbatim",
    "a patch without content has nothing to rebase",
  );
  check(
    rebaseVersePatch({ content }, undefined).kind === "verbatim",
    "no server content → verbatim (pre-#564 behavior; the server guard remains the backstop)",
  );
}

// ── Engine robustness under rebase: multi-region edits + reassembly-
// disqualifying shapes still keep untouched alignments ──────────────────────
//
// Two separated word edits with a split-unit word ("Yahweh"+"’s" under one
// milestone) present — the shape that disqualifies the occurrence-keyed
// reassembly tier (ZEC 9:1 class). The remaining tiers must still keep the
// untouched middle word aligned; if the engine ever regresses to flattening
// here, the rebased save would start tripping the guard — truthfully, but
// this pins that today it does not have to.
{
  console.log("\n[g] Split-unit + two separated edits: untouched word keeps the server's alignment");
  const server = {
    verseObjects: [
      zaln("H0", [w("Yahweh"), t("’s")]), t(" "),
      zaln("H2", [w("word")]), t(" "),
      zaln("H3", [w("came")]), t(" "),
      zaln("H4", [w("here")]),
    ],
  };
  const stale = {
    verseObjects: [
      zaln("H0", [w("Yahweh"), t("’s")]), t(" "),
      w("speech"), t(" "), w("came"), t(" "), w("there"),
    ],
  };
  const out = rebaseVersePatch({ content: stale, alignment_intent: "text_edit" }, server);
  check(out.kind === "rebased", "rebases despite the reassembly-disqualifying split-unit word");
  check(extractEditableText(out.patch.content) === "Yahweh’s speech came there", "both separated edits applied");
  check(sourceOf(out.patch.content, "came") === "H3", "untouched 'came' keeps its server alignment");
  check(
    guardBlocksSave(analyzeAlignmentDelta(server, out.patch.content), "text_edit") === false,
    "the rebased content passes the guard",
  );
}

// ── #1273: a curled op rebased onto a server tree that still has ' ───────────
//
// Text saves curl straight quotes, so a queued op carries `baby’s` while the
// server row (stored data, an aligner save, an old-build tab) can still hold
// the aligned word as `baby's`. Diffing raw ' against ’ made the engine treat
// the untouched word as edited and drop its alignment, and the guard does not
// catch it (the LCS skips words whose text changed).
{
  console.log("\n[#1273] Rebasing a curled op onto a straight-quote server tree keeps the word aligned");
  const server = {
    verseObjects: [
      zaln("H1", [w("the")]), t(" "), zaln("H2", [w("baby's")]), t(" "), zaln("H3", [w("toy")]), t(" "),
      zaln("H4", [w("was")]), t(" "), zaln("H5", [w("red")]), t("."),
    ],
  };
  // The op's own edit: "very" added before "red"; its tree is already curled.
  const op = {
    verseObjects: [
      zaln("H1", [w("the")]), t(" "), zaln("H2", [w("baby’s")]), t(" "), zaln("H3", [w("toy")]), t(" "),
      zaln("H4", [w("was")]), t(" "), w("very"), t(" "), zaln("H5", [w("red")]), t("."),
    ],
  };
  const out = rebaseVersePatch({ content: op, alignment_intent: "text_edit" }, server);
  check(out.kind === "rebased", "rebased");
  check(extractEditableText(out.patch.content) === "the baby’s toy was very red.", "op text applied, curled");
  check(sourceOf(out.patch.content, "baby’s") === "H2", "baby’s keeps its H2 alignment");
  check(sourceOf(out.patch.content, "was") === "H4" && sourceOf(out.patch.content, "toy") === "H3", "words between keep theirs");

  // An op queued by an older build (straight quote still in its tree) matches too.
  const oldOp = { verseObjects: [...op.verseObjects] };
  oldOp.verseObjects[2] = zaln("H2", [w("baby's")]);
  const out2 = rebaseVersePatch({ content: oldOp, alignment_intent: "text_edit" }, server);
  check(sourceOf(out2.patch.content, "baby’s") === "H2", "an old-build straight-quote op also keeps the alignment (curled)");

  // Restores are tagged alignment_edit and must never be curled.
  const restore = rebaseVersePatch({ content: server, alignment_intent: "alignment_edit" }, server);
  check(restore.kind === "verbatim", "an alignment_edit (restore) op is still sent verbatim");
}

// A rebase the engine refuses beside a `\sp` label written as words (#1350):
// it hands back the server tree, and rebasing to that would drop the queued
// edit silently. refuse_thread: the automatic thread path (outbox.ts
// threadVersionToSiblings) leaves the op on its old version, so it 409s and
// the conflict prompt asks; the user's resolve sends it as is (my edit wins).
// Verbatim here would let the thread path re-send a stale tree with no prompt.
// The engine refuses an edit that removes the line marker a label sits before
// (here the op joined the two lines). A punctuation-only op rebases normally,
// the label kept before its \q1 (review H1).
{
  const label = () => ({ tag: "sp", nextChar: " ", children: [w("The"), t(" "), w("man"), t("\n")], endTag: "" });
  const server = { verseObjects: [zaln("H1", [w("A")]), t(" "), zaln("H2", [w("home")]), t(".\n"), label(), { tag: "q1", type: "quote" }, zaln("H3", [w("He")]), t(" "), zaln("H4", [w("ran")]), t(".")] };
  const joined = { verseObjects: [zaln("H1", [w("A")]), t(" "), zaln("H2", [w("home")]), t(" and "), label(), w("he"), t(" "), zaln("H4", [w("ran")]), t(".")] };
  const warn = console.warn;
  console.warn = () => {};
  try {
    check(smartEditVerse(server, extractEditableText(server), extractEditableText(joined)).labelRefused === true, "setup: the engine refuses this edit");
    const out = rebaseVersePatch({ content: joined }, server);
    check(out.kind === "refuse_thread", `an edit the engine refuses beside a word label is not threaded (got ${out.kind})`);
  } finally {
    console.warn = warn;
  }
  const punct = { verseObjects: [zaln("H1", [w("A")]), t(" "), zaln("H2", [w("home")]), t(";\n"), label(), { tag: "q1", type: "quote" }, zaln("H3", [w("He")]), t(" "), zaln("H4", [w("ran")]), t(".")] };
  const re = rebaseVersePatch({ content: punct }, server);
  const vos = re.patch?.content?.verseObjects ?? [];
  const li = vos.findIndex((n) => n.tag === "sp");
  check(re.kind === "rebased" && extractEditableText(re.patch.content) === extractEditableText(punct) && vos[li + 1]?.tag === "q1" && sourceOf(re.patch.content, "He") === "H3",
    `a punctuation-only op beside a word label rebases normally (got ${re.kind})`);
}

// The re-nesting window (review round 4 of #1350): one side of a rebase holds
// a word label nested (the import's shape), the other still flat (an empty
// `sp` then the label's words as body words: a tree stored or queued before
// the nest). Diffing them raw reads the label words as typed body text and
// copies them into the body. Both sides are nested before the diff.
{
  const nested = () => ({ tag: "sp", nextChar: " ", children: [w("The"), t(" "), w("man"), t("\n")], endTag: "" });
  const flat = () => [{ tag: "sp", nextChar: " " }, w("The"), t(" "), w("man"), t("\n")];
  const tree = (lbl, last) => ({ verseObjects: [zaln("H1", [w("A")]), t(" "), zaln("H2", [w("home")]), t(".\n"), ...lbl, { tag: "q1", type: "quote" }, zaln("H3", [w("He")]), t(" "), zaln("H4", [w(last)]), t(".")] });
  const bodyText = (c) => extractEditableText({ verseObjects: c.verseObjects.filter((n) => n.tag !== "sp") });
  const labelCount = (c) => JSON.stringify(c).split('"man"').length - 1;
  for (const [name, op, server] of [
    ["flat op onto a nested server", tree(flat(), "went"), tree([nested()], "ran")],
    ["nested op onto a flat server", tree([nested()], "went"), tree(flat(), "ran")],
  ]) {
    const out = rebaseVersePatch({ content: op }, server);
    const c = out.patch?.content;
    check(out.kind === "rebased" && c && extractEditableText(c) === "A home. \\q1 He went." && labelCount(c) === 1,
      `${name}: the edit lands, the label stays a label, once (got ${out.kind} ${c ? JSON.stringify(extractEditableText(c)) : ""} labels=${c ? labelCount(c) : "-"})`);
    check(c && !/man/.test(bodyText(c)), `${name}: no label word in the body`);
  }
}

// ── An acrostic heading written as words (#1599) ────────────────────────────
// An op queued before that fix holds the same flat tree, and its plain_text
// still has the letter. Rebased after a 409 it must not add the letter as a word.
{
  const qa = [{ tag: "qa", nextChar: " ", type: "quote" }, w("AYIN"), t("\n"), { tag: "q1", nextChar: " ", type: "quote" }];
  const row = (first, last) => ({ verseObjects: [first, t(" of the "), last, t(".\n"), ...qa] });
  const op = { content: row(zaln("H1", [w("midst")]), w("nations")), plain_text: "midst of the nations. AYIN", alignment_intent: "text_edit" };
  const server = row(w("midst"), zaln("H2", [w("peoples")]));
  const out = rebaseVersePatch(op, server);
  check(out.kind === "rebased" && out.patch.plain_text === "midst of the nations.", `queued op on a headed verse: the edit lands, the letter is no body word (got ${JSON.stringify(out.patch?.plain_text)})`);
  check(JSON.stringify(out.patch.content.verseObjects.slice(-4)) === JSON.stringify(qa), "queued op on a headed verse: the heading's nodes are untouched");
  const same = rebaseVersePatch({ ...op, content: row(w("midst"), w("peoples")) }, server);
  check(JSON.stringify(same.patch.content) === JSON.stringify(server), "queued op whose text the server already has: the server tree as it is");
}

console.log(`\nverseRebase: all ${passed} checks passed.`);
