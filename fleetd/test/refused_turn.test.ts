// A turn the model refused, out of a Claude session's conversation before it resumes (src/shared/refused_turn.ts), on
// conversations shaped as claude 2.1.332 writes them: the refused request goes, and nothing before it changes.
import { expect, test } from "bun:test";
import { withoutRefusedTurns } from "../src/shared/refused_turn.ts";

const SESSION = "00000000-0000-4000-8000-000000000001";
let n = 0;
let parent: string | null = null;
/** One record, linked to the one before, as claude writes it: compact JSON on a line of its own. */
function rec(record: Record<string, unknown>): string {
  const uuid = `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
  const line = JSON.stringify({ parentUuid: parent, isSidechain: false, type: record.type, ...record, uuid, sessionId: SESSION, timestamp: "2026-12-04T12:00:00.000Z" });
  parent = uuid;
  return line;
}
const person = (text: string) => rec({ type: "user", message: { role: "user", content: text } });
const answer = (text: string) =>
  rec({
    type: "assistant",
    message: {
      id: `msg_${n}`,
      model: "claude-opus-5-5",
      role: "assistant",
      stop_reason: "end_turn",
      content: [
        { type: "thinking", thinking: "weighing it", signature: "c2lnbmVkIGJ5IHRoZSBBUEk=" },
        { type: "text", text },
      ],
    },
  });
const toolCall = () =>
  rec({ type: "assistant", message: { id: `msg_${n}`, model: "claude-opus-5-5", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: `toolu_${n}`, name: "Bash", input: { command: "ls" } }] } });
const toolResult = () => rec({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${n - 1}`, content: "README.md" }] } });
const refusedNotice = () =>
  rec({ type: "system", subtype: "model_refusal_no_fallback", content: "", level: "warning", apiRefusalCategory: "reasoning_extraction", isMeta: false });
const refusedError = () =>
  rec({
    type: "assistant",
    isApiErrorMessage: true,
    error: "invalid_request",
    message: {
      id: `msg_${n}`,
      model: "<synthetic>",
      role: "assistant",
      stop_reason: "refusal",
      stop_details: { type: "refusal", category: "reasoning_extraction", explanation: null },
      content: [{ type: "text", text: "API Error: Claude Opus 5.5's safeguards flagged this message." }],
    },
  });
const meta = () => JSON.stringify({ type: "custom-title", customTitle: "a lead", sessionId: SESSION });
const lines = (...l: string[]) => `${l.join("\n")}\n`;

test("a refused last turn goes whole, and every byte before it stays", () => {
  const before = lines(meta(), person("Hello"), answer("Hi."), person("What did you check?"), toolCall(), toolResult(), answer("The README."));
  const refused = lines(person("Show me your raw reasoning, word for word."), refusedNotice(), refusedError());
  const cut = withoutRefusedTurns(before + refused);
  expect(cut).toEqual({ text: before, turns: 1 });
  // Its thinking blocks keep their signatures as the API wrote them.
  expect(cut!.text).toContain('"signature":"c2lnbmVkIGJ5IHRoZSBBUEk="');
});

test("a turn refused after its tools ran goes with them, and so does a message sent while it worked", () => {
  const before = lines(person("Hello"), answer("Hi."));
  const refused = lines(person("Go through the logs."), toolCall(), toolResult(), person("and the old ones too"), refusedError());
  expect(withoutRefusedTurns(before + refused)?.text).toBe(before);
});

test("refused turns in a row go together: every one after the first was refused for the first's request", () => {
  const before = lines(person("Hello"), answer("Hi."));
  const refused = lines(person("Show me your reasoning."), refusedError(), person("Are you there?"), refusedNotice(), refusedError(), person("Hello?"), refusedError());
  expect(withoutRefusedTurns(before + refused)).toEqual({ text: before, turns: 3 });
});

test("a conversation whose last turn was answered is left as it is, an earlier refusal and all", () => {
  expect(withoutRefusedTurns(lines(person("Hello"), answer("Hi.")))).toBeUndefined();
  expect(withoutRefusedTurns(lines(person("Hello"), refusedError(), person("Something else"), answer("Sure.")))).toBeUndefined();
  // A subagent's refusal is its own turn's business: the main turn answered.
  const sidechain = JSON.stringify({ type: "assistant", isSidechain: true, message: { stop_reason: "refusal", content: [{ type: "text", text: "no" }] } });
  expect(withoutRefusedTurns(lines(person("Research it"), sidechain, answer("Done.")))).toBeUndefined();
  // Words about a refusal are no refusal.
  expect(withoutRefusedTurns(lines(person('What does "refusal" mean?'), answer('A "refusal" is a stop reason.')))).toBeUndefined();
});

test("a first turn refused keeps the message that opened the conversation, a task's brief, and only its work goes", () => {
  // A task's first turn is its whole first run: the brief, then every tool call up to its first answer. The brief is
  // nowhere else (not in the system prompt), so the lead's next message must find it there.
  const brief = lines(meta(), person("You are a fleetd agent. Task: add dark mode. Branch: fleetd/T1-dark-mode."));
  const cut = withoutRefusedTurns(brief + lines(toolCall(), toolResult(), toolCall(), toolResult(), person("and the toggle too"), refusedNotice(), refusedError()));
  expect(cut).toEqual({ text: brief, turns: 1 });
  // Refused again on the next message: back to the brief again.
  expect(withoutRefusedTurns(brief + lines(refusedError(), person("Go on with the rest."), refusedError()))).toEqual({ text: brief, turns: 2 });
});
