// What the Usage page's charts draw: columns that add up to their days, axes, and the models a chart tells apart.
import { expect, it } from "vitest";
import type { WorkspaceUsageDay, WorkspaceUsageModel, WorkspaceUsageTokens } from "./contracts";
import { columnsOf, part, seriesOf, ticks, tokens, usd, usdTick } from "./usage";

const sum = (input: number, valueUsd: number): WorkspaceUsageTokens => ({ runs: 1, runMs: 1, inputTokens: input, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, valueUsd });
const model = (id: string, company: WorkspaceUsageModel["company"], valueUsd: number, input = valueUsd * 1000): WorkspaceUsageModel => ({ model: id, modelName: id, tokens: sum(input, valueUsd), ...(company === undefined ? {} : { company }) });

it("adds a week's days up in a column, each model's part with them", () => {
  const days = Array.from({ length: 90 }, (_, i): WorkspaceUsageDay => ({
    date: new Date(Date.UTC(2026, 8, 1 + i)).toISOString().slice(0, 10),
    orders: 1, merged: 0, failed: 0, agentMs: 0,
    ...(i % 2 === 0 ? { tokens: sum(10, 3), models: [{ model: "a", tokens: 4, valueUsd: 1 }, { model: "b", tokens: 6, valueUsd: 2 }] } : {}),
  }));
  const weeks = columnsOf(days);
  expect(weeks).toHaveLength(13);
  expect(weeks.reduce((n, c) => n + c.tokens, 0)).toBe(450);
  expect(weeks.reduce((n, c) => n + c.valueUsd, 0)).toBe(135);
  for (const c of weeks) expect([...c.models.values()].reduce((n, m) => n + m.valueUsd, 0)).toBe(c.valueUsd);
  expect(columnsOf(days.slice(0, 30))).toHaveLength(30);
});

it("draws at most six models by name, three a company, and the rest as one", () => {
  const many = [
    ...[90, 80, 70, 60].map((v, i) => model(`claude-${String(i)}`, "claude", v)),
    ...[50, 40].map((v, i) => model(`gpt-${String(i)}`, "openai", v)),
    model("gemini", "google", 30),
    model("grok", "xai", 20),
    model("own", undefined, 0, 1),
  ];
  const series = seriesOf(many, new Map());
  expect(series.map((s) => s.slot)).toEqual(["claude-1", "claude-2", "claude-3", "openai-1", "openai-2", "google-1", "other"]);
  expect(series.at(-1)).toEqual({ slot: "other", label: "Other models", models: ["claude-3", "grok", "own"] });
  expect(series.flatMap((s) => s.models).toSorted()).toEqual(many.map((m) => m.model).toSorted());
});

it("keeps a model's colour from one period to the next, whatever its rank", () => {
  const held = new Map<string, string>();
  seriesOf([model("opus-new", "claude", 9), model("opus-old", "claude", 1)], held);
  const next = seriesOf([model("opus-old", "claude", 9), model("sonnet", "claude", 5), model("opus-new", "claude", 1)], held);
  expect(Object.fromEntries(next.map((s) => [s.label, s.slot]))).toEqual({ "opus-new": "claude-1", "opus-old": "claude-2", sonnet: "claude-3" });
});

it("gives a model without a price its place by its tokens", () => {
  expect(seriesOf([model("a", "claude", 100, 10), model("own", undefined, 0, 1000)], new Map()).map((s) => s.label)).toEqual(["a", "own"]);
});

it("writes figures short, and an axis that reaches its largest", () => {
  expect([tokens(840), tokens(12_400), tokens(1_400_000), tokens(28_400_000_000)]).toEqual(["840", "12.4k", "1.4M", "28.4B"]);
  expect([usd(0), usd(0.001), usd(1.5), usd(4170.28)]).toEqual(["$0.00", "<$0.01", "$1.50", "$4,170"]);
  expect([usdTick(0), usdTick(250), usdTick(1500), usdTick(0.05)]).toEqual(["$0", "$250", "$1.5k", "$0.05"]);
  expect([part(0, 10), part(0.05, 10), part(5.8, 10), part(1, 0)]).toEqual(["", "<1%", "58%", ""]);
  expect(ticks(0.03, 0.01).at(-1)).toBeGreaterThanOrEqual(0.03);
  expect(ticks(900).at(-1)).toBeGreaterThanOrEqual(900);
});
