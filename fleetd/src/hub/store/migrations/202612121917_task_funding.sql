-- Requesters of a pending start on shared work, never a cached permission or an account.
ALTER TABLE tasks ADD COLUMN funding_requesters TEXT;
ALTER TABLE steers ADD COLUMN funding_requesters TEXT;
ALTER TABLE wakes ADD COLUMN funding_requesters TEXT;

-- Old pending requests lack an authenticated sender. Keep a train-assigned start or
-- an automatic resume with no new message on its existing authorization.
UPDATE tasks SET funding_requesters = '[null]'
WHERE state = 'queued' AND (pending_message IS NOT NULL OR (thread_id IS NULL AND NOT EXISTS (
  SELECT 1 FROM review_tasks WHERE task_id = 'T' || tasks.n AND role = 'reviewer'
))) AND EXISTS (SELECT 1 FROM workstreams w WHERE w.n = CAST(substr(tasks.workstream_id, 2) AS INTEGER)
  AND json_extract(w.data, '$.startedBy.personId') IS NULL);

UPDATE steers SET funding_requesters = '[null]'
WHERE stage = 'queued' AND task_id IS NOT NULL AND (by = 'lead' OR by LIKE 'key:%')
  AND EXISTS (SELECT 1 FROM workstreams w WHERE w.n = CAST(substr(steers.workstream_id, 2) AS INTEGER)
    AND json_extract(w.data, '$.startedBy.personId') IS NULL);

UPDATE wakes SET funding_requesters = '[null]'
WHERE state = 'active' AND EXISTS (SELECT 1 FROM task_threads th JOIN tasks t ON t.n = th.n
  JOIN workstreams w ON w.n = CAST(substr(t.workstream_id, 2) AS INTEGER)
  WHERE th.machine_id = wakes.machine_id AND th.thread_id = wakes.thread_id AND json_extract(w.data, '$.startedBy.personId') IS NULL);
