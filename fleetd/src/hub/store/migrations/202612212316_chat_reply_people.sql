CREATE INDEX chat_reply_people ON chat_messages (machine_id, project_id, json_extract(data, '$.person.personId'))
  WHERE json_extract(data, '$.author') = 'human' AND json_extract(data, '$.history') IS NULL;
