// The note review list: a port of BPtranslate's Rapid check list. It only
// draws and handles keys. The rows, the one open editor and every action come
// from NoteReviewScreen. Keeps the sticky header (one sticky wrapper), the
// grid rows, the current-row cursor (3px Inspire bar), the approve circle, the
// button-based checkboxes (shift-click range, select-all), and the bulk bar.

import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import Box from "@mui/material/Box";
import HistoryIcon from "@mui/icons-material/History";
import EditIcon from "@mui/icons-material/EditOutlined";
import IconButton from "@mui/material/IconButton";
import Tooltip from "@mui/material/Tooltip";
import Button from "@mui/material/Button";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import CheckIcon from "@mui/icons-material/Check";
import { alpha, useTheme } from "@mui/material/styles";
import type { NoteReviewItem } from "../../sync/api";
import { carryRapidSelection, NO_RAPID_SELECTION, type RapidSelection } from "../../lib/rapidSelection";
import { ORIGINAL_FONT_STACK, diffSegments, display, rightText, rowCaption, type ReviewStatus, type RowState } from "../../lib/noteReview";
import type { DiffOp } from "../../lib/wordDiff";
import { ChangedChip, FlaggedChip, INSPIRE, StateChip, TagChip } from "./StatusChip";

export interface ReviewRow {
  item: NoteReviewItem;
  /** Status shown (a pending note already holding the text to land shows approved). */
  status: ReviewStatus;
  changed: boolean;
  quote: string;
  supportRef: string;
  /** The note type before review; shown crossed out when the new type differs. */
  originalType: string;
  isCurrent: boolean;
  /** The AI's reviewer tags on this note. */
  tags: string[];
  /** The AI only tagged this note: not rewritten. */
  flagged: boolean;
  /** The quote can be changed with the quote picker. */
  quoteEditable: boolean;
  /** The note already holds the text to land but the decision was never recorded. */
  recordOnly: boolean;
  /** A reviewer saved an edit that is not approved yet. */
  draft: boolean;
  /** The circle can approve this row right now. */
  approvable: boolean;
  /** The one state shown for the row (chip, caption, footer). */
  state: RowState;
  /** One click on the right-hand text opens the editor. */
  editable: boolean;
  /** The decision can be undone (the filled circle undoes an approve). */
  undoable: boolean;
}

export interface ReviewListProps {
  rows: ReviewRow[];
  currentId: string | null;
  /** "ZEC:4": another chapter clears the checks. */
  selectionScope: string;
  /** The verse panel, pinned above the list. */
  header: ReactNode;
  /** The note the editor is open on, or null. */
  editingId: string | null;
  editor: ReactNode;
  /** The action bar for the current row; null when there is none. */
  footer: ReactNode;
  busy: boolean;
  /** Approve/edit/keep are off: a viewer, or a locked book. */
  actionsOff: boolean;
  /** Viewers get no checkboxes (nothing to do with a selection). */
  showChecks: boolean;
  onSelect: (id: string) => void;
  onEdit: (id: string) => void;
  onApprove: (id: string) => void;
  onNext: () => void;
  onPrev: () => void;
  onPrevVerse: (() => void) | null;
  onNextVerse: (() => void) | null;
  onApproveCurrent: () => void;
  onKeepCurrent: () => void;
  onUndoCurrent: () => void;
  onHistoryCurrent: () => void;
  /** Opens one note's version history (the row's History link). */
  onHistory: (id: string) => void;
  /** "Inline" verse placement: the verse text drawn above its notes. Absent: pinned at the top. */
  renderVerseHead?: (verse: number) => ReactNode;
  /** Open the quote picker for a note, anchored at its quote cell. */
  onEditQuote: (id: string, anchor: HTMLElement) => void;
  /** The quote picker is open: list shortcuts stay off, Escape closes it. */
  quoteOpen?: boolean;
  onCloseQuote?: () => void;
  /** Flips where the verse text shows (the V key). */
  onTogglePlacement: () => void;
  /** Top view: the verse of the note at the top of the list, as the reader scrolls. */
  onTopVerse?: (verse: number) => void;
  /** Top view: lock or unlock the verse shown at the top (L). */
  onToggleVerseLock?: () => void;
  onStartEdit: () => void;
  onStopEdit: () => void;
  onSaveEdit: () => void;
  onSaveDraft: () => void;
  onRestoreAi: () => void;
  bulk: {
    running: boolean;
    onApprove: (ids: string[]) => Promise<string[]>;
    onKeep: (ids: string[]) => Promise<string[]>;
  };
}

const CHECK_COL = "28px";
const COLS = `${CHECK_COL} 36px minmax(150px, 190px) minmax(96px, 0.6fr) minmax(0, 1.2fr) minmax(0, 1.4fr)`;

// Keys typed into a text field, a Select or its menu are never shortcuts.
function isInFormControl(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select" || el.isContentEditable) return true;
  return el.closest('[role="combobox"],[role="listbox"],[role="option"],[role="menu"],[role="menuitem"]') != null;
}

// Words that differ: red on the original side, green on the new side. No
// strikethrough (it made the original hard to read).
function DiffText({ ops, kind }: { ops: DiffOp[]; kind: "del" | "add" }) {
  const theme = useTheme();
  const color = kind === "del" ? theme.palette.error.main : "#2E9E4F";
  const dark = theme.palette.mode === "dark";
  return (
    <>
      {ops.map((o, i) =>
        o.type === kind ? (
          <Box
            key={i}
            component={kind === "del" ? "del" : "ins"}
            sx={{ bgcolor: alpha(color, dark ? 0.32 : 0.2), textDecoration: "none", borderRadius: "2px" }}
          >
            {o.text}
          </Box>
        ) : (
          <span key={i}>{o.text}</span>
        ),
      )}
    </>
  );
}

function NoteCells({ row, editing, editor, actionsOff, onEdit }: { row: ReviewRow; editing: boolean; editor: ReactNode; actionsOff: boolean; onEdit: () => void }) {
  const { item } = row;
  const gone = item.row_gone;
  const right = rightText(item);
  const seg = useMemo(() => diffSegments(item.master_note, right), [item.master_note, right]);
  const editable = !gone && !actionsOff && row.editable;
  const removed = row.state === "removed";
  return (
    <>
      <Typography
        component="p"
        dir="auto"
        data-review-current-note=""
        sx={{ m: 0, paddingBlockStart: 0.5, fontSize: "0.8125rem", lineHeight: 1.5, whiteSpace: "pre-wrap", textAlign: "start", minWidth: 0 }}
      >
        {gone || removed ? display(item.master_note) : <DiffText ops={seg.master} kind="del" />}
      </Typography>
      <Box sx={{ minWidth: 0 }}>
        <Typography
          component="span"
          data-review-caption=""
          sx={{ display: "block", paddingInline: 1, paddingBlockStart: 0.5, fontSize: "0.6875rem", fontWeight: 700, color: "text.secondary" }}
        >
          {rowCaption(item)}
        </Typography>
        {editing ? (
          editor
        ) : (
          <Box
            // Not editable (kept, removed, locked, a viewer): plain text, so a
            // click falls through to the row and selects it. A disabled button
            // would swallow the click.
            component={editable ? "button" : "div"}
            type={editable ? "button" : undefined}
            onClick={editable ? onEdit : undefined}
            data-review-ai-note=""
            sx={{
              display: "block",
              width: "100%",
              border: "1px solid transparent",
              borderRadius: "6px",
              background: "transparent",
              font: "inherit",
              color: "inherit",
              textAlign: "start",
              cursor: editable ? "text" : "default",
              paddingBlock: 0.5,
              paddingInline: 1,
              // An editable note looks like a text box, so it is clear one click edits it.
              borderColor: editable ? "divider" : "transparent",
              bgcolor: editable ? "background.default" : "transparent",
              "&:hover": editable ? { borderColor: INSPIRE } : undefined,
            }}
          >
            <Box component="span" dir="auto" sx={{ display: "block", fontSize: "0.8125rem", lineHeight: 1.5, whiteSpace: "pre-wrap", textAlign: "start" }}>
              {removed ? (
                <Box component="del" sx={{ color: "text.secondary" }}>{display(right)}</Box>
              ) : gone ? (
                display(right)
              ) : (
                <DiffText ops={seg.right} kind="add" />
              )}
            </Box>
          </Box>
        )}
      </Box>
    </>
  );
}

export function ReviewList(props: ReviewListProps) {
  const {
    rows, currentId, selectionScope, header, editingId, editor, footer, busy, actionsOff, showChecks,
    onSelect, onEdit, onApprove, onNext, onPrev, onPrevVerse, onNextVerse, onApproveCurrent,
    onStartEdit, onStopEdit, onSaveEdit, onSaveDraft, onRestoreAi, onKeepCurrent, onUndoCurrent, onHistoryCurrent, onHistory, renderVerseHead, onTogglePlacement, onTopVerse, onToggleVerseLock, onEditQuote, quoteOpen, onCloseQuote, bulk,
  } = props;
  const theme = useTheme();
  const dark = theme.palette.mode === "dark";
  const ok = theme.palette.success.main;
  const editing = editingId != null;

  const scrollRef = useRef<HTMLDivElement>(null);
  const stickyRef = useRef<HTMLDivElement>(null);
  const [stickyH, setStickyH] = useState(0);
  // Read by the cursor-follow effect without re-running it: in Top view the
  // header's height changes as its verse follows the scroll, and re-running
  // would scroll back to the current note.
  const stickyHRef = useRef(0);
  stickyHRef.current = stickyH;
  useEffect(() => {
    const el = stickyRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setStickyH(el.getBoundingClientRect().height));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Inline verses: rows grouped by verse (a run of rows with the same verse).
  const inline = renderVerseHead != null;
  const groups = useMemo(() => {
    if (!inline) return [{ key: "all", verse: 0, rows }];
    const out: Array<{ key: string; verse: number; rows: ReviewRow[] }> = [];
    for (const r of rows) {
      const last = out[out.length - 1];
      if (last && last.verse === r.item.verse) last.rows.push(r);
      else out.push({ key: r.item.id, verse: r.item.verse, rows: [r] });
    }
    return out;
  }, [rows, inline]);

  // Top view: report the verse of the first note showing below the pinned
  // header as the reader scrolls. A scroll the reader starts (wheel, touch,
  // scrollbar, paging keys) puts the panel in follow mode until the cursor
  // next moves; a scroll the app makes for a cursor move leaves the panel on
  // the current note's verse.
  const readerScrollAt = useRef(-Infinity);
  const cursorMovedAt = useRef(0);
  useEffect(() => {
    cursorMovedAt.current = performance.now();
  }, [currentId]);
  useEffect(() => {
    const box = scrollRef.current;
    if (!box || inline || !onTopVerse) return;
    let frame = 0;
    const report = () => {
      frame = 0;
      if (readerScrollAt.current < cursorMovedAt.current) return;
      const line = box.getBoundingClientRect().top + stickyHRef.current + 8;
      for (const el of box.querySelectorAll<HTMLElement>("[data-review-row]")) {
        if (el.getBoundingClientRect().bottom > line) {
          const v = Number(el.dataset.reviewRowVerse);
          if (v) onTopVerse(v);
          return;
        }
      }
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(report);
    };
    const reader = () => {
      readerScrollAt.current = performance.now();
    };
    // The scrollbar is the box itself: a press on it (not on a row) is a drag.
    const onPointerDown = (e: PointerEvent) => {
      if (e.target === box) reader();
    };
    const PAGING = new Set(["PageDown", "PageUp", "Home", "End"]);
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (PAGING.has(e.key)) reader();
    };
    box.addEventListener("scroll", onScroll, { passive: true });
    box.addEventListener("wheel", reader, { passive: true });
    box.addEventListener("touchmove", reader, { passive: true });
    box.addEventListener("pointerdown", onPointerDown);
    box.addEventListener("keydown", onKey);
    return () => {
      box.removeEventListener("scroll", onScroll);
      box.removeEventListener("wheel", reader);
      box.removeEventListener("touchmove", reader);
      box.removeEventListener("pointerdown", onPointerDown);
      box.removeEventListener("keydown", onKey);
      cancelAnimationFrame(frame);
    };
  }, [inline, onTopVerse]);

  // Keep the current row in view below the pinned header (and, inline, below
  // its pinned verse) as the cursor moves. The first note of a verse brings
  // its verse into view too.
  const keepCurrentInView = useRef(() => {});
  keepCurrentInView.current = () => {
    if (!currentId) return;
    const box = scrollRef.current;
    const el = box?.querySelector<HTMLElement>(`[data-review-row="${CSS.escape(currentId)}"]`);
    if (!box || !el) return;
    const head = el.closest("[data-review-verse-group]")?.querySelector<HTMLElement>("[data-review-verse-head]");
    if (head && el.previousElementSibling === head) head.scrollIntoView({ block: "nearest" });
    el.scrollIntoView({ block: "nearest" });
    // Below md the verse is not pinned (it can be taller than the list), so it covers nothing.
    if (head && getComputedStyle(head).position === "sticky") {
      // The pinned verse covers the top of the list: move a row hidden under it into view.
      const covered = box.getBoundingClientRect().top + stickyHRef.current + head.offsetHeight - el.getBoundingClientRect().top;
      if (covered > 0) box.scrollTop -= covered + 4;
    }
  };
  useEffect(() => keepCurrentInView.current(), [currentId, inline]);
  // The pinned header changed height (its first measurement, or a new verse in
  // the Top panel): after a cursor move, keep the current row clear of it. Not
  // while the reader scrolls, which would snap the list back to the cursor.
  useEffect(() => {
    if (readerScrollAt.current < cursorMovedAt.current) keepCurrentInView.current();
  }, [stickyH]);

  // Keyboard focus must stay in the list for the shortcuts to work: when the
  // element that held it disappears (an approved circle turns disabled, the
  // editor closes), take it back.
  useEffect(() => {
    const active = document.activeElement;
    if (!active || active === document.body || !active.isConnected || (active as HTMLButtonElement).disabled) {
      scrollRef.current?.focus({ preventScroll: true });
    }
  }, [currentId, editing, rows]);

  // Checked notes: only rows on screen; checks on rows that leave are dropped.
  const [sel, setSel] = useState<RapidSelection>(NO_RAPID_SELECTION);
  const carried = carryRapidSelection(sel, selectionScope, rows.map((r) => r.item.id));
  if (carried !== sel) setSel(carried);
  const selected = carried.ids;
  const anchor = carried.anchor;
  const selectedIds = rows.filter((r) => selected.has(r.item.id)).map((r) => r.item.id);
  const setSelected = (ids: Iterable<string>, nextAnchor: string | null = anchor) =>
    setSel({ scope: selectionScope, ids: new Set(ids), anchor: nextAnchor });
  const toggleRow = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next, id);
  };
  const extendTo = (id: string) => {
    const from = rows.findIndex((r) => r.item.id === (anchor ?? currentId));
    const to = rows.findIndex((r) => r.item.id === id);
    if (to < 0) return;
    const next = new Set(selected);
    const [lo, hi] = from < 0 ? [to, to] : [Math.min(from, to), Math.max(from, to)];
    for (let i = lo; i <= hi; i++) next.add(rows[i].item.id);
    setSelected(next, anchor ?? currentId);
  };
  const allChecked = rows.length > 0 && selectedIds.length === rows.length;
  // Checks and the bulk bar are off while an editor is open.
  const selLocked = busy || bulk.running || editing;
  const runBulk = (action: (ids: string[]) => Promise<string[]>) => {
    const scope = selectionScope;
    void action(selectedIds).then((left) => {
      // Rows the action could not finish stay checked, so they are easy to find.
      setSel((prev) => (prev.scope === scope ? { scope, ids: new Set(left), anchor: null } : prev));
    });
    scrollRef.current?.focus({ preventScroll: true });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented) return;
    if (quoteOpen) {
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseQuote?.();
      }
      return;
    }
    const target = e.target as HTMLElement;
    if (target.tagName === "TEXTAREA" && editing) {
      if (e.key === "Escape") {
        e.preventDefault();
        onStopEdit();
      } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.repeat) {
        e.preventDefault();
        if (!busy && !actionsOff) onSaveEdit();
      } else if (e.code === "KeyS" && (e.ctrlKey || e.metaKey) && !e.repeat) {
        // Ctrl+S saves without approving (and keeps the browser's Save dialog away).
        e.preventDefault();
        if (!busy && !actionsOff) onSaveDraft();
      }
      return;
    }
    if (isInFormControl(target)) return;
    if (editing) {
      // Only Esc leaves an open editor; no other shortcut acts meanwhile.
      if (e.key === "Escape") {
        e.preventDefault();
        onStopEdit();
      }
      return;
    }
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    // Letters match the physical key (e.code), so they work on any layout.
    const code = e.code;
    const down = code === "KeyJ" || e.key === "ArrowDown";
    const up = code === "KeyK" || e.key === "ArrowUp";
    if (e.shiftKey && (down || up)) {
      // Shift+J/K extends the checked range by one row.
      e.preventDefault();
      if (selLocked || !showChecks) return;
      const p = rows.findIndex((r) => r.isCurrent);
      const n = p + (down ? 1 : -1);
      if (p < 0 || n < 0 || n >= rows.length) return;
      setSelected([...selected, rows[p].item.id, rows[n].item.id], anchor ?? rows[p].item.id);
      onSelect(rows[n].item.id);
      return;
    }
    // Space or X checks a row: the one whose checkbox or select button has
    // focus, else the current row. Space on a checkbox or an approve circle is
    // left to the button's own click; X on an approve circle checks its row.
    const boxId =
      target.dataset.reviewCheckbox ?? target.dataset.reviewSelect ?? (code === "KeyX" ? target.dataset.reviewApprove : undefined);
    if (
      code === "KeyX" ||
      (e.key === " " && target.dataset.reviewCheckbox == null && target.dataset.reviewApprove == null && (boxId != null || target === e.currentTarget))
    ) {
      e.preventDefault();
      if (e.repeat || selLocked || !showChecks) return;
      const id = boxId ?? currentId;
      if (id) toggleRow(id);
      return;
    }
    if (down) {
      e.preventDefault();
      onNext();
    } else if (up) {
      e.preventDefault();
      onPrev();
    } else if (e.key === "Enter" && (target === e.currentTarget || target.dataset.reviewSelect != null)) {
      e.preventDefault();
      const sel = target.dataset.reviewSelect;
      // Enter on another row's select button makes that row current first.
      if (sel != null && sel !== currentId) onSelect(sel);
      else if (!e.repeat && !actionsOff) onStartEdit();
    } else if (code === "KeyE" && !e.shiftKey) {
      e.preventDefault();
      if (!e.repeat && !actionsOff) onStartEdit();
    } else if (code === "KeyR" && !e.shiftKey) {
      e.preventDefault();
      if (!e.repeat && !busy && !actionsOff) onRestoreAi();
    } else if (code === "KeyO" && !e.shiftKey) {
      e.preventDefault();
      if (!e.repeat && !busy && !actionsOff) onKeepCurrent();
    } else if (code === "KeyV" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      if (!e.repeat) onTogglePlacement();
    } else if (code === "KeyL" && !e.shiftKey && !e.ctrlKey && !e.metaKey && onToggleVerseLock) {
      e.preventDefault();
      if (!e.repeat) onToggleVerseLock();
    } else if (code === "KeyQ" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      if (!e.repeat && currentId) {
        scrollRef.current?.querySelector<HTMLElement>(`[data-review-row="${CSS.escape(currentId)}"] [data-review-quote-edit]`)?.click();
      }
    } else if (code === "KeyH" && !e.shiftKey) {
      e.preventDefault();
      if (!e.repeat && !busy) onHistoryCurrent();
    } else if (code === "KeyU" && !e.shiftKey) {
      e.preventDefault();
      if (!e.repeat && !busy && !actionsOff) onUndoCurrent();
    } else if (code === "KeyA" && !e.shiftKey) {
      e.preventDefault();
      // No auto-repeat: holding A must not approve note after note unread.
      if (!e.repeat && !busy && !actionsOff) onApproveCurrent();
    } else if (e.key === "[" || (code === "BracketLeft" && e.key !== "]")) {
      e.preventDefault();
      onPrevVerse?.();
    } else if (e.key === "]" || (code === "BracketRight" && e.key !== "[")) {
      e.preventDefault();
      onNextVerse?.();
    }
  };

  return (
    <Box sx={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", width: "100%", maxWidth: 1440, mx: "auto" }}>
      <Box
        ref={scrollRef}
        role="region"
        aria-label="Notes to review"
        tabIndex={0}
        onKeyDown={onKeyDown}
        data-review-list=""
        sx={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          paddingInline: 2,
          paddingBlockEnd: 2,
          outline: "none",
          "&:focus-visible": { boxShadow: `inset 0 0 0 2px ${INSPIRE}` },
        }}
      >
        {/* One sticky wrapper (not several stacked ones), with no overflow:hidden
            between it and the scroll container: either breaks position: sticky. */}
        <Box ref={stickyRef} sx={{ position: "sticky", top: 0, zIndex: 3, bgcolor: "background.default", paddingBlockStart: 1 }}>
          {header}
          <Box
            sx={{
              display: { xs: "none", md: "grid" },
              gridTemplateColumns: COLS,
              gap: 1.5,
              alignItems: "center",
              paddingInlineEnd: 1,
              paddingBlock: 0.5,
              borderInlineStart: "3px solid transparent",
              bgcolor: "background.paper",
              border: "1px solid",
              borderColor: "divider",
              // Under the pinned verse panel it continues the panel's box;
              // without one (inline verses) it is the top of the box.
              ...(header ? { borderBlockStart: 0 } : { borderRadius: "10px 10px 0 0" }),
              fontSize: "0.6875rem",
              fontWeight: 700,
              letterSpacing: "0.06em",
              textTransform: "uppercase",
              color: "text.secondary",
            }}
          >
            {showChecks ? (
              <CheckBox
                checked={allChecked ? true : selectedIds.length > 0 ? "mixed" : false}
                label="Select all notes"
                disabled={selLocked}
                onClick={() => setSelected(allChecked ? [] : rows.map((r) => r.item.id), null)}
              />
            ) : (
              <span />
            )}
            <span />
            <span>Status · note</span>
            <span>Quote</span>
            <span>Original</span>
            <span>New</span>
          </Box>
        </Box>

        <Box
          role="list"
          sx={{ bgcolor: "background.paper", border: "1px solid", borderColor: "divider", borderRadius: "0 0 10px 10px" }}
        >
          {groups.map((g) => {
            const body = g.rows.map((r) => {
            const id = r.item.id;
            const approved = r.state === "approved" || r.state === "approvedEdited";
            const closed = r.state === "kept" || r.state === "removed";
            const circleLabel = approved
              ? r.undoable && !actionsOff
                ? "Approved. Click to undo the approval"
                : "Approved"
              : closed
                ? `${r.state === "kept" ? "Original kept" : "Removed"}. Use Undo to change it`
                : r.approvable && !actionsOff
                  ? r.recordOnly
                    ? `Record the decision for note ${id}`
                    : `Approve note ${id}`
                  : "Nothing to approve";
            const canClickCircle = (approved ? r.undoable : !closed && r.approvable) && !actionsOff && !busy && !editing;
            const ringColor = approved || r.approvable ? ok : r.state === "kept" ? "#70C9CC" : r.state === "removed" ? theme.palette.error.main : "text.disabled";
            return (
              <Box
                key={id}
                role="listitem"
                data-review-row={id}
                data-review-row-verse={r.item.verse}
                aria-current={r.isCurrent ? "true" : undefined}
                // A click anywhere on the row makes it current. Controls keep
                // their own click, and a click that ends a text selection selects text.
                onClick={(e: MouseEvent<HTMLDivElement>) => {
                  if (r.isCurrent) return;
                  const el = e.target as HTMLElement;
                  if (el.closest('button, a, input, textarea, label, [role="button"], [role="checkbox"]')) return;
                  const s = window.getSelection();
                  if (s && !s.isCollapsed && s.anchorNode && e.currentTarget.contains(s.anchorNode)) return;
                  onSelect(id);
                }}
                sx={{
                  cursor: r.isCurrent ? "default" : "pointer",
                  "&:hover": r.isCurrent ? undefined : { bgcolor: "action.hover" },
                  display: "grid",
                  gridTemplateColumns: { xs: "1fr", md: COLS },
                  gap: 1.5,
                  alignItems: "start",
                  paddingBlock: 0.5,
                  paddingInlineEnd: 1,
                  borderBottom: "1px solid",
                  borderColor: "divider",
                  borderInlineStart: "3px solid",
                  borderInlineStartColor: r.isCurrent ? INSPIRE : "transparent",
                  bgcolor: r.isCurrent ? alpha(INSPIRE, dark ? 0.12 : 0.07) : "transparent",
                  scrollMarginTop: `${stickyH + 4}px`,
                  scrollMarginBottom: "8px",
                }}
              >
                {showChecks ? (
                  <CheckBox
                    checked={selected.has(id)}
                    label={`Select note ${id}`}
                    rowId={id}
                    disabled={selLocked}
                    onClick={(shift) => (shift ? extendTo(id) : toggleRow(id))}
                  />
                ) : (
                  <span />
                )}
                {/* approve circle: empty ring until approved, then filled with a check */}
                <Box
                  component="button"
                  type="button"
                  data-review-approve={id}
                  aria-label={circleLabel}
                  title={circleLabel}
                  disabled={!canClickCircle}
                  onClick={(e: MouseEvent) => {
                    // A double-click's second click must not act twice.
                    if (e.detail > 1) return;
                    onApprove(id);
                    scrollRef.current?.focus({ preventScroll: true });
                  }}
                  sx={{
                    width: 32,
                    height: 32,
                    border: 0,
                    background: "transparent",
                    padding: 0,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    cursor: canClickCircle ? "pointer" : "default",
                  }}
                >
                  <Box
                    component="span"
                    sx={{
                      width: 20,
                      height: 20,
                      boxSizing: "border-box",
                      borderRadius: "50%",
                      border: "2px solid",
                      borderStyle: approved || r.approvable || closed ? "solid" : "dashed",
                      borderColor: ringColor,
                      bgcolor: approved ? ok : "transparent",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    {approved && (
                      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                        <path d="M2.5 6.2l2.3 2.3 4.7-5" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    )}
                    {r.state === "kept" && (
                      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                        <path d="M2 3.5h6M2 6.5h6" fill="none" stroke="#70C9CC" strokeWidth="1.8" strokeLinecap="round" />
                      </svg>
                    )}
                    {r.state === "removed" && (
                      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                        <path d="M2.5 2.5l5 5M7.5 2.5l-5 5" fill="none" stroke={theme.palette.error.main} strokeWidth="1.8" strokeLinecap="round" />
                      </svg>
                    )}
                  </Box>
                </Box>

                {/* status, ref, note id, support reference: makes this row current;
                    the History link under it opens this note's versions */}
                <Box sx={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 0.25, minWidth: 0 }}>
                <Box
                  component="button"
                  type="button"
                  onClick={() => onSelect(id)}
                  data-review-select={id}
                  sx={{
                    border: 0,
                    background: "transparent",
                    padding: 0,
                    paddingBlockStart: 0.5,
                    font: "inherit",
                    color: "inherit",
                    textAlign: "start",
                    cursor: "pointer",
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "flex-start",
                    gap: 0.5,
                    minWidth: 0,
                  }}
                >
                  <Box component="span" sx={{ display: "flex", alignItems: "center", gap: 0.75, flexWrap: "wrap" }}>
                    <StateChip state={r.state} />
                    <Typography component="span" sx={{ fontSize: "0.6875rem", color: "text.secondary" }}>
                      {r.item.ref_raw}
                    </Typography>
                    <Typography component="bdi" dir="ltr" title="Note ID" sx={{ fontSize: "0.6875rem", color: "text.secondary", fontFamily: "monospace" }}>
                      {id}
                    </Typography>
                  </Box>
                  {r.changed && <ChangedChip />}
                  {(r.flagged || r.tags.length > 0) && (
                    <Box component="span" sx={{ display: "flex", gap: 0.5, flexWrap: "wrap" }} data-review-tags={r.tags.join(";")}>
                      {r.flagged && <FlaggedChip />}
                      {r.tags.map((t) => (
                        <TagChip key={t} tag={t} />
                      ))}
                    </Box>
                  )}
                  <Typography component="span" sx={{ fontSize: "0.75rem", fontWeight: 600, lineHeight: 1.25 }}>
                    {r.originalType !== r.supportRef ? (
                      <>
                        <Box component="del" sx={{ color: "text.secondary", fontWeight: 400 }}>
                          {r.originalType || "no type"}
                        </Box>{" "}
                        → {r.supportRef || "no type"}
                      </>
                    ) : (
                      r.supportRef || "—"
                    )}
                  </Typography>
                </Box>
                <Button
                  size="small"
                  variant="text"
                  data-review-history={id}
                  disabled={busy || editing}
                  onClick={() => onHistory(id)}
                  startIcon={<HistoryIcon sx={{ fontSize: "14px !important" }} />}
                  title="See every version of this note"
                  sx={{ fontSize: 11, fontWeight: 600, minWidth: 0, py: 0, px: 0.5, ml: -0.5, color: "text.secondary", textTransform: "none" }}
                >
                  History
                </Button>
                </Box>

                <Box sx={{ display: "flex", alignItems: "flex-start", gap: 0.25, minWidth: 0 }}>
                  <Typography
                    component="p"
                    dir="auto"
                    data-review-quote=""
                    sx={{ m: 0, paddingBlockStart: 0.5, fontFamily: ORIGINAL_FONT_STACK, fontSize: "1rem", lineHeight: 1.55, textAlign: "start", minWidth: 0, flex: 1 }}
                  >
                    {r.quote || "—"}
                  </Typography>
                  {r.quoteEditable && (
                    <Tooltip title="Change the quote (Q)">
                      <span>
                        <IconButton
                          size="small"
                          data-review-quote-edit={id}
                          aria-label={`Change the quote of note ${id}`}
                          disabled={busy || editing}
                          onClick={(e) => onEditQuote(id, e.currentTarget)}
                          sx={{ mt: 0.25, color: "text.secondary" }}
                        >
                          <EditIcon sx={{ fontSize: 16 }} />
                        </IconButton>
                      </span>
                    </Tooltip>
                  )}
                </Box>

                <NoteCells row={r} editing={editingId === id} editor={editor} actionsOff={actionsOff} onEdit={() => onEdit(id)} />
              </Box>
            );
            });
            if (!renderVerseHead) return body;
            // Inline verses: the verse and its notes are one group, so the
            // verse stays pinned under the column header while its notes scroll.
            // Only at md and up: below that the verse stacks its versions and
            // can be taller than the list, so pinned it would hide its notes.
            return (
              <Box key={`g-${g.key}`} role="none" data-review-verse-group={g.verse}>
                <Box
                  role="listitem"
                  data-review-verse-head={g.verse}
                  sx={{ position: { md: "sticky" }, top: { md: `${stickyH}px` }, zIndex: 2, bgcolor: "background.paper", scrollMarginTop: `${stickyH + 4}px` }}
                >
                  {renderVerseHead(g.verse)}
                </Box>
                {body}
              </Box>
            );
          })}
        </Box>
      </Box>
      {selectedIds.length > 0 ? (
        <Box component="footer" data-review-bulk-bar="" sx={{ bgcolor: "background.paper", borderBlockStart: "1px solid", borderColor: "divider" }}>
          <Stack direction="row" alignItems="center" spacing={1} sx={{ paddingInline: 2.5, paddingBlock: 1, flexWrap: "wrap", rowGap: 0.75 }}>
            <Typography component="span" sx={{ fontWeight: 700, marginInlineEnd: 1 }} aria-live="polite">
              {selectedIds.length} selected
            </Typography>
            <Button
              disabled={selLocked || actionsOff}
              onClick={() => runBulk(bulk.onApprove)}
              startIcon={<CheckIcon />}
              sx={{ minHeight: 36, borderRadius: "12px", fontWeight: 700, bgcolor: ok, color: theme.palette.success.contrastText, "&:hover": { bgcolor: ok, filter: "brightness(0.95)" } }}
            >
              Approve {selectedIds.length}
            </Button>
            <Button
              variant="outlined"
              disabled={selLocked || actionsOff}
              onClick={() => runBulk(bulk.onKeep)}
              sx={{ minHeight: 36, borderRadius: "12px", fontWeight: 700 }}
            >
              Keep master for {selectedIds.length}
            </Button>
            <Button
              disabled={selLocked}
              onClick={() => {
                setSelected([], null);
                scrollRef.current?.focus({ preventScroll: true });
              }}
              sx={{ minHeight: 36, fontWeight: 700 }}
            >
              Clear
            </Button>
            <Typography component="span" variant="caption" color="text.secondary" sx={{ marginInlineStart: "auto !important", textAlign: "end" }}>
              Shift-click or Shift+J/K for a range
            </Typography>
          </Stack>
        </Box>
      ) : (
        footer
      )}
    </Box>
  );
}

// A row's (or the header's select-all) checkbox: a button with the checkbox
// role, not an <input>, so the list's J/K/A shortcuts keep working while it
// has focus (the key handler ignores keys typed into form inputs).
function CheckBox({
  checked,
  label,
  rowId,
  disabled,
  onClick,
}: {
  checked: boolean | "mixed";
  label: string;
  rowId?: string;
  disabled: boolean;
  onClick: (shift: boolean) => void;
}) {
  const on = checked !== false;
  return (
    <Box
      component="button"
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      title={label}
      data-review-checkbox={rowId}
      disabled={disabled}
      onMouseDown={(e: MouseEvent) => {
        // Shift+click picks a range; don't let it select text too.
        if (e.shiftKey) e.preventDefault();
      }}
      onClick={(e: MouseEvent) => onClick(e.shiftKey)}
      sx={{
        width: 28,
        height: 32,
        border: 0,
        background: "transparent",
        padding: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        cursor: disabled ? "default" : "pointer",
      }}
    >
      <Box
        component="span"
        sx={{
          width: 16,
          height: 16,
          boxSizing: "border-box",
          borderRadius: "4px",
          border: "2px solid",
          borderColor: on ? INSPIRE : "text.secondary",
          bgcolor: on ? INSPIRE : "transparent",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {checked === true && (
          <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2.5 6.2l2.3 2.3 4.7-5" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
        {checked === "mixed" && (
          <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M3 6h6" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" />
          </svg>
        )}
      </Box>
    </Box>
  );
}
