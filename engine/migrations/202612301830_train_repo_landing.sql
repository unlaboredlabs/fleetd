-- How each repo's changes land (src/train/how_lands.ts): through pull requests, as without a row, or in fleetd without them.
-- The setting belongs to the repo, as its train does: every bot with the repo has the same one.
CREATE TABLE repo_landing (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo text NOT NULL,
  how text NOT NULL DEFAULT 'pull_requests',
  -- The person who chose it last, and when; null until one does.
  set_by text,
  set_ms bigint,
  -- What the repo's host said when it was last looked at (LandingLook in fleetd/hub/train/how_lands), and when that was.
  look jsonb,
  look_ms bigint,
  PRIMARY KEY (team_id, repo)
);
ALTER TABLE repo_landing ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON repo_landing USING (((team_id = (NULLIF(current_setting('fleetd.team'::text, true), ''::text))::uuid) AND ((SELECT fleetd_none_hidden() AS fleetd_none_hidden) OR (((SELECT (current_setting('fleetd.hidden'::text))::jsonb AS current_setting) ? ('repo:'::text || lower(repo))) IS NOT TRUE))))
  WITH CHECK (((team_id = (NULLIF(current_setting('fleetd.team'::text, true), ''::text))::uuid) AND ((SELECT fleetd_none_hidden() AS fleetd_none_hidden) OR (((SELECT (current_setting('fleetd.hidden'::text))::jsonb AS current_setting) ? ('repo:'::text || lower(repo))) IS NOT TRUE))));
GRANT SELECT, INSERT, UPDATE, DELETE ON repo_landing TO fleetd_service;
