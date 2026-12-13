-- What the unanswered check (chat/unanswered.ts) knows of each of the person's messages, one fact per message attempt:
-- `deferred`, open as its turn ended while the lead's next one ran, so that one's end asks for it; `queued`, its ask
-- waits to reach the lead; `asked`, an ask's run took it in (`run_id`); `said`, asked once and still unanswered, the
-- chat said so; `checked`, a turn's end found it owed nothing. No row: no turn's end has checked it yet. Sending a failed
-- message again drops its row. References only, never the message's words.
CREATE TABLE chat_unanswered (
  machine_id TEXT NOT NULL, project_id TEXT NOT NULL, message_id TEXT NOT NULL,
  state TEXT NOT NULL, run_id TEXT, at_ms INTEGER NOT NULL,
  PRIMARY KEY (machine_id, project_id, message_id)
) WITHOUT ROWID;
