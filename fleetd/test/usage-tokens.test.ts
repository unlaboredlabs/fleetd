// What runs' tokens are worth and how they add up: the published prices, each provider's way of counting cached
// tokens, and the splits of the Usage page's answer.
import { expect, test } from "bun:test";
import { assemble, type EndpointModelOf, period, reviewUsage } from "../src/hub/workspace_usage/read.ts";
import { type FinishedRun, microOf, runRows, type TokenRow, workKind } from "../src/hub/workspace_usage/tokens.ts";
import { SpanBuilder } from "../src/node/runner/host/spans.ts";
import { FALLBACK } from "../src/shared/ai_models.ts";
import type { Person, SpanExtra, WorkspaceUsageTokens } from "../src/shared/contracts.ts";
import { apart, isLong, priceOf, valueUsd } from "../src/shared/model_prices.ts";

const AT = Date.parse("2026-12-20T10:00:00Z");
const run = (extra: SpanExtra, over: Partial<FinishedRun> = {}): FinishedRun => ({
  startMs: AT,
  endMs: AT + 60_000,
  m: "M1",
  p: "orvo",
  kind: "agent",
  who: ["maya"],
  extra,
  ...over,
});
const usd = (extra: SpanExtra, over?: Partial<FinishedRun>) => runRows(run(extra, over)).map((r) => (microOf(r) ?? NaN) / 1e6);

const tokens = { inputTokens: 1_000_000, cacheReadTokens: 600_000, cacheWriteTokens: 100_000, outputTokens: 50_000 };

test("Claude reports input without cached tokens", () => {
  expect(apart("claude", tokens)).toEqual({ input: 1_000_000, cacheRead: 600_000, cacheWrite: 100_000, output: 50_000 });
  // 1M × $4 + 0.6M × $0.20 + 0.1M × $5 + 0.05M × $20
  expect(usd({ model: "claude-opus-5-6", inputTokens: 1_000_000, cacheReadTokens: 600_000, cacheWriteTokens: 100_000, runOutputTokens: 50_000 })).toEqual([5.62]);
});

test("Google, through Antigravity, reports input without cached tokens", () => {
  expect(apart("google", tokens)).toEqual({ input: 1_000_000, cacheRead: 600_000, cacheWrite: 100_000, output: 50_000 });
  // 1M × $3 + 0.6M × $0.15 + 0.05M × $15; Gemini 4 charges for cache writes only from 2027-01-12.
  const extra = { model: "gemini-4-neon", inputTokens: 1_000_000, cacheReadTokens: 600_000, cacheWriteTokens: 100_000, runOutputTokens: 50_000 };
  expect(usd(extra)).toEqual([3.84]);
  const later = Date.parse("2027-01-12T00:00:00Z");
  expect(usd(extra, { startMs: later, endMs: later })).toEqual([4.215]);
});

test("OpenAI and xAI count cached tokens in the input", () => {
  expect(apart("openai", tokens)).toEqual({ input: 300_000, cacheRead: 600_000, cacheWrite: 100_000, output: 50_000 });
  expect(apart("xai", tokens)).toEqual({ input: 300_000, cacheRead: 600_000, cacheWrite: 100_000, output: 50_000 });
  // 79,999 × $2 + 0.12M × $0.50 + 0.05M × $6
  expect(usd({ model: "grok-4.7", inputTokens: 199_999, cacheReadTokens: 120_000, runOutputTokens: 50_000 })).toEqual([0.519998]);
  // From 200,000 on, cached ones included, some of the turn's requests can have been long ones: no price.
  expect(usd({ model: "grok-4.7", inputTokens: 200_000, cacheReadTokens: 120_000, runOutputTokens: 50_000 })).toEqual([NaN]);
  expect(usd({ model: "grok-4.7", inputTokens: 1_000_000, cacheReadTokens: 600_000, runOutputTokens: 50_000 })).toEqual([NaN]);
  const [input, cacheRead, , output] = priceOf("gpt-6.3-astra", AT)!.rates;
  expect(usd({ model: "gpt-6.3-astra", inputTokens: 1_000_000, cacheReadTokens: 600_000, runOutputTokens: 50_000 })[0]).toBeCloseTo(
    0.4 * input + 0.6 * cacheRead + 0.05 * output,
    6,
  );
  // More cached than input, which no provider should say, is never less than nothing.
  expect(apart("openai", { ...tokens, inputTokens: 10 }).input).toBe(0);
});

test("requests over a published threshold have their own price, only for their part", () => {
  expect(isLong("gpt-6.3-astra", 272_000, AT)).toBe(false);
  expect(isLong("gpt-6.3-astra", 272_001, AT)).toBe(true);
  expect(isLong("claude-opus-5-6", 900_000, AT)).toBe(false);
  const price = priceOf("gpt-6.3-astra", AT)!;
  const [row] = usd({ model: "gpt-6.3-astra", inputTokens: 1_000_000, runOutputTokens: 10_000, longInputTokens: 300_000, longOutputTokens: 4_000 });
  expect(row).toBeCloseTo(0.7 * price.rates[0] + 0.3 * price.long!.rates[0] + 0.006 * price.rates[3] + 0.004 * price.long!.rates[3], 6);
});

test("a faster speed costs its published multiple; one without a price has no value", () => {
  const t = { input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 };
  expect(valueUsd("claude-opus-5-6", t, { atMs: AT, speed: "fast" })).toBe(2 * valueUsd("claude-opus-5-6", t, { atMs: AT })!);
  expect(valueUsd("claude-sonnet-5-6", t, { atMs: AT, speed: "fast" })).toBeUndefined();
});

test("a model without a published price has its tokens and no value, whatever its name resembles", () => {
  for (const model of ["gpt-9-nova", "gemini-9-ultra", "claude-opus-9", "llama-5-400b", ""]) {
    expect(priceOf(model, AT)).toBeUndefined();
    const [row] = runRows(run({ model, inputTokens: 1_000 }));
    expect(row).toMatchObject({ model, input: 1_000, reported: 0 });
    expect(microOf(row!)).toBeUndefined();
  }
  // Names a provider's runner or a dated release adds are the same model.
  for (const model of ["antigravity/claude-opus-5-6", "claude-opus-5-6[1m]", "Claude-Opus-5-6"]) expect(priceOf(model, AT)).toBe(priceOf("claude-opus-5-6", AT));
  expect(priceOf("gemini-4-neon-high", AT)).toBe(priceOf("gemini-4-neon", AT)!);
  expect(priceOf("gpt-6.2-sol-high", AT)).toBeUndefined();
});

test("every model fleetd offers has a published price, at every speed it offers", () => {
  const lacking = FALLBACK.flatMap((m) => {
    const price = priceOf(m.id, AT);
    return price === undefined ? [m.id] : (m.speeds ?? []).filter((s) => price.speeds?.[s] === undefined).map((s) => `${m.id} ${s}`);
  });
  // Claude's price list names no Fast price for Opus 4.8: at that speed it has its tokens and no value.
  expect(lacking).toEqual(["claude-opus-4-8 fast"]);
});

test("what the runner reported wins; a runner that says 0 for tokens it can't price didn't", () => {
  expect(usd({ model: "claude-opus-5-6", inputTokens: 1_000_000, costUsd: 1.25 })).toEqual([1.25]);
  expect(usd({ model: "gpt-9-nova", inputTokens: 1_000_000, costUsd: 0.5 })).toEqual([0.5]);
  expect(usd({ model: "claude-opus-5-6", inputTokens: 1_000_000, costUsd: 0 })).toEqual([4]);
});

test("a run whose price can't be known counts its tokens without a value, unless its cost was reported", () => {
  const told = { model: "gpt-6.3-astra", inputTokens: 300_000, runOutputTokens: 1_000, priceUnknown: true as const };
  const [unknown] = runRows(run(told));
  expect(unknown).toMatchObject({ input: 300_000, output: 1_000, reported: 2 });
  expect(microOf(unknown!)).toBeUndefined();
  expect(usd({ ...told, costUsd: 1.25 })).toEqual([1.25]);
  const review = reviewUsage([{ model: "gpt-6.3-astra", profile: null, ms: 1_000, extra: JSON.stringify(told) }])!;
  expect(review.lanes[0]).toMatchObject({ inputTokens: 300_000, costUsd: 0, noPrice: true });
});

test("a run on an added endpoint is worth what it reports, 0 included, and never a provider's price for a model of that name", () => {
  const model = "@k3f9x2ab/openai/gpt-6.2-sol";
  const told = { model, inputTokens: 1_000_000, cacheReadTokens: 500_000, runOutputTokens: 1_000, paid: "key" as const };
  const rows = [run({ ...told, costUsd: 0.25 }), run({ ...told, costUsd: 0 }), run(told, { kind: "review" })].flatMap(runRows);
  expect(rows.map(microOf)).toEqual([250_000, 0, undefined]);
  // Its input leaves out the cached tokens, whoever made the model.
  expect(rows[0]).toMatchObject({ model, input: 1_000_000, cacheRead: 500_000, paid: "key" });
  const long = `@k3f9x2ab/${"x".repeat(200)}`;
  expect(runRows(run({ model: long }))[0]!.model).toBe(long);

  const named = answer(rows, AT, () => ({ company: "@k3f9x2ab", companyName: "Acme", modelName: "GPT-6.2 Sol" }));
  expect(named.models).toMatchObject([{ company: "@k3f9x2ab", companyName: "Acme", model, modelName: "GPT-6.2 Sol", tokens: { runs: 3, valueUsd: 0.25, billedUsd: 0.25, unpricedTokens: 1_501_000 } }]);
  expect(named.models![0]!.tokens).not.toHaveProperty("estimated");
  expect(named.work!.find((w) => w.kind === "review")!.models[0]).toMatchObject({ companyName: "Acme", tokens: { valueUsd: 0, unpricedTokens: 1_501_000 } });
  expect(answer(rows, AT).models![0]).toMatchObject({ companyName: "A removed endpoint" });
});

test("two long model ids of an added endpoint stay two models, from the runner's span to the sums", () => {
  const ids = ["alpha", "beta"].map((name) => `@k3f9x2ab/accounts/${"a".repeat(100)}/models/${name}`);
  const spans = new SpanBuilder("s");
  const kept = ids.map((id) => {
    spans.runStarted(id, 0);
    const { extra } = spans.runEnded(id, "ok", [undefined, undefined], 10, { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }, id).find((x) => x.kind === "run")!;
    return runRows(run(extra!))[0]!.model;
  });
  expect(kept).toEqual(ids);
  // Runners once cut an id at 120 characters: the run's profile still has the whole of it, unless it is another model's.
  const cut = { model: ids[0]!.slice(0, 120), inputTokens: 100 };
  expect(runRows(run(cut, { profileModel: ids[0]! }))[0]!.model).toBe(ids[0]!);
  expect(runRows(run(cut, { profileModel: "claude-opus-5-6" }))[0]!.model).toBe(cut.model);
  expect(runRows(run({ model: "gpt-6.3" }, { profileModel: "gpt-6.3-astra" }))[0]!.model).toBe("gpt-6.3");
  const lanes = reviewUsage([{ model: ids[0]!, profile: "p", ms: 1, extra: JSON.stringify(cut) }])!.lanes;
  expect(lanes.map((l) => l.model)).toEqual([ids[0]!]);
});

test("a turn for several people is shared without losing or adding a token", () => {
  const rows = runRows(run({ model: "claude-opus-5-6", inputTokens: 1_001, runOutputTokens: 10, costUsd: 0.000_002 }, { who: ["tom", "maya", null, "tom"], kind: "lead" }));
  expect(rows.map((r) => r.who)).toEqual([null, "maya", "tom"]);
  const sum = (f: "input" | "output" | "runs" | "ms" | "microUsd") => rows.reduce((n, r) => n + r[f], 0);
  expect([sum("input"), sum("output"), sum("runs"), sum("ms"), sum("microUsd")]).toEqual([1_001, 10, 1, 60_000, 2]);
});

test("what kind of work a run is", () => {
  expect([workKind("lead", false), workKind("reviewer", true), workKind("qa", true), workKind("reader", true), workKind(null, true), workKind(null, false)]).toEqual([
    "lead",
    "review",
    "review",
    "agent",
    "agent",
    "other",
  ]);
});

const person = (personId: string, name: string, removedAt?: string) => ({ personId, name, role: "member", ...(removedAt ? { removedAt } : {}) }) as unknown as Person;
const answer = (rows: TokenRow[], tokensSince: number | null, endpointModel?: EndpointModelOf) => {
  const i = { now: AT, tz: "Asia/Kathmandu", days: 7 as const, people: [person("maya", "Maya"), person("tom", "Tom", "2026-12-01T00:00:00Z")], bots: new Map([["M1/orvo", "Orvo"]]), ...(endpointModel ? { endpointModel } : {}) };
  return assemble({ facts: [], perDay: [], merges: [], fleetMs: [], botMs: [], personMs: [], now: [], tokens: rows, tokensSince }, i, period(i));
};
const add = (all: (WorkspaceUsageTokens | undefined)[]) => ({
  runs: all.reduce((n, t) => n + t!.runs, 0),
  input: all.reduce((n, t) => n + t!.inputTokens, 0),
  read: all.reduce((n, t) => n + t!.cacheReadTokens, 0),
  micro: Math.round(all.reduce((n, t) => n + t!.valueUsd * 1e6, 0)),
  unpriced: all.reduce((n, t) => n + (t!.unpricedTokens ?? 0), 0),
});

test("the total is the sum of its days, models, bots, people and kinds of work", () => {
  const H = 3_600_000;
  const rows = [
    run({ model: "claude-opus-5-6", inputTokens: 12_345, cacheReadTokens: 999_999, runOutputTokens: 777 }, { kind: "lead", who: ["maya", "tom"] }),
    run({ model: "gpt-6.3-astra", inputTokens: 500_001, cacheReadTokens: 400_000, runOutputTokens: 1_234, paid: "key" }, { startMs: AT - 30 * H, who: ["gone"] }),
    run({ model: "gemini-4-neon", inputTokens: 7, runOutputTokens: 3 }, { startMs: AT - 60 * H, kind: "review", who: [null], p: "erased" }),
    run({ model: "llama-5-400b", inputTokens: 4_000 }, { startMs: AT - 80 * H, kind: "other", m: null, p: null }),
    run({ model: "claude-opus-5-6", inputTokens: 1_000_000 }, { startMs: AT - 8 * 24 * H }),
  ].flatMap(runRows);
  const out = answer(rows, AT - 20 * 24 * H);
  const total = add([out.total.tokens]);
  expect(total.runs).toBe(4);
  expect(total.unpriced).toBe(4_000);
  expect(add(out.days.map((d) => d.tokens))).toEqual(total);
  expect(add(out.models!.map((m) => m.tokens))).toEqual(total);
  expect(add(out.bots.map((b) => b.counts.tokens))).toEqual(total);
  expect(add([...out.members.map((m) => m.counts.tokens), out.unattributed.tokens])).toEqual(total);
  expect(add(out.work!.map((w) => w.tokens))).toEqual(total);
  for (const w of out.work!) expect(add(w.models.map((m) => m.tokens))).toEqual(add([w.tokens]));
  for (const d of out.days) expect(Math.round(d.models!.reduce((n, m) => n + m.valueUsd * 1e6, 0))).toBe(Math.round(d.tokens!.valueUsd * 1e6));

  expect(out.bots.map((b) => b.name).sort()).toEqual(["Helpers", "Orvo", "Removed bots"]);
  expect(out.members.map((m) => m.person.name).sort()).toEqual(["Maya", "Tom"]);
  expect(out.previous.tokens?.valueUsd).toBe(4);
  expect(out.total.tokens?.billedUsd).toBe(out.models!.find((m) => m.model === "gpt-6.3-astra")!.tokens.valueUsd);
  expect(out.models!.find((m) => m.model === "llama-5-400b")).toMatchObject({ tokens: { valueUsd: 0, unpricedTokens: 4_000 } });
  expect(out.models!.find((m) => m.model === "llama-5-400b")!.company).toBeUndefined();
});

test("a helper's run in a project that is no bot isn't a removed bot's, and neither are its hours", () => {
  const rows = [
    run({ model: "claude-opus-5-6", inputTokens: 10 }, { kind: "other", p: "checkout" }),
    run({ model: "claude-opus-5-6", inputTokens: 20 }, { kind: "other" }),
    run({ model: "claude-opus-5-6", inputTokens: 40 }, { kind: "other", p: "erased" }),
    run({ model: "claude-opus-5-6", inputTokens: 80 }, { kind: "agent", p: "erased" }),
  ].flatMap(runRows);
  const shown = (kept: TokenRow[]) => {
    const i = { now: AT, tz: "UTC", days: 7 as const, people: [], bots: new Map([["M1/orvo", "Orvo"]]) };
    const botMs = [{ key: "M1/checkout", ms: 5 }, { key: "M1/orvo", ms: 6 }, ...(kept.length > 2 ? [{ key: "M1/erased", ms: 7 }] : [])];
    const out = assemble({ facts: [], perDay: [], merges: [], fleetMs: [], botMs, personMs: [], now: [], tokens: kept, tokensSince: AT }, i, period(i));
    return Object.fromEntries(out.bots.map((b) => [b.name, [b.counts.tokens?.inputTokens, b.counts.agentMs, b.projectRef?.projectId]]));
  };
  expect(shown(rows.slice(0, 2))).toEqual({ Orvo: [20, 6, "orvo"], Helpers: [10, 5, undefined] });
  expect(shown(rows)).toEqual({ Orvo: [20, 6, "orvo"], Helpers: [50, 5, undefined], "Removed bots": [80, 7, undefined] });
});

test("a period before that runs weren't recorded for is not compared with", () => {
  expect(answer([], null)).toMatchObject({ models: [], work: [], total: { tokens: { runs: 0 } } });
  expect(answer([], null).tokensSince).toBeUndefined();
  const out = answer(runRows(run({ model: "claude-opus-5-6", inputTokens: 1 })), AT - 86_400_000);
  expect(out.previous.tokens).toBeUndefined();
  expect(out.tokensSince).toBe(new Date(AT - 86_400_000).toISOString());
});
