DROP INDEX IF EXISTS events_usage_replay;

CREATE INDEX events_usage_replay ON events (
  machine_id,
  CASE WHEN json_type(data, '$.data.usageAccount') = 'text' THEN json_extract(data, '$.data.usageAccount') END,
  CASE WHEN json_type(data, '$.data.model') = 'text' THEN json_extract(data, '$.data.model') END,
  json_extract(data, '$.threadId'),
  seq,
  type
) WHERE type IN (
  'thread.usage_limited',
  'thread.started',
  'thread.completed',
  'thread.failed',
  'thread.interrupted',
  'usage.breaker',
  'usage.resumed'
);

CREATE INDEX events_usage_markers ON events (seq)
  WHERE type IN ('thread.usage_limited', 'usage.breaker', 'usage.resumed')
    OR (type = 'thread.interrupted' AND json_extract(data, '$.data.reason') = 'usage_stopped')
    OR (type = 'thread.failed' AND json_extract(data, '$.data.error.class') IN ('invalid_request', 'other') AND json_type(data, '$.data.error.message') = 'text');

CREATE INDEX threads_usage_model ON threads (machine_id, thread_id, json_extract(data, '$.model'))
  WHERE json_valid(data) AND json_type(data, '$.model') = 'text';
