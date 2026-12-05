// The settings every property test (fast-check) runs with. On a PR: a fixed seed and the test's own bounded runs, so CI
// is the same each time and quick. Nightly (FC_DEEP=1, mac.yml): a fresh seed and DEEP_FACTOR times the runs. By hand:
// FC_SEED=<n> replays a seed, FC_PATH=<path> with it replays the one failing case, FC_RUNS=<n> sets the runs. A failure
// prints its seed, its path and the command that replays it; keep its counterexample as a plain test beside the property.
import fc from "fast-check";

/** How many times a PR's runs a nightly run makes. */
export const DEEP_FACTOR = 50;
export const DEEP = process.env.FC_DEEP === "1";
const FIXED_SEED = 20261205;

const given = process.env.FC_SEED;
export const SEED = given !== undefined && given !== "" && Number.isInteger(Number(given)) ? Number(given) : DEEP ? Math.floor(Math.random() * 2 ** 31) : FIXED_SEED;
const RUNS = Number(process.env.FC_RUNS);
const PATH = process.env.FC_PATH || undefined;

export type Options<Ts> = { runs: number } & Omit<fc.Parameters<Ts>, "seed" | "numRuns" | "path">;

function parameters<Ts>(options: Options<Ts>): fc.Parameters<Ts> {
  const { runs, ...rest } = options;
  const numRuns = Number.isInteger(RUNS) && RUNS > 0 ? RUNS : DEEP ? runs * DEEP_FACTOR : runs;
  return { ...rest, seed: SEED, numRuns, ...(PATH ? { path: PATH } : {}) };
}

function failed<Ts>(details: fc.RunDetails<Ts>): Error {
  const replay = `FC_SEED=${SEED}${details.counterexamplePath ? ` FC_PATH=${details.counterexamplePath}` : ""} bun test <this file>`;
  return new Error(`${fc.defaultReportMessage(details) ?? "property failed"}\nReplay it: ${replay}`);
}

/** `fc.assert` at this run's seed and runs: `runs` on a PR, DEEP_FACTOR times that nightly. */
export function check<Ts>(property: fc.IProperty<Ts>, options: Options<Ts>): void {
  const details = fc.check(property, parameters(options));
  if (details.failed) throw failed(details);
}

/** `check` for an async property. */
export async function checkAsync<Ts>(property: fc.IAsyncProperty<Ts>, options: Options<Ts>): Promise<void> {
  const details = await fc.check(property, parameters(options));
  if (details.failed) throw failed(details);
}
