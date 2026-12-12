-- An agent can have several questions open. The steer records the exact question it answers, even across a
-- handoff to a new run. Pre-upgrade asks were only in memory and had no verified answer identity.
CREATE TABLE task_questions (
  task_id TEXT NOT NULL, question_id TEXT NOT NULL, asked_ms INTEGER NOT NULL, question TEXT NOT NULL,
  PRIMARY KEY (task_id, question_id)
);
ALTER TABLE steers ADD COLUMN answer_to TEXT;
-- Older OpenAI nodes can acknowledge an error chunk before the failed run ends. Keep the receipt private
-- until the corresponding successful end arrives, including across link or workspace restarts.
ALTER TABLE steers ADD COLUMN pending_ack TEXT;
CREATE INDEX steers_pending_ack ON steers(run_id) WHERE pending_ack IS NOT NULL;
CREATE INDEX steers_by_question ON steers(task_id, answer_to) WHERE answer_to IS NOT NULL;

-- Older hubs called a queued peer message delivered before its receipt supplied the time.
UPDATE agent_message_to SET outcome = 'queued' WHERE outcome = 'delivered' AND at_ms IS NULL;
