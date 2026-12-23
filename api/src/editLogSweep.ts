// The hourly edit_log retention sweep's DELETE, extracted from index.ts's
// scheduled() so the literal SQL is unit-testable against real SQLite
// (editLogSweep.test.mjs) — the same "export the exact query" pattern
// verseMergeEditorAlerts.ts's buildEditorLookupQuery uses, and for the same
// reason: a hand-duplicated copy in a test could drift from what production
// runs while still passing its own tests.
//
// WHY THE SWEEP MUST EXEMPT ANYTHING (issue #537). The Door43→D1 three-way
// verse merge reconstructs its ancestor from edit_log: the newest
// kind='verse' 'create'/'update' row at or before the book+resource's
// master-confirmed boundary (bookReimport.ts's base_payload sub-select —
// `id <= master_confirmed_edit_id`, falling back to
// `created_at < master_confirmed_at` during migration 0050's warm-up). A
// plain age-based DELETE eventually removes the last row predating a book's
// watermark, and once that happens the verse is PERMANENTLY unadjudicable:
// every future Door43-side edit to it reads as "no ancestor → keep D1" and
// is written over by the next export, forever. Unlike a NULL watermark
// (#450, healed organically by own-publish recognition), nothing heals this
// — time makes it strictly worse.
//
// As of the 2026-08-19 prod measurement the sweep has never deleted a row
// (edit_log spanned 93 days against the 180-day retention), so this is a
// shield installed before the hazard goes live, not a repair.
//
// Branch (6) is the tq/twl half, added by #653 — same hazard, different
// table: a TSV row whose create is its only recoverable ancestor loses that
// ancestor to age and becomes permanently unadjudicable.
//
// WHAT IS NEVER SWEPT (issue #1057). Every kind='tn' row, at any age. edit_log
// is the only record of which person made each translation-note change (the
// Door43 copy credits every change to one shared account), and the
// study of where AI-written notes go wrong needs that history. Measured
// 2026-10-16: tn was 43% of edit_log's rows but 14% of its payload bytes
// (67 MB of a 1.21 GB database), so keeping it costs little. The outer
// `kind <> 'tn'` is a negative test on purpose: a kind added later keeps the
// 180-day limit unless someone decides otherwise.
//
// WHAT IS EXEMPT — per verse (row_key = BOOK/chapter/verse/RESOURCE), at
// most seven rows outlive the retention window:
//   1. The row today's merge picks as the ancestor: the newest
//      'create'/'update'/'bridge'/'split' at/before the same boundary the
//      merge itself cuts on (id boundary when stamped, timestamp watermark
//      otherwise). 'bridge'/'split' joined this list with issue #727 (PR
//      #731), when bookReimport.ts's base_payload sub-select started reading
//      them as content-bearing ancestor candidates.
//   2. The newest pre-watermark 'baseline' row, by created_at.
//      pipelineImport.ts writes these holding the pre-AI content with
//      created_at deliberately BACK-DATED to that content's own timestamp —
//      which makes them the rows MOST at risk from an age-based sweep (a
//      baseline can be "older than 180 days" the moment it is inserted) —
//      and the #537 corpus inventory found them to be the recoverable
//      ancestor for 186 of the 190 then-unadjudicable verses (recovery plan:
//      docs/sync-attribution-handoff.md, #548). Sheltering them costs at
//      most one row per verse and keeps that plan viable. Bounded by
//      created_at, never id: a back-dated row's id is not chronological
//      with its content.
//   3. issue #573 gap 1a — the GLOBAL newest 'create'/'update' row per verse,
//      with no boundary at all. bookReimport.ts's `latest_source` sub-select
//      reads exactly this row (no time filter). Without this exemption, once
//      every post-boundary create/update ages out, `latest_source` silently
//      falls back to (1)'s ancestor — which can be AI-authored — and a
//      verse a translator genuinely last touched can reclassify as
//      AI-reseedable.
//   4. issue #573 gap 1b — the newest POST-boundary row per verse with
//      `source IS NULL AND action <> 'baseline'`. bookReimport.ts's
//      `human_edit_after_export` probe is an EXISTS over exactly this set;
//      once every such row ages out (only reachable if a book/resource's
//      export boundary itself has stalled past 180 days — e.g. a locked or
//      published book that never re-exports) the EXISTS silently flips from
//      true to false, and a later reimport can read an undo-redo verse as
//      unedited-since-export and adopt master over it.
//   5. issue #573 gap 2 — the newest pre-watermark row per verse per action,
//      for each of #548's other candidate merge-ancestor action classes
//      (`restore`, `restore_master_verse`, `normalize-source-occurrences`,
//      `normalize-align-order`, `heal-replacement-chars`,
//      `heal-export-align-loss`, `remove-doubled-q1` — 543 rows corpus-wide
//      as of 2026-08-20). Only `restore_master_verse` is read by the merge
//      (issue #1472, bookReimport.ts `restore_master_version`): on a locked
//      book, when it is a verse's newest content-or-repair row at/below the
//      boundary and D1 is still at its new_version, the base becomes the
//      confirmed render or D1's content (its payload carries none). The
//      others are not wired in yet — #548's payload-shape review of them is
//      still open — but exempting them from an irreversible DELETE now is cheap (at most
//      one row per verse per action present) and preserves the option;
//      deleting first and reviewing later would not.
//   7. issue #727/#728 (PR #731 review) — the GLOBAL newest 'bridge'/'split'
//      row per verse, no boundary. The reimport now reads this row in four
//      places: bookReimport.ts's `latest_source` (ownership — a human
//      bridging an AI-drafted verse takes it over), `structural_edit_id` /
//      `structural_edit_at` (verseStructure.ts's planner classifies a
//      bridge as LOCAL iff the newest structural row on its start key is
//      above the export boundary), the `start_before` ancestor fallback for
//      a bootstrap-imported start verse, and base_payload via (1). Without
//      this branch the reviewer's reproduction holds: an AI 'update' then a
//      human 'bridge', both exported and aged out — (1)/(3) keep the AI row,
//      (4) keeps nothing (the bridge is under the boundary), the bridge is
//      deleted, `latest_source` reads `ai_pipeline`, and the human-owned
//      bridge enters the wholesale AI-reseed path. The stalled-boundary
//      variant misclassifies instead: a local bridge followed by a local
//      content edit loses its 'bridge' row (the 'update' is (4)'s newest
//      human row), the planner reads the structure as exported, and master's
//      un-bridged shape is adopted over the translator's bridge.
//   8. issue #727 — the GLOBAL newest 'delete' row per verse, no boundary AND
//      no watermark join. Two readers: (a) verseBridge.ts's
//      verseVersionFloorSql takes MAX(COALESCE(new_version, prev_version))
//      over ALL of a key's rows so a recreated verse is minted strictly above
//      any version a stale `If-Match` could hold; a bootstrap-imported verse
//      absorbed by a bridge has a delete-only history (the import writes no
//      audit rows), so sweeping that one row collapses the floor to 0 and the
//      reimport's floor-0 INSERT re-mints version 1 — the exact hole #727
//      closed. (b) bookReimport.ts's master_moved_under_local_bridge check
//      reads the newest 'delete' payload (`{content, absorbed_into}`) as the
//      absorbed verse's ancestor. Both the bridge route's human delete
//      (source NULL) and step 7s's reimport delete (source 'dcs_reimport')
//      have this shape. No watermark join because (a) is a CAS-safety
//      invariant that does not depend on the book ever having exported, and
//      a delete row's prev_version is by construction >= every new_version
//      of the life it closed, so this one row carries the whole floor.
//
// Everything else older than the cutoff is deleted exactly as before —
// post-watermark rows, books/resources with no watermark at all, and every
// kind other than verse and tn (tq, twl, verse_lane, verse_status), apart
// from branch (6)'s tq/twl creates and branch (9)'s pending tq/twl entries on
// a locked book (issue #1457: the locked-book mirror keeps a row only while
// such an entry exists, so a lock & push left unmerged past 180 days would
// otherwise let the mirror overwrite the edit it never shipped). (The TSV merge also folds edit_log for
// its ancestors, but it is built to degrade gracefully when tq/twl patches
// age out — see tsvMerge.test.mjs's "create aged out" cases — so their
// updates are deliberately not exempted here.)
//
// SQL shape notes:
//   - The exempt set is nine uncorrelated `NOT IN` subqueries, one per
//     branch, deliberately NOT one `NOT IN` over a `UNION ALL` of them: D1
//     caps compound-SELECT terms at 5 (measured 2026-09-23 — a 6-term
//     UNION ALL fails with "too many terms in compound SELECT"), so the
//     8-term UNION ALL form was rejected on every hourly tick in prod
//     (#918). node:sqlite allows 500, which is why editLogSweep.test.mjs
//     never saw it; editLogSweepD1Limits.test.mjs guards the text instead.
//     `x NOT IN (A ∪ B)` equals `x NOT IN A AND x NOT IN B` because every
//     list is NULL-free (see below). Each subquery is still computed once
//     per sweep into an ephemeral index, never re-evaluated per candidate
//     row (a correlated NOT EXISTS over the whole table per row is the
//     shape to avoid on D1).
//   - Cost (issue #928): every branch reads edit_log `INDEXED BY
//     edit_log_kind_action_created` (kind, action, created_at — migration
//     0073), so it seeks to the aged rows of its own actions instead of
//     walking the whole kind='verse' slice. Unhinted, the planner (node:sqlite
//     and local workerd D1 alike) picks edit_log_row (kind, row_key) because
//     it orders rows for GROUP BY row_key, and then the fixed cost is one
//     walk of every verse row per branch: 17.5 s on local workerd against a
//     synthetic 1.5M-row table at the 2026-12-01 cutoff, 3.9 s with the hint.
//     The price is a TEMP B-TREE sort for each GROUP BY / window, over the
//     aged rows only. Branch (4) has no action equality, so it still walks
//     the index's whole verse slice, but it tests action and created_at from
//     the index entry and fetches the table row only for aged candidates
//     (~0.2 s of ~2.7 s total in node:sqlite). INDEXED BY fails
//     with "no such index" if the index is missing, so migration 0073 must
//     be applied before this code runs (`npm run deploy` migrates first);
//     editLogSweepPlan.test.mjs pins the plan and proves the hint changes no
//     result.
//   - The `brs.book IN (<row_key's book>, upper(<row_key's book>))` term in
//     each verse join (issue #1017) is there for speed: it lets SQLite look
//     book_resource_syncs up by its primary key. With the LIKE alone it scanned
//     all 185 rows for every aged verse row, and the hourly sweep read 4.2M
//     rows on prod to delete nothing (2.2 s, against 0.6 s with the lookup).
//     The LIKE still decides the match, so the term can only drop one. LIKE
//     ignores case and IN does not, which is why the prefix is tried both as
//     written (what the merge compares, so every row it can read stays
//     protected) and upper-cased (so a lower-case row_key stays protected by
//     its upper-case book). The one pairing it drops is a book_resource_syncs
//     code holding a lower-case letter against a row_key spelled differently;
//     the merge would not pair those either, and prod has none (2026-12-23).
//     A row_key with no '/' has an empty prefix, and the LIKE never matched it.
//   - The outer candidate walk (issue #1057) reads migration 0077's partial
//     index edit_log_sweep_candidates (created_at) WHERE kind <> 'tn', so it
//     never visits the ever-growing set of aged tn rows. Through
//     edit_log_recent it would fetch each aged tn row's table row every hour
//     just to skip it (0.7 s vs 3.3 s per run on a synthetic 1.5M-row table).
//     SQLite uses a partial index only when the query's WHERE implies the
//     index's, so the outer `kind <> 'tn'` must keep that exact form. No
//     INDEXED BY here: the planner picks it unprompted, and without the
//     migration the sweep falls back to edit_log_recent rather than failing.
//   - The candidate-scoped filter (`el.created_at < ?1`) can exempt a row
//     that is not the GLOBAL newest-under-boundary (when the true newest is
//     still younger than the cutoff) — a harmless overkeep: the row the
//     merge picks survives either way (young rows are never candidates), and
//     the overkept row is reclaimed by a later sweep once a newer
//     pre-boundary row ages past the cutoff. Exempt survivors themselves
//     remain candidates forever (at most seven rows per verse: ancestor,
//     baseline, global-newest-source, newest-post-boundary-human-edit,
//     newest-structural-edit, newest-delete, and one per #548
//     candidate-ancestor action class actually present), so the steady-state
//     exempt set is bounded by corpus size, not by time.
//   - The join recovers (book, resource) from row_key by pattern
//     (`BOOK/%/RESOURCE`) — anchored both ends, and book codes / resource
//     names carry no LIKE metacharacters — plus the merge's own book
//     predicate (`book = ?1 OR book IS NULL`): a row whose book column
//     contradicts its row_key is one the merge would skip, so the shield
//     must not exempt it in place of the row the merge would read. NULL-book
//     legacy rows (pre-0017) are accepted by both, deliberately. brs is
//     restricted to the two verse resources; tn/tq/twl watermark rows can
//     never match a verse row_key anyway.
//   - The NOT IN list is NULL-free (no NULL-poisoning of the outer
//     predicate): MAX(el.id) over a group is never NULL, and the baseline
//     branch selects a concrete el.id.
//   - Branches (2) and (5) break created_at ties on id (ROW_NUMBER() ...
//     ORDER BY created_at DESC, id DESC), matching bookReimport.ts's
//     base_payload order (`created_at DESC, id DESC`) — see issue #603. A
//     bare column beside MAX(created_at) picks from *a* row holding the
//     max, arbitrary on a tie; edit_log.created_at is whole seconds
//     (unixepoch()), so same-second writes of the same (row_key[, action])
//     are representable and did tie in practice (repair scripts emit one
//     row per verse from a single per-run timestamp constant, but two
//     scripts can race the same second).

export const EDIT_LOG_RETENTION_SECONDS = 180 * 86400;

import { MIRROR_NON_CONTENT_ACTIONS } from "./lockedMirror.ts";

// ?1 — the retention cutoff as unix seconds; rows strictly older are
// deletion candidates. Bound once by the caller (index.ts computes
// now - EDIT_LOG_RETENTION_SECONDS) so the outer DELETE and every exempt
// subquery are guaranteed to cut at the same instant.
// ?2 — publishedGuard.ts's PUBLISHED_BOOKS as a JSON array (branch (9)'s
// default-locked books). The caller binds it rather than this file importing
// it: publishedGuard.ts imports export.ts, which imports this file, so a
// top-level read of PUBLISHED_BOOKS here would throw whenever publishedGuard.ts
// is loaded first. Left unbound it is NULL, which shields only explicitly
// locked books.
export const EDIT_LOG_SWEEP_SQL = `
  DELETE FROM edit_log
   WHERE created_at < ?1
     -- issue #1057: tn history is kept forever (see "WHAT IS NEVER SWEPT").
     AND kind <> 'tn'
     AND id NOT IN (
         -- (1) today's merge ancestor: newest surviving
         -- 'create'/'update'/'bridge'/'split' at or before the precise id
         -- boundary, or before the timestamp watermark while
         -- master_confirmed_edit_id is still warming up — the exact action
         -- list and cut bookReimport.ts's base_payload sub-select makes
         -- (issue #727 added 'bridge'/'split' there).
         SELECT MAX(el.id) AS keep_id
           FROM edit_log el INDEXED BY edit_log_kind_action_created
           JOIN book_resource_syncs brs
             ON brs.book IN (substr(el.row_key, 1, instr(el.row_key, '/') - 1),
                            upper(substr(el.row_key, 1, instr(el.row_key, '/') - 1)))
            AND el.row_key LIKE brs.book || '/%/' || upper(brs.resource)
            AND (el.book = brs.book OR el.book IS NULL)
            AND brs.resource IN ('ult', 'ust')
          WHERE el.kind = 'verse'
            AND el.action IN ('create', 'update', 'bridge', 'split')
            AND el.created_at < ?1
            AND ((brs.master_confirmed_edit_id IS NOT NULL
                    AND el.id <= brs.master_confirmed_edit_id)
              OR (brs.master_confirmed_edit_id IS NULL
                    AND brs.master_confirmed_at IS NOT NULL
                    AND el.created_at < brs.master_confirmed_at))
          GROUP BY el.row_key
     )
     AND id NOT IN (
         -- (2) the newest pre-watermark 'baseline' payload, by content time
         -- (created_at is back-dated on these; id order only breaks ties
         -- within the same content second — see issue #603).
         SELECT keep_id FROM (
           SELECT el.id AS keep_id,
                  ROW_NUMBER() OVER (
                    PARTITION BY el.row_key
                    ORDER BY el.created_at DESC, el.id DESC
                  ) AS rn
             FROM edit_log el INDEXED BY edit_log_kind_action_created
             JOIN book_resource_syncs brs
               ON brs.book IN (substr(el.row_key, 1, instr(el.row_key, '/') - 1),
                              upper(substr(el.row_key, 1, instr(el.row_key, '/') - 1)))
              AND el.row_key LIKE brs.book || '/%/' || upper(brs.resource)
              AND (el.book = brs.book OR el.book IS NULL)
              AND brs.resource IN ('ult', 'ust')
            WHERE el.kind = 'verse'
              AND el.action = 'baseline'
              AND el.created_at < ?1
              AND brs.master_confirmed_at IS NOT NULL
              AND el.created_at < brs.master_confirmed_at
         )
         WHERE rn = 1
     )
     AND id NOT IN (
         -- (3) issue #573 gap 1a: the GLOBAL newest 'create'/'update' row per
         -- verse, no boundary — protects bookReimport.ts's latest_source,
         -- which reads this row unconditionally. Still requires a watermark
         -- to exist (same as (1)/(2)): a book/resource that has never
         -- exported gets no shield at all, matching the rest of this file.
         SELECT MAX(el.id) AS keep_id
           FROM edit_log el INDEXED BY edit_log_kind_action_created
           JOIN book_resource_syncs brs
             ON brs.book IN (substr(el.row_key, 1, instr(el.row_key, '/') - 1),
                            upper(substr(el.row_key, 1, instr(el.row_key, '/') - 1)))
            AND el.row_key LIKE brs.book || '/%/' || upper(brs.resource)
            AND (el.book = brs.book OR el.book IS NULL)
            AND brs.resource IN ('ult', 'ust')
          WHERE el.kind = 'verse'
            AND el.action IN ('create', 'update')
            AND el.created_at < ?1
            AND (brs.master_confirmed_edit_id IS NOT NULL OR brs.master_confirmed_at IS NOT NULL)
          GROUP BY el.row_key
     )
     AND id NOT IN (
         -- (4) issue #573 gap 1b: the newest POST-boundary row per verse with
         -- source IS NULL and action <> 'baseline' — protects
         -- bookReimport.ts's human_edit_after_export EXISTS probe. Mirrors
         -- (1)'s boundary but inverted (id >, not id <=).
         SELECT MAX(el.id) AS keep_id
           FROM edit_log el INDEXED BY edit_log_kind_action_created
           JOIN book_resource_syncs brs
             ON brs.book IN (substr(el.row_key, 1, instr(el.row_key, '/') - 1),
                            upper(substr(el.row_key, 1, instr(el.row_key, '/') - 1)))
            AND el.row_key LIKE brs.book || '/%/' || upper(brs.resource)
            AND (el.book = brs.book OR el.book IS NULL)
            AND brs.resource IN ('ult', 'ust')
          WHERE el.kind = 'verse'
            AND el.source IS NULL
            AND el.action <> 'baseline'
            AND el.created_at < ?1
            AND ((brs.master_confirmed_edit_id IS NOT NULL
                    AND el.id > brs.master_confirmed_edit_id)
              OR (brs.master_confirmed_edit_id IS NULL
                    AND brs.master_confirmed_at IS NOT NULL
                    AND el.created_at >= brs.master_confirmed_at))
          GROUP BY el.row_key
     )
     AND id NOT IN (
         -- (5) issue #573 gap 2: the newest pre-watermark row per verse per
         -- action, for #548's other not-yet-wired candidate-ancestor action
         -- classes. Same shape as (2), partitioned by (row_key, action)
         -- instead of row_key alone so each present action class gets its
         -- own kept row rather than competing with the others.
         SELECT keep_id FROM (
           SELECT el.id AS keep_id,
                  ROW_NUMBER() OVER (
                    PARTITION BY el.row_key, el.action
                    ORDER BY el.created_at DESC, el.id DESC
                  ) AS rn
             FROM edit_log el INDEXED BY edit_log_kind_action_created
             JOIN book_resource_syncs brs
               ON brs.book IN (substr(el.row_key, 1, instr(el.row_key, '/') - 1),
                              upper(substr(el.row_key, 1, instr(el.row_key, '/') - 1)))
              AND el.row_key LIKE brs.book || '/%/' || upper(brs.resource)
              AND (el.book = brs.book OR el.book IS NULL)
              AND brs.resource IN ('ult', 'ust')
            WHERE el.kind = 'verse'
              AND el.action IN ('restore', 'restore_master_verse',
                'normalize-source-occurrences', 'normalize-align-order',
                'heal-replacement-chars', 'heal-export-align-loss',
                'remove-doubled-q1')
              AND el.created_at < ?1
              AND brs.master_confirmed_at IS NOT NULL
              AND el.created_at < brs.master_confirmed_at
         )
         WHERE rn = 1
     )
     AND id NOT IN (
         -- (6) issue #653: the newest book-known 'create' per LIVE tq/twl
         -- row. (tn was here too until #1057; the outer kind <> 'tn' now
         -- keeps every tn row, so reading tn here would only cost work.)
         -- bookReimport.ts's reconstructTsvBases now falls back to exactly
         -- this row when a row's bounded history is empty — which is the state
         -- of every row created after its book's export boundary froze. Those
         -- are the rows the fallback exists for, and their create is the ONLY
         -- ancestor they have: once it ages out, the row is permanently
         -- unadjudicable again and the recovery silently expires.
         --
         -- Unlike (1)-(5) this needs no watermark join: a TSV row_key is the
         -- row id (not BOOK/ch/verse/RESOURCE), the fold keys on (kind, book,
         -- row_key), and the fallback reads book-known entries only — a
         -- book-NULL row cannot be proven to belong to this row (ids are unique
         -- per (book, id) only) and is skipped by the fold, so sheltering one
         -- would cost a row and buy nothing. Restricted to rows still LIVE in
         -- their table, so a deleted row's history still ages out normally.
         SELECT MAX(el.id) AS keep_id
           FROM edit_log el INDEXED BY edit_log_kind_action_created
          WHERE el.kind IN ('tq', 'twl')
            AND el.action = 'create'
            AND el.book IS NOT NULL
            AND el.created_at < ?1
            AND (
              (el.kind = 'tq' AND EXISTS (
                 SELECT 1 FROM tq_rows r WHERE r.id = el.row_key AND r.book = el.book AND r.deleted_at IS NULL))
              OR (el.kind = 'twl' AND EXISTS (
                 SELECT 1 FROM twl_rows r WHERE r.id = el.row_key AND r.book = el.book AND r.deleted_at IS NULL))
            )
          GROUP BY el.kind, el.book, el.row_key
     )
     AND id NOT IN (
         -- (7) issue #727/#728: the GLOBAL newest 'bridge'/'split' row per
         -- verse, no boundary — the row bookReimport.ts reads as
         -- structural_edit_id/structural_edit_at (structure planner), as the
         -- newest content row for latest_source together with (3), and as the
         -- start_before ancestor fallback. Same watermark join as (3): the
         -- planner has no boundary to classify against without one.
         SELECT MAX(el.id) AS keep_id
           FROM edit_log el INDEXED BY edit_log_kind_action_created
           JOIN book_resource_syncs brs
             ON brs.book IN (substr(el.row_key, 1, instr(el.row_key, '/') - 1),
                            upper(substr(el.row_key, 1, instr(el.row_key, '/') - 1)))
            AND el.row_key LIKE brs.book || '/%/' || upper(brs.resource)
            AND (el.book = brs.book OR el.book IS NULL)
            AND brs.resource IN ('ult', 'ust')
          WHERE el.kind = 'verse'
            AND el.action IN ('bridge', 'split')
            AND el.created_at < ?1
            AND (brs.master_confirmed_edit_id IS NOT NULL OR brs.master_confirmed_at IS NOT NULL)
          GROUP BY el.row_key
     )
     AND id NOT IN (
         -- (8) issue #727: the GLOBAL newest 'delete' row per verse — the
         -- version floor verseVersionFloorSql folds (prev_version of the
         -- absorbed verse; new_version is NULL on these rows) and the absorbed
         -- verse's ancestor for master_moved_under_local_bridge. Deliberately
         -- NO watermark join: the floor is a CAS-safety invariant on every
         -- recreation path, exported book or not, and the row_key alone
         -- identifies the verse. Bounded at one row per verse key ever
         -- deleted.
         SELECT MAX(el.id) AS keep_id
           FROM edit_log el INDEXED BY edit_log_kind_action_created
          WHERE el.kind = 'verse'
            AND el.action = 'delete'
            AND el.created_at < ?1
          GROUP BY el.row_key
     )
     AND id NOT IN (
         -- (9) issue #1457: the newest PENDING entry per tq/twl row of a
         -- LOCKED book. bookReimport.ts's mirrorLockedTsv keeps D1's row over
         -- Door43's while edit_log holds an entry for it past the
         -- book+resource's confirmed-push boundary that the sync did not write
         -- and whose action changes the export; this is the same test, so the
         -- two agree. Locked is effectiveBookLock's rule: book_locks.locked = 1,
         -- or no book_locks row and the book in PUBLISHED_BOOKS (?2); an
         -- explicit locked = 0 row wins. No boundary (master_confirmed_at
         -- NULL) means the mirror skips the book, so nothing is kept for it.
         -- The mirror reads DISTINCT row_key, so one entry per row carries
         -- the signal.
         SELECT MAX(el.id) AS keep_id
           FROM edit_log el INDEXED BY edit_log_kind_action_created
           JOIN book_resource_syncs brs
             ON brs.book = el.book AND brs.resource = el.kind
           LEFT JOIN book_locks bl ON bl.book = el.book
          WHERE el.kind IN ('tq', 'twl')
            AND el.created_at < ?1
            AND (el.source IS NULL OR el.source <> 'dcs_reimport')
            AND el.action NOT IN (${MIRROR_NON_CONTENT_ACTIONS.map((a) => `'${a}'`).join(", ")})
            AND brs.master_confirmed_at IS NOT NULL
            AND ((brs.master_confirmed_edit_id IS NOT NULL
                    AND el.id > brs.master_confirmed_edit_id)
              OR (brs.master_confirmed_edit_id IS NULL
                    AND el.created_at >= brs.master_confirmed_at))
            AND (bl.locked = 1
              OR (bl.book IS NULL AND el.book IN (SELECT value FROM json_each(?2))))
          GROUP BY el.kind, el.book, el.row_key
     )`;

// ---------------------------------------------------------------------------
// Issue #573 part 1 (kept per #611, recovered from the closed PR #594): alarm
// on a stalling master-confirmed boundary.
//
// This is a SEPARATE concern from everything above. The WHAT IS EXEMPT
// shields (items 1-8) are what actually keep a stalled boundary's rows
// recoverable — that is the reason this file exists, and they cover both of
// the merge inputs a stall could otherwise starve (latest_source,
// human_edit_after_export) plus the pending-ancestor action classes. Being
// shielded is not the same as being healthy, though: a `master_confirmed_at`
// that stops advancing means a book+resource's export is STUCK — a lock, a
// jammed `-be-` branch, a published/frozen book — and nothing shielded here
// tells anyone that is happening. Concrete precedent that stalls persist for
// months without anyone noticing: STATE.md's JER ULT export blocked since
// 2026-07-31, and docs/triggered-export-merge.md's NUM ult/ust unmerged since
// June 6. This alarm exists to close that visibility gap. It shields no rows
// and changes no merge behavior; it only warns a human that the boundary has
// stopped moving, while there is still runway before EDIT_LOG_SWEEP_SQL's
// retention window would start to bite.

import type { Env } from "./index";
import { planSystemAlertWrites, type ExistingAlertState } from "./verseMergeEditorAlerts.ts";

// How much runway to alarm with, ahead of the point a stalled boundary's
// own age would put it at risk from EDIT_LOG_SWEEP_SQL (i.e. before ANY row
// created right at the boundary would already be old enough to sweep). Two
// weeks is enough time for someone to notice the alert, diagnose why a
// book+resource's export stopped advancing master_confirmed_at (a lock, a
// stuck `-be-` branch, a published/frozen book), and fix it — while staying
// well clear of 0 days' notice.
export const EDIT_LOG_SWEEP_ALARM_MARGIN_SECONDS = 14 * 86400;

// The admin target for this alarm — same fixed username every other
// non-per-user system alert in this codebase uses (verseMergeConflicts.ts's
// ALERT_USERNAME, bookReimport.ts's OWN_PUBLISH_ALERT_USERNAME). A local
// copy rather than an import for the same reason those two give: each file
// that needs it is owned by a potentially-concurrent change, so importing
// across them just to save one string invites an unrelated merge conflict.
const ALARM_ALERT_USERNAME = "deferredreward";

// Every alert this alarm writes shares this source prefix (see
// raiseEditLogSweepBoundaryAlerts for why the whole prefix, not just one
// exact source, is cleared each run).
const ALARM_SOURCE_PREFIX = "edit_log_sweep_boundary_stale";

function alarmSource(book: string, resource: string): string {
  return `${ALARM_SOURCE_PREFIX}:${book}:${resource}`;
}

// The exact SQL text for finding at-risk boundaries, exported (not just used
// inline below) so editLogSweep.test.mjs can run this literal query against
// real SQLite — same "export the exact query" reasoning EDIT_LOG_SWEEP_SQL
// itself documents at the top of this file.
//
// ?1 — the alarm threshold as unix seconds: a book+resource alarms once its
// master_confirmed_at is older than this. Bound once by the caller as
// `now - (EDIT_LOG_RETENTION_SECONDS - EDIT_LOG_SWEEP_ALARM_MARGIN_SECONDS)`
// — i.e. EDIT_LOG_SWEEP_ALARM_MARGIN_SECONDS of runway before the boundary's
// own age would reach EDIT_LOG_RETENTION_SECONDS.
// ?2 — publishedGuard.ts's PUBLISHED_BOOKS as a JSON array, bound by the
// caller for the same import-cycle reason EDIT_LOG_SWEEP_SQL's ?2 gives.
//
// 'ult'/'ust' alarm on every book, locked or not (the verse merge reads
// their edit_log ancestors). 'tq'/'twl' alarm too (issue #1467): the nightly
// sync's stale-ancestor check for tq (#1461) only trusts a swept gap under a
// boundary younger than the retention window, so a tq/twl boundary stuck
// 180+ days silently keeps the old hazard. They alarm only on UNLOCKED
// books, though: a locked book's boundary is expected to stay frozen (the
// locked mirror, #1418, reconciles it). Unlocked is the inverse of
// effectiveBookLock's rule, as EDIT_LOG_SWEEP_SQL branch (9) applies it: an
// explicit book_locks.locked = 0 row, or no row and the book not in
// PUBLISHED_BOOKS. Written in that positive form because negating the locked
// test yields NULL when there is no lock row. tn is never swept, so it
// never alarms.
export const EDIT_LOG_SWEEP_ALARM_QUERY_SQL = `
  SELECT brs.book, brs.resource, brs.master_confirmed_at
    FROM book_resource_syncs brs
    LEFT JOIN book_locks bl ON bl.book = brs.book
   WHERE brs.master_confirmed_at IS NOT NULL
     AND brs.master_confirmed_at < ?1
     AND (brs.resource IN ('ult', 'ust')
       OR (brs.resource IN ('tq', 'twl')
           AND (bl.locked = 0
             OR (bl.book IS NULL AND brs.book NOT IN (SELECT value FROM json_each(?2))))))
   ORDER BY brs.master_confirmed_at ASC`;

export interface StaleSweepBoundary {
  book: string;
  resource: string;
  masterConfirmedAt: number;
  /** Whole days of runway left before the boundary's age reaches EDIT_LOG_RETENTION_SECONDS. Never negative — a boundary already past the retention window clamps to 0 ("no runway left"), not a misleading negative count. */
  daysRemaining: number;
}

// Pure translation of one query row into the alarm's own units, split out
// so the day-math is unit-testable without D1.
export function toStaleSweepBoundary(
  row: { book: string; resource: string; master_confirmed_at: number },
  now: number,
): StaleSweepBoundary {
  const ageSeconds = now - row.master_confirmed_at;
  const remainingSeconds = EDIT_LOG_RETENTION_SECONDS - ageSeconds;
  return {
    book: row.book,
    resource: row.resource,
    masterConfirmedAt: row.master_confirmed_at,
    daysRemaining: Math.max(0, Math.floor(remainingSeconds / 86400)),
  };
}

// `publishedBooks` is PUBLISHED_BOOKS (the caller passes it; see ?2 above).
// Required, not defaulted: an empty list would read every published book
// without a lock row as unlocked and raise a tq/twl alert for each one.
export async function findStaleSweepBoundaries(
  env: Env,
  now: number,
  publishedBooks: Iterable<string>,
): Promise<StaleSweepBoundary[]> {
  const threshold = now - (EDIT_LOG_RETENTION_SECONDS - EDIT_LOG_SWEEP_ALARM_MARGIN_SECONDS);
  const rs = await env.DB.prepare(EDIT_LOG_SWEEP_ALARM_QUERY_SQL)
    .bind(threshold, JSON.stringify([...publishedBooks]))
    .all<{ book: string; resource: string; master_confirmed_at: number }>();
  return (rs.results ?? []).map((r) => toStaleSweepBoundary(r, now));
}

// The message must stay BYTE-STABLE for as long as the condition persists, or
// the dismissal stickiness this alarm reuses planSystemAlertWrites for (see
// that function's header, and the block comment below) is silently defeated:
// its only dismissal shield is an equality test on the message text, so a
// message carrying "hasn't advanced in N day(s)" or "N day(s) of runway left"
// reads as fresh content on the very next daily run — N ticks by one while
// `masterConfirmedAt` does not — and a dismissed alert gets reinserted
// undismissed alongside its dismissed copy every single day until the boundary
// heals.
//
// Both facts are therefore stated as the FIXED dates they derive from.
// `masterConfirmedAt` is frozen while the boundary is stale (that IS the
// staleness condition), so both dates hold still across runs. No information is
// lost: an absolute deadline is what the reader acts on anyway, and elapsed
// days are the difference between the stated date and today.
//
// tq/twl get their own wording (issue #1467): they alarm only on unlocked
// books, so a lock or a published book is never the cause, and their hazard is
// not the verse merge's. The ult/ust text below must stay byte-identical, or
// every dismissed ult/ust alert comes back.
function boundaryMessage(s: StaleSweepBoundary): string {
  const res = s.resource.toUpperCase();
  const day = (epochSeconds: number) => new Date(epochSeconds * 1000).toISOString().slice(0, 10);
  const since = day(s.masterConfirmedAt);
  const passes = day(s.masterConfirmedAt + EDIT_LOG_RETENTION_SECONDS);
  if (s.resource === "tq") {
    return (
      `Benjamin — ${s.book} TQ's export to Door43 hasn't been confirmed since ${since}. ` +
      `The edit history cleanup (180 days) will start removing ${s.book} TQ history behind that point on ${passes}. ` +
      `After that, the nightly Door43 sync can lose track of where a TQ row started, and Door43's older text ` +
      `could replace a newer edit made in Bible Editor without any warning (see issues #1461 and #1467). ` +
      `Nothing has been lost yet — this is early warning. Find out why ${s.book} TQ's export stopped ` +
      `(for example a stuck -be- branch or a failing export) and unblock it.`
    );
  }
  if (s.resource === "twl") {
    return (
      `Benjamin — ${s.book} TWL's export to Door43 hasn't been confirmed since ${since}, so the export may be stuck. ` +
      `The edit history cleanup (180 days) will start removing ${s.book} TWL history behind that point on ${passes}, ` +
      `after which the nightly Door43 sync has less history to protect newer edits made in Bible Editor (see issue #1467). ` +
      `Nothing has been lost yet — this is early warning. Find out why ${s.book} TWL's export stopped ` +
      `(for example a stuck -be- branch or a failing export) and unblock it.`
    );
  }
  return (
    `Benjamin — ${s.book} ${res}'s master-confirmed export watermark hasn't advanced since ` +
    `${day(s.masterConfirmedAt)}. ` +
    `The edit_log retention sweep (180 days) is heading toward this boundary: once the boundary itself ` +
    `is older than 180 days, a translator's post-boundary edit to ${s.book} ${res} could age out before ` +
    `the nightly Door43 merge ever sees it, and the merge could then silently adopt master over that edit ` +
    `(see issue #573). That boundary passes 180 days on ` +
    `${day(s.masterConfirmedAt + EDIT_LOG_RETENTION_SECONDS)} — after that date the runway is gone. ` +
    `Nothing has been lost yet — this ` +
    `is early warning. Find out why ${s.book} ${res}'s export stopped advancing the watermark (a lock, a ` +
    `stuck -be- branch, a published/frozen book) and unblock it.`
  );
}

// Writes (or refreshes) one system_alerts row per stale book+resource, and
// clears any previously-alerted book+resource that is no longer stale (its
// export got unstuck, or a fresh export re-confirmed the watermark) so the
// alarm doesn't outlive the condition it's reporting.
//
// Unlike every single-source alert helper elsewhere in this codebase
// (postExport.ts, bookReimport.ts's raise*Alert helpers), this alarm can
// name a VARYING SET of sources across runs — a book+resource only has a
// row while it's actually stale — so a plain "delete the one exact source,
// then unconditionally insert" would reintroduce the exact dismissal bug
// verseMergeConflicts.ts's raiseVerseMergeConflictAlert was fixed for
// (2026-08-14 six-angle review, "dismissal stickiness" — see
// verseMergeEditorAlerts.ts's header): every run re-deriving its desired
// state from scratch and unconditionally deleting+reinserting means a human
// who dismisses the alert sees it reappear THE VERY NEXT RUN, because the
// dismissed row is untouched (dismissed_at IS NOT NULL) but a fresh
// undismissed one gets inserted right alongside it regardless. Reusing
// planSystemAlertWrites here (keyed on `source` instead of `username` — the
// function only cares that its map key is a stable identity, not what it
// represents) gets the same fix for free: a dismissed row with
// byte-identical content is left alone, an undismissed row is only
// replaced when its content actually changed, and a source that dropped
// out of `desired` (its boundary healed) has its undismissed row cleared
// while any dismissed copy is kept as history.
//
// Best-effort, like every other alert helper in this codebase: a failure
// here must never break the caller's cron tick.
export async function raiseEditLogSweepBoundaryAlerts(
  env: Env,
  now: number = Math.floor(Date.now() / 1000),
  publishedBooks: Iterable<string>,
): Promise<void> {
  try {
    const stale = await findStaleSweepBoundaries(env, now, publishedBooks);
    const desired = new Map<string, string>(stale.map((s) => [alarmSource(s.book, s.resource), boundaryMessage(s)]));

    const existingRs = await env.DB.prepare(
      `SELECT source, message, dismissed_at FROM system_alerts
        WHERE username = ?1 AND source LIKE ?2 || ':%'`,
    )
      .bind(ALARM_ALERT_USERNAME, ALARM_SOURCE_PREFIX)
      .all<{ source: string; message: string; dismissed_at: number | null }>();
    // A source can carry BOTH a dismissed historical row and an active one (a
    // user dismissed the alert, then its message changed while the boundary
    // stayed stale, so a fresh active row was inserted alongside the dismissed
    // one). planSystemAlertWrites decides the ACTIVE alert's fate, so collapse
    // to the undismissed row when both exist — keeping the dismissed one would
    // make it insert a duplicate active alert every run and never clear a
    // healed boundary's active rows (Codex #781 review P2). A blind Map(entries)
    // kept whichever row the query returned last, which the system_alerts_active
    // index made the dismissed one.
    const existing = new Map<string, ExistingAlertState>();
    // #792: nothing in the schema stops a concurrent/retried cron run from
    // double-inserting a second ACTIVE row for the same source (no unique
    // index on active (username, source)). Track any source seen with more
    // than one active row so it can be forced through the delete+reinsert
    // path below, even when one of the duplicates' message happens to match
    // `desired` — see the sentinel note after this loop.
    const duplicateActiveSources = new Set<string>();
    for (const r of existingRs.results ?? []) {
      const prev = existing.get(r.source);
      const row = { message: r.message, dismissedAt: r.dismissed_at };
      if (!prev) {
        existing.set(r.source, row);
        continue;
      }
      // An active row always wins — planSystemAlertWrites decides the active
      // alert's fate. Otherwise, among several dismissed rows (dismiss → message
      // change → dismiss again leaves more than one), keep the one whose message
      // MATCHES the current desired message, so a still-dismissed unchanged
      // alert stays sticky rather than being recreated because we happened to
      // keep an older dismissed message (Codex #781 review 2nd/3rd pass).
      if (prev.dismissedAt == null) {
        if (row.dismissedAt == null) duplicateActiveSources.add(r.source);
        continue; // already holding an active row
      }
      if (row.dismissedAt == null) {
        existing.set(r.source, row);
        continue;
      }
      const want = desired.get(r.source);
      if (want !== undefined && prev.message !== want && row.message === want) {
        existing.set(r.source, row);
      }
    }
    // Force every duplicate-active source through planSystemAlertWrites'
    // delete+reinsert branch: a sentinel message that can never equal a real
    // `desired` message (real messages are plain English sentences) defeats
    // the "message already matches, no-op" sticky check that would otherwise
    // leave the extra active row live forever whenever the arbitrarily-kept
    // duplicate's message happened to already match. The resulting DELETE
    // (`WHERE username=? AND source=? AND dismissed_at IS NULL`) removes ALL
    // active rows for the source, so both duplicates are cleared together and
    // replaced by the single fresh INSERT.
    for (const source of duplicateActiveSources) {
      existing.set(source, { message: "#792 duplicate active alert", dismissedAt: null });
    }

    const { toDelete, toInsert } = planSystemAlertWrites(existing, desired);
    if (toDelete.length === 0 && toInsert.length === 0) return;

    // Fold each source's delete+insert into ONE batch (same reasoning as
    // raiseVerseMergeConflictAlert's own FIX for this exact shape: a
    // transient failure between a bare DELETE and a separate INSERT batch
    // could delete an alert and never replace it). Group BY SOURCE so a
    // refresh's DELETE and INSERT can never land in different batches once
    // chunking kicks in — the split a flat [...deletes, ...inserts] list would
    // suffer at >90 statements, which would commit a source's delete in an
    // earlier batch and lose its alert if the later insert batch failed
    // (Codex #781 review P2). DELETE is pushed before INSERT within each group
    // so a refresh replaces rather than duplicates.
    const bySource = new Map<string, D1PreparedStatement[]>();
    for (const source of toDelete) {
      const group = bySource.get(source) ?? [];
      group.push(
        env.DB
          .prepare(`DELETE FROM system_alerts WHERE username = ?1 AND source = ?2 AND dismissed_at IS NULL`)
          .bind(ALARM_ALERT_USERNAME, source),
      );
      bySource.set(source, group);
    }
    for (const { username: source, message } of toInsert) {
      const group = bySource.get(source) ?? [];
      group.push(
        env.DB
          .prepare(
            `INSERT INTO system_alerts (username, severity, source, message, link_url)
             VALUES (?1, 'warning', ?2, ?3, NULL)`,
          )
          .bind(ALARM_ALERT_USERNAME, source, message),
      );
      bySource.set(source, group);
    }
    // Small by construction (bounded by book x {ult,ust,tq,twl}, a few hundred
    // possible sources total, and only the changed subset lands here), but pack
    // into <=90-statement batches anyway — never splitting a source's group —
    // so a partial failure leaves each not-yet-committed source's existing alert
    // intact rather than deleted-and-not-replaced. Each group is <=2 statements,
    // so 90 is comfortably under D1's 100-statement cap.
    const WRITE_BATCH = 90;
    let batch: D1PreparedStatement[] = [];
    for (const group of bySource.values()) {
      if (batch.length > 0 && batch.length + group.length > WRITE_BATCH) {
        await env.DB.batch(batch);
        batch = [];
      }
      batch.push(...group);
    }
    if (batch.length > 0) await env.DB.batch(batch);
  } catch (e) {
    console.error("edit_log sweep boundary alarm failed", e instanceof Error ? e.message : String(e));
  }
}
