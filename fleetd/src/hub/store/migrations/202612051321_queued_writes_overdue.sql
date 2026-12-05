-- When a queued write the node may already have (sent_ms set) passed its TTL: from then on the person is told it
-- waits for its machine to come back online (`write.waiting`, once), instead of a "queued" that says nothing. NULL
-- while it is within its TTL, or never handed over.
ALTER TABLE queued_writes ADD COLUMN overdue_ms INTEGER;
