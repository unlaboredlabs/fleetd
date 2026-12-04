// A turn the model refused (the API's stop reason `refusal`), out of a Claude session's conversation before it resumes.
// claude keeps the refused request in its `<id>.jsonl`, so every later turn of the session sends it again and is refused
// as well (seen with 2.1.336, category `reasoning_extraction`). The refused turn goes whole: the message that opened it,
// whatever the model and its tools did in it, and claude's error for it; so do the refused turns in a row before it.
// The conversation's own first message stays though (a task's brief, a lead's start): nothing else carries it, and
// without it the next message would reach a claude that knows nothing of its work; only what the model did after it
// goes. Everything before the cut stays byte for byte, thinking blocks and their signatures as the API wrote them.
// Pure: the session's host runs it on the conversation of the claude it is about to resume, here or in a hosted box.
import { fromPerson } from "./session_copy.ts";

/** A record that says the model refused the turn: claude's error for it (an assistant record whose stop reason is
 * `refusal`), or its `model_refusal_no_fallback` notice. Never a subagent's (`isSidechain`), which its own turn answers. */
function refusal(line: string): boolean {
  if (!line.includes('"refusal"') && !line.includes('"model_refusal_no_fallback"')) return false;
  let record: { type?: unknown; subtype?: unknown; isSidechain?: unknown; message?: { stop_reason?: unknown } };
  try {
    record = JSON.parse(line) as typeof record;
  } catch {
    return false;
  }
  if (record === null || typeof record !== "object" || record.isSidechain === true) return false;
  return (record.type === "assistant" && record.message?.stop_reason === "refusal") || (record.type === "system" && record.subtype === "model_refusal_no_fallback");
}

/**
 * `text` (a session's conversation, line by line) without its refused turns at the end: undefined when its last turn
 * wasn't refused. A turn opens with a message of the person's (or the workspace's) after a finished answer, as
 * session_copy.ts reads it; one sent while the model worked sits inside the turn, and goes with it. When the first turn
 * goes too, its opening message stays, the last record of the conversation, which the next message then follows (as a
 * session copy ends on the person's message when a turn was cut short, session_copy.ts `cutTurn`).
 */
export function withoutRefusedTurns(text: string): { text: string; turns: number } | undefined {
  const lines = text.split("\n");
  // Where each turn opens, and whether the model refused it.
  const turns: { at: number; refused: boolean }[] = [];
  let ends: "text" | "other" = "text";
  for (const [i, line] of lines.entries()) {
    if (fromPerson(line) && ends === "text") turns.push({ at: i, refused: false });
    else if (line.includes('"type":"assistant"')) ends = line.includes('"type":"text"') && !line.includes('"type":"tool_use"') ? "text" : "other";
    const turn = turns.at(-1);
    if (turn && !turn.refused && refusal(line)) turn.refused = true;
  }
  let first = turns.length;
  while (first > 0 && turns[first - 1]!.refused) first--;
  if (first === turns.length) return undefined;
  const kept = lines.slice(0, turns[first]!.at + (first === 0 ? 1 : 0));
  return { text: kept.length ? `${kept.join("\n")}\n` : "", turns: turns.length - first };
}
