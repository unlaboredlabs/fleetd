CREATE INDEX events_usage_pages ON events (
  seq,
  type,
  machine_id,
  json_extract(data, '$.threadId'),
  json_extract(data, '$.at'),
  CASE WHEN json_type(data, '$.data.usageAccount') = 'text' THEN json_extract(data, '$.data.usageAccount') END,
  CASE WHEN json_type(data, '$.data.model') = 'text' THEN json_extract(data, '$.data.model') END
) WHERE type IN (
  'thread.usage_limited',
  'thread.started',
  'thread.completed',
  'thread.failed',
  'thread.interrupted',
  'usage.breaker',
  'usage.resumed'
);
