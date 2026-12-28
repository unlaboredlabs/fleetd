-- From when a bot takes the issues of a repo (src/self_hosted/github/issues.ts), where fleetd asks GitHub for them itself: a
-- repo's since it is the bot's, a bot's since its switch went on or it was restored. fleetd's cloud, which GitHub tells
-- of each label as it is made, leaves both empty.
ALTER TABLE repos ADD COLUMN issues_since_ms bigint;
ALTER TABLE project_settings ADD COLUMN issues_since_ms bigint;
-- The time is the repo's it was given for: another remote starts without one, whoever writes it. That changes which issues
-- the bot takes, so it takes the team's events counter as every such change does, once the rows are written. Neither runs
-- where the time is empty.
CREATE FUNCTION fleetd_repos_issues_anew() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_WHEN = 'BEFORE' THEN
    NEW.issues_since_ms := NULL;
  ELSE
    INSERT INTO counters (name, value) VALUES ('events', 0) ON CONFLICT (team_id, name) DO UPDATE SET value = counters.value;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER repos_issues_anew BEFORE UPDATE OF repo_key ON repos FOR EACH ROW
  WHEN (OLD.issues_since_ms IS NOT NULL AND lower(OLD.repo_key) IS DISTINCT FROM lower(NEW.repo_key)) EXECUTE FUNCTION fleetd_repos_issues_anew();
CREATE TRIGGER repos_issues_counter AFTER UPDATE OF repo_key ON repos FOR EACH ROW
  WHEN (OLD.issues_since_ms IS NOT NULL AND lower(OLD.repo_key) IS DISTINCT FROM lower(NEW.repo_key)) EXECUTE FUNCTION fleetd_repos_issues_anew();
