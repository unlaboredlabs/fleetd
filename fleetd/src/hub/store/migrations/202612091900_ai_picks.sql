-- Settings › AI's two picks replace profiles as what a person sets (W1371): Leads and Agents, the workspace's and each
-- bot's own, each Auto (no row; a bot without a row follows the workspace's) or a model at a reasoning level (`model`
-- NULL: a bot's own Auto). Profiles stay as the rows a pick runs on, never shown. Nothing a person set is lost:
-- - the profile leads were marked to start on becomes the workspace's Leads pin; none marked, leads ran on the default,
--   so a default other than the shipped one (claude-opus-5-5 at high, fast off, whatever its name) pins Leads too;
-- - a default other than the shipped one becomes the workspace's Agents pin; the shipped one is Auto;
-- - a bot's own lead profile becomes its Leads pin, unless it is the one the workspace's leads ran on;
-- - Allowed profiles go: a bot that allowed exactly one besides the default gets that one as its Agents pin;
-- - each person's Runs on choice goes (claude_choices, model_choices): fleetd picks their plan, then the key.
-- Which profile for what moves to Instructions under "Models" at the hub's next start (projects/picks.ts
-- `moveGuides`), which writes the prompt files and clears `profile_guide` and `project_settings.profile_guide`.
CREATE TABLE ai_picks (
  machine_id TEXT NOT NULL, project_id TEXT NOT NULL, part TEXT NOT NULL CHECK (part IN ('leads', 'agents')),
  model TEXT, fast INTEGER NOT NULL DEFAULT 0, effort TEXT NOT NULL DEFAULT 'high',
  PRIMARY KEY (machine_id, project_id, part)
);
INSERT INTO ai_picks (machine_id, project_id, part, model, fast, effort)
  SELECT '', '', 'agents', model, fast, effort FROM profiles
  WHERE is_default = 1 AND NOT (model = 'claude-opus-5-5' AND effort = 'high' AND fast = 0);
INSERT INTO ai_picks (machine_id, project_id, part, model, fast, effort)
  SELECT '', '', 'leads', model, fast, effort FROM profiles
  WHERE id = COALESCE((SELECT id FROM profiles WHERE is_lead = 1), (SELECT id FROM profiles WHERE is_default = 1))
    AND (is_lead = 1 OR NOT (model = 'claude-opus-5-5' AND effort = 'high' AND fast = 0));
INSERT INTO ai_picks (machine_id, project_id, part, model, fast, effort)
  SELECT s.machine_id, s.project_id, 'leads', p.model, p.fast, p.effort
  FROM project_settings s JOIN profiles p ON p.id = s.lead_profile
  WHERE p.id != COALESCE((SELECT id FROM profiles WHERE is_lead = 1), (SELECT id FROM profiles WHERE is_default = 1));
INSERT INTO ai_picks (machine_id, project_id, part, model, fast, effort)
  SELECT a.machine_id, a.project_id, 'agents', p.model, p.fast, p.effort
  FROM project_profiles a JOIN profiles p ON p.id = a.profile_id
  WHERE p.is_default = 0 AND (SELECT count(*) FROM project_profiles b JOIN profiles q ON q.id = b.profile_id
                               WHERE b.machine_id = a.machine_id AND b.project_id = a.project_id AND q.is_default = 0) = 1;
DROP TABLE project_profiles;
UPDATE project_settings SET lead_profile = NULL WHERE lead_profile IS NOT NULL;
UPDATE profiles SET is_lead = 0 WHERE is_lead = 1;
DELETE FROM claude_choices;
DELETE FROM model_choices;
