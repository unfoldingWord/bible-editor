import { useSyncExternalStore } from "react";
import { outbox } from "../sync/outbox";
import { createRowConflictStore } from "../sync/noteConflictGate";

// #1545: whether this row's Save and Undo wait on a save in the conflict
// prompt (noteConflictGate.ts). One outbox subscription shared by every
// mounted NoteCard and tq/twl row; true until its first delivery (an
// IndexedDB read), so a reload or remount during the conflict keeps Save off
// from the first frame. The outbox relays changes from other tabs, so a
// conflict drained there shows here too.
const store = createRowConflictStore((fn) => outbox.subscribe(fn));

export function useRowConflict(kind: "tn" | "tq" | "twl", book: string, id: string): boolean {
  return useSyncExternalStore(store.subscribe, () => store.blocked(book, id, kind));
}

export function useNoteConflict(book: string, id: string): boolean {
  return useRowConflict("tn", book, id);
}
