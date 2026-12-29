// A bot on fleetd's computers whose repo fleetd's GitHub App doesn't reach can't start its lead:
// a person takes the repo off it in its settings › Repos (`project_repo_remove`, src/projects/repos.ts `dropOwn`), and
// the bot runs with no repo, its waiting message starting its lead; another repo goes in with project_repo_add. On the
// team's own machine a bot's own directory is its repo's checkout, and stays. The lead's launch and the write queue's
// sender are fakes that record what they were asked (no node, no computer).
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { ToolError } from "fleetd/shared/errors";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { ports, STARTS } from "../../src/leads/ports.ts";
import * as plugs from "../../src/plugs/machines.ts";
import { bindWork, repos, scopeOf } from "../../src/projects/store.ts";
import { sender } from "../../src/tasks/queue/queue.ts";
import { database, instance, key, mcpClient, project, type TestDb, team, stopCluster, asTeam } from "../harness.ts";
import { standIn } from "../stand_in.ts";

const START = Date.UTC(2031, 4, 6, 7, 0, 0);
const clock = { now: () => START };

let db: TestDb;
let one: Instance;
let t: string;
let person: Awaited<ReturnType<typeof mcpClient>>;
const launched: { machineId: string; projectId: string; prompt: string }[] = [];
/** Set: the launch is refused with it, as fleetd's computers refuse a bot whose repo fleetd's GitHub App doesn't reach. */
let refuse: ToolError | undefined;

const as = <T>(work: (tx: Tx) => Promise<T>): Promise<T> => asTeam(db, t, work);

beforeAll(async () => {
  standIn(plugs, "botFolder", async (_tx, projectId) => `/there/bots/${projectId}`);
  db = await database();
  t = await team(db, "a");
  one = await instance(db, "one", { clock });
  sender(one.service).send = async (_service, _team, _r, _message, clientRequestId) => ({ runId: `run-${clientRequestId}` });
  ports(one.service).starts = {
    ...STARTS,
    launch: async (_service, _team, machineId, input) => {
      if (refuse) throw refuse;
      launched.push({ machineId, projectId: input.projectId, prompt: input.prompt });
      return `th-new-${launched.length}`;
    },
  };
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t}, 'p_aaaaaaaa', 'Ada', 'owner', 0)`;
  person = await mcpClient([one.httpPort], "a", await key(db, t, "desk", { role: "admin", human: true, person: "p_aaaaaaaa" }));
});
afterAll(async () => {
  mock.restore();
  await stopCluster(db, one);
});
beforeEach(() => {
  launched.length = 0;
  refuse = undefined;
});

/** A bot on `machineId` whose folder is a clone of octocat/hello-world, as one made from that repo is. */
async function botWithRepo(machineId: string, projectId: string): Promise<{ machineId: string; projectId: string }> {
  const r = { machineId, projectId };
  await project(db, t, machineId, projectId, `Order of ${projectId}`);
  await as(async (tx) => {
    await bindWork(tx, r, { repoKey: "github.com/octocat/hello-world", base: "master" }, START);
    await repos.ensureOwn(tx, r, `/work/${projectId}`);
  });
  return r;
}

const reposOf = async (r: { machineId: string; projectId: string }) =>
  ((await person.call("project_repo_list", r)) as { repos: { name: string; repoKey?: string }[] }).repos.map((x) => [x.name, x.repoKey]);

test("a person takes its repo off a bot on fleetd's computers: the bot holds no repo, and nothing makes it its own again", async () => {
  const r = await botWithRepo(RUNNER_ID, "hello");
  expect(await reposOf(r)).toEqual([["hello-world", "github.com/octocat/hello-world"]]);
  const out = (await person.call("project_repo_remove", { ...r, name: "hello-world" })) as { removed?: { name: string }; next?: string; refused?: unknown };
  expect(out.refused).toBeUndefined();
  expect(out.removed?.name).toBe("hello-world");
  expect(out.next).toBe(
    "The bot holds no repo now: its lead starts in an empty folder, /there/bots/hello, and what was pushed to octocat/hello-world stays there. Add a repo, in Settings › Bots › hello › Repos, adds another.",
  );
  expect(await reposOf(r)).toEqual([]);
  // Its folder is a plain bot's now, not the clone's it was: the screens show where its lead works.
  const [root] = await db.admin<{ root: string }[]>`select data ->> 'workspaceRoot' as root from projects where team_id = ${t} and project_id = 'hello'`;
  expect(root?.root).toBe("/there/bots/hello");
  // Its work's binding went with it: the next agent's spawn or bind doesn't put the repo back.
  expect(await as((tx) => scopeOf(tx, r))).toBeUndefined();
  expect(await as((tx) => repos.ensureOwn(tx, r))).toBeUndefined();
  expect(await reposOf(r)).toEqual([]);
});

