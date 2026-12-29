import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CAP_DETACHED, CAP_GIT_HISTORY } from "fleetd/shared/node_link";
import { type SessionCall, type SessionLaunch } from "fleetd/shared/sessions";
import { historyCopyOf, restoreHistoryPiece } from "../../../fleetd/src/node/sessions/history_copy.ts";
import { ensureOnOwnMachine, pullFolder } from "../../src/leads/folders.ts";
import { pickMoveTarget } from "../../src/leads/failover.ts";
import { pickForNewLead } from "../../src/leads/place.ts";
import { start } from "../../src/leads/start.ts";
import { asTeam, waitUntil } from "../harness.ts";
import { clock, type TestTeam } from "../link/fixtures.ts";
import { type Answer } from "../tasks/machine.ts";
import { setup, ALL, NOTES, added, commit, computer, db, dir, fromBox, git, leadGone, newRepo, one, s3, withAdded, withBots } from "./bring_kit.ts";

setup();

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
