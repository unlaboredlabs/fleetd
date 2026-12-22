-- The last requirements from GitHub and .fleetd/train.json, read independently. A failed read must not
-- let the train merge without a required check after a restart. NULL means that source hasn't been read.
CREATE TABLE train_base_configs (repo TEXT NOT NULL, base TEXT NOT NULL, config TEXT, settings TEXT, PRIMARY KEY (repo, base));
