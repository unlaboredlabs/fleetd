-- Partial and covering indexes for hot hub background loops and merge-train queries.
CREATE INDEX threads_running ON threads (machine_id, thread_id)
  WHERE json_valid(data) AND json_extract(data, '$.status') = 'running' AND COALESCE(json_extract(data, '$.stale'), 0) = 0;

CREATE INDEX tasks_with_base ON tasks (machine_id, project_id, n DESC)
  WHERE json_valid(data) AND json_extract(data, '$.base') IS NOT NULL;

CREATE INDEX changes_unlanded ON changes (n)
  WHERE state NOT IN ('merged', 'refused', 'abandoned');

CREATE INDEX changes_repo_project ON changes (repo, machine_id, project_id);

CREATE INDEX requests_human_answered ON requests (n)
  WHERE state <> 'open' AND json_valid(data) AND json_extract(data, '$.answeredBy') GLOB 'human:*';

CREATE INDEX workstreams_by_project_state ON workstreams (machine_id, project_id, state, n DESC);

CREATE INDEX requests_open_by_project ON requests (project_key, n DESC)
  WHERE state = 'open';

CREATE INDEX threads_watching ON threads (thread_id)
  WHERE json_valid(data) AND json_extract(data, '$.watchingUntil') IS NOT NULL;
