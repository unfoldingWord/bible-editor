-- Note review: the AI branch also changes a note's type (SupportReference) and
-- adds reviewer tags ("human review", "needs alternate translation", "issue
-- changed"). Additive only.
--   ai_support_reference  the branch's type, only when it differs from the
--                         merge base's; NULL = the AI kept the note's type
--   ai_tags               the branch's Tags cell, only when it differs from the
--                         base's and is not blank. Shown and filtered on the
--                         review screen; never written to tn_rows (the export
--                         blanks tN tags anyway)
-- A row whose Note and type the AI left alone but tagged is "flagged, not
-- rewritten": its ai_note equals base_note and ai_support_reference is NULL.
ALTER TABLE note_review ADD COLUMN ai_support_reference TEXT;
ALTER TABLE note_review ADD COLUMN ai_tags TEXT;
