-- Joined inputs of the running turn, so Stop can identify them before the node reconnects after a hub restart.
ALTER TABLE threads ADD COLUMN turn_run_ids TEXT;
