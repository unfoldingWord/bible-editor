import assert from "node:assert/strict";
import { cleanCardClearsDraft, draftGenerationOf } from "./draftSaveState.ts";

// #1549: the draft store is shared by every tab and keyed per row. A tq/twl/tn
// card that has no unsaved typing deletes only a draft it owns: the one its tab
// wrote last, or the one it restored on mount. Another tab's typing stays.
const rec = (generation, updatedAt = 5) => ({
  key: "row:tq:ZEC:abcd",
  payload: { patch: { question: "typed" }, baseline: { question: "old" } },
  expectedVersion: 1,
  updatedAt,
  ...(generation === undefined ? {} : { generation }),
  meta: { kind: "row", rowKind: "tq", id: "abcd", book: "ZEC", chapter: 6, verse: 1 },
});

// No stored draft: nothing to delete.
assert.equal(cleanCardClearsDraft(undefined, { tabLatest: "gA", restored: undefined }), false);

// The bug: tab B never typed and restored nothing; its card goes clean when it
// follows the server, and tab A's draft must survive.
assert.equal(cleanCardClearsDraft(rec("gA"), { tabLatest: undefined, restored: undefined }), false);

// This tab's own typing, undone or saved: its draft goes.
assert.equal(cleanCardClearsDraft(rec("gA"), { tabLatest: "gA", restored: undefined }), true);

// Both tabs typed and the other tab wrote last: this tab's Undo leaves the
// other tab's newer typing alone.
assert.equal(cleanCardClearsDraft(rec("gB"), { tabLatest: "gA", restored: undefined }), false);

// A draft this card restored on mount (written by a tab that closed or
// crashed) and that reads as saved once the card follows the server still
// goes, so stale drafts do not pile up or come back.
assert.equal(cleanCardClearsDraft(rec("g0"), { tabLatest: undefined, restored: "g0" }), true);

// It was restored, and another tab has typed over it since: it stays.
assert.equal(cleanCardClearsDraft(rec("gC"), { tabLatest: undefined, restored: "g0" }), false);

// A record written before generations existed is identified by its write time,
// the same identity clearGeneration uses.
assert.equal(draftGenerationOf(rec(undefined, 42)), "legacy:42");
assert.equal(draftGenerationOf(rec("g7")), "g7");
assert.equal(cleanCardClearsDraft(rec(undefined, 42), { tabLatest: undefined, restored: "legacy:42" }), true);
assert.equal(cleanCardClearsDraft(rec(undefined, 42), { tabLatest: undefined, restored: "legacy:41" }), false);

console.log("cleanCardDraftClear: ok");
