// Export keeps Door43's note order within a verse (issue #1495).
//
// A stale D1 sort_order (a tie, or numbers from an older import) used to ship
// as-is: on 2026-11-25 the AMO lock & push moved 1:9 `piuv` from 4th to 2nd on
// Door43 because it tied `y00g` at 400 and the export breaks ties by id.
// orderRenderedTsvLikeMaster puts each verse of the render in the order the
// nightly sync's own plan (planVerseSortOrders) gives it: master's order,
// unless a person changed that verse in-app since the last confirmed export.
//
//   node --experimental-strip-types --no-warnings src/exportNoteOrder.test.mjs

import assert from "node:assert/strict";
import { orderRenderedTsvLikeMaster } from "./tsvVerseOrder.ts";

let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (e) {
    failed++;
    console.error(`not ok - ${name}`);
    console.error(e);
  }
}

const HEADER = "Reference\tID\tTags\tSupportReference\tQuote\tOccurrence\tNote";
const line = (ref, id) => `${ref}\t${id}\t\t\tq-${id}\t1\tnote ${id}`;
const tsv = (rows) => [HEADER, ...rows.map(([ref, id]) => line(ref, id))].join("\n") + "\n";
const idsOf = (content) =>
  content
    .split("\n")
    .slice(1)
    .filter((l) => l.length > 0)
    .map((l) => l.split("\t")[1]);
const incomingOf = (rows) =>
  rows.map(([ref, id]) => {
    const [ch, v] = ref.split(":").map((n) => parseInt(n, 10));
    return { id, chapter: ch, verse: v };
  });
const liveRow = (id, chapter, verse, sort_order, extra = {}) => ({
  id,
  chapter,
  verse,
  sort_order,
  last_change_action: null,
  last_change_source: null,
  updated_at: 0,
  ...extra,
});

const CONFIRMED_AT = 1_795_000_000;

// AMO 1:9 as it stood before the 2026-11-25 export.
const masterRows = [
  ["1:8", "aaaa"],
  ["1:9", "b986"],
  ["1:9", "y00g"],
  ["1:9", "igil"],
  ["1:9", "piuv"],
  ["1:9", "es6m"],
  ["1:10", "zzzz"],
];
// The export's render: ORDER BY sort_order, id breaks the 400/400 tie by id.
const renderedRows = [
  ["1:8", "aaaa"],
  ["1:9", "b986"],
  ["1:9", "piuv"],
  ["1:9", "y00g"],
  ["1:9", "igil"],
  ["1:9", "es6m"],
  ["1:10", "zzzz"],
];
const live = [
  liveRow("aaaa", 1, 8, 100),
  liveRow("b986", 1, 9, 300),
  liveRow("y00g", 1, 9, 400),
  liveRow("piuv", 1, 9, 400),
  liveRow("igil", 1, 9, 500),
  liveRow("es6m", 1, 9, 550),
  liveRow("zzzz", 1, 10, 100),
];

test("AMO 1:9: a sort_order tie no longer moves piuv on Door43", () => {
  const out = orderRenderedTsvLikeMaster("tn", tsv(renderedRows), incomingOf(masterRows), live, CONFIRMED_AT);
  assert.deepEqual(idsOf(out.content), masterRows.map(([, id]) => id));
  assert.equal(out.reorderedVerses, 1);
});

test("rows are moved whole: every cell of a moved line is unchanged", () => {
  const out = orderRenderedTsvLikeMaster("tn", tsv(renderedRows), incomingOf(masterRows), live, CONFIRMED_AT);
  const before = new Set(tsv(renderedRows).split("\n"));
  for (const l of out.content.split("\n")) assert.ok(before.has(l), `line changed: ${l}`);
  assert.ok(out.content.endsWith("\n"));
});

test("a render already in master's order comes back byte-identical", () => {
  const content = tsv(masterRows);
  const out = orderRenderedTsvLikeMaster("tn", content, incomingOf(masterRows), live, CONFIRMED_AT);
  assert.equal(out.content, content);
  assert.equal(out.reorderedVerses, 0);
});

test("a person's in-app reorder not yet on Door43 still ships", () => {
  // The translator dragged piuv up after the last confirmed export: D1 owns 1:9.
  const userLive = live.map((r) =>
    r.id === "piuv"
      ? { ...r, sort_order: 350, last_change_action: "reorder", last_change_source: "user", updated_at: CONFIRMED_AT + 60 }
      : r,
  );
  const out = orderRenderedTsvLikeMaster("tn", tsv(renderedRows), incomingOf(masterRows), userLive, CONFIRMED_AT);
  assert.deepEqual(idsOf(out.content), renderedRows.map(([, id]) => id));
  assert.equal(out.reorderedVerses, 0);
});

test("tq has no in-app reorder: master's order always wins", () => {
  const userLive = live.map((r) =>
    r.id === "piuv" ? { ...r, last_change_source: "user", last_change_action: "update", updated_at: CONFIRMED_AT + 60 } : r,
  );
  const out = orderRenderedTsvLikeMaster("tq", tsv(renderedRows), incomingOf(masterRows), userLive, CONFIRMED_AT);
  assert.deepEqual(idsOf(out.content), masterRows.map(([, id]) => id));
});

test("a new in-app note keeps its place after the note it follows in D1", () => {
  // new1 exists only in D1, between piuv and y00g in D1's order.
  const rendered = [
    ["1:9", "b986"],
    ["1:9", "piuv"],
    ["1:9", "new1"],
    ["1:9", "y00g"],
    ["1:9", "igil"],
    ["1:9", "es6m"],
  ];
  const l2 = [...live.filter((r) => r.verse === 9), liveRow("new1", 1, 9, 450)];
  // new1 sorts after both 400s in D1 (450). The 400/400 tie breaks by
  // master's order (y00g, then piuv), so new1's D1 predecessor is piuv, and it
  // stays right after piuv wherever master puts piuv.
  const master = masterRows.filter(([ref]) => ref === "1:9");
  const out = orderRenderedTsvLikeMaster("tn", tsv(rendered), incomingOf(master), l2, CONFIRMED_AT);
  assert.deepEqual(idsOf(out.content), ["b986", "y00g", "igil", "piuv", "new1", "es6m"]);
});

test("verses master does not carry, and front/intro rows, are left alone", () => {
  const rendered = [
    ["front:intro", "intr"],
    ["2:1", "cccc"],
    ["2:1", "bbbb"],
  ];
  const l2 = [liveRow("intr", 0, 0, 100), liveRow("cccc", 2, 1, 100), liveRow("bbbb", 2, 1, 200)];
  const out = orderRenderedTsvLikeMaster("tn", tsv(rendered), incomingOf(masterRows), l2, CONFIRMED_AT);
  assert.deepEqual(idsOf(out.content), ["intr", "cccc", "bbbb"]);
});

test("a rendered row D1 no longer holds (raced delete) keeps its slot and splits the run", () => {
  const rendered = [...renderedRows];
  const l2 = live.filter((r) => r.id !== "y00g");
  const out = orderRenderedTsvLikeMaster("tn", tsv(rendered), incomingOf(masterRows), l2, CONFIRMED_AT);
  // y00g stays 3rd; the runs on either side are ordered independently.
  assert.deepEqual(idsOf(out.content), ["aaaa", "b986", "piuv", "y00g", "igil", "es6m", "zzzz"]);
});

test("a tie in a verse a person edited in-app breaks by Door43's order, not by id", () => {
  // Any in-app change makes D1 own the verse's order (as in the nightly
  // sync), but a tie in D1's numbers carries no order: master's breaks it.
  const master = [
    ["1:9", "b986"],
    ["1:9", "y00g"],
    ["1:9", "piuv"],
  ];
  const rendered = [
    ["1:9", "b986"],
    ["1:9", "piuv"],
    ["1:9", "y00g"],
  ];
  const l2 = [
    liveRow("b986", 1, 9, 100, { last_change_action: "update", last_change_source: "user", updated_at: CONFIRMED_AT + 60 }),
    liveRow("y00g", 1, 9, 200),
    liveRow("piuv", 1, 9, 200),
  ];
  const out = orderRenderedTsvLikeMaster("tn", tsv(rendered), incomingOf(master), l2, CONFIRMED_AT);
  assert.deepEqual(idsOf(out.content), ["b986", "y00g", "piuv"]);
});

test("fractional sort_order values less than 1 apart keep their order (sort_order is REAL)", () => {
  // D1-owned verse (an in-app edit): 100 < 100.5 is a real order, not a tie,
  // even though master lists the rows the other way round.
  const master = [
    ["1:9", "bbbb"],
    ["1:9", "aaaa"],
  ];
  const rendered = [
    ["1:9", "aaaa"],
    ["1:9", "bbbb"],
  ];
  const l2 = [
    liveRow("aaaa", 1, 9, 100, { last_change_action: "reorder", last_change_source: "user", updated_at: CONFIRMED_AT + 60 }),
    liveRow("bbbb", 1, 9, 100.5),
  ];
  const out = orderRenderedTsvLikeMaster("tn", tsv(rendered), incomingOf(master), l2, CONFIRMED_AT);
  assert.deepEqual(idsOf(out.content), ["aaaa", "bbbb"]);
});

test("a bridged reference stays ahead of the single-verse rows it sorts before", () => {
  // The render sorts "1:9-10" before "1:9" (sortRowsByReference); both are D1 verse 9.
  const rendered = [
    ["1:9-10", "rng1"],
    ["1:9", "bbbb"],
    ["1:9", "aaaa"],
  ];
  const l2 = [liveRow("rng1", 1, 9, 300), liveRow("bbbb", 1, 9, 200), liveRow("aaaa", 1, 9, 100)];
  const master = [
    ["1:9-10", "rng1"],
    ["1:9", "aaaa"],
    ["1:9", "bbbb"],
  ];
  const out = orderRenderedTsvLikeMaster("tn", tsv(rendered), incomingOf(master), l2, CONFIRMED_AT);
  assert.deepEqual(idsOf(out.content), ["rng1", "aaaa", "bbbb"]);
});

if (failed > 0) {
  console.error(`${failed} test(s) failed`);
  process.exit(1);
}
