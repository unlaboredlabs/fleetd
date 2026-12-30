-- fleetd-migrate: steps
-- A person's inbox (src/chat/inbox.ts): since when they have it on, the questions that stay for them, and their answers
-- while Undo can still take each back. Everything is added, nothing changed: an instance of the release before works on.

-- step: columns
-- Keep the first opt-in across toggles. inbox_ms is null while switched off.
ALTER TABLE people ADD COLUMN IF NOT EXISTS inbox_since_ms bigint;
ALTER TABLE people ADD COLUMN IF NOT EXISTS inbox_ms bigint;
-- 1: this message may ask something. 0: it asks nothing, or was answered. 2: it was open when somebody switched the
-- inbox on. A message from before, or from an instance of the release before, says 1 and is looked at when it is read.
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS may_ask smallint NOT NULL DEFAULT 1;

-- step: an open-questions index left unfinished
DROP INDEX CONCURRENTLY IF EXISTS chat_open_asks;

-- step: the questions that may be open
CREATE INDEX CONCURRENTLY IF NOT EXISTS chat_open_asks ON chat_messages (team_id, machine_id, project_id, may_ask, created_ms) WHERE may_ask > 0;

-- step: a replies index left unfinished
DROP INDEX CONCURRENTLY IF EXISTS chat_targeted_replies;

-- step: the replies to a message
CREATE INDEX CONCURRENTLY IF NOT EXISTS chat_targeted_replies ON chat_messages (team_id, machine_id, project_id, seq) WHERE data ? 'replyTo';

-- step: answers
CREATE TABLE IF NOT EXISTS chat_inbox_answers (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  item text NOT NULL,
  person_id text NOT NULL,
  request text NOT NULL,
  state text NOT NULL,
  until_ms bigint NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id, item, person_id, request)
);
CREATE UNIQUE INDEX IF NOT EXISTS chat_inbox_active ON chat_inbox_answers (team_id, machine_id, project_id, item) WHERE state <> 'undone';
ALTER TABLE chat_inbox_answers ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS team ON chat_inbox_answers;
CREATE POLICY team ON chat_inbox_answers
  USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid
    AND ((SELECT fleetd_none_hidden()) OR ((SELECT current_setting('fleetd.hidden')::jsonb) ? (machine_id || '/' || project_id)) IS NOT TRUE))
  WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid
    AND ((SELECT fleetd_none_hidden()) OR ((SELECT current_setting('fleetd.hidden')::jsonb) ? (machine_id || '/' || project_id)) IS NOT TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_inbox_answers TO fleetd_service;
