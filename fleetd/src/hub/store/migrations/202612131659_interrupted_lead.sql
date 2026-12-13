-- A provider recovery waiting for its wake, by the failed run. An empty string means it was handled.
ALTER TABLE lead_run_inputs ADD COLUMN recovery TEXT;
CREATE INDEX pending_lead_recovery ON lead_run_inputs(thread_machine, thread_id) WHERE recovery > '';
