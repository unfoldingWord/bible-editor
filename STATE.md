# Project state · bible-editor

> The agent forgets; this file does not. Read it at the start of a session.
> It holds what this project **is** — the gotchas, the durable lessons, and what's
> blocked on a human — none of which is derivable from the code.
>
> **This file is not a session log, and a session log must never be added back.**
> "What I just did" goes in the commit message and the PR description: those are
> per-branch, written once, and cannot collide. A shared status section is written
> by every parallel worktree at the same anchor line, so git gets N blocks claiming
> one position and conflicts every time. That is exactly what happened here — the
> old `## Last run` grew to 1,035 of 1,261 lines and 12 of the last 20 commits to
> this file landed on the identical hunk.
>
> - **Never commit a `STATE.md`-only change to main.** A code-free commit to a shared
>   file makes every open branch stale. A note *about* a PR belongs in that PR.
> - **In-flight status → `.claude/state/<worktree-name>.md`**, one file per worktree,
>   deleted when its PR merges. Separate files never collide.
> - A conflict that *does* happen here is now meaningful: two sessions learned
>   contradictory things, and that is worth stopping for.
>
> Pair it with the standing spec: [`CLAUDE.md`](CLAUDE.md) (how to work here) and
> [`docs/plan.md`](docs/plan.md) / [`docs/handoff.md`](docs/handoff.md) (where the project is going).

## Escalated / blocked on a human (not a code change Claude can land alone)

- **edit_log sweep index must reach prod before 2026-11-14 (issue #928)** — migration 0073 adds
  `edit_log_kind_action_created`, and `EDIT_LOG_SWEEP_SQL` names it with `INDEXED BY`, so the sweep errors
  ("no such index", caught and retried hourly) until the migration is applied. `npm run deploy` migrates first.
  After deploy, re-run the issue's read-only `SELECT COUNT(*)` rehearsal at the 2026-12-01 cutoff and confirm
  `sql_duration_ms` is well under 1 s.

- **9 qere-pointing alignment milestones in locked books (issue #956)** — HAB 3:14 ULT+UST (×2 each), OBA 1:11
  ULT, PSA 39:0 + 77:0 ULT+UST. Each `\zaln-s x-content` holds the qere, which since hbo_uhb `aad8ce31` sits only
  in a UHB footnote, so the English word never highlights. `repair-canonize-alignment.mjs --qere-ketiv` computes
  the ketiv replacement but reports rather than writes locked books. Fix on Door43 (admin), or unlock, re-dump,
  and re-run. The unlocked EZK/1CH ten are covered by that script's SQL.

- **Prod `DEU 27:22` TN content-dup** — 2 live PRISTINE notes, same content (occ 1, quote `שֹׁכֵב֙ עִם`,
  note "See how you translated 'lies with'…") under ids `y3oq` + `oi0y` (both valid ids — a pure
  doubling, not a digit-first id). The new reimport Guard 2 PREVENTS new doubles but does NOT remediate
  this existing pair (it's insert-time only). Remediate by soft-deleting one copy (`scripts/dedup-tn.mjs`
  or the prod verse-repair pattern: version+1 + edit_log). Found 2026-06-18 via a corpus-wide live
  pristine content-key scan (only 1 such group corpus-wide). (memory: tn-ai-duplication-roundtrip)
- **en_ust master `PSA 24:6` UST** — unclosed `\qs` Selah still malformed on master; D1 already healed (v2).
  Needs the `-be-` export branch merged to land the fix. (memory: selah-qs-malformation-psa246)
- **Prod `MIC 5:5`** — bracket/period-marker engine bugs fixed in code, but the already-stored verse
  still needs re-alignment / re-import. (memory: mic-bracket-and-period-marker-bugs)
- **AI TN doubling, master `ISA 10:29`** — remediate doubled notes via `scripts/dedup-tn.mjs`;
  D1 copy `ISA 29:30` also affected. Root fix shipped; existing rows still need the cleanup pass.
  (memory: tn-ai-duplication-roundtrip)
- **Dangling `-be-` export refs** — `DCS_SERVICE_TOKEN` can't delete branches; drifted branches must be
  cleared by hand with a maintainer PAT. (memory: export-service-token-no-delete, export-branch-no-rebase-drift)
- **`JER 36:11` ULT needs a manual re-align** — the word "the" is bare in D1 but aligned to `הַ⁠סֵּֽפֶר`
  ("the book") on master, so the alignment backstop has blocked JER ULT's export since 2026-07-31.
  Not a code bug: on 2026-07-30 a human cleared the verse in the aligner panel and rebuilt it word-by-word
  in ~100s (un-fusing master's 6-word compound card) and left the article off that card. Word sequence is
  identical both sides, so index 16 is unambiguous. Fix = drag "the" onto the `הַ⁠סֵּֽפֶר` card, then re-export.
- **Two rows carry a blank Occurrence that DCS hard-rejects** — each silently blocks its whole book+resource,
  because the Occurrence checks in `validate_{twl,tn}_files.py` pass no `severity` kwarg and so default to
  `"error"`, failing the run that `merge-be-pr.yaml` gates the `-be-` merge on. Fix both by setting
  **Occurrence = 1 in the editor** (preferred over prod SQL):
  - twl `DAN 3:5` id `xf8f` — OrigWords "fall down", Occurrence NULL. Its OrigWords is Gateway-Language
    rather than Hebrew, which is worth a look but is only a validator *warning* and does not block the merge.
  - tn `JER 37:5` id `bfyt` — quote "the Chaldeans, the ones laying siege", Occurrence NULL.
  A corpus scan on 2026-08-03 found no others: `xf8f` is the only twl row with a blank/zero Occurrence, and of
  nine tn rows with a quote and no Occurrence the other eight have Hebrew quotes that `origLangOccurrence`
  already renders as 1. The create/patch paths can no longer mint such rows (PR #403), but that fix is
  insert-time only and does not remediate these two.
- **15 prod VERSE rows carry straight quotes that reached master** — JER 32/33 and NUM 26:53, ULT and UST,
  written by the AI pipeline in June-July 2026 (root-caused via prod forensics 2026-08-14: `pipelineImport.ts`
  had no quote normalization on the verse-ingest path, unlike the client keystroke interceptor
  (`web/src/lib/curlyQuotes.ts`) and the tn/tq TSV export (`tsvFormat.ts` `educateQuotes`)). The gap is closed
  going forward (`curlifyVerseObjects` in `importParsers.ts`, wired into `applyVerseUpdate`), but the fix is
  insert-time only, same shape as the Occurrence rows above — these 15 already-written rows still need a
  one-time repair (re-run `curlifyVerseObjects` over them + bump version + `edit_log` row, the prod
  verse-data-repair pattern) before the next export re-ships the straight quotes to Door43. Not yet located
  by book+chapter+verse+bible_version — that inventory is the first step of the repair.

- **twl rows can still fold a stale create ancestor after the edit_log sweep (issue #1461, open for twl)** — the
  tq half is fixed by a version-chain check in `reconstructTsvBases`; twl versions were inflated by unlogged reorder
  bumps (see the #1461 lesson below), so the same check would flag thousands of twl rows `merge_no_base` once their
  creates pass the 180-day horizon (from about 2026-12-12). Benjamin's choice: keep the possibly stale twl ancestor,
  accept the false flags, or apply the check only where the entry before the gap postdates #687 (2026-09-03).

## Lessons learned (write durable, cross-session facts here — not in chat)

For the full corpus, see the memory index at
`C:\Users\benja\.claude\projects\C--Users-benja-Documents-GitHub-bible-editor\memory\MEMORY.md`.
Highlights that bite repeatedly:

- **nightly-sync-subrequest-cap: one nightly Workflow run shares one request budget across all its steps (#1500).** The pre-export DCS→D1 sync and the reimport batch their D1 upserts so a book fits under Cloudflare's ~1000-subrequest cap, but on 2026-12-01 a Door43 bulk change made the import write ~48.7k rows (~1,080 D1 batches) and every later step, even single-query ones and retries minutes later, failed with `Too many API requests by single Worker invocation`. So budget per run, not per `step.do`. #1505 raised `[env.production.limits] subrequests` to 50,000 (whether that lifts the D1 per-invocation count that was hit is unproven until a heavy night), made a failed `locked-books` step skip the export instead of killing the run, and added a poll-cron detector that alerts on a dead nightly run.

- **D1's tn/tq `sort_order` can be stale for months; the export must not trust it alone (#1495).** The nightly sync skips a book whose Door43 file did not change, so numbers from an older import (ties, mixed scales) survive until some edit makes the book export, and then `ORDER BY sort_order, id` moves notes on Door43 (AMO 1:9 `piuv`, 2026-11-25). The export now reorders each verse with the sync's own `planVerseSortOrders` against master (`orderRenderedTsvLikeMaster`). Hebrew quote bytes are the other half of that incident: TN quotes stay in the UHB's exact byte order (decision on #1493), so a Door43 NFC normalization is expected to flip back on the next export.

- **Curl a verse's straight quotes on the engine's RESULT tree, never on the typed text (#1273).** The typing
  interceptor (`curlyQuotes.ts`) only curls a single typed quote, so `saveVerseDraft` curls the tree that
  `smartEditVerse` returns (`curlifyVerseContent`, `web/src/lib/curlyVerse.ts`). Curling the typed string first
  makes an untouched aligned `baby's` stop matching its `\w` by surface text, so it comes back unaligned, and
  `analyzeAlignmentDelta`/`guardBlocksSave` do not catch it (the LCS skips words whose text changed). For the same
  reason the save reads a straight quote typed where the saved verse has the curly form as unchanged
  (`adoptBaseQuotes`): before that, retyping a stored `Yahweh’s` as `Yahweh's` plus an edit at the far end of ZEC
  6:15 UST silently unaligned the words between them (aligned 20 → 18, no confirm). The curl is not in
  `enqueueVerseSafely`: history restore must re-save bytes exactly. Find/replace curls its result tree too
  (`findReplaceVerse.ts`, #1276); section/aligner saves do not curl on their own, but a text op (find/replace included) rebased after a 409 or a sibling save is curled on both
  sides (`verseRebase.ts`), so the rebase never reads a quote change as an edited word. History restores
  (`alignment_edit`) are never curled.

- **Any step that curls quotes AFTER the edit engine must re-run the opening-quote hoist (#1278).**
  `hoistOpeningPunctuation` only recognizes curly openers, so `curlifyVerseContent` hoists again on the curled tree.
  Without it, a straight `"` pasted before an aligned word whose milestone ends in its own comma (the JER 31:18
  shape) stayed inside that milestone and was curled in place to `, “` (the #777 stray-space shape).

- **Columns mode verse styling must reach block children.** A DocColumn verse is a `display: inline` span, but a
  poetry/paragraph verse's contentEditable carries `be-q`/`be-para`/`be-line` (block) and mid-verse `\q` lines render
  as `<div>`s. A block splits the inline span, and the span's background/box-shadow never paints behind it, so a style
  set only on the outer span vanishes on poetry (the active-verse tint was invisible on poetry until
  `activeVerseTintSx`). Style the block children too, and keep inline `background` off the contentEditable. Emotion
  splits selector lists on every comma, including inside `:is()`, so spell selectors out.

- **tq/twl rows compare against a pin, not the cache (#1115).** `web/src/sync/rowEditPin.ts` holds the rules:
  the cache carries optimistic text at an unchanged version, so "the row equals what is on screen" is only a
  server confirmation once the version moved past the one cached at the click. tn notes pin too since #1540
  (NoteCard `pinState`/`savedRef`, shaped by `web/src/sync/tnEditPin.ts`): the pin is React state, not a ref
  moved during render, because StrictMode's render replay then skipped the matching local-field updates (an
  inactive card stopped showing other editors' saves); the rebase compares against `serverRowRef`, captured on
  the first render of each version, because the quote propagate and `stashEdit` write optimistic text into the
  cached row at the same version. Live-testing a
  chapter lock locally: insert a `pipeline_jobs` row (state `running`) with `wrangler d1 execute --local --file`;
  after deleting it, `page.reload()`, because the client relearns locks only on a pipelineStore reload. A lock never refuses a tn *text* PATCH (the server lets note edits through an AI run, `api/src/rows.ts` "Lock check for non-tn kinds"); only tq, a tn move into a range run, and deletes get `chapter_locked`, so a note-save refusal test needs a discard instead (#1545). NoteCard's Save gate reads conflicts from the outbox (`noteConflictGate.ts`), not the cached version, which the conflict rollback and pushes move mid-conflict. tq/twl rows use the same gate and conflict rollback through `usePinnedRowEdit` (#1545); `isRowTextPatch` decides both, so anything rolled back on a conflict is also gated. A discard
  can be driven from vite dev with `(await import("/src/sync/outbox.ts")).outbox.drop(id, { onlyIfStatus })`.
  While a tn pin is held behind the cached row, nothing may write the card's typing into that row at the newer
  version: a remount captures it as the server's row, re-pins onto it (local equals row) and drops the draft. The
  quote timer skips the cache write when held (#1545 item 5); the active note's highlight then reads Shell's
  `liveNoteQuote` (NoteCard `onLiveQuote`, display only), which also covers the rollback putting the server's quote
  back. `stashEdit` (templates, support-reference and translate picks) skips the cache write when held too (#1554,
  s39); the card shows picks from its own state. The AI request takes the box's occurrence from the card too (#1556).

- **Live-testing cross-tab outbox races and the viewer role locally.** 2026-10-09 (#1147): the chapter room's
  `row.deleted` usually heals a stale load (its step is replayed over a deferred merge), hiding the race. Silence
  one tab's room with Playwright `page.routeWebSocket(/\/api\/ws\/chapter\//, () => {})` and buffer its
  `be-row-delete-outcomes` BroadcastChannel in an init script to hold an outcome past a load. `/api/auth/dev` can
  never mint a viewer (`user_roles` CHECK allows only admin/editor), so fake one by rewriting `role` in the
  `/api/auth/me` response; the client sets `isReadOnly()` from it.

- **Server-side, Hebrew mark order is data, so never blanket-NFC a D1-vs-master compare.** 2026-09-25: the sync
  canonizes `x-lemma` to UHB mark order while Door43 master is NFC, so 21 locked-book verses nobody touched hit the
  #539 no-op guard as `adopt_conflict`, kept the flag, and their editors got false "Door43 overwrote your edits"
  alerts (issue #977). NFC in `verseMerge.ts`'s `stableKey` was tried and rejected in review: a Door43 fix that puts
  source attrs INTO UHB bytes would then read as converged and be reverted on export. The fix lives in the no-op
  guard instead: drop the row only when D1 already equals canonized master AND raw master is NFC-equal to D1.

- **AI-apply TN dedup: fold to find candidates, split only on proven UHB twins; never key byte-exactly.** Issue
  #966: the #962 fold (NFC + strip joiners) merged twins tC counts separately (DAN 2:10 kol with/without U+2060).
  Keying byte-exactly after canonizing (PR #973's first shape) reopened AI TN doubling for every quote that could
  not be canonized: pre-#959 proposals, verses with no UHB loaded, legacy NFC rows. `isDistinctTwinTn` in
  `pipelineImport.ts` splits a fold collision only when both words are byte-identical, different UHB surfaces;
  NT keeps the plain fold. The nightly reimport's `planTnContentDedup` stays byte-exact and was not touched.

- **A locked book freezes the merge ancestor, so Door43 is authoritative for it — and a markers-only overwrite
  is logged, never alerted.** Measured 2026-09-24 (ZEC 1:17 ULT, Rich): the book was locked on 09-17, so the
  export skipped it nightly, `master_confirmed_at` never advanced, and every Door43 commit read as "both changed"
  against the last pre-lock app edit. The alert also said "wording, punctuation, and alignment changed" because
  `visibleAdoptionChange.ts` failed closed on usfm-js's type-less `{tag:"ts\\*"}` node; the words were identical
  and only `\p`/`\ts\*` markers had arrived. Of 228 open review rows prod-wide that day, 181 were false by the
  same test and were resolved. Benjamin's rulings: a locked book accepts Door43 edits as authoritative ("the
  lock is to prevent problems from the BE side"), but only on verses master actually moved since the ancestor
  (`verseMerge.ts` step 3b), so an unlock → fix → re-lock → `lock/push` fix still in review is not reverted; and
  a markers-only overwrite is a real overwrite worth seeing in history (#951) but not a data-loss alert. Only a
  run's own `adopt_conflict` may reactivate a resolved flag. Structure paths honor the lock since #999
  (#949); tn/tq/twl follow it since #950 (PR #1091).

- **The TSV ancestor advances through the sync's own writes on every book; the verse ancestor cannot (#1090, #1536).**
  Every tn/tq/twl edit_log row with `source = 'dcs_reimport'` carries master's own value for each content field it
  names (adoptions log `merge.writeFields` plus master's occurrence and the tags/whitespace merge, all master's
  values; overwrites/creates/the locked mirror log master's row; a D1-kept conflict logs only review fields), so
  right after it D1 and Door43 agreed on that field: a valid ancestor. `reconstructTsvBases` overlays those writes
  past the boundary, so a second Door43 edit to an already-adopted note adopts cleanly instead of flagging "merged
  over a different change saved in the app". #1090 did this for locked books only (frozen boundary); #1536 found
  the same false flag on unlocked JER, where two manual pulls landed between exports, so it now applies to all
  books. The overlay rides the bounded read (one query returns both sides), so it costs no extra subrequest. The same trick is unsafe for verses: the source-attr reconcile writes
  `dcs_reimport` rows over a translator's wording (`verseMerge.ts` step 3b comment), so verse step 3b keeps the
  false flag by design. A row whose LATEST edit is an AI apply never reaches the TSV merge at all (it is AI-only,
  overwritten via `update_ai`).

- **D1 allows at most 5 terms in a compound SELECT (`UNION`/`UNION ALL`/`INTERSECT`/`EXCEPT`); node:sqlite allows
  500.** A 6-term `UNION ALL` fails on local workerd and remote D1 with `too many terms in compound SELECT`
  (measured 2026-09-23). SQL that passes a node:sqlite unit test can therefore be rejected on every prod run: the
  hourly edit_log sweep's 8-term union did exactly that (#918). Join exempt sets with separate `NOT IN` predicates
  instead, and prove new SQL with `wrangler d1 execute … --command "EXPLAIN …"`, which is read-only even on prod.
  Also: an ad-hoc diagnostic query that re-runs a heavy query as a subquery can hit D1's CPU limit and reset the
  prod DB (`code 7429`); keep prod diagnostics narrow.

- **Adding an index is not enough when an older index already orders a GROUP BY.** For the edit_log sweep,
  SQLite (node:sqlite and local workerd D1 alike, with or without `ANALYZE`) kept reading through
  `edit_log_row (kind, row_key)` after a `(kind, action, created_at)` index was added, because the old index
  hands `GROUP BY row_key` its order for free; the sweep stayed at 21 s on a 1.5M-row synthetic table until
  `INDEXED BY` forced the new index (3.9 s, #928). Check `EXPLAIN QUERY PLAN` after adding an index, and pin
  the plan in a test (`editLogSweepPlan.test.mjs`). `INDEXED BY` makes the migration a hard prerequisite of the code.
  The reverse also bites: a new index can pull *other* queries onto it. `edit_log_kind_action_created` (for
  the sweep) let applyVerseRows' `... OR (action = 'baseline' AND created_at < ?)` sub-selects plan a
  MULTI-INDEX OR that walks every verse baseline row per verse: ~7,000 rows read per verse, 70–138M rows a
  night, and the nightly's reimport chunks failed with "D1 DB is overloaded" (#1386). After adding an index,
  `grep` for queries whose filter it now matches, and check their plans too (`verseReadPlan.test.mjs`).

- **A verse cell's "hydrate from a saved draft" branch must never run for a draft the user is creating right
  now.** All three verse views (`ScriptureColumn` `ActiveLine`, `BookView` `VerseCell`, `DocColumn`) subscribe to
  the draft store and push a pre-existing draft's `plainText` into the contentEditable once. The latch used to
  arm only on `!hydrated && rec`, so the first draft ever written for a cell — the one the user's own first
  keystrokes produce — also qualified; `notify()`'s `getAll` can resolve before the latest `put` lands, so a
  stale snapshot was written back over the live text, dropping the newest characters and collapsing the caret to
  the start of the cell (the "have to click several times before it lets me edit" report; #533's comment claimed
  this guard existed but the code didn't have it). Snapshot `dirtyRef` before mirroring it and latch hydrated
  without touching the DOM when it was already true. Companion Find lessons from the same report: a Find scroll
  effect must be keyed on a one-shot navigation token, never on `activeVerse`/`onSelectVerse` (Shell passes a
  fresh arrow every render, so any dep on it re-fires the effect on the re-render a manual verse click causes and
  snaps the user back to the match), and the typed query must be debounced and only *peek* (scroll) at the
  nearest hit — only explicit Enter/next may promote the match verse to the editing focus (the note branch
  too: a TN hit in another verse can only be shown by activating that verse, so a peek skips it). The one-shot
  token must also be marked consumed — `ScriptureColumn` is not remounted on a rows↔columns toggle, so an
  effect keyed on `[findNav, mode]` replays the last activation. And a "focus the box on open" flag must be a
  state nonce, not a ref read in render: `setFindOpen(true)` on an already-open bar bails out, so Ctrl/Cmd+F
  after a chapter-change remount silently did nothing. `tests/concurrency/s12-find-edit-flow.spec.ts` locks
  these in through the real UI.

- **An OPENING quote/bracket must be stored glued to the word that FOLLOWS it, never as the trailing text of the
  preceding `\zaln` milestone.** usfm-js puts every `\zaln-s` on its own line, so `\w say\w*, ‘\zaln-e\*` renders on
  Door43 with a space after the `‘` (JER 31:10 / 31:18 ULT, #777). The relayout tiers in `replace.ts` treat an
  inter-word gap as one atom and write it into the preceding milestone; `hoistOpeningPunctuation`
  (`web/src/lib/openingPunct.ts`) now moves such a gap to a top-level text node after the milestone, stepping the
  opener over a stored `\n` sibling (usfm-js keeps inter-milestone newlines as text nodes) so it lands as
  `\zaln-e\*,` ⏎ `‘\zaln-s …`. Closing punctuation before `\zaln-e\*` is accepted form and is left alone. A stored instance is
  not fixable from the app by moving the quote (that changes no plain text → no-op save); with the hoist deployed
  any text edit to the verse re-lays it, otherwise repair with `scripts/scan-opening-punct.mjs` or by hand on
  Door43. A `\q`/`\p` marker right after the opener blocks the hoist on purpose (never move text across a line
  break) — those stay flagged for a hand fix. The reconcile handles that case instead (#1282): `reconcileMarkers`
  splits the previous milestone's trailing text at what was typed before the marker and moves the rest after it.
  Before that, an opener typed at a `\q`/`\p` line start after `H1[say ","]` stayed before the marker (a straight
  `"` then curled as `”`), and a punctuation-only edit anywhere in ZEC 13:7 ULT moved its stored line-leading `—`
  to the previous line. The AI pipeline stores the opener
  correctly (leading child of the following milestone); this was ours.
  `relayoutPunctuation` must keep treating `\ts\*` as a line break (#1315): the plain text puts a space at a bare
  `\ts\*` as at a `\q1`, so leaving it out of the split saved `say; “I` as `say; “ I`.
  A typed `;` / `:` / `.` right before a bare line break (`name;\q1 this`) still saves after the next word
  (`name\q1 this;set`), as on main (#1321): the stripped text reads `name;this` for both `name;\q1 this` and
  `name\q1 ;this`, so the edit is the stripped-only space -> `;`, which takes Case 87's typed fallback (the next raw
  space). A `,` diffs differently and is fine.
  `smartRebuildRange` must link a word whose only change is its case (`Your` -> `your`) as a survivor kept in its own
  leaf (#1360): its exact-match LCS read it as a new word and anchored it to the nearest exact survivor, so
  `wars. Your` -> `wars; your` saved `wars; your\q1 king`, and `isExactReplace` let it through because a marker
  between two "changed" words may sit anywhere. Exact links still win (`the The cat` -> `The cat` keeps `The`).
  The same holds at a bare marker, where raw fuses the two words (`warsYour`): `smartRebuildRange` cuts the token
  at the marker (#1361). A marker carrying a line-leading opener (`\q1 “`, ZEC 1:14 ULT) in a find/replace range
  is split into marker + text node first (as `liftMarkerText` does for typed saves): the localized rewrite
  dropped such a marker. Words swapped 1:1 across a break keep the old word's leaf (`wars. \q1 Your` ->
  `wars; The` keeps `\q1 The`). With unequal counts, new words for old words that all sat after a top-level
  marker whose line starts with an opener, when the new words start with an opener too, are laid right after
  that marker (#1369: `wars. \q1 “Your` -> `wars; “the great` saved `wars; “the great\q1`); otherwise they
  anchor to the nearest survivor, as on main. Do not widen that to every break: the new words may belong on the
  line before (`throne. \q1 And he` -> `throne for ever; he` must save `throne for ever; \q1 he`), and
  `isExactReplace` accepts either (the marker sits between changed words). Marker offsets for it are read
  before the pairing rewrites a leaf's text. The case-blind pairing splits the
  gap's old words at the break, pairing those after it from the right (`Wars. \q1 Your king` -> `wars that
  your enemies started; your king`), and two markers at one offset cut a fused token once (a zero-width
  token made the rebuild bail and unalign `wars`). A re-laid opener is the leading child of the next
  milestone (`\q1\zaln-s …\*“\w I`), pinned in Case 101. `isExactReplace`'s shared-edge
  test is case-blind, so a marker beside a recased word must keep its place. Still open: the mirror,
  `wars. \q1 “Your` -> `great fights; “Your`, saves `\q1 great fights; “Your`.
  `isExactReplace` compares the tree's plain text, which reads a space at every line marker, so a right
  layout with the marker in a gap typed with no space (`wars;“the` -> `wars;\q1 “the`) was refused and the
  narrowed retry saved `wars;“the great\q1 king` (#1380). It now allows a marker's space the replacement
  lacks only between closing punctuation and an opener (and at the trimmed text edges, ZEC 1:14's trailing
  `\q1`); any wider ("any non-word neighbour") broke ~20 cases (`“\q1 I`, `name\q1 ,`).

- **Door43 writes `\qa` acrostic headings as an empty node plus a word (`\qa \w AYIN\w*`), not `\qa Aleph`.** All 220
  in LAM and PSA 119 (2026-12-29). The stored tree, the import, the export and the stored `plain_text` (which keeps
  the letter) stay in that shape: `verseContentConverged(flat, nested)` is false and the nightly compare reads
  `plain_text`, so nesting it like `\sp` would read as an edit and re-seed or overwrite rows. Instead the web readers
  look through `foldAcrosticHeadings` (`usfm.ts`), a view that is never saved, and the edit engine takes the nodes out
  for the edit and puts them back (`withHeadingsAside`, `replace.ts`) (#1599). So the web's `plain_text` lacks the
  letter and the column has it: every row from the server goes through `withBodyPlainText`, and `verses.patch` derives
  the column itself. A new reader of verse trees or `plain_text` must do the same (server: `verseBodyText`).
  82 of the 220 have `\ts\*` between the body and the heading, so "right after the last body word" is the wrong place.
  Three traps the first version fell into: the label must be bounded to letter names (`ACROSTIC_LETTERS`, twice), or a
  bridge with its `\q1` removed hides the next verse's words; a verse whose text was cleared looks like a chapter front,
  so the heading always keeps a text node before it (as usfm-js reads an empty `\v 45`); and in a bridge a deleted
  "the" also matches the next verse's "The", so the place needs both a front-first and a back-first word match.

- **A line marker with no text node on either side (`H1[say] \q1 H2[The]`) puts a space in the stripped text that
  the tree does not have (#1286).** `stripMarkerTokens` adds it so the two words don't fuse, so the engine diffs
  `say The` against a tree holding `sayThe`, and the diff's common prefix/suffix can claim that space as the
  separator of an inserted word. Saves reach the shape: type a line break before a dash between two aligned words,
  then find/replace the dash with nothing (`replace.test.mjs` Case 83); a word-final milestone before a verse-final
  `\p` also exists in prod (JER 43:1 UST). `localizedRewriteVerse` now writes the space after a line-start
  insertion (`"Word ` used to save as `“WordThe`). A word typed at the END of the previous line fused the same
  way (`sayWord`, #1294), and so did two words a moved marker no longer separates (`theYahweh’s`): the marker
  reconcile does not know about the stripped-only space either. `separateFusedSeams` runs after
  `reconcileMarkers` and puts a space back at any top-level seam that fuses where the typed text has one. The
  reassembly tier returns null for this shape, so word edits there take the diff tiers.

- **A direct-SQL data repair that leaves `updated_by` NULL is undone by the nightly sync.** `reimportClassify.ts
  isReimportableRow` reads `updated_by IS NULL` as "pristine, master owns this row", so on the next night the
  upstream file changes, the pre-export DCS→D1 sync writes master's old bytes back over the repair before the export
  can push it. Found 2026-09-10 reviewing #765's repair scripts; `scan-tn-quotes.mjs` and
  `scan-source-occurrences.mjs` now require `REPAIR_ACTOR=<users.id>` and stamp it (precedent:
  `heal-align-1ch-num.mjs` uses `updated_by=2`). Every ad-hoc repair SQL must do the same, must carry an
  `AND version = <dumped>` guard so a translator's edit between dump and apply is a no-op rather than a clobber, and
  must write its audit row as `action='update'` gated on `changes() > 0` — history replay only reads
  create/update/restore, and a version-matched gate can file a concurrent edit as the repair. Locked books are never
  written by a repair; their fixes go to an admin via `scripts/out/door43-fixes.html` (`split-fixes-by-lock.mjs`).

- **A `source_attr_ambiguous` verse flag in a chapter Door43 did not touch is the app comparing against its own
  stale export, not a Door43 source fix.** Measured 2026-09-09 (EZK UST 22:26 / 33:9 / 45:11-12): the edited-verse
  reconcile was a two-way D1-vs-master attr compare with no base check, so it ran even on `keep_master_unchanged`.
  Gated in PR for #641. Triage rule: per-chapter-diff the Door43 commits since our last export first — the bot's
  `UST/ULT: BOOK N` pushes touch only chapter N (measured on EZK 30, EZK 46, JER 47).

- **"Matches the UHB" on the server means D1's UHB (NT: UGNT) copy, which only SQL from a hand-run
  `scripts/refresh-uhb.mjs`, applied with approval, updates.**
  The edited-verse source-attr reconcile (#946) keeps D1's `\zaln-s` value when it equals that copy and Door43's
  does not, so a Door43 fix to match a NEWER UHB is declined, unflagged, until the UHB is refreshed. Measured
  2026-12-23: prod NUM and EZK UHB words all equal hbo_uhb master.

- **Door43's validate-and-merge job does NOT rewrite our bytes; own-publish declines are the bot's evening pushes.**
  Measured 2026-09-02 against git.door43.org on five recent `bible-editor:` PRs across three books (en_tq #858,
  #859, #863, #864, #865): the PR head's blob sha equalled master's blob sha at the squash commit every time — #859's
  head was exactly the `ba421e896eab` the JER tq inert banner named. What tripped that banner three nights running
  was `BW Bot` pushing a TQ chapter (`TQ: JER N [..@api.bp-assistant]`, squash-merged from an `AI TQ for JER N` PR)
  between every one of our ~05:40Z merges (23:49Z, 01:16Z, 17:56Z …). What the code now encodes:
  `accountOwnPublishDecline` MEASURES a `content_differs` decline — it finds the merge of our push (the `ours`
  commit whose subject carries our export PR's `(#N)` — Gitea's squash appends it; the PR is stamped on the
  pushed render as `pushed_pr_number`, guarded on its read time so overlapping exports cannot cross) and reads the
  file's blob sha at that commit via Gitea's tree endpoint (`fileBlobShaAtCommit`). Equal to
  `pushed_blob_sha` → preserved: counter 0, banner down, the later commit named. Different → a measured rewrite,
  counted once per merge (`own_publish_rewrite_sha`), the only thing that counts toward the banner, even under a
  later bot push. Do not infer this from the newest commit's author (a bot push on top of a real rewrite would
  hide it) nor from dates (two overlapping exports would be compared against each other's push). (`merge_kept` is
  retired as a flag kind on the sibling branch `fix/retire-merge-kept-flag`: a keep_ai_master outcome rests on a
  complete human=0 lineage, so it asks nothing of a proofreader.) The deeper cause both symptoms share is still #658:
  the own-publish watermark freezes whenever a bot push lands after our export, so every later app edit reads as
  "both sides changed since the last confirmed publish". Also measured: a Gitea squash commit's author date is the
  merge time (05:42:19Z for a branch committed 05:41:14Z), and Gitea reports our merged `-be-` PRs as
  `merged: false` (closed by the Actions job's own commit), so `merged_at` is not a signal for our exports.

- **A TSV row's `updated_at` is NOT the time its review flag was minted, and keying any flag-age decision on it is
  unsafe in the one direction that matters.** The mint IS guarded on `cur.review_kind == null`, so the flag is
  written once — but rows.ts's non-versioning fast paths (reorder drag `rows.ts:815`, preserve/hint toggles
  `:1244`, trash toggles `:1317`/`:1338`) move `updated_at` and deliberately leave `review_kind` standing. So
  `updated_at >= mint`, never `==`, and a walk window starting there can start *after* the Door43 human commit the
  flag is about — reporting "no human found" over a range that never contained it, which is the one answer that
  retires a true warning. Immutable mint evidence exists in two places instead: `review_master_json._meta.flag_at`
  / `flag_since` for post-#653 flags, and the mint's own `edit_log` row (`action='update'`, payload carries
  `"review_kind":"merge_no_base"`, `logEditStmt` at `bookReimport.ts:2668`) for older ones. Note that edit_log is
  *not* forever for tq/twl: `editLogSweep.ts` deletes their `update` rows past 180 days (only the newest `create`
  per live row is exempt), so their mint evidence expires. tn rows are never swept (#1057). #683 (`sweepStaleMergeNoBase`) derives a pre-#653 flag's window from the mint
  run's persisted lineage, admitted only when `master_lineage_computed_at <= mintAt` proves that lineage is the
  mint's own and not a later overwrite.
- **Every sync-minted flag carries `_meta.flag_at` since #1258; flags minted before that deploy may not.** Until
  #1258 only the merge_no_base mint passed `mint` to `masterReviewSnapshot`; on 2026-11-03, 8 of 9 new tn flags
  (merge_conflict) had no `flag_at`. Now ref_moved and merge_conflict mint it too, and a same-kind re-stamp (only
  the reason changed) keeps the existing `flag_at`/`flag_since` (`keptOrNewMint`). A pre-#1258 flag that is
  re-stamped after the deploy has none to keep, so it gets the re-stamp time: later than its true mint. For those
  older flags the mint evidence is still the sync's own edit_log row: `source='dcs_reimport'`, `action='update'`,
  payload = the changed fields only, so a non-null `review_kind` in it means that write set the flag (#1256,
  `scripts/watchdog/tsvReviewFlags.mjs`). `flag_since` on a ref_moved/merge_conflict row changes no clearing: every
  clear that reads it filters `review_kind = 'merge_no_base'`. Querying flagged rows: no `ORDER BY`. With
  one, D1 scans tn_rows' primary-key index (81,332 rows read) instead of the partial `idx_tn_rows_review_book` (65).
  And write the edit_log action filter as `+e.action = 'update'`: a plain `e.action =` term makes the planner walk
  `edit_log_kind_action_created` (26,577 rows read) instead of `edit_log_row_by_book`.
- **A column added by a migration is NULL for exactly the rows a backlog-draining fix cares about, because those
  rows are stuck precisely for want of a later run to fill it.** #683's first cut derived its window from
  `book_resource_syncs.master_lineage_confirmed_at` (migration 0058, deployed 2026-08-31). Measured read-only in
  prod on 2026-09-01: NULL for all three stuck pairs (AMO tn, AMO tq, ECC tq) — the column only fills on a run
  after that deploy, and "no run has visited this pair since" is the *definition* of the backlog. The fix needed a
  second evidence tier over a column that predated the flags (`master_lineage_computed_at`, 0054). Before relying
  on a recently-added column to heal historical rows, check whether those rows can ever have it.
- **A per-book nightly step can only heal books the nightly visits, so any self-healing wired inside the sync
  reaches exactly the books that did not need healing.** #665's merge_no_base auto-clear sat inside
  `loadMasterLineage`, which runs only when a resource's master file moved; 12 flags on AMO and ECC therefore
  survived it because those books had gone quiet. Fixed by a once-per-run sweep driven by "which rows still hold a
  flag" rather than "which books did we sync" — the shape to reuse for any future row-state cleanup.
- **A module that imports `hono` cannot be unit-tested.** `api/src/*.test.mjs` runs under plain
  `node --experimental-strip-types`, which cannot resolve the `hono` package from `node_modules`
  (`ERR_MODULE_NOT_FOUND … Did you mean to import "hono/dist/cjs/index.js"?`) — only wrangler's bundler can.
  So keep testable logic in a Hono-free module and put the router beside it in its own file
  (`dcsCommitPoll.ts` + `dcsCommits.ts` is the pattern). Runtime imports inside a `.ts` file that a test
  traverses also need the explicit `.ts` extension; extensionless works for `tsc` but not for node.

- **Marker chips are TEXT, and `smartEditVerse` rebuilds the verse's whole marker layout from the captured text
  alone — so a capture that loses the chips silently deletes every `\q` in the verse.** `reconcileMarkers`
  (`web/src/lib/replace.ts`) unconditionally drops every inert in-flow marker and re-inserts only the ones it
  finds in `newPlain`. When the chips are missing, every word still round-trips, so alignment survives intact and
  `preservedAlignment` stays **true** — neither the collateral-loss guard nor the unaligned-words toast fires —
  and the nightly export carries the loss to master. That is #606: HOS ULT 11:9/11/12 lost all 11 of their `\q`
  markers on 2026-08-11 and it sat live on Door43 for a fortnight. Reproduced exactly by replaying the real edit
  (delete a curly quote) against the pre-damage trees parsed from export `ce54ec0d76` with the production
  importer: chips present → 11 markers kept, chips dropped → 0. The engine now guards it
  (`markerCaptureLooksDropped`), but the guard only covers an edit where **no word changed**; the upstream
  capture bug is #642 (the Find overlay repaints the editable cell from marker-free `plain_text` while it stays
  `contentEditable`, and closing Find does not restore the chips once a draft exists). **Lesson for any future
  marker-loss report: check whether the captured text still had its chips before suspecting the diff tiers.**

- **`edit_log` has never aged anything out, and "the history aged out" is the wrong diagnosis for a missing
  ancestor.** Measured 2026-08-19: the table spans **93 days** (oldest row 2026-05-18), so the 180-day sweep in
  `index.ts` has deleted nothing, ever. It explained none of the 190 then-unadjudicable verses. The real reason a
  verse merge finds `base === null` is that **nothing was written to `edit_log` for it before the book's
  `master_confirmed_at`** — and for 186 of those 190 an ancestor *did* exist and was simply invisible:
  `pipelineImport.ts` writes an `action='baseline'` row holding the pre-AI content with `created_at` back-dated
  to that content's own timestamp, while the ancestor sub-select filters `action IN ('create','update')` AND
  bounds on `id <= master_confirmed_edit_id` — and a back-dated row's **id is not chronological with its
  content**, so all 186 fail the id test and all 186 pass the timestamp test. Any fold over `edit_log` must decide
  deliberately which `action` values it accepts (prod also holds `restore_master_verse`, `normalize-*`, `heal-*`,
  `remove-doubled-q1`) and whether each payload is a full post-state snapshot. See `docs/sync-attribution-handoff.md`.

- **Door43's Gitea IGNORES `limit` on the commits endpoint and pages at a fixed 50.** `?limit=2` on a 15-commit
  file returns all 15; `?limit=100` on a 143-commit file returns 50. `page` works, and the response carries
  `X-PageCount` / `X-Total` / `X-HasMore`. So **never infer end-of-history from "the page came back shorter than
  I asked for"** — that reads a number the server discarded, and with a requested size above 50 it calls page 1
  the end of history every time. `fileCommitSha` has passed `limit=1` since forever and never noticed, because it
  reads `commits[0]`. Thirty passing unit tests hid this; only running against the live API found it. Corollary:
  a mocked contract proves the mock matches itself.

- **Gitea's raw endpoint silently serves master's CURRENT tip for an ABBREVIATED sha.** Measured 2026-08-24:
  `/api/v1/repos/unfoldingWord/en_ult/raw/24-JER.usfm?ref=127cc1f3` returned bytes identical to master's tip
  (same md5 for two different commits), while the same call with the full 40-char sha returned the two real,
  different revisions. It does not error and does not warn — it hands back the wrong file. Anything pinning a
  fetch to a revision must pass the FULL object id and reject anything shorter (`fetchHumanTouchedRefs` in
  `dcsSources.ts` does), and keep a second net: `refsTouchedInUsfm`'s hunk-past-end-of-file check exists because
  real hunk line numbers against the wrong bytes usually run off the end.

- **Master's three commit producers are distinguishable, and two shapes are traps.** Ours:
  `bible-editor: {BOOK} {res} → master (#N)` AND `bible-editor export: … → {BRANCH} (export-…)` — the `-be-`
  branch commit also appears in master's file history once the branch merges. AI: bot author `bot@unfoldingword.org`
  **and** a pipeline-shaped subject (or a gated trailer) — since #550 the bot address alone is not enough, it used
  to stamp six hand-directed bot edits `ai`; `@api.bp-assistant` in a non-revert subject is a separate, independent
  route to `ai` for an unrecognized (non-bot) author. Human: everything else. Trap 1: `Revert "bible-editor: EZK ult →
  master (#6711)" (#6716)` is a real **human** commit, so the prefix must be anchored at the start of the subject,
  never a substring test. Trap 2: `ULT: EZK 38 [pjoakes]` is bot-authored with a plain username in the bracket —
  the bot pushes on a human's behalf, and the content is still machine-written, so the **author** decides, not
  the bracket. `login` is null on plenty of commits, human ones included; never key on it.

- **In an ancestor fold, "absent" and "wrong" are opposite failures, and only one is safe.** A missing component
  withholds (the export holds, nothing is overwritten); a component that is present but wrong can *unblock* an
  overwrite. That makes silent coercion the hazard: `Number(null)`, `Number("")`, `Number(false)` and
  `Number([])` are all a finite `0`, and **0 is a real reference here** (chapter-front `front:intro` rows).
  Likewise an explicit `null` in a payload is *absent*, not `""` — `pipelineImport.ts`'s hint expansion writes
  `ref_raw = COALESCE(?5, ref_raw)`, so a null there leaves the row unchanged. Two more sources of wrong values:
  writers that log less than they wrote (#546), and `(book = ? OR book IS NULL)` in the ancestor query — prod holds
  **7,689** tn/tq/twl `edit_log` rows with a NULL `book`, and row ids are unique only per `(book, id)`, so another
  book's history can fold into this one's ancestor (#545).

- **A tq row's version chain proves its edit_log history is complete; a twl row's does not (#1461).** The sweep keeps
  a tq/twl row's create and deletes its old updates, so `reconstructTsvBases` drops a tq fold's entries before any
  prev/new version gap the sweep could have made. That works because every tq version bump is a logged write
  (measured 2026-11-20: 0 chain breaks across all 37 tq books). Not every logged bump is content: a flag-only merge
  write bumps the version too, so once swept it reads as a gap (a false merge_no_base, the safe failure). A gap
  counts only when its missing entries must sit at or below the export boundary (the next surviving entry is below
  it, or the boundary was read after the 180-day horizon); under a boundary frozen past the horizon (locked books,
  stuck exports) a gap reaching above it is ambiguous and keeps the old fold. Once a gap is counted the row has no
  ancestor, for good, for every field no later entry carries (the create is never swept), so later Door43 changes
  to that field always keep D1 and flag. A writer that bumps the version in one batch and logs in a separate one
  (prune, pristine/reseed/resurrect, edited-merge batches) would leave a real unlogged bump if the second batch
  failed; prod had 0 chain breaks on 2026-11-20. twl versions are not evidence:
  `twlSortOrderApply` bumped them on pure reorders without an edit_log row from 3005039 (2026-07-13) until #687
  (2026-09-03), so about half of JER's create-only twl rows sit above version 1 with nothing deleted. twl keeps the
  stale-create hazard until someone picks a different signal.

- **`source_sha` and `master_confirmed_at` are two different points in master's history, and they drift apart by
  design.** `recordResourceSync` advances `source_sha` at the end of any successful reimport; `master_confirmed_at`
  moves only on a POSITIVE measurement that master holds our render (`markOwnPublishConverged`, or
  `exportWorkflow`'s `confirmMaster` gate). So `source_sha` is routinely NEWER than the merge's content ancestor.
  Any question of the form *"what happened to master since the ancestor?"* must therefore be bounded by
  `master_confirmed_at`, **never** by `source_sha`: a human commit landing between the two is invisible to a
  sha-bounded walk, and "no human commit found" is the one answer that unblocks an overwrite. The same asymmetry as
  the fold rule above — walking too FAR back is harmless (an extra commit can only add a protective `human`), while
  stopping too early is the failure. This bit the first version of the commit-lineage wiring, and both cold
  reviews found it independently.

- **A git merge commit's `.diff` is against its first parent only, so it is never a merge's own change set
  (#1348).** A Door43 editor's local "Merge branch 'master'" whose second parent is our export carries our
  export's whole diff, and path-scoped history DOES list such a merge when it combined changes to the file from
  both sides. Mapping that diff credited every verse our export published to a human, and the sync replaced a
  later app edit with the export's older text (EZK UST 48:13). For a merge with one of OUR export commits in the
  window as a parent, `fetchHumanTouchedRefs` now credits only refs where the merge's file differs from that
  export's. NOT git's full combined-diff rule (differ from every parent): that also drops what a HUMAN parent
  brought in, which under-claims when that branch's commits predate the window (a feature branch merged after
  the watermark). The ledger path must carry `parent_shas_json` for this to fire; a row without it (pre-0078)
  takes the old first-parent path (it now logs that, #1351). Any new per-commit evidence must ask "how many
  parents?" first.
- **Gitea lists a merge commit's `files` against its FIRST parent, and path-scoped history hides a merge whose
  file equals a parent's (#1351).** Measured read-only 2026-11-13 on en_ust 245ed073: the human side touched
  PSA/LAM/HOS/AMO/MIC/HAB/ZEC, our export side 26-EZK, and the merge's `files` is only 26-EZK; Door43's
  `commits?sha=<merge>&path=26-EZK.usfm` does not list it at all. So the ledger matches an editor's "Merge
  branch 'master'" to every book our side brought in, books the human never touched, while the live walk does
  not. `fetchHumanTouchedRefs` therefore also narrows a merge whose export is only an ANCESTOR of its second
  parent (one path-scoped listing per parent: the export must be in the second parent's history and not the
  first's), and a window whose every human commit is a merge byte-identical to such an export is flagged
  `export_equal_merges_only`, read only by `masterMayHoldHumanEditForVerse`. A sha Door43 does not know answers
  the commits listing with HTTP 500, not master's history (unlike the raw endpoint).

- **A merge outcome that reverses who wins needs its own `review_kind`, and its message needs its own first
  line.** The in-app cleanup chip titles itself from `review_kind` and clamps the message to two lines
  (`BookLintIndicator`), and the title was hardcoded per kind — so a row whose app-side edit was KEPT displayed
  "Merged Door43 edit", the reverse of what happened, above a message saying the opposite; a reference move,
  which merges nothing, said the same. Lead every such message with the outcome and the remedy, because for many
  readers the clamped opening IS the message. And it may not promise a publish: the export watermark is withheld
  for the WHOLE book+resource by any held reference move, a lock, or a recording failure elsewhere in the same
  file, so per-row code can only honestly say "the next export that runs for this file".

- **A master row lost to a tombstoned id is dropped by the reimport's TOMBSTONE branch,
  not by its `ON CONFLICT DO NOTHING` insert.** `applyTsvRows`' `existing` read does not
  filter `deleted_at IS NULL`, so a tombstoned id is always found and never reaches the
  insert at all; the drop happens where the tombstone is declined, and it was counted as
  an ordinary `skipped_edited`. Anyone "fixing the ON CONFLICT insert" for issue #427 will
  ship a change that provably could not have caught the 1CH 23 tQ incident. The
  discriminator that separates a real drop from a correct one is the REFERENCE: master
  carrying the id at the same ref = a delete awaiting export (skip is right); at a
  different ref = the id was reissued to a different row (real loss). See
  `isReissuedTombstone` in `api/src/reimportClassify.ts`.

- **Our own USFM render does not round-trip, so "D1 differs from master" does NOT mean a
  human changed anything.** Measured 2026-08-11 by running the real
  `extractVersesForRange` → `buildUsfm` → `extractVersesForRange` over the checked-in ZEC
  samples: **37 of 225 ULT verses and 42 of 225 UST (16–19%)** come back with a different
  tree. Three causes, all ours: `normalizeUsfmFormatting` rewrites blank lines and
  re-parsing absorbs them into the verse's trailing text node (`".”\n"` → `".”\n\n"`, and
  the same on `nextChar`); `recomputeTargetOccurrences` renumbers word occurrences on the
  second pass for verses with nested `\zaln` (a word going `1/4` → `1/5`); and text-node
  tree shape shifts (a newline-only node appears before a trailing `\p`/`\q`; two adjacent
  text nodes merge, `", "` + `"‘"` → `", ‘"`). Round trips are **convergent, not
  oscillating** — a verse differs once and then stabilizes (verified over 5 passes).
  **Any feature that compares stored content against a render — or against master, which is
  a render we published — must normalize for this or it will act on phantom changes.** The
  verse merge nearly shipped rewriting ~17% of edited verses nightly and deleting their
  `text`-lane sign-offs on that basis. Its workaround is comparison-level only
  (`sortKeysDeep` / `collapseWhitespaceForCompare` / `dropOccurrenceForWordNodes` in
  `verseMerge.ts`) and is safe by construction: dropping a field from the compared form can
  only make two sides look MORE equal, so it can only ever reduce writes, never manufacture
  one — the bytes written stay verbatim. **That is a mask, not a fix**; the underlying
  instability is still there, is probably implicated in the recurring export churn, and
  those masks must not be removed until a round-trip-stability test passes.

- **A two-way compare cannot tell you who moved, and guessing is how the nightly sync
  lost data for months.** D1-vs-master alone is symmetric: a difference proves *something*
  changed, never *which side*. The old sync resolved that ambiguity by assuming D1 was the
  newer side (skip any verse with `updated_by` set), so every out-of-band correction made
  directly on Door43 master was skipped on the way in and then reverted on the way out by
  the export rendering stale D1 over it. The 2026-08-11 1CH incident is the measured case:
  192 verses reverted, 185 of them with `updated_by` set, 174 with their last app edit
  *older* than the master content they destroyed. **The fix is an ancestor, not a
  preference.** The content is recoverable for free from `edit_log` — every `kind='verse'`
  payload is a FULL snapshot (`verseHistory.ts`'s `normalizeContent` absorbs the two writer
  shapes) — but **the cutoff that bounds it is the part that is easy to get catastrophically
  wrong.** `export_snapshots.committed_at` is NOT it, and reaching for it is the trap: that
  is when we pushed to a `-be-` BRANCH, and merging is done by an external DCS Actions job
  with no `merged_at` recorded anywhere in this codebase. Unmerged `-be-` branches are
  routine (JER ULT blocked since 2026-07-31; dangling refs need a manual PAT). Use a branch
  push as "published" and a translator's edit that master never received looks like "we
  didn't move, master did" — so the merge reverts the translator to master's older text,
  silently, in the exact situation the fix targets (an out-of-band master edit is *what
  makes* the branch unmergeable). The only trustworthy signal is a **live, freshly-measured
  byte comparison against master**, which `commitToDcs` already performs: it GETs master and
  returns `branchTouched: false` only when our render is byte-identical to it. That stamps
  `book_resource_syncs.master_confirmed_at` (migration 0045), and *that* is the cutoff.
  Note `changed: false` alone is NOT sufficient — it also fires when our render matches the
  unmerged `-be-` branch, which proves nothing about master. Two further load-bearing
  properties: `edit_log` is swept at 180 days (`index.ts` ~329), and a book+resource never
  confirmed on master has no ancestor at all — so "no ancestor → keep D1" must stay a
  first-class outcome, never an error path and never read as "nothing changed".
  Note also that `computeEditedFieldMerge` (PR #422) is **not** a three-way merge despite
  being cited as one — it compares only D1 and master, and adopts on ancestor-free
  predicates (a field no human can own, or a whitespace-only difference).
  See `verseMerge.ts`, `verse_merge_conflicts` (migration 0044).
- **To count what bible-editor pushed to Door43, match `bible-editor: {BOOK} {resource} →
  master (#PR)`.** The merge bot squashes our `-be-` PRs, so the message on `master` is
  NOT the branch commit's `bible-editor export: …` text and does NOT contain `-be-`.
  Searching for either of those returns zero hits and reads as "we never pushed that
  book" — a false negative I published before being corrected: the true count was 125
  pushes to 25 already-published books over ~300 commits per repo. Note the arrow is
  U+2192, and Windows consoles need `sys.stdout.reconfigure(encoding="utf-8")` or the
  script dies mid-scan. Same class as the measurement-harness lesson: when a scan
  reports zero, verify the pattern against one known-true example (e.g. en_tn commit
  `58ea381e`) before believing it.

- **`isReadOnly()` in `web/src/sync/api.ts` suppresses the SAVE, not the INPUT.** It
  short-circuits the outbox and drafts, but nothing it does sets `contentEditable=false`
  or disables a button — so a "read-only" surface can still be typed into, look like it
  worked, and silently discard the work. The **viewer role has this same latent gap
  today.** Any new read-only mode must ALSO thread a flag into the props that actually
  disable editing (the chapter-lock plumbing in `docs/ai-pipeline-handoff.md` is the
  pattern). Two corollaries found while building book locks: drag-and-drop surfaces (the
  aligner) are invisible to a `contenteditable` audit, so check them separately; and a
  blanket write-block in `request()` also kills writes the server deliberately still
  allows — it made comments vanish and made unlocking impossible from the UI. Split
  read-only into named reasons rather than one global boolean.
  A third corollary (#1045): a lock that lands on work already typed or dragged must
  also take Save off every unsaved-changes gate and auto-save path. Saving then
  commits locally and the refused PATCH is dropped, so the work is lost.

- **While an MUI Popover/Menu is open, Playwright `getByRole` cannot see the rest of the app.**
  The Popover is a Modal and sets `aria-hidden` on its siblings, so a toolbar check made with the
  menu open times out. Use a CSS locator (`[aria-label="..."]`) for those. The Scripture mode
  buttons are found by aria-label too (e.g. "parallel-column doc view of the current chapter"),
  not by their visible text.

- **A Playwright test can land a pipeline (chapter) lock live without waiting minutes.**
  The tab only re-reads pipeline jobs on a 120 s poll or a refocus throttled to 60 s
  (`pipelineStore.ts`). Call `page.clock.install()` before the page loads, then
  `page.clock.fastForward(61_000)` and dispatch `visibilitychange` (s17's
  `refreshPipelineJobs`). A spec that saves to the seeded ZEC fixture must restore the
  verse in `finally`. If it times out, the restore dies with the test and the seed
  drifts, which breaks later runs. Re-run `import-ZEC.sql` to reset it.

- **"Where is the user?" has no single source in this app — and both available sources
  are blind in a different direction.** `activeVerse` is Shell-LOCAL state
  (`useState(initialVerse)`), so clicking a verse does not necessarily rewrite the URL
  hash: measured live, the app sat on verse 4 while the hash still read `#/ZEC/1/2`.
  Meanwhile `App` renders `<Shell key={loc.book}>`, so a BOOK change destroys the whole
  subtree and any ref inside it still holds the old book when its teardown runs. So
  in-tree state is authoritative for verse/chapter and useless for book; the hash is
  authoritative for book and can lag on verse. Any feature that fires on "the user
  navigated away" must take each dimension from the source that can actually see it —
  reading verse from the hash reintroduces the bug it was meant to fix (PR #411).
  Related: a component memoized with a custom comparator (`areNotePropsEqual`) will
  swallow the render an effect needs unless the new prop is added to the comparator.

- **An absent measurement is not a clean measurement — and it must never overwrite
  evidence.** Third instance of this class (after the alert-wording fix and the reimport
  watermark certifying skipped chapters). `alignment_attention` is a replace-all snapshot,
  so any code path that writes it on a night nothing was compared DELETES real prior
  findings and leaves the indicator silently empty. Two doors had to be closed, not one:
  `master_unreadable` yields an EMPTY offender list, and `unparseable_render` /
  `empty_render` yield a NON-empty list holding only the synthetic `ref: "*"` sentinel —
  so a plain `length === 0` guard is insufficient. Rule for any future evidence table:
  the write path must prove it measured something per-verse before it is allowed to
  replace what is already stored, and "clean" must arrive by its own explicit path
  (here `detail === "ok"` → `clearAlignmentAttention`), never inferred from emptiness.

- **A guard that CAN detect something is not automatically entitled to block on it.**
  Benjamin's ruling (2026-08-04) on the alignment-shrink backstop: "an unaligned word or
  two here or there is no reason not to sync to Door43 ... don't hold somebody's work back
  cause he didn't drag 'and' to the right spot." Detection and embargo are now separate
  decisions (`classifyAlignmentLossSeverity` in `export.ts`): translator-scale loss ships
  with a `warning` banner, and only bug-shaped loss — a flattened verse, a gutted verse,
  systemic scale, a broken render, an unverifiable master — still withholds the book. When
  adding any future export gate, ask who is harmed by the block, not just whether the
  condition is detectable.

- **…but that policy has a measurable BOUNDARY: does DCS itself hard-reject the condition?**
  Applying it to the three remaining export gates (2026-08-04) found that none of them
  should be split, for one reason: shipping past them would not publish the book anyway.
  The test to run before relaxing any gate is "if we ship this, does it MERGE?"
  - `validate_usfm_files.py` (Checks 7/8, the USFM HOLD gate) has **no severity tier at
    all** — its `ValidationError` has no `severity` field, so every issue counts toward the
    exit code. That is the opposite of `validate_tn/tq/twl_files.py`, whose blank-field
    checks are `severity="warning"` (the reason that gate was rightly deleted). Same for
    the Occurrence checks behind `hardRejectGuard.ts`: no `severity` kwarg → default
    `"error"`. `merge-be-pr.yaml` merges only on `workflow_run.conclusion == 'success'`,
    so a hard error means the `-be-` PR goes red and never merges.
  - So for those gates, blocking withholds **nothing that shipping would have delivered**;
    it only adds a banner naming the row/line. Alignment loss was different precisely
    because DCS has *no* alignment check anywhere (verified: zero hits for `zaln`,
    `occurrence`, `\w` across all 8 checks), so shipping it really did publish the work.
  - The TSV shrink guard already had this split done right (`attributeTsvShrink`:
    `unexplained === 0` ships, plus the `allowShrink` override). Every remaining block is
    data loss, an unreadable master, or our own render disagreeing with itself. Leave it.
  - Validation is **per-book** (`--book` from the `-be-` branch name), so one bad book
    cannot block another's PR. The whole-repo behaviour noted elsewhere applies to the
    push-to-master workflow, which gates nothing.
  - **One exception (#1403): the keep-master guard.** A tn/tq/twl row we did not change
    since a push that provably reached master, but Door43 changed substantively, ships as
    master's row; more than 20 such rows (or one Door43 also moved to another verse)
    refuses the push (`master_moved_guard:*`). Two traps it had to avoid. (1) The base
    must be a push that reached master (`master_confirmed_at === pushed_read_at`, or its
    PR's squash merge in `dcs_commits`). The last push advances whether or not its PR
    merged, and an unmerged render is our own unshipped work. (2) The base must be what
    **D1** rendered, not the bytes pushed. After a keep, the pushed render holds master's
    row, so comparing D1 to it reads as "we changed it" and the next export reverts it.
    D1's render is stored beside the pushed one (`<r2Key>.d1-render`, R2 metadata ties
    it to the pushed sha).
    The marker's id lists say which rows are off the branch only until a later commit
    of the same instance replaces it: `droppedids` are the drops of the push named by
    `pushedsha`, `committedids` the drops of the instance's last commit. Every commit
    must rewrite them (one that wrote no marker shipped D1's whole render, so it clears
    both). A retry trusts `droppedids` only when `pushedsha` is the recorded push, and
    otherwise `committedids` on the same base push (#1452, #1455, #1463).
    ULT/UST verses follow the same rule since #1412 (`planKeepMasterVerses`). A verse is
    swapped by splicing master's own bytes from its `\v` to the next `\v`/`\c`, not by
    re-rendering through usfm-js: a re-render rewrites the 16-19% of verses that do not
    round-trip. Keep the splice verbatim, trailing whitespace included: usfm-js stores
    the whitespace after a `\ts*` on the node (`content: " "`), so trimming it changes the
    verse. Replaying the real 1CH 2026-08-11 push: 195 verses kept, 4 not placeable, so
    that push would now be refused instead of reverting them.

- **A ported validator's FIDELITY is the gate's whole justification — diff it against the
  real source, don't eyeball it.** `usfmValidate.ts` had drifted from DCS in six places,
  five of which made it *under*-block (it accepted `\p “And he said\v 5`, `\b\v 5`, and had
  no `\ts\*`/`\b` own-line or `\b`-after-`\ts\*` rules at all): DCS's `_VERSE_PREFIX_RE` is
  `$`-anchored and has no `b` branch, where ours used a word boundary and allowed `b`. The
  sixth made it *over*-block: DCS's Check 8 skips the header (everything before the first
  blank line) and ours did not — and Check 7 lives in a different DCS function with **no**
  header skip, so the two checks must be gated differently in our single loop. Note the
  blank line after `\mt1` is load-bearing: without one, DCS's Check 8 never activates at
  all, so a test fixture lacking it passes vacuously. Measured impact of the fix: 0 issues
  across 34 real `en_ult`/`en_ust` master files, verified by injecting each violation into a
  real file to prove the rules actually fire.

- **DCS's blank-required-field checks are WARNINGS, not errors — measure the validator
  before gating on it.** All five (`validate_tn_files.py` "Note column cannot be blank",
  `validate_tq_files.py` Question/Response, `validate_twl_files.py` OrigWords/TWLink) are
  raised at `severity="warning"`. All three validators share an `ErrorCollector` whose
  `has_failures()` says "Only hard errors decide the exit code. Warnings are advisory …
  must not stop a book from merging", `emit_results` returns `1 if failed else 0`, and
  `merge-be-pr.yaml` merges on `workflow_run.conclusion == 'success'`. So a blank row
  PUBLISHES: en_tn master carried 19 blank-Note rows (2CH 5, ECC 8, JER 6) with green push
  validation. The `blank_field_guard` export HOLD gate was built on the opposite assumption,
  asserted in five comments and never measured, and it withheld all of JER/ECC/2CH from
  Door43 indefinitely. Removed 2026-08-03. **The validators are not in this repo — fetch
  them from `https://git.door43.org/unfoldingWord/en_<res>/raw/branch/master/.gitea/workflows/`
  and read the severity before building anything that assumes DCS will reject content.**
  Corollary: nothing downstream catches a blank field, so the in-app lint and the save-path
  guards (`rows.ts` 422 `blank_note`, `NoteCard.flushPending`) are the only protection.

- **`Occurrence` is the column DCS actually hard-rejects — and it must be judged on the
  RENDERED TSV, never on the D1 rows.** In the same validator files, the Occurrence checks carry
  no `severity` kwarg, so they default to `"error"`: twl rejects a blank Occurrence
  unconditionally, tn only when Quote is non-blank, tq not at all. `api/src/hardRejectGuard.ts`
  holds the export for these. It reads the rendered bytes because `origLangOccurrence`
  (`export.ts`) coerces null/0 → 1 whenever the Quote contains Hebrew/Greek: 10,708 prod tn rows
  look offending in D1 but only **one** renders offending. Gating on rows would hold nearly every
  tn book — the same over-broad mistake as the blank-field gate, in the other direction.
  Live offenders as of 2026-08-03: `tn JER 37:5` `bfyt` (English quote, Occurrence NULL — holds
  JER TN; fix is one field in the editor) and `twl DAN 3:5` `xf8f` (OrigWords "fall down",
  Occurrence NULL — DAN TWL has been silently failing DCS validation). Root cause is a create
  path: `Shell.tsx` "add word" posts no `occurrence` and `CreateTwl` has no default.

- **A green typecheck can mean "checked nothing".** If `node_modules` is damaged, an
  unresolvable entry in tsconfig `types` (here `vite/client`) makes `tsc` emit one TS2688
  and silently skip the entire program — it reports success while checking zero files.
  Before trusting any "typecheck clean" claim on a checkout whose deps are questionable,
  **plant a deliberate canary error** (`export const canary: number = "nope";`) and confirm
  the checker reports it. Doing this on 2026-07-20 exposed a real bug that the broken check
  had hidden. Workaround when a `types` entry can't resolve: a temp tsconfig that
  `extends` the real one with `"types": []`, then ignore the resulting `import.meta.env`
  errors as artifacts. The same "prove the tool runs before trusting its silence" rule
  applies to any linter/test filter.

- **Fresh worktree:** run `scripts/worktree-init.ps1` to junction `node_modules` from main —
  never reflexively `npm install` on a branch (it leaks deps into main). Only `npm install` in MAIN.
- **Don't kill shared dev servers.** Multiple worktrees share Chrome MCP + dev ports (5173/5174/8787).
  Pick a free port or ask; never `taskkill` a port owner. `5173` is svchost-reserved on this box — relocate vite.
- **Migrations collide across parallel worktrees.** Check `wrangler d1 migrations list --remote` after any
  schema PR; a collided migration number left prod unmigrated → list-route 500s once already.
- **PR already merged?** Before pushing, run `gh pr view --json state,mergedAt`. If merged, rebase onto main,
  branch fresh, open a new PR — do not push to the merged branch. This happens regularly.
- **Hebrew compares must go through `nfc()`** (`web/src/lib/hebrew.ts`) — UHB stores combining marks in legacy
  order; milestones come out NFC. Skipping this silently breaks alignment matching.
- **`usfm-js` parks leading punctuation/markers on the node's `text`** — markers can carry text; opening
  quotes after a marker live on the marker node, not as a sibling.
- **The shared verse renderer (`segmentByParagraphs` in `highlight.ts`) silently drops the text of character
  markers it does not know** (`\add`, `\bd`, `\sc`), and `usfm-js` parses an unnumbered `\li` as a character
  marker that nests every following line as `children`. ULT/UST don't use these; T4T does, so `lib/t4t.ts`
  normalizes T4T before rendering. Any new USFM source: diff rendered text against `plain_text` over the whole
  corpus before shipping (T4T: 29 of 31,831 verses lost words before the fix). DCS also gzips raw files and
  then sends no Content-Length, so a length check needs `dcsFileSize`.
- **A real `\d` (Psalm superscription) node from `usfm-js@3.5.0` never carries a `type` field, and — measured
  directly against the repo's pinned version, not assumed — when `\zaln-s`/`\w` alignment markup follows `\d`
  on the same or next line, `usfm-js` does NOT nest that markup as `\d`'s `children`: `\d` parses to a bare
  `{tag:"d", nextChar}` marker chip, and the zaln milestones become ordinary top-level SIBLINGS after it in the
  same `verseObjects` array (only a `\d` with no other markup — plain-text title only — gets `{tag:"d", text}`).
  Fixed in #746/#747: `isPsalmTitleWrapper` and `collectAlignerSourceWords`'s `\d` branch in `alignment.ts` now
  match on `tag==="d"` alone (dropping a `type==="section"` requirement neither shape ever satisfies). Left
  unresolved: the pre-existing `type:"section", tag:"d", children:[<zaln>, …]` wrapper shape modeled throughout
  `alignment.ts`/`highlight.ts` (`isAcrosticHeading`-style helpers, Case 29/30 in `alignment.test.mjs`) does not
  match either real shape just described — worth an explicit re-verification against actual DCS-fetched Psalm
  content (door43/D1 access this session didn't have) before trusting that any `\d` alignment/highlight code
  path is exercised by real content rather than only by its own synthetic test fixtures.
- **Export USFM puts punctuation outside `\w` (`\w earth\w*.`) on purpose** — correct uW form, not churn; don't "fix" it.

- **Chapter-front `\p` can pile up +1 per nightly export (EZK 8/11, 2026-07).** bp-assistant's out-of-band
  direct-to-master push is only the *trigger*; the per-night pump is the DCS-side merge of the never-rebased
  `-be-` export branch (frozen merge-base drift — same class as the `-be-` no-rebase issue). Every BE transform
  (`extractVersesForRange`/`buildUsfm`/`normalizeUsfmFormatting`/`applyVerseRows`) is idempotent on real bytes,
  so BE never *creates* the extra `\p` — but it also never *collapsed* it (`dropDoubledLeadingMarkers` excludes
  verse-0 by design), so it carried the growth forward. Fix: a front-run collapse of consecutive bare `\p` → one,
  in `normalizeUsfmFormatting` (export) **and** `extractVersesForRange`/verse-0 (import, so D1 self-heals). It only
  ever *removes* a duplicate `\p` — never invents one, never touches poetry or a chapter that opens without `\p`.
  Our export normalizer is a line-*formatter*, not a semantic validator: only DCS-side CI caught the stack — hence
  the separate task to adopt DCS's USFM validation into our write path.

- **A watermark must not certify data it didn't apply — and the check must sit where the laundering can't
  reach it.** The nightly reimport skips chapters held by a pipeline lock, then stamped
  `book_resource_syncs` for the whole `(book, resource)` anyway; the export's freshness gate trusts that
  stamp, so EZK 40 UST (stale in D1 since 2026-06-10) nearly reverted a whole new chapter bp-assistant had
  pushed to master. Three traps found while fixing it, each worth remembering as a *class*: (1) `skipped_locked`
  is **overloaded** — apply-phase chapter skips *and* prune-phase row skips — so gating on it is far too broad;
  gate on purpose-built counters. (2) The prune runs in a **later Workflow step** than the chunks, so it re-reads
  lock state — a job starting between them was invisible to a chunk-only gate. (3) A fail-safe that treats an
  absent field as "withhold" is defeated if an aggregation step upstream coerces absent → `0`: the check then sees
  a *present* zero. Put the taint in the aggregation, not just the predicate. Also: `checkMasterFreshness` returns
  `no_watermark` as **ok**, so "withhold the stamp" is a no-op for a book that never had a row — withholding must
  write something that cannot match a real SHA. (PRs #394/#395)
- **A guard's alert wording is not cosmetic — a wrong cause sends the operator at the wrong fix.** The alignment
  backstop reported EZK 40 as `lost alignment on "steps"` when D1 and master held entirely *different revisions*
  of the verse; those words were coincidental surface matches, and the alert told a human to re-align a word when
  the real fix was the sync. Same shape in the TSV shrink guard, which asserted "truncated fetch, not a real
  deletion" unconditionally and recommended a re-sync that would have **resurrected 62 deliberately deleted**
  1CH TQ questions. Rule: an alert may only state a cause the code actually measured; when it can't tell, say so
  and name the detail. Use `analyzeAlignmentDelta`'s `wordSequenceUnchanged` to separate genuine collateral
  de-alignment from a revision mismatch — **for wording only.** Never let it narrow the refusal *decision*:
  that exemption is exactly what let the 1CH 4:21 collateral loss ship (see the warning comment in
  `alignmentDelta.ts`).
- **The downstream fork is not a source of unmerged fixes for us — check their own sync doc before
  re-triaging from scratch.** (Repo moved 2026-09: `deferredreward/bible-editor-multilingual` is now
  [`unfoldingWord-box3/bptranslate`](https://github.com/unfoldingWord-box3/bptranslate) — same history,
  old URL still redirects. Older references below predate the move.)
  It forked at `7f83a398` (2026-07-13) and has
  since rearchitected into a multi-tenant product (workspaces, per-org config, an `aquifer`/articles import
  pipeline, an AI-provider BYO-key system, a "flows" UI) with no equivalent surface here. Their own
  `docs/upstream-sync-2026-08-21.md` (in their repo, not ours) records that they actively triage *our* commits
  into *their* fork — 298 of our commits reviewed, ~40 ported, the rest deferred or "ruled not applicable
  (fork verified)" because the subsystem doesn't exist on their side (book locks, comments/mentions,
  alignment_attention, occurrenceRule, etc.). That list is the mirror image of what would be relevant in the
  other direction: on 2026-08-24 every candidate backend fix sampled from their commits since the fork point
  (shrink-guard master-404 bootstrap, force-wipe safety-gate widening, cross-source tn/tq id remap, DCS-fetch
  error surfacing) was either already superseded by more mature protections already in our `shrinkGuard.ts`/
  `exportWorkflow.ts`/`bookReimport.ts`, or tied to a feature (multi-source import, admin force-reimport,
  per-org routing) that doesn't exist in this codebase. Their 3 commits since their own sync
  (`655e9f6`/`556919e`/`b631959`, 2026-08-22) are all fixes to their own "flows"/admin-desk React components
  that have no counterpart here. **Next time this routine runs:** read their `docs/upstream-sync-*.md` first
  (it names the merge-base and what they've already absorbed from us), then diff commits after their latest
  sync doc's date rather than re-walking the full history back to `7f83a398`.
- **A verse version floor computed as `MAX(new_version)` over `edit_log` is blind to imported-then-bridged
  verses.** Bridge `'delete'` audit rows (written by the bridge route in `api/src/verses.ts` for the absorbed
  verse) carry `new_version = NULL` and the deleted version only in `prev_version`, and the bootstrap import
  writes no `edit_log` rows for verses at all — so a "next version must exceed history" floor sees nothing for
  such a verse and re-mints version 1, letting a stale `If-Match: 1` pass CAS against the recreated row.
  `verseVersionFloorSql` in `api/src/verseBridge.ts` therefore uses `MAX(COALESCE(new_version, prev_version))`;
  any future version floor must do the same. Found by review of the #727 guards, fixed in the #728 commit.
- **Downstream-sync pass, 2026-09-07** (see the 2026-08-24/2026-08-28 entry above for the routine itself).
  The downstream fork's own newest triage doc was still `docs/upstream-sync-2026-08-28.md`
  (no newer one as of this run) — their 30 own commits since that doc's sync commit (`6251e9a`..`1cbc6f3`) were
  almost all their multi-tenant-only "flows"/workspaces/admin-review-state feature work (no counterpart here,
  ruled not-applicable), except a real, shared bug: **our tree-walkers never treated `\qs` (Selah) as a
  descendable wrapper, and one `\d` (Psalm superscription) gate was still the pre-#398 `type:"section"` shape
  that real usfm-js output never matches.** Both are silent content-loss-on-save bugs (render/matcher drops the
  node; `extractEditableText`/`extractPlainText` in usfm.ts already kept it) — directly the same defect as the
  escalated `en_ust master PSA 24:6` Selah malformation above. Fixed in `highlight.ts` (`nodeIsPsalmTitle`,
  `segmentByParagraphs`'s render branch, `collectSourceWords`/`collectSubtreeWords`), `alignment.ts`
  (`collectAlignerSourceWords`), `sourceOccurrences.ts` (`sourceTextTotals`), and replaced a third, under-featured
  duplicate `extractPlainText` in `tnQuickRequest.ts` with the shared `usfm.ts` one. Also fixed: the editable
  `\b`/`\ts\*` chip render was one trailing space short of `extractEditableText`'s baseline (phantom-PATCH
  risk); the "Notes" count badge in `ResourceColumn.tsx` counted trashed tn rows while the book-wide total in
  `TopBar.tsx` (server book-summary query) didn't, so they disagreed by exactly the trashed count on any chapter
  holding one; the scripture/resources column divider (`Shell.tsx` `splitRatio`) was never persisted to
  localStorage, unlike the aligner's own strips (#738). Regression tests added to `highlight.test.mjs` and
  `sourceOccurrences.test.mjs`. **Deferred, not done this pass** (real bugs, lower urgency / bigger surface):
  `HebrewLine.tsx`'s read-only walk still doesn't descend `\d`/`\qs` at all (renders neither); three more
  hand-rolled source-word-position walks in `UhbStrip.tsx`/`AlignmentPanel.tsx`/`Shell.tsx` (`countSourceWords`)
  have the same `\qs`-blind gap as `collectAlignerSourceWords` did; `tnQuickRequest.ts`'s `buildTnQuickRequest`
  never joins a bridged TN note's full covered-verse range into the AI prompt context (downstream's `#411`/`#406`
  fix a bug in logic we don't have at all — the feature itself is the gap). **Next time:** check whether a newer
  `docs/upstream-sync-*.md` exists downstream before re-diffing from `6251e9a`.
- **The downstream-sync routine now runs unattended from a Linux box, and its prompt lives in this repo** at
  [`.claude/routines/downstream-sync.md`](.claude/routines/downstream-sync.md). It is deliberately in-repo
  rather than on that machine: the prompt names test commands, `STATE.md` conventions and file layout, so it
  goes stale *with the codebase* — keeping it here means a PR that renames a test script can fix the routine in
  the same commit, and the routine picks the change up on its next `git fetch`. The machinery around it (wrapper
  script, systemd timer, secrets) is personal infrastructure and stays on that box, out of this repo. If you
  change how the test suites are invoked, how `STATE.md` is structured, or where the downstream fork lives,
  update that prompt too — nothing else will tell the routine.
- **Door43's raw-file endpoint silently ignores a SHORT commit sha.** `GET /api/v1/repos/{o}/{r}/raw/{path}?ref=<10-char sha>`
  returns the default branch's file with HTTP 200 instead of an error, so every "historical" version you fetch is
  just master. Measured 2026-09-27 on `en_ult` `24-JER.usfm`: ten short-sha fetches all hashed to master's blob,
  while the same commits by FULL sha gave ten different blobs. Always pass the full 40-char sha (the
  `commits?path=` listing returns it), and confirm a fetch with `git hash-object` against the `contents?ref=`
  `sha` field before reasoning from it.
- **A staged file and the cutoff it is judged against must come from the same instant, and "the cutoff moved
  during staging" has two causes that need opposite answers.** `planAndStageBookResources` fetches master's TSV,
  then walks lineage, then reads the prune cutoff. The walk's own #658 stamp is a legitimate advance and must be
  kept (#866 F2), while a concurrent export's confirm in the same window covers rows the file never saw and
  made the prune delete them (#1048). The two are told apart by provenance, not by value: the walk reports its
  stamp through `LineageStats.lineageConfirmed`, and `pairStagedTsvCutoff` pairs the file with the fetch-time read
  plus that stamp, so an outside advance is dropped but the run's own stamp never is (dropping both would reopen
  the F2 resurrection). The invariant is that the paired value never certifies more than the fetch-time read plus
  this run's own confirmed render. It is not "never newer than the post-walk read": an outside confirm with a
  null edit id can push `master_confirmed_at` past the run's `pushed_read_at`, so the stamp's SQL edit-id gate
  leaves the row's edit id at the fetch-time value while the paired edit id is the own stamp's. Corollary for tests: a DB-side advance injected during staging now reads as an outside
  writer, so a test of the legitimate path has to drive the real #658 stamp. The own stamp is only legitimate
  for a merge the staged file can contain (#1058): the walk reads master's current tip, not `masterSha`, so
  `accountOwnPublishDecline` withholds the stamp unless our merge sits at or after `masterSha`'s position in the
  newest-first walk (a missing or unknown `masterSha` withholds too). Next night's file head is past the merge, so
  the stamp lands then. The admin "Pull from Door43" path (`runReimport`) pins ULT/UST the same way (#1063), because
  it re-reads the verse cutoff after the walk. Its TSV fetch stays unpinned on purpose: a `ref`-pinned TSV fetch
  comes back completeness-verified, which widens the prune's covered chapters, and that path's TSV cutoff is the
  pre-walk read anyway.
- **With a human commit in the walk, the #658 stamp needs every commit around our merge proven by parent links (#1349).**
  Until #1349 any human commit in the walk withheld it, so a maintainer committing after our export merged froze the
  watermark on the export before, and the next sync's 3-way merge reverted his fix (2CH twl `av3p`) or dropped a
  newer app edit (EZK tn `x7oy`). `judgeLineageStampAncestry` (ownPublish.ts) has two rules. No human commit in the
  walk: the walk alone decides, as before, with no Door43 reads (a cut that made bot pushes prove descent hit the
  read cap on #658's own production shape). A human commit: a sha is proven only when its parent list is complete
  and well formed and every parent is proven, seeded by our merge alone; every commit above our merge must be
  proven, every human commit below it withholds, and every bot/own commit below it must be on our merge's parent
  chain. Five review rounds found holes in the earlier mixed evidence, so keep it to this one kind: a commit's
  history LISTING reaching our merge proves our merge is AN ancestor, not that its other parents are clean (a
  single-parent commit over an unwalked merge with a side line); `listMasterCommitsSince` without `files:true`
  drops a malformed parent entry from `allParentShas`, so the judge reads parents only when the parser's
  `parentsCheck` says "complete"; a malformed or empty list from any source withholds. Parents come from
  the walk, then the ledger's `repoParents` (every repo commit in its window, other files included), then one
  `git/commits/<sha>` lookup each, capped at 20. Cost on the live path is the repo commits between the previous
  export and ours (2CH twl 11-12: 11 other-book exports, 12 reads in all; EZK tn night 1: 9, 15 in all), so a busy repo or a
  long-frozen watermark withholds there and only the ledger path stamps it. Door43 has no push time, so "dated
  before the render read" proves nothing for a commit below our merge, and the night after a stamp holds that
  stamp's later human commits below tonight's merge: tonight waits for byte-for-byte convergence (still open on
  #1353: `pushed_read_at` is the D1 read time, so a push time "before the read" would not prove a commit reached
  the render; a sound rule needs a fact recorded at export time). Side-branch human commits (EZK ust `c20a06c5`,
  JER tn `a45b1705`, both forked from our merge's direct parent, measured) stamp since #1353 (Benjamin's decision
  A): a human commit in the walk whose free, complete parents are only our single-parent merge's parent or other
  such commits is provably not one our render overwrote, and must be joined by a merge proven to build on ours.
  Accepted risk: a merge resolving a conflict in favour of the stale branch wins without a flag.
- **The dual aligner's reading line decides whether to resync from its dirty state, not from focus.** Until #1067
  the unfocused resync compared the box against text `onInput` keeps equal to the box, so any verse change replaced
  a dirty line that had merely lost focus (clicked into the alignment panel), marked it clean and released its pin.
  Two specs (s18 "cancelled unalign confirm" step 3, s19 pin-release step 3) asserted that overwrite as a way an
  edit "goes away". A dirty line now keeps its text and its pin on any server change, so Save is a 409 and a merge
  prompt; the only resync that cleans a dirty line is a verse that moved onto the line's own text. Keeping the edit
  is only safe while the slot points at the same ROW: a bridge or split by another editor remaps it, and the save
  then keys on the new row and lands with a 200 (measured: v7-only text replaced the whole 6-7 row). So the line is
  keyed by row start + `verse_end` and remounts, dropping the edit, when the row changes.
- **A speculative write that must be undone needs its "before" state on the row, not in memory.** #1132 kept the
  pre-upsert `verse_merge_conflicts` row in memory, which a crashed Workflow attempt, a retry, or an overlapping
  run cannot see, so each of those either deleted an earlier night's pending alert or kept a pointer to an
  overwrite that never landed (#1137). Since migration 0076 the speculative upsert stores `prior_json` /
  `prior_run` on the row. Whether the overwrite landed is decided inside the CAS batch itself: a settle statement
  directly after each write's changes()-gated edit_log row. Do not infer "landed" from edit_log by version: a
  source-attribute reconcile or AI reseed logs `dcs_reimport` at the same version (#1137 review A2). Rules that
  follow: a landed write and a non-adoption flag settle the row (prior_run NULL); an unsettled row is always an
  unlanded speculation, so a later run inherits its capture; step 7b and a run's start undo only their own run's
  rows plus any run's capture older than an hour (`STALE_SPECULATION_SECONDS`), never a younger foreign one.
- **A ledger-gated relaxation is inert on any repo whose `dcs_repo_polls.gap_since_sha` is set, however old the
  gap.** `readLedgerMasterLineage` refuses (`ledger_coverage_incomplete`) on any gap, even one below
  `coverage_since`. Measured read-only 2026-10-16: `en_tn` (gap since 2026-09-11) and `en_ust` (since 2026-09-01)
  both carry one, so #1159's export_revert relaxation (a reimport-adopted bot push counts as bot lineage only
  under a clean ledger) fails closed for every TN book until the backfill clears the en_tn gap. Check the poll
  row before expecting a ledger-gated change to quiet anything in prod. The read also needs the poll tip to equal the
  live head, and the poller runs at most every 30 minutes, so a commit to the repo shortly before an export step
  (any book) answers `ledger_tip_stale` and keeps the warning that night too.
- **A `dcs_commits` row proves nothing about its ancestors.** Backfill inserts land before its frontier write, a
  clean forward poll records no frontier for a merge's older second parent, and a bootstrap walk is time-bounded,
  so "this sha is in the ledger" cannot end a gap walk (#1200). What can: `parent_shas_json` (migration 0078), the
  full parent list Door43 returned. The backfill expands a frontier entry through rows that carry it and fetches
  any row that does not (every row from before 0078). The retention sweep skips a repo while it has an open gap,
  or it would delete that trail hourly (backfilled history is old on both clocks). A time cutoff (stop below `coverage_since`) was rejected:
  committer dates are not monotone along parent edges, so nothing in the code bounds it.
- **Local `wrangler dev` can start real AI runs.** The main checkout's `api/.dev.vars` carries `BT_API_TOKEN`, so a
  local `/api/pipelines/start` dispatches to the real bot unless `PIPELINE_API_BASE` points somewhere dead. Live-test
  pipeline UI with `wrangler dev ... --var PIPELINE_API_BASE:http://127.0.0.1:9`; a start then fails with 502
  `upstream_unreachable` (measured 2026-11-04).
- **Find/replace refuses a verse with a header label whose stored plain text is stale (#1339).** The server and
  script extractors (`api/src/importParsers.ts`, `scripts/import-book.mjs`) kept a plain-text `\sp` label's text
  in `plain_text` while the editor's (`web/src/lib/usfm.ts`) skipped it; fixed here, and
  `api/src/plainTextParity.test.mjs` pins the two copies together. Prod had no `\sp` verse as of 2026-11-12, and
  all ~400 header-label verses matched. `findReplaceVerse` now refuses such a verse visibly ("saved search text is
  out of date"): guessing where the match sits failed review twice, and counting occurrences edited the wrong word.
- **A `\sp` label written as words is stored nested in its label node (#1350).** Door43 en_ust SNG writes 37 of
  its 41 labels as `\sp \w The|…\w* …`; usfm-js parses that as an empty `sp` node plus body words. The import
  (`nestWordLabels`, last step of `extractVersesForRange`, mirrored in `web/src/lib/usfm.ts` and called by the
  import scripts) moves the words into the node as `children` with `endTag: ""`, which usfm-js renders back byte
  for byte. Every skip keyed on `isHeaderLabelNode` then covers it, but any walker that descends `children`
  generically still sees the label words. So `smartEditVerse` / `smartReplaceVerse` take each word label out of
  the verse for the edit, anchored to the Nth top-level line marker after it (or the verse end), and put it back
  before the same Nth marker. An edit is refused (`labelRefused` + `labelRefusedReason`: toast, nothing queued;
  find/replace counts it) when it changes the number of line markers in a labelled verse, or when a label's
  marker no longer sits between the same body words (compared case- and punctuation-blind): a count check alone
  let "remove the `\q2` before a label, add one after it" put the label mid-speech, and the engine's own
  marker moves would put a word of the speech before its label (`“home He` -> `He` at a bare marker still
  does; the recase moves were fixed in #1360 and #1361). Showing the engine the label instead failed
  twice: as plain-text `{tag:"sp", text}` the whole-verse punctuation relayout blanked it (any punctuation edit in
  the verse) and the marker tiers moved the `\q1` after a verse-final label in front of it (`\q1 \sp …` opens the
  next verse inside the label); as `content` (like `\s1`) reconcile moved labels freely. A plain-text `\sp` label
  followed by a line marker is held aside the same way (#1354; shown to the engine it was blanked, or dropped by an
  edit across it), and any edit that would drop or change a `\sp` label's text is refused (`label-lost`). Door43
  and the export count `x-occurrence` over the whole verse, label words included, so an edit to a word a label
  also holds renumbers the label's copy (intended, pinned). One SNG 1:4 label holds `\zaln` milestones (label words
  aligned on Door43); they ride along untouched. A header-band edit of a word label (`editHeaderBand`) runs the
  edit engine on the label's own words, so unchanged words keep their `\w` attributes and alignment. The label run
  crosses footnotes and character markers (the whole `\sp` line is the label), and a verse PATCH nests a flat label
  sent by an old queued op or a history restore.
- **Speaker-label follow-ups (#1366).** The label run crosses only an explicit list of note and character markers
  (`LABEL_INLINE_TAGS`, in both `web/src/lib/usfm.ts` and `api/src/importParsers.ts`; `plainTextParity.test.mjs`
  checks them tag by tag): `\va`, `\vp`, `\ca`, `\fig` are closed markers too but stay out. usfm-js tags a nested
  marker with its plus (`\+nd` -> `"+nd"`) and types `\qs`, `\qac`, `\qt` "quote"; both shapes count. usfm-js parks the space
  or line break after `\f*` on the footnote's `nextChar`, which plain/editable text skip, so the words on either side
  fuse (`The\f…\f*⏎woman` read "Thewoman" and a band edit saved one word "Thelady"); `headerLabelText` reads
  `nextChar` and `editWordLabel` splits it into a text node for the edit. The same fusing exists in the verse
  body (`\w Body\w*\f…\f*⏎\w more\w*` -> "Bodymore.", 22 of 12,566 verses in nine sampled en_ult/en_ust books);
  fixed in #1372: `noteHasTrailingSpace` (web `usfm.ts`, mirrored in `importParsers.ts`) makes plain text, editable
  text and the editable render read it as a space, and the engine splits it into a text node at entry
  (`withNoteSeparators`). Rows stored before #1372 keep the fused plain_text until re-saved or re-imported (a
  pristine row is rewritten by the nightly reimport once its book's master moves). A label's notes show read-only in the band
  (`SectionHeader.notes`). In find/replace only, when the first word after a label's line break was replaced and
  new words would sit before the label, the replace is refused (`speechStartRefused`, label-moved) unless the new
  words are one for one with the old on each side. Moving the break was tried and dropped in review: no rule tells
  "added to the narrator's line" (`home again. She`) from "added to the speech" (`home. Yes, she`). A typed edit
  shows the break, so its placement holds. An insertion at the break with nothing replaced (`home. And he`) still
  saves where the engine puts it, before the label (pinned). A held verse pin
  (`advanceHeldVerseBase`) does not move onto a landed row when its base held a flat label: the server nested it,
  so the box's text no longer matches and the label words would be saved into the body.
- **The Playwright suite re-imports ZEC on every run** (`tests/concurrency/global-setup.ts`), so a row you change in
  local D1 for a live test is overwritten before the test starts. Run a one-off spec with a config that spreads
  `playwright.config.ts` and sets `globalSetup: undefined` (measured 2026-11-12).
- **Preserve blocks the AI note writer only, and "a person moved master" is proven per FILE, not per verse (#1347).**
  Benjamin's decision A (2026-11-13). A preserve-only tn row merges like any human-edited row when the lineage is a
  complete walk with a human commit, `counts.ai === 0`, and every human-counted commit POSITIVELY a person's
  (`humanUnsure === 0`: the classifier's `human` is a catch-all that includes bot/ai@ addresses with no pipeline
  shape and reverts of our own exports) (`preservedRowMasterAuthor`); it is skipped as before when
  the per-verse lineage says no human touched it; anything else keeps D1 and flags `merge_no_base`. Per-verse refs
  cannot prove "human": `refsTouchedInTsv` has no row-id filter (a person fixing note X and the AI rewriting preserved
  note Y at one verse look alike), and refs are mapped only for up to 3 human commits, so a real cleanup pass leaves
  them unmapped. Two inversions to keep straight: `masterMayHoldHumanEditForVerse` answers "true" on doubt, which is
  protective for an ordinary row and exactly wrong for a preserved one; and `buildTsvEditedWriteStmt` drops
  `preserve = 0` only for writes decided under this gate, because a preserve toggle does not bump `version`.
- **Inside a bridged ULT/UST verse, tCore counts `x-occurrence` per SOURCE verse and names it in `x-ref`
  ("9:12"); milestones without `x-ref` are the older whole-bridge convention (#1401).** Both exist on Door43
  (2CH 9:10-12 has `x-ref` on all 65 milestones; 2CH 3:11-12 and 32:13-14 have none). The aligner learns where
  each source verse starts only from `concatSourceRange` (side table in `web/src/lib/bridgeSource.ts`, keyed by
  the joined array): a joined source built any other way, or a copy of that array, silently gets whole-bridge
  behaviour, so x-ref'd milestones resolve against the wrong copy of a repeated word. Any identity key on a
  source word (`content|occurrence`) must include `ref`, or the same 1/1 in two bridged verses collapses.
  A bridged row joined against ONE of its verses (highlights, word gloss, TN Quick, picker verse blocks) has no
  side table, so it must be told which verse that is (`sourceRef`, #1414); without it, x-ref'd milestones from
  the other verses join too. Comparing two copies of these modules (a main snapshot vs the branch) needs each
  copy's own `concatSourceRange`: the side table is per module instance. English → source lookups on a bridged
  row (`findSourceForTargetText`, `resolveSpanToSource`) need `sourceRef` too (#1426): another verse's English
  stays in place as a word that cannot match, so runs never join across it and the suggest route's
  `glOccurrence`, counted over the whole row, still lines up. A TN note whose ref spans several verses may quote
  any of them, so it is not scoped. The suggest route reads a bridged ULT row only under its start verse, so
  the client moves each suggestion to its x-ref verse (`regroupTwlSuggestionsByXref`, #1432) with the same run
  picker the resolver uses. Since #1436 the route numbers `glOccurrence` as the Nth run of the span's words in
  the verse, folded like the client's `spanWords` (`api/src/twlGlOccurrence.ts`), so `Solomon's` and
  `Yahweh of Armies` no longer hide a `Solomon`/`Yahweh` from the count. It reads `plain_text`, not `\w` tokens:
  a `\w` with punctuation inside (`twenty-fourth`, `Jerusalem’s` as one token) still counts differently.
  Canonical TWL order takes the same `sourceRef` (#1437). D1 stores a bridge once under its start verse, so the
  server's TWL ordering takes the ULT row covering verse v (`verse <= v AND COALESCE(verse_end, verse) >= v`),
  not an exact `verse` match: `orderTwlRows` and the order-unlock route do since #1442, so a bridge's later
  verses (with or without x-ref) order like the client's. Prod D1 had no bridged ULT rows (84 bridged UST) on
  2026-11-19.
- **The TSV revert report's quiet path reads the reimport's edit_log payload shape (#1419).** When
  `book_resource_syncs` says origin `reimport` with `source_sha` equal to the master commit the export diffs
  against, a tn/tq/twl row is labelled probably ours if D1's row at `synced_at`, read from edit_log, equals
  master's row (`partitionTsvRevertEntriesByImport`). For tq/twl that is the latest write alone, which must be a
  full `ParsedTsvRow` payload (`refRaw` plus every content field) inside the edit_log retention window (the sweep
  keeps the `create`, deletes later updates). For tn, never swept, it is the current life's history added up
  (`foldPreImportTnRow`, #1608), because 3-way adoptions log only `merge.writeFields`. That fold needs every
  entry to say what it wrote: an unknown key in a partial payload, an unknown action, a NULL book, a version gap or a review flag is no
  evidence, so a new tn writer or payload key must be added to its lists or its rows go loud.
  `revertImportPayloadShape.test.mjs` drives the real parser and `applyTsvRows` to pin the payload shape: a
  reimport writer that stops logging `refRaw` or a content field silently
  sends every row back to the loud export_revert alert. This is a "has master moved
  since the import" question, so `source_sha` is the right bound here, unlike the "since the ancestor" walks
  above. ULT/UST follow since #1439 (`revertImportVerses.ts`), with three differences. (1) A verse is matched
  exactly against master's file run through `extractVersesForRange`, never against `verseTextByRef(master)`: the
  import stores the extract, which differs from master's raw parse on up to 11% of verses of the sample files
  (ZEC; OBA 0%: quotes and dashes moved out of `\w`, a leading `\q1`), and no comparison mask recovers those; a
  looser lens here only moves verses toward quiet. (2) The adoption's `canonizeAlignmentSource` output is NOT
  accepted: canonize can fold a Door43 person's x-lemma / x-content fix back to D1's stale UHB bytes, so a verse it
  changed stays loud (with Door43's own UHB it changes 0 of 21 OBA and 31-32 of 211 ZEC sample verses). (3) A
  `verse_merge_conflicts` row keeps the verse loud when it is unresolved OR was recorded (`last_recorded_at`) or
  resolved (`resolved_at`) since the earlier of the last confirmed push and a day before `synced_at` (an earlier
  import's flag can stay open across a push and a later import, then be resolved by the save): any app save of a verse
  resolves its row in the same batch (`verses.ts`), so the very save that re-types text an `adopt_conflict`
  overwrote would otherwise have cleared the evidence by export time. No column names the run that wrote a row.
  In practice only pristine writes and creates go quiet. A source-attribute
  reconcile logs a `dcs_reimport` 'update' with the adoption's payload keys, so only the content tells it apart
  (`revertImportVersePayloadShape.test.mjs` pins all of this).

## Stop conditions / goals

- No standing automated loop is wired to this file yet. When one is, record its goal here, e.g.:
  - `/goal "npm run typecheck && npm run build clean"` — met on `<commit>` at `<time>`.
