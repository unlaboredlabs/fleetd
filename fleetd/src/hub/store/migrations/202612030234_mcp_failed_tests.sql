-- An MCP server whose last Test failed (hub/mcp_servers `failedTest`): where it ran, when, and why, in the Test's own
-- words (never a value of the server's: the probe masks its secrets). `updated_at` is the server's own `updatedAt` as
-- it was tested: a Test that ends after a save in between keeps nothing. A save, a Test that passes, or removing the
-- server takes the row away. While it stands, Connections shows the server as not working and the lead is told so,
-- never that it is connected.
CREATE TABLE mcp_failed_tests (
  machine_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  tested_on TEXT NOT NULL,
  failed_at TEXT NOT NULL,
  error TEXT NOT NULL,
  PRIMARY KEY (machine_id, project_id, name)
);
