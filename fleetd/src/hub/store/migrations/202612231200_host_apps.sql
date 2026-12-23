-- The workspace's own app on GitCafe and on Origin (host_apps/), one row per host: the app's id, the installation the
-- admin connected and the account it is on, what else is kept of it as JSON (its key id, its state, its last Test:
-- never a secret), and its private key sealed to the hub's own box key (crypto_box_seal), as github_app keeps GitHub's.
-- A row whose data says `disconnecting` is a disconnect still to finish: it goes once the host no longer shows the
-- installation.
CREATE TABLE host_apps (
  host TEXT PRIMARY KEY CHECK (host IN ('gitcafe', 'origin')),
  app_id TEXT NOT NULL,
  installation_id TEXT,
  account TEXT,
  data TEXT NOT NULL,
  sealed_key BLOB NOT NULL
);
