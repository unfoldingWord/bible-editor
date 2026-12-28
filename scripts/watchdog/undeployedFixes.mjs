// Merged-but-undeployed data-loss fixes (issue #1405). Read-only.
//
// PR #1384 (a data-loss fix) merged to main at 22:55 UTC on 2026-11-13, 1h45m
// after the last production deploy, and sat undeployed for four days while the
// bug it fixed reverted a translator's work. Nothing said it was waiting. This
// module is the sync watchdog's answer: label such PRs `data-loss`, compare
// each one's merge commit with the commit production is running, and name any
// that is not in the deploy.
//
// The deployed commit comes from /version.json, which `npm run build` stamps
// (web/vite.config.ts: `git rev-parse --short HEAD`) and the prod Worker serves
// from [assets]. "Is the merge commit in the deploy" is asked of GitHub's
// compare API, not of a local clone, so the check needs no fetched refs.
//
// #1580: a label only helps if someone adds it, so collectUndeployedPrs also
// lists EVERY merged change production lacks, and marks the ones whose files
// ship with a deploy. The labelled check stays the highlighted one.
//
// Pure decision logic (findUndeployedFixes, undeployedLines) takes every input
// as an argument so the test needs no network. The gh/curl wrappers take an
// injectable runner for the same reason.
import { execFileSync } from "node:child_process";

export const DATA_LOSS_LABEL = "data-loss";
export const REPO_SLUG = "unfoldingWord/bible-editor";
export const VERSION_URL = "https://bible-editor-api.unfoldingword.workers.dev/version.json";
// Every labelled PR costs one compare call. If the list ever fills this, the
// oldest PRs may be missing, which collectUndeployedFixes reports (never silent).
export const PR_LIMIT = 200;

// "3d 1h", "1h 45m", "12m": how long a fix has been waiting.
export function formatAge(ms) {
  const mins = Math.max(0, Math.floor(ms / 60_000));
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

// prs: [{ number, title, url?, mergedAt (ISO), mergeSha }]
// isAncestor(mergeSha, deployedCommit) -> true | false | null (null = could not tell)
// Returns { undeployed: [...oldest first], unchecked: [...], checked: how many
// PRs were looked at }. A PR the check
// could not answer for is "unchecked", never silently counted as deployed.
export function findUndeployedFixes({ deployedCommit, prs, isAncestor, nowMs }) {
  const undeployed = [];
  const unchecked = [];
  for (const pr of prs) {
    const mergedMs = Date.parse(pr.mergedAt);
    if (!pr.mergeSha || Number.isNaN(mergedMs)) {
      unchecked.push({ number: pr.number, title: pr.title, reason: "no merge commit or merge time" });
      continue;
    }
    let verdict = null;
    try {
      verdict = isAncestor(pr.mergeSha, deployedCommit);
    } catch (e) {
      unchecked.push({ number: pr.number, title: pr.title, reason: String(e?.message ?? e).slice(0, 200) });
      continue;
    }
    if (verdict === true) continue;
    if (verdict == null) {
      unchecked.push({ number: pr.number, title: pr.title, reason: "ancestry could not be determined" });
      continue;
    }
    undeployed.push({
      number: pr.number,
      title: pr.title,
      url: pr.url ?? null,
      mergedAt: pr.mergedAt,
      mergeSha: pr.mergeSha,
      waitingMs: Math.max(0, nowMs - mergedMs),
    });
  }
  undeployed.sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt));
  return { undeployed, unchecked, checked: prs.length };
}

// Markdown lines for summary.md. `result` is null when the check itself failed
// (the reason is in bundle.errors); that is reported, never read as "none".
export function undeployedLines(result, { deployedCommit } = {}) {
  if (result == null) {
    return [`- **CHECK FAILED**: could not tell whether any \`${DATA_LOSS_LABEL}\` fix is waiting for a deploy (see errors, step "undeployed data-loss fixes").`];
  }
  const lines = [];
  for (const u of result.undeployed) {
    lines.push(
      `- **UNDEPLOYED**: #${u.number} "${u.title}" merged ${u.mergedAt} (${formatAge(u.waitingMs)} ago), not in deployed ${deployedCommit ?? "unknown"}${u.url ? ` ${u.url}` : ""}`,
    );
  }
  for (const u of result.unchecked) lines.push(`- UNCHECKED: #${u.number} "${u.title}": ${u.reason}`);
  if (lines.length === 0) lines.push(`- None: ${result.checked} merged PR(s) labelled \`${DATA_LOSS_LABEL}\` checked, all in deployed ${deployedCommit ?? "unknown"}. A PR without the label is not covered here; see the next section.`);
  return lines;
}

// timeout: a hung gh must not hang the whole watchdog run.
const defaultRun = (cmd, args) =>
  execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });

// "unknown" (a build with no git) and anything else that is not a sha cannot be
// compared, and must not read as "nothing is undeployed".
export function assertDeployedVersion(v) {
  if (typeof v?.commit !== "string" || !/^[0-9a-f]{7,40}$/.test(v.commit)) {
    throw new Error(`version.json has no usable commit: ${JSON.stringify(v).slice(0, 200)}`);
  }
  return v;
}

// The commit production runs. The query string is a cache-buster: without it
// the edge served the previous commit right after a deploy.
export function fetchDeployedVersion(run = defaultRun, now = Date.now()) {
  return assertDeployedVersion(JSON.parse(run("curl", ["-s", "-m", "20", `${VERSION_URL}?x=${now}`])));
}

// Merged, labelled PRs into main. Never writes.
export function listMergedDataLossPrs(run = defaultRun) {
  const raw = run("gh", [
    "pr", "list", "--repo", REPO_SLUG, "--state", "merged", "--label", DATA_LOSS_LABEL, "--base", "main",
    // One past the limit, so "exactly PR_LIMIT" and "more than PR_LIMIT" differ.
    "--limit", String(PR_LIMIT + 1), "--json", "number,title,url,mergedAt,mergeCommit",
  ]);
  return JSON.parse(raw).map((p) => ({
    number: p.number,
    title: p.title,
    url: p.url,
    mergedAt: p.mergedAt,
    mergeSha: p.mergeCommit?.oid ?? null,
  }));
}

// Is `mergeSha` part of `deployedCommit`'s history? compare/<base>...<head>
// with base = mergeSha, head = deployed. GitHub's status is the head's: "ahead"
// or "identical" means the deployed commit contains the merge commit, so it
// shipped; "behind" or "diverged" means the deployed build lacks it. A commit
// GitHub does not know (404, e.g. a deploy from an unpushed branch) throws,
// which findUndeployedFixes reports as unchecked.
export function mergeShaInDeploy(mergeSha, deployedCommit, run = defaultRun) {
  const status = run("gh", [
    "api", `repos/${REPO_SLUG}/compare/${mergeSha}...${deployedCommit}`, "--jq", ".status",
  ]).trim();
  if (status === "ahead" || status === "identical") return true;
  if (status === "behind" || status === "diverged") return false;
  return null;
}

// `deployed` lets the caller reuse the version.json it already fetched, so the
// report's "Deployed:" line and this check cannot name different commits.
export function collectUndeployedFixes({ run = defaultRun, nowMs = Date.now(), deployed: given = null } = {}) {
  const deployed = given ? assertDeployedVersion(given) : fetchDeployedVersion(run, nowMs);
  const listed = listMergedDataLossPrs(run);
  const truncated = listed.length > PR_LIMIT;
  const prs = truncated ? listed.slice(0, PR_LIMIT) : listed;
  const result = findUndeployedFixes({
    deployedCommit: deployed.commit,
    prs,
    isAncestor: (sha, deployedCommit) => mergeShaInDeploy(sha, deployedCommit, run),
    nowMs,
  });
  if (truncated) {
    result.unchecked.push({ number: "?", title: `PR list passed its ${PR_LIMIT} limit`, reason: "older merged data-loss PRs were not checked" });
  }
  return { deployed, ...result };
}

// ── Every merged-but-undeployed change (#1580) ──────────────────────────────

// Each waiting commit costs one file lookup. Past this many, the newest are
// listed as "could not tell".
export const FILE_LOOKUP_LIMIT = 100;
// GitHub returns at most this many files for a commit, without saying so.
export const GITHUB_FILE_CAP = 3000;

// Does a change to this file reach production only through a deploy? Test files
// are excluded because the tests for scripts/ live in api/src. The package and
// build config files are included because a dependency or build change may touch
// nothing else.
export function pathNeedsDeploy(file) {
  if (/\.(test|spec)\.[cm]?[jt]sx?$|\/fixtures\//.test(file)) return false;
  return /^(api\/(src|migrations)\/|api\/(wrangler\.toml|(package|tsconfig)\.json)$|web\/(src|public)\/|web\/(index\.html|(package|tsconfig)\.json|vite\.config\.ts)$|package-lock\.json$)/.test(file);
}

// commits: [{ sha, subject, date (ISO) }], total: how many GitHub says there are.
// filesOf(sha) -> every path the commit touched; throws when it cannot say.
// Returns { total, prs: [...oldest first] }; needsDeploy null = could not tell.
export function findUndeployedPrs({ commits, total, filesOf, nowMs }) {
  const oldestFirst = [...commits].sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  const prs = oldestFirst.map((c, i) => {
    // "… (#1566) (#1570)": the PR is the last number, the issue the one before.
    const m = c.subject.match(/^(.*?)\s*\(#(\d+)\)\s*$/);
    let needsDeploy = null;
    let reason = null;
    if (i >= FILE_LOOKUP_LIMIT) {
      reason = `files not read, only the oldest ${FILE_LOOKUP_LIMIT} are checked`;
    } else {
      try {
        needsDeploy = filesOf(c.sha).some(pathNeedsDeploy);
      } catch (e) {
        reason = String(e?.message ?? e).slice(0, 200);
      }
    }
    return {
      number: m ? Number(m[2]) : null,
      sha: c.sha,
      title: m ? m[1] : c.subject,
      mergedAt: c.date,
      waitingMs: Math.max(0, nowMs - Date.parse(c.date)),
      needsDeploy,
      reason,
    };
  });
  return { total, prs };
}

// Markdown lines for summary.md; null = the listing failed, as in undeployedLines.
export function undeployedPrLines(result) {
  if (result == null) {
    return [`- **CHECK FAILED**: could not list the merged PRs waiting for a deploy (see errors, step "all undeployed PRs").`];
  }
  const lines = result.prs.map((p) => {
    const mark = p.needsDeploy == null ? `COULD NOT TELL if it needs a deploy: ${p.reason}` : p.needsDeploy ? "**NEEDS A DEPLOY**" : "no deploy needed";
    return `- ${p.number == null ? `commit ${p.sha.slice(0, 7)}` : `#${p.number}`} "${p.title}" merged ${p.mergedAt} (${formatAge(p.waitingMs)} ago): ${mark}`;
  });
  const missing = result.total - result.prs.length;
  if (missing > 0) lines.push(`- **LIST TRUNCATED**: GitHub counts ${result.total} waiting commits but returned ${result.prs.length}; ${missing} are not listed or checked.`);
  if (lines.length === 0) lines.push(`- None: main has nothing that deployed ${result.deployed.commit} lacks.`);
  return lines;
}

// The one summary line for both checks, so the labelled count is never read
// without the unlabelled one. Either argument may be null (that check failed).
export function undeployedHeadline(fixes, all) {
  const failed = "unknown (CHECK FAILED)";
  const notClean = (notes) => (notes.length ? ` (plus ${notes.join(", ")}, so not a clean result)` : "");
  const labelled = fixes == null
    ? failed
    : `${fixes.undeployed.length} of ${fixes.checked} labelled${notClean(fixes.unchecked.length ? [`${fixes.unchecked.length} UNCHECKED`] : [])}`;
  let every = failed;
  if (all != null) {
    const unsure = all.prs.filter((p) => p.needsDeploy == null).length;
    const notes = [];
    if (unsure) notes.push(`${unsure} COULD NOT TELL`);
    if (all.total > all.prs.length) notes.push(`${all.total - all.prs.length} not listed, LIST TRUNCATED`);
    every = `${all.total}, of which ${all.prs.filter((p) => p.needsDeploy).length} need a deploy${notClean(notes)}`;
  }
  return `- Merged data-loss fixes not yet deployed: ${labelled}; all merged PRs not yet deployed: ${every} (see sections below)`;
}

// Every page of a GET. `jq` must print one JSON value per page on one line.
function ghPages(endpoint, jq, run) {
  return run("gh", ["api", "--paginate", `repos/${REPO_SLUG}/${endpoint}?per_page=100`, "--jq", `${jq} | tojson`])
    .split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

// The commits main has and the deployed commit lacks.
function listUndeployedCommits(deployedCommit, run) {
  const pages = ghPages(
    `compare/${deployedCommit}...main`,
    '{total: .total_commits, commits: [.commits[] | {sha, subject: (.commit.message | split("\n")[0]), date: .commit.committer.date}]}',
    run,
  );
  if (!Number.isInteger(pages[0]?.total)) throw new Error("GitHub's compare answer has no total_commits");
  return { total: pages[0].total, commits: pages.flatMap((p) => p.commits) };
}

// Every path a commit touched, both names of a renamed file. Asked per commit,
// not per PR: it is what landed on main, and works for a commit with no PR.
function commitFiles(sha, run) {
  const files = ghPages(`commits/${sha}`, "[.files[] | [.filename, .previous_filename]]", run).flat();
  if (files.length === 0) throw new Error("GitHub listed no changed files");
  const paths = files.flat().filter(Boolean);
  if (files.length >= GITHUB_FILE_CAP && !paths.some(pathNeedsDeploy)) throw new Error(`file list reached GitHub's ${GITHUB_FILE_CAP} cap`);
  return paths;
}

export function collectUndeployedPrs({ run = defaultRun, nowMs = Date.now(), deployed: given = null } = {}) {
  const deployed = given ? assertDeployedVersion(given) : fetchDeployedVersion(run, nowMs);
  const { total, commits } = listUndeployedCommits(deployed.commit, run);
  return { deployed, ...findUndeployedPrs({ commits, total, filesOf: (sha) => commitFiles(sha, run), nowMs }) };
}
