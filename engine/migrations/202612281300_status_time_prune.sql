-- The day's own cleanup of agent time (src/status/time/upkeep.ts `pruneDay`), for the teams that have the hourly one:
-- an idle team's hourly one waits, and what is past its time went only once the team was back. Spread over the day.
INSERT INTO jobs (team_id, kind, data, due_at)
SELECT DISTINCT ON (team_id) team_id, 'status.time_prune', '{}'::jsonb, now() + interval '1 hour' + random() * interval '1 day' FROM jobs WHERE kind = 'status.time';
