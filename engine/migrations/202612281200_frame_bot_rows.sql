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

-- step: what else the hidden bots are found by, beside `<machine>/<bot>`
-- `<bot>`: rows that hold only the bot's id, or the folder its work ran in; the ids of its repositories' folders too.
-- `~<folder>`: a folder that a bot the viewer sees works in as well, so the folder alone says nothing.
-- `repo:<name>`: a repository none but hidden bots work on, by its key and, on GitHub, by its name.
-- It reads `repos` under that table's own rule, as one who sees every bot: the setting is the caller's again after it.
CREATE OR REPLACE FUNCTION fleetd_hidden_places(team uuid, bots text[]) RETURNS jsonb LANGUAGE sql STABLE SET fleetd.hidden TO '{}' AS $$
  WITH held AS MATERIALIZED (
    SELECT checkout_project_id AS folder, lower(repo_key) AS repo, machine_id || '/' || project_id <> ALL (bots) AS open FROM repos WHERE team_id = team),
  folders AS (SELECT folder, bool_or(open) AS shared FROM held GROUP BY 1 HAVING NOT bool_and(open)),
  names AS (SELECT repo FROM held WHERE repo IS NOT NULL GROUP BY 1 HAVING NOT bool_or(open))
  SELECT coalesce(jsonb_object_agg(k, true), '{}') FROM (
    SELECT unnest(bots) AS k
    UNION ALL SELECT substr(b, strpos(b, '/') + 1) FROM unnest(bots) b
    UNION ALL SELECT CASE WHEN shared THEN '~' ELSE '' END || folder FROM folders
    UNION ALL SELECT 'repo:' || repo FROM names
    UNION ALL SELECT 'repo:' || substr(repo, 12) FROM names WHERE starts_with(repo, 'github.com/')) keys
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

-- step: the lists of commands, by indexes that hold what the rule reads of each row too: they are read without the table
DROP INDEX CONCURRENTLY IF EXISTS time_spans_commands_new;
-- step
CREATE INDEX CONCURRENTLY time_spans_commands_new ON time_spans (team_id, start_ms DESC)
  INCLUDE (id, kind, end_ms, thread_id, task_id, label_id, exit_code, status, machine_id, project_id, workstream_id) WHERE kind IN (10, 12, 17);
-- step
DROP INDEX CONCURRENTLY IF EXISTS time_spans_commands;
-- step
ALTER INDEX IF EXISTS time_spans_commands_new RENAME TO time_spans_commands;
-- step
DROP INDEX CONCURRENTLY IF EXISTS time_spans_project_commands_new;
-- step
CREATE INDEX CONCURRENTLY time_spans_project_commands_new ON time_spans (team_id, machine_id, project_id, start_ms DESC, id DESC)
  INCLUDE (kind, end_ms, thread_id, task_id, label_id, exit_code, status, workstream_id) WHERE project_id IS NOT NULL AND kind IN (10, 12, 17);
-- step
DROP INDEX CONCURRENTLY IF EXISTS time_spans_project_commands;
-- step
ALTER INDEX IF EXISTS time_spans_project_commands_new RENAME TO time_spans_project_commands;

-- step: the searches, which read their words as the tables' owner and so say the rule themselves
CREATE OR REPLACE FUNCTION fleetd_chat_find(machine text, project text, q tsquery, before bigint, since bigint, until bigint, lim integer) RETURNS SETOF bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' SET enable_seqscan TO 'off' SET enable_indexscan TO 'off' SET plan_cache_mode TO 'force_custom_plan' AS $$
  select hits.n from (
    select w.team_id, w.n, w.seq + 0 as ord from chat_find_words w
    where w.team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid
      and ((select current_setting('fleetd.hidden')) = '{}' or ((select current_setting('fleetd.hidden')::jsonb) ? (w.machine_id || '/' || w.project_id)) is not true)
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
      and ((select current_setting('fleetd.hidden')) = '{}' or ((select current_setting('fleetd.hidden')::jsonb) ? (w.machine_id || '/' || w.project_id)) is not true)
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
      and ((select current_setting('fleetd.hidden')) = '{}' or ((select current_setting('fleetd.hidden')::jsonb) ? (w.machine_id || '/' || w.project_id)) is not true) and w.n < before and w.fts @@ q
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
      and ((select current_setting('fleetd.hidden')) = '{}' or ((select current_setting('fleetd.hidden')::jsonb) ? (d.machine_id || '/' || d.project_id)) is not true) and d.kind = of and d.fts @@ q
      and d.machine_id || '/' || d.project_id = any (bots)
    order by d.titled @@ title_q desc, d.at_ms desc, d.key limit lim
$$;
-- step
CREATE OR REPLACE FUNCTION fleetd_doc_find_best(bots text[], near text, of text, q tsquery, exact_q tsquery, title_q tsquery, lim integer) RETURNS TABLE(machine_id text, project_id text, key text, version bigint) LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' SET plan_cache_mode TO 'force_custom_plan' SET enable_seqscan TO 'off' AS $$
  select d.machine_id, d.project_id, d.key, d.version from doc_find_words d
    where d.team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid
      and ((select current_setting('fleetd.hidden')) = '{}' or ((select current_setting('fleetd.hidden')::jsonb) ? (d.machine_id || '/' || d.project_id)) is not true) and d.kind = of and d.fts @@ q
      and d.machine_id || '/' || d.project_id = any (bots)
    order by coalesce(d.titled @@ exact_q, false) desc, coalesce(d.fts @@ exact_q, false) desc, d.titled @@ title_q desc,
      d.machine_id || '/' || d.project_id = near desc, d.at_ms desc, d.key limit lim
$$;

-- step: what the database does by itself is the whole workspace's work, whoever's statement it follows
ALTER FUNCTION mail_match_soon() SET fleetd.hidden TO '{}';
-- step
ALTER FUNCTION forget_task_questions() SET fleetd.hidden TO '{}';
-- step
ALTER FUNCTION fleetd_push_behind_of(uuid[]) SET fleetd.hidden TO '{}';

-- step: the rule on each table, one a transaction. A table that is busy is let go after 200 ms and tried again, so
-- nobody waits behind this for longer than that.
DO $do$
DECLARE
  none constant text := $r$(SELECT current_setting('fleetd.hidden')) = '{}'$r$;
  hidden constant text := $r$(SELECT current_setting('fleetd.hidden')::jsonb)$r$;
  own constant text := $r$team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid$r$;
  names text[];
  rules text[];
  rule text;
BEGIN
  SELECT array_agg(name), array_agg(r) INTO names, rules FROM (VALUES
    ('agent_messages ai_picks artifact_seen artifact_versions audit_log automations bot_folder_copies
      browser_sessions browser_signins changes chat_activity chat_find_filled chat_find_words chat_message_pins
      chat_messages chat_projects chat_reads chat_said chat_status_lines chat_touches chat_unanswered checklists
      doc_find_words github_order_read_tokens github_order_tokens host_order_read_tokens host_order_tokens
      issue_orders lead_carried lead_copies lead_follow_up lead_mcp lead_moves lead_owed lead_run_inputs
      lead_transcript_copies lead_triggers lead_unanswered lead_wakes leads mcp_failed_tests mcp_oauth
      mcp_secret_forgets mcp_servers memory_changes memory_files memory_lines memory_refresh_lines memory_refreshes
      metric_origin_asks metric_project_repos order_env project_approvals project_auto_approved project_avatars
      project_env project_erases project_icons project_profiles project_settings project_setup_changes
      project_setup_clones project_sites projects prompt_overrides repos research_owed screen_waits skill_uses
      skill_versions skills slot_claims slot_moves slot_shares tasks time_digests time_orders time_project_days
      time_project_hours train_watches trains usage_facts usage_facts_daily usage_tokens vault_imports vault_items
      vault_shares work_projects workstreams',
     $r$(({hidden} ? ((machine_id || '/'::text) || project_id)) IS NOT TRUE)$r$),
    ('lead_orphans lead_unsent_messages project_checkouts',
     $r$(({hidden} ? ((bot_machine_id || '/'::text) || bot_project_id)) IS NOT TRUE)$r$),
    ('machine_runs personal_computer_runs',
     $r$(({hidden} ? ((bot_machine || '/'::text) || project_id)) IS NOT TRUE)$r$),
    ('project_asks',
     $r$((({hidden} ? ((from_machine_id || '/'::text) || from_project_id)) IS NOT TRUE) AND (({hidden} ? ((to_machine_id || '/'::text) || to_project_id)) IS NOT TRUE))$r$),
    ('decisions legacy_asks requests',
     $r$(({hidden} ? project_key) IS NOT TRUE)$r$),
    ('attachments',
     $r$((({hidden} ? project) IS NOT TRUE) AND ((workstream_id IS NULL) OR (EXISTS (SELECT 1 FROM workstreams p WHERE ((p.team_id = {table}.team_id) AND (p.n = fleetd_number({table}.workstream_id)))))))$r$),
    ('project_proposals',
     $r$(({hidden} ? project_id) IS NOT TRUE)$r$),
    ('approval_checks memory_imports session_prompts share_links threads vault_audit',
     $r$CASE WHEN ({hidden} ? ('~'::text || project_id)) THEN ((EXISTS (SELECT 1 FROM tasks p WHERE ((p.team_id = {table}.team_id) AND (p.thread_id = {table}.thread_id)))) OR (EXISTS (SELECT 1 FROM leads p WHERE ((p.team_id = {table}.team_id) AND (p.thread_id = {table}.thread_id))))) ELSE (({hidden} ? project_id) IS NOT TRUE) END$r$),
    ('session_places',
     $r$CASE WHEN ({hidden} ? ('~'::text || project_id)) THEN ((EXISTS (SELECT 1 FROM tasks p WHERE ((p.team_id = {table}.team_id) AND (p.thread_id = {table}.origin_thread)))) OR (EXISTS (SELECT 1 FROM leads p WHERE ((p.team_id = {table}.team_id) AND (p.thread_id = {table}.origin_thread))))) ELSE (({hidden} ? project_id) IS NOT TRUE) END$r$),
    ('task_breaker_deaths task_breaker_holds',
     $r$CASE WHEN ({hidden} ? ('~'::text || project_id)) THEN (EXISTS (SELECT 1 FROM tasks p WHERE ((p.team_id = {table}.team_id) AND (p.n = fleetd_number({table}.task_id))))) ELSE (({hidden} ? project_id) IS NOT TRUE) END$r$),
    ('time_spans',
     $r$CASE WHEN ({hidden} ? ('~'::text || project_id)) THEN ((EXISTS (SELECT 1 FROM tasks p WHERE ((p.team_id = {table}.team_id) AND (p.thread_id = {table}.thread_id)))) OR (EXISTS (SELECT 1 FROM leads p WHERE ((p.team_id = {table}.team_id) AND (p.thread_id = {table}.thread_id)))) OR (EXISTS (SELECT 1 FROM tasks p WHERE ((p.team_id = {table}.team_id) AND (p.n = fleetd_number({table}.task_id))))) OR (EXISTS (SELECT 1 FROM workstreams p WHERE ((p.team_id = {table}.team_id) AND (p.n = fleetd_number({table}.workstream_id)))))) ELSE (({hidden} ? project_id) IS NOT TRUE) END$r$),
    ('events',
     $r$(CASE WHEN ({hidden} ? ('~'::text || project_id)) THEN ((EXISTS (SELECT 1 FROM tasks p WHERE ((p.team_id = {table}.team_id) AND (p.thread_id = {table}.thread_id)))) OR (EXISTS (SELECT 1 FROM leads p WHERE ((p.team_id = {table}.team_id) AND (p.thread_id = {table}.thread_id))))) ELSE (({hidden} ? project_id) IS NOT TRUE) END AND (({hidden} ? project_ref) IS NOT TRUE))$r$),
    ('hosted_copies',
     $r$(({hidden} ? split_part(at, '/'::text, 3)) IS NOT TRUE)$r$),
    ('github_reads issue_watch metric_pr_texts metric_repos project_clones train_base_configs train_files
      train_main_ci train_main_red train_reverts train_scheduled_seen train_watch_checks',
     $r$(({hidden} ? ('repo:'::text || lower(repo))) IS NOT TRUE)$r$),
    ('landing_watch landings work_claims work_scopes',
     $r$(({hidden} ? ('repo:'::text || lower(repo_key))) IS NOT TRUE)$r$),
    ('review_people review_people_sent review_posts',
     $r$(({hidden} ? ('repo:'::text || lower(regexp_replace(pr_key, '/pull/[0-9]+$'::text, ''::text)))) IS NOT TRUE)$r$),
    ('metric_merges metric_touches',
     $r$((({hidden} ? ((machine_id || '/'::text) || project_id)) IS NOT TRUE) AND (({hidden} ? ('repo:'::text || lower(repo))) IS NOT TRUE))$r$),
    ('time_days',
     $r$false$r$),
    ('time_rollups',
     $r$CASE scope WHEN 'project'::text THEN (({hidden} ? substr(scope_id, (strpos(scope_id, '/'::text) + 1))) IS NOT TRUE) WHEN 'lead'::text THEN (({hidden} ? substr(scope_id, (strpos(scope_id, '/'::text) + 1))) IS NOT TRUE) WHEN 'order'::text THEN (EXISTS (SELECT 1 FROM workstreams p WHERE ((p.team_id = {table}.team_id) AND (p.n = fleetd_number({table}.scope_id))))) WHEN 'task'::text THEN (EXISTS (SELECT 1 FROM tasks p WHERE ((p.team_id = {table}.team_id) AND (p.n = fleetd_number({table}.scope_id))))) ELSE true END$r$),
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
     $r$((EXISTS (SELECT 1 FROM threads p WHERE ((p.team_id = {table}.team_id) AND (p.machine_id = {table}.machine_id) AND (p.thread_id = {table}.thread_id)))) OR (EXISTS (SELECT 1 FROM tasks p WHERE ((p.team_id = {table}.team_id) AND (p.thread_id = {table}.thread_id)))) OR (EXISTS (SELECT 1 FROM leads p WHERE ((p.team_id = {table}.team_id) AND (p.thread_id = {table}.thread_id)))))$r$),
    ('share_link_codes share_link_keeps',
     $r$(EXISTS (SELECT 1 FROM share_links p WHERE ((p.team_id = {table}.team_id) AND (p.name = {table}.name))))$r$),
    ('vault_deliveries',
     $r$CASE split_part(target, ':'::text, 1) WHEN 'project'::text THEN (({hidden} ? substr(target, 9)) IS NOT TRUE) WHEN 'order'::text THEN (({hidden} ? split_part(substr(target, 7), '/'::text, 1)) IS NOT TRUE) WHEN 'carried'::text THEN (({hidden} ? substr(target, 9)) IS NOT TRUE) ELSE (EXISTS (SELECT 1 FROM vault_items p WHERE ((p.team_id = {table}.team_id) AND (p.item_id = {table}.item_id)))) END$r$),
    ('usage_review_runs usage_run_spans usage_runs_new',
     $r$(EXISTS (SELECT 1 FROM time_spans p WHERE ((p.team_id = {table}.team_id) AND (p.id = {table}.span_id))))$r$)
  ) AS v(tables, r), regexp_split_to_table(tables, '\s+') AS name;
  FOR i IN 1..cardinality(names) LOOP
    rule := format('%s AND (%s OR %s)', own, none, replace(replace(rules[i], '{hidden}', hidden), '{table}', names[i]));
    FOR try IN 1..200 LOOP
      BEGIN
        PERFORM set_config('lock_timeout', '200ms', true);
        EXECUTE format('ALTER POLICY team ON %I USING (%s) WITH CHECK (%s)', names[i], rule, rule);
        EXIT;
      EXCEPTION WHEN lock_not_available THEN
        IF try = 200 THEN RAISE; END IF;
        PERFORM pg_sleep(0.1 + random() * 0.2);
      END;
    END LOOP;
    COMMIT;
  END LOOP;
END
$do$;
