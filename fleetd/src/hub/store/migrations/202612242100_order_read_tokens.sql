-- The tokens that can only read, of an order's agents that only read or review: kept as its writer's are
-- (`github_order_tokens`, `host_order_tokens`), in tables of their own, each handed, renewed and taken back by itself.
CREATE TABLE github_order_read_tokens (
  machine_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  workstream_id TEXT NOT NULL,
  checkout_machine_id TEXT NOT NULL,
  checkout_project_id TEXT NOT NULL,
  repo_id TEXT,
  person_id TEXT,
  expires_ms INTEGER NOT NULL,
  margin_ms INTEGER NOT NULL,
  blocked INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workstream_id, checkout_machine_id, checkout_project_id)
);

CREATE TABLE host_order_read_tokens (
  machine_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  workstream_id TEXT NOT NULL,
  checkout_machine_id TEXT NOT NULL,
  checkout_project_id TEXT NOT NULL,
  repo_id TEXT,
  host TEXT NOT NULL,
  expires_ms INTEGER NOT NULL,
  margin_ms INTEGER NOT NULL,
  blocked INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workstream_id, checkout_machine_id, checkout_project_id)
);
