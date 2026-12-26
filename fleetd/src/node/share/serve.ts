// A shared port's server that fleetd itself runs (`preview_serve`): an agent's share_port with a `command` names how
// its server starts, and the workspace asks the node to check the port and, when nothing answers there, to start that
// command, at the share and again at a person's Restart. The node starts it as no agent's child: in a login shell in
// `cwd`, detached (a session and so a process group of its own), and in a systemd scope of its own where the machine
// has one, so neither claude's exit, the session's end nor the node's restart takes it. Its group goes into the
// session's kept file as fleetd's own (`owned`), so every sweep spares it while its link is open, and the keeper
// (./keep.ts) stops that group, and only that group, once the link ends, the session still running or not.
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, writeFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import net from "node:net";
import { join } from "node:path";
import { keptFile, type KeptPort, keptText, readKept } from "../../shared/share_kept.ts";
import { homeVars } from "../agent_home.ts";
import { agentScoreLine } from "../oom.ts";
import { boxOf } from "../place/index.ts";
import { statOf } from "../runner/procs.ts";
import { current, hostScope, spawnScoped } from "../runner/scope.ts";
import { inOrder, writeFresh } from "../secrets/files.ts";
import { nowIso } from "../util.ts";

/** How long a start waits for its port to answer before it says it doesn't yet. */
export const ANSWER_WAIT_MS = 30_000;

/** What the workspace asks: the port of a link the session `thread` made, and how to start its server. */
export type ServeCall = {
  thread: string;
  port: number;
  /** Start `command` when the port doesn't answer; else only check it. */
  start: boolean;
  command?: string;
  cwd?: string;
  /** When the link ends: the kept file's end for the port. */
  untilMs?: number;
  /** The home the server runs with: the agent's own (node/agent_home.ts); absent, the node's. */
  home?: string;
};

export type ServeAnswer = { answering: boolean; started?: boolean; log?: string; why?: string };

/** Whether something accepts a connection on `port` on loopback: 127.0.0.1, then ::1. */
export function answers(port: number, timeoutMs = 2_000): Promise<boolean> {
  const one = (host: string) =>
    new Promise<boolean>((resolve) => {
      const s = net.connect({ port, host });
      const done = (ok: boolean) => {
        clearTimeout(timer);
        s.destroy();
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      s.once("connect", () => done(true));
      s.once("error", () => done(false));
    });
  return one("127.0.0.1").then((ok) => ok || one("::1"));
}

/** Whether `port` answers inside the hosted box session `thread` runs in: false while the box is down. */
export async function boxAnswers(thread: string, port: number, timeoutMs = 2_000): Promise<boolean> {
  const dialing = boxOf(thread)?.box.dial("127.0.0.1", port);
  if (!dialing) return false;
  const s = await Promise.race([dialing.catch(() => undefined), Bun.sleep(timeoutMs).then(() => undefined)]);
  if (!s) {
    void dialing.then((late) => late.destroy(), () => {});
    return false;
  }
  s.destroy();
  return true;
}

/** Waits up to `ms` for `port` to answer, while `alive` holds. */
async function answerWithin(port: number, ms: number, alive: () => boolean): Promise<boolean> {
  const until = Date.now() + ms;
  for (;;) {
    if (await answers(port, 1_000)) return true;
    if (!alive() || Date.now() >= until) return false;
    await Bun.sleep(250);
  }
}

/** The environment a started server gets: the node's basics, as a session's; its login shell adds the rest. */
function baseEnv(): Record<string, string> {
  const keys = ["HOME", "PATH", "USER", "LANG", "SHELL"];
  return Object.fromEntries(keys.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]!]])));
}

/** Where a started server's output goes: beside the session's kept file. */
export const serveLog = (hosts: string, thread: string, port: number) => join(hosts, `${thread}.port-${port}.log`);

/** The ports a kept file names; none where there is no file. */
export const keptIn = (file: string): Promise<KeptPort[]> => readFile(file, "utf8").then(readKept, () => []);

/** Makes a kept file say what `change` makes of the ports it names now, one change at a time and off the event loop. */
export const changeKept = (file: string, change: (is: KeptPort[]) => KeptPort[]): Promise<void> =>
  inOrder(`the ports of ${file}`, async () => {
    const is = await keptIn(file);
    const before = keptText(is);
    const now = change(is);
    if (!now.length) await rm(file, { force: true });
    // No sessions' folder: nothing to keep it for.
    else if (keptText(now) !== before) await writeFresh(file, keptText(now)).catch((e: NodeJS.ErrnoException) => e.code === "ENOENT" || Promise.reject(e));
  });

/** Records the group fleetd started for `port` in `thread`'s kept file, as fleetd's own, until `untilMs`. */
export async function recordOwned(hosts: string, thread: string, port: number, untilMs: number, pid: number): Promise<void> {
  const st = statOf(pid);
  const group = { pid, pgid: st?.pgid ?? pid, ...(st?.start !== undefined ? { start: st.start } : {}) };
  await changeKept(keptFile(join(hosts, thread)), (is) => {
    const until = is.find((p) => p.port === port)?.untilMs ?? untilMs;
    return [...is.filter((p) => p.port !== port), { port, untilMs: until, group, owned: true }];
  });
}

/** Checks `c.port`, and when it doesn't answer and `c.start` asks, starts `c.command` in `c.cwd` and waits for it. */
export async function serve(hosts: string, c: ServeCall, waitMs = ANSWER_WAIT_MS, scoped = true): Promise<ServeAnswer> {
  if (await answers(c.port)) return { answering: true };
  if (!c.start) return { answering: false };
  if (!c.command || !c.cwd) return { answering: false, why: "No command was shared to start it." };
  if (!existsSync(c.cwd)) return { answering: false, why: `Its folder ${c.cwd} is gone.` };
  if (!existsSync(hosts)) return { answering: false, why: "This machine has no sessions' folder." };
  const log = serveLog(hosts, c.thread, c.port);
  const fd = openSync(log, "a", 0o600);
  let exited = false;
  try {
    writeFileSync(fd, `${nowIso()} fleetd starts: ${c.command}\n`);
    const scope = scoped ? await current() : undefined;
    const { child } = await spawnScoped(scope && hostScope(scope), "/bin/bash", ["-lc", `${agentScoreLine()}${c.command}`], c.thread, (program, argv, s) =>
      spawn(program, argv, { cwd: c.cwd, env: { ...baseEnv(), ...(c.home ? homeVars(c.home) : {}), PORT: String(c.port), ...s?.env }, stdio: ["ignore", fd, fd], detached: true }),
    );
    child.once("exit", () => (exited = true));
    child.unref();
    const pid = child.pid;
    if (pid === undefined) return { answering: false, log, why: "The command didn't start." };
    await recordOwned(hosts, c.thread, c.port, c.untilMs ?? Date.now() + ANSWER_WAIT_MS, pid);
    console.log(`${nowIso()} INFO fleetd started a shared port's server {"sessionId":"${c.thread}","port":${c.port},"pid":${pid}}`);
  } finally {
    closeSync(fd);
  }
  const answering = await answerWithin(c.port, waitMs, () => !exited);
  return {
    answering,
    started: true,
    log,
    ...(answering ? {} : { why: exited ? "The command exited before its port answered." : `Its port didn't answer within ${Math.round(waitMs / 1000)} seconds.` }),
  };
}
