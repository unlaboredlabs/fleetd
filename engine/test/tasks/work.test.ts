// Work claims through two instances: a claim made through one is listed through the other, the same work claimed on
// both at once has one holder, a task's hold ends with the task, a claim ends when it isn't renewed (what landed ends
// claims in landings.test.ts), a person's claim is theirs, a writer's spawn observes what its scope's writers changed,
// and another team sees none of it. The clock is the test's own.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Claim, WorkClaimOutput, WorkListOutput } from "fleetd/contracts";
import type { ToolError } from "fleetd/shared/errors";
import type { Instance } from "../../src/instance.ts";
import { spawnCheck } from "../../src/tasks/work/index.ts";
import { WORK_JOB } from "../../src/tasks/work/loop.ts";
import { key, mcpClient, project, type TestDb, team, stopCluster, startTeamsPair } from "../harness.ts";

const START = Date.UTC(2031, 4, 6, 7, 8, 9);
let now = START;
const clock = { now: () => now };
const REPO = "git@github.com:Acme/Web.git";
const KEY = "github.com/acme/web";

type Client = Awaited<ReturnType<typeof mcpClient>>;
type Refused = { refused: { code: string; message: string; fix?: string } };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
/** Ada's desktop (a person), an agent key, and team b's person. */
let ada: Client;
let agent: Client;
let bea: Client;
let others: Client[];
let p1: Awaited<ReturnType<typeof project>>;
let diary: Awaited<ReturnType<typeof project>>;

const asTeam = async <T>(teamId: string, work: (tx: Bun.SQL) => Promise<T>): Promise<T> =>
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${teamId}, true)`;
    return await work(tx);
  });

/** The project's work lands on acme/web's main, as the bind loop records it from its checkout. */
const bind = (teamId: string, r: { machineId: string; projectId: string }) =>
  asTeam(teamId, (tx) => tx`insert into work_projects (machine_id, project_id, repo_key, base, updated_ms) values (${r.machineId}, ${r.projectId}, ${KEY}, 'main', 0)`);

/** The team's runs of the work loop waiting: one chain at a time. */
const chains = async (teamId: string) => (await db.admin`select 1 from jobs where team_id = ${teamId} and kind = ${WORK_JOB}`).length;
const claims = (teamId: string) => db.admin<{ n: string; state: string; data: Claim }[]>`select n, state, data from work_claims where team_id = ${teamId} order by n`;
/** The loop's next run is due now; both instances look for due jobs at once. */
async function runLoop(): Promise<void> {
  await db.admin`update jobs set due_at = now() - interval '1 second' where kind = ${WORK_JOB}`;
  await Promise.all([one.jobs(), two.jobs()]);
}
const refusal = async (work: Promise<unknown>) => {
  const error = (await work.then(
    () => undefined,
    (e: unknown) => e,
  )) as ToolError | undefined;
  return error ? { code: error.code, message: error.message } : undefined;
};

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  const ports = [one.httpPort, two.httpPort];
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p-ada', 'Ada', 'owner', 0), (${a}, 'p-cy', 'Cy', 'member', 0), (${b}, 'p-bea', 'Bea', 'owner', 0)`;
  ada = await mcpClient(ports, "a", await key(db, a, "ada-desk", { role: "admin", human: true, person: "p-ada" }));
  agent = await mcpClient(ports, "a", await key(db, a, "agent", { role: "operate" }));
  bea = await mcpClient(ports, "b", await key(db, b, "bea-desk", { role: "admin", human: true, person: "p-bea" }));
  others = [];
  for (let i = 0; i < 6; i++) others.push(await mcpClient(i % 2 ? [two.httpPort, one.httpPort] : ports, "a", await key(db, a, `racer-${i}`, { role: "operate" })));
  p1 = await project(db, a, "m1", "p1");
  diary = await project(db, a, "m1", "diary");
  await project(db, b, "m1", "p1");
  await bind(a, p1.projectRef);
  await bind(a, diary.projectRef);
});
afterAll(() => stopCluster(db, one, two));

test("the same work claimed through both instances at once has one holder", async () => {
  const answers = await Promise.all(others.map((c) => c.call<WorkClaimOutput>("work_claim", { repo: REPO, title: "Fix the checkout crash", keys: [{ issue: "#42" }] })));
  const statuses = answers.map((x) => x.status).sort();
  expect(statuses).toEqual(["claimed", "taken", "taken", "taken", "taken", "taken"]);
  const won = answers.find((x) => x.status === "claimed")?.claim?.claimId;
  for (const lost of answers.filter((x) => x.status === "taken")) expect(lost.message).toStartWith(`taken by ${won} (a session on key racer-`);
  const active = (await claims(a)).filter((c) => c.state === "active" && c.data.title === "Fix the checkout crash");
  expect(active.map((c) => c.data.claimId)).toEqual([won as string]);
  expect(await chains(a)).toBe(1);
});

test("a person's claim is theirs: agents can't take it, end it or spawn over it", async () => {
  const pr = "https://github.com/acme/web/pull/77";
  const mine = await ada.call<WorkClaimOutput>("work_claim", { repo: REPO, title: "Gift cards", keys: [{ pr }] });
  const id = mine.claim?.claimId as string;
  const taken = await agent.call<WorkClaimOutput>("work_claim", { repo: REPO, title: "Gift cards", keys: [{ pr }], anyway: true });
  expect(taken).toMatchObject({ status: "taken" });
  expect(taken.next).toContain("Only a person can claim taken work, with a human key");
  expect(await agent.call<Refused>("work_done", { claimId: id, outcome: "dropped" })).toEqual({
    refused: { code: "forbidden", message: `${id} is held by another key.`, fix: "Only its owner, or a person's human key, can end it." },
  });
  const spawn = { projectRef: p1.projectRef, title: "Gift cards", prompt: "Finish the PR.", pr, paths: [], notDuplicateOf: [id] };
  expect((await refusal(one.service.db.transaction(a, (tx) => spawnCheck(tx, clock, spawn))))?.message).toStartWith(`Taken by a person: ${id} "Gift cards"`);
  // The loop's expiry is the only other way it ends, after 12 h unrenewed; the landing of other work leaves it be.
  await runLoop();
  expect((await claims(a)).find((c) => c.data.claimId === id)?.state).toBe("active");
  // A person may claim over an agent's claim, anyway.
  const agents = await agent.call<WorkClaimOutput>("work_claim", { repo: REPO, title: "Wishlist", keys: [{ issue: "#88" }] });
  const over = await ada.call<WorkClaimOutput>("work_claim", { repo: REPO, title: "Wishlist", keys: [{ issue: "#88" }], anyway: true });
  expect(over).toMatchObject({ status: "claimed" });
  expect(over.message).toContain(`anyway, though ${agents.claim?.claimId} holds it`);
});

test("another team never sees a claim, and numbers its own from one", async () => {
  const listed = await bea.call<WorkListOutput>("work_list", { repo: REPO });
  expect(listed.items).toEqual([]);
  expect(listed.warning).toBe(`no bot bound to ${KEY} yet; agents' work may be missing`);
  expect(await bea.call<Refused>("work_done", { claimId: "C1", outcome: "dropped" })).toEqual({
    refused: { code: "not_found", message: "There is no claim C1.", fix: "work_list lists the claims in flight." },
  });
  // The same work team a holds is free here.
  const theirs = await bea.call<WorkClaimOutput>("work_claim", { repo: REPO, title: "Fix the checkout crash", keys: [{ issue: "#42" }] });
  expect(theirs).toMatchObject({ status: "claimed", claim: { claimId: "C1" }, matches: [] });
  expect((await claims(b)).map((c) => c.data.title)).toEqual(["Fix the checkout crash"]);
  expect((await ada.call<WorkListOutput>("work_list", { repo: REPO })).items.filter((i) => i.owner?.label === "bea-desk")).toEqual([]);
});

test("a person ends another key's claim only where they may operate; a claim of no bot's, only when that is everywhere", async () => {
  const onM2 = await project(db, a, "m2", "p2");
  await bind(a, onM2.projectRef);
  const secret = await key(db, a, "cy-desk", { role: "operate", machines: ["m1"], human: true, person: "p-cy" });
  await db.admin`update agent_keys set grants = ${JSON.stringify([{ role: "operate", machines: ["m1"] }, { role: "read", machines: ["m2"] }])} where team_id = ${a} and name = 'cy-desk'`;
  const cy = await mcpClient([one.httpPort, two.httpPort], "a", secret);
  const claimed = async (by: Client, title: string, projectRef?: { machineId: string; projectId: string }) =>
    (await by.call<WorkClaimOutput>("work_claim", { ...(projectRef ? { projectRef } : { repo: REPO }), title, keys: [{ issue: title }] })).claim?.claimId as string;
  const state = async (id: string) => (await claims(a)).find((c) => c.data.claimId === id)?.state;
  const there = await claimed(agent, "#201", onM2.projectRef);
  const here = await claimed(agent, "#202", p1.projectRef);
  const nowhere = await claimed(agent, "#203");
  const own = await claimed(cy, "#204");
  expect(await cy.call<Refused>("work_done", { claimId: there, outcome: "dropped" })).toMatchObject({ refused: { code: "forbidden", message: "This key has no operate grant on machine m2." } });
  expect(await cy.call<Refused>("work_done", { claimId: nowhere, outcome: "dropped" })).toEqual({
    refused: { code: "forbidden", message: `${nowhere} is held by another key.`, fix: "Only its owner, or a person's human key that may operate every machine, can end it." },
  });
  expect([await state(there), await state(nowhere)]).toEqual(["active", "active"]);
  // Where they may operate, and their own, as before; a person who may operate everywhere ends the others.
  for (const id of [here, own]) expect(await cy.call<{ claim: Claim }>("work_done", { claimId: id, outcome: "dropped" })).toMatchObject({ claim: { claimId: id, state: "released" } });
  for (const id of [there, nowhere]) expect(await ada.call<{ claim: Claim }>("work_done", { claimId: id, outcome: "dropped" })).toMatchObject({ claim: { claimId: id, state: "released" } });
});
