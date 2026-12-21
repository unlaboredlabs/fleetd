-- Group Workspace Usage counts in week order before looking up order starters. The read still checks exact timestamps.
CREATE INDEX usage_fact_groups ON usage_facts (
  at_ms / 604800000, kind, machine_id, project_id, person_id, workstream_id, at_ms
);

-- Usage replay needs only the account, model, thread and time for ordinary turn starts and completions.
CREATE INDEX events_usage_replay ON events (
  seq, type, machine_id, json_extract(data, '$.threadId'), json_extract(data, '$.at'),
  CASE WHEN json_type(data, '$.data.usageAccount') = 'text' THEN json_extract(data, '$.data.usageAccount') END,
  CASE WHEN json_type(data, '$.data.model') = 'text' THEN json_extract(data, '$.data.model') END
) WHERE type IN ('thread.usage_limited', 'thread.started', 'thread.completed', 'thread.failed', 'thread.interrupted', 'usage.breaker', 'usage.resumed');
