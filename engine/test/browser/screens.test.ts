// People's own screens over the real link and two instances: a person on instance one opens a screen on `m2`, the hub's
// fake node linked to instance two. The start goes to m2 sealed to its box key, its report comes in on two in the
// project's name, control goes to the person, and screen_end ends it; a full machine takes the next person in line, and
// the minute's job hands them the slot that frees. m2's node is an older one that still reports a switch per kind with
// the browser's off, which nothing reads any more.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { BrowserSession, ScreenWait } from "fleetd/contracts";
import { FakeNode, type Frame } from "fleetd/fakes/node";
import { isoMs } from "fleetd/hub/store/time";
import { NodeCommandError } from "fleetd/hub/link/commands";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { publicKeyOf } from "fleetd/shared/sealed_box_core";
import { CAP_BROWSER, CAP_SESSION_HOST, CAP_SESSION_SEAL } from "fleetd/shared/screens_wire";
import { LEAD_CALLS } from "../../src/browser/area.ts";
import { coldPlace, serveWaits, STALE_START_MS } from "../../src/browser/screens.ts";
import { seams } from "../../src/browser/seams.ts";
import { hostedCaller } from "../../src/browser/places.ts";
import type { Instance } from "../../src/instance.ts";
import { instance, key, limitBot, mcpClient, project, type TestDb, startPair, stopCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
let t: TestTeam;
let runner: FakeNode;
let person: Awaited<ReturnType<typeof mcpClient>>;
const secret = crypto.getRandomValues(new Uint8Array(32));
const answered = new Set<unknown>();
let sid = 0;

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
  clock.at = NOW;
  t = await fresh(db, "s", [one.httpPort, two.httpPort], one);
  runner = new FakeNode(t.at(1).link, { machineId: "m2", enrollToken: await t.code("m2"), capabilities: [CAP_SESSION_HOST, CAP_SESSION_SEAL, CAP_BROWSER] });
  await until(async () => (await t.machine("m2"))?.status === "online" && (await t.link("m2"))?.runner, "m2 online");
  runner.send({ t: "hb", at: isoMs(NOW), load: { cpus: 8, load1: 0, memTotalBytes: 32 * 2 ** 30, hosts: [{ host: "browser", ready: true, detail: "chrome", on: false }] } });
  await until(async () => ((await t.link("m2"))?.load as { hosts?: unknown[] } | null)?.hosts, "m2's hosts");
  // The fake node's hello names no real box key: m2's is one the test can open.
  const box = Buffer.from(publicKeyOf(secret)).toString("base64");
  await db.admin`update machines set data = jsonb_set(data, '{boxPubKey}', to_jsonb(${box}::text)) where team_id = ${t.id} and machine_id = 'm2'`;
  await project(db, t.id, "m2", "p1");
  const secretKey = await key(db, t.id, "desk", { role: "admin", human: true });
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, 'p_ann', 'Ann', 'owner', 0)`;
  await db.admin`update agent_keys set person_id = 'p_ann' where team_id = ${t.id} and name = 'desk'`;
  person = await mcpClient([one.httpPort], "s", secretKey);
});
afterAll(async () => {
  runner.close();
  await t.stop();
  await stopCluster(db, one, two);
});

/** The runner's next unanswered `session_host`. */
async function nextHost(): Promise<Frame> {
  const asked = await runner.next((f) => f.t === "session_host" && !answered.has(f.id), 8000);
  answered.add(asked.id);
  return asked;
}
const reply = (asked: Frame, result: Record<string, unknown>) =>
  runner.send({ t: "session_host_result", id: asked.id, frame: { id: (asked.frame as { id: string }).id, result } });

/** What m2's node reports of the screen it hosts under `hostKey`, as the leads area's dispatch answers it on two. */
async function report(hostKey: string, sessionId: string, control: "agent" | "human", machine = "m2") {
  const caller = await two.service.db.transaction(t.id, (tx) => hostedCaller(tx, machine, hostKey));
  if (!caller) throw new Error("no hosted caller");
  await LEAD_CALLS.browser_session(two.service, t.id, { ...caller, by: `lead:${machine}/p1`, via: machine }, {
    op: "browser_session",
    sessionId,
    threadId: caller.threadId,
    purpose: "Browser opened by Ann",
    state: "live",
    control,
    startedAt: isoMs(NOW),
  });
}

/** Plays m2's part in a person's screen starting: answers the start (after `meanwhile`), reports it live, and confirms the person's control. */
async function host(meanwhile?: () => Promise<void>): Promise<{ hostKey: string; sessionId: string; sealed: string }> {
  const start = await nextHost();
  await meanwhile?.();
  const sessionId = `B${(++sid).toString(16).padStart(32, "0")}`;
  reply(start, { op: "session_start", sessionId });
  const hostKey = start.hostKey as string;
  await report(hostKey, sessionId, "agent");
  const control = await runner.next((f) => f.t === "browser_control" && f.sessionId === sessionId, 8000);
  expect(control).toMatchObject({ control: "human", by: "human:desk" });
  await report(hostKey, sessionId, "human");
  return { hostKey, sessionId, sealed: start.sealed as string };
}

test("a full machine refuses, or takes the person in line, and the job gives them the slot that frees", async () => {
  await db.admin`insert into machine_roles (team_id, machine_id, agents, sessions, max_sessions) values (${t.id}, 'm2', 1, 1, 1)`;
  const opening = person.call<{ session: BrowserSession }>("screen_open", { projectRef: { machineId: "m2", projectId: "p1" }, machineId: "m2" });
  const first = await host();
  await opening;
  expect(await person.call("screen_open", { projectRef: { machineId: "m2", projectId: "p1" }, machineId: "m2" })).toMatchObject({ refused: { code: "failed", message: "m2 is full: 1 of 1 screens." } });
  // Whose bot's screen it is changes nothing for someone who may not see that bot: the computer is full for them too.
  await project(db, t.id, "m2", "p2");
  await limitBot(db, t.id, { machineId: "m2", projectId: "p1" }, ["p_other"]);
  expect(await person.call("screen_open", { projectRef: { machineId: "m2", projectId: "p2" }, machineId: "m2" })).toMatchObject({ refused: { code: "failed", message: "m2 is full: 1 of 1 screens." } });
  await limitBot(db, t.id, { machineId: "m2", projectId: "p1" });
  const waited = await person.call<{ waiting: ScreenWait }>("screen_open", { projectRef: { machineId: "m2", projectId: "p1" }, machineId: "m2", wait: true });
  expect(waited.waiting).toMatchObject({ machineId: "m2", ahead: 0, stage: "waiting" });
  const listed = await person.call<{ waits: ScreenWait[] }>("browser_sessions", { projectRef: { machineId: "m2", projectId: "p1" } });
  expect(listed.waits.map((w) => w.waitId)).toEqual([waited.waiting.waitId]);
  // They wait in line longer than a start may take (as if 11 minutes)...
  await db.admin`update screen_waits set since_ms = since_ms - ${STALE_START_MS + 60_000} where team_id = ${t.id} and wait_id = ${waited.waiting.waitId}`;
  // The first screen ends: its slot goes to the person in line at once, with no job run.
  const ending = person.call("screen_end", { sessionId: first.sessionId });
  reply(await nextHost(), { op: "session_end" });
  await ending;
  // ...and while its start runs, the jobs' pass leaves it starting: its start began just now, whatever its time in line.
  const second = await host(async () => {
    await serveWaits(one.service, t.id);
    const [w] = await db.admin<{ stage: string }[]>`select stage from screen_waits where team_id = ${t.id} and wait_id = ${waited.waiting.waitId}`;
    expect(w?.stage).toBe("starting");
  });
  await db.admin`update browser_sessions set state = 'recorded' where team_id = ${t.id} and session_id = ${first.sessionId}`;
  await until(async () => (await db.admin`select 1 from screen_waits where team_id = ${t.id}`).length === 0, "the wait gone, its screen the person's");
  const [s] = (await person.call<{ sessions: BrowserSession[] }>("browser_sessions", { projectRef: { machineId: "m2", projectId: "p1" }, sessionId: second.sessionId })).sessions;
  expect(s).toMatchObject({ state: "live", control: "human", openedBy: { personId: "p_ann" } });
});

// Any person's screen on fleetd's computers whose server goes away while starting retries on the next server, not only Android.
test.each(["browser", "linux_desktop"] as const)("a person's %s on fleetd's computers whose server goes while it starts opens on the next one, under the same key", async (kind) => {
  // fleetd's computers as the team's executor links them: a machine that hosts everything, as m2's rows say here.
  for (const table of ["machines", "machine_links"]) {
    await db.admin.unsafe(`insert into ${table} select (jsonb_populate_record(r, '{"machine_id": "${RUNNER_ID}"}')).* from ${table} r where team_id = $1 and machine_id = 'm2' on conflict do nothing`, [t.id]);
  }
  const hosts = ["browser", "desktop"].map((host) => ({ host, ready: true, detail: "here", on: true }));
  await db.admin`update machine_links set load = load || ${{ hosts }}::jsonb where team_id = ${t.id} and machine_id = ${RUNNER_ID}`;
  await db.admin`update machines set data = data || ${{ machineId: RUNNER_ID }}::jsonb where team_id = ${t.id} and machine_id = ${RUNNER_ID}`;
  const machines = seams(one.service).machines;
  const had = { ...machines };
  const retryMs = coldPlace.retryMs;
  coldPlace.retryMs = 0;
  const sessionId = `B${(++sid).toString(16).padStart(32, "0")}`;
  const asked: string[] = [];
  machines.request = async (_team, machine, frame) => {
    const { hostKey, frame: inner } = frame as unknown as { hostKey: string; frame: { id: string } };
    asked.push(hostKey);
    // The server that had it goes, the machine is linked nowhere for a moment, and the next one has it.
    if (asked.length < 3) throw new NodeCommandError(machine, asked.length === 1 ? "lost" : "offline", `the link to ${machine}'s node dropped`);
    await report(hostKey, sessionId, "agent", RUNNER_ID);
    return { frame: { id: inner.id, result: { op: "session_start", sessionId } } };
  };
  machines.send = async (_team, _machine, frame) => {
    if (frame.t === "browser_control") await report(asked[0]!, sessionId, "human", RUNNER_ID);
    return true;
  };
  try {
    const opened = await person.call<{ session: BrowserSession }>("screen_open", { projectRef: { machineId: "m2", projectId: "p1" }, machineId: RUNNER_ID, kind });
    expect(opened).toMatchObject({ session: { sessionId, state: "live" } });
    expect(asked).toEqual([asked[0]!, asked[0]!, asked[0]!]);
  } finally {
    Object.assign(machines, had);
    coldPlace.retryMs = retryMs;
  }
});
