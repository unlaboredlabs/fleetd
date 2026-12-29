-- fleetd-migrate: steps
--
-- What `fleetd_hidden_places` answers, kept from one transaction to the next. Every transaction of a team whose viewer
-- doesn't see every limited bot asked it as it opened: six tables read and folded, a third of a millisecond for a
-- small team and three for one of fifty bots, each time. The answer changes only when one of those tables does, so it
-- is kept until then.
--
-- Nothing here goes by time. A team has a stamp (`hidden_stamps`), and a transaction that adds, deletes or moves a
-- row the places are read from takes a new one as it commits, in that same transaction: whoever sees the stamp sees
-- every change up to it and none after it. A kept answer (`hidden_kept`) names the stamp it was read under, and is
-- used only by a transaction that reads that very stamp in the same snapshot. One read under an older stamp is never
-- used again, whoever wrote it and whenever.
--
-- The limited bots a viewer doesn't see are not kept: who is on a bot, who is in the workspace and which bots are
-- limited are read by every transaction as before (`fleetd_hidden_bots`). A person taken off a bot, or a bot newly
-- limited, changes the bots asked for, and with them which answer is looked up.
--
-- What no trigger sees is not covered: TRUNCATE, which the service's role may not do, and a session that switches
-- triggers off (`session_replication_role`, a superuser's). A dump restored whole brings the stamps and the kept
-- answers with the rows they were read from.

-- step: a team's stamp, new with every change to what the places are read from
CREATE TABLE IF NOT EXISTS hidden_stamps (
  team_id uuid PRIMARY KEY DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  stamp uuid NOT NULL
);
ALTER TABLE hidden_stamps ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
-- step: the places hidden with `bots`, as read under `stamp` by the `fleetd_hidden_places` whose text hashes to `made_by`
-- `key` is the bots' hash, for a short index: the bots themselves are compared too.
CREATE TABLE IF NOT EXISTS hidden_kept (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  key bigint NOT NULL,
  bots text[] NOT NULL,
  stamp uuid NOT NULL,
  made_by bigint NOT NULL,
  places text NOT NULL,
  PRIMARY KEY (team_id, key)
);
ALTER TABLE hidden_kept ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
-- step
DO $$
DECLARE
  kept text;
BEGIN
  FOREACH kept IN ARRAY ARRAY['hidden_stamps', 'hidden_kept'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = kept::regclass) THEN
      EXECUTE format($p$CREATE POLICY team ON %I USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid)$p$, kept);
    END IF;
  END LOOP;
END
$$;
-- step
GRANT SELECT, INSERT, UPDATE, DELETE ON hidden_stamps, hidden_kept TO fleetd_service;

-- step: a transaction that changes what the places are read from knows it at once
-- Its own stamp comes only as it commits, so until then the stamp it reads is of the rows as they were: it reads the
-- places anew each time, and keeps nothing.
CREATE OR REPLACE FUNCTION fleetd_hidden_changing() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('fleetd.hidden_changing', '1', true);
  RETURN NULL;
END
$$;

-- step: and gives its team a new stamp as it commits, once
-- Deferred to the commit, so the stamp's row is held for no longer than the commit takes and after every other lock
-- the transaction wanted: two that change different rows never wait for each other in the middle of their work.
-- The row's own team is said for the write, whatever the session says by then: a migration goes team by team.
-- A team that went in this transaction has rows going with it, and gets none.
CREATE OR REPLACE FUNCTION fleetd_hidden_stamped() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  was text := coalesce(current_setting('fleetd.team', true), '');
  its uuid;
BEGIN
  FOREACH its IN ARRAY CASE TG_OP WHEN 'INSERT' THEN ARRAY[NEW.team_id] WHEN 'DELETE' THEN ARRAY[OLD.team_id] ELSE ARRAY[OLD.team_id, NEW.team_id] END LOOP
    CONTINUE WHEN coalesce(current_setting('fleetd.hidden_stamped', true), '') = its::text;
    PERFORM set_config('fleetd.team', its::text, true);
    INSERT INTO hidden_stamps (team_id, stamp) SELECT t.team_id, gen_random_uuid() FROM teams t WHERE t.team_id = its
      ON CONFLICT (team_id) DO UPDATE SET stamp = excluded.stamp;
    PERFORM set_config('fleetd.team', was, true);
    PERFORM set_config('fleetd.hidden_stamped', its::text, true);
  END LOOP;
  RETURN NULL;
END
$$;

-- step: on each table `fleetd_hidden_places` reads, for the columns it reads, with a short wait for its lock
-- Any statement that writes one of them says the transaction is changing them, whatever it wrote. The stamp is for a
-- row added or deleted, and for one whose column the function reads is another afterwards, whichever statement or
-- earlier trigger made it so: no list of the columns a statement sets is gone by.
-- test/hidden_kept.test.ts holds this list to the function's text: a table or a column it reads and this leaves out fails there.
DO $$
DECLARE
  each_one text[];
  moved text;
  since timestamptz;
BEGIN
  FOREACH each_one SLICE 1 IN ARRAY ARRAY[
    ['projects', 'machine_id, project_id'],
    ['repos', 'machine_id, project_id, checkout_machine_id, checkout_project_id, repo_key'],
    ['project_checkouts', 'bot_machine_id, bot_project_id, run_machine_id, node_project_id'],
    ['bot_places', 'bot_machine_id, bot_project_id, machine_id, folder, repo_key'],
    ['leads', 'machine_id, project_id'],
    ['workstreams', 'machine_id, project_id']] LOOP
    moved := (SELECT string_agg(format('OLD.%1$s IS DISTINCT FROM NEW.%1$s', trim(c)), ' OR ') FROM unnest(string_to_array('team_id, ' || each_one[2], ',')) c);
    since := clock_timestamp();
    LOOP
      BEGIN
        PERFORM set_config('lock_timeout', '100ms', true);
        EXECUTE format('DROP TRIGGER IF EXISTS hidden_changing ON %1$I; DROP TRIGGER IF EXISTS hidden_stamped_rows ON %1$I; DROP TRIGGER IF EXISTS hidden_stamped_moves ON %1$I', each_one[1]);
        EXECUTE format('CREATE TRIGGER hidden_changing BEFORE INSERT OR DELETE OR UPDATE ON %1$I FOR EACH STATEMENT EXECUTE FUNCTION fleetd_hidden_changing()', each_one[1]);
        EXECUTE format('CREATE CONSTRAINT TRIGGER hidden_stamped_rows AFTER INSERT OR DELETE ON %1$I DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fleetd_hidden_stamped()', each_one[1]);
        EXECUTE format('CREATE CONSTRAINT TRIGGER hidden_stamped_moves AFTER UPDATE ON %1$I DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (%2$s) EXECUTE FUNCTION fleetd_hidden_stamped()', each_one[1], moved);
        EXIT;
      EXCEPTION WHEN lock_not_available THEN
        IF clock_timestamp() > since + interval '10 minutes' THEN RAISE; END IF;
        PERFORM pg_sleep(least(0.1 + extract(epoch FROM clock_timestamp() - since) / 2, 4) * (0.75 + random() / 2));
      END;
    END LOOP;
    COMMIT;
  END LOOP;
END
$$;

-- step: the limited bots `viewer` doesn't see, in order; none when it sees every bot
-- As `fleetd_hidden` read them until now (migrations/202612281200_frame_bot_rows.sql), and on every call still.
CREATE OR REPLACE FUNCTION fleetd_hidden_bots(team uuid, viewer jsonb) RETURNS text[] LANGUAGE plpgsql STABLE AS $$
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
  RETURN ARRAY(
    SELECT l.machine_id || '/' || l.project_id FROM bot_limits l WHERE l.team_id = team AND (l.machine_id || '/' || l.project_id = ANY (seen)) IS NOT TRUE ORDER BY 1);
END
$$;

-- step: what is hidden from `viewer`, from the kept answer when one holds, and what to keep when none did
-- Stable, so the bots, the stamp, the kept answer and, without one, the rows are all read in the caller's one
-- snapshot. `stamp` is given only with places just read that may be kept under it: not when they were kept already,
-- when the team has no stamp yet, when this transaction changed the rows itself, or when the session is another team's.
CREATE OR REPLACE FUNCTION fleetd_hidden_read(team uuid, viewer jsonb, OUT places text, OUT bots text[], OUT stamp uuid, OUT made_by bigint) LANGUAGE plpgsql STABLE AS $$
DECLARE
  found uuid;
BEGIN
  bots := fleetd_hidden_bots(team, viewer);
  IF bots = '{}' THEN
    places := '{}';
    RETURN;
  END IF;
  IF nullif(current_setting('fleetd.team', true), '') = team::text AND coalesce(current_setting('fleetd.hidden_changing', true), '') <> '1' THEN
    -- Looked up by name each time: a plan made before the function was dropped and made again would hold the old one.
    made_by := (SELECT hashtextextended(p.prosrc, 0) FROM pg_proc p WHERE p.oid = to_regprocedure('fleetd_hidden_places(uuid, text[])'));
    SELECT s.stamp, k.places INTO found, places FROM hidden_stamps s
      LEFT JOIN hidden_kept k ON k.team_id = s.team_id AND k.key = hashtextextended(array_to_string(fleetd_hidden_read.bots, ' '), 0)
        AND k.bots = fleetd_hidden_read.bots AND k.stamp = s.stamp AND k.made_by = fleetd_hidden_read.made_by
      WHERE s.team_id = team;
  END IF;
  IF places IS NULL THEN
    places := fleetd_hidden_places(team, bots)::text;
    IF made_by IS NOT NULL THEN
      stamp := found;
    END IF;
  END IF;
END
$$;

-- step: as it was asked until now, by whoever asks in the middle of a transaction: it reads a kept answer and keeps none
CREATE OR REPLACE FUNCTION fleetd_hidden(team uuid, viewer jsonb) RETURNS text LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN (SELECT r.places FROM fleetd_hidden_read(team, viewer) r);
END
$$;

-- step: as a transaction opens (src/db.ts): the same answer, kept for the next one when it had to be read
-- It never waits. Whoever writes a kept answer holds its lock to the end of their transaction, and one who doesn't get
-- it leaves the keeping to them. Answers read under another stamp go with it: they are never used again. A
-- transaction that may not write keeps nothing.
CREATE OR REPLACE FUNCTION fleetd_hidden_keep(team uuid, viewer jsonb) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  r record;
  lock text := 'fleetd.hidden ' || team || ' ';
BEGIN
  SELECT * INTO r FROM fleetd_hidden_read(team, viewer);
  IF r.stamp IS NOT NULL AND current_setting('transaction_read_only') = 'off' AND pg_try_advisory_xact_lock(hashtextextended(lock || hashtextextended(array_to_string(r.bots, ' '), 0), 0)) THEN
    INSERT INTO hidden_kept (team_id, key, bots, stamp, made_by, places)
      VALUES (team, hashtextextended(array_to_string(r.bots, ' '), 0), r.bots, r.stamp, r.made_by, r.places)
      ON CONFLICT (team_id, key) DO UPDATE SET bots = excluded.bots, stamp = excluded.stamp, made_by = excluded.made_by, places = excluded.places;
    DELETE FROM hidden_kept k WHERE k.team_id = team AND k.stamp <> r.stamp AND pg_try_advisory_xact_lock(hashtextextended(lock || k.key, 0));
  END IF;
  RETURN r.places;
END
$$;
