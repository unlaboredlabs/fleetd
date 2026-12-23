import { afterEach, expect, test } from "bun:test";
import { Registry } from "../src/hub/api/registry.ts";
import { ClaudeAccountStore } from "../src/hub/claude_accounts/index.ts";
import { giveRules } from "../src/hub/projects/setups.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { AiSetupPreviewOutput, MemoryChange, MemoryGetOutput } from "../src/shared/contracts.ts";
import { MODEL_SETUPS } from "../src/shared/model_setups.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";

const owner = caller("admin", true, { personId: "p-own", name: "Own" });
const admin = caller("admin", true, { personId: "p-ada", name: "Ada" });
const original = "Never use Opus";
const rules = MODEL_SETUPS.find((s) => s.id === "openai")!.rules;

let cleanup: () => void;
afterEach(() => cleanup());

function workspace() {
  const { hub, clock, done } = testHub();
  cleanup = done;
  hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p-own', 'Own', 'owner', 0)");
  const join = () => hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p-ada', 'Ada', 'admin', 1)");
  const at = new Date(clock.ms).toISOString();
  const key = { sealedOn: [{ machineId: PROJECT.machineId, fingerprint: "ab12cd34" }], updatedAt: at, lastTest: { at, machineId: PROJECT.machineId, ok: true } };
  const accounts = new ClaudeAccountStore(hub.db);
  accounts.putOpenaiKey(key);
  accounts.putHubApi(key);
  const tools = new Registry();
  registerAll(tools);
  const call = async <T>(tool: string, input: unknown, who = owner): Promise<T> => {
    const out = await tools.call(hub, who, tool, input);
    if ("output" in out) return out.output as T;
    throw out.error.kind === "tool" ? out.error.error : new Error(out.error.kind);
  };
  const replace = async (setup = "openai", line = original) => {
    const { conflicts } = await call<AiSetupPreviewOutput>("ai_setup_preview", { setup });
    expect(conflicts.map((c) => c.text)).toEqual([line]);
    await call("ai_setup_set", { setup, replace: [conflicts[0]!.id] });
  };
  const authors = async () => (await call<MemoryGetOutput>("memory_get", { projectRef: PROJECT })).files![0]!.authors ?? [];
  return { hub, clock, join, call, replace, authors };
}

test("a setup before the first bot gives only its owner Undo for every line, even after the bot is made", async () => {
  const { hub, join, call, replace } = workspace();
  const bot = store(hub).projectGet(PROJECT)!;
  store(hub).projectRemove(PROJECT);
  const mine = (who = owner) => call<MemoryGetOutput>("memory_get", {}, who);
  const undo = ({ messageId, projectRef }: MemoryChange, who = owner) => call("memory_undo", { messageId, projectRef }, who);
  const text = `- ${original}\n`;
  await call("memory_set", { scope: "user", text });
  await replace();
  const { user, changes = [] } = await mine();
  expect(user.text).toEqual(rules.map((r) => `- ${r}\n`).join(""));
  expect(changes.map((c) => c.remembered?.text).sort()).toEqual([...rules, original].sort());
  expect(changes.filter((c) => c.remembered?.forgotten).map((c) => c.remembered?.text)).toEqual([original]);
  expect(user.notes.map((n) => n.text).sort()).toEqual([...rules].sort());
  expect(user.notes.every((n) => n.projectRef.machineId === "hosted" && n.projectRef.projectId === "workspace")).toBe(true);
  const added = changes.find((c) => !c.remembered?.forgotten)!;
  await undo(added);
  expect((await mine()).user.text).not.toContain(added.remembered!.text);

  store(hub).projectsUpsertMany(PROJECT.machineId, [bot]);
  giveRules(hub, PROJECT);
  const later = (await mine()).changes!;
  expect(later.map((c) => c.messageId)).toEqual(changes.map((c) => c.messageId));
  expect(later.filter((c) => c.remembered?.undone).map((c) => c.messageId)).toEqual([added.messageId]);
  join();
  const other = await mine(admin);
  expect(other.changes).toEqual([]);
  expect(other.user.notes).toEqual([]);
  await expect(undo(later.find((c) => c.remembered?.forgotten)!, admin)).rejects.toThrow("only they read and edit it");
  for (const change of later) if (!change.remembered?.undone) await undo(change);
  expect((await mine()).user.text).toBe(text);
});

test.each([false, true])("turning a setup off keeps the restored bot rule's original author and time (switch first: %p)", async (switchFirst) => {
  const { clock, join, call, replace, authors } = workspace();
  join();
  await call("memory_set", { scope: "project", projectRef: PROJECT, text: `- ${original}\n` }, admin);
  const before = await authors();
  expect(before).toMatchObject([{ text: original, by: { name: "Ada" }, at: new Date(clock.ms).toISOString() }]);
  clock.ms += 1000;
  await replace();
  expect((await authors()).map((a) => a.text)).toEqual([...rules]);
  if (switchFirst) await call("ai_setup_set", { setup: "claude" });
  clock.ms += 1000;
  await call("ai_setup_set", { setup: null });
  expect(await authors()).toEqual(before);
});

test("switching to a setup that repeats a replaced rule keeps its author and time through switch and off", async () => {
  const { clock, join, call, replace, authors } = workspace();
  join();
  const line = rules[0]!;
  await call("memory_set", { scope: "project", projectRef: PROJECT, text: `- ${line}\n` }, admin);
  const before = await authors();
  clock.ms += 1000;
  await replace("claude", line);
  expect((await authors()).some((a) => a.text === line)).toBe(false);
  clock.ms += 1000;
  await call("ai_setup_set", { setup: "openai" });
  const switched = await authors();
  expect(switched.filter((a) => a.text === line)).toEqual(before);
  expect(switched.filter((a) => a.text !== line).map((a) => a.by?.name)).toEqual(["Own", "Own"]);
  clock.ms += 1000;
  await call("ai_setup_set", { setup: null });
  expect(await authors()).toEqual(before);
});
