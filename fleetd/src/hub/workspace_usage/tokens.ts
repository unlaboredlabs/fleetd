// What model runs took, for Usage: a finished run as rows of the token sums (`usage_tokens` here, fleetd cloud's own
// table there), and those rows as the page's answer, each valued by the one price table (shared/model_prices.ts). Both
// readers use the same code, so a run counts and is worth the same in either. Sums are kept by quarter of an hour, the
// finest any time zone's midnight falls on, so a day is whole wherever it is read. Values are added up in whole
// millionths of a dollar: every split adds up to its total exactly. Pure: no database.
import type {
  SpanExtra,
  WorkspaceUsageDayModel,
  WorkspaceUsageModel,
  WorkspaceUsageTokens,
  WorkspaceUsageWork,
} from "../../shared/contracts.ts";
import { columnSpeed, shortName } from "../../shared/ai_models.ts";
import { isConnectionModel } from "../../shared/connections.ts";
import { apart, isLong, listedId, type TokenCounts, valueUsd } from "../../shared/model_prices.ts";
import { COMPANY_DISPLAY, familyOf } from "../reviews/second.ts";

export const SLOT_MS = 900_000;
/** The longest model id kept: an added endpoint's own can have 200 characters, after `@<connection id>/`. */
const MODEL_MAX = 220;

export type WorkKind = WorkspaceUsageWork["kind"];
/** What a run ran on, as its machine said (`SpanExtra.paid`); empty when it didn't: on its own sign-in or key, or from before machines did. */
export type PaidBy = NonNullable<SpanExtra["paid"]> | "";

/** Sums of the runs that share everything above `runs`. */
export type TokenRow = {
  /** When, to the day: any moment of the calendar day read for, or the start of the runs' quarter of an hour. */
  at: number;
  /** The bot's machine and project; empty when it has none. */
  m: string;
  p: string;
  who: string | null;
  kind: WorkKind;
  /** Its id as the runner gave it; empty when it wasn't recorded. */
  model: string;
  /** As a profile's column says it: 1 Fast, 2 Ultrafast. */
  speed: number;
  paid: PaidBy;
  /** 1: the runner reported what the runs are worth (`microUsd`); 0: only their tokens, worth the published price; 2:
   * only their tokens, and which published price each has can't be known. */
  reported: 0 | 1 | 2;
  runs: number;
  ms: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  /** The part of the four above in requests at the model's long-context price. */
  longInput: number;
  longRead: number;
  longWrite: number;
  longOutput: number;
  microUsd: number;
};

const SUMS = ["runs", "ms", "input", "cacheRead", "cacheWrite", "output", "longInput", "longRead", "longWrite", "longOutput", "microUsd"] as const;

/** One finished run, as its span says it. */
export type FinishedRun = {
  startMs: number;
  endMs: number;
  m: string | null;
  p: string | null;
  kind: WorkKind;
  /** Who is answerable for it: an agent's order's starter; a lead's turn, each of its orders' starters, else who last
   * wrote to it. Several share it evenly. */
  who: readonly (string | null)[];
  /** Its profile's model and speed, for what the span doesn't say itself. */
  profileModel?: string | null;
  speed?: number | null;
  extra: SpanExtra;
};

/** The kind of work a session does. `role`: its span's; `task`: whether it is an agent of an order. */
export const workKind = (role: string | null | undefined, task: boolean): WorkKind =>
  role === "lead" ? "lead" : role === "reviewer" || role === "qa" ? "review" : role === "implementer" || role === "reader" || task ? "agent" : "other";

/** The rows of the runs of no bot the workspace has: fleetd's own short runs, and those of bots removed since. */
export const HELPERS = "Helpers";
export const REMOVED_BOTS = "Removed bots";

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

/** A run's model: what its span says, else its profile's. Runners once cut an id at 120 characters, where the profile
 * still has the whole of it. */
export function modelOf(span: string | null | undefined, profile: string | null | undefined): string {
  const said = span?.trim() ?? "";
  const whole = profile?.trim() ?? "";
  return (said === "" || (said.length === 120 && whole.startsWith(said)) ? whole : said).slice(0, MODEL_MAX);
}

/** The model of a run's profile: as the profile says, else, where it is gone, its name when that is a model's (old ones were). */
export const profileModelOf = (model: string | null | undefined, profile: string | null | undefined): string | null =>
  model?.trim() ? model : profile && /^(claude-|gemini-|gpt-|grok-|xai\/|antigravity\/|openai\/)/iu.test(profile) ? profile : null;

/** A run as rows to add to the sums: one for each person it counts for. Together they are the run, exactly. */
export function runRows(run: FinishedRun): TokenRow[] {
  const x = run.extra;
  const model = modelOf(x.model, run.profileModel);
  const company = familyOf(model);
  const all = apart(company, {
    inputTokens: count(x.inputTokens),
    cacheReadTokens: count(x.cacheReadTokens),
    cacheWriteTokens: count(x.cacheWriteTokens),
    outputTokens: count(x.runOutputTokens ?? x.outputTokens),
  });
  const long = apart(company, {
    inputTokens: count(x.longInputTokens),
    cacheReadTokens: count(x.longCacheReadTokens),
    cacheWriteTokens: count(x.longCacheWriteTokens),
    outputTokens: count(x.longOutputTokens),
  });
  // On an added endpoint the run's cost is the endpoint's own, or worked out call by call at the price it publishes, a
  // free one's 0 included; without one it isn't known. Elsewhere a runner that knows no price says 0, which is no value.
  const microUsd = count((x.costUsd ?? 0) * 1_000_000);
  // Grok tells a turn's tokens as one sum: once that is as long as a long request, no one can say which of its requests were.
  const unsure = x.priceUnknown === true || (company === "xai" && isLong(model, all.input + all.cacheRead + all.cacheWrite, run.startMs));
  const reported = microUsd > 0 || (isConnectionModel(model) && x.costUsd === 0) ? 1 : unsure ? 2 : 0;
  const sums: Pick<TokenRow, (typeof SUMS)[number]> = {
    runs: 1,
    ms: Math.max(0, Math.round(run.endMs - run.startMs)),
    ...all,
    longInput: Math.min(long.input, all.input),
    longRead: Math.min(long.cacheRead, all.cacheRead),
    longWrite: Math.min(long.cacheWrite, all.cacheWrite),
    longOutput: Math.min(long.output, all.output),
    microUsd,
  };
  const who = [...new Set(run.who)].sort((a, b) => (a ?? "").localeCompare(b ?? ""));
  if (who.length === 0) who.push(null);
  return who.map((person, k) => {
    const row: TokenRow = {
      at: Math.floor(run.startMs / SLOT_MS) * SLOT_MS,
      m: run.m ?? "",
      p: run.p ?? "",
      who: person,
      kind: run.kind,
      model,
      speed: run.speed ?? 0,
      paid: x.paid === "key" || x.paid === "plan" ? x.paid : "",
      reported,
      ...sums,
    };
    // Whole parts, what is left over to the first.
    if (who.length > 1) for (const f of SUMS) row[f] = Math.floor(sums[f] / who.length) + (k === 0 ? sums[f] % who.length : 0);
    return row;
  });
}

/** What an added endpoint's model is called, and whose it is. Its runs already have their cost, so its price isn't needed. */
type EndpointModelOf = (model: string) => { company: string; companyName: string; modelName: string };

const KNOWN = /claude|gemini|^(?:gpt-|openai\/|grok-|xai\/|antigravity\/)/iu;

/** Runs added up, and as the answer says them. */
class Sum {
  #n = { runs: 0, ms: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, micro: 0, billed: 0, unpriced: 0 };
  #estimated = false;
  add(r: TokenRow, micro: number | undefined): void {
    const n = this.#n;
    n.runs += r.runs;
    n.ms += r.ms;
    n.input += r.input;
    n.cacheRead += r.cacheRead;
    n.cacheWrite += r.cacheWrite;
    n.output += r.output;
    if (micro === undefined) n.unpriced += r.input + r.cacheRead + r.cacheWrite + r.output;
    else {
      n.micro += micro;
      if (r.paid === "key") n.billed += micro;
      if (r.reported === 0 && micro > 0) this.#estimated = true;
    }
  }
  get micro(): number {
    return this.#n.micro;
  }
  get all(): number {
    return this.#n.input + this.#n.cacheRead + this.#n.cacheWrite + this.#n.output;
  }
  out(): WorkspaceUsageTokens {
    const n = this.#n;
    return {
      ...(n.billed > 0 ? { billedUsd: n.billed / 1e6 } : {}),
      cacheReadTokens: n.cacheRead,
      cacheWriteTokens: n.cacheWrite,
      ...(this.#estimated ? { estimated: true as const } : {}),
      inputTokens: n.input,
      outputTokens: n.output,
      runMs: n.ms,
      runs: n.runs,
      ...(n.unpriced > 0 ? { unpricedTokens: n.unpriced } : {}),
      valueUsd: n.micro / 1e6,
    };
  }
}

const NONE: WorkspaceUsageTokens = { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 0, outputTokens: 0, runMs: 0, runs: 0, valueUsd: 0 };

class Sums<K> {
  readonly by = new Map<K, Sum>();
  add(k: K, r: TokenRow, micro: number | undefined): void {
    let s = this.by.get(k);
    if (s === undefined) this.by.set(k, (s = new Sum()));
    s.add(r, micro);
  }
  out(k: K): WorkspaceUsageTokens {
    return this.by.get(k)?.out() ?? NONE;
  }
  /** Most value first, then most tokens. */
  sorted(): [K, Sum][] {
    return [...this.by].sort(([ka, a], [kb, b]) => b.micro - a.micro || b.all - a.all || String(ka).localeCompare(String(kb)));
  }
}

const models = (sums: Sums<string> | undefined, endpointModel: EndpointModelOf): WorkspaceUsageModel[] =>
  (sums?.sorted() ?? []).map(([model, sum]) => {
    if (isConnectionModel(model)) {
      const { company, companyName, modelName } = endpointModel(model);
      return { company, companyName, model, modelName, tokens: sum.out() };
    }
    const company = familyOf(model);
    return {
      ...(KNOWN.test(model) ? { company, companyName: COMPANY_DISPLAY[company] } : {}),
      model,
      modelName: model === "" ? "Unknown model" : shortName(model),
      tokens: sum.out(),
    };
  });

/** What a row is worth in millionths of a dollar: as its runner said, else at published prices; undefined when neither can say. */
export function microOf(r: TokenRow): number | undefined {
  if (r.reported === 1) return r.microUsd;
  if (r.reported === 2) return undefined;
  const all: TokenCounts = { input: r.input, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite, output: r.output };
  const long: TokenCounts = { input: r.longInput, cacheRead: r.longRead, cacheWrite: r.longWrite, output: r.longOutput };
  const usd = valueUsd(r.model, all, { atMs: r.at, speed: columnSpeed(r.speed), long });
  return usd === undefined ? undefined : Math.round(usd * 1e6);
}

/** The rows of a period and the one before (`at` before `since`), split every way the page shows. */
export function tallyTokens(
  rows: readonly TokenRow[],
  on: {
    since: number;
    /** Which of the period's days a moment falls on. */
    dayOf: (at: number) => number;
    days: number;
    /** Whether the workspace has a bot, by "<machine>/<project>". */
    hasBot: (key: string) => boolean;
    /** The person a row is shown under: one the workspace no longer has goes with null. */
    person: (id: string | null) => string | null;
    endpointModel: EndpointModelOf;
  },
) {
  const whole = new Sums<"total" | "previous">();
  const bots = new Sums<string>();
  /** The projects that are no bot of the workspace, and whether only helpers ran in them. */
  const helpersOnly = new Map<string, boolean>();
  const members = new Sums<string | null>();
  const work = new Sums<WorkKind>();
  const workModels = new Map<WorkKind, Sums<string>>();
  const byModel = new Sums<string>();
  const byDay = Array.from({ length: on.days }, () => ({ all: new Sum(), models: new Sums<string>() }));
  for (const r of rows) {
    const micro = microOf(r);
    if (r.at < on.since) {
      whole.add("previous", r, micro);
      continue;
    }
    const model = listedId(r.model);
    whole.add("total", r, micro);
    const bot = `${r.m}/${r.p}`;
    if (on.hasBot(bot)) bots.add(bot, r, micro);
    else {
      bots.add(r.kind === "other" ? HELPERS : REMOVED_BOTS, r, micro);
      if (r.kind !== "other") helpersOnly.set(bot, false);
      else if (!helpersOnly.has(bot)) helpersOnly.set(bot, true);
    }
    members.add(on.person(r.who), r, micro);
    work.add(r.kind, r, micro);
    let kinds = workModels.get(r.kind);
    if (kinds === undefined) workModels.set(r.kind, (kinds = new Sums()));
    kinds.add(model, r, micro);
    byModel.add(model, r, micro);
    const day = byDay[on.dayOf(r.at)];
    day?.all.add(r, micro);
    day?.models.add(model, r, micro);
  }
  return {
    total: whole.out("total"),
    previous: whole.out("previous"),
    bots,
    helpersOnly,
    members,
    models: models(byModel, on.endpointModel),
    work: work.sorted().map(([kind, sum]): WorkspaceUsageWork => ({ kind, models: models(workModels.get(kind), on.endpointModel), tokens: sum.out() })),
    days: byDay.map((d) => ({
      tokens: d.all.out(),
      models: d.models.sorted().map(([model, s]): WorkspaceUsageDayModel => ({ model, tokens: s.all, valueUsd: s.micro / 1e6 })),
    })),
  };
}
export type TokenTally = ReturnType<typeof tallyTokens>;
