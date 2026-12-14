-- Note review: AI rewrites of translation notes (tN), reviewed by volunteers.
-- One row per note whose Note column the AI changed on a Door43 en_tn branch.
-- AI text lives only here until a person approves it; approval is then an
-- ordinary tn_rows edit (PATCH /api/rows/tn/:id), so the export, the nightly
-- sync and the book locks need no change. Additive only: nothing here writes
-- to tn_rows, including a reviewer's saved draft: drafts live on this table
-- only, so the nightly export (which pushes tn_rows to Door43 master) never
-- sees an unapproved edit.
--   pending   not reviewed yet
--   approved  the AI note was applied as is
--   edited    the reviewer's edited text was applied
--   kept      the reviewer kept the current note (tn_rows untouched)
--   removed   the reviewer removed the note (tn_rows row trashed; undo restores it
--             until the nightly finalize makes the delete permanent)
-- Every decision can be undone back to pending. Undoing an approve puts
-- replaced_note back in tn_rows and keeps landed_note as the reviewer's draft.
CREATE TABLE IF NOT EXISTS note_review (
  book TEXT NOT NULL,
  id TEXT NOT NULL,                 -- tn_rows id (same id on the AI branch)
  chapter INTEGER NOT NULL,
  verse INTEGER NOT NULL,
  ref_raw TEXT NOT NULL,
  base_note TEXT NOT NULL,          -- Note at the merge base: what the AI started from (verbatim TSV cell)
  ai_note TEXT NOT NULL,            -- Note on the AI branch (verbatim TSV cell)
  master_note TEXT NOT NULL DEFAULT '', -- Note as it stood in Bible Editor at import = master (verbatim TSV cell); the screen's left column
  draft_note TEXT,                  -- a reviewer's saved, not yet approved edit (verbatim TSV form, literal \n); NULL = no draft, the AI text stands
  draft_by INTEGER,                 -- users.id of the reviewer who saved the draft
  draft_at TEXT,                    -- when the draft was saved (ISO timestamp)
  draft_rev INTEGER NOT NULL DEFAULT 0, -- bumped on every draft save or restore; a stale save gets a 409
  source_branch TEXT NOT NULL,
  source_sha TEXT NOT NULL,         -- branch head commit read at import
  base_sha TEXT NOT NULL,           -- merge-base commit read at import
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'edited', 'kept', 'removed')),
  resolved_by INTEGER,              -- users.id
  resolved_at INTEGER,              -- unix seconds
  resolved_version INTEGER,         -- tn_rows.version after the approved/edited note landed (or the version seen, for 'kept')
  landed_note TEXT,                 -- the text an approve put in tn_rows (verbatim); NULL unless approved/edited
  replaced_note TEXT,               -- what tn_rows held before the first approve: what undo puts back
  -- The note type (SupportReference) is reviewed with the text: a changed type
  -- is part of the saved edit and lands only with an approve.
  master_support_reference TEXT,    -- tn_rows.support_reference at import (the original type)
  draft_support_reference TEXT,     -- the saved edit's type; read only when draft_note IS NOT NULL
  landed_support_reference TEXT,    -- the type an approve put in tn_rows
  replaced_support_reference TEXT,  -- the type before the first approve: what undo puts back
  imported_at INTEGER NOT NULL,
  PRIMARY KEY (book, id)
);
CREATE INDEX IF NOT EXISTS idx_note_review_book_chapter ON note_review (book, chapter);

-- Every saved edit and every approved text of a reviewed note, oldest first:
-- the review screen's version history. Append-only. The original note and the
-- AI rewrite are not copied here; the screen shows them from note_review.
CREATE TABLE IF NOT EXISTS note_review_history (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  book TEXT NOT NULL,
  id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('saved', 'approved')),
  note TEXT NOT NULL,               -- verbatim TSV form
  support_reference TEXT,
  user_id INTEGER,
  created_at INTEGER NOT NULL       -- unix seconds
);
CREATE INDEX IF NOT EXISTS idx_note_review_history_note ON note_review_history (book, id, seq);
