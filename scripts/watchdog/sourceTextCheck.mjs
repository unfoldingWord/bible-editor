// Sync watchdog: does our copy of the source text still match Door43 (#1576)?
// READ-ONLY: SELECTs through the query function passed in, and Door43 GETs.
//
// The nightly sync keeps an edited verse's `\zaln-s` source attributes when
// they match the UHB/UGNT and Door43's do not (onlyTargetMatchesSource,
// api/src/importParsers.ts, #946). "The UHB/UGNT" there is our own `verses`
// rows, which nothing refreshes automatically. If Door43 corrects its source
// text and ULT/UST together, our stale copy makes the sync decline those
// corrections without a flag. This names the books whose copy is stale.
//
// Compared per verse: each source word's text, strong, lemma and morph, in
// order, exactly as stored (no Unicode folding). Punctuation, paragraph
// markers and footnotes are not compared.
//
// Three outcomes per book: match, differs, or NOT CHECKED with a reason. Any
// doubt about either side is "not checked", never "match" and never "differs".
// Every book is read each night: nothing records which Door43 file our rows
// came from, so an unchanged Door43 file does not prove our rows still match.
import crypto from "node:crypto";

import { BOOK_NUMBERS, NT_BOOKS } from "../../api/src/dcsSources.ts";
import { extractVersesForRange } from "../../api/src/importParsers.ts";
import { collectSourceWords } from "../../web/src/lib/highlight.ts";

const DOOR43 = "https://git.door43.org";
export const REPO = { UHB: "hbo_uhb", UGNT: "el-x-koine_ugnt" };

// Every loaded book, with how many source rows we hold (0 = none).
export const BOOKS_SQL = `SELECT book, sum(bible_version = 'UHB') uhb, sum(bible_version = 'UGNT') ugnt
  FROM verses GROUP BY book ORDER BY book`;

export const rowsSql = (book, version) =>
  `SELECT chapter, verse, content_json FROM verses WHERE book = '${book}' AND bible_version = '${version}'`;

const wordKeys = (content) => {
  if (!Array.isArray(content?.verseObjects)) throw new Error("no verseObjects");
  return collectSourceWords(content.verseObjects).map(({ text, node }) =>
    JSON.stringify([text, node.strong ?? "", node.lemma ?? "", node.morph ?? ""]),
  );
};

// rows: [{ chapter, verse, content_json }] -> Map "chapter:verse" -> word keys.
// Throws on a row it cannot read.
function wordsByRef(rows) {
  const out = new Map();
  for (const r of rows) {
    const ref = `${r.chapter}:${r.verse}`;
    try {
      out.set(ref, wordKeys(JSON.parse(r.content_json)));
    } catch (e) {
      throw new Error(`${ref} unreadable: ${e?.message ?? e}`);
    }
  }
  return out;
}

// Verses whose source words differ, in chapter/verse order:
// [{ ref, how: "words" | "not in our copy" | "not on Door43" }].
// Throws when either side cannot be read as a whole book.
export function compareSourceBook(ourRows, usfmText) {
  const ours = wordsByRef(ourRows);
  // The same range as the book import (bookImport.ts insertVerses).
  const theirs = wordsByRef(
    extractVersesForRange(usfmText, 1, 999).map((v) => ({ chapter: v.chapter, verse: v.verse, content_json: v.contentJson })),
  );
  for (const [side, m] of [["our copy", ours], ["the Door43 file", theirs]]) {
    if (![...m.values()].some((w) => w.length > 0)) throw new Error(`no source words found in ${side}`);
  }
  const out = [];
  for (const ref of new Set([...ours.keys(), ...theirs.keys()])) {
    const a = ours.get(ref);
    const b = theirs.get(ref);
    if (!a) out.push({ ref, how: "not in our copy" });
    else if (!b) out.push({ ref, how: "not on Door43" });
    else if (a.join("\n") !== b.join("\n")) out.push({ ref, how: "words" });
  }
  const n = (ref) => ref.split(":").map(Number);
  return out.sort((x, y) => n(x.ref)[0] - n(y.ref)[0] || n(x.ref)[1] - n(y.ref)[1]);
}

// The file's bytes as text, only when they hash to the git blob sha Door43's
// tree lists for it. That is the completeness check: these raw files arrive
// gzipped with no Content-Length, so a cut-off body is otherwise invisible.
// Fetching by sha also means a push during the run cannot mix two versions.
export function verifiedText(bytes, blobSha) {
  const got = crypto.createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  if (got !== blobSha) throw new Error(`Door43 file incomplete or altered (${bytes.length} bytes, blob ${got}, expected ${blobSha})`);
  return Buffer.from(bytes).toString("utf8");
}

async function httpGet(url, signal) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`Door43 HTTP ${res.status} for ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

// path -> blob sha for every file on the repo's master.
export async function masterBlobs(repo, get = httpGet, signal) {
  const url = `${DOOR43}/api/v1/repos/unfoldingWord/${repo}/git/trees/master?per_page=1000`;
  const tree = JSON.parse((await get(url, signal)).toString("utf8"))?.tree;
  if (!Array.isArray(tree)) throw new Error(`Door43 file list for ${repo} has no tree`);
  return new Map(tree.map((t) => [t.path, t.sha]));
}

// One file's verified text; `blobs` is masterBlobs() of the same repo.
export async function sourceFileText(repo, path, blobs, get = httpGet, signal) {
  const sha = blobs.get(path);
  if (!sha) throw new Error(`${path} is not in Door43's ${repo} file list`);
  return verifiedText(await get(`${DOOR43}/unfoldingWord/${repo}/raw/blob/${sha}`, signal), sha);
}

// query(sql, signal) -> rows; get(url, signal) -> Buffer (injectable for tests).
// Throws only when the list of loaded books cannot be read; every other
// failure is that book's notChecked reason. After budgetMs everything still
// running is aborted and those books are not checked.
export async function checkSourceText({ query, get = httpGet, concurrency = 4, budgetMs = 60_000 }) {
  const started = Date.now();
  const signal = AbortSignal.timeout(budgetMs);
  const books = await query(BOOKS_SQL, signal);
  if (books.length === 0) throw new Error("no loaded books found");
  const result = { matching: [], differing: [], notChecked: [] };

  const blobs = {};
  const blobsFor = (repo) => (blobs[repo] ??= masterBlobs(repo, get, signal));

  const checkBook = async ({ book, uhb, ugnt }) => {
    const version = NT_BOOKS.has(book) ? "UGNT" : "UHB";
    const count = version === "UGNT" ? ugnt : uhb;
    try {
      signal.throwIfAborted();
      const num = Object.hasOwn(BOOK_NUMBERS, book) ? BOOK_NUMBERS[book] : null;
      if (!num) throw new Error("unknown book code");
      if (!count) throw new Error(`we hold no ${version} rows for it`);
      const repo = REPO[version];
      const text = await sourceFileText(repo, `${num}-${book}.usfm`, await blobsFor(repo), get, signal);
      const rows = await query(rowsSql(book, version), signal);
      if (rows.length !== count) throw new Error(`read ${rows.length} of our ${count} ${version} rows`);
      const verses = compareSourceBook(rows, text);
      if (verses.length === 0) result.matching.push(book);
      else result.differing.push({ book, version, count: verses.length, verses });
    } catch (e) {
      const reason = signal.aborted ? `time budget of ${budgetMs / 1000}s used up` : String(e?.message ?? e).slice(0, 300);
      result.notChecked.push({ book, version, reason });
    }
  };

  const queue = [...books];
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (queue.length > 0) await checkBook(queue.shift());
    }),
  );
  result.matching.sort();
  for (const k of ["differing", "notChecked"]) result[k].sort((a, b) => a.book.localeCompare(b.book));
  return { ...result, elapsedMs: Date.now() - started };
}

const SHOWN_VERSES = 5;

// Lines for summary.md's list. `result` is null when the check itself failed
// (the reason is in bundle.errors).
export function sourceTextLines(result) {
  if (result == null) return [`- Source text (UHB/UGNT) against Door43: unknown (check failed)`];
  const { matching, differing, notChecked } = result;
  const checked = matching.length + differing.length;
  const lines = [];
  if (differing.length === 0) {
    lines.push(
      notChecked.length === 0
        ? `- Source text (UHB/UGNT) against Door43: ${checked} books checked, all match`
        : `- Source text (UHB/UGNT) against Door43: ${checked} books checked, none differ, but **${notChecked.length} NOT CHECKED**, so not a clean result`,
    );
  } else {
    lines.push(
      `- Source text (UHB/UGNT) against Door43: **OUT OF DATE in ${differing.length} of ${checked} books checked**` +
        `${notChecked.length ? ` (plus ${notChecked.length} NOT CHECKED)` : ""}. Until our copy is refreshed, the nightly sync can ` +
        `decline Door43's matching ULT/UST corrections without a flag. A refresh is a production write and needs approval: ` +
        `\`scripts/refresh-uhb.mjs\` generates the SQL for both (it writes nothing for a book it rejects, so read its output)`,
    );
    for (const d of differing) {
      const shown = d.verses.slice(0, SHOWN_VERSES).map((v) => (v.how === "words" ? v.ref : `${v.ref} ${v.how}`));
      const more = d.count > SHOWN_VERSES ? `, and ${d.count - SHOWN_VERSES} more` : "";
      lines.push(`  - ${d.book} ${d.version}: ${d.count} verse(s) differ: ${shown.join(", ")}${more}`);
    }
  }
  // One line per reason: a Door43 outage gives every book the same one.
  const byReason = new Map();
  for (const u of notChecked) byReason.set(u.reason, [...(byReason.get(u.reason) ?? []), u.book]);
  for (const [reason, names] of byReason) lines.push(`  - NOT CHECKED: ${names.join(", ")}: ${reason.replace(/\s+/g, " ")}`);
  return lines;
}
