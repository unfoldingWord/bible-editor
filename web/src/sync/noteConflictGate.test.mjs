// Tests for web/src/sync/noteConflictGate.ts (#1545): which translation notes
// keep Save and Undo off because a save of theirs is in the conflict prompt.

import assert from "node:assert/strict";
import { conflictedNoteKeys, noteConflictKey } from "./noteConflictGate.ts";

let passed = 0;
const check = (cond, msg) => {
  assert.ok(cond, msg);
  console.log(`  ok: ${msg}`);
  passed++;
};

const op = (over = {}) => ({
  target: { kind: "row", rowKind: "tn", id: "abcd", book: "ZEC" },
  action: "patch",
  patch: { note: "Bob's text" },
  status: "conflict",
  ...over,
});
const keysOf = (...ops) => conflictedNoteKeys(ops);
const KEY = noteConflictKey("ZEC", "abcd");

check(keysOf(op()).has(KEY), "a tn text patch in conflict holds its note");
const rearmed = (over = {}) => op({ status: "pending", lastError: "version_mismatch", resolvedConflict: true, ...over });
check(keysOf(rearmed()).has(KEY), "a conflict Resolve re-armed holds until it lands");
check(keysOf(rearmed({ status: "in_flight" })).has(KEY), "a re-armed conflict in flight still holds");
check(keysOf(rearmed({ lastError: "network" })).has(KEY), "a re-armed conflict still holds after a network retry");
check(keysOf(rearmed({ lastError: "transient 503" })).has(KEY), "a re-armed conflict still holds after a transient retry");
check(
  keysOf(rearmed({ lastError: "recovered_from_in_flight" })).has(KEY),
  "a re-armed conflict still holds after recoverInFlight",
);
check(
  keysOf(rearmed({ lastError: "nonconflict_autoheal" })).has(KEY),
  "a re-armed conflict still holds after a non-conflict auto-heal",
);
check(keysOf(rearmed({ lastError: undefined })).has(KEY), "a re-armed conflict still holds after the retry button clears lastError");
check(!keysOf(rearmed({ status: "failed" })).has(KEY), "a re-armed op that failed no longer holds");
check(
  !keysOf(op({ status: "pending", lastError: "version_mismatch" })).has(KEY),
  "lastError alone (no Resolve marker) does not hold",
);
check(!keysOf(op({ status: "pending" })).has(KEY), "an ordinary pending save does not hold (savePendingVersion covers it)");
check(
  !keysOf(op({ status: "pending", lastError: "nonconflict_autoheal" })).has(KEY),
  "an auto-healed 409 never reached the prompt",
);
check(keysOf().size === 0, "an empty outbox holds nothing");
check(!keysOf(op({ patch: { sort_order: 3 } })).has(KEY), "a reorder in conflict does not hold the note's Save");
check(!keysOf(op({ patch: { verse: 2, sort_order: 1 } })).has(KEY), "a move in conflict does not hold");
check(!keysOf(op({ target: { kind: "row", rowKind: "tq", id: "abcd", book: "ZEC" } })).has(KEY), "tq ops do not hold a note");
check(!keysOf(op({ action: "delete" })).has(KEY), "a delete does not hold");
check(
  !keysOf(op({ target: { kind: "row", rowKind: "tn", id: "abcd", book: "HAG" } })).has(KEY),
  "the same id in another book is another note",
);
check(keysOf(op({ patch: { quote: "q", occurrence: 1 } })).has(KEY), "a quote/occurrence patch in conflict holds");

console.log(`noteConflictGate: ${passed} passed`);
