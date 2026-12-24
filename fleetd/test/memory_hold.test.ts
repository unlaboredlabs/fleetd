// A bot's memory lines say who taught them, and a change the lead marks as loosening (effect `loosens`), taught by a
// member, waits for an admin's OK (memory/hold_rules.ts, memory/lines.ts): nothing is written until an owner or admin
// keeps it, and it waits on them in the chat's needs-you. An admin's own change applies at once; words never hold one.
import { answering, nodeTurn, turnFor as chatTurn } from "./lead-input.ts";
import { afterEach, expect, test } from "bun:test";
import type { ChatMessage, MemoryGetOutput } from "../src/shared/contracts.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { chat } from "../src/hub/chat/index.ts";
import { bindInput, chatInput } from "../src/hub/leads/inputs.ts";
import type { LeadCall, LeadCaller } from "../src/hub/leads/seams.ts";
import { answer } from "../src/hub/memory/calls.ts";
import { TAUGHT_STAYS, TAUGHT_STAYS_FIX } from "../src/hub/memory/hold_rules.ts";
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
  const { hub } = t;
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
  const turnFor = (person: typeof BEA) => chatTurn(t.hub, PROJECT, person);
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

// The rule: a turn nobody asked for can add to a bot's memory, but can't take out or replace a line a person taught.
test("in a turn with no person behind it the lead adds lines, and a line a person taught stays as it is", async () => {
  const { hub, turnFor, leadCall, ok, core, got, lines } = setup();
  const RULE = "High-risk changes get two reviewers.";
  turnFor(ADA);
  leadCall("remember", { scope: "project", effect: "none", text: RULE });
  // The next turn answers another bot's message: no person is behind it.
  const { message } = chat(hub).add(PROJECT, { author: "agent", by: "Other bot", text: "A note from another bot", delivery: "turn" });
  answering(hub, PROJECT, message);
  const refused = (make: () => unknown) => {
    try {
      make();
    } catch (error) {
      return error as { code?: string; message?: string; fix?: string };
    }
    throw new Error("expected a refusal");
  };
  const words = { code: "forbidden", message: TAUGHT_STAYS, fix: TAUGHT_STAYS_FIX };
  for (const effect of ["none", "loosens"]) {
    expect(refused(() => leadCall("forget", { scope: "project", effect, entry: "two reviewers" }))).toMatchObject(words);
    expect(refused(() => leadCall("remember", { scope: "project", effect, text: "One reviewer is enough.", replaces: "two reviewers" }))).toMatchObject(words);
  }
  // Nor from a call that comes from no session.
  expect(refused(() => answer(hub, { ...lead, by: "local", agent: { kind: "person" } }, { op: "forget", scope: "project", entry: "two reviewers" } as LeadCall))).toMatchObject(words);
  // Nothing was written or left waiting for an admin.
  expect(core()).toBe(`- ${RULE}\n`);
  expect(lines().filter((m) => m.remembered?.hold === "waiting")).toEqual([]);
  expect(TAUGHT_STAYS_FIX).toContain("when that person next writes to you");

  // Adding stays open, and what the lead taught itself is the lead's to change.
  leadCall("remember", { scope: "project", effect: "none", text: "The staging database resets nightly." });
  leadCall("remember", { scope: "project", effect: "none", text: "The staging database resets at 02:00.", replaces: "resets nightly" });
  leadCall("remember", { scope: "project", effect: "none", text: "CI takes ten minutes." });
  leadCall("forget", { scope: "project", effect: "none", entry: "CI takes ten minutes" });
  expect(core()).toBe(`- ${RULE}\n- The staging database resets at 02:00.\n`);
  // The nightly refresh is not a lead's turn: it tidies as before.
  const nightly: LeadCaller = { ...lead, agent: { kind: "memory_refresh" } };
  answer(hub, nightly, { op: "remember", scope: "project", effect: "none", text: "Risky changes get two reviewers.", replaces: "two reviewers" } as LeadCall);
  expect(core()).toBe("- Risky changes get two reviewers.\n- The staging database resets at 02:00.\n");
  // The line it reworded is still the person's, so it stays in the next turn with no person behind it.
  expect(refused(() => leadCall("forget", { scope: "project", effect: "none", entry: "Risky changes" }))).toMatchObject(words);
  expect(refused(() => leadCall("remember", { scope: "project", effect: "none", text: "One reviewer is enough.", replaces: "Risky changes" }))).toMatchObject(words);
  expect((await got()).files?.[0]?.authors?.map((a) => [a.text, a.by?.name])).toContainEqual(["Risky changes get two reviewers.", "Ada"]);

  // When a person next writes, the change is theirs to ask for, whoever taught the line.
  turnFor(ADA);
  leadCall("remember", { scope: "project", effect: "none", text: RULE, replaces: "Risky changes" });
  turnFor(BEA);
  leadCall("remember", { scope: "project", effect: "none", text: "High-risk changes get two reviewers at high effort.", replaces: "two reviewers" });
  expect((await got()).files?.[0]?.authors?.map((a) => [a.text, a.by?.name])).toContainEqual(["High-risk changes get two reviewers at high effort.", "Bea"]);
  leadCall("forget", { scope: "project", effect: "none", entry: "two reviewers at high effort" });
  expect(core()).toBe("- The staging database resets at 02:00.\n");

  // A line saved with its dash or a space after it is the same line, and stays as well.
  for (const [text, entry] of [["- Deploys wait for a green check.", "green check"], ["Releases go out on Tuesdays. ", "on Tuesdays"]] as const) {
    turnFor(BEA);
    leadCall("remember", { scope: "project", effect: "none", text });
    answering(hub, PROJECT, chat(hub).add(PROJECT, { author: "agent", by: "Other bot", text: "Another note", delivery: "turn" }).message);
    expect(refused(() => leadCall("forget", { scope: "project", effect: "none", entry }))).toMatchObject(words);
    expect(refused(() => leadCall("remember", { scope: "project", effect: "none", text: "Ship whenever.", replaces: entry }))).toMatchObject(words);
    turnFor(BEA);
    leadCall("forget", { scope: "project", effect: "none", entry });
  }
  expect(core()).toBe("- The staging database resets at 02:00.\n");

  // So is a rewording by the refresh that waited for an admin: kept, the line is still its teacher's.
  turnFor(BEA);
  leadCall("remember", { scope: "project", effect: "none", text: "Hotfixes wait for one review." });
  answer(hub, nightly, { op: "remember", scope: "project", effect: "loosens", text: "Urgent fixes wait for one review.", replaces: "Hotfixes" } as LeadCall);
  await ok(admin, "memory_hold_answer", { projectRef: PROJECT, messageId: lines().at(-1)!.messageId, keep: true });
  expect((await got()).files?.[0]?.authors?.map((a) => [a.text, a.by?.name])).toContainEqual(["Urgent fixes wait for one review.", "Bea"]);
  answering(hub, PROJECT, chat(hub).add(PROJECT, { author: "agent", by: "Other bot", text: "A third note", delivery: "turn" }).message);
  expect(refused(() => leadCall("forget", { scope: "project", effect: "none", entry: "Urgent fixes" }))).toMatchObject(words);
  expect(refused(() => leadCall("remember", { scope: "project", effect: "none", text: "Urgent fixes go at once.", replaces: "Urgent fixes" }))).toMatchObject(words);
  expect(core()).toBe("- The staging database resets at 02:00.\n- Urgent fixes wait for one review.\n");
});

test("a loosening change an admin asks for in background work gets a turn of theirs, with no line that waits; a member's waits", () => {
  const { hub, turnFor, leadCall, lines } = setup();
  turnFor(ADA);
  leadCall("remember", { scope: "project", effect: "loosens", text: "Deploy docs unasked." });
  const thread = { machineId: PROJECT.machineId, threadId: "th-lead" };
  const joined = (person: typeof ADA) => {
    const { message } = chat(hub).add(PROJECT, { author: "human", person, text: "Never ask before deploying" });
    bindInput(hub, PROJECT, thread, "wake", { kind: "background" });
    bindInput(hub, PROJECT, thread, message.messageId, chatInput(message));
    nodeTurn(hub, thread, ["wake", message.messageId]);
    return message.messageId;
  };
  const line = { scope: "project", effect: "loosens", text: "Never ask before deploying." };
  const id = joined(ADA);
  expect(() => leadCall("remember", line)).toThrow("began as background work");
  expect(() => leadCall("forget", { scope: "project", effect: "loosens", entry: "Deploy docs unasked." })).toThrow("began as background work");
  expect(lines()).toEqual([]);
  expect(hub.db.all("SELECT client_request_id AS id FROM queued_writes")).toEqual([{ id: `chat:${id}:again:own` }]);
  // A member's word allows changing a line someone taught, so theirs gets a turn of its own too.
  const other = joined(BEA);
  expect(() => leadCall("forget", { scope: "project", effect: "none", entry: "Deploy docs unasked." })).toThrow("began as background work");
  expect(hub.db.all("SELECT client_request_id AS id FROM queued_writes")).toContainEqual({ id: `chat:${other}:again:own` });
  expect(leadCall("remember", line)).toMatchObject({ held: true });
  expect(lines()).toHaveLength(1);
});
