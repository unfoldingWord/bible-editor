// Admin panel backend — everything here is admin-gated (requireAdmin below).
//   GET    /api/admin/sync-status        — D1-only view of pull/export state per book x resource.
//   GET    /api/admin/prs                — live DCS read: open `-be-` export PRs across all 5 repos.
//   GET    /api/admin/merge-flags        — exports Door43 rejected or left unmerged > 1 day (issue #442).
//   GET    /api/admin/sync-activity      — durable log of "record"-kind system_alerts (issue #535):
//                                           non-blocking, no-action-needed export/reimport records that
//                                           used to show up as a personal alert on the admin's account.
//   GET    /api/admin/sync-runs           — append-only overnight run summaries.
//   GET    /api/admin/sync-runs/:runId    — terminal events for one overnight run.
//   GET    /api/admin/users              — list the editor/admin allowlist (user_roles).
//   POST   /api/admin/users              — upsert a user's role.
//   DELETE /api/admin/users/:username    — remove a user from the allowlist.
//   GET    /api/admin/quick-note-model    — the model quick note drafts with, and the choices.
//   PUT    /api/admin/quick-note-model    — choose it.
//   POST   /api/admin/import             — on-demand DCS→D1 pull, inline (chapter-scoped) or via Workflow (whole book).
//
// Mirrors comments.ts: Hono sub-app, requireAdmin module-wide (default-closed
// if a route is added later), zod bodies, CSRF handled globally via
// requireCsrf in index.ts (so mutating routes here need no extra CSRF work).

import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "./index";
import { requireAdmin } from "./auth";
import { ALL_RESOURCES, RESOURCE_TARGETS, getCommitStatus, listOpenPrs, type Resource } from "./export";
import {
  reimportBookFromDcs,
  BookNotImportedError,
  ImportInProgressError,
  type Resource as ReimportResource,
} from "./bookReimport";
import { BOOK_NUMBERS } from "./dcsSources";
import { bookLockGuard } from "./bookLockGuard";
import { lockedBooksIn } from "./bookLock";
import { computeExportMergeFlags } from "./exportMergeState";
import { findQuickNoteModel, getQuickNoteModel, QUICK_NOTE_MODELS, setQuickNoteModel } from "./quickNoteModel";

export const admin = new Hono<{
  Bindings: Env;
  Variables: { userId?: number; username?: string; role?: string };
}>();

admin.use("*", requireAdmin);

// ── GET /sync-status ─────────────────────────────────────────────────────────

interface ResourceSyncStatus {
  pulledSha: string | null;
  pulledAt: number | null;
  pullOrigin: string | null;
  lastExportAt: number | null;
  lastExportSha: string | null;
  lastExportError: string | null;
  lastExportRows: number | null;
  branch: string | null;
  prNumber: number | null;
}

admin.get("/sync-status", async (c) => {
  const bookFilter = c.req.query("book")?.toUpperCase();

  // Three queries total (not N+1): books, all pull watermarks, and the
  // newest export_snapshots row per (book, resource) via a window function.
  // Assembly happens in JS below.
  const booksRs = await (bookFilter
    ? c.env.DB.prepare(`SELECT book, imported_at FROM book_imports WHERE book = ?1 ORDER BY book`).bind(
        bookFilter,
      )
    : c.env.DB.prepare(`SELECT book, imported_at FROM book_imports ORDER BY book`)
  ).all<{ book: string; imported_at: number }>();

  const syncsRs = await (bookFilter
    ? c.env.DB.prepare(
        `SELECT book, resource, source_sha, synced_at, origin FROM book_resource_syncs WHERE book = ?1`,
      ).bind(bookFilter)
    : c.env.DB.prepare(`SELECT book, resource, source_sha, synced_at, origin FROM book_resource_syncs`)
  ).all<{ book: string; resource: string; source_sha: string | null; synced_at: number; origin: string }>();

  const exportsRs = await (bookFilter
    ? c.env.DB.prepare(
        `SELECT book, resource, commit_sha, committed_at, rows_exported, error, branch, pr_number FROM (
           SELECT *, ROW_NUMBER() OVER (PARTITION BY book, resource ORDER BY committed_at DESC, id DESC) rn
             FROM export_snapshots WHERE book = ?1
         ) WHERE rn = 1`,
      ).bind(bookFilter)
    : c.env.DB.prepare(
        `SELECT book, resource, commit_sha, committed_at, rows_exported, error, branch, pr_number FROM (
           SELECT *, ROW_NUMBER() OVER (PARTITION BY book, resource ORDER BY committed_at DESC, id DESC) rn
             FROM export_snapshots
         ) WHERE rn = 1`,
      )
  ).all<{
    book: string;
    resource: string;
    commit_sha: string | null;
    committed_at: number;
    rows_exported: number | null;
    error: string | null;
    branch: string | null;
    pr_number: number | null;
  }>();

  const syncsByKey = new Map<string, (typeof syncsRs.results)[number]>();
  for (const row of syncsRs.results ?? []) {
    syncsByKey.set(`${row.book}/${row.resource}`, row);
  }
  const exportsByKey = new Map<string, (typeof exportsRs.results)[number]>();
  for (const row of exportsRs.results ?? []) {
    exportsByKey.set(`${row.book}/${row.resource}`, row);
  }

  // A locked book (published, or explicitly frozen) is withheld from Door43
  // by the export's own gate, so without this the grid shows "not exported"
  // or a stale "blocked" forever with no visible cause — exactly the
  // unexplained-silence this board exists to remove. One bulk query, not
  // per-book.
  const lockedBooks = await lockedBooksIn(
    c.env,
    (booksRs.results ?? []).map((b) => b.book),
  );

  const books = (booksRs.results ?? []).map((b) => {
    const resources: Record<Resource, ResourceSyncStatus | null> = {} as Record<
      Resource,
      ResourceSyncStatus | null
    >;
    for (const resource of ALL_RESOURCES) {
      const key = `${b.book}/${resource}`;
      const sync = syncsByKey.get(key);
      const exp = exportsByKey.get(key);
      // No rows on either side → null, not an all-null object.
      if (!sync && !exp) {
        resources[resource] = null;
        continue;
      }
      resources[resource] = {
        pulledSha: sync?.source_sha ?? null,
        pulledAt: sync?.synced_at ?? null,
        pullOrigin: sync?.origin ?? null,
        lastExportAt: exp?.committed_at ?? null,
        lastExportSha: exp?.commit_sha ?? null,
        // Carried through verbatim — it encodes the skip reason
        // (stale_master:*, shrink_guard:*, no_rows, unchanged, dry_run,
        // error:* ...); this route never interprets it.
        lastExportError: exp?.error ?? null,
        lastExportRows: exp?.rows_exported ?? null,
        branch: exp?.branch ?? null,
        prNumber: exp?.pr_number ?? null,
      };
    }
    return {
      book: b.book,
      importedAt: b.imported_at,
      locked: lockedBooks.has(b.book),
      resources,
    };
  });

  return c.json({ books });
});

// ── GET /prs ──────────────────────────────────────────────────────────────

interface AdminPr {
  resource: Resource;
  repo: string;
  book: string;
  number: number;
  title: string;
  branch: string;
  headSha: string;
  baseRef: string;
  mergeable: boolean | null;
  url: string;
  checkState: string | null;
  updatedAt: string | null;
}

admin.get("/prs", async (c) => {
  const token = c.env.DCS_SERVICE_TOKEN;
  if (!token) return c.json({ error: "dcs_not_configured" }, 503);

  const owner = c.env.DCS_EXPORT_OWNER ?? "unfoldingWord";
  const baseUrl = c.env.DCS_BASE_URL;
  const withChecks = c.req.query("checks") !== "0";

  const prs: AdminPr[] = [];
  const errors: Array<{ repo: string; message: string }> = [];

  // Hand-named branches we have actually pushed (the `branchName` override), read
  // once for the whole loop. Empty on a query failure, which degrades to today's
  // `-be-`-only behavior rather than dropping the list.
  // Maps branch -> book, because an override name is arbitrary: the usual
  // `headRef.split("-be-")[0]` would report the book as "BIBLEEDITOR-DATA".
  const overrideBook = new Map<string, string>();
  try {
    const rs = await c.env.DB.prepare(
      `SELECT DISTINCT branch, book FROM export_snapshots
        WHERE branch IS NOT NULL AND instr(branch, '-be-') = 0`,
    ).all<{ branch: string; book: string }>();
    for (const r of rs.results ?? []) overrideBook.set(r.branch, r.book);
  } catch (e) {
    errors.push({ repo: "-", message: `override-branch lookup failed: ${e instanceof Error ? e.message : String(e)}` });
  }

  for (const resource of ALL_RESOURCES) {
    const repo = RESOURCE_TARGETS[resource].repo;
    try {
      const openPrs = await listOpenPrs({ baseUrl, token, owner, repo });
      // `-be-` requires the TRAILING dash — a `{BOOK}-be` branch (no
      // contributor suffix) matches neither the DCS validate workflow nor the
      // merge workflow (see export.ts:41-51), so it's never a real export PR.
      //
      // Branches from the `branchName` override are ALSO ours and also belong in
      // this list — more so than the rest, since by construction they carry no
      // `-be-` and therefore no DCS check ever runs on them and no bot merges
      // them: they exist precisely because a human has to act. Filtering them out
      // would hide the only PRs on this dashboard that cannot clear themselves.
      // Matched against export_snapshots rather than a name pattern, since an
      // override name is arbitrary by design.
      const bePrs = openPrs.filter((pr) => pr.headRef.includes("-be-") || overrideBook.has(pr.headRef));

      const checkStates = withChecks
        ? await Promise.all(bePrs.map((pr) => getCommitStatus({ baseUrl, token, owner, repo }, pr.headSha)))
        : bePrs.map(() => null);

      bePrs.forEach((pr, i) => {
        prs.push({
          resource,
          repo,
          book: (overrideBook.get(pr.headRef) ?? pr.headRef.split("-be-")[0]).toUpperCase(),
          number: pr.number,
          title: pr.title,
          branch: pr.headRef,
          headSha: pr.headSha,
          baseRef: pr.baseRef,
          mergeable: pr.mergeable,
          url: pr.htmlUrl,
          checkState: checkStates[i],
          updatedAt: pr.updatedAt,
        });
      });
    } catch (e) {
      // One repo's failure (rate limit, network blip) must not fail the
      // whole response — the other 4 repos' PRs are still useful.
      errors.push({ repo, message: e instanceof Error ? e.message : String(e) });
    }
  }

  prs.sort((a, b) => (a.book === b.book ? a.resource.localeCompare(b.resource) : a.book.localeCompare(b.book)));

  return c.json({ prs, errors });
});

// ── GET /merge-flags ─────────────────────────────────────────────────────
//
// Issue #442, option C: only the problems — an export whose PR Door43 rejected
// (closed unmerged, or validation failed) or that has waited more than a day.
// Kept separate from /sync-status so that route stays D1-only and a slow or
// failing Door43 never delays the grid. Subrequest budget and the merge
// evidence are documented in exportMergeState.ts.
admin.get("/merge-flags", async (c) => {
  if (!c.env.DCS_SERVICE_TOKEN) return c.json({ error: "dcs_not_configured" }, 503);
  return c.json(await computeExportMergeFlags(c.env, Math.floor(Date.now() / 1000)));
});

// ── GET /sync-activity ───────────────────────────────────────────────────

// Durable admin-only log of "record"-kind system_alerts (issue #535): rows
// written by exportWorkflow.ts's recordExportRevertReport and
// bookReimport.ts's kept-over-Door43 measurement for a night's
// "shipped to Door43 and overwrote master's content" / mechanical-overwrite /
// probably-our-own-work (revert_probably_ours, #1231) / app-kept-at-scale
// records. These are non-blocking and need no human decision, so
// GET /api/alerts/me deliberately excludes them (kind != 'review') — this is
// their only home. Deliberately NOT filtered by dismissed_at: this is a log
// of what happened, not a to-do list, so a dismissed row (dismissal only
// ever applies to the personal-alert copy that no longer exists for 'record'
// rows going forward) still belongs in the history.
interface SyncActivityRow {
  id: number;
  severity: string;
  source: string;
  message: string;
  link_url: string | null;
  created_at: number;
}

admin.get("/sync-activity", async (c) => {
  const limit = Math.min(Math.max(parseInt(c.req.query("limit") ?? "200", 10) || 200, 1), 500);
  const rs = await c.env.DB.prepare(
    `SELECT id, severity, source, message, link_url, created_at
       FROM system_alerts
      WHERE kind = 'record'
      ORDER BY created_at DESC
      LIMIT ?1`,
  )
    .bind(limit)
    .all<SyncActivityRow>();
  const entries = (rs.results ?? []).map((r) => ({
    id: r.id,
    severity: r.severity,
    source: r.source,
    message: r.message,
    linkUrl: r.link_url,
    createdAt: r.created_at,
  }));
  return c.json({ entries });
});

// Append-only export workflow ledger. This is deliberately separate from
// sync-activity: records describe data transitions, while this answers the
// operational question "did the run finish, and which book/resource failed?".
admin.get("/sync-runs", async (c) => {
  const limit = Math.min(Math.max(parseInt(c.req.query("limit") ?? "50", 10) || 50, 1), 100);
  const rs = await c.env.DB.prepare(
    `SELECT run_id,
            MIN(CASE WHEN event_type = 'run_started' THEN occurred_at END) AS started_at,
            MAX(CASE WHEN event_type = 'run_completed' THEN occurred_at END) AS completed_at,
            MAX(CASE WHEN event_type = 'run_completed' THEN status END) AS status,
            SUM(CASE WHEN event_type = 'item_terminal' THEN 1 ELSE 0 END) AS item_count,
            SUM(CASE WHEN event_type = 'item_terminal' AND status = 'success' THEN 1 ELSE 0 END) AS success_count,
            SUM(CASE WHEN event_type = 'item_terminal' AND status = 'skip' THEN 1 ELSE 0 END) AS skip_count,
            SUM(CASE WHEN event_type = 'item_terminal' AND status = 'failure' THEN 1 ELSE 0 END) AS failure_count
       FROM sync_run_log
      GROUP BY run_id
      ORDER BY started_at DESC, run_id DESC
      LIMIT ?1`,
  ).bind(limit).all<{
    run_id: string;
    started_at: number | null;
    completed_at: number | null;
    status: string | null;
    item_count: number | null;
    success_count: number | null;
    skip_count: number | null;
    failure_count: number | null;
  }>();
  return c.json({ runs: (rs.results ?? []).map((r) => ({
    runId: r.run_id,
    startedAt: r.started_at,
    completedAt: r.completed_at,
    status: r.status,
    itemCount: r.item_count ?? 0,
    successCount: r.success_count ?? 0,
    skipCount: r.skip_count ?? 0,
    failureCount: r.failure_count ?? 0,
  })) });
});

admin.get("/sync-runs/:runId", async (c) => {
  const runId = c.req.param("runId");
  if (!runId || runId.length > 200) return c.json({ error: "invalid_run_id" }, 400);
  const rs = await c.env.DB.prepare(
    `SELECT id, event_key, event_type, status, book, resource, details_json, occurred_at, created_at
       FROM sync_run_log
      WHERE run_id = ?1
      ORDER BY occurred_at ASC, id ASC`,
  ).bind(runId).all<{
    id: number;
    event_key: string;
    event_type: string;
    status: string | null;
    book: string | null;
    resource: string | null;
    details_json: string | null;
    occurred_at: number;
    created_at: number;
  }>();
  const events = (rs.results ?? []).map((r) => {
    let details: Record<string, unknown> | null = null;
    if (r.details_json) {
      try {
        const parsed: unknown = JSON.parse(r.details_json);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) details = parsed as Record<string, unknown>;
      } catch {
        // Preserve the event even if a future writer stored malformed details.
      }
    }
    return {
      id: r.id,
      eventKey: r.event_key,
      eventType: r.event_type,
      status: r.status,
      book: r.book,
      resource: r.resource,
      occurredAt: r.occurred_at,
      createdAt: r.created_at,
      details,
    };
  });
  return c.json({ runId, events });
});

// ── User role management ─────────────────────────────────────────────────

// Note: 'viewer' is NOT stored in user_roles — it's derived at auth time from
// DCS org membership (see auth.ts isViewerOrgMember). This table only ever
// holds 'admin' or 'editor'.
admin.get("/users", async (c) => {
  const rs = await c.env.DB.prepare(
    `SELECT dcs_username, role, added_at, added_by FROM user_roles ORDER BY role, dcs_username`,
  ).all<{ dcs_username: string; role: string; added_at: number; added_by: number | null }>();
  const users = (rs.results ?? []).map((r) => ({
    username: r.dcs_username,
    role: r.role,
    addedAt: r.added_at,
    addedBy: r.added_by,
  }));
  return c.json({ users });
});

const UpsertUserBody = z.object({
  username: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  role: z.enum(["admin", "editor"]),
});

async function countAdmins(db: D1Database): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM user_roles WHERE role = 'admin'`).first<{
    n: number;
  }>();
  return row?.n ?? 0;
}

admin.post("/users", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_body" }, 400);
  }
  const parsed = UpsertUserBody.safeParse(body);
  if (!parsed.success) return c.json({ error: "invalid_body" }, 400);
  const { username, role } = parsed.data;

  // dcs_username is COLLATE NOCASE at the DB, so the SELECT/UPSERT below are
  // already case-insensitive; this JS-side compare needs its own lowercasing
  // since `c.get("username")` is a plain string with no collation.
  const callerUsername = c.get("username") ?? "";
  if (username.toLowerCase() === callerUsername.toLowerCase() && role !== "admin") {
    return c.json({ error: "cannot_demote_self" }, 409);
  }

  const existing = await c.env.DB.prepare(`SELECT role FROM user_roles WHERE dcs_username = ?1`)
    .bind(username)
    .first<{ role: string }>();
  if (existing?.role === "admin" && role !== "admin") {
    const admins = await countAdmins(c.env.DB);
    if (admins <= 1) return c.json({ error: "last_admin" }, 409);
  }

  const addedBy = c.get("userId") ?? null;
  // The count-then-write check above races: two admins demoting each other at
  // the same moment both read `admins = 2`, both writes land, and nobody can
  // administer the app again without hand-editing D1. With exactly two admins
  // configured (deferredreward + richmahn) that is the live shape, not a
  // theoretical one. So the demotion is ALSO guarded inside the statement —
  // the WHERE re-counts admins as part of the same write, and `changes === 0`
  // means we lost the race. The pre-check stays because it produces the
  // friendly error on the common, uncontended path.
  const res = await c.env.DB.prepare(
    `INSERT INTO user_roles (dcs_username, role, added_by) VALUES (?1, ?2, ?3)
     ON CONFLICT(dcs_username) DO UPDATE SET role = excluded.role, added_by = excluded.added_by
     WHERE excluded.role = 'admin'
        OR user_roles.role <> 'admin'
        OR (SELECT COUNT(*) FROM user_roles ur WHERE ur.role = 'admin') > 1`,
  )
    .bind(username, role, addedBy)
    .run();
  if (!res.meta.changes) return c.json({ error: "last_admin" }, 409);

  const row = await c.env.DB.prepare(
    `SELECT dcs_username, role, added_at, added_by FROM user_roles WHERE dcs_username = ?1`,
  )
    .bind(username)
    .first<{ dcs_username: string; role: string; added_at: number; added_by: number | null }>();
  if (!row) return c.json({ error: "not_found" }, 404);
  return c.json({ username: row.dcs_username, role: row.role, addedAt: row.added_at, addedBy: row.added_by });
});

admin.delete("/users/:username", async (c) => {
  const username = c.req.param("username");
  const callerUsername = c.get("username") ?? "";
  if (username.toLowerCase() === callerUsername.toLowerCase()) {
    return c.json({ error: "cannot_remove_self" }, 409);
  }

  const existing = await c.env.DB.prepare(`SELECT role FROM user_roles WHERE dcs_username = ?1`)
    .bind(username)
    .first<{ role: string }>();
  if (!existing) return c.json({ error: "not_found" }, 404);

  if (existing.role === "admin") {
    const admins = await countAdmins(c.env.DB);
    if (admins <= 1) return c.json({ error: "last_admin" }, 409);
  }

  // Same race as the demotion path above — re-assert "more than one admin
  // survives" inside the DELETE so two concurrent mutual removals can't both
  // land and leave zero admins. `changes === 0` means we lost the race (the
  // row still exists; the other request got there first).
  const res = await c.env.DB.prepare(
    `DELETE FROM user_roles
      WHERE dcs_username = ?1
        AND (role <> 'admin'
             OR (SELECT COUNT(*) FROM user_roles ur WHERE ur.role = 'admin') > 1)`,
  )
    .bind(username)
    .run();
  if (!res.meta.changes) return c.json({ error: "last_admin" }, 409);
  return c.json({ ok: true });
});

// ── On-demand DCS→D1 pull ────────────────────────────────────────────────

// ── Issue #639: the stale-base override's scoping, as two pure functions ──────
//
// Extracted rather than inlined in the route so they are testable without an
// HTTP harness. A test that re-derives the route's behavior instead of calling
// it cannot catch the route regressing, which is exactly the class of bug these
// two encode.

/**
 * Resolve `allowStaleBase` to the ONE resource it releases, or an error code.
 *
 * The override is per (book, resource). This route already scopes itself to one
 * book, but `resources` is an array — and as a bare boolean the flag applied to
 * every verse resource in the request, so a single consent alongside
 * `["ult","ust"]` force-adopted BOTH wholesale stale re-exports. Mirrors
 * reimportSyncGate.ts's allowIdBlocked convention: a boolean honored only for a
 * request naming one book AND one resource.
 *
 * Rejects rather than narrowing. Silently applying to `resources[0]` would leave
 * the other resource refused with no explanation, and silently applying to all
 * of them is the bug itself.
 */
export function staleBaseOverrideForRequest(
  allowStaleBase: boolean | undefined,
  resources: readonly string[],
): { error?: string; resource?: ReimportResource } {
  if (!allowStaleBase) return {};
  if (resources.length !== 1) return { error: "allow_stale_base_requires_single_resource" };
  return { resource: resources[0] as ReimportResource };
}

/**
 * Params for the whole-book (no-chapters) reimport Workflow dispatch.
 *
 * `allowStaleBase` has to travel, or this route's behavior would be
 * MODE-DEPENDENT: the same request body force-releases when it names chapters
 * (the inline path) and is silently refused when it doesn't, with nothing
 * telling the operator why.
 *
 * `resource` (singular) rides along ONLY when the override is set, because that
 * is the field exportWorkflow.ts's staleBaseOverrideAllowed reads to confirm the
 * run names exactly one resource. Safe under `reimportOnly`: the Workflow
 * returns before any export step, and the reimport resolves its own resource
 * list from `resources`. Omitted otherwise so an ordinary multi-resource pull is
 * byte-for-byte the dispatch it always was.
 *
 * `userId` always rides along (issue #686 item 7): without it, every write this
 * run makes lands in edit_log with `user_id NULL`, which is byte-identical to
 * the unattended 05:30/08:00 crons (see index.ts's `scheduled()`, which creates
 * this same Workflow with no `userId` at all). That collapsed "an operator
 * clicked Pull from Door43" and "nobody was watching" into one indistinguishable
 * row. The inline (chapters-scoped) sibling path already passed its real
 * userId straight to `reimportBookFromDcs` — this closes the same gap for the
 * whole-book Workflow dispatch.
 */
export function reimportWorkflowParams(
  book: string,
  resources: readonly string[],
  staleBaseOverrideResource: ReimportResource | undefined,
  userId: number | null,
): Record<string, unknown> {
  return {
    book,
    resources,
    reimportOnly: true,
    userId,
    ...(staleBaseOverrideResource ? { allowStaleBase: true, resource: staleBaseOverrideResource } : {}),
  };
}

const ImportBody = z.object({
  book: z.string().min(1).max(8),
  resources: z.array(z.enum(["ult", "ust", "tn", "tq", "twl"])).min(1),
  // >= 0 so chapter 0 (front:intro) is a valid target. Absent/empty means
  // "whole book" — see the mode split below.
  chapters: z.array(z.number().int().min(0)).optional(),
  // Issue #639 (F2): adopt a resource the stale-base gate would refuse — master
  // presents a wholesale translationCore re-export taken from a snapshot older
  // than the state D1 last synced. Absent/false runs the gate, same as the
  // nightly.
  //
  // MUST name exactly ONE resource (enforced below, 400 otherwise). The route
  // scopes itself to one book, but `resources` is an array: without that check a
  // single `allowStaleBase: true` alongside `["ult","ust"]` force-adopts BOTH
  // wholesale stale re-exports, when the operator had almost certainly inspected
  // one. This mirrors reimportSyncGate.ts's allowIdBlocked convention exactly —
  // a boolean flag that is only honored for a run naming one book AND one
  // resource — rather than inventing a second override shape.
  allowStaleBase: z.boolean().optional(),
});

// No force flag here (deliberately out of scope for this PR) — normal
// pristine-row protections apply same as POST /api/books/:book/reimport.
//
// bookLockGuard is mounted per-route rather than on the whole /api/admin
// sub-app: this is the only admin route that WRITES book content, and the
// guard must not block the read-only status/PR/user routes. It resolves the
// book from the JSON body (Hono caches the parsed body, so the handler's own
// c.req.json() below still resolves). Gating this is not optional — the
// equivalent manual route POST /api/books/:book/reimport is already covered
// by the guard mounted on /api/books/:book/*, so leaving this one open would
// mean the same user action is frozen on one route and permitted on the
// other. Note the nightly Workflow reimport is deliberately NOT gated (see
// bookLockGuard.ts); that exemption is about the unattended cron keeping a
// frozen book matching master, not about hand-triggered pulls.
admin.post("/import", bookLockGuard, async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_body" }, 400);
  }
  const parsed = ImportBody.safeParse(body);
  if (!parsed.success) return c.json({ error: "invalid_body" }, 400);

  const book = parsed.data.book.toUpperCase();
  // Reject a non-canonical book code up front, matching POST
  // /api/books/:book/reimport (bookImport.ts). Without this the code falls
  // through to reimportBookFromDcs, which throws a plain Error("unknown book")
  // and surfaces as a generic 502 — indistinguishable to the panel from a real
  // DCS failure, when it is actually a typo the user can fix.
  if (!BOOK_NUMBERS[book]) return c.json({ error: "unknown_book", book }, 400);
  const resources = parsed.data.resources as ReimportResource[];
  const chapters = parsed.data.chapters ?? [];
  const userId = c.get("userId") ?? null;

  const staleBase = staleBaseOverrideForRequest(parsed.data.allowStaleBase, resources);
  if (staleBase.error) return c.json({ error: staleBase.error, resources }, 400);
  const staleBaseOverrideResource = staleBase.resource;

  // Two modes:
  //   - chapters present  → inline, via the same non-destructive per-chapter
  //     logic as POST /api/books/:book/reimport (bookImport.ts). Cheap enough
  //     to run in one request.
  //   - chapters absent   → whole book, via the Workflow. A single-request
  //     whole-book reimport blows Cloudflare's 10-minute step limit on a big
  //     book (documented failure on Isaiah — see
  //     bookReimport.ts:1717-1728); the Workflow chunks the same work across
  //     separate steps instead.
  if (chapters.length > 0) {
    try {
      const result = await reimportBookFromDcs(c.env, book, chapters, resources, userId, {
        source: "user",
        staleBaseOverrideResource,
      });
      return c.json({ mode: "inline", result });
    } catch (e) {
      if (e instanceof BookNotImportedError) return c.json({ error: "book_not_imported", book }, 404);
      if (e instanceof ImportInProgressError) return c.json({ error: "in_progress", book }, 409);
      const msg = e instanceof Error ? e.message : String(e);
      return c.json({ error: "reimport_failed", book, message: msg }, 502);
    }
  }

  const id = `reimport-${book}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  try {
    const instance = await c.env.EXPORT_WORKFLOW.create({
      id,
      // Issue #639 (Codex finding 2) — see reimportWorkflowParams.
      params: reimportWorkflowParams(book, resources, staleBaseOverrideResource, userId),
    });
    return c.json({ mode: "workflow", id: instance.id }, 202);
  } catch (e) {
    return c.json(
      { error: "workflow_create_failed", details: e instanceof Error ? e.message : String(e) },
      409,
    );
  }
});

// ── Quick note model ─────────────────────────────────────────────────────────

admin.get("/quick-note-model", async (c) => {
  const model = await getQuickNoteModel(c.env);
  return c.json({
    model: model.id,
    models: QUICK_NOTE_MODELS.map(({ id, label }) => ({ id, label })),
    keyConfigured: !!c.env.OPENROUTER_API_KEY,
  });
});

const QuickNoteModelBody = z.object({ model: z.string() });

admin.put("/quick-note-model", async (c) => {
  const parsed = QuickNoteModelBody.safeParse(await c.req.json().catch(() => null));
  const model = parsed.success ? findQuickNoteModel(parsed.data.model) : undefined;
  if (!model) return c.json({ error: "unknown_model" }, 400);
  await setQuickNoteModel(c.env, model.id, c.get("userId") ?? null);
  return c.json({ model: model.id });
});
