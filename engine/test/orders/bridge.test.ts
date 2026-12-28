// The lead calls on orders and the bridge between projects, run by two instances in turn, and what two people of one
// team see of each other's projects: all of them. Projects are the projects area's; chat, status and the lead's wake are
// the test's own stand-ins where it reads what they were asked, and the service's own where a test says so.
import { turn as leadTurn } from "../leads/turn.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import type { ProjectAsksOutput, ProjectRef } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { askNews } from "../../src/orders/asks.ts";
import { leadCalls } from "../../src/orders/lead_calls.ts";
import { SOURCES, type Sources, type Trigger } from "../../src/orders/sources.ts";
import { instance, mcpClient, type TestDb, team, stopCluster, startTeamsPair, personKey as makePersonKey } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };

type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
/** Team a's two people, each on a device of their own: Ann owns the team, Bo is a member with a project of his. */
let ann: Client;

const CLOUD: ProjectRef = { machineId: "m1", projectId: "p1" };
const SITE: ProjectRef = { machineId: "m1", projectId: "p2" };
const BOS: ProjectRef = { machineId: "m1", projectId: "p3" };
const TITLES: Record<string, string> = { p1: "Cloud", p2: "Site", p3: "Bo's notes" };

/** What the stand-ins were asked, by team. */
const woken: string[] = [];
const posted: string[] = [];
const sources: Sources = {
  ...SOURCES,
  wakeLead: async (tx, _clock, r, trigger: Trigger) => {
    const [row] = await tx<{ team: string }[]>`select current_setting('fleetd.team') as team`;
    woken.push(`${row?.team === a ? "a" : "b"} ${r.projectId} ${trigger.kind === "line" ? `${trigger.line} ${trigger.text}` : `intent ${trigger.workstreamId}`}`);
  },
  sendAsAgent: async ({ tx }, to, by, body, requestId) => {
    const [row] = await tx<{ team: string }[]>`select current_setting('fleetd.team') as team`;
    posted.push(`${row?.team === a ? "a" : "b"} ${to.projectId} ${by} ${requestId} ${body.split("\n")[0]}`);
    return { leadWaiting: "on the person" };
  },
  statusRows: async (_service, tx) =>
    (await tx<{ machine_id: string; project_id: string }[]>`select machine_id, project_id from projects order by project_id`).map((p) => ({
      projectRef: { machineId: p.machine_id, projectId: p.project_id },
      title: TITLES[p.project_id] ?? p.project_id,
      state: "idle",
      agentsRunning: 0,
    })),
};
const CALLS = leadCalls(sources);
const leadOf = (r: ProjectRef): LeadCaller => ({ threadId: "lead-test", projectRef: r, by: `lead:${r.machineId}/${r.projectId}`, agent: { kind: "lead" } as never });
/** A lead call through `where`, as the leads area's dispatcher makes it. */
const call = (where: Instance, teamId: string, r: ProjectRef, op: string, args: Record<string, unknown>) => (CALLS[op] as NonNullable<(typeof CALLS)[string]>)(where.service, teamId, leadOf(r), args);
const on = <T>(where: Instance, teamId: string, work: (tx: Tx) => Promise<T>) => where.service.db.transaction(teamId, work);
const goal = (text: string) => ({ goal: text, why: "asked", pointers: [], constraints: [], doneWhen: ["merged"] });

async function asTeam(teamId: string, work: (tx: Tx) => Promise<unknown>) {
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${teamId}, true)`;
    await work(tx as never);
  });
}

/** A person's device key, with the role their person's role caps. */
const personKey = (teamId: string, personId: string, name: string, role: "owner" | "member") => makePersonKey(db, teamId, name, personId, { role, grant: "admin", createdMs: role === "owner" ? 1 : 2 });

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  for (const [t, refs] of [
    [a, [CLOUD, SITE, BOS]],
    [b, [CLOUD, SITE]],
  ] as const) {
    await asTeam(t, async (tx) => {
      for (const r of refs) await tx`insert into projects (machine_id, project_id, search, last_activity_at, data) values (${r.machineId}, ${r.projectId}, '', '', ${{ ...r, title: TITLES[r.projectId] }}::jsonb)`;
    });
  }
  const ports = [one.httpPort, two.httpPort];
  ann = await mcpClient(ports, "a", await personKey(a, "ann", "Ann", "owner"));
});
afterAll(() => stopCluster(db, one, two));

test("a lead's brief_create opens and briefs an order for an ask; the asking lead hears it, and hears it close, on either instance", async () => {
  // Site's lead asks Cloud; Cloud's lead opens an order for it on the other instance.
  const asked = (await call(one, a, SITE, "project_message", { project: "Cloud", text: "Add a status page" })) as { handle: string; title: string; leadWaiting: string };
  expect([asked.handle, asked.title, asked.leadWaiting]).toEqual(["N1", "Cloud", "on the person"]);
  expect(posted).toEqual(["a p1 Site ask:N1 Add a status page"]);
  await one.service.db.transaction(a, (tx) => leadTurn(tx, CLOUD, "lead-test", { kind: "background" }));
  const opened = await call(two, a, CLOUD, "brief_create", { text: "Status page", brief: goal("Ship the status page"), asked: "N1" });
  expect(opened).toEqual({ workstreamId: "W1", state: "open", next: "Brief set. Spawn its agents with `spawn_agent` for W1." });
  expect(woken).toEqual(['a p2 factory - N1 to Cloud: its lead opened order W1 "Status page"']);
  // A lead's brief_create doesn't wake its own lead with an intent, as the hub's `open` doesn't.
  expect(await call(one, a, CLOUD, "brief_create", { workstreamId: "W1", brief: goal("Ship the status page") })).toMatchObject({ next: "Unchanged. Spawn its agents with `spawn_agent` for W1." });
  // The train's merge of its PR, then the close.
  await on(one, a, (tx) => askNews(tx, clock, { workstreamId: "W1", prNumber: 7, repo: "acme/cloud", to: "merged" }, sources));
  expect(await call(one, a, CLOUD, "close", { workstreamId: "W1", why: "shipped" })).toEqual({ workstreamId: "W1", state: "done", next: "Closed." });
  expect(woken.slice(1)).toEqual(['a p2 factory - N1 to Cloud: PR #7 (acme/cloud) of order W1 "Status page" merged', 'a p2 factory - N1 to Cloud: order W1 "Status page" is done: shipped']);
  expect(await call(two, a, CLOUD, "close", { workstreamId: "W1", why: "again" }).catch((e) => e.message)).toBe("W1 is already done.");
  expect(await call(two, a, CLOUD, "close", { workstreamId: "W1" }).catch((e) => e.message)).toBe("Invalid close call: give workstreamId and why.");
  expect(await call(two, a, CLOUD, "brief_create", { text: "x", brief: { goal: "x" } }).catch((e) => e.message)).toBe("Invalid brief_create call: brief needs its doneWhen lines.");
  // The ask's order shows on Site's asks, read through either instance.
  const asks = await ann.call<ProjectAsksOutput>("project_asks", { project: SITE });
  expect(asks.asks.map((x) => [x.handle, x.toTitle, x.orders.map((o) => `${o.workstreamId} ${o.state}`)])).toEqual([["N1", "Cloud", ["W1 done"]]]);
});

test("project_message names a project of its own team only; the same title in another team is another project, and a retry is the first ask", async () => {
  posted.length = 0;
  const b1 = (await call(two, b, SITE, "project_message", { project: "cloud", text: "Same words" })) as { handle: string; projectRef: ProjectRef };
  expect([b1.handle, b1.projectRef]).toEqual(["N1", CLOUD]);
  expect((await call(one, b, SITE, "project_message", { project: "p1", text: "Same words" })).handle).toBe("N1");
  expect((await call(one, a, SITE, "project_message", { project: "Cloud", text: "Same words" })).handle).toBe("N2");
  expect(posted).toEqual(["b p1 Site ask:N1 Same words", "b p1 Site ask:N1 Same words", "a p1 Site ask:N2 Same words"]);
  expect(await call(one, b, SITE, "project_message", { project: "Site", text: "x" }).catch((e) => e.message)).toBe("That is this lead's own bot.");
  // Team b has no Bo's notes.
  expect(await call(one, b, SITE, "project_message", { project: "Bo's notes", text: "x" }).catch((e) => e.message)).toBe("No bot Bo's notes in this workspace.");
  expect(await call(one, a, { machineId: "m1", projectId: "gone" }, "project_message", { project: "Cloud", text: "x" }).catch((e) => e.message)).toBe(
    "This bot is archived, or the workspace doesn't have it: its lead works with no other bot.",
  );
  // Through the chat area itself: the ask lands in Cloud's chat as Site's, held for its lead, once per handle.
  const real = leadCalls({ ...sources, sendAsAgent: SOURCES.sendAsAgent });
  const send = real.project_message as NonNullable<typeof real.project_message>;
  expect((await send(one.service, b, leadOf(SITE), { project: "Cloud", text: "New words" })).handle).toBe("N2");
  expect((await send(two.service, b, leadOf(SITE), { project: "Cloud", text: "New words" })).handle).toBe("N2");
  const chat = await db.admin<{ author: string; by: string; text: string; request: string }[]>`
    select data ->> 'author' as author, data ->> 'by' as by, data ->> 'text' as text, request from chat_messages where team_id = ${b} and project_id = 'p1'`;
  expect(chat.map((m) => [m.author, m.by, m.request, m.text.split("\n")[0]])).toEqual([["agent", "Site", "ask:N2", "New words"]]);
  expect(await db.admin`select 1 from chat_messages where team_id = ${a} and request = 'ask:N2'`).toHaveLength(0);
});
