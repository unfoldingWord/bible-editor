// #1545: which translation notes have a save sitting in the conflict prompt.
// NoteCard keeps Save and Undo off for those until the conflict ends (Resolve
// lands or the op is discarded). The cached version is no signal for that:
// the conflict rollback (refusedRowRollback.ts) and an incoming push of the
// other editor's save both move it while the op still holds the user's text,
// which Resolve then re-sends.
//
// Pure (type-only imports) so it runs under the strip-types test runner;
// noteConflictGate.test.mjs.

import type { OutboxOp } from "./outbox.ts";
import { TN_TEXT_FIELDS } from "./refusedRowRollback.ts";

type GateOp = Pick<OutboxOp, "target" | "action" | "patch" | "status" | "resolvedConflict">;

export function noteConflictKey(book: string, id: string): string {
  return `${book}:${id}`;
}

// Keys (noteConflictKey) of tn rows with a text PATCH that is in conflict, or
// that Resolve re-armed and that has not landed yet (OutboxOp.resolvedConflict,
// which survives the retry, recovery and auto-heal rewrites of lastError), so
// Save and Undo do not reopen while the re-sent text is still queued. Moves and reorders are left out, as in
// rowPatchRollbackApplies.
export function conflictedNoteKeys(ops: readonly GateOp[]): Set<string> {
  const keys = new Set<string>();
  for (const o of ops) {
    const t = o.target;
    if (t.kind !== "row" || t.rowKind !== "tn" || o.action !== "patch") continue;
    if (typeof o.patch?.verse === "number") continue;
    if (!TN_TEXT_FIELDS.some((k) => k in (o.patch ?? {}))) continue;
    const open =
      o.status === "conflict" ||
      ((o.status === "pending" || o.status === "in_flight") && o.resolvedConflict === true);
    if (open) keys.add(noteConflictKey(t.book, t.id));
  }
  return keys;
}
