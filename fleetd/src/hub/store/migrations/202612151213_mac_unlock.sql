CREATE TABLE mac_unlock (
  machine_id TEXT PRIMARY KEY,
  peer_id TEXT NOT NULL,
  mac_key TEXT NOT NULL,
  peer_key TEXT NOT NULL,
  address TEXT NOT NULL,
  pairing TEXT NOT NULL,
  accepted_offline_since TEXT
);
