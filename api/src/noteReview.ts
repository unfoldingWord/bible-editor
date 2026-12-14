// Note review: AI rewrites of translation notes, reviewed by volunteers.
//
//   GET  /api/note-review/books               per-book progress
//   GET  /api/note-review/:book?chapter=N     chapter list (+ items for one chapter)
//   POST /api/note-review/:book/import        admin: read an en_tn branch, store proposals
//   POST /api/note-review/:book/:id/draft    editor: save (or clear) an edit without approving
//   POST /api/note-review/:book/:id/resolve   editor: record a decision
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
import {
  planNoteReviewImport,
  deriveMergeBase,
  normalizeNoteBreaks,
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
  row_gone: number;
}

const ITEM_SELECT = `
  SELECT nr.id, nr.chapter, nr.verse, nr.ref_raw, nr.base_note, nr.ai_note, nr.status,
         nr.master_note, nr.draft_note, nr.draft_rev, nr.draft_at,
         du.dcs_username AS draft_by_username,
         u.dcs_username AS resolved_by_username, nr.resolved_at, nr.resolved_version,
         nr.source_branch, nr.source_sha, nr.imported_at,
         t.note AS current_note, t.version AS current_version,
         CASE WHEN t.id IS NULL OR t.deleted_at IS NOT NULL OR t.trashed_at IS NOT NULL
              THEN 1 ELSE 0 END AS row_gone
    FROM note_review nr
    LEFT JOIN tn_rows t ON t.book = nr.book AND t.id = nr.id
    LEFT JOIN users u ON u.id = nr.resolved_by
    LEFT JOIN users du ON du.id = nr.draft_by`;
const ITEM_ORDER = `ORDER BY nr.verse, t.sort_order IS NULL, t.sort_order, nr.id`;

function toItem(r: ItemRow) {
  const { row_gone, ...rest } = r;
  return { ...rest, row_gone: row_gone === 1 };
}

async function loadItem(env: Env, book: string, id: string) {
  const r = await env.DB.prepare(`${ITEM_SELECT} WHERE nr.book = ?1 AND nr.id = ?2`)
    .bind(book, id)
    .first<ItemRow>();
  return r ? toItem(r) : null;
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

  const chapters = await c.env.DB.prepare(
    `SELECT chapter, COUNT(*) AS total, SUM(status = 'pending') AS pending
       FROM note_review WHERE book = ?1 GROUP BY chapter ORDER BY chapter`,
  )
    .bind(book)
    .all();

  let items: ReturnType<typeof toItem>[] = [];
  if (chapter !== null) {
    const rs = await c.env.DB.prepare(
      `${ITEM_SELECT} WHERE nr.book = ?1 AND nr.chapter = ?2 ${ITEM_ORDER}`,
    )
      .bind(book, chapter)
      .all<ItemRow>();
    items = (rs.results ?? []).map(toItem);
  }
  return c.json({ book, chapters: chapters.results ?? [], items });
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
      `SELECT id, chapter, verse, ref_raw, note, version, deleted_at, trashed_at FROM tn_rows WHERE book = ?1`,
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
        source_branch, source_sha, base_sha, status, imported_at, master_note)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'pending', ?11, ?12)
     ON CONFLICT (book, id) DO NOTHING`,
  );
  // status = 'pending' in the WHERE so a decision recorded while this import
  // ran is never overwritten. draft_rev is bumped so a reviewer's draft save
  // based on the old AI text gets a 409 instead of landing on the new one.
  const updateSql = c.env.DB.prepare(
    `UPDATE note_review
        SET chapter = ?3, verse = ?4, ref_raw = ?5, base_note = ?6, ai_note = ?7,
            source_branch = ?8, source_sha = ?9, base_sha = ?10, imported_at = ?11,
            master_note = ?12, draft_rev = draft_rev + 1
      WHERE book = ?1 AND id = ?2 AND status = 'pending' AND draft_note IS NULL`,
  );
  const deleteSql = c.env.DB.prepare(
    `DELETE FROM note_review WHERE book = ?1 AND id = ?2 AND status = 'pending' AND draft_note IS NULL`,
  );
  // resolved_by stays NULL: the reviewer who applied it is not known here.
  const markAppliedSql = c.env.DB.prepare(
    `UPDATE note_review SET status = 'approved', resolved_at = ?3, resolved_version = ?4,
            ai_note = ?5, base_note = ?6, source_branch = ?7, source_sha = ?8, base_sha = ?9
      WHERE book = ?1 AND id = ?2 AND status = 'pending' AND draft_note IS NULL`,
  );
  const bindCand = (s: D1PreparedStatement, r: ReviewCandidate) =>
    s.bind(book, r.id, r.chapter, r.verse, r.ref_raw, r.base_note, r.ai_note,
      branch, branchSha, baseSha, now, r.master_note);

  const stmts: D1PreparedStatement[] = [
    ...plan.inserts.map((r) => bindCand(insertSql, r)),
    ...plan.updates.map((r) => bindCand(updateSql, r)),
    ...plan.deletes.map((id) => deleteSql.bind(book, id)),
    ...plan.markApplied.map((m) => markAppliedSql.bind(book, m.id, now, m.version, m.ai_note, m.base_note, branch, branchSha, baseSha)),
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
    `SELECT status, ai_note FROM note_review WHERE book = ?1 AND id = ?2`,
  )
    .bind(book, id)
    .first<{ status: string; ai_note: string }>();
  if (!review) return c.json({ error: "not_found" }, 404);
  if (review.status !== "pending") {
    return c.json({ error: "decision_conflict", item: await loadItem(c.env, book, id) }, 409);
  }
  if (note !== null && normalizeNoteBreaks(note).trim() === "") {
    return c.json({ error: "validation_failed", reason: "blank_note" }, 400);
  }
  const live = await c.env.DB.prepare(
    `SELECT 1 AS ok FROM tn_rows WHERE book = ?1 AND id = ?2 AND deleted_at IS NULL AND trashed_at IS NULL`,
  )
    .bind(book, id)
    .first();
  if (!live) return c.json({ error: "row_gone" }, 404);

  // Text identical to the AI rewrite is no draft at all.
  const clear = note === null || normalizeNoteBreaks(note) === normalizeNoteBreaks(review.ai_note);
  const res = await c.env.DB.prepare(
    `UPDATE note_review
        SET draft_note = ?3, draft_by = ?4, draft_at = ?5, draft_rev = draft_rev + 1
      WHERE book = ?1 AND id = ?2 AND status = 'pending' AND draft_rev = ?6`,
  )
    .bind(
      book,
      id,
      clear ? null : note,
      clear ? null : currentUserId(c),
      clear ? null : new Date().toISOString(),
      rev,
    )
    .run();
  if (!res.meta.changes) {
    return c.json({ error: "decision_conflict", item: await loadItem(c.env, book, id) }, 409);
  }
  return c.json(await loadItem(c.env, book, id));
});

// ── Resolve ────────────────────────────────────────────────────────────────

const ResolveBody = z.object({
  status: z.enum(["approved", "edited", "kept", "pending"]),
  version: z.number().int().optional(),
  note: z.string().optional(),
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
  const { status, version, note, draft_rev } = parsed.data;

  const review = await c.env.DB.prepare(
    `SELECT status, ai_note, master_note, draft_note FROM note_review WHERE book = ?1 AND id = ?2`,
  )
    .bind(book, id)
    .first<{ status: string; ai_note: string; master_note: string; draft_note: string | null }>();
  if (!review) return c.json({ error: "not_found" }, 404);

  const userId = currentUserId(c);
  const now = Math.floor(Date.now() / 1000);
  // Every write below is conditional on the status this request read, so two
  // reviewers deciding the same note at once cannot overwrite each other:
  // the second gets a 409 with the item as it now stands.
  const conflict = async () =>
    c.json({ error: "decision_conflict", item: await loadItem(c.env, book, id) }, 409);

  if (status === "pending") {
    // Undo is only for 'kept': an approved or edited note is already in tn_rows.
    if (review.status !== "kept") return c.json({ error: "already_applied" }, 409);
    const res = await c.env.DB.prepare(
      `UPDATE note_review
          SET status = 'pending', resolved_by = NULL, resolved_at = NULL, resolved_version = NULL
        WHERE book = ?1 AND id = ?2 AND status = 'kept' AND draft_rev = ?3`,
    )
      .bind(book, id, draft_rev)
      .run();
    if (!res.meta.changes) return conflict();
  } else if (status === "kept") {
    if (review.status !== "pending") {
      return review.status === "kept" ? c.json(await loadItem(c.env, book, id)) : c.json({ error: "already_applied" }, 409);
    }
    const tn = await c.env.DB.prepare(
      `SELECT version, note FROM tn_rows WHERE book = ?1 AND id = ?2 AND deleted_at IS NULL AND trashed_at IS NULL`,
    )
      .bind(book, id)
      .first<{ version: number; note: string | null }>();
    if (!tn) return c.json({ error: "row_gone" }, 404);
    // If the AI text (or the reviewer's saved draft) already landed (an
    // approve whose resolve call was lost), "kept" would describe a row that
    // does not hold the kept note.
    const landed = normalizeNoteBreaks(tn.note ?? "");
    if (
      landed === normalizeNoteBreaks(review.ai_note) ||
      (review.draft_note !== null && landed === normalizeNoteBreaks(review.draft_note))
    ) {
      return c.json({ error: "already_applied" }, 409);
    }
    // The EXISTS pins the tn row to the version just read: if it moved since,
    // no decision is recorded against a note nobody looked at.
    const res = await c.env.DB.prepare(
      `UPDATE note_review
          SET status = 'kept', resolved_by = ?3, resolved_at = ?4, resolved_version = ?5
        WHERE book = ?1 AND id = ?2 AND status = 'pending' AND draft_rev = ?6
          AND EXISTS (SELECT 1 FROM tn_rows WHERE book = ?1 AND id = ?2 AND version = ?5
                        AND deleted_at IS NULL AND trashed_at IS NULL)`,
    )
      .bind(book, id, userId, now, tn.version, draft_rev)
      .run();
    if (!res.meta.changes) return conflict();
  } else {
    if (version === undefined || note === undefined) {
      return c.json({ error: "validation_failed", reason: "version_and_note_required" }, 400);
    }
    if (review.status !== "pending" && review.status !== "kept") return conflict();
    const tn = await c.env.DB.prepare(
      `SELECT version, note FROM tn_rows WHERE book = ?1 AND id = ?2 AND deleted_at IS NULL AND trashed_at IS NULL`,
    )
      .bind(book, id)
      .first<{ version: number; note: string | null }>();
    if (!tn) return c.json({ error: "row_gone" }, 404);
    // The client calls resolve only after its PATCH succeeded, so a mismatch
    // means the row moved on (or the PATCH never landed): refuse to record a
    // decision that does not match what is in tn_rows.
    if (tn.version !== version || tn.note !== note) {
      return c.json({ error: "row_moved", current: { version: tn.version, note: tn.note } }, 409);
    }
    // Text equal to master changed nothing: 'kept'. Otherwise "approved" iff
    // what landed is the AI text; any other text is an edit.
    const landed = normalizeNoteBreaks(note);
    const recorded =
      landed === normalizeNoteBreaks(review.master_note)
        ? "kept"
        : landed === normalizeNoteBreaks(review.ai_note)
          ? "approved"
          : "edited";
    const res = await c.env.DB.prepare(
      `UPDATE note_review
          SET status = ?3, resolved_by = ?4, resolved_at = ?5, resolved_version = ?6
        WHERE book = ?1 AND id = ?2 AND status = ?7 AND ai_note = ?8 AND draft_rev = ?9
          AND EXISTS (SELECT 1 FROM tn_rows WHERE book = ?1 AND id = ?2 AND version = ?6
                        AND deleted_at IS NULL AND trashed_at IS NULL)`,
    )
      .bind(book, id, recorded, userId, now, version, review.status, review.ai_note, draft_rev)
      .run();
    if (!res.meta.changes) return conflict();
  }

  return c.json(await loadItem(c.env, book, id));
});
