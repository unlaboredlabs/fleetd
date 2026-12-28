// A Simple bot (Settings › General): a caterer's helper that writes no code, each state its right sidebar has to carry:
// nothing on, busy with a live screen, waiting on the person in each way it can, stopped, far more than fits, and names
// that don't.
import fs from "node:fs";
import path from "node:path";
import { Fixture } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import { agentsAt, type Draft, firstProject, type SceneAgent, setChatState, writeChat } from "../kit/chat.ts";
import { at } from "../kit/ids.ts";
import { asText, type JsonObject } from "../kit/json.ts";
import { arr, obj } from "../kit/stress.ts";

const WHO = { title: "Olive", avatarColor: "green", avatarShape: "pebble" } as const;
const MIN = 60_000;
const HOUR = 60 * MIN;

type Todo = readonly [state: "todo" | "doing" | "done", text: string];
interface Scene {
  readonly title?: string;
  readonly chat: readonly Draft[];
  readonly orders?: ReadonlyArray<{ readonly title: string; readonly agents: readonly SceneAgent[] }>;
  readonly todos?: readonly Todo[];
  /** What it does by itself: its name, in how long, and whether it comes round again. */
  readonly plans?: ReadonlyArray<readonly [name: string, inMs: number, repeats: boolean, prompt?: string]>;
  readonly screens?: ReadonlyArray<{ readonly id: string; readonly purpose: string; readonly asks?: string; readonly picture: string }>;
  readonly merge?: string;
  readonly files?: boolean;
  readonly pins?: readonly string[];
  readonly state?: JsonObject;
}

const simple = (base: Fixture, name: string, note: string, scene: Scene): Fixture => {
  const f = Fixture.from(base, name, note);
  const ref = firstProject(f);
  const iso = (ms: number) => at(f.now, ms);
  if (f.state.phase === "live") f.state = { ...f.state, features: [...(f.state.features ?? []), "artifacts", "file_versions", "chat_find_pins", "questions_dismiss", "browser_sessions", "screen_thumbs"] };
  for (const p of arr(f.snapshot?.["projects"]).map(obj)) if (p["projectId"] === ref.projectId) Object.assign(p, WHO, { title: scene.title ?? WHO.title, simpleMode: true });

  agentsAt(f, (scene.orders ?? []).map((o) => ({ ref, n: o.agents.length, scene: o })), true);
  // agentsAt answers a project's board once per scene; one project's orders are one board.
  f.answer("orders_board", { projectRef: { ...ref } }, f.output("orders_board", {}) ?? { orders: [], trains: [], at: f.now });
  f.answer("checklist_get", { projectRef: ref }, { projectRef: ref, items: (scene.todos ?? []).map(([state, text], i) => ({ id: i + 1, state, text, updatedAt: iso(-HOUR) })), updatedAt: iso(-HOUR) });
  f.answer("automation_list", { projectRef: ref }, {
    automations: (scene.plans ?? []).map(([title, inMs, repeats, prompt], i) => ({
      automationId: `au_simple${String(i + 1)}`,
      projectRef: ref,
      name: title,
      prompt: prompt ?? title,
      createdBy: prompt === undefined ? "lead:devbox/storefront" : "human:ada",
      createdAt: iso(-48 * HOUR),
      updatedAt: iso(-48 * HOUR),
      paused: false,
      webhook: false,
      nextRunAt: iso(inMs),
      schedule: repeats ? { cron: "0 9 * * *", tz: "UTC" } : { at: iso(inMs), tz: "UTC" },
    })),
  });
  const media = (picture: string) => fs.readFileSync(path.join(import.meta.dirname, `../sessions/media/${picture}.jpg`)).toString("base64");
  const sessions = (scene.screens ?? []).map(({ id, purpose, asks }): JsonObject => ({
    sessionId: id,
    projectRef: ref,
    threadId: "lead",
    purpose,
    state: "live",
    control: "agent",
    startedAt: iso(-4 * MIN),
    ...(asks === undefined ? {} : { takeoverReason: asks, asked: { at: iso(-MIN), reason: asks } }),
  }));
  f.answer("hub_info", undefined, { version: "0.9.0", protocol: 1, busy: [], admin: true });
  f.answer("browser_sessions", { projectRef: ref }, { sessions, retention: { retentionDays: 30, maxGbPerProject: 20 } });
  for (const { id, picture } of scene.screens ?? []) f.later(0, "screen_thumb", { sessionId: id, jpegB64: media(picture), width: 960, height: 600, at: iso(-3_000) });
  const url = "https://github.com/acme/storefront/pull/231";
  f.answer("pr_list", { projectRef: ref }, {
    prs: scene.merge === undefined ? [] : [{
      repo: "acme/storefront", number: 231, title: scene.merge, state: "open", url, author: { login: "olive" }, review: { done: 1, needed: 1, state: "approved" }, createdAt: iso(-HOUR), updatedAt: iso(-10 * MIN),
      queue: { changeId: "X1", state: "ready", length: 1, canMerge: true },
    }],
    at: f.now,
  });
  const report = { version: 1, title: "Three menus for the Hart wedding", format: "md", by: "Lead", at: iso(-3 * HOUR), bytes: 4200 };
  f.answer("artifacts_list", { projectRef: ref }, {
    artifacts: scene.files === true ? [{ name: "hart-menus", newest: report }] : [],
    files: scene.files === true ? [
      { attachmentId: "F2", name: "Shopping list.pdf", mime: "application/pdf", bytes: 41_300, at: iso(-5 * HOUR) },
      { attachmentId: "F3", name: "Costs for ninety guests.xlsx", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", bytes: 18_020, at: iso(-26 * HOUR) },
    ] : [],
  });
  f.answer("artifact_get", { projectRef: ref, name: "hart-menus" }, { name: "hart-menus", artifact: report, content: "# Three menus for the Hart wedding\n\nAll three feed ninety, with a vegetarian main in each.\n\n| Menu | A head |\n|---|---|\n| Garden | £38 |\n| Harvest | £42 |\n| Long table | £51 |\n", versions: [report] });
  const messages = writeChat(f, ref, scene.chat);
  const chat = { projectRef: ref, needsYou: false, leadWorking: false, lastSeq: messages.length, lastMessageAt: asText(messages.at(-1)?.["createdAt"]), ...(scene.merge === undefined ? {} : { toMerge: 1 }), ...scene.state };
  Object.assign(setChatState(f, ref, { needsYou: false, leadWorking: false, lastSeq: messages.length }), chat);
  const page = obj(f.output("chat_history", { projectRef: ref }));
  f.answer("chat_history", { projectRef: ref }, { ...page, state: chat });
  const asked = messages.filter((m) => m["author"] === "lead" && (asText(m["text"]).includes("?")));
  f.answer("chat_history", { projectRef: ref, waiting: true }, { messages: chat.needsYou ? asked : [], moreBefore: false, moreAfter: false, state: chat });
  f.answer("chat_message_pins", { projectRef: ref }, {
    pins: (scene.pins ?? []).map((text, i) => ({ messageId: `m${String(i + 1)}`, seq: i + 1, author: "lead", text, createdAt: iso(-(i + 1) * HOUR), pinnedAt: iso(-(i + 1) * HOUR), pinnedBy: { personId: "p_adaadaad", name: "Ada" } })),
  });
  return f;
};

/** A lead's message with a question of its own block, answered by its buttons. */
const ask = (before: string, question: string, options: readonly string[], minutesAgo: number): Draft => {
  const block = { v: 1, kind: "ask", question, options: [...options] };
  const text = `${before}\n\n\`\`\`fleetd-block\n${JSON.stringify(block)}\n\`\`\``;
  return { author: "lead", text, minutesAgo, parts: [{ start: 0, end: before.length }, { start: before.length + 2, end: text.length, block }] };
};

const search = (title: string): SceneAgent => ({ role: "reader", title, activity: { kind: "web" } });
const HELLO: readonly Draft[] = [
  { author: "human", text: "can you plan three menus for the Hart wedding? ninety guests, eleven of them vegetarian", minutesAgo: 200 },
  { author: "lead", text: "done, three menus with a cost a head for each. the Garden one is the cheapest at £38", minutesAgo: 180 },
];
const MENUS = "done, three menus with a cost a head for each. the Garden one is the cheapest at £38";
const PLANS = [
  ["Check the flour price", 3.5 * HOUR, true],
  ["Send the week's orders to Ada", 26 * HOUR, true, "Add up the week's orders and send them to Ada, the biggest first."],
] as const;
const VENUE = "B10a4c6e8f0a2b4c6d8e0f1a2b3c4d5e6";
const BUSY: Pick<Scene, "orders" | "todos"> = {
  orders: [
    { title: "Find three venues by the river", agents: [search("Riverside venues for ninety"), search("Venue prices")] },
    { title: "Price the Garden menu again", agents: [search("Asparagus prices")] },
  ],
  todos: [["todo", "Book the cake tasting"], ["todo", "Ask the florist about June"], ["done", "Plan three menus"]],
};
const LONG = "Compare what the four wholesalers in the market charge for asparagus, new potatoes and samphire in the last week of June";

export default defineGroup({
  fixtures: (base) => {
    const make = (name: string, note: string, scene: Scene) => simple(base("chat-empty"), `simple-${name}`, note, scene);
    return [
      make("empty", "A Simple bot with nothing on: its face, its name and no list.", { chat: HELLO }),
      make("busy", "A Simple bot at work in a live browser, with to-dos, what comes up, files and a pin.", {
        ...BUSY, plans: PLANS, files: true, pins: [MENUS], state: { leadWorking: true },
        chat: [...HELLO, { author: "human", text: "lovely. now find somewhere by the river", minutesAgo: 6 }, { author: "lead", text: "looking now", minutesAgo: 5 }],
        screens: [{ id: VENUE, purpose: "Look at the boathouse's prices", picture: "tableBooking" }],
      }),
      make("needs", "A Simple bot waiting on its person: a screen, a question with buttons, one in its own words and a change to merge.", {
        ...BUSY, plans: PLANS, files: true, pins: [MENUS], merge: "Show the June menu on the website", state: { needsYou: true },
        chat: [
          ...HELLO,
          ask("The boathouse is free on 14 and 21 June, and holds a hundred.", "Which Saturday shall I hold?", ["14 June", "21 June"], 8),
          { author: "lead", text: "I priced the Garden menu again and it went up by two pounds. Shall I tell the Harts?", minutesAgo: 3 },
        ],
        screens: [{ id: VENUE, purpose: "Hold the boathouse", asks: "The booking page wants a code from your phone.", picture: "tableBooking" }],
      }),
      make("question", "A Simple bot with one question for its person and nothing else on.", {
        files: true, state: { needsYou: true },
        chat: [...HELLO, ask("The boathouse is free on 14 and 21 June, and holds a hundred.", "Which Saturday shall I hold?", ["14 June", "21 June"], 8)],
      }),
      make("stopped", "A Simple bot whose model ran out of credit, its work paused.", {
        ...BUSY, plans: PLANS, files: true, pins: [MENUS], chat: HELLO,
        state: { needsYou: true, waitEndedNotice: { at: at("2026-10-19T10:30:00.000Z", -5 * MIN), label: "Stopped: Claude key is out of credit.", tone: "danger", stop: { why: "credit", provider: "claude", line: "Claude key is out of credit" } } },
      }),
      make("many", "A Simple bot with far more on than its sidebar shows at once.", {
        files: true, pins: [MENUS], chat: HELLO, state: { leadWorking: true },
        orders: ["Find three venues by the river", "Price the Garden menu again", "Write to the four florists", "Compare the van hire", "Draw the seating plan"].map((title) => ({ title, agents: [search(title)] })),
        todos: ["Book the cake tasting", "Ask the florist about June", "Order the linen", "Find two more waiters", "Check the oven at the hall", "Print the menus", "Borrow the tall vases", "Confirm the string quartet", "Send the Harts the final count", "Count the wine glasses", "Book the van", "Freeze the stock"].map((t) => ["todo", t] as const),
        plans: [...PLANS, ["Water the herbs", 5 * HOUR, true], ["Remind Ada about the deposit", 50 * HOUR, false], ["Read the new reviews", 73 * HOUR, true], ["Look for asparagus offers", 99 * HOUR, true]],
      }),
      make("long", "A Simple bot whose name, work, question and answers are all long.", {
        title: "Olive, who plans the weddings and the Thursday suppers",
        orders: [{ title: LONG, agents: [search("Wholesalers' prices")] }],
        todos: [["todo", `${LONG} and put the cheapest on the shopping list`], ["todo", "https://thursday-suppers.example/bookings/2026/06/the-long-table-by-the-river?guests=ninety"]],
        plans: [["Tell everyone booked for Thursday what is on the menu and when the doors open", 3.5 * HOUR, true]],
        files: true, state: { needsYou: true },
        chat: [...HELLO, ask("The boathouse wants a deposit before Friday.", "Shall I pay the two hundred pound deposit from the wedding budget, or ask the Harts to pay the boathouse themselves?", ["Pay it from the wedding budget", "Ask the Harts to pay the boathouse directly", "Wait"], 8)],
      }),
    ];
  },
});
