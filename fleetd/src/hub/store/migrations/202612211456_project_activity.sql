CREATE INDEX events_project_activity ON events (machine_id, json_extract(data, '$.projectId'), seq, type)
  WHERE type = 'chat.activity'
    OR type IN ('review.verdict', 'change.queued', 'change.needs_rebase', 'change.ci_failed', 'change.refused', 'pr.merged', 'pr.merged_outside', 'request.opened', 'request.updated', 'workstream.created', 'workstream.done', 'project.fetch_failed', 'decision.recorded', 'agents.cap', 'key.paired')
    OR (type = 'chat.message' AND json_extract(data, '$.data.author') = 'system');
