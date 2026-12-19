-- Retire asks superseded by a lead or person message the agent actually saw. The receipt sweep can
-- reset queued_ms when a held message goes out; queuedAt is when the sender wrote it.
DELETE FROM task_questions WHERE rowid IN (
  SELECT q.rowid FROM steers s JOIN task_questions q ON q.task_id = s.task_id
  WHERE (s.by = 'lead' OR s.by GLOB 'key:*')
    AND (s.stage = 'acknowledged' OR (s.stage IN ('delivered', 'unacknowledged') AND json_extract(s.data, '$.seenAt') IS NOT NULL))
    AND (s.answer_to = q.question_id OR json_extract(s.data, '$.queuedAt') > strftime('%Y-%m-%dT%H:%M:%fZ', q.asked_ms / 1000.0, 'unixepoch'))
);
