-- Find the newest daily check-in without walking the chat on each send, including file-only messages.
CREATE INDEX chat_checkin_offers ON chat_messages (machine_id, project_id, seq) WHERE source LIKE 'checkin:%';

-- A memory refresh needs the distinct people who wrote in its range, not their messages.
CREATE INDEX chat_refresh_people ON chat_messages (machine_id, project_id, seq, json_extract(data, '$.person.personId'))
  WHERE held = 0 AND json_extract(data, '$.author') = 'human' AND json_extract(data, '$.person') IS NOT NULL;
