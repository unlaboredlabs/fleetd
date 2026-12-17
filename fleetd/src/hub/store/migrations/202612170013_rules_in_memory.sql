-- The editable rules move from override files to memory at startup. Keep historical session transcripts.
ALTER TABLE session_prompts DROP COLUMN instruction_turn;
DELETE FROM project_setup_changes WHERE json_extract(before, '$.kind') = 'instructions';
DELETE FROM prompt_versions WHERE ref LIKE 'instructions@%';
UPDATE session_prompts SET refs = (
  SELECT json_group_array(json(value)) FROM json_each(session_prompts.refs) WHERE json_extract(value, '$.id') != 'instructions'
) WHERE refs LIKE '%"instructions"%';
