import { expect, it } from "vitest";
import type { AiConnectionProblem } from "../../../../shared/contracts";
import { contextOf, FEW, finds, inOrder, nameFor, priceWords, problemShort, problemText, tokens, wholeAddress, wordsOf } from "./model";

const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const SINCE = "2026-12-23T11:00:00.000Z";
const problem = (kind: string, more: Partial<AiConnectionProblem> = {}): AiConnectionProblem => ({ kind, since: SINCE, text: "The endpoint's own words", ...more });

it("says each thing that can be wrong with an endpoint, short on its line and whole on its page", () => {
  const acme = { name: "Acme" };
  expect(problemShort(undefined, NOW)).toBeUndefined();
  for (const [kind, short, whole] of [
    ["key", "Key refused", "Acme refuses the key"],
    ["credit", "No credit", "Acme has no credit left"],
    ["limit", "At its limit", "Acme is at its limit"],
    // One a newer hub adds: its own words.
    ["later", "Not working", "The endpoint's own words"],
  ] as const) {
    expect(problemShort(problem(kind), NOW)).toBe(short);
    expect(problemText(acme, problem(kind), NOW)).toBe(whole);
  }
  expect(problemShort(problem("unreachable"), NOW)).toBe("No answer");
  expect(problemText(acme, problem("unreachable"), NOW)).toMatch(/^No answer since .+/u);
  // A limit says until when, while that is still to come.
  expect(problemShort(problem("limit", { until: "2026-12-23T14:20:00.000Z" }), NOW)).toMatch(/^At its limit until .+/u);
  expect(problemShort(problem("limit", { until: SINCE }), NOW)).toBe("At its limit");
});

it("reads an address as typed, and names it by its host", () => {
  expect(wholeAddress(" api.acme.dev/v1/ ")).toBe("https://api.acme.dev/v1");
  expect(wholeAddress("http://127.0.0.1:8000/v1")).toBe("http://127.0.0.1:8000/v1");
  expect(wholeAddress("  ")).toBe("");
  expect(nameFor("https://api.acme.dev/v1")).toBe("acme.dev");
  expect(nameFor("api.dev")).toBe("api.dev");
  expect(nameFor("")).toBe("");
});

it("takes a context size however it is typed, and refuses one too small", () => {
  expect(contextOf("128,000")).toEqual({ ok: true, tokens: 128_000 });
  expect(contextOf("128 000")).toEqual({ ok: true, tokens: 128_000 });
  expect(contextOf("9000")).toEqual({ ok: false, text: "At least 32,000" });
  expect(contextOf("lots")).toEqual({ ok: false, text: "Type a number" });
  expect([tokens(128_000), tokens(131_072), tokens(1_048_576)]).toEqual(["128K", "128K", "1M"]);
});

it("never makes a price up", () => {
  expect(priceWords({})).toBe("No price");
  expect(priceWords({ priceVaries: true })).toBe("Varies");
  expect(priceWords({ price: { input: 0, output: 0 } })).toBe("Free");
  expect(priceWords({ price: { input: 0.075, output: 2.5 } })).toBe("$0.075 in, $2.50 out");
});

it("orders a short list by name, and a long one by maker under headings", () => {
  const of = (x: { name: string; maker?: string }) => x;
  expect(inOrder([{ name: "B", maker: "Alpha" }, { name: "A", maker: "Zeta" }], of)).toEqual({ headed: false, list: [{ name: "A", maker: "Zeta" }, { name: "B", maker: "Alpha" }] });
  const long = Array.from({ length: FEW + 1 }, (_, i) => ({ name: `Model ${String(i)}`, maker: i % 2 === 0 ? "Zeta" : "Alpha" }));
  const out = inOrder(long, of);
  expect(out.headed).toBe(true);
  expect(out.list.slice(0, 3).map((x) => x.name)).toEqual(["Model 1", "Model 3", "Model 5"]);
  expect(new Set(out.list.slice(0, 6).map((x) => x.maker))).toEqual(new Set(["Alpha"]));
});

it("finds a model by any of its words", () => {
  const kimi = { id: "moonshotai/kimi-k3", model: "@a1b2c3d4/moonshotai/kimi-k3", name: "Kimi K3", maker: "Moonshot", efforts: [], defaultEffort: "high", enabled: true } as never;
  expect(finds(kimi, wordsOf("moonshot K3"))).toBe(true);
  expect(finds(kimi, wordsOf("kimi flash"))).toBe(false);
});
