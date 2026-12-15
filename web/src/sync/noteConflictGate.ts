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

// The shared store behind useNoteConflict: one outbox subscription for every
// mounted NoteCard. Until the subscription's first delivery (an IndexedDB
// read) arrives, every note reads as blocked, so a reload or fresh mount
// during a conflict never shows Save or Undo enabled for that moment. An
// empty outbox delivers [] and unblocks everything. The last unsubscribe
// forgets the keys, so a later mount waits for a fresh delivery; a delivery
// from a subscription already torn down is ignored.
export function createNoteConflictStore(
  subscribeOps: (fn: (ops: GateOp[]) => void) => () => void,
) {
  let ready = false;
  let keys = new Set<string>();
  let signature = "";
  let generation = 0;
  const listeners = new Set<() => void>();
  let unsubscribe: (() => void) | null = null;
  const emit = () => {
    for (const l of listeners) l();
  };
  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      if (!unsubscribe) {
        const gen = ++generation;
        unsubscribe = subscribeOps((ops) => {
          if (gen !== generation) return;
          const next = conflictedNoteKeys(ops);
          const sig = [...next].sort().join("|");
          if (ready && sig === signature) return;
          ready = true;
          signature = sig;
          keys = next;
          emit();
        });
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && unsubscribe) {
          unsubscribe();
          unsubscribe = null;
          generation++;
          ready = false;
          keys = new Set();
          signature = "";
        }
      };
    },
    blocked(book: string, id: string): boolean {
      return !ready || keys.has(noteConflictKey(book, id));
    },
  };
}
