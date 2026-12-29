-- The bots told that the project's base can't be read, `machine/project` each, a line apart. NULL: the project itself, as
-- every line went to it before this, also where its folder is only a repo other bots added and nobody heard it.
ALTER TABLE work_projects ADD COLUMN scan_told text;
