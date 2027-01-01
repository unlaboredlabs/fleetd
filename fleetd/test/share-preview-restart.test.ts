// A shared preview outlives the agent that shared it, and says so plainly once its server is gone: an agent shares a
// port with the command that serves it, fleetd starts that command on the devbox as no agent's child, the agent's turn
// ends and the preview still opens; the server dies, `share_link_open` says the preview stopped instead of opening a
// dead page, and a person's Restart runs the command again; the order closes, and fleetd stops that server, and only it.
// The workspace is the hub's own code, the devbox the node's (node/share serve.ts, keep.ts, and the dial-back).
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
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
import { answers, recordOwned, serve } from "../src/node/share/serve.ts";
import { groupAlive, keptGroups, keptSources } from "../src/node/runner/kept.ts";
import { statOf } from "../src/node/runner/procs.ts";
import { CAP_PREVIEW_SERVE, CAP_SHARE_KEPT, keptFile, keptLinks, type KeptLink, readKept } from "../src/shared/share_kept.ts";
import type { SessionCall } from "../src/shared/sessions.ts";
import { tempHome } from "./helpers.ts";
import { refusal, testHub } from "./people-kit.ts";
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
  // The workspace's own box key, which a hub with a home keeps there.
  k.hub.area("box_key", () => crypto.getRandomValues(new Uint8Array(32)));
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

test("a server fleetd started stays kept while the workspace's lists overtake each other", async () => {
  const [first, second] = [4173, 4174].map((port) => {
    const child = Bun.spawn(["sleep", "60"], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    started.push(child.pid);
    return { pid: child.pid, link: { thread: THREAD, port, untilMs: t.clock.now() + 60_000 } };
  }) as [{ pid: number; link: KeptLink }, { pid: number; link: KeptLink }];
  const starts = ({ pid, link }: typeof first) => recordOwned(t.hosts, THREAD, link.port, link.untilMs, pid);
  await starts(first);
  const older = t.keeper.sync([]);
  const newer = t.keeper.sync([first.link, second.link]);
  // Recorded between the look into the sessions' folder and what is made of it.
  await Promise.all([older, newer, starts(second)]);
  for (const { pid, link } of [first, second]) {
    const kept = recorded(link.port)!;
    expect(kept).toMatchObject({ untilMs: link.untilMs, owned: true, group: { pid } });
    expect(groupAlive(kept.group!)).toBe(true);
  }
});

test("a list overtaken while it stops a server leaves the newer one's ports alone", async () => {
  const server = (script: string) => {
    const child = Bun.spawn(["sh", "-c", script], { detached: true, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    started.push(child.pid);
    return child;
  };
  const slow = server("trap '' TERM; echo up; while :; do sleep 0.05; done");
  await slow.stdout.getReader().read();
  const [other, again] = [server("exec sleep 60"), server("exec sleep 60")];
  const link = (port: number): KeptLink => ({ thread: THREAD, port, untilMs: t.clock.now() + 60_000 });
  const record = (port: number, pid: number) => recordOwned(t.hosts, THREAD, port, link(port).untilMs, pid);
  await record(4173, slow.pid);
  await record(4174, other.pid);
  const stopping = Promise.withResolvers<void>();
  const said = spyOn(console, "log").mockImplementation((line: string) => void (line.includes(`"pgid":${slow.pid}`) && stopping.resolve()));
  try {
    // The older list ends both links, and is still stopping the first server as that one is started again.
    const older = t.keeper.sync([]);
    await stopping.promise;
    await record(4173, again.pid);
    await t.keeper.sync([link(4173), link(4174)]);
    process.kill(-slow.pid, "SIGKILL");
    await older;
  } finally {
    said.mockRestore();
  }
  for (const [port, { pid }] of [[4173, again], [4174, other]] as const) {
    const kept = recorded(port)!;
    expect(kept).toMatchObject({ owned: true, group: { pid } });
    expect(groupAlive(kept.group!)).toBe(true);
  }
});

test("a shared preview opens after its agent's turn ends, says it stopped once its server dies, and Restart brings it back", async () => {
  const port = freePort();
  const shared = await agentShares(port, SHOP);
  // The time is the latest: the link ends with its order too (loops.ts), and the agent says so to whoever it tells.
  expect(shared.next).toContain(`until ${shared.link.expiresAt} at the latest: it ends sooner if your order closes`);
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

  // Restarting needs the operate role on its machine, and only then is Restart offered; opening it needs read.
  const reader = t.device([{ role: "read", machines: "*" }], undefined, "tablet");
  expect(await t.call<ShareLinkOpenOutput>(reader, "share_link_open", { name: shared.link.name })).toEqual({ stopped: true, restartable: false });
  const no = await refusal(t.call(reader, "share_link_open", { name: shared.link.name, restart: true }));
  expect([no.code, no.message]).toEqual(["forbidden", "This key has no operate grant on machine devbox."]);
  expect(await answers(port, 200)).toBe(false);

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
