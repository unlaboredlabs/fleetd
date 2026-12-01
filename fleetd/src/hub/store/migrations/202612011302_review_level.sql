-- How deeply the train reviews a bot's PRs (`project_settings_set` review, hub/reviews/level.ts): 'standard', one
-- reviewer on every PR; 'thorough', the panel on every PR; or NULL, auto, the default for a bot made from now on: the
-- panel on the PRs the train finds risky. `review_second` is the profile a person picked for the panel's second
-- opinion; NULL, fleetd picks it. Every bot this workspace already has keeps today's single reviewer, so nothing changes
-- under anyone until a person picks Auto or Thorough.
ALTER TABLE project_settings ADD COLUMN review_level TEXT;
ALTER TABLE project_settings ADD COLUMN review_second TEXT;
INSERT INTO project_settings (machine_id, project_id) SELECT machine_id, project_id FROM projects WHERE true
  ON CONFLICT (machine_id, project_id) DO NOTHING;
UPDATE project_settings SET review_level = 'standard';
