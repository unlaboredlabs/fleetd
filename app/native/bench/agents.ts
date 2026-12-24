/**
 * The panel after months of a busy bot, as a fixture both apps read: today's app's chat-long one (539 messages) whose
 * bot has 240 agents at work in 60 orders, one of them with 1,200 agents that ended, and an agent with 5,000 steps.
 * `bun bench/agents.ts <file>`, then bench/README.md's lines.
 */
import { readFileSync, writeFileSync } from "node:fs";
type Any = Record<string, any>;

const [out] = process.argv.slice(2);
if (out === undefined) throw new Error("bun bench/agents.ts <file>");
const read = (name: string): Any => JSON.parse(readFileSync(new URL(`../../desktop/fixtures/${name}.json`, import.meta.url), "utf8"));
const fixture = read("chat-long");
const from = read("dms-relays");
const now = Date.parse(fixture["now"]);
const MIN = 60_000;
const iso = (ago: number) => new Date(now - ago).toISOString();
const uuid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;

const VERBS = ["Keep", "Show", "Fix", "Speed up", "Move", "Test", "Tidy", "Add", "Explain", "Retry"];
const THINGS = ["the basket after signing in", "receipt dates in the store's time zone", "tax lines on invoices", "webhooks that fail once", "the refund button on a paid order", "prices with four decimals", "search for orders by e-mail"];
const said = (i: number) => `${VERBS[i % VERBS.length]!} ${THINGS[(i * 3 + Math.floor(i / 10)) % THINGS.length]!}`;
const DID = [
  { kind: "command", text: "pnpm test --filter storefront-checkout -- --reporter=dot" }, { kind: "edit", path: "src/checkout/receipt/formatReceiptDate.ts" },
  { kind: "read", path: "site/pricing/plans.json" }, { kind: "tool", name: "gh", detail: "pr view 214 --json reviews" },
];

const snapshot: Any = fixture["frames"].find((f: Any) => f["t"] === "snapshot").snapshot;
const bot = (snapshot["projects"] as Any[]).find((p) => p["title"] === "storefront")!;
const projectRef = { machineId: bot["machineId"], projectId: bot["projectId"] };
const page = from["calls"].find((c: Any) => c["tool"] === "order_get" && c["input"]["workstreamId"] === "W1").outcome.output;
const model: Any = page["order"]["lanes"][0];
const over: Any = page["doneLanes"][0];
const { live: _, ...plain } = model;

const live = (id: string, i: number, at: string) => ({
  laneId: id, status: "working", spark: { endAt: at, samples: Array.from({ length: 30 }, (_, k) => (i * 7 + k * 5) % 9) },
  tokens: { input: 1200 + i, output: 800 + i * 9, cacheRead: 40_000 + i * 300, live: true }, activity: { activity: DID[i % DID.length], since: at },
});
const lane = (i: number): Any => ({ ...plain, laneId: `T${i + 1}`, taskId: `T${i + 1}`, title: said(i), status: "working", startedAt: iso((3 + i) * MIN), branch: `fleetd/part-${i}`, threadRef: { machineId: "devbox", threadId: uuid(i) }, live: live(`T${i + 1}`, i, iso(0)) });
const lanes = Array.from({ length: 240 }, (_, i) => lane(i));
const orders = Array.from({ length: 60 }, (_, i) => ({
  ...page["order"], workstreamId: `W${i + 1}`, title: said(i + 4), projectRef, lanes: lanes.slice(i * 4, i * 4 + 4), prs: [], settled: i === 0 ? 1200 : 6, total: i === 0 ? 1204 : 10,
  createdAt: iso((i + 1) * 90 * MIN), updatedAt: iso(i * MIN),
}));
const doneLanes = Array.from({ length: 1200 }, (_, i) => ({
  ...over, laneId: `T${i + 1001}`, taskId: `T${i + 1001}`, title: said(i + 9), threadRef: { machineId: "devbox", threadId: uuid(i + 1001) },
  startedAt: iso((i + 1) * 108 * MIN + 40 * MIN), endedAt: iso((i + 1) * 108 * MIN), live: { ...over["live"], laneId: `T${i + 1001}` },
}));

const steps = Array.from({ length: 5000 }, (_, i) => {
  const at = iso((5000 - i) * 5_000);
  if (i % 5 === 4) return { kind: "message", id: `o${i}`, at, role: "assistant", text: `The zone comes from the store now. Next the helper that the emails and \`src/shared/dates${i}.ts\` share.` };
  return { kind: "action", id: `o${i}`, at, action: { at, kind: i % 2 ? "command" : "file_read", summary: i % 2 ? `rg -n "formatDate${i}" src/checkout` : `src/checkout/receipt/part${i}.ts`, status: "completed", failed: false } };
});
const listed: Any[] = fixture["calls"].find((c: Any) => c["tool"] === "agents_list").outcome.output.agents;
const kept = listed.filter((a) => a["projectRef"]?.projectId !== projectRef.projectId || a["role"] === "lead");
const agents = [...kept, ...orders.flatMap((o) => o.lanes.map((l: Any) => ({ ...l, projectRef, projectTitle: "storefront", workstreamId: o.workstreamId, orderTitle: o.title })))];

const mine = /^(agents_list|orders_board|order_get|agent_work|agent_messages|task_get)$/u;
const answer = (tool: string, input: Any, output: Any) => ({ tool, input, outcome: { ok: true, output } });
const thread = { machineId: "devbox", threadId: uuid(0) };
const PAGE = 40;
const pages = Array.from({ length: steps.length / PAGE }, (_, i) => i).toReversed().map((i) => {
  const end = steps.length - i * PAGE;
  const more = end - PAGE > 0 ? { before: `p${i + 1}` } : {};
  return answer("agent_work", { ...thread, ...(i > 0 && { before: `p${i}` }) }, { steps: steps.slice(end - PAGE, end), ...more, running: true });
});
fixture["calls"] = [
  answer("agents_list", {}, { at: iso(0), agents }),
  answer("orders_board", { projectRef }, { at: iso(0), next: "", orders, trains: [] }),
  ...orders.map((o, i) => answer("order_get", { workstreamId: o.workstreamId }, { ...page, order: o, doneLanes: i === 0 ? doneLanes : doneLanes.slice(0, 6), steers: [] })),
  ...pages,
  answer("agent_messages", { projectRef }, { messages: [], more: false, total: 0 }),
  ...fixture["calls"].filter((c: Any) => !mine.test(c["tool"])),
];
// The feed: every agent's row, once.
const feed = [{ t: "live", frame: { at: iso(0), full: true, lanes: lanes.map((l) => l.live) } }];
fixture["frames"] = [...fixture["frames"].filter((f: Any) => f["t"] !== "live"), ...feed];
fixture["name"] = "panel-months";
writeFileSync(out, JSON.stringify(fixture));
