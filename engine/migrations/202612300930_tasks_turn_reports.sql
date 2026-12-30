-- Earlier turns in the same report, kept apart from the current turn's full_result
-- so a delayed read from a machine can fill just the turn it belongs to.
ALTER TABLE tasks ADD COLUMN turn_reports jsonb;
