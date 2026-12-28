// The inbox, the experiment of Settings, General: a shop's bot with an afternoon of questions between other talk, seven
// waiting (one of them after a failure), one alone, and forty with long names and texts, a question of no known order, a
// card and a screen among them.
import { commandApproval, type Draft, firstProject, setChatState, writeChat } from "../kit/chat.ts";
import { Fixture } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import { at } from "../kit/ids.ts";
import type { JsonObject } from "../kit/json.ts";
import { arr, obj } from "../kit/stress.ts";

const MIN = 60_000;
const SCREEN = "B4f1c4e6f8a0b2c4d6e8f0a1b2c3d4e5f";
const HOUR = 60;
const DAY = 24 * HOUR;

interface Question {
  /** Its order; absent: the bot's own. */
  readonly job?: string;
  readonly before: string;
  readonly question: string;
  readonly options: readonly string[];
  readonly failed?: true;
}
type Said = Draft & { readonly asks?: Question };

const you = (text: string, minutesAgo: number): Said => ({ author: "human", text, minutesAgo });
const bot = (text: string, minutesAgo: number): Said => ({ author: "lead", text, minutesAgo });
/** A question: with options as its own card, without them as a bubble. */
const asks = (minutesAgo: number, q: Question): Said => {
  const job: JsonObject = { ...(q.job === undefined ? {} : { job: { title: q.job, workstreamId: `W${String(200 + (q.job.length % 90))}` } }), ...(q.failed === undefined ? {} : { failed: true }) };
  const block = { v: 1, kind: "ask", question: q.question, options: [...q.options] };
  const last = q.options.length === 0 ? q.question : `\`\`\`fleetd-block\n${JSON.stringify(block)}\n\`\`\``;
  const text = `${q.before}\n\n${last}`;
  return {
    author: "lead",
    text,
    minutesAgo,
    parts: [{ start: 0, end: q.before.length }, { start: q.before.length + 2, end: text.length, reply: "ask", ...(q.options.length === 0 ? {} : { block }), ...job }],
    asks: q,
  };
};

const WISH = asks(17 * DAY + 90, { job: "Wish lists", before: "Sharing works. The link opens the whole list.", question: "Can friends open a wish list without signing in?", options: ["Yes", "No"] });
const SHOP: readonly Said[] = [
  you("let people share their wish list", 17 * DAY + 200),
  WISH,
  you("nice, what else shipped today?", 17 * DAY + 60),
  bot("Guest checkout and the new search.", 17 * DAY + 59),
  asks(DAY + 60, { job: "Winter sale", before: "It’s set. The banner and the prices change by themselves on Monday at 7:00.", question: "When does the sale end?", options: [] }),
  you("is the size guide in inches too?", DAY + 40),
  bot("Yes, since this morning.", DAY + 39),
  asks(196, { job: "Returns by mail", before: "Returns by mail works. People print a label from the order page.", question: "Who pays for the return label?", options: ["We do", "The shopper"] }),
  you("how many people came back after friday’s letter?", 170),
  bot("212, and 38 of them bought something.", 169),
  asks(84, { job: "Delivery times", before: "The post only promises a range. Nine in ten parcels come on its first day.", question: "Show shoppers a date or a range?", options: ["A date", "A range"] }),
  you("the pricing page needs something bolder", 58),
  asks(47, { job: "Pricing page", before: "Two designs are ready.", question: "Which one goes live?", options: ["Made to last", "Buy it once"] }),
  you("receipts should only go out once the order is paid", 33),
  bot("Changed. The version about to go live is stopped.", 32),
  asks(19, { job: "Gift cards", before: "Paying with a card works.", question: "Can a gift card pay for shipping too?", options: ["Yes", "Products only"] }),
  you("the new logo is in. put it on the home page, the app and the receipts", 9),
  bot("Added to all three.", 8),
  asks(3, {
    job: "Faster checkout",
    before: "The new checkout turned 6 shoppers away, so the old one is back since 10:21.",
    question: "Try again tonight?",
    options: ["Tonight at 11", "Wait for me"],
    failed: true,
  }),
];

const LONG_JOB = "Nightly check of every link in the docs, the pricing page and the help articles in all nine languages";
const LONG_TEXT =
  "Two of them lead nowhere, and both pages only go up with the next release of the website, tomorrow at the earliest. Shall I take the two links out until those pages are up, or hold tonight’s release for them?";
/** Forty of them: the shop's, over and over, with long ones and one of no known order between. */
const MANY: readonly Said[] = Array.from({ length: 38 }, (_unused, i): Said => {
  const minutesAgo = 5 * DAY - i * 180;
  const of = SHOP.flatMap((d) => (d.asks === undefined ? [] : [d.asks]));
  const q = of[i % of.length];
  if (i % 9 === 4) return asks(minutesAgo, { job: LONG_JOB, before: "I went through all 1,240 links.", question: LONG_TEXT, options: ["Take the two links out until those pages are up", "Hold tonight’s release for both of them", "Wait"] });
  if (i % 9 === 7) return asks(minutesAgo, { before: "The photos are smaller now.", question: "Shall I do the old ones as well?", options: [] });
  if (q === undefined) return bot("Done.", minutesAgo);
  const { failed: _failed, ...rest } = q;
  return asks(minutesAgo, { ...rest, ...(q.job === undefined ? {} : { job: `${q.job} ${String(1 + Math.floor(i / of.length))}` }), ...(i === 30 ? { failed: true as const } : {}) });
});

const inbox = (base: Fixture, name: string, note: string, said: readonly Said[], { on = true, extra = false } = {}): Fixture => {
  const f = Fixture.from(base, name, note);
  const ref = firstProject(f);
  if (f.state.phase === "live") f.state = { ...f.state, features: [...(f.state.features ?? []), "inbox", "questions_dismiss", "browser_sessions", "screen_thumbs"] };
  for (const p of arr(f.snapshot?.["projects"]).map(obj)) if (p["projectId"] === ref.projectId) Object.assign(p, { title: "storefront" });
  const drafts: Said[] = said.map((d) => ({ ...d }));
  if (extra) drafts.push({ author: "lead", text: "Allow this command?", minutesAgo: 2, item: commandApproval("open", f) });
  const messages = writeChat(f, ref, drafts.map(({ asks: _asks, ...d }) => d), { needsYou: true });
  setChatState(f, ref, { needsYou: true, leadWorking: false, lastSeq: messages.length });
  const items = drafts.flatMap((d, i): JsonObject[] => {
    const m = messages[i];
    if (m === undefined) return [];
    const { messageId: id } = m as { messageId: string };
    if (d.item !== undefined) return [{ id, at: m["createdAt"] ?? "", kind: "card", text: "Allow this command?", messageId: id, message: m }];
    if (d.asks === undefined) return [];
    const { job, failed } = obj(d.parts?.[1]);
    return [{
      id: `${id}.1`,
      at: m["createdAt"] ?? "",
      kind: "question",
      text: d.asks.question,
      line: d.asks.before,
      messageId: id,
      part: 1,
      ...(d.asks.options.length === 0 ? {} : { options: [...d.asks.options] }),
      ...(job === undefined ? {} : { job }),
      ...(failed === undefined ? {} : { failed: true }),
    }];
  });
  if (extra) {
    items.push({ id: SCREEN, at: at(f.now, -MIN), kind: "screen", text: "The post office wants a code from your phone.", sessionId: SCREEN, job: { title: "Return labels", workstreamId: "W190" } });
    f.answer("browser_sessions", { projectRef: ref }, {
      sessions: [{ sessionId: SCREEN, projectRef: ref, threadId: "lead", purpose: "Order return labels", state: "live", control: "agent", startedAt: at(f.now, -4 * MIN), takeoverReason: "The post office wants a code from your phone.", asked: { at: at(f.now, -MIN), reason: "The post office wants a code from your phone." } }],
      retention: { retentionDays: 30, maxGbPerProject: 20 },
    });
  }
  f.answer("hub_info", undefined, { version: "0.9.0", protocol: 1, busy: [], admin: true, ...(on ? { inbox: true } : {}) });
  f.answer("inbox_set", { on: true }, { on: true });
  f.answer("inbox_set", { on: false }, { on: false });
  f.answer("inbox_list", { projectRef: ref }, { items: on ? items : [] });
  f.answer("inbox_list", undefined, { items: [] });
  f.answer("inbox_answer", undefined, { held: { until: at(f.now, 7_000) } }, 60);
  f.answer("inbox_undo", undefined, {}, 60);
  return f;
};

export default defineGroup({
  fixtures: (base) => [
    inbox(base("status-rows"), "inbox-shop", "A shop's bot with seven questions waiting between other talk, one of them after a failure.", SHOP),
    inbox(base("status-rows"), "inbox-off", "The same bot with the inbox switched off, as it is until a person switches it on.", SHOP, { on: false }),
    inbox(base("status-rows"), "inbox-one", "One question waiting.", [...SHOP.slice(0, 4).filter((d) => d !== WISH), ...SHOP.slice(10, 12)]),
    inbox(base("status-rows"), "inbox-many", "Forty waiting: long names and texts, some of no known order, a card and a screen.", MANY, { extra: true }),
  ],
});
