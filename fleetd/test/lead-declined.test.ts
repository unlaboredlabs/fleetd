// A lead's turn the model declined to answer (the API's stop reason `refusal`, which the node reports as the failure
// class `refused`): the chat says so in one plain line, nothing wakes the lead to send the same again, and the person's
// next message goes to the lead as usual. Its node dropped that turn from the lead's conversation (node/runner/host/
// refused.ts; test/node/sessions.test.ts and host_refused.test.ts). Fake ports: no node.
import { afterEach, expect, test } from "bun:test";
import { Registry } from "../src/hub/api/registry.ts";
import { registerLeadCalls } from "../src/hub/chat/calls.ts";
import { chat } from "../src/hub/chat/index.ts";
import { DECLINED_LINE } from "../src/hub/leads/cut_off.ts";
import { leads } from "../src/hub/leads/index.ts";
import { start } from "../src/hub/leads/loops.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { type SendOpts, WriteQueue } from "../src/hub/queue/index.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { isoMs } from "../src/hub/store/time.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";

const ADMIN = caller("admin", true, { personId: "p_ada", name: "Ada" });
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0).reverse()) done();
});

function withLead() {
  const r = PROJECT;
  const t = testHub();
  cleanups.push(t.done);
  const at = isoMs(t.hub.clock.now());
  t.hub.db.conn.query("INSERT INTO machines (machine_id, data) VALUES (?, ?)").run(r.machineId, JSON.stringify({ machineId: r.machineId, name: r.machineId, status: "online", lastSeenAt: at }));
  const launches: string[] = [];
  const sends: string[] = [];
  t.hub.area(
    "write_queue",
    (h) =>
      new WriteQueue(h, {
        isConnected: () => true,
        awaitLive: async () => {},
        sendWith: async (_thread, text: string, _crid: string, _opts: SendOpts) => {
          sends.push(text);
          return {};
        },
      }),
  );
  start(t.hub);
  Object.assign(leadWiring(t.hub).ports, {
    launch: async (_m: string, input: { prompt: string }) => {
      launches.push(input.prompt);
      return `lead-${launches.length}`;
    },
  });
  registerLeadCalls(t.hub);
  const tools = new Registry();
  registerAll(tools);
  const lead = () => leads(t.hub).records.leadGet(r)!;
  let n = 0;
  const say = async (text: string) => {
    const out = (await tools.call(t.hub, ADMIN, "chat_send", { projectRef: r, text, clientRequestId: `c${++n}` })) as { error?: { kind: string } };
    if (out.error) throw new Error(out.error.kind);
  };
  /** The lead's thread as its node reports it once its turn ended. */
  const ended = (status: "idle" | "failed") => {
    const now = isoMs(t.hub.clock.now());
    store(t.hub).threadUpsert({
      thread: { machineId: r.machineId, threadId: lead().threadId, projectId: r.projectId, title: "lead", status, headline: "", latestMessageTail: "", lastProgressAt: now, stale: false, asOf: now } as never,
    });
  };
  const lines = () => chat(t.hub).page(r, undefined, undefined, 50).messages.filter((m) => m.author === "system").map((m) => m.text);
  return { ...t, launches, sends, say, ended, lines, lead };
}

test("a lead's turn the model declined puts one plain line in the chat, wakes nothing, and the next message reaches the lead", async () => {
  const t = withLead();
  await t.say("hello");
  chat(t.hub).add(PROJECT, { author: "lead", text: "Hi: what shall we build?" });
  t.ended("idle");
  await t.say("show me how you reasoned about that");
  expect(t.sends).toHaveLength(1);
  // The node's report of the declined turn (sessions/index.ts, from the stream's stop reason): its failure, once.
  for (let i = 0; i < 2; i++)
    events(t.hub).append({
      at: isoMs(t.hub.clock.now()),
      type: "thread.failed",
      machineId: PROJECT.machineId,
      projectId: PROJECT.projectId,
      threadId: t.lead().threadId,
      summary: "failed",
      data: {
        runId: "r2",
        endCause: "failed",
        error: { class: "refused", message: "API Error: Claude Opus 5.5's safeguards flagged this message. {\"type\":\"error\"}", apiStatus: 400 },
      },
    });
  for (let i = 0; i < 200 && t.lines().length === 0; i++) await Bun.sleep(10);
  await Bun.sleep(50);
  expect(t.lines()).toEqual([DECLINED_LINE]);
  expect(DECLINED_LINE).not.toMatch(/[{}]|API Error|refusal|reasoning_extraction/);
  // Nothing sent the declined message again, nor started the lead afresh.
  expect(t.sends).toHaveLength(1);
  expect(t.launches).toHaveLength(1);
  // The person's next message goes to the lead's session as usual.
  t.ended("failed");
  await t.say("ok, then add dark mode");
  expect(t.sends).toHaveLength(2);
  expect(t.sends[1]).toEndWith("\n\nok, then add dark mode");
  expect(t.launches).toHaveLength(1);
});
