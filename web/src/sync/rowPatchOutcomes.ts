// #1545 item 4: a tn/tq/twl row PATCH applies its text to the cache of the tab
// that queued it before it is sent, but the outbox drain is shared by every
// tab (navigator.locks) and announces a result or a discard only in the tab
// that drained or discarded the op. When another tab got the chapter-lock
// refusal, left the 409 in the conflict prompt, or discarded the op, the tab
// that queued it never ran its cache rollback (Shell rollBackRefusedRowPatch)
// and its card's Save never settled: the cache kept the refused text, and a
// remounted card re-pinned onto it, read as saved and dropped the draft.
//
// So each tab relays those outcomes over a BroadcastChannel, filtered by the
// same rule its local rollback uses (rowPatchRollbackApplies; a tn move is
// relayed by tnMoveRelay instead). Every other tab hears them: the rollback
// re-reads the server and changes only a cache that differs from it, and a
// card settles only its own pending save. `own` (the op was queued in this
// tab, markOwn) says which tab explains the refusal with a toast. The tab
// that drained never hears its own post (BroadcastChannel does not deliver to
// the sender), so no tab rolls back twice.
//
// Pure apart from the injected outbox listeners and channel, so it is
// unit-tested in rowPatchOutcomes.test.mjs (outbox.ts cannot be imported in
// Node). Wired in rowPatchRelay.ts.

import type { OutboxOp, RowTarget } from "./outbox.ts";
import { rowPatchRollbackApplies } from "./refusedRowRollback.ts";

export type RelayedRowPatch = Pick<OutboxOp, "id" | "target" | "action" | "patch" | "status">;
// "failed": a permanent refusal (fatal) or a retry out of attempts parked the
// op as failed. Only NoteCard settles on it, as it does locally; no rollback.
export type RowPatchOutcomeKind = "locked" | "conflict" | "discarded" | "failed";
export interface RowPatchOutcome {
  kind: RowPatchOutcomeKind;
  op: RelayedRowPatch;
  /** This tab queued the op. */
  own: boolean;
}

interface RelayChannel {
  postMessage(message: unknown): void;
  addEventListener(type: "message", fn: (e: { data: unknown }) => void): void;
  removeEventListener?(type: "message", fn: (e: { data: unknown }) => void): void;
}

export interface RowPatchOutcomes {
  /** This tab queued the op (a row PATCH). */
  markOwn(opId: string): void;
  /** A row PATCH outcome from another tab. Returns the unsubscribe. */
  on(fn: (o: RowPatchOutcome) => void): () => void;
  close(): void;
}

const MAX_OWN = 500;
const causeOf = (kind: RowPatchOutcomeKind) => (kind === "conflict" ? "conflict" : "refused");

export function createRowPatchOutcomes(deps: {
  onResult(fn: (op: RelayedRowPatch, result: { kind: string }) => void): unknown;
  onDiscard(fn: (op: RelayedRowPatch) => void): unknown;
  channel: RelayChannel | null;
}): RowPatchOutcomes {
  const own = new Set<string>();
  const listeners = new Set<(o: RowPatchOutcome) => void>();
  const post = (kind: RowPatchOutcomeKind, op: RelayedRowPatch) => {
    if (!rowPatchRollbackApplies(op, causeOf(kind))) return;
    const { id, target, action, patch, status } = op;
    try {
      deps.channel?.postMessage({ kind, op: { id, target, action, patch, status } });
    } catch {
      /* best-effort: the next refetch catches up */
    }
  };
  const unsubs = [
    deps.onResult((op, result) => {
      if (result.kind === "locked" || result.kind === "conflict") post(result.kind, op);
      else if (op.status === "failed") post("failed", op);
    }),
    deps.onDiscard((op) => post("discarded", op)),
  ];
  const onMessage = (e: { data: unknown }) => {
    const m = e.data as { kind?: unknown; op?: RelayedRowPatch } | null;
    if (!m || (m.kind !== "locked" && m.kind !== "conflict" && m.kind !== "discarded" && m.kind !== "failed")) return;
    const kind = m.kind;
    const op = m.op;
    if (!op || typeof op.id !== "string" || !op.target || !op.patch || typeof op.patch !== "object") return;
    const t = op.target as Partial<RowTarget>;
    if (t.kind !== "row" || typeof t.rowKind !== "string" || typeof t.id !== "string" || typeof t.book !== "string") return;
    if (!rowPatchRollbackApplies(op, causeOf(kind))) return;
    const outcome: RowPatchOutcome = { kind, op, own: own.has(op.id) };
    // A refusal or a discard ends the op; a conflict or a failure leaves it
    // in the outbox, where a later discard still needs it marked as own.
    if (kind === "locked" || kind === "discarded") own.delete(op.id);
    for (const l of [...listeners]) {
      try {
        l(outcome);
      } catch (err) {
        console.warn("rowPatchOutcomes: a row-patch outcome listener failed", err);
      }
    }
  };
  deps.channel?.addEventListener("message", onMessage);
  return {
    markOwn(opId) {
      own.add(opId);
      if (own.size > MAX_OWN) own.delete(own.values().next().value as string);
    },
    on(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    close() {
      for (const u of unsubs) if (typeof u === "function") u();
      deps.channel?.removeEventListener?.("message", onMessage);
    },
  };
}
