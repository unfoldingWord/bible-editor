// POST /api/tn-quick: draft one translation note from a verse, an issue type
// and a Hebrew/Greek quote. One OpenRouter model call, wrapped in the same
// checks the uw-bt-bot endpoint ran before this moved in here.
//
// Request/response shape: TnQuickRequest / TnQuickResponse in
// web/src/sync/api.ts. The model comes from the admin panel's setting, never
// from the caller.

import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "./index";
import { requireEditor } from "./auth";
import { BOOK_NUMBERS, NT_BOOKS } from "./dcsSources";
import { loadNoteTemplates, type NoteTemplate } from "./noteTemplates";
import { completeNote, OpenRouterError, type OpenRouterErrorCode } from "./openrouter";
import { getQuickNoteModel } from "./quickNoteModel";
import { checkAtFit, normalizeHebrewQuote, stripNoteBraces } from "./tnQuickChecks";
import { buildUserMessage, TN_QUICK_STYLE } from "./tnQuickPrompt";

export const tnQuick = new Hono<{ Bindings: Env; Variables: { userId?: number } }>();

const MAX_BODY_BYTES = 32 * 1024;

// Real notes cover at most a handful of verses. Matches MAX_VERSES in
// web/src/lib/tnQuickRequest.ts.
const MAX_VERSES = 20;

const Context = z.array(z.string().max(3000)).max(5).default([]);
const TextSide = z.object({
  selection: z.string().min(1).max(500),
  verse: z.string().min(1).max(3000),
  context: z.object({ prev5: Context, next5: Context }).default({}),
});
const Body = z.object({
  ref: z.object({
    book: z.string().regex(/^[A-Za-z0-9]{3}$/),
    chapter: z.number().int().min(1).max(150),
    verse: z.number().int().min(1).max(200),
    // Every verse the note covers, ascending, starting at `verse`. Absent for a
    // one-verse note and from tabs opened before #1590; an unusable list is
    // ignored rather than refused.
    verses: z.array(z.number().int().min(1).max(200)).optional().catch(undefined),
  }),
  issueType: z.string().trim().min(2).max(80),
  ult: TextSide,
  ust: TextSide,
  hebrewGuess: z.string().min(1).max(500),
});

const ERROR_STATUS: Record<OpenRouterErrorCode, 429 | 502 | 503 | 504> = {
  ai_key_rejected: 503,
  ai_budget_reached: 503,
  rate_limited: 429,
  model_timeout: 504,
  model_no_draft: 502,
  model_call_failed: 502, // the client retries this one once
};

// Null when the issue type isn't one we know. A real type can lack a template
// (figs-you), so a type shaped like a translationAcademy article still drafts.
function templatesFor(all: Record<string, NoteTemplate[]>, issueType: string): NoteTemplate[] | null {
  const wanted = issueType.toLowerCase();
  const key = Object.keys(all).find((k) => k.toLowerCase() === wanted);
  if (key) return all[key];
  return /^(figs|grammar|translate|writing)-[a-z0-9-]+$/.test(wanted) ? [] : null;
}

function wordsOf(nodes: unknown[]): string[] {
  const out: string[] = [];
  for (const node of nodes) {
    const n = node as { type?: string; text?: string; children?: unknown[] } | null;
    if (!n || typeof n !== "object") continue;
    if (n.type === "word") out.push((n.text ?? "").trim());
    else if (Array.isArray(n.children)) out.push(...wordsOf(n.children));
  }
  return out;
}

// The verses the quote is checked against: the note's whole list when it is
// usable, else its one verse.
function coveredVerses({ verse, verses }: { verse: number; verses?: number[] }): number[] {
  const usable = verses?.[0] === verse && verses.every((v, i) => i === 0 || v > verses[i - 1]);
  return usable ? verses.slice(0, MAX_VERSES) : [verse];
}

// The verse's own Hebrew (OT) or Greek (NT) words, in order.
async function sourceWords(env: Env, book: string, chapter: number, verse: number): Promise<string[]> {
  const row = await env.DB.prepare(
    `SELECT content_json FROM verses
      WHERE book = ?1 AND chapter = ?2 AND bible_version = ?3
        AND verse <= ?4 AND COALESCE(verse_end, verse) >= ?4
      ORDER BY verse DESC LIMIT 1`,
  )
    .bind(book, chapter, NT_BOOKS.has(book) ? "UGNT" : "UHB", verse)
    .first<{ content_json: string }>();
  if (!row) return [];
  const content = JSON.parse(row.content_json) as { verseObjects?: unknown[] };
  return wordsOf(content.verseObjects ?? []);
}

tnQuick.post("/", requireEditor, async (c) => {
  const apiKey = c.env.OPENROUTER_API_KEY;
  if (!apiKey) return c.json({ error: "tn_quick_disabled" }, 503);

  const raw = await c.req.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
    return c.json({ error: "body_too_large", maxBytes: MAX_BODY_BYTES }, 413);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return c.json({ error: "invalid_json" }, 400);
  }
  const parsed = Body.safeParse(json);
  if (!parsed.success) return c.json({ error: "validation_failed", issues: parsed.error.issues }, 400);
  const body = parsed.data;

  const book = body.ref.book.toUpperCase();
  if (!BOOK_NUMBERS[book]) return c.json({ error: "unknown_book" }, 400);

  const verses = coveredVerses(body.ref);
  const [allTemplates, verseWords, model] = await Promise.all([
    loadNoteTemplates(),
    Promise.all(verses.map((v) => sourceWords(c.env, book, body.ref.chapter, v))),
    getQuickNoteModel(c.env),
  ]);
  const words = verseWords.flat();
  if (!allTemplates) return c.json({ error: "cache_unavailable" }, 503);
  const templates = templatesFor(allTemplates, body.issueType);
  if (!templates) return c.json({ error: "unknown_issue_type" }, 400);
  if (words.length === 0) return c.json({ error: "uhb_missing_for_verse" }, 422);

  const source = normalizeHebrewQuote(body.hebrewGuess, words);
  if (source.status === "no_source_script") return c.json({ error: "no_rtl" }, 422);
  if (source.status === "no_words_match") return c.json({ error: "hebrew_words_not_in_verse" }, 422);

  const startedAt = Date.now();
  const logRef = `book=${book} ${body.ref.chapter}:${body.ref.verse} issue=${body.issueType} model=${model.id}`;
  try {
    const { text, usage } = await completeNote({
      apiKey,
      baseUrl: c.env.OPENROUTER_BASE_URL,
      model,
      system: TN_QUICK_STYLE,
      user: buildUserMessage(body, templates, source.quote, verses),
    });
    const note = stripNoteBraces(text);
    const warnings = [
      ...source.warnings.map((w) => `${w.code}: ${w.detail}`),
      ...checkAtFit(note, body.ult.selection, body.ult.verse, verses.length > 1),
    ];
    console.log(
      `[tn-quick] ${logRef} ms=${Date.now() - startedAt} in=${usage.prompt_tokens} out=${usage.completion_tokens} cost=${usage.cost} warnings=${warnings.length}`,
    );
    return c.json({ quote: source.quote, note, warnings });
  } catch (err) {
    if (!(err instanceof OpenRouterError)) throw err;
    console.error(`[tn-quick] ${logRef} ms=${Date.now() - startedAt} ${err.code}: ${err.message}`);
    return c.json({ error: err.code }, ERROR_STATUS[err.code]);
  }
});
