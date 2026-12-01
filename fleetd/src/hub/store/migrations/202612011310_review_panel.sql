-- The review panel (hub/reviews/panel.ts, D839): a review task's lane, NULL the reviewer every PR gets, else 'breaker',
-- 'second' (the second opinion) or 'check' (a fresh reviewer checking one finding); the panel's review tasks keep the
-- role 'panel' while they count. `review_panels` holds which lanes a patch's panel runs and why, once decided;
-- `review_checks` each check of an extra lane's blocking finding (`task_id`, `n` 1-based in its list) and its answer,
-- 'upheld' or 'refuted', NULL while it runs; `review_blocked` each patch of a Change whose review blocked, and
-- `review_escalations` the Changes whose lead was woken after their third blocked round.
ALTER TABLE review_tasks ADD COLUMN lane TEXT;
CREATE TABLE review_panels (
    change_id TEXT NOT NULL, patch_id TEXT NOT NULL, lanes TEXT NOT NULL, why TEXT NOT NULL, note TEXT,
    PRIMARY KEY (change_id, patch_id)
  );
CREATE TABLE review_checks (
    task_id TEXT NOT NULL, n INTEGER NOT NULL, check_task TEXT, outcome TEXT, why TEXT, at_ms INTEGER,
    PRIMARY KEY (task_id, n)
  );
CREATE TABLE review_blocked (
    change_id TEXT NOT NULL, patch_id TEXT NOT NULL, at_ms INTEGER NOT NULL, PRIMARY KEY (change_id, patch_id)
  );
CREATE TABLE review_escalations (change_id TEXT PRIMARY KEY, rounds INTEGER NOT NULL, at_ms INTEGER NOT NULL);
