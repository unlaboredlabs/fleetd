// @vitest-environment happy-dom
// Usage & billing: tokens and their value lead, each split adds up to the total, Cloud spend stays apart from Token
// value, a switch of period keeps the old figures until the new ones come, and an older workspace without token figures
// keeps its page. It revalidates workspace_usage on remount so live usage.now counters never stay stale for 60s.
import { notifyManager } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceUsageOutput, WorkspaceUsageTokens } from "../../../shared/contracts";
import { live, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { Usage } from "./Usage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// What a query learns reaches the page in the same turn as its answer. By default the library tells it on a
// `setTimeout(0)` of its own, set just after the one `settle` waits on: when a millisecond passed between the two, the
// test looked at the page first.
notifyManager.setScheduler(queueMicrotask);

const counts = (orders: number) => ({
  orders,
  agents: orders * 2,
  agentMs: orders * 3_600_000,
  merged: orders,
  failed: 0,
  messages: orders * 3,
  approvals: orders,
});

const usageFor = (days: number, running: number): WorkspaceUsageOutput => ({
  since: "2026-10-01T00:00:00.000Z",
  until: "2026-10-20T00:00:00.000Z",
  days: [
    { date: "2026-10-18", orders: days, merged: Math.floor(days / 2), failed: 0, agentMs: days * 600_000 },
    { date: "2026-10-19", orders: days + 1, merged: Math.floor(days / 2), failed: 0, agentMs: days * 600_000 },
  ],
  total: counts(days),
  previous: counts(Math.max(1, days - 2)),
  now: { running, queued: 0, waiting: 0 },
  members: [],
  unattributed: counts(0),
  bots: [],
  keyFallbacks: [],
});

const sum = (input: number, valueUsd: number, more: Partial<WorkspaceUsageTokens> = {}): WorkspaceUsageTokens => ({
  runs: 1,
  runMs: 3_600_000,
  inputTokens: input,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  valueUsd,
  ...more,
});
const model = (id: string, name: string, tokens: WorkspaceUsageTokens, company?: "claude" | "openai") => ({
  model: id,
  modelName: name,
  tokens,
  ...(company === undefined ? {} : { company, companyName: company === "claude" ? "Claude" : "OpenAI" }),
});

/** A fleetd cloud team's: $80 of tokens (a lead's 50, an agent's 30), 1M tokens of a model with no price, $12.34 of cloud spend. */
const withTokens = (days: number): WorkspaceUsageOutput => {
  const opus = model("claude-opus-5-6", "Opus 5.6", sum(5_000_000, 50, { billedUsd: 20 }), "claude");
  const astra = model("gpt-6.3-astra", "GPT-6.3 Astra", sum(3_000_000, 30), "openai");
  const own = model("own-model", "own-model", sum(1_000_000, 0, { unpricedTokens: 1_000_000 }));
  const total = sum(9_000_000, 80, { runs: 3, billedUsd: 20, unpricedTokens: 1_000_000 });
  const base = usageFor(days, 0);
  const row = (tokens: WorkspaceUsageTokens, spendCents: number) => ({ ...counts(1), computerMs: 3_600_000, spendCents, tokens });
  return {
    ...base,
    currency: "USD",
    tokensSince: "2026-10-05T00:00:00.000Z",
    total: { ...row(total, 1234), askToMergeMs: 3_600_000 },
    previous: { ...counts(1), computerMs: 0, spendCents: 617, tokens: sum(4_500_000, 40) },
    days: base.days.map((d, i) => ({
      ...d,
      spendCents: i === 0 ? 1234 : 0,
      ...(i === 0 ? { tokens: total, models: [opus, astra, own].map((m) => ({ model: m.model, tokens: m.tokens.inputTokens, valueUsd: m.tokens.valueUsd })) } : {}),
    })),
    models: [opus, astra, own],
    work: [
      { kind: "lead", tokens: opus.tokens, models: [opus] },
      { kind: "review", tokens: sum(4_000_000, 30, { runs: 2, unpricedTokens: 1_000_000 }), models: [astra, own] },
    ],
    members: [{ person: { personId: "p_maya", name: "Maya" }, role: "owner", counts: row(opus.tokens, 1000) }],
    unattributed: row(sum(4_000_000, 30, { runs: 2, unpricedTokens: 1_000_000 }), 234),
    bots: [{ name: "storefront", projectRef: { machineId: "devbox", projectId: "p1" }, counts: row(total, 1234) }],
  };
};

let host: HTMLDivElement;
let root: Root | undefined;

beforeEach(() => {
  window.localStorage.clear();
  vi.stubGlobal("fleetd", { platform: "linux", fixture: null });
  // Charts draw to the width they are given; this DOM lays nothing out.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  host = document.createElement("div");
  document.body.appendChild(host);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

it("revalidates workspace_usage on remount so live usage.now counts update immediately", async () => {
  const usageCalls: number[] = [];
  let running = 1;
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      if (tool === "workspace_usage") {
        const days = (input as { days: number }).days;
        usageCalls.push(days);
        return Promise.resolve({ ok: true, output: usageFor(days, running) } as never);
      }
      if (tool === "timings_get") {
        return Promise.resolve({ ok: true, output: { since: "2026-10-19T00:00:00.000Z", budgetMs: 300, slowest: [] } } as never);
      }
      return Promise.resolve({ ok: true, output: {} } as never);
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  const renderUsage = () => {
    root = createRoot(host);
    act(() => {
      root?.render(
        <DataProvider layer={layer}>
          <TooltipProvider>
            <Usage />
          </TooltipProvider>
        </DataProvider>,
      );
    });
  };
  renderUsage();
  act(() => {
    send(live());
    send(snapshot(1));
  });
  await settle();
  await settle();

  // Only the active 30d window is fetched on mount (no sibling prefetch).
  expect(usageCalls).toEqual([30]);
  expect(host.textContent).toContain("1 agent running now");

  // Unmount, change live running count, and remount: workspace_usage must refetch immediately.
  act(() => root?.unmount());
  root = undefined;
  running = 0;
  renderUsage();
  await settle();
  await settle();

  expect(usageCalls).toEqual([30, 30]);
  expect(host.textContent).not.toContain("1 agent running now");
});

/** The page over `answer`, its data in; `ask` answers a period's call. */
const open = async (ask: (days: number) => Promise<WorkspaceUsageOutput>) => {
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      if (tool === "workspace_usage") return ask((input as { days: number }).days).then((output) => ({ ok: true, output }) as never);
      return Promise.resolve({ ok: true, output: tool === "timings_get" ? { since: "2026-10-19T00:00:00.000Z", budgetMs: 300, slowest: [] } : {} } as never);
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  root = createRoot(host);
  act(() => {
    root?.render(
      <DataProvider layer={layer}>
        <TooltipProvider>
          <Usage />
        </TooltipProvider>
      </DataProvider>,
    );
  });
  act(() => {
    send(live());
    send(snapshot(1));
  });
  await settle();
  await settle();
};
const button = (name: string) => {
  const found = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent.startsWith(name));
  if (found === undefined) throw new Error(`no button ${name}`);
  return found;
};
/** Points at a chart's nth column. */
const point = (chart: string, n: number) => {
  for (const svg of host.querySelectorAll("svg[role='img']")) act(() => void svg.dispatchEvent(new MouseEvent("pointerout", { bubbles: true })));
  const hits = host.querySelectorAll(`svg[aria-label='${chart}'] > rect:not([class*='slotOn'])`);
  act(() => void hits[n]?.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 40, clientY: 40 })));
};
const card = () => [...host.querySelectorAll("[role='tooltip'] tr")].map((r) => [...r.querySelectorAll("th, td")].map((c) => c.textContent));
/** The table on show, a line per row. */
const rows = (label: string) => [...host.querySelectorAll(`table[aria-label='${label}'] tbody tr`)].map((r) => [...r.querySelectorAll("th, td")].map((c) => c.textContent));

it("says how many runs never told their tokens in full", async () => {
  await open((days) => Promise.resolve({ ...withTokens(days), missingTokenRuns: 1_204 }));
  expect(host.querySelector("section[aria-label='Token value']")?.textContent).toContain("1,204 runs without full token figures");
});

it("leads with Token value and tokens, and splits them by model, kind of work, bot and person", async () => {
  await open((days) => Promise.resolve(withTokens(days)));
  const lead = host.querySelector("section[aria-label='Token value']");
  expect(lead).toBe(host.querySelector("section"));
  expect(lead?.textContent).toContain("$80.00↑ 100%");
  expect(lead?.textContent).toContain("At API prices, not a bill");
  expect(lead?.textContent).toContain("9M↑ 100%");
  expect(lead?.textContent).toContain("1M without a known price");
  expect(lead?.textContent).toContain("On your API keys$20.00Billed by the providers");
  expect(lead?.textContent).not.toContain("Billed by the providers since");
  expect(lead?.textContent).toContain("Counted since Oct 5");
  expect(lead?.textContent).not.toContain("without full token figures");

  expect(rows("By model")).toEqual([
    ["Opus 5.6", "1", "1h", "5M", "63%$50.00"],
    ["GPT-6.3 Astra", "1", "1h", "3M", "38%$30.00"],
    ["own-model", "1", "1h", "1M", "No price"],
  ]);
  act(() => button("By kind of work").click());
  expect(rows("By kind of work").map((r) => [r[0], r[4]])).toEqual([["Leads", "63%$50.00"], ["Reviews", "38%$30.00"]]);
  // A kind of work opens onto its models: the review runs with their time, tokens and value.
  act(() => button("Reviews").click());
  expect(rows("By kind of work").slice(2)).toEqual([
    ["GPT-6.3 Astra", "1", "1h", "3M", "38%$30.00"],
    ["own-model", "1", "1h", "1M", "No price"],
  ]);
});

it("keeps Cloud spend apart: its own section and chart, and a column of its own beside Token value", async () => {
  await open((days) => Promise.resolve(withTokens(days)));
  act(() => button("By person").click());
  const heads = [...host.querySelectorAll("table[aria-label='By person'] thead th")].map((h) => h.textContent);
  expect(heads).toEqual(["By person", "Token value", "Messages", "Orders", "Merged", "Approvals", "Cloud spend"]);
  expect(rows("By person")).toEqual([
    [expect.stringContaining("Maya"), "63%$50.005M", "3", "1", "1", "1", "$10.001h"],
    ["No oneAutomations, lead chats", "38%$30.004M", "3", "1", "1", "1", "$2.341h"],
  ]);
  const text = host.textContent;
  expect(text).toContain("Real money, from your credits$12.34↑ 100%");
  // Never one sum of the two.
  expect(text).not.toContain("$92.34");
  expect(host.querySelectorAll("[aria-label='Cloud spend over time']")).toHaveLength(1);
  // The models' chart draws only Token value; a day's card says that and the tokens, for all models and for each.
  point("Token value per day, by model", 0);
  expect(card()).toEqual([
    ["Oct 18", "Token value", "Tokens"],
    ["All models", "$80.00", "9M"],
    ["Opus 5.6", "$50.00", "5M"],
    ["GPT-6.3 Astra", "$30.00", "3M"],
    ["own-model", "No price", "1M"],
  ]);
  point("Cloud spend over time", 0);
  expect(card()).toEqual([["Oct 18"], ["Cloud spend", "$12.34"], ["Agents working", "5h"]]);
});

it("says nothing of Cloud spend on a self-hosted workspace", async () => {
  const { currency: _, ...rest } = withTokens(30);
  const bare = ({ spendCents: _s, computerMs: _c, ...c }: WorkspaceUsageOutput["total"]) => c;
  await open(() =>
    Promise.resolve({
      ...rest,
      total: bare(rest.total),
      previous: bare(rest.previous),
      unattributed: bare(rest.unattributed),
      members: rest.members.map((m) => ({ ...m, counts: bare(m.counts) })),
      bots: rest.bots.map((b) => ({ ...b, counts: bare(b.counts) })),
      days: rest.days.map(({ spendCents: _s, ...d }) => d),
    }),
  );
  act(() => button("By person").click());
  expect(host.textContent).toContain("$80.00");
  expect(host.textContent).toContain("Agent hours per day");
  expect(host.textContent).not.toMatch(/cloud spend|real money|fleetd's computers/iu);
});

it("keeps the old figures while another period is read", async () => {
  let answer: (u: WorkspaceUsageOutput) => void = () => undefined;
  await open((days) => (days === 30 ? Promise.resolve(withTokens(30)) : new Promise((r) => (answer = r))));
  act(() => button("7 days").click());
  await settle();
  expect(host.textContent).toContain("$80.00");
  expect(host.querySelector("[aria-label='Reading usage']")).toBeNull();
  const week = withTokens(7);
  await act(async () => {
    answer({ ...week, total: { ...week.total, tokens: sum(1_000_000, 7) } });
    await Promise.resolve();
  });
  await settle();
  expect(host.textContent).toContain("$7.00");
  expect(host.textContent).not.toContain("$80.00");
});

it("shows an older workspace, which has no token figures, everything it counts", async () => {
  await open((days) => Promise.resolve({
    ...usageFor(days, 0),
    members: [{ person: { personId: "p_maya", name: "Maya" }, role: "owner", counts: counts(2) }],
    bots: [{ name: "storefront", counts: counts(2) }],
    review: { runs: 4, agentMs: 3_600_000, costUsd: 1.5, lanes: [{ company: "openai", companyName: "OpenAI", model: "gpt-6.3-astra", modelName: "GPT-6.3 Astra", runs: 4, agentMs: 3_600_000, inputTokens: 1_000_000, outputTokens: 10_000, costUsd: 1.5 }] },
  }));
  expect(host.querySelector("section[aria-label='Token value']")).toBeNull();
  expect(rows("People")).toHaveLength(1);
  expect(rows("Bots")).toHaveLength(1);
  expect(rows("Reviews")).toEqual([["GPT-6.3 Astra", "4", "1h", "1M", "$1.50"]]);
  expect(host.textContent).toContain("Orders started");
});

it("says from which day the API keys' part counts, where the period starts before it", async () => {
  await open((days) => {
    const usage = withTokens(days);
    return Promise.resolve({ ...usage, billedSince: new Date(Date.parse(usage.since) + 36 * 3_600_000).toISOString() });
  });
  expect(host.querySelector("section[aria-label='Token value']")?.textContent).toMatch(/On your API keys\$20\.00Billed by the providers since [A-Z][a-z]{2} \d/u);
});

it("lists every review apart when the token totals lack some, and never adds them to it", async () => {
  const lane = { company: "openai", companyName: "OpenAI", model: "gpt-6.3-astra", modelName: "GPT-6.3 Astra", runs: 9, agentMs: 3_600_000, inputTokens: 7_000_000, outputTokens: 0, costUsd: 70 } as const;
  const review = { runs: 9, agentMs: 3_600_000, costUsd: 70, lanes: [lane] };
  let earlierRuns: number | undefined = 7;
  await open((days) => Promise.resolve({ ...withTokens(days), review: { ...review, ...(earlierRuns === undefined ? {} : { earlierRuns }) } }));
  expect(rows("Reviews")).toEqual([["GPT-6.3 Astra", "9", "1h", "7M", "$70.00"]]);
  expect(host.textContent).toContain("All reviews");
  expect(host.querySelector("section[aria-label='Token value']")?.textContent).toContain("$80.00");
  // All of them counted: By kind of work has them, however many still run.
  earlierRuns = undefined;
  act(() => button("7 days").click());
  await settle();
  expect(host.querySelector("table[aria-label='Reviews']")).toBeNull();
});

it("keeps pull request reviews' own figures where By kind of work counts screen checks with them", async () => {
  const lane = { company: "openai", companyName: "OpenAI", model: "gpt-6.3-astra", modelName: "GPT-6.3 Astra", runs: 1, agentMs: 1_800_000, inputTokens: 1_000_000, outputTokens: 0, costUsd: 10 } as const;
  await open((days) => Promise.resolve({ ...withTokens(days), review: { runs: 1, agentMs: 1_800_000, costUsd: 10, lanes: [lane] } }));
  expect(rows("Reviews")).toEqual([["GPT-6.3 Astra", "1", "30m", "1M", "$10.00"]]);
});

it("sizes the splits by tokens when nothing that ran has a known price, and compares no value it doesn't know", async () => {
  const own = model("@a1b2c3d4/local", "local", sum(50_000, 0, { unpricedTokens: 50_000 }));
  const usage: WorkspaceUsageOutput = {
    ...usageFor(30, 0),
    total: { ...counts(1), tokens: own.tokens },
    previous: { ...counts(1), tokens: sum(1_000, 4) },
    models: [own],
    work: [{ kind: "lead", tokens: own.tokens, models: [own] }],
    members: [{ person: { personId: "p_maya", name: "Maya" }, role: "owner", counts: { ...counts(1), tokens: own.tokens } }],
    unattributed: { ...counts(0), tokens: sum(0, 0, { runs: 0 }) },
    bots: [{ name: "quiet", counts: { ...counts(1), tokens: sum(0, 0, { runs: 0 }) } }, { name: "storefront", counts: { ...counts(1), tokens: own.tokens } }],
  };
  await open(() => Promise.resolve(usage));
  for (const [by, first] of [["By model", "local"], ["By kind of work", "Leads"], ["By bot", "storefront"], ["By person", "Maya"]] as const) {
    expect(button(by).textContent).toBe(`${by}${first}100%`);
  }
  expect(button("Token value").textContent).toContain("No price");
  expect(button("Token value").textContent).not.toContain("↓");
  act(() => root?.unmount());
  // Nor against a period before whose value isn't known.
  await open(() => Promise.resolve({ ...usage, total: { ...counts(1), tokens: sum(1_000, 4) }, previous: { ...counts(1), tokens: own.tokens } }));
  expect(button("Token value").textContent).toContain("$4.00");
  expect(button("Token value").textContent).not.toContain("↑");
});

const endpointIds = ["@a1b2c3d4/accounts/acme/models/kimi-k3", "@a1b2c3d4/accounts/me/models/kimi-k3"] as const;
const bareName = (id: string) => id.slice(id.indexOf("/") + 1);

it("says Cost unknown for reviews whose endpoint gives no price or cost, and marks a total that leaves some out", async () => {
  const lane = (model: string, more: object = {}) => ({ company: "@a1b2c3d4", companyName: "Acme", model, modelName: bareName(model), runs: 2, agentMs: 60_000, inputTokens: 100, outputTokens: 10, costUsd: 0, noPrice: true as const, ...more });
  const shows = async (lanes: ReturnType<typeof lane>[], costUsd: number) => {
    await open((days) => Promise.resolve({ ...usageFor(days, 0), review: { runs: 4, agentMs: 60_000, costUsd, lanes } }));
    const text = host.querySelector("section[aria-label='Reviews']")?.textContent ?? "";
    act(() => root?.unmount());
    root = undefined;
    return text;
  };
  // One without a name shows its ID's last part, and the whole ID beside another that ends the same.
  const free = await shows([lane(endpointIds[0])], 0);
  expect(free.match(/Cost unknown/gu)).toHaveLength(2);
  expect(free).not.toContain("$");
  expect(free).toContain("kimi-k3");
  expect(free).not.toContain("accounts/");
  const two = await shows([lane(endpointIds[0]), lane(endpointIds[1], { costUsd: 1.5, noPrice: undefined })], 1.5);
  expect(two).toContain("$1.50+ in 4 runs");
  expect(two).toMatch(/accounts\/acme\/models\/kimi-k3.*accounts\/me\/models\/kimi-k3/u);
});

it("names an added endpoint's models as the pickers do, and says a cost it left unknown is unknown, not that it has no price", async () => {
  const model = (id: string, tokens: WorkspaceUsageTokens) => ({ company: "@a1b2c3d4", companyName: "Acme", model: id, modelName: bareName(id), tokens });
  const free = "@a1b2c3d4/free-model";
  await open((days) => {
    const usage = withTokens(days);
    const models = [model(endpointIds[0], { ...sum(5_000_000, 0), unpricedTokens: 5_000_000 }), model(free, sum(1_000_000, 0))];
    return Promise.resolve({ ...usage, models, work: [], days: usage.days.map((d, k) => (k === 0 ? { ...d, models: models.map((m) => ({ model: m.model, tokens: m.tokens.inputTokens, valueUsd: 0 })) } : d)) });
  });
  expect(rows("By model").map((r) => [r[0], r[4]])).toEqual([["kimi-k3", "Cost unknown"], ["free-model", expect.stringContaining("$0")]]);
  point("Token value per day, by model", 0);
  expect(card().slice(2).map((r) => r.slice(0, 2))).toEqual([["kimi-k3", "Cost unknown"], ["free-model", expect.stringContaining("$0")]]);
});

it("says the token history is being added up, never a part of it, and asks again until it is there", async () => {
  // Only the page's own repeat: `settle` waits on a real timer.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let pending = true;
  let asked = 0;
  const pass = (ms: number) => act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  try {
    await open((days) => {
      asked += 1;
      return Promise.resolve(pending ? { ...usageFor(days, 0), tokensPending: true } : withTokens(days));
    });
    expect(host.textContent).toContain("Adding up your token history");
    expect(host.textContent).toContain("Orders started");
    expect(host.querySelector("table[aria-label='By model']")).toBeNull();
    pending = false;
    await pass(5_100);
    expect(host.textContent).not.toContain("Adding up your token history");
    expect(host.textContent).toContain("$80");
    const settled = asked;
    await pass(20_000);
    expect(asked).toBe(settled);
  } finally {
    vi.useRealTimers();
  }
});
