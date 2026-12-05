// Sticky per-book "needs alignment attention" indicator. Backed by
// alignment_attention (migration 0041), which exportWorkflow.ts's
// recordAlignmentAttention/clearAlignmentAttention replace-all per
// (book,resource) on every nightly export. Unlike /api/alerts/me this is not
// user-scoped or dismissible — it reflects the last export's findings for
// the book, available to any signed-in user, minus any flagged verse whose
// lost words are aligned again in D1 by now (alignmentAttentionFilter.ts).

import { Hono } from "hono";
import type { Env } from "./index";
import { requireAuth } from "./auth";
import { lostWordsStillBare } from "./alignmentAttentionFilter";

export const alignmentAttention = new Hono<{
  Bindings: Env;
  Variables: { userId?: number; username?: string };
}>();

alignmentAttention.use("*", requireAuth);

interface AlignmentAttentionRow {
  resource: string;
  ref: string;
  lost_words: string;
  provenance: string | null;
  // The flagged verse's current D1 content (bridges join on their leading
  // verse); null when the row is missing or the re-check was skipped.
  content_json?: string | null;
}

// Above this many flagged rows the endpoint skips the live re-check and
// returns the snapshot as-is: each re-checked row reads a whole verse's
// content_json, and a blocked night can flag a large part of a book.
const RECHECK_MAX_ROWS = 150;

alignmentAttention.get("/:book", async (c) => {
  const book = c.req.param("book");
  const countRow = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM alignment_attention WHERE book = ?1`,
  )
    .bind(book)
    .first<{ n: number }>();
  const recheck = (countRow?.n ?? 0) <= RECHECK_MAX_ROWS;
  // The re-check joins each flagged ref to its live verse row so a verse a
  // translator has re-aligned since the export drops out of the badge on every
  // chapter and after reload, not only while its own chapter is open. ref is
  // "C:V" or "C:V-W"; CAST of "V-W" yields the leading verse V.
  const rs = await c.env.DB.prepare(
    recheck
      ? `SELECT a.resource, a.ref, a.lost_words, a.provenance, v.content_json
           FROM alignment_attention a
           LEFT JOIN verses v
             ON v.book = a.book
            AND v.bible_version = UPPER(a.resource)
            AND v.chapter = CAST(substr(a.ref, 1, instr(a.ref, ':') - 1) AS INTEGER)
            AND v.verse = CAST(substr(a.ref, instr(a.ref, ':') + 1) AS INTEGER)
            -- Same verse shape as the ref: a bridge split or merged since the
            -- export finds no row, which keeps the flag.
            AND v.verse_end IS (CASE WHEN instr(a.ref, '-') > 0
                                     THEN CAST(substr(a.ref, instr(a.ref, '-') + 1) AS INTEGER)
                                END)
          WHERE a.book = ?1`
      : `SELECT resource, ref, lost_words, provenance
           FROM alignment_attention
          WHERE book = ?1`,
  )
    .bind(book)
    .all<AlignmentAttentionRow>();
  const refs = (rs.results ?? [])
    .map((r) => {
      const [chapterPart, versePart] = r.ref.split(":");
      const chapter = parseInt(chapterPart, 10);
      const verse = parseInt((versePart ?? "").split("-")[0], 10);
      let lostWords: string[];
      try {
        const parsed = JSON.parse(r.lost_words);
        lostWords = Array.isArray(parsed) ? parsed : [];
      } catch {
        // A malformed lost_words value must not break the whole endpoint —
        // fall back to an empty list rather than throwing.
        lostWords = [];
      }
      return {
        resource: r.resource,
        ref: r.ref,
        chapter,
        verse,
        lostWords,
        provenance: r.provenance,
        stillLost: !recheck || lostWordsStillBare(r.content_json, lostWords),
      };
    })
    // Drop refs whose lost words are all aligned again in D1 (see
    // alignmentAttentionFilter.ts). The table row stays until the next export.
    .filter((r) => r.stillLost)
    .map(({ stillLost: _stillLost, ...r }) => r)
    // A ref we can't parse into a chapter/verse is not navigable, and shipping
    // it would put NaN in the client's location hash. Same tolerance rule as
    // lost_words above: drop the bad row, keep the rest of the book's findings.
    .filter((r) => Number.isFinite(r.chapter) && Number.isFinite(r.verse))
    .sort((a, b) => a.chapter - b.chapter || a.verse - b.verse || a.resource.localeCompare(b.resource));
  return c.json({ refs });
});
