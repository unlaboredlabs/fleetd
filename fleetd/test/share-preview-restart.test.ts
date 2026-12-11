// A shared preview outlives the agent that shared it, and says so plainly once its server is gone: an agent shares a
// port with the command that serves it, fleetd starts that command on the devbox as no agent's child, the agent's turn
// ends and the preview still opens; the server dies, `share_link_open` says the preview stopped instead of opening a
// dead page, and a person's Restart runs the command again; the order closes, and fleetd stops that server, and only it.
// The workspace is the hub's own code, the devbox the node's (node/share serve.ts, keep.ts, and the dial-back).
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Server } from "bun";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ShareLink, ShareLinkOpenOutput, SharePortOutput } from "../src/shared/contracts.ts";
import { executors } from "../src/hub/executor/index.ts";
import { serve as serveHttp, stop } from "../src/hub/http/index.ts";
import type { SocketData } from "../src/hub/http/route.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import { people } from "../src/hub/people/store.ts";
import { start } from "../src/hub/share_links/loops.ts";
import { events } from "../src/hub/store/events.ts";
import { dial } from "../src/node/share/index.ts";
import { Keeper } from "../src/node/share/keep.ts";
import { answers, serve } from "../src/node/share/serve.ts";
import { groupAlive, keptGroups, keptSources } from "../src/node/runner/kept.ts";
import { statOf } from "../src/node/runner/procs.ts";
import { CAP_PREVIEW_SERVE, CAP_SHARE_KEPT, keptFile, keptLinks, keptText, readKept } from "../src/shared/share_kept.ts";
import type { SessionCall } from "../src/shared/sessions.ts";
import { tempHome } from "./helpers.ts";
import { testHub } from "./people-kit.ts";
import { addMachine, agent, FakeLink } from "./screens_helpers.ts";

const THREAD = "th7";

/** A free port on loopback. */
function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = s.port!;
  s.stop(true);
  return port;
}

/** The shop's server: a page naming its own pid, on `$PORT`. */
const SHOP = `exec ${process.execPath} -e 'Bun.serve({ port: Number(process.env.PORT), hostname: "127.0.0.1", fetch: () => new Response("shop " + process.pid) })'`;

let t: ReturnType<typeof rig>;
let http: Server<SocketData>;
const started: number[] = [];
beforeEach(() => {
  t = rig();
  http = serveHttp(t.hub, t.tools, 0);
  t.hub.db.conn.query("INSERT INTO share_link_settings (key, value) VALUES ('preview_url', ?)").run(`http://localhost:${http.port}`);
});
afterEach(async () => {
  // Only the groups this test's fleetd started.
  for (const pgid of started.splice(0)) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {}
  }
  await stop(http);
  t.hub.shutdown.abort();
  t.home.done();
});

function rig() {
  const k = testHub();
  const home = tempHome();
  const hosts = join(home.dir, "hosts");
  const cwd = join(home.dir, "worktree");
  mkdirSync(hosts);
  mkdirSync(cwd);
  const fake = k.hub.area("link", () => new FakeLink() as never) as unknown as FakeLink;
  addMachine(k.hub, "devbox");
  fake.link("devbox", [CAP_SHARE_KEPT, CAP_PREVIEW_SERVE]);
  k.hub.db.conn.query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) VALUES (7, 'devbox', 'p1', 'W1', 'running', ?, '{}')").run(THREAD);
  start(k.hub);
  // The devbox's node: its keeper takes `share_kept`, its share dials back, and its sessions answer `preview_serve` as
  // node/sessions does (the session's worktree when the agent named no folder), without a systemd scope here.
  const keeper = new Keeper(hosts, { now: () => k.clock.now(), boxed: () => false });
  const synced: Promise<void>[] = [];
  fake.onSend = (_machine, f) => {
    if (f.t === "preview_dial") void dial(`http://127.0.0.1:${http.port}`, String(f.token), Number(f.port), f.thread as string | undefined);
    if (f.t === "share_kept") synced.push(keeper.sync(keptLinks(f.links)));
  };
  executors(k.hub).call = async (_machine: string, _operation: string, call: SessionCall) => {
    if (call.op !== "preview_serve") throw new Error(`no ${call.op} here`);
    const out = await serve(hosts, { ...call, thread: call.thread!, cwd: call.cwd ?? cwd }, 10_000, false);
    return { kind: "preview_serve", ...out, cwd: call.cwd ?? cwd };
  };
  const ownerId = people(k.hub).list(false)[0]!.personId;
  const owner = k.device(undefined, ownerId, "desk");
  return { ...k, fake, home, hosts, cwd, keeper, synced, owner };
}

async function agentShares(port: number, command?: string): Promise<SharePortOutput & { next: string }> {
  const handler = leadCalls(t.hub).handler("share_port")!;
  return (await handler(agent("devbox", "p1", "T7"), { op: "share_port", port, label: "The shop", ...(command ? { command } : {}) })) as SharePortOutput & { next: string };
}

/** What the person's tap on the card gets. */
const open = (l: ShareLink, restart = false) => t.call<ShareLinkOpenOutput>(t.owner, "share_link_open", { name: l.name, ...(restart ? { restart: true } : {}) });

/** The page the person's browser gets through the link, signed in by the url `share_link_open` gave. */
async function visit(l: ShareLink, url: string): Promise<string> {
  const host = new URL(l.url).host;
  const entered = await fetch(`http://127.0.0.1:${http.port}${new URL(url).pathname}${new URL(url).search}`, { headers: { host }, redirect: "manual" });
  expect(entered.status).toBe(302);
  const cookie = entered.headers.get("set-cookie")!.split(";")[0]!;
  return (await fetch(`http://127.0.0.1:${http.port}/`, { headers: { host, cookie } })).text();
}

/** The group fleetd started for `port`, as the session's kept file records it. */
function recorded(port: number) {
  const p = readKept(readFileSync(keptFile(join(t.hosts, THREAD)), "utf8")).find((k) => k.port === port);
  if (p?.group) started.push(p.group.pgid);
  return p;
}

test("a shared preview opens after its agent's turn ends, says it stopped once its server dies, and Restart brings it back", async () => {
  const port = freePort();
  const shared = await agentShares(port, SHOP);
  expect(shared.next).toContain("fleetd started your command and keeps it running past your turn");
  const first = recorded(port)!;
  expect(first.owned).toBe(true);
  // fleetd's own: a group of its own, no agent's child, which every sweep of a session's processes spares.
  expect(first.group!.pgid).toBe(first.group!.pid);
  expect(statOf(first.group!.pid)?.pgid).not.toBe(statOf(process.pid)?.pgid);
  expect(keptGroups(keptSources(t.hosts), t.clock.now()).has(first.group!.pgid)).toBe(true);

  // The agent's turn ends, and later the person opens the card: the preview opens.
  events(t.hub).append({ at: new Date(t.clock.now()).toISOString(), type: "task.completed", machineId: "devbox", projectId: "p1", threadId: THREAD, summary: "T7 done", data: { taskId: "T7", workstreamId: "W1" } });
  t.clock.advance(25 * 60_000);
  await t.keeper.tick();
  expect(groupAlive(first.group!)).toBe(true);
  const opened = await open(shared.link);
  expect(opened.stopped).toBeUndefined();
  expect(await visit(shared.link, opened.url!)).toBe(`shop ${first.group!.pid}`);

  // Its server dies: the card says the preview stopped, and that Restart can start it, instead of opening a dead page.
  process.kill(-first.group!.pgid, "SIGKILL");
  for (let i = 0; i < 100 && (await answers(port, 200)); i++) await Bun.sleep(20);
  expect(await open(shared.link)).toEqual({ stopped: true, restartable: true });

  // Restart runs the shared command again, and the preview opens once its port answers.
  const restarted = await open(shared.link, true);
  expect(restarted.stopped).toBeUndefined();
  const second = recorded(port)!;
  expect(second.group!.pid).not.toBe(first.group!.pid);
  expect(await visit(shared.link, restarted.url!)).toBe(`shop ${second.group!.pid}`);

  // The order closes: the link ends, and fleetd stops the server it started, and only it.
  const bystander = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("another agent's") });
  events(t.hub).append({ at: new Date(t.clock.now()).toISOString(), type: "workstream.done", machineId: "devbox", projectId: "p1", summary: "W1 is done", data: { workstreamId: "W1" } });
  await Promise.all(t.synced);
  for (let i = 0; i < 200 && groupAlive(second.group!); i++) await Bun.sleep(20);
  expect(groupAlive(second.group!)).toBe(false);
  expect(await answers(bystander.port!)).toBe(true);
  bystander.stop(true);
  await expect(open(shared.link)).rejects.toThrow();
}, 30_000);

test("a preview shared without its command says it stopped, and to ask the agent", async () => {
  const port = freePort();
  const server = Bun.serve({ port, hostname: "127.0.0.1", fetch: () => new Response("dev") });
  const shared = await agentShares(port);
  expect(shared.next).toContain("Without a command, nobody can restart the server once it stops");
  expect((await open(shared.link)).url).toBeDefined();
  server.stop(true);
  expect(await open(shared.link)).toEqual({ stopped: true, restartable: false });
  // A Restart without a command starts nothing.
  expect(await open(shared.link, true)).toEqual({ stopped: true, restartable: false });
});

test("a link whose agent is stopped ends with it", async () => {
  const port = freePort();
  const shared = await agentShares(port, SHOP);
  const g = recorded(port)!.group!;
  events(t.hub).append({ at: new Date(t.clock.now()).toISOString(), type: "task.cancelled", machineId: "devbox", projectId: "p1", threadId: THREAD, summary: "T7 cancelled", data: { taskId: "T7", workstreamId: "W1" } });
  await Promise.all(t.synced);
  for (let i = 0; i < 200 && groupAlive(g); i++) await Bun.sleep(20);
  expect(groupAlive(g)).toBe(false);
  await expect(open(shared.link)).rejects.toThrow();
}, 30_000);

test("a node from before preview_serve opens the link as before", async () => {
  t.fake.link("devbox", [CAP_SHARE_KEPT]);
  const shared = await agentShares(freePort(), SHOP);
  expect(shared.next).toContain("didn't say whether the port answers");
  expect((await open(shared.link)).url).toBeDefined();
});

test("the kept file keeps fleetd's own group as its own", () => {
  const text = keptText([{ port: 4173, untilMs: 1, group: { pid: 10, pgid: 10 }, owned: true }, { port: 4174, untilMs: 1, owned: true }]);
  expect(readKept(text)).toEqual([{ port: 4173, untilMs: 1, group: { pid: 10, pgid: 10 }, owned: true }, { port: 4174, untilMs: 1 }]);
});
