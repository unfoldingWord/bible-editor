-- Note review: AI rewrites of translation notes (tN), reviewed by volunteers.
-- One row per note whose Note column the AI changed on a Door43 en_tn branch.
-- AI text lives only here until a person approves it; approval is then an
-- ordinary tn_rows edit (PATCH /api/rows/tn/:id), so the export, the nightly
-- sync and the book locks need no change. Additive only: nothing here writes
-- to tn_rows.
--   pending   not reviewed yet
--   approved  the AI note was applied as is
--   edited    the reviewer's edited text was applied
--   kept      the reviewer kept the current note (tn_rows untouched)
CREATE TABLE IF NOT EXISTS note_review (
  book TEXT NOT NULL,
  id TEXT NOT NULL,                 -- tn_rows id (same id on the AI branch)
  chapter INTEGER NOT NULL,
  verse INTEGER NOT NULL,
  ref_raw TEXT NOT NULL,
  base_note TEXT NOT NULL,          -- Note at the merge base: what the AI started from (verbatim TSV cell)
  ai_note TEXT NOT NULL,            -- Note on the AI branch (verbatim TSV cell)
  source_branch TEXT NOT NULL,
  source_sha TEXT NOT NULL,         -- branch head commit read at import
  base_sha TEXT NOT NULL,           -- merge-base commit read at import
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'edited', 'kept')),
  resolved_by INTEGER,              -- users.id
  resolved_at INTEGER,              -- unix seconds
  resolved_version INTEGER,         -- tn_rows.version after the approved/edited note landed (or the version seen, for 'kept')
  imported_at INTEGER NOT NULL,
  PRIMARY KEY (book, id)
);
CREATE INDEX IF NOT EXISTS idx_note_review_book_chapter ON note_review (book, chapter);
