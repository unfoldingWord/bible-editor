// Tests for web/src/sync/rowPatchOutcomes.ts (#1545 item 4): a tn/tq/twl row
// PATCH refused as chapter_locked, left in the conflict prompt, or discarded
// in the tab that drained (or discarded) it is relayed to the other tabs, so
// the tab that queued it can roll back its optimistic cache and settle its
// card's Save. The draining tab hears nothing back (it ran its local
// listeners already).

import assert from "node:assert/strict";

// Missing-module fallback so the cases fail on the outcome, not on the import.
const mod = await import("./rowPatchOutcomes.ts").catch(() => ({}));

let passed = 0;
const check = (cond, msg) => {
  assert.ok(cond, msg);
  console.log(`  ok: ${msg}`);
  passed++;
};

// An in-memory BroadcastChannel: delivered to every other channel, never the
// sender's, asynchronously and as a structured clone.
function hub() {
  const chans = new Set();
  return {
    channel() {
      const ch = {
        listeners: new Set(),
        postMessage(m) {
          const data = structuredClone(m);
          for (const o of chans) if (o !== ch) for (const l of o.listeners) setTimeout(() => l({ data }), 0);
        },
        addEventListener(type, fn) {
          if (type === "message") ch.listeners.add(fn);
        },
        removeEventListener(type, fn) {
          if (type === "message") ch.listeners.delete(fn);
        },
      };
      chans.add(ch);
      return ch;
    },
    // A raw message from some other sender.
    inject(data) {
      for (const o of chans) for (const l of o.listeners) setTimeout(() => l({ data }), 0);
    },
  };
}
// One tab: its local outbox result / discard announcements and the relay's feed.
function tab(h) {
  const results = new Set();
  const discards = new Set();
  const relay = mod.createRowPatchOutcomes?.({
    onResult: (fn) => (results.add(fn), () => results.delete(fn)),
    onDiscard: (fn) => (discards.add(fn), () => discards.delete(fn)),
    channel: h ? h.channel() : null,
  }) ?? { markOwn: () => {}, on: () => () => {}, close: () => {} };
  const heard = [];
  relay.on((o) => heard.push(o));
  return {
    relay,
    heard,
    result: (op, kind) => {
      for (const l of [...results]) l(op, { kind });
    },
    discard: (op) => {
      for (const l of [...discards]) l(op);
    },
  };
}
const settle = () => new Promise((r) => setTimeout(r, 5));
const patchOp = (rowKind, id, patch, status = "in_flight", opId = `op-${id}`) => ({
  id: opId,
  target: { kind: "row", rowKind, id, book: "ZEC" },
  action: "patch",
  patch,
  status,
  expectedVersion: 3,
});

{
  // The core case: tab A queued a tq text PATCH, tab B drained it and was
  // refused (chapter locked). A hears it with everything its rollback needs
  // (the patch to compare and put back, the op id for the sibling check).
  const h = hub();
  const a = tab(h);
  const b = tab(h);
  a.relay.markOwn("op-q1");
  b.result(patchOp("tq", "q1", { question: "typed" }), "locked");
  await settle();
  check(a.heard.length === 1 && a.heard[0].kind === "locked", "a lock refusal drained in another tab reaches the tab that queued the PATCH");
  const op = a.heard[0]?.op;
  check(
    op?.id === "op-q1" && op?.target?.rowKind === "tq" && op?.target?.id === "q1" && op?.target?.book === "ZEC" && op?.action === "patch" && op?.patch?.question === "typed",
    "the relayed op carries its id, target, action and patch",
  );
  check(a.heard[0]?.own === true, "the queuing tab hears the outcome as its own (it shows the toast)");
  check(b.heard.length === 0, "the draining tab does not hear its own relay (no double rollback)");
}
{
  // A tab that did not queue the op still hears it (its cache may hold the
  // row; the rollback re-reads the server), but not as its own.
  const h = hub();
  const a = tab(h);
  const b = tab(h);
  const c = tab(h);
  a.relay.markOwn("op-w1");
  b.result(patchOp("twl", "w1", { orig_words: "x" }), "locked");
  await settle();
  check(c.heard.length === 1 && c.heard[0].own === false, "a third tab hears the refusal, not as its own");
}
{
  // A 409 left in the conflict prompt: the op's status ("conflict") travels,
  // because the receiving tab's rollback only applies to an op in conflict.
  const h = hub();
  const a = tab(h);
  const b = tab(h);
  b.result(patchOp("tn", "n1", { note: "mine" }, "conflict"), "conflict");
  await settle();
  check(a.heard.length === 1 && a.heard[0].kind === "conflict" && a.heard[0].op.status === "conflict", "a text PATCH parked in conflict is relayed with its status");
}
{
  // A discard in another tab (the sync bar's discard, discard all).
  const h = hub();
  const a = tab(h);
  const b = tab(h);
  a.relay.markOwn("op-q2");
  b.discard(patchOp("tq", "q2", { response: "r" }, "conflict"));
  await settle();
  check(a.heard.length === 1 && a.heard[0].kind === "discarded" && a.heard[0].op.patch.response === "r", "a discard in another tab is relayed");
}
{
  // Not relayed: a 200, a retry, a fatal result, an auto-healed 409 (re-armed
  // to pending), a sort_order-only conflict, a tn move (tnMoveRelay has it),
  // a row DELETE, and a verse save.
  const h = hub();
  const a = tab(h);
  const b = tab(h);
  b.result(patchOp("tq", "q1", { question: "t" }), "ok");
  b.result(patchOp("tq", "q1", { question: "t" }, "pending"), "retry");
  b.result(patchOp("tq", "q1", { question: "t" }, "failed"), "fatal");
  b.result(patchOp("tq", "q1", { question: "t" }, "pending"), "conflict");
  b.result(patchOp("tn", "n1", { sort_order: 4 }, "conflict"), "conflict");
  b.result(patchOp("tn", "n2", { verse: 4, ref_raw: "1:4", sort_order: 1 }), "locked");
  b.discard(patchOp("tn", "n3", { verse: 4, ref_raw: "1:4" }));
  b.result({ ...patchOp("tq", "q3", {}), action: "delete" }, "locked");
  b.discard({ ...patchOp("tq", "q4", {}), action: "delete" });
  b.result({ id: "op-v", target: { kind: "verse", book: "ZEC", chapter: 1, verse: 1, bibleVersion: "ult" }, action: "patch", patch: {}, status: "in_flight" }, "locked");
  await settle();
  check(a.heard.length === 0, "only lock refusals, parked conflicts of text PATCHes, and discards of row PATCHes are relayed");
}
{
  // Malformed or foreign messages on the channel are ignored.
  const h = hub();
  const a = tab(h);
  h.inject(null);
  h.inject({ kind: "locked" });
  h.inject({ kind: "nope", op: patchOp("tq", "q1", { question: "t" }) });
  h.inject({ kind: "locked", op: { ...patchOp("tq", "q1", { question: "t" }), target: { kind: "row", rowKind: "tq" } } });
  h.inject({ kind: "locked", op: { ...patchOp("tq", "q1", null) } });
  h.inject({ kind: "conflict", op: patchOp("tq", "q1", { question: "t" }, "pending") });
  await settle();
  check(a.heard.length === 0, "malformed relays are ignored");
}
{
  // close() stops both the relay out and the feed in (a hot reload).
  const h = hub();
  const a = tab(h);
  const b = tab(h);
  a.relay.close();
  b.result(patchOp("tq", "q1", { question: "t" }), "locked");
  a.result(patchOp("tq", "q2", { question: "t" }), "locked");
  await settle();
  check(a.heard.length === 0 && b.heard.length === 0, "a closed relay neither hears nor sends");
}
{
  // No BroadcastChannel (very old browser): nothing throws.
  const a = tab(null);
  a.result(patchOp("tq", "q1", { question: "t" }), "locked");
  await settle();
  check(a.heard.length === 0, "without a channel the relay is a no-op");
}

{
  // A permanent failure (fatal 4xx, retries spent) drained in another tab:
  // the op parks as "failed" and the tab that queued it hears it, keeping its
  // own mark so a later discard of the parked op still reaches it as its own.
  const h = hub();
  const a = tab(h);
  const b = tab(h);
  a.relay.markOwn("op-q9");
  const op = patchOp("tq", "q9", { question: "t" }, "failed", "op-q9");
  b.result(op, "fatal");
  await settle();
  check(a.heard.length === 1 && a.heard[0].kind === "failed" && a.heard[0].own === true, "a save that failed for good in another tab reaches the tab that queued it");
  b.discard({ ...op });
  await settle();
  check(a.heard.length === 2 && a.heard[1].kind === "discarded" && a.heard[1].own === true, "the parked failed op's later discard still reaches it as its own");
  b.result(patchOp("tq", "q8", { question: "t" }, "pending", "op-q8"), "retry");
  await settle();
  check(a.heard.length === 2, "a retryable result is not relayed");
}
console.log(`rowPatchOutcomes: ${passed} passed`);
