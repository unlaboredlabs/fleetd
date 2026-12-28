// A person's own memory's tidy on two instances, with fleetd's fake node linked to one of them: the night's
// tidy waits for the night's per-bot refreshes, then starts one session per person on the bot they wrote in last,
// reading their whole memory and only their own words; its calls reach only that person's memory and may merge,
// correct and move detail into a topic (no add-only rule, no bot memory); its end saves one private "Memory refreshed"
// change, which memory_get shows and Undo all takes back byte for byte. A write past a cap lands and starts a
// tidy once the debounce passes. A quiet night is skipped. No `claude` runs.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { MemoryChange, MemoryGetOutput, MemoryUndoOutput } from "fleetd/contracts";
import type { Frame } from "fleetd/fakes/node";
import { CAP_CLAUDE_ACCOUNTS } from "fleetd/hub/claude_accounts/setup";
import { TIDY_DEBOUNCE_MS } from "fleetd/hub/memory/tidy_rules";
import { CAP_ALLOWED_ONLY, CAP_USAGE_TAGS } from "fleetd/shared/node_link";
import { envApply } from "../../src/projects/settings.ts";
import { ensureTick, TICK } from "../../src/artifacts/refresh.ts";
import { add, ensureChat } from "../../src/chat/area.ts";
import type { Instance } from "../../src/instance.ts";
import { instance, mcpClient, project, type TestDb, stopTeamsCluster, startPair } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until, resetBeat } from "../link/fixtures.ts";
import { type Node, node, personKey, work as settle } from "./memory_machine.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];
const p1 = { machineId: "devbox", projectId: "p1" };
const p2 = { machineId: "devbox", projectId: "p2" };
const ROOTS: Record<string, string> = { p1: "/home/dev/shop", p2: "/home/dev/blog" };
const ANA = { personId: "p_anaanaan", name: "Ana" };
const BEN = { personId: "p_benbenbe", name: "Ben" };
/** The night of 2031-05-07, its hour 04:00 UTC. */
const NIGHT = Date.UTC(2031, 4, 7, 4, 0);

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
});
beforeEach(() => resetBeat(one, two));
afterAll(() => stopTeamsCluster(teams, db, one, two));

/** A team with bots p1 and p2 on its `devbox`, Ana and Ben, each with a device calling through `two`. */
async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  await project(db, t.id, "devbox", "p1");
  await project(db, t.id, "devbox", "p2");
  const ana = await mcpClient([two.httpPort], name, await personKey(db, t.id, ANA.personId, ANA.name, "owner"));
  const ben = await mcpClient([two.httpPort], name, await personKey(db, t.id, BEN.personId, BEN.name, "member"));
  await one.service.db.transaction(t.id, (tx) => ensureTick(tx));
  return {
    ...t,
    ana,
    ben,
    /** A person's files, by row name. */
    files: async (personId: string) =>
      (await db.admin<{ name: string; text: string }[]>`
        select name, text from memory_files where team_id = ${t.id} and machine_id = '' and person_id = ${personId} order by name`).map((f) => [f.name, f.text]),
    file: (personId: string, name: string, text: string) =>
      db.admin`insert into memory_files (team_id, machine_id, project_id, person_id, name, text, updated_ms) values (${t.id}, '', '', ${personId}, ${name}, ${text}, 0)`,
    tidy: async (personId: string) =>
      (await db.admin<{ thread_id: string | null; due_ms: string | null; last_run: string | null; items: string }[]>`
        select thread_id, due_ms, last_run, items from memory_tidies where team_id = ${t.id} and person_id = ${personId}`)[0],
    lines: async (r = p2) => {
      const persistent = await db.admin`select 1 from chat_messages where team_id = ${t.id} and project_id = ${r.projectId} and data ->> 'author' = 'system'`;
      expect(persistent).toHaveLength(0);
      expect(await db.admin`select 1 from chat_activity where team_id = ${t.id} and project_id = ${r.projectId} and data ? 'memoryRefreshed'`).toHaveLength(0);
      return (await db.admin<{ data: MemoryChange }[]>`select data from memory_changes where team_id = ${t.id} and project_id = ${r.projectId} order by created_ms`)
        .map((m) => m.data)
        .filter((m) => m.memoryRefreshed !== undefined);
    },
    /** Every bot's per-bot refresh of `night` as done. */
    refreshed: (night: number, ...projects: string[]) =>
      Promise.all(
        projects.map(
          (p) => db.admin`insert into memory_refreshes (team_id, machine_id, project_id, night_ms) values (${t.id}, 'devbox', ${p}, ${night})
            on conflict (team_id, machine_id, project_id) do update set night_ms = excluded.night_ms`,
        ),
      ),
    due: () => db.admin`update jobs set due_at = now() - interval '1 second' where team_id = ${t.id} and (leased_until is null or leased_until < now())
      and kind not in ('tasks.landings', 'tasks.bind', 'tasks.scan')`,
  };
}
type Team = Awaited<ReturnType<typeof a>>;

/** A pass: the team's jobs due, then each instance's round. */
async function pass(t: Team): Promise<void> {
  await t.due();
  await settle(db, one);
  await settle(db, two);
}

/** Says in bot `r`'s chat, as `who`, a second after the line before. */
const say = (t: TestTeam, r: typeof p1, who: typeof ANA | undefined, text: string, author: "human" | "lead" = "human") =>
  one.service.db.transaction(t.id, async (tx) => {
    clock.at += 1_000;
    await ensureChat(tx, clock, r);
    await add(tx, clock, r, { author, text, ...(who ? { person: who } : {}) });
  });

/** A lead call from the session `threadId` in bot `projectId`'s folder, over the machine's own link; its `lead_result`. */
async function leadCall(n: Node, projectId: string, id: string, threadId: string, call: Record<string, unknown>): Promise<Frame> {
  n.m.node.send({ t: "lead_call", id, cwd: ROOTS[projectId] as string, threadId, call });
  return await n.m.node.next((f) => f.t === "lead_result" && f.id === id);
}

const tidies = (n: Node) => n.launches().filter((l) => l.title === "fleetd memory tidy");

test("a quiet night parks the pass until a memory write wakes it across instances", async () => {
  const team = await a("tidy-park");
  const machine = await node(team, 0);
  clock.at = NIGHT + 60_000;
  await team.refreshed(NIGHT, "p1", "p2");
  const timers = () => db.admin`select due_at > now() + interval '55 minutes' as parked, due_at <= now() + interval '1 minute' as soon
    from jobs where team_id = ${team.id} and kind = ${TICK}`;
  await pass(team);
  expect(await timers()).toEqual([{ parked: true, soon: false }]);
  await db.admin`insert into memory_settings (team_id, key, value) values (${team.id}, 'user', 1000)`;
  await team.ana.call("memory_set", { scope: "user", text: `- ${"x".repeat(1000)}\n` });
  await team.ana.call("memory_set", { scope: "user", text: `- ${"y".repeat(1000)}\n` });
  expect(await timers()).toEqual([{ parked: false, soon: true }]);
  clock.at += TIDY_DEBOUNCE_MS + 1_000;
  await pass(team);
  expect(tidies(machine)).toHaveLength(1);
  expect(await timers()).toEqual([{ parked: false, soon: true }]);
});

test("the night's tidy waits for the per-bot refreshes, reads only Ana's words, merges, corrects and moves detail into a topic, and Undo all puts every file back", async () => {
  const t = await a("tidy-night");
  await one.service.db.transaction(t.id, (tx) => envApply(tx, p2, [{ name: "CLIPROXY_USAGE_TAGS", value: "1", bytes: 1 }], [], new Date(NOW).toISOString()));
  const n = await node(t, 0, { capabilities: [CAP_ALLOWED_ONLY, CAP_USAGE_TAGS] });
  const core = "- Prefers short replies\n- Likes short replies\n- Ships on Fridays\n- The phone app: Liquid Glass, native iOS 26, no web look\n";
  await t.file(ANA.personId, "user.md", core);
  await t.file(BEN.personId, "user.md", "- Ben writes in German\n");
  await say(t, p1, BEN, "Ben here: our launch codeword is pelican.");
  await say(t, p1, ANA, "Short replies still, please.");
  await say(t, p2, ANA, "Actually we ship on Mondays now.");
  await say(t, p2, undefined, "Done: Monday it is.", "lead");

  // Half an hour into the night, p1's refresh done and p2's still running: no tidy.
  clock.at = NIGHT + 30 * 60_000;
  await t.refreshed(NIGHT, "p1");
  await db.admin`insert into memory_refreshes (team_id, machine_id, project_id, night_ms, thread_id, started_ms)
    values (${t.id}, 'devbox', 'p2', ${NIGHT}, 'th-refresh', ${clock.at})`;
  await pass(t);
  expect(tidies(n)).toEqual([]);

  // p2's refresh done: Ana's tidy starts on p2, the bot she wrote in last.
  await db.admin`update memory_refreshes set thread_id = null, started_ms = null where team_id = ${t.id} and project_id = 'p2'`;
  await pass(t);
  const [launch, ...more] = tidies(n);
  if (!launch) throw new Error("no tidy launched");
  expect(launch.usageBotId).toBeUndefined();
  expect(launch).toMatchObject({ projectId: "p2", allowedTools: ["mcp__fleetd__memory_read", "mcp__fleetd__remember", "mcp__fleetd__forget"], allowedOnly: true });
  expect(launch.prompt).toContain("tidying Ana's own memory");
  expect(launch.prompt).toContain("- Likes short replies");
  expect(launch.prompt).toContain("Human: Actually we ship on Mondays now.");
  expect(launch.prompt).toContain("Lead: Done: Monday it is.");
  expect(launch.prompt).toContain("Human: Short replies still, please.");
  // Ben's words, and the lead's in a chat Ben wrote in, never reach Ana's tidy.
  expect(launch.prompt).not.toContain("pelican");
  expect(launch.prompt).not.toContain("German");
  // One tidy at a time a pass: Ben's comes on a later one.
  expect(more.filter((l) => l.prompt?.includes("Ana's"))).toEqual([]);

  const s = launch.sessionId;
  const call = (id: string, c: Record<string, unknown>) => leadCall(n, "p2", id, s, c);
  // Merge (not add-only), correct, move detail into a topic.
  expect(await call("c1", { op: "remember", scope: "user", text: "Prefers short replies, every bot", replaces: "Prefers short replies" })).toMatchObject({ result: { op: "remember", file: "user.md" } });
  expect(await call("c2", { op: "forget", scope: "user", entry: "Likes short replies", reason: "duplicate" })).toMatchObject({ result: { op: "forget" } });
  expect(await call("c3", { op: "remember", scope: "user", text: "Ships on Mondays (2031-05-06)", replaces: "Ships on Fridays" })).toHaveProperty("result");
  expect(await call("c4", { op: "remember", scope: "user", topic: "phone", text: "The phone app: Liquid Glass, native iOS 26, no web look" })).toMatchObject({ result: { file: "phone.md" } });
  expect(await call("c5", { op: "forget", scope: "user", entry: "Liquid Glass" })).toHaveProperty("result");
  expect(await call("c6", { op: "memory_read", scope: "user", topic: "phone" })).toMatchObject({ result: { text: "- The phone app: Liquid Glass, native iOS 26, no web look\n" } });
  // A bot's memory and a reserved topic are refused.
  expect(await call("c7", { op: "remember", scope: "project", text: "Not here" })).toHaveProperty("error");
  expect(await call("c8", { op: "remember", scope: "user", topic: "user", text: "Not a topic" })).toHaveProperty("error");

  const after = "- Prefers short replies, every bot\n- Ships on Mondays (2031-05-06)\n- [phone](phone.md)\n";
  expect(await t.files(ANA.personId)).toEqual([
    ["topics/phone.md", "- The phone app: Liquid Glass, native iOS 26, no web look\n"],
    ["user.md", after],
  ]);
  expect(await t.files(BEN.personId)).toEqual([["user.md", "- Ben writes in German\n"]]);
  expect(await t.lines()).toEqual([]);

  n.end(s, launch.runId);
  await until(async () => (await t.events()).some((e) => e.startsWith("thread.completed")), "the session's end");
  await pass(t);
  const [line, ...others] = await t.lines();
  if (!line) throw new Error("no line");
  expect(others).toEqual([]);
  expect(line).toMatchObject({ text: "Memory refreshed: +1 ~2 −2" });
  expect(JSON.parse((await t.tidy(ANA.personId))?.last_run ?? "{}")).toMatchObject({ trigger: "schedule", state: "done", added: 1, replaced: 2, removed: 2 });

  // Ana's Memory page: the core, its topic, and the tidy's line on top. Ben's shows none of it.
  const got = await t.ana.call<MemoryGetOutput>("memory_get", {});
  expect(got.user.text).toBe(after);
  expect(got.userFiles?.map((f) => [f.topic, f.text])).toEqual([["phone", "- The phone app: Liquid Glass, native iOS 26, no web look\n"]]);
  expect(got.tidied?.messageId).toBe(line.messageId);
  const bens = await t.ben.call<MemoryGetOutput>("memory_get", {});
  expect(bens.userFiles).toBeUndefined();
  expect(bens.tidied).toBeUndefined();

  // Only Ana takes it back; Undo all restores her files byte for byte.
  expect((await t.ben.call<{ refused: { code: string } }>("memory_undo", { projectRef: p2, messageId: line.messageId })).refused.code).toBe("forbidden");
  expect(await t.ana.call<MemoryUndoOutput>("memory_undo", { projectRef: p2, messageId: line.messageId })).toEqual({ ok: true });
  expect(await t.files(ANA.personId)).toEqual([["user.md", core]]);
  expect(await t.ana.call<MemoryUndoOutput>("memory_undo", { projectRef: p2, messageId: line.messageId })).toEqual({ ok: true, next: "Already undone." });
});

/** Ana's cap-asked tidy, started on the next pass past the debounce: its launch. */
async function capTidy(t: Team, n: Node) {
  await db.admin`insert into memory_settings (team_id, key, value) values (${t.id}, 'user', 1000) on conflict do nothing`;
  await t.ana.call("memory_set", { scope: "user", text: `- Prefers short replies\n- ${"x".repeat(1000)}\n` });
  clock.at += TIDY_DEBOUNCE_MS + 1_000;
  await pass(t);
  return tidies(n);
}

test("Undo all keeps a write that lands while the tidy's session is starting", async () => {
  const t = await a("tidy-starting");
  const n = await node(t, 0);
  await say(t, p2, ANA, "Short replies, please.");
  await db.admin`insert into memory_settings (team_id, key, value) values (${t.id}, 'user', 1000)`;
  await t.ana.call("memory_set", { scope: "user", text: `- Prefers short replies\n- ${"x".repeat(1000)}\n` });
  clock.at += TIDY_DEBOUNCE_MS + 1_000;
  // One round: the pass claims the tidy, and its launch is a job of its own after it.
  await t.due();
  await one.jobs();
  expect((await t.tidy(ANA.personId))?.thread_id).not.toBeNull();
  expect(tidies(n)).toEqual([]);
  // Ana's write between the claim and the session's start.
  await t.ana.call("memory_set", { scope: "user", topic: "phone", text: "- No web look\n" });
  await settle(db, one);
  await settle(db, two);
  const [launch] = tidies(n);
  if (!launch) throw new Error("no tidy launched");
  expect(await leadCall(n, "p2", "c1", launch.sessionId, { op: "forget", scope: "user", entry: "xxxx" })).toHaveProperty("result");
  n.end(launch.sessionId, launch.runId);
  await until(async () => (await t.events()).some((e) => e.startsWith("thread.completed")), "the session's end");
  await pass(t);
  const [line] = await t.lines();
  if (!line) throw new Error("no line");
  expect(await t.ana.call<MemoryUndoOutput>("memory_undo", { projectRef: p2, messageId: line.messageId })).toEqual({ ok: true });
  const files = Object.fromEntries(await t.files(ANA.personId));
  expect(files["topics/phone.md"]).toBe("- No web look\n");
  expect(files["user.md"]).toBe(`- Prefers short replies\n- ${"x".repeat(1000)}\n- [phone](phone.md)\n`);
});

test("a write from outside the tidy while it runs keeps no snapshot: Undo all goes item by item and keeps that write", async () => {
  const t = await a("tidy-outside");
  const n = await node(t, 0);
  await say(t, p2, ANA, "Short replies, please.");
  const [launch] = await capTidy(t, n);
  if (!launch) throw new Error("no tidy launched");
  expect(await leadCall(n, "p2", "c1", launch.sessionId, { op: "remember", scope: "user", topic: "style", text: "Short replies" })).toHaveProperty("result");
  // The tidy's own write isn't outside it; Ana's edit in the app is.
  expect((await db.admin<{ outside: string }[]>`select outside from memory_tidies where team_id = ${t.id} and person_id = ${ANA.personId}`)[0]?.outside).toBe("0");
  await t.ana.call("memory_set", { scope: "user", topic: "phone", text: "- No web look\n" });
  n.end(launch.sessionId, launch.runId);
  await until(async () => (await t.events()).some((e) => e.startsWith("thread.completed")), "the session's end");
  await pass(t);
  const [line] = await t.lines();
  if (!line) throw new Error("no line");
  expect((await db.admin<{ snapshot: string | null }[]>`select snapshot from memory_refresh_lines where team_id = ${t.id} and message_id = ${line.messageId}`)[0]?.snapshot).toBeNull();
  expect(await t.ana.call<MemoryUndoOutput>("memory_undo", { projectRef: p2, messageId: line.messageId })).toEqual({ ok: true });
  const files = Object.fromEntries(await t.files(ANA.personId));
  expect(files["topics/style.md"]).toBeUndefined();
  expect(files["topics/phone.md"]).toBe("- No web look\n");
  expect(files["user.md"]).toContain("- [phone](phone.md)");
  expect(files["user.md"]).not.toContain("style");
});

test("a person's tidy runs on their own Claude choice, as their import does, never on the workspace's lead login", async () => {
  const t = await a("tidy-account");
  // The team's lead login and Ana's own subscription, both on devbox.
  const sealed = (machineId: string) => ({ connectedAt: "2031-05-06T07:08:09.000Z", sealedOn: [{ machineId, fingerprint: "sha256:00" }] });
  await db.admin`insert into claude_accounts (team_id, account, data) values (${t.id}, 'hub', ${sealed("devbox")}::jsonb), (${t.id}, ${ANA.personId}, ${sealed("devbox")}::jsonb)`;
  const n = await node(t, 0, { capabilities: [CAP_ALLOWED_ONLY, CAP_CLAUDE_ACCOUNTS] });
  await say(t, p2, ANA, "Short replies, please.");
  const [launch] = await capTidy(t, n);
  expect(launch).toMatchObject({ claudeAccount: { kind: "person", personId: ANA.personId } });
});
