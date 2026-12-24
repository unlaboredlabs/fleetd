-- Model endpoints a person added in Settings › AI & models by an address, a key and a name. The key is on the machines
-- (`sealed_on`: which hold it, by fingerprint), never here. `kinds` and `key_header` are what its last passed test
-- found; `problem_*` is what its last run met, until one works.
CREATE TABLE ai_connections (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, address TEXT NOT NULL,
  kinds TEXT NOT NULL, key_header TEXT NOT NULL,
  has_key INTEGER NOT NULL, sealed_on TEXT NOT NULL,
  tested_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
  problem_kind TEXT, problem_text TEXT, problem_since TEXT, problem_until TEXT
);
-- Every model an endpoint lists (`facts`, as it last said them) and each ID a person typed. None is on until a person
-- switches it on. `context` and `efforts` are a person's own; NULL: the list's.
CREATE TABLE ai_connection_models (
  connection_id TEXT NOT NULL, id TEXT NOT NULL,
  facts TEXT NOT NULL, typed INTEGER NOT NULL DEFAULT 0, gone INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 0, context INTEGER, efforts TEXT, updated_at TEXT NOT NULL,
  PRIMARY KEY (connection_id, id)
);
CREATE INDEX ai_connection_models_on ON ai_connection_models (enabled) WHERE enabled = 1;
-- "Kimi K3 on Acme": the pick went to Auto as its model was removed; until the next pick.
ALTER TABLE ai_picks ADD COLUMN lost TEXT;
