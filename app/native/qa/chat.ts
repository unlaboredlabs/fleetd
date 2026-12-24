// A chat with the small things a bot's chat says between the messages, made up, for this app's pictures and today's
// app's alike: today's "chat-streaming" fixture with its first bot at work, the ids it names, what it noted, and a
// message it wants looked at.
//
//   bun app/native/qa/chat.ts app/desktop/fixtures/native-chat.json [steps | lines | nudge | blocked | models | relays | away]
//   FLEETD_FIXTURE=native-chat cargo run -p ui --example scenes -- --scene chat --snap chat.png
import { readFileSync, writeFileSync } from "node:fs";

const [out, kind = "steps"] = process.argv.slice(2);
if (out === undefined) throw new Error("bun app/native/qa/chat.ts <file> [steps | lines | nudge | blocked | models | relays | away]");
const fixture = JSON.parse(readFileSync(new URL("../../desktop/fixtures/chat-streaming.json", import.meta.url), "utf8"));
type Call = { tool: string; input?: Record<string, any>; outcome: { ok: boolean; output?: any } };
const calls = fixture.calls as Call[];
const frames: any[] = fixture.frames;
const { projects, chats } = frames.find((f) => f.snapshot).snapshot;
const projectRef = { machineId: projects[0].machineId, projectId: projects[0].projectId };
const now = Date.parse(fixture.now);
const MIN = 60_000;
const iso = (ago: number) => new Date(now - ago).toISOString();
const answer = (tool: string, input: unknown, output: unknown) => ({ tool, input, outcome: { ok: true, output } });
const mine = (c: Call) => JSON.stringify(c.input?.["projectRef"]) === JSON.stringify(projectRef);

let seq = 0;
const say = (author: string, ago: number, text: string, more: object = {}) => {
  const id = ++seq;
  return { messageId: `m${id}`, projectRef, seq: id, author, text, attachments: [], createdAt: iso(ago), state: "final", ...more };
};
const human = (ago: number, text: string, more: object = {}) => say("human", ago, text, { delivery: "turn", by: "laptop", ...more });

const start = [
  human(64 * MIN, "Which layout do receipts use from today?"),
  say("lead", 62 * MIN, "The printed one, as decided in D4. The numbers behind it are in F2, and `D4` in code stays words. D99 isn't ours, so it stays words too."),
];
const lines = [
  say("system", 40 * MIN, "Remembered: Receipts print the date in the store's own time zone.", { remembered: { scope: "project", text: "Receipts print the date in the store's own time zone." } }),
  human(38 * MIN, "Add the emails repo too, and write down how we do refunds."),
  say("system", 36 * MIN, "Added the repo acme/emails.", { setupChanged: { kind: "repo_added", names: ["acme/emails"] } }),
  say("system", 35 * MIN, "Saved a new skill, refunds: How a refund is made, checked and written on the receipt.", {
    skillSaved: { name: "refunds", why: "How a refund is made, checked and written on the receipt.", created: true, version: 1 },
  }),
  say("system", 35 * MIN, "Saved a new skill, receipts: The date and the numbers of a receipt.", {
    skillSaved: { name: "receipts", why: "The date and the numbers of a receipt.", created: false, version: 2 },
  }),
  say("lead", 34 * MIN, "Both are done. Refunds go out with the next release."),
  say("system", 20 * MIN, "Memory refreshed: +1 ~1 −1", {
    memoryRefreshed: { items: [
      { scope: "project", text: "Refunds are paid back to the card they came from." },
      { scope: "project", text: "Totals are cents, never floats, in every service.", replaced: "Totals are cents." },
      { scope: "project", text: "The old export runs on Mondays.", forgotten: true, reason: "It was switched off in September." },
    ] },
  }),
  say("system", 18 * MIN, "Waiting for an admin's OK: Every repo's checks run on the devbox first.", {
    remembered: { scope: "project", text: "Every repo's checks run on the devbox first.", hold: "waiting" },
  }),
  human(12 * MIN, "Stop, the emails come first.", { delivery: "now", client: "telegram" }),
  say("lead", 11 * MIN, "Emails first, then."),
];
const nudged = say("lead", 9 * MIN, "The new receipt page is up. Have a look at the totals in two currencies before I send it out.", {
  nudge: { at: iso(9 * MIN), reason: "the new receipt page" },
});
const wish = "Have Opus 5.6 high fast fix the export, and GPT-6.3 Astra review it.";
const chip = (name: string, model: string, more: object = {}) => ({ model, ...more, start: wish.indexOf(name), end: wish.indexOf(name) + name.length });
const wished = [
  human(9 * MIN, wish, { chips: [chip("Opus 5.6 high fast", "claude-opus-5-6", { effort: "high", speed: "fast" }), chip("GPT-6.3 Astra", "gpt-6.3-astra")] }),
  say("lead", 8 * MIN, "Both are on it."),
];
const garden = { by: "billing", lead: { handle: "lead:billing" } };
const letters = [
  say("agent", 9 * MIN, "Does the new receipt keep the tax line? The export reads it by its name.", garden),
  say("agent", 8 * MIN, "It does. The name is `tax_total` now, and this fills one to try:\n\n```sh\npnpm seed --receipts 20 --currency eur\n```", { by: "storefront", lead: { handle: "lead:storefront", to: "billing" } }),
  say("agent", 7 * MIN, "Thanks, the export takes both names until **Friday**.", garden),
  say("lead", 6 * MIN, "The billing bot is ready for the new receipts."),
  say("agent", 4 * MIN, "One thing more: the refund page still says *Total*.", garden),
];
const tail = kind === "models" ? wished : kind === "relays" ? letters : [human(2 * MIN, "Now move the emails to the new date format as well.")];
const messages = [...start, ...(kind === "lines" ? lines : []), ...(kind === "nudge" ? [nudged] : kind === "blocked" ? [say("lead", 9 * MIN, "The receipts are out.")] : tail)];
messages.forEach((m, i) => Object.assign(m, { seq: i + 1, messageId: `m${i + 1}` }));

const busy = kind === "steps" || kind === "lines" || kind === "away";
const state = {
  projectRef, needsYou: false, leadWorking: busy, lastSeq: messages.length, lastMessageAt: messages.at(-1)!.createdAt,
  ...(kind === "nudge" && { nudges: [{ messageId: nudged.messageId, at: iso(9 * MIN), reason: "the new receipt page" }] }),
};
chats[0] = state;

const laneId = `lead:${projectRef.machineId}/${projectRef.projectId}`;
const threadId = "11111111-2222-4333-8444-555555555555";
const did: [string, string, string?][] = [
  ["command", "git fetch origin main"],
  ["file_read", "packages/emails/templates/order-confirmation.tsx"],
  ["command", 'rg -n "formatDate" packages/emails'],
  ["file_change", "packages/emails/templates/order-confirmation.tsx"],
  ["command", "pnpm test --filter emails", "failed"],
  ["file_change", "src/shared/dates.ts"],
  ["file_change", "packages/emails/templates/refund.tsx"],
  ["command", "pnpm test --filter emails", "running"],
];
const steps = did.map(([what, summary, end = "completed"], i) => {
  const at = iso(110_000 - i * 13_000);
  return { kind: "action", id: `s${i}`, at, action: { at, kind: what, summary, status: end, failed: end === "failed" } };
});

const status = structuredClone(calls.find((c) => c.tool === "status_get")!.outcome.output);
const row = status.rows.find((r: any) => r.projectRef.projectId === projectRef.projectId);
if (kind === "blocked") Object.assign(row, { state: "blocked", leadWorking: false, blockedReason: "devbox paused its agents: usage limit reached", usagePausedOn: "devbox" });

fixture.calls = [
  ...calls.filter((c) => !["status_get", "agents_list", "agent_work", "decisions_list", "attachment_get"].includes(c.tool) && !(c.tool === "chat_history" && mine(c))),
  ...calls.filter((c) => c.tool === "agents_list").flatMap((c) => {
    const agents = c.outcome.output.agents.map((a: any) => (a.laneId === laneId ? { ...a, status: busy ? "working" : "idle", threadRef: { machineId: "devbox", threadId } } : a));
    return [answer("agents_list", c.input, { ...c.outcome.output, agents }), answer("agents_list", { projectRef }, { ...c.outcome.output, agents })];
  }),
  answer("chat_history", { projectRef, after: messages.length }, { messages: [], moreBefore: true, moreAfter: false, state }),
  answer("chat_history", { projectRef }, { messages, moreBefore: false, moreAfter: false, state }),
  answer("agent_work", { machineId: "devbox", threadId, limit: 40 }, { steps, running: true }),
  answer("status_get", {}, status),
  answer("decisions_list", { projectRef, limit: 500 }, { decisions: [
    { decisionId: "D4", key: "receipt.layout", value: "Receipts keep the printed layout", why: "People file them.", source: "human", scope: { projectRef }, at: iso(90 * MIN), state: "active" },
  ] }),
  answer("attachment_get", { projectRef, attachmentId: "F2", offset: 0, length: 1 }, { attachmentId: "F2", name: "receipt-totals.csv", mime: "text/csv", bytes: 48_213, dataB64: "ZA==", offset: 0 }),
];
// Nothing else comes in while it is looked at, but what the bot does.
const live = frames.find((f) => f.t === "live");
fixture.frames = [frames.find((f) => f.snapshot), live];
if (kind === "models") {
  const efforts = ["low", "medium", "high", "xhigh", "max"];
  const model = (model: string, name: string, speeds: string[] = [], more: object = {}) => ({ model, name, efforts, speeds, ...more });
  const connection = { id: "k3x9m2pq", name: "Acme", model: "acme/kimi-k3" };
  fixture.state.features.push("ai_chips");
  fixture.calls.push(
    answer("ai_chip_catalog", {}, { models: [
      model("claude-opus-5-6", "Opus 5.6", ["fast"]), model("claude-sonnet-5-6", "Sonnet 5.6"), model("gpt-6.3-astra", "GPT-6.3 Astra", ["fast"]),
      model("@k3x9m2pq/acme/kimi-k3", "acme/kimi-k3", [], { connection }),
    ] }),
    answer("ai_presets_get", {}, { presets: [{ name: "Deep work", model: "claude-opus-5-6", effort: "max" }, { name: "Quick fix", model: "gpt-6.3-astra", effort: "low", speed: "fast" }] }),
  );
}
if (kind === "relays") {
  fixture.state.features.push("chat_find_pins");
  const { messageId, seq, text, createdAt } = letters[1]!;
  const pin = { messageId, seq, text, author: "agent", by: "billing", createdAt, pinnedAt: iso(MIN), pinnedBy: { personId: "p1", name: "Ada" } };
  fixture.calls.push(answer("chat_message_pins", { projectRef }, { pins: [pin] }));
}
if (kind === "away") {
  const { hub } = fixture.state;
  const fix = "Start the workspace on that machine (`fleetd doctor` there says why it's down), or check the address and port.";
  fixture.state = { phase: "retrying", hub, reason: "Nothing is listening at devbox:4790", fix, retryAt: now + 5000 };
}
const activity = { activity: { kind: "command", text: "pnpm test --filter emails" }, since: iso(19_000) };
live.frame.lanes = [...live.frame.lanes.filter((l: any) => l.laneId !== laneId), ...(busy ? [{ laneId, status: "working", activity }] : [])];
writeFileSync(out, JSON.stringify(fixture));
