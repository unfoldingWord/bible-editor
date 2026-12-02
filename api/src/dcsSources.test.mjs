// Unit tests for fetchText and fetchDcsMasterText (dcsSources.ts) — the
// truncated-fetch transport guards. Stubs global fetch with crafted
// responses. Run from api/:
//   node --experimental-strip-types --no-warnings src/dcsSources.test.mjs
//
// Not a test framework; a failed assert exits non-zero.

import {
  dcsFileSize,
  dcsRawUrl,
  fetchDcsMasterText,
  fetchDcsMasterTextVerified,
  fetchHumanTouchedRefs,
  fetchText,
  fileCommitSha,
  fileHeadCommit,
  LANDING_LEDGER_WALK_MAX,
  listMasterCommitsSince,
} from "./dcsSources.ts";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { LINEAGE_REFINE_MAX_HUMAN_COMMITS } from "./masterLineage.ts";

// A realistic-shaped full commit SHA (40 hex chars) — the only kind of `ref`
// isPinnedCommitSha() (dcsSources.ts) accepts as proof of a single immutable
// revision. Used below to distinguish "pinned" calls from the "master"
// default.
const PINNED_SHA = "1234567890abcdef1234567890abcdef12345678";

function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`  ok: ${msg}`);
}

// A minimal Response stand-in with full control over the content-length header.
function res({ ok = true, body = "", contentLength = undefined }) {
  return {
    ok,
    headers: {
      get: (k) => (k.toLowerCase() === "content-length" ? (contentLength ?? null) : null),
    },
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
  };
}

// A minimal JSON Response stand-in for the Gitea contents API (used by
// dcsFileSize / fetchDcsMasterText).
function jsonRes({ ok = true, body = {} }) {
  return {
    ok,
    headers: { get: () => null },
    json: async () => body,
  };
}

const env = { DCS_BASE_URL: "https://example.test" };

// Queue responses; each fetch() call shifts the next one.
let queue = [];
let calls = 0;
globalThis.fetch = async () => {
  calls++;
  if (queue.length === 0) throw new Error("fetch called more times than queued");
  return queue.shift();
};

// Silence the expected console.error/warn noise so the test output stays clean.
const origError = console.error;
const origWarn = console.warn;
console.error = () => {};
console.warn = () => {};

async function run() {
  // 1. Body matches declared content-length → returned as-is.
  queue = [res({ body: "hello world", contentLength: "11" })];
  calls = 0;
  assert((await fetchText("u")) === "hello world", "exact content-length → body returned");
  assert(calls === 1, "  ...single fetch, no retry");

  // 2. Body shorter than declared content-length → truncated → retry, second
  //    attempt is complete → returns the complete body.
  queue = [
    res({ body: "partial", contentLength: "999" }), // truncated
    res({ body: "the whole file", contentLength: "14" }), // complete
  ];
  calls = 0;
  assert((await fetchText("u")) === "the whole file", "short-vs-declared → retry yields complete body");
  assert(calls === 2, "  ...retried exactly once");

  // 3. Truncated on BOTH attempts → null (never accept a partial body).
  queue = [
    res({ body: "partial", contentLength: "999" }),
    res({ body: "still partial", contentLength: "999" }),
  ];
  calls = 0;
  assert((await fetchText("u")) === null, "short on both attempts → null");
  assert(calls === 2, "  ...two attempts then give up");

  // 4. No content-length at all (the HAB blind spot) → body is returned (the
  //    transport layer can't verify completeness; the reimport row-count gate
  //    is the backstop). The point of this case: a missing header is NOT, by
  //    itself, treated as a transport failure — so we don't break every file
  //    served without content-length.
  queue = [res({ body: "no-length body", contentLength: undefined })];
  calls = 0;
  assert((await fetchText("u")) === "no-length body", "missing content-length → body still returned");
  assert(calls === 1, "  ...no retry on missing content-length alone");

  // 5. Non-OK response → null immediately.
  queue = [res({ ok: false, body: "404", contentLength: "3" })];
  calls = 0;
  assert((await fetchText("u")) === null, "non-ok response → null");
  assert(calls === 1, "  ...no retry on non-ok");

  // 6. Longer-than-declared body (transparent gzip decode) → accepted, NOT
  //    treated as truncation.
  queue = [res({ body: "decoded is longer", contentLength: "5" })];
  calls = 0;
  assert((await fetchText("u")) === "decoded is longer", "longer-than-declared → accepted (gzip case)");

  // ── dcsFileSize ──────────────────────────────────────────────────────────

  // 7. Contents API reports a numeric size → returned as-is.
  queue = [jsonRes({ body: { size: 547000 } })];
  calls = 0;
  assert((await dcsFileSize(env, "en_twl", "twl_PSA.tsv")) === 547000, "dcsFileSize: numeric size returned");
  assert(calls === 1, "  ...single fetch");

  // 8. Contents API 404 → null.
  queue = [jsonRes({ ok: false, body: {} })];
  assert((await dcsFileSize(env, "en_twl", "twl_PSA.tsv")) === null, "dcsFileSize: non-ok → null");

  // 9. Contents API body missing a `size` field → null (never fabricate one).
  queue = [jsonRes({ body: {} })];
  assert((await dcsFileSize(env, "en_twl", "twl_PSA.tsv")) === null, "dcsFileSize: missing size field → null");

  // 10. Network error → null.
  queue = [];
  globalThis.fetch = async () => {
    throw new Error("network down");
  };
  assert((await dcsFileSize(env, "en_twl", "twl_PSA.tsv")) === null, "dcsFileSize: network error → null");
  globalThis.fetch = async () => {
    calls++;
    if (queue.length === 0) throw new Error("fetch called more times than queued");
    return queue.shift();
  };

  // ── fetchDcsMasterText — issue #494 regression ──────────────────────────
  // The defect: a no-Content-Length truncated master fetch used to be
  // accepted as a legitimately smaller master (fetchText has no way to catch
  // it). fetchDcsMasterText must catch it via the independent Gitea
  // contents-API size instead.

  // 11. THE ISSUE #494 CASE: no Content-Length on the raw fetch (the HAB
  //     shape) + a body far shorter than the contents API's recorded size on
  //     the first attempt, complete (and EXACTLY matching apiSize — the round
  //     4 fix compares by exact equality, not >=) on the retry → retried,
  //     then returns the complete body. Before this fix there was no way to
  //     detect this at all; the short body would have been accepted outright.
  queue = [
    jsonRes({ body: { size: 24 } }), // contents API: file is 24 bytes on master
    res({ body: "short", contentLength: undefined }), // raw fetch #1: truncated, no Content-Length
    res({ body: "the complete master body", contentLength: undefined }), // raw fetch #2: complete, exactly 24 bytes
  ];
  calls = 0;
  assert(
    (await fetchDcsMasterText(env, "en_twl", "twl_PSA.tsv")) === "the complete master body",
    "fetchDcsMasterText: no-CL short read vs contents-API size → retried → complete body",
  );
  assert(calls === 3, "  ...one contents-API call + two raw fetches");

  // 12. Same shape, but truncated on BOTH raw attempts → null (fails closed
  //     — the caller (checkTsvShrink / checkUsfmAlignmentShrink) treats null
  //     as master_unreadable and blocks the export, exactly like a network
  //     failure would).
  queue = [
    jsonRes({ body: { size: 20 } }),
    res({ body: "short", contentLength: undefined }),
    res({ body: "short", contentLength: undefined }),
  ];
  calls = 0;
  assert(
    (await fetchDcsMasterText(env, "en_twl", "twl_PSA.tsv")) === null,
    "fetchDcsMasterText: no-CL short read on both attempts vs contents-API size → null (master_unreadable)",
  );
  assert(calls === 3, "  ...gives up after the retry");

  // 13. Complete body, no Content-Length, contents API agrees → accepted in
  //     one raw fetch (no false-positive retry when the body is actually
  //     whole).
  queue = [
    jsonRes({ body: { size: 11 } }), // "hello world" is 11 bytes
    res({ body: "hello world", contentLength: undefined }),
  ];
  calls = 0;
  assert(
    (await fetchDcsMasterText(env, "en_twl", "twl_PSA.tsv")) === "hello world",
    "fetchDcsMasterText: no-CL complete body matching contents-API size → accepted, no retry",
  );
  assert(calls === 2, "  ...one contents-API call + one raw fetch, no retry");

  // 14. Content-Length present and correct, contents API unreachable (null)
  //     → falls back to the Content-Length-only check, same as fetchText.
  //     Confirms the new check never turns a healthy fetch into a false
  //     block when the API happens to be unavailable.
  queue = [jsonRes({ ok: false, body: {} }), res({ body: "hello world", contentLength: "11" })];
  calls = 0;
  assert(
    (await fetchDcsMasterText(env, "en_twl", "twl_PSA.tsv")) === "hello world",
    "fetchDcsMasterText: contents-API unavailable, Content-Length correct → still accepted",
  );

  // 15. Both Content-Length AND contents-API size unavailable → body is
  //     still returned (matches fetchText's documented blind spot when
  //     NEITHER independent signal exists — nothing left to check against).
  queue = [jsonRes({ ok: false, body: {} }), res({ body: "unverifiable body", contentLength: undefined })];
  calls = 0;
  assert(
    (await fetchDcsMasterText(env, "en_twl", "twl_PSA.tsv")) === "unverifiable body",
    "fetchDcsMasterText: neither Content-Length nor contents-API size available → body still returned",
  );

  // 16. Non-ok raw response → null immediately (contents API call still
  //     happens first, but a 404 on the raw endpoint is still a 404).
  queue = [jsonRes({ body: { size: 11 } }), res({ ok: false, body: "404" })];
  calls = 0;
  assert((await fetchDcsMasterText(env, "en_twl", "twl_PSA.tsv")) === null, "fetchDcsMasterText: non-ok raw response → null");
  assert(calls === 2, "  ...no retry on non-ok");

  // ── fetchDcsMasterTextVerified — issue #485 final P1 follow-up ─────────
  // The defect this closes: an EARLIER version of the reimport's own
  // fetchTsvMasterVerified wrapper (bookReimport.ts) made its own SEPARATE
  // dcsFileSize() call, then called fetchDcsMasterText() — which does its
  // OWN, separately-timed, internal dcsFileSize() call — and derived
  // `verified` from ITS OWN probe rather than from whatever
  // fetchDcsMasterText's internal probe actually used to check the returned
  // bytes. Two independent network round trips answering the same "is the
  // size available right now" question can disagree, so `verified: true`
  // could land next to a `raw` whose own completeness check never actually
  // ran. fetchDcsMasterTextVerified fixes this by computing `verified`
  // INSIDE the one function that performs both the fetch and the check, from
  // the exact apiSize/buffer it used — these cases pin that contract.
  //
  // All of 17/18/21 below now pass `PINNED_SHA` as `ref`: verified:true also
  // requires a provably-pinned revision as of the round 4 fix (see 22-23
  // below), so these must supply one to keep testing what they always tested
  // (apiSize-was-checked-and-matched) rather than accidentally start testing
  // the "no SHA" fallback instead.

  // 17. apiSize available and used to validate the returned bytes (after a
  //     retry) → verified: true, paired with the complete body. Exact-equality
  //     match: the "complete" body is EXACTLY apiSize bytes, not merely >=.
  queue = [
    jsonRes({ body: { size: 24 } }),
    res({ body: "short", contentLength: undefined }),
    res({ body: "the complete master body", contentLength: undefined }),
  ];
  calls = 0;
  {
    const r = await fetchDcsMasterTextVerified(env, "en_twl", "twl_PSA.tsv", PINNED_SHA);
    assert(r.text === "the complete master body", "fetchDcsMasterTextVerified: retried body returned");
    assert(r.verified === true, "fetchDcsMasterTextVerified: verified true — apiSize was available, matched exactly, and ref was pinned");
  }

  // 18. Truncated on both attempts → text: null, verified: false (never claim
  //     verified alongside a null body).
  queue = [
    jsonRes({ body: { size: 20 } }),
    res({ body: "short", contentLength: undefined }),
    res({ body: "short", contentLength: undefined }),
  ];
  {
    const r = await fetchDcsMasterTextVerified(env, "en_twl", "twl_PSA.tsv", PINNED_SHA);
    assert(r.text === null, "fetchDcsMasterTextVerified: gives up after retry → text null");
    assert(r.verified === false, "fetchDcsMasterTextVerified: verified false alongside a null body");
  }

  // 19. Content-Length present and correct, but the Gitea contents-API size
  //     was UNAVAILABLE (404/network) → text is still returned (the
  //     Content-Length-only check passed), but verified MUST be false: the
  //     independent positive proof this flag promises never actually ran.
  queue = [jsonRes({ ok: false, body: {} }), res({ body: "hello world", contentLength: "11" })];
  {
    const r = await fetchDcsMasterTextVerified(env, "en_twl", "twl_PSA.tsv", PINNED_SHA);
    assert(r.text === "hello world", "fetchDcsMasterTextVerified: Content-Length-only pass still returns the body");
    assert(
      r.verified === false,
      "fetchDcsMasterTextVerified: verified false — a Content-Length-only pass is NOT the independent proof",
    );
  }

  // 20. Neither Content-Length nor contents-API size available → text still
  //     returned (matches fetchDcsMasterText's documented blind spot), but
  //     verified is unambiguously false.
  queue = [jsonRes({ ok: false, body: {} }), res({ body: "unverifiable body", contentLength: undefined })];
  {
    const r = await fetchDcsMasterTextVerified(env, "en_twl", "twl_PSA.tsv", PINNED_SHA);
    assert(r.text === "unverifiable body", "fetchDcsMasterTextVerified: wholly unverifiable body still returned");
    assert(r.verified === false, "fetchDcsMasterTextVerified: verified false — no independent signal existed at all");
  }

  // 21. apiSize available AND the body matches on the FIRST attempt (no
  //     retry needed) → verified: true. Confirms verified doesn't require a
  //     retry to have happened — just that apiSize was checked at all.
  queue = [jsonRes({ body: { size: 11 } }), res({ body: "hello world", contentLength: undefined })];
  {
    const r = await fetchDcsMasterTextVerified(env, "en_twl", "twl_PSA.tsv", PINNED_SHA);
    assert(r.text === "hello world", "fetchDcsMasterTextVerified: apiSize match on first attempt returns body");
    assert(r.verified === true, "fetchDcsMasterTextVerified: verified true on a clean first-attempt match too");
  }

  // ── round 4 codex re-review of bbb7b25 — the TOCTOU race ────────────────
  // The finding: `apiSize` (dcsFileSize) and the raw fetch were two
  // independently-timed network calls against a MOVABLE ref. If master grows
  // between them, apiSize describes the older/smaller revision while the raw
  // fetch can return the newer/bigger one — a truncated read of that newer
  // file could still coincidentally satisfy the old `>=` check. The fix pins
  // both calls to the SAME ref (dcsRawUrl now honors `ref` instead of
  // silently ignoring it — see the dcsRawUrl cases below) and requires that
  // ref be a genuine commit SHA — not "master" — for `verified: true` to ever
  // be possible. These cases pin that contract.

  // 22. Same apiSize/body shape as case 21 (a clean, matching first attempt)
  //     but WITHOUT a pinned ref (the function's own "master" default) →
  //     verified MUST be false even though the bytes matched exactly. A
  //     size/content match against a MOVABLE ref only proves "these two
  //     requests happened to agree", never "these two requests describe the
  //     same revision" — exactly the gap a mid-sync master push can exploit.
  queue = [jsonRes({ body: { size: 11 } }), res({ body: "hello world", contentLength: undefined })];
  {
    const r = await fetchDcsMasterTextVerified(env, "en_twl", "twl_PSA.tsv"); // no ref → defaults to "master"
    assert(r.text === "hello world", "fetchDcsMasterTextVerified: unpinned ref still returns a matching body");
    assert(
      r.verified === false,
      "fetchDcsMasterTextVerified: verified false on an UNPINNED ref, even though apiSize matched exactly — a same-value match on a movable ref is not a same-revision proof",
    );
  }

  // 23. THE RACE ITSELF, closed: apiSize describes a 20-byte file (the
  //     revision at the moment dcsFileSize ran), but the raw endpoint — on
  //     EVERY attempt — returns a 30-byte body (master grew in between).
  //     Before this fix, the old `<` comparison would have treated 30 >= 20
  //     as "complete" and shipped a verified:true result describing the WRONG
  //     revision's size. The new exact-equality check instead treats this as
  //     a mismatch on both attempts and fails closed (text: null,
  //     verified: false) — it never silently accepts a body that disagrees
  //     with the size it was checked against, pinned ref or not.
  queue = [
    jsonRes({ body: { size: 20 } }), // apiSize: the OLDER, smaller revision
    res({ body: "a".repeat(30), contentLength: undefined }), // raw fetch #1: NEWER, bigger revision
    res({ body: "a".repeat(30), contentLength: undefined }), // raw fetch #2: same (master didn't shrink back)
  ];
  {
    const r = await fetchDcsMasterTextVerified(env, "en_twl", "twl_PSA.tsv", PINNED_SHA);
    assert(r.text === null, "fetchDcsMasterTextVerified: size/content mismatch on every attempt → fails closed, never returns the mismatched body");
    assert(r.verified === false, "fetchDcsMasterTextVerified: verified false — a mismatch can never be verified, pinned ref or not");
  }

  // ── dcsRawUrl — the actual bug the race lived in ────────────────────────
  // Before this fix, dcsRawUrl always hit the web "raw/branch/master" route
  // and IGNORED any `ref` its caller passed — so even a caller that already
  // had a pinned commit SHA in hand could never actually fetch that exact
  // revision's raw content; only dcsFileSize's URL was ref-aware. These pin
  // the fixed contract: no ref → unauthenticated web route (unchanged
  // behavior for existing unpinned callers); a ref → the api/v1 raw endpoint
  // with `?ref=`, the same ref-aware shape dcsFileSize already used.

  // 24. No ref → the original web raw-branch route, unchanged.
  assert(
    dcsRawUrl(env, "en_twl", "twl_PSA.tsv") === "https://example.test/unfoldingWord/en_twl/raw/branch/master/twl_PSA.tsv",
    "dcsRawUrl: no ref → unauthenticated web raw/branch/master route (unchanged)",
  );

  // 25. A pinned ref → the api/v1 raw endpoint, with that exact ref in the
  //     query string — this is what makes it possible for the raw fetch to
  //     actually land on the SAME revision dcsFileSize(ref) already sized.
  assert(
    dcsRawUrl(env, "en_twl", "twl_PSA.tsv", PINNED_SHA) ===
      `https://example.test/api/v1/repos/unfoldingWord/en_twl/raw/twl_PSA.tsv?ref=${PINNED_SHA}`,
    "dcsRawUrl: a ref → the ref-aware api/v1 raw endpoint, not the branch-only web route",
  );

  // ── The EXPORT shrink guards' own call shape ────────────────────────────
  // checkTsvShrink / checkUsfmAlignmentShrink (exportWorkflow.ts) are the two
  // callers that go through the thin `fetchDcsMasterText` wrapper rather than
  // fetchDcsMasterTextVerified — they only ever test `raw == null` and have no
  // use for the `verified` flag. They pass `fresh.masterSha ?? undefined`,
  // where `fresh.masterSha` is checkMasterFreshness's `fileCommitSha` result.
  // exportOne returns early on `!fresh.ok`, so by the time either guard runs
  // that value is either a genuine 40-hex commit SHA (detail "current") or
  // null (detail "no_file"/"no_watermark"/"dry" — nothing to pin to).
  //
  // These cases pin BOTH halves of that contract end-to-end through the
  // wrapper, because the round-4 fix made the fetch strictly stricter (exact
  // byte equality, and a raw route that now actually honors `ref`) and these
  // guards BLOCK the nightly export on a null: a false `master_unreadable`
  // would hold a book back every night. Recorded URLs, not just return
  // values — the whole point of the pin is WHICH revision was read.
  const seenUrls = [];
  const recordingFetch = async (u) => {
    calls++;
    seenUrls.push(u);
    if (queue.length === 0) throw new Error("fetch called more times than queued");
    return queue.shift();
  };
  const plainFetch = globalThis.fetch;
  globalThis.fetch = recordingFetch;

  // 26. The "current" case: a real pinned SHA, master's bytes agree with the
  //     size recorded for THAT SHA → body returned (the guards proceed to
  //     compare rows/alignments), and BOTH round trips name the same SHA.
  queue = [jsonRes({ body: { size: 11 } }), res({ body: "hello world", contentLength: undefined })];
  calls = 0;
  seenUrls.length = 0;
  assert(
    (await fetchDcsMasterText(env, "en_twl", "twl_PSA.tsv", PINNED_SHA)) === "hello world",
    "export shrink guards: a pinned masterSha with agreeing bytes still returns master's body (no false master_unreadable)",
  );
  assert(
    seenUrls[0] === `https://example.test/api/v1/repos/unfoldingWord/en_twl/contents/twl_PSA.tsv?ref=${PINNED_SHA}`,
    "  ...the size lookup is pinned to that exact SHA",
  );
  assert(
    seenUrls[1] === `https://example.test/api/v1/repos/unfoldingWord/en_twl/raw/twl_PSA.tsv?ref=${PINNED_SHA}`,
    "  ...and so is the raw fetch — one revision, read twice, not two reads of a moving branch",
  );

  // 27. Same pinned shape, but the bytes never agree with the pinned size →
  //     null on both attempts. The guards read that as `master_unreadable`
  //     and refuse to publish, which is the intended fail-closed direction:
  //     an unverifiable master must block, never wave a render through.
  queue = [
    jsonRes({ body: { size: 11 } }),
    res({ body: "hello worldXXXX", contentLength: undefined }),
    res({ body: "hello worldXXXX", contentLength: undefined }),
  ];
  calls = 0;
  assert(
    (await fetchDcsMasterText(env, "en_twl", "twl_PSA.tsv", PINNED_SHA)) === null,
    "export shrink guards: a pinned fetch whose bytes disagree with the pinned size → null → master_unreadable → export blocked (fail closed)",
  );

  // 28. The other reachable caller state: freshness had no SHA to offer
  //     (no_file / no_watermark), so `masterSha ?? undefined` leaves `ref`
  //     defaulted. The fetch must stay on the ORIGINAL unauthenticated web
  //     raw route it always used — the stricter pinning must not change
  //     behavior for the callers that have nothing to pin with.
  queue = [jsonRes({ body: { size: 11 } }), res({ body: "hello world", contentLength: undefined })];
  calls = 0;
  seenUrls.length = 0;
  assert(
    (await fetchDcsMasterText(env, "en_twl", "twl_PSA.tsv", undefined)) === "hello world",
    "export shrink guards: a null masterSha still reads master and returns the body, exactly as before the pin",
  );
  assert(
    seenUrls[1] === "https://example.test/unfoldingWord/en_twl/raw/branch/master/twl_PSA.tsv",
    "  ...over the unchanged web raw/branch/master route, never the api/v1 one",
  );

  globalThis.fetch = plainFetch;

  console.error = origError;
  console.warn = origWarn;

  // ── listMasterCommitsSince pagination (issue #540 item 1) ─────────────────
  // Measured against git.door43.org on 2026-08-19: Gitea IGNORES `limit` on the
  // commits endpoint (a 15-commit file returns all 15 for `limit=2`; a
  // 143-commit file returns 50 for `limit=100`) and pages at a fixed 50, but it
  // does send real `X-PageCount` / `X-HasMore` headers. So end-of-history must
  // come from the headers, never from `batch.length < requestedPageSize` — that
  // inference reads a number the server threw away, and with a requested size
  // above 50 it calls page 1 the end of history every time, reporting a
  // `sinceSha` that sits on page 2 as not-in-history forever.
  {
    const commitsRes = (arr, { pageCount = 1, hasMore = undefined, page = 1 } = {}) => ({
      ok: true,
      status: 200,
      headers: {
        get: (k) => {
          const key = k.toLowerCase();
          if (key === "x-pagecount") return String(pageCount);
          if (key === "x-hasmore") return hasMore == null ? null : String(hasMore);
          if (key === "x-page") return String(page);
          return null;
        },
      },
      json: async () => arr,
    });
    const commit = (sha, message, email) => ({
      sha,
      commit: { message, author: { email, name: "x", date: "2026-08-19T00:00:00Z" } },
    });

    // The header-driven multi-page walk: the ancestor sits on page 2, and page 1
    // comes back FULL, so a length-based end-of-history test would still walk on
    // — but a request for more than the server's page size would have stopped.
    {
      const pages = [
        [commit("a", "bible-editor: AMO tq → master (#1)", "b@x"), commit("b", "hand fix", "h@x")],
        [commit("c", "TQ: AMO 1 [q@api.bp-assistant]", "bot@unfoldingword.org"), commit("ancestor", "old", "h@x")],
      ];
      let n = 0;
      globalThis.fetch = async () => commitsRes(pages[n++], { pageCount: 2, page: n });
      const r = await listMasterCommitsSince({}, "en_tq", "tq_AMO.tsv", "ancestor");
      assert(n === 2, "walks onto page 2 to reach an ancestor the first page did not contain");
      assert(r.incomplete === false, "  ...and completes once the ancestor is seen");
      assert(r.commits.length === 3, "  ...returning every commit above it, exclusive of the ancestor");
      assert(r.commits[0].sha === "a" && r.commits[2].sha === "c", "  ...in newest-first order across pages");
    }

    // A FULL last page (batch.length === whatever the server sends) must still
    // terminate when the headers say it is the last one. Length alone cannot
    // tell — this is exactly the shape the old code got wrong.
    {
      let n = 0;
      globalThis.fetch = async () => {
        n++;
        return commitsRes([commit("a", "hand fix", "h@x"), commit("b", "another", "h@x")], { pageCount: 1 });
      };
      const r = await listMasterCommitsSince({}, "en_tq", "tq_AMO.tsv", "never-here");
      assert(n === 1, "a full page that the headers call the last one stops the walk");
      assert(r.incomplete === true, "  ...and an ancestor never seen is incomplete");
      assert(r.incompleteReason === "source_sha_not_in_history", "  ...named as not-in-history, not as 'no human edits'");
    }

    // X-HasMore takes precedence when present.
    {
      let n = 0;
      globalThis.fetch = async () => {
        n++;
        return commitsRes([commit(`s${n}`, "hand fix", "h@x")], { pageCount: 99, hasMore: false });
      };
      const r = await listMasterCommitsSince({}, "en_tq", "tq_AMO.tsv", "never-here");
      assert(n === 1, "X-HasMore:false ends the walk even when X-PageCount claims more");
      assert(r.incompleteReason === "source_sha_not_in_history", "  ...as not-in-history");
    }

    // Neither header present: we cannot tell, so only an EMPTY page stops us —
    // erring toward one wasted fetch rather than a false end-of-history.
    {
      const noHdr = (arr) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => arr });
      const pages = [[commit("a", "hand fix", "h@x")], []];
      let n = 0;
      globalThis.fetch = async () => noHdr(pages[n++] ?? []);
      const r = await listMasterCommitsSince({}, "en_tq", "tq_AMO.tsv", "never-here");
      assert(n === 2, "with no pagination headers, a short page does NOT end the walk");
      assert(r.incompleteReason === "source_sha_not_in_history", "  ...an empty page does");
    }

    // The budget cap is a separate, separately-named outcome from end-of-history.
    {
      let n = 0;
      globalThis.fetch = async () => {
        n++;
        return commitsRes([commit(`s${n}`, "hand fix", "h@x")], { pageCount: 99 });
      };
      const r = await listMasterCommitsSince({}, "en_tq", "tq_AMO.tsv", "never-here", { pageLimit: 2 });
      assert(n === 2, "the page budget bounds the walk");
      assert(r.incompleteReason === "page_cap", "  ...and is reported as page_cap, distinct from not-in-history");
      assert(r.commits.length === 2, "  ...while still reporting what it did walk");
    }

    // Every failure is `incomplete`, never a silent empty range — that is the
    // whole safety property, since downstream an incomplete lineage protects
    // master exactly like a human commit.
    {
      globalThis.fetch = async () => ({ ok: false, status: 502, headers: { get: () => null }, json: async () => [] });
      const r = await listMasterCommitsSince({}, "en_tq", "tq_AMO.tsv", "x");
      assert(r.incomplete === true && r.incompleteReason === "http_502", "a non-ok response is incomplete, named by status");
    }
    {
      globalThis.fetch = async () => { throw new Error("boom"); };
      const r = await listMasterCommitsSince({}, "en_tq", "tq_AMO.tsv", "x");
      assert(r.incomplete === true && r.incompleteReason === "fetch_failed", "a thrown fetch is incomplete");
    }
    {
      globalThis.fetch = async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ not: "an array" }) });
      const r = await listMasterCommitsSince({}, "en_tq", "tq_AMO.tsv", "x");
      assert(r.incomplete === true && r.incompleteReason === "bad_body", "a non-array body is incomplete");
    }
    {
      const r = await listMasterCommitsSince({}, "en_tq", "tq_AMO.tsv", null);
      assert(r.incomplete === true && r.incompleteReason === "no_source_sha", "no boundary at all is incomplete without fetching");
    }

    // ── `fromSha` (issue #692 item 2): resume a walk at a HISTORICAL commit
    // instead of master's live tip — what the gap backfill needs to fill a
    // hole without re-walking everything above it.
    {
      let seenUrl = null;
      globalThis.fetch = async (url) => {
        seenUrl = url;
        return commitsRes([commit("h2", "hand fix", "h@x"), commit("ancestor", "old", "h@x")], { pageCount: 1 });
      };
      const r = await listMasterCommitsSince({}, "en_ult", null, "ancestor", { fromSha: "gapfrom123" });
      assert(new URL(seenUrl).searchParams.get("sha") === "gapfrom123", "`fromSha` replaces `sha=master` in the request");
      assert(r.incomplete === false && r.commits.length === 1, "  ...and the walk otherwise behaves like any other: stops at the boundary");
    }
    {
      // No `fromSha` at all — the default must still be "master", unchanged
      // for every existing caller.
      let seenUrl = null;
      globalThis.fetch = async (url) => {
        seenUrl = url;
        return commitsRes([commit("ancestor", "old", "h@x")], { pageCount: 1 });
      };
      await listMasterCommitsSince({}, "en_ult", null, "ancestor");
      assert(new URL(seenUrl).searchParams.get("sha") === "master", "omitting `fromSha` still walks from master's live tip");
    }

    // ── The WATERMARK bound (#540 item 1). The sync passes master_confirmed_at,
    // not source_sha, because the two are different points in master's history
    // and source_sha is routinely newer — see the "WHICH BOUNDARY" note in
    // dcsSources.ts. A commit hidden between them is exactly the human commit
    // whose absence would unblock an overwrite.
    {
      const at = (iso, sha, message, email) => ({
        sha,
        commit: { message, author: { email, name: "x", date: iso }, committer: { date: iso } },
      });
      const W = Math.floor(Date.parse("2026-08-10T00:00:00Z") / 1000);

      // The whole point: a human commit that sits BELOW source_sha but ABOVE the
      // watermark is inside the range and must be walked to.
      {
        globalThis.fetch = async () =>
          commitsRes(
            [
              at("2026-08-12T00:00:00Z", "s1", "bible-editor: AMO tq → master (#1)", "b@x"),
              at("2026-08-11T00:00:00Z", "s2", "a maintainer's hand fix", "rich@x"),
              at("2026-08-09T00:00:00Z", "s3", "older than the watermark", "rich@x"),
            ],
            { pageCount: 1 },
          );
        const r = await listMasterCommitsSince({}, "en_tq", "tq_AMO.tsv", "s1", { sinceTime: W });
        assert(r.incomplete === false, "a time-bounded walk completes at the first commit older than the watermark");
        assert(r.commits.length === 2, "  ...collecting every commit at or after it");
        assert(r.commits[1].sha === "s2", "  ...INCLUDING one below the sha bound, which is the whole point");
        assert(r.commits.every((c) => c.sha !== "s3"), "  ...and stopping before the one that predates it");
      }

      // The sha bound must not end a time-bounded walk early — that is the
      // defect this parameter exists to close.
      {
        globalThis.fetch = async () =>
          commitsRes(
            [
              at("2026-08-12T00:00:00Z", "s1", "TQ: AMO 5 [q@api.bp-assistant]", "bot@unfoldingword.org"),
              at("2026-08-11T00:00:00Z", "s2", "a maintainer's hand fix", "rich@x"),
              at("2026-08-09T00:00:00Z", "s3", "older", "rich@x"),
            ],
            { pageCount: 1 },
          );
        const r = await listMasterCommitsSince({}, "en_tq", "tq_AMO.tsv", "s1", { sinceTime: W });
        assert(r.commits.length === 2, "the sha is not a stopping point once a time bound is given");
      }

      // Running out of history under a time bound is COMPLETE, not
      // not-in-history: everything the file has is inside the range.
      {
        globalThis.fetch = async () =>
          commitsRes([at("2026-08-12T00:00:00Z", "s1", "hand fix", "rich@x")], { pageCount: 1 });
        const r = await listMasterCommitsSince({}, "en_tq", "tq_AMO.tsv", null, { sinceTime: W });
        assert(r.incomplete === false, "reaching the end of history under a time bound is a complete walk");
        assert(r.commits.length === 1, "  ...having walked everything the file has");
      }

      // An unparseable COMMITTER date is not evidence of having gone far
      // enough. It must fail closed immediately; using the author date or
      // walking onward to a false complete answer would hide coverage loss.
      {
        globalThis.fetch = async () =>
          commitsRes(
            [{
              sha: "bad-time",
              commit: {
                message: "hand fix",
                author: { email: "rich@x", name: "x", date: "2026-08-12T00:00:00Z" },
                committer: { date: "not a date" },
              },
            }],
            { hasMore: true },
          );
        const r = await listMasterCommitsSince({}, "en_tq", "tq_AMO.tsv", null, { sinceTime: W, pageLimit: 2 });
        assert(r.incomplete === true && r.incompleteReason === "commit_committer_time_unknown", "an unreadable committer date fails a time-bounded walk closed");
        assert(r.commits.length === 0, "  ...and does not admit a commit whose landing time is unknown");
      }
      {
        globalThis.fetch = async () =>
          commitsRes(
            [{
              sha: "missing-time",
              commit: {
                message: "hand fix",
                author: { email: "rich@x", name: "x", date: "2026-08-12T00:00:00Z" },
              },
            }],
            { hasMore: false },
          );
        const r = await listMasterCommitsSince({}, "en_tq", "tq_AMO.tsv", null, { sinceTime: W });
        assert(r.incomplete === true && r.incompleteReason === "commit_committer_time_unknown", "a missing committer date also fails closed");
      }
    }
  }

  // A late push can carry an old AUTHOR date but a current COMMITTER date.
  // The ledger window is about when it landed on master, so the committer
  // timestamp must keep it in the range (issue #691).
  {
    const W = 100;
    const at = (sha, authorDate, committerDate) => ({
      sha,
      commit: {
        message: "hand fix",
        author: { email: "h@x", name: "x", date: authorDate },
        committer: { date: committerDate },
      },
    });
    globalThis.fetch = async () => ({
      ok: true,
      headers: { get: (key) => key.toLowerCase() === "x-pagecount" ? "1" : null },
      json: async () => [
        at("late", "1970-01-01T00:00:01Z", "1970-01-01T00:03:20Z"),
        at("old", "1970-01-01T00:00:02Z", "1970-01-01T00:01:00Z"),
      ],
    });
    const r = await listMasterCommitsSince({}, "en_tq", "tq_AMO.tsv", null, { sinceTime: W });
    assert(r.incomplete === false && r.commits.some((c) => c.sha === "late") && !r.commits.some((c) => c.sha === "old"),
      "a backdated author date does not hide a commit whose committer date landed in the window");
  }

  // ── fetchHumanTouchedRefs (issue #557) ────────────────────────────────────
  // Transport only: which URLs it asks for, and that every failure comes back
  // as INCOMPLETE evidence (which downstream means "the file-level answer
  // stands", i.e. master wins — today's behavior). The mapping itself is pure
  // and is tested against the two real richmahn commits in masterLineage.test.mjs.
  {
    const SHA = "82aad43b84ab35ce7139c2e5e47fea0cd5ef41fb";
    const PATH = "24-JER.usfm";
    // A stand-in book: line 4 is verse 2 of chapter 40.
    const USFM = ["\\id JER", "\\c 40", "\\v 1 first", "\\v 2 second", "\\c 41", "\\v 1 other", ""].join("\n");
    const DIFF = [
      `diff --git a/${PATH} b/${PATH}`,
      `--- a/${PATH}`,
      `+++ b/${PATH}`,
      "@@ -4 +4 @@",
      "-\\v 2 old",
      "+\\v 2 second",
      "",
    ].join("\n");

    // url -> response, so the assertions can also check WHAT was asked for.
    let asked = [];
    const PARENT = "1111111111111111111111111111111111111111";
    const serve = (map) => {
      asked = [];
      globalThis.fetch = async (url) => {
        asked.push(String(url));
        for (const [frag, r] of map) if (String(url).includes(frag)) return r();
        throw new Error(`unexpected fetch: ${url}`);
      };
    };
    const commit = (sha) => ({ sha, message: "Fixes USFM", authorEmail: "rich.mahn@unfoldingword.org" });
    const withParent = (sha) => ({ ...commit(sha), parentSha: PARENT });

    {
      serve([
        [`git/commits/${SHA}.diff`, () => res({ body: DIFF, contentLength: DIFF.length })],
        [`raw/${PATH}?ref=${SHA}`, () => res({ body: USFM, contentLength: USFM.length })],
        [`raw/${PATH}?ref=${PARENT}`, () => res({ body: USFM, contentLength: USFM.length })],
      ]);
      const ev = await fetchHumanTouchedRefs(env, "en_ult", PATH, [withParent(SHA)]);
      assert(ev.complete === true, "a mappable human commit yields complete evidence");
      assert(ev.refs.includes("40:2"), "  ...naming the verse its hunk landed in");
      assert(asked.length === 3, "  ...for exactly three subrequests: diff plus both revision sides");
      assert(asked[0].includes(`/git/commits/${SHA}.diff`), "  ...the commit's own diff");
      assert(asked[1].includes(`ref=${SHA}`), "  ...and the new file PINNED to that commit, not master's tip");
    }
    {
      // A moved row has two meaningful refs. Read the old range from the
      // parent revision as well as the new range from the commit revision, so
      // a later move-back cannot make the original human edit disappear from
      // ref-scoped lineage.
      const OLD = ["\\id JER", "\\c 40", "\\v 1 old", ""].join("\n");
      const NEXT = ["\\id JER", "\\c 40", "\\v 2 new", ""].join("\n");
      const movedDiff = [
        `diff --git a/${PATH} b/${PATH}`,
        `--- a/${PATH}`,
        `+++ b/${PATH}`,
        "@@ -3 +3 @@",
        "-\\v 1 old",
        "+\\v 2 new",
        "",
      ].join("\n");
      serve([
        [`git/commits/${SHA}.diff`, () => res({ body: movedDiff, contentLength: movedDiff.length })],
        [`raw/${PATH}?ref=${SHA}`, () => res({ body: NEXT, contentLength: NEXT.length })],
        [`raw/${PATH}?ref=${PARENT}`, () => res({ body: OLD, contentLength: OLD.length })],
      ]);
      const ev = await fetchHumanTouchedRefs(env, "en_ult", PATH, [
        withParent(SHA),
      ]);
      assert(ev.complete === true, "a ref move with a parent revision maps completely");
      assert(ev.refs.includes("40:1") && ev.refs.includes("40:2"), "  ...including both old and new refs");
      assert(asked.length === 3, "  ...fetching the diff plus both pinned revisions");
    }
    {
      // A non-creation hunk without a parent revision cannot identify the old
      // ref. It must not silently narrow the protective file-level answer.
      serve([
        [`git/commits/${SHA}.diff`, () => res({ body: DIFF, contentLength: DIFF.length })],
        [`raw/${PATH}`, () => res({ body: USFM, contentLength: USFM.length })],
      ]);
      const ev = await fetchHumanTouchedRefs(env, "en_ult", PATH, [commit(SHA)]);
      assert(ev.complete === false && ev.reason === "parent_revision_unavailable",
        "a missing parent for an old-side hunk is incomplete, never new-side-only evidence");
    }
    {
      // THE PRODUCTION SHAPE, and the one this file did not cover at first:
      // measured 2026-08-24, Door43 serves `.diff` chunked with NO
      // Content-Length, while the raw endpoint DOES send one. So the diff half
      // of this feature always travels the header-less path, where transport can
      // prove nothing — the diff body's own hunk counts are the proof instead.
      serve([
        [`git/commits/${SHA}.diff`, () => res({ body: DIFF })], // no content-length
        [`raw/${PATH}?ref=${SHA}`, () => res({ body: USFM, contentLength: USFM.length })],
        [`raw/${PATH}?ref=${PARENT}`, () => res({ body: USFM, contentLength: USFM.length })],
      ]);
      const ev = await fetchHumanTouchedRefs(env, "en_ult", PATH, [withParent(SHA)]);
      assert(ev.complete === true, "a header-less diff (production's actual shape) is still mapped");
      assert(ev.refs.includes("40:2"), "  ...to the right verse");
    }
    {
      // ...and a SHORT read of that same header-less response must not become a
      // smaller, confident answer. Transport cannot see it; the hunk counts can.
      const cut = DIFF.split("\n").slice(0, 5).join("\n"); // header + one body line
      // The revision IS served here, deliberately: without the body-count check
      // this call would succeed and return a smaller, confident ref set — the
      // failure being prevented — rather than falling over on a missing fetch.
      serve([
        [`git/commits/${SHA}.diff`, () => res({ body: cut })],
        [`raw/${PATH}`, () => res({ body: USFM, contentLength: USFM.length })],
      ]);
      const ev = await fetchHumanTouchedRefs(env, "en_ult", PATH, [commit(SHA)]);
      assert(ev.complete === false, "a truncated header-less diff is incomplete, not an under-claimed ref set");
      assert(ev.reason === "hunk_body_short", "  ...named as a short hunk body");
      assert(ev.refs.length === 0, "  ...carrying no refs at all");
    }
    {
      // A revision body with no declared length is accepted (transport cannot
      // verify it), but "no header" and "content-length: 0" are different facts
      // and the short-read check must still fire on the second.
      serve([
        [`git/commits/${SHA}.diff`, () => res({ body: DIFF })],
        [`raw/${PATH}?ref=${SHA}`, () => res({ body: USFM })],
        [`raw/${PATH}?ref=${PARENT}`, () => res({ body: USFM })],
      ]);
      const ev = await fetchHumanTouchedRefs(env, "en_ult", PATH, [withParent(SHA)]);
      assert(ev.complete === true, "a header-less revision body is accepted (unverifiable at this layer)");
      serve([
        [`git/commits/${SHA}.diff`, () => res({ body: DIFF })],
        [`raw/${PATH}`, () => res({ body: "", contentLength: String(USFM.length) })],
      ]);
      const short = await fetchHumanTouchedRefs(env, "en_ult", PATH, [commit(SHA)]);
      assert(short.complete === false, "a revision body short of its DECLARED length is still rejected");
      assert(short.reason === "revision_fetch_failed", "  ...as a failed fetch, never as an empty file");

      // A HEADER-LESS revision body cannot be checked by transport at all, so
      // the mapping is what catches a truncated one: a hunk whose lines are no
      // longer in the file it was computed against runs off the end. This is the
      // structural reason the raw half does not need a header either.
      serve([
        [`git/commits/${SHA}.diff`, () => res({ body: DIFF })],
        [`raw/${PATH}`, () => res({ body: USFM.split("\n").slice(0, 2).join("\n") })],
      ]);
      const cutFile = await fetchHumanTouchedRefs(env, "en_ult", PATH, [commit(SHA)]);
      assert(cutFile.complete === false, "a truncated header-less revision body is incomplete");
      assert(cutFile.reason === "hunk_past_end_of_file", "  ...caught by the hunk running past the end of the file");
    }
    {
      // The abbreviated-sha trap, measured on 2026-08-24: the raw endpoint
      // silently serves master's CURRENT tip for a short sha, which would map
      // real hunk numbers onto the wrong bytes. Refused before any fetch.
      serve([]);
      const ev = await fetchHumanTouchedRefs(env, "en_ult", PATH, [commit("82aad43b")]);
      assert(ev.complete === false && ev.reason === "abbreviated_sha", "an abbreviated sha is refused");
      assert(asked.length === 0, "  ...without spending a subrequest");
    }
    {
      serve([[`git/commits/${SHA}.diff`, () => res({ ok: false })]]);
      const ev = await fetchHumanTouchedRefs(env, "en_ult", PATH, [commit(SHA)]);
      assert(ev.complete === false && ev.reason === "diff_fetch_failed", "a failed diff fetch is incomplete");
      assert(asked.length === 1, "  ...and the revision fetch is never attempted");
    }
    {
      serve([
        [`git/commits/${SHA}.diff`, () => res({ body: DIFF, contentLength: DIFF.length })],
        [`raw/${PATH}`, () => res({ ok: false })],
      ]);
      const ev = await fetchHumanTouchedRefs(env, "en_ult", PATH, [commit(SHA)]);
      assert(ev.complete === false && ev.reason === "revision_fetch_failed", "a failed revision fetch is incomplete");
    }
    {
      // A short body against a declared length is a truncated read — the
      // twl_PSA shape. Truncation would shift every line number after the cut.
      serve([
        [`git/commits/${SHA}.diff`, () => res({ body: DIFF, contentLength: DIFF.length })],
        [`raw/${PATH}`, () => res({ body: USFM, contentLength: USFM.length + 5000 })],
      ]);
      const ev = await fetchHumanTouchedRefs(env, "en_ult", PATH, [commit(SHA)]);
      assert(ev.complete === false, "a truncated revision body is incomplete, never mapped");
    }
    {
      // Bigger than the cap: refused on the declared length, before reading.
      serve([[`git/commits/${SHA}.diff`, () => res({ body: DIFF, contentLength: 99_000_000 })]]);
      const ev = await fetchHumanTouchedRefs(env, "en_ult", PATH, [commit(SHA)]);
      assert(ev.complete === false && ev.reason === "diff_fetch_failed", "an oversized diff is refused");
    }
    {
      // TSV routing (issue #607): a .tsv path now maps too, via refsTouchedInTsv
      // instead of refsTouchedInUsfm — dispatched by extension. The mapping
      // itself is pure and is tested against two real richmahn tn_JER.tsv
      // commits in masterLineage.test.mjs; this is transport-only, same as the
      // USFM block above.
      const TSV_PATH = "tn_JER.tsv";
      const TSV = ["Reference\tID\tNote", "40:1\taaaa\tfirst", "40:2\tbbbb\told note", "40:3\tcccc\tthird"].join("\n") + "\n";
      const TSV_DIFF = [
        `diff --git a/${TSV_PATH} b/${TSV_PATH}`,
        `--- a/${TSV_PATH}`,
        `+++ b/${TSV_PATH}`,
        "@@ -3 +3 @@",
        "-40:2\tbbbb\tstale note",
        "+40:2\tbbbb\told note",
        "",
      ].join("\n");
      serve([
        [`git/commits/${SHA}.diff`, () => res({ body: TSV_DIFF, contentLength: TSV_DIFF.length })],
        [`raw/${TSV_PATH}?ref=${SHA}`, () => res({ body: TSV, contentLength: TSV.length })],
        [`raw/${TSV_PATH}?ref=${PARENT}`, () => res({ body: TSV, contentLength: TSV.length })],
      ]);
      const ev = await fetchHumanTouchedRefs(env, "en_tn", TSV_PATH, [withParent(SHA)]);
      assert(ev.complete === true, "a mappable TSV human commit yields complete evidence");
      assert(ev.refs.includes("40:2"), "  ...naming the ref its hunk landed in");
      assert(!ev.refs.includes("40:1") && !ev.refs.includes("40:3"), "  ...and only that ref, not its neighbors");
      assert(asked.length === 3, "  ...for exactly three subrequests: diff plus both revision sides");
      assert(asked[1].includes(`ref=${SHA}`), "  ...the file PINNED to that commit, not master's tip");
    }
    {
      // A path that is neither .usfm nor .tsv is refused outright — there is
      // no mapper for it, so the file-level answer stands.
      serve([]);
      const ev = await fetchHumanTouchedRefs(env, "en_tn", "tn_JER.json", [commit(SHA)]);
      assert(
        ev.complete === false && ev.reason === "unsupported_path",
        "a path with no mapper (neither .usfm nor .tsv) is not narrowed",
      );
      assert(asked.length === 0, "  ...and costs nothing");
    }
    {
      // The subrequest budget: past the bound, fall back to the file-level
      // answer rather than spend two fetches per commit.
      serve([]);
      const many = Array.from({ length: LINEAGE_REFINE_MAX_HUMAN_COMMITS + 1 }, (_, i) =>
        commit(`${i}`.repeat(40).slice(0, 40).replace(/[^0-9a-f]/g, "a")),
      );
      const ev = await fetchHumanTouchedRefs(env, "en_ult", PATH, many);
      assert(ev.complete === false && ev.reason === "too_many_human_commits", "too many human commits to map is incomplete");
      assert(asked.length === 0, "  ...and is refused before any fetch");
    }
    {
      // One bad commit in a window poisons the whole window: the refs we did
      // map are not the whole set of verses a human touched.
      const OTHER = "127cc1f3696994d967fc25fdd28a3a55d111132e";
      serve([
        [`git/commits/${SHA}.diff`, () => res({ body: DIFF, contentLength: DIFF.length })],
        [`git/commits/${OTHER}.diff`, () => res({ ok: false })],
        [`raw/${PATH}`, () => res({ body: USFM, contentLength: USFM.length })],
      ]);
      const ev = await fetchHumanTouchedRefs(env, "en_ult", PATH, [commit(SHA), commit(OTHER)]);
      assert(ev.complete === false, "one unfetchable commit makes the window incomplete");
      assert(ev.refs.length === 0, "  ...and carries no partial ref set");
    }

    // ── Merge commits (issue #1348) ──────────────────────────────────────
    // The EZK UST 48:13 shape, 2026-11-12: a Door43 editor's local
    // "Merge branch 'master'" commit 10881411 has parents [c20a06c5 (his own
    // \b fixes), 3aea90c6 (our export)]. Its `.diff` is taken against the
    // FIRST parent, so it is exactly our export's diff, and mapping it
    // credited every verse our export published to a human. Content the merge
    // holds exactly as our export does is our own render, so for a merge with
    // an export parent in the window only refs that differ from that export
    // are credited. A HUMAN parent's side stays credited (its commits may be
    // outside the window), just as the first-parent diff credited it.
    {
      const EZK = "26-EZK.usfm";
      const MERGE = "1088141100000000000000000000000000000000";
      const HUMAN = "c20a06c500000000000000000000000000000000"; // first parent: a human edit
      const EXPORT = "3aea90c600000000000000000000000000000000"; // second parent: our export
      const BASE = "11c6654a00000000000000000000000000000000";
      const FEATURE = "feed000000000000000000000000000000000000";
      const lines = (over = {}) => {
        const l = ["\\id EZK", "\\c 48", "\\v 1 one", "\\v 2 two", "\\v 3 three", "\\v 4 four", "\\v 5 five", "\\v 6 six", ""];
        for (const [i, v] of Object.entries(over)) l[Number(i)] = v;
        return l.filter((x) => x !== null).join("\n");
      };
      const H = { 3: "\\v 2 two \\b fixed" }; // the human edits 48:2
      const E = { 5: "\\v 4 about 13.5 kilometers" }; // our export edits 48:4
      const BASE_TEXT = lines();
      const HUMAN_TEXT = lines(H);
      const EXPORT_TEXT = lines(E);
      // The merge holds both sides, plus 48:6 changed in the merge itself.
      const MERGE_TEXT = lines({ ...H, ...E, 7: "\\v 6 six merged" });
      const hdr = [`diff --git a/${EZK} b/${EZK}`, `--- a/${EZK}`, `+++ b/${EZK}`];
      // What Door43 serves as the merge's `.diff`: against the first parent,
      // so the export's 48:4 hunk shows up as if the merge authored it.
      const MERGE_DIFF = [...hdr, "@@ -6 +6 @@", "-\\v 4 four", "+\\v 4 about 13.5 kilometers",
        "@@ -8 +8 @@", "-\\v 6 six", "+\\v 6 six merged", ""].join("\n");
      const HUMAN_DIFF = [...hdr, "@@ -4 +4 @@", "-\\v 2 two", "+\\v 2 two \\b fixed", ""].join("\n");
      const mergeCommit = (parents = [HUMAN, EXPORT]) => ({
        sha: MERGE,
        message: "Merge branch 'master' of git.door43.org:unfoldingWord/en_ust",
        authorEmail: "rich.mahn@unfoldingword.org",
        parentSha: parents[0],
        allParentShas: parents,
      });
      const humanCommit = {
        sha: HUMAN,
        message: "Fixes for \\b markers",
        authorEmail: "rich.mahn@unfoldingword.org",
        parentSha: BASE,
        allParentShas: [BASE],
      };
      const OURS = [EXPORT];
      const raw = (sha, body) => [`raw/${EZK}?ref=${sha}`, () => res({ body, contentLength: body.length })];
      // Gitea's blob id for the file at a commit (#1351 confirms an equal
      // merge with it). Read only when the merge's text equals our export's.
      const tree = (sha, blob) => [`git/trees/${sha}`, () => jsonRes({ body: { truncated: false, tree: [{ path: EZK, type: "blob", sha: blob }] } })];
      const SAME_BLOB = "b10b000000000000000000000000000000000000";
      const files = (mergeText = MERGE_TEXT) => [
        tree(MERGE, SAME_BLOB),
        tree(EXPORT, SAME_BLOB),
        [`git/commits/${MERGE}.diff`, () => res({ body: MERGE_DIFF })],
        [`git/commits/${HUMAN}.diff`, () => res({ body: HUMAN_DIFF })],
        raw(MERGE, mergeText),
        raw(HUMAN, HUMAN_TEXT),
        raw(EXPORT, EXPORT_TEXT),
        raw(BASE, BASE_TEXT),
      ];

      {
        serve(files());
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [mergeCommit()], OURS);
        assert(ev.complete === true, "#1348: a merge over our export maps completely");
        assert(!ev.refs.includes("48:4") && !ev.refs.includes("48:3"),
          "  ...and does NOT credit the export's verse (48:4, nor 48:3 sharing its line) to the human merge");
        assert(ev.refs.includes("48:6"), "  ...but credits the verse the merge itself changed (48:6)");
        assert(ev.refs.includes("48:2"), "  ...and the human parent's side (48:2), as the first-parent diff did");
        assert(!asked.some((u) => u.includes(`${MERGE}.diff`)), "  ...without fetching the merge's first-parent diff");
        assert(asked.length === 2, "  ...for two subrequests: the merge's file and our export's");
      }
      {
        // The whole incident window: the human's own commit plus the merge.
        serve(files());
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [mergeCommit(), humanCommit], OURS);
        assert(ev.complete === true, "#1348: a window holding the human commit and the merge maps completely");
        assert(ev.refs.includes("48:2") && ev.refs.includes("48:6"), "  ...crediting the human's edit and the merge's own change");
        assert(!ev.refs.includes("48:4"), "  ...but never the export-only verse (48:4)");
      }
      {
        // A verse the merge DELETED (present in our export, gone in the merge)
        // differs from the export, so it is claimed.
        serve(files(lines({ ...H, ...E, 6: null })));
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [mergeCommit()], OURS);
        assert(ev.complete === true && ev.refs.includes("48:5"), "#1348: a verse the merge deleted is claimed");
      }
      {
        // A merge whose file is byte-identical to our export's adds nothing.
        // Alone in a window, that zero-ref answer is still refused as
        // evidence (no_refs_mapped), like any commit that maps to no verse:
        // the file-level answer stands.
        serve(files(EXPORT_TEXT));
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [mergeCommit()], OURS);
        // #1351 names that answer instead of no_refs_mapped (still not
        // complete); see the shape-2 tests below.
        assert(ev.complete === false && ev.refs.length === 0,
          "#1348: a merge identical to our export adds no refs, and alone it stays fail-closed");
        assert(asked.length === 4, "  ...after two file fetches and (#1351) two blob-id reads");
        serve(files(EXPORT_TEXT));
        const withHuman = await fetchHumanTouchedRefs(env, "en_ust", EZK, [mergeCommit(), humanCommit], OURS);
        assert(withHuman.complete === true && withHuman.refs.includes("48:2") && !withHuman.refs.includes("48:4"),
          "  ...and beside a real human commit, only that commit's refs remain");
      }
      {
        // Any file that cannot be read keeps the fail-closed answer.
        serve([raw(MERGE, MERGE_TEXT), [`raw/${EZK}?ref=${EXPORT}`, () => res({ ok: false })]]);
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [mergeCommit()], OURS);
        assert(ev.complete === false && ev.reason === "parent_revision_fetch_failed",
          "#1348: a failed fetch of our export parent's file is incomplete");
        assert(ev.refs.length === 0, "  ...carrying no partial ref set");
        serve([[`raw/${EZK}?ref=${MERGE}`, () => res({ ok: false })]]);
        const own = await fetchHumanTouchedRefs(env, "en_ust", EZK, [mergeCommit()], OURS);
        assert(own.complete === false && own.reason === "revision_fetch_failed",
          "  ...and so is a failed fetch of the merge's own file");
      }
      {
        // A difference in the book header (before the first \c) cannot be
        // placed on a verse, same as the single-parent mapper.
        serve(files(lines({ ...H, ...E, 0: "\\id EZK merged header" })));
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [mergeCommit()], OURS);
        assert(ev.complete === false && ev.reason === "before_first_chapter",
          "#1348: a change before the first chapter is incomplete");
      }
      {
        // No export parent in the window (none passed, or a merge of two
        // human sides): unchanged first-parent diff path.
        serve(files());
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [mergeCommit()]);
        assert(ev.complete === true && ev.refs.includes("48:4") && ev.refs.includes("48:6"),
          "#1348: a merge with no export parent in the window keeps the first-parent diff answer");
        assert(asked.some((u) => u.includes(`${MERGE}.diff`)), "  ...fetched from the merge's .diff as before");
      }
      {
        // The mirror orientation: a human feature branch merged INTO master
        // after our export, its own commits predating the window. The merge is
        // the only window commit carrying the feature's edit, so it must still
        // be credited (git's full "differ from every parent" rule would drop it).
        const FEATURE_TEXT = lines({ 3: "\\v 2 two feature edit" });
        const mirrorMerge = lines({ 3: "\\v 2 two feature edit", ...E });
        serve([raw(MERGE, mirrorMerge), raw(EXPORT, EXPORT_TEXT), raw(FEATURE, FEATURE_TEXT)]);
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [mergeCommit([EXPORT, FEATURE])], OURS);
        assert(ev.complete === true && ev.refs.includes("48:2"),
          "#1348: a feature branch merged over our export is still credited with the feature's edit");
        assert(!ev.refs.includes("48:4"), "  ...and still not with the export's");
      }
      {
        // TSV: rows are keyed by their Reference column.
        const TP = "tn_JER.tsv";
        const t = (r1, r2, r3) => ["Reference\tID\tNote", `40:1\taaaa\t${r1}`, `40:2\tbbbb\t${r2}`, `40:3\tcccc\t${r3}`].join("\n") + "\n";
        serve([
          [`raw/${TP}?ref=${MERGE}`, () => res({ body: t("human", "export", "merged") })],
          [`raw/${TP}?ref=${EXPORT}`, () => res({ body: t("a", "export", "c") })],
        ]);
        const ev = await fetchHumanTouchedRefs(env, "en_tn", TP, [mergeCommit()], OURS);
        assert(ev.complete === true && ev.refs.includes("40:3") && ev.refs.includes("40:1"),
          "#1348: a TSV merge credits the rows that differ from our export");
        assert(!ev.refs.includes("40:2"), "  ...and not the row our export changed");
      }

      // ── A malformed parent list that still names our export (#1509) ──
      // parentsCheck "malformed": an entry of Gitea's (or the ledger's) parent
      // list was unusable. The ledger keeps such an entry as a bad string, so
      // its length is exact; the live walk drops it, so a third parent may be
      // missing. A dropped parent's content is credited on every fallback (the
      // first-parent `.diff` and the file-level answer credit it too), so the
      // export comparison stays: it is the only one that does not also credit
      // our export's own verses (the #1348 bug).
      {
        // Ledger shape: the bad entry is kept, so the list is provably two.
        serve(files());
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [{ ...mergeCommit(["", EXPORT]), parentsCheck: "malformed" }], OURS);
        assert(ev.complete === true && ev.refs.includes("48:6") && !ev.refs.includes("48:4"),
          "#1509: a malformed two-entry list naming our export is compared against the export");
        assert(!asked.some((u) => u.includes(`${MERGE}.diff`)), "  ...not sent to the first-parent diff");
      }
      {
        // Live shape: a third parent may have been dropped; [HUMAN, EXPORT]
        // survive. Same answer as the well-formed merge.
        serve(files());
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [{ ...mergeCommit(), parentsCheck: "malformed" }], OURS);
        assert(ev.complete === true && ev.refs.includes("48:2") && ev.refs.includes("48:6") && !ev.refs.includes("48:4"),
          "#1509: a malformed list with our export among its survivors keeps the export comparison");
        assert(!asked.some((u) => u.includes(`${MERGE}.diff`)), "  ...without the first-parent diff");
      }
      {
        // Live shape, one survivor: Gitea's [<bad>, {sha: EXPORT}] reads as
        // [EXPORT]. Malformed plus a usable entry proves a merge, and its
        // `.diff` is against the dropped first parent: our export's own diff.
        serve(files());
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK,
          [{ ...mergeCommit([EXPORT]), parentsCheck: "malformed" }], OURS);
        assert(ev.complete === true && ev.refs.includes("48:6"),
          "#1509: a malformed list whose only survivor is our export maps completely");
        assert(!ev.refs.includes("48:4"), "  ...and does NOT credit the export's verse (48:4)");
        assert(!asked.some((u) => u.includes(`${MERGE}.diff`)), "  ...without the first-parent diff");
      }
      {
        // A malformed merge byte-identical to our export is export-equal: that
        // rests on the two files and Gitea's blob ids, not on the parent list.
        serve(files(EXPORT_TEXT));
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK,
          [{ ...mergeCommit(), parentsCheck: "malformed" }, humanCommit], OURS);
        assert(ev.complete === true && ev.refs.includes("48:2") && !ev.refs.includes("48:4"),
          "#1509: a malformed merge identical to our export adds no refs");
      }
      {
        // No change for a well-formed single-parent commit on our export: an
        // ordinary edit, mapped from its `.diff` as before.
        serve(files());
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK,
          [{ ...mergeCommit([EXPORT]), parentsCheck: "complete" }], OURS);
        assert(ev.complete === true, "#1509: a complete single-parent list maps completely");
        assert(asked.some((u) => u.includes(`${MERGE}.diff`)), "  ...from its `.diff`, unchanged");
      }

      // ── Our export is an ANCESTOR of the merge's second parent (#1351) ──
      // Exports land per book. When an editor runs "Merge branch 'master'",
      // the second parent is master's tip at that moment (another book's
      // export, an AI push, a human fix), and this book's export is only an
      // ancestor of it. The merge's first-parent `.diff` then still carries
      // our export's change (48:4). Proof that the export is in the second
      // parent's history, and NOT in the first parent's, comes from one
      // path-scoped commit listing of each parent; any doubt keeps the old
      // first-parent diff (over-crediting, never under-crediting).
      const TIP = "7ee0000000000000000000000000000000000000"; // master's tip: another book's export
      const SINCE = Math.floor(Date.parse("2026-11-12T00:00:00Z") / 1000);
      const gc = (sha, message, date, parents, email = "editor@example.org") => ({
        sha,
        commit: { message, author: { email, name: "n", date }, committer: { date } },
        parents: parents.map((p) => ({ sha: p })),
      });
      const listRes = (body, { hasMore = false } = {}) => ({
        ok: true,
        headers: { get: (k) => (k.toLowerCase() === "x-hasmore" ? String(hasMore) : null) },
        json: async () => body,
      });
      const listing = (from, body, opts) => [`commits?sha=${from}&path=`, () => listRes(body, opts)];
      const exportListed = gc(EXPORT, "bible-editor: EZK ust → master (#4886)", "2026-11-12T19:18:36Z", [BASE]);
      const humanListed = gc(HUMAN, "Fixes for \\b markers", "2026-11-12T19:18:24Z", [BASE], "rich.mahn@unfoldingword.org");
      const ancestorMerge = () => mergeCommit([HUMAN, TIP]);
      const SHAPE1 = { sinceTime: SINCE };
      {
        serve([...files(), listing(TIP, [exportListed]), listing(HUMAN, [humanListed])]);
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [ancestorMerge()], OURS, SHAPE1);
        assert(ev.complete === true, "#1351: a merge whose export is an ancestor of its second parent maps completely");
        assert(!ev.refs.includes("48:4") && !ev.refs.includes("48:3"),
          "  ...and does NOT credit the export's verse (48:4) to the human merge");
        assert(ev.refs.includes("48:6") && ev.refs.includes("48:2"),
          "  ...but credits the merge's own change (48:6) and the human parent's side (48:2)");
        assert(!asked.some((u) => u.includes(`${MERGE}.diff`)), "  ...without fetching the merge's first-parent diff");
        assert(asked.length === 4, "  ...for four subrequests: two parent listings, the merge's file, our export's file");
      }
      {
        // A HUMAN commit on the second-parent side AFTER our export, which the
        // window did not list as a human commit of its own: its edit (48:3)
        // reaches master only through this merge, so the merge keeps it.
        // (48:3, not 48:5: a changed verse line also claims the verse before
        // it, so 48:5 would credit 48:4 for a reason unrelated to this test.)
        const H2 = "4a2d000000000000000000000000000000000000";
        const h2Listed = gc(H2, "Fixes verse 3", "2026-11-12T19:30:00Z", [EXPORT], "someone@example.org");
        const merged = lines({ ...H, ...E, 4: "\\v 3 three fixed on master" });
        serve([...files(merged), listing(H2, [h2Listed, exportListed]), listing(HUMAN, [humanListed])]);
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [mergeCommit([HUMAN, H2])], OURS, SHAPE1);
        assert(ev.complete === true && ev.refs.includes("48:3"),
          "#1351: a human edit on the second-parent side made after our export stays credited");
        assert(!ev.refs.includes("48:4"), "  ...while the export's own verse still is not");
      }
      {
        // A human commit BELOW the chosen export in the second parent's
        // history that is not in the window's human commits: our export may
        // have carried it forward, so comparing against that export could
        // hide it. Keep the old first-parent diff.
        const OLDER = "0e0e000000000000000000000000000000000000";
        const HB = "b0b0000000000000000000000000000000000000";
        serve([
          ...files(),
          listing(TIP, [
            exportListed,
            gc(HB, "Fixes a typo", "2026-11-12T10:00:00Z", [OLDER], "someone@example.org"),
            gc(OLDER, "bible-editor: EZK ust → master (#4884)", "2026-11-12T05:43:25Z", [BASE]),
          ]),
          listing(HUMAN, [humanListed]),
        ]);
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [ancestorMerge()], [EXPORT, OLDER], SHAPE1);
        assert(asked.some((u) => u.includes(`${MERGE}.diff`)) && ev.refs.includes("48:4"),
          "#1351: an unlisted human commit below our export keeps the first-parent diff answer");
      }
      {
        // Our export is in the FIRST parent's history too (a pull request of
        // a branch cut after our export): the first-parent diff does not hold
        // the export's change, so it is already the right answer.
        serve([...files(), listing(TIP, [exportListed]), listing(HUMAN, [humanListed, exportListed])]);
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [ancestorMerge()], OURS, SHAPE1);
        assert(asked.some((u) => u.includes(`${MERGE}.diff`)) && ev.refs.includes("48:4"),
          "#1351: an export in the first parent's history too keeps the first-parent diff answer");
        assert(asked.length === 5, "  ...after five subrequests: two listings, then the diff path's three");
      }
      {
        // An `ours` commit of the window that is NOT in the second parent's
        // history (it landed after the merge) proves nothing.
        serve([...files(), listing(TIP, [gc(TIP, "Fixes markers", "2026-11-12T19:00:00Z", [BASE], "someone@example.org")])]);
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [ancestorMerge()], OURS, SHAPE1);
        assert(asked.some((u) => u.includes(`${MERGE}.diff`)) && ev.refs.includes("48:4"),
          "#1351: an export not in the second parent's history keeps the first-parent diff answer");
        assert(asked.length === 4, "  ...after four subrequests: one listing, then the diff path's three");
      }
      {
        // Every listing failure keeps the old path, and never drops a ref.
        const failures = [
          ["a failed second-parent listing", [[`commits?sha=${TIP}&path=`, () => res({ ok: false })]]],
          ["a second-parent listing that times out", [[`commits?sha=${TIP}&path=`, () => { throw new Error("The operation was aborted due to timeout"); }]]],
          ["a second-parent listing cut short", [listing(TIP, [exportListed], { hasMore: true })]],
          ["a failed first-parent listing", [listing(TIP, [exportListed]), [`commits?sha=${HUMAN}&path=`, () => res({ ok: false })]]],
          ["a first-parent listing cut short", [listing(TIP, [exportListed]), listing(HUMAN, [humanListed], { hasMore: true })]],
        ];
        for (const [what, routes] of failures) {
          serve([...routes, ...files()]);
          const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [ancestorMerge()], OURS, SHAPE1);
          assert(ev.complete === true && ev.refs.includes("48:4") && ev.refs.includes("48:6")
            && asked.some((u) => u.includes(`${MERGE}.diff`)),
            `#1351: ${what} keeps the first-parent diff answer`);
        }
      }
      {
        // No window bound passed (older callers): no listing, old path.
        serve(files());
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [ancestorMerge()], OURS);
        assert(ev.refs.includes("48:4") && !asked.some((u) => u.includes("commits?sha=")),
          "#1351: without a window bound no listing is made and the first-parent diff stands");
      }
      {
        // #1506 item 4: a merge whose parent list came back malformed (an
        // entry may have been dropped) is not a proven two-parent merge here
        // either, as on the #1502 path: no listing, first-parent diff.
        serve([...files(), listing(TIP, [exportListed]), listing(HUMAN, [humanListed])]);
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [{ ...ancestorMerge(), parentsCheck: "malformed" }], OURS, SHAPE1);
        assert(ev.complete === true && ev.refs.includes("48:4") && asked.some((u) => u.includes(`${MERGE}.diff`))
          && !asked.some((u) => u.includes("commits?sha=")),
          "#1351: a merge with a malformed parent list keeps the first-parent diff answer (#1506)");
      }

      // ── No export of ours in the window at all (#1502) ──────────────────
      // `git pull` on a local branch makes "Merge branch 'master'" with the
      // human's own branch as the FIRST parent and master (holding our export,
      // which landed BEFORE the window) as the second. The merge's `.diff` is
      // against the human's branch, so it shows only our export's change
      // (48:4) and hides the human's own edit (48:2), whose commit predates
      // the window and so is not listed on its own. The window has no `ours`
      // commit, so #1351's check never ran.
      const OLD_EXPORT = "0ec0000000000000000000000000000000000000";
      const OLD_HUMAN = "01d0000000000000000000000000000000000000";
      const oldExportListed = gc(OLD_EXPORT, "bible-editor: EZK ust → master (#4800)", "2026-11-11T19:18:36Z", [OLD_HUMAN]);
      // A human commit older than the window, below the export: not a reason to refuse.
      const oldHumanListed = gc(OLD_HUMAN, "Older fix", "2026-11-10T08:00:00Z", [BASE], "someone@example.org");
      // The human's local commit, made before our export and pushed later.
      const localHumanListed = gc(HUMAN, "Fixes for \\b markers", "2026-11-11T10:00:00Z", [BASE], "rich.mahn@unfoldingword.org");
      const pullMerge = () => mergeCommit([HUMAN, TIP]);
      const noOursFiles = () => [...files(), raw(OLD_EXPORT, EXPORT_TEXT)];
      const diffKept = (ev) => ev.complete === true && ev.refs.includes("48:4") && asked.some((u) => u.includes(`${MERGE}.diff`));
      {
        serve([...noOursFiles(), listing(TIP, [oldExportListed, oldHumanListed]), listing(HUMAN, [localHumanListed])]);
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pullMerge()], [], SHAPE1);
        assert(ev.complete === true && ev.refs.includes("48:2"),
          "#1502: a pull merge with our export before the window credits the human's own edit (48:2)");
        assert(!ev.refs.includes("48:4"), "  ...and not our export's verse (48:4)");
        assert(!asked.some((u) => u.includes(`${MERGE}.diff`)), "  ...without the first-parent diff");
        assert(asked.length === 4, "  ...for four subrequests: two parent listings, the merge's file, our export's file");
      }
      {
        // A real book file has more than one page of history, so the
        // unbounded one-page listing is usually cut short. An export before
        // the window in that page is still proven.
        serve([...noOursFiles(), listing(TIP, [oldExportListed, oldHumanListed], { hasMore: true }), listing(HUMAN, [localHumanListed])]);
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pullMerge()], [], SHAPE1);
        assert(ev.complete === true && ev.refs.includes("48:2") && !ev.refs.includes("48:4")
          && !asked.some((u) => u.includes(`${MERGE}.diff`)),
          "#1502: an export before the window in a cut-short second-parent page is still compared against");
      }
      {
        // Everything short of that proof keeps today's first-parent diff.
        const H3 = "4a3d000000000000000000000000000000000000";
        const unprovable = [
          ["no export in the second parent's history",
            [listing(TIP, [gc(TIP, "Fixes markers", "2026-11-12T09:00:00Z", [BASE], "someone@example.org")])]],
          ["a failed second-parent listing", [[`commits?sha=${TIP}&path=`, () => res({ ok: false })]]],
          ["a cut-short second-parent page without an export",
            [listing(TIP, [gc(TIP, "Fixes markers", "2026-11-12T09:00:00Z", [BASE], "someone@example.org")], { hasMore: true })]],
          // Codex review: an export that landed INSIDE the window, newest on a
          // cut-short page, could sit above an in-window human commit on a
          // page never read. It must not be compared against.
          ["an in-window export on a cut-short page", [listing(TIP, [exportListed], { hasMore: true }), listing(HUMAN, [])]],
          ["an in-window export on a complete page", [listing(TIP, [exportListed]), listing(HUMAN, [])]],
          ["the export in the first parent's history too",
            [listing(TIP, [oldExportListed]), listing(HUMAN, [gc(HUMAN, "Fix", "2026-11-11T20:00:00Z", [OLD_EXPORT]), oldExportListed])]],
          ["a first-parent listing cut short",
            [listing(TIP, [oldExportListed]), listing(HUMAN, [gc(HUMAN, "Fix", "2026-11-11T20:00:00Z", [BASE])], { hasMore: true })]],
          ["an unlisted human commit in the window below the export",
            [listing(TIP, [oldExportListed, gc(H3, "Fixes a typo", "2026-11-12T10:00:00Z", [BASE], "someone@example.org")]),
              listing(HUMAN, [localHumanListed])]],
        ];
        for (const [what, routes] of unprovable) {
          serve([...routes, ...noOursFiles()]);
          const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pullMerge()], [], SHAPE1);
          assert(diffKept(ev), `#1502: ${what} keeps the first-parent diff answer`);
        }
      }
      {
        // #1506 item 1 (this case refused before #1506): an AI push ABOVE our
        // export on master's side. Comparing against the export would credit
        // the AI's verse (48:6) as human (#540), so the comparison base moves
        // up to the AI commit itself: its tree holds the AI change and our
        // export, so only the editor's own edit (48:2) differs. Both an AI
        // push inside the window and one between our export and the window.
        const AI = "a1a1000000000000000000000000000000000000";
        const AI_TEXT = lines({ ...E, 7: "\\v 6 six by the AI" });
        const AI_MERGE_TEXT = lines({ ...H, ...E, 7: "\\v 6 six by the AI" });
        for (const [when, date] of [["inside the window", "2026-11-12T08:00:00Z"], ["before the window", "2026-11-11T22:00:00Z"]]) {
          const aiListed = gc(AI, "UST: EZK 48 [v6]", date, [OLD_EXPORT], "bot@unfoldingword.org");
          serve([raw(MERGE, AI_MERGE_TEXT), raw(AI, AI_TEXT), ...noOursFiles(),
            listing(TIP, [aiListed, oldExportListed, oldHumanListed]), listing(HUMAN, [localHumanListed])]);
          const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pullMerge()], [], SHAPE1);
          assert(ev.complete === true && ev.refs.includes("48:2"),
            `#1506: a pull merge with an AI push after our export (${when}) credits the editor's own edit (48:2)`);
          assert(!ev.refs.includes("48:6") && !ev.refs.includes("48:4"), "  ...and neither the AI's verse (48:6) nor our export's (48:4)");
          assert(asked.some((u) => u.includes(`raw/${EZK}?ref=${AI}`)) && !asked.some((u) => u.includes(`raw/${EZK}?ref=${OLD_EXPORT}`))
            && !asked.some((u) => u.includes(`${MERGE}.diff`)),
            "  ...compared against the AI commit, not the export, without the first-parent diff");
          assert(asked.length === 4, "  ...for the same four subrequests as #1502");
        }
        {
          // A pull merge byte-identical to the AI base (an editor who never
          // touched this book pulled master): no human edit, flagged like a
          // merge identical to our export (#1351 shape 2).
          const aiListed = gc(AI, "UST: EZK 48 [v6]", "2026-11-12T08:00:00Z", [OLD_EXPORT], "bot@unfoldingword.org");
          serve([raw(MERGE, AI_TEXT), raw(AI, AI_TEXT), tree(AI, SAME_BLOB), ...noOursFiles(),
            listing(TIP, [aiListed, oldExportListed]), listing(HUMAN, [localHumanListed])]);
          const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pullMerge()], [], SHAPE1);
          assert(ev.complete === false && ev.refs.length === 0 && ev.exportEqualMergesOnly === true,
            "#1506: a pull merge identical to the AI base, alone in the window, is flagged as holding no human edit");
        }
        {
          // Review F1: an AI commit A on a line cut from master BEFORE our
          // export, committed after it, landed on master by a listed human
          // merge M2. By date A sits above our export, but A's tree does not
          // hold it: comparing against A would credit our export's verse
          // (48:4) as human (#540). A's parents do not lead to our export
          // through the listed rows, so refuse.
          const M2 = "4d20000000000000000000000000000000000000";
          const sideAi = gc(AI, "UST: EZK 48 [v6]", "2026-11-12T08:00:00Z", [OLD_HUMAN], "bot@unfoldingword.org");
          const m2Listed = gc(M2, "Merge branch 'ai'", "2026-11-12T09:00:00Z", [OLD_EXPORT, AI], "someone@example.org");
          const m2Diff = [...hdr, "@@ -8 +8 @@", "-\\v 6 six", "+\\v 6 six by the AI", ""].join("\n");
          serve([raw(MERGE, AI_MERGE_TEXT), raw(AI, lines({ 7: "\\v 6 six by the AI" })), ...noOursFiles(),
            listing(TIP, [m2Listed, sideAi, oldExportListed, oldHumanListed]), listing(HUMAN, [localHumanListed]),
            [`git/commits/${M2}.diff`, () => res({ body: m2Diff })], raw(M2, AI_TEXT)]);
          const m2 = { sha: M2, message: "Merge branch 'ai'", authorEmail: "someone@example.org", parentSha: OLD_EXPORT, allParentShas: [OLD_EXPORT] };
          const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pullMerge(), m2], [], SHAPE1);
          assert(diffKept(ev) && !asked.some((u) => u.includes(`raw/${EZK}?ref=${AI}`)),
            "#1506 review F1: an AI commit on a side line (its tree lacks our export) is not compared against");
        }
        // Refusals that keep the first-parent diff (#1506).
        const AI0 = "a1a0000000000000000000000000000000000000";
        const HP = "4a6d000000000000000000000000000000000000";
        const refused = [
          // Two in-window AI pushes: the older one, listed below the base by
          // date, may sit on a side line the base's tree does not hold.
          ["two in-window AI pushes above our export",
            [gc(AI, "UST: EZK 48 [v6]", "2026-11-12T08:00:00Z", [AI0], "bot@unfoldingword.org"),
              gc(AI0, "UST: EZK 48 [v5]", "2026-11-12T07:00:00Z", [OLD_EXPORT], "bot@unfoldingword.org"), oldExportListed]],
          // An unlisted human commit between the AI base and our export: it
          // might have reached master only through this merge.
          ["an unlisted pre-window human commit between the AI push and our export",
            [gc(AI, "UST: EZK 48 [v6]", "2026-11-12T08:00:00Z", [HP], "bot@unfoldingword.org"),
              gc(HP, "Fix", "2026-11-11T22:00:00Z", [OLD_EXPORT], "someone@example.org"), oldExportListed]],
          // No export of ours on the page: nothing proves the AI commit's side
          // is master (an AI branch's tip), and a cut-short page whose last
          // row is in the window proves nothing about the rows below it.
          ["an in-window AI push with no export on a cut-short page",
            [gc(AI, "UST: EZK 48 [v6]", "2026-11-12T08:00:00Z", [BASE], "bot@unfoldingword.org")], { hasMore: true }],
          ["an AI push with no export on a complete page",
            [gc(AI, "UST: EZK 48 [v6]", "2026-11-12T08:00:00Z", [BASE], "bot@unfoldingword.org")]],
        ];
        for (const [what, rows, listOpts] of refused) {
          serve([...noOursFiles(), listing(TIP, rows, listOpts), listing(HUMAN, [localHumanListed])]);
          const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pullMerge()], [], SHAPE1);
          assert(diffKept(ev), `#1506: ${what} keeps the first-parent diff answer`);
        }
      }
      {
        // #1506: a pull request merging an AI-tipped branch into master
        // (first parent = master). Comparing against the AI tip would hide
        // the branch's pre-window human edit (48:2, HB), which the
        // first-parent diff credits: HB is not one of the window's commits,
        // so it refuses (and master's side holds our export too, which would
        // refuse next).
        const PRM = "9e93000000000000000000000000000000000000";
        const MTIP = "a173000000000000000000000000000000000000";
        const AIB = "a1b0000000000000000000000000000000000000";
        const HB = "4b00000000000000000000000000000000000000";
        const prDiff = [...hdr, "@@ -4 +4 @@", "-\\v 2 two", "+\\v 2 two \\b fixed",
          "@@ -8 +8 @@", "-\\v 6 six", "+\\v 6 six by the AI", ""].join("\n");
        serve([
          listing(AIB, [gc(AIB, "UST: EZK 48 [v6]", "2026-11-12T08:00:00Z", [HB], "bot@unfoldingword.org"),
            gc(HB, "Fixes for \\b markers", "2026-11-11T21:00:00Z", [OLD_EXPORT], "someone@example.org"), oldExportListed]),
          listing(MTIP, [gc(MTIP, "Fix verse 1", "2026-11-11T23:00:00Z", [OLD_EXPORT], "someone@example.org"), oldExportListed]),
          [`git/commits/${PRM}.diff`, () => res({ body: prDiff })],
          raw(PRM, lines({ ...H, ...E, 7: "\\v 6 six by the AI" })),
          raw(MTIP, EXPORT_TEXT),
          raw(AIB, lines({ ...H, ...E, 7: "\\v 6 six by the AI" })),
        ]);
        const pr = { sha: PRM, message: "Merge pull request 'ai' (#15) from ai-branch into master", authorEmail: "rich.mahn@unfoldingword.org",
          parentSha: MTIP, allParentShas: [MTIP, AIB] };
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pr], [], SHAPE1);
        assert(ev.complete === true && ev.refs.includes("48:2") && asked.some((u) => u.includes(`${PRM}.diff`)),
          "#1506: a PR merge of an AI-tipped branch is not compared against the AI commit; the first-parent diff stands");
      }
      {
        // An unlisted human commit above our export refuses (it would be the
        // comparison base, and a human base hides its own edit).
        const HA = "a1a1000000000000000000000000000000000000";
        serve([...noOursFiles(), listing(TIP, [gc(HA, "Fix", "2026-11-12T08:00:00Z", [OLD_EXPORT], "someone@example.org"), oldExportListed]),
          listing(HUMAN, [localHumanListed])]);
        const unlisted = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pullMerge()], [], SHAPE1);
        assert(diffKept(unlisted), "#1502: a human commit above our export that the window does not list keeps the first-parent diff answer");
      }
      {
        // A human commit above the export that the window DOES list keeps the
        // export path; its own diff credits its verse (48:6).
        const H4 = "4a4d000000000000000000000000000000000000";
        const h4Text = lines({ ...E, 7: "\\v 6 six merged" });
        const h4Diff = [...hdr, "@@ -8 +8 @@", "-\\v 6 six", "+\\v 6 six merged", ""].join("\n");
        serve([
          ...noOursFiles(),
          listing(TIP, [gc(H4, "Fixes verse 6", "2026-11-12T08:00:00Z", [OLD_EXPORT], "someone@example.org"), oldExportListed]),
          listing(HUMAN, [localHumanListed]),
          [`git/commits/${H4}.diff`, () => res({ body: h4Diff })],
          raw(H4, h4Text),
        ]);
        const h4 = { sha: H4, message: "Fixes verse 6", authorEmail: "someone@example.org", parentSha: OLD_EXPORT, allParentShas: [OLD_EXPORT] };
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pullMerge(), h4], [], SHAPE1);
        assert(ev.complete === true && ev.refs.includes("48:2") && ev.refs.includes("48:6") && !ev.refs.includes("48:4")
          && !asked.some((u) => u.includes(`${MERGE}.diff`)),
          "#1502: a listed in-window human commit above our export keeps the export path");
      }
      {
        // A PR merge of an export BRANCH into master: the branch commit is
        // ours, landed before the window and is absent from master, but it
        // was never on master. Comparing against it would credit master's
        // in-window AI push (48:6). It must not be accepted: first-parent diff.
        const PRM = "9e92000000000000000000000000000000000000";
        const MTIP = "a172000000000000000000000000000000000000";
        const BR_EXPORT = "b4e0000000000000000000000000000000000000";
        const brDiff = [...hdr, "@@ -6 +6 @@", "-\\v 4 four", "+\\v 4 about 13.5 kilometers", ""].join("\n");
        serve([
          listing(BR_EXPORT, [gc(BR_EXPORT, "bible-editor export: EZK ust → EZK-be-Grant_Ailie (export-123)", "2026-11-11T19:00:00Z", [BASE])]),
          listing(MTIP, [gc(MTIP, "UST: EZK 48 [v6]", "2026-11-12T08:00:00Z", [BASE], "bot@unfoldingword.org")]),
          [`git/commits/${PRM}.diff`, () => res({ body: brDiff })],
          raw(PRM, lines({ ...E, 7: "\\v 6 six by the AI" })),
          raw(MTIP, lines({ 7: "\\v 6 six by the AI" })),
          raw(BR_EXPORT, EXPORT_TEXT),
        ]);
        const pr = { sha: PRM, message: "Merge pull request 'bible-editor: EZK ust → master' (#14) from EZK-be-Grant_Ailie into master",
          authorEmail: "rich.mahn@unfoldingword.org", parentSha: MTIP, allParentShas: [MTIP, BR_EXPORT] };
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pr], [], SHAPE1);
        assert(ev.complete === true && !ev.refs.includes("48:6") && asked.some((u) => u.includes(`${PRM}.diff`)),
          "#1502: a branch export (not on master) is not compared against; master's AI verse is not credited");
      }
      {
        // Round 3: an in-window commit of ANY kind listed below the export
        // that the window does not list as human refuses (an AI push here
        // would be credited as human by the comparison).
        const AI2 = "a1a2000000000000000000000000000000000000";
        serve([...noOursFiles(),
          listing(TIP, [oldExportListed, gc(AI2, "UST: EZK 48 [v6]", "2026-11-12T10:00:00Z", [BASE], "bot@unfoldingword.org")]),
          listing(HUMAN, [localHumanListed])]);
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pullMerge()], [], SHAPE1);
        assert(diffKept(ev), "#1502: an in-window AI commit below the export keeps the first-parent diff answer");
      }
      {
        // Round 3: an AI commit on the FIRST parent's side (an AI branch a
        // human pulled master into) would be credited as human by the
        // comparison, even one older than our export. Refuse.
        const AIP = "a1a3000000000000000000000000000000000000";
        serve([...noOursFiles(), listing(TIP, [oldExportListed, oldHumanListed]),
          listing(HUMAN, [localHumanListed, gc(AIP, "UST: EZK 48 [v6]", "2026-11-11T09:00:00Z", [OLD_HUMAN], "bot@unfoldingword.org"), oldHumanListed])]);
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pullMerge()], [], SHAPE1);
        assert(diffKept(ev), "#1502: an AI commit on the first parent's side, older than our export, keeps the first-parent diff answer");
      }
      {
        // A cut-short first-parent page that reaches the point where both
        // sides meet (below the export) is enough: everything above it was
        // human.
        serve([...noOursFiles(), listing(TIP, [oldExportListed, oldHumanListed]),
          listing(HUMAN, [localHumanListed, oldHumanListed], { hasMore: true })]);
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pullMerge()], [], SHAPE1);
        assert(ev.complete === true && ev.refs.includes("48:2") && !ev.refs.includes("48:4")
          && !asked.some((u) => u.includes(`${MERGE}.diff`)),
          "#1502: a cut-short first-parent page that meets the second parent below the export keeps the export path");
      }
      {
        // The two sides meet ABOVE the export (the first parent already
        // merged master past it): the first parent may hold the export, refuse.
        const H5 = "4a5d000000000000000000000000000000000000";
        const h5Listed = gc(H5, "Fixes verse 6", "2026-11-12T08:00:00Z", [OLD_EXPORT], "someone@example.org");
        const h5Diff = [...hdr, "@@ -8 +8 @@", "-\\v 6 six", "+\\v 6 six merged", ""].join("\n");
        serve([...noOursFiles(), listing(TIP, [h5Listed, oldExportListed, oldHumanListed]), listing(HUMAN, [localHumanListed, h5Listed]),
          [`git/commits/${H5}.diff`, () => res({ body: h5Diff })], raw(H5, lines({ ...E, 7: "\\v 6 six merged" }))]);
        const h5 = { sha: H5, message: "Fixes verse 6", authorEmail: "someone@example.org", parentSha: OLD_EXPORT, allParentShas: [OLD_EXPORT] };
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pullMerge(), h5], [], SHAPE1);
        assert(diffKept(ev), "#1502: parents that meet above the export keep the first-parent diff answer");
      }
      {
        // Round 4: a merge whose parent list came back malformed (an entry may
        // have been dropped) is not a proven two-parent merge: no listing,
        // first-parent diff.
        serve([...noOursFiles(), listing(TIP, [oldExportListed, oldHumanListed]), listing(HUMAN, [localHumanListed])]);
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [{ ...pullMerge(), parentsCheck: "malformed" }], [], SHAPE1);
        assert(diffKept(ev) && !asked.some((u) => u.includes("commits?sha=")),
          "#1502: a merge with a malformed parent list keeps the first-parent diff answer");
      }
      {
        // A pull request's merge: first parent = master, second = a feature
        // branch cut after our export (so the export is in both histories).
        // Master's side carries an in-window AI push at 48:6. The first-parent
        // diff shows only the feature's edit (48:2), which is right: crediting
        // 48:6 as human would let the AI text beat a later app edit (#540).
        const PRM = "9e90000000000000000000000000000000000000";
        const MTIP = "a170000000000000000000000000000000000000";
        const FEAT = "fea7000000000000000000000000000000000000";
        const mtipText = lines({ ...E, 7: "\\v 6 six by the AI" });
        const prText = lines({ ...H, ...E, 7: "\\v 6 six by the AI" });
        const prDiff = [...hdr, "@@ -4 +4 @@", "-\\v 2 two", "+\\v 2 two \\b fixed", ""].join("\n");
        serve([
          listing(FEAT, [gc(FEAT, "Fixes for \\b markers", "2026-11-11T21:00:00Z", [OLD_EXPORT]), oldExportListed]),
          listing(MTIP, [gc(MTIP, "ULT: EZK 48:6 [pipeline]", "2026-11-12T08:00:00Z", [OLD_EXPORT], "bot@example.org"), oldExportListed]),
          [`git/commits/${PRM}.diff`, () => res({ body: prDiff })],
          raw(PRM, prText),
          raw(MTIP, mtipText),
        ]);
        const pr = { sha: PRM, message: "Merge pull request 'fixes' (#12) from feature into master", authorEmail: "rich.mahn@unfoldingword.org",
          parentSha: MTIP, allParentShas: [MTIP, FEAT] };
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pr], [], SHAPE1);
        assert(ev.complete === true && ev.refs.includes("48:2"), "#1502: a PR merge still credits the feature branch's edit");
        assert(!ev.refs.includes("48:6"), "  ...and NOT master's in-window AI change (48:6)");
        assert(asked.some((u) => u.includes(`${PRM}.diff`)), "  ...from the first-parent diff");
      }
      {
        // A long-lived feature branch: master moved hundreds of verses since
        // the branch was cut. Comparing the merge against the feature branch
        // would claim every one of them and pass LINEAGE_REF_CAP (200); the
        // first-parent diff claims only the feature's own edit.
        const PRM = "9e91000000000000000000000000000000000000";
        const MTIP = "a171000000000000000000000000000000000000";
        const FEAT = "fea8000000000000000000000000000000000000";
        const big = (feature) => {
          const l = ["\\id EZK", "\\c 48"];
          for (let v = 1; v <= 300; v++) l.push(v === 2 && feature ? "\\v 2 two fixed" : v >= 10 ? `\\v ${v} master ${v}` : `\\v ${v} v${v}`);
          return l.join("\n") + "\n";
        };
        const prDiff = [...hdr, "@@ -4 +4 @@", "-\\v 2 v2", "+\\v 2 two fixed", ""].join("\n");
        serve([
          listing(FEAT, [gc(FEAT, "Fix", "2026-11-01T21:00:00Z", [BASE])]),
          [`git/commits/${PRM}.diff`, () => res({ body: prDiff })],
          raw(PRM, big(true)),
          raw(MTIP, big(false)),
        ]);
        const pr = { sha: PRM, message: "Merge pull request 'old' (#13) from old into master", authorEmail: "rich.mahn@unfoldingword.org",
          parentSha: MTIP, allParentShas: [MTIP, FEAT] };
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pr], [], SHAPE1);
        assert(ev.complete === true && ev.refs.includes("48:2") && ev.refs.length < 5,
          `#1502: a long-lived feature branch's merge stays a complete, narrow answer (got ${ev.reason || ev.refs.length + " refs"})`);
      }

      // ── #1506 item 2: our export landed by a MERGE commit, not a squash ──
      // The second parent's newest `ours` row is then the branch commit B
      // ("bible-editor export: … → EZK-be-…"), which proves nothing about
      // master on its own (#1502 review). Measured read-only on Door43
      // 2026-12-02 (en_ult 0cdf96ea0a): a path-scoped listing shows a merge
      // only when the file differs from BOTH its parents, so Gitea's landing
      // merge X ("Merge pull request 'bible-editor: … → master' (#N) from
      // EZK-be-… into master") is listed only when master also changed the
      // file between B's branch point and the landing (CM here). When it is
      // listed, with B as its real second parent, X is master's own commit
      // holding B, and X (not B) is the comparison base: comparing against B
      // would credit CM's AI verse (48:6) as human (#540).
      {
        const X = "3e30000000000000000000000000000000000000";
        const B = "b4e1000000000000000000000000000000000000";
        const CM = "a1c0000000000000000000000000000000000000";
        const OTHER = "0707000000000000000000000000000000000000";
        const BRANCH = "EZK-be-Grant_Ailie";
        const AI6 = "\\v 6 six by the AI";
        const bListed = gc(B, `bible-editor export: EZK ust → ${BRANCH} (export-123)`, "2026-11-11T19:18:36Z", [OLD_HUMAN]);
        const cmListed = gc(CM, "UST: EZK 48 [v6]", "2026-11-11T19:30:00Z", [OLD_HUMAN], "bot@unfoldingword.org");
        const xListed = (over = {}) => ({
          ...gc(X, `Merge pull request 'bible-editor: EZK ust → master' (#4801) from ${BRANCH} into master`,
            "2026-11-11T20:00:00Z", [CM, B], "rich.mahn@unfoldingword.org"),
          ...over,
        });
        const xFiles = () => [raw(MERGE, lines({ ...H, ...E, 7: AI6 })), raw(X, lines({ ...E, 7: AI6 })), ...noOursFiles()];
        {
          serve([...xFiles(), listing(TIP, [xListed(), cmListed, bListed, oldHumanListed]), listing(HUMAN, [localHumanListed])]);
          const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pullMerge()], [], SHAPE1);
          assert(ev.complete === true && ev.refs.includes("48:2"),
            `#1506 item 2: a pull merge over a merge-landed export credits the editor's own edit (48:2) (got ${ev.reason || ev.refs})`);
          assert(!ev.refs.includes("48:4") && !ev.refs.includes("48:6"), "  ...and neither our export's verse (48:4) nor master's AI verse (48:6)");
          assert(asked.some((u) => u.includes(`raw/${EZK}?ref=${X}`)) && !asked.some((u) => u.includes(`${MERGE}.diff`)),
            "  ...compared against the landing merge, without the first-parent diff");
          assert(asked.length === 4, `  ...for the same four subrequests as #1502 (got ${asked.length})`);
        }
        const xMsg = (m) => xListed({ commit: { ...xListed().commit, message: m } });
        const refused = [
          ["a branch export with no landing merge listed", [cmListed, bListed, oldHumanListed]],
          ["a landing merge whose parents do not hold the branch commit",
            [xListed({ parents: [{ sha: CM }, { sha: OTHER }] }), cmListed, bListed, oldHumanListed]],
          ["a landing merge with the branch commit as its FIRST parent (master merged into the branch)",
            [xListed({ parents: [{ sha: B }, { sha: CM }] }), cmListed, bListed, oldHumanListed]],
          ["a landing merge with three parents",
            [xListed({ parents: [{ sha: CM }, { sha: B }, { sha: OTHER }] }), cmListed, bListed, oldHumanListed]],
          ["a landing merge whose parent list is malformed",
            [xListed({ parents: [{ sha: CM }, { sha: B }, null] }), cmListed, bListed, oldHumanListed]],
          ["a merge of the export branch into a branch other than master",
            [xMsg(`Merge pull request 'bible-editor: EZK ust → master' (#4801) from ${BRANCH} into feature`), cmListed, bListed, oldHumanListed]],
          ["a landing merge from a different branch",
            [xMsg("Merge pull request 'bible-editor: EZK ust → master' (#4801) from EZK-be-Someone into master"), cmListed, bListed, oldHumanListed]],
          ["a landing merge of another book's export",
            [xMsg(`Merge pull request 'bible-editor: JER ust → master' (#4801) from ${BRANCH} into master`), cmListed, bListed, oldHumanListed]],
          ["a human merge that is not a pull request landing",
            [xMsg(`Merge branch '${BRANCH}'`), cmListed, bListed, oldHumanListed]],
          // The chain from an AI base down to the export runs through real
          // parents: an AI push whose parent is the branch commit, not the
          // landing merge, does not hold master's side (CM).
          ["an AI push above the landing merge whose parent is the branch commit",
            [gc(OTHER, "UST: EZK 48 [v3]", "2026-11-11T22:00:00Z", [B], "bot@unfoldingword.org"), xListed(), cmListed, bListed, oldHumanListed]],
          ["a landing merge inside the window",
            [xListed({ commit: { ...xListed().commit, committer: { date: "2026-11-12T08:00:00Z" } } }), cmListed, bListed, oldHumanListed]],
        ];
        for (const [what, rows] of refused) {
          serve([...xFiles(), listing(TIP, rows), listing(HUMAN, [localHumanListed])]);
          const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pullMerge()], [], SHAPE1);
          assert(diffKept(ev) && !asked.some((u) => u.includes(`raw/${EZK}?ref=${X}`)), `#1506 item 2: ${what} keeps the first-parent diff answer`);
        }
        {
          // The first parent holds the branch commit (it pulled the export
          // branch itself): the export is not missing from it. Refuse.
          serve([...xFiles(), listing(TIP, [xListed(), cmListed, bListed, oldHumanListed]),
            listing(HUMAN, [gc(HUMAN, "Fix", "2026-11-11T21:00:00Z", [B]), bListed, oldHumanListed])]);
          const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pullMerge()], [], SHAPE1);
          assert(diffKept(ev), "#1506 item 2: a first parent holding the branch commit keeps the first-parent diff answer");
        }
      }

      // ── #1510: the landing merge is NOT in the file's listing ─────────────
      // The common shape of a merge-landed export: master did not change the
      // file between the branch point and the landing, so the landing merge X
      // equals the branch commit B for this file and Gitea leaves X out of
      // the file's history (measured read-only on Door43 2026-12-02: en_tn
      // tn_AMO.tsv listed from landing merge ee44b878 starts at the branch
      // commit a98b1905). Proof that B reached master comes from the
      // dcs_commits ledger: X, a pull-request landing of the same branch and
      // book with B as its second parent, reached from the pull merge's
      // second parent through recorded parent links. X is the comparison
      // base, as when it is listed. Real SQLite through the real migrations.
      {
        const X = "3e31000000000000000000000000000000000000";
        const B = "b4e2000000000000000000000000000000000000";
        const P1 = "9101000000000000000000000000000000000000"; // master before the landing
        const AIP = "a1d0000000000000000000000000000000000000"; // an AI push on master after the landing
        const OTHER = "0708000000000000000000000000000000000000";
        const BRANCH = "EZK-be-Grant_Ailie";
        const AI6 = "\\v 6 six by the AI";
        const landingMsg = `Merge pull request 'bible-editor: EZK ust → master' (#4802) from ${BRANCH} into master`;
        const bListed = gc(B, `bible-editor export: EZK ust → ${BRANCH} (export-124)`, "2026-11-11T19:18:36Z", [OLD_HUMAN]);
        const aiListed = (parent = X) => gc(AIP, "UST: EZK 48 [v6]", "2026-11-11T22:00:00Z", [parent], "bot@unfoldingword.org");
        const t = (iso) => Math.floor(Date.parse(iso) / 1000);
        const ledgerDb = (rows, { throws = false } = {}) => {
          const d = new DatabaseSync(":memory:");
          const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
          for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) d.exec(readFileSync(join(dir, f), "utf8"));
          const ins = d.prepare(`INSERT INTO dcs_commits (repo, sha, parent_sha, committed_at, message, classification, parent_shas_json)
            VALUES ('en_ust', ?, ?, ?, ?, 'human', ?)`);
          for (const r of rows) ins.run(r.sha, r.parents?.[0] ?? null, r.at, r.message, r.parentsJson !== undefined ? r.parentsJson : JSON.stringify(r.parents));
          return {
            prepare(sql) {
              return {
                bind: (...args) => ({
                  async all() {
                    if (throws) throw new Error("D1 down");
                    return { results: d.prepare(sql).all(...args) };
                  },
                }),
              };
            },
          };
        };
        // Master, newest first: TIP (another book's export) → [AIP →] X → P1;
        // X's second parent is B. Only the rows a walk from TIP should reach.
        const ledgerRows = ({ x = {}, tipParents = [X], withAi = false, extra = [] } = {}) => [
          { sha: TIP, parents: tipParents, at: t("2026-11-11T23:00:00Z"), message: "bible-editor: JER ust → master (#4803)" },
          ...(withAi ? [{ sha: AIP, parents: [X], at: t("2026-11-11T22:00:00Z"), message: "UST: EZK 48 [v6]" }] : []),
          { sha: X, parents: [P1, B], at: t("2026-11-11T20:00:00Z"), message: landingMsg, ...x },
          { sha: P1, parents: [OLD_HUMAN], at: t("2026-11-11T19:00:00Z"), message: "bible-editor: ISA ust → master (#4801)" },
          { sha: B, parents: [OLD_HUMAN], at: t("2026-11-11T19:18:36Z"), message: `bible-editor export: EZK ust → ${BRANCH} (export-124)` },
          ...extra,
        ];
        const withDb = (rows, o) => ({ ...env, DB: ledgerDb(rows, o) });
        // The refusal reason fetchHumanTouchedRefs logs for a pull merge it
        // could not prove (console.log's second argument).
        const withLineageReasons = async (fn) => {
          const reasons = [];
          const orig = console.log;
          console.log = (...a) => {
            if (typeof a[0] === "string" && a[0].startsWith("lineage: merge has no proven export before the window")) reasons.push(a[1]?.reason);
            else orig(...a);
          };
          try {
            return { value: await fn(), reasons };
          } finally {
            console.log = orig;
          }
        };
        const xFiles = (aiOnMaster = false) => [
          raw(MERGE, lines({ ...H, ...E, ...(aiOnMaster ? { 7: AI6 } : {}) })),
          raw(X, lines(E)),
          raw(AIP, lines({ ...E, 7: AI6 })),
          ...noOursFiles(),
        ];
        {
          serve([...xFiles(), listing(TIP, [bListed, oldHumanListed]), listing(HUMAN, [localHumanListed])]);
          const ev = await fetchHumanTouchedRefs(withDb(ledgerRows()), "en_ust", EZK, [pullMerge()], [], SHAPE1);
          assert(ev.complete === true && ev.refs.includes("48:2"),
            `#1510: a pull merge over a merge-landed export whose landing merge is unlisted credits the editor's edit (48:2) (got ${ev.reason || ev.refs})`);
          assert(!ev.refs.includes("48:4"), "  ...and not our export's verse (48:4)");
          assert(asked.some((u) => u.includes(`raw/${EZK}?ref=${X}`)) && !asked.some((u) => u.includes(`${MERGE}.diff`)),
            "  ...compared against the landing merge the ledger proved, without the first-parent diff");
          assert(asked.length === 4, `  ...for the same four Door43 subrequests as #1502 (got ${asked.length})`);
        }
        {
          // An AI push after the landing (its parent is X) is the base: its
          // verse (48:6) is not credited.
          serve([...xFiles(true), listing(TIP, [aiListed(), bListed, oldHumanListed]), listing(HUMAN, [localHumanListed])]);
          const ev = await fetchHumanTouchedRefs(withDb(ledgerRows({ tipParents: [AIP], withAi: true })), "en_ust", EZK, [pullMerge()], [], SHAPE1);
          assert(ev.complete === true && ev.refs.includes("48:2") && !ev.refs.includes("48:4") && !ev.refs.includes("48:6"),
            `#1510: with an AI push after the unlisted landing, only the editor's edit is credited (got ${ev.reason || ev.refs})`);
          assert(asked.some((u) => u.includes(`raw/${EZK}?ref=${AIP}`)), "  ...compared against the AI push");
        }
        // Every doubt keeps the first-parent diff, as on main.
        const LONE = "1010000000000000000000000000000000000000";
        const refused = [
          ["no ledger (no DB binding)", env],
          ["a ledger read that throws", withDb(ledgerRows(), { throws: true })],
          ["a ledger without the landing merge", withDb(ledgerRows({ tipParents: [P1] }).filter((r) => r.sha !== X))],
          // The landing merge exists, but the pull merge's second parent does
          // not reach it (master's side never held it; B arrived some other way).
          ["a landing merge the second parent does not reach", withDb(ledgerRows({ tipParents: [P1] }))],
          ["a walk broken by a parent list never recorded", withDb(ledgerRows({ extra: [] }).map((r) => (r.sha === TIP ? { ...r, parentsJson: null } : r)))],
          ["a landing merge with no recorded parents", withDb(ledgerRows({ x: { parentsJson: null } }))],
          ["a landing merge with a malformed parent list", withDb(ledgerRows({ x: { parentsJson: JSON.stringify([P1, 7]) } }))],
          ["a landing merge with the branch commit as its FIRST parent", withDb(ledgerRows({ x: { parents: [B, P1] } }))],
          ["a landing merge with three parents", withDb(ledgerRows({ x: { parents: [P1, B, OTHER] } }))],
          ["a landing merge whose second parent is not the branch commit (branch updated from master)", withDb(ledgerRows({ x: { parents: [P1, OTHER] } }))],
          ["a landing merge from a different branch",
            withDb(ledgerRows({ x: { message: "Merge pull request 'bible-editor: EZK ust → master' (#4802) from EZK-be-Someone into master" } }))],
          ["a landing merge of another book's export",
            withDb(ledgerRows({ x: { message: `Merge pull request 'bible-editor: JER ust → master' (#4802) from ${BRANCH} into master` } }))],
          ["a fork pull request's landing merge",
            withDb(ledgerRows({ x: { message: `Merge pull request 'bible-editor: EZK ust → master' (#4802) from someone:${BRANCH} into master` } }))],
          ["a landing merge inside the window", withDb(ledgerRows({ x: { at: t("2026-11-12T08:00:00Z") } }).map((r) => (r.sha === TIP ? { ...r, at: t("2026-11-12T09:00:00Z") } : r)))],
          ["two landing merges of the same branch commit",
            withDb(ledgerRows({ tipParents: [OTHER, X], extra: [{ sha: OTHER, parents: [LONE, B], at: t("2026-11-11T20:30:00Z"), message: landingMsg }] }))],
        ];
        refused.push(
          // Review round 1: a row on the walk whose parent list holds a
          // non-text or non-sha entry ends its line of the walk, as
          // wellFormedParentsSql would not trust it either. X is reached only
          // through TIP here.
          ["a walk through a parent list with a non-text entry",
            withDb(ledgerRows().map((r) => (r.sha === TIP ? { ...r, parentsJson: JSON.stringify([X, 7]) } : r)))],
          ["a walk through a parent list with an entry that is not a sha",
            withDb(ledgerRows().map((r) => (r.sha === TIP ? { ...r, parentsJson: JSON.stringify([X, "zz"]) } : r)))],
          ["a walk through a parent list that is not an array",
            withDb(ledgerRows().map((r) => (r.sha === TIP ? { ...r, parentsJson: JSON.stringify({ a: X }) } : r)))],
          ["a walk through a parent list that is not JSON",
            withDb(ledgerRows().map((r) => (r.sha === TIP ? { ...r, parentsJson: `[${X}` } : r)))],
        );
        const expectedReason = {
          "no ledger (no DB binding)": "export_not_on_master_ledger_unavailable",
          "a ledger read that throws": "export_not_on_master_ledger_read_failed",
          "a landing merge inside the window": "export_in_window",
          "two landing merges of the same branch commit": "export_not_on_master_ledger_landing_ambiguous",
        };
        for (const [what, e] of refused) {
          serve([...xFiles(), listing(TIP, [bListed, oldHumanListed]), listing(HUMAN, [localHumanListed])]);
          const { value: ev, reasons } = await withLineageReasons(() => fetchHumanTouchedRefs(e, "en_ust", EZK, [pullMerge()], [], SHAPE1));
          const want = expectedReason[what] ?? "export_not_on_master_ledger_landing_not_found";
          assert(diffKept(ev) && !asked.some((u) => u.includes(`raw/${EZK}?ref=${X}`)) && reasons.includes(want),
            `#1510: ${what} keeps the first-parent diff answer (${want}; got ${reasons.join(",")})`);
        }
        {
          // The ledger walk stops at LANDING_LEDGER_WALK_MAX commits: a
          // landing merge further back is not proven.
          const filler = [];
          let prev = X;
          for (let i = 0; i < LANDING_LEDGER_WALK_MAX + 5; i++) {
            const sha = `f${String(i).padStart(39, "0")}`;
            filler.push({ sha, parents: [prev], at: t("2026-11-11T21:00:00Z") + i, message: "UST: other book" });
            prev = sha;
          }
          serve([...xFiles(), listing(TIP, [bListed, oldHumanListed]), listing(HUMAN, [localHumanListed])]);
          const { value: ev, reasons } = await withLineageReasons(() =>
            fetchHumanTouchedRefs(withDb(ledgerRows({ tipParents: [prev], extra: filler })), "en_ust", EZK, [pullMerge()], [], SHAPE1));
          assert(diffKept(ev) && reasons.includes("export_not_on_master_ledger_walk_capped"),
            "#1510: a landing merge past the ledger walk's cap keeps the first-parent diff answer");
        }
        {
          // An AI push above B whose parent is B (not the landing merge) does
          // not hold master's side: the base chain refuses.
          serve([...xFiles(true), listing(TIP, [aiListed(B), bListed, oldHumanListed]), listing(HUMAN, [localHumanListed])]);
          const { value: ev, reasons } = await withLineageReasons(() =>
            fetchHumanTouchedRefs(withDb(ledgerRows({ tipParents: [AIP], withAi: true })), "en_ust", EZK, [pullMerge()], [], SHAPE1));
          assert(ev.complete === true && ev.refs.includes("48:4") && asked.some((u) => u.includes(`${MERGE}.diff`))
            && reasons.includes("base_not_proven_to_hold_export"),
            "#1510: an AI push whose parent is the branch commit keeps the first-parent diff answer");
        }
        {
          // The first parent holds the branch commit (the editor merged the
          // export branch itself): refuse, as for a listed landing.
          serve([...xFiles(), listing(TIP, [bListed, oldHumanListed]),
            listing(HUMAN, [gc(HUMAN, "Fix", "2026-11-11T21:00:00Z", [B]), bListed, oldHumanListed])]);
          const { value: ev, reasons } = await withLineageReasons(() =>
            fetchHumanTouchedRefs(withDb(ledgerRows()), "en_ust", EZK, [pullMerge()], [], SHAPE1));
          assert(diffKept(ev) && reasons.includes("export_in_first_parent"),
            "#1510: a first parent holding the branch commit keeps the first-parent diff answer");
        }
        {
          // The landing merge IS listed, but its listed row does not prove it
          // (a malformed parent list): the ledger's good row does not
          // override the listing's doubt.
          const xBad = { ...gc(X, landingMsg, "2026-11-11T20:00:00Z", [P1, B], "rich.mahn@unfoldingword.org"),
            parents: [{ sha: P1 }, { sha: B }, null] };
          serve([...xFiles(), listing(TIP, [xBad, bListed, oldHumanListed]), listing(HUMAN, [localHumanListed])]);
          const { value: ev, reasons } = await withLineageReasons(() =>
            fetchHumanTouchedRefs(withDb(ledgerRows()), "en_ust", EZK, [pullMerge()], [], SHAPE1));
          assert(diffKept(ev) && reasons.includes("landing_listed_unproven"),
            "#1510: a listed landing merge its own row does not prove keeps the first-parent diff answer");
        }
        {
          // Review round 1 (F2): a listed row dated between the branch commit
          // and the landing merge (an AI push on master before the landing,
          // CM). The proven landing merge is spliced in date order ABOVE it,
          // so it is the base and CM sits below it: CM is in the landing
          // merge's tree, which the comparison reads, so CM's verse (48:6) is
          // not credited, and neither is our export's (48:4).
          const CM = "a1c1000000000000000000000000000000000000";
          const cmListed = gc(CM, "UST: EZK 48 [v6]", "2026-11-11T19:30:00Z", [P1], "bot@unfoldingword.org");
          serve([raw(MERGE, lines({ ...H, ...E, 7: AI6 })), raw(X, lines({ ...E, 7: AI6 })), ...noOursFiles(),
            listing(TIP, [cmListed, bListed, oldHumanListed]), listing(HUMAN, [localHumanListed])]);
          const ev = await fetchHumanTouchedRefs(withDb(ledgerRows()), "en_ust", EZK, [pullMerge()], [], SHAPE1);
          assert(ev.complete === true && ev.refs.includes("48:2") && !ev.refs.includes("48:4") && !ev.refs.includes("48:6"),
            `#1510: a listed row dated between the branch commit and the landing merge sits below the spliced landing (got ${ev.reason || ev.refs})`);
          assert(asked.some((u) => u.includes(`raw/${EZK}?ref=${X}`)) && !asked.some((u) => u.includes(`raw/${EZK}?ref=${CM}`)),
            "  ...and the landing merge, not that row, is the comparison base");
        }
      }

      // ── #1506 item 3: a human branch deeper than one listing page ─────────
      // A `git pull` merge of a local branch cut long ago: master's side has
      // more than a page (50) of this file's commits since the branch point,
      // so the first parent's walk reaches shared history (an old AI push,
      // OLD_AI) that the second parent's first page does not hold. Before,
      // that refused (non_human_on_first_parent / meeting point unseen). Now
      // ONE more page of the listing that ran out is read, only on that path.
      {
        const OLD_AI = "a10d000000000000000000000000000000000000";
        const OLD_H2 = "02d0000000000000000000000000000000000000";
        const IN_WIN = "1a1a000000000000000000000000000000000000";
        const oldAiListed = gc(OLD_AI, "UST: EZK 48 [v5]", "2026-11-09T12:00:00Z", [BASE], "bot@unfoldingword.org");
        const oldH2Listed = gc(OLD_H2, "Older fix 2", "2026-11-09T08:00:00Z", [BASE], "someone@example.org");
        const page = (from, n, body, opts) => [`commits?sha=${from}&path=${encodeURIComponent(EZK)}&page=${n}&`, () => listRes(body, opts)];
        const more = { hasMore: true };
        const deepOk = [
          ["the walk reaches an old AI push held only by the second parent's page 2",
            [page(TIP, 1, [oldExportListed, oldHumanListed], more), page(TIP, 2, [oldAiListed, oldH2Listed], more),
              page(HUMAN, 1, [localHumanListed, oldAiListed, oldH2Listed], more)],
            `sha=${TIP}&path=${encodeURIComponent(EZK)}&page=2&`],
          ["the meeting point (a human commit) is on the second parent's page 2",
            [page(TIP, 1, [oldExportListed, oldHumanListed], more), page(TIP, 2, [oldH2Listed], more),
              page(HUMAN, 1, [localHumanListed, oldH2Listed], more)],
            `sha=${TIP}&path=${encodeURIComponent(EZK)}&page=2&`],
          ["the meeting point is on the first parent's page 2 (a long branch, master's page complete)",
            [page(TIP, 1, [oldExportListed, oldHumanListed]),
              page(HUMAN, 1, [localHumanListed], more), page(HUMAN, 2, [oldHumanListed], more)],
            `sha=${HUMAN}&path=${encodeURIComponent(EZK)}&page=2&`],
        ];
        for (const [what, routes, extra] of deepOk) {
          serve([...routes, ...noOursFiles()]);
          const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pullMerge()], [], SHAPE1);
          assert(ev.complete === true && ev.refs.includes("48:2") && !ev.refs.includes("48:4") && !asked.some((u) => u.includes(`${MERGE}.diff`)),
            `#1506 item 3: ${what}: the editor's own edit is credited (got ${ev.reason || ev.refs})`);
          assert(asked.length === 5 && asked.some((u) => u.includes(extra)), `  ...for one extra page read (got ${asked.length})`);
        }
        const deepRefused = [
          ["page 2 of the second parent still does not hold the shared row",
            [page(TIP, 1, [oldExportListed, oldHumanListed], more), page(TIP, 2, [oldH2Listed], more),
              page(HUMAN, 1, [localHumanListed, oldAiListed], more)], 3],
          // A row newer than the second parent's oldest listed row cannot be
          // on its next page (date order): no read, as before #1506 item 3.
          ["a non-human first-parent row newer than the second parent's page",
            [page(TIP, 1, [oldExportListed, oldHumanListed], more),
              page(HUMAN, 1, [localHumanListed, gc(IN_WIN, "UST: EZK 48 [v6]", "2026-11-11T12:00:00Z", [BASE], "bot@unfoldingword.org")], more)], 2],
          ["a complete second-parent listing (no page to read)",
            [page(TIP, 1, [oldExportListed, oldHumanListed]), page(HUMAN, 1, [localHumanListed, oldAiListed], more)], 2],
          ["a failed page-2 read",
            [page(TIP, 1, [oldExportListed, oldHumanListed], more), [`sha=${TIP}&path=${encodeURIComponent(EZK)}&page=2&`, () => res({ ok: false })],
              page(HUMAN, 1, [localHumanListed, oldAiListed], more)], 3],
          ["an unlisted in-window commit on the second parent's page 2",
            [page(TIP, 1, [oldExportListed, oldHumanListed], more),
              page(TIP, 2, [gc(IN_WIN, "UST: EZK 48 [v3]", "2026-11-12T09:00:00Z", [BASE], "bot@unfoldingword.org"), oldAiListed], more),
              page(HUMAN, 1, [localHumanListed, oldAiListed], more)], 3],
          ["a non-human commit only on the first parent's page 2",
            [page(TIP, 1, [oldExportListed, oldHumanListed]),
              page(HUMAN, 1, [localHumanListed], more), page(HUMAN, 2, [oldAiListed, oldHumanListed], more)], 3],
          ["two pages of each side that never meet (no third page is read)",
            [page(TIP, 1, [oldExportListed, oldHumanListed], more), page(TIP, 2, [oldH2Listed], more),
              page(HUMAN, 1, [localHumanListed], more), page(HUMAN, 2, [gc(OLD_AI, "Old fix", "2026-11-08T12:00:00Z", [BASE])], more)], 4],
        ];
        for (const [what, routes, calls] of deepRefused) {
          serve([...routes, ...noOursFiles()]);
          const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [pullMerge()], [], SHAPE1);
          assert(diffKept(ev), `#1506 item 3: ${what} keeps the first-parent diff answer`);
          assert(!asked.some((u) => u.includes("&page=3&")), "  ...and never reads a third page");
          // calls = listing reads; the diff path then adds three.
          assert(asked.length === calls + 3, `  ...after ${calls} listing reads (got ${asked.length - 3})`);
        }
      }

      // ── A merge byte-identical to our export (#1351 shape 2) ──────────────
      // Measured read-only on Door43 2026-11-13: Gitea lists a merge's `files`
      // against its FIRST parent (en_ust 245ed073: the human side touched
      // PSA/LAM/HOS/AMO/MIC/HAB/ZEC, our export side 26-EZK, and the merge
      // lists only 26-EZK). So the ledger matches such a merge to our
      // export's book even though the human never touched it, and that book's
      // file at the merge equals our export's. When EVERY human commit in the
      // window is such a merge, the evidence says so explicitly; it stays
      // `complete: false` so every reader that does not know the flag keeps
      // today's fail-closed answer.
      {
        serve([...files(EXPORT_TEXT), listing(TIP, [exportListed]), listing(HUMAN, [humanListed])]);
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [ancestorMerge()], OURS, SHAPE1);
        assert(ev.complete === false && ev.refs.length === 0 && ev.reason === "export_equal_merges_only"
          && ev.exportEqualMergesOnly === true,
          "#1351: a merge identical to an ancestor export, alone in the window, is flagged export-equal");
        assert(asked.length === 6, "  ...after six subrequests: two listings, two files, two blob ids");
        serve(files(EXPORT_TEXT));
        const direct = await fetchHumanTouchedRefs(env, "en_ust", EZK, [mergeCommit()], OURS);
        assert(direct.complete === false && direct.reason === "export_equal_merges_only" && direct.exportEqualMergesOnly === true,
          "  ...and so is one identical to a direct export parent");
      }
      {
        // Equal TEXTS are not enough to flag the file: two raw reads cut short
        // at the same offset would compare equal. Gitea's blob ids decide.
        serve([tree(EXPORT, "e0e0000000000000000000000000000000000000"), ...files(EXPORT_TEXT)]);
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [mergeCommit()], OURS);
        assert(ev.complete === false && ev.reason === "revision_blob_mismatch" && ev.exportEqualMergesOnly !== true,
          "#1351: equal texts with different blob ids are incomplete (our reads were wrong), unflagged");
        serve([[`git/trees/${MERGE}`, () => jsonRes({ ok: false })], ...files(EXPORT_TEXT)]);
        const unread = await fetchHumanTouchedRefs(env, "en_ust", EZK, [mergeCommit()], OURS);
        assert(unread.complete === false && unread.reason === "no_refs_mapped" && unread.exportEqualMergesOnly !== true,
          "#1351: an unreadable blob id leaves today's no_refs_mapped answer, unflagged");
      }
      {
        // Beside a commit that maps to no verse (a mode change), the window
        // is not proven: today's no_refs_mapped answer, no flag.
        const MODE = "30de000000000000000000000000000000000000";
        const modeDiff = [`diff --git a/${EZK} b/${EZK}`, "old mode 100644", "new mode 100755", ""].join("\n");
        serve([...files(EXPORT_TEXT), [`git/commits/${MODE}.diff`, () => res({ body: modeDiff })]]);
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK,
          [mergeCommit(), { sha: MODE, message: "chmod", authorEmail: "someone@example.org", parentSha: BASE, allParentShas: [BASE] }], OURS);
        assert(ev.complete === false && ev.reason === "no_refs_mapped" && ev.exportEqualMergesOnly !== true,
          "#1351: an export-equal merge beside a zero-hunk commit stays no_refs_mapped, unflagged");
      }
      {
        // Beside any incomplete part, the window stays incomplete, unflagged.
        serve([[`git/commits/${HUMAN}.diff`, () => res({ ok: false })], ...files(EXPORT_TEXT)]);
        const ev = await fetchHumanTouchedRefs(env, "en_ust", EZK, [mergeCommit(), humanCommit], OURS);
        assert(ev.complete === false && ev.reason === "diff_fetch_failed" && ev.exportEqualMergesOnly !== true,
          "#1351: an export-equal merge beside an unreadable commit stays incomplete, unflagged");
      }
    }
  }

  // ── fileHeadCommit / fileCommitSha — issue #748 ─────────────────────────
  // checkMasterFreshness (exportWorkflow.ts) needs master's head commit's
  // message/author, not just its sha, to recognize its own just-merged
  // export PR. fileHeadCommit is the one fetch both fileCommitSha and that
  // recognition now share.
  console.log("\n-- fileHeadCommit / fileCommitSha --");
  // The fetchHumanTouchedRefs block above swaps globalThis.fetch for its own
  // `serve()` router; restore the queue-based stub these tests expect.
  globalThis.fetch = async () => {
    calls++;
    if (queue.length === 0) throw new Error("fetch called more times than queued");
    return queue.shift();
  };
  {
    // A well-formed Gitea commits-list response: sha + commit.message +
    // commit.author.email, same shape listMasterCommitsSince already parses.
    queue = [
      jsonRes({
        body: [
          {
            sha: "b5ccb926aaaa",
            commit: {
              message: "bible-editor: DAN tn → master (#7624)",
              author: { email: "deferredreward@users.noreply.git.door43.org" },
            },
          },
        ],
      }),
    ];
    calls = 0;
    const head = await fileHeadCommit(env, "en_tn", "tn_DAN.tsv");
    assert(head?.sha === "b5ccb926aaaa", "fileHeadCommit: sha parsed");
    assert(head?.message === "bible-editor: DAN tn → master (#7624)", "  ...message parsed");
    assert(head?.authorEmail === "deferredreward@users.noreply.git.door43.org", "  ...author email parsed");
    assert(calls === 1, "  ...single fetch");
  }
  {
    // fileCommitSha delegates to fileHeadCommit and keeps its sha-only
    // contract for its other (pre-existing) callers.
    queue = [jsonRes({ body: [{ sha: "abc123", commit: { message: "msg", author: {} } }] })];
    assert((await fileCommitSha(env, "en_tn", "tn_DAN.tsv")) === "abc123", "fileCommitSha: still sha-only");
  }
  {
    // Empty history / 404 → null, not a throw.
    queue = [jsonRes({ body: [] })];
    assert((await fileHeadCommit(env, "en_tn", "tn_DAN.tsv")) === null, "fileHeadCommit: no commits → null");
  }
  {
    queue = [jsonRes({ ok: false, body: [] })];
    assert((await fileHeadCommit(env, "en_tn", "tn_DAN.tsv")) === null, "fileHeadCommit: non-ok → null");
  }
  {
    globalThis.fetch = async () => {
      throw new Error("network down");
    };
    assert((await fileHeadCommit(env, "en_tn", "tn_DAN.tsv")) === null, "fileHeadCommit: network error → null");
    globalThis.fetch = async () => {
      calls++;
      if (queue.length === 0) throw new Error("fetch called more times than queued");
      return queue.shift();
    };
  }

  console.log(
    "dcsSources/fetchText + fetchDcsMasterText + listMasterCommitsSince + fetchHumanTouchedRefs + fileHeadCommit: all assertions passed",
  );
}

run().catch((e) => {
  console.error = origError;
  console.error("threw:", e);
  process.exit(1);
});
