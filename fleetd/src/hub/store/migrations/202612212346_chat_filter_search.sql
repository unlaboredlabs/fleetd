CREATE INDEX chat_search_date ON chat_messages (machine_id, project_id, created_ms)
  WHERE json_extract(data, '$.messageId') IS NOT NULL AND COALESCE(json_extract(data, '$.state'), '') <> 'streaming'
    AND ((json_extract(data, '$.item') IS NOT NULL AND json_extract(data, '$.item.state') = 'open')
      OR (json_extract(data, '$.vaultImport') IS NOT NULL AND json_extract(data, '$.vaultImport.state') = 'open')
      OR (json_extract(data, '$.item') IS NULL AND json_extract(data, '$.vaultImport') IS NULL
          AND (json_extract(data, '$.author') != 'system' OR (json_extract(data, '$.remembered.scope') = 'project' AND json_extract(data, '$.remembered.hold') = 'waiting'))));
