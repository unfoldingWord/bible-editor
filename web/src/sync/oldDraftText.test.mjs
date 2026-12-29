// Tests for oldDraftText.ts: only a draft typed before #1599 loses an acrostic
// heading's letter on save. Run from web/:
//   node --experimental-strip-types --no-warnings src/sync/oldDraftText.test.mjs

import assert from "node:assert/strict";
import { createOldDraftText } from "./oldDraftText.ts";

const K = "verse:LAM:3:45:ULT";
const verse = (extra = {}) => ({ meta: { kind: "verse" }, ...extra });
const pending = new Set();
const make = () => (pending.clear(), createOldDraftText((k) => pending.has(k)));

// Typing with no earlier draft is new, before and after it is read back.
let t = make();
pending.add(K);
assert.deepEqual(t.stamp(K, "verse"), { headingsOut: true });
t.seen(K, verse({ headingsOut: true }));
assert.equal(t.has(K), false);

// An unstamped stored draft is old, and stays so while it is typed on.
t = make();
t.seen(K, verse());
assert.equal(t.has(K), true);
pending.add(K);
assert.deepEqual(t.stamp(K, "verse"), {});
t.seen(K, undefined); // another tab's delete does not change what is typed here
assert.equal(t.has(K), true);

// Saved (gone from the store, nothing pending) or thrown away: new from then on.
pending.clear();
t.seen(K, undefined);
assert.equal(t.has(K), false);
t.seen(K, verse());
t.drop(K);
assert.deepEqual(t.stamp(K, "verse"), { headingsOut: true });

// A stamped record always clears the mark, typing or not: when unsure the typed
// text is left alone.
t = make();
t.seen(K, verse());
pending.add(K);
t.seen(K, verse({ headingsOut: true }));
assert.equal(t.has(K), false);

// An old record read after typing began without it: that typing is new.
t = make();
pending.add(K);
assert.deepEqual(t.stamp(K, "verse"), { headingsOut: true });
t.seen(K, verse());
assert.equal(t.has(K), false);

// Row drafts have no letter.
t.seen("row:tn:LAM:ab12", { meta: { kind: "row" } });
assert.equal(t.has("row:tn:LAM:ab12"), false);
assert.deepEqual(t.stamp("row:tn:LAM:ab12", "row"), {});

console.log("All oldDraftText tests passed.");
