// The computer's GitHub sign-in on a self-hosted fleetd (../../src/train/wake.ts, `loginChanged`): each waiting bot's
// lead hears once that it was refused and once that it works again, whoever's call finds out, also one who doesn't see
// the bot.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { PersonId, ProjectRef } from "fleetd/contracts";
import type { Instance } from "../../src/instance.ts";
import { NoLogin } from "../../src/github/index.ts";
import { enqueue } from "../../src/train/changes.ts";
import { caller } from "../../src/train/github.ts";
import { GithubSignedOut, REVIEW_TASKS, type TrainGithub } from "../../src/train/host.ts";
import { byBot, byPerson, bySystem, type Viewer, viewing } from "../../src/viewer.ts";
import { database, instance, limitBot, project, stopCluster, type TestDb } from "../harness.ts";
import { putPull, seedTrainTeam, simulated, waiting } from "./standin.ts";

const clock = { now: () => Date.UTC(2031, 4, 6) };
const OPEN = { machineId: "m1", projectId: "p1" } as ProjectRef;
const LIMITED = { machineId: "m1", projectId: "hr" } as ProjectRef;
const train = bySystem("the train's own job");

let db: TestDb;
let one: Instance;
beforeAll(async () => {
  db = await database();
  one = await instance(db, "one", { clock });
});
afterAll(() => stopCluster(db, one));

let workspaces = 0;
/** A workspace with a pull request of each bot on the train, the limited bot's on `repo`, and the computer's sign-in. */
async function workspace(repo: string) {
  const { teamId, workstreamId } = await seedTrainTeam(db, one, clock, `w${++workspaces}`);
  const limited = await project(db, teamId, LIMITED.machineId, LIMITED.projectId);
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it" } }}::jsonb where team_id = ${teamId}`;
  for (const [n, bot, key] of [[1, OPEN, "acme/web"], [2, LIMITED, repo]] as const) {
    await db.admin`insert into repos (team_id, n, machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key)
      values (${teamId}, ${n}, ${bot.machineId}, ${bot.projectId}, 'r', ${bot.machineId}, ${bot.projectId}, ${`github.com/${key}`})`;
  }
  const pulls = new Map();
  putPull({ pulls, heads: new Map() }, 1);
  putPull({ pulls, heads: new Map() }, 2, { repo });
  const deps = { host: simulated, github: { ...waiting, pull: async (_s: unknown, _t: unknown, _r: unknown, n: number) => structuredClone(pulls.get(n)) } as unknown as TrainGithub, reviewers: REVIEW_TASKS };
  await enqueue(deps, one.service, teamId, OPEN, { prUrl: "https://github.com/acme/web/pull/1", workstreamId });
  await enqueue(deps, one.service, teamId, LIMITED, { prUrl: `https://github.com/${repo}/pull/2`, workstreamId: limited.workstreamId });
  await limitBot(db, teamId, LIMITED, []);
  let signedIn = false;
  const call = caller(async () => {
    if (!signedIn) throw new NoLogin("signed_out");
    return { github: {} as never, auth: {} as never, byLogin: true, loginAccepted: () => true };
  });
  /** One call of the train's to GitHub about `on`, made by `who`. */
  const asks = (who: Viewer, on: string) => viewing(who, () => call(one.service, teamId, on, async () => "answered"));
  /** What the bot's lead was told of the sign-in, in order. */
  const told = async (bot: ProjectRef) =>
    (await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers
      where team_id = ${teamId} and machine_id = ${bot.machineId} and project_id = ${bot.projectId} order by n`)
      .flatMap(({ text }) => (/has paused for/.test(text) ? ["paused"] : /sign-in again/.test(text) ? ["again"] : []));
  return { asks, told, signIn: () => void (signedIn = true) };
}

for (const [where, repo] of [["a repo of its own", "acme/hr"], ["a repo an open bot has too", "acme/web"]] as const) {
  for (const [who, viewer] of [["a person who isn't on it", byPerson("bob" as PersonId)], ["another bot", byBot(OPEN)]] as const) {
    test(`a limited bot on ${where} hears that GitHub works again when ${who} finds out first`, async () => {
      const w = await workspace(repo);
      for (const on of new Set(["acme/web", repo])) await expect(w.asks(train, on)).rejects.toThrow(GithubSignedOut);
      expect([await w.told(OPEN), await w.told(LIMITED)]).toEqual([["paused"], ["paused"]]);
      w.signIn();
      expect(await w.asks(viewer, "acme/web")).toBe("answered");
      // The train's own next calls say nothing twice.
      expect(await w.asks(train, repo)).toBe("answered");
      expect([await w.told(OPEN), await w.told(LIMITED)]).toEqual([["paused", "again"], ["paused", "again"]]);
    });
  }
}
