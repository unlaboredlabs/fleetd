// The phone app's start budget: the JavaScript the app evaluates before its first screen, as a release build bundles it
// for iOS (minified, before Hermes compiles it). Every module in it runs as the app starts (Expo's Metro imports eagerly),
// so a new dependency or a heavy import lands on every launch. CI's mobile job fails when the bundle grows past
// start-budget.json; a change that grows it for a reason raises the budget in the same PR, with the reason.
//
//   npm run start-budget
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

export interface StartBundle {
  /** The minified bundle's size. */
  readonly bytes: number;
  /** The modules it defines, each evaluated at start. */
  readonly modules: number;
}

/** The modules a Metro bundle defines. */
export const modulesIn = (bundle: string): number => bundle.match(/__d\(function/gu)?.length ?? 0;

/** What in `bundle` is over `budget`, in words; empty when it fits. */
export const overBudget = (bundle: StartBundle, budget: StartBundle): string[] => [
  ...(bundle.bytes > budget.bytes ? [`the bundle is ${String(bundle.bytes)} bytes, over its ${String(budget.bytes)}`] : []),
  ...(bundle.modules > budget.modules ? [`it defines ${String(bundle.modules)} modules, over its ${String(budget.modules)}`] : []),
];

const main = (): void => {
  const out = mkdtempSync(join(tmpdir(), "start-budget-"));
  try {
    const file = join(out, "main.jsbundle");
    execFileSync("npx", ["expo", "export:embed", "--platform", "ios", "--dev", "false", "--minify", "true", "--bundle-output", file, "--assets-dest", join(out, "assets")], {
      cwd: ROOT,
      stdio: ["ignore", "ignore", "inherit"],
    });
    const bundle = { bytes: statSync(file).size, modules: modulesIn(readFileSync(file, "utf8")) };
    const budget = JSON.parse(readFileSync(join(ROOT, "start-budget.json"), "utf8")) as StartBundle;
    console.log(`start bundle: ${String(bundle.bytes)} bytes (budget ${String(budget.bytes)}), ${String(bundle.modules)} modules (budget ${String(budget.modules)})`);
    const over = overBudget(bundle, budget);
    for (const o of over) console.error(`start-budget: ${o} (start-budget.json)`);
    if (over.length > 0) process.exit(1);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
};

if (import.meta.main) main();
