/** The tables of ./storage.ts, in the node's `sessions.sqlite`. */
export const STORAGE_SCHEMA = `
CREATE TABLE IF NOT EXISTS storage_paths (
  path TEXT PRIMARY KEY, owner TEXT NOT NULL, kind TEXT NOT NULL, identity TEXT NOT NULL, trash TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS storage_by_owner ON storage_paths(owner);
CREATE TABLE IF NOT EXISTS storage_leases (
  owner TEXT NOT NULL, holder TEXT NOT NULL, PRIMARY KEY(owner, holder)
);
CREATE TABLE IF NOT EXISTS storage_ended (owner TEXT PRIMARY KEY, sessions TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS storage_deferred (owner TEXT PRIMARY KEY, retry_at INTEGER NOT NULL);
-- What was put off before packages and builds were told from work: due again once, at the update.
DROP TABLE IF EXISTS storage_retry;
CREATE TABLE IF NOT EXISTS storage_freed (owner TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL, freed_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS storage_pending (trash TEXT PRIMARY KEY, paths TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS storage_outputs (root TEXT PRIMARY KEY, files BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS storage_ignored (owner TEXT PRIMARY KEY, ended INTEGER NOT NULL);
`;
