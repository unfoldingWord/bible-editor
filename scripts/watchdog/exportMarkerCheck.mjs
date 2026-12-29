// Sync watchdog: did tonight's export take headings, labels or footnotes out of
// a ULT/UST file on Door43 (#1602)? READ-ONLY: Door43 GETs, plus one SELECT
// done by collect.mjs.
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
import { fetchFileAt, fetchFileCommits, isOurExportSubject } from "./exportRevertCheck.mjs";

// The night's run and the same-day re-send of a run that died
// (api/src/nightlyResend.ts).
export const exportItemsSql = (day) => `SELECT book, resource, status, details_json FROM sync_run_log
  WHERE run_id IN ('nightly-${day}','resend-${day}') AND event_type = 'item_terminal'
    AND status IN ('success','failure') AND resource IN ('ult','ust') ORDER BY book, resource, run_id`;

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

// Each ULT/UST export of the night, in order, one result per pull request.
// status:
//   checked      `lost` and `moved` hold compareMarkers()'s result
//   not_checked  `reason` says why (PR not merged, failed fetch, ...)
// A success row with dcsChanged false is compared too: the export's branch
// already held the bytes, and its PR can merge tonight. (A file equal to
// master is recorded as a skip, which exportItemsSql leaves out.)
// `io` holds the two Door43 reads and `now` the clock, injectable for tests.
// The time limit is checked before each export, not inside one.
export function checkExportMarkers(rows, io, { budgetMs = 5 * 60_000, now = Date.now } = {}) {
  const started = now();
  const seen = new Set();
  return rows.flatMap(({ book, resource, status, details_json }) => {
    const out = { book, resource, prNumber: null };
    try {
      const details = JSON.parse(details_json ?? "{}");
      out.prNumber = details.prNumber ?? null;
      if (status === "failure") throw new Error(`the export failed: ${details.dcsSkippedReason ?? "no reason recorded"}`);
      const key = `${book} ${resource} ${out.prNumber}`;
      if (out.prNumber && seen.has(key)) return [];
      seen.add(key);
      if (now() - started >= budgetMs) throw new Error(`time limit of ${budgetMs / 1000}s used up`);
      if (!out.prNumber) throw new Error("no pull request number recorded");
      const file = dcsResourceFile(book, resource);
      if (!file) throw new Error("no Door43 file for it");
      // Not details.dcsCommitSha: that is the commit on the export's branch.
      const ours = (c) =>
        isOurExportSubject(c?.commit?.message, book, resource) &&
        c.commit.message.split("\n")[0].includes(`(#${out.prNumber})`);
      const merge = io.commits(file.repo, file.path, (all) => all.some(ours)).find(ours);
      if (!merge) throw new Error(`the merge of PR #${out.prNumber} not found on master (still open, closed, or renamed?)`);
      out.mergeSha = merge.sha;
      out.beforeSha = merge.parents?.[0]?.sha ?? null;
      if (!out.beforeSha) throw new Error(`merge ${merge.sha} lists no parent`);
      const before = io.fileAt(file.repo, file.path, out.beforeSha);
      const after = io.fileAt(file.repo, file.path, out.mergeSha);
      // The merge is in this file's history, so the file must differ.
      if (before.blobSha === after.blobSha) throw new Error("Door43 served the same file for both commits");
      return { ...out, status: "checked", ...compareMarkers(before.text, after.text) };
    } catch (e) {
      return { ...out, status: "not_checked", reason: String(e?.message ?? e).slice(0, 300) };
    }
  });
}

export const door43Io = (token) => ({
  commits: (repo, path, done) => fetchFileCommits(repo, path, token, { done }),
  fileAt: (repo, path, sha) => fetchFileAt(repo, path, sha, token),
});

const SHOWN = 10;
const list = (items, show) =>
  items.slice(0, SHOWN).map(show).join("; ") + (items.length > SHOWN ? `; and ${items.length - SHOWN} more` : "");

// Lines for summary.md's list. `results` is null when the check itself failed
// (the reason is in bundle.errors).
export function exportMarkerLines(results) {
  const head = "- Headings and footnotes removed by tonight's ULT/UST exports:";
  if (results == null) return [`${head} unknown (check failed)`];
  if (results.length === 0) return [`${head} no ULT/UST exports recorded`];
  const of = (status) => results.filter((r) => r.status === status);
  const checked = of("checked");
  const notChecked = of("not_checked");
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
          : ", none") +
      (notChecked.length ? `${lost.length ? ". Also" : ", but"} **${notChecked.length} NOT CHECKED**, so not a clean result` : ""),
  ];
  for (const r of lost) lines.push(`  - ${name(r)}: ${list(r.lost, (d) => `${d.ref} ${d.marker} ${d.before}->${d.after}`)}`);
  for (const r of moved) lines.push(`  - Moved, not lost: ${name(r)}: ${list(r.moved, (d) => `${d.ref} ${d.marker} to ${d.to}`)}`);
  for (const r of notChecked) lines.push(`  - NOT CHECKED: ${name(r)}: ${r.reason.replace(/\s+/g, " ")}`);
  return lines;
}
