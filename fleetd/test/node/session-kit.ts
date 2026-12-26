// What the node's session tests share: a SessionService's config over a temp home and the fake host, a repo to run
// in, the hub's calls on the service, secrets sealed to the node, and a wait for what the sessions do.
import { spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import * as files from "node:fs/promises";
import { join } from "node:path";
import { statOf } from "../../src/node/runner/procs.ts";
import type { SessionConfig, SessionService } from "../../src/node/sessions/index.ts";

/** A node in `home`/node over the fake host (fake-host.sh), with claude's env file in `home`; `more` overrides. */
export const sessionConfig = (home: string, more: Partial<SessionConfig> = {}): SessionConfig => ({
  home: join(home, "node"),
  claudeEnv: join(home, "claude.env"),
  baseEnv: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin", BUN_BIN: process.execPath },
  claudeBin: "/bin/true",
  fleetd: [join(import.meta.dir, "fake-host.sh")],
  retryScheduleMs: [50, 50, 50],
  idleReapMs: 60_000,
  ...more,
});

/** A git repo at `dir` on main with one empty commit. */
export const gitRepo = (dir: string) => {
  mkdirSync(dir, { recursive: true });
  spawnSync("git", ["-C", dir, "init", "-q", "-b", "main"]);
  spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"]);
};

/** The files put in place off the event loop from now until `done()`, those alone whose bytes the disk held before the
 * rename; `at` hears each as it is renamed. */
export const syncedFirst = (at: (target: string) => void = () => {}) => {
  const held = new Set<string>();
  const targets: string[] = [];
  const { open, rename } = files;
  const spies = [
    spyOn(files, "open").mockImplementation((async (path: string, ...more: []) => {
      const file = await open(path, ...more);
      const sync = file.sync.bind(file);
      file.sync = async () => (await sync(), void held.add(path));
      return file;
    }) as typeof open),
    spyOn(files, "rename").mockImplementation((async (from: string, to: string) => {
      at(to);
      if (held.has(from)) targets.push(to);
      await rename(from, to);
    }) as typeof rename),
  ];
  return { done: () => (spies.forEach((s) => s.mockRestore()), targets) };
};

/** The hub's calls on `service()`: `call` gives the raw reply, `ok` its result or throws. */
export const hubCalls = (service: () => SessionService) => {
  let calls = 0;
  const call = (op: string, args: Record<string, unknown> = {}) => service().handle({ id: `c${++calls}`, call: { op, ...args } as never });
  const ok = async (op: string, args: Record<string, unknown> = {}) => {
    const reply = await call(op, args);
    if (!("ok" in reply.result)) throw new Error(`${op}: ${JSON.stringify(reply.result)}`);
    return reply.result.ok as Record<string, any>;
  };
  return { call, ok };
};

/** `value` sealed to the node of `boxKey`, base64, as the hub sends a secret. */
export const sealer = (boxKey: { seal: (plain: Uint8Array) => Uint8Array }) => (value: string) => Buffer.from(boxKey.seal(Buffer.from(value))).toString("base64");

/** What `fn` gives once it is neither undefined nor false, checked every 20 ms for `ms`. */
export const until = async <T>(what: string, fn: () => T | undefined | false, ms = 20_000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const got = fn();
    if (got !== undefined && got !== false) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
};

/** What `fn` gives once it is truthy, checked every 20 ms for `ms`. */
export const untilTruthy = async <T>(what: string, fn: () => T | undefined | false | Promise<T | undefined | false>, ms = 20_000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const got = await fn();
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
};

/** Whether `pid` is live and not a zombie according to `/proc`. */
export const procAlive = (pid: number): boolean => statOf(pid)?.zombie === false;
