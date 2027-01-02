// GitHub's events wake an idle team with a train on the repository (src/github/webhook.ts): its train's polls, which
// wait while the team is idle (src/jobs.ts `WAIT_WHILE_IDLE`), are due at once and read what changed on GitHub (a
// person's review, resolved thread or merge, a label, a check that ended). A team without a train there, another
// repository, or another event wakes nothing.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { awakeBeat } from "../../src/awake.ts";
import type { Deps } from "../../src/github/app.ts";
import { githubArea } from "../../src/github/area.ts";
import type { Sealing } from "../../src/github/sealing.ts";
import type { Instance } from "../../src/instance.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import { BASE_DOMAIN, database, instance, limitBot, project, type TestDb, team, stopWith } from "../harness.ts";
import { bound, type StandIn, standIn } from "../github/standin.ts";

const sealing: Sealing = { seal, open };
let db: TestDb;
let gh: StandIn;
let one: Instance;

beforeAll(async () => {
  db = await database();
  gh = standIn();
  const deps: Deps = { endpoints: { api: gh.url, web: gh.url }, sealing, sleep: async () => {}, app: gh.app };
  one = await instance(db, "one", { areas: [githubArea(deps), { name: "tasks", jobs: { "tasks.watchdog": async () => {} } }] });
});
afterAll(() => stopWith(() => gh.stop(), db, one));

/** A delivery, signed as GitHub signs it. */
async function deliver(event: string, payload: unknown): Promise<number> {
  const body = JSON.stringify(payload);
  const r = await fetch(`http://127.0.0.1:${one.httpPort}/github/webhook`, {
    method: "POST",
    headers: { host: `accounts.${BASE_DOMAIN}`, "x-github-event": event, "x-hub-signature-256": gh.sign(body), "content-type": "application/json" },
    body,
  });
  await r.arrayBuffer();
  return r.status;
}

/** An idle team bound to installation 21, its train's step parked as an idle team's run parks it; with a train on `repo` if given. */
async function idleTeam(name: string, repo?: string): Promise<string> {
  const id = await team(db, name);
  await bound(db.admin, id, { id: 21, account: "acme" });
  if (repo) await db.admin`insert into trains (team_id, repo, machine_id, project_id, watch_since_ms) values (${id}, ${repo}, 'm', 'p', 0)`;
  await db.admin`insert into jobs (team_id, kind, data, due_at) values (${id}, 'train.step', ${{ repo: repo ?? "acme/web" }}, 'infinity')`;
  await db.admin`update team_awake set until = now() - interval '1 minute' where team_id = ${id}`;
  return id;
}

const parked = async (id: string) => (await db.admin`select 1 from jobs where team_id = ${id} and due_at = 'infinity'`).length;
const awake = async (id: string) => (await db.admin<{ awake: boolean }[]>`select until > now() as awake from team_awake where team_id = ${id}`)[0]?.awake;

test("a PR's review, resolved thread, merge, checks or status on GitHub wake each idle team with a train on the repository, and only those", async () => {
  const events: [string, Record<string, unknown>][] = [
    ["pull_request_review", { action: "submitted", review: { state: "approved" } }],
    // A person resolving the thread that held the Change, with no new review: only this event says so.
    ["pull_request_review_thread", { action: "resolved", thread: { node_id: "T1" } }],
    ["pull_request", { action: "closed", pull_request: { merged: true } }],
    ["check_suite", { action: "completed" }],
    ["status", { state: "success" }],
  ];
  for (const [i, [event, rest]] of events.entries()) {
    const trained = await idleTeam(`trained-${i}`, "acme/web");
    const other = await idleTeam(`other-${i}`, "acme/api");
    const none = await idleTeam(`none-${i}`);
    expect(await deliver(event, { ...rest, installation: { id: 21 }, repository: { full_name: "Acme/Web" } })).toBe(204);
    // The team with a train there is awake, its parked poll due now; the others stay as they were.
    expect([await awake(trained), await parked(trained)]).toEqual([true, 0]);
    expect([await awake(other), await parked(other), await awake(none), await parked(none)]).toEqual([false, 1, false, 1]);
  }
  // Another installation, a delivery with no repository, or an event the train doesn't wait on: nothing wakes.
  const still = await idleTeam("still", "acme/web");
  expect(await deliver("pull_request", { action: "opened", installation: { id: 999 }, repository: { full_name: "acme/web" } })).toBe(204);
  expect(await deliver("pull_request", { action: "opened", installation: { id: 21 } })).toBe(204);
  expect(await deliver("push", { ref: "refs/heads/main", installation: { id: 21 }, repository: { full_name: "acme/web" } })).toBe(204);
  expect([await awake(still), await parked(still)]).toEqual([false, 1]);
});

test("a limited bot's pull request in the middle of its merge keeps an idle team's timers running, as an open bot's does", async () => {
  for (const limited of [false, true]) {
    const id = await idleTeam(`merging-${limited}`, "acme/web");
    const { projectRef } = await project(db, id, "m", "p");
    await db.admin`insert into changes (team_id, n, train_order, repo, pr_number, state, machine_id, project_id, data) values (${id}, 1, 1, 'acme/web', 1, 'merging', 'm', 'p', '{}'::jsonb)`;
    if (limited) await limitBot(db, id, projectRef, [], false);
    await db.admin`update jobs set due_at = now() where team_id = ${id} and kind = 'train.step'`;
    await db.admin`insert into jobs (team_id, kind, data, due_at) values (${id}, 'tasks.watchdog', '{}', now())`;
    await db.admin`update team_awake set until = now() - interval '1 minute' where team_id = ${id}`;
    await awakeBeat(one.service, []);
    await one.jobs();
    expect([limited, await parked(id)]).toEqual([limited, 0]);
  }
});
