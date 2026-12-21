CREATE INDEX tasks_live_by_project ON tasks (machine_id, project_id, n DESC)
  WHERE state IN ('queued', 'running', 'idle');

CREATE INDEX tasks_unswept_worktree ON tasks (state, ended_at, n)
  WHERE state IN ('done', 'failed', 'cancelled') AND thread_id IS NOT NULL AND (worktree IS NULL OR worktree = 'flagged');

CREATE INDEX automation_runs_active ON automation_runs (state, at_ms DESC)
  WHERE state = 'running' OR state = 'queued';

CREATE INDEX steers_open ON steers (n) WHERE stage IN ('queued', 'delivered') AND held = 0;

CREATE INDEX events_lead_woken_order ON events (machine_id, json_extract(data, '$.projectId'), created_ms, seq, json_extract(data, '$.data.workstreamIds[0]'))
  WHERE type = 'lead.woken' AND json_array_length(data, '$.data.workstreamIds') = 1;

CREATE INDEX chat_search_visible ON chat_messages (machine_id, project_id, n, created_ms)
  WHERE (json_extract(data, '$.item') IS NOT NULL AND json_extract(data, '$.item.state') = 'open')
     OR (json_extract(data, '$.vaultImport') IS NOT NULL AND json_extract(data, '$.vaultImport.state') = 'open')
     OR (json_extract(data, '$.item') IS NULL AND json_extract(data, '$.vaultImport') IS NULL
         AND (json_extract(data, '$.author') != 'system' OR (json_extract(data, '$.remembered.scope') = 'project' AND json_extract(data, '$.remembered.hold') = 'waiting')));
