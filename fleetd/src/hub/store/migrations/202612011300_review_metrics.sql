-- How review does (hub/metrics/escapes_store.ts), folded once per merged PR the train reviewed so it outlives the event
-- log, spans and verdicts: the PR with the bot's Review level then (`panel` when the extra reviewers looked at it too);
-- each review task with its kind of reviewer (lane), profile and tokens; each of its findings and what became of it
-- (fixed, disputed, ignored; NULL when it couldn't be checked); each merged PR's title, the PRs and commits its text names
-- as buggy, and the files it changed, read once from its git host; and each merged PR later found buggy, how and by what.
CREATE TABLE metric_review_changes (
  change_id TEXT PRIMARY KEY, repo TEXT NOT NULL, pr_number INTEGER NOT NULL, merged_ms INTEGER NOT NULL,
  level TEXT NOT NULL, panel INTEGER NOT NULL, reviews INTEGER NOT NULL, checked INTEGER NOT NULL
);
CREATE INDEX metric_review_changes_by_day ON metric_review_changes (merged_ms);
CREATE INDEX metric_review_changes_by_pr ON metric_review_changes (repo, pr_number);
CREATE TABLE metric_reviews (
  task_id TEXT PRIMARY KEY, change_id TEXT NOT NULL, lane TEXT NOT NULL, profile TEXT, verdicts INTEGER NOT NULL,
  blocking INTEGER NOT NULL, non_blocking INTEGER NOT NULL, output_tokens INTEGER NOT NULL, tokens INTEGER
);
CREATE INDEX metric_reviews_by_change ON metric_reviews (change_id);
CREATE TABLE metric_findings (
  task_id TEXT NOT NULL, n INTEGER NOT NULL, change_id TEXT NOT NULL, lane TEXT NOT NULL, profile TEXT,
  blocking INTEGER NOT NULL, path TEXT, line INTEGER, source TEXT NOT NULL, outcome TEXT, PRIMARY KEY (task_id, n)
);
CREATE INDEX metric_findings_by_change ON metric_findings (change_id);
CREATE TABLE metric_pr_texts (
  repo TEXT NOT NULL, pr_number INTEGER NOT NULL, merged_ms INTEGER NOT NULL, refs TEXT NOT NULL, files TEXT,
  PRIMARY KEY (repo, pr_number)
);
CREATE TABLE metric_escapes (
  repo TEXT NOT NULL, pr_number INTEGER NOT NULL, how TEXT NOT NULL, by_ref TEXT NOT NULL, change_id TEXT NOT NULL,
  merged_ms INTEGER NOT NULL, found_ms INTEGER NOT NULL, level TEXT NOT NULL, reviewers TEXT NOT NULL, flagged INTEGER,
  PRIMARY KEY (repo, pr_number, how, by_ref)
);
CREATE INDEX metric_escapes_by_day ON metric_escapes (merged_ms);
