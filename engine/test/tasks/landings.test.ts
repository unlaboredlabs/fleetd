import { expect, test } from "bun:test";
import { renameSync } from "node:fs";
import { join } from "node:path";
import type { Claim, WorkClaimOutput } from "fleetd/contracts";
import { access } from "../../src/hosts/index.ts";
import { scopeOf } from "../../src/projects/store.ts";
import { queueBind, scanJob } from "../../src/tasks/work/landings.ts";
import { LINKED } from "../../src/tasks/work/seams.ts";
import { queueScan } from "../../src/tasks/work/store.ts";
import { project } from "../harness.ts";
import { clock, type TestTeam, until } from "../link/fixtures.ts";
import { setup, a, ada, add, agent, archive, asks, b, bea, bot, checkout, checkoutOf, claims, connected, db, dir, git, heard, inspected, logged, one, onlyShop, origin, pass, pointAt, privately, push, recorded, scope, settle, stateOf, told, two, type Client } from "./landings_kit.ts";

setup();

/** How many times the claim was announced as ended. */
const ended = async (t: TestTeam, claimId: string) =>
  (await db.admin`select 1 from events where team_id = ${t.id} and type = 'work.ended' and data -> 'data' ->> 'claimId' = ${claimId}`).length;
const landings = (t: TestTeam) =>
  db.admin<{ sha: string; route: string; data: { claimIds: string[]; headBranch: string | null } }[]>`select sha, route, data from landings where team_id = ${t.id} order by at_ms, sha`;

/** The scope's scan queued now, as a pass queues it. */
const scanNow = () => one.service.db.transaction(a.id, (tx) => queueScan(tx, scope));

const claim = async (client: Client, title: string, branch: string) => (await client.call<WorkClaimOutput>("work_claim", { repo: origin, title, branch })).claim as Claim;

test("a commit pushed outside fleetd ends its claim once, whichever instance scans, and another team's is untouched", async () => {
  const ours = await claim(agent, "Dark mode", "feat/dark");
  const theirs = await claim(bea, "Dark mode", "feat/dark");
  const sha = await push("Merge branch 'feat/dark'", "dark.css", clock.at);
  await scanNow();
  await settle();
  expect(await stateOf(a, ours.claimId)).toBe("landed");
  expect((await claims(a)).find((c) => c.data.claimId === ours.claimId)?.data.end).toMatchObject({ reason: `${sha.slice(0, 7)} landed on main: branch feat/dark`, landing: sha });
  expect(await landings(a)).toEqual([{ sha, route: "direct_push", data: expect.objectContaining({ claimIds: [ours.claimId], headBranch: "feat/dark" }) }]);
  // Scanned again through both instances: nothing more lands or ends.
  await scanNow();
  await settle();
  expect(await ended(a, ours.claimId)).toBe(1);
  expect(await landings(a)).toHaveLength(1);
  // The other team's repo of the same name: its claim stays, and nothing of it was recorded or watched.
  expect(await stateOf(b, theirs.claimId)).toBe("active");
  expect(await landings(b)).toEqual([]);
  expect(await db.admin`select 1 from landing_watch where team_id = ${b.id}`).toEqual([]);
});

const race = "error: refs/remotes/origin/main: incorrect old value provided";
for (const { name, failures, waits, notice } of [
  { name: "another fetch moved origin/main", failures: [race], waits: [1000], notice: undefined },
  { name: "the lock persists", failures: [race, race, race], waits: [1000, 4000], notice: "kept finding a lock" },
  { name: "origin is unreachable", failures: ["fatal: Could not resolve host: example.com"], waits: [], notice: "network there is down" },
  { name: "credentials were refused", failures: ["Permission denied (publickey)."], waits: [], notice: "credential helper" },
]) {
  test(`landing fetch when ${name}`, async () => {
    clock.at += 3_600_000; // Each case starts outside the previous outage's notice window.
    const sha = await push(name, "fetch.txt");
    const slept: number[] = [];
    let fetches = 0;
    const job = scanJob({
      ...LINKED,
      async sleep(ms) {
        slept.push(ms);
      },
      async git(service, team, machine, cwd, args, repo) {
        if (args[0] === "fetch") {
          const out = failures[fetches++];
          // The other fetch won the race. The retry will find origin/main current.
          if (out === race && !notice) git(checkout, "fetch", "--quiet", "origin");
          if (out) return { code: 1, out };
        }
        return LINKED.git(service, team, machine, cwd, args, repo);
      },
    });
    const scan = () => job.outside({ service: one.service, team: a.id, clock }, { jobId: "scan", kind: "tasks.scan", data: scope, attempts: 1 });
    const failing = async () => (await db.admin<{ scan_failing: boolean }[]>`select scan_failing from work_projects where team_id = ${a.id} and project_id = 'shop'`)[0]!.scan_failing;
    await scan();
    const lines = await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers
      where team_id = ${a.id} and project_id = 'shop' and at_ms = ${clock.at} and trigger ->> 'text' like '%see what lands%'`;
    if (notice) {
      expect(lines).toHaveLength(1);
      expect(lines[0]!.text).toContain(notice);
      if (notice !== "credential helper") expect(lines[0]!.text).not.toContain("credential helper");
      expect(await failing()).toBe(true);
      expect(fetches).toBe(failures.length);
      await scan();
    } else {
      expect(lines).toEqual([]);
    }
    expect(slept).toEqual(waits);
    expect(fetches).toBe(failures.length + 1);
    expect(await failing()).toBe(false);
    expect((await landings(a)).some((row) => row.sha === sha)).toBe(true);
  });
}

test("a private GitCafe or Origin repo added to a checkout with no origin/HEAD is bound by the team's token, and its pushes land", async () => {
  for (const { service } of [one, two]) access(service).hosts = { open: async () => undefined, gitToken: async (_service, _team, repo) => `sealed for ${repo}` };
  for (const [host, name] of [["git.cafe", "cafe-new"], ["origin.cursor.com", "cursor-new"]] as const) {
    const repo = `${host}/acme/${name}`;
    const root = join(dir, name);
    git(dir, "init", "--quiet", root);
    git(root, "remote", "add", "origin", `https://${repo}.git`);
    git(root, "config", `url.${origin}.insteadOf`, `https://${repo}.git`);
    privately.add(root);
    await project(db, a.id, "devbox", name);
    await db.admin`update projects set data = jsonb_set(data, '{workspaceRoot}', to_jsonb(${root}::text)) where team_id = ${a.id} and project_id = ${name}`;
    asks.length = 0;
    await one.service.db.transaction(a.id, (tx) => queueBind(tx, "devbox"));
    await settle();
    expect(asks.filter((ask) => ask.cwd === root && ask.git === "ls-remote")[0]).toEqual({ cwd: root, git: "ls-remote", token: `sealed for ${repo}` });
    expect(await one.service.db.transaction(a.id, (tx) => scopeOf(tx, { machineId: "devbox", projectId: name }))).toEqual({ repoKey: repo, base: "main" });

    const sha = await push(`Start ${name}`, `${name}.txt`);
    await one.service.db.transaction(a.id, (tx) => queueScan(tx, { repoKey: repo, base: "main" }));
    await settle();
    expect(await db.admin`select sha from landings where team_id = ${a.id} and repo_key = ${repo}`).toEqual([{ sha }]);
  }
});

test("the base of a GitCafe or Origin repo is read with the team's token for it, one that only reads; GitHub's as before", async () => {
  const minted: unknown[] = [];
  let down = false;
  for (const { service } of [one, two])
    access(service).hosts = {
      open: async () => undefined,
      gitToken: async (_service, team, repo, machineId, reach) => {
        if (down) throw new Error("the host doesn't answer");
        minted.push({ team, repo, machineId, reach });
        return `sealed for ${repo}`;
      },
    };
  for (const [host, name] of [["git.cafe", "cafe"], ["origin.cursor.com", "cursor"], ["github.com", "hub"]] as const) {
    const repo = `${host}/acme/${name}`;
    const token = host === "github.com" ? {} : { token: `sealed for ${repo}` };
    asks.length = 0;
    // A checkout whose origin is the repo's address there; its git goes to the bare repo instead.
    const root = join(dir, name);
    git(dir, "clone", "--quiet", origin, root);
    git(root, "config", "remote.origin.url", `https://${repo}.git`);
    git(root, "config", `url.${origin}.insteadOf`, `https://${repo}.git`);
    await project(db, a.id, "devbox", name);
    await db.admin`update projects set data = jsonb_set(data, '{workspaceRoot}', to_jsonb(${root}::text)) where team_id = ${a.id} and project_id = ${name}`;
    await one.service.db.transaction(a.id, (tx) => queueBind(tx, "devbox"));
    await settle();
    const at = { repoKey: repo, base: "main" };
    const scan = async () => {
      asks.length = 0;
      await one.service.db.transaction(a.id, (tx) => queueScan(tx, at));
      await settle();
      return asks.filter((ask) => ask.cwd === root);
    };
    const landed = async () => (await db.admin<{ sha: string }[]>`select sha from landings where team_id = ${a.id} and repo_key = ${repo} order by sha`).map((l) => l.sha);

    const sha = await push(`Tidy ${name}`, `${name}.txt`);
    const ran = await scan();
    // What talks to the host carries the token, and nothing else does.
    expect(ran.filter((ask) => ["ls-remote", "fetch"].includes(ask.git))).toEqual([{ cwd: root, git: "ls-remote", ...token }, { cwd: root, git: "fetch", ...token }]);
    expect(ran.filter((ask) => ask.token !== undefined && !["ls-remote", "fetch"].includes(ask.git))).toEqual([]);
    expect(await landed()).toEqual([sha]);

    // While no token can be had nothing is guessed, and nobody is told their git is broken; the next scan catches up.
    if (host === "github.com") continue;
    down = true;
    const next = await push(`Tidy ${name} again`, `${name}.txt`);
    expect(await scan()).toEqual([]);
    expect(await landed()).toEqual([sha]);
    expect(await db.admin`select 1 from landing_watch where team_id = ${a.id} and repo_key = ${repo} and last_sha = ${sha}`).toHaveLength(1);
    down = false;
    await scan();
    expect(await landed()).toEqual([sha, next].sort());
  }
  expect([...new Set(minted.map((m) => JSON.stringify(m)))]).toEqual(["git.cafe/acme/cafe", "origin.cursor.com/acme/cursor"].map((repo) => JSON.stringify({ team: a.id, repo, machineId: "devbox", reach: { read: true, background: true } })));
});

const DAY = 24 * 60 * 60_000;

test("a GitCafe repo added from a checkout a month old: a commit pushed before the add is never told, an older one pushed after it is", async () => {
  const host = connected();
  const { repo, root } = checkoutOf("old");
  // Made and pushed since that checkout's last fetch, right before the add.
  await push("Five minutes before", "old-before.txt", clock.now() - 5 * 60_000);
  expect((await add({ path: root })).says).not.toContain("couldn't be read");
  // Made yesterday, pushed now; an agent's fetch moves the checkout past it before the first scan.
  const after = await push("Made yesterday", "old-after.txt", clock.now() - DAY);
  git(root, "fetch", "--quiet", "origin");
  expect(await told(repo)).toEqual([]);
  host.rest = true;
  expect(await told(repo)).toEqual([after]);
  const next = await push("Made last week", "old-next.txt", clock.now() - 7 * DAY);
  expect(await told(repo)).toEqual([after, next]);
});

test("a GitCafe repo added from a checkout with a main of its own and no origin/main: what is pushed before its first scan is told", async () => {
  const host = connected();
  const { repo, root } = checkoutOf("bare-main");
  git(root, "remote", "set-head", "origin", "--delete");
  git(root, "update-ref", "-d", "refs/remotes/origin/main");
  await add({ path: root });
  const after = [await push("One", "bare-main.txt"), await push("Two", "bare-main.txt")];
  expect(await told(repo)).toEqual([]);
  host.rest = true;
  expect(await told(repo)).toEqual(after);
});

test("a GitCafe repo cloned by the add, and one added to a bot: a push its checkout fetched before its first scan is told", async () => {
  const host = connected();
  const { added } = await add({ url: "https://git.cafe/acme/cloned", dest: join(dir, "cloned") });
  const ended = async () => (await db.admin<{ data: { type: string } }[]>`select data from events where team_id = ${a.id} and data #>> '{data,addId}' = ${added.addId!} and data ->> 'type' in ('project.added', 'project.add_failed')`)[0]?.data.type;
  await until(async () => (await ended()) !== undefined, "the clone's end");
  expect(await ended()).toBe("project.added");
  const { repo, root } = checkoutOf("second");
  await inspected(root);
  expect((await ada.call<{ refused?: unknown }>("project_repo_add", { machineId: "devbox", projectId: "shop", path: root })).refused).toBeUndefined();
  const after = await push("Right after", "cloned.txt");
  for (const at of [join(dir, "cloned"), root]) git(at, "fetch", "--quiet", "origin");
  host.rest = true;
  expect(await told("git.cafe/acme/cloned")).toEqual([after]);
  expect(await told(repo)).toEqual([after]);
});

test("a bot's checkout that gets its GitCafe origin later starts where the base was when that was seen", async () => {
  const host = connected();
  const root = join(dir, "later");
  git(dir, "clone", "--quiet", origin, root);
  git(root, "remote", "remove", "origin");
  await project(db, a.id, "devbox", "later");
  await db.admin`update projects set data = jsonb_set(data, '{workspaceRoot}', to_jsonb(${root}::text)) where team_id = ${a.id} and project_id = 'later'`;
  git(root, "remote", "add", "origin", "https://git.cafe/acme/later.git");
  pointAt(root, "git.cafe/acme/later");
  git(root, "fetch", "--quiet", "origin");
  git(root, "remote", "set-head", "origin", "main");
  await one.service.db.transaction(a.id, (tx) => queueBind(tx, "devbox"));
  await settle();
  const after = await push("After the origin", "later.txt");
  host.rest = true;
  expect(await told("git.cafe/acme/later")).toEqual([after]);
});

test("a GitCafe that doesn't say where the base is as its repo is added: the add says so, and the first scan's answer is the start", async () => {
  const host = connected();
  host.down = true;
  const { repo, root } = checkoutOf("unread");
  expect((await add({ path: root })).says).toStartWith("GitCafe couldn't be read just now: what lands is told from fleetd's first read of it on. ");
  const missed = await push("Before the first read", "unread.txt");
  host.rest = true;
  expect(await told(repo)).toEqual([]);
  const next = await push("After the first read", "unread.txt");
  expect(await told(repo)).toEqual([next]);
  expect(missed).not.toBe(next);
});

test("adding a GitHub repo asks nothing more: its first scan is its start, as before", async () => {
  connected();
  const { root } = checkoutOf("onhub");
  pointAt(root, "github.com/acme/onhub");
  asks.length = 0;
  await add({ path: root });
  expect(asks.filter((ask) => ask.cwd === root)).toEqual([]);
  expect(await db.admin`select 1 from landing_watch where team_id = ${a.id} and repo_key = 'github.com/acme/onhub'`).toEqual([]);
});

test("an archived bot's base isn't read; taken out of the archive, it goes on from the last commit it knew", async () => {
  const { root, scope: own } = await bot("put-away");
  await archive("put-away", true);
  asks.length = 0;
  const first = await push("Pushed while archived", "put-away.txt");
  await pass();
  expect(asks.filter((ask) => ask.cwd === root && ask.git === "ls-remote")).toEqual([]);
  expect(await recorded(own.repoKey)).toEqual([]);

  await archive("put-away", false);
  const second = await push("Pushed after", "put-away.txt");
  await pass();
  await pass();
  expect(await recorded(own.repoKey)).toEqual([first, second]);
  expect(await heard("put-away")).toEqual([expect.stringContaining(first.slice(0, 7)), expect.stringContaining(second.slice(0, 7))]);
  await onlyShop();
});

test("a bot whose folder is gone: the log and its lead's one line say so, it is tried once an hour, and what landed meanwhile is told once it is back", async () => {
  const { root, scope: own } = await bot("deleted");
  renameSync(root, `${root}.away`);
  const lines = await logged(pass);
  expect(lines).toEqual([`landings: the base was not read project=deleted: gone`]);
  expect(await heard("deleted")).toEqual([`fleetd can't see what lands on main of github.com/acme/deleted: its folder ${root} doesn't exist on devbox any more. Merges and pushes made outside fleetd stay unseen until it is back there.`]);
  // The passes of the hour ask nothing of it, and those of the two days after say nothing more to its lead.
  asks.length = 0;
  for (let i = 0; i < 3; i++) {
    clock.at += 60_000;
    await pass();
  }
  const read = () => asks.filter((ask) => ask.cwd === root && ask.git === "ls-remote").length;
  expect(read()).toBe(0);
  for (let i = 1; i <= 48; i += 1) {
    clock.at += 3_600_000;
    await one.service.db.transaction(a.id, (tx) => queueScan(tx, own));
    await settle();
    expect(read()).toBe(i);
  }
  expect(await heard("deleted")).toHaveLength(1);

  const shas = [await push("Away one", "away.txt"), await push("Away two", "away.txt")];
  renameSync(`${root}.away`, root);
  clock.at += 3_600_000;
  await pass();
  await pass();
  expect(await recorded(own.repoKey)).toEqual(shas);
  expect((await heard("deleted")).slice(1)).toEqual(shas.map((sha) => expect.stringContaining(sha.slice(0, 7))));
  await onlyShop();
});

test("an outage that begins soon after another failure is told once an hour has passed since the last line, and once however long it lasts", async () => {
  const { root, scope: own } = await bot("flaky");
  let out: string | undefined;
  const job = scanJob({
    ...LINKED,
    async sleep() {},
    git: async (service, team, machine, cwd, args, repo) => (out !== undefined && cwd === root && args[0] === "ls-remote" ? { code: 128, out } : await LINKED.git(service, team, machine, cwd, args, repo)),
  });
  const scan = async (minutes = 1) => {
    clock.at += minutes * 60_000;
    await job.outside({ service: one.service, team: a.id, clock }, { jobId: "scan", kind: "tasks.scan", data: own, attempts: 1 });
  };
  // A race that passes by itself: told, and over at the next read.
  out = "cannot lock ref 'refs/remotes/origin/main'";
  await scan();
  expect(await heard("flaky")).toHaveLength(1);
  out = undefined;
  await scan();
  // An outage ten minutes later, a try a minute: nothing for the rest of the hour, then one line, then none.
  out = "fatal: unable to access 'https://github.com/acme/flaky.git/': something https://ada:hunter22@github.com/acme new";
  const lines = await logged(async () => {
    await scan(10);
    for (let i = 0; i < 40; i++) await scan();
    expect(await heard("flaky")).toHaveLength(1);
    for (let i = 0; i < 200; i++) await scan();
  });
  expect(await heard("flaky")).toHaveLength(2);
  expect((await heard("flaky"))[1]).toContain("failed to read origin");
  // The log has git's own words, with no address, name or login in them.
  expect(new Set(lines)).toEqual(new Set(["landings: the base was not read project=flaky: other (fatal: unable to access …: something … new)"]));
  const sha = await push("During the outage", "flaky.txt");
  await scan();
  out = undefined;
  await scan();
  await scan();
  expect(await recorded(own.repoKey)).toEqual([sha]);
  expect((await heard("flaky")).slice(2)).toEqual([expect.stringContaining(sha.slice(0, 7))]);
  // Over and begun again long after the last line: told at once.
  out = "Permission denied (publickey).";
  await scan(61);
  expect((await heard("flaky")).slice(3)).toEqual([expect.stringContaining("credential helper")]);
  await onlyShop();
});
