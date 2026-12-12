-- Requesters of a pending start on shared work, never a cached permission or an account.
ALTER TABLE tasks ADD COLUMN funding_requesters TEXT;
ALTER TABLE steers ADD COLUMN funding_requesters TEXT;
ALTER TABLE wakes ADD COLUMN funding_requesters TEXT;

-- Old pending starts (including reviewers) lack an authenticated sender. Keep
-- an automatic resume with no new message on its existing authorization.
UPDATE tasks SET funding_requesters = '[null]'
WHERE state = 'queued' AND (pending_message IS NOT NULL OR thread_id IS NULL)
  AND EXISTS (SELECT 1 FROM workstreams w WHERE w.n = CAST(substr(tasks.workstream_id, 2) AS INTEGER)
  AND json_extract(w.data, '$.startedBy.personId') IS NULL);

UPDATE steers SET funding_requesters = '[null]'
WHERE stage = 'queued' AND task_id IS NOT NULL AND (by = 'lead' OR by LIKE 'key:%')
  AND EXISTS (SELECT 1 FROM workstreams w WHERE w.n = CAST(substr(steers.workstream_id, 2) AS INTEGER)
    AND json_extract(w.data, '$.startedBy.personId') IS NULL);

UPDATE wakes SET funding_requesters = json_array((
  SELECT person_id FROM agent_keys WHERE key_id = wakes.created_by AND kind = 'human'
))
WHERE (state = 'active' OR wake_id IN (SELECT wake_id FROM queued_writes WHERE sent_ms IS NULL))
  AND EXISTS (SELECT 1 FROM tasks t JOIN workstreams w ON w.n = CAST(substr(t.workstream_id, 2) AS INTEGER)
    WHERE t.n = coalesce(
      (SELECT n FROM tasks WHERE machine_id = wakes.machine_id AND thread_id = wakes.thread_id ORDER BY n DESC LIMIT 1),
      (SELECT n FROM task_threads WHERE machine_id = wakes.machine_id AND thread_id = wakes.thread_id)
    ) AND json_extract(w.data, '$.startedBy.personId') IS NULL);
