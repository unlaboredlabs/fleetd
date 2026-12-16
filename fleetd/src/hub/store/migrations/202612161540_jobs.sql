-- Model-free job outcomes and outstanding computer releases. No scripts, inputs or credentials.
CREATE TABLE model_free_jobs (
    job_id TEXT PRIMARY KEY,
    machine_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    size TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('starting', 'running', 'succeeded', 'failed', 'timed_out', 'cancelled')),
    created_at TEXT NOT NULL,
    deadline_ms INTEGER NOT NULL,
    started_at TEXT,
    stopped_at TEXT,
    exit_code INTEGER,
    output_tail TEXT NOT NULL DEFAULT '',
    cost_usd REAL,
    released INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX model_free_jobs_recent ON model_free_jobs(machine_id, project_id, created_at DESC);
CREATE INDEX model_free_jobs_live ON model_free_jobs(deadline_ms) WHERE released = 0;
