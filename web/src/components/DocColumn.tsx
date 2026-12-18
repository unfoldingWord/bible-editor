import { FootnoteBand } from "./FootnoteBand";
import { listBodyFootnotes, type VerseBandEdit } from "../lib/footnotes";
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Box, Stack, Typography, IconButton, Tooltip } from "@mui/material";
import SaveIcon from "@mui/icons-material/Save";
import UndoIcon from "@mui/icons-material/Undo";
import CheckIcon from "@mui/icons-material/Check";
import type { TwlRow, VerseDto } from "../sync/api";
import { CopyChapterButton } from "./CopyChapterButton";
import { LANE_FILL, type TextLaneCheck } from "../lib/laneChecks";
import { isPaintableHtml, leadingBreakClass, overlayFindMarks, renderEditableHTML, renderHighlightedHTML, type HighlightKey, type ReorderHighlight } from "../lib/highlight";
import { markHighlightSx } from "../lib/highlightStyles";
import { extractTrailingMarkers, stripTrailingMarkers, splitSectionHeaders, type SectionHeader } from "../lib/usfm";
import { SectionHeaderBand } from "./SectionHeaderBand";
import { DriftedMarkerBand, driftedMarkerTags } from "./DriftedMarkerBand";
import { AlignLinkButton } from "./AlignLinkButton";
import { drafts, verseKey, draftDirtyBorderSx } from "../sync/drafts";
import { HebrewLine } from "./HebrewLine";
import type { LexiconEntry } from "../hooks/useLexicon";
import type { FindMatch } from "./FindReplaceOverlay";
import { formatVerseLabel, isFirstOfRange, isRangeRow, rowHighlightsFor, sourceForTargetRow } from "../lib/verseRange";
import { VerseBridgeButtons } from "./VerseBridgeButtons";
import { CommentBadge } from "./CommentBadge";
import type { CommentCounts } from "../lib/commentsIndex";
import {
  matchSourceVerse,
  renderFindMatchesByOffsets,
  type SourceQueryKind,
  type SourceTokenMatch,
} from "../lib/sourceSearch";

interface SearchState {
  re: RegExp | null;
  sourceQuery: SourceQueryKind;
}

const EMPTY_COMMENT_COUNTS: CommentCounts = { openQuestions: 0, notes: 0, total: 0 };
// Shared "nothing here" values so a verse with no drift / no section headers
// hands VerseSpan the same reference every render (#895).
const EMPTY_MARKERS: unknown[] = [];
const EMPTY_SECTIONS: SectionHeader[] = [];

interface RowHighlights {
  highlights: Set<string> | null;
  prevHighlights: Set<string> | null;
  nextHighlights: Set<string> | null;
}

interface Props {
  book: string;
  bibleVersion: string;
  // Pre-expanded per-version index: verses[7] returns the 6-9 range row when
  // verse 7 is inside a UST multi-verse block. ScriptureColumn builds this
  // via buildVerseIndex; the wire shape (keyed by verse_start) stays in
  // versesByVersion at the Shell level.
  versesByVerseNum: Record<number, VerseDto>;
  // The UHB/UGNT per-verse index (verse_start keyed), so each verse's align
  // button can flag a broken link when a source word has no target. Same shape
  // as versesByVerseNum; absent for source columns (which show no align button).
  sourceByVerseNum?: Record<number, VerseDto>;
  verseNumbers: number[];
  chapter: number;
  activeVerse: number;
  // Stronger tint + coloured verse number on the active verse (toolbar
  // toggle, default on).
  emphasizeActive?: boolean;
  readOnly?: boolean;
  rtl?: boolean;
  activeNoteQuote?: string | null;
  activeNoteOccurrence?: number | null;
  // Bridged TN refs: paint quote groups on every covered verse, not only the
  // navigated one. Also switches highlightsFor into per-group matching.
  activeNoteQuotePartialGroups?: boolean;
  // Verses in the active TN ref; with partialGroups, only these paint.
  activeNoteCoveredVerses?: readonly number[];
  // The active note's own verse; its occurrence counts there (#957).
  activeNoteVerse?: number | null;
  // Transient reorder stoplight for the active verse (drag held / ~3s after an
  // arrow move): the moved note's candidate prev (green underline) + next (red
  // overline), on channels separate from the yellow active fill.
  reorderHighlight?: ReorderHighlight | null;
  // Active verse's UHB/UGNT verse content — lets ULT/UST columns OL-anchor the
  // note highlight (resolve the OL quote against the source, then map via
  // alignment) instead of guessing from milestone order. Ignored for UHB/UGNT.
  activeSourceContent?: unknown;
  // Increment to request a scroll-to-active even when activeVerse hasn't
  // changed — used by ScriptureColumn's "go to active" button in columns mode.
  scrollNonce?: number;
  // Present only when this column is UHB — caller pre-loads the lexicon
  // and we render each \w with a hover tooltip.
  lexiconMap?: Map<string, LexiconEntry | null>;
  // This chapter's TWL rows (UHB column only) so the \w hover tooltips can
  // show the tW link, matching the aligner.
  twl?: TwlRow[];
  // Compiled find state from the overlay: English regex + classified source-
  // language query. Paints <mark.be-find> on plain_text for English mode,
  // and on token offsets / HebrewLine highlights for source-language mode.
  // Note highlights step aside while a query is active.
  search?: SearchState | null;
  // The single active find match (the one prev/next navigates to). The cell
  // containing it paints with the stronger be-find-active style.
  findActiveMatch?: FindMatch | null;
  onSelectVerse: (v: number, onAccepted?: () => void) => void;
  onEditVerse: (verseNum: number, plain: string, base: VerseDto) => void;
  // Save every dirty draft in this column (one PATCH per verse). The
  // header button calls this; per-verse undo handles single-verse rollback.
  onSaveColumn: (drafts: Array<{ verseNum: number; plain: string; base: VerseDto }>) => void;
  onOpenAligner: (verseNum: number) => void;
  // Section-band edit/delete for this column's bibleVersion. Shell's
  // saveSectionEdit splices verseObjects and enqueues. Omitted on read-
  // only columns (UHB/UGNT) and locked chapters → band stays read-only.
  onEditSection?: (
    verseNum: number,
    change: VerseBandEdit,
    base: VerseDto,
  ) => void;
  // Optional per-verse Text-lane check. When present and canCheck, each verse
  // gets a small check control + a tinted verse-number underline. The
  // integrator wires this from Shell; absent in standalone/source columns.
  textCheck?: TextLaneCheck;
  // UST-only verse-bridge create/break, wired from Shell (verse carried by the
  // callback). Absent for other columns, viewers, and locked chapters.
  onMergeBridge?: (verse: number) => void;
  onSplitBridge?: (verse: number) => void;
  // Verse-level internal comments (team notes). Wired only into the leftmost
  // enabled column so the badge shows once per verse, and only rendered on the
  // active verse — mirroring the bridge buttons. Absent on the other columns.
  verseCommentCounts?: (verse: number) => CommentCounts;
  onOpenVerseComments?: (anchorEl: HTMLElement, verse: number) => void;
}

// Continuous Word-style editor for one bible_version. Each verse is its
// own contenteditable block so debounced changes can flow to the outbox
// at verse granularity. Active verse gets a halo; clicking a non-active
// verse promotes it to active. Editing happens in plain text — the full
// content_json tree is replaced server-side with a single-text-token
// representation, which DOES invalidate the existing alignment for that
// verse. Phase 3 (alignment editor) restores it.

export function DocColumn({
  book,
  bibleVersion,
  versesByVerseNum,
  sourceByVerseNum,
  verseNumbers,
  chapter,
  activeVerse,
  emphasizeActive,
  readOnly,
  rtl,
  activeNoteQuote,
  activeNoteOccurrence,
  activeNoteQuotePartialGroups = false,
  activeNoteCoveredVerses,
  activeNoteVerse,
  reorderHighlight,
  activeSourceContent,
  scrollNonce,
  lexiconMap,
  twl,
  search,
  findActiveMatch,
  onSelectVerse,
  onEditVerse,
  onSaveColumn,
  onOpenAligner,
  onEditSection,
  textCheck,
  onMergeBridge,
  onSplitBridge,
  verseCommentCounts,
  onOpenVerseComments,
}: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const activeRef = useRef<HTMLSpanElement | null>(null);
  const localSelectionRef = useRef<number | null>(null);
  const previousScrollNonce = useRef(scrollNonce);

  useEffect(() => {
    const explicitScroll = previousScrollNonce.current !== scrollNonce;
    previousScrollNonce.current = scrollNonce;
    const localSelection = localSelectionRef.current === activeVerse;
    localSelectionRef.current = null;
    if (localSelection && !explicitScroll) return;
    activeRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [activeVerse, scrollNonce]);

  // #895: VerseSpan is memoized, so everything it receives must keep its
  // identity across a verse click unless that verse's own render changes.
  //
  // Per-row layout (sections + drift) depends only on the verse data, so it is
  // computed once per versesByVerseNum instead of once per verse per render.
  // Keyed by verse_start; ranges appear once (the index repeats their DTO).
  const rowLayout = useMemo(() => {
    const map = new Map<number, { sections: SectionHeader[]; drift: unknown[] }>();
    for (const dto of Object.values(versesByVerseNum)) {
      if (!dto || map.has(dto.verse)) continue;
      // Lift any \s1/\s2/\s3 section headers in this verse's content
      // into block-level bands rendered AFTER the inline verse span
      // (see below) — they sit in the verse's trailing objects and
      // introduce the next verse. The remaining body still has them
      // filtered by the renderer.
      const verseObjects = (dto.content as { verseObjects?: unknown[] } | null)?.verseObjects;
      const sections = Array.isArray(verseObjects) ? splitSectionHeaders(verseObjects).sections : [];
      // Drift trailing \q1/\p etc. from the previous verse into the
      // leading position of THIS verse — usfm-js attaches them to
      // the prior verse (per `\q1 \v N+1`) but visually they introduce
      // this verse. Composed into the rendered content here; storage
      // stays untouched.
      const prevDto = findPreviousVerse(versesByVerseNum, dto.verse);
      const drift = prevDto
        ? extractTrailingMarkers((prevDto.content as { verseObjects?: unknown[] } | null)?.verseObjects)
        : [];
      map.set(dto.verse, {
        sections: sections.length > 0 ? sections : EMPTY_SECTIONS,
        drift: drift.length > 0 ? drift : EMPTY_MARKERS,
      });
    }
    return map;
  }, [versesByVerseNum]);

  // Note-quote and reorder-stoplight highlight sets, built only for the rows
  // that paint (the active row, plus a bridged note's covered rows). Every
  // other row gets no entry → null props that never change identity. Deps are
  // exactly the highlight inputs, so Find typing or unrelated parent renders
  // do not rebuild them.
  const rowHighlights = useMemo(() => {
    const map = new Map<number, RowHighlights>();
    // During a preview the yellow follows the moved/hovered note; else the
    // active note. Bridged TN quotes also paint on non-active covered verses.
    const ro = reorderHighlight;
    const aQuote = ro?.movedQuote ?? activeNoteQuote;
    const aOcc = ro?.movedQuote ? ro.movedOccurrence : activeNoteOccurrence;
    // A note's occurrence counts within its own verse, which a bridged
    // row needs to find the right source instance (#957).
    const aVerse = ro?.movedQuote ? ro.movedVerse : activeNoteVerse;
    const seen = new Set<number>();
    for (const dto of Object.values(versesByVerseNum)) {
      if (!dto || seen.has(dto.verse)) continue;
      seen.add(dto.verse);
      const end = dto.verse_end ?? dto.verse;
      // "Active" if the user's navigated verse is inside this DTO's range.
      const isActive = activeVerse >= dto.verse && activeVerse <= end;
      const covered =
        !!activeNoteQuotePartialGroups &&
        !!activeNoteCoveredVerses?.some((cv) => cv >= dto.verse && cv <= end);
      const paintQuote = !!aQuote && (isActive || covered);
      const partial = !ro?.movedQuote && covered;
      // OL-anchor against THIS row's source (its whole span for a bridge,
      // #957) — activeSourceContent is only the navigated verse and would
      // mis-join a v12 ULT highlight.
      const highlights = paintQuote
        ? rowHighlightsFor(bibleVersion, dto, aQuote, aOcc, sourceByVerseNum, aVerse, partial, activeSourceContent)
        : null;
      // Reorder stoplight neighbour sets (active verse only, while live).
      const prevHighlights =
        isActive && ro?.prevQuote
          ? rowHighlightsFor(bibleVersion, dto, ro.prevQuote, ro.prevOccurrence, sourceByVerseNum, ro.prevVerse, false, activeSourceContent)
          : null;
      const nextHighlights =
        isActive && ro?.nextQuote
          ? rowHighlightsFor(bibleVersion, dto, ro.nextQuote, ro.nextOccurrence, sourceByVerseNum, ro.nextVerse, false, activeSourceContent)
          : null;
      if (highlights || prevHighlights || nextHighlights) {
        map.set(dto.verse, { highlights, prevHighlights, nextHighlights });
      }
    }
    return map;
  }, [
    versesByVerseNum,
    sourceByVerseNum,
    bibleVersion,
    activeVerse,
    activeNoteQuote,
    activeNoteOccurrence,
    activeNoteQuotePartialGroups,
    activeNoteCoveredVerses,
    activeNoteVerse,
    reorderHighlight,
    activeSourceContent,
  ]);

  // ScriptureColumn builds its per-column callbacks inline, so their identity
  // changes on every render. VerseSpan gets stable wrappers that read the
  // latest callbacks from a ref at call time (the verse number is passed in by
  // VerseSpan), so a new parent closure alone never re-renders a verse.
  // Written during render for the same reason as BookView's
  // latestCallbacksRef (#1117): the readers are click and input handlers, so
  // a layout-effect write would also work, but these are the keystroke save
  // callbacks and the move buys nothing without concurrent rendering.
  const latest = useRef({ onSelectVerse, onEditVerse, onSaveColumn, onOpenAligner, onMergeBridge, onSplitBridge, onOpenVerseComments, activeVerse });
  latest.current = { onSelectVerse, onEditVerse, onSaveColumn, onOpenAligner, onMergeBridge, onSplitBridge, onOpenVerseComments, activeVerse };
  const handleSelect = useCallback((verse: number) => {
    // Compare against the active verse as of the click, like the old inline
    // closure did — onAccepted may run after a confirm dialog and a re-render.
    const activeAtClick = latest.current.activeVerse;
    latest.current.onSelectVerse(verse, () => {
      if (verse !== activeAtClick) localSelectionRef.current = verse;
    });
  }, []);
  const handleAlign = useCallback((verse: number) => latest.current.onOpenAligner(verse), []);
  const handleEdit = useCallback(
    (verse: number, plain: string, base: VerseDto) => latest.current.onEditVerse(verse, plain, base),
    [],
  );
  const handleSave = useCallback(
    (verse: number, plain: string, base: VerseDto) => latest.current.onSaveColumn([{ verseNum: verse, plain, base }]),
    [],
  );
  const handleMerge = useCallback((verse: number) => latest.current.onMergeBridge?.(verse), []);
  const handleSplit = useCallback((verse: number) => latest.current.onSplitBridge?.(verse), []);
  const handleOpenComments = useCallback(
    (el: HTMLElement, verse: number) => latest.current.onOpenVerseComments?.(el, verse),
    [],
  );

  return (
    <Box
      ref={containerRef}
      sx={{
        flex: 1,
        minWidth: 0,
        display: "flex",
        flexDirection: "column",
        border: "1px solid",
        borderColor: "divider",
        borderRadius: 1,
        bgcolor: readOnly ? "grey.100" : "background.paper",
        overflow: "hidden",
      }}
    >
      <Stack
        direction="row"
        spacing={1}
        alignItems="center"
        sx={{
          px: 1,
          py: 0.5,
          bgcolor: readOnly ? "grey.100" : "primary.50",
          borderBottom: "1px dashed",
          borderColor: "divider",
        }}
      >
        <Typography
          variant="caption"
          sx={{
            fontFamily: "monospace",
            color: readOnly ? "text.secondary" : "primary.main",
            fontWeight: 700,
            textTransform: "uppercase",
            letterSpacing: 0.5,
            flex: 1,
          }}
        >
          {bibleVersion} · {readOnly ? "read-only" : "editing"}
        </Typography>
        <CopyChapterButton
          book={book}
          chapter={chapter}
          // versesByVerseNum maps every verse in a range to the same DTO; chapterCopy
          // dedupes by leading verse, so pass the raw values.
          blocks={() => [
            { version: bibleVersion, verses: Object.values(versesByVerseNum).filter(Boolean) },
          ]}
        />
      </Stack>
      <Box
        // The hover lexical box opens beside the whole UHB column (#1055).
        data-lex-region={rtl ? "" : undefined}
        sx={(theme) => ({
          flex: 1,
          overflowY: "auto",
          px: 1.5,
          py: 1,
          lineHeight: 1.7,
          fontSize: `calc(${rtl ? 21 : 15}px * var(--be-reading-scale, 1))`,
          fontFamily: rtl
            ? '"Times New Roman","SBL Hebrew","Cardo",serif'
            : '"Source Serif Pro","Cambria","Times New Roman",serif',
          direction: rtl ? "rtl" : "ltr",
          textAlign: rtl ? "right" : "left",
          ...markHighlightSx(theme.palette.mode),
          ...draftDirtyBorderSx(),
          ...activeVerseTintSx(theme.palette.mode),
        })}
      >
        {verseNumbers.map((v) => {
          const dto = versesByVerseNum[v];
          if (!dto) return null;
          // Multi-verse rows are emitted once at the start of their span;
          // verses inside the range (e.g. 7, 8, 9 of a UST 6-9 block) point
          // at the same DTO via the index but skip rendering here.
          if (!isFirstOfRange(dto, v)) return null;
          // "Active" if the user's navigated verse is inside this DTO's
          // range. For singletons this reduces to v === activeVerse.
          const isActive = activeVerse >= dto.verse && activeVerse <= (dto.verse_end ?? dto.verse);
          // Memoized per row above (#895) so unchanged rows get the same refs.
          const rowSourceContent = sourceForTargetRow(sourceByVerseNum, dto)?.content;
          const hl = rowHighlights.get(dto.verse);
          const layout = rowLayout.get(dto.verse);
          const sections = layout?.sections ?? EMPTY_SECTIONS;
          const drift = layout?.drift ?? EMPTY_MARKERS;
          return (
            <Fragment key={dto.verse}>
              <VerseSpan
                book={book}
                chapter={chapter}
                verseNum={dto.verse}
                verseLabel={formatVerseLabel(dto)}
                isRange={isRangeRow(dto)}
                bibleVersion={bibleVersion}
                text={dto.plain_text ?? ""}
                content={dto.content}
                sourceContent={rowSourceContent}
                precedingMarkers={drift}
                highlights={hl?.highlights ?? null}
                prevHighlights={hl?.prevHighlights ?? null}
                nextHighlights={hl?.nextHighlights ?? null}
                isActive={isActive}
                emphasize={isActive && !!emphasizeActive}
                readOnly={!!readOnly}
                rtl={!!rtl}
                lexiconMap={lexiconMap}
                twl={twl}
                search={search ?? null}
                findActiveMatch={findActiveMatch ?? null}
                spanRef={isActive ? activeRef : null}
                textCheck={textCheck}
                base={dto}
                onSelect={handleSelect}
                onAlign={handleAlign}
                onEdit={handleEdit}
                onSave={handleSave}
                verseEnd={dto.verse_end}
                // A following verse exists iff the expanded index has a row
                // starting right after this one's span.
                hasNextVerse={!!versesByVerseNum[(dto.verse_end ?? dto.verse) + 1]}
                onMergeBridge={onMergeBridge ? handleMerge : undefined}
                onSplitBridge={onSplitBridge ? handleSplit : undefined}
                verseCommentCounts={verseCommentCounts}
                onOpenComments={onOpenVerseComments ? handleOpenComments : undefined}
              />
              {/* The active verse's footnotes (#1490), before its trailing headings. */}
              {isActive && !rtl && (
                <FootnoteBand
                  inline
                  notes={listBodyFootnotes((dto.content as { verseObjects?: unknown[] } | null)?.verseObjects)}
                  onDelete={
                    !readOnly && onEditSection
                      ? (i) => onEditSection(dto.verse, { deleteFootnote: i }, dto)
                      : undefined
                  }
                />
              )}
              {/* `\s*` headings live in this verse's trailing verseObjects
                  but introduce the NEXT verse — render the band AFTER the
                  verse span so it sits at the verse end (like a trailing
                  `\p`/`\q`), not glued above the verse it's attached to. */}
              {sections.map((s, i) => (
                <SectionHeaderBand
                  key={`sec-${dto.verse}-${i}`}
                  tag={s.tag}
                  text={s.text}
                  notes={s.notes}
                  editable={!readOnly && !!onEditSection}
                  onChange={
                    onEditSection
                      ? (next) =>
                          onEditSection(dto.verse, { index: i, tag: next.tag, text: next.text }, dto)
                      : undefined
                  }
                />
              ))}
            </Fragment>
          );
        })}
      </Box>
    </Box>
  );
}

// Locate the verse row immediately preceding `verse` in this column's
// versesByVerseNum map. We can't just lookup [verse - 1] because the
// prior row might be a multi-verse range (e.g. 6-9) — we look for the
// row whose [verse, verseEnd] window ends at verse - 1. Returns null
// when there is no prior verse in this chapter (verse 1, or front).
function findPreviousVerse(
  versesByVerseNum: Record<number, VerseDto>,
  verse: number,
): VerseDto | null {
  for (let v = verse - 1; v >= 0; v--) {
    const dto = versesByVerseNum[v];
    if (!dto) continue;
    // The first row whose end-of-range is < verse — that's the predecessor.
    if ((dto.verse_end ?? dto.verse) < verse) return dto;
  }
  return null;
}

// Active-verse tint. The verse span is `display: inline`, so when the verse
// starts a poetry/paragraph line (its contentEditable carries `be-q` /
// `be-para` / `be-line`, all block) or holds mid-verse `\q` lines (<div>s),
// those blocks split the inline span and its own background never paints
// behind them. So the tint also goes on the outermost block children; blocks
// nested inside an already-tinted block are skipped so the alpha doesn't stack.
// Spelled out per class rather than `:is(a, b, c)`: emotion splits selector
// lists on every comma, including those inside `:is()`.
const TINT_BLOCKS = [".be-q", ".be-para", ".be-line"];
function activeVerseTintSx(mode: "light" | "dark") {
  // Matches a block only when no other tinted block inside the verse encloses
  // it (`\q2` inside a `be-q` leading line would otherwise double the alpha).
  const rules = (sel: string, alpha: number) => {
    const outermost = [...TINT_BLOCKS, "div"].map((b) => `:not(${sel} ${b} *)`).join("");
    return {
      [[
        `& ${sel}`,
        ...TINT_BLOCKS.map((b) => `& ${sel} ${b}${outermost}`),
        `& ${sel} div${outermost}`,
      ].join(", ")]: { backgroundColor: `rgba(49,173,227,${alpha})` },
    };
  };
  return {
    ...rules(".be-verse-active", 0.14),
    // Stronger tint when the toolbar's "highlight active verse" toggle is on.
    ...rules(".be-verse-active.be-verse-emph", 0.26),
    // Verse number on the emphasized verse: theme-aware, so it stays legible
    // on the tint in dark mode too (VerseSpan leaves its inline colour unset).
    "& .be-verse-emph > .be-vnum": { color: mode === "dark" ? "#7fd1f0" : "#0b5f86" },
  };
}

// memo: see #895 — a verse click must only re-render the rows whose props change.
const VerseSpan = memo(function VerseSpan({
  book,
  chapter,
  verseNum,
  verseLabel,
  isRange,
  bibleVersion,
  text,
  content,
  sourceContent,
  precedingMarkers,
  highlights,
  prevHighlights,
  nextHighlights,
  isActive,
  emphasize,
  readOnly,
  rtl,
  lexiconMap,
  twl,
  search,
  findActiveMatch,
  spanRef,
  textCheck,
  base,
  onSelect,
  onAlign,
  onEdit,
  onSave,
  verseEnd,
  hasNextVerse,
  onMergeBridge,
  onSplitBridge,
  verseCommentCounts,
  onOpenComments,
}: {
  book: string;
  chapter: number;
  // Canonical verse_start for this row (used for find-cell keys + alignment).
  verseNum: number;
  // Display label — "6-9" for ranges, "7" for singletons. See formatVerseLabel.
  verseLabel: string;
  // True when verseNum is a range row (verse_end > verse). Used to style the
  // verse marker so users can tell the block spans multiple Bible verses.
  isRange: boolean;
  bibleVersion: string;
  text: string;
  content?: unknown;
  // The matching UHB/UGNT verse content_json (verse_start keyed) so the align
  // button flags a broken link when a source word lacks a target.
  sourceContent?: unknown;
  // Trailing markers drifted from the previous verse — composed at the
  // start of the rendered verseObjects so visual paragraph / poetry
  // breaks introduce this verse correctly.
  precedingMarkers?: unknown[];
  highlights?: Set<string> | null;
  // Reorder stoplight neighbour sets (green underline / red overline). Set only
  // for the active verse while a drag / recent arrow-move is live.
  prevHighlights?: Set<string> | null;
  nextHighlights?: Set<string> | null;
  isActive: boolean;
  // Only ever true on the active verse, so toggling it re-renders one row.
  emphasize: boolean;
  readOnly: boolean;
  rtl: boolean;
  lexiconMap?: Map<string, LexiconEntry | null>;
  twl?: TwlRow[];
  search: SearchState | null;
  findActiveMatch: FindMatch | null;
  spanRef: React.MutableRefObject<HTMLSpanElement | null> | null;
  textCheck?: TextLaneCheck;
  // The row's DTO, handed back to onEdit / onSave as the edit base.
  base: VerseDto;
  // Stable column-level callbacks; the verse number is supplied at call time.
  onSelect: (verseNum: number) => void;
  onAlign: (verseNum: number) => void;
  onEdit: (verseNum: number, plain: string, base: VerseDto) => void;
  onSave: (verseNum: number, plain: string, base: VerseDto) => void;
  // Inclusive range end for this row (null for singletons) — the bridge buttons
  // need it to label "break bridge a-b" / decide merge vs extend.
  verseEnd?: number | null;
  // Whether a following verse row exists to merge into (UST bridge create).
  hasNextVerse?: boolean;
  // UST-only verse-bridge create/break. Absent for other columns / viewers.
  onMergeBridge?: (verse: number) => void;
  onSplitBridge?: (verse: number) => void;
  // Verse-level internal comments. The badge renders only on the active verse
  // (see below), matching the bridge buttons; the column that gets these props
  // is chosen upstream so only one column shows it per verse.
  verseCommentCounts?: (verse: number) => CommentCounts;
  onOpenComments?: (anchorEl: HTMLElement, verse: number) => void;
}) {
  const isSource = bibleVersion === "UHB" || bibleVersion === "UGNT";
  const activeRange = useMemo<{ start: number; end: number } | null>(() => {
    if (!findActiveMatch) return null;
    if (findActiveMatch.chapter !== chapter) return null;
    if (findActiveMatch.verse !== verseNum) return null;
    if (findActiveMatch.bibleVersion !== bibleVersion) return null;
    return { start: findActiveMatch.startIndex, end: findActiveMatch.endIndex };
  }, [findActiveMatch, chapter, verseNum, bibleVersion]);
  const elRef = useRef<HTMLSpanElement | null>(null);
  const lastTextRef = useRef(text);
  // Resync tracker for the editable span. lastSetRef.current is the most
  // recent string we wrote to .textContent / .innerHTML; the reset effect
  // skips when its target matches, preserving the caret during typing.
  // Hoisted so the draft-hydration path can mark it in lockstep.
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
      // Hydrate from a PRE-EXISTING draft exactly once, on the first
      // (mount-snapshot) callback — never from a draft the user is creating
      // by typing right now. Writing to the live element mid-input resets the
      // caret, and in Firefox `textContent` set here would clobber the verse
      // the user is editing. Restore-on-mount (reload / chapter nav) is the
      // only legitimate reason to push draft text into the DOM.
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

  // Source-language token hits for this verse (only meaningful for UHB/UGNT
  // in non-english find modes). Drives the offset painter for UGNT and the
  // HebrewLine findHighlights set for UHB.
  const sourceHits = useMemo<SourceTokenMatch[] | null>(() => {
    if (!isSource || !search || search.sourceQuery.kind === "english") return null;
    const vo = (content as { verseObjects?: unknown[] } | null)?.verseObjects;
    if (!Array.isArray(vo)) return null;
    return matchSourceVerse(vo, search.sourceQuery);
  }, [isSource, search, content]);

  const findHighlights = useMemo<Set<HighlightKey> | null>(() => {
    if (!sourceHits || sourceHits.length === 0) return null;
    const set = new Set<HighlightKey>();
    for (const h of sourceHits) set.add(`${h.text}|${h.occurrence}`);
    return set;
  }, [sourceHits]);

  const activeFindKey = useMemo<HighlightKey | null>(() => {
    if (!activeRange || !sourceHits) return null;
    const hit = sourceHits.find((h) => h.start === activeRange.start && h.end === activeRange.end);
    return hit ? `${hit.text}|${hit.occurrence}` : null;
  }, [activeRange, sourceHits]);

  // Find marks override note highlights — same precedence as BookView.
  const findHTML = useMemo(() => {
    if (!text) return null;
    // Source-language query: ULT/UST stay clean; UGNT uses offset painter
    // (UHB renders via HebrewLine and ignores findHTML).
    if (search && search.sourceQuery.kind !== "english") {
      if (!isSource || !sourceHits || sourceHits.length === 0) return null;
      return renderFindMatchesByOffsets(text, sourceHits, activeRange);
    }
    if (!search?.re) return null;
    const out = renderFindMatchesHTML(text, search.re, activeRange);
    return out.includes("be-find") ? out : null;
  }, [search, sourceHits, text, isSource, activeRange]);

  // Stoplight role sets → render channels. undefined unless a reorder is live,
  // so the common render path is byte-identical to before the feature.
  const roles = useMemo(() => {
    if (!prevHighlights?.size && !nextHighlights?.size) return undefined;
    return { prev: prevHighlights, next: nextHighlights };
  }, [prevHighlights, nextHighlights]);

  const html = useMemo(() => {
    const verseObjects = (content as { verseObjects?: unknown[] } | null)?.verseObjects;
    // Active editable verse: surface paragraph / poetry markers as literal
    // "\p" / "\q1" chips so they can be seen and adjusted in place — same as
    // the rows view active line. Render the verse's OWN objects (not the
    // drifted-composed set) so the contentEditable's textContent matches
    // extractEditableText and the smartEditVerse save diff lines up. Only the
    // active verse gets chips; the rest of the column stays clean.
    //
    // This must win over `findHTML` even while Find is open: this cell stays
    // contentEditable throughout, and findHTML is built from marker-free
    // plain_text, so letting it win here would delete every `\q`/`\p` chip
    // from the DOM a keystroke's save capture reads (#642). Paint find
    // matches onto the chip render instead of substituting it.
    if (isActive && !readOnly && Array.isArray(verseObjects)) {
      // Find marks take precedence over note highlights while the overlay has
      // a hit here. Not cosmetic: a `<mark class="be-hl">` wrapper splits the
      // chip render into separate text runs, and overlayFindMarks refuses to
      // split a match across a run boundary, so a multi-word query spanning a
      // highlighted word would paint nothing at all.
      const findLive = !!findHTML;
      const chipHtml = renderEditableHTML(
        verseObjects,
        findLive ? new Set() : (highlights ?? new Set()),
        findLive ? undefined : roles,
      );
      if (search?.re && (!isSource || search.sourceQuery.kind === "english")) {
        return overlayFindMarks(chipHtml, search.re, activeRange);
      }
      return chipHtml;
    }
    if (findHTML && search?.sourceQuery.kind !== "english") return findHTML;
    // A verse with plain_text but no content tree still paints find
    // highlighting above; only past that point is there nothing to render.
    if (!content) return findHTML;
    if (!Array.isArray(verseObjects)) return findHTML;
    // Compose any drifted-down markers (from the previous verse's
    // trailing `\q1`/`\p` etc.) at the front so the visual break
    // introduces this verse, matching USFM intent.
    // Strip THIS verse's own trailing markers — they drift to the next verse,
    // so rendering them here too would double a text-bearing `\qa` acrostic.
    const body = stripTrailingMarkers(verseObjects);
    const drifted = precedingMarkers && precedingMarkers.length > 0
      ? [...precedingMarkers, ...body]
      : body;
    // Render unconditionally so paragraph / poetry markers turn into
    // visual breaks / indents even without an active highlight set.
    const rendered = renderHighlightedHTML(drifted, findHTML ? new Set() : (highlights ?? new Set()), findHTML ? undefined : roles);
    return search?.re && search.sourceQuery.kind === "english"
      ? overlayFindMarks(rendered, search.re, activeRange)
      : rendered;
  }, [findHTML, content, highlights, precedingMarkers, isActive, readOnly, roles, search, isSource, activeRange]);

  // Resync the editable span when (a) text changes from outside and the user
  // hasn't been typing since, or (b) highlights change. We let the user type
  // freely between resyncs. On first render `lastSetRef.current` is null —
  // treat that as "always write" so the verse paints at mount time. If a
  // draft exists, leave the user's typing alone — only the save flow ever
  // overwrites the DOM during a draft session.
  useEffect(() => {
    if (!elRef.current) return;
    // dirtyRef is the synchronous guard; hasDraft (async state) can still be
    // false in the window right after a keystroke, so a WebSocket-driven prop
    // change could otherwise slip through and wipe the in-progress edit.
    if (hasDraft || dirtyRef.current) return;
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
    // Plain-text mode.
    if (lastSetRef.current === null || dom === lastTextRef.current) {
      elRef.current.textContent = text;
      lastSetRef.current = text;
    }
    lastTextRef.current = text;
  }, [text, html, hasDraft]);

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
  }, [readOnly, rtl, lexiconMap]);

  const setMarkerRef = (node: HTMLSpanElement | null) => {
    if (spanRef) spanRef.current = node;
  };

  // When this is the active/editable verse, the editable render drops the
  // paragraph marker drifted from the previous verse. Put that marker's wrapper
  // class on the contentEditable span itself so the line break / poetry indent
  // that introduces the verse is restored from CSS — the span's text is
  // untouched, so the save diff stays correct.
  const leadingClass =
    isActive && !readOnly ? leadingBreakClass(precedingMarkers) : "";

  // Text-lane check state for this verse (when wired). The tinted underline on
  // the verse marker keeps the checked state visible even with controls hidden.
  const textShade = textCheck ? textCheck.shade(verseNum) : "open";
  const showTextCheck = !!textCheck?.canCheck && !readOnly;

  return (
    <>
    <span
      data-find-cell={`${chapter}-${verseNum}-${bibleVersion}`}
      onClick={() => onSelect(verseNum)}
      // Tint comes from activeVerseTintSx on the column body.
      className={isActive ? (emphasize ? "be-verse-active be-verse-emph" : "be-verse-active") : undefined}
      style={{
        display: "inline",
        borderRadius: 4,
        padding: "1px 2px",
        // RTL only: isolate each verse as its own bidi unit. In the continuous
        // columns flow the bare LTR verse marker ("6:3") otherwise reorders
        // against the neighboring verses' Hebrew runs and lands between the
        // start of this verse and the tail of the previous one. Isolating the
        // verse mirrors how book mode (per-verse blocks) already renders right.
        unicodeBidi: rtl ? "isolate" : undefined,
      }}
    >
      <span
        ref={setMarkerRef}
        className="be-vnum"
        style={{
          fontFamily: "monospace",
          fontSize: 10,
          fontWeight: isRange || emphasize ? 700 : 600,
          color: isRange ? "#014263" : emphasize ? undefined : "#9aa0a6",
          verticalAlign: "1px",
          marginRight: 4,
          borderBottom:
            textShade !== "open" ? `2px solid ${LANE_FILL[textShade].bg}` : undefined,
        }}
      >
        {verseNum === 0 ? "intro" : `${chapter}:${verseLabel}`}
      </span>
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
            counts={verseCommentCounts?.(verseNum) ?? EMPTY_COMMENT_COUNTS}
            onOpen={(el) => onOpenComments(el, verseNum)}
            titleWhenEmpty="Add an internal comment on this verse"
          />
        </Box>
      )}
      {!readOnly && (
        <AlignLinkButton
          targetContent={content}
          sourceContent={sourceContent}
          tooltip={`align verse ${verseNum}`}
          iconSize={14}
          sx={{ p: 0.25, verticalAlign: "-3px" }}
          onClick={(e) => {
            e.stopPropagation();
            onAlign(verseNum);
          }}
        />
      )}
      {showTextCheck && (
        <Tooltip title={`Text — ${textCheck!.attribution(verseNum)}`}>
          <IconButton
            onClick={(e) => {
              e.stopPropagation();
              textCheck!.onToggle(verseNum);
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
      {!readOnly && (onMergeBridge || onSplitBridge) && (
        <VerseBridgeButtons
          verse={verseNum}
          verseEnd={verseEnd ?? null}
          active={isActive}
          hasNextVerse={!!hasNextVerse}
          onMergeBridge={onMergeBridge}
          onSplitBridge={onSplitBridge}
        />
      )}
      {" "}
      {/* Lookback chips for the markers that drifted from the previous verse.
          The active-editable render drops them from the span itself (the save
          diff must match the verse's own objects), so without this the columns
          view showed no sign of them at all — only leadingClass's CSS break. */}
      {isActive && !readOnly && !rtl && (
        <DriftedMarkerBand markers={driftedMarkerTags(precedingMarkers ?? [])} inline />
      )}
      {rtl && lexiconMap ? (
        <span
          style={{
            fontFamily: '"Times New Roman","SBL Hebrew","Cardo",serif',
            fontSize: 21,
            direction: "rtl",
            unicodeBidi: "isolate",
          }}
        >
          <HebrewLine
            verseObjects={(content as { verseObjects?: unknown[] } | null)?.verseObjects}
            lexiconMap={lexiconMap}
            twl={twl}
            verseNum={verseNum}
            highlights={highlights ?? undefined}
            prevHighlights={prevHighlights ?? undefined}
            nextHighlights={nextHighlights ?? undefined}
            findHighlights={findHighlights}
            activeFindKey={activeFindKey}
            fallbackText={text}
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
          onEdit(verseNum, value, base);
          lastTextRef.current = value;
          lastSetRef.current = value;
          // Mark dirty synchronously, ahead of the async draft write, so a
          // parent re-render can't reset the DOM and wipe this keystroke.
          dirtyRef.current = true;
        }}
        // No inline background: activeVerseTintSx must reach this span when
        // it is a poetry/paragraph block (an inline style would override it).
        style={{
          outline: "none",
        }}
        className={leadingClass ? `be-verse-span ${leadingClass}` : "be-verse-span"}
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
              // Drop the draft and force the DOM back to server text. Leave
              // the hydration guard set — hydration is a mount-only concern
              // (a fresh mount gets a fresh ref); re-arming it here would let
              // the next keystroke's draft stomp the live DOM again.
              void drafts.clear(draftKey);
              dirtyRef.current = false;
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
      {isActive && !readOnly && (
        <Tooltip title={`save verse ${verseNum}`}>
          <IconButton
            onClick={(e) => {
              e.stopPropagation();
              // Read the live DOM, not lastTextRef: lastTextRef is reseeded
              // from marker-free `text` in several places (mount, resync,
              // undo) and only the active-editable `onInput` handler ever
              // corrects it to the chip-bearing text. A draft created
              // without an intervening keystroke in this mount (e.g.
              // restored on reload, or AI auto-apply) would otherwise ship a
              // stale, marker-free save even though the DOM itself carries
              // the correct \q/\p chips (#642 defect 1). Mirrors
              // ScriptureColumn's elRef.current?.textContent save read.
              onSave(verseNum, elRef.current?.textContent ?? lastTextRef.current, base);
            }}
            size="small"
            sx={{ display: hasDraft ? "inline-flex" : "none", color: "primary.main", p: 0.25, ml: 0.75, verticalAlign: "-3px" }}
          >
            <SaveIcon sx={{ fontSize: 14 }} />
          </IconButton>
        </Tooltip>
      )}
    </span>
    {" "}
    </>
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
