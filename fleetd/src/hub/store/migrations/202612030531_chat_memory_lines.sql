-- The chat lines bot memory reads, kept apart from the rest of the chat. A project's lines held for an admin's OK
-- (hub/chat/index.ts heldLines, read by every status snapshot, and hub/memory/lines.ts) and the remembered and
-- refreshed lines memory_get lists (hub/memory/index.ts notes) were found by json_extract'ing every message of the
-- chat, or of every chat. These partial indexes hold only those few lines; each query's term matches its index's
-- WHERE word for word, which is what lets SQLite use it. The notes' index is by n alone: memory_get reads them newest
-- first across every chat as often as within one, and a bot's notes are few enough to filter.
CREATE INDEX chat_memory_held ON chat_messages (machine_id, project_id, seq)
  WHERE json_extract(data, '$.remembered.hold') = 'waiting';
CREATE INDEX chat_memory_notes ON chat_messages (n)
  WHERE (json_type(data, '$.remembered') IS NOT NULL OR json_type(data, '$.memoryRefreshed') IS NOT NULL);
