-- The last replacement for the custom instructions in a session's first message.
-- NULL for sessions still on their start text, including those already running.
ALTER TABLE session_prompts ADD COLUMN instruction_turn TEXT;
-- The pin can be on the bot's machine rather than the one running the thread.
CREATE INDEX session_prompts_by_thread ON session_prompts (thread_id);
