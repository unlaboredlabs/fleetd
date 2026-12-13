-- The current red stretch per check. A lead wake counts only once accepted, not when the train requests it.
CREATE TABLE train_main_red (
  repo TEXT NOT NULL, check_name TEXT NOT NULL, sha TEXT NOT NULL, since_ms INTEGER NOT NULL,
  flaky_job INTEGER, notified_request TEXT,
  PRIMARY KEY (repo, check_name)
);
