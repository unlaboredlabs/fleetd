-- W1195: each bot's saved browser sign-ins (hub/browser/signins.ts): its browsers' cookies and sites' storage, sealed
-- under the vault's root key (the vault's own envelope), restored into each of its new browser sessions on any machine.
-- `epoch` goes up at each Forget browser sign-ins: a session that started before it saves nothing back. `sealed` NULL:
-- none saved (or forgotten).
CREATE TABLE browser_signins (
  machine_id TEXT NOT NULL, project_id TEXT NOT NULL,
  sealed BLOB, key_id TEXT, version INTEGER NOT NULL DEFAULT 0, epoch INTEGER NOT NULL DEFAULT 0,
  cookies INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0, updated_ms INTEGER NOT NULL,
  PRIMARY KEY (machine_id, project_id)
);
