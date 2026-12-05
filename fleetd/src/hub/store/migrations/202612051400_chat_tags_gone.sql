-- The tagged chat is gone: the chat reads as one plain conversation again. The trial's switch goes, and so does the
-- order a message or one of its bubbles was tagged with, from the messages and from the chat events that carried them,
-- so a chat tagged before reads as every other.
ALTER TABLE project_settings DROP COLUMN chat_tags;
UPDATE chat_messages SET data = json_remove(data, '$.about')
  WHERE json_valid(data) AND json_extract(data, '$.about') IS NOT NULL;
UPDATE chat_messages
  SET data = json_set(data, '$.parts', (SELECT json_group_array(json(json_remove(p.value, '$.about'))) FROM json_each(chat_messages.data, '$.parts') AS p))
  WHERE json_valid(data) AND json_type(data, '$.parts') = 'array'
    AND EXISTS (SELECT 1 FROM json_each(chat_messages.data, '$.parts') AS p WHERE json_extract(p.value, '$.about') IS NOT NULL);
UPDATE events SET data = json_remove(data, '$.message.about')
  WHERE type = 'chat.message' AND json_valid(data) AND json_extract(data, '$.message.about') IS NOT NULL;
UPDATE events
  SET data = json_set(data, '$.message.parts', (SELECT json_group_array(json(json_remove(p.value, '$.about'))) FROM json_each(events.data, '$.message.parts') AS p))
  WHERE type = 'chat.message' AND json_valid(data) AND json_type(data, '$.message.parts') = 'array'
    AND EXISTS (SELECT 1 FROM json_each(events.data, '$.message.parts') AS p WHERE json_extract(p.value, '$.about') IS NOT NULL);
