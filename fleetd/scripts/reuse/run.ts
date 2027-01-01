// Runs one test file under trace.c and says how it ended, how long it took and what it read of the repository.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { anything, MARK, type Reads, readsOf, tracer } from "./trace.ts";

export type Ran = { code: number; ms: number; output: string; reads?: Reads };

/** Whether the suite in `dir` has one preload, and mark_preload.ts is its first import, a static one: code that ran before that look could have listed any folder. */
function marked(dir: string): boolean {
  try {
    const { test } = Bun.TOML.parse(readFileSync(join(dir, "bunfig.toml"), "utf8")) as { test?: { preload?: string | string[] } };
    const [file, ...more] = [test?.preload ?? []].flat();
    if (!file || more.length > 0) return false;
    const [first] = new Bun.Transpiler({ loader: "tsx" }).scanImports(readFileSync(join(dir, file), "utf8"));
    return first?.kind === "import-statement" && resolve(dir, dirname(file), first.path) === join(import.meta.dir, "mark_preload.ts");
  } catch {
    return false;
  }
}

/**
 * `bun test <file>` in `<repo>/<suite>` with `env` and nothing else, traced; `bin`: a folder that lasts, for the tracer. Its two
 * exceptions: "sudo", for tests that start it, which gives nobody root under a trace unless the tracer is root itself: then it
 * is, and the tests are still ours. "untraced", for tests a trace slows too much: what they read is anything, anywhere.
 */
export async function traced(repo: string, suite: string, file: string, env: Record<string, string>, bin: string, args: string[] = [], how?: "sudo" | "untraced"): Promise<Ran> {
  const box = mkdtempSync(join(tmpdir(), "reuse-"));
  try {
    const out = join(box, "trace");
    const sudo = how === "sudo";
    const trace = how === "untraced" ? [] : [await tracer(bin), ...(sudo ? ["-u", userInfo().username] : []), repo, MARK, out];
    // Neither sudo nor bash hands on the environment as it was given, so it is given again.
    const given = ["env", "-i", ...Object.entries(env).map(([name, value]) => `${name}=${value}`)];
    // What it says goes through a real pipe, as in any other job: a program that opens /dev/stderr itself would empty a file, and
    // couldn't open what Bun makes for a child.
    const start = performance.now();
    const child = Bun.spawn(
      ["bash", "-c", 'set -o pipefail; "$@" 2>&1 | cat', "bash", ...(sudo ? ["sudo", "-n"] : []), ...trace, ...given, process.execPath, "test", "--preload", join(import.meta.dir, "preload.ts"), ...args, `./${file}`],
      { cwd: join(repo, suite), env, stdin: "ignore", stdout: "pipe", stderr: "inherit" },
    );
    const output = await child.stdout.text();
    const code = await child.exited;
    const ms = performance.now() - start;
    const reads = how === "untraced" ? anything() : readsOf(await Bun.file(out).text().catch(() => ""), marked(join(repo, suite)));
    return { code, ms, output, ...(reads && { reads }) };
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
}
