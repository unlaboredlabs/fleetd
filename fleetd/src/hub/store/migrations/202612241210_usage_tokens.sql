-- Settings › Workspace › Usage: what model runs took (workspace_usage/tokens.ts), summed by quarter of an hour (`slot`:
-- epoch ms / 900000, by when a run started), bot, person, kind of work, model, speed, who pays and whether the runner
-- said what it is worth, so a page never adds up runs themselves. The four kinds of token never overlap; `long_*` is
-- their part in requests at the model's long-context price. Sums outlive the runs' spans, for as long as roll-ups.
CREATE TABLE usage_tokens (
  slot INTEGER NOT NULL,
  machine_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  person_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  model TEXT NOT NULL,
  speed INTEGER NOT NULL,
  paid TEXT NOT NULL,
  reported INTEGER NOT NULL,
  runs INTEGER NOT NULL,
  ms INTEGER NOT NULL,
  input INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  output INTEGER NOT NULL,
  long_input INTEGER NOT NULL,
  long_read INTEGER NOT NULL,
  long_write INTEGER NOT NULL,
  long_output INTEGER NOT NULL,
  micro_usd INTEGER NOT NULL,
  PRIMARY KEY (slot, machine_id, project_id, person_id, kind, model, speed, paid, reported)
) WITHOUT ROWID;

-- Runs that ended and aren't in the sums yet: the hub adds one with its span, the fold takes it off as it adds it up,
-- each in one transaction, so none counts twice. `paid`: who paid for it, as its span came (workspace_usage/payer.ts).
-- At first, every run whose span is still kept, whose payer the fold works out.
CREATE TABLE usage_runs_new (span_id INTEGER PRIMARY KEY, paid TEXT);
INSERT INTO usage_runs_new (span_id) SELECT id FROM time_spans WHERE kind = 1 AND end_ms IS NOT NULL;
