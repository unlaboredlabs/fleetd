-- Indexes and cached byte count for bot views, PR history, chat wait-ended lookup, and artifacts/files listing.
CREATE INDEX tasks_by_project_state ON tasks (machine_id, project_id, state, n DESC);
CREATE INDEX tasks_by_state_ended ON tasks (state, ended_at DESC, n DESC);
CREATE INDEX tasks_by_project_state_ended ON tasks (machine_id, project_id, state, ended_at DESC, n DESC);

CREATE INDEX events_change_state ON events (json_extract(data, '$.data.changeId'), seq DESC)
  WHERE type = 'change.state';

CREATE INDEX events_chat_wait_ends ON events (machine_id, json_extract(data, '$.projectId'), seq DESC)
  WHERE type = 'chat.activity' AND json_extract(data, '$.data.endsWait') = 1;

CREATE INDEX attachments_by_project ON attachments (project, created_ms DESC, n DESC);
CREATE INDEX attachments_by_workstream ON attachments (workstream_id) WHERE workstream_id IS NOT NULL;

ALTER TABLE artifact_versions ADD COLUMN bytes INTEGER;
UPDATE artifact_versions SET bytes = length(CAST(content AS BLOB)) WHERE bytes IS NULL;
