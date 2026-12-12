-- The newest end of the lead's session each owed answer was checked against (leads/owed.ts): an end mirrored while the
-- next turn ran, or while its machine was away, is still looked at once.
ALTER TABLE research_owed ADD COLUMN checked_seq INTEGER;
