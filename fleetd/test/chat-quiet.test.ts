// The lead's `(quiet)` never reaches a person: not as a bubble of its own after words of the same turn, and not on a
// retry after the store failed (W785). A reply that ends with it posts nothing, the words before it included: on
// 2026-11-23 a restarted lead with nothing new replied "Already announced and wrapped up in the last message; nothing new
// since.\n\n(quiet)", and the words posted as a bubble (W868).
import { expect, test } from "bun:test";
import { mirror } from "../src/hub/chat/flow.ts";
import { said, type ThreadMessage, unquiet } from "../src/hub/chat/history.ts";
import { chat } from "../src/hub/chat/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { leads } from "../src/hub/leads/index.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

const FENCE = "```";

test("a reply that ends with a (quiet) line says nothing; one inside goes with its blank line; in a sentence or a fence it stays", () => {
  for (const quiet of [
    "Already announced and wrapped up in the last message; nothing new since.\n\n(quiet)",
    "Still running.\n(quiet)",
    "Still running.\n\n  (quiet)  \n\n",
    "One.\n\n(quiet)\n\nTwo.\n(quiet)",
  ]) {
    expect(unquiet(quiet)).toBe("");
    expect(said(quiet)).toBe(false);
  }
  expect(unquiet("\n\t(quiet)\r\n\nStill running.")).toBe("Still running.");
  expect(unquiet("One.\n\n(quiet)\n\nTwo.")).toBe("One.\n\nTwo.");
  for (const only of ["(quiet)", " (quiet) ", "\n\n(quiet)\n", "(quiet)\n\n(quiet)"]) {
    expect(unquiet(only)).toBe("");
    expect(said(only)).toBe(false);
  }
  const sentence = "A turn with nothing to say replies (quiet), which posts nothing.";
  expect(unquiet(sentence)).toBe(sentence);
  const quoted = `The token alone on its line:\n\n${FENCE}\n(quiet)\n${FENCE}`;
  expect(unquiet(quoted)).toBe(quoted);
  expect(unquiet(`${FENCE}text\n(quiet)\n${FENCE}\n\n(quiet)`)).toBe("");
  expect(unquiet(`(quiet)\n\n${FENCE}text\n(quiet)\n${FENCE}`)).toBe(`${FENCE}text\n(quiet)\n${FENCE}`);
  expect(said("Done.")).toBe(true);
});

/** A hub with a lead whose session holds `messages` (each a turn of its own), its chat read; `land` mirrors them. */
async function lead(messages: ThreadMessage[]) {
  const t = testHub();
  leads(t.hub).records.leadPut({ projectRef: PROJECT, threadId: "lead-1", startedAt: "2026-11-08T10:00:00Z", sessionGeneration: 1 });
  await chat(t.hub).readHistory(PROJECT, () => []);
  Object.assign(executors(t.hub).views, {
    messages: async () => messages,
    runs: async () => messages.flatMap((m) => (m.runId ? [{ id: m.runId, status: "completed" }] : [])),
  });
  const land = () => mirror(t.hub, PROJECT, { machineId: PROJECT.machineId, threadId: "lead-1" });
  return { ...t, land };
}

const at = "2026-11-08T10:00:00Z";
const turn = (id: string, text: string): ThreadMessage => ({ id, runId: `run-${id}`, role: "assistant", text, createdAt: at });

test("a store that fails while the reply lands brings no (quiet) back on the retry", async () => {
  const { hub, land, done } = await lead([turn("b", "(quiet)\nTwo landed.")]);
  const c = chat(hub);
  const add = c.add.bind(c);
  let failAdd = true;
  c.add = (r, n) => {
    if (failAdd) {
      failAdd = false;
      throw new Error("disk full");
    }
    return add(r, n);
  };
  await land();
  expect(c.bySource(PROJECT, "lead:lead-1:b")).toBeUndefined();
  await land();
  expect(c.bySource(PROJECT, "lead:lead-1:b")?.text).toBe("Two landed.");
  done();
});
