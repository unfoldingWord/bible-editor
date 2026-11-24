# CLAUDE.md

> Deployed to `https://bible-editor-api.unfoldingword.workers.dev` (Cloudflare Workers, unfoldingWord account). The default env in `api/wrangler.toml` carries dev-friendly values for `wrangler dev` and is named `bible-editor-api-dev` with **no crons**, so a plain `wrangler deploy` lands on a separate dev worker instead of overwriting prod; prod (worker name `bible-editor-api`, crons registered) lives under `[env.production.*]` and ships via `wrangler deploy --env production`. Any `--remote` D1 / `wrangler secret` / `wrangler tail` command needs `--env production` to target the deployed worker. `[env.production]` sets `account_id` (the unfoldingWord account, `5a3ffd86280d3ed086be76d955829242`) directly, so `--env production` commands resolve it without needing `CLOUDFLARE_ACCOUNT_ID` in the environment — this matters whenever the deploying OAuth token is a member of more than one Cloudflare account, which otherwise makes wrangler abort non-interactively. The default (dev) env has no `account_id` set; if a default-env `--remote` command (e.g. `wrangler d1 ... --remote` without `--env production`) hits the same ambiguity, set `CLOUDFLARE_ACCOUNT_ID` for that command explicitly rather than adding a top-level `account_id` — `bible_editor_dev`'s account membership hasn't been confirmed.

> **Dev D1 database separated.** Created `bible_editor_dev` (ID: `ceb458bf-4608-4696-a087-9026618a6cef`) as the default remote target for `wrangler d1 ... --remote`. Production ID (`7e566abf-454d-43d6-b24e-11df74f1c0ed`) is isolated to `[env.production.*]` so `wrangler deploy --env production` targets prod only. `wrangler dev` (local) remains unchanged — it uses a local SQLite file and never touches remote.

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Agent orchestration — default pattern

**The main conversing session is the orchestrator.** This is a large codebase; keep the main thread lean (target <200k tokens, never exceed 400k). Default to subagents for anything that isn't a trivial one-liner:

- **Exploration / research** — any question that takes more than 2–3 grep/read calls → `Explore` or `general-purpose` Agent.
- **Implementation** — spawn a worktree Agent for non-trivial edits so the main thread doesn't accumulate file content.
- **Parallel work** — fire independent tasks (e.g. read STATE.md + read docs/plan.md) simultaneously as multiple Agent calls in one message.
- **Verification** — delegate browser smoke-test and build runs to an Agent.
- **When NOT to subagent:** single-file edits already identified, direct answers to "what does this variable do", or trivial grep lookups you can do in one tool call.

Rule of thumb: if you'd open more than two files or run more than two bash commands to complete it, delegate it.

## Context

- Tactical 7-month replacement for gatewayEdit + tcCreate. Read [`docs/plan.md`](docs/plan.md) and [`docs/handoff.md`](docs/handoff.md) before non-trivial work. If a wave-specific handoff exists (e.g. [`docs/wave-2-handoff.md`](docs/wave-2-handoff.md)), read that first.
- We borrow a lot of code from `../tcc-ge-dcs` — look there for help/inspiration.
- We are intentionally rethinking the backend to remove DCS from the loop except for once daily.
- Volta-pinned: Node 24.15.0, npm 11.12.1. npm workspaces (`api/`, `web/`).

## Project state — read first

[`STATE.md`](STATE.md) holds what this project **is**: the gotchas, the durable lessons, and what's blocked on a human. **The agent forgets between sessions; this file does not.**

- **At the start of non-trivial work:** read `STATE.md` so you resume rather than restart. It complements the standing spec (this file + `docs/plan.md`): state says what bit us before, the spec says where we're going.
- **Before you finish:** add anything blocked under **Escalated** and any durable cross-session fact under **Lessons learned** (there, not in chat). That is the *only* reason to touch this file.
- **Never write a session log here, and never commit a `STATE.md`-only change to main.** What you just did goes in your commit message and PR description — per-branch, so it cannot conflict. A code-free commit to a shared file makes every open branch stale.
- **In-flight status → `.claude/state/<worktree-name>.md`** (git-ignored, so it is local to this checkout), deleted when its PR merges. Separate files never collide, so parallel bursts cost nothing.
- **To see what sibling sessions are doing, ask git and GitHub, not a file:** run `scripts/worktrees.ps1` (read-only) — it lists every worktree led by *what it actually contains*, joining branch + open/merged PR + `.claude/state` headline + commit state in one table. Underneath it's just `git worktree list` and `gh pr list`, which you can also run raw; those are always accurate, unlike the tracked status section this replaced (when that was removed, all seven PRs it listed as "in progress" had already merged).
- **Worktree folder names are historical and frequently wrong — never infer a worktree's purpose from its directory name.** The folder and the branch are both minted by the harness, independently and at different times, and *neither* is reliably honest: folder `signout-button-placement-2e2751` held the internal-comments feature (PR #374), while folder `d1-incomplete-load-a1ac62` was accurate and its branch `claude/dreamy-jemison-d2eb50` was the meaningless one. The folder cannot be named correctly at birth because it exists before the branch does, and renaming it later would break any running dev server, editor window, or sibling session pinned to that path. `scripts/worktrees.ps1` exists to answer "which worktree is this?" so nobody has to guess from the name.

## Before planning, and again before executing

Multiple worktrees may be active in parallel. Twice — once before writing the plan, and again immediately after the plan is approved and before any edits — run:

```sh
git fetch origin main && git log --oneline HEAD..origin/main
```

Surface any commits the worktree is behind by, plus whether they touch files this plan will modify. Don't silently base a plan on a stale tree, and don't start executing without re-checking — main may have advanced between writing the plan and the user approving it (other worktrees may have landed work during the approval window).

## Pull requests

Before creating or pushing to a PR, run:

```sh
gh pr view --json state,mergedAt 2>/dev/null
```

If the PR for the current branch was already merged, **do not push to the same branch**. Rebase onto main, create a new branch, and open a fresh PR. This happens regularly: a PR is merged, the user tests on local main, requests a tweak, and a new PR is needed for the follow-up change.

## Committing

Commit messages with a body: pass repeated `-m` flags (`git commit -m "subject" -m "body para" -m "Co-Authored-By: …"`). Do **not** use PowerShell here-string syntax (`@'…'@`) for the message — these git commands run through the **Bash** tool, where `@'…'@` is not heredoc and leaks a literal `@` into the subject line.

## Common commands

Run from repo root:

```sh
npm install
npm run dev          # parallel: wrangler (api, :8787) + vite (web, :5173 with /api proxy)
npm run typecheck    # tsc --noEmit across both workspaces
npm run build        # api typecheck + web vite build → web/dist
npm run deploy       # builds web, then `wrangler deploy` from api/ (bundles SPA as [assets])

npm run test:e2e     # Playwright concurrency suite (auto-starts dev server)
npm run test:e2e:ui  # same, with Playwright UI

# single Playwright test
npx playwright test tests/concurrency/s2-same-verse.spec.ts -g "<grep>"
```

API-only operations (from `api/`):

```sh
npx wrangler d1 migrations apply bible_editor_dev --local                   # apply migrations locally
npx wrangler d1 migrations apply bible_editor --remote --env production     # apply migrations to prod
npx wrangler d1 execute bible_editor_dev --local --file=../scripts/out/import-ZEC.sql
npm run tail                                                                 # wrangler tail (live API logs)
```

Read-only prod queries (from repo root): `node scripts/d1-select.mjs [--out scripts/out/<name>.json] "<one SELECT>"`. It refuses anything but a single SELECT / WITH…SELECT / EXPLAIN with no `;` except a trailing one, also refuses `RECURSIVE` / `randomblob` / `zeroblob` and bare keywords like `release` or `transaction` even as column names, and `--out` may only write `.json` under `scripts/out/`. Secret-named columns (`dcs_access_token`, `csrf_token`, any `*_token` / `*_secret` / `*_password`) and JWT-shaped values come back as `"[redacted]"`; an aliased column (`SELECT dcs_access_token AS t`) can slip past, so do not alias secrets. It is allowlisted in `.claude/settings.json`, so agents use it instead of raw `wrangler d1 execute --remote --env production`.

Web-only:

```sh
npm --workspace web run test    # strip-types runner: alignment, morph, replace, sourceOccurrences suites
```

Importing books / lexicon (from repo root):

```sh
node scripts/import-book.mjs ZEC      # generates scripts/out/import-ZEC.sql
node scripts/import-lexicon.mjs       # UHAL + UGL → scripts/out/import-lexicon.sql
```

Inspect worktrees with `scripts/worktrees.ps1` (read-only; `-Json` for scripting, `-NoPr` to skip the `gh` call). Fresh git worktree: run `scripts/worktree-init.ps1` from the worktree root — it runs a real (cache-fast) `npm install` so the worktree is self-contained. **Teardown: always use `scripts/worktree-cleanup.ps1` (dry-run by default; `-Remove '<path>'` to delete one). Never `rm -rf` / `Remove-Item -Recurse` a worktree by hand.** The init script no longer junctions `node_modules` from main: junctions were a Windows footgun — a recursive delete of a worktree followed the junction and wiped main's `node_modules` and (via npm's `@bible-editor` workspace links) main's `web/`+`api/` source. `worktree-cleanup.ps1` safely unlinks any leftover junctions (link only, never the target) before deleting.

`scripts/worktrees.ps1` and `scripts/worktree-cleanup.ps1` are now thin forwarders — the real implementations live once in `C:\GH\dotfiles\windows\` and take `-RepoPath`, so every repo on the machine shares one copy. Keeping per-repo copies had let them drift, and the drift hid a bug in which a *failed* `git status` was read as a clean working tree, so a worktree holding uncommitted work could classify SAFE and be deleted. Commands above are unchanged. To see every repo's worktrees at once rather than just this one, run `C:\GH\dotfiles\windows\Sweep-Worktrees.ps1` (read-only; it never deletes).

## Architecture

### Save protocol — the single reliability claim

The whole point of this project: **edits never touch DCS in the hot path.** Every keystroke flows:

1. Component updates local React state immediately.
2. Debounce → push op into IndexedDB outbox (`web/src/sync/outbox.ts`).
3. Drain worker FIFOs each op as `PATCH /api/rows/{kind}/{id}` (or `/verses/...`) with `If-Match: <expected_version>`.
4. **200** removes op, updates local version. **409** surfaces a merge prompt and re-queues. **401** triggers silent JWT refresh — outbox is never cleared on auth failure. **5xx/network** retries with backoff; durable across tab close.
5. Cron Workflow at 05:30 UTC (retimed from 06:00 — see `wrangler.toml`) renders D1 → TSV + USFM and commits to a DCS fork branch (`live-snapshot`). If that fails, edits stay safe in D1; next night catches up.

The fetch client in `web/src/sync/api.ts` is the only thing that talks to `/api/*`. Don't bypass it — its `If-Match` / 409 / 401 handling is what makes the outbox correct.

### Backend (`api/`)

- Cloudflare Workers + Hono router. Entry: `api/src/index.ts`. One Worker serves both `/api/*` and the SPA (bundled into `[assets]` via `wrangler.toml`).
- D1 SQLite stores tn/tq/twl rows, verses (`content_json` = `usfm-js` per-verse object), lexicon, edit_log audit, pipeline jobs, verse_statuses. Migrations in `api/migrations/`.
- R2 (`BLOBS`) stores USFM originals + export snapshots.
- Durable Object `ChapterRoom` (`api/src/chapterRoom.ts`) — per-`{book}/{chapter}` WS presence + change fanout. WS messages are hints; **HTTP + `If-Match` is the source of truth**.
- Workflow `ExportWorkflow` (`api/src/exportWorkflow.ts`) — nightly DCS export, one retryable step per `book × resource`. Triggered by the 06:00 cron in `scheduled()`. Two invariants, both added after a stale-D1 export silently reverted gatewayEdit work on master: (a) **stale or partial D1 must never overwrite master** — the pre-export DCS→D1 sync is batched to stay under Cloudflare's ~1000-subrequest cap (late-alphabet books used to die mid-sync), export has a freshness gate, and a shrink-guard rejects any render that would delete rows; (b) truncated DCS fetches are rejected rather than treated as authoritative. Reimport batches its upserts for the same subrequest-budget reason.
- Second cron `*/5 * * * *` polls non-terminal pipeline_jobs (AI auto-apply needs to fire even when no translator has a tab open). The `scheduled()` handler branches on `controller.cron`.
- Auth (`api/src/auth.ts`): DCS OAuth → our own JWT (TTL decoupled from DCS access token). Dev mode mints via `POST /api/auth/dev` (gated by `DEV_AUTH_ENABLED`); `web/src/App.tsx` silently mints on first load in `import.meta.env.DEV`.
- AI pipeline proxy: `/api/tn-quick` and `/api/pipelines/*` forward to `uw-bt-bot.fly.dev` (override via `TN_QUICK_URL` / `PIPELINE_API_BASE`). Absence of `BT_API_TOKEN` disables those routes.

### Frontend (`web/`)

- React 18 + Vite + MUI v6 + emotion. Vite dev server proxies `/api/*` → `127.0.0.1:8787` (Wrangler).
- Single `Shell` (3-column: Timeline rail · Scripture column · Resource column) with three scripture modes — **rows** (stacked active-verse card), **columns** (parallel doc), **book** (lazy-loaded whole book via IntersectionObserver). Alignment is a separate panel/dialog wrapping a custom HTML5 DnD aligner (NOT `enhanced-word-aligner-rcl`; see `docs/plan.md` for the Vite/Rollup bundler reason); a side-by-side ULT/UST variant lives in `SideBySideAligner.tsx`.
- Hooks: `useChapter` (rows + verses + statuses), `useBook` (summary for nav), `useLexicon` (UHAL + UGL by Strong's), `useCatalogs` (ta / tw type-ahead lists), `useAiDrafts`.
- Routing is hash-based: `#/{book}/{chapter}/{verse}` (see `parseHash` in `App.tsx`). `useBook` is hoisted in `App.tsx` so its chapter cache survives chapter navigation.
- USFM ↔ JSON via `usfm-js`. Word alignment data is part of the per-verse JSON tree; `\zaln-s`/`\zaln-e` round-trip losslessly. `web/src/lib/alignment.ts` and `web/src/lib/replace.ts` handle smart text edits that preserve alignments when word counts line up.
- Hebrew Unicode: UHB stores combining marks in legacy "consonant-dagesh-vowel" order; milestones from ZEC/LAM come out NFC. Every Hebrew↔Hebrew compare must go through `nfc()` from `web/src/lib/hebrew.ts` (see `docs/handoff.md` for measured impact).

### Edit engine (`web/src/lib/replace.ts`) — the alignment-preservation claim

Every inline text edit and find/replace flows through `smartEditVerse` / `smartReplaceVerse`. **The invariant: an edit must never unalign words it didn't touch.** The failure mode is whole-verse flattening — the naive rewrite collapses the verse to one text node, destroying every `\w` and every `\zaln-s` milestone, so the aligner ends up with neither targets to drag nor alignment to reuse. The module avoids this in two tiers: (1) *preserve* — when the change spans full words with matching word counts, rewrite each affected `\w` leaf in place, leaving surrounding/containing milestones untouched; (2) *localized rewrite* — drop only the top-level nodes overlapping the change range, splitting partially-affected milestones into before/after halves so survivors keep their source alignment. Pure insertions and pure deletions flow through the localized path too.

This surface is brittle and has been the source of repeated prod alignment loss. **Every edit-path bug gets a regression case added to `web/src/lib/replace.test.mjs`** (run via `npm --workspace web run test`) — the suite is the real safety net, not types. usfm-js quirks compound here: opening quotes/braces get parked on a marker node's `text` (markers can carry text), and combining-mark order differs between UHB and NFC milestones (compare via `nfc()`).

### Note save semantics

Notes save on deactivation/unmount, not on blur. This is intentional. Don't suggest changing it.

### Concurrency tests (`tests/concurrency/`)

One Playwright worker, no test-level parallelism — every test shares the seeded ZEC fixture and races multiple `browserContext`s *inside* one test (the parallelism is per-test, not across tests). Running tests in parallel would cross the streams.

The `webServer` polls `/api/health` through Vite's proxy so it waits for **both** Vite and Wrangler to be up before tests start.

### Browser-driven verification

When wrapping up changes that touch frontend behavior — UI, auth flow, save path, history, anything that's only really verified by clicking through the app — drive Chrome yourself via the **Claude-in-Chrome MCP**. Don't hand the smoke test back to the user. `typecheck` and `npm run build` catch types and bundling; they don't catch "the button does nothing." The old handoff doc claim that "vite needs the user" is wrong — `npm run dev` runs cleanly with `Bash run_in_background`.

Run order:
1. `Bash run_in_background: npm run dev` from the **main checkout** (vite watches main's files; either edit main's working tree directly, or pull the branch into main first — e.g. `git -C <main> merge --ff-only origin/<branch>`).
   - **From a worktree instead** (when main's ports are held by a peer, or you'd rather not touch main): the worktree path is fully supported — `scripts/worktree-init.ps1`, then either (a) `npm run build` + `wrangler dev --port <free> --ip 127.0.0.1 --assets "<abs worktree>/web/dist"` from `api/` (one server, SPA+API), or (b) vite from the worktree (it proxies `/api` → a Worker already running on `:8787`, whose seeded D1 is real even if it serves a stub SPA). Never kill a shared server/browser — pin a free port. **Full runbooks: Claude's session-memory notes `reference-worktree-dev-verification` and `reference-preview-mcp-fallback`** (the latter covers the Claude Preview MCP fallback when the chrome-devtools browser is already held).
2. `curl -s -o /dev/null -w "%{http_code}\n" http://localhost:5173/` to confirm both servers are up.
3. `mcp__Claude_in_Chrome__list_connected_browsers` → `select_browser` → `tabs_context_mcp({createIfEmpty: true})` → `navigate` to `http://localhost:5173`.
4. Use `browser_batch` for sequences (click → type → click → screenshot). Reach for `read_console_messages` and `read_network_requests` (URL-filter to `/api/`) on failures. `javascript_tool` is the escape hatch for poking at `localStorage` / `indexedDB` outbox state directly.
5. Stale localStorage state from earlier sessions is a recurring trap — when in doubt, `localStorage.removeItem('bible-editor.auth.token'); location.reload();` to force a fresh sign-in.

### Deploy

Single command from repo root: `npm run deploy` builds `web/dist` then runs `wrangler deploy --env production` from `api/`. The Worker serves both `/api/*` and the SPA. See [`docs/deploy.md`](docs/deploy.md) for first-time provisioning (D1 create, R2 bucket, secrets `JWT_SIGNING_KEY` / `DCS_CLIENT_ID` / `DCS_CLIENT_SECRET` / `DCS_SERVICE_TOKEN` / `BT_API_TOKEN`).

Prod-only vars (`ALLOWED_ORIGINS`, `DEV_AUTH_ENABLED=false`) live in `[env.production.vars]` so the default env stays dev-friendly. Don't put prod values at the top level — that broke local dev once already.
