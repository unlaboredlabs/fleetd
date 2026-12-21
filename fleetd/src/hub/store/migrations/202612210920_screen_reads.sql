CREATE INDEX browser_sessions_live ON browser_sessions (machine_id, project_id, started_ms DESC)
  WHERE state = 'live';

CREATE INDEX browser_sessions_lost_end ON browser_sessions (json_extract(data, '$.endedAt'))
  WHERE state = 'lost';

CREATE INDEX vault_audit_pending_purchase ON vault_audit (n)
  WHERE action = 'purchase' AND outcome = 'pending';

CREATE INDEX vault_login_sessions ON vault_audit (json_extract(data, '$.sessionId'))
  WHERE action = 'fill' AND outcome IN ('pending', 'ok')
    AND json_extract(data, '$.fields[0]') IN ('username', 'password');
