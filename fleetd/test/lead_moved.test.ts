// The lines fleetd cloud says when a bot's lead moves to fleetd's computers and back (src/hub/leads/moved.ts): each
// names the machine, says what stayed behind, and reads as the workspace's words, never a provider's.
import { expect, test } from "bun:test";
import { backChat, backLine, movedChat, movedLine, offlineWaits, withMoved } from "../src/hub/leads/moved.ts";

const all = [movedLine, backLine, movedChat, backChat, offlineWaits].map((line) => line("devbox"));

test("a moved lead's first turn says it moved and what stayed on the machine, in one line", () => {
  const line = movedLine("devbox");
  for (const part of ["devbox", "fleetd's computers", "Unpushed edits", "local tools", "files outside the repos"]) expect(line).toContain(part);
  // A reply the move cut off: the lead answers the message it was for, which the copy ends on.
  expect(line).toContain("If the move cut off your last reply, answer the message it was for.");
  expect(withMoved(line, "What's next?")).toBe(`${line}\n\nWhat's next?`);
  expect(backLine("devbox")).toContain("pull what you pushed");
});

test("each line is one plain line naming the machine, with no word a person shouldn't read", () => {
  for (const line of all) {
    expect(line).toContain("devbox");
    expect(line).not.toContain("\n");
    expect(line.toLowerCase()).not.toMatch(/\bhub\b|boat/);
  }
  expect(movedChat("devbox")).toBe("devbox is offline, so this bot's lead moved to fleetd's computers.");
  expect(offlineWaits("devbox")).toBe("devbox is offline. This bot's lead waits for it to come back.");
});
