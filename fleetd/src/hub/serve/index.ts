// `fleetd workspace start` (`hub start` before): parses its flags, opens the database in `--home`, starts
// every module's loops and serves HTTP until SIGTERM/SIGINT.
import { isLiveHubHome, liveHubRefusal } from "../../cli/common.ts";
import { listeners } from "../../cli/setup/shared.ts";
import { refreshOwnUnit } from "../../cli/setup/units.ts";
import { closeSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { damagedDatabase } from "../backup/index.ts";
import { startAll } from "./loops.ts";
import { registerAll } from "./areas.ts";
import { systemClock } from "../../shared/clock.ts";
import { expandHome, fleetdDir } from "../../shared/home.ts";
import { Hub, type Listen } from "../api/hub.ts";
import { Registry } from "../api/registry.ts";
import { serve, stop } from "../http/index.ts";
import { link } from "../link/index.ts";
import { HubDb } from "../store/db.ts";
import { MigrationFailed } from "../store/migrations.ts";
import { tryLock } from "../../node/flock.ts";
import { protect } from "../../node/oom.ts";
import { people } from "../people/store.ts";
import { WORKSPACE_USAGE } from "../../cli/usages.ts";

export const DEFAULT_LISTEN: Listen = { host: "127.0.0.1", port: 4790 };

/** `host:port`, `:port` or `port`; IPv6 hosts in brackets, as in `[::1]:4790`. */
export function parseListen(value: string): Listen | undefined {
  const colon = value.lastIndexOf(":");
  const [rawHost, rawPort] = colon < 0 ? ["", value] : [value.slice(0, colon), value.slice(colon + 1)];
  if (!/^\d+$/.test(rawPort)) return undefined;
  const port = Number(rawPort);
  if (port < 1 || port > 65535) return undefined;
  const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  return { host: host || DEFAULT_LISTEN.host, port };
}

export type HubOptions = { home?: string; listen: Listen };

/** The flags of `hub start`, with node:util parseArgs's strict rules and messages: the last one wins, no positionals. */
export function parseHubArgs(argv: string[]): HubOptions | string {
  const values: { home?: string; listen?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    const positional = `Unexpected argument '${arg}'. This command does not take positional arguments`;
    if (arg === "--") {
      const next = argv[i + 1];
      return next === undefined ? parsed(values) : `Unexpected argument '${next}'. This command does not take positional arguments`;
    }
    const body = arg.startsWith("--") ? arg.slice(2) : "";
    if (!body) return arg.length > 1 && arg.startsWith("-") ? `Unknown option '${arg}'` : positional;
    const eq = body.indexOf("=");
    const name = eq < 0 ? body : body.slice(0, eq);
    if (name !== "home" && name !== "listen") return `Unknown option '--${name}'`;
    let value = eq < 0 ? undefined : body.slice(eq + 1);
    if (value === undefined) {
      value = argv[++i];
      if (value === undefined) return `Option '--${name} <value>' argument missing`;
    }
    values[name] = value;
  }
  return parsed(values);
}

function parsed(values: { home?: string; listen?: string }): HubOptions | string {
  if (values.listen === undefined) return { ...(values.home === undefined ? {} : { home: values.home }), listen: DEFAULT_LISTEN };
  const listen = parseListen(values.listen);
  if (!listen) return `--listen must be host:port, got '${values.listen}'`;
  return { ...(values.home === undefined ? {} : { home: values.home }), listen };
}

/**
 * The URL `fleetd init` saved in `<home>/setup.json`: undefined
 * without one, when the file isn't valid, or for a wildcard address no device can dial.
 */
export function configuredUrl(home: string): string | undefined {
  let state: unknown;
  try {
    state = JSON.parse(readFileSync(join(home, "setup.json"), "utf8"));
  } catch {
    return undefined;
  }
  const s = state as { listen?: unknown; url?: unknown; machines?: unknown } | null;
  if (!s || typeof s.listen !== "string" || typeof s.url !== "string" || !s.machines || typeof s.machines !== "object") {
    return undefined;
  }
  if (Object.keys(s.machines).some((id) => !/^[a-z0-9-]{1,32}$/.test(id))) return undefined;
  const url = s.url;
  return url === "" || url.includes("0.0.0.0") || url.includes("[::]") ? undefined : url;
}

/** Builds the hub over `<home>/hub.sqlite` and its tool registry, every module's tools registered. */
export function build(home: string, listen: Listen): { hub: Hub; tools: Registry } {
  const db = HubDb.open(home);
  for (const d of db.drift) {
    console.warn(
      d.kind === "changed"
        ? `workspace db: migration ${d.name} changed after it ran; it doesn't run again`
        : `workspace db: migration ${d.name} was run by a newer fleetd`,
    );
  }
  const url = configuredUrl(home);
  const hub = new Hub({ home, listen, ...(url === undefined ? {} : { url }) }, db, systemClock);
  // An older hub's human keys all become its owner's devices; a new hub gets its owner here.
  people(hub).ensureOwner();
  const tools = new Registry();
  registerAll(tools);
  return { hub, tools };
}

/**
 * How long the hub's stop waits for the lead calls it is answering: agents' fleetd tool calls in flight get their
 * answers rather than a dropped link.
 */
export const LEAD_CALLS_GRACE_MS = 2000;

const STAMPED = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z /;

/** Each line the hub logs starts with its time and level, as the Rust hub's tracing lines and the node's do, so its
 * log reads by time. A line that is stamped already (the node's shared helpers write their own) is left as it is. */
export function stampLogs(): void {
  const levels = [["debug", "DEBUG"], ["log", "INFO"], ["info", "INFO"], ["warn", "WARN"], ["error", "ERROR"]] as const;
  for (const [method, level] of levels) {
    const write = console[method].bind(console);
    console[method] = (...args: unknown[]) => {
      const stamp = `${new Date().toISOString()} ${level}`;
      if (typeof args[0] !== "string") return write(stamp, ...args);
      if (STAMPED.test(args[0])) return write(...args);
      // Into the first string, so a format in it (`%s`) still reads its arguments.
      write(`${stamp} ${args[0]}`, ...args.slice(1));
    };
  }
}

/** How long a start waits for the workspace before it on the same home to let go of it (a service restart's). */
export const HOME_HELD_WAIT_MS = 15_000;

/**
 * One workspace per home: a flock on `<home>/workspace.lock`, held for the process's life (the fd stays open), with the
 * holder's pid and address written in it for the refusal. A second start on a running workspace's home would migrate
 * and write its database beside it. Waits `waitMs` for one that is stopping. The fd, or the refusal's words.
 */
export async function holdHome(home: string, listen: string, waitMs = HOME_HELD_WAIT_MS): Promise<number | string> {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = join(home, "workspace.lock");
  const fd = openSync(file, "a+", 0o600);
  for (const until = Date.now() + waitMs; ; ) {
    if (tryLock(fd)) break;
    if (Date.now() >= until) {
      closeSync(fd);
      let holder = "";
      try {
        holder = readFileSync(file, "utf8").trim();
      } catch {}
      const [pid, at] = holder.split(" ");
      const who = pid === undefined || pid === "" ? "" : ` (pid ${pid}${at === undefined ? "" : `, at ${at}`})`;
      return `a workspace already runs on ${home}${who}. Stop it first (fleetd workspace stop), or give this one a home of its own (--home <dir>).`;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  ftruncateSync(fd, 0);
  writeSync(fd, `${process.pid} ${listen}\n`, 0);
  return fd;
}

/** Listening on `listen` failed: who holds it, and what to do, in a sentence; undefined for any other failure. */
export function listenRefusal(error: unknown, listen: Listen): string | undefined {
  if ((error as { code?: unknown } | null)?.code !== "EADDRINUSE") return undefined;
  const held = listeners(listen.port).filter((l) => l.pid !== process.pid);
  const by = held.length === 0 ? "another program" : held.map((l) => `${l.name || "a program"} (pid ${l.pid})`).join(", ");
  const host = listen.host.includes(":") ? `[${listen.host}]` : listen.host;
  return `${host}:${listen.port} is in use by ${by}. Stop it, or start the workspace on another port (--listen ${host}:<free port>).`;
}

/** `fleetd hub start <argv>`: 2 on bad flags, 0 after SIGTERM/SIGINT, 1 on a failure. */
export async function hubStart(argv: string[]): Promise<number> {
  const options = parseHubArgs(argv);
  if (typeof options === "string") {
    process.stderr.write(`fleetd: ${options}\n\nusage:\n${WORKSPACE_USAGE}`);
    return 2;
  }
  const home = options.home === undefined ? join(fleetdDir(), "hub") : expandHome(options.home);
  // A second hub on the live one's home from an agent's session would migrate and run its database beside it.
  if (isLiveHubHome(home)) {
    process.stderr.write(`fleetd: ${liveHubRefusal("Starting a workspace on the live workspace's home")}\n`);
    return 1;
  }
  // The address checked before the home or its database is made: a taken port leaves nothing behind.
  try {
    Bun.serve({ hostname: options.listen.host, port: options.listen.port, reusePort: false, fetch: () => new Response() }).stop(true);
  } catch (error) {
    const said = listenRefusal(error, options.listen);
    if (said !== undefined) {
      process.stderr.write(`fleetd: ${said}\n`);
      return 1;
    }
  }
  const held = await holdHome(home, `${options.listen.host}:${options.listen.port}`);
  if (typeof held === "string") {
    process.stderr.write(`fleetd: ${held}\n`);
    return 1;
  }
  stampLogs();
  protect("hub");
  refreshOwnUnit();
  let built: ReturnType<typeof build>;
  try {
    built = build(home, options.listen);
  } catch (error) {
    const damaged = damagedDatabase(error, join(home, "hub.sqlite"));
    if (damaged !== undefined) {
      process.stderr.write(`fleetd: ${damaged}\n`);
      return 1;
    }
    if (!(error instanceof MigrationFailed)) throw error;
    process.stderr.write(`fleetd: ${error.message}\n`);
    return 1;
  }
  const { hub, tools } = built;
  let server: ReturnType<typeof serve>;
  try {
    server = serve(hub, tools);
  } catch (error) {
    const said = listenRefusal(error, options.listen);
    if (said === undefined) throw error;
    hub.db.close();
    process.stderr.write(`fleetd: ${said}\n`);
    return 1;
  }
  // On stderr as the Rust hub's, which what starts a hub reads it from, and an INFO line all the same.
  console.error(`${new Date().toISOString()} INFO fleetd workspace: home ${home}, listening on ${options.listen.host}:${server.port}`);
  startAll(hub);
  // From here on one task's failure never takes the hub down, as a tokio task's panic doesn't: it is logged and the
  // hub carries on. A failure to start (above) still ends it.
  process.on("unhandledRejection", (reason) => console.error("fleetd workspace: a task failed:", reason));
  process.on("uncaughtException", (error) => console.error("fleetd workspace: a task failed:", error));
  // The read worker is a separate entry point of the compiled binary: a build that left it out says so at start,
  // not at the first long read.
  hub.db.read("SELECT 1").catch((error: Error) => console.error(`fleetd workspace: ${error.message}`));
  await new Promise<void>((resolve) => {
    for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => resolve());
  });
  // The lead calls being answered finish first, then every node link closes as a restart (1012), so each node redials
  // at once; the app sockets close as going away (1001) as the shutdown fires.
  await link(hub).stop(LEAD_CALLS_GRACE_MS);
  hub.shutdown.abort();
  await stop(server);
  hub.db.close();
  return 0;
}
