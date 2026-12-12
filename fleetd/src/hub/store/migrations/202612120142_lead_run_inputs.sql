-- The source of a dispatched lead input. Keep references, never the message or a cached permission.
CREATE TABLE lead_run_inputs (
  machine_id TEXT NOT NULL, project_id TEXT NOT NULL, thread_machine TEXT NOT NULL, thread_id TEXT NOT NULL,
  run_id TEXT NOT NULL, input TEXT NOT NULL,
  PRIMARY KEY (machine_id, project_id, thread_machine, thread_id, run_id)
) WITHOUT ROWID;

-- A run can use confirmation only for the definition that opened its order, never for a later edit.
ALTER TABLE workstreams ADD COLUMN automation_revision TEXT;
