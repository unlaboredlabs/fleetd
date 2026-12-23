// A self-hosted bot keeps working after its lead moves to another machine: the lead starts agents there, the agents
// waiting for the old machine follow at once, a repo with no remote is never swapped for an empty one, and a copy that
// fails is tried again or on the next machine.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chat } from "../src/hub/chat/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { found } from "../src/hub/executor/sessions.ts";
import { type LeadCall, leadCalls } from "../src/hub/lead_calls/index.ts";
import { leads } from "../src/hub/leads/index.ts";
import { LEAD_MOVE_AFTER_MS } from "../src/hub/leads/placement.ts";
import { readWorkstream, threadMachineOf } from "../src/hub/leads/records.ts";
import { syncBotFolder } from "../src/hub/leads/sync.ts";
import { wire as wireLeads } from "../src/hub/leads/wiring.ts";
import { link } from "../src/hub/link/index.ts";
import { dropMovedCopies } from "../src/hub/project_lead/erase.ts";
import { clones } from "../src/hub/projects/add.ts";
import * as repos from "../src/hub/repos/store.ts";
import { slots } from "../src/hub/slots/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { registerLeadCalls } from "../src/hub/tasks/calls.ts";
import { Tasks } from "../src/hub/tasks/index.ts";
import { bindWith, nodeGit } from "../src/hub/work/bind.ts";
import { nodeCall } from "../src/node/actions/calls.ts";
import { repoClone } from "../src/node/actions/clone.ts";
import { inspect } from "../src/node/repos/index.ts";
import { hasHead } from "../src/node/worktree/index.ts";
import type { ProjectRef } from "../src/shared/contracts.ts";
import { packTar } from "../src/shared/folder_copy.ts";
import { sameRemote } from "../src/shared/git_host.ts";
import { newCallId } from "../src/shared/lead_once.ts";
import { CAP_FOLDER_COPY, CAP_FOLDER_MAKE, CAP_FOLDER_RESTORE, CAP_ISOLATED, CAP_LAUNCH_AHEAD, CAP_REPOS } from "../src/shared/node_link.ts";
import { FOLDER_NOT_EMPTY, type RepoFacts, type SessionCall, type SessionReplyFrame } from "../src/shared/sessions.ts";
import { FakePorts, GIB, until } from "./tasks-kit.ts";
import { AT, key, kit, workstream } from "./work-kit.ts";

const REMOTE = "ssh://git@git.lab.invalid/acme/shop.git";
/** What a plain-folder bot's folder holds. */
const NOTES = packTar([{ kind: "file", path: "notes.md", mode: 0o644, data: new TextEncoder().encode("mango\n") }]);
const admin = key("admin", { human: true });
const CAPS = [CAP_REPOS, CAP_FOLDER_MAKE, CAP_FOLDER_COPY, CAP_FOLDER_RESTORE, CAP_LAUNCH_AHEAD, CAP_ISOLATED];

const toolRules = found.toolRules;
let ended: (() => void)[] = [];
beforeEach(() => (found.toolRules = async () => ({ allow: [], deny: [] })));
afterEach(() => {
  found.toolRules = toolRules;
  for (const end of ended) end();
  ended = [];
});

/** A hub with linked machines, each a node that answers as fleetd's does. Clones onto a machine in `broken` fail, as does
 * what `refuse` names a reason for; `cloner` clones for real. */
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
  let isGit = true;
  const node: {
    refuse?: ((machine: string, call: SessionCall) => string | undefined) | undefined;
    /** Where the machines' folders really are, for `cloner`, and what their node says of one. */
    root?: string;
    inspect?: (machine: string, path: string) => Promise<RepoFacts>;
    cloner?: (machine: string, call: SessionCall & { op: "repo_clone" }) => Promise<SessionReplyFrame["result"]>;
  } = {};
  /** The folders each machine has, a clone's with its origin: a node registers no other. */
  const folders = new Map<string, string | undefined>();
  let linkId = 0;
  let seq = 1;

  const attach = async (id: string) => {
    const event = (e: unknown) => ex.handleFrame(id, { t: "machine_event", seq: ++seq, at: AT, event: e as never });
    const answer = (call: SessionCall): SessionReplyFrame["result"] | Promise<SessionReplyFrame["result"]> => {
      const refused = node.refuse?.(id, call);
      if (refused) return { err: { code: "invalid", message: refused } };
      switch (call.op) {
        case "repo_scan":
          return { ok: { kind: "repos", cloneRoot: `${node.root ?? "/home/me"}/${id}/src`, repos: [], projectsRoot: `/home/me/${id}/projects` } };
        case "folder_copy":
          return { ok: { kind: "folder_copy", projectId: call.projectId, sha256: createHash("sha256").update(NOTES).digest("hex"), size: NOTES.length, offset: 0, more: false, dataB64: Buffer.from(NOTES).toString("base64") } };
        case "folder_make":
          folders.set(`${id}:${call.path}`, undefined);
          return { ok: { kind: "folder", path: call.path } };
        case "repo_inspect": {
          if (node.inspect && call.path.startsWith(node.root!)) return node.inspect(id, call.path).then((facts) => ({ ok: { kind: "repo_facts" as const, ...facts } }));
          const origin = folders.get(`${id}:${call.path}`);
          if (origin) return { ok: { kind: "repo_facts", exists: true, isGit: true, defaultBranch: "main", workflowFiles: [], remote: origin, origin, checkedOut: true } };
          return { ok: { kind: "repo_facts", exists: true, isGit, workflowFiles: [], ...(isGit ? { defaultBranch: "main" } : {}), ...(remote ? { remote } : {}) } };
        }
        case "repo_clone":
          if (node.cloner) return node.cloner(id, call);
          if (folders.has(`${id}:${call.dest}`)) return { err: { code: "git", message: `${call.dest} already exists` } };
          if (!broken.has(id)) folders.set(`${id}:${call.dest}`, call.url);
          return broken.has(id)
            ? { err: { code: "git", message: `repository '${call.url}' does not exist` } }
            : { ok: { kind: "repo_facts", exists: true, isGit: true, defaultBranch: "main", workflowFiles: [], remote: call.url, origin: call.url, checkedOut: true } };
        case "project_upsert":
          if (!node.cloner && !call.workspaceRoot.includes("/code/") && !folders.has(`${id}:${call.workspaceRoot}`)) {
            return { err: { code: "invalid", message: `${call.workspaceRoot} is not a directory on this machine` } };
          }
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
        void (async () => ex.handleFrame(id, { t: "session_reply", id: frame.id, result: await answer(frame.call) }))();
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
    node,
    /** A bot added from a git folder on `machine`, with its lead running there. */
    async bot(machine: string, title: string, origin?: string): Promise<ProjectRef> {
      remote = origin;
      const added = await k.ok(admin, "project_add", { machineId: machine, path: `/home/me/${machine}/code/${title}`, title, intro: false });
      const bot = { machineId: machine, projectId: added.projectId as string };
      await leads(k.hub).start(bot);
      return bot;
    },
    /** A bot in a plain folder on `machine`, with its lead running there. */
    async folderBot(machine: string, title: string): Promise<ProjectRef> {
      isGit = false;
      try {
        return await this.bot(machine, title);
      } finally {
        isGit = true;
      }
    },
    /** Another repo of `bot`, from a git folder on `machine`. */
    async repo(bot: ProjectRef, machine: string, name: string, origin?: string) {
      remote = origin;
      await k.ok(admin, "project_repo_add", { ...bot, name, path: `/home/me/${machine}/code/${name}` });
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
  const spawn = (title: string, repo?: string) => {
    const lead = leads(k.hub).records.leadGet(bot)!;
    const machine = threadMachineOf(lead);
    const call = { op: "task_spawn", kind: "read", workstreamId, title, prompt: `${title}, please`, ...(repo ? { repo } : {}) } as LeadCall;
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
    ["config", "remote"].includes(args[0]!) ? { code: 0, out: `${REMOTE}\n` } : { code: 0, out: "origin/main\n" };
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

const EXTRA = "ssh://git@git.lab.invalid/acme/extra.git";
const gitOf = (config: { code: number; out: string }) => ({
  git: async (_m: string, _cwd: string, args: string[]) => (["config", "remote"].includes(args[0]!) ? config : { code: 0, out: "origin/main\n" }),
});

test("removed origin: the bot waits for its machine instead of moving to the old remote", async () => {
  const k = await hubWith("box-a", "box-b");
  const bot = await k.bot("box-a", "shop", REMOTE);
  // A folder git can't read says nothing of its origin.
  await bindWith(k.hub, gitOf({ code: 128, out: "fatal: detected dubious ownership" }), bot, "/home/me/box-a/code/shop");
  expect(repos.remotesOf(k.hub.db.conn, bot)[0]?.remoteUrl).toBe(REMOTE);
  await bindWith(k.hub, gitOf({ code: 1, out: "" }), bot, "/home/me/box-a/code/shop");
  expect(await k.lose("box-a")).toBe(0);
  expect(k.leadOn(bot)).toBe("box-a");
  expect((await k.rowOf(bot)).blockedReason).toEndWith("this bot's code is only there, as its repo has no remote");
});

test("changed origin: the bot moves to the new remote, on GitHub or not", async () => {
  const k = await hubWith("box-a", "box-b");
  const bot = await k.bot("box-a", "shop", REMOTE);
  const url = () => repos.cloneUrlOf(repos.remotesOf(k.hub.db.conn, bot)[0]!);
  const point = (to: string) => bindWith(k.hub, gitOf({ code: 0, out: `${to}\n` }), bot, "/home/me/box-a/code/shop");
  await point("https://github.com/acme/newshop.git");
  expect(url()).toBe("https://github.com/acme/newshop.git");
  await point(EXTRA);
  expect(url()).toBe(EXTRA);
  await k.lose("box-a");
  expect(k.calls.find((c) => c.call.op === "repo_clone")?.call).toMatchObject({ url: EXTRA });
});

test("first attached repo of a bot in a plain folder: its agents follow the lead, there and back", async () => {
  const k = await hubWith("box-a", "box-b");
  const bot = await k.folderBot("box-a", "notes");
  await k.repo(bot, "box-a", "extra", EXTRA);
  const { ports, spawn, named } = agentsOf(k, bot);
  ports.connected.delete("box-a");
  await spawn("Before", "extra");
  expect(named("Before")).toMatchObject({ state: "queued", queuedReason: "machine box-a is offline" });
  expect(await k.lose("box-a")).toBe(1);
  await spawn("After", "extra");
  await until(() => named("Before")?.state === "running" && named("After")?.state === "running");
  expect(ports.launches.map((l) => l.machineId)).toEqual(["box-b", "box-b"]);
  // The lead is in a folder of its own, as at home; the repo is beside it.
  const at = store(k.hub).checkoutList(bot).filter((c) => c.runMachineId === "box-b");
  expect(at.map((c) => c.repoName)).toEqual(["", "extra"]);
  expect(at[0]!.workspaceRoot).not.toBe(at[1]!.workspaceRoot);

  // Back home the repo is where it was added: it isn't cloned again.
  await k.attach("box-a");
  ports.connected = new Set(["box-a"]);
  expect(await k.lose("box-b")).toBe(1);
  expect(k.clonesOn("box-a")).toBe(0);
  await spawn("Home", "extra");
  await until(() => named("Home")?.state === "running");
  expect(ports.launches.at(-1)?.machineId).toBe("box-a");
});

test("a repo added where the lead moved to: its agents follow the lead home", async () => {
  const k = await hubWith("box-a", "box-b");
  const bot = await k.bot("box-a", "shop", REMOTE);
  await k.lose("box-a");
  await k.repo(bot, "box-b", "extra", EXTRA);
  expect(repos.byName(k.hub.db.conn, bot, "extra")?.checkout.machineId).toBe("box-b");
  const { ports, spawn, named } = agentsOf(k, bot);
  await k.attach("box-a");
  ports.connected = new Set(["box-a"]);
  expect(await k.lose("box-b")).toBe(1);
  await spawn("Count", "extra");
  await until(() => named("Count")?.state === "running");
  expect(ports.launches.map((l) => l.machineId)).toEqual(["box-a"]);
});

test("local-only second repo: the bot waits for the machine that has it, and says which repo", async () => {
  const k = await hubWith("box-a", "box-b");
  const bot = await k.bot("box-a", "shop", REMOTE);
  await k.repo(bot, "box-a", "extra");
  expect(await k.lose("box-a")).toBe(0);
  expect(k.leadOn(bot)).toBe("box-a");
  const why = "box-a is offline and this bot's repo extra is only there, as it has no remote";
  expect((await k.rowOf(bot)).blockedReason).toBe(why);
  expect(await k.say(bot, "hello")).toStartWith(`${why}, so your message waits and goes in once box-a is back.`);
});

/** A real git remote, whose default branch is master, and a bot of it whose moves clone it with the node's own code. A
 * machine in `older` is one from before `needsCommit` and `checkedOut`. */
async function realRemote(...older: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "lead-moves-"));
  ended.push(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir });
    expect(r.exitCode).toBe(0);
  };
  git("init", "-q", "--bare", "-b", "master", "shop.git");
  const k = await hubWith("box-a", "box-b");
  k.node.root = dir;
  k.node.inspect = async (machine, path) => {
    const { origin, checkedOut, ...before } = await inspect(path);
    return older.includes(machine) ? before : { ...before, checkedOut, ...(origin ? { origin } : {}) };
  };
  k.node.cloner = async (machine, call) => {
    try {
      if (!older.includes(machine)) return { ok: await nodeCall({ send: () => {} } as never, call) };
      await repoClone(call.addId, call.url, call.dest, () => {});
    } catch (error) {
      return { err: { code: "git", message: (error as Error).message } };
    }
    return { ok: { kind: "repo_facts", ...(await k.node.inspect!(machine, call.dest)) } };
  };
  link(k.hub).commands.run = (async (_machine: string, cmd: { cwd: string; argv: string[] }) => {
    const r = Bun.spawnSync(cmd.argv, { cwd: cmd.cwd });
    return { exitCode: r.exitCode, outputTail: r.stdout.toString() };
  }) as never;
  return {
    ...k,
    dir,
    git,
    shop: await k.bot("box-a", "shop", `file://${dir}/shop.git`),
    /** Pushes a commit that holds `file` alone. */
    push(branch: string, file = "app.ts", to = "shop.git") {
      const work = mkdtempSync(join(dir, "work-"));
      git("init", "-q", work);
      writeFileSync(join(work, file), "");
      git("-C", work, "add", file);
      git("-C", work, "commit", "-q", "-m", "First");
      git("-C", work, "push", "-q", "-f", `${dir}/${to}`, `HEAD:${branch}`);
    },
    /** The lead moves to box-b, where this is its folder. */
    async over() {
      await k.attach("box-b");
      expect(await k.lose("box-a")).toBe(1);
      return store(k.hub).workspaceRootOn(this.shop, "box-b")!;
    },
    async home() {
      await k.attach("box-a");
      expect(await k.lose("box-b")).toBe(1);
    },
    clones: () => [...new Bun.Glob("*").scanSync({ cwd: join(dir, "box-b", "src"), onlyFiles: false, dot: true })],
  };
}

const NOT_PUSHED = "box-a is offline and moving this bot to box-b failed: nothing was pushed to its repo's default branch yet";

test.each([
  ["", []],
  [", on a machine with an older fleetd", ["box-b"]],
])("repo that has not had a first push: the bot doesn't move into an empty clone, and moves once it is pushed%s", async (_name, older): Promise<void> => {
  const k = await realRemote(...older);
  expect(await k.lose("box-a")).toBe(0);
  expect(k.leadOn(k.shop)).toBe("box-a");
  expect((await k.rowOf(k.shop)).blockedReason).toBe(NOT_PUSHED);
  // No empty folder is left behind for each try.
  if (!older.length) expect(k.clones()).toEqual([]);

  k.push("master");
  expect(await k.later(60_000)).toBe(1);
  expect(k.leadOn(k.shop)).toBe("box-b");
  const root = store(k.hub).workspaceRootOn(k.shop, "box-b")!;
  expect(await hasHead(root)).toBe(true);
  expect(existsSync(join(root, "app.ts"))).toBe(true);
});

test.each([
  ["", []],
  [", on a machine with an older fleetd", ["box-b"]],
])("dangling remote HEAD: a clone git checks nothing out of isn't the bot's code%s", async (_name, older): Promise<void> => {
  const k = await realRemote(...older);
  k.push("main");
  expect(await k.lose("box-a")).toBe(0);
  expect(k.leadOn(k.shop)).toBe("box-a");
  expect((await k.rowOf(k.shop)).blockedReason).toBe(NOT_PUSHED);
});

// Every check of a folder the bot already has there, on a current node and on one the hub has to ask git on.
describe.each([
  ["a current machine", []],
  ["a machine with an older fleetd", ["box-b"]],
])("a folder recorded for the bot on %s", (_name, older) => {
  test("with nothing checked out isn't used, and stays as it is", async () => {
    const k = await realRemote(...older);
    k.push("main");
    const empty = join(k.dir, "box-b", "src", "shop");
    await repoClone("before", `file://${k.dir}/shop.git`, empty, () => {});
    store(k.hub).checkoutUpsert(k.shop, "box-b", k.shop.projectId, empty);
    expect(await k.lose("box-a")).toBe(0);
    expect(k.leadOn(k.shop)).toBe("box-a");
    expect((await k.rowOf(k.shop)).blockedReason).toBe(NOT_PUSHED);

    k.push("master");
    expect(await k.later(60_000)).toBe(1);
    const root = store(k.hub).workspaceRootOn(k.shop, "box-b")!;
    expect(root).not.toBe(empty);
    expect(existsSync(join(root, "app.ts"))).toBe(true);
    expect(existsSync(join(empty, ".git"))).toBe(true);
  });

  test("is used again where git fetches through a mirror, with the mirror down too", async () => {
    const k = await realRemote(...older);
    k.push("master");
    const mirror = join(k.dir, "mirror.git");
    symlinkSync(join(k.dir, "shop.git"), mirror);
    const config = join(k.dir, "gitconfig");
    writeFileSync(config, `[url "file://${mirror}"]\n\tinsteadOf = file://${k.dir}/shop.git\n`);
    const before = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = config;
    ended.push(() => {
      if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = before;
    });
    const root = await k.over();
    expect((await inspect(root)).remote).toBe(`file://${mirror}`);
    writeFileSync(join(root, "draft.md"), "mango\n");
    await k.home();
    expect(await k.over()).toBe(root);
    await k.home();
    rmSync(mirror);
    expect(await k.over()).toBe(root);
    expect(existsSync(join(root, "draft.md"))).toBe(true);
    expect(k.clones()).toHaveLength(1);
  });

  // A Mac's disk takes shop.git and Shop.git for one folder.
  test.skipIf(process.platform === "darwin")("isn't used once the bot's repo is another that differs only in case", async () => {
    const k = await realRemote(...older);
    k.push("master");
    const old = await k.over();
    await k.home();
    k.git("init", "-q", "--bare", "-b", "master", "Shop.git");
    k.push("master", "new.ts", "Shop.git");
    await originNow(k, k.shop, `file://${k.dir}/Shop.git`);
    const root = await k.over();
    expect(existsSync(join(root, "new.ts"))).toBe(true);
    expect(existsSync(join(old, "app.ts"))).toBe(true);
  });
});

test("two remotes are one repo in any form on a known host, and elsewhere only as the same address", () => {
  expect(sameRemote("git@github.com:Acme/Shop.git", "https://github.com/acme/shop")).toBe(true);
  expect(sameRemote("https://git.cafe/acme/shop", "git.cafe:acme/shop.git")).toBe(true);
  expect(sameRemote("https://github.com/acme/shop", "https://github.com/acme/shop2")).toBe(false);
  expect(sameRemote(REMOTE, `${REMOTE}/`)).toBe(true);
  for (const other of [REMOTE.replace("shop", "Shop"), REMOTE.replace("git@", "me@"), REMOTE.replace(".git", ""), "https://git.lab.invalid/acme/shop.git"]) {
    expect(sameRemote(REMOTE, other)).toBe(false);
  }
});

describe("the address other machines clone a bot's repo from, when its own machine", () => {
  const HTTPS = "https://git.lab.invalid/acme/shop.git";
  const MIRROR = "http://localhost:3000/acme/shop.git";
  test.each([
    ["reads a shorthand", REMOTE, "lab:acme/shop", REMOTE, REMOTE],
    ["reads another shorthand", REMOTE, "lab:acme/extra", EXTRA, EXTRA],
    ["reads a shorthand and drops off", REMOTE, "lab:acme/shop", undefined, REMOTE],
    ["reads another shorthand and drops off", REMOTE, "lab:acme/extra", undefined, undefined],
    ["uses ssh for https", REMOTE, HTTPS, REMOTE, REMOTE],
    ["uses ssh for https and drops off", REMOTE, HTTPS, undefined, REMOTE],
    ["uses ssh for another repo's https", REMOTE, HTTPS.replace("shop", "extra"), EXTRA, EXTRA],
    ["fetches from a mirror of its own", MIRROR, HTTPS, MIRROR, HTTPS],
    ["changes to another repo and drops off", REMOTE, EXTRA, undefined, EXTRA],
    ["changes to a repo that differs in case and drops off", REMOTE, REMOTE.replace("shop", "Shop"), undefined, REMOTE.replace("shop", "Shop")],
  ])("%s", async (_name, kept, configured, used, expected) => {
    const k = await hubWith("box-a", "box-b");
    const bot = await k.bot("box-a", "shop", kept);
    const bind = (now: string, rewritten: string | undefined) =>
      bindWith(
        k.hub,
        {
          git: async (_m, _cwd, [cmd]) =>
            cmd === "config" ? { code: 0, out: `${now}\n` } : rewritten === undefined ? undefined : { code: 0, out: cmd === "remote" ? `${rewritten}\n` : "origin/main\n" },
        },
        bot,
        "/home/me/box-a/code/shop",
      );
    // Bound before under the origin it was added with.
    await bind(configured.startsWith("lab:") ? "lab:acme/shop" : HTTPS, kept);
    repos.setRemoteUrl(k.hub.db.conn, bot, kept);
    await bind(configured, used);
    expect(repos.cloneUrlOf(repos.remotesOf(k.hub.db.conn, bot)[0]!)).toBe(expected as string);
  });
});

test("changed origin, and the bot's machine drops off while it is read: the lead starts in the new repo", async () => {
  const k = await realRemote();
  k.push("master");
  await k.over();
  await k.home();
  k.git("init", "-q", "--bare", "-b", "master", "other.git");
  k.push("master", "new.ts", "other.git");
  const git = async (_m: string, _cwd: string, args: string[]) => (args[0] === "config" ? { code: 0, out: `file://${k.dir}/other.git\n` } : undefined);
  await bindWith(k.hub, { git }, k.shop, "/home/me/box-a/code/shop");
  expect(existsSync(join(await k.over(), "new.ts"))).toBe(true);
});

test("changed origin that the bot's machine fetches through its own mirror: another machine clones the origin itself", async () => {
  const k = await realRemote();
  k.push("master");
  await k.over();
  await k.home();
  k.git("init", "-q", "--bare", "-b", "master", "other.git");
  k.push("master", "new.ts", "other.git");
  const mirror = join(k.dir, "local-mirror.git");
  symlinkSync(join(k.dir, "other.git"), mirror);
  const source = join(k.dir, "source");
  k.git("clone", "-q", `file://${k.dir}/other.git`, source);
  k.git("-C", source, "config", `url.file://${mirror}.insteadOf`, `file://${k.dir}/other.git`);
  expect((await inspect(source)).remote).toBe(`file://${mirror}`);
  await bindWith(k.hub, nodeGit(k.hub), k.shop, source);
  rmSync(mirror);
  expect(existsSync(join(await k.over(), "new.ts"))).toBe(true);
});

test("transient folder failure: the next try makes the folder and moves the bot", async () => {
  const k = await hubWith("box-a", "box-b");
  const bot = await k.folderBot("box-a", "notes");
  k.node.refuse = (m, call) => (m === "box-b" && call.op === "folder_make" ? "no space left on device" : undefined);
  expect(await k.lose("box-a")).toBe(0);
  expect((await k.rowOf(bot)).blockedReason).toBe("box-a is offline and moving this bot to box-b failed: no space left on device");
  k.node.refuse = undefined;
  expect(await k.later(60_000)).toBe(1);
  expect(k.leadOn(bot)).toBe("box-b");
});

test("a folder recorded but refused by its machine, and gone since, is made again", async () => {
  const k = await hubWith("box-a", "box-b");
  const bot = await k.folderBot("box-a", "notes");
  store(k.hub).checkoutUpsert(bot, "box-b", bot.projectId, "/home/me/box-b/projects/notes-gone");
  expect(await k.lose("box-a")).toBe(1);
  expect(k.leadOn(bot)).toBe("box-b");
});

test("failed folder restore: the lead doesn't start without the bot's files", async () => {
  const k = await hubWith("box-a", "box-b");
  const bot = await k.folderBot("box-a", "notes");
  expect(await syncBotFolder(k.hub, bot, "box-a", bot.projectId)).toBe(true);
  k.node.refuse = (_m, call) => (call.op === "folder_restore" ? "disk full" : undefined);
  expect(await k.lose("box-a")).toBe(0);
  expect(k.leadOn(bot)).toBe("box-a");
  expect(k.calls.filter((c) => c.machine === "box-b" && c.call.op === "launch")).toEqual([]);
  expect((await k.rowOf(bot)).blockedReason).toBe("box-a is offline and moving this bot to box-b failed: disk full");

  k.node.refuse = (_m, call) => (call.op === "folder_make" ? `${FOLDER_NOT_EMPTY}${call.path}` : undefined);
  expect(await k.later(60_000)).toBe(1);
  const ops = k.calls.filter((c) => c.machine === "box-b").map((c) => c.call.op as string);
  expect(ops.lastIndexOf("folder_restore")).toBeLessThan(ops.indexOf("launch"));
});

test("attached repo registration that failed is tried again with the same clone", async () => {
  const k = await hubWith("box-a", "box-b");
  const bot = await k.bot("box-a", "shop", REMOTE);
  await k.repo(bot, "box-a", "extra", EXTRA);
  k.node.refuse = (m, call) => (m === "box-b" && call.op === "project_upsert" && call.title === "extra" ? "database is locked" : undefined);
  expect(await k.lose("box-a")).toBe(0);
  k.node.refuse = undefined;
  expect(await k.later(60_000)).toBe(1);
  const registered = k.calls.flatMap((c) => (c.machine === "box-b" && c.call.op === "project_upsert" && c.call.title === "extra" ? [c.call.projectId] : []));
  expect(registered).toHaveLength(2);
  expect(registered).toEqual(Array(2).fill(store(k.hub).checkoutGet(bot, "box-b", "extra")!.nodeProjectId));
  expect(k.clonesOn("box-b")).toBe(2);
});

const NEWSHOP = "https://github.com/acme/newshop.git";
const originNow = (k: Lab, bot: ProjectRef, url: string) => bindWith(k.hub, gitOf({ code: 0, out: `${url}\n` }), bot, "/home/me/box-a/code/shop");
const clonedInto = (k: Lab, root: string) => k.calls.flatMap((c) => (c.call.op === "repo_clone" && c.call.dest === root ? [c.call.url] : []));

test("changed origin after a clone whose registration failed: the lead starts in the new repo", async () => {
  const k = await hubWith("box-a", "box-b");
  const bot = await k.bot("box-a", "shop", REMOTE);
  k.node.refuse = (m, call) => (m === "box-b" && call.op === "project_upsert" ? "database is locked" : undefined);
  expect(await k.lose("box-a")).toBe(0);
  await k.attach("box-a");
  k.node.refuse = undefined;
  await originNow(k, bot, NEWSHOP);
  expect(await k.lose("box-a")).toBe(1);
  expect(clonedInto(k, store(k.hub).workspaceRootOn(bot, "box-b")!)).toEqual([NEWSHOP]);
});

test("changed origin before a second move to a machine: a new clone beside the old one, once", async () => {
  const k = await hubWith("box-a", "box-b");
  const bot = await k.bot("box-a", "shop", REMOTE);
  const roundTrip = async () => {
    await k.attach("box-b");
    expect(await k.lose("box-a")).toBe(1);
    const root = store(k.hub).workspaceRootOn(bot, "box-b")!;
    await k.attach("box-a");
    expect(await k.lose("box-b")).toBe(1);
    return root;
  };
  const old = await roundTrip();
  await originNow(k, bot, NEWSHOP);
  const root = await roundTrip();
  expect(root).not.toBe(old);
  expect(clonedInto(k, root)).toEqual([NEWSHOP]);
  // The same repo spelled another way is the same repo: what the lead left there stays its folder.
  await originNow(k, bot, "git@github.com:acme/newshop.git");
  expect(await roundTrip()).toBe(root);
  expect(k.bots()).toEqual(["shop@box-a"]);
});
