-- A bot's cheap-helpers switch (`project_set` cheapHelpers): its writers may start Haiku helpers that look and report,
-- and its routine jobs (rebases, conflict fixes, repeat reviews, PR text) start on Sonnet and climb to Opus on a
-- failure. NULL and 0 are off, the default; 1 is on.
ALTER TABLE project_settings ADD COLUMN cheap_helpers INTEGER;
