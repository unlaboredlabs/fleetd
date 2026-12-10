-- Indexes for Settings › Workspace › Usage (`workspace_usage`):
-- 1. `time_spans_review_runs`: covering partial index on reviewer run spans (`role = 'reviewer' AND kind = 1`) so
--    90-day Review cost reads touch only compact index leaves instead of scanning `time_spans` or chasing random rows.
-- 2. `time_rollups_working`: partial covering index on working-time rows so fleet/project/order rollups read only
--    working spans without touching table pages.
CREATE INDEX IF NOT EXISTS time_spans_review_runs
  ON time_spans (start_ms, end_ms, profile, extra)
  WHERE role = 'reviewer' AND kind = 1;

CREATE INDEX IF NOT EXISTS time_rollups_working
  ON time_rollups (scope, day, scope_id, ms)
  WHERE cat IN (0, 1, 2) AND kind NOT IN (1, 20, 21, 25);
