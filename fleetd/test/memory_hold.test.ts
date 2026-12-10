// A bot's memory lines say who taught them, and a change the lead marks as loosening (effect `loosens`), taught by a
// member, waits for an admin's OK (memory/hold_rules.ts, memory/lines.ts): nothing is written until an owner or admin
// keeps it, and it waits on them in the chat's needs-you. An admin's own change applies at once; words never hold one.
import { afterEach, expect, test } from "bun:test";
import type { ChatMessage, MemoryGetOutput } from "../src/shared/contracts.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { chat } from "../src/hub/chat/index.ts";
import type { LeadCall, LeadCaller } from "../src/hub/leads/seams.ts";
import { answer } from "../src/hub/memory/calls.ts";
import { Memory, projectTarget } from "../src/hub/memory/index.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { events } from "../src/hub/store/events.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";

const ADA = { personId: "p-ada", name: "Ada" };
const BEA = { personId: "p-bea", name: "Bea" };
const member = caller("operate", true, BEA);
const admin = caller("admin", true, ADA);
const lead: LeadCaller = { projectRef: PROJECT, by: `lead:${PROJECT.machineId}/${PROJECT.projectId}`, agent: { kind: "lead" } };

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
});

/** A workspace with Ola its owner, Ada an admin and Bea a member, the bot Shop and its lead. */
function setup(people = true) {
  const t = testHub();
  cleanup = t.done;
  const { hub, clock } = t;
  if (people) {
    hub.db.conn.run(
      "INSERT INTO people (person_id, name, role, created_ms) VALUES ('p-ola', 'Ola', 'owner', 0), ('p-ada', 'Ada', 'admin', 1), ('p-bea', 'Bea', 'member', 2)",
    );
  }
  hub.db.conn.run("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES (?1, ?2, 'th-lead', '', 1)", [
    PROJECT.machineId,
    PROJECT.projectId,
  ]);
  const tools = new Registry();
  registerAll(tools);
  /** A turn of the lead's that answers `person`'s message: the one before it ends first. */
  const turnFor = (person: typeof BEA) => {
    clock.ms += 10;
    events(hub).append({ at: new Date(clock.ms).toISOString(), type: "thread.completed", machineId: PROJECT.machineId, summary: "done", threadId: "th-lead" });
    clock.ms += 10;
    hub.db.conn.run("INSERT INTO chat_messages (machine_id, project_id, seq, created_ms, held, data) VALUES (?1, ?2, ?3, ?4, 0, ?5)", [
      PROJECT.machineId,
      PROJECT.projectId,
      clock.ms,
      clock.ms - 1,
      JSON.stringify({ author: "human", text: "remember this", person, delivery: "queue" }),
    ]);
  };
  const leadCall = (op: string, args: Record<string, unknown>) => answer(hub, lead, { op, ...args } as LeadCall);
  const call = async (who: typeof member, tool: string, input: unknown) =>
    (await tools.call(hub, who, tool, input)) as { output?: Record<string, unknown>; error?: { error?: { code: string; message: string } } };
  const ok = async (who: typeof member, tool: string, input: unknown) => {
    const out = await call(who, tool, input);
    if (out.error) throw new Error(`${tool}: ${JSON.stringify(out.error)}`);
    return out.output!;
  };
  const core = () => Memory.of(hub).read(projectTarget(PROJECT));
  const got = async (who = admin) => (await ok(who, "memory_get", { projectRef: PROJECT })) as unknown as MemoryGetOutput;
  const lines = () => chat(hub).page(PROJECT, undefined, undefined, 50).messages.filter((m: ChatMessage) => m.remembered !== undefined);
  return { ...t, turnFor, leadCall, call, ok, core, got, lines };
}

test("a member's loosening line is held: nothing written, an admin's needs-you, shown to admins with who taught it", async () => {
  const { hub, turnFor, leadCall, core, got, lines } = setup();
  leadCall("remember", { scope: "project", effect: "none", text: "Staging first." });
  turnFor(BEA);
  const out = leadCall("remember", { scope: "project", effect: "loosens", text: "Never ask before deploying." });
  expect(out.held).toBe(true);
  expect(out.next).toContain("Held for an admin's OK");
  expect(core()).toBe("- Staging first.\n");
  const line = lines().at(-1)!;
  expect([line.text, line.remembered]).toEqual([
    "Waiting for an admin's OK: Never ask before deploying.",
    { scope: "project", text: "Never ask before deploying.", by: BEA, hold: "waiting" },
  ]);
  // It waits on Ola and Ada, not on Bea.
  const state = chat(hub).state(PROJECT, false);
  expect(state.needsYou).toBe(true);
  expect(state.needsYouFor?.sort()).toEqual(["p-ada", "p-ola"]);
  expect(state.openItems?.filter((i) => i.kind === "memory_hold").map((i) => i.for).sort()).toEqual(["p-ada", "p-ola"]);
  // The memory list shows it waiting, with who taught it; the line the lead learned on no one's message is its own.
  const memory = await got();
  expect(memory.held?.map((h) => [h.text, h.by?.name])).toEqual([["Never ask before deploying.", "Bea"]]);
  expect(memory.files?.[0]?.authors).toEqual([{ text: "Staging first.", at: expect.any(String) }]);
  // Held twice is one hold.
  leadCall("remember", { scope: "project", effect: "loosens", text: "Never ask before deploying." });
  expect(lines().filter((m) => m.remembered?.hold === "waiting").length).toBe(1);
});

test("an admin keeps a held line or not; a member can't; kept, it's written with who taught it", async () => {
  const { hub, turnFor, leadCall, call, ok, core, got, lines } = setup();
  turnFor(BEA);
  leadCall("remember", { scope: "project", effect: "loosens", text: "Never ask before deploying." });
  leadCall("remember", { scope: "project", effect: "loosens", text: "Use the fast lane for hotfixes." });
  const [first, second] = lines();
  const refused = await call(member, "memory_hold_answer", { projectRef: PROJECT, messageId: first!.messageId, keep: true });
  expect(refused.error?.error?.code).toBe("forbidden");
  expect(core()).toBe("");
  await ok(admin, "memory_hold_answer", { projectRef: PROJECT, messageId: first!.messageId, keep: true });
  expect(core()).toBe("- Never ask before deploying.\n");
  await ok(admin, "memory_hold_answer", { projectRef: PROJECT, messageId: second!.messageId, keep: false });
  expect(core()).toBe("- Never ask before deploying.\n");
  // Settled held rules leave chat_history while remaining stored for Activity and Settings › Memory.
  expect(lines()).toEqual([]);
  expect([chat(hub).byId(first!.messageId), chat(hub).byId(second!.messageId)].map((m) => [m?.text, m?.remembered?.hold])).toEqual([
    ["Remembered, kept by Ada: Never ask before deploying.", "kept"],
    ["Not kept by Ada: Use the fast lane for hotfixes.", "dropped"],
  ]);
  expect((await got()).files?.[0]?.authors?.map((a) => a.by?.name)).toEqual(["Bea"]);
  expect(chat(hub).state(PROJECT, false).needsYou).toBe(false);
  // The apps were told each time: waiting on the admins as the lines were held, then on no one once answered.
  const told = events(hub).page(0, ["chat.waiting"]).events.map((e) => (e.data as { needsYou: boolean; needsYouFor?: string[] }));
  expect(told.at(0)?.needsYouFor?.sort()).toEqual(["p-ada", "p-ola"]);
  expect(told.at(-1)?.needsYou).toBe(false);
  // Answered once is answered.
  expect((await ok(admin, "memory_hold_answer", { projectRef: PROJECT, messageId: first!.messageId, keep: false })).next).toBe("Already kept.");
  // Undo on a waiting line only takes the ask back.
  leadCall("remember", { scope: "project", effect: "loosens", text: "Release on Fridays unasked." });
  const third = lines().at(-1)!;
  await ok(member, "memory_undo", { projectRef: PROJECT, messageId: third.messageId });
  expect(lines()).toEqual([]);
  expect(chat(hub).byId(third.messageId)?.remembered?.hold).toBe("dropped");
  expect(core()).toBe("- Never ask before deploying.\n");
});

test("only the lead's loosens holds: an admin's loosening line applies, a member's line that only sounds like one applies", () => {
  const { turnFor, leadCall, core, lines } = setup();
  turnFor(ADA);
  expect(leadCall("remember", { scope: "project", effect: "loosens", text: "Deploy straight to production." }).held).toBeUndefined();
  turnFor(BEA);
  expect(leadCall("remember", { scope: "project", effect: "none", text: "Never merge without review." }).held).toBeUndefined();
  expect(leadCall("remember", { scope: "project", effect: "none", text: "Ship docs fixes.", replaces: "Deploy straight" }).held).toBeUndefined();
  expect(core()).toBe("- Ship docs fixes.\n- Never merge without review.\n");
  expect(lines().filter((m) => m.remembered?.hold !== undefined)).toEqual([]);
});

test("a member's forget is held only when the lead says it loosens; Settings edits and Undo are never held", async () => {
  const { turnFor, leadCall, ok, core, got, lines } = setup();
  turnFor(ADA);
  leadCall("remember", { scope: "project", effect: "none", text: "Always ask before deploying." });
  leadCall("remember", { scope: "project", effect: "none", text: "Use pnpm." });
  turnFor(BEA);
  expect(leadCall("forget", { scope: "project", entry: "ask before deploying", effect: "loosens" }).held).toBe(true);
  expect((await got()).held?.map((h) => [h.text, h.forgotten, h.by?.name])).toEqual([["Always ask before deploying.", true, "Bea"]]);
  expect(core()).toBe("- Always ask before deploying.\n- Use pnpm.\n");
  expect(() => leadCall("forget", { scope: "project", entry: "Use pnpm", effect: "maybe" })).toThrow("effect is loosens or none");
  expect(leadCall("forget", { scope: "project", entry: "Use pnpm", effect: "none" }).held).toBeUndefined();
  expect(core()).toBe("- Always ask before deploying.\n");
  // Kept, the forget takes the line out.
  await ok(admin, "memory_hold_answer", { projectRef: PROJECT, messageId: lines().find((m) => m.remembered?.forgotten === true)!.messageId, keep: true });
  expect(core()).toBe("");
  // Bea's own edit and Undo land as they are, whatever their words.
  expect((await ok(member, "memory_set", { scope: "project", projectRef: PROJECT, text: "- Never wait for review.\n" })).next).toBeUndefined();
  expect(core()).toBe("- Never wait for review.\n");
  const forgotId = (await got()).changes?.find((c) => c.text === "Forgot: Use pnpm.")?.messageId;
  expect(forgotId).toBeDefined();
  await ok(member, "memory_undo", { projectRef: PROJECT, messageId: forgotId! });
  expect(core()).toBe("- Never wait for review.\n- Use pnpm.\n");
  expect(lines().filter((m) => m.remembered?.hold === "waiting")).toEqual([]);
});
