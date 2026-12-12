// A person's own memory: its topic files, the tidy that runs once a night after the bots' refreshes and soon after a
// write past a cap, the one line it posts and its exact Undo (src/hub/memory/tidy.ts, index.ts, calls.ts, tools.ts).
// The sessions are fakes: a launcher of the test's own, a fresh home under $TMPDIR, a fake clock.
import { turnFor as chatTurn } from "./lead-input.ts";
import { afterEach, expect, test } from "bun:test";
import type { Hub } from "../src/hub/api/hub.ts";
import type { Registry } from "../src/hub/api/registry.ts";
import { chat } from "../src/hub/chat/index.ts";
import { decisions } from "../src/hub/ledger/decisions.ts";
import { answer } from "../src/hub/memory/calls.ts";
import { Memory, userTarget } from "../src/hub/memory/index.ts";
import { refreshPorts, tick as refreshTick } from "../src/hub/memory/refresh.ts";
import { tick } from "../src/hub/memory/tidy.ts";
import { register } from "../src/hub/memory/tools.ts";
import { checkCall } from "../src/hub/lead_calls/policy.ts";
import type { LaunchInput } from "../src/hub/executor/sessions.ts";
import type { LeadCall } from "../src/hub/leads/seams.ts";
import { events } from "../src/hub/store/events.ts";
import { isoMs } from "../src/hub/store/time.ts";
import type { ChatMessage } from "../src/shared/contracts.ts";
import { CAP_ALLOWED_ONLY } from "../src/shared/node_link.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";

/** 2026-10-27 04:10 UTC: ten minutes into the night's window. */
const NIGHT_MS = 1_793_074_200_000;
const ADA = { personId: "pe_ada00001", name: "Ada" };
const BEN = { personId: "pe_ben00001", name: "Ben" };

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
});

/** A hub at NIGHT_MS in UTC with Ada (and Ben, with `both`), its node linked, and a launcher that records each start. */
function setup(both = false) {
  const t = testHub(NIGHT_MS);
  cleanup = t.done;
  const hub = t.hub;
  decisions(hub).record({ key: "policy.tz", scope: { kind: "global" }, value: "UTC" }, { source: "human", by: "human:desk" });
  for (const p of both ? [ADA, BEN] : [ADA]) {
    hub.db.conn.query("INSERT INTO people (person_id, name, role, created_ms) VALUES (?, ?, 'owner', 0)").run(p.personId, p.name);
  }
  const launches: LaunchInput[] = [];
  Object.assign(refreshPorts(hub), {
    launcher: {
      async launch(_m: string, input: LaunchInput) {
        launches.push(input);
        return `session-${launches.length}`;
      },
      async stop() {},
    },
    can: (_m: string, cap: string) => cap === CAP_ALLOWED_ONLY,
    lacks: (_m: string, cap: string) => cap !== CAP_ALLOWED_ONLY,
  });
  const tools = new Map<string, (hub: Hub, c: unknown, input: unknown) => unknown>();
  register({ add: (n: string, h: never) => tools.set(n, h) } as unknown as Registry);
  const ada = caller("operate", true, ADA);
  const tool = (name: string, input: unknown, as: unknown = ada) => tools.get(name)!(hub, as, input) as Record<string, unknown>;
  return { ...t, launches, tool };
}

const mine = (hub: Hub, topic?: string) => Memory.of(hub).read(userTarget(ADA.personId, topic));
const put = (hub: Hub, text: string, topic?: string) => Memory.of(hub).set(userTarget(ADA.personId, topic), text);

const says = (hub: Hub, who: typeof ADA, text: string) => chat(hub).add(PROJECT, { author: "human", text, person: who });

/** A call of Ada's tidy session, as the hub takes it from its caller. */
const tidyCall = (hub: Hub, op: string, args: Record<string, unknown>) => {
  const agent = { kind: "memory_refresh" as const, person: ADA.personId };
  const call = { op, ...args } as LeadCall;
  checkCall(agent, call);
  return answer(hub, { projectRef: PROJECT, by: "fleetd:memory-tidy", agent }, call);
};

/** A call of a lead answering Ada, the hub's one person. */
const leadCall = (hub: Hub, op: string, args: Record<string, unknown>) =>
  answer(hub, { projectRef: PROJECT, by: `lead:${PROJECT.machineId}/${PROJECT.projectId}`, agent: { kind: "lead" } }, { op, ...args } as LeadCall);

function complete(hub: Hub, thread: string): void {
  events(hub).append({ at: isoMs(hub.clock.now()), type: "thread.completed", machineId: PROJECT.machineId, projectId: PROJECT.projectId, threadId: thread, summary: "completed", data: { threadId: thread } });
}

/** The night's bot refresh and the tidy after it: the bot's session starts, ends, then Ada's tidy starts. */
async function toTheTidy(hub: Hub, launches: LaunchInput[]): Promise<LaunchInput> {
  await refreshTick(hub);
  await tick(hub);
  expect(launches.map((l) => l.title)).toEqual(["fleetd memory refresh: Shop"]);
  complete(hub, "session-1");
  await refreshTick(hub);
  await tick(hub);
  expect(launches.length).toBe(2);
  return launches[1] as LaunchInput;
}

test("Undo all of a tidy goes item by item when something else wrote the memory while it ran, and keeps that", async () => {
  const { hub, launches, tool } = setup();
  put(hub, "- Use npm.\n- Prefers tabs.\n");
  says(hub, ADA, "pnpm, not npm.");
  await toTheTidy(hub, launches);
  tidyCall(hub, "remember", { scope: "user", text: "pnpm, never npm.", replaces: "Use npm." });
  // Meanwhile a lead remembers a rule for Ada in her chat.
  chatTurn(hub, PROJECT, ADA);
  leadCall(hub, "remember", { scope: "user", text: "Short commits." });
  complete(hub, "session-2");
  await tick(hub);
  const line = tool("memory_get", {}).tidied as ChatMessage;
  tool("memory_undo", { projectRef: PROJECT, messageId: line.messageId });
  expect(mine(hub)).toBe("- Use npm.\n- Prefers tabs.\n- Short commits.\n");
});

test("Undo all puts the person's memory back exactly as the tidy found it, and the Memory page shows the line", async () => {
  const { hub, launches, tool } = setup();
  const core = "- Keep answers short.\n- Use npm.\n- Prefers tabs.\n- Long release steps: tag, build, notarize, upload.\n";
  put(hub, core);
  says(hub, ADA, "pnpm, not npm.");
  await toTheTidy(hub, launches);
  tidyCall(hub, "remember", { scope: "user", text: "pnpm, never npm.", replaces: "Use npm." });
  tidyCall(hub, "remember", { scope: "user", topic: "release", text: "Long release steps: tag, build, notarize, upload." });
  tidyCall(hub, "forget", { scope: "user", entry: "Long release steps", reason: "moved to topic release" });
  complete(hub, "session-2");
  await tick(hub);
  expect(mine(hub)).toBe("- Keep answers short.\n- pnpm, never npm.\n- Prefers tabs.\n- [release](release.md)\n");

  const page = tool("memory_get", {});
  const line = page.tidied as ChatMessage;
  expect(line.text).toBe("Memory refreshed: +1 ~1 −1");
  // Only Ada undoes her tidy.
  expect(() => tool("memory_undo", { projectRef: PROJECT, messageId: line.messageId }, caller("operate", true, BEN))).toThrow("only they read and edit it");
  tool("memory_undo", { projectRef: PROJECT, messageId: line.messageId });
  // Byte for byte, the moved entry back in its place and the topic gone, not appended at the end.
  expect(mine(hub)).toBe(core);
  expect(mine(hub, "release")).toBe("");
  expect(Memory.of(hub).topicsOf(userTarget(ADA.personId))).toEqual([]);
  const after = (tool("memory_get", {}).tidied as ChatMessage).memoryRefreshed!;
  expect(after.items.every((i) => i.undone === true)).toBe(true);
  expect(tool("memory_undo", { projectRef: PROJECT, messageId: line.messageId }).next).toBe("Already undone.");
});
