import test from "node:test";
import assert from "node:assert/strict";
import { reviewHistoryVersions, currentHistoryVersion } from "./noteReviewHistory.ts";

const item = (o = {}) => ({
  id: "a1b2", status: "pending", base_note: "old", ai_note: "ai", master_note: "old", draft_note: null,
  current_note: "old", current_version: 3, row_gone: false, imported_at: 100,
  master_support_reference: "rc://t", current_support_reference: "rc://t", ...o,
});
const entries = [
  { seq: 1, action: "saved", note: "mine", support_reference: "rc://u", created_at: 200, user_id: 1, username: "ann" },
  { seq: 2, action: "approved", note: "mine", support_reference: "rc://u", created_at: 300, user_id: 1, username: "ann" },
];

test("versions: original, AI rewrite, then saved and approved, in time order", () => {
  const v = reviewHistoryVersions(item(), entries);
  assert.deepEqual(v.map((e) => [e.version, e.label]), [[1, "Original"], [2, "AI rewrite"], [3, "Saved edit"], [4, "Approved"]]);
  assert.equal(v[2].snapshot.support_reference, "rc://u");
  assert.equal(v[3].user.username, "ann");
});

test("current version follows what the row shows", () => {
  const v = reviewHistoryVersions(item(), entries);
  assert.equal(currentHistoryVersion(item(), v), 2); // pending, no draft: the AI rewrite
  assert.equal(currentHistoryVersion(item({ draft_note: "mine", draft_support_reference: "rc://u" }), v), 4);
  assert.equal(currentHistoryVersion(item({ status: "kept" }), v), 1);
  assert.equal(currentHistoryVersion(item({ status: "edited", current_note: "mine", current_support_reference: "rc://u" }), v), 4);
});
