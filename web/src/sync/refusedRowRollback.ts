// #1108: a tq/twl row DELETE hides the row from the chapter cache before the
// outbox sends it. When the server refuses it (409 chapter_locked, which drops
// the op) or the user discards the op, no 200 ever follows, so the row stayed
// hidden although the server still has it, until some later refetch happened
// to bring it back. Shell re-reads the chapter and puts the server's row back;
// this decides whether and where.
//
// Refused tn/tq/twl PATCHes get their fields put back too (#1115, #1542:
// planRefusedRowPatchRollback below). Every row kind compares its fields
// against a pin (rowEditPin.ts; NoteCard since #1540) and keeps its typing
// when the cache changes under it, so the server's values going back into
// the cache cannot clear a draft. A cache left holding refused text would
// instead seed a remounted card's pin with it: the card would read as saved
// and drop the draft although the server never took the text.
// rowPatchRollbackApplies decides which ops qualify.
//
// Pure (no React, no IndexedDB) so the decision is unit-tested in
// refusedRowRollback.test.mjs.

export type RowDeleteRollback<R> =
  // Nothing to put back: another DELETE of the row is still draining (its own
  // result settles the cache), the server no longer has the row (deleted
  // elsewhere, or it is not in the chapter on screen), or the cache already
  // has it again.
  | { kind: "skip" }
  // Re-insert the server's row, after `afterId` (the nearest row before it in
  // the server's order that the cache still holds), or at the end.
  | { kind: "restore"; row: R; afterId?: string };

export function planRefusedRowDeleteRollback<R extends { id: string }>(args: {
  id: string;
  // The server's rows of the op's kind for the chapter on screen.
  serverRows: readonly R[] | undefined;
  // The cache's rows of that kind now, or undefined if it holds no copy.
  cachedRows: readonly R[] | undefined;
  // Whether the outbox still holds another pending or in-flight DELETE of it.
  stillQueuedForTarget: boolean;
}): RowDeleteRollback<R> {
  const { id, serverRows, cachedRows, stillQueuedForTarget } = args;
  if (stillQueuedForTarget || !serverRows || !cachedRows) return { kind: "skip" };
  if (cachedRows.some((r) => r.id === id)) return { kind: "skip" };
  const idx = serverRows.findIndex((r) => r.id === id);
  if (idx < 0) return { kind: "skip" };
  const present = new Set(cachedRows.map((r) => r.id));
  let afterId: string | undefined;
  for (let i = idx - 1; i >= 0; i--) {
    if (present.has(serverRows[i].id)) {
      afterId = serverRows[i].id;
      break;
    }
  }
  return { kind: "restore", row: serverRows[idx], afterId };
}

// #1115: a refused or discarded tq/twl PATCH left its optimistic text in the
// cached row. Put the server's values of the patched fields back, unless
// another PATCH of the row is still draining (its own result settles the
// cache), either copy of the row is missing, or the cached row's version
// changed since the re-read started (`versionAtStart`: a newer save or a
// server push landed meanwhile and already settled it). The optimistic
// restored_from_version mark of a history restore goes back too, and so do the
// server's version and updated_at when the server has moved on, so the next
// Save does not 409 for nothing. Null means nothing to do.
export function planRefusedRowPatchRollback(args: {
  patch: Record<string, unknown>;
  serverRow: Record<string, unknown> | undefined;
  cachedRow: Record<string, unknown> | undefined;
  stillQueuedForTarget: boolean;
  versionAtStart?: unknown;
}): Record<string, unknown> | null {
  const { patch, serverRow, cachedRow, stillQueuedForTarget, versionAtStart } = args;
  if (stillQueuedForTarget || !serverRow || !cachedRow) return null;
  if (versionAtStart !== undefined && cachedRow.version !== versionAtStart) return null;
  const out: Record<string, unknown> = {};
  // The server derives a tq row's verse from its ref_raw, so a ref_raw patch
  // puts the server's verse back too (a row moved elsewhere meanwhile).
  const derived = "ref_raw" in patch ? ["verse"] : [];
  for (const k of [...Object.keys(patch), ...derived, "restored_from_version", "version", "updated_at"]) {
    if (k in serverRow && cachedRow[k] !== serverRow[k]) out[k] = serverRow[k];
  }
  return Object.keys(out).length > 0 ? out : null;
}

// #1542: whether a PATCH that left the outbox without landing gets
// planRefusedRowPatchRollback. `refused` is a chapter-lock refusal or a
// discard; `conflict` is a 409 the outbox left in the conflict prompt (op
// status "conflict"; an auto-healed 409 is re-armed to "pending" instead).
//   - A tn move (a patch carrying `verse`) is left to the move rollback,
//     which puts back its position only (#1165).
//   - On a conflict the op still holds the edit until Resolve or a discard,
//     so its text stays the card's unsaved typing. tn, tq and twl roll back
//     there (tq/twl since #1545), because a remount (pin toggle, verse
//     change) otherwise re-pins onto the refused text, reads as saved and
//     drops the draft. When the cache was behind the server at the click, the
//     rollback copies the server's newer version in; the card still keeps
//     Save and Undo off until the conflict ends (Resolve lands or the op is
//     discarded), from the op's status in the outbox, not the version
//     (noteConflictGate.ts, #1545).
//   - Only a patch of the row's text fields (isRowTextPatch) rolls back on a
//     conflict. A sort_order-only patch parks in conflict after its auto-heal
//     retries, and a twl move carries `verse`; putting the cached order or
//     position back there would make the list look undone while Resolve
//     still resends it.
export const TN_TEXT_FIELDS = ["quote", "note", "support_reference", "occurrence"];

// The fields each row kind edits as text: tn's note fields, and the pin keys
// of the tq and twl rows (QuestionsTable TQ_KEYS, WordsTable TWL_KEYS).
const ROW_TEXT_FIELDS: Record<string, readonly string[]> = {
  tn: TN_TEXT_FIELDS,
  tq: ["ref_raw", "question", "response"],
  twl: ["orig_words", "tw_link", "occurrence"],
};

// A tn/tq/twl PATCH of the row's text: not a move (a patch carrying `verse`)
// and not a reorder (sort_order only). The conflict rollback above and the
// Save gate (noteConflictGate.ts) both use it, so a row rolled back on a
// conflict is always gated too.
export function isRowTextPatch(op: {
  target: { kind: string; rowKind?: string };
  action: string;
  patch?: Record<string, unknown>;
}): boolean {
  const t = op.target;
  if (t.kind !== "row" || op.action !== "patch") return false;
  if (typeof op.patch?.verse === "number") return false;
  const fields = ROW_TEXT_FIELDS[t.rowKind ?? ""];
  return !!fields && fields.some((k) => k in (op.patch ?? {}));
}

export function rowPatchRollbackApplies(
  op: {
    target: { kind: string; rowKind?: string };
    action: string;
    patch?: Record<string, unknown>;
    status?: string;
  },
  cause: "refused" | "conflict",
): boolean {
  const t = op.target;
  if (t.kind !== "row" || op.action !== "patch") return false;
  if (t.rowKind === "tn" && typeof op.patch?.verse === "number") return false;
  if (cause === "conflict") return op.status === "conflict" && isRowTextPatch(op);
  return true;
}
