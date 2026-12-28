-- That the base of a repo a bot added can't be read was told to the repo's folder, which has no lead to hear it. Each
-- still failing is told anew, now to the bots that hold it: an hour from now, when no fleetd from before this runs.
UPDATE work_projects w SET scan_why = NULL, scan_failed_ms = floor(extract(epoch FROM now()) * 1000)
WHERE w.scan_failing AND EXISTS (
  SELECT 1 FROM repos r WHERE r.team_id = w.team_id AND r.checkout_machine_id = w.machine_id AND r.checkout_project_id = w.project_id
    AND NOT (r.machine_id = w.machine_id AND r.project_id = w.project_id));
