// #1545: which tn/tq/twl rows have a save sitting in the conflict prompt.
// NoteCard and the tq/twl rows (usePinnedRowEdit) keep Save and Undo off for
// those until the conflict ends (Resolve lands or the op is discarded). The cached version is no signal for that:
// the conflict rollback (refusedRowRollback.ts) and an incoming push of the
// other editor's save both move it while the op still holds the user's text,
// which Resolve then re-sends.
//
// Pure (type-only imports) so it runs under the strip-types test runner;
// noteConflictGate.test.mjs.

import type { OutboxOp } from "./outbox.ts";
import { isRowTextPatch } from "./refusedRowRollback.ts";

type GateOp = Pick<OutboxOp, "target" | "action" | "patch" | "status" | "resolvedConflict">;

// The row kind is part of the key: a tn and a tq row can share an id.
export function rowConflictKey(kind: string, book: string, id: string): string {
  return `${kind}:${book}:${id}`;
}

export function noteConflictKey(book: string, id: string): string {
  return rowConflictKey("tn", book, id);
}

// Keys (rowConflictKey) of rows with a text PATCH that is in conflict, or
// that Resolve re-armed and that has not landed yet (OutboxOp.resolvedConflict,
// which survives the retry, recovery and auto-heal rewrites of lastError), so
// Save and Undo do not reopen while the re-sent text is still queued. Moves and reorders are left out, by the
// same test (isRowTextPatch) as rowPatchRollbackApplies.
export function conflictedRowKeys(ops: readonly GateOp[]): Set<string> {
  const keys = new Set<string>();
  for (const o of ops) {
    const t = o.target;
    if (t.kind !== "row" || !isRowTextPatch(o)) continue;
    const open =
      o.status === "conflict" ||
      ((o.status === "pending" || o.status === "in_flight") && o.resolvedConflict === true);
    if (open) keys.add(rowConflictKey(t.rowKind, t.book, t.id));
  }
  return keys;
}

// The shared store behind useRowConflict: one outbox subscription for every
// mounted NoteCard and tq/twl row. Until the subscription's first delivery (an IndexedDB
// read) arrives, every note reads as blocked, so a reload or fresh mount
// during a conflict never shows Save or Undo enabled for that moment. An
// empty outbox delivers [] and unblocks everything. The last unsubscribe
// forgets the keys, so a later mount waits for a fresh delivery; a delivery
// from a subscription already torn down is ignored.
export function createRowConflictStore(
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
          const next = conflictedRowKeys(ops);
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
    blocked(book: string, id: string, kind: string = "tn"): boolean {
      return !ready || keys.has(rowConflictKey(kind, book, id));
    },
  };
}
