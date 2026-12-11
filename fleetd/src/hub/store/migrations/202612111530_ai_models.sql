-- Settings › AI's model switches (W1552): which models of each company's list are on, and the model IDs a person added.
-- A model with no row is on exactly when it starts on (shared/ai_models.ts `defaultEnabled`: the newest Opus, Fable
-- and Gemini Neon); a row is a person's switch (`enabled`) or an added ID (`custom`, which goes on when added). The
-- pickers, the lead's Models list and Auto use only models that are on. Nothing that runs now stops: every model a
-- Leads or Agents pick names, the workspace's or a bot's, gets a row that keeps it on.
CREATE TABLE ai_models (
  model TEXT NOT NULL, fast INTEGER NOT NULL DEFAULT 0, company TEXT NOT NULL,
  enabled INTEGER NOT NULL, custom INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (model, fast)
);
INSERT OR IGNORE INTO ai_models (model, fast, company, enabled, custom)
  SELECT DISTINCT model, fast,
    CASE WHEN model LIKE 'gemini-%' OR model LIKE 'antigravity/%' THEN 'google'
         WHEN model LIKE 'gpt-%' OR model LIKE 'openai/%' THEN 'openai'
         ELSE 'claude' END,
    1, 0
  FROM ai_picks WHERE model IS NOT NULL;
