// A bot's plan and history, made up, for this app's pictures and today's app's alike: today's "typical" fixture with
// to-dos, asks, decisions, messages between agents and what happened.
//
//   bun app/native/qa/plan.ts <file> [days of history]
//   FLEETD_FIXTURE=<file> cargo run -p ui --example scenes -- --scene plan --snap plan.png
import { readFileSync, writeFileSync } from "node:fs";

const [out, days = "3"] = process.argv.slice(2);
if (out === undefined) throw new Error("bun app/native/qa/plan.ts <file> [days of history]");
const fixture = JSON.parse(readFileSync(new URL("../../desktop/fixtures/typical.json", import.meta.url), "utf8"));
const now = Date.parse(fixture.now);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const iso = (ago: number) => new Date(now - ago).toISOString();
const [shop, billing] = fixture.frames[0].snapshot.projects;
const refOf = (p: { machineId: string; projectId: string }) => ({ machineId: p.machineId, projectId: p.projectId });
const projectRef = refOf(shop);

const names: Record<string, string> = {
  T1: "Write receipt dates",
  T2: "Review pricing copy",
  T3: "Test the checkout summary",
  T4: "Move the shared date helper",
  T5: "Share a receipt by link",
  T6: "Tax lines on invoices",
  W1: "Receipts show the store's own time",
  W2: "Checkout keeps the basket",
  W3: "Invoices with tax",
};

const pr = (n: number) => `https://github.com/acme/storefront/pull/${String(n)}`;
const todo = (id: number, state: string, text: string, link?: object) => ({ id, text, state, updatedAt: iso(id * HOUR), ...(link && { link }) });
const items = [
  todo(1, "doing", "Receipt dates in the store's time zone, checked by T3", { taskId: "T1", pr: pr(214) }),
  todo(2, "doing", "Share a receipt by link, without an account", { taskId: "T5" }),
  todo(3, "todo", "Move the shared date helper once D4 is settled, then take the old export out of the email templates and the invoice job", { taskId: "T4" }),
  todo(4, "todo", "Ask billing for the tax lines"),
  todo(5, "todo", "Prices with four decimals in the basket", { pr: pr(219) }),
  todo(6, "done", "Checkout keeps the basket after signing in", { taskId: "T3", pr: pr(207) }),
  todo(7, "done", "Pricing copy read by a second person", { taskId: "T2" }),
  todo(8, "done", "Font files served from our own host"),
];

const ask = (n: number, ago: number, text: string, orders: object[]) => ({
  handle: `P${String(n)}`, to: refOf(billing), toTitle: billing.title, text, at: iso(ago), orders,
});
const order = (id: string, title: string, state: string, merged = false, headline?: string) => ({ workstreamId: id, title, state, merged, ...(headline && { headline }) });
const taxes = order("W3", names["W3"]!, "open", false, "Two of three parts are merged; the rounding is in review");
const asks = [
  ask(4, 25 * MIN, "Could you say which currency an invoice without a country falls back to? Ours assumes EUR.", []),
  ask(3, 3 * HOUR, "Invoices need the tax lines the checkout already works out.\n\nThey come as `tax_lines` on the order: a name, a rate and an amount in cents each. Please show them under the subtotal, and keep the old total for invoices from before today.\n\nW1 builds on it.", [taxes]),
  ask(2, 5 * HOUR, "Also round each tax line by itself, not the sum.", [taxes]),
  ask(1, 2 * DAY, "Send the receipt mail only once the payment is settled.", [order("W12", "Receipts wait for the payment", "done", true)]),
];

const decision = (n: number, ago: number, key: string, value: string, more: object = {}) => ({
  decisionId: `D${String(n)}`, key, value, source: "lead", state: "active", at: iso(ago), scope: { kind: "project" }, ...more,
});
const decisions = [
  decision(7, 40 * MIN, "receipt.zone", "A receipt prints the store's own time, never the server's", { why: "Two stores in Lisbon got dates an hour off, and the person at the till is the one who reads them." }),
  decision(6, 4 * HOUR, "merge.style", "Squash", { source: "human", supersedes: "D2" }),
  decision(5, 1 * DAY, "basket.life", "A basket is kept for 30 days", { scope: { kind: "workstream", workstreamId: "W2" }, why: "Most people who come back do so within three weeks." }),
  decision(4, 2 * DAY, "dates.helper", "One helper for dates in src/shared, asked for by T4", { why: "Three copies had drifted apart." }),
  decision(3, 9 * DAY, "coupon.stacking", "Coupons add up", { state: "retired", retired: { by: "human", at: iso(6 * DAY), why: "Marketing wants one per order." } }),
  decision(2, 12 * DAY, "merge.style", "Merge commits", { state: "superseded", why: "Each step stays readable." }),
];

const who = (taskId: string) => ({ taskId, title: names[taskId]! });
const to = (taskId: string, outcome: string, ago?: number, detail?: string) => ({ ...who(taskId), outcome, ...(ago && { at: iso(ago) }), ...(detail && { detail }) });
const messages = [
  { id: "M5", from: who("T1"), text: "Receipt dates now print in the store's time zone. Check that de-DE prints 19.10.2026 in your snapshots: the old one still expects the server's zone, so it fails until you take the new fixture order.", sentAt: iso(4 * MIN), to: [to("T2", "delivered", 3 * MIN), to("T3", "queued"), to("T6", "held", undefined, "T6 has finished; it reads this if it runs again")] },
  { id: "M4", from: who("T5"), text: "Yes: #214 re-exports formatDate from receipt/format.ts until the email templates move. Nothing else changes on your side.", sentAt: iso(7 * MIN), to: [to("T1", "woke", 7 * MIN, "it answers what T1 asked")] },
  { id: "M3", from: who("T1"), text: "Will do. Does #214 keep the old export in receipt/format.ts? The email templates still import it.", sentAt: iso(10 * MIN), to: [to("T5", "delivered", 9 * MIN)] },
  { id: "M2", from: who("T4"), text: "I hold src/shared/dates.ts until #214 is in.", sentAt: iso(12 * MIN), to: [], toBot: true },
  { id: "M1", from: who("T3"), text: "Which locale did you run the receipt snapshots in?", sentAt: iso(18 * MIN), to: [to("T6", "not_woken", undefined, "T6 has finished and isn't waiting on T3")] },
];

const changes = [
  { messageId: "R2", text: "Memory tidied: 1 added, 1 updated, 1 removed", at: iso(2 * MIN), memoryRefreshed: { items: [
    { scope: "project", text: "Receipts are checked in de-DE and pt-PT, not only en-US." },
    { scope: "project", topic: "releases", text: "A release needs the changelog line in the pull request.", replaced: "Write the changelog by hand before a release.", reason: "The script reads it from there now." },
    { scope: "project", text: "The staging host is behind the VPN.", forgotten: true },
  ] } },
  { messageId: "R1", text: "Remembered: Short answers first, the reasons after.", at: iso(52 * MIN), remembered: { scope: "user", text: "Short answers first, the reasons after." } },
];

type Event = { seq: number; at: string; type: string; summary: string; data: object };
const event = (ago: number, type: string, summary: string, data: object = {}): Event => ({ seq: 0, at: iso(ago), type, summary, ...projectRef, data });
const sent = (m: (typeof messages)[number]) => event(now - Date.parse(m.sentAt), "agent.messaged", `${m.id} from ${m.from.taskId}`, {
  messageId: m.id, from: m.from.taskId, text: m.text.slice(0, 120), ...("toBot" in m && { toBot: true }),
  to: m.to.map(({ taskId, outcome, detail }) => ({ taskId, outcome, ...(detail && { detail }) })),
});
const repo = "acme/storefront";
const said = (ago: number, kind: string, label: string, more: object = {}) => event(ago, "chat.activity", label, { kind, label, ...more });
/** One day's worth, `d` days ago. */
const day = (d: number): Event[] => {
  const n = 200 - d * 3;
  const of = (minutes: number) => d * DAY + minutes * MIN;
  return [
    event(of(6), "pr.merged", `C9 merged: ${repo}#${String(n)} as 9c2e4a1`, { changeId: `C${String(n)}`, workstreamId: "W1", repo, prNumber: n, base: "main" }),
    event(of(16), "change.queued", `C9 queued: ${repo}#${String(n)}`, { changeId: `C${String(n)}`, repo, prNumber: n }),
    event(of(21), "request.opened", "Q3 opened: pnpm db:migrate --env staging", { requestId: `Q${String(n)}`, kind: "approval", state: "open" }),
    event(of(26), "review.verdict", "review", { taskId: "T2", repo, prNumber: n, model: "gpt-6.3-astra", nonBlocking: 1 }),
    event(of(31), "review.verdict", "review", { taskId: "T2", repo, prNumber: n, model: "gemini-4-neon", blocking: 2, nonBlocking: 1 }),
    event(of(44), "change.ci_failed", "C9 sent back: ci", { changeId: `C${String(n)}`, repo, prNumber: n, checks: ["unit", "lint"] }),
    event(of(58), "task.failed", `T6 failed: ${names["T6"]!}`, { taskId: "T6", workstreamId: "W3" }),
    event(of(70), "task.completed", `T3 completed: ${names["T3"]!}`, { taskId: "T3", workstreamId: "W2" }),
    event(of(95), "decision.recorded", "D7 receipt.zone = A receipt prints the store's own time, never the server's", { decisionId: "D7" }),
    event(of(120), "task.started", `T1 started (high): ${names["T1"]!}`, { taskId: "T1", workstreamId: "W1" }),
    event(of(121), "task.started", `T3 started (high): ${names["T3"]!}`, { taskId: "T3", workstreamId: "W1" }),
    event(of(122), "task.started", `T5 started (high): ${names["T5"]!}`, { taskId: "T5", workstreamId: "W1" }),
    event(of(130), "workstream.created", `W1 created: ${names["W1"]!}`, { workstreamId: "W1" }),
    event(of(190), "workstream.done", `W2 done: ${names["W2"]!}`, { workstreamId: "W2" }),
    ...Array.from({ length: d === 0 ? 0 : 45 }, (_, i) => event(of(200 + i * 20), i % 3 ? "task.completed" : "pr.merged", `T${String(1 + (i % 6))} completed: ${names[`T${String(1 + (i % 6))}`]!}`, i % 3 ? { taskId: `T${String(1 + (i % 6))}` } : { repo, prNumber: n - i, base: "main" })),
  ];
};
const events = [
  said(2 * MIN, "memory_refreshed", "Memory tidied: 1 added, 1 updated, 1 removed", { memoryId: "R2" }),
  ...messages.map(sent),
  said(52 * MIN, "memory", "Remembered: Short answers first, the reasons after.", { memoryId: "R1" }),
  said(54 * MIN, "setup", "Default model changed", { detail: "Opus 5.6 high", setupId: "S1" }),
  ...Array.from({ length: Number(days) }, (_, d) => day(d)).flat(),
].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
events.forEach((e, i) => { e.seq = 90_000 - i; });

const PAGE = 50;
const answer = (tool: string, input: object | undefined, output: object) => ({ tool, ...(input && { input }), outcome: { ok: true, output } });
const pages = [];
for (let i = PAGE; i < events.length; i += PAGE) {
  pages.push(answer("events_list", { projectRef, before: events[i - 1]!.seq }, { events: events.slice(i, i + PAGE), more: i + PAGE < events.length }));
}
const mine = [
  answer("checklist_get", { projectRef }, { items }),
  answer("checklist_remove", { projectRef }, { items: items.slice(1) }),
  answer("project_asks", { project: projectRef }, { asks }),
  answer("decisions_list", { projectRef }, { decisions, orders: [{ workstreamId: "W2", title: names["W2"] }], truncated: false }),
  answer("agent_messages", { projectRef }, { messages, more: false, total: messages.length }),
  answer("names_get", undefined, { names: Object.entries(names).map(([id, title]) => ({ id, title })) }),
  answer("memory_get", { projectRef }, { changes, project: "", user: "" }),
  ...pages,
  answer("events_list", { projectRef }, { events: events.slice(0, PAGE), more: events.length > PAGE }),
];
const tools = new Set(mine.map((c) => c.tool));
fixture.calls = [...mine, ...fixture.calls.filter((c: { tool: string }) => !tools.has(c.tool))];
fixture.state.features = [...fixture.state.features, "agent_messages", "chat_activity", "names"];
writeFileSync(out, JSON.stringify(fixture));
console.log(`${String(events.length)} events`);
