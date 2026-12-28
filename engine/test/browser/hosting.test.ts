// An agent's session hosted on another machine, over the real link and two instances: the agent's machine `m1`
// linked to instance one, the runner `m2` (the hub's fake node) linked to instance two. The session is placed on m2,
// its start and later calls go there as `session_host` from whichever instance the lead call reached, and the relay
// joins the agent's side on one instance to the runner's side on the other.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { FakeNode, type Frame } from "fleetd/fakes/node";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { GONE_HEADER, goneProof, hashToken } from "fleetd/hub/machine_roles/relay_rules";
import { CAP_AGENTS_MAC, CAP_BROWSER, CAP_BROWSER_POLICY, CAP_SESSION_HOST, CAP_SESSION_SEAL } from "fleetd/shared/screens_wire";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { LEAD_CALLS } from "../../src/browser/area.ts";
import { endAwaySessions } from "../../src/browser/hosting.ts";
import { offersMac } from "../../src/machines/roles.ts";
import { hostedCaller, insertPlace, placeByRelay, setSession } from "../../src/browser/places.ts";
import type { Instance } from "../../src/instance.ts";
import { BASE_DOMAIN, instance, project, type TestDb, startPair, stopCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
let t: TestTeam;
let agentNode: FakeNode;
let runnerNode: FakeNode;
const CAPS = [CAP_SESSION_HOST, CAP_SESSION_SEAL, CAP_BROWSER, CAP_BROWSER_POLICY];
const caller: LeadCaller = { projectRef: { machineId: "m1", projectId: "p1" }, by: "lead:m1/p1", agent: { kind: "task", taskId: "T1" } };
const SESSION = `B${"9".repeat(32)}`;

const load = (ready: boolean) => ({
  cpus: 8,
  load1: 0,
  memTotalBytes: 32 * 2 ** 30,
  hosts: [
    { host: "browser", ready, detail: ready ? "chrome" : "no chrome here" },
    { host: "android", ready, detail: ready ? "ready" : "no emulator here" },
    { host: "linux_desktop", ready, detail: ready ? "ready" : "it has no Xvfb" },
  ],
});

async function online(machineId: string, n: number): Promise<FakeNode> {
  const node = new FakeNode(t.at(n).link, { machineId, enrollToken: await t.code(machineId), capabilities: CAPS });
  await until(async () => (await t.machine(machineId))?.status === "online" && (await t.link(machineId))?.runner, `${machineId} online`);
  return node;
}

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
  clock.at = NOW;
  t = await fresh(db, "h", [one.httpPort, two.httpPort], one);
  agentNode = await online("m1", 0);
  runnerNode = await online("m2", 1);
  // The agent's machine has no browser to give; the runner has one ready.
  agentNode.send({ t: "hb", at: new Date(NOW).toISOString(), load: load(false) });
  runnerNode.send({ t: "hb", at: new Date(NOW).toISOString(), load: load(true) });
  await until(async () => ((await t.link("m2"))?.load as { hosts?: unknown[] } | null)?.hosts && ((await t.link("m1"))?.load as { hosts?: unknown[] } | null)?.hosts, "hosts reported");
  expect([await t.holder("m1"), await t.holder("m2")]).toEqual(["one", "two"]);
  await project(db, t.id, "m1", "p1");
});
afterAll(async () => {
  agentNode.close();
  runnerNode.close();
  await t.stop();
  await stopCluster(db, one, two);
});

/** The `session_host` requests the runner answered: the fake node's `next` finds earlier frames too. */
const answered = new Set<unknown>();

/** The runner answers the next `session_host` it gets with `result`, and hands back what it got. */
async function answerNext(result: Record<string, unknown>): Promise<Frame> {
  const asked = await runnerNode.next((f) => f.t === "session_host" && !answered.has(f.id), 5000);
  answered.add(asked.id);
  runnerNode.send({ t: "session_host_result", id: asked.id, frame: { id: (asked.frame as { id: string }).id, result } });
  return asked;
}

const route = (on: Instance, call: Record<string, unknown>) => LEAD_CALLS.session_route(on.service, t.id, caller, { op: "session_route", ...call });

let relayToken = "";
let hostKey = "";

test("an agent's session that its own machine can't host starts on the runner, linked to the other instance", async () => {
  const start = { frame: { id: "c1", cwd: "/w", threadId: "th1", call: { op: "session_start", purpose: "Check the page" } }, host: "browser" };
  // First step: where it goes, and the key the agent's node seals the session's secrets to.
  expect(await route(one, start)).toEqual({ runner: "m2", here: false, sealTo: "Ym94" });
  // Second: sealed; the start goes to m2 from instance one, through the link's holder on two.
  const pending = route(one, { ...start, sealed: { runner: "m2", dataB64: "c2VhbGVk" } });
  const asked = await answerNext({ op: "session_start", sessionId: SESSION });
  expect(asked).toMatchObject({ sealed: "c2VhbGVk", frame: { id: "c1", cwd: "/w", call: { op: "session_start" } } });
  // The runner knows the session by its key alone, never the agent's thread.
  expect((asked.frame as Record<string, unknown>).threadId).toBeUndefined();
  hostKey = asked.hostKey as string;
  const done = (await pending) as { runner: string; here: boolean; answer: unknown; relay: string };
  expect(done).toMatchObject({ runner: "m2", here: false, answer: { id: "c1", result: { op: "session_start", sessionId: SESSION } } });
  relayToken = done.relay;
  expect(relayToken).toMatch(/^[0-9a-f]{64}$/);
  // The service keeps only the token's hash.
  const [place] = await db.admin<{ relay_hash: string; session_id: string }[]>`select relay_hash, session_id from session_places where team_id = ${t.id} and place_id = ${hostKey}`;
  expect(place).toEqual({ relay_hash: hashToken(relayToken), session_id: SESSION });
  // A runner's report for the session is the agent's, by its key.
  expect(await one.service.db.transaction(t.id, (tx) => hostedCaller(tx, "m2", hostKey))).toEqual({ agent: { kind: "task", taskId: "T1" }, projectRef: caller.projectRef, threadId: "th1" });
  expect(await one.service.db.transaction(t.id, (tx) => hostedCaller(tx, "m1", hostKey))).toBeUndefined();
});

test("a whole-Mac session from a machine of the team's goes only to the agents' Mac; with none, the refusal names the Mac that offers to be it", async () => {
  // A Mac whose node offers to be the agents' Mac, joined with an ordinary code: its screen is ready, the role isn't its.
  const macNode = new FakeNode(t.at(1).link, { machineId: "m3", enrollToken: await t.code("m3"), capabilities: [...CAPS, CAP_AGENTS_MAC] });
  try {
    await until(async () => (await t.machine("m3"))?.status === "online", "m3 online");
    macNode.send({ t: "hb", at: new Date(NOW).toISOString(), load: { ...load(false), hosts: [{ host: "mac", ready: true, detail: "ready" }] } });
    await until(async () => ((await t.link("m3"))?.load as { hosts?: unknown[] } | null)?.hosts, "m3's hosts reported");
    expect(await t.machine("m3")).not.toMatchObject({ agentsMac: true });
    const start = { frame: { id: "c20", cwd: "/w", threadId: "th20", call: { op: "session_start", purpose: "Try the app" } }, host: "mac" };
    const refusal = await route(one, start).catch((e: unknown) => e);
    expect(refusal).toMatchObject({ code: "machine_offline", message: expect.stringContaining("No agents' Mac is online"), fix: expect.stringContaining(offersMac("m3")) });
    // Its second step, naming that Mac, is refused the same.
    expect(await route(one, { ...start, sealed: { runner: "m3", dataB64: "c2VhbGVk" } }).catch((e: unknown) => e)).toMatchObject({ code: "machine_offline" });
    // The workspace's word makes it the agents' Mac: the session goes there.
    await db.admin`update machines set data = data || '{"agentsMac": true}'::jsonb where team_id = ${t.id} and machine_id = 'm3'`;
    expect(await route(one, start)).toMatchObject({ runner: "m3", here: false });
    // Another Mac screen without the role gets none while that one is away.
    await db.admin`update machines set data = data - 'agentsMac' where team_id = ${t.id} and machine_id = 'm3'`;
    await db.admin`update machines set data = data || '{"agentsMac": true}'::jsonb where team_id = ${t.id} and machine_id = 'm1'`;
    await expect(route(one, start)).rejects.toThrow("m1");
  } finally {
    await db.admin`update machines set data = data - 'agentsMac' where team_id = ${t.id} and machine_id in ('m1', 'm3')`;
    macNode.close();
    await db.admin`delete from machine_links where team_id = ${t.id} and machine_id = 'm3'`;
    await db.admin`delete from machines where team_id = ${t.id} and machine_id = 'm3'`;
  }
});

// A check on screens must not fall back to a desktop on another computer without its app.
test("a check on screens never gets a desktop on a computer without its app: it hears why its own has none", async () => {
  await db.admin`insert into tasks (team_id, n, machine_id, project_id, workstream_id, state, data)
    values (${t.id}, 71, 'm1', 'p1', 'W1', 'running', ${{ taskId: "T71", screens: { start: "pnpm start" } }}::jsonb),
           (${t.id}, 72, 'm1', 'p1', 'W1', 'running', ${{ taskId: "T72" }}::jsonb)`;
  const start = (taskId: string) =>
    LEAD_CALLS.session_route(one.service, t.id, { ...caller, agent: { kind: "task", taskId } }, {
      op: "session_route", host: "linux_desktop", frame: { id: "d1", cwd: "/w", threadId: `desk-${taskId}`, call: { op: "session_start", kind: "linux_desktop", purpose: "Try the steps" } },
    });
  await expect(start("T71")).rejects.toThrow("m1 can't host linux_desktop session: it has no Xvfb.");
  // Any other agent's still opens on the machine that has one.
  expect(await start("T72")).toMatchObject({ runner: "m2", here: false });
});

/** A runner reports the agent's browser, as the link maps its host key back to the origin thread. */
async function routed(machineId: string, digit: string) {
  const sessionId = `B${digit.repeat(32)}`;
  const threadId = `thread-${digit}`;
  const projectRef = { machineId, projectId: "p1" };
  await one.service.db.transaction(t.id, async (tx) => {
    const key = `H${digit}`;
    await insertPlace(tx, { key, origin: projectRef, originThread: threadId, hosted: true, runner: "m2", taskId: "T1", sessionId }, NOW);
    await setSession(tx, key, sessionId, hashToken(digit.repeat(64)));
  });
  const report = (state: string, credentialsFilled: number) => LEAD_CALLS.browser_session(two.service, t.id, { ...caller, projectRef, via: "m2" }, {
    op: "browser_session", sessionId, threadId, purpose: "Check the page", startedAt: new Date(NOW).toISOString(), state, credentialsFilled,
  });
  await report("live", 0);
  return { sessionId, threadId, report };
}

test.each(["sealed", "closed"])("a runner's browser report tells the agent on the other instance its policy is %s", async (state) => {
  const { sessionId, threadId, report } = await routed("m1", state === "sealed" ? "1" : "2");
  if (state === "sealed") await report("live", 1);
  else await report("recorded", 0);
  expect(await agentNode.next((f) => f.t === "browser_policy" && f.sessionId === sessionId)).toEqual({ binary: false, t: "browser_policy", threadId, sessionId, state });
  expect(runnerNode.frames.some((f) => f.t === "browser_policy" && f.sessionId === sessionId)).toBe(false);
});

test("reconnecting after a fill and an end restores just this agent machine's open browser policies", async () => {
  const first = await online("m3", 0);
  await project(db, t.id, "m3", "p1");
  const filled = await routed("m3", "3");
  const ended = await routed("m3", "4");
  first.close();
  await until(async () => !(await t.holder("m3")), "m3 offline");
  await filled.report("live", 1);
  await ended.report("recorded", 0);
  const back = new FakeNode(t.at(1).link, { machineId: "m3", key: first.key, capabilities: CAPS });
  try {
    expect(await back.tag("browser_policy")).toEqual({ binary: false, t: "browser_policy", active: [{ sessionId: filled.sessionId, sealed: true }] });
  } finally {
    back.close();
  }
});

test("a relay token no session holds is refused with the proof only its holder can make", async () => {
  const token = "a".repeat(64);
  const answer = await fetch(`http://127.0.0.1:${two.httpPort}/relay/${token}`, { headers: { Host: `${t.name}.${BASE_DOMAIN}`, Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13" } });
  expect(answer.status).toBe(410);
  expect(answer.headers.get(GONE_HEADER)).toBe(goneProof(hashToken(token)));
  const bad = await fetch(`http://127.0.0.1:${two.httpPort}/relay/nope`, { headers: { Host: `${t.name}.${BASE_DOMAIN}`, Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13" } });
  expect(bad.status).toBe(403);
});

test("own machines only excludes remote starts, ongoing calls and relays even when home cannot host", async () => {
  const { projectRef } = await project(db, t.id, "m1", "pinned");
  const lead: LeadCaller = { ...caller, projectRef, agent: { kind: "lead" }, via: "m2" };
  const relay = hashToken("d".repeat(64));
  await one.service.db.transaction(t.id, async (tx) => {
    await insertPlace(tx, { key: "Haway", origin: projectRef, originThread: "away", hosted: true, runner: "m2", taskId: undefined, sessionId: undefined }, NOW);
    await setSession(tx, "Haway", "Baway", relay);
    await tx`insert into project_settings (machine_id, project_id, own_machines_only) values ('m1', 'pinned', true)`;
  });
  const start = { op: "session_route", frame: { id: "pin", cwd: "/w", threadId: "lead", call: { op: "session_start", purpose: "Check" } }, host: "browser" };
  await expect(LEAD_CALLS.session_route(one.service, t.id, lead, start)).rejects.toThrow();
  await expect(LEAD_CALLS.session_route(two.service, t.id, lead, { ...start, sealed: { runner: "m2", dataB64: "c2VhbGVk" } })).rejects.toThrow(/can't take/);
  await expect(LEAD_CALLS.session_route(one.service, t.id, lead, { frame: { ...start.frame, threadId: "away", call: { op: "desktop" } } })).rejects.toThrow(/only run agents.*m1/);
  expect(await two.service.db.transaction(t.id, (tx) => placeByRelay(tx, relay))).toBeUndefined();
  await one.service.db.transaction(t.id, (tx) => endAwaySessions(tx, one.service, projectRef));
  expect(await answerNext({ op: "session_end" })).toMatchObject({ hostKey: "Haway", frame: { call: { op: "session_end" } } });
});

// An agent on a team machine cannot drive a browser opened on fleetd's computers because nothing joins its driver to it.
test("an agent on a machine of the team's never gets a browser on fleetd's computers, where it couldn't drive it", async () => {
  // fleetd's computers as the team's executor links them: a machine that hosts everything, as m2's rows say here.
  for (const table of ["machines", "machine_links"]) {
    await db.admin.unsafe(`insert into ${table} select (jsonb_populate_record(r, '{"machine_id": "${RUNNER_ID}"}')).* from ${table} r where team_id = $1 and machine_id = 'm2'`, [t.id]);
  }
  await db.admin`update machines set data = data || ${{ machineId: RUNNER_ID }}::jsonb where team_id = ${t.id} and machine_id = ${RUNNER_ID}`;
  runnerNode.send({ t: "hb", at: new Date(NOW).toISOString(), load: load(false) });
  await until(async () => ((await t.link("m2"))?.load as { hosts: { ready: boolean }[] }).hosts[0]!.ready === false, "m2 without a browser");
  const start = { frame: { id: "c9", cwd: "/w", threadId: "th9", call: { op: "session_start", purpose: "Check the page" } }, host: "browser" };
  await expect(route(one, start)).rejects.toThrow("m2 can't host a browser session: no chrome here.");
  await expect(route(one, { ...start, sealed: { runner: RUNNER_ID, dataB64: "c2VhbGVk" } })).rejects.toThrow("can't take this session any more");
});
