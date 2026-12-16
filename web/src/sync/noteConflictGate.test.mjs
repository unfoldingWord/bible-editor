// Tests for web/src/sync/noteConflictGate.ts (#1545): which translation notes
// keep Save and Undo off because a save of theirs is in the conflict prompt.

import assert from "node:assert/strict";
import { conflictedRowKeys, createRowConflictStore, noteConflictKey, rowConflictKey } from "./noteConflictGate.ts";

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
const keysOf = (...ops) => conflictedRowKeys(ops);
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

// #1545 item 3: tq and twl rows get the same gate, keyed by kind (a tq and a
// tn row can share an id).
const tqOp = (over = {}) => op({ target: { kind: "row", rowKind: "tq", id: "abcd", book: "ZEC" }, patch: { question: "Bob" }, ...over });
const twlOp = (over = {}) =>
  op({ target: { kind: "row", rowKind: "twl", id: "abcd", book: "ZEC" }, patch: { tw_link: "rc://x" }, ...over });
check(keysOf(tqOp()).has(rowConflictKey("tq", "ZEC", "abcd")), "a tq text patch in conflict holds its question");
check(keysOf(tqOp({ patch: { ref_raw: "6:2" } })).has(rowConflictKey("tq", "ZEC", "abcd")), "a tq reference patch in conflict holds");
check(keysOf(twlOp()).has(rowConflictKey("twl", "ZEC", "abcd")), "a twl text patch in conflict holds its word link");
check(keysOf(tqOp({ status: "pending", resolvedConflict: true })).has(rowConflictKey("tq", "ZEC", "abcd")), "a re-armed tq conflict holds until it lands");
check(!keysOf(twlOp({ patch: { sort_order: 2 } })).has(rowConflictKey("twl", "ZEC", "abcd")), "a twl reorder in conflict does not hold");
check(!keysOf(twlOp({ patch: { verse: 2, ref_raw: "6:2", sort_order: 1 } })).has(rowConflictKey("twl", "ZEC", "abcd")), "a twl move in conflict does not hold");
check(!keysOf(tqOp({ status: "pending" })).has(rowConflictKey("tq", "ZEC", "abcd")), "an ordinary pending tq save does not hold");
check(!keysOf(tqOp()).has(rowConflictKey("twl", "ZEC", "abcd")), "a tq conflict does not hold a twl row with the same id");


// createNoteConflictStore: blocked until the first outbox delivery.
{
  let deliver = null;
  let subs = 0;
  let unsubs = 0;
  const store = createRowConflictStore((fn) => {
    subs++;
    deliver = fn;
    return () => {
      unsubs++;
    };
  });
  let notified = 0;
  check(store.blocked("ZEC", "abcd"), "before any subscriber every note reads as blocked");
  const off1 = store.subscribe(() => notified++);
  const off2 = store.subscribe(() => notified++);
  check(subs === 1, "every card shares one outbox subscription");
  check(store.blocked("ZEC", "zzzz"), "before the first delivery every note is blocked");
  deliver([]);
  check(!store.blocked("ZEC", "zzzz") && !store.blocked("ZEC", "abcd"), "an empty outbox unblocks every note");
  check(notified === 2, "the first delivery notifies the cards even with nothing conflicted");
  deliver([op()]);
  check(store.blocked("ZEC", "abcd") && !store.blocked("ZEC", "zzzz"), "only the conflicted note is blocked");
  const before = notified;
  deliver([op()]);
  check(notified === before, "an unchanged delivery does not notify");
  const staleDeliver = deliver;
  off1();
  off2();
  check(unsubs === 1, "the last unsubscribe ends the outbox subscription");
  check(store.blocked("ZEC", "zzzz"), "after the last unsubscribe a fresh mount waits for a fresh delivery");
  staleDeliver([]);
  check(store.blocked("ZEC", "zzzz"), "a late delivery from the old subscription is ignored");
  const off3 = store.subscribe(() => {});
  check(subs === 2, "a later mount subscribes again");
  deliver([]);
  check(!store.blocked("ZEC", "abcd"), "the new subscription's delivery unblocks");
  deliver([op({ target: { kind: "row", rowKind: "tq", id: "abcd", book: "ZEC" }, patch: { question: "Bob" } })]);
  check(store.blocked("ZEC", "abcd", "tq") && !store.blocked("ZEC", "abcd"), "a tq conflict blocks the question, not a note with its id");
  off3();
}
console.log(`noteConflictGate: ${passed} passed`);
