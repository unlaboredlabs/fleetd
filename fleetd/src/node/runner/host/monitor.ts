// Host-side background command monitors for any runner (Antigravity, Codex, Claude):
// `fleetd agent-mcp`'s `monitor` tool sends a command over a unix socket (`FLEETD_MONITOR_SOCK`) to the session's
// host, which spawns `bash -c <command>` in the session's environment and wakes the agent (via `onWake`) when it
// prints a line (paced to at most once a minute), exits, or times out.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { createConnection, createServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobOutput } from "../../../cli/mac_tool.ts";
import { intoHome, SHELL_HOME_ENV } from "../../agent_home.ts";
import { AUTH_ENV as CODEX_AUTH_ENV } from "../codex_spec.ts";
import { HARNESS_AUTH_VARS } from "../../secrets/env.ts";
import { signal, table } from "../procs.ts";
import { sessionCgroups } from "../scope.ts";
import { SESSION_MARKER, track, untrack } from "./reaper.ts";

export const MONITOR_SOCK_ENV = "FLEETD_MONITOR_SOCK";
export const MONITOR_DEFAULT_MS = 5 * 60_000;
export const MONITOR_MAX_MS = 30 * 60_000;
export const MONITOR_PACE_MS = 60_000;
const OUTPUT_TAIL = 4000;
/** How long after a command exits its output may stay open (a background process it started holds the pipe) before
 * the agent is woken without waiting for it. */
export const MONITOR_STDIO_GRACE_MS = 2_000;

export type MonitorRequest = {
  command: string;
  description?: string;
  timeout_ms?: number;
  cwd?: string;
};

export type MonitorResponse =
  | { ok: true; id: string; description?: string }
  | { ok: false; error: string };

type Active = {
  id: string;
  label: string;
  stop: () => void;
  timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  paceTimer: ReturnType<typeof setTimeout> | undefined;
  done: boolean;
};

type ManagedWatch = { stop(): void; end: Promise<string> };

export type HostMonitorsOptions = {
  env: Record<string, string | undefined>;
  marker: string;
  cwd: string;
  dir?: string;
  paceMs?: number;
  onWake: (text: string) => void;
  onAllEnded?: () => void;
  macLogs?: (job: number, output: JobOutput) => Promise<number>;
  /** In a managed session the machine serves the socket and the command runs through the driver. */
  managed?: (command: string, cwd: string, timeoutMs: number, output: (fd: 1 | 2, bytes: Uint8Array) => void, macJob?: number) => ManagedWatch;
  /** How a command is started; tests pass a fake child. */
  spawn?: typeof spawn;
  stdioGraceMs?: number;
};

function killGroup(pid: number | undefined, sig: NodeJS.Signals): void {
  if (!pid || pid <= 1) return;
  if (process.platform === "linux") {
    signal(table().filter((p) => p.pgid === pid), sig, sessionCgroups(new Set()));
    return;
  }
  try {
    process.kill(-pid, sig);
  } catch {}
}

function clampTimeout(ms: unknown): number {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return MONITOR_DEFAULT_MS;
  return Math.min(Math.round(ms), MONITOR_MAX_MS);
}

/** Owns the unix socket and active background monitors for one session host. */
export class HostMonitors {
  readonly sockPath: string;
  readonly #env: Record<string, string | undefined>;
  readonly #marker: string;
  readonly #cwd: string;
  readonly #paceMs: number;
  readonly #onWake: (text: string) => void;
  readonly #onAllEnded: (() => void) | undefined;
  readonly #macLogs: HostMonitorsOptions["macLogs"];
  readonly managed: HostMonitorsOptions["managed"];
  readonly #spawn: typeof spawn;
  readonly #stdioGraceMs: number;
  readonly #active = new Map<string, Active>();
  readonly #spawnId = randomUUID().slice(0, 8);
  #server: NetServer | undefined;
  #seq = 0;
  #stopped = false;

  constructor(opts: HostMonitorsOptions) {
    this.#env = opts.env;
    this.#marker = opts.marker;
    this.#cwd = opts.cwd;
    this.#paceMs = opts.paceMs ?? MONITOR_PACE_MS;
    this.#onWake = opts.onWake;
    this.#onAllEnded = opts.onAllEnded;
    this.#macLogs = opts.macLogs;
    this.#spawn = opts.spawn ?? spawn;
    this.#stdioGraceMs = opts.stdioGraceMs ?? MONITOR_STDIO_GRACE_MS;
    this.managed = opts.managed;
    if (this.managed) {
      this.sockPath = "";
      return;
    }
    const candidate = opts.dir ? join(opts.dir, "monitor.sock") : "";
    this.sockPath =
      candidate && (candidate.length < 100 || process.platform !== "linux")
        ? candidate
        : join(tmpdir(), `fleetd-mon-${process.pid}-${randomUUID().slice(0, 8)}.sock`);
    rmSync(this.sockPath, { force: true });
    this.#server = createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl).trim();
        const reply = this.handleLine(line);
        socket.end(`${JSON.stringify(reply)}\n`);
      });
      socket.on("error", () => {});
    });
    this.#server.listen(this.sockPath);
    this.#server.unref();
  }

  handleLine(line: string): MonitorResponse {
    if (this.#stopped) return { ok: false, error: "Session host is shutting down." };
    let req: MonitorRequest;
    try {
      req = JSON.parse(line) as MonitorRequest;
    } catch {
      return { ok: false, error: "Invalid monitor request JSON." };
    }
    if (!req || typeof req.command !== "string" || !req.command.trim()) {
      return { ok: false, error: "monitor requires a non-empty command string." };
    }
    return this.arm(req);
  }

  hasActive(): boolean {
    return this.#active.size > 0;
  }

  arm(req: MonitorRequest, opts?: { wakeNote?: string }): MonitorResponse {
    if (this.#stopped) return { ok: false, error: "Session host is shutting down." };
    const id = `mon-${this.#spawnId}-${++this.#seq}`;
    const description = typeof req.description === "string" && req.description.trim() ? req.description.trim() : undefined;
    const label = description ?? id;
    const timeoutMs = clampTimeout(req.timeout_ms);
    const cwd = typeof req.cwd === "string" && req.cwd.trim() ? req.cwd : this.#cwd;
    const wakeSuffix = opts?.wakeNote ? `\n\n${opts.wakeNote}` : "";

    const env: Record<string, string | undefined> = { ...this.#env, [SESSION_MARKER]: this.#marker };
    // Source the session's shell env script (bot and order vars, harness creds cleared) as Bash tool commands do.
    if (!env.BASH_ENV && env.CLAUDE_ENV_FILE) env.BASH_ENV = env.CLAUDE_ENV_FILE;
    // Strip workspace harness credentials before spawning bash so they never enter the monitor process's initial env:
    // with BASH_ENV set, env.sh exports any bot-owned keys cleanly; without BASH_ENV, only Codex's
    // dedicated workspace-key channel (FLEETD_CODEX_API_KEY) is removed so bot vars in process env stay intact.
    delete env[CODEX_AUTH_ENV];
    if (env.BASH_ENV) for (const k of HARNESS_AUTH_VARS) delete env[k];
    // The agent's own home (../../agent_home.ts): a Codex session's host has it by name too.
    if (env[SHELL_HOME_ENV]) intoHome(env, env[SHELL_HOME_ENV]);
    const logs = /^mac[ \t]+logs[ \t]+([1-9]\d*)[ \t]+(?:-f|--follow)$/.exec(req.command.trim());
    const job = logs && Number(logs[1]) <= 0xffffffff ? Number(logs[1]) : undefined;
    const follow = this.#macLogs;
    const watching = follow && job !== undefined ? { follow, job, controller: new AbortController() } : undefined;
    const child = watching || this.managed ? undefined : this.#spawn("bash", ["-c", req.command], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    if (child?.pid) {
      const pid = child.pid;
      track(pid);
      child.once("exit", () => untrack(pid));
    }

    let outBuf = "";
    let errTail = "";
    let pendingLines: string[] = [];
    let lastWakeMs = 0;
    let wokeOnce = false;

    const flushLines = () => {
      if (active.paceTimer) {
        clearTimeout(active.paceTimer);
        active.paceTimer = undefined;
      }
      if (!pendingLines.length || this.#stopped) return;
      const lines = pendingLines.join("\n").slice(-OUTPUT_TAIL);
      pendingLines = [];
      lastWakeMs = Date.now();
      wokeOnce = true;
      this.#onWake(`Monitor "${label}" output:\n${lines}${wakeSuffix}`);
    };

    const scheduleLine = (line: string) => {
      if (active.done || this.#stopped) return;
      pendingLines.push(line);
      const elapsed = Date.now() - lastWakeMs;
      if (lastWakeMs === 0 || elapsed >= this.#paceMs) {
        flushLines();
      } else if (!active.paceTimer) {
        active.paceTimer = setTimeout(flushLines, this.#paceMs - elapsed);
      }
    };

    const finish = (reason: string) => {
      if (active.done) return;
      active.done = true;
      clearTimeout(active.timeoutTimer);
      if (active.paceTimer) {
        clearTimeout(active.paceTimer);
        active.paceTimer = undefined;
      }
      this.#active.delete(id);
      if (this.#active.size === 0 && !this.#stopped) this.#onAllEnded?.();
      if (this.#stopped) return;
      if (outBuf.trim()) pendingLines.push(outBuf.trimEnd());
      outBuf = "";
      const extra = pendingLines.length
        ? `\n${pendingLines.join("\n").slice(-OUTPUT_TAIL)}`
        : !wokeOnce && errTail.trim()
          ? `\nstderr:\n${errTail.trim().slice(-OUTPUT_TAIL)}`
          : "";
      pendingLines = [];
      if (extra || !wokeOnce || reason.startsWith("timed out") || reason.startsWith("lost")) {
        this.#onWake(`Monitor "${label}" ${reason}.${extra}${wakeSuffix}`);
      }
    };

    const stdout = (chunk: Uint8Array) => {
      outBuf += Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("utf8");
      const parts = outBuf.split("\n");
      outBuf = parts.pop()!;
      if (this.managed) outBuf = outBuf.slice(-OUTPUT_TAIL);
      for (const raw of parts) {
        const line = raw.replace(/\r$/, "");
        if (line.length > 0) scheduleLine(line);
      }
    };
    const stderr = (chunk: Uint8Array) => {
      errTail = (errTail + Buffer.from(chunk).toString("utf8")).slice(-OUTPUT_TAIL);
    };
    let remote: ManagedWatch | undefined;
    // Managed commands have an execution limit at the runner. During startup or a lost link
    // a signal may still be queued, so only the recorded end can say the command timed out.
    const timeoutTimer = this.managed && !watching ? undefined : setTimeout(() => {
      if (child) {
        killGroup(child.pid, "SIGTERM");
        setTimeout(() => killGroup(child.pid, "SIGKILL"), 2_000).unref();
      } else watching?.controller.abort();
      finish(`timed out after ${timeoutMs}ms (arm a new monitor if you still need to wait)`);
    }, timeoutMs);
    timeoutTimer?.unref();

    const stop = () => child ? killGroup(child.pid, "SIGKILL") : remote ? remote.stop() : watching?.controller.abort();
    const active: Active = { id, label, stop, timeoutTimer, paceTimer: undefined, done: false };
    this.#active.set(id, active);

    const tail = (data: string | Buffer) => { outBuf = (outBuf + data.toString()).slice(-OUTPUT_TAIL); };
    if (watching) {
      void watching.follow(watching.job, { signal: watching.controller.signal, write: tail })
        .then((code) => finish(`exited (code ${code})`), (error) => finish(`failed: ${String(error)}`));
      return { ok: true, id, ...(description ? { description } : {}) };
    }
    if (this.managed) {
      try {
        remote = this.managed(req.command, cwd, timeoutMs, (fd, bytes) => {
          if (job !== undefined) tail(Buffer.from(bytes));
          else if (fd === 1) stdout(bytes);
          else stderr(bytes);
        }, job);
      } catch (error) {
        this.#active.delete(id);
        return { ok: false, error: String(error) };
      }
      void remote.end.then(finish, (error) => finish(`failed: ${String(error)}`));
      return { ok: true, id, ...(description ? { description } : {}) };
    }
    if (!child) throw new Error("Monitor command did not start");

    child.stdout?.on("data", stdout);
    child.stderr?.on("data", stderr);

    child.once("error", (err) => {
      finish(`failed to start: ${err.message}`);
    });

    // `exit` can come before the command's last output is read (the pre-push check's result line is printed as it
    // exits), so the wake waits for `close`, once its output pipes have drained. A background process the command
    // started may hold them open: then it wakes a moment after the exit with what was read.
    const how = (code: number | null, sig: NodeJS.Signals | null) => (sig ? `killed (${sig})` : `exited (code ${code ?? 0})`);
    child.once("exit", (code, sig) => {
      setTimeout(() => finish(how(code, sig)), this.#stdioGraceMs).unref();
    });
    child.once("close", (code, sig) => {
      finish(how(code, sig));
    });

    return { ok: true, id, ...(description ? { description } : {}) };
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    try {
      this.#server?.close();
    } catch {}
    this.#server = undefined;
    if (this.sockPath) rmSync(this.sockPath, { force: true });
    this.cancel();
  }

  cancel(): void {
    if (!this.#active.size) return;
    for (const active of this.#active.values()) {
      active.done = true;
      clearTimeout(active.timeoutTimer);
      if (active.paceTimer) clearTimeout(active.paceTimer);
      active.stop();
    }
    this.#active.clear();
    if (!this.#stopped) this.#onAllEnded?.();
  }
}

/** Sends one monitor request to the session host's unix socket (`FLEETD_MONITOR_SOCK`). */
export function sendMonitorRequest(sockPath: string, req: MonitorRequest, timeoutMs = 10_000): Promise<MonitorResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buf = "";
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const socket = createConnection(sockPath);
    const timer = setTimeout(() => {
      socket.destroy();
      done(() => reject(new Error("Timed out talking to the session host's monitor socket.")));
    }, timeoutMs);
    socket.once("connect", () => {
      socket.write(`${JSON.stringify(req)}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const line = buf.slice(0, nl).trim();
      socket.end();
      done(() => {
        try {
          resolve(JSON.parse(line) as MonitorResponse);
        } catch {
          reject(new Error("Invalid monitor response from session host."));
        }
      });
    });
    socket.once("close", () => {
      done(() => reject(new Error("Monitor socket closed before replying.")));
    });
    socket.once("error", (err) => {
      done(() => reject(err));
    });
  });
}
