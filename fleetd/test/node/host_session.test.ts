// The session host's kill ladder against real processes. The
// fake claude does what made a group kill insufficient: it starts a "tool" child in its own session (so outside
// claude's process group) that ignores SIGTERM, and it ignores SIGTERM itself. Only the descendant sweep, the SIGKILL
// step and the subreaper's reaping can end that tree cleanly. Linux only: the sweeps read /proc.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { marker, type RunnerEvent } from "../../src/node/runner/host.ts";
import type { ExitInfo } from "../../src/node/runner/host/events.ts";
import { StreamMapper } from "../../src/node/runner/host/mapper.ts";
import { startSession, type Session } from "../../src/node/runner/host/session.ts";
import { statOf } from "../../src/node/runner/procs.ts";
import { waitFor as until } from "../helpers.ts";
import { procAlive as alive } from "./session-kit.ts";

const FAKE_CLAUDE = `#!/bin/sh
trap '' TERM
setsid sh -c 'trap "" TERM; echo $$ > "$PIDFILE.tmp"; mv "$PIDFILE.tmp" "$PIDFILE"; exec sleep 300' &
while [ ! -s "$PIDFILE" ]; do :; done
echo '{"type":"system","subtype":"init","claude_code_version":"2.1.302","model":"fake","cwd":"/fake"}'
cat > "$STDIN_LOG"
exec sleep 300
`;

/** Starts $TOOL detached (setsid) from a shell that exits at once, so the tool is orphaned to its host while claude
 * still runs, the way an agent's \`setsid server &\` would be. */
/** Starts its tool detached and without the marker, which the tool takes on by its last \`exec\` only once the test
 * writes to $FIFO. Until then it is what a sweep sees of a tool mid-\`exec\`: a process whose marker can't be read. */
/** Waits until it has been reparented to the host, says so, then exits on its own once the test writes to $FIFO. */
const DETACHED_TOOL = `#!/bin/sh
while [ "$(cut -d' ' -f4 /proc/$$/stat)" != "$HOST_PID" ]; do :; done
echo $$ > "$PIDFILE.tmp"; mv "$PIDFILE.tmp" "$PIDFILE"
read line < "$FIFO"
`;

const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-session-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

/** Running (not a zombie). */
const within = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([p, Bun.sleep(ms).then(() => Promise.reject(new Error(`timed out: ${what}`)))]);

class Fake {
  readonly dir = join(root, `fake-${++n}`);
  readonly events: RunnerEvent[] = [];
  #waiters: (() => void)[] = [];
  session!: Session;

  constructor() {
    mkdirSync(this.dir);
    Bun.spawnSync(["mkfifo", this.path("fifo")]);
    this.#executable("tool", DETACHED_TOOL);
  }

  path(name: string): string {
    return join(this.dir, name);
  }

  #executable(name: string, text: string): string {
    writeFileSync(this.path(name), text);
    chmodSync(this.path(name), 0o755);
    return this.path(name);
  }

  env(): Record<string, string> {
    return { PIDFILE: this.path("tool.pid"), STDIN_LOG: this.path("stdin.log"), TOOL: this.path("tool"), FIFO: this.path("fifo") };
  }

  /** Starts `script` as a session in this process, and waits for its init: by then the tool wrote its pid. */
  async start(session: string, script: string): Promise<this> {
    const program = this.#executable("claude", script);
    Object.assign(process.env, this.env());
    try {
      for (let tries = 0; ; tries++) {
        try {
          // A marker of its own, never the session this test may run in: the sweeps kill whatever carries it.
          const mark = marker(session);
          if (mark === process.env.FLEETD_RUNNER_SESSION) throw new Error("the fake's marker is this session's");
          this.session = await startSession(program, [], session, mark, (e) => this.#event(e), new StreamMapper(session, () => undefined));
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ETXTBSY" || tries > 100) throw error;
          await Bun.sleep(10);
        }
      }
    } finally {
      for (const k of Object.keys(this.env())) delete process.env[k];
    }
    await within(this.next((e) => typeof e === "object" && "Init" in e), 10_000, "init");
    return this;
  }

  #event(event: RunnerEvent): void {
    this.events.push(event);
    for (const w of this.#waiters.splice(0)) w();
  }

  /** The first event matching `want`, once it came. */
  async next(want: (e: RunnerEvent) => boolean): Promise<RunnerEvent> {
    for (;;) {
      const found = this.events.find(want);
      if (found) return found;
      await new Promise<void>((r) => this.#waiters.push(r));
    }
  }

  /** Every event before the exit, and the exit. */
  async untilExit(): Promise<[RunnerEvent[], ExitInfo]> {
    const exit = await within(this.next((e) => typeof e === "object" && "Exited" in e), 20_000, "the exit");
    return [this.events.filter((e) => e !== exit && !(typeof e === "object" && "Init" in e)), (exit as { Exited: ExitInfo }).Exited];
  }

  toolPid(): number {
    return Number(readFileSync(this.path("tool.pid"), "utf8").trim());
  }

  /** Waits until the tool runs its last image with its marker readable (mid-exec its environ reads empty). */
  async settled(): Promise<void> {
    const tool = this.toolPid();
    await until(
      () => {
        let comm = "";
        let env = "";
        try {
          comm = readFileSync(`/proc/${tool}/comm`, "utf8").trim();
          env = readFileSync(`/proc/${tool}/environ`, "latin1");
        } catch {}
        return ["sleep", "tool"].includes(comm) && env.split("\0").some((v) => v.startsWith("FLEETD_RUNNER_SESSION="));
      },
      30_000,
      `the tool ${tool} never started`,
    );
  }

  /** The processes that carry this fake's environment, as `pid ppid` pairs. */
  processes(): string {
    const ours = `PIDFILE=${this.path("tool.pid")}`;
    return readdirSync("/proc")
      .filter((p) => /^\d+$/.test(p))
      .flatMap((p) => {
        try {
          if (!readFileSync(`/proc/${p}/environ`, "latin1").split("\0").includes(ours)) return [];
          return [`${p} ${statOf(Number(p))?.ppid}`];
        } catch {
          return [];
        }
      })
      .join(", ");
  }

  /** A failing test must not leak its tree: the tool, by its recorded pid, while it is still this fake's. */
  cleanup(): void {
    let pid: number;
    try {
      pid = this.toolPid();
    } catch {
      return;
    }
    let env = "";
    try {
      env = readFileSync(`/proc/${pid}/environ`, "latin1");
    } catch {}
    if (env.split("\0").includes(`PIDFILE=${this.path("tool.pid")}`))
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
  }
}


test("a hosted session gets its memory notice even without a tool hook", async () => {
  const id = "hosted-memory";
  const log = join(root, "notice");
  const old = { IS_SANDBOX: process.env.IS_SANDBOX, FLEETD_TASK_MONITORS: process.env.FLEETD_TASK_MONITORS };
  process.env.IS_SANDBOX = "1";
  delete process.env.FLEETD_TASK_MONITORS;
  let session: Session | undefined;
  try {
    session = await startSession("/bin/sh", ["-c", 'cat > "$1"', "sh", log], id, marker(id), () => {});
    session.tell("This computer ran out of memory.");
    await until(() => Bun.file(log).size > 0, 2_000, "memory notice");
    expect(readFileSync(log, "utf8")).toContain("This computer ran out of memory.");
  } finally {
    session?.close();
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("a run given twice reaches the agent once", async () => {
  const id = "given-twice";
  const log = join(root, "given");
  const session = await startSession("/bin/sh", ["-c", 'cat > "$1"', "sh", log], id, marker(id), () => {});
  try {
    const send = (run_id: string) => session.command({ Send: { run_id, text: `text of ${run_id}`, mode: "plain" } });
    for (const run of ["r1", "r1", "r2", "r1"]) send(run);
    const lines = () => (existsSync(log) ? readFileSync(log, "utf8") : "").match(/text of r\d/g);
    await until(() => lines()?.includes("text of r2") === true, 2_000, "both runs");
    expect(lines()).toEqual(["text of r1", "text of r2"]);
  } finally {
    session.close();
  }
});

test.skipIf(process.platform !== "linux")("a crashed claude leaves no orphan behind", async () => {
  const fake = await new Fake().start("00000000-0000-4000-8000-0000000000a2", FAKE_CLAUDE);
  try {
    await fake.settled();
    const tool = fake.toolPid();
    // A crash: claude dies at once and its tool child, in another session, is orphaned.
    process.kill(fake.session.pid, "SIGKILL");
    const [events, exit] = await fake.untilExit();
    expect(exit.signal).toBe(9);
    expect(events).toEqual([]);
    await until(() => !alive(tool), 5_000, `the orphaned tool child ${tool} survived`);
  } finally {
    fake.cleanup();
  }
}, 30_000);
