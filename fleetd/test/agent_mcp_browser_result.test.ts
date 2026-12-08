// A browser session's start and end, in the agent's words (cli/agent_mcp/results.ts): what the node said of the bot's
// saved sign-ins goes with them, so an agent knows whether it starts signed in and whether its sign-ins were saved.
import { expect, test } from "bun:test";
import { browserResult } from "../src/cli/agent_mcp/results.ts";

const words = (result: Record<string, unknown>) => String(browserResult({ result }).content[0]!.text);

test("session_start and session_end say what the node said of the bot's sign-ins, and nothing when it said nothing", () => {
  const start = words({ op: "session_start", sessionId: "B1", startMs: 640, signins: "Your bot has no saved sign-ins yet: a site you sign in to now opens signed in in its next sessions." });
  expect(start).toEndWith("End it with session_end when done. Your bot has no saved sign-ins yet: a site you sign in to now opens signed in in its next sessions.");
  const end = words({ op: "session_end", sessionId: "B1", files: [{ file: "actions", bytes: 1 }], signins: "Its sign-ins were not saved: the workspace's vault is locked.", note: "its agent's session ended" });
  expect(end).toBe(
    "Browser session B1 ended; the browser and its profile are gone. Its recording (actions) goes to the workspace. Its sign-ins were not saved: the workspace's vault is locked. Note: its agent's session ended.",
  );
  // An older node says nothing of them: the words are as they were.
  expect(words({ op: "session_start", sessionId: "B2", startMs: 1 })).toEndWith("End it with session_end when done.");
});
