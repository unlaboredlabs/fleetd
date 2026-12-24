// One made-up workspace as each of its people sees it, for the pictures of the administration pages in this app and in
// today's: today's own fixtures of a busy workspace, with a plan, sign-in, spend limits and the browsers' way out.
//
//   bun app/native/qa/admin.ts <empty folder>
//   FLEETD_FIXTURE=<folder>/owner.json cargo run -p ui --example scenes -- --scene settings-people --snap people.png
//
// Today's app takes the same files with FLEETD_FIXTURE_DIR=<folder> FLEETD_FIXTURE=owner.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { LEFT_OUT } from "../../desktop/fixtures/cloud/index.ts";
import { adding, computers, moving, nothing } from "./machines.ts";

const [out] = process.argv.slice(2);
if (out === undefined) throw new Error("bun app/native/qa/admin.ts <empty folder>");
mkdirSync(out, { recursive: true });

type Json = Record<string, any>;
const file = (name: string) => readFileSync(new URL(`../../desktop/fixtures/${name}.json`, import.meta.url), "utf8");
// This app's pictures go by the computer's clock, so everything moves by whole days to today.
const DAY = 86_400_000;
const then = Date.parse((JSON.parse(file("usage-busy")) as Json).now);
const moved = Math.floor(Date.now() / DAY) - Math.floor(then / DAY);
const move = (text: string) =>
  text.replace(/"(20\d\d-\d\d-\d\d)(T[\d:.]+Z)?"/gu, (all, day: string, time: string | undefined) => {
    const to = Date.parse(day) + moved * DAY;
    return Number.isNaN(to) ? all : `"${new Date(to).toISOString().slice(0, 10)}${time ?? ""}"`;
  });
const read = (name: string): Json => JSON.parse(move(file(name)));
const NOW = then + moved * DAY;
const at = (days: number) => new Date(NOW + days * DAY).toISOString();

const answer = (f: Json, tool: string, output: Json, input?: Json) => {
  f.calls = f.calls.filter((c: Json) => c.tool !== tool || input !== undefined);
  f.calls.push({ tool, ...(input && { input }), outcome: { ok: true, output } });
};
const said = (f: Json, tool: string): Json => f.calls.find((c: Json) => c.tool === tool).outcome.output;

const invites = [
  { inviteId: "inv_2b7c90d1e4", email: "lee@example.com", role: "admin", createdAt: at(-0.7), expiresAt: at(6.3) },
  { inviteId: "inv_0a91f3c2b8", email: "kai@example.com", role: "member", createdAt: at(-5), expiresAt: at(2) },
];
const signin = {
  domains: [
    { domain: "acme.example", state: "verified" },
    { domain: "acme-labs.example", state: "pending" },
  ],
  require: null,
  domainJoin: true,
};
const plans = [
  { key: "solo", name: "Solo", priceCents: 2000, creditsCents: 1000, agentsAtOnce: 10 },
  { key: "team", name: "Team", priceCents: 10_000, creditsCents: 6000, agentsAtOnce: 50 },
  { key: "scale", name: "Scale", priceCents: 50_000, creditsCents: 35_000, agentsAtOnce: 200 },
];
const topUps = [2500, 10_000, 50_000].map((cents) => ({ key: `credits_${String(cents / 100)}`, priceCents: cents, creditsCents: cents }));
const rates = [
  { cpu: 2, memGb: 4, centsPerHour: 12 },
  { cpu: 4, memGb: 8, centsPerHour: 24 },
  { cpu: 8, memGb: 16, centsPerHour: 48 },
];
const today = new Date(NOW);
const first = (months: number) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + months, 1)).toISOString();
const month = { from: first(0), to: first(1) };
const limits = {
  members: [
    { personId: "p_aaaaaaaa", name: "Sam Rivera", limitCents: null, spentCents: 1870, stopped: false },
    { personId: "p_bbbbbbbb", name: "Alice Chen", limitCents: 5000, spentCents: 1412, stopped: false },
    { personId: "p_cccccccc", name: "Bob Okafor", limitCents: 500, spentCents: 500, stopped: true },
    { personId: "p_dddddddd", name: "Dana Ito", limitCents: null, spentCents: 0, stopped: false },
  ],
  bots: [
    { projectId: "dcffccea-c5a7-40a6-940d-7f70239ffa22", name: "storefront", limitCents: 2500, spentCents: 2104, stopped: false },
    { projectId: "67be1c66-b1dd-446c-a185-33baa907bb5c", name: "billing", limitCents: null, spentCents: 1678, stopped: false },
  ],
};
const billing = {
  setUp: true,
  providedOn: true,
  currency: "usd",
  plan: { ...plans[1], status: "active", paidThrough: at(12), renews: true, periodEnd: at(12) },
  credits: { leftCents: 4218, capCents: 10_000, capSpentCents: 3782, expiring: { cents: 1200, at: at(12) } },
  free: null,
  usage: { ...month, seconds: 612_000, cents: 3782, bySize: [{ cpu: 2, memGb: 4, seconds: 414_000, cents: 1380 }, { cpu: 4, memGb: 8, seconds: 162_000, cents: 1080 }, { cpu: 8, memGb: 16, seconds: 99_150, cents: 1322 }] },
  held: null,
  notice: null,
  canBuy: true,
  customer: true,
  plans,
  topUps,
  rates,
  warnings: { on: true, percents: [50, 80, 100], lowCredits: true },
  warned: null,
  limits,
  recordingsKeptDays: 90,
};
/** A workspace of its first day: nothing bought, the free dollar used up. */
const fresh = {
  ...billing,
  plan: null,
  credits: { leftCents: 0, capCents: null, capSpentCents: 100, expiring: null },
  free: { grantCents: 100, leftCents: 0, expires: at(29) },
  usage: { ...month, seconds: 30_000, cents: 100, bySize: [{ cpu: 2, memGb: 4, seconds: 30_000, cents: 100 }] },
  held: "empty",
  notice: { message: "The free $1 of computer time is used up, so work on fleetd's computers waits.", fix: "Choose a plan or add credits.", action: "buy" },
  customer: false,
  limits: { members: [{ ...limits.members[0], spentCents: 100 }], bots: [] },
  recordingsKeptDays: 30,
};

const through = [
  { machineId: "devbox", name: "devbox", online: true },
  { machineId: "buildbox", name: "buildbox", online: true },
];
const chosen = { changedAt: at(-3), changedBy: "Sam Rivera" };
/** Which way the browsers go out: one for each, so every way has its picture. */
const ways = {
  Sam: { mode: "machine", machineId: "buildbox", machineName: "buildbox", machineOnline: true, address: "203.0.113.24", ...chosen },
  Alice: { mode: "proxy", proxy: { scheme: "socks5", host: "2001:db8::17", port: 1080 }, address: "2001:db8::17", ...chosen },
  Bob: { mode: "off" },
};

/** What a bot did without asking: some of it again and again, from a checker's reason to none at all. */
const did: [what: string, by: "checker" | "yolo", reason?: string][] = [
  ["Send on mail to sam@example.com", "checker", "You asked it to send the weekly report to Sam."],
  ["Open example.org", "yolo"],
  ["Open example.org", "yolo"],
  ["Open example.org", "yolo"],
  ["Run `create_issue` on linear: Checkout fails for guests with a saved card from another country", "checker"],
  ["Share a file in Google Drive with alice@example.com", "checker", "The plan names Alice as its reader, and the file is the plan's own."],
  ["Post to #releases on slack", "yolo"],
  ["Open docs.example.com", "yolo"],
  ["Send on mail to dana@example.com", "checker", "It answers Dana's question in this chat."],
];
const allowed = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => {
    const [what, by, reason] = did[(from + i) % did.length]!;
    return { at: at(-0.02 - (from + i) * 0.11), by, what, tool: "WebFetch", ...(reason && { reason }), ...(by === "checker" && { messageId: `m_${String(from + i)}` }) };
  });
/** A busy bot, one with a few, and one with none. */
function ran(f: Json): void {
  const approvals = { mode: "checker", model: "claude-sonnet-5-5", effort: "medium", defaults: true };
  for (const [i, { machineId, projectId }] of f.frames[0].snapshot.projects.toSorted((a: Json, b: Json) => a.title.localeCompare(b.title)).entries()) {
    const log = i === 0 ? allowed(0, 25) : i === 1 ? allowed(4, 3) : [];
    answer(f, "project_approvals", { approvals, log, total: i === 0 ? 75 : log.length, ...(i === 0 && { older: 50 }) }, { machineId, projectId, limit: 25 });
    if (i === 0) answer(f, "project_approvals", { approvals, log: allowed(25, 50), total: 75 }, { machineId, projectId, limit: 50, before: 50 });
  }
  const audit = said(f, "audit_list");
  const old = (n: number, days: number, summary: string) => ({ ...audit.events[0], n, at: at(days), kind: "bot.settings", summary });
  answer(f, "audit_list", { ...audit, events: [...audit.events, old(8204, -40, "Set who merges to fleetd"), old(3, -400, "Made the bot \"storefront\"")] });
}

/** The workspace as `person` sees it, on fleetd cloud or on a computer of its own. */
function seen(person: "Sam" | "Alice" | "Bob", cloud: boolean): Json {
  const f = read(cloud ? "usage-busy" : "usage-self");
  const people = said(f, "people_list");
  const me = people.people.find((p: Json) => p.name.startsWith(person));
  const admin = me.role !== "member";
  answer(f, "people_list", { ...people, me: me.personId });
  answer(f, "hub_info", { ...said(f, "hub_info"), admin, me, ...(cloud && { leftOut: LEFT_OUT }) });
  // The two answers that say how many agents fit agree, as a workspace's own do.
  answer(f, "fleetd_status", { ...said(f, "fleetd_status"), slots: f.frames[0].snapshot.slots });
  ran(f);
  if (cloud) answer(f, "browser_egress_get", { ...ways[person], machines: through, hubBoxKey: f.frames[0].snapshot.machines[0].boxPubKey });
  if (cloud) f.cloud = { email: `${person.toLowerCase()}@example.com`, hub: true, invites, signin, billing: admin ? billing : { ...billing, canBuy: false, limits: { members: [limits.members[2]], bots: [] } } };
  return f;
}
/** The same with no computer connected. */
function without(f: Json): Json {
  const s = f.frames[0].snapshot;
  s.machines = [];
  nothing(f, f.cloud !== undefined, answer);
  answer(f, "machine_roles", { ...said(f, "machine_roles"), machines: [] });
  answer(f, "usage_status", { machines: [] });
  answer(f, "share_links_list", { enabled: false, links: [] });
  if (f.cloud) answer(f, "browser_egress_get", { mode: "off", machines: [], hubBoxKey: said(f, "browser_egress_get").hubBoxKey });
  if (f.cloud) f.cloud.billing = fresh;
  return f;
}

/** Its browsers can't go out: the chosen computer is off. */
function stuck(f: Json): Json {
  const problem = "buildbox is offline, so agents can't open a browser until it's back.";
  const machines = [through[0], { ...through[1], online: false }];
  answer(f, "browser_egress_get", { ...said(f, "browser_egress_get"), address: undefined, machineOnline: false, machines, problem });
  return f;
}

const all: Record<string, Json> = {
  owner: seen("Sam", true),
  admin: seen("Alice", true),
  member: seen("Bob", true),
  none: without(seen("Sam", true)),
  stuck: stuck(seen("Sam", true)),
  "own-owner": seen("Sam", false),
  "own-admin": seen("Alice", false),
  "own-member": seen("Bob", false),
  "own-none": without(seen("Sam", false)),
  machines: computers(seen("Alice", true), true, answer, at),
  "own-machines": computers(seen("Alice", false), false, answer, at),
  "add-goes": adding(computers(seen("Alice", false), false, answer, at), false, answer, at),
  "add-failed": adding(computers(seen("Alice", false), false, answer, at), true, answer, at),
  ...moving(() => computers(seen("Alice", false), false, answer, at), answer, at),
  // Usage where little ran, where one model did, where nothing did, and while the workspace still counts.
  quiet: read("usage-quiet"),
  one: read("usage-one-model"),
  empty: read("usage-empty"),
  pending: read("usage-pending"),
};
for (const [name, f] of Object.entries(all)) writeFileSync(path.join(out, `${name}.json`), JSON.stringify({ ...f, name }));
