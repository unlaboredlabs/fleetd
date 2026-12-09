-- One "Which profile for what" text replaces each profile's one-line note (Settings › Providers, `profiles_guide_set`):
-- the workspace's in `profile_guide` (one row), a bot's own in `project_settings.profile_guide` (NULL: it follows the
-- workspace's). The notes there are folded into the workspace's text, one line per profile, "<name>: <note>", the
-- default first, then by name; then the notes go.
CREATE TABLE profile_guide (id INTEGER PRIMARY KEY CHECK (id = 1), guide TEXT NOT NULL);
INSERT INTO profile_guide (id, guide)
  SELECT 1, COALESCE((SELECT group_concat(line, char(10)) FROM (
    SELECT name || ': ' || trim(note) AS line FROM profiles WHERE trim(note) != '' ORDER BY is_default DESC, name
  )), '');
ALTER TABLE profiles DROP COLUMN note;
ALTER TABLE project_settings ADD COLUMN profile_guide TEXT;
