import { useSyncExternalStore } from "react";
import { outbox } from "../sync/outbox";
import { conflictedNoteKeys, noteConflictKey } from "../sync/noteConflictGate";

// #1545: whether this note has a save in the conflict prompt
// (noteConflictGate.ts). One outbox subscription shared by every mounted
// NoteCard; its first delivery reads IndexedDB, so a reload or remount while
// the conflict is open keeps Save off. The outbox relays changes from other
// tabs, so a conflict drained there shows here too.
let keys = new Set<string>();
let signature = "";
const listeners = new Set<() => void>();
let unsubscribe: (() => void) | null = null;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  unsubscribe ??= outbox.subscribe((ops) => {
    const next = conflictedNoteKeys(ops);
    const sig = [...next].sort().join("|");
    if (sig === signature) return;
    signature = sig;
    keys = next;
    for (const l of listeners) l();
  });
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }
  };
}

export function useNoteConflict(book: string, id: string): boolean {
  return useSyncExternalStore(subscribe, () => keys.has(noteConflictKey(book, id)));
}
