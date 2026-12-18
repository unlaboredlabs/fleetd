-- Indexes for the hub's request paths:
-- 1. `events_thread_ends_by_thread`: `hub/leads/requested.ts` `runWindow` reads the latest two run ends of each lead
--    thread without a machine_id constraint; the existing `events_thread_ends` index leads with machine_id.
-- 2. `threads_watching_by_machine`: `hub/tasks/records.ts` `waitingDone` looks up threads with an active
--    `watchingUntil` without scanning every done task.
-- 3. `time_spans_by_project`: `hub/time/store.ts` `readMeta` filters by `(machine_id, project_id)` ordered by `id`.
-- 4. `time_spans_reviewer`: `hub/workspace_usage/read.ts` reads reviewer run spans (`role = 'reviewer' AND kind = 1`)
--    over the requested window without scanning every span in `time_spans`.
-- 5. `events_lead_started_thread`: `hub/leads/requested.ts` `runWindow` lists distinct lead thread IDs per project
--    without a temp B-tree for DISTINCT.
CREATE INDEX events_thread_ends_by_thread ON events (json_extract(data, '$.threadId'), seq DESC, created_ms)
  WHERE type IN ('thread.completed', 'thread.failed', 'thread.interrupted', 'thread.usage_limited');
CREATE INDEX threads_watching_by_machine ON threads (machine_id, thread_id)
  WHERE json_valid(data) AND json_extract(data, '$.watchingUntil') IS NOT NULL;
CREATE INDEX time_spans_by_project ON time_spans (machine_id, project_id, id)
  WHERE project_id IS NOT NULL;
CREATE INDEX time_spans_reviewer ON time_spans (start_ms)
  WHERE role = 'reviewer' AND kind = 1;
CREATE INDEX events_lead_started_thread ON events (machine_id, json_extract(data, '$.projectId'), json_extract(data, '$.threadId'))
  WHERE type = 'lead.started';
