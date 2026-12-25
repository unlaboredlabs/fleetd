-- New mail as what starts an automation (hub/automations/mail_watch.ts). One row an automation that hears about mail
-- now: the account and search it was switched on with, its looks, and its watch at the service once there is one.
CREATE TABLE mail_watches (
  automation_id TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  account_id TEXT NOT NULL,
  address TEXT NOT NULL,
  query TEXT NOT NULL,
  started_ms INTEGER NOT NULL,
  last_look_ms INTEGER NOT NULL,
  told_ms INTEGER,
  look_after_ms INTEGER NOT NULL DEFAULT 0,
  fails INTEGER NOT NULL DEFAULT 0,
  trigger_id TEXT,
  url TEXT,
  pushed INTEGER NOT NULL DEFAULT 0,
  watch_after_ms INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX mail_watches_trigger ON mail_watches (trigger_id);
-- Watches nobody holds any more, until the service has ended them.
CREATE TABLE mail_leaving (trigger_id TEXT PRIMARY KEY);
-- Which mails an automation has read: ids alone, a month long.
CREATE TABLE mail_handled (
  automation_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  at_ms INTEGER NOT NULL,
  PRIMARY KEY (automation_id, message_id)
);
CREATE INDEX mail_handled_at ON mail_handled (at_ms);
