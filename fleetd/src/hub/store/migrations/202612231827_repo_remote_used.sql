-- What git on the bot's machine made of its repo's origin (`insteadOf`) when `remote_url` was read, always written with
-- it: a move clones from here when `remote_url` can't be cloned and both are surely the same repo.
ALTER TABLE repos ADD COLUMN remote_used TEXT;
