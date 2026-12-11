-- A bot's "Check changes on screens before merge" switch (`project_settings_set` proofByUse): 1 is on; NULL, the
-- default, is off. While it is off its lead writes no user steps into briefs and nothing runs them.
ALTER TABLE project_settings ADD COLUMN proof_by_use INTEGER;
