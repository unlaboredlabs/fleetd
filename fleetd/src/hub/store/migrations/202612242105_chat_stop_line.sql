-- The line a person's Stop leaves stays in the chat (chat/rules.ts visibleChatSql), so the two indexes chat search
-- reads, which hold just what the chat shows, hold it too.
DROP INDEX chat_search_visible;
CREATE INDEX chat_search_visible ON chat_messages (machine_id, project_id, n, created_ms)
  WHERE (json_extract(data, '$.item') IS NOT NULL AND json_extract(data, '$.item.state') = 'open')
     OR (json_extract(data, '$.item.permission.preview.tool') = 'project_propose' AND json_extract(data, '$.item.permission.preview.server') = 'fleetd'
         AND instr(json_extract(data, '$.item.permission.preview.input'), '"projectId":') > 0)
     OR (json_extract(data, '$.vaultImport') IS NOT NULL AND json_extract(data, '$.vaultImport.state') = 'open')
     OR (json_extract(data, '$.item') IS NULL AND json_extract(data, '$.vaultImport') IS NULL
         AND (json_extract(data, '$.author') != 'system' OR json_extract(data, '$.stop') = 1 OR (json_extract(data, '$.remembered.scope') = 'project' AND json_extract(data, '$.remembered.hold') = 'waiting')));

DROP INDEX chat_search_date;
CREATE INDEX chat_search_date ON chat_messages (machine_id, project_id, created_ms)
  WHERE json_extract(data, '$.messageId') IS NOT NULL AND COALESCE(json_extract(data, '$.state'), '') <> 'streaming'
    AND ((json_extract(data, '$.item') IS NOT NULL AND json_extract(data, '$.item.state') = 'open')
      OR (json_extract(data, '$.item.permission.preview.tool') = 'project_propose' AND json_extract(data, '$.item.permission.preview.server') = 'fleetd'
          AND instr(json_extract(data, '$.item.permission.preview.input'), '"projectId":') > 0)
      OR (json_extract(data, '$.vaultImport') IS NOT NULL AND json_extract(data, '$.vaultImport.state') = 'open')
      OR (json_extract(data, '$.item') IS NULL AND json_extract(data, '$.vaultImport') IS NULL
          AND (json_extract(data, '$.author') != 'system' OR json_extract(data, '$.stop') = 1 OR (json_extract(data, '$.remembered.scope') = 'project' AND json_extract(data, '$.remembered.hold') = 'waiting'))));
