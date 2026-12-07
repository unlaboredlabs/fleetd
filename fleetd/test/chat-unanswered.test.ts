// A lead turn a person's message came into never ends with the person left waiting (W788): a turn that posts nothing
// (one that ends with `(quiet)`, or no text) asks the lead once to answer, and if that turn posts nothing too, the chat
// says so. A wake's turn keeps `(quiet)` as silence.
import { expect, test } from "bun:test";
import type { Trigger } from "../src/hub/api/lead_lines.ts";
import { run } from "../src/hub/chat/flow.ts";
import { chat } from "../src/hub/chat/index.ts";
import { NO_REPLY_LINE } from "../src/hub/chat/unanswered.ts";
import { executors } from "../src/hub/executor/index.ts";
import { leads } from "../src/hub/leads/index.ts";
import { events } from "../src/hub/store/events.ts";
import type { ThreadRef } from "../src/shared/contracts.ts";
import type { ThreadMessage } from "../src/shared/sessions.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

const THREAD = "lead-1";

/** A hub following its lead's turns, with the lead's session read from `said` and its wakes recorded. */
async function rig(o: { unread?: boolean } = {}) {
  const t = testHub();
  const { hub, clock } = t;
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: THREAD, startedAt: "2026-11-08T10:00:00Z", sessionGeneration: 1 });
  await chat(hub).readHistory(PROJECT, () => []);
  const said: ThreadMessage[] = [];
  executors(hub).views.messages = async (_thread: ThreadRef) => {
    if (o.unread) throw new Error("the node didn't answer");
    return said;
  };
  executors(hub).views.runs = async (_thread: ThreadRef) => [];
  const wakes: Trigger[] = [];
  leads(hub).wakes.trigger = (_r, trigger) => void wakes.push(trigger);
  void run(hub);
  await Bun.sleep(20);
  const at = () => new Date(clock.ms).toISOString();
  let n = 0;
  /** The person writes, as a message the lead took. */
  const person = (text: string) => {
    clock.ms += 1000;
    return chat(hub).add(PROJECT, { author: "human", text, delivery: "turn" }).message;
  };
  /** The lead's session wrote `text` in its turn. */
  const lead = (text: string) => {
    clock.ms += 1000;
    said.push({ id: `a${++n}`, role: "assistant", text, createdAt: at() });
  };
  /** The lead's turn ends as `type`, and the hub has followed it. */
  const ends = async (type: "thread.completed" | "thread.interrupted" = "thread.completed") => {
    clock.ms += 1000;
    events(hub).append({ at: at(), type, machineId: PROJECT.machineId, projectId: PROJECT.projectId, threadId: THREAD, summary: type });
    // The follower takes it from the event log and reads the lead's session.
    await Bun.sleep(60);
  };
  events(hub).append({ at: at(), type: "thread.started", machineId: PROJECT.machineId, projectId: PROJECT.projectId, threadId: THREAD, summary: "started" });
  const lines = () => chat(hub).page(PROJECT, undefined, undefined, 50).messages.map((m) => `${m.author}: ${m.text}`);
  return { ...t, wakes, person, lead, ends, lines };
}

test("a turn answering a person that ends with only (quiet) asks the lead once; a second silent turn posts a plain line, then nothing more", async () => {
  const { hub, wakes, person, lead, ends, lines, done } = await rig();
  person("retry");
  lead("(quiet)");
  await ends();
  expect(wakes).toEqual([{ kind: "line", line: "unanswered", text: expect.stringContaining('The person\'s message "retry" has no reply') }]);
  expect(lines()).toEqual(["human: retry"]);
  // The asked turn says nothing either: the person reads why there is no answer, and the lead isn't asked again.
  lead("\n(quiet)\n");
  await ends();
  expect(wakes.length).toBe(1);
  expect(lines()).toEqual(["human: retry", `system: ${NO_REPLY_LINE}`]);
  // Flagged, so the apps' bot in the reply's place knows the wait is over (no other line of fleetd's ends it).
  expect(chat(hub).page(PROJECT, undefined, undefined, 50).messages.at(-1)?.endsWait).toBe(true);
  // Later turns (wakes) say nothing about it again.
  await ends();
  lead("(quiet)");
  await ends();
  expect(wakes.length).toBe(1);
  expect(lines()).toEqual(["human: retry", `system: ${NO_REPLY_LINE}`]);
  done();
});

