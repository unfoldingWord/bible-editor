// Tests for web/src/sync/refusedRowRollback.ts (#1108): after a tq/twl row
// DELETE is refused (409 chapter_locked) or discarded, how Shell decides to put
// the server's row back into a chapter cache that still hides it.

import assert from "node:assert/strict";
import {
  planRefusedRowDeleteRollback,
  planRefusedRowPatchRollback,
  rowPatchRollbackApplies,
} from "./refusedRowRollback.ts";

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
  check(
    !rowPatchRollbackApplies(op("tq", { question: "typed" }, "conflict"), "conflict"),
    "tq/twl conflicts keep their current handling",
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

console.log(`refusedRowRollback: ${passed} passed`);
