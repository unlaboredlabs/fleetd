ALTER TABLE workstreams ADD COLUMN model_chips TEXT;
ALTER TABLE tasks ADD COLUMN model_chip TEXT;
ALTER TABLE tasks ADD COLUMN model_chips TEXT;

CREATE TABLE ai_presets (
    person_id TEXT NOT NULL,
    name TEXT NOT NULL,
    model TEXT NOT NULL,
    effort TEXT,
    speed TEXT,
    PRIMARY KEY (person_id, name)
);
