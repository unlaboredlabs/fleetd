-- The recommended model setup that is on (Settings › AI & models), one row while one is: what it was turned on with,
-- the picks before it, and each memory it gave its rules to (src/hub/projects/setups.ts).
CREATE TABLE model_setup (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  data TEXT NOT NULL
);
