// Smoke test for parseHash.ts. Run from web/:
//   node --experimental-strip-types --no-warnings src/lib/parseHash.test.mjs

import { parseHashString, stripCommentParam } from "./parseHash.ts";

let failed = 0;
function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    failed++;
  } else {
    console.log(`  ok: ${msg}`);
  }
}

const DEFAULT_BOOK = "OBA";

// --- plain book/chapter ---
{
  const loc = parseHashString("#/ZEC/5", DEFAULT_BOOK);
  assert(loc.book === "ZEC", "plain: book parsed");
  assert(loc.chapter === 5, "plain: chapter parsed");
  assert(loc.verse === 1, "plain: verse defaults to 1");
  assert(loc.commentId === undefined, "plain: no commentId");
}

// --- book/chapter/verse ---
{
  const loc = parseHashString("#/ZEC/5/3", DEFAULT_BOOK);
  assert(loc.book === "ZEC" && loc.chapter === 5 && loc.verse === 3, "book/chapter/verse parsed");
  assert(loc.commentId === undefined, "no commentId when absent");
}

// --- book/chapter/verse?c=12 (backward-compat: normal parse unaffected) ---
{
  const loc = parseHashString("#/ZEC/5/3?c=12", DEFAULT_BOOK);
  assert(loc.book === "ZEC" && loc.chapter === 5 && loc.verse === 3, "book/chapter/verse still correct with ?c=");
  assert(loc.commentId === 12, "commentId extracted as number");
}

// --- ?c= with garbage value ---
{
  const loc = parseHashString("#/ZEC/5/3?c=abc", DEFAULT_BOOK);
  assert(loc.commentId === undefined, "non-numeric c= ignored, not thrown");
}

// --- empty hash defaults ---
{
  const loc = parseHashString("", DEFAULT_BOOK);
  assert(loc.book === DEFAULT_BOOK && loc.chapter === 1 && loc.verse === 1, "empty hash falls back to defaults");
  assert(loc.commentId === undefined, "empty hash has no commentId");
}

// --- lowercase book uppercased ---
{
  const loc = parseHashString("#/zec/5", DEFAULT_BOOK);
  assert(loc.book === "ZEC", "lowercase book is uppercased");
}

// --- chapter with ?c= but no verse segment ---
{
  const loc = parseHashString("#/ZEC/5?c=7", DEFAULT_BOOK);
  assert(loc.book === "ZEC" && loc.chapter === 5, "chapter-only + ?c= parses book/chapter");
  assert(loc.verse === 1, "chapter-only + ?c= defaults verse to 1");
  assert(loc.commentId === 7, "chapter-only + ?c= extracts commentId");
}

// --- admin route ---
{
  const loc = parseHashString("#/admin", DEFAULT_BOOK);
  assert(loc.admin === true, "#/admin sets admin:true");
}
{
  const loc = parseHashString("#/admin/", DEFAULT_BOOK);
  assert(loc.admin === true, "#/admin/ sets admin:true");
}
{
  const loc = parseHashString("#/ADMIN", DEFAULT_BOOK);
  assert(loc.admin === true, "#/ADMIN (case-insensitive) sets admin:true");
}
{
  const loc = parseHashString("#/ZEC/5/3", DEFAULT_BOOK);
  assert(loc.admin === undefined, "#/ZEC/5/3 does not set admin");
}
{
  // A book code that merely starts with admin-ish text must still parse as
  // a book — the admin check only matches the whole "admin" segment.
  const loc = parseHashString("#/ADM/2", DEFAULT_BOOK);
  assert(loc.book === "ADM" && loc.chapter === 2, "#/ADM/2 parses as book ADM");
  assert(loc.admin === undefined, "#/ADM/2 does not set admin");
}

// ── note review route ──────────────────────────────────────────────────────
{
  const bare = parseHashString("#/review", DEFAULT_BOOK);
  assert(bare.review === true, "#/review sets review");
  assert(bare.book === DEFAULT_BOOK && bare.chapter === 1 && bare.verse === 1, "#/review uses defaults");
  const slash = parseHashString("#/review/", DEFAULT_BOOK);
  assert(slash.review === true && slash.book === DEFAULT_BOOK, "#/review/ sets review");
  const upper = parseHashString("#/REVIEW", DEFAULT_BOOK);
  assert(upper.review === true, "#/REVIEW is case-insensitive");
  const b = parseHashString("#/review/zec", DEFAULT_BOOK);
  assert(b.review === true && b.book === "ZEC" && b.chapter === 1, "#/review/zec upper-cases the book");
  const bc = parseHashString("#/review/ZEC/5", DEFAULT_BOOK);
  assert(bc.review === true && bc.book === "ZEC" && bc.chapter === 5 && bc.verse === 1, "#/review/ZEC/5 parses book and chapter");
  const bcs = parseHashString("#/review/ZEC/5/", DEFAULT_BOOK);
  assert(bcs.review === true && bcs.chapter === 5, "trailing slash is fine");
  assert(parseHashString("#/ZEC/5", DEFAULT_BOOK).review === undefined, "normal route does not set review");
  const bcv = parseHashString("#/review/ZEC/5/3", DEFAULT_BOOK);
  assert(bcv.review === true && bcv.book === "ZEC" && bcv.chapter === 5 && bcv.verse === 1, "#/review/ZEC/5/3 still parses as review; the verse is ignored");
  // A book code that merely starts with "review" stays a book.
  const rb = parseHashString("#/REVX/2", DEFAULT_BOOK);
  assert(rb.review === undefined && rb.book === "REVX", "REVX is a book, not the review route");
}

// ── stripCommentParam ──────────────────────────────────────────────────────
// Removing the deep-link param must never damage the path or other params.
assert(stripCommentParam("#/ZEC/5/3") === "#/ZEC/5/3", "no query: unchanged");
assert(stripCommentParam("#/ZEC/5/3?c=12") === "#/ZEC/5/3", "only c: query dropped entirely");
assert(stripCommentParam("#/ZEC/5/3?c=12&x=1") === "#/ZEC/5/3?x=1", "c first: separator repaired");
assert(stripCommentParam("#/ZEC/5/3?x=1&c=12") === "#/ZEC/5/3?x=1", "c last: other param kept");
assert(stripCommentParam("#/ZEC/5/3?x=1") === "#/ZEC/5/3?x=1", "no c: other params untouched");
assert(stripCommentParam("") === "", "empty hash: unchanged");
{
  // The round trip that matters: strip, then reparse — commentId must be gone
  // while the location survives. This is what lets the same alert be clicked twice.
  const loc = parseHashString(stripCommentParam("#/ZEC/5/3?c=12"), DEFAULT_BOOK);
  assert(loc.commentId === undefined, "round trip: commentId cleared");
  assert(loc.book === "ZEC" && loc.chapter === 5 && loc.verse === 3, "round trip: location preserved");
}

// --- review route: chapter below 1 parses to 1 ---
{
  assert(parseHashString("#/review/ZEC/0", DEFAULT_BOOK).chapter === 1, "review: chapter 0 parses to 1");
  const loc = parseHashString("#/review/ZEC/4", DEFAULT_BOOK);
  assert(loc.review === true && loc.book === "ZEC" && loc.chapter === 4, "review: chapter 4 unchanged");
}

if (failed) {
  console.error(`\n${failed} test(s) failed`);
  process.exit(1);
}
console.log("\nAll parseHash smoke checks passed.");
