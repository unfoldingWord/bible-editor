// Tests for web/src/sync/refusedRowRollback.ts (#1108): after a tq/twl row
// DELETE is refused (409 chapter_locked) or discarded, how Shell decides to put
// the server's row back into a chapter cache that still hides it.

import assert from "node:assert/strict";
import {
  planRefusedRowDeleteRollback,
  planRefusedRowPatchRollback,
  rowPatchRollbackApplies,
} from "./refusedRowRollback.ts";
import { conflictedRowKeys, rowConflictKey } from "./noteConflictGate.ts";
import { rebaseRowPin } from "./rowEditPin.ts";

let passed = 0;
const check = (cond, msg) => {
  assert.ok(cond, msg);
  console.log(`  ok: ${msg}`);
  passed++;
};

const q = (id, version = 1) => ({ id, version, book: "ZEC", chapter: 1, verse: 1, sort_order: 1, updated_at: 100 });
const server = [q("A"), q("B"), q("C")];
// The optimistic delete hid B; the server still has it.
const hidden = [q("A"), q("C")];
const plan = (overrides) =>
  planRefusedRowDeleteRollback({
    id: "B",
    serverRows: server,
    cachedRows: hidden,
    stillQueuedForTarget: false,
    ...overrides,
  });

{
  const p = plan({});
  check(p.kind === "restore" && p.row === server[1], "a refused delete restores the server's row");
  check(p.kind === "restore" && p.afterId === "A", "the row goes back after its server-order neighbour");
}
{
  const p = plan({ id: "A", cachedRows: [q("B"), q("C")] });
  check(p.kind === "restore" && p.afterId === undefined, "the first row has no neighbour to follow");
}
{
  // A and B both hidden (two refused deletes): B follows the nearest row the
  // cache still has, not a hidden one.
  const p = plan({ id: "B", cachedRows: [q("C")] });
  check(p.kind === "restore" && p.afterId === undefined, "a hidden neighbour is skipped when picking the anchor");
}
check(plan({ stillQueuedForTarget: true }).kind === "skip", "another DELETE of the row still draining settles it itself");
check(plan({ serverRows: [q("A"), q("C")] }).kind === "skip", "a row the server no longer has stays gone");
check(plan({ cachedRows: server }).kind === "skip", "a row already back in the cache is left alone");
check(plan({ cachedRows: undefined }).kind === "skip", "no chapter cache to restore into");
check(plan({ serverRows: undefined }).kind === "skip", "no server list to restore from");

// #1115: a refused tq/twl PATCH puts the server's values of its fields back.
{
  const patchPlan = (o) =>
    planRefusedRowPatchRollback({
      patch: { question: "typed" },
      serverRow: { question: "server", response: "r" },
      cachedRow: { question: "typed", response: "r" },
      stillQueuedForTarget: false,
      ...o,
    });
  const p = patchPlan({});
  check(p && p.question === "server" && !("response" in p), "a refused PATCH restores only its own fields from the server");
  check(patchPlan({ stillQueuedForTarget: true }) === null, "another PATCH of the row still draining settles the cache itself");
  check(patchPlan({ cachedRow: { question: "server" } }) === null, "a cache already matching the server is left alone");
  check(patchPlan({ serverRow: undefined }) === null, "no server row, nothing to restore");
  check(
    patchPlan({ cachedRow: { question: "newer", version: 4 }, versionAtStart: 3 }) === null,
    "a row that moved during the re-read (a newer save landed) is left alone",
  );
  const moved = patchPlan({
    serverRow: { question: "server", version: 5, updated_at: 9, restored_from_version: null },
    cachedRow: { question: "typed", version: 4, updated_at: 1, restored_from_version: 2 },
    versionAtStart: 4,
  });
  check(moved && moved.version === 5 && moved.updated_at === 9, "the server's newer version goes back with the text");
  check(moved && moved.restored_from_version === null, "a refused history restore's restored_from_version mark goes back");
  // A tq ref_raw patch: the server derives verse from ref_raw, so a row
  // another editor moved to another verse goes back with its verse too.
  const refMoved = planRefusedRowPatchRollback({
    patch: { ref_raw: "1:3" },
    serverRow: { ref_raw: "1:5", verse: 5, version: 6 },
    cachedRow: { ref_raw: "1:3", verse: 1, version: 5 },
    stillQueuedForTarget: false,
  });
  check(refMoved && refMoved.ref_raw === "1:5" && refMoved.verse === 5, "a refused ref_raw patch puts the server's derived verse back too");
}

// #1542: which ops get the refused-PATCH rollback. tn joins tq/twl now that
// NoteCard compares against a pin, and a tn PATCH left in the conflict prompt
// gets it too (its cached row held the refused text, so a remount re-pinned
// onto it and read as saved).
{
  const op = (rowKind, patch, status = "pending") => ({
    target: { kind: "row", rowKind, id: "N", book: "ZEC" },
    action: "patch",
    patch,
    status,
  });
  check(rowPatchRollbackApplies(op("tn", { note: "typed" }), "refused"), "a refused tn note PATCH is rolled back");
  check(rowPatchRollbackApplies(op("tq", { question: "typed" }), "refused"), "a refused tq PATCH is still rolled back");
  check(rowPatchRollbackApplies(op("twl", { tw_link: "x" }), "refused"), "a refused twl PATCH is still rolled back");
  check(
    !rowPatchRollbackApplies(op("tn", { verse: 2, ref_raw: "1:2", sort_order: 3 }), "refused"),
    "a refused tn move is left to the move rollback",
  );
  check(
    rowPatchRollbackApplies(op("tn", { note: "typed" }, "conflict"), "conflict"),
    "a tn PATCH left in the conflict prompt is rolled back",
  );
  check(
    !rowPatchRollbackApplies(op("tn", { note: "typed" }, "pending"), "conflict"),
    "a 409 that auto-healed (re-armed to pending) is not rolled back",
  );
  check(
    !rowPatchRollbackApplies(op("tn", { sort_order: 4 }, "conflict"), "conflict"),
    "a tn reorder parked in conflict keeps its cached order (Resolve resends it)",
  );
  check(
    rowPatchRollbackApplies(op("tn", { quote: "q", occurrence: 2 }, "conflict"), "conflict"),
    "a tn quote/occurrence PATCH left in conflict is rolled back",
  );
  check(
    rowPatchRollbackApplies(op("tn", { sort_order: 4 }), "refused"),
    "a refused tn reorder is still rolled back",
  );
  // #1545 item 3: tq/twl text PATCHes in the conflict prompt roll back too.
  check(
    rowPatchRollbackApplies(op("tq", { question: "typed" }, "conflict"), "conflict"),
    "a tq PATCH left in the conflict prompt is rolled back",
  );
  check(
    rowPatchRollbackApplies(op("tq", { ref_raw: "1:2" }, "conflict"), "conflict"),
    "a tq reference PATCH left in the conflict prompt is rolled back",
  );
  check(
    rowPatchRollbackApplies(op("twl", { tw_link: "x" }, "conflict"), "conflict"),
    "a twl PATCH left in the conflict prompt is rolled back",
  );
  check(
    !rowPatchRollbackApplies(op("tq", { question: "typed" }, "pending"), "conflict"),
    "a tq 409 that auto-healed is not rolled back",
  );
  check(
    !rowPatchRollbackApplies(op("twl", { sort_order: 4 }, "conflict"), "conflict"),
    "a twl reorder parked in conflict keeps its cached order",
  );
  check(
    !rowPatchRollbackApplies(op("twl", { verse: 2, ref_raw: "1:2", sort_order: 3 }, "conflict"), "conflict"),
    "a twl move parked in conflict keeps its cached position",
  );
  check(
    !rowPatchRollbackApplies({ ...op("tn", {}), action: "delete" }, "refused"),
    "a DELETE has its own rollback",
  );
  check(
    !rowPatchRollbackApplies({ target: { kind: "verse" }, action: "patch", patch: {} }, "refused"),
    "a verse op has its own rollback",
  );
}

// #1545 item 3, end to end over the pure steps: server v5 holds A; Bob types
// B (pin v5, A); Alice saves C (v6) and the push reaches Bob's cache; Bob's
// Save applies B to the cache at v6 and 409s into the conflict prompt. The
// card then remounts: its draft restores pin v5 and typing B, with no
// submission. It must not re-pin onto the cache, and the gate must hold.
{
  const keys = ["question"];
  const pinOf = (version, question) => ({ version, shown: { question }, raw: { question } });
  const op = {
    id: 1,
    target: { kind: "row", rowKind: "tq", id: "q1", book: "ZEC" },
    action: "patch",
    patch: { question: "B" },
    status: "conflict",
  };
  const serverRow = { id: "q1", version: 6, question: "C", updated_at: 200 };
  // The cache after the optimistic apply: Alice's version, Bob's text.
  let cachedRow = { id: "q1", version: 6, question: "B", updated_at: 200 };
  if (rowPatchRollbackApplies(op, "conflict")) {
    const plan = planRefusedRowPatchRollback({
      patch: op.patch,
      serverRow,
      cachedRow,
      stillQueuedForTarget: false,
      versionAtStart: 6,
    });
    if (plan) cachedRow = { ...cachedRow, ...plan };
  }
  check(cachedRow.question === "C", "the conflicted tq save's text is rolled out of the cache");
  const rebased = rebaseRowPin({
    pin: pinOf(5, "A"),
    row: pinOf(cachedRow.version, cachedRow.question),
    local: { question: "B" },
    submitted: null,
    keys,
  });
  check(rebased === null, "a remounted tq card keeps its pin and typing while the save is in conflict");
  check(
    conflictedRowKeys([op]).has(rowConflictKey("tq", "ZEC", "q1")),
    "the gate holds Save and Undo for the conflicted tq row",
  );
}

// Whatever rolls back on a conflict is also gated (and so is not left with
// Save open while the op still holds the user's text).
{
  const cases = [
    ["tn", { note: "n" }],
    ["tn", { quote: "q", occurrence: 1 }],
    ["tq", { question: "q" }],
    ["tq", { response: "r" }],
    ["tq", { ref_raw: "1:2" }],
    ["twl", { orig_words: "w", occurrence: 1 }],
    ["twl", { tw_link: "rc://x" }],
    ["tn", { sort_order: 2 }],
    ["twl", { sort_order: 2 }],
    ["tn", { verse: 2, ref_raw: "1:2", sort_order: 1 }],
    ["twl", { verse: 2, ref_raw: "1:2", sort_order: 1 }],
  ];
  for (const [rowKind, patch] of cases) {
    const op = { target: { kind: "row", rowKind, id: "x", book: "ZEC" }, action: "patch", patch, status: "conflict" };
    const rolls = rowPatchRollbackApplies(op, "conflict");
    const gated = conflictedRowKeys([op]).has(rowConflictKey(rowKind, "ZEC", "x"));
    check(rolls === gated, `${rowKind} ${Object.keys(patch).join("+")}: rollback on conflict and the Save gate agree`);
  }
}

console.log(`refusedRowRollback: ${passed} passed`);
