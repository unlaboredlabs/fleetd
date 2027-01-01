// Settings › Workspace › Usage in each state it has: a busy fleetd cloud team, a busy self-hosted workspace with a model
// nobody publishes a price for, a quiet week, one model only, and a workspace nobody used yet. Every figure is added up
// from one made-up list of runs (a seeded draw, the same on every build), so a page's splits add up to its totals as
// the hub's do, whichever way it cuts them.
import type { WorkspaceUsageBot, WorkspaceUsageCounts, WorkspaceUsageDay, WorkspaceUsageMember, WorkspaceUsageModel, WorkspaceUsageOutput, WorkspaceUsageTokens, WorkspaceUsageWork } from "../../src/shared/contracts/index.ts";
import { valueUsd } from "../../../../fleetd/src/shared/model_prices.ts";
import { answerHub, sam } from "../admin/index.ts";
import { Fixture, NOW, PROTOCOL } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import type { JsonObject } from "../kit/json.ts";

type Kind = WorkspaceUsageWork["kind"];
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW_MS = Date.parse(NOW);
/** The first moment of today, UTC. */
const TODAY = Math.floor(NOW_MS / DAY) * DAY;

/** A seeded draw (mulberry32): 0 up to 1. */
const draw = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};
const pick = <T>(from: readonly (readonly [T, number])[], r: number): T => {
  let left = r * from.reduce((a, [, w]) => a + w, 0);
  for (const [x, w] of from) if ((left -= w) < 0) return x;
  return (from.at(-1) as readonly [T, number])[0];
};

interface Model {
  readonly id: string;
  readonly name: string;
  readonly company?: "claude" | "openai" | "google" | "xai";
  /** Its share of each kind of work. */
  readonly on: Partial<Record<Kind, number>>;
  /** Days ago it came, and days ago the one after it took over. */
  readonly from?: number;
  readonly until?: number;
}
const COMPANY = { claude: "Claude", openai: "OpenAI", google: "Google Antigravity", xai: "Grok Build" } as const;
const MODELS: readonly Model[] = [
  { id: "claude-opus-5-6", name: "Opus 5.6", company: "claude", on: { lead: 9, agent: 3 }, from: 24 },
  { id: "claude-opus-5-5", name: "Opus 5.5", company: "claude", on: { lead: 9, agent: 3, review: 1 }, until: 21 },
  { id: "gpt-6.3-astra", name: "GPT-6.3 Astra", company: "openai", on: { agent: 6, review: 9 }, from: 70 },
  { id: "gpt-6.2-astra", name: "GPT-6.2 Astra", company: "openai", on: { agent: 6, review: 6 }, until: 66 },
  { id: "gemini-4-neon", name: "Gemini 4 Neon", company: "google", on: { agent: 6, review: 4 } },
  { id: "claude-sonnet-5-6", name: "Sonnet 5.6", company: "claude", on: { lead: 1, agent: 2 } },
  { id: "claude-haiku-5-5", name: "Haiku 5.5", company: "claude", on: { agent: 1, other: 10 } },
  { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", company: "openai", on: { agent: 1.2 } },
];
const LOCAL: Model = { id: "qwen-4-coder-local", name: "qwen-4-coder-local", on: { agent: 2 } };

interface Person {
  readonly id: string;
  readonly name: string;
  readonly role: "owner" | "admin" | "member";
  readonly weight: number;
  readonly removed?: true;
}
const PEOPLE: readonly Person[] = [
  { id: "p_aaaaaaaa", name: "Sam Rivera", role: "owner", weight: 9 },
  { id: "p_eeeeeeee", name: "Maya Lindqvist", role: "admin", weight: 6 },
  { id: "p_bbbbbbbb", name: "Alice Chen", role: "admin", weight: 4 },
  { id: "p_cccccccc", name: "Bob Okafor", role: "member", weight: 2.4 },
  { id: "p_ffffffff", name: "Theo Marchetti", role: "member", weight: 1.5 },
  { id: "p_dddddddd", name: "Dana Ito", role: "member", weight: 0.6 },
  { id: "p_gggggggg", name: "Priya Nair", role: "member", weight: 0.4, removed: true },
];
const BOTS: readonly (readonly [name: string, weight: number])[] = [
  ["Storefront", 9],
  ["Payments API", 6],
  ["Mobile app", 4.5],
  ["Data pipeline", 2.6],
  ["Infrastructure", 1.8],
  ["Docs", 1],
  ["Support desk", 0.7],
  ["Growth experiments", 0.3],
];

interface Shape {
  readonly seed: number;
  readonly cloud: boolean;
  /** Runs on a full working day. */
  readonly runs: number;
  readonly models: readonly Model[];
  readonly people: readonly Person[];
  readonly bots: readonly (readonly [string, number])[];
  /** The part of runs on the workspace's own keys. */
  readonly keyed: number;
  /** Days of runs before today that are recorded. */
  readonly history: number;
}

interface Run {
  readonly day: number;
  readonly kind: Kind;
  readonly model: Model;
  readonly bot: string;
  readonly person: Person | undefined;
  readonly ms: number;
  readonly t: { input: number; cacheRead: number; cacheWrite: number; output: number };
  readonly usd: number | undefined;
  readonly billed: boolean;
}

const KINDS: readonly (readonly [Kind, number])[] = [["lead", 5], ["agent", 4], ["review", 2.4], ["other", 1.2]];
/** Prompt sizes, of which most is served from cache, and answers, in tokens. */
const SIZE: Record<Kind, readonly [prompt: number, output: number, minutes: number]> = {
  lead: [2_600_000, 9_000, 3],
  agent: [21_000_000, 62_000, 34],
  review: [5_200_000, 17_000, 9],
  other: [60_000, 700, 0.3],
};

const runsOf = (s: Shape): Run[] => {
  const next = draw(s.seed);
  const out: Run[] = [];
  for (let ago = s.history; ago >= 0; ago--) {
    const day = TODAY - ago * DAY;
    const weekday = new Date(day).getUTCDay();
    const busy = (weekday === 0 || weekday === 6 ? 0.28 : 1) * (0.7 + 0.6 * next()) * (1 - 0.45 * (ago / 180)) * (ago === 0 ? 0.45 : 1);
    const n = Math.round(s.runs * busy);
    for (let i = 0; i < n; i++) {
      const kind = pick(KINDS, next());
      const on = s.models.filter((m) => (m.on[kind] ?? 0) > 0 && ago <= (m.from ?? Infinity) && ago >= (m.until ?? 0)).map((m) => [m, m.on[kind] ?? 0] as const);
      const [prompt, answer, minutes] = SIZE[kind];
      const size = Math.exp((next() + next() + next() - 1.5) * 1.5);
      const model = on.length > 0 ? pick(on, next()) : (s.models[0] as Model);
      const total = prompt * size;
      const fresh = total * (0.008 + 0.02 * next());
      const write = model.company === "google" || model.company === undefined ? 0 : total * (0.012 + 0.02 * next());
      const t = { input: Math.round(fresh), cacheRead: Math.round(total - fresh - write), cacheWrite: Math.round(write), output: Math.round(answer * size * (0.7 + 0.6 * next())) };
      out.push({
        day,
        kind,
        model,
        bot: pick(s.bots, next()),
        person: next() < 0.12 ? undefined : pick(s.people.map((p) => [p, p.weight] as const), next()),
        ms: Math.round(minutes * 60_000 * size),
        t,
        usd: valueUsd(model.id, t, { atMs: day }),
        billed: next() < s.keyed,
      });
    }
  }
  return out;
};

const cents = (n: number) => Math.round(n * 100) / 100;
const tokensOf = (runs: readonly Run[]): WorkspaceUsageTokens => {
  const sum = (f: (r: Run) => number) => runs.reduce((a, r) => a + f(r), 0);
  const all = (r: Run) => r.t.input + r.t.cacheRead + r.t.cacheWrite + r.t.output;
  const billed = sum((r) => (r.billed ? (r.usd ?? 0) : 0));
  const unpriced = sum((r) => (r.usd === undefined ? all(r) : 0));
  return {
    runs: runs.length,
    runMs: sum((r) => r.ms),
    inputTokens: sum((r) => r.t.input),
    cacheReadTokens: sum((r) => r.t.cacheRead),
    cacheWriteTokens: sum((r) => r.t.cacheWrite),
    outputTokens: sum((r) => r.t.output),
    valueUsd: cents(sum((r) => r.usd ?? 0)),
    ...(runs.some((r) => r.usd !== undefined && r.model.company !== "claude") ? { estimated: true } : {}),
    ...(unpriced > 0 ? { unpricedTokens: unpriced } : {}),
    ...(billed > 0 ? { billedUsd: cents(billed) } : {}),
  };
};
const group = <K>(runs: readonly Run[], by: (r: Run) => K): Map<K, Run[]> => {
  const out = new Map<K, Run[]>();
  for (const r of runs) {
    const of = out.get(by(r));
    if (of === undefined) out.set(by(r), [r]);
    else of.push(r);
  }
  return out;
};
const byValue = <T extends { tokens: WorkspaceUsageTokens }>(xs: T[]): T[] => xs.toSorted((a, b) => b.tokens.valueUsd - a.tokens.valueUsd);
const modelsOf = (runs: readonly Run[]): WorkspaceUsageModel[] =>
  byValue(
    [...group(runs, (r) => r.model)].map(([m, of]) => ({
      ...(m.company === undefined ? {} : { company: m.company, companyName: COMPANY[m.company] }),
      model: m.id,
      modelName: m.name,
      tokens: tokensOf(of),
    })),
  );

/** Everything else a person or a bot did, from its runs: the page's other figures, in step with its tokens. */
const countsOf = (s: Shape, runs: readonly Run[], person = false): WorkspaceUsageCounts => {
  const of = (k: Kind) => runs.filter((r) => r.kind === k);
  const agents = of("agent").length + of("review").length;
  const agentMs = Math.round(runs.filter((r) => r.kind !== "other").reduce((a, r) => a + r.ms, 0) * 0.8);
  const computerMs = Math.round(agentMs * 1.12);
  const merged = Math.round(of("agent").length * 0.52);
  return {
    agents,
    agentMs,
    approvals: Math.round(of("lead").length * (person ? 0.05 : 0.045)),
    ...(merged > 0 ? { askToMergeMs: Math.round((1.2 + (runs.length % 7) * 0.31) * HOUR) } : {}),
    failed: Math.round(agents * 0.035),
    merged,
    messages: Math.round(of("lead").length * 0.62),
    orders: Math.round(of("agent").length * 0.44),
    tokens: tokensOf(runs),
    // All sample runs use the default 2 CPU, 4 GB computer.
    ...(s.cloud ? { computerMs, spendCents: Math.round((computerMs / HOUR) * 3) } : {}),
  };
};

const usage = (s: Shape, runs: readonly Run[], days: 7 | 30 | 90): WorkspaceUsageOutput => {
  const since = TODAY - (days - 1) * DAY;
  const now = runs.filter((r) => r.day >= since);
  const before = runs.filter((r) => r.day >= since - days * DAY && r.day < since);
  const first = runs[0]?.day;
  const byDay = group(now, (r) => r.day);
  const total = countsOf(s, now);
  const { tokens: _, ...previous } = countsOf(s, before);
  return {
    since: new Date(since).toISOString(),
    until: NOW,
    days: Array.from({ length: days }, (_, i): WorkspaceUsageDay => {
      const of = byDay.get(since + i * DAY) ?? [];
      const c = countsOf(s, of);
      return {
        date: new Date(since + i * DAY).toISOString().slice(0, 10),
        orders: c.orders,
        merged: c.merged,
        failed: c.failed,
        agentMs: c.agentMs,
        ...(s.cloud ? { computerMs: c.computerMs ?? 0, spendCents: c.spendCents ?? 0 } : {}),
        ...(of.length === 0
          ? {}
          : {
              tokens: tokensOf(of),
              models: modelsOf(of).map((m) => ({ model: m.model, tokens: m.tokens.inputTokens + m.tokens.cacheReadTokens + m.tokens.cacheWriteTokens + m.tokens.outputTokens, valueUsd: m.tokens.valueUsd })),
            }),
      };
    }),
    total,
    previous: first !== undefined && first <= since - days * DAY ? countsOf(s, before) : previous,
    now: s.runs === 0 ? { running: 0, queued: 0, waiting: 0 } : s.runs < 10 ? { running: 1, queued: 0, waiting: 0 } : { running: 11, queued: 3, waiting: 2 },
    members: s.people
      .map((p): WorkspaceUsageMember => ({ person: { personId: p.id, name: p.name }, role: p.role, counts: countsOf(s, now.filter((r) => r.person === p), true), ...(p.removed ? { removed: true } : {}) }))
      .filter((m) => m.removed !== true || (m.counts.tokens?.runs ?? 0) > 0)
      .toSorted((a, b) => (b.counts.tokens?.valueUsd ?? 0) - (a.counts.tokens?.valueUsd ?? 0)),
    unattributed: countsOf(s, now.filter((r) => r.person === undefined)),
    bots: [...group(now, (r) => r.bot)]
      .map(([name, of]): WorkspaceUsageBot => ({ name, projectRef: { machineId: "devbox", projectId: `usage-${name.toLowerCase().replaceAll(" ", "-")}` }, counts: countsOf(s, of) }))
      .toSorted((a, b) => (b.counts.tokens?.valueUsd ?? 0) - (a.counts.tokens?.valueUsd ?? 0)),
    models: modelsOf(now),
    work: byValue([...group(now, (r) => r.kind)].map(([kind, of]) => ({ kind, models: modelsOf(of), tokens: tokensOf(of) }))),
    ...(first === undefined ? {} : { tokensSince: new Date(first + 14.25 * HOUR).toISOString() }),
    ...(s.cloud ? { currency: "USD" } : {}),
    ...(s.cloud && s.runs >= 10 && days > 7 ? { missingTokenRuns: days === 30 ? 212 : 1_204 } : {}),
    keyFallbacks:
      s.keyed === 0 || s.runs < 10
        ? []
        : [
            { at: "2026-10-19T08:12:00.000Z", person: { personId: "p_eeeeeeee", name: "Maya Lindqvist" }, projectRef: { machineId: "devbox", projectId: "usage-payments-api" }, provider: "claude", text: "Ran on the workspace key: Maya Lindqvist's Claude plan hit its limit." },
            { at: "2026-10-16T15:40:00.000Z", person: { personId: "p_cccccccc", name: "Bob Okafor" }, projectRef: { machineId: "devbox", projectId: "usage-mobile-app" }, provider: "openai", text: "Ran on the workspace key: Bob Okafor's ChatGPT sign-in was removed.", why: "signed_out" },
          ],
  };
};

const SLOW: JsonObject = {
  since: "2026-10-18T22:04:00.000Z",
  budgetMs: 300,
  counts: [],
  slowest: [
    { what: "call", name: "artifact_list", ms: 1240, at: "2026-10-19T09:58:00.000Z", waits: { db: 1180, other: 60 }, steps: [{ kind: "db", what: "read artifacts", count: 1, ms: 1180 }] },
    { what: "section", name: "settings.bot.repos", ms: 860, at: "2026-10-19T08:31:00.000Z", calls: [{ tool: "project_settings_get", ms: 790 }] },
    { what: "call", name: "pr_view", ms: 640, at: "2026-10-19T10:11:00.000Z", waits: { github: 610, other: 30 }, steps: [{ kind: "github", what: "GET pulls", count: 2, ms: 610 }] },
  ],
};

const fixture = (base: Fixture, name: string, note: string, s: Shape, as = (u: WorkspaceUsageOutput) => u): Fixture => {
  const f = answerHub(Fixture.from(base, `usage-${name}`, note), sam, true);
  if (s.cloud) {
    f.state = { phase: "live", hub: "https://acme.fleetd.dev", protocol: PROTOCOL };
    f.label = "acme";
    f.cloud = { email: "sam@example.com", hub: true };
  }
  const runs = runsOf(s);
  for (const days of [7, 30, 90] as const) f.answer("workspace_usage", { days }, as(usage(s, runs, days)));
  f.answer("timings_get", undefined, s.runs === 0 ? { ...SLOW, slowest: [] } : SLOW);
  return f;
};

/** What a workspace answers while it still adds up the runs recorded before: every figure but its tokens. */
const pending = (u: WorkspaceUsageOutput): WorkspaceUsageOutput => {
  const { models: _m, work: _w, tokensSince: _s, ...rest } = u;
  const bare = <T extends { tokens?: unknown }>({ tokens: _t, ...c }: T) => c;
  return {
    ...rest,
    tokensPending: true,
    // Its reviews were counted before the rest was.
    review: {
      runs: 412,
      agentMs: 71 * 3_600_000,
      costUsd: 318.4,
      lanes: [
        { company: "openai", companyName: "OpenAI", model: "gpt-6.3-astra", modelName: "GPT-6.3 Astra", runs: 301, agentMs: 52 * 3_600_000, inputTokens: 402_000_000, outputTokens: 1_900_000, costUsd: 236.15 },
        { company: "google", companyName: "Google", model: "gemini-4-neon", modelName: "Gemini 4 Neon", runs: 111, agentMs: 19 * 3_600_000, inputTokens: 148_000_000, outputTokens: 700_000, costUsd: 82.25 },
      ],
    },
    total: bare(u.total),
    previous: bare(u.previous),
    unattributed: bare(u.unattributed),
    days: u.days.map(({ models: _dm, tokens: _dt, ...d }) => d),
    members: u.members.map((m) => ({ ...m, counts: bare(m.counts) })),
    bots: u.bots.map((b) => ({ ...b, counts: bare(b.counts) })),
  };
};

const busy: Shape = { seed: 11, cloud: true, runs: 118, models: MODELS, people: PEOPLE, bots: BOTS, keyed: 0.14, history: 200 };

export default defineGroup({
  fixtures: (base) => [
    fixture(base("chat-empty"), "busy", "A busy fleetd cloud team: token value and cloud spend, both on the page.", busy),
    fixture(base("chat-empty"), "self", "A busy self-hosted workspace whose history began 23 days ago, with a model that has no published price.", { ...busy, seed: 7, cloud: false, models: [...MODELS, LOCAL], history: 22 }),
    fixture(base("chat-empty"), "quiet", "A few runs a day, one bot, one person.", { ...busy, seed: 3, runs: 2, people: PEOPLE.slice(0, 1), bots: BOTS.slice(0, 1), keyed: 0, history: 40 }),
    fixture(base("chat-empty"), "one-model", "Every run on one model.", { ...busy, seed: 5, cloud: false, runs: 30, models: [{ ...(MODELS[0] as Model), from: 400, on: { lead: 1, agent: 1, review: 1, other: 1 } }], people: PEOPLE.slice(0, 3), bots: BOTS.slice(0, 3), keyed: 1 }),
    fixture(base("chat-empty"), "empty", "Nobody ran anything yet.", { ...busy, runs: 0, people: PEOPLE.slice(0, 1), history: 0 }),
    fixture(base("chat-empty"), "pending", "A busy fleetd cloud team whose token history is still being added up.", busy, pending),
  ],
});
