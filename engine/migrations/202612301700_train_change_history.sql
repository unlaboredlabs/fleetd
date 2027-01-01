-- One timeline per change, including the review and check evidence used for a landing.
CREATE TABLE change_history (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo text NOT NULL,
  number bigint NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  data jsonb NOT NULL,
  PRIMARY KEY (team_id, repo, number, seq)
);
ALTER TABLE change_history ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON change_history USING (((team_id = (NULLIF(current_setting('fleetd.team'::text, true), ''::text))::uuid) AND ((SELECT fleetd_none_hidden() AS fleetd_none_hidden) OR (((SELECT (current_setting('fleetd.hidden'::text))::jsonb AS current_setting) ? ('repo:'::text || lower(repo))) IS NOT TRUE))))
  WITH CHECK (((team_id = (NULLIF(current_setting('fleetd.team'::text, true), ''::text))::uuid) AND ((SELECT fleetd_none_hidden() AS fleetd_none_hidden) OR (((SELECT (current_setting('fleetd.hidden'::text))::jsonb AS current_setting) ? ('repo:'::text || lower(repo))) IS NOT TRUE))));
GRANT SELECT, INSERT, UPDATE, DELETE ON change_history TO fleetd_service;
