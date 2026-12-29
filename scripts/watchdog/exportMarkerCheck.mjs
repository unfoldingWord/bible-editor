// Sync watchdog: did an export of the last day take headings, labels or footnotes
// out of a ULT/UST file on Door43 (#1602, #1603)? READ-ONLY: Door43 GETs only.
//
// On 2026-12-29 our export removed two `\qa` acrostic headings from LAM ULT and
// the watchdog reported nothing. An editor cannot remove most of these markers
// by typing, so a verse that has fewer after the export needs a person to look.
// It is not proof of a loss: the app can delete a footnote or a header label on
// purpose, and an edit made on the export's branch lands in the same merge.
//
// Each export is compared across its own merge: Door43's file at the merge
// commit against the file at that commit's FIRST PARENT, which is what master
// held when the export landed. The previous commit in the file's history is
// not used: that list also holds commits from side branches and hides some
// merges (STATE.md, #1348/#1351), so it can name a file master never held.
//
// The raw text is counted, not the app's parsed verses: the import parser
// drops doubled markers, which would hide or invent a difference.
import { dcsResourceFile } from "../../api/src/dcsSources.ts";
import { fetchFileAt, fetchMasterCommits, parseExportSubject } from "./exportRevertCheck.mjs";

// Heading levels count as one marker (\s1 -> \s2 keeps the heading). \s5 is
// left out: it is an old chunk divider, not a heading.
const WATCHED = /^(?:(qa|d|sp|r|f)|(s)[1-4]?|(ms)\d?)$/;

// The longest verse bridge believed; a longer one is a typo, and listing its
// verses could use up the memory.
const MAX_BRIDGE = 200;

// The words a marker carries: a footnote up to its \f*, a heading up to the
// next chapter, verse or paragraph-level line. Word attributes, alignment and
// markers inside it are dropped, so only the words are compared.
function ownText(rest, isFootnote) {
  const end = rest.search(isFootnote ? /\\f\*|\\[cv]\s/ : /\\[cv]\s|\n\s*\\(?!\+?w\b|zaln-|f\b)/);
  return (end < 0 ? rest : rest.slice(0, end))
    .replace(/\\zaln-[se][^\\]*\\\*/g, "")
    .replace(/\|[^\\]*/g, "")
    .replace(/\\\+?[a-z]+\d*\*?/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// The file in order, cut at every \c and \v: [{ ref, points, texts }], where
// `texts` holds each watched marker's own words: { "\\qa": ["AYIN"] }. A
// marker belongs to the piece it is written in, so a heading written before
// `\v 46` counts at 3:45, where the app stores it too. `points` are the
// "chapter:verse" places covered (every verse of a bridge; 0 = chapter front).
function readPieces(usfm) {
  let ch = 0;
  const pieces = [{ ref: "front", points: ["0:0"], texts: {} }];
  for (const m of usfm.matchAll(/\\c\s+(\d+)|\\v\s+(\d+)(?:-(\d+))?|\\\+?([a-z]+\d*)(?!\*)\b/g)) {
    if (m[1]) {
      ch = Number(m[1]);
      pieces.push({ ref: `${ch}:front`, points: [`${ch}:0`], texts: {} });
    } else if (m[2]) {
      const from = Number(m[2]);
      const to = Math.max(from, Number(m[3] ?? from));
      const ref = `${ch}:${from}${to > from ? `-${to}` : ""}`;
      if (to - from >= MAX_BRIDGE) throw new Error(`verse bridge ${ref} is over ${MAX_BRIDGE} verses long, probably a typo`);
      const points = Array.from({ length: to - from + 1 }, (_, i) => `${ch}:${from + i}`);
      pieces.push({ ref, points, texts: {} });
    } else {
      const w = m[4].match(WATCHED);
      const marker = w && `\\${w[1] ?? w[2] ?? w[3]}`;
      if (marker) (pieces.at(-1).texts[marker] ??= []).push(ownText(usfm.slice(m.index + m[0].length), marker === "\\f"));
    }
  }
  return pieces;
}

// `list` minus one copy of each item in `gone`.
function without(list, gone) {
  const out = [...list];
  for (const g of gone) if (out.includes(g)) out.splice(out.indexOf(g), 1);
  return out;
}

// Pure. Watched markers a verse has fewer of in `after`: { lost, moved }, each
// [{ ref, marker, before, after }]. A drop is `moved` (with `to`) when a
// neighbouring verse or chapter front gained the same marker with the same
// words; another footnote added next door does not excuse the lost one. Throws
// when either text cannot be a whole file: a cut-off one reads as clean.
export function compareMarkers(before, after) {
  const sides = [readPieces(before), readPieces(after)];
  const ends = sides.map((pieces) => {
    const last = pieces.at(-1).points.at(-1);
    if (!pieces.some((p) => !p.points[0].endsWith(":0"))) throw new Error("no verses found in one of the two files");
    return last;
  });
  if (ends[0] !== ends[1]) throw new Error(`the two files end at different verses (${ends.join(", ")})`);

  const num = (point) => point.split(":").map(Number);
  const order = [...new Set(sides.flatMap((ps) => ps.flatMap((p) => p.points)))].sort(
    (x, y) => num(x)[0] - num(y)[0] || num(x)[1] - num(y)[1],
  );
  const at = new Map(order.map((p, i) => [p, i]));
  const byRef = new Map();
  sides.forEach((pieces, side) => {
    for (const p of pieces) {
      if (!byRef.has(p.ref)) {
        byRef.set(p.ref, { ref: p.ref, from: at.get(p.points[0]), to: at.get(p.points.at(-1)), texts: [{}, {}] });
      }
      const texts = byRef.get(p.ref).texts[side];
      for (const [marker, own] of Object.entries(p.texts)) (texts[marker] ??= []).push(...own);
    }
  });
  const drops = [];
  const gains = [];
  for (const { ref, from, to, texts: [a, b] } of [...byRef.values()].sort((x, y) => x.from - y.from || x.to - y.to)) {
    for (const marker of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const [was, is] = [a[marker] ?? [], b[marker] ?? []];
      const d = { ref, marker, before: was.length, after: is.length };
      const n = d.after - d.before;
      if (n < 0) drops.push({ d, from, to, left: -n, texts: without(was, is) });
      if (n > 0) gains.push({ d, from, to, left: n, texts: without(is, was) });
    }
  }
  const lost = [];
  const moved = [];
  for (const x of drops) {
    const into = [];
    for (const text of x.texts) {
      if (x.left === 0) break;
      const g = gains.find(
        (y) => y.left > 0 && y.d.marker === x.d.marker && y.from <= x.to + 1 && x.from <= y.to + 1 && y.texts.includes(text),
      );
      if (!g) continue;
      g.texts = without(g.texts, [text]);
      g.left--;
      x.left--;
      into.push(g.d.ref);
    }
    if (x.left > 0) lost.push(x.d);
    else moved.push({ ...x.d, to: into.join(", ") });
  }
  return { lost, moved };
}

// One day's check covers the exports merged in the 24 hours up to 07:00 UTC of
// that day, whichever run sent them and whenever it did. The hour is after the
// 05:30 nightly's merges (the latest so far was 06:43) and before the watchdog's
// own start (02:17 US Central: 07:17 UTC in summer, 08:17 in winter), so
// consecutive days leave no gap and share nothing.
const DAY_ENDS = "07:00:00Z";
const REPOS = ["ult", "ust"].map((resource) => dcsResourceFile("GEN", resource).repo);
// 50 commits each. One night needs 2; 12 went back 4.5 months on 2026-12-29.
const MAX_PAGES = 40;

// Our export merges in `repo` with from <= merge time < to. `problem` says why
// the list may be incomplete (null = complete). Door43 lists the newest commit
// first, but one with a wrong clock or a rewritten date can sit out of order, so
// the walk ends at a whole page older than `from`, not at the first such commit.
// `created` is the committer date; for a merge that is when it reached master
// (within 2 s of the PR's merged_at, 7 PRs, 2026-12-29).
// `odd` holds commits titled like an export that parseExportSubject does not
// know, so a changed title format is seen. Not our branches' own commits
// (`bible-editor export: … → <branch>`), which a merge commit would bring along.
// `checkTime` throws when the time limit is used up.
const LIKE_EXPORT = /^bible-editor(?! export: \S+ \S+ → )/;
function exportMerges(repo, from, to, io, checkTime) {
  const merges = new Map(); // by sha: a commit landing between two reads repeats one
  const odd = new Map();
  const found = (problem) => ({ merges: [...merges.values()], odd: [...odd.values()], problem });
  let reached = false;
  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      checkTime();
      const batch = io.commits(repo, page);
      if (batch.length === 0 && !reached) throw new Error(`Door43 listed no commits on page ${page}`);
      let older = 0;
      for (const c of batch) {
        const at = Date.parse(c.created);
        if (Number.isNaN(at)) throw new Error(`commit ${c.sha} has no readable date`);
        if (at < from) older++;
        // A PR merged with a merge commit instead of a squash carries its title in quotes.
        const title = String(c.commit?.message ?? "").replace(/^Merge pull request '/, "");
        const merge = parseExportSubject(title);
        if (at < from || at >= to) continue;
        if (merge) merges.set(c.sha, { ...merge, at, commit: c });
        else if (LIKE_EXPORT.test(title)) odd.set(c.sha, c);
      }
      if (older === batch.length) return found(null);
      reached ||= older > 0;
    }
    throw new Error(`${MAX_PAGES} pages of commits did not reach ${new Date(from).toISOString()}`);
  } catch (e) {
    return found(reasonOf(e));
  }
}
const reasonOf = (e) => String(e?.message ?? e).slice(0, 300);

// One result per ULT/UST export merged in `day`'s 24 hours, newest first (so the
// nightly's come before the time limit), then one for each thing that may hide
// an export (status `incomplete`). status:
//   checked      `lost` and `moved` hold compareMarkers()'s result
//   not_checked  `reason` says why (failed fetch, ...)
//   incomplete   not an export: `reason` says why the list may miss some
// An export that failed or whose PR is not merged changed nothing on Door43, so
// it is not here; it is compared on the day it does merge.
// `io` holds the two Door43 reads and `now` the clock, injectable for tests.
// The time limit is checked before each page of commits and each export, not
// inside one.
export function checkExportMarkers(day, io, { budgetMs = 5 * 60_000, now = Date.now } = {}) {
  const started = now();
  const to = Date.parse(`${day}T${DAY_ENDS}`);
  if (Number.isNaN(to)) throw new Error(`${day} is not a date`);
  const checkTime = () => {
    if (now() - started >= budgetMs) throw new Error(`time limit of ${budgetMs / 1000}s used up`);
  };
  const walks = REPOS.map((repo) => ({ repo, ...exportMerges(repo, to - 24 * 3_600_000, to, io, checkTime) }));
  const merges = walks.flatMap((w) => w.merges).sort((x, y) => y.at - x.at);
  const results = merges.map(({ book, resource, commit }) => {
    const out = {
      book, resource,
      prNumber: Number(commit.commit.message.split("\n")[0].match(/\(#(\d+)\)/)?.[1]) || null,
      mergedAt: commit.created, mergeSha: commit.sha, beforeSha: commit.parents?.[0]?.sha ?? null,
    };
    try {
      checkTime();
      const file = dcsResourceFile(book, resource);
      if (!file) throw new Error("no Door43 file for it");
      if (!out.beforeSha) throw new Error(`merge ${out.mergeSha} lists no parent`);
      const before = io.fileAt(file.repo, file.path, out.beforeSha);
      const after = io.fileAt(file.repo, file.path, out.mergeSha);
      // An export PR exists because its file differs from master.
      if (before.blobSha === after.blobSha) throw new Error("Door43 served the same file for both commits");
      return { ...out, status: "checked", ...compareMarkers(before.text, after.text) };
    } catch (e) {
      return { ...out, status: "not_checked", reason: reasonOf(e) };
    }
  });
  const incomplete = (reason) => results.push({ status: "incomplete", reason });
  if (started < to) incomplete(`the window is still open until ${new Date(to).toISOString()}, so later merges are missing`);
  for (const { repo, odd, problem } of walks) {
    if (problem) incomplete(`the list of ${repo} exports may be incomplete: ${problem}`);
    for (const c of odd) {
      const title = c.commit.message.split("\n")[0].slice(0, 200);
      incomplete(`title not recognised as an export in ${repo}, commit ${c.sha.slice(0, 10)}: ${title}`);
    }
  }
  return results;
}

export const door43Io = (token) => ({
  commits: (repo, page) => fetchMasterCommits(repo, page, token),
  fileAt: (repo, path, sha) => fetchFileAt(repo, path, sha, token),
});

const SHOWN = 10;
const list = (items, show) =>
  items.slice(0, SHOWN).map(show).join("; ") + (items.length > SHOWN ? `; and ${items.length - SHOWN} more` : "");

// Lines for summary.md's list. `results` is null when the check itself failed
// (the reason is in bundle.errors).
export function exportMarkerLines(results) {
  const head = "- Headings and footnotes removed by ULT/UST exports merged to Door43 in the 24 hours to 07:00 UTC:";
  if (results == null) return [`${head} unknown (check failed)`];
  if (results.length === 0) return [`${head} none merged`];
  const of = (status) => results.filter((r) => r.status === status);
  const checked = of("checked");
  const notChecked = of("not_checked");
  const incomplete = of("incomplete");
  const doubts = [notChecked.length && `${notChecked.length} NOT CHECKED`, incomplete.length && "the list of exports may be incomplete"]
    .filter(Boolean)
    .join(", and ");
  const lost = checked.filter((r) => r.lost.length > 0);
  const moved = checked.filter((r) => r.moved.length > 0);
  const movedCount = moved.reduce((n, r) => n + r.moved.length, 0);
  const name = (r) => `${r.book} ${r.resource.toUpperCase()}${r.prNumber ? ` (PR #${r.prNumber})` : ""}`;
  const lines = [
    `${head} ${checked.length} export(s) checked` +
      (lost.length
        ? `, **CHECK THIS: fewer in ${lost.reduce((n, r) => n + r.lost.length, 0)} place(s)**. Not proof of a loss: a footnote or ` +
          `label can be deleted on purpose. A heading is listed under the verse it follows in the file`
        : movedCount
          ? `, 0 lost, ${movedCount} moved to a neighbouring verse`
          : checked.length
            ? ", none"
            : "") +
      (doubts ? `${lost.length ? ". Also" : ", but"} **${doubts}**, so not a clean result` : ""),
  ];
  for (const r of lost) lines.push(`  - ${name(r)}: ${list(r.lost, (d) => `${d.ref} ${d.marker} ${d.before}->${d.after}`)}`);
  for (const r of moved) lines.push(`  - Moved, not lost: ${name(r)}: ${list(r.moved, (d) => `${d.ref} ${d.marker} to ${d.to}`)}`);
  for (const r of notChecked) lines.push(`  - NOT CHECKED: ${name(r)}: ${r.reason.replace(/\s+/g, " ")}`);
  for (const r of incomplete) lines.push(`  - NOT CHECKED: ${r.reason.replace(/\s+/g, " ")}`);
  return lines;
}
