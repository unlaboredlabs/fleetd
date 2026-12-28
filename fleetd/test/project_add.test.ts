// Adding, removing and inspecting projects against a fake node (crates/fleetd/src/hub/projects/create_tests.rs,
// repos_tests.rs, order_env_tests.rs): project_discover, project_add (path, create, clone), project_repo_add/list/
// remove, project_remove's gates, and an order's variables.
import { expect, test } from "bun:test";
import { chat } from "../src/hub/chat/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { start as startLeads } from "../src/hub/leads/loops.ts";
import { leadWiring, type LaunchInput } from "../src/hub/leads/ports.ts";
import { link } from "../src/hub/link/index.ts";
import { asked } from "../src/hub/project_lead/erase.ts";
import { resumeIntros } from "../src/hub/projects/intro.ts";
import { picks } from "../src/hub/projects/picks.ts";
import { deletesSettled, follow, resume } from "../src/hub/projects/remove.ts";
import * as repos from "../src/hub/repos/store.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { gh, node, settle } from "./project-kit.ts";
import { AT, key, kit } from "./work-kit.ts";

const operate = key("operate");
const admin = key("admin");

async function newWorkspace(withLoops = false) {
  const workspace = kit();
  const machineId = "devbox";
  const machine = await node(workspace, ["repos", "folder_make", "launch_ahead", "project_env_copy"], (call) =>
    call.op === "repo_clone" ? { ok: { kind: "repo_facts", exists: true, isGit: true, remote: "git@github.com:acme/shop.git", defaultBranch: "main", workflowFiles: [] } } : undefined,
  );
  if (withLoops) startLeads(workspace.hub);
  const launches: LaunchInput[] = [];
  leadWiring(workspace.hub).ports.launch = async (_machine, input) => {
    launches.push(input);
    return `lead-${input.projectId}`;
  };
  const add = async (input: Record<string, unknown>) => {
    const result = await workspace.ok(admin, "project_add", { machineId, ...input });
    await settle();
    return { machineId, projectId: result.projectId as string };
  };
  return { ...workspace, machine, launches, add };
}

test("the first bot says hello without a repo, a later repo bot gets one line and re-adding never repeats it", async () => {
  const { hub, machine, launches, add } = await newWorkspace();
  const first = await add({ create: true, title: "Notes", gitInit: false });
  expect(chat(hub).historyRead(first)).toBe(true);
  expect(launches[0]?.prompt).toContain("Notes was just made. This is the first bot in this workspace");
  expect(launches[0]?.prompt).toContain("two or three lines");
  expect(launches[0]?.prompt).toContain("Never ask about models, reviews or merges");
  machine.made.set("/work/shop", true);
  await add({ path: "/work/shop" });
  await add({ path: "/work/shop" });
  await resumeIntros(hub, first.machineId);
  expect(launches).toHaveLength(2);
  expect(launches[1]?.prompt).toContain("shop was just made. This is a later bot in this workspace");
  expect(launches[1]?.prompt).toContain("Later bot: just one line");
  expect(launches.some((launch) => launch.ahead)).toBe(false);
});

test("a first bot waiting for its repo keeps the full hello; an explicit opt-out starts with no turn", async () => {
  const { hub, machine, launches, add, ok } = await newWorkspace();
  const first = await add({ create: true, title: "Shop", gitInit: false, intro: true });
  await resumeIntros(hub, first.machineId);
  expect(launches).toHaveLength(0);
  await add({ create: true, title: "Notes", intro: false });
  expect(launches[0]?.ahead).toBe(true);
  machine.made.set("/work/api", true);
  await ok(admin, "project_repo_add", { ...first, path: "/work/api" });
  await settle();
  expect(launches).toHaveLength(2);
  expect(launches[1]?.prompt).toContain("Shop was just made. This is the first bot in this workspace");
});

test("a model set for a new bot's agents before its first message is what its lead, started ahead, is told", async () => {
  const { hub, launches, add, ok } = await newWorkspace(true);
  const bot = await add({ create: true, title: "Notes", gitInit: false, intro: false });
  expect([launches.length, launches[0]?.ahead]).toEqual([1, true]);
  expect(launches[0]?.systemPrompt).toContain("This bot's agents are on Auto");
  picks(hub).set(bot, "agents", { model: "claude-sonnet-5-5", reasoning: "high" });
  await ok(admin, "chat_send", { projectRef: bot, text: "Start an agent", clientRequestId: "first" });
  await settle();
  expect(launches).toHaveLength(2);
  expect(launches[1]?.systemPrompt).toContain("A person pinned this bot's agents to Sonnet 5.5, high reasoning");
  expect(launches[1]?.prompt).toContain("Start an agent");
});

test("a bot kept after its repo was refused gets the no-repo hello once", async () => {
  const { hub, launches, add, call } = await newWorkspace();
  gh({ hub }, {});
  const first = await add({ create: true, title: "Shop", gitInit: false, intro: true });
  const result = await call(admin, "project_repo_add", { ...first, url: "acme/shop" });
  expect(result).toHaveProperty("error");
  await settle();
  expect(launches[0]?.prompt).toContain("Shop was just made. This is the first bot in this workspace");
  await resumeIntros(hub, first.machineId);
  expect(launches).toHaveLength(1);
});

test("a refused repo doesn't start the hello while a sibling repo is still cloning", async () => {
  const { hub, launches, add, call } = await newWorkspace();
  gh({ hub }, { "repos/acme/shop": { default_branch: "main", allow_squash_merge: true } });
  const first = await add({ create: true, title: "Shop", gitInit: false, intro: true });
  const results = await Promise.all(["acme/typo", "acme/shop"].map((url) => call(admin, "project_repo_add", { ...first, url })));
  expect(results[0]).toHaveProperty("error");
  expect(results[1]).toHaveProperty("output.addId");
  await settle();
  expect(launches).toHaveLength(1);
  expect(launches[0]?.prompt).toContain("github.com/acme/shop");
});

test("a usage reset retries the hello without a machine reconnect", async () => {
  const { hub, launches, add } = await newWorkspace(true);
  try {
    const { hooks } = leadWiring(hub);
    hooks.usageGate = () => "usage limit";
    const first = await add({ create: true, title: "Notes" });
    expect(launches).toHaveLength(0);
    delete hooks.usageGate;
    events(hub).append({ type: "usage.resumed", machineId: first.machineId, at: AT, summary: "reset", data: { breakerCleared: true, by: "reset", threads: [] } });
    await settle();
    expect(launches[0]?.prompt).toContain("Notes was just made. This is the first bot in this workspace");
  } finally {
    hub.shutdown.abort();
  }
});

test("a node too old to make a folder or read repos is told to update; a read key can't add", async () => {
  const k = kit();
  await node(k, ["repos"]);
  gh(k, {});
  (link(k.hub) as unknown as { capabilities: Map<string, Set<string>> }).capabilities.set("devbox", new Set());
  expect(await k.refused(operate, "project_add", { machineId: "devbox", path: "/x" })).toBe("failed");
  expect(await k.refused(key("read"), "project_add", { machineId: "devbox", path: "/x" })).toBe("forbidden");
  const found = await k.ok(key("read"), "project_discover", { github: false });
  expect(found.machines[0].problem).toMatchObject({ code: "node_too_old" });
});

test("project_discover answers of the machines its caller reads, the best one and gh's list included", async () => {
  const k = kit();
  const listed = { ok: { kind: "gh_repos", owners: ["acme"], repos: [] } } as never;
  const devbox = await node(k, ["repos"], (call) => (call.op === "gh_repo_list" ? listed : undefined));
  const box2 = await node(k, [], undefined, "box2");
  gh(k, {});
  const found = async (machines: "*" | string[], input = {}) => {
    devbox.calls.length = 0;
    const out = await k.ok(key("read", { machines }), "project_discover", input);
    return { machines: out.machines.map((m: { machineId: string }) => m.machineId).sort(), best: out.best, asked: devbox.calls.map((c) => c.op) };
  };
  expect(await found(["box2"])).toEqual({ machines: ["box2"], best: undefined, asked: [] });
  expect(await found(["box2"], { machineId: "devbox" })).toEqual({ machines: [], best: undefined, asked: [] });
  expect(await found("*")).toEqual({ machines: ["box2", "devbox"], best: "devbox", asked: ["repo_scan", "gh_repo_list"] });
  expect(box2.calls).toEqual([]);
});

test("removing a bot checks its gates, then removes it and the checkouts only it holds, and erases it", async () => {
  const k = kit();
  const app = { machineId: "devbox", projectId: "app" };
  const caps = (list: string[]) => (link(k.hub) as unknown as { capabilities: Map<string, Set<string>> }).capabilities.set("devbox", new Set(list));
  store(k.hub).machineUpsert({ machineId: "devbox", name: "devbox", nodeVersion: "1", status: "offline", lastSeenAt: AT });
  expect(await k.refused(admin, "project_remove", app)).toBe("machine_offline");
  const git = { kind: "repo_facts" as const, exists: true, isGit: true, workflowFiles: [] };
  const n = await node(k, ["repos"], (call) => (call.op === "repo_inspect" ? { ok: git } : undefined));
  gh(k, {});
  for (const [id, root] of [["app", "/work/app"], ["shop", "/work/shop"]]) {
    n.event({ type: "project_upserted", projectId: id, title: id, workspaceRoot: root, updatedAt: AT });
  }
  await settle();
  const old = await k.call(admin, "project_remove", app);
  expect(old).toMatchObject({ error: { error: { code: "invalid", message: "Update fleetd on devbox first: its node is too old to erase a bot, so nothing was deleted" } } });
  caps(["repos", "project_erase"]);
  // Its worktrees go only from a node that takes project settings.
  expect(await k.refused(admin, "project_remove", { ...app, removeWorktrees: true })).toBe("invalid");
  expect(await k.refused(key("read"), "project_remove", app)).toBe("forbidden");
  caps(["repos", "project_erase", "project_settings"]);
  // app holds api alone; api2 is shop's too, so it stays.
  await k.ok(operate, "project_repo_add", { ...app, path: "/work/api" });
  await settle();
  await k.ok(operate, "project_repo_add", { ...app, path: "/work/api2" });
  await settle();
  // shop held it too (an older hub shared a held checkout).
  const held = repos.byName(k.hub.db.conn, app, "api2")?.checkout;
  if (held === undefined) throw new Error("api2 not added");
  k.hub.db.transaction((c) => repos.attach(c, { machineId: "devbox", projectId: "shop" }, "api2", held));
  const checkout = (name: string) => repos.byName(k.hub.db.conn, app, name)?.checkout.projectId;
  const api = checkout("api");
  const api2 = checkout("api2");
  n.calls.length = 0;
  const out = await k.ok(admin, "project_remove", { ...app, removeWorktrees: true });
  expect(out).toEqual({
    ok: true,
    next: "Erased: its chat, memory, skills, variables, approvals and purchases, asks and decisions, orders and tasks, automations, kept browser sign-ins, MCP sign-ins, transcripts, attachments and screen recordings. Its folder, files and branches stay on the machine.",
  });
  // It leaves the list as Delete answers, before its node has taken it out.
  expect(store(k.hub).projectsShown("devbox").map((p) => p.projectId)).not.toContain("app");
  await deletesSettled();
  expect(n.calls.filter((c) => c.op === "project_remove")).toEqual([
    { op: "project_remove", projectId: "app", removeWorktrees: true, erase: true },
    { op: "project_remove", projectId: api as string, removeWorktrees: true },
  ]);
  // Erased in the hub, its mark included; the node's project_removed takes it and api out of the list.
  expect(k.hub.db.conn.query("SELECT COUNT(*) AS n FROM project_erases").get()).toEqual({ n: 0 });
  await settle();
  // Its people are told by its name, read before its node let it go.
  expect(events(k.hub).page(0, ["project.erased"]).events.map((e) => e.summary)).toEqual(["agent deleted the bot app"]);
  expect(store(k.hub).projectsList("devbox").map((p) => p.projectId).sort()).toEqual([api2 as string, "shop"].sort());
  // The log keeps that it went, which bot and by whom, and nothing else of it: told as Delete answered, and again once
  // its node had taken it out.
  expect(events(k.hub).page(0).events.filter((e) => e.type === "project.removed" && e.projectId === "app").map((e) => e.summary)).toEqual([
    `${operate.name} removed the bot "app"`,
    `${operate.name} removed the bot "app"`,
  ]);
  // Its folder goes only when asked, never a checkout's; shop holds api2 alone now, so it goes too.
  n.calls.length = 0;
  const folder = await k.ok(admin, "project_remove", { machineId: "devbox", projectId: "shop", removeFolder: true });
  expect(folder.next).toEndWith(", and its folder with everything in it.");
  await deletesSettled();
  expect(n.calls.filter((c) => c.op === "project_remove")).toEqual([
    { op: "project_remove", projectId: "shop", erase: true, removeFolder: true },
    { op: "project_remove", projectId: api2 as string },
  ]);
});

test("adding a bot's folder again while it is being deleted makes a new bot once the delete is done", async () => {
  const k = kit();
  const ex = executors(k.hub);
  store(k.hub).machineUpsert({ machineId: "devbox", name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: AT });
  let seq = 1;
  const ev = (event: unknown) => ex.handleFrame("devbox", { t: "machine_event", seq: ++seq, at: AT, event: event as never });
  const reply = (id: string, ok: unknown) => ex.handleFrame("devbox", { t: "session_reply", id, result: { ok: ok as never } });
  // Its node holds project_remove until `finish`, as while a busy agent stops.
  let finish: (() => void) | undefined;
  ex.attach("devbox", {
    linkId: 1,
    send(f) {
      const call = f.call;
      if (call.op === "project_remove") {
        finish = () => (ev({ type: "project_removed", projectId: call.projectId }), reply(f.id, { kind: "done" }));
        return;
      }
      if (call.op === "project_upsert") ev({ type: "project_upserted", projectId: call.projectId, title: call.title, workspaceRoot: call.workspaceRoot, updatedAt: AT });
      const out =
        call.op === "repo_inspect"
          ? { kind: "repo_facts", exists: true, isGit: false, workflowFiles: [] }
          : call.op === "repo_scan"
            ? { kind: "repos", cloneRoot: "/work", repos: [{ path: "/work/app" }] }
            : { kind: "done" };
      queueMicrotask(() => reply(f.id, out));
    },
  });
  await ex.awaitLive("devbox");
  ev({ type: "snapshot", projects: [{ projectId: "app", title: "app", workspaceRoot: "/work/app", updatedAt: AT }], sessions: [] });
  (link(k.hub) as unknown as { capabilities: Map<string, Set<string>> }).capabilities.set("devbox", new Set(["repos", "project_erase", "project_settings"]));
  await settle();
  await k.ok(admin, "project_remove", { machineId: "devbox", projectId: "app", removeWorktrees: true });
  // While it goes, its folder is in no bot.
  const found = await k.ok(admin, "project_discover", { github: false });
  expect(found.machines[0].repos).toEqual([{ path: "/work/app", name: "app" }]);
  // "Add the folder again" waits for the delete, then makes a new bot there.
  const readding = k.ok(admin, "project_add", { machineId: "devbox", path: "/work/app" });
  await settle();
  expect(finish).toBeDefined();
  finish!();
  const again = await readding;
  await deletesSettled();
  await settle();
  expect(again.created).toBe(true);
  expect(again.projectId).not.toBe("app");
  expect(store(k.hub).projectGet({ machineId: "devbox", projectId: "app" })).toBeUndefined();
  expect(store(k.hub).projectsShown("devbox").map((p) => p.projectId)).toEqual([again.projectId]);
});

test("a delete cut off picks up again once its machine's node has taken the hub's subscription, not before", async () => {
  const k = kit();
  const r = { machineId: "devbox", projectId: "app" };
  const ex = executors(k.hub);
  store(k.hub).machineUpsert({ machineId: "devbox", name: "devbox", nodeVersion: "1", status: "offline", lastSeenAt: AT });
  store(k.hub).projectsUpsertMany("devbox", [{ machineId: "devbox", projectId: "app", title: "app", workspaceRoot: "/work/app", lastActivityAt: AT } as never]);
  asked(k.hub, r, { removeWorktrees: true, removeFolder: false, by: { name: "Ada" } });
  (link(k.hub) as unknown as { capabilities: Map<string, Set<string>> }).capabilities.set("devbox", new Set(["repos", "project_erase", "project_settings"]));
  // The node's subscription is held, as while the hub stops its stale threads first.
  let subscribed: (() => void) | undefined;
  ex.sinks.beforeSubscribe = () => new Promise<void>((done) => (subscribed = done));
  follow(k.hub);
  const calls: string[] = [];
  ex.attach("devbox", {
    linkId: 1,
    send(f) {
      calls.push(f.call.op);
      queueMicrotask(() => ex.handleFrame("devbox", { t: "session_reply", id: f.id, result: { ok: { kind: "done" } } }));
    },
  });
  // Announced online before the node is live.
  events(k.hub).append({ at: AT, type: "machine.online", machineId: "devbox", summary: "devbox is online" });
  await settle();
  expect(ex.isConnected("devbox")).toBe(false);
  subscribed!();
  await ex.awaitLive("devbox");
  await settle();
  await deletesSettled();
  expect(calls).toContain("project_remove");
});

test("a delete its machine never finished is finished in the hub once that machine leaves the workspace", async () => {
  const k = kit();
  const r = { machineId: "devbox", projectId: "app" };
  store(k.hub).machineUpsert({ machineId: "devbox", name: "devbox", nodeVersion: "1", status: "offline", lastSeenAt: AT });
  store(k.hub).projectsUpsertMany("devbox", [{ machineId: "devbox", projectId: "app", title: "app", workspaceRoot: "/work/app", lastActivityAt: AT } as never]);
  asked(k.hub, r, { removeWorktrees: true, removeFolder: false, by: { name: "Ada" } });
  follow(k.hub);
  // Offline, it waits for its machine.
  expect(resume(k.hub)).toBe(0);
  store(k.hub).machineRemove("devbox");
  events(k.hub).append({ at: AT, type: "machine.removed", machineId: "devbox", summary: "devbox was removed from the workspace" });
  await settle();
  expect(store(k.hub).projectGet(r)).toBeUndefined();
  expect(k.hub.db.conn.query("SELECT COUNT(*) AS n FROM project_erases").get()).toEqual({ n: 0 });
  expect(events(k.hub).page(0, ["project.erased"]).events.map((e) => e.summary)).toEqual(["Ada deleted the bot app"]);
  expect(resume(k.hub)).toBe(0);
});

test("a bot made without a repo is Simple until it has one, and a person's pick of the view stays", async () => {
  const { hub, machine, add, ok } = await newWorkspace();
  gh({ hub }, { "repos/acme/shop": { default_branch: "main", allow_squash_merge: true } });
  const simple = (bot: { machineId: string; projectId: string }) => store(hub).projectGet(bot)?.simpleMode;
  const notes = await add({ create: true, title: "Notes", intro: false });
  const kept = await add({ create: true, title: "Kept", intro: false });
  expect(simple(notes)).toBe(true);
  // Turned on by a person while it already is: theirs from now on.
  await ok(key("admin", { human: true }), "project_settings_set", { ...kept, simpleMode: true });
  const coder = await add({ create: true, title: "Coder", intro: false });
  await ok(key("admin", { human: true }), "project_settings_set", { ...coder, simpleMode: false });
  expect(simple(coder)).toBe(false);
  for (const [bot, path] of [[notes, "/work/api"], [kept, "/work/web"]] as const) {
    machine.made.set(path, true);
    await ok(admin, "project_repo_add", { ...bot, path });
    await settle();
  }
  expect(simple(notes)).toBe(false);
  expect(simple(kept)).toBe(true);
});

test("a bot made for a repo or from a checkout keeps the developer view", async () => {
  const { hub, machine, add } = await newWorkspace();
  const simple = (bot: { machineId: string; projectId: string }) => store(hub).projectGet(bot)?.simpleMode;
  expect(simple(await add({ create: true, title: "Shop", gitInit: false, intro: true }))).toBe(false);
  machine.made.set("/work/shop", true);
  expect(simple(await add({ path: "/work/shop" }))).toBe(false);
});
