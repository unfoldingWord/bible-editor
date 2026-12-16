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

// #1551: a draft another tab wrote whose every typed field equals what the
// server now holds carries no unsaved work, so a clean card deletes it even
// though it does not own it (a closed tab's copy of typing this tab saved).
// `rec` is typed against version 1 with question "typed".
const server = (version, shown) => ({ version, shown });
const none = { tabLatest: undefined, restored: undefined };
// Saved since: the server is newer and holds the typed text.
assert.equal(cleanCardClearsDraft(rec("gB"), none, server(2, { question: "typed", response: "r" })), true);
// Same version as the draft's baseline: equal text there is this tab's own
// optimistic or refused cache text, not a confirmation. Keep.
assert.equal(cleanCardClearsDraft(rec("gB"), none, server(1, { question: "typed", response: "r" })), false);
// The draft was typed against a newer version than this card has seen. Keep.
assert.equal(cleanCardClearsDraft(rec("gB"), none, server(0, { question: "typed", response: "r" })), false);
// It differs from the server: another tab's live typing (#1549). Keep.
assert.equal(cleanCardClearsDraft(rec("gB"), none, server(2, { question: "ALICE", response: "r" })), false);
// Every typed field must match; one that differs or is missing keeps it.
const two = { ...rec("gB"), payload: { patch: { question: "typed", response: "mine" }, baseline: {} } };
assert.equal(cleanCardClearsDraft(two, none, server(2, { question: "typed", response: "r" })), false);
assert.equal(cleanCardClearsDraft(two, none, server(2, { question: "typed" })), false);
assert.equal(cleanCardClearsDraft(two, none, server(2, { question: "typed", response: "mine" })), true);
// A draft with no typed fields is not judged by content. Keep.
const empty = { ...rec("gB"), payload: { patch: {}, baseline: {} } };
assert.equal(cleanCardClearsDraft(empty, none, server(2, { question: "typed" })), false);
const noPatch = { ...rec("gB"), payload: { content: "x" } };
assert.equal(cleanCardClearsDraft(noPatch, none, server(2, { question: "typed" })), false);
// A record with no payload at all (corrupt or legacy) is kept, not a throw.
const noPayload = { ...rec("gB"), payload: null };
assert.equal(cleanCardClearsDraft(noPayload, none, server(2, { question: "typed" })), false);
