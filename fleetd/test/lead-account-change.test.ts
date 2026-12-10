// A bot made before its team had a Claude account (a new cloud team on fleetd's computers, or a hub before its API key):
// its lead's thread launched on no account. The key saved afterwards reaches that bot at its next turn, a fresh session
// on the key keeping its chat, with no remake and no Restart lead (G1, W890); one refused for its sign-in carries on by
// itself once the key is saved. Fake ports: no node.
import { afterEach, expect, test } from "bun:test";
import { Registry } from "../src/hub/api/registry.ts";
import { registerLeadCalls } from "../src/hub/chat/calls.ts";
import { chat } from "../src/hub/chat/index.ts";
import { forLead, isRefusal } from "../src/hub/claude_accounts/index.ts";
import { accounts } from "../src/hub/claude_accounts/tools.ts";
import { leads } from "../src/hub/leads/index.ts";
import { start } from "../src/hub/leads/loops.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { type SendOpts, WriteQueue } from "../src/hub/queue/index.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { isoMs } from "../src/hub/store/time.ts";
import type { ProjectRef } from "../src/shared/contracts.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";
import { quickWakes } from "./quick_wakes.ts";

const ADMIN = caller("admin", true, { personId: "p_ada", name: "Ada" });

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0).reverse()) done();
});

function withLead(r: ProjectRef) {
  const t = testHub();
  cleanups.push(t.done);
  quickWakes(t.hub);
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
  // The real port's account (leads/wiring.ts), recorded per thread as the executor's launch does.
  Object.assign(leadWiring(t.hub).ports, {
    isOnline: () => true,
    launch: async (m: string, input: { prompt: string; projectId: string }) => {
      launches.push(input.prompt);
      const threadId = `lead-${launches.length}`;
      const account = forLead(t.hub.db, () => "runs", { machineId: m, projectId: input.projectId });
      if (isRefusal(account)) throw new Error(account.message);
      if (account !== undefined) accounts(t.hub).setThreadAccount(m, threadId, account);
      return threadId;
    },
  });
  registerLeadCalls(t.hub);
  const tools = new Registry();
  registerAll(tools);
  const call = async (tool: string, input: unknown) => {
    const out = (await tools.call(t.hub, ADMIN, tool, input)) as { output?: any; error?: { kind: string; error?: Error; message?: string } };
    if (out.error) throw new Error(out.error.error?.message ?? out.error.message ?? out.error.kind);
    return out.output;
  };
  const lead = () => leads(t.hub).records.leadGet(r)!;
  /** The lead's thread as its node reports it once its turn ended: idle, or failed (a turn Claude refused). */
  const idle = (status: "idle" | "failed" = "idle") => {
    const now = isoMs(t.hub.clock.now());
    store(t.hub).threadUpsert({
      thread: { machineId: r.machineId, threadId: lead().threadId, projectId: r.projectId, title: "lead", status, headline: "", latestMessageTail: "", lastProgressAt: now, stale: false, asOf: now } as never,
    });
  };
  /** The hub's API key saved, held where the bot runs (claude_hub_api_set's record, the seal relayed). */
  const saveKey = () => {
    accounts(t.hub).putHubApi({ sealedOn: [{ machineId: r.machineId, fingerprint: "sha256:aa" } as never], updatedAt: isoMs(t.hub.clock.now()) });
  };
  const runsOn = () => accounts(t.hub).threadAccount(r.machineId, lead().threadId);
  let n = 0;
  const say = (text: string) => call("chat_send", { projectRef: r, text, clientRequestId: `c${++n}` });
  const lines = () => chat(t.hub).page(r, undefined, undefined, 50).messages.filter((m) => m.author === "system").map((m) => m.text);
  return { ...t, launches, sends, call, idle, saveKey, runsOn, say, lines, lead };
}

test("a key saved after a bot was made reaches its lead's next turn in a fresh session on the key, keeping its chat", async () => {
  const t = withLead(PROJECT);
  await t.say("hello");
  expect(t.launches.length).toBe(1);
  // Made before the team had an account: the machine's own login.
  expect(t.runsOn()).toBeUndefined();
  chat(t.hub).add(PROJECT, { author: "lead", text: "Hi: what shall we build?" });
  t.idle();
  t.saveKey();
  await t.say("add dark mode");
  // No remake, no Restart lead: the message starts a fresh session on the key, carrying the chat on.
  expect(t.launches.length).toBe(2);
  expect(t.sends).toEqual([]);
  expect(t.launches[1]).toContain("add dark mode");
  expect(t.launches[1]).toContain("Hi: what shall we build?");
  expect(t.runsOn()).toEqual({ kind: "hub" });
  // On the key now: the next message goes into the same session.
  t.idle();
  await t.say("and a toggle");
  expect(t.launches.length).toBe(2);
  expect(t.sends.length).toBe(1);
  // Removed: the lead's next turn leaves the key it no longer has.
  accounts(t.hub).removeHubApi();
  t.idle();
  await t.say("still there?");
  expect(t.launches.length).toBe(3);
  expect(t.runsOn()).toBeUndefined();
});

test("a lead on its owner's Google sign-in moves to the workspace's Gemini key at its next turn once the sign-in is removed", async () => {
  const t = withLead(PROJECT);
  await t.say("hello");
  expect(t.launches.length).toBe(1);
  const thread = () => ({ machineId: PROJECT.machineId, threadId: t.lead().threadId });
  // On Antigravity, on the owner's own Google sign-in, as the launch recorded it.
  const onGemini = () => {
    const now = isoMs(t.hub.clock.now());
    store(t.hub).threadUpsert({
      thread: { ...thread(), projectId: PROJECT.projectId, title: "lead", status: "idle", model: "gemini-4-argon", headline: "", latestMessageTail: "", lastProgressAt: now, stale: false, asOf: now } as never,
    });
  };
  accounts(t.hub).setThreadAccountKey(PROJECT.machineId, t.lead().threadId, "google:p_bbbbbbbb");
  onGemini();
  await t.say("and this");
  // Nothing moved: the same session.
  expect(t.launches.length).toBe(1);
  // The owner removed their sign-in and the workspace's Gemini key is saved where the bot runs.
  accounts(t.hub).putGeminiKey({ sealedOn: [{ machineId: PROJECT.machineId, fingerprint: "sha256:bb" } as never], updatedAt: isoMs(t.hub.clock.now()) });
  onGemini();
  await t.say("still there?");
  expect(t.launches.length).toBe(2);
  expect(t.launches[1]).toContain("still there?");
});
