-- Batch review checker state (hub/reviews): one checker agent per round verifies all single-company blockers and
-- records per-finding verdicts by prompt id (`check_id`), blocking flag, out-of-scope flag, and duplicate links.
ALTER TABLE review_checks ADD COLUMN check_id TEXT;
ALTER TABLE review_checks ADD COLUMN blocking INTEGER;
ALTER TABLE review_checks ADD COLUMN out_of_scope INTEGER;
ALTER TABLE review_checks ADD COLUMN duplicate_of TEXT;
