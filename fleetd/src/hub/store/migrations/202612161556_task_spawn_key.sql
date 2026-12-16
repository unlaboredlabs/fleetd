-- Keep a lead's spawn fingerprint with the task so a lost reply can be retried after a restart.
ALTER TABLE tasks ADD COLUMN spawn_key TEXT;
