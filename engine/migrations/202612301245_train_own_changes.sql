-- The changes that land without a pull request (src/train/own.ts): what a git host keeps of a pull request, for one that
-- has none. The change's row on the train (`changes`) is the same for both and points here by its number.
CREATE TABLE own_changes (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo text NOT NULL,
  -- As in changes.pr_number: C12 is 1000000012.
  number bigint NOT NULL CHECK (number > 1000000000),
  branch text NOT NULL,
  base text NOT NULL,
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  -- The agent that handed it in.
  task_id text,
  draft boolean NOT NULL DEFAULT false,
  labels text[] NOT NULL DEFAULT '{}',
  -- The branch's newest commit seen; the commit made of it that would land, and the one of the base that stands on.
  tip text,
  landing_sha text,
  landing_base text,
  -- Every commit the base was asked to move to, written before it was asked: whether it landed is then git's to say.
  tried text[] NOT NULL DEFAULT '{}',
  landed_sha text,
  created_ms bigint NOT NULL,
  -- When it landed or was withdrawn.
  closed_ms bigint,
  PRIMARY KEY (team_id, repo, number)
);
-- A withdrawn change keeps its number if the branch is handed in again.
CREATE UNIQUE INDEX own_changes_unlanded ON own_changes (team_id, repo, branch) WHERE landed_sha IS NULL;
ALTER TABLE own_changes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON own_changes USING (((team_id = (NULLIF(current_setting('fleetd.team'::text, true), ''::text))::uuid) AND ((SELECT fleetd_none_hidden() AS fleetd_none_hidden) OR (((SELECT (current_setting('fleetd.hidden'::text))::jsonb AS current_setting) ? ('repo:'::text || lower(repo))) IS NOT TRUE))))
  WITH CHECK (((team_id = (NULLIF(current_setting('fleetd.team'::text, true), ''::text))::uuid) AND ((SELECT fleetd_none_hidden() AS fleetd_none_hidden) OR (((SELECT (current_setting('fleetd.hidden'::text))::jsonb AS current_setting) ? ('repo:'::text || lower(repo))) IS NOT TRUE))));
GRANT SELECT, INSERT, UPDATE, DELETE ON own_changes TO fleetd_service;
