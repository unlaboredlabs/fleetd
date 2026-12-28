-- When a base was last read to its end, so a commit found later landed after that; null until its next read.
ALTER TABLE landing_watch ADD COLUMN read_ms bigint;
