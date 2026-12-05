-- When the hub last handed a queued write to its machine's node: a send that timed out, or whose link dropped before
-- the answer came, may have reached the node all the same. Such a write never expires as undelivered on its TTL (the
-- node may have it); it is sent again once the machine takes writes, and the node, which knows the run by its id,
-- answers for it. NULL for a write never handed over.
ALTER TABLE queued_writes ADD COLUMN sent_ms INTEGER;
