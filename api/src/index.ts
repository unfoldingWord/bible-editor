import { Hono } from "hono";
import { cors } from "hono/cors";
import { routePath } from "hono/route";
import { chapters } from "./chapters";
import { rows } from "./rows";
import { verses } from "./verses";
import { catalogs } from "./catalogs";
import { twlSuggest } from "./twlSuggest";
import { twlFilters } from "./twlFilters";
import { noteTemplates } from "./noteTemplates";
import { lexicon } from "./lexicon";
import { t4t } from "./t4t";
import { align } from "./align";
import { exports as exportsRoutes } from "./exports";
import { admin } from "./admin";
import { tnQuick } from "./tnQuick";
import { pipelines, pollAllNonTerminal } from "./pipelines";
import { pendingImports } from "./pendingImports";
import { noteReview } from "./noteReview";
import { alerts } from "./alerts";
import { alignmentAttention } from "./alignmentAttention";
import { verseMergeConflicts } from "./verseMergeConflicts";
import { comments } from "./comments";
import { pollDcsCommits } from "./dcsCommitPoll";
import { backfillDcsGaps } from "./dcsCommitBackfill";
import { dcsCommits } from "./dcsCommits";
import { books } from "./bookImport";
import { bookLockGuard } from "./bookLockGuard";
import { serveHashedAsset } from "./staticAssets";
import { EDIT_LOG_SWEEP_SQL, EDIT_LOG_RETENTION_SECONDS, raiseEditLogSweepBoundaryAlerts } from "./editLogSweep";
import { PUBLISHED_BOOKS } from "./publishedGuard";
import { runNightlyWatch } from "./nightlyRunWatch";
import { runNightlyResend } from "./nightlyResend";
import { DCS_COMMITS_SWEEP_SQL, DCS_COMMITS_SWEEP_COVERAGE_SQL, DCS_COMMITS_RETENTION_SECONDS } from "./dcsCommitsSweep";
import { attachAuth, requireAuth, requireCsrf, mintDevToken, startDcsAuth, callbackDcsAuth, authMe, authLogout, refreshToken, updateLastLocation, currentUserId, verifyToken } from "./auth";

export interface Env {
  DB: D1Database;
  BLOBS: R2Bucket;
  CHAPTER_ROOM: DurableObjectNamespace;
  EXPORT_WORKFLOW: Workflow;
  // Static SPA bundle, served for any non-/api path on production (wrangler
  // builds this binding automatically when [assets] is configured). The
  // SPA's URL hash routes itself; ASSETS just serves index.html + bundle.
  ASSETS: Fetcher;
  DCS_BASE_URL: string;
  DCS_OAUTH_AUTHORIZE_URL: string;
  DCS_OAUTH_TOKEN_URL: string;
  JWT_ISSUER: string;
  ALLOWED_ORIGINS?: string;
  DEV_AUTH_ENABLED?: string;
  DCS_CLIENT_ID?: string;
  DCS_CLIENT_SECRET?: string;
  JWT_SIGNING_KEY?: string;
  DCS_SERVICE_TOKEN?: string;
  // Admin PAT (branch-delete capable) used ONLY to recover a drifted export
  // branch whose PR has conflicted (delete + recreate off current master; the
  // service token 403s on branch-delete). Set via `wrangler secret put
  // DCS_TOKEN`. Absent → the conflict recovery is inert and the PR just gets a
  // banner alert (no behavior change). See docs/export-rebase-fix.md.
  DCS_TOKEN?: string;
  // Owner of the repos nightly exports land on. The branch is no longer
  // configurable — exports go to a per-(book,resource) branch named for the
  // book + its human contributors (see export.ts:buildExportBranch).
  // Defaults to the unfoldingWord canonical owner; override per env.
  DCS_EXPORT_OWNER?: string;
  // DCS org whose members get read-only ("viewer") access when not on the
  // editor allowlist. Defaults to "unfoldingWord" when unset.
  VIEWER_ORG?: string;
  // OpenRouter key for quick note (/api/tn-quick). Set via
  // `wrangler secret put OPENROUTER_API_KEY`. Absence disables that route.
  OPENROUTER_API_KEY?: string;
  // Override OpenRouter's base URL (tests and local stubs). Unset in prod.
  OPENROUTER_BASE_URL?: string;
  // Shared service token for the uw-bt-bot pipeline API. Set via
  // `wrangler secret put BT_API_TOKEN`. Absence disables /api/pipelines.
  BT_API_TOKEN?: string;
  // Base URL for the bp-assistant pipeline API (POST /api/pipeline/start,
  // GET /api/pipeline/:jobId). Defaults to the prod bot at uw-bt-bot.fly.dev
  // when unset.
  PIPELINE_API_BASE?: string;
  // Gates whether options.introHints (issue #819, chapter-intro hint
  // comments) is ever included in a notes-pipeline dispatch. Checked with an
  // EXACT `=== "true"` compare (see DEV_AUTH_ENABLED's use below for the same
  // pattern) — a loose truthiness check would treat an operator's
  // `INTRO_HINTS_ENABLED=false` (meant to turn the feature back OFF) as "on",
  // since "false" is still a non-empty string. Absent/anything-but-"true"
  // everywhere until bp-assistant's side is confirmed to accept the key: a
  // 2026-09-22 review of this PR found the two possibilities genuinely
  // contested (one review pass said the bot ignores an unknown options key
  // on /start; a later pass said its schema is strict and 400s the WHOLE
  // job) — with the gate off, either claim being true is harmless, since
  // nothing is ever sent. Flip to exactly "true" (e.g. via
  // `wrangler secret put INTRO_HINTS_ENABLED` or a `[vars]` entry) only
  // once that's verified against the real bot, per
  // docs/bp-assistant-intro-hints-contract.md.
  INTRO_HINTS_ENABLED?: string;
  // Gates whether options.kept (issue #1152, the notes an AI run must leave in
  // place) is sent on a notes dispatch. Exact `=== "true"` compare, same
  // reasoning as INTRO_HINTS_ENABLED. bp-assistant accepts the key since
  // release 507; the flag stays off until the live test on EZK 40 passes.
  // See docs/bp-assistant-kept-notes-contract.md.
  KEPT_NOTES_ENABLED?: string;
}

// Cron patterns must match the [env.production.triggers] crons list in
// wrangler.toml (the default env registers no crons — see the note there).
// There's no runtime way to assert they line up (wrangler doesn't expose
// triggers to the Worker), but constants in code give grep something to find
// when the schedule changes.
const EXPORT_CRON = "30 5 * * *";
const POLL_CRON = "*/5 * * * *";
// Dormant: not yet registered in wrangler.toml [env.production.triggers].
// Branch below is unreachable until the cron entry is added there.
// Scheduled for 08:00 UTC — 2 hours after EXPORT_CRON so DCS-side merge of
// our nightly snapshot has time to land before we pull master back.
const REIMPORT_CRON = "0 8 * * *";

const app = new Hono<{ Bindings: Env; Variables: { userId?: number; username?: string } }>();

// CORS — strict allowlist sourced from the ALLOWED_ORIGINS env var (comma
// separated). The previous origin echo + credentials:true combination was a
// CSRF gift: any third-party page could call /api/* on behalf of a logged-in
// user. Now an Origin must match an entry verbatim; misses get no
// Access-Control-Allow-Origin header and the browser blocks the call. The
// dev default covers Vite (5173) and wrangler (8787) on localhost.
const DEFAULT_DEV_ORIGINS = [
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:8787",
  "http://127.0.0.1:8787",
];

// Per-request timing (issue #885), mounted first so `total` covers every
// middleware below. Adds `Server-Timing: total;dur=<ms>, db;desc="n=<count>"`
// and logs one JSON line per request for `wrangler tail`. `p` is the route
// PATTERN of the handler that produced the response (e.g.
// `/api/rows/:kind/:id`), read after next() so it names the real route rather
// than this middleware's `/api/*`; patterns keep IDs out of the logs and let
// lines group. A 404, or a request a middleware short-circuits (CSRF 403,
// book-lock 423), logs that middleware's pattern, usually `/*`. `n` counts D1 statements prepared
// through c.env.DB during the request (a batch's statements are prepared
// individually, so they count too); the counting wrapper is a per-request
// copy of env, never a mutation of the shared one. Skipped for WebSocket
// upgrades: a 101 has no meaningful duration, and its response is the DO's.
app.use("/api/*", async (c, next) => {
  if (c.req.header("upgrade")?.toLowerCase() === "websocket") return next();
  const start = Date.now();
  let statements = 0;
  const db = c.env.DB;
  c.env = {
    ...c.env,
    DB: new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare") statements++;
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }),
  };
  await next();
  const ms = Date.now() - start;
  c.res.headers.append("Server-Timing", `total;dur=${ms}, db;desc="n=${statements}"`);
  console.log(JSON.stringify({ m: c.req.method, p: routePath(c), s: c.res.status, ms, db: statements }));
});

app.use("*", (c, next) => {
  const allowed = (c.env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const list = allowed.length > 0 ? allowed : DEFAULT_DEV_ORIGINS;
  return cors({
    origin: (origin) => (origin && list.includes(origin) ? origin : null),
    credentials: true,
    allowHeaders: ["Content-Type", "Authorization", "If-Match", "X-CSRF-Token"],
    exposeHeaders: ["ETag"],
  })(c, next);
});

app.use("*", attachAuth);
app.use("*", requireCsrf);

// Book-lock enforcement — refuses writes (POST/PATCH/PUT/DELETE) to a book
// that is published or explicitly locked. Mounted with `:book` path patterns
// so bookLockGuard's `c.req.param("book")` resolves for the three route
// groups that carry the book in the URL; rows.ts carries it in the query
// string instead (`?book=`), which the guard also checks. See
// bookLockGuard.ts for the full precedence/exemption rules.
app.use("/api/verses/:book/*", bookLockGuard);
app.use("/api/chapters/:book/*", bookLockGuard);
app.use("/api/books/:book/*", bookLockGuard);
app.use("/api/rows/*", bookLockGuard);

// Defense-in-depth response headers. CSP locks the SPA to its own bundle
// (no third-party scripts/styles aside from inline styles emotion/MUI need).
// frame-src allow-lists the swunrow search tool embedded in the Resources
// column's Search tab — without it, frame-src falls back to default-src 'self'
// and the iframe is blocked in prod (but not local Vite, which skips these
// headers). connect-src allow-lists git.door43.org for the same reason: the TW
// article viewer fetches raw markdown directly from Door43 (see twArticle.ts).
// Referrer-Policy keeps querystrings out of cross-origin Referer
// headers. X-Content-Type-Options stops the browser from sniffing a response
// into a different MIME than what we send. Applied to every response.
app.use("*", async (c, next) => {
  await next();
  c.res.headers.set(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' wss: ws: https://git.door43.org; frame-src 'self' https://swunrow.pythonanywhere.com",
  );
  c.res.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  c.res.headers.set("X-Content-Type-Options", "nosniff");
});

app.get("/api/health", (c) =>
  c.json({
    ok: true,
    service: "bible-editor-api",
    time: new Date().toISOString(),
  }),
);

app.route("/api/books", books);

app.get("/api/auth/dcs/start", startDcsAuth);
app.get("/api/auth/dcs/callback", callbackDcsAuth);
app.get("/api/auth/me", authMe);
app.post("/api/auth/refresh", refreshToken);
// Logout intentionally NOT gated by requireAuth — we want it to clear cookies
// even if the Access cookie is missing/expired (the Refresh cookie is what
// gets us to the session row for revocation).
app.post("/api/auth/logout", authLogout);
app.put("/api/users/me/location", requireAuth, updateLastLocation);

// Dev-only: mint a JWT against a known/created users.id. Gated by
// DEV_AUTH_ENABLED so it can't be left on in prod, AND restricted to
// localhost so a plain `wrangler deploy` (which lands on the public
// `bible-editor-api-dev` *.workers.dev worker with DEV_AUTH_ENABLED=true)
// can't be used by anyone on the internet to mint an admin token. Local
// `wrangler dev` serves on 127.0.0.1/localhost and is unaffected.
app.post("/api/auth/dev", async (c) => {
  if (c.env.DEV_AUTH_ENABLED !== "true") {
    return c.json({ error: "disabled" }, 404);
  }
  const host = new URL(c.req.url).hostname;
  if (host !== "localhost" && host !== "127.0.0.1") {
    return c.json({ error: "disabled" }, 404);
  }
  let body: { username?: string } = {};
  try {
    body = await c.req.json();
  } catch {
    /* allow empty body */
  }
  const username = (body.username ?? "").trim() || "dev";
  return mintDevToken(c, username);
});

app.route("/api/chapters", chapters);
app.route("/api/rows", rows);
app.route("/api/verses", verses);
app.route("/api/catalogs", catalogs);
app.route("/api/twl-suggestions", twlSuggest);
app.route("/api/twl-filters", twlFilters);
app.route("/api/note-templates", noteTemplates);
app.route("/api/lexicon", lexicon);
app.use("/api/t4t/*", requireAuth);
app.route("/api/t4t", t4t);
app.route("/api/align", align);
app.route("/api/exports", exportsRoutes);
app.route("/api/admin", admin);
app.route("/api/tn-quick", tnQuick);
app.route("/api/pipelines", pipelines);
app.route("/api/pending-imports", pendingImports);
app.route("/api/note-review", noteReview);
app.route("/api/alerts", alerts);
app.route("/api/alignment-attention", alignmentAttention);
app.route("/api/verse-merge-conflicts", verseMergeConflicts);
app.route("/api/comments", comments);
app.route("/api/dcs-commits", dcsCommits);

// WebSocket upgrade into the ChapterRoom DO. WS handshakes are normal HTTP
// upgrades, so they carry the Access cookie (same-origin) and attachAuth has
// already stamped userId on the context. Old bearer.<jwt> subprotocol path
// remains read here only for the cutover window — drop once all clients are
// on cookies. Forward the raw request to the DO; it echoes the subprotocol
// back so the handshake completes.
app.get("/api/ws/chapter/:book/:chapter", async (c) => {
  if (c.req.header("upgrade") !== "websocket") {
    return c.text("expected websocket", 426);
  }
  // Cookie path: attachAuth has already stamped userId for browser clients.
  // Subprotocol bearer.<jwt> fallback covers cutover-era clients that still
  // hold a localStorage token; drop once we're confident nobody does.
  let authed = currentUserId(c) !== null;
  if (!authed) {
    const protoHeader = c.req.header("sec-websocket-protocol") ?? "";
    const proto = protoHeader
      .split(",")
      .map((s) => s.trim())
      .find((s) => s.startsWith("bearer."));
    const token = proto ? proto.slice("bearer.".length) : "";
    if (token) {
      const claims = await verifyToken(token, c.env);
      if (claims) authed = true;
    }
  }
  if (!authed) return c.text("unauthorized", 401);

  const book = c.req.param("book").toUpperCase();
  const chapter = parseInt(c.req.param("chapter"), 10);
  if (!Number.isFinite(chapter)) return c.text("invalid chapter", 400);

  const id = c.env.CHAPTER_ROOM.idFromName(`${book}:${chapter}`);
  return c.env.CHAPTER_ROOM.get(id).fetch(c.req.raw);
});

// /api/* misses get the JSON 404. Anything else falls through to the static
// SPA bundle (when the [assets] binding is configured for production deploy).
// In local dev the ASSETS binding may be undefined; we still return a clean
// 404 in that case so the dev experience matches.
app.notFound((c) => {
  if (c.req.path.startsWith("/api/")) {
    return c.json({ error: "not_found", path: c.req.path }, 404);
  }
  const assets = c.env.ASSETS as Fetcher | undefined;
  if (assets) return assets.fetch(c.req.raw);
  return c.json({ error: "not_found", path: c.req.path }, 404);
});

export default {
  // /assets/* skips the Hono app (no auth/CSP middleware, same as when the
  // assets layer served it directly) so a missing chunk 404s instead of
  // getting the SPA fallback. See staticAssets.ts / issue #916.
  fetch(req: Request, env: Env, ctx: ExecutionContext) {
    if (new URL(req.url).pathname.startsWith("/assets/")) return serveHashedAsset(req, env.ASSETS);
    return app.fetch(req, env, ctx);
  },
  async scheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext) {
    // Two crons share this handler — wrangler.toml has the full list. The
    // 05:30 one kicks the nightly DCS-export Workflow; the 5-min one polls
    // every non-terminal pipeline_job so the auto-apply step lands even
    // when no translator has a tab open. Branching on controller.cron
    // keeps the work cheaply separated.
    if (controller.cron === EXPORT_CRON) {
      // Finalize trashed notes before exporting. Trash (trashed_at) is a
      // visible, restorable safety net; the nightly tick promotes it to a
      // permanent deleted_at tombstone — which is hidden from reads, excluded
      // from the export below, and skipped by the daily reimport so it can't
      // resurrect. Keep the original deletion time (deleted_at = trashed_at).
      // Audit first (reads pre-update state), then promote. A finalize failure
      // must not cancel the night's export — buildResource's `trashed_at IS
      // NULL` filter tolerates unfinalized trash, and the next tick retries.
      try {
        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, source)
             SELECT 'tn', id, book, NULL, version, version, 'delete', 'nightly_finalize'
               FROM tn_rows WHERE trashed_at IS NOT NULL AND deleted_at IS NULL`,
          ),
          env.DB.prepare(
            // Book-wide, no caller identity behind it — the nightly promotion
            // of trashed_at -> deleted_at, not an editor's own delete. Literal
            // values: no bind params needed for a constant stamp.
            `UPDATE tn_rows SET deleted_at = trashed_at, trashed_at = NULL,
                    last_change_action = 'finalize_trash', last_change_source = 'system',
                    last_change_actor = 'nightly trash finalize'
              WHERE trashed_at IS NOT NULL AND deleted_at IS NULL`,
          ),
        ]);
      } catch (e) {
        console.error("nightly trash finalize failed", e instanceof Error ? e.message : String(e));
      }
      // Auto-clean resolved pipeline jobs so failed/done runs don't pile up in
      // the AI-pipelines chip forever (the UI has a manual "mark as seen", this
      // is the safety net for runs nobody dismissed). Failed/cancelled get a
      // day's grace then clear; done keep a week of history. A failure here
      // must not cancel the export — wrap and log.
      //
      // pending_imports.job_id REFERENCES pipeline_jobs(job_id) with no
      // cascade, and a done (or staged-then-failed) job keeps its pending_imports
      // rows as the apply/audit ledger — so the parent can't be deleted while
      // children exist. Drop the children first, in the same batch (D1 runs
      // batch statements sequentially in one transaction), then the jobs.
      const failedCancelledCutoff = `state IN ('failed', 'cancelled') AND updated_at < unixepoch() - 86400`;
      const doneCutoff = `state = 'done' AND updated_at < unixepoch() - (7 * 86400)`;
      try {
        await env.DB.batch([
          env.DB.prepare(
            `DELETE FROM pending_imports
              WHERE job_id IN (SELECT job_id FROM pipeline_jobs WHERE ${failedCancelledCutoff})`,
          ),
          env.DB.prepare(
            `DELETE FROM pending_imports
              WHERE job_id IN (SELECT job_id FROM pipeline_jobs WHERE ${doneCutoff})`,
          ),
          env.DB.prepare(`DELETE FROM pipeline_jobs WHERE ${failedCancelledCutoff}`),
          env.DB.prepare(`DELETE FROM pipeline_jobs WHERE ${doneCutoff}`),
        ]);
      } catch (e) {
        console.error("nightly pipeline_jobs cleanup failed", e instanceof Error ? e.message : String(e));
      }
      // Scheduled run opts into validate-and-merge — the whole point of the
      // 05:30 UTC tick is to land the snapshot on DCS and let the validator
      // merge it. Manual /api/exports/run leaves validateAndMerge unset so
      // tests don't accidentally trigger the auto-merge.
      //
      // Deterministic per-day instance id: a double-fire of the cron (or a
      // retried scheduled event) rejects on the duplicate id instead of
      // running two overlapping nightly exports.
      const day = new Date(controller.scheduledTime).toISOString().slice(0, 10);
      try {
        await env.EXPORT_WORKFLOW.create({ id: `nightly-${day}`, params: { validateAndMerge: true } });
      } catch (e) {
        console.log("nightly export already created for", day, e instanceof Error ? e.message : String(e));
      }
      return;
    }
    if (controller.cron === POLL_CRON) {
      // Issue #1500: a nightly run that hit the per-invocation request cap
      // cannot record its own failure, so this tick (a fresh budget) reads the
      // status of every `nightly-<day>` and `resend-<day>` (#1518) run the
      // ledger shows as started in the last 7 days and not completed, and
      // records a dead one once: an alert plus a failed run_completed row (see
      // nightlyRunWatch.ts). On the :00
      // tick of each hour, from `controller.scheduledTime` for the same reason
      // as the sweeps below. It runs FIRST, in its own try/catch: the work
      // below (pipeline poll, unguarded stale-lock sweep) can throw when D1 is
      // unhealthy, which is exactly when this check matters.
      try {
        for (const res of await runNightlyWatch(env, controller.scheduledTime)) {
          if (res.action !== "none" && res.action !== "no_instance") {
            console.log(JSON.stringify({ job: "nightly_run_watch", ...res }));
          }
        }
      } catch (e) {
        console.error("nightly run watch failed", e instanceof Error ? e.message : String(e));
      }
      // Issue #1503: on the :00 ticks from 10:00 to 20:00 UTC, if today's
      // nightly run is recorded dead (by the check just above, by the run
      // itself, or as an exportSkipped run), start one export-only re-send (see nightlyResend.ts). After the watch so a death
      // it records this tick counts; its own try/catch so it runs even if the
      // watch threw.
      try {
        const res = await runNightlyResend(env, controller.scheduledTime);
        if (res.action !== "not_due") console.log(JSON.stringify({ job: "nightly_resend", ...res }));
      } catch (e) {
        console.error("nightly re-send failed", e instanceof Error ? e.message : String(e));
      }
      await pollAllNonTerminal(env);
      // Stale-lock sweep for book_import_locks. Imports take 5-60s in
      // practice; anything past 10 minutes is a Worker that died mid-import
      // (OOM, isolate eviction) and left the row behind. The next POST for
      // that book would otherwise see the dangling lock and 409 forever.
      await env.DB.prepare(
        `DELETE FROM book_import_locks WHERE started_at < unixepoch() - 600`,
      ).run();
      // Door43 master-commit ledger (issue #685). Self-rate-limited to one real
      // poll per repo per 30 minutes off its own stored state, so most ticks
      // cost one D1 read and zero Door43 fetches; a due tick costs 5-20
      // subrequests, each fetch capped at 20s so a hanging Door43 cannot eat
      // the invocation the edit_log sweep below shares. No new cron: this
      // belongs on the same "keep the DB honest even with nobody watching" tick
      // as the pipeline poll above, and a second trigger would only add a
      // schedule to keep in sync. Wrapped — the ledger is observability, and
      // Door43 being down must not fail the rest of this handler.
      try {
        await pollDcsCommits(env);
      } catch (e) {
        console.error("dcs commit poll tick failed", e instanceof Error ? e.message : String(e));
      }
      // Slow backfill of any coverage hole the poll above (or a past one)
      // recorded on dcs_repo_polls.gap_since_sha — issue #692 item 2. A few
      // extra pages per repo per tick, same wrapping as the poll itself: this
      // is ledger completeness, not a gating dependency yet, so it must never
      // fail the rest of the cron tick.
      try {
        await backfillDcsGaps(env);
      } catch (e) {
        console.error("dcs commit backfill tick failed", e instanceof Error ? e.message : String(e));
      }
      // Once-per-hour edit_log retention sweep. The policy (issue #1057):
      // translation-note (tn) history is kept forever, because it is the only
      // record of who changed each note; every other kind is deleted after
      // 180 days, since the table otherwise grows without bound (every
      // keystroke that lands a PATCH writes a row). Gated
      // on minute-of-hour so it fires ~once/hour instead of every 5 min.
      // The DELETE exempts each verse's three-way-merge ancestor (and its
      // pre-watermark AI baseline), or the merge would go permanently blind
      // on that verse the day its last pre-watermark row aged out — see
      // editLogSweep.ts for the full story (issue #537).
      //
      // Derived from `controller.scheduledTime`, NOT `Date.now()`: by the time
      // execution reaches this line the handler has already awaited
      // pollAllNonTerminal, whose per-job polling can run for many minutes on a
      // large apply (pipelines.ts notes a DAN-11-scale apply outliving its own
      // */5 tick). A wall-clock read would then land at, say, :12 and skip the
      // hour outright — and for the once-a-day alarm below, which has exactly
      // one eligible tick, skip the whole day. scheduledTime is the tick's
      // INTENDED minute, always a multiple of 5 on this cron, so `< 5` picks
      // out the :00 tick regardless of how long this invocation has been busy
      // or how late Cloudflare delivered it.
      const minuteOfHour = new Date(controller.scheduledTime).getUTCMinutes();
      if (minuteOfHour < 5) {
        // try/catch (same shape as the pipeline_jobs cleanup above): a failed
        // or D1-timed-out sweep must not fail the whole cron invocation — the
        // sweep is retention housekeeping, and the next hour retries it.
        // Timed (issue #885): the sweep's multi-branch LIKE join may take
        // seconds on prod-sized edit_log, which would stall requests after
        // each :00 UTC. `ms` is wall time around the one D1 call; `rows` is
        // how many edit_log rows it deleted.
        try {
          const start = Date.now();
          const res = await env.DB.prepare(EDIT_LOG_SWEEP_SQL)
            .bind(Math.floor(Date.now() / 1000) - EDIT_LOG_RETENTION_SECONDS, JSON.stringify([...PUBLISHED_BOOKS]))
            .run();
          console.log(JSON.stringify({ job: "edit_log_sweep", ms: Date.now() - start, rows: res.meta.changes }));
        } catch (e) {
          console.error("edit_log retention sweep failed", e instanceof Error ? e.message : String(e));
        }
        // Same slot, same reasoning, for the dcs_commits ledger (issue #692
        // item 1): it grows without bound, so a plain age-based DELETE reclaims
        // it. readLedgerMasterLineage (item 3, landed) now trusts this table
        // over a window bounded by dcs_repo_polls.coverage_since, so the
        // deletion and the coverage-floor raise that keeps that trust honest
        // (see dcsCommitsSweep.ts's header) run in one batch — never a DELETE
        // committed without its accounting UPDATE alongside it.
        try {
          const cutoff = Math.floor(Date.now() / 1000) - DCS_COMMITS_RETENTION_SECONDS;
          await env.DB.batch([
            env.DB.prepare(DCS_COMMITS_SWEEP_SQL).bind(cutoff),
            env.DB.prepare(DCS_COMMITS_SWEEP_COVERAGE_SQL).bind(cutoff),
          ]);
        } catch (e) {
          console.error("dcs_commits retention sweep failed", e instanceof Error ? e.message : String(e));
        }
      }
      // Once-per-day edit_log sweep boundary alarm (issue #573 part 1, #611).
      // Doesn't need hourly granularity — a book+resource's master-confirmed
      // watermark moves at most once a night (the 05:30 UTC export), so
      // checking more often than daily can't see anything new. Gated on a
      // specific hour (04:00 UTC, ahead of the 05:30 export so a fix landed
      // today is reflected before tonight's run) AND the same minuteOfHour<5
      // window the hourly sweep uses, so this fires in exactly one of the
      // POLL_CRON's twelve ticks per hour, once a day. Both halves of that gate
      // read `controller.scheduledTime` for the same reason the hourly sweep
      // above does: with only one eligible tick per day, a wall-clock minute
      // shifted by a slow pollAllNonTerminal would drop the day's warning
      // entirely and no later tick could stand in for it. Already best-effort
      // internally (raiseEditLogSweepBoundaryAlerts has its own try/catch —
      // this alarm gates nothing and must never fail the cron tick), but
      // wrapped again here for defense in depth, same as the sweeps above.
      if (minuteOfHour < 5 && new Date(controller.scheduledTime).getUTCHours() === 4) {
        try {
          await raiseEditLogSweepBoundaryAlerts(env, undefined, PUBLISHED_BOOKS);
        } catch (e) {
          console.error("edit_log sweep boundary alarm failed", e instanceof Error ? e.message : String(e));
        }
      }
      return;
    }
    if (controller.cron === REIMPORT_CRON) {
      // Dormant until wrangler.toml lists "0 8 * * *". Self-heal: pull fresh DCS
      // content into D1 for every imported book. Dispatched as the export
      // Workflow in reimportOnly mode — scheduled() has no WorkflowStep context,
      // and the Workflow path chunks by chapter (so a large book can't blow the
      // 10-min step limit) and SHA-skips unchanged files. See exportWorkflow.ts.
      await env.EXPORT_WORKFLOW.create({ params: { reimportOnly: true } });
      return;
    }
  },
} satisfies ExportedHandler<Env>;

export { ChapterRoom } from "./chapterRoom";
export { ExportWorkflow } from "./exportWorkflow";
