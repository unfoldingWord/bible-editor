// Whole-verse sort_order plan for the tn/tq reimport (issue #1404).
//
// The export renders a verse's rows in `sort_order` order (exportWorkflow.ts:
// `ORDER BY chapter, verse, sort_order ASC NULLS LAST, id`), so within one
// verse every row's number has to be on one scale. The reimport used to number
// rows one at a time: a row master rewrote got master position x 100, while a
// row it left alone (content already matched, or a person had edited it) kept
// whatever number an older import gave it. When an older import numbered the
// verse differently (it held more notes, say), the two scales interleaved and
// the next export wrote a scrambled order to master. NUM 1:2 on 2026-11-13:
// seven rows renumbered 100..1000, m53p kept 1300, d3n2/zwf2 kept 1500/1600,
// so m53p moved from 5th to 8th.
//
// This module decides, per verse and BEFORE any write, which number each row
// should carry, so every write path and one final sort-only batch agree.
//
//  1. Who owns the verse's order. If a person changed anything in the verse
//     in-app since the last export master is confirmed to hold (a live row
//     with `last_change_source='user'` and `updated_at` at or after
//     `master_confirmed_at`), D1's order stands: that person's reorder (the
//     HOS 11 reorder-revert fix) may not have reached master yet. Any user
//     action counts, not only `reorder`, because a later edit, preserve or
//     trash on a dragged row replaces its `reorder` stamp. With no confirmed
//     export at all, only a `reorder` stamp counts (otherwise every verse a
//     person ever touched would hold master's order back forever). Otherwise
//     master owns the order. tq has no in-app reorder, so master always owns
//     a tq verse.
//
//  2. The target order. Master-owned: master's order, with each D1-only row
//     (an unexported in-app note, say) kept right after the row it follows in
//     D1 now. D1-owned: D1's order, with each row entering from master placed
//     right after its master predecessor.
//
//  3. The numbers. If the existing rows' numbers already rise along the
//     target order, they are kept (no churn on a clean verse, and a content
//     rewrite no longer moves its row), and each run of entering rows gets
//     numbers between its neighbours. If they do not rise, a number is NULL,
//     or an entering run has no room, the whole verse is renumbered 100, 200,
//     ... along the target order, so written and unwritten rows never mix
//     scales.
//
// Known limits: there is no stored "order at last export" to compare with, so
// when both a person and master reordered the same verse since that export,
// the person's order wins and the next export carries it to master. And if
// master rewrites every row a person touched AND that night's export is held,
// the user-change evidence is gone the night after.
//
// Pure: no D1, no clock. bookReimport.ts reads the rows and applies the plan.

export interface LiveOrderRow {
  id: string;
  chapter: number;
  verse: number;
  sort_order: number | null;
  last_change_action: string | null;
  last_change_source: string | null;
  updated_at: number | null;
}

export interface IncomingOrderRow {
  id: string;
  chapter: number;
  verse: number;
}

/** Key for a planned number: the same id can be planned in two verses when master moved it. */
export function verseOrderKey(id: string, chapter: number, verse: number): string {
  return `${id}@${chapter}:${verse}`;
}

export interface VerseOrderPlan {
  /** verseOrderKey -> planned sort_order. Absent = no plan (caller keeps its old numbering). */
  planned: Map<string, number>;
  /** Verses whose order D1 keeps because a person changed the verse since the last confirmed export. */
  localOwnedVerses: number;
  /** Verses renumbered as a whole. */
  renumberedVerses: number;
}

/**
 * A person's in-app change that master has not yet been confirmed to hold.
 * A change stamped in the same second as the confirmation counts as pending
 * (`>=`, matching the locked-book mirror; issue #1456): the safe direction,
 * since master_confirmed_at alone cannot show which side of it the change fell.
 */
export function isPendingUserChange(r: LiveOrderRow, confirmedAt: number | null): boolean {
  if (r.last_change_source !== "user") return false;
  if (confirmedAt == null) return r.last_change_action === "reorder";
  return (r.updated_at ?? 0) >= confirmedAt;
}

// The export's order: sort_order ascending with NULLs last, then id.
function compareLive(a: LiveOrderRow, b: LiveOrderRow): number {
  const an = a.sort_order == null;
  const bn = b.sort_order == null;
  if (an !== bn) return an ? 1 : -1;
  if (!an && a.sort_order !== b.sort_order) return (a.sort_order as number) - (b.sort_order as number);
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// Insert each `others` id (in its given order) right after the nearest
// preceding id from `order` that is already in `base`; at the front when
// nothing precedes it. `order` is the sequence the anchors are read from.
function anchorInto(base: string[], order: string[], others: Set<string>): string[] {
  const target = [...base];
  let lastPlaced: string | null = null;
  let front = 0;
  for (const id of order) {
    if (!others.has(id)) {
      if (target.includes(id)) lastPlaced = id;
      continue;
    }
    if (lastPlaced == null) target.splice(front++, 0, id);
    else target.splice(target.indexOf(lastPlaced) + 1, 0, id);
    lastPlaced = id;
  }
  return target;
}

interface VerseTarget {
  chapter: number;
  verse: number;
  /** D1's live rows in the export's order. */
  local: LiveOrderRow[];
  /** The order the verse should have (steps 1 and 2 above). */
  target: string[];
  localOwned: boolean;
}

// Steps 1 and 2 for every verse master's file carries. Shared by the plan
// and by the nightly chapter gate (orderChangedChapters), so the two cannot
// disagree about which verses master's order would move.
function verseTargets(
  kind: "tn" | "tq",
  incoming: IncomingOrderRow[],
  live: LiveOrderRow[],
  confirmedAt: number | null,
): VerseTarget[] {
  // Master's ids per verse, in file order (a duplicated id keeps its first slot).
  const masterByVerse = new Map<string, { chapter: number; verse: number; ids: string[] }>();
  for (const r of incoming) {
    const k = `${r.chapter}:${r.verse}`;
    let v = masterByVerse.get(k);
    if (!v) masterByVerse.set(k, (v = { chapter: r.chapter, verse: r.verse, ids: [] }));
    if (!v.ids.includes(r.id)) v.ids.push(r.id);
  }
  const liveByVerse = new Map<string, LiveOrderRow[]>();
  for (const r of live) {
    const k = `${r.chapter}:${r.verse}`;
    let v = liveByVerse.get(k);
    if (!v) liveByVerse.set(k, (v = []));
    v.push(r);
  }

  const out: VerseTarget[] = [];
  for (const [k, { chapter, verse, ids: masterIds }] of masterByVerse) {
    const local = (liveByVerse.get(k) ?? []).slice().sort(compareLive);
    const localIds = local.map((r) => r.id);
    const localSet = new Set(localIds);
    const masterSet = new Set(masterIds);

    const localOwned = kind === "tn" && local.some((r) => isPendingUserChange(r, confirmedAt));
    const target = localOwned
      ? // D1's order; rows entering from master go after their master predecessor.
        anchorInto(localIds, masterIds, new Set(masterIds.filter((id) => !localSet.has(id))))
      : // Master's order; D1-only rows stay after the row they follow in D1.
        anchorInto(masterIds, localIds, new Set(localIds.filter((id) => !masterSet.has(id))));
    out.push({ chapter, verse, local, target, localOwned });
  }
  return out;
}

/**
 * Chapters where master's file would move a row D1 already holds in that
 * verse (issue #1411). The nightly chapter gate compares content only, so a
 * chapter whose only Door43 change is note order was never applied. Only an
 * ORDER difference counts: a verse already in the target order is not flagged
 * even when its numbers are NULL or on an odd scale, so a chapter with no
 * order change is never rewritten for its numbering alone. A verse a person
 * reordered (or otherwise changed) in-app since the last confirmed export
 * keeps D1's order, exactly as in planVerseSortOrders, so it does not flag
 * its chapter either. Rows entering from master or leaving it are content
 * changes the gate already catches.
 */
export function orderChangedChapters(
  kind: "tn" | "tq",
  incoming: IncomingOrderRow[],
  live: LiveOrderRow[],
  confirmedAt: number | null,
): Set<number> {
  const changed = new Set<number>();
  for (const { chapter, local, target } of verseTargets(kind, incoming, live, confirmedAt)) {
    if (changed.has(chapter)) continue;
    const localSet = new Set(local.map((r) => r.id));
    const want = target.filter((id) => localSet.has(id));
    if (want.some((id, i) => id !== local[i].id)) changed.add(chapter);
  }
  return changed;
}

export function planVerseSortOrders(
  kind: "tn" | "tq",
  incoming: IncomingOrderRow[],
  live: LiveOrderRow[],
  confirmedAt: number | null,
): VerseOrderPlan {
  const planned = new Map<string, number>();
  let localOwnedVerses = 0;
  let renumberedVerses = 0;

  for (const { chapter, verse, local, target, localOwned } of verseTargets(kind, incoming, live, confirmedAt)) {
    if (localOwned) localOwnedVerses++;
    const numbers = keepNumbers(target, new Map(local.map((r) => [r.id, r.sort_order])));
    const key = (id: string) => verseOrderKey(id, chapter, verse);
    if (numbers) {
      for (const [id, n] of numbers) planned.set(key(id), n);
    } else {
      renumberedVerses++;
      target.forEach((id, i) => planned.set(key(id), (i + 1) * 100));
    }
  }
  return { planned, localOwnedVerses, renumberedVerses };
}

// Keep every existing row's number and slot the rest between their
// neighbours, or return null when that cannot give a strictly rising
// sequence along `target` (existing numbers out of order, a NULL number, or
// no integer room for an entering run).
function keepNumbers(target: string[], current: Map<string, number | null>): Map<string, number> | null {
  const out = new Map<string, number>();
  let prev: number | null = null;
  let run: string[] = [];
  const flush = (next: number | null): boolean => {
    if (run.length === 0) return true;
    const lo = prev ?? 0;
    if (next == null) {
      run.forEach((id, n) => out.set(id, lo + (n + 1) * 100));
    } else {
      const step = (next - lo) / (run.length + 1);
      const values = run.map((_, n) => Math.floor(lo + step * (n + 1)));
      if (!values.every((v, n) => v > lo && v < next && (n === 0 || v > values[n - 1]))) return false;
      run.forEach((id, n) => out.set(id, values[n]));
    }
    run = [];
    return true;
  };
  for (const id of target) {
    if (!current.has(id)) {
      run.push(id);
      continue;
    }
    const n = current.get(id);
    if (n == null || (prev != null && n <= prev)) return null;
    if (!flush(n)) return null;
    out.set(id, n);
    prev = n;
  }
  return flush(null) ? out : null;
}

/**
 * Export guard (issue #1495): put each verse of a rendered tn/tq TSV in the
 * order the nightly sync's own plan gives it, so an export never moves a
 * note on Door43 that nobody reordered.
 *
 * The export renders D1's `sort_order`, and D1's numbers can be stale: a
 * tie or an older scale (the pre-#1404 numbering) that no nightly fixed,
 * because the sync skips a book whose Door43 file did not change. On
 * 2026-11-25 that moved AMO 1:9 `piuv` from 4th to 2nd (a 400/400 tie with
 * `y00g`, broken by id). Running planVerseSortOrders against master here
 * means the same ownership rule applies at export as at sync: master owns a
 * verse's order unless a person changed that verse in-app since the last
 * confirmed export, and a note only in D1 stays after the note it follows.
 *
 * Known limit, the sync's own: a verse a person changed in any way since the
 * last confirmed export keeps D1's order (a reorder stamp is overwritten by a
 * later edit, so an edit has to count). In such a verse only ties are broken
 * by master's order; stale numbers on two scales still ship D1's order.
 *
 * Only line order changes; every line is shipped byte-for-byte. Lines are
 * reordered within a contiguous run of one D1 verse and one Reference cell
 * (the render sorts by reference, and that order stays). A rendered line whose id
 * `live` lacks, or a run with an unplanned row, is left where it is.
 */
export function orderRenderedTsvLikeMaster(
  kind: "tn" | "tq",
  renderedTsv: string,
  incoming: IncomingOrderRow[],
  live: LiveOrderRow[],
  confirmedAt: number | null,
): { content: string; reorderedVerses: number } {
  // A tie in D1's numbers says nothing about which row comes first; the
  // export used to break it by id. Break it by master's file order instead,
  // so a verse D1 owns (a person edited it in-app) still keeps Door43's order
  // between tied rows. sort_order is REAL (fractions exist), so the numbers
  // are replaced by each row's rank within its verse: distinct numbers keep
  // their order, and only equal ones are split, by master position then id.
  // The ranks order rows in memory only; the export never writes them back.
  const masterPos = new Map<string, number>();
  incoming.forEach((r, i) => {
    const k = verseOrderKey(r.id, r.chapter, r.verse);
    if (!masterPos.has(k)) masterPos.set(k, i);
  });
  const byVerse = new Map<string, LiveOrderRow[]>();
  for (const r of live) {
    const k = `${r.chapter}:${r.verse}`;
    let v = byVerse.get(k);
    if (!v) byVerse.set(k, (v = []));
    v.push(r);
  }
  const tieBroken: LiveOrderRow[] = [];
  for (const rows of byVerse.values()) {
    const pos = (r: LiveOrderRow) => masterPos.get(verseOrderKey(r.id, r.chapter, r.verse)) ?? Infinity;
    const numbered = rows
      .filter((r) => r.sort_order != null)
      .sort(
        (a, b) =>
          (a.sort_order as number) - (b.sort_order as number) ||
          pos(a) - pos(b) ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      );
    numbered.forEach((r, i) => tieBroken.push({ ...r, sort_order: (i + 1) * 100 }));
    for (const r of rows) if (r.sort_order == null) tieBroken.push(r);
  }
  const { planned } = planVerseSortOrders(kind, incoming, tieBroken, confirmedAt);
  const verseOf = new Map(live.map((r) => [r.id, r]));
  const lines = renderedTsv.split("\n");
  const out: string[] = [lines[0]];
  let reorderedVerses = 0;
  let run: { line: string; n: number | undefined }[] = [];
  let runKey: string | null = null;
  const flush = () => {
    if (run.length > 1 && run.every((r) => r.n !== undefined)) {
      const sorted = run.slice().sort((a, b) => (a.n as number) - (b.n as number));
      if (sorted.some((r, i) => r !== run[i])) reorderedVerses++;
      run = sorted;
    }
    for (const r of run) out.push(r.line);
    run = [];
    runKey = null;
  };
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const id = line.split("\t")[1]?.trim();
    const row = id ? verseOf.get(id) : undefined;
    if (!row) {
      flush();
      out.push(line);
      continue;
    }
    // The render sorts by reference first (a bridge "1:9-10" before "1:9";
    // "1:intro" apart from "1:front"), so only lines with the same Reference
    // cell AND the same D1 verse are reordered against each other.
    const key = `${row.chapter}:${row.verse}|${line.split("\t")[0]}`;
    if (key !== runKey) flush();
    runKey = key;
    run.push({ line, n: planned.get(verseOrderKey(row.id, row.chapter, row.verse)) });
  }
  flush();
  return { content: out.join("\n"), reorderedVerses };
}
