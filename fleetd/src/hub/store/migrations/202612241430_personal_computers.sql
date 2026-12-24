-- Personal computers ("Let bots use this computer"): a person's own computer that leads may run commands on and use
-- files on while answering that person. Kept completely separate from machines and node_keys so a personal computer
-- never counts as a machine, never runs agents, and never appears in placement, updates, limits or health.
CREATE TABLE personal_computers (
  computer_id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  pub_key TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  last_seen_ms INTEGER,
  revoked_ms INTEGER
);
CREATE INDEX personal_computers_person ON personal_computers (person_id) WHERE revoked_ms IS NULL;
