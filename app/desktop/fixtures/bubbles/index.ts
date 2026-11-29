// The chat as a messaging app (fixtures/bubbles), in storefront's chat on the typical hub (its PRs answer pr_get):
// a casual exchange whose lead replies the hub split into bubbles, a pause, and your reply to one of them; a chart, a
// bar chart and a table; a PR card with its diff; agent cards; and the lead asking, with an approve-or-deny and a pick-one ask
// (answered) and a checklist; and messages sent from Shortcuts and the Share Sheet. The typing bubble is
// chat-streaming's and stream-long's.
import { firstProject, writeChat, type Draft } from "../kit/chat.ts";
import { Fixture } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import type { JsonObject } from "../kit/json.ts";

type Piece = string | JsonObject;

/** A lead message from its bubbles: words, or a block written as the lead writes it (a fleetd-block fence). */
const lead = (minutesAgo: number, ...pieces: Piece[]): Draft => {
  let text = "";
  const parts: JsonObject[] = [];
  for (const p of pieces) {
    if (text !== "") text += "\n\n";
    const start = text.length;
    text += typeof p === "string" ? p : `\`\`\`fleetd-block\n${JSON.stringify(p)}\n\`\`\``;
    parts.push({ start, end: text.length, ...(typeof p === "string" ? {} : { block: p }) });
  }
  return { author: "lead", text, minutesAgo, ...(parts.length > 1 || typeof pieces[0] !== "string" ? { parts } : {}) };
};
const you = (minutesAgo: number, text: string): Draft => ({ author: "human", text, minutesAgo });

const DAYS = ["Oct 6", "Oct 7", "Oct 8", "Oct 9", "Oct 10", "Oct 13", "Oct 14", "Oct 15", "Oct 16", "Oct 17", "Oct 20", "Oct 21", "Oct 22", "Oct 23"];

const CASUAL: Draft[] = [
  you(190, "morning! how did the nightly go?"),
  lead(189, "Morning.", "Nightly was green, all 214 tests.", "One flaky retry on checkout. It passed on the second run, and I opened a task to pin it down."),
  you(188, "nice"),
  lead(95, "The dates PR is up.", "Want me to start on discounts while it’s in review?"),
  you(94, "> Want me to start on discounts while it’s in review?\n\nyes, go ahead"),
  lead(93, "On it."),
  you(92, "🙌"),
  lead(3, "Discounts are done too.", "Both PRs are green and waiting on a review."),
];

const CHARTS: Draft[] = [
  you(40, "how have build times moved this month?"),
  lead(
    39,
    "Faster since the build cache landed on the 14th.",
    {
      v: 1,
      kind: "chart",
      chart: "line",
      title: "Build time, median",
      unit: "min",
      x: DAYS,
      series: [
        { name: "main", values: [9.4, 9.1, 9.6, 9.2, 9.8, 9.3, 6.2, 5.6, 5.4, 5.2, 5.3, 5.0, 5.1, 5.1] },
        { name: "PRs", values: [11.2, 10.8, 11.5, 11.0, 11.9, 10.9, 7.4, 6.8, 6.5, 6.1, 6.3, 6.0, 5.9, 6.0] },
      ],
    },
    "Median on main went from 9.4 to 5.1 minutes.",
  ),
  you(38, "and merges per week?"),
  lead(
    37,
    {
      v: 1,
      kind: "chart",
      chart: "bar",
      title: "PRs merged per week",
      unit: "PRs",
      x: ["Sep 22", "Sep 29", "Oct 6", "Oct 13", "Oct 20"],
      series: [{ name: "Merged", values: [14, 19, 17, 26, 31] }],
    },
    {
      v: 1,
      kind: "table",
      title: "Where the time went",
      columns: ["Step", "Before", "After", "Change"],
      rows: [
        ["Install", "2.1 min", "0.4 min", "−81%"],
        ["Build", "4.8 min", "2.9 min", "−40%"],
        ["Tests", "2.5 min", "1.8 min", "−28%"],
      ],
    },
  ),
];

const PATCH = [
  "@@ -12,9 +12,11 @@ export function ReceiptHeader({ order }: Props) {",
  "   return (",
  "     <header className={s.header}>",
  "-      <span>{formatDate(order.date)} · {formatTotal(order.total)}</span>",
  "+      <span className={s.date}>{formatDate(order.date, locale)}</span>",
  "+      <span className={s.total}>{formatTotal(order.total, locale)}</span>",
  "     </header>",
  "   );",
  " }",
].join("\n");

const PR: Draft[] = [
  you(30, "where are we with the receipt dates?"),
  lead(
    29,
    "The dates PR is ready for you.",
    { v: 1, kind: "pr", repo: "acme/storefront", number: 11, title: "Receipts: dates and totals on two lines" },
    {
      v: 1,
      kind: "diff",
      title: "The change that matters",
      files: [
        { path: "src/receipt/ReceiptHeader.tsx", hunks: [PATCH] },
        { path: "src/receipt/receipt.module.css", hunks: ["@@ -4,3 +4,11 @@\n .header {\n   display: flex;\n+  flex-direction: column;\n+  align-items: flex-end;\n }\n+.total {\n+  font-variant-numeric: tabular-nums;\n+}"] },
      ],
    },
    "It merges once a review lands.",
  ),
];

const ASK: Draft[] = [
  lead(50, { v: 1, kind: "ask", question: "Which goes first?", options: ["Dates", "Discounts"] }),
  you(49, "Dates"),
  lead(
    5,
    {
      v: 1,
      kind: "checklist",
      title: "Receipts",
      items: [
        { text: "Dates and totals on two lines", done: true },
        { text: "Rounding on discounts", done: true },
        { text: "PDF export matches the screen", done: false },
      ],
    },
    "Discounts change the rounding on old orders’ receipts in the PDF export.",
    { v: 1, kind: "ask", question: "Ship the rounding change to the PDF receipts too?" },
  ),
];

/** An agent's dev server as a share link's card, live, one on fleetd's computers (which says its computer keeps
 * running), and one that has ended. */
const PREVIEW: Draft[] = [
  you(12, "can I try the new checkout on my phone?"),
  lead(
    11,
    "It's running on devbox. Open it here, on your computer or your phone:",
    { v: 1, kind: "preview", name: "k7f3q9m2x8ab", port: 5173, label: "One-page checkout" },
    "Only people in this workspace can open it, and it ends in two hours.",
  ),
  lead(8, "The pricing page runs on an agent's computer:", { v: 1, kind: "preview", name: "h4n8t2v6c3pw", port: 3000, label: "Pricing page" }),
  you(3, "and yesterday's receipts one?"),
  lead(2, "That one has ended:", { v: 1, kind: "preview", name: "p2r8w4c6d1ze", port: 3000, label: "Receipts redesign" }, "Say if you want it back."),
];

const previewCards = (base: Fixture): Fixture => {
  const f = chat(base, "bubbles-preview", "A share link's Open preview card for a dev server, one on fleetd's computers, and one whose link ended.", PREVIEW);
  const at = (minutes: number) => new Date(Date.parse(f.now) + minutes * 60_000).toISOString();
  f.answer("share_links_list", undefined, {
    enabled: true,
    previewUrl: "https://preview.example.com",
    links: [
      {
        name: "k7f3q9m2x8ab",
        url: "https://k7f3q9m2x8ab.preview.example.com",
        machineId: "devbox",
        port: 5173,
        label: "One-page checkout",
        createdBy: { kind: "agent", name: "The lead" },
        createdAt: at(-11),
        expiresAt: at(109),
      },
      {
        name: "h4n8t2v6c3pw",
        url: "https://h4n8t2v6c3pw.preview.example.com",
        machineId: "hosted",
        port: 3000,
        label: "Pricing page",
        createdBy: { kind: "agent", name: "An agent" },
        createdAt: at(-8),
        expiresAt: at(112),
      },
    ],
  });
  return f;
};

/** The person's messages from outside the app, each with its quiet "via" line: Shortcuts, the Share Sheet. */
const SOURCES: Draft[] = [
  { author: "human", text: "I'm home", minutesAgo: 60, extra: { client: "shortcuts" } },
  lead(59, "Welcome back. Lights are on, and the evening summary is below."),
  { author: "human", text: "https://example.com/receipts-redesign\n\nthis is the layout I meant", minutesAgo: 30, extra: { client: "share" } },
  lead(29, "Got it: dates on the right, totals under them. I’ll match it."),
];

/**
 * Agent cards for agents no live list holds: a reader in the project's second repo between two wakes of its own
 * Monitor, which the hub has running again (W648), and a task this hub never had.
 */
const AGENT_TASK = "T3842";
const AGENTS: Draft[] = [
  you(12, "where does the deploy run?"),
  lead(11, "In one agent, the one that ran the deploy:", { v: 1, kind: "agent", taskId: AGENT_TASK }, "It wakes on each line of the deploy log."),
  you(10, "and the old one from last week?"),
  lead(9, { v: 1, kind: "agent", taskId: "T9999" }),
];

const agentCards = (base: Fixture): Fixture => {
  const f = chat(base, "bubbles-agent", "Agent cards for a Monitor-woken reader no live list holds, and for a task the workspace doesn't have.", AGENTS);
  const ref = firstProject(f);
  f.answer(
    "task_get",
    { taskId: AGENT_TASK },
    {
      task: {
        taskId: AGENT_TASK,
        title: "Cloud: the deploy to the three hosts, prepared and checked",
        kind: "read",
        state: "running",
        attempt: 8,
        createdAt: "2026-10-18T23:32:57.586Z",
        startedAt: "2026-10-18T23:32:58.360Z",
        projectRef: ref,
        repoId: "R2",
        workstreamId: "W44",
        prompt: "Deploy the cloud build to the three hosts.",
        threadRef: { machineId: ref.machineId, threadId: "th-deploy" },
        result: { status: "done", tail: "I'm watching deploy.log.", endCause: "completed", at: "2026-10-19T10:05:11.583Z" },
      },
      next: "",
    },
  );
  f.fail("task_get", { taskId: "T9999" }, { code: "not_found", message: "No task T9999.", fix: "Call tasks_list to see tasks." });
  return f;
};

/**
 * A text between this bot's lead and another's (`project_message`): `to` for one this lead sent, else one it got from
 * `by`'s lead.
 */
const leadText = (minutesAgo: number, text: string, bot: string, handle: string, sent: boolean): Draft => ({
  author: "agent",
  text,
  minutesAgo,
  extra: { by: sent ? "Lead" : bot, lead: sent ? { handle, to: bot } : { handle } },
});

/** A lead reply whose bubbles answer your messages: `answers` by bubble, the hub's `ChatAnswers` (m<seq> ids). */
const answering = (minutesAgo: number, pieces: ReadonlyArray<readonly [string, JsonObject | undefined]>): Draft => {
  let text = "";
  const parts: JsonObject[] = [];
  for (const [words, answers] of pieces) {
    if (text !== "") text += "\n\n";
    const start = text.length;
    text += words;
    parts.push({ start, end: text.length, ...(answers === undefined ? {} : { answers }) });
  }
  return { author: "lead", text, minutesAgo, parts };
};

// Two hand-offs with the Company bot, the long one first, then a burst of separate asks the lead answers in one reply:
// each bubble quotes the ask it answers, but the last, which answers your latest message.
const LEADS: Draft[] = [
  you(60, "hand the company paperwork over to the Company bot"),
  lead(59, "On it, texting its lead now."),
  leadText(
    58,
    "Hand-off 1 of 2: the company work is now yours (the person split it off from engineering). Please open an order for it. Site and app changes (imprint, privacy page, VAT number on the site) stay with me: text me when one is needed.\n\nFACTS. Registered in Delaware, run day to day from Rotterdam. Support email: support@example.com.\n\nVAT PATH (official sources):\n\n1. Registration as a foreign legal entity, in person or by post.\n2. The VAT number arrives by post, usually within 2 weeks.\n3. Then Union OSS, and the payment provider's tax settings.",
    "Company",
    "N4",
    true,
  ),
  leadText(52, "Got both. Opened an order for the registration; I'll text you when the site needs the VAT number.", "Company", "N5", false),
  lead(51, "Company has it and opened an order. I'll tell you when the site needs the VAT number."),
  you(12, "is the dates PR merged?"),
  you(11, "also bump the node version in CI"),
  you(10, "and what's left on discounts?"),
  answering(8, [
    ["Merged an hour ago, it's on main.", { messageId: "m6", quote: "is the dates PR merged?" }],
    ["Bumped to Node 24 in #212, CI's running on it now.", { messageId: "m7", quote: "also bump the node version in CI" }],
    ["Discounts: just the coupon edge case. A writer has it, PR in about an hour.", undefined],
  ]),
];

const SAM = { personId: "p_aaaaaaaa", name: "Sam Rivera" };
const DANA = { personId: "p_dddddddd", name: "Dana Park" };
const by = (person: typeof SAM, minutesAgo: number, text: string): Draft => ({ author: "human", text, minutesAgo, extra: { person: { ...person } } });

// Sam and Dana's chat, as Sam sees it: with two people writing, each quote names its writer by first name.
const PEOPLE: Draft[] = [
  by(SAM, 12, "is the dates PR merged?"),
  by(DANA, 11, "also bump the node version in CI"),
  by(SAM, 10, "and what's left on discounts?"),
  answering(8, [
    ["Merged an hour ago, it's on main.", { by: "Sam", messageId: "m1", quote: "is the dates PR merged?" }],
    ["Bumped to Node 24 in #212, CI's running on it now.", { by: "Dana", messageId: "m2", quote: "also bump the node version in CI" }],
    ["Discounts: just the coupon edge case. A writer has it, PR in about an hour.", undefined],
  ]),
];

/** `drafts` in storefront's chat on a hub of two people, Sam (who looks) and Dana. */
const twoPeople = (base: Fixture, name: string, note: string, drafts: Draft[]): Fixture => {
  const f = chat(base, name, note, drafts);
  f.answer("hub_info", undefined, { version: "0.9.0", protocol: 1, busy: [], admin: true, me: { ...SAM, role: "owner", createdAt: "2026-09-01T08:00:00.000Z" }, people: 2 });
  f.answer("people_list", undefined, {
    people: [
      { ...SAM, role: "owner", createdAt: "2026-09-01T08:00:00.000Z" },
      { ...DANA, role: "member", createdAt: "2026-10-02T08:00:00.000Z" },
    ],
    devices: [],
    invites: [],
    me: SAM.personId,
  });
  return f;
};

const chat = (base: Fixture, name: string, note: string, drafts: Draft[], opts: { needsYou?: boolean } = {}): Fixture => {
  const f = Fixture.from(base, name, note);
  writeChat(f, firstProject(f), drafts, opts);
  return f;
};

export default defineGroup({
  fixtures: (base) => [
    chat(base("typical"), "bubbles-casual", "A casual exchange: lead replies split into bubbles, a pause, your reply to one bubble and an emoji.", CASUAL),
    chat(base("typical"), "bubbles-charts", "The lead answers with a line chart, a bar chart and a table.", CHARTS),
    chat(base("typical"), "bubbles-pr", "The lead shows a PR as a live card and the part of its diff that matters.", PR),
    chat(base("typical"), "bubbles-leads", "Texts with the Company bot's lead, folded, and a reply whose bubbles quote the asks they answer.", LEADS),
    twoPeople(base("typical"), "bubbles-leads-people", "Sam and Dana's asks answered in one reply: each quote names its writer.", PEOPLE),
    chat(base("typical"), "bubbles-sources", "Your messages from Shortcuts and the Share Sheet, each saying so under it.", SOURCES),
    agentCards(base("typical")),
    previewCards(base("typical")),
    chat(base("typical"), "bubbles-ask", "The lead asks you to approve, after a pick-one ask you answered, under a checklist.", ASK, { needsYou: true }),
  ],
});
