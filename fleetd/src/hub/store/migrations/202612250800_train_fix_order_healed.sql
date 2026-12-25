-- When a fix order's check passed on a newer commit while the order stayed open because it was busy,
-- record once that its lead was told so the train doesn't wake it again on later passes.
ALTER TABLE train_fix_orders ADD COLUMN healed_at_ms INTEGER;
-- Merge/watch time of the failing commit so healing compares commit order, not order-open time.
ALTER TABLE train_fix_orders ADD COLUMN commit_ms INTEGER;

-- Newest default-branch commit where each check passed, kept across hub restarts.
CREATE TABLE train_main_passed (
  repo TEXT NOT NULL,
  check_name TEXT NOT NULL,
  sha TEXT NOT NULL,
  at_ms INTEGER NOT NULL,
  PRIMARY KEY (repo, check_name)
);
