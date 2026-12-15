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
check(
  keysOf(op({ status: "pending", lastError: "version_mismatch" })).has(KEY),
  "a conflict Resolve re-armed holds until it lands",
);
check(
  keysOf(op({ status: "in_flight", lastError: "version_mismatch" })).has(KEY),
  "a re-armed conflict in flight still holds",
);
check(!keysOf(op({ status: "pending" })).has(KEY), "an ordinary pending save does not hold (savePendingVersion covers it)");
check(!keysOf(op({ status: "failed", lastError: "version_mismatch" })).has(KEY), "a failed op does not hold");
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
