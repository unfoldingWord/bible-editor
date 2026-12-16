import { Fragment, lazy, type Ref, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Box, Stack, Typography, Chip, Button, Tooltip, Link } from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import DoneAllIcon from "@mui/icons-material/DoneAll";
import type { TnRow, TqRow, TwlRow, VerseDto, TwlSuggestion, TwlVerseSuggestions, TwlOrderLock, CommentRowKind } from "../sync/api";
import { alignmentPanelRowKey } from "../sync/alignmentDraftSaveState";
import type { CommentCounts } from "../lib/commentsIndex";
import type { TranslatedQuote } from "../lib/quoteBuilder";
import { NoteCard, type DropPosition, type LiveNoteQuote, type TnSaveOpts } from "./NoteCard";
import { WordsTable, type WordDropPosition } from "./WordsTable";
import { TwlSuggestions } from "./TwlSuggestions";
import { QuestionsTable } from "./QuestionsTable";
import type { AlignerLock, AlignmentPanelHandle } from "./AlignmentPanel";
import { noteOverlapsRange } from "../lib/verseRange";
import { hasLeftNoteVerse, type ActiveLocation } from "../lib/noteGuard";
import { canonicalTwlOrder, twlDisplayOrder } from "../lib/twlCanonicalOrder";
import { useCatalogs } from "../hooks/useCatalogs";
import CheckIcon from "@mui/icons-material/Check";
import { LANE_FILL, type LaneShade } from "../lib/laneChecks";
import { movableNoteVerses } from "../lib/tnRangeLock";
import type { PinnedSaveOpts } from "../hooks/usePinnedRowEdit";

export type PanelMode = "resources" | "alignment" | "search";

// In-context checkoff for the resource panels (Notes/Words/Questions), scoped to
// the active verse. Shell computes these from the lane-check state.
export type ResourceLane = "tn" | "tw" | "tq";
export interface ResourceCheckoff {
  canCheck: boolean;
  shade: (lane: ResourceLane) => LaneShade;
  applicable: (lane: ResourceLane) => boolean;
  attribution: (lane: ResourceLane) => string;
  onToggle: (lane: ResourceLane) => void;
  // Bulk "all this chapter" — Shell decides direction (check-all unless every
  // applicable verse is already mine, then clear-all).
  onBulkToggle: (lane: ResourceLane) => void;
}

// External search tool embedded in the Search tab. Allow-listed in the API's
// CSP frame-src (api/src/index.ts) — adding a different host requires updating
// both.
const SEARCH_IFRAME_URL = "https://swunrow.pythonanywhere.com/";

// The alignment tab is off by default (panelMode starts "resources" in
// Shell), so most sessions never need AlignmentPanel's DnD aligner code.
// forwardRef components work through lazy() same as any other.
const AlignmentPanel = lazy(() =>
  import("./AlignmentPanel").then((m) => ({ default: m.AlignmentPanel })),
);

// Candidate slot for the reorder "stoplight" — the moved note plus the note
// ids that would become its predecessor / successor at the current drag target
// (or after an arrow move). Shell resolves these ids to quotes and lights the
// active verse green (prev) / red (next). null prev/next means "no neighbour on
// that side" (moved note is first / last in its verse).
export interface ReorderPreview {
  verse: number;
  movedId: string;
  prevId: string | null;
  nextId: string | null;
}

export interface AlignmentTabProps {
  book: string;
  chapter: number;
  verseNum: number;
  bibleVersion: string;
  verse: VerseDto | null;
  sourceVerse: VerseDto | null;
  sourceLabel: string;
  twlForVerse: TwlRow[];
  // draftGeneration (#508): forwarded verbatim from AlignmentPanel's onSave —
  // see its doc comment and alignmentDrafts.ts.
  onSave: (
    newContent: unknown,
    plainText: string,
    expectedVersion: number,
    draftGeneration?: string,
  ) => void;
  onCancel: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  // Confirm-before-save when the edit would unalign a previously aligned word
  // (forwarded to AlignmentPanel; see its onConfirmUnalign prop).
  onConfirmUnalign?: (lostWords: string[], commit: () => void) => void;
  panelRef?: Ref<AlignmentPanelHandle>;
  onOpenDual?: () => void;
  // Restore a previously-saved verse version from the panel's history button.
  onRestoreVersion?: (content: unknown, plainText: string | null) => void;
  // #943: set while this verse can't be written (AI pipeline chapter lock,
  // or a book lock that landed after the panel opened). Passed through to
  // AlignmentPanel, which disables alignment changes, Save and history restore.
  locked?: AlignerLock;
}

interface Props {
  // Active location — needed by the per-verse TWL suggestions fetch.
  book: string;
  chapter: number;
  activeVerse: number;
  // Inclusive [start, end] of verses to surface in the TN panel. Equals
  // [activeVerse, activeVerse] for the common singleton case; widens to the
  // span of any multi-verse row (e.g. UST 6-9) that covers activeVerse so
  // notes for verses 6,7,8,9 all show when the user navigates to v=7.
  displayVerseRange: readonly [number, number];
  // Inclusive [start, end] for the Words (TWL) and Questions (TQ) panels: the
  // ULT verse covering activeVerse. It widens only for a ULT bridge, never for
  // a UST bridge or a bridged note, so each verse of a UST bridge shows its
  // own links and questions.
  ultVerseRange: readonly [number, number];
  tn: TnRow[];
  tq: TqRow[];
  twl: TwlRow[];
  activeNoteId: string | null;
  activeWordId: string | null;
  // Mirrors activeNoteId/activeWordId for the Questions (tq) tab — set on a
  // manual click into a question row (onQuestionFocus below) or an external
  // jump (a lint "go to issue" for a tq finding). Optional/defaulted so
  // existing call sites that don't track it keep compiling.
  activeQuestionId?: string | null;
  // Find-in-notes highlight: query marks every match in each note body; the
  // active match (by note id + occurrence index) is emphasized + scrolled to.
  findNoteQuery?: { find: string; regex: boolean; caseSensitive: boolean } | null;
  activeNoteMatch?: { noteId: string; occurrence: number } | null;
  // Find-in-questions highlight (TQ scope): only the row holding the active
  // match receives the query, so typing in the find box doesn't re-render
  // every question row.
  findQuestionQuery?: { find: string; regex: boolean; caseSensitive: boolean } | null;
  activeQuestionMatch?: { rowId: string; field: "question" | "response"; occurrence: number } | null;
  // Bumped by Shell's "go to active" button so the resource column can
  // recentre on the active note / word / verse group alongside the
  // scripture column.
  scrollNonce: number;
  // Explicit "show this tab" request. Only the lint go-to sets it (Shell's
  // requestJumpTab) — a plain scrollNonce bump ("go to active", an unsaved-
  // changes toast jump) must scroll without moving the panel off the tab the
  // user chose. `n` distinguishes successive requests so a consumed one can't
  // re-fire.
  jumpTab?: { tab: ResourceTab; n: number } | null;
  onNoteChange: (id: string, patch: Partial<TnRow>) => void;
  // #1545 item 5: display only (NoteCard onLiveQuote). Must be stable.
  onNoteLiveQuote?: (id: string, live: LiveNoteQuote | null) => void;
  onNoteSave: (id: string, patch: Partial<TnRow>, opts: TnSaveOpts) => void;
  onNoteDelete: (id: string, opts?: { blankStub?: boolean }) => void;
  onNoteRestore: (id: string) => void;
  onNoteInsertAfter: (refId: string) => void;
  onNoteReorder: (draggedId: string, refId: string, position: DropPosition) => void;
  // Verse numbers in the loaded chapter, offered in each note's reference
  // picker; onNoteChangeVerse retargets a note to a different verse.
  verseOptions: number[];
  onNoteChangeVerse: (id: string, verse: number, verseEnd?: number) => void;
  // Report the moved note's candidate neighbours so Shell can paint the
  // active-verse stoplight. Fired live as a drag hovers each slot (sticky =
  // false; cleared on drop), and once after an arrow move (sticky = true,
  // auto-clears in Shell after ~3s). null clears the preview.
  onReorderPreview?: (preview: ReorderPreview | null, sticky?: boolean) => void;
  onNoteFocus: (row: TnRow) => void;
  onNoteCreate: () => void;
  // Async AI-draft wiring. All optional — when absent, sparkles hides.
  // start fires the request (returns immediately); the result lands
  // later via the row patch pipeline. The two read-only accessors let
  // each NoteCard show its spinner / pulse independently. Visibility
  // bubbles up to Shell so it can route completions to either the
  // in-place pulse or the off-screen toast stack.
  onNoteStartAi?: (
    row: TnRow,
    live: { quote: string; note: string; support_reference: string | null },
  ) => void;
  isNoteAiPending?: (rowId: string) => boolean;
  noteAiRecentlyCompletedAt?: (rowId: string) => number | null;
  onNoteVisibilityChange?: (rowId: string, isVisible: boolean) => void;
  onWordSave: (id: string, patch: Partial<TwlRow>, opts: PinnedSaveOpts) => void;
  onWordDelete: (id: string) => void;
  onWordCreate: () => void;
  onWordFocus: (row: TwlRow) => void;
  onWordReorder: (draggedId: string, refId: string, position: WordDropPosition) => void;
  // Retarget a word link to another verse of the current bridge (the Words
  // table's "change reference" dropdown). Mirrors onNoteChangeVerse; the twl
  // variant never spans, so it takes no verseEnd.
  onWordChangeVerse?: (id: string, verse: number) => void;
  onQuestionSave: (id: string, patch: Partial<TqRow>, opts: PinnedSaveOpts) => void;
  onQuestionDelete: (id: string) => void;
  onQuestionCreate: () => void;
  // Mirrors onNoteFocus/onWordFocus for a manual click into a question row.
  // Optional — pinned (whole-chapter) question groups aren't wired to it yet.
  onQuestionFocus?: (row: TqRow) => void;
  // A mid-flight AI pipeline locks only the resource it will overwrite:
  // the notes run locks notes, the questions run locks questions. Nothing
  // locks the word links — no pipeline writes them. Hides "new" buttons,
  // propagates read-only to that tab's children.
  lockedTn?: boolean;
  lockedTq?: boolean;
  // #1165: which notes `lockedTn` covers, by anchor verse. A verse-range notes
  // run locks only its range; absent means every note in the chapter.
  tnVerseLocked?: (verse: number) => boolean;
  // Verses a note may not be moved to (a verse-range run's range; the server
  // refuses the move). Left out of the note "change reference" picker.
  tnMoveBlocked?: (verse: number) => boolean;
  // The whole BOOK is locked (server-enforced, hard freeze, no carve-outs —
  // unlike lockedTn/lockedTq above, which are per-resource chapter-pipeline
  // locks with a preserve/hint carve-out on NoteCard). ORed into every
  // affordance below, including Words/TWL — TWL is deliberately never
  // chapter-locked (see api/src/chapterLock.ts), but a book lock must still
  // freeze it because the server refuses those writes too.
  bookLocked?: boolean;
  // Toggle the TN's preserve bit ("survive future AI pipeline sweeps").
  // Threaded through to NoteCard. Always available, regardless of lock.
  onSetNotePreserve?: (id: string, value: boolean) => void;
  // Toggle the TN's hint bit ("queue as AI-pipeline directive"). Threaded
  // through to NoteCard.
  onSetNoteHint?: (id: string, value: boolean) => void;
  // Translate English in a note's quote field to source-language text using
  // ULT alignment. Returns null when no alignment match is found.
  onNoteTranslateQuote?: (row: TnRow, english: string) => TranslatedQuote | null;
  // Same translate flow but for the TWL quote (orig_words) column.
  onWordTranslateQuote?: (row: TwlRow, english: string) => TranslatedQuote | null;
  // Read-only English (ULT) gloss for a TWL row's saved orig_words (alignment-
  // derived). Shell owns the verse objects, so it computes the gloss.
  onWordGloss?: (row: TwlRow) => string;
  // Quote-builder session. Shell owns the selection state + the picker
  // popup; the note cards / word rows just surface a button that opens it.
  quoteBuildActiveNoteId?: string | null;
  // Same session, but when the active target is a TWL word row instead of a note.
  quoteBuildActiveWordId?: string | null;
  quoteBuildSelectionCount?: number;
  onStartQuoteBuild?: (noteId: string) => void;
  // Open the quote-builder for a TWL word row (writes orig_words + occurrence).
  onStartWordQuoteBuild?: (wordId: string) => void;
  // Promote a per-verse TWL suggestion to a real link (resolve + createRow) on
  // the verse it was scanned from. When absent, the Suggestions section hides.
  onAddTwlSuggestion?: (suggestion: TwlSuggestion, chosenArticleId: string, verse: number) => void;
  // Drop suggestions already linked on their verse (resolved-OL identity).
  isTwlSuggestionExcluded?: (suggestion: TwlSuggestion, verse: number) => boolean;
  // ULT verse objects for a given verse (current chapter), used to order TWL
  // links canonically by Hebrew/Greek word position. Stable identity (useCallback
  // in Shell keyed on the verse index) so the twl memos recompute only when the
  // ULT alignment changes, not on every render. Null when unavailable → order
  // falls back to sort_order.
  ultVerseObjectsFor?: (verse: number) => unknown[] | null;
  // The verse as x-ref spells it ("9:11") when the ULT row is a bridge, so the
  // canonical order reads only that verse's words (#1437). Undefined otherwise.
  ultSourceRefFor?: (verse: number) => string | undefined;
  // Report the raw (pre-exclusion) suggestions, grouped by verse, up to Shell so
  // it can merge the matcher's candidates onto committed rows (twlRowAlternatives).
  onTwlSuggestions?: (groups: TwlVerseSuggestions[]) => void;
  // Extra TW article ids the matcher proposes for a committed row's source word,
  // keyed by row id — merged into that row's disambiguation badge.
  twlRowAlternatives?: Map<string, string[]>;
  // Article ids the unlinked deny-list blocks for a suggestion's resolved quote
  // — pruned from its picker; the whole suggestion hides when all are blocked.
  twlBlockedArticleIds?: (suggestion: TwlSuggestion, verse: number, candidateIds?: string[]) => Set<string>;
  // Moves each fetched suggestion to the verse its English is aligned in, for a
  // bridged ULT row with x-ref (#1432). Stable identity.
  regroupTwlSuggestions?: (groups: TwlVerseSuggestions[]) => TwlVerseSuggestions[];
  // Whether the TWL deny-lists have settled (loaded or failed). Suggestions hold
  // off rendering until then so a blocked link can't show before filters arrive.
  twlFiltersReady?: boolean;
  // Per-note commit signal — its nonce bumps when a quote-build commits for
  // that note, telling the matching card to land the built quote in the box.
  quoteBuildAppliedTo?: { noteId: string; nonce: number } | null;
  // Tab + alignment-panel wiring. When mode === "alignment", the Resources
  // column body swaps to the AlignmentPanel; the Notes/Words/Questions tabs
  // stay in the strip but their click acts as a scroll-to in resources mode.
  panelMode?: PanelMode;
  onSetPanelMode?: (mode: PanelMode) => void;
  alignmentProps?: AlignmentTabProps;
  alignmentBadge?: string;
  // Per-resource checkoff for the active verse (in-context "done" + bulk).
  checkoff?: ResourceCheckoff;
  // The verses whose TWL link order a human has taken over — one row per locked
  // verse. A locked verse's rows display/export/reimport in the human's
  // sort_order, never the automatic (ULT-alignment) order; see twlDisplayOrder
  // for the split. Passed as the rows rather than as a Set of verse numbers so
  // there is one source of truth: the Set is derived below, and `dismissed_order`
  // (whether the human already said "keep mine" to the CURRENT proposal) is read
  // from the same array.
  twlOrderLocks?: TwlOrderLock[];
  // "Use automatic" — drops the lock so this verse goes back to automatic
  // ordering everywhere (app, export, reimport).
  onTwlOrderUnlock?: (verse: number) => void | Promise<void>;
  // "Keep mine" — records the automatic order the human just declined, so the
  // "automatic order differs" hint stays quiet until automatic ordering
  // proposes something ELSE.
  onTwlOrderDismiss?: (verse: number, dismissedOrder: string) => void | Promise<void>;
  // Internal comments on individual resource rows. Passed as getters rather
  // than the whole index so this column doesn't have to know how comments are
  // keyed, and so the diff stays inside the note-card call site. Both are
  // absent for viewers (the comments API is editor-gated), in which case
  // NoteCard renders no badge. Only tn rows are wired for now — tq/twl tables
  // are a deliberate follow-up.
  commentCountsForRow?: (rowKind: CommentRowKind, rowId: string) => CommentCounts;
  onOpenRowComments?: (
    anchorEl: HTMLElement,
    rowKind: CommentRowKind,
    rowId: string,
    verse: number,
  ) => void;
}

type PinKey = "notes" | "words" | "questions";
type Pinned = Record<PinKey, boolean>;
type ResourceTab = "notes" | "words" | "questions";

const PINNED_KEY = "be:pinned";

// Stable empty defaults for the (optional) TWL manual-order-lock props — a
// fresh `new Set()` / `[]` literal on every render would defeat the useMemo
// deps below when Shell doesn't pass these (e.g. older call sites, tests).
const EMPTY_TWL_ORDER_LOCKS: TwlOrderLock[] = [];

// Drag auto-scroll: begin scrolling when the pointer is within this many px of
// the list's top/bottom edge, advancing this many px per animation frame.
const DRAG_SCROLL_EDGE_PX = 56;
const DRAG_SCROLL_SPEED_PX = 12;

function loadPinned(): Pinned {
  try {
    const raw = localStorage.getItem(PINNED_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Pinned>;
      return {
        notes: !!parsed.notes,
        words: !!parsed.words,
        questions: !!parsed.questions,
      };
    }
  } catch {
    /* ignore */
  }
  return { notes: false, words: false, questions: false };
}

function savePinned(p: Pinned) {
  try {
    localStorage.setItem(PINNED_KEY, JSON.stringify(p));
  } catch {
    /* ignore */
  }
}

function sortBySortOrder<
  T extends { sort_order: number | null; id: string; trashed_at?: number | null },
>(rows: T[]): T[] {
  // Trashed notes always sort to the bottom of the verse, preserving their
  // relative order. Purely presentational — sort_order is untouched, so a
  // Restore drops the note straight back to its original position. Rows
  // without a trashed_at field (twl) are treated as not trashed.
  return [...rows].sort(
    (a, b) =>
      (a.trashed_at != null ? 1 : 0) - (b.trashed_at != null ? 1 : 0) ||
      (a.sort_order ?? Number.MAX_SAFE_INTEGER) -
        (b.sort_order ?? Number.MAX_SAFE_INTEGER) ||
      a.id.localeCompare(b.id),
  );
}

function groupByVerse<T extends { verse: number }>(rows: T[]): Array<[number, T[]]> {
  const map = new Map<number, T[]>();
  for (const r of rows) {
    const bucket = map.get(r.verse) ?? [];
    bucket.push(r);
    map.set(r.verse, bucket);
  }
  return [...map.entries()].sort(([a], [b]) => a - b);
}

// One pass over already-grouped, already-sorted verse buckets to a per-row
// prev/next id lookup — the reorder neighbors a note card needs, without
// re-filtering + indexOf'ing the peer array on every card render.
function buildNoteNeighbors(
  groups: Array<[number, TnRow[]]>,
): Map<string, { prevId: string | null; nextId: string | null }> {
  const out = new Map<string, { prevId: string | null; nextId: string | null }>();
  for (const [, rows] of groups) {
    for (let i = 0; i < rows.length; i++) {
      out.set(rows[i].id, {
        prevId: i > 0 ? rows[i - 1].id : null,
        nextId: i < rows.length - 1 ? rows[i + 1].id : null,
      });
    }
  }
  return out;
}

export function ResourceColumn({
  book,
  chapter,
  activeVerse,
  displayVerseRange,
  ultVerseRange,
  tn,
  tq,
  twl,
  activeNoteId,
  activeWordId,
  activeQuestionId = null,
  findNoteQuery,
  activeNoteMatch,
  findQuestionQuery,
  activeQuestionMatch,
  scrollNonce,
  jumpTab = null,
  onNoteChange,
  onNoteLiveQuote,
  onNoteSave,
  onNoteDelete,
  onNoteRestore,
  onNoteInsertAfter,
  onNoteReorder,
  verseOptions,
  onNoteChangeVerse,
  onReorderPreview,
  onNoteFocus,
  onNoteCreate,
  onNoteStartAi,
  isNoteAiPending,
  noteAiRecentlyCompletedAt,
  onNoteVisibilityChange,
  onWordSave,
  onWordDelete,
  onWordCreate,
  onWordFocus,
  onWordReorder,
  onWordChangeVerse,
  onQuestionSave,
  onQuestionDelete,
  onQuestionCreate,
  onQuestionFocus,
  lockedTn = false,
  tnVerseLocked,
  tnMoveBlocked,
  lockedTq = false,
  bookLocked = false,
  onSetNotePreserve,
  onSetNoteHint,
  onNoteTranslateQuote,
  onWordTranslateQuote,
  onWordGloss,
  quoteBuildActiveNoteId,
  quoteBuildActiveWordId,
  quoteBuildSelectionCount = 0,
  onStartQuoteBuild,
  onStartWordQuoteBuild,
  onAddTwlSuggestion,
  isTwlSuggestionExcluded,
  ultVerseObjectsFor,
  ultSourceRefFor,
  onTwlSuggestions,
  twlRowAlternatives,
  twlBlockedArticleIds,
  regroupTwlSuggestions,
  twlFiltersReady,
  quoteBuildAppliedTo,
  panelMode = "resources",
  onSetPanelMode,
  alignmentProps,
  alignmentBadge,
  checkoff,
  twlOrderLocks = EMPTY_TWL_ORDER_LOCKS,
  onTwlOrderUnlock,
  onTwlOrderDismiss,
  commentCountsForRow,
  onOpenRowComments,
}: Props) {
  // #1165: the note move picker leaves out verses a range run has locked.
  // Same array when nothing is blocked, so cards don't re-render for nothing.
  const noteVerseOptions = useMemo(
    () => (tnMoveBlocked ? movableNoteVerses(verseOptions, tnMoveBlocked) : verseOptions),
    [verseOptions, tnMoveBlocked],
  );
  // Where the user's focus currently is, mirrored into a ref for NoteCard's
  // abandoned-blank-stub discard (see hasLeftNoteVerse in noteGuard.ts).
  // In per-verse mode the card for the OLD verse unmounts in the same commit
  // that changes activeVerse, so its own props are stale by the time its
  // unmount cleanup runs; this parent ref is how that cleanup sees the NEW
  // location. Its readers are NoteCard's discard effect and unmount cleanup,
  // both passive. A useEffect write here would be too late: React runs the
  // removed card's passive cleanup before this component's passive effects.
  // A useLayoutEffect write would land in time and would also keep a render
  // React throws away from leaking in, but it is left as a render-time write
  // on purpose (#1011): this feeds the blank-stub discard, which deletes a
  // note when it misjudges, and the move buys nothing on this tree. No
  // startTransition / useDeferredValue is in use, so a render of this
  // component that React throws away is StrictMode's dev replay or React's
  // one retry after a render error, and both re-render with the same props.
  // A lazy() child that suspends throws away only the render inside its own
  // Suspense boundary, and this component sits above every boundary (its own
  // wraps only AlignmentPanel). Revisit if concurrent rendering arrives
  // (e.g. a React 19 upgrade).
  const activeLocRef = useRef<ActiveLocation>({ book, chapter, verse: activeVerse });
  activeLocRef.current = { book, chapter, verse: activeVerse };

  const [pinned, setPinned] = useState<Pinned>(() => loadPinned());
  const togglePinned = (k: PinKey) => {
    const next = { ...pinned, [k]: !pinned[k] };
    setPinned(next);
    savePinned(next);
  };

  // Which resource the body shows when panelMode === "resources". Splitting
  // Notes / Words / Questions into separate views keeps the Notes column free
  // of TWL/TQ clutter; the tabs now switch the view instead of scroll-jumping
  // within one stacked body.
  const [resourceTab, setResourceTab] = useState<ResourceTab>("notes");
  const showResource = (tab: ResourceTab) => {
    if (panelMode !== "resources") onSetPanelMode?.("resources");
    setResourceTab(tab);
  };

  // Lazily mount the Search iframe on first visit, then keep it alive (the body
  // toggles its visibility rather than unmounting). Avoids loading the external
  // tool on every page load for users who never open the tab.
  const [searchVisited, setSearchVisited] = useState(false);
  useEffect(() => {
    if (panelMode === "search") setSearchVisited(true);
  }, [panelMode]);

  const [rangeStart, rangeEnd] = displayVerseRange;
  const [ultStart, ultEnd] = ultVerseRange;
  // Feeds canonicalTwlOrder's headword anchoring (tw_link → TW article title).
  const { twTitles } = useCatalogs();
  // Derived from twlOrderLocks rather than taken as a second prop — two props
  // carrying the same fact can disagree.
  const lockedTwlVerses = useMemo(
    () => new Set(twlOrderLocks.map((l) => l.verse)),
    [twlOrderLocks],
  );
  // Verses the current ULT bridge spans — the options for the Words "change
  // reference" dropdown. A singleton verse yields [] so the picker stays hidden
  // (no clutter on the dense word rows); only a real range surfaces it. Scoped
  // to ultVerseRange (the ULT verse), not displayVerseRange: a UST bridge must
  // not pull neighbouring verses' links in. Memoized so WordsTable's compare
  // sees a stable ref except when the bridge actually changes.
  const twlBridgeVerses = useMemo(() => {
    if (ultEnd <= ultStart) return [] as number[];
    const out: number[] = [];
    for (let v = ultStart; v <= ultEnd; v++) if (v > 0) out.push(v);
    return out;
  }, [ultStart, ultEnd]);
  // Verses the Suggestions panel scans: every verse of a ULT bridge, or just
  // the active verse otherwise. So a bridge surfaces each verse's suggested
  // links (each addable to its own verse) instead of only the leading verse's.
  const twlSuggestionVerses = useMemo(
    () => (twlBridgeVerses.length > 0 ? twlBridgeVerses : [activeVerse]),
    [twlBridgeVerses, activeVerse],
  );
  // When a UST verse bridge widens the range to span multiple verses (e.g. ISA
  // 33:15-16, UST row verse=15/verse_end=16 while UHB/ULT keep them separate),
  // the union must render grouped by verse — all of v15 then all of v16 — not
  // interleaved by sort_order. Each verse numbers sort_order from 100
  // independently, so a flat sort scrambles them (v15@100, v16@100, v15@200…).
  // groupByVerse orders the buckets by verse ascending; within a verse each
  // resource sorts by sort_order (the per-verse ordinal assigned in TSV file
  // order at import). Singletons (the common case) reduce to the prior behavior.
  // Notes/questions filter on their ref_raw span (noteOverlapsRange), not just
  // the leading `verse`, so a bridged note ("1:2-3") shows on every verse it
  // covers — not only its leading verse. Singletons reduce to the old test.
  const tnForVerseGroups = useMemo(
    () =>
      groupByVerse(tn.filter((r) => noteOverlapsRange(r, rangeStart, rangeEnd))).map(
        ([v, rows]) => [v, sortBySortOrder(rows)] as [number, TnRow[]],
      ),
    [tn, rangeStart, rangeEnd],
  );
  const tnForVerse = useMemo(
    () => tnForVerseGroups.flatMap(([, rows]) => rows),
    [tnForVerseGroups],
  );
  // Questions follow the ULT verse (ultVerseRange), like Words: a UST bridge
  // must not pull the neighbouring verse's questions in. noteOverlapsRange
  // still lets a bridged question ("1:3-4") show on each verse it covers.
  const tqForVerse = useMemo(
    () =>
      groupByVerse(tq.filter((r) => noteOverlapsRange(r, ultStart, ultEnd))).flatMap(
        ([, rows]) => sortBySortOrder(rows),
      ),
    [tq, ultStart, ultEnd],
  );
  // TWL links are ordered CANONICALLY — by the position of the Hebrew/Greek word
  // in the aligned ULT verse — not by stored sort_order. This is the same
  // ordering the nightly export + reimport compute (twlCanonicalOrder mirrors the
  // server), so the live UX always matches what lands in DCS. sort_order is only
  // the fallback for links whose word isn't found in the ULT alignment.
  const twlForVerse = useMemo(
    () =>
      groupByVerse(twl.filter((r) => r.verse >= ultStart && r.verse <= ultEnd)).flatMap(
        ([v, rows]) =>
          twlDisplayOrder(rows, ultVerseObjectsFor?.(v) ?? null, twTitles, lockedTwlVerses.has(v), ultSourceRefFor?.(v)),
      ),
    [twl, ultStart, ultEnd, ultVerseObjectsFor, ultSourceRefFor, twTitles, lockedTwlVerses],
  );

  // Pinned sections show the whole chapter, grouped by verse. Within each
  // verse the row order matches the unpinned view.
  const tnGroups = useMemo(
    () =>
      pinned.notes
        ? groupByVerse(tn).map(([v, rows]) => [v, sortBySortOrder(rows)] as [number, TnRow[]])
        : null,
    [pinned.notes, tn],
  );
  // Precomputed once per verse-group change rather than re-derived per card:
  // renderNoteCard used to peers.filter(same verse) + indexOf on every card,
  // O(n) work per card (O(n²) per group render). ids are enough — every
  // consumer below only ever reads prevNote.id / nextNote.id.
  const tnNeighbors = useMemo(
    () => buildNoteNeighbors(pinned.notes && tnGroups ? tnGroups : tnForVerseGroups),
    [pinned.notes, tnGroups, tnForVerseGroups],
  );
  const tqGroups = useMemo(
    () =>
      pinned.questions
        ? groupByVerse(tq).map(([v, rows]) => [v, sortBySortOrder(rows)] as [number, TqRow[]])
        : null,
    [pinned.questions, tq],
  );
  const twlGroups = useMemo(
    () =>
      pinned.words
        ? groupByVerse(twl).map(
            ([v, rows]) =>
              [
                v,
                twlDisplayOrder(rows, ultVerseObjectsFor?.(v) ?? null, twTitles, lockedTwlVerses.has(v), ultSourceRefFor?.(v)),
              ] as [
                number,
                TwlRow[],
              ],
          )
        : null,
    [pinned.words, twl, ultVerseObjectsFor, ultSourceRefFor, twTitles, lockedTwlVerses],
  );

  // Trashed notes stay visible in `tn`/`tnForVerse` (sorted to the bottom via
  // sortBySortOrder, restorable) but must not count toward the "Notes" badge —
  // the book-wide total in TopBar sums the server's book-summary query, which
  // excludes `trashed_at`. Counting raw array length here disagreed with that
  // total by exactly the trashed count for any chapter holding a trashed note.
  const totalTn = useMemo(
    () => (pinned.notes ? tn : tnForVerse).filter((r) => r.trashed_at == null).length,
    [pinned.notes, tn, tnForVerse],
  );
  const totalTwl = pinned.words ? twl.length : twlForVerse.length;
  const totalTq = pinned.questions ? tq.length : tqForVerse.length;

  // What automatic (ULT-alignment) ordering would produce for each LOCKED
  // verse — feeds the "Manual order" chip's "automatic order differs" hint.
  // Computed only for locked verses (the ULT walk isn't free), so unlocked
  // verses — the overwhelming majority — cost nothing extra here on every
  // keystroke elsewhere in the column. Scoped like twlForVerse: when nothing
  // is pinned, only the active verse's range needs a chip, so restricting the
  // walk to ultStart..ultEnd avoids paying for every OTHER locked verse
  // in the chapter on each keystroke; pinned view still needs the full sweep.
  const automaticTwlByLockedVerse = useMemo(() => {
    const map = new Map<number, TwlRow[]>();
    if (lockedTwlVerses.size === 0) return map;
    for (const [v, rows] of groupByVerse(twl)) {
      if (!lockedTwlVerses.has(v)) continue;
      if (!pinned.words && (v < ultStart || v > ultEnd)) continue;
      map.set(v, canonicalTwlOrder(rows, ultVerseObjectsFor?.(v) ?? null, twTitles, ultSourceRefFor?.(v)));
    }
    return map;
  }, [twl, lockedTwlVerses, ultVerseObjectsFor, ultSourceRefFor, twTitles, pinned.words, ultStart, ultEnd]);

  // Verses currently showing a live "automatic order" preview from the chip
  // strip. Purely visual: swaps which row array a verse's WordsTable renders
  // and disables that table's reorder controls (below) — no save, no enqueue.
  const [previewTwlVerses, setPreviewTwlVerses] = useState<Set<number>>(
    () => new Set(),
  );
  const toggleTwlOrderPreview = (verse: number) => {
    setPreviewTwlVerses((prev) => {
      const next = new Set(prev);
      if (next.has(verse)) next.delete(verse);
      else next.add(verse);
      return next;
    });
  };

  const [dragId, setDragId] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState<
    { targetId: string; position: DropPosition } | null
  >(null);

  // Arrow-reorder focus + visible hint (mirrors WordsTable). React preserves
  // the moved card's keyed DOM node, so focus already rides along and Enter/
  // Space repeats the move — but a mouse click shows no focus ring, so we
  // re-assert focus on the moved note's arrow and flash a ring to make that
  // discoverable. tnRowsRef/scrollBodyRef are the query root.
  const noteFocusRef = useRef<{ id: string; dir: "up" | "down" } | null>(null);
  const [recentNoteMove, setRecentNoteMove] = useState<{ id: string; dir: "up" | "down" } | null>(null);
  const noteFlashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Deliberately no dependency array: this must run after EVERY render to poll
  // noteFocusRef, which an arrow-key handler sets synchronously outside any
  // tracked dependency. The `pending`/early-return guard (immediately clearing
  // the ref) makes each run a no-op unless that handler just fired, so this is
  // not the unbounded setState loop the rule assumes — `[]` would only run it
  // once at mount and never see a later arrow-key move.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const pending = noteFocusRef.current;
    if (!pending) return;
    noteFocusRef.current = null;
    const root = scrollBodyRef.current;
    if (!root) return;
    const find = (d: "up" | "down") =>
      root.querySelector<HTMLButtonElement>(
        `[data-note-id="${pending.id}"] [data-reorder-arrow="${d}"]`,
      );
    const btn = find(pending.dir);
    // Reached the top/bottom: the arrow we were moving with is now disabled.
    // Don't hop focus to the opposite arrow — that turns repeated Space into an
    // endless up-to-top-then-down-to-bottom loop. Drop focus instead so the run
    // simply stops at the edge.
    if (!btn || btn.disabled) {
      (document.activeElement as HTMLElement | null)?.blur?.();
      return;
    }
    btn.focus();
    setRecentNoteMove({ id: pending.id, dir: pending.dir });
    if (noteFlashTimer.current) clearTimeout(noteFlashTimer.current);
    noteFlashTimer.current = setTimeout(() => setRecentNoteMove(null), 1600);
  });
  useEffect(() => () => { if (noteFlashTimer.current) clearTimeout(noteFlashTimer.current); }, []);

  // Resolve the moved note's candidate neighbours at a given drop target —
  // shared by the live drag hover and the arrow moves. Scoped to the moved
  // note's verse, excluding the moved note and any trashed notes (the same
  // per-verse, non-trashed ordering the reorder itself renumbers).
  const computeNeighbors = useCallback(
    (movedId: string, targetId: string, position: DropPosition): ReorderPreview | null => {
      const moved = tn.find((r) => r.id === movedId);
      if (!moved) return null;
      const list = sortBySortOrder(
        tn.filter((r) => r.verse === moved.verse && r.trashed_at == null && r.id !== movedId),
      );
      const ti = list.findIndex((r) => r.id === targetId);
      const insertion = ti < 0 ? list.length : position === "before" ? ti : ti + 1;
      return {
        verse: moved.verse,
        movedId,
        prevId: list[insertion - 1]?.id ?? null,
        nextId: list[insertion]?.id ?? null,
      };
    },
    [tn],
  );

  // Live drag preview: as the dragged card hovers each slot, report the
  // neighbours it would land between. dragOver only changes ref when the slot
  // actually changes (see onCardDragOver), so this fires once per slot. The
  // preview is cleared on dragend (onDragEnd below), not here — returning early
  // when the drag stops avoids wiping a sticky arrow-move preview.
  useEffect(() => {
    if (!onReorderPreview || !dragId || !dragOver) return;
    const preview = computeNeighbors(dragId, dragOver.targetId, dragOver.position);
    if (preview) onReorderPreview(preview, false);
  }, [dragId, dragOver, computeNeighbors, onReorderPreview]);

  const scrollBodyRef = useRef<HTMLDivElement | null>(null);

  // Auto-scroll the list while a reorder drag hovers near its top/bottom edge.
  // Native HTML5 DnD only auto-scrolls the window, never a nested overflow
  // container, so without this a note/word can't be dropped onto a card that
  // started scrolled out of view. Direction lives in a ref the rAF loop reads;
  // a drag can end on a card, outside the list, or via Esc, but the global
  // `dragend` always fires, so it's the reliable place to kill the loop.
  const autoScrollRaf = useRef<number | null>(null);
  const autoScrollDir = useRef(0);
  useEffect(() => {
    const stop = () => {
      if (autoScrollRaf.current != null) {
        cancelAnimationFrame(autoScrollRaf.current);
        autoScrollRaf.current = null;
      }
      autoScrollDir.current = 0;
    };
    window.addEventListener("dragend", stop);
    return () => {
      window.removeEventListener("dragend", stop);
      stop();
    };
  }, []);
  const handleDragAutoScroll = (e: React.DragEvent) => {
    const el = scrollBodyRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    autoScrollDir.current =
      e.clientY < rect.top + DRAG_SCROLL_EDGE_PX
        ? -1
        : e.clientY > rect.bottom - DRAG_SCROLL_EDGE_PX
          ? 1
          : 0;
    if (autoScrollDir.current !== 0 && autoScrollRaf.current == null) {
      const step = () => {
        const node = scrollBodyRef.current;
        if (!node || autoScrollDir.current === 0) {
          autoScrollRaf.current = null;
          return;
        }
        node.scrollTop += autoScrollDir.current * DRAG_SCROLL_SPEED_PX;
        autoScrollRaf.current = requestAnimationFrame(step);
      };
      autoScrollRaf.current = requestAnimationFrame(step);
    }
  };

  // Keep the resource column lined up with the active selection. We fire on:
  //   - scrollNonce (Shell's "go to active" button, and any external jump —
  //     a find/replace match, a lint "go to issue")
  //   - activeNoteId / activeWordId / activeQuestionId (focus shifts that
  //     came from elsewhere)
  //   - jumpTab (an explicit lint go-to tab request)
  //   - activeVerse (timeline click, especially relevant when a section is
  //     pinned and the user wants to jump into that verse's group)
  //   - pinned.* (pin toggles, so the user lands on the same conceptual
  //     spot they were viewing before the layout reshuffled)
  // Priority: active note > active word > active question > active-verse
  // group in any pinned section. Without any of those, no scroll.
  const prevNonceRef = useRef(scrollNonce);
  const prevVerseRef = useRef(activeVerse);
  const prevPinnedRef = useRef(pinned);
  // Carries "this jump should center, not just nudge into view" across the
  // extra render a tab switch costs below — scrollNonce (and so `fromButton`)
  // has already been consumed by the time the newly-mounted tab's target
  // exists to scroll to, but the jump is still the same user action. Cleared
  // on EVERY terminal path below: left set, a later unrelated active-id change
  // would scroll with block:"center" and jerk the list.
  const centerPendingRef = useRef(false);
  const prevJumpTabNonceRef = useRef(jumpTab?.n ?? 0);
  useEffect(() => {
    const root = scrollBodyRef.current;
    if (!root) return;
    const fromButton = prevNonceRef.current !== scrollNonce;
    prevNonceRef.current = scrollNonce;
    if (fromButton) centerPendingRef.current = true;
    const verseChanged = prevVerseRef.current !== activeVerse;
    prevVerseRef.current = activeVerse;
    const pinChanged =
      prevPinnedRef.current.notes !== pinned.notes ||
      prevPinnedRef.current.words !== pinned.words ||
      prevPinnedRef.current.questions !== pinned.questions;
    prevPinnedRef.current = pinned;
    // The verse-group / verse-end fallbacks below reposition the whole list to
    // a verse boundary. They're meant for navigation (button, verse change, pin
    // toggle) — NOT for incidental re-runs like clearing the active note when a
    // card is trashed, which would otherwise jerk the list back to the top of
    // the verse's note group.
    const navTriggered = fromButton || verseChanged || pinChanged;
    // A caller that explicitly asked for a tab (only the lint "go to issue" —
    // see Shell's requestJumpTab) switches to it first, so a tq/twl finding
    // arriving on the default Notes tab actually shows its row. Deliberately
    // NOT inferred from the active*Id trio on any scrollNonce bump: "go to
    // active" and the unsaved-changes toasts bump the nonce with no such
    // intent and would otherwise yank the panel back to the wrong tab.
    const jumpNonce = jumpTab?.n ?? 0;
    const fromJumpTab = prevJumpTabNonceRef.current !== jumpNonce;
    prevJumpTabNonceRef.current = jumpNonce;
    const switchingTab = fromJumpTab && !!jumpTab && jumpTab.tab !== resourceTab;
    if (switchingTab && jumpTab) showResource(jumpTab.tab);
    // Every path out of here drops the pending-center flag, EXCEPT the one pass
    // that just asked for a tab switch — that pass has no mounted target yet
    // and hands the center off to the re-run resourceTab triggers.
    const clearCenter = () => {
      if (!switchingTab) centerPendingRef.current = false;
    };
    let target: HTMLElement | null = null;
    let isVerseGroup = false;
    if (activeNoteId) {
      target = root.querySelector<HTMLElement>(`[data-note-id="${activeNoteId}"]`);
    } else if (activeWordId) {
      target = root.querySelector<HTMLElement>(`[data-word-id="${activeWordId}"]`);
    } else if (activeQuestionId) {
      target = root.querySelector<HTMLElement>(`[data-question-id="${activeQuestionId}"]`);
    }
    if (navTriggered && !target && (pinned.notes || pinned.words || pinned.questions)) {
      target = root.querySelector<HTMLElement>(`[data-verse-group="${activeVerse}"]`);
      isVerseGroup = !!target;
    }
    // Pinned notes, active verse has no notes of its own: there's no group
    // head to land on, so fall back to the end of the previous verse's notes
    // (the last note card before the active verse's slot in the chapter).
    let atVerseEnd = false;
    if (navTriggered && !target && pinned.notes) {
      const heads = [...root.querySelectorAll<HTMLElement>('[data-vg-section="notes"]')];
      const prevHead = heads
        .filter((el) => Number(el.dataset.verseGroup) < activeVerse)
        .at(-1);
      if (prevHead) {
        // Walk forward over the previous verse's note cards, stopping at the
        // next verse group head; the last card is the end of that verse.
        let lastNote = prevHead;
        for (
          let el = prevHead.nextElementSibling;
          el && !el.hasAttribute("data-verse-group");
          el = el.nextElementSibling
        ) {
          if (el.hasAttribute("data-note-id")) lastNote = el as HTMLElement;
        }
        target = lastNote;
        atVerseEnd = true;
      }
    }
    // Individual-verse mode (nothing pinned): the list only ever shows the
    // active verse's resources, so a verse change swaps the whole list and
    // there's no target to land on. Reset to the top instead of stranding the
    // scroll wherever the previous verse left it.
    if (!target && verseChanged && !pinned.notes && !pinned.words && !pinned.questions) {
      root.scrollTo({ top: 0, behavior: "auto" });
      clearCenter();
      return;
    }
    if (target) {
      target.scrollIntoView({
        behavior: "smooth",
        block: isVerseGroup ? "start" : atVerseEnd ? "end" : centerPendingRef.current ? "center" : "nearest",
      });
      centerPendingRef.current = false;
      return;
    }
    clearCenter();
    // `pinned` (the whole object) and `showResource` are deliberately excluded.
    // This effect is keyed on scrollNonce as its one-shot navigation trigger —
    // see STATE.md's lesson on exactly this class of bug: a scroll/nav effect
    // must fire on an explicit token, never on a prop that churns identity on
    // unrelated re-renders. `showResource` is a plain inline function
    // (recreated every render, not a useCallback), and `pinned` is read here
    // only through its three stable primitive fields (already listed below) —
    // depending on the parent object too would re-fire this on every render
    // that hands down a new `pinned` reference, jerking the scroll position
    // outside of an actual navigation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    scrollNonce,
    jumpTab,
    activeNoteId,
    activeWordId,
    activeQuestionId,
    activeVerse,
    pinned.notes,
    pinned.words,
    pinned.questions,
    // resourceTab: a tab switch triggered by this same effect (the jumpTab
    // branch above) mounts the target's DOM for the first time — re-run so the
    // scroll it deferred can actually happen against a target that now exists.
    resourceTab,
  ]);

  return (
    <Box
      sx={{
        flex: 1,
        minWidth: 0,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
      }}
    >
      <Stack
        direction="row"
        spacing={0.25}
        alignItems="center"
        sx={{
          px: 1.5,
          pt: 0.5,
          borderBottom: "1px solid",
          borderColor: "divider",
          bgcolor: "grey.50",
        }}
      >
        <Typography
          variant="subtitle2"
          sx={{ fontSize: 12, color: "text.secondary", mr: 0.5 }}
        >
          Resources · {activeVerse === 0 ? "i" : activeVerse}
        </Typography>
        <Box sx={{ flex: 1 }} />
        <PanelTab
          label="Notes"
          count={totalTn}
          countSuffix={pinned.notes ? " · ch" : ""}
          active={panelMode === "resources" && resourceTab === "notes"}
          accent={false}
          onClick={() => showResource("notes")}
        />
        <PanelTab
          label="Words"
          count={totalTwl}
          countSuffix={pinned.words ? " · ch" : ""}
          active={panelMode === "resources" && resourceTab === "words"}
          accent={false}
          onClick={() => showResource("words")}
        />
        <PanelTab
          label="Questions"
          count={totalTq}
          countSuffix={pinned.questions ? " · ch" : ""}
          active={panelMode === "resources" && resourceTab === "questions"}
          accent={false}
          onClick={() => showResource("questions")}
        />
        <PanelTab
          label="Alignment"
          countLabel={alignmentBadge}
          active={panelMode === "alignment"}
          accent
          onClick={() => onSetPanelMode?.("alignment")}
          disabled={bookLocked}
          disabledTitle="This book is locked — alignment is disabled."
        />
        <PanelTab
          label="Search"
          active={panelMode === "search"}
          accent={false}
          onClick={() => onSetPanelMode?.("search")}
        />
      </Stack>
      {panelMode === "alignment" ? (
        alignmentProps ? (
          <Suspense fallback={null}>
            <AlignmentPanel
              // Remount on any target change (version OR verse). Without a key,
              // React reuses the instance and the panel's `state` only resets via
              // a passive useEffect that runs AFTER paint — leaving a window where
              // `state` still holds the PREVIOUS version's alignment while `verse`
              // / `onSave` are already bound to the new target. A save landing in
              // that window writes the old content to the new row (e.g. UST
              // alignment saved onto the ULT verse). Keying forces a fresh mount
              // whose useState(computedInitial) seeds the correct state
              // synchronously, closing the race. Also keyed by the row (start
              // verse + bridge end), so a bridge or split by another editor
              // remounts it fresh on the new row (#1074).
              key={`${alignmentProps.bibleVersion}:${alignmentProps.chapter}:${alignmentProps.verseNum}:${alignmentPanelRowKey(alignmentProps.verse)}`}
              ref={alignmentProps.panelRef}
              book={alignmentProps.book}
              chapter={alignmentProps.chapter}
              verseNum={alignmentProps.verseNum}
              bibleVersion={alignmentProps.bibleVersion}
              verse={alignmentProps.verse}
              sourceVerse={alignmentProps.sourceVerse}
              sourceLabel={alignmentProps.sourceLabel}
              twlForVerse={alignmentProps.twlForVerse}
              onSave={alignmentProps.onSave}
              onConfirmUnalign={alignmentProps.onConfirmUnalign}
              onCancel={alignmentProps.onCancel}
              onDirtyChange={alignmentProps.onDirtyChange}
              onOpenDual={alignmentProps.onOpenDual}
              onRestoreVersion={alignmentProps.onRestoreVersion}
              locked={alignmentProps.locked}
            />
          </Suspense>
        ) : (
          <Box sx={{ p: 3 }}>
            <Typography variant="body2" color="text.secondary">
              Click the link icon on a ULT or UST verse to start aligning.
            </Typography>
          </Box>
        )
      ) : panelMode === "resources" ? (
      <Box
        ref={scrollBodyRef}
        onDragOver={handleDragAutoScroll}
        // scrollbarGutter:stable reserves the scrollbar's width whether or not
        // it's showing, so the cards' content width never changes as the
        // scrollbar appears/disappears. Without it, a card header sitting right
        // at its flex-wrap boundary can flip-flop a line as the gutter toggles.
        sx={{ flex: 1, overflowY: "auto", scrollbarGutter: "stable", px: 2, py: 1 }}
      >
        {resourceTab === "notes" && (
          <>
            <SectionHead
              title="Notes"
              count={totalTn}
              pinned={pinned.notes}
              onTogglePin={() => togglePinned("notes")}
              onAdd={onNoteCreate}
              sticky
              hideAdd={(lockedTn && (tnVerseLocked?.(activeVerse) ?? true)) || bookLocked}
              lane="tn"
              checkoff={checkoff}
            />
            {tnGroups ? (
              tnGroups.length === 0 ? (
                <Typography variant="body2" color="text.disabled" sx={{ py: 1, pl: 1 }}>
                  no notes in this chapter
                </Typography>
              ) : (
                tnGroups.map(([verse, rows]) => (
                  <Fragment key={`tn-${verse}`}>
                    <VerseGroupHead verse={verse} active={verse === activeVerse} section="notes" />
                    {rows.map((r) => renderNoteCard(r))}
                  </Fragment>
                ))
              )
            ) : tnForVerse.length === 0 ? (
              <Typography variant="body2" color="text.disabled" sx={{ py: 1, pl: 1 }}>
                no notes for this verse
              </Typography>
            ) : (
              tnForVerse.map((r) => renderNoteCard(r))
            )}
          </>
        )}

        {resourceTab === "words" && (
          // Flex column filling the scroll viewport so the suggestions block
          // (mt:auto) is pushed to the bottom even when the Words list is short.
          <Box sx={{ display: "flex", flexDirection: "column", minHeight: "100%" }}>
            <SectionHead
              title="Words"
              count={totalTwl}
              pinned={pinned.words}
              onTogglePin={() => togglePinned("words")}
              onAdd={onWordCreate}
              sticky
              // TWL is deliberately never chapter-locked (no pipeline writes
              // twl_rows — see api/src/chapterLock.ts), so there's no lockedTw
              // to check here. A book lock is different: it's a hard freeze
              // with no carve-outs, and the server refuses TWL writes too.
              hideAdd={chapter === 0 || bookLocked}
              lane="tw"
              checkoff={checkoff}
            />
            {twlGroups ? (
              twlGroups.length === 0 ? (
                <Typography variant="body2" color="text.disabled" sx={{ py: 1, pl: 1 }}>
                  no words in this chapter
                </Typography>
              ) : (
                twlGroups.map(([verse, rows]) => (
                  <Fragment key={`twl-${verse}`}>
                    <VerseGroupHead verse={verse} active={verse === activeVerse} section="words" />
                    {renderTwlWords(verse, rows)}
                  </Fragment>
                ))
              )
            ) : (
              renderTwlWords(activeVerse, twlForVerse, twlBridgeVerses)
            )}
            {/* Per-verse suggestions — only in the active-verse (unpinned) view.
                refreshKey is the verse's current link set so adding/removing a
                link re-scans and drops/recovers it.
                Hidden at chapter 0 for the same reason the add button above is:
                the API rejects any chapter-0 twl row, so promoting a suggestion
                there could only ever 400, and this path calls createRow directly
                rather than going through the outbox — so it has no failed-op chip
                and the click would look like a dead button. */}
            {!twlGroups && chapter !== 0 && onAddTwlSuggestion && (
              // Pin the suggestions to the bottom of the scroll viewport: mt:auto
              // pushes it to the bottom of the flex column (so it stays there even
              // when the Words list is short), and sticky bottom:-8 keeps it pinned
              // while scrolling a long list. mx/px:2 + pb:1 extend the paper
              // background; bottom:-8 sits it flush against the scroll body's py:1.
              <Box
                sx={{
                  mt: "auto",
                  position: "sticky",
                  bottom: -8,
                  zIndex: 1,
                  bgcolor: "background.paper",
                  mx: -2,
                  px: 2,
                  pb: 1,
                  boxShadow: "0 -6px 8px -6px rgba(0,0,0,0.12)",
                }}
              >
                <TwlSuggestions
                  book={book}
                  chapter={chapter}
                  verses={twlSuggestionVerses}
                  refreshKey={twlForVerse.map((r) => `${r.verse}|${r.tw_link ?? ""}|${r.orig_words ?? ""}|${r.occurrence ?? 1}`).join("~")}
                  onAdd={onAddTwlSuggestion}
                  isExcluded={isTwlSuggestionExcluded}
                  onSuggestions={onTwlSuggestions}
                  blockedArticleIds={twlBlockedArticleIds}
                  regroup={regroupTwlSuggestions}
                  filtersReady={twlFiltersReady}
                  paused={!!checkoff && checkoff.applicable("tw") && checkoff.shade("tw") !== "open"}
                />
              </Box>
            )}
          </Box>
        )}

        {resourceTab === "questions" && (
          <>
            <SectionHead
              title="Questions"
              count={totalTq}
              pinned={pinned.questions}
              onTogglePin={() => togglePinned("questions")}
              onAdd={onQuestionCreate}
              sticky
              hideAdd={lockedTq || chapter === 0 || bookLocked}
              lane="tq"
              checkoff={checkoff}
            />
            {tqGroups ? (
              tqGroups.length === 0 ? (
                <Typography variant="body2" color="text.disabled" sx={{ py: 1, pl: 1 }}>
                  no questions in this chapter
                </Typography>
              ) : (
                tqGroups.map(([verse, rows]) => (
                  <Fragment key={`tq-${verse}`}>
                    <VerseGroupHead verse={verse} active={verse === activeVerse} section="questions" />
                    <QuestionsTable rows={rows} onSave={onQuestionSave} onDelete={onQuestionDelete} locked={lockedTq || bookLocked} activeId={activeQuestionId} onFocus={onQuestionFocus} findQuery={findQuestionQuery} activeMatch={activeQuestionMatch} />
                  </Fragment>
                ))
              )
            ) : (
              <QuestionsTable rows={tqForVerse} onSave={onQuestionSave} onDelete={onQuestionDelete} locked={lockedTq || bookLocked} activeId={activeQuestionId} onFocus={onQuestionFocus} findQuery={findQuestionQuery} activeMatch={activeQuestionMatch} />
            )}
          </>
        )}
      </Box>
      ) : null}
      {/* Search tab: external tool in an iframe. Kept mounted once first
          visited (toggled via display, not unmount) so switching to Notes and
          back doesn't reload the page and lose an in-progress search. */}
      {searchVisited && (
        <Box
          sx={{
            flex: 1,
            minHeight: 0,
            display: panelMode === "search" ? "block" : "none",
          }}
        >
          <iframe
            src={SEARCH_IFRAME_URL}
            title="Search"
            style={{ width: "100%", height: "100%", border: 0 }}
          />
        </Box>
      )}
    </Box>
  );

  // The Words panel's "Manual order" chip strip — rendered above a locked
  // verse's WordsTable. `displayedRows` is that verse's CURRENTLY SHOWN order
  // (manual, not the live preview), used only to detect whether automatic
  // ordering would propose something different.
  function renderTwlOrderHeader(verse: number, displayedRows: TwlRow[]) {
    if (!lockedTwlVerses.has(verse)) return null;
    const previewing = previewTwlVerses.has(verse);
    const automatic = automaticTwlByLockedVerse.get(verse) ?? [];
    const automaticSignature = automatic.map((r) => r.id).join(",");
    const shownSignature = displayedRows.map((r) => r.id).join(",");
    const differs = automatic.length > 0 && automaticSignature !== shownSignature;
    const lock = twlOrderLocks.find((l) => l.verse === verse);
    const dismissed = lock?.dismissed_order === automaticSignature;
    return (
      <Stack direction="row" spacing={0.75} alignItems="center" sx={{ mb: 0.5, flexWrap: "wrap", rowGap: 0.25 }}>
        <Tooltip title="This verse's translationWords link order was set by hand. Automatic ordering (by ULT word position) leaves it alone.">
          <Chip label="Manual order" size="small" variant="outlined" sx={{ height: 18, fontSize: 10 }} />
        </Tooltip>
        {/* Real buttons, not clickable text: these are the only way to hand a
            verse back or dismiss the hint, so they have to be reachable from the
            keyboard and announced as actions. Styled down to caption size to
            stay quiet above a dense table. */}
        {onTwlOrderUnlock && (
          <Link
            component="button"
            type="button"
            variant="caption"
            underline="hover"
            onClick={() => onTwlOrderUnlock(verse)}
            sx={{ color: "text.secondary", fontSize: 10.5, "&:hover": { color: "primary.main" } }}
          >
            use automatic
          </Link>
        )}
        {differs && !dismissed && (
          <>
            <Typography variant="caption" color="text.disabled" sx={{ fontSize: 10.5 }}>
              · automatic order differs
            </Typography>
            <Link
              component="button"
              type="button"
              variant="caption"
              underline="hover"
              aria-pressed={previewing}
              onClick={() => toggleTwlOrderPreview(verse)}
              sx={{ color: "primary.main", fontSize: 10.5 }}
            >
              {previewing ? "hide preview" : "preview"}
            </Link>
            {onTwlOrderDismiss && (
              <Link
                component="button"
                type="button"
                variant="caption"
                underline="hover"
                onClick={() => onTwlOrderDismiss(verse, automaticSignature)}
                sx={{ color: "text.secondary", fontSize: 10.5, "&:hover": { color: "primary.main" } }}
              >
                keep mine
              </Link>
            )}
          </>
        )}
      </Stack>
    );
  }

  // The order-header + (optionally greyed) WordsTable for one verse — shared
  // by the pinned (chapter-wide) and unpinned (active-verse) Words renders,
  // which differ only in which verse/rows they pass in.
  function renderTwlWords(verse: number, rows: TwlRow[], bridgeVerses: number[] = []) {
    const previewing = previewTwlVerses.has(verse);
    const shownRows = previewing ? (automaticTwlByLockedVerse.get(verse) ?? rows) : rows;
    return (
      <>
        {renderTwlOrderHeader(verse, rows)}
        <Box
          sx={
            previewing
              ? { opacity: 0.6, border: "1px dashed", borderColor: "divider", borderRadius: 1, p: 0.5 }
              : undefined
          }
        >
          {previewing && (
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{ display: "block", fontStyle: "italic", mb: 0.5 }}
            >
              showing automatic order — nothing saved
            </Typography>
          )}
          <WordsTable
            rows={shownRows}
            activeId={activeWordId}
            onSave={onWordSave}
            onDelete={onWordDelete}
            onFocus={onWordFocus}
            onReorder={onWordReorder}
            onReorderPreview={onReorderPreview}
            // TWL is deliberately never chapter-locked (see the hideAdd
            // comment above and api/src/chapterLock.ts) — `previewing` is the
            // only other source of readOnly here. A book lock is a hard
            // freeze with no such carve-out, so it's ORed in unconditionally.
            readOnly={previewing || bookLocked}
            onTranslateQuote={onWordTranslateQuote}
            onWordGloss={onWordGloss}
            suggestionAlternatives={twlRowAlternatives}
            activeQuoteBuildId={quoteBuildActiveWordId}
            quoteBuildSelectionCount={quoteBuildSelectionCount}
            onStartQuoteBuild={onStartWordQuoteBuild}
            verseOptions={bridgeVerses}
            onChangeVerse={onWordChangeVerse}
          />
        </Box>
      </>
    );
  }

  function renderNoteCard(r: TnRow) {
    const showBefore =
      dragId && dragId !== r.id && dragOver?.targetId === r.id && dragOver.position === "before";
    const showAfter =
      dragId && dragId !== r.id && dragOver?.targetId === r.id && dragOver.position === "after";
    // Only navigate within the same verse — displayVerseRange can span multiple
    // verses, but onNoteReorder in Shell operates per-verse via sortedForVerse.
    // Precomputed in tnNeighbors (see comment there) rather than
    // peers.filter(same verse) + indexOf per card.
    const { prevId, nextId } = tnNeighbors.get(r.id) ?? { prevId: null, nextId: null };
    return (
      <Fragment key={r.id}>
        {showBefore && <DropIndicator />}
        <NoteCard
          row={r}
          active={r.id === activeNoteId}
          activeLocRef={activeLocRef}
          // Reactive trigger for the mounted-path discard effect: recomputed
          // every render from chapter/activeVerse, so the effect re-fires when
          // the displayed verse moves even in the rare case `active` itself
          // doesn't change. The authoritative leave-check inside NoteCard
          // still reads activeLocRef.current, not this value directly.
          verseActive={!hasLeftNoteVerse(r, { book, chapter, verse: activeVerse })}
          // Only the active-match note needs the query (it's the only one that
          // renders the highlight read view) — scoping it here keeps a find
          // keystroke from re-rendering every note card.
          findQuery={activeNoteMatch && activeNoteMatch.noteId === r.id ? (findNoteQuery ?? null) : null}
          activeMatchOccurrence={
            activeNoteMatch && activeNoteMatch.noteId === r.id ? activeNoteMatch.occurrence : null
          }
          dragging={dragId === r.id}
          isDropTarget={dragId !== null && dragId !== r.id}
          onChange={(p) => onNoteChange(r.id, p)}
          onLiveQuote={onNoteLiveQuote}
          onSave={(p, opts) => onNoteSave(r.id, p, opts)}
          onDelete={(opts) => onNoteDelete(r.id, opts)}
          onRestore={() => onNoteRestore(r.id)}
          onInsertAfter={() => onNoteInsertAfter(r.id)}
          verseOptions={noteVerseOptions}
          onChangeVerse={(v, vEnd) => onNoteChangeVerse(r.id, v, vEnd)}
          onFocus={() => onNoteFocus(r)}
          // r.verse is the row's START verse (a bridged row spans r.verse →
          // r.verse_end), which is what the rest of this file keys reordering
          // and peer lookup on — so the comment anchor uses it too.
          commentCounts={commentCountsForRow ? commentCountsForRow("tn", r.id) : undefined}
          onOpenComments={
            onOpenRowComments
              ? (anchorEl) => onOpenRowComments(anchorEl, "tn", r.id, r.verse)
              : undefined
          }
          onGripDragStart={() => setDragId(r.id)}
          prevNoteId={prevId}
          nextNoteId={nextId}
          onMoveUp={
            prevId
              ? () => {
                  noteFocusRef.current = { id: r.id, dir: "up" };
                  onNoteReorder(r.id, prevId, "before");
                  onReorderPreview?.(computeNeighbors(r.id, prevId, "before"), true);
                }
              : undefined
          }
          onMoveDown={
            nextId
              ? () => {
                  noteFocusRef.current = { id: r.id, dir: "down" };
                  onNoteReorder(r.id, nextId, "after");
                  onReorderPreview?.(computeNeighbors(r.id, nextId, "after"), true);
                }
              : undefined
          }
          flashArrow={recentNoteMove?.id === r.id ? recentNoteMove.dir : null}
          onReorderHover={
            onReorderPreview
              ? (entering) =>
                  onReorderPreview(
                    entering ? { verse: r.verse, movedId: r.id, prevId, nextId } : null,
                    false,
                  )
              : undefined
          }
          onDragEnd={() => {
            setDragId(null);
            setDragOver(null);
            onReorderPreview?.(null, false);
          }}
          onCardDragOver={(position) => {
            setDragOver((cur) =>
              cur && cur.targetId === r.id && cur.position === position
                ? cur
                : { targetId: r.id, position },
            );
          }}
          onCardDragLeave={() => {
            // Don't clear on leave — the next onDragOver from the
            // adjacent card or the same card's other half will
            // immediately overwrite this. Clearing here causes flicker.
          }}
          onCardDrop={(position) => {
            if (dragId && dragId !== r.id) {
              onNoteReorder(dragId, r.id, position);
            }
            setDragId(null);
            setDragOver(null);
          }}
          onStartAi={onNoteStartAi ? (live) => onNoteStartAi(r, live) : undefined}
          isAiPending={isNoteAiPending?.(r.id) ?? false}
          aiRecentlyCompletedAt={noteAiRecentlyCompletedAt?.(r.id) ?? null}
          onVisibilityChange={onNoteVisibilityChange}
          locked={lockedTn && (tnVerseLocked?.(r.verse) ?? true)}
          bookLocked={bookLocked}
          onSetPreserve={
            onSetNotePreserve ? (value) => onSetNotePreserve(r.id, value) : undefined
          }
          onSetHint={onSetNoteHint ? (value) => onSetNoteHint(r.id, value) : undefined}
          onTranslateQuote={
            onNoteTranslateQuote ? (english) => onNoteTranslateQuote(r, english) : undefined
          }
          quoteBuildMode={quoteBuildActiveNoteId === r.id}
          quoteBuildSelectionCount={
            quoteBuildActiveNoteId === r.id ? quoteBuildSelectionCount : 0
          }
          quoteBuildAppliedAt={
            quoteBuildAppliedTo?.noteId === r.id ? quoteBuildAppliedTo.nonce : null
          }
          onStartQuoteBuild={onStartQuoteBuild ? () => onStartQuoteBuild(r.id) : undefined}
        />
        {showAfter && <DropIndicator />}
      </Fragment>
    );
  }
}

function DropIndicator() {
  return (
    <Box
      sx={{
        height: 3,
        my: 0.5,
        bgcolor: "primary.main",
        borderRadius: 1,
        boxShadow: "0 0 4px rgba(49,173,227,0.5)",
      }}
    />
  );
}

function VerseGroupHead({
  verse,
  active,
  section,
}: {
  verse: number;
  active: boolean;
  section: PinKey;
}) {
  return (
    <Stack
      direction="row"
      spacing={1}
      alignItems="center"
      data-verse-group={verse}
      data-vg-section={section}
      sx={{
        // Clear the sticky SectionHead when scrollIntoView lands here with
        // block: "start", so the verse number stays visible rather than
        // tucking behind the pinned header.
        scrollMarginTop: "40px",
        mt: 1,
        mb: 0.25,
        py: 0.25,
        px: 0.5,
        borderBottom: "1px dashed",
        borderColor: active ? "primary.main" : "divider",
      }}
    >
      <Typography
        variant="caption"
        sx={{
          fontFamily: "monospace",
          fontWeight: 700,
          color: active ? "primary.main" : "text.secondary",
          letterSpacing: 0.5,
        }}
      >
        {verse === 0 ? "intro" : `v${verse}`}
      </Typography>
    </Stack>
  );
}

function SectionHead({
  title,
  count,
  pinned,
  onTogglePin,
  onAdd,
  sticky,
  hideAdd,
  lane,
  checkoff,
}: {
  title: string;
  count: number;
  pinned: boolean;
  onTogglePin: () => void;
  onAdd: () => void;
  sticky?: boolean;
  hideAdd?: boolean;
  lane?: ResourceLane;
  checkoff?: ResourceCheckoff;
}) {
  const laneApplicable = checkoff && lane ? checkoff.applicable(lane) : false;
  const shade = checkoff && lane && laneApplicable ? checkoff.shade(lane) : "open";
  const fill = shade !== "open" ? LANE_FILL[shade as Exclude<LaneShade, "open">] : null;
  const pill = {
    display: "flex",
    alignItems: "center",
    gap: 0.5,
    cursor: "pointer",
    px: 0.75,
    height: 20,
    borderRadius: 1,
    fontSize: 11,
    whiteSpace: "nowrap",
    userSelect: "none",
  } as const;
  const lowerTitle = title.toLowerCase();
  // One flex-wrap row: title, count, scope toggle, spacer, approvals, new. On a
  // narrow panel the right-hand group wraps below instead of being clipped.
  return (
    <Stack
      direction="row"
      alignItems="center"
      sx={{
        flexWrap: "wrap",
        columnGap: 1,
        rowGap: 0.25,
        pb: 0.25,
        mb: 0.25,
        borderBottom: "1px solid",
        borderColor: "divider",
        ...(sticky
          ? {
              // The scroll body has py:1 and sticky `top` is inset by that
              // padding, so top:0 left an 8px strip above the bar where
              // scrolled content showed through. top:-8 sticks it flush to the
              // scrollport edge; mt:-1 + the extra 8px of pt cancel out at
              // rest so the bar's resting layout is unchanged.
              position: "sticky",
              top: -8,
              mt: -1,
              bgcolor: "background.paper",
              zIndex: 2,
              pt: 1.25,
            }
          : {}),
      }}
    >
      <Typography variant="subtitle2">{title}</Typography>
      <Chip
        label={count}
        size="small"
        variant="outlined"
        sx={{ height: 18, fontFamily: "monospace", fontSize: 10 }}
      />
      {/* New sits beside the title, away from the check buttons on the right, so a
          click aimed at "+" can't land on "✓✓ ch" (which checks the whole chapter). */}
      {hideAdd ? null : (
        <Tooltip title={`New ${lowerTitle.replace(/s$/, "")}`}>
          <Button
            size="small"
            aria-label={`New ${lowerTitle.replace(/s$/, "")}`}
            color="success"
            variant="outlined"
            sx={{ minWidth: 0, px: 0.5, height: 20 }}
            onClick={onAdd}
          >
            <AddIcon fontSize="small" />
          </Button>
        </Tooltip>
      )}
      {/* What is shown: a two-option segmented control, so both choices are
          visible and the active one is filled (not a label that names the
          current state and reads like a button for the other). */}
      <Box
        role="group"
        aria-label={`${title}: which verses to show`}
        sx={{ display: "flex", border: "1px solid", borderColor: "divider", borderRadius: 1, overflow: "hidden" }}
      >
        {[
          { on: !pinned, label: "verse", tip: `Show ${lowerTitle} for the active verse only` },
          { on: pinned, label: "chapter", tip: `Show ${lowerTitle} for every verse in this chapter` },
        ].map((o) => (
          <Tooltip key={o.label} title={o.tip}>
            <Box
              role="button"
              aria-pressed={o.on}
              tabIndex={0}
              onClick={() => {
                if (!o.on) onTogglePin();
              }}
              onKeyDown={(e) => {
                if ((e.key === "Enter" || e.key === " ") && !e.repeat) {
                  e.preventDefault();
                  if (!o.on) onTogglePin();
                }
              }}
              sx={{
                ...pill,
                borderRadius: 0,
                bgcolor: o.on ? "primary.main" : "transparent",
                color: o.on ? "primary.contrastText" : "text.secondary",
              }}
            >
              {o.label}
            </Box>
          </Tooltip>
        ))}
      </Box>
      <Box sx={{ flex: 1 }} />
      {checkoff && lane && laneApplicable && checkoff.canCheck && !pinned && (
        <Tooltip
          title={`${title} for this verse — ${checkoff.attribution(lane)} · click to ${shade === "me" || shade === "both" ? "uncheck" : "check"}`}
        >
          <Box
            role="checkbox"
            aria-checked={shade !== "open"}
            aria-label={`${title} checked for this verse`}
            tabIndex={0}
            onClick={() => checkoff.onToggle(lane)}
            onKeyDown={(e) => {
              if ((e.key === "Enter" || e.key === " ") && !e.repeat) {
                e.preventDefault();
                checkoff.onToggle(lane);
              }
            }}
            sx={{
              ...pill,
              bgcolor: fill ? fill.bg : "transparent",
              color: fill ? fill.fg : "text.secondary",
              border: fill ? "none" : "1px solid",
              borderColor: fill ? "transparent" : "divider",
            }}
          >
            <CheckIcon sx={{ fontSize: 13 }} /> vrs
          </Box>
        </Tooltip>
      )}
      {checkoff && lane && laneApplicable && checkoff.canCheck && (
        <Tooltip title={`Check ${lowerTitle} for every applicable verse in this chapter (asks for confirmation)`}>
          <Box
            role="button"
            aria-label={`Check ${lowerTitle} for the whole chapter`}
            tabIndex={0}
            onClick={() => checkoff.onBulkToggle(lane)}
            onKeyDown={(e) => {
              if ((e.key === "Enter" || e.key === " ") && !e.repeat) {
                e.preventDefault();
                checkoff.onBulkToggle(lane);
              }
            }}
            sx={{ ...pill, color: "primary.main", border: "1px dashed", borderColor: "primary.main" }}
          >
            <DoneAllIcon sx={{ fontSize: 13 }} /> ch
          </Box>
        </Tooltip>
      )}
    </Stack>
  );
}

function PanelTab({
  label,
  count,
  countLabel,
  countSuffix,
  active,
  accent,
  onClick,
  disabled,
  disabledTitle,
}: {
  label: string;
  count?: number;
  countLabel?: string;
  countSuffix?: string;
  active: boolean;
  accent: boolean;
  onClick: () => void;
  disabled?: boolean;
  disabledTitle?: string;
}) {
  const showCount =
    countLabel !== undefined ? countLabel : count !== undefined ? `${count}${countSuffix ?? ""}` : null;
  const tab = (
    <Box
      component="button"
      disabled={disabled}
      onClick={disabled ? undefined : onClick}
      sx={{
        position: "relative",
        display: "inline-flex",
        alignItems: "center",
        gap: 0.5,
        px: 1,
        pt: 0.75,
        pb: 1,
        border: 0,
        background: "transparent",
        cursor: disabled ? "default" : "pointer",
        opacity: disabled ? 0.5 : 1,
        fontFamily: "inherit",
        fontSize: 12.5,
        fontWeight: active ? 600 : 500,
        color: active && accent ? "primary.main" : active ? "text.primary" : "text.secondary",
        borderBottom: "2px solid",
        borderColor: active ? (accent ? "primary.main" : "text.primary") : "transparent",
        marginBottom: "-1px",
        "&:hover": disabled ? undefined : { color: accent ? "primary.main" : "text.primary" },
      }}
    >
      {label}
      {showCount !== null && (
        <Box
          component="span"
          sx={{
            display: "inline-flex",
            alignItems: "center",
            px: 0.75,
            py: "1px",
            borderRadius: 999,
            fontFamily: "monospace",
            fontSize: 10,
            fontWeight: 600,
            bgcolor: active && accent ? "primary.main" : "transparent",
            color: active && accent ? "primary.contrastText" : "text.disabled",
            border: active && accent ? "none" : "1px solid",
            borderColor: "divider",
            letterSpacing: "0.02em",
            lineHeight: 1.4,
          }}
        >
          {showCount}
        </Box>
      )}
    </Box>
  );
  if (disabled && disabledTitle) {
    return (
      <Tooltip title={disabledTitle}>
        {/* span wrapper: Tooltip needs a child that accepts a ref/listeners
            even when the inner button is disabled. */}
        <span>{tab}</span>
      </Tooltip>
    );
  }
  return tab;
}
