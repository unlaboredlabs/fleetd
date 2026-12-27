-- Bots limited to chosen people. A bot with no row in bot_limits is open to everyone in the workspace, as every bot is
-- until someone limits it.

-- The bots limited to chosen people. A row stays when its bot is deleted, since what is kept of the bot (its usage, its
-- lines in the audit log) stays limited too, and goes when the bot is opened to everyone. It references no project for that.
CREATE TABLE bot_limits (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  limited_by text NOT NULL,
  limited_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE bot_limits ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON bot_limits USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON bot_limits TO fleetd_service;

-- The people on each limited bot. An open bot has none.
CREATE TABLE bot_people (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  person_id text NOT NULL,
  added_by text NOT NULL,
  added_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id, person_id),
  FOREIGN KEY (team_id, machine_id, project_id) REFERENCES bot_limits ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY (team_id, person_id) REFERENCES people ON DELETE CASCADE
);
-- A person's bots, which every transaction of theirs asks for once a bot is limited.
CREATE INDEX bot_people_by_person ON bot_people (team_id, person_id);
ALTER TABLE bot_people ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON bot_people USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON bot_people TO fleetd_service;

-- The limited bots `viewer` doesn't see, as a JSON object's text with a key `<machine>/<project>` for each: '{}' when it
-- sees every bot. `viewer` is what src/viewer.ts makes. One it doesn't know, and none at all, sees no limited bot.
-- A person counts on a bot only while they are in the workspace. A limited bot sees another when all of its own people
-- are on that one too, and none but itself while it has nobody.
CREATE FUNCTION fleetd_hidden(team uuid, viewer jsonb) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE
  own text[];
  seen text[] := '{}';
  itself text := viewer ->> 'bot';
BEGIN
  IF viewer ->> 'kind' = 'system' OR NOT EXISTS (SELECT 1 FROM bot_limits l WHERE l.team_id = team) THEN
    RETURN '{}';
  END IF;
  IF viewer ->> 'kind' = 'person' THEN
    seen := ARRAY(
      SELECT b.machine_id || '/' || b.project_id FROM bot_people b JOIN people p USING (team_id, person_id)
      WHERE b.team_id = team AND b.person_id = viewer ->> 'person' AND p.removed_ms IS NULL);
  ELSIF viewer ->> 'kind' = 'bot' THEN
    own := ARRAY(
      SELECT b.person_id FROM bot_people b JOIN people p USING (team_id, person_id)
      WHERE b.team_id = team AND b.machine_id = split_part(itself, '/', 1) AND b.project_id = substr(itself, strpos(itself, '/') + 1) AND p.removed_ms IS NULL);
    seen := ARRAY[itself];
    IF own <> '{}' THEN
      seen := seen || ARRAY(
        SELECT b.machine_id || '/' || b.project_id FROM unnest(own) AS mine(id) JOIN bot_people b ON b.team_id = team AND b.person_id = mine.id
        GROUP BY 1 HAVING count(*) = cardinality(own));
    END IF;
  ELSIF viewer ->> 'kind' = 'connector' AND jsonb_typeof(viewer -> 'ticked') = 'array' THEN
    seen := ARRAY(
      SELECT t.bot FROM jsonb_to_recordset(viewer -> 'ticked') AS t(bot text, by text)
      JOIN bot_people b ON b.team_id = team AND b.machine_id || '/' || b.project_id = t.bot AND b.person_id = t.by
      JOIN people p USING (team_id, person_id) WHERE p.removed_ms IS NULL);
  END IF;
  RETURN (
    SELECT coalesce(jsonb_object_agg(l.machine_id || '/' || l.project_id, true), '{}')::text FROM bot_limits l
    WHERE l.team_id = team AND (l.machine_id || '/' || l.project_id = ANY (seen)) IS NOT TRUE);
END
$$;
