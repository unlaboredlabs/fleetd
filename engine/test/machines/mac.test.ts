// The agents' Mac across two instances: a setup code made on one is traded at POST /pair/mac on the other once,
// refused the second time and after it expires (the clock is the test's); wrong codes are counted the same on every
// instance; and an agent's mac call, sent through the instance that doesn't hold the Mac's link, reaches the Mac once
// and brings its answer back. A node's own `mac` call, which a real node never sends on, is refused through either
// instance as the hub refuses it, and reaches no Mac.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { FakeNode } from "fleetd/fakes/node";
import type { MacCodeCreateOutput, MacCodeStatusOutput } from "fleetd/contracts";
import type { Instance } from "../../src/instance.ts";
import { leadCalls as hubLeadCalls } from "../../node_modules/fleetd/fleetd/src/hub/lead_calls/index.ts";
import { registerLeadCalls as hubMacCalls } from "../../node_modules/fleetd/fleetd/src/hub/mac_tool/index.ts";
import { kit as hubKit, project as hubProject } from "../../node_modules/fleetd/fleetd/test/work-kit.ts";
import { BASE_DOMAIN, CALLER_HEADER, instance, key, mcpClient, type TestDb, startPair, stopTeamsCluster } from "../harness.ts";
import { MAX_CODE_FAILURES } from "../../src/machines/mac.ts";
import { TEAM_MAX_FAILURES } from "../../src/pair/limiter.ts";
import { clock, fresh, NOW, type TestTeam, until, resetBeat } from "../link/fixtures.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
});
beforeEach(() => resetBeat(one, two));
afterAll(async () => {
  // The shared clock goes back before anything stops, so no file after this one starts ahead of it.
  clock.at = NOW;
  await stopTeamsCluster(teams, db, one, two);
});

type Refused = { refused: { code: string; message: string; fix?: string } };
type Paired = { hubUrl: string; hubName: string; machineId: string; token: string; expiresAt: string; version: string; existing: boolean };

async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  const admin = async (n: number) => mcpClient([[one, two][n]!.httpPort], name, await key(db, t.id, "k", { role: "admin", human: true }));
  /** POST /pair/mac on instance `n`, from `from`. */
  const pair = async (n: number, body: unknown, from = "203.0.113.7") => {
    const answer = await fetch(`http://127.0.0.1:${[one, two][n]!.httpPort}/pair/mac`, {
      method: "POST",
      headers: { Host: `${name}.${BASE_DOMAIN}`, "content-type": "application/json", [CALLER_HEADER]: from },
      body: JSON.stringify(body),
    });
    return { status: answer.status, body: (await answer.json()) as Paired & { code?: string; message?: string; fix?: string } };
  };
  return { t, admin, pair };
}

const NEW_CODE = "On your main machine, open Add machine › A Mac for agents for a new code, then type it here.";

test("a Mac's code made on one instance pairs once on the other, and the token it gets joins the Mac", async () => {
  const { t, admin, pair } = await a("pairs");
  const app = await admin(0);
  const made = await app.call<MacCodeCreateOutput>("mac_code_create");
  expect(made).toEqual({
    code: made.code,
    expiresAt: "2031-05-06T07:18:09.000Z",
    hubUrl: "https://pairs.fleetd.test",
    machineId: "mac",
    next: "In the fleetd app on the Mac, choose Set up this Mac for agents and type the code. It works once, for 10 minutes; should the app not find the workspace, give it https://pairs.fleetd.test.",
  });
  expect(made.code).toMatch(/^[0-9]{6}$/);
  expect(await app.call<MacCodeStatusOutput>("mac_code_status", { code: made.code })).toEqual({ state: "open" });

  const typed = `${made.code.slice(0, 3)} ${made.code.slice(3)}`;
  const first = await pair(1, { code: typed });
  expect(first).toEqual({
    status: 200,
    body: { hubUrl: "https://pairs.fleetd.test", hubName: "fleetd-pairs.fleetd.test", machineId: "mac", token: first.body.token, expiresAt: "2031-05-06T07:23:09.000Z", version: "0.0.0-edge.0", existing: false },
  });
  expect(first.body.token).toMatch(/^fle_/);
  expect(await pair(0, { code: made.code })).toEqual({ status: 401, body: { code: "pair_code_invalid", message: "that code isn't open in this workspace", fix: NEW_CODE } as never });
  expect(await (await admin(1)).call<MacCodeStatusOutput>("mac_code_status", { code: made.code })).toEqual({ state: "used" });

  // The token joins the Mac as the agents' Mac.
  const mac = new FakeNode(t.at(0).link, { machineId: "mac", enrollToken: first.body.token, capabilities: ["agents_mac", "mac_tool"], fingerprint: "the-mac" });
  await mac.tag("welcome");
  await until(async () => (await t.machine("mac"))?.status === "online");
  expect(await t.machine("mac")).toMatchObject({ agentsMac: true });

  // Its next code is for it again; another computer typing it is told so, and the code stays open.
  const again = await app.call<MacCodeCreateOutput>("mac_code_create");
  expect(again.machineId).toBe("mac");
  expect(await pair(1, { code: again.code, fingerprint: "another-mac" })).toMatchObject({ status: 409, body: { code: "mac_other_computer" } });
  expect(await pair(0, { code: again.code, fingerprint: "the-mac" })).toMatchObject({ status: 200, body: { machineId: "mac", existing: true } });
  mac.close();
});

test("wrong codes count on every instance: five a minute from one address, and 200 from everyone close the open code; each counts in the team's hour", async () => {
  const { t, admin, pair } = await a("wrong");
  const app = await admin(0);
  const made = await app.call<MacCodeCreateOutput>("mac_code_create");
  const wrong = made.code === "000000" ? "000001" : "000000";
  for (let i = 0; i < 5; i++) expect((await pair(i % 2, { code: wrong })).status).toBe(401);
  expect(await pair(1, { code: made.code })).toEqual({ status: 429, body: { code: "pair_rate_limited", message: "too many wrong setup codes", fix: "Wait a minute, then type the code again." } as never });
  // Ten from several addresses, below the code's own limit, leave it open.
  for (let i = 0; i < 5; i++) expect((await pair(i % 2, { code: wrong }, `198.51.100.${i}`)).status).toBe(401);
  expect(await app.call<MacCodeStatusOutput>("mac_code_status", { code: made.code })).toEqual({ state: "open" });
  // Each counted in the team's hour of wrong pairing codes, on whichever instance it reached.
  const counted = () => db.admin<{ count: number }[]>`select count from pair_wrong_codes where team_id = ${t.id}`.then((rows) => rows.map((r) => r.count));
  expect(await counted()).toEqual([10]);
  // The 200th wrong code closes it, and its status says so.
  await db.admin`update pair_codes set failures = ${MAX_CODE_FAILURES - 1} where team_id = ${t.id} and machine_id is not null`;
  expect((await pair(0, { code: wrong }, "192.0.2.9")).status).toBe(401);
  expect(await app.call<MacCodeStatusOutput>("mac_code_status", { code: made.code })).toEqual({ state: "closed" });
  expect(await counted()).toEqual([11]);
  expect((await pair(0, { code: made.code }, "192.0.2.1")).body.code).toBe("pair_code_invalid");
  expect((await pair(0, { nope: 1 }, "192.0.2.2")).body).toMatchObject({ code: "invalid", message: 'expected {"code": "123456"}: missing field `code`' });
  // Past the team's limit for the hour a wrong one is told so, and the owners' log has the one event.
  await db.admin`update pair_wrong_codes set count = ${TEAM_MAX_FAILURES - 1} where team_id = ${t.id}`;
  expect((await pair(1, { code: wrong }, "192.0.2.10")).status).toBe(401);
  expect(await pair(0, { code: wrong }, "192.0.2.11")).toEqual({
    status: 429,
    body: { code: "pair_rate_limited", message: "too many wrong pairing codes reached this workspace in the last hour", fix: "Wait a while, then type the code again: a right code still pairs." } as never,
  });
  expect((await db.admin<{ n: number }[]>`select count(*)::int as n from events where team_id = ${t.id} and type = 'pair.wrong_codes'`)[0]?.n).toBe(1);
});

test("a team's Mac code pairs nowhere else, and its tools are an admin's own device's", async () => {
  const mine = await a("macs");
  const theirs = await a("others");
  const made = await (await mine.admin(0)).call<MacCodeCreateOutput>("mac_code_create");
  expect((await theirs.pair(1, { code: made.code })).status).toBe(401);
  expect(await (await theirs.admin(0)).call<MacCodeStatusOutput>("mac_code_status", { code: made.code })).toEqual({});
  expect((await mine.pair(0, { code: made.code })).status).toBe(200);
  const agent = await mcpClient([one.httpPort], "macs", await key(db, mine.t.id, "agent", { role: "admin" }));
  expect((await agent.call<Refused>("mac_code_create")).refused).toEqual({
    code: "forbidden",
    message: "Setting up the agents' Mac is for the workspace's owners and admins, from their own device.",
    fix: "Ask an owner or admin of the workspace to open Add machine › A Mac for agents.",
  });
});

/** What the hub, with the Mac's lead calls registered, answers `frame` from `machineId` whose project is at `/work/site`. */
async function hubAnswers(machineId: string, frame: Record<string, unknown>) {
  const k = hubKit();
  hubMacCalls(k.hub);
  hubProject(k.hub, { machineId, projectId: "site" }, { workspaceRoot: "/work/site" });
  return await hubLeadCalls(k.hub).answer(machineId, frame as never);
}

test("a node's own mac call is refused through either instance as the hub refuses it, and reaches no Mac, in no team", async () => {
  const { t } = await a("macop");
  const { t: rival } = await a("macop-rival");
  const mac = new FakeNode(t.at(0).link, { machineId: "mac", enrollToken: await t.code("mac", true), capabilities: ["agents_mac", "mac_tool"] });
  await mac.tag("welcome");
  await until(async () => (await t.machine("mac"))?.status === "online");
  // A lead's machine on each instance, and the other team's on the second.
  const linked: [TestTeam, number, string][] = [[t, 0, "devbox"], [t, 1, "laptop"], [rival, 1, "devbox"]];
  for (const [team, n, machineId] of linked) {
    const node = new FakeNode(team.at(n).link, { machineId, enrollToken: await team.code(machineId) });
    await node.tag("welcome");
    await until(async () => (await team.holder(machineId)) === ["one", "two"][n], `${machineId} held by ${["one", "two"][n]}`);
    await db.admin.begin(async (tx) => {
      await tx`select set_config('fleetd.team', ${team.id}, true)`;
      await tx`insert into projects (machine_id, project_id, search, last_activity_at, data)
        values (${machineId}, 'site', 'site', '', ${{ machineId, projectId: "site", title: "Site", workspaceRoot: "/work/site" }}::jsonb) on conflict do nothing`;
      await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values (${machineId}, 'site', 'th-lead', '2031-01-01T00:00:00.000Z', 0)`;
    });
    const id = `mac-${team.id}-${machineId}`;
    const frame = { id, cwd: "/work/site", threadId: "th-lead", call: { op: "mac", step: "push" } };
    node.send({ t: "lead_call", ...frame });
    const { t: _t, binary: _b, ...answer } = await node.next((f) => f.t === "lead_result" && f.id === id);
    expect(answer).toEqual((await hubAnswers(machineId, frame)) as never);
    expect(answer).toMatchObject({ error: { code: "forbidden", message: "this workspace does not take lead-side calls yet" } });
    node.close();
  }
  // Nothing went to the Mac.
  await Promise.all([one.beat(), two.beat()]);
  expect(mac.frames.filter((f) => f.t === "mac_call")).toEqual([]);
  mac.close();
});

test("a code is refused once it expired, and a newer one revokes it", async () => {
  const { admin, pair } = await a("expires");
  const app = await admin(1);
  const old = await app.call<MacCodeCreateOutput>("mac_code_create");
  const newer = await app.call<MacCodeCreateOutput>("mac_code_create");
  expect(await app.call<MacCodeStatusOutput>("mac_code_status", { code: old.code })).toEqual(old.code === newer.code ? { state: "open" } : { state: "revoked" });
  clock.at = NOW + 10 * 60_000;
  expect(await pair(0, { code: newer.code })).toEqual({ status: 401, body: { code: "pair_code_expired", message: "that code expired", fix: NEW_CODE } as never });
  expect(await app.call<MacCodeStatusOutput>("mac_code_status", { code: newer.code })).toEqual({ state: "expired" });
  expect(await app.call<MacCodeStatusOutput>("mac_code_status", { code: "12" })).toEqual({});
});

test("a body over 4 KiB is refused, its length told ahead or not, and spends no code; one of 4 KiB is read", async () => {
  const { t, admin, pair } = await a("sized");
  const { code } = await (await admin(0)).call<MacCodeCreateOutput>("mac_code_create");
  const padded = (size: number) => JSON.stringify({ code }).padEnd(size, " ");
  const send = async (body: string | ReadableStream) => {
    const answer = await fetch(`http://127.0.0.1:${two.httpPort}/pair/mac`, { method: "POST", headers: { Host: `${t.name}.${BASE_DOMAIN}`, [CALLER_HEADER]: "203.0.113.8" }, body });
    return { status: answer.status, body: (await answer.json()) as { code?: string; message?: string } };
  };
  const refused = { status: 400, body: { code: "invalid", message: expect.stringContaining("the body is over 4096 bytes") } };
  expect(await send(padded(4097))).toMatchObject(refused);
  expect(await send(new Blob([padded(64 * 1024)]).stream())).toMatchObject(refused);
  expect(await pair(0, { code, more: "x".repeat(4096) })).toMatchObject(refused);
  expect(await send(padded(4096))).toMatchObject({ status: 200 });
});
