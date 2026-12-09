-- Review council state (hub/reviews): each lane's company and model, proof details on review_checks,
-- per-Change council budget, limits, choices and cached verdict snapshot (`review_councils`),
-- per-round merged findings and diff sizes (`review_rounds`) for repeat-must-fix detection and round-2+
-- unchanged-code checks, and deduplicated follow-up tasks (`review_followups`).
ALTER TABLE review_tasks ADD COLUMN company TEXT;
ALTER TABLE review_tasks ADD COLUMN model TEXT;
ALTER TABLE review_checks ADD COLUMN kind TEXT;
ALTER TABLE review_checks ADD COLUMN company TEXT;
ALTER TABLE review_checks ADD COLUMN model TEXT;
ALTER TABLE review_checks ADD COLUMN repro TEXT;
CREATE TABLE review_councils (
    change_id TEXT PRIMARY KEY,
    first_size INTEGER,
    budget INTEGER,
    last_size INTEGER,
    extra_rounds INTEGER NOT NULL DEFAULT 0,
    round INTEGER NOT NULL DEFAULT 0,
    needs_you TEXT,
    choice TEXT,
    snapshot TEXT,
    updated_ms INTEGER NOT NULL
  );
CREATE TABLE review_rounds (
    change_id TEXT NOT NULL,
    round INTEGER NOT NULL,
    patch_id TEXT NOT NULL,
    head_sha TEXT NOT NULL,
    diff_size INTEGER,
    findings TEXT NOT NULL,
    at_ms INTEGER NOT NULL,
    PRIMARY KEY (change_id, round)
  );
CREATE TABLE review_followups (
    change_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    title TEXT NOT NULL,
    task_id TEXT,
    at_ms INTEGER NOT NULL,
    PRIMARY KEY (change_id, fingerprint)
  );
