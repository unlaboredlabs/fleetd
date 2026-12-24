-- Who archived a bot (`people.person_id`), for its chat to say so in place of the message field. None for a bot
-- archived before, or by its lead.
ALTER TABLE project_settings ADD COLUMN archived_by TEXT;
