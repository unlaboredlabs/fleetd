-- A research order whose agents all ended owes the person an answer until the lead settles it (leads/owed.ts): through
-- its newest agent's end, raised at `raised_ms` (the hub's clock), asked once per that end: `asked_ms` once the ask
-- reached the lead, in the send `ask_request`; `checked_seq` the newest end of the lead's session it was checked against.
-- References and times only, never a result's words.
CREATE TABLE research_owed (
  workstream_id TEXT PRIMARY KEY, machine_id TEXT NOT NULL, project_id TEXT NOT NULL,
  through_ms INTEGER NOT NULL, raised_ms INTEGER NOT NULL, asked_ms INTEGER, ask_request TEXT, checked_seq INTEGER,
  settled_ms INTEGER, settled TEXT
) WITHOUT ROWID;
CREATE INDEX research_owed_open ON research_owed (machine_id, project_id) WHERE settled_ms IS NULL;
