// The memory a lead starts with, on two instances: a lead started through either one has its project's MEMORY.md and
// its team's one person's user memory at the end of its system prompt, as the package's own `renderLeadStart`
// puts the hub's memory block there; a team of two people starts its lead with the project's alone, and another
// team's memory never reaches it. The launch is a fake that records it (no node, no `claude`).
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { LeadStartOutput, ProjectRef, SessionPromptGetOutput } from "fleetd/contracts";
import { renderLeadStart } from "fleetd/hub/leads/prompt";
import { gitBlobSha } from "fleetd/hub/prompts/render";
import type { Instance } from "../../src/instance.ts";
import { type LaunchInput, ports, STARTS } from "../../src/leads/ports.ts";
import { prompts } from "../../src/leads/prompts.ts";
import { instance, key, mcpClient, project, type TestDb, team, stopCluster, startPair } from "../harness.ts";
import { personKey } from "./memory_machine.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };

let db: TestDb;
let one: Instance;
let two: Instance;
const launched: { team: string; input: LaunchInput }[] = [];

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
  for (const inst of [one, two]) {
    ports(inst.service).starts = {
      ...STARTS,
      launch: async (_service, teamId, _machineId, input) => {
        launched.push({ team: teamId, input });
        return `th-${launched.length}`;
      },
    };
  }
});
afterAll(() => stopCluster(db, one, two));

/** A team with projects p1 and p2 on m1, its people, and an operator's key calling through `via`. */
async function a(name: string, people: [string, string][], via: Instance) {
  const id = await team(db, name);
  for (const p of ["p1", "p2"]) {
    await project(db, id, "m1", p);
    await db.admin`update projects set data = ${{ machineId: "m1", projectId: p, title: `Project ${p}`, workspaceRoot: `/work/${p}`, kind: "project", repos: [] }}::jsonb
      where team_id = ${id} and project_id = ${p}`;
  }
  for (const [personId, who] of people) await personKey(db, id, personId, who, "owner");
  const agent = await mcpClient([via.httpPort], name, await key(db, id, "agent", { role: "operate" }));
  const file = (machineId: string, projectId: string, personId: string, fileName: string, text: string) =>
    db.admin`insert into memory_files (team_id, machine_id, project_id, person_id, name, text, updated_ms) values (${id}, ${machineId}, ${projectId}, ${personId}, ${fileName}, ${text}, 0)`;
  return { id, agent, file };
}

/** The system prompt the package's `renderLeadStart` makes for `r` with this memory block. */
async function expected(teamId: string, r: ProjectRef, memory: string): Promise<string> {
  return await one.service.db.transaction(teamId, async (tx) =>
    renderLeadStart(await prompts(tx).current(r), r, `Project ${r.projectId}`, await STARTS.models(tx, r), "", memory, await STARTS.people(tx), undefined).system,
  );
}

const started = (teamId: string, projectId: string) => launched.find((l) => l.team === teamId && l.input.projectId === projectId)?.input.systemPrompt;

test("a lead started on either instance ends its system prompt with its project's memory and its one person's", async () => {
  const solo = await a("solo", [["p_anaanaan", "Ana"]], one);
  const elsewhere = await a("solo-other", [["p_zedzedze", "Zed"]], two);
  await solo.file("m1", "p1", "", "MEMORY.md", "- Ship on Fridays\n- [deploys](deploys.md)\n");
  await solo.file("m1", "p1", "", "deploys.md", "- Use the blue host\n");
  await solo.file("", "", "p_anaanaan", "user.md", "- Prefers short answers\n");
  await elsewhere.file("m1", "p1", "", "MEMORY.md", "- Never on Fridays\n");
  await elsewhere.file("", "", "p_zedzedze", "user.md", "- Writes in German\n");

  // p1 through the first instance, p2 through the second.
  const first = await solo.agent.call<LeadStartOutput>("lead_start", { machineId: "m1", projectId: "p1" });
  const second = await (await mcpClient([two.httpPort], "solo", await key(db, solo.id, "agent2", { role: "operate" }))).call<LeadStartOutput>("lead_start", { machineId: "m1", projectId: "p2" });
  expect([first.threadId, second.threadId].every((id) => id !== undefined)).toBe(true);
  expect(launched.filter((l) => l.team === solo.id).map((l) => l.input.projectId)).toEqual(["p1", "p2"]);

  const block = [
    "## Memory",
    "What you remembered in earlier sessions, with `remember`. Open a topic with `memory_read` when its work comes up: scope user for one listed under how the human works.",
    "",
    "### How the human works (user.md)",
    "- Prefers short answers",
    "",
    "### This bot (MEMORY.md)",
    "- Ship on Fridays",
    "- [deploys](deploys.md)",
  ].join("\n");
  expect(started(solo.id, "p1")).toBe(await expected(solo.id, { machineId: "m1", projectId: "p1" }, block));
  // p2 has no MEMORY.md of its own: the person's memory alone. A topic is never in it: the lead reads one with memory_read.
  const personal = ["## Memory", "What you remembered in earlier sessions, with `remember`. Open a topic with `memory_read` when its work comes up: scope user for one listed under how the human works.", "", "### How the human works (user.md)", "- Prefers short answers"].join("\n");
  expect(started(solo.id, "p2")).toBe(await expected(solo.id, { machineId: "m1", projectId: "p2" }, personal));
  expect(started(solo.id, "p1")).not.toContain("German");
  expect(started(solo.id, "p1")).not.toContain("Never on Fridays");
});

test("a saved launch prompt keeps personal memory only for its owner when another person joins", async () => {
  const name = "prompt-history";
  const ownerId = "p_anaanaan";
  const solo = await a(name, [[ownerId, "Ana"]], one);
  const privateLine = "synthetic personal preference";
  // Repeated headings in either file are content, not boundaries.
  const shared = "- Bot note: ### How the human works (user.md)";
  await solo.file("", "", ownerId, "user.md", `- ### This bot (MEMORY.md)\n- ${privateLine}\n- [private-topic](private-topic.md)\n`);
  await solo.file("m1", "p1", "", "MEMORY.md", `${shared}\n`);
  const ref = { machineId: "m1", projectId: "p1" };
  const { threadId } = await solo.agent.call<LeadStartOutput>("lead_start", ref);
  const launch = launched.find((l) => l.team === solo.id)!.input;
  expect(launch.systemPrompt).toContain(privateLine);
  expect(launch.systemPrompt).toContain("- [private-topic](private-topic.md)");
  const owner = await mcpClient([two.httpPort], name, await key(db, solo.id, "desk", { role: "read", human: true, person: ownerId }));
  const other = await mcpClient([two.httpPort], name, await personKey(db, solo.id, "p_benbenbe", "Ben", "admin"));
  const read = async (c: typeof owner, thread = threadId) => (await c.call<SessionPromptGetOutput>("session_prompt_get", { machineId: ref.machineId, threadId: thread })).session;
  const mine = await read(owner);
  expect(mine.text).toBe(`${launch.systemPrompt?.trimEnd()}\n\n${launch.prompt}`);
  expect(mine.textSha).toBe(gitBlobSha(mine.text));
  for (const c of [other, solo.agent]) {
    const shown = await read(c);
    expect(shown.text).toContain(shared);
    expect(JSON.stringify(shown).includes(privateLine)).toBe(false);
    expect(JSON.stringify(shown)).not.toContain("private-topic");
    expect(shown.textSha).toBe(gitBlobSha(shown.text));
  }
  await db.admin`insert into session_prompts (team_id, machine_id, thread_id, project_id, started_at, refs, text_sha, text)
    values (${solo.id}, 'm1', 'legacy', 'p1', ${mine.startedAt}, '[]', ${mine.textSha}, ${mine.text})`;
  for (const view of [null, "not-json", "null", "[]", JSON.stringify({ section: privateLine }), JSON.stringify({ personId: ownerId, section: privateLine, offset: -1 })]) {
    await db.admin`update session_prompts set memory_view = ${view} where team_id = ${solo.id} and thread_id = 'legacy'`;
    for (const c of [owner, other, solo.agent]) {
      const old = await read(c, "legacy");
      expect(old.text).toContain("older prompt");
      expect(old.text).not.toContain(privateLine);
      expect(old.textSha).toBe(gitBlobSha(old.text));
    }
  }
});
