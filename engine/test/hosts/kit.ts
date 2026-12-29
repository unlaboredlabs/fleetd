// The kit of the train's tests on GitCafe and Origin: the service's own train on two instances and a linked machine
// whose git runs for real, over a stand-in for each host with a real git origin (./standin.ts). Each test runs on both.
import { afterAll, beforeAll, beforeEach } from "bun:test";
import type { Change } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { repoKeyOf } from "fleetd/shared/git_host";
import { CAP_COMMIT_DIFF, CAP_DETACHED, CAP_EXACT_REVIEW } from "fleetd/shared/node_link";
import type { SessionCall } from "fleetd/shared/sessions";
import { access } from "../../src/hosts/index.ts";
import type { Instance } from "../../src/instance.ts";
import { thread } from "../../src/tasks/executor/store.ts";
import { tasks } from "../../src/tasks/tasks.ts";
import { trainArea } from "../../src/train/area.ts";
import { enqueue, type TrainDeps } from "../../src/train/changes.ts";
import { TRAIN } from "../../src/train/deps.ts";
import { HOST, REVIEW_TASKS } from "../../src/train/host.ts";
import { leadCalls } from "../../src/train/lead_calls.ts";
import { runOf } from "../../src/train/plan.ts";
import { AREAS, database, instance, jobsUntil, project, type TestDb, beatAll, stopCluster } from "../harness.ts";
import { fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, type Machine, online, project as checkout, running, snapshot } from "../tasks/machine.ts";
import { ownTests, planned, simulated } from "../train/standin.ts";
import { HOST_IDS, ran, StandIn } from "./standin.ts";

export const MIN = 60_000;
/** What the train told each PR's writer. */
const told: { team: string; text: string }[] = [];
const deps: TrainDeps = {
  ...TRAIN,
  host: { ...TRAIN.host, verifySession: simulated.verifySession, branchPrefix: async () => undefined },
  reviewers: { ...REVIEW_TASKS, message: async (_s, team, _r, _taskId, text) => void told.push({ team, text }) },
};

let db: TestDb;
let one: Instance;
let two: Instance;
/** Every stand-in made, to be cleared away at the end. */
const made: StandIn[] = [];
/** Each team's project, its writer's task, and the hosts connected to it. */
type At = { projectRef: { machineId: string; projectId: string }; author: string; hosts: StandIn[] };
const at: Record<string, At> = {};

/** Links the team's machine "devbox": its git, and its reads of a commit's diff, run in the checkout. */
async function link(t: TestTeam, h: StandIn, key?: Machine["node"]["key"]): Promise<Machine> {
  let seq = 1;
  const agent = (call: SessionCall, m: Machine): Answer => {
    if (call.op === "subscribe") return snapshot(1, [], [{ ...checkout, workspaceRoot: h.work }])(call, m);
    if (call.op === "default_branch") return { kind: "default_branch", branch: "main" };
    if (call.op === "commit_diff") return h.diffs ? { kind: "commit_diff", diff: h.diff(call.sha, call.from) } : { err: { code: "git", message: "its git didn't answer" } };
    if (call.op === "launch") {
      const summary = { ...running(call.sessionId, call.runId), model: call.model!, effort: call.effort! };
      m.say(++seq, { type: "session_updated", ...summary });
      return { kind: "launched", summary };
    }
    if (call.op === "stop" || call.op === "release") return { kind: "done" };
    return undefined;
  };
  return await online(t, 0, agent, {
    ...(key ? { key } : {}),
    capabilities: [CAP_DETACHED, CAP_EXACT_REVIEW, CAP_COMMIT_DIFF],
    run: (cwd, argv) => {
      h.onRun?.(argv);
      return ran(cwd, argv);
    },
  });
}

export function setup() {
  beforeAll(async () => {
    made.length = told.length = 0;
    db = await database();
    const areas = AREAS.map((area) => (area.name === "train" ? trainArea(deps) : area));
    one = await instance(db, "one", { clock, areas });
    two = await instance(db, "two", { clock, areas });
    // Each line a lead is woken with, kept as it is written: these bots have no lead to take it.
    await db.admin.unsafe(`create table told_leads (n serial, team_id uuid, text text);
      create function keep_told() returns trigger language plpgsql security definer as $$ begin insert into public.told_leads (team_id, text) values (new.team_id, new.trigger ->> 'text'); return new; end $$;
      create trigger keep_told after insert on lead_triggers for each row execute function keep_told()`);
    for (const { service } of [one, two]) access(service).hosts = { open: async (_s, team, id) => at[team]?.hosts.find((h) => h.id === id)?.client };
  });
  beforeEach(() => beatAll(one, two));
  afterAll(async () => {
    await stopCluster(db, one, two);
    for (const h of made) h.done();
  });
}

let teams = 0;
const { clock, ownTest } = ownTests<TestTeam>(NOW, () => db, async (name) => {
  const t = await fresh(db, `${name}${++teams}`, [one.httpPort, two.httpPort], one);
  const p = await project(db, t.id, "devbox", "p1");
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${t.id}`;
  await db.admin`insert into project_settings (team_id, machine_id, project_id, merges) values (${t.id}, 'devbox', 'p1', 'fleetd')`;
  const author = (await tasks(one.service.db, clock).create(t.id, { projectRef: p.projectRef, workstreamId: p.workstreamId, title: "Write it", kind: "write", prompt: "Write." })).taskId;
  await planned(one, t.id, author);
  at[t.id] = { projectRef: p.projectRef, author, hosts: [] };
  return t;
});

const change = async (t: string, n: number) => (await db.admin<{ data: Change }[]>`select data from changes where team_id = ${t} and data ->> 'prNumber' = ${String(n)} order by n desc limit 1`)[0]!.data;

/** A test's own bot, whose machine is linked, on the repo of the stand-in `h`. */
export type Kit = {
  h: StandIn;
  time: { ms: number };
  /** The stand-in's client is the workspace's; without it, its host isn't connected. */
  connected(on: boolean): void;
  /** The machine's link ends, or it is back. */
  offline(): Promise<void>;
  online(): Promise<void>;
  /** `rounds` times: the clock moved on by `by`, then every train job run, on both instances or only those `on`. */
  settle(rounds?: number, by?: number, on?: Instance[]): Promise<void>;
  /** PR `n` enqueued by its writer's lead: its Change's id. */
  enqueue(n: number): Promise<string>;
  /** The current review of PR `n` ends clean. */
  review(n: number): Promise<void>;
  /** Each PR enqueued and passed by its reviewer, labels holding them all until the last one is. */
  take(...ns: number[]): Promise<void>;
  change(n: number): Promise<Change>;
  /** How many reviews were ever started. */
  reviews(): Promise<number>;
  /** How PR `n`'s Change stands, in a word or with why. */
  state(n: number): Promise<string>;
  /** Each time a Change changed sides in its review: true, back with its writer; false, being reviewed again. */
  sides(): Promise<boolean[]>;
  /** What was told so far, to the PRs' writer and to their lead. */
  toWriter(): string[];
  toLead(): Promise<string[]>;
  /**
   * Instance one runs the train's jobs until `there`, where it hangs as one that died does: its leases lapse, and
   * instance two is left. What it returns waits for the first to come back and end, once the hang is over.
   */
  dies(there: () => boolean): Promise<{ left: Instance[]; back(): Promise<void> }>;
  /** Its bot merges side by side in CI, each PR on its own checks. */
  sideBySide(): Promise<void>;
};
/** A test on the stand-in for each host. */
export function each(name: string, body: (k: Kit) => Promise<void>): void {
  for (const id of HOST_IDS) ownTest(`${id}: ${name}`, async ({ a, time }) => await body(await kit(id, a, time)));
}

async function kit(id: (typeof HOST_IDS)[number], team: TestTeam, time: { ms: number }): Promise<Kit> {
  const t = team.id;
  const { projectRef, author, hosts } = at[t]!;
  const h = new StandIn(id, () => time.ms);
  made.push(h);
  hosts.push(h);
  await db.admin`update projects set data = data || ${{ workspaceRoot: h.work }}::jsonb where team_id = ${t}`;
  await one.service.db.transaction(t, (tx) => tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('devbox', 'p1', 'web', 'devbox', 'p1', ${repoKeyOf(h.repo)})`);
  let machine = await link(team, h);
  // Every train job due now, in the order they came due: an instance takes a team's two oldest at a time, so jobs all
  // made due at one time would leave it to chance whether the step ever has its turn.
  const due = (kinds = "train.%") => db.admin`update jobs set due_at = least(due_at, now()), leased_until = null where kind like ${kinds} and team_id = ${t}`;
  const round = async (on: Instance[] = [one, two]) => {
    // The clock jumps past how long a read of people's reviews is fresh, and the gate waits for a fresh one: it is read
    // first, or chance would have the step find it stale round after round. A real step looks again 15 seconds later.
    await due("train.people");
    await jobsUntil(db, on, ["train.people"]);
    await due();
    for (let i = 0; i < 10; i++) {
      await jobsUntil(db, on, ["train.%"]);
      // One that found its repo's or Change's turn taken by the other instance waits seconds to be claimed again: now.
      const waited = await db.admin`update jobs set leased_until = null where kind like 'train.%' and team_id = ${t} and claim is null and due_at <= now() and leased_until > now() returning 1`;
      if (waited.length === 0) return;
    }
  };
  const k: Kit = {
    h,
    time,
    connected: (on) => void (at[t]!.hosts = on ? [h] : []),
    async offline() {
      machine.node.ws.close();
      await until(async () => (await team.link("devbox"))?.connection_id === null, "devbox's link ended");
    },
    async online() {
      machine = await link(team, h, machine.node.key);
      await until(async () => (await team.link("devbox"))?.connection_id, "devbox linked again");
    },
    async settle(rounds = 3, by = MIN + 1000, on) {
      for (let i = 0; i < rounds; i++) {
        time.ms += by;
        await round(on);
      }
    },
    enqueue: async (n) => (await enqueue(deps, one.service, t, projectRef, { prUrl: h.url(n), taskId: author })).changeId,
    async review(n) {
      const { changeId } = await change(t, n);
      const [row] = await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${t} and change_id = ${changeId} order by task_id desc limit 1`;
      const taskId = row!.task_id;
      // Its session has started, and is known to run the model it was given.
      const threadId = await until(() => two.service.db.transaction(t, async (tx) => {
        const ref = (await HOST.task(tx, taskId))?.threadRef;
        const session = ref && (await thread(tx, ref))?.thread;
        const slot = (await runOf(tx, changeId))?.slots.find((s) => s.taskId === taskId);
        return session && slot && session.model === slot.model && session.effort === slot.effort ? ref.threadId : undefined;
      }), `the review of #${n} started`);
      const caller: LeadCaller = { projectRef, by: "lead:devbox/p1", agent: { kind: "task", taskId }, via: "devbox", threadId };
      await leadCalls(deps).review_verdict!(two.service, t, caller, { findings: [], summary: "Checked the diff and relevant regression tests. No issues." });
    },
    async take(...ns) {
      for (const n of ns) h.pulls.get(n)!.labels.push("hold");
      for (const n of ns) await k.enqueue(n);
      await round();
      for (const n of ns) await k.review(n);
      for (const n of ns) h.pulls.get(n)!.labels = [];
    },
    change: (n) => change(t, n),
    reviews: async () => (await db.admin`select 1 from review_tasks where team_id = ${t}`).length,
    async state(n) {
      const { state, lastError } = await change(t, n);
      return lastError === undefined ? state : `${state}: ${lastError}`;
    },
    sides: async () => (await db.admin<{ fixing: boolean }[]>`select (data #>> '{data,fixing}')::boolean as fixing from events where team_id = ${t} and type = 'change.fixing' order by seq`).map((e) => e.fixing),
    toWriter: () => told.filter((x) => x.team === t).map((x) => x.text),
    toLead: async () => (await db.admin<{ text: string | null }[]>`select text from told_leads where team_id = ${t} order by n`).map((r) => r.text ?? ""),
    async dies(there) {
      let on = true;
      const run = (async () => {
        while (on && !there()) {
          time.ms += MIN + 1000;
          await due();
          await one.jobs();
        }
      })();
      // Longer than `until` waits: the step that hangs may be a few rounds away.
      for (let i = 0; i < 2000 && !there(); i++) await Bun.sleep(10);
      on = false;
      if (!there()) throw new Error("the hang never happened");
      await db.admin`delete from leases where team_id = ${t}`;
      return { left: [two], back: () => run };
    },
    sideBySide: async () => void (await db.admin`update project_settings set merge_mode = 'verify_after' where team_id = ${t}`),
  };
  return k;
}
