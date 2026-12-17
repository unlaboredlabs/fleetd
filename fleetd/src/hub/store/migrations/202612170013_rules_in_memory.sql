-- The editable rules move from override files to memory at startup. Keep historical session transcripts.
ALTER TABLE session_prompts DROP COLUMN instruction_turn;
DELETE FROM project_setup_changes WHERE json_extract(before, '$.kind') = 'instructions';
UPDATE events SET data = json_remove(data, '$.data.setupId', '$.data.setupKind')
  WHERE type = 'chat.activity' AND json_extract(data, '$.data.setupKind') = 'instructions';
UPDATE events SET data = json_remove(data, '$.data.message.setupChanged', '$.data.setupChanged')
  WHERE type = 'chat.message' AND (json_extract(data, '$.data.message.setupChanged.kind') = 'instructions'
    OR json_extract(data, '$.data.setupChanged.kind') = 'instructions');
UPDATE chat_messages SET data = json_remove(data, '$.setupChanged')
  WHERE json_extract(data, '$.setupChanged.kind') = 'instructions';
DELETE FROM prompt_versions WHERE ref LIKE 'instructions@%';
UPDATE session_prompts SET refs = (
  SELECT json_group_array(json(value)) FROM json_each(session_prompts.refs) WHERE json_extract(value, '$.id') != 'instructions'
) WHERE refs LIKE '%"instructions"%';
