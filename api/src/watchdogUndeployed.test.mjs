// Tests for scripts/watchdog/undeployed.mjs (issue #1405): the sync
// watchdog's "merged to main but not deployed" report. No git, no network:
// every fixture is inline (subjects are real ones from main). Lives under
// api/src so scripts/run-tests.mjs finds it (`cd api && npm test`). Run alone
// from api/:
//   node --no-warnings src/watchdogUndeployed.test.mjs

import {
  isShaLike,
  parseLabelLookup,
  refsFromSubject,
  undeployedLookupQuery,
  undeployedReport,
} from "../../scripts/watchdog/undeployed.mjs";

function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`  ok: ${msg}`);
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// --- sha validation -----------------------------------------------------
assert(isShaLike("4b47dbf"), "a 7-char short sha is accepted");
assert(isShaLike("f3b9b75a1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f"), "a full sha is accepted");
assert(!isShaLike("unknown"), "vite.config.ts's 'unknown' fallback is not a sha");
assert(!isShaLike("--all"), "an option-looking value never reaches git");
assert(!isShaLike("4b47db"), "6 characters is too short");
assert(!isShaLike(undefined) && !isShaLike(null), "missing is not a sha");

// --- PR and issue numbers from squash-merge subjects --------------------
assert(
  eq(refsFromSubject("Preserve blocks only the AI note writer: a person's Door43 fix reaches a preserved note (#1347) (#1384)"), {
    pr: 1384,
    issues: [1347],
  }),
  "the trailing (#N) is the PR, an earlier one is its issue",
);
assert(
  eq(refsFromSubject("Find/replace: a line break lands before an opener typed with no space (#1380 part 1) (#1393)"), {
    pr: 1393,
    issues: [1380],
  }),
  "an issue ref with trailing words ('(#1380 part 1)') is still found",
);
assert(
  eq(refsFromSubject("A maintainer's side-branch fix merged after our export no longer freezes the nightly stamp (#1353 item 1) (#1390)"), {
    pr: 1390,
    issues: [1353],
  }),
  "'(#1353 item 1)' is found too",
);
assert(eq(refsFromSubject("Hotfix pushed straight to main"), { pr: null, issues: [] }), "a subject with no (#N) has no PR");
assert(eq(refsFromSubject("Fix #12 and #13 (#99)"), { pr: 99, issues: [12, 13] }), "bare #N refs in the title count as issues");

// --- GraphQL lookup: one batched query, parsed into labels --------------
const query = undeployedLookupQuery([1384, 1390], [1347]);
assert(query.includes("p1384:issueOrPullRequest(number:1384)") && query.includes("p1390:issueOrPullRequest(number:1390)"), "query asks for each PR");
assert(query.includes("i1347:issueOrPullRequest(number:1347)"), "query asks for each subject-referenced issue");
assert(query.includes("closingIssuesReferences"), "query asks for each PR's closing issues");
const lookup = parseLabelLookup({
  repository: {
    p1384: {
      number: 1384,
      labels: { nodes: [] },
      closingIssuesReferences: { nodes: [{ number: 1347, labels: { nodes: [{ name: "bug" }, { name: "data-loss" }] } }] },
    },
    p1390: { number: 1390, labels: { nodes: [{ name: "data-loss" }] }, closingIssuesReferences: { nodes: [] } },
    i1347: { number: 1347, labels: { nodes: [{ name: "bug" }, { name: "data-loss" }] } },
    i9999: null,
  },
});
assert(eq(lookup.prs[1384], { labels: [], closes: [1347] }), "PR labels and closing issues are parsed");
assert(eq(lookup.issues[1347], { labels: ["bug", "data-loss"] }), "issue labels are parsed (from either source)");
assert(lookup.issues[9999] === undefined, "a missing issue is skipped, not a crash");

// --- the report ---------------------------------------------------------
const NOW = Date.parse("2026-11-17T22:00:00Z");
const deployed = { commit: "4b47dbf", builtAt: "2026-11-13T21:10:29.899Z" };
const main = { sha: "f3b9b75a1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f", committedAt: "2026-11-17T11:15:30-06:00" };
const commits = [
  // git log order: newest first.
  { sha: "f3b9b75a1c2d", committedAt: "2026-11-17T11:15:30-06:00", subject: "Occurrence lint accepts per-source-verse counts inside bridged verses (#1396) (#1402)" },
  { sha: "38d5a70b1c2d", committedAt: "2026-11-13T16:55:45-06:00", subject: "Preserve blocks only the AI note writer: a person's Door43 fix reaches a preserved note (#1347) (#1384)" },
  { sha: "6afe232b1c2d", committedAt: "2026-11-13T16:18:08-06:00", subject: "Find/replace: a straight quote typed in the Replace box gets the quote-led line placement (#1378) (#1381)" },
];
const noLabels = { prs: { 1402: { labels: [], closes: [1396] }, 1384: { labels: [], closes: [1347] }, 1381: { labels: [], closes: [] } }, issues: { 1347: { labels: ["bug"] } } };

// Behind, nothing labelled: count and oldest age are always reported.
{
  const r = undeployedReport({ deployed, main, relation: { kind: "ancestor" }, commits, lookup: noLabels, now: NOW });
  assert(r.count === 3, "count is every first-parent commit after the deploy");
  assert(r.oldestAt === "2026-11-13T22:18:08.000Z", "oldest undeployed merge is the earliest commit time");
  assert(r.flagged.length === 0 && r.headline === null, "no data-loss label: no headline");
  assert(
    r.deployedLine ===
      "- Deployed: 4b47dbf (built 2026-11-13 21:10 UTC); origin/main f3b9b75 (2026-11-17 17:15 UTC) is 3 merge(s) ahead, oldest undeployed merged 2026-11-13 22:18 UTC (3d 23h ago); data-loss fixes undeployed: none",
    `deployed line names count, oldest age, and data-loss status (got: ${r.deployedLine})`,
  );
  assert(r.lines.length === 3 && r.lines[1] === "- #1384 merged 2026-11-13 22:55 UTC: Preserve blocks only the AI note writer: a person's Door43 fix reaches a preserved note (#1347) (#1384)", "each undeployed merge is listed with its PR and merge time");
}

// The #1384 case: its closing issue carries data-loss.
{
  const labelled = { ...noLabels, prs: { ...noLabels.prs, 1384: { labels: [], closes: [1347] } }, issues: { 1347: { labels: ["bug", "data-loss"] } } };
  const r = undeployedReport({ deployed, main, relation: { kind: "ancestor" }, commits, lookup: labelled, now: NOW });
  assert(eq(r.flagged.map((f) => f.pr), [1384]), "a PR whose closing issue is labelled data-loss is flagged");
  assert(
    r.headline === "**UNDEPLOYED DATA-LOSS FIX: #1384 (via issue #1347), merged 2026-11-13 22:55 UTC (3d 23h ago). Prod still runs 4b47dbf: deploy.**",
    `headline names the PR, how it is labelled, and its age (got: ${r.headline})`,
  );
  assert(r.deployedLine.endsWith("data-loss fixes undeployed: #1384"), "deployed line names the flagged PR");
  assert(r.lines[1].endsWith("**[data-loss]**"), "the flagged merge is marked in the list");
}

// The label on the PR itself, and a custom label name.
{
  const onPr = { ...noLabels, prs: { ...noLabels.prs, 1381: { labels: ["urgent"], closes: [] } } };
  const r = undeployedReport({ deployed, main, relation: { kind: "ancestor" }, commits, lookup: onPr, now: NOW, label: "urgent" });
  assert(eq(r.flagged, [{ pr: 1381, via: "PR", mergedAt: "2026-11-13T22:18:08.000Z" }]), "the label on the PR itself flags it, and the label name is a parameter");
}

// Lookup failed: labels are unknown, never "none"; count and age still come from git.
{
  const r = undeployedReport({ deployed, main, relation: { kind: "ancestor" }, commits, lookup: null, now: NOW });
  assert(r.count === 3, "a failed label lookup does not lose the count");
  assert(r.deployedLine.endsWith("data-loss fixes undeployed: UNKNOWN (label lookup failed)"), "a failed label lookup says unknown, not none");
}

// Lookup partly failed (a number that resolves to nothing nulls its node and
// gh exits 1 with partial data): a PR absent from the lookup is unknown, not none.
{
  const partial = { prs: { 1402: { labels: [], closes: [1396] } }, issues: {} };
  const r = undeployedReport({ deployed, main, relation: { kind: "ancestor" }, commits, lookup: partial, now: NOW });
  assert(
    r.deployedLine.endsWith("data-loss fixes undeployed: UNKNOWN for #1384, #1381 (label lookup incomplete)"),
    `PRs missing from a partial lookup are named as unknown (got: ${r.deployedLine})`,
  );
  const flaggedPartial = { prs: { 1402: { labels: ["data-loss"], closes: [] } }, issues: {} };
  const r2 = undeployedReport({ deployed, main, relation: { kind: "ancestor" }, commits, lookup: flaggedPartial, now: NOW });
  assert(r2.deployedLine.endsWith("data-loss fixes undeployed: #1402; UNKNOWN for #1384, #1381 (label lookup incomplete)"), "flagged and unknown are both named");
}

// Up to date.
{
  const r = undeployedReport({ deployed: { commit: "f3b9b75", builtAt: "2026-11-17T18:00:00Z" }, main, relation: { kind: "same" }, commits: [], lookup: null, now: NOW });
  assert(r.count === 0 && r.headline === null && r.lines.length === 0, "deployed = main: nothing undeployed");
  assert(r.deployedLine === "- Deployed: f3b9b75 (built 2026-11-17 18:00 UTC) = origin/main f3b9b75 (2026-11-17 17:15 UTC); nothing undeployed", `up-to-date line (got: ${r.deployedLine})`);
}

// Deployed from a branch: not an ancestor of main.
{
  const r = undeployedReport({
    deployed: { commit: "abc1234", builtAt: "2026-11-15T10:00:00Z" },
    main,
    relation: { kind: "not-ancestor", mergeBase: "6afe232b1c2d", deployOnly: 2 },
    commits: commits.slice(0, 2),
    lookup: noLabels,
    now: NOW,
  });
  assert(r.count === 2, "a branch deploy counts main's merges since the two split");
  const labelled = { ...noLabels, issues: { 1347: { labels: ["data-loss"] } } };
  const r2 = undeployedReport({ deployed: { commit: "abc1234", builtAt: "2026-11-15T10:00:00Z" }, main, relation: { kind: "not-ancestor", mergeBase: "6afe232b1c2d", deployOnly: 2 }, commits: commits.slice(0, 2), lookup: labelled, now: NOW });
  assert(r2.headline.endsWith("Prod runs abc1234, a branch build: check it carries the fix, else deploy.**"), `branch-deploy headline hedges (got: ${r2.headline})`);
  assert(
    r.deployedLine ===
      "- Deployed: abc1234 (built 2026-11-15 10:00 UTC) is NOT on origin/main f3b9b75 (2026-11-17 17:15 UTC): deployed from a branch carrying 2 commit(s) main lacks. Main has 2 merge(s) since they split at 6afe232, oldest merged 2026-11-13 22:55 UTC (3d 23h ago); they are undeployed unless that branch also carried them; data-loss fixes undeployed: none",
    `branch deploy is said plainly (got: ${r.deployedLine})`,
  );
}

// Unknown to git, or no usable version.json.
{
  const r = undeployedReport({ deployed: { commit: "deadbee", builtAt: "2026-11-15T10:00:00Z" }, main, relation: { kind: "unknown-sha" }, commits: [], lookup: null, now: NOW });
  assert(r.count === null, "an unknown sha has no count");
  assert(
    r.deployedLine === "- Deployed: deadbee (built 2026-11-15 10:00 UTC) is NOT A COMMIT this checkout knows (an unpushed or unfetched branch?); undeployed merges: unknown",
    `unknown sha is said plainly (got: ${r.deployedLine})`,
  );
}
{
  const r = undeployedReport({ deployed: { commit: "unknown", builtAt: "2026-11-15T10:00:00Z" }, main, relation: { kind: "no-version" }, commits: [], lookup: null, now: NOW });
  assert(r.deployedLine === "- Deployed: unknown (version.json gave no usable commit); undeployed merges: unknown", `no version (got: ${r.deployedLine})`);
}
{
  const r = undeployedReport({ deployed: null, main: null, relation: null, commits: [], lookup: null, now: NOW });
  assert(r.deployedLine === "- Deployed: unknown (version.json gave no usable commit); undeployed merges: unknown", "nothing gathered at all: unknown");
}

console.log("watchdogUndeployed: all passed");
