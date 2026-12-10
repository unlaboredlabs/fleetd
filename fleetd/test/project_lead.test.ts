// A project's lead calls and what the hub keeps of it: reading back through its chat (recall_tests.rs), its confirm step,
// its purchases and card (purchases.rs), the erase of a deleted one (inbox/tests.rs), and the hooks approvals reaches.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProjectRef } from "../src/shared/contracts.ts";
import { ToolError } from "../src/shared/errors.ts";
import { CAP_NO_ASK_FILL } from "../src/shared/node_link.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { chat } from "../src/hub/chat/index.ts";
import type { CallerAgent, LeadCaller } from "../src/hub/lead_calls/types.ts";
import { link } from "../src/hub/link/server.ts";
import * as erase from "../src/hub/project_lead/erase.ts";
import * as purchases from "../src/hub/project_lead/purchases.ts";
import * as recall from "../src/hub/project_lead/recall.ts";
import * as kept from "../src/hub/project_lead/store.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { tempHome } from "./helpers.ts";
import { AT, key, kit, project } from "./work-kit.ts";

const ref = (projectId: string): ProjectRef => ({ machineId: "devbox", projectId });
const lead = (r: ProjectRef, agent: CallerAgent = { kind: "lead" }): LeadCaller => ({ projectRef: r, by: `lead:devbox/${r.projectId}`, agent });

function setup() {
  const k = kit();
  for (const id of ["inbox", "work", "storefront"]) project(k.hub, ref(id));
  return k;
}

const say = (hub: Hub, r: ProjectRef, author: "human" | "lead", text: string, at: string) =>
  chat(hub).add(r, { author, text, createdMs: Date.parse(at) }).message.messageId;

/** The call's result, or its refusal's code and message. */
async function call(f: () => unknown): Promise<Record<string, any> | [string, string]> {
  try {
    return (await f()) as Record<string, any>;
  } catch (error) {
    if (error instanceof ToolError) return [error.code, error.message + (error.fix ? ` ${error.fix}` : "")];
    throw error;
  }
}
const recalled = (hub: Hub, r: ProjectRef, c: Record<string, unknown>, agent?: CallerAgent) =>
  call(() => recall.answer(hub, lead(r, agent), c as never));
const ids = (out: Record<string, any> | [string, string]) => (out as { messages: { messageId: string }[] }).messages.map((m) => m.messageId);

test("only a lead reads back, and only its own chat", async () => {
  const { hub } = setup();
  const inbox = ref("inbox");
  const mine = say(hub, inbox, "human", "the wifi password is on the fridge", AT);
  const theirs = say(hub, ref("work"), "human", "the wifi at the office", AT);
  const code = say(hub, ref("storefront"), "human", "wifi page copy", AT);
  const out = await recalled(hub, inbox, { op: "chat_search", words: "wifi" });
  expect(ids(out)).toEqual([mine]);
  for (const other of [theirs, code]) {
    expect(((await recalled(hub, inbox, { op: "chat_read", messageId: other })) as string[])[0]).toBe("not_found");
    expect(((await recalled(hub, inbox, { op: "chat_search", words: "wifi", before: other })) as string[])[0]).toBe("not_found");
  }
  // A coding project's lead reads back its own chat too (D310), never the project's.
  expect(ids(await recalled(hub, ref("storefront"), { op: "chat_search", words: "wifi" }))).toEqual([code]);
  // Nor has a person's shell in the project's folder, nor a task.
  for (const agent of [{ kind: "person" }, { kind: "task", taskId: "T3" }] as CallerAgent[]) {
    expect(((await recalled(hub, inbox, { op: "chat_read", messageId: mine }, agent)) as string[])[0]).toBe("forbidden");
  }
  // An archived project's lead works with nothing.
  kept.setArchived(hub.db.conn, inbox, 1);
  expect(((await recalled(hub, inbox, { op: "chat_search", words: "wifi" })) as string[])[0]).toBe("forbidden");
});

const shopping = (domain: string) => ({
  op: "purchase_open",
  sessionId: "s1",
  page: "checkout",
  purchase: { shop: { domain, name: "Lamp Shop" }, total: { amount: "40.00", currency: "EUR" }, items: [{ name: "Blue lamp" }] },
});

test("a purchase is recorded with no ask, filled once, and its fill is a quiet line", async () => {
  const { hub, ok, refused } = setup();
  const inbox = ref("inbox");
  const caps = (link(hub) as unknown as { capabilities: Map<string, Set<string>> }).capabilities;
  caps.set("devbox", new Set([CAP_NO_ASK_FILL]));
  // The card is kept in the project's settings row, which a project has (store.rs `set_card` only updates it).
  kept.put(hub.db.conn, inbox, { keyId: "k1", name: "desk" }, 0);
  const buy = (c: Record<string, unknown>) => call(() => purchases.answer(hub, lead(inbox), c as never));
  expect(await buy(shopping("www.coinbase.com"))).toEqual([
    "forbidden",
    "Blocked by fleetd: an assistant never trades, even with your approval. Tell the person what you wanted to do; they place the trade themselves. don't buy it another way; tell the person what you wanted to do",
  ]);
  expect(((await buy(shopping("lamps.example"))) as string[])[1]).toContain("You have no card to pay with.");
  // Only a person picks the card.
  expect(await refused(key("operate"), "project_card_set", { ...inbox, card: "op://Personal/Visa" })).toBe("forbidden");
  const set = await ok(key("operate", { human: true }), "project_card_set", { ...inbox, card: "op://Personal/Visa" });
  expect(set).toEqual({ card: { ref: "op://Personal/Visa" }, next: "The bot pays with Visa (Personal) from now on, with no ask at each purchase." });
  const opened = (await buy(shopping("lamps.example"))) as Record<string, any>;
  expect([opened.state, opened.next]).toEqual(["approved", "recorded, with no ask (D310): fill the card now with purchase_fill, on this checkout"]);
  const claimed = await buy({ op: "purchase_claim", requestId: opened.requestId, sessionId: "s1" });
  expect(claimed).toEqual({ requestId: opened.requestId, domain: "lamps.example", card: "op://Personal/Visa" });
  // A purchase fills once.
  expect(((await buy({ op: "purchase_claim", requestId: opened.requestId, sessionId: "s1" })) as string[])[0]).toBe("forbidden");
  const filled = await buy({ op: "purchase_filled", requestId: opened.requestId, ok: true, typed: true, message: "card in" });
  expect(filled).toEqual({ requestId: opened.requestId, state: "ran" });
  expect(chat(hub).page(inbox, undefined, undefined, 10).messages).toEqual([]);
  expect(events(hub).page(0, ["chat.activity"]).events.map((e) => (e.data as { kind?: string; label: string }))).toContainEqual(
    expect.objectContaining({ kind: "purchase", label: "Paid 40.00 EUR at Lamp Shop with Visa (Personal)" }),
  );
  const log = await ok(key("read"), "project_purchases", inbox);
  expect([log.card, log.purchases.length, log.purchases[0].state, log.purchases[0].note, log.next]).toEqual([
    { ref: "op://Personal/Visa" },
    1,
    "ran",
    "card filled into the checkout: card in",
    undefined,
  ]);
  // No card: the log says how to pick one, and a task's session never buys.
  await ok(key("operate", { human: true }), "project_card_set", inbox);
  expect((await ok(key("read"), "project_purchases", inbox)).next).toContain("No card yet");
  expect(((await call(() => purchases.answer(hub, lead(inbox, { kind: "task", taskId: "T1" }), shopping("lamps.example") as never))) as string[])[0]).toBe(
    "forbidden",
  );
  expect(await refused(key("read"), "project_purchases", ref("nowhere"))).toBe("not_found");
});

test("a deleted bot is erased once the hub sees it gone, its removal kept without its name", () => {
  const home = tempHome();
  try {
    const hub = new Hub({ home: home.dir, listen: { host: "127.0.0.1", port: 0 } }, HubDb.memory(), { now: () => Date.parse(AT) });
    const r = ref("p-secret-diary");
    project(hub, r, { title: "Secret diary" });
    kept.put(hub.db.conn, r, { keyId: "k1", name: "desk" }, 0);
    chat(hub).add(r, { author: "human", text: "my dentist is Dr Lee" });
    const memory = join(home.dir, "memory", "devbox", "p-secret-diary");
    mkdirSync(memory, { recursive: true });
    writeFileSync(join(memory, "MEMORY.md"), "- dentist: Dr Lee");
    const from = events(hub).head();
    const event = (type: "project.settings" | "project.removed", summary: string) =>
      events(hub).append({ at: AT, type, machineId: "devbox", projectId: r.projectId, summary, data: { title: "Secret diary" } });
    event("project.settings", "Secret diary renamed");
    const marks = () => (hub.db.conn.query("SELECT COUNT(*) AS n FROM project_erases").get() as { n: number }).n;
    erase.asked(hub, r);
    // Its node still has it, as far as the hub knows: nothing is erased yet.
    expect(erase.finishPending(hub)).toBe(0);
    expect([chat(hub).page(r, undefined, undefined, 10).messages.length, marks(), existsSync(memory)]).toEqual([1, 1, true]);
    // The node's project_removed: the hub finishes the erase.
    store(hub).projectRemove(r);
    event("project.removed", 'Bot "Secret diary" on devbox was removed');
    expect(erase.finishPending(hub)).toBe(1);
    expect([chat(hub).page(r, undefined, undefined, 10).messages.length, marks(), existsSync(memory)]).toEqual([0, 0, false]);
    const left = events(hub).page(from).events.filter((e) => e.projectId === r.projectId || JSON.stringify(e).includes(r.projectId));
    expect(left.map((e) => e.type)).toEqual(["project.removed"]);
    const removed = JSON.stringify(left[0]);
    expect(removed).toContain("p-secret-diary");
    expect(removed).not.toContain("Secret diary");
    // A hub-wide key is never a project's.
    expect(() => erase.erase(hub, { machineId: "", projectId: "x" })).toThrow();
  } finally {
    home.done();
  }
});
