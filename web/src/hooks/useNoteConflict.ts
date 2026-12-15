import { useSyncExternalStore } from "react";
import { outbox } from "../sync/outbox";
import { createNoteConflictStore } from "../sync/noteConflictGate";

// #1545: whether this note's Save and Undo wait on a save in the conflict
// prompt (noteConflictGate.ts). One outbox subscription shared by every
// mounted NoteCard; true until its first delivery (an IndexedDB read), so a
// reload or remount during the conflict keeps Save off from the first frame.
// The outbox relays changes from other tabs, so a conflict drained there
// shows here too.
const store = createNoteConflictStore((fn) => outbox.subscribe(fn));

export function useNoteConflict(book: string, id: string): boolean {
  return useSyncExternalStore(store.subscribe, () => store.blocked(book, id));
}
