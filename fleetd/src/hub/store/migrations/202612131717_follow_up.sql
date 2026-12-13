-- Last unattended step raised with a bot's lead, not the contents of the order or checklist item.
CREATE TABLE lead_follow_up (
  machine_id TEXT NOT NULL, project_id TEXT NOT NULL, obligation TEXT NOT NULL, evidence TEXT NOT NULL,
  request TEXT, PRIMARY KEY (machine_id, project_id, obligation)
) WITHOUT ROWID;
