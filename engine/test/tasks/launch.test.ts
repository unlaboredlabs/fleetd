// A task's launch on a linked machine, with two instances: started through the instance that doesn't hold the
// machine's socket, by both at once, with the machine away, and with an instance killed in the middle of it (the
// one holding the socket, then the one that started it). The node is fleetd's fake with sessions
// (./machine.ts): asked twice for one session it has one, as fleetd's own node does. No `claude` runs.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import { NodeCommandError } from "fleetd/hub/link/commands";
import { branchFor } from "fleetd/hub/tasks/render";
import { CHECKER_PROMPT, CHECKER_TOOLS } from "fleetd/hub/reviews/screens_rules";
import { CAP_CLAUDE_ACCOUNTS, CAP_DETACHED, CAP_MODEL_ACCOUNTS, CAP_OPENCODE, CAP_REPO_ACCESS, CAP_SYSTEM_PROMPT, CAP_USAGE_TAGS, CAP_WORKTREE_SETUP } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { SessionCall, SessionLaunch } from "fleetd/shared/sessions";
import type { Instance } from "../../src/instance.ts";
import { answer, leadOps } from "../../src/leads/calls.ts";
import { agentMessage as peerMessage } from "../../src/leads/dm.ts";
import { START_WAITING_JOB } from "../../src/leads/follow.ts";
import { ports, STARTS } from "../../src/leads/ports.ts";
import { taskMessage as message } from "../../src/leads/steer.ts";
import { links } from "../../src/link/links.ts";
import * as plugs from "../../src/plugs/frame.ts";
import { bindWork, repos } from "../../src/projects/store.ts";
import { envApply } from "../../src/projects/settings.ts";
import { cancel } from "../../src/tasks/cancel.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { launch } from "../../src/tasks/executor/sessions.ts";
import { FLUSH_JOB } from "../../src/tasks/queue/queue.ts";
import { retriesSettled } from "../../src/tasks/retry.ts";
import { seams, starts } from "../../src/tasks/launch.ts";
import { RETRY } from "../../src/tasks/tasks.ts";
import { handIn } from "../../src/train/own.ts";
import { NO_GITHUB } from "../../src/train/host.ts";
import { writerWithoutCi } from "../../src/train/no_ci.ts";
import { waiting } from "../train/standin.ts";
import { byBot, viewing } from "../../src/viewer.ts";
import { deliverSecret } from "../../src/vault/deliver.ts";
import { config, instance, jobsUntil, masterKeyFile, PEER_KEY, project, servingPort, type TestDb, stopTeamsCluster, startPair, beatAll, whole } from "../harness.ts";
import { standIn } from "../stand_in.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, type Machine, online, running, snapshot } from "./machine.ts";

/** A bot's own message, sent past the call that would name the bot. */
const taskMessage: typeof message = (service, team, caller, ...rest) => viewing(byBot(caller.projectRef), () => message(service, team, caller, ...rest));
const agentMessage: typeof peerMessage = (service, team, caller, ...rest) => viewing(byBot(caller.projectRef), () => peerMessage(service, team, caller, ...rest));
let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];

beforeAll(async () => {
  clock.at = NOW;
  ({ db, one, two } = await startPair({ clock }));
});
beforeEach(() => beatAll(one, two));
afterAll(() => stopTeamsCluster(teams, db, one, two));

/** A team of its own with an order of project p1 on its `devbox`, its address in front of each of `ports`. */
async function a(name: string, ports = [one.httpPort, two.httpPort]) {
  const t = await fresh(db, name, ports, one);
  teams.push(t);
  const order = await project(db, t.id, "devbox", "p1");
  return {
    ...t,
    ...order,
    add: (title: string, on: Instance = one) => starts(on.service).create(t.id, { ...order, title, kind: "write", prompt: `Do this: ${title}` }),
    task: async (taskId = "T1") => (await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} and n = ${Number(taskId.slice(1))}`)[0]?.data as Task,
    claims: () => db.admin<{ holder: string; state: string; thread_id: string | null }[]>`select holder, state, thread_id from slot_claims where team_id = ${t.id} order by order_n`,
    // The bot's lead may start warm meanwhile: its lease is not the agent's.
    leases: () => db.admin<{ name: string }[]>`select name from leases where team_id = ${t.id} and name not like 'lead:%'`,
    /** The team's retry jobs nobody has taken, and whether each is due. */
    retries: async () => (await db.admin<{ due: boolean }[]>`select due_at <= now() as due from jobs where team_id = ${t.id} and kind = 'tasks.retry' and leased_until is null order by due_at`).map((job) => job.due),
    /** The wait of the team's next retry is over. */
    due: () => db.admin`update jobs set due_at = now() where team_id = ${t.id} and kind = 'tasks.retry'`,
    /** The look at the team's starts under way is due (its own job, on any instance). */
    startsLooked: () => db.admin`update jobs set due_at = now() where team_id = ${t.id} and kind = 'tasks.starts'`,
    /** Its tasks' lifecycle events, oldest first; a run's start (`task.running`), which comes when the node says it, is left out. */
    taskEvents: async () => (await t.events()).filter((e) => e.startsWith("task.") && !e.startsWith("task.running")),
  };
}

/**
 * The due jobs on `via`, rounds of them until no retry is due, and every start they set off: a round needn't take
 * them all (`jobsUntil`). Not the leads' start of a machine's waiting orders: that job holds its transaction while it
 * opens another, so two teams' at once wait on a connection the test's pooler, with its two, never has.
 */
async function work(via: Instance): Promise<void> {
  const notLeads = () => db.admin`delete from jobs where kind = ${START_WAITING_JOB}`;
  await notLeads();
  await jobsUntil(db, via, [RETRY], async () => {
    await retriesSettled(via.service);
    await notLeads();
  });
}

/**
 * A node with project p1 on `main`. It starts each session it is asked for; with `holds`, it takes that many
 * launches first without a word.
 */
const agent = (holds = 0) => {
  let left = holds;
  return (call: SessionCall, m: Machine): Answer => {
    if (call.op === "subscribe") return snapshot(1, [])(call, m);
    if (call.op === "default_branch") return { kind: "default_branch", branch: "main" };
    if (call.op === "launch") return left-- > 0 ? undefined : { kind: "launched", summary: running(call.sessionId, call.runId) };
    return undefined;
  };
};

const launches = (m: Machine) => m.calls.filter((call) => call.op === "launch") as (SessionLaunch & { op: "launch" })[];
const live = (t: TestTeam, via: Instance) => until(async () => (await whole(via.service.db, t.id, (tx) => store.liveSince(tx, "devbox")))?.caughtUp, "the machine caught up");

/** An instance as a process of its own (./starter.ts), to be killed. */
async function process_(name: string) {
  const c = config(db, name);
  const masterKey = masterKeyFile();
  const child = Bun.spawn(["bun", "--no-env-file", new URL("./starter.ts", import.meta.url).pathname], {
    env: {
      PATH: process.env.PATH ?? "",
      DATABASE_URL: c.databaseUrl,
      DATABASE_DIRECT_URL: c.directUrl,
      PEER_KEY,
      MASTER_KEY_FILE: masterKey.path,
      HTTP_ADDR: "127.0.0.1:0",
      PEER_ADDR: "127.0.0.1:0",
      INSTANCE_NAME: name,
      BASE_DOMAIN: c.baseDomain,
      NOW_MS: String(NOW),
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const port = await servingPort(child.stdout);
  return {
    port,
    start(team: string, taskId: string) {
      child.stdin.write(`${team} ${taskId}\n`);
      child.stdin.flush();
    },
    /** Killed as a host's loss kills it; the others count it dead at their next beat. */
    async kill() {
      child.kill("SIGKILL");
      await child.exited;
      await db.admin`update instances set seen_at = now() - interval '1 minute' where name = ${name}`;
      await Promise.all([one.beat(), two.beat()]);
    },
    remove() {
      child.kill("SIGKILL");
      masterKey.remove();
    },
  };
}

test("a linked writer's first agents and artifact_read wait for the other instance to register its thread", async () => {
  const team = await a("early-reads");
  const machine = await online(team, 0, agent(1));
  const seams = ports(one.service);
  const directory = seams.directory;
  const ops = leadOps(one.service);
  const read = ops.get("artifact_read")!;
  try {
    await live(team, two);
    const task = await team.add("Read the report", two);
    const starting = starts(two.service).start(team.id, task.taskId);
    await until(() => launches(machine).length === 1, "the launch");
    const sent = launches(machine)[0]!;
    const frame = { cwd: "/worktrees/early", threadId: sent.sessionId };
    let misses = 0;
    seams.directory = { agentOf: async (tx, thread) => {
      const found = await directory.agentOf(tx, thread);
      if (!found && thread.threadId === sent.sessionId) misses++;
      return found;
    } };
    ops.set("artifact_read", async (_service, _team, caller) => ({ agent: caller.agent }));
    const agents = answer(one.service, team.id, "devbox", { ...frame, id: "list", call: { op: "task_list" } });
    const report = answer(one.service, team.id, "devbox", { ...frame, id: "read", call: { op: "artifact_read", name: "plan" } });
    await until(() => misses >= 2, "both reads before registration");
    machine.reply(sent, { kind: "launched", summary: running(sent.sessionId, sent.runId) });
    await starting;
    expect(await agents).toMatchObject({ result: { op: "task_list" } });
    expect(await report).toMatchObject({ result: { op: "artifact_read", agent: { kind: "task", taskId: task.taskId } } });
  } finally {
    seams.directory = directory;
    ops.set("artifact_read", read);
    machine.node.close();
  }
}, 15_000);

test("message_agent before first start delivers the queued steers once in the launch prompt, in order", async () => {
  const team = await a("queued-steers");
  const task = await team.add("Write the cart");
  const caller = { projectRef: team.projectRef, by: "lead", agent: { kind: "lead" as const } };
  const first = await taskMessage(one.service, team.id, caller, { taskId: task.taskId, message: "Start with checkout." });
  expect(first.next).toBe("Message queued for delivery when the agent starts.");
  const answer = agent();
  const machine = await online(team, 0, (call, node) => call.op === "default_branch" ? undefined : answer(call, node));
  try {
    await live(team, one);
    const starting = starts(two.service).start(team.id, task.taskId);
    const read = () => machine.calls.find((call) => call.op === "default_branch");
    await until(() => !!read(), "the branch read");
    const second = await taskMessage(one.service, team.id, caller, { taskId: task.taskId, message: "Then cover refunds.", now: true });
    machine.reply(read()!, { kind: "default_branch", branch: "main" });
    expect(await starting).toMatchObject({ state: "running" });
    await starts(one.service).start(team.id, task.taskId);
    expect(launches(machine)).toHaveLength(1);
    const launch = launches(machine)[0]!;
    expect(launch.prompt.match(/Start with checkout\.|Then cover refunds\./g)).toEqual(["Start with checkout.", "Then cover refunds."]);
    expect(launch.steer).toEqual({ id: String(second.steerId), riders: [String(first.steerId)], text: expect.stringContaining("Then cover refunds.") });
    expect(launch.prompt).toEndWith(`\n\n${launch.steer!.text}`);
    expect(await db.admin`select thread_id, run_id, held from steers where team_id = ${team.id}`).toEqual(
      Array(2).fill({ thread_id: launch.sessionId, run_id: launch.runId, held: "0" }),
    );
    expect(await db.admin`select pending_message from tasks where team_id = ${team.id}`).toEqual([{ pending_message: null }]);
    expect(await db.admin`select 1 from queued_writes where team_id = ${team.id}`).toHaveLength(0);
  } finally {
    machine.node.close();
  }
});

test.each(["cancelled", "failed"])("a task %s before first start fails queued lead and peer steers and reports the peer message refused", async (state) => {
  const team = await a(`${state}-steers`);
  const peer = await team.add("Check the cart");
  const task = await team.add("Write the cart");
  const caller = { projectRef: team.projectRef, by: "lead", agent: { kind: "lead" as const } };
  await taskMessage(one.service, team.id, caller, { taskId: task.taskId, message: "Start with checkout." });
  const sent = await agentMessage(two.service, team.id, { ...caller, agent: { kind: "task", taskId: peer.taskId } },
    { op: "agent_message", to: [task.taskId], text: "Use the staging cart." } as never);
  expect(sent.to).toMatchObject([{ outcome: "held" }]);
  if (state === "cancelled") {
    await cancel(two.service, team.id, caller, task.taskId);
    expect(await starts(one.service).start(team.id, task.taskId)).toMatchObject({ state });
  } else {
    const answer = agent();
    const machine = await online(team, 0, (call, node) => call.op === "default_branch" ? { kind: "default_branch" } : answer(call, node));
    try {
      await live(team, one);
      expect(await starts(one.service).start(team.id, task.taskId)).toMatchObject({ state, result: { tail: expect.stringContaining("no repo with a commit") } });
    } finally {
      machine.node.close();
    }
  }
  expect(await db.admin`select pending_message, resumed from tasks where team_id = ${team.id} and n = ${Number(task.taskId.slice(1))}`).toEqual([{ pending_message: null, resumed: null }]);
  expect(await db.admin`select held, stage from steers where team_id = ${team.id}`).toEqual(Array(2).fill({ held: "0", stage: "failed" }));
  const detail = state === "cancelled" ? `${task.taskId} was cancelled.` : `${task.taskId} failed to start.`;
  expect(await db.admin`select outcome, detail from agent_message_to where team_id = ${team.id}`).toEqual([{ outcome: "refused", detail }]);
});

test("a writer cancelled during an unanswered branch read does not launch when the retry succeeds", async () => {
  const team = await a("cancel-read");
  const answer = agent();
  const machine = await online(team, 0, (call, node) => call.op === "default_branch" ? undefined : answer(call, node));
  const reads = () => machine.calls.filter((call) => call.op === "default_branch");
  const timings = executors(one.service).timings;
  const original = timings.readMs;
  try {
    await live(team, one);
    timings.readMs = 100;
    const task = await team.add("Write the cart");
    const starting = starts(one.service).start(team.id, task.taskId);
    await until(() => reads().length > 0, "the first branch read");
    expect(await cancel(one.service, team.id, { projectRef: team.projectRef, by: "lead" }, task.taskId)).toMatchObject({ state: "cancelled" });
    await until(() => reads().length > 1, "the branch read retry");
    machine.reply(reads()[1]!, { kind: "default_branch", branch: "main" });
    expect(await starting).toMatchObject({ state: "cancelled" });
    expect(launches(machine)).toHaveLength(0);
  } finally {
    timings.readMs = original;
    machine.node.close();
  }
});

test("the instance that started a task is killed in the middle of its launch: the task stays queued, and the job launches it again as soon as that instance is counted dead", async () => {
  const killed = await process_("starter");
  try {
    const t = await a("starter", [one.httpPort]);
    // The first launch is never answered: whoever asked is gone.
    const node = agent(1);
    const m = await online(t, 0, (call, on) => (call.op === "send" ? { kind: "sent", runId: call.runId, queued: false } : node(call, on)));
    await live(t, one);
    const task = await t.add("Survive the starter");
    const caller = { projectRef: t.projectRef, by: "lead", agent: { kind: "lead" as const } };
    const early = await taskMessage(one.service, t.id, caller, { taskId: task.taskId, message: "Check the cart." });
    killed.start(t.id, task.taskId);
    await until(() => launches(m).length === 1, "the launch");
    await killed.kill();
    const late = await taskMessage(one.service, t.id, caller, { taskId: task.taskId, message: "Now check refunds." });
    // What it left: the task queued, its slot taken and the start's lease, nothing of an outcome.
    expect(await t.task()).toMatchObject({ state: "queued" });
    expect([await t.claims(), await t.leases()]).toEqual([[{ holder: "T1", state: "held", thread_id: null }], [{ name: "start:T1" }]]);

    // The dead one's lease has two minutes to go, and the queue's next round one: neither is waited for. The machine is
    // asked for the session it was asked for.
    await t.startsLooked();
    await jobsUntil(db, one, ["tasks.starts"]);
    await work(one);
    // The bot's lead may start warm meanwhile: that launch is not the agent's.
    const [first, second, ...more] = launches(m).filter((call) => call.role !== "lead");
    expect([second?.sessionId, second?.runId, more]).toEqual([first?.sessionId, first?.runId, []]);
    expect(first?.prompt).toContain("Check the cart.");
    expect(second?.prompt).toEqual(first?.prompt);
    expect(first?.steer?.id).toBe(String(early.steerId));
    expect(second?.steer).toEqual(first?.steer);
    // What came while it was gone follows as a message of its own, once.
    await until(async () => {
      await jobsUntil(db, one, [FLUSH_JOB]);
      return m.calls.some((call) => call.op === "send");
    }, "the later message");
    const sent = m.calls.flatMap((call) => (call.op === "send" ? [call] : []));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.steer?.id).toBe(String(late.steerId));
    expect(sent[0]?.text).toContain("Now check refunds.");
    expect(sent[0]?.text).not.toContain("Check the cart.");
    expect(await t.task()).toMatchObject({ state: "running", attempt: 1, threadRef: { machineId: "devbox", threadId: first?.sessionId } });
    expect([await t.claims(), await t.leases()]).toEqual([[{ holder: "T1", state: "held", thread_id: first?.sessionId ?? null }], []]);
    expect(await t.taskEvents()).toEqual(["task.started: T1 started (high): Survive the starter"]);
    m.node.close();
  } finally {
    killed.remove();
  }
});

test("a writer with a direct change keeps backups paused on a fresh session even in a PR repo", async () => {
  const team = await a("handed-in");
  const machine = await online(team, 0, agent(), { capabilities: [CAP_SYSTEM_PROMPT] });
  try {
    await live(team, one);
    const task = await team.add("Already submitted");
    const branch = branchFor(undefined, task.taskId, task.title);
    await whole(one.service.db, team.id, async tx => {
      await bindWork(tx, team.projectRef, { repoKey: "github.com/acme/app", base: "main" }, NOW);
      await repos.ensureOwn(tx, team.projectRef);
      await tx`update tasks set data = data || ${{ branch }}::jsonb where data ->> 'taskId' = ${task.taskId}`;
      await handIn(tx, { repo: "acme/app", branch, base: "main", title: task.title, body: "Ready", taskId: task.taskId, draft: false }, NOW);
    });
    expect(await starts(one.service).start(team.id, task.taskId)).toMatchObject({ state: "running" });
    expect(launches(machine).at(-1)?.workspace).toMatchObject({ type: "worktree", branch, stopAutoPush: true });
  } finally {
    machine.node.close();
  }
});

for (const ci of ["absent", "present", "unreadable", "late"]) {
  test(`the first and next writers get the repo's test rules when CI is ${ci}`, async () => {
    const team = await a(`writer-ci-${ci}`);
    const machine = await online(team, 0, agent(), { capabilities: [CAP_SYSTEM_PROMPT] });
    const ports = seams(one.service);
    const original = ports.train;
    const slow = Promise.withResolvers<void>();
    const reads: string[][] = [];
    ports.train = {
      ...NO_GITHUB, ...waiting,
      required: async (_service, id, repo, base) => {
        reads.push([id, repo, base]);
        if (ci === "late") await slow.promise;
        if (ci === "absent") await new Promise((resolve) => setTimeout(resolve, 200));
        return { names: [], complete: ci !== "unreadable" };
      },
      workflowFiles: ci === "present" ? waiting.workflowFiles : async () => [],
    };
    const start = async (title: string, noCi: boolean) => {
      const task = await team.add(title);
      expect(await starts(one.service).start(team.id, task.taskId)).toMatchObject({ state: "running" });
      const rules = launches(machine).at(-1)!.systemPrompt!;
      expect(rules.includes("No CI runs on this repo, so nothing else runs its tests")).toBe(noCi);
      expect(rules.includes("search for existing tests that import, call, or exercise")).toBe(noCi);
      expect(rules.includes("The full test suite is CI's work")).toBe(!noCi);
      expect(rules.includes("If no CI runs on this repo, nothing else runs its tests")).toBe(!noCi);
    };
    try {
      await live(team, one);
      await whole(one.service.db, team.id, async (tx) => {
        await bindWork(tx, team.projectRef, { repoKey: "github.com/acme/app", base: "main" }, NOW);
        await repos.ensureOwn(tx, team.projectRef);
      });
      await start("Cold launch", ci === "absent");
      if (ci === "late") {
        // A read that outlasts the first launch still serves the next writer.
        slow.resolve();
        await writerWithoutCi(ports.train, one.service, team.id, "acme/app", "main");
      }
      await start("Next launch", ci === "absent" || ci === "late");
      expect(reads).toEqual([[team.id, "acme/app", "main"]]);
    } finally {
      slow.resolve();
      ports.train = original;
      machine.node.close();
    }
  });
}

const usageTags = (team: TestTeam, projectId: string, setting: { value: string } | { fingerprint: string }) =>
  whole(one.service.db, team.id, (tx) => envApply(tx, { machineId: "devbox", projectId }, [{ name: "CLIPROXY_USAGE_TAGS", bytes: 1, ...setting }], [], new Date(NOW).toISOString()));

test("only the canonical bot's plain opt-in tags its lead and writers, never a shared checkout's", async () => {
  const team = await a("usage-tags");
  const other = await project(db, team.id, "devbox", "p2");
  const machine = await online(team, 0, agent(), { capabilities: [CAP_USAGE_TAGS] });
  try {
    await live(team, two);
    const input = { projectId: "p2", prompt: "Check the cart", profile: "high", runtimeMode: "full-access" } as const;
    const writer = (clientRequestId: string) => launch(two.service, team.id, "devbox", { ...input, clientRequestId }, { isTask: true, usageProjectRef: team.projectRef, role: "worker" });
    await usageTags(team, "p2", { value: "1" });
    await writer("other-only");
    await usageTags(team, "p1", { value: "0" });
    await writer("off");
    await usageTags(team, "p1", { fingerprint: "secret" });
    await writer("secret");
    await usageTags(team, "p1", { value: "1" });
    await writer("tagged");
    await STARTS.launch(two.service, team.id, "devbox", { ...input, clientRequestId: "lead" }, "lead", other.projectRef);
    expect(launches(machine).map((call) => call.usageBotId)).toEqual([undefined, undefined, undefined, "p1", "p2"]);
  } finally {
    machine.node.close();
  }
});

test("a node without usage tags still runs other bots but cannot silently start a tagged session", async () => {
  const team = await a("usage-update");
  const machine = await online(team, 0, agent());
  try {
    await live(team, one);
    const input = { projectId: "p1", prompt: "Check the cart", profile: "high", runtimeMode: "full-access" } as const;
    await launch(one.service, team.id, "devbox", { ...input, clientRequestId: "off" });
    await usageTags(team, "p1", { value: "1" });
    await expect(launch(one.service, team.id, "devbox", { ...input, clientRequestId: "on" })).rejects.toThrow("usage tags");
    expect(launches(machine)).toHaveLength(1);
    expect(launches(machine)[0]).not.toHaveProperty("usageBotId");
  } finally {
    machine.node.close();
  }
});

test("a tagged launch cannot cross to an older link that takes over before dispatch", async () => {
  const team = await a("usage-reconnect");
  const machine = await online(team, 0, agent(), { capabilities: [CAP_USAGE_TAGS] });
  let replacement: Machine | undefined;
  try {
    await live(team, two);
    await usageTags(team, "p1", { value: "1" });
    const input = { projectId: "p1", prompt: "Check the cart", profile: "high", runtimeMode: "full-access", clientRequestId: "replaced" } as const;
    const beforeDispatch = async () => {
      replacement = await online(team, 1, agent(), { key: machine.node.key });
      await until(async () => (await team.holder("devbox")) === "two", "the replacement link took over");
      await live(team, two);
    };
    await expect(launch(two.service, team.id, "devbox", input, { beforeDispatch })).rejects.toMatchObject({ kind: "not_connected" });
    expect(launches(machine)).toHaveLength(0);
    expect(launches(replacement!)).toHaveLength(0);
  } finally {
    machine.node.close();
    replacement?.node.close();
  }
});

test("a linked launch tried again keeps the account it was launched on", async () => {
  const team = await a("account-replay");
  const machine = await online(team, 0, agent(), { capabilities: [CAP_CLAUDE_ACCOUNTS] });
  try {
    await live(team, two);
    await team.add("Same launch");
    await whole(one.service.db, team.id, async (tx) => {
      await tx`insert into people (person_id, name, role, created_ms) values ('p_owneraaa','Bo','owner',1), ('p_admin','Jo','admin',2)`;
      await tx`insert into claude_accounts (account, data) values ('p_owneraaa', '{"sealedOn":[{"machineId":"devbox"}]}')`;
    });
    const input = { projectId: "p1", prompt: "Same launch", profile: "high", runtimeMode: "full-access", clientRequestId: "same" } as const;
    await launch(one.service, team.id, "devbox", input, { isTask: true, claudeAccount: { kind: "person", personId: "p_owneraaa" } });
    await whole(one.service.db, team.id, (tx) => tx`insert into claude_accounts (account, data) values ('hub', '{"sealedOn":[{"machineId":"devbox"}]}')`);
    await expect(launch(two.service, team.id, "devbox", input, { isTask: true, claudeAccount: { kind: "hub" } })).rejects.toThrow("account");
    expect(launches(machine)).toHaveLength(1);
  } finally {
    machine.node.close();
  }
});

test("a writer waits by name for the starter's plan, then starts on it and not the owner's", async () => {
  const team = await a("missing-plan");
  const machine = await online(team, 0, agent(), { capabilities: [CAP_CLAUDE_ACCOUNTS] });
  await live(team, one);
  await whole(one.service.db, team.id, async tx => {
    await tx`insert into people (person_id, name, role, created_ms) values ('p_owneraaa','Ada','owner',0), ('p_memberbb','Bo','member',1)`;
    await tx`update workstreams set data = data || '{"startedBy":{"personId":"p_memberbb","name":"Bo"}}'::jsonb`;
    await tx`insert into claude_accounts (account, data) values ('p_owneraaa', '{"sealedOn":[{"machineId":"devbox"}]}')`;
  });
  const task = await team.add("Fix checkout");
  expect(await starts(one.service).start(team.id, task.taskId)).toMatchObject({ state: "queued", queuedReason: "Waiting for Bo's Claude accounts: none is connected." });
  expect(launches(machine)).toHaveLength(0);
  await whole(two.service.db, team.id, tx => tx`insert into claude_accounts (account, data) values ('p_memberbb', '{"sealedOn":[{"machineId":"devbox"}]}')`);
  await starts(two.service).start(team.id, task.taskId);
  expect(launches(machine)).toMatchObject([{ claudeAccount: { kind: "person", personId: "p_memberbb" } }]);
});

test("a queued writer whose starter leaves ends, told that they are no longer on the workspace", async () => {
  const team = await a("removed-starter");
  const machine = await online(team, 0, agent(), { capabilities: [CAP_CLAUDE_ACCOUNTS] });
  await live(team, one);
  await whole(one.service.db, team.id, async (tx) => {
    await tx`insert into people (person_id, name, role, created_ms) values ('p_owneraaa','Ada','owner',0), ('p_memberbb','Bo','member',1)`;
    await tx`update workstreams set data = data || '{"startedBy":{"personId":"p_memberbb","name":"Bo"}}'::jsonb`;
    await tx`insert into claude_accounts (account, data) values ('p_owneraaa', '{"sealedOn":[{"machineId":"devbox"}]}'), ('p_memberbb', '{"sealedOn":[{"machineId":"devbox"}]}')`;
  });
  const task = await team.add("Fix checkout");
  await db.admin`update people set removed_ms = 2 where team_id = ${team.id} and person_id = 'p_memberbb'`;
  await db.admin`delete from claude_accounts where team_id = ${team.id} and account = 'p_memberbb'`;
  expect(await starts(one.service).start(team.id, task.taskId)).toMatchObject({ state: "failed", result: { tail: expect.stringContaining("no longer on this workspace") } });
  expect(launches(machine)).toEqual([]);
});

test("an order on Gemini whose starter's own Google sign-in is only on fleetd's computers is refused on the team's machine, never run on its own sign-in", async () => {
  const t = await a("google-there");
  const m = await online(t, 0, agent());
  await live(t, one);
  await whole(one.service.db, t.id, async (tx) => {
    const { seed } = await import("../../src/projects/profiles.ts");
    await seed(tx, clock);
    await tx`insert into profiles (name, model, effort, is_default, set_at) values ('second', 'gemini-4-neon', 'high', 0, ${new Date(NOW).toISOString()})`;
  });
  // Bo started the order and runs on Bo's own sign-in, which only fleetd's computers hold.
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, 'p_owneraaa', 'Ada', 'owner', 0), (${t.id}, 'p_memberbb', 'Bo', 'member', 1)`;
  await db.admin`update workstreams set data = data || ${{ startedBy: { personId: "p_memberbb", name: "Bo" } }}::jsonb where team_id = ${t.id} and n = ${Number(t.workstreamId.slice(1))}`;
  const data = { connectedAt: new Date(NOW).toISOString(), plan: "Google AI Pro", sealedOn: [{ machineId: "hosted", fingerprint: "ab12" }] };
  await db.admin`insert into model_accounts (team_id, provider, account, data) values (${t.id}, 'google', 'p_memberbb', ${data}::jsonb)`;
  await db.admin`insert into model_choices (team_id, provider, person_id, choice) values (${t.id}, 'google', 'p_memberbb', 'subscription')`;

  const task = await starts(one.service).create(t.id, { projectRef: t.projectRef, workstreamId: t.workstreamId, title: "Ask Gemini", kind: "write", prompt: "Do this: ask Gemini", profile: "second" });
  const started = await starts(one.service).start(t.id, task.taskId).catch((e: unknown) => e);
  expect(launches(m)).toEqual([]);
  expect((await t.task(task.taskId))?.state).not.toBe("running");
  expect(JSON.stringify(started)).toContain("Google");
  m.node.close();
});

test("an agent on an endpoint's model starts on a linked machine that runs OpenCode and holds its key, and on no other", async () => {
  const t = await a("endpoint");
  const old = await online(t, 0, agent());
  await live(t, one);
  const id = "k3f9x2ab";
  const model = `@${id}/acme/kimi-k3`;
  const at = new Date(NOW).toISOString();
  await whole(one.service.db, t.id, async (tx) => {
    const { seed } = await import("../../src/projects/profiles.ts");
    await seed(tx, clock);
    await tx`insert into profiles (name, model, effort, is_default, set_at) values ('kimi', ${model}, 'high', 0, ${at})`;
    await tx`insert into ai_connections (id, name, address, kinds, key_header, has_key, tested_at, created_at, updated_at, updated_by) values (${id}, 'Acme', 'https://ai.acme.example/v1', '["chat"]', 'bearer', 1, ${at}, ${at}, ${at}, '{}')`;
    await tx`insert into ai_connection_models (connection_id, id, facts, enabled, updated_at) values (${id}, 'acme/kimi-k3', ${JSON.stringify({ kind: "chat", context: 200_000, efforts: ["low", "high"] })}, 1, ${at})`;
  });
  const start = async (on: Instance) => {
    const task = await starts(one.service).create(t.id, { projectRef: t.projectRef, workstreamId: t.workstreamId, title: "Ask Kimi", kind: "write", prompt: "Do this: ask Kimi", profile: "kimi" });
    return JSON.stringify(await starts(on.service).start(t.id, task.taskId).catch((e: unknown) => String(e)));
  };
  expect(await start(one)).toContain("devbox doesn't have the key of Acme yet");
  await db.admin`update ai_connections set sealed_on = ${JSON.stringify([{ machineId: "devbox", fingerprint: "ab12" }])} where team_id = ${t.id}`;
  expect(await start(one)).toContain("OpenCode");
  expect(launches(old)).toEqual([]);

  const m = await online(t, 1, agent(), { key: old.node.key, capabilities: [CAP_OPENCODE] });
  await live(t, two);
  await start(two);
  // The old link may still have been the machine's at that start, which then waits for the next.
  const launched = (n: number) => until(async () => {
    await t.due();
    await work(two);
    return launches(m)[n];
  }, "its launch");
  const call = await launched(0);
  expect(call).toMatchObject({ model, effort: "high", connection: { id, name: "Acme", address: "https://ai.acme.example/v1", kind: "chat", keyHeader: "bearer", reach: "public", model: { id: "acme/kimi-k3", context: 200_000 } } });
  expect(call).not.toHaveProperty("claudeAccount");
  expect(call).not.toHaveProperty("modelAccount");
  // The machine itself checks what the address resolves to, by the workspace's tailnet as it is at each launch.
  const address = "https://gpu.acme-net.ts.net/v1";
  await db.admin`update ai_connections set address = ${address} where team_id = ${t.id}`;
  await start(two);
  expect(await launched(1)).toMatchObject({ connection: { address, reach: "public" } });
  // Which tailnet is the workspace's isn't known: nothing on one starts, by its address or by its name.
  const move = (to: string) => db.admin`update ai_connections set address = ${to} where team_id = ${t.id}`;
  let seen: Awaited<ReturnType<typeof plugs.tailnetSeen>> = { state: { status: "off" }, suffix: undefined };
  using _ = standIn(plugs, "tailnetSeen", async () => seen);
  const shown = (state: { status: string }, suffix?: string) => void (seen = { state, suffix } as typeof seen);
  const unknown = "Acme is on a tailnet, and fleetd doesn't know which one is this workspace's.";
  const direct = "http://100.64.0.2:8000/v1";
  const reach = () => whole(two.service.db, t.id, async (tx) => {
    const { launchConnection } = await import("../../src/projects/connections.ts");
    const on = (await launchConnection(tx, model, "devbox"))!;
    return "message" in on ? on.message : on.reach;
  });
  // A machine's own address, its network's and a cloud's metadata are never fine for a team of the cloud's.
  for (const own of ["http://127.0.0.1:11434/v1", "http://192.168.1.20:8000/v1", "http://169.254.169.254/v1"]) {
    await move(own);
    expect([own, await reach()]).toEqual([own, "public"]);
  }
  await move(direct);
  expect(await start(two)).toContain(unknown);
  for (const status of ["starting", "login", "approve", "failed", "connected"]) {
    shown({ status });
    for (const to of [direct, address]) {
      await move(to);
      expect([status, to, await reach()]).toEqual([status, to, unknown]);
    }
  }
  // Known, it goes along, also while the gateway itself is down: the machine is on that tailnet all the same.
  for (const status of ["failed", "login", "connected"]) {
    shown({ status }, "acme-net.ts.net");
    for (const to of [direct, address]) {
      await move(to);
      expect([status, to, await reach()]).toEqual([status, to, { tailnet: "acme-net.ts.net" }]);
    }
  }
  await start(two);
  expect(await launched(2)).toMatchObject({ connection: { address, reach: { tailnet: "acme-net.ts.net" } } });
  old.node.close();
  m.node.close();
});

test("a link that drops while a start reads what it needs is a machine that is away, on fleetd's computers too, and one that answers nothing isn't", async () => {
  const over = links(one.service);
  const { request } = over;
  try {
    for (const machineId of ["devbox", RUNNER_ID]) {
      const fails = (reason: "lost" | "no_reply") => {
        over.request = () => Promise.reject(new NodeCommandError(machineId, reason, "the link dropped while the command ran"));
        return executors(one.service).launchRead("a-team", machineId, { op: "default_branch", projectId: "p1" }).catch((error: unknown) => error);
      };
      expect([machineId, await fails("lost")]).toMatchObject([machineId, { kind: "not_connected" }]);
      expect([machineId, await fails("no_reply")]).toMatchObject([machineId, { kind: "node_failed" }]);
    }
  } finally {
    over.request = request;
  }
});

test.each(["offline", "lost"])("a writer waits for GitHub token delivery and starts once it succeeds: %s", async (reason) => {
  const team = await a(`token-${reason}`);
  const machine = await online(team, 0, agent());
  let replacement: Machine | undefined;
  await live(team, one);
  const ports = seams(one.service);
  const original = ports.githubToken;
  try {
    machine.node.ws.addEventListener("message", (event) => {
      if (JSON.parse(event.data as string).t === "secret_deliver") machine.node.close();
    });
    ports.githubToken = async (service, id, ref, order) => {
      if (reason === "offline") throw new NodeCommandError("devbox", "offline", "devbox's node is offline");
      await deliverSecret(service, id, "devbox", { sink: `order:devbox:${order}`, sealed: "fixture", secretKey: "github.token", envName: "GH_TOKEN", projectId: ref.projectId });
      return undefined;
    };
    const task = await team.add("Push a fix");
    await taskMessage(one.service, team.id, { projectRef: team.projectRef, by: "lead", agent: { kind: "lead" } }, { taskId: task.taskId, message: "Check the cart." });
    expect(await starts(one.service).start(team.id, task.taskId)).toMatchObject({ state: "queued", queuedReason: "machine devbox is offline" });
    expect(launches(machine)).toHaveLength(0);
    ports.githubToken = async () => undefined;
    if (reason === "lost") {
      replacement = await online(team, 0, agent(), { key: machine.node.key });
      await live(team, one);
    }
    await team.due();
    await work(one);
    expect((await team.task()).state).toBe("running");
    expect(launches(replacement ?? machine)).toHaveLength(1);
    expect(launches(replacement ?? machine)[0]?.prompt).toContain("Check the cart.");
  } finally {
    Object.assign(ports, { githubToken: original });
    replacement?.node.close();
    machine.node.close();
  }
});

test("an agent that only reads or reviews is handed a token that only reads and launched as one that reads its order's read tokens; a writer never, nor anyone on a machine that keeps one token an order", async () => {
  const s = seams(one.service);
  const had = s.githubToken;
  const asked: string[] = [];
  s.githubToken = async (_service, _team, _r, _order, _repo, writer, _on, access) => {
    asked.push(`${writer ? "writer" : "reader"} ${access}`);
    return undefined;
  };
  const machines: Machine[] = [];
  try {
    for (const [name, capabilities, tokens, launched] of [
      ["read-access", [CAP_REPO_ACCESS, CAP_DETACHED], ["reader read", "reader read", "writer write"], ["read", "read", undefined]],
      ["one-token", [CAP_DETACHED], ["reader write", "reader write", "writer write"], [undefined, undefined, undefined]],
    ] as const) {
      const t = await a(name);
      const m = await online(t, 0, agent(), { capabilities: [...capabilities] });
      machines.push(m);
      await live(t, one);
      asked.length = 0;
      for (const kind of ["read", "review", "write"] as const) {
        const task = await starts(one.service).create(t.id, { projectRef: t.projectRef, workstreamId: t.workstreamId, title: `A ${kind} of the cart`, kind, prompt: "Look at the cart.", ...(kind === "review" ? { pr: "https://github.com/acme/shop/pull/7" } : {}) });
        await starts(one.service).start(t.id, task.taskId);
      }
      expect(asked).toEqual([...tokens]);
      expect(launches(m).map((l) => l.repoAccess)).toEqual([...launched]);
      expect(launches(m).every((l) => l.orderId === t.workstreamId)).toBe(true);
    }
  } finally {
    Object.assign(s, { githubToken: had });
    for (const m of machines) m.node.close();
  }
});

test.each(["claude", "google"])("a machine whose link goes while an agent's %s account is looked up holds the start; the agent starts once the machine is back", async (provider) => {
  const t = await a(`gone-${provider}`);
  const capabilities = [provider === "claude" ? CAP_CLAUDE_ACCOUNTS : CAP_MODEL_ACCOUNTS];
  const m = await online(t, 0, agent(), { capabilities });
  let back: Machine | undefined;
  await live(t, one);
  const data = { connectedAt: new Date(NOW).toISOString(), plan: "Google AI Pro", sealedOn: [{ machineId: "devbox", fingerprint: "ab12" }] };
  await whole(one.service.db, t.id, async (tx) => {
    const { seed } = await import("../../src/projects/profiles.ts");
    await seed(tx, clock);
    await tx`insert into profiles (name, model, effort, is_default, set_at) values ('second', 'gemini-4-neon', 'high', 0, ${new Date(NOW).toISOString()})`;
  });
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, 'p_owneraaa', 'Ada', 'owner', 0)`;
  await db.admin`update workstreams set data = data || ${{ startedBy: { personId: "p_owneraaa", name: "Ada" } }}::jsonb where team_id = ${t.id}`;
  if (provider === "claude") await db.admin`insert into claude_accounts (team_id, account, data) values (${t.id}, 'p_owneraaa', ${data}::jsonb)`;
  else {
    await db.admin`insert into model_accounts (team_id, provider, account, data) values (${t.id}, 'google', 'p_owneraaa', ${data}::jsonb)`;
    await db.admin`insert into model_choices (team_id, provider, person_id, choice) values (${t.id}, 'google', 'p_owneraaa', 'subscription')`;
  }
  // The server holding the machine goes after the start found the machine linked, before its account is read.
  const s = seams(one.service);
  const had = { claude: s.claudeAccount, token: s.githubToken };
  const goes = async () => {
    m.node.close();
    await until(async () => (await t.holder("devbox")) === undefined, "the link is gone");
  };
  s.claudeAccount = async (...args) => (await goes(), had.claude?.(...args));
  if (provider === "google") s.githubToken = async () => (await goes(), undefined);
  try {
    const task = await starts(one.service).create(t.id, { projectRef: t.projectRef, workstreamId: t.workstreamId, title: "Survive", kind: "write", prompt: "Do this: survive", ...(provider === "google" ? { profile: "second" } : {}) });
    expect(await starts(one.service).start(t.id, task.taskId)).toMatchObject({ state: "queued", queuedReason: "machine devbox is offline" });
    expect(launches(m)).toEqual([]);
    Object.assign(s, { claudeAccount: had.claude, githubToken: had.token });
    back = await online(t, 0, agent(), { key: m.node.key, capabilities });
    await live(t, one);
    await t.due();
    await work(one);
    expect(await t.task()).toMatchObject({ state: "running", attempt: 1 });
    expect(launches(back)).toHaveLength(1);
  } finally {
    Object.assign(s, { claudeAccount: had.claude, githubToken: had.token });
    back?.node.close();
    m.node.close();
  }
});

test("a writer's GitHub token is handed over while its branch prefix is still read, and a token refused still fails the start with no session", async () => {
  const t = await a("token-refused");
  const m = await online(t, 0, agent());
  await live(t, one);
  const s = seams(one.service);
  const had = { prefix: s.branchPrefix, token: s.githubToken };
  let read!: (prefix: string | undefined) => void;
  s.branchPrefix = () => new Promise((resolve) => (read = resolve));
  let asked = false;
  s.githubToken = async () => {
    asked = true;
    throw new Error("GitHub is down");
  };
  try {
    const task = await t.add("Push a fix");
    const started = starts(one.service).start(t.id, task.taskId);
    // The token is asked for before the branch prefix is read: the two go at once, and its refusal waits for the rest.
    await until(() => asked, "the token asked for");
    expect(launches(m)).toEqual([]);
    read(undefined);
    expect(await started).toMatchObject({ state: "failed", result: { tail: "Could not start: The order's GitHub token couldn't be handed over: GitHub is down." } });
    // Nothing started on the machine's own login.
    expect(launches(m)).toEqual([]);
  } finally {
    Object.assign(s, { branchPrefix: had.prefix, githubToken: had.token });
    m.node.close();
  }
});

test("a check on screens gets its steps, hidden ones too, and nothing of its order; its four tools, its app, its build after setup, and no GitHub token on a team's machine", async () => {
  const t = await a("screens");
  const steps = [{ text: "open Settings › AI" }, { text: "type 400 characters into the name", hidden: true }];
  const brief = { goal: "Sign in to Claude", why: "The person asked for it.", pointers: [], constraints: ["never touch billing"], doneWhen: ["The row shows Connected"], steps };
  await db.admin`update workstreams set data = data || ${{ brief }}::jsonb where team_id = ${t.id} and n = ${Number(t.workstreamId.slice(1))}`;
  await usageTags(t, "p1", { value: "1" });
  const m = await online(t, 0, agent(), { capabilities: [CAP_WORKTREE_SETUP, CAP_DETACHED, CAP_USAGE_TAGS] });
  await live(t, one);
  const s = seams(one.service);
  const had = { setup: s.setup, token: s.githubToken };
  s.setup = async () => ({ commands: ["pnpm install"] });
  let asked = false;
  s.githubToken = async () => {
    asked = true;
    return undefined;
  };
  const check = (on: boolean) => starts(one.service).create(t.id, { projectRef: t.projectRef, workstreamId: t.workstreamId, title: "Check PR #7 on screens", kind: "review", qa: true, prompt: CHECKER_PROMPT, pr: "https://github.com/acme/shop/pull/7", ...(on ? { screens: { start: "scripts/screen-check.sh start", build: "scripts/screen-check.sh build" } } : {}) });
  const proof = (on: boolean) =>
    db.admin`insert into project_settings (team_id, machine_id, project_id, proof_by_use) values (${t.id}, 'devbox', 'p1', ${on ? 1 : null})
      on conflict (team_id, machine_id, project_id) do update set proof_by_use = excluded.proof_by_use`;
  try {
    await proof(true);
    await starts(one.service).start(t.id, (await check(true)).taskId);
    const [launch] = launches(m);
    expect(launch?.prompt).toBe(`${CHECKER_PROMPT}\n\nThe steps:\n1. open Settings › AI\n2. type 400 characters into the name`);
    expect(launch?.systemPrompt).toBeUndefined();
    expect(launch?.prompt).not.toContain("never touch billing");
    expect(launch).toMatchObject({ usageBotId: "p1", allowedTools: CHECKER_TOOLS, allowedOnly: true, desktopStart: "scripts/screen-check.sh start" });
    expect(launch?.setup?.commands).toEqual(["pnpm install", "scripts/screen-check.sh build"]);
    expect(asked).toBe(false);

    // Its bot no longer checks changes on screens: no step goes, and it is told to say it couldn't run.
    await proof(false);
    await starts(one.service).start(t.id, (await check(true)).taskId);
    expect(launches(m)[1]?.prompt).toEndWith(`The steps: the order has none now. Record "Couldn't run it: the order has no steps" and stop.`);
    // A review that is no check keeps the repo's setup alone and its tools.
    await starts(one.service).start(t.id, (await check(false)).taskId);
    const plain = launches(m)[2];
    expect(plain?.setup?.commands).toEqual(["pnpm install"]);
    expect(plain?.desktopStart).toBeUndefined();
    expect(plain?.allowedOnly).toBeFalsy();
  } finally {
    Object.assign(s, { setup: had.setup, githubToken: had.token });
    m.node.close();
  }
});
