-- A replacement writer can inherit a merge wait alongside its own CI wait, or vice versa.
ALTER TABLE ci_waits RENAME TO old_ci_waits;
CREATE TABLE ci_waits (
  task_id TEXT NOT NULL,
  url TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  errors INTEGER NOT NULL DEFAULT 0,
  merged TEXT
);
CREATE UNIQUE INDEX ci_wait_kind ON ci_waits (task_id, url, (merged IS NOT NULL));
INSERT INTO ci_waits (task_id, url, created_ms, errors, merged)
  SELECT task_id, url, created_ms, errors, merged FROM old_ci_waits;
DROP TABLE old_ci_waits;
