import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CAP_FOLDER_COPY, CAP_GIT_HISTORY } from "fleetd/shared/node_link";
import { ensureOnOwnMachine } from "../../src/leads/folders.ts";
import { pullHistory } from "../../src/leads/history.ts";
import { WAIT } from "../../src/machines/bring.ts";
import * as plugs from "../../src/plugs/machines.ts";
import { erase } from "../../src/projects/erase.ts";
import { ERASED } from "../../src/projects/erased.ts";
import { STAND_INS } from "../../src/projects/seams.ts";
import { projectForget } from "../../src/projects/store.ts";
import { asTeam, waitUntil } from "../harness.ts";
import { clock } from "../link/fixtures.ts";
import { standIn } from "../stand_in.ts";
import { type Machine } from "../tasks/machine.ts";
import { setup, ALL, COPIES, added, commit, computer, db, dir, fromBox, git, one, round, s3, two, wait, withBots } from "./bring_kit.ts";

setup();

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

  // The erase below also asks the laptop to remove its checkout. Answer so the job can finish.
  await computer(t, "laptop", ALL, (call) => (call.op === "project_remove" ? { kind: "done" } : undefined));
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
