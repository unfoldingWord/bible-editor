// Tests for the secret-column redaction behind scripts/d1-select.mjs (#1470).
// Run from the repo root:
//   npm run test:scripts
//   node scripts/lib/redactSecrets.test.mjs
//
// Not a test framework; a failed assert exits non-zero.

import assert from "node:assert/strict";
import { redactSecretColumns, redactWranglerJson, REDACTED } from "./redactSecrets.mjs";

const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXBhcnQ";

// wrangler d1 execute --json shape: an array of { results, success, meta }.
const wranglerOut = [
  {
    results: [
      { id: 7, dcs_username: "bob", dcs_access_token: "tok-abc", created_at: 1 },
      { id: 8, dcs_username: "ann", dcs_access_token: null, created_at: 2 },
    ],
    success: true,
    meta: { duration: 0.2, rows_read: 2, rows_written: 0, changes: 0 },
  },
];
const r = redactSecretColumns(wranglerOut);
assert.equal(r[0].results[0].dcs_access_token, REDACTED);
assert.equal(r[0].results[1].dcs_access_token, null, "null stays null, so whether a user has a token stays visible");
{
  const [{ results: [row] }] = redactSecretColumns([{ results: [{ token_hash: undefined, csrf_token: "" }] }]);
  assert.equal(row.token_hash, undefined);
  assert.equal(row.csrf_token, REDACTED, "empty string is still a value");
}
assert.deepEqual(r[0].results[0], { id: 7, dcs_username: "bob", dcs_access_token: REDACTED, created_at: 1 });
assert.deepEqual(r[0].meta, wranglerOut[0].meta, "meta untouched");
assert.equal(r[0].success, true);
assert.equal(wranglerOut[0].results[0].dcs_access_token, "tok-abc", "input not mutated");

// Secret-named columns from the real schema and common shapes are redacted.
for (const key of ["dcs_access_token", "csrf_token", "token", "TOKEN", "refresh_tokens", "client_secret", "secret", "password", "user_password", "jwt", "api_key", "private_key", "credentials",
  // camelCase, e.g. from json_extract(payload, '$.accessToken')
  "accessToken", "apiKey", "clientSecret", "json_extract(payload,'$.accessToken')",
  // common secret suffixes
  "password_hash", "token_hash", "secret_value", "access_token_enc", "api_key_v2"]) {
  const [{ results: [row] }] = redactSecretColumns([{ results: [{ [key]: "x" }] }]);
  assert.equal(row[key], REDACTED, key);
}

// Ordinary columns that merely contain key/token-ish fragments stay visible.
for (const key of ["row_key", "book_key", "condition_key", "event_key", "session_key", "key", "token_count", "tokenizer", "dcs_username", "author", "id", "content_json",
  "pushed_r2_key", "tokenCount", "rowKey", "sessionKey"]) {
  const [{ results: [row] }] = redactSecretColumns([{ results: [{ [key]: "visible" }] }]);
  assert.equal(row[key], "visible", key);
}

// Unaliased expressions keep the secret column name in the key.
for (const key of ["upper(dcs_access_token)", "dcs_access_token || ''", "substr(csrf_token, 1, 4)"]) {
  const [{ results: [row] }] = redactSecretColumns([{ results: [{ [key]: "x" }] }]);
  assert.equal(row[key], REDACTED, key);
}

// Defense in depth: a JWT-shaped string under an innocent (e.g. aliased) name.
{
  const [{ results: [row] }] = redactSecretColumns([{ results: [{ t: jwt, note: "eyJ not a jwt" }] }]);
  assert.equal(row.t, REDACTED);
  assert.equal(row.note, "eyJ not a jwt");
}

// Rows anywhere in the array, including nested arrays wrangler may emit.
{
  const out = redactSecretColumns([[{ results: [{ csrf_token: "c" }] }], { results: [{ a: 1 }] }]);
  assert.equal(out[0][0].results[0].csrf_token, REDACTED);
  assert.deepEqual(out[1].results[0], { a: 1 });
}

// Constants-only query shape used in the live test.
{
  const [{ results: [row] }] = redactSecretColumns([{ results: [{ dcs_access_token: "secretvalue", dcs_username: "bob", row_key: "k1" }] }]);
  assert.deepEqual(row, { dcs_access_token: REDACTED, dcs_username: "bob", row_key: "k1" });
}

// Text wrapper: non-JSON throws (the caller prints nothing), a wrangler error
// object stays readable, rows are redacted.
assert.throws(() => redactWranglerJson("not json dcs_access_token=abc"));
assert.throws(() => redactWranglerJson(""));
assert.deepEqual(JSON.parse(redactWranglerJson('{"error":{"text":"no such table: x"}}')), { error: { text: "no such table: x" } });
assert.deepEqual(JSON.parse(redactWranglerJson('[{"results":[{"dcs_access_token":"s","a":1}]}]')), [{ results: [{ dcs_access_token: REDACTED, a: 1 }] }]);

console.log("redactSecrets: ok");
