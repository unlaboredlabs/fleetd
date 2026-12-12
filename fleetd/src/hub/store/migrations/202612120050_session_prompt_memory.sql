-- A prompt's shared text and, separately, the personal section only its owner sees.
-- NULL marks older, indivisible prompts whose memory scope was never recorded.
ALTER TABLE session_prompts ADD COLUMN memory_view TEXT;
