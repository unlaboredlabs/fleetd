// Adding, removing and inspecting projects against a fake node (crates/fleetd/src/hub/projects/create_tests.rs,
// repos_tests.rs, order_env_tests.rs): project_discover, project_add (path, create, clone), project_repo_add/list/
// remove, project_remove's gates, and an order's variables.
import { expect, test } from "bun:test";
import { executors } from "../src/hub/executor/index.ts";
import { link } from "../src/hub/link/index.ts";
import { clones } from "../src/hub/projects/add.ts";
import { asked } from "../src/hub/project_lead/erase.ts";
import { deletesSettled, follow, removeTiming, resume } from "../src/hub/projects/remove.ts";
import * as repos from "../src/hub/repos/store.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { gh, node, settle } from "./project-kit.ts";
import { AT, key, kit } from "./work-kit.ts";

const operate = key("operate");
const admin = key("admin");
const person = key("operate", { human: true, person: { personId: "p-ada", name: "Ada" } });
const added = (k: ReturnType<typeof kit>) => events(k.hub).page(0, ["project.added"]).events;
/** The approval mode `project_approvals` reports for a project on devbox, read by Ada. */
const mode = async (k: ReturnType<typeof kit>, projectId: unknown) => (await k.ok(person, "project_approvals", { machineId: "devbox", projectId })).approvals.mode;

test("a node too old to make a folder or read repos is told to update; a read key can't add", async () => {
  const k = kit();
  await node(k, ["repos"]);
  gh(k, {});
  const made = await k.call(operate, "project_add", { machineId: "devbox", create: true, title: "x" });
  (link(k.hub) as unknown as { capabilities: Map<string, Set<string>> }).capabilities.set("devbox", new Set());
  expect(await k.refused(operate, "project_add", { machineId: "devbox", path: "/x" })).toBe("failed");
  expect(await k.refused(key("read"), "project_add", { machineId: "devbox", path: "/x" })).toBe("forbidden");
  const found = await k.ok(key("read"), "project_discover", { github: false });
  expect(found.machines[0].problem).toMatchObject({ code: "node_too_old" });
});

test("a checkout on GitHub is inspected through gh, bound to its repo and base, and added once", async () => {
  const k = kit();
  const facts = { kind: "repo_facts" as const, exists: true, isGit: true, remote: "git@github.com:acme/shop.git", defaultBranch: "main", workflowFiles: [] };
  const n = await node(k, ["repos"], (call) => (call.op === "repo_inspect" && call.path === "/home/me/src/shop" ? { ok: facts } : undefined));
  gh(k, {
    "repos/acme/shop": { default_branch: "main", allow_squash_merge: true },
    "repos/acme/shop/branches/main": { protected: true },
    "repos/acme/shop/rules/branches/main": [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci" }] } }],
    "repos/acme/shop/rulesets": [],
    "repos/acme/shop/actions/workflows": { workflows: [{ name: "CI", state: "active", path: ".github/workflows/ci.yml" }] },
  });
  const dry = await k.ok(operate, "project_add", { machineId: "devbox", path: "/home/me/src/shop/", dryRun: true });
  expect(dry.inspect).toEqual({
    repo: "acme/shop",
    defaultBranch: "main",
    ci: { workflows: ["CI"], requiredChecks: ["ci"] },
    merge: { protected: true, rulesets: [], squashAllowed: true },
    leadNeeds: "ready: main requires ci; the train waits for them before each squash merge",
    notes: [],
  });
  expect(n.calls.some((c) => c.op === "project_upsert")).toBe(false);
  const out = await k.ok(person, "project_add", { machineId: "devbox", path: "/home/me/src/shop", title: "Shop" });
  expect(out.created).toBe(true);
  expect(out.next).toBe("ready: main requires ci; the train waits for them before each squash merge. Write to its lead with chat_send; it starts as the bot is made.");
  const r = { machineId: "devbox", projectId: out.projectId };
  expect(k.hub.db.conn.query("SELECT repo_key, base FROM work_projects").get()).toEqual({ repo_key: "github.com/acme/shop", base: "main" });
  expect(repos.own(k.hub.db.conn, r)).toMatchObject({ name: "shop", repoKey: "github.com/acme/shop", base: "main" });
  // A repo folder is open like any project.
  expect(k.hub.db.conn.query("SELECT 1 FROM project_settings WHERE only_me = 1").get()).toBeNull();
  await settle();
  expect(await mode(k, out.projectId)).toBe("yolo");
  // The same directory again is the same project; only a title other than its folder's name renames it.
  const again = await k.ok(operate, "project_add", { machineId: "devbox", path: "/home/me/src/shop" });
  expect([again.projectId, again.created]).toEqual([out.projectId, false]);
  expect(n.calls.filter((c) => c.op === "project_upsert")).toHaveLength(1);
  await k.ok(operate, "project_add", { machineId: "devbox", path: "/home/me/src/shop", title: "Storefront" });
  expect(n.calls.filter((c) => c.op === "project_upsert").at(-1)).toMatchObject({ projectId: out.projectId, title: "Storefront" });
  // A path that isn't there.
  expect(await k.refused(operate, "project_add", { machineId: "devbox", path: "/nope" })).toBe("not_found");
});

test("a clone streams its progress, then lands as a bot with its addId", async () => {
  const k = kit();
  clones(k.hub);
  let cloned: (() => void) | undefined;
  const facts = { kind: "repo_facts" as const, exists: true, isGit: true, remote: "https://github.com/acme/shop", defaultBranch: "main", workflowFiles: [] };
  const n = await node(k, ["repos"], (call) => {
    if (call.op === "repo_inspect") return call.path === "/home/me/src/shop" && cloned === undefined ? { ok: { kind: "repo_facts", exists: false, isGit: false } } : { ok: facts };
    return undefined;
  });
  gh(k, { "repos/acme/shop": { default_branch: "main", allow_squash_merge: true } });
  // The clone answers only once the test lets it.
  const ex = executors(k.hub);
  const real = ex.call.bind(ex);
  ex.call = (async (m, op, call, wait) => {
    if (call.op !== "repo_clone") return real(m, op, call, wait);
    n.calls.push(call);
    return new Promise((resolve) => {
      cloned = () => resolve(facts);
    });
  }) as typeof ex.call;
  const dry = await k.ok(operate, "project_add", { url: "https://github.com/acme/shop/tree/main", dryRun: true, machineId: "devbox" });
  expect(dry.clone).toEqual({ machineId: "devbox", path: "/home/me/src/shop", exists: false, sameRemote: false });
  expect(dry.next).toBe("project_add clones it to /home/me/src/shop.");
  const out = await k.ok(person, "project_add", { url: "acme/shop", machineId: "devbox" });
  expect(typeof out.addId).toBe("string");
  expect(out).toMatchObject({ machineId: "devbox", path: "/home/me/src/shop", created: true });
  expect(out.projectId).toBeUndefined();
  expect(n.calls.find((c) => c.op === "repo_clone")).toEqual({ op: "repo_clone", addId: out.addId, url: "https://github.com/acme/shop", dest: "/home/me/src/shop" });
  ex.handleFrame("devbox", { t: "clone_progress", addId: out.addId, phase: "receiving", percent: 40, detail: "12 MiB" });
  ex.handleFrame("devbox", { t: "clone_progress", addId: out.addId, phase: "receiving", percent: 41 });
  expect(cloned).toBeDefined();
  cloned?.();
  await settle();
  await settle();
  const progress = events(k.hub).page(0, ["project.clone_progress"]).events;
  expect(progress.map((e) => e.summary)).toEqual([
    "cloning acme/shop on devbox: starting",
    "cloning acme/shop on devbox: receiving 40%",
    "cloning acme/shop on devbox: inspecting",
  ]);
  expect(progress[1]?.data).toEqual({ addId: out.addId, repo: "acme/shop", path: "/home/me/src/shop", phase: "receiving", percent: 40, detail: "12 MiB" });
  const landed = added(k);
  expect(landed).toHaveLength(1);
  expect(landed[0]?.data).toMatchObject({ addId: out.addId, title: "shop", path: "/home/me/src/shop", created: true });
  expect(await mode(k, landed[0]?.projectId)).toBe("yolo");
});

test("another bot's folder added by path is never taken, and a bot archived as a repo before takes no repo", async () => {
  const k = kit();
  const n = await node(k, ["repos"], (call) =>
    call.op === "repo_inspect" ? { ok: { kind: "repo_facts", exists: true, isGit: true, workflowFiles: [] } } : undefined,
  );
  gh(k, {});
  n.event({ type: "project_upserted", projectId: "web", title: "Web", workspaceRoot: "/home/me/web", updatedAt: AT });
  n.event({ type: "project_upserted", projectId: "site", title: "Site", workspaceRoot: "/home/me/site", updatedAt: AT });
  await settle();
  const web = { machineId: "devbox", projectId: "web" };
  const site = { machineId: "devbox", projectId: "site" };
  k.hub.db.conn.run("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES ('devbox', 'site', 'th-site', '2026-11-01T00:00:00Z', 1)");
  // Site's folder holds a repo with no GitHub remote: nothing to copy, so refused, and Site stays a bot of its own.
  const out = await k.call(operate, "project_repo_add", { ...web, path: "/home/me/site" });
  expect(out).toMatchObject({ error: { error: { code: "invalid", message: "/home/me/site is the bot Site's folder, and its repo isn't on GitHub to copy." } } });
  expect(repos.holders(k.hub.db.conn, site)).toEqual([]);
  // Held as web's repo by an older hub: archived, and it takes no repo.
  k.hub.db.transaction((c) => repos.attach(c, web, "site", site));
  const refused = await k.call(operate, "project_repo_add", { ...site, path: "/home/me/web" });
  expect(refused).toMatchObject({ error: { error: { code: "invalid", message: "This bot is archived: its directory is repo site of bot web on devbox." } } });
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
    next: "Erased: its chat, memory, skills, approvals and purchases, asks and decisions, orders and tasks, automations, kept browser sign-ins, transcripts, attachments and screen recordings. Its folder, files and branches stay on the machine.",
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

test("a delete answers before its node takes the bot out, and one its node never finished picks up again with the same ask", async () => {
  const k = kit();
  const app = { machineId: "devbox", projectId: "app" };
  let refusing = true;
  const n = await node(k, ["repos", "project_erase", "project_settings"], (call) =>
    call.op === "project_remove" && refusing ? { err: { code: "internal", message: "its agents are still stopping" } } : undefined,
  );
  n.event({ type: "project_upserted", projectId: "app", title: "app", workspaceRoot: "/work/app", updatedAt: AT });
  await settle();
  const retryMs = removeTiming.retryMs;
  removeTiming.retryMs = 1;
  try {
    const out = await k.ok(admin, "project_remove", { ...app, removeWorktrees: true, removeFolder: true });
    expect(out.next).toEndWith(", and its folder with everything in it.");
    // Gone from every list, and every app told, before its node answered.
    expect(store(k.hub).projectsShown().map((p) => p.projectId)).not.toContain("app");
    expect(events(k.hub).page(0, ["project.removed"]).events.map((e) => e.projectId)).toEqual(["app"]);
    // A second Delete while the first goes on asks its node nothing more.
    await k.ok(admin, "project_remove", { ...app, removeWorktrees: true, removeFolder: true });
    await deletesSettled();
    expect(n.calls.filter((c) => c.op === "project_remove")).toHaveLength(3);
    // Its node never took it out: the hub still has it, marked, and shows it nowhere.
    expect(store(k.hub).projectGet(app)).toBeDefined();
    expect(store(k.hub).projectsShown().map((p) => p.projectId)).not.toContain("app");
    // As at the hub's next start: the same ask again, and this time it goes.
    refusing = false;
    n.calls.length = 0;
    expect(resume(k.hub)).toBe(1);
    await deletesSettled();
    await settle();
    expect(n.calls.filter((c) => c.op === "project_remove")).toEqual([{ op: "project_remove", projectId: "app", removeWorktrees: true, erase: true, removeFolder: true }]);
    expect(store(k.hub).projectGet(app)).toBeUndefined();
    expect(k.hub.db.conn.query("SELECT COUNT(*) AS n FROM project_erases").get()).toEqual({ n: 0 });
    expect(events(k.hub).page(0, ["project.erased"]).events.map((e) => e.summary)).toEqual([`${admin.name} deleted the bot app`]);
    // Nothing is left to pick up.
    expect(resume(k.hub)).toBe(0);
  } finally {
    removeTiming.retryMs = retryMs;
  }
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
