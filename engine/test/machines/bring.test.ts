// A computer leaves the team with a bot whose repo is only on it (src/machines/bring.ts): the repo comes along with its
// whole Git history, and is put back on the next computer the bot runs on. What can't be brought is named, bot by bot,
// before anything is removed. Over the real link: fleetd's fake node answers with the real node's own copies
// (fleetd/src/node/sessions) of real repos.
import { afterAll, afterEach, beforeAll, expect, mock, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { CAP_DETACHED, CAP_EXACT_REVIEW, CAP_FOLDER_CHECKED, CAP_FOLDER_COPY, CAP_FOLDER_MAKE, CAP_FOLDER_RESTORE, CAP_GIT_HISTORY, CAP_MCP_SERVERS, CAP_PROJECT_ERASE, CAP_PROJECT_SETTINGS, CAP_REPOS } from "fleetd/shared/node_link";
import { FOLDER_NOT_EMPTY, type SessionCall, type SessionLaunch } from "fleetd/shared/sessions";
import { folderCopyOf, restoreFolderPiece } from "../../../fleetd/src/node/sessions/folder_copy.ts";
import { historyCopyOf, restoreHistoryPiece } from "../../../fleetd/src/node/sessions/history_copy.ts";
import { objects } from "../../src/artifacts/objects.ts";
import { append, type Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { botAt, takePieces } from "../../src/leads/folder_copies.ts";
import { ensureOnOwnMachine, pullFolder } from "../../src/leads/folders.ts";
import { pullHistory } from "../../src/leads/history.ts";
import { reposBlock } from "fleetd/hub/leads/prompt";
import type { Caller } from "../../src/area.ts";
import { pickMoveTarget } from "../../src/leads/failover.ts";
import { pickForNewLead } from "../../src/leads/place.ts";
import { reposOn, worksIn } from "../../src/leads/runs_on.ts";
import { start } from "../../src/leads/start.ts";
import { WAIT } from "../../src/machines/bring.ts";
import * as provided from "../../src/plugs.ts";
import * as plugs from "../../src/plugs/machines.ts";
import * as where from "../../src/plugs/tasks.ts";
import { erase } from "../../src/projects/erase.ts";
import { ERASED } from "../../src/projects/erased.ts";
import { pass } from "../../src/projects/loops.ts";
import { REMOVE_WAIT } from "../../src/projects/remove.ts";
import { STAND_INS } from "../../src/projects/seams.ts";
import { list } from "../../src/projects/repos.ts";
import { projectForget, repos } from "../../src/projects/store.ts";
import { follower } from "../../src/tasks/follow.ts";
import { reach, starts } from "../../src/tasks/launch.ts";
import { change, HOSTED } from "../../src/tasks/slots.ts";
import { type PrPorts, prNow } from "../../src/tasks/pr.ts";
import { checkoutAt, checkoutOf } from "../../src/train/checkout.ts";
import { startsOn } from "../../src/train/picked.ts";
import { s3StandIn } from "../artifacts/s3.ts";
import { asTeam, envPatch, key, mcpClient, project, startPair, stopTeamsCluster, type TestDb, waitUntil } from "../harness.ts";
import { clock, fresh, type TestTeam } from "../link/fixtures.ts";
import { standIn } from "../stand_in.ts";
import { type Answer, type Machine, online, running } from "../tasks/machine.ts";

setDefaultTimeout(60_000);
const s3 = s3StandIn();
const dir = mkdtempSync(join(tmpdir(), "bring-"));
let restoreEnv: () => void = () => {};
let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];

beforeAll(async () => {
  restoreEnv = envPatch(s3.env());
  ({ db, one, two } = await startPair({ clock }));
});
const wait = WAIT.ms;
afterEach(() => {
  mock.restore();
  WAIT.ms = wait;
  s3.putGate = () => undefined;
  s3.failing = () => false;
});
afterAll(async () => {
  await stopTeamsCluster(teams, db, one, two);
  restoreEnv();
  s3.stop();
  rmSync(dir, { recursive: true, force: true });
});

const git = (at: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", at, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const commit = (at: string, file: string, text: string) => {
  writeFileSync(join(at, file), text);
  git(at, "add", file);
  git(at, "commit", "-q", "-m", `add ${file}`);
  return git(at, "rev-parse", "HEAD");
};
const newRepo = (at: string) => {
  mkdirSync(at, { recursive: true });
  git(at, "init", "-q", "-b", "main");
  commit(at, "README.md", "hello");
};

/** The repo's `main` is on its host, at `url`. */
const pushed = (at: string, url: string) => {
  git(at, "remote", "add", "origin", url);
  git(at, "update-ref", "refs/remotes/origin/main", "main");
};

const COPIES = [CAP_FOLDER_COPY, CAP_GIT_HISTORY];
const ALL = [...COPIES, CAP_FOLDER_RESTORE, CAP_FOLDER_MAKE, CAP_REPOS, CAP_FOLDER_CHECKED];

/** A computer of the team's whose bots' folders are under `dir`: it answers copies and git as a real one. `before`
 * looks at each call first. */
function computer(t: TestTeam, machineId: string, capabilities = ALL, before: (call: SessionCall, m: Machine) => Answer | Promise<Answer> = () => undefined, key?: Machine["node"]["key"], run?: () => undefined): Promise<Machine> {
  const home = join(dir, t.name, machineId);
  mkdirSync(home, { recursive: true });
  const folders = new Map<string, string>();
  const folder = (id: string) => folders.get(id) ?? join(home, id);
  const answer = async (call: SessionCall, m: Machine): Promise<Answer> => {
    const given = await before(call, m);
    if (given) return given;
    try {
      switch (call.op) {
        case "folder_copy":
          return { kind: "folder_copy", ...(await folderCopyOf(call.projectId, folder(call.projectId), call.sha256 ? { sha256: call.sha256, ...(call.offset ? { offset: call.offset } : {}) } : undefined)) };
        case "history_copy":
          return { kind: "history_copy", ...(await historyCopyOf(home, call.projectId, folder(call.projectId), call)) };
        case "folder_restore":
          restoreFolderPiece(home, { ...call, data: Buffer.from(call.dataB64, "base64") });
          return { kind: "done" };
        case "history_restore":
          return { kind: "history_restore", hasGit: await restoreHistoryPiece(home, { ...call, data: Buffer.from(call.dataB64, "base64") }) };
        case "repo_scan":
          return { kind: "repos", cloneRoot: home, projectsRoot: home, repos: [] } as Answer;
        case "folder_make":
          if (existsSync(call.path) && readdirSync(call.path).length > 0) throw new Error(`${FOLDER_NOT_EMPTY}${call.path}`);
          mkdirSync(call.path, { recursive: true });
          return { kind: "folder", path: call.path } as Answer;
        case "repo_clone":
          if (existsSync(call.dest)) return { kind: "done" };
          newRepo(call.dest);
          pushed(call.dest, call.url);
          return { kind: "done" };
        case "launch":
          return { kind: "launched", summary: running(call.sessionId, call.runId) };
        case "default_branch":
          return { kind: "default_branch", branch: "main" };
        case "project_upsert":
          folders.set(call.projectId, call.workspaceRoot);
          return { kind: "done" };
        case "repo_inspect":
        case "send":
          // Refused at once: the job that asks would wait for an answer, and with it the round it runs in.
          return { err: { code: "invalid", message: `nothing to say to ${call.op}` } };
        default:
          return undefined;
      }
    } catch (error) {
      return { err: { code: "invalid", message: (error as Error).message } };
    }
  };
  return online(t, 0, answer, {
    machineId,
    capabilities,
    ...(key ? { key } : {}),
    run: run ?? ((cwd, argv) => {
      const r = spawnSync(argv[0]!, argv.slice(1), { cwd, encoding: "utf8" });
      return { exitCode: r.status ?? 1, outputTail: r.stdout + r.stderr };
    }),
  });
}

/** One of the workspace's own rounds: its projects' background pass, and every job it has, due or not. */
const round = async (t: TestTeam) => {
  await pass(one.service, STAND_INS, t.id);
  await db.admin`update jobs set due_at = now() - interval '1 second' where team_id = ${t.id}`;
  await Promise.all([one.jobs(), two.jobs()]);
};

let names = 0;
/** A team, its owner's client, and bots on "devbox": each `[id, title, repo key]` in a new repo of its own. */
async function withBots(bots: [string, string, string?][]) {
  // Alive still, however slow the tests before were: an instance's computers go with it.
  await Promise.all([one.beat(), two.beat()]);
  const t = await fresh(db, `bring${++names}`, [one.httpPort, two.httpPort], one);
  teams.push(t);
  const root = (id: string) => join(dir, t.name, "devbox", id);
  for (const [id, title, repoKey] of bots) {
    newRepo(root(id));
    await asTeam(db, t.id, async (tx) => {
      await tx`insert into projects (machine_id, project_id, search, last_activity_at, data)
        values ('devbox', ${id}, ${id}, '', ${{ machineId: "devbox", projectId: id, title, workspaceRoot: root(id), threads: { running: 0, waiting: 0, idle: 0, failed: 0 }, lastActivityAt: "" }}::jsonb)`;
      await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key)
        values ('devbox', ${id}, ${id}, 'devbox', ${id}, ${repoKey ?? null})`;
    });
  }
  const person = await mcpClient([one.httpPort], t.name, await key(db, t.id, "desk", { role: "admin", human: true }));
  const remove = (more: Record<string, unknown> = {}) => person.call<{ refused?: { code: string; message: string; fix?: string }; said?: string[] }>("machine_remove", { machineId: "devbox", ...more });
  /** The bot's folder on `on` once it runs there. */
  const runOn = async (id: string, on: string) => {
    const [bot] = await db.admin<{ machine_id: string }[]>`select machine_id from projects where team_id = ${t.id} and project_id = ${id}`;
    return (await ensureOnOwnMachine(one.service, t.id, { machineId: bot!.machine_id, projectId: id }, on))!;
  };
  /** The keys of the bot's kept history. */
  const kept = (id: string) => [...s3.objects.keys()].filter((k) => k.startsWith(`t/${t.id}/hosted/b/${id}/history/`));
  /** Which computer each bot is on, to see that nothing moved. */
  const at = async () => (await db.admin<{ machine_id: string }[]>`select machine_id from projects where team_id = ${t.id} order by project_id`).map((r) => r.machine_id);
  return { t, root, remove, at, runOn, kept, person };
}

test("a bot's repo that is on no host comes along with every branch, tag, stash and worktree's commit, and is put back on its next computer", async () => {
  const { t, root, remove } = await withBots([["p1", "Notes"]]);
  const repo = root("p1");
  git(repo, "tag", "-a", "v1", "-m", "one");
  git(repo, "branch", "idea");
  git(repo, "worktree", "add", "-q", "-b", "agent/work", join(dir, t.name, "work"));
  const agents = commit(join(dir, t.name, "work"), "agent.txt", "an agent's work");
  git(repo, "worktree", "add", "-q", "--detach", join(dir, t.name, "loose"));
  const loose = commit(join(dir, t.name, "loose"), "loose.txt", "on no branch");
  writeFileSync(join(repo, "README.md"), "set aside");
  git(repo, "stash");
  const last = commit(repo, "plan.md", "the plan");
  writeFileSync(join(repo, "draft.md"), "not committed yet");
  await computer(t, "devbox");

  expect((await remove()).refused).toBeUndefined();
  expect(await t.machine("devbox")).toBeUndefined();

  await computer(t, "laptop");
  const [bot] = await db.admin<{ machine_id: string }[]>`select machine_id from projects where team_id = ${t.id}`;
  const back = await ensureOnOwnMachine(one.service, t.id, { machineId: bot!.machine_id, projectId: "p1" }, "laptop");
  expect(git(back!, "rev-parse", "main", "idea^{commit}", "v1^{commit}", "agent/work")).toBe([last, git(repo, "rev-parse", "idea"), git(repo, "rev-parse", "v1^{commit}"), agents].join("\n"));
  expect(git(back!, "cat-file", "-t", loose)).toBe("commit");
  expect(git(back!, "show", "stash@{0}:README.md")).toBe("set aside");
  expect(git(back!, "status", "--porcelain")).toBe("?? draft.md");
  expect(readFileSync(join(back!, "draft.md"), "utf8")).toBe("not committed yet");

  // It is the team's: counted in its storage, and gone with the bot.
  const kept = () => [...s3.objects.keys()].filter((k) => k.startsWith(`t/${t.id}/hosted/b/p1/history/`)).length;
  expect(kept()).toBe(1);
  const gone = { machineId: bot!.machine_id, projectId: "p1" };
  await one.service.db.transaction(t.id, async (tx) => {
    await erase(tx, { ...STAND_INS.erasing, ...ERASED }, gone);
    await projectForget(tx, gone);
  });
  await waitUntil(() => kept() === 0, "its copy to go", { between: () => round(t) });
});

test("of two bots on it, the one whose history can't be read is named with why and nothing is removed; asked again once it can, both come along", async () => {
  const { t, root, remove, at } = await withBots([["p1", "Notes"], ["p2", "Shop"]]);
  const sha = git(root("p2"), "rev-parse", "HEAD:README.md");
  const object = join(root("p2"), ".git/objects", sha.slice(0, 2), sha.slice(2));
  const bytes = readFileSync(object);
  rmSync(object);
  await computer(t, "devbox");
  const { refused } = await remove();
  expect(refused).toMatchObject({ code: "invalid" });
  expect(refused!.message).toStartWith("Nothing was removed yet: some work may be only on devbox. Shop: its Git history couldn't be copied: ");
  expect(refused!.message).not.toContain("Notes");
  expect(await at()).toEqual(["devbox", "devbox"]);
  expect((await t.machine("devbox"))?.status).toBe("online");

  writeFileSync(object, bytes);
  expect((await remove()).refused).toBeUndefined();
  expect(await at()).not.toContain("devbox");
});

test("a computer that goes away halfway loses nothing: the bot is named, nothing is removed, and once it is back the removal goes through", async () => {
  const { t, remove, at } = await withBots([["p1", "Notes"]]);
  const m = await computer(t, "devbox", ALL, (call, me) => {
    if (call.op === "history_copy") me.node.ws.close();
    return undefined;
  });
  const { refused } = await remove();
  expect(refused!.message).toContain("Notes: its Git history couldn't be copied: ");
  expect(await at()).toEqual(["devbox"]);
  // Known to be offline by now: the same, at once.
  expect((await remove()).refused!.message).toContain("Notes: its Git history couldn't be copied: devbox is offline.");
  expect([...s3.objects.keys()].filter((k) => k.startsWith(`t/${t.id}/hosted/`))).toEqual([]);

  const again = await computer(t, "devbox", COPIES, undefined, m.node.key);
  await again.node.tag("welcome");
  expect((await remove()).refused).toBeUndefined();
  expect(await t.machine("devbox")).toBeUndefined();
});

test("a history bigger than what is free in the workspace's storage is said, and so is a computer whose fleetd is too old", async () => {
  standIn(plugs, "keepOf", async () => ({ recordingsDays: 30, capBytes: 2 * 1024 * 1024 }));
  const full = await withBots([["p1", "Notes"]]);
  commit(full.root("p1"), "film.bin", randomBytes(2 * 1024 * 1024).toString("base64"));
  await computer(full.t, "devbox");
  expect((await full.remove()).refused!.message).toContain("Notes: its Git history couldn't be copied: its Git history is bigger than 2 MB, all that is free in the workspace's storage.");
  expect(await full.at()).toEqual(["devbox"]);

  const old = await withBots([["p1", "Notes"]]);
  await computer(old.t, "devbox", [CAP_FOLDER_COPY]);
  expect((await old.remove()).refused!.message).toContain("Notes: its Git history couldn't be copied: fleetd on devbox is too old for that: update it first.");
  expect(await old.at()).toEqual(["devbox"]);
});

test("a repo with a host isn't copied, but the commits and stashes it may not have are counted and named; force leaves them there and says so", async () => {
  const { t, root, remove, at } = await withBots([["p1", "Shop", "github.com/acme/shop"], ["p2", "Site", "github.com/acme/site"]]);
  for (const id of ["p1", "p2"]) {
    git(join(dir, t.name), "clone", "-q", "--bare", root(id), `${id}.git`);
    git(root(id), "remote", "add", "origin", join(dir, t.name, `${id}.git`));
    git(root(id), "fetch", "-q");
    git(root(id), "remote", "set-url", "origin", `https://github.com/acme/${id}.git`);
  }
  writeFileSync(join(root("p1"), "README.md"), "set aside");
  git(root("p1"), "stash");
  commit(root("p1"), "a.md", "a");
  git(root("p1"), "checkout", "-q", "--detach");
  commit(root("p1"), "b.md", "b");
  const m = await computer(t, "devbox");
  const lost = `Shop: 2 commits and 1 stash in ${root("p1")} may not be on the repo's host.`;
  const { refused } = await remove();
  expect(refused!.message).toBe(`Nothing was removed yet: some work may be only on devbox. ${lost}`);
  expect(await at()).toEqual(["devbox", "devbox"]);

  const done = await remove({ force: true });
  expect(done.refused).toBeUndefined();
  expect(JSON.stringify(done)).toContain(`left only on devbox: ${lost}`);
  expect(await at()).not.toContain("devbox");
  expect(m.calls.some((c) => c.op === "history_copy")).toBe(false);
  expect(existsSync(join(root("p1"), ".git"))).toBe(true);
});

test("a repo with a host on a computer that is offline is said to be unchecked, never to have nothing", async () => {
  const { t, root, remove } = await withBots([["p1", "Shop", "github.com/acme/shop"]]);
  const m = await computer(t, "devbox");
  rmSync(join(root("p1"), ".git"), { recursive: true });
  writeFileSync(join(root("p1"), ".git"), "gitdir: /nowhere\n");
  expect((await remove()).refused!.message).toContain(`Shop: whether everything in ${root("p1")} is on the repo's host couldn't be checked: git failed there: `);
  m.node.ws.close();
  await m.node.closed;
  const { refused } = await remove();
  expect(refused!.message).toContain(`Shop: whether everything in ${root("p1")} is on the repo's host couldn't be checked: `);
});

test("a commit made while the copies are under way comes along, also when the removal is asked for again meanwhile", async () => {
  const { t, root, remove, runOn } = await withBots([["p1", "Notes"], ["p2", "Shop"]]);
  let last = "";
  const go = Promise.withResolvers<undefined>();
  let slow = true;
  await computer(t, "devbox", ALL, async (call) => {
    if (call.op === "folder_copy" && call.projectId === "p2" && !last) last = commit(root("p2"), "late.md", "written during the copy");
    if (call.op === "history_copy" && call.projectId === "p1" && slow) {
      slow = false;
      await go.promise;
    }
    return undefined;
  });
  WAIT.ms = 1_000;
  expect((await remove()).refused!.message).toContain("Notes: its files and Git history are still being copied: try again in a few minutes.");
  WAIT.ms = wait;
  const again = remove();
  const later = commit(root("p1"), "later.md", "written between the two");
  go.resolve(undefined);
  expect((await again).refused).toBeUndefined();
  await computer(t, "laptop");
  expect(git(await runOn("p1", "laptop"), "rev-parse", "main")).toBe(later);
  const shop = await runOn("p2", "laptop");
  expect(git(shop, "rev-parse", "main")).toBe(last);
  expect(readFileSync(join(shop, "late.md"), "utf8")).toBe("written during the copy");
});

test("a repo with no commit yet keeps its files", async () => {
  const { t, root, remove, runOn } = await withBots([["p1", "Notes"]]);
  rmSync(join(root("p1"), ".git"), { recursive: true });
  git(root("p1"), "init", "-q");
  writeFileSync(join(root("p1"), "draft.md"), "not committed yet");
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();
  await computer(t, "laptop");
  expect(readFileSync(join(await runOn("p1", "laptop"), "draft.md"), "utf8")).toBe("not committed yet");
});

test("the repo of a bot that runs elsewhere by now is named when its history there is no copy of the one kept", async () => {
  const { t, root, remove, at } = await withBots([["p1", "Notes"]]);
  await computer(t, "devbox");
  await computer(t, "laptop");
  await asTeam(db, t.id, async (tx) => {
    await tx`update projects set machine_id = 'laptop', data = data || '{"machineId":"laptop","workspaceRoot":"/elsewhere"}'::jsonb`;
    await tx`update repos set machine_id = 'laptop', checkout_machine_id = 'laptop'`;
    await tx`insert into project_checkouts (bot_machine_id, bot_project_id, run_machine_id, node_project_id, workspace_root, updated_ms) values ('laptop', 'p1', 'devbox', 'p1', ${root("p1")}, 1)`;
  });
  expect((await remove()).refused!.message).toContain(`Notes: its Git history in ${root("p1")}, where it worked before, may be nowhere else.`);
  expect((await remove({ force: true })).refused).toBeUndefined();
  expect(await at()).toEqual(["laptop"]);
});

test("a repo known to have a host is counted whole once it has no remote but one on the same disk", async () => {
  const { t, root, remove } = await withBots([["p1", "Shop", "github.com/acme/shop"], ["p2", "Site", "github.com/acme/site"]]);
  for (const id of ["p1", "p2"]) {
    git(join(dir, t.name), "clone", "-q", "--bare", root(id), `${id}.git`);
    git(root(id), "remote", "add", "origin", join(dir, t.name, `${id}.git`));
    git(root(id), "fetch", "-q");
  }
  git(root("p1"), "remote", "remove", "origin");
  await computer(t, "devbox");
  const { refused } = await remove();
  expect(refused!.message).toContain(`Shop: 1 commit in ${root("p1")} may not be on the repo's host.`);
  expect(refused!.message).toContain(`Site: 1 commit in ${root("p2")} may not be on the repo's host.`);
});

test("a removal answers in time however slow the computer is: what it couldn't look at is named, and nothing starts after", async () => {
  const slow = Array.from({ length: 9 }, (_, i): [string, string, string] => [`s${i}`, `Shop ${i}`, `github.com/acme/s${i}`]);
  const { t, remove, at } = await withBots([...slow, ["z1", "Tasks"], ["z2", "Writing"]]);
  let m!: Machine;
  // Its git answers nothing.
  m = await computer(t, "devbox", ALL, undefined, undefined, () => undefined);
  WAIT.ms = 700;
  const from = performance.now();
  const { refused } = await remove();
  expect(performance.now() - from).toBeLessThan(5_000);
  expect(refused!.message).toContain("Shop 0: whether everything in ");
  for (const title of ["Shop 8", "Tasks", "Writing"]) expect(refused!.message).toContain(`${title}: there was no time left to look at its work there: try again in a few minutes.`);
  expect(m.calls.some((c) => c.op === "history_copy")).toBe(false);
  expect(new Set(await at())).toEqual(new Set(["devbox"]));
});

/** A bot of its own on "devbox" that nobody has looked at. */
const added = async (t: TestTeam, id: string, title: string, workspaceRoot: string) => {
  newRepo(workspaceRoot);
  await asTeam(db, t.id, async (tx) => {
    await tx`insert into projects (machine_id, project_id, search, last_activity_at, data)
      values ('devbox', ${id}, ${id}, '', ${{ machineId: "devbox", projectId: id, title, workspaceRoot, threads: { running: 0, waiting: 0, idle: 0, failed: 0 }, lastActivityAt: "" }}::jsonb)`;
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id) values ('devbox', ${id}, ${id}, 'devbox', ${id})`;
  });
};

test("a bot added while another is copied comes along; one added at the very end stops the removal", async () => {
  const { t, root, remove, runOn, at } = await withBots([["p1", "Notes"]]);
  let step = 0;
  await computer(t, "devbox", ALL, async (call) => {
    if (call.op !== "history_copy" || call.projectId !== "p1") return undefined;
    if (step === 0) await added(t, "p2", "Plans", root("p2"));
    // Everything is kept by now: this look finds nothing new.
    if (step === 2) await added(t, "p3", "Shop", root("p3"));
    step++;
    return undefined;
  });
  expect((await remove()).refused!.message).toBe("Nothing was removed yet: a bot came to devbox while its bots' work was copied.");
  expect(await at()).toEqual(["devbox", "devbox", "devbox"]);
  expect((await t.machine("devbox"))?.status).toBe("online");
  expect((await remove()).refused).toBeUndefined();
  await computer(t, "laptop");
  for (const id of ["p2", "p3"]) expect(git(await runOn(id, "laptop"), "rev-parse", "main")).toBe(git(root(id), "rev-parse", "main"));
});

/** Holds the first object of a history until told to go on: `held` once it is there. */
const holdFirst = () => {
  const [held, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let first = true;
  s3.putGate = (key) => {
    if (!first || !key.includes("/history/")) return undefined;
    first = false;
    held.resolve();
    return go.promise;
  };
  return { held: held.promise, go: () => go.resolve() };
};

test("of two copies of a history the one begun last is kept, whichever ends first", async () => {
  const { t, root, kept, runOn, remove } = await withBots([["p1", "Notes"]]);
  await computer(t, "devbox");
  const ref = { machineId: "devbox", projectId: "p1" };
  const gate = holdFirst();
  const older = pullHistory(one.service, t.id, ref, "devbox");
  await gate.held;
  clock.at += 1_000;
  const last = commit(root("p1"), "b.md", "b");
  await pullHistory(two.service, t.id, ref, "devbox");
  const newest = kept("p1");
  gate.go();
  await older;
  expect(newest).toHaveLength(1);
  expect(kept("p1")).toEqual(newest);
  expect((await remove()).refused).toBeUndefined();
  await computer(t, "laptop");
  expect(git(await runOn("p1", "laptop"), "rev-parse", "main")).toBe(last);
});

test("a bot deleted while its history is copied leaves nothing of it", async () => {
  const { t, kept } = await withBots([["p1", "Notes"]]);
  await computer(t, "devbox");
  const ref = { machineId: "devbox", projectId: "p1" };
  const gate = holdFirst();
  const copying = pullHistory(one.service, t.id, ref, "devbox");
  await gate.held;
  await one.service.db.transaction(t.id, async (tx) => {
    await erase(tx, { ...STAND_INS.erasing, ...ERASED }, ref);
    await projectForget(tx, ref);
  });
  gate.go();
  await copying;
  expect(kept("p1")).toEqual([]);
  expect(await db.admin`select 1 from hosted_copies where team_id = ${t.id}`).toHaveLength(0);
});

test("a computer with an older copy of the repo gets the kept history into it, and keeps what only it has", async () => {
  const { t, root, remove, runOn } = await withBots([["p1", "Notes"]]);
  await computer(t, "laptop");
  const old = join(dir, t.name, "laptop", "p1");
  git(dir, "clone", "-q", root("p1"), old);
  git(old, "remote", "remove", "origin");
  const mine = commit(old, "mine.md", "only on the laptop");
  await asTeam(db, t.id, (tx) => tx`insert into project_checkouts (bot_machine_id, bot_project_id, run_machine_id, node_project_id, workspace_root, updated_ms) values ('devbox', 'p1', 'laptop', 'p1', ${old}, 1)`);
  const last = commit(root("p1"), "b.md", "b");
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();
  expect(await runOn("p1", "laptop")).toBe(old);
  expect(git(old, "rev-parse", "main")).toBe(last);
  expect(git(old, "branch", "--format=%(refname:short)", "--contains", mine)).toBe(`before-${mine.slice(0, 7)}/main`);
  expect(readFileSync(join(old, "b.md"), "utf8")).toBe("b");
});

test("a computer too old to put the history back is said before work starts there; so is a store that can't be read, and the next try works", async () => {
  const { t, root, remove, runOn } = await withBots([["p1", "Notes"]]);
  writeFileSync(join(root("p1"), ".fleetd-history"), "a file of the bot's own");
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();
  const old = await computer(t, "old", ALL.filter((c) => c !== CAP_GIT_HISTORY));
  await expect(runOn("p1", "old")).rejects.toThrow("fleetd on old is too old to put Notes's Git history back.");
  expect(old.calls.some((c) => c.op === "project_upsert")).toBe(false);

  const laptop = await computer(t, "laptop");
  s3.failing = (key) => key.includes("/history/");
  await expect(runOn("p1", "laptop")).rejects.toThrow();
  expect(laptop.calls.some((c) => c.op === "project_upsert")).toBe(false);
  s3.failing = () => false;
  const back = await runOn("p1", "laptop");
  expect(git(back, "rev-parse", "main")).toBe(git(root("p1"), "rev-parse", "main"));
  expect(readFileSync(join(back, ".fleetd-history"), "utf8")).toBe("a file of the bot's own");
});

/** The bot p1's folder as a box of fleetd's kept it, `.git` and all, made anew there: its commit. */
async function fromBox(t: TestTeam): Promise<string> {
  const box = join(dir, t.name, "box");
  mkdirSync(join(box, "work"), { recursive: true });
  git(join(box, "work"), "init", "-q", "-b", "main");
  const theirs = commit(join(box, "work"), "box.md", "from a box");
  const tar = spawnSync("tar", ["-C", box, "-cf", "-", "work"], { maxBuffer: 1 << 28 }).stdout;
  const sha256 = new Bun.CryptoHasher("sha256").update(tar).digest("hex");
  clock.at += 1_000;
  const parts = await takePieces(one.service, t.id, botAt("p1"), "box", { offset: 0, size: tar.length, sha256, dataB64: tar.toString("base64"), more: false }, () => Promise.reject(new Error("one piece")));
  await asTeam(db, t.id, (tx) => tx`insert into hosted_copies (at, copies) values (${botAt("p1").join("/")}, ${[{ gen: "box", packedMs: clock.now(), kind: "tar", inner: "work", parts, bytes: tar.length, sha256 }]})`);
  return theirs;
}

test("a repo made anew on fleetd's computers never takes the place of the kept history, and what was committed there stays", async () => {
  const { t, root, remove, runOn } = await withBots([["p1", "Notes"]]);
  const real = git(root("p1"), "rev-parse", "main");
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();
  const theirs = await fromBox(t);
  await computer(t, "laptop");
  const back = await runOn("p1", "laptop");
  expect(git(back, "rev-parse", "main")).toBe(real);
  expect(git(back, "branch", "--format=%(refname:short)", "--contains", theirs)).toBe(`before-${theirs.slice(0, 7)}/main`);
  expect(readFileSync(join(back, "box.md"), "utf8")).toBe("from a box");
});

/** `withBots`' bot "Notes" with the repos `data`, on no host, and `web`, on GitHub, added to it. */
async function withAdded() {
  const made = await withBots([["p1", "Notes"], ["x1", "data"], ["x2", "web"]]);
  pushed(made.root("x2"), "https://github.com/acme/web.git");
  await asTeam(db, made.t.id, async (tx) => {
    await tx`delete from repos where project_id in ('x1', 'x2')`;
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values
      ('devbox', 'p1', 'data', 'devbox', 'x1', null), ('devbox', 'p1', 'web', 'devbox', 'x2', 'github.com/acme/web')`;
  });
  /** Where the bot has `data` on `on`. */
  const dataOn = async (on: string) =>
    (await db.admin<{ workspace_root: string }[]>`select workspace_root from project_checkouts where team_id = ${made.t.id} and run_machine_id = ${on} and repo_name = 'data'`)[0]?.workspace_root;
  return { ...made, dataOn };
}

test("a repo with no host added to a bot is back with every branch and its files on the bot's next computer, and on the one after that", async () => {
  const { t, root, remove, kept, runOn, dataOn } = await withAdded();
  git(root("x1"), "checkout", "-q", "-b", "idea");
  const idea = commit(root("x1"), "idea.md", "an idea");
  git(root("x1"), "checkout", "-q", "main");
  const last = commit(root("x1"), "rows.csv", "1,2");
  writeFileSync(join(root("x1"), "draft.md"), "not committed yet");
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();
  expect([kept("x1").length, kept("x2").length]).toEqual([1, 0]);

  // One too old to put a history back isn't chosen while another can.
  await computer(t, "a-laptop", ALL.filter((cap) => cap !== CAP_GIT_HISTORY));
  const laptop = await computer(t, "laptop");
  expect(await one.service.db.transaction(t.id, (tx) => pickForNewLead(tx, clock.now(), { machineId: "hosted", projectId: "p1" }))).toBe("laptop");
  await runOn("p1", "laptop");
  const back = (await dataOn("laptop"))!;
  expect(git(back, "rev-parse", "main", "idea")).toBe([last, idea].join("\n"));
  expect(git(back, "status", "--porcelain")).toBe("?? draft.md");
  expect(readFileSync(join(back, "draft.md"), "utf8")).toBe("not committed yet");
  expect(laptop.calls).toContainEqual(expect.objectContaining({ op: "project_upsert", projectId: "x1", workspaceRoot: back }));

  // Asked again, nothing is put over what was done there since.
  const later = commit(back, "rows.csv", "3,4");
  await runOn("p1", "laptop");
  expect(git(back, "rev-parse", "main")).toBe(later);
  expect(readFileSync(join(back, "rows.csv"), "utf8")).toBe("3,4");

  // That computer leaves too: what was done on it comes along, and the first one, joined again, keeps the folder it had.
  await asTeam(db, t.id, (tx) => tx`insert into leads (machine_id, project_id, thread_id, thread_machine, started_at, session_generation) values ('hosted', 'p1', 'th1', 'laptop', '2026-12-28T00:00:00Z', 1)`);
  writeFileSync(join(back, "draft.md"), "still not committed");
  expect((await remove({ machineId: "laptop" })).refused).toBeUndefined();
  for (const on of ["tower", "laptop"]) {
    await computer(t, on);
    await runOn("p1", on);
    const next = (await dataOn(on))!;
    expect(next === back).toBe(false);
    expect(git(next, "rev-parse", "main", "idea")).toBe([later, idea].join("\n"));
    expect(readFileSync(join(next, "draft.md"), "utf8")).toBe("still not committed");
  }
});

const NOTES = { machineId: "hosted", projectId: "p1" };
/** What the bot's lead on `on` is told of its repos, and what project_repo_list answers. */
const toldOn = (t: TestTeam, on: string) =>
  one.service.db.transaction(t.id, async (tx) => [
    reposBlock(NOTES, await reposOn(tx, NOTES, await repos.of(tx, NOTES), on)) ?? "",
    JSON.stringify(await list(tx, { grants: [{ role: "admin", machines: "*" }] } as unknown as Caller, NOTES)),
  ]);
const leadGone = (t: TestTeam, on: string) =>
  asTeam(db, t.id, (tx) => tx`insert into leads (machine_id, project_id, thread_id, thread_machine, started_at, session_generation) values ('hosted', 'p1', 'th1', ${on}, '2026-12-28T00:00:00Z', 1)
    on conflict (team_id, machine_id, project_id) do update set thread_machine = excluded.thread_machine`);

test("once put back beside a folder left there before, the lead is told where its repos are, and its agents work in them there", async () => {
  const { t, remove, runOn, dataOn } = await withAdded();
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();
  let laptop = await computer(t, "laptop");
  await runOn("p1", "laptop");
  await leadGone(t, "laptop");
  expect((await remove({ machineId: "laptop" })).refused).toBeUndefined();
  laptop = await computer(t, "laptop", [...ALL, CAP_DETACHED]);
  await start(one.service, t.id, NOTES);
  const data = (await dataOn("laptop"))!;
  expect(data).not.toEndWith("/data-x1");
  const launched = () => laptop.calls.filter((call) => call.op === "launch") as (SessionLaunch & { op: "launch" })[];
  expect(launched()[0]!.prompt).toContain(`\`data\`: ${data}, no remote`);
  for (const told of await toldOn(t, "laptop")) expect(told).toContain(data);

  // Its original place is what a self-hosted fleetd has no computer for.
  const order = await project(db, t.id, "hosted", "p1");
  const [repo] = await db.admin<{ n: string }[]>`select n from repos where team_id = ${t.id} and name = 'data'`;
  for (const [i, more] of [{ repoId: `R${repo!.n}` as const }, {}].entries()) {
    const task = await starts(one.service).create(t.id, { ...order, title: `Read ${i}`, kind: "read", prompt: "Read it", ...more });
    await starts(one.service).start(t.id, task.taskId);
    expect(launched().at(-1)).toMatchObject({ projectId: i === 0 ? "x1" : "p1" });
    expect(launched()).toHaveLength(i + 2);
  }
  // They count there, so a full laptop makes the next one wait, and one that waits itself leaves its place to it.
  await asTeam(db, t.id, (tx) => tx`insert into slot_machine_caps (machine_id, name, auto, why, max_agents) values ('laptop', 'laptop', 2, 'test', 2)
    on conflict (team_id, machine_id) do update set max_agents = 2`);
  const task = await starts(one.service).create(t.id, { ...order, title: "Read more", kind: "read", prompt: "Read it" });
  expect(await starts(one.service).start(t.id, task.taskId)).toMatchObject({ state: "queued", queuedReason: expect.stringContaining("2 of 2 running on laptop") });
  // Also once the lead itself is elsewhere.
  await leadGone(t, "tower");
  const [first] = await db.admin<{ holder: string; thread_id: string }[]>`select holder, thread_id from slot_claims where team_id = ${t.id} and state = 'held' order by order_n`;
  expect(first!.thread_id).toBeString();
  const event = (type: string) => one.service.db.transaction(t.id, (tx) =>
    follower(clock, one.service).apply(tx, { type: type as "thread.waiting", at: new Date(clock.now()).toISOString(), machineId: "laptop", threadId: first!.thread_id, summary: "", seq: 100 }));
  await event("thread.waiting");
  const state = async () => (await db.admin<{ state: string }[]>`select state from slot_claims where team_id = ${t.id} and holder = ${first!.holder}`)[0]!.state;
  expect(await state()).toBe("idle");
  await leadGone(t, "laptop");
  expect(await starts(one.service).start(t.id, task.taskId)).toMatchObject({ state: "running" });
});

test("agents of a bot with a repo on GitHub follow its lead to another computer, and until then say why they wait and what starts them", async () => {
  const { t, root, remove, runOn } = await withBots([["p1", "Shop", "github.com/acme/shop"], ["x2", "web"]]);
  pushed(root("p1"), "https://github.com/acme/shop.git");
  pushed(root("x2"), "https://github.com/acme/web.git");
  await asTeam(db, t.id, (tx) => tx`update repos set project_id = 'p1', name = 'web', repo_key = 'github.com/acme/web' where project_id = 'x2'`);
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();

  const order = await project(db, t.id, "hosted", "p1");
  const [web] = await db.admin<{ n: string }[]>`select n from repos where team_id = ${t.id} and name = 'web'`;
  const [own, added] = await Promise.all([{}, { repoId: `R${web!.n}` as const }].map((more, i) => starts(one.service).create(t.id, { ...order, title: `Fix ${i}`, kind: "write", prompt: "Fix it", ...more })));
  const tried = async (task = own!) => (await starts(one.service).start(t.id, task.taskId))!;
  expect((await tried()).queuedReason).toBe("its bot's computer was removed, and no other that can run it is online: bring one online or add one in Settings › Workspace › Machines, then send the bot a message");
  const laptop = await computer(t, "laptop", [...ALL, CAP_DETACHED]);
  expect((await tried()).queuedReason).toBe("its bot's computer was removed: send the bot a message, and once its lead runs on laptop this agent starts there");

  await start(one.service, t.id, NOTES);
  for (const task of [own!, added!]) expect(await tried(task)).toMatchObject({ state: "running", threadRef: { machineId: "laptop" } });
  const folders = await db.admin<{ id: string; at: string }[]>`select node_project_id as id, workspace_root as at from project_checkouts where team_id = ${t.id} and run_machine_id = 'laptop'`;
  const at = (id: string) => folders.find((f) => f.id === id)!.at;
  const launched = laptop.calls.filter((call) => call.op === "launch") as (SessionLaunch & { op: "launch" })[];
  expect(launched.slice(1).map((call) => call.projectId)).toEqual(["p1", "x2"]);

  // So do its pull request's lookup and the merge train's git.
  const asked: string[] = [];
  await prNow({ origin: async (_service, _team, machineId, cwd) => (asked.push(`${machineId}:${cwd}`), null) } as PrPorts, one.service, t.id, { ...(await tried(added!)), branch: "fix" });
  expect(asked).toEqual([`laptop:${at("x2")}`]);
  expect(await one.service.db.transaction(t.id, async (tx) => checkoutAt(tx, await checkoutOf(tx, "acme/web", NOTES)))).toMatchObject({ machineId: "laptop", root: at("x2") });

  // A repo that isn't there yet.
  await asTeam(db, t.id, (tx) => tx`delete from project_checkouts where run_machine_id = 'laptop' and repo_name = ''`);
  const late = await starts(one.service).create(t.id, { ...order, title: "Late", kind: "read", prompt: "Read it" });
  expect((await tried(late)).queuedReason).toBe("its bot's computer was removed, and its repo isn't set up on laptop yet: restart the bot's lead to set it up there");
  await runOn("p1", "laptop");
  expect(await tried(late)).toMatchObject({ state: "running" });

  // Where the service has fleetd's computers, agents go there by the team's pick, and only while they take any.
  spyOn(provided.computersAt, "filled").mockReturnValue(true);
  const on = async (pick: where.AgentsOn, max?: number) => {
    standIn(where, "pickOf", async () => pick);
    standIn(provided, "providedLimits", async () => (max === undefined ? [] : [{ provider: HOSTED, max }]));
    return (await one.service.db.transaction(t.id, (tx) => worksIn(tx, NOTES, NOTES))).checkout.machineId;
  };
  expect([await on("own_only", 1), await on("own_first"), await on("own_first", 0), await on("own_first", 1), await on("hosted_only")]).toEqual(["laptop", "laptop", "laptop", "hosted", "hosted"]);
  await leadGone(t, "hosted");
  expect(await on("own_only")).toBe("hosted");
});

/** A bot with a repo on GitHub whose computer was removed, and the caps of a computer its agents and reviews run on. */
const AGENTS = [...ALL, CAP_DETACHED, CAP_EXACT_REVIEW, CAP_MCP_SERVERS];
async function removedBot() {
  const made = await withBots([["p1", "Shop", "github.com/acme/shop"]]);
  const { t } = made;
  pushed(made.root("p1"), "https://github.com/acme/shop.git");
  await computer(t, "devbox", AGENTS);
  expect((await made.remove()).refused).toBeUndefined();
  const order = await project(db, t.id, "hosted", "p1");
  const agent = (title: string, kind: "read" | "review" = "read") => starts(one.service).create(t.id, { ...order, title, kind, prompt: "Read it" });
  const tried = async (task: { taskId: string }) => (await starts(one.service).start(t.id, task.taskId))!;
  const claim = async (task: { taskId: string }) => (await db.admin<{ state: string; thread_id: string | null }[]>`select state, thread_id from slot_claims where team_id = ${t.id} and holder = ${task.taskId}`)[0];
  const cap = (on: string, max: number) => asTeam(db, t.id, (tx) => tx`insert into slot_machine_caps (machine_id, name, auto, why, max_agents) values (${on}, ${on}, ${max}, 'test', ${max})
    on conflict (team_id, machine_id) do update set max_agents = ${max}`);
  return { ...made, order, agent, tried, claim, cap };
}
const launches = (m: Machine) => m.calls.filter((call) => call.op === "launch") as (SessionLaunch & { op: "launch" })[];

test("a review the merge train assigned gets its place where the lead of a bot whose computer was removed runs", async () => {
  const { t, agent, tried } = await removedBot();
  await computer(t, "laptop", AGENTS);
  await start(one.service, t.id, NOTES);
  const task = await agent("Review", "review");
  await asTeam(db, t.id, (tx) => tx`insert into review_tasks (task_id, change_id, role, patch_id, model) values (${task.taskId}, 'X1', 'reviewer', 'p', 'claude-opus-5-5')`);
  // Past its slot, where it is refused only because this test has no change for it.
  expect(await tried(task)).toMatchObject({ state: "failed", result: { tail: expect.stringContaining("no longer assigned") } });
  // The train looks for its models and accounts there too.
  expect(await one.service.db.transaction(t.id, (tx) => startsOn(tx, { projectRef: NOTES }))).toBe("laptop");
});

test("an agent starts only on the computer its start was checked for: once the lead moved meanwhile, it is checked again there", async () => {
  const { t, agent, tried, runOn, cap, claim } = await removedBot();
  let moves: (() => Promise<unknown>) | undefined;
  const moved = async () => {
    const move = moves;
    moves = undefined;
    await move?.();
    return undefined;
  };
  const laptop = await computer(t, "laptop", AGENTS, async (call) => (call.op === "default_branch" ? await moved() : undefined));
  const tower = await computer(t, "tower", AGENTS);
  for (const on of ["laptop", "tower"]) await runOn("p1", on);
  await cap("tower", 0);
  const machines = reach(one.service).machines;
  const launch = machines.launch;
  // Between its slot and its launch, and while its launch asks the computer something.
  for (const early of [true, false]) {
    await leadGone(t, "laptop");
    const task = await agent(`Read ${early}`);
    moves = () => leadGone(t, "tower");
    if (early) spyOn(machines, "launch").mockImplementationOnce(async (...asked) => (await moved(), await launch(...asked)));
    expect(await tried(task)).toMatchObject({ state: "queued", queuedReason: "its bot's lead just moved to another computer, so it starts there next" });
    expect(moves).toBeUndefined();
    expect(await claim(task)).toBeUndefined();
    // The tower's own limit holds it.
    expect((await tried(task)).queuedReason).toContain("tower");
    expect([...launches(laptop), ...launches(tower)]).toEqual([]);
  }
});

test("an agent whose bot's lead moves as it starts keeps its place on the computer it runs on", async () => {
  const { t, agent, tried, runOn, cap, claim } = await removedBot();
  await computer(t, "laptop", AGENTS, async (call) => (call.op === "launch" ? void (await leadGone(t, "tower")) : undefined));
  await computer(t, "tower", AGENTS);
  for (const on of ["laptop", "tower"]) {
    await runOn("p1", on);
    await cap(on, 1);
  }
  await leadGone(t, "laptop");
  const first = await tried(await agent("First"));
  expect(first).toMatchObject({ state: "running", threadRef: { machineId: "laptop" } });
  expect(await claim(first)).toEqual({ state: "held", thread_id: first.threadRef!.threadId });
  // The tower's one place is free, the laptop's isn't.
  expect(await tried(await agent("Second"))).toMatchObject({ state: "running", threadRef: { machineId: "tower" } });
  await leadGone(t, "laptop");
  expect((await tried(await agent("Third"))).queuedReason).toContain("1 of 1 running on laptop");
});

test("an agent that waits for its bot's repo on the lead's new computer takes no place there meanwhile", async () => {
  const { t, agent, tried, runOn, cap, claim } = await removedBot();
  for (const on of ["laptop", "tower"]) await computer(t, on, AGENTS);
  await runOn("p1", "laptop");
  await leadGone(t, "laptop");
  await cap("laptop", 1);
  const [first, waiting] = [await agent("First"), await agent("Waiting")];
  expect(await tried(first)).toMatchObject({ state: "running" });
  expect((await tried(waiting)).queuedReason).toContain("1 of 1 running on laptop");
  // The board gives it a place on the tower as another's is given back, before its repo is there.
  await leadGone(t, "tower");
  await asTeam(db, t.id, (tx) => tx`update tasks set state = 'done', data = data || '{"state":"done"}' where data ->> 'taskId' = ${first.taskId}`);
  await one.service.db.transaction(t.id, (tx) => change(tx, clock, (board) => [undefined, board.release(first.taskId)]));
  expect(await claim(waiting)).toMatchObject({ state: "held" });
  expect((await tried(waiting)).queuedReason).toBe("its bot's computer was removed, and its repo isn't set up on tower yet: restart the bot's lead to set it up there");
  expect(await claim(waiting)).toBeUndefined();
  await runOn("p1", "tower");
  expect(await tried(waiting)).toMatchObject({ state: "running", threadRef: { machineId: "tower" } });
});

test("an agent of a bot whose computer was removed starts with its bot's own servers, skills and variables", async () => {
  const { t, agent, tried } = await removedBot();
  const laptop = await computer(t, "laptop", AGENTS);
  await start(one.service, t.id, NOTES);
  await asTeam(db, t.id, async (tx) => {
    const data = { scope: { kind: "project", ...NOTES }, name: "shopdb", roles: { lead: true, writers: true, reviewers: true }, enabled: true, transport: { type: "stdio", command: "shopdb" }, updatedAt: "2026-12-28T00:00:00Z" };
    await tx`insert into mcp_servers (machine_id, project_id, name, data) values ('hosted', 'p1', 'shopdb', ${data}::jsonb)`;
    await tx`insert into skills (machine_id, project_id, name, text, updated_ms) values ('hosted', 'p1', 'deploy', 'how to deploy', 0)`;
    await tx`insert into vault_items (item_id, kind, scope, machine_id, project_id, env_name, label, meta, sealed, key_id, version, created_ms, created_by, updated_ms, updated_by)
      values ('i1', 'env', 'project', 'hosted', 'p1', 'SHOP_KEY', 'SHOP_KEY', '{}', '', 'k', 1, 1, 'ann', 1, 'ann')`;
    await tx`insert into vault_deliveries (item_id, machine_id, target, version, at_ms) values ('i1', 'laptop', 'project:p1', 1, 1)`;
  });
  expect(await tried(await agent("Read"))).toMatchObject({ state: "running", threadRef: { machineId: "laptop" } });
  const call = launches(laptop).at(-1)!;
  expect(JSON.stringify(call.mcp)).toContain("shopdb");
  expect(JSON.stringify(call.skills)).toContain("deploy");
  expect([...(await db.admin`select machine_id, project_id, data -> 'names' as names from vault_audit where team_id = ${t.id} and action = 'inject' and thread_id = ${call.sessionId}`)])
    .toEqual([{ machine_id: "hosted", project_id: "p1", names: ["SHOP_KEY"] }]);
});

test("files changed but not committed come along to a computer the bot worked on before", async () => {
  const { t, remove, runOn, dataOn } = await withAdded();
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();
  for (const on of ["tower", "laptop"]) {
    await computer(t, on);
    await runOn("p1", on);
    clock.at += 1_000;
  }
  await leadGone(t, "laptop");
  const own = await runOn("p1", "laptop");
  for (const at of [own, (await dataOn("laptop"))!]) writeFileSync(join(at, "README.md"), "latest");
  expect((await remove({ machineId: "laptop" })).refused).toBeUndefined();
  clock.at += 1_000;
  const back = await runOn("p1", "tower");
  for (const at of [back, (await dataOn("tower"))!]) {
    expect(readFileSync(join(at, "README.md"), "utf8")).toBe("latest");
    // With its lead there, what it does since stays.
    writeFileSync(join(at, "README.md"), "since");
  }
  await leadGone(t, "tower");
  await runOn("p1", "tower");
  for (const at of [back, (await dataOn("tower"))!]) expect(readFileSync(join(at, "README.md"), "utf8")).toBe("since");
});

test("back on the bot's original computer an added repo gets its kept history and files too, and that computer can be removed after", async () => {
  const { t, root, remove, runOn, dataOn } = await withAdded();
  const only = commit(root("x2"), "only.md", "never pushed");
  const m = await computer(t, "devbox");
  // Refused for the other repo; what was kept of this one stays.
  expect((await remove()).refused!.message).toContain("1 commit in");
  await computer(t, "laptop");
  await runOn("p1", "laptop");
  await leadOn(t, "laptop");
  const there = (await dataOn("laptop"))!;
  const last = commit(there, "rows.csv", "1,2");
  writeFileSync(join(there, "draft.md"), "not committed yet");
  clock.at += 1_000;
  expect((await remove({ machineId: "laptop" })).refused).toBeUndefined();

  // Too old for it, that is said before work starts there.
  const start = () => ensureOnOwnMachine(one.service, t.id, { machineId: "devbox", projectId: "p1" }, "devbox");
  await asTeam(db, t.id, (tx) => tx`update machine_links set capabilities = capabilities - ${CAP_GIT_HISTORY}::text where machine_id = 'devbox'`);
  await expect(start()).rejects.toThrow("fleetd on devbox is too old to put Notes's Git history back.");
  await asTeam(db, t.id, (tx) => tx`update machine_links set capabilities = capabilities || to_jsonb(${CAP_GIT_HISTORY}::text) where machine_id = 'devbox'`);
  await start();
  const [{ at }] = (await db.admin<{ at: string }[]>`select data ->> 'workspaceRoot' as at from projects where team_id = ${t.id} and project_id = 'x1'`) as [{ at: string }];
  expect(m.calls).toContainEqual(expect.objectContaining({ op: "project_upsert", projectId: "x1", title: "data", workspaceRoot: at }));
  expect(git(at, "rev-parse", "main")).toBe(last);
  expect(readFileSync(join(at, "draft.md"), "utf8")).toBe("not committed yet");
  writeFileSync(join(at, "draft.md"), "since");
  await start();
  expect(readFileSync(join(at, "draft.md"), "utf8")).toBe("since");
  expect(m.calls.filter((call) => call.op === "folder_restore" && call.projectId === "x1" && !call.more)).toHaveLength(1);

  // Nothing there is copied: named each time, whatever is in it, until the person says so or deletes it.
  git(root("x2"), "update-ref", "refs/remotes/origin/main", only);
  const why = `Notes: its earlier folder ${root("x1")} isn't copied: delete it once nothing in it is needed.`;
  for (let i = 0; i < 2; i++) expect((await remove()).refused!.message).toBe(`Nothing was removed yet: some work may be only on devbox. ${why}`);
  const gone = await remove({ force: true });
  expect(gone.refused).toBeUndefined();
  expect(JSON.stringify(gone)).toContain(why.slice(0, -1));
});

test("files changed but not committed come along to an older folder also when the lead starts fresh there", async () => {
  const { t, root, remove, runOn, dataOn } = await withAdded();
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();
  for (const on of ["tower", "laptop"]) {
    await computer(t, on, [...ALL, CAP_DETACHED]);
    await runOn("p1", on);
    clock.at += 1_000;
  }
  const older = (await dataOn("tower"))!;
  await leadGone(t, "laptop");
  for (const at of [await runOn("p1", "laptop"), (await dataOn("laptop"))!]) writeFileSync(join(at, "README.md"), "latest");
  expect((await remove({ machineId: "laptop" })).refused).toBeUndefined();
  clock.at += 1_000;
  await asTeam(db, t.id, (tx) => tx`delete from leads`);
  await start(one.service, t.id, NOTES);
  const now = (await dataOn("tower"))!;
  expect(readFileSync(join(now, "README.md"), "utf8")).toBe("latest");
  const own = (await db.admin<{ at: string }[]>`select workspace_root as at from project_checkouts where team_id = ${t.id} and run_machine_id = 'tower' and repo_name = ''`)[0]!.at;
  expect(readFileSync(join(own, "README.md"), "utf8")).toBe("latest");
  // The folder it had there stays as it was.
  expect(now === older).toBe(false);
  expect(readFileSync(join(older, "README.md"), "utf8")).toBe(readFileSync(join(root("x1"), "README.md"), "utf8"));
});

/** `withAdded`, its bot gone from devbox, which stays for an unpushed commit, to laptop, where it goes on in `data`: that
 * last commit, and laptop removed. */
async function backFromLaptop(change: (there: string) => void = () => {}) {
  const made = await withAdded();
  const only = commit(made.root("x2"), "only.md", "never pushed");
  let refuse: (call: SessionCall) => boolean = () => false;
  const devbox = await computer(made.t, "devbox", ALL, (call) => (refuse(call) ? { err: { code: "invalid", message: "out of space" } } : undefined));
  expect((await made.remove()).refused!.message).toContain("1 commit in");
  await computer(made.t, "laptop");
  await made.runOn("p1", "laptop");
  await leadOn(made.t, "laptop");
  const there = (await made.dataOn("laptop"))!;
  const last = commit(there, "rows.csv", "1,2");
  change(there);
  clock.at += 1_000;
  expect((await made.remove({ machineId: "laptop" })).refused).toBeUndefined();
  /** Where `data` is on devbox now. */
  const now = async () => (await db.admin<{ at: string }[]>`select data ->> 'workspaceRoot' as at from projects where team_id = ${made.t.id} and project_id = 'x1'`)[0]!.at;
  return { ...made, only, devbox, last, now, refusing: (when: typeof refuse) => void (refuse = when) };
}

test("back on the original computer, what was changed or committed in the added repo there meanwhile stays, the lead is told of it, and the next removal names it", async () => {
  const { t, root, remove, runOn, last, now, only, devbox } = await backFromLaptop();
  const older = root("x1");
  const mine = commit(older, "mine.md", "only here");
  git(older, "checkout", "-q", "--detach");
  writeFileSync(join(older, "README.md"), "unique local draft");
  await runOn("p1", "devbox");
  expect(git(await now(), "rev-parse", "main")).toBe(last);
  expect(readFileSync(join(older, "README.md"), "utf8")).toBe("unique local draft");
  expect(git(older, "rev-parse", "main")).toBe(mine);
  await asTeam(db, t.id, (tx) => tx`delete from leads`);
  await asTeam(db, t.id, (tx) => tx`update machine_links set capabilities = capabilities || to_jsonb(${CAP_DETACHED}::text) where machine_id = 'devbox'`);
  await start(one.service, t.id, { machineId: "devbox", projectId: "p1" });
  const launch = devbox.calls.findLast((call) => call.op === "launch") as SessionLaunch | undefined;
  expect(launch!.prompt).toContain(await now());
  expect(launch!.prompt).toContain(older);

  git(root("x2"), "update-ref", "refs/remotes/origin/main", only);
  expect((await remove()).refused!.message).toContain(`its earlier folder ${older} isn't copied`);
  rmSync(older, { recursive: true });
  expect((await remove()).refused).toBeUndefined();
});

test("a removal writes nothing into the added repo in use: what is committed there on any branch between two tries comes along", async () => {
  const { t, root, remove, runOn, now, only, dataOn } = await backFromLaptop();
  await runOn("p1", "devbox");
  const here = await now();
  const refs = () => git(here, "for-each-ref", "--format=%(refname)");
  const were = refs();
  expect((await remove()).refused!.message).toContain("1 commit in");
  expect(refs()).toBe(were);
  git(here, "checkout", "-q", "-b", "earlier-idea");
  const mine = commit(here, "mine.md", "between the two");
  git(here, "checkout", "-q", "main");
  git(root("x2"), "update-ref", "refs/remotes/origin/main", only);
  rmSync(root("x1"), { recursive: true });
  clock.at += 1_000;
  expect((await remove()).refused).toBeUndefined();
  await computer(t, "tower");
  await runOn("p1", "tower");
  expect(git((await dataOn("tower"))!, "rev-parse", "earlier-idea")).toBe(mine);
});

test("an earlier folder whose only work is in a repo inside it is named", async () => {
  const { root, remove, runOn, only } = await backFromLaptop();
  newRepo(join(root("x1"), "inner"));
  git(root("x1"), "add", "inner");
  git(root("x1"), "commit", "-q", "-m", "a repo inside");
  await runOn("p1", "devbox");
  git(root("x2"), "update-ref", "refs/remotes/origin/main", only);
  expect((await remove()).refused!.message).toContain(`its earlier folder ${root("x1")} isn't copied`);
});

test("once the bot works elsewhere, a computer it came back to is removed as soon as the earlier folder there is deleted", async () => {
  const { t, root, remove, runOn, only } = await backFromLaptop();
  await runOn("p1", "devbox");
  await computer(t, "tower");
  await runOn("p1", "tower");
  await leadOn(t, "tower");
  git(root("x2"), "update-ref", "refs/remotes/origin/main", only);
  expect((await remove()).refused!.message).toBe(`Nothing was removed yet: some work may be only on devbox. Notes: its earlier folder ${root("x1")} isn't copied: delete it once nothing in it is needed.`);
  rmSync(root("x1"), { recursive: true });
  expect((await remove()).refused).toBeUndefined();
});

test("what the bot's original computer says of the added repo is still taken in once it is back there", async () => {
  const { t, runOn, now, devbox } = await backFromLaptop();
  await runOn("p1", "devbox");
  devbox.say(1, { type: "snapshot", projects: [{ projectId: "x1", title: "data-renamed", workspaceRoot: await now(), updatedAt: "2026-12-28T12:00:00.000Z" }], sessions: [] });
  devbox.say(2, { type: "caught_up" });
  await waitUntil(async () => (await db.admin`select 1 from projects where team_id = ${t.id} and project_id = 'x1' and data ->> 'title' = 'data-renamed'`).length > 0, "the new title");
});

test("an added repo's history sent in pieces, the answer to the last one lost, is there at the next start", async () => {
  const { t, remove, runOn, dataOn, root } = await withAdded();
  let last: Answer;
  await computer(t, "devbox", ALL, async (call) => {
    if (call.op !== "history_copy" || call.projectId !== "x1") return undefined;
    if (call.offset) return last;
    const whole = await historyCopyOf(join(dir, t.name, "devbox"), "x1", root("x1"), call);
    if (whole.size === 0) return { kind: "history_copy", ...whole };
    const data = Buffer.from(whole.dataB64, "base64");
    last = { kind: "history_copy", ...whole, offset: 100, dataB64: data.subarray(100).toString("base64") };
    return { kind: "history_copy", ...whole, more: true, dataB64: data.subarray(0, 100).toString("base64") };
  });
  expect((await remove()).refused).toBeUndefined();
  let lost = false;
  await computer(t, "laptop", ALL, async (call) => {
    if (call.op !== "history_restore" || call.projectId !== "x1" || call.more || lost) return undefined;
    lost = true;
    await restoreHistoryPiece(join(dir, t.name, "laptop"), { ...call, data: Buffer.from(call.dataB64, "base64") });
    return { err: { code: "invalid", message: "the link closed before the answer" } };
  });
  await expect(runOn("p1", "laptop")).rejects.toThrow();
  expect(lost).toBe(true);
  await runOn("p1", "laptop");
  expect(git((await dataOn("laptop"))!, "rev-parse", "main")).toBe(git(root("x1"), "rev-parse", "main"));
});

test("an added repo is put back whole or not at all: one that doesn't take its newest files is tried again, never filled with older ones", async () => {
  const { t, root, runOn, now, last, refusing } = await backFromLaptop((there) => {
    writeFileSync(join(there, "draft.md"), "latest");
    // A file here, a folder of files there.
    rmSync(join(there, "README.md"));
    mkdirSync(join(there, "README.md"));
    writeFileSync(join(there, "README.md", "notes"), "split up");
  });
  refusing((call) => call.op === "folder_restore" && call.projectId === "x1");
  await expect(runOn("p1", "devbox")).rejects.toThrow();
  expect(await now()).toBe(root("x1"));
  refusing((call) => call.op === "history_restore" && call.projectId === "x1" && !call.more);
  await expect(runOn("p1", "devbox")).rejects.toThrow();
  expect(await now()).toBe(root("x1"));
  refusing(() => false);
  await runOn("p1", "devbox");
  const at = await now();
  expect(git(at, "rev-parse", "main")).toBe(last);
  expect(readFileSync(join(at, "draft.md"), "utf8")).toBe("latest");
  expect(readFileSync(join(at, "README.md", "notes"), "utf8")).toBe("split up");
  // The tries that failed left no folder of their own.
  expect(readdirSync(join(dir, t.name, "devbox")).filter((name) => name.startsWith("data-"))).toHaveLength(1);
});

test("files that couldn't be copied at the removal are those of the last commit after, never older ones over it", async () => {
  const { t, remove, runOn, dataOn } = await withAdded();
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();
  await computer(t, "laptop", ALL, (call) => (call.op === "folder_copy" ? { err: { code: "invalid", message: "too big" } } : undefined));
  await runOn("p1", "laptop");
  await leadGone(t, "laptop");
  const last = commit((await dataOn("laptop"))!, "README.md", "as committed last");
  clock.at += 1_000;
  expect((await remove({ machineId: "laptop" })).refused!.message).toContain("its files as they are now couldn't be copied");
  expect((await remove({ machineId: "laptop", force: true })).refused).toBeUndefined();
  await computer(t, "tower");
  await runOn("p1", "tower");
  const at = (await dataOn("tower"))!;
  expect(git(at, "rev-parse", "main")).toBe(last);
  expect(git(at, "status", "--porcelain")).toBe("");
  expect(readFileSync(join(at, "README.md"), "utf8")).toBe("as committed last");
});

test("a repo added under the name of one taken out gets a folder of its own, whether it has a host or not", async () => {
  const { t, remove, runOn, dataOn } = await withAdded();
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();
  const laptop = await computer(t, "laptop");
  await runOn("p1", "laptop");
  const old = (await dataOn("laptop"))!;
  await asTeam(db, t.id, (tx) => tx`update repos set checkout_project_id = 'x3', repo_key = 'github.com/acme/data' where name = 'data'`);
  await runOn("p1", "laptop");
  const now = laptop.calls.filter((call) => call.op === "project_upsert" && call.projectId === "x3").map((call) => (call as { workspaceRoot: string }).workspaceRoot);
  expect(now).toHaveLength(1);
  expect(now[0] === old).toBe(false);
  expect(await dataOn("laptop")).toBe(now[0]!);
});

test("an added repo with no host that can't be copied is named and stops the removal, also on a computer that is offline or was only its next one", async () => {
  const { t, root, remove, runOn, dataOn, at } = await withAdded();
  expect((await remove()).refused!.message).toContain("Notes: the Git history of its repo data couldn't be copied: devbox is offline.");
  rmSync(join(root("x1"), ".git/objects"), { recursive: true });
  await computer(t, "devbox");
  expect((await remove()).refused!.message).toStartWith("Nothing was removed yet: some work may be only on devbox. Notes: the Git history of its repo data couldn't be copied: ");
  expect(await at()).toEqual(["devbox", "devbox", "devbox"]);

  rmSync(join(root("x1"), ".git"), { recursive: true });
  newRepo(root("x1"));
  expect((await remove()).refused).toBeUndefined();
  await computer(t, "laptop");
  await runOn("p1", "laptop");
  await asTeam(db, t.id, (tx) => tx`insert into leads (machine_id, project_id, thread_id, thread_machine, started_at, session_generation) values ('hosted', 'p1', 'th1', 'laptop', '2026-12-28T00:00:00Z', 1)`);
  rmSync(join((await dataOn("laptop"))!, ".git/objects"), { recursive: true });
  expect((await remove({ machineId: "laptop" })).refused!.message).toStartWith("Nothing was removed yet: some work may be only on laptop. Notes: the Git history of its repo data couldn't be copied: ");
  expect((await t.machine("laptop"))?.status).toBe("online");
});
test("of two bots with the same added repo on no host, the second to come to a computer works in the first one's folder and puts nothing over it", async () => {
  const { t, remove, runOn, dataOn } = await withAdded();
  await added(t, "p2", "Shop", join(dir, t.name, "devbox", "p2"));
  await asTeam(db, t.id, (tx) => tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('devbox', 'p2', 'data', 'devbox', 'x1', null)`);
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();
  await computer(t, "laptop");
  await runOn("p1", "laptop");
  const data = (await dataOn("laptop"))!;
  writeFileSync(join(data, "README.md"), "changed since");
  await runOn("p2", "laptop");
  const rows = await db.admin<{ workspace_root: string }[]>`select workspace_root from project_checkouts where team_id = ${t.id} and repo_name = 'data'`;
  expect(rows.map((row) => row.workspace_root)).toEqual([data, data]);
  expect(readFileSync(join(data, "README.md"), "utf8")).toBe("changed since");
});

test("two bots that come to a computer at once with the same added repo on no host end up in one folder of it, the one the computer knows", async () => {
  const { t, remove, runOn } = await withAdded();
  await added(t, "p2", "Shop", join(dir, t.name, "devbox", "p2"));
  await asTeam(db, t.id, (tx) => tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('devbox', 'p2', 'data', 'devbox', 'x1', null)`);
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();
  const laptop = await computer(t, "laptop");
  await Promise.all([runOn("p1", "laptop"), runOn("p2", "laptop")]);
  const rows = await db.admin<{ at: string; ms: string }[]>`select workspace_root as at, updated_ms as ms from project_checkouts where team_id = ${t.id} and node_project_id = 'x1'`;
  expect(rows).toHaveLength(2);
  expect(rows[0]).toEqual(rows[1]!);
  const known = laptop.calls.findLast((call) => call.op === "project_upsert" && call.projectId === "x1") as { workspaceRoot: string };
  expect(known.workspaceRoot).toBe(rows[0]!.at);
});

test("a limited bot's added repo is told only to those who see the bot, and a bot being deleted stops nothing", async () => {
  const { t, root, remove, at } = await withBots([["p1", "Notes"], ["p2", "Payroll"], ["x1", "payroll-data"], ["p3", "Leaving"]]);
  for (const id of ["x1", "p3"]) rmSync(join(root(id), ".git/objects"), { recursive: true });
  for (const id of ["x1", "p3"]) mkdirSync(join(root(id), ".git/objects"));
  await asTeam(db, t.id, async (tx) => {
    await tx`delete from repos where project_id = 'x1'`;
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id) values ('devbox', 'p2', 'data', 'devbox', 'x1')`;
    await tx`insert into project_erases (machine_id, project_id, asked_ms) values ('devbox', 'p3', 1)`;
  });
  await computer(t, "devbox");
  expect((await remove()).refused!.message).toContain("Payroll: the Git history of its repo data couldn't be copied: ");
  await asTeam(db, t.id, (tx) => tx`insert into bot_limits (machine_id, project_id, limited_by, limited_ms) values ('devbox', 'p2', 'ann', 1)`);
  const { refused } = await remove();
  expect(refused!.message).toBe("Nothing was removed yet: some work may be only on devbox. The same goes for 1 bot you don't have access to.");
  expect(await at()).toEqual(["devbox", "devbox", "devbox", "devbox"]);
  // Only what is being deleted is left.
  await asTeam(db, t.id, async (tx) => {
    await tx`delete from repos where project_id = 'p2'`;
    await tx`delete from projects where project_id in ('p2', 'x1')`;
  });
  expect((await remove()).refused).toBeUndefined();
});

test("edits on the computer the lead already runs on stay when the bot's old one is removed", async () => {
  const { t, root, kept, remove, runOn } = await withBots([["p1", "Notes"]]);
  await computer(t, "laptop");
  await computer(t, "devbox");
  const here = join(dir, t.name, "laptop", "p1");
  mkdirSync(here, { recursive: true });
  writeFileSync(join(here, "notes.md"), "as of the last turn");
  await asTeam(db, t.id, async (tx) => {
    await tx`insert into project_checkouts (bot_machine_id, bot_project_id, run_machine_id, node_project_id, workspace_root, updated_ms) values ('devbox', 'p1', 'laptop', 'p1', ${here}, ${clock.now()})`;
    await tx`insert into leads (machine_id, project_id, thread_id, thread_machine, started_at, session_generation) values ('devbox', 'p1', 'th1', 'laptop', '2026-12-28T00:00:00Z', 1)`;
  });
  const turn = async () => {
    clock.at += 60_000;
    await pullFolder(one.service, t.id, { machineId: "devbox", projectId: "p1" }, "laptop", undefined);
    clock.at += 60_000;
  };
  await turn();
  writeFileSync(join(here, "notes.md"), "an hour more of work");
  // The old one's repo is compared, never kept over what the bot has now.
  expect((await remove()).refused!.message).toContain(`Notes: its Git history in ${root("p1")}, where it worked before, may be nowhere else.`);
  expect((await remove({ force: true })).refused).toBeUndefined();
  expect(kept("p1")).toEqual([]);
  clock.at += 60_000;
  expect(await runOn("p1", "laptop")).toBe(here);
  expect(readFileSync(join(here, "notes.md"), "utf8")).toBe("an hour more of work");
  // Nor after a turn there that ended since the removal.
  await turn();
  writeFileSync(join(here, "notes.md"), "more since");
  await runOn("p1", "laptop");
  expect(readFileSync(join(here, "notes.md"), "utf8")).toBe("more since");
});

test("the kept history survives a lost answer to its last piece", async () => {
  const { t, root, remove, runOn } = await withBots([["p1", "Notes"]]);
  const real = commit(root("p1"), "plan.md", "the plan");
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();
  await fromBox(t);
  let lost = false;
  const home = join(dir, t.name, "laptop");
  await computer(t, "laptop", ALL, async (call) => {
    if (call.op !== "history_restore" || call.more || lost) return undefined;
    lost = true;
    await restoreHistoryPiece(home, { ...call, data: Buffer.from(call.dataB64, "base64") });
    return { err: { code: "invalid", message: "the link closed before the answer" } };
  });
  await expect(runOn("p1", "laptop")).rejects.toThrow();
  expect(git(await runOn("p1", "laptop"), "rev-parse", "main")).toBe(real);
});

test("a first setup cut off on a computer that joined again under its old name gets the history on the next try", async () => {
  const { t, root, remove, runOn } = await withBots([["p1", "Notes"]]);
  const real = commit(root("p1"), "plan.md", "the plan");
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();
  rmSync(join(dir, t.name, "devbox"), { recursive: true });
  await computer(t, "devbox");
  s3.failing = (key) => key.includes("/history/");
  await expect(runOn("p1", "devbox")).rejects.toThrow();
  s3.failing = () => false;
  const back = await runOn("p1", "devbox");
  expect(git(back, "rev-parse", "main")).toBe(real);
  expect(git(back, "status", "--porcelain")).toBe("");
});

test("with force, a commit made during the copy still comes along", async () => {
  const { t, root, remove, runOn } = await withBots([["p1", "Notes"], ["p2", "Shop"]]);
  mkdirSync(join(root("p1"), ".git/lfs/objects/ab"), { recursive: true });
  writeFileSync(join(root("p1"), ".git/lfs/objects/ab/x"), "big");
  let last = "";
  let on = false;
  await computer(t, "devbox", ALL, async (call) => {
    if (on && call.op === "folder_copy" && call.projectId === "p2" && !last) last = commit(root("p2"), "late.md", "written during the copy");
    return undefined;
  });
  expect((await remove()).refused?.message).toContain("Notes: its Git history was copied without");
  commit(root("p2"), "between.md", "between the two");
  on = true;
  const gone = await remove({ force: true });
  expect(gone.refused).toBeUndefined();
  expect(JSON.stringify(gone)).toContain("left only on devbox: Notes: ");
  await computer(t, "laptop");
  expect(git(await runOn("p2", "laptop"), "rev-parse", "main")).toBe(last);
});

/** The bot p1, made on devbox, works on laptop, where it went on from devbox's last commit: that newer commit. */
async function movedOn(t: TestTeam, root: string): Promise<string> {
  const laptop = join(dir, t.name, "laptop", "p1");
  git(dir, "clone", "-q", root, laptop);
  git(laptop, "remote", "remove", "origin");
  const last = commit(laptop, "lap.md", "from laptop");
  await asTeam(db, t.id, (tx) => tx`insert into project_checkouts (bot_machine_id, bot_project_id, run_machine_id, node_project_id, workspace_root, updated_ms) values ('devbox', 'p1', 'laptop', 'p1', ${laptop}, 1)`);
  await leadOn(t, "laptop");
  return last;
}
const leadOn = (t: TestTeam, on: string) => asTeam(db, t.id, (tx) => tx`insert into leads (machine_id, project_id, thread_id, thread_machine, started_at, session_generation) values ('devbox', 'p1', 'th1', ${on}, '2026-12-28T00:00:00Z', 1)
  on conflict (team_id, machine_id, project_id) do update set thread_machine = excluded.thread_machine`);

test("the bot's original computer, its lead long elsewhere, never puts its older history over the newer one kept", async () => {
  const { t, root, remove, kept, runOn } = await withBots([["p1", "Notes"]]);
  const last = await movedOn(t, root("p1"));
  await computer(t, "devbox");
  await computer(t, "laptop");
  expect((await remove({ machineId: "laptop" })).refused).toBeUndefined();
  const newest = kept("p1");
  expect(newest).toHaveLength(1);
  clock.at += 1_000;
  const why = `Notes: its Git history in ${root("p1")}, where it worked before, may be nowhere else.`;
  // The removal left it no lead, so it would start there again: not before what is kept went in.
  expect((await remove()).refused!.message).toContain("Notes: its Git history couldn't be copied: the workspace keeps one from laptop that the repo there lacks: send the bot a message, so it goes in, and try again.");
  await leadOn(t, "hosted");
  expect((await remove()).refused!.message).toContain(why);
  const gone = await remove({ force: true });
  expect(gone.refused).toBeUndefined();
  expect(JSON.stringify(gone)).toContain(why);
  expect(kept("p1")).toEqual(newest);
  await computer(t, "mac");
  expect(git(await runOn("p1", "mac"), "rev-parse", "main")).toBe(last);
});

for (const refreshFolder of [false, true]) {
  test(`a bot back on its original computer ${refreshFolder ? "by a move" : "by a new start"} gets the kept history and files there once, and its work since stays`, async () => {
    const { t, root, remove, runOn } = await withBots([["p1", "Notes"]]);
    const last = await movedOn(t, root("p1"));
    writeFileSync(join(dir, t.name, "laptop", "p1", "draft.md"), "not committed yet");
    let lost = false;
    const m = await computer(t, "devbox", ALL, async (call) => {
      if (call.op !== "history_restore" || call.more || lost) return undefined;
      lost = true;
      await restoreHistoryPiece(join(dir, t.name, "devbox"), { ...call, data: Buffer.from(call.dataB64, "base64") });
      return { err: { code: "invalid", message: "the link closed before the answer" } };
    });
    await computer(t, "laptop");
    clock.at += 1_000;
    expect((await remove({ machineId: "laptop" })).refused).toBeUndefined();
    await leadOn(t, "devbox");
    const start = () => ensureOnOwnMachine(one.service, t.id, { machineId: "devbox", projectId: "p1" }, "devbox", { refreshFolder });
    await expect(start()).rejects.toThrow();
    await start();
    expect(git(root("p1"), "rev-parse", "main")).toBe(last);
    expect(git(root("p1"), "status", "--porcelain")).toBe("?? draft.md");
    writeFileSync(join(root("p1"), "draft.md"), "an hour more of work");
    const since = commit(root("p1"), "since.md", "since");
    clock.at += 60_000;
    await start();
    expect(readFileSync(join(root("p1"), "draft.md"), "utf8")).toBe("an hour more of work");
    expect(git(root("p1"), "rev-parse", "main")).toBe(since);
    expect(m.calls.filter((c) => c.op === "folder_restore" && !c.more)).toHaveLength(1);
    // It has what was kept, so its own takes that one's place.
    expect((await remove()).refused).toBeUndefined();
    await computer(t, "mac");
    expect(git(await runOn("p1", "mac"), "rev-parse", "main")).toBe(since);
  });
}

test("the original computer too old to put the kept history back is said before work starts there", async () => {
  const { t, root, remove } = await withBots([["p1", "Notes"]]);
  await movedOn(t, root("p1"));
  const m = await computer(t, "devbox", ALL.filter((c) => c !== CAP_GIT_HISTORY));
  await computer(t, "laptop");
  expect((await remove({ machineId: "laptop" })).refused).toBeUndefined();
  await expect(ensureOnOwnMachine(one.service, t.id, { machineId: "devbox", projectId: "p1" }, "devbox", { refreshFolder: true })).rejects.toThrow("fleetd on devbox is too old to put Notes's Git history back.");
  expect(m.calls.some((c) => c.op === "folder_restore")).toBe(false);
});

test("a commit amended after a removal that was refused stays as it is", async () => {
  const { t, root, remove, runOn } = await withBots([["p1", "Notes"], ["p2", "Shop"]]);
  mkdirSync(join(root("p2"), ".git/lfs/objects/ab"), { recursive: true });
  writeFileSync(join(root("p2"), ".git/lfs/objects/ab/x"), "big");
  await computer(t, "devbox");
  expect((await remove()).refused?.message).toContain("Shop: ");
  git(root("p1"), "commit", "-q", "--amend", "-m", "amended");
  const amended = git(root("p1"), "rev-parse", "main");
  await ensureOnOwnMachine(one.service, t.id, { machineId: "devbox", projectId: "p1" }, "devbox");
  expect(git(root("p1"), "for-each-ref", "--format=%(objectname)")).toBe(amended);
  expect((await remove({ force: true })).refused).toBeUndefined();
  await computer(t, "laptop");
  expect(git(await runOn("p1", "laptop"), "rev-parse", "main")).toBe(amended);
});

test("a kept history, with no copy of the files too, goes to a computer that can put it back; with none, one is named to update", async () => {
  const { t, root, remove, kept, runOn } = await withBots([["p1", "Notes"]]);
  const real = git(root("p1"), "rev-parse", "main");
  await computer(t, "devbox", [CAP_GIT_HISTORY]);
  expect((await remove({ force: true })).refused).toBeUndefined();
  expect(kept("p1")).toHaveLength(1);
  expect([...s3.objects.keys()].filter((k) => k.startsWith(`t/${t.id}/hosted/b/p1/folder/`))).toEqual([]);
  const bot = { machineId: (await db.admin<{ machine_id: string }[]>`select machine_id from projects where team_id = ${t.id}`)[0]!.machine_id, projectId: "p1" };
  const picks = () => one.service.db.transaction(t.id, async (tx) => [await pickMoveTarget(tx, clock.now(), "devbox", bot, false), await pickForNewLead(tx, clock.now(), bot)]);
  await computer(t, "alpha", ALL.filter((c) => c !== CAP_GIT_HISTORY));
  expect(await picks()).toEqual(["alpha", "alpha"]);
  await expect(runOn("p1", "alpha")).rejects.toThrow("fleetd on alpha is too old to put Notes's Git history back.");
  await computer(t, "beta");
  expect(await picks()).toEqual(["beta", "beta"]);
  expect(git(await runOn("p1", "beta"), "rev-parse", "main")).toBe(real);
});

/** What is stored of a bot or an added repo: its rows and its objects. */
const stored = async (t: TestTeam, id: string) => ({
  rows: (await db.admin<{ at: string }[]>`select at from hosted_copies where team_id = ${t.id} and (at = ${`hosted/b/${id}`} or starts_with(at, ${`hosted/b/${id}/`})) order by at`).map((r) => r.at.slice(`hosted/b/${id}`.length)),
  objects: [...s3.objects.keys()].filter((k) => k.startsWith(`t/${t.id}/hosted/b/${id}/`)).length,
});
/** Waits until nothing is stored of any of `ids`: a job the instances' own loop has taken ends when it does. */
const gone = (t: TestTeam, ...ids: string[]) =>
  waitUntil(async () => (await Promise.all(ids.map((id) => stored(t, id)))).every((s) => s.rows.length + s.objects === 0), `what is stored of ${ids.join(", ")} to go`, { between: () => round(t) });

/** A piece of `id`'s folder as fleetd's computers store it. */
const fromComputers = async (t: TestTeam, id: string) => {
  await objects(one.service, t.id).put([...botAt(id), "f", "box", "0"], "x", "application/octet-stream");
  await asTeam(db, t.id, (tx) => tx`insert into hosted_copies (at, copies) values (${botAt(id).join("/")}, ${[{ gen: "box", packedMs: 1, kind: "repo", inner: ".", parts: 1, bytes: 1, sha256: "x" }]})`);
};

test("deleting a bot also erases its added repos' stored copies; one that another bot holds, seen or not, stays until that one goes", async () => {
  const { t, remove, person } = await withAdded();
  await added(t, "p2", "Payroll", join(dir, t.name, "devbox", "p2"));
  await added(t, "x3", "plans", join(dir, t.name, "devbox", "x3"));
  await asTeam(db, t.id, async (tx) => {
    await tx`delete from repos where project_id = 'x3'`;
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('devbox', 'p2', 'data', 'devbox', 'x1', null), ('devbox', 'p1', 'plans', 'devbox', 'x3', null)`;
  });
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();
  await fromComputers(t, "x3");
  expect(await stored(t, "x3")).toEqual({ rows: ["", "/folder", "/history"], objects: 3 });
  const data = await stored(t, "x1");
  expect(data).toEqual({ rows: ["/folder", "/history"], objects: 2 });
  // Whoever deletes the first doesn't see the second.
  await asTeam(db, t.id, (tx) => tx`insert into bot_limits (machine_id, project_id, limited_by, limited_ms) values ('hosted', 'p2', 'ann', 1)`);
  await person.call("project_remove", { machineId: "hosted", projectId: "p1" });
  await gone(t, "p1", "x3");
  expect(await stored(t, "x1")).toEqual(data);
  const left = await db.admin<{ project_id: string }[]>`select project_id from projects where team_id = ${t.id} order by project_id`;
  expect(left.map((r) => r.project_id)).toEqual(["p2", "x1"]);

  await db.admin`delete from bot_limits where team_id = ${t.id}`;
  await person.call("project_remove", { machineId: "hosted", projectId: "p2" });
  await gone(t, "p2", "x1");
});

test("the last two bots with the same added repo, deleted at once, take its stored copies with them, on a computer that left as on one that is here", async () => {
  for (const left of [true, false]) {
    const { t, remove, person } = await withAdded();
    await added(t, "p2", "Payroll", join(dir, t.name, "devbox", "p2"));
    await asTeam(db, t.id, (tx) => tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('devbox', 'p2', 'data', 'devbox', 'x1', null)`);
    const both = Promise.withResolvers<void>();
    // Here, neither delete goes on before the other was asked for too.
    await computer(t, "devbox", [...ALL, CAP_PROJECT_ERASE], (call) => (call.op === "project_remove" ? both.promise.then((): Answer => ({ kind: "done" })) : undefined));
    if (left) expect((await remove()).refused).toBeUndefined();
    else for (const at of ["p1", "p2", "x1"]) await pullFolder(one.service, t.id, { machineId: "devbox", projectId: at }, "devbox", undefined);
    expect((await stored(t, "x1")).objects).toBeGreaterThan(0);
    const machineId = left ? "hosted" : "devbox";
    const answers = await Promise.all(["p1", "p2"].map((projectId) => person.call<{ ok: boolean }>("project_remove", { machineId, projectId })));
    expect(answers.map((a) => a.ok)).toEqual([true, true]);
    both.resolve();
    await gone(t, "p1", "p2", "x1");
    expect(await db.admin`select project_id from projects where team_id = ${t.id} and project_id in ('p1', 'p2', 'x1')`).toHaveLength(0);
  }
});

for (const left of [true, false]) {
  test(`a bot deleted ${left ? "after its computer was removed" : "while its lead ran elsewhere"} is taken off the other computer it worked on, once that is online; what another bot has there stays`, async () => {
    const { t, remove, runOn, person } = await withAdded();
    await added(t, "p2", "Payroll", join(dir, t.name, "devbox", "p2"));
    await asTeam(db, t.id, (tx) => tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('devbox', 'p2', 'data', 'devbox', 'x1', null)`);
    await computer(t, "devbox", [...ALL, CAP_PROJECT_ERASE, CAP_PROJECT_SETTINGS], (call) => (call.op === "project_remove" ? { kind: "done" } : undefined));
    if (left) expect((await remove()).refused).toBeUndefined();
    else for (const at of ["p1", "p2", "x1"]) await pullFolder(one.service, t.id, { machineId: "devbox", projectId: at }, "devbox", undefined);
    const machineId = left ? "hosted" : "devbox";
    const laptop = await computer(t, "laptop");
    for (const id of ["p1", "p2"]) await runOn(id, "laptop");
    const folders = await db.admin<{ id: string; at: string }[]>`select node_project_id as id, min(workspace_root) as at from project_checkouts where team_id = ${t.id} and run_machine_id = 'laptop' group by 1 order by 1`;
    expect(folders.map((f) => f.id)).toEqual(["p1", "p2", "x1", "x2"]);
    laptop.node.ws.close();
    await laptop.node.closed;
    await asTeam(db, t.id, (tx) => tx`insert into leads (machine_id, project_id, thread_id, thread_machine, started_at, session_generation) values (${machineId}, 'p1', 'th1', 'laptop', '2026-12-28T00:00:00Z', 1)`);

    // Its own computer names one folder to delete; a bot that has none left there says it of the folder it works in.
    const { next } = await person.call<{ next: string }>("project_remove", { machineId, projectId: "p1", removeWorktrees: true, removeFolder: true });
    if (left) expect(next).toContain("takes it off laptop, with its folder there unless another bot works in it, as soon as that is online");
    const bots = async () => (await db.admin<{ project_id: string }[]>`select project_id from projects where team_id = ${t.id} order by 1`).map((r) => r.project_id);
    await waitUntil(async () => (await bots()).join() === "p2,x1", "the bot to go", { between: () => round(t) });
    await waitUntil(async () => (await db.admin`select 1 from jobs where team_id = ${t.id} and kind = 'projects.leave' and error_kind is not null`).length === 2, "laptop to be tried", { between: () => round(t) });

    const told: SessionCall[] = [];
    const back = await computer(t, "laptop", ALL, (call) => (call.op === "project_remove" ? (told.push(call), { kind: "done" }) : call.op === "subscribe" ? undefined : { err: { code: "invalid", message: `nothing to say to ${call.op}` } }), laptop.node.key);
    await waitUntil(() => back.calls.some((call) => call.op === "subscribe"), "laptop to be let in");
    back.say(1, { type: "snapshot", projects: folders.map((f) => ({ projectId: f.id, title: f.id, workspaceRoot: f.at, updatedAt: "2026-12-28T12:00:00.000Z" })), sessions: [] });
    back.say(2, { type: "caught_up" });
    await waitUntil(async () => (await db.admin`select 1 from jobs where team_id = ${t.id} and kind = 'projects.leave'`).length === 0 && told.length > 0, "laptop to be told", {
      between: async () => {
        // The minute it waits for a computer that is offline is over.
        await db.admin`update jobs set leased_until = null where team_id = ${t.id} and error_kind is not null and started_at is null`;
        await round(t);
      },
    });
    const files = left ? { removeWorktrees: true } : {};
    expect(told.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([
      { op: "project_remove", projectId: "p1", erase: true, ...files, ...(left ? { removeFolder: true } : {}) },
      { op: "project_remove", projectId: "x2", erase: true, ...files },
    ].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) as SessionCall[]);
    expect(await bots()).toEqual(["p2", "x1"]);
  });
}

/**
 * Two bots with the added repo `data`, whose computer was removed and which both work on the laptop now. That refuses to
 * remove a worktree `busy` times, and answers a launch once `launching` is done. `without`: what its fleetd is too old
 * for; `files`: whether a delete asks for the bot's folder and worktrees.
 */
async function onLaptop(busy = 1, launching: () => Promise<void> = async () => {}, { without = "", files = true } = {}) {
  const made = await withAdded();
  const { t } = made;
  await added(t, "p2", "Payroll", join(dir, t.name, "devbox", "p2"));
  await asTeam(db, t.id, (tx) => tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('devbox', 'p2', 'data', 'devbox', 'x1', null)`);
  await computer(t, "devbox");
  expect((await made.remove()).refused).toBeUndefined();
  const laptop = await computer(t, "laptop", [...ALL, CAP_DETACHED].filter((cap) => cap !== without), async (call) => {
    if (call.op === "launch") await launching();
    return call.op === "stop" && call.removeWorktree && busy-- > 0 ? { err: { code: "invalid", message: "a command is still using its home" } }
      : call.op === "project_remove" || call.op === "stop" ? { kind: "done" } : undefined;
  });
  for (const id of ["p1", "p2"]) await made.runOn(id, "laptop");
  await leadGone(t, "laptop");
  let next = "";
  /** Deletes the bot, with its folder and worktrees unless `files` is off; what the laptop was told of it. */
  const deleted = async (projectId: string) => {
    ({ next } = await made.person.call<{ next: string }>("project_remove", { machineId: "hosted", projectId, removeWorktrees: files, removeFolder: files }));
    await waitUntil(async () => (await db.admin`select 1 from project_erases where team_id = ${t.id} union all select 1 from jobs where team_id = ${t.id} and kind = 'projects.leave'`).length === 0, "the laptop to be told", {
      between: async () => {
        await db.admin`update jobs set leased_until = null where team_id = ${t.id} and error_kind is not null and started_at is null`;
        await round(t);
      },
    });
    return laptop.calls.filter((call) => call.op === "project_remove" || call.op === "stop").sort((a, b) => a.op.localeCompare(b.op));
  };
  return { ...made, laptop, deleted, said: () => next };
}

/** The jobs that still have something to tell another computer of a deleted bot. */
const leaves = async (t: TestTeam) => (await db.admin`select 1 from jobs where team_id = ${t.id} and kind = 'projects.leave'`).length;

/** An agent of Notes in `data`, which Payroll has too. */
async function inShared(t: TestTeam, kind: "read" | "write" = "read") {
  const [repo] = await db.admin<{ n: string }[]>`select n from repos where team_id = ${t.id} and name = 'data' and project_id = 'p1'`;
  return await starts(one.service).create(t.id, { ...(await project(db, t.id, "hosted", "p1")), title: "Read", kind, prompt: "Read it", repoId: `R${repo!.n}` });
}

// Commits that are nowhere else keep a worktree there for days, before the computer puts them aside.
for (const busy of [1, 12]) test(`a deleted bot's agents in a repo another bot has too are stopped there, their worktrees gone after ${busy} refusals`, async () => {
  const { t, laptop, deleted } = await onLaptop(busy);
  const task = await inShared(t);
  const { threadId } = (await starts(one.service).start(t.id, task.taskId))!.threadRef!;
  expect(laptop.calls.findLast((call) => call.op === "launch")).toMatchObject({ sessionId: threadId, projectId: "x1" });
  const told = await deleted("p1");
  const stop = (removeWorktree: boolean) => ({ op: "stop" as const, sessionId: threadId, removeWorktree });
  expect(told.filter((call) => call.op === "stop")).toEqual(Array.from({ length: busy + 1 }, () => [stop(false), stop(true)]).flat());
  expect(told.flatMap((call) => (call.op === "project_remove" ? [call.projectId] : [])).sort()).toEqual(["p1", "x2"]);
});

for (const files of [true, false]) test(`an agent that was being started in a shared repo as its bot was deleted is stopped once it runs, its worktree ${files ? "gone" : "kept, as asked"}`, async () => {
  const [asked, answer] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const { t, laptop, deleted } = await onLaptop(0, async () => {
    asked.resolve();
    await answer.promise;
  }, { files });
  const task = await inShared(t, "write");
  const starting = starts(one.service).start(t.id, task.taskId);
  await asked.promise;
  expect((await deleted("p1")).filter((call) => call.op === "stop")).toEqual([]);
  answer.resolve();
  expect(await starting).toBeUndefined();
  const { sessionId } = laptop.calls.findLast((call) => call.op === "launch") as { sessionId: string };
  await waitUntil(async () => (await leaves(t)) === 0, "the laptop to be told", { between: () => round(t) });
  expect(laptop.calls.filter((call) => call.op === "stop")).toEqual((files ? [false, true] : [false]).map((removeWorktree) => ({ op: "stop", sessionId, removeWorktree })));
});

// The laptop took the launch, or went before it did.
for (const runs of [true, false]) test(`an agent being started as its bot was deleted, whose laptop went before it answered, is stopped there once it is back${runs ? "" : ", which is no harm when it never started"}`, async () => {
  const [asked, answer] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const { t, laptop, deleted } = await onLaptop(0, async () => {
    asked.resolve();
    await answer.promise;
  });
  const task = await inShared(t, "write");
  const starting = starts(one.service).start(t.id, task.taskId);
  await asked.promise;
  await deleted("p1");
  laptop.node.ws.close();
  await laptop.node.closed;
  expect(await starting).toBeUndefined();
  answer.resolve();
  const { sessionId } = laptop.calls.findLast((call) => call.op === "launch") as { sessionId: string };
  const back = await computer(t, "laptop", [...ALL, CAP_DETACHED], (call) =>
    call.op !== "stop" ? undefined : runs ? { kind: "done" } : { err: { code: "not_found", message: `no session ${call.sessionId}` } }, laptop.node.key);
  await waitUntil(async () => (await leaves(t)) === 0, "the laptop to be told", {
    between: async () => {
      await db.admin`update jobs set leased_until = null where team_id = ${t.id} and error_kind is not null and started_at is null`;
      await round(t);
    },
  });
  // Asked twice: a launch it was still at the first time is a session by the second.
  const stops = back.calls.flatMap((call) => (call.op === "stop" ? [call] : []));
  expect(new Set(stops.map((call) => call.sessionId))).toEqual(new Set([sessionId]));
  expect(stops.map((call) => call.removeWorktree).sort()).toEqual(runs ? [false, false, true, true] : [false, false]);
});

test("a deleted bot's folder stays on a computer whose fleetd can't tell that another bot works in it through a link, and the answer says so", async () => {
  const { t, deleted, said } = await onLaptop(0, undefined, { without: CAP_FOLDER_CHECKED });
  const [at] = await db.admin<{ root: string }[]>`select workspace_root as root from project_checkouts where team_id = ${t.id} and run_machine_id = 'laptop' and node_project_id = 'p1'`;
  symlinkSync(at!.root, `${at!.root}-link`);
  await asTeam(db, t.id, (tx) => tx`insert into projects (machine_id, project_id, search, last_activity_at, data)
    values ('laptop', 'p3', 'p3', '', ${{ machineId: "laptop", projectId: "p3", title: "Same folder", workspaceRoot: `${at!.root}-link`, threads: { running: 0, waiting: 0, idle: 0, failed: 0 }, lastActivityAt: "" }}::jsonb)`);
  expect(await deleted("p1")).toContainEqual({ op: "project_remove", projectId: "p1", erase: true, removeWorktrees: true });
  expect(said()).toContain("takes it off laptop, where its folder stays, as soon as that is online. Its folder on laptop stays: fleetd is too old there");
});

test("a bot isn't deleted with its folder while fleetd on its own computer is too old to check the folder: it is refused, with nothing gone", async () => {
  for (const old of [true, false]) {
    const { t, person } = await withBots([["p1", "Notes"]]);
    const devbox = await computer(t, "devbox", [...ALL, CAP_PROJECT_ERASE].filter((cap) => !old || cap !== CAP_FOLDER_CHECKED), (call) => (call.op === "project_remove" ? { kind: "done" } : undefined));
    const remove = (removeFolder: boolean) => person.call<{ next: string; refused?: { message: string } }>("project_remove", { machineId: "devbox", projectId: "p1", removeFolder });
    if (old) {
      expect((await remove(true)).refused?.message).toBe("Update fleetd on devbox first: it is too old to check that no other bot works in this folder, so nothing was deleted");
      expect(await db.admin`select 1 from projects where team_id = ${t.id} and project_id = 'p1'`).toHaveLength(1);
      expect(await db.admin`select 1 from jobs where team_id = ${t.id} and kind = 'projects.delete'`).toHaveLength(0);
    }
    // Without its folder it goes on the old one too.
    const { next } = await remove(!old);
    expect(next).toContain(old ? "Its folder, files and branches stay on the machine." : "and its folder with everything in it");
    await waitUntil(() => devbox.calls.some((call) => call.op === "project_remove"), "devbox to be told", { between: () => round(t) });
    expect(devbox.calls.filter((call) => call.op === "project_remove")).toEqual([{ op: "project_remove", projectId: "p1", erase: true, ...(old ? {} : { removeFolder: true }) }]);
  }
});

for (const [how, written] of [["in it", (root: string) => root], ["in it, its path written another way", (root: string) => `${dirname(root)}/./${basename(root)}`], ["in a folder of it", (root: string) => `${root}/site`]] as const) test(`a deleted bot's folder on another computer stays while another bot works ${how}`, async () => {
  const { t, laptop, deleted } = await onLaptop();
  const [at] = await db.admin<{ root: string }[]>`select workspace_root as root from project_checkouts where team_id = ${t.id} and run_machine_id = 'laptop' and node_project_id = 'p1'`;
  await asTeam(db, t.id, (tx) => tx`insert into projects (machine_id, project_id, search, last_activity_at, data)
    values ('laptop', 'p3', 'p3', '', ${{ machineId: "laptop", projectId: "p3", title: "Same folder", workspaceRoot: written(at!.root), threads: { running: 0, waiting: 0, idle: 0, failed: 0 }, lastActivityAt: "" }}::jsonb)`);
  await deleted("p1");
  expect(laptop.calls.filter((call) => call.op === "project_remove" && call.projectId === "p1")).toEqual([{ op: "project_remove", projectId: "p1", erase: true, removeWorktrees: true }]);
});

test("a repo taken out of its bots goes from the other computer when deleted as a bot of its own", async () => {
  const { runOn, person, deleted } = await onLaptop();
  for (const projectId of ["p1", "p2"]) await person.call("project_repo_remove", { machineId: "hosted", projectId, name: "data" });
  await runOn("x1", "laptop");
  expect(await deleted("x1")).toEqual([{ op: "project_remove", projectId: "x1", erase: true, removeWorktrees: true, removeFolder: true }]);
});

/** How a delete of the bot goes wrong on its computer: at which folder, whether that is gone there by then, and what comes instead of the answer. */
const WRONG = {
  "a later repo can't be taken out": { at: "x2", took: false, link: true },
  "the answer about a repo is lost": { at: "x1", took: true, link: true },
  "the computer goes away before it answers about a repo": { at: "x1", took: true, link: false },
  "the answer about the bot itself is lost": { at: "p1", took: true, link: true },
};
for (const [why, wrong] of Object.entries(WRONG)) {
  test(`a delete goes on until the bot, its added repos and all their stored copies are gone, when ${why}`, async () => {
    const again = { ...REMOVE_WAIT };
    REMOVE_WAIT.againMs = 10;
    try {
      const { t, root, remove, person } = await withAdded();
      // What isn't pushed keeps the computer here, with the copies made already.
      commit(root("x2"), "page.html", "not pushed");
      let fails = wrong.link ? REMOVE_WAIT.tries : 1;
      const asked = new Set<string>();
      const answer = async (call: SessionCall, m: Machine): Promise<Answer> => {
        if (call.op !== "project_remove") return undefined;
        const { projectId } = call;
        asked.add(projectId);
        const fail = projectId === wrong.at && fails-- > 0;
        // As the computer's own word on it is taken in, before its answer.
        if (!fail || wrong.took) {
          await asTeam(db, t.id, async (tx) => {
            await projectForget(tx as unknown as Tx, { machineId: "devbox", projectId });
            await append(tx as unknown as Tx, clock, { at: new Date(1).toISOString(), type: "project.removed", machineId: "devbox", projectId, summary: `Bot "${projectId}" on devbox was removed`, data: { title: projectId } });
          });
        }
        if (!fail) return { kind: "done" };
        if (!wrong.link) m.node.ws.close();
        return { err: { code: "invalid", message: "the disk is busy" } };
      };
      const m = await computer(t, "devbox", [...ALL, CAP_PROJECT_ERASE], answer);
      expect((await remove()).refused).toBeDefined();
      expect((await stored(t, "x1")).rows).toEqual(["/folder", "/history"]);
      expect((await person.call<{ ok: boolean }>("project_remove", { machineId: "devbox", projectId: "p1" })).ok).toBe(true);
      await waitUntil(() => fails <= 0, "the computer to fail", { between: () => round(t) });
      if (!wrong.link) {
        await m.node.closed;
        await computer(t, "devbox", [...ALL, CAP_PROJECT_ERASE], answer, m.node.key);
      }
      // Asked for again meanwhile, it goes on from what the first one had.
      if (wrong.link && wrong.at !== "p1") expect((await person.call<{ ok: boolean }>("project_remove", { machineId: "devbox", projectId: "p1" })).ok).toBe(true);
      const left = async () => (await db.admin`select 1 from projects where team_id = ${t.id} union all select 1 from project_erases where team_id = ${t.id} union all select 1 from jobs where team_id = ${t.id} and kind = 'projects.delete'`).length;
      await waitUntil(async () => (await left()) === 0, "the delete to end", {
        between: async () => {
          // The job's wait after its failed try is over.
          await db.admin`update jobs set leased_until = null where team_id = ${t.id} and error_kind is not null and started_at is null`;
          await round(t);
        },
      });
      await gone(t, "p1", "x1", "x2");
      expect(asked).toEqual(new Set(["p1", "x1", "x2"]));
    } finally {
      Object.assign(REMOVE_WAIT, again);
    }
  });
}

test("a repo taken out of its bot keeps its stored copies as the bot of its own it is then, and they go when that is deleted", async () => {
  const { t, remove, person } = await withAdded();
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();
  const data = await stored(t, "x1");
  await person.call("project_repo_remove", { machineId: "hosted", projectId: "p1", name: "data" });
  for (let i = 0; i < 3; i++) await round(t);
  expect(await stored(t, "x1")).toEqual(data);
  await person.call("project_remove", { machineId: "hosted", projectId: "p1" });
  await gone(t, "p1");
  expect(await stored(t, "x1")).toEqual(data);
  await person.call("project_remove", { machineId: "hosted", projectId: "x1" });
  await gone(t, "x1");
});
