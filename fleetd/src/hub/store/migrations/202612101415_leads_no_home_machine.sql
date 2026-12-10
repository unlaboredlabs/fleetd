-- Bots are no longer tied to a home machine (leads.no-home-machine):
-- - `leads.thread_machine`: where the bot's lead thread currently runs (NULL = leads.machine_id for migrated bots).
-- - `repos.remote_url`: cloneable git remote URL so repos clone fresh onto any machine.
-- - `project_checkouts`: maps each machine's local node checkout back to the canonical bot ProjectRef.
-- - `lead_orphans`: displaced lead threads to stop when an offline machine reconnects.
-- - `lead_transcript_copies` / `bot_folder_copies`: metadata for workspace-held conversation and no-repo folder copies.
ALTER TABLE leads ADD COLUMN thread_machine TEXT;
ALTER TABLE repos ADD COLUMN remote_url TEXT;

CREATE TABLE project_checkouts (
  bot_machine_id TEXT NOT NULL,
  bot_project_id TEXT NOT NULL,
  run_machine_id TEXT NOT NULL,
  repo_name TEXT NOT NULL DEFAULT '',
  node_project_id TEXT NOT NULL,
  workspace_root TEXT NOT NULL,
  updated_ms INTEGER NOT NULL,
  PRIMARY KEY (bot_machine_id, bot_project_id, run_machine_id, repo_name)
);
CREATE INDEX project_checkouts_by_node ON project_checkouts (run_machine_id, node_project_id);

CREATE TABLE lead_orphans (
  machine_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  bot_machine_id TEXT NOT NULL,
  bot_project_id TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  PRIMARY KEY (machine_id, thread_id)
);

CREATE TABLE lead_transcript_copies (
  machine_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  thread_machine TEXT NOT NULL,
  offset INTEGER NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  updated_ms INTEGER NOT NULL,
  PRIMARY KEY (machine_id, project_id)
);

CREATE TABLE bot_folder_copies (
  machine_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  PRIMARY KEY (machine_id, project_id)
);
