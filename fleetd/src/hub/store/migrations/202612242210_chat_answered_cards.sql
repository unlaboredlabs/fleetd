-- An approval a person answered stays in the chat of a workspace of several, and so does the line that says who stopped
-- the bot (chat/rules.ts visibleChatSql): the two indexes chat search reads hold just what the chat shows, so they hold those too.
DROP INDEX chat_search_visible;
CREATE INDEX chat_search_visible ON chat_messages (machine_id, project_id, n, created_ms)
  WHERE (json_extract(data, '$.item') IS NOT NULL AND json_extract(data, '$.item.state') = 'open')
     OR (json_extract(data, '$.item.kind') = 'command_approval' AND json_extract(data, '$.item.byPerson') IS NOT NULL)
     OR (json_extract(data, '$.item.permission.preview.tool') = 'project_propose' AND json_extract(data, '$.item.permission.preview.server') = 'fleetd'
         AND instr(json_extract(data, '$.item.permission.preview.input'), '"projectId":') > 0)
     OR (json_extract(data, '$.vaultImport') IS NOT NULL AND json_extract(data, '$.vaultImport.state') = 'open')
     OR (json_extract(data, '$.item') IS NULL AND json_extract(data, '$.vaultImport') IS NULL
         AND (json_extract(data, '$.author') != 'system' OR (json_extract(data, '$.remembered.scope') = 'project' AND json_extract(data, '$.remembered.hold') = 'waiting')
           OR json_extract(data, '$.stop') = 1));

DROP INDEX chat_search_date;
CREATE INDEX chat_search_date ON chat_messages (machine_id, project_id, created_ms)
  WHERE json_extract(data, '$.messageId') IS NOT NULL AND COALESCE(json_extract(data, '$.state'), '') <> 'streaming'
    AND ((json_extract(data, '$.item') IS NOT NULL AND json_extract(data, '$.item.state') = 'open')
      OR (json_extract(data, '$.item.kind') = 'command_approval' AND json_extract(data, '$.item.byPerson') IS NOT NULL)
      OR (json_extract(data, '$.item.permission.preview.tool') = 'project_propose' AND json_extract(data, '$.item.permission.preview.server') = 'fleetd'
          AND instr(json_extract(data, '$.item.permission.preview.input'), '"projectId":') > 0)
      OR (json_extract(data, '$.vaultImport') IS NOT NULL AND json_extract(data, '$.vaultImport.state') = 'open')
      OR (json_extract(data, '$.item') IS NULL AND json_extract(data, '$.vaultImport') IS NULL
          AND (json_extract(data, '$.author') != 'system' OR (json_extract(data, '$.remembered.scope') = 'project' AND json_extract(data, '$.remembered.hold') = 'waiting')
           OR json_extract(data, '$.stop') = 1)));
