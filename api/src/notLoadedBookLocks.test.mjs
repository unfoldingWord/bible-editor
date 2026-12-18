// notLoadedBookLocks (#1564): GET /api/books's `notLoaded` list, the lock
// state of every book with no book_imports row. The Book locks dialog offers
// "Unlock and load" only when this says a not-loaded book is locked, so the
// four cases below are what decide whether an admin can get a published book in.
// Run from api/: node --experimental-strip-types --no-warnings src/notLoadedBookLocks.test.mjs

import { notLoadedBookLocks } from "./bookLock.ts";
import { isPublishedBook } from "./publishedGuard.ts";

let failed = 0;
function eq(actual, expected, msg) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    console.error(`FAIL: ${msg}\n    expected ${e}\n    got      ${a}`);
    failed++;
  } else {
    console.log(`  ok: ${msg}`);
  }
}

// Pick real books so the test follows PUBLISHED_BOOKS instead of copying it.
const ALL = ["2JN", "3JN", "PHM", "1CH", "ISA", "JER", "EZK"];
const published = ALL.filter(isPublishedBook);
const unpublished = ALL.filter((b) => !isPublishedBook(b));
if (published.length < 3 || unpublished.length < 2) {
  console.error(`FAIL: test needs 3 published and 2 unpublished books, got ${published} / ${unpublished}`);
  process.exit(1);
}
const [pubNoRow, pubUnlocked, pubLoaded] = published;
const [unpubNoRow, unpubLocked] = unpublished;

const loaded = new Set([pubLoaded]);
const explicit = new Map([
  [pubUnlocked, { locked: 0, reason: null }],
  [unpubLocked, { locked: 1, reason: "held for review" }],
]);
const out = notLoadedBookLocks([pubNoRow, pubUnlocked, pubLoaded, unpubNoRow, unpubLocked], loaded, explicit);
const by = new Map(out.map((e) => [e.book, e]));

console.log("\n[notLoadedBookLocks]");
eq(by.has(pubLoaded), false, "a loaded book is left out (it is in `books`)");
eq(by.get(pubNoRow)?.locked, true, "published, no lock row: locked");
eq(by.get(pubNoRow)?.lockSource, "published", "published, no lock row: source is published");
eq(
  by.get(pubUnlocked),
  { book: pubUnlocked, locked: false, lockReason: null, lockSource: null },
  "published but explicitly unlocked (unlock ran, load failed): unlocked, so the dialog does not offer Unlock and load again",
);
eq(
  by.get(unpubNoRow),
  { book: unpubNoRow, locked: false, lockReason: null, lockSource: null },
  "unpublished, no lock row: unlocked",
);
eq(
  by.get(unpubLocked),
  { book: unpubLocked, locked: true, lockReason: "held for review", lockSource: "explicit" },
  "unpublished with an explicit lock: locked, explicit source and reason",
);
eq(notLoadedBookLocks(["2jn"], new Set(["2JN"]), new Map()).length, 0, "codes are upper-cased before the loaded check");

if (failed) {
  console.error(`\n${failed} failure(s)`);
  process.exit(1);
}
console.log("\nall passed");
