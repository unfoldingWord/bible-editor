// Tests for bookLockLoad.ts (#1564): the 423 message a user sees when picking
// a locked book that isn't loaded, the Book locks dialog's row states, and the
// admin's Unlock and load sequence (above all: a failed load after a good
// unlock must report "unlocked but not loaded", never re-lock).
// Run from web/: node --experimental-strip-types --no-warnings src/lib/bookLockLoad.test.mjs

import { classifyLockRow, lockedImportMessage, loadErrorText, unlockAndLoad } from "./bookLockLoad.ts";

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
function has(hay, needle, msg) {
  eq(typeof hay === "string" && hay.includes(needle), true, `${msg} (in: ${hay})`);
}
const apiErr = (status, body) => Object.assign(new Error(`HTTP ${status}`), { status, body });

console.log("\n[lockedImportMessage]");
const pub = lockedImportMessage("2 John", apiErr(423, { error: "book_locked", book: "2JN", reason: "published in v93", source: "published" }));
has(pub, "2 John is locked because it's published", "published lock names the reason");
has(pub, "hasn't been loaded into Bible Editor yet", "says it isn't loaded");
has(pub, "Book locks", "points to Book locks");
eq(pub.includes("HTTP"), false, "no raw HTTP status text");
has(
  lockedImportMessage("Jude", apiErr(423, { error: "book_locked", book: "JUD", reason: "held for review", source: "explicit" })),
  "Jude is locked (held for review)",
  "explicit lock shows its reason",
);
has(
  lockedImportMessage("Jude", apiErr(423, { error: "book_locked", book: "JUD", reason: null, source: "explicit" })),
  "Jude is locked, and",
  "explicit lock without a reason",
);
eq(lockedImportMessage("Jude", apiErr(502, { error: "import_failed" })), null, "non-423 falls through");
eq(lockedImportMessage("Jude", apiErr(423, { error: "chapter_locked" })), null, "423 without a book_locked body falls through");
eq(lockedImportMessage("Jude", new Error("network")), null, "plain error falls through");

console.log("\n[classifyLockRow]");
const loaded = new Set(["ZEC"]);
const notLoaded = [
  { book: "2JN", locked: true, lockReason: "published in v93", lockSource: "published" },
  { book: "ISA", locked: false, lockReason: null, lockSource: null },
];
eq(classifyLockRow("ZEC", loaded, notLoaded), { kind: "loaded" }, "loaded book");
eq(
  classifyLockRow("2JN", loaded, notLoaded),
  { kind: "lockedNotLoaded", source: "published", reason: "published in v93" },
  "published book that isn't loaded: locked, not loaded",
);
eq(classifyLockRow("ISA", loaded, notLoaded), { kind: "notLoaded" }, "unlocked book that isn't loaded");
eq(classifyLockRow("2JN", loaded, undefined), { kind: "unknown" }, "server sent no notLoaded list: unknown, not guessed");
eq(classifyLockRow("3JN", loaded, notLoaded), { kind: "unknown" }, "book missing from the list: unknown");

console.log("\n[unlockAndLoad]");
{
  const calls = [];
  const out = await unlockAndLoad({
    unlock: async () => calls.push("unlock"),
    load: async () => calls.push("load"),
    onLoading: () => calls.push("onLoading"),
  });
  eq(out, { kind: "loaded" }, "both succeed: loaded");
  eq(calls, ["unlock", "onLoading", "load"], "unlock runs before load");
}
{
  const calls = [];
  const out = await unlockAndLoad({
    unlock: async () => {
      throw apiErr(403, { reason: "not_a_lock_admin" });
    },
    load: async () => calls.push("load"),
  });
  eq(out.kind, "unlockFailed", "unlock fails: unlockFailed");
  eq(calls, [], "load never runs when the unlock fails");
}
{
  const calls = [];
  const out = await unlockAndLoad({
    unlock: async () => calls.push("unlock"),
    load: async () => {
      throw apiErr(502, { error: "import_failed", message: "DCS timed out" });
    },
  });
  eq(out.kind, "loadFailed", "load fails after unlock: loadFailed (stays unlocked)");
  eq(calls, ["unlock"], "nothing re-locks after the failed load");
  eq(loadErrorText(out.error), "DCS timed out", "load error shows the server's message");
}

console.log("\n[loadErrorText]");
has(loadErrorText(apiErr(409, { error: "in_progress", book: "2JN" })), "already loading", "409 in_progress");
has(
  loadErrorText(apiErr(423, { error: "book_locked", book: "2JN", reason: null, source: "explicit" })),
  "locked again",
  "423 on retry: someone re-locked it",
);
eq(loadErrorText(new Error("Failed to fetch")), "Failed to fetch", "network error keeps its message");

if (failed) {
  console.error(`\n${failed} failure(s)`);
  process.exit(1);
}
console.log("\nall passed");
