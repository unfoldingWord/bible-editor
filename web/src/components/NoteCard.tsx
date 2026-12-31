import { lazy, Suspense, memo, useEffect, useMemo, useRef, useState } from "react";
import type { Theme } from "@mui/material";
import {
  Paper,
  Stack,
  Chip,
  IconButton,
  InputAdornment,
  Typography,
  Box,
  TextField,
  Tooltip,
  CircularProgress,
  Dialog,
  DialogTitle,
  DialogContent,
  DialogContentText,
  DialogActions,
  Button,
  Menu,
  MenuItem,
  ListItemText,
  ListSubheader,
  Divider,
  Link,
} from "@mui/material";
import PushPinOutlinedIcon from "@mui/icons-material/PushPinOutlined";
import LightbulbOutlinedIcon from "@mui/icons-material/LightbulbOutlined";
import DeleteOutlineIcon from "@mui/icons-material/DeleteOutline";
import RestoreFromTrashIcon from "@mui/icons-material/RestoreFromTrash";
import AddIcon from "@mui/icons-material/Add";
import DragIndicatorIcon from "@mui/icons-material/DragIndicator";
import ArrowUpwardIcon from "@mui/icons-material/ArrowUpward";
import ArrowDownwardIcon from "@mui/icons-material/ArrowDownward";
import SaveIcon from "@mui/icons-material/Save";
import SaveOutlinedIcon from "@mui/icons-material/SaveOutlined";
import TranslateIcon from "@mui/icons-material/Translate";
import UndoIcon from "@mui/icons-material/Undo";
import AutoAwesomeIcon from "@mui/icons-material/AutoAwesome";
import DescriptionOutlinedIcon from "@mui/icons-material/DescriptionOutlined";
import ArrowDropDownIcon from "@mui/icons-material/ArrowDropDown";
import VisibilityOutlinedIcon from "@mui/icons-material/VisibilityOutlined";
import VisibilityOffOutlinedIcon from "@mui/icons-material/VisibilityOffOutlined";
import FormatBoldIcon from "@mui/icons-material/FormatBold";
import FormatListNumberedIcon from "@mui/icons-material/FormatListNumbered";
import FormatListBulletedIcon from "@mui/icons-material/FormatListBulleted";
import FormatIndentIncreaseIcon from "@mui/icons-material/FormatIndentIncrease";
import FormatIndentDecreaseIcon from "@mui/icons-material/FormatIndentDecrease";
import AutoFixHighOutlinedIcon from "@mui/icons-material/AutoFixHighOutlined";
import YoutubeSearchedForIcon from "@mui/icons-material/YoutubeSearchedFor";
import type { TnRow } from "../sync/api";
import { isReadOnly } from "../sync/api";
import { useCatalogs } from "../hooks/useCatalogs";
import { useNoteTemplates } from "../hooks/useNoteTemplates";
import { CatalogPicker } from "./CatalogPicker";
import { AI_RUNS_ENABLED, AI_RUNS_OFF_TEXT } from "../lib/aiActions";
import { shortSupport } from "../lib/supportReference";
import { TCM, SH } from "../lib/noteTemplates";
import {
  hasLeftNoteVerse,
  isAbandonedBlankStub,
  locationFromHash,
  wouldBlankExistingNote,
  type ActiveLocation,
} from "../lib/noteGuard";
import { drafts, rowKey, draftDirtyBorderSx } from "../sync/drafts";
import { draftGenerationOf } from "../sync/draftSaveState";
import { onOutboxDiscard, onOutboxResult } from "../sync/outbox";
import { rowPatchRelay } from "../sync/rowPatchRelay";
import type { RelayedRowPatch } from "../sync/rowPatchOutcomes";
import { useNoteConflict } from "../hooks/useNoteConflict";
import { TN_TEXT_FIELDS } from "../sync/refusedRowRollback";
import { rebaseRowPin, rowPinBaseline, type RowSubmission } from "../sync/rowEditPin";
import { liveOccurrence } from "../lib/liveOccurrence";
import { TN_PIN_KEYS, tnLocalOf, tnPinOf, tnRawOf, type TnPinRaw, type TnShown } from "../sync/tnEditPin";
import { CommentBadge } from "./CommentBadge";
import type { CommentCounts } from "../lib/commentsIndex";
import { parseNoteSegments, resolveNoteLinkHref } from "../lib/noteLinks";
import type { NoteLinkTarget } from "../lib/noteLinks";
import { NoteLinkPreview, useFollowNoteLink } from "./NoteLinkPreview";
import { directionForText } from "../lib/direction";
import { buildTnRestorePatch } from "../lib/tnRestorePatch";
import type { TranslatedQuote } from "../lib/quoteBuilder";
import {
  continueListOnEnter,
  indentLines,
  isListLine,
  normalizeLists,
  outdentLines,
  tidyLists,
  toggleBold,
  toggleList,
  type FormatResult,
} from "../lib/noteFormat";

const NoteHistoryDialog = lazy(() =>
  import("./NoteHistoryDialog").then((m) => ({ default: m.NoteHistoryDialog })),
);
const MarkdownView = lazy(() =>
  import("./MarkdownView").then((m) => ({ default: m.MarkdownView })),
);

export type DropPosition = "before" | "after";

// #1545 item 5: what a note card's quote box would paint (onLiveQuote).
// `occurrence` only when a translate pick is in play; otherwise the cached
// row's occurrence stands.
export interface LiveNoteQuote {
  quote: string;
  occurrence?: number | null;
}

// The live note fields an AI Suggest request is built from (buildAiLive).
// `occurrence` follows the same rule as LiveNoteQuote (#1556).
export interface AiLiveNote {
  quote: string;
  note: string;
  support_reference: string | null;
  occurrence?: number | null;
}

// Stable zero-counts so an unthreaded note doesn't hand CommentBadge a fresh
// object every render (and so the memo comparator below can compare by value).
const EMPTY_COMMENT_COUNTS: CommentCounts = { openQuestions: 0, notes: 0, total: 0 };

// Transient ring on the arrow a note was just reordered with — mouse clicks
// don't show a :focus-visible ring, so this signals "the note moved, press
// Enter/Space to keep nudging it." Self-clears via ResourceColumn state.
const reorderFlashSx = {
  color: "primary.main",
  bgcolor: "primary.50",
  boxShadow: "0 0 0 2px var(--mui-palette-primary-main, #31ADE3)",
} as const;

interface Props {
  row: TnRow;
  active: boolean;
  // Where the user's focus currently is (chapter/verse), mirrored by
  // ResourceColumn during its own render. Used only by the abandoned-blank-
  // stub discard below to tell "left the verse" apart from "lost focus of
  // the note" — see hasLeftNoteVerse in noteGuard.ts.
  activeLocRef: React.MutableRefObject<ActiveLocation>;
  // Reactive companion to activeLocRef: true while the active location is
  // still within this row's verse. A plain prop (not read from the ref)
  // purely so the mounted-path discard effect below re-fires when the
  // displayed verse changes even in cases where `active` itself doesn't.
  verseActive: boolean;
  // Find-in-notes highlight: when set, every match of the query in the note
  // body is marked (yellow); the `activeMatchOccurrence`-th match is emphasized
  // (orange) and scrolled into view. Null when find is closed / TN scope off.
  findQuery?: { find: string; regex: boolean; caseSensitive: boolean } | null;
  activeMatchOccurrence?: number | null;
  dragging: boolean;
  isDropTarget: boolean;
  // Optimistic local-only apply, fired on every keystroke / chip pick so
  // parent state (e.g. activeQuote-driven highlighting) stays in sync. Does
  // NOT hit the outbox.
  onChange: (patch: Partial<TnRow>) => void;
  // #1545 item 5: display only. The quote (and translate pick) in this card's
  // box when the cached row does not hold it: after a refused or conflicted
  // save the rollback puts the server's quote back in the cache, and while the
  // pin is held behind the row the box's quote is not written there at all
  // (see scheduleQuotePropagate). Shell paints the active note's highlight
  // from it. Null when the cache already matches the box. Nothing that saves,
  // enqueues, rolls back or builds a patch may read it. Must be stable (the
  // memo comparator ignores callbacks).
  onLiveQuote?: (id: string, live: LiveNoteQuote | null) => void;
  // Enqueue a row PATCH. Called once per edit session — at session end
  // (active going false), on manual save, or on unmount. When the patch
  // comes from "switch to v{N}" in the history dialog, opts carries the
  // origin version so the server can mark the new edit_log entry + row
  // column for chip-label purposes. expectedVersion/baseline (#1540) are the
  // server version and values the edit was typed against (its pin), so a save
  // over a newer row 409s into the conflict path instead of overwriting it.
  onSave: (patch: Partial<TnRow>, opts: TnSaveOpts) => void;
  onDelete: (opts?: { blankStub?: boolean }) => void;
  onRestore: () => void;
  onInsertAfter: () => void;
  onFocus?: () => void;
  onGripDragStart: () => void;
  onDragEnd: () => void;
  onCardDragOver: (position: DropPosition) => void;
  onCardDragLeave: () => void;
  onCardDrop: (position: DropPosition) => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  // Identity of the neighbor onMoveUp/onMoveDown would reorder against — data
  // props purely so areNotePropsEqual can detect a stale closure below; never
  // read inside this component. onMoveUp/onMoveDown themselves close over
  // whichever neighbor was current when ResourceColumn last rendered THIS
  // card, so a memo-skipped card (its own props otherwise unchanged) would
  // otherwise keep pointing at a neighbor an arrow-reorder already moved.
  prevNoteId?: string | null;
  nextNoteId?: string | null;
  // The just-reordered arrow to flash a focus ring on ("up"/"down"), or null.
  // Mirrors WordsTable: a mouse reorder keeps focus on the moved card's arrow
  // (Enter/Space repeats) but shows no ring, so this makes that discoverable.
  flashArrow?: "up" | "down" | null;
  // Verse numbers in this chapter, offered in the reference picker so a note
  // can be retargeted to a different verse ("change reference"). Absent/empty
  // => the ref shows as a static label with no picker.
  verseOptions?: number[];
  // Retarget the note. A single verse moves it; a second `verseEnd > verse`
  // makes the reference a bridge ("chapter:verse-verseEnd").
  onChangeVerse?: (verse: number, verseEnd?: number) => void;
  // Hovering the reorder controls (grip / up / down) previews this note's
  // current slot in the scripture stoplight without moving it: fires true on
  // enter, false on leave.
  onReorderHover?: (entering: boolean) => void;
  // Async AI-draft lifecycle. State lives in Shell so the call can
  // survive the card un-focusing / scrolling off-screen. NoteCard is
  // purely presentational w.r.t. AI: shows spinner while pending,
  // pulses briefly when a result lands.
  isAiPending?: boolean;
  aiRecentlyCompletedAt?: number | null;
  // Fires the request. Returns immediately; result lands later via the
  // row patch pipeline. Absent => sparkles is hidden. Carries the LIVE
  // (unsaved) note fields so Shell builds the request from what's on
  // screen rather than the cached row — see buildAiLive below.
  onStartAi?: (live: AiLiveNote) => void;
  // Reported on intersection changes so Shell can decide whether an
  // arriving AI result needs the persistent off-screen toast or just
  // the in-place pulse. Default root (viewport) is good enough for our
  // resource column scroll setup.
  onVisibilityChange?: (rowId: string, isVisible: boolean) => void;
  // Chapter has an active AI pipeline (state from pipelineStore). When true
  // and the row is neither preserved nor a hint, the card is read-only.
  // Preserved or hinted rows stay editable even during a run.
  locked?: boolean;
  // The whole BOOK is locked (server-enforced, no carve-outs). Unlike
  // `locked` above, preserve/hint never override this — those toggles hit
  // POST /api/rows/tn/:id/preserve|/hint, which the server 423s on a locked
  // book, so leaving them enabled would just manufacture failed ops.
  bookLocked?: boolean;
  // Toggle the row's "survive future AI pipeline sweeps" bit. Always
  // available — these are pre-run intent signals, not in-run claims.
  // Fires POST /api/rows/tn/:id/preserve upstream.
  onSetPreserve?: (value: boolean) => void;
  // Toggle the row's "queue as AI-pipeline hint" bit. hint=1 rows are sent
  // to the chapter-wide AI run as directives and are excluded from the
  // sweep until the AI expansion lands. Fires POST /api/rows/tn/:id/hint.
  onSetHint?: (value: boolean) => void;
  // Translate English in the quote field to source-language text via ULT
  // alignment. Returns the derived Hebrew/Greek string, or null if no
  // alignment match was found.
  onTranslateQuote?: (english: string) => TranslatedQuote | null;
  // Quote-builder workflow: the "build from source" button opens a picker
  // popup mounted at Shell level. While the picker is open for this note,
  // quoteBuildMode is true and the button label reflects the selection
  // count. Shell owns the selection state + cancel/commit handlers — the
  // card just opens the picker.
  quoteBuildMode?: boolean;
  quoteBuildSelectionCount?: number;
  onStartQuoteBuild?: () => void;
  // Bumps to a fresh value each time Shell commits a quote-build for THIS
  // note. The picker only opens while the card is active, so the row→quote
  // sync effect is blocked by the open session guard; this signal is the
  // escape hatch (mirrors aiRecentlyCompletedAt) that lands the committed
  // quote in the box. Shell applies the quote to row optimistically before
  // bumping this, so the effect just reads the now-current row.quote.
  quoteBuildAppliedAt?: number | null;
  // Internal-comment thread counts for THIS note row, plus the opener. Both are
  // absent for viewers (the comments API is editor-gated), and the badge is
  // simply not rendered then — a viewer sees no comment affordance at all.
  commentCounts?: CommentCounts;
  onOpenComments?: (anchorEl: HTMLElement) => void;
}

// Notes coming from TSV imports use literal "\n" (two characters) as the
// line-break marker. tcCreate renders those as real newlines; we do the same
// on read, and on save we write back whatever the user typed verbatim. The
// data in D1 transitions to true newlines as users edit.
function tsvToDisplay(s: string | null): string {
  return (s ?? "").replace(/\\n/g, "\n");
}

export interface TnSaveOpts {
  expectedVersion: number;
  baseline: Record<string, unknown>;
  restoredFromVersion?: number;
}

interface SessionSnapshot {
  quote: string;
  note: string;
  support_reference: string | null;
}

// Compile a find query the same way FindReplaceOverlay does: escape literals
// unless in regex mode; case-insensitive unless requested. Invalid regex → null.
function buildNoteFindRegex(q: {
  find: string;
  regex: boolean;
  caseSensitive: boolean;
}): RegExp | null {
  if (!q.find) return null;
  try {
    const pattern = q.regex ? q.find : q.find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(pattern, q.caseSensitive ? "g" : "gi");
  } catch {
    return null;
  }
}

// Read-only render of a note body. This is the DEFAULT display whenever the
// card isn't actively being edited (see the `showReadView` gate at the call
// site below) — plain text, except for two things rendered specially:
//   - a "see how you translated this in [C:V](../CC/VV.md)" markdown link
//     (issue #715) becomes a clickable in-app navigation link;
//   - the ACTIVE find match, if any, highlighted orange ("here I am").
// A real inline block (not a textarea), so it's pixel-accurate and scrolls
// naturally — no overlay alignment games. Clicking anywhere that isn't a link
// swaps to the editable textarea; editing mode always shows the raw markdown
// so the link syntax itself stays editable.
function NoteBodyReadView({
  text,
  book,
  supportRef,
  query,
  activeOccurrence,
  onActivate,
}: {
  text: string;
  book: string;
  supportRef: string | null;
  query: { find: string; regex: boolean; caseSensitive: boolean } | null;
  activeOccurrence: number | null;
  onActivate: () => void;
}) {
  const markRef = useRef<HTMLElement | null>(null);

  // Char range of the active occurrence in the display text. Occurrence index
  // comes from the overlay (computed on the raw body); display/body differ only
  // by `\n` escape ↔ newline, so the Nth match lines up unless a match sits
  // inside an escape — a rare cosmetic edge for the emphasis only.
  const range = useMemo(() => {
    if (!query) return null;
    const re = buildNoteFindRegex(query);
    if (!re || activeOccurrence == null) return null;
    let m: RegExpExecArray | null;
    let i = 0;
    while ((m = re.exec(text)) !== null) {
      if (i === activeOccurrence) return { start: m.index, end: m.index + m[0].length };
      i += 1;
      if (m[0].length === 0) re.lastIndex++;
    }
    return null;
  }, [text, query, activeOccurrence]);

  useEffect(() => {
    markRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [range]);

  // Tokenize the body into text/link segments once per body+book, independent
  // of find state, then overlay the active-match highlight on whichever
  // segment(s) it falls in. A match overlapping a link segment highlights the
  // link as a unit (it stays clickable) rather than splitting it — the two
  // features compose without either regressing the other.
  const followLink = useFollowNoteLink();
  const segments = useMemo(() => parseNoteSegments(text, book), [text, book]);

  const markSx = {
    borderRadius: "2px",
    padding: "0 1px",
    color: "inherit",
    backgroundColor: (t: Theme) => (t.palette.mode === "dark" ? "rgba(251, 146, 60, 0.5)" : "#fb923c"),
    outline: (t: Theme) => `2px solid ${t.palette.mode === "dark" ? "#fb923c" : "#c2410c"}`,
  } as const;

  // At most one segment gets the scroll-target ref, even if the active match
  // spans more than one (e.g. straddling a link boundary) — scrollIntoView
  // only needs one anchor.
  let markAssigned = false;
  const assignMarkRef = () => {
    if (markAssigned) return undefined;
    markAssigned = true;
    return (el: HTMLElement | null) => {
      markRef.current = el;
    };
  };

  const nodes: React.ReactNode[] = segments.map((seg, i) => {
    const overlaps = range != null && seg.start < range.end && range.start < seg.end;
    if (seg.type === "link") {
      return (
        <NoteLinkPreview key={i} target={seg.target} supportRef={supportRef}>
          <Box
            component="span"
            ref={overlaps ? assignMarkRef() : undefined}
            onMouseDown={(e: React.MouseEvent) => {
              // The card's own activation (Paper's onMouseDown -> onFocus, see
              // below) fires on mousedown, before click. On an inactive card
              // that flips `active` true and swaps this read view for the
              // editable textarea (see `showReadView`) — unmounting this very
              // link before its click ever fires, so navigation silently never
              // happens. Stop it here so the card stays put and the click below
              // still lands on a mounted element.
              e.stopPropagation();
            }}
            onClick={(e: React.MouseEvent) => {
              // Don't also let this bubble into the outer Box's onActivate —
              // clicking a link navigates away, it doesn't mean "start editing".
              e.stopPropagation();
              followLink(seg.target);
            }}
            sx={{
              color: "primary.main",
              textDecoration: "underline",
              textDecorationStyle: "dotted",
              textUnderlineOffset: "2px",
              cursor: "pointer",
              "&:hover": { textDecorationStyle: "solid" },
              ...(overlaps ? markSx : null),
            }}
          >
            {seg.text}
          </Box>
        </NoteLinkPreview>
      );
    }
    if (!overlaps) return <span key={i}>{seg.text}</span>;
    const localStart = Math.max(range!.start, seg.start) - seg.start;
    const localEnd = Math.min(range!.end, seg.end) - seg.start;
    return (
      <span key={i}>
        {seg.text.slice(0, localStart)}
        <Box component="mark" ref={assignMarkRef()} sx={markSx}>
          {seg.text.slice(localStart, localEnd)}
        </Box>
        {seg.text.slice(localEnd)}
      </span>
    );
  });

  return (
    <Box
      onMouseDown={(e: React.MouseEvent) => {
        // Fire on mousedown, not click. The Paper ancestor's own onMouseDown
        // (-> onFocus -> active=true) runs in the SAME synthetic event via
        // bubbling, so activation and entering edit mode land in one React
        // batch/commit. Waiting for onClick let the first commit (active
        // true, editingBody still false) unmount this read view — and with
        // it the very element the click was headed for — before the click
        // ever fired, wasting the first click (#725). Link segments above
        // stopPropagation their own onMouseDown, so clicking a link never
        // reaches here and still just navigates.
        if (e.button !== 0) return;
        // preventDefault matters here, not just cosmetically: this mousedown
        // swaps this read-view DOM node out for the textarea (via the
        // active+editingBody commit above), and the effect that focuses the
        // fresh textarea runs synchronously right after. Without
        // preventDefault, the browser's own default mousedown-focus handling
        // — resolved against the ORIGINAL target, which by then no longer
        // exists — blurs the textarea we just focused a couple of
        // milliseconds later (observed via a MutationObserver: focus lands,
        // then a focusout follows within ~2ms, with no JS-visible .blur()
        // call). Suppressing the default action leaves our explicit focus()
        // as the only thing deciding where focus ends up.
        e.preventDefault();
        onActivate();
      }}
      title="click to edit"
      sx={{
        cursor: "text",
        whiteSpace: "pre-wrap",
        overflowWrap: "break-word",
        wordBreak: "break-word",
        minHeight: 56,
        px: "14px",
        py: "8.5px",
        border: "1px solid",
        borderColor: "divider",
        borderRadius: 1,
        fontSize: `calc(15px * var(--be-reading-scale, 1))`,
        lineHeight: 1.55,
        fontFamily: '"Source Serif Pro","Cambria","Times New Roman",serif',
        "&:hover": { borderColor: "text.primary" },
      }}
    >
      {text ? nodes : " "}
    </Box>
  );
}

// Rendered-markdown preview of a note body — the "Preview" toggle's ON state.
// Same click-to-edit chrome as NoteBodyReadView (border, padding, reading
// font) so switching the toggle doesn't jump the card's footprint; unlike
// NoteBodyReadView it does not do find-highlighting (callers gate the toggle
// off whenever a find match is live — see showMarkdownPreview below) and its
// "see how you translated this" links come from react-markdown's own link
// parsing rather than parseNoteSegments (react-markdown hands the `a`
// component only the href, so resolveNoteLinkHref — the href-only sibling of
// parseNoteSegments' target resolution — is what recognizes them here).
// Deliberately no rehype-raw/allowDangerousHtml (mirrors TwArticleDialog):
// note bodies round-trip through TSV/DCS with no sanitization upstream, so
// embedded raw HTML must stay inert rather than execute.
function NoteBodyMarkdownView({
  text,
  book,
  supportRef,
  onActivate,
}: {
  text: string;
  book: string;
  supportRef: string | null;
  onActivate: () => void;
}) {
  const LinkComponent = useMemo(() => {
    function NoteMdLink({ href, children }: { href?: string; children?: React.ReactNode }) {
      const followLink = useFollowNoteLink();
      if (!href) return <>{children}</>;
      const target = resolveNoteLinkHref(href, book);
      if (target) {
        return (
          <NoteLinkPreview target={target} supportRef={supportRef}>
            <Box
              component="span"
              onMouseDown={(e: React.MouseEvent) => e.stopPropagation()}
              onClick={(e: React.MouseEvent) => {
                e.stopPropagation();
                followLink(target);
              }}
              sx={{
                color: "primary.main",
                textDecoration: "underline",
                textDecorationStyle: "dotted",
                textUnderlineOffset: "2px",
                cursor: "pointer",
                "&:hover": { textDecorationStyle: "solid" },
              }}
            >
              {children}
            </Box>
          </NoteLinkPreview>
        );
      }
      // Anything else (rc:// / ta man links, a relative path that isn't one
      // of our own note-link hrefs) renders inert rather than navigable —
      // same rule TwArticleDialog's mdLink applies to non-http(s) hrefs.
      if (/^https?:\/\//.test(href)) {
        return (
          <Link
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            onMouseDown={(e: React.MouseEvent) => e.stopPropagation()}
            onClick={(e: React.MouseEvent) => e.stopPropagation()}
          >
            {children}
          </Link>
        );
      }
      return <>{children}</>;
    }
    return NoteMdLink;
  }, [book, supportRef]);

  return (
    <Box
      onMouseDown={(e: React.MouseEvent) => {
        if (e.button !== 0) return;
        e.preventDefault();
        onActivate();
      }}
      title="click to edit"
      sx={{
        cursor: "text",
        minHeight: 56,
        px: "14px",
        py: "8.5px",
        border: "1px solid",
        borderColor: "divider",
        borderRadius: 1,
        fontSize: `calc(15px * var(--be-reading-scale, 1))`,
        lineHeight: 1.55,
        fontFamily: '"Source Serif Pro","Cambria","Times New Roman",serif',
        "&:hover": { borderColor: "text.primary" },
        "& > :first-of-type": { mt: 0 },
        "& > :last-child": { mb: 0 },
        "& h1": { fontSize: "1.25em", fontWeight: 700, mt: 1, mb: 0.5 },
        "& h2": { fontSize: "1.15em", fontWeight: 700, mt: 1, mb: 0.5 },
        "& h3, & h4, & h5, & h6": { fontSize: "1.05em", fontWeight: 600, mt: 1, mb: 0.5 },
        "& p": { my: 0.75 },
        "& ul, & ol": { pl: 3, my: 0.5 },
        // Outline convention the TN team writes intros in: 1. 2. 3. at the top
        // level, A. B. C. beneath. CommonMark can only store `1.` markers, so
        // the letters exist only in this rendering.
        "& ol ol": { listStyleType: "upper-alpha" },
        "& ol ol ol": { listStyleType: "lower-roman" },
        "& li": { my: 0.25 },
        "& blockquote": {
          borderLeft: "3px solid",
          borderColor: "divider",
          pl: 1.5,
          ml: 0,
          color: "text.secondary",
        },
        "& code": {
          fontFamily: "monospace",
          fontSize: "0.9em",
          bgcolor: "grey.100",
          borderRadius: "3px",
          px: "3px",
        },
        "& hr": { borderColor: "divider" },
      }}
    >
      {text.trim() ? (
        <Suspense fallback={null}>
          <MarkdownView components={{ a: LinkComponent }}>{text}</MarkdownView>
        </Suspense>
      ) : (
        " "
      )}
    </Box>
  );
}

// The clickable footer chip under an event target. MUI renders those as
// role="button" divs; the row-id chip has no role, so its text stays selectable.
function footerChipOf(target: EventTarget): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>('[role="button"]') : null;
}

function NoteCardInner({
  row,
  active,
  activeLocRef,
  verseActive,
  findQuery = null,
  activeMatchOccurrence = null,
  dragging,
  isDropTarget,
  onChange,
  onLiveQuote,
  onSave,
  onDelete,
  onRestore,
  onInsertAfter,
  onFocus,
  onGripDragStart,
  onDragEnd,
  onCardDragOver,
  onCardDragLeave,
  onCardDrop,
  onMoveUp,
  onMoveDown,
  flashArrow,
  verseOptions,
  onChangeVerse,
  onReorderHover,
  isAiPending = false,
  aiRecentlyCompletedAt = null,
  onStartAi,
  onVisibilityChange,
  locked = false,
  bookLocked = false,
  onSetPreserve,
  onSetHint,
  onTranslateQuote,
  quoteBuildMode = false,
  quoteBuildSelectionCount = 0,
  onStartQuoteBuild,
  commentCounts,
  onOpenComments,
  quoteBuildAppliedAt = null,
}: Props) {
  // Two explicit bits drive lock-time behavior now:
  //   - preserve=1: translator marked this row "survive AI runs"
  //   - hint=1:    this row is a stub queued for AI expansion in place
  // Either bit keeps the card editable during a locked chapter. The legacy
  // implicit "kept = updated_by IS NOT NULL" signal is folded into the
  // preserve bit on the server (see rows.ts /keep alias).
  const isPreserved = row.preserve === 1;
  const isHint = row.hint === 1;
  // Trashed: pending deletion until tonight's finalize. The card grays out,
  // drops to the bottom of the verse, and goes inert except for Restore.
  // Folding it into readOnly makes every body input non-interactive and hides
  // the add/delete buttons for free (they already gate on !readOnly).
  const trashed = row.trashed_at != null;
  // A book lock is a hard freeze with no carve-outs — bookLocked short-
  // circuits ahead of the preserve/hint check so a Preserved/Hinted row
  // doesn't stay editable during a book lock the way it does during a
  // chapter lock.
  const readOnly = trashed || bookLocked || (locked && !isPreserved && !isHint);
  const [quote, setQuote] = useState(tsvToDisplay(row.quote));
  const [note, setNote] = useState(tsvToDisplay(row.note));
  // Body display: an INACTIVE card (not the one the user is focused on) shows
  // the read view — plain text, with any see-how-you-translated-this link
  // rendered as clickable navigation (issue #715) — until the user clicks in,
  // which flips this to true and swaps in the editable textarea. The ACTIVE
  // card shows the textarea directly (so "add note" → type still works with
  // no extra click) UNLESS a find match is live on it, matching the read view
  // used to be gated on before this note gained links. See `showReadView`
  // near the render call below for the combined condition.
  const noteTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [editingBody, setEditingBody] = useState(false);
  // "Preview" toggle: renders the note body as actual markdown (headings,
  // lists, bold, the "see how you translated this" link) instead of the
  // plain-text/find-highlight read view. Defaults ON for chapter/book intro
  // rows (verse 0) — those bodies are prose written in real Markdown, the uW
  // book/chapter-intro convention (`# heading`, blank-line paragraphs,
  // numbered outlines) — and OFF for ordinary verse notes, which are usually
  // short and actively edited. Manual toggle either way; computed once at
  // mount rather than re-derived, so retargeting an already-open note to a
  // different verse (onChangeVerse) doesn't yank the toggle out from under
  // the user mid-session.
  const [previewMode, setPreviewMode] = useState(row.verse === 0);
  // A new find target (different occurrence / note) always returns to the read
  // view so the highlight shows; clicking sets editingBody back to true.
  useEffect(() => {
    setEditingBody(false);
  }, [activeMatchOccurrence, row.id]);
  // Leaving the note (session end) reverts it to the read view, so revisiting
  // shows any link as clickable again instead of leaving it stuck as a raw-
  // markdown textarea forever after the first edit.
  useEffect(() => {
    if (!active) setEditingBody(false);
  }, [active]);
  // When the user clicks the read view to edit, focus the now-shown textarea
  // and put the caret at the end.
  useEffect(() => {
    if (!editingBody) return;
    const ta = noteTextareaRef.current;
    if (ta) {
      ta.focus();
      const len = ta.value.length;
      ta.setSelectionRange(len, len);
    }
  }, [editingBody]);
  // Toolbar / key-driven formatting: compute the new text from the live
  // textarea selection, push it through the same state + pendingRef path a
  // keystroke uses, then restore the caret once React has re-rendered the
  // value (setting it synchronously would be clobbered by the controlled
  // input's own update).
  const pendingSelRef = useRef<{ start: number; end: number } | null>(null);
  const applyFormat = (
    fn: (value: string, selStart: number, selEnd: number) => FormatResult | null,
  ) => {
    const ta = noteTextareaRef.current;
    if (!ta || readOnly) return false;
    const result = fn(ta.value, ta.selectionStart, ta.selectionEnd);
    if (!result) return false;
    if (result.value === ta.value) {
      // No text change means no re-render, so the [note] effect below would
      // never fire and a stashed selection would misplace the caret on the
      // next keystroke. Callers treat false as "let the default happen".
      ta.setSelectionRange(result.selStart, result.selEnd);
      return false;
    }
    setNote(result.value);
    pendingRef.current = { ...pendingRef.current, note: result.value };
    pendingSelRef.current = { start: result.selStart, end: result.selEnd };
    return true;
  };
  useEffect(() => {
    const sel = pendingSelRef.current;
    const ta = noteTextareaRef.current;
    if (!sel || !ta) return;
    pendingSelRef.current = null;
    ta.focus();
    ta.setSelectionRange(sel.start, sel.end);
  }, [note]);
  const [supportRef, setSupportRef] = useState<string | null>(row.support_reference);
  // Occurrence the translate button picked for its quote (#1475), not yet
  // saved; null means "no edit, keep the row's own". Only the translate button
  // sets it — the quote builder and history restore save occurrence themselves.
  // It is tied to the quote it was computed for: once the Quote box holds
  // anything else (a hand edit, a cleared box, a fallback translate with no
  // occurrence), the pick no longer applies and the row keeps its own.
  const [occurrenceEdit, setOccurrenceEdit] = useState<{ quote: string; occurrence: number } | null>(null);
  const pickedOccurrence =
    occurrenceEdit !== null && occurrenceEdit.quote === quote ? occurrenceEdit.occurrence : null;
  // Read by the quote-propagate timer; written during render like quoteRef.
  const occurrenceEditRef = useRef(occurrenceEdit);
  occurrenceEditRef.current = occurrenceEdit;
  // "See how" link targets in the body, one per distinct verse. Clicking the
  // card to read it switches the body to the editor, where the links (and
  // their hover preview) are gone; the footer's look-back icon keeps the
  // preview reachable while editing.
  const followLink = useFollowNoteLink();
  const seeHowTargets = useMemo(() => {
    const seen = new Set<string>();
    const out: NoteLinkTarget[] = [];
    for (const seg of parseNoteSegments(note, row.book)) {
      if (seg.type !== "link") continue;
      const key = `${seg.target.book}/${seg.target.chapter}/${seg.target.verse}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(seg.target);
    }
    return out;
  }, [note, row.book]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [aiConfirmOpen, setAiConfirmOpen] = useState(false);
  // Open when a save would blank out a previously-substantive note; see the
  // guard in flushPending. Routes the user to delete-or-restore rather than
  // letting the blank note through. It is not "export-invalid": DCS's validator
  // reports a blank Note column at severity="warning" and exits 0, so the row
  // publishes to Door43 and nothing downstream catches it — which is precisely
  // why this dialog is the real protection. Matches the copy it presents (below)
  // and the header note in web/src/lib/noteGuard.ts.
  const [blankNoteConfirmOpen, setBlankNoteConfirmOpen] = useState(false);
  // Template dropdown anchor (only used when a support ref has >1 variant) and
  // the body staged for the "replace existing note?" confirm dialog.
  const [templateMenuAnchor, setTemplateMenuAnchor] = useState<HTMLElement | null>(null);
  const [templateConfirmBody, setTemplateConfirmBody] = useState<string | null>(null);
  // Reference (verse) picker anchor — opened from the ref_raw label. `refSpanMode`
  // swaps the menu from the single-verse list into the "extend through" picker
  // that turns the reference into a bridge; reset whenever the menu closes.
  const [refMenuAnchor, setRefMenuAnchor] = useState<HTMLElement | null>(null);
  const [refSpanMode, setRefSpanMode] = useState(false);

  // Baseline of the last server-confirmed content. stashEdit() optimistically
  // re-spreads row.{quote,note,support_reference} on every keystroke (so a
  // mid-session remount can recover live typing from props), which would
  // otherwise defeat the diff below — local state and "row" would tick in
  // lockstep and hasRowDiff would never go true. Pinning the baseline to
  // version means it only rebases on a real server confirmation (PATCH 200,
  // restore, AI completion, or WS row.upserted), all of which bump version.
  // The rebase (below the draft hydration) must happen during render: the
  // diff further down (rowDiff) reads savedRef in this same render. An effect
  // would rebase only after this render had already diffed against the old
  // baseline.
  //
  // #1540: savedRef is a PIN (rowEditPin.ts, as for tq/twl since #1115). It
  // used to follow every new row.version unconditionally, so text on screen
  // that was older than the row (a session open while another editor saved, a
  // restored draft) diffed as a fresh edit and saved over the newer version
  // with a valid If-Match. It now moves only by rebaseRowPin's rules, below
  // the draft hydration.
  // Held in state so the render-time rebase stays pure (StrictMode replays a
  // render; a ref moved by the first pass would make the replay skip the
  // matching local-field updates). savedRef mirrors it for the handlers,
  // effects and timers that read it, and repin() moves both.
  const [pinState, setPinState] = useState<TnPinRaw>(() => tnRawOf(row));
  const savedRef = useRef<TnPinRaw>(pinState);
  savedRef.current = pinState;
  const repin = (next: TnPinRaw) => {
    savedRef.current = next;
    setPinState(next);
  };
  // The newest server row this card has seen, captured on the first render of
  // each version: later same-version renders can carry this card's own
  // optimistic quote (stashEdit / the quote propagate), which must never
  // become a pin.
  const serverRowRef = useRef<TnPinRaw>(tnRawOf(row));
  if (row.version !== serverRowRef.current.version) serverRowRef.current = tnRawOf(row);
  // What the last Save sent (rowEditPin.ts RowSubmission).
  const submittedRef = useRef<RowSubmission | null>(null);
  const [savePendingVersion, setSavePendingVersion] = useState<number | null>(null);
  // Drop the translate pick once the server-confirmed baseline holds it, so a
  // later occurrence change from elsewhere (quote builder, another user) isn't
  // read as this card's unsaved edit and reverted on the next save.
  useEffect(() => {
    if (occurrenceEdit !== null && (savedRef.current.occurrence ?? 1) === occurrenceEdit.occurrence) {
      setOccurrenceEdit(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [row.version]);
  // Clear the in-flight gate once the server-confirmed version moves past
  // the one we saved against.
  useEffect(() => {
    if (savePendingVersion !== null && row.version > savePendingVersion) {
      setSavePendingVersion(null);
    }
  }, [row.version, savePendingVersion]);
  // #1545: a save of this note in the conflict prompt keeps Save and Undo
  // off until it is resolved from the SyncStatusBar or discarded, even when
  // the cached version moves meanwhile (the conflict rollback copies the
  // server's version in; so does a push of the other editor's save). Undo
  // there would show the server's text while the op still holds this card's,
  // and Resolve would then re-send it.
  const conflictOpen = useNoteConflict(row.book, row.id);
  // A text save of this note refused (chapter locked, or failed for good) or
  // discarded leaves the outbox without landing, so no version bump may ever
  // clear the gate.
  // Mirrors usePinnedRowEdit's settle for tq/twl. A move or reorder is not
  // what the gate waits on. (The server lets tn text PATCHes through an AI
  // run, rows.ts, so "locked" is the tq/twl shape kept for symmetry.)
  // Also when another tab drained or discarded it (rowPatchRelay, #1545
  // item 4).
  useEffect(() => {
    const mine = (op: RelayedRowPatch) =>
      op.action === "patch" &&
      op.target.kind === "row" &&
      op.target.rowKind === "tn" &&
      op.target.id === row.id &&
      op.target.book === row.book &&
      typeof op.patch?.verse !== "number" &&
      TN_TEXT_FIELDS.some((k) => k in (op.patch ?? {}));
    const offResult = onOutboxResult((op, result) => {
      // A permanent refusal ("fatal") or a retry out of attempts parks the op
      // as failed: the outbox announces it with status "failed" already
      // persisted. It sits in the refused list, so Save is free again.
      if ((result.kind === "locked" || op.status === "failed") && mine(op)) setSavePendingVersion(null);
    });
    const offDiscard = onOutboxDiscard((op) => {
      if (mine(op)) setSavePendingVersion(null);
    });
    const offRelay = rowPatchRelay.on((o) => {
      if (o.kind !== "conflict" && o.own && mine(o.op)) setSavePendingVersion(null);
    });
    return () => {
      offResult();
      offDiscard();
      offRelay();
    };
  }, [row.id, row.book]);
  const saveBlocked = savePendingVersion !== null || conflictOpen;

  // Session model: when this card becomes active, snapshot the current
  // committed values so undo can revert to "what it was when I started
  // editing". Pending patches accumulate here and flush on manual save,
  // session end, or unmount. On manual save the snapshot rebases to the
  // saved state so the chip's "*" reflects "unsaved since last save".
  //
  // Backed by state (drives re-renders so the chip clears its dirty
  // asterisk) with a mirrored ref for the unmount cleanup, which runs
  // after the component is gone and can't read state from closure.
  const sessionSnapshotRef = useRef<SessionSnapshot | null>(null);
  const setSessionSnapshot = (next: SessionSnapshot | null) => {
    sessionSnapshotRef.current = next;
  };
  const pendingRef = useRef<Partial<TnRow>>({});

  // The quote field drives the scripture highlight (Shell reads the active
  // note's quote out of chapter state). Propagate quote edits to the parent
  // on a short debounce instead of on every keystroke, so typing stays local
  // to this card — every keystroke used to rebuild the whole chapter payload
  // and re-render the entire app. quoteRef mirrors the latest local value so
  // the timer always flushes the final text, even if an undo / template /
  // translate set the quote through another path before it fires. The note
  // BODY drives nothing outside this card, so it never propagates (it persists
  // via the draft store and saves through flushPending). Also read by the
  // blank-stub discard; written during render for the reason given at the
  // unmount refs below.
  const quoteRef = useRef(quote);
  quoteRef.current = quote;
  const quotePropagateTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A translate pick only holds for its own quote: once the box holds
  // something else, put the parent row (highlight, AI) back on the saved
  // occurrence, matching what Save will send.
  const liveQuoteOf = (q: string): LiveNoteQuote => {
    const occurrence = liveOccurrence(occurrenceEditRef.current, q, savedRef.current.occurrence);
    return occurrence === undefined ? { quote: q } : { quote: q, occurrence };
  };
  // Typing in the quote box: the timer below settles the highlight, so the
  // live-quote effect waits for it.
  const quoteTypingRef = useRef(false);
  // Whether this card last published a live quote (onLiveQuote), so an
  // inactive card does not touch Shell's state.
  const livePublishedRef = useRef(false);
  const publishLiveQuote = (live: LiveNoteQuote | null) => {
    if (!live && !livePublishedRef.current) return;
    livePublishedRef.current = live !== null;
    onLiveQuote?.(row.id, live);
  };
  const scheduleQuotePropagate = () => {
    quoteTypingRef.current = true;
    if (quotePropagateTimer.current !== null) clearTimeout(quotePropagateTimer.current);
    quotePropagateTimer.current = setTimeout(() => {
      quotePropagateTimer.current = null;
      quoteTypingRef.current = false;
      // #1545 item 5: while the pin is held behind the row, the cached row
      // holds the server's newer values; typing written into it at that
      // version would let a remount re-pin onto it (local equals row), read
      // as saved and drop the draft. Paint the highlight from the box instead.
      if (pinHeld()) publishLiveQuote(liveQuoteOf(quoteRef.current));
      else onChange(liveQuoteOf(quoteRef.current));
    }, 200);
  };
  useEffect(
    () => () => {
      if (quotePropagateTimer.current !== null) clearTimeout(quotePropagateTimer.current);
    },
    [],
  );

  const paperRef = useRef<HTMLDivElement | null>(null);
  const catalogs = useCatalogs();
  const noteTemplates = useNoteTemplates();

  const positionFromEvent = (e: React.DragEvent): DropPosition => {
    const rect = paperRef.current?.getBoundingClientRect();
    if (!rect) return "after";
    return e.clientY < rect.top + rect.height / 2 ? "before" : "after";
  };

  // Re-sync from the server-confirmed row, but only when no session is in
  // progress. While a session is open, the local fields are the source of
  // truth (a server response landing mid-session would otherwise clobber
  // the user's unsaved edits). Also skip a field that stashEdit() has an
  // un-flushed pick for (pendingRef) even with no session open — a stash
  // survives a deactivate, and an unrelated version bump elsewhere (e.g.
  // an AI-suggest save landing after the user wandered off) must not stamp
  // that pending pick back to the server's stale value.
  //
  // #1540: also skip while the pin is held behind the row (rebaseRowPin kept
  // it: the local text must stay exactly as typed so Save reaches the conflict
  // path) and for a field that differs from the pin (unsaved typing, e.g. a
  // restored draft on an inactive card). A version change already moved every
  // untouched field in the render-time rebase.
  const pinHeld = () => savedRef.current.version !== serverRowRef.current.version;
  // #1545 item 5: the active card's highlight follows its box. When the cache
  // moves away from the box (a refused or conflicted save's rollback, a push
  // under kept typing, a draft restored over a held pin), publish the box's
  // quote; clear it once the cache matches again, on deactivate and unmount.
  // Typing waits for the quote timer (it writes the cache or, while held,
  // publishes), so a keystroke never re-renders Shell.
  useEffect(() => {
    if (!active) {
      publishLiveQuote(null);
      return;
    }
    if (quoteTypingRef.current) return;
    const live = liveQuoteOf(quote);
    const cached =
      live.quote === tsvToDisplay(row.quote) &&
      (live.occurrence === undefined || live.occurrence === row.occurrence);
    publishLiveQuote(cached ? null : live);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, quote, occurrenceEdit, row.quote, row.occurrence]);
  useEffect(
    () => () => publishLiveQuote(null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [row.id],
  );
  useEffect(() => {
    if (sessionSnapshotRef.current !== null) return;
    if ("quote" in pendingRef.current) return;
    if (pinHeld() || quote !== tsvToDisplay(savedRef.current.quote)) return;
    setQuote(tsvToDisplay(row.quote));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [row.id, row.version, row.quote]);
  useEffect(() => {
    if (sessionSnapshotRef.current !== null) return;
    if ("note" in pendingRef.current) return;
    if (pinHeld() || note !== tsvToDisplay(savedRef.current.note)) return;
    setNote(tsvToDisplay(row.note));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [row.id, row.version, row.note]);
  useEffect(() => {
    if (sessionSnapshotRef.current !== null) return;
    if ("support_reference" in pendingRef.current) return;
    if (pinHeld() || supportRef !== savedRef.current.support_reference) return;
    setSupportRef(row.support_reference);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [row.id, row.version, row.support_reference]);

  // Restore unsaved typing on first mount. If a draft exists for this row,
  // overwrite local state from its patch — otherwise the user's typing
  // would be lost the first time they navigate away from this note.
  // Guarded by a ref so subsequent re-renders don't keep clobbering the
  // live state with a now-stale snapshot.
  // Flips true once the on-mount draft lookup resolves (draft or not). The
  // draft-write effect gates its *clear* branch on this so a freshly-remounted
  // card — whose state hasn't rehydrated yet — can't wipe the very draft we're
  // about to read.
  const [hydrated, setHydrated] = useState(false);
  // Distinct from `hydrated`, which means only "the draft lookup was attempted"
  // — it is deliberately set true on IndexedDB failure too, so the draft-write
  // effect's clear branch can still fire. That is fine for a write, but it must
  // never authorize a DELETE: if the read threw, empty local state is not
  // evidence that no draft exists, and the blank-stub auto-discard would bin a
  // row whose unsaved typing we simply failed to load. Only the success path
  // sets this, so a transient IndexedDB error just leaves the stub in place.
  const [draftReadOk, setDraftReadOk] = useState(false);
  const hydratedFromDraftRef = useRef(false);
  // The draft this card restored on mount, if any (#1549): a clean card or an
  // Undo may delete it, but not a draft another tab wrote since.
  const restoredDraftGenRef = useRef<string | undefined>(undefined);

  // #1540: follow the server when the cached row's version moves, but only
  // where it cannot overwrite kept typing (rebaseRowPin): an untouched field
  // takes the server's value even while a session is open; a field typed in
  // that the server also changed keeps the old pin, so its Save goes out
  // against the version it was typed against and 409s into the conflict
  // prompt. Waits for the draft read, so a restored draft is judged against
  // the pin it was typed on. Adjusted during render so no frame diffs against
  // a stale pin.
  if (hydrated && serverRowRef.current.version !== pinState.version) {
    const pin = tnPinOf(pinState);
    const next = rebaseRowPin({
      pin,
      row: tnPinOf(serverRowRef.current),
      local: tnLocalOf({ quote, note, supportRef, pickedOccurrence }, pin),
      submitted: submittedRef.current,
      keys: TN_PIN_KEYS,
    });
    if (next) {
      setPinState(serverRowRef.current);
      if (next.local.quote !== quote) setQuote(next.local.quote);
      if (next.local.note !== note) setNote(next.local.note);
      if (next.local.support_reference !== supportRef) setSupportRef(next.local.support_reference);
    }
  }

  useEffect(() => {
    if (hydratedFromDraftRef.current) return;
    void drafts.get(rowKey("tn", row.book, row.id)).then((rec) => {
      if (hydratedFromDraftRef.current) return;
      hydratedFromDraftRef.current = true;
      setDraftReadOk(true);
      if (rec) restoredDraftGenRef.current = draftGenerationOf(rec);
      const payload = rec?.payload as
        | {
            patch?: Partial<TnRow>;
            baseline?: {
              quote: string | null;
              note: string | null;
              support_reference: string | null;
              occurrence?: number | null;
            };
          }
        | undefined;
      const patch = payload?.patch;
      setHydrated(true);
      if (!patch) return;
      // Restore the server baseline this draft was diffed against. Optimistic
      // applyLocalRowPatch() edits land in the cached row at an unchanged
      // version, so a no-refetch remount (e.g. pin toggle reshaping the column)
      // would otherwise initialise savedRef from that polluted row and compute
      // hasRowDiff=false — the card looks saved, the Save button disables, and
      // the draft-write effect clears the draft, stranding the edit in volatile
      // state. Pinning savedRef to the persisted baseline keeps the dirty chip /
      // Save button honest.
      const baseline = payload?.baseline;
      if (baseline) {
        repin({
          quote: baseline.quote,
          note: baseline.note,
          support_reference: baseline.support_reference,
          // Drafts written before #1475 carry no occurrence baseline.
          occurrence: baseline.occurrence !== undefined ? baseline.occurrence : savedRef.current.occurrence,
          version: rec?.expectedVersion ?? savedRef.current.version,
        });
      }
      if (typeof patch.quote === "string") setQuote(tsvToDisplay(patch.quote));
      if (typeof patch.note === "string") setNote(tsvToDisplay(patch.note));
      if ("support_reference" in patch) {
        setSupportRef((patch.support_reference as string | null) ?? null);
      }
      if (typeof patch.occurrence === "number") {
        const pickQuote = typeof patch.quote === "string" ? patch.quote : savedRef.current.quote;
        setOccurrenceEdit({ quote: tsvToDisplay(pickQuote), occurrence: patch.occurrence });
      }
    }).catch(() => {
      // An IndexedDB read failure must still flip `hydrated` true — otherwise
      // the draft-write effect's clear branch never fires and a reverted draft
      // keeps nagging. We just skip restoring any persisted draft (the card
      // falls back to the server row, and live editing still works).
      if (hydratedFromDraftRef.current) return;
      hydratedFromDraftRef.current = true;
      setHydrated(true);
    });
  }, [row.id, row.book]);

  // Session entry/exit. Snapshot is taken on active=false→true with the
  // values currently in local state (which may differ from the row if a
  // draft was hydrated). On deactivate we just clear the snapshot — no
  // PATCH fires until the user clicks Save. Edits survive in the drafts
  // store across mount/unmount, so leaving an active card doesn't lose
  // typing.
  useEffect(() => {
    if (active) {
      if (sessionSnapshotRef.current === null) {
        setSessionSnapshot({ quote, note, support_reference: supportRef });
      }
    } else if (sessionSnapshotRef.current !== null) {
      setSessionSnapshot(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // Save the diff between local state and the saved row. We don't rely on
  // pendingRef anymore — a deactivate→reactivate cycle, or a draft
  // restored from IndexedDB on mount, can leave the local state differing
  // from row without any in-session stashEdit() history. Recomputing from
  // local-vs-row props makes the save button work in those cases too.
  // The picker / NoteCard JSX still call stashEdit() for the
  // applyLocalRowPatch side-effect (parents need the live preview), but
  // we no longer use pendingRef as the source of truth for what to PATCH.
  const flushPending = () => {
    const patch: Partial<TnRow> = {};
    const savedQuote = savedRef.current.quote ?? "";
    const savedNote = savedRef.current.note ?? "";
    // We send raw TSV (with literal \n escapes) so the server / DCS
    // round-trip stays stable. tsvToDisplay flips them to real newlines
    // for the UI; reverse here.
    const localQuote = quote.replace(/\n/g, "\\n");
    const localNote = note.replace(/\n/g, "\\n");
    if (localQuote !== savedQuote) patch.quote = localQuote;
    if (localNote !== savedNote) patch.note = localNote;
    if (supportRef !== savedRef.current.support_reference) patch.support_reference = supportRef;
    if (pickedOccurrence !== null && pickedOccurrence !== (savedRef.current.occurrence ?? 1)) {
      patch.occurrence = pickedOccurrence;
    }
    pendingRef.current = {};
    if (Object.keys(patch).length === 0) return;
    // Refuse to silently persist a note whose substantive body was blanked.
    // An empty note exports to DCS and PUBLISHES — the validator warns on a
    // blank Note but exits 0, so nothing downstream catches it — and blanking is
    // almost always an accidental select-all+delete rather than an intent to
    // erase. See NUM 22:10 v4→v5.
    // Surface it instead: the edit stays dirty (draft-backed, orange chip) and
    // the dialog routes the user to the correct action (delete the note, or
    // restore its text). We block the whole flush, not just the note field, so
    // a co-edited quote can't slip through while the note sits invalidly blank.
    if ("note" in patch && wouldBlankExistingNote(savedNote, patch.note)) {
      setBlankNoteConfirmOpen(true);
      return;
    }
    // Gate further Save clicks until the cached row's version moves. Without
    // this, double-clicking Save before the server responds enqueues two
    // PATCHes with the same If-Match, the second of which lands as a phantom
    // 409. The row's version, not the pin's: a pin held behind the row would
    // read as "already moved past" and open the gate at once.
    setSavePendingVersion(row.version);
    // #1540: If-Match is the pin's version and the conflict baseline the pin's
    // values, never the cached row's (it may be newer than what was typed on).
    const pin = tnPinOf(savedRef.current);
    submittedRef.current = {
      version: pin.version,
      rowVersion: row.version,
      shown: shownOfPatch(patch),
    };
    onSave(patch, { expectedVersion: pin.version, baseline: rowPinBaseline(pin, patch as Partial<TnShown>) });
    // Rebase the snapshot so the chip stops showing "*" after a manual
    // save and a follow-up Undo reverts to the just-saved state.
    if (sessionSnapshotRef.current !== null) {
      setSessionSnapshot({ quote, note, support_reference: supportRef });
    }
  };

  // A patch's fields in the pin's display form (RowSubmission.shown).
  const shownOfPatch = (patch: Partial<TnRow>) => {
    const out: Record<string, string | number | null> = {};
    if (typeof patch.quote === "string") out.quote = tsvToDisplay(patch.quote);
    if (typeof patch.note === "string") out.note = tsvToDisplay(patch.note);
    if ("support_reference" in patch) out.support_reference = patch.support_reference ?? null;
    if (typeof patch.occurrence === "number") out.occurrence = patch.occurrence;
    return out;
  };

  const stashEdit = (patch: Partial<TnRow>) => {
    pendingRef.current = { ...pendingRef.current, ...patch };
    // Optimistic local apply so the parent's data.tn reflects the live
    // value. Required so a mid-session remount (e.g. pin toggle reshaping
    // the resource column) doesn't initialise the next instance from a
    // stale row prop — that would freeze the display at pre-edit content
    // even after the save lands as v(n+1).
    // #1554: not while the pin is held behind the row, for the reason the
    // quote timer gives (#1545 item 5): the pick written into the newer row
    // would let a remount re-pin onto it and drop the draft. The card shows
    // the pick from its own state, the highlight follows a translate pick
    // through onLiveQuote, and the draft store carries it across a remount.
    if (!pinHeld()) onChange(patch);
  };

  // Revert to the LAST SAVED row state — drops every unsaved keystroke
  // since the row landed on the server. We compare against savedRef
  // (not row props, which carry mid-typing optimistic values from
  // stashEdit) so Undo reaches the actual last-saved content, not the
  // dirty value the user just typed. Also clears the draft store so
  // the orange border / unsaved-toasts forget about this row.
  const handleUndo = () => {
    // #1540: a pin held behind the row (kept typing the server also changed)
    // undoes to the newest server text, not the older pinned text: putting the
    // pin's values into the newer cached row would let the next rebase adopt
    // them as that version's server values.
    if (savedRef.current.version !== serverRowRef.current.version) {
      repin(serverRowRef.current);
    }
    submittedRef.current = null;
    const savedQuote = savedRef.current.quote;
    const savedSupportRef = savedRef.current.support_reference;
    const rowQuote = tsvToDisplay(savedQuote);
    const rowNote = tsvToDisplay(savedRef.current.note);
    setQuote(rowQuote);
    setNote(rowNote);
    setSupportRef(savedSupportRef);
    setOccurrenceEdit(null);
    pendingRef.current = {};
    // Re-baseline the session snapshot to the saved state so a follow-up
    // edit produces a fresh hasNetChanges signal rather than thinking
    // the user is undoing the previous undo.
    if (sessionSnapshotRef.current !== null) {
      setSessionSnapshot({
        quote: rowQuote,
        note: rowNote,
        support_reference: savedSupportRef,
      });
    }
    // Only a draft this card owns (#1549): another tab's typing on this row stays.
    void drafts.clearOwn(draftKey, restoredDraftGenRef.current);
    onChange({
      quote: savedQuote,
      note: savedRef.current.note,
      support_reference: savedSupportRef,
      occurrence: savedRef.current.occurrence,
    });
  };

  const handleDelete = (opts?: { blankStub?: boolean }) => {
    pendingRef.current = {};
    setSessionSnapshot(null);
    // Drop any draft so the delete doesn't get followed by a phantom save
    // from a still-dirty buffer.
    void drafts.clear(rowKey("tn", row.book, row.id));
    onDelete(opts);
  };

  // Discard an abandoned blank stub. "Add note" mints a row with note:"" so the
  // user has something to type into, and neither blank-note guard covers it (see
  // isAbandonedBlankStub) — so clicking Add note and then clicking away used to
  // leave a permanently empty row in D1 that exports to DCS as a blank tn line.
  // onDelete routes to Shell's handleTrashNote, a reversible soft-delete that
  // stays visible in the trash UI, so an accidental discard is recoverable and
  // the user can just click Add note again. discardedRef keeps it to one call.
  //
  // Scoped to LEAVING THE VERSE (or chapter), not to merely losing focus of the
  // note. Losing focus alone used to be the trigger, which trashed a stub the
  // instant the user clicked anywhere else on the page — including clicking
  // elsewhere on the SAME verse to copy some text. hasLeftNoteVerse (see
  // noteGuard.ts) reads activeLocRef, which ResourceColumn keeps pointed at the
  // user's current chapter/verse, and gates the discard on that instead. One
  // known gap remains by design: a remount that leaves activeLocRef unchanged
  // (e.g. toggling the "pin" layout, which reshapes the resource column without
  // moving the user's focus) must NOT discard — the two effects below both
  // check hasLeftNoteVerse for exactly that reason. Navigating to the SAME
  // verse NUMBER in a different chapter still counts as leaving (chapter is
  // compared too).
  //
  // Cards are keyed by row id in ResourceColumn (`<Fragment key={r.id}>`), so
  // React never reuses this instance for a different row and one ref per mount
  // is exactly one ref per row.
  //
  // wasActiveRef is load-bearing, not a micro-optimisation. `active` is
  // `r.id === activeNoteId`, so it is false for EVERY card on first render —
  // without this latch the trigger is "a blank stub mounted", not "the user
  // abandoned one", and merely opening a chapter trashes every blank stub in
  // it. Measured: with the latch removed, navigating to a chapter fired the
  // trash request with no user action at all. The dangerous case is a stub
  // another translator is typing into right now: their text lives only in
  // their local state + their own IndexedDB draft, so the row really is blank
  // in D1 and BLANK_STUB_CLAUSE cannot save it — a second viewer would bin the
  // note mid-sentence. Only discard a card this user activated and then left.
  // Written during render, for the reason given at the unmount refs below.
  const wasActiveRef = useRef(false);
  if (active) wasActiveRef.current = true;
  const discardedRef = useRef(false);

  // Mirrored refs for the unmount cleanup below, which fires after the
  // component is gone and can't read live state/props from closure — only
  // whatever was captured at effect-creation time (mount, since its deps are
  // []).
  //
  // These, discardIfAbandonedStubRef, wasActiveRef and quoteRef are written
  // during render, and left that way on purpose (#1011). Every reader runs
  // after a commit: the discard is called only from passive effects (the
  // MOUNTED-path effect and the unmount cleanup below), and quoteRef's other
  // reader is a timer. So a useLayoutEffect write would deliver the same
  // values, and would also keep a render React throws away from leaking in.
  // They were not moved because this path deletes a note when it misjudges
  // (see wasActiveRef) and the move buys nothing on this tree: no
  // startTransition / useDeferredValue is in use, so a render of this card
  // that React throws away is StrictMode's dev replay or React's one retry
  // after a render error, and both re-render with the same props. A lazy()
  // child that suspends throws away only the render inside its own Suspense
  // boundary, and this card sits above both boundaries in its subtree (they
  // wrap only NoteBodyMarkdownView's MarkdownView and NoteHistoryDialog), not
  // inside one. Revisit if concurrent rendering
  // arrives (e.g. a React 19 upgrade).
  const noteAtUnmountRef = useRef(note);
  noteAtUnmountRef.current = note;
  const supportRefAtUnmountRef = useRef(supportRef);
  supportRefAtUnmountRef.current = supportRef;
  const draftReadOkAtUnmountRef = useRef(draftReadOk);
  draftReadOkAtUnmountRef.current = draftReadOk;
  const rowAtUnmountRef = useRef(row);
  rowAtUnmountRef.current = row;
  const readOnlyAtUnmountRef = useRef(readOnly);
  readOnlyAtUnmountRef.current = readOnly;

  // Runs every guard, then discards. Kept in a ref (rather than a plain
  // function) and updated every render so the unmount effect's cleanup —
  // frozen at mount — always invokes the LATEST closure, not a stale one
  // that captured mount-time handleDelete/onDelete. Written during render;
  // see the unmount refs above.
  const discardIfAbandonedStubRef = useRef<() => void>(() => {});
  discardIfAbandonedStubRef.current = () => {
    if (discardedRef.current) return;
    // Don't fight a pipeline that is about to fill this row, and don't fire a
    // write a viewer isn't allowed to make (that 403 would surface as an error
    // toast for a delete the user never asked for). `readOnly` covers the
    // chapter lock; isReadOnly() covers the viewer role, which api.trashNote
    // does not check for itself the way the outbox does.
    if (readOnlyAtUnmountRef.current || isReadOnly()) return;
    // draftReadOk, not hydrated — see its declaration. A failed IndexedDB read
    // must not be read as "the card is empty".
    if (
      !isAbandonedBlankStub(rowAtUnmountRef.current, {
        note: noteAtUnmountRef.current,
        quote: quoteRef.current,
        supportRef: supportRefAtUnmountRef.current,
        hydrated: draftReadOkAtUnmountRef.current,
      })
    ) {
      return;
    }
    discardedRef.current = true;
    handleDelete({ blankStub: true });
  };

  // "Has the user left this note?" — the union of two conservative signals,
  // because neither one alone sees every navigation:
  //  - activeLocRef: accurate for every move WITHIN a book (verse, chapter),
  //    including the per-verse-mode unmount, but blind to a book change —
  //    App renders `<Shell key={loc.book}>`, so a book change destroys this
  //    whole subtree and the dying instance's ref still holds the OLD book.
  //  - the URL hash, consulted for the BOOK ONLY: it lives outside React and
  //    is already the new route by the time teardown runs, so it is what
  //    catches the book change. Its verse must NOT be trusted — activeVerse is
  //    Shell-local state (`useState(initialVerse)`), so clicking a verse does
  //    not necessarily rewrite the hash, and reading a lagging hash verse here
  //    would trash a stub on the very same-verse click this fix is about.
  //    The book is safe because loc.book only ever changes via the hash.
  // Both must say "still here" to skip the discard, so a remount that moves
  // nothing — toggling the pin layout — still leaves the stub alone.
  const hasLeftNoteTarget = (row_: TnRow, loc: ActiveLocation) => {
    if (hasLeftNoteVerse(row_, loc)) return true;
    const fromHash = locationFromHash(window.location.hash);
    return fromHash !== null && fromHash.book !== row_.book;
  };

  // MOUNTED path: book mode keeps every chapter note mounted regardless of
  // scroll, so a verse change never unmounts this card — it only deactivates
  // (or, rarely, leaves `active` untouched; verseActive is the reactive
  // trigger for that case). Fires the discard once the location has actually
  // left this row's verse.
  useEffect(() => {
    if (active) return;
    if (!wasActiveRef.current) return;
    if (!hasLeftNoteTarget(row, activeLocRef.current)) return;
    discardIfAbandonedStubRef.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, verseActive, draftReadOk]);

  // UNMOUNT path: per-verse mode unmounts the old verse's cards on verse
  // navigation, and chapter navigation remounts the whole column — neither
  // fires the effect above. The hasLeftNoteVerse check (read from the ref,
  // which ResourceColumn updates during ITS render before this cleanup can
  // run) is what stops a same-location remount — e.g. toggling the pin
  // layout — from discarding a stub the user never actually left.
  useEffect(() => {
    return () => {
      if (!wasActiveRef.current) return;
      // Deliberately reads the LIVE ref value at cleanup time, not a snapshot
      // from setup — see the comment above: ResourceColumn updates
      // activeLocRef during ITS render, before this cleanup can run, and that
      // latest value (not the one captured when this effect was set up) is
      // what "did the user actually leave this row's verse" has to check.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      if (!hasLeftNoteTarget(rowAtUnmountRef.current, activeLocRef.current)) return;
      discardIfAbandonedStubRef.current();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Apply a historical snapshot. The patch goes through the normal save
  // pipe so it lands as v(current+1) — every older entry stays in
  // edit_log, including the v(current) we're moving away from. Local
  // state is rewritten outright so any in-progress session is discarded
  // in favor of the chosen version.
  const handleUseVersion = (
    snap: {
      quote: string | null;
      note: string | null;
      support_reference: string | null;
      occurrence: number | null;
    },
    fromVersion: number,
  ) => {
    // #1540: a restore is an explicit "make the row look like this version",
    // so a pin held behind the row (kept typing the server also changed) moves
    // to the newest server row first. Diffing against the older pin would drop
    // fields where the snapshot equals the old pin but not the newest row
    // (restoring the pinned version itself would send nothing at all).
    if (savedRef.current.version !== serverRowRef.current.version) {
      repin(serverRowRef.current);
    }
    submittedRef.current = null;
    const rawQuote = snap.quote ?? "";
    const rawNote = snap.note ?? "";
    const rawSr = snap.support_reference ?? null;

    const displayQuote = tsvToDisplay(rawQuote);
    const displayNote = tsvToDisplay(rawNote);
    setQuote(displayQuote);
    setNote(displayNote);
    setSupportRef(rawSr);
    setOccurrenceEdit(null);
    pendingRef.current = {};
    // If a session is open, reset its baseline so Undo reverts to the
    // newly-applied version and the "unsaved edits" asterisk stays quiet.
    if (sessionSnapshotRef.current) {
      setSessionSnapshot({
        quote: displayQuote,
        note: displayNote,
        support_reference: rawSr,
      });
    }

    // Only patch the fields that actually differ from the saved server
    // state (see buildTnRestorePatch). Use savedRef (not row) because row
    // carries optimistic mid-typing values from stashEdit().
    // savedRef's occurrence, not row's: row may carry an unsaved translate pick.
    const patch = buildTnRestorePatch(snap, savedRef.current, savedRef.current.occurrence);
    // Drop that unsaved pick from the parent row too, even when nothing is saved.
    onChange({ occurrence: savedRef.current.occurrence, ...patch });
    if (Object.keys(patch).length === 0) return;
    const pin = tnPinOf(savedRef.current);
    submittedRef.current = {
      version: pin.version,
      rowVersion: row.version,
      shown: shownOfPatch(patch),
    };
    onSave(patch, {
      expectedVersion: pin.version,
      baseline: rowPinBaseline(pin, patch as Partial<TnShown>),
      restoredFromVersion: fromVersion,
    });
  };

  const aiPrereqsMet = !!supportRef && quote.trim().length > 0;

  const quoteScript = directionForText(quote);
  const showTranslateIcon = quoteScript === "ltr" && !readOnly && !!onTranslateQuote;

  const handleTranslateQuote = () => {
    if (!onTranslateQuote || quoteScript !== "ltr") return;
    const result = onTranslateQuote(quote);
    if (result) {
      setQuote(result.quote);
      if (result.occurrence !== undefined) {
        setOccurrenceEdit({ quote: result.quote, occurrence: result.occurrence });
        stashEdit({ quote: result.quote, occurrence: result.occurrence });
      } else {
        // No occurrence for this quote: the row keeps its saved one, so drop
        // any earlier pick from the parent row's highlight too.
        setOccurrenceEdit(null);
        stashEdit({ quote: result.quote, occurrence: savedRef.current.occurrence });
      }
    }
  };

  // When AI completes (Shell sets a fresh `aiRecentlyCompletedAt`), force
  // local fields to the new row.quote/row.note even if a session is
  // open — the user expects the AI patch to show up regardless of
  // whether they happened to be editing this note when it landed. Also
  // re-baseline the session snapshot so Undo reverts to the AI result
  // (not pre-AI), matching the user's mental model of "AI just wrote
  // this; undo would undo the writing".
  useEffect(() => {
    if (!aiRecentlyCompletedAt) return;
    const newQuote = tsvToDisplay(row.quote);
    const newNote = tsvToDisplay(row.note);
    // #1540: the card adopts the AI's row, so a pin held behind it moves too
    // (otherwise the adopted text would diff as an edit against the old pin).
    if (savedRef.current.version !== serverRowRef.current.version) {
      repin(serverRowRef.current);
      submittedRef.current = null;
    }
    setQuote(newQuote);
    setNote(newNote);
    setOccurrenceEdit(null);
    pendingRef.current = {};
    if (sessionSnapshotRef.current !== null) {
      setSessionSnapshot({
        quote: newQuote,
        note: newNote,
        support_reference: supportRef,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aiRecentlyCompletedAt]);

  // #1542: Shell saves the builder's quote at once, at the cached version. A
  // pin held behind the row on another field (kept typing the server also
  // changed) does not follow that save, so the next Save would resend the
  // already-saved quote against the old version and the conflict prompt would
  // list a field that was never in conflict. Once a server version holds the
  // built quote, move only the pin's quote and occurrence to it. The pin's
  // version and other fields stay, so the held field still reaches the
  // conflict prompt. A save that never lands leaves the pin alone.
  const builtQuoteRef = useRef<{ quote: string | null; occurrence: number } | null>(null);
  const pinBuiltQuoteOnceSaved = () => {
    const built = builtQuoteRef.current;
    if (!built) return;
    const server = serverRowRef.current;
    if (server.quote !== built.quote || (server.occurrence ?? 1) !== built.occurrence) return;
    builtQuoteRef.current = null;
    if (!pinHeld()) return;
    repin({ ...savedRef.current, quote: server.quote, occurrence: server.occurrence });
  };
  useEffect(() => {
    pinBuiltQuoteOnceSaved();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [row.version]);

  // Quote-builder commit. The picker only opens while this card is active,
  // so the row→quote sync effect above is blocked by the open session
  // guard and the built quote (already applied to row.quote by Shell) would
  // never reach the box. When Shell signals a fresh commit for this note,
  // force the box to the new quote and rebaseline the session snapshot so
  // Undo treats the committed quote as the baseline — same shape as the AI
  // escape hatch above. Only the quote changes; note/supportRef are left as-is.
  useEffect(() => {
    if (quoteBuildAppliedAt == null) return;
    const newQuote = tsvToDisplay(row.quote);
    builtQuoteRef.current = { quote: row.quote, occurrence: row.occurrence ?? 1 };
    // A build that matched the stored quote saved nothing: the server has it.
    pinBuiltQuoteOnceSaved();
    setQuote(newQuote);
    // The builder saved its own occurrence; a pending translate pick is stale.
    setOccurrenceEdit(null);
    pendingRef.current = {};
    if (sessionSnapshotRef.current !== null) {
      setSessionSnapshot({ quote: newQuote, note, support_reference: supportRef });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quoteBuildAppliedAt]);

  // Visibility reporting. Default root means "browser viewport" — close
  // enough for the resource column's scroll model and avoids threading
  // a scroll-container ref through props.
  useEffect(() => {
    if (!onVisibilityChange) return;
    const el = paperRef.current;
    if (!el) return;
    const rowId = row.id;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          onVisibilityChange(rowId, entry.isIntersecting);
        }
      },
      { threshold: 0 },
    );
    observer.observe(el);
    return () => {
      observer.disconnect();
      // Cards are visible right up until unmount; tell Shell they're
      // no longer in viewport so an in-flight AI doesn't think the card
      // is still rendered when it lands.
      onVisibilityChange(rowId, false);
    };
  }, [row.id, onVisibilityChange]);

  // Snapshot the live note fields for the AI request. SUGGEST must work
  // before an explicit save: quote edits reach Shell's data.tn only on a
  // 200ms debounce and a freshly-created note can still be blank there, so
  // building from the cached row produced spurious "AI prerequisites
  // missing." Mirror flushPending's TSV conversion so the request sees
  // exactly what a save would persist. The occurrence follows a translate
  // pick like the highlight does (#1556): while the pin is held behind the
  // row, the cached row's occurrence is the server's, not the box's.
  const buildAiLive = (): AiLiveNote => {
    const occurrence = liveOccurrence(occurrenceEditRef.current, quote, savedRef.current.occurrence);
    return {
      quote: quote.replace(/\n/g, "\\n"),
      note: note.replace(/\n/g, "\\n"),
      support_reference: supportRef,
      ...(occurrence === undefined ? {} : { occurrence }),
    };
  };

  const handleAiClick = () => {
    if (!onStartAi || !aiPrereqsMet || isAiPending) return;
    if (note.trim().length > 0) {
      setAiConfirmOpen(true);
      return;
    }
    onStartAi(buildAiLive());
  };

  // Curated templates for the selected support reference (keyed on the short
  // form, e.g. "figs-metaphor"). Empty when no support ref is picked or the
  // ref has no templates in the sheet.
  const templatesForRef = supportRef ? noteTemplates[shortSupport(supportRef)] ?? [] : [];

  // Fill the note from a template, going through stashEdit so the parent's
  // row.note reflects it (matches the TCM/SH chips). requestTemplate gates on
  // existing text: a non-empty note opens a confirm dialog first.
  const applyTemplate = (body: string) => {
    setNote(body);
    stashEdit({ note: body });
  };
  const requestTemplate = (body: string) => {
    if (note.trim().length > 0) setTemplateConfirmBody(body);
    else applyTemplate(body);
  };
  const handleTemplateClick = (e: React.MouseEvent<HTMLElement>) => {
    if (templatesForRef.length === 1) requestTemplate(templatesForRef[0].body);
    else if (templatesForRef.length > 1) setTemplateMenuAnchor(e.currentTarget);
  };

  // Sync the draft store against the diff vs server row. This is what feeds
  // the offscreen-unsaved popup and survives chapter navigation. Separate
  // from hasNetChanges because we want drafts to track divergence from the
  // *saved* state, not from the session entry point.
  const rowDiff: Partial<TnRow> = {};
  const rowQuoteDisplay = tsvToDisplay(savedRef.current.quote);
  const rowNoteDisplay = tsvToDisplay(savedRef.current.note);
  if (quote !== rowQuoteDisplay) rowDiff.quote = quote;
  if (note !== rowNoteDisplay) rowDiff.note = note;
  if (supportRef !== savedRef.current.support_reference) rowDiff.support_reference = supportRef;
  if (pickedOccurrence !== null && pickedOccurrence !== (savedRef.current.occurrence ?? 1)) {
    rowDiff.occurrence = pickedOccurrence;
  }
  const hasRowDiff = Object.keys(rowDiff).length > 0;
  const draftKey = rowKey("tn", row.book, row.id);
  // Show the read view (plain text + clickable note links, or — with the
  // Preview toggle on — rendered markdown; see showMarkdownPreview below)
  // except while the card is actively being edited: either the user clicked
  // in (editingBody), or it's the focused card with previewMode off and no
  // find match holding it in the read view for highlighting. An inactive
  // card always reads as plain text/links regardless of editingBody —
  // leaving the note (active → false) resets editingBody above, so a
  // re-visited note shows its links again rather than staying pinned to the
  // textarea it was last edited through.
  const findHighlightActive = !!findQuery && activeMatchOccurrence != null;
  // previewMode also earns a read view on an ACTIVE card (not just inactive
  // ones): otherwise the toggle would visibly do nothing while the user is
  // focused on the very note they're trying to preview (#752 review — an
  // active card used to always fall through to the raw textarea regardless
  // of the toggle). It still yields to editingBody (clicking into the body
  // itself always means "edit now") and to a live find match, which needs
  // the plain-text highlighter and — per the toggle's own disabled state
  // below — wins over previewMode no matter what the user last chose.
  const showReadView = !editingBody && (!active || findHighlightActive || previewMode);
  // The markdown-rendered view stands in for NoteBodyReadView only when no
  // find match needs the plain-text highlighter — a live find hit always
  // wins, regardless of the toggle, so "here I am" scrolling/marking keeps
  // working on a note the user has switched to Preview.
  const showMarkdownPreview = showReadView && previewMode && !findHighlightActive;
  const pendingAtRender = pendingRef.current;
  useEffect(() => {
    if (readOnly) return;
    if (hasRowDiff) {
      void drafts.set(
        draftKey,
        {
          patch: rowDiff,
          // Persist the server baseline (savedRef stays version-pinned, immune
          // to the optimistic same-version row mutations) so a remount restores
          // an honest baseline instead of inheriting a polluted row. See the
          // hydration effect above.
          baseline: {
            quote: savedRef.current.quote,
            note: savedRef.current.note,
            support_reference: savedRef.current.support_reference,
            occurrence: savedRef.current.occurrence,
          },
        },
        // #1540: the version the baseline belongs to, so a restored draft
        // keeps the version it was typed against.
        savedRef.current.version,
        {
          kind: "row",
          rowKind: "tn",
          id: row.id,
          book: row.book,
          chapter: row.chapter,
          verse: row.verse,
        },
      );
    } else if (hydrated && pendingRef.current === pendingAtRender) {
      // hasRowDiff false ⇒ local state matches the saved baseline.
      // Prune any stale pendingRef keys left by typing that was undone
      // (Ctrl+Z / manual re-entry) so the re-sync guard doesn't block
      // future server updates needlessly. The identity check prevents a
      // stale effect from clearing a newer pendingRef that an onChange
      // handler replaced between the render and this effect firing.
      pendingRef.current = {};
      // Only a draft this card owns (#1549): the row's draft may hold typing
      // from another tab, and this card goes clean whenever it follows the
      // server. Another tab's copy of text the server now holds goes (#1551).
      void drafts.clearOwn(draftKey, restoredDraftGenRef.current, tnPinOf(savedRef.current));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    draftKey,
    hasRowDiff,
    hydrated,
    quote,
    note,
    supportRef,
    pickedOccurrence,
    row.version,
    row.id,
    row.book,
    row.chapter,
    row.verse,
    readOnly,
  ]);

  return (
    <Paper
      ref={paperRef}
      elevation={0}
      variant="outlined"
      data-note-id={row.id}
      onMouseDown={onFocus}
      onFocus={onFocus}
      onDragOver={(e) => {
        if (!isDropTarget) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        onCardDragOver(positionFromEvent(e));
      }}
      onDragLeave={() => {
        if (!isDropTarget) return;
        onCardDragLeave();
      }}
      onDrop={(e) => {
        if (!isDropTarget) return;
        e.preventDefault();
        onCardDrop(positionFromEvent(e));
      }}
      sx={{
        my: 1,
        border: active ? "1.5px solid" : "1px solid",
        // Trashed cards get a dashed, muted, grayed-out treatment to signal
        // "pending deletion — restorable until tonight".
        borderStyle: trashed ? "dashed" : undefined,
        borderColor: trashed ? "text.disabled" : active ? "primary.main" : "divider",
        bgcolor: trashed ? "grey.100" : active ? "primary.50" : "background.paper",
        overflow: "hidden",
        // Opacity applied without a CSS transition on purpose: trash/restore
        // re-render twice in quick succession (optimistic patch, then the
        // server-confirmed replacement), and a transition spanning those two
        // class swaps gets left in an idle state that pins the card at the
        // start opacity — a restored card would stay visibly dimmed until the
        // next reload. Instant opacity sidesteps that entirely.
        opacity: trashed ? 0.6 : dragging ? 0.4 : 1,
        ...draftDirtyBorderSx(),
        // Glow pulse on AI completion. The flag is set by useAiDrafts
        // for ~4 s, so the animation finishes naturally and the rule
        // becomes a no-op once the flag clears.
        "@keyframes ai-pulse": {
          "0%": { boxShadow: "0 0 0 0 rgba(49,173,227,0)" },
          "30%": { boxShadow: "0 0 18px 4px rgba(49,173,227,0.55)" },
          "100%": { boxShadow: "0 0 0 0 rgba(49,173,227,0)" },
        },
        animation: aiRecentlyCompletedAt ? "ai-pulse 1.4s ease-in-out 0s 2" : "none",
      }}
    >
      {/* ── Header ── */}
      <Stack
        direction="row"
        spacing={1}
        alignItems="center"
        sx={{
          px: 1,
          py: 0.5,
          borderBottom: "1px solid",
          borderColor: "divider",
          bgcolor: "grey.50",
          flexWrap: "wrap",
        }}
      >
        <Box
          onMouseEnter={!trashed && onReorderHover ? () => onReorderHover(true) : undefined}
          onMouseLeave={!trashed && onReorderHover ? () => onReorderHover(false) : undefined}
          sx={{ display: "inline-flex", alignItems: "center" }}
        >
        <Tooltip title={trashed ? "restore to reorder" : "drag to reorder"}>
          <Box
            draggable={!trashed}
            onDragStart={(e) => {
              if (trashed) return;
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", row.id);
              if (paperRef.current) {
                e.dataTransfer.setDragImage(paperRef.current, 12, 12);
              }
              onGripDragStart();
            }}
            onDragEnd={onDragEnd}
            sx={{
              cursor: trashed ? "default" : "grab",
              color: "text.disabled",
              display: "inline-flex",
              alignItems: "center",
              "&:active": { cursor: trashed ? "default" : "grabbing" },
            }}
          >
            <DragIndicatorIcon fontSize="small" />
          </Box>
        </Tooltip>
        <Tooltip title="move up">
          <span>
            <IconButton
              size="small"
              data-reorder-arrow="up"
              onClick={(e) => { e.stopPropagation(); onMoveUp?.(); }}
              disabled={!onMoveUp}
              sx={{ p: 0.25, color: "text.disabled", ...(flashArrow === "up" ? reorderFlashSx : null) }}
            >
              <ArrowUpwardIcon sx={{ fontSize: 14 }} />
            </IconButton>
          </span>
        </Tooltip>
        <Tooltip title="move down">
          <span>
            <IconButton
              size="small"
              data-reorder-arrow="down"
              onClick={(e) => { e.stopPropagation(); onMoveDown?.(); }}
              disabled={!onMoveDown}
              sx={{ p: 0.25, color: "text.disabled", ...(flashArrow === "down" ? reorderFlashSx : null) }}
            >
              <ArrowDownwardIcon sx={{ fontSize: 14 }} />
            </IconButton>
          </span>
        </Tooltip>
        </Box>
        <Box sx={readOnly ? { pointerEvents: "none", opacity: 0.6 } : undefined}>
          <CatalogPicker
            value={supportRef}
            options={catalogs.supportReferences}
            freeSolo={false}
            display={(v) => (v ? shortSupport(v) : "+ support ref")}
            placeholder="figs-, translate-, writing-, …"
            color="primary"
            variant={active ? "filled" : "outlined"}
            onChange={(next) => {
              setSupportRef(next);
              stashEdit({ support_reference: next });
            }}
          />
        </Box>
        {onChangeVerse && verseOptions && verseOptions.length > 0 && !readOnly ? (
          <Tooltip title="change reference">
            <Chip
              label={row.ref_raw}
              size="small"
              variant="outlined"
              clickable
              deleteIcon={<ArrowDropDownIcon />}
              onDelete={(e) => {
                e.stopPropagation();
                setRefMenuAnchor(e.currentTarget.parentElement as HTMLElement);
              }}
              onClick={(e) => {
                e.stopPropagation();
                setRefMenuAnchor(e.currentTarget);
              }}
              sx={{ fontFamily: "monospace", fontSize: 11, height: 24, color: "text.secondary" }}
            />
          </Tooltip>
        ) : (
          <Typography variant="caption" sx={{ color: "text.disabled", fontFamily: "monospace" }}>
            {row.ref_raw}
          </Typography>
        )}
        <Box sx={{ flex: 1 }} />
        {/* Right-side action controls grouped into one non-shrinking, non-wrapping
            row. The header itself still wraps (flexWrap on the Stack), but it can
            now only break between the metadata on the left and this whole group —
            never mid-group. That stops the lone + / Save / trash icons from
            flip-flopping across the wrap boundary one at a time when a note goes
            dirty (editing injects the Undo button here, eating the row's slack):
            the group either fits on line 1 or drops to line 2 as a stable unit. */}
        <Stack direction="row" spacing={1} alignItems="center" sx={{ flexShrink: 0 }}>
        {onOpenComments && (
          <CommentBadge
            counts={commentCounts ?? EMPTY_COMMENT_COUNTS}
            onOpen={onOpenComments}
            titleWhenEmpty="Add an internal comment on this note"
          />
        )}
        <Tooltip
          title={
            row.restored_from_version != null
              ? `v${row.restored_from_version} (restored)${hasRowDiff ? " · unsaved edits" : ""} — currently at row v${row.version}; last update ${new Date(row.updated_at * 1000).toLocaleString()}. Click to view history.`
              : `v${row.version}${hasRowDiff ? " · unsaved edits" : ""} — saved ${row.version - 1} time${row.version - 1 === 1 ? "" : "s"}; last update ${new Date(row.updated_at * 1000).toLocaleString()}. Click to view history.`
          }
        >
          <Chip
            label={`v${row.restored_from_version ?? row.version}${hasRowDiff ? "*" : ""}`}
            size="small"
            variant="outlined"
            clickable
            onClick={(e) => {
              e.stopPropagation();
              setHistoryOpen(true);
            }}
            sx={{
              fontFamily: "monospace",
              fontSize: 11,
              height: 24,
              color: hasRowDiff ? "warning.main" : "text.secondary",
              borderColor: hasRowDiff ? "warning.main" : "divider",
              fontWeight: hasRowDiff ? 600 : 400,
            }}
          />
        </Tooltip>
        {row.latest_source === "ai_pipeline" && (
          <Tooltip title="Generated by an AI pipeline. Your next edit clears this label.">
            <Chip
              icon={<AutoAwesomeIcon style={{ fontSize: 12 }} />}
              label="AI"
              size="small"
              variant="outlined"
              sx={{
                fontFamily: "monospace",
                fontSize: 11,
                height: 24,
                color: "secondary.main",
                borderColor: "secondary.main",
                "& .MuiChip-icon": { color: "secondary.main", ml: 0.5, mr: -0.25 },
              }}
            />
          </Tooltip>
        )}
        {/* Gated on hasRowDiff alone (not `active`): a dirty note must show
            its Undo button whether or not the card is focused. Tying it to
            `active` made the button appear only after the activating click,
            and clicking Save on an inactive-but-dirty card (the catch-up
            save) would activate the card mid-click, inject this Undo button
            to Save's left, and shove Save out from under the cursor — so the
            first click landed on nothing and a second was needed. */}
        {hasRowDiff && (
          <Tooltip
            title={
              conflictOpen
                ? "can't discard while this note's save is in conflict — resolve it from the sync bar"
                : savePendingVersion !== null
                  ? "can't discard while a save is in flight — wait for it to land"
                  : "discard unsaved edits — revert to the last saved version of this note"
            }
          >
            <span>
              <IconButton
                size="small"
                onClick={handleUndo}
                disabled={saveBlocked}
                sx={{
                  p: 0.25,
                  color: saveBlocked ? "action.disabled" : "warning.main",
                }}
              >
                <UndoIcon fontSize="inherit" />
              </IconButton>
            </span>
          </Tooltip>
        )}
        <Tooltip
          title={
            conflictOpen
              ? "this note's save is in conflict — resolve it from the sync bar"
              : savePendingVersion !== null
                ? "saving…"
                : hasRowDiff
                  ? "save pending edits to the server"
                  : "no pending edits"
          }
        >
          <span>
            <IconButton
              size="small"
              onClick={flushPending}
              disabled={!hasRowDiff || saveBlocked}
              sx={{
                p: 0.25,
                color:
                  hasRowDiff && !saveBlocked
                    ? "primary.main"
                    : "action.disabled",
              }}
            >
              {hasRowDiff ? <SaveIcon fontSize="inherit" /> : <SaveOutlinedIcon fontSize="inherit" />}
            </IconButton>
          </span>
        </Tooltip>
        {!readOnly && (
          <>
            <Tooltip title="add a new note after this one">
              <IconButton size="small" onClick={onInsertAfter} color="success" sx={{ p: 0.25 }}>
                <AddIcon fontSize="inherit" />
              </IconButton>
            </Tooltip>
            <Tooltip title="delete this note">
              {/* Wrapped, not passed by reference: handleDelete now takes an
                  opts object, and a bare handler would hand it the click event.
                  The manual delete must never set blankStub — it has to be able
                  to trash a note that has text. */}
              <IconButton size="small" onClick={() => handleDelete()} color="error" sx={{ p: 0.25 }}>
                <DeleteOutlineIcon fontSize="inherit" />
              </IconButton>
            </Tooltip>
          </>
        )}
        {trashed && (
          <>
            <Chip
              label="deleted"
              size="small"
              color="default"
              variant="outlined"
              sx={{ height: 24, fontSize: 11, color: "text.secondary", borderColor: "divider" }}
            />
            <Tooltip title="restore this note (otherwise removed tonight)">
              <IconButton size="small" onClick={onRestore} color="primary" sx={{ p: 0.25 }}>
                <RestoreFromTrashIcon fontSize="inherit" />
              </IconButton>
            </Tooltip>
          </>
        )}
        </Stack>
      </Stack>

      {/* ── Quote ── */}
      <Box sx={{ px: 1.5, pt: 0.75, pb: 0.5 }}>
        <Stack direction="row" alignItems="center" sx={{ mb: 0.5 }}>
          <Typography
            variant="caption"
            sx={{
              fontFamily: "monospace",
              color: "text.secondary",
              textTransform: "uppercase",
              fontSize: 10.5,
              fontWeight: 600,
              letterSpacing: "0.12em",
            }}
          >
            Quote
          </Typography>
          <Box sx={{ flex: 1 }} />
          {active && !readOnly && onStartQuoteBuild && (
            <Tooltip title="open the picker to pick Hebrew/Greek words — or click ULT/UST words and the picker resolves their alignment">
              <Button
                size="small"
                variant={quoteBuildMode ? "outlined" : "text"}
                color={quoteBuildMode ? "primary" : "inherit"}
                onClick={onStartQuoteBuild}
                sx={{
                  fontSize: 11,
                  minWidth: 0,
                  py: 0.25,
                  px: 0.75,
                  color: quoteBuildMode ? "primary.main" : "text.secondary",
                }}
              >
                {quoteBuildMode
                  ? `picker open · ${quoteBuildSelectionCount} selected`
                  : "build from source"}
              </Button>
            </Tooltip>
          )}
        </Stack>
        <TextField
          value={quote}
          onChange={(e) => {
            setQuote(e.target.value);
            pendingRef.current = { ...pendingRef.current, quote: e.target.value };
            scheduleQuotePropagate();
          }}
          multiline
          fullWidth
          size="small"
          spellCheck={false}
          onFocus={onFocus}
          InputProps={{
            readOnly,
            ...(hasRowDiff && quote !== rowQuoteDisplay ? { "data-dirty": "true" } : {}),
            ...(showTranslateIcon && {
              endAdornment: (
                <InputAdornment position="end" sx={{ alignSelf: "flex-start" }}>
                  <Tooltip title="translate to Hebrew/Greek using ULT alignment">
                    <IconButton
                      size="small"
                      onClick={handleTranslateQuote}
                      sx={{ p: 0.25, color: "primary.main" }}
                    >
                      <TranslateIcon fontSize="small" />
                    </IconButton>
                  </Tooltip>
                </InputAdornment>
              ),
            }),
          }}
          inputProps={{
            dir: quoteScript === "ltr" ? "ltr" : "rtl",
            style: {
              fontFamily: '"Times New Roman","SBL Hebrew","Cardo",serif',
              fontSize: quoteScript === "rtl" ? 21 : 19,
              textAlign: quoteScript === "ltr" ? "left" : "right",
              lineHeight: quoteScript === "rtl" ? 1.9 : 1.5,
            },
          }}
        />
      </Box>

      {/* ── Note (hero) ── */}
      <Box sx={{ px: 1.5, pt: 0.75, pb: 0.75 }}>
        <Stack direction="row" alignItems="center" sx={{ mb: 0.5 }}>
          <Typography
            variant="caption"
            sx={{
              fontFamily: "monospace",
              color: "text.secondary",
              textTransform: "uppercase",
              fontSize: 10.5,
              fontWeight: 600,
              letterSpacing: "0.12em",
            }}
          >
            Note
          </Typography>
          <Box sx={{ flex: 1 }} />
          <Tooltip
            title={
              !supportRef
                ? "pick a support reference first"
                : templatesForRef.length === 0
                  ? `no template for ${shortSupport(supportRef)}`
                  : templatesForRef.length > 1
                    ? "choose a template"
                    : "fill from template"
            }
          >
            <span>
              <Button
                size="small"
                variant="text"
                onClick={handleTemplateClick}
                disabled={readOnly || !supportRef || templatesForRef.length === 0}
                startIcon={<DescriptionOutlinedIcon sx={{ fontSize: "14px !important" }} />}
                endIcon={
                  templatesForRef.length > 1 ? (
                    <ArrowDropDownIcon sx={{ fontSize: "16px !important", ml: -0.75 }} />
                  ) : undefined
                }
                sx={{ fontSize: 12, fontWeight: 500, color: "text.secondary", minWidth: 0, py: 0.25, px: 0.75 }}
              >
                Template
              </Button>
            </span>
          </Tooltip>
          <Tooltip
            title={
              isAiPending
                ? "drafting in background — feel free to edit other notes"
                : !onStartAi
                  ? "AI generation unavailable"
                  : !supportRef
                    ? "pick a support reference first"
                    : !quote.trim()
                      ? "fill in the Quote first"
                      : "generate this note with AI"
            }
          >
            <span>
              <Button
                size="small"
                variant="text"
                onClick={handleAiClick}
                disabled={!onStartAi || !aiPrereqsMet || isAiPending || readOnly}
                startIcon={
                  isAiPending ? (
                    <CircularProgress size={12} color="inherit" />
                  ) : (
                    <AutoAwesomeIcon sx={{ fontSize: "14px !important" }} />
                  )
                }
                sx={{ fontSize: 12, fontWeight: 500, color: "text.secondary", minWidth: 0, py: 0.25, px: 0.75 }}
              >
                Suggest
              </Button>
            </span>
          </Tooltip>
          <Tooltip
            title={
              findHighlightActive
                ? "preview is disabled while a find match is highlighted in this note"
                : showMarkdownPreview
                  ? "show raw markdown text"
                  : "preview as rendered markdown"
            }
          >
            <span>
              <IconButton
                size="small"
                // A live find match always wins the read view (it needs the
                // plain-text highlighter — see showReadView above), so the
                // toggle would otherwise sit enabled while silently doing
                // nothing until the match clears (#752 review). Disabling it
                // makes that latency visible instead of letting a click
                // change the icon with no visible effect.
                disabled={findHighlightActive}
                // Preview also works on an ACTIVE card now (see showReadView
                // above), but clicking this toggle must never itself BE the
                // click that activates the card or starts editing. The Paper
                // ancestor activates on onFocus (bound to both onMouseDown
                // and the native onFocus), and a native <button> takes focus
                // on click by default — a focus event React re-dispatches up
                // through onFocus handlers regardless of whether the
                // originating mousedown's propagation was stopped.
                // preventDefault on mousedown suppresses that default
                // focus-on-click behavior (mirrors the preventDefault in
                // NoteBodyReadView's own onMouseDown, for the same reason:
                // controlling activation precisely instead of leaving it to
                // the browser's default), while stopPropagation keeps the
                // mousedown itself from ever reaching Paper's onMouseDown.
                onMouseDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  // Keyed on showMarkdownPreview — what's actually ON
                  // SCREEN right now — rather than toggling the raw
                  // previewMode preference blindly. Those two can diverge:
                  // clicking into the rendered body (onActivate) latches
                  // editingBody true, which forces the raw view regardless
                  // of previewMode, so previewMode can still read true while
                  // raw text is what's showing. Blindly flipping previewMode
                  // in that state would turn the PREFERENCE off (since it
                  // was already on) while the screen stayed raw either way —
                  // the toggle would visibly do nothing, then need a SECOND
                  // click to actually restore preview (#752 review). Acting
                  // on showMarkdownPreview instead makes one click always do
                  // what the icon/tooltip say: currently previewing -> go
                  // raw; currently raw for any reason -> preview (and clear
                  // editingBody so that preference actually takes effect).
                  if (showMarkdownPreview) {
                    setPreviewMode(false);
                  } else {
                    setPreviewMode(true);
                    setEditingBody(false);
                  }
                }}
                sx={{ p: 0.25, color: showMarkdownPreview ? "primary.main" : "text.secondary" }}
              >
                {showMarkdownPreview ? (
                  <VisibilityOffOutlinedIcon sx={{ fontSize: 16 }} />
                ) : (
                  <VisibilityOutlinedIcon sx={{ fontSize: 16 }} />
                )}
              </IconButton>
            </span>
          </Tooltip>
        </Stack>
        {showMarkdownPreview ? (
          <NoteBodyMarkdownView
            text={note}
            book={row.book}
            supportRef={supportRef}
            onActivate={() => setEditingBody(true)}
          />
        ) : showReadView ? (
          <NoteBodyReadView
            text={note}
            book={row.book}
            supportRef={supportRef}
            query={findQuery}
            activeOccurrence={activeMatchOccurrence}
            onActivate={() => setEditingBody(true)}
          />
        ) : (
          <>
            {!readOnly && (
              <Stack direction="row" spacing={0.25} sx={{ mb: 0.5 }} data-testid="note-format-toolbar">
                {(
                  [
                    { title: "Bold", Icon: FormatBoldIcon, fn: toggleBold, introOnly: false },
                    {
                      title: "Numbered list",
                      Icon: FormatListNumberedIcon,
                      fn: (v: string, s: number, e: number) => toggleList(v, s, e, "ordered"),
                      introOnly: true,
                    },
                    {
                      title: "Bulleted list",
                      Icon: FormatListBulletedIcon,
                      fn: (v: string, s: number, e: number) => toggleList(v, s, e, "bullet"),
                      introOnly: true,
                    },
                    { title: "Decrease indent (Shift+Tab)", Icon: FormatIndentDecreaseIcon, fn: outdentLines, introOnly: true },
                    { title: "Increase indent (Tab)", Icon: FormatIndentIncreaseIcon, fn: indentLines, introOnly: true },
                    // Existing intros written with 2-space parents render their
                    // children as run-on text (#753); offer the repair only
                    // while the note actually needs it.
                    ...(row.verse === 0 && normalizeLists(note) !== note
                      ? [
                          {
                            title: "Tidy outline: fix list numbering and nesting",
                            Icon: AutoFixHighOutlinedIcon,
                            fn: tidyLists,
                            introOnly: true,
                          },
                        ]
                      : []),
                  ] as const
                )
                  // Lists and indent are the chapter/book-intro outline
                  // convention; ordinary verse notes only ever use bold.
                  .filter((b) => !b.introOnly || row.verse === 0)
                  .map(({ title, Icon, fn }) => (
                    <Tooltip key={title} title={title}>
                      <IconButton
                        size="small"
                        aria-label={title}
                        color={fn === tidyLists ? "warning" : "default"}
                        // mousedown default would move focus (and drop the
                        // selection) off the textarea before the click runs.
                        onMouseDown={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          applyFormat(fn);
                        }}
                        sx={{ p: 0.25, ...(fn === tidyLists ? {} : { color: "text.secondary" }) }}
                      >
                        <Icon sx={{ fontSize: 18 }} />
                      </IconButton>
                    </Tooltip>
                  ))}
              </Stack>
            )}
          <TextField
            value={note}
            inputRef={noteTextareaRef}
            onChange={(e) => {
              setNote(e.target.value);
              pendingRef.current = { ...pendingRef.current, note: e.target.value };
            }}
            onKeyDown={(e) => {
              if (row.verse !== 0 || readOnly || e.nativeEvent.isComposing) return;
              const ta = noteTextareaRef.current;
              if (!ta) return;
              if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
                if (applyFormat(continueListOnEnter)) e.preventDefault();
              } else if (e.key === "Tab" && isListLine(ta.value, ta.selectionStart)) {
                // Only swallow Tab when it actually re-indents; a no-op (first
                // item of a list, Shift+Tab at the top level) keeps the
                // browser's focus move so the textarea is never a keyboard trap.
                if (applyFormat(e.shiftKey ? outdentLines : indentLines)) e.preventDefault();
              }
            }}
            multiline
            fullWidth
            minRows={2}
            size="small"
            spellCheck
            onFocus={onFocus}
            InputProps={{
              readOnly,
              ...(hasRowDiff && note !== rowNoteDisplay ? { "data-dirty": "true" } : {}),
            }}
            inputProps={{
              style: {
                fontSize: `calc(15px * var(--be-reading-scale, 1))`,
                lineHeight: 1.55,
                fontFamily: '"Source Serif Pro","Cambria","Times New Roman",serif',
              },
            }}
          />
          </>
        )}
      </Box>

      {/* ── Footer chips ── */}
      <Stack
        direction="row"
        alignItems="center"
        // Activating the card re-lays-out the notes (the formatting toolbar
        // appears, the card open before shrinks). Done on mousedown, that moves
        // a chip out from under the pointer before mouseup and the browser
        // sends it no click (#1610). So a press on a chip of an inactive card
        // waits for the click: hold back both the mousedown and the focus it
        // causes, since Paper activates on either.
        onMouseDown={(e: React.MouseEvent) => {
          if (active || !footerChipOf(e.target)) return;
          e.preventDefault();
          e.stopPropagation();
        }}
        onClick={(e: React.MouseEvent) => {
          const chip = active ? null : footerChipOf(e.target);
          if (!chip) return;
          chip.focus();
          // Not left to the focus event: a chip that already holds focus
          // fires none.
          onFocus?.();
        }}
        sx={{
          px: 1.5,
          pt: 0.75,
          pb: 1.25,
          flexWrap: "wrap",
          rowGap: 0.5,
          columnGap: 0.75,
          borderTop: "1px solid",
          borderColor: "divider",
          bgcolor: "grey.50",
        }}
      >
        {onSetPreserve && !bookLocked && (
          <Tooltip title="Mark this note to survive future AI pipeline runs.">
            <Chip
              size="small"
              icon={<PushPinOutlinedIcon style={{ fontSize: 12 }} />}
              label="Preserve"
              variant={isPreserved ? "filled" : "outlined"}
              color={isPreserved ? "success" : "default"}
              onClick={() => {
                const next = !isPreserved;
                onSetPreserve(next);
                if (next && isHint) onSetHint?.(false);
              }}
              sx={{ fontSize: 11, height: 24, cursor: "pointer" }}
            />
          </Tooltip>
        )}
        {onSetHint && !readOnly && (
          <Tooltip
            title={
              AI_RUNS_ENABLED
                ? "Send this stub to the next AI pipeline run as a hint. The AI will expand it in place; the row survives the sweep."
                : isHint
                  ? `${AI_RUNS_OFF_TEXT} Click to clear this hint.`
                  : AI_RUNS_OFF_TEXT
            }
          >
            <span>
              <Chip
                size="small"
                icon={<LightbulbOutlinedIcon style={{ fontSize: 12 }} />}
                label="Hint"
                // A hint already set can still be cleared.
                disabled={!AI_RUNS_ENABLED && !isHint}
                variant={isHint ? "filled" : "outlined"}
                color={isHint ? "warning" : "default"}
                onClick={() => {
                  const next = !isHint;
                  onSetHint(next);
                  if (next && isPreserved) onSetPreserve?.(false);
                }}
                sx={{ fontSize: 11, height: 24, cursor: "pointer" }}
              />
            </span>
          </Tooltip>
        )}

        {/* breathing room between toggle group and template group */}
        <Box sx={{ width: 12 }} aria-hidden="true" />

        <Tooltip title='Fill with "This could mean" template. Double-click any placeholder (NOTE, ALT) to replace it.'>
          <span>
            <Chip
              size="small"
              label="TCM"
              variant="outlined"
              disabled={readOnly}
              onClick={() => {
                setNote(TCM);
                stashEdit({ note: TCM });
              }}
              sx={{
                fontFamily: "monospace",
                fontSize: 11,
                height: 24,
                borderStyle: "dashed",
                color: "primary.main",
                borderColor: "primary.light",
                "&:hover": { bgcolor: "primary.50" },
              }}
            />
          </span>
        </Tooltip>
        <Tooltip title='Fill with "See how you translated" template.'>
          <span>
            <Chip
              size="small"
              label="SH"
              variant="outlined"
              disabled={readOnly}
              onClick={() => {
                const t = SH;
                setNote(t);
                stashEdit({ note: t });
              }}
              sx={{
                fontFamily: "monospace",
                fontSize: 11,
                height: 24,
                borderStyle: "dashed",
                color: "primary.main",
                borderColor: "primary.light",
                "&:hover": { bgcolor: "primary.50" },
              }}
            />
          </span>
        </Tooltip>
        {seeHowTargets.map((t) => (
          <NoteLinkPreview key={`${t.book}/${t.chapter}/${t.verse}`} target={t} supportRef={supportRef}>
            <IconButton
              size="small"
              aria-label={`Look back at ${t.book} ${t.chapter}:${t.verse}`}
              // preventDefault too: a button takes focus on mousedown, and
              // Paper's onFocus would activate this card (and its verse) on
              // the way to navigating somewhere else. Same trap as the
              // preview toggle above.
              onMouseDown={(e: React.MouseEvent) => {
                e.preventDefault();
                e.stopPropagation();
              }}
              onClick={(e: React.MouseEvent) => {
                e.stopPropagation();
                followLink(t);
              }}
              sx={{ p: 0.25, color: "primary.main" }}
            >
              <YoutubeSearchedForIcon sx={{ fontSize: 18 }} />
            </IconButton>
          </NoteLinkPreview>
        ))}

        <Box sx={{ flex: 1 }} />

        <Chip
          label={row.id}
          size="small"
          variant="outlined"
          sx={{ fontFamily: "monospace", fontSize: 11, height: 24 }}
        />
      </Stack>
      {historyOpen && (
        <Suspense fallback={null}>
          <NoteHistoryDialog
            open={historyOpen}
            noteId={row.id}
            book={row.book}
            currentVersion={row.version}
            effectiveVersion={row.restored_from_version ?? row.version}
            onClose={() => setHistoryOpen(false)}
            onUseVersion={handleUseVersion}
          />
        </Suspense>
      )}
      <Dialog open={blankNoteConfirmOpen} onClose={() => setBlankNoteConfirmOpen(false)}>
        <DialogTitle>This note is empty</DialogTitle>
        <DialogContent>
          <DialogContentText>
            The note text has been cleared. An empty note can't be saved — it
            would publish to Door43 as a blank note, and nothing downstream
            catches it. Restore the text and save again, or delete the note if
            you no longer need it. Your edit is kept locally in the meantime.
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setBlankNoteConfirmOpen(false)}>Keep editing</Button>
          <Button
            onClick={() => {
              setBlankNoteConfirmOpen(false);
              handleDelete();
            }}
            color="error"
            variant="contained"
          >
            Delete note
          </Button>
        </DialogActions>
      </Dialog>
      <Dialog open={aiConfirmOpen} onClose={() => setAiConfirmOpen(false)}>
        <DialogTitle>Replace existing note?</DialogTitle>
        <DialogContent>
          <DialogContentText>
            This note already has text. Generating with AI will replace both the Quote and Note.
            You can hit Undo on the toolbar afterwards to restore the original.
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setAiConfirmOpen(false)}>Cancel</Button>
          <Button
            onClick={() => {
              setAiConfirmOpen(false);
              onStartAi?.(buildAiLive());
            }}
            color="primary"
            variant="contained"
          >
            Replace
          </Button>
        </DialogActions>
      </Dialog>
      <Menu
        anchorEl={refMenuAnchor}
        open={Boolean(refMenuAnchor)}
        onClose={() => {
          setRefMenuAnchor(null);
          setRefSpanMode(false);
        }}
        slotProps={{ paper: { sx: { maxHeight: 320 } } }}
      >
        {refSpanMode
          ? [
              <ListSubheader key="hdr" sx={{ lineHeight: 2, bgcolor: "transparent" }}>
                {`Extend v${row.verse} through:`}
              </ListSubheader>,
              ...(verseOptions ?? [])
                .filter((v) => v > row.verse)
                .map((v) => (
                  <MenuItem
                    key={v}
                    onClick={() => {
                      setRefMenuAnchor(null);
                      setRefSpanMode(false);
                      onChangeVerse?.(row.verse, v);
                    }}
                  >
                    {`v${row.verse}–${v}`}
                  </MenuItem>
                )),
              <Divider key="div" />,
              <MenuItem key="back" onClick={() => setRefSpanMode(false)}>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                  ← Back
                </Typography>
              </MenuItem>,
            ]
          : [
              ...(verseOptions ?? []).map((v) => (
                <MenuItem
                  key={v}
                  selected={v === row.verse}
                  onClick={() => {
                    setRefMenuAnchor(null);
                    // A bare verse always collapses a bridge to a singleton;
                    // pass no end so ref_raw becomes "chapter:verse".
                    if (v !== row.verse || (row.ref_raw ?? "").includes("-")) onChangeVerse?.(v);
                  }}
                >
                  {v === 0 ? "intro" : `v${v}`}
                </MenuItem>
              )),
              // Span affordance stays out of the single-verse flow: one extra
              // tap, only offered when a later verse exists to bridge to.
              ...(row.verse !== 0 && (verseOptions ?? []).some((v) => v > row.verse)
                ? [
                    <Divider key="div" />,
                    <MenuItem key="span" onClick={() => setRefSpanMode(true)}>
                      <Typography variant="body2" sx={{ color: "primary.main" }}>
                        Span multiple verses…
                      </Typography>
                    </MenuItem>,
                  ]
                : []),
            ]}
      </Menu>
      <Menu
        anchorEl={templateMenuAnchor}
        open={Boolean(templateMenuAnchor)}
        onClose={() => setTemplateMenuAnchor(null)}
        slotProps={{ paper: { sx: { maxWidth: 380 } } }}
      >
        {templatesForRef.map((t, i) => (
          <MenuItem
            key={`${t.type}-${i}`}
            onClick={() => {
              setTemplateMenuAnchor(null);
              requestTemplate(t.body);
            }}
            sx={{ whiteSpace: "normal", alignItems: "flex-start" }}
          >
            <ListItemText
              primary={t.type || "default"}
              secondary={t.body.length > 90 ? `${t.body.slice(0, 90)}…` : t.body}
            />
          </MenuItem>
        ))}
      </Menu>
      <Dialog open={templateConfirmBody !== null} onClose={() => setTemplateConfirmBody(null)}>
        <DialogTitle>Replace existing note?</DialogTitle>
        <DialogContent>
          <DialogContentText>
            This note already has text. Filling from the template will replace it. You can hit
            Undo on the toolbar afterwards to restore the original.
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setTemplateConfirmBody(null)}>Cancel</Button>
          <Button
            onClick={() => {
              if (templateConfirmBody !== null) applyTemplate(templateConfirmBody);
              setTemplateConfirmBody(null);
            }}
            color="primary"
            variant="contained"
          >
            Replace
          </Button>
        </DialogActions>
      </Dialog>
    </Paper>
  );
}

// Skip re-rendering a card when only sibling cards changed. We compare the
// data + UI-state props by value and treat the callback props as stable:
// they close over this row's id plus Shell handlers, and a row whose data is
// unchanged keeps a behaviourally-correct closure. The `row` reference is the
// load-bearing check — useChapter.applyLocalRowPatch preserves identity for
// untouched rows, so an edit or save on one note doesn't churn the others.
function areNotePropsEqual(a: Props, b: Props): boolean {
  const qa = a.findQuery ?? null;
  const qb = b.findQuery ?? null;
  const sameQuery =
    qa === qb ||
    (!!qa &&
      !!qb &&
      qa.find === qb.find &&
      qa.regex === qb.regex &&
      qa.caseSensitive === qb.caseSensitive);
  return (
    a.row === b.row &&
    a.active === b.active &&
    // Load-bearing: the abandoned-blank-stub discard runs from an effect keyed
    // on verseActive. In pinned/book mode the card stays mounted across a verse
    // change and `active` is already false, so omitting this comparison would
    // suppress the only render that can fire that effect — and the stub would
    // survive.
    a.verseActive === b.verseActive &&
    sameQuery &&
    (a.activeMatchOccurrence ?? null) === (b.activeMatchOccurrence ?? null) &&
    a.dragging === b.dragging &&
    a.isDropTarget === b.isDropTarget &&
    // Load-bearing: onMoveUp/onMoveDown (and onReorderHover) close over
    // whichever neighbor id was current at render time. Without this check a
    // card whose own data is unchanged but whose NEIGHBOR moved (an
    // arrow-reorder renumbers only the shifted rows, per reorderSequential)
    // would memo-skip and keep a stale closure pointing at the old neighbor —
    // see issue #489.
    (a.prevNoteId ?? null) === (b.prevNoteId ?? null) &&
    (a.nextNoteId ?? null) === (b.nextNoteId ?? null) &&
    a.isAiPending === b.isAiPending &&
    a.aiRecentlyCompletedAt === b.aiRecentlyCompletedAt &&
    a.locked === b.locked &&
    // The move picker's verses shrink while a verse-range run holds some of
    // them (#1165); ResourceColumn memoizes the list, so a reference check.
    a.verseOptions === b.verseOptions &&
    a.bookLocked === b.bookLocked &&
    a.quoteBuildMode === b.quoteBuildMode &&
    a.quoteBuildSelectionCount === b.quoteBuildSelectionCount &&
    // Load-bearing: the quote-build "apply now" effect (below) is keyed on
    // this prop. Without it here, a memo-skipped card whose bump arrived in
    // the same render as an otherwise-unchanged prop set would never re-run
    // the effect and pick up the newly-applied quote (STATE.md: any prop an
    // effect needs goes in the comparator).
    (a.quoteBuildAppliedAt ?? null) === (b.quoteBuildAppliedAt ?? null) &&
    (a.flashArrow ?? null) === (b.flashArrow ?? null) &&
    // Compared BY VALUE: ResourceColumn derives these from the comments index
    // per render, so a fresh object arrives every time and a reference check
    // would re-render every card on every keystroke — while omitting the check
    // entirely would leave the badge permanently stale.
    sameCommentCounts(a.commentCounts, b.commentCounts) &&
    !!a.onOpenComments === !!b.onOpenComments
  );
}

function sameCommentCounts(a?: CommentCounts, b?: CommentCounts): boolean {
  const x = a ?? EMPTY_COMMENT_COUNTS;
  const y = b ?? EMPTY_COMMENT_COUNTS;
  return x.openQuestions === y.openQuestions && x.notes === y.notes && x.total === y.total;
}

export const NoteCard = memo(NoteCardInner, areNotePropsEqual);
