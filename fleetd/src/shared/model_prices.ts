// What a model's tokens are worth: each provider's published API prices, in USD per million tokens, and how a run's
// tokens are priced by them. One table for self-hosted workspaces and fleetd cloud (`fleetd/shared/model_prices`), so
// both show the same Token value. Pure. A model that isn't here has no published price fleetd knows: its tokens count
// and it gets no value, never a guess. When a provider changes a price, add the new one with its `from` (the old row's
// end is the new one's start), and move the date read.
//
// Read 2026-12-23 from:
//   Claude  https://platform.claude.com/docs/en/about-claude/pricing (cache writes: the 5-minute price)
//   OpenAI  https://developers.openai.com/api/docs/pricing (cache writes: the 30-minute price)
//   Google  https://aistudio.google.com/docs/pricing; Argon by https://aistudio.google.com/docs/models, which bills it
//           as Carbon since 2026-12-15
//   xAI     https://docs.grok.com/docs/models (no charge of its own for cache writes)
import type { AiCompany } from "./contracts.ts";
import type { Speed } from "./ai_models.ts";
import { isConnectionModel } from "./connections.ts";

/** A run's tokens, each kind apart: `input` is what no cache served, so the four never overlap. */
export type TokenCounts = { input: number; cacheRead: number; cacheWrite: number; output: number };

/** USD per million tokens. */
type Rates = readonly [input: number, cacheRead: number, cacheWrite: number, output: number];

export type ModelPrice = {
  rates: Rates;
  /** A request whose prompt (cached tokens included) is `from` tokens or more is priced whole at these. */
  long?: { from: number; rates: Rates };
  /** Times the standard price at each speed offered. */
  speeds?: Partial<Record<Speed, number>>;
};

/** Prices in the order they start; the first holds for everything before the second. */
type Dated = readonly { from?: string; price: ModelPrice }[];

const FAST = { fast: 2 } as const;
/** OpenAI's requests over 272,000 input tokens; its Fast is 2× Standard on every model. */
const openai = (rates: Rates, long: Rates, ultrafast?: number): ModelPrice => ({
  rates,
  long: { from: 272_001, rates: long },
  speeds: ultrafast === undefined ? FAST : { ...FAST, ultrafast },
});
/** Ultrafast on GPT-6.2 is 3× as a promotion through 2027-02-28, then 6×. */
const promoted = (rates: Rates, long: Rates): Dated => [{ price: openai(rates, long, 3) }, { from: "2027-03-01", price: openai(rates, long, 6) }];
const flat = (price: ModelPrice): Dated => [{ price }];
/** Gemini 4 starts charging for cache writes, at 1.25× input, on 2027-01-12. */
const gemini4 = (input: number, cacheRead: number, output: number): Dated => [
  { price: { rates: [input, cacheRead, 0, output] } },
  { from: "2027-01-12", price: { rates: [input, cacheRead, input * 1.25, output] } },
];
const grok = (cacheRead: number): Dated => flat({ rates: [2, cacheRead, 0, 6], long: { from: 200_000, rates: [4, cacheRead * 2, 0, 12] } });

const FABLE_5_2: Dated = flat({ rates: [8, 0.2, 10, 40], speeds: FAST });
const FABLE_5_1: Dated = flat({ rates: [10, 0.25, 12.5, 50] });
const FABLE_5: Dated = flat({ rates: [10, 1, 12.5, 50] });
const OPUS_5_5: Dated = flat({ rates: [4, 0.2, 5, 20], speeds: FAST });
const OPUS_4: Dated = flat({ rates: [5, 0.5, 6.25, 25] });
const SONNET_5_5: Dated = flat({ rates: [2, 0.1, 2.5, 10] });
const SONNET_4: Dated = flat({ rates: [3, 0.3, 3.75, 15] });

const PRICES: Readonly<Record<string, Dated>> = {
  "claude-fable-5-2": FABLE_5_2,
  "claude-mythos-5-2": FABLE_5_2,
  "claude-fable-5-1": FABLE_5_1,
  "claude-mythos-5-1": FABLE_5_1,
  "claude-fable-5": FABLE_5,
  "claude-mythos-5": FABLE_5,
  "claude-opus-5-6": OPUS_5_5,
  "claude-opus-5-5": OPUS_5_5,
  "claude-opus-5": flat({ rates: [5, 0.5, 6.25, 25], speeds: FAST }),
  "claude-opus-4-8": OPUS_4,
  "claude-opus-4-7": OPUS_4,
  "claude-opus-4-6": OPUS_4,
  "claude-opus-4-5": OPUS_4,
  "claude-sonnet-5-6": SONNET_5_5,
  "claude-sonnet-5-5": SONNET_5_5,
  "claude-sonnet-5": flat({ rates: [2, 0.2, 2.5, 10] }),
  "claude-sonnet-4-6": SONNET_4,
  "claude-sonnet-4-5": SONNET_4,
  "claude-haiku-5-5": flat({ rates: [0.1, 0.01, 0.125, 0.5], long: { from: 100_001, rates: [0.5, 0.05, 0.625, 2.5] } }),
  "claude-haiku-4-5": flat({ rates: [1, 0.1, 1.25, 5] }),

  "gpt-6.3-astra": flat(openai([8, 0.4, 10, 40], [16, 0.8, 20, 60])),
  "gpt-6.2-astra": promoted([8, 0.4, 10, 40], [16, 0.8, 20, 60]),
  "gpt-6.2-sol": promoted([2, 0.1, 2.5, 10], [4, 0.2, 5, 15]),
  "gpt-6.1-sol": flat(openai([2, 0.1, 2.5, 10], [4, 0.2, 5, 15], 6)),
  "gpt-6.1-terra": flat(openai([1, 0.05, 1.25, 5], [2, 0.1, 2.5, 7.5])),
  "gpt-6-astra": flat(openai([10, 1, 12.5, 50], [20, 2, 25, 75], 6)),
  "gpt-6-sol": flat(openai([2, 0.2, 2.5, 10], [4, 0.4, 5, 15])),
  "gpt-6-luna": flat(openai([0.1, 0.01, 0.125, 0.5], [0.2, 0.02, 0.25, 0.75])),
  "gpt-5.6-sol": flat(openai([5, 0.5, 6.25, 30], [10, 1, 12.5, 45])),
  "gpt-5.6-terra": flat(openai([2, 0.2, 2.5, 12], [4, 0.4, 5, 18])),
  "gpt-5.6-luna": flat(openai([0.2, 0.02, 0.25, 1.2], [0.4, 0.04, 0.5, 1.8])),

  "gemini-4-carbon": gemini4(4, 0.2, 20),
  "gemini-4-argon": gemini4(4, 0.2, 20),
  "gemini-4-neon": gemini4(3, 0.15, 15),
  // https://aistudio.google.com/docs/pricing#gemini-helium (2026-12-31)
  "gemini-helium": gemini4(1.5, 0.075, 7.5),
  "gemini-4-hydrogen": gemini4(1.5, 0.075, 7.5),
  "gemini-3.8-flash": [{ price: { rates: [0.75, 0.075, 0, 3.75] } }, { from: "2027-01-01", price: { rates: [1.5, 0.15, 0, 7.5] } }],

  // https://docs.grok.com/developers/grok-5-beta (2027-01-01). Half price during beta, no end date announced.
  "grok-5-beta": flat({ rates: [1, 0.1, 0, 3], long: { from: 256_000, rates: [2, 0.2, 0, 6] } }),
  "grok-4.7": grok(0.5),
  "grok-4.6": grok(0.5),
  "grok-4.5": grok(0.3),
  "grok-4.3": flat({ rates: [1.25, 0.2, 0, 2.5], long: { from: 200_000, rates: [2.5, 0.4, 0, 5] } }),
};

/**
 * A model's id as its provider lists it: without a runner's or a proxy's prefix (`antigravity/`, `cyber/`), the
 * runner's context mark (`[1m]`), a dated release's date or the thinking level a Gemini endpoint adds
 * (`gemini-4-neon-high`). Still exact: "gpt-6.2-sol-mini" is no "gpt-6.2-sol". A model on an added endpoint
 * (`@k3f9x2ab/openai/gpt-6.2-sol`) stays whole: it is that endpoint's, at that endpoint's price, whatever its name says.
 */
export const listedId = (model: string): string =>
  isConnectionModel(model)
    ? model
    : model
        .trim()
        .toLowerCase()
        .replace(/\[[^\]]*\]$/u, "")
        .replace(/^.*\//u, "")
        .replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/u, "")
        .replace(/^(gemini-.+)-(?:minimal|low|medium|high|xhigh|max)$/u, "$1");

/** `model`'s published price at `atMs`; undefined when fleetd knows none. */
export function priceOf(model: string, atMs: number): ModelPrice | undefined {
  const dated = Object.hasOwn(PRICES, listedId(model)) ? PRICES[listedId(model)] : undefined;
  return dated?.findLast((d) => d.from === undefined || atMs >= Date.parse(d.from))?.price;
}

/** Whether one request with a prompt of `prompt` tokens (cached ones included) is priced as a long one. */
export const isLong = (model: string, prompt: number, atMs: number): boolean => prompt >= (priceOf(model, atMs)?.long?.from ?? Infinity);

const priced = (t: TokenCounts, [input, cacheRead, cacheWrite, output]: Rates) =>
  t.input * input + t.cacheRead * cacheRead + t.cacheWrite * cacheWrite + t.output * output;

/**
 * What `tokens` are worth in USD at the published API prices; undefined without one. `long`: the part of them that ran
 * in long requests. A speed the provider lists no price for has no value either.
 */
export function valueUsd(model: string, tokens: TokenCounts, on: { atMs: number; speed?: Speed | undefined; long?: TokenCounts | undefined }): number | undefined {
  const price = priceOf(model, on.atMs);
  const times = on.speed === undefined ? 1 : price?.speeds?.[on.speed];
  if (price === undefined || times === undefined) return undefined;
  const long = on.long ?? { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  const extra = price.long === undefined ? 0 : priced(long, price.long.rates) - priced(long, price.rates);
  return ((priced(tokens, price.rates) + extra) * times) / 1_000_000;
}

/**
 * A run's tokens with no overlap, from what its runner reported. OpenAI and xAI count the cached tokens in the input;
 * Claude and Google (through Antigravity) report the input without them.
 */
export function apart(company: AiCompany, t: { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number }): TokenCounts {
  const cached = t.cacheReadTokens + t.cacheWriteTokens;
  return {
    input: company === "openai" || company === "xai" ? Math.max(0, t.inputTokens - cached) : t.inputTokens,
    cacheRead: t.cacheReadTokens,
    cacheWrite: t.cacheWriteTokens,
    output: t.outputTokens,
  };
}

