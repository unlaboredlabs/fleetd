// The factory lab's harness: one hub and one node of the fleetd under test, on a project that isn't fleetd
// (project.ts), with the offline claude stand-in (fakeClaude.ts) first on the node's PATH. Everything lives in one
// run dir; every process is started here and stopped by the PID captured at spawn, along with whatever it started.
// No network and no GitHub, so it runs in CI. The helpers are what the W9 scenarios share: add the project, spawn
// writers, kill or stop and start the node, wait for a task's state, read `fleetd status`, metrics_get and the lead's
// digest, and check the person's checkout is byte for byte as they left it.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { type Body, callToolWith, check, descendants, fleetdCommand, type Lead, leadIn, type LeadOut, log, ok, type ProcInfo, sharedCaches, sleep, stillRuns, until, waitEventWith } from "../harness.ts";
import { createProject, type Project, stateDiff, treeBytes } from "./project.ts";
import { sampleMac } from "./mac.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const MACHINE = "factory-a";
const TASK_EVENTS = ["task.queued", "task.started", "task.idle", "task.completed", "task.failed", "task.cancelled"];

export interface Factory {
  readonly dir: string;
  readonly hubUrl: string;
  readonly project: Project;
  readonly ref: { readonly machineId: string; readonly projectId: string };
  readonly callTool: ReturnType<typeof callToolWith>;
  /** A person's device, for Settings and chat. Created only by scenarios that use it. */
  readonly person: ReturnType<typeof callToolWith>;
  readonly waitEvent: ReturnType<typeof waitEventWith>;
  readonly cursor: () => Promise<number>;
  readonly until: typeof until;
  /** fleetd's lead tools as the project's lead calls them, through the node's socket in the project's root. */
  readonly lead: (name: string, args: Body, text?: string, trigger?: () => void) => Promise<LeadOut>;
  /** The same as another of the machine's projects' lead calls them, from its root. */
  readonly leadAt: (root: string) => Lead;
  /** Opens a workstream (an order) the harness drives itself; returns its id. */
  readonly workstream: (title: string) => Promise<string>;
  /** Spawns a writer under `workstreamId` with spawn_agent; returns the task as spawned. */
  readonly spawnWriter: (workstreamId: string, title: string, prompt: string) => Promise<Body>;
  readonly task: (taskId: string) => Promise<Body>;
  /** Every event after `cursor` (of `types`, if given), in hub order. */
  readonly eventsSince: (cursor: number, types?: ReadonlyArray<string>) => Promise<Array<Body>>;
  /** The project's agents the slot board counts as running now. */
  readonly running: () => Promise<number>;
  /** Waits until the task is in one of `states`; fails at once if it ends in another. */
  readonly waitTask: (taskId: string, states: ReadonlyArray<string>, ms?: number) => Promise<Body>;
  /** SIGKILL, a crash: its sessions are orphaned until it starts again. */
  readonly killNode: () => Promise<void>;
  /** SIGTERM, a graceful stop. */
  readonly stopNode: () => Promise<void>;
  /** Starts the node again and waits for its link to be live. */
  readonly startNode: () => Promise<void>;
  readonly nodePid: () => number | undefined;
  /** `fleetd status` as the person reads it (`json: true`: its --json). */
  readonly status: (opts?: { readonly json?: boolean }) => string;
  /** metrics_get for the project, since `since` (default 7 days ago). */
  readonly metrics: (since?: Date) => Promise<{ readonly isError: boolean; readonly body: Body }>;
  /** Starts (or restarts, fresh) the project's lead and returns the digest its first turn was given. */
  readonly leadDigest: () => Promise<string>;
  /** The user messages a session was given, in order, as filed by the claude stand-in. */
  readonly messages: (threadId: string) => Array<string>;
  /** The node's own summary of a session (its branch, worktree, recreatedFrom), read from its store. */
  readonly sessionSummary: (threadId: string) => Body | undefined;
  /** Records the person's checkout byte for byte; `unchanged()` fails, naming the paths, when anything differs. */
  readonly humanCheckout: () => { readonly unchanged: (why: string) => void };
}

interface Proc {
  readonly name: string;
  readonly child: ChildProcess;
}

const freePort = (host: string) =>
  new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, host, () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });

const start = (dir: string, name: string, args: Array<string>, env: Record<string, string>): Proc => {
  fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
  const logFile = fs.openSync(path.join(dir, "logs", `${name}.log`), "a");
  const [bin, argv] = fleetdCommand(args);
  const child = spawn(bin, argv, { env, stdio: ["ignore", logFile, logFile] });
  fs.closeSync(logFile);
  log(`started ${name} pid=${child.pid}`);
  return { name, child };
};
const alive = (p: Proc) => p.child.exitCode === null && p.child.signalCode === null;
const stop = async (p: Proc, signal: "SIGTERM" | "SIGKILL" = "SIGTERM") => {
  if (!alive(p)) return;
  const exited = new Promise((r) => p.child.once("exit", r));
  const timer = setTimeout(() => p.child.kill("SIGKILL"), 15_000);
  p.child.kill(signal);
  await exited;
  clearTimeout(timer);
  log(`stopped ${p.name} pid=${p.child.pid} (${signal})`);
};

/**
 * The run's environment for a user whose HOME is `home`. `claude` on its PATH is the stand-in; `fleetd` is the build
 * under test, for the agents' shells.
 */
function labEnv(dir: string): { readonly PATH: string; readonly env: (home: string) => Record<string, string> } {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  // FLEETD_LAB_DIR: where the stand-in finds replies.json, the lab's canned replies (fakeClaude.ts).
  fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nFLEETD_LAB_DIR='${dir}' FLEETD_CLI_BIN=fleetd exec '${process.execPath}' '${path.join(HERE, "fakeClaude.ts")}' "$@"\n`, { mode: 0o755 });
  const [fleetdBin, fleetdPrefix] = fleetdCommand([]);
  fs.writeFileSync(path.join(bin, "fleetd"), `#!/bin/sh\nexec ${[fleetdBin, ...fleetdPrefix].map((a) => `'${a}'`).join(" ")} "$@"\n`, { mode: 0o755 });
  const PATH = `${bin}:${process.env.PATH ?? ""}`;
  // TMPDIR: this session's scratch dir, on disk, never a /tmp that may be held in memory.
  const env = (home: string) => ({
    HOME: home,
    PATH,
    LANG: "C.UTF-8",
    USER: process.env.USER ?? "lab",
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    // A clock the caller set for the run (libfaketime's LD_PRELOAD and FAKETIME…), passed on to the fleet's processes:
    // heroLab.ts's chats are stamped 9:40 that way, whenever it runs.
    ...Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && (e[0] === "LD_PRELOAD" || e[0].startsWith("FAKETIME")))),
  });
  return { PATH, env };
}

/**
 * The hub a factory runs on, as the kit needs it: its address, and the two things the kit otherwise does on the hub's
 * own machine. A hub the kit starts (startHub) is one; tests/compare gives any other team's.
 */
export interface FactoryHub {
  readonly url: string;
  /** A new key; `human`: a person's device key, which /app takes. */
  readonly key: (opts: { readonly name: string; readonly role: "read" | "operate" | "admin"; readonly human?: boolean }) => Promise<string>;
  /** A join code for a machine called `machineId`: what `fleetd node join --token` takes. `mac`: one for the agents' Mac. */
  readonly enrol: (machineId: string, mac?: boolean) => Promise<string>;
}

/**
 * Starts the hub of the fleetd under test on `dir`/hub, listening on a free port of `host`, and waits until it
 * answers. `stop` stops it by the PID captured here.
 */
export async function startHub(dir: string, host = "127.0.0.1", reusePort?: number): Promise<FactoryHub & { readonly pid: number; readonly stop: () => Promise<void> }> {
  const hubHome = path.join(dir, "hub");
  // The hub's fleetd dir, beside its home: `hub key` and `pair` find the hub there.
  const hubUser = path.join(dir, "hub-user");
  const hubEnv = { ...labEnv(dir).env(hubUser), FLEETD_HOME: dir };
  fs.mkdirSync(hubUser, { recursive: true });
  fs.mkdirSync(path.join(dir, "keys"), { recursive: true });
  const port = reusePort ?? await freePort(host);
  const url = `http://${host}:${port}`;
  const cli = (...args: Array<string>) => execFileSync(...fleetdCommand(args), { env: hubEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const hub = start(dir, "hub", ["hub", "start", "--home", hubHome, "--listen", `${host}:${port}`], hubEnv);
  try {
    await until("hub /healthz", 60_000, async () => {
      const up = await fetch(`${url}/healthz`).then((r) => r.ok, () => false);
      return up ? true : (await sleep(250), undefined);
    });
  } catch (e) {
    await stop(hub);
    throw e;
  }
  return {
    url,
    pid: hub.child.pid!,
    key: async ({ name, role, human }) => {
      const out = path.join(dir, "keys", `${name}.key`);
      cli("hub", "key", "create", ...(human === true ? ["--human"] : []), "--name", name, "--role", role, "--machines", "*", "--out", out);
      return fs.readFileSync(out, "utf8").trim();
    },
    enrol: async (machineId, mac = false) => {
      const token = /FLEETD_JOIN_CODE=(\S+)/u.exec(cli("pair", "--worker", machineId, ...(mac ? ["--mac"] : [])))?.[1];
      check(token, "pair --worker printed an enrollment code");
      return token!;
    },
    stop: () => stop(hub),
  };
}

/**
 * Sets up the run under `dir` (which must be empty or missing), runs `body`, and stops everything it started however
 * `body` ends. `host` is the address the hub listens on (default 127.0.0.1; the phone lab gives the tailnet's).
 * `hub`: run on that hub instead of starting one, the node joining it as `machine` (default MACHINE).
 */
export async function withFactory(dir: string, body: (f: Factory) => Promise<void>, opts: {
  readonly host?: string;
  readonly hub?: FactoryHub;
  readonly machine?: string;
  readonly sampleMac?: boolean;
  readonly beforeHubRestart?: (dir: string, ref: Factory["ref"]) => void;
  readonly fresh?: (workspace: Pick<Factory, "dir" | "hubUrl" | "nodePid">) => Promise<void>;
} = {}) {
  fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
  const procs: Array<Proc> = [];
  /** Processes the node started (sessions, their tools), recorded before each stop so none outlives the run. */
  const sessions: Array<ProcInfo> = [];
  const live = (name: string) => procs.findLast((p) => p.name === name && alive(p));
  const { PATH, env } = labEnv(dir);
  const machine = opts.machine ?? MACHINE;

  // The machine user's HOME holds their checkout (the node's default command root) and their git identity.
  const machineHome = path.join(dir, "machine");
  const nodeHome = path.join(machineHome, ".fleetd/node");
  fs.mkdirSync(path.join(machineHome, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(machineHome, ".gitconfig"), "[user]\n\tname = lab agent\n\temail = agent@lab.invalid\n[init]\n\tdefaultBranch = main\n");
  const nodeEnv: Record<string, string> = { ...env(machineHome), ...sharedCaches() };
  if (opts.fresh) fs.writeFileSync(path.join(dir, "fresh"), "");
  else nodeEnv.ANTHROPIC_API_KEY = "lab-offline";

  const hubUser = path.join(dir, "hub-user");
  fs.mkdirSync(hubUser, { recursive: true });

  let client: Client | undefined;
  let person: Client | undefined;
  let mac: WebSocket | undefined;
  let own: Awaited<ReturnType<typeof startHub>> | undefined;
  try {
    if (opts.hub === undefined) own = await startHub(dir, opts.host);
    const hub = opts.hub ?? own!;
    const hubUrl = hub.url;
    const key = await hub.key({ name: "factory", role: "operate" });
    const keyFile = path.join(dir, "read.key");
    fs.writeFileSync(keyFile, `${await hub.key({ name: "factory-status", role: "read" })}\n`, { mode: 0o600 });
    const connect = async () => {
      client = new Client({ name: "fleetd-factory-lab", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${hubUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key}` } } }) as Transport);
    };
    await connect();
    const callTool = callToolWith(() => client!);
    const waitEvent = waitEventWith(callTool);
    const cursor = async () => (await callTool("fleetd_status")).body.cursor as number;
    ok(`hub up on ${hubUrl}`);

    const token = await hub.enrol(machine);
    procs.push(start(dir, `node-${machine}`, ["node", "join", "--hub", hubUrl, "--token", token, "--machine", machine, "--home", nodeHome], nodeEnv));

    /** Online, and once it has the project, with a live session link (the project's reads aren't stale). */
    let projectId: string | undefined;
    const nodePid = () => live(`node-${machine}`)?.child.pid;
    const waitLive = () =>
      until(`${machine} linked`, 120_000, async () => {
        const s = (await callTool("fleetd_status")).body;
        const linked = (s.machines as Array<Body>).some((m) => m.machineId === machine && (opts.fresh ? m.degradedCause === "claude_login" : m.status === "online"));
        if (linked && (projectId === undefined || (await callTool("project_get", { machineId: machine, projectId })).body.stale === false)) return true;
        await callTool("events_wait", { cursor: s.cursor, timeoutSec: 2 });
        return undefined;
      });
    await waitLive();
    if (opts.fresh) return await opts.fresh({ dir, hubUrl, nodePid });
    const project = createProject(dir);
    const added = await until("project_add", 60_000, async () => {
      const out = await callTool("project_add", { machineId: machine, path: project.root, title: "inventory", intro: false });
      return out.isError ? (await sleep(500), undefined) : out.body;
    });
    projectId = added.projectId as string;
    const ref = { machineId: machine, projectId };
    if (own && opts.beforeHubRestart) {
      await client!.close();
      await own.stop();
      opts.beforeHubRestart(dir, ref);
      own = await startHub(dir, opts.host, Number(new URL(hubUrl).port));
      await connect();
      await waitLive();
    }
    // Its writers run on medium, which a new project allows only once it picks it.
    await until("project_set medium", 60_000, async () => {
      const out = await callTool("project_set", { ...ref, profiles: ["medium"] });
      return out.isError ? (await sleep(500), undefined) : out.body;
    });
    ok(`project ${ref.projectId}: ${project.root}, origin ${execFileSync("git", ["remote", "get-url", "origin"], { cwd: project.root, encoding: "utf8" }).trim()}`);

    const nodeSock = path.join(nodeHome, "node.sock");
    const stopNode = async (signal: "SIGTERM" | "SIGKILL") => {
      const node = live(`node-${machine}`);
      if (node !== undefined) await stop(node, signal);
    };
    const recordSessions = () => {
      const pid = nodePid();
      if (pid !== undefined) sessions.push(...descendants(pid));
    };
    const task = async (taskId: string) => (await callTool("task_get", { taskId })).body.task as Body;
    const sessionsDir = path.join(machineHome, ".claude/projects");

    const factory: Factory = {
      dir,
      hubUrl,
      project,
      ref,
      callTool,
      person: async (name, args) => {
        if (!person) {
          const token = await hub.key({ name: "factory-person", role: "admin", human: true });
          person = new Client({ name: "fleetd-factory-person", version: "0" });
          await person.connect(new StreamableHTTPClientTransport(new URL(`${hubUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }) as Transport);
        }
        return callToolWith(() => person!)(name, args);
      },
      waitEvent,
      cursor,
      until,
      lead: async (name, args, text = name, trigger) => {
        const id = crypto.randomUUID();
        const result = path.join(dir, `${id}.out`);
        const from = await cursor();
        const script = path.join(dir, "lead-call.json");
        fs.writeFileSync(`${script}.tmp`, JSON.stringify({ root: fs.realpathSync(project.root), text, name, args, id }));
        fs.renameSync(`${script}.tmp`, script);
        if (trigger) trigger();
        else {
          const sent = await factory.person("chat_send", { projectRef: ref, text, clientRequestId: id });
          check(!sent.isError, `chat_send: ${JSON.stringify(sent.body)}`);
        }
        await waitEvent(`lead calls ${name}`, 60_000, { cursor: from, types: ["thread.completed"],
          match: event => fs.existsSync(result) && JSON.parse(fs.readFileSync(result, "utf8")).threadId === event.threadId });
        return JSON.parse(fs.readFileSync(result, "utf8")).answer as LeadOut;
      },
      leadAt: (root) => leadIn(root, { HOME: machineHome, PATH, FLEETD_NODE_SOCK: nodeSock }),
      workstream: async (title) => {
        const brief = { goal: title, why: "the factory lab", pointers: [], constraints: [], doneWhen: ["the harness closes it"] };
        const out = await factory.lead("brief", { text: title, brief }, title);
        check(out.code === 0 && typeof out.result?.workstreamId === "string", `brief with text: ${out.text}`);
        return out.result!.workstreamId as string;
      },
      spawnWriter: async (workstreamId, title, prompt) => {
        const out = await factory.lead("spawn_agent", { workstreamId, title, kind: "write", profile: "medium", prompt }, title);
        check(out.code === 0 && typeof out.result?.task?.taskId === "string", `spawn_agent ${title}: ${out.text}`);
        return out.result!.task as Body;
      },
      task,
      eventsSince: async (from, types) => {
        const all: Array<Body> = [];
        for (let c = from; ; ) {
          const page = (await callTool("events_wait", { cursor: c, timeoutSec: 0, ...(types === undefined ? {} : { types }) })).body;
          all.push(...(page.events as Array<Body>));
          if (page.more !== true) return all;
          c = page.cursor as number;
        }
      },
      running: async () => {
        const perProject = ((await callTool("fleetd_status")).body.slots?.perProject ?? []) as Array<Body>;
        return (perProject.find((p) => p.projectRef?.machineId === machine && p.projectRef?.projectId === projectId)?.running as number | undefined) ?? 0;
      },
      waitTask: async (taskId, states, ms = 120_000) => {
        let from = await cursor();
        return until(`${taskId} ${states.join(" or ")}`, ms, async () => {
          const t = await task(taskId);
          if (states.includes(t.state as string)) return t;
          check(!["done", "failed", "cancelled"].includes(t.state as string), `${taskId} ended ${t.state}, not ${states.join(" or ")}: ${JSON.stringify(t.result ?? t)}`);
          from = (await callTool("events_wait", { cursor: from, types: TASK_EVENTS, timeoutSec: 5 })).body.cursor as number;
          return undefined;
        });
      },
      killNode: async () => {
        recordSessions();
        await stopNode("SIGKILL");
      },
      stopNode: async () => {
        recordSessions();
        await stopNode("SIGTERM");
      },
      startNode: async () => {
        // A quick restart may relink before the hub ever saw it offline, so the node's own log says when it is back.
        const logPath = path.join(dir, "logs", `node-${machine}.log`);
        const offset = fs.statSync(logPath).size;
        procs.push(start(dir, `node-${machine}`, ["node", "run", "--home", nodeHome], nodeEnv));
        await until(`${machine} relinked`, 120_000, async () =>
          fs.readFileSync(logPath, "utf8").slice(offset).includes("linked to workspace") ? true : (await sleep(250), undefined),
        );
        await waitLive();
      },
      nodePid,
      status: (opts = {}) =>
        execFileSync(...fleetdCommand(["status", "--hub", hubUrl, "--key-file", keyFile, ...(opts.json === true ? ["--json"] : [])]), {
          env: { ...env(hubUser), FLEETD_HOME: path.join(dir, "status-home") },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }),
      metrics: (since = new Date(Date.now() - 7 * 86_400_000)) => callTool("metrics_get", { projectRef: ref, since: since.toISOString(), tz: "UTC" }),
      leadDigest: async () => {
        const from = await cursor();
        let started = await callTool("lead_start", { ...ref, fresh: true });
        if (started.isError && started.body.code === "not_found") started = await callTool("lead_start", ref);
        check(!started.isError, `lead_start: ${JSON.stringify(started.body)}`);
        const threadId = started.body.threadId as string;
        await waitEvent("the lead's first turn ends", 120_000, {
          cursor: from,
          types: ["thread.completed", "thread.failed", "thread.interrupted"],
          match: (e) => e.threadId === threadId,
        });
        const first = factory.messages(threadId)[0];
        check(first, `the lead's session ${threadId} was given a first message`);
        return first!;
      },
      messages: (threadId) => {
        if (!fs.existsSync(sessionsDir)) return [];
        return fs.readdirSync(sessionsDir).flatMap((d) => {
          const file = path.join(sessionsDir, d, `${threadId}.jsonl`);
          if (!fs.existsSync(file)) return [];
          return fs
            .readFileSync(file, "utf8")
            .split("\n")
            .filter((l) => l.startsWith("{"))
            .map((l) => JSON.parse(l) as Body)
            .filter((e) => e.type === "user")
            .map((e) => e.message.content as string);
        });
      },
      sessionSummary: (threadId) => {
        const db = new DatabaseSync(path.join(nodeHome, "sessions.sqlite"), { readOnly: true });
        try {
          const row = db.prepare("SELECT summary FROM sessions WHERE id = ?").get(threadId) as { summary: string } | undefined;
          return row === undefined ? undefined : (JSON.parse(row.summary) as Body);
        } finally {
          db.close();
        }
      },
      humanCheckout: () => {
        const before = treeBytes(project.human);
        return {
          unchanged: (why) => {
            const diff = stateDiff(before, treeBytes(project.human));
            check(diff.length === 0, `the person's checkout is byte for byte as they left it (${why}); differs: ${diff.slice(0, 20).join(", ")}`);
          },
        };
      },
    };
    if (opts.sampleMac && own) mac = await sampleMac(own);
    await body(factory);
  } finally {
    mac?.close();
    await person?.close().catch(() => undefined);
    await client?.close().catch(() => undefined);
    const nodePid = live(`node-${machine}`)?.child.pid;
    if (nodePid !== undefined) sessions.push(...descendants(nodePid));
    for (const p of procs.toReversed()) await stop(p);
    await own?.stop();
    // What the node started and left behind: its sessions' hosts, which outlive a stopped or killed node until the next
    // node re-adopts or stops them, and what they run.
    for (const p of sessions.filter(stillRuns)) {
      try {
        process.kill(p.pid, "SIGKILL");
        log(`killed leftover ${p.cmdline.slice(0, 3).join(" ")} pid=${p.pid}`);
      } catch {
        // Gone meanwhile.
      }
    }
  }
}
