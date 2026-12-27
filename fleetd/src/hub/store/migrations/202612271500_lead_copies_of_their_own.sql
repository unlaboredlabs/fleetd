-- A lead that starts fresh drops the saved copy of the conversation before it. From before that: the copies whose bot's
-- lead is known to have started fresh since. One started from the copy keeps it, whichever session it is noted as.
DELETE FROM lead_transcript_copies WHERE EXISTS (
  SELECT 1 FROM leads AS l
    JOIN events AS e ON e.type = 'lead.started' AND e.machine_id = l.machine_id AND json_valid(e.data)
      AND json_extract(e.data, '$.projectId') = l.project_id AND json_extract(e.data, '$.threadId') = l.thread_id
  WHERE l.machine_id = lead_transcript_copies.machine_id AND l.project_id = lead_transcript_copies.project_id
    AND l.thread_id <> lead_transcript_copies.thread_id AND json_extract(e.data, '$.data.restored') IS NULL
);
