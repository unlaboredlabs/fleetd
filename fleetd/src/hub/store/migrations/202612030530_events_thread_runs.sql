-- Threads' runs as the event log bounds them: a lead's (hub/leads/requested.ts runWindow, hub/chat/about.ts runAt and
-- turnOrders), an agent's or a session's end (tasks, executor/turn.ts, memory/refresh.ts), and how long a thread was
-- busy (hub/time/project.ts busyMs). Each read looked for a thread's run starts or ends, or a project's wakes, through
-- every event of those types the log keeps (busyMs: every event of the last six hours), json_extract'ing each row's
-- data. Every lead chat message, every card in requests_list and every wake the time projector folds reads them, so on
-- a busy month's log each took hundreds of milliseconds, and the projector's catch-up held the hub for seconds. Partial indexes, so only those few event types are kept in
-- them; the queries' type terms match these WHERE clauses word for word, which is what lets SQLite use them.
CREATE INDEX events_thread_ends ON events (machine_id, json_extract(data, '$.threadId'), seq, created_ms)
  WHERE type IN ('thread.completed', 'thread.failed', 'thread.interrupted', 'thread.usage_limited');
CREATE INDEX events_lead_woken ON events (machine_id, json_extract(data, '$.projectId'), created_ms)
  WHERE type = 'lead.woken';
CREATE INDEX events_lead_started ON events (machine_id, json_extract(data, '$.projectId'))
  WHERE type = 'lead.started';
CREATE INDEX events_thread_runs ON events (machine_id, json_extract(data, '$.threadId'), created_ms)
  WHERE type IN ('thread.started', 'thread.completed', 'thread.failed', 'thread.interrupted', 'thread.usage_limited');
