-- The inbox, which a person switches on for themselves (hub/inbox): since when they have it on; which lead messages may
-- still ask something (2: one still open as somebody switched it on; 0: nothing any more), so a question from months ago
-- is found without reading the chat; the replies by what they answer; and each answer, held some seconds for Undo.
-- Keep the first opt-in across toggles. inbox_ms is null while switched off.
ALTER TABLE people ADD COLUMN inbox_since_ms INTEGER;
ALTER TABLE people ADD COLUMN inbox_ms INTEGER;
ALTER TABLE chat_messages ADD COLUMN may_ask INTEGER NOT NULL DEFAULT 1;
CREATE INDEX chat_open_asks ON chat_messages (machine_id, project_id, may_ask, created_ms) WHERE may_ask > 0;
CREATE INDEX chat_targeted_replies ON chat_messages (machine_id, project_id, json_extract(data, '$.replyTo.messageId')) WHERE json_extract(data, '$.replyTo.messageId') IS NOT NULL;
CREATE TABLE chat_inbox_answers (
  machine_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  item TEXT NOT NULL,
  person_id TEXT NOT NULL,
  request TEXT NOT NULL,
  -- held, sending, sent, dismissed or undone
  state TEXT NOT NULL,
  until_ms INTEGER NOT NULL,
  -- who answered and what, until it went out
  data TEXT NOT NULL,
  PRIMARY KEY (machine_id, project_id, item, person_id, request)
) WITHOUT ROWID;
CREATE UNIQUE INDEX chat_inbox_active ON chat_inbox_answers (machine_id, project_id, item) WHERE state <> 'undone';
CREATE INDEX chat_inbox_waiting ON chat_inbox_answers (until_ms) WHERE state IN ('held', 'sending');
