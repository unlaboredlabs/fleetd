-- GitHub's rate limit that ended the last read of an installation, until when: each instance says so of one never read,
-- whichever of them asked.
ALTER TABLE github_installations ADD COLUMN limited_until_ms bigint;
