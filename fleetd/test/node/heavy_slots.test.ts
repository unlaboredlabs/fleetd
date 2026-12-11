// `fleetd heavy-slot` (agents' `fleetd-heavy`): a machine's heavy runs (full checks, whole suites) take turns for its
// heavy-run slots. N+1 at once: N run, one waits, saying so. A slot frees when its run ends however it ends (a crash, a
// kill), the queue is first come first served, and scripts/check.sh runs itself under the wrapper where there is one.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { callerSlice, HELD, install, quotaArgs } from "../../src/node/heavy_slots.ts";
import { AGENTS_SLICE } from "../../src/node/runner/scope.ts";

const SRC = join(import.meta.dir, "../../src/main.ts");
const ROOT = join(import.meta.dir, "../../..");
// Bun's 5 s default doesn't fit several cold fleetd starts on a loaded machine.
const SLOW = 30_000;

// A check that writes "start <name>" to the log, then holds its slot until the test writes go-<name> (or 30 s pass),
// then exits with go-<name>'s contents.
const CHECK = `#!/bin/sh
echo "start $1" >>"$HOME_DIR/log"
n=0
while [ ! -e "$HOME_DIR/go-$1" ] && [ $n -lt 600 ]; do sleep 0.05; n=$((n + 1)); done
exit "$(cat "$HOME_DIR/go-$1" 2>/dev/null || echo 0)"
`;

type Check = { name: string; proc: Bun.Subprocess<"ignore", "ignore", "pipe">; err: () => string };
const homes: string[] = [];
afterEach(() => {
  // Lets every check still holding (a killed wrapper's orphan among them) end, then drops its home.
  for (const home of homes.splice(0)) {
    for (const n of "abcd") if (!existsSync(join(home, `go-${n}`))) writeFileSync(join(home, `go-${n}`), "0");
    rmSync(home, { recursive: true, force: true });
  }
});

function machine(heavySlots: number) {
  const home = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-heavy-slots-"));
  homes.push(home);
  writeFileSync(join(home, "node.json"), JSON.stringify({ hub: "http://127.0.0.1:1", machineId: "devbox", name: "devbox", enrolled: true, heavySlots }));
  const script = join(home, "check");
  writeFileSync(script, CHECK);
  chmodSync(script, 0o755);
  // This test runs inside a check of its own, which holds a slot of another machine's.
  const env: Record<string, string | undefined> = { ...process.env, HOME_DIR: home };
  delete env[HELD];
  delete env.FLEETD_CHECK_SLOT;
  const started = () => (existsSync(join(home, "log")) ? readFileSync(join(home, "log"), "utf8").trim().split("\n") : []);
  // Through the wrapper agents run, as they do: `fleetd-heavy <command>`.
  const wrapper = install(home, [process.execPath, SRC]);
  // `fleetd-heavy <argv>` in `cwd`.
  const run = (name: string, argv: string[], cwd?: string): Check => {
    const proc = Bun.spawn([wrapper, ...argv], { cwd, env: { ...env, WRAPPER: wrapper }, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    let err = "";
    void (async () => {
      for await (const chunk of proc.stderr) err += new TextDecoder().decode(chunk);
    })();
    return { name, proc, err: () => err };
  };
  const start = (name: string) => run(name, [script, name]);
  const release = (name: string, code = 0) => writeFileSync(join(home, `go-${name}`), String(code));
  return { home, started, run, start, release };
}

async function until(what: string, ok: () => boolean) {
  for (const end = Date.now() + 20_000; !ok(); ) {
    if (Date.now() > end) throw new Error(`never: ${what}`);
    await Bun.sleep(20);
  }
}

describe("the slots", () => {

  // FLEETD_CHECK_SLOT: what a node from before Nov 23 sets, and the only one a branch's older scripts/check.sh reads.
  for (const held of [HELD, "FLEETD_CHECK_SLOT"]) {
    test(`a run already holding a slot (${held}) runs one inside it at once`, async () => {
      const m = machine(1);
      const a = m.start("a");
      await until("a starts", () => m.started().length === 1);
      const home = homes.at(-1)!;
      writeFileSync(join(home, "go-inner"), "0");
      // `check-slot`: the old wrapper's command.
      const inner = Bun.spawn([process.execPath, SRC, "check-slot", home, join(home, "check"), "inner"], {
        env: { ...process.env, HOME_DIR: home, [held]: "1" },
        stdout: "ignore",
        stderr: "pipe",
      });
      expect(await inner.exited).toBe(0);
      expect(await new Response(inner.stderr).text()).toBe("");
      m.release("a");
      await a.proc.exited;
    }, SLOW);
  }
});

describe("runs that take no slot", () => {
  test("a check that wraps itself, run under fleetd-heavy, takes one slot, not two", async () => {
    const m = machine(1);
    // As scripts/check.sh: it runs itself under the wrapper unless it holds a slot.
    const nests = join(m.home, "nests");
    writeFileSync(nests, `#!/bin/sh\n[ -n "$FLEETD_HEAVY_SLOT" ] || exec "$WRAPPER" "$0" "$@"\nexec "$HOME_DIR/check" "$@"\n`);
    chmodSync(nests, 0o755);
    const a = m.run("a", [nests, "a"]);
    await until("a starts", () => m.started().includes("start a"));
    m.release("a");
    expect(await a.proc.exited).toBe(0);
    expect(a.err()).toBe("");
  }, SLOW);

});

describe("scripts/check.sh", () => {
  // A stand-in wrapper, named `name`, that says what it was asked to run; the PATH has no real one (this test may run
  // as an agent's, whose PATH has).
  const withWrapper = (name: string, held?: string) => {
    const bin = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-check-wrapper-"));
    homes.push(bin);
    mkdirSync(join(bin, "bin"));
    writeFileSync(join(bin, "bin", name), `#!/bin/sh\necho "${name}: $*"\n`);
    chmodSync(join(bin, "bin", name), 0o755);
    const path = (process.env.PATH ?? "").split(":").filter((d) => !existsSync(join(d, "fleetd-heavy")) && !existsSync(join(d, "fleetd-check-slot")));
    const env: Record<string, string | undefined> = { ...process.env, PATH: [join(bin, "bin"), ...path].join(":") };
    delete env[HELD];
    delete env.FLEETD_CHECK_SLOT;
    if (held) env[held] = "1";
    return Bun.spawnSync(["bash", join(ROOT, "scripts/check.sh"), "nope"], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" });
  };
  test("runs itself under fleetd-heavy where it is on the PATH", () => {
    const out = withWrapper("fleetd-heavy");
    expect(out.stdout.toString()).toBe(`fleetd-heavy: ${join(ROOT, "scripts/check.sh")} nope\n`);
  });
  for (const held of [HELD, "FLEETD_CHECK_SLOT"]) {
    test(`but not inside a run that holds a slot (${held})`, () => {
      const out = withWrapper("fleetd-heavy", held);
      expect(out.exitCode).toBe(2);
      expect(out.stderr.toString()).toContain("unknown check: nope");
    });
  }
});

describe("shared agents slice", () => {
  test("heavy runs join fleetd-agents.slice when the caller is in it or the user manager activated it", () => {
    const cg = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-heavy-cg-"));
    homes.push(cg);
    // Test preload sets FLEETD_AGENTS_SLICE="" so tests never touch the live machine's slice unless passed explicitly.
    expect(callerSlice(`/user.slice/user-1000.slice/user@1000.service/fleetd.slice/${AGENTS_SLICE}/run-p1.scope`, cg)).toBeUndefined();
    expect(callerSlice(`/user.slice/user-1000.slice/user@1000.service/fleetd.slice/${AGENTS_SLICE}/run-p1.scope`, cg, AGENTS_SLICE)).toBe(AGENTS_SLICE);
    expect(callerSlice("/user.slice/user-1000.slice/user@1000.service/app.slice/run-p1.scope", cg, AGENTS_SLICE)).toBeUndefined();
    expect(callerSlice("/system.slice/foo.service", cg, AGENTS_SLICE)).toBeUndefined();
    // systemd nests dashed slice names: fleetd-agents.slice lives under fleetd.slice/fleetd-agents.slice.
    mkdirSync(join(cg, "user.slice/user-1000.slice/user@1000.service/fleetd.slice", AGENTS_SLICE), { recursive: true });
    expect(callerSlice("/user.slice/user-1000.slice/user@1000.service/app.slice/run-p1.scope", cg, AGENTS_SLICE)).toBe(AGENTS_SLICE);

    const withSlice = quotaArgs({ cpus: 4, shortPeriod: true, slice: AGENTS_SLICE, unit: "run-p1.scope" });
    expect(withSlice).toContain(`--slice=${AGENTS_SLICE}`);
    expect(withSlice).toContain("--property=CPUQuota=400%");
    const withoutSlice = quotaArgs({ cpus: 4, shortPeriod: false });
    expect(withoutSlice.some((a) => a.startsWith("--slice="))).toBe(false);
  });
});
