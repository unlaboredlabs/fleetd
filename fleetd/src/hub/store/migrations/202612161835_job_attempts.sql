ALTER TABLE model_free_jobs ADD COLUMN attempt_ref TEXT;
UPDATE model_free_jobs SET attempt_ref = job_id;
CREATE UNIQUE INDEX model_free_jobs_attempt ON model_free_jobs(machine_id, project_id, attempt_ref);
ALTER TABLE model_free_jobs ADD COLUMN ack TEXT NOT NULL DEFAULT '{}';
