// Shared USFM utilities used by both the web client and (transitively
// via the api side) the worker import path. The single source of
// truth for "the plain text of a verse" — both the importer
// (api/src/importParsers.ts) and the alignment save path
// (alignment.ts:alignmentPlainText) call this so the two never drift.

// Concatenate every `text` field in the verseObjects tree, recursing
// into children. Whitespace is collapsed to single spaces and the
// result is trimmed. Mirrors the historical behaviour of the
// importer's extractPlainText; included character-style markers
// like \qs Selah\qs* and \f ... \f* contribute their text via this
// walk (qs nodes carry `text` or `children`; \f carries `content`
// which is NOT named `text`, so footnote prose is intentionally
// excluded — matching what the importer already did).
export function extractPlainText(verseObjects: unknown): string {
  const parts: string[] = [];
  const walk = (vos: unknown[]): void => {
    for (const vo of vos ?? []) {
      if (!vo || typeof vo !== "object") continue;
      const v = vo as { text?: unknown; children?: unknown[] };
      // An in-flow line marker (\p, \q1, …) carries no text but IS a word
      // separator. Without this, a marker that directly abuts the words on
      // either side with no whitespace text node — reachable after an edit
      // moves a poetic line break (`{from}\q2{good}`) — fuses them in the
      // derived plain text used for search / fallback display: "fromgood".
      // Emit a separating space (collapsed below, so no churn when whitespace
      // already surrounds the marker), then keep any leading punctuation usfm-js
      // parked on the marker node. Character wrappers (\qs Selah\qs*) hold inline
      // CONTENT, not a break — fall through so their wrapped word still counts.
      if (isInFlowMarker(vo) && !isCharacterWrapper(vo)) {
        parts.push(" ");
        if (typeof v.text === "string") parts.push(v.text);
        continue;
      }
      // Header/reference/label nodes (`\s1`, `\sp`, `\sr`, `\r`, `\cl`, …)
      // live in the header band (splitSectionHeaders), not the verse body —
      // skip their label text here. Section-heading tags are already
      // excluded by construction (their text is parked on `content`, which
      // this walk never reads), but `\sp` parks its label on `text` exactly
      // like a line marker's same-line text, so without this it leaks into
      // plain_text. `\d` (Psalm superscription) is deliberately NOT in this
      // set — its text IS alignable Hebrew and must keep flowing through.
      if (isHeaderLabelNode(vo)) continue;
      if (typeof v.text === "string") parts.push(v.text);
      if (Array.isArray(v.children)) walk(v.children);
      // The line break after a footnote's `\f*` (#1372, noteHasTrailingSpace).
      if (noteHasTrailingSpace(vo)) parts.push(" ");
    }
  };
  const nodes = foldedContent(verseObjects);
  if (Array.isArray(nodes)) walk(nodes);
  return parts.join("").replace(/\s+/g, " ").trim();
}

// In-flow paragraph / poetry / blank markers. These have no text payload
// (they're position-anchors only) and survive verseObjects round-trips
// as `{type:"paragraph", tag}` (paragraph family) or `{type:"quote", tag}`
// (poetry family) nodes. The display layer turns them into visual line
// breaks / indents; the edit layer surfaces them as visible literal
// `\p`/`\q1` tokens so users can add/remove them.
//
// This is the ONE canonical set. The other consumers that decide
// "marker vs word" derive from it: alignment.ts's LINE_TEXT_MARKER_TAGS
// IS this set, and replace.ts's MARKER_TOKEN_RE is asserted against it by
// a consistency test (marker.test.mjs). When a marker in this class is
// missing here it gets mistaken for an alignable word on the edit
// round-trip — the `\pmo` bug (issue #702): a proofreader's embedded-text
// marker showed up as a draggable word to align.
//
// Coverage note: the `\p`-family embedded/margin/letter markers below are
// the ones present in production ULT/UST (`\pm`, `\pmo`, `\pmc`) plus
// their USFM 3.1 siblings (`\pmr`, `\po`, `\pr`, `\cls`), all of which
// usfm-js parses as `type:"paragraph"` exactly like `\p`. `\qa` acrostic
// headings are handled OUT of this set (see isAcrosticHeading, #708): their
// text is a heading LABEL, not alignable verse body, so they must never be
// tokenized as `\w` words. The list family (`\li*`/`\lh`/`\lf`/`\lim*`) IS in
// this set (see LIST_TAGS / #709): usfm-js gives those NO `type` field, so
// liftMarkerText normalizes them to `type:"paragraph"` line markers first —
// after that they behave exactly like `\p`. Markers still NOT covered:
// `\qr`/`\qc`/`\qd` poetry variants not seen in the current corpus.
//
// List family (USFM 3.1). usfm-js parses these WITHOUT a `type` field —
// `\li1 x` → {tag:"li1", content:"x"}, `\lh`/`\lf`/`\lim*` → {tag, text:"x"} —
// so every type-based predicate skipped them and the marker was dropped (its
// text lost or minted as `\w` words). liftMarkerText normalizes each to a
// `type:"paragraph"` line marker plus a following text node, so they flow
// through the same machinery as `\p` (render, edit round-trip, drift, export).
export const LIST_TAGS: ReadonlySet<string> = new Set([
  "li", "li1", "li2", "li3", "li4",
  "lim", "lim1", "lim2", "lim3", "lim4",
  "lh", "lf",
]);

export const PARAGRAPH_TAGS: ReadonlySet<string> = new Set([
  "p", "m", "mi", "nb", "pi", "pi1", "pi2", "pi3", "pc",
  "pm", "pmo", "pmc", "pmr", "po", "pr", "cls",
  "q", "q1", "q2", "q3", "q4", "qm", "qm1", "qm2", "qm3",
  "li", "li1", "li2", "li3", "li4",
  "lim", "lim1", "lim2", "lim3", "lim4",
  "lh", "lf",
  "b",
]);

// The list-family tag of `node`, or null. Tag-based (usfm-js gives these no
// `type`), so it matches the raw shape; after liftMarkerText normalizes them to
// `type:"paragraph"` it still matches (idempotent — a re-lift is a no-op).
export function listMarkerTag(node: unknown): string | null {
  const o = node as Record<string, unknown> | null;
  if (!o) return null;
  const tag = o["tag"];
  return typeof tag === "string" && LIST_TAGS.has(tag) ? tag : null;
}

// Acrostic heading markers. `\qa` labels the stanzas of an acrostic poem with
// the Hebrew letter that begins them (Psalm 119's Aleph/Beth/…, the acrostics
// of Lamentations). usfm-js parses `\qa Aleph` as `{type:"quote", tag:"qa",
// text:"Aleph"}` — same `type:"quote"` as a `\q1` poetry LINE, which is why
// isInFlowMarker matches it and it DRIFTS to the verse it introduces like any
// line marker (that behaviour is kept). But its text is a heading LABEL, not
// verse body: it must never be surfaced as editable text or minted into a
// draggable `\w` word (the #702 failure, but here the payload is a label — see
// #708). So `\qa` is deliberately OUT of PARAGRAPH_TAGS / LINE_TEXT_MARKER_TAGS
// / MARKER_TOKEN_RE, and instead handled as a heading: liftMarkerText moves its
// label to `content` (invisible to the word/diff walkers, exactly as `\s1`
// section text lives in `content`), extractEditableText skips it, reconcileMarkers
// keeps it as a content node, and the renderer draws it as a heading band.
export const ACROSTIC_HEADING_TAGS: ReadonlySet<string> = new Set(["qa"]);

// True iff `node` is a `\qa` acrostic heading. Tag-based (not type-based) so it
// matches both the raw usfm-js shape (`type:"quote"`, label on `text`) and our
// normalized shape (label moved to `content` by liftMarkerText).
export function isAcrosticHeading(node: unknown): boolean {
  const o = node as Record<string, unknown> | null;
  if (!o) return false;
  const tag = o["tag"];
  return typeof tag === "string" && ACROSTIC_HEADING_TAGS.has(tag);
}

// Door43 writes every acrostic heading with its letter as words (`\qa \w
// AYIN|…\w*`; PSA 119:160 UST `\qa \w SIN…\w* \w and…\w* \w SHIN…\w*`).
// usfm-js parses that as an EMPTY `qa` node followed by ordinary words, so every
// reader took the letter for verse text (#1599). The stored tree keeps that flat
// shape: stored rows, the import and the nightly compare all hold it, and a
// changed shape would read as an edit. So nothing converts it. Readers look at
// the tree through this function instead, which shows each such heading as the
// one node `\qa Aleph` gives (label on `content`, #708), with the nodes it
// stands for in `foldedFrom` for a caller that writes the tree back
// (unfoldAcrosticHeadings). Never store or send the folded view.
//
// The label is one Hebrew letter name (ACROSTIC_LETTERS), or two joined by
// "and", as unaligned `\w` words. Words after it are verse text, whatever
// follows the `\qa` line. Anything else after a `\qa` is left alone, as before.
// Returns the same array when the verse has no such heading. Top-level only:
// `\qa` never nests.
export function foldAcrosticHeadings(verseObjects: unknown[]): unknown[] {
  if (!Array.isArray(verseObjects) || !verseObjects.some(isAcrosticHeading)) return verseObjects;
  const out: unknown[] = [];
  let folded = false;
  for (let i = 0; i < verseObjects.length; i++) {
    const node = verseObjects[i];
    const end = isAcrosticHeading(node) ? acrosticWordsEnd(verseObjects, i) : 0;
    if (end === 0) {
      out.push(node);
      continue;
    }
    const nodes = verseObjects.slice(i, end);
    const content = nodes.map((n) => String((n as Record<string, unknown>)["text"] ?? "")).join("").replace(/\s+/g, " ").trim();
    out.push({ ...(node as Record<string, unknown>), content, foldedFrom: nodes });
    folded = true;
    i = end - 1;
  }
  return folded ? out : verseObjects;
}

// Every label in Door43's LAM and PSA 119, ULT and UST (220, 2026-12-29).
// Exact, upper case: "He" opening a verse is no label. Mirrored in
// api/src/importParsers.ts.
const ACROSTIC_LETTERS: ReadonlySet<string> = new Set([
  "ALEPH", "BETH", "GIMEL", "DALETH", "HE", "WAW", "ZAYIN", "HETH", "TETH", "YODH", "KAPH", "LAMEDH", "MEM",
  "NUN", "SAMEKH", "AYIN", "PE", "TSADE", "TSADHE", "QOPH", "RESH", "SIN", "SHIN", "TAV", "TAW",
]);

// The index after the label words of the `\qa` at `start`, or 0 when it is not
// a heading written as words. White space after the label belongs to it only
// before a line marker or the verse end; before verse text it separates that.
function acrosticWordsEnd(verseObjects: unknown[], start: number): number {
  const at = (i: number) => (verseObjects[i] ?? {}) as Record<string, unknown>;
  const opener = at(start);
  if (opener["text"] || opener["content"] !== undefined || opener["children"] !== undefined) return 0;
  const isSpace = (i: number) => at(i)["type"] === "text" && !/\S/.test(String(at(i)["text"] ?? ""));
  const skip = (i: number): number => (isSpace(i) ? skip(i + 1) : i);
  const word = (i: number) => (at(i)["type"] === "word" && at(i)["tag"] === "w" ? String(at(i)["text"]) : "");
  const first = skip(start + 1);
  if (!ACROSTIC_LETTERS.has(word(first))) return 0;
  const and = skip(first + 1);
  const second = skip(and + 1);
  const end = (word(and) === "and" && ACROSTIC_LETTERS.has(word(second)) ? second : first) + 1;
  // Text fused to the label ("AYIN.") is no bare label.
  if (at(end)["type"] === "text" && /^\S/.test(String(at(end)["text"] ?? ""))) return 0;
  const next = skip(end);
  return next >= verseObjects.length || (isInFlowMarker(at(next)) && !isCharacterWrapper(at(next))) ? next : end;
}

// The stored tree of a folded view: each folded heading's own nodes again.
export function unfoldAcrosticHeadings(verseObjects: unknown[]): unknown[] {
  return verseObjects.flatMap((n) => {
    const nodes = (n as { foldedFrom?: unknown } | null)?.foldedFrom;
    return Array.isArray(nodes) ? nodes : [n];
  });
}

function foldedContent(verseObjects: unknown): unknown {
  const vo = (verseObjects as { verseObjects?: unknown } | null)?.verseObjects ?? verseObjects;
  return Array.isArray(vo) ? foldAcrosticHeadings(vo) : verseObjects;
}

// A verse row as the web app uses it: `plain_text` without the letter of an
// acrostic heading written as words. The stored column keeps the letter (the
// server derives it, see verses.patch), so every row that comes from the server
// passes through here. The same object for any other row.
export function withBodyPlainText<T extends { content?: unknown; plain_text?: string | null }>(row: T): T {
  const vo = (row?.content as { verseObjects?: unknown } | null)?.verseObjects;
  if (!Array.isArray(vo) || foldAcrosticHeadings(vo) === vo) return row;
  const plain_text = extractPlainText(vo);
  return plain_text === row.plain_text ? row : { ...row, plain_text };
}

// Text typed before #1599 (a keystroke draft kept in the browser) still holds
// the letter where the old editor showed it: in front of the heading's line
// marker, or at the end. Saved as it is, the letter would go in a second time,
// as verse text. Dropped only when exactly one such place holds it; otherwise
// the text is left alone. Only for a draft known to be that old
// (oldDraftText.ts): in newer text the letter is the translator's own word.
export function dropTypedHeadingLetter(content: unknown, typed: string): string {
  const folded = foldedContent(content);
  if (!Array.isArray(folded)) return typed;
  let out = typed;
  for (const n of folded as { content?: string; foldedFrom?: unknown }[]) {
    if (!Array.isArray(n?.foldedFrom)) continue;
    const parts = out.split(new RegExp(`(?<!\\S)${n.content}(?=\\s*(?:\\\\|$))`));
    if (parts.length === 2) out = `${parts[0].trimEnd()} ${parts[1].trimStart()}`.trim();
  }
  return out;
}

// Section heading tags that are translator-supplied and NOT alignable to
// source words. Rendered as separate header bands above the verse body.
// `\d` (Psalm superscription) is a heading-like marker (usfm-js 3.5.0 emits
// it with no `type`), but its text IS alignable Hebrew — explicitly EXCLUDED
// from this set so it stays in the verse body alongside its `\zaln-s` markup.
export const SECTION_HEADER_TAGS: ReadonlySet<string> = new Set(["s1", "s2", "s3", "s4", "ms", "ms1", "ms2"]);

// Header/reference/label markers usfm-js parses WITHOUT a `type` field at
// all (unlike `\s1`-`\s4`/`\ms*`, which carry `type:"section"`) — `\sp`
// (speaker label, parked on `text`), `\sr` (section reference range),
// `\r` (parallel passage reference), `\cl` (chapter label) — the latter
// three parked on `content`. Same treatment as SECTION_HEADER_TAGS: hoisted
// out of the verse body into the header-band affordance, never alignable
// verse text. See #710. Deliberately EXCLUDES `\s5` (legacy chunk marker,
// also typeless in some usfm-js shapes but structurally a chunk BOUNDARY,
// not a label — bucketing it here would render an empty header band for
// every occurrence).
export const HEADER_LABEL_TAGS: ReadonlySet<string> = new Set(["sp", "sr", "r", "cl"]);

// True iff `node` is a hoistable header/reference/label node — the union of
// SECTION_HEADER_TAGS (`type:"section"`) and HEADER_LABEL_TAGS (no `type`
// field). The ONE predicate every "this lives in the header band, not the
// verse body" call site shares (splitSectionHeaders here, the editable-text
// skip below, segmentByParagraphs in highlight.ts, saveSectionEdit in
// Shell.tsx) so they can't drift apart the way the #702 p-family allowlists
// did.
export function isHeaderLabelNode(node: unknown): boolean {
  const o = node as Record<string, unknown> | null;
  if (!o || typeof o["tag"] !== "string") return false;
  const tag = o["tag"] as string;
  if (o["type"] === "section") return SECTION_HEADER_TAGS.has(tag);
  if (o["type"] !== undefined) return false;
  return HEADER_LABEL_TAGS.has(tag);
}

export interface SectionHeader {
  tag: string;
  text: string;
  // The text of each footnote or cross reference inside a `\sp` label written
  // as words (labelNoteTexts), shown read-only beside the label (#1366).
  // Absent when the label holds none.
  notes?: string[];
}

export interface SplitContent {
  sections: SectionHeader[];
  body: unknown[];
}

// Split a verse's verseObjects into:
//   - sections: leading `\s1`/`\s2`/`\s3` heading nodes (plus the typeless
//     `\sp`/`\sr`/`\r`/`\cl` label family — see isHeaderLabelNode), hoisted
//     out for separate header-band rendering. Source-unalignable.
//   - body: everything else, preserved in original order (paragraph
//     markers, words, milestones, `\d` Psalm superscriptions).
// USFM places section headers before the verse they introduce, so in
// practice these come from the leading slice of the verseObjects array.
// We pull section nodes from anywhere in the array defensively.
export function splitSectionHeaders(verseObjects: unknown[] | undefined | null): SplitContent {
  const sections: SectionHeader[] = [];
  const body: unknown[] = [];
  if (!Array.isArray(verseObjects)) return { sections, body };
  for (const node of verseObjects) {
    const o = node as Record<string, unknown> | null;
    if (o && isHeaderLabelNode(o)) {
      const notes = labelNoteTexts(o);
      sections.push({ tag: o["tag"] as string, text: headerLabelText(o), ...(notes.length > 0 ? { notes } : {}) });
      continue;
    }
    body.push(node);
  }
  return { sections, body };
}

// The text of a header/label node (isHeaderLabelNode) as the header band shows
// it. usfm-js stores the heading text as `content` on \s* nodes (not `text`,
// which is what \d uses); `\sp` parks its label on `text`; a label written as
// words holds them as `children` (nestWordLabels). Trailing newlines that
// usfm-js appends are dropped.
export function headerLabelText(node: unknown): string {
  const o = node as Record<string, unknown> | null;
  if (!o) return "";
  if (isWordLabelNode(o)) {
    const parts: string[] = [];
    const walk = (nodes: unknown[]): void => {
      for (const n of nodes) {
        const c = n as Record<string, unknown> | null;
        if (!c) continue;
        if (typeof c["text"] === "string") parts.push(c["text"]);
        if (Array.isArray(c["children"])) walk(c["children"] as unknown[]);
        // usfm-js parks the space or line break after a closed marker (`\f*`)
        // on its `nextChar` (#1366): without it the words on either side of a
        // footnote read as one ("Thewoman"). Whitespace only: the band edit's
        // baseline (editWordLabel) splits out just that, so the two agree.
        if (c["type"] !== "word" && typeof c["nextChar"] === "string" && /^\s+$/.test(c["nextChar"])) parts.push(c["nextChar"]);
      }
    };
    walk(o["children"] as unknown[]);
    return parts.join("").replace(/\s+/g, " ").trim();
  }
  return String(o["content"] ?? o["text"] ?? "").replace(/\n+$/, "").trim();
}

// The footnotes and cross references inside a `\sp` label written as words
// (#1366), as the band shows them: each note's text with its caller and
// markers dropped (`+ \ft A note.` -> `A note.`, `- \xo 1:1 \xt Gen 1:1` ->
// `1:1 Gen 1:1`). headerLabelText leaves them out, and since #1354 a note on a
// `\sp` line lives inside the label, so without this the translator could not
// see it. Read-only: a band edit keeps the note node as it is.
const NOTE_TAGS: ReadonlySet<string> = new Set(["f", "fe", "x", "ef", "ex"]);

// A footnote or cross reference (`\f … \f*`, `\x … \x*`) whose `nextChar`
// holds only whitespace (#1372). usfm-js parks the space or line break after
// the note's closing marker there, not in a text node, so at the end of a USFM
// line (`\w Body\w*\f + \ft note\f*⏎\w more\w*`) it is the only thing between
// the words on either side: plain, editable and rendered text read it as a
// space, and the edit engine splits it into a text node (splitNoteSeparators
// in replace.ts). Mirror of the same rule in api/src/importParsers.ts
// extractPlainText (plainTextParity.test.mjs).
export function noteHasTrailingSpace(node: unknown): boolean {
  const o = node as Record<string, unknown> | null;
  if (!o || typeof o["nextChar"] !== "string" || !/^\s+$/.test(o["nextChar"])) return false;
  return isNoteNode(o);
}

// A footnote or cross reference node: usfm-js types `\f` "footnote"; the other
// note markers (`\x`, `\fe`, …) come through typeless with their tag.
export function isNoteNode(node: unknown): boolean {
  const o = node as Record<string, unknown> | null;
  if (!o) return false;
  const tag = o["tag"];
  return o["type"] === "footnote" || (o["type"] === undefined && typeof tag === "string" && NOTE_TAGS.has(tag));
}

// A note's readable text: its `content` (`+ \ft Instead of \fqa Diblah\fqa*, …`)
// without the caller and the inner markers. A closing marker goes without a
// trailing gap, so `\fqa Diblah\fqa*,` reads "Diblah," not "Diblah ,".
export function noteDisplayText(content: string): string {
  return content
    .replace(/^\s*[^\s\\]\s+/, "")
    .replace(/\\\+?[a-z]+\d*\*/g, "")
    .replace(/\\\+?[a-z]+\d*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
export function labelNoteTexts(node: unknown): string[] {
  if (!isWordLabelNode(node)) return [];
  const out: string[] = [];
  const walk = (nodes: unknown[]): void => {
    for (const n of nodes) {
      const c = n as Record<string, unknown> | null;
      if (!c) continue;
      if (isNoteNode(c) && typeof c["content"] === "string") {
        const text = noteDisplayText(c["content"] as string);
        if (text) out.push(text);
        continue;
      }
      if (Array.isArray(c["children"])) walk(c["children"] as unknown[]);
    }
  };
  walk((node as Record<string, unknown>)["children"] as unknown[]);
  return out;
}

// A header band edit: the label node rewritten with a new tag and text.
// usfm-js stores \s* heading text (and `\sr`/`\r`/`\cl` label text) in
// `content` (with a trailing \n that the renderer/exporter expects); only `\sp`
// parks it on `text` instead — splitSectionHeaders/isHeaderLabelNode read
// either, but always WRITE `content` here so every tag round-trips the same way
// (usfm-js's toUSFM accepts `content` for all of them — #710). The edit
// dropdown only ever offers s1/s2/s3, so a `\sp`/`\sr`/`\r`/`\cl` label
// retagged through it becomes a section heading and must gain
// `type:"section"` — carrying the OLD node's (absent) type forward would make
// isHeaderLabelNode stop recognizing the result on the next render (it's
// typeless and "s1" isn't in HEADER_LABEL_TAGS), silently orphaning it from
// the header band even though the data itself stays intact.
// A label written as words (nestWordLabels, #1350) drops its words for the new
// text: keeping `children` beside `content` would export the label twice. A
// save that changes neither tag nor text keeps the words as they were.
export function rewriteHeaderLabel(node: Record<string, unknown>, tag: string, text: string): Record<string, unknown> {
  if (isWordLabelNode(node) && tag === node["tag"] && text === headerLabelText(node)) return node;
  const { text: _drop, type: _dropType, ...kept } = node;
  // Only a word label's words are dropped; any other header node keeps its
  // children as the band edit always did.
  const rest = isWordLabelNode(node) ? (({ children: _c, endTag: _e, ...r }) => r)(kept) : kept;
  const type = SECTION_HEADER_TAGS.has(tag) ? "section" : undefined;
  return { ...rest, ...(type ? { type } : {}), tag, content: `${text}\n` };
}

// A `\sp` speaker label written as words (#1350). Door43 en_ust Song of Songs
// writes most of its labels as `\sp \w The|…\w* \w woman|…\w* …`; usfm-js
// parses that as an EMPTY `sp` node followed by ordinary `\w` body words, so
// every walker (plain text, the editable text, the aligner, the renderer) read
// the label as verse body. Move the words into the `sp` node as `children`,
// with `endTag: ""`: then isHeaderLabelNode's skip covers them everywhere, and
// usfm-js renders the node back to exactly the same bytes (`\sp ` then the
// children; the empty endTag stops it writing a closing `\sp-e\*`).
// The run nested is what USFM gives the label: every `\w` word, text node,
// `\zaln` milestone, footnote and character marker (`\add`, `\nd`, `\x`, …;
// #1354) after the `sp` up to the next node of any other kind (the
// `\q1` or `\ts\*` that follows it in every real case) or the verse end. Only
// an `sp` with no text (an empty `text` counts as none and is dropped),
// content or children of its own is touched, and only when the run holds at
// least one `\w` word. A `\zaln` milestone may join the run only if everything
// inside it is words, text and milestones: one that opens on a label word and
// closes in the body holds the `\q1` and body words after it, so a label that
// meets such a milestone is not nested at all and keeps main's shape. Every
// other tree is returned as is. Top-level only, idempotent. Mirrors
// nestWordLabels in api/src/importParsers.ts, which the import runs so the
// stored tree has this shape (plainTextParity.test.mjs pins the two together).
export function nestWordLabels(verseObjects: unknown[]): unknown[] {
  if (!Array.isArray(verseObjects)) return verseObjects;
  let out: unknown[] | null = null;
  for (let i = 0; i < verseObjects.length; i++) {
    const node = verseObjects[i];
    if (isEmptyLabelOpener(node)) {
      let j = i + 1;
      let words = 0;
      let clean = true;
      while (j < verseObjects.length) {
        const kind = labelRunKind(verseObjects[j]);
        if (kind === null) {
          // A milestone (or character marker) that spans past the label:
          // leave this label alone.
          if (isLabelRunContainer(verseObjects[j])) clean = false;
          break;
        }
        words += kind;
        j++;
      }
      if (clean && words > 0) {
        const { text: _empty, ...opener } = node as Record<string, unknown>;
        out ??= verseObjects.slice(0, i);
        out.push({ ...opener, children: verseObjects.slice(i + 1, j), endTag: "" });
        i = j - 1;
        continue;
      }
    }
    if (out) out.push(node);
  }
  return out ?? verseObjects;
}

// A `\sp` label written as words, as nestWordLabels stores it: its words are
// `children`, and it has no `content` or (non-empty) `text` of its own. The one
// test every reader of that shape shares (headerLabelText, the edit engine's
// withWordLabelsAsText, the print preview, the save's quote curling, the
// aligner's source coverage). Only `\sp`: nestWordLabels nests nothing else, so
// another header-label node with `children` keeps its old handling.
export function isWordLabelNode(node: unknown): boolean {
  const o = node as Record<string, unknown> | null;
  if (!o || o["tag"] !== "sp" || !isHeaderLabelNode(o) || !Array.isArray(o["children"])) return false;
  return o["content"] === undefined && (o["text"] === undefined || o["text"] === "");
}

// A `\sp` speaker label of either shape: written as words (isWordLabelNode),
// or as plain text (`\sp The woman`, usfm-js `{tag:"sp", text}`; a header-band
// edit writes `content`). The edit engine holds both aside for an edit
// (withWordLabelsAsText in replace.ts, #1354): shown to it, a plain-text label
// was blanked by the punctuation relayout or dropped by an edit across it. An
// empty `sp` that was not nested is neither: it keeps main's handling.
export function isSpeakerLabelNode(node: unknown): boolean {
  if (isWordLabelNode(node)) return true;
  const o = node as Record<string, unknown> | null;
  if (!o || o["tag"] !== "sp" || !isHeaderLabelNode(o) || o["children"] !== undefined) return false;
  const label = typeof o["content"] === "string" ? o["content"] : o["text"];
  return typeof label === "string" && label.trim() !== "";
}

function isEmptyLabelOpener(node: unknown): boolean {
  const o = node as Record<string, unknown> | null;
  if (!o || o["tag"] !== "sp" || o["type"] !== undefined) return false;
  return (o["text"] === undefined || o["text"] === "") && o["content"] === undefined && o["children"] === undefined;
}

function isZalnMilestone(node: unknown): boolean {
  const o = node as Record<string, unknown> | null;
  return !!o && o["type"] === "milestone" && o["tag"] === "zaln";
}

// The markers that are part of a `\sp` line and so of its label (#1354): a
// footnote (`\f … \f*`, which usfm-js types "footnote"), and a closed
// character or note marker from this list (`\add … \add*`, `\nd`, `\k`,
// `\x … \x*`, `\fe`: no type, and an `endTag` that is its tag plus `*`). An
// explicit list (#1366): `\va`, `\vp`, `\ca` and `\fig` are closed markers
// too, but no part of a label; a `\va` after a flat label was moved into it
// and vanished from the body. Mirror of LABEL_INLINE_TAGS in
// api/src/importParsers.ts (plainTextParity.test.mjs pins the two together).
const LABEL_INLINE_TAGS: ReadonlySet<string> = new Set([
  // notes
  "f", "fe", "x", "ef", "ex",
  // character markers
  "add", "addpn", "bd", "bdit", "bk", "dc", "em", "it", "jmp", "k", "nd", "ndx", "no", "ord", "pn", "png", "pro",
  "qac", "qs", "qt", "rb", "rq", "sc", "sig", "sls", "sup", "tl", "wa", "wg", "wh", "wj", "xt",
]);
// usfm-js tags a nested character marker with its `+` (`\+nd` -> "+nd"), and
// types `\qs`, `\qac`, `\qt` "quote" (review of #1366): both still count.
const QUOTE_TYPED_CHAR_TAGS: ReadonlySet<string> = new Set(["qs", "qac", "qt"]);
function isLabelInlineMarker(o: Record<string, unknown>): boolean {
  if (o["type"] === "footnote") return true;
  const tag = o["tag"];
  if (typeof tag !== "string" || o["endTag"] !== `${tag}*`) return false;
  const bare = tag.startsWith("+") ? tag.slice(1) : tag;
  if (o["type"] === "quote") return QUOTE_TYPED_CHAR_TAGS.has(bare);
  return o["type"] === undefined && LABEL_INLINE_TAGS.has(bare);
}

// A node a label's run may hold that can itself hold other nodes.
function isLabelRunContainer(node: unknown): boolean {
  const o = node as Record<string, unknown> | null;
  return !!o && (isZalnMilestone(o) || isLabelInlineMarker(o));
}

// How a node counts in a label's run: the number of `\w` words it holds (0 for
// a text node), or null when it ends the run — any other node, and a milestone
// or marker with anything but words, text, milestones and markers inside it.
function labelRunKind(node: unknown): number | null {
  const o = node as Record<string, unknown> | null;
  if (!o) return null;
  if (o["type"] === "text") return typeof o["text"] === "string" ? 0 : null;
  if (o["type"] === "word") return o["tag"] === "w" ? 1 : null;
  if (!isLabelRunContainer(o)) return null;
  let words = 0;
  for (const c of (o["children"] as unknown[] | undefined) ?? []) {
    const k = labelRunKind(c);
    if (k === null) return null;
    words += k;
  }
  return words;
}

// usfm-js stores poetry markers (\q1, \q2, \qm*) as `{type:"quote", tag}`
// and plain-paragraph markers (\p, \m, \pi*, \nb, \b) as
// `{type:"paragraph", tag}`. Both are inert structural anchors that we
// render and surface for editing in the same way. `\ts\*` (translator-
// section chunk milestone) is parsed by usfm-js as `{tag:"ts",
// content:"\\*"}` with no `type` field — we treat it as in-flow too so
// it surfaces in the editor as a visible chunk divider.
export function isInFlowMarker(node: unknown): boolean {
  const o = node as Record<string, unknown> | null;
  if (!o) return false;
  const t = o["type"];
  if ((t === "paragraph" || t === "quote") && typeof o["tag"] === "string") return true;
  if (isTsMilestone(o)) return true;
  return false;
}

// True iff `node` is a `\ts\*` translator-section chunk milestone, in ANY of the
// shapes usfm-js has produced for it. This predicate exists because matching only
// the legacy shape was a silent no-op on real data for as long as we've shipped
// usfm-js 3.5.0: it parks the whole marker in the tag (`{tag:"ts\\*"}`) and emits
// no `type` and no `content`, so the `tag === "ts"` test never fired. The visible
// cost was Micah 4 — a verse whose trailing marker run ended in a `\ts\*` failed
// to seed the next verse's lookback band at all (extractTrailingMarkers saw an
// unrecognized node and stopped scanning), and the divider itself never rendered.
// Shapes, newest first:
//   usfm-js 3.5.0, well-formed  → {tag:"ts\\*"}
//   editor-written, malformed   → {tag:"ts*"}     (repaired on export)
//   legacy usfm-js              → {tag:"ts", content:"\\*"|"*"}
// Mirrors isTsMilestone in api/src/importParsers.ts — keep the two in sync.
export function isTsMilestone(node: unknown): boolean {
  const o = node as Record<string, unknown> | null;
  if (!o) return false;
  const tag = o["tag"];
  if (tag === "ts\\*" || tag === "ts*") return true;
  return tag === "ts" && (o["content"] === "\\*" || o["content"] === "*");
}

// Character-style wrapper tags that usfm-js parses as `type:"quote"` but which
// hold verse CONTENT, not a line break — mirrors ALIGNMENT_WRAPPER_TAGS in
// alignment.ts (kept local: usfm.ts is the lower layer and can't import it).
const CHARACTER_WRAPPER_TAGS: ReadonlySet<string> = new Set(["qs"]);

// usfm-js gives BOTH poetry/paragraph line markers (`\q1`, `\qa`) and same-line
// character-style wrappers (`\qs Selah\qs*`) `type:"quote"`, so isInFlowMarker
// matches both. A character wrapper holds verse CONTENT (aligned `\zaln`/`\w`
// children, or its own `text`), not a line break, and must be treated as a
// content wrapper everywhere — surfaced via its children/text, never as a
// literal `\qs` token. A well-closed one carries a non-empty `endTag` (`\qs*`);
// an upstream tool can emit it WITHOUT its close (older gatewayEdit mishandled
// Selah this way → `{tag:"qs", endTag:""}`), so we also match the known wrapper
// tag defensively. Real line markers have neither.
export function isCharacterWrapper(node: unknown): boolean {
  const o = node as Record<string, unknown> | null;
  if (!o) return false;
  if (typeof o["endTag"] === "string" && o["endTag"] !== "" && typeof o["tag"] === "string" && CHARACTER_WRAPPER_TAGS.has(o["tag"]))
    return true;
  return typeof o["tag"] === "string" && CHARACTER_WRAPPER_TAGS.has(o["tag"]);
}

// A character wrapper holds verse content that belongs to THIS verse and must
// stay put — only true line markers lead the NEXT verse and may drift onto it.
// Used by the trailing-marker drift pair so a verse-final `\qs Selah[\qs*]`
// isn't peeled off and shown on the following verse.
function isDriftableMarker(node: unknown): boolean {
  if (!isInFlowMarker(node)) return false;
  const o = node as Record<string, unknown>;
  if (typeof o["endTag"] === "string" && o["endTag"] !== "") return false;
  if (isCharacterWrapper(node)) return false;
  // A `\ts\*` chunk milestone marks a translator-section boundary AT the point it
  // sits — it is not a line marker leading the next verse, so it stays in the
  // verse that holds it and is rendered there rather than ghosted forward into
  // the next verse's lookback band. It is still transparent to the trailing-run
  // scan (trailingMarkerRunStart) so real line markers behind it still drift.
  if (isTsMilestone(node)) return false;
  return true;
}

// usfm-js attaches the leading punctuation that follows an in-flow marker on
// the same source line — the opening quote in `\q2 “I am…`, the `{` that opens
// a word-addition — to the MARKER node's own `text` field:
//   { tag:"q2", type:"quote", text:"“" }
// We otherwise treat in-flow markers as text-less position anchors, so that
// text is invisible in display/editing and silently dropped when
// reconcileMarkers rebuilds the marker from its tag alone. Split it out into a
// plain text node right after the marker so every consumer (the segment
// renderer, the edit baseline, the marker reconcile) sees it as ordinary
// leading line text. Lossless on export — `\q2 “` round-trips identically
// whether the quote sits on the marker node or in a following text node.
// Top-level only: in aligned source, markers never nest inside a milestone.
export function liftMarkerText(verseObjects: unknown[]): unknown[] {
  if (!Array.isArray(verseObjects)) return verseObjects;
  const out: unknown[] = [];
  for (const node of verseObjects) {
    const o = node as Record<string, unknown> | null;
    // A `\qa` acrostic heading (`\qa Aleph`) is `type:"quote"` too, so
    // isInFlowMarker matches it — but its `text` is a heading LABEL, not verse
    // body. Move that label to `content` (mirroring how `\s1` section text
    // lives in `content`) so it is INVISIBLE to the word/diff walkers that read
    // `text` only (walkLeaves / rebuildRaw / extractPlainText) — the label can
    // then never be minted into a draggable `\w` word on the edit round-trip
    // (#708). Keep `type:"quote"` so the heading still drifts to the verse it
    // introduces. Idempotent: a node already carrying its label on `content`
    // (post-save, or a second lift) is passed through untouched.
    if (o && isAcrosticHeading(o)) {
      if (typeof o["text"] === "string" && o["text"] !== "") {
        const { text, ...rest } = o;
        out.push({ ...rest, content: String(text).replace(/\n+$/, "") });
      } else {
        out.push(node);
      }
      continue;
    }
    // \li*/\lh/\lf/\lim* list family. usfm-js gives these NO `type` field, so
    // every type-based predicate (isInFlowMarker, the renderer, the edit round-
    // trip) skipped them — the marker was dropped and its text lost or minted as
    // `\w` words (#709). Normalize to a `type:"paragraph"` line marker so all
    // that machinery just works, exactly as the `\p`-family already does. The
    // item text usfm-js parked on `content` (bare `\li1 text`) or `text`
    // (`\lh`/`\lf`/`\lim*`) is lifted into a following text node so it is
    // alignable verse body, like the text after a `\p`. A marker with neither
    // (aligned content already broke out into sibling `\w`/`\zaln` nodes, or a
    // standalone `\li1`) just gets its `type`. toUSFM round-trips all of these
    // losslessly. Idempotent: a normalized `{type:"paragraph",tag:"li1"}` has no
    // content/text, so a re-lift adds no sibling and leaves it unchanged.
    if (o && listMarkerTag(o)) {
      const { content, text, type: _type, ...rest } = o;
      const label = typeof content === "string" ? content : typeof text === "string" ? text : "";
      out.push({ ...rest, type: "paragraph" });
      if (label !== "") out.push({ type: "text", text: label });
      continue;
    }
    // A character wrapper (`\qs Selah\qs*`) is `type:"quote"` so isInFlowMarker
    // matches it, but its `text` is CONTENT held between `\qs … \qs*`, not a
    // quote parked on a line marker. Lifting it would move the word OUTSIDE the
    // wrapper (`\qs\qs* Selah`) — so skip wrappers; only lift true line markers.
    if (o && isInFlowMarker(o) && !isCharacterWrapper(o) && typeof o["text"] === "string" && o["text"] !== "") {
      const { text, ...rest } = o;
      out.push(rest);
      out.push({ type: "text", text });
    } else {
      out.push(node);
    }
  }
  return out;
}

// Peel trailing in-flow paragraph / quote markers off a verse's
// verseObjects array. USFM places markers BEFORE the verse they lead
// (`\q1 \v 9 ...`), but usfm-js attaches them to the PREVIOUS verse's
// content_json — so the `\q1` that visually introduces the first line
// of verse 9 actually lives at the end of verse 8. The display layer
// uses this to drift those trailing markers down to the verse they
// were meant to introduce, while the data stays USFM-correct on disk.
//
// Walks backward from the end of the array, collecting consecutive
// in-flow markers. Stops at the first non-marker node. Returns the
// markers in document order (oldest-first).
export function extractTrailingMarkers(verseObjects: unknown[] | undefined | null): unknown[] {
  if (!Array.isArray(verseObjects)) return [];
  const nodes = foldAcrosticHeadings(verseObjects);
  return nodes.slice(trailingMarkerRunStart(nodes)).filter(isDriftableMarker);
}

// Index of the first node in the verse-final "trailing marker run" — the tail of
// the array that holds no verse content, only line markers and the inert nodes
// that may be interleaved with them. Everything from here to the end is either
// drifted onto the next verse (the line markers) or left in place (the rest);
// `verseObjects.length` means there is no run at all. Shared by
// extractTrailingMarkers and stripTrailingMarkers so the two can never disagree
// about where the run begins.
//
// Three node kinds are transparent to the scan:
//   - driftable line markers (`\q1`, `\p`, …) — what we're collecting;
//   - whitespace-only text, INCLUDING zero-width spaces (U+200B), which crept in
//     from the editor's empty-block placeholder (`&#8203;`) and must not block
//     drift just because a user saved past one;
//   - a `\ts\*` chunk milestone, which is transparent but NOT driftable (see
//     isDriftableMarker). Making it transparent is the Micah 4 fix: prod stores
//     the tail as `\q1` then `\ts\*`, so a scan that stopped at the divider never
//     reached the `\q1` behind it and verses 2/4/6/9 lost their lookback band.
function trailingMarkerRunStart(verseObjects: unknown[]): number {
  let start = verseObjects.length;
  for (let i = verseObjects.length - 1; i >= 0; i--) {
    const node = verseObjects[i];
    if (isDriftableMarker(node) || isTsMilestone(node)) {
      start = i;
      continue;
    }
    const o = node as Record<string, unknown> | null;
    const txt = typeof o?.["text"] === "string" ? (o["text"] as string) : null;
    if (txt !== null && /^[\s​]*$/.test(txt)) {
      start = i;
      continue;
    }
    break;
  }
  return start;
}

// The `\ts\*` chunk dividers sitting in a verse's trailing marker run.
//
// Book mode alone needs these. Its verses are grid rows aligned across versions,
// and a divider stored at the END of verse N draws at the BOTTOM of verse N's
// cell — so when ULT and UST verse N differ in length (they almost always do),
// the two dividers land at different heights and the line doesn't run straight
// across the row. Book mode therefore draws the divider at the TOP of the verse
// it introduces, which is the same grid row in every column. That's also what the
// marker means in USFM, and it mirrors how `\q1` already drifts forward.
//
// Deliberately separate from extractTrailingMarkers rather than folded into it:
// a divider still must never appear in the faded LOOKBACK band (it is not a
// marker you'd go edit on the previous verse), and rows/columns mode still draw
// it in the verse that owns it. Only book mode's body composition uses this pair.
export function extractTrailingDividers(verseObjects: unknown[] | undefined | null): unknown[] {
  if (!Array.isArray(verseObjects)) return [];
  const nodes = foldAcrosticHeadings(verseObjects);
  return nodes.slice(trailingMarkerRunStart(nodes)).filter(isTsMilestone);
}

// Companion to extractTrailingDividers: drop the trailing-run dividers that the
// NEXT verse's cell is going to draw, so book mode never shows the same divider
// twice. Filters the run rather than truncating it, for the same reason
// stripTrailingMarkers does — the run can hold other nodes that must survive.
export function stripTrailingDividers(verseObjects: unknown[] | undefined | null): unknown[] {
  if (!Array.isArray(verseObjects)) return [];
  verseObjects = foldAcrosticHeadings(verseObjects);
  const start = trailingMarkerRunStart(verseObjects);
  if (start >= verseObjects.length) return verseObjects;
  const kept = verseObjects.slice(start).filter((n) => !isTsMilestone(n));
  return kept.length === verseObjects.length - start
    ? verseObjects
    : [...verseObjects.slice(0, start), ...kept];
}

// Inverse of extractTrailingMarkers: return verseObjects with their trailing
// in-flow markers removed. Those markers belong to (and are drifted onto) the
// NEXT verse's display, so a verse's own display body must NOT also render
// them — otherwise a text-bearing trailing marker (e.g. an acrostic
// `\qa ZAYIN` heading) shows TWICE: at the bottom of this verse's card AND
// drifted to the top of the next. Empty markers (`\q1`/`\q2`) are invisible so
// the doubling only surfaces for markers carrying text (LAM/PSA-119 acrostic
// letters). Mirrors extractTrailingMarkers' scan exactly (skips whitespace-only
// text nodes interspersed in the trailing-marker run) so the two stay in
// lockstep. Display/read paths only — never the active-editable render, whose
// save diff (extractEditableText) needs the verse's full objects.
export function stripTrailingMarkers(verseObjects: unknown[] | undefined | null): unknown[] {
  if (!Array.isArray(verseObjects)) return [];
  verseObjects = foldAcrosticHeadings(verseObjects);
  const start = trailingMarkerRunStart(verseObjects);
  if (start >= verseObjects.length) return verseObjects;
  // Drop ONLY the markers that actually drifted. The run can also hold a
  // `\ts\*` chunk milestone, which does not drift and must still render in this
  // verse — so this filters the run rather than truncating at `start`. (Prod
  // stores Micah 4's tails as `\q1` then `\ts\*`: a plain `slice(0, start)` would
  // delete the divider from the only verse that shows it.) Trailing whitespace in
  // the run is inert either way; keeping it preserves the pre-existing spacing.
  const kept = verseObjects.slice(start).filter((n) => !isDriftableMarker(n));
  return kept.length === verseObjects.length - start
    ? verseObjects
    : [...verseObjects.slice(0, start), ...kept];
}

// Collapse editor whitespace so the diff baseline (extractEditableText)
// and the captured contenteditable text (textContent / innerText) are
// byte-comparable. Strips zero-width spaces (U+200B — empty-block caret
// placeholders the editor emits as `&#8203;`) and collapses ASCII
// whitespace AND non-breaking spaces (U+00A0 — injected as `&nbsp;` after
// toolbar-inserted marker chips, and by `innerText` block boundaries) to
// single spaces, then trims. extractEditableText and smartEditVerse share
// this so a stray trailing/embedded space can't desync the edit diff and
// nuke alignment from the edit point to the verse end.
export function normalizeEditable(s: string): string {
  return s.replace(/​/g, "").replace(/[ \t\n\r\f\v ]+/g, " ").trim();
}

// Like extractPlainText but emits a literal USFM marker token (e.g.
// "\p ", "\q1 ", "\b ") inline for each in-flow marker node. Used as
// the BASELINE for diffing edits in the active-verse contenteditable
// when markers are surfaced as chips — the chip's textContent is
// exactly "\p" / "\q1", so the captured textContent stream lines up
// with this representation. Header/reference/label nodes (\s1/\s2/\s3,
// \sp, \sr, \r, \cl, …) are skipped — they live in a separate header band.
export function extractEditableText(verseObjects: unknown): string {
  const parts: string[] = [];
  const walk = (vos: unknown[]): void => {
    for (const vo of vos ?? []) {
      if (!vo || typeof vo !== "object") continue;
      const v = vo as Record<string, unknown>;
      // `\qa` acrostic headings are heading LABELS, not editable verse text.
      // Skip them entirely (like the `\s*` section headers below) so neither the
      // `\qa` marker nor its "Aleph"/"Beth" label enters the edit baseline — and
      // so it stays consistent with the editable render, which draws the heading
      // OUTSIDE the captured contenteditable text. The heading survives the save
      // because reconcileMarkers keeps it as a content node (#708).
      if (isAcrosticHeading(v)) continue;
      // \li*/\lh/\lf/\lim* list family (#709). usfm-js gives these no `type`, so
      // the isInFlowMarker branch below misses them: emit the literal marker
      // token here so the edit baseline matches the lifted editable render
      // (segmentByParagraphs normalizes them to `type:"paragraph"` chips). The
      // item text usfm-js parked on `content` (bare `\li1 text`) or `text`
      // (`\lh`/`\lf`/`\lim*`) is surfaced as ordinary editable text — alignable
      // verse body, like the text after a `\p`. A bare marker whose aligned
      // content is in sibling `\w`/`\zaln` nodes carries neither here; those
      // siblings emit their own text via the normal recursion below.
      const listTag = listMarkerTag(v);
      if (listTag) {
        parts.push(`\\${listTag} `);
        const label = typeof v["content"] === "string" ? v["content"] : typeof v["text"] === "string" ? v["text"] : "";
        if (label) parts.push(String(label));
        continue;
      }
      // Character-style wrappers (`\qs Selah\qs*`) are also `type:"quote"`, so
      // isInFlowMarker matches them — but they hold aligned verse CONTENT, not a
      // line break. Fall through to the generic text/children recursion below so
      // the wrapped word (e.g. "Selah") lands in the editable baseline and lines
      // up with the raw tree. Emitting a literal `\qs` token here instead (and
      // not recursing) hid "Selah" from the diff baseline — an edit elsewhere in
      // the verse then dropped it, and deleting the token unaligned the verse.
      if (isInFlowMarker(v) && !isCharacterWrapper(v)) {
        if (isTsMilestone(v)) {
          parts.push("\\ts\\* ");
        } else {
          parts.push(`\\${v["tag"]} `);
          // Surface any leading punctuation usfm-js attached to the marker
          // node (`\q2 “…` → text:"“") so the quote shows in the editor and
          // lands in the diff baseline. Mirrors liftMarkerText; harmless on
          // already-lifted trees (the marker carries no text there).
          if (typeof v["text"] === "string") parts.push(v["text"] as string);
        }
        continue;
      }
      // Header/reference/label nodes (`\s1`, `\sp`, `\sr`, `\r`, `\cl`, …)
      // live in a separate header band, edited through its own affordance
      // (saveSectionEdit) — never through this contentEditable diff. `\sp`
      // parks its label on `text` exactly like a marker's same-line text; the
      // isHeaderLabelNode check must come BEFORE the generic `v["text"]` read
      // below or that label leaks into the baseline with no marker token
      // around it (the extractPlainText half of the same bug, #710).
      if (isHeaderLabelNode(v)) continue;
      if (typeof v["text"] === "string") parts.push(v["text"] as string);
      if (Array.isArray(v["children"])) walk(v["children"] as unknown[]);
      // The line break after a footnote's `\f*` (#1372, noteHasTrailingSpace).
      if (noteHasTrailingSpace(v)) parts.push(" ");
    }
  };
  const nodes = foldedContent(verseObjects);
  if (Array.isArray(nodes)) walk(nodes);
  return normalizeEditable(parts.join(""));
}
