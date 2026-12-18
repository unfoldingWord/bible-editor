// Pure helpers for loading a locked book that isn't loaded yet (#1564).
// Kept out of the TSX so the strip-types test runner can cover them:
// - lockedImportMessage: what a user sees when picking such a book 423s.
// - classifyLockRow: which state the Book locks dialog shows for a book.
// - unlockAndLoad / loadErrorText: the admin's "Unlock and load" sequence.

// The 423 body bookLockGuard sends (api/src/bookLock.ts bookLockedResponseBody).
export interface BookLockedBody {
  error: "book_locked";
  book: string;
  reason: string | null;
  source: "published" | "explicit";
}

export function isBookLockedBody(body: unknown): body is BookLockedBody {
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  return b.error === "book_locked" && (b.source === "published" || b.source === "explicit");
}

function errorParts(err: unknown): { status?: number; body?: unknown; message: string } {
  if (err && typeof err === "object") {
    const e = err as { status?: unknown; body?: unknown; message?: unknown };
    return {
      status: typeof e.status === "number" ? e.status : undefined,
      body: e.body,
      message: typeof e.message === "string" ? e.message : String(err),
    };
  }
  return { message: String(err) };
}

// The message for a book import refused because the book is locked, or null
// when `err` is anything else (the caller keeps its generic message then).
export function lockedImportMessage(name: string, err: unknown): string | null {
  const { status, body } = errorParts(err);
  if (status !== 423 || !isBookLockedBody(body)) return null;
  const why =
    body.source === "published"
      ? "is locked because it's published"
      : body.reason
        ? `is locked (${body.reason})`
        : "is locked";
  return (
    `${name} ${why}, and it hasn't been loaded into Bible Editor yet. ` +
    `A lock admin can unlock and load it from Book locks (the padlock button in the top bar).`
  );
}

// GET /api/books's `notLoaded` entry (api/src/bookLock.ts NotLoadedBookLock).
export interface NotLoadedEntry {
  book: string;
  locked: boolean;
  lockReason: string | null;
  lockSource: "published" | "explicit" | null;
}

export type LockRowState =
  | { kind: "loaded" }
  // Not loaded and locked: an import would 423, so admins get "Unlock and load".
  | { kind: "lockedNotLoaded"; source: "published" | "explicit"; reason: string | null }
  // Not loaded, not locked: opening it from the book picker loads it.
  | { kind: "notLoaded" }
  // Not loaded, and the server didn't say whether it's locked (an older
  // server, or the list failed to load). Shown as unknown, never guessed.
  | { kind: "unknown" };

export function classifyLockRow(
  code: string,
  loaded: ReadonlySet<string>,
  notLoaded: readonly NotLoadedEntry[] | undefined,
): LockRowState {
  if (loaded.has(code)) return { kind: "loaded" };
  const entry = notLoaded?.find((e) => e.book === code);
  if (!entry) return { kind: "unknown" };
  if (entry.locked) {
    return { kind: "lockedNotLoaded", source: entry.lockSource ?? "explicit", reason: entry.lockReason };
  }
  return { kind: "notLoaded" };
}

export type UnlockAndLoadOutcome =
  | { kind: "loaded" }
  // The unlock itself failed, so nothing changed.
  | { kind: "unlockFailed"; error: unknown }
  // Unlocked, but the load failed. The book stays unlocked: never re-lock it
  // here (#1564). Retrying the load, or opening the book, finishes the job.
  | { kind: "loadFailed"; error: unknown };

export async function unlockAndLoad(steps: {
  unlock: () => Promise<unknown>;
  load: () => Promise<unknown>;
  onLoading?: () => void;
}): Promise<UnlockAndLoadOutcome> {
  try {
    await steps.unlock();
  } catch (error) {
    return { kind: "unlockFailed", error };
  }
  steps.onLoading?.();
  try {
    await steps.load();
  } catch (error) {
    return { kind: "loadFailed", error };
  }
  return { kind: "loaded" };
}

// Plain text for a failed POST /api/books/:book/import.
export function loadErrorText(err: unknown): string {
  const { status, body, message } = errorParts(err);
  const b = (body && typeof body === "object" ? body : {}) as { error?: unknown; message?: unknown };
  if (status === 409 && b.error === "in_progress") {
    return "Someone is already loading this book. Wait a minute, then try again.";
  }
  if (isBookLockedBody(body)) {
    return "The book is locked again, so it can't be loaded. Someone may have locked it in the meantime.";
  }
  if (typeof b.message === "string" && b.message) return b.message;
  return message;
}
