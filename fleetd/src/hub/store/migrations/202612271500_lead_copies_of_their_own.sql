-- A lead that starts fresh drops the saved copy of the conversation before it. From before that: the copies whose bot's
-- lead started fresh since, by the first message pinned for its session. One without the line of a move says so. With
-- it, or with no message pinned, the lead may have been started from the copy, which stays. The event log can't tell:
-- a start's record may be trimmed, pruned or missing.
DELETE FROM lead_transcript_copies WHERE EXISTS (
  SELECT 1 FROM leads AS l
    JOIN session_prompts AS p ON p.machine_id = coalesce(l.thread_machine, l.machine_id) AND p.thread_id = l.thread_id
  WHERE l.machine_id = lead_transcript_copies.machine_id AND l.project_id = lead_transcript_copies.project_id
    AND l.thread_id <> lead_transcript_copies.thread_id AND instr(p.text, 'You moved to another computer, with') = 0
);
