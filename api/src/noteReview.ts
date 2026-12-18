// Note review: AI rewrites of translation notes, reviewed by volunteers.
//
//   GET  /api/note-review/books               per-book progress
//   GET  /api/note-review/:book?chapter=N     chapter list (+ items for one chapter)
//   POST /api/note-review/:book/import        admin: read an en_tn branch, store proposals
//   POST /api/note-review/:book/:id/draft    editor: save (or clear) an edit without approving
//   GET  /api/note-review/:book/:id/history   saved edits and approved texts of one note
//   POST /api/note-review/:book/:id/resolve   editor: record, change or undo a decision
//
// Never writes tn_rows (a saved draft lives on note_review only). AI text enters tn_rows only when a person approves it,
// through the normal PATCH /api/rows/tn/:id; resolve afterwards just records
// that decision and checks it matches what landed. The Door43 branch is only
// read. Planning lives in noteReviewPlan.ts so it tests without a database.

import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "./index";
import { requireAuth, requireAdmin, requireEditor, currentUserId } from "./auth";
import { dcsUrls, fetchDcsMasterTextVerified, DCS_OWNER } from "./dcsSources";
import { parseTsv } from "./importParsers";
import { effectiveBookLock, bookLockedResponseBody, BOOK_LOCKED_STATUS } from "./bookLock";
import { provenanceSet, provenanceValues, resolveActorUsername } from "./rowProvenance";
import { broadcastChapter } from "./wsEvents";
import type { TnRow } from "./types";
import {
  planNoteReviewImport,
  deriveMergeBase,
  normalizeNoteBreaks,
  splitTags,
  type CompareCommit,
  type EditorRow,
  type ExistingReview,
  type ReviewCandidate,
} from "./noteReviewPlan";

export const noteReview = new Hono<{
  Bindings: Env;
  Variables: { userId?: number; username?: string };
}>();

// D1 per-invocation subrequest budget (see WRITE_BATCH in bookReimport.ts).
const WRITE_BATCH = 50;
const SHA_RE = /^[0-9a-f]{40}$/i;

interface ItemRow {
  id: string;
  chapter: number;
  verse: number;
  ref_raw: string;
  base_note: string;
  ai_note: string;
  ai_support_reference: string | null;
  ai_tags: string | null;
  master_note: string;
  draft_note: string | null;
  draft_rev: number;
  draft_at: string | null;
  draft_by_username: string | null;
  status: string;
  resolved_by_username: string | null;
  resolved_at: number | null;
  resolved_version: number | null;
  source_branch: string;
  source_sha: string;
  imported_at: number;
  current_note: string | null;
  current_version: number | null;
  landed_note: string | null;
  replaced_note: string | null;
  master_support_reference: string | null;
  draft_support_reference: string | null;
  landed_support_reference: string | null;
  replaced_support_reference: string | null;
  current_support_reference: string | null;
  row_trashed: number;
  row_gone: number;
}

const ITEM_SELECT = `
  SELECT nr.id, nr.chapter, nr.verse, nr.ref_raw, nr.base_note, nr.ai_note, nr.status,
         nr.ai_support_reference, nr.ai_tags,
         nr.master_note, nr.draft_note, nr.draft_rev, nr.draft_at,
         du.dcs_username AS draft_by_username,
         u.dcs_username AS resolved_by_username, nr.resolved_at, nr.resolved_version,
         nr.source_branch, nr.source_sha, nr.imported_at,
         t.note AS current_note, t.version AS current_version,
         nr.landed_note, nr.replaced_note,
         nr.master_support_reference, nr.draft_support_reference,
         nr.landed_support_reference, nr.replaced_support_reference,
         t.support_reference AS current_support_reference,
         CASE WHEN t.trashed_at IS NOT NULL AND t.deleted_at IS NULL THEN 1 ELSE 0 END AS row_trashed,
         CASE WHEN t.id IS NULL OR t.deleted_at IS NOT NULL
                OR (t.trashed_at IS NOT NULL AND nr.status <> 'removed')
              THEN 1 ELSE 0 END AS row_gone
    FROM note_review nr
    LEFT JOIN tn_rows t ON t.book = nr.book AND t.id = nr.id
    LEFT JOIN users u ON u.id = nr.resolved_by
    LEFT JOIN users du ON du.id = nr.draft_by`;
const ITEM_ORDER = `ORDER BY nr.verse, t.sort_order IS NULL, t.sort_order, nr.id`;

function toItem(r: ItemRow) {
  const { row_gone, row_trashed, ...rest } = r;
  return { ...rest, row_gone: row_gone === 1, row_trashed: row_trashed === 1 };
}

async function loadItem(env: Env, book: string, id: string) {
  const r = await env.DB.prepare(`${ITEM_SELECT} WHERE nr.book = ?1 AND nr.id = ?2`)
    .bind(book, id)
    .first<ItemRow>();
  return r ? toItem(r) : null;
}

// The AI only tagged this note: text and type unchanged on the branch.
// The AI left the text alone (it may still have changed the type). Its text
// is then the branch's copy, which can be older than the note now, so the
// note as it is stands in for it.
const aiTextUnchanged = (r: { ai_note: string; base_note: string }) =>
  normalizeNoteBreaks(r.ai_note) === normalizeNoteBreaks(r.base_note);
const isFlaggedOnly = (r: { ai_note: string; base_note: string; ai_support_reference: string | null }) =>
  r.ai_support_reference == null && aiTextUnchanged(r);

// Note types compare with a missing type as "".
const sameType = (a: string | null | undefined, b: string | null | undefined) => (a ?? "") === (b ?? "");

// Tell open chapter rooms (the main editor) that the tn row changed.
async function broadcastRow(env: Env, book: string, id: string): Promise<void> {
  const row = await env.DB.prepare(`SELECT * FROM tn_rows WHERE book = ?1 AND id = ?2`)
    .bind(book, id)
    .first<TnRow>();
  if (row) await broadcastChapter(env, row.book, row.chapter, { type: "row.upserted", kind: "tn", row });
}

function bookOr400(c: { env: Env; req: { param(n: string): string } }): string | null {
  const book = c.req.param("book").toUpperCase();
  return dcsUrls(c.env, book) ? book : null;
}

noteReview.get("/books", requireAuth, async (c) => {
  const rs = await c.env.DB.prepare(
    `SELECT nr.book,
            COUNT(*) AS total,
            SUM(nr.status = 'pending') AS pending,
            SUM(nr.status = 'approved') AS approved,
            SUM(nr.status = 'edited') AS edited,
            SUM(nr.status = 'kept') AS kept,
            SUM(nr.status = 'removed') AS removed,
            (SELECT x.source_branch FROM note_review x WHERE x.book = nr.book
              ORDER BY x.imported_at DESC, x.id LIMIT 1) AS source_branch,
            MAX(nr.imported_at) AS imported_at
       FROM note_review nr
      GROUP BY nr.book
      ORDER BY nr.book`,
  ).all();
  return c.json({ books: rs.results ?? [] });
});

noteReview.get("/:book", requireAuth, async (c) => {
  const book = bookOr400(c);
  if (!book) return c.json({ error: "unknown_book" }, 400);

  const chapterQ = c.req.query("chapter");
  let chapter: number | null = null;
  if (chapterQ !== undefined) {
    const parsed = z.coerce.number().int().nonnegative().safeParse(chapterQ);
    if (!parsed.success) return c.json({ error: "validation_failed" }, 400);
    chapter = parsed.data;
  }

  const [chapterRs, tagRs] = await Promise.all([
    c.env.DB.prepare(
      `SELECT chapter, COUNT(*) AS total, SUM(status = 'pending') AS pending
         FROM note_review WHERE book = ?1 GROUP BY chapter ORDER BY chapter`,
    )
      .bind(book)
      .all<{ chapter: number; total: number; pending: number }>(),
    // Tagged notes. A note the AI only flagged is always tagged (the tag is
    // why it was queued), so it is among these.
    c.env.DB.prepare(
      `SELECT chapter, ai_tags, status, ai_note, base_note, ai_support_reference FROM note_review
        WHERE book = ?1 AND ai_tags IS NOT NULL`,
    )
      .bind(book)
      .all<{ chapter: number; ai_tags: string | null; status: string; ai_note: string; base_note: string; ai_support_reference: string | null }>(),
  ]);
  // Per chapter, how many notes carry each AI tag, and how many the AI only
  // flagged (all, and still pending): the screen's filter shows these on the
  // chapter picker.
  type Count = { total: number; pending: number };
  const tagsByChapter = new Map<number, Record<string, Count>>();
  const flaggedByChapter = new Map<number, Count>();
  // Of each tag's notes, those the AI only flagged (the rest it rewrote).
  const tagsFlaggedByChapter = new Map<number, Record<string, Count>>();
  const bump = (t: Count, status: string) => {
    t.total++;
    if (status === "pending") t.pending++;
  };
  for (const r of tagRs.results ?? []) {
    const m = tagsByChapter.get(r.chapter) ?? {};
    for (const tag of splitTags(r.ai_tags)) bump((m[tag] ??= { total: 0, pending: 0 }), r.status);
    tagsByChapter.set(r.chapter, m);
    if (isFlaggedOnly(r)) {
      const f = flaggedByChapter.get(r.chapter) ?? { total: 0, pending: 0 };
      bump(f, r.status);
      flaggedByChapter.set(r.chapter, f);
      const tf = tagsFlaggedByChapter.get(r.chapter) ?? {};
      for (const tag of splitTags(r.ai_tags)) bump((tf[tag] ??= { total: 0, pending: 0 }), r.status);
      tagsFlaggedByChapter.set(r.chapter, tf);
    }
  }
  const chapters = (chapterRs.results ?? []).map((ch) => ({
    ...ch,
    tags: tagsByChapter.get(ch.chapter) ?? {},
    flagged: flaggedByChapter.get(ch.chapter) ?? { total: 0, pending: 0 },
    tagsFlagged: tagsFlaggedByChapter.get(ch.chapter) ?? {},
  }));

  let items: ReturnType<typeof toItem>[] = [];
  if (chapter !== null) {
    const rs = await c.env.DB.prepare(
      `${ITEM_SELECT} WHERE nr.book = ?1 AND nr.chapter = ?2 ${ITEM_ORDER}`,
    )
      .bind(book, chapter)
      .all<ItemRow>();
    items = (rs.results ?? []).map(toItem);
  }
  return c.json({ book, chapters, items });
});

// ── DCS helpers ────────────────────────────────────────────────────────────

function dcsHeaders(env: Env): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (env.DCS_SERVICE_TOKEN) headers.Authorization = `token ${env.DCS_SERVICE_TOKEN}`;
  return headers;
}

function dcsRepoApi(env: Env): string {
  const base = (env.DCS_BASE_URL ?? "https://git.door43.org").replace(/\/$/, "");
  return `${base}/api/v1/repos/${DCS_OWNER}/en_tn`;
}

// Head commit of a branch. "not_found" is a missing branch; "error" is
// anything else (network, 5xx, unexpected body).
async function branchHead(
  env: Env,
  branch: string,
): Promise<{ sha: string } | "not_found" | "error"> {
  try {
    const r = await fetch(`${dcsRepoApi(env)}/branches/${encodeURIComponent(branch)}`, {
      headers: dcsHeaders(env),
    });
    if (r.status === 404) return "not_found";
    if (!r.ok) return "error";
    const body = (await r.json()) as { commit?: { id?: unknown } };
    const id = body?.commit?.id;
    return typeof id === "string" && SHA_RE.test(id) ? { sha: id } : "error";
  } catch {
    return "error";
  }
}

// Commits on `sha` that are not on master, for deriveMergeBase. null on failure.
async function compareToMaster(
  env: Env,
  sha: string,
): Promise<{ commits: CompareCommit[]; total: number } | null> {
  try {
    const r = await fetch(`${dcsRepoApi(env)}/compare/master...${encodeURIComponent(sha)}`, {
      headers: dcsHeaders(env),
    });
    if (!r.ok) return null;
    const body = (await r.json()) as { commits?: unknown; total_commits?: unknown };
    if (!Array.isArray(body.commits) || typeof body.total_commits !== "number") return null;
    return { commits: body.commits as CompareCommit[], total: body.total_commits };
  } catch {
    return null;
  }
}

// ── Import ─────────────────────────────────────────────────────────────────

const ImportBody = z.object({
  branch: z.string().trim().min(1).max(200),
  base: z.string().regex(SHA_RE).optional(),
});

noteReview.post("/:book/import", requireAdmin, async (c) => {
  const book = bookOr400(c);
  if (!book) return c.json({ error: "unknown_book" }, 400);
  const parsed = ImportBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: "validation_failed", issues: parsed.error.issues }, 400);
  }
  const { branch } = parsed.data;

  const head = await branchHead(c.env, branch);
  if (head === "not_found") return c.json({ error: "branch_not_found" }, 404);
  if (head === "error") return c.json({ error: "dcs_unavailable" }, 502);
  const branchSha = head.sha;

  let baseSha = parsed.data.base;
  if (!baseSha) {
    const cmp = await compareToMaster(c.env, branchSha);
    if (!cmp) return c.json({ error: "dcs_unavailable" }, 502);
    const derived = deriveMergeBase(cmp.commits, cmp.total);
    if ("error" in derived) {
      return c.json({ error: "base_not_derivable", reason: derived.error }, 422);
    }
    // The derived sha comes from a remote body: hold it to the same shape as
    // an explicit `base` before it is used as a ref.
    if (!SHA_RE.test(derived.sha)) {
      return c.json({ error: "base_not_derivable", reason: "ambiguous" }, 422);
    }
    baseSha = derived.sha;
  }

  const path = `tn_${book}.tsv`;
  const [branchText, baseText] = await Promise.all([
    fetchDcsMasterTextVerified(c.env, "en_tn", path, branchSha),
    fetchDcsMasterTextVerified(c.env, "en_tn", path, baseSha),
  ]);
  // Both refs are pinned commit SHAs, so a verified body is complete. An
  // unverified one could be truncated, and a short file would make the plan
  // delete pending proposals for rows that are merely missing from it.
  if (branchText.text == null || !branchText.verified) return c.json({ error: "fetch_failed", which: "branch" }, 502);
  if (baseText.text == null || !baseText.verified) return c.json({ error: "fetch_failed", which: "base" }, 502);

  const branchTsv = parseTsv(branchText.text);
  const baseTsv = parseTsv(baseText.text);
  for (const t of [branchTsv, baseTsv]) {
    if (!t.headers.includes("ID") || !t.headers.includes("Note")) {
      return c.json({ error: "bad_tsv" }, 422);
    }
  }

  const [editorRs, existingRs] = await Promise.all([
    c.env.DB.prepare(
      `SELECT id, chapter, verse, ref_raw, note, version, deleted_at, trashed_at, support_reference FROM tn_rows WHERE book = ?1`,
    )
      .bind(book)
      .all<EditorRow>(),
    c.env.DB.prepare(`SELECT id, status, draft_note IS NOT NULL AS hasDraft FROM note_review WHERE book = ?1`)
      .bind(book)
      .all<{ id: string; status: string; hasDraft: number }>(),
  ]);

  const plan = planNoteReviewImport({
    branchRows: branchTsv.rows,
    baseRows: baseTsv.rows,
    editorRows: editorRs.results ?? [],
    existing: (existingRs.results ?? []).map((r): ExistingReview => ({ id: r.id, status: r.status, hasDraft: r.hasDraft === 1 })),
  });

  const now = Math.floor(Date.now() / 1000);
  const insertSql = c.env.DB.prepare(
    `INSERT INTO note_review
       (book, id, chapter, verse, ref_raw, base_note, ai_note,
        source_branch, source_sha, base_sha, status, imported_at, master_note, master_support_reference,
        ai_support_reference, ai_tags)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'pending', ?11, ?12,
             (SELECT support_reference FROM tn_rows WHERE book = ?1 AND id = ?2), ?13, ?14)
     ON CONFLICT (book, id) DO NOTHING`,
  );
  // status = 'pending' in the WHERE so a decision recorded while this import
  // ran is never overwritten. draft_rev is bumped so a reviewer's draft save
  // based on the old AI text gets a 409 instead of landing on the new one.
  const updateSql = c.env.DB.prepare(
    `UPDATE note_review
        SET chapter = ?3, verse = ?4, ref_raw = ?5, base_note = ?6, ai_note = ?7,
            source_branch = ?8, source_sha = ?9, base_sha = ?10, imported_at = ?11,
            master_note = ?12, draft_rev = draft_rev + 1, ai_support_reference = ?13, ai_tags = ?14,
            master_support_reference = (SELECT support_reference FROM tn_rows WHERE book = ?1 AND id = ?2)
      WHERE book = ?1 AND id = ?2 AND status = 'pending' AND draft_note IS NULL`,
  );
  const deleteSql = c.env.DB.prepare(
    `DELETE FROM note_review WHERE book = ?1 AND id = ?2 AND status = 'pending' AND draft_note IS NULL`,
  );
  // A re-import of the same id later starts with a clean history.
  const deleteHistorySql = c.env.DB.prepare(
    `DELETE FROM note_review_history
      WHERE book = ?1 AND id = ?2 AND NOT EXISTS (SELECT 1 FROM note_review WHERE book = ?1 AND id = ?2)`,
  );
  // resolved_by stays NULL: the reviewer who applied it is not known here.
  const markAppliedSql = c.env.DB.prepare(
    `UPDATE note_review SET status = 'approved', resolved_at = ?3, resolved_version = ?4,
            ai_note = ?5, base_note = ?6, source_branch = ?7, source_sha = ?8, base_sha = ?9,
            ai_support_reference = ?10, ai_tags = ?11,
            -- A type-only change found already in the note: undo must take
            -- back only the type, so the text it restores is the note as it
            -- is now (?13), not the copy saved at the first import.
            replaced_note = CASE WHEN ?12 = 1 THEN ?13 ELSE replaced_note END,
            replaced_support_reference = CASE WHEN ?12 = 1 THEN master_support_reference ELSE replaced_support_reference END
      WHERE book = ?1 AND id = ?2 AND status = 'pending' AND draft_note IS NULL`,
  );
  const bindCand = (s: D1PreparedStatement, r: ReviewCandidate) =>
    s.bind(book, r.id, r.chapter, r.verse, r.ref_raw, r.base_note, r.ai_note,
      branch, branchSha, baseSha, now, r.master_note, r.ai_support_reference, r.ai_tags);

  const stmts: D1PreparedStatement[] = [
    ...plan.inserts.map((r) => bindCand(insertSql, r)),
    ...plan.updates.map((r) => bindCand(updateSql, r)),
    ...plan.deletes.flatMap((id) => [deleteSql.bind(book, id), deleteHistorySql.bind(book, id)]),
    ...plan.markApplied.map((m) => markAppliedSql.bind(book, m.id, now, m.version, m.ai_note, m.base_note, branch, branchSha, baseSha, m.ai_support_reference, m.ai_tags,
      aiTextUnchanged(m) ? 1 : 0, m.master_note)),
  ];
  for (let i = 0; i < stmts.length; i += WRITE_BATCH) {
    await c.env.DB.batch(stmts.slice(i, i + WRITE_BATCH));
  }

  return c.json({
    book,
    branch,
    branchSha,
    baseSha,
    counts: plan.counts,
    otherColumnsChanged: plan.otherColumnsChanged.slice(0, 50),
    otherColumnsChangedTotal: plan.otherColumnsChanged.length,
  });
});

// ── Draft ──────────────────────────────────────────────────────────────────

const DraftBody = z.object({
  note: z.string().nullable(),
  // The note type with this edit; absent keeps the original type.
  support_reference: z.string().nullable().optional(),
  rev: z.number().int().nonnegative(),
});

// Save a reviewer's edit without approving it. Writes note_review only, never
// tn_rows: the nightly export pushes tn_rows to Door43 master. `note: null`
// restores the AI rewrite.
noteReview.post("/:book/:id/draft", requireEditor, async (c) => {
  const book = bookOr400(c);
  if (!book) return c.json({ error: "unknown_book" }, 400);
  const id = c.req.param("id");
  const parsed = DraftBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: "validation_failed", issues: parsed.error.issues }, 400);
  }
  const { note, rev } = parsed.data;

  const review = await c.env.DB.prepare(
    `SELECT status, ai_note, base_note, ai_support_reference FROM note_review WHERE book = ?1 AND id = ?2`,
  )
    .bind(book, id)
    .first<{ status: string; ai_note: string; base_note: string; ai_support_reference: string | null }>();
  if (!review) return c.json({ error: "not_found" }, 404);
  if (review.status !== "pending") {
    return c.json({ error: "decision_conflict", item: await loadItem(c.env, book, id) }, 409);
  }
  if (note !== null && normalizeNoteBreaks(note).trim() === "") {
    return c.json({ error: "validation_failed", reason: "blank_note" }, 400);
  }
  const live = await c.env.DB.prepare(
    `SELECT note, support_reference FROM tn_rows WHERE book = ?1 AND id = ?2 AND deleted_at IS NULL AND trashed_at IS NULL`,
  )
    .bind(book, id)
    .first<{ note: string | null; support_reference: string | null }>();
  if (!live) return c.json({ error: "row_gone" }, 404);

  // The AI rewrite with the type it proposes (the AI's type, else the note's
  // own type as it is now) is no draft at all.
  // When the AI left the text alone, it proposes the note's text as it is now.
  const aiType = review.ai_support_reference ?? live.support_reference;
  const proposed = aiTextUnchanged(review) ? (live.note ?? "") : review.ai_note;
  const type = parsed.data.support_reference === undefined ? aiType : parsed.data.support_reference;
  const clear =
    note === null ||
    (normalizeNoteBreaks(note) === normalizeNoteBreaks(proposed) && sameType(type, aiType));
  const userId = currentUserId(c);
  const now = Math.floor(Date.now() / 1000);
  // The history row lands only if this request's UPDATE did (changes() is the
  // previous statement's row count; a batch runs its statements in order).
  const [res] = await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE note_review
          SET draft_note = ?3, draft_support_reference = ?7, draft_by = ?4, draft_at = ?5, draft_rev = draft_rev + 1
        WHERE book = ?1 AND id = ?2 AND status = 'pending' AND draft_rev = ?6`,
    ).bind(
      book,
      id,
      clear ? null : note,
      clear ? null : userId,
      clear ? null : new Date().toISOString(),
      rev,
      clear ? null : type,
    ),
    c.env.DB.prepare(
      `INSERT INTO note_review_history (book, id, action, note, support_reference, user_id, created_at)
       SELECT book, id, 'saved', draft_note, draft_support_reference, ?3, ?4 FROM note_review
        WHERE book = ?1 AND id = ?2 AND draft_rev = ?5 AND draft_note IS NOT NULL AND ?6 = 0 AND changes() = 1`,
    ).bind(book, id, userId, now, rev + 1, clear ? 1 : 0),
  ]);
  if (!res.meta.changes) {
    return c.json({ error: "decision_conflict", item: await loadItem(c.env, book, id) }, 409);
  }
  return c.json(await loadItem(c.env, book, id));
});

// The note's review history: every saved edit and approved text, oldest first.
noteReview.get("/:book/:id/history", requireAuth, async (c) => {
  const book = bookOr400(c);
  if (!book) return c.json({ error: "unknown_book" }, 400);
  const rs = await c.env.DB.prepare(
    `SELECT h.seq, h.action, h.note, h.support_reference, h.created_at, h.user_id, u.dcs_username AS username
       FROM note_review_history h LEFT JOIN users u ON u.id = h.user_id
      WHERE h.book = ?1 AND h.id = ?2 ORDER BY h.seq`,
  )
    .bind(book, c.req.param("id"))
    .all();
  return c.json({ entries: rs.results ?? [] });
});

// ── Resolve ────────────────────────────────────────────────────────────────
//
// Every decision can be changed. The client does the tn_rows half (PATCH the
// note, or trash/restore the row) through the normal routes, then calls
// resolve, which checks tn_rows really holds what the decision describes and
// records it. Each write is conditional on the status and draft_rev this
// request read, so two reviewers at once cannot overwrite each other.
//
//   pending          → approved/edited (note landed), kept, removed (row trashed)
//   kept             → pending (undo), approved/edited, removed
//   approved/edited  → approved/edited (re-edit), pending (undo: the client put
//                      replaced_note back first; the landed text becomes the draft)
//   removed          → pending (undo: restores the row)
//
// Remove and undo-remove trash or restore the tn row here, in the same D1
// batch as the decision, so a note is never trashed without the review saying
// so (the trash route has no status, version or lock check). To go from
// approved to kept or removed, the client undoes first.

const ResolveBody = z.object({
  status: z.enum(["approved", "edited", "kept", "removed", "pending"]),
  version: z.number().int().optional(),
  note: z.string().optional(),
  // What tn_rows held before this approve's PATCH (first approve only): what
  // undo puts back. Defaults to master_note.
  replaced: z.string().optional(),
  // The note type the PATCH landed (approve) or put back (undo approve), and
  // the type it replaced (first approve only).
  support_reference: z.string().nullable().optional(),
  replaced_support_reference: z.string().nullable().optional(),
  // The draft_rev the client last saw: a draft saved since then means the
  // reviewer is deciding on stale text.
  draft_rev: z.number().int().nonnegative(),
});

noteReview.post("/:book/:id/resolve", requireEditor, async (c) => {
  const book = bookOr400(c);
  if (!book) return c.json({ error: "unknown_book" }, 400);
  const id = c.req.param("id");
  const parsed = ResolveBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: "validation_failed", issues: parsed.error.issues }, 400);
  }
  const { status, version, note, replaced, draft_rev } = parsed.data;
  const bodyType = parsed.data.support_reference;

  const review = await c.env.DB.prepare(
    `SELECT status, ai_note, master_note, draft_note, landed_note, replaced_note,
            master_support_reference, landed_support_reference, replaced_support_reference,
            ai_support_reference, base_note
       FROM note_review WHERE book = ?1 AND id = ?2`,
  )
    .bind(book, id)
    .first<{
      status: string;
      ai_note: string;
      master_note: string;
      draft_note: string | null;
      landed_note: string | null;
      replaced_note: string | null;
      master_support_reference: string | null;
      landed_support_reference: string | null;
      replaced_support_reference: string | null;
      ai_support_reference: string | null;
      base_note: string;
    }>();
  if (!review) return c.json({ error: "not_found" }, 404);
  const tn = await c.env.DB.prepare(
    `SELECT version, note, support_reference, trashed_at, deleted_at FROM tn_rows WHERE book = ?1 AND id = ?2`,
  )
    .bind(book, id)
    .first<{
      version: number;
      note: string | null;
      support_reference: string | null;
      trashed_at: number | null;
      deleted_at: number | null;
    }>();
  if (!tn || tn.deleted_at != null) return c.json({ error: "row_gone" }, 404);
  const live = tn.trashed_at == null;

  const userId = currentUserId(c);
  const now = Math.floor(Date.now() / 1000);
  const item = async () => c.json(await loadItem(c.env, book, id));
  const conflict = async () =>
    c.json({ error: "decision_conflict", item: await loadItem(c.env, book, id) }, 409);
  const was = review.status;
  // Keep, remove and undo of a keep or removal change no note text through
  // PATCH, so the book lock is checked here. Approve and undo-approve skip it
  // only when this user's PATCH wrote the note's current version (edit_log):
  // that PATCH passed the lock, and refusing to record a note that already
  // landed would only leave it unrecorded. A no-op (status unchanged) is let
  // through to its early return.
  const patchDecision = status === "approved" || status === "edited" || (status === "pending" && (was === "approved" || was === "edited"));
  const patchedFirst =
    patchDecision &&
    (await c.env.DB.prepare(
      `SELECT 1 AS ok FROM edit_log WHERE kind = 'tn' AND row_key = ?2 AND book = ?1 AND new_version = ?3 AND user_id IS ?4 AND action = 'update' LIMIT 1`,
    )
      .bind(book, id, tn.version, userId ?? null)
      .first()) != null;
  if (!patchedFirst && !(status === was && status !== "approved" && status !== "edited")) {
    const lock = await effectiveBookLock(c.env, book);
    if (lock) return c.json(bookLockedResponseBody(lock), BOOK_LOCKED_STATUS);
  }
  const landedNow = normalizeNoteBreaks(tn.note ?? "");
  // The tn row still at the version just read, live or trashed as the decision needs.
  const pinned = (trashed: boolean) =>
    `EXISTS (SELECT 1 FROM tn_rows WHERE book = ?1 AND id = ?2 AND version = ?3
               AND deleted_at IS NULL AND trashed_at IS ${trashed ? "NOT NULL" : "NULL"})`;

  if (status === "pending") {
    if (was === "pending") return item();
    let res;
    if (was === "kept") {
      res = await c.env.DB.prepare(
        `UPDATE note_review
            SET status = 'pending', resolved_by = NULL, resolved_at = NULL, resolved_version = NULL
          WHERE book = ?1 AND id = ?2 AND status = 'kept' AND draft_rev = ?4 AND ${pinned(false)}`,
      )
        .bind(book, id, tn.version, draft_rev)
        .run();
    } else if (was === "removed") {
      // Restored here, unless someone already restored it in the editor.
      const actor = await resolveActorUsername(c.env.DB, userId, c.get("username"));
      const reopened = `EXISTS (SELECT 1 FROM note_review WHERE book = ?1 AND id = ?2 AND status = 'pending')`;
      const [r1] = await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE note_review
              SET status = 'pending', resolved_by = NULL, resolved_at = NULL, resolved_version = NULL
            WHERE book = ?1 AND id = ?2 AND status = 'removed' AND draft_rev = ?4 AND ${pinned(!live)}`,
        ).bind(book, id, tn.version, draft_rev),
        c.env.DB.prepare(
          `UPDATE tn_rows SET trashed_at = NULL, updated_at = ?3, ${provenanceSet(4)}
            WHERE book = ?1 AND id = ?2 AND deleted_at IS NULL AND trashed_at IS NOT NULL AND ${reopened} AND changes() = 1`,
        ).bind(book, id, now, ...provenanceValues({ action: "untrash", source: "user", actor })),
        c.env.DB.prepare(
          `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action)
           SELECT 'tn', ?2, book, ?3, version, version, 'untrash' FROM tn_rows
            WHERE book = ?1 AND id = ?2 AND deleted_at IS NULL AND trashed_at IS NULL AND ?4 = 1 AND ${reopened} AND changes() = 1`,
        ).bind(book, id, userId ?? null, live ? 0 : 1),
      ]);
      res = r1;
      if (res.meta.changes && !live) c.executionCtx.waitUntil(broadcastRow(c.env, book, id));
    } else {
      // Undo an approve: the client has already put replaced_note back.
      if (!live) return c.json({ error: "row_gone" }, 404);
      if (version === undefined || note === undefined) {
        return c.json({ error: "validation_failed", reason: "version_and_note_required" }, 400);
      }
      if (tn.version !== version || tn.note !== note) {
        return c.json({ error: "row_moved", current: { version: tn.version, note: tn.note } }, 409);
      }
      const replacedType = review.replaced_note != null ? review.replaced_support_reference : review.master_support_reference;
      if (
        landedNow !== normalizeNoteBreaks(review.replaced_note ?? review.master_note) ||
        !sameType(tn.support_reference, replacedType)
      ) {
        return c.json({ error: "not_reverted" }, 409);
      }
      // The reviewer's own wording (or type) survives as a draft; the AI text
      // with the original type needs none.
      const landed = review.landed_note;
      const landedType = review.landed_support_reference;
      // When the AI left the text alone, its proposal is the text undo restores.
      const aiText = aiTextUnchanged(review) ? (review.replaced_note ?? review.master_note) : review.ai_note;
      const draft =
        landed != null &&
        (normalizeNoteBreaks(landed) !== normalizeNoteBreaks(aiText) ||
          !sameType(landedType, review.ai_support_reference ?? replacedType))
          ? landed
          : null;
      res = await c.env.DB.prepare(
        `UPDATE note_review
            SET status = 'pending', resolved_by = NULL, resolved_at = NULL, resolved_version = NULL,
                landed_note = NULL, replaced_note = NULL,
                landed_support_reference = NULL, replaced_support_reference = NULL,
                draft_support_reference = CASE WHEN ?5 IS NULL THEN NULL ELSE landed_support_reference END,
                draft_note = ?5, draft_by = CASE WHEN ?5 IS NULL THEN NULL ELSE COALESCE(resolved_by, ?6) END,
                draft_at = CASE WHEN ?5 IS NULL THEN NULL ELSE ?7 END, draft_rev = draft_rev + 1
          WHERE book = ?1 AND id = ?2 AND status = ?8 AND draft_rev = ?4 AND ${pinned(false)}`,
      )
        .bind(book, id, tn.version, draft_rev, draft, userId, new Date().toISOString(), was)
        .run();
    }
    if (!res.meta.changes) return conflict();
    return item();
  }

  if (status === "kept") {
    if (was === "kept") return item();
    if (was !== "pending") return c.json({ error: "already_applied" }, 409);
    if (!live) return c.json({ error: "row_gone" }, 404);
    // If the AI text (or the reviewer's saved draft) already landed (an
    // approve whose resolve call was lost), "kept" would describe a row that
    // does not hold the kept note.
    // A rewrite has landed when its text is in the note; a type-only change
    // when its type is. A note the AI only tagged proposes no change.
    const aiLanded = aiTextUnchanged(review)
      ? review.ai_support_reference != null && sameType(tn.support_reference, review.ai_support_reference)
      : landedNow === normalizeNoteBreaks(review.ai_note);
    if (
      aiLanded ||
      (review.draft_note !== null && landedNow === normalizeNoteBreaks(review.draft_note) &&
        landedNow !== normalizeNoteBreaks(review.master_note))
    ) {
      return c.json({ error: "already_applied" }, 409);
    }
    const res = await c.env.DB.prepare(
      `UPDATE note_review
          SET status = 'kept', resolved_by = ?5, resolved_at = ?6, resolved_version = ?3
        WHERE book = ?1 AND id = ?2 AND status = 'pending' AND draft_rev = ?4 AND ${pinned(false)}`,
    )
      .bind(book, id, tn.version, draft_rev, userId, now)
      .run();
    if (!res.meta.changes) return conflict();
    return item();
  }

  if (status === "removed") {
    if (was === "removed") return item();
    if (was !== "pending" && was !== "kept") return c.json({ error: "already_applied" }, 409);
    if (!live) return c.json({ error: "row_gone" }, 404);
    // Decision, trash and its audit row land together or not at all. The trash
    // only applies if the decision did (the EXISTS), and the audit row only if
    // the trash did (trashed_at = this request's timestamp), as setTnTrashed does.
    const actor = await resolveActorUsername(c.env.DB, userId, c.get("username"));
    const [res] = await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE note_review
            SET status = 'removed', resolved_by = ?5, resolved_at = ?6, resolved_version = ?3
          WHERE book = ?1 AND id = ?2 AND status = ?7 AND draft_rev = ?4 AND ${pinned(false)}`,
      ).bind(book, id, tn.version, draft_rev, userId, now, was),
      c.env.DB.prepare(
        `UPDATE tn_rows SET trashed_at = ?3, updated_at = ?3, ${provenanceSet(4)}
          WHERE book = ?1 AND id = ?2 AND deleted_at IS NULL AND trashed_at IS NULL
            AND EXISTS (SELECT 1 FROM note_review WHERE book = ?1 AND id = ?2 AND status = 'removed'
                          AND resolved_at = ?3 AND resolved_by IS ?7)
            AND changes() = 1`,
      ).bind(book, id, now, ...provenanceValues({ action: "trash", source: "user", actor }), userId ?? null),
      c.env.DB.prepare(
        `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action)
         SELECT 'tn', ?2, book, ?3, version, version, 'trash' FROM tn_rows
          WHERE book = ?1 AND id = ?2 AND deleted_at IS NULL AND trashed_at = ?4 AND changes() = 1`,
      ).bind(book, id, userId ?? null, now),
    ]);
    if (!res.meta.changes) return conflict();
    c.executionCtx.waitUntil(broadcastRow(c.env, book, id));
    return item();
  }

  // approved / edited: the client's PATCH has landed.
  if (version === undefined || note === undefined) {
    return c.json({ error: "validation_failed", reason: "version_and_note_required" }, 400);
  }
  if (was === "removed") return conflict();
  if (!live) return c.json({ error: "row_gone" }, 404);
  // The client calls resolve only after its PATCH succeeded, so a mismatch
  // means the row moved on (or the PATCH never landed): refuse to record a
  // decision that does not match what is in tn_rows.
  if (tn.version !== version || tn.note !== note || (bodyType !== undefined && !sameType(tn.support_reference, bodyType))) {
    return c.json({ error: "row_moved", current: { version: tn.version, note: tn.note } }, 409);
  }
  // Text and type equal to the original changed nothing: 'kept'. Otherwise
  // "approved" iff what landed is the AI text with the AI's type (or, when the
  // AI kept the type, the original type); any other text or type is an edit.
  const landed = normalizeNoteBreaks(note);
  const landedType = tn.support_reference;
  // A first approve remembers what it replaced; a re-edit keeps the original.
  const firstApprove = was === "pending" || was === "kept";
  const replacedNote = firstApprove ? (replaced ?? review.master_note) : review.replaced_note;
  const replacedType = firstApprove
    ? parsed.data.replaced_support_reference !== undefined
      ? parsed.data.replaced_support_reference
      : review.master_support_reference
    : review.replaced_support_reference;
  // The type is an edit only when it differs from the type the note had
  // before the approve (someone may have changed it in the editor since import).
  const typeSame = sameType(landedType, replacedType);
  // When the AI left the text alone, its proposal is the text this approve
  // replaced (the note as it was, which may be newer than the branch's copy).
  const textAsProposed = aiTextUnchanged(review)
    ? replacedNote != null && landed === normalizeNoteBreaks(replacedNote)
    : landed === normalizeNoteBreaks(review.ai_note);
  // The AI's own type in the note is never "kept", even when it was there before.
  const aiTypeLanded = review.ai_support_reference != null && sameType(landedType, review.ai_support_reference);
  const keptAsIs =
    !aiTypeLanded &&
    typeSame &&
    (landed === normalizeNoteBreaks(review.master_note) || (aiTextUnchanged(review) && textAsProposed));
  const recorded = keptAsIs
    ? "kept"
    : !isFlaggedOnly(review) && textAsProposed && sameType(landedType, review.ai_support_reference ?? replacedType)
      ? "approved"
      : "edited";
  const [res] = await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE note_review
          SET status = ?5, resolved_by = ?6, resolved_at = ?7, resolved_version = ?3,
              landed_note = CASE WHEN ?5 = 'kept' THEN NULL ELSE ?8 END,
              landed_support_reference = CASE WHEN ?5 = 'kept' THEN NULL ELSE ?12 END,
              replaced_note = CASE WHEN ?5 = 'kept' THEN NULL ELSE ?9 END,
              replaced_support_reference = CASE WHEN ?5 = 'kept' THEN NULL ELSE ?13 END
        WHERE book = ?1 AND id = ?2 AND status = ?10 AND ai_note = ?11 AND draft_rev = ?4 AND ${pinned(false)}`,
    ).bind(book, id, version, draft_rev, recorded, userId, now, note, replacedNote, was, review.ai_note, landedType, replacedType),
    // The approved text joins the note's review history, if the decision landed.
    c.env.DB.prepare(
      `INSERT INTO note_review_history (book, id, action, note, support_reference, user_id, created_at)
       SELECT book, id, 'approved', ?3, ?4, ?5, ?6 FROM note_review
        WHERE book = ?1 AND id = ?2 AND status IN ('approved', 'edited') AND resolved_at = ?6 AND resolved_by IS ?5
          AND resolved_version = ?7 AND changes() = 1`,
    ).bind(book, id, note, landedType, userId, now, version),
  ]);
  if (!res.meta.changes) return conflict();
  return item();
});
