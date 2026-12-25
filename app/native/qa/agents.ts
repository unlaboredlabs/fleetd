// Agents at work and over, made up, for this app's pictures and today's app's alike: today's "dms-relays" fixture with
// what the hub keeps of agents that ended, what they were told, and the screen one of them used.
//
//   bun app/native/qa/agents.ts <file> [steps an agent did]
//   FLEETD_FIXTURE=<file> cargo run -p ui --example scenes -- --scene panel-over --snap over.png
import { readFileSync, writeFileSync } from "node:fs";

const [out, many = "14"] = process.argv.slice(2);
if (out === undefined) throw new Error("bun app/native/qa/agents.ts <file> [steps an agent did]");
const fixture = JSON.parse(readFileSync(new URL("../../desktop/fixtures/dms-relays.json", import.meta.url), "utf8"));
type Call = { tool: string; input?: Record<string, unknown>; outcome: { ok: boolean; output?: any } };
const calls = fixture.calls as Call[];
const now = Date.parse(fixture.now);
const MIN = 60_000;
const iso = (ago: number) => new Date(now - ago).toISOString();
const answer = (tool: string, input: unknown, output: unknown) => ({ tool, input, outcome: { ok: true, output } });
const refused = (tool: string, input: unknown, code: string) => ({ tool, input, outcome: { ok: false, error: { code, message: code } } });

const orderOf = calls.find((c) => c.tool === "order_get" && c.input?.["workstreamId"] === "W1")!.outcome.output;
const [first, second] = orderOf.doneLanes;
const projectRef = calls.find((c) => c.tool === "agent_messages")!.input!["projectRef"];

// What a person told the first agent at work: one it hasn't read, one it answered, one that never reached it.
const steer = (n: number, ago: number, more: object) => ({
  id: `S${n}`, projectRef, target: { taskId: orderOf.order.lanes[0].taskId }, by: { kind: "human", keyId: "me" }, mode: "queue",
  queuedAt: iso(ago), text: "", ...more,
});
orderOf.steers = [
  steer(9, 1 * MIN, { stage: "queued", text: "Keep the old export until the emails have moved, and say so in the pull request." }),
  steer(8, 6 * MIN, { stage: "acknowledged", text: "Also cover the summer time change.", ackExcerpt: "Yes: a test for the last Sunday of March and of October is in." }),
  steer(7, 14 * MIN, {
    stage: "failed", text: "Use the store's zone from the settings, not from the address.",
    detail: "the session ended while this was on its way: thread not running",
  }),
];

const report = `Receipts now print the date in the store's own time zone, in every language the shop has.

- \`formatReceiptDate\` takes the zone from the store and no longer from the server.
- The emails, the printed receipt and the share page all go through it. T5 has what it needs for the share route.
- The old export stays in \`receipt/format.ts\` until the email templates move.

| Where | Before | Now |
| --- | --- | --- |
| Berlin, 19 Oct 23:30 | 20/10/2026 | 19.10.2026 |
| New York, 19 Oct 23:30 | 20/10/2026 | 10/19/2026 |

Checked with \`pnpm test --filter storefront-checkout\`: 214 pass. What I didn't touch: invoices still print the server's day.`;

const files = [
  { path: "src/checkout/receipt/formatReceiptDate.ts", additions: 34, deletions: 12 },
  { path: "src/checkout/receipt/formatReceiptDate.test.ts", additions: 88, deletions: 3 },
  { path: "src/shared/dates.ts", additions: 9, deletions: 0 },
  { path: "packages/emails/templates/order-confirmation/receipt/partials/ReceiptDateLine.tsx", additions: 4, deletions: 6 },
  { path: "docs/receipt.png", additions: 0, deletions: 0 },
];
const commits = [
  { sha: "4f1c9ae", subject: "Receipts: print the date in the store's time zone" },
  { sha: "b07d2e4", subject: "Receipts: one helper for the emails, the print and the share page, and a test for each language" },
];
const did: [string, string][] = [
  ["command", 'rg -n "formatDate" src/checkout/receipt'],
  ["file_read", "src/checkout/receipt/formatReceiptDate.ts"],
  ["file_change", "src/checkout/receipt/formatReceiptDate.ts"],
  ["command", "pnpm test --filter storefront-checkout"],
  ["web_search", "Intl.DateTimeFormat timeZone de-DE"],
  ["file_change", "src/shared/dates.ts"],
];
const steps = Array.from({ length: Number(many) }, (_, i) => {
  const at = iso(26 * MIN - (i * 9 * MIN) / Number(many));
  if (i % 5 === 4) return { kind: "message", id: `o${i}`, at, role: "assistant", text: "The zone comes from the store now. Next the helper that the emails and `src/shared/dates.ts` share." };
  const [kind, summary] = did[i % did.length]!;
  const failed = i % 11 === 3;
  return { kind: "action", id: `o${i}`, at, action: { at, kind, summary, status: failed ? "failed" : "completed", failed, ...(failed && { exitCode: 1, output: "FAIL src/checkout/receipt/formatReceiptDate.test.ts\n  × prints 19.10.2026 for de-DE\n    expected '20.10.2026' to be '19.10.2026'\n\nTests  1 failed | 213 passed (214)" }) } };
});
steps.push({ kind: "message", id: "o-last", at: iso(17 * MIN), role: "assistant", text: report });

const task = (lane: any, more: object) => ({
  attempt: 1, branch: lane.branch, createdAt: lane.startedAt, startedAt: lane.startedAt, endedAt: lane.endedAt, effort: lane.effort,
  kind: "write", model: lane.model, modelName: lane.modelName ?? "Opus 5.5", profile: lane.profile, projectRef, prompt: "", state: "done", taskId: lane.taskId,
  threadRef: lane.threadRef, title: lane.title, workstreamId: "W1", size: "4/8", ...more,
});
const told = calls.find((c) => c.tool === "session_prompt_get" && c.outcome.ok)!.outcome.output;
const prompt = `You are fleetd agent T1 (write) for workstream W1 in bot storefront: Receipts show the store's own time

## Task
Goal: a receipt prints its date in the **store's** time zone, not the server's.

Done when \`de-DE\` prints 19.10.2026 for a sale at 23:30 in Berlin, and a test keeps it.

## Rules
- Work on your branch, never on main.
- Open a ready pull request; the train reviews and merges it.
- Run only the tests that cover what you changed.
`;
const session = (thread: string) => ({
  ...told,
  session: {
    ...told.session,
    startedAt: iso(40 * MIN),
    text: prompt,
    threadId: thread,
    refs: told.session.refs.map((r: object, i: number) => (i === 1 ? { ...r, scope: "global" } : i === 3 ? { ...r, scope: "project" } : r)),
  },
});
const thread1 = "6aacd21e-ee9a-45f1-b2d1-55ced592d265";
const ref = (lane: any) => ({ machineId: lane.threadRef.machineId, threadId: lane.threadRef.threadId });
const TEST = ["hunk 40 40", " describe(\"formatReceiptDate\", () => {", "-  test(\"prints the date\", () => {", "-    expect(formatReceiptDate(sale)).toBe(\"20/10/2026\");",
  "+  test.each([[\"de-DE\", \"19.10.2026\"], [\"en-US\", \"10/19/2026\"], [\"en-GB\", \"19/10/2026\"]])(\"%s prints the store's day\", (language, day) => {",
  "+    const store = { zone: \"Europe/Berlin\", language };", "+    expect(formatReceiptDate(sale, store)).toBe(day);", "   });", " });"];
let [o, n] = [40, 40];
const diff = TEST.map((l) => l.startsWith("hunk") ? { kind: "hunk", old: o, new: n, text: "sale" }
  : l.startsWith("+") ? { kind: "add", new: n++, text: l.slice(1) }
  : l.startsWith("-") ? { kind: "del", old: o++, text: l.slice(1) }
  : { kind: "context", old: o++, new: n++, text: l.slice(1) });
const pull = "https://github.com/acme/storefront/pull/214";
const lanes = [...orderOf.order.lanes, ...orderOf.doneLanes] as { taskId: string; title: string }[];
const names = [...lanes.map((l) => ({ id: l.taskId, title: l.title })), { id: "W1", title: orderOf.order.title }];
// What is pinned in the chat, newest first: the lead's words, the person's own, and somebody else's from last year.
const pin = (messageId: string, author: string, ago: number, text: string, by: object, more = {}) => ({
  messageId, seq: Number(messageId.slice(1)), author, text, createdAt: iso(ago), pinnedAt: iso(ago - 2 * MIN), pinnedBy: by, ...more,
});
const DAY = 24 * 60 * MIN;
const ada = { personId: "ada", name: "Ada Okafor" };
const pins = [
  pin("m1", "lead", 15 * MIN, "Share card is built. Two calls before I ship it: 1. Copy link: publish a frozen PNG at a public URL? 2. Headline: how literal should it be, and who signs it off", ada),
  pin("m7", "human", 5 * MIN, "actually nvm the second email, it's being deleted", ada, { by: "laptop" }),
  pin("m3", "lead", 12 * DAY, "Releases go out on Tuesdays and Thursdays before noon, never on a Friday.", ada),
  pin("m2", "human", 400 * DAY, "The brand colours, the logo and the fonts are in the shared folder.", ada, { person: ada }),
];
const mine = [
  answer("chat_message_pins", { projectRef }, { pins }),
  answer("names_get", undefined, { names }),
  answer("task_get", { taskId: first.taskId }, { task: task(first, { pr: pull, result: { at: first.endedAt, status: "done", tail: report, parts: [{ kind: "text", text: report }], prUrl: pull, files, commits } }) }),
  answer("task_get", { taskId: second.taskId }, { task: task(second, { kind: "read", state: "failed", size: undefined, result: { at: second.endedAt, status: "failed", tail: "" } }) }),
  refused("task_get", { taskId: orderOf.doneLanes[2].taskId }, "not_found"),
  answer("pr_diff", { repo: "acme/storefront", number: 214, path: files[1]!.path }, { headSha: "4f1c9ae".padEnd(40, "0"), lines: diff, total: diff.length }),
  answer("agent_work", { ...ref(first), limit: 40 }, { steps: steps.slice(-40), ...(steps.length > 40 && { before: "earlier" }), running: false }),
  answer("agent_work", { ...ref(second), limit: 40 }, { steps: [], running: false }),
  answer("session_prompt_get", { machineId: "devbox", threadId: thread1 }, session(thread1)),
  answer("session_prompt_get", ref(first), session(ref(first).threadId)),
  answer("browser_sessions", { projectRef }, {
    retention: { maxGbPerProject: 5, retentionDays: 14 }, waits: [],
    sessions: [{ sessionId: "Bda813e7bb3877f4fca5494357cb97cbf", projectRef, threadId: ref(first).threadId, taskId: first.taskId, purpose: "Open a receipt of the live shop", state: "recorded", control: "agent", startedAt: iso(25 * MIN), endedAt: iso(20 * MIN), machineId: "devbox", files: [{ file: "actions", bytes: 2506 }, { file: "video", bytes: 129334 }] }],
  }),
];
fixture.calls = [...mine, ...calls];
fixture.state.features = [...fixture.state.features, "browser_sessions", "names", "chat_find_pins"];
writeFileSync(out, JSON.stringify(fixture));
