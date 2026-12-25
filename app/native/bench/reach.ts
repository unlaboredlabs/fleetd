/**
 * What there is to find after months of work, as a fixture both apps read: today's app's chat-long one with 40 bots,
 * 400 agents at work, and for the open bot 300 pull requests, 500 reports and a hit for find. The search is then timed
 * the same in both, from outside: `bun bench/reach.ts <file>`, then bench/README.md's line.
 */
import { readFileSync, writeFileSync } from "node:fs";
type Any = Record<string, any>;

const [out] = process.argv.slice(2);
if (out === undefined) throw new Error("bun bench/reach.ts <file>");
const fixture: Any = JSON.parse(readFileSync(new URL("../../desktop/fixtures/chat-long.json", import.meta.url), "utf8"));
const now = Date.parse(fixture["now"]);
const iso = (ago: number) => new Date(now - ago).toISOString();
const HOUR = 3_600_000;

const VERBS = ["Keep", "Show", "Fix", "Speed up", "Move", "Test", "Tidy", "Add", "Explain", "Retry"];
const THINGS = [
  "the basket after signing in", "receipt dates in the store's time zone", "tax lines on invoices", "webhooks that fail once",
  "the refund button on a paid order", "prices with four decimals", "search for orders by e-mail", "the checkout summary on small phones",
  "the monthly export", "the address form for Austria", "card payments that need a second step", "stock counts across two warehouses", "the report for the accountant",
];
const said = (i: number) => `${VERBS[i % VERBS.length]!} ${THINGS[(i * 7 + Math.floor(i / 10)) % THINGS.length]!}`;
const PLACES = ["Lisbon", "Vienna", "Turin", "Ghent", "Porto", "Graz", "Leeds", "Malmo", "Basel", "Cork"];
const WHAT = ["shop", "warehouse", "returns", "support"];

const snapshot: Any = fixture["frames"].find((f: Any) => f["t"] === "snapshot").snapshot;
const [first] = snapshot["projects"] as Any[];
const titles = PLACES.flatMap((place) => WHAT.map((what) => `${place} ${what}`));
const more = titles.slice(0, 40 - snapshot["projects"].length).map((title, i) => ({
  ...first, title, projectId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, workspaceRoot: `/home/dev/src/${title}`,
  lastActivityAt: iso((i + 1) * 5 * HOUR), threads: { failed: 0, idle: 0, running: 0, waiting: 0 },
}));
snapshot["projects"].push(...more);
const refOf = (p: Any) => ({ machineId: p["machineId"], projectId: p["projectId"] });

const listed: Any[] = fixture["calls"].find((c: Any) => c["tool"] === "agents_list").outcome.output.agents;
const one = listed.find((a) => a["role"] !== "lead" && a["pr"]) ?? listed.find((a) => a["role"] !== "lead");
if (!one) throw new Error("chat-long has no agent to copy");
const { live: _, ...agent } = one;
for (let i = 0; i < 400; i++) {
  const bot = snapshot["projects"][i % 40];
  const taskId = `T${String(1000 + i)}`;
  listed.push({ ...agent, taskId, laneId: taskId, title: said(i), role: "writer", status: "working", projectRef: refOf(bot), projectTitle: bot.title, startedAt: iso(i * 60_000) });
}

const projectRef = refOf(first!);
const REPO = "acme/storefront";
const prs = Array.from({ length: 300 }, (_, i) => ({
  repo: REPO, number: 1300 - i, title: said(i + 3), state: i < 12 ? "open" : "merged", url: `https://github.com/${REPO}/pull/${String(1300 - i)}`,
}));
const artifacts = Array.from({ length: 500 }, (_, i) => ({
  name: `report-${String(i)}`,
  newest: { name: `report-${String(i)}`, version: 1, title: `Report: ${said(i + 5)}`, format: "md", bytes: 4000, at: iso(i * 4 * HOUR), by: "lead" },
}));
const answer = (tool: string, input: Any, output: Any) => fixture["calls"].push({ tool, input, outcome: { ok: true, output } });
answer("pr_list", { projectRef }, { at: fixture["now"], prs });
answer("artifacts_list", { projectRef }, { artifacts, files: [] });
// What the hub would say to "checkout": its newest 30, by the messages the file itself holds.
const seen = new Map<string, Any>();
for (const call of fixture["calls"] as Any[])
  if (call["tool"] === "chat_history" && call["input"].projectRef?.projectId === projectRef.projectId)
    for (const m of call["outcome"].output.messages as Any[]) seen.set(m["messageId"], m);
const said_ = [...seen.values()].filter((m) => /checkout/iu.test(m["text"])).sort((a, b) => b["seq"] - a["seq"]);
const hits = said_.slice(0, 30).map((m) => {
  const whole = m["text"].replaceAll(/[`*#]/gu, "").replaceAll(/\s+/gu, " ").trim();
  const from = Math.max(0, whole.search(/checkout/iu) - 40);
  const text = `${from > 0 ? "…" : ""}${whole.slice(from, from + 160)}`;
  const marks = [...text.matchAll(/checkout/giu)].map((at) => [at.index, at.index + 8]);
  return { messageId: m["messageId"], seq: m["seq"], createdAt: m["createdAt"], author: m["author"], text, marks };
});
answer("chat_find", { projectRef }, { hits, more: said_.length > 30, count: said_.length });

answer("chat_message_pins", { projectRef }, { pins: [] });

// Today's app has find only where the workspace says it does.
fixture["state"].features.push("chat_find_pins");
fixture["name"] = "reach";
writeFileSync(out, JSON.stringify(fixture));
