-- An order's token on GitCafe or Origin, per checkout, as github_order_tokens keeps GitHub's: when it ends and how long
-- before that it is renewed, never the token. `blocked`: its agents hold none that works now (none came at launch, or
-- it ended before the workspace could renew it), and the next check hands one.
CREATE TABLE host_order_tokens (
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
