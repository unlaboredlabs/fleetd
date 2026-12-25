-- The flags and variables an owner or admin gave each coding tool in Settings › AI & models. `flags` is the line as
-- typed. `variables` names each variable and the machines that hold its value, by fingerprint; the value is on the
-- machines, never here. `starts` is what each machine's last start left out, by name.
CREATE TABLE tool_options (
  tool TEXT PRIMARY KEY, flags TEXT NOT NULL, variables TEXT NOT NULL, starts TEXT NOT NULL,
  updated_at TEXT NOT NULL, updated_by TEXT NOT NULL
);
