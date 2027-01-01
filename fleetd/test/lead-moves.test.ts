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
  await bindWith(k.hub, gitOf(reads([REMOTE])), bot, "/home/me/box-a/code/shop");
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
/** A machine whose git answers the read of `origin` with `origin`. */
const gitOf = (origin: { code: number; out: string } | undefined) => ({
  git: async (_m: string, _cwd: string, args: string[]) => (args.at(-1) === "fleetd-origin" ? origin : { code: 0, out: "origin/main\n" }),
});
/** The answer for these URLs, the first of which git makes `used` of. */
const reads = (urls: string[], used = urls[0]!) => ({ code: 0, out: `${[...urls, used].join("\n")}\n` });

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
  const point = (to: string) => bindWith(k.hub, gitOf(reads([to])), bot, "/home/me/box-a/code/shop");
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

/** From now on git takes each address for the one it maps to, on every machine. */
function rewrite(dir: string, to: Record<string, string>) {
  const config = join(dir, "gitconfig");
  writeFileSync(config, Object.entries(to).map(([from, url]) => `[url "${url}"]\n\tinsteadOf = ${from}\n`).join(""));
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = config;
  ended.push(() => {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = before;
  });
}

/** A real git remote, whose default branch is master, and a bot of it whose moves clone it with the node's own code. A
 * machine in `older` is one from before `needsCommit` and `checkedOut`. */
async function realRemote(...older: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "lead-moves-"));
  ended.push(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, env: { ...process.env } });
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

// Give the first failed move and the retry after the push independent clocks. Both clone for real.
describe.each([
  ["", []],
  [", on a machine with an older fleetd", ["box-b"]],
])("repo that has not had a first push%s", (_name, older) => {
  let k: Awaited<ReturnType<typeof realRemote>>;
  beforeEach(async () => {
    k = await realRemote(...older);
    expect(await k.lose("box-a")).toBe(0);
    expect(k.leadOn(k.shop)).toBe("box-a");
    expect((await k.rowOf(k.shop)).blockedReason).toBe(NOT_PUSHED);
    // No empty folder is left behind for each try.
    if (!older.length) expect(k.clones()).toEqual([]);
  });

  test("the bot doesn't move into an empty clone, and moves once it is pushed", async () => {
    k.push("master");
    expect(await k.later(60_000)).toBe(1);
    expect(k.leadOn(k.shop)).toBe("box-b");
    const root = store(k.hub).workspaceRootOn(k.shop, "box-b")!;
    expect(await hasHead(root)).toBe(true);
    expect(existsSync(join(root, "app.ts"))).toBe(true);
  });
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
    rewrite(k.dir, { [`file://${k.dir}/shop.git`]: `file://${mirror}` });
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
  expect(sameRemote("https://alice@github.com/acme/shop", "ssh://git@github.com/acme/shop.git")).toBe(true);
  expect(sameRemote("https://git.lab.invalid/mirror/@github.com/acme/shop.git", "https://github.com/acme/shop.git")).toBe(false);
  expect(sameRemote(REMOTE, `${REMOTE}/`)).toBe(true);
  for (const other of [REMOTE.replace("shop", "Shop"), REMOTE.replace("git@", "me@"), REMOTE.replace(".git", ""), "https://git.lab.invalid/acme/shop.git"]) {
    expect(sameRemote(REMOTE, other)).toBe(false);
  }
});

// Every way a bot's origin can be read on its own machine, and the exact address kept for the others to clone from.
describe("the address kept for a bot's repo", () => {
  const LAB = "https://git.lab.invalid/acme/";
  const HUB = "https://github.com/acme/";
  const SSH = "git@github.com:acme/";
  const SHORT = "lab:acme/";
  const MIRROR = "http://localhost:3000/shop.git";
  // The bot has `before`, which git made `was` of. Now its origin is `now`, and git makes each of `answers` of it:
  // a full address is kept as it is configured, a shorthand as what git makes of it.
  const rows: [string, { before: string; was: string; now: string; answers: string[] }][] = [
    ["a full address, unchanged", { before: `${LAB}shop.git`, was: `${LAB}shop.git`, now: `${LAB}shop.git`, answers: [`${LAB}shop.git`, MIRROR, REMOTE] }],
    ["a full address, changed", { before: `${LAB}shop.git`, was: `${LAB}shop.git`, now: `${LAB}extra.git`, answers: [`${LAB}extra.git`, MIRROR] }],
    ["a full address, changed only in case", { before: `${LAB}shop.git`, was: `${LAB}shop.git`, now: `${LAB}Shop.git`, answers: [`${LAB}Shop.git`, `${LAB}shop.git`] }],
    ["a full address, changed only by .git", { before: `${LAB}shop.git`, was: `${LAB}shop.git`, now: `${LAB}shop`, answers: [`${LAB}shop`, `${LAB}shop.git`] }],
    ["a full address git rewrote from the start", { before: `${LAB}shop.git`, was: MIRROR, now: `${LAB}shop.git`, answers: [MIRROR] }],
    ["a known host, unchanged", { before: `${HUB}shop.git`, was: `${SSH}shop.git`, now: `${HUB}shop.git`, answers: [`${SSH}shop.git`, MIRROR] }],
    ["a known host, changed", { before: `${HUB}shop.git`, was: `${HUB}shop.git`, now: `${HUB}extra.git`, answers: [`${HUB}extra.git`, `${SSH}extra.git`, MIRROR] }],
    ["a known host, changed only in case", { before: `${HUB}shop.git`, was: `${HUB}shop.git`, now: `${HUB}Shop.git`, answers: [`${HUB}Shop.git`, MIRROR] }],
    ["a known host, changed only by .git", { before: `${HUB}shop.git`, was: `${HUB}shop.git`, now: `${HUB}shop`, answers: [`${HUB}shop`, MIRROR] }],
    ["a known host, https made ssh", { before: `${HUB}shop.git`, was: `${HUB}shop.git`, now: `${SSH}shop.git`, answers: [`${SSH}shop.git`, `${HUB}shop.git`] }],
    ["a shorthand, unchanged", { before: `${SHORT}shop.git`, was: `${LAB}shop.git`, now: `${SHORT}shop.git`, answers: [`${LAB}shop.git`, EXTRA] }],
    ["a shorthand, changed", { before: `${SHORT}shop.git`, was: `${LAB}shop.git`, now: `${SHORT}extra.git`, answers: [`${LAB}extra.git`, EXTRA] }],
    ["a shorthand, changed only in case", { before: `${SHORT}shop.git`, was: `${LAB}shop.git`, now: `${SHORT}Shop.git`, answers: [`${LAB}Shop.git`] }],
    ["a shorthand, changed only by .git", { before: `${SHORT}shop.git`, was: `${LAB}shop.git`, now: `${SHORT}shop`, answers: [`${LAB}shop`] }],
    ["a shorthand for a known host, unchanged", { before: "gh:acme/shop", was: `${SSH}shop`, now: "gh:acme/shop", answers: [`${SSH}shop`, EXTRA] }],
    ["a shorthand for a known host, changed", { before: "gh:acme/shop", was: `${SSH}shop`, now: "gh:acme/extra", answers: [`${SSH}extra`, EXTRA] }],
    ["a shorthand for a known host, changed only in case", { before: "gh:acme/shop", was: `${SSH}shop`, now: "gh:acme/Shop", answers: [`${SSH}Shop`] }],
    ["a shorthand for a known host, changed only by .git", { before: "gh:acme/shop", was: `${SSH}shop`, now: "gh:acme/shop.git", answers: [`${SSH}shop.git`] }],
    ["a shorthand made a full address", { before: `${SHORT}shop.git`, was: `${LAB}shop.git`, now: `${LAB}Shop.git`, answers: [`${LAB}Shop.git`, MIRROR] }],
    ["a full address made a shorthand", { before: `${LAB}shop.git`, was: `${LAB}shop.git`, now: `${SHORT}shop.git`, answers: [`${LAB}Shop.git`] }],
  ];
  const cases = rows.flatMap(([name, { answers, ...row }]) => answers.map((used) => ({ name, used, ...row })));
  test.each(cases)("$name, which git makes $used", async ({ before, was, now, used }) => {
    const k = await hubWith("box-a", "box-b");
    // Adding one on GitHub would ask the real `gh`.
    const bot = await k.bot("box-a", "shop", REMOTE);
    const row = () => repos.remotesOf(k.hub.db.conn, bot)[0]!;
    const kept = () => repos.cloneUrlOf(row())!;
    const bind = (origin: Parameters<typeof gitOf>[0]) => bindWith(k.hub, gitOf(origin), bot, "/code/shop");
    // As an earlier hub may have kept it.
    repos.setAddress(k.hub.db.conn, bot, { url: was });
    await bind(undefined);
    expect(kept()).toBe(was);
    await bind(reads([before], was));
    const settled = kept();
    // A second URL, to push to, changes nothing.
    for (const urls of [[now], [now, `${HUB}backup.git`]]) {
      await bind(reads(urls, used));
      expect(kept()).toBe(now.startsWith(SHORT) || now.startsWith("gh:") ? used : now);
      expect(row().remoteUsed).toBe(used);
    }
    // Back as it was, nothing of the time between is left.
    await bind(reads([before], was));
    expect(kept()).toBe(settled);
    expect(row().remoteUsed).toBe(was);
    await bind({ code: 1, out: "" });
    expect(kept()).toBeUndefined();
    expect(row().remoteUsed).toBeUndefined();
  });

  test("a bot is added with the address other machines can use, not its machine's mirror", () => {
    expect(repos.addressIn({ origin: `${LAB}shop`, remote: `${LAB}shop.git` })).toEqual({ url: `${LAB}shop`, used: `${LAB}shop.git` });
    expect(repos.addressIn({ origin: `${SHORT}shop`, remote: `${LAB}shop` })).toEqual({ url: `${LAB}shop`, used: `${LAB}shop` });
    expect(repos.addressIn({ remote: `${LAB}shop` })).toEqual({ url: `${LAB}shop`, used: `${LAB}shop` });
  });
});

/** A bot that was on box-b once and is home again, and a second repo, `name`, with new.ts. Its origin is read with real git from `source`. */
async function secondRepo(name: string) {
  const k = await realRemote();
  k.push("master");
  await k.over();
  await k.home();
  k.git("init", "-q", "--bare", "-b", "master", name);
  k.push("master", "new.ts", name);
  const source = join(k.dir, "source");
  return {
    ...k,
    source,
    /** Reads the origin; `dropsOff`: the machine goes once it has answered the first command. */
    async read(dropsOff = false) {
      const node = nodeGit(k.hub);
      let answered = 0;
      await bindWith(k.hub, { git: async (m, cwd, args) => (dropsOff && answered++ > 0 ? undefined : node.git(m, cwd, args)) }, k.shop, source);
    },
    /** What the lead has on box-b, or that it stayed. */
    async moved() {
      await k.attach("box-b");
      if ((await k.lose("box-a")) === 0) return "stayed";
      const root = store(k.hub).workspaceRootOn(k.shop, "box-b")!;
      return existsSync(join(root, "new.ts")) ? "new repo" : "old repo";
    },
  };
}

test.each(["other.git", "shop"])("origin changed to %s, and the bot's machine drops off while it is read: the lead starts in the new repo", async (name) => {
  const k = await secondRepo(name);
  k.git("clone", "-q", `file://${k.dir}/${name}`, k.source);
  await k.read(true);
  expect(await k.moved()).toBe("new repo");
});

test.each([
  ["other.git", "local-mirror.git"],
  ["other", "other.git"],
])("origin changed to %s, which the bot's machine fetches through its own %s: another machine clones the origin itself", async (name, local) => {
  const k = await secondRepo(name);
  const mirror = join(k.dir, local);
  symlinkSync(join(k.dir, name), mirror);
  k.git("clone", "-q", `file://${k.dir}/${name}`, k.source);
  k.git("-C", k.source, "config", `url.file://${mirror}.insteadOf`, `file://${k.dir}/${name}`);
  expect((await inspect(k.source)).remote).toBe(`file://${mirror}`);
  await k.read();
  rmSync(mirror);
  expect(await k.moved()).toBe("new repo");
});

// A Mac's disk takes shop.git and Shop.git for one folder.
test.skipIf(process.platform === "darwin")("a shorthand changed only in case, and the bot's machine drops off while it is read: the lead starts in the new repo", async () => {
  const k = await secondRepo("Shop.git");
  k.git("clone", "-q", `file://${k.dir}/shop.git`, k.source);
  k.git("-C", k.source, "config", `url.file://${k.dir}/.insteadOf`, "lab:");
  k.git("-C", k.source, "remote", "set-url", "origin", "lab:shop.git");
  await k.read();
  expect(repos.remotesOf(k.hub.db.conn, k.shop)[0]!.remoteUrl).toBe(`file://${k.dir}/shop.git`);
  k.git("-C", k.source, "remote", "set-url", "origin", "lab:Shop.git");
  await k.read(true);
  expect(await k.moved()).toBe("new repo");
});

test("a removed origin added again with the same shorthand for another repo, and the machine drops off while it is read: the lead starts in the new repo", async () => {
  const k = await secondRepo("other.git");
  k.git("clone", "-q", `file://${k.dir}/shop.git`, k.source);
  const local = (...args: string[]) => k.git("-C", k.source, ...args);
  local("config", `url.file://${k.dir}/shop.git.insteadOf`, "lab:shop.git");
  local("remote", "set-url", "origin", "lab:shop.git");
  await k.read();
  local("remote", "remove", "origin");
  await k.read();
  expect(repos.remotesOf(k.hub.db.conn, k.shop)[0]!.remoteUrl).toBeUndefined();
  local("config", "--unset", `url.file://${k.dir}/shop.git.insteadOf`);
  local("config", `url.file://${k.dir}/other.git.insteadOf`, "lab:shop.git");
  local("remote", "add", "origin", "lab:shop.git");
  await k.read(true);
  expect(await k.moved()).toBe("new repo");
});

test("a first URL made a shorthand before a backup on GitHub, and the machine drops off while it is read: the lead doesn't start in the backup", async () => {
  const k = await secondRepo("other.git");
  k.git("clone", "-q", `file://${k.dir}/other.git`, k.source);
  const backup = "https://github.com/acme/backup.git";
  k.git("-C", k.source, "remote", "set-url", "--add", "origin", backup);
  await k.read();
  k.git("-C", k.source, "remote", "set-url", "origin", "lab:other.git", "^file:");
  k.git("-C", k.source, "config", `url.file://${k.dir}/.insteadOf`, "lab:");
  await k.read(true);
  rewrite(k.dir, { [backup]: `file://${k.dir}/shop.git` });
  expect(await k.moved()).toBe("new repo");
});

describe.each([
  ["https://github.com/acme/other.git", "git@github.com:acme/other.git"],
  ["git@github.com:acme/other.git", "https://github.com/acme/other.git"],
  ["https://alice@github.com/acme/other.git", "git@github.com:acme/other.git"],
  ["https://alice@github.com/acme/other.git", "ssh://git@github.com/acme/other.git"],
  ["https://github.com/acme/other", "git@github.com:acme/other.git"],
  ["https://git.cafe/acme/other.git", "git.cafe:acme/other.git"],
  ["git@git.cafe:acme/other", "https://git.cafe/acme/other"],
  ["https://origin.cursor.com/acme/other", "https://origin.cursor.com/git/acme/other"],
])("origin %s, which the bot's machine fetches as %s", (origin, used) => {
  test.each([
    ["the first", origin, used],
    ["the second", used, origin],
  ])("another machine that can use only %s still takes the lead", async (_which, works, fails) => {
    const k = await secondRepo("other.git");
    k.git("clone", "-q", `file://${k.dir}/other.git`, k.source);
    k.git("-C", k.source, "remote", "set-url", "origin", origin);
    k.git("-C", k.source, "config", `url.${used}.insteadOf`, origin);
    expect((await inspect(k.source)).remote).toBe(used);
    expect(sameRemote(origin, used)).toBe(true);
    await k.read();
    rewrite(k.dir, { [works]: `file://${k.dir}/other.git`, [fails]: `file://${k.dir}/missing.git` });
    expect(await k.moved()).toBe("new repo");
  });
});

test("an origin whose path ends in a GitHub address: a machine that can't clone it doesn't take that GitHub repo", async () => {
  const k = await secondRepo("other.git");
  const origin = "https://git.lab.invalid/mirror/@github.com/acme/other.git";
  k.git("clone", "-q", `file://${k.dir}/other.git`, k.source);
  k.git("-C", k.source, "remote", "set-url", "origin", origin);
  await k.read();
  rewrite(k.dir, { [origin]: `file://${k.dir}/missing.git`, "https://github.com/acme/other.git": `file://${k.dir}/shop.git` });
  expect(await k.moved()).toBe("stayed");
});

test("an origin with a second URL to push to: another machine clones the one git fetches from", async () => {
  const k = await secondRepo("other.git");
  k.git("clone", "-q", `file://${k.dir}/other.git`, k.source);
  k.git("-C", k.source, "remote", "set-url", "--add", "origin", `file://${k.dir}/backup.git`);
  expect((await inspect(k.source)).origin).toBe(`file://${k.dir}/other.git`);
  await k.read();
  expect(await k.moved()).toBe("new repo");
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
const originNow = (k: Lab, bot: ProjectRef, url: string) => bindWith(k.hub, gitOf(reads([url])), bot, "/home/me/box-a/code/shop");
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
