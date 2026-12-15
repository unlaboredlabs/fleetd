-- A Mac may still be removing a task's folder after the hub restarts. Hold starts until that Mac confirms completion.
CREATE TABLE mac_removals (machine_id TEXT PRIMARY KEY, task_id TEXT NOT NULL UNIQUE);
