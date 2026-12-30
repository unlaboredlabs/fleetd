-- Conversations on changes that have no pull request. Writes serialize on the change, including the final check for holds.
CREATE TABLE change_threads (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo text NOT NULL,
  number bigint NOT NULL,
  thread_id text NOT NULL,
  revision text,
  data jsonb NOT NULL,
  PRIMARY KEY (team_id, repo, number, thread_id),
  FOREIGN KEY (team_id, repo, number) REFERENCES own_changes ON DELETE CASCADE
);
ALTER TABLE change_threads ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON change_threads USING (((team_id = (NULLIF(current_setting('fleetd.team'::text, true), ''::text))::uuid) AND ((SELECT fleetd_none_hidden() AS fleetd_none_hidden) OR (((SELECT (current_setting('fleetd.hidden'::text))::jsonb AS current_setting) ? ('repo:'::text || lower(repo))) IS NOT TRUE))))
  WITH CHECK (((team_id = (NULLIF(current_setting('fleetd.team'::text, true), ''::text))::uuid) AND ((SELECT fleetd_none_hidden() AS fleetd_none_hidden) OR (((SELECT (current_setting('fleetd.hidden'::text))::jsonb AS current_setting) ? ('repo:'::text || lower(repo))) IS NOT TRUE))));
GRANT SELECT, INSERT, UPDATE, DELETE ON change_threads TO fleetd_service;
