-- A bot's second opinion is a model pick, as Settings › AI's are: the profile a person picked for its review
-- panel's second opinion becomes that profile's model, fast mode and reasoning level. NULL model: fleetd picks it.
ALTER TABLE project_settings ADD COLUMN review_second_model TEXT;
ALTER TABLE project_settings ADD COLUMN review_second_fast INTEGER NOT NULL DEFAULT 0;
ALTER TABLE project_settings ADD COLUMN review_second_effort TEXT;
UPDATE project_settings SET
  review_second_model = (SELECT model FROM profiles WHERE name = project_settings.review_second),
  review_second_fast = COALESCE((SELECT fast FROM profiles WHERE name = project_settings.review_second), 0),
  review_second_effort = (SELECT effort FROM profiles WHERE name = project_settings.review_second)
  WHERE review_second IS NOT NULL;
UPDATE project_settings SET review_second = NULL WHERE review_second IS NOT NULL;
