CREATE INDEX events_project_ref ON events (json_extract(data, '$.data.projectRef.machineId'), json_extract(data, '$.data.projectRef.projectId'))
  WHERE json_extract(data, '$.data.projectRef.projectId') IS NOT NULL;
