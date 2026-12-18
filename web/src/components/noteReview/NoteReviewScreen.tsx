// Note review: volunteers compare each AI-rewritten translation note with the
// original (left column, always) and work on the right column, which starts as
// the AI rewrite. Each note gets one decision: approve (the right text becomes
// the note), keep the original, or remove the note. Any decision can be
// undone, and an approved note can be edited again. Edits can also be saved
// without approving. Full page at #/review/BOOK/CH. A port of BPtranslate's
// Rapid check list, without "Redo with AI".
//
// Each change is the normal tn_rows write first (PATCH with If-Match, or
// trash/restore), then resolve records the decision against what landed.
// Saving an edit without approving writes note_review only (never the tn row).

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
import LockIcon from "@mui/icons-material/Lock";
import LockOpenIcon from "@mui/icons-material/LockOpen";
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
  canEdit,
  canKeep,
  canRemove,
  canSaveDraft,
  canUndo,
  editorText,
  rowState,
  STATE_LABEL,
  undoTarget,
  undoTargetType,
  rightType,
  sameType,
  workingType,
  display,
  editedSinceImport,
  effectiveStatus,
  hasDraft,
  isTransientError,
  LOCKED_MESSAGE,
  nextPendingIndex,
  NOT_RECORDED_MESSAGE,
  reviewErrorMessage,
  shortSupportRef,
  splitTags,
  isFlaggedOnly,
  NOT_REWRITTEN_FILTER,
  REWRITTEN_FILTER,
  parseTagFilter,
  tagFilterLabel,
  tagFilterValue,
  shouldSkipPatch,
  visibleItems,
  workingText,
  type FilterMode,
  type ReviewError,
} from "../../lib/noteReview";
import { ReviewList, type ReviewRow } from "./ReviewList";
import { VersePanel } from "./VersePanel";
import { ConfirmDialog } from "../ConfirmDialog";
import { RowHistoryDialog } from "../RowHistoryDialog";
import { EditorTools } from "./EditorTools";
import { currentHistoryVersion, reviewHistoryVersions, REVIEW_HISTORY_FIELDS } from "../../lib/noteReviewHistory";
import type { RowHistoryEntry } from "../../sync/api";
import { QuoteBuilderPopper } from "../QuoteBuilderPopper";
import { quoteBuildSegmentsForRow } from "../../lib/quoteBuildSegments";
import { buildQuoteFromSegments, selectionFromSegments } from "../../lib/quoteBuilder";
import type { HighlightKey } from "../../lib/highlight";
import { buildVerseIndex } from "../../lib/verseRange";
import { collectStrongs } from "../../lib/hebrewLine";
import { nfc } from "../../lib/hebrew";
import { useLexicon } from "../../hooks/useLexicon";

interface Props {
  book: string;
  chapter: number;
  onNavigate: (book: string, chapter: number) => void;
  onExit: () => void;
}

type Banner = { severity: "success" | "warning" | "error" | "info"; text: string };

type VersePlacement = "top" | "inline";
const PLACEMENT_KEY = "be:reviewVersePlacement";
function readPlacement(): VersePlacement {
  try {
    return localStorage.getItem(PLACEMENT_KEY) === "inline" ? "inline" : "top";
  } catch {
    return "top";
  }
}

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
  // An approve or an edit save waiting on the "Replace a newer edit?" confirm.
  const [confirmStale, setConfirmStale] = useState<{ item: NoteReviewItem; typed?: string; typedType?: string | null } | null>(null);
  // An undo that would replace someone's later change, waiting on a confirm.
  const [confirmUndo, setConfirmUndo] = useState<{ run: () => void } | null>(null);
  const [filter, setFilter] = useState<FilterMode>("pending");
  // Show only notes carrying this AI tag ("needs alternate translation"), or all.
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  // Another book has its own tags: start it unfiltered.
  useEffect(() => setTagFilter(null), [book]);
  // Rows resolved during this visit: they stay listed under "Pending only" until
  // the chapter is reloaded or the filter changes, so the cursor does not jump.
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const [cursorId, setCursorId] = useState<string | null>(null);
  // The note the editor was opened on. The editor stays on it whatever the cursor does.
  const [editingId, setEditingId] = useState<string | null>(null);
  // The text in the open editor.
  const [editText, setEditText] = useState("");
  // The note type in the open editor (SupportReference, rc:// form).
  const [editType, setEditType] = useState<string | null>(null);
  // The note whose version history is open.
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [bulkRunning, setBulkRunning] = useState(false);
  const [banner, setBanner] = useState<Banner | null>(null);

  // Latest values for the async action loops, which outlive a render.
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const busyRef = useRef(false);
  // What a PATCH replaced, per book and note, kept until its approve is recorded, so a
  // retry that skips the PATCH can still tell the server what undo puts back.
  const replacedRef = useRef(new Map<string, { note: string; type: string | null; landed: string }>());
  const bookRef = useRef(book);
  bookRef.current = book;
  // The book and chapter on screen now. An action that started on another one
  // must not write its result into the rows shown.
  const scopeRef = useRef(`${book}:${chapter}`);
  scopeRef.current = `${book}:${chapter}`;
  // The chapter the loaded rows belong to: a reload of the same chapter keeps
  // the cursor and the touched rows.
  const loadedScopeRef = useRef("");
  const editing = editingId != null;

  // Book-level data: which books have rows, the lock, and the chapter counts.
  const loadSummary = useCallback(() => {
    // A response that arrives after the book changed is ignored.
    api.getNoteReviewBooks().then((r) => setReviewBooks(r.books)).catch(() => setReviewBooks([]));
    api
      .getNoteReview(book)
      .then((r) => {
        if (bookRef.current === book) setChapters(r.chapters);
      })
      .catch(() => {
        if (bookRef.current === book) setChapters([]);
      });
  }, [book]);
  useEffect(() => {
    loadSummary();
    api
      .getBooks()
      .then((r) => {
        if (bookRef.current === book) setLocked(r.books.find((b) => b.book === book)?.locked ?? false);
      })
      .catch(() => {
        if (bookRef.current === book) setLocked(false);
      });
  }, [book, loadSummary]);

  // The chapter's review rows plus its scripture and tn rows (quote, support reference).
  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    setLoadError(null);
    setEditingId(null);
    setConfirmStale(null);
    // Another book or chapter: drop the old rows at once, so nothing can act on
    // a row from the previous scope while the new one loads (note ids repeat
    // across books).
    if (loadedScopeRef.current !== `${book}:${chapter}`) {
      itemsRef.current = [];
      setItems([]);
    }
    Promise.all([
      api.getNoteReview(book, chapter, ctrl.signal),
      api.getChapter(book, chapter, ctrl.signal).catch(() => null),
    ])
      .then(([review, chap]) => {
        if (ctrl.signal.aborted) return;
        setItems(review.items);
        setChapterData(chap);
        const ids = new Set(review.items.map((i) => i.id));
        const sameChapter = loadedScopeRef.current === `${book}:${chapter}`;
        loadedScopeRef.current = `${book}:${chapter}`;
        setCursorId((prev) => (sameChapter && prev != null && ids.has(prev) ? prev : null));
        setTouched((prev) => (sameChapter ? new Set([...prev].filter((id) => ids.has(id))) : new Set()));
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
  const changeTagFilter = (next: string | null) => {
    setTagFilter(next);
    setTouched(new Set());
  };

  const tnById = useMemo(() => {
    const m = new Map<string, TnRow>();
    for (const r of chapterData?.tn ?? []) m.set(r.id, r);
    return m;
  }, [chapterData]);

  const visible = useMemo(() => visibleItems(items, filter, touched, tagFilter), [items, filter, touched, tagFilter]);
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
          changed: editedSinceImport(item),
          quote: tn?.quote ?? "",
          // The type shown with the right column's text, and the original type.
          supportRef: shortSupportRef(rightType(item) ?? (item.master_support_reference === undefined ? tn?.support_reference : null)),
          originalType: shortSupportRef(item.master_support_reference ?? tn?.support_reference),
          isCurrent: item.id === currentId,
          tags: splitTags(item.ai_tags),
          quoteEditable: !locked && !viewer && !item.row_gone && item.current_version != null && tn != null,
          flagged: isFlaggedOnly(item),
          // Saved but not recorded: the note already holds the text to land, the decision is missing.
          recordOnly: status === "approved" && item.status === "pending",
          draft: hasDraft(item),
          approvable: canApprove(item, { locked, viewer }),
          state: rowState(item),
          editable: canEdit(item, { locked, viewer }),
          undoable: canUndo(item, { locked, viewer }),
        };
      }),
    [visible, tnById, currentId, locked, viewer],
  );

  const tnCurrent = current ? tnById.get(current.id) : undefined;
  const origQuote = tnCurrent?.quote ?? null;

  // ── actions ────────────────────────────────────────────────────────────

  // Replace one item with the server's copy and move the cursor to the next
  // pending row (rows resolved here stay visible via `touched`).
  // A result for a book or chapter that is no longer on screen is dropped.
  const commit = (updated: NoteReviewItem, moveCursor: boolean, scope: string) => {
    if (scopeRef.current !== scope) return;
    const nextItems = itemsRef.current.map((i) => (i.id === updated.id ? updated : i));
    itemsRef.current = nextItems;
    setItems(nextItems);
    setTouched((prev) => new Set(prev).add(updated.id));
    if (moveCursor) {
      const nextTouched = new Set(touched).add(updated.id);
      const nextVisible = visibleItems(nextItems, filter, nextTouched, tagFilter);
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
  // A note that already holds the text (a PATCH that landed earlier) skips the
  // PATCH. A resolve that fails for a network or server reason is retried once.
  const approveOne = async (
    item: NoteReviewItem,
    typed: string | undefined,
    moveCursor: boolean,
    typedType?: string | null,
  ): Promise<ReviewError | null> => {
    if (item.current_version == null) return { message: "Couldn't save. Try again.", reload: false };
    const scope = scopeRef.current;
    const { text, type, status } = approveDecision(item, typed, typedType);
    let version = item.current_version;
    let note = item.current_note ?? text;
    let patched: TnRow | null = null;
    if (!shouldSkipPatch(item, text, type)) {
      // The type goes in the same PATCH, only when it changes.
      const patch: Record<string, unknown> = { note: text };
      if (!sameType(item.current_support_reference, type)) patch.support_reference = type;
      try {
        patched = await api.patchRow<TnRow>("tn", item.id, item.current_version, patch, { book });
      } catch (e) {
        return reviewErrorMessage(e, "patch");
      }
      version = patched.version;
      note = patched.note ?? text;
    }
    // A first approve tells the server what it replaced, so undo can put it back.
    const first = item.status === "pending" || item.status === "kept";
    // Keyed by book too: note IDs are only unique within a book.
    const rkey = `${book}:${item.id}`;
    // An entry is only good while the note still holds the text its PATCH
    // wrote: once someone else changes the text, it is stale and is replaced.
    const kept = replacedRef.current.get(rkey);
    const fresh = kept != null && item.current_note === kept.landed;
    if (patched && first && item.current_note != null) {
      replacedRef.current.set(
        rkey,
        fresh
          ? { ...kept, landed: note }
          : { note: item.current_note, type: item.current_support_reference ?? null, landed: note },
      );
    } else if (!fresh) {
      replacedRef.current.delete(rkey);
    }
    const entry = first ? replacedRef.current.get(rkey) : undefined;
    // Without a PATCH of ours, the approve replaced nothing: the note's text
    // and type now are what undo goes back to.
    const was =
      entry ??
      (first && item.current_note != null && item.current_support_reference !== undefined
        ? { note: item.current_note, type: item.current_support_reference }
        : undefined);
    const resolveOnce = () =>
      api.resolveNoteReview(book, item.id, {
        status,
        version,
        note,
        support_reference: type,
        replaced: was?.note,
        ...(was ? { replaced_support_reference: was.type } : {}),
        draft_rev: item.draft_rev,
      });
    let failure: unknown;
    try {
      commit(await resolveOnce(), moveCursor, scope);
      replacedRef.current.delete(rkey);
      return null;
    } catch (e) {
      failure = e;
    }
    if (isTransientError(failure)) {
      try {
        commit(await resolveOnce(), moveCursor, scope);
        replacedRef.current.delete(rkey);
        return null;
      } catch (e) {
        failure = e;
      }
    }
    if (patched && scopeRef.current === scope) {
      // The note is saved, whatever went wrong recording it: remember its new
      // version so a retry sends the right If-Match and the row shows what is in the note.
      const saved = { current_note: note, current_version: version, current_support_reference: type };
      const nextItems = itemsRef.current.map((i) => (i.id === item.id ? { ...i, ...saved } : i));
      itemsRef.current = nextItems;
      setItems(nextItems);
    }
    if (patched && isTransientError(failure)) return { message: NOT_RECORDED_MESSAGE, reload: false };
    return reviewErrorMessage(failure, "resolve");
  };

  // Saves (note: text) or clears (note: null) the reviewer's draft. note_review
  // only; tn_rows is never written. The cursor stays where it is.
  const draftOne = async (item: NoteReviewItem, note: string | null, type?: string | null): Promise<ReviewError | null> => {
    const scope = scopeRef.current;
    try {
      commit(await api.saveNoteReviewDraft(book, item.id, note, item.draft_rev, note === null ? undefined : type), false, scope);
      return null;
    } catch (e) {
      return reviewErrorMessage(e, "draft");
    }
  };

  const latest = (id: string) => itemsRef.current.find((i) => i.id === id);

  // Undo any decision, back to "To review". An approve: put back what the
  // approve replaced, then record it (the reviewer's own wording comes back as
  // a saved edit). A removal: restore the note, then record it.
  const undoOne = async (item: NoteReviewItem): Promise<ReviewError | null> => {
    const scope = scopeRef.current;
    const resolve = (body: { version?: number; note?: string; support_reference?: string | null }) =>
      api.resolveNoteReview(book, item.id, { status: "pending", draft_rev: item.draft_rev, ...body });
    if (item.status === "approved" || item.status === "edited") {
      if (item.current_version == null) return { message: "Couldn't undo. Try again.", reload: true };
      const target = undoTarget(item);
      const targetType = undoTargetType(item);
      let version = item.current_version;
      let note = item.current_note ?? "";
      let patched = false;
      const typeBack = !sameType(item.current_support_reference, targetType);
      if (note !== target || typeBack) {
        const patch: Record<string, unknown> = { note: target };
        if (typeBack) patch.support_reference = targetType;
        try {
          const row = await api.patchRow<TnRow>("tn", item.id, version, patch, { book });
          version = row.version;
          note = row.note ?? target;
          patched = true;
        } catch (e) {
          return reviewErrorMessage(e, "patch");
        }
      }
      try {
        commit(await resolve({ version, note, support_reference: targetType }), false, scope);
        return null;
      } catch (e) {
        if (patched && scopeRef.current === scope) {
          // The note is back; remember its version so pressing Undo again only records it.
          const nextItems = itemsRef.current.map((i) =>
            i.id === item.id ? { ...i, current_note: note, current_version: version, current_support_reference: targetType } : i,
          );
          itemsRef.current = nextItems;
          setItems(nextItems);
          const why = reviewErrorMessage(e, "resolve");
          if (!why.reload) return { message: `The original is back in the note, but the undo wasn't recorded. ${why.message === LOCKED_MESSAGE ? "The book is locked; press Undo again once it is unlocked." : "Press Undo again."}`, reload: false };
          return why;
        }
        return reviewErrorMessage(e, "resolve");
      }
    }
    try {
      // A removed note is restored by the server in the same step.
      commit(await resolve({}), false, scope);
      return null;
    } catch (e) {
      return reviewErrorMessage(e, "resolve");
    }
  };

  // Undo first when the note holds another decision. Returns the item as it
  // now stands, or an error.
  const reopen = async (item: NoteReviewItem): Promise<NoteReviewItem | ReviewError> => {
    if (item.status === "pending") return item;
    const err = await undoOne(item);
    if (err) return err;
    const now = latest(item.id);
    return now ?? { message: "Couldn't save. Try again.", reload: true };
  };
  const isErr = (x: NoteReviewItem | ReviewError): x is ReviewError => (x as ReviewError).message !== undefined;

  const keepOne = async (item: NoteReviewItem, moveCursor: boolean): Promise<ReviewError | null> => {
    const scope = scopeRef.current;
    const open = item.status === "kept" ? item : await reopen(item);
    if (isErr(open)) return open;
    try {
      commit(await api.resolveNoteReview(book, item.id, { status: "kept", draft_rev: open.draft_rev }), moveCursor, scope);
      return null;
    } catch (e) {
      return reviewErrorMessage(e, "resolve");
    }
  };

  // Remove: the server trashes the note (the normal delete, restorable until
  // the nightly sync) in the same step as recording it. An approved note is
  // undone first, so a later undo brings back the original text.
  const removeOne = async (item: NoteReviewItem): Promise<ReviewError | null> => {
    const scope = scopeRef.current;
    const open = item.status === "kept" ? item : await reopen(item);
    if (isErr(open)) return open;
    try {
      commit(await api.resolveNoteReview(book, item.id, { status: "removed", draft_rev: open.draft_rev }), true, scope);
      setBanner({ severity: "info", text: "Note removed. Undo (U) brings it back until the nightly sync." });
      return null;
    } catch (e) {
      return reviewErrorMessage(e, "resolve");
    }
  };

  // Undoing an approve puts back the text it replaced. If someone changed the
  // note after the approve, that change would go too: ask first.
  const confirmIfMoved = (item: NoteReviewItem, run: () => void) => {
    const approved = item.status === "approved" || item.status === "edited";
    if (approved && item.resolved_version != null && item.current_version !== item.resolved_version) {
      setConfirmUndo({ run });
      return;
    }
    run();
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

  // ── quote ──────────────────────────────────────────────────────────────
  // The quote is not part of the review: the main editor's quote picker
  // edits it, and saving writes the note's quote and occurrence right away
  // (a normal note PATCH, like the main editor), whatever the review decision.
  const [quoteEdit, setQuoteEdit] = useState<{ id: string; anchor: HTMLElement } | null>(null);
  const [quoteKeys, setQuoteKeys] = useState<Set<HighlightKey>>(() => new Set());
  const verseIndex = useMemo(() => {
    const out: Record<string, ReturnType<typeof buildVerseIndex>> = {};
    for (const [bv, vs] of Object.entries(chapterData?.verses ?? {})) out[bv] = buildVerseIndex(vs);
    return out;
  }, [chapterData]);
  const quoteRow = quoteEdit ? tnById.get(quoteEdit.id) : undefined;
  const quoteSegments = useMemo(
    () => (quoteRow ? quoteBuildSegmentsForRow(quoteRow, "tn", verseIndex) : []),
    [quoteRow, verseIndex],
  );
  const quoteStrongs = useMemo(() => quoteSegments.flatMap((seg) => collectStrongs(seg.uhb)), [quoteSegments]);
  const quoteLexicon = useLexicon(quoteStrongs);
  // A new book or chapter, or the editor opening, closes the picker.
  useEffect(() => setQuoteEdit(null), [book, chapter, editingId]);

  const startQuoteEdit = (id: string, anchor: HTMLElement) => {
    const item = items.find((i) => i.id === id);
    const tn = tnById.get(id);
    if (!item || !tn || editing || busy || actionsOff || item.row_gone || item.current_version == null) return;
    setCursorId(id);
    setQuoteKeys(selectionFromSegments(quoteBuildSegmentsForRow(tn, "tn", verseIndex), tn.quote, tn.occurrence));
    setQuoteEdit({ id, anchor });
  };
  const toggleQuoteKey = (key: HighlightKey) =>
    setQuoteKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const commitQuote = () => {
    const target = quoteEdit;
    // Another save is still running: keep the picker open rather than drop
    // the new quote.
    if (busyRef.current) return;
    setQuoteEdit(null);
    if (!target) return;
    const item = items.find((i) => i.id === target.id);
    const tn = tnById.get(target.id);
    const built = buildQuoteFromSegments(quoteSegments, quoteKeys);
    if (!item || !tn || !built || item.current_version == null) return;
    // Nothing to save when the quote and occurrence are unchanged (a stored
    // quote may be NFC while the picker builds the source's own form).
    if (nfc(built.quote) === nfc(tn.quote ?? "") && built.occurrence === (tn.occurrence ?? 1)) return;
    const version = item.current_version;
    void guarded(async () => {
      let patched: TnRow;
      try {
        patched = await api.patchRow<TnRow>("tn", item.id, version, { quote: built.quote, occurrence: built.occurrence }, { book });
      } catch (e) {
        return reviewErrorMessage(e, "patch");
      }
      // The row's new version and quote take effect at once, so an approve
      // made before the reload lands does not send the old version.
      setItems((prev) => prev.map((i) => (i.id === patched.id ? { ...i, current_version: patched.version } : i)));
      setChapterData((prev) => (prev ? { ...prev, tn: prev.tn.map((r) => (r.id === patched.id ? patched : r)) } : prev));
      reload();
      return null;
    });
  };

  const approveItem = (item: NoteReviewItem) => {
    if (editing || !canApprove(item, ctx)) return;
    // Approving would replace an edit made since import or since the AI's copy: ask.
    if (editedSinceImport(item)) {
      setConfirmStale({ item });
      return;
    }
    void guarded(() => approveOne(item, undefined, true));
  };
  const approveCurrent = () => current && approveItem(current);
  const openEditor = (item: NoteReviewItem) => {
    if (editing || busyRef.current || actionsOff || !canEdit(item, ctx)) return;
    setCursorId(item.id);
    setEditText(editorText(item));
    setEditType(rightType(item));
    setEditingId(item.id);
  };
  const startEdit = () => {
    if (current) openEditor(current);
  };
  const stopEdit = () => setEditingId(null);
  const writeEdit = (item: NoteReviewItem, typed: string, typedType: string | null) => {
    const decided = item.status === "approved" || item.status === "edited";
    void guarded(() => approveOne(item, typed, !decided, typedType)).then((ok) => {
      if (ok) setEditingId((id) => (id === item.id ? null : id));
    });
  };
  // The note the editor was opened on, not wherever the cursor is.
  const editedItem = () => (editingId == null ? undefined : itemsRef.current.find((i) => i.id === editingId));
  // Save & approve: the typed text lands in the note.
  const saveEdit = () => {
    const item = editedItem();
    // An approved note: saving changes the note and it stays approved.
    if (item && (item.status === "approved" || item.status === "edited") && canEdit(item, ctx)) {
      if (display(editText) === editorText(item) && sameType(editType, rightType(item))) {
        setEditingId(null);
        return;
      }
      writeEdit(item, editText, editType);
      return;
    }
    if (!item || !canApprove(item, ctx)) {
      setEditingId(null);
      setBanner({ severity: "warning", text: "That note can no longer be approved, so the editor was closed. Nothing was saved." });
      return;
    }
    // The same newer-edit check as approving the text as it is.
    if (editedSinceImport(item)) {
      setConfirmStale({ item, typed: editText, typedType: editType });
      return;
    }
    writeEdit(item, editText, editType);
  };
  // Save: keep the typed text as the reviewer's edit, still pending.
  const saveDraft = () => {
    const item = editedItem();
    if (!item || !canSaveDraft(item, ctx)) {
      setEditingId(null);
      setBanner({ severity: "warning", text: "That note can no longer be saved, so the editor was closed. Nothing was saved." });
      return;
    }
    // Nothing changed: just close.
    if (display(editText) === display(workingText(item)) && sameType(editType, workingType(item))) {
      setEditingId(null);
      return;
    }
    const note = editText.replace(/\r?\n/g, "\\n");
    void guarded(() => draftOne(item, note, editType)).then((ok) => {
      if (ok) setEditingId((id) => (id === item.id ? null : id));
    });
  };
  // Ctrl/Cmd+S: does what the Save button does, and nothing at all (editor
  // stays open, no banner) when that button is disabled.
  const saveDraftShortcut = () => {
    const item = editedItem();
    if (!item || !canSaveDraft(item, ctx)) return;
    saveDraft();
  };
  // Restore AI rewrite: drop the saved edit.
  const restoreAi = () => {
    const item = editingId != null ? editedItem() : (current ?? undefined);
    if (!item || actionsOff || !hasDraft(item) || !canSaveDraft(item, ctx)) return;
    void guarded(() => draftOne(item, null)).then((ok) => {
      if (ok) setEditingId((id) => (id === item.id ? null : id));
    });
  };
  // Version history: the original, the AI rewrite, then every saved edit and
  // approved text. "Use this version" puts it in the editor; nothing is saved
  // until Save or Save & approve.
  const [historyVersions, setHistoryVersions] = useState<RowHistoryEntry[] | null>(null);
  // Only the newest history request may fill the dialog.
  const historyTicket = useRef(0);
  // Where the verse text shows: pinned at the top for the open note, or
  // inline above each verse's notes (BPtranslate's rapid check had both).
  const [placement, setPlacement] = useState<VersePlacement>(readPlacement);
  const togglePlacement = () => {
    const next: VersePlacement = placement === "top" ? "inline" : "top";
    setPlacement(next);
    try {
      localStorage.setItem(PLACEMENT_KEY, next);
    } catch {
      // Private mode: the choice lasts for this visit only.
    }
  };
  // Top view: the panel shows the verse of the note at the top of the list as
  // the reader scrolls, or the current note's verse after a cursor move. The
  // lock keeps one verse up while the list scrolls past it.
  const [scrollVerse, setScrollVerse] = useState<number | null>(null);
  const [lockedVerse, setLockedVerse] = useState<number | null>(null);
  useEffect(() => {
    setScrollVerse(null);
    setLockedVerse(null);
  }, [book, chapter]);
  useEffect(() => setScrollVerse(null), [current?.id]);
  // Inline and back starts over: the panel shows the current note's verse.
  useEffect(() => {
    setScrollVerse(null);
    setLockedVerse(null);
  }, [placement]);
  const topVerse = lockedVerse ?? scrollVerse ?? current?.verse ?? null;
  const toggleVerseLock = () => setLockedVerse((v) => (v != null ? null : topVerse));
  // A history dialog belongs to one book: changing book closes it.
  useEffect(() => {
    historyTicket.current++;
    setHistoryId(null);
    setHistoryVersions(null);
  }, [book]);
  const openHistory = (item: NoteReviewItem) => {
    if (editing) return;
    setCursorId(item.id);
    setHistoryId(item.id);
    setHistoryVersions(null);
    const ticket = ++historyTicket.current;
    const forBook = book;
    api
      .getNoteReviewHistory(book, item.id)
      .then((r) => {
        if (ticket === historyTicket.current && bookRef.current === forBook) {
          setHistoryVersions(reviewHistoryVersions(item, r.entries));
        }
      })
      .catch(() => {
        if (ticket !== historyTicket.current) return;
        setHistoryId(null);
        setBanner({ severity: "error", text: "Couldn't load the history. Try again." });
      });
  };
  const historyItem = historyId != null ? items.find((i) => i.id === historyId) : undefined;
  const applyHistoryVersion = (snap: Record<string, string | null>) => {
    const item = historyItem;
    if (!item || busyRef.current || actionsOff || !canEdit(item, ctx)) return;
    setCursorId(item.id);
    setEditText(display(snap.note ?? ""));
    setEditType(snap.support_reference ?? null);
    setEditingId(item.id);
  };

  const keepItem = (item: NoteReviewItem) => {
    if (editing || actionsOff || !canKeep(item)) return;
    confirmIfMoved(item, () => void guarded(() => keepOne(item, true)));
  };
  const keepCurrent = () => current && keepItem(current);
  const undoItem = (item: NoteReviewItem) => {
    if (editing || actionsOff || !canUndo(item, ctx)) return;
    confirmIfMoved(item, () => void guarded(() => undoOne(item)));
  };
  const undoCurrent = () => current && undoItem(current);
  const removeCurrent = () => {
    if (!current || editing || actionsOff || !canRemove(current, ctx)) return;
    const item = current;
    confirmIfMoved(item, () => void guarded(() => removeOne(item)));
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
    let skippedFlagged = 0;
    // Bulk verbs act only on notes still waiting for a decision (database
    // status pending): a note someone already approved, edited or kept (still
    // shown while the filter keeps touched rows) is never changed by a
    // select-all. A pending note that already holds the rewrite is included:
    // approving it only records the decision.
    const todo = ids.filter((id) => {
      const item = itemsRef.current.find((i) => i.id === id);
      return item != null && item.status === "pending";
    });
    let skippedSame = 0;
    try {
      for (const id of todo) {
        const item = itemsRef.current.find((i) => i.id === id);
        if (!item || !canApprove(item, ctx)) {
          left.push(id);
          continue;
        }
        // The text to land is already in the note: there is nothing to keep.
        if (verb === "Kept" && !canKeep(item)) {
          left.push(id);
          skippedSame++;
          continue;
        }
        // The AI only flagged this note for a person to check: approving or
        // keeping it in bulk would skip that check.
        if (isFlaggedOnly(item)) {
          left.push(id);
          skippedFlagged++;
          continue;
        }
        // Someone edited this note after the AI copied it: approving would
        // replace their edit, so bulk approve leaves it for a one-by-one look.
        if (verb === "Approved" && editedSinceImport(item)) {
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
        ? ` ${skippedEdited} ${skippedEdited === 1 ? "was" : "were"} changed in the editor since import (or edited after the AI copy); approve ${skippedEdited === 1 ? "it" : "them"} one at a time.`
        : "") +
      (skippedFlagged > 0
        ? ` ${skippedFlagged} ${skippedFlagged === 1 ? "was" : "were"} flagged by the AI but not rewritten; check ${skippedFlagged === 1 ? "it" : "them"} one at a time.`
        : "") +
      (skippedSame > 0
        ? ` ${skippedSame} already ${skippedSame === 1 ? "has" : "have"} the text in the note, so there is nothing to keep.`
        : "") +
      (firstError ? ` ${firstError.message}` : "");
    setBanner({ severity: left.length === 0 ? "success" : "warning", text });
    if (reloadNeeded) reload();
    else loadSummary();
    return left;
  };
  const bulkApprove = (ids: string[]) => runBulk(ids, "Approved", (item) => approveOne(item, undefined, false));
  const bulkKeep = (ids: string[]) => runBulk(ids, "Kept", (item) => keepOne(item, false));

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
  // Every AI tag in the book, with how many notes still pending carry it.
  const bookTags = useMemo(() => {
    const m = new Map<string, { total: number; pending: number }>();
    for (const ch of chapters) {
      for (const [tag, n] of Object.entries(ch.tags ?? {})) {
        const t = m.get(tag) ?? { total: 0, pending: 0 };
        m.set(tag, { total: t.total + n.total, pending: t.pending + n.pending });
      }
    }
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [chapters]);
  // Of each tag's notes, those the AI only flagged, across the book.
  const bookTagsFlagged = useMemo(() => {
    const m = new Map<string, { total: number; pending: number }>();
    for (const ch of chapters) {
      for (const [tag, n] of Object.entries(ch.tagsFlagged ?? {})) {
        const t = m.get(tag) ?? { total: 0, pending: 0 };
        m.set(tag, { total: t.total + n.total, pending: t.pending + n.pending });
      }
    }
    return m;
  }, [chapters]);
  const bookAll = useMemo(
    () => chapters.reduce((a, ch) => ({ total: a.total + ch.total, pending: a.pending + ch.pending }), { total: 0, pending: 0 }),
    [chapters],
  );
  // Notes the AI did not rewrite but flagged for a person to check.
  const bookFlagged = useMemo(
    () =>
      chapters.reduce(
        (a, ch) => ({ total: a.total + (ch.flagged?.total ?? 0), pending: a.pending + (ch.flagged?.pending ?? 0) }),
        { total: 0, pending: 0 },
      ),
    [chapters],
  );
  // A chapter's counts for the picker: the tag's when one is picked.
  const chapterCounts = (c: NoteReviewChapterSummary) => {
    const { tag, kind } = parseTagFilter(tagFilter);
    const none = { total: 0, pending: 0 };
    const all = tag == null ? c : (c.tags?.[tag] ?? none);
    const flagged = tag == null ? (c.flagged ?? none) : (c.tagsFlagged?.[tag] ?? none);
    if (kind === "any") return all;
    if (kind === "not-rewritten") return flagged;
    return { total: all.total - flagged.total, pending: all.pending - flagged.pending };
  };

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
        disabled={editing || busy}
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
        disabled={editing || busy}
        onChange={(e) => onNavigate(book, Number(e.target.value))}
        inputProps={{ "aria-label": "Chapter" }}
        sx={{ minWidth: 130 }}
      >
        {chapterOptions.map((c) => {
          const n = chapterCounts(c);
          return (
            <MenuItem key={c.chapter} value={c.chapter} sx={tagFilter != null && n.total === 0 ? { color: "text.disabled" } : undefined}>
              {c.chapter} ({n.pending}/{n.total})
            </MenuItem>
          );
        })}
      </Select>
      <Typography variant="body2" color="text.secondary" data-review-progress="">
        {totalAll > 0 ? `${totalAll - pendingAll} of ${totalAll} reviewed` : "No notes to review"}
      </Typography>
      <Stack direction="row" alignItems="center" spacing={0.5} sx={{ marginInlineStart: "auto" }}>
        <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }} aria-hidden>
          Verse
        </Typography>
        <ToggleButtonGroup
          size="small"
          exclusive
          value={placement}
          onChange={(_, v: VersePlacement | null) => v && v !== placement && togglePlacement()}
          aria-label="Where the verse text shows"
          data-review-placement={placement}
        >
          <ToggleButton value="top" title="Show the open note's verse at the top (V)">
            Top
          </ToggleButton>
          <ToggleButton value="inline" title="Show each verse above its notes (V)">
            Inline
          </ToggleButton>
        </ToggleButtonGroup>
        {placement === "top" && (
          <ToggleButton
            size="small"
            value="lock"
            selected={lockedVerse != null}
            onChange={toggleVerseLock}
            disabled={topVerse == null}
            aria-label={lockedVerse != null ? `Verse ${lockedVerse} is locked at the top. Unlock` : "Lock the verse at the top"}
            title={
              lockedVerse != null
                ? `Verse ${lockedVerse} stays at the top while you scroll. Click to let it follow the list (L)`
                : "Keep this verse at the top while you scroll (L)"
            }
            data-review-verse-lock={lockedVerse != null ? "locked" : "unlocked"}
          >
            {lockedVerse != null ? <LockIcon fontSize="small" /> : <LockOpenIcon fontSize="small" />}
          </ToggleButton>
        )}
      </Stack>
      {(bookTags.length > 0 || bookFlagged.total > 0) && (
        <Select
          size="small"
          value={tagFilter ?? ""}
          displayEmpty
          disabled={editing || busy}
          onChange={(e) => changeTagFilter(e.target.value === "" ? null : String(e.target.value))}
          inputProps={{ "aria-label": "Show notes with this AI tag" }}
          data-review-tag-filter={tagFilter ?? ""}
          sx={{ minWidth: 170 }}
        >
          <MenuItem value="">Any AI tag</MenuItem>
          {bookFlagged.total > 0 && (
            <MenuItem value={REWRITTEN_FILTER}>Rewritten only, hide not rewritten ({bookAll.pending - bookFlagged.pending} pending)</MenuItem>
          )}
          {bookFlagged.total > 0 && (
            <MenuItem value={NOT_REWRITTEN_FILTER}>Not rewritten, flagged for review ({bookFlagged.pending} pending)</MenuItem>
          )}
          {bookTags.flatMap(([tag, n]) => {
            const f = bookTagsFlagged.get(tag) ?? { total: 0, pending: 0 };
            const out = [
              <MenuItem key={tag} value={tag}>
                {tag} ({n.pending} pending)
              </MenuItem>,
            ];
            // A tag carried by both kinds of note can be narrowed to either.
            if (f.total > 0 && f.total < n.total) {
              out.push(
                <MenuItem key={`${tag}:r`} value={tagFilterValue(tag, "rewritten")} sx={{ pl: 4 }}>
                  {tag}, rewritten ({n.pending - f.pending} pending)
                </MenuItem>,
                <MenuItem key={`${tag}:n`} value={tagFilterValue(tag, "not-rewritten")} sx={{ pl: 4 }}>
                  {tag}, not rewritten ({f.pending} pending)
                </MenuItem>,
              );
            }
            return out;
          })}
        </Select>
      )}
      <ToggleButtonGroup
        size="small"
        exclusive
        disabled={editing || busy}
        value={filter}
        onChange={(_, v: FilterMode | null) => v && changeFilter(v)}
        aria-label="Which notes to show"
      >
        <ToggleButton value="pending">Pending only</ToggleButton>
        <ToggleButton value="all">All</ToggleButton>
      </ToggleButtonGroup>
    </Stack>
  );

  // ── editor and footer ──────────────────────────────────────────────────

  const editorItem = editingId != null ? items.find((i) => i.id === editingId) : undefined;
  const editor = (
    <Box data-review-editor="">
      <EditorTools
        type={editType}
        onTypeChange={setEditType}
        text={editText}
        onApplyTemplate={setEditText}
        disabled={busy || actionsOff}
      />
      <TextField
        multiline
        fullWidth
        autoFocus
        minRows={3}
        size="small"
        value={editText}
        onChange={(e) => setEditText(e.target.value)}
        inputProps={{ "aria-label": "Edit the note", dir: "auto" }}
        sx={{ "& textarea": { fontSize: "0.8125rem", lineHeight: 1.5 } }}
      />
      {editorItem && (editorItem.status === "approved" || editorItem.status === "edited") ? (
        <Stack direction="row" spacing={1} sx={{ mt: 0.75, flexWrap: "wrap", rowGap: 0.75 }}>
          <Button size="small" variant="contained" disabled={busy || actionsOff} onClick={saveEdit}>
            Save
          </Button>
          <Button size="small" disabled={busy} onClick={stopEdit}>
            Cancel
          </Button>
          <Typography variant="caption" color="text.secondary" sx={{ alignSelf: "center" }}>
            This note is approved: saving changes the note and keeps it approved. Ctrl/Cmd+Enter saves, Esc cancels
          </Typography>
        </Stack>
      ) : (
        <Stack direction="row" spacing={1} sx={{ mt: 0.75, flexWrap: "wrap", rowGap: 0.75 }}>
          <Button size="small" variant="contained" startIcon={<CheckIcon />} disabled={busy || actionsOff} onClick={saveEdit}>
            Save &amp; approve
          </Button>
          <Button
            size="small"
            variant="outlined"
            disabled={busy || !editorItem || !canSaveDraft(editorItem, ctx)}
            onClick={saveDraft}
          >
            Save, don't approve yet
          </Button>
          <Button size="small" disabled={busy} onClick={stopEdit}>
            Cancel
          </Button>
          {editorItem && hasDraft(editorItem) && (
            <Button size="small" disabled={busy || actionsOff} onClick={restoreAi}>
              Go back to the AI rewrite
            </Button>
          )}
          <Typography variant="caption" color="text.secondary" sx={{ alignSelf: "center" }}>
            Ctrl/Cmd+Enter saves and approves, Ctrl/Cmd+S saves without approving, Esc cancels
          </Typography>
        </Stack>
      )}
    </Box>
  );

  // The bottom bar: the same buttons in the same places for every note; the
  // ones that don't apply to the current note's state are greyed out.
  const curState = current ? rowState(current) : null;
  const decided = curState === "approved" || curState === "approvedEdited" || curState === "kept" || curState === "removed";
  const undoLabel =
    curState === "kept" ? "Undo keep" : curState === "removed" ? "Undo remove" : "Undo approve";
  const off = busy || actionsOff || editing;
  const footer =
    current && !viewer ? (
      <Box component="footer" data-review-footer="" sx={{ bgcolor: "background.paper", borderBlockStart: "1px solid", borderColor: "divider" }}>
        <Stack direction="row" alignItems="center" spacing={1} sx={{ paddingInline: 2.5, paddingBlock: 1, flexWrap: "wrap", rowGap: 0.75 }}>
          {current.row_gone ? (
            <Typography variant="body2" color="text.secondary">
              This note was deleted in Bible Editor, so there is nothing to decide.
            </Typography>
          ) : (
            <>
              <Button
                disabled={off || !canApprove(current, ctx)}
                onClick={approveCurrent}
                startIcon={<CheckIcon />}
                sx={{ minHeight: 36, borderRadius: "12px", fontWeight: 700, bgcolor: "success.main", color: "success.contrastText", "&:hover": { bgcolor: "success.main", filter: "brightness(0.95)" }, "&.Mui-disabled": { opacity: 0.5, color: "success.contrastText" } }}
              >
                Approve (A)
              </Button>
              <Button variant="outlined" disabled={off || !canEdit(current, ctx)} onClick={startEdit} sx={{ minHeight: 36, borderRadius: "12px", fontWeight: 700 }}>
                Edit (E)
              </Button>
              <Button variant="outlined" disabled={off || !canKeep(current)} onClick={keepCurrent} sx={{ minHeight: 36, borderRadius: "12px", fontWeight: 700 }}>
                Keep original (O)
              </Button>
              <Button variant="outlined" color="error" disabled={off || !canRemove(current, ctx)} onClick={removeCurrent} sx={{ minHeight: 36, borderRadius: "12px", fontWeight: 700 }}>
                Remove note
              </Button>
              {decided && (
                <Button disabled={off || !canUndo(current, ctx)} onClick={undoCurrent} sx={{ minHeight: 36, fontWeight: 700 }}>
                  {undoLabel} (U)
                </Button>
              )}
              {hasDraft(current) && (
                <Button disabled={off} onClick={restoreAi} sx={{ minHeight: 36, fontWeight: 700 }}>
                  Go back to the AI rewrite (R)
                </Button>
              )}
              <Button disabled={busy || editing} onClick={() => openHistory(current)} sx={{ minHeight: 36, fontWeight: 700 }}>
                History (H)
              </Button>
              {decided && current.resolved_by_username && (
                <Typography variant="caption" color="text.secondary">
                  {STATE_LABEL[curState!]} by {current.resolved_by_username}
                </Typography>
              )}
            </>
          )}
          <Typography variant="caption" color="text.secondary" sx={{ marginInlineStart: "auto !important", textAlign: "end" }}>
            J/K move · A approve · E edit · O keep original · U undo · H history · Q quote · R back to AI rewrite · X check · [ ] verse · V verse top/inline{placement === "top" ? " · L lock top verse" : ""}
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
  } else if (visible.length === 0 && tagFilter != null) {
    body = (
      <Stack alignItems="center" justifyContent="center" spacing={1} sx={{ flex: 1, textAlign: "center", px: 2 }} data-review-empty="">
        <Typography variant="h6" sx={{ fontSize: "1.125rem" }}>
          {`No ${filter === "pending" ? "pending " : ""}${tagFilterLabel(tagFilter)} in chapter ${chapter}`}
        </Typography>
        <Typography variant="body2" color="text.secondary">
          The chapter list above shows which chapters have them.
        </Typography>
        <Button size="small" onClick={() => changeTagFilter(null)}>
          Show all notes
        </Button>
      </Stack>
    );
  } else {
    body = (
      <ReviewList
        rows={rows}
        currentId={currentId}
        selectionScope={`${book}:${chapter}`}
        header={
          placement === "top" ? (
            <VersePanel
              versesByVersion={chapterData?.verses ?? null}
              verse={topVerse}
              quote={topVerse === current?.verse ? origQuote : null}
              occurrence={topVerse === current?.verse ? (tnCurrent?.occurrence ?? null) : null}
              loading={false}
            />
          ) : null
        }
        renderVerseHead={
          placement === "inline"
            ? (v: number) => (
                <VersePanel
                  inline
                  versesByVersion={chapterData?.verses ?? null}
                  verse={v}
                  quote={current?.verse === v ? origQuote : null}
                  occurrence={current?.verse === v ? (tnCurrent?.occurrence ?? null) : null}
                  loading={false}
                />
              )
            : undefined
        }
        onTogglePlacement={togglePlacement}
        onTopVerse={placement === "top" ? setScrollVerse : undefined}
        onToggleVerseLock={placement === "top" ? toggleVerseLock : undefined}
        editingId={editingId}
        onEditQuote={startQuoteEdit}
        quoteOpen={quoteEdit != null}
        onCloseQuote={() => setQuoteEdit(null)}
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
          if (it) openEditor(it);
        }}
        onApprove={(id) => {
          const it = items.find((i) => i.id === id);
          if (!it) return;
          // The filled circle of an approved note undoes the approval.
          if (it.status === "approved" || it.status === "edited") undoItem(it);
          else approveItem(it);
        }}
        onNext={() => move(1)}
        onPrev={() => move(-1)}
        onPrevVerse={verseJump(-1)}
        onNextVerse={verseJump(1)}
        onApproveCurrent={approveCurrent}
        onKeepCurrent={keepCurrent}
        onHistoryCurrent={() => current && openHistory(current)}
        onHistory={(id) => {
          const it = items.find((i) => i.id === id);
          if (it) openHistory(it);
        }}
        onUndoCurrent={undoCurrent}
        onStartEdit={startEdit}
        onStopEdit={stopEdit}
        onSaveEdit={saveEdit}
        onSaveDraft={saveDraftShortcut}
        onRestoreAi={restoreAi}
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
      {quoteEdit && quoteRow && (
        <QuoteBuilderPopper
          open
          anchorEl={quoteEdit.anchor}
          placement="bottom-start"
          book={book}
          chapter={chapter}
          segments={quoteSegments}
          lexiconMap={quoteLexicon}
          selectedKeys={quoteKeys}
          onToggleKey={toggleQuoteKey}
          onSelectKeys={(keys) => setQuoteKeys((prev) => new Set([...prev, ...keys]))}
          onCancel={() => setQuoteEdit(null)}
          onCommit={commitQuote}
        />
      )}
      {historyItem && historyVersions && (
        <RowHistoryDialog
          open
          kind="tn"
          rowId={historyItem.id}
          book={book}
          fields={REVIEW_HISTORY_FIELDS}
          title="Note history"
          versions={historyVersions}
          currentVersion={currentHistoryVersion(historyItem, historyVersions)}
          effectiveVersion={currentHistoryVersion(historyItem, historyVersions)}
          canRestore={!actionsOff && canEdit(historyItem, ctx)}
          lockedLabel={actionsOff ? "Read only" : "Undo the decision first"}
          restoreLabel="Use this version"
          onClose={() => setHistoryId(null)}
          onUseVersion={(snap) => applyHistoryVersion(snap)}
        />
      )}
      <ConfirmDialog
        open={confirmUndo != null}
        title="Undo a note someone changed?"
        description="Someone changed this note after it was approved. Undoing puts back the original text, so their change would be lost. Undo anyway, or cancel and look at the note in the editor first."
        confirmLabel="Undo anyway"
        confirmColor="warning"
        onCancel={() => setConfirmUndo(null)}
        onConfirm={() => {
          const pending = confirmUndo;
          setConfirmUndo(null);
          pending?.run();
        }}
      />
      <ConfirmDialog
        open={confirmStale != null}
        title="Replace a newer edit?"
        description={
          confirmStale?.typed !== undefined
            ? "This note changed in Bible Editor after it was imported for review, or was edited after the AI made its copy. Saving your version replaces the current note. Save anyway, or cancel and check the note first."
            : "This note changed in Bible Editor after it was imported for review, or was edited after the AI made its copy. The text you are approving doesn't include that change, so approving it replaces the current note. Approve anyway, or edit the text to keep the change."
        }
        confirmLabel={confirmStale?.typed !== undefined ? "Save anyway" : "Approve anyway"}
        confirmColor="warning"
        onCancel={() => setConfirmStale(null)}
        onConfirm={() => {
          const pending = confirmStale;
          setConfirmStale(null);
          if (!pending) return;
          // The latest copy of the note: it may have changed while the dialog was open.
          const item = itemsRef.current.find((i) => i.id === pending.item.id);
          if (!item || !canApprove(item, ctx)) return;
          if (pending.typed !== undefined) writeEdit(item, pending.typed, pending.typedType ?? null);
          else void guarded(() => approveOne(item, undefined, true));
        }}
      />
    </Box>
  );
}
