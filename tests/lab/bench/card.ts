// The bench's one card: a variant's runs over its sample, each number with its range over the passes (each pass runs
// every case once), the same cases' history beside them, and, for a variant, its headline against the baseline's runs
// on the cases both ran: "same merges on N of M, X% fewer review rounds, Y% fewer tokens". Pure: no I/O.
import type { Case } from "./cases.ts";
import type { RunResult, Usage } from "./run_case.ts";

const tokensOf = (u: Usage) => u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
const mean = (xs: ReadonlyArray<number>) => (xs.length === 0 ? Number.NaN : xs.reduce((a, b) => a + b, 0) / xs.length);
/** The review rounds a run took: reviews the bench ran on it (0 when nothing was pushed). */
export const roundsOf = (r: RunResult) => r.blockingByRound.length;

/** Runs that ran: a run the bench itself couldn't carry out (its hub or node didn't come up) measures nothing. */
export const counted = (runs: ReadonlyArray<RunResult>) => runs.filter((r) => r.error === undefined);

export interface Range {
  readonly mean: number;
  readonly min: number;
  readonly max: number;
}

/** `metric` per pass (the runs with the same `rep`), then its mean and range over the passes. */
export const overPasses = (runs: ReadonlyArray<RunResult>, metric: (pass: ReadonlyArray<RunResult>) => number): Range => {
  const reps = [...new Set(runs.map((r) => r.rep))].toSorted((a, b) => a - b);
  const values = reps.map((rep) => metric(runs.filter((r) => r.rep === rep))).filter((v) => Number.isFinite(v));
  if (values.length === 0) return { mean: Number.NaN, min: Number.NaN, max: Number.NaN };
  return { mean: mean(values), min: Math.min(...values), max: Math.max(...values) };
};

const share = (pass: ReadonlyArray<RunResult>, test: (r: RunResult) => boolean) => (pass.length === 0 ? Number.NaN : pass.filter(test).length / pass.length);

/** The card's numbers for one variant's runs. */
export const summarize = (runs: ReadonlyArray<RunResult>) => {
  const ran = counted(runs);
  return {
    runs: runs.length,
    failedToRun: runs.length - ran.length,
    cases: new Set(ran.map((r) => r.caseId)).size,
    passes: new Set(ran.map((r) => r.rep)).size,
    merged: overPasses(ran, (p) => share(p, (r) => r.merged)),
    mergedClean: overPasses(ran, (p) => share(p, (r) => r.mergedClean)),
    checkPassed: overPasses(ran, (p) => share(p, (r) => r.checkPassed)),
    rounds: overPasses(ran, (p) => mean(p.map(roundsOf))),
    tests: overPasses(ran, (p) => {
      const withTests = p.filter((r) => r.tests !== null && r.tests.total > 0);
      return withTests.length === 0 ? Number.NaN : withTests.reduce((a, r) => a + r.tests!.passed, 0) / withTests.reduce((a, r) => a + r.tests!.total, 0);
    }),
    judge: overPasses(ran, (p) => mean(p.filter((r) => r.judge !== null).map((r) => r.judge!))),
    tokens: overPasses(ran, (p) => mean(p.map((r) => tokensOf(r.writer)))),
    cost: overPasses(ran, (p) => mean(p.map((r) => r.writer.costUsd))),
    scoringCost: overPasses(ran, (p) => mean(p.map((r) => r.scoring.costUsd))),
    minutes: overPasses(ran, (p) => mean(p.map((r) => r.minutes))),
  };
};

/** Whether most of a case's runs merged (a tie counts as not). */
const mostlyMerged = (runs: ReadonlyArray<RunResult>) => runs.filter((r) => r.merged).length * 2 > runs.length;

/** A variant against the baseline, on the cases both ran. */
export const compare = (variant: ReadonlyArray<RunResult>, baseline: ReadonlyArray<RunResult>) => {
  const v = counted(variant);
  const b = counted(baseline);
  const ids = [...new Set(v.map((r) => r.caseId))].filter((id) => b.some((r) => r.caseId === id)).toSorted();
  const of = (runs: ReadonlyArray<RunResult>, id: string) => runs.filter((r) => r.caseId === id);
  const sameMerges = ids.filter((id) => mostlyMerged(of(v, id)) === mostlyMerged(of(b, id))).length;
  const vCommon = v.filter((r) => ids.includes(r.caseId));
  const bCommon = b.filter((r) => ids.includes(r.caseId));
  const fewer = (metric: (r: RunResult) => number) => {
    const before = mean(bCommon.map(metric));
    const after = mean(vCommon.map(metric));
    return before > 0 ? (before - after) / before : Number.NaN;
  };
  return {
    cases: ids.length,
    sameMerges,
    mergedVariant: ids.filter((id) => mostlyMerged(of(v, id))).length,
    mergedBaseline: ids.filter((id) => mostlyMerged(of(b, id))).length,
    fewerRounds: fewer(roundsOf),
    fewerTokens: fewer((r) => tokensOf(r.writer)),
    fewerCost: fewer((r) => r.writer.costUsd),
  };
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pct = (x: number) => (Number.isFinite(x) ? `${Math.round(x * 100)}%` : "–");
const num = (x: number, digits = 1) => (Number.isFinite(x) ? x.toFixed(digits) : "–");
const usd = (x: number) => (Number.isFinite(x) ? `$${x.toFixed(2)}` : "–");
const mtok = (x: number) => (Number.isFinite(x) ? `${(x / 1_000_000).toFixed(1)}M` : "–");
const ranged = (r: Range, f: (x: number) => string) => (r.min === r.max || !Number.isFinite(r.min) ? f(r.mean) : `${f(r.mean)} (${f(r.min)}–${f(r.max)})`);
const fewerWords = (x: number, what: string) => (!Number.isFinite(x) ? `${what}: no baseline` : x >= 0 ? `${pct(x)} fewer ${what}` : `${pct(-x)} more ${what}`);

/** The headline: "same merges on N of M, X% fewer review rounds, Y% fewer tokens". */
export const headline = (c: ReturnType<typeof compare>) =>
  `same merges on ${c.sameMerges} of ${c.cases} (${c.mergedVariant} merged against the baseline's ${c.mergedBaseline}), ${fewerWords(c.fewerRounds, "review rounds")}, ${fewerWords(c.fewerTokens, "tokens")}`;

export interface CardInput {
  readonly variant: string;
  /** What the variant changes, in words (its JSON). */
  readonly describe: string;
  readonly runs: ReadonlyArray<RunResult>;
  readonly cases: ReadonlyArray<Case>;
  /** The baseline's runs, for a variant's headline; absent for the baseline itself. */
  readonly baseline?: ReadonlyArray<RunResult>;
  readonly command: string;
  readonly at: string;
}

/** The card, in Markdown. */
export const card = (input: CardInput): string => {
  const s = summarize(input.runs);
  const byId = new Map(input.cases.map((c) => [c.id, c]));
  const sample = [...new Set(input.runs.map((r) => r.caseId))].map((id) => byId.get(id)).filter((c): c is Case => c !== undefined);
  const histClean = sample.filter((c) => c.history.mergedClean).length;
  const histRounds = mean(sample.map((c) => c.history.reviewRounds));
  const lines: Array<string> = [];
  lines.push(`# Bench: ${input.variant}`, "");
  if (input.baseline !== undefined) lines.push(`**${headline(compare(input.runs, input.baseline))}.**`, "");
  lines.push(
    `${plural(s.cases, "past order")} × ${plural(s.passes, "pass", "passes")} (${plural(s.runs, "run")}${s.failedToRun > 0 ? `, ${s.failedToRun} of which the bench couldn't run and leaves out` : ""}), ${input.at.slice(0, 10)}. Variant: ${input.describe}. Each number is the mean over the passes, with their range in brackets.`,
    "",
    "| | This run | What really happened |",
    "|---|---|---|",
    `| Merged (check passed, review passed within 3 rounds) | ${ranged(s.merged, pct)} | 100% |`,
    `| Merged on the first review | ${ranged(s.mergedClean, pct)} | ${pct(histClean / Math.max(sample.length, 1))} |`,
    `| Repo's check passed | ${ranged(s.checkPassed, pct)} | |`,
    `| Review rounds per case | ${ranged(s.rounds, (x) => num(x, 2))} | ${num(histRounds, 2)} |`,
    `| The merged change's own tests passing | ${ranged(s.tests, pct)} | 100% |`,
    `| Judge: how much of what merged it does (0–10) | ${ranged(s.judge, num)} | 10 |`,
    `| Writer tokens per case | ${ranged(s.tokens, mtok)} | |`,
    `| Writer cost per case | ${ranged(s.cost, usd)} | |`,
    `| Time per case, minutes | ${ranged(s.minutes, (x) => num(x, 0))} | |`,
    "",
    `The bench's own reviews and judge (and the throwaway bot's lead) cost ${ranged(s.scoringCost, usd)} per case more; they run on the same model whatever the variant. Cost is priced from the runs' transcripts at fleetd's own per-model rates, as its usage report prices a runner that reports none.`,
    "",
    "## Cases",
    "",
    "| Case | Size, area | History | Runs (rounds; ✓ merged) | Tests | Judge | Tokens | Cost | Minutes |",
    "|---|---|---|---|---|---|---|---|---|",
  );
  const rangeOf = (xs: ReadonlyArray<number>, f: (x: number) => string) => {
    const ok = xs.filter((x) => Number.isFinite(x));
    if (ok.length === 0) return "–";
    const lo = Math.min(...ok);
    const hi = Math.max(...ok);
    return lo === hi ? f(lo) : `${f(lo)}–${f(hi)}`;
  };
  for (const c of sample) {
    const runs = input.runs.filter((r) => r.caseId === c.id).toSorted((a, b) => a.rep - b.rep);
    const h = c.history;
    const history = `${h.mergedClean ? "clean" : `${h.reviewRounds} rounds`}${h.reverted ? ", reverted" : ""}${h.brokeLater.length > 0 ? ", broke later" : ""}`;
    const marks = runs.map((r) => (r.error !== undefined ? "error" : r.pushed ? `${roundsOf(r)}${r.merged ? "✓" : "✗"}` : "no push")).join(" ");
    const ran = counted(runs);
    const tests = ran.filter((r) => r.tests !== null).map((r) => `${r.tests!.passed}/${r.tests!.total}`);
    lines.push(
      `| ${c.id} ${c.title.replaceAll("|", "/").slice(0, 70)} | ${c.size}, ${c.area} | ${history} | ${marks} | ${tests.length > 0 ? [...new Set(tests)].join(" ") : "–"} | ${rangeOf(
        ran.filter((r) => r.judge !== null).map((r) => r.judge!),
        (x) => num(x, 0),
      )} | ${rangeOf(
        ran.map((r) => tokensOf(r.writer)),
        mtok,
      )} | ${rangeOf(
        ran.map((r) => r.writer.costUsd),
        usd,
      )} | ${rangeOf(
        ran.map((r) => r.minutes),
        (x) => num(x, 0),
      )} |`,
    );
  }
  const errors = input.runs.filter((r) => r.error !== undefined);
  if (errors.length > 0) lines.push("", "## Runs the bench couldn't carry out", "", ...errors.map((r) => `- ${r.caseId} pass ${r.rep}: ${r.error!.replaceAll("\n", " ").slice(0, 200)}`));
  lines.push("", `Run with: \`${input.command}\``, "");
  return lines.join("\n");
};

/** What a replay of a case of each size costs and takes before the bench has run one of that size: first guesses. */
export const FIRST_GUESS: Readonly<Record<Case["size"], { readonly usd: number; readonly minutes: number }>> = {
  s: { usd: 3, minutes: 20 },
  m: { usd: 7, minutes: 50 },
  l: { usd: 15, minutes: 100 },
};

/**
 * What replaying `todo` is expected to cost (writer and scoring) and take, case by case: a case of a size the bench has
 * run before at those runs' mean, else at the size's first guess. `priced` names the sizes its own runs priced.
 */
export const estimate = (todo: ReadonlyArray<Case>, earlier: ReadonlyArray<RunResult>, cases: ReadonlyArray<Case>) => {
  const sizeOfCase = new Map(cases.map((c) => [c.id, c.size]));
  const ran = counted(earlier).filter((r) => r.pushed);
  const per = (size: Case["size"]) => {
    const same = ran.filter((r) => sizeOfCase.get(r.caseId) === size);
    return same.length === 0
      ? { ...FIRST_GUESS[size], priced: false }
      : { usd: mean(same.map((r) => r.writer.costUsd + r.scoring.costUsd)), minutes: mean(same.map((r) => r.minutes)), priced: true };
  };
  const sizes = (["s", "m", "l"] as const).map((size) => ({ size, ...per(size) }));
  const of = (c: Case) => sizes.find((x) => x.size === c.size)!;
  return {
    usd: todo.reduce((a, c) => a + of(c).usd, 0),
    minutes: todo.reduce((a, c) => a + of(c).minutes, 0),
    sizes: sizes.filter((x) => todo.some((c) => c.size === x.size)),
  };
};
