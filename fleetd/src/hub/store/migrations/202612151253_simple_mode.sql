-- Simple is a bot preference. Its page reads pending cards even beyond the chat state's preview.
ALTER TABLE project_settings ADD COLUMN simple_mode INTEGER;
CREATE INDEX chat_pending_cards ON chat_messages (machine_id, project_id, seq)
    WHERE json_extract(data, '$.item.state') = 'open'
       OR json_extract(data, '$.vaultImport.state') = 'open'
       OR json_extract(data, '$.remembered.hold') = 'waiting';
