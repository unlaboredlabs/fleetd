// The order work claims take their locks in, across two instances: a claim, a renewal or a work_done on one instance
// beside a run of the work loop on the other never deadlocks. Each case holds one side's transaction open at the point
// where the other would have to wait on it, then lets it go: both must commit.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Claim, WorkClaimInput } from "fleetd/contracts";
import type { Caller } from "../../src/auth.ts";
import type { Instance } from "../../src/instance.ts";
import { acquireLease } from "../../src/jobs.ts";
import { WORK_JOB, workLoop } from "../../src/tasks/work/loop.ts";
import { settle } from "../../src/tasks/work/tools.ts";
import { instance, project, type TestDb, team, stopCluster, startTeamPair } from "../harness.ts";

const HOUR = 3_600_000;
let now = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => now };
const scope = { repoKey: "github.com/acme/web", base: "main" };
/** Long enough for the other side to reach its wait. */
const PAUSE_MS = 300;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;

const agent = (keyId: string): Caller => ({ keyId, name: keyId, prefix: "fld_x", grants: [{ role: "operate", machines: "*" }], createdAt: new Date(0).toISOString() });
const claim = async (on: Instance, keyId: string, input: Omit<WorkClaimInput, "repo">): Promise<Claim> => {
  const out = await on.service.db.transaction(a, (tx) => settle({ tx, team: a, clock, service: on.service, caller: agent(keyId) }, { repo: "git@github.com:acme/web.git", ...input }, scope, new Map()));
  expect(out.status).toBe("claimed");
  return out.claim as Claim;
};
/** The team's running chain of the loop: its lease's holder. */
const chain = async () => {
  const [row] = await db.admin<{ holder: string }[]>`select holder from leases where team_id = ${a} and name = ${WORK_JOB}`;
  return row?.holder as string;
};
/** A run of the loop on `on`, as the jobs loop makes it, in the transaction `tx`. */
const run = (on: Instance, tx: Parameters<typeof workLoop>[0]["tx"], id: string) =>
  workLoop({ tx, team: a, clock, service: on.service }, { jobId: "test", kind: WORK_JOB, data: { chain: id }, attempts: 1 });
const states = async () =>
  Object.fromEntries((await db.admin<{ id: string; state: string }[]>`select data ->> 'claimId' as id, state from work_claims where team_id = ${a}`).map((r) => [r.id, r.state]));

beforeAll(async () => {
  ({ db, a, one, two } = await startTeamPair({ clock }));
  const p = await project(db, a, "m1", "p1");
  await db.admin`insert into work_projects (team_id, machine_id, project_id, repo_key, base, updated_ms) values (${a}, ${p.projectRef.machineId}, ${p.projectRef.projectId}, ${scope.repoKey}, ${scope.base}, 0)`;
});
afterAll(() => stopCluster(db, one, two));

test("a claim made while a run of the loop holds its lease and expires a claim: both commit", async () => {
  const old = await claim(one, "K-old", { title: "Old refund flow", branch: "old/refunds" });
  now += 13 * HOUR;
  const id = await chain();
  let started = () => {};
  const leased = new Promise<void>((resolve) => (started = resolve));
  // The run takes its lease, then (once the claim below waits where it would) expires the old claim.
  const looped = one.service.db.transaction(a, async (tx) => {
    expect(await acquireLease(tx, WORK_JOB, id, 3 * 3_600)).toBe(true);
    started();
    await Bun.sleep(PAUSE_MS);
    await run(one, tx, id);
  });
  await leased;
  const claimed = two.service.db.transaction(a, (tx) =>
    settle({ tx, team: a, clock, service: two.service, caller: agent("K-new") }, { repo: "git@github.com:acme/web.git", title: "Gift wrapping option", branch: "new/gifts" }, scope, new Map()),
  );
  const [ran, made] = await Promise.allSettled([looped, claimed]);
  expect(ran.status).toBe("fulfilled");
  expect(made).toMatchObject({ status: "fulfilled", value: { status: "claimed" } });
  expect((await states())[old.claimId]).toBe("expired");
  // The run saw no active claim left and ended its chain; the new claim, committed after it, started the next one.
  const next = await chain();
  expect(next).not.toBe(id);
  expect(await db.admin`select 1 from jobs where team_id = ${a} and kind = ${WORK_JOB} and data ->> 'chain' = ${next}`).toHaveLength(1);
});
