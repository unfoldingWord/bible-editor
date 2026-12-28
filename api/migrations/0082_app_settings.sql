-- App-wide settings an admin changes from the admin panel. First use: the
-- model quick note drafts with (key 'quick_note_model'). A missing row means
-- the default in code, so this table starts empty.
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by INTEGER,               -- users.id
  updated_at INTEGER NOT NULL       -- unix seconds
);
