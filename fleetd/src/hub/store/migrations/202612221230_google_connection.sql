-- The workspace's Google connection (hub/google/index.ts): what fleetd keeps about it at the service that runs it, and
-- the workspace's own key there, sealed to the hub's box key. One row; the connection itself is a team server.
CREATE TABLE google_connection (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  data TEXT NOT NULL,
  sealed_key BLOB
);
