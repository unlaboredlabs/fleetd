// Leads' memory and the secret redactor (hub/redact.rs).
import { expect, test } from "bun:test";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { chat } from "../src/hub/chat/index.ts";
import { answer } from "../src/hub/memory/calls.ts";
import { Memory, projectTarget } from "../src/hub/memory/index.ts";
import { events } from "../src/hub/store/events.ts";
import type { ChatActivityEventData, MemoryChange } from "../src/shared/contracts.ts";
import type { LeadCall, LeadCaller } from "../src/hub/leads/seams.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";

const lead: LeadCaller = { projectRef: PROJECT, by: "lead:lab-a/p1", agent: { kind: "lead" } };
const remember = (hub: Parameters<typeof answer>[0], body: Record<string, unknown>) =>
  answer(hub, lead, { op: "remember", ...(body.scope === "project" ? { effect: "none" } : {}), ...body } as LeadCall);

test("replaces takes the entry's place, a secret and a missing entry are refused, and undo brings it back", async () => {
  const { hub, done } = testHub();
  const tools = new Registry();
  registerAll(tools);
  remember(hub, { scope: "project", text: "Use npm." });
  remember(hub, { scope: "project", text: "No npm: use pnpm.", replaces: "Use npm" });
  const memory = () => Memory.of(hub).read(projectTarget(PROJECT));
  expect(memory()).toBe("- No npm: use pnpm.\n");
  expect(() => remember(hub, { scope: "project", text: "x", replaces: "yarn" })).toThrow("No entry of MEMORY.md");
  expect(() => remember(hub, { scope: "project", text: "token: ghp_abcdefghijklmnopqrstuvwxyz0123456789" })).toThrow("looks like a secret");
  // Memory changes pass as transient chat.activity and live in memory_get.changes, never as persistent chat messages.
  expect(chat(hub).page(PROJECT, undefined, undefined, 50).messages).toEqual([]);
  const activity = () =>
    events(hub)
      .page(0, ["chat.activity"])
      .events.map((e) => e.data as ChatActivityEventData);
  expect(activity().map((a) => a.label)).toEqual(["Remembered: Use npm.", "Remembered: No npm: use pnpm."]);
  const got = (await tools.call(hub, caller("read", true), "memory_get", { projectRef: PROJECT })) as { output: { changes?: MemoryChange[] } };
  const changes = got.output.changes ?? [];
  expect(changes.map((c) => c.text)).toEqual(["Remembered: No npm: use pnpm.", "Remembered: Use npm."]);
  const undo = { projectRef: PROJECT, messageId: changes[0]!.messageId };
  expect(await tools.call(hub, caller("operate"), "memory_undo", undo)).toMatchObject({ error: { error: { code: "forbidden" } } });
  expect(await tools.call(hub, caller("operate", true), "memory_undo", undo)).toEqual({ output: { ok: true } });
  expect(memory()).toBe("- Use npm.\n");
  const after = (await tools.call(hub, caller("read", true), "memory_get", { projectRef: PROJECT })) as { output: { changes?: MemoryChange[] } };
  expect(after.output.changes?.find((c) => c.messageId === undo.messageId)?.remembered?.undone).toBe(true);
  expect(activity().at(-1)).toMatchObject({ memoryId: undo.messageId, undone: true });
  done();
});

test("a write past a cap is refused whole", () => {
  const { hub, done } = testHub();
  hub.db.conn.query("INSERT INTO memory_settings (key, value) VALUES ('index', 1000)").run();
  remember(hub, { scope: "project", text: "a".repeat(900) });
  expect(() => remember(hub, { scope: "project", text: "b".repeat(200) })).toThrow("past its cap of 1000");
  expect(Memory.of(hub).read(projectTarget(PROJECT))).toBe(`- ${"a".repeat(900)}\n`);
  done();
});

test("memory_get shows the caller's own memory and the bot's files", async () => {
  const { hub, done } = testHub();
  const tools = new Registry();
  registerAll(tools);
  remember(hub, { scope: "user", text: "Prefers short answers." });
  remember(hub, { scope: "project", topic: "deploys", text: "Staging first." });
  const out = (await tools.call(hub, caller("read", true), "memory_get", { projectRef: PROJECT })) as {
    output: { user: { text: string }; files: { topic?: string; text: string; notes: unknown[] }[] };
  };
  expect(out.output.user.text).toBe("- Prefers short answers.\n");
  expect(out.output.files.map((f) => f.topic ?? "MEMORY.md")).toEqual(["MEMORY.md", "deploys"]);
  expect(out.output.files[1]?.notes.length).toBe(1);
  done();
});
