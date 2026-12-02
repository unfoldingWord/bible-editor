// Shared DCS-source helpers. The first-time book import (bookImport.ts) and
// the per-chapter re-import (bookReimport.ts) both read the same set of raw
// USFM / TSV files from git.door43.org — keep the URL shape and book-prefix
// table in one place so they can't drift.

import type { Env } from "./index";
import {
  classifyMasterCommit,
  completeParentList,
  LINEAGE_REFINE_MAX_HUMAN_COMMITS,
  mergeRefEvidence,
  parseDiffHunksForPath,
  refsDifferingFromEveryParent,
  refsTouchedInTsv,
  refsTouchedInUsfm,
  type HumanRefEvidence,
  type MasterCommit,
} from "./masterLineage.ts";

// Standard unfoldingWord book number prefixes for USFM filenames. Mirror of
// the BOOK_NUMBERS map in scripts/import-book.mjs and api/src/export.ts.
export const BOOK_NUMBERS: Record<string, string> = {
  GEN: "01", EXO: "02", LEV: "03", NUM: "04", DEU: "05", JOS: "06", JDG: "07",
  RUT: "08", "1SA": "09", "2SA": "10", "1KI": "11", "2KI": "12", "1CH": "13",
  "2CH": "14", EZR: "15", NEH: "16", EST: "17", JOB: "18", PSA: "19",
  PRO: "20", ECC: "21", SNG: "22", ISA: "23", JER: "24", LAM: "25",
  EZK: "26", DAN: "27", HOS: "28", JOL: "29", AMO: "30", OBA: "31",
  JON: "32", MIC: "33", NAM: "34", HAB: "35", ZEP: "36", HAG: "37",
  ZEC: "38", MAL: "39",
  MAT: "41", MRK: "42", LUK: "43", JHN: "44", ACT: "45",
  ROM: "46", "1CO": "47", "2CO": "48", GAL: "49", EPH: "50",
  PHP: "51", COL: "52", "1TH": "53", "2TH": "54", "1TI": "55",
  "2TI": "56", TIT: "57", PHM: "58", HEB: "59", JAS: "60",
  "1PE": "61", "2PE": "62", "1JN": "63", "2JN": "64", "3JN": "65",
  JUD: "66", REV: "67",
};

export const NT_BOOKS = new Set([
  "MAT", "MRK", "LUK", "JHN", "ACT", "ROM", "1CO", "2CO", "GAL", "EPH",
  "PHP", "COL", "1TH", "2TH", "1TI", "2TI", "TIT", "PHM", "HEB", "JAS",
  "1PE", "2PE", "1JN", "2JN", "3JN", "JUD", "REV",
]);

export interface DcsUrlSet {
  ult: string;
  ust: string;
  orig: string;        // hbo_uhb for OT, el-x-koine_ugnt for NT
  origVersion: "UHB" | "UGNT";
  tn: string;
  tq: string;
  twl: string;
}

// Build the set of DCS raw-content URLs for a given book. `book` is the
// uppercase 3-char canonical id (e.g. "ZEC", "1CO"). Returns null if the
// book id isn't in BOOK_NUMBERS (unknown book).
export function dcsUrls(env: Env, book: string): DcsUrlSet | null {
  const num = BOOK_NUMBERS[book];
  if (!num) return null;
  const base = (env.DCS_BASE_URL ?? "https://git.door43.org").replace(/\/$/, "");
  const usfmName = `${num}-${book}.usfm`;
  const isNt = NT_BOOKS.has(book);
  const origRepo = isNt ? "el-x-koine_ugnt" : "hbo_uhb";
  return {
    ult: `${base}/unfoldingWord/en_ult/raw/branch/master/${usfmName}`,
    ust: `${base}/unfoldingWord/en_ust/raw/branch/master/${usfmName}`,
    orig: `${base}/unfoldingWord/${origRepo}/raw/branch/master/${usfmName}`,
    origVersion: isNt ? "UGNT" : "UHB",
    tn: `${base}/unfoldingWord/en_tn/raw/branch/master/tn_${book}.tsv`,
    tq: `${base}/unfoldingWord/en_tq/raw/branch/master/tq_${book}.tsv`,
    twl: `${base}/unfoldingWord/en_twl/raw/branch/master/twl_${book}.tsv`,
  };
}

// Best-effort text fetch. 404 / network failure → null, so callers can warn
// and continue when a single file is missing (matches the "incomplete sample
// dir" behaviour of scripts/import-book.mjs).
//
// Completeness-checked: a SHORT body (fewer bytes than the declared
// Content-Length) is a truncated fetch and is rejected, not silently accepted.
// This is the root-cause guard for the twl_PSA data-loss incident — a partial
// ~350KB read of a ~547KB file loaded 4880 of 7776 rows into D1, the watermark
// certified it "in sync", and the nightly export then shipped the partial over
// master (deleting 2,896 rows). Accepting half a file as if it were whole is
// never the right answer, so we treat it as a fetch failure: the bootstrap
// throws + retries, the reimport skips (and never stamps a false watermark).
// One retry, since the truncation is transient (not a deterministic size cap —
// larger files like tn_PSA / ISA tn fetch fine).
//
// We reject only SHORT bodies, never LONGER-than-declared ones: transparent
// gzip makes the decoded length exceed the (compressed) Content-Length, which
// is not a truncation.
//
// BLIND SPOT (the HAB tn incident, 2026-06-23/24): this declared-length check
// is BYPASSED when the response carries no Content-Length at all — HAB's raw
// endpoint apparently omits it, so a partial body slipped through twice, the
// reimport stamped the master commit SHA onto it, and the nightly prune then
// soft-deleted 559 pristine rows (twl_PSA pattern, recurring). Transport here
// cannot verify completeness without a declared length, so we at least SURFACE
// the condition (warn) — the real backstop is the reimport's row-count gate
// (tsvFetchLooksTruncated in bookReimport.ts), which rejects a body that parses
// to drastically fewer rows than the book already holds in D1. The EXPORT
// shrink guard cannot use that same D1-row-count trick (it's comparing D1
// against master, so a D1 that is itself partial from a correlated
// truncation hides rather than exposes the shrink — issue #494), so its two
// master fetches go through fetchDcsMasterText below instead of this
// function: that helper closes the same blind spot with an independent
// check (the Gitea contents API's own recorded file size) rather than
// relying on Content-Length at all.
export async function fetchText(url: string): Promise<string | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(url);
      if (!r.ok) return null;
      const buf = await r.arrayBuffer();
      const cl = r.headers.get("content-length");
      const expected = cl == null ? null : Number(cl);
      if (expected != null && Number.isFinite(expected) && buf.byteLength < expected) {
        console.error("fetchText: short read (truncated fetch); retrying", {
          url,
          expectedBytes: expected,
          gotBytes: buf.byteLength,
          attempt,
        });
        continue;
      }
      if (expected == null) {
        // No declared length → completeness unverifiable at this layer. Log so
        // the condition that hid the HAB truncation is visible; downstream
        // callers must apply their own sanity check (see tsvFetchLooksTruncated).
        console.warn("fetchText: response has no content-length; completeness unverified", {
          url,
          gotBytes: buf.byteLength,
        });
      }
      return new TextDecoder("utf-8").decode(buf);
    } catch {
      // network error → retry once, then null
    }
  }
  return null;
}

// First line of a text file at `url`, or null on any failure.
//
// Deliberately NOT fetchText: this exists for the stale-base gate (issue #639,
// staleBaseGate.ts), which needs one USFM `\id` header out of a file that can
// be several megabytes, on a path the nightly's subrequest and CPU budget
// already calls tight.
//
// RANGE IS HONOURED — measured, not assumed. `curl -D -` against
// git.door43.org's api/v1 raw endpoint with `Range: bytes=0-99` on
// `en_ult/14-2CH.usfm` (2026-08-27) returns:
//     HTTP/1.1 206 Partial Content
//     Content-Length: 100
//     Content-Range: bytes 0-99/3302171
// So this reads ~2 KB of a 3.3 MB file. Correctness does not depend on that:
// if a proxy or a future Gitea ignores Range, the full body arrives and the
// first line is still exactly right — just at the cost of transferring and
// decoding the whole file for one header line.
//
// It also deliberately skips fetchText's Content-Length short-read check —
// under a satisfied Range request the body is SUPPOSED to be shorter than the
// full file, so that check would reject every successful ranged read. The
// completeness question fetchText exists to answer does not apply here: a
// truncated read of a header line either yields a parseable `\id` line or
// yields nothing, and "nothing" resolves to the gate's fail-open branch.
//
// ONE RETRY, matching fetchText. The gate's failure direction on a null is
// "adopt", i.e. the pre-#639 behavior — which is safe, but it is also the
// direction that lets a stale-base replacement through. A single transient
// hiccup on one of Door43's responses should therefore not be enough to switch
// the gate off for the night; two in a row is a real outage and adopting is the
// right answer then.
export async function fetchFirstLine(url: string): Promise<string | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(url, { headers: { Range: "bytes=0-2047" } });
      // `Response.ok` is already true for 206, so 200 (Range ignored) and 206
      // (Range honoured) both pass here — no separate status check needed.
      if (!r.ok) {
        // A 4xx is an answer ("this revision/path is not there"), not a blip —
        // retrying it just burns a subrequest. Only retry 5xx / network faults.
        if (r.status < 500) return null;
        continue;
      }
      const text = await r.text();
      const nl = text.indexOf("\n");
      return (nl === -1 ? text : text.slice(0, nl)).replace(/\r$/, "");
    } catch {
      // network error → retry once, then null
    }
  }
  return null;
}

// ── Per-resource repo/path + git-SHA helpers (incremental self-heal reimport) ──
// The reimport reads the canonical unfoldingWord source on master — the same
// org dcsUrls() hardcodes. The SHA check below MUST agree with the raw fetch on
// owner/repo/path/ref, so both derive from this one mapping.
export const DCS_OWNER = "unfoldingWord";

export type ReimportResource = "ult" | "ust" | "tn" | "tq" | "twl";

// {repo, in-repo path} for a (book, resource). Mirror of dcsUrls()'s shape; null
// for an unknown book. Keep in sync with dcsUrls — the path formulas are
// identical (USFM `${num}-${BOOK}.usfm`, TSV `${res}_${BOOK}.tsv`).
export function dcsResourceFile(
  book: string,
  resource: ReimportResource,
): { repo: string; path: string } | null {
  const num = BOOK_NUMBERS[book];
  if (!num) return null;
  switch (resource) {
    case "ult": return { repo: "en_ult", path: `${num}-${book}.usfm` };
    case "ust": return { repo: "en_ust", path: `${num}-${book}.usfm` };
    case "tn":  return { repo: "en_tn",  path: `tn_${book}.tsv` };
    case "tq":  return { repo: "en_tq",  path: `tq_${book}.tsv` };
    case "twl": return { repo: "en_twl", path: `twl_${book}.tsv` };
  }
}

// Every resource the reimport/export path handles. Exported so a caller that
// needs "all of them" iterates this instead of writing its own literal list.
export const REIMPORT_RESOURCES: readonly ReimportResource[] = ["ult", "ust", "tn", "tq", "twl"];

// The repos our exports target, DERIVED from dcsResourceFile above rather than
// listed again (issue #685). A second hardcoded copy is exactly how the repo
// set would silently drift the day a resource is added or renamed; the sentinel
// book only picks a row out of BOOK_NUMBERS — the repo name in each row does
// not depend on which book you ask for.
export const TRACKED_DCS_REPOS: readonly string[] = Array.from(
  new Set(REIMPORT_RESOURCES.map((r) => dcsResourceFile("GEN", r)!.repo)),
);

// Raw content URL for a repo/path. With no `ref`, resolves to git.door43.org's
// web raw-branch route (unauthenticated) — "master's current tip" — which is
// what dcsUrls() and the plain best-effort fetchText() import paths want: they
// don't claim to have read any particular revision, just "whatever master
// currently holds".
//
// When `ref` IS supplied, route through the api/v1 raw endpoint instead:
// unlike the web raw/branch route (which only ever understands the literal
// branch name "master" and ignores anything else you hand it), Gitea's API
// raw endpoint accepts an arbitrary git ref via `?ref=` — a branch, a tag, or
// a commit SHA. This is what makes it possible to pin a raw fetch to the EXACT
// same immutable revision a caller already resolved a size for via
// dcsFileSize(..., ref) — see fetchDcsMasterTextVerified, which is the reason
// this parameter exists (round 4 codex review of PR #501 / issue #485: the
// size check and the raw fetch were hitting two different endpoints — one
// ref-aware, one hardcoded to "branch/master" and silently ignoring whatever
// ref the caller thought it was pinning — so a master push landing between
// the two calls could make a truncated NEWER-revision body still satisfy the
// OLDER revision's size).
export function dcsRawUrl(env: Env, repo: string, path: string, ref?: string): string {
  const base = (env.DCS_BASE_URL ?? "https://git.door43.org").replace(/\/$/, "");
  if (ref) {
    return (
      `${base}/api/v1/repos/${DCS_OWNER}/${encodeURIComponent(repo)}/raw/${encodeURIComponent(path)}` +
      `?ref=${encodeURIComponent(ref)}`
    );
  }
  return `${base}/${DCS_OWNER}/${repo}/raw/branch/master/${path}`;
}

// Latest commit SHA on master that touched `path` in `repo`, or null on
// 404 / empty history / network error. Used as the change-detection watermark
// for the incremental reimport (skip a (book,resource) whose file SHA matches
// what we last synced). Sends the service token when present so private repos
// and rate limits are handled the same way the export path is.
export async function fileCommitSha(env: Env, repo: string, path: string): Promise<string | null> {
  return (await fileHeadCommit(env, repo, path))?.sha ?? null;
}

// Same call as fileCommitSha, but also carries the head commit's message and
// author identity — enough for masterLineage.ts's classifyMasterCommit — so a
// caller that needs to know WHOSE commit master's head is (checkMasterFreshness,
// issue #748: is master's move our own just-merged export, not a foreign
// edit?) doesn't need a second request just to read what this endpoint already
// returned. fileCommitSha keeps its sha-only contract for its other callers.
export async function fileHeadCommit(
  env: Env,
  repo: string,
  path: string,
): Promise<{ sha: string; message: string | null; authorEmail: string | null } | null> {
  const base = (env.DCS_BASE_URL ?? "https://git.door43.org").replace(/\/$/, "");
  const url =
    `${base}/api/v1/repos/${DCS_OWNER}/${encodeURIComponent(repo)}` +
    `/commits?sha=master&path=${encodeURIComponent(path)}&limit=1&stat=false&verification=false&files=false`;
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (env.DCS_SERVICE_TOKEN) headers.Authorization = `token ${env.DCS_SERVICE_TOKEN}`;
    const r = await fetch(url, { headers });
    if (!r.ok) return null;
    const commits = (await r.json()) as Array<Record<string, unknown>>;
    const raw = commits[0];
    const sha = typeof raw?.sha === "string" ? raw.sha : null;
    if (!sha) return null;
    const commit = (raw?.commit ?? {}) as Record<string, unknown>;
    const author = (commit.author ?? {}) as Record<string, unknown>;
    return {
      sha,
      message: typeof commit.message === "string" ? commit.message : null,
      authorEmail: typeof author.email === "string" ? author.email : null,
    };
  } catch {
    return null;
  }
}

// Latest commit SHA on a repo's master branch, regardless of which file it
// touched. The dcs_commits ledger is repo-scoped, so a file-head probe cannot
// establish that its high-water mark is current when another file changed last.
// Callers use null as an explicit fail-closed result.
export async function repoHeadCommitSha(
  env: Env,
  repo: string,
  opts: { timeoutMs?: number } = {},
): Promise<string | null> {
  const base = (env.DCS_BASE_URL ?? "https://git.door43.org").replace(/\/$/, "");
  const url =
    `${base}/api/v1/repos/${DCS_OWNER}/${encodeURIComponent(repo)}` +
    `/commits?sha=master&limit=1&stat=false&verification=false&files=false`;
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (env.DCS_SERVICE_TOKEN) headers.Authorization = `token ${env.DCS_SERVICE_TOKEN}`;
    const r = await fetch(url, {
      headers,
      ...(opts.timeoutMs ? { signal: AbortSignal.timeout(opts.timeoutMs) } : {}),
    });
    if (!r.ok) return null;
    const commits = (await r.json()) as Array<Record<string, unknown>>;
    return typeof commits[0]?.sha === "string" ? commits[0].sha : null;
  } catch {
    return null;
  }
}

// ── Master commit lineage (issue #540 item 1) ───────────────────────────────
//
// fileCommitSha above asks the same endpoint for the newest sha and throws the
// rest away — `limit=1`, and a response type that keeps only `{ sha }`. That is
// all change DETECTION needs. Attribution needs the range: every commit that
// touched this file on master since the one we last synced, with enough of each
// to say who wrote it. See masterLineage.ts for the classification and for the
// production message/author shapes it was verified against.
//
// WHICH BOUNDARY, AND WHY IT IS NOT `source_sha`. The caller's real question is
// "what happened to master since the ancestor the merge attributes against",
// and that ancestor is `master_confirmed_at` — the moment master was POSITIVELY
// measured to hold one of our renders. `source_sha` is a different point:
// recordResourceSync advances it at the end of any successful reimport, while
// master_confirmed_at moves only on that positive measurement, so source_sha is
// routinely NEWER. Walking back only to source_sha therefore skips any commit
// between the two — including a human one, which is the single answer that
// unblocks an overwrite. So `sinceTime` (a unix-seconds watermark) is the bound
// the sync passes, and `sinceSha` is kept for callers that genuinely mean "since
// this exact commit". The asymmetry to hold on to: walking too FAR back is
// harmless (an extra commit can only add a protective `human`), stopping too
// early is the failure.
//
// PAGING, AND WHAT THE SERVER ACTUALLY DOES. Gitea has no "since this sha" or
// "since this date" filter on this endpoint, so the range is walked newest-first
// until the boundary appears. Measured against git.door43.org on 2026-08-19,
// because the obvious implementation is wrong in a way no unit test can see:
//
//   - **`limit` is IGNORED.** `?limit=2` on a 15-commit file returns all 15;
//     `?limit=100` on a 143-commit file returns 50. The page size is fixed at 50
//     server-side. (fileCommitSha above passes `limit=1` and has never noticed,
//     because it reads `commits[0]` and would be right either way.)
//   - **`page` works**, and the response carries real pagination headers:
//     `X-PageCount`, `X-Total`, `X-HasMore`.
//
// So "did I reach the end of history" must come from those headers, NOT from
// `batch.length < requestedPageSize` — that inference reads a number the server
// ignored. With a requested size above 50 it would call page 1 the end of
// history every time, and a `sinceSha` sitting on page 2 would be reported as
// not-in-history forever. The headers are the only honest signal.
//
// `pageLimit` remains, as a subrequest budget rather than a correctness
// mechanism: at most that many fetches per (book, resource), and only on a run
// where master's sha actually moved — the same condition that already gates the
// file fetch. The nightly path is chunked and its budget is documented as tight
// (see reconstructTsvBases), so the default stays small deliberately. At 50
// commits a page, the default walks 250.
//
// EVERY FAILURE IS `incomplete`, NEVER AN EMPTY RANGE. A network error, a
// non-OK response, an unparseable body, a missing `sinceSha`, or hitting the
// page cap all return `incomplete: true` — because "we found no human commit"
// and "we could not look" must not collapse into the same value. Downstream,
// masterMayHoldHumanEdit treats incomplete exactly like a human commit, so the
// failure mode of this whole feature is "behaves like today", never "overwrites
// a maintainer's edit because a fetch timed out".
export interface MasterCommitPage {
  commits: MasterCommit[];
  incomplete: boolean;
  incompleteReason: string;
}

// TWO OPTIONAL WIDENINGS, both added for the dcs_commits ledger (issue #685)
// and both inert for every pre-existing caller:
//
//   * `path === null` drops the `&path=` filter and walks the REPO's master
//     history instead of one file's. The ledger's question is "what happened on
//     Door43", which is not scoped to a book we happen to have imported. Note
//     that repo-scoped history contains Gitea merge commits that path-scoped
//     history mostly hides — a real difference in what the classifier sees, not
//     just more rows.
//   * `opts.files` flips the endpoint's own `files` flag on, populating
//     MasterCommit.files. MEASURED on git.door43.org 2026-09-01: page 1 of
//     en_ult/en_tn with `files=true` is 102,595 bytes against 100,445 with
//     `files=false` (~2%), for ZERO extra subrequests — so this is the cheap
//     route to a per-commit file list, and the per-commit fetch fanout the
//     issue warned about is not needed. Default stays false so the nightly
//     path's payload does not grow.
// Every parent of ONE commit (`GET /repos/{owner}/{repo}/git/commits/{sha}`;
// measured 2026-11-13: en_ust 1088141193 → [c20a06c5…, 3aea90c6…], en_twl
// 12f3911ded → [45714ba1…]). Issue #1349 uses it for a commit that changed no
// file we track, so no path-scoped listing shows its parents. Null on any
// failure, a timeout, or a body without a `parents` array of shas: every caller
// reads null as "unknown", never as "no parents".
export async function fetchCommitParents(
  env: Env,
  repo: string,
  sha: string,
  opts: { timeoutMs?: number } = {},
): Promise<string[] | null> {
  const base = (env.DCS_BASE_URL ?? "https://git.door43.org").replace(/\/$/, "");
  const headers: Record<string, string> = { Accept: "application/json" };
  if (env.DCS_SERVICE_TOKEN) headers.Authorization = `token ${env.DCS_SERVICE_TOKEN}`;
  const url =
    `${base}/api/v1/repos/${DCS_OWNER}/${encodeURIComponent(repo)}` +
    `/git/commits/${encodeURIComponent(sha)}?stat=false&verification=false&files=false`;
  try {
    const r = await fetch(url, {
      headers,
      ...(opts.timeoutMs ? { signal: AbortSignal.timeout(opts.timeoutMs) } : {}),
    });
    if (!r.ok) return null;
    const body = (await r.json()) as Record<string, unknown>;
    if (!Array.isArray(body.parents)) return null;
    const parents: string[] = [];
    for (const p of body.parents as unknown[]) {
      const s = p != null && typeof p === "object" ? (p as Record<string, unknown>).sha : null;
      if (typeof s !== "string" || s === "") return null;
      parents.push(s);
    }
    return parents;
  } catch {
    return null;
  }
}

// The git blob sha of ONE file as of a given commit, from the commit's root tree
// (`GET /repos/{owner}/{repo}/git/trees/{commit sha}` — Gitea resolves a commit
// sha to its tree; measured 2026-09-02 on en_tq 744f2ee8: 73 entries, `truncated:
// false`, tq_JER.tsv → f8bacfca…). One subrequest, no file content transferred —
// a `contents` read would ship the whole file base64'd to learn a 40-char hash.
// Our resource files all sit at the repo root, so a single non-recursive tree
// answers; anything else (nested path, truncated tree, HTTP failure, bad body)
// returns null, which every caller treats as "not measured", never as a match.
export async function fileBlobShaAtCommit(
  env: Env,
  repo: string,
  path: string,
  commitSha: string,
  opts: { timeoutMs?: number } = {},
): Promise<string | null> {
  if (path.includes("/")) return null;
  const base = (env.DCS_BASE_URL ?? "https://git.door43.org").replace(/\/$/, "");
  const headers: Record<string, string> = { Accept: "application/json" };
  if (env.DCS_SERVICE_TOKEN) headers.Authorization = `token ${env.DCS_SERVICE_TOKEN}`;
  const url =
    `${base}/api/v1/repos/${DCS_OWNER}/${encodeURIComponent(repo)}` +
    `/git/trees/${encodeURIComponent(commitSha)}?per_page=1000`;
  try {
    const r = await fetch(url, {
      headers,
      ...(opts.timeoutMs ? { signal: AbortSignal.timeout(opts.timeoutMs) } : {}),
    });
    if (!r.ok) return null;
    const body = (await r.json()) as Record<string, unknown>;
    if (body.truncated === true || !Array.isArray(body.tree)) return null;
    for (const raw of body.tree as Array<Record<string, unknown>>) {
      if (raw.path === path && raw.type === "blob" && typeof raw.sha === "string") return raw.sha;
    }
    return null;
  } catch {
    return null;
  }
}

export async function listMasterCommitsSince(
  env: Env,
  repo: string,
  path: string | null,
  sinceSha: string | null,
  opts: { pageLimit?: number; sinceTime?: number | null; files?: boolean; timeoutMs?: number; fromSha?: string; startPage?: number } = {},
): Promise<MasterCommitPage> {
  const pageLimit = opts.pageLimit ?? 5;
  // #1506 item 3: resume an unbounded listing (sinceTime 0) at a later page,
  // so reading one more page costs one fetch. Only meaningful from a fixed
  // `fromSha`, whose history cannot shift between reads.
  const startPage = opts.startPage ?? 1;
  // The watermark bound, in unix seconds. When present it REPLACES the sha as
  // the boundary (see "WHICH BOUNDARY" above): a sha bound can sit newer than the
  // ancestor and cut the range short, and the range is what has to be right.
  const sinceTime = opts.sinceTime ?? null;
  // No boundary at all means no lower bound to walk to. Returning the newest N
  // commits would silently answer a different question than the caller asked.
  if (!sinceSha && sinceTime == null) {
    return { commits: [], incomplete: true, incompleteReason: "no_source_sha" };
  }

  const base = (env.DCS_BASE_URL ?? "https://git.door43.org").replace(/\/$/, "");
  const headers: Record<string, string> = { Accept: "application/json" };
  if (env.DCS_SERVICE_TOKEN) headers.Authorization = `token ${env.DCS_SERVICE_TOKEN}`;

  // `sha=` ordinarily names the branch to walk from master's live tip. Gitea's
  // commits-list endpoint accepts any commit sha there too, listing that
  // commit and its ancestors — which is what lets a caller resume a backward
  // walk from a HISTORICAL point instead of always starting over at the tip
  // (issue #692 item 2's gap backfill: `fromSha` is the near edge of a
  // recorded hole, `sinceSha` its far edge).
  const walkFrom = opts.fromSha ?? "master";

  const out: MasterCommit[] = [];
  for (let page = startPage; page < startPage + pageLimit; page++) {
    const url =
      `${base}/api/v1/repos/${DCS_OWNER}/${encodeURIComponent(repo)}` +
      `/commits?sha=${encodeURIComponent(walkFrom)}` +
      (path ? `&path=${encodeURIComponent(path)}` : "") +
      `&page=${page}&stat=false&verification=false&files=${opts.files === true ? "true" : "false"}`;
    let batch: Array<Record<string, unknown>>;
    let lastPage: boolean;
    try {
      // `timeoutMs` is opt-in (issue #685 review): a hanging Door43 otherwise
      // holds the whole Worker invocation, and the poller shares its cron tick
      // with the pipeline poll and the hourly edit_log sweep. An abort lands in
      // the catch below as `fetch_failed`, which is already the
      // treat-as-incomplete path — no new failure mode. Existing callers pass
      // nothing and keep today's unbounded wait.
      const r = await fetch(url, {
        headers,
        ...(opts.timeoutMs ? { signal: AbortSignal.timeout(opts.timeoutMs) } : {}),
      });
      if (!r.ok) return { commits: out, incomplete: true, incompleteReason: `http_${r.status}` };
      const body = await r.json();
      if (!Array.isArray(body)) return { commits: out, incomplete: true, incompleteReason: "bad_body" };
      batch = body as Array<Record<string, unknown>>;
      // The server's own answer to "is there more". `X-HasMore` is the direct
      // one; `X-PageCount` is the fallback for a Gitea (or proxy) that omits it.
      // If NEITHER is present we cannot tell, so we only stop on an empty page —
      // erring toward one wasted fetch rather than toward a false end-of-history.
      const hasMore = r.headers.get("x-hasmore");
      const pageCount = Number(r.headers.get("x-pagecount"));
      lastPage =
        hasMore != null
          ? hasMore.toLowerCase() !== "true"
          : Number.isFinite(pageCount) && pageCount > 0
            ? page >= pageCount
            : batch.length === 0;
    } catch {
      return { commits: out, incomplete: true, incompleteReason: "fetch_failed" };
    }

    for (const raw of batch) {
      const sha = typeof raw.sha === "string" ? raw.sha : null;
      // A commit with no sha can't be compared against the boundary, so it
      // cannot be proven to be inside the range — stop rather than guess.
      if (!sha) return { commits: out, incomplete: true, incompleteReason: "commit_without_sha" };
      const commit = (raw.commit ?? {}) as Record<string, unknown>;
      const author = (commit.author ?? {}) as Record<string, unknown>;
      const committer = (commit.committer ?? {}) as Record<string, unknown>;
      if (sinceTime == null) {
        // EXCLUSIVE: sinceSha is the ancestor itself, already accounted for.
        if (sha === sinceSha) return { commits: out, incomplete: false, incompleteReason: "" };
        // Repo-ledger polls request file metadata. They also need an exact
        // landing time for every row: a later ledger read is time-bounded, so
        // storing an author-date fallback here could hide a newly-landed,
        // backdated human commit. Live SHA-bounded callers that do not build
        // the ledger retain their historical behavior.
        if (opts.files === true) {
          const at = typeof committer.date === "string" ? Date.parse(committer.date) : NaN;
          if (!Number.isFinite(at)) {
            return { commits: out, incomplete: true, incompleteReason: "commit_committer_time_unknown" };
          }
        }
      } else {
        // The first commit STRICTLY older than the watermark is the far side of
        // the range; everything above it is in. Use COMMITTER date here: this
        // walk is about when a change landed on master, and a rebased or
        // cherry-picked commit can carry an author date older than the entire
        // ledger window.
        // A time-bounded ledger walk must know when every included commit
        // landed. The author date is not an equivalent boundary: rebases and
        // cherry-picks deliberately preserve it. Missing or malformed
        // committer metadata is therefore an uncovered range, not a reason
        // to keep walking and later claim a complete answer.
        const at = typeof committer.date === "string" ? Date.parse(committer.date) : NaN;
        if (!Number.isFinite(at)) {
          return { commits: out, incomplete: true, incompleteReason: "commit_committer_time_unknown" };
        }
        if (Number.isFinite(at) && Math.floor(at / 1000) < sinceTime) {
          return { commits: out, incomplete: false, incompleteReason: "" };
        }
      }
      // parents[0] — the commit's FIRST GIT PARENT, and nothing more than that
      // (review finding F5 corrected an earlier comment here). It equals
      // "master's previous tip" only for a commit made directly on master or for
      // a merge commit; under repo-scoped history the list also contains commits
      // that arrived on a feature branch, whose first parent is their own branch
      // predecessor. `parentSha` (below) stores ONLY this — first-parent is the
      // line "walking master back" has always meant, matching dcs_commits.parent_sha.
      // `allParentShas` keeps every parent — a merge's second (and any further)
      // parent, discarded until issue #692 item 2 needed them to compute a gap
      // backfill's frontier correctly (see MasterCommit.allParentShas).
      const rawParents = raw.parents;
      // The poller needs every parent to compute a merge gap frontier. A
      // missing array, or an array containing anything other than a usable
      // parent object/SHA, must not collapse into [] — only an explicit [] is
      // evidence that this commit is a root. Keep the older live callers'
      // SHA-bounded behavior unchanged; they do not use parent metadata.
      if (opts.files === true && !Array.isArray(rawParents)) {
        return { commits: out, incomplete: true, incompleteReason: "commit_parents_unknown" };
      }
      const parents = Array.isArray(rawParents) ? (rawParents as Array<Record<string, unknown>>) : [];
      if (opts.files === true) {
        for (const parent of parents) {
          if (
            parent == null ||
            typeof parent !== "object" ||
            Array.isArray(parent) ||
            typeof parent.sha !== "string" ||
            parent.sha.trim() === ""
          ) {
            return { commits: out, incomplete: true, incompleteReason: "commit_parent_unknown" };
          }
        }
      }
      const allParentShas = parents.map((p) => p?.sha).filter((s): s is string => typeof s === "string");
      const parentSha = allParentShas[0] ?? null;
      // Issue #1349: allParentShas above silently drops a malformed entry (kept
      // as is for its existing readers), so a merge can read as single-parent.
      // Record whether the list was whole, for the reader that proves ancestry.
      const parentsCheck: "complete" | "malformed" | null = Array.isArray(rawParents)
        ? completeParentList(parents.map((p) => (p != null && typeof p === "object" && !Array.isArray(p) ? p.sha : null))) != null
          ? "complete"
          : "malformed"
        : null;
      // Only present when the caller asked (`files: true`); `null` distinguishes
      // "asked and got none" from "never asked" (undefined).
      const rawFiles = Array.isArray(raw.files) ? (raw.files as Array<Record<string, unknown>>) : null;
      const files =
        rawFiles == null
          ? null
          : rawFiles.map((f) => (typeof f.filename === "string" ? f.filename : null)).filter((f): f is string => f != null);
      out.push({
        sha,
        message: typeof commit.message === "string" ? commit.message : null,
        authorEmail: typeof author.email === "string" ? author.email : null,
        authorName: typeof author.name === "string" ? author.name : null,
        date: typeof author.date === "string" ? author.date : null,
        // WHEN IT LANDED, which is a different question from when it was
        // authored (rebase / cherry-pick / squash merge). Measured present on
        // this endpoint alongside commit.author — see the ledger's committed_at.
        committerDate: typeof committer.date === "string" ? committer.date : null,
        parentSha,
        allParentShas,
        ...(parentsCheck ? { parentsCheck } : {}),
        ...(opts.files === true ? { files } : {}),
      });
    }

    if (lastPage) {
      // Under a TIME bound, reaching the end of the file's history means every
      // commit it has is inside the range — nothing is missing, so the walk is
      // complete. (The file being younger than the watermark is odd but real:
      // a delete-and-recreate on Door43.)
      if (sinceTime != null) return { commits: out, incomplete: false, incompleteReason: "" };
      // Under a SHA bound, reaching the end without ever seeing sinceSha means
      // the ancestor is not an ancestor of master any more — a force-push, a
      // rewritten history, or a stale sha. That is not "no human edits"; it is
      // "this range is not walkable".
      return { commits: out, incomplete: true, incompleteReason: "source_sha_not_in_history" };
    }
  }
  return { commits: out, incomplete: true, incompleteReason: "page_cap" };
}

// ── WHICH VERSES did those human commits touch? (issue #557) ────────────────
//
// The walk above answers "did a human touch this FILE since the ancestor", and
// the merge then applies that to every verse of the book — so Richard Mahn's
// two 2026-08-13 marker fixes, which land in JER chapters 23 and 31, authorized
// reverting app edits in chapter 40. This narrows the question to the verse, by
// asking Door43 for each human commit's own diff and mapping its hunks onto the
// file as it stood at that commit.
//
// The mapping is pure and lives in masterLineage.ts; only the two fetches are
// here, matching the module split the rest of this feature already uses.
//
// EVERY failure returns incomplete evidence, which masterMayHoldHumanEditForVerse
// reads as "the file-level answer stands" — today's behavior. No path through
// this function can make master's reach WIDER than the file-level answer
// already allows; the only thing it can do is decline to widen it.

// A commit diff big enough to be a whole-repo reformat is not one we will map:
// reading it costs memory we should not spend on a question whose fallback
// answer is free. Rich's two JER commits were 14 KB and 20 KB.
const MAX_COMMIT_DIFF_BYTES = 2_000_000;
// One USFM at one revision. 24-JER.usfm was 4.6 MB on 2026-08-24; the cap is
// headroom over the largest real book, not a target.
const MAX_REVISION_FILE_BYTES = 12_000_000;

// Fetch text with a HARD byte cap, refusing rather than truncating. A truncated
// USFM would silently shift every line number after the cut — the one error
// that could place a human's hunk in a verse they never touched.
//
// ABSENT `content-length` AND `content-length: 0` ARE DIFFERENT FACTS, and
// collapsing them makes the truncation check dead code: `headers.get()` returns
// null when the header is absent, `Number(null)` is 0, and `Number.isFinite(0)`
// is true — so a bare `Number()` read turns "nothing declared" into "declared
// zero" and the short-read test becomes `byteLength < 0`, which is never true.
// This is not hypothetical here: measured 2026-08-24, Door43 serves `.diff`
// chunked with NO Content-Length, so the header-less path is the only path half
// of this feature ever takes. fetchText above already handles it this way; the
// first version of this helper regressed it.
//
// A header-less body is NOT refused — that would disable the feature outright.
// It comes back unverified by transport, and the caller proves completeness from
// the content instead: parseDiffHunksForPath counts every hunk's body against
// the hunk's own header, so a diff cut mid-body is rejected there.
async function fetchCappedText(env: Env, url: string, maxBytes: number): Promise<string | null> {
  const headers: Record<string, string> = {};
  if (env.DCS_SERVICE_TOKEN) headers.Authorization = `token ${env.DCS_SERVICE_TOKEN}`;
  try {
    const r = await fetch(url, { headers });
    if (!r.ok) return null;
    const cl = r.headers.get("content-length");
    const declared = cl == null || !Number.isFinite(Number(cl)) ? null : Number(cl);
    if (declared != null && declared > maxBytes) return null;
    const buf = await r.arrayBuffer();
    // Short of a declared length is a truncated read (the twl_PSA shape — see
    // fetchText above); over the cap is a body we refuse to map.
    if (declared != null && buf.byteLength < declared) return null;
    if (buf.byteLength > maxBytes) return null;
    return new TextDecoder("utf-8").decode(buf);
  } catch {
    return null;
  }
}

// A full 40-char object id, and nothing else. MEASURED on 2026-08-24: the raw
// endpoint silently serves master's CURRENT tip for an abbreviated sha
// (`?ref=127cc1f3` returned bytes identical to master's tip, not that
// revision), so an abbreviated sha would map real hunk numbers onto the wrong
// file's lines.
const FULL_SHA_RE = /^[0-9a-f]{40}$/;

// One path-scoped commit listing of a merge parent (issue #1351). Measured on
// Door43 2026-11-13: about 1 s, 50 commits a page, and a sha Gitea does not
// know answers HTTP 500 (it does not fall back to master the way the raw
// endpoint does), which the listing reads as incomplete.
const LINEAGE_ANCESTRY_TIMEOUT_MS = 15_000;

// Issue #1351: is one of OUR export commits for this path in a two-parent
// merge's second-parent history, and not in its first-parent history? Only
// then does the merge's first-parent `.diff` carry that export's change (the
// editor's "Merge branch 'master'", where master's tip at that moment is
// another book's export or any other commit, so this book's export is only an
// ancestor). Returns that export's sha, or null with the reason the old
// first-parent diff stays. Every doubt is null: null only ever keeps today's
// over-crediting answer, never drops a ref.
//
// Which export: the NEWEST of the window's `ours` commits in the second
// parent's listing. Commits above it (newer) changed the file after it, so
// comparing against it keeps them credited. Commits below it (older) may have
// been carried forward by it, so a human one the window does not list as its
// own commit refuses the comparison. Then the first parent's listing must be
// complete and must not hold that export: if it does (a pull request of a
// branch cut after our export), the first-parent diff never held the
// export's change and is already the narrower answer.
async function exportAncestorForMerge(
  env: Env,
  repo: string,
  path: string,
  parents: string[],
  ours: Set<string>,
  humanShas: Set<string>,
  sinceTime: number,
): Promise<{ sha: string | null; reason: string }> {
  const [first, second] = parents;
  if (!FULL_SHA_RE.test(first) || !FULL_SHA_RE.test(second)) return { sha: null, reason: "parent_sha_unusable" };
  const opts = { fromSha: second, sinceTime, pageLimit: 1, timeoutMs: LINEAGE_ANCESTRY_TIMEOUT_MS };
  const side = await listMasterCommitsSince(env, repo, path, null, opts);
  if (side.incomplete) return { sha: null, reason: `second_parent_listing_${side.incompleteReason}` };
  const at = side.commits.findIndex((x) => ours.has(x.sha.toLowerCase()));
  if (at < 0) return { sha: null, reason: "no_export_in_second_parent" };
  const exportSha = side.commits[at].sha.toLowerCase();
  for (const below of side.commits.slice(at + 1)) {
    if (classifyMasterCommit(below).kind === "human" && !humanShas.has(below.sha.toLowerCase())) {
      return { sha: null, reason: "unlisted_human_below_export" };
    }
  }
  const mine = await listMasterCommitsSince(env, repo, path, null, { ...opts, fromSha: first });
  if (mine.incomplete) return { sha: null, reason: `first_parent_listing_${mine.incompleteReason}` };
  if (mine.commits.some((x) => x.sha.toLowerCase() === exportSha)) return { sha: null, reason: "export_in_first_parent" };
  return { sha: exportSha, reason: "" };
}

// Issue #1502: the same question for a window with NO export of ours. (Since
// #1506 the comparison base may be an AI push above that export; see the
// base choice inside.) A
// `git pull` on a local branch makes "Merge branch 'master'" with the human's
// branch as the first parent and master (holding our export, landed before
// the window) as the second, so the first-parent `.diff` shows only our
// export's change and hides the human's own edit. Only that shape is changed,
// and only when every commit the merge-vs-export comparison would credit is
// a human's. Every other outcome returns null and keeps the first-parent
// `.diff`, which is right for a pull request's merge (first parent = master)
// and is today's answer. A union of both single-parent comparisons was tried
// and rejected in review: on a PR merge it credits master's in-window AI
// pushes as human (adopt_conflict lets AI text beat a later app edit, against
// #540) and a long feature branch blows LINEAGE_REF_CAP.
//
// Both parent listings are path-scoped, unbounded, one page (since #1506
// item 3, up to LINEAGE_MERGE_LISTING_MAX_PAGES when the walk needs it). Like the
// window's own walk (listMasterCommitsSince under a time bound), this relies
// on Gitea listing a file's history newest-first by committer date: a commit
// whose committer date is older than its own parent's (clock skew, a
// hand-set GIT_COMMITTER_DATE) can be listed out of place, and nothing here
// can detect it. That residual risk is the same one the window walk carries.
//
// Our export PR's title, which the squash merge into master keeps as its
// subject (exportWorkflow.ts's ensureDcsPr titles; measured on Door43 as
// `bible-editor: JER tq → master (#864)`).
const MASTER_EXPORT_SUBJECT = /^bible-editor:\s.+\s→ master(?:\s|$)/;

async function exportBeforeWindowForMerge(
  env: Env,
  repo: string,
  path: string,
  parents: string[],
  humanShas: Set<string>,
  sinceTime: number,
): Promise<{ sha: string | null; reason: string }> {
  const [first, second] = parents;
  if (!FULL_SHA_RE.test(first) || !FULL_SHA_RE.test(second)) return { sha: null, reason: "parent_sha_unusable" };
  // sinceTime 0: no lower bound, one page. A page cut short is accepted on
  // the date-order assumption above: the export it lists landed before the
  // window, so every in-window commit of this file was listed above it or
  // just below it on this page.
  const opts = { pageLimit: 1, timeoutMs: LINEAGE_ANCESTRY_TIMEOUT_MS, sinceTime: 0 };
  const side = await listMasterCommitsSince(env, repo, path, null, { ...opts, fromSha: second });
  if (side.incomplete && side.incompleteReason !== "page_cap") {
    return { sha: null, reason: `second_parent_listing_${side.incompleteReason}` };
  }
  let at = side.commits.findIndex((x) => classifyMasterCommit(x).kind === "ours");
  if (at < 0) return { sha: null, reason: "no_export_in_second_parent" };
  // Commits the first parent must not hold: our export, and (#1506 item 2)
  // the branch commit a landing merge brought to master.
  const exportShas = new Set<string>();
  // Only the squash merge of our export PR into master ("bible-editor: EZK
  // ust → master (#4886)") is known to have landed on master. The branch
  // commit ("bible-editor export: EZK ust → EZK-be-… (export-…)") may never
  // have: a PR merge of that branch into master would then "prove" it here
  // and credit every master-side change since the branch point (#540).
  // #1506 item 2: unless this page also lists Gitea's merge commit landing
  // that branch on master, with the branch commit as its real second parent
  // (landingMergeAbove). That merge is then the export: master's own commit,
  // whose tree holds the branch commit and master's side up to it.
  if (!MASTER_EXPORT_SUBJECT.test(subjectLine(side.commits[at].message))) {
    let landing = landingMergeAbove(side.commits, at);
    if (landing < 0) {
      // #1510: the landing merge is usually not in this file's listing (it
      // equals the branch commit for this file). Prove it from the
      // dcs_commits ledger instead, and put it where the listing would have:
      // in date order above the branch commit, so every check below runs on
      // it exactly as on a listed one.
      const proven = await ledgerLandingMerge(env, repo, second, side.commits[at]);
      if (!proven.row) return { sha: null, reason: `export_not_on_master_${proven.reason}` };
      // Listed, yet not proven by its listed row: the two answers disagree.
      if (side.commits.some((x) => x.sha.toLowerCase() === proven.row!.sha)) return { sha: null, reason: "landing_listed_unproven" };
      const landedAt = Date.parse(proven.row.committerDate ?? "");
      landing = side.commits.findIndex((x, i) => i >= at || Date.parse(x.committerDate ?? "") <= landedAt);
      side.commits.splice(landing, 0, proven.row);
      at++;
    }
    exportShas.add(side.commits[at].sha.toLowerCase());
    at = landing;
  }
  const exportCommit = side.commits[at];
  const exportSha = exportCommit.sha.toLowerCase();
  if (!FULL_SHA_RE.test(exportSha)) return { sha: null, reason: "export_sha_unusable" };
  exportShas.add(exportSha);
  // The export must predate the window. One that landed inside it could sit
  // above an in-window commit on a page this listing never read.
  const exportLanded = Date.parse(exportCommit.committerDate ?? "");
  if (!Number.isFinite(exportLanded)) return { sha: null, reason: "export_time_unknown" };
  if (Math.floor(exportLanded / 1000) >= sinceTime) return { sha: null, reason: "export_in_window" };
  // #1506: the comparison base is the NEWEST listed commit that is not one
  // of the window's own human commits: our export, or an AI push above it.
  // The comparison credits only what the base's tree lacks: the first
  // parent's side (proven all human below) and the commits listed above the
  // base, which by this choice are all the window's own humans. An AI push
  // as base keeps its own change and our export uncredited (#540), where
  // comparing against the export would credit the AI's verses as human.
  // The export stays required below it: it is what proves the second parent
  // is master's side (a first parent holding it refuses below), so an AI
  // branch's tip merged into master by a pull request is never a base.
  // Before #1506 any AI push above the export refused here.
  const listedHuman = (x: MasterCommit) => classifyMasterCommit(x).kind === "human" && humanShas.has(x.sha.toLowerCase());
  let baseAt = at;
  for (let i = 0; i < at; i++) {
    if (!listedHuman(side.commits[i])) {
      baseAt = i;
      break;
    }
  }
  // Between the base and our export, only the window's own humans (each
  // credited by its own diff) and AI pushes may sit. Any other commit there
  // is a human one the window does not list: it may have reached master only
  // through this merge, and the base's tree would hide its edit.
  for (const mid of side.commits.slice(baseAt, at)) {
    if (!listedHuman(mid) && classifyMasterCommit(mid).kind !== "ai") {
      return { sha: null, reason: "unlisted_human_above_export" };
    }
  }
  const baseSha = side.commits[baseAt].sha.toLowerCase();
  if (!FULL_SHA_RE.test(baseSha)) return { sha: null, reason: "base_sha_unusable" };
  // Review F1: listing order is date order, not ancestry. An AI commit on a
  // line cut from master before our export, committed after it, lists above
  // the export but its tree lacks it, and comparing against it would credit
  // our export's verses as human (#540). Prove the base's tree holds every
  // row down to the export by real parents: each listed row from the base to
  // the export must have the next listed row as a direct parent. A row whose
  // parent did not touch this file (so is not listed) breaks the chain and
  // refuses; that is conservative, never over-crediting.
  for (let i = baseAt; i < at; i++) {
    const row = side.commits[i];
    if (row.parentsCheck === "malformed") return { sha: null, reason: "base_chain_parents_malformed" };
    const next = side.commits[i + 1].sha.toLowerCase();
    if (!(row.allParentShas ?? []).some((p) => p.toLowerCase() === next)) {
      return { sha: null, reason: "base_not_proven_to_hold_export" };
    }
  }
  // A commit listed below the base that landed inside the window refuses it
  // unless it is one of the window's own human commits, whatever its kind.
  // A listing is in date order, not ancestry: a commit below the base may
  // sit on a side line the base's tree does not hold, and the comparison
  // would then credit it (two in-window AI pushes refuse here). Commits that
  // landed before the window are older than the window the caller already
  // confirmed; our export, which predates the window, proves the page
  // reached past it.
  const belowBase = (rows: MasterCommit[]): string | null => {
    for (const below of rows) {
      const landed = Date.parse(below.committerDate ?? "");
      if (!Number.isFinite(landed)) return "below_base_time_unknown";
      if (Math.floor(landed / 1000) < sinceTime) continue;
      if (!listedHuman(below)) return "unlisted_in_window_below_base";
    }
    return null;
  };
  const belowRefusal = belowBase(side.commits.slice(baseAt + 1));
  if (belowRefusal) return { sha: null, reason: belowRefusal };
  // The first parent's side. Walk its listing down to the first commit the
  // second parent's listing also holds (where the two sides of this file's
  // history meet). Every commit above that point is on the first parent's
  // side only, and the comparison credits each of them, so each must be a
  // human's; our export there means the export is not missing from the first
  // parent at all. The meeting point must lie BELOW the export: a meeting at
  // or above it means the first parent already holds the export. A page that
  // ends before the meeting point proves nothing about what lies below.
  const sideRows = [...side.commits];
  const otherSide = new Map<string, number>();
  sideRows.forEach((x, i) => otherSide.set(x.sha.toLowerCase(), i));
  const mine = await listMasterCommitsSince(env, repo, path, null, { ...opts, fromSha: first });
  if (mine.incomplete && mine.incompleteReason !== "page_cap") {
    return { sha: null, reason: `first_parent_listing_${mine.incompleteReason}` };
  }
  const mineRows = [...mine.commits];
  // #1506 item 3: a branch cut more than a page of this file's history ago.
  // The walk then reaches shared history the second parent's page does not
  // hold (a non-human row it cannot place, or the page's end with no
  // meeting). Only on that path, read one more page of a listing that was
  // cut short and walk again, up to LINEAGE_MERGE_LISTING_MAX_PAGES each:
  // the second parent's first (the meeting point is usually deep there),
  // then the first parent's (a long branch of its own). Extra rows of the
  // second parent are older than its first page, so they lie below the
  // base and pass the same in-window check as the rest.
  let sideMore = side.incomplete;
  let mineMore = mine.incomplete;
  let sidePages = 1;
  let minePages = 1;
  for (;;) {
    let met = false;
    let unplaced: MasterCommit | null = null;
    for (const c of mineRows) {
      const s = c.sha.toLowerCase();
      if (exportShas.has(s)) return { sha: null, reason: "export_in_first_parent" };
      const i = otherSide.get(s);
      if (i !== undefined) {
        if (i <= at) return { sha: null, reason: "first_parent_meets_above_export" };
        met = true;
        break;
      }
      if (classifyMasterCommit(c).kind !== "human") {
        unplaced = c;
        break;
      }
    }
    if (met) return { sha: baseSha, reason: "" };
    // A complete listing that never meets the second parent's page saw
    // every commit of this file on the first parent: all human, export
    // absent.
    if (!unplaced && !mineMore) return { sha: baseSha, reason: "" };
    // By date order, the second parent's next page holds only rows no newer
    // than the oldest one already read: a row newer than that is not on it,
    // so its read is skipped (a pull request's merge, whose first parent is
    // master, refuses here for its master-side AI push as before, at no
    // extra cost). An unknown date reads nothing.
    const sideCouldHold = (row: MasterCommit | undefined) => {
      const t = Date.parse(row?.committerDate ?? "");
      const oldest = Date.parse(sideRows[sideRows.length - 1]?.committerDate ?? "");
      return Number.isFinite(t) && Number.isFinite(oldest) && t <= oldest;
    };
    const canSide =
      sideMore && sidePages < LINEAGE_MERGE_LISTING_MAX_PAGES && sideCouldHold(unplaced ?? mineRows[mineRows.length - 1]);
    // Only the second parent's history can place a non-human row.
    const canMine = !unplaced && mineMore && minePages < LINEAGE_MERGE_LISTING_MAX_PAGES;
    if (!canSide && !canMine) {
      return { sha: null, reason: unplaced ? "non_human_on_first_parent" : "first_parent_meeting_point_unseen" };
    }
    if (canSide) {
      const next = await listMasterCommitsSince(env, repo, path, null, { ...opts, fromSha: second, startPage: ++sidePages });
      if (next.incomplete && next.incompleteReason !== "page_cap") {
        return { sha: null, reason: `second_parent_listing_${next.incompleteReason}` };
      }
      const nextRefusal = belowBase(next.commits);
      if (nextRefusal) return { sha: null, reason: nextRefusal };
      for (const x of next.commits) {
        const s = x.sha.toLowerCase();
        if (!otherSide.has(s)) otherSide.set(s, sideRows.length);
        sideRows.push(x);
      }
      sideMore = next.incomplete;
    } else {
      const next = await listMasterCommitsSince(env, repo, path, null, { ...opts, fromSha: first, startPage: ++minePages });
      if (next.incomplete && next.incompleteReason !== "page_cap") {
        return { sha: null, reason: `first_parent_listing_${next.incompleteReason}` };
      }
      mineRows.push(...next.commits);
      mineMore = next.incomplete;
    }
  }
}

// #1506 item 3: how many pages (50 commits each) of one parent's path-scoped
// listing a pull merge may read. Pages past the first are read only when the
// walk above would otherwise refuse, so the usual merge still costs two
// listings; the worst case adds one page per parent, two subrequests per
// merge, LINEAGE_REFINE_MAX_HUMAN_COMMITS merges per file.
const LINEAGE_MERGE_LISTING_MAX_PAGES = 2;

// #1510: how many master commits the ledger walk from a pull merge's second
// parent may visit looking for the landing merge. The walk follows every
// recorded parent, newer than the branch commit, inside one D1 query; a walk
// that reaches the cap proves nothing.
export const LANDING_LEDGER_WALK_MAX = 3000;

// Every ancestor of ?2 in the ledger whose own commit is no older than ?3
// (the branch commit's committer date), following every recorded parent,
// at most ?4 of them; then the pull-request merges among them, plus one row
// counting the walk. A row with no recorded or malformed parents ends its
// line of the walk. The ledger is repo-scoped and holds every commit on
// master, merges and merged branches included (migration 0059), with every
// parent since migration 0078.
// A ledger row's parent list when every entry is a full lower-case sha in a
// JSON array, else '[]', so a row with any doubtful entry ends its line of the
// walk instead of being followed through its good entries. The same trust
// rule as dcsCommitPoll.ts's wellFormedParentsSql (which this module cannot
// import: dcsCommitPoll imports it) plus the 40-hex check; nested CASEs keep
// json_type/json_each away from text that is not valid JSON or not an array.
const LEDGER_TRUSTED_PARENTS_SQL = `(CASE WHEN c.parent_shas_json IS NOT NULL AND json_valid(c.parent_shas_json) THEN
      CASE WHEN json_type(c.parent_shas_json) = 'array' THEN
        CASE WHEN NOT EXISTS (SELECT 1 FROM json_each(c.parent_shas_json) bad
                               WHERE bad.type != 'text' OR length(bad.value) != 40 OR bad.value GLOB '*[^0-9a-f]*')
             THEN c.parent_shas_json ELSE '[]' END
      ELSE '[]' END
    ELSE '[]' END)`;

const LANDING_LEDGER_SQL = `WITH RECURSIVE anc(sha) AS (
  SELECT ?2
  UNION
  SELECT j.value
    FROM anc
    JOIN dcs_commits c ON c.repo = ?1 AND c.sha = anc.sha
    JOIN json_each(${LEDGER_TRUSTED_PARENTS_SQL}) j
   WHERE c.committed_at >= ?3
   LIMIT ?4
)
SELECT c.sha AS sha, c.message AS message, c.parent_shas_json AS parent_shas_json, c.committed_at AS committed_at,
       NULL AS visited
  FROM dcs_commits c
 WHERE c.repo = ?1 AND c.sha IN (SELECT sha FROM anc) AND c.message LIKE 'Merge pull request %'
UNION ALL
SELECT NULL, NULL, NULL, NULL, (SELECT COUNT(*) FROM anc)`;

interface LandingLedgerRow {
  sha: string | null;
  message: string | null;
  parent_shas_json: string | null;
  committed_at: number | null;
  visited: number | null;
}

// #1510: the merge that landed our export branch commit `branchRow` on
// master, proven from the dcs_commits ledger rather than from the file's
// listing (which leaves the merge out when it equals the branch commit for
// this file). All of: a pull-request merge into master of the same branch and
// the same book and resource (LANDING_MERGE_SUBJECT), a recorded parent list
// of exactly two full shas whose SECOND is the branch commit, and reached
// from the pull merge's second parent `second` through recorded parents, so
// master's side really holds it (a merge of the export branch made anywhere
// else proves nothing). Exactly one such merge, or none. Any doubt (no ledger
// binding, a failed read, a capped walk, a gap in recorded parents) is none,
// which keeps the first-parent diff. One D1 query, no Door43 request.
// Not covered: a branch updated from master before it merged (the landing
// merge's second parent is then the update merge) and a fork's pull request
// (`from owner:branch`); both refuse.
async function ledgerLandingMerge(
  env: Env,
  repo: string,
  second: string,
  branchRow: MasterCommit,
): Promise<{ row: MasterCommit | null; reason: string }> {
  const branchCommit = BRANCH_EXPORT_SUBJECT.exec(subjectLine(branchRow.message));
  if (!branchCommit) return { row: null, reason: "not_a_branch_export" };
  const [, what, branch] = branchCommit;
  const branchSha = branchRow.sha.toLowerCase();
  const branchTime = Date.parse(branchRow.committerDate ?? "");
  if (!FULL_SHA_RE.test(branchSha) || !Number.isFinite(branchTime)) return { row: null, reason: "branch_commit_unusable" };
  const db = (env as { DB?: Env["DB"] }).DB;
  if (!db) return { row: null, reason: "ledger_unavailable" };
  let rows: LandingLedgerRow[];
  try {
    const res = await db
      .prepare(LANDING_LEDGER_SQL)
      .bind(repo, second.toLowerCase(), Math.floor(branchTime / 1000), LANDING_LEDGER_WALK_MAX)
      .all<LandingLedgerRow>();
    rows = res.results ?? [];
  } catch {
    return { row: null, reason: "ledger_read_failed" };
  }
  const visited = rows.find((r) => r.sha == null)?.visited;
  if (typeof visited !== "number" || visited >= LANDING_LEDGER_WALK_MAX) return { row: null, reason: "ledger_walk_capped" };
  const found: MasterCommit[] = [];
  for (const r of rows) {
    if (r.sha == null) continue;
    const m = LANDING_MERGE_SUBJECT.exec(subjectLine(r.message));
    if (!m || m[2] !== what || m[3] !== branch) continue;
    let parents: unknown;
    try {
      parents = JSON.parse(r.parent_shas_json ?? "null");
    } catch {
      continue;
    }
    if (!Array.isArray(parents) || parents.length !== 2) continue;
    if (!parents.every((p) => typeof p === "string" && FULL_SHA_RE.test(p.toLowerCase()))) continue;
    if ((parents[1] as string).toLowerCase() !== branchSha) continue;
    if (typeof r.committed_at !== "number" || !Number.isFinite(r.committed_at)) continue;
    found.push({
      sha: r.sha.toLowerCase(),
      message: r.message,
      authorEmail: null,
      committerDate: new Date(r.committed_at * 1000).toISOString(),
      parentSha: (parents[0] as string).toLowerCase(),
      allParentShas: (parents as string[]).map((p) => p.toLowerCase()),
      parentsCheck: "complete",
    });
  }
  if (found.length === 0) return { row: null, reason: "ledger_landing_not_found" };
  if (found.length > 1) return { row: null, reason: "ledger_landing_ambiguous" };
  return { row: found[0], reason: "" };
}

function subjectLine(message: string | null | undefined): string {
  return (message ?? "").split("\n", 1)[0].trim();
}

// Our export's branch commit (exportWorkflow.ts: `bible-editor export:
// ${book} ${resource} → ${branch} (${instanceId})`), and Gitea's merge
// commit of its PR (measured on Door43 2026-09-01, dcsCommitPoll.ts:
// `Merge pull request 'bible-editor: LAM ult → master' (#6555) from LAM-be
// into master`; the PR title may end ` (review requested)`).
const BRANCH_EXPORT_SUBJECT = /^bible-editor export:\s(.+?)\s→\s(\S+)\s\([^()]*\)$/;
const LANDING_MERGE_SUBJECT = /^Merge pull request '(bible-editor:\s(.+?)\s→ master(?:\s\([^()']*\))?)' \(#\d+\) from (\S+) into master$/;

// #1506 item 2: the index of the row above `at` (a branch commit of ours)
// that is Gitea's merge landing it on master, or -1. All of: a pull-request
// merge into master of the same branch and the same book and resource, a
// whole two-entry parent list, and the branch commit as its SECOND parent
// (the merged branch's tip; as first parent it would be master merged into
// the branch). The parent link is the commit's real parents, not listing
// order. A path-scoped listing shows the merge only when the file differs
// from both its parents (measured read-only on Door43 2026-12-02, en_ult
// 0cdf96ea0a: a merge identical to one parent for a file is not in that
// file's listing), so this proof is found only when master also changed the
// file between the branch point and the landing; otherwise -1 and the
// first-parent diff stands.
function landingMergeAbove(rows: MasterCommit[], at: number): number {
  const branchCommit = BRANCH_EXPORT_SUBJECT.exec(subjectLine(rows[at].message));
  if (!branchCommit) return -1;
  const [, what, branch] = branchCommit;
  const branchSha = rows[at].sha.toLowerCase();
  for (let i = at - 1; i >= 0; i--) {
    const row = rows[i];
    const m = LANDING_MERGE_SUBJECT.exec(subjectLine(row.message));
    if (!m || m[2] !== what || m[3] !== branch) continue;
    const parents = row.allParentShas ?? [];
    if (row.parentsCheck !== "complete" || parents.length !== 2) continue;
    if (parents[1].toLowerCase() !== branchSha) continue;
    return i;
  }
  return -1;
}

export async function fetchHumanTouchedRefs(
  env: Env,
  repo: string,
  path: string,
  humanCommits: MasterCommit[],
  // The shas of the window's commits classified `ours` (our own exports). Only
  // a merge with one of these as a parent, or (#1351) as a proven ancestor of
  // its second parent, is mapped against that export. Empty (#1502): a
  // two-parent merge whose second parent holds an export of ours from before
  // the window, absent from its first parent, is mapped against it, or
  // (#1506) against an AI push above it; anything else keeps the
  // first-parent diff path.
  oursShas: Iterable<string> = [],
  // #1351: the window's lower bound (unix seconds, the caller's confirmedAt),
  // which bounds the parent listings. Absent skips the ancestor check.
  opts: { sinceTime?: number | null } = {},
): Promise<HumanRefEvidence> {
  // USFM and TSV both map (issue #607: TSV used to refuse here and keep the
  // file-level answer — `not_usfm` — because only refsTouchedInUsfm existed).
  // A TSV row carries its own ref in column 1, which is a different mapping
  // from USFM's \c/\v walk, so which mapper runs is decided by extension.
  const lowerPath = path.toLowerCase();
  const isUsfm = lowerPath.endsWith(".usfm");
  const isTsv = lowerPath.endsWith(".tsv");
  if (!isUsfm && !isTsv) return { complete: false, refs: [], reason: "unsupported_path" };
  // No human commit is not "a complete map of no verses" — `{complete: true,
  // refs: []}` is the exact value this function refuses at the bottom as not
  // evidence, and it must not be constructed here either. Unreachable from the
  // nightly caller (which only calls with at least one human commit) precisely
  // because a window with no human already answers false at the file level.
  if (humanCommits.length === 0) return { complete: false, refs: [], reason: "no_human_commits" };
  if (humanCommits.length > LINEAGE_REFINE_MAX_HUMAN_COMMITS) {
    return { complete: false, refs: [], reason: "too_many_human_commits" };
  }

  const base = (env.DCS_BASE_URL ?? "https://git.door43.org").replace(/\/$/, "");
  const parts: HumanRefEvidence[] = [];
  const ours = new Set<string>();
  for (const o of oursShas) if (typeof o === "string") ours.add(o.toLowerCase());
  const humanShas = new Set(humanCommits.map((c) => (c.sha ?? "").toLowerCase()));
  const sinceTime = typeof opts.sinceTime === "number" && Number.isFinite(opts.sinceTime) ? opts.sinceTime : null;
  // #1351 shape 2: how many human commits were merges whose file is
  // byte-identical to one of our export commits they contain (or, #1506, to
  // the AI push on master's side chosen as the comparison base: either way
  // the merge brought no human edit to the file).
  let exportEqualMerges = 0;
  for (const c of humanCommits) {
    const sha = (c.sha ?? "").toLowerCase();
    if (!FULL_SHA_RE.test(sha)) {
      parts.push({ complete: false, refs: [], reason: "abbreviated_sha" });
      break;
    }
    // #1351 shape 3: a ledger row written before migration 0078 has no
    // parents, so a merge there cannot be recognised and keeps the
    // first-parent diff. Say so, rather than skip the fix silently.
    if ((!Array.isArray(c.allParentShas) || c.allParentShas.length === 0) && /^Merge\b/.test(c.message ?? "")) {
      console.log("lineage: merge-looking commit has no recorded parents; first-parent diff kept (#1351)", {
        repo,
        path,
        sha,
      });
    }
    // A merge commit with one of OUR export commits as a parent (issue #1348).
    // Its `.diff` is against the first parent only, so when our export is the
    // other parent the diff is our export's own diff, and mapping it credits
    // every verse we published to a human (EZK UST 48:13, 2026-11-12). Content
    // the merge holds exactly as our export does is our own render of D1, so it
    // is not a Door43 edit whoever merged it: read the file at the merge and at
    // each of our export parents, and keep only the refs that differ from all
    // of them (refsDifferingFromEveryParent). A human parent's side is NOT
    // excluded: its commits may predate the window (a feature branch merged
    // later), and the merge is the only commit in the window that carries them.
    // Two fetches for the usual shape (merge + our export), against three for
    // the diff path. A file byte-identical to our export's skips the compare.
    // A merge with no export parent in the window, or parents unknown (a ledger
    // row written before migration 0078), keeps the first-parent diff below,
    // unless (#1351) one of our exports is a proven ancestor of its second
    // parent and not of its first (exportAncestorForMerge). That check costs
    // one listing per parent, so it runs only for a two-parent merge in a
    // window holding an export of ours. A window with none takes the #1502
    // path below instead (exportBeforeWindowForMerge).
    const parentShas = Array.isArray(c.allParentShas)
      ? c.allParentShas.map((p) => (typeof p === "string" ? p.toLowerCase() : ""))
      : [];
    // #1509: a malformed parent list (parentsCheck) that still names our
    // export keeps this comparison. The ledger keeps a bad entry as a string,
    // so its length is exact; the live walk drops one, so a third parent may
    // be missing and its content credited here. The fallbacks are no better:
    // incomplete evidence is the file-level answer, which credits everything,
    // and the first-parent `.diff` credits that content too unless the dropped
    // entry IS the true first parent, where it credits our export's own verses
    // in its place (#1348). Comparing against the other surviving parents
    // as well would drop the human side this comparison keeps (above). So
    // only the export is compared, and a malformed list counts as a merge with
    // a single survivor: a bad entry plus a usable one is at least two
    // parents (Gitea's [<bad>, {sha: export}] reads as [export]).
    const isMerge = parentShas.length > 1 || (c.parentsCheck === "malformed" && parentShas.length > 0);
    let exportParents = isMerge ? parentShas.filter((p) => ours.has(p)) : [];
    // A malformed parent list (parentsCheck) proves no two-parent shape here
    // either, as on the #1502 path below (#1506 item 4).
    if (exportParents.length === 0 && parentShas.length === 2 && ours.size > 0 && sinceTime != null && c.parentsCheck !== "malformed") {
      const ancestor = await exportAncestorForMerge(env, repo, path, parentShas, ours, humanShas, sinceTime);
      if (ancestor.sha) {
        exportParents = [ancestor.sha];
      } else {
        console.log("lineage: merge has no proven export ancestor; first-parent diff kept (#1351)", {
          repo,
          path,
          sha,
          reason: ancestor.reason,
        });
      }
    }
    // #1502: a two-parent merge in a window with no export of ours. Its
    // first-parent `.diff` hides the first parent's side, which for a
    // `git pull` merge is the human's own branch. Compare against our export
    // (or, #1506, an AI push above it on master's side) only when that shape
    // is proven; otherwise the `.diff` below stands. A merge byte-identical to
    // that AI push counts as export-equal below: it holds no human edit. A
    // parent list Gitea or the ledger returned malformed (parentsCheck) may
    // have lost an entry, so its "two parents" prove nothing.
    if (exportParents.length === 0 && parentShas.length === 2 && ours.size === 0 && sinceTime != null && c.parentsCheck !== "malformed") {
      const found = await exportBeforeWindowForMerge(env, repo, path, parentShas, humanShas, sinceTime);
      if (found.sha) {
        exportParents = [found.sha];
      } else {
        console.log("lineage: merge has no proven export before the window; first-parent diff kept (#1502)", {
          repo,
          path,
          sha,
          reason: found.reason,
        });
      }
    }
    if (exportParents.length > 0) {
      const mergeText = await fetchCappedText(env, dcsRawUrl(env, repo, path, sha), MAX_REVISION_FILE_BYTES);
      if (mergeText == null) {
        parts.push({ complete: false, refs: [], reason: "revision_fetch_failed" });
        break;
      }
      const parentTexts: string[] = [];
      for (const p of exportParents) {
        const t = FULL_SHA_RE.test(p)
          ? await fetchCappedText(env, dcsRawUrl(env, repo, path, p), MAX_REVISION_FILE_BYTES)
          : null;
        if (t == null) break;
        parentTexts.push(t);
      }
      if (parentTexts.length !== exportParents.length) {
        parts.push({ complete: false, refs: [], reason: "parent_revision_fetch_failed" });
        break;
      }
      const equalAt = parentTexts.indexOf(mergeText);
      if (equalAt >= 0) {
        // #1351: equal texts can flag the whole file as holding no human
        // edit, so they must not rest on our two reads alone: two raw reads
        // cut short at the same offset (a header-less body is accepted
        // unverified above) would compare equal. Gitea's own blob ids settle
        // it. Equal ids count the merge as export-equal; different ids mean
        // our reads were wrong, which is incomplete; an unreadable id counts
        // nothing (the merge adds no refs, as before #1351).
        const timeout = { timeoutMs: LINEAGE_ANCESTRY_TIMEOUT_MS };
        const mergeBlob = await fileBlobShaAtCommit(env, repo, path, sha, timeout);
        const exportBlob = mergeBlob == null ? null : await fileBlobShaAtCommit(env, repo, path, exportParents[equalAt], timeout);
        if (mergeBlob != null && exportBlob != null && mergeBlob !== exportBlob) {
          parts.push({ complete: false, refs: [], reason: "revision_blob_mismatch" });
          break;
        }
        if (mergeBlob != null && mergeBlob === exportBlob) exportEqualMerges++;
        parts.push({ complete: true, refs: [], reason: "" });
        continue;
      }
      const mapped = refsDifferingFromEveryParent(isUsfm ? "usfm" : "tsv", mergeText, parentTexts);
      parts.push(mapped);
      if (mapped.complete !== true) break;
      continue;
    }
    const diffUrl = `${base}/api/v1/repos/${DCS_OWNER}/${encodeURIComponent(repo)}/git/commits/${sha}.diff`;
    const diff = await fetchCappedText(env, diffUrl, MAX_COMMIT_DIFF_BYTES);
    if (diff == null) {
      parts.push({ complete: false, refs: [], reason: "diff_fetch_failed" });
      break;
    }
    const parsed = parseDiffHunksForPath(diff, path);
    if (!parsed.complete) {
      parts.push({ complete: false, refs: [], reason: parsed.reason });
      break;
    }
    // A commit the path-filtered history returned whose diff for that path has
    // no hunks at all (a mode change) touched no verse. Nothing to add, and no
    // reason to spend the file fetch.
    if (parsed.hunks.length === 0) {
      parts.push({ complete: true, refs: [], reason: "" });
      continue;
    }
    const text = await fetchCappedText(env, dcsRawUrl(env, repo, path, sha), MAX_REVISION_FILE_BYTES);
    if (text == null) {
      parts.push({ complete: false, refs: [], reason: "revision_fetch_failed" });
      break;
    }
    // Protect both sides of a ref move. Mapping only the new side misses the
    // old row when a human moves it and a later commit moves it back; that can
    // make the lineage look unrelated to the row the merge is deciding about.
    // The old side is mapped against the parent revision, whose line numbers
    // are the old ranges from this exact diff. A missing parent is incomplete
    // whenever the diff has old-side lines; only a root-file creation (all
    // old-side ranges are zero) can be mapped without a parent revision.
    const newMapped = isUsfm ? refsTouchedInUsfm(text, parsed.hunks) : refsTouchedInTsv(text, parsed.hunks);
    if (newMapped.complete !== true) {
      parts.push(newMapped);
      break;
    }
    let oldMapped: HumanRefEvidence = { complete: true, refs: [], reason: "" };
    const needsOld = parsed.hunks.some((h) => h.oldCount > 0);
    if (needsOld) {
      const parent = typeof c.parentSha === "string" ? c.parentSha.toLowerCase() : "";
      if (!FULL_SHA_RE.test(parent)) {
        parts.push({ complete: false, refs: [], reason: "parent_revision_unavailable" });
        break;
      }
      const oldText = await fetchCappedText(env, dcsRawUrl(env, repo, path, parent), MAX_REVISION_FILE_BYTES);
      if (oldText == null) {
        parts.push({ complete: false, refs: [], reason: "parent_revision_fetch_failed" });
        break;
      }
      const oldHunks = parsed.hunks.map((h) => ({
        newStart: h.oldStart,
        newCount: h.oldCount,
        oldStart: h.oldStart,
        oldCount: h.oldCount,
      }));
      oldMapped = isUsfm ? refsTouchedInUsfm(oldText, oldHunks) : refsTouchedInTsv(oldText, oldHunks);
      if (oldMapped.complete !== true) {
        parts.push(oldMapped);
        break;
      }
    }
    const mapped = mergeRefEvidence([newMapped, oldMapped]);
    parts.push(mapped);
    if (mapped.complete !== true) break;
  }
  const merged = mergeRefEvidence(parts);
  // A window whose commits ALL mapped to zero refs is not evidence that no
  // verse was touched — those commits moved the file. Refuse to narrow on it.
  if (merged.complete && merged.refs.length === 0) {
    // #1351 shape 2: the one exception is a window whose EVERY human commit is
    // a merge whose file is byte-identical to an export of ours it contains
    // (equal texts AND equal Gitea blob ids, above). Master's file then holds
    // our render, whatever the merging side brought
    // in, so no verse holds a human edit. Gitea lists a merge's `files`
    // against its first parent (measured on en_ust 245ed073), so the ledger
    // matches such a merge to our export's book even when the human never
    // touched it. Still `complete: false`, so every reader that does not
    // know this flag keeps the fail-closed answer; only
    // masterMayHoldHumanEditForVerse reads it.
    if (exportEqualMerges > 0 && exportEqualMerges === humanCommits.length) {
      return { complete: false, refs: [], reason: "export_equal_merges_only", exportEqualMergesOnly: true };
    }
    return { complete: false, refs: [], reason: "no_refs_mapped" };
  }
  return merged;
}

// ── Independent completeness check for the EXPORT shrink guards (issue #494) ──
//
// fetchText's Content-Length check goes blind exactly when the raw endpoint
// omits the header (the HAB tn incident, documented on fetchText above). The
// reimport has its own backstop for that blind spot — tsvFetchLooksTruncated
// in bookReimport.ts, which compares the parsed row count against what D1
// already holds LIVE. The export shrink guard (exportWorkflow.ts's
// checkTsvShrink / checkUsfmAlignmentShrink) cannot reuse that same trick: it
// is comparing D1's render AGAINST master, so a D1 that is itself partial —
// e.g. from the exact same reimport truncation, which stamped a watermark
// anyway because the freshness gate only checks the commit SHA, not row
// completeness — makes the two truncated reads agree with each other and the
// shrink disappears instead of surfacing. Two correlated truncations of the
// same misbehaving endpoint, not two independent ones — see issue #494.
//
// dcsFileSize asks a SEPARATE DCS endpoint (the contents API, already used
// elsewhere in the export flow — see fetchDcsContentsNames in
// exportWorkflow.ts) for the byte size Gitea's git backend actually has on
// record for the file at `ref`. That size has nothing to do with whatever
// Content-Length (if any) the raw endpoint decided to send, so it is a
// genuinely independent source of truth fetchDcsMasterText can cross-check
// the downloaded bytes against — including in the no-Content-Length case.
export async function dcsFileSize(
  env: Env,
  repo: string,
  path: string,
  ref = "master",
): Promise<number | null> {
  const base = (env.DCS_BASE_URL ?? "https://git.door43.org").replace(/\/$/, "");
  const url =
    `${base}/api/v1/repos/${DCS_OWNER}/${encodeURIComponent(repo)}` +
    `/contents/${encodeURIComponent(path)}?ref=${encodeURIComponent(ref)}`;
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (env.DCS_SERVICE_TOKEN) headers.Authorization = `token ${env.DCS_SERVICE_TOKEN}`;
    const r = await fetch(url, { headers });
    if (!r.ok) return null;
    const data = (await r.json()) as { size?: number };
    return typeof data.size === "number" && Number.isFinite(data.size) ? data.size : null;
  } catch {
    return null;
  }
}

// Master-file fetch for the export shrink guards, verified against
// dcsFileSize as well as (when present) Content-Length. Same retry-once,
// null-on-failure shape as fetchText — callers already treat a null master
// fetch as `master_unreadable` and fail closed, so routing a short read
// through the SAME return value (rather than returning the truncated text) is
// what actually closes the blind spot: no new "detail" branch is needed, the
// existing fail-closed path just fires more often.
//
// Deliberately independent of fetchText rather than layered on top of it:
// fetchText only exposes the decoded string, not the raw byte length, and
// re-encoding a decoded string to recover a byte count is lossy in edge cases
// (e.g. a stripped BOM) that would make this comparison unreliable. Fetching
// once here and checking both the header and the API size against the same
// ArrayBuffer keeps the byte count exact.
//
// A caller-supplied `ref` earns `verified: true` only when it is provably an
// immutable revision — a full git commit SHA — not a movable name like
// "master"/"main". Pinning the size lookup AND the raw fetch to the SAME SHA
// (see fetchDcsMasterTextVerified below) is what turns "the bytes we read ==
// the byte count Gitea recorded" into a proof about ONE fixed revision rather
// than two independently-timed reads of a branch that can move between them.
// fileCommitSha — the only source of a real `ref` for a pinned call anywhere
// in this codebase — returns Gitea's full 40-hex-char SHA-1, so that's the
// shape checked for; a bare "master" (or any other branch/tag name) fails
// this check and the fetch stays honestly unverified even if the sizes happen
// to match by coincidence.
function isPinnedCommitSha(ref: string): boolean {
  return /^[0-9a-f]{40}$/i.test(ref);
}

// `verified` (issue #485's third P1 follow-up, PR #501 round 4 codex review):
// true only when BOTH of these hold —
//   (a) `apiSize` — the independent Gitea contents-API byte count — was
//       available for and used by THIS fetch's own check, computed from the
//       exact same apiSize/buffer the loop below already checked (closes the
//       "two separately-timed probes can disagree" gap from the prior
//       follow-up: the verified flag is born inside the one function that
//       performs the check, from the value it used, never from a caller's own
//       separate dcsFileSize() call before or after calling this function);
//   (b) `ref` is a pinned commit SHA, not a movable branch name — closes THIS
//       follow-up's gap: (a) alone only proves the size and the bytes agreed
//       with each other, not that they describe the SAME revision. Without a
//       SHA pin, `dcsFileSize(ref)` and the raw fetch are two independent
//       HTTP calls against a MOVABLE ref — master can advance between them,
//       so `apiSize` can describe a newer/bigger revision than the raw fetch
//       actually returned, and a truncated read of the newer file can still
//       satisfy `byteLength <= apiSize` (or even `===`, if unlucky) purely by
//       coincidence. Pinning `ref` to an exact SHA — and threading that SAME
//       ref into BOTH dcsFileSize() and the raw fetch's URL (dcsRawUrl(...,
//       ref), which previously ignored whatever ref its caller passed and
//       always hit the mutable "branch/master" route regardless) — makes
//       "same byte count, same bytes" a statement about one fixed git blob,
//       at which point exact equality is the correct comparison (a same-
//       revision raw blob can only ever be short from network truncation, not
//       long — see fetchText's gzip-decode note above, which is about the
//       Content-Length header on THIS response, an orthogonal check).
// `ref` is OPTIONAL rather than defaulting to the string "master", and the
// difference is load-bearing rather than stylistic. dcsRawUrl branches on
// whether a ref was SUPPLIED, not on what it says: any truthy ref routes
// through the api/v1 raw endpoint. So defaulting `ref` to "master" here would
// hand dcsRawUrl a truthy ref on EVERY unpinned call and silently move every
// such caller — the export shrink guards when checkMasterFreshness had no SHA
// to offer (no_file / no_watermark), and the HTTP-route reimport, which has no
// SHA resolved at all — off the unauthenticated web raw/branch/master route
// they have always used and onto api/v1, for no benefit: an unpinned "master"
// is exactly the movable ref isPinnedCommitSha refuses to call verified, so
// the switch buys no proof, only a different endpoint. Passing the caller's
// own `undefined` straight through keeps dcsRawUrl's documented contract
// ("no ref → unchanged behavior for existing unpinned callers") true through
// this wrapper too. dcsFileSize still resolves its own "master" default
// below — its URL is ref-aware in every case and always has been, so that one
// genuinely is just a default.
export async function fetchDcsMasterTextVerified(
  env: Env,
  repo: string,
  path: string,
  ref?: string,
): Promise<{ text: string | null; verified: boolean }> {
  const pinned = ref != null && isPinnedCommitSha(ref);
  const url = dcsRawUrl(env, repo, path, ref);
  const apiSize = await dcsFileSize(env, repo, path, ref ?? "master");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(url);
      if (!r.ok) return { text: null, verified: false };
      const buf = await r.arrayBuffer();
      const cl = r.headers.get("content-length");
      const expectedCl = cl == null ? null : Number(cl);
      if (expectedCl != null && Number.isFinite(expectedCl) && buf.byteLength < expectedCl) {
        console.error("fetchDcsMasterText: short read vs Content-Length; retrying", {
          url,
          expectedBytes: expectedCl,
          gotBytes: buf.byteLength,
          attempt,
        });
        continue;
      }
      // The independent check: fires whether or not Content-Length was even
      // present, so it is the part that actually covers the HAB-shaped case.
      // Exact equality, not >=: both sides are now pinned to the same `ref`
      // (see dcsRawUrl/dcsFileSize above), so once `ref` is a genuine commit
      // SHA there is exactly one correct byte count for this blob — anything
      // else, short OR long, means something is wrong (truncation, a proxy
      // rewriting the body, etc.), not a legitimately-different revision.
      if (apiSize != null && buf.byteLength !== apiSize) {
        console.error(
          "fetchDcsMasterText: size mismatch vs Gitea contents-API size; retrying",
          { url, ref, pinned, apiSize, gotBytes: buf.byteLength, attempt },
        );
        continue;
      }
      if (expectedCl == null && apiSize == null) {
        // Neither independent size source was available — completeness is
        // genuinely unverifiable here. Surface it (mirrors fetchText's own
        // no-Content-Length warning) so the condition stays visible even
        // though we cannot act on it further.
        console.warn("fetchDcsMasterText: no Content-Length and no contents-API size; completeness unverified", {
          url,
          gotBytes: buf.byteLength,
        });
      }
      // verified: true only when apiSize was actually available AND checked
      // above (matched exactly), AND ref was a pinned commit SHA rather than
      // a movable branch name — see the comment above this function for why
      // both are required. A Content-Length-only pass, an unpinned ref, or
      // the fully-unverifiable case just warned about are NOT "verified" in
      // the sense a caller can use to trust a body-absent chapter as
      // genuinely emptied (see softDeleteRemovedTsvRows).
      return { text: new TextDecoder("utf-8").decode(buf), verified: pinned && apiSize != null };
    } catch {
      // network error → retry once, then null
    }
  }
  return { text: null, verified: false };
}

// Plain-text convenience wrapper over fetchDcsMasterTextVerified for callers
// (the export shrink guards) that only ever check `raw == null` and don't
// need the verified flag — preserves the original fetchDcsMasterText call
// shape those sites already use. Pass a pinned commit SHA as `ref` whenever
// the caller already has one (e.g. from fileCommitSha / checkMasterFreshness)
// rather than omitting it — an omitted ref reads master's current tip
// unpinned, which stays honestly unverified (see isPinnedCommitSha /
// fetchDcsMasterTextVerified above). `ref` is optional here for the same
// reason it is optional there: forwarding the caller's own `undefined`,
// rather than a "master" default, is what keeps an unpinned caller on the web
// raw route instead of silently rerouting it through api/v1.
export async function fetchDcsMasterText(
  env: Env,
  repo: string,
  path: string,
  ref?: string,
): Promise<string | null> {
  return (await fetchDcsMasterTextVerified(env, repo, path, ref)).text;
}
