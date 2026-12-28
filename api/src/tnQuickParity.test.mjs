// The quick-note port must behave exactly like the bp-assistant endpoint it
// replaced. tnQuickParity.fixtures.json holds real verses (en_ult, en_ust,
// UHB, UGNT, en_tn) with the output bp-assistant e2075de gave for each: the
// normalized quote, the warnings, and a hash of the prompt text. `modelNote`
// stands in for the model's reply.
//
// Drives the real route with a stubbed OpenRouter, so a change to the prompt,
// the quote check or the alternate-translation check fails here. A deliberate
// prompt change means updating the hashes. The fixtures stay as the bot gave
// them; where we differ on purpose, KEPT_QUOTES says so.

import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { Hono } from "hono";

import { admin } from "./admin.ts";
import { tnQuick } from "./tnQuick.ts";
import { QUICK_NOTE_MODELS } from "./quickNoteModel.ts";

let failed = 0;
function eq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    console.error(`FAIL: ${msg}\n    expected ${JSON.stringify(expected)}\n    got      ${JSON.stringify(actual)}`);
    failed++;
  } else {
    console.log(`  ok: ${msg}`);
  }
}
const sha = (s) => createHash("sha256").update(s).digest("hex");
const { systemSha, cases } = JSON.parse(
  readFileSync(new URL("./tnQuickParity.fixtures.json", import.meta.url), "utf8"),
);

// ── Harness: real schema, stubbed sheet + OpenRouter ────────────────────────
const sqlite = new DatabaseSync(":memory:");
const dir = new URL("../migrations/", import.meta.url);
for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
  sqlite.exec(readFileSync(new URL(f, dir), "utf8"));
}
sqlite.exec(`INSERT INTO users (id, dcs_user_id, dcs_username) VALUES (9, 909, 'boss');
  INSERT INTO user_roles (dcs_username, role) VALUES ('boss', 'admin')
    ON CONFLICT(dcs_username) DO UPDATE SET role = 'admin';`);
const insertVerse = sqlite.prepare(
  `INSERT OR REPLACE INTO verses (book, chapter, verse, bible_version, content_json) VALUES (?, ?, ?, ?, ?)`,
);
for (const c of cases) {
  const { book, chapter, verse } = c.request.ref;
  const version = ["LUK", "TIT", "3JN"].includes(book) ? "UGNT" : "UHB";
  insertVerse.run(book, chapter, verse, version, JSON.stringify({ verseObjects: c.verseObjects }));
}
const stmt = (sql, args = []) => ({
  bind: (...a) => stmt(sql, a),
  first: async () => sqlite.prepare(sql).get(...args) ?? null,
  run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
});
const env = { DB: { prepare: (sql) => stmt(sql) }, OPENROUTER_API_KEY: "test-key" };

const csvCell = (s) => `"${s.replaceAll('"', '""')}"`;
const sheetRows = new Map();
for (const c of cases) {
  sheetRows.set(
    c.request.issueType,
    c.templates.map((t) => [c.request.issueType, t.type, t.template].map(csvCell).join(",")),
  );
}
let sheet = ["ref,type,template", ...[...sheetRows.values()].flat()].join("\n");
globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };

let reply; // () => Response | throws
let sent = null;
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith("https://docs.google.com/")) return new Response(sheet);
  if (url !== "https://openrouter.ai/api/v1/chat/completions") throw new Error(`unexpected fetch ${url}`);
  sent = { auth: init.headers.Authorization, body: JSON.parse(init.body) };
  return reply();
};
const completion = (content, finish_reason = "stop") =>
  Response.json({ choices: [{ finish_reason, message: { content } }], usage: {} });

const app = new Hono();
let role = "admin";
app.use("*", async (c, next) => {
  if (role) {
    c.set("userId", 9);
    c.set("username", "boss");
    c.set("role", role);
  }
  await next();
});
app.route("/api/tn-quick", tnQuick);
app.route("/api/admin", admin);
const call = async (method, path, body, e = env) => {
  sent = null;
  const res = await app.request(path, { method, body: body && JSON.stringify(body) }, e);
  return { status: res.status, body: await res.json() };
};
const draft = (body, e) => call("POST", "/api/tn-quick", body, e);
console.log = ((log) => (m) => String(m).startsWith("[tn-quick]") || log(m))(console.log);
const realError = console.error;
console.error = (m) => String(m).startsWith("[tn-quick]") || realError(m);

// ── Parity with the bot ─────────────────────────────────────────────────────
// The bot put a false " & " into these quotes, which match their verse word
// for word: it took a repeated word's first copy (יְהוָה, לֹא, ἐν). We return
// them unchanged (#1588); the rest of the prompt must still be the bot's.
const KEPT_QUOTES = new Set([
  "JON 1:14 grammar-connect-logic-result",
  "PSA 1:1 figs-infostructure",
  "LUK 1:25 figs-explicit",
]);
for (const c of cases) {
  const quote = KEPT_QUOTES.has(c.name) ? c.request.hebrewGuess.normalize("NFC") : c.bot.quote;
  reply = () => completion(c.modelNote);
  const res = await draft(c.request);
  if (c.bot.userMessageSha) {
    eq(res, { status: 200, body: { quote, note: c.bot.note, warnings: c.bot.warnings } }, `${c.name}: response`);
    const prompt = sent.body.messages[1].content;
    const quoteLine = "Hebrew quote (validated): ";
    eq(prompt.includes(`${quoteLine}${quote}\n`), true, `${c.name}: prompt carries the returned quote`);
    eq(sha(prompt.replace(quoteLine + quote, quoteLine + c.bot.quote)), c.bot.userMessageSha, `${c.name}: prompt`);
  } else {
    const error = c.bot.status === "no_source_script" ? "no_rtl" : "hebrew_words_not_in_verse";
    eq([res.status, res.body.error, sent], [422, error, null], `${c.name}: refused before the model call`);
  }
}
const good = cases[0].request;
await draft(good);
eq(sha(sent.body.messages[0].content), systemSha, "system prompt");
eq(sent.auth, "Bearer test-key", "key goes to OpenRouter");

// ── Model setting ───────────────────────────────────────────────────────────
eq(sent.body.model, "anthropic/claude-sonnet-5.6", "default model");
await draft({ ...good, model: "opus" });
eq(sent.body.model, "anthropic/claude-sonnet-5.6", "the caller cannot pick the model");
for (const m of QUICK_NOTE_MODELS) {
  eq((await call("PUT", "/api/admin/quick-note-model", { model: m.id })).status, 200, `admin picks ${m.label}`);
  await draft(good);
  eq([sent.body.model, sent.body.reasoning.effort], [m.id, m.effort], `next draft uses ${m.label}`);
}
const last = QUICK_NOTE_MODELS.at(-1).id;
eq((await call("PUT", "/api/admin/quick-note-model", { model: "openai/other" })).status, 400, "unlisted model refused");
const got = await call("GET", "/api/admin/quick-note-model");
eq([got.body.model, got.body.models.length, got.body.keyConfigured], [last, 2, true], "GET reports the stored choice");
sqlite.exec(`UPDATE app_settings SET value = 'gone/model'`);
await draft(good);
eq(sent.body.model, QUICK_NOTE_MODELS[0].id, "a stored model no longer offered falls back to the default");
role = "editor";
eq((await call("PUT", "/api/admin/quick-note-model", { model: last })).status, 403, "an editor cannot change it");
eq((await draft(good)).status, 200, "an editor can draft");
role = "viewer";
eq((await draft(good)).status, 403, "a viewer cannot draft");
role = null;
eq((await draft(good)).status, 401, "signed out cannot draft");
role = "editor";

// ── Refusals and provider failures ──────────────────────────────────────────
const errorOf = async (body, e) => {
  const r = await draft(body, e);
  return [r.status, r.body.error];
};
eq(await errorOf(good, { ...env, OPENROUTER_API_KEY: undefined }), [503, "tn_quick_disabled"], "no key");
eq(await errorOf({ ...good, issueType: "nonsense" }), [400, "unknown_issue_type"], "unknown issue type");
eq((await draft({ ...good, issueType: "figs-you" })).status, 200, "a real type without a template still drafts");
eq(await errorOf({ ...good, ref: { ...good.ref, book: "XXX" } }), [400, "unknown_book"], "unknown book");
eq(await errorOf({ ...good, ref: { ...good.ref, verse: 199 } }), [422, "uhb_missing_for_verse"], "no source verse");
eq(await errorOf({ ref: good.ref }), [400, "validation_failed"], "malformed body");

const goodSheet = sheet;
const realNow = Date.now;
Date.now = () => realNow() + 24 * 3600 * 1000; // past the sheet cache
sheet = "<html>Sign in</html>";
eq(await errorOf(good), [503, "cache_unavailable"], "an unusable template sheet stops the draft");
sheet = goodSheet;
eq((await draft(good)).status, 200, "and is not cached");
Date.now = realNow;

const err = (status, message) => () => Response.json({ error: { code: status, message } }, { status });
const providerCases = [
  ["bad key", err(401, "No auth"), [503, "ai_key_rejected"]],
  ["account empty", err(402, "Insufficient credits"), [503, "ai_budget_reached"]],
  ["key over its cap", err(403, "Key limit exceeded (monthly limit)"), [503, "ai_budget_reached"]],
  ["moderation refusal", err(403, "Input was flagged"), [502, "model_no_draft"]],
  ["rate limited", err(429, "slow down"), [429, "rate_limited"]],
  ["provider down", err(500, "boom"), [502, "model_call_failed"]],
  ["error inside a 200", () => Response.json({ error: { code: 429, message: "x" } }), [429, "rate_limited"]],
  ["cut-off note", () => completion("half a no", "length"), [502, "model_no_draft"]],
  ["empty note", () => completion(null), [502, "model_call_failed"]],
  ["JSON null reply", () => Response.json(null), [502, "model_call_failed"]],
  ["HTML reply", () => new Response("<html>", { status: 502 }), [502, "model_call_failed"]],
  ["timeout", () => { throw new DOMException("t", "TimeoutError"); }, [504, "model_timeout"]],
  ["network failure", () => { throw new TypeError("fetch failed"); }, [502, "model_call_failed"]],
];
for (const [name, r, expected] of providerCases) {
  reply = r;
  eq(await errorOf(good), expected, name);
}

if (failed) {
  realError(`\n${failed} failure(s)`);
  process.exit(1);
}
console.log("\ntnQuickParity: all passed");
