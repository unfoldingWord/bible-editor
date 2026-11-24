// Redacts secret-bearing columns from `wrangler d1 execute --json` output
// before scripts/d1-select.mjs prints it or writes it to --out (#1470).
// A plain `SELECT * FROM users` otherwise puts users.dcs_access_token (a
// Door43 OAuth token) into an agent transcript.
//
// It filters the result keys, not the SQL. Known limit, by design: a column
// renamed with an alias (`SELECT dcs_access_token AS t`) has an innocent key
// and gets past the name filter; the JWT-shaped value check below catches
// only values that look like a JWT. Likewise sessions.id (the refresh-cookie
// value) is a bearer secret whose key, `id`, cannot be told apart from every
// other table's id, so it is NOT redacted.

export const REDACTED = "[redacted]";

// Secret-named columns. Schema has dcs_access_token (users) and csrf_token
// (sessions); the rest covers columns a later migration may add. Matches a
// whole `_`-separated suffix, so row_key, session_key, token_count stay visible.
const SECRET_KEY = /(^|_)(token|secret|password|passwd|credential|jwt|api_key|private_key)s?$/i;
const JWT_VALUE = /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/;

// Returns a redacted deep copy; the input is not modified. Walks the whole
// value, so rows are found wherever wrangler puts them (each element is
// normally { results: [rows], success, meta }, but wrangler also allows
// nested arrays).
export function redactSecretColumns(value) {
  if (Array.isArray(value)) return value.map(redactSecretColumns);
  if (typeof value === "string") return JWT_VALUE.test(value) ? REDACTED : value;
  if (value === null || typeof value !== "object") return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) ? REDACTED : redactSecretColumns(v);
  return out;
}
