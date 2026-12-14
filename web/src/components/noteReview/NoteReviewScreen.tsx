// Note review: volunteers compare each AI-rewritten translation note with the
// current one, then approve it, edit it and approve, or keep the current note.
// Full page at #/review/BOOK/CH. A port of BPtranslate's Rapid check list.
//
// Approving is two calls: PATCH the tn row (the normal edit path, with
// If-Match), then record the decision with the version that landed. Keeping
// the current note only records the decision.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import MenuItem from "@mui/material/MenuItem";
import Select from "@mui/material/Select";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import Typography from "@mui/material/Typography";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import CheckIcon from "@mui/icons-material/Check";
import {
  api,
  isViewerReadOnly,
  type ChapterPayload,
  type NoteReviewChapterSummary,
  type NoteReviewBookSummary,
  type NoteReviewItem,
  type TnRow,
} from "../../sync/api";
import { bookName } from "../../lib/bookNames";
import {
  approveDecision,
  bulkResultMessage,
  canApprove,
  changedSinceBase,
  display,
  effectiveStatus,
  LOCKED_MESSAGE,
  nextPendingIndex,
  reviewErrorMessage,
  shortSupportRef,
  visibleItems,
  type FilterMode,
  type ReviewError,
} from "../../lib/noteReview";
import { ReviewList, type ReviewRow } from "./ReviewList";
import { VersePanel } from "./VersePanel";
import { ConfirmDialog } from "../ConfirmDialog";

interface Props {
  book: string;
  chapter: number;
  onNavigate: (book: string, chapter: number) => void;
  onExit: () => void;
}

type Banner = { severity: "success" | "warning" | "error" | "info"; text: string };

export function NoteReviewScreen({ book, chapter, onNavigate, onExit }: Props) {
  const viewer = isViewerReadOnly();
  const [reviewBooks, setReviewBooks] = useState<NoteReviewBookSummary[]>([]);
  const [chapters, setChapters] = useState<NoteReviewChapterSummary[]>([]);
  const [locked, setLocked] = useState(false);
  const [items, setItems] = useState<NoteReviewItem[]>([]);
  const [chapterData, setChapterData] = useState<ChapterPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [confirmStale, setConfirmStale] = useState<NoteReviewItem | null>(null);
  const [filter, setFilter] = useState<FilterMode>("pending");
  // Rows resolved during this visit: they stay listed under "Pending only" until
  // the chapter is reloaded or the filter changes, so the cursor does not jump.
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const [cursorId, setCursorId] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [bulkRunning, setBulkRunning] = useState(false);
  const [banner, setBanner] = useState<Banner | null>(null);

  // Latest values for the async action loops, which outlive a render.
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const busyRef = useRef(false);

  // Book-level data: which books have rows, the lock, and the chapter counts.
  const loadSummary = useCallback(() => {
    api.getNoteReviewBooks().then((r) => setReviewBooks(r.books)).catch(() => setReviewBooks([]));
    api.getNoteReview(book).then((r) => setChapters(r.chapters)).catch(() => setChapters([]));
  }, [book]);
  useEffect(() => {
    loadSummary();
    api
      .getBooks()
      .then((r) => setLocked(r.books.find((b) => b.book === book)?.locked ?? false))
      .catch(() => setLocked(false));
  }, [book, loadSummary]);

  // The chapter's review rows plus its scripture and tn rows (quote, support reference).
  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    setLoadError(null);
    setEditing(false);
    setTouched(new Set());
    Promise.all([
      api.getNoteReview(book, chapter, ctrl.signal),
      api.getChapter(book, chapter, ctrl.signal).catch(() => null),
    ])
      .then(([review, chap]) => {
        if (ctrl.signal.aborted) return;
        setItems(review.items);
        setChapterData(chap);
        setCursorId(null);
        setLoading(false);
      })
      .catch((e) => {
        if (ctrl.signal.aborted) return;
        setItems([]);
        setChapterData(null);
        setLoadError(e?.status === 400 ? `${book} isn't a book code we recognise.` : "Couldn't load the notes. Try again.");
        setLoading(false);
      });
    return () => ctrl.abort();
  }, [book, chapter, reloadKey]);

  const reload = useCallback(() => {
    setReloadKey((k) => k + 1);
    loadSummary();
  }, [loadSummary]);

  const changeFilter = (next: FilterMode) => {
    setFilter(next);
    setTouched(new Set());
  };

  const tnById = useMemo(() => {
    const m = new Map<string, TnRow>();
    for (const r of chapterData?.tn ?? []) m.set(r.id, r);
    return m;
  }, [chapterData]);

  const visible = useMemo(() => visibleItems(items, filter, touched), [items, filter, touched]);
  const current = visible.find((i) => i.id === cursorId) ?? visible[0] ?? null;
  const currentId = current?.id ?? null;
  const actionsOff = viewer || locked;
  const ctx = { locked, viewer };

  const rows: ReviewRow[] = useMemo(
    () =>
      visible.map((item) => {
        const tn = tnById.get(item.id);
        const status = effectiveStatus(item);
        return {
          item,
          status,
          changed: changedSinceBase(item),
          quote: tn?.quote ?? "",
          supportRef: shortSupportRef(tn?.support_reference),
          isCurrent: item.id === currentId,
          approvable: canApprove(item, { locked: false, viewer: false }) && status !== "approved",
        };
      }),
    [visible, tnById, currentId],
  );

  const tnCurrent = current ? tnById.get(current.id) : undefined;
  const origQuote = tnCurrent?.quote ?? null;

  // ── actions ────────────────────────────────────────────────────────────

  // Replace one item with the server's copy and move the cursor to the next
  // pending row (rows resolved here stay visible via `touched`).
  const commit = (updated: NoteReviewItem, moveCursor: boolean) => {
    const nextItems = itemsRef.current.map((i) => (i.id === updated.id ? updated : i));
    itemsRef.current = nextItems;
    setItems(nextItems);
    setTouched((prev) => new Set(prev).add(updated.id));
    if (moveCursor) {
      const nextTouched = new Set(touched).add(updated.id);
      const nextVisible = visibleItems(nextItems, filter, nextTouched);
      const at = nextVisible.findIndex((i) => i.id === updated.id);
      const n = nextPendingIndex(nextVisible, at);
      if (n >= 0) setCursorId(nextVisible[n].id);
    }
  };

  const fail = (err: ReviewError) => {
    setBanner({ severity: "error", text: err.message });
    if (err.reload) reload();
  };

  // Writes the note, then records the decision. Returns an error, or null.
  const approveOne = async (item: NoteReviewItem, typed: string | undefined, moveCursor: boolean): Promise<ReviewError | null> => {
    if (item.current_version == null) return { message: "Couldn't save. Try again.", reload: false };
    const { text, status } = approveDecision(item, typed);
    let updated: TnRow;
    try {
      updated = await api.patchRow<TnRow>("tn", item.id, item.current_version, { note: text }, { book });
    } catch (e) {
      return reviewErrorMessage(e, "patch");
    }
    try {
      const res = await api.resolveNoteReview(book, item.id, { status, version: updated.version, note: updated.note ?? text });
      commit(res, moveCursor);
      return null;
    } catch (e) {
      return reviewErrorMessage(e, "resolve");
    }
  };

  const keepOne = async (item: NoteReviewItem, status: "kept" | "pending", moveCursor: boolean): Promise<ReviewError | null> => {
    try {
      const res = await api.resolveNoteReview(book, item.id, { status });
      commit(res, moveCursor);
      return null;
    } catch (e) {
      return reviewErrorMessage(e, "resolve");
    }
  };

  // One action at a time.
  const guarded = async (fn: () => Promise<ReviewError | null>): Promise<boolean> => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    setBanner(null);
    try {
      const err = await fn();
      if (err) {
        fail(err);
        return false;
      }
      loadSummary();
      return true;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const approveItem = (item: NoteReviewItem) => {
    if (!canApprove(item, ctx) || effectiveStatus(item) === "approved") return;
    // Approving would replace an edit someone made after the AI's copy: ask.
    if (changedSinceBase(item)) {
      setConfirmStale(item);
      return;
    }
    void guarded(() => approveOne(item, undefined, true));
  };
  const approveCurrent = () => current && approveItem(current);
  const startEdit = () => {
    if (!current || actionsOff || !canApprove(current, ctx)) return;
    setDraft(display(current.ai_note));
    setEditing(true);
  };
  const stopEdit = () => setEditing(false);
  const saveEdit = () => {
    if (!current || !editing) return;
    const item = current;
    void guarded(() => approveOne(item, draft, true)).then((ok) => {
      if (ok) setEditing(false);
    });
  };
  const keepCurrent = () => {
    if (current && !actionsOff && !current.row_gone) void guarded(() => keepOne(current, "kept", true));
  };
  const undoKeep = () => {
    if (current && !actionsOff) void guarded(() => keepOne(current, "pending", false));
  };

  // Bulk: sequential, one row at a time. Returns the ids still needing a look.
  const runBulk = async (
    ids: string[],
    verb: "Approved" | "Kept",
    one: (item: NoteReviewItem) => Promise<ReviewError | null>,
  ): Promise<string[]> => {
    if (busyRef.current) return ids;
    busyRef.current = true;
    setBusy(true);
    setBulkRunning(true);
    setBanner(null);
    const left: string[] = [];
    let firstError: ReviewError | null = null;
    let reloadNeeded = false;
    let skippedEdited = 0;
    // Bulk verbs act only on notes still waiting for a decision: a note
    // someone already approved, edited or kept (still shown while the filter
    // keeps touched rows) is never changed by a select-all.
    const todo = ids.filter((id) => {
      const item = itemsRef.current.find((i) => i.id === id);
      return item != null && effectiveStatus(item) === "pending";
    });
    try {
      for (const id of todo) {
        const item = itemsRef.current.find((i) => i.id === id);
        if (!item || !canApprove(item, ctx)) {
          left.push(id);
          continue;
        }
        // Someone edited this note after the AI copied it: approving would
        // replace their edit, so bulk approve leaves it for a one-by-one look.
        if (verb === "Approved" && changedSinceBase(item)) {
          left.push(id);
          skippedEdited++;
          continue;
        }
        const err = await one(item);
        if (err) {
          left.push(id);
          firstError ??= err;
          reloadNeeded ||= err.reload;
          if (err.message === LOCKED_MESSAGE) {
            // Every later row would fail the same way.
            left.push(...todo.slice(todo.indexOf(id) + 1));
            break;
          }
        }
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
      setBulkRunning(false);
    }
    const done = todo.length - left.length;
    const text =
      (todo.length === 0 ? "None of the selected notes is waiting for a decision." : bulkResultMessage(verb, done, todo.length)) +
      (skippedEdited > 0
        ? ` ${skippedEdited} ${skippedEdited === 1 ? "was" : "were"} edited by someone after the AI copy; approve ${skippedEdited === 1 ? "it" : "them"} one at a time.`
        : "") +
      (firstError ? ` ${firstError.message}` : "");
    setBanner({ severity: left.length === 0 ? "success" : "warning", text });
    if (reloadNeeded) reload();
    else loadSummary();
    return left;
  };
  const bulkApprove = (ids: string[]) => runBulk(ids, "Approved", (item) => approveOne(item, undefined, false));
  const bulkKeep = (ids: string[]) => runBulk(ids, "Kept", (item) => keepOne(item, "kept", false));

  // ── navigation ─────────────────────────────────────────────────────────

  const idx = visible.findIndex((i) => i.id === currentId);
  const select = (id: string) => {
    if (!editing) setCursorId(id);
  };
  const move = (delta: number) => {
    if (editing) return;
    const n = idx + delta;
    if (n >= 0 && n < visible.length) setCursorId(visible[n].id);
  };
  const verseJump = (dir: 1 | -1): (() => void) | null => {
    if (!current) return null;
    const target =
      dir === 1
        ? visible.find((i, k) => k > idx && i.verse !== current.verse)
        : (() => {
            const prevVerse = [...visible].slice(0, Math.max(idx, 0)).reverse().find((i) => i.verse !== current.verse);
            return prevVerse ? visible.find((i) => i.verse === prevVerse.verse) : undefined;
          })();
    return target ? () => select(target.id) : null;
  };

  // ── header pieces ──────────────────────────────────────────────────────

  const totalAll = chapters.reduce((a, c) => a + c.total, 0);
  const pendingAll = chapters.reduce((a, c) => a + c.pending, 0);
  const bookOptions = reviewBooks.some((b) => b.book === book) ? reviewBooks.map((b) => b.book) : [book, ...reviewBooks.map((b) => b.book)];
  const chapterOptions = chapters.some((c) => c.chapter === chapter)
    ? chapters
    : [...chapters, { chapter, total: 0, pending: 0 }].sort((a, b) => a.chapter - b.chapter);

  const topLine = (
    <Stack direction="row" alignItems="center" spacing={1.5} sx={{ px: 2, py: 1, flexWrap: "wrap", rowGap: 1, borderBottom: "1px solid", borderColor: "divider" }}>
      <Button size="small" startIcon={<ArrowBackIcon />} onClick={onExit}>
        Back to the editor
      </Button>
      <Typography variant="h6" component="h1" sx={{ fontSize: "1.125rem", fontWeight: 700 }}>
        Review AI note rewrites
      </Typography>
      <Select
        size="small"
        value={book}
        onChange={(e) => onNavigate(e.target.value, 1)}
        inputProps={{ "aria-label": "Book" }}
        sx={{ minWidth: 150 }}
      >
        {bookOptions.map((b) => (
          <MenuItem key={b} value={b}>
            {b} — {bookName(b)}
          </MenuItem>
        ))}
      </Select>
      <Select
        size="small"
        value={chapter}
        onChange={(e) => onNavigate(book, Number(e.target.value))}
        inputProps={{ "aria-label": "Chapter" }}
        sx={{ minWidth: 130 }}
      >
        {chapterOptions.map((c) => (
          <MenuItem key={c.chapter} value={c.chapter}>
            {c.chapter} ({c.pending}/{c.total})
          </MenuItem>
        ))}
      </Select>
      <Typography variant="body2" color="text.secondary" data-review-progress="">
        {totalAll > 0 ? `${totalAll - pendingAll} of ${totalAll} reviewed` : "No notes to review"}
      </Typography>
      <ToggleButtonGroup
        size="small"
        exclusive
        value={filter}
        onChange={(_, v: FilterMode | null) => v && changeFilter(v)}
        aria-label="Which notes to show"
        sx={{ marginInlineStart: "auto" }}
      >
        <ToggleButton value="pending">Pending only</ToggleButton>
        <ToggleButton value="all">All</ToggleButton>
      </ToggleButtonGroup>
    </Stack>
  );

  // ── editor and footer ──────────────────────────────────────────────────

  const editor = (
    <Box data-review-editor="">
      <TextField
        multiline
        fullWidth
        autoFocus
        minRows={3}
        size="small"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        inputProps={{ "aria-label": "Edit the rewrite", dir: "auto" }}
        sx={{ "& textarea": { fontSize: "0.8125rem", lineHeight: 1.5 } }}
      />
      <Stack direction="row" spacing={1} sx={{ mt: 0.75 }}>
        <Button size="small" variant="contained" startIcon={<CheckIcon />} disabled={busy || actionsOff} onClick={saveEdit}>
          Save &amp; approve
        </Button>
        <Button size="small" disabled={busy} onClick={stopEdit}>
          Cancel
        </Button>
        <Typography variant="caption" color="text.secondary" sx={{ alignSelf: "center" }}>
          Ctrl/Cmd+Enter saves, Esc cancels
        </Typography>
      </Stack>
    </Box>
  );

  const curStatus = current ? effectiveStatus(current) : null;
  const footer =
    current && !viewer ? (
      <Box component="footer" data-review-footer="" sx={{ bgcolor: "background.paper", borderBlockStart: "1px solid", borderColor: "divider" }}>
        <Stack direction="row" alignItems="center" spacing={1} sx={{ paddingInline: 2.5, paddingBlock: 1, flexWrap: "wrap", rowGap: 0.75 }}>
          {current.row_gone ? (
            <Typography variant="body2" color="text.secondary">
              This note was deleted in Bible Editor, so there is nothing to approve.
            </Typography>
          ) : (
            <>
              <Button
                disabled={busy || actionsOff || !canApprove(current, ctx) || curStatus === "approved" || editing}
                onClick={approveCurrent}
                startIcon={<CheckIcon />}
                sx={{ minHeight: 36, borderRadius: "12px", fontWeight: 700, bgcolor: "success.main", color: "success.contrastText", "&:hover": { bgcolor: "success.main", filter: "brightness(0.95)" }, "&.Mui-disabled": { opacity: 0.5, color: "success.contrastText" } }}
              >
                Approve (A)
              </Button>
              <Button
                variant="outlined"
                disabled={busy || actionsOff || !canApprove(current, ctx) || editing}
                onClick={startEdit}
                sx={{ minHeight: 36, borderRadius: "12px", fontWeight: 700 }}
              >
                Edit (E)
              </Button>
              {current.status === "kept" ? (
                <Button disabled={busy || actionsOff} onClick={undoKeep} sx={{ minHeight: 36, fontWeight: 700 }}>
                  Undo keep
                </Button>
              ) : (
                <Button
                  disabled={busy || actionsOff || current.status !== "pending" || editing}
                  onClick={keepCurrent}
                  sx={{ minHeight: 36, fontWeight: 700 }}
                >
                  Keep current
                </Button>
              )}
              {current.status !== "pending" && current.resolved_by_username && (
                <Typography variant="caption" color="text.secondary">
                  {current.status === "kept" ? "Kept" : current.status === "edited" ? "Edited" : "Approved"} by {current.resolved_by_username}
                </Typography>
              )}
            </>
          )}
          <Typography variant="caption" color="text.secondary" sx={{ marginInlineStart: "auto !important", textAlign: "end" }}>
            J/K move · A approve · E edit · X check · [ ] verse
          </Typography>
        </Stack>
      </Box>
    ) : null;

  // ── render ─────────────────────────────────────────────────────────────

  const hasRows = items.length > 0;
  let body: ReactNode;
  if (loading) {
    body = (
      <Stack alignItems="center" justifyContent="center" sx={{ flex: 1 }}>
        <CircularProgress />
      </Stack>
    );
  } else if (loadError) {
    body = (
      <Stack alignItems="center" justifyContent="center" spacing={1.5} sx={{ flex: 1 }}>
        <Typography>{loadError}</Typography>
        <Button variant="outlined" onClick={reload}>
          Try again
        </Button>
      </Stack>
    );
  } else if (!hasRows) {
    body = (
      <Stack alignItems="center" justifyContent="center" spacing={1} sx={{ flex: 1, textAlign: "center", px: 2 }} data-review-empty="">
        <Typography variant="h6" sx={{ fontSize: "1.125rem" }}>
          {totalAll === 0 ? `No AI note rewrites to review in ${bookName(book)}` : `No notes to review in chapter ${chapter}`}
        </Typography>
        <Typography variant="body2" color="text.secondary">
          {totalAll === 0
            ? "An admin imports rewrites from Door43 one book at a time. Pick another book above, or check back later."
            : "Pick another chapter above."}
        </Typography>
      </Stack>
    );
  } else {
    body = (
      <ReviewList
        rows={rows}
        currentId={currentId}
        selectionScope={`${book}:${chapter}`}
        header={<VersePanel versesByVersion={chapterData?.verses ?? null} verse={current?.verse ?? null} quote={origQuote} loading={false} />}
        editing={editing}
        editor={editor}
        footer={footer}
        busy={busy}
        actionsOff={actionsOff}
        showChecks={!viewer}
        onSelect={select}
        onEdit={(id) => {
          if (editing) return;
          setCursorId(id);
          const it = items.find((i) => i.id === id);
          if (it && !actionsOff && canApprove(it, ctx)) {
            setDraft(display(it.ai_note));
            setEditing(true);
          }
        }}
        onApprove={(id) => {
          const it = items.find((i) => i.id === id);
          if (it) approveItem(it);
        }}
        onNext={() => move(1)}
        onPrev={() => move(-1)}
        onPrevVerse={verseJump(-1)}
        onNextVerse={verseJump(1)}
        onApproveCurrent={approveCurrent}
        onStartEdit={startEdit}
        onStopEdit={stopEdit}
        onSaveEdit={saveEdit}
        bulk={{ running: bulkRunning, onApprove: bulkApprove, onKeep: bulkKeep }}
      />
    );
  }

  return (
    <Box sx={{ height: "100vh", display: "flex", flexDirection: "column", bgcolor: "background.default" }}>
      {topLine}
      {locked && (
        <Alert severity="warning" sx={{ borderRadius: 0 }}>
          {LOCKED_MESSAGE}
        </Alert>
      )}
      {viewer && (
        <Alert severity="info" sx={{ borderRadius: 0 }}>
          You're signed in with read-only access, so you can look at the rewrites but not approve them.
        </Alert>
      )}
      {banner && (
        <Alert severity={banner.severity} role="status" onClose={() => setBanner(null)} sx={{ borderRadius: 0 }}>
          {banner.text}
        </Alert>
      )}
      {body}
      <ConfirmDialog
        open={confirmStale != null}
        title="Replace a newer edit?"
        description="Someone edited this note after the AI made its copy. The rewrite doesn't include that edit, so approving it replaces their change. Approve anyway, or edit the rewrite to keep their change."
        confirmLabel="Approve anyway"
        confirmColor="warning"
        onCancel={() => setConfirmStale(null)}
        onConfirm={() => {
          const item = confirmStale;
          setConfirmStale(null);
          if (item) void guarded(() => approveOne(item, undefined, true));
        }}
      />
    </Box>
  );
}
