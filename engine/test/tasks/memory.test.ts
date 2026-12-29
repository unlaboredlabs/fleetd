// Every agent (writers, reviewers, readers; not screen checks) starts with the same memory core leads read:
// - The order starter's user.md when that person is still active (never another person's if they were removed).
// - When an order has no starter recorded, the sole active person's user.md (or shared user.md when no people exist),
//   or nobody's on a multi-person team.
// - Plus the bot's MEMORY.md.
// - Saved session prompts hide personal memory from other teammates and agent keys via session_prompt_get.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { SessionPromptGetOutput, TaskKind } from "fleetd/contracts";
import { CHECKER_PROMPT } from "fleetd/hub/reviews/screens_rules";
import { gitBlobSha } from "fleetd/hub/prompts/render";
import { CAP_DETACHED, CAP_SYSTEM_PROMPT } from "fleetd/shared/node_link";
import type { SessionCall, SessionLaunch } from "fleetd/shared/sessions";
import { taskMemory } from "../../src/artifacts/memory.ts";
import type { Instance } from "../../src/instance.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { starts } from "../../src/tasks/launch.ts";
import { key, mcpClient, project, type TestDb, stopTeamsCluster, startOne } from "../harness.ts";
import { personKey } from "../artifacts/memory_machine.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, type Machine, online, running, snapshot } from "./machine.ts";

let db: TestDb;
let one: Instance;
const teams: TestTeam[] = [];

beforeAll(async () => {
  clock.at = NOW;
  ({ db, one } = await startOne({ clock }));
});
beforeEach(async () => {
  await one.beat();
});
afterAll(() => stopTeamsCluster(teams, db, one));

const agent = () => (call: SessionCall, m: Machine): Answer => {
  if (call.op === "subscribe") return snapshot(1, [])(call, m);
  if (call.op === "default_branch") return { kind: "default_branch", branch: "main" };
  if (call.op === "launch") return { kind: "launched", summary: running(call.sessionId, call.runId) };
  return undefined;
};

const launches = (m: Machine) => m.calls.filter((call) => call.op === "launch") as (SessionLaunch & { op: "launch" })[];
const live = (t: TestTeam) => until(async () => (await one.service.db.transaction(t.id, (tx) => store.liveSince(tx, "devbox")))?.caughtUp, "the machine caught up");

async function setup(name: string) {
  const t = await fresh(db, name, [one.httpPort], one);
  teams.push(t);
  const order = await project(db, t.id, "devbox", "p1");
  const machine = await online(t, 0, agent(), { capabilities: [CAP_SYSTEM_PROMPT, CAP_DETACHED] });
  await live(t);
  const mem = (machineId: string, projectId: string, personId: string, file: string, text: string) =>
    db.admin`insert into memory_files (team_id, machine_id, project_id, person_id, name, text, updated_ms)
      values (${t.id}, ${machineId}, ${projectId}, ${personId}, ${file}, ${text}, 1000)
      on conflict (team_id, machine_id, project_id, person_id, name) do update set text = excluded.text`;
  const startedBy = (personId: string | null, personName = "Someone") =>
    personId === null
      ? db.admin`update workstreams set data = data - 'startedBy' where team_id = ${t.id} and n = ${Number(order.workstreamId.slice(1))}`
      : db.admin`update workstreams set data = data || ${{ startedBy: { personId, name: personName } }}::jsonb where team_id = ${t.id} and n = ${Number(order.workstreamId.slice(1))}`;
  const launchKind = async (kind: TaskKind, extra: Record<string, unknown> = {}) => {
    const task = await starts(one.service).create(t.id, {
      ...order,
      title: `Task ${kind}`,
      kind,
      prompt: `Do ${kind} work`,
      ...extra,
    });
    const started = await starts(one.service).start(t.id, task.taskId);
    expect(started).toMatchObject({ state: "running" });
    return { task: started!, sent: launches(machine).at(-1)! };
  };
  return { t, order, machine, mem, startedBy, launchKind };
}

test("writers, reviewers, and readers all receive starter user.md and bot MEMORY.md; screen checks receive no memory", async () => {
  const s = await setup("all-kinds");
  try {
    await personKey(db, s.t.id, "p_anaanaan", "Ana", "owner");
    await personKey(db, s.t.id, "p_benbenbe", "Ben", "admin");
    await s.mem("", "", "p_anaanaan", "user.md", "- Use gpt-6.3-astra for hard work\n- [design](design.md)\n");
    await s.mem("", "", "p_anaanaan", "topics/design.md", "- Use blue links\n");
    await s.mem("", "", "p_benbenbe", "user.md", "- Ben private preference\n");
    await s.mem("devbox", "p1", "", "MEMORY.md", "- Run bun test before pushing\n- [ci](ci.md)\n");
    await s.mem("devbox", "p1", "", "ci.md", "- Test on devbox\n");
    await s.startedBy("p_anaanaan", "Ana");

    const expectedMemory = [
      "## Memory",
      "What fleetd remembers about the human and this bot. Follow it.",
      "",
      "### How the human works (user.md)",
      "- Use gpt-6.3-astra for hard work",
      "",
      "design, ci — only your lead can open these topics with memory_read. Use ask_lead if you need one.",
      "",
      "### This bot (MEMORY.md)",
      "- Run bun test before pushing",
    ].join("\n");

    for (const kind of ["write", "review", "read"] as const) {
      const { sent } = await s.launchKind(kind);
      expect(sent.systemPrompt).toContain(expectedMemory);
      expect(sent.systemPrompt).not.toMatch(/\((design|ci)\.md\)|Use blue links|Test on devbox/);
      expect(sent.systemPrompt).not.toContain("Ben private preference");
    }

    // Screen checks get no memory.
    const { sent: screen } = await s.launchKind("review", {
      qa: true,
      prompt: CHECKER_PROMPT,
      pr: "https://github.com/acme/shop/pull/7",
      screens: { start: "scripts/screen-check.sh start" },
    });
    expect(screen.systemPrompt).toBeUndefined();
    expect(screen.prompt).not.toContain("Use gpt-6.3-astra");
    expect(screen.prompt).not.toContain("Run bun test");
  } finally {
    s.machine.node.close();
  }
});

test("a restricted helper sees the topic names without a suggestion to use ask_lead", async () => {
  const s = await setup("helper-topics");
  try {
    await s.mem("devbox", "p1", "", "MEMORY.md", "- [ci](ci.md)\n");
    const { task } = await s.launchKind("write");
    const { sent } = await s.launchKind("read", { helperOf: task.taskId });
    expect(sent.systemPrompt).toContain("ci — only your lead can open these topics with memory_read.");
    expect(sent.systemPrompt?.split("## Memory\n").at(-1)).not.toContain("ask_lead");
  } finally {
    s.machine.node.close();
  }
});

test("removed order starter never falls back to another teammate's user.md; unattributed orders follow solo vs multi-person rules", async () => {
  const s = await setup("privacy-fallback");
  try {
    // Only 1 active person (Ben) + 1 removed person (Ana).
    await db.admin`insert into people (team_id, person_id, name, role, created_ms, removed_ms)
      values (${s.t.id}, 'p_anaanaan', 'Ana', 'owner', 1000, 2000),
             (${s.t.id}, 'p_benbenbe', 'Ben', 'owner', 1500, null)`;
    await s.mem("", "", "p_anaanaan", "user.md", "- Ana removed rule\n");
    await s.mem("", "", "p_benbenbe", "user.md", "- Ben secret rule\n");
    await s.mem("devbox", "p1", "", "MEMORY.md", "- Shared bot rule\n");

    // 1. Order started by removed Ana: taskMemory MUST NOT fall back to Ben's user.md even though Ben is the sole remaining person!
    const removedMem = await one.service.db.transaction(s.t.id, (tx) => taskMemory(tx, s.order.projectRef, "p_anaanaan"));
    expect(removedMem.text).toContain("- Shared bot rule");
    expect(removedMem.text).not.toContain("Ana removed rule");
    expect(removedMem.text).not.toContain("Ben secret rule");
    expect(removedMem.personal).toBeUndefined();

    // 2. Unattributed order on a solo active team (only Ben active): gets Ben's user.md + bot MEMORY.md.
    await s.startedBy(null);
    const soloUnattributed = await s.launchKind("read");
    expect(soloUnattributed.sent.systemPrompt).toContain("- Ben secret rule");
    expect(soloUnattributed.sent.systemPrompt).toContain("- Shared bot rule");

    // 3. Add a second active person (Cara): unattributed order gets bot MEMORY.md only, never Ben's or Cara's user.md.
    await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${s.t.id}, 'p_caracara', 'Cara', 'member', 3000)`;
    await s.mem("", "", "p_caracara", "user.md", "- Cara secret rule\n");
    const multiUnattributed = await s.launchKind("review");
    expect(multiUnattributed.sent.systemPrompt).toContain("- Shared bot rule");
    expect(multiUnattributed.sent.systemPrompt).not.toContain("Ben secret rule");
    expect(multiUnattributed.sent.systemPrompt).not.toContain("Cara secret rule");
  } finally {
    s.machine.node.close();
  }
});

test.each(["with", "without"])("session_prompt_get shows personal memory only to the order starter %s topics", async (mode) => {
  const topics = mode === "with";
  const name = topics ? "task-prompt-topics" : "task-prompt-privacy";
  const s = await setup(name);
  try {
    const anaKey = await personKey(db, s.t.id, "p_anaanaan", "Ana", "owner");
    const benKey = await personKey(db, s.t.id, "p_benbenbe", "Ben", "admin");
    const agentKey = await key(db, s.t.id, "agent", { role: "read" });
    const privateLine = "synthetic personal task preference";
    const sharedLine = "- Shared bot rule for everyone";
    await s.mem("", "", "p_anaanaan", "user.md", `- ${privateLine}\n` + (topics ? "- [private-topic](private-topic.md)\n" : ""));
    await s.mem("devbox", "p1", "", "MEMORY.md", `${sharedLine}\n` + (topics ? "- [ci](ci.md)\n" : ""));
    await s.startedBy("p_anaanaan", "Ana");

    const { task, sent } = await s.launchKind("write");
    const threadId = task.threadRef!.threadId;
    expect(sent.systemPrompt).toContain(privateLine);
    expect(sent.systemPrompt).toContain(sharedLine);

    const ana = await mcpClient([one.httpPort], name, anaKey);
    const ben = await mcpClient([one.httpPort], name, benKey);
    const agentClient = await mcpClient([one.httpPort], name, agentKey);
    const read = async (c: typeof ana) => (await c.call<SessionPromptGetOutput>("session_prompt_get", { machineId: "devbox", threadId })).session;

    const mine = await read(ana);
    expect(mine.text).toContain(sent.systemPrompt!);
    if (topics) expect(mine.text).toContain("private-topic");
    expect(mine.text).toContain(privateLine);
    expect(mine.text).toContain(sharedLine);
    expect(mine.textSha).toBe(gitBlobSha(mine.text));

    for (const viewer of [ben, agentClient]) {
      const shown = await read(viewer);
      expect(shown.text).not.toContain("### How the human works");
      expect(JSON.stringify(shown)).not.toContain("private-topic");
      expect(shown.text).toContain(sharedLine);
      expect(JSON.stringify(shown)).not.toContain(privateLine);
      expect(shown.textSha).toBe(gitBlobSha(shown.text));
      if (topics) expect(shown.text).toContain("\n\nci — only your lead");
    }
  } finally {
    s.machine.node.close();
  }
});
