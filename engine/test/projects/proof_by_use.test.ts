// A bot's "Check changes on screens before merge" switch and the user steps its lead writes into briefs,
// through two instances. The risks this holds: an agent turning the switch on (each run costs, and an order's
// text never reaches a bot's settings), and a hidden step reaching an agent of its order (its `brief_read`, which may
// end up in a PR or commit) or a reviewer. A writer's prompt is ../tasks/launch.test.ts's.
import { turn as leadTurn } from "../leads/turn.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Brief, Change, ProjectGetOutput, ProjectSettingsSetOutput } from "fleetd/contracts";
import type { LeadCallFrame, LeadResultFrame } from "fleetd/hub/lead_calls/types";
import type { Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { answer } from "../../src/leads/calls.ts";
import { memberParts, memberPrompt } from "../../src/train/panel.ts";
import { prompts } from "../../src/leads/prompts.ts";
import { key, mcpClient, project, type TestDb, stopCluster, startTeamPair, asTeam } from "../harness.ts";

const clock = { now: () => Date.UTC(2031, 4, 6, 7, 8, 9) };

type Refused = { refused?: { code: string; message: string; fix?: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let person: Client;
let lead: Client;
const r = { machineId: "m1", projectId: "p1" };

const SECRET = "type 400 characters into the name: the field stops at 200";
const brief: Brief = {
  goal: "Sign in to Claude from Settings › AI",
  why: "The person asked for it.",
  pointers: [],
  constraints: [],
  doneWhen: ["The row shows Connected"],
  steps: [
    { text: "open Settings › AI" },
    { text: " click Sign in on Claude: the row shows Connected " },
    { text: SECRET, hidden: true },
    { text: "quit and reopen the app: the row still shows Connected", hidden: false },
  ],
};

const as = <T>(teamId: string, work: (tx: Tx) => Promise<T>): Promise<T> => asTeam(db, teamId, work);

beforeAll(async () => {
  ({ db, a, one, two } = await startTeamPair({ clock }));
  const ports = [one.httpPort, two.httpPort];
  person = await mcpClient(ports, "a", await key(db, a, "desk", { role: "admin", human: true }));
  lead = await mcpClient(ports, "a", await key(db, a, "lead", { role: "admin" }));
  await project(db, a, "m1", "p1");
  await as(a, (tx) => leadTurn(tx, r, "th-lead", { kind: "background" }));
});
afterAll(() => stopCluster(db, one, two));

const summary = async () => (await person.call<ProjectGetOutput>("project_get", {})).projects?.find((p) => p.projectId === r.projectId);
const kept = async () => (await db.admin<{ v: string | null }[]>`select proof_by_use as v from project_settings where team_id = ${a} and project_id = 'p1'`)[0]?.v ?? null;
const turn = (on: boolean) => person.call<ProjectSettingsSetOutput & Refused>("project_settings_set", { ...r, proofByUse: on });

let ids = 0;
const call = (inst: Instance, threadId: string, c: Record<string, unknown>): Promise<LeadResultFrame> =>
  answer(inst.service, a, "m1", { id: `c${++ids}`, cwd: threadId === "th-lead" ? "/work/p1" : "/home/n/worktrees/x", threadId, call: c as LeadCallFrame["call"] });
const result = (res: LeadResultFrame) => {
  if ("error" in res) throw new Error(`refused: ${res.error.message}`);
  return res.result as Record<string, unknown>;
};

test("only a person turns checks on screens on or off; off is the default and kept as none", async () => {
  expect((await summary())?.proofByUse).toBe(false);
  const refused = await lead.call<Refused>("project_settings_set", { ...r, proofByUse: true });
  expect(refused.refused).toMatchObject({ code: "forbidden", message: "Only a person turns checks on screens on or off." });
  expect(refused.refused?.fix).toContain("Check changes on screens before merge");
  expect(await kept()).toBeNull();

  expect((await turn(true)).refused).toBeUndefined();
  expect((await summary())?.proofByUse).toBe(true);
  expect(Number(await kept())).toBe(1);
  // Unchanged, an agent's call is no change: nothing to refuse. A change is.
  expect((await lead.call<Refused>("project_settings_set", { ...r, proofByUse: true })).refused).toBeUndefined();
  expect((await lead.call<Refused>("project_settings_set", { ...r, proofByUse: false })).refused?.code).toBe("forbidden");

  await turn(false);
  expect((await summary())?.proofByUse).toBe(false);
  expect(await kept()).toBeNull();
  const told = await db.admin<{ summary: string }[]>`select data ->> 'summary' as summary from events where team_id = ${a} and type = 'project.settings' order by seq`;
  expect(told.map((e) => e.summary)).toEqual(["p1's changes are checked on screens before merge", "p1's changes are no longer checked on screens before merge"]);
});

test("a hidden step never reaches its order's agent through brief_read, nor a reviewer", async () => {
  await turn(true);
  const { workstreamId } = result(await call(one, "th-lead", { op: "brief_create", text: "Claude sign-in", brief })) as { workstreamId: string };
  const task = { taskId: "T1", projectRef: r, workstreamId, title: "Claude sign-in", kind: "write", prompt: "go", profile: "opus", state: "running", attempt: 1, createdAt: "2031-05-06T07:00:00.000Z" };
  await as(a, (tx) => tx`insert into tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) values (1, 'm1', 'p1', ${workstreamId}, 'running', 'th-1', ${{ ...task, threadRef: { machineId: "m1", threadId: "th-1" } }}::jsonb)`);

  const read = result(await call(two, "th-1", { op: "brief_read" }));
  expect((read.brief as Brief).steps).toEqual([
    { text: "open Settings › AI" },
    { text: "click Sign in on Claude: the row shows Connected" },
    { text: "quit and reopen the app: the row still shows Connected" },
  ]);
  expect(JSON.stringify(read)).not.toContain("400 characters");

  // What the train hands its reviewers.
  const change = { changeId: "C1", projectRef: r, workstreamId, prUrl: "https://github.com/acme/shop/pull/7", repo: "acme/shop", prNumber: 7, headSha: "abc" } as Change;
  const [parts, set] = await as(a, async (tx) => [await memberParts(tx, change), await prompts(tx).current(r)] as const);
  expect(parts.steps).toHaveLength(3);
  const text = memberPrompt(set, change, { body: "", ...parts });
  expect(text).toContain("A user will try these steps on the PR's build before it merges");
  expect(text).toContain("1. open Settings › AI");
  expect(text).not.toContain("400 characters");
  await turn(false);
});
