-- Remembered, forgotten, and refreshed memory changes stored outside chat_messages so chat keeps only messages
-- while Settings > Memory and Activity keep full history and Undo (chat.messages-only).
CREATE TABLE memory_changes (
  message_id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  person_id TEXT,
  created_ms INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX memory_changes_project ON memory_changes (machine_id, project_id, created_ms DESC);
CREATE INDEX memory_changes_person ON memory_changes (person_id, created_ms DESC);

-- Keep the setup change's label and undone timestamp on project_setup_changes so project_setup_undo works
-- without storing a system message row in chat_messages.
ALTER TABLE project_setup_changes ADD COLUMN label TEXT;
ALTER TABLE project_setup_changes ADD COLUMN undone_ms INTEGER;
