-- A Monitor taken by the service has a deadline job. A CI pass and the deadline
-- both claim this same wait before waking the task. An ordinary wait_ci has none.
ALTER TABLE ci_waits ADD COLUMN monitor_job uuid;
