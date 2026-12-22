-- The checks a base's classic branch protection required when GitHub last listed them (a JSON array of names), so the
-- merge train still waits for them after a restart while GitHub leaves them out of its answer. No row: none.
CREATE TABLE train_classic_checks (repo TEXT NOT NULL, base TEXT NOT NULL, checks TEXT NOT NULL, PRIMARY KEY (repo, base));
