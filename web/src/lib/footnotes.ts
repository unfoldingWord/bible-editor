// Footnotes in a verse body (#1490). usfm-js keeps a footnote as one node,
// `{tag:"f", type:"footnote", content:"+ \ft …", endTag:"f*", nextChar?}`,
// at the top level or nested inside a `\zaln-s` milestone or character marker.
// The verse editor's text never shows it, so the footnote band lists the
// verse's notes and lets a translator delete one.
//
// Listing and deleting share one walk, so a band index always names the node
// the delete removes. The walk skips header-band nodes: a note inside a `\sp`
// speaker label belongs to the label (labelNoteTexts, #1366).

import { isHeaderLabelNode, isNoteNode, noteDisplayText } from "./usfm.ts";

export interface BodyFootnote {
  // The note marker without its backslash: "f", "x", "fe", …
  tag: string;
  // The note's readable text, for the band and the confirm dialog.
  text: string;
  // An inner phrase marker this note opens and never closes ("fqa", "fq", …),
  // for a quiet hint on the band's chip (#1498). Absent when every phrase closes.
  openPhrase?: string;
}

// Footnote character markers that wrap a phrase and close with `\<name>*`.
// `\fr` and `\ft` are left out: by convention neither is closed.
const PHRASE_MARKERS = new Set(["fq", "fqa", "fk", "fl", "fw", "fv", "fdc", "fm"]);

// The first phrase marker in a note's raw `content` that is opened and not
// closed before the next marker opens or the note ends (#1498, rule B). This
// also flags the USFM-3-allowed style where the next `\ft` ends the phrase:
// Benjamin chose to hint at every open phrase, but only on the active verse's
// footnote chip, never in the issues menu.
export function openFootnotePhrase(content: string): string | undefined {
  let open: string | null = null;
  for (const [, plus, name, star] of content.matchAll(/\\(\+?)([a-z]+\d*)(\*?)/g)) {
    if (star) {
      if (name === open) open = null;
      continue;
    }
    // A `\+wj …` style marker nests inside the open phrase; it does not end it.
    if (open && plus) continue;
    if (open) return open;
    if (PHRASE_MARKERS.has(name)) open = name;
  }
  return open ?? undefined;
}

type Visit = (node: Record<string, unknown>, container: unknown[], i: number, nested: boolean) => void;

function walkBodyNotes(nodes: unknown[], visit: Visit, nested = false): void {
  nodes.forEach((n, i) => {
    const o = n as Record<string, unknown> | null;
    if (!o || typeof o !== "object" || isHeaderLabelNode(o)) return;
    if (isNoteNode(o)) {
      // usfm-js's toJSON breaks a note met inside `\zaln-s` into pieces: an
      // opener `{tag:"f", content:"+ ", nesting:1}`, then `\ft …` and `f*`
      // nodes. Deleting the opener alone would leave the rest as body text, so
      // such a piece is not offered (none in prod D1 on 2026-11-30).
      if (o["nesting"] === undefined) visit(o, nodes, i, nested);
      return;
    }
    if (Array.isArray(o["children"])) walkBodyNotes(o["children"] as unknown[], visit, true);
  });
}

export function listBodyFootnotes(verseObjects: unknown[] | null | undefined): BodyFootnote[] {
  const out: BodyFootnote[] = [];
  if (!Array.isArray(verseObjects)) return out;
  walkBodyNotes(verseObjects, (o) => {
    const content = typeof o["content"] === "string" ? (o["content"] as string) : "";
    const note: BodyFootnote = { tag: String(o["tag"] ?? "f"), text: noteDisplayText(content) };
    const openPhrase = openFootnotePhrase(content);
    if (openPhrase) note.openPhrase = openPhrase;
    out.push(note);
  });
  return out;
}

// The verse's verseObjects without its `index`-th body note, or null when there
// is no such note. Every other node is kept by reference.
//
// usfm-js parks the space or line break after `\f*` on the note's `nextChar`
// (#1372), and at the end of a USFM line it is the only thing between the words
// on either side. Dropping the note with it would glue those words together
// ("Body\f…\f*⏎more" -> "Bodymore"), so it stays behind as a text node, the
// same shape splitNoteSeparators in replace.ts gives it; usfm-js exports both
// the same. It is dropped only where nothing needs it: a following text node
// already starts with whitespace, or the note was the verse's last node.
export function deleteBodyFootnote(verseObjects: unknown[], index: number): unknown[] | null {
  let seen = 0;
  let target: { container: unknown[]; i: number; nested: boolean } | null = null;
  walkBodyNotes(verseObjects, (_o, container, i, nested) => {
    if (seen++ === index) target = { container, i, nested };
  });
  if (!target) return null;
  const { container, i, nested } = target as { container: unknown[]; i: number; nested: boolean };
  const note = container[i] as Record<string, unknown>;
  const nextChar = typeof note["nextChar"] === "string" ? (note["nextChar"] as string) : "";
  const next = container[i + 1] as Record<string, unknown> | undefined;
  const keepSeparator =
    /^\s+$/.test(nextChar) &&
    (next !== undefined || nested) &&
    !(next && next["type"] === "text" && /^\s/.test(String(next["text"] ?? "")));
  const replacement = keepSeparator ? [{ type: "text", text: nextChar }] : [];
  // A note that ends the verse after a marker (`\q1 \f …\f*⏎\v 6`, EZK 7:5)
  // hands its line break to that marker, so the export reads `\q1⏎\v 6`
  // rather than `\q1 \v 6`. Same USFM either way; this keeps the Door43 diff
  // to the note alone.
  const prev = container[i - 1] as Record<string, unknown> | undefined;
  const handOff =
    !nested && next === undefined && /^\s+$/.test(nextChar) && prev !== undefined &&
    typeof prev["nextChar"] === "string" && /^\s+$/.test(prev["nextChar"] as string) && prev["nextChar"] !== nextChar;
  const rebuild = (nodes: unknown[]): unknown[] => {
    if (nodes === container) {
      const before = handOff ? [...nodes.slice(0, i - 1), { ...prev, nextChar }] : nodes.slice(0, i);
      return [...before, ...replacement, ...nodes.slice(i + 1)];
    }
    let changed = false;
    const out = nodes.map((n) => {
      const o = n as Record<string, unknown> | null;
      if (!o || typeof o !== "object" || !Array.isArray(o["children"])) return n;
      const kids = rebuild(o["children"] as unknown[]);
      if (kids === o["children"]) return n;
      changed = true;
      return { ...o, children: kids };
    });
    return changed ? out : nodes;
  };
  return rebuild(verseObjects);
}

// A structural edit from a verse's bands, saved through Shell's
// saveSectionEdit: a section-header change (editHeaderBand; tag null deletes the
// header) or a footnote delete. Neither changes the verse's editable text.
export type VerseBandEdit =
  | { index: number; tag: string | null; text: string }
  | { deleteFootnote: number };
