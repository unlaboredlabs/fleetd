-- A chat its person marked unread by hand, on every one of their devices until they open it on any.
ALTER TABLE chat_reads ADD COLUMN unread INTEGER NOT NULL DEFAULT 0;
