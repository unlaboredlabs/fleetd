-- The assignment survives multiple PRs. Each Change has its own independent review and decision history.
ALTER TABLE tasks ADD COLUMN reviewers TEXT;
ALTER TABLE review_councils ADD COLUMN plan TEXT;
CREATE INDEX review_verdicts_by_task ON review_verdicts (task_id, n DESC);
