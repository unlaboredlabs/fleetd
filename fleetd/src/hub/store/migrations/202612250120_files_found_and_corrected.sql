-- What a bot makes for a person can be found and corrected in place.
--
-- A corrected file replaces the one before it: `version_of` is the first file's number (attachments.n), NULL for a file
-- that is the first or only one. Every version keeps its own row and bytes, so a card sent before still opens what it
-- showed; the lists show the newest (hub/intake/attachments.ts).
ALTER TABLE attachments ADD COLUMN version_of INTEGER;
CREATE INDEX attachments_versions ON attachments (version_of) WHERE version_of IS NOT NULL;
--
-- The reports' and files' search index (hub/find/docs.ts): `doc_find` holds each one's title or name and its words, and
-- `doc_find_rows` says which one a row is: a file by its number, or a report by its bot (`<machine>/<bot>`) and name, at
-- the version indexed and when that was made. The workspace fills it while it runs, those already there included.
CREATE VIRTUAL TABLE doc_find USING fts5(title, text, tokenize = 'unicode61 remove_diacritics 2', prefix = '1 2 3');
CREATE TABLE doc_find_rows (
  id INTEGER PRIMARY KEY,
  file_n INTEGER UNIQUE,
  project TEXT,
  name TEXT,
  version INTEGER,
  at_ms INTEGER,
  UNIQUE (project, name)
);
