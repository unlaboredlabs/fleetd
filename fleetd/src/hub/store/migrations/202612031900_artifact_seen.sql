-- W1147: the version of an artifact each task last read (artifact_read) or published. A task's publish of a name is
-- refused while a newer version is there than the one it saw, so it never drops sections it didn't read.
CREATE TABLE artifact_seen (
  machine_id TEXT NOT NULL, project_id TEXT NOT NULL, name TEXT NOT NULL, task_id TEXT NOT NULL, version INTEGER NOT NULL,
  PRIMARY KEY (machine_id, project_id, name, task_id)
);
