-- A lead that starts fresh drops the saved copy of the conversation before it. From before that: the copies whose bot's
-- lead started fresh since. Its start's event says so when it is there whole and tells of no restore, but it may be
-- trimmed, pruned or missing. The first message pinned for its session says so too, when it has no line of a move: with
-- one, a lead started from the copy and one that moved without it read the same. With neither to say so, the copy stays.
DELETE FROM lead_transcript_copies WHERE EXISTS (
  SELECT 1 FROM leads AS l
  WHERE l.machine_id = lead_transcript_copies.machine_id AND l.project_id = lead_transcript_copies.project_id
    AND l.thread_id <> lead_transcript_copies.thread_id
    AND (EXISTS (
      SELECT 1 FROM session_prompts AS p
      WHERE p.machine_id = coalesce(l.thread_machine, l.machine_id) AND p.thread_id = l.thread_id
        AND instr(p.text, 'You moved to another computer, with') = 0
    ) OR EXISTS (
      SELECT 1 FROM events AS e
      WHERE e.type = 'lead.started' AND e.machine_id = l.machine_id AND json_valid(e.data)
        AND json_extract(e.data, '$.projectId') = l.project_id AND json_extract(e.data, '$.threadId') = l.thread_id
        AND json_extract(e.data, '$.data.sessionGeneration') IS NOT NULL AND json_extract(e.data, '$.data.restored') IS NULL
    ))
);
