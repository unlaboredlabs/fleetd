// Import memory and the repo's own skills on two instances, with fleetd's fake node linked to one and every
// call made through the other: an import's turn runs on the machine with no tools, its text lands once in the
// caller's own memory (a secret refused, a second import all duplicates), its session is stopped, and one whose
// instance died is stopped by the next pass. A team with no linked machine is refused plainly. Another team's memory
// is never touched. No `claude` runs.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exportTeam } from "../../src/transfer/export.ts";
import { textOf } from "../transfer/kit.ts";
import type { MemoryImportOutput } from "fleetd/contracts";
import { CAP_ALLOWED_ONLY, CAP_USAGE_TAGS } from "fleetd/shared/node_link";
import { envApply } from "../../src/projects/settings.ts";
import type { Instance } from "../../src/instance.ts";
import { instance, key, mcpClient, project, type TestDb, stopTeamsCluster, startPair } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, resetBeat } from "../link/fixtures.ts";
import { node, personKey, work as settle } from "./memory_machine.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];

const REPLY = `Here they are:
\`\`\`json
{"entries": [
  {"kind": "project", "text": "Works on a shop in Lisbon"},
  {"kind": "preference", "text": "[2024-03-01] - Prefers tea over coffee."},
  {"kind": "instruction", "text": "Answer in short\\u0000 sentences"},
  {"kind": "preference", "text": "Uses the token fld_exampletokenaaaa"}
]}
\`\`\``;

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
});
beforeEach(() => resetBeat(one, two));
afterAll(() => stopTeamsCluster(teams, db, one, two));

/** A team of two people with project p1 on its `devbox`; Ana's device calls through the second instance alone. */
async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  await project(db, t.id, "devbox", "p1");
  const ana = await mcpClient([two.httpPort], name, await personKey(db, t.id, "p_anaanaan", "Ana", "owner"));
  await personKey(db, t.id, "p_benbenbe", "Ben", "member");
  return {
    ...t,
    ana,
    memory: async () => (await db.admin<{ person_id: string; text: string }[]>`select person_id, text from memory_files where team_id = ${t.id} order by person_id`).map((f) => [f.person_id, f.text]),
    imports: () => db.admin`select 1 from memory_imports where team_id = ${t.id}`,
    // Not the work scanner's (a machine's binds and its repos' scans): they'd take the round's places for outside jobs.
    due: () => db.admin`update jobs set due_at = now() - interval '1 second' where team_id = ${t.id} and (leased_until is null or leased_until < now())
      and kind not in ('tasks.landings', 'tasks.bind', 'tasks.scan')`,
  };
}

/** The memory jobs due on `via`, every one, and the stops they asked for (./memory_machine.ts). */
const work = (via: Instance) => settle(db, via);

test("personal memory import only borrows a bot's computer", async () => {
  const team = await a("personal-import");
  const ref = { machineId: "devbox", projectId: "p1" };
  await one.service.db.transaction(team.id, (tx) => envApply(tx, ref, [{ name: "CLIPROXY_USAGE_TAGS", value: "1", bytes: 1 }], [], new Date(NOW).toISOString()));
  const machine = await node(team, 0, { reply: REPLY, capabilities: [CAP_ALLOWED_ONLY, CAP_USAGE_TAGS] });
  const result = await team.ana.call<MemoryImportOutput>("memory_import", { text: "I like tea." });
  expect(result.added).toHaveLength(3);
  expect(machine.launches()).toHaveLength(1);
  expect(machine.launches()[0]?.usageBotId).toBeUndefined();
});

test("an import's turn runs on the machine linked to the other instance, and its text lands once in the caller's own memory", async () => {
  const t = await a("imports");
  const other = await a("imports-other");
  // With no machine linked, the import is refused plainly, before anything runs.
  const offline = await other.ana.call<{ refused: { code: string; message: string } }>("memory_import", { text: "I like tea." });
  expect(offline.refused).toMatchObject({ code: "machine_offline", message: "The bots' machine, devbox, is offline or runs a fleetd too old for this." });
  const n = await node(t, 0, { reply: REPLY });
  const theirs = await node(other, 0, { reply: REPLY });
  expect(await t.holder("devbox")).toBe("one");

  // Ben's device operates another machine only: the import borrows no machine he doesn't operate.
  const ben = await mcpClient([two.httpPort], t.name, await key(db, t.id, "ben-laptop", { role: "operate", machines: ["laptop"], human: true, person: "p_benbenbe" }));
  expect(await ben.call<{ refused: { code: string; message: string; fix: string } }>("memory_import", { text: "I like tea." })).toEqual({
    refused: { code: "forbidden", message: "Import memory runs on a bot's machine, and you operate none of this workspace's.", fix: "Ask an owner or admin for Operate on a bot's machine, then try again." },
  });
  expect(n.launches()).toEqual([]);

  const asked = await t.ana.call<MemoryImportOutput>("memory_import", {});
  expect(asked).toMatchObject({ added: [], skipped: [], chars: 0, cap: 16_000, next: "Copy the prompt into your other assistant, then call again with its answer as text." });
  expect(asked.prompt.length).toBeGreaterThan(0);
  expect(n.launches()).toEqual([]);

  const paste = "Ana: I live in Lisbon, I drink tea.";
  const first = await t.ana.call<MemoryImportOutput>("memory_import", { text: paste });
  expect(first.added).toEqual([{ text: "Answer in short sentences" }, { text: "Prefers tea over coffee." }, { text: "Works on a shop in Lisbon" }]);
  expect(first.skipped).toEqual([{ text: "Uses the token [secret]", why: "secret" }]);
  expect(first.next).toBe("Added 3 to your memory.");
  const [launch, ...more] = n.launches();
  if (!launch) throw new Error("no launch");
  expect(more).toEqual([]);
  // A session with no tools at all, its pasted text fenced as data.
  expect(launch).toMatchObject({ projectId: "p1", allowedTools: [], allowedOnly: true, runtimeMode: "approval-required", title: "fleetd memory import" });
  expect(launch.prompt).toContain(paste);
  // Ana's own memory, not the team's shared one nor Ben's.
  expect(await t.memory()).toEqual([["p_anaanaan", "- Answer in short sentences\n- Prefers tea over coffee.\n- Works on a shop in Lisbon\n"]]);
  // The session is the service's while it runs, and stopped once it answered.
  expect((await t.imports()).length).toBe(0);
  await work(two);
  expect(n.stops()).toEqual([launch.sessionId]);

  // The same answer again: every entry is already there.
  const again = await t.ana.call<MemoryImportOutput>("memory_import", { text: paste });
  expect(again.added).toEqual([]);
  expect(again.next).toBe("Nothing new to add: your memory already says it all.");
  expect(await t.memory()).toEqual([["p_anaanaan", "- Answer in short sentences\n- Prefers tea over coffee.\n- Works on a shop in Lisbon\n"]]);

  // The other team's machine has the same name: nothing of this reached it, nor its memory.
  expect(theirs.launches()).toEqual([]);
  expect(await other.memory()).toEqual([]);
});

test("a completed personal import stays out of project, event, transcript and owner export reads", async () => {
  const t = await a("import-visibility");
  const ownerId = "p_zoezoezo";
  const other = await mcpClient([one.httpPort], t.name, await personKey(db, t.id, ownerId, "Zoe", "owner"));
  const marker = "syntheticprivacycheck";
  const reply = JSON.stringify({ entries: [{ kind: "preference", text: marker }] });
  const n = await node(t, 0, { reply });
  const result = await t.ana.call<MemoryImportOutput>("memory_import", { text: marker });
  expect(result.added).toEqual([{ text: marker }]);
  expect(await t.imports()).toHaveLength(0);
  expect(JSON.stringify(await t.ana.call("memory_get", {}))).toContain(marker);
  const projectRef = { machineId: "devbox", projectId: "p1" };
  const ref = { machineId: projectRef.machineId, threadId: n.launches()[0]!.sessionId };
  const chunks: Buffer[] = [];
  await exportTeam(one.service, t.id, async (chunk) => { chunks.push(Buffer.from(chunk)); }, { person: ownerId });
  const file = join(tmpdir(), `memory-${t.id}.tar`);
  await Bun.write(file, Buffer.concat(chunks));
  const copies = {
    memory: await other.call("memory_get", {}),
    events: await other.call("events_list", { projectRef }),
    project: await other.call("project_get", projectRef),
    tail: await other.call("thread_tail", ref),
    exported: await textOf(file),
  };
  expect(Object.entries(copies).filter(([, value]) => JSON.stringify(value).includes(marker)).map(([key]) => key)).toEqual([]);
  for (const result of [copies.tail, await other.call("actions_list", ref), await other.call("agent_work", ref), await other.call("thread_window", { ...ref, itemId: "a1" })]) {
    expect(result).toMatchObject({ refused: { code: "not_found" } });
  }
});
