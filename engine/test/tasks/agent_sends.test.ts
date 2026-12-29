// What a team's own machine is told of its bot's custom connections (src/mcp_servers/store.ts `sessionConfig`,
// src/tasks/executor/sessions.ts `send`). On a person's machine the node refuses an agent's send, share, delete or
// payment through a connection added under Custom MCP and hands it to the bot's lead (fleetd's own
// node/lead_only.ts, tested there with Claude, Codex and Gemini agents). It refuses for the connections its hub names
// as asking, at each start of the agent, so the service has to name them: at the agent's launch, while its bot's "Ask me
// before it acts" is Always or When unsure, and with each message to it after, so a setting changed while the
// agent runs reaches it.
// The node is fleetd's fake with sessions (./machine.ts): no `claude` runs.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { McpServer } from "fleetd/contracts";
import type { SessionCall, SessionLaunch } from "fleetd/shared/sessions";
import type { Instance } from "../../src/instance.ts";
import { put as putServer } from "../../src/mcp_servers/store.ts";
import { projectNamed, repos } from "../../src/projects/store.ts";
import { cancel } from "../../src/tasks/cancel.ts";
import { send } from "../../src/tasks/executor/sessions.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { starts } from "../../src/tasks/launch.ts";
import { key, mcpClient, project, type TestDb, startOne, stopCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, type Machine, online, running, snapshot } from "./machine.ts";

type Mode = "ask" | "checker" | "yolo";
const ADA = "p_aaaaaaaa";
const P1 = { machineId: "devbox", projectId: "p1" };

let db: TestDb;
let one: Instance;
let t: TestTeam;
let machine: Machine;
let person: Awaited<ReturnType<typeof mcpClient>>;

/** A connection as a person saves one, for every bot and each of its roles: under Custom MCP unless `more` says whose it is. */
const server = (name: string, more: Partial<McpServer> = {}): McpServer => ({
  scope: { kind: "global" },
  name,
  enabled: true,
  roles: { lead: true, writers: true, reviewers: true },
  transport: { type: "http", url: `https://${name}.example.test/mcp` },
  env: [],
  headers: [],
  updatedAt: new Date(0).toISOString(),
  ...more,
});

/** A node with project p1 on `main`: it starts each session it is asked for and takes each message. */
const node = (call: SessionCall, m: Machine): Answer => {
  if (call.op === "subscribe") return snapshot(1, [])(call, m);
  if (call.op === "default_branch") return { kind: "default_branch", branch: "main" };
  if (call.op === "launch") return { kind: "launched", summary: running(call.sessionId, call.runId) };
  if (call.op === "send") return { kind: "sent", runId: call.runId, queued: false };
  if (call.op === "stop") return { kind: "done" };
  return undefined;
};
const launches = () => machine.calls.filter((call) => call.op === "launch") as (SessionLaunch & { op: "launch" })[];
const sends = () => machine.calls.filter((call) => call.op === "send") as Extract<SessionCall, { op: "send" }>[];
const names = (mcp: SessionLaunch["mcp"]) => mcp?.servers?.map((s) => s.name);
const setting = async (mode: Mode) => expect((await person.call<{ approvals: { mode: string } }>("project_approvals_set", { ...P1, mode })).approvals.mode).toBe(mode);

/**
 * A writer of the bot, started on the team's machine: what its launch said of the bot's servers, and its thread. It is
 * cancelled once started unless `kept`, so the machine has room for the next.
 */
async function writer(title: string, kept = false) {
  const order = await project(db, t.id, "devbox", "p1");
  const task = await starts(one.service).create(t.id, { ...order, title, kind: "write", prompt: `Do this: ${title}` });
  expect(await starts(one.service).start(t.id, task.taskId)).toMatchObject({ state: "running", threadRef: { machineId: "devbox" } });
  const launch = launches().at(-1)!;
  if (!kept) expect(await cancel(one.service, t.id, { projectRef: P1, by: "lead" }, task.taskId)).toMatchObject({ state: "cancelled" });
  return { mcp: launch.mcp, threadId: launch.sessionId };
}
/** Another repo added to the bot, as `project_repo_add` records its clone (src/projects/repos.ts `attachCheckout`):
 * a project of the machine that is no bot, with no setting of its own unless it was a bot once and kept that one's. */
async function added(id: string) {
  const checkout = { machineId: "devbox", projectId: id };
  return one.service.db.transaction(t.id, async (tx) => {
    await projectNamed(tx, checkout, id, `/srv/${id}`, new Date(NOW).toISOString());
    await repos.ensureOwn(tx, checkout, `/srv/${id}`);
    return repos.attach(tx, P1, id, checkout);
  });
}
/** A writer of the bot working in that repo, kept running: what its launch said of the servers, and its thread. */
async function writerIn(repoId: string, title: string) {
  const order = await project(db, t.id, "devbox", "p1");
  const task = await starts(one.service).create(t.id, { ...order, title, kind: "write", prompt: `Do this: ${title}`, repoId });
  expect(await starts(one.service).start(t.id, task.taskId)).toMatchObject({ state: "running", threadRef: { machineId: "devbox" } });
  const launch = launches().at(-1)!;
  return { taskId: task.taskId, projectId: launch.projectId, mcp: launch.mcp, threadId: launch.sessionId };
}
/** A message to the agent, as its lead's or a peer's reaches it: what it said of the bot's servers. */
async function told(threadId: string, text: string) {
  await send(one.service, t.id, { machineId: "devbox", threadId }, text, `${threadId}-${text}`);
  return sends().at(-1)!.mcp;
}

beforeAll(async () => {
  clock.at = NOW;
  ({ db, one } = await startOne({ clock }));
  t = await fresh(db, "acme", [one.httpPort], one);
  await project(db, t.id, "devbox", "p1");
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, ${ADA}, 'Ada', 'owner', 0)`;
  person = await mcpClient([one.httpPort], "acme", await key(db, t.id, "desk", { role: "admin", human: true, person: ADA }));
  machine = await online(t, 0, node);
  await until(async () => (await one.service.db.transaction(t.id, (tx) => store.liveSince(tx, "devbox")))?.caughtUp, "the machine caught up");
}, 60_000);
afterAll(async () => {
  machine?.node.close();
  await t?.stop();
  await stopCluster(db, one);
});

test("with only connections of fleetd's own kinds, a writer's launch names none as asking in any setting, and the setting isn't part of it", async () => {
  await one.service.db.transaction(t.id, (tx) => putServer(tx, server("notion", { integration: {} })));
  for (const mode of ["ask", "checker", "yolo"] as const) {
    await setting(mode);
    expect((await writer(`Notion on ${mode}`)).mcp).toEqual({ userServers: true, servers: [expect.objectContaining({ name: "notion" })] });
  }
});

test("a writer on a person's own machine is launched with its bot's custom connections named as asking on Always and When unsure, and as it always was on Never", async () => {
  await one.service.db.transaction(t.id, async (tx) => {
    await putServer(tx, server("acme"));
    await putServer(tx, server("wiki"));
    // One no bot gets, and one of another bot: neither is a server of this bot's agents, so neither is named.
    await putServer(tx, server("off", { enabled: false }));
    await putServer(tx, server("theirs", { scope: { kind: "project", machineId: "devbox", projectId: "p2" } }));
  });
  for (const mode of ["ask", "checker"] as const) {
    await setting(mode);
    const { mcp } = await writer(`Custom on ${mode}`);
    expect(names(mcp)).toEqual(["acme", "notion", "wiki"]);
    expect(mcp?.asking).toEqual(["acme", "wiki"]);
  }
  await setting("yolo");
  const never = (await writer("Custom on never")).mcp;
  expect(names(never)).toEqual(["acme", "notion", "wiki"]);
  expect(never).not.toHaveProperty("asking");
  // The one word more, and nothing else of the launch's servers, hangs on the setting.
  await setting("ask");
  const { asking, ...rest } = (await writer("Custom on always again")).mcp!;
  expect(asking).toEqual(["acme", "wiki"]);
  expect(rest).toEqual(never!);
});

test("a setting changed while an agent runs reaches its machine with the next message to it, both ways, so it holds from the agent's next start", async () => {
  await setting("yolo");
  const agent = await writer("Started on never", true);
  expect(agent.mcp).not.toHaveProperty("asking");
  expect(await told(agent.threadId, "still never")).toEqual(agent.mcp);
  await setting("ask");
  expect(await told(agent.threadId, "now always")).toEqual({ ...agent.mcp!, asking: ["acme", "wiki"] });
  await setting("checker");
  expect((await told(agent.threadId, "now when unsure"))?.asking).toEqual(["acme", "wiki"]);
  await setting("yolo");
  expect(await told(agent.threadId, "never again")).toEqual(agent.mcp);
  // A connection the person took away in between is gone from what the node is told, too.
  await setting("ask");
  await one.service.db.transaction(t.id, (tx) => putServer(tx, server("wiki", { enabled: false })));
  const last = await told(agent.threadId, "wiki off");
  expect(names(last)).toEqual(["acme", "notion"]);
  expect(last?.asking).toEqual(["acme"]);
});

test("an agent in another repo of its bot follows its bot's setting, at its launch and with each message, never the checkout's", async () => {
  // A clone made for the bot has no setting of its own, which reads as When unsure: the bot on Never stays on Never.
  const shop = await added("shop");
  await setting("yolo");
  const never = await writerIn(shop.repoId, "Shop on never");
  expect(never.projectId).toBe("shop");
  expect(names(never.mcp)).toEqual(["acme", "notion"]);
  expect(never.mcp).not.toHaveProperty("asking");
  expect(await told(never.threadId, "still never")).toEqual(never.mcp);
  // And the bot's change reaches it as it reaches an agent in the bot's own repo.
  await setting("ask");
  expect((await told(never.threadId, "now always"))?.asking).toEqual(["acme"]);
  expect(await cancel(one.service, t.id, { projectRef: P1, by: "lead" }, never.taskId)).toMatchObject({ state: "cancelled" });
  // A folder that was a bot once, on Never, and kept that row: the bot on Always still asks there.
  const old = await added("old");
  await db.admin`insert into project_approvals (team_id, machine_id, project_id, mode) values (${t.id}, 'devbox', 'old', 'yolo')`;
  const always = await writerIn(old.repoId, "Old on always");
  expect(always.projectId).toBe("old");
  expect(always.mcp?.asking).toEqual(["acme"]);
  expect((await told(always.threadId, "still always"))?.asking).toEqual(["acme"]);
  await setting("yolo");
  expect(await told(always.threadId, "now never")).not.toHaveProperty("asking");
  expect(await cancel(one.service, t.id, { projectRef: P1, by: "lead" }, always.taskId)).toMatchObject({ state: "cancelled" });
});

test("a message to a thread that is no task's, a lead's, carries no servers: its own are its launch's", async () => {
  await setting("ask");
  await send(one.service, t.id, { machineId: "devbox", threadId: "th-lead" }, "hello", "lead-1");
  const to = sends().filter((call) => call.sessionId === "th-lead");
  expect(to).toHaveLength(1);
  expect(to[0]).not.toHaveProperty("mcp");
});
