-- Each person's own sign-in to a model provider beside Claude (Google's, for Antigravity), and what they picked for it,
-- by provider: the same choice as Claude's (D200). `model_accounts`: one row per provider and person, `data` as the
-- tools show it (where it is held, its plan), never the sign-in. `model_choices`: subscription or hub_api. The
-- workspace's key for a provider stays where it was (Google's: the `gemini` row of claude_accounts), and the switch
-- that lets members use it is Claude's (claude_settings).
CREATE TABLE model_accounts (provider TEXT NOT NULL, account TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (provider, account));
CREATE TABLE model_choices (provider TEXT NOT NULL, person_id TEXT NOT NULL, choice TEXT NOT NULL, PRIMARY KEY (provider, person_id));
