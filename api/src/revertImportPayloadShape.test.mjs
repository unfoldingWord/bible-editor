// #1419: the revert report's imported-head partition trusts the edit_log
// payload the REAL reimport writes. This drives the real parser (parseTsv +
// parseTsvRow) and the real applyTsvRows on the real migration schema, then
// reads the payloads back with the real loadPreImportTsvRows and checks
// preImportRowMatchesMaster says "D1 held master's row" for every row, for
// tn, tq and twl. If the reimport's payload shape changes, this fails here
// instead of the quiet path silently going loud (or worse) in production.
//
// Run from api/:
//   node --experimental-strip-types --no-warnings src/revertImportPayloadShape.test.mjs
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// bookReimport.ts imports siblings without an extension; resolve them the way
// keepMasterJourney.test.mjs does, so this file needs no run-tests.mjs entry.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && !/\.[a-zA-Z0-9]+$/.test(specifier) && context.parentURL) {
      const target = fileURLToPath(new URL(specifier, context.parentURL));
      for (const ext of [".ts", ".mjs", ".js"]) {
        if (existsSync(target + ext)) return { url: pathToFileURL(target + ext).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

const { applyTsvRows, parseTsvRowForTest } = await import("./bookReimport.ts");
const { parseTsv } = await import("./importParsers.ts");
const { loadPreImportTsvRows, parseTsvRowsById, partitionTsvRevertEntriesByImport, preImportRowMatchesMaster } = await import("./export.ts");
const { EDIT_LOG_RETENTION_SECONDS } = await import("./editLogSweep.ts");

let failed = 0;
function ok(cond, msg) {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    failed++;
  } else console.log(`  ok: ${msg}`);
}

function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) sqlite.exec(readFileSync(join(dir, f), "utf8"));
  const stmt = (sql, args = []) => ({
    _sql: sql,
    _args: args,
    bind: (...next) => stmt(sql, next),
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
  });
  const env = {
    DB: {
      prepare: (sql) => stmt(sql),
      batch: async (stmts) => {
        sqlite.exec("BEGIN");
        try {
          const out = stmts.map((s) => ({ meta: { changes: Number(sqlite.prepare(s._sql).run(...s._args).changes) } }));
          sqlite.exec("COMMIT");
          return out;
        } catch (e) {
          sqlite.exec("ROLLBACK");
          throw e;
        }
      },
    },
  };
  return { sqlite, env };
}

const BOOK = "OBA";
const FILES = {
  tn:
    "Reference\tID\tTags\tSupportReference\tQuote\tOccurrence\tNote\n" +
    'front:intro\tab00\t\t\t\t0\t# Obadiah\\n\\nIntro text.\n' +
    '1:1\tab01\t\trc://*/ta/man/translate/figs-metaphor\tוַיְהִי\t1\tA note with "straight quotes" and a literal\\nbreak.\n' +
    "1:2\tab02\t\t\t\t0\tTrailing literal newlines.\\n\\n\\n\n" +
    "1:3-4\tab03\tkeyterm\trc://*/ta/man/translate/figs-idiom\tq & r\t-1\tDouble  spaced  note \n",
  tq:
    "Reference\tID\tTags\tQuote\tOccurrence\tQuestion\tResponse\n" +
    "1:1\tq001\t\t\t\tWho?\tHe did.\n" +
    "1:2\tq002\t\tוַיְהִי\t1\tWhat  happened?\tThis.\\n\n",
  twl:
    "Reference\tID\tTags\tOrigWords\tOccurrence\tTWLink\n" +
    "1:1\tw001\tkeyterm\tאֱלֹהִים\t1\trc://*/tw/dict/bible/kt/god\n" +
    "1:2\tw002\t\tיְהוָה\t2\trc://*/tw/dict/bible/kt/yahweh\n",
};
const TABLE = { tn: "tn_rows", tq: "tq_rows", twl: "twl_rows" };

for (const kind of ["tn", "tq", "twl"]) {
  console.log(`\n[${kind}: rows the reimport creates from master match master]`);
  const { env } = freshEnv();
  const master = FILES[kind];
  const parsed = parseTsv(master).rows.map((r) => parseTsvRowForTest(r, kind)).filter(Boolean);
  const counts = await applyTsvRows(env, BOOK, kind, parsed, null);
  ok(counts.inserted === parsed.length, `${kind}: the reimport inserted every row (${counts.inserted}/${parsed.length})`);
  const ids = parsed.map((p) => p.id);
  const syncedAt = Math.floor(Date.now() / 1000) + 5;
  const pre = await loadPreImportTsvRows(env.DB, kind, BOOK, ids, syncedAt);
  const masterRows = parseTsvRowsById(master);
  for (const id of ids) {
    ok(preImportRowMatchesMaster(masterRows.get(id), pre.get(id), kind), `${kind} ${id}: the logged create payload matches master's row`);
  }
  // A later master edit does not match the logged payload.
  const [first] = ids;
  const cells = [...masterRows.get(first)];
  cells[cells.length - 1] = cells[cells.length - 1] + " changed";
  ok(!preImportRowMatchesMaster(cells, pre.get(first), kind), `${kind} ${first}: a changed master row does not match`);
  // Writes after synced_at are not "as of the import".
  const before = await loadPreImportTsvRows(env.DB, kind, BOOK, ids, syncedAt - 3600);
  ok(before.size === 0, `${kind}: nothing logged before the import window -> no evidence`);
  // tq/twl history older than the sweep's retention window is no evidence;
  // tn history is never swept.
  const farFuture = syncedAt + 400 * 86400;
  const aged = await loadPreImportTsvRows(env.DB, kind, BOOK, ids, syncedAt, farFuture);
  ok(
    ids.every((id) => (kind === "tn" ? aged.get(id) != null : aged.get(id) === null)),
    `${kind}: an entry older than the edit_log retention window ${kind === "tn" ? "still counts (tn is never swept)" : "is no evidence"}`,
  );
  // Boundary (review A2): the day of slack makes entries NEAR the cutoff no
  // evidence, never older ones evidence. Entries were written at `writtenAt`.
  const writtenAt = Number(
    (await env.DB.prepare(`SELECT MAX(created_at) AS t FROM edit_log WHERE kind = ?1`).bind(kind).first()).t,
  );
  const atAge = async (ageS) => loadPreImportTsvRows(env.DB, kind, BOOK, ids, syncedAt, writtenAt + ageS);
  const twoDaysInside = await atAge(EDIT_LOG_RETENTION_SECONDS - 2 * 86400);
  ok(ids.every((id) => twoDaysInside.get(id) != null), `${kind}: an entry two days inside the retention window is evidence`);
  const halfDayInside = await atAge(EDIT_LOG_RETENTION_SECONDS - 43200);
  ok(
    ids.every((id) => (kind === "tn" ? halfDayInside.get(id) != null : halfDayInside.get(id) === null)),
    `${kind}: an entry half a day from the sweep cutoff ${kind === "tn" ? "still counts (tn)" : "is no evidence (within the day of slack)"}`,
  );
  const halfDayPast = await atAge(EDIT_LOG_RETENTION_SECONDS + 43200);
  ok(
    ids.every((id) => (kind === "tn" ? halfDayPast.get(id) != null : halfDayPast.get(id) === null)),
    `${kind}: an entry half a day past the sweep cutoff ${kind === "tn" ? "still counts (tn)" : "is no evidence"}`,
  );
}

console.log("\n[tn: a pristine row the reimport UPDATES to master's text matches master]");
{
  const { sqlite, env } = freshEnv();
  sqlite
    .prepare(
      `INSERT INTO ${TABLE.tn} (id, book, chapter, verse, ref_raw, support_reference, quote, occurrence, note, sort_order)
       VALUES ('ab02', ?, 1, 2, '1:2', NULL, NULL, 0, 'Old note.', 1)`,
    )
    .run(BOOK);
  const master = FILES.tn;
  const parsed = parseTsv(master).rows.map((r) => parseTsvRowForTest(r, "tn")).filter(Boolean);
  const counts = await applyTsvRows(env, BOOK, "tn", parsed, null);
  ok(counts.updated === 1, `the existing pristine row was updated from master (updated=${counts.updated})`);
  const log = sqlite.prepare(`SELECT action FROM edit_log WHERE kind = 'tn' AND row_key = 'ab02' ORDER BY id DESC LIMIT 1`).get();
  ok(log?.action === "update", `the reimport logged an update (got ${log?.action})`);
  const pre = await loadPreImportTsvRows(env.DB, "tn", BOOK, ["ab02"], Math.floor(Date.now() / 1000) + 5);
  ok(preImportRowMatchesMaster(parseTsvRowsById(master).get("ab02"), pre.get("ab02"), "tn"), "the logged update payload matches master's row");
}

// #1608: a tn row is judged on its whole current-life history up to synced_at,
// not on its latest payload alone. Payload shapes are the ones prod holds.
console.log("\n[tn: the row as folded from its edit_log history (#1608)]");
{
  const SR = "rc://*/ta/man/translate/figs-metaphor";
  const T = 1_796_000_000; // synced_at
  const HEADER = "Reference\tID\tTags\tSupportReference\tQuote\tOccurrence\tNote\n";
  const M = { ref: "1:9", sr: SR, quote: "Q2", occ: "1", note: "Micah says, new wording." };
  // Entries get versions 1, 2, 3... unless one sets prev / next itself.
  const verdict = async (entries, master = M, kind = "tn") => {
    const { sqlite, env } = freshEnv();
    let version = null;
    entries.forEach((e, i) => {
      const flip = e.flip === true; // version-neutral writer (version, version)
      const prev = "prev" in e ? e.prev : e.action === "create" && version == null ? null : version;
      const next = "next" in e ? e.next : flip ? version : (version ?? 0) + 1;
      sqlite
        .prepare(
          `INSERT INTO edit_log (kind, row_key, book, user_id, prev_version, new_version, action, payload_json, source, created_at)
           VALUES (?, 'qmpq', ?, NULL, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          kind, "book" in e ? e.book : "MIC", prev, next, e.action ?? "update",
          e.raw !== undefined ? e.raw : JSON.stringify(e.p), e.source ?? null, e.at ?? T - 1000 + i,
        );
      if (next != null && next > 0) version = next;
    });
    const tsv = `${HEADER}${master.ref}\tqmpq\t\t${master.sr}\t${master.quote}\t${master.occ}\t${master.note}\n`;
    const pre = await loadPreImportTsvRows(env.DB, kind, "MIC", ["qmpq"], T, T);
    const out = partitionTsvRevertEntriesByImport([{ ref: master.ref, id: "qmpq" }], kind, tsv, pre);
    return out.probablyOurs.length === 1 ? "quiet" : "loud";
  };
  const is = async (want, entries, msg, master) => {
    const got = await verdict(entries, master);
    ok(got === want, `${want}: ${msg}${got === want ? "" : ` (got ${got})`}`);
  };

  const created = {
    action: "create",
    source: "ai_pipeline",
    p: { id: "qmpq", book: "MIC", chapter: 1, verse: 9, ref_raw: "1:9", tags: null, support_reference: SR, quote: "Q1", occurrence: 1, note: "Here Micah says." },
  };
  const appNote = { p: { note: "Micah says." } };
  const syncQuote = (quote) => ({ source: "dcs_reimport", p: { quote, occurrence: 1 } });
  const syncNote = { source: "dcs_reimport", p: { note: M.note } };
  const real = [created, appNote, syncQuote("Q1b"), syncNote, syncQuote("Q2")];
  const full = (extra = {}) => ({
    source: "dcs_reimport",
    p: { id: "qmpq", refRaw: "1:9", chapter: 1, verse: 9, occurrence: 1, tags: null, support_reference: SR, quote: "Q2", note: M.note, ...extra },
  });

  await is("quiet", real, "MIC 1:9: create + {note} + {quote, occurrence} + {note} + {quote, occurrence}");
  await is("quiet", [...real, { p: { note: "App edit after the import." }, at: T + 50 }], "MIC 1:9 with the app edit after synced_at");
  await is("loud", [...real, { p: { note: "App edit before the import finished." }, at: T }], "an app edit up to synced_at is part of the row");

  // Any one folded field different from master.
  for (const [label, master] of [
    ["Note", { ...M, note: "A Door43 person's note." }],
    ["Quote", { ...M, quote: "Q3" }],
    ["SupportReference", { ...M, sr: "" }],
    ["Occurrence", { ...M, occ: "2" }],
    ["Reference", { ...M, ref: "1:10" }],
  ]) await is("loud", real, `the same history, master's ${label} differs`, master);

  // Hazard 1: occurrence is folded and compared.
  await is("quiet", [created, syncNote, { p: { occurrence: 2 } }, syncQuote("Q2")], "a later occurrence replaces an earlier one");
  await is("loud", [created, syncNote, syncQuote("Q2"), { p: { occurrence: 2 } }], "the folded occurrence differs from master");
  {
    const { occurrence, ...noOcc } = created.p;
    await is("loud", [{ ...created, p: noOcc }, syncNote, { p: { quote: "Q2" } }], "no entry ever recorded the occurrence");
  }

  // Hazard 2: values keep their type.
  await is("loud", [created, syncQuote("Q2"), { p: { note: 42 } }], "a non-string note, even when master's cell reads 42", { ...M, note: "42" });
  await is("loud", [created, syncQuote("Q2"), syncNote, { p: { ref_raw: 19 } }], "a non-string Reference");

  // Hazard 3: writes whose effect on the row the log does not state.
  await is("loud", [...real, { action: "delete", raw: null }], "the latest entry is a delete");
  await is("loud", [...real, { action: "delete", raw: null, flip: true, source: "nightly_finalize" }], "the nightly trash finalize (a delete that keeps the version)");
  await is("loud", [...real.slice(0, 2), { action: "delete", raw: null }, ...real.slice(2)], "a delete inside the range");
  await is("loud", [...real, { action: "normalize_whitespace", raw: null, source: "normalize_whitespace" }], "a content repair that logs no payload");
  await is("loud", [...real.slice(0, 4), { ...syncQuote("Q2"), raw: "{not json" }, real[4]], "an unparseable payload inside the range");
  await is("loud", [...real, { action: "restore", raw: null, source: "rollback_job" }], "a restore that logs no payload");
  await is("loud", [...real, { source: "data_repair", p: { incident: "i", field: "note", action: "stripped prefix" } }], "an update that names a field without its value");
  await is("quiet", [created, syncQuote("Q1b"), { raw: "{not json" }, full()], "a full payload after an unparseable one stands on its own");
  for (const action of ["trash", "untrash", "preserve", "unpreserve", "hint", "unhint"]) {
    await is("quiet", [...real, { action, raw: null, flip: true }], `${action} leaves the content alone`);
  }
  await is("quiet", [...real, { action: "dismiss_review", flip: true, p: { review_kind: "merge_conflict", review_reason: "r" } }], "dismiss_review leaves the content alone");
  await is("quiet", [...real.slice(0, 4), { action: "sync_clear_review", prev: null, next: 0, p: { review_kind: "merge_no_base" } }, real[4]], "sync_clear_review (logged as version NULL -> 0) leaves the content alone");
  await is("quiet", [...real, { p: { sort_order: 200, tags: null, verse: 9 } }], "an update of columns the report does not compare");

  // Hazard 4: a reclaimed id. The current life decides.
  const reclaim = (p) => ({ ...full(p), action: "create" });
  await is("loud", [...real, { action: "delete", raw: null }, reclaim({ note: "The new row's note." })], "reclaimed id: only the old life matches master");
  await is("quiet", [created, { action: "delete", raw: null }, reclaim()], "reclaimed id: the current life matches master");
  {
    const { note, ...noNote } = created.p;
    await is("loud", [...real, { action: "delete", raw: null }, { ...created, p: { ...noNote, quote: "Q2" } }], "reclaimed id: the old life does not fill a field the new life never logged");
  }

  // Hazard 5: an entry with no book might be this row's.
  await is("loud", [...real, { book: null, p: { note: "Whose is this?" } }], "a NULL-book entry after the last one");
  await is("loud", [...real.slice(0, 2), { book: null, p: { repair: "x", field: "quote" }, prev: 7, next: 8 }, { ...real[2], prev: 2, next: 3 }, ...real.slice(3)], "a NULL-book entry inside the range");
  await is("quiet", [{ book: null, p: { note: "older" } }, ...real], "a NULL-book entry before the current life's create");
  await is("loud", real.map((e) => ({ ...e, book: null })), "a history with no book at all");

  // Hazard 6: a version the log does not explain.
  await is("loud", [created, syncNote, { ...syncQuote("Q2"), prev: 3, next: 4 }], "a version gap (an unlogged write)");
  await is("loud", [created, syncNote, { ...syncQuote("Q2"), prev: null, next: null }], "an update logged without versions");
  await is("loud", [...real, { action: "trash", raw: null, prev: 6, next: 6 }], "a version-neutral entry past the version reached");

  await is("loud", [...real, { p: { note: "App edit." }, prev: 6, next: 7, at: T + 50 }], "the first entry after synced_at skips a version (an unlogged write the import may have seen)");
  await is("quiet", [...real, { action: "trash", raw: null, flip: true, at: T + 40 }, { p: { note: "App edit." }, at: T + 50 }], "entries after synced_at that follow on");
  // scripts/backfill-edit-log.mjs logged the original row's create after later edits.
  await is("loud", [{ prev: 1, next: 2, p: { note: "An edit the original row never had." } }, { ...created, p: { ...created.p, quote: "Q2", note: M.note }, prev: null, next: 1 }], "a create backfilled after an edit is not a new life");

  // Hazard 7: payload spellings, and nulls.
  await is("quiet", [created, syncNote, syncQuote("Q2"), { source: "hint_expansion", p: { ref_raw: null, tags: null, support_reference: SR, quote: "Q2", occurrence: 1, note: M.note } }], "an explicit null ref_raw means unchanged");
  await is("loud", [{ ...created, p: { ...created.p, ref_raw: null } }, syncNote, syncQuote("Q2")], "a Reference no entry ever stated");
  await is("quiet", [created, syncNote, syncQuote("Q2"), { p: { ref_raw: "1:8" } }, { p: { refRaw: "1:9" } }], "ref_raw and refRaw are one column");
  await is("loud", [created, syncNote, syncQuote("Q2"), { p: { ref_raw: "1:8" } }], "a later move to another Reference");
  await is("quiet", [{ ...created, p: { ...created.p, support_reference: "old" } }, syncNote, syncQuote("Q2"), { p: { supportReference: SR } }], "camelCase supportReference");
  await is("quiet", [created, syncNote, syncQuote("Q2"), { p: { support_reference: null } }], "an explicit null content field is a blank cell", { ...M, sr: "" });
  await is("loud", [created, syncNote, syncQuote("Q2"), { p: { support_reference: null } }], "an explicit null content field is not 'unchanged'");
  const repair = (fields) => ({ source: "data_repair", p: { incident: "i", why: "w", targetSha: "s", fields } });
  await is("quiet", [created, syncQuote("Q2"), repair([{ field: "note", from: "Here Micah says.", to: M.note }])], "a data repair's {field, from, to} list");
  await is("quiet", [created, syncQuote("Q2"), { ...repair([{ field: "note", from: "x", to: M.note }]), action: "restore_maintainer_cleanup" }], "restore_maintainer_cleanup");
  await is("loud", [...real, repair([{ field: "note", from: "x", to: "Repaired." }])], "a data repair to other text");
  await is("loud", [...real, repair([{ field: "note", from: "x" }])], "a data repair entry without the value it wrote");
  await is("loud", [...real, { source: "data_repair", p: { note: "Repaired.", fields: [{ field: "quote", from: "x", to: "Q2" }] } }], "a data repair with a column logged beside its list");

  // Hazard 8: the merge kept D1's side.
  await is("loud", [created, appNote, syncQuote("Q2")], "the import adopted the quote but kept D1's note");
  const flag = { review_kind: "merge_conflict", review_reason: "r", review_master_json: "{}" };
  await is("loud", [created, appNote, syncQuote("Q2"), { source: "dcs_reimport", p: flag }], "a flag-only write over D1's kept note");
  await is("loud", [created, appNote, syncQuote("Q2"), { source: "dcs_reimport", p: { note: M.note, ...flag } }], "master's note overwrote an app edit (flagged conflict), as ULT/UST do");
  await is("loud", [appNote], "only a partial app payload, no create");
  await is("loud", [syncQuote("Q2"), syncNote], "partial payloads that match, no create to start from");

  // Unchanged: a latest full payload is the whole evidence, whatever came before.
  await is("quiet", [created, { ...full(), prev: 9, next: 10 }], "a full payload does not depend on earlier versions");
  await is("quiet", [full()], "a full update with no create");
  await is("loud", [created, full(flag)], "a full payload that raised a review flag is no evidence");
  await is("loud", [created, full(flag), syncQuote("Q2")], "a flagged full payload does not start the proof for later writes");
  // tq keeps the latest-payload rule (its history is swept). Its columns are
  // Reference, ID, Tags, Quote, Occurrence, Question, Response.
  const tqMaster = { ref: "1:9", sr: "q", quote: "1", occ: "Q?", note: "R" };
  const tqRow = { refRaw: "1:9", quote: "q", occurrence: 1, question: "Q?", response: "R" };
  ok((await verdict([{ action: "create", p: tqRow }], tqMaster, "tq")) === "quiet", "tq control: a full payload equal to master is quiet");
  ok((await verdict([{ action: "create", p: { ...tqRow, question: "Old?" } }, { p: { question: "Q?" } }], tqMaster, "tq")) === "loud", "tq: a history that only adds up to master stays loud");
}

if (failed > 0) {
  console.error(`\n${failed} assertion(s) failed`);
  process.exit(1);
}
console.log("\nrevertImportPayloadShape: all passed");
