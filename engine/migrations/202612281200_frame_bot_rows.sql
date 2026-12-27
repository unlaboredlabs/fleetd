-- fleetd-migrate: steps
-- not additive: the row rules need `fleetd.hidden` in every transaction of a team, which the release before sets already
--
-- A transaction reads and writes no row of a bot its viewer doesn't see. Each table's rule is its class's in
-- src/row_rules.ts, which src/schema_check.ts holds the live policies to; a table about no bot keeps the team's alone.
--
-- Nothing is hidden while no bot is limited, and then the rule is one comparison a statement. A fleetd from before
-- src/viewer.ts says nothing of the hidden bots, and gets an error and no row from every table with a rule: where more
-- than one instance runs, the deploy sees to it that none of those is left.

-- step: what an id like `T12` numbers, null for any other text
CREATE OR REPLACE FUNCTION fleetd_number(id text) RETURNS bigint LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN id ~ '^[A-Z][0-9]{1,18}$' THEN substr(id, 2)::bigint END
$$;

-- step: whether the viewer sees every bot, which each rule asks first, once a statement
-- What the transaction didn't say is an error with a name of its own, and never "none": a setting that was never set, or
-- the empty one a transaction leaves behind on its connection. Nothing is set on the function, so Postgres puts its body in
-- the statement's place of it. ../src/row_rules_switch.ts is what replaces it.
CREATE OR REPLACE FUNCTION fleetd_none_hidden() RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT coalesce(nullif(current_setting('fleetd.hidden', true), ''), current_setting('fleetd.hidden is missing')) = '{}'
$$;

-- step: whether the rules are on: a transaction that hides a bot is told so
CREATE OR REPLACE FUNCTION fleetd_row_rules_on() RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE
  was text := coalesce(current_setting('fleetd.hidden', true), '');
  rules boolean;
BEGIN
  PERFORM set_config('fleetd.hidden', '{"a/b":true}', true);
  rules := NOT fleetd_none_hidden();
  PERFORM set_config('fleetd.hidden', was, true);
  RETURN rules;
END
$$;

-- step: no bot is limited while the rules are off: nothing would hold the limit
CREATE OR REPLACE FUNCTION bot_limits_need_rules() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT fleetd_row_rules_on() THEN
    RAISE EXCEPTION 'the row rules are off: no bot can be limited until they are on again';
  END IF;
  RETURN NULL;
END
$$;
-- step
CREATE OR REPLACE TRIGGER bot_limits_need_rules BEFORE INSERT ON bot_limits FOR EACH STATEMENT EXECUTE FUNCTION bot_limits_need_rules();

-- step: whether the viewer sees the work a row is of, where its folder alone doesn't say: by its session, agent or order
-- Each is looked up under its own table's rule. A function, so that a statement on a table whose rule asks it only for a
-- row without a folder, or in one that bots share, plans none of these lookups.
CREATE OR REPLACE FUNCTION fleetd_work_seen(machine text, folder text, thread text, agent text, work_order text) RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN current_setting('fleetd.hidden')::jsonb -> ('~' || folder) -> machine = 'true' THEN true
    WHEN coalesce(thread, agent, work_order) IS NULL THEN folder IS NULL OR current_setting('fleetd.hidden')::jsonb -> ('~' || folder) ? machine IS TRUE
    ELSE EXISTS (SELECT 1 FROM tasks WHERE thread_id = thread) OR EXISTS (SELECT 1 FROM leads WHERE thread_id = thread)
      OR EXISTS (SELECT 1 FROM task_threads WHERE thread_id = thread) OR EXISTS (SELECT 1 FROM lead_run_inputs i WHERE i.thread_id = thread)
      OR EXISTS (SELECT 1 FROM tasks WHERE n = fleetd_number(agent)) OR EXISTS (SELECT 1 FROM workstreams WHERE n = fleetd_number(work_order))
      OR CASE WHEN folder IS NULL THEN EXISTS (SELECT 1 FROM threads t WHERE t.machine_id = machine AND t.thread_id = thread) ELSE false END
  END
$$;

-- step: where each bot works and ever worked: the folders it had, on which computer, and the repositories in them
-- `repos`, `project_checkouts` and `projects` say where a bot works now, and lose a row when a repository is taken out, a
-- computer is removed or a bot is moved or deleted. What was done there is kept, and stays that bot's. A row here goes
-- with the workspace alone. Without a folder it is a repository the bot worked on; the bot `''/''` is one nobody can tell.
CREATE TABLE IF NOT EXISTS bot_places (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  bot_machine_id text NOT NULL,
  bot_project_id text NOT NULL,
  machine_id text NOT NULL DEFAULT '',
  folder text NOT NULL DEFAULT '',
  repo_key text NOT NULL DEFAULT '',
  PRIMARY KEY (team_id, bot_machine_id, bot_project_id, machine_id, folder, repo_key)
);
-- step
ALTER TABLE bot_places ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
-- step
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'bot_places'::regclass) THEN
    CREATE POLICY team ON bot_places USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
  END IF;
END
$$;
-- step
GRANT SELECT, INSERT, UPDATE, DELETE ON bot_places TO fleetd_service;

-- step: every change of where a bot works adds to them
CREATE OR REPLACE FUNCTION bot_places_kept() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'repos' THEN
    INSERT INTO bot_places (team_id, bot_machine_id, bot_project_id, machine_id, folder, repo_key)
      VALUES (NEW.team_id, NEW.machine_id, NEW.project_id, NEW.checkout_machine_id, NEW.checkout_project_id, lower(coalesce(NEW.repo_key, ''))) ON CONFLICT DO NOTHING;
  ELSIF TG_TABLE_NAME = 'project_checkouts' THEN
    INSERT INTO bot_places (team_id, bot_machine_id, bot_project_id, machine_id, folder)
      VALUES (NEW.team_id, NEW.bot_machine_id, NEW.bot_project_id, NEW.run_machine_id, NEW.node_project_id) ON CONFLICT DO NOTHING;
  ELSIF (NEW.machine_id, NEW.project_id) <> (OLD.machine_id, OLD.project_id) THEN
    -- The bot moved: its places are the moved bot's, and the folder it had itself is one of them.
    INSERT INTO bot_places (team_id, bot_machine_id, bot_project_id, machine_id, folder, repo_key)
      SELECT p.team_id, NEW.machine_id, NEW.project_id, p.machine_id, p.folder, p.repo_key FROM bot_places p
        WHERE p.team_id = NEW.team_id AND p.bot_machine_id = OLD.machine_id AND p.bot_project_id = OLD.project_id
      UNION ALL SELECT NEW.team_id, NEW.machine_id, NEW.project_id, OLD.machine_id, OLD.project_id, '' ON CONFLICT DO NOTHING;
    DELETE FROM bot_places p WHERE p.team_id = NEW.team_id AND p.bot_machine_id = OLD.machine_id AND p.bot_project_id = OLD.project_id;
  END IF;
  RETURN NULL;
END
$$;
-- step: on each table alone, with a short wait for its lock, as the rules below
DO $$
DECLARE
  each_one text;
  since timestamptz;
BEGIN
  FOREACH each_one IN ARRAY ARRAY[
    'CREATE OR REPLACE TRIGGER bot_places_kept AFTER INSERT OR UPDATE OF machine_id, project_id, checkout_machine_id, checkout_project_id, repo_key ON repos FOR EACH ROW EXECUTE FUNCTION bot_places_kept();',
    'CREATE OR REPLACE TRIGGER bot_places_kept AFTER INSERT OR UPDATE OF bot_machine_id, bot_project_id, run_machine_id, node_project_id ON project_checkouts FOR EACH ROW EXECUTE FUNCTION bot_places_kept();',
    'CREATE OR REPLACE TRIGGER bot_places_kept AFTER UPDATE OF machine_id, project_id ON projects FOR EACH ROW EXECUTE FUNCTION bot_places_kept();'] LOOP
    since := clock_timestamp();
    LOOP
      BEGIN
        PERFORM set_config('lock_timeout', '100ms', true);
        EXECUTE each_one;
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

-- step: the places from before they were kept, from what is on record of the work: once here, and after an import
-- A folder with work of no bot anybody can name is `''/''`'s, and so is such a repository. A computer that was removed took
-- along what said who worked in its folders, so each of those is `''/''`'s beside the bots known by its id: work there
-- shows whose it was by itself, or is nobody's. Every read names the team: the role that migrates may be under no row rule.
CREATE OR REPLACE FUNCTION fleetd_bot_places_found(team uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  was text := coalesce(current_setting('fleetd.team', true), '');
  hid text := coalesce(current_setting('fleetd.hidden', true), '');
  source text;
  place record;
  known text[];
  bots text[];
  machines_there text[];
  names constant text := $r$CASE WHEN lower(repo) ~ '^[^/]+/[^/]+$' THEN 'github.com/' || lower(repo) ELSE lower(repo) END$r$;
BEGIN
  PERFORM set_config('fleetd.team', team::text, true), set_config('fleetd.hidden', '{}', true);
  INSERT INTO bot_places (team_id, bot_machine_id, bot_project_id, machine_id, folder, repo_key)
    SELECT team, machine_id, project_id, checkout_machine_id, checkout_project_id, lower(coalesce(repo_key, '')) FROM repos WHERE team_id = team
    UNION SELECT team, bot_machine_id, bot_project_id, run_machine_id, node_project_id, '' FROM project_checkouts WHERE team_id = team
    UNION SELECT team, machine_id, project_id, '', '', lower(repo_key) FROM work_projects WHERE team_id = team
    -- A lead's session from before its last, by the event of its start, which names its bot.
    UNION SELECT team, e.machine_id, e.project_id, t.machine_id, t.project_id, '' FROM events e JOIN threads t ON t.team_id = team AND t.thread_id = e.thread_id
      WHERE e.team_id = team AND e.type = 'lead.started' AND e.machine_id IS NOT NULL AND e.project_id IS NOT NULL AND (t.machine_id, t.project_id) <> (e.machine_id, e.project_id)
    ON CONFLICT DO NOTHING;
  -- The sessions a bot is on record for, and the folder each worked in: by its row, or by what it did once that is gone.
  INSERT INTO bot_places (team_id, bot_machine_id, bot_project_id, machine_id, folder)
    SELECT DISTINCT team, w.bot_machine, w.bot, w.machine, f.folder FROM (
      SELECT machine_id, project_id, data #>> '{threadRef,machineId}', thread_id FROM tasks WHERE team_id = team AND thread_id IS NOT NULL
      UNION SELECT k.machine_id, k.project_id, b.machine_id, b.thread_id FROM task_threads b JOIN tasks k ON k.team_id = team AND k.n = b.n WHERE b.team_id = team
      UNION SELECT machine_id, project_id, coalesce(thread_machine, machine_id), thread_id FROM leads WHERE team_id = team AND thread_id IS NOT NULL) w (bot_machine, bot, machine, thread),
    LATERAL (
      SELECT t.project_id FROM threads t WHERE t.team_id = team AND t.machine_id = w.machine AND t.thread_id = w.thread
      UNION (SELECT s.project_id FROM time_spans s WHERE s.team_id = team AND s.machine_id = w.machine AND s.thread_id = w.thread AND s.project_id IS NOT NULL LIMIT 1)
      UNION (SELECT e.project_id FROM events e WHERE e.team_id = team AND e.machine_id = w.machine AND e.thread_id = w.thread AND e.project_id IS NOT NULL LIMIT 1)) f (folder)
    WHERE f.folder <> '' AND (w.machine, f.folder) <> (w.bot_machine, w.bot)
    ON CONFLICT DO NOTHING;
  FOREACH source IN ARRAY ARRAY['changes', 'metric_project_repos'] LOOP
    EXECUTE format('INSERT INTO bot_places (team_id, bot_machine_id, bot_project_id, repo_key) SELECT DISTINCT $1, machine_id, project_id, %s FROM %I WHERE team_id = $1 ON CONFLICT DO NOTHING', names, source) USING team;
  END LOOP;
  -- Work is on record by its bot's id too, on whichever computer it ran.
  bots := ARRAY(SELECT machine_id || '/' || project_id FROM projects WHERE team_id = team UNION SELECT machine_id || '/' || project_id FROM project_erases WHERE team_id = team
    UNION SELECT machine_id || '/' || project_id FROM leads WHERE team_id = team UNION SELECT machine_id || '/' || project_id FROM workstreams WHERE team_id = team
    UNION SELECT machine_id || '/' || project_id FROM tasks WHERE team_id = team);
  known := ARRAY(SELECT folder FROM bot_places WHERE team_id = team UNION SELECT substr(b, strpos(b, '/') + 1) FROM unnest(bots) b);
  machines_there := ARRAY(SELECT machine_id FROM machines WHERE team_id = team);
  -- Each folder of the kept tables once, by their index: they are the largest there are.
  FOREACH source IN ARRAY ARRAY['threads', 'events', 'time_spans', 'time_project_hours', 'time_project_days'] LOOP
    FOR place IN EXECUTE format($q$
      WITH RECURSIVE f(m, p) AS (
        (SELECT machine_id, project_id FROM %1$I WHERE team_id = $1 AND machine_id IS NOT NULL AND project_id IS NOT NULL ORDER BY machine_id, project_id LIMIT 1)
        UNION ALL SELECT n.machine_id, n.project_id FROM f, LATERAL (
          SELECT machine_id, project_id FROM %1$I WHERE team_id = $1 AND project_id IS NOT NULL AND (machine_id, project_id) > (f.m, f.p) ORDER BY machine_id, project_id LIMIT 1) n)
      SELECT m, p, m <> '' AND m <> ALL ($2) AS gone FROM f WHERE p <> ''$q$, source) USING team, machines_there LOOP
      INSERT INTO bot_places (team_id, bot_machine_id, bot_project_id, machine_id, folder)
        SELECT team, '', '', place.m, place.p WHERE place.gone OR place.p <> ALL (known)
        UNION SELECT team, split_part(b, '/', 1), place.p, place.m, place.p FROM unnest(bots) b WHERE place.gone AND substr(b, strpos(b, '/') + 1) = place.p
        ON CONFLICT DO NOTHING;
    END LOOP;
  END LOOP;
  EXECUTE format($q$INSERT INTO bot_places (team_id, bot_machine_id, bot_project_id, repo_key) SELECT $1, '', '', repo FROM (
      SELECT %s AS repo FROM metric_repos WHERE team_id = $1 UNION SELECT lower(repo_key) FROM landings WHERE team_id = $1 UNION SELECT lower(repo_key) FROM work_claims WHERE team_id = $1) known
    WHERE repo NOT IN (SELECT repo_key FROM bot_places WHERE team_id = $1) ON CONFLICT DO NOTHING$q$, names) USING team;
  PERFORM set_config('fleetd.team', was, true), set_config('fleetd.hidden', hid, true);
END
$$;
-- step
DO $$
DECLARE
  team uuid;
BEGIN
  FOREACH team IN ARRAY ARRAY(SELECT team_id FROM teams) LOOP
    PERFORM fleetd_bot_places_found(team);
    COMMIT;
  END LOOP;
END
$$;

-- step: what else the hidden bots are found by, beside `<machine>/<bot>`
-- `<machine>/<folder>`: a folder none but hidden bots work or worked in: their repositories' checkouts, on any computer.
-- `<folder>`: such a folder, or a hidden bot, where no other computer has one of that id which a seen bot works in.
-- `~<folder>`: an id that is both. Its computers where a seen bot works in it are in it: true when none but seen bots
-- ever did, false when the folder is a seen bot's own and a hidden one works or worked there too. `''` is among them when
-- no hidden bot has that id itself. For any other computer the folder says nothing, and the work must (`fleetd_work_seen`).
-- `repo:<name>`: a repository a hidden bot works or worked on and no seen one does now, by its key and, on GitHub, its name.
-- It reads its tables under their own rules, as one who sees every bot: the setting is the caller's again after it.
CREATE OR REPLACE FUNCTION fleetd_hidden_places(team uuid, bots text[]) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE
  was text := coalesce(current_setting('fleetd.hidden', true), '');
  there text[];
  places jsonb;
BEGIN
  PERFORM set_config('fleetd.hidden', '{}', true);
  there := ARRAY(SELECT machine_id || '/' || project_id FROM projects WHERE team_id = team);
  WITH said (machine, folder, bot, repo, own, now) AS MATERIALIZED (
    SELECT machine, folder, bot, repo, bot = machine || '/' || folder, now FROM (
      SELECT checkout_machine_id, checkout_project_id, machine_id || '/' || project_id, lower(repo_key), true FROM repos WHERE team_id = team
      UNION ALL SELECT run_machine_id, node_project_id, bot_machine_id || '/' || bot_project_id, NULL, true FROM project_checkouts WHERE team_id = team
      UNION ALL SELECT machine_id, folder, bot_machine_id || '/' || bot_project_id, nullif(repo_key, ''), false FROM bot_places WHERE team_id = team
      UNION ALL SELECT split_part(b, '/', 1), substr(b, strpos(b, '/') + 1), b, NULL, true FROM unnest(bots) b
      UNION ALL SELECT split_part(b, '/', 1), substr(b, strpos(b, '/') + 1), b, NULL, true FROM unnest(there) b) x (machine, folder, bot, repo, now)),
  -- A checkout another bot holds is on record as a project of its own too. That is no bot, and what it is said to do is
  -- its holders', unless it has worked as one, or stands alone: a bot of its own computer let it go, and is still there.
  lent AS (
    SELECT machine, folder, machine || '/' || folder AS bot FROM said s
    WHERE folder <> '' AND (machine || '/' || folder) <> ALL (bots) GROUP BY 1, 2
    HAVING bool_or(own) AND bool_or(NOT own)
      AND NOT (machine || '/' || folder = ANY (there)
        AND NOT bool_or(NOT own AND (now OR bot <> '/' AND NOT (starts_with(bot, machine || '/') AND bot = ANY (there)))))
      AND NOT EXISTS (SELECT 1 FROM leads l WHERE l.team_id = team AND l.machine_id = s.machine AND l.project_id = s.folder)
      AND NOT EXISTS (SELECT 1 FROM workstreams w WHERE w.team_id = team AND w.machine_id = s.machine AND w.project_id = s.folder)),
  held AS MATERIALIZED (
    SELECT s.machine, s.folder, s.repo, s.now, s.own AND l.bot IS NULL AS own, coalesce(h.bot, s.bot) <> ALL (bots || '/'::text) AS seen
    FROM said s LEFT JOIN lent l ON l.bot = s.bot LEFT JOIN said h ON h.machine = l.machine AND h.folder = l.folder AND NOT h.own),
  folders AS (
    SELECT machine, folder, bool_and(seen) AS all_seen, bool_or(seen) AS any_seen, bool_or(seen AND own) AS own_seen, bool_or(own AND NOT seen) AS is_hidden
    FROM held WHERE folder <> '' GROUP BY 1, 2),
  ids AS (
    SELECT folder, bool_or(any_seen) AS shared,
      coalesce(jsonb_object_agg(machine, all_seen) FILTER (WHERE all_seen OR own_seen), '{}') || CASE WHEN bool_or(is_hidden) THEN '{}' ELSE '{"": true}'::jsonb END AS seen
    FROM folders GROUP BY 1 HAVING NOT bool_and(all_seen)),
  names AS (SELECT repo FROM held WHERE repo IS NOT NULL GROUP BY 1 HAVING bool_or(NOT seen) AND NOT bool_or(seen AND now))
  SELECT coalesce(jsonb_object_agg(k, v), '{}') INTO places FROM (
    SELECT unnest(bots) AS k, 'true'::jsonb AS v
    UNION ALL SELECT machine || '/' || folder, 'true' FROM folders WHERE NOT any_seen
    UNION ALL SELECT folder, 'true' FROM ids WHERE NOT shared
    UNION ALL SELECT '~' || folder, seen FROM ids WHERE shared
    UNION ALL SELECT 'repo:' || repo, 'true' FROM names
    UNION ALL SELECT 'repo:' || substr(repo, 12), 'true' FROM names WHERE starts_with(repo, 'github.com/')) keys;
  PERFORM set_config('fleetd.hidden', was, true);
  RETURN places;
END
$$;

-- step
CREATE OR REPLACE FUNCTION fleetd_hidden(team uuid, viewer jsonb) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE
  own text[];
  seen text[] := '{}';
  hidden text[];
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
  hidden := ARRAY(
    SELECT l.machine_id || '/' || l.project_id FROM bot_limits l WHERE l.team_id = team AND (l.machine_id || '/' || l.project_id = ANY (seen)) IS NOT TRUE);
  RETURN CASE WHEN hidden = '{}' THEN '{}' ELSE fleetd_hidden_places(team, hidden)::text END;
END
$$;

-- step: the hours whose sums by folder leave out work that this viewer sees, so that it is counted from the work itself
-- Such a sum is of a folder that bots share, or of work without one. Nobody who sees every bot has any.
CREATE OR REPLACE FUNCTION fleetd_unsummed_hours(since bigint, until bigint, machine text) RETURNS SETOF bigint LANGUAGE plpgsql STABLE AS $$
DECLARE
  was text := current_setting('fleetd.hidden');
  hid jsonb := was;
  shared text[] := ARRAY(SELECT substr(k, 2) FROM jsonb_object_keys(hid) k WHERE starts_with(k, '~'));
BEGIN
  IF was = '{}' THEN
    RETURN;
  END IF;
  PERFORM set_config('fleetd.hidden', '{}', true);
  RETURN QUERY SELECT DISTINCT p.hour FROM time_project_hours p
    WHERE p.hour >= since AND p.hour < until AND (machine IS NULL OR p.machine_id = machine)
      AND (p.project_id = '' OR p.project_id = ANY (shared) AND hid -> ('~' || p.project_id) -> p.machine_id IS DISTINCT FROM 'true');
  PERFORM set_config('fleetd.hidden', was, true);
END
$$;

-- step: the lists of commands, by indexes that hold what the rule reads of each row too: they are read without the table
-- The new ones have names of their own, and the old ones go last: a try that stops midway keeps what it built. A build
-- that was cut off leaves an index of no use, which goes first.
DO $$
DECLARE
  half regclass;
  until timestamptz := clock_timestamp() + interval '10 minutes';
BEGIN
  FOR half IN SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid AND indexrelid IN (to_regclass('time_spans_commands_seen'), to_regclass('time_spans_project_commands_seen'), to_regclass('lead_run_inputs_by_thread')) LOOP
    LOOP
      BEGIN
        PERFORM set_config('lock_timeout', '100ms', true);
        EXECUTE format('DROP INDEX %s', half);
        EXIT;
      EXCEPTION WHEN lock_not_available THEN
        IF clock_timestamp() > until THEN RAISE; END IF;
        PERFORM pg_sleep(1 + random());
      END;
    END LOOP;
    COMMIT;
  END LOOP;
END
$$;
-- step
CREATE INDEX CONCURRENTLY IF NOT EXISTS time_spans_commands_seen ON time_spans (team_id, start_ms DESC)
  INCLUDE (id, kind, end_ms, thread_id, task_id, label_id, exit_code, status, machine_id, project_id, workstream_id) WHERE kind IN (10, 12, 17);
-- step
CREATE INDEX CONCURRENTLY IF NOT EXISTS time_spans_project_commands_seen ON time_spans (team_id, machine_id, project_id, start_ms DESC, id DESC)
  INCLUDE (kind, end_ms, thread_id, task_id, label_id, exit_code, status, workstream_id) WHERE project_id IS NOT NULL AND kind IN (10, 12, 17);
-- step: whose session of an earlier lead it was
CREATE INDEX CONCURRENTLY IF NOT EXISTS lead_run_inputs_by_thread ON lead_run_inputs (team_id, thread_id);
-- step
DROP INDEX CONCURRENTLY IF EXISTS time_spans_commands;
-- step
DROP INDEX CONCURRENTLY IF EXISTS time_spans_project_commands;

-- step: the searches, which read their words as the tables' owner and so say the rule themselves
CREATE OR REPLACE FUNCTION fleetd_chat_find(machine text, project text, q tsquery, before bigint, since bigint, until bigint, lim integer) RETURNS SETOF bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' SET enable_seqscan TO 'off' SET enable_indexscan TO 'off' SET plan_cache_mode TO 'force_custom_plan' AS $$
  select hits.n from (
    select w.team_id, w.n, w.seq + 0 as ord from chat_find_words w
    where w.team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid
      and ((select fleetd_none_hidden()) or ((select current_setting('fleetd.hidden')::jsonb) ? (w.machine_id || '/' || w.project_id)) is not true)
      and w.machine_id = machine and w.project_id = project and w.seq < before and w.created_ms >= since and w.created_ms < until and w.fts @@ q
    order by ord desc offset 0
  ) hits where not exists (
    select 1 from chat_messages m where m.team_id = hits.team_id and m.n = hits.n
      and (case
        when m.data -> 'item' is not null and m.data -> 'item' <> 'null'::jsonb then m.data #>> '{item,state}' = 'open' or (
          m.data #>> '{item,kind}' = 'command_approval' and m.data #> '{item,byPerson}' is not null) or (
          m.data #>> '{item,permission,preview,server}' = 'fleetd'
          and m.data #>> '{item,permission,preview,tool}' = 'project_propose'
          and strpos(m.data #>> '{item,permission,preview,input}', '"projectId":') > 0)
        when m.data -> 'vaultImport' is not null and m.data -> 'vaultImport' <> 'null'::jsonb then m.data #>> '{vaultImport,state}' = 'open'
        when m.data ->> 'stop' = 'true' then true
        when m.data ->> 'author' = 'system' then m.data #>> '{remembered,hold}' = 'waiting'
        else true
      end) is not true offset 0
  )
  order by hits.ord desc limit lim
$$;
-- step
CREATE OR REPLACE FUNCTION fleetd_chat_find_count(machine text, project text, q tsquery, before bigint, since bigint, until bigint, cap integer) RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' SET enable_seqscan TO 'off' SET enable_indexscan TO 'off' SET plan_cache_mode TO 'force_custom_plan' AS $$
  select count(*) from (
    select 1 from chat_find_words w
    join chat_messages m on m.team_id = w.team_id and m.n = w.n
    where w.team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid
      and ((select fleetd_none_hidden()) or ((select current_setting('fleetd.hidden')::jsonb) ? (w.machine_id || '/' || w.project_id)) is not true)
      and w.machine_id = machine and w.project_id = project and w.seq < before and w.created_ms >= since and w.created_ms < until and w.fts @@ q
      and (case
        when m.data -> 'item' is not null and m.data -> 'item' <> 'null'::jsonb then m.data #>> '{item,state}' = 'open'
        when m.data -> 'vaultImport' is not null and m.data -> 'vaultImport' <> 'null'::jsonb then m.data #>> '{vaultImport,state}' = 'open'
        when m.data ->> 'author' = 'system' then m.data #>> '{remembered,hold}' = 'waiting'
        else true
      end)
    limit cap
  ) x
$$;
-- step
CREATE OR REPLACE FUNCTION fleetd_chat_find_across(machines text[], projects text[], q tsquery, before bigint, lim integer) RETURNS SETOF bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' SET plan_cache_mode TO 'force_custom_plan' SET enable_seqscan TO 'off' SET enable_indexscan TO 'off' AS $$
  select hits.n from (
    select w.team_id, w.n, w.n + 0 as ord from chat_find_words w
    where w.team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid
      and ((select fleetd_none_hidden()) or ((select current_setting('fleetd.hidden')::jsonb) ? (w.machine_id || '/' || w.project_id)) is not true) and w.n < before and w.fts @@ q
      and (w.machine_id, w.project_id) in (select b.m, b.p from unnest(machines, projects) as b(m, p))
    order by ord desc offset 0
  ) hits where not exists (
    select 1 from chat_messages m where m.team_id = hits.team_id and m.n = hits.n
      and (case
        when m.data -> 'item' is not null and m.data -> 'item' <> 'null'::jsonb then m.data #>> '{item,state}' = 'open' or (
          m.data #>> '{item,kind}' = 'command_approval' and m.data #> '{item,byPerson}' is not null) or (
          m.data #>> '{item,permission,preview,server}' = 'fleetd'
          and m.data #>> '{item,permission,preview,tool}' = 'project_propose'
          and strpos(m.data #>> '{item,permission,preview,input}', '"projectId":') > 0)
        when m.data -> 'vaultImport' is not null and m.data -> 'vaultImport' <> 'null'::jsonb then m.data #>> '{vaultImport,state}' = 'open'
        when m.data ->> 'stop' = 'true' then true
        when m.data ->> 'author' = 'system' then m.data #>> '{remembered,hold}' = 'waiting'
        else true
      end) is not true offset 0
  )
  order by hits.ord desc limit lim
$$;
-- step
CREATE OR REPLACE FUNCTION fleetd_doc_find(bots text[], of text, q tsquery, title_q tsquery, lim integer) RETURNS TABLE(machine_id text, project_id text, key text, version bigint) LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' SET plan_cache_mode TO 'force_custom_plan' SET enable_seqscan TO 'off' AS $$
  select d.machine_id, d.project_id, d.key, d.version from doc_find_words d
    where d.team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid
      and ((select fleetd_none_hidden()) or ((select current_setting('fleetd.hidden')::jsonb) ? (d.machine_id || '/' || d.project_id)) is not true) and d.kind = of and d.fts @@ q
      and d.machine_id || '/' || d.project_id = any (bots)
    order by d.titled @@ title_q desc, d.at_ms desc, d.key limit lim
$$;
-- step
CREATE OR REPLACE FUNCTION fleetd_doc_find_best(bots text[], near text, of text, q tsquery, exact_q tsquery, title_q tsquery, lim integer) RETURNS TABLE(machine_id text, project_id text, key text, version bigint) LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' SET plan_cache_mode TO 'force_custom_plan' SET enable_seqscan TO 'off' AS $$
  select d.machine_id, d.project_id, d.key, d.version from doc_find_words d
    where d.team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid
      and ((select fleetd_none_hidden()) or ((select current_setting('fleetd.hidden')::jsonb) ? (d.machine_id || '/' || d.project_id)) is not true) and d.kind = of and d.fts @@ q
      and d.machine_id || '/' || d.project_id = any (bots)
    order by coalesce(d.titled @@ exact_q, false) desc, coalesce(d.fts @@ exact_q, false) desc, d.titled @@ title_q desc,
      d.machine_id || '/' || d.project_id = near desc, d.at_ms desc, d.key limit lim
$$;

-- step: what the database does by itself is the whole workspace's work, whoever's statement it follows: it sees every bot,
-- and the setting is the statement's again after it (said in the body: only a superuser may set it on a function)
CREATE OR REPLACE FUNCTION mail_match_soon() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  was text := coalesce(current_setting('fleetd.hidden', true), '');
  t uuid := coalesce(NEW.team_id, OLD.team_id);
BEGIN
  PERFORM set_config('fleetd.hidden', '{}', true);
  IF EXISTS (SELECT 1 FROM teams WHERE team_id = t)
    AND EXISTS (SELECT 1 FROM automations WHERE team_id = t AND data ? 'mail')
    AND NOT EXISTS (SELECT 1 FROM jobs WHERE team_id = t AND kind = 'automations.mail_match' AND claim IS NULL AND due_at <= now()) THEN
    INSERT INTO jobs (team_id, kind, data) VALUES (t, 'automations.mail_match', '{}'::jsonb);
  END IF;
  PERFORM set_config('fleetd.hidden', was, true);
  RETURN NULL;
END $$;
-- step
CREATE OR REPLACE FUNCTION forget_task_questions() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  was text := coalesce(current_setting('fleetd.hidden', true), '');
BEGIN
  PERFORM set_config('fleetd.hidden', '{}', true);
  DELETE FROM task_questions WHERE team_id = OLD.team_id AND task_id = 'T' || OLD.n;
  PERFORM set_config('fleetd.hidden', was, true);
  RETURN NULL;
END $$;
-- step
CREATE OR REPLACE FUNCTION fleetd_push_behind_of(running uuid[]) RETURNS SETOF uuid LANGUAGE plpgsql AS $$
DECLARE
  was text := coalesce(current_setting('fleetd.team', true), '');
  hid text := coalesce(current_setting('fleetd.hidden', true), '');
  t uuid;
BEGIN
  PERFORM set_config('fleetd.hidden', '{}', true);
  FOR t IN SELECT team_id FROM team_awake WHERE until > now() UNION SELECT unnest(running) LOOP
    PERFORM set_config('fleetd.team', t::text, true);
    IF EXISTS (SELECT 1 FROM push_devices)
       AND EXISTS (SELECT 1 FROM push_follow f WHERE f.seq < (SELECT max(seq) FROM events)) THEN
      RETURN NEXT t;
    END IF;
  END LOOP;
  PERFORM set_config('fleetd.team', was, true);
  PERFORM set_config('fleetd.hidden', hid, true);
END $$;

-- step: the rule on each table, one a transaction. A table that is busy is let go after 100 ms and tried again, after a
-- pause that grows to five seconds: nobody waits behind this for longer than that, or often. After ten minutes it stops
-- there. The tables it did keep their rule, which any instance of this release and of the one before works with, and
-- the next run does them all again.
DO $do$
DECLARE
  none constant text := $r$(SELECT fleetd_none_hidden())$r$;
  hidden constant text := $r$(SELECT current_setting('fleetd.hidden')::jsonb)$r$;
  own constant text := $r$team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid$r$;
  names text[];
  rules text[];
  rule text;
  since timestamptz;
BEGIN
  SELECT array_agg(name), array_agg(r) INTO names, rules FROM (VALUES
    ('agent_messages ai_picks artifact_seen artifact_versions automations bot_folder_copies browser_sessions
      browser_signins changes chat_activity chat_find_filled chat_find_words chat_message_pins chat_messages
      chat_projects chat_reads chat_said chat_status_lines chat_touches chat_unanswered checklists
      doc_find_words github_order_read_tokens github_order_tokens host_order_read_tokens host_order_tokens
      issue_orders lead_carried lead_copies lead_follow_up lead_mcp lead_moves lead_owed lead_run_inputs
      lead_transcript_copies lead_triggers lead_unanswered lead_wakes leads mcp_failed_tests mcp_oauth
      mcp_secret_forgets mcp_servers memory_changes memory_files memory_lines memory_refresh_lines
      memory_refreshes metric_origin_asks metric_project_repos order_env project_approvals
      project_auto_approved project_avatars project_env project_erases project_icons project_profiles
      project_settings project_setup_changes project_setup_clones project_sites projects prompt_overrides repos
      research_owed screen_waits skill_uses skill_versions skills slot_claims slot_moves slot_shares tasks
      time_orders train_watches trains usage_facts usage_facts_daily usage_tokens vault_imports vault_items
      vault_shares work_projects workstreams',
     $r$(({hidden} ? ((machine_id || '/'::text) || project_id)) IS NOT TRUE)$r$),
    ('lead_orphans lead_unsent_messages project_checkouts',
     $r$(({hidden} ? ((bot_machine_id || '/'::text) || bot_project_id)) IS NOT TRUE)$r$),
    ('bot_places',
     $r$((({hidden} ? ((bot_machine_id || '/'::text) || bot_project_id)) IS NOT TRUE) AND (bot_project_id <> ''::text))$r$),
    ('machine_runs personal_computer_runs',
     $r$(({hidden} ? ((bot_machine || '/'::text) || project_id)) IS NOT TRUE)$r$),
    ('project_asks',
     $r$((({hidden} ? ((from_machine_id || '/'::text) || from_project_id)) IS NOT TRUE) AND (({hidden} ? ((to_machine_id || '/'::text) || to_project_id)) IS NOT TRUE))$r$),
    ('audit_log',
     $r$((({hidden} ? ((machine_id || '/'::text) || project_id)) IS NOT TRUE) AND (({hidden} ? (((data ->> 'fromMachineId'::text) || '/'::text) || (data ->> 'fromProjectId'::text))) IS NOT TRUE))$r$),
    ('decisions legacy_asks requests',
     $r$(({hidden} ? project_key) IS NOT TRUE)$r$),
    ('attachments',
     $r$((({hidden} ? project) IS NOT TRUE) AND ((workstream_id IS NULL) OR (EXISTS (SELECT 1 FROM workstreams p WHERE ((p.team_id = {table}.team_id) AND (p.n = fleetd_number({table}.workstream_id)))))))$r$),
    ('approval_checks memory_imports session_prompts share_links threads vault_audit',
     $r$CASE WHEN ((project_id IS NULL) AND (thread_id IS NULL)) THEN true WHEN ((project_id IS NULL) OR ({hidden} ? ('~'::text || project_id))) THEN fleetd_work_seen(machine_id, project_id, thread_id, NULL::text, NULL::text) ELSE (({hidden} ? project_id) IS NOT TRUE) END$r$),
    ('session_places',
     $r$CASE WHEN ((project_id IS NULL) AND (origin_thread IS NULL)) THEN true WHEN ((project_id IS NULL) OR ({hidden} ? ('~'::text || project_id))) THEN fleetd_work_seen(origin_machine, project_id, origin_thread, NULL::text, NULL::text) ELSE (({hidden} ? project_id) IS NOT TRUE) END$r$),
    ('task_breaker_deaths task_breaker_holds',
     $r$CASE WHEN ((project_id IS NULL) AND (task_id IS NULL)) THEN true WHEN ((project_id IS NULL) OR ({hidden} ? ('~'::text || project_id))) THEN fleetd_work_seen(machine_id, project_id, NULL::text, task_id, NULL::text) ELSE (({hidden} ? project_id) IS NOT TRUE) END$r$),
    ('time_spans',
     $r$CASE WHEN ((project_id IS NULL) AND (thread_id IS NULL) AND (task_id IS NULL) AND (workstream_id IS NULL)) THEN true WHEN ((project_id IS NULL) OR ({hidden} ? ('~'::text || project_id))) THEN fleetd_work_seen(machine_id, project_id, thread_id, task_id, workstream_id) ELSE (({hidden} ? project_id) IS NOT TRUE) END$r$),
    ('events',
     $r$(CASE WHEN ((project_id IS NULL) AND (thread_id IS NULL) AND ((data #>> '{data,taskId}'::text[]) IS NULL) AND ((data #>> '{data,workstreamId}'::text[]) IS NULL)) THEN true WHEN ((project_id IS NULL) OR ({hidden} ? ('~'::text || project_id))) THEN fleetd_work_seen(machine_id, project_id, thread_id, (data #>> '{data,taskId}'::text[]), (data #>> '{data,workstreamId}'::text[])) ELSE (({hidden} ? project_id) IS NOT TRUE) END AND (({hidden} ? project_ref) IS NOT TRUE) AND CASE type WHEN 'project.erased'::text THEN CASE WHEN ({hidden} ? ('~'::text || (data #>> '{data,projectId}'::text[]))) THEN ((({hidden} -> ('~'::text || (data #>> '{data,projectId}'::text[]))) ? machine_id) IS TRUE) ELSE (({hidden} ? (data #>> '{data,projectId}'::text[])) IS NOT TRUE) END ELSE true END)$r$),
    ('project_proposals',
     $r$CASE WHEN ({hidden} ? ('~'::text || project_id)) THEN ((({hidden} -> ('~'::text || project_id)) ? ''::text) IS TRUE) ELSE (({hidden} ? project_id) IS NOT TRUE) END$r$),
    ('hosted_copies',
     $r$CASE WHEN ({hidden} ? ('~'::text || split_part(at, '/'::text, 3))) THEN ((({hidden} -> ('~'::text || split_part(at, '/'::text, 3))) ? ''::text) IS TRUE) ELSE (({hidden} ? split_part(at, '/'::text, 3)) IS NOT TRUE) END$r$),
    ('github_reads issue_watch metric_pr_texts metric_repos project_clones train_base_configs train_files
      train_main_ci train_main_red train_reverts train_scheduled_seen train_watch_checks',
     $r$(({hidden} ? ('repo:'::text || lower(repo))) IS NOT TRUE)$r$),
    ('landing_watch landings work_claims work_scopes',
     $r$(({hidden} ? ('repo:'::text || lower(repo_key))) IS NOT TRUE)$r$),
    ('review_people review_people_sent review_posts',
     $r$(({hidden} ? ('repo:'::text || lower(regexp_replace(pr_key, '(/-)?/(pull|pulls|pullrequest|pull-requests|merge_requests)/[0-9]+(/.*)?$'::text, ''::text)))) IS NOT TRUE)$r$),
    ('metric_merges metric_touches',
     $r$((({hidden} ? ((machine_id || '/'::text) || project_id)) IS NOT TRUE) AND (({hidden} ? ('repo:'::text || lower(repo))) IS NOT TRUE))$r$),
    ('time_days usage_review_daily',
     $r$false$r$),
    ('time_digests time_project_days time_project_hours',
     $r$CASE WHEN ({hidden} ? ('~'::text || project_id)) THEN (((({hidden} -> ('~'::text || project_id)) -> machine_id) = 'true'::jsonb) IS TRUE) ELSE ((project_id <> ''::text) AND (({hidden} ? project_id) IS NOT TRUE)) END$r$),
    ('time_rollups',
     $r$CASE scope WHEN 'project'::text THEN CASE WHEN ({hidden} ? ('~'::text || substr(scope_id, (strpos(scope_id, '/'::text) + 1)))) THEN (((({hidden} -> ('~'::text || substr(scope_id, (strpos(scope_id, '/'::text) + 1)))) -> split_part(scope_id, '/'::text, 1)) = 'true'::jsonb) IS TRUE) ELSE ((substr(scope_id, (strpos(scope_id, '/'::text) + 1)) <> ''::text) AND (({hidden} ? substr(scope_id, (strpos(scope_id, '/'::text) + 1))) IS NOT TRUE)) END WHEN 'lead'::text THEN CASE WHEN ({hidden} ? ('~'::text || substr(scope_id, (strpos(scope_id, '/'::text) + 1)))) THEN (((({hidden} -> ('~'::text || substr(scope_id, (strpos(scope_id, '/'::text) + 1)))) -> split_part(scope_id, '/'::text, 1)) = 'true'::jsonb) IS TRUE) ELSE ((substr(scope_id, (strpos(scope_id, '/'::text) + 1)) <> ''::text) AND (({hidden} ? substr(scope_id, (strpos(scope_id, '/'::text) + 1))) IS NOT TRUE)) END WHEN 'order'::text THEN (EXISTS (SELECT 1 FROM workstreams p WHERE ((p.team_id = {table}.team_id) AND (p.n = fleetd_number({table}.scope_id))))) WHEN 'task'::text THEN (EXISTS (SELECT 1 FROM tasks p WHERE ((p.team_id = {table}.team_id) AND (p.n = fleetd_number({table}.scope_id))))) ELSE false END$r$),
    ('project_ask_orders steers time_lead_runs time_order_ci time_paths train_fix_orders',
     $r$(EXISTS (SELECT 1 FROM workstreams p WHERE ((p.team_id = {table}.team_id) AND (p.n = fleetd_number({table}.workstream_id)))))$r$),
    ('ci_waits mac_removals review_bindings review_checks review_verdicts task_questions task_steps',
     $r$(EXISTS (SELECT 1 FROM tasks p WHERE ((p.team_id = {table}.team_id) AND (p.n = fleetd_number({table}.task_id)))))$r$),
    ('task_threads',
     $r$(EXISTS (SELECT 1 FROM tasks p WHERE ((p.team_id = {table}.team_id) AND (p.n = {table}.n))))$r$),
    ('task_unreachable',
     $r$(EXISTS (SELECT 1 FROM tasks p WHERE ((p.team_id = {table}.team_id) AND (p.n = {table}.task_n))))$r$),
    ('metric_changes metric_escapes metric_findings metric_pipeline metric_review_changes metric_reviews
      review_blocked review_councils review_escalations review_followups review_panels review_patch_ids
      review_rebases review_rounds review_stalls train_findings_unsent train_regens train_reruns',
     $r$(EXISTS (SELECT 1 FROM changes p WHERE ((p.team_id = {table}.team_id) AND (p.n = fleetd_number({table}.change_id)))))$r$),
    ('review_tasks',
     $r$((EXISTS (SELECT 1 FROM tasks p WHERE ((p.team_id = {table}.team_id) AND (p.n = fleetd_number({table}.task_id))))) OR (EXISTS (SELECT 1 FROM changes p WHERE ((p.team_id = {table}.team_id) AND (p.n = fleetd_number({table}.change_id))))))$r$),
    ('train_waits',
     $r$CASE WHEN (fleetd_number(change_id) IS NULL) THEN (({hidden} ? ('repo:'::text || lower(repo))) IS NOT TRUE) ELSE (EXISTS (SELECT 1 FROM changes p WHERE ((p.team_id = {table}.team_id) AND (p.n = fleetd_number({table}.change_id))))) END$r$),
    ('train_change_bases',
     $r$(EXISTS (SELECT 1 FROM changes p WHERE ((p.team_id = {table}.team_id) AND (p.n = {table}.change_n))))$r$),
    ('agent_message_to',
     $r$(EXISTS (SELECT 1 FROM agent_messages p WHERE ((p.team_id = {table}.team_id) AND (p.n = {table}.message_n))))$r$),
    ('automation_runs mail_messages mail_watches',
     $r$(EXISTS (SELECT 1 FROM automations p WHERE ((p.team_id = {table}.team_id) AND (p.automation_id = {table}.automation_id))))$r$),
    ('chat_gated chat_gated_asked',
     $r$(EXISTS (SELECT 1 FROM requests p WHERE ((p.team_id = {table}.team_id) AND (p.n = {table}.request_n))))$r$),
    ('browser_pieces browser_steps browser_told browser_watches',
     $r$(EXISTS (SELECT 1 FROM browser_sessions p WHERE ((p.team_id = {table}.team_id) AND (p.session_id = {table}.session_id))))$r$),
    ('browser_relays',
     $r$(EXISTS (SELECT 1 FROM session_places p WHERE ((p.team_id = {table}.team_id) AND (p.place_id = {table}.place_id))))$r$),
    ('queued_writes task_box_work task_stalls task_unowned time_wakes wakes',
     $r$((EXISTS (SELECT 1 FROM threads p WHERE ((p.team_id = {table}.team_id) AND (p.machine_id = {table}.machine_id) AND (p.thread_id = {table}.thread_id)))) OR fleetd_work_seen(machine_id, NULL::text, thread_id, NULL::text, NULL::text))$r$),
    ('share_link_codes share_link_keeps',
     $r$(EXISTS (SELECT 1 FROM share_links p WHERE ((p.team_id = {table}.team_id) AND (p.name = {table}.name))))$r$),
    ('vault_deliveries',
     $r$CASE split_part(target, ':'::text, 1) WHEN 'project'::text THEN CASE WHEN ({hidden} ? ('~'::text || substr(target, 9))) THEN ((({hidden} -> ('~'::text || substr(target, 9))) ? machine_id) IS TRUE) ELSE (({hidden} ? substr(target, 9)) IS NOT TRUE) END WHEN 'order'::text THEN CASE WHEN ({hidden} ? ('~'::text || split_part(substr(target, 7), '/'::text, 1))) THEN ((({hidden} -> ('~'::text || split_part(substr(target, 7), '/'::text, 1))) ? machine_id) IS TRUE) ELSE (({hidden} ? split_part(substr(target, 7), '/'::text, 1)) IS NOT TRUE) END WHEN 'carried'::text THEN (({hidden} ? substr(target, 9)) IS NOT TRUE) ELSE (EXISTS (SELECT 1 FROM vault_items p WHERE ((p.team_id = {table}.team_id) AND (p.item_id = {table}.item_id)))) END$r$),
    ('usage_review_runs usage_run_spans usage_runs_new',
     $r$(EXISTS (SELECT 1 FROM time_spans p WHERE ((p.team_id = {table}.team_id) AND (p.id = {table}.span_id))))$r$)
  ) AS v(tables, r), regexp_split_to_table(tables, '\s+') AS name;
  FOR i IN 1..cardinality(names) LOOP
    rule := format('%s AND (%s OR %s)', own, none, replace(replace(rules[i], '{hidden}', hidden), '{table}', names[i]));
    since := clock_timestamp();
    LOOP
      BEGIN
        PERFORM set_config('lock_timeout', '100ms', true);
        EXECUTE format('ALTER POLICY team ON %I USING (%s) WITH CHECK (%s)', names[i], rule, rule);
        EXIT;
      EXCEPTION WHEN lock_not_available THEN
        IF clock_timestamp() > since + interval '10 minutes' THEN RAISE; END IF;
        PERFORM pg_sleep(least(0.1 + extract(epoch FROM clock_timestamp() - since) / 2, 4) * (0.75 + random() / 2));
      END;
    END LOOP;
    COMMIT;
  END LOOP;
END
$do$;
