// The book's footnote list for the "issues to clean up" menu, so a proofreader
// can find every footnote in ULT and UST without paging through the book.
//
// Mirror of listBodyFootnotes in web/src/lib/footnotes.ts (and isNoteNode /
// noteDisplayText in web/src/lib/usfm.ts): the Worker and the web bundle are
// built separately. The two must agree, so the menu lists exactly the notes
// the verse's footnote band shows; footnotesParity.test.mjs pins that.

import { parseVerseContentJson } from "./contentJson.ts";
import { isHeaderLabelNode } from "./importParsers.ts";
import type { VerseRow } from "./types";

const NOTE_TAGS: ReadonlySet<string> = new Set(["f", "fe", "x", "ef", "ex"]);

function isNoteNode(o: Record<string, unknown>): boolean {
  const tag = o["tag"];
  return o["type"] === "footnote" || (o["type"] === undefined && typeof tag === "string" && NOTE_TAGS.has(tag));
}

function noteDisplayText(content: string): string {
  return content
    .replace(/^\s*[^\s\\]\s+/, "")
    .replace(/\\\+?[a-z]+\d*\*/g, "")
    .replace(/\\\+?[a-z]+\d*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface BodyFootnote {
  tag: string;
  text: string;
}

export function listBodyFootnotes(verseObjects: unknown[] | null | undefined): BodyFootnote[] {
  const out: BodyFootnote[] = [];
  const walk = (nodes: unknown[]) => {
    for (const n of nodes) {
      const o = n as Record<string, unknown> | null;
      if (!o || typeof o !== "object" || isHeaderLabelNode(o)) continue;
      if (isNoteNode(o)) {
        // A piece of a note usfm-js split inside `\zaln-s` (it carries
        // `nesting`) is not offered by the band, so it is not listed here.
        if (o["nesting"] === undefined) {
          const content = typeof o["content"] === "string" ? (o["content"] as string) : "";
          out.push({ tag: String(o["tag"] ?? "f"), text: noteDisplayText(content) });
        }
        continue;
      }
      if (Array.isArray(o["children"])) walk(o["children"] as unknown[]);
    }
  };
  if (Array.isArray(verseObjects)) walk(verseObjects);
  return out;
}

export interface BookFootnote {
  resource: "ult" | "ust";
  /** `${chapter}:${verse}`, or `${chapter}:${verse}-${verseEnd}` for a bridge. */
  ref: string;
  chapter: number;
  verse: number;
  tag: string;
  text: string;
}

// Only rows whose JSON names a note tag are parsed; the rest of the book is
// skipped without a JSON.parse. content_json is JSON.stringify output, so a
// note node serializes as `"tag":"f"` (or fe, x, ef, ex), or carries
// `"type":"footnote"` (isNoteNode accepts that whatever the tag).
const MAY_HOLD_NOTE = /"tag":"(?:f|fe|x|ef|ex)"|"type":"footnote"/;

export function bookFootnotes(ult: VerseRow[], ust: VerseRow[]): BookFootnote[] {
  const out: BookFootnote[] = [];
  const add = (resource: "ult" | "ust", rows: VerseRow[]) => {
    for (const v of rows) {
      if (!MAY_HOLD_NOTE.test(v.content_json)) continue;
      let parsed: unknown;
      try {
        parsed = parseVerseContentJson(v);
      } catch {
        continue;
      }
      const notes = listBodyFootnotes((parsed as { verseObjects?: unknown[] } | null)?.verseObjects);
      const ref = `${v.chapter}:${v.verse}${v.verse_end && v.verse_end > v.verse ? `-${v.verse_end}` : ""}`;
      for (const n of notes) out.push({ resource, ref, chapter: v.chapter, verse: v.verse, ...n });
    }
  };
  add("ult", ult);
  add("ust", ust);
  // Book order, ULT before UST within a verse (the sort is stable).
  return out.sort((a, b) => a.chapter - b.chapter || a.verse - b.verse);
}
