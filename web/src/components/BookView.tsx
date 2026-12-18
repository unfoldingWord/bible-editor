import { FootnoteBand } from "./FootnoteBand";
import { listBodyFootnotes, type VerseBandEdit } from "../lib/footnotes";
// BookView — whole-book scroll, multi-version columns aligned per verse.
// Lazy-loads chapters via IntersectionObserver: a placeholder row for each
// unloaded chapter, and when it scrolls within ~one viewport of view we ask
// useBook to fetch it. Once loaded, the placeholder is replaced with the
// rendered verse rows.
//
// Layout uses CSS grid so a verse row stays aligned across the N enabled
// versions; this trades off the "doc-flow" feel of DocColumn for tight
// column alignment, which is what makes find/replace and side-by-side
// comparison readable when the scroll spans an entire book.

import { Component, Fragment, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Box, Stack, Typography, IconButton, Tooltip, CircularProgress } from "@mui/material";
import SaveIcon from "@mui/icons-material/Save";
import UndoIcon from "@mui/icons-material/Undo";
import CheckIcon from "@mui/icons-material/Check";
import type { TwlRow, VerseDto } from "../sync/api";
import { type ChapterCopyBlock } from "../lib/chapterCopy";
import { chapterHeightKey } from "../lib/chapterHeightKey";
import { FontScaleContext } from "../theme";
import { CopyChapterButton } from "./CopyChapterButton";
import { LANE_FILL, type LaneShade, type TextLaneCheck } from "../lib/laneChecks";
import type { ChapterState } from "../hooks/useBook";
import { isPaintableHtml, overlayFindMarks, renderEditableHTML, renderHighlightedHTML, type HighlightKey, type ReorderHighlight } from "../lib/highlight";
import { markHighlightSx, bookTsDividerSx } from "../lib/highlightStyles";
import { extractTrailingMarkers, extractTrailingDividers, stripTrailingDividers, stripTrailingMarkers, splitSectionHeaders, type SectionHeader } from "../lib/usfm";
import { SectionHeaderBand } from "./SectionHeaderBand";
import { VerseBridgeButtons } from "./VerseBridgeButtons";
import { CommentBadge } from "./CommentBadge";
import type { CommentCounts } from "../lib/commentsIndex";
import { DriftedMarkerBand, driftedMarkerTags } from "./DriftedMarkerBand";
import { AlignLinkButton } from "./AlignLinkButton";
import { drafts, verseKey, draftDirtyBorderSx } from "../sync/drafts";
import type { FindMatch } from "./FindReplaceOverlay";
import type { FindQuery } from "./ScriptureColumn";
import { HebrewLine } from "./HebrewLine";
import type { LexiconEntry } from "../hooks/useLexicon";
import { formatVerseLabel, isRangeRow, rowHighlightsFor, sourceForTargetRow } from "../lib/verseRange";
import { directionForVersion } from "../lib/direction";
import {
  classifySourceQuery,
  matchSourceVerse,
  renderFindMatchesByOffsets,
  type SourceQueryKind,
  type SourceTokenMatch,
} from "../lib/sourceSearch";

// Compiled find state passed down through the verse-cell tree. `re` is the
// English/regex-mode pattern; `sourceQuery` covers Strong's / Hebrew / Greek.
// When sourceQuery.kind === "english" the `re` path runs; otherwise per-verse
// token matching runs only on UHB/UGNT cells.
interface SearchState {
  re: RegExp | null;
  sourceQuery: SourceQueryKind;
}

const READ_ONLY = new Set(["UHB", "UGNT", "T4T"]);

const EMPTY_COMMENT_COUNTS: CommentCounts = { openQuestions: 0, notes: 0, total: 0 };

// Placeholder height for a loaded chapter the browser has never rendered
// (content-visibility, #909): CHAPTER_HEAD_PX plus one row height per verse.
// Once a chapter has rendered, `auto` makes the browser reuse its real size,
// and ChapterBlock renders every chapter once as soon as it loads (see
// layoutKey there, #1120), so this estimate is only a fallback for a
// chapter whose size the browser has not recorded.
// rowPxEstimate is the active chapter's measured average row height (see
// BookView), kept per book. Each chapter copies the row height once, when it
// first loads, and keeps it: a placeholder that changed size later would move
// everything below it, and in a browser without scroll anchoring (Safari) the
// view with it. The placeholder still scales with the chapter's current row
// count, which changes only when a version column is toggled.
// DEFAULT_ROW_PX is the fallback before a book's first measurement (ZEC,
// 1400px wide).
const CHAPTER_HEAD_PX = 60;
const DEFAULT_ROW_PX = 150;
let rowPxEstimate = { book: "", px: DEFAULT_ROW_PX };
const rowPxFor = (book: string) => (rowPxEstimate.book === book ? rowPxEstimate.px : DEFAULT_ROW_PX);

// Handed to every cell that never reads the lexicon (only the RTL source
// column's HebrewLine does), so a lexicon batch landing — or a new chapter
// loading — does not re-render every loaded cell (#890).
const EMPTY_LEX: Map<string, LexiconEntry | null> = new Map();

// Stable placeholder so `chapters.get(ch) ?? UNLOADED_STATE` doesn't hand
// ChapterBlock a fresh object every render and defeat its memo.
const UNLOADED_STATE: ChapterState = { kind: "unloaded" };

// One IntersectionObserver per BookView, rooted at its scroll container, that
// every unloaded chapter's sentinel registers with. The root matters:
// rootMargin only grows the root, so with the default (viewport) root the
// container's own clipping kept the 800px pre-load from ever firing (#891).
// Sentinels can register before the observer exists (child effects run before
// the parent's), so registrations are kept in a Map and replayed onto it.
interface ChapterObserver {
  observe: (el: Element, chapter: number) => void;
  unobserve: (el: Element) => void;
}

// Kept by Shell, which survives the chapter-loading gate that remounts this
// view. Only an accepted local verse click creates a restoration request.
export interface BookViewportPosition {
  scrollTop: number;
  verseTop: number;
}
export interface BookViewportRestore extends BookViewportPosition {
  chapter: number;
  verse: number;
}

interface Props {
  book: string;
  chapterList: number[];
  chapters: Map<number, ChapterState>;
  enabledVersions: string[];
  activeChapter: number;
  activeVerse: number;
  activeNoteQuote: string | null;
  activeNoteOccurrence: number | null;
  activeNoteQuotePartialGroups?: boolean;
  // Verses in the active TN ref (same chapter as activeChapter). With
  // partialGroups, only these rows paint the quote — not the whole book.
  activeNoteCoveredVerses?: readonly number[];
  // The active note's own verse; its occurrence counts there (#957).
  activeNoteVerse?: number | null;
  // Transient reorder stoplight for the active verse (drag held / ~3s after an
  // arrow move): the moved note's candidate prev (green) + next (red).
  reorderHighlight?: ReorderHighlight | null;
  // Active verse's UHB/UGNT verse content — OL-anchors ULT/UST note highlights
  // (resolve the OL quote against the source, then map via alignment) so a
  // reordered English translation still highlights. Ignored for UHB/UGNT.
  activeSourceContent?: unknown;
  scrollNonce?: number;
  viewportRestoreRef?: React.MutableRefObject<BookViewportRestore | null>;
  findQuery: FindQuery | null;
  findActiveMatch: FindMatch | null;
  lexiconMap: Map<string, LexiconEntry | null>;
  onLoadChapter: (ch: number) => void;
  onSelectVerse: (chapter: number, verse: number, viewport?: BookViewportPosition, onAccepted?: () => void) => void;
  onEditVerse: (chapter: number, verse: number, bibleVersion: string, plain: string, base: VerseDto) => void;
  // Flush all drafts in one bibleVersion column. Triggered by the header
  // Save button; each item maps to a single PATCH.
  onSaveColumn: (
    bibleVersion: string,
    payload: Array<{ chapter: number; verse: number; plain: string; base: VerseDto }>,
  ) => void;
  onOpenAligner: (chapter: number, verse: number, bibleVersion: string) => void;
  // Section-band edit/delete for book mode. Splices verseObjects and saves
  // via outbox (Shell.saveSectionEdit). Omitted on read-only versions and
  // locked chapters → band stays read-only.
  onEditSection?: (
    chapter: number,
    verse: number,
    bibleVersion: string,
    change: VerseBandEdit,
    base: VerseDto,
  ) => void;
  onMergeBridge?: (chapter: number, verse: number, bibleVersion: string) => void;
  onSplitBridge?: (chapter: number, verse: number, bibleVersion: string) => void;
  // Verse-level internal comments (team notes) for the active chapter. Bound in
  // Shell to the loaded chapter's index, so the badge is rendered only on the
  // active verse (always in the active chapter) — where the counts are valid.
  verseCommentCounts?: (verse: number) => CommentCounts;
  onOpenVerseComments?: (anchorEl: HTMLElement, verse: number) => void;
  // The active chapter is mid-pipeline. Locks editing on every chapter
  // displayed in book mode — simplest defensive choice; AI typically scopes
  // to one chapter so other chapters in view are still safe, but explaining
  // "chapter X is locked, others aren't" is more confusing than it's worth.
  locked?: boolean;
  // Optional per-verse Text-lane check. When present and canCheck, each verse
  // cell gets a small check control + a tinted verse-number underline. Wired
  // from Shell; absent in standalone use. It is the active chapter's data, so
  // only the active chapter's cells get the control.
  textCheck?: TextLaneCheck;
}

export function BookView({
  book,
  chapterList,
  chapters,
  enabledVersions,
  activeChapter,
  activeVerse,
  activeNoteQuote,
  activeNoteOccurrence,
  activeNoteQuotePartialGroups = false,
  activeNoteCoveredVerses,
  activeNoteVerse,
  reorderHighlight,
  activeSourceContent,
  scrollNonce,
  viewportRestoreRef,
  findQuery,
  findActiveMatch,
  lexiconMap,
  onLoadChapter,
  onSelectVerse,
  onEditVerse,
  onSaveColumn,
  onOpenAligner,
  onEditSection,
  onMergeBridge,
  onSplitBridge,
  verseCommentCounts,
  onOpenVerseComments,
  locked = false,
  textCheck,
}: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const activeRowRef = useRef<HTMLDivElement | null>(null);
  const localSelectionRef = useRef<string | null>(null);
  const previousScrollNonce = useRef(scrollNonce);
  const firstLayoutRef = useRef(true);
  const restoredTargetRef = useRef<string | null>(null);
  // Lets selectLocalVerse keep one identity for the memoized cells. This
  // component's onSelectVerse is Shell's onSelectBookVerse, an inline arrow
  // that ScriptureColumn forwards, so it is new every render;
  // activeChapter / activeVerse change only on navigation. Written in a layout
  // effect, not during render, so a render React throws away (StrictMode's dev
  // replay) never leaves it holding uncommitted values. Its reader runs from a
  // cell's click handler, which always comes after the commit's layout effects.
  const selectionContextRef = useRef({ activeChapter, activeVerse, onSelectVerse });
  useLayoutEffect(() => {
    selectionContextRef.current = { activeChapter, activeVerse, onSelectVerse };
  });
  const selectLocalVerse = useCallback((chapter: number, verse: number) => {
    const current = selectionContextRef.current;
    const container = containerRef.current;
    const target = container?.querySelector<HTMLElement>(`[data-find-cell^="${chapter}-${verse}-"]`);
    const viewport = container && target
      ? { scrollTop: container.scrollTop, verseTop: target.getBoundingClientRect().top - container.getBoundingClientRect().top }
      : undefined;
    current.onSelectVerse(chapter, verse, viewport, () => {
      if (chapter !== current.activeChapter || verse !== current.activeVerse) {
        localSelectionRef.current = `${chapter}:${verse}`;
        setScrollPending(false);
      }
    });
  }, []);
  // Set on any deliberate scroll-to-active request (navigation or the
  // toolbar button). Held until the active chapter is loaded and centered —
  // see the scroll effect below.
  const [scrollPending, setScrollPending] = useState(false);

  // The observer below is created once (its effect is keyed on the stable
  // chapterObserver), so its callback reads onLoadChapter through this ref.
  // onLoadChapter is useBook's loadChapter, which changes only with the book
  // or `enabled`; the ref keeps the observer from calling a stale one after
  // that. Written in a layout effect, not during render, so a render React
  // throws away (StrictMode's dev replay) never leaves it holding an
  // uncommitted value. Its reader is the IntersectionObserver callback, which
  // the browser runs asynchronously, after any commit.
  const onLoadChapterRef = useRef(onLoadChapter);
  useLayoutEffect(() => {
    onLoadChapterRef.current = onLoadChapter;
  });
  const observerRef = useRef<IntersectionObserver | null>(null);
  const sentinelTargetsRef = useRef(new Map<Element, number>());
  const chapterObserver = useMemo<ChapterObserver>(() => ({
    observe: (el, chapter) => {
      sentinelTargetsRef.current.set(el, chapter);
      observerRef.current?.observe(el);
    },
    unobserve: (el) => {
      sentinelTargetsRef.current.delete(el);
      observerRef.current?.unobserve(el);
    },
  }), []);
  useEffect(() => {
    const targets = sentinelTargetsRef.current;
    const obs = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          const ch = targets.get(e.target);
          if (ch === undefined) continue;
          chapterObserver.unobserve(e.target);
          onLoadChapterRef.current(ch);
        }
      },
      { root: containerRef.current, rootMargin: "800px 0px" },
    );
    observerRef.current = obs;
    for (const el of targets.keys()) obs.observe(el);
    return () => {
      obs.disconnect();
      observerRef.current = null;
    };
  }, [chapterObserver]);

  // Shell and ScriptureColumn pass these as fresh arrows every render, which
  // would re-render every memoized cell. Cells only call them from event
  // handlers, so route each through a ref to its latest value and hand the
  // cells one stable function apiece (#890). Presence still passes through:
  // an omitted optional callback stays undefined below.
  //
  // Written during render (#1117). Since every reader is an input or click
  // handler, a write in a no-deps useLayoutEffect would hand them the same
  // value; it was left here because these are the keystroke save callbacks
  // and the move buys nothing on this tree: no startTransition /
  // useDeferredValue is in use, so a render React throws away (StrictMode's
  // dev replay, the one retry after a render error) has the same props.
  // Revisit if concurrent rendering arrives (e.g. a React 19 upgrade).
  const latestCallbacksRef = useRef({
    onEditVerse, onSaveColumn, onOpenAligner, onEditSection, onMergeBridge, onSplitBridge, onOpenVerseComments, textCheck,
  });
  latestCallbacksRef.current = {
    onEditVerse, onSaveColumn, onOpenAligner, onEditSection, onMergeBridge, onSplitBridge, onOpenVerseComments, textCheck,
  };
  const stableCallbacks = useMemo(() => {
    const cur = () => latestCallbacksRef.current;
    return {
      editVerse: (ch: number, v: number, bv: string, plain: string, base: VerseDto) =>
        cur().onEditVerse(ch, v, bv, plain, base),
      saveVerse: (bv: string, ch: number, v: number, plain: string, base: VerseDto) =>
        cur().onSaveColumn(bv, [{ chapter: ch, verse: v, plain, base }]),
      openAligner: (ch: number, v: number, bv: string) => cur().onOpenAligner(ch, v, bv),
      editSection: (
        ch: number,
        v: number,
        bv: string,
        change: VerseBandEdit,
        base: VerseDto,
      ) => cur().onEditSection?.(ch, v, bv, change, base),
      mergeBridge: (ch: number, v: number, bv: string) => cur().onMergeBridge?.(ch, v, bv),
      splitBridge: (ch: number, v: number, bv: string) => cur().onSplitBridge?.(ch, v, bv),
      openVerseComments: (anchorEl: HTMLElement, v: number) => cur().onOpenVerseComments?.(anchorEl, v),
      toggleText: (v: number) => cur().textCheck?.onToggle(v),
    };
  }, []);

  // Scroll the active verse into view — on navigation (activeChapter /
  // activeVerse) and on the toolbar "go to active" click (scrollNonce).
  // Book mode lazy-loads chapters, so the active chapter's row may not be
  // mounted yet; a bare scrollIntoView would no-op against a null ref. Mark
  // the request pending and let the effect below load + center it.
  useLayoutEffect(() => {
    const firstLayout = firstLayoutRef.current;
    firstLayoutRef.current = false;
    const explicitScroll = previousScrollNonce.current !== scrollNonce;
    previousScrollNonce.current = scrollNonce;
    const targetKey = `${activeChapter}:${activeVerse}`;
    if (restoredTargetRef.current === targetKey && !explicitScroll) return;
    restoredTargetRef.current = null;
    const localSelection = localSelectionRef.current === targetKey;
    localSelectionRef.current = null;
    const restore = viewportRestoreRef?.current;
    if (firstLayout && restore && viewportRestoreRef) {
      // One-shot: a later external navigation must not replay this position.
      viewportRestoreRef.current = null;
      if (!explicitScroll && restore.chapter === activeChapter && restore.verse === activeVerse && containerRef.current) {
        const container = containerRef.current;
        const oldAnchor = container.style.overflowAnchor;
        container.style.overflowAnchor = "none";
        // Verse spans populate their HTML in passive effects. Restoring an
        // absolute offset before that targets a different chapter in the short
        // empty layout, then native anchoring follows that wrong chapter.
        requestAnimationFrame(() => {
          container.style.overflowAnchor = oldAnchor;
          if (!container.isConnected || restoredTargetRef.current !== targetKey) return;
          const target = container.querySelector<HTMLElement>(`[data-find-cell^="${activeChapter}-${activeVerse}-"]`);
          container.scrollTop = target
            ? container.scrollTop + target.getBoundingClientRect().top - container.getBoundingClientRect().top - restore.verseTop
            : restore.scrollTop;
        });
        restoredTargetRef.current = targetKey;
        setScrollPending(false);
        return;
      }
    }
    if (restore?.chapter === activeChapter && !explicitScroll) {
      setScrollPending(false);
      return;
    }
    if (localSelection && !explicitScroll) {
      setScrollPending(false);
      return;
    }
    setScrollPending(true);
  }, [activeChapter, activeVerse, scrollNonce, viewportRestoreRef]);

  // Resolve a pending scroll-to-active. Eagerly load the active chapter plus
  // the two rows above it so the rows above the target render at full height.
  // Crucially, wait until nothing is still loading before scrolling: a chapter
  // that grows mid-scroll would shove the target down and we'd land short
  // (the "go to active does nothing / lands at the wrong chapter" bug). Once
  // in-flight loads settle, heights are stable and a single scroll lands true.
  useEffect(() => {
    if (!scrollPending) return;
    if (restoredTargetRef.current === `${activeChapter}:${activeVerse}` || viewportRestoreRef?.current?.chapter === activeChapter) return;
    for (const c of [activeChapter - 2, activeChapter - 1, activeChapter, activeChapter + 1]) {
      if (!chapterList.includes(c)) continue;
      const s = chapters.get(c);
      if (!s || s.kind === "unloaded") onLoadChapter(c);
    }
    const active = chapters.get(activeChapter);
    if (!active || active.kind === "unloaded" || active.kind === "loading") return;
    const anyLoading = [...chapters.values()].some((s) => s.kind === "loading");
    if (anyLoading) return; // re-runs when `chapters` next updates
    // Instant, not smooth: smooth scrollIntoView is silently dropped in this
    // lazy-loaded scroll container (the original "go to active" no-op). Since
    // we only scroll once heights have settled, the jump lands true.
    activeRowRef.current?.scrollIntoView({ behavior: "auto", block: "center" });
    setScrollPending(false);
  }, [scrollPending, chapters, activeChapter, activeVerse, chapterList, onLoadChapter, viewportRestoreRef]);

  // Scroll to find's active match without changing the actual active verse —
  // navigation between matches shouldn't blow away the user's editing focus.
  // Instant (not smooth) for the same reason as the scroll-to-active effect:
  // smooth scrollIntoView is silently dropped in this lazy-loaded container.
  useEffect(() => {
    if (!findActiveMatch || !containerRef.current) return;
    const sel = `[data-find-cell="${findActiveMatch.chapter}-${findActiveMatch.verse}-${findActiveMatch.bibleVersion}"]`;
    const el = containerRef.current.querySelector<HTMLElement>(sel);
    el?.scrollIntoView({ behavior: "auto", block: "center" });
  }, [findActiveMatch]);

  // Keep rowPxEstimate (see CHAPTER_HEAD_PX) at the active chapter's real
  // average row height, so a chapter loaded later takes about the space it
  // will need. Re-measures when the chapter resizes: a column toggled, the
  // window resized, a verse edited. The row count is read on every resize,
  // since a toggled column can change it.
  const activeReady = chapters.get(activeChapter)?.kind === "ready";
  useEffect(() => {
    const block = containerRef.current?.querySelector<HTMLElement>(`[data-chapter-block="${activeChapter}"]`);
    if (!block) return;
    const ro = new ResizeObserver(() => {
      const rows = Number(block.dataset.rows);
      if (!(rows > 0)) return;
      const rowPx = Math.round((block.offsetHeight - CHAPTER_HEAD_PX) / rows);
      if (rowPx > 0) rowPxEstimate = { book, px: rowPx };
    });
    ro.observe(block);
    return () => ro.disconnect();
  }, [book, activeChapter, activeReady]);

  // A window resize, zoom or reading-text-size change re-wraps the text, but
  // a skipped chapter keeps the height it had when last laid out and changes
  // size when next drawn, which in a browser without scroll anchoring
  // (Safari) moves the view. Once the scroll box's width and the reading
  // scale have held still for 300 ms, bump wrapEpoch: every loaded chapter is
  // laid out once more (ChapterBlock's layoutKey) while ColumnToggleAnchor
  // holds the top row in place (#1131). The scroll box reserves its scrollbar
  // gutter, so a scrollbar appearing after that re-layout does not change
  // the width and schedule another one.
  const { scale: readingScale } = useContext(FontScaleContext);
  const [wrapEpoch, setWrapEpoch] = useState(0);
  const wrapTimerRef = useRef(0);
  const scheduleRewrap = useCallback(() => {
    window.clearTimeout(wrapTimerRef.current);
    wrapTimerRef.current = window.setTimeout(() => setWrapEpoch((n) => n + 1), 300);
  }, []);
  useEffect(() => () => window.clearTimeout(wrapTimerRef.current), []);
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let width: number | null = null;
    const ro = new ResizeObserver((entries) => {
      const w = entries[entries.length - 1].contentRect.width;
      if (width === null) width = w;
      if (w === width) return;
      width = w;
      scheduleRewrap();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [scheduleRewrap]);
  const scaleRef = useRef(readingScale);
  useEffect(() => {
    if (scaleRef.current === readingScale) return;
    scaleRef.current = readingScale;
    scheduleRewrap();
  }, [readingScale, scheduleRewrap]);

  // Chapters always laid out in full, never skipped by content-visibility:
  // the active chapter with the two above it and the one below (the chapters
  // the scroll-to-active effect loads before its single scroll), and Find's
  // current match chapter with the one above it. Their real heights are then
  // known before any scroll lands, so the landing never depends on the
  // browser's scroll anchoring to absorb a chapter growing from its
  // placeholder (Safari has none).
  const isPinned = (ch: number) =>
    (ch >= activeChapter - 2 && ch <= activeChapter + 1) ||
    (findActiveMatch != null && (ch === findActiveMatch.chapter || ch === findActiveMatch.chapter - 1));

  const search = useMemo<SearchState | null>(() => {
    if (!findQuery) return null;
    const sourceQuery: SourceQueryKind = findQuery.regex
      ? { kind: "english" }
      : classifySourceQuery(findQuery.find, book, findQuery.strongs);
    try {
      const pattern = findQuery.regex
        ? findQuery.find
        : findQuery.find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(pattern, findQuery.caseSensitive ? "g" : "gi");
      return { re, sourceQuery };
    } catch {
      return { re: null, sourceQuery };
    }
  }, [findQuery, book]);

  // Shell rebuilds this array whenever chapter data changes (loading any
  // chapter), which re-rendered every ChapterBlock and VerseRow. Hand the
  // blocks one identity per distinct list (#890).
  const enabledVersionsKey = enabledVersions.join(",");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stableEnabledVersions = useMemo(() => enabledVersions, [enabledVersionsKey]);
  const cols = enabledVersions.length;
  // Only an RTL source column (UHB) reads the lexicon; without one shown, a
  // lexicon change has nothing to re-render.
  const cellLexiconMap = enabledVersions.some((v) => directionForVersion(v) === "rtl") ? lexiconMap : EMPTY_LEX;
  const gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;

  return (
    <Box sx={{ flex: 1, display: "flex", flexDirection: "column", overflow: "hidden" }}>
      <Stack
        direction="row"
        spacing={1}
        alignItems="center"
        sx={{
          px: 1.5,
          py: 0.5,
          bgcolor: "primary.50",
          borderBottom: "1px dashed",
          borderColor: "divider",
          flexShrink: 0,
        }}
      >
        <Typography variant="caption" sx={{ fontFamily: "monospace", color: "primary.main", fontWeight: 700 }}>
          {book} · book
        </Typography>
        <Box sx={{ flex: 1 }} />
        <Typography variant="caption" color="text.disabled">
          {chapterList.length} ch · loaded {countLoaded(chapters)}
        </Typography>
      </Stack>
      <Box
        sx={{
          display: "grid",
          gridTemplateColumns,
          gap: 1,
          px: 1.5,
          py: 0.5,
          borderBottom: "1px solid",
          borderColor: "divider",
          bgcolor: "primary.50",
          flexShrink: 0,
        }}
      >
        {enabledVersions.map((v) => {
          const isReadOnly = READ_ONLY.has(v) || locked;
          return (
            <Typography
              key={v}
              variant="caption"
              sx={{
                fontFamily: "monospace",
                color: isReadOnly ? "text.secondary" : "primary.main",
                fontWeight: 700,
                textTransform: "uppercase",
                letterSpacing: 0.5,
              }}
            >
              {v}{isReadOnly ? " (ro)" : ""}
            </Typography>
          );
        })}
      </Box>
      <ColumnToggleAnchor layoutKey={`${enabledVersionsKey}|${wrapEpoch}`} containerRef={containerRef} />
      <Box
        ref={containerRef}
        sx={(theme) => ({
          flex: 1,
          overflowY: "auto",
          // See wrapEpoch: a scrollbar coming or going must not change the width.
          scrollbarGutter: "stable",
          ...markHighlightSx(theme.palette.mode),
          ...bookTsDividerSx(),
          ...draftDirtyBorderSx(),
          // Each verse is its own grid cell led by an inline reference label.
          // When a verse's content opens with a paragraph / poetry block (its
          // own \p or one drifted from the previous verse), that block breaks
          // to the next line, so some verses' text starts beside the label and
          // others below it. Flatten a verse's FIRST block to inline so every
          // verse's text begins on the reference's line; internal breaks
          // (segments 2+) still lay out as blocks.
          "& .be-verse-span > div.be-para:first-of-type, & .be-verse-span > div.be-line:first-of-type, & .be-verse-span > div.be-q:first-of-type, & .be-verse-span > div.be-blank:first-of-type":
            { display: "inline", marginTop: 0, paddingLeft: 0 },
        })}
      >
        <Box sx={{ display: "grid", gridTemplateColumns, gap: 1, px: 1.5, py: 1 }}>
          {chapterList.map((ch) => {
            // Everything about the active verse, the active note, and the
            // Text-lane check belongs to the active chapter alone, so every
            // other block gets fixed placeholders and its memo holds (#890).
            // The Text-lane check is the active chapter's data (Shell's
            // laneIndex and toggleLane are both scoped to it), so offering it
            // on other chapters showed and wrote the wrong chapter's verse.
            const isActiveChapter = ch === activeChapter;
            return (
              <ChapterBlock
                // Keyed by book too, so a new book's chapters start with a
                // fresh placeholder rather than the last book's row height.
                key={`${book}-${ch}`}
                book={book}
                chapter={ch}
                state={chapters.get(ch) ?? UNLOADED_STATE}
                enabledVersions={stableEnabledVersions}
                cols={cols}
                wrapEpoch={wrapEpoch}
                pinned={isPinned(ch)}
                isActiveChapter={isActiveChapter}
                activeVerse={isActiveChapter ? activeVerse : -1}
                activeNoteQuote={isActiveChapter ? activeNoteQuote : null}
                activeNoteOccurrence={isActiveChapter ? activeNoteOccurrence : null}
                activeNoteQuotePartialGroups={isActiveChapter && activeNoteQuotePartialGroups}
                activeNoteCoveredVerses={isActiveChapter ? activeNoteCoveredVerses : undefined}
                activeNoteVerse={isActiveChapter ? activeNoteVerse : undefined}
                reorderHighlight={isActiveChapter ? reorderHighlight ?? null : null}
                activeSourceContent={isActiveChapter ? activeSourceContent : undefined}
                activeRowRef={activeRowRef}
                search={search}
                findActiveMatch={findActiveMatch?.chapter === ch ? findActiveMatch : null}
                lexiconMap={cellLexiconMap}
                chapterObserver={chapterObserver}
                onSelectVerse={selectLocalVerse}
                onEditVerse={stableCallbacks.editVerse}
                onSaveVerse={stableCallbacks.saveVerse}
                onOpenAligner={stableCallbacks.openAligner}
                onEditSection={onEditSection ? stableCallbacks.editSection : undefined}
                onMergeBridge={onMergeBridge ? stableCallbacks.mergeBridge : undefined}
                onSplitBridge={onSplitBridge ? stableCallbacks.splitBridge : undefined}
                verseCommentCounts={isActiveChapter ? verseCommentCounts : undefined}
                onOpenVerseComments={onOpenVerseComments ? stableCallbacks.openVerseComments : undefined}
                locked={locked}
                textCheck={isActiveChapter ? textCheck : undefined}
                onToggleText={stableCallbacks.toggleText}
              />
            );
          })}
        </Box>
      </Box>
    </Box>
  );
}

// Keeps the verse row at the top of the view in place across a version-column
// toggle (#1120) or a settled width or text-size change (BookView's wrapEpoch,
// #1131);
// `layoutKey` changes with either. Both re-lay out every loaded chapter
// (ChapterBlock's layoutKey), so all the chapters above the view change
// height at once; browsers with scroll anchoring absorb that, Safari does
// not, and the view jumped by the whole change above it (12,900 px on ZEC
// for a toggle). A class component
// because getSnapshotBeforeUpdate is the one place React runs code before a
// commit changes the DOM, which is when the old position must be read.
// Corrected in the commit and again on each of the next two frames (the new
// column's cells fill in their text after the commit, and ChapterBlock keeps
// chapters laid out for two frames), unless something else scrolled.
interface ToggleAnchorSnapshot {
  selector: string;
  offset: number;
}
class ColumnToggleAnchor extends Component<{
  layoutKey: string;
  containerRef: React.MutableRefObject<HTMLDivElement | null>;
}> {
  private frame = 0;
  getSnapshotBeforeUpdate(prev: { layoutKey: string }): ToggleAnchorSnapshot | null {
    const container = this.props.containerRef.current;
    if (prev.layoutKey === this.props.layoutKey || !container) return null;
    const top = container.getBoundingClientRect().top;
    // Chapter boxes first: reading a cell inside a skipped chapter would make
    // the browser lay that chapter out.
    for (const block of container.querySelectorAll<HTMLElement>("[data-chapter-block]")) {
      const blockRect = block.getBoundingClientRect();
      if (blockRect.bottom <= top) continue;
      for (const cell of block.querySelectorAll<HTMLElement>("[data-find-cell]")) {
        const r = cell.getBoundingClientRect();
        if (r.bottom <= top) continue;
        // Any column of that verse row: the toggled column may be this one.
        const [ch, v] = (cell.dataset.findCell ?? "").split("-");
        return { selector: `[data-find-cell^="${ch}-${v}-"]`, offset: r.top - top };
      }
      return { selector: `[data-chapter-block="${block.dataset.chapterBlock}"]`, offset: blockRect.top - top };
    }
    return null;
  }
  componentDidUpdate(_prev: unknown, _state: unknown, snapshot: ToggleAnchorSnapshot | null) {
    if (!snapshot) return;
    // scrollTop as this anchor last left it. A later correction runs only if
    // it still holds: anything else that scrolled in between (the reader, a
    // go-to-verse or Find jump, scroll-to-active once a chapter loads) wins.
    let written: number | null = null;
    const restore = (framesLeft: number) => {
      const container = this.props.containerRef.current;
      const el = container?.querySelector<HTMLElement>(snapshot.selector);
      if (!container || !el) return;
      if (written !== null && container.scrollTop !== written) return;
      container.scrollTop += el.getBoundingClientRect().top - container.getBoundingClientRect().top - snapshot.offset;
      written = container.scrollTop;
      if (framesLeft > 0) this.frame = requestAnimationFrame(() => restore(framesLeft - 1));
    };
    cancelAnimationFrame(this.frame);
    restore(2);
  }
  componentWillUnmount() {
    cancelAnimationFrame(this.frame);
  }
  render() {
    return null;
  }
}

function countLoaded(chapters: Map<number, ChapterState>): number {
  let n = 0;
  for (const s of chapters.values()) if (s.kind === "ready") n++;
  return n;
}

// Memoized (with VerseRow / VerseCell below) so the per-keystroke BookView
// re-render — every draft write rebuilds draftsByVersion — skips the chapter
// subtrees, whose props are all referentially stable during typing. Callback
// props are passed through raw (no per-chapter/per-verse lambdas) so the
// default shallow compare holds.
const ChapterBlock = memo(function ChapterBlock({
  book,
  chapter,
  state,
  enabledVersions,
  cols,
  wrapEpoch,
  pinned,
  isActiveChapter,
  activeVerse,
  activeNoteQuote,
  activeNoteOccurrence,
  activeNoteQuotePartialGroups = false,
  activeNoteCoveredVerses,
  activeNoteVerse,
  reorderHighlight,
  activeSourceContent,
  activeRowRef,
  search,
  findActiveMatch,
  lexiconMap,
  chapterObserver,
  onSelectVerse,
  onEditVerse,
  onSaveVerse,
  onOpenAligner,
  onEditSection,
  onMergeBridge,
  onSplitBridge,
  verseCommentCounts,
  onOpenVerseComments,
  locked,
  textCheck,
  onToggleText,
}: {
  book: string;
  chapter: number;
  state: ChapterState;
  enabledVersions: string[];
  cols: number;
  // Bumped once the scroll box's width or the reading scale settles after a
  // change (see BookView).
  wrapEpoch: number;
  // Never skipped by content-visibility (see BookView's isPinned).
  pinned: boolean;
  isActiveChapter: boolean;
  // -1 on every chapter but the active one.
  activeVerse: number;
  activeNoteQuote: string | null;
  activeNoteOccurrence: number | null;
  activeNoteQuotePartialGroups?: boolean;
  activeNoteCoveredVerses?: readonly number[];
  // The active note's own verse; its occurrence counts there (#957).
  activeNoteVerse?: number | null;
  reorderHighlight: ReorderHighlight | null;
  activeSourceContent?: unknown;
  activeRowRef: React.MutableRefObject<HTMLDivElement | null>;
  search: SearchState | null;
  findActiveMatch: FindMatch | null;
  lexiconMap: Map<string, LexiconEntry | null>;
  chapterObserver: ChapterObserver;
  onSelectVerse: (chapter: number, verse: number) => void;
  onEditVerse: (chapter: number, verse: number, bibleVersion: string, plain: string, base: VerseDto) => void;
  onSaveVerse: (bv: string, chapter: number, verse: number, plain: string, base: VerseDto) => void;
  onOpenAligner: (chapter: number, verse: number, bibleVersion: string) => void;
  onEditSection?: (
    chapter: number,
    verse: number,
    bibleVersion: string,
    change: VerseBandEdit,
    base: VerseDto,
  ) => void;
  onMergeBridge?: (chapter: number, verse: number, bibleVersion: string) => void;
  onSplitBridge?: (chapter: number, verse: number, bibleVersion: string) => void;
  verseCommentCounts?: (verse: number) => CommentCounts;
  onOpenVerseComments?: (anchorEl: HTMLElement, verse: number) => void;
  locked: boolean;
  // Active chapter only. Resolved to per-verse primitives below so a check
  // toggle re-renders just the toggled row.
  textCheck?: TextLaneCheck;
  onToggleText: (verse: number) => void;
}) {
  // Sentinel registered with BookView's shared observer — fires loadChapter
  // when the chapter comes within 800px of the scroll container's visible area.
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const isUnloaded = state.kind === "unloaded";
  useEffect(() => {
    if (!isUnloaded) return;
    const el = sentinelRef.current;
    if (!el) return;
    chapterObserver.observe(el, chapter);
    return () => chapterObserver.unobserve(el);
  }, [isUnloaded, chapter, chapterObserver]);

  // Verse-number list pulled from the ready payload — unconditional so the
  // hook count stays stable across loading/error/ready transitions.
  const readyData = state.kind === "ready" ? state.data : null;
  const verseNums = useMemo(() => {
    if (!readyData) return [] as number[];
    const set = new Set<number>();
    for (const v of enabledVersions) {
      // T4T is a read-only overlay: it must not add rows (its headings parse
      // as verse 0, and its versification can differ from ULT's).
      if (v === "T4T") continue;
      const m = readyData.verses[v];
      if (!m) continue;
      for (const k of Object.keys(m)) set.add(parseInt(k, 10));
    }
    return [...set].sort((a, b) => a - b);
  }, [readyData, enabledVersions]);
  // This chapter's placeholder row height, copied when it first loads (see
  // CHAPTER_HEAD_PX for why it must not change afterwards).
  const placeholderRowPx = useRef<number | null>(null);
  if (readyData && placeholderRowPx.current === null) placeholderRowPx.current = rowPxFor(book);
  // Laid out in full when the chapter loads and whenever something that can
  // change its height changes (its columns, rows or text; see
  // chapterHeightKey), until the browser has recorded its real height as
  // `auto`'s remembered size; only then may it be skipped (#1120). Otherwise
  // a chapter the pre-loader fetched but never showed sat at the estimate,
  // and one skipped across a column toggle kept its pre-toggle height; either
  // changed size when next laid out, which moves the view in a browser
  // without scroll anchoring. A data change that cannot change the height (an
  // outbox result that only bumps a verse's version) keeps the key, so an
  // off-screen chapter is not laid out for it (#1131). A settled width or
  // text-size change (wrapEpoch) re-wraps the text, so it lays the chapter
  // out again too.
  // One object per change, so a column toggled off and back on within the
  // two frames is measured again. Verse text fills in during the cells'
  // passive effects, which run before this one; the size is recorded after
  // the next frame's layout, so wait two frames.
  const heightKey = useMemo(
    () => (readyData ? chapterHeightKey(readyData.verses, enabledVersions, verseNums) : ""),
    [readyData, enabledVersions, verseNums],
  );
  const layoutKey = useMemo(() => ({ key: heightKey, wrapEpoch }), [heightKey, wrapEpoch]);
  const isReady = readyData !== null;
  const [measuredKey, setMeasuredKey] = useState<{ key: string; wrapEpoch: number } | null>(null);
  useEffect(() => {
    if (!isReady) return;
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => setMeasuredKey(layoutKey));
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [isReady, layoutKey]);
  const measured = measuredKey === layoutKey;
  // One CommentCounts object per comments change, not per render: Shell's
  // verseCommentCounts builds a fresh object on every call, which would
  // re-render the active row on any render of this block.
  const activeCommentCounts = useMemo(
    () => (activeVerse >= 0 ? verseCommentCounts?.(activeVerse) : undefined),
    [verseCommentCounts, activeVerse],
  );

  if (state.kind === "unloaded" || state.kind === "loading") {
    return (
      <Box
        ref={sentinelRef}
        sx={{
          gridColumn: `1 / span ${cols}`,
          py: 4,
          textAlign: "center",
          color: "text.disabled",
          borderTop: "1px dashed",
          borderBottom: "1px dashed",
          borderColor: "divider",
          my: 1,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          gap: 1,
        }}
      >
        {state.kind === "loading" ? <CircularProgress size={14} /> : null}
        <Typography variant="caption" sx={{ fontFamily: "monospace" }}>
          chapter {chapter} {state.kind === "loading" ? "loading…" : "(scroll to load)"}
        </Typography>
      </Box>
    );
  }
  if (state.kind === "error") {
    return (
      <Box
        sx={{
          gridColumn: `1 / span ${cols}`,
          py: 1,
          px: 2,
          bgcolor: "error.50",
          color: "error.dark",
          borderRadius: 0.5,
          my: 1,
        }}
      >
        <Typography variant="caption">chapter {chapter} failed to load: {state.error}</Typography>
      </Box>
    );
  }

  const data = state.data;

  // content-visibility: auto lets the browser skip layout and paint for a
  // chapter scrolled far out of view without unmounting it, so an unsaved
  // edit and the `[data-find-cell]` lookups survive (#909 step 1). The
  // wrapper repeats the outer grid's column template and gap, so its rows
  // line up with the header row and the other chapters.
  return (
    <Box
      data-chapter-block={chapter}
      data-rows={verseNums.length}
      sx={{
        gridColumn: `1 / span ${cols}`,
        display: "grid",
        gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
        gap: 1,
        contentVisibility: pinned || !measured ? "visible" : "auto",
        // Set on pinned chapters too: the browser records the real height of
        // a laid-out chapter as `auto`'s remembered size, so one that unpins
        // off screen keeps its height instead of dropping to the estimate.
        containIntrinsicHeight: `auto ${CHAPTER_HEAD_PX + verseNums.length * (placeholderRowPx.current ?? rowPxFor(book))}px`,
      }}
    >
      <Box
        sx={{
          gridColumn: `1 / span ${cols}`,
          mt: 2,
          mb: 0.5,
          py: 0.75,
          px: 1.5,
          bgcolor: "primary.50",
          borderRadius: 0.5,
          borderBottom: "1px solid",
          borderColor: "primary.main",
          display: "flex",
          alignItems: "center",
        }}
      >
        <Typography
          variant="subtitle2"
          sx={{ fontFamily: "monospace", color: "primary.main", fontWeight: 700, letterSpacing: 0.5, flex: 1 }}
        >
          {book} {chapter === 0 ? "front" : `chapter ${chapter}`}
        </Typography>
        {chapter !== 0 && (
          <CopyChapterButton
            book={book}
            chapter={chapter}
            blocks={() => {
              const blocks: ChapterCopyBlock[] = [];
              for (const v of enabledVersions) {
                const byVerse = data.verses[v];
                if (byVerse) blocks.push({ version: v, verses: Object.values(byVerse) });
              }
              return blocks;
            }}
          />
        )}
      </Box>
      {verseNums.map((v) => {
        const isActive = isActiveChapter && v === activeVerse;
        // The UST bridge buttons sit on the bridge's start row (v). Keep them
        // available for ANY active verse inside the bridge span — matching
        // columns mode (DocColumn is range-aware) — not only when the start
        // verse itself is active. Cheap per-row bool: it flips for the same rows
        // `isActive` does, so the memo below stays tight.
        const ustDto = data.verses["UST"]?.[v];
        const bridgeActive =
          isActiveChapter && ustDto?.verse_end != null && ustDto.verse_end > v
            ? activeVerse >= v && activeVerse <= ustDto.verse_end
            : isActive;
        const coverHighlight =
          isActiveChapter &&
          !!activeNoteQuotePartialGroups &&
          !!activeNoteCoveredVerses?.includes(v);
        // A ULT/UST bridge lives on its start row (v). When the active verse is
        // a LATER verse of that bridge, this row still carries the note's
        // English, so hand it the note for its bridged cells only (#968).
        const spansActive = (dto: VerseDto | undefined) =>
          dto?.verse_end != null && activeVerse > v && activeVerse <= dto.verse_end;
        const bridgeNoteVerse =
          isActiveChapter &&
          !isActive &&
          !coverHighlight &&
          (spansActive(data.verses["ULT"]?.[v]) || spansActive(ustDto))
            ? activeVerse
            : null;
        const noteRow = isActive || coverHighlight || bridgeNoteVerse != null;
        return (
          <VerseRow
            key={`${chapter}-${v}`}
            book={book}
            chapter={chapter}
            verseNum={v}
            enabledVersions={enabledVersions}
            versesByVersion={data.verses}
            isActive={isActive}
            bridgeActive={bridgeActive}
            activeNoteQuote={noteRow ? activeNoteQuote : null}
            activeNoteOccurrence={noteRow ? activeNoteOccurrence : null}
            activeNoteQuotePartialGroups={coverHighlight}
            activeNoteVerse={noteRow ? activeNoteVerse ?? null : null}
            bridgeNoteVerse={bridgeNoteVerse}
            reorderHighlight={isActive ? reorderHighlight : null}
            activeSourceContent={isActive ? activeSourceContent : undefined}
            rowRef={isActive ? activeRowRef : null}
            search={search}
            findActiveMatch={findActiveMatch?.verse === v ? findActiveMatch : null}
            lexiconMap={lexiconMap}
            twl={data.twl}
            onSelectVerse={onSelectVerse}
            onEditVerse={onEditVerse}
            onSaveVerse={onSaveVerse}
            onOpenAligner={onOpenAligner}
            onEditSection={onEditSection}
            onMergeBridge={onMergeBridge}
            onSplitBridge={onSplitBridge}
            commentCounts={isActive ? activeCommentCounts : undefined}
            onOpenVerseComments={onOpenVerseComments}
            locked={locked}
            textShade={textCheck ? textCheck.shade(v) : "open"}
            textCheckTitle={textCheck?.canCheck ? `Text — ${textCheck.attribution(v)}` : null}
            onToggleText={onToggleText}
          />
        );
      })}
    </Box>
  );
});

// Raw top-level handlers (chapter / verse / bibleVersion supplied at call
// time from this row's own props) keep the memo's shallow compare honest.
const VerseRow = memo(function VerseRow({
  book,
  chapter,
  verseNum,
  enabledVersions,
  versesByVersion,
  isActive,
  bridgeActive,
  activeNoteQuote,
  activeNoteOccurrence,
  activeNoteQuotePartialGroups = false,
  activeNoteVerse,
  bridgeNoteVerse = null,
  reorderHighlight,
  activeSourceContent,
  rowRef,
  search,
  findActiveMatch,
  lexiconMap,
  twl,
  onSelectVerse,
  onEditVerse,
  onSaveVerse,
  onOpenAligner,
  onEditSection,
  onMergeBridge,
  onSplitBridge,
  commentCounts,
  onOpenVerseComments,
  locked,
  textShade,
  textCheckTitle,
  onToggleText,
}: {
  book: string;
  chapter: number;
  verseNum: number;
  enabledVersions: string[];
  versesByVersion: Record<string, Record<number, VerseDto>>;
  isActive: boolean;
  // Range-aware active for the UST bridge buttons (true when the active verse
  // is anywhere inside this row's bridge span); `isActive` for a non-bridge row.
  bridgeActive: boolean;
  activeNoteQuote: string | null;
  activeNoteOccurrence: number | null;
  activeNoteQuotePartialGroups?: boolean;
  // The active note's own verse; its occurrence counts within that verse.
  activeNoteVerse?: number | null;
  // Set on a bridge's start row when the active verse is a later verse of a
  // ULT/UST bridge here: only cells whose row spans that verse paint the note.
  bridgeNoteVerse?: number | null;
  reorderHighlight: ReorderHighlight | null;
  activeSourceContent?: unknown;
  rowRef: React.MutableRefObject<HTMLDivElement | null> | null;
  search: SearchState | null;
  findActiveMatch: FindMatch | null;
  lexiconMap: Map<string, LexiconEntry | null>;
  twl: TwlRow[];
  onSelectVerse: (chapter: number, verse: number) => void;
  onEditVerse: (chapter: number, verse: number, bibleVersion: string, plain: string, base: VerseDto) => void;
  onSaveVerse: (bv: string, chapter: number, verse: number, plain: string, base: VerseDto) => void;
  onOpenAligner: (chapter: number, verse: number, bibleVersion: string) => void;
  onEditSection?: (
    chapter: number,
    verse: number,
    bibleVersion: string,
    change: VerseBandEdit,
    base: VerseDto,
  ) => void;
  onMergeBridge?: (chapter: number, verse: number, bibleVersion: string) => void;
  onSplitBridge?: (chapter: number, verse: number, bibleVersion: string) => void;
  // Active verse only (undefined elsewhere).
  commentCounts?: CommentCounts;
  onOpenVerseComments?: (anchorEl: HTMLElement, verse: number) => void;
  locked: boolean;
  // Text-lane check, resolved per verse by ChapterBlock. A null title means
  // no check control (not the active chapter, or the viewer can't check).
  textShade: LaneShade;
  textCheckTitle: string | null;
  onToggleText: (verse: number) => void;
}) {
  // Render is intentionally a row of N independent cells driven by the same
  // grid container above — placement is via CSS grid auto-flow.
  // Verse-level comment badge lives on a single column: ULT, or the leftmost
  // enabled version when ULT is hidden — so it doesn't repeat across columns.
  const commentColumn = enabledVersions.includes("ULT") ? "ULT" : enabledVersions[0];
  // The source (UHB or UGNT) that actually has this verse — a bridged target
  // row joins it across its span (#957).
  const sourceByVerse = versesByVersion["UHB"] ?? versesByVersion["UGNT"];
  return (
    <Fragment>
      {enabledVersions.map((bv, colIdx) => {
        const dto = versesByVersion[bv]?.[verseNum];
        // Walk back through prior verseNum slots in the same column to
        // find the actual predecessor row (multi-verse ranges share a
        // single row, so [v-1] might still point at the same dto).
        let prevDto: VerseDto | undefined;
        for (let pv = verseNum - 1; pv >= 0; pv--) {
          const candidate = versesByVersion[bv]?.[pv];
          if (!candidate) continue;
          if ((candidate.verse_end ?? candidate.verse) < verseNum) {
            prevDto = candidate;
            break;
          }
        }
        // Only meaningful for the UST column (where the bridge buttons show).
        // versesByVersion is verse_start-keyed, so a truthy lookup at the next
        // start means a following verse/bridge row actually exists to merge into.
        const hasNextVerse =
          bv === "UST" && dto
            ? !!versesByVersion["UST"]?.[(dto.verse_end ?? dto.verse) + 1]
            : false;
        return (
          <Box
            key={bv}
            ref={colIdx === 0 ? rowRef : null}
            data-find-cell={`${chapter}-${verseNum}-${bv}`}
            onClick={() => onSelectVerse(chapter, verseNum)}
            sx={{
              p: 0.5,
              borderRadius: 0.5,
              cursor: "pointer",
              bgcolor: isActive ? "primary.50" : "transparent",
              boxShadow: isActive && colIdx === 0 ? "inset 2px 0 0 0 #31ADE3" : "none",
            }}
          >
            <VerseCell
              book={book}
              chapter={chapter}
              verseNum={verseNum}
              bibleVersion={bv}
              dto={dto}
              prevDto={prevDto}
              sourceContent={dto ? sourceForTargetRow(sourceByVerse, dto)?.content : sourceByVerse?.[verseNum]?.content}
              sourceByVerse={sourceByVerse}
              isActive={isActive}
              bridgeActive={bridgeActive}
              bridgeNotePaint={
                bridgeNoteVerse != null &&
                bv !== "UHB" &&
                bv !== "UGNT" &&
                bv !== "T4T" &&
                dto?.verse_end != null &&
                dto.verse_end >= bridgeNoteVerse
              }
              activeNoteQuote={activeNoteQuote}
              activeNoteOccurrence={activeNoteOccurrence}
              activeNoteQuotePartialGroups={activeNoteQuotePartialGroups}
              activeNoteVerse={activeNoteVerse}
              reorderHighlight={reorderHighlight}
              activeSourceContent={activeSourceContent}
              search={bv === "T4T" ? null : search}
              findActiveMatch={findActiveMatch?.bibleVersion === bv ? findActiveMatch : null}
              lexiconMap={directionForVersion(bv) === "rtl" ? lexiconMap : EMPTY_LEX}
              twl={twl}
              onOpenAligner={onOpenAligner}
              onEditVerse={onEditVerse}
              onSaveVerse={onSaveVerse}
              onEditSection={onEditSection}
              onMergeBridge={onMergeBridge}
              onSplitBridge={onSplitBridge}
              hasNextVerse={hasNextVerse}
              commentCounts={bv === commentColumn ? commentCounts : undefined}
              onOpenComments={bv === commentColumn ? onOpenVerseComments : undefined}
              locked={locked}
              textShade={textShade}
              textCheckTitle={textCheckTitle}
              onToggleText={onToggleText}
            />
          </Box>
        );
      })}
    </Fragment>
  );
});

const VerseCell = memo(function VerseCell({
  book,
  chapter,
  verseNum,
  bibleVersion,
  dto,
  prevDto,
  sourceContent,
  sourceByVerse,
  isActive,
  bridgeActive,
  bridgeNotePaint = false,
  activeNoteQuote,
  activeNoteOccurrence,
  activeNoteQuotePartialGroups = false,
  activeNoteVerse,
  reorderHighlight,
  activeSourceContent,
  search,
  findActiveMatch,
  lexiconMap,
  twl,
  onOpenAligner,
  onEditVerse,
  onSaveVerse,
  onEditSection,
  onMergeBridge,
  onSplitBridge,
  hasNextVerse,
  commentCounts,
  onOpenComments,
  locked,
  textShade,
  textCheckTitle,
  onToggleText,
}: {
  book: string;
  chapter: number;
  verseNum: number;
  bibleVersion: string;
  dto: VerseDto | undefined;
  // The verse row immediately preceding this one in the same column.
  // Its trailing markers (`\q1`, `\p`) drift down to lead this verse
  // visually, matching USFM convention. Storage stays untouched.
  prevDto: VerseDto | undefined;
  // The matching UHB/UGNT verse content_json so the align button flags a
  // broken link when a source word lacks a target. Absent on source columns.
  sourceContent?: unknown;
  // The per-verse source map sourceContent came from; a bridged row's
  // highlights match from the note's own verse (rowHighlightsFor, #957).
  sourceByVerse?: Record<number, VerseDto>;
  isActive: boolean;
  // Range-aware active for the bridge buttons (see VerseRow) — the active verse
  // is inside this bridge's span, not necessarily its start row.
  bridgeActive: boolean;
  // This bridged ULT/UST cell spans the active verse from its start row, so
  // it paints the active note though its row is not the active one (#968).
  bridgeNotePaint?: boolean;
  activeNoteQuote: string | null;
  activeNoteOccurrence: number | null;
  activeNoteQuotePartialGroups?: boolean;
  // The active note's own verse; its occurrence counts within that verse.
  activeNoteVerse?: number | null;
  reorderHighlight: ReorderHighlight | null;
  activeSourceContent?: unknown;
  search: SearchState | null;
  findActiveMatch: FindMatch | null;
  lexiconMap: Map<string, LexiconEntry | null>;
  twl: TwlRow[];
  onOpenAligner: (chapter: number, verse: number, bibleVersion: string) => void;
  onEditVerse: (chapter: number, verse: number, bibleVersion: string, plain: string, base: VerseDto) => void;
  onSaveVerse: (bv: string, chapter: number, verse: number, plain: string, base: VerseDto) => void;
  onEditSection?: (
    chapter: number,
    verse: number,
    bibleVersion: string,
    change: VerseBandEdit,
    base: VerseDto,
  ) => void;
  onMergeBridge?: (chapter: number, verse: number, bibleVersion: string) => void;
  onSplitBridge?: (chapter: number, verse: number, bibleVersion: string) => void;
  hasNextVerse?: boolean;
  // Verse-level internal comments. Passed only to the leftmost column's cell,
  // so the badge shows once per verse; rendered only when this cell is active.
  commentCounts?: CommentCounts;
  onOpenComments?: (anchorEl: HTMLElement, verse: number) => void;
  locked: boolean;
  // Text-lane check, resolved per verse by ChapterBlock. A null title means
  // no check control (not the active chapter, or the viewer can't check).
  textShade: LaneShade;
  textCheckTitle: string | null;
  onToggleText: (verse: number) => void;
}) {
  const readOnly = READ_ONLY.has(bibleVersion) || locked;
  const rtl = directionForVersion(bibleVersion) === "rtl";
  const isSource = bibleVersion === "UHB" || bibleVersion === "UGNT";
  // The active match is at most one cell; this is non-null only on that cell.
  const activeRange = useMemo<{ start: number; end: number } | null>(() => {
    if (!findActiveMatch) return null;
    if (findActiveMatch.chapter !== chapter) return null;
    if (findActiveMatch.verse !== verseNum) return null;
    if (findActiveMatch.bibleVersion !== bibleVersion) return null;
    return { start: findActiveMatch.startIndex, end: findActiveMatch.endIndex };
  }, [findActiveMatch, chapter, verseNum, bibleVersion]);
  const elRef = useRef<HTMLSpanElement | null>(null);
  const lastTextRef = useRef(dto?.plain_text ?? "");
  const lastSetRef = useRef<string | null>(null);
  // Synchronous mirror of "this cell has unsaved typing." `hasDraft` is React
  // state set asynchronously from the draft subscription, so there's a window
  // right after a keystroke where it's still false. The DOM-reset effect below
  // guards on it; a parent re-render in that window (e.g. a WebSocket verse
  // update giving this verse a new prop) would otherwise re-apply the server
  // render and wipe the in-progress edit. Set true synchronously on input.
  const dirtyRef = useRef(false);
  const draftKey = useMemo(
    () => verseKey(book, chapter, verseNum, bibleVersion),
    [book, chapter, verseNum, bibleVersion],
  );
  const [hasDraft, setHasDraft] = useState(false);
  const hydratedFromDraftRef = useRef(false);
  useEffect(() => {
    if (readOnly) {
      setHasDraft(false);
      return;
    }
    return drafts.subscribeKey(draftKey, (rec, remote) => {
      // #806: another tab's typing on this verse must not reach a mounted
      // cell that has no local edits — no hydrate, no dirty flag. The cell
      // shows the draft only when it next mounts (reopen / reload). A
      // notification that lands before the mount callback's first read
      // settles is shown at mount, the same as a reload a moment later.
      // setHasDraft(false) resyncs a cell whose own clear (undo) lost the
      // race to that notification, so it does not stay marked dirty.
      if (remote && !dirtyRef.current) {
        setHasDraft(false);
        return;
      }
      setHasDraft(!!rec);
      // Snapshot BEFORE the mirror below overwrites it: true means the user has
      // already typed into this cell, so any draft record arriving now is the
      // one their own keystrokes are creating. Hydrating from it would push a
      // possibly-stale snapshot (the store's getAll can resolve before the
      // latest put lands) back over the live text — dropping the newest
      // characters and collapsing the caret to the start of the cell. Latch
      // hydrated without touching the DOM instead.
      const typingHere = dirtyRef.current;
      // Keep the synchronous dirty mirror in lockstep with draft existence.
      dirtyRef.current = !!rec;
      if (typingHere && rec) hydratedFromDraftRef.current = true;
      // Hydrate from a PRE-EXISTING draft exactly once — the ref only
      // latches after an actual hydrate (#533), so this can fire on any
      // callback, not just the first (mount-snapshot) one, if the draft
      // store's initial callback races the draft actually being present.
      // Once latched it never fires again — never from a draft the user is
      // creating by typing right now. Writing to the live element mid-input
      // resets the caret, and in Firefox `textContent` set here would
      // clobber the verse the user is editing. Restore-on-mount (reload /
      // chapter nav) is the only legitimate reason to push draft text into
      // the DOM.
      if (
        !hydratedFromDraftRef.current &&
        rec &&
        typeof (rec.payload as { plainText?: unknown }).plainText === "string" &&
        elRef.current
      ) {
        const plain = (rec.payload as { plainText: string }).plainText;
        if (elRef.current.textContent !== plain) {
          elRef.current.textContent = plain;
          lastSetRef.current = plain;
          lastTextRef.current = plain;
        }
        hydratedFromDraftRef.current = true;
      }
    });
  }, [draftKey, readOnly]);

  // Source-language matches for this cell. Only meaningful for UHB/UGNT in
  // non-english find modes. Drives both the offset painter (UGNT) and the
  // HebrewLine findHighlights set (UHB).
  const sourceHits = useMemo<SourceTokenMatch[] | null>(() => {
    if (!isSource || !search || search.sourceQuery.kind === "english") return null;
    const vo = (dto?.content as { verseObjects?: unknown[] } | null)?.verseObjects;
    if (!Array.isArray(vo)) return null;
    return matchSourceVerse(vo, search.sourceQuery);
  }, [isSource, search, dto?.content]);

  const findHighlights = useMemo<Set<HighlightKey> | null>(() => {
    if (!sourceHits || sourceHits.length === 0) return null;
    const set = new Set<HighlightKey>();
    for (const h of sourceHits) set.add(`${h.text}|${h.occurrence}`);
    return set;
  }, [sourceHits]);

  // For the UHB HebrewLine path: which token corresponds to the active
  // match (so it can paint with the stronger be-find-active style).
  const activeFindKey = useMemo<HighlightKey | null>(() => {
    if (!activeRange || !sourceHits) return null;
    const hit = sourceHits.find((h) => h.start === activeRange.start && h.end === activeRange.end);
    return hit ? `${hit.text}|${hit.occurrence}` : null;
  }, [activeRange, sourceHits]);

  // Find marks override note highlights while the overlay is open — fewer
  // visual layers, easier to scan results. Note highlights resume when the
  // overlay closes.
  const findHTML = useMemo(() => {
    if (!dto?.plain_text) return null;
    // Source-language query: ULT/UST cells stay clean; UGNT uses the offset
    // painter (UHB renders via HebrewLine, ignoring findHTML).
    if (search && search.sourceQuery.kind !== "english") {
      if (!isSource || !sourceHits || sourceHits.length === 0) return null;
      return renderFindMatchesByOffsets(dto.plain_text, sourceHits, activeRange);
    }
    // English / regex path — unchanged.
    if (!search?.re) return null;
    const html = renderFindMatchesHTML(dto.plain_text, search.re, activeRange);
    return html.includes("be-find") ? html : null;
  }, [search, sourceHits, dto?.plain_text, isSource, activeRange]);

  const highlights = useMemo<Set<HighlightKey> | null>(() => {
    if (findHTML || !dto?.content) return null;
    const aQuote = reorderHighlight?.movedQuote ?? activeNoteQuote;
    const aOcc = reorderHighlight?.movedQuote ? reorderHighlight.movedOccurrence : activeNoteOccurrence;
    if (!aQuote) return null;
    const paint = isActive || activeNoteQuotePartialGroups || bridgeNotePaint;
    if (!paint) return null;
    const partial = !reorderHighlight?.movedQuote && activeNoteQuotePartialGroups;
    const ol = sourceContent ?? activeSourceContent;
    const aVerse = reorderHighlight?.movedQuote ? reorderHighlight.movedVerse : activeNoteVerse;
    return rowHighlightsFor(bibleVersion, dto, aQuote, aOcc, sourceByVerse, aVerse, partial, ol);
  }, [
    findHTML,
    isActive,
    bridgeNotePaint,
    activeNoteQuote,
    activeNoteOccurrence,
    activeNoteQuotePartialGroups,
    activeNoteVerse,
    sourceByVerse,
    reorderHighlight,
    bibleVersion,
    dto,
    sourceContent,
    activeSourceContent,
  ]);

  // Reorder stoplight neighbour sets (green underline / red overline), active
  // verse only and only while a drag / recent arrow-move is live.
  const prevHighlights = useMemo<Set<HighlightKey> | null>(() => {
    if (findHTML || !isActive || !reorderHighlight?.prevQuote || !dto?.content) return null;
    return rowHighlightsFor(bibleVersion, dto, reorderHighlight.prevQuote, reorderHighlight.prevOccurrence, sourceByVerse, reorderHighlight.prevVerse, false, sourceContent ?? activeSourceContent);
  }, [findHTML, isActive, reorderHighlight, bibleVersion, dto, sourceByVerse, sourceContent, activeSourceContent]);
  const nextHighlights = useMemo<Set<HighlightKey> | null>(() => {
    if (findHTML || !isActive || !reorderHighlight?.nextQuote || !dto?.content) return null;
    return rowHighlightsFor(bibleVersion, dto, reorderHighlight.nextQuote, reorderHighlight.nextOccurrence, sourceByVerse, reorderHighlight.nextVerse, false, sourceContent ?? activeSourceContent);
  }, [findHTML, isActive, reorderHighlight, bibleVersion, dto, sourceByVerse, sourceContent, activeSourceContent]);
  const roles = useMemo(() => {
    if (!prevHighlights?.size && !nextHighlights?.size) return undefined;
    return { prev: prevHighlights, next: nextHighlights };
  }, [prevHighlights, nextHighlights]);

  const html = useMemo(() => {
    const verseObjects = (dto?.content as { verseObjects?: unknown[] } | null)?.verseObjects;
    // Active editable verse: surface paragraph / poetry markers as literal
    // "\p" / "\q1" chips so they can be seen and adjusted in place — same as
    // the rows view active line. Render the verse's OWN objects (not the
    // drifted-composed set) so the contentEditable's textContent matches
    // extractEditableText and the smartEditVerse save diff lines up. Only the
    // active verse gets chips; the rest of the book stays clean.
    //
    // This must win over `findHTML` even while Find is open: this cell stays
    // contentEditable throughout, and findHTML is built from marker-free
    // plain_text, so letting it win here would delete every `\q`/`\p` chip
    // from the DOM a keystroke's save capture reads (#642). Paint find
    // matches onto the chip render instead of substituting it.
    if (isActive && !readOnly && Array.isArray(verseObjects)) {
      const chipHtml = renderEditableHTML(verseObjects, highlights ?? new Set(), roles);
      if (search?.re && (!isSource || search.sourceQuery.kind === "english")) {
        return overlayFindMarks(chipHtml, search.re, activeRange);
      }
      return chipHtml;
    }
    if (findHTML && search?.sourceQuery.kind !== "english") return findHTML;
    if (!Array.isArray(verseObjects)) return findHTML;
    // Drift trailing `\q1`/`\p` etc. from the previous verse so the
    // visual break introduces this verse — usfm-js attaches markers
    // to the prior verse (per USFM convention `\q1 \v N+1`).
    const prevVo = (prevDto?.content as { verseObjects?: unknown[] } | null)?.verseObjects;
    const drifted = extractTrailingMarkers(prevVo);
    // Book mode ALSO pulls the previous verse's `\ts\*` chunk divider up to the
    // top of this cell. Stored at the end of verse N, it would otherwise draw at
    // the bottom of verse N's cell — and since ULT and UST verse N are different
    // lengths, the two dividers land at different heights and the line stops
    // running straight across the row. Drawing it at the top of the verse it
    // introduces puts it on one grid row in every column.
    //
    // Done unconditionally, INCLUDING when the previous verse is the active one.
    // The active verse's editable render still holds its own trailing divider — it
    // is part of that verse's editable text and has to stay there for the save diff
    // to line up — so bookTsDividerSx hides that copy with `display:none`, which
    // keeps it in `textContent` where the baseline comparison reads it. Suppressing
    // the drawn copy here instead was the first attempt, and it left the active
    // row's two dividers visibly out of line, which is the whole bug.
    const leadingDividers = extractTrailingDividers(prevVo);
    // Strip THIS verse's own trailing markers — they drift to the next verse,
    // so rendering them here too would double a text-bearing `\qa` acrostic.
    // Its trailing dividers go too: the next verse's cell draws them.
    const body = stripTrailingDividers(stripTrailingMarkers(verseObjects));
    const lead = [...leadingDividers, ...drifted];
    const composed = lead.length > 0 ? [...lead, ...body] : body;
    // Render unconditionally so paragraph / poetry markers turn into
    // visual breaks / indents in book view even without active highlights.
    const rendered = renderHighlightedHTML(composed, findHTML ? new Set() : (highlights ?? new Set()), findHTML ? undefined : roles);
    return search?.re && search.sourceQuery.kind === "english"
      ? overlayFindMarks(rendered, search.re, activeRange)
      : rendered;
  }, [findHTML, dto?.content, highlights, prevDto?.content, isActive, readOnly, roles, search, isSource, activeRange]);

  // Markers that drifted from the previous verse, for the lookback band. The
  // active-editable render above deliberately drops them from the verse body (its
  // textContent has to match extractEditableText for the save diff), so book mode
  // otherwise gave no sign that the previous verse's `\q1` leads this one.
  const driftedMarkers = useMemo(
    () =>
      driftedMarkerTags(
        extractTrailingMarkers(
          (prevDto?.content as { verseObjects?: unknown[] } | null)?.verseObjects,
        ),
      ),
    [prevDto?.content],
  );

  // splitSectionHeaders walks the whole verseObjects tree — memoize on the
  // content reference so re-renders without a content change skip the walk.
  const sections = useMemo<SectionHeader[]>(() => {
    const verseObjects = (dto?.content as { verseObjects?: unknown[] } | null)?.verseObjects;
    return Array.isArray(verseObjects) ? splitSectionHeaders(verseObjects).sections : [];
  }, [dto?.content]);

  useEffect(() => {
    if (!elRef.current) return;
    // Never reset the DOM while a draft is in flight — the user's typing is
    // the source of truth between mount/save. dirtyRef is the synchronous
    // guard; hasDraft (async state) can still be false in the window right
    // after a keystroke, so a WebSocket-driven prop change could slip through.
    if (hasDraft || dirtyRef.current) return;
    const text = dto?.plain_text ?? "";
    const dom = elRef.current.textContent;
    // An empty-string render (empty verseObjects tree, or a tree of only
    // unrecognized/marker nodes) is not paintable content — fall through to
    // the plain-text baseline rather than blanking the pane. #529
    const paintable = isPaintableHtml(html) ? html : null;
    if (paintable !== null) {
      if (paintable !== lastSetRef.current) {
        // Caret-preserving: activating this verse flips `html` to chip HTML and
        // would otherwise wipe the selection the activating click just placed.
        setInnerHtmlPreservingCaret(elRef.current, paintable);
        lastSetRef.current = paintable;
        lastTextRef.current = text;
      }
      return;
    }
    if (lastSetRef.current === null || dom === lastTextRef.current) {
      elRef.current.textContent = text;
      lastSetRef.current = text;
    }
    lastTextRef.current = text;
  }, [dto?.plain_text, html, hasDraft]);

  // Latest `isActive` for the native `beforeinput` guard below. The listener is
  // attached per element, not per render, so reading `isActive` straight out of
  // the closure that defined it would pin whatever value that render saw.
  // Written in a layout effect, not during render, so a render React throws
  // away (StrictMode's dev replay) never leaves it holding an uncommitted
  // value; the listener only fires on user input, after the commit.
  const isActiveRef = useRef(isActive);
  useLayoutEffect(() => {
    isActiveRef.current = isActive;
  });

  // Refuse input on a verse that is not (yet) the active one. The span stays
  // contentEditable regardless of `isActive` (see the comment on it below), so
  // a click's native mousedown caret-placement can land here before React's
  // onClick-driven activation runs — e.g. while Shell's alignment-dirty gate
  // defers setActiveVerse behind a confirm dialog. Accepting a keystroke there
  // would build a draft from the inactive composed render (#642 defect 2).
  // `beforeinput` is cancelable, so preventing it stops the mutation before it
  // happens: the painted poetry/divider/highlight HTML is never flattened (no
  // repaint needed — the resync effect above would no-op, since `lastSetRef`
  // still matches), and an in-flight IME composition is never torn apart.
  useEffect(() => {
    const el = elRef.current;
    if (!el) return;
    const block = (e: Event) => {
      if (!isActiveRef.current) e.preventDefault();
    };
    el.addEventListener("beforeinput", block);
    return () => el.removeEventListener("beforeinput", block);
  }, [readOnly, rtl, dto]);

  if (!dto) {
    return (
      <Typography variant="caption" color="text.disabled" sx={{ fontStyle: "italic" }}>
        —
      </Typography>
    );
  }

  // Text-lane check state for this cell (when wired). The tinted underline on
  // the verse marker keeps the checked state visible even with controls hidden.
  const showTextCheck = textCheckTitle != null && !readOnly;

  return (
    // dir on the cell, not only on the Hebrew span: the span is inline, so
    // without it the cell's lines stay left-to-right and the Hebrew renders
    // left-justified with the verse number on the wrong side.
    <Box dir={rtl ? "rtl" : undefined} sx={{ lineHeight: 1.6 }}>
      <Typography
        component="span"
        variant="caption"
        sx={{
          fontFamily: "monospace",
          fontSize: 10,
          fontWeight: isRangeRow(dto) ? 700 : 600,
          color: isRangeRow(dto) ? "#014263" : "#9aa0a6",
          mr: 0.5,
          borderBottom:
            textShade !== "open" ? `2px solid ${LANE_FILL[textShade].bg}` : undefined,
        }}
      >
        {verseNum === 0 ? "intro" : `${chapter}:${formatVerseLabel(dto)}`}
      </Typography>
      {/* Internal-comment badge — active verse only, mirroring the bridge
          buttons. stopPropagation keeps the click from re-selecting the verse
          (which would re-render and detach the popover's anchor mid-open). */}
      {isActive && onOpenComments && (
        <Box
          component="span"
          onClick={(e) => e.stopPropagation()}
          sx={{ display: "inline-flex", verticalAlign: "-4px" }}
        >
          <CommentBadge
            counts={commentCounts ?? EMPTY_COMMENT_COUNTS}
            onOpen={(el) => onOpenComments(el, verseNum)}
            titleWhenEmpty="Add an internal comment on this verse"
          />
        </Box>
      )}
      {!readOnly && (
        <AlignLinkButton
          targetContent={dto.content}
          sourceContent={sourceContent}
          tooltip={`align verse ${verseNum}`}
          iconSize={14}
          sx={{ p: 0.25, verticalAlign: "-3px" }}
          onClick={(e) => {
            e.stopPropagation();
            onOpenAligner(chapter, verseNum, bibleVersion);
          }}
        />
      )}
      {showTextCheck && (
        <Tooltip title={textCheckTitle}>
          <IconButton
            onClick={(e) => {
              e.stopPropagation();
              onToggleText(verseNum);
            }}
            size="small"
            sx={{
              p: 0.25,
              verticalAlign: "-3px",
              borderRadius: 0.5,
              border: textShade === "open" ? "1px solid" : "none",
              borderColor: "divider",
              bgcolor: textShade === "open" ? "transparent" : LANE_FILL[textShade].bg,
              color: textShade === "open" ? "text.disabled" : LANE_FILL[textShade].fg,
              "&:hover": {
                bgcolor: textShade === "open" ? "action.hover" : LANE_FILL[textShade].bg,
              },
            }}
          >
            <CheckIcon sx={{ fontSize: 14 }} />
          </IconButton>
        </Tooltip>
      )}
      {/* Verse-bridge create/break — UST column only, on the first row of a
          range (dto.verse), never on read-only/locked cells. The callbacks
          already carry chapter/verse/bibleVersion; VerseBridgeButtons decides
          internally whether to show merge, split, or both. */}
      {!readOnly &&
        bibleVersion === "UST" &&
        verseNum === dto.verse &&
        (onMergeBridge || onSplitBridge) && (
          <VerseBridgeButtons
            verse={verseNum}
            verseEnd={dto.verse_end ?? null}
            active={bridgeActive}
            hasNextVerse={!!hasNextVerse}
            onMergeBridge={onMergeBridge ? (v) => onMergeBridge(chapter, v, "UST") : undefined}
            onSplitBridge={onSplitBridge ? (v) => onSplitBridge(chapter, v, "UST") : undefined}
          />
        )}
      {" "}
      {isActive && !readOnly && !rtl && (
        <DriftedMarkerBand markers={driftedMarkers} inline />
      )}
      {readOnly && rtl ? (
        <span
          style={{
            fontFamily: '"Times New Roman","SBL Hebrew","Cardo",serif',
            fontSize: rtl ? 19 : 14.5,
            direction: "rtl",
            unicodeBidi: "isolate",
          }}
        >
          <HebrewLine
            verseObjects={(dto.content as { verseObjects?: unknown[] } | null)?.verseObjects}
            lexiconMap={lexiconMap}
            twl={twl}
            verseNum={verseNum}
            highlights={highlights ?? undefined}
            prevHighlights={prevHighlights ?? undefined}
            nextHighlights={nextHighlights ?? undefined}
            findHighlights={findHighlights}
            activeFindKey={activeFindKey}
            fallbackText={dto.plain_text ?? ""}
          />
        </span>
      ) : (
      <span
        ref={(node) => {
          elRef.current = node;
        }}
        data-dirty={hasDraft ? "true" : undefined}
        // Deliberately NOT gated on `isActive` (unlike the chip render
        // above): gating it would mean the click that activates a verse
        // arrives with contentEditable still false, so the browser's native
        // mousedown caret-placement can't run — reintroducing the
        // already-fixed "click twice to type" bug that
        // setInnerHtmlPreservingCaret exists to avoid. Instead, the isActive
        // check lives in the cancelable `beforeinput` listener above (with an
        // onInput fallback below), which refuses any keystroke landing here
        // before activation completes, without touching this element's
        // editability or the caret mechanics (#642 defect 2).
        contentEditable={!readOnly}
        suppressContentEditableWarning
        spellCheck={!rtl}
        dir={rtl ? "rtl" : "ltr"}
        onInput={(e) => {
          if (readOnly) return;
          const el = e.currentTarget as HTMLSpanElement;
          if (!isActive) {
            // Fallback only — the cancelable `beforeinput` listener above
            // normally stops the mutation before the DOM changes. Some input
            // types are not cancelable (notably IME `insertCompositionText`),
            // so repair the render here if one slipped through.
            //
            // NOTE: `isActive` is necessary but NOT sufficient for "the DOM
            // holds the chip render" — that render also requires
            // `Array.isArray(verseObjects)` and a paintable result (see the
            // `html` memo above). So this branch is "not the editable chip
            // render", which is a superset of "inactive"; don't read it as a
            // guarantee that an active verse always carries chips.
            if ((e.nativeEvent as InputEvent).isComposing) return;
            if (isPaintableHtml(html)) {
              // innerHTML, not textContent: the inactive render paints block
              // wrappers (poetry/paragraph), the `\ts\*` divider block, note
              // highlights and find marks. Flattening to text would destroy
              // all of it, and nothing repaints — the resync effect above
              // no-ops because `lastSetRef` still equals the unchanged html.
              el.innerHTML = html;
              lastSetRef.current = html;
            } else {
              el.textContent = lastTextRef.current;
              lastSetRef.current = lastTextRef.current;
            }
            return;
          }
          // textContent, not innerText: in Firefox `innerText` read inside the
          // input handler returns a stale/truncated value (layout not flushed),
          // which then corrupts the stored draft and the verse. textContent is
          // synchronous and reliable in both browsers (matches the rows editor).
          const value = el.textContent ?? "";
          onEditVerse(chapter, verseNum, bibleVersion, value, dto);
          lastTextRef.current = value;
          lastSetRef.current = value;
          // Mark dirty synchronously, ahead of the async draft write, so a
          // parent re-render can't reset the DOM and wipe this keystroke.
          dirtyRef.current = true;
        }}
        style={{
          outline: "none",
          background: "transparent",
          fontSize: `calc(${rtl ? 19 : 14.5}px * var(--be-reading-scale, 1))`,
          fontFamily: rtl
            ? '"Times New Roman","SBL Hebrew","Cardo",serif'
            : '"Source Serif Pro","Cambria","Times New Roman",serif',
        }}
        className="be-verse-span"
      />
      )}
      {/* Undo/Save sit AFTER the verse text and take no space until there is
          unsaved typing: before the text, their reserved space left a wide gap
          ahead of every active verse, and showing them there shifted the text
          on the first keystroke (#805). Here they only extend the last line. */}
      {!readOnly && (isActive || hasDraft) && (
        <Tooltip title={`undo edits to verse ${verseNum}`}>
          <IconButton
            onClick={(e) => {
              e.stopPropagation();
              // Leave the hydration guard set — hydration is a mount-only
              // concern (a fresh mount gets a fresh ref); re-arming it here
              // would let the next keystroke's draft stomp the live DOM again.
              void drafts.clear(draftKey);
              dirtyRef.current = false;
              const text = dto?.plain_text ?? "";
              if (elRef.current) {
                // Re-render from `html` when present (active verse) so the
                // USFM-code chips come back, not just marker-free plain text.
                if (html !== null) {
                  elRef.current.innerHTML = html;
                  lastSetRef.current = html;
                } else {
                  elRef.current.textContent = text;
                  lastSetRef.current = text;
                }
                lastTextRef.current = text;
              }
            }}
            size="small"
            sx={{ display: hasDraft ? "inline-flex" : "none", color: "warning.main", p: 0.25, ml: 0.5, verticalAlign: "-3px" }}
          >
            <UndoIcon sx={{ fontSize: 14 }} />
          </IconButton>
        </Tooltip>
      )}
      {/* Save only renders for the ACTIVE verse: the DOM read below must never
          capture the inactive composed render, which carries literal `\ts\*`
          token text, the previous verse's relocated chunk divider, and
          U+200B/U+00A0 layout artifacts — saving that relocates chunk dividers
          between verses. Gating on `isActive` makes ScriptureColumn's
          precondition (the chip render is guaranteed in the DOM at click) hold
          here too. */}
      {isActive && !readOnly && dto && (
        <Tooltip title={`save verse ${verseNum}`}>
          <IconButton
            onClick={(e) => {
              e.stopPropagation();
              // Read the live DOM, not lastTextRef: lastTextRef is reseeded
              // from marker-free `plain_text` in several places (mount,
              // resync, undo) and only the active-editable `onInput` handler
              // ever corrects it to the chip-bearing text. A draft created
              // without an intervening keystroke in this mount (e.g.
              // restored on reload, or AI auto-apply) would otherwise ship a
              // stale, marker-free save even though the DOM itself carries
              // the correct \q/\p chips (#642 defect 1). Mirrors
              // ScriptureColumn's elRef.current?.textContent save read.
              onSaveVerse(bibleVersion, chapter, verseNum, elRef.current?.textContent ?? lastTextRef.current, dto);
            }}
            size="small"
            sx={{ display: hasDraft ? "inline-flex" : "none", color: "primary.main", p: 0.25, ml: 0.75, verticalAlign: "-3px" }}
          >
            <SaveIcon sx={{ fontSize: 14 }} />
          </IconButton>
        </Tooltip>
      )}
      {/* The active verse's footnotes (#1490), before its trailing headings. */}
      {isActive && !rtl && dto && (
        <FootnoteBand
          notes={listBodyFootnotes((dto.content as { verseObjects?: unknown[] } | null)?.verseObjects)}
          onDelete={
            !readOnly && onEditSection
              ? (i) => onEditSection(chapter, verseNum, bibleVersion, { deleteFootnote: i }, dto)
              : undefined
          }
        />
      )}
      {/* `\s*` headings live in this verse's trailing verseObjects but
          introduce the NEXT verse — render the band AFTER the verse body
          so it sits at the verse end (like a trailing `\p`/`\q`), not
          glued above the verse it's attached to. */}
      {sections.map((s, i) => (
        <SectionHeaderBand
          key={`bv-sec-${i}`}
          tag={s.tag}
          text={s.text}
          notes={s.notes}
          editable={!readOnly && !!onEditSection}
          onChange={
            onEditSection
              ? (next) =>
                  onEditSection(chapter, verseNum, bibleVersion, { index: i, tag: next.tag, text: next.text }, dto)
              : undefined
          }
        />
      ))}
    </Box>
  );
});

function renderFindMatchesHTML(
  plainText: string,
  re: RegExp,
  activeRange?: { start: number; end: number } | null,
): string {
  let html = "";
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  const local = new RegExp(re.source, re.flags);
  while ((m = local.exec(plainText)) !== null) {
    const isActive = !!activeRange && m.index === activeRange.start && m.index + m[0].length === activeRange.end;
    const cls = isActive ? "be-find be-find-active" : "be-find";
    html += escapeHtml(plainText.slice(lastIdx, m.index));
    html += `<mark class="${cls}">${escapeHtml(m[0])}</mark>`;
    lastIdx = m.index + m[0].length;
    if (m[0].length === 0) local.lastIndex++;
  }
  html += escapeHtml(plainText.slice(lastIdx));
  return html;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;"));
}

// Caret-preserving innerHTML swap for the editable verse span. Activating a
// verse flips the `html` memo from clean text to chip-rendered HTML, and the
// resync effect rewrites innerHTML — which destroys the caret/selection the
// activating click just placed (the "click twice to type" bug in poetry
// chapters). Capture the caret as a character offset within textContent before
// the swap, then re-walk the new text nodes to restore a collapsed range at the
// same offset. Only acts when the element is focused and the selection lives
// inside it; otherwise it's a plain assignment, leaving IME/composition and the
// Firefox first-keystroke draft hydration untouched.
function setInnerHtmlPreservingCaret(el: HTMLElement, html: string): void {
  const sel = window.getSelection();
  const focused = document.activeElement === el;
  const inEl =
    focused &&
    sel &&
    sel.rangeCount > 0 &&
    sel.anchorNode != null &&
    el.contains(sel.anchorNode);
  if (!inEl) {
    el.innerHTML = html;
    return;
  }
  const offset = caretOffsetWithin(el, sel.getRangeAt(0));
  el.innerHTML = html;
  restoreCaretWithin(el, offset, sel);
}

// Number of textContent characters before the caret (anchor) within `el`.
function caretOffsetWithin(el: HTMLElement, range: Range): number {
  const pre = range.cloneRange();
  pre.selectNodeContents(el);
  pre.setEnd(range.startContainer, range.startOffset);
  return pre.toString().length;
}

// Place a collapsed caret `offset` characters into `el`'s text, clamped to the
// available text length.
function restoreCaretWithin(el: HTMLElement, offset: number, sel: Selection): void {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let remaining = offset;
  let node: Node | null = walker.nextNode();
  let last: Text | null = null;
  while (node) {
    const len = node.textContent?.length ?? 0;
    last = node as Text;
    if (remaining <= len) {
      const r = document.createRange();
      r.setStart(node, remaining);
      r.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r);
      return;
    }
    remaining -= len;
    node = walker.nextNode();
  }
  // Offset ran past the end (text shrank) — drop the caret at the end.
  const r = document.createRange();
  if (last) {
    r.setStart(last, last.textContent?.length ?? 0);
  } else {
    r.selectNodeContents(el);
  }
  r.collapse(true);
  sel.removeAllRanges();
  sel.addRange(r);
}
