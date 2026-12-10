-- The PR head SHA each review, panel or check task was spawned to review, so verdicts omitting
-- prHeadSha record the exact head reviewed even when multiple heads share the same patch_id.
ALTER TABLE review_tasks ADD COLUMN head_sha TEXT;
