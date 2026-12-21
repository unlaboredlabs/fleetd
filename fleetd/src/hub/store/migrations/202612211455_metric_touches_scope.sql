CREATE INDEX metric_touches_by_project ON metric_touches (machine_id, project_id, at_ms) WHERE project_id IS NOT NULL;
CREATE INDEX metric_touches_by_repo ON metric_touches (repo, at_ms) WHERE repo IS NOT NULL;
