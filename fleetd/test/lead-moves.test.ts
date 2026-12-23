// A self-hosted bot keeps working after its lead moves to another machine: the lead starts agents there, the agents
// waiting for the old machine follow at once, a repo with no remote is never swapped for an empty one, and a copy that
// fails is tried again or on the next machine.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chat } from "../src/hub/chat/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { found } from "../src/hub/executor/sessions.ts";
import { type LeadCall, leadCalls } from "../src/hub/lead_calls/index.ts";
import { leads } from "../src/hub/leads/index.ts";
import { LEAD_MOVE_AFTER_MS } from "../src/hub/leads/placement.ts";
import { readWorkstream, threadMachineOf } from "../src/hub/leads/records.ts";
import { wire as wireLeads } from "../src/hub/leads/wiring.ts";
import { link } from "../src/hub/link/index.ts";
import { dropMovedCopies } from "../src/hub/project_lead/erase.ts";
import { clones } from "../src/hub/projects/add.ts";
import * as repos from "../src/hub/repos/store.ts";
import { slots } from "../src/hub/slots/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { registerLeadCalls } from "../src/hub/tasks/calls.ts";
import { Tasks } from "../src/hub/tasks/index.ts";
import { bindWith } from "../src/hub/work/bind.ts";
import type { ProjectRef } from "../src/shared/contracts.ts";
import { newCallId } from "../src/shared/lead_once.ts";
import { CAP_FOLDER_MAKE, CAP_ISOLATED, CAP_LAUNCH_AHEAD, CAP_REPOS } from "../src/shared/node_link.ts";
import type { SessionCall, SessionReplyFrame } from "../src/shared/sessions.ts";
import { FakePorts, GIB, until } from "./tasks-kit.ts";
import { AT, key, kit, workstream } from "./work-kit.ts";

const REMOTE = "ssh://git@git.lab.invalid/acme/shop.git";
const admin = key("admin", { human: true });
const CAPS = [CAP_REPOS, CAP_FOLDER_MAKE, CAP_LAUNCH_AHEAD, CAP_ISOLATED];

const toolRules = found.toolRules;
let ended: (() => void)[] = [];
beforeEach(() => (found.toolRules = async () => ({ allow: [], deny: [] })));
afterEach(() => {
  found.toolRules = toolRules;
  for (const end of ended) end();
  ended = [];
});

/** A hub with linked machines, each a node that answers as fleetd's does. Clones onto a machine in `broken` fail. */
async function hubWith(...machines: string[]) {
  const k = kit();
  ended.push(() => k.hub.shutdown.abort());
  clones(k.hub);
  wireLeads(k.hub);
  const ex = executors(k.hub);
  const calls: { machine: string; call: SessionCall }[] = [];
  const broken = new Set<string>();
  /** What `repo_inspect` says of the folder a bot is added from. */
  let remote: string | undefined;
  let linkId = 0;
  let seq = 1;

  const attach = async (id: string) => {
    const event = (e: unknown) => ex.handleFrame(id, { t: "machine_event", seq: ++seq, at: AT, event: e as never });
    const answer = (call: SessionCall): SessionReplyFrame["result"] => {
      switch (call.op) {
        case "repo_scan":
          return { ok: { kind: "repos", cloneRoot: `/home/me/${id}/src`, repos: [], projectsRoot: `/home/me/${id}/projects` } };
        case "folder_make":
          return { ok: { kind: "folder", path: call.path } };
        case "repo_inspect":
          return { ok: { kind: "repo_facts", exists: true, isGit: true, defaultBranch: "main", workflowFiles: [], ...(remote ? { remote } : {}) } };
        case "repo_clone":
          return broken.has(id)
            ? { err: { code: "git", message: `repository '${call.url}' does not exist` } }
            : { ok: { kind: "repo_facts", exists: true, isGit: true, defaultBranch: "main", workflowFiles: [], remote: call.url } };
        case "project_upsert":
          event({ type: "project_upserted", projectId: call.projectId, title: call.title, workspaceRoot: call.workspaceRoot, updatedAt: AT });
          return { ok: { kind: "done" } };
        case "launch": {
          const summary = {
            sessionId: call.sessionId!, projectId: call.projectId, profile: "default", model: call.model ?? "claude-sonnet-4-6", effort: call.effort ?? "medium",
            title: call.title ?? "Lead", status: "idle" as const, runtimeMode: call.runtimeMode, createdAt: AT, updatedAt: AT, lastProgressAt: AT,
          };
          event({ type: "session_updated", session: summary });
          return { ok: { kind: "launched", summary } } as never;
        }
        case "default_branch":
          return { ok: { kind: "default_branch", branch: "main" } };
        default:
          return { ok: { kind: "done" } };
      }
    };
    store(k.hub).machineUpsert({ machineId: id, name: id, nodeVersion: "1", status: "online", lastSeenAt: AT });
    leads(k.hub).noteMachineOnline(id);
    ex.attach(id, {
      linkId: ++linkId,
      send(frame) {
        if (frame.call.op !== "subscribe") calls.push({ machine: id, call: frame.call });
        queueMicrotask(() => ex.handleFrame(id, { t: "session_reply", id: frame.id, result: answer(frame.call) }));
      },
    });
    await ex.awaitLive(id);
    (link(k.hub) as unknown as { capabilities: Map<string, Set<string>> }).capabilities.set(id, new Set(CAPS));
  };
  for (const m of machines) await attach(m);

  const rowOf = async (bot: ProjectRef) => (await k.ok(admin, "status_get", { projectRef: bot })).row as Record<string, string | undefined>;
  return {
    ...k,
    attach,
    broken,
    calls,
    /** A bot added from a git folder on `machine`, with its lead running there. */
    async bot(machine: string, title: string, origin?: string): Promise<ProjectRef> {
      remote = origin;
      const added = await k.ok(admin, "project_add", { machineId: machine, path: `/home/me/${machine}/code/${title}`, title, intro: false });
      const bot = { machineId: machine, projectId: added.projectId as string };
      await leads(k.hub).start(bot);
      return bot;
    },
    /** `machine` drops off and stays away past the wait before its leads move. */
    async lose(machine: string) {
      ex.detach(machine);
      store(k.hub).machineSetStatus(machine, "offline", AT);
      leads(k.hub).noteMachineOffline(machine, k.clock.now());
      k.clock.ms += LEAD_MOVE_AFTER_MS;
      return leads(k.hub).checkFailover();
    },
    later(ms: number) {
      k.clock.ms += ms;
      return leads(k.hub).checkFailover();
    },
    leadOn: (bot: ProjectRef) => threadMachineOf(leads(k.hub).records.leadGet(bot)!),
    rowOf,
    say: async (bot: ProjectRef, text: string) => (await k.ok(admin, "chat_send", { projectRef: bot, text, clientRequestId: crypto.randomUUID() })).leadWaiting as string | undefined,
    clonesOn: (machine: string) => calls.filter((c) => c.machine === machine && c.call.op === "repo_clone").length,
    bots: () => store(k.hub).projectsShown().map((p) => `${p.title}@${p.machineId}`).sort(),
  };
}

type Lab = Awaited<ReturnType<typeof hubWith>>;

/** The hub's agents on fake ports, and the lead's own `task_spawn` as its machine's node forwards it. */
function agentsOf(k: Lab, bot: ProjectRef) {
  const ports = new FakePorts();
  ports.connected = new Set(store(k.hub).machinesList().filter((m) => m.status !== "offline").map((m) => m.machineId));
  ports.workstreamOf = (id) => readWorkstream(k.hub.db.conn, id);
  for (const m of ports.connected) slots(k.hub).observeMachine(m, m, { cpus: 16, load1: 0.5, memTotalBytes: 32 * GIB });
  const tasks = k.hub.area("tasks", () => new Tasks(k.hub, ports));
  registerLeadCalls(k.hub);
  const { workstreamId } = workstream(k.hub, bot, "Report");
  k.hub.db.conn.query("UPDATE workstreams SET data = json_set(data, '$.source.text', 'Report')").run();
  const spawn = (title: string) => {
    const lead = leads(k.hub).records.leadGet(bot)!;
    const machine = threadMachineOf(lead);
    const call = { op: "task_spawn", kind: "read", workstreamId, title, prompt: `${title}, please` } as LeadCall;
    return leadCalls(k.hub).answer(machine, {
      id: crypto.randomUUID(), callId: newCallId(1, crypto.randomUUID()), cwd: store(k.hub).workspaceRootOn(bot, machine)!, call, threadId: lead.threadId,
    });
  };
  const named = (title: string) => tasks.list({ projectRef: bot, limit: 10 }).find((t) => t.title === title);
  return { ports, tasks, spawn, named };
}

/** What a hub from before this fix kept of a moved bot: its copy on `machine`, stored as a bot of its own. */
function asDuplicate(k: Lab, bot: ProjectRef, machine: string): ProjectRef {
  const s = store(k.hub);
  const { nodeProjectId, workspaceRoot } = s.checkoutGet(bot, machine)!;
  const dup = { machineId: machine, projectId: nodeProjectId };
  k.hub.db.conn.query("DELETE FROM project_checkouts WHERE run_machine_id = ? AND node_project_id = ?").run(machine, nodeProjectId);
  s.projectsUpsertMany(machine, [{ ...s.projectGet(bot)!, ...dup, workspaceRoot }]);
  s.checkoutUpsert(bot, machine, nodeProjectId, workspaceRoot);
  return dup;
}

test("a moved lead's next request for an agent starts one on its new machine, and its copy is no bot of its own", async () => {
  const k = await hubWith("box-a", "box-b");
  const bot = await k.bot("box-a", "shop", REMOTE);
  expect(await k.lose("box-a")).toBe(1);
  expect(k.leadOn(bot)).toBe("box-b");
  expect(k.bots()).toEqual(["shop@box-a"]);

  const { ports, spawn, named } = agentsOf(k, bot);
  expect(await spawn("Count")).toMatchObject({ result: { op: "task_spawn" } });
  await until(() => named("Count")?.state === "running");
  expect(ports.launches.map((l) => l.machineId)).toEqual(["box-b"]);
});

test("a hub that already holds the copy as a bot: its lead works, and the empty copy leaves the bot list", async () => {
  const k = await hubWith("box-a", "box-b");
  const bot = await k.bot("box-a", "shop", REMOTE);
  await k.lose("box-a");
  const dup = asDuplicate(k, bot, "box-b");
  expect(k.bots()).toEqual(["shop@box-a", "shop@box-b"]);

  // The lead works before anything is cleaned up, too.
  const { spawn } = agentsOf(k, bot);
  expect(await spawn("Before")).toMatchObject({ result: { op: "task_spawn" } });

  // The moved lead's sessions are listed under the copy's ids: they stay.
  const lead = leads(k.hub).records.leadGet(bot)!;
  k.hub.db.conn.query("INSERT INTO threads (machine_id, thread_id, project_id, last_progress_at, data) VALUES ('box-b', 'lead-turns', ?, ?, '{}')").run(dup.projectId, AT);
  // A night passed since: the refresh of its memory was skipped, as for every quiet bot.
  k.hub.db.conn.query("INSERT INTO memory_refreshes (machine_id, project_id, watermark, night_ms, items) VALUES (?, ?, 0, 1, '[]')").run(dup.machineId, dup.projectId);
  expect(dropMovedCopies(k.hub)).toBe(1);
  expect(k.bots()).toEqual(["shop@box-a"]);
  expect(leads(k.hub).records.leadGet(bot)).toEqual(lead);
  expect(store(k.hub).threadGet({ machineId: "box-b", threadId: "lead-turns" })).toBeDefined();
  expect(await spawn("After")).toMatchObject({ result: { op: "task_spawn" } });
  // The node still reports the copy with every reconnect: it stays the bot's.
  store(k.hub).projectsUpsertMany("box-b", [{ ...store(k.hub).projectGet(bot)!, ...dup, workspaceRoot: store(k.hub).workspaceRootOn(bot, "box-b")! }]);
  expect(k.bots()).toEqual(["shop@box-a"]);
});

test.each([
  ["a message", (k: Lab, r: ProjectRef): void => void k.hub.db.conn.query("INSERT INTO chat_messages (machine_id, project_id, seq, created_ms, data) VALUES (?, ?, 1, 1, '{}')").run(r.machineId, r.projectId)],
  ["an order", (k: Lab, r: ProjectRef): void => void workstream(k.hub, r, "Its own")],
  ["a file", (k: Lab, r: ProjectRef): void => void k.hub.db.conn.query("INSERT INTO attachments (sha256, name, mime, bytes, by, created_ms, project) VALUES ('aa', 'a.txt', 'text/plain', 1, 'desk', 1, ?)").run(`${r.machineId}/${r.projectId}`)],
  ["a setting", (k: Lab, r: ProjectRef): void => void k.hub.db.conn.query("INSERT INTO project_settings (machine_id, project_id, simple_mode) VALUES (?, ?, 1)").run(r.machineId, r.projectId)],
] as const)("a copy stored as a bot that has %s of its own stays, and the moved lead works beside it", async (_, use) => {
  const k = await hubWith("box-a", "box-b");
  const bot = await k.bot("box-a", "shop", REMOTE);
  await k.lose("box-a");
  use(k, asDuplicate(k, bot, "box-b"));
  expect(dropMovedCopies(k.hub)).toBe(0);
  expect(k.bots()).toEqual(["shop@box-a", "shop@box-b"]);
  expect(await agentsOf(k, bot).spawn("Count")).toMatchObject({ result: { op: "task_spawn" } });
});

test("agents waiting for the offline machine start on the new one as soon as the lead has moved", async () => {
  const k = await hubWith("box-a", "box-b");
  const bot = await k.bot("box-a", "shop", REMOTE);
  const { ports, spawn, named } = agentsOf(k, bot);
  ports.connected.delete("box-a");
  await spawn("Count");
  expect(named("Count")).toMatchObject({ state: "queued", queuedReason: "machine box-a is offline" });

  // Nothing else runs the queue here: no sweep, no event of another machine.
  await k.lose("box-a");
  await until(() => named("Count")?.state === "running");
  expect(ports.launches.map((l) => l.machineId)).toEqual(["box-b"]);
});

test("a bot whose repo has no remote waits for its machine, and says so", async () => {
  const k = await hubWith("box-a", "box-b");
  const bot = await k.bot("box-a", "local");
  expect(await k.lose("box-a")).toBe(0);
  expect(k.leadOn(bot)).toBe("box-a");
  expect(k.calls.filter((c) => c.machine === "box-b")).toEqual([]);

  const why = "box-a is offline and this bot's code is only there, as its repo has no remote";
  expect(await k.rowOf(bot)).toMatchObject({ state: "blocked", blockedReason: why, blockedFix: "open_machine" });
  expect(await k.say(bot, "hello")).toStartWith(`${why}, so your message waits`);
  expect(k.calls.filter((c) => c.machine === "box-b")).toEqual([]);

  await k.attach("box-a");
  expect((await k.rowOf(bot)).blockedReason).toBeUndefined();
});

test("a new bot whose repo has no remote starts on the machine that has it, not on the first one", async () => {
  const k = await hubWith("box-a", "box-b");
  const bot = await k.bot("box-b", "local");
  expect(k.leadOn(bot)).toBe("box-b");
  expect(k.calls.filter((c) => c.machine === "box-a")).toEqual([]);
});

test("a remote read when its work is bound counts, for a bot added before fleetd kept it", async () => {
  const k = await hubWith("box-a", "box-b");
  const bot = await k.bot("box-a", "shop", REMOTE);
  k.hub.db.conn.query("UPDATE repos SET remote_url = NULL").run();
  const git = async (_m: string, _cwd: string, args: string[]) =>
    args[0] === "config" ? { code: 0, out: `${REMOTE}\n` } : { code: 0, out: "origin/main\n" };
  await bindWith(k.hub, { git }, bot, "/home/me/box-a/code/shop");
  expect(repos.remotesOf(k.hub.db.conn, bot)[0]?.remoteUrl).toBe(REMOTE);
  expect(await k.lose("box-a")).toBe(1);
});

test("a copy that fails goes to the next machine at once", async () => {
  const k = await hubWith("box-a", "box-b", "box-c");
  const bot = await k.bot("box-a", "shop", REMOTE);
  k.broken.add("box-b");
  expect(await k.lose("box-a")).toBe(1);
  expect(k.leadOn(bot)).toBe("box-c");
  expect(k.bots()).toEqual(["shop@box-a"]);
});

test("a copy that fails everywhere is tried again with a growing pause, says why, and brings the waiting message", async () => {
  const k = await hubWith("box-a", "box-b");
  const bot = await k.bot("box-a", "shop", REMOTE);
  k.broken.add("box-b");
  expect(await k.lose("box-a")).toBe(0);
  expect(k.leadOn(bot)).toBe("box-a");

  const row = await k.rowOf(bot);
  expect(row).toMatchObject({ state: "blocked", blockedFix: "open_machine" });
  expect(row.blockedReason).toStartWith("box-a is offline and moving this bot to box-b failed: repository ");
  expect(row.blockedReason).toContain("does not exist");
  const waits = await k.say(bot, "Still there?");
  expect(waits).toStartWith("box-a is offline and moving this bot to box-b failed, so your message waits");
  expect(waits).toContain("does not exist");

  // Neither the 15-second sweep nor a message tries again before the pause is over, and each pause is longer.
  const tries: number[] = [];
  for (let s = 0, before = k.clonesOn("box-b"); s <= 600; s += 15) {
    await k.later(15_000);
    if (k.clonesOn("box-b") > before) tries.push(s);
    before = k.clonesOn("box-b");
  }
  expect(tries.length).toBeGreaterThan(2);
  const gaps = tries.slice(1).map((at, i) => at - tries[i]!);
  expect(gaps.every((g, i) => i === 0 || g > gaps[i - 1]!)).toBe(true);

  k.broken.clear();
  expect(await k.later(3_600_000)).toBe(1);
  expect(k.leadOn(bot)).toBe("box-b");
  expect((await k.rowOf(bot)).blockedReason).toBeUndefined();
  expect(chat(k.hub).held(bot)).toEqual([]);
  expect(k.calls.some((c) => c.machine === "box-b" && c.call.op === "launch")).toBe(true);
});

test("a failed copy is tried again as soon as the machine it was for reconnects", async () => {
  const k = await hubWith("box-a", "box-b");
  const bot = await k.bot("box-a", "shop", REMOTE);
  k.broken.add("box-b");
  await k.lose("box-a");
  k.broken.clear();
  expect(await k.later(1_000)).toBe(0);
  executors(k.hub).detach("box-b");
  await k.attach("box-b");
  expect(await k.later(0)).toBe(1);
  expect(k.leadOn(bot)).toBe("box-b");
});
