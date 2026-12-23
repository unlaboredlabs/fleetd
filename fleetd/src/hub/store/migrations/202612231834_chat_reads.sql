-- How far each person has read each bot's chat: the newest message seq they have seen on any of their devices. It only
-- moves forward. A chat without a row has none known, and counts as read.
CREATE TABLE chat_reads (
  person_id TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (person_id, machine_id, project_id)
) WITHOUT ROWID;
-- What only a phone knows of its chats, for the number on its icon, as JSON ({"muted":[ref],"unread":[ref]}); NULL is
-- an app from before the marks, whose number is counted as it was then.
ALTER TABLE push_devices ADD COLUMN chats TEXT;
-- The number on its icon as the last push that reached it said; NULL while its app may show another.
ALTER TABLE push_devices ADD COLUMN badge INTEGER;
