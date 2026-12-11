// A scratch fleet for the CLI's tests: every call gets FLEETD_HOME, HOME and the hub URL of a scratch home under
// $TMPDIR, so nothing reads ~/.fleetd or a live hub; startHub runs a hub on that home.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { seedHubDb } from "../helpers.ts";
import { listenPort } from "../ports.ts";
import { standInTools } from "../tools.ts";

const SRC = join(import.meta.dir, "../../src/main.ts");
/** The version every run reports. */
const SAME_VERSION = "0.0.0-edge.202611081341+e4509af";

export type Run = { code: number; stdout: string; stderr: string };

export class Fleet {
  readonly home: string;
  readonly hubHome: string;
  readonly cwd: string;
  hubUrl = "";
  private hub: ReturnType<typeof Bun.spawn> | undefined;
  /** `tools`: the stand-ins a real node starts (../tools.ts), first on every call's PATH. */
  private readonly tools: Record<string, string> = {};

  constructor(name: string, o: { tools?: boolean } = {}) {
    this.home = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", `fleetd-cli-${name}-`));
    this.hubHome = join(this.home, "hub");
    this.cwd = join(this.home, "cwd");
    mkdirSync(this.cwd, { recursive: true });
    mkdirSync(this.hubHome, { recursive: true, mode: 0o700 });
    if (o.tools) this.tools = standInTools(this.home);
  }

  env(extra: Record<string, string> = {}): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    // Never the person's own fleet, nor a session's.
    delete env.FLEETD_KEY_FILE;
    delete env.FLEETD_THREAD_ID;
    // Units go under the scratch home: `uninstall` never finds the machine's own.
    delete env.XDG_RUNTIME_DIR;
    return { ...env, FLEETD_HOME: this.home, HOME: this.home, XDG_CONFIG_HOME: join(this.home, ".config"), TZ: "UTC", NO_COLOR: "1", FLEETD_VERSION: SAME_VERSION, ...this.tools, ...extra };
  }

  /** Starts a hub on this home and writes the setup.json the CLI reads its address from. Its port is one no other
   * process was handed (../ports.ts), and the hub is this one once its own log says it listens there: a hub that
   * couldn't take the port (another test run's took it first) is started again on another. */
  async startHub(): Promise<void> {
    const log = join(this.home, "hub.log");
    // From the run's migrated copy: a hub that migrates a fresh file fsyncs each migration, and its stop checkpoints
    // that whole log, which took past a hook's 5 s on a loaded machine.
    if (!existsSync(join(this.hubHome, "hub.sqlite"))) seedHubDb(this.hubHome);
    for (let tries = 1; ; tries++) {
      const listen = `127.0.0.1:${listenPort()}`;
      this.hubUrl = `http://${listen}`;
      writeFileSync(join(this.hubHome, "setup.json"), `${JSON.stringify({ listen, url: this.hubUrl, machines: {} }, null, 2)}\n`);
      const hub = Bun.spawn([process.execPath, SRC, "hub", "start", "--home", this.hubHome, "--listen", listen], {
        cwd: this.cwd,
        env: this.env(),
        stdout: "ignore",
        stderr: Bun.file(log),
      });
      this.hub = hub;
      const said = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
      for (let i = 0; i < 200 && hub.exitCode === null && !said().includes(`listening on ${listen}`); i++) await Bun.sleep(50);
      if (hub.exitCode === null && said().includes(`listening on ${listen}`)) {
        for (let i = 0; i < 200; i++) {
          const ok = await fetch(`${this.hubUrl}/healthz`).then((r) => r.ok, () => false);
          if (ok) return;
          await Bun.sleep(50);
        }
      }
      if (hub.exitCode === null || tries === 3 || !/EADDRINUSE|in use/i.test(said())) throw new Error(`the hub did not answer: ${said()}`);
    }
  }

  async run(argv: string[], opts: { env?: Record<string, string>; stdin?: string; cwd?: string } = {}): Promise<Run> {
    const cmd = [process.execPath, SRC, ...argv];
    const proc = Bun.spawn(cmd, {
      cwd: opts.cwd === undefined ? this.cwd : join(this.cwd, opts.cwd),
      env: this.env(opts.env),
      stdin: opts.stdin === undefined ? "ignore" : new Blob([opts.stdin]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  }

  async stop(): Promise<void> {
    if (this.hub) {
      this.hub.kill("SIGTERM");
      await this.hub.exited;
    }
    rmSync(this.home, { recursive: true, force: true });
  }
}
