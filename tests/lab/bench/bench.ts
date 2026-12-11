// The bench: one command, one card. Replays a sample of the frozen past orders (freeze.ts) under a variant of today's
// setup, each case `--runs` times on its own throwaway hub (run_case.ts), and ends with the variant's card, published
// as a report of this bot when it runs inside a fleetd agent. Before it starts it prints what the run is expected to
// cost, and starts only with --yes.
//
//   npm run bench --prefix tests/lab -- [--variant <file.json>] [--sample 20] [--runs 2] [--parallel 3] [--yes]
//
// A variant file: { "name": "cheap-helpers", "fleetd": "<path to a fleetd binary>", "projectSet": { "cheapHelpers": true },
// "model": "...", "reasoning": "...", "prompts": { "<prompt id>": "<text>" }, "env": { ... } }, every field but name
// optional. None: the baseline, today's setup (the fleetd installed on this machine), whose card is `bench-baseline`
// and whose runs (`bench-baseline-data`) every variant's card is compared against.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { card, estimate } from "./card.ts";
import { BASELINE_CARD, BASELINE_DATA, BENCH_HOME, type Case, CASES_FILE, CASES_REPORT, casesFromReport, loadCases, sampleOf } from "./cases.ts";
import { inAgent, nodeTool } from "./node.ts";
import { ensureMirror } from "./repos.ts";
import { type RunResult, runCase, stopAll, type Variant } from "./run_case.ts";

const { values: args } = parseArgs({
  options: {
    variant: { type: "string" },
    sample: { type: "string", default: "20" },
    runs: { type: "string", default: "2" },
    parallel: { type: "string", default: "3" },
    cases: { type: "string" },
    resume: { type: "string" },
    yes: { type: "boolean", default: false },
    "no-publish": { type: "boolean", default: false },
  },
});

const say = (line: string) => process.stdout.write(`${line}\n`);

const readReport = async (name: string): Promise<string | undefined> => {
  if (!inAgent()) return undefined;
  try {
    const out = await nodeTool("artifact_read", { name });
    return String(out.content ?? out.artifact?.content ?? "");
  } catch {
    return undefined;
  }
};

const variant: Variant = args.variant === undefined ? { name: "baseline" } : (JSON.parse(fs.readFileSync(args.variant, "utf8")) as Variant);
if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(variant.name)) throw new Error(`the variant's name must be lowercase words joined by hyphens, got ${JSON.stringify(variant.name)}`);
const baseline = variant.name === "baseline";
const runs = Number(args.runs);
const sampleSize = Number(args.sample);
const parallel = Number(args.parallel);
if (![runs, sampleSize, parallel].every((n) => Number.isInteger(n) && n > 0)) throw new Error("--sample, --runs and --parallel take whole numbers above 0");

// The cases: this machine's frozen copy, else the bot's report.
let all: ReadonlyArray<Case>;
if (fs.existsSync(CASES_FILE)) all = loadCases().cases;
else {
  const text = await readReport(CASES_REPORT);
  if (text === undefined) throw new Error(`no cases: neither ${CASES_FILE} nor the ${CASES_REPORT} report (run npm run bench:freeze first)`);
  all = casesFromReport(text).cases;
}
const picked = args.cases === undefined ? sampleOf(all, sampleSize) : args.cases.split(",").map((id) => all.find((c) => c.id === id.trim()) ?? (() => { throw new Error(`no case ${id}`); })());

// The run's results: a fresh run dir, or the one being resumed (its finished replays are kept, not run again).
const runId = args.resume ?? `${new Date().toISOString().slice(0, 16).replace(/[-:T]/gu, "")}-${variant.name}`;
const runDir = path.join(BENCH_HOME, "runs", runId);
const resultsFile = path.join(runDir, "results.jsonl");
const readResults = (file: string): Array<RunResult> =>
  fs.existsSync(file)
    ? fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as RunResult)
    : [];
const done = readResults(resultsFile).filter((r) => r.error === undefined);
const todo: Array<{ c: Case; rep: number }> = [];
// Pass by pass: a run stopped halfway still has whole passes over the sample.
for (let rep = 1; rep <= runs; rep++) for (const c of picked) if (!done.some((r) => r.caseId === c.id && r.rep === rep)) todo.push({ c, rep });

// What it is expected to cost and take, case by case by its size, from the bench's own earlier replays when there are any.
const earlier = fs.existsSync(path.join(BENCH_HOME, "runs"))
  ? fs.readdirSync(path.join(BENCH_HOME, "runs")).flatMap((d) => readResults(path.join(BENCH_HOME, "runs", d, "results.jsonl")))
  : [];
const expected = estimate(
  todo.map((t) => t.c),
  earlier,
  all,
);
const fleetdBin = variant.fleetd ?? process.env.FLEETD_BIN ?? path.join(os.homedir(), ".fleetd/bin/fleetd");
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const sizeWords = { s: "small", m: "medium", l: "large" } as const;
say(`Bench ${variant.name}: ${plural(picked.length, "case")} (${[...new Set(picked.map((c) => c.repo))].map((r) => `${picked.filter((c) => c.repo === r).length} ${r}`).join(", ")}) × ${plural(runs, "run")} = ${plural(picked.length * runs, "replay")}${done.length > 0 ? `, ${done.length} already done in ${runId}` : ""}.`);
say(`fleetd under test: ${fleetdBin}${variant.projectSet ? `; project_set ${JSON.stringify(variant.projectSet)}` : ""}${variant.model ? `; writer ${variant.model} ${variant.reasoning ?? ""}` : ""}${variant.prompts ? `; prompts ${Object.keys(variant.prompts).join(", ")}` : ""}.`);
say(
  `Expected cost: about $${expected.usd.toFixed(0)} for ${plural(todo.length, "replay")}, writer and scoring (${expected.sizes
    .map((x) => `${sizeWords[x.size]} $${x.usd.toFixed(2)} each${x.priced ? "" : " (a first guess)"}`)
    .join(", ")}), and about ${plural(Math.ceil(expected.minutes / parallel / 60), "hour")} at ${parallel} at a time.`,
);
if (!args.yes) {
  say("Nothing started. Add --yes to run it.");
  process.exit(0);
}
if (!fs.existsSync(fleetdBin)) throw new Error(`no fleetd at ${fleetdBin}`);
process.env.FLEETD_BIN = fleetdBin;

fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(runDir, "variant.json"), JSON.stringify({ ...variant, fleetd: fleetdBin }, null, 1));
for (const repo of new Set(picked.map((c) => c.repo))) ensureMirror(repo);

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    say(`${signal}: stopping every replay's hub and node; resume with --resume ${runId}`);
    stopAll();
    process.exit(130);
  });
}

// The pool: `parallel` replays at a time, each in its own dir, each result appended as it ends.
const queue = [...todo];
const worker = async () => {
  for (let next = queue.shift(); next !== undefined && !stopping; next = queue.shift()) {
    const { c, rep } = next;
    const dir = path.join(runDir, `${c.id.replace(/[^\w.-]+/gu, "_")}-${rep}`);
    fs.rmSync(dir, { recursive: true, force: true });
    const result = await runCase(c, variant, rep, dir).catch(
      (e: unknown): RunResult => ({
        caseId: c.id,
        rep,
        variant: variant.name,
        startedAt: new Date().toISOString(),
        minutes: 0,
        pushed: false,
        checkPassed: false,
        blockingByRound: [],
        merged: false,
        mergedClean: false,
        tests: null,
        judge: null,
        judgeWhy: "",
        writer: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
        scoring: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
        nudges: 0,
        error: e instanceof Error ? e.message : String(e),
      }),
    );
    fs.appendFileSync(resultsFile, `${JSON.stringify(result)}\n`);
    say(
      `${c.id} #${rep}: ${result.error ? `error: ${result.error.slice(0, 160)}` : `${result.merged ? "merged" : result.pushed ? "not merged" : "no push"}, ${result.blockingByRound.length} rounds, tests ${result.tests ? `${result.tests.passed}/${result.tests.total}` : "–"}, judge ${result.judge ?? "–"}, $${result.writer.costUsd.toFixed(2)} + $${result.scoring.costUsd.toFixed(2)}, ${result.minutes} min`} (${queue.length} waiting)`,
    );
  }
};
await Promise.all(Array.from({ length: Math.min(parallel, todo.length) }, worker));

// The card: this run's results (the latest of each case and pass), against the baseline's for a variant.
const latest = new Map<string, RunResult>();
for (const r of readResults(resultsFile)) latest.set(`${r.caseId} ${r.rep}`, r);
const results = [...latest.values()].filter((r) => picked.some((c) => c.id === r.caseId));
let against: Array<RunResult> | undefined;
if (!baseline) {
  const local = path.join(BENCH_HOME, "baseline.jsonl");
  const report = fs.existsSync(local) ? undefined : await readReport(BASELINE_DATA);
  against = fs.existsSync(local) ? readResults(local) : report === undefined ? undefined : (JSON.parse(/```json\n([\s\S]*?)\n```/u.exec(report)?.[1] ?? "[]") as Array<RunResult>);
  if (against === undefined) say(`No baseline runs (${local} or the ${BASELINE_DATA} report): the card has no headline.`);
}
const command = `npm run bench --prefix tests/lab --${args.variant === undefined ? "" : ` --variant ${path.basename(args.variant)}`} ${args.cases === undefined ? `--sample ${picked.length}` : `--cases '${args.cases}'`} --runs ${runs} --yes`;
const describe = baseline ? "today's setup (the fleetd installed on the devbox, every prompt and setting as shipped, each case's own writer model)" : `\`${JSON.stringify({ ...variant, fleetd: path.basename(fleetdBin) })}\``;
const text = card({ variant: variant.name, describe, runs: results, cases: all, ...(against === undefined ? {} : { baseline: against }), command, at: new Date().toISOString() });
fs.writeFileSync(path.join(runDir, "card.md"), text);
say(`\n${text}`);
if (baseline) fs.writeFileSync(path.join(BENCH_HOME, "baseline.jsonl"), results.map((r) => JSON.stringify(r)).join("\n") + "\n", { mode: 0o600 });

if (!args["no-publish"] && inAgent()) {
  const name = baseline ? BASELINE_CARD : `bench-${variant.name}`;
  await nodeTool("artifact_publish", { name, title: baseline ? "Bench: today's setup (the baseline)" : `Bench: ${variant.name} against the baseline`, format: "md", content: text });
  say(`Published the card as artifact:${name}`);
  if (baseline) {
    await nodeTool("artifact_publish", {
      name: BASELINE_DATA,
      title: "Bench: the baseline's runs (data)",
      format: "md",
      content: `# The baseline's runs\n\nEvery replay of the baseline card's run, which a variant's card is compared against (tests/lab/bench/bench.ts).\n\n\`\`\`json\n${JSON.stringify(results)}\n\`\`\`\n`,
    });
    say(`Published its runs as artifact:${BASELINE_DATA}`);
  }
} else say(`Card written to ${path.join(runDir, "card.md")}${inAgent() ? "" : " (not inside a fleetd agent: nothing published)"}.`);
