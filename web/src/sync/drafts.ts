// Local draft store for unsaved edits. Every editable field (ULT/UST verse,
// TN/TQ/TWL row, note quote/body/support-ref) stashes its in-progress text
// here on every keystroke. The outbox is NOT touched until the user clicks
// Save — drafts are deliberately separate from the write-ahead queue so the
// only thing that produces a PATCH is an explicit user action.
//
// Persistence is IndexedDB so a tab close or crash doesn't lose typing. The
// writes are coalesced (see DRAFT_WRITE_INTERVAL_MS), so a crash can lose the
// last couple of seconds; a normal close or hide flushes first.
// This is not autosave; nothing leaves the browser until the user saves.

import { openDB, type IDBPDatabase } from "idb";
import { isReadOnly, type RowKind } from "./api";
import { onOutboxDiscard, onOutboxResult, type OutboxOp } from "./outbox";
import {
  cleanCardClearsDraft,
  pinReleaseForVerseExit,
  NO_ROW_DRAFT,
  rowDraftClearAfterOk,
  rowDraftMarksReleasable,
  verseOpExitInfo,
  type VerseOpExit,
  type VerseOpExitInfo,
} from "./draftSaveState";
import {
  holdVerseBase,
  peekPinnedVerseBase,
  pinEpoch,
  unpinVerseBaseUnlessHeld,
  unpinVerseBaseIfIdleWith,
  advanceHeldVerseBase,
  type PinnedVerseBase,
  type VerseBaseHold,
} from "./versePin";
import { takeOwnVerseOp } from "./ownVerseOps";
import { createDraftSnapshot, dedupeByKeys } from "./draftSnapshot";
import { createDraftWriteCoalescer } from "./draftWriteCoalescer";
import { createDraftDbConnection } from "./draftDb";
import { createOldDraftText } from "./oldDraftText";
export { pinVerseBase, peekPinnedVerseBase, pinEpoch, type VerseBaseHold } from "./versePin";

const DB_NAME = "bible-editor-drafts";
const DB_VERSION = 1;
const STORE = "drafts";

export interface VerseDraftPayload {
  content: unknown;
  plain_text?: string | null;
}

export type DraftPayload = VerseDraftPayload | Record<string, unknown>;

export interface DraftRecord {
  key: string;
  payload: DraftPayload;
  expectedVersion: number;
  updatedAt: number;
  // Opaque identity for this exact draft write. A save carries the generation
  // it captured into the outbox so its eventual 200 only clears that draft,
  // never newer typing on the same verse that arrived while the request was in
  // flight. Optional for records persisted before this field was introduced;
  // those use a stable legacy identity derived from updatedAt.
  generation?: string;
  // Denormalized so subscribers (UnsavedToasts, SyncStatusBar) can render
  // "Save Num 20:1 ULT?" without parsing the key. Verse drafts carry
  // book/chapter/verse/bibleVersion; row drafts carry kind/id/book.
  meta: DraftMeta;
  // Verse text typed without acrostic letters (#1599); see oldDraftText.ts.
  headingsOut?: true;
}

export type DraftMeta =
  | {
      kind: "verse";
      book: string;
      chapter: number;
      verse: number;
      bibleVersion: string;
    }
  | {
      kind: "row";
      rowKind: RowKind;
      id: string;
      book: string;
      chapter: number;
      verse: number;
    };

type Subscriber = (drafts: DraftRecord[]) => void;

// Cached, but reopened if the browser closes the connection (#1102). With the
// handle open, run() issues its op synchronously, so a flush inside
// pagehide/beforeunload has its put queued in time (#901 review A1).
const conn = createDraftDbConnection<IDBPDatabase>(({ terminated, blocking }) =>
  openDB(DB_NAME, DB_VERSION, {
    upgrade(d) {
      if (!d.objectStoreNames.contains(STORE)) {
        d.createObjectStore(STORE, { keyPath: "key" });
      }
    },
    terminated,
    blocking,
  }));
const withDb = conn.run;

// Synchronous mirror of "a draft was written this session and not yet cleared".
// The subscription-driven signal (useUnsavedGuard's hasDrafts) only updates
// after an async persistence/notification round-trip, which lags the set() call — a
// reload in that window (before the IndexedDB write even commits) would slip
// past the unsaved-work guard. set()/clear() keep this Set in lockstep
// synchronously so beforeunload can read a live answer. It only covers drafts
// touched THIS session; prior-session persisted drafts are covered by the async
// subscription (and survive the reload regardless, so a missed prompt there is
// not data loss).
const pendingKeys = new Set<string>();
const oldText = createOldDraftText((key) => pendingKeys.has(key));

// Release the verse-base pin for `key` — unless a draft session has (re)started
// meanwhile. Callers decide to unpin from an ASYNC drafts.get snapshot, and a
// new session's first keystroke can land inside that window: stashVerseDraft
// pins and set() adds to pendingKeys synchronously (before its own async put),
// so checking pendingKeys at the actual unpin moment closes the race the
// snapshot leaves open. Mirrors the latestGenerationByKey guard inside
// clearGeneration, which protects the clear path from the same class of race.
//
// A draftless editor's hold (#1060, versePin.ts) counts as a live session too:
// the unpin is deferred to the hold, which releases the pin when its editor
// goes clean.
//
// `epoch` (pinEpoch, read when the caller's exit happened, before its await)
// keeps a late release off a pin that was replaced, or handed to a later
// queued save, in the meantime (#1060).
export function unpinVerseBaseIfIdle(key: string, epoch?: number): void {
  unpinVerseBaseIfIdleWith(key, pendingKeys.has(key), epoch);
}

// Pin `key`'s base for a draftless editor (the dual aligner's reading line)
// from its first dirty keystroke until it goes clean (#1060). A release never
// pulls the pin from a draft session that shares it.
export function holdVerseBaseForEditor(key: string, base: PinnedVerseBase): VerseBaseHold {
  return holdVerseBase(key, base, (k) => !pendingKeys.has(k));
}
const latestGenerationByKey = new Map<string, string>();
let generationSeq = 0;

function nextGeneration(): string {
  generationSeq += 1;
  return `${Date.now()}:${generationSeq}:${Math.random().toString(36).slice(2)}`;
}

export function hasUnsavedDrafts(): boolean {
  return pendingKeys.size > 0;
}

async function listAll(): Promise<DraftRecord[]> {
  const all = (await withDb((d) => d.getAll(STORE))) as DraftRecord[];
  all.sort((a, b) => a.updatedAt - b.updatedAt);
  for (const rec of all) oldText.seen(rec.key, rec);
  return all;
}

async function readDraft(key: string): Promise<DraftRecord | undefined> {
  const rec = (await withDb((d) => d.get(STORE, key))) as DraftRecord | undefined;
  oldText.seen(key, rec);
  return rec;
}

const snapshot = createDraftSnapshot<DraftRecord>(listAll, readDraft);
const draftChannel = typeof BroadcastChannel !== "undefined"
  ? new BroadcastChannel("be-draft-changes") : null;
draftChannel?.addEventListener("message", (event: MessageEvent) => {
  if (typeof event.data === "string") refreshSnapshot(event.data, "remote");
});
function refreshSnapshot(key: string, origin: "local" | "remote" = "local") {
  void snapshot.refresh(key, origin).catch((error) => {
    // A notification failure must never turn a persisted dirty draft into an
    // apparent absence. Keep the last known state; the next commit can retry.
    console.warn("Unable to refresh draft notification", error);
  });
}
function notify(key: string) {
  refreshSnapshot(key);
  try { draftChannel?.postMessage(key); } catch { /* best-effort */ }
}

// #901 step 2 (Benjamin's option B): the backup is written at most once per
// DRAFT_WRITE_INTERVAL_MS per draft while typing continues, instead of on
// every keystroke. The first keystroke of a burst still writes at once.
// 2 s keeps 20 keystrokes at an ordinary 5 per second to 3 writes (one at the
// first key, then one per interval), not only a fast burst; Benjamin allowed
// up to 5 s. The cost is crash-only: a frozen browser or power cut can lose up
// to the last 2 s of typing. A tab switch, hide, leave prompt or close flushes
// at once (listeners below), and so does every path that reads the record or
// records its generation for a save (get, rowSaveGeneration, clearGeneration,
// the row-ok clear, list, subscribeKey mount/unmount). A flush also closes the
// window, so the first keystroke after a save writes at once. The in-memory marks
// (pendingKeys, latestGenerationByKey) still change synchronously on every
// keystroke, so the unload guard and a save's generation are always current.
const DRAFT_WRITE_INTERVAL_MS = 2000;

// The cross-tab notify rides along with each write, so it is coalesced too.
function persistDraft(key: string, rec: DraftRecord): Promise<void> {
  // beginMutation runs synchronously (before the first await), so a
  // subscribeKey that mounts while the write is in flight waits for it.
  const release = snapshot.beginMutation(key);
  // Once the database is open the put is ISSUED here, synchronously (idb
  // creates the transaction and request before its first await), so a flush
  // from pagehide/beforeunload has its request queued before the handler
  // returns (#901 review A1). Only a write before the first open, or the
  // retry after a closed connection (#1102), awaits the open.
  const put = withDb((d) => d.put(STORE, rec));
  return put.then(() => { notify(key); }).finally(release);
}
const writes = createDraftWriteCoalescer<DraftRecord>(persistDraft, DRAFT_WRITE_INTERVAL_MS);

if (typeof window !== "undefined" && typeof document !== "undefined") {
  // beforeunload too: while the leave-page prompt shows, the newest typing is
  // already on disk rather than only in memory.
  window.addEventListener("beforeunload", () => { void writes.flushAll(); });
  window.addEventListener("pagehide", () => { void writes.flushAll(); });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void writes.flushAll();
  });
}

export function verseKey(
  book: string,
  chapter: number,
  verse: number,
  bibleVersion: string,
): string {
  return `verse:${book}:${chapter}:${verse}:${bibleVersion}`;
}

// Row ids are only unique per (book, id) — the same 4-char id can exist in
// two books with unrelated content — so the key must carry the book or
// cross-book drafts collide (wrong text shown/saved). Pre-book records
// ("row:{kind}:{id}") are migrated lazily in get() below.
export function rowKey(rowKind: RowKind, book: string, id: string): string {
  return `row:${rowKind}:${book}:${id}`;
}

// For subscribers that only need to know which drafts exist, not their live
// content — SyncStatusBar, not UnsavedToasts (it also needs each draft's
// current generation; see dedupeByKeys's comment).
export const subscribeDirtyDrafts = dedupeByKeys<DraftRecord>(
  (fn) => snapshot.subscribe(fn),
);

export const drafts = {
  subscribe(fn: Subscriber): () => void {
    return snapshot.subscribe(fn);
  },

  // `remote` is true when the change came only from another tab (#806).
  subscribeKey(
    key: string,
    fn: (draft: DraftRecord | undefined, remote: boolean) => void,
  ): () => void {
    // Flush on mount and unmount (#901): a remounting editor hydrates from the
    // latest typing, not from the last coalesced write.
    void writes.flush(key);
    const unsubscribe = snapshot.subscribeKey(key, fn);
    return () => {
      unsubscribe();
      void writes.flush(key);
    };
  },

  async set(
    key: string,
    payload: DraftPayload,
    expectedVersion: number,
    meta: DraftMeta,
  ): Promise<void> {
    if (isReadOnly()) return;
    // Mark dirty synchronously — before the async put — so the unload guard
    // sees it during the commit window (see pendingKeys).
    pendingKeys.add(key);
    const generation = nextGeneration();
    latestGenerationByKey.set(key, generation);
    const rec: DraftRecord = {
      key,
      payload,
      expectedVersion,
      updatedAt: Date.now(),
      generation,
      meta,
      ...oldText.stamp(key, meta.kind),
    };
    // Coalesced (#901): written now for the first keystroke of a burst, else
    // as the trailing write of the current interval.
    writes.write(key, rec);
  },

  // True while `key`'s typing may hold an acrostic letter from before #1599.
  hasOldText(key: string): boolean {
    return oldText.has(key);
  },

  async get(key: string): Promise<DraftRecord | undefined> {
    await writes.flush(key);
    const rec = await readDraft(key);
    if (rec) return rec;
    // One-time tolerance for the pre-book row key format ("row:{kind}:{id}").
    // On a miss, check whether a legacy record exists whose meta says it
    // belongs to this book; if so, migrate it under the new key. A legacy
    // record for the *other* book in a collision stays put until that book's
    // card claims it.
    const m = /^row:([^:]+):([^:]+):(.+)$/.exec(key);
    if (!m) return undefined;
    const [, rowKind, book, id] = m;
    const legacyKey = `row:${rowKind}:${id}`;
    const legacy = (await withDb((d) => d.get(STORE, legacyKey))) as DraftRecord | undefined;
    if (!legacy || legacy.meta.kind !== "row" || legacy.meta.book !== book) {
      return undefined;
    }
    const migrated: DraftRecord = { ...legacy, key };
    pendingKeys.delete(legacyKey);
    pendingKeys.add(key);
    await withDb((d) => d.put(STORE, migrated));
    await withDb((d) => d.delete(STORE, legacyKey));
    notify(legacyKey);
    notify(key);
    return migrated;
  },

  async clear(key: string): Promise<void> {
    // A queued backup must never land after the clear and resurrect it.
    writes.cancel(key);
    pendingKeys.delete(key);
    oldText.drop(key);
    latestGenerationByKey.delete(key);
    unpinVerseBaseUnlessHeld(key);
    const release = snapshot.beginMutation(key);
    try {
      await withDb((d) => d.delete(STORE, key));
      notify(key);
    } finally { release(); }
  },

  // #1549: a row card with no unsaved typing ends its draft session. The
  // stored draft is deleted only when this card owns it (cleanCardClearsDraft):
  // another tab's typing on the same row stays. `restored` is the generation
  // the card restored on mount, if any. This tab's own marks for the key go
  // either way, unless a set() started meanwhile. `server`, when given, also
  // lets it delete another tab's copy of typing that has since been saved
  // (#1551); the check and the delete share one transaction.
  async clearOwn(
    key: string,
    restored: string | undefined,
    server?: { version: number; shown: Record<string, unknown> },
  ): Promise<void> {
    // Compare against this tab's latest typing, not the last coalesced write.
    // Read the mark before the flush: a keystroke during the flush stamps a
    // newer generation that matches neither, so it is neither deleted nor
    // released.
    const checked = latestGenerationByKey.get(key);
    await writes.flush(key);
    const removed = await withDb(async (idb) => {
      const tx = idb.transaction(STORE, "readwrite");
      const rec = (await tx.store.get(key)) as DraftRecord | undefined;
      const remove = cleanCardClearsDraft(rec, { tabLatest: checked, restored }, server);
      if (remove) await tx.store.delete(key);
      await tx.done;
      return remove;
    });
    if (latestGenerationByKey.get(key) === checked) {
      latestGenerationByKey.delete(key);
      pendingKeys.delete(key);
    }
    if (removed) notify(key);
  },

  // Delete only the exact draft generation that produced a successful save.
  // The read + conditional delete share one transaction so another committed
  // write cannot slip between them. latestGenerationByKey also covers a newer
  // set() that has started synchronously but has not committed to IndexedDB yet.
  // `epoch`: see unpinVerseBaseIfIdle.
  async clearGeneration(key: string, generation: string, epoch?: number): Promise<boolean> {
    // Compare against the latest typing, not the last coalesced write.
    await writes.flush(key);
    // The read + delete is safe to rerun whole after a closed connection.
    const removed = await withDb(async (idb) => {
      const tx = idb.transaction(STORE, "readwrite");
      const rec = (await tx.store.get(key)) as DraftRecord | undefined;
      const currentGeneration = rec?.generation ?? (rec ? `legacy:${rec.updatedAt}` : undefined);
      if (!rec || currentGeneration !== generation) {
        await tx.done;
        return false;
      }
      await tx.store.delete(key);
      await tx.done;
      return true;
    });
    if (!removed) return false;
    if (latestGenerationByKey.get(key) === generation) {
      latestGenerationByKey.delete(key);
      pendingKeys.delete(key);
      unpinVerseBaseUnlessHeld(key, epoch);
    }
    // Now, not at the next read of the store: the next typing is new text. Newer
    // typing on top of the old text is still pending and keeps the mark.
    oldText.seen(key, undefined);
    notify(key);
    return true;
  },

  // What a row save records as the draft it carries (#1092): the generation
  // of the latest set() for `key` this session, or NO_ROW_DRAFT when there is
  // none, so its 200 clears only that draft (see rowDraftClearAfterOk).
  // Also starts the queued write now (#901), so the stored record carries this
  // generation by the time the save's 200 compares against it.
  rowSaveGeneration(key: string): string {
    void writes.flush(key);
    return latestGenerationByKey.get(key) ?? NO_ROW_DRAFT;
  },

  async list(): Promise<DraftRecord[]> {
    await writes.flushAll();
    return listAll();
  },
};

// Emotion/sx fragment for the orange "you have unsaved typing here" border.
// Targets any descendant marked `data-dirty="true"` that isn't currently
// focused — quiet while typing, loud once you click away. The inset
// box-shadow draws inside the existing border so layout doesn't shift.
// Use the literal warning color (Kindle / #E59D33) so this object stays
// theme-agnostic and can spread into any sx block.
export function draftDirtyBorderSx() {
  return {
    "& [data-dirty='true']:not(:focus)": {
      boxShadow: "inset 0 0 0 2px #E59D33",
    },
  } as const;
}

// ---------- verse-op terminal exits: draft clear + pin release ----------
//
// Auto-clear the draft when the outbox confirms its corresponding PATCH
// landed. Anything other than a 200 keeps the draft so the user can retry
// or hand-edit. 409 is special — the user resolves via SyncStatusBar; the
// draft survives so the next retry has the right payload.
//
// Two terminal exits that will never produce a 200 — `locked` (the drain
// deletes the op permanently) and a user discard — must still release a
// DRAFTLESS save's verse-base pin, or the leaked pin poisons every later save
// of the verse (#565). A draft, when one exists, SURVIVES those exits
// untouched: it is the only copy of the user's unsaved text.
//
// The drain is cross-tab-exclusive (navigator.locks) while the pin map
// (versePin.ts) is per-tab memory, so the tab observing an op's exit is often
// NOT the tab holding the pin. Every verse-op exit is therefore broadcast, and
// each tab runs the same release rule against the shared draft store.

// This tab's synchronous bookkeeping (pendingKeys, pin, latestGenerationByKey)
// can outlive its draft record when the record is cleared by ANOTHER tab —
// clearGeneration only releases the local trio itself when it performs the
// delete. Safe to release exactly when this tab's own latest generation is the
// one confirmed cleared: any newer local keystroke replaces
// latestGenerationByKey synchronously, so a match proves no live edit session
// depends on the pin (#474 guard preserved).
function releaseLocalBookkeeping(key: string, generation: string, epoch?: number): void {
  if (latestGenerationByKey.get(key) !== generation) return;
  latestGenerationByKey.delete(key);
  pendingKeys.delete(key);
  oldText.seen(key, undefined);
  unpinVerseBaseUnlessHeld(key, epoch);
}

function applyVerseExit(key: string, info: VerseOpExitInfo): void {
  // #1060: only the tab that QUEUED this op claims it (another tab's save, or
  // another editor's, must keep a live hold's old base so its save 409s).
  // Synchronous, before the async release below, so the line's next save
  // already goes out against the landed row.
  // A landed row that can't be used leaves the claim alone; any terminal exit
  // otherwise ends it.
  const canAdvance = info.exit === "ok" && info.landed !== undefined && info.expectedVersion !== undefined;
  if (canAdvance && takeOwnVerseOp(info.opId)) {
    advanceHeldVerseBase(key, info.expectedVersion!, info.landed!);
  } else if (info.exit !== "ok") {
    takeOwnVerseOp(info.opId);
  }
  // The pin as of this exit. Everything below runs after an await; if a save
  // queued meanwhile has taken the pin over (handOff), or it was replaced, the
  // late release leaves it to that save's own exit.
  const epoch = pinEpoch(key);
  void drafts.get(key).then((draft) => {
    const release = pinReleaseForVerseExit(draft, info);
    if (release.kind === "clear") {
      void drafts.clearGeneration(key, release.generation, epoch).then((cleared) => {
        // The draining tab can win the race and delete the record between our
        // get() above and this clear — clearGeneration then returns false
        // without touching this tab's bookkeeping, leaving the pin and the
        // beforeunload dirty flag leaked for a save that has in fact landed.
        if (!cleared) releaseLocalBookkeeping(key, release.generation, epoch);
      });
    } else if (release.kind === "unpin") {
      // The shared draft record can already be gone — cleared by the draining
      // tab — while this tab's bookkeeping for it lingers. When a LANDED op
      // captured exactly the generation this tab wrote last, that bookkeeping
      // describes a save that has succeeded, not live typing: release it. A
      // mismatch (or a draftless/legacy op with no generation) falls through
      // to the idle-guarded unpin and a live edit session keeps its pin.
      if (info.exit === "ok" && info.draftGeneration !== undefined) {
        releaseLocalBookkeeping(key, info.draftGeneration, epoch);
      }
      unpinVerseBaseIfIdle(key, epoch);
    }
  });
}

type VerseExitMessage = { key: string; info: VerseOpExitInfo };

const verseExitChannel =
  typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("be-verse-op-exits") : null;

verseExitChannel?.addEventListener("message", (e: MessageEvent) => {
  const data = e.data as Partial<VerseExitMessage> | null;
  if (!data || typeof data.key !== "string") return;
  const info = data.info;
  if (!info || (info.exit !== "ok" && info.exit !== "locked" && info.exit !== "discarded")) return;
  applyVerseExit(data.key, info);
});

function handleVerseExit(op: OutboxOp, exit: VerseOpExit, updated?: unknown): void {
  if (op.target.kind !== "verse") return;
  const key = verseKey(op.target.book, op.target.chapter, op.target.verse, op.target.bibleVersion);
  let info: VerseOpExitInfo;
  try {
    // For a legacy (pre-generation) ok this parses the queued content, which
    // used to run inside an async then() where a throw was isolated. This now
    // runs synchronously inside outbox listener dispatch — keep that isolation
    // so malformed content can't abort the drain pass's listener loop.
    info = verseOpExitInfo(op, exit);
  } catch {
    // Unparseable queued content: still run the exit's release, just without
    // the legacy text-provenance hint (a draft then stays, conservatively).
    info = { exit };
  }
  // #1060: the landed row (the 200 body), for the queuing tab's hold.
  const row = updated as { version?: unknown; content?: unknown } | null | undefined;
  info = {
    ...info,
    opId: op.id,
    expectedVersion: op.expectedVersion,
    ...(exit === "ok" && typeof row?.version === "number" && row.content !== undefined
      ? { landed: { version: row.version, content: row.content } }
      : {}),
  };
  applyVerseExit(key, info);
  // BroadcastChannel never delivers to its own poster — the applyVerseExit
  // above is this tab's copy. Announcement is best-effort: the local release
  // has already run, and a failed post only leaves the other tabs where the
  // pre-#565 behavior left every tab.
  try {
    verseExitChannel?.postMessage({ key, info } satisfies VerseExitMessage);
  } catch {
    /* best-effort */
  }
}

// The row half of the outbox-ok listener (#1092). One readwrite transaction
// reads the draft and deletes it only when rowDraftClearAfterOk allows, so a
// set() that started after the 200 (a newer generation) is never deleted. The
// in-memory dirty marks are dropped only while no newer set() has started.
async function clearRowDraftAfterOk(key: string, op: OutboxOp, latestAt200: string | undefined): Promise<void> {
  await writes.flush(key);
  // Inside withDb so a closed connection reopens and reruns the whole
  // read + delete (#1102); the in-memory marks below run once, after it.
  const { remove, rec, checked } = await withDb(async (idb) => {
    const tx = idb.transaction(STORE, "readwrite");
    const rec = (await tx.store.get(key)) as DraftRecord | undefined;
    const checked = latestGenerationByKey.get(key);
    const remove = rowDraftClearAfterOk(op, latestAt200, checked, rec);
    if (remove) await tx.store.delete(key);
    await tx.done;
    return { remove, rec, checked };
  });
  if (!remove) return;
  // Releasing a superseded tab's older marks (#1100) cannot strand typing
  // still open in that tab: its mounted NoteCard re-runs set() when the 200
  // moves row.version and its text differs from the saved row. Measured in
  // s21 "keeps its own open unsaved typing backed up": that set() ran before
  // this handler, so the read saw the newer generation and kept the record.
  if (rowDraftMarksReleasable(latestGenerationByKey.get(key), checked, rec?.generation)) {
    latestGenerationByKey.delete(key);
    pendingKeys.delete(key);
  }
  notify(key);
}

onOutboxResult((op, result) => {
  if (op.target.kind === "verse") {
    if (result.kind === "ok") handleVerseExit(op, "ok", result.updated);
    else if (result.kind === "locked") handleVerseExit(op, "locked");
    return;
  }
  if (result.kind !== "ok") return;
  if (op.target.kind === "row") {
    // #1092: only an op that saved the draft's fields clears it — a move or
    // reorder must leave unsaved typing in the store (see rowOpClearsDraft).
    // The op carries the draft generation it saved, or NO_ROW_DRAFT, captured
    // at enqueue. NoteCard re-sets a still-dirty draft when the row version
    // bumps, and that runs BEFORE this listener, so a generation read here
    // could already be the newer typing; only legacy ops (no field) fall back
    // to it.
    const key = rowKey(op.target.rowKind, op.target.book, op.target.id);
    void clearRowDraftAfterOk(key, op, latestGenerationByKey.get(key)).catch((error) => {
      // Fail safe: a failed read or delete leaves the draft in place.
      console.warn("Unable to clear a saved row draft", error);
    });
  }
});

// SyncStatusBar's discard flows (refused, unresolvable-conflict, discard-all)
// all funnel through outbox.drop — the other permanent deletion (#565).
onOutboxDiscard((op) => handleVerseExit(op, "discarded"));

// ---------- DEV-only test introspection (#571, extended #605) ----------
//
// The pin map is deliberately unexposed to application code — versePin.ts's
// own doc comment says so, and nothing outside it and this file touches
// `pinnedVerseBase` directly. tests/concurrency/s9-verse-pin-release.spec.ts
// drives the #565/#569 release rule through the real BroadcastChannel/outbox
// plumbing and mostly asserts on observable outcomes (absence of a 409/merge
// prompt), per the issue's own preference. But success check (b) — the
// `locked` exit — has no such externally-observable difference: a pipeline
// lock rejects the PATCH before the server's version ever moves, so a leaked
// pin and a freshly-released one carry the SAME expected_version and produce
// the SAME outcome either way. Only peeking the pin itself can tell the two
// apart there, so this hook exists purely for that spec, matching the issue's
// own suggested fallback. Gated on import.meta.env.DEV so it never reaches a
// production bundle; `typeof window` also keeps it inert for anything that
// imports this module outside a browser (nothing currently does — this file
// is side-effecting at import, so the plain-Node draftSaveState.test.mjs
// deliberately imports draftSaveState.ts / versePin.ts instead).
//
// #605 extends this SAME hook (rather than adding a second one) with
// `currentVersion`, so s9's first check can poll for "tab A's chapter cache
// has actually learned the post-save version over the WebSocket" instead of
// guessing a fixed delay long enough for that WS frame to arrive. drafts.ts
// has no access to the React chapter-cache state itself (that lives in
// useChapter's `data`, read through Shell.tsx's `dataRef`), so Shell.tsx
// registers a reader here (DEV only) the same way this file already owns the
// pin map other modules don't reach into directly.
type VerseVersionReader = (
  book: string,
  chapter: number,
  verse: number,
  bibleVersion: string,
) => number | undefined;

let verseVersionReader: VerseVersionReader | undefined;

// Called once by Shell.tsx (DEV only) with a function that reads the live
// chapter-cache version for a verse. A no-op outside DEV so a stray import in
// a production bundle can never wire this up.
export function registerVerseVersionReader(reader: VerseVersionReader): void {
  if (import.meta.env.DEV) verseVersionReader = reader;
}

function currentVerseVersion(key: string): number | undefined {
  const parts = key.split(":");
  if (parts.length !== 5 || parts[0] !== "verse") return undefined;
  const [, book, chapterStr, verseStr, bibleVersion] = parts;
  const chapter = Number(chapterStr);
  const verse = Number(verseStr);
  if (!Number.isFinite(chapter) || !Number.isFinite(verse)) return undefined;
  return verseVersionReader?.(book, chapter, verse, bibleVersion);
}

declare global {
  interface Window {
    __bePinDebug?: {
      peek: typeof peekPinnedVerseBase;
      currentVersion: typeof currentVerseVersion;
    };
  }
}
if (typeof window !== "undefined" && import.meta.env.DEV) {
  window.__bePinDebug = { peek: peekPinnedVerseBase, currentVersion: currentVerseVersion };
}
