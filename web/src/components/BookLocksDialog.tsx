// Lists all 66 books with their lock state and lets a lock admin
// (Benjamin, Rich, or Perry) toggle locks. A locked book is read-only in
// the app and frozen out of the nightly Door43 export; published books are
// locked automatically by the server (lockSource: "published") and can
// still be unlocked by hand if needed. A locked book that isn't loaded yet
// can't be loaded (the import 423s), so admins get "Unlock and load" for it
// instead of a toggle (#1564).

import { useEffect, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  IconButton,
  List,
  ListItem,
  ListItemText,
  Stack,
  CircularProgress,
  Tooltip,
  Typography,
} from "@mui/material";
import LockIcon from "@mui/icons-material/Lock";
import LockOpenIcon from "@mui/icons-material/LockOpen";
import HelpOutlineIcon from "@mui/icons-material/HelpOutline";
import {
  ApiError,
  api,
  reviewBranchFor,
  type BookListEntry,
  type NotLoadedEntry,
  type PushLockedBookResponse,
  type Resource,
} from "../sync/api";
import { BOOKS, bookName } from "../lib/bookNames";
import { classifyLockRow, isBookLockedBody, loadErrorText, unlockAndLoad } from "../lib/bookLockLoad";

interface Props {
  open: boolean;
  onClose: () => void;
  onChanged?: () => void;
  // Book list + admin flag now come from Shell's single `useBookLocks`
  // instance instead of a second one here — two live instances each
  // refetching on window focus meant every focus fired GET /api/books
  // twice. `refresh` still re-pulls after a lock/unlock mutation.
  books: BookListEntry[];
  // Lock state of books that aren't loaded (#1564); undefined when unknown.
  notLoaded: NotLoadedEntry[] | undefined;
  canManageLocks: boolean;
  refresh: () => void;
  // Opens a book in the editor, offered once "Unlock and load" succeeds.
  onOpenBook?: (book: string) => void;
}

const NOT_ADMIN_MESSAGE = "Only Benjamin, Rich, or Perry can change book locks.";

// The resources a lock & push can send, in the order the dialog lists them.
const PUSH_RESOURCES: { id: Resource; label: string }[] = [
  { id: "ult", label: "ULT" },
  { id: "ust", label: "UST" },
  { id: "tn", label: "tN" },
  { id: "tq", label: "tQ" },
  { id: "twl", label: "tWL" },
];
const ALL_PUSH_RESOURCES: Resource[] = PUSH_RESOURCES.map((r) => r.id);

// Plain text for a failed lock or unlock request.
function lockErrorText(e: unknown, code: string): string {
  if (e instanceof ApiError && e.status === 403) {
    const body = e.body as { reason?: string } | undefined;
    return body?.reason === "not_a_lock_admin" ? NOT_ADMIN_MESSAGE : "You don't have permission to change locks.";
  }
  const msg = e instanceof Error ? e.message : String(e);
  return `Couldn't update the lock for ${code}: ${msg}`;
}

// Steps of the "Unlock and load" dialog (#1564).
// "relocked": the load 423'd because someone locked the book again between
// the unlock and the load, so it is locked, not "unlocked but not loaded".
type LoadStep = "confirm" | "unlocking" | "loading" | "done" | "unlockFailed" | "loadFailed" | "relocked";

function loadFailStep(e: unknown): LoadStep {
  return e instanceof ApiError && e.status === 423 && isBookLockedBody(e.body) ? "relocked" : "loadFailed";
}

export function BookLocksDialog({
  open,
  onClose,
  onChanged,
  books,
  notLoaded,
  canManageLocks,
  refresh,
  onOpenBook,
}: Props) {
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Follow-up prompt after a book is *locked* (not unlocked) — a re-lock
  // typically means an editor's fix just landed in D1 while the book was
  // briefly open, and that fix otherwise sits unpushed until the next
  // nightly export. Holds the just-locked book code; null when no prompt is
  // showing. `pushState` tracks the push-now action itself.
  const [pushPrompt, setPushPrompt] = useState<string | null>(null);
  // Defaults to staging: the safe intent should be the one you get by not
  // thinking about it, since the unsafe one rewrites a released book.
  const [stageForReview, setStageForReview] = useState(true);
  // #1406: which resources to push. All ticked by default, so not touching
  // the checkboxes pushes everything, as before.
  const [pushResources, setPushResources] = useState<Resource[]>(ALL_PUSH_RESOURCES);
  const [pushState, setPushState] = useState<"idle" | "pushing" | "done" | "error">("idle");
  const [pushResult, setPushResult] = useState<PushLockedBookResponse | null>(null);
  const [pushError, setPushError] = useState<string | null>(null);

  // "Unlock and load" for a locked book that isn't loaded. `loadBook` is the
  // book the dialog is open for; null when closed.
  const [loadBook, setLoadBook] = useState<string | null>(null);
  const [loadStep, setLoadStep] = useState<LoadStep>("confirm");
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadBusy = loadStep === "unlocking" || loadStep === "loading";

  // Reset transient error state each time the dialog opens, and pick up
  // whatever lock state changed while it was closed.
  useEffect(() => {
    if (open) {
      setError(null);
      setPending(null);
      refresh();
    }
  }, [open, refresh]);

  const byCode = new Map(books.map((b) => [b.book, b]));
  const loadedSet = new Set(byCode.keys());

  const toggle = async (code: string, locked: boolean, loaded = true) => {
    setPending(code);
    setError(null);
    try {
      if (locked) {
        await api.unlockBook(code);
      } else {
        await api.lockBook(code);
        // Just locked it (was unlocked a moment ago) — offer to push now
        // rather than leaving the fix stranded until the nightly export.
        // Only takes the slot if no prompt is already showing (or pushing)
        // for a DIFFERENT book — e.g. lock A, then lock B before A's request
        // resolves; A's completion must not yank away B's still-open prompt.
        // The functional form reads live state, not this closure's possibly
        // stale `pushPrompt`. pushState/pushResult/pushError need no reset
        // here: they only move off idle/null while pushPrompt is non-null
        // (see doPushNow), and closePushPrompt always resets all four
        // together — so whenever pushPrompt is null, the other three
        // already are too.
        // A book that isn't loaded has nothing in D1 to push.
        if (loaded) setPushPrompt((prev) => prev ?? code);
      }
      refresh();
      onChanged?.();
    } catch (e) {
      setError(lockErrorText(e, code));
    } finally {
      setPending(null);
    }
  };

  const openLoadDialog = (code: string) => {
    setLoadBook(code);
    setLoadStep("confirm");
    setLoadError(null);
  };

  const closeLoadDialog = () => {
    setLoadBook(null);
    setLoadStep("confirm");
    setLoadError(null);
  };

  // Unlock, then load. A failed load leaves the book unlocked on purpose: the
  // dialog says so and offers Retry load, and opening the book from the book
  // picker retries too. Re-locking is a separate, deliberate admin action.
  const doUnlockAndLoad = async () => {
    if (!loadBook) return;
    const code = loadBook;
    setLoadStep("unlocking");
    setLoadError(null);
    const outcome = await unlockAndLoad({
      unlock: () => api.unlockBook(code),
      load: () => api.importBook(code),
      onLoading: () => setLoadStep("loading"),
    });
    if (outcome.kind === "loaded") {
      setLoadStep("done");
    } else if (outcome.kind === "unlockFailed") {
      setLoadError(lockErrorText(outcome.error, code));
      setLoadStep("unlockFailed");
    } else {
      setLoadError(loadErrorText(outcome.error));
      setLoadStep(loadFailStep(outcome.error));
    }
    refresh();
    onChanged?.();
  };

  const retryLoad = async () => {
    if (!loadBook) return;
    setLoadStep("loading");
    setLoadError(null);
    try {
      await api.importBook(loadBook);
      setLoadStep("done");
    } catch (e) {
      setLoadError(loadErrorText(e));
      setLoadStep(loadFailStep(e));
    }
    refresh();
    onChanged?.();
  };

  const closePushPrompt = () => {
    setPushPrompt(null);
    setPushState("idle");
    setPushResult(null);
    setPushError(null);
    // Reset the intent too, and specifically so that "publish unreviewed" cannot
    // be inherited. Unticking it for one book and then locking another would
    // otherwise present the next prompt already set to publish straight to
    // master, for a book nobody made that decision about. The safe default has
    // to be re-chosen each time, per book.
    setStageForReview(true);
    // Same for the resource choice: it was made for one book, not the next.
    setPushResources(ALL_PUSH_RESOURCES);
  };

  const doPushNow = async () => {
    if (!pushPrompt) return;
    setPushState("pushing");
    setPushError(null);
    try {
      const res = await api.pushLockedBookToDoor43(
        pushPrompt,
        stageForReview ? reviewBranchFor(pushPrompt) : undefined,
        pushResources,
      );
      setPushResult(res);
      setPushState("done");
    } catch (e) {
      // Mirror toggle()'s pattern: surface the server's specific reason
      // (e.g. someone else unlocked the book in the meantime) instead of a
      // bare "HTTP 400".
      if (e instanceof ApiError) {
        const body = e.body as { error?: string; reason?: string } | undefined;
        const msg =
          body?.reason === "not_a_lock_admin"
            ? NOT_ADMIN_MESSAGE
            : body?.error === "book_not_locked"
              ? "This book isn't locked anymore — someone may have unlocked it."
              : body?.error === "book_not_imported"
                ? "This book has never been imported, so there's nothing to push."
                : e.message;
        setPushError(msg);
      } else {
        setPushError(e instanceof Error ? e.message : String(e));
      }
      setPushState("error");
    }
  };

  return (
    <>
      <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
        <DialogTitle>Book locks</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
            A locked book cannot be edited and is frozen out of the nightly
            Door43 export. Published books are locked automatically.
          </Typography>
          {error && (
            <Alert severity="error" sx={{ mb: 1.5 }} onClose={() => setError(null)}>
              {error}
            </Alert>
          )}
          {!canManageLocks && (
            <Alert severity="info" sx={{ mb: 1.5 }}>
              {NOT_ADMIN_MESSAGE}
            </Alert>
          )}
          <List dense sx={{ maxHeight: 420, overflowY: "auto" }}>
            {BOOKS.map(({ code, name }) => {
              const entry = byCode.get(code);
              const state = classifyLockRow(code, loadedSet, notLoaded);
              if (state.kind === "lockedNotLoaded") {
                // Locked and not loaded: an import would 423, so a plain toggle
                // would only unlock half the way. Admins get Unlock and load,
                // which unlocks and then loads, behind a confirmation.
                const published = state.source === "published";
                return (
                  <ListItem
                    key={code}
                    secondaryAction={
                      canManageLocks ? (
                        <Button
                          size="small"
                          variant="outlined"
                          startIcon={<LockOpenIcon fontSize="small" />}
                          disabled={loadBook !== null}
                          onClick={() => openLoadDialog(code)}
                          aria-label={`unlock and load ${name}`}
                        >
                          Unlock and load
                        </Button>
                      ) : (
                        <Tooltip title={NOT_ADMIN_MESSAGE}>
                          <span>
                            <IconButton edge="end" size="small" disabled aria-label={`${name} is locked`}>
                              <LockIcon fontSize="small" />
                            </IconButton>
                          </span>
                        </Tooltip>
                      )
                    }
                  >
                    <ListItemText
                      sx={{ pr: canManageLocks ? 16 : 0 }}
                      primary={
                        <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
                          <Typography variant="body2" color="text.disabled">
                            {name}
                          </Typography>
                          <Chip
                            size="small"
                            label={published ? "published, not loaded" : "locked, not loaded"}
                            color={published ? "primary" : "default"}
                            variant="outlined"
                          />
                        </Box>
                      }
                      secondary={state.reason ?? undefined}
                    />
                  </ListItem>
                );
              }
              if (state.kind === "notLoaded") {
                // Not loaded and not locked: opening it from the book picker
                // loads it. Admins can still lock it here, e.g. after an
                // Unlock and load whose load failed (#1564).
                const lockButton = (
                  <IconButton
                    edge="end"
                    size="small"
                    disabled={!canManageLocks || pending === code}
                    onClick={() => toggle(code, false, false)}
                    aria-label={`lock ${name}`}
                  >
                    <LockOpenIcon fontSize="small" />
                  </IconButton>
                );
                return (
                  <ListItem
                    key={code}
                    secondaryAction={
                      <Tooltip
                        title={
                          canManageLocks
                            ? "Not loaded yet. Opening it from the book picker loads it."
                            : NOT_ADMIN_MESSAGE
                        }
                      >
                        <span>{lockButton}</span>
                      </Tooltip>
                    }
                  >
                    <ListItemText
                      primary={
                        <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
                          <Typography variant="body2" color="text.disabled">
                            {name}
                          </Typography>
                          <Chip size="small" label="not loaded" variant="outlined" />
                        </Box>
                      }
                    />
                  </ListItem>
                );
              }
              // "unknown" means the server didn't send lock state for books
              // that aren't loaded (an older server, or the list failed). Show
              // it as unknown rather than guess, with the toggle disabled.
              const notImported = state.kind === "unknown";
              const locked = entry?.locked ?? false;
              const disabled = notImported || !canManageLocks || pending === code;
              const control = (
                <IconButton
                  edge="end"
                  size="small"
                  disabled={disabled}
                  onClick={() => toggle(code, locked)}
                  aria-label={locked ? `unlock ${name}` : `lock ${name}`}
                >
                  {notImported ? (
                    <HelpOutlineIcon fontSize="small" />
                  ) : locked ? (
                    <LockIcon fontSize="small" />
                  ) : (
                    <LockOpenIcon fontSize="small" />
                  )}
                </IconButton>
              );
              const tooltipTitle = notImported
                ? "Not imported yet — lock state unknown here"
                : NOT_ADMIN_MESSAGE;
              return (
                <ListItem
                  key={code}
                  secondaryAction={
                    canManageLocks && !notImported ? (
                      control
                    ) : (
                      <Tooltip title={tooltipTitle}>
                        <span>{control}</span>
                      </Tooltip>
                    )
                  }
                >
                  <ListItemText
                    primary={
                      <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
                        <Typography
                          variant="body2"
                          color={notImported ? "text.disabled" : "text.primary"}
                        >
                          {name}
                        </Typography>
                        {notImported ? (
                          <Chip size="small" label="not imported" variant="outlined" />
                        ) : (
                          locked && (
                            <Chip
                              size="small"
                              label={entry?.lockSource === "published" ? "published" : "locked"}
                              color={entry?.lockSource === "published" ? "primary" : "default"}
                              variant="outlined"
                            />
                          )
                        )}
                      </Box>
                    }
                    secondary={notImported ? undefined : locked ? entry?.lockReason ?? undefined : undefined}
                  />
                </ListItem>
              );
            })}
          </List>
        </DialogContent>
        <DialogActions>
          <Button onClick={onClose}>Close</Button>
        </DialogActions>
      </Dialog>
      <Dialog
        open={pushPrompt !== null}
        // While the push request is in flight, ignore Escape/backdrop
        // dismissal — closing here only hides the dialog, it doesn't cancel
        // the request, so dismissing early would silently drop the
        // queued/error result onto a dialog nobody can see anymore.
        onClose={pushState === "pushing" ? undefined : closePushPrompt}
        disableEscapeKeyDown={pushState === "pushing"}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle>Push to Door43?</DialogTitle>
        <DialogContent>
          {pushState === "idle" && pushPrompt && (
            <Stack spacing={1.5}>
              <Typography variant="body2">
                {bookName(pushPrompt)} is now locked. Push it to Door43 now instead of waiting for the
                nightly export? This sends the resources ticked below, bypassing the lock just for
                this push.
              </Typography>
              <Box>
                {PUSH_RESOURCES.map(({ id, label }) => (
                  <FormControlLabel
                    key={id}
                    control={
                      <Checkbox
                        size="small"
                        checked={pushResources.includes(id)}
                        onChange={(e) =>
                          setPushResources((prev) =>
                            e.target.checked
                              ? ALL_PUSH_RESOURCES.filter((r) => r === id || prev.includes(r))
                              : prev.filter((r) => r !== id),
                          )
                        }
                      />
                    }
                    label={label}
                  />
                ))}
              </Box>
              {/* Two genuinely different intents, and the dialog used to offer only
                  the riskier one. "Publish now" is right when you own the change and
                  want it live. Staging is right for a PUBLISHED book, where merging
                  means re-cutting a release — that call belongs to a maintainer, not
                  to whoever happened to fix a typo. */}
              <FormControlLabel
                control={
                  <Checkbox
                    checked={stageForReview}
                    onChange={(e) => setStageForReview(e.target.checked)}
                  />
                }
                label="Stage for maintainer review instead of publishing"
              />
              <Alert severity={stageForReview ? "info" : "warning"}>
                {stageForReview
                  ? `Lands on the “${reviewBranchFor(pushPrompt)}” branch and opens a pull request. Nothing merges by itself — a maintainer reviews it and re-releases.`
                  : "Merges directly to master. Door43 publishes it without review, which for a released book rewrites what people have already downloaded."}
              </Alert>
            </Stack>
          )}
          {pushState === "pushing" && <Typography variant="body2">Pushing…</Typography>}
          {pushState === "done" && pushResult && (
            <Stack spacing={0.5}>
              {pushResult.pushed.map((p) =>
                "instanceId" in p ? (
                  <Typography key={p.resource} variant="body2">
                    {p.resource.toUpperCase()}: queued
                  </Typography>
                ) : (
                  <Typography key={p.resource} variant="body2" color="error">
                    {p.resource.toUpperCase()}: {p.error}
                  </Typography>
                ),
              )}
              {/* Whoever chose review needs something to hand the maintainer.
                  "queued" alone doesn't say it was staged, or where to look.
                  Gated on at least one instance actually being created, NOT on
                  pushState: `done` is any HTTP 200, so a response where all five
                  creates failed would otherwise print a reassuring "Staged on …"
                  directly above five error lines contradicting it. */}
              {!pushResult.pushed.some((p) => "instanceId" in p) && (
                <Alert severity="error" sx={{ mt: 1 }}>
                  Nothing was queued — every resource failed to start.{" "}
                  {bookName(pushPrompt ?? "")} has not been{" "}
                  {stageForReview ? "staged" : "pushed"}.
                </Alert>
              )}
              {stageForReview && pushPrompt && pushResult.pushed.some((p) => "instanceId" in p) && (
                <Alert severity="info" sx={{ mt: 1 }}>
                  Staged on <strong>{reviewBranchFor(pushPrompt)}</strong>. A pull request opens on
                  Door43 for each resource that had changes (a resource with nothing to push opens
                  none). Nothing merges on its own — send the branch name to whoever re-releases{" "}
                  {bookName(pushPrompt)}.
                </Alert>
              )}
            </Stack>
          )}
          {pushState === "error" && (
            <Alert severity="error">
              Couldn't push {bookName(pushPrompt ?? "")}: {pushError}
            </Alert>
          )}
        </DialogContent>
        <DialogActions>
          {pushState === "idle" && (
            <>
              <Button onClick={closePushPrompt}>Not now</Button>
              <Button onClick={doPushNow} variant="contained" disabled={pushResources.length === 0}>
                {stageForReview ? "Stage for review" : "Publish now"}
              </Button>
            </>
          )}
          {pushState !== "idle" && pushState !== "pushing" && (
            <Button onClick={closePushPrompt}>Close</Button>
          )}
        </DialogActions>
      </Dialog>
      <Dialog
        open={loadBook !== null}
        // In flight, closing would only hide the dialog, not stop the requests,
        // and the result (above all "unlocked but not loaded") would be lost.
        onClose={loadBusy ? undefined : closeLoadDialog}
        disableEscapeKeyDown={loadBusy}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle>Unlock and load {loadBook ? bookName(loadBook) : ""}?</DialogTitle>
        <DialogContent>
          {loadStep === "confirm" && loadBook && (
            <Stack spacing={1}>
              <Typography variant="body2">This will:</Typography>
              <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
                <Typography component="li" variant="body2">
                  Unlock {bookName(loadBook)}, so anyone with editor rights can edit it.
                </Typography>
                <Typography component="li" variant="body2">
                  Let the nightly export write it to Door43 master again.
                </Typography>
                <Typography component="li" variant="body2">
                  Load it now from Door43 master.
                </Typography>
              </Box>
              <Typography variant="body2" color="text.secondary">
                You can lock it again later from this list.
              </Typography>
            </Stack>
          )}
          {loadBusy && (
            <Stack direction="row" spacing={1.5} alignItems="center">
              <CircularProgress size={18} />
              <Typography variant="body2">
                {loadStep === "unlocking"
                  ? "Unlocking…"
                  : `Loading ${loadBook ? bookName(loadBook) : ""} from Door43… this can take a minute.`}
              </Typography>
            </Stack>
          )}
          {loadStep === "done" && loadBook && (
            <Alert severity="success">
              {bookName(loadBook)} is unlocked and loaded.
            </Alert>
          )}
          {loadStep === "unlockFailed" && (
            <Alert severity="error">
              Couldn't unlock {loadBook ? bookName(loadBook) : ""}, so nothing changed. {loadError}
            </Alert>
          )}
          {loadStep === "relocked" && loadBook && (
            <Alert severity="error">
              {bookName(loadBook)} wasn't loaded. {loadError}
            </Alert>
          )}
          {loadStep === "loadFailed" && loadBook && (
            <Alert severity="warning">
              {bookName(loadBook)} is now unlocked but not loaded: {loadError}
              <br />
              Retry load below, or open it from the book picker, which also retries the load.
            </Alert>
          )}
        </DialogContent>
        <DialogActions>
          {loadStep === "confirm" && (
            <>
              <Button onClick={closeLoadDialog}>Cancel</Button>
              <Button onClick={doUnlockAndLoad} variant="contained">
                Unlock and load
              </Button>
            </>
          )}
          {(loadStep === "unlockFailed" || loadStep === "loadFailed" || loadStep === "relocked") && (
            <Button onClick={closeLoadDialog}>Close</Button>
          )}
          {loadStep === "loadFailed" && (
            <Button onClick={retryLoad} variant="contained">
              Retry load
            </Button>
          )}
          {loadStep === "done" && (
            <>
              <Button onClick={closeLoadDialog}>Close</Button>
              {onOpenBook && loadBook && (
                <Button
                  variant="contained"
                  onClick={() => {
                    const code = loadBook;
                    closeLoadDialog();
                    onClose();
                    onOpenBook(code);
                  }}
                >
                  Open {bookName(loadBook)}
                </Button>
              )}
            </>
          )}
        </DialogActions>
      </Dialog>
    </>
  );
}
