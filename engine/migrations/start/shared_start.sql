-- The shared tables: every table, index, row rule, grant, function and trigger that the cloud and a self-hosted fleetd
-- both start with, for an empty database. It is applied first and once, as the migration `shared_start`, by the owner
-- of the database, and needs nothing else. A database that was there before this file has all of it from older
-- migrations and never runs it.
--
-- This file never changes: what comes after it is a migration of its own (README, "The schema").
--
-- Every table carries team_id and is closed by row security under one policy, but the few that belong to no team, which
-- say so. The service sets fleetd.team per transaction (set_config(…, true)); unset or empty it is NULL, so a read sees
-- nothing and a write fails.

-- The role the service connects as: it owns nothing and cannot bypass row security. `migrate` gives it its password.
DO $$ BEGIN
  CREATE ROLE fleetd_service LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

GRANT SELECT ON schema_migrations TO fleetd_service;

-- A function's text may name a table made below it.
SET LOCAL check_function_bodies = off;

-- The functions, before the tables whose defaults, checks and triggers use them.
CREATE FUNCTION fleetd_anonymised(j jsonb, person text, called text) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  k text;
  v jsonb;
  out jsonb;
BEGIN
  IF jsonb_typeof(j) = 'object' THEN
    out := '{}'::jsonb;
    FOR k, v IN SELECT * FROM jsonb_each(j) LOOP
      out := out || jsonb_build_object(k, fleetd_anonymised(v, person, called));
    END LOOP;
    IF out ->> 'personId' = person AND out ? 'name' THEN
      out := out || jsonb_build_object('name', called);
    END IF;
    RETURN out;
  ELSIF jsonb_typeof(j) = 'array' THEN
    RETURN coalesce((SELECT jsonb_agg(fleetd_anonymised(e, person, called) ORDER BY i) FROM jsonb_array_elements(j) WITH ORDINALITY AS a(e, i)), '[]'::jsonb);
  END IF;
  RETURN j;
END $$;

CREATE FUNCTION fleetd_app_sender() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.app_sender := CASE WHEN NEW.request IS NOT NULL AND NEW.data ->> 'author' = 'human'
    AND NEW.data ->> 'client' = 'app' AND NEW.data -> 'history' IS NULL AND NEW.data -> 'mentionFrom' IS NULL
    THEN NEW.data #>> '{person,personId}' END;
  RETURN NEW;
END $$;

CREATE FUNCTION fleetd_awake() RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  team uuid := (nullif(current_setting('fleetd.team', true), ''))::uuid;
  was timestamptz;
BEGIN
  IF team IS NULL THEN RETURN; END IF;
  SELECT until INTO was FROM team_awake WHERE team_id = team;
  IF was >= now() + interval '30 minutes' THEN RETURN; END IF;
  INSERT INTO team_awake (team_id, until) VALUES (team, now() + interval '1 hour')
    ON CONFLICT (team_id) DO UPDATE SET until = excluded.until;
  IF was IS NULL OR was < now() THEN
    UPDATE jobs SET due_at = now() WHERE due_at = 'infinity';
  END IF;
END $$;

CREATE FUNCTION fleetd_browser_pieces_totals_tg() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  delta bigint := 0;
  tid uuid;
BEGIN
  IF nullif(current_setting('fleetd.team', true), '') IS NULL THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'INSERT' THEN
    tid := NEW.team_id;
    delta := NEW.bytes;
  ELSIF TG_OP = 'DELETE' THEN
    tid := OLD.team_id;
    delta := -OLD.bytes;
  ELSIF TG_OP = 'UPDATE' THEN
    tid := NEW.team_id;
    delta := NEW.bytes - OLD.bytes;
  END IF;
  IF delta <> 0 THEN
    INSERT INTO stored_object_totals (team_id, recording_bytes)
    VALUES (tid, GREATEST(delta, 0))
    ON CONFLICT (team_id) DO UPDATE
      SET recording_bytes = GREATEST(stored_object_totals.recording_bytes + delta, 0);
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION fleetd_changes_sync_cols() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := NEW.data ->> 'updatedAt';
  NEW.task_id := NEW.data ->> 'taskId';
  NEW.pr_url := NEW.data ->> 'prUrl';
  RETURN NEW;
END $$;

CREATE FUNCTION fleetd_chat_find_across(machines text[], projects text[], q tsquery, before bigint, lim integer) RETURNS SETOF bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' SET plan_cache_mode TO 'force_custom_plan' SET enable_seqscan TO 'off' SET enable_indexscan TO 'off' AS $$
  select hits.n from (
    select w.team_id, w.n, w.n + 0 as ord from chat_find_words w
    where w.team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid and w.n < before and w.fts @@ q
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
REVOKE ALL ON FUNCTION fleetd_chat_find_across(text[],text[],tsquery,bigint,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fleetd_chat_find_across(text[],text[],tsquery,bigint,integer) TO fleetd_service;

CREATE FUNCTION fleetd_chat_find_count(machine text, project text, q tsquery, before bigint, since bigint, until bigint, cap integer) RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' SET enable_seqscan TO 'off' SET enable_indexscan TO 'off' SET plan_cache_mode TO 'force_custom_plan' AS $$
  select count(*) from (
    select 1 from chat_find_words w
    join chat_messages m on m.team_id = w.team_id and m.n = w.n
    where w.team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid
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
REVOKE ALL ON FUNCTION fleetd_chat_find_count(text,text,tsquery,bigint,bigint,bigint,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fleetd_chat_find_count(text,text,tsquery,bigint,bigint,bigint,integer) TO fleetd_service;

CREATE FUNCTION fleetd_chat_find(machine text, project text, q tsquery, before bigint, since bigint, until bigint, lim integer) RETURNS SETOF bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' SET enable_seqscan TO 'off' SET enable_indexscan TO 'off' SET plan_cache_mode TO 'force_custom_plan' AS $$
  select hits.n from (
    select w.team_id, w.n, w.seq + 0 as ord from chat_find_words w
    where w.team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid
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
REVOKE ALL ON FUNCTION fleetd_chat_find(text,text,tsquery,bigint,bigint,bigint,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fleetd_chat_find(text,text,tsquery,bigint,bigint,bigint,integer) TO fleetd_service;

CREATE FUNCTION fleetd_doc_find_best(bots text[], near text, of text, q tsquery, exact_q tsquery, title_q tsquery, lim integer) RETURNS TABLE(machine_id text, project_id text, key text, version bigint) LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' SET plan_cache_mode TO 'force_custom_plan' SET enable_seqscan TO 'off' AS $$
  select d.machine_id, d.project_id, d.key, d.version from doc_find_words d
    where d.team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid and d.kind = of and d.fts @@ q
      and d.machine_id || '/' || d.project_id = any (bots)
    order by coalesce(d.titled @@ exact_q, false) desc, coalesce(d.fts @@ exact_q, false) desc, d.titled @@ title_q desc,
      d.machine_id || '/' || d.project_id = near desc, d.at_ms desc, d.key limit lim
$$;
REVOKE ALL ON FUNCTION fleetd_doc_find_best(text[],text,text,tsquery,tsquery,tsquery,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fleetd_doc_find_best(text[],text,text,tsquery,tsquery,tsquery,integer) TO fleetd_service;

CREATE FUNCTION fleetd_doc_find(bots text[], of text, q tsquery, title_q tsquery, lim integer) RETURNS TABLE(machine_id text, project_id text, key text, version bigint) LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' SET plan_cache_mode TO 'force_custom_plan' SET enable_seqscan TO 'off' AS $$
  select d.machine_id, d.project_id, d.key, d.version from doc_find_words d
    where d.team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid and d.kind = of and d.fts @@ q
      and d.machine_id || '/' || d.project_id = any (bots)
    order by d.titled @@ title_q desc, d.at_ms desc, d.key limit lim
$$;
REVOKE ALL ON FUNCTION fleetd_doc_find(text[],text,tsquery,tsquery,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fleetd_doc_find(text[],text,tsquery,tsquery,integer) TO fleetd_service;

CREATE FUNCTION fleetd_due_teams(kinds text[]) RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' SET enable_seqscan TO 'off' AS $$
  select distinct team_id from jobs
  where due_at <= now() and (leased_until is null or leased_until < now()) and kind = any (kinds)
$$;
REVOKE ALL ON FUNCTION fleetd_due_teams(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fleetd_due_teams(text[]) TO fleetd_service;

CREATE FUNCTION fleetd_event_refs() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.thread_id := NEW.data ->> 'threadId';
  NEW.project_id := NEW.data ->> 'projectId';
  NEW.project_ref := (NEW.data #>> '{data,projectRef,machineId}') || '/' || (NEW.data #>> '{data,projectRef,projectId}');
  RETURN NEW;
END $$;

CREATE FUNCTION fleetd_login_session() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.login_session := left(CASE TG_TABLE_NAME WHEN 'vault_audit' THEN NEW.data ->> 'sessionId'
    ELSE NEW.data -> 'secureInput' ->> 'sessionId' END, 33);
  RETURN NEW;
END $$;

CREATE FUNCTION fleetd_next(counter text) RETURNS bigint LANGUAGE sql AS $$
  INSERT INTO counters (name, value) VALUES (counter, 1)
  ON CONFLICT (team_id, name) DO UPDATE SET value = counters.value + 1
  RETURNING value
$$;

CREATE FUNCTION fleetd_notify_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('fleetd_events', NEW.team_id::text || ':' || NEW.seq::text || ':' || NEW.type);
  RETURN NULL;
END $$;

CREATE FUNCTION fleetd_push_behind_of(running uuid[]) RETURNS SETOF uuid LANGUAGE plpgsql AS $$
DECLARE
  was text := coalesce(current_setting('fleetd.team', true), '');
  t uuid;
BEGIN
  FOR t IN SELECT team_id FROM team_awake WHERE until > now() UNION SELECT unnest(running) LOOP
    PERFORM set_config('fleetd.team', t::text, true);
    IF EXISTS (SELECT 1 FROM push_devices)
       AND EXISTS (SELECT 1 FROM push_follow f WHERE f.seq < (SELECT max(seq) FROM events)) THEN
      RETURN NEXT t;
    END IF;
  END LOOP;
  PERFORM set_config('fleetd.team', was, true);
END $$;

CREATE FUNCTION fleetd_stored_object_counted(p text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT NOT starts_with(p, 'hosted/moved/') AND NOT starts_with(p, 'transfer/') AND NOT starts_with(p, 'previews/') AND NOT starts_with(p, 'hosted/repos/');
$$;

CREATE FUNCTION fleetd_stored_objects_totals_tg() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  delta bigint := 0;
  tid uuid;
BEGIN
  IF nullif(current_setting('fleetd.team', true), '') IS NULL THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'INSERT' THEN
    tid := NEW.team_id;
    IF fleetd_stored_object_counted(NEW.path) THEN delta := NEW.bytes; END IF;
  ELSIF TG_OP = 'DELETE' THEN
    tid := OLD.team_id;
    IF fleetd_stored_object_counted(OLD.path) THEN delta := -OLD.bytes; END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    tid := NEW.team_id;
    IF fleetd_stored_object_counted(OLD.path) THEN delta := delta - OLD.bytes; END IF;
    IF fleetd_stored_object_counted(NEW.path) THEN delta := delta + NEW.bytes; END IF;
  END IF;
  IF delta <> 0 THEN
    INSERT INTO stored_object_totals (team_id, used_bytes)
    VALUES (tid, GREATEST(delta, 0))
    ON CONFLICT (team_id) DO UPDATE
      SET used_bytes = GREATEST(stored_object_totals.used_bytes + delta, 0);
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION fleetd_team_made_awake() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO team_awake (team_id, until) VALUES (NEW.team_id, now() + interval '1 hour') ON CONFLICT (team_id) DO NOTHING;
  RETURN NULL;
END $$;

CREATE FUNCTION fleetd_workstreams_sync_cols() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := NEW.data ->> 'updatedAt';
  RETURN NEW;
END $$;

CREATE FUNCTION forget_task_questions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM task_questions WHERE team_id = OLD.team_id AND task_id = 'T' || OLD.n;
  RETURN NULL;
END $$;

CREATE FUNCTION mail_match_soon() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  t uuid := coalesce(NEW.team_id, OLD.team_id);
BEGIN
  IF EXISTS (SELECT 1 FROM teams WHERE team_id = t)
    AND EXISTS (SELECT 1 FROM automations WHERE team_id = t AND data ? 'mail')
    AND NOT EXISTS (SELECT 1 FROM jobs WHERE team_id = t AND kind = 'automations.mail_match' AND claim IS NULL AND due_at <= now()) THEN
    INSERT INTO jobs (team_id, kind, data) VALUES (t, 'automations.mail_match', '{}'::jsonb);
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION tasks_ask_ends() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state = 'cancelled' THEN
    NEW.asked_ms := NULL;
  END IF;
  IF NEW.state IN ('done', 'failed', 'cancelled') OR (NEW.data ->> 'attempt') IS DISTINCT FROM (OLD.data ->> 'attempt') THEN
    NEW.asking := false;
  END IF;
  RETURN NEW;
END $$;

-- The order of the writes kept for a machine that is away.
CREATE SEQUENCE queued_writes_order;
GRANT USAGE ON SEQUENCE queued_writes_order TO fleetd_service;

-- The teams: each one's id and its name in the address. Of no team itself.
CREATE TABLE teams (
  team_id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  name text NOT NULL UNIQUE CHECK ((name ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'::text) AND (name <> 'ops'::text)),
  created_at timestamptz NOT NULL DEFAULT now(),
  title text CHECK ((title IS NULL) OR ((char_length(title) BETWEEN 1 AND 60) AND (title !~ '[[:cntrl:]]'::text)))
);
GRANT SELECT, INSERT, DELETE ON teams TO fleetd_service;
GRANT UPDATE (title) ON teams TO fleetd_service;

-- The last number given out of each kind, per team: a team's numbers have no gap and are seen in order.
CREATE TABLE counters (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  name text NOT NULL,
  value bigint NOT NULL,
  PRIMARY KEY (team_id, name)
);
ALTER TABLE counters ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON counters USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON counters TO fleetd_service;

-- The keys people's devices, machines and agents sign in with: a hash of each, never the key, with what it may do.
CREATE TABLE agent_keys (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  key_id text NOT NULL,
  hash text NOT NULL,
  prefix text NOT NULL,
  name text NOT NULL,
  grants text NOT NULL,
  created_ms bigint NOT NULL,
  last_used_ms bigint,
  revoked_ms bigint,
  kind text NOT NULL DEFAULT 'agent',
  person_id text,
  PRIMARY KEY (team_id, key_id),
  UNIQUE (team_id, hash)
);
CREATE INDEX agent_keys_by_person ON agent_keys (team_id, person_id);
ALTER TABLE agent_keys ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON agent_keys USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON agent_keys TO fleetd_service;

-- Who each message between agents went to, and what became of it there.
CREATE TABLE agent_message_to (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  message_n bigint NOT NULL,
  pos bigint NOT NULL,
  task_id text NOT NULL,
  title text,
  steer_n bigint,
  outcome text NOT NULL,
  at_ms bigint,
  detail text,
  PRIMARY KEY (team_id, message_n, pos)
);
CREATE INDEX agent_message_to_by_steer ON agent_message_to (team_id, steer_n) WHERE (steer_n IS NOT NULL);
CREATE INDEX agent_message_to_by_task ON agent_message_to (team_id, task_id, message_n);
ALTER TABLE agent_message_to ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON agent_message_to USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON agent_message_to TO fleetd_service;

-- The messages agents send each other, numbered per team.
CREATE TABLE agent_messages (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint NOT NULL DEFAULT fleetd_next('agent_messages'),
  machine_id text NOT NULL,
  project_id text NOT NULL,
  from_task text NOT NULL,
  from_title text NOT NULL,
  text text NOT NULL,
  sent_ms bigint NOT NULL,
  to_bot bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, n)
);
CREATE INDEX agent_messages_by_project ON agent_messages (team_id, machine_id, project_id, n);
CREATE INDEX agent_messages_by_sender ON agent_messages (team_id, from_task, sent_ms);
CREATE INDEX agent_messages_notes ON agent_messages (team_id, machine_id, project_id, sent_ms) WHERE (to_bot = 1);
ALTER TABLE agent_messages ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON agent_messages USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON agent_messages TO fleetd_service;

-- The models of each connection a team added itself: what its list said of them, and what a person set beside it.
CREATE TABLE ai_connection_models (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  connection_id text NOT NULL,
  id text NOT NULL,
  facts text NOT NULL,
  typed bigint NOT NULL DEFAULT 0,
  gone bigint NOT NULL DEFAULT 0,
  enabled bigint NOT NULL DEFAULT 0,
  context bigint,
  efforts text,
  updated_at text NOT NULL,
  n bigint GENERATED BY DEFAULT AS IDENTITY,
  PRIMARY KEY (team_id, connection_id, id)
);
CREATE INDEX ai_connection_models_on ON ai_connection_models (team_id) WHERE (enabled = 1);
ALTER TABLE ai_connection_models ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON ai_connection_models USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_connection_models TO fleetd_service;

-- The model endpoints a team added by address and key. The key itself is kept sealed elsewhere.
CREATE TABLE ai_connections (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  id text NOT NULL,
  name text NOT NULL,
  address text NOT NULL,
  kinds text NOT NULL,
  key_header text NOT NULL,
  has_key bigint NOT NULL,
  sealed_on text NOT NULL DEFAULT '[]',
  tested_at text NOT NULL,
  created_at text NOT NULL,
  updated_at text NOT NULL,
  updated_by text NOT NULL,
  problem_kind text,
  problem_text text,
  problem_since text,
  problem_until text,
  PRIMARY KEY (team_id, id)
);
ALTER TABLE ai_connections ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON ai_connections USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_connections TO fleetd_service;

-- Which models a team's pickers offer.
CREATE TABLE ai_models (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  model text NOT NULL,
  fast bigint NOT NULL DEFAULT 0,
  company text NOT NULL,
  enabled bigint NOT NULL,
  custom bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, model, fast)
);
ALTER TABLE ai_models ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON ai_models USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_models TO fleetd_service;

-- The model a team's leads and agents run on: the workspace's pick, and each bot's own.
CREATE TABLE ai_picks (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  part text NOT NULL CHECK (part = ANY (ARRAY['leads'::text, 'agents'::text])),
  model text,
  fast bigint NOT NULL DEFAULT 0,
  effort text NOT NULL DEFAULT 'high',
  lost text,
  PRIMARY KEY (team_id, machine_id, project_id, part)
);
ALTER TABLE ai_picks ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON ai_picks USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_picks TO fleetd_service;

-- The model picks a person saved under a name.
CREATE TABLE ai_presets (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  person_id text NOT NULL,
  name text NOT NULL,
  model text NOT NULL,
  effort text,
  speed text,
  PRIMARY KEY (team_id, person_id, name)
);
ALTER TABLE ai_presets ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON ai_presets USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_presets TO fleetd_service;

-- When each build of the apps was first and last seen in the team.
CREATE TABLE app_build_seen (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  platform text NOT NULL,
  build text NOT NULL,
  update_id text NOT NULL,
  version text NOT NULL,
  first_ms bigint NOT NULL,
  last_ms bigint NOT NULL,
  PRIMARY KEY (team_id, platform, build, update_id)
);
ALTER TABLE app_build_seen ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON app_build_seen USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON app_build_seen TO fleetd_service;

-- The app build each device runs, as it last said.
CREATE TABLE app_builds (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  key_id text NOT NULL,
  app text NOT NULL,
  reported_ms bigint NOT NULL,
  PRIMARY KEY (team_id, key_id)
);
ALTER TABLE app_builds ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON app_builds USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON app_builds TO fleetd_service;

-- Which accounts an app update's error totals already count, by a hash.
CREATE TABLE app_error_accounts (
  update_id text NOT NULL,
  account text NOT NULL,
  first_at_ms bigint NOT NULL,
  fatal boolean NOT NULL DEFAULT false,
  caught boolean NOT NULL DEFAULT false,
  PRIMARY KEY (update_id, account)
);
CREATE INDEX app_error_accounts_first ON app_error_accounts (first_at_ms);
GRANT SELECT, INSERT, UPDATE, DELETE ON app_error_accounts TO fleetd_service;

-- The apps' error reports counted by the update they ran, across teams.
CREATE TABLE app_error_totals (
  update_id text PRIMARY KEY,
  first_at_ms bigint NOT NULL,
  fatal_teams bigint NOT NULL DEFAULT 0,
  caught_teams bigint NOT NULL DEFAULT 0
);
CREATE INDEX app_error_totals_first ON app_error_totals (first_at_ms);
GRANT SELECT, INSERT, UPDATE, DELETE ON app_error_totals TO fleetd_service;

-- The team's log of errors its apps reported.
CREATE TABLE app_errors (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint NOT NULL DEFAULT fleetd_next('app_errors'),
  at_ms bigint NOT NULL,
  key_id text NOT NULL,
  from_name text NOT NULL,
  fatal boolean NOT NULL,
  message text NOT NULL,
  stack text NOT NULL,
  screen text,
  wide boolean NOT NULL,
  window_size text NOT NULL,
  build text NOT NULL,
  update_id text,
  platform text NOT NULL,
  os text,
  device text,
  reported_at text NOT NULL,
  PRIMARY KEY (team_id, n)
);
CREATE INDEX app_errors_at ON app_errors (team_id, at_ms);
CREATE INDEX app_errors_key ON app_errors (team_id, key_id, at_ms);
CREATE INDEX app_errors_update ON app_errors (team_id, update_id, at_ms);
ALTER TABLE app_errors ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON app_errors USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON app_errors TO fleetd_service;

-- When each key's last stretch of being present ended.
CREATE TABLE app_presence (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  key_id text NOT NULL,
  last_ms bigint NOT NULL,
  PRIMARY KEY (team_id, key_id)
);
CREATE INDEX app_presence_by_last ON app_presence (team_id, last_ms);
ALTER TABLE app_presence ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON app_presence USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON app_presence TO fleetd_service;

-- The checks of a command that waits for approval which are running now.
CREATE TABLE approval_checks (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  thread_id text NOT NULL,
  project_id text NOT NULL,
  person_id text,
  started_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, thread_id)
);
ALTER TABLE approval_checks ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON approval_checks USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON approval_checks TO fleetd_service;

-- The version of a report each task last read or wrote, so that it can't overwrite a newer one unseen.
CREATE TABLE artifact_seen (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  name text NOT NULL,
  task_id text NOT NULL,
  version bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id, name, task_id)
);
ALTER TABLE artifact_seen ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON artifact_seen USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON artifact_seen TO fleetd_service;

-- Every version of a bot's reports.
CREATE TABLE artifact_versions (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  name text NOT NULL,
  version bigint NOT NULL,
  title text NOT NULL,
  format text NOT NULL,
  by_name text NOT NULL,
  content text NOT NULL,
  at_ms bigint NOT NULL,
  sha256 text,
  bytes bigint,
  PRIMARY KEY (team_id, machine_id, project_id, name, version)
);
ALTER TABLE artifact_versions ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON artifact_versions USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON artifact_versions TO fleetd_service;

-- Uploads that have begun and aren't attached yet.
CREATE TABLE attachment_uploads (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  id text NOT NULL,
  by text NOT NULL,
  bytes bigint NOT NULL,
  touched_ms bigint NOT NULL,
  stored_n bigint,
  PRIMARY KEY (team_id, id)
);
ALTER TABLE attachment_uploads ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON attachment_uploads USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON attachment_uploads TO fleetd_service;

-- The files of a team, with where each came from. Their bytes are in the object store.
CREATE TABLE attachments (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint NOT NULL DEFAULT fleetd_next('attachments'),
  sha256 text NOT NULL,
  name text NOT NULL,
  mime text NOT NULL,
  bytes bigint NOT NULL,
  by text NOT NULL,
  created_ms bigint NOT NULL,
  workstream_id text,
  project text,
  width bigint,
  height bigint,
  version_of bigint,
  PRIMARY KEY (team_id, n)
);
CREATE INDEX attachments_by_project ON attachments (team_id, project, created_ms DESC, n DESC) WHERE (project IS NOT NULL);
CREATE INDEX attachments_by_workstream ON attachments (team_id, workstream_id) WHERE (workstream_id IS NOT NULL);
CREATE INDEX attachments_by_version ON attachments (team_id, version_of) WHERE (version_of IS NOT NULL);
ALTER TABLE attachments ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON attachments USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON attachments TO fleetd_service;

-- Who did what in the workspace, and when.
CREATE TABLE audit_log (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint NOT NULL DEFAULT fleetd_next('audit_log'),
  at_ms bigint NOT NULL,
  kind text NOT NULL,
  actor_kind text NOT NULL,
  person_id text,
  actor_name text NOT NULL,
  machine_id text,
  project_id text,
  bot_name text,
  target text,
  outcome text NOT NULL,
  summary text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (team_id, n)
);
CREATE INDEX audit_log_at ON audit_log (team_id, at_ms);
CREATE INDEX audit_log_person ON audit_log (team_id, person_id, n);
CREATE INDEX audit_log_project ON audit_log (team_id, project_id, n);
CREATE INDEX audit_log_kind ON audit_log (team_id, kind, n);
CREATE INDEX audit_log_kind_c ON audit_log (team_id, kind COLLATE "C", n DESC);
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON audit_log USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON audit_log TO fleetd_service;

-- Wrong webhook addresses tried, by remote address, for a minute.
CREATE TABLE automation_hook_failures (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  failure_id uuid NOT NULL DEFAULT gen_random_uuid(),
  bucket text NOT NULL,
  at_ms bigint NOT NULL,
  PRIMARY KEY (team_id, failure_id)
);
CREATE INDEX automation_hook_failures_by_bucket ON automation_hook_failures (team_id, bucket, at_ms);
ALTER TABLE automation_hook_failures ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON automation_hook_failures USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON automation_hook_failures TO fleetd_service;

-- Each run of an automation.
CREATE TABLE automation_runs (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  run_id text NOT NULL,
  automation_id text NOT NULL,
  at_ms bigint NOT NULL,
  state text NOT NULL,
  workstream_id text,
  payload text,
  data jsonb NOT NULL,
  n bigint GENERATED BY DEFAULT AS IDENTITY,
  thread_id text,
  started_ms bigint,
  seen text,
  PRIMARY KEY (team_id, run_id)
);
CREATE INDEX automation_runs_by_automation ON automation_runs (team_id, automation_id, at_ms DESC);
CREATE INDEX automation_runs_by_thread ON automation_runs (team_id, thread_id) WHERE (thread_id IS NOT NULL);
CREATE INDEX automation_runs_active ON automation_runs (team_id, state, at_ms DESC) WHERE ((state = 'running'::text) OR (state = 'queued'::text));
ALTER TABLE automation_runs ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON automation_runs USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON automation_runs TO fleetd_service;

-- What starts by itself: on a schedule, by a webhook, by new mail.
CREATE TABLE automations (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  automation_id text NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  created_by text NOT NULL,
  client_request_id text,
  paused bigint NOT NULL DEFAULT 0,
  next_run_ms bigint,
  webhook_hash text,
  data jsonb NOT NULL,
  n bigint GENERATED BY DEFAULT AS IDENTITY,
  PRIMARY KEY (team_id, automation_id),
  UNIQUE (team_id, created_by, client_request_id)
);
CREATE INDEX automations_by_project ON automations (team_id, machine_id, project_id);
CREATE INDEX automations_due ON automations (team_id, next_run_ms) WHERE (next_run_ms IS NOT NULL);
ALTER TABLE automations ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON automations USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON automations TO fleetd_service;

-- The last copy of a bot's folder that the workspace keeps.
CREATE TABLE bot_folder_copies (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  sha256 text NOT NULL,
  size bigint NOT NULL,
  updated_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE bot_folder_copies ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON bot_folder_copies USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON bot_folder_copies TO fleetd_service;

-- The pieces of a browser session's recording, each an object of its own.
CREATE TABLE browser_pieces (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  session_id text NOT NULL,
  file text NOT NULL,
  "offset" bigint NOT NULL,
  bytes integer NOT NULL,
  PRIMARY KEY (team_id, session_id, file, "offset")
);
ALTER TABLE browser_pieces ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON browser_pieces USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON browser_pieces TO fleetd_service;

-- The channels between a browser session's agent and the machine that runs its browser, while they open.
CREATE TABLE browser_relays (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  token_hash text NOT NULL,
  place_id text NOT NULL,
  agent_instance uuid NOT NULL,
  agent_address text NOT NULL,
  runner_instance uuid,
  runner_address text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, token_hash)
);
ALTER TABLE browser_relays ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON browser_relays USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON browser_relays TO fleetd_service;

-- The browser sessions of a team's bots.
CREATE TABLE browser_sessions (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  session_id text NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  started_ms bigint NOT NULL,
  state text NOT NULL,
  bytes bigint NOT NULL DEFAULT 0,
  data jsonb NOT NULL,
  person_ms bigint,
  node_id text,
  PRIMARY KEY (team_id, session_id)
);
CREATE INDEX browser_sessions_by_project ON browser_sessions (team_id, machine_id, project_id, started_ms DESC);
CREATE INDEX browser_sessions_live ON browser_sessions (team_id, machine_id, project_id, started_ms DESC) WHERE (state = 'live'::text);
CREATE INDEX browser_sessions_prune ON browser_sessions (team_id, started_ms) WHERE (state = ANY (ARRAY['recorded'::text, 'uploading'::text, 'live'::text]));
CREATE INDEX browser_sessions_lost_end ON browser_sessions (team_id, ((data #>> '{endedAt}'::text[]))) WHERE (state = 'lost'::text);
ALTER TABLE browser_sessions ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON browser_sessions USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON browser_sessions TO fleetd_service;

-- The team's settings for browser sessions.
CREATE TABLE browser_settings (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  key text NOT NULL,
  value bigint NOT NULL,
  PRIMARY KEY (team_id, key)
);
ALTER TABLE browser_settings ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON browser_settings USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON browser_settings TO fleetd_service;

-- The sign-ins a bot's browser keeps from one session to the next, sealed.
CREATE TABLE browser_signins (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  sealed bytea,
  key_id text,
  version bigint NOT NULL DEFAULT 0,
  epoch bigint NOT NULL DEFAULT 0,
  cookies bigint NOT NULL DEFAULT 0,
  bytes bigint NOT NULL DEFAULT 0,
  updated_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE browser_signins ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON browser_signins USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON browser_signins TO fleetd_service;

-- The latest step of each live screen.
CREATE TABLE browser_steps (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  session_id text NOT NULL,
  machine_id text NOT NULL,
  step jsonb NOT NULL,
  PRIMARY KEY (team_id, session_id)
);
CREATE INDEX browser_steps_by_machine ON browser_steps (team_id, machine_id);
ALTER TABLE browser_steps ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON browser_steps USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON browser_steps TO fleetd_service;

-- The screens that a machine was told to close.
CREATE TABLE browser_told (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  session_id text NOT NULL,
  link_id bigint NOT NULL,
  PRIMARY KEY (team_id, session_id)
);
ALTER TABLE browser_told ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON browser_told USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON browser_told TO fleetd_service;

-- Who watches a live screen, and on which instance.
CREATE TABLE browser_watches (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  watch_id uuid NOT NULL,
  session_id text NOT NULL,
  machine_id text NOT NULL,
  instance_id uuid NOT NULL,
  address text NOT NULL,
  kbps integer,
  seen_at timestamptz NOT NULL DEFAULT now(),
  video boolean,
  rtc boolean NOT NULL DEFAULT false,
  PRIMARY KEY (team_id, watch_id)
);
CREATE INDEX browser_watches_by_session ON browser_watches (team_id, session_id);
CREATE INDEX browser_watches_by_instance ON browser_watches (team_id, instance_id);
ALTER TABLE browser_watches ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON browser_watches USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON browser_watches TO fleetd_service;

-- The changes in a repo's merge train.
CREATE TABLE changes (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint NOT NULL DEFAULT fleetd_next('changes'),
  repo text NOT NULL,
  pr_number bigint NOT NULL,
  state text NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  train_order bigint NOT NULL,
  data jsonb NOT NULL,
  workstream_id text GENERATED ALWAYS AS ((data ->> 'workstreamId'::text)) STORED,
  accounts_checked boolean NOT NULL DEFAULT false,
  updated_at text,
  task_id text,
  pr_url text,
  PRIMARY KEY (team_id, n)
);
CREATE INDEX changes_by_pr ON changes (team_id, repo, pr_number, n DESC);
CREATE INDEX changes_by_repo ON changes (team_id, repo, train_order);
CREATE INDEX changes_by_task ON changes (team_id, ((data #>> '{taskId}'::text[])));
CREATE INDEX changes_by_workstream ON changes (team_id, ((data #>> '{workstreamId}'::text[])));
CREATE INDEX changes_by_project ON changes (team_id, machine_id, project_id, n DESC);
CREATE INDEX changes_by_state ON changes (team_id, state, n DESC);
CREATE INDEX changes_by_order ON changes (team_id, machine_id, project_id, workstream_id);
CREATE INDEX changes_active_state ON changes (team_id) WHERE (state = ANY (ARRAY['rebasing'::text, 'ci'::text, 'merging'::text]));
CREATE INDEX changes_unlanded ON changes (team_id, repo, train_order, n) WHERE (state <> ALL (ARRAY['merged'::text, 'refused'::text, 'abandoned'::text]));
CREATE INDEX changes_project_active ON changes (team_id, machine_id, project_id, n DESC) WHERE (state <> ALL (ARRAY['merged'::text, 'refused'::text, 'abandoned'::text]));
CREATE INDEX changes_project_updated ON changes (team_id, machine_id, project_id, updated_at DESC) WHERE (updated_at IS NOT NULL);
CREATE INDEX changes_by_task_id ON changes (team_id, task_id) WHERE (task_id IS NOT NULL);
CREATE INDEX changes_by_pr_url ON changes (team_id, pr_url) WHERE (pr_url IS NOT NULL);
CREATE INDEX changes_repo_projects ON changes (team_id, machine_id, project_id, repo);
ALTER TABLE changes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON changes USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON changes TO fleetd_service;

-- A chat's status lines and activity that aren't messages.
CREATE TABLE chat_activity (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint NOT NULL DEFAULT fleetd_next('chat_messages'),
  machine_id text NOT NULL,
  project_id text NOT NULL,
  created_ms bigint NOT NULL,
  kind text NOT NULL DEFAULT 'info',
  tone text,
  label text,
  source text,
  ends_wait smallint NOT NULL DEFAULT 0,
  data jsonb NOT NULL,
  PRIMARY KEY (team_id, n)
);
CREATE INDEX chat_activity_by_project ON chat_activity (team_id, machine_id, project_id, n);
CREATE UNIQUE INDEX chat_activity_by_source ON chat_activity (team_id, machine_id, project_id, source) WHERE (source IS NOT NULL);
CREATE INDEX chat_activity_remembered ON chat_activity (team_id, n) WHERE ((data ? 'remembered'::text) OR (data ? 'memoryRefreshed'::text));
CREATE INDEX chat_activity_ends_wait ON chat_activity (team_id, machine_id, project_id, created_ms, n) WHERE (ends_wait = 1);
ALTER TABLE chat_activity ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON chat_activity USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_activity TO fleetd_service;

-- How far back each chat's words are ready for the search.
CREATE TABLE chat_find_filled (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  below bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE chat_find_filled ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON chat_find_filled USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_find_filled TO fleetd_service;

-- Every message of a bot's chat.
CREATE TABLE chat_messages (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint NOT NULL DEFAULT fleetd_next('chat_messages'),
  machine_id text NOT NULL,
  project_id text NOT NULL,
  seq bigint NOT NULL,
  created_ms bigint NOT NULL,
  request text,
  source text,
  held bigint NOT NULL DEFAULT 0,
  data jsonb NOT NULL,
  delivery_run_id text,
  app_sender text,
  PRIMARY KEY (team_id, n),
  UNIQUE (team_id, machine_id, project_id, seq)
);
CREATE INDEX chat_nudges_waiting ON chat_messages (team_id, machine_id, project_id, seq) WHERE (((data #>> '{nudge}'::text[]) IS NOT NULL) AND ((data #>> '{nudge,cleared}'::text[]) IS NULL));
CREATE UNIQUE INDEX chat_by_request ON chat_messages (team_id, machine_id, project_id, request) WHERE (request IS NOT NULL);
CREATE UNIQUE INDEX chat_by_source ON chat_messages (team_id, machine_id, project_id, source) WHERE (source IS NOT NULL);
CREATE INDEX chat_held ON chat_messages (team_id, machine_id, project_id, seq) WHERE (held = 1);
CREATE INDEX chat_agent_recent ON chat_messages (team_id, created_ms) WHERE ((data ->> 'author'::text) = 'agent'::text);
CREATE INDEX chat_remembered ON chat_messages (team_id, n) WHERE ((data ? 'remembered'::text) OR (data ? 'memoryRefreshed'::text));
CREATE INDEX chat_items_open ON chat_messages (team_id, machine_id, project_id, seq) WHERE ((data #>> '{item,state}'::text[]) = 'open'::text);
CREATE INDEX chat_checkin_offers ON chat_messages (team_id, machine_id, project_id, seq) WHERE (source ~~ 'checkin:%'::text);
CREATE INDEX chat_memory_held ON chat_messages (team_id, machine_id, project_id, seq) WHERE ((data #>> '{remembered,hold}'::text[]) = 'waiting'::text);
CREATE INDEX chat_messages_live_tail ON chat_messages (team_id, machine_id, project_id, seq DESC) WHERE (((data ->> 'author'::text) = ANY (ARRAY['lead'::text, 'human'::text])) AND ((data -> 'history'::text) IS NULL));
CREATE INDEX chat_messages_human ON chat_messages (team_id, machine_id, project_id, seq DESC) WHERE (((data ->> 'author'::text) = 'human'::text) AND ((data -> 'history'::text) IS NULL));
CREATE INDEX chat_remembered_project ON chat_messages (team_id, machine_id, project_id, n DESC) WHERE ((data ? 'remembered'::text) OR (data ? 'memoryRefreshed'::text));
CREATE INDEX chat_queued_delivery ON chat_messages (team_id, machine_id, project_id, seq DESC) WHERE ((held = 0) AND ((data ->> 'delivery'::text) = 'queued'::text) AND ((data ->> 'author'::text) = ANY (ARRAY['human'::text, 'agent'::text])));
CREATE INDEX chat_waiting_cards ON chat_messages (team_id, machine_id, project_id, seq) WHERE (((data #>> '{item,state}'::text[]) = 'open'::text) OR ((data #>> '{vaultImport,state}'::text[]) = 'open'::text) OR (((data ->> 'author'::text) = 'system'::text) AND ((data #>> '{remembered,scope}'::text[]) = 'project'::text) AND ((data #>> '{remembered,hold}'::text[]) = 'waiting'::text)));
CREATE INDEX chat_usage_sender ON chat_messages (team_id, machine_id, project_id, created_ms DESC, seq DESC);
CREATE INDEX chat_messages_visible ON chat_messages (team_id, machine_id, project_id, seq DESC) WHERE 
CASE
    WHEN (((data -> 'item'::text) IS NOT NULL) AND ((data -> 'item'::text) <> 'null'::jsonb)) THEN (((data #>> '{item,state}'::text[]) = 'open'::text) OR (((data #>> '{item,kind}'::text[]) = 'command_approval'::text) AND ((data #> '{item,byPerson}'::text[]) IS NOT NULL)) OR (((data #>> '{item,permission,preview,server}'::text[]) = 'fleetd'::text) AND ((data #>> '{item,permission,preview,tool}'::text[]) = 'project_propose'::text) AND (strpos((data #>> '{item,permission,preview,input}'::text[]), '"projectId":'::text) > 0)))
    WHEN (((data -> 'vaultImport'::text) IS NOT NULL) AND ((data -> 'vaultImport'::text) <> 'null'::jsonb)) THEN ((data #>> '{vaultImport,state}'::text[]) = 'open'::text)
    WHEN ((data ->> 'stop'::text) = 'true'::text) THEN true
    WHEN ((data ->> 'author'::text) = 'system'::text) THEN (((data #>> '{remembered,hold}'::text[]) = 'waiting'::text) AND ((data #>> '{remembered,scope}'::text[]) = 'project'::text))
    ELSE true
END;
CREATE INDEX chat_find_hidden ON chat_messages (team_id, n) WHERE (
CASE
    WHEN (((data -> 'item'::text) IS NOT NULL) AND ((data -> 'item'::text) <> 'null'::jsonb)) THEN (((data #>> '{item,state}'::text[]) = 'open'::text) OR (((data #>> '{item,kind}'::text[]) = 'command_approval'::text) AND ((data #> '{item,byPerson}'::text[]) IS NOT NULL)) OR (((data #>> '{item,permission,preview,server}'::text[]) = 'fleetd'::text) AND ((data #>> '{item,permission,preview,tool}'::text[]) = 'project_propose'::text) AND (strpos((data #>> '{item,permission,preview,input}'::text[]), '"projectId":'::text) > 0)))
    WHEN (((data -> 'vaultImport'::text) IS NOT NULL) AND ((data -> 'vaultImport'::text) <> 'null'::jsonb)) THEN ((data #>> '{vaultImport,state}'::text[]) = 'open'::text)
    WHEN ((data ->> 'stop'::text) = 'true'::text) THEN true
    WHEN ((data ->> 'author'::text) = 'system'::text) THEN ((data #>> '{remembered,hold}'::text[]) = 'waiting'::text)
    ELSE true
END IS NOT TRUE);
ALTER TABLE chat_messages ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON chat_messages USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_messages TO fleetd_service;

-- The words of each chat message, as the search reads them.
CREATE TABLE chat_find_words (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  seq bigint NOT NULL,
  created_ms bigint NOT NULL,
  fts tsvector NOT NULL,
  PRIMARY KEY (team_id, n),
  FOREIGN KEY (team_id, n) REFERENCES chat_messages ON DELETE CASCADE
);
CREATE INDEX chat_find_by_seq ON chat_find_words (team_id, machine_id, project_id, seq);
CREATE INDEX chat_find_by_time ON chat_find_words (team_id, machine_id, project_id, created_ms);
CREATE INDEX chat_find_words_gin ON chat_find_words USING gin (fts);
ALTER TABLE chat_find_words ENABLE ROW LEVEL SECURITY;
CREATE POLICY team ON chat_find_words USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_find_words TO fleetd_service;

-- How far the chat's follower is in the team's events.
CREATE TABLE chat_follow (
  team_id uuid DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid PRIMARY KEY REFERENCES teams ON DELETE CASCADE,
  cursor bigint NOT NULL,
  due boolean NOT NULL DEFAULT false
);
ALTER TABLE chat_follow ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON chat_follow USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_follow TO fleetd_service;

-- Approved commands that were sent to a machine and aren't answered yet.
CREATE TABLE chat_gated (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  request_n bigint NOT NULL,
  run_id text NOT NULL,
  machine_id text NOT NULL,
  link_id bigint NOT NULL,
  sent_ms bigint NOT NULL,
  lost_ms bigint,
  resumed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (team_id, request_n)
);
CREATE INDEX chat_gated_by_machine ON chat_gated (team_id, machine_id);
ALTER TABLE chat_gated ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON chat_gated USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_gated TO fleetd_service;

-- Where a lead was when it asked to run a command, so that it runs nowhere else.
CREATE TABLE chat_gated_asked (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  request_n bigint NOT NULL,
  asked_on text NOT NULL,
  target_stamp text,
  target_binding text,
  PRIMARY KEY (team_id, request_n)
);
ALTER TABLE chat_gated_asked ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON chat_gated_asked USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_gated_asked TO fleetd_service;

-- The messages pinned in a chat.
CREATE TABLE chat_message_pins (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  message_n bigint NOT NULL,
  pinned_ms bigint NOT NULL,
  person_id text NOT NULL,
  person_name text NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id, message_n)
);
ALTER TABLE chat_message_pins ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON chat_message_pins USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_message_pins TO fleetd_service;

-- Nudges for a reply that its chat doesn't hold yet.
CREATE TABLE chat_pending_nudges (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  source text NOT NULL,
  reason text NOT NULL,
  at_ms bigint NOT NULL,
  PRIMARY KEY (team_id, source)
);
ALTER TABLE chat_pending_nudges ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON chat_pending_nudges USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_pending_nudges TO fleetd_service;

-- The chats each person pinned.
CREATE TABLE chat_pins (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  person_id text NOT NULL,
  refs text NOT NULL,
  PRIMARY KEY (team_id, person_id)
);
ALTER TABLE chat_pins ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON chat_pins USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_pins TO fleetd_service;

-- How far back each chat's history was read.
CREATE TABLE chat_projects (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  history_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE chat_projects ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON chat_projects USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_projects TO fleetd_service;

-- How far each person has read each chat.
CREATE TABLE chat_reads (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  person_id text NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  seq bigint NOT NULL,
  PRIMARY KEY (team_id, person_id, machine_id, project_id)
);
ALTER TABLE chat_reads ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON chat_reads USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_reads TO fleetd_service;

-- What was last announced of a chat that waits, so that only a change is announced.
CREATE TABLE chat_said (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  said text NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE chat_said ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON chat_said USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_said TO fleetd_service;

-- The sections a person sorts their chats into.
CREATE TABLE chat_sections (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  person_id text NOT NULL,
  sections text NOT NULL,
  PRIMARY KEY (team_id, person_id)
);
ALTER TABLE chat_sections ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON chat_sections USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_sections TO fleetd_service;

-- The short line under a bot's name that says where things stand.
CREATE TABLE chat_status_lines (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  line text NOT NULL,
  at_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE chat_status_lines ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON chat_status_lines USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_status_lines TO fleetd_service;

-- Which orders a lead last acted on, for the tags on its messages.
CREATE TABLE chat_touches (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint GENERATED ALWAYS AS IDENTITY,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  workstream_id text NOT NULL,
  at_ms bigint NOT NULL,
  PRIMARY KEY (team_id, n)
);
CREATE INDEX chat_touches_by_project ON chat_touches (team_id, machine_id, project_id, at_ms);
ALTER TABLE chat_touches ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON chat_touches USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_touches TO fleetd_service;

-- Messages that wait for a lead's answer.
CREATE TABLE chat_unanswered (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  message_id text NOT NULL,
  state text NOT NULL,
  run_id text,
  at_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id, message_id)
);
ALTER TABLE chat_unanswered ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON chat_unanswered USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_unanswered TO fleetd_service;

-- The checklist of each bot.
CREATE TABLE checklists (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  next_id bigint NOT NULL,
  items text NOT NULL,
  updated_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE checklists ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON checklists USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON checklists TO fleetd_service;

-- The CI runs and pull requests that tasks wait for.
CREATE TABLE ci_waits (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  task_id text NOT NULL,
  url text NOT NULL,
  created_ms bigint NOT NULL,
  errors bigint NOT NULL DEFAULT 0,
  merged text,
  progress text,
  PRIMARY KEY (team_id, task_id, url)
);
ALTER TABLE ci_waits ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON ci_waits USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON ci_waits TO fleetd_service;

-- The service's own sealed copy of each of the team's Claude accounts.
CREATE TABLE claude_account_copies (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  account text NOT NULL,
  fingerprint text NOT NULL,
  sealed bytea NOT NULL,
  PRIMARY KEY (team_id, account)
);
ALTER TABLE claude_account_copies ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON claude_account_copies USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON claude_account_copies TO fleetd_service;

-- The Claude accounts a team connected.
CREATE TABLE claude_accounts (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  account text NOT NULL,
  data jsonb NOT NULL,
  slot_added timestamptz DEFAULT clock_timestamp(),
  PRIMARY KEY (team_id, account)
);
ALTER TABLE claude_accounts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON claude_accounts USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON claude_accounts TO fleetd_service;

-- Which Claude account each person picked.
CREATE TABLE claude_choices (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  person_id text NOT NULL,
  choice text NOT NULL,
  PRIMARY KEY (team_id, person_id)
);
ALTER TABLE claude_choices ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON claude_choices USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON claude_choices TO fleetd_service;

-- The team's settings for its Claude accounts.
CREATE TABLE claude_settings (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  key text NOT NULL,
  value bigint NOT NULL,
  PRIMARY KEY (team_id, key)
);
ALTER TABLE claude_settings ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON claude_settings USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON claude_settings TO fleetd_service;

-- Command lines that wait for a person to sign them in. Of no team until the person picks one.
CREATE TABLE cli_logins (
  device_hash text PRIMARY KEY,
  approve_hash text NOT NULL UNIQUE,
  user_code text NOT NULL,
  device_name text NOT NULL,
  bucket text NOT NULL,
  team_id uuid REFERENCES teams ON DELETE CASCADE,
  created_ms bigint NOT NULL,
  expires_ms bigint NOT NULL,
  polled_ms bigint,
  allowed_team uuid REFERENCES teams ON DELETE CASCADE,
  allowed_person text,
  allowed_ms bigint,
  denied_ms bigint,
  taken_ms bigint,
  allowed_role text CHECK (allowed_role = ANY (ARRAY['admin'::text, 'operate'::text, 'read'::text]))
);
CREATE INDEX cli_logins_by_bucket ON cli_logins (bucket, created_ms);
CREATE INDEX cli_logins_by_expiry ON cli_logins (expires_ms);
GRANT SELECT, INSERT, UPDATE, DELETE ON cli_logins TO fleetd_service;

-- The running instances of the service. Of no team.
CREATE TABLE instances (
  instance_id uuid PRIMARY KEY,
  name text NOT NULL UNIQUE,
  address text NOT NULL,
  version text NOT NULL,
  sockets integer NOT NULL DEFAULT 0,
  started_at timestamptz NOT NULL DEFAULT now(),
  seen_at timestamptz NOT NULL DEFAULT now(),
  abilities text[] NOT NULL DEFAULT '{}'::text[],
  draining_teams uuid[]
);
CREATE INDEX instances_seen_at ON instances (seen_at);
GRANT SELECT, INSERT, UPDATE, DELETE ON instances TO fleetd_service;

-- Which instance holds which open socket.
CREATE TABLE connections (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  instance_id uuid NOT NULL REFERENCES instances ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind = ANY (ARRAY['app'::text, 'node'::text])),
  subject text NOT NULL,
  connected_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, connection_id)
);
CREATE INDEX connections_by_instance ON connections (instance_id);
ALTER TABLE connections ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON connections USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON connections TO fleetd_service;

-- The decisions people and leads wrote down.
CREATE TABLE decisions (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint NOT NULL DEFAULT fleetd_next('decisions'),
  key text NOT NULL,
  scope_kind text NOT NULL,
  scope_id text NOT NULL,
  project_key text,
  state text NOT NULL,
  source text NOT NULL,
  at_ms bigint NOT NULL,
  data jsonb NOT NULL,
  fts tsvector GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, regexp_replace(((((key || ' '::text) || COALESCE((data ->> 'value'::text), ''::text)) || ' '::text) || COALESCE((data ->> 'why'::text), ''::text)), '[\u0001-/:-@[-`{-\u007f]+'::text, ' '::text, 'g'::text))) STORED,
  PRIMARY KEY (team_id, n)
);
CREATE INDEX decisions_active_by_key ON decisions (team_id, key, scope_kind, scope_id) WHERE (state = 'active'::text);
CREATE INDEX decisions_by_project ON decisions (team_id, project_key, at_ms);
CREATE INDEX decisions_active ON decisions (team_id, n DESC) WHERE (state = 'active'::text);
CREATE INDEX decisions_by_project_n ON decisions (team_id, project_key, n DESC) WHERE (project_key IS NOT NULL);
CREATE INDEX decisions_active_by_scope ON decisions (team_id, scope_kind, scope_id, n DESC) WHERE (state = 'active'::text);
ALTER TABLE decisions ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON decisions USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON decisions TO fleetd_service;

-- The words of a bot's reports and files, as the search reads them.
CREATE TABLE doc_find_words (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  kind text NOT NULL,
  key text NOT NULL,
  version bigint NOT NULL,
  at_ms bigint NOT NULL,
  title text NOT NULL,
  text text,
  titled tsvector NOT NULL,
  fts tsvector NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id, kind, key) INCLUDE (version)
);
CREATE INDEX doc_find_words_gin ON doc_find_words USING gin (fts);
ALTER TABLE doc_find_words ENABLE ROW LEVEL SECURITY;
CREATE POLICY team ON doc_find_words USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON doc_find_words TO fleetd_service;

-- One-time tokens that add a machine to the team.
CREATE TABLE enroll_tokens (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  hash text NOT NULL,
  machine_id text NOT NULL,
  expires_ms bigint NOT NULL,
  used_ms bigint,
  runner boolean NOT NULL DEFAULT false,
  mac boolean NOT NULL DEFAULT false,
  PRIMARY KEY (team_id, hash)
);
ALTER TABLE enroll_tokens ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON enroll_tokens USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON enroll_tokens TO fleetd_service;

-- The team's event log, in order.
CREATE TABLE events (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  seq bigint NOT NULL DEFAULT fleetd_next('events'),
  created_ms bigint NOT NULL,
  type text NOT NULL,
  machine_id text,
  data jsonb NOT NULL,
  thread_id text,
  project_id text,
  project_ref text,
  PRIMARY KEY (team_id, seq)
);
CREATE INDEX events_by_created ON events (team_id, created_ms);
CREATE INDEX events_by_project ON events (team_id, machine_id, ((data #>> '{projectId}'::text[])), seq);
CREATE INDEX events_by_type ON events (team_id, type, seq);
CREATE INDEX events_by_thread ON events (team_id, machine_id, ((data ->> 'threadId'::text)), seq) WHERE ((data ->> 'threadId'::text) IS NOT NULL);
CREATE INDEX events_by_thread_id ON events (team_id, machine_id, thread_id, seq) WHERE (thread_id IS NOT NULL);
CREATE INDEX events_by_project_id ON events (team_id, machine_id, project_id, seq) WHERE (project_id IS NOT NULL);
CREATE INDEX events_merged_by_project ON events (team_id, machine_id, project_id, seq) WHERE (type = 'pr.merged'::text);
CREATE INDEX events_lead_started ON events (team_id, machine_id, thread_id, seq) WHERE (type = 'lead.started'::text);
CREATE INDEX events_by_project_ref ON events (team_id, project_ref) WHERE (project_ref IS NOT NULL);
CREATE INDEX events_key_fallbacks ON events (team_id, created_ms) WHERE (type = 'usage.key_fallback'::text);
CREATE INDEX events_nested_ends ON events (team_id, machine_id, seq) WHERE ((thread_id IS NULL) AND (type = ANY (ARRAY['thread.completed'::text, 'thread.interrupted'::text])));
CREATE INDEX events_woken_by_project ON events (team_id, machine_id, project_id) WHERE (type = 'lead.woken'::text);
CREATE INDEX events_intent_wakes ON events (team_id, machine_id, project_id) WHERE ((type = 'lead.woken'::text) AND ((data #> '{data,triggers}'::text[]) ? 'intent'::text));
CREATE INDEX events_project_type_seq ON events (team_id, machine_id, project_id, type, seq) WHERE (project_id IS NOT NULL);
CREATE INDEX events_legacy_system_messages ON events (team_id, machine_id, project_id, seq) WHERE ((type = 'chat.message'::text) AND ((data #>> '{data,author}'::text[]) = 'system'::text));
CREATE INDEX events_machine_outages ON events (team_id, machine_id, type, seq DESC) INCLUDE (created_ms) WHERE (type = ANY (ARRAY['machine.online'::text, 'machine.degraded'::text, 'machine.offline'::text, 'machine.down'::text, 'machine.back'::text]));
CREATE INDEX chat_run_ends ON events (team_id, thread_id, created_ms) INCLUDE (machine_id, seq) WHERE (type = ANY (ARRAY['thread.completed'::text, 'thread.failed'::text, 'thread.interrupted'::text, 'thread.usage_limited'::text]));
ALTER TABLE events ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON events USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON events TO fleetd_service;

-- The GitHub account each person connected, its tokens sealed.
CREATE TABLE github_accounts (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  person_id text NOT NULL,
  data jsonb NOT NULL,
  sealed_access bytea NOT NULL,
  access_expires_ms bigint NOT NULL,
  sealed_refresh bytea,
  refresh_expires_ms bigint,
  PRIMARY KEY (team_id, person_id)
);
ALTER TABLE github_accounts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON github_accounts USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON github_accounts TO fleetd_service;

-- A team's own GitHub App.
CREATE TABLE github_app (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  id bigint NOT NULL CHECK (id = 1),
  data jsonb NOT NULL,
  sealed_key bytea NOT NULL,
  sealed_client_secret bytea,
  sealed_webhook_secret bytea,
  reach jsonb,
  read_ms bigint,
  failed_ms bigint,
  PRIMARY KEY (team_id, id)
);
ALTER TABLE github_app ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON github_app USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON github_app TO fleetd_service;

-- The GitHub tokens handed out for a team, sealed, so that they can be taken back.
CREATE TABLE github_handed_tokens (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  token_key text NOT NULL,
  kind text NOT NULL CHECK (kind = ANY (ARRAY['installation'::text, 'scoped'::text])),
  installation_id bigint,
  sealed bytea NOT NULL,
  expires_ms bigint NOT NULL,
  cut_ms bigint,
  person_id text,
  account text,
  source_key text,
  repo_scope text,
  PRIMARY KEY (team_id, token_key)
);
CREATE INDEX github_handed_tokens_cut ON github_handed_tokens (team_id, cut_ms);
ALTER TABLE github_handed_tokens ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON github_handed_tokens USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON github_handed_tokens TO fleetd_service;

-- Trips to GitHub to install the App that a person hasn't come back from yet.
CREATE TABLE github_install_rounds (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  state_hash text NOT NULL,
  person_id text NOT NULL,
  expires_ms bigint NOT NULL,
  web_return text,
  PRIMARY KEY (team_id, state_hash)
);
CREATE INDEX github_install_rounds_by_person ON github_install_rounds (team_id, person_id);
ALTER TABLE github_install_rounds ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON github_install_rounds USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON github_install_rounds TO fleetd_service;

-- Which teams an installation belongs to, for webhooks, which name no team.
CREATE TABLE github_install_teams (
  installation_id bigint NOT NULL,
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  PRIMARY KEY (installation_id, team_id)
);
CREATE INDEX github_install_teams_by_team ON github_install_teams (team_id);
GRANT SELECT, INSERT, DELETE ON github_install_teams TO fleetd_service;

-- Where the GitHub App is installed for a team, and the repos it reaches there.
CREATE TABLE github_installations (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  installation_id bigint NOT NULL,
  account text NOT NULL,
  account_type text NOT NULL,
  all_repos boolean NOT NULL,
  repos jsonb NOT NULL,
  repository_count integer NOT NULL,
  suspended boolean NOT NULL,
  bound_by text NOT NULL,
  bound_ms bigint NOT NULL,
  read_ms bigint,
  failed_ms bigint,
  unowned_ms bigint,
  unowned_reminded_ms bigint,
  PRIMARY KEY (team_id, installation_id)
);
ALTER TABLE github_installations ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON github_installations USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON github_installations TO fleetd_service;

-- The read-only tokens of orders whose agents only read.
CREATE TABLE github_order_read_tokens (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  workstream_id text NOT NULL,
  checkout_machine_id text NOT NULL,
  checkout_project_id text NOT NULL,
  repo_id text,
  person_id text,
  expires_ms bigint NOT NULL,
  margin_ms bigint NOT NULL,
  blocked bigint NOT NULL DEFAULT 0,
  repo_scope text,
  PRIMARY KEY (team_id, workstream_id, checkout_machine_id, checkout_project_id)
);
ALTER TABLE github_order_read_tokens ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON github_order_read_tokens USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON github_order_read_tokens TO fleetd_service;

-- The tokens of orders whose agents push.
CREATE TABLE github_order_tokens (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  workstream_id text NOT NULL,
  checkout_machine_id text NOT NULL,
  checkout_project_id text NOT NULL,
  repo_id text,
  person_id text,
  expires_ms bigint NOT NULL,
  margin_ms bigint NOT NULL,
  blocked bigint NOT NULL DEFAULT 0,
  repo_scope text,
  PRIMARY KEY (team_id, workstream_id, checkout_machine_id, checkout_project_id)
);
ALTER TABLE github_order_tokens ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON github_order_tokens USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON github_order_tokens TO fleetd_service;

-- What was last read of a repo on GitHub, and what its webhooks said since.
CREATE TABLE github_reads (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo text NOT NULL,
  subject text NOT NULL,
  told_ms bigint,
  read_ms bigint,
  again boolean NOT NULL DEFAULT false,
  data jsonb,
  PRIMARY KEY (team_id, repo, subject)
);
ALTER TABLE github_reads ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON github_reads USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON github_reads TO fleetd_service;

-- Trips to GitHub to make a team's own App that aren't finished.
CREATE TABLE github_rounds (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  person_id text NOT NULL,
  kind text NOT NULL,
  expires_ms bigint NOT NULL,
  PRIMARY KEY (team_id, person_id, kind)
);
ALTER TABLE github_rounds ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON github_rounds USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON github_rounds TO fleetd_service;

-- Trips to GitHub from the web app that aren't finished.
CREATE TABLE github_web_rounds (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  state_hash text NOT NULL,
  person_id text NOT NULL,
  install boolean NOT NULL,
  return_path text NOT NULL,
  expires_ms bigint NOT NULL,
  PRIMARY KEY (team_id, state_hash)
);
CREATE INDEX github_web_rounds_by_person ON github_web_rounds (team_id, person_id);
ALTER TABLE github_web_rounds ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON github_web_rounds USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON github_web_rounds TO fleetd_service;

-- The Google accounts a team's bots may use.
CREATE TABLE google_accounts (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  account_id text NOT NULL,
  auth_config_id text NOT NULL,
  session text,
  person_id text NOT NULL,
  live boolean NOT NULL DEFAULT false,
  state_hash text,
  key_id text,
  link text,
  started_ms bigint NOT NULL,
  asked_before text[] NOT NULL DEFAULT '{}'::text[],
  server text NOT NULL DEFAULT 'google',
  same_only boolean NOT NULL DEFAULT false,
  PRIMARY KEY (team_id, account_id)
);
CREATE UNIQUE INDEX google_accounts_by_state ON google_accounts (team_id, state_hash);
CREATE UNIQUE INDEX google_accounts_by_server ON google_accounts (team_id, server) WHERE live;
ALTER TABLE google_accounts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON google_accounts USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON google_accounts TO fleetd_service;

-- A single send, share or removal that was allowed, used once.
CREATE TABLE google_grants (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  session_id text NOT NULL,
  call_hash text NOT NULL,
  expires_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, session_id, call_hash)
);
ALTER TABLE google_grants ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON google_grants USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON google_grants TO fleetd_service;

-- A team's own app on a git host other than GitHub.
CREATE TABLE host_apps (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  host text NOT NULL CHECK (host = ANY (ARRAY['gitcafe'::text, 'origin'::text])),
  app_id text NOT NULL,
  installation_id text,
  account text,
  data jsonb NOT NULL,
  sealed_key bytea NOT NULL,
  PRIMARY KEY (team_id, host)
);
ALTER TABLE host_apps ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON host_apps USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON host_apps TO fleetd_service;

-- The deliveries a git host sent that were taken already, so that none counts twice. Of no team.
CREATE TABLE host_deliveries (
  host text NOT NULL,
  delivery_id text NOT NULL,
  installation_id text,
  event_type text,
  event_ms bigint,
  actor text,
  seen_ms bigint NOT NULL,
  PRIMARY KEY (host, delivery_id)
);
CREATE INDEX host_deliveries_by_installation ON host_deliveries (host, installation_id);
CREATE INDEX host_deliveries_by_seen ON host_deliveries (seen_ms);
GRANT SELECT, INSERT, DELETE ON host_deliveries TO fleetd_service;

-- The tokens of other git hosts handed out for a team, sealed, so that they can be taken back.
CREATE TABLE host_handed_tokens (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  token_key text NOT NULL,
  host text NOT NULL,
  installation_id text NOT NULL,
  reach text NOT NULL,
  sealed bytea NOT NULL,
  minted_ms bigint NOT NULL,
  expires_ms bigint NOT NULL,
  cut_ms bigint,
  PRIMARY KEY (team_id, token_key)
);
CREATE INDEX host_handed_tokens_by_reach ON host_handed_tokens (team_id, host, reach);
ALTER TABLE host_handed_tokens ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON host_handed_tokens USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON host_handed_tokens TO fleetd_service;

-- Trips to another git host to connect it that aren't finished.
CREATE TABLE host_install_rounds (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  state_hash text NOT NULL,
  host text NOT NULL,
  person_id text NOT NULL,
  opened_ms bigint NOT NULL,
  expires_ms bigint NOT NULL,
  web_return text,
  verifier text,
  subject text,
  installation_id text,
  PRIMARY KEY (team_id, state_hash)
);
CREATE INDEX host_install_rounds_by_person ON host_install_rounds (team_id, person_id);
ALTER TABLE host_install_rounds ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON host_install_rounds USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON host_install_rounds TO fleetd_service;

-- Which team an installation on another git host belongs to, for webhooks, which name no team.
CREATE TABLE host_install_teams (
  host text NOT NULL,
  installation_id text NOT NULL,
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  PRIMARY KEY (host, installation_id)
);
CREATE INDEX host_install_teams_by_team ON host_install_teams (team_id, host);
GRANT SELECT, INSERT, DELETE ON host_install_teams TO fleetd_service;

-- Where a team is connected to another git host.
CREATE TABLE host_installations (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  host text NOT NULL,
  installation_id text NOT NULL,
  app_id text NOT NULL,
  account text NOT NULL,
  actor_id text,
  bound_by text NOT NULL,
  bound_ms bigint NOT NULL,
  state text NOT NULL DEFAULT 'connected',
  held text,
  missing jsonb,
  test_ms bigint,
  test_ok boolean,
  test_said text,
  disconnect_ms bigint,
  still_installed boolean,
  changes bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, host)
);
ALTER TABLE host_installations ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON host_installations USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON host_installations TO fleetd_service;

-- The read-only tokens of orders on another git host.
CREATE TABLE host_order_read_tokens (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  workstream_id text NOT NULL,
  checkout_machine_id text NOT NULL,
  checkout_project_id text NOT NULL,
  repo_id text,
  host text NOT NULL,
  expires_ms bigint NOT NULL,
  margin_ms bigint NOT NULL,
  blocked bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, workstream_id, checkout_machine_id, checkout_project_id)
);
ALTER TABLE host_order_read_tokens ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON host_order_read_tokens USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON host_order_read_tokens TO fleetd_service;

-- The tokens of orders that push to another git host.
CREATE TABLE host_order_tokens (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  workstream_id text NOT NULL,
  checkout_machine_id text NOT NULL,
  checkout_project_id text NOT NULL,
  repo_id text,
  host text NOT NULL,
  expires_ms bigint NOT NULL,
  margin_ms bigint NOT NULL,
  blocked bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, workstream_id, checkout_machine_id, checkout_project_id)
);
ALTER TABLE host_order_tokens ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON host_order_tokens USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON host_order_tokens TO fleetd_service;

-- The newest copies of a bot's folders that are kept in the object store.
CREATE TABLE hosted_copies (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  at text NOT NULL,
  copies jsonb NOT NULL,
  PRIMARY KEY (team_id, at)
);
ALTER TABLE hosted_copies ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON hosted_copies USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON hosted_copies TO fleetd_service;

-- A person's own sign-in with a model provider, sealed, for computers the service runs.
CREATE TABLE hosted_model_signins (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  provider text NOT NULL,
  person_id text NOT NULL,
  sealed bytea NOT NULL,
  fingerprint text NOT NULL,
  plan text,
  set_ms bigint NOT NULL,
  renewing text,
  PRIMARY KEY (team_id, provider, person_id)
);
ALTER TABLE hosted_model_signins ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON hosted_model_signins USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON hosted_model_signins TO fleetd_service;

-- The orders opened from GitHub issues.
CREATE TABLE issue_orders (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo text NOT NULL,
  number bigint NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  workstream_id text,
  data jsonb NOT NULL,
  PRIMARY KEY (team_id, repo, number)
);
CREATE INDEX issue_orders_by_workstream ON issue_orders (team_id, workstream_id);
ALTER TABLE issue_orders ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON issue_orders USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON issue_orders TO fleetd_service;

-- Since when a repo's issues are watched.
CREATE TABLE issue_watch (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo text NOT NULL,
  since_ms bigint NOT NULL,
  PRIMARY KEY (team_id, repo)
);
ALTER TABLE issue_watch ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON issue_watch USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON issue_watch TO fleetd_service;

-- The work that is due later or again: an instance claims a job with a lease that runs out.
CREATE TABLE jobs (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  job_id uuid NOT NULL DEFAULT gen_random_uuid(),
  kind text NOT NULL,
  data jsonb NOT NULL DEFAULT '{}',
  due_at timestamptz NOT NULL DEFAULT now(),
  leased_until timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  error_kind text,
  error_message text,
  claim uuid,
  started_at timestamptz,
  PRIMARY KEY (team_id, job_id)
);
CREATE INDEX jobs_due ON jobs (team_id, due_at);
CREATE INDEX jobs_due_across ON jobs (due_at);
CREATE INDEX jobs_team_kind ON jobs (team_id, kind);
ALTER TABLE jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY team ON jobs USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON jobs TO fleetd_service;

-- How far a repo's base branch was read for what landed.
CREATE TABLE landing_watch (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo_key text NOT NULL,
  base text NOT NULL,
  last_sha text NOT NULL,
  since_ms bigint NOT NULL,
  PRIMARY KEY (team_id, repo_key, base)
);
ALTER TABLE landing_watch ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON landing_watch USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON landing_watch TO fleetd_service;

-- What landed on a repo's base branch, and how.
CREATE TABLE landings (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo_key text NOT NULL,
  base text NOT NULL,
  sha text NOT NULL,
  at_ms bigint NOT NULL,
  route text NOT NULL,
  pr_number bigint,
  rewrite_key text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (team_id, repo_key, base, sha)
);
CREATE INDEX landings_by_rewrite ON landings (team_id, repo_key, base, rewrite_key);
CREATE INDEX landings_by_time ON landings (team_id, repo_key, base, at_ms DESC);
ALTER TABLE landings ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON landings USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON landings TO fleetd_service;

-- The answers to leads' calls, so that a call sent twice runs once.
CREATE TABLE lead_calls_once (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  session_id text NOT NULL,
  call_id text NOT NULL,
  instance_id text NOT NULL,
  answer jsonb,
  waited boolean NOT NULL DEFAULT false,
  expires_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, session_id, call_id)
);
CREATE INDEX lead_calls_once_expired ON lead_calls_once (team_id, expires_ms);
ALTER TABLE lead_calls_once ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON lead_calls_once USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON lead_calls_once TO fleetd_service;

-- Leads that were woken once to carry on after a turn that ended badly.
CREATE TABLE lead_carried (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  cut_seq bigint,
  wake_seq bigint,
  wake_request text,
  prior_runs text[],
  mirrored_seq bigint,
  unanswered integer NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE lead_carried ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON lead_carried USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON lead_carried TO fleetd_service;

-- The workspace's copy of a lead's session on its machine.
CREATE TABLE lead_copies (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  thread_id text NOT NULL,
  cwd text NOT NULL,
  bytes bigint NOT NULL,
  sha256 text NOT NULL,
  gen integer NOT NULL,
  parts integer NOT NULL,
  copied_ms bigint NOT NULL,
  sent jsonb NOT NULL DEFAULT '[]',
  holds jsonb NOT NULL DEFAULT '[]',
  full_bytes bigint,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE lead_copies ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON lead_copies USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON lead_copies TO fleetd_service;

-- How far the leads' follower is in the team's events.
CREATE TABLE lead_follow (
  team_id uuid DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid PRIMARY KEY REFERENCES teams ON DELETE CASCADE,
  cursor bigint NOT NULL,
  due boolean NOT NULL DEFAULT false
);
ALTER TABLE lead_follow ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON lead_follow USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON lead_follow TO fleetd_service;

-- What a lead still has to follow up on.
CREATE TABLE lead_follow_up (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  obligation text NOT NULL,
  evidence text NOT NULL,
  request text,
  PRIMARY KEY (team_id, machine_id, project_id, obligation)
);
ALTER TABLE lead_follow_up ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON lead_follow_up USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON lead_follow_up TO fleetd_service;

-- The MCP servers a lead's session was started with.
CREATE TABLE lead_mcp (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  thread_id text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE lead_mcp ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON lead_mcp USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON lead_mcp TO fleetd_service;

-- Leads that run elsewhere while their machine is down.
CREATE TABLE lead_moves (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  session_id text NOT NULL,
  from_thread text NOT NULL,
  last_seen text NOT NULL,
  moved_ms bigint NOT NULL,
  agents jsonb NOT NULL DEFAULT '[]',
  PRIMARY KEY (team_id, machine_id, project_id)
);
CREATE INDEX lead_moves_session ON lead_moves (team_id, session_id);
ALTER TABLE lead_moves ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON lead_moves USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON lead_moves TO fleetd_service;

-- Sessions of a lead that was replaced, to be stopped.
CREATE TABLE lead_orphans (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  thread_id text NOT NULL,
  bot_machine_id text NOT NULL,
  bot_project_id text NOT NULL,
  created_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, thread_id)
);
ALTER TABLE lead_orphans ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON lead_orphans USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON lead_orphans TO fleetd_service;

-- Research orders whose answer hasn't reached the person yet.
CREATE TABLE lead_owed (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  workstream_id text NOT NULL,
  ended_at text NOT NULL,
  raised_ms bigint NOT NULL,
  asked_seq bigint,
  checked_seq bigint,
  ask_request text,
  ask_retried boolean NOT NULL DEFAULT false,
  result_fold text,
  result_runs text[] NOT NULL DEFAULT '{}'::text[],
  PRIMARY KEY (team_id, machine_id, project_id, workstream_id)
);
ALTER TABLE lead_owed ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON lead_owed USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON lead_owed TO fleetd_service;

-- What started each run of a lead. Never a prompt's text.
CREATE TABLE lead_run_inputs (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  thread_machine text NOT NULL,
  thread_id text NOT NULL,
  run_id text NOT NULL,
  input text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  stopped_previous boolean NOT NULL DEFAULT false,
  research_results text[] NOT NULL DEFAULT '{}'::text[],
  recovery_cut_seq bigint,
  recovery_binding_build text,
  launch_intents text[],
  recovery text,
  owes text,
  told text[] NOT NULL DEFAULT '{}'::text[],
  PRIMARY KEY (team_id, machine_id, project_id, thread_machine, thread_id, run_id)
);
CREATE INDEX lead_run_inputs_age ON lead_run_inputs (team_id, machine_id, project_id, recorded_at);
ALTER TABLE lead_run_inputs ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON lead_run_inputs USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON lead_run_inputs TO fleetd_service;
COMMENT ON COLUMN lead_run_inputs.owes IS 'Mirrors the hub. Cloud keeps each queued order trigger with the request that carries it.';
COMMENT ON COLUMN lead_run_inputs.recovery IS 'Mirrors the hub interrupted-run marker (NULL unset, empty finished, JSON pending). Cloud recovery uses lead_carried, not this field.';

-- How far the copy of each lead's transcript is.
CREATE TABLE lead_transcript_copies (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  thread_id text NOT NULL,
  thread_machine text NOT NULL,
  "offset" bigint NOT NULL,
  size bigint NOT NULL,
  sha256 text NOT NULL,
  updated_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE lead_transcript_copies ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON lead_transcript_copies USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON lead_transcript_copies TO fleetd_service;

-- What is on its way to wake a lead, in order.
CREATE TABLE lead_triggers (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint GENERATED ALWAYS AS IDENTITY,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  trigger jsonb NOT NULL,
  quiet boolean NOT NULL,
  at_ms bigint NOT NULL,
  now_at_ms bigint,
  PRIMARY KEY (team_id, n)
);
CREATE INDEX lead_triggers_by_project ON lead_triggers (team_id, machine_id, project_id, n);
ALTER TABLE lead_triggers ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON lead_triggers USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON lead_triggers TO fleetd_service;

-- Leads that were asked once to answer a message their turn left open.
CREATE TABLE lead_unanswered (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  message_id text NOT NULL,
  seq bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE lead_unanswered ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON lead_unanswered USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON lead_unanswered TO fleetd_service;

-- Messages that may have reached a lead whose machine went away: no later start sends them again.
CREATE TABLE lead_unsent_messages (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  bot_machine_id text NOT NULL,
  bot_project_id text NOT NULL,
  message_id text NOT NULL,
  unconfirmed_run text,
  PRIMARY KEY (team_id, bot_machine_id, bot_project_id, message_id)
);
ALTER TABLE lead_unsent_messages ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON lead_unsent_messages USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON lead_unsent_messages TO fleetd_service;
COMMENT ON COLUMN lead_unsent_messages.unconfirmed_run IS 'Linked send whose receipt was missing at handoff. Never include its text in later prompts.';

-- When each lead was last woken.
CREATE TABLE lead_wakes (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  flushed_ms bigint,
  idle_shown bigint,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE lead_wakes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON lead_wakes USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON lead_wakes TO fleetd_service;

-- The lead of each bot: its session, its model and where it runs.
CREATE TABLE leads (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  thread_id text NOT NULL,
  started_at text NOT NULL,
  last_wake_at text,
  session_generation bigint NOT NULL,
  profile text,
  profile_launched text,
  switch_due bigint NOT NULL DEFAULT 0,
  thread_machine text,
  switch_id uuid,
  switch_target text,
  switch_error text,
  switch_resume boolean NOT NULL DEFAULT false,
  model_handoff text,
  model_rejected boolean NOT NULL DEFAULT false,
  switch_candidate uuid,
  switch_candidate_ms bigint,
  switch_recovery text,
  linked_dispatch text,
  capacity_switch jsonb,
  switch_folder_heads jsonb,
  PRIMARY KEY (team_id, machine_id, project_id)
);
CREATE INDEX leads_by_thread ON leads (team_id, thread_id);
ALTER TABLE leads ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON leads USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON leads TO fleetd_service;
COMMENT ON COLUMN leads.capacity_switch IS 'Temporary profile and provider resets for the interrupted lead session, not a change to the bot pick.';
COMMENT ON COLUMN leads.linked_dispatch IS 'Last accepted linked lead run awaiting its machine stream receipt; scheduling only.';

-- Locks that outlast a transaction, held until they run out.
CREATE TABLE leases (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  name text NOT NULL,
  holder text NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (team_id, name)
);
ALTER TABLE leases ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON leases USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON leases TO fleetd_service;

-- Questions of the first version that wait for an answer.
CREATE TABLE legacy_asks (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint NOT NULL DEFAULT fleetd_next('legacy_asks'),
  project_key text NOT NULL,
  workstream_id text,
  key text NOT NULL,
  state text NOT NULL,
  filed_by text NOT NULL,
  batch_n bigint,
  created_ms bigint NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (team_id, n)
);
ALTER TABLE legacy_asks ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON legacy_asks USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON legacy_asks TO fleetd_service;

-- Tasks whose Mac was removed.
CREATE TABLE mac_removals (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  task_id text NOT NULL,
  PRIMARY KEY (team_id, machine_id),
  UNIQUE (team_id, task_id)
);
ALTER TABLE mac_removals ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON mac_removals USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON mac_removals TO fleetd_service;

-- The link each machine has now, and what the machine last said over it.
CREATE TABLE machine_links (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  connection_id uuid,
  link_id bigint NOT NULL,
  capabilities jsonb NOT NULL DEFAULT '[]',
  node_version text NOT NULL DEFAULT '',
  seen_ms bigint NOT NULL,
  announced text CHECK (announced = ANY (ARRAY['online'::text, 'degraded'::text])),
  runner jsonb,
  load jsonb,
  busy jsonb,
  paused jsonb,
  github_down boolean NOT NULL DEFAULT false,
  live_link bigint,
  live_since_ms bigint,
  caught_up jsonb,
  PRIMARY KEY (team_id, machine_id)
);
ALTER TABLE machine_links ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON machine_links USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON machine_links TO fleetd_service;

-- What each machine is for: agents, sessions, how many.
CREATE TABLE machine_roles (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  agents bigint NOT NULL,
  sessions bigint NOT NULL,
  max_sessions bigint,
  max_sims bigint,
  phone bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, machine_id)
);
ALTER TABLE machine_roles ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON machine_roles USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON machine_roles TO fleetd_service;

-- The team's settings for what machines are for.
CREATE TABLE machine_roles_settings (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  key text NOT NULL,
  value bigint NOT NULL,
  PRIMARY KEY (team_id, key)
);
ALTER TABLE machine_roles_settings ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON machine_roles_settings USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON machine_roles_settings TO fleetd_service;

-- The team's machines.
CREATE TABLE machines (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (team_id, machine_id)
);
ALTER TABLE machines ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON machines USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON machines TO fleetd_service;

-- The bots of a team, each on its machine.
CREATE TABLE projects (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  search text NOT NULL,
  last_activity_at text NOT NULL,
  data jsonb NOT NULL,
  check_made_ms bigint,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE projects ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON projects USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON projects TO fleetd_service;

-- Commands that run on another of the team's machines.
CREATE TABLE machine_runs (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  handle text NOT NULL,
  bot_machine text NOT NULL,
  project_id text NOT NULL,
  target_machine text NOT NULL,
  instance_id uuid NOT NULL,
  expires_ms bigint NOT NULL,
  result jsonb,
  PRIMARY KEY (team_id, handle),
  FOREIGN KEY (team_id, bot_machine, project_id) REFERENCES projects ON DELETE CASCADE,
  FOREIGN KEY (team_id, target_machine) REFERENCES machines ON DELETE CASCADE
);
ALTER TABLE machine_runs ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON machine_runs USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON machine_runs TO fleetd_service;

-- The mailboxes watched for an automation that new mail starts.
CREATE TABLE mail_watches (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  automation_id text NOT NULL,
  server text NOT NULL,
  account_id text NOT NULL,
  address text,
  query text NOT NULL,
  trigger_id text,
  started_ms bigint NOT NULL,
  look_ms bigint NOT NULL,
  told_ms bigint,
  due_ms bigint NOT NULL,
  crowded boolean NOT NULL DEFAULT false,
  woke_ms bigint NOT NULL DEFAULT 0,
  order_ms bigint NOT NULL DEFAULT 0,
  fails integer NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, automation_id),
  FOREIGN KEY (team_id, automation_id) REFERENCES automations ON DELETE CASCADE
);
CREATE INDEX mail_watches_by_trigger ON mail_watches (team_id, trigger_id);
CREATE INDEX mail_watches_by_account ON mail_watches (team_id, account_id);
ALTER TABLE mail_watches ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON mail_watches USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON mail_watches TO fleetd_service;

-- The mails a watch has seen lately, by id. Nothing of the mail itself.
CREATE TABLE mail_messages (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  automation_id text NOT NULL,
  message_id text NOT NULL,
  at_ms bigint NOT NULL,
  delivered boolean NOT NULL DEFAULT false,
  read boolean NOT NULL DEFAULT false,
  PRIMARY KEY (team_id, automation_id, message_id),
  FOREIGN KEY (team_id, automation_id) REFERENCES mail_watches ON DELETE CASCADE
);
CREATE INDEX mail_messages_by_time ON mail_messages (team_id, automation_id, at_ms);
ALTER TABLE mail_messages ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON mail_messages USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON mail_messages TO fleetd_service;

-- The MCP servers whose last test failed, and why.
CREATE TABLE mcp_failed_tests (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  name text NOT NULL,
  updated_at text NOT NULL,
  tested_on text NOT NULL,
  failed_at text NOT NULL,
  error text NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id, name)
);
ALTER TABLE mcp_failed_tests ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON mcp_failed_tests USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON mcp_failed_tests TO fleetd_service;

-- The sign-ins to MCP servers, their tokens sealed.
CREATE TABLE mcp_oauth (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  name text NOT NULL,
  data jsonb NOT NULL,
  state text,
  sealed_access bytea,
  sealed_refresh bytea,
  PRIMARY KEY (team_id, machine_id, project_id, name),
  UNIQUE (team_id, state)
);
ALTER TABLE mcp_oauth ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON mcp_oauth USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON mcp_oauth TO fleetd_service;

-- MCP servers whose secrets are still to be removed from a machine.
CREATE TABLE mcp_secret_forgets (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  name text NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id, name)
);
ALTER TABLE mcp_secret_forgets ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON mcp_secret_forgets USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON mcp_secret_forgets TO fleetd_service;

-- The MCP servers of a team and of its bots.
CREATE TABLE mcp_servers (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  name text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id, name)
);
ALTER TABLE mcp_servers ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON mcp_servers USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON mcp_servers TO fleetd_service;

-- The team's settings for MCP servers.
CREATE TABLE mcp_settings (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  key text NOT NULL,
  value bigint NOT NULL,
  PRIMARY KEY (team_id, key)
);
ALTER TABLE mcp_settings ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON mcp_settings USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON mcp_settings TO fleetd_service;

-- Changes of a memory that a message can undo.
CREATE TABLE memory_changes (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  message_id text NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  person_id text,
  created_ms bigint NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (team_id, message_id)
);
CREATE INDEX memory_changes_person ON memory_changes (team_id, person_id, created_ms DESC);
CREATE INDEX memory_changes_project ON memory_changes (team_id, machine_id, project_id, created_ms DESC);
ALTER TABLE memory_changes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON memory_changes USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON memory_changes TO fleetd_service;

-- What the workspace, each bot and each person has in memory, a row per file.
CREATE TABLE memory_files (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  person_id text NOT NULL,
  name text NOT NULL,
  text text NOT NULL,
  updated_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id, person_id, name)
);
ALTER TABLE memory_files ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON memory_files USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON memory_files TO fleetd_service;

-- Imports of an earlier memory that are running.
CREATE TABLE memory_imports (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  thread_id text NOT NULL,
  project_id text NOT NULL,
  person_id text,
  started_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, thread_id)
);
ALTER TABLE memory_imports ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON memory_imports USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON memory_imports TO fleetd_service;

-- Who taught each line of a bot's memory.
CREATE TABLE memory_lines (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  topic text NOT NULL,
  text text NOT NULL,
  person_id text,
  at_ms bigint NOT NULL,
  text_md5 text NOT NULL GENERATED ALWAYS AS (md5(text)) STORED,
  PRIMARY KEY (team_id, machine_id, project_id, topic, text_md5)
);
ALTER TABLE memory_lines ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON memory_lines USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON memory_lines TO fleetd_service;

-- What a refresh changed in a bot's memory.
CREATE TABLE memory_refresh_lines (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  message_id text NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  items text NOT NULL,
  snapshot text,
  PRIMARY KEY (team_id, message_id)
);
ALTER TABLE memory_refresh_lines ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON memory_refresh_lines USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON memory_refresh_lines TO fleetd_service;

-- The nightly refresh of each bot's memory.
CREATE TABLE memory_refreshes (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  watermark bigint NOT NULL DEFAULT 0,
  night_ms bigint,
  thread_id text,
  started_ms bigint,
  read_to bigint,
  items text NOT NULL DEFAULT '[]',
  skipped_ms bigint,
  last_run text,
  PRIMARY KEY (team_id, machine_id, project_id)
);
CREATE INDEX memory_refreshes_by_thread ON memory_refreshes (team_id, machine_id, thread_id);
ALTER TABLE memory_refreshes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON memory_refreshes USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON memory_refreshes TO fleetd_service;

-- The team's settings for memory.
CREATE TABLE memory_settings (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  key text NOT NULL,
  value bigint NOT NULL,
  PRIMARY KEY (team_id, key)
);
ALTER TABLE memory_settings ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON memory_settings USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON memory_settings TO fleetd_service;

-- The tidying of each person's own memory.
CREATE TABLE memory_tidies (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  person_id text NOT NULL,
  watermarks text NOT NULL DEFAULT '{}',
  night_ms bigint,
  due_ms bigint,
  host_machine text,
  host_project text,
  thread_id text,
  started_ms bigint,
  last_started_ms bigint,
  trigger text,
  read_to text,
  items text NOT NULL DEFAULT '[]',
  outside bigint NOT NULL DEFAULT 0,
  before text,
  seen text,
  last_run text,
  message_id text,
  line text,
  PRIMARY KEY (team_id, person_id)
);
CREATE INDEX memory_tidies_by_thread ON memory_tidies (team_id, host_machine, thread_id);
ALTER TABLE memory_tidies ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON memory_tidies USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON memory_tidies TO fleetd_service;

-- When a change passed review, for the metrics.
CREATE TABLE metric_changes (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  change_id text NOT NULL,
  review_passed_ms bigint NOT NULL,
  PRIMARY KEY (team_id, change_id)
);
ALTER TABLE metric_changes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON metric_changes USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON metric_changes TO fleetd_service;

-- Merged changes that had to be fixed or reverted afterwards.
CREATE TABLE metric_escapes (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo text NOT NULL,
  pr_number bigint NOT NULL,
  how text NOT NULL,
  by_ref text NOT NULL,
  change_id text NOT NULL,
  merged_ms bigint NOT NULL,
  found_ms bigint NOT NULL,
  level text NOT NULL,
  reviewers text NOT NULL,
  flagged bigint,
  PRIMARY KEY (team_id, repo, pr_number, how, by_ref)
);
CREATE INDEX metric_escapes_by_change ON metric_escapes (team_id, change_id);
ALTER TABLE metric_escapes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON metric_escapes USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON metric_escapes TO fleetd_service;

-- What reviews found, for the metrics.
CREATE TABLE metric_findings (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  task_id text NOT NULL,
  n bigint NOT NULL,
  change_id text NOT NULL,
  lane text NOT NULL,
  profile text,
  blocking bigint NOT NULL,
  path text,
  line bigint,
  source text NOT NULL,
  outcome text,
  PRIMARY KEY (team_id, task_id, n)
);
CREATE INDEX metric_findings_by_change ON metric_findings (team_id, change_id);
ALTER TABLE metric_findings ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON metric_findings USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON metric_findings TO fleetd_service;

-- The names a person goes by where work is counted.
CREATE TABLE metric_identities (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  identity text NOT NULL,
  src text NOT NULL,
  PRIMARY KEY (team_id, identity)
);
ALTER TABLE metric_identities ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON metric_identities USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON metric_identities TO fleetd_service;

-- What was merged, when and by which way.
CREATE TABLE metric_merges (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo text NOT NULL,
  unit_key text NOT NULL,
  machine_id text,
  project_id text,
  pr_number bigint,
  merged_ms bigint NOT NULL,
  merged_sha text,
  route text NOT NULL,
  skip_why text,
  workstream_id text,
  task_id text,
  change_id text,
  batch_pr bigint,
  requested_ms bigint,
  requested_basis text,
  pr_created_ms bigint,
  first_pr_ms bigint,
  review_passed_ms bigint,
  author_kind text,
  merged_by_kind text,
  additions bigint,
  deletions bigint,
  title text,
  url text,
  seen_claim text,
  src text NOT NULL,
  PRIMARY KEY (team_id, repo, unit_key)
);
CREATE INDEX metric_merges_by_change ON metric_merges (team_id, change_id) WHERE (change_id IS NOT NULL);
CREATE INDEX metric_merges_by_day ON metric_merges (team_id, merged_ms);
CREATE INDEX metric_merges_by_order ON metric_merges (team_id, workstream_id) WHERE (workstream_id IS NOT NULL);
CREATE INDEX metric_merges_repo_projects ON metric_merges (team_id, machine_id, project_id, repo) WHERE (machine_id IS NOT NULL);
ALTER TABLE metric_merges ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON metric_merges USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON metric_merges TO fleetd_service;

-- When a project's machine was last asked for its repo's address.
CREATE TABLE metric_origin_asks (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  asked_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE metric_origin_asks ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON metric_origin_asks USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON metric_origin_asks TO fleetd_service;

-- How long each landed change spent in each part of the train.
CREATE TABLE metric_pipeline (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  change_id text NOT NULL,
  repo text NOT NULL,
  pr_number bigint,
  merged_ms bigint NOT NULL,
  known bigint NOT NULL,
  review_ms bigint NOT NULL,
  back_ms bigint NOT NULL,
  queue_ms bigint NOT NULL,
  ci_ms bigint NOT NULL,
  merge_ms bigint NOT NULL,
  conflicts bigint NOT NULL,
  red_ci bigint NOT NULL,
  reviews bigint NOT NULL,
  blocking bigint NOT NULL,
  runs text NOT NULL,
  PRIMARY KEY (team_id, change_id)
);
CREATE INDEX metric_pipeline_by_day ON metric_pipeline (team_id, merged_ms);
ALTER TABLE metric_pipeline ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON metric_pipeline USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON metric_pipeline TO fleetd_service;

-- What the text of each merged pull request refers to.
CREATE TABLE metric_pr_texts (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo text NOT NULL,
  pr_number bigint NOT NULL,
  merged_ms bigint NOT NULL,
  refs text NOT NULL,
  files text,
  PRIMARY KEY (team_id, repo, pr_number)
);
CREATE INDEX metric_pr_texts_named ON metric_pr_texts (team_id, repo, merged_ms) WHERE (refs <> '[]'::text);
ALTER TABLE metric_pr_texts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON metric_pr_texts USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON metric_pr_texts TO fleetd_service;

-- The repos each project works on.
CREATE TABLE metric_project_repos (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  repo text NOT NULL,
  checked_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id)
);
CREATE INDEX metric_project_repos_by_repo ON metric_project_repos (team_id, repo);
ALTER TABLE metric_project_repos ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON metric_project_repos USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON metric_project_repos TO fleetd_service;

-- How far each repo was read for the metrics.
CREATE TABLE metric_repos (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo text NOT NULL,
  host text NOT NULL,
  default_branch text,
  merged_cursor_ms bigint,
  commits_cursor_sha text,
  reviews_cursor_ms bigint,
  last_ok_ms bigint,
  last_error text,
  backfilled_ms bigint,
  merged_resume text,
  merged_resume_floor bigint,
  tried_ms bigint,
  wanted_ms bigint,
  PRIMARY KEY (team_id, repo)
);
ALTER TABLE metric_repos ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON metric_repos USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON metric_repos TO fleetd_service;

-- How each merged change was reviewed.
CREATE TABLE metric_review_changes (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  change_id text NOT NULL,
  repo text NOT NULL,
  pr_number bigint NOT NULL,
  merged_ms bigint NOT NULL,
  level text NOT NULL,
  panel bigint NOT NULL,
  reviews bigint NOT NULL,
  checked bigint NOT NULL,
  PRIMARY KEY (team_id, change_id)
);
CREATE INDEX metric_review_changes_by_day ON metric_review_changes (team_id, merged_ms);
ALTER TABLE metric_review_changes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON metric_review_changes USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON metric_review_changes TO fleetd_service;

-- What each review said and used.
CREATE TABLE metric_reviews (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  task_id text NOT NULL,
  change_id text NOT NULL,
  lane text NOT NULL,
  profile text,
  verdicts bigint NOT NULL,
  blocking bigint NOT NULL,
  non_blocking bigint NOT NULL,
  output_tokens bigint NOT NULL,
  tokens bigint,
  PRIMARY KEY (team_id, task_id)
);
CREATE INDEX metric_reviews_by_change ON metric_reviews (team_id, change_id);
ALTER TABLE metric_reviews ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON metric_reviews USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON metric_reviews TO fleetd_service;

-- When people touched a piece of work, and for how long.
CREATE TABLE metric_touches (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  id bigint NOT NULL DEFAULT fleetd_next('metric_touches'),
  src text NOT NULL,
  src_key text NOT NULL,
  kind text NOT NULL,
  at_ms bigint NOT NULL,
  credit_ms bigint NOT NULL,
  end_ms bigint,
  machine_id text,
  project_id text,
  repo text,
  workstream_id text,
  pr_number bigint,
  key_id text,
  estimated bigint NOT NULL DEFAULT 0,
  outside bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, id),
  UNIQUE (team_id, src, src_key)
);
CREATE INDEX metric_touches_by_at ON metric_touches (team_id, at_ms);
CREATE INDEX metric_touches_by_project ON metric_touches (team_id, machine_id, project_id, at_ms) WHERE ((machine_id IS NOT NULL) AND (project_id IS NOT NULL));
CREATE INDEX metric_touches_by_repo ON metric_touches (team_id, repo, at_ms) WHERE (repo IS NOT NULL);
ALTER TABLE metric_touches ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON metric_touches USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON metric_touches TO fleetd_service;

-- The accounts a team connected with other model providers.
CREATE TABLE model_accounts (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  provider text NOT NULL,
  account text NOT NULL,
  data jsonb NOT NULL,
  slot_added timestamptz DEFAULT clock_timestamp(),
  PRIMARY KEY (team_id, provider, account)
);
ALTER TABLE model_accounts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON model_accounts USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON model_accounts TO fleetd_service;

-- Which account each person picked for each model provider.
CREATE TABLE model_choices (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  provider text NOT NULL,
  person_id text NOT NULL,
  choice text NOT NULL,
  PRIMARY KEY (team_id, provider, person_id)
);
ALTER TABLE model_choices ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON model_choices USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON model_choices TO fleetd_service;

-- The recommended model setup a team turned on, with what it had before.
CREATE TABLE model_setup (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  id bigint NOT NULL CHECK (id = 1),
  data jsonb NOT NULL,
  PRIMARY KEY (team_id, id)
);
ALTER TABLE model_setup ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON model_setup USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON model_setup TO fleetd_service;

-- The machine a person's sign-in with a model provider waits on.
CREATE TABLE model_signin_on (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  provider text NOT NULL,
  person_id text NOT NULL,
  machine_id text NOT NULL,
  until_ms bigint NOT NULL,
  account text,
  attempt uuid,
  PRIMARY KEY (team_id, provider, person_id)
);
ALTER TABLE model_signin_on ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON model_signin_on USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON model_signin_on TO fleetd_service;

-- The public key each machine proves itself with.
CREATE TABLE node_keys (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  pub_key text NOT NULL,
  fingerprint text,
  PRIMARY KEY (team_id, machine_id)
);
ALTER TABLE node_keys ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON node_keys USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON node_keys TO fleetd_service;

-- The update of each machine to a newer build, and how it goes.
CREATE TABLE node_updates (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  to_version text NOT NULL,
  state text NOT NULL,
  stage text,
  message text NOT NULL DEFAULT '',
  by_ms bigint,
  link_id bigint,
  asked_ms bigint,
  updated_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id)
);
ALTER TABLE node_updates ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON node_updates USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON node_updates TO fleetd_service;

-- The writes and deletes in the object store that are under way.
CREATE TABLE object_moves (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind = ANY (ARRAY['write'::text, 'delete'::text])),
  path text NOT NULL,
  growth bigint NOT NULL DEFAULT 0,
  at_ms bigint NOT NULL,
  flushing_until_ms bigint,
  PRIMARY KEY (team_id, id)
);
CREATE INDEX object_moves_path ON object_moves (team_id, path);
ALTER TABLE object_moves ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON object_moves USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON object_moves TO fleetd_service;

-- One row per team, locked while what a write needs is counted.
CREATE TABLE object_room (
  team_id uuid DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid PRIMARY KEY REFERENCES teams ON DELETE CASCADE
);
ALTER TABLE object_room ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON object_room USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON object_room TO fleetd_service;

-- A person's token for importing from 1Password, sealed.
CREATE TABLE onepassword_tokens (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  person_id text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (team_id, person_id)
);
ALTER TABLE onepassword_tokens ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON onepassword_tokens USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON onepassword_tokens TO fleetd_service;

-- The variables given to one order, by name. Their values are in the vault.
CREATE TABLE order_env (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  workstream_id text NOT NULL,
  name text NOT NULL,
  fingerprint text NOT NULL,
  bytes bigint NOT NULL,
  request_id text NOT NULL,
  updated_at text NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id, workstream_id, name)
);
ALTER TABLE order_env ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON order_env USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON order_env TO fleetd_service;

-- The codes that pair a device or invite a person, hashed.
CREATE TABLE pair_codes (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  hash text NOT NULL,
  name text,
  expires_ms bigint NOT NULL,
  used_ms bigint,
  role text NOT NULL DEFAULT 'operate',
  person_id text,
  invite_id text,
  created_ms bigint,
  created_by text,
  revoked_ms bigint,
  machine_id text,
  failures bigint NOT NULL DEFAULT 0,
  workspace text,
  PRIMARY KEY (team_id, hash)
);
CREATE UNIQUE INDEX pair_codes_by_invite ON pair_codes (team_id, invite_id);
ALTER TABLE pair_codes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON pair_codes USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON pair_codes TO fleetd_service;

-- Wrong pairing codes tried, by remote address, for a minute.
CREATE TABLE pair_failures (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  failure_id uuid NOT NULL DEFAULT gen_random_uuid(),
  bucket text NOT NULL,
  at_ms bigint NOT NULL,
  PRIMARY KEY (team_id, failure_id)
);
CREATE INDEX pair_failures_by_bucket ON pair_failures (team_id, bucket, at_ms);
ALTER TABLE pair_failures ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON pair_failures USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON pair_failures TO fleetd_service;

-- How many wrong pairing codes a team had in an hour, from everywhere together.
CREATE TABLE pair_wrong_codes (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  window_ms bigint NOT NULL,
  count integer NOT NULL,
  PRIMARY KEY (team_id, window_ms)
);
ALTER TABLE pair_wrong_codes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON pair_wrong_codes USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON pair_wrong_codes TO fleetd_service;

-- The people of a team and their roles.
CREATE TABLE people (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  person_id text NOT NULL,
  name text NOT NULL,
  role text NOT NULL,
  created_ms bigint NOT NULL,
  removed_ms bigint,
  tz text,
  replays text CHECK (replays = ANY (ARRAY['no'::text, 'yes'::text])),
  PRIMARY KEY (team_id, person_id)
);
ALTER TABLE people ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON people USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON people TO fleetd_service;

-- The picture each person set.
CREATE TABLE person_avatars (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  person_id text NOT NULL,
  avatar text NOT NULL,
  jpeg bytea NOT NULL,
  set_ms bigint NOT NULL,
  PRIMARY KEY (team_id, person_id)
);
ALTER TABLE person_avatars ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON person_avatars USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON person_avatars TO fleetd_service;

-- The computers people let their own bots use.
CREATE TABLE personal_computers (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  computer_id text NOT NULL,
  person_id text NOT NULL,
  name text NOT NULL,
  platform text NOT NULL,
  pub_key text NOT NULL,
  created_ms bigint NOT NULL,
  last_seen_ms bigint,
  revoked_ms bigint,
  PRIMARY KEY (team_id, computer_id)
);
CREATE INDEX personal_computers_person_idx ON personal_computers (team_id, person_id) WHERE (revoked_ms IS NULL);
ALTER TABLE personal_computers ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON personal_computers USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON personal_computers TO fleetd_service;

-- The link of each personal computer.
CREATE TABLE personal_computer_links (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  computer_id text NOT NULL,
  link_id bigint NOT NULL DEFAULT 1,
  connection_id uuid,
  instance_id uuid,
  active jsonb,
  connected_ms bigint,
  seen_ms bigint,
  PRIMARY KEY (team_id, computer_id),
  FOREIGN KEY (team_id, computer_id) REFERENCES personal_computers ON DELETE CASCADE
);
ALTER TABLE personal_computer_links ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON personal_computer_links USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON personal_computer_links TO fleetd_service;

-- Commands that run on a person's own computer.
CREATE TABLE personal_computer_runs (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  handle text NOT NULL,
  computer_id text NOT NULL,
  person_id text NOT NULL,
  bot_machine text NOT NULL,
  project_id text NOT NULL,
  link_id bigint NOT NULL,
  instance_id uuid NOT NULL,
  command_summary text NOT NULL,
  timeout_sec integer NOT NULL,
  stopped boolean NOT NULL DEFAULT false,
  stopped_by_person boolean NOT NULL DEFAULT false,
  expires_ms bigint NOT NULL,
  result jsonb,
  PRIMARY KEY (team_id, handle),
  FOREIGN KEY (team_id, bot_machine, project_id) REFERENCES projects ON DELETE CASCADE,
  FOREIGN KEY (team_id, computer_id) REFERENCES personal_computers ON DELETE CASCADE
);
CREATE INDEX personal_computer_runs_expires_idx ON personal_computer_runs (team_id, expires_ms);
ALTER TABLE personal_computer_runs ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON personal_computer_runs USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON personal_computer_runs TO fleetd_service;

-- The team's text on which profile suits what.
CREATE TABLE profile_guide (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  id bigint NOT NULL DEFAULT 1 CHECK (id = 1),
  guide text NOT NULL,
  PRIMARY KEY (team_id, id)
);
ALTER TABLE profile_guide ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON profile_guide USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON profile_guide TO fleetd_service;

-- The model profiles of a team.
CREATE TABLE profiles (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  id bigint NOT NULL DEFAULT fleetd_next('profiles'),
  name text NOT NULL,
  model text NOT NULL,
  effort text NOT NULL,
  fast bigint NOT NULL DEFAULT 0,
  is_default bigint NOT NULL DEFAULT 0,
  refused text,
  set_at text NOT NULL,
  is_lead bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, id),
  UNIQUE (team_id, name)
);
CREATE INDEX profiles_by_model ON profiles (team_id, model);
CREATE UNIQUE INDEX profiles_one_default ON profiles (team_id, is_default) WHERE (is_default = 1);
CREATE UNIQUE INDEX profiles_one_lead ON profiles (team_id, is_lead) WHERE (is_lead = 1);
ALTER TABLE profiles ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON profiles USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON profiles TO fleetd_service;

-- How each bot asks before it acts.
CREATE TABLE project_approvals (
  team_id uuid CONSTRAINT navi_approvals_team_id_not_null NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text CONSTRAINT navi_approvals_machine_id_not_null NOT NULL,
  project_id text CONSTRAINT navi_approvals_project_id_not_null NOT NULL,
  mode text CONSTRAINT navi_approvals_mode_not_null NOT NULL,
  model text,
  effort text,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE project_approvals ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON project_approvals USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON project_approvals TO fleetd_service;

-- Which question of another bot an order answers.
CREATE TABLE project_ask_orders (
  team_id uuid CONSTRAINT navi_ask_orders_team_id_not_null NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  workstream_id text CONSTRAINT navi_ask_orders_workstream_id_not_null NOT NULL,
  n bigint CONSTRAINT navi_ask_orders_n_not_null NOT NULL,
  PRIMARY KEY (team_id, workstream_id, n)
);
CREATE INDEX project_ask_orders_by_n ON project_ask_orders (team_id, n);
ALTER TABLE project_ask_orders ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON project_ask_orders USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON project_ask_orders TO fleetd_service;

-- Questions one bot asked another.
CREATE TABLE project_asks (
  team_id uuid CONSTRAINT navi_asks_team_id_not_null NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint CONSTRAINT navi_asks_n_not_null NOT NULL DEFAULT fleetd_next('project_asks'),
  from_machine_id text CONSTRAINT navi_asks_from_machine_id_not_null NOT NULL,
  from_project_id text CONSTRAINT navi_asks_from_project_id_not_null NOT NULL,
  to_machine_id text CONSTRAINT navi_asks_to_machine_id_not_null NOT NULL,
  to_project_id text CONSTRAINT navi_asks_to_project_id_not_null NOT NULL,
  text text CONSTRAINT navi_asks_text_not_null NOT NULL,
  at_ms bigint CONSTRAINT navi_asks_at_ms_not_null NOT NULL,
  reply bigint,
  PRIMARY KEY (team_id, n)
);
CREATE INDEX project_asks_by_from ON project_asks (team_id, from_machine_id, from_project_id, n DESC);
ALTER TABLE project_asks ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON project_asks USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON project_asks TO fleetd_service;

-- What was approved for a bot without asking a person.
CREATE TABLE project_auto_approved (
  team_id uuid CONSTRAINT navi_auto_approved_team_id_not_null NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint CONSTRAINT navi_auto_approved_n_not_null NOT NULL DEFAULT fleetd_next('project_auto_approved'),
  machine_id text CONSTRAINT navi_auto_approved_machine_id_not_null NOT NULL,
  project_id text CONSTRAINT navi_auto_approved_project_id_not_null NOT NULL,
  at_ms bigint CONSTRAINT navi_auto_approved_at_ms_not_null NOT NULL,
  data jsonb CONSTRAINT navi_auto_approved_data_not_null NOT NULL,
  PRIMARY KEY (team_id, n)
);
CREATE INDEX project_auto_approved_by_project ON project_auto_approved (team_id, machine_id, project_id, n);
ALTER TABLE project_auto_approved ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON project_auto_approved USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON project_auto_approved TO fleetd_service;

-- The picture of each bot.
CREATE TABLE project_avatars (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  avatar text NOT NULL,
  jpeg bytea NOT NULL,
  set_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE project_avatars ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON project_avatars USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON project_avatars TO fleetd_service;

-- Where a bot's repos are checked out on each machine.
CREATE TABLE project_checkouts (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  bot_machine_id text NOT NULL,
  bot_project_id text NOT NULL,
  run_machine_id text NOT NULL,
  repo_name text NOT NULL DEFAULT '',
  node_project_id text NOT NULL,
  workspace_root text NOT NULL,
  updated_ms bigint NOT NULL,
  PRIMARY KEY (team_id, bot_machine_id, bot_project_id, run_machine_id, repo_name)
);
CREATE INDEX project_checkouts_by_node ON project_checkouts (team_id, run_machine_id, node_project_id);
ALTER TABLE project_checkouts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON project_checkouts USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON project_checkouts TO fleetd_service;

-- The clones of repos that are running.
CREATE TABLE project_clones (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  add_id text NOT NULL,
  machine_id text NOT NULL,
  repo text NOT NULL,
  path text NOT NULL,
  started_ms bigint NOT NULL,
  last_ms bigint NOT NULL,
  last_phase text NOT NULL,
  last_percent integer NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, add_id)
);
ALTER TABLE project_clones ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON project_clones USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON project_clones TO fleetd_service;

-- The variables of each bot: a secret's value is in the vault, here is its fingerprint.
CREATE TABLE project_env (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  name text NOT NULL,
  kind text NOT NULL,
  value text,
  fingerprint text,
  bytes bigint NOT NULL,
  updated_at text NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id, name),
  CHECK (((kind = 'plain'::text) AND (fingerprint IS NULL)) OR ((kind = 'secret'::text) AND (value IS NULL) AND (fingerprint IS NOT NULL)))
);
ALTER TABLE project_env ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON project_env USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON project_env TO fleetd_service;

-- Bots that are being deleted.
CREATE TABLE project_erases (
  team_id uuid CONSTRAINT navi_erases_team_id_not_null NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text CONSTRAINT navi_erases_machine_id_not_null NOT NULL,
  project_id text CONSTRAINT navi_erases_project_id_not_null NOT NULL,
  asked_ms bigint CONSTRAINT navi_erases_asked_ms_not_null NOT NULL,
  ask text,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE project_erases ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON project_erases USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON project_erases TO fleetd_service;

-- The icon of each bot.
CREATE TABLE project_icons (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  face text NOT NULL,
  color text NOT NULL,
  set_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE project_icons ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON project_icons USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON project_icons TO fleetd_service;

-- The profiles a bot may use.
CREATE TABLE project_profiles (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  profile_id bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id, profile_id)
);
ALTER TABLE project_profiles ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON project_profiles USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON project_profiles TO fleetd_service;

-- The bots made from a lead's proposal, each once.
CREATE TABLE project_proposals (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  request_id text NOT NULL,
  proposal text NOT NULL,
  result jsonb,
  made_ms bigint NOT NULL,
  project_id text,
  inspect jsonb,
  PRIMARY KEY (team_id, request_id)
);
CREATE INDEX project_proposals_by_proposal ON project_proposals (team_id, proposal, made_ms);
CREATE UNIQUE INDEX project_proposals_by_id ON project_proposals (team_id, project_id) WHERE (project_id IS NOT NULL);
ALTER TABLE project_proposals ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON project_proposals USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON project_proposals TO fleetd_service;

-- The settings of each bot.
CREATE TABLE project_settings (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  setup text,
  only_me bigint NOT NULL DEFAULT 0,
  owner_person text,
  archived_ms bigint,
  card_ref text,
  created_ms bigint,
  created_by_key text,
  created_by_name text,
  avatar_color text,
  avatar_shape text,
  lead_profile bigint,
  issue_orders bigint,
  merges text,
  merge_rules text,
  merge_mode text,
  review_level text,
  review_second text,
  profile_guide text,
  review_second_model text,
  review_second_fast bigint NOT NULL DEFAULT 0,
  review_second_effort text,
  proof_by_use bigint,
  cheap_helpers bigint,
  simple_mode bigint,
  own_machines_only boolean NOT NULL DEFAULT false,
  intro_repo_requested boolean,
  repo_skills jsonb,
  deployments jsonb,
  archived_by text,
  PRIMARY KEY (team_id, machine_id, project_id)
);
CREATE INDEX project_settings_by_owner ON project_settings (team_id, owner_person) WHERE (owner_person IS NOT NULL);
ALTER TABLE project_settings ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON project_settings USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON project_settings TO fleetd_service;
COMMENT ON COLUMN project_settings.deployments IS 'Whether the bot''s GitHub repo has deployments, as GitHub last said: {repo, at, has, refused}.';
COMMENT ON COLUMN project_settings.intro_repo_requested IS 'A requested checkout started. Once no attachment is pending, the lead can greet even if no checkout succeeded.';
COMMENT ON COLUMN project_settings.own_machines_only IS 'Keep agents and machine tools on this bot''s linked machine, even when it is full.';
COMMENT ON COLUMN project_settings.repo_skills IS 'The bot''s repo''s skills as its checkout last listed them: {on, skills, asOf, why}. on is the checkout they are of; why is what a later read failed with, absent once one succeeds.';
COMMENT ON COLUMN project_settings.simple_mode IS 'Simple view on every device: 1 for on, NULL for off (default).';

-- Changes of a bot's setup that a message can undo.
CREATE TABLE project_setup_changes (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  message_id text NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  before text NOT NULL,
  picture bytea,
  at_ms bigint NOT NULL,
  label text,
  undone_ms bigint,
  PRIMARY KEY (team_id, message_id)
);
CREATE INDEX project_setup_changes_project ON project_setup_changes (team_id, machine_id, project_id);
ALTER TABLE project_setup_changes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON project_setup_changes USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON project_setup_changes TO fleetd_service;

-- The repos that a bot's setup clones.
CREATE TABLE project_setup_clones (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  add_id text NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  repo text NOT NULL,
  path text NOT NULL,
  proposed text,
  PRIMARY KEY (team_id, add_id)
);
ALTER TABLE project_setup_clones ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON project_setup_clones USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON project_setup_clones TO fleetd_service;

-- The sites a bot may visit without asking.
CREATE TABLE project_sites (
  team_id uuid CONSTRAINT navi_sites_team_id_not_null NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text CONSTRAINT navi_sites_machine_id_not_null NOT NULL,
  project_id text CONSTRAINT navi_sites_project_id_not_null NOT NULL,
  site text CONSTRAINT navi_sites_site_not_null NOT NULL,
  allowed_ms bigint CONSTRAINT navi_sites_allowed_ms_not_null NOT NULL,
  allowed_by text CONSTRAINT navi_sites_allowed_by_not_null NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id, site)
);
ALTER TABLE project_sites ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON project_sites USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON project_sites TO fleetd_service;

-- The prompts a team or a bot has its own text for.
CREATE TABLE prompt_overrides (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  id text NOT NULL,
  text text NOT NULL,
  base text,
  PRIMARY KEY (team_id, machine_id, project_id, id)
);
ALTER TABLE prompt_overrides ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON prompt_overrides USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON prompt_overrides TO fleetd_service;

-- The shipped prompts a team has kept, by a digest.
CREATE TABLE prompt_releases (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  defaults text NOT NULL,
  PRIMARY KEY (team_id, defaults)
);
ALTER TABLE prompt_releases ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON prompt_releases USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON prompt_releases TO fleetd_service;

-- The prompts a release renamed. Kept for the hub's tables: no team has rows here.
CREATE TABLE prompt_renames (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  old_id text NOT NULL,
  new_id text NOT NULL,
  PRIMARY KEY (team_id, old_id)
);
ALTER TABLE prompt_renames ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON prompt_renames USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON prompt_renames TO fleetd_service;

-- The text of every prompt that was used, once.
CREATE TABLE prompt_versions (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  ref text NOT NULL,
  text text NOT NULL,
  PRIMARY KEY (team_id, ref)
);
ALTER TABLE prompt_versions ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON prompt_versions USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON prompt_versions TO fleetd_service;

-- Providers that no longer exist and that a team had connected, so that it is told once.
CREATE TABLE providers_removed (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  provider text NOT NULL,
  at_ms bigint NOT NULL,
  PRIMARY KEY (team_id, provider)
);
ALTER TABLE providers_removed ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON providers_removed USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON providers_removed TO fleetd_service;

-- The phones that get a person's notifications.
CREATE TABLE push_devices (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  device_id text NOT NULL,
  person_id text NOT NULL,
  key_id text NOT NULL,
  platform text NOT NULL,
  token text NOT NULL,
  public_key text NOT NULL,
  name text NOT NULL,
  created_ms bigint NOT NULL,
  last_sent_ms bigint,
  n bigint GENERATED BY DEFAULT AS IDENTITY,
  notify text,
  chats text,
  badge bigint,
  PRIMARY KEY (team_id, device_id),
  UNIQUE (team_id, token)
);
CREATE INDEX push_devices_by_person ON push_devices (team_id, person_id);
ALTER TABLE push_devices ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON push_devices USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON push_devices TO fleetd_service;

-- How far the notifications are in the team's events.
CREATE TABLE push_follow (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  id bigint NOT NULL DEFAULT 1 CHECK (id = 1),
  seq bigint NOT NULL,
  sent jsonb NOT NULL DEFAULT '[]',
  PRIMARY KEY (team_id, id)
);
ALTER TABLE push_follow ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON push_follow USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON push_follow TO fleetd_service;

-- The relay that carries a team's notifications.
CREATE TABLE push_relay (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  id bigint NOT NULL CHECK (id = 1),
  url text NOT NULL,
  key_sealed text,
  PRIMARY KEY (team_id, id)
);
ALTER TABLE push_relay ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON push_relay USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON push_relay TO fleetd_service;

-- Messages that wait to be sent to a session.
CREATE TABLE queued_writes (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  write_id bigint NOT NULL DEFAULT nextval('queued_writes_order'::regclass),
  machine_id text NOT NULL,
  thread_id text NOT NULL,
  client_request_id text NOT NULL,
  message text NOT NULL,
  wake_id text,
  queued_ms bigint NOT NULL,
  expires_ms bigint NOT NULL,
  mode text,
  steer_id text,
  sending_ms bigint,
  sent_ms bigint,
  overdue_ms bigint,
  steer_riders jsonb,
  main_red_only boolean,
  send_schedule jsonb,
  draft_id text,
  PRIMARY KEY (team_id, write_id),
  UNIQUE (team_id, client_request_id)
);
CREATE INDEX queued_writes_by_machine ON queued_writes (team_id, machine_id, write_id);
ALTER TABLE queued_writes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON queued_writes USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON queued_writes TO fleetd_service;
COMMENT ON COLUMN queued_writes.send_schedule IS 'Original mode and lead group for an idempotent send whose acknowledgement may have been lost.';

-- The keys of machines that were removed, which stay refused.
CREATE TABLE removed_node_keys (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  pub_key text NOT NULL,
  removed_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id)
);
ALTER TABLE removed_node_keys ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON removed_node_keys USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON removed_node_keys TO fleetd_service;

-- The repos of each bot.
CREATE TABLE repos (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint NOT NULL DEFAULT fleetd_next('repos'),
  machine_id text NOT NULL,
  project_id text NOT NULL,
  name text NOT NULL,
  checkout_machine_id text NOT NULL,
  checkout_project_id text NOT NULL,
  repo_key text,
  base text,
  setup text,
  remote_url text,
  fleetd_created boolean,
  remote_used text,
  PRIMARY KEY (team_id, n),
  CONSTRAINT repos_team_id_machine_id_project_id_checkout_machine_id_che_key UNIQUE (team_id, machine_id, project_id, checkout_machine_id, checkout_project_id),
  UNIQUE (team_id, machine_id, project_id, name)
);
CREATE INDEX repos_by_checkout ON repos (team_id, checkout_machine_id, checkout_project_id);
CREATE INDEX repos_by_key ON repos (team_id, repo_key);
ALTER TABLE repos ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON repos USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON repos TO fleetd_service;

-- What waits for a person: questions, approvals.
CREATE TABLE requests (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint NOT NULL DEFAULT fleetd_next('requests'),
  project_key text NOT NULL,
  kind text NOT NULL,
  state text NOT NULL,
  created_ms bigint NOT NULL,
  data jsonb NOT NULL,
  lead_handoff smallint NOT NULL DEFAULT 0,
  login_session text,
  handed_over boolean,
  entering_until_ms bigint,
  PRIMARY KEY (team_id, n)
);
CREATE INDEX requests_by_project ON requests (team_id, project_key, n);
CREATE INDEX requests_unsettled ON requests (team_id, state) WHERE (state = ANY (ARRAY['open'::text, 'approved'::text]));
CREATE INDEX requests_purchases_by_project ON requests (team_id, project_key, n DESC) WHERE ((kind = 'approval'::text) AND ((data -> 'purchase'::text) IS NOT NULL));
CREATE INDEX requests_login_sessions ON requests (team_id, login_session, project_key) WHERE ((state = 'stored'::text) AND (login_session IS NOT NULL));
ALTER TABLE requests ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON requests USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON requests TO fleetd_service;

-- What research orders still owe the person who asked.
CREATE TABLE research_owed (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  workstream_id text NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  through_ms bigint NOT NULL,
  raised_ms bigint NOT NULL,
  asked_ms bigint,
  ask_request text,
  checked_seq bigint,
  settled_ms bigint,
  settled text,
  PRIMARY KEY (team_id, workstream_id)
);
CREATE INDEX research_owed_open ON research_owed (team_id, machine_id, project_id) WHERE (settled_ms IS NULL);
ALTER TABLE research_owed ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON research_owed USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON research_owed TO fleetd_service;

-- The commit and patch each review task read.
CREATE TABLE review_bindings (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  task_id text NOT NULL,
  pr_head_sha text NOT NULL,
  patch_id text NOT NULL,
  blocking bigint NOT NULL,
  non_blocking bigint NOT NULL,
  PRIMARY KEY (team_id, task_id, pr_head_sha)
);
ALTER TABLE review_bindings ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON review_bindings USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON review_bindings TO fleetd_service;

-- The patches of a change that a review holds back.
CREATE TABLE review_blocked (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  change_id text NOT NULL,
  patch_id text NOT NULL,
  at_ms bigint NOT NULL,
  PRIMARY KEY (team_id, change_id, patch_id)
);
ALTER TABLE review_blocked ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON review_blocked USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON review_blocked TO fleetd_service;

-- The checks of a review's findings.
CREATE TABLE review_checks (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  task_id text NOT NULL,
  n bigint NOT NULL,
  check_task text,
  outcome text,
  why text,
  at_ms bigint,
  kind text,
  company text,
  model text,
  repro text,
  check_id text,
  blocking bigint,
  out_of_scope bigint,
  duplicate_of text,
  PRIMARY KEY (team_id, task_id, n)
);
CREATE INDEX review_checks_by_check ON review_checks (team_id, check_task) WHERE (check_task IS NOT NULL);
ALTER TABLE review_checks ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON review_checks USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON review_checks TO fleetd_service;

-- The rounds in which a change's reviewers and its author settle what is open.
CREATE TABLE review_councils (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  change_id text NOT NULL,
  first_size bigint,
  budget bigint,
  last_size bigint,
  extra_rounds bigint NOT NULL DEFAULT 0,
  round bigint NOT NULL DEFAULT 0,
  needs_you text,
  choice text,
  snapshot text,
  updated_ms bigint NOT NULL,
  delta_patch text,
  delta text,
  plan text,
  PRIMARY KEY (team_id, change_id)
);
ALTER TABLE review_councils ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON review_councils USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON review_councils TO fleetd_service;

-- Changes whose reviews went on for too many rounds.
CREATE TABLE review_escalations (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  change_id text NOT NULL,
  rounds bigint NOT NULL,
  at_ms bigint NOT NULL,
  PRIMARY KEY (team_id, change_id)
);
ALTER TABLE review_escalations ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON review_escalations USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON review_escalations TO fleetd_service;

-- What a review left for later, as a task.
CREATE TABLE review_followups (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  change_id text NOT NULL,
  fingerprint text NOT NULL,
  title text NOT NULL,
  task_id text,
  at_ms bigint NOT NULL,
  PRIMARY KEY (team_id, change_id, fingerprint)
);
ALTER TABLE review_followups ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON review_followups USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON review_followups TO fleetd_service;

-- The reviewers picked for a change, and why.
CREATE TABLE review_panels (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  change_id text NOT NULL,
  patch_id text NOT NULL,
  lanes text NOT NULL,
  why text NOT NULL,
  note text,
  at_ms bigint NOT NULL DEFAULT 0,
  posted_ms bigint,
  PRIMARY KEY (team_id, change_id, patch_id)
);
ALTER TABLE review_panels ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON review_panels USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON review_panels TO fleetd_service;

-- The patch each head of a change stands for, so that a rebase alone needs no new review.
CREATE TABLE review_patch_ids (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  change_id text NOT NULL,
  head_sha text NOT NULL,
  patch_id text NOT NULL,
  base_ref text,
  PRIMARY KEY (team_id, change_id, head_sha)
);
ALTER TABLE review_patch_ids ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON review_patch_ids USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON review_patch_ids TO fleetd_service;
COMMENT ON COLUMN review_patch_ids.base_ref IS 'PR base branch used to compute this patch ID. Older rows must be checked against the current base.';

-- The people's reviews of a pull request, as last read.
CREATE TABLE review_people (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  pr_key text NOT NULL,
  read_ms bigint NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (team_id, pr_key)
);
ALTER TABLE review_people ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON review_people USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON review_people TO fleetd_service;

-- The people's reviews that were passed on already.
CREATE TABLE review_people_sent (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  pr_key text NOT NULL,
  key text NOT NULL,
  PRIMARY KEY (team_id, pr_key, key)
);
ALTER TABLE review_people_sent ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON review_people_sent USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON review_people_sent TO fleetd_service;

-- The comment on a pull request that shows how its review goes.
CREATE TABLE review_posts (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  pr_key text NOT NULL,
  comment_id bigint NOT NULL,
  rounds text NOT NULL,
  comment_ref text,
  PRIMARY KEY (team_id, pr_key)
);
ALTER TABLE review_posts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON review_posts USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON review_posts TO fleetd_service;

-- Whether a rebase of a change kept what was reviewed.
CREATE TABLE review_rebases (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  change_id text NOT NULL,
  patch_id text NOT NULL,
  head_sha text NOT NULL,
  from_task text NOT NULL,
  from_head text NOT NULL,
  from_base text NOT NULL,
  base text NOT NULL,
  outcome text NOT NULL,
  files text NOT NULL,
  PRIMARY KEY (team_id, change_id, patch_id)
);
ALTER TABLE review_rebases ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON review_rebases USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON review_rebases TO fleetd_service;

-- Each round of a change's review.
CREATE TABLE review_rounds (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  change_id text NOT NULL,
  round bigint NOT NULL,
  patch_id text NOT NULL,
  head_sha text NOT NULL,
  diff_size bigint,
  findings text NOT NULL,
  at_ms bigint NOT NULL,
  PRIMARY KEY (team_id, change_id, round)
);
ALTER TABLE review_rounds ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON review_rounds USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON review_rounds TO fleetd_service;

-- Changes whose review was told to be stuck.
CREATE TABLE review_stalls (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  change_id text NOT NULL,
  patch_id text NOT NULL,
  PRIMARY KEY (team_id, change_id, patch_id)
);
ALTER TABLE review_stalls ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON review_stalls USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON review_stalls TO fleetd_service;

-- The tasks that review a change.
CREATE TABLE review_tasks (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  task_id text NOT NULL,
  change_id text NOT NULL,
  role text NOT NULL,
  patch_id text NOT NULL,
  nudged bigint NOT NULL DEFAULT 0,
  lane text,
  company text,
  model text,
  head_sha text,
  PRIMARY KEY (team_id, task_id)
);
CREATE INDEX review_tasks_by_change ON review_tasks (team_id, change_id);
ALTER TABLE review_tasks ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON review_tasks USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON review_tasks TO fleetd_service;

-- What each review decided.
CREATE TABLE review_verdicts (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint NOT NULL DEFAULT fleetd_next('review_verdicts'),
  task_id text NOT NULL,
  pr_key text,
  sha text NOT NULL,
  blocking bigint NOT NULL,
  at_ms bigint NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (team_id, n)
);
CREATE INDEX review_verdicts_by_pr ON review_verdicts (team_id, pr_key, n DESC) WHERE (pr_key IS NOT NULL);
ALTER TABLE review_verdicts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON review_verdicts USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON review_verdicts TO fleetd_service;

-- The newest rollout of builds that the service has read. Of no team.
CREATE TABLE rollout_read (
  id integer DEFAULT 1 PRIMARY KEY CHECK (id = 1),
  serial bigint NOT NULL,
  read_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE ON rollout_read TO fleetd_service;

-- Who waits for a free place on a machine to open a screen.
CREATE TABLE screen_waits (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  wait_id text NOT NULL,
  person_id text NOT NULL,
  device text NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  runner_id text NOT NULL,
  kind text NOT NULL,
  since_ms bigint NOT NULL,
  pr_repo text,
  pr_number bigint,
  stage text NOT NULL DEFAULT 'waiting',
  thread_id text,
  error text,
  started_ms bigint,
  PRIMARY KEY (team_id, wait_id)
);
CREATE INDEX screen_waits_by_runner ON screen_waits (team_id, runner_id, since_ms);
ALTER TABLE screen_waits ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON screen_waits USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON screen_waits TO fleetd_service;

-- The places on machines that sessions take.
CREATE TABLE session_places (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  place_id text NOT NULL,
  runner_id text NOT NULL,
  origin_machine text NOT NULL,
  origin_thread text NOT NULL,
  project_id text NOT NULL,
  task_id text,
  hosted bigint NOT NULL,
  session_id text,
  started_ms bigint NOT NULL,
  ended_ms bigint,
  relay_hash text,
  person_id text,
  input_ms bigint,
  sim bigint NOT NULL DEFAULT 0,
  phone bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, place_id)
);
CREATE INDEX session_places_by_origin ON session_places (team_id, origin_machine, origin_thread, ended_ms);
CREATE INDEX session_places_by_relay ON session_places (team_id, relay_hash);
CREATE INDEX session_places_by_runner ON session_places (team_id, runner_id, ended_ms);
CREATE INDEX session_places_by_session ON session_places (team_id, session_id);
ALTER TABLE session_places ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON session_places USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON session_places TO fleetd_service;

-- The prompts each session was started with.
CREATE TABLE session_prompts (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  thread_id text NOT NULL,
  project_id text,
  started_at text NOT NULL,
  refs text NOT NULL,
  text_sha text NOT NULL,
  text text NOT NULL,
  instruction_turn text,
  memory_view text,
  PRIMARY KEY (team_id, machine_id, thread_id)
);
ALTER TABLE session_prompts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON session_prompts USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON session_prompts TO fleetd_service;
COMMENT ON COLUMN session_prompts.instruction_turn IS 'Last custom instructions version and run; NULL uses the launch refs, {} requests a refresh.';

-- One-time codes that sign a browser in to a share link.
CREATE TABLE share_link_codes (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  code_hash text NOT NULL,
  name text NOT NULL,
  person_id text NOT NULL,
  to_path text NOT NULL,
  expires_ms bigint NOT NULL,
  PRIMARY KEY (team_id, code_hash)
);
ALTER TABLE share_link_codes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON share_link_codes USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON share_link_codes TO fleetd_service;

-- Connections to a shared port that a machine was asked to open.
CREATE TABLE share_link_dials (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  token_hash text NOT NULL,
  instance_id uuid NOT NULL,
  address text NOT NULL,
  created_ms bigint NOT NULL,
  PRIMARY KEY (team_id, token_hash)
);
ALTER TABLE share_link_dials ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON share_link_dials USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON share_link_dials TO fleetd_service;

-- Until when an agent's share link stays up after the agent ends.
CREATE TABLE share_link_keeps (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  name text NOT NULL,
  until_ms bigint NOT NULL,
  PRIMARY KEY (team_id, name)
);
ALTER TABLE share_link_keeps ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON share_link_keeps USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON share_link_keeps TO fleetd_service;

-- Which team a share link's name belongs to, for a request that names no team.
CREATE TABLE share_link_names (
  name text PRIMARY KEY,
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE
);
CREATE INDEX share_link_names_by_team ON share_link_names (team_id);
GRANT SELECT, INSERT, DELETE ON share_link_names TO fleetd_service;

-- The team's settings for share links.
CREATE TABLE share_link_settings (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  key text NOT NULL,
  value text NOT NULL,
  PRIMARY KEY (team_id, key)
);
ALTER TABLE share_link_settings ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON share_link_settings USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON share_link_settings TO fleetd_service;

-- Share links: a port of one of the team's computers that its members can open at an address of its own.
CREATE TABLE share_links (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  name text NOT NULL,
  machine_id text NOT NULL,
  port bigint NOT NULL,
  label text,
  secret text NOT NULL,
  actor_kind text NOT NULL,
  actor_name text NOT NULL,
  person_id text,
  project_id text,
  thread_id text,
  created_ms bigint NOT NULL,
  expires_ms bigint NOT NULL,
  revoked_ms bigint,
  command text,
  cwd text,
  PRIMARY KEY (team_id, name)
);
CREATE INDEX share_links_by_machine ON share_links (team_id, machine_id, port);
ALTER TABLE share_links ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON share_links USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON share_links TO fleetd_service;

-- How far each machine's shell sessions were read.
CREATE TABLE shell_cursors (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  seq bigint NOT NULL,
  resumable boolean NOT NULL DEFAULT false,
  said_at text,
  said_by_snapshot boolean NOT NULL DEFAULT false,
  PRIMARY KEY (team_id, machine_id)
);
ALTER TABLE shell_cursors ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON shell_cursors USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON shell_cursors TO fleetd_service;

-- The order each person keeps their bots in.
CREATE TABLE sidebar_orders (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  person_id text NOT NULL,
  refs text NOT NULL,
  PRIMARY KEY (team_id, person_id)
);
ALTER TABLE sidebar_orders ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON sidebar_orders USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON sidebar_orders TO fleetd_service;

-- When a bot last used each skill, and which are off.
CREATE TABLE skill_uses (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  name text NOT NULL,
  off bigint NOT NULL DEFAULT 0,
  last_used_ms bigint,
  PRIMARY KEY (team_id, machine_id, project_id, name)
);
ALTER TABLE skill_uses ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON skill_uses USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON skill_uses TO fleetd_service;

-- Every version of a skill.
CREATE TABLE skill_versions (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  name text NOT NULL,
  version bigint NOT NULL,
  author text NOT NULL,
  by_name text NOT NULL,
  why text,
  text text NOT NULL,
  at_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id, name, version)
);
ALTER TABLE skill_versions ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON skill_versions USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON skill_versions TO fleetd_service;

-- The skills of a workspace and of its bots.
CREATE TABLE skills (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  name text NOT NULL,
  text text NOT NULL,
  install jsonb,
  files jsonb NOT NULL DEFAULT '[]',
  bundle_sha text,
  updated_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id, name)
);
ALTER TABLE skills ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON skills USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON skills TO fleetd_service;

-- The agents that run on a machine or wait for room on one.
CREATE TABLE slot_claims (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  holder text NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  priority text NOT NULL,
  thread_id text,
  state text NOT NULL,
  order_n bigint NOT NULL,
  granted_ms bigint,
  place text,
  hostable bigint NOT NULL DEFAULT 0,
  size text,
  provider text,
  PRIMARY KEY (team_id, holder)
);
CREATE INDEX slot_claims_by_thread ON slot_claims (team_id, machine_id, thread_id);
ALTER TABLE slot_claims ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON slot_claims USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON slot_claims TO fleetd_service;

-- How many agents each machine takes.
CREATE TABLE slot_machine_caps (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  name text NOT NULL,
  auto bigint NOT NULL,
  why text NOT NULL,
  max_agents bigint,
  disk_room bigint,
  sandboxes jsonb,
  places jsonb,
  places_ms bigint,
  sandbox jsonb,
  host jsonb,
  trouble jsonb,
  PRIMARY KEY (team_id, machine_id)
);
ALTER TABLE slot_machine_caps ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON slot_machine_caps USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON slot_machine_caps TO fleetd_service;

-- When the agents of a bot last got or gave up room.
CREATE TABLE slot_moves (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  moved_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE slot_moves ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON slot_moves USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON slot_moves TO fleetd_service;

-- The team's settings for how many agents run.
CREATE TABLE slot_settings (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  key text NOT NULL,
  value bigint NOT NULL,
  PRIMARY KEY (team_id, key)
);
ALTER TABLE slot_settings ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON slot_settings USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON slot_settings TO fleetd_service;

-- How much of the room each bot may take.
CREATE TABLE slot_shares (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  share bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, project_id)
);
ALTER TABLE slot_shares ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON slot_shares USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON slot_shares TO fleetd_service;

-- How fresh each source of the status page is.
CREATE TABLE status_sources (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  source text NOT NULL,
  stale_after_ms bigint NOT NULL,
  expected_ms bigint NOT NULL,
  as_of_ms bigint,
  last_error text,
  stale_since_ms bigint,
  PRIMARY KEY (team_id, source)
);
ALTER TABLE status_sources ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON status_sources USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON status_sources TO fleetd_service;

-- Messages to an agent that is working.
CREATE TABLE steers (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint NOT NULL DEFAULT fleetd_next('steers'),
  workstream_id text NOT NULL,
  task_id text,
  machine_id text NOT NULL,
  thread_id text NOT NULL,
  run_id text NOT NULL,
  by text NOT NULL,
  mode text NOT NULL,
  stage text NOT NULL,
  queued_ms bigint NOT NULL,
  delivered_ms bigint,
  acked_ms bigint,
  held bigint NOT NULL DEFAULT 0,
  rides_with bigint,
  message text,
  data jsonb NOT NULL,
  request text,
  answer_to text,
  receipt_timeout boolean NOT NULL DEFAULT false,
  pending_ack text,
  funding_requesters text,
  PRIMARY KEY (team_id, n)
);
CREATE INDEX steers_by_run ON steers (team_id, run_id);
CREATE INDEX steers_by_workstream ON steers (team_id, workstream_id, n);
CREATE UNIQUE INDEX steers_by_request ON steers (team_id, request) WHERE (request IS NOT NULL);
CREATE INDEX steers_pending_ack ON steers (team_id, run_id) WHERE (pending_ack IS NOT NULL);
CREATE INDEX steers_by_question ON steers (team_id, task_id, answer_to) WHERE (answer_to IS NOT NULL);
CREATE INDEX steers_open ON steers (team_id, n) WHERE ((stage = ANY (ARRAY['queued'::text, 'delivered'::text])) OR (pending_ack IS NOT NULL));
CREATE INDEX steers_open_unheld ON steers (team_id, n) WHERE ((stage = ANY (ARRAY['queued'::text, 'delivered'::text])) AND (held = 0));
ALTER TABLE steers ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON steers USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON steers TO fleetd_service;

-- How much a team keeps in the object store, kept by triggers.
CREATE TABLE stored_object_totals (
  team_id uuid DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid PRIMARY KEY REFERENCES teams ON DELETE CASCADE,
  used_bytes bigint NOT NULL DEFAULT 0,
  recording_bytes bigint NOT NULL DEFAULT 0
);
ALTER TABLE stored_object_totals ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON stored_object_totals USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON stored_object_totals TO fleetd_service;

-- The objects a team keeps in the object store, and their sizes.
CREATE TABLE stored_objects (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  path text NOT NULL,
  bytes bigint NOT NULL,
  at_ms bigint NOT NULL,
  PRIMARY KEY (team_id, path)
);
CREATE INDEX stored_objects_by_prefix ON stored_objects (team_id, path COLLATE "C");
ALTER TABLE stored_objects ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON stored_objects USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON stored_objects TO fleetd_service;

-- What was told of work that a computer didn't bring back.
CREATE TABLE task_box_work (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  thread_id text NOT NULL,
  state text NOT NULL,
  said_at text NOT NULL,
  PRIMARY KEY (team_id, machine_id, thread_id, state, said_at)
);
ALTER TABLE task_box_work ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON task_box_work USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON task_box_work TO fleetd_service;

-- The agents that died on a machine lately.
CREATE TABLE task_breaker_deaths (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  task_id text NOT NULL,
  project_id text NOT NULL,
  at_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, task_id)
);
ALTER TABLE task_breaker_deaths ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON task_breaker_deaths USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON task_breaker_deaths TO fleetd_service;

-- The agents that aren't resumed while their machine is held back.
CREATE TABLE task_breaker_holds (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  task_id text NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  PRIMARY KEY (team_id, task_id)
);
CREATE INDEX task_breaker_holds_by_machine ON task_breaker_holds (team_id, machine_id);
ALTER TABLE task_breaker_holds ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON task_breaker_holds USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON task_breaker_holds TO fleetd_service;

-- Machines where agents die, held back until they are quiet.
CREATE TABLE task_breakers (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  open_since_ms bigint,
  last_death_ms bigint,
  opened_by jsonb NOT NULL DEFAULT '[]',
  PRIMARY KEY (team_id, machine_id)
);
ALTER TABLE task_breakers ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON task_breakers USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON task_breakers TO fleetd_service;

-- How far the tasks' follower is in the team's events.
CREATE TABLE task_follow (
  team_id uuid DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid PRIMARY KEY REFERENCES teams ON DELETE CASCADE,
  cursor bigint NOT NULL
);
ALTER TABLE task_follow ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON task_follow USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON task_follow TO fleetd_service;

-- The job that is each loop's next run.
CREATE TABLE task_loops (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  kind text NOT NULL,
  job_id uuid NOT NULL,
  PRIMARY KEY (team_id, kind)
);
ALTER TABLE task_loops ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON task_loops USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON task_loops TO fleetd_service;

-- The questions an agent asked, until each is answered.
CREATE TABLE task_questions (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  task_id text NOT NULL,
  question_id text NOT NULL,
  asked_ms bigint NOT NULL,
  question text NOT NULL,
  PRIMARY KEY (team_id, task_id, question_id)
);
ALTER TABLE task_questions ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON task_questions USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON task_questions TO fleetd_service;

-- Runs of agents that stood still, each told once.
CREATE TABLE task_stalls (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  thread_id text NOT NULL,
  run_id text NOT NULL,
  at_ms bigint NOT NULL,
  interrupted boolean NOT NULL DEFAULT false,
  PRIMARY KEY (team_id, machine_id, thread_id, run_id)
);
ALTER TABLE task_stalls ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON task_stalls USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON task_stalls TO fleetd_service;

-- What an ended task's session did, for its page.
CREATE TABLE task_steps (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  thread_id text NOT NULL,
  task_id text NOT NULL,
  ended_ms bigint NOT NULL,
  steps text NOT NULL,
  PRIMARY KEY (team_id, machine_id, thread_id)
);
CREATE INDEX task_steps_ended ON task_steps (team_id, ended_ms);
ALTER TABLE task_steps ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON task_steps USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON task_steps TO fleetd_service;

-- The sessions of each task, in order.
CREATE TABLE task_threads (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  thread_id text NOT NULL,
  n bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, thread_id)
);
CREATE INDEX task_threads_by_thread ON task_threads (team_id, thread_id);
ALTER TABLE task_threads ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON task_threads USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON task_threads TO fleetd_service;

-- Running sessions that nobody owns, since when.
CREATE TABLE task_unowned (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  thread_id text NOT NULL,
  since_ms bigint NOT NULL,
  reported boolean NOT NULL DEFAULT false,
  PRIMARY KEY (team_id, machine_id, thread_id)
);
ALTER TABLE task_unowned ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON task_unowned USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON task_unowned TO fleetd_service;

-- Running tasks whose machine is offline, each told once.
CREATE TABLE task_unreachable (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  task_n bigint NOT NULL,
  machine_id text NOT NULL,
  since text NOT NULL,
  PRIMARY KEY (team_id, task_n, machine_id, since)
);
CREATE INDEX task_unreachable_by_machine ON task_unreachable (team_id, machine_id);
ALTER TABLE task_unreachable ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON task_unreachable USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON task_unreachable TO fleetd_service;

-- The agents' tasks.
CREATE TABLE tasks (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint NOT NULL DEFAULT fleetd_next('tasks'),
  machine_id text NOT NULL,
  project_id text NOT NULL,
  workstream_id text NOT NULL,
  state text NOT NULL,
  thread_id text,
  ended_at text,
  pending_message text,
  data jsonb NOT NULL,
  pr_lookup bigint NOT NULL DEFAULT 0,
  worktree text,
  worktree_tries bigint NOT NULL DEFAULT 0,
  full_result text,
  continued_run text,
  continued_ms bigint,
  resumed jsonb,
  cancelling jsonb,
  asked_ms bigint,
  asking boolean NOT NULL DEFAULT false,
  handoff jsonb,
  wake_due_ms bigint,
  woke_ms bigint,
  quiet_end_at text,
  quiet_pr text,
  quiet_idle boolean NOT NULL DEFAULT false,
  reply_due boolean NOT NULL DEFAULT false,
  box_failed_ms bigint,
  announce_continues integer NOT NULL DEFAULT 0,
  wait_continues integer NOT NULL DEFAULT 0,
  reviewers text,
  queued_ms bigint,
  funding_requesters text,
  capacity_switch jsonb,
  model_chip text,
  model_chips text,
  requested_size text CHECK (requested_size = ANY (ARRAY['2/4'::text, '4/8'::text, '8/16'::text])),
  requested_fresh boolean,
  spawn_key text,
  monitor_wakes jsonb NOT NULL DEFAULT '[]',
  PRIMARY KEY (team_id, n)
);
CREATE INDEX tasks_by_project ON tasks (team_id, machine_id, project_id, n DESC);
CREATE INDEX tasks_by_state ON tasks (team_id, state, n);
CREATE INDEX tasks_by_thread ON tasks (team_id, machine_id, thread_id) WHERE (thread_id IS NOT NULL);
CREATE INDEX tasks_by_workstream ON tasks (team_id, workstream_id);
CREATE INDEX tasks_pr_lookup ON tasks (team_id, n) WHERE (pr_lookup = 1);
CREATE INDEX tasks_queued ON tasks (team_id, n) WHERE (state = 'queued'::text);
CREATE INDEX tasks_by_thread_id ON tasks (team_id, thread_id) WHERE (thread_id IS NOT NULL);
CREATE INDEX tasks_unswept ON tasks (team_id, n) WHERE ((thread_id IS NOT NULL) AND ((worktree IS NULL) OR (worktree = 'flagged'::text)) AND (state = ANY (ARRAY['done'::text, 'failed'::text, 'cancelled'::text])));
CREATE INDEX tasks_wake_due ON tasks (team_id, wake_due_ms) WHERE (wake_due_ms IS NOT NULL);
CREATE INDEX tasks_quiet_end ON tasks (team_id) WHERE (quiet_end_at IS NOT NULL);
CREATE INDEX tasks_by_project_state ON tasks (team_id, machine_id, project_id, state, n DESC);
CREATE INDEX tasks_ended_by_project ON tasks (team_id, machine_id, project_id, ended_at) WHERE (ended_at IS NOT NULL);
CREATE INDEX tasks_ended_by_project_state ON tasks (team_id, machine_id, project_id, state, ended_at DESC, n DESC) WHERE (ended_at IS NOT NULL);
CREATE INDEX tasks_live_by_project ON tasks (team_id, machine_id, project_id, n DESC) WHERE (state = ANY (ARRAY['queued'::text, 'running'::text, 'idle'::text]));
CREATE INDEX tasks_unswept_worktree ON tasks (team_id, state, ended_at, n) WHERE ((state = ANY (ARRAY['done'::text, 'failed'::text, 'cancelled'::text])) AND (thread_id IS NOT NULL) AND ((worktree IS NULL) OR (worktree = 'flagged'::text)));
CREATE INDEX tasks_asked ON tasks (team_id, n) WHERE (asked_ms IS NOT NULL);
ALTER TABLE tasks ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON tasks USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON tasks TO fleetd_service;
COMMENT ON COLUMN tasks.capacity_switch IS 'Original profile and provider resets carried across fresh handoffs of this task only.';
COMMENT ON COLUMN tasks.monitor_wakes IS 'Monitor notices awaiting a turn, each with its own text and the run ID its host deduplicates.';
COMMENT ON COLUMN tasks.spawn_key IS 'SHA-256 of the sorted lead task_spawn call, for retries within five minutes of creation.';

-- Until when a team counts as awake: an idle team's timers wait.
CREATE TABLE team_awake (
  team_id uuid PRIMARY KEY REFERENCES teams ON DELETE CASCADE,
  until timestamptz NOT NULL
);
CREATE INDEX team_awake_until ON team_awake (until);
GRANT SELECT, INSERT, UPDATE ON team_awake TO fleetd_service;

-- The model account each session runs on.
CREATE TABLE thread_accounts (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  thread_id text NOT NULL,
  account text NOT NULL,
  PRIMARY KEY (team_id, machine_id, thread_id)
);
ALTER TABLE thread_accounts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON thread_accounts USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON thread_accounts TO fleetd_service;

-- The sessions on the team's machines.
CREATE TABLE threads (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  thread_id text NOT NULL,
  project_id text NOT NULL,
  last_progress_at text NOT NULL,
  last_sequence bigint,
  data jsonb NOT NULL,
  last_run_id text,
  last_run_status text,
  tracked jsonb,
  turn_run_ids text,
  PRIMARY KEY (team_id, machine_id, thread_id)
);
CREATE INDEX threads_by_project ON threads (team_id, machine_id, project_id, last_progress_at DESC);
CREATE INDEX threads_active ON threads (team_id, machine_id) WHERE ((data ->> 'status'::text) = ANY (ARRAY['running'::text, 'waiting'::text]));
CREATE INDEX threads_watching ON threads (team_id) WHERE ((data ->> 'watchingUntil'::text) IS NOT NULL);
CREATE INDEX threads_background ON threads (team_id) WHERE ((data ->> 'backgroundUntil'::text) IS NOT NULL);
ALTER TABLE threads ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON threads USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON threads TO fleetd_service;
CREATE STATISTICS threads_watching_until ON (data ->> 'watchingUntil'::text) FROM threads;
CREATE STATISTICS threads_background_until ON (data ->> 'backgroundUntil'::text) FROM threads;
COMMENT ON COLUMN threads.turn_run_ids IS 'Run IDs joined to the current turn as a JSON array; NULL when not recorded.';

-- How far each source was read for the time page.
CREATE TABLE time_cursors (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  source text NOT NULL,
  value bigint NOT NULL,
  PRIMARY KEY (team_id, source)
);
ALTER TABLE time_cursors ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON time_cursors USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON time_cursors TO fleetd_service;

-- The time spent on each day, over all bots.
CREATE TABLE time_days (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  day bigint NOT NULL,
  hours_count integer NOT NULL,
  version_sum bigint NOT NULL,
  data jsonb,
  extras jsonb,
  insights jsonb,
  span_n integer NOT NULL DEFAULT 0,
  cmd_n integer NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, day)
);
ALTER TABLE time_days ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON time_days USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON time_days TO fleetd_service;

-- The hours of each bot, added up.
CREATE TABLE time_digests (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  hour bigint NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  role text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (team_id, hour, machine_id, project_id, role)
);
ALTER TABLE time_digests ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON time_digests USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON time_digests TO fleetd_service;

-- The state of each hour's sums.
CREATE TABLE time_hours (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  hour bigint NOT NULL DEFAULT fleetd_next('time_hours'),
  version bigint NOT NULL DEFAULT 0,
  reset bigint NOT NULL DEFAULT 0,
  built_version bigint,
  built_ms bigint,
  upto bigint,
  live text,
  min_start bigint,
  max_start bigint,
  project_version bigint,
  project_overflow boolean NOT NULL DEFAULT false,
  summary_version bigint,
  PRIMARY KEY (team_id, hour)
);
CREATE INDEX time_hours_unfolded ON time_hours (team_id, hour DESC) WHERE (project_version IS DISTINCT FROM version);
CREATE INDEX time_hours_summary_unfolded ON time_hours (team_id, hour DESC) WHERE (summary_version IS DISTINCT FROM version);
ALTER TABLE time_hours ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON time_hours USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON time_hours TO fleetd_service;

-- The commands and steps that time is counted by.
CREATE TABLE time_labels (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  id bigint NOT NULL DEFAULT fleetd_next('time_labels'),
  hash bytea NOT NULL,
  family text NOT NULL,
  text text NOT NULL,
  PRIMARY KEY (team_id, id),
  UNIQUE (team_id, hash)
);
ALTER TABLE time_labels ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON time_labels USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON time_labels TO fleetd_service;

-- Which order each run of a lead was for.
CREATE TABLE time_lead_runs (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  thread_id text NOT NULL,
  run_id text NOT NULL,
  workstream_id text NOT NULL,
  n bigint NOT NULL,
  at_ms bigint NOT NULL,
  PRIMARY KEY (team_id, machine_id, thread_id, run_id, workstream_id)
);
CREATE INDEX time_lead_runs_by_order ON time_lead_runs (team_id, workstream_id);
ALTER TABLE time_lead_runs ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON time_lead_runs USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON time_lead_runs TO fleetd_service;

-- How long each order waited for CI.
CREATE TABLE time_order_ci (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  workstream_id text NOT NULL,
  done bigint NOT NULL,
  computed_ms bigint NOT NULL,
  ci text NOT NULL,
  PRIMARY KEY (team_id, workstream_id)
);
ALTER TABLE time_order_ci ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON time_order_ci USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON time_order_ci TO fleetd_service;

-- When each order began and ended.
CREATE TABLE time_orders (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  workstream_id text NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  start_ms bigint NOT NULL,
  end_ms bigint,
  PRIMARY KEY (team_id, workstream_id)
);
CREATE INDEX time_orders_by_start ON time_orders (team_id, start_ms DESC);
CREATE INDEX time_orders_by_project_start ON time_orders (team_id, machine_id, project_id, start_ms DESC) WHERE (project_id IS NOT NULL);
CREATE INDEX time_orders_by_end ON time_orders (team_id, COALESCE(end_ms, '9223372036854775807'::bigint));
ALTER TABLE time_orders ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON time_orders USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON time_orders TO fleetd_service;

-- What held each order up the longest.
CREATE TABLE time_paths (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  workstream_id text NOT NULL,
  computed_ms bigint NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (team_id, workstream_id)
);
ALTER TABLE time_paths ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON time_paths USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON time_paths TO fleetd_service;

-- The time each bot spent on each day.
CREATE TABLE time_project_days (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  day bigint NOT NULL,
  data jsonb NOT NULL,
  extras jsonb NOT NULL,
  insights jsonb NOT NULL,
  span_n integer NOT NULL DEFAULT 0,
  cmd_n integer NOT NULL DEFAULT 0,
  lead_cmd_n integer NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, machine_id, project_id, day),
  FOREIGN KEY (team_id, day) REFERENCES time_days ON DELETE CASCADE
);
CREATE INDEX time_project_days_by_day ON time_project_days (team_id, day);
ALTER TABLE time_project_days ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON time_project_days USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON time_project_days TO fleetd_service;

-- The time each bot spent in each hour.
CREATE TABLE time_project_hours (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  hour bigint NOT NULL,
  data jsonb NOT NULL,
  commands jsonb,
  extras jsonb,
  insights jsonb,
  span_n integer,
  cmd_n integer,
  lead_cmd_n integer,
  PRIMARY KEY (team_id, machine_id, project_id, hour),
  FOREIGN KEY (team_id, hour) REFERENCES time_hours ON DELETE CASCADE
);
CREATE INDEX time_project_hours_by_hour ON time_project_hours (team_id, hour);
CREATE INDEX time_project_hours_missing_commands ON time_project_hours (team_id, hour DESC) WHERE (commands IS NULL);
ALTER TABLE time_project_hours ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON time_project_hours USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON time_project_hours TO fleetd_service;

-- The time of a day by what it was spent on.
CREATE TABLE time_rollups (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  day bigint NOT NULL,
  scope text NOT NULL,
  scope_id text NOT NULL,
  cat bigint NOT NULL,
  kind bigint NOT NULL,
  ms bigint NOT NULL,
  n bigint NOT NULL,
  PRIMARY KEY (team_id, day, scope, scope_id, cat, kind)
);
CREATE INDEX time_rollups_working ON time_rollups (team_id, scope, day, scope_id) INCLUDE (ms) WHERE ((cat = ANY (ARRAY[(0)::bigint, (1)::bigint, (2)::bigint])) AND (kind <> ALL (ARRAY[(1)::bigint, (20)::bigint, (21)::bigint, (25)::bigint])));
ALTER TABLE time_rollups ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON time_rollups USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON time_rollups TO fleetd_service;

-- The team's settings for the time page.
CREATE TABLE time_settings (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  key text NOT NULL,
  value bigint NOT NULL,
  PRIMARY KEY (team_id, key)
);
ALTER TABLE time_settings ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON time_settings USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON time_settings TO fleetd_service;

-- Every span of time that is counted, with what it was spent on.
CREATE TABLE time_spans (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  id bigint NOT NULL DEFAULT fleetd_next('time_spans'),
  src text NOT NULL,
  src_key text NOT NULL,
  kind bigint NOT NULL,
  cat bigint NOT NULL,
  start_ms bigint NOT NULL,
  end_ms bigint,
  excl_ms bigint,
  machine_id text,
  project_id text,
  workstream_id text,
  task_id text,
  thread_id text,
  run_id text,
  role text,
  lane text NOT NULL,
  parent_id bigint,
  label_id bigint,
  exit_code bigint,
  out_bytes bigint,
  status bigint NOT NULL,
  extra text,
  profile text,
  PRIMARY KEY (team_id, id),
  UNIQUE (team_id, src, src_key)
);
CREATE INDEX time_spans_by_label ON time_spans (team_id, label_id, start_ms) WHERE (label_id IS NOT NULL);
CREATE INDEX time_spans_by_order ON time_spans (team_id, workstream_id, start_ms) WHERE (workstream_id IS NOT NULL);
CREATE INDEX time_spans_by_run ON time_spans (team_id, run_id) WHERE (run_id IS NOT NULL);
CREATE INDEX time_spans_by_start ON time_spans (team_id, start_ms);
CREATE INDEX time_spans_by_task ON time_spans (team_id, task_id, start_ms) WHERE (task_id IS NOT NULL);
CREATE INDEX time_spans_by_thread ON time_spans (team_id, machine_id, thread_id, start_ms);
CREATE INDEX time_spans_gaps ON time_spans (team_id, start_ms) WHERE (kind = 61);
CREATE INDEX time_spans_intake ON time_spans (team_id, workstream_id, start_ms) WHERE (kind = 58);
CREATE INDEX time_spans_open ON time_spans (team_id, task_id, kind) WHERE (end_ms IS NULL);
CREATE INDEX time_spans_by_project ON time_spans (team_id, machine_id, project_id) WHERE (project_id IS NOT NULL);
CREATE INDEX time_spans_review_runs ON time_spans (team_id, start_ms) WHERE ((role = 'reviewer'::text) AND (kind = 1));
CREATE INDEX time_spans_review_runs_by_id ON time_spans (team_id, id) WHERE ((role = 'reviewer'::text) AND (kind = 1));
CREATE INDEX time_spans_by_project_start ON time_spans (team_id, machine_id, project_id, start_ms DESC) WHERE (project_id IS NOT NULL);
CREATE INDEX time_spans_commands ON time_spans (team_id, start_ms DESC) INCLUDE (id, kind, end_ms, thread_id, task_id, label_id, exit_code, status) WHERE (kind = ANY (ARRAY[(10)::bigint, (12)::bigint, (17)::bigint]));
CREATE INDEX time_spans_ci_waits ON time_spans (team_id, start_ms DESC) WHERE (kind = ANY (ARRAY[(40)::bigint, (41)::bigint, (54)::bigint]));
CREATE INDEX time_spans_project_commands ON time_spans (team_id, machine_id, project_id, start_ms DESC, id DESC) INCLUDE (kind, end_ms, thread_id, task_id, label_id, exit_code, status) WHERE ((project_id IS NOT NULL) AND (kind = ANY (ARRAY[(10)::bigint, (12)::bigint, (17)::bigint])));
CREATE INDEX time_spans_by_end ON time_spans (team_id, end_ms) WHERE (end_ms IS NOT NULL);
CREATE INDEX time_spans_usage_runs ON time_spans (team_id, id) WHERE (kind = 1);
CREATE INDEX time_spans_usage_thread ON time_spans (team_id, machine_id, thread_id, start_ms DESC) WHERE (kind = 1);
CREATE INDEX time_spans_pipeline_held ON time_spans (team_id, workstream_id, start_ms) WHERE ((src = 'h'::text) AND (kind = ANY (ARRAY[(50)::bigint, (51)::bigint, (52)::bigint, (53)::bigint, (54)::bigint, (56)::bigint, (57)::bigint, (59)::bigint, (62)::bigint, (63)::bigint])));
ALTER TABLE time_spans ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON time_spans USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON time_spans TO fleetd_service;

-- When a lead was woken, and for which orders.
CREATE TABLE time_wakes (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  thread_id text NOT NULL,
  at_ms bigint NOT NULL,
  workstreams text NOT NULL,
  PRIMARY KEY (team_id, machine_id, thread_id, at_ms)
);
ALTER TABLE time_wakes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON time_wakes USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON time_wakes TO fleetd_service;

-- How often each call of the apps was slow.
CREATE TABLE timing_counts (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  what text NOT NULL,
  name text NOT NULL,
  since_ms bigint NOT NULL,
  seen_ms bigint NOT NULL,
  timed bigint NOT NULL,
  slow bigint NOT NULL,
  worst_ms integer NOT NULL,
  PRIMARY KEY (team_id, what, name)
);
ALTER TABLE timing_counts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON timing_counts USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON timing_counts TO fleetd_service;

-- The slowest calls of a workspace's apps.
CREATE TABLE timings (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint NOT NULL DEFAULT fleetd_next('timings'),
  at_ms bigint NOT NULL,
  what text NOT NULL,
  name text NOT NULL,
  ms integer NOT NULL,
  rid text,
  detail jsonb NOT NULL,
  PRIMARY KEY (team_id, n)
);
ALTER TABLE timings ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON timings USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON timings TO fleetd_service;

-- The flags and variables a team gives each coding tool.
CREATE TABLE tool_options (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  tool text NOT NULL,
  flags text NOT NULL,
  variables text NOT NULL,
  starts text NOT NULL DEFAULT '[]',
  proofs text NOT NULL DEFAULT '[]',
  updated_at text NOT NULL,
  updated_by text NOT NULL,
  PRIMARY KEY (team_id, tool)
);
ALTER TABLE tool_options ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON tool_options USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON tool_options TO fleetd_service;

-- What a repo asks of a merge, as last read.
CREATE TABLE train_base_configs (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo text NOT NULL,
  base text NOT NULL,
  config text,
  settings text,
  PRIMARY KEY (team_id, repo, base)
);
ALTER TABLE train_base_configs ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON train_base_configs USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON train_base_configs TO fleetd_service;

-- The base branch of each change.
CREATE TABLE train_change_bases (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  change_n bigint NOT NULL,
  repo text NOT NULL,
  base text NOT NULL,
  PRIMARY KEY (team_id, change_n)
);
CREATE INDEX train_change_bases_by_repo ON train_change_bases (team_id, repo, base);
ALTER TABLE train_change_bases ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON train_change_bases USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON train_change_bases TO fleetd_service;

-- A repo's own files for the merge train, as last read.
CREATE TABLE train_files (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo text NOT NULL,
  base text NOT NULL,
  path text NOT NULL,
  read_ms bigint NOT NULL,
  state text NOT NULL CHECK (state = ANY (ARRAY['none'::text, 'used'::text, 'unusable'::text])),
  value jsonb,
  problem text,
  PRIMARY KEY (team_id, repo, base, path)
);
ALTER TABLE train_files ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON train_files USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON train_files TO fleetd_service;

-- Findings that couldn't be handed to their author yet.
CREATE TABLE train_findings_unsent (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  change_id text NOT NULL,
  author text NOT NULL,
  waiting text NOT NULL,
  text text NOT NULL,
  tries integer NOT NULL,
  next_ms bigint NOT NULL,
  PRIMARY KEY (team_id, change_id)
);
ALTER TABLE train_findings_unsent ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON train_findings_unsent USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON train_findings_unsent TO fleetd_service;

-- The orders opened to fix a base branch that is red.
CREATE TABLE train_fix_orders (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo text NOT NULL,
  check_name text NOT NULL,
  sha text NOT NULL,
  workstream_id text NOT NULL,
  at_ms bigint NOT NULL,
  wake_request text,
  healed_at_ms bigint,
  commit_ms bigint,
  PRIMARY KEY (team_id, repo, check_name, sha)
);
ALTER TABLE train_fix_orders ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON train_fix_orders USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON train_fix_orders TO fleetd_service;

-- The merge train's locks.
CREATE TABLE train_locks (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  name text NOT NULL,
  PRIMARY KEY (team_id, name)
);
ALTER TABLE train_locks ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON train_locks USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON train_locks TO fleetd_service;

-- The CI of each repo's base branch, as last read.
CREATE TABLE train_main_ci (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo text NOT NULL,
  base text,
  sha text,
  state text,
  failing jsonb NOT NULL DEFAULT '[]',
  since_ms bigint,
  as_of_ms bigint,
  read_ms bigint,
  scheduled_ms bigint,
  scheduled_from_ms bigint,
  outside_ms bigint,
  up_to_date jsonb,
  up_to_date_ms bigint,
  passed jsonb NOT NULL DEFAULT '{}',
  pending jsonb,
  PRIMARY KEY (team_id, repo)
);
ALTER TABLE train_main_ci ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON train_main_ci USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON train_main_ci TO fleetd_service;

-- The checks that are red on a repo's base branch, since when.
CREATE TABLE train_main_red (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo text NOT NULL,
  check_name text NOT NULL,
  sha text NOT NULL,
  since_ms bigint NOT NULL,
  flaky_job bigint,
  notified_request text,
  job_id bigint,
  run_id bigint,
  push boolean,
  names jsonb,
  confirmed_ms bigint,
  notice text,
  PRIMARY KEY (team_id, repo, check_name)
);
ALTER TABLE train_main_red ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON train_main_red USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON train_main_red TO fleetd_service;

-- Generated files of a change that are being made again.
CREATE TABLE train_regens (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  change_id text NOT NULL,
  head text NOT NULL,
  why text NOT NULL,
  bounce boolean NOT NULL,
  checkout text NOT NULL,
  machine_id text NOT NULL,
  offline_after bigint,
  offline_since_ms bigint,
  PRIMARY KEY (team_id, change_id)
);
CREATE INDEX train_regens_offline ON train_regens (team_id) WHERE (offline_after IS NOT NULL);
ALTER TABLE train_regens ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON train_regens USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON train_regens TO fleetd_service;

-- The checks of a change that were run again.
CREATE TABLE train_reruns (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  change_id text NOT NULL,
  head_sha text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (team_id, change_id)
);
ALTER TABLE train_reruns ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON train_reruns USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON train_reruns TO fleetd_service;

-- The pull request that reverts each commit that broke a base branch.
CREATE TABLE train_reverts (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo text NOT NULL,
  culprit_sha text NOT NULL,
  check_name text NOT NULL,
  red_sha text NOT NULL,
  revert_pr bigint NOT NULL,
  at_ms bigint NOT NULL,
  PRIMARY KEY (team_id, repo, culprit_sha)
);
ALTER TABLE train_reverts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON train_reverts USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON train_reverts TO fleetd_service;

-- The failed scheduled runs that were dealt with.
CREATE TABLE train_scheduled_seen (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo text NOT NULL,
  run_id bigint NOT NULL,
  at_ms bigint NOT NULL,
  PRIMARY KEY (team_id, repo, run_id)
);
ALTER TABLE train_scheduled_seen ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON train_scheduled_seen USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON train_scheduled_seen TO fleetd_service;

-- What each change in the train waits for.
CREATE TABLE train_waits (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  change_id text NOT NULL,
  kind text NOT NULL,
  repo text NOT NULL,
  head text NOT NULL,
  since_ms bigint NOT NULL,
  state text NOT NULL,
  red_checks jsonb,
  PRIMARY KEY (team_id, change_id, kind)
);
CREATE INDEX train_waits_repo ON train_waits (team_id, repo);
ALTER TABLE train_waits ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON train_waits USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON train_waits TO fleetd_service;

-- The checks that ran after a merge.
CREATE TABLE train_watch_checks (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo text NOT NULL,
  sha text NOT NULL,
  check_name text NOT NULL,
  run_id bigint NOT NULL,
  did text NOT NULL,
  at_ms bigint NOT NULL,
  PRIMARY KEY (team_id, repo, sha, check_name, run_id)
);
ALTER TABLE train_watch_checks ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON train_watch_checks USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON train_watch_checks TO fleetd_service;

-- Merged commits that are watched until their checks end.
CREATE TABLE train_watches (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo text NOT NULL,
  sha text NOT NULL,
  base text NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  pr_url text NOT NULL,
  since_ms bigint NOT NULL,
  untested bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, repo, sha)
);
ALTER TABLE train_watches ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON train_watches USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON train_watches TO fleetd_service;

-- The repos that have a merge train.
CREATE TABLE trains (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo text NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  watch_since_ms bigint NOT NULL,
  PRIMARY KEY (team_id, repo)
);
ALTER TABLE trains ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON trains USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON trains TO fleetd_service;

-- Workspaces that a move is loading into: nobody else reads or writes them meanwhile.
CREATE TABLE transfer_moving (
  team_id uuid PRIMARY KEY REFERENCES teams ON DELETE CASCADE,
  since timestamptz NOT NULL DEFAULT now(),
  stopped boolean NOT NULL DEFAULT false
);
GRANT SELECT, INSERT, UPDATE, DELETE ON transfer_moving TO fleetd_service;

-- The exports and imports of a team.
CREATE TABLE transfer_runs (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  run_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind = ANY (ARRAY['export'::text, 'import'::text])),
  state text NOT NULL CHECK (state = ANY (ARRAY['uploading'::text, 'queued'::text, 'running'::text, 'done'::text, 'failed'::text])),
  key_id text,
  created_ms bigint NOT NULL,
  ended_ms bigint,
  alive_until timestamptz NOT NULL,
  worker uuid,
  tries integer NOT NULL DEFAULT 0,
  pieces integer NOT NULL DEFAULT 0,
  bytes bigint NOT NULL DEFAULT 0,
  sealed_key bytea,
  summary jsonb,
  error jsonb,
  progress jsonb,
  loaded jsonb,
  history_of uuid,
  PRIMARY KEY (team_id, run_id)
);
CREATE UNIQUE INDEX transfer_runs_one ON transfer_runs (team_id) WHERE (state = ANY (ARRAY['uploading'::text, 'queued'::text, 'running'::text]));
ALTER TABLE transfer_runs ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON transfer_runs USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON transfer_runs TO fleetd_service;

-- How far each source was read for the usage page.
CREATE TABLE usage_cursors (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  source text NOT NULL,
  n bigint NOT NULL,
  PRIMARY KEY (team_id, source)
);
ALTER TABLE usage_cursors ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON usage_cursors USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON usage_cursors TO fleetd_service;

-- What people and bots did, for the usage page.
CREATE TABLE usage_facts (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  kind text NOT NULL,
  key text NOT NULL,
  at_ms bigint NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  workstream_id text,
  person_id text,
  PRIMARY KEY (team_id, kind, key)
);
CREATE INDEX usage_facts_by_time ON usage_facts (team_id, at_ms, kind, machine_id, project_id, workstream_id, person_id);
CREATE INDEX usage_facts_by_order ON usage_facts (team_id, workstream_id) WHERE (workstream_id IS NOT NULL);
ALTER TABLE usage_facts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON usage_facts USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON usage_facts TO fleetd_service;

-- The same, added up per day.
CREATE TABLE usage_facts_daily (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  day bigint NOT NULL,
  kind text NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  person_id text NOT NULL DEFAULT '',
  n integer NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, day, kind, machine_id, project_id, person_id)
);
ALTER TABLE usage_facts_daily ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON usage_facts_daily USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON usage_facts_daily TO fleetd_service;

-- What reviews used, added up per day.
CREATE TABLE usage_review_daily (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  day bigint NOT NULL,
  model text NOT NULL DEFAULT '',
  profile text NOT NULL DEFAULT '',
  reported boolean NOT NULL DEFAULT false,
  runs integer NOT NULL DEFAULT 0,
  ms bigint NOT NULL DEFAULT 0,
  input_tokens bigint NOT NULL DEFAULT 0,
  cache_read_tokens bigint NOT NULL DEFAULT 0,
  cache_write_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  oa_uncached bigint NOT NULL DEFAULT 0,
  oa_total_inp bigint NOT NULL DEFAULT 0,
  cost_usd double precision NOT NULL DEFAULT 0,
  has_tokens boolean NOT NULL DEFAULT false,
  has_usage boolean NOT NULL DEFAULT false,
  PRIMARY KEY (team_id, day, model, profile, reported)
);
ALTER TABLE usage_review_daily ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON usage_review_daily USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON usage_review_daily TO fleetd_service;

-- What each run of a review used.
CREATE TABLE usage_review_runs (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  span_id bigint NOT NULL,
  start_ms bigint NOT NULL,
  ms bigint NOT NULL,
  profile text,
  model text,
  input_tokens bigint NOT NULL DEFAULT 0,
  cache_read_tokens bigint NOT NULL DEFAULT 0,
  cache_write_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  cost_usd double precision,
  is_open boolean NOT NULL DEFAULT false,
  has_usage boolean NOT NULL DEFAULT false,
  PRIMARY KEY (team_id, span_id)
);
CREATE INDEX usage_review_runs_by_start ON usage_review_runs (team_id, start_ms);
CREATE INDEX usage_review_runs_open ON usage_review_runs (team_id, start_ms) WHERE is_open;
ALTER TABLE usage_review_runs ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON usage_review_runs USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON usage_review_runs TO fleetd_service;

-- The runs whose use is being counted.
CREATE TABLE usage_run_spans (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  src text NOT NULL,
  src_key text NOT NULL,
  span_id bigint NOT NULL,
  start_ms bigint NOT NULL,
  is_open boolean NOT NULL,
  review jsonb,
  missing_tokens boolean NOT NULL DEFAULT false,
  PRIMARY KEY (team_id, src, src_key)
);
CREATE INDEX usage_run_spans_open ON usage_run_spans (team_id, span_id) WHERE is_open;
CREATE INDEX usage_run_spans_start ON usage_run_spans (team_id, start_ms, span_id);
ALTER TABLE usage_run_spans ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON usage_run_spans USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON usage_run_spans TO fleetd_service;

-- Runs that are still to be counted.
CREATE TABLE usage_runs_new (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  span_id bigint NOT NULL,
  PRIMARY KEY (team_id, span_id)
);
ALTER TABLE usage_runs_new ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON usage_runs_new USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON usage_runs_new TO fleetd_service;

-- How far the limits of the model accounts were followed in the team's events.
CREATE TABLE usage_state (
  team_id uuid DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid PRIMARY KEY REFERENCES teams ON DELETE CASCADE,
  cursor bigint NOT NULL DEFAULT 0,
  state jsonb NOT NULL DEFAULT '{"logins": [], "parked": []}',
  open boolean NOT NULL DEFAULT false
);
ALTER TABLE usage_state ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON usage_state USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON usage_state TO fleetd_service;

-- The tokens used, added up per quarter of an hour.
CREATE TABLE usage_tokens (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  slot bigint NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  person_id text NOT NULL,
  kind text NOT NULL,
  model text NOT NULL,
  speed bigint NOT NULL,
  paid text NOT NULL,
  reported bigint NOT NULL,
  runs bigint NOT NULL,
  ms bigint NOT NULL,
  input bigint NOT NULL,
  cache_read bigint NOT NULL,
  cache_write bigint NOT NULL,
  output bigint NOT NULL,
  long_input bigint NOT NULL,
  long_read bigint NOT NULL,
  long_write bigint NOT NULL,
  long_output bigint NOT NULL,
  micro_usd bigint NOT NULL,
  PRIMARY KEY (team_id, slot, machine_id, project_id, person_id, kind, model, speed, paid, reported)
);
CREATE INDEX usage_tokens_billed ON usage_tokens (team_id, slot) WHERE (paid <> ''::text);
ALTER TABLE usage_tokens ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON usage_tokens USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON usage_tokens TO fleetd_service;

-- Every use of the vault: who, what and whether it was allowed.
CREATE TABLE vault_audit (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint NOT NULL DEFAULT fleetd_next('vault_audit'),
  at_ms bigint NOT NULL,
  item_id text NOT NULL,
  action text NOT NULL,
  outcome text NOT NULL,
  person_id text,
  device_id text,
  machine_id text,
  project_id text,
  thread_id text,
  task_id text,
  workstream_id text,
  data jsonb NOT NULL,
  login_session text,
  PRIMARY KEY (team_id, n)
);
CREATE INDEX vault_audit_at ON vault_audit (team_id, at_ms);
CREATE INDEX vault_audit_item ON vault_audit (team_id, item_id, n);
CREATE INDEX vault_audit_project ON vault_audit (team_id, machine_id, project_id, n);
CREATE INDEX vault_audit_reveal_person ON vault_audit (team_id, person_id, at_ms DESC) WHERE (action = 'reveal'::text);
CREATE INDEX vault_audit_pending_purchase ON vault_audit (team_id, n) WHERE ((action = 'purchase'::text) AND (outcome = 'pending'::text));
CREATE INDEX vault_login_sessions ON vault_audit (team_id, login_session) WHERE ((action = 'fill'::text) AND (outcome = ANY (ARRAY['pending'::text, 'ok'::text])) AND (login_session IS NOT NULL));
ALTER TABLE vault_audit ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON vault_audit USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON vault_audit TO fleetd_service;

-- Which version of a variable each machine has.
CREATE TABLE vault_deliveries (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  item_id text NOT NULL,
  machine_id text NOT NULL,
  target text NOT NULL,
  version bigint NOT NULL,
  fingerprint text,
  at_ms bigint NOT NULL,
  error text,
  PRIMARY KEY (team_id, item_id, machine_id, target)
);
ALTER TABLE vault_deliveries ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON vault_deliveries USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON vault_deliveries TO fleetd_service;

-- How far the vault's follower is in the team's events.
CREATE TABLE vault_follow (
  team_id uuid DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid PRIMARY KEY REFERENCES teams ON DELETE CASCADE,
  cursor bigint NOT NULL,
  due boolean NOT NULL DEFAULT false
);
ALTER TABLE vault_follow ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON vault_follow USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON vault_follow TO fleetd_service;

-- What a person's search of another password manager found. Never a value.
CREATE TABLE vault_import_seen (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  person_id text NOT NULL,
  ref text NOT NULL,
  n bigint GENERATED ALWAYS AS IDENTITY,
  data jsonb NOT NULL,
  PRIMARY KEY (team_id, person_id, ref)
);
ALTER TABLE vault_import_seen ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON vault_import_seen USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON vault_import_seen TO fleetd_service;

-- Imports into the vault that wait for a person's answer.
CREATE TABLE vault_imports (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  proposal_id text NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  person_id text NOT NULL,
  thread_id text,
  state text NOT NULL,
  data jsonb NOT NULL,
  created_ms bigint NOT NULL,
  answered_ms bigint,
  PRIMARY KEY (team_id, proposal_id)
);
ALTER TABLE vault_imports ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON vault_imports USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON vault_imports TO fleetd_service;

-- The vault's items, their values sealed.
CREATE TABLE vault_items (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  item_id text NOT NULL,
  kind text NOT NULL CHECK (kind = ANY (ARRAY['login'::text, 'card'::text, 'address'::text, 'env'::text])),
  scope text NOT NULL CHECK (scope = ANY (ARRAY['person'::text, 'project'::text, 'order'::text, 'hub'::text])),
  person_id text,
  machine_id text,
  project_id text,
  workstream_id text,
  env_name text,
  label text NOT NULL,
  meta text NOT NULL,
  sealed bytea NOT NULL,
  key_id text NOT NULL,
  version bigint NOT NULL,
  created_ms bigint NOT NULL,
  created_by text NOT NULL,
  updated_ms bigint NOT NULL,
  updated_by text NOT NULL,
  deleted_ms bigint,
  sealed_scope text,
  PRIMARY KEY (team_id, item_id),
  CHECK (((scope = 'person'::text) AND (person_id IS NOT NULL) AND (machine_id IS NULL)) OR ((scope = 'project'::text) AND (machine_id IS NOT NULL) AND (project_id IS NOT NULL) AND (workstream_id IS NULL)) OR ((scope = 'order'::text) AND (kind = 'env'::text) AND (machine_id IS NOT NULL) AND (project_id IS NOT NULL) AND (workstream_id IS NOT NULL)) OR ((scope = 'hub'::text) AND (kind <> 'env'::text) AND (machine_id IS NULL))),
  CONSTRAINT vault_items_check1 CHECK ((kind = 'env'::text) = (env_name IS NOT NULL))
);
CREATE INDEX vault_items_person ON vault_items (team_id, person_id) WHERE (deleted_ms IS NULL);
CREATE INDEX vault_items_project ON vault_items (team_id, machine_id, project_id) WHERE (deleted_ms IS NULL);
CREATE UNIQUE INDEX vault_env_names ON vault_items (team_id, scope, COALESCE(person_id, ''::text), COALESCE(machine_id, ''::text), COALESCE(project_id, ''::text), COALESCE(workstream_id, ''::text), env_name) WHERE ((kind = 'env'::text) AND (deleted_ms IS NULL));
CREATE INDEX vault_items_hub_scope ON vault_items (team_id, scope) WHERE (deleted_ms IS NULL);
ALTER TABLE vault_items ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON vault_items USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON vault_items TO fleetd_service;

-- The keys that the vault's items are sealed with, by id.
CREATE TABLE vault_keys (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  key_id text NOT NULL,
  created_ms bigint NOT NULL,
  retired_ms bigint,
  check_blob bytea NOT NULL,
  PRIMARY KEY (team_id, key_id)
);
ALTER TABLE vault_keys ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON vault_keys USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON vault_keys TO fleetd_service;

-- The team's settings for the vault.
CREATE TABLE vault_settings (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  key text NOT NULL,
  value text NOT NULL,
  PRIMARY KEY (team_id, key)
);
ALTER TABLE vault_settings ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON vault_settings USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON vault_settings TO fleetd_service;

-- Which bots a vault item is shared with.
CREATE TABLE vault_shares (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  item_id text NOT NULL,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  by_person text NOT NULL,
  at_ms bigint NOT NULL,
  PRIMARY KEY (team_id, item_id, machine_id, project_id)
);
CREATE INDEX vault_shares_project ON vault_shares (team_id, machine_id, project_id);
ALTER TABLE vault_shares ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON vault_shares USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON vault_shares TO fleetd_service;

-- A team's own keys, each wrapped by the service's.
CREATE TABLE vault_team_keys (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  purpose text NOT NULL CHECK (purpose = ANY (ARRAY['vault'::text, 'seal'::text, 'box'::text])),
  key_id text NOT NULL,
  wrapped bytea NOT NULL,
  master_key_id text NOT NULL,
  created_ms bigint NOT NULL,
  PRIMARY KEY (team_id, purpose)
);
ALTER TABLE vault_team_keys ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON vault_team_keys USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON vault_team_keys TO fleetd_service;

-- The messages that a session gets at a time.
CREATE TABLE wakes (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  wake_id text NOT NULL,
  created_by text NOT NULL,
  client_request_id text NOT NULL,
  machine_id text NOT NULL,
  thread_id text NOT NULL,
  state text NOT NULL,
  next_run_ms bigint,
  fired bigint NOT NULL DEFAULT 0,
  data jsonb NOT NULL,
  n bigint DEFAULT fleetd_next('wakes'),
  funding_requesters text,
  PRIMARY KEY (team_id, wake_id),
  UNIQUE (team_id, created_by, client_request_id)
);
CREATE INDEX wakes_due ON wakes (team_id, next_run_ms) WHERE (state = 'active'::text);
ALTER TABLE wakes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON wakes USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON wakes TO fleetd_service;

-- Who works on which part of a repo, so that two agents don't do the same.
CREATE TABLE work_claims (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint NOT NULL DEFAULT fleetd_next('work_claims'),
  repo_key text NOT NULL,
  base text NOT NULL,
  state text NOT NULL,
  owner_key text NOT NULL,
  expires_ms bigint NOT NULL,
  ended_ms bigint,
  data jsonb NOT NULL,
  PRIMARY KEY (team_id, n)
);
CREATE INDEX work_claims_active_by_expiry ON work_claims (team_id, expires_ms) WHERE (state = 'active'::text);
CREATE INDEX work_claims_by_scope ON work_claims (team_id, repo_key, base, state);
ALTER TABLE work_claims ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON work_claims USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON work_claims TO fleetd_service;

-- How far the follower of machines and bots is in the team's events.
CREATE TABLE work_follow (
  team_id uuid DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid PRIMARY KEY REFERENCES teams ON DELETE CASCADE,
  cursor bigint NOT NULL,
  since_ms bigint NOT NULL,
  pass_job uuid
);
ALTER TABLE work_follow ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON work_follow USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON work_follow TO fleetd_service;

-- The repo and base branch each checkout is on.
CREATE TABLE work_projects (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  machine_id text NOT NULL,
  project_id text NOT NULL,
  repo_key text NOT NULL,
  base text NOT NULL,
  updated_ms bigint NOT NULL,
  scan_why text,
  scan_failed_ms bigint,
  scan_failing boolean NOT NULL DEFAULT false,
  confirmed_head text,
  confirmed_ms bigint,
  PRIMARY KEY (team_id, machine_id, project_id)
);
CREATE INDEX work_projects_by_scope ON work_projects (team_id, repo_key, base);
ALTER TABLE work_projects ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON work_projects USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON work_projects TO fleetd_service;
COMMENT ON COLUMN work_projects.confirmed_head IS 'On GitCafe and Origin: the folder''s own origin/HEAD (empty with none) as the connected host named the base. NULL: the host hasn''t named it. Always NULL on GitHub.';
COMMENT ON COLUMN work_projects.confirmed_ms IS 'When the host last named that base; 0 to have it asked at the next pass. NULL as confirmed_head is.';

-- The lock of each repo and base branch that work is claimed on.
CREATE TABLE work_scopes (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  repo_key text NOT NULL,
  base text NOT NULL,
  scan_job uuid,
  PRIMARY KEY (team_id, repo_key, base)
);
ALTER TABLE work_scopes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON work_scopes USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON work_scopes TO fleetd_service;

-- The orders of each bot.
CREATE TABLE workstreams (
  team_id uuid NOT NULL DEFAULT (nullif(current_setting('fleetd.team', true), ''))::uuid REFERENCES teams ON DELETE CASCADE,
  n bigint NOT NULL DEFAULT fleetd_next('workstreams'),
  machine_id text NOT NULL,
  project_id text NOT NULL,
  client_request_id text,
  state text NOT NULL,
  data jsonb NOT NULL,
  requested_ms bigint,
  requested_basis text,
  automation_revision text,
  incident_check_at bigint,
  incident_woken text,
  draft_retired boolean NOT NULL DEFAULT false,
  draft_owner text,
  draft_event bigint,
  payer_turn text,
  model_chips text,
  updated_at text,
  from_mail boolean NOT NULL DEFAULT false,
  PRIMARY KEY (team_id, n),
  UNIQUE (team_id, machine_id, project_id, client_request_id)
);
CREATE INDEX workstreams_by_project ON workstreams (team_id, machine_id, project_id, n DESC);
CREATE INDEX workstreams_by_state ON workstreams (team_id, state, n DESC);
CREATE INDEX workstreams_by_project_state ON workstreams (team_id, machine_id, project_id, state, n DESC);
CREATE INDEX workstreams_closed_at ON workstreams (team_id, updated_at DESC) WHERE ((state = ANY (ARRAY['done'::text, 'stopped'::text])) AND (updated_at IS NOT NULL));
CREATE INDEX workstreams_project_closed_at ON workstreams (team_id, machine_id, project_id, updated_at DESC) WHERE ((state = ANY (ARRAY['done'::text, 'stopped'::text])) AND (updated_at IS NOT NULL));
CREATE INDEX workstreams_from_mail ON workstreams (team_id, machine_id, project_id) WHERE from_mail;
ALTER TABLE workstreams ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY team ON workstreams USING (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid) WITH CHECK (team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON workstreams TO fleetd_service;
COMMENT ON COLUMN workstreams.payer_turn IS 'Mirrors the hub. Cloud keeps orders waiting for their payer in lead_triggers.';

-- The names a few tables had before, for what still reads them by those.
CREATE VIEW navi_ask_orders WITH (security_invoker = true) AS
SELECT team_id,
    workstream_id,
    n
   FROM project_ask_orders;
GRANT SELECT, INSERT, UPDATE, DELETE ON navi_ask_orders TO fleetd_service;

CREATE VIEW navi_sites WITH (security_invoker = true) AS
SELECT team_id,
    machine_id,
    project_id,
    site,
    allowed_ms,
    allowed_by
   FROM project_sites;
GRANT SELECT, INSERT, UPDATE, DELETE ON navi_sites TO fleetd_service;

CREATE VIEW navi_approvals WITH (security_invoker = true) AS
SELECT team_id,
    machine_id,
    project_id,
    mode,
    model,
    effort
   FROM project_approvals;
GRANT SELECT, INSERT, UPDATE, DELETE ON navi_approvals TO fleetd_service;

CREATE VIEW navi_auto_approved WITH (security_invoker = true) AS
SELECT team_id,
    n,
    machine_id,
    project_id,
    at_ms,
    data
   FROM project_auto_approved;
GRANT SELECT, INSERT, UPDATE, DELETE ON navi_auto_approved TO fleetd_service;

CREATE VIEW navi_erases WITH (security_invoker = true) AS
SELECT team_id,
    machine_id,
    project_id,
    asked_ms
   FROM project_erases;
GRANT SELECT, INSERT, UPDATE, DELETE ON navi_erases TO fleetd_service;

CREATE VIEW navi_asks WITH (security_invoker = true) AS
SELECT team_id,
    n,
    from_machine_id,
    from_project_id,
    to_machine_id,
    to_project_id,
    text,
    at_ms,
    reply
   FROM project_asks;
GRANT SELECT, INSERT, UPDATE, DELETE ON navi_asks TO fleetd_service;

-- The triggers.
CREATE TRIGGER browser_pieces_totals_tg AFTER INSERT OR DELETE OR UPDATE ON browser_pieces FOR EACH ROW EXECUTE FUNCTION fleetd_browser_pieces_totals_tg();
CREATE TRIGGER changes_sync_cols_tg BEFORE INSERT OR UPDATE ON changes FOR EACH ROW EXECUTE FUNCTION fleetd_changes_sync_cols();
CREATE TRIGGER app_sender BEFORE INSERT OR UPDATE OF data, request, app_sender ON chat_messages FOR EACH ROW EXECUTE FUNCTION fleetd_app_sender();
CREATE TRIGGER events_notify AFTER INSERT ON events FOR EACH ROW EXECUTE FUNCTION fleetd_notify_event();
CREATE TRIGGER events_refs BEFORE INSERT OR UPDATE OF data ON events FOR EACH ROW EXECUTE FUNCTION fleetd_event_refs();
CREATE TRIGGER mail_match_soon AFTER INSERT OR DELETE OR UPDATE OF live, server ON google_accounts FOR EACH ROW EXECUTE FUNCTION mail_match_soon();
CREATE TRIGGER mail_match_soon AFTER DELETE OR UPDATE ON mcp_servers FOR EACH ROW WHEN (((old.data ->> 'provider'::text) = 'composio'::text)) EXECUTE FUNCTION mail_match_soon();
CREATE TRIGGER mail_match_made AFTER INSERT ON project_settings FOR EACH ROW WHEN ((new.archived_ms IS NOT NULL)) EXECUTE FUNCTION mail_match_soon();
CREATE TRIGGER mail_match_soon AFTER UPDATE OF archived_ms ON project_settings FOR EACH ROW WHEN ((old.archived_ms IS DISTINCT FROM new.archived_ms)) EXECUTE FUNCTION mail_match_soon();
CREATE TRIGGER login_session BEFORE INSERT OR UPDATE OF data, login_session ON requests FOR EACH ROW EXECUTE FUNCTION fleetd_login_session();
CREATE TRIGGER stored_objects_totals_tg AFTER INSERT OR DELETE OR UPDATE ON stored_objects FOR EACH ROW EXECUTE FUNCTION fleetd_stored_objects_totals_tg();
CREATE TRIGGER task_questions_cancelled AFTER UPDATE OF state ON tasks FOR EACH ROW WHEN ((new.state = 'cancelled'::text)) EXECUTE FUNCTION forget_task_questions();
CREATE TRIGGER task_questions_deleted AFTER DELETE ON tasks FOR EACH ROW EXECUTE FUNCTION forget_task_questions();
CREATE TRIGGER tasks_ask_ends BEFORE UPDATE OF state, data ON tasks FOR EACH ROW WHEN ((new.asking OR (new.asked_ms IS NOT NULL))) EXECUTE FUNCTION tasks_ask_ends();
CREATE TRIGGER team_made_awake AFTER INSERT ON teams FOR EACH ROW EXECUTE FUNCTION fleetd_team_made_awake();
CREATE TRIGGER login_session BEFORE INSERT OR UPDATE OF data, login_session ON vault_audit FOR EACH ROW EXECUTE FUNCTION fleetd_login_session();
CREATE TRIGGER workstreams_sync_cols_tg BEFORE INSERT OR UPDATE ON workstreams FOR EACH ROW EXECUTE FUNCTION fleetd_workstreams_sync_cols();
