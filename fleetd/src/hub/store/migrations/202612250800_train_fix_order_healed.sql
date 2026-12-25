-- When a fix order's check passed on a newer commit while the order stayed open because it was busy,
-- record once that its lead was told so the train doesn't wake it again on later passes.
ALTER TABLE train_fix_orders ADD COLUMN healed_at_ms INTEGER;
