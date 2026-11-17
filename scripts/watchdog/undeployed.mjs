// Sync watchdog: merged to main but not deployed (issue #1405). READ-ONLY.
//
// PR #1384 (a data-loss fix) merged 1h45m after the last prod deploy and sat
// undeployed for days while the bug it fixed reverted 109 TN edits. Nothing
// said so. This compares the deployed build's commit (/version.json, written
// by web/vite.config.ts as `git rev-parse --short HEAD` at build time, or
// "unknown") with origin/main and reports:
//   - how many merges main is ahead of the deploy, and how old the oldest is
//     (from git alone, so a GitHub outage cannot hide them);
//   - each undeployed merge, and loudly any whose PR, closing issue, or
//     title-referenced issue carries the `data-loss` label.
// A deploy from a branch (deployed commit not an ancestor of main) and a
// commit git does not know are said plainly, never treated as up to date.
//
// gatherUndeployed() does the git reads and one `gh api graphql` read;
// collect.mjs calls it inside step(). undeployedReport() is pure and is what
// api/src/watchdogUndeployed.test.mjs tests. Nothing here fetches or writes:
// the routine runs from a worktree at a freshly fetched origin/main, and the
// report prints which origin/main it compared against so a stale ref shows.
import { execFileSync } from "node:child_process";

export const DATA_LOSS_LABEL = "data-loss";
const GH_REPO = { owner: "unfoldingWord", name: "bible-editor" };

/** vite.config.ts writes a short sha or "unknown"; only a hex sha may reach git. */
export function isShaLike(s) {
  return typeof s === "string" && /^[0-9a-f]{7,40}$/.test(s);
}

/**
 * Squash-merge subjects end in "(#PR)"; issue refs sit earlier, as "(#1347)",
 * "(#1380 part 1)" or a bare "#12". A subject with no trailing "(#N)" (a
 * direct push) has no PR.
 */
export function refsFromSubject(subject) {
  const s = String(subject ?? "");
  const m = s.match(/\(#(\d+)\)\s*$/);
  const pr = m ? Number(m[1]) : null;
  const head = m ? s.slice(0, m.index) : s;
  const issues = [...head.matchAll(/#(\d+)\b/g)].map((x) => Number(x[1]));
  return { pr, issues: [...new Set(issues)] };
}

const labelsField = "labels(first:30){nodes{name}}";
/** One batched GraphQL query: each PR (labels + closing issues' labels) and each title-referenced issue. */
export function undeployedLookupQuery(prs, issues) {
  const parts = [
    ...prs.map(
      // issueOrPullRequest, not pullRequest: a trailing "(#N)" that is an
      // issue resolves instead of failing the whole query.
      (n) =>
        `p${n}:issueOrPullRequest(number:${Number(n)}){... on PullRequest{number ${labelsField} closingIssuesReferences(first:10){nodes{number ${labelsField}}}} ... on Issue{number ${labelsField}}}`,
    ),
    ...issues.map(
      (n) => `i${n}:issueOrPullRequest(number:${Number(n)}){... on Issue{number ${labelsField}} ... on PullRequest{number ${labelsField}}}`,
    ),
  ];
  return `query{repository(owner:"${GH_REPO.owner}",name:"${GH_REPO.name}"){${parts.join(" ")}}}`;
}

const names = (node) => (node?.labels?.nodes ?? []).map((l) => l.name);
/** GraphQL `data` → { prs: {N: {labels, closes}}, issues: {N: {labels}} }. */
export function parseLabelLookup(data) {
  const out = { prs: {}, issues: {} };
  for (const [key, node] of Object.entries(data?.repository ?? {})) {
    if (!node) continue;
    if (key.startsWith("p")) {
      const closing = node.closingIssuesReferences?.nodes ?? [];
      out.prs[node.number] = { labels: names(node), closes: closing.map((i) => i.number) };
      for (const i of closing) out.issues[i.number] = { labels: names(i) };
    } else {
      out.issues[node.number] = { labels: names(node) };
    }
  }
  return out;
}

const utc = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
function age(fromMs, nowMs) {
  const mins = Math.max(0, Math.floor((nowMs - fromMs) / 60000));
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  return d > 0 ? `${d}d ${h}h` : `${h}h ${mins % 60}m`;
}
const short = (sha) => String(sha).slice(0, 7);

/**
 * @param deployed  /version.json body ({commit, builtAt}) or null
 * @param main      {sha, committedAt} of origin/main, or null
 * @param relation  {kind: "same"|"ancestor"|"not-ancestor"|"unknown-sha"|"no-version", mergeBase?, deployOnly?}
 * @param commits   main's first-parent commits not in the deploy, newest first: [{sha, committedAt, subject}]
 * @param lookup    parseLabelLookup() result, or null when the GitHub read failed
 */
export function undeployedReport({ deployed, main, relation, commits, lookup, now, label = DATA_LOSS_LABEL }) {
  const unknown = "- Deployed: unknown (version.json gave no usable commit); undeployed merges: unknown";
  const empty = { count: null, oldestAt: null, flagged: [], headline: null, lines: [] };
  if (!relation || relation.kind === "no-version" || !isShaLike(deployed?.commit)) return { ...empty, deployedLine: unknown };
  const builtAt = Date.parse(deployed.builtAt);
  const dep = `${deployed.commit}${Number.isNaN(builtAt) ? "" : ` (built ${utc(builtAt)})`}`;
  if (relation.kind === "unknown-sha") {
    return {
      ...empty,
      deployedLine: `- Deployed: ${dep} is NOT A COMMIT this checkout knows (an unpushed or unfetched branch?); undeployed merges: unknown`,
    };
  }
  const mainDesc = `origin/main ${short(main.sha)} (${utc(Date.parse(main.committedAt))})`;
  if (relation.kind === "same") return { ...empty, count: 0, deployedLine: `- Deployed: ${dep} = ${mainDesc}; nothing undeployed` };

  const rows = commits.map((c) => ({ ...c, at: Date.parse(c.committedAt), ...refsFromSubject(c.subject) }));
  const flagged = [];
  for (const r of rows) {
    if (!lookup || r.pr == null) continue;
    const pr = lookup.prs[r.pr];
    let via = null;
    if (pr?.labels.includes(label)) via = "PR";
    else {
      const issue = [...(pr?.closes ?? []), ...r.issues].find((n) => lookup.issues[n]?.labels.includes(label));
      if (issue != null) via = `issue #${issue}`;
    }
    if (via) {
      r.flagged = true;
      flagged.push({ pr: r.pr, via, mergedAt: new Date(r.at).toISOString() });
    }
  }
  const oldest = rows.length ? Math.min(...rows.map((r) => r.at)) : null;
  // A PR the lookup did not return (a partly failed query) is unknown, not clean.
  const missing = lookup ? rows.filter((r) => r.pr != null && !lookup.prs[r.pr]).map((r) => `#${r.pr}`) : [];
  const dataLoss = !lookup
    ? "UNKNOWN (label lookup failed)"
    : [flagged.length ? flagged.map((f) => `#${f.pr}`).join(", ") : missing.length ? "" : "none", missing.length ? `UNKNOWN for ${missing.join(", ")} (label lookup incomplete)` : ""]
        .filter(Boolean)
        .join("; ");
  const ahead = rows.length
    ? `${rows.length} merge(s) ahead, oldest undeployed merged ${utc(oldest)} (${age(oldest, now)} ago)`
    : "0 merge(s) ahead";
  const deployedLine =
    relation.kind === "not-ancestor"
      ? `- Deployed: ${dep} is NOT on ${mainDesc}: deployed from a branch carrying ${relation.deployOnly ?? "some"} commit(s) main lacks. ` +
        `Main has ${rows.length} merge(s) since they split at ${short(relation.mergeBase)}` +
        (rows.length ? `, oldest merged ${utc(oldest)} (${age(oldest, now)} ago); they are undeployed unless that branch also carried them` : "") +
        `; ${label} fixes undeployed: ${dataLoss}`
      : `- Deployed: ${dep}; ${mainDesc} is ${ahead}; ${label} fixes undeployed: ${dataLoss}`;
  const headline = flagged.length
    ? `**UNDEPLOYED ${label.toUpperCase()} FIX: ${flagged
        .map((f) => `#${f.pr} (via ${f.via}), merged ${utc(Date.parse(f.mergedAt))} (${age(Date.parse(f.mergedAt), now)} ago)`)
        .join("; ")}. ${
        relation.kind === "not-ancestor"
          ? `Prod runs ${deployed.commit}, a branch build: check it carries the fix, else deploy.`
          : `Prod still runs ${deployed.commit}: deploy.`
      }**`
    : null;
  const lines = rows.map(
    (r) => `- ${r.pr != null ? `#${r.pr}` : short(r.sha)} merged ${utc(r.at)}: ${r.subject}${r.flagged ? ` **[${label}]**` : ""}`,
  );
  return { count: rows.length, oldestAt: oldest == null ? null : new Date(oldest).toISOString(), flagged, headline, deployedLine, lines };
}

/**
 * Read-only git + GitHub gathering for undeployedReport(). Git failures throw
 * (collect.mjs's step() records them); a failed GitHub read only leaves
 * `lookup` null, so the count and age still report.
 */
export function gatherUndeployed({ repoDir, deployed, mainRef = "origin/main" }) {
  const git = (...args) => execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const [mainSha, mainAt] = git("log", "-1", "--format=%H%x09%cI", mainRef).split("\t");
  const main = { sha: mainSha, committedAt: mainAt };
  const out = { main, relation: null, commits: [], lookup: null, lookupError: null };
  if (!isShaLike(deployed?.commit)) {
    out.relation = { kind: "no-version" };
    return out;
  }
  let full;
  try {
    full = git("rev-parse", "--verify", "--quiet", `${deployed.commit}^{commit}`);
  } catch {
    out.relation = { kind: "unknown-sha" };
    return out;
  }
  let base = full;
  if (full === mainSha) {
    out.relation = { kind: "same" };
    return out;
  }
  try {
    git("merge-base", "--is-ancestor", full, mainSha);
    out.relation = { kind: "ancestor" };
  } catch (e) {
    if (e?.status !== 1) throw e;
    base = git("merge-base", full, mainSha);
    out.relation = { kind: "not-ancestor", mergeBase: base, deployOnly: Number(git("rev-list", "--count", `${mainSha}..${full}`)) };
  }
  const log = git("log", "--first-parent", "--format=%H%x09%cI%x09%s", `${base}..${mainSha}`);
  out.commits = log
    ? log.split("\n").map((l) => {
        const [sha, committedAt, ...rest] = l.split("\t");
        return { sha, committedAt, subject: rest.join("\t") };
      })
    : [];
  const refs = out.commits.map((c) => refsFromSubject(c.subject));
  const prs = [...new Set(refs.map((r) => r.pr).filter((n) => n != null))];
  const issues = [...new Set(refs.flatMap((r) => r.issues))];
  if (prs.length === 0 && issues.length === 0) {
    out.lookup = { prs: {}, issues: {} };
    return out;
  }
  try {
    const raw = execFileSync("gh", ["api", "graphql", "-f", `query=${undeployedLookupQuery(prs, issues)}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
    });
    out.lookup = parseLabelLookup(JSON.parse(raw).data);
  } catch (e) {
    out.lookupError = String(e?.stderr || e?.message || e).slice(0, 500);
    // A number that resolves to nothing fails the query with partial data
    // (gh still prints it): keep what resolved; a missing number has no labels.
    try {
      const data = JSON.parse(String(e?.stdout ?? "")).data;
      if (data?.repository) out.lookup = parseLabelLookup(data);
    } catch {
      /* no usable body: lookup stays null and the report says UNKNOWN */
    }
  }
  return out;
}
