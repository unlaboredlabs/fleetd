CREATE INDEX chat_messages_for_person ON chat_messages (json_extract(data, '$.for.personId'), machine_id, project_id)
  WHERE json_extract(data, '$.for.personId') IS NOT NULL;
