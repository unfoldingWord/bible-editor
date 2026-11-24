// Redacts secret-bearing columns from `wrangler d1 execute --json` output
// before scripts/d1-select.mjs prints it or writes it to --out (#1470).
// A plain `SELECT * FROM users` otherwise puts users.dcs_access_token (a
// Door43 OAuth token) into an agent transcript.
//
// It filters the result keys, not the SQL. A key is normalized first
// (camelCase split at a lower-to-upper boundary, then lowercased, so
// `accessToken` reads as access_token), then redacted when it names a secret
// word (token, secret, password, passwd, credential, jwt, api_key,
// private_key, optionally plural), optionally followed by a secret suffix
// (_hash, _value, _enc, _encrypted, _v2 ...), at an identifier boundary. So
// password_hash, access_token_enc, `upper(dcs_access_token)` and
// `json_extract(p,'$.accessToken')` are caught, while token_count, tokenizer,
// row_key, session_key and pushed_r2_key stay visible. A null value under a
// secret key stays null, so whether a user has a token at all stays visible.
// Any string value shaped like a JWT is redacted whatever its key.
//
// Known limit, by design: a column renamed with an alias
// (`SELECT dcs_access_token AS t`), or an expression whose text does not keep
// the secret name at a boundary, has an innocent key and gets past the name
// filter; only the JWT-shaped value check can still catch it. Likewise
// sessions.id (the refresh-cookie value) is a bearer secret whose key, `id`,
// cannot be told apart from every other table's id, so it is NOT redacted.

export const REDACTED = "[redacted]";

// Schema has dcs_access_token (users) and csrf_token (sessions); the rest
// covers columns a later migration may add. Tested against normalizeKey(k).
const SECRET_KEY = /(^|[^a-z0-9])(token|secret|password|passwd|credential|jwt|api_key|private_key)s?(_(hash|value|enc|encrypted|v\d+))*($|[^a-z0-9_])/;
const JWT_VALUE = /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/;

const normalizeKey = (k) => k.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

// Returns a redacted deep copy; the input is not modified. Walks the whole
// value, so rows are found wherever wrangler puts them (each element is
// normally { results: [rows], success, meta }, but wrangler also allows
// nested arrays).
export function redactSecretColumns(value) {
  if (Array.isArray(value)) return value.map(redactSecretColumns);
  if (typeof value === "string") return JWT_VALUE.test(value) ? REDACTED : value;
  if (value === null || typeof value !== "object") return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = v != null && SECRET_KEY.test(normalizeKey(k)) ? REDACTED : redactSecretColumns(v);
  }
  return out;
}

// Parses wrangler's --json text, redacts it, and returns it re-serialized.
// Throws on text that is not JSON: unparsed output cannot be checked, so the
// caller must print none of it.
export function redactWranglerJson(text) {
  return JSON.stringify(redactSecretColumns(JSON.parse(text)), null, 2) + "\n";
}
