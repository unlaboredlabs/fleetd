// A shared preview after its agent ends, on the cloud: an agent shares a port with the command that serves it, its
// machine's node starts that command as fleetd's own (`preview_serve`, fleetd's node/share/serve.ts; here a stand-in
// that does what it does), and the preview opens later; its server dies, and `share_link_open` says the preview
// stopped, not a dead page; a person's Restart starts the command again and the preview opens; the order closes, or the
// agent is stopped, and its links end.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import net from "node:net";
import { FakeNode, type Frame } from "fleetd/fakes/node";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { ShareLinkOpenOutput } from "fleetd/contracts";
import type { Instance } from "../../src/instance.ts";
import { LEAD_CALLS } from "../../src/share_links/area.ts";
import { openLink } from "../../src/share_links/tools.ts";
import { database, event, freePort, instance, project, type TestDb, stopCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { testEnv } from "../env.ts";

const PERSON = "P-ada";
const device = (role: string) => ({ keyId: "K", kind: "human", name: "Ada's Mac", prefix: "", grants: [{ role, machines: "*" }], createdAt: "", person: { personId: PERSON, name: "Ada" } }) as never;
const person = device("operate");

/** The shop's server: a page naming its own pid, on `$PORT`. */
const SHOP = `exec ${process.execPath} --no-env-file -e 'Bun.serve({ port: Number(process.env.PORT), hostname: "127.0.0.1", fetch: () => new Response("shop " + process.pid) })'`;

let db: TestDb;
let one: Instance;
let t: TestTeam;
let node: FakeNode;
let workstreamId = "";
/** What the stand-in node started: only these are stopped. */
const started: ChildProcess[] = [];
/** Each `preview_serve` the node got. */
const asked: Record<string, unknown>[] = [];

const answers = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = net.connect({ port, host: "127.0.0.1" });
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
  });

/** The node's side of `preview_serve`: the port checked, and the command started in a group of its own when asked. */
async function serve(call: Record<string, unknown>): Promise<Record<string, unknown>> {
  const port = call.port as number;
  if (await answers(port)) return { kind: "preview_serve", answering: true };
  if (!call.start) return { kind: "preview_serve", answering: false };
  const child = spawn("/bin/bash", ["-lc", call.command as string], { env: { ...testEnv(), PORT: String(port) }, stdio: "ignore", detached: true });
  started.push(child);
  for (let i = 0; i < 250 && !(await answers(port)); i++) await Bun.sleep(20);
  return { kind: "preview_serve", answering: await answers(port), started: true, cwd: "/work/p1" };
}

function answerCalls(): void {
  node.ws.addEventListener("message", (e) => {
    if (typeof e.data !== "string") return;
    const frame = JSON.parse(e.data) as Frame;
    if (frame.t !== "session_call") return;
    const call = frame.call as Record<string, unknown>;
    if (call.op !== "preview_serve") return;
    asked.push(call);
    void serve(call).then((ok) => node.send({ t: "session_reply", id: frame.id, result: { ok } }));
  });
}

const caller = (taskId: string, threadId: string): LeadCaller => ({ projectRef: { machineId: "m1", projectId: "p1" }, by: "lead:m1/p1", agent: { kind: "task", taskId }, threadId, via: "m1" });

async function share(port: number, thread: string, command?: string) {
  return (await LEAD_CALLS.share_port(one.service, t.id, caller("T1", thread), { op: "share_port", port, ...(command ? { command } : {}) })) as { link: { name: string }; next: string };
}

const open = (name: string, restart = false): Promise<ShareLinkOpenOutput> => openLink(one.service, t.id, person, { name, ...(restart ? { restart: true } : {}) });

const revoked = async (name: string) => (await db.admin<{ revoked_ms: string | null }[]>`select revoked_ms from share_links where team_id = ${t.id} and name = ${name}`)[0]?.revoked_ms != null;

async function task(n: number, thread: string): Promise<void> {
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${t.id}, true)`;
    await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) values (${n}, 'm1', 'p1', ${workstreamId}, 'running', ${thread}, '{}')`;
  });
}

beforeAll(async () => {
  db = await database();
  one = await instance(db, "one", { clock, config: { previewDomain: "preview.test" } });
  clock.at = NOW;
  t = await fresh(db, "restart", [one.httpPort], one);
  node = new FakeNode(t.at(0).link, { machineId: "m1", enrollToken: await t.code("m1"), capabilities: ["share_kept", "preview_serve"] });
  answerCalls();
  await until(async () => (await t.machine("m1"))?.status === "online", "m1 online");
  workstreamId = (await project(db, t.id, "m1", "p1")).workstreamId;
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, ${PERSON}, 'Ada', 'admin', 0)`;
  await task(1, "th1");
  await task(2, "th2");
});
afterAll(async () => {
  for (const c of started) {
    try {
      process.kill(-c.pid!, "SIGKILL");
    } catch {}
  }
  node.close();
  await t.stop();
  await stopCluster(db, one);
});

test("a shared preview opens after its agent ends, says it stopped once its server dies, and Restart brings it back", async () => {
  const port = await freePort();
  const shared = await share(port, "th1", SHOP);
  // The time is the latest: the link ends with its order too (./serve.ts endEnded).
  expect(shared.next).toContain("at the latest: it ends sooner if your order closes");
  expect(shared.next).toContain("fleetd started your command and keeps it running past your turn");
  expect(asked.at(-1)).toMatchObject({ op: "preview_serve", thread: "th1", port, start: true, command: SHOP });
  const [row] = await db.admin<{ command: string; cwd: string }[]>`select command, cwd from share_links where team_id = ${t.id} and name = ${shared.link.name}`;
  expect(row).toEqual({ command: SHOP, cwd: "/work/p1" });
  const first = started.at(-1)!;

  // Later, the person's card opens it.
  clock.at += 25 * 60_000;
  expect((await open(shared.link.name)).url).toContain("/.fleetd/preview?code=");

  // Its server dies: stopped, and Restart can start it.
  process.kill(-first.pid!, "SIGKILL");
  await until(async () => !(await answers(port)), "the server gone");
  expect(await open(shared.link.name)).toEqual({ stopped: true, restartable: true });
  expect(asked.at(-1)).toMatchObject({ start: false });

  // A device that only reads sees it stopped, with no Restart offered; asking for one is refused, and nothing is asked of the machine.
  expect(await openLink(one.service, t.id, device("read"), { name: shared.link.name })).toEqual({ stopped: true, restartable: false });
  const before = asked.length;
  await expect(openLink(one.service, t.id, device("read"), { name: shared.link.name, restart: true })).rejects.toThrow("This key has no operate grant on machine m1.");
  expect(asked).toHaveLength(before);

  // Restart: the command runs again, in the folder its machine named, and the preview opens.
  const restarted = await open(shared.link.name, true);
  expect(restarted.url).toContain("/.fleetd/preview?code=");
  expect(asked.at(-1)).toMatchObject({ start: true, command: SHOP, cwd: "/work/p1" });
  expect(started.at(-1)).not.toBe(first);
  expect(await answers(port)).toBe(true);
}, 30_000);

test("a stopped agent's links end, and its order's close ends the rest", async () => {
  const minePort = await freePort();
  let theirsPort = await freePort();
  while (theirsPort === minePort) theirsPort = await freePort();
  const mine = await share(minePort, "th2");
  const theirs = await share(theirsPort, "th1");
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${t.id}, true)`;
    await tx`update tasks set state = 'cancelled' where n = 2`;
  });
  await event(db, t.id, "task.cancelled", { taskId: "T2", workstreamId });
  await until(() => revoked(mine.link.name), "the stopped agent's link ended");
  expect(await revoked(theirs.link.name)).toBe(false);

  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${t.id}, true)`;
    await tx`update workstreams set state = 'done' where 'W' || n = ${workstreamId}`;
  });
  await event(db, t.id, "workstream.done", { workstreamId });
  await until(() => revoked(theirs.link.name), "the closed order's link ended");
  const lines = await db.admin<{ summary: string }[]>`select summary from audit_log where team_id = ${t.id} and kind = 'share_link.revoke' order by summary`;
  expect(lines.map((l) => l.summary)).toContain(`Stopped the share link of port ${(await db.admin<{ port: string }[]>`select port from share_links where name = ${mine.link.name}`)[0]!.port}: its agent was stopped`);
  expect(lines.some((l) => l.summary.endsWith("its order closed"))).toBe(true);
  // Its node was told what it keeps now: none of these.
  await until(() => node.frames.some((f) => f.t === "share_kept" && (f.links as unknown[]).length === 0), "share_kept with nothing kept");
}, 30_000);
