-- Fall back to the original queuedAt for received named replies only when the old hub deleted the ask.
-- The receipt sweep can reset queued_ms when a held message goes out.
DELETE FROM task_questions WHERE rowid IN (
  SELECT q.rowid FROM steers s JOIN task_questions q ON q.task_id = s.task_id
  LEFT JOIN task_questions named ON named.task_id = s.task_id AND named.question_id = s.answer_to
  WHERE (s.by = 'lead' OR s.by GLOB 'key:*')
    AND (s.stage = 'acknowledged' OR (s.stage = 'unacknowledged' AND s.delivered_ms IS NOT NULL)
         OR (s.stage IN ('delivered', 'unacknowledged') AND json_extract(s.data, '$.seenAt') IS NOT NULL))
    AND (s.answer_to = q.question_id OR named.asked_ms > q.asked_ms OR
         (named.asked_ms IS NULL AND json_extract(s.data, '$.queuedAt') > strftime('%Y-%m-%dT%H:%M:%fZ', q.asked_ms / 1000.0, 'unixepoch')))
);

CREATE INDEX steers_pending_by_task ON steers(task_id) WHERE stage IN ('queued', 'delivered', 'unacknowledged');

CREATE VIEW pending_task_questions AS
SELECT q.rowid AS ask_order, q.* FROM task_questions q WHERE NOT EXISTS (
  SELECT 1 FROM steers s LEFT JOIN task_questions named ON named.task_id = s.task_id AND named.question_id = s.answer_to
  WHERE s.task_id = q.task_id AND (s.by = 'lead' OR s.by GLOB 'key:*')
    AND s.stage IN ('queued', 'delivered', 'unacknowledged') AND (s.stage <> 'unacknowledged' OR s.delivered_ms IS NOT NULL)
    AND (s.answer_to = q.question_id OR named.asked_ms > q.asked_ms OR
         (s.answer_to IS NULL AND json_extract(s.data, '$.queuedAt') > strftime('%Y-%m-%dT%H:%M:%fZ', q.asked_ms / 1000.0, 'unixepoch')))
);
