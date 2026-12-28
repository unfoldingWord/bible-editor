// Tests for scripts/watchdog/undeployedFixes.mjs (issue #1405): the sync
// watchdog's "merged data-loss fix not yet deployed" check. No network: the
// deployed commit, the merged PR list and the ancestry answers are injected.
// Run alone from api/:
//   node --experimental-strip-types --no-warnings src/watchdogUndeployedFixes.test.mjs

import {
  collectUndeployedFixes,
  fetchDeployedVersion,
  findUndeployedFixes,
  formatAge,
  mergeShaInDeploy,
  PR_LIMIT,
  undeployedLines,
} from "../../scripts/watchdog/undeployedFixes.mjs";
import * as watchdog from "../../scripts/watchdog/undeployedFixes.mjs";

function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`  ok: ${msg}`);
}

const NOW = Date.parse("2026-11-17T12:00:00Z");
const pr1384 = { number: 1384, title: "Preserve blocks only the AI note writer", url: "https://x/pull/1384", mergedAt: "2026-11-13T22:55:45Z", mergeSha: "38d5a70" };
const older = { number: 1100, title: "An older fix", url: null, mergedAt: "2026-11-01T10:00:00Z", mergeSha: "aaaaaaa" };

// Ancestry fixture: the set of merge shas the deployed commit contains.
const ancestry = (shipped) => (sha) => shipped.includes(sha);

{
  // The #1384 scenario: merged after the deployed commit, so it is reported.
  const r = findUndeployedFixes({ deployedCommit: "4b47dbf", prs: [older, pr1384], isAncestor: ancestry(["aaaaaaa"]), nowMs: NOW });
  assert(r.undeployed.length === 1 && r.undeployed[0].number === 1384, "a data-loss PR merged after the deployed commit is reported");
  assert(r.unchecked.length === 0, "the shipped older PR is not unchecked");
  assert(r.undeployed[0].waitingMs === NOW - Date.parse("2026-11-13T22:55:45Z"), "waiting time runs from merge to now");
  const lines = undeployedLines(r, { deployedCommit: "4b47dbf" }).join("\n");
  assert(lines.includes("#1384") && lines.includes("Preserve blocks only the AI note writer") && lines.includes("3d 13h") && lines.includes("UNDEPLOYED"), "the report names the PR, its title and how long it has waited");
  assert(!lines.includes("#1100"), "the shipped PR is not named");
}

{
  // After the deploy that includes it, the line goes away.
  const r = findUndeployedFixes({ deployedCommit: "f3b9b75", prs: [older, pr1384], isAncestor: ancestry(["aaaaaaa", "38d5a70"]), nowMs: NOW });
  assert(r.undeployed.length === 0 && r.unchecked.length === 0, "a PR included in the deploy is not reported");
  const lines = undeployedLines(r, { deployedCommit: "f3b9b75" });
  assert(lines.length === 1 && lines[0].startsWith("- None") && !lines[0].includes("UNDEPLOYED"), "the report says none when everything shipped");
}

{
  // Several waiting: oldest first. Unknown answers are surfaced, never counted as shipped.
  const second = { number: 1500, title: "Second", mergedAt: "2026-11-16T00:00:00Z", mergeSha: "bbbbbbb" };
  const r = findUndeployedFixes({ deployedCommit: "4b47dbf", prs: [second, pr1384], isAncestor: () => false, nowMs: NOW });
  assert(r.undeployed.map((u) => u.number).join() === "1384,1500", "waiting fixes are listed oldest first");
  const unknown = findUndeployedFixes({ deployedCommit: "4b47dbf", prs: [pr1384], isAncestor: () => null, nowMs: NOW });
  assert(unknown.undeployed.length === 0 && unknown.unchecked.length === 1, "an undeterminable answer is unchecked, not deployed");
  assert(undeployedLines(unknown, { deployedCommit: "4b47dbf" })[0].startsWith("- UNCHECKED: #1384"), "unchecked PRs are reported");
  const thrown = findUndeployedFixes({ deployedCommit: "zzz", prs: [pr1384], isAncestor: () => { throw new Error("HTTP 404"); }, nowMs: NOW });
  assert(thrown.unchecked.length === 1 && thrown.unchecked[0].reason === "HTTP 404", "a failing ancestry lookup is unchecked with its reason");
  const noSha = findUndeployedFixes({ deployedCommit: "4b47dbf", prs: [{ ...pr1384, mergeSha: null }], isAncestor: () => true, nowMs: NOW });
  assert(noSha.unchecked.length === 1, "a PR with no merge commit is unchecked");
  assert(undeployedLines(null)[0].includes("CHECK FAILED"), "a failed check is reported as failed, not as none");
}

assert(formatAge(45 * 60_000) === "45m" && formatAge(105 * 60_000) === "1h 45m" && formatAge(-5) === "0m", "formatAge");

{
  // The gh/curl wrappers, with a fake runner.
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    if (cmd === "curl") return JSON.stringify({ commit: "4b47dbf", builtAt: "2026-11-13T21:10:29.899Z" });
    if (args[0] === "pr") return JSON.stringify([{ number: 1384, title: "T", url: "https://x", mergedAt: "2026-11-13T22:55:45Z", mergeCommit: { oid: "38d5a700" } }]);
    if (args[0] === "api") return args[1].endsWith("...4b47dbf") ? "behind\n" : "ahead\n";
    throw new Error("unexpected " + cmd);
  };
  const out = collectUndeployedFixes({ run, nowMs: NOW });
  assert(out.deployed.commit === "4b47dbf" && out.undeployed.length === 1 && out.undeployed[0].number === 1384, "collect: 'behind' from the compare API means undeployed");
  assert(calls.some((c) => c.startsWith("curl") && c.includes("version.json?x=")), "collect: version.json is read with a cache-buster");
  assert(calls.some((c) => c.includes("--label data-loss") && c.includes("--state merged")), "collect: lists merged data-loss PRs");
  assert(calls.every((c) => !/\b(POST|PUT|PATCH|DELETE)\b|--method|-X /.test(c)), "collect: read-only calls only");
  const shipped = collectUndeployedFixes({ run: (cmd, args) => (args[0] === "api" ? "ahead\n" : run(cmd, args)), nowMs: NOW });
  assert(shipped.undeployed.length === 0, "collect: 'ahead' (deployed contains the merge commit) means shipped");
  assert(mergeShaInDeploy("a", "b", () => "identical\n") === true && mergeShaInDeploy("a", "b", () => "diverged\n") === false && mergeShaInDeploy("a", "b", () => "weird") === null, "mergeShaInDeploy maps compare statuses");
  const reused = collectUndeployedFixes({ run: (cmd, args) => { if (cmd === "curl") throw new Error("must not refetch"); return run(cmd, args); }, nowMs: NOW, deployed: { commit: "4b47dbf" } });
  assert(reused.undeployed.length === 1, "collect: a deployed version the caller already fetched is reused, not refetched");
  const full = collectUndeployedFixes({
    run: (cmd, args) => (args[0] === "pr" ? JSON.stringify(Array.from({ length: PR_LIMIT }, (_, i) => ({ number: i + 1, title: "t", url: "u", mergedAt: "2026-11-01T00:00:00Z", mergeCommit: { oid: "c" + i } }))) : args[0] === "api" ? "ahead\n" : run(cmd, args)),
    nowMs: NOW,
    deployed: { commit: "4b47dbf" },
  });
  assert(full.undeployed.length === 0 && !full.unchecked.some((u) => /limit/.test(u.title)), "collect: exactly PR_LIMIT PRs is a complete list, not flagged");
  const over = collectUndeployedFixes({
    run: (cmd, args) => (args[0] === "pr" ? JSON.stringify(Array.from({ length: PR_LIMIT + 1 }, (_, i) => ({ number: i + 1, title: "t", url: "u", mergedAt: "2026-11-01T00:00:00Z", mergeCommit: { oid: "c" + i } }))) : args[0] === "api" ? "ahead\n" : run(cmd, args)),
    nowMs: NOW,
    deployed: { commit: "4b47dbf" },
  });
  assert(over.unchecked.some((u) => /limit/.test(u.title)), "collect: a PR list past its limit is flagged, not silently truncated");
  let threw = false;
  try { fetchDeployedVersion(() => "{\"commit\":\"unknown\"}"); } catch { threw = true; }
  assert(threw, "an unusable deployed commit (unknown) is an error, not 'nothing undeployed'");
}

// ── #1580: every merged-but-undeployed PR, labelled or not ──────────────────

{
  // With nothing labelled waiting, the "None" line says how few PRs it covers.
  const r = findUndeployedFixes({ deployedCommit: "f3b9b75", prs: [older, pr1384], isAncestor: () => true, nowMs: NOW });
  const line = undeployedLines(r, { deployedCommit: "f3b9b75" })[0];
  assert(line.includes("2 merged PR(s) labelled") && line.includes("without the label"), "the None line says how many labelled PRs were checked and that others are not covered");
}

{
  // Fake GitHub: `commits` are the ones main has and the deploy lacks, `files`
  // maps a sha to its pages of [filename, previous filename], or to an Error.
  const sha = (n) => String(n).padStart(40, "0");
  const commit = (n, subject, date) => ({ sha: sha(n), subject, date });
  const github = ({ commits, files = {}, total = commits.length, perPage = 100, calls = [] }) => (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    if (cmd !== "gh" || args[0] !== "api") throw new Error("unexpected " + [cmd, ...args].join(" "));
    assert(args.includes("--paginate"), `${args.find((a) => a.startsWith("repos/")).split("?")[0].slice(-20)}: every page is read`);
    const url = args.find((a) => a.startsWith("repos/"));
    if (url.includes("/compare/")) {
      const pages = [];
      for (let i = 0; i === 0 || i < commits.length; i += perPage) pages.push({ total, commits: commits.slice(i, i + perPage) });
      return pages.map((p) => JSON.stringify(p)).join("\n") + "\n";
    }
    const f = files[url.match(/\/commits\/([0-9a-f]+)/)[1]];
    if (f instanceof Error) throw f;
    return f.map((page) => JSON.stringify(page)).join("\n") + "\n";
  };
  const deployed = { commit: "4b47dbf" };
  const collect = (gh) => watchdog.collectUndeployedPrs({ run: github(gh), nowMs: NOW, deployed });
  const labelledNone = { undeployed: [], unchecked: [], checked: 2 };

  // The issue's case: unlabelled PRs waiting. Newest first here, to prove the sort.
  const calls = [];
  const r = collect({
    calls,
    commits: [
      commit(5, "Direct push, no PR", "2026-11-17T11:00:00Z"),
      commit(4, "Moves a file out of the app (#40)", "2026-11-16T12:00:00Z"),
      commit(3, "Watchdog script (#29) (#30)", "2026-11-15T12:00:00Z"),
      commit(2, "Docs only (#20)", "2026-11-14T12:00:00Z"),
      commit(1, "Retry a lost warning (#1566) (#1570)", "2026-11-13T12:00:00Z"),
    ],
    files: {
      [sha(1)]: [[["api/src/exportWorkflow.ts", null], ["api/src/x.test.mjs", null]]],
      [sha(2)]: [[["docs/plan.md", null], ["STATE.md", null]]],
      [sha(3)]: [[["scripts/watchdog/collect.mjs", null], ["api/src/watchdogUndeployedFixes.test.mjs", null], ["package.json", null]]],
      [sha(4)]: [[["scripts/lib/a.ts", "web/src/lib/a.ts"]]],
      [sha(5)]: [[["README.md", null]], [["api/migrations/0099_x.sql", null]]],
    },
  });
  const lines = watchdog.undeployedPrLines(r);
  assert(lines.length === 5 && lines[0].startsWith('- #1570 "Retry a lost warning (#1566)"'), "an unlabelled undeployed PR is named by the last (#N), oldest first");
  assert(lines[0].includes("NEEDS A DEPLOY") && lines[0].includes("4d 0h"), "a PR touching api/src is marked as needing a deploy, with its age");
  assert(lines[1].includes("#20") && lines[1].includes("no deploy needed"), "a docs-only PR is listed, not marked");
  assert(lines[2].includes("#30") && lines[2].includes("no deploy needed"), "a scripts-only PR with an api/src test file is not marked");
  assert(lines[3].includes("#40") && lines[3].includes("NEEDS A DEPLOY"), "a renamed file counts by its old path too");
  assert(lines[4].includes(sha(5).slice(0, 7)) && lines[4].includes("Direct push, no PR") && !lines[4].includes("#"), "a commit without a PR number is listed by short sha");
  assert(lines[4].includes("NEEDS A DEPLOY"), "a file on the second page of a file list counts");
  assert(calls[0].includes("/compare/4b47dbf...main") && calls.every((c) => !/\b(POST|PUT|PATCH|DELETE)\b|--method|-X |-f |-F /.test(c)), "one compare against main, read-only calls only");
  const headline = watchdog.undeployedHeadline(labelledNone, r);
  assert(headline.includes("0 of 2 labelled") && headline.includes("all merged PRs not yet deployed: 5, of which 3 need a deploy"), "the headline carries the unlabelled counts");

  // Nothing waiting.
  const clean = collect({ commits: [] });
  assert(watchdog.undeployedPrLines(clean).length === 1 && watchdog.undeployedPrLines(clean)[0].startsWith("- None: ") && watchdog.undeployedPrLines(clean)[0].includes("4b47dbf"), "nothing undeployed gives one clean line");
  assert(watchdog.undeployedHeadline(labelledNone, clean).includes("all merged PRs not yet deployed: 0"), "nothing undeployed: the headline says 0");

  // More commits than one page, and more than GitHub returned.
  const three = [1, 2, 3].map((n) => commit(n, `C (#${n})`, `2026-11-1${n}T00:00:00Z`));
  const docs = Object.fromEntries([1, 2, 3].map((n) => [sha(n), [[["docs/a.md", null]]]]));
  assert(collect({ commits: three, files: docs, perPage: 2 }).prs.length === 3, "commits on later compare pages are listed");
  const cut = collect({ commits: three, files: docs, total: 10 });
  assert(watchdog.undeployedPrLines(cut).some((l) => l.includes("LIST TRUNCATED") && l.includes("10") && l.includes("7")), "a truncated commit list says so");
  assert(watchdog.undeployedHeadline(labelledNone, cut).includes("not yet deployed: 10") && watchdog.undeployedHeadline(labelledNone, cut).includes("LIST TRUNCATED"), "the headline counts and flags the commits that were not listed");

  // Lookups that cannot prove "no deploy needed".
  const unsure = (files) => {
    const u = collect({ commits: [commit(1, "X (#1)", "2026-11-13T12:00:00Z")], files: { [sha(1)]: files } });
    const l = watchdog.undeployedPrLines(u)[0];
    return l.includes("COULD NOT TELL") && !l.includes("no deploy needed") && /1 COULD NOT TELL, so not a clean result/.test(watchdog.undeployedHeadline(labelledNone, u));
  };
  assert(unsure(new Error("HTTP 502")), "a failed file lookup is 'could not tell', in the section and the headline");
  assert(unsure([[]]), "an empty file list is 'could not tell'");
  assert(unsure([Array.from({ length: watchdog.GITHUB_FILE_CAP }, (_, i) => [`docs/${i}.md`, null])]), "a file list at GitHub's cap is 'could not tell'");
  const max = watchdog.FILE_LOOKUP_LIMIT;
  const many = Array.from({ length: max + 1 }, (_, i) => commit(i + 1, `C (#${i + 1})`, new Date(NOW - (max + 1 - i) * 60_000).toISOString()));
  const manyCalls = [];
  const long = watchdog.collectUndeployedPrs({ run: (cmd, args) => { manyCalls.push(args); return args.some((a) => a.includes("/compare/")) ? JSON.stringify({ total: many.length, commits: many }) : '[["docs/a.md",null]]'; }, nowMs: NOW, deployed });
  const last = watchdog.undeployedPrLines(long).at(-1);
  assert(manyCalls.length === max + 1 && last.includes(`#${max + 1} `) && last.includes("COULD NOT TELL") && last.includes(`oldest ${max}`), "past the lookup limit a PR is still listed, as 'could not tell', and says why");

  // Failures: each listing fails on its own, and never reads as clean.
  const throws = (fn) => { try { fn(); return false; } catch { return true; } };
  assert(throws(() => watchdog.collectUndeployedPrs({ run: () => { throw new Error("HTTP 404"); }, nowMs: NOW, deployed })), "a failed compare throws, so the collector records a failed step");
  assert(throws(() => watchdog.collectUndeployedPrs({ run: () => "", nowMs: NOW, deployed })), "an empty compare answer throws");
  assert(throws(() => watchdog.collectUndeployedPrs({ run: github({ commits: [] }), nowMs: NOW, deployed: { commit: "unknown" } })), "an unknown deployed commit throws");
  assert(watchdog.undeployedPrLines(null)[0].includes("CHECK FAILED"), "a failed listing is reported as failed, not as none");
  const onlyLabelled = watchdog.undeployedHeadline(labelledNone, null);
  assert(onlyLabelled.includes("0 of 2 labelled") && onlyLabelled.includes("all merged PRs not yet deployed: unknown (CHECK FAILED)"), "a failed listing does not hide the labelled result");
  const onlyAll = watchdog.undeployedHeadline(null, r);
  assert(onlyAll.includes("fixes not yet deployed: unknown (CHECK FAILED)") && onlyAll.includes("5, of which 3"), "a failed labelled check does not hide the listing");
}

for (const [p, ships] of [
  ["api/src/index.ts", true], ["web/src/App.tsx", true], ["web/index.html", true], ["web/public/_headers", true],
  ["api/migrations/0001.sql", true], ["api/wrangler.toml", true],
  // What the build bundles or how: a dependency bump touches only these.
  ["package-lock.json", true], ["api/package.json", true], ["web/package.json", true], ["web/vite.config.ts", true], ["web/tsconfig.json", true], ["api/tsconfig.json", true],
  ["api/src/a.test.mjs", false], ["web/src/lib/a.test.ts", false], ["web/src/a.spec.tsx", false], ["api/src/fixtures/a.tsv", false],
  ["package.json", false], ["scripts/a.mjs", false], ["docs/a.md", false], ["tests/concurrency/a.ts", false],
]) assert(watchdog.pathNeedsDeploy(p) === ships, `${p} ${ships ? "needs" : "does not need"} a deploy`);

console.log("watchdogUndeployedFixes: all passed");
