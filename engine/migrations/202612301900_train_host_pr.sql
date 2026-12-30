-- Optional GitHub draft of a change that still lands in fleetd. The marker lets
-- the train find a draft if GitHub received the request but its answer was lost.
ALTER TABLE own_changes
  ADD COLUMN host_marker uuid,
  ADD COLUMN host_pr bigint,
  ADD COLUMN host_merged_by jsonb,
  ADD COLUMN host_closed boolean NOT NULL DEFAULT false,
  ADD COLUMN host_hold boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX own_changes_host_pr ON own_changes (team_id, repo, host_pr) WHERE host_pr IS NOT NULL;
