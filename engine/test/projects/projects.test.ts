// Projects and repos through `/mcp` of two instances: every call goes to the next instance in turn, so what one
// wrote the other reads. The machines are a stand-in for the link (no node, no git): each team's machines have a
// few folders, answer the hub's session calls as a node does, and a clone waits until the test lets it end. A
// clone's progress frames are handed to the instance that didn't start it, as when the other holds the link.
import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { botLookOf, type ChatHistoryOutput, type RequestsListOutput, type ProjectAddOutput, type ProjectRepoAddOutput, type ProjectRepoListOutput } from "fleetd/contracts";
import { NodeCommandError } from "fleetd/hub/link/commands";
import { ToolError } from "fleetd/shared/errors";
import type { RepoFacts, SessionCall, SessionOutput, SessionResult } from "fleetd/shared/sessions";
import { acquireLease, addJob, type Tx } from "../../src/area.ts";
import { append } from "../../src/events.ts";
import type { Instance } from "../../src/instance.ts";
import { area as chat } from "../../src/chat/area.ts";
import { LEAD_CALLS } from "../../src/chat/lead_calls.ts";
import { ports } from "../../src/chat/ports.ts";
import { closeOpen, create as openRequest } from "../../src/chat/requests.ts";
import { type GitHubAnswer, inspectWith } from "../../src/github/inspect.ts";
import { area as people } from "../../src/people/area.ts";
import { projectsArea } from "../../src/projects/area.ts";
import { leadCalls, PROJECT_PROPOSE_TOOL, proposal, setupUndo } from "../../src/projects/calls.ts";
import { waiting } from "../../src/projects/clones.ts";
import { DELETE_JOB, READD_WAIT, REMOVE_WAIT } from "../../src/projects/remove.ts";
import { settleTrain } from "../../src/projects/settings.ts";
import { projectForget, projectGet, projectNamed, projectsList, repos } from "../../src/projects/store.ts";
import { pass } from "../../src/projects/loops.ts";
import { type MachineLink, NODE_KEEPS_THEM, type Seams } from "../../src/projects/seams.ts";
import { database, instance, jobsUntil, key, limitBot, mcpClient, noExtraBot, stopCluster, team, type TestDb } from "../harness.ts";
import { until } from "../link/fixtures.ts";
import { settingsPath } from "../../src/settings_path.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
let now = NOW;
const clock = { now: () => now };

type Refused = { refused: { code: string; message: string; fix: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

const ALL_CAPS = ["repos", "folder_make", "project_settings", "project_env_copy", "order_env", "project_erase", "assistant"];

/** A machine as the stand-in keeps it: its folders by path, and how it is linked. */
type Machine = { folders: Map<string, RepoFacts>; link?: MachineLink };
const machines = new Map<string, Machine>();
const sent: string[] = [];
/** A clone waits on this until the test answers it. */
let cloning: PromiseWithResolvers<SessionResult> | undefined;
/** Hold a node's upsert reply after the node has already reported the bot to the service. */
let registering: PromiseWithResolvers<void> | undefined;
let github: (path: string) => GitHubAnswer | undefined = () => undefined;
/** What a node does when asked to remove a project, before it answers. */
let removing: ((projectId: string) => Promise<void>) | undefined;
/** What each erase handed on. */
const erasedOf: { projectId: string; skillBundles: string[] }[] = [];
/** What an erase does at its end, its transaction still open, before it hands on. */
let erasing: ((projectId: string) => Promise<void>) | undefined;

const machineOf = (team: string, m: string) => machines.get(`${team}/${m}`);
const ok = (out: SessionOutput): SessionResult => ({ ok: out });

function answer(team: string, m: string, call: SessionCall): Promise<SessionResult> | SessionResult {
  const machine = machineOf(team, m) as Machine;
  const facts = (path: string): RepoFacts => machine.folders.get(path) ?? { exists: false, isGit: false };
  switch (call.op) {
    case "repo_scan":
      return ok({ kind: "repos", cloneRoot: m === "m2" ? "/spare/src" : "/home/dev/src", projectsRoot: m === "m2" ? "/spare/projects" : "/home/dev/projects", repos: [...machine.folders].filter(([, f]) => f.isGit).map(([path, f]) => ({ path, ...(f.remote ? { remote: f.remote } : {}) })) });
    case "repo_inspect":
      return ok({ kind: "repo_facts", ...facts(call.path) });
    case "folder_make":
      if (!call.dryRun) machine.folders.set(call.path, { exists: true, isGit: call.gitInit === true });
      return ok({ kind: "folder", path: call.path });
    case "project_upsert":
      if (!registering) return ok({ kind: "done" });
      return one.service.db.transaction(team, (tx) => projectNamed(tx, { machineId: m, projectId: call.projectId }, call.title, call.workspaceRoot, new Date(NOW).toISOString()))
        .then(() => registering?.promise).then(() => ok({ kind: "done" }));
    case "repo_clone":
      cloning = Promise.withResolvers<SessionResult>();
      return cloning.promise.then((result) => {
        if ("ok" in result) machine.folders.set(call.dest, { exists: true, isGit: true, remote: call.url, defaultBranch: "main" });
        return result;
      });
    case "list_files":
      return ok({ kind: "files", paths: ["src/app.ts", "src/app.test.ts"].filter((p) => p.includes(call.query ?? "")), truncated: false });
    case "project_worktrees":
      return ok({ kind: "project_worktrees", dir: `/home/dev/.fleetd/worktrees/${call.projectId}`, baseBranch: "main", worktrees: [], signinsKept: false });
    case "project_env":
      return ok({ kind: "project_env", secrets: call.set.filter((v) => v.kind === "secret").map((v) => ({ name: v.name, fingerprint: `fp-${v.name}` })) });
    case "project_remove":
      return (removing?.(call.projectId) ?? Promise.resolve()).then(() => ok({ kind: "done" }));
    case "gh_repo_list":
      return ok({ kind: "gh_repos", owners: ["acme"], repos: [{ nameWithOwner: "acme/shop", url: "https://github.com/acme/shop", isPrivate: true }] });
    default:
      return ok({ kind: "done" });
  }
}

const seams: Seams = {
  machines: {
    list: async (tx) => (await tx<{ machine_id: string }[]>`select machine_id from machines order by machine_id`).map((row) => ({ machineId: row.machine_id })),
    link: async (tx, m) => {
      const [row] = await tx<{ team: string }[]>`select current_setting('fleetd.team') as team`;
      return machineOf(row?.team ?? "", m)?.link;
    },
    running: async () => new Map(),
    request: async (_service, team, m, call) => {
      const machine = machineOf(team, m);
      if (!machine?.link?.linked) throw new NodeCommandError(m, "offline", `${m}'s node is not linked to the hub`);
      sent.push(`${m} ${call.op}${"projectId" in call ? ` ${call.projectId}` : ""}`);
      return { result: await answer(team, m, call) };
    },
  },
  github: { inspectRepo: inspectWith(async (_service, _team, path) => github(path)), repoList: async () => ({ owners: [], repos: [], problem: "the workspace has no GitHub App" }) },
  erasing: {
    erased: async (_tx, r, what) => {
      await erasing?.(r.projectId);
      erasedOf.push({ projectId: r.projectId, skillBundles: what.skillBundles });
    },
  },
  claude: { models: async () => undefined },
  vault: NODE_KEEPS_THEM,
};

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let agent: Client;
let person: Client;
let other: Client;

const linked: MachineLink = { linked: true, ready: true, capabilities: ALL_CAPS };

async function machine(teamId: string, m: string, folders: [string, RepoFacts][], link: MachineLink | null = linked) {
  machines.set(`${teamId}/${m}`, { folders: new Map(folders), ...(link ? { link } : {}) });
  await db.admin`insert into machines (team_id, machine_id, data) values (${teamId}, ${m}, ${{ machineId: m, status: "online" }}::jsonb)`;
}

beforeAll(async () => {
  db = await database();
  [a, b] = [await team(db, "a"), await team(db, "b")];
  // People's area: who is behind each key.
  one = await instance(db, "one", { clock, areas: [projectsArea(seams), people, chat] });
  two = await instance(db, "two", { clock, areas: [projectsArea(seams), people, chat] });
  const ports = [one.httpPort, two.httpPort];
  agent = await mcpClient(ports, "a", await key(db, a, "agent", { role: "operate" }));
  person = await mcpClient(ports, "a", await key(db, a, "desk", { role: "admin", human: true }));
  other = await mcpClient(ports, "b", await key(db, b, "desk", { role: "admin", human: true }));
  const shop: RepoFacts = { exists: true, isGit: true, remote: "git@github.com:acme/shop.git", defaultBranch: "main" };
  await machine(a, "m1", [
    ["/home/dev/src/shop", shop],
    ["/home/dev/src/docs", { exists: true, isGit: true, remote: "https://github.com/acme/docs", defaultBranch: "main" }],
    ["/home/dev/notes", { exists: true, isGit: false }],
  ]);
  await machine(a, "m2", [["/home/dev/src/shop", shop]], null);
  await machine(b, "m1", [["/home/dev/src/shop", shop]]);
});
afterAll(() => stopCluster(db, one, two));
beforeEach(() => {
  sent.length = 0;
  github = () => undefined;
  now = NOW;
});

const events = (teamId: string, type: string) =>
  db.admin<{ summary: string; machine_id: string | null; project_id: string | null; data: Record<string, unknown> }[]>`
    select data ->> 'summary' as summary, machine_id, data ->> 'projectId' as project_id, data -> 'data' as data from events where team_id = ${teamId} and type = ${type} order by seq`;
const add = (client: Client, input: Record<string, unknown>) => client.call<ProjectAddOutput & Partial<Refused>>("project_add", { intro: false, ...input });
const repoList = (client: Client, r: { machineId: string; projectId: string }) => client.call<ProjectRepoListOutput & Partial<Refused>>("project_repo_list", r);
/** Runs the delete jobs on both instances until none is due: what finishes a bot's delete after its answer. */
const deleted = () => jobsUntil(db, [one, two], [DELETE_JOB]);
/** Whether team a's lists show the bot. */
const shown = (r: { machineId: string; projectId: string }) =>
  db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    return (await projectsList(tx as unknown as Tx, { shown: true })).some((p) => p.machineId === r.machineId && p.projectId === r.projectId);
  });

test("a checkout added on one instance is a project on the other, with its own repo, and the other team never sees it", async () => {
  const added = await add(agent, { machineId: "m1", path: "/home/dev/src/shop/" });
  expect(added.refused).toBeUndefined();
  expect([added.machineId, added.path, added.created]).toEqual(["m1", "/home/dev/src/shop", true]);
  expect(added.inspect?.notes).toContain("GitHub isn't connected to this workspace: connect its GitHub App to read CI and merge rules");
  const r = { machineId: "m1", projectId: added.projectId as string };
  expect(sent).toEqual(["m1 repo_inspect", `m1 project_upsert ${r.projectId}`]);
  // The next call is the other instance's: the project and its own repo are there.
  const listed = await repoList(agent, r);
  expect(listed.repos.map((x) => [x.repoId, x.name, x.repoKey, x.base, x.path])).toEqual([["R1", "shop", "github.com/acme/shop", "main", "/home/dev/src/shop"]]);
  expect((await events(a, "project.added")).map((e) => [e.machine_id, e.project_id, e.data.created, e.data.path])).toEqual([["m1", r.projectId, true, "/home/dev/src/shop"]]);
  expect((await db.admin<{ mode: string }[]>`select mode from project_approvals where team_id = ${a} and project_id = ${r.projectId}`).map((x) => x.mode)).toEqual(["yolo"]);
  // The same path again is the same project, renamed when a title is given.
  const again = await add(agent, { machineId: "m1", path: "/home/dev/src/shop", title: "Shop" });
  expect([again.projectId, again.created]).toEqual([r.projectId, false]);
  // Team b's key on team a's project: as one that doesn't exist; b's own machine m1 has no such project.
  const theirs = await repoList(other, r);
  const never = await repoList(other, { machineId: "m1", projectId: "no-such-project" });
  expect(theirs.refused?.code).toBe("not_found");
  expect(theirs.refused?.fix).toBe(never.refused?.fix);
  await noExtraBot(db, b);
  expect(await db.admin`select 1 from projects where team_id = ${b}`).toEqual([]);
});

test("a machine that isn't linked refuses the add, and a repo GitHub won't show is refused before cloning", async () => {
  // An existing checkout belongs to the named computer, even if another has the same path.
  const path = "/home/dev/src/shop";
  const local = await add(agent, { machineId: "m2", path });
  expect(local.refused).toMatchObject({ code: "machine_offline", message: expect.stringContaining("m2") });
  github = (path) => (path === "repos/acme/secret" ? { ok: false, status: 404, message: "Not Found" } : undefined);
  const refused = await add(agent, { machineId: "m1", url: "acme/secret" });
  expect(refused.refused?.code).toBe("not_found");
  expect(sent).toEqual([]);
  // fleetd's App reaching none of the team's: what to do and where, never "the team's App".
  github = (path) => (path === "repos/acme/secret" ? { ok: false, status: 404, message: "Not Found", unreached: true } : undefined);
  const unreached = (await add(agent, { machineId: "m1", url: "acme/secret" })).refused;
  expect(unreached?.message).toBe("fleetd's GitHub App doesn't reach acme/secret, or there's no such repository");
  expect(unreached?.fix).toBe(`An owner or admin installs fleetd's GitHub App on the account that owns acme/secret, with acme/secret among its repositories, in ${settingsPath("Connections")}, then adds it again. Or check the name`);
  expect(sent).toEqual([]);
});

test("what can be added, and the machine picked for it, are of the machines the caller reads", async () => {
  type Found = { machines: { machineId: string }[]; best?: string; github: { ghOn?: string; repos: { repo: string }[] } };
  const found = async (client: Client, input: Record<string, unknown> = {}) => {
    sent.length = 0;
    const out = await client.call<Found>("project_discover", input);
    return { machines: out.machines.map((m) => m.machineId), best: out.best, ghOn: out.github.ghOn, repos: out.github.repos.map((r) => r.repo), sent: [...sent] };
  };
  const onM2 = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "m2", { role: "read", machines: ["m2"] }));
  expect(await found(onM2)).toEqual({ machines: ["m2"], best: undefined, ghOn: undefined, repos: [], sent: [] });
  expect(await found(onM2, { machineId: "m1" })).toEqual({ machines: [], best: undefined, ghOn: undefined, repos: [], sent: [] });
  const everything = { best: "m1", ghOn: "m1", repos: ["acme/shop"], sent: ["m1 repo_scan", "m1 gh_repo_list"] };
  expect(await found(agent)).toEqual({ machines: ["m1", "m2"], ...everything });
  expect(await found(agent, { machineId: "m1" })).toEqual({ machines: ["m1"], ...everything });
});

test("a project removed on one instance is erased: its node forgets it, its rows go, and the other instance knows it no more", async () => {
  const project = await add(agent, { machineId: "m1", path: "/home/dev/src/docs" });
  const r = { machineId: "m1", projectId: project.projectId as string };
  const key = `m1/${r.projectId}`;
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    await tx`insert into decisions (key, scope_kind, scope_id, project_key, state, source, at_ms, data) values ('k', 'project', ${key}, ${key}, 'active', 'agent', 0, '{}'::jsonb)`;
    // Its memory and skills are rows; one bundle is its own, another a second project's skill holds too.
    await tx`insert into memory_files (machine_id, project_id, person_id, name, text, updated_ms) values ('m1', ${r.projectId}, '', 'MEMORY.md', 'notes', 0)`;
    await tx`insert into skills (machine_id, project_id, name, text, updated_ms, bundle_sha) values ('m1', ${r.projectId}, 'deploy', 'how', 0, 'sha-own'), ('m1', ${r.projectId}, 'shared', 'how', 0, 'sha-shared'), ('m1', 'elsewhere', 'shared', 'how', 0, 'sha-shared')`;
    await tx`insert into lead_triggers (machine_id, project_id, trigger, quiet, at_ms) values ('m1', ${r.projectId}, '{}'::jsonb, false, 0)`;
    await tx`insert into chat_said (machine_id, project_id, said) values ('m1', ${r.projectId}, 'hi')`;
    // Two people of the bot: one who wrote in its chat, one who left the team since.
    await tx`insert into people (person_id, name, role, created_ms) values ('p_cyyyyyyy', 'Cy', 'member', 0), ('p_gonnnnne', 'Gone', 'member', 0)`;
    await tx`update people set removed_ms = 1 where person_id = 'p_gonnnnne'`;
    for (const [seq, p] of [[1, "p_cyyyyyyy"], [2, "p_gonnnnne"]] as const) {
      await tx`insert into chat_messages (machine_id, project_id, seq, created_ms, data) values ('m1', ${r.projectId}, ${seq}, 0, ${{ author: "human", person: { personId: p, name: p } }}::jsonb)`;
    }
  });
  const removed = await person.call<{ ok: boolean; next: string }>("project_remove", { ...r });
  expect(removed.ok).toBe(true);
  // The apps that have it open hear at once which bot went and who deleted it; the erase takes both out of the log.
  expect((await events(a, "project.removed")).map((e) => e.data)).toEqual([{ title: "docs", by: { name: "desk" } }]);
  // Its answer comes before its node is asked, and it is in no list from then on.
  expect(sent.at(-1)).not.toBe(`m1 project_remove ${r.projectId}`);
  expect(await shown(r)).toBe(false);
  await deleted();
  expect(sent.at(-1)).toBe(`m1 project_remove ${r.projectId}`);
  expect((await repoList(agent, r)).refused?.code).toBe("not_found");
  expect(await db.admin`select 1 from decisions where team_id = ${a} and project_key = ${key}`).toEqual([]);
  for (const table of ["memory_files", "skills", "lead_triggers", "chat_said"]) {
    expect(await db.admin.unsafe(`select 1 from ${table} where team_id = $1 and project_id = $2`, [a, r.projectId])).toEqual([]);
  }
  expect(await db.admin`select 1 from skills where team_id = ${a} and project_id = 'elsewhere'`).toHaveLength(1);
  expect(erasedOf.find((e) => e.projectId === r.projectId)?.skillBundles).toEqual(["sha-own"]);
  expect(await db.admin`select 1 from project_erases where team_id = ${a}`).toEqual([]);
  expect((await events(a, "project.added")).filter((e) => e.project_id === r.projectId)).toEqual([]);
  // Said as it was asked, so every list drops it, and again once it is erased.
  expect((await events(a, "project.removed")).map((e) => [e.project_id, e.summary, e.data])).toEqual([
    [r.projectId, "A bot on m1 was removed", null],
    [r.projectId, "A bot on m1 was removed", null],
  ]);
  // Its other people still on the team are told who deleted it, loud.
  const [told] = await db.admin<{ data: { summary: string; attention: string; data: { title: string; people: string[] } } }[]>`
    select data from events where team_id = ${a} and type = 'project.erased' and data #>> '{data,projectId}' = ${r.projectId}`;
  expect(told?.data).toMatchObject({ summary: "desk deleted the bot docs", attention: "loud", data: { title: "docs", people: ["p_cyyyyyyy"] } });
  // Team b's own project at the same path stays.
  expect(await db.admin`select 1 from machines where team_id = ${b}`).toHaveLength(1);
});

test("a bot removed while its node's word on its lead is still being written is erased all the same: no deadlock", async () => {
  const project = await add(agent, { machineId: "m1", path: "/home/dev/src/docs" });
  const r = { machineId: "m1", projectId: project.projectId as string };
  const thread = `th-${r.projectId}`;
  await db.admin`insert into threads (team_id, machine_id, thread_id, project_id, last_progress_at, data) values (${a}, 'm1', ${thread}, ${r.projectId}, '', ${{ status: "running" }}::jsonb)`;
  // The node removes the bot and stops its lead, and says so (session_updated, project_removed) before the removal's
  // last transaction starts: the executor writes the lead's thread first, then the bot's removal and its event
  // (src/tasks/executor), and is still at it. Its deadlock_timeout is long, so a deadlock would end the removal, the one to
  // look soon.
  let told: Promise<unknown> | undefined;
  removing = () =>
    new Promise<void>((locked) => {
      told = db.admin.begin(async (tx) => {
        await tx`select set_config('fleetd.team', ${a}, true), set_config('deadlock_timeout', '1min', true)`;
        await tx`update threads set data = ${{ status: "idle" }}::jsonb where machine_id = 'm1' and thread_id = ${thread}`;
        locked();
        const waiting = async () => {
          await tx`select pg_stat_clear_snapshot()`;
          return (await tx`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and pid != pg_backend_pid()`).length > 0;
        };
        for (let i = 0; !(await waiting()); i++) {
          if (i === 500) throw new Error("the removal never waited on the lead's thread");
          await Bun.sleep(10);
        }
        await projectForget(tx as unknown as Tx, r);
        await append(tx as unknown as Tx, clock, { at: new Date(now).toISOString(), type: "project.removed", machineId: "m1", projectId: r.projectId, summary: "Bot \"docs\" on m1 was removed", data: { title: "docs" } });
      });
    });
  const removed = await person.call<{ ok: boolean; next: string } & Partial<Refused>>("project_remove", r);
  await deleted();
  removing = undefined;
  await told;
  expect(removed.refused).toBeUndefined();
  expect(removed.ok).toBe(true);
  expect(await db.admin`select 1 from threads where team_id = ${a} and thread_id = ${thread}`).toEqual([]);
  expect(await db.admin`select 1 from project_erases where team_id = ${a}`).toEqual([]);
  // Every removal (the Delete's, the node's, the erase's) says only which id went from which machine.
  const said = (await events(a, "project.removed")).filter((e) => e.project_id === r.projectId);
  expect(said.map((e) => [e.summary, e.data ?? "no data"])).toEqual([
    ["A bot on m1 was removed", "no data"],
    ["A bot on m1 was removed", "no data"],
    ["A bot on m1 was removed", "no data"],
  ]);
});

test("a bot whose node's word that it is gone lands while its erase runs is erased once: no pass waits on it to erase it again", async () => {
  const project = await add(agent, { machineId: "m1", path: "/home/dev/src/docs" });
  const r = { machineId: "m1", projectId: project.projectId as string };
  // The node takes the bot out and says so before the removal's reply comes back: the executor forgets its row and
  // tells project.removed, which sets off the projects pass on every instance.
  // Keep the node's reply in flight until both passes return. Otherwise, when a pass wins the erase,
  // the delete's own wait for that erase can occupy the second (last) connection to Postgres.
  const reply = Promise.withResolvers<void>();
  removing = async () => {
    await db.admin.begin(async (tx) => {
      await tx`select set_config('fleetd.team', ${a}, true)`;
      await projectForget(tx as unknown as Tx, r);
      await append(tx as unknown as Tx, clock, { at: new Date(now).toISOString(), type: "project.removed", machineId: "m1", projectId: r.projectId, summary: 'Bot "docs" on m1 was removed', data: { title: "docs" } });
    });
    void pass(one.service, seams, a);
    await reply.promise;
  };
  // The first erase stays open until the test lets it end, as a big workspace's can for a while.
  const held = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  erasing = async (projectId) => {
    if (projectId !== r.projectId) return;
    held.resolve();
    await ended.promise;
  };
  try {
    expect((await person.call<{ ok: boolean } & Partial<Refused>>("project_remove", r)).ok).toBe(true);
    const finished = deleted();
    await held.promise;
    // A pass on each instance meanwhile goes on at once: it leaves the bot to the erase that has it.
    const passes = Promise.all([pass(one.service, seams, a), pass(two.service, seams, a)]);
    expect(await Promise.race([passes.then(() => "done"), Bun.sleep(2_000).then(() => "waiting")])).toBe("done");
    // And nothing waits on the erase's locks: a pass that waited would erase the bot again after it. Only
    // the delete's own end may wait for its turn, should a pass have the erase (the next test).
    const waiting = await db.admin<{ n: number }[]>`
      select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event != 'advisory'`;
    expect(waiting[0]?.n).toBe(0);
    reply.resolve();
    ended.resolve();
    await finished;
    await erasedAll();
    await passes;
  } finally {
    reply.resolve();
    ended.resolve();
    erasing = undefined;
    removing = undefined;
  }
  expect(await db.admin`select 1 from events where team_id = ${a} and type = 'project.erased' and data #>> '{data,projectId}' = ${r.projectId}`).toHaveLength(1);
  expect(erasedOf.filter((e) => e.projectId === r.projectId)).toHaveLength(1);
  expect(await db.admin`select 1 from project_erases where team_id = ${a}`).toEqual([]);
  expect(await db.admin`select 1 from projects where team_id = ${a} and project_id = ${r.projectId}`).toEqual([]);
}, 15_000);

test("a bot whose erase a pass has under way when its delete ends, and which fails, is erased by its delete before it says the bot is gone", async () => {
  const project = await add(agent, { machineId: "m1", path: "/home/dev/src/docs" });
  const r = { machineId: "m1", projectId: project.projectId as string };
  // The first erase of the bot, a pass's, stays open until the test ends it, then fails: its transaction rolls back.
  const held = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<void>();
  let erases = 0;
  erasing = async (projectId) => {
    if (projectId !== r.projectId || ++erases > 1) return;
    held.resolve();
    await failed.promise;
    throw new Error("the connection to the database was lost");
  };
  // The node takes the bot out and its word that it is gone sets off a pass, which takes the erase before the
  // removal's end: the order a delete must wait for before saying it is done.
  removing = async () => {
    await db.admin.begin(async (tx) => {
      await tx`select set_config('fleetd.team', ${a}, true)`;
      await projectForget(tx as unknown as Tx, r);
    });
    void pass(one.service, seams, a);
    await held.promise;
  };
  try {
    expect((await person.call<{ ok: boolean } & Partial<Refused>>("project_remove", r)).ok).toBe(true);
    let ended = false;
    const finished = deleted().then(() => {
      ended = true;
    });
    await held.promise;
    // The delete waits for the erase under way, its turn the only lock it waits on.
    await until(async () => (await db.admin`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event = 'advisory'`).length > 0, "the delete waiting on the erase");
    expect(ended).toBe(false);
    const waiting = await db.admin<{ e: string }[]>`
      select wait_event as e from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
    expect(waiting.map((w) => w.e)).toEqual(["advisory"]);
    failed.resolve();
    // That erase failed, its mark still there: the delete erases the bot itself, and only then ends.
    await finished;
    expect(erasedOf.filter((e) => e.projectId === r.projectId)).toHaveLength(1);
    expect(await db.admin`select 1 from project_erases where team_id = ${a}`).toEqual([]);
  } finally {
    failed.resolve();
    erasing = undefined;
    removing = undefined;
  }
  expect(erases).toBe(2);
  const told = await db.admin`select 1 from events where team_id = ${a} and type = 'project.erased' and data #>> '{data,projectId}' = ${r.projectId}`;
  expect(told).toHaveLength(1);
  expect(await db.admin`select 1 from projects where team_id = ${a} and project_id = ${r.projectId}`).toEqual([]);
}, 15_000);

/** Waits until the bot's delete is finished: its mark gone. */
async function erasedAll(): Promise<void> {
  for (let i = 0; (await db.admin`select 1 from project_erases where team_id = ${a}`).length > 0; i++) {
    if (i === 500) throw new Error("the delete was never finished");
    await Bun.sleep(10);
  }
}

test("a bot delete whose node fails after the answer is tried again, and erased", async () => {
  const wait = { ...REMOVE_WAIT };
  Object.assign(REMOVE_WAIT, { againMs: 10 });
  try {
    const project = await add(agent, { machineId: "m1", path: "/home/dev/src/docs" });
    const r = { machineId: "m1", projectId: project.projectId as string };
    let tries = 0;
    removing = async () => {
      tries++;
      if (tries === 1) {
        await Bun.sleep(100);
        throw new NodeCommandError("m1", "lost", "the node lost its link mid-removal");
      }
    };
    const removed = await person.call<{ ok: boolean; next: string } & Partial<Refused>>("project_remove", r);
    expect(removed.next).toStartWith("Erased:");
    // The answer names what goes with it, its variables and MCP sign-ins too.
    for (const what of ["variables", "MCP sign-ins"]) expect(removed.next).toContain(what);
    await deleted();
    await erasedAll();
    removing = undefined;
    expect(tries).toBe(2);
    expect(sent.filter((line) => line === `m1 project_remove ${r.projectId}`)).toHaveLength(2);
    expect(erasedOf.filter((e) => e.projectId === r.projectId)).toHaveLength(1);
    expect((await repoList(agent, r)).refused?.code).toBe("not_found");
  } finally {
    Object.assign(REMOVE_WAIT, wait);
    removing = undefined;
  }
});

/** A person of team a in `role`, and a device of theirs with `grant` on every machine. */
async function personWith(name: string, role: string, grant: "operate" | "admin"): Promise<Client> {
  const secret = `fld_${randomBytes(16).toString("hex")}`;
  const hash = createHash("sha256").update(secret).digest("hex");
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, ${name}, ${name}, ${role}, ${name === "alice" ? 1 : 2})`;
  await db.admin`insert into agent_keys (team_id, key_id, hash, prefix, name, grants, created_ms, kind, person_id)
    values (${a}, ${`K-${name}`}, ${hash}, ${secret.slice(0, 8)}, ${name}, ${JSON.stringify([{ role: grant, machines: "*" }])}, 0, 'human', ${name})`;
  return await mcpClient([one.httpPort, two.httpPort], "a", secret);
}

test("a plain folder one person added is the team's: another person reads it, and it stays when its maker is removed", async () => {
  const alice = await personWith("alice", "owner", "admin");
  const bob = await personWith("bob", "admin", "admin");
  machineOf(a, "m1")?.folders.set("/home/dev/diary", { exists: true, isGit: false });
  const diary = await add(alice, { machineId: "m1", path: "/home/dev/diary" });
  const r = { machineId: "m1", projectId: diary.projectId as string };
  expect((await repoList(alice, r)).repos).toEqual([]);
  expect((await repoList(bob, r)).refused).toBeUndefined();
  expect((await repoList(agent, r)).refused).toBeUndefined();
  // Alice removed: the project stays as it was, not archived, and an admin can delete it.
  await db.admin`update people set removed_ms = 1 where team_id = ${a} and person_id = 'alice'`;
  expect(await db.admin`select 1 from project_settings where team_id = ${a} and project_id = ${r.projectId} and archived_ms is not null`).toHaveLength(0);
  expect((await repoList(bob, r)).refused).toBeUndefined();
  expect((await bob.call<{ ok: boolean }>("project_remove", r)).ok).toBe(true);
});

test("a project's archive, sites, approvals and sign-ins, from either instance, for everyone on the team and no other team", async () => {
  const yan = await personWith("yan", "admin", "admin");
  machineOf(a, "m1")?.folders.set("/home/dev/src/errands", { exists: true, isGit: true, remote: "https://github.com/acme/errands", defaultBranch: "main" });
  // As an older app sends it, for one release: `onlyMe: false` is dropped as the call is decoded.
  const made = await add(yan, { machineId: "m1", path: "/home/dev/src/errands", onlyMe: false });
  expect(made.refused).toBeUndefined();
  const r = { machineId: "m1", projectId: made.projectId as string };
  // Another person of the team reaches it; another team doesn't.
  const zoe = await personWith("zoe", "member", "operate");
  expect((await zoe.call<{ sites: unknown[] } & Partial<Refused>>("project_sites", r)).refused).toBeUndefined();
  expect((await other.call<Refused>("project_sites", r)).refused.code).toBe("not_found");
  // Sites: one allowed earlier, revoked by its URL.
  await db.admin`insert into project_sites (team_id, machine_id, project_id, site, allowed_ms, allowed_by) values (${a}, 'm1', ${r.projectId}, 'shop.example', 0, 'desk')`;
  expect((await yan.call<{ sites: { site: string }[] }>("project_sites", r)).sites.map((x) => x.site)).toEqual(["shop.example"]);
  expect((await yan.call<{ sites: unknown[] }>("project_site_revoke", { ...r, site: "https://shop.example/cart" })).sites).toEqual([]);
  // Approvals: a new project starts in yolo; only a person changes it.
  expect((await yan.call<{ approvals: { mode: string }; total: number }>("project_approvals", r)).approvals.mode).toBe("yolo");
  expect((await agent.call<Refused>("project_approvals_set", { ...r, mode: "ask" })).refused.code).toBe("forbidden");
  expect((await yan.call<{ approvals: { mode: string } }>("project_approvals_set", { ...r, mode: "ask" })).approvals.mode).toBe("ask");
  // Archived and back.
  type Kept = { project: { archivedAt?: string; archivedBy?: { personId: string; name: string } }; next: string };
  const archived = await yan.call<Kept>("project_archive", { ...r, archived: true });
  expect([archived.project.archivedAt !== undefined, archived.next]).toEqual([true, "Its chat, memory and folder stay; project_archive with archived false brings it back."]);
  // Everybody sees who put it away, under the name they have now; brought back, nobody is named.
  const by = archived.project.archivedBy;
  expect(by?.name).toBe("yan");
  await db.admin`update people set name = 'Yana' where team_id = ${a} and person_id = ${by?.personId ?? ""}`;
  expect((await zoe.call<Kept>("project_archive", { ...r, archived: true })).project.archivedBy).toEqual({ personId: by?.personId as string, name: "Yana" });
  const back = (await zoe.call<Kept>("project_archive", { ...r, archived: false })).project;
  expect([back.archivedAt, back.archivedBy]).toEqual([undefined, undefined]);
  // Sign-ins forgotten in the workspace alone, its node not asked; its files listed there.
  const before = sent.length;
  expect(await yan.call<{ ok: boolean; next: string }>("project_signins_forget", r)).toEqual({ ok: true, next: "Its next browser session, on any computer, starts signed out of every site." });
  expect(sent.slice(before).filter((x) => x.includes("signins_forget"))).toEqual([]);
  expect(await db.admin`select epoch::integer as epoch, sealed from browser_signins where team_id = ${a} and project_id = ${r.projectId}`).toEqual([{ epoch: 1, sealed: null }]);
  expect((await yan.call<{ paths: string[] }>("project_files", { ...r, query: "test" })).paths).toEqual(["src/app.test.ts"]);
});

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

async function proposalItem(projectRef: { machineId: string; projectId: string }, id: string) {
  const { messages } = await person.call<ChatHistoryOutput>("chat_history", { projectRef });
  const items = messages.filter((m) => m.item?.requestId === id);
  expect(items).toHaveLength(1);
  const item = items[0]!.item!;
  if (item.kind !== "command_approval") throw new Error("no proposal card");
  return item;
}

async function proposeBot(title: string, url?: string, machineId = "m1") {
  const projectRef = { machineId, projectId: (await add(agent, { machineId, path: "/home/dev/src/shop" })).projectId! };
  const lead = { projectRef, by: `lead:${machineId}/${projectRef.projectId}`, agent: { kind: "lead" as const }, threadId: "hosted-lead" };
  if (url) github = (path) => path === `repos/${url}` ? { ok: true, value: { default_branch: "main" } } : undefined;
  const call = { op: "project_propose", title, url, projectId: projectRef.projectId };
  const result = await leadCalls(seams).project_propose(one.service, a, lead, call as never);
  const requestId = result.requestId as string;
  const item = () => proposalItem(projectRef, requestId);
  const { projectId } = JSON.parse((await item()).permission!.preview!.input) as { projectId: string };
  const approve = (client = person) => client.call<Refused>("approval_answer", { requestId, decision: "approve" });
  return { requestId, projectId, item, approve, lead };
}

test("a proposal reserves its own id, ignores the lead's id, and only a person who can operate here can approve", async () => {
  const { requestId, projectId, item, approve, lead } = await proposeBot("Garden");
  expect(projectId).toMatch(UUID);
  expect(projectId).not.toBe(lead.projectRef.projectId);
  expect((await approve(other)).refused.code).toBe("not_found");
  const viewer = await mcpClient([two.httpPort], "a", await key(db, a, "viewer", { role: "read", human: true }));
  expect((await approve(viewer)).refused.code).toBe("forbidden");
  expect((await item()).state).toBe("open");
  await approve();
  await jobsUntil(db, two, ["projects.proposal"]);
  expect(await item()).toMatchObject({ state: "ran", finishedAt: new Date(NOW).toISOString() });
  expect((await approve()).refused.code).toBe("invalid");
  const listed = await person.call<RequestsListOutput>("requests_list", { projectRef: lead.projectRef });
  expect(listed.requests.find((r) => r.requestId === requestId)?.state).toBe("ran");
  const bot = { machineId: "m1", projectId };
  expect(await shown(bot)).toBe(true);
  expect((await repoList(other, bot)).refused?.code).toBe("not_found");
});

test("declined, withdrawn and expired cards keep who closed them and leave no reservation", async () => {
  for (const by of ["human:desk", "lead", "hub"]) {
    const { requestId, projectId, item, approve, lead } = await proposeBot("Unused");
    if (by === "human:desk") await person.call("approval_answer", { requestId, decision: "deny" });
    if (by === "lead") await LEAD_CALLS.request_withdraw!(two.service, a, lead, { requestId });
    if (by === "hub") await two.service.db.transaction(a, (tx) => closeOpen(tx, clock, two.service, lead.projectRef, undefined, "expired: the run ended"));
    expect(await item()).toMatchObject({ state: "denied", by: by === "lead" ? lead.by : by });
    expect((await approve()).refused.code).toBe("invalid");
    expect(await db.admin`select 1 from project_proposals where team_id = ${a} and request_id = ${requestId}`).toHaveLength(0);
    expect(await shown({ machineId: "m1", projectId })).toBe(false);
  }
});

test("approval respects the machine in Details even if another becomes the first choice", async () => {
  const first = machineOf(a, "m1")!;
  const spare = machineOf(a, "m2")!;
  first.link = undefined;
  spare.link = linked;
  try {
    const { projectId, item, approve } = await proposeBot("Lily", undefined, "m2");
    expect(JSON.parse((await item()).permission!.preview!.input).machineId).toBe("m2");
    first.link = linked;
    await approve();
    await jobsUntil(db, two, ["projects.proposal"]);
    expect(await shown({ machineId: "m2", projectId })).toBe(true);
  } finally {
    first.link = linked;
    spare.link = undefined;
  }
});

test("approval records the real destination after a move", async () => {
  const first = machineOf(a, "m1")!;
  const spare = machineOf(a, "m2")!;
  for (const repo of [undefined, "acme/patio"]) {
    const { projectId, item, approve } = await proposeBot("Patio", repo);
    expect(JSON.parse((await item()).permission!.preview!.input).machineId).toBe("m1");
    first.link = undefined;
    spare.link = linked;
    try {
      await approve();
      await jobsUntil(db, two, ["projects.proposal"]);
      if (repo) {
        expect(JSON.parse((await item()).permission!.preview!.input)).toMatchObject({ machineId: "m2", path: "/spare/src/patio" });
        const clone = await until(() => cloning, "clone on the spare");
        cloning = undefined;
        clone.resolve(ok({ kind: "repo_facts", exists: true, isGit: true, remote: `https://github.com/${repo}`, defaultBranch: "main" }));
        await until(() => !waiting(two.service).has(`${a} ${projectId}`), "clone ended");
      }
      const path = repo ? "/spare/src/patio" : "/spare/projects/patio";
      const added = (await events(a, "project.added")).find((event) => event.project_id === projectId);
      expect(added).toMatchObject({ machine_id: "m2", data: { path } });
      const reloaded = await item();
      expect(reloaded.state).toBe("ran");
      expect(JSON.parse(reloaded.permission!.preview!.input)).toMatchObject({ projectId, machineId: "m2", path });
    } finally {
      first.link = linked;
      spare.link = undefined;
    }
  }
});

test("approval fails with the reason if no computer can take the bot", async () => {
  const { projectId, item, approve } = await proposeBot("Offline");
  const first = machineOf(a, "m1")!;
  first.link = undefined;
  try {
    await approve();
    await jobsUntil(db, two, ["projects.proposal"]);
    expect(await item()).toMatchObject({ state: "failed", note: "No computer is online." });
    expect((await events(a, "project.added")).some((event) => event.project_id === projectId)).toBe(false);
  } finally {
    first.link = linked;
  }
});

test("a proposal stored before ids were reserved still makes a bot", async () => {
  const { requestId, approve } = await proposeBot("Old card");
  await db.admin`update requests set data = jsonb_set(data, '{permission,preview,input}',
    to_jsonb(((data #>> '{permission,preview,input}')::jsonb - 'projectId')::text))
    where team_id = ${a} and data ->> 'requestId' = ${requestId}`;
  await approve();
  await jobsUntil(db, two, ["projects.proposal"]);
  const legacy = (await person.call<RequestsListOutput>("requests_list", {})).requests.find((r) => r.requestId === requestId)!;
  expect(legacy.state).toBe("ran");
  expect(JSON.parse(legacy.permission!.preview!.input).projectId).toBeUndefined();
  expect((await events(a, "project.added")).find((e) => e.data.title === "Old card")?.project_id).toMatch(UUID);
});

test("a new instance finishes a claimed proposal after the machine has already registered the bot", async () => {
  const title = "Handover";
  const { projectId, requestId, lead, item, approve } = await proposeBot(title);
  await approve();
  const proposal = JSON.stringify(["m1", lead.projectRef.projectId, title, null]);
  await one.service.db.transaction(a, async (tx) => {
    await tx`insert into project_proposals (request_id, project_id, proposal, made_ms) values (${requestId}, ${projectId}, ${proposal}, ${NOW})`;
    await acquireLease(tx, `register-bot:${projectId}`, "one", 120);
    await projectNamed(tx, { machineId: "m1", projectId }, title, "/home/dev/projects/handover", new Date(NOW).toISOString());
  });
  await jobsUntil(db, two, ["projects.proposal"]);
  expect((await item()).state).toBe("ran");
  expect(sent).not.toContain(`m1 project_upsert ${projectId}`);
  expect(await db.admin`select 1 from project_settings where team_id = ${a} and project_id = ${projectId}`).toHaveLength(1);
  expect(await db.admin`select fleetd_created from repos where team_id = ${a} and project_id = ${projectId}`).toEqual([{ fleetd_created: true }]);
  expect((await events(a, "project.added")).filter((e) => e.project_id === projectId)).toHaveLength(1);
});

test("a proposal cannot overwrite a bot that took its id", async () => {
  const { projectId, approve, item } = await proposeBot("Collision");
  await one.service.db.transaction(a, (tx) => projectNamed(tx, { machineId: "m1", projectId }, "Already here", "/other", new Date(NOW).toISOString()));
  await approve();
  await jobsUntil(db, [one, two], ["projects.proposal", "chat.prompt_answer"]);
  expect(await item()).toMatchObject({ state: "failed", note: expect.stringContaining("already") });
  expect(sent).not.toContain(`m1 project_upsert ${projectId}`);
});

for (const outcome of ["made", "failed", "interrupted", "registered"]) {
  test(outcome === "registered" ? "registered clone recovery includes repo and addition event" : `a proposed repo clone stays approved until it ends, even across instances (${outcome})`, async () => {
    const repo = `acme/garden-${outcome}`;
    const { projectId, requestId, approve, item } = await proposeBot("Greenhouse", repo);
    await approve();
    await jobsUntil(db, two, ["projects.proposal"]);
    const clone = await until(() => cloning, "clone started");
    cloning = undefined;
    expect((await item()).state).toBe("approved");
    expect((await events(a, "project.clone_progress")).at(-1)?.data).toMatchObject({ addId: projectId, repo });
    // A replay of the approval job must leave the clone running exactly once.
    await one.service.db.transaction(a, (tx) => addJob(tx, "projects.proposal", { requestId }));
    await jobsUntil(db, one, ["projects.proposal"]);
    expect(sent.filter((op) => op === "m1 repo_clone")).toHaveLength(1);
    const made = outcome === "made" || outcome === "registered";
    if (outcome === "registered") {
      registering = Promise.withResolvers<void>();
      clone.resolve(ok({ kind: "repo_facts", exists: true, isGit: true, remote: `https://github.com/${repo}`, defaultBranch: "main" }));
      await until(() => shown({ machineId: "m1", projectId }), "the node reported the bot");
    }
    if (outcome === "interrupted" || outcome === "registered") {
      await db.admin`delete from leases where team_id = ${a} and name = ${"clone:" + projectId}`;
      await db.admin`update jobs set due_at = now() where team_id = ${a} and kind = 'projects.clones' and data ->> 'addId' = ${projectId}`;
      await one.jobs();
      if (!made) expect(await item()).toMatchObject({ state: "failed", note: expect.stringContaining("restarted") });
      else expect((await item()).state).toBe("ran");
    }
    if (registering) {
      registering.resolve();
      registering = undefined;
    } else {
      clone.resolve(outcome === "failed" ? { err: { code: "git", message: "no space left" } }
        : ok({ kind: "repo_facts", exists: true, isGit: true, remote: `https://github.com/${repo}`, defaultBranch: "main" }));
    }
    await until(() => !waiting(two.service).has(`${a} ${projectId}`), "clone ended");
    expect(await item()).toMatchObject({ state: made ? "ran" : "failed", finishedAt: new Date(NOW).toISOString() });
    if (outcome === "failed") expect((await item()).note).toBe("The computer is out of disk space.");
    expect(await shown({ machineId: "m1", projectId })).toBe(made);
    if (outcome === "registered") {
      const additions = (await events(a, "project.added")).filter((e) => e.project_id === projectId);
      const { repos } = await repoList(person, { machineId: "m1", projectId });
      expect([additions.length, repos.length]).toEqual([1, 1]);
      expect(additions[0]?.data).toMatchObject({ addId: projectId, created: true, inspect: { repo } });
      expect(repos[0]).toMatchObject({ path: "/home/dev/src/garden-registered", repoKey: "github.com/acme/garden-registered", base: "main" });
      expect(await db.admin`select fleetd_created from repos where team_id = ${a} and project_id = ${projectId}`).toEqual([{ fleetd_created: false }]);
      expect((await events(a, "project.add_failed")).some((e) => e.data.addId === projectId)).toBe(false);
      return;
    }
    const ended = (await events(a, outcome === "made" ? "project.added" : "project.add_failed")).at(-1);
    expect(ended?.data.addId).toBe(projectId);
  });
}

test("a hosted lead without a runner prompt gets a proposal card, not a refusal or a bot", async () => {
  const projectRef = { machineId: "m1", projectId: (await add(agent, { machineId: "m1", path: "/home/dev/src/shop" })).projectId as string };
  const lead = { projectRef, by: `lead:m1/${projectRef.projectId}`, agent: { kind: "lead" as const }, threadId: "hosted-lead" };
  const propose = (url?: string) => leadCalls(seams).project_propose(one.service, a, lead, { op: "project_propose", title: "Bench", url } as never);
  github = (path) => path === "repos/acme/bench" ? { ok: true, value: { default_branch: "main" } } : undefined;
  const repo = await propose("acme/bench");
  expect(repo.pending).toBe(true);
  expect(typeof repo.requestId).toBe("string");
  const [card] = await db.admin`select data from requests where team_id = ${a} and data ->> 'requestId' = ${repo.requestId}`;
  expect(card?.data).toMatchObject({ state: "open", permission: { threadId: lead.threadId, toolName: PROJECT_PROPOSE_TOOL } });
  expect(JSON.parse(card?.data.permission.preview.input)).toMatchObject({ title: "Bench", repo: "acme/bench" });
  await person.call("approval_answer", { requestId: repo.requestId, decision: "deny" });
  await two.jobs();
  expect(sent).not.toContain("m1 repo_clone");

  const empty = await propose();
  const made = () => db.admin`select 1 from projects where team_id = ${a} and data ->> 'workspaceRoot' = '/home/dev/projects/bench'`;
  expect(await made()).toHaveLength(0);
  expect((await agent.call<Refused>("approval_answer", { requestId: empty.requestId, decision: "approve" })).refused.code).toBe("forbidden");
  await person.call("approval_answer", { requestId: empty.requestId, decision: "approve" });
  await two.jobs();
  expect(await made()).toHaveLength(1);
  expect(await db.admin`select r.fleetd_created from repos r join projects p using (team_id, machine_id, project_id)
    where r.team_id = ${a} and p.data ->> 'workspaceRoot' = '/home/dev/projects/bench'`).toEqual([{ fleetd_created: true }]);
  expect(await db.admin`select 1 from lead_triggers where team_id = ${a} and project_id = ${projectRef.projectId} and trigger ->> 'text' like '%Bench is a bot now%'`).toHaveLength(1);
  expect(await db.admin`select 1 from project_proposals where team_id = ${a} and request_id = ${empty.requestId} and result is not null`).toHaveLength(0);
});

test("a proposal's card, approved by a person on both instances at once, makes its project once; denied or unanswered, nothing", async () => {
  const r = { machineId: "m1", projectId: (await add(agent, { machineId: "m1", path: "/home/dev/src/shop" })).projectId as string };
  const lead = { projectRef: r, by: `lead:m1/${r.projectId}`, agent: { kind: "lead" as const } };
  const ask = async (title: string) => {
    const card = await proposal(one.service, a, seams, r, { title });
    if (!("ask" in card)) throw new Error(`no card: ${JSON.stringify(card)}`);
    const opened = await one.service.db.transaction(a, (tx) =>
      openRequest(tx, clock, ports(one.service), {
        kind: "approval",
        projectRef: r,
        text: card.ask.title,
        permission: { requestId: `perm-${title}`, threadId: "lead-thread", toolName: PROJECT_PROPOSE_TOOL, summary: card.ask.title, preview: card.ask },
      } as never),
    );
    return opened.requestId;
  };
  const madeAt = (path: string) => db.admin`select 1 from projects where team_id = ${a} and data ->> 'workspaceRoot' = ${path}`;
  const orchard = await ask("Orchard");
  const open = await proposalItem(r, orchard);
  const reserved = JSON.parse(open.permission!.preview!.input).projectId;
  expect(reserved).toMatch(UUID);
  expect(open.state).toBe("open");
  // Unanswered: nothing.
  expect(await madeAt("/home/dev/projects/orchard")).toHaveLength(0);
  const answers = await Promise.all([
    person.call<{ request?: { state: string } } & Partial<Refused>>("approval_answer", { requestId: orchard, decision: "approve" }),
    person.call<{ request?: { state: string } } & Partial<Refused>>("approval_answer", { requestId: orchard, decision: "approve" }),
  ]);
  expect(answers.filter((x) => x.request?.state === "approved")).toHaveLength(1);
  await Promise.all([one.jobs(), two.jobs()]);
  expect(await madeAt("/home/dev/projects/orchard")).toHaveLength(1);
  const result = await leadCalls(seams).project_propose(two.service, a, lead, { op: "project_propose", title: "Orchard" } as never);
  expect([result.created, result.path, result.projectId]).toEqual([true, "/home/dev/projects/orchard", reserved]);
  expect(await proposalItem(r, orchard)).toMatchObject({ state: "ran", finishedAt: new Date(NOW).toISOString() });
  expect(sent.filter((x) => x === `m1 project_upsert ${reserved}`)).toHaveLength(1);
  const made = await two.service.db.transaction(a, (tx) => projectGet(tx, { machineId: "m1", projectId: reserved }));
  expect({ shape: made?.avatarShape ?? "pebble", color: made?.avatarColor ?? "grey" }).toEqual(botLookOf(reserved));
  // The lead has consumed the proposal result. The bot keeps its origin independently.
  expect(await db.admin`select fleetd_created from repos where team_id = ${a} and project_id = ${result.projectId as string}`).toEqual([{ fleetd_created: true }]);
  const answered = await db.admin<{ data: { requestId: string } }[]>`select data from jobs where team_id = ${a} and kind = 'chat.prompt_answer'`;
  expect(answered.map((j) => j.data.requestId)).toContain(orchard);
  // Denied: no project, and the lead's call makes none.
  const meadow = await ask("Meadow");
  await person.call("approval_answer", { requestId: meadow, decision: "deny" });
  await Promise.all([one.jobs(), two.jobs()]);
  expect(await madeAt("/home/dev/projects/meadow")).toHaveLength(0);
  await expect(leadCalls(seams).project_propose(one.service, a, lead, { op: "project_propose", title: "Meadow" } as never)).rejects.toThrow("Only a lead's own session");
});

test("two taps of one Undo at once on the same instance undo it once", async () => {
  machineOf(a, "m1")?.folders.set("/home/dev/src/tools", { exists: true, isGit: true, remote: "https://github.com/acme/tools", defaultBranch: "main" });
  machineOf(a, "m1")?.folders.set("/home/dev/src/lib", { exists: true, isGit: true, remote: "https://github.com/acme/lib", defaultBranch: "main" });
  const r = { machineId: "m1", projectId: (await add(agent, { machineId: "m1", path: "/home/dev/src/tools" })).projectId as string };
  const lead = { projectRef: r, by: `lead:m1/${r.projectId}`, agent: { kind: "lead" as const } };
  await leadCalls(seams).repo_add(one.service, a, lead, { op: "repo_add", path: "/home/dev/src/lib" } as never);
  const [line] = await db.admin<{ id: string }[]>`select data ->> 'messageId' as id from chat_activity where team_id = ${a} and project_id = ${r.projectId} and data #>> '{setupChanged,kind}' = 'repo_added'`;
  const desk = { keyId: "K-desk", name: "desk", kind: "human", prefix: "fld_desk", grants: [{ role: "admin", machines: "*" }], createdAt: new Date(0).toISOString() } as never;
  const c = { service: one.service, team: a, seams, clock };
  const taps = await Promise.all([setupUndo(c, desk, { projectRef: r, messageId: line?.id as string }), setupUndo(c, desk, { projectRef: r, messageId: line?.id as string })]);
  const done = taps.filter((t) => t.next !== "Already being undone." && t.next !== "Already undone.");
  expect(done).toHaveLength(1);
  expect((await repoList(agent, r)).repos.map((x) => x.name)).not.toContain("lib");
});

test("a second Undo tap that read the line before the first finished gets Already undone and never restores twice", async () => {
  machineOf(a, "m1")?.folders.set("/home/dev/src/tools2", { exists: true, isGit: true, remote: "https://github.com/acme/tools2", defaultBranch: "main" });
  machineOf(a, "m1")?.folders.set("/home/dev/src/lib2", { exists: true, isGit: true, remote: "https://github.com/acme/lib2", defaultBranch: "main" });
  const r = { machineId: "m1", projectId: (await add(agent, { machineId: "m1", path: "/home/dev/src/tools2" })).projectId as string };
  const lead = { projectRef: r, by: `lead:m1/${r.projectId}`, agent: { kind: "lead" as const } };
  await leadCalls(seams).repo_add(one.service, a, lead, { op: "repo_add", path: "/home/dev/src/lib2" } as never);
  const [line] = await db.admin<{ id: string }[]>`select data ->> 'messageId' as id from chat_activity where team_id = ${a} and project_id = ${r.projectId} and data #>> '{setupChanged,kind}' = 'repo_added'`;
  const messageId = line?.id as string;
  const desk = { keyId: "K-desk", name: "desk", kind: "human", prefix: "fld_desk", grants: [{ role: "admin", machines: "*" }], createdAt: new Date(0).toISOString() } as never;
  const c = { service: one.service, team: a, seams, clock };
  const readFirst = Promise.withResolvers<void>();
  const firstFinished = Promise.withResolvers<void>();
  let paused = false;
  // Pause the second tap right after its initial read of the chat line so the first tap commits undone=true,
  // deletes project_setup_changes, and releases its lease before the second tap continues its transaction.
  const delayedDb = Object.assign(Object.create(Object.getPrototypeOf(one.service.db)), one.service.db, {
    transaction: <T>(team: string, work: (tx: never) => Promise<T>) =>
      one.service.db.transaction(team, (tx) => {
        const wrapped = new Proxy(tx as unknown as (...args: unknown[]) => unknown, {
          apply(target, thisArg, args) {
            const result = Reflect.apply(target, thisArg, args);
            const sql = Array.isArray(args[0]) ? args[0].join("") : "";
            if (!paused && sql.includes("chat_activity")) {
              paused = true;
              return Promise.resolve(result).then(async (value) => {
                readFirst.resolve();
                await firstFinished.promise;
                return value;
              });
            }
            return result;
          },
        });
        return work(wrapped as never);
      }),
  });
  const secondTap = setupUndo({ ...c, service: { ...one.service, db: delayedDb } }, desk, { projectRef: r, messageId });
  await readFirst.promise;
  const sentBefore = sent.length;
  let firstTap: { ok: true; next?: string };
  try {
    firstTap = await setupUndo(c, desk, { projectRef: r, messageId });
  } finally {
    firstFinished.resolve();
  }
  expect(firstTap.ok).toBe(true);
  expect(firstTap.next).not.toBe("Already undone.");
  expect(await secondTap).toEqual({ ok: true, next: "Already undone." });
  // Nothing was restored a second time, and no undo lease was left behind.
  expect(sent.slice(sentBefore).filter((s) => s.includes("project_remove"))).toHaveLength(1);
  expect(await db.admin`select 1 from leases where team_id = ${a} and name = ${`undo:${messageId}`}`).toEqual([]);
  expect((await repoList(agent, r)).repos.map((x) => x.name)).not.toContain("lib2");
});

test("a no-repo bot's lead creates a repo on GitHub with the team's connection, and it is cloned in as the bot's repo", async () => {
  machineOf(a, "m1")?.folders.set("/home/dev/projects/mail", { exists: true, isGit: false });
  const r = { machineId: "m1", projectId: (await add(agent, { machineId: "m1", path: "/home/dev/projects/mail" })).projectId as string };
  const lead = { projectRef: r, by: `lead:m1/${r.projectId}`, agent: { kind: "lead" as const } };
  const asked: unknown[] = [];
  const creating: Seams = {
    ...seams,
    github: {
      ...seams.github,
      create: async (_service, team, input) => {
        asked.push({ team, ...input });
        if (input.name === "taken") throw new ToolError("invalid", "acme/taken already exists on GitHub.", "Ask the person for another name");
        return { full: `acme/${input.name}`, url: `https://github.com/acme/${input.name}`, private: input.private };
      },
    },
  };
  github = (path) => (path === "repos/acme/mail" ? { ok: true, value: { default_branch: "main", private: false } } : undefined);
  const calls = leadCalls(creating);
  // Only the lead, with a name and the person's public or private.
  await expect(calls.repo_create(one.service, a, { ...lead, agent: { kind: "task", taskId: "T1" } }, { op: "repo_create", name: "mail", private: false } as never)).rejects.toThrow("is a bot's lead's call");
  await expect(calls.repo_create(one.service, a, lead, { op: "repo_create", name: "mail" } as never)).rejects.toThrow("Give private");
  await expect(calls.repo_create(one.service, a, lead, { op: "repo_create", name: "taken", private: true } as never)).rejects.toThrow("acme/taken already exists on GitHub.");
  const out = await calls.repo_create(one.service, a, lead, { op: "repo_create", name: "mail", private: false, description: "An email client" } as never);
  expect(asked).toEqual([
    { team: a, name: "taken", private: true },
    { team: a, name: "mail", private: false, description: "An email client" },
  ]);
  expect([out.created, out.url, out.private, out.cloning, out.path]).toEqual(["acme/mail", "https://github.com/acme/mail", false, true, "/home/dev/src/mail"]);
  expect(out.next).toStartWith("Created acme/mail on GitHub, public, with a README as its first commit. Cloning acme/mail into /home/dev/src/mail on m1.");
  while (!cloning) await Bun.sleep(5);
  cloning?.resolve({ ok: { kind: "repo_facts", exists: true, isGit: true, remote: "https://github.com/acme/mail", defaultBranch: "main" } });
  cloning = undefined;
  const notice = await until(async () => (await db.admin<{ text: string }[]>`
    select trigger ->> 'text' as text from lead_triggers where team_id = ${a} and project_id = ${r.projectId}
    and trigger ->> 'text' like 'repo_add: mail is cloned%'`)[0], "the lead heard the clone finished");
  expect(notice.text).toContain("If a fresh computer needs steps before work can start in it, set them with project_setup.");
  expect((await repoList(agent, r)).repos.map((x) => x.name)).toContain("mail");
  // No GitHub: the lead is told plainly, never to ask for a token.
  await expect(leadCalls(seams).repo_create(one.service, a, lead, { op: "repo_create", name: "x", private: true } as never)).rejects.toThrow("GitHub isn't set up on this service.");
  github = () => undefined;
});

// ---- Two bots on one repo: a bot's folder is never shared with another bot.

type RepoAdded = ProjectRepoAddOutput & { refused?: Refused["refused"] & { reason?: string } };
const repoAdd = (r: { machineId: string; projectId: string }, input: Record<string, unknown>) => person.call<RepoAdded>("project_repo_add", { ...r, ...input });
/** The clone the add started ends, and the bot holds its repo `name`. */
async function cloned(r: { machineId: string; projectId: string }, url: string, name: string) {
  while (!cloning) await Bun.sleep(5);
  cloning.resolve({ ok: { kind: "repo_facts", exists: true, isGit: true, remote: url, defaultBranch: "main" } });
  cloning = undefined;
  for (let i = 0; ; i++) {
    const repo = (await repoList(person, r)).repos.find((x) => x.name === name);
    if (repo) return repo;
    if (i > 200) throw new Error("the clone never ended");
    await Bun.sleep(10);
  }
}
/** A bot made to clone repos into, as the app makes one: no git init. */
const bot = async (m: string, title: string) => ({ machineId: m, projectId: (await add(person, { machineId: m, create: true, title, gitInit: false })).projectId as string });
const archivedAt = async (r: { machineId: string; projectId: string }) => (await one.service.db.transaction(a, (tx) => projectGet(tx, r)))?.archivedAt;

test("a repo another bot holds is cloned again beside it for a second bot, by itself and even with useExisting; the first bot keeps its folder", async () => {
  await machine(a, "m3", [
    ["/home/dev/src/shop", { exists: true, isGit: true, remote: "git@github.com:acme/shop.git", defaultBranch: "main" }],
    ["/home/dev/src/shop-2", { exists: true, isGit: false }],
  ]);
  const web = await bot("m3", "Web");
  const held = await repoAdd(web, { path: "/home/dev/src/shop" });
  expect(held.refused).toBeUndefined();
  const shop = held.repo?.checkout as { machineId: string; projectId: string };

  // The app's form sends the url alone: no question, no hub words, a copy past the taken shop-2.
  const app = await bot("m3", "App");
  const first = await repoAdd(app, { url: "acme/shop" });
  expect([first.refused, first.path, first.separateFrom]).toEqual([undefined, "/home/dev/src/shop-3", "/home/dev/src/shop"]);
  expect(first.next).toStartWith("/home/dev/src/shop is the bot Web's, so this is a separate copy. Cloning into /home/dev/src/shop-3 on m3.");
  const copy = await cloned(app, "https://github.com/acme/shop", "shop");
  expect(copy.checkout.projectId).not.toBe(shop.projectId);
  expect(copy.repoKey).toBe("github.com/acme/shop");

  // A lead's repo_add (and an older app's "Use the checkout there") sends useExisting: still a copy, never Web's folder.
  const api = await bot("m3", "Api");
  const second = await repoAdd(api, { url: "acme/shop", useExisting: true });
  expect([second.refused, second.path, second.archived]).toEqual([undefined, "/home/dev/src/shop-4", undefined]);
  expect((await cloned(api, "https://github.com/acme/shop", "shop")).checkout.projectId).not.toBe(shop.projectId);

  // Typed as a path, Web's folder is never taken either: a copy of its repo goes beside it.
  const cli = await bot("m3", "Cli");
  const byPath = await repoAdd(cli, { path: "/home/dev/src/shop" });
  expect([byPath.refused, byPath.path, byPath.separateFrom]).toEqual([undefined, "/home/dev/src/shop-5", "/home/dev/src/shop"]);
  await cloned(cli, "https://github.com/acme/shop", "shop");

  // Web is left as it was: its folder is held by it alone, never archived.
  const holders = await one.service.db.transaction(a, (tx) => repos.holders(tx, shop));
  expect(holders.map((h) => h.project.projectId)).toEqual([web.projectId]);
  expect(await archivedAt(web)).toBeUndefined();

  // The bot's own repo again is refused before anything is cloned, in words with no tool names.
  const again = await repoAdd(app, { url: "https://github.com/acme/shop", copy: true });
  expect([again.refused?.message, again.refused?.fix]).toEqual(["The bot already has acme/shop: its repo shop.", undefined]);
  expect(cloning).toBeUndefined();
});

test("a bot's own folder is never archived by another bot's add, by url or by path: its repo is cloned beside it", async () => {
  await machine(a, "m4", [
    ["/home/dev/src/kit", { exists: true, isGit: true, remote: "https://github.com/acme/kit", defaultBranch: "main" }],
    ["/home/dev/src/pad", { exists: true, isGit: true, defaultBranch: "main" }],
  ]);
  const kit = { machineId: "m4", projectId: (await add(person, { machineId: "m4", path: "/home/dev/src/kit", title: "Kit" })).projectId as string };
  // From the form (the url alone), from a lead (useExisting) and by path: each a copy of its own.
  for (const [title, input, at] of [
    ["App", { url: "acme/kit" }, "kit-2"],
    ["Api", { url: "acme/kit", useExisting: true }, "kit-3"],
    ["Cli", { path: "/home/dev/src/kit" }, "kit-4"],
  ] as const) {
    const r = await bot("m4", title);
    const out = await repoAdd(r, input);
    expect([out.refused, out.path, out.archived]).toEqual([undefined, `/home/dev/src/${at}`, undefined]);
    expect(out.next).toStartWith("/home/dev/src/kit is the bot Kit's, so this is a separate copy.");
    await cloned(r, "https://github.com/acme/kit", "kit");
  }
  expect(await archivedAt(kit)).toBeUndefined();
  expect(await one.service.db.transaction(a, (tx) => repos.holders(tx, kit))).toEqual([]);

  // A dest that is a bot's folder is refused by its name; copy puts the clone next to it.
  const site = await bot("m4", "Site");
  const named = await repoAdd(site, { url: "acme/kit", dest: "/home/dev/src/kit" });
  expect([named.refused?.message, named.refused?.fix]).toEqual(["/home/dev/src/kit on m4 is the bot Kit's folder", "Pick another folder, or leave it out for a separate copy beside it"]);
  expect(cloning).toBeUndefined();
  const beside = await repoAdd(site, { url: "acme/kit", dest: "/home/dev/src/kit", copy: true });
  expect([beside.refused, beside.path]).toEqual([undefined, "/home/dev/src/kit-5"]);
  await cloned(site, "https://github.com/acme/kit", "kit");

  // A bot's folder whose repo isn't on GitHub can't be copied: refused in plain words, the bot left as it is.
  const pad = { machineId: "m4", projectId: (await add(person, { machineId: "m4", path: "/home/dev/src/pad", title: "Pad" })).projectId as string };
  const local = await repoAdd(site, { path: "/home/dev/src/pad" });
  expect(local.refused?.message).toBe("/home/dev/src/pad is the bot Pad's folder, and its repo isn't on GitHub to copy.");
  expect(await archivedAt(pad)).toBeUndefined();

  // An archived bot's folder is no live bot's: it is added as it is.
  await db.admin`insert into project_settings (team_id, machine_id, project_id, archived_ms) values (${a}, 'm4', ${pad.projectId}, ${NOW})
    on conflict (team_id, machine_id, project_id) do update set archived_ms = excluded.archived_ms`;
  const taken = await repoAdd(site, { path: "/home/dev/src/pad" });
  expect([taken.refused, taken.path, taken.repo?.checkout.projectId]).toEqual([undefined, "/home/dev/src/pad", pad.projectId]);
});

test("a limited bot's folder is in use however it is typed, and its repo is cloned beside it, without whose it is", async () => {
  const kit = { exists: true, isGit: true, remote: "https://github.com/acme/kit", defaultBranch: "main" };
  await machine(a, "m15", [["/home/dev/src/kit", kit], ["/home/dev//src/kit", kit], ["/home/dev/src/./kit", kit], ["/home/dev/src/x/../kit", kit]]);
  const hidden = { machineId: "m15", projectId: (await add(person, { machineId: "m15", path: "/home/dev/src/kit", title: "Payroll" })).projectId as string };
  await limitBot(db, a, hidden, [], false);
  const said: unknown[] = [];
  const no = (out: { refused?: { message?: string } }) => (said.push(out), out.refused?.message);
  for (const path of ["/home/dev/src/kit", "/home/dev//src/kit", "/home/dev/src/./kit", "/home/dev/src/x/../kit", "/home/dev/src/kit/"]) {
    expect([path, no(await add(person, { machineId: "m15", path }))]).toEqual([path, "This folder is already in use."]);
  }
  for (const more of [{}, { useExisting: true }]) expect(no(await add(person, { machineId: "m15", url: "acme/kit", ...more }))).toBe("This folder is already in use.");

  // For a repo of another bot: a copy beside it, as next to any bot's folder; one named is refused.
  const web = await bot("m15", "Web");
  expect(no(await repoAdd(web, { url: "acme/kit", dest: "/home/dev/src/kit" }))).toBe("This folder is already in use.");
  // The next one is a limited bot's too, and isn't on the disk yet.
  const next = { machineId: "m15", projectId: "next" };
  await one.service.db.transaction(a, (tx) => projectNamed(tx, next, "Salaries", "/home/dev/src/kit-2", new Date(NOW).toISOString()));
  await limitBot(db, a, next, [], false);
  const copy = await repoAdd(web, { url: "acme/kit", useExisting: true });
  expect([copy.refused, copy.path, copy.separateFrom]).toEqual([undefined, "/home/dev/src/kit-3", "/home/dev/src/kit"]);
  expect(copy.next).toStartWith("/home/dev/src/kit is taken, so this is a separate copy.");
  await cloned(web, "https://github.com/acme/kit", "kit");
  expect(JSON.stringify([said, copy])).not.toMatch(new RegExp(`Payroll|Salaries|${hidden.projectId}`));
});

test("Undo of a lead's repo removal takes the bot's own checkout back as it is, though it shows as a bot of its own since", async () => {
  await machine(a, "m6", [["/home/dev/src/api", { exists: true, isGit: true, remote: "https://github.com/acme/api", defaultBranch: "main" }]]);
  const r = await bot("m6", "Api");
  const lead = { projectRef: r, by: `lead:m6/${r.projectId}`, agent: { kind: "lead" as const } };
  const calls = leadCalls(seams);
  const api = (await repoAdd(r, { path: "/home/dev/src/api" })).repo?.checkout as { machineId: string; projectId: string };
  await calls.repo_remove(one.service, a, lead, { op: "repo_remove", repo: "api" } as never);
  // Removed, the checkout is a bot of its own again: another bot's add would copy it.
  expect((await one.service.db.transaction(a, (tx) => projectGet(tx, api)))?.archivedAt).toBeUndefined();
  const [line] = await db.admin<{ id: string }[]>`
    select data ->> 'messageId' as id from chat_activity where team_id = ${a} and project_id = ${r.projectId} and data #>> '{setupChanged,kind}' = 'repo_removed'`;
  const undone = await person.call<{ ok: boolean }>("project_setup_undo", { projectRef: r, messageId: line?.id });
  expect(undone.ok).toBe(true);
  const back = (await repoList(person, r)).repos.find((x) => x.name === "api");
  expect([back?.checkout.projectId, back?.path]).toEqual([api.projectId, "/home/dev/src/api"]);
  expect(cloning).toBeUndefined();
});


test("a bot's delete answers and leaves every list at once, while its node takes seconds to stop its agents", async () => {
  const project = await add(agent, { machineId: "m1", path: "/home/dev/src/docs" });
  const r = { machineId: "m1", projectId: project.projectId as string };
  expect(await shown(r)).toBe(true);
  // A slow node removal should not block the delete response from returning.
  const node = Promise.withResolvers<void>();
  removing = () => node.promise;
  try {
    const t0 = performance.now();
    const removed = await person.call<{ ok: boolean } & Partial<Refused>>("project_remove", r);
    const answeredMs = performance.now() - t0;
    expect(removed.ok).toBe(true);
    expect(answeredMs).toBeLessThan(1_000);
    expect(await shown(r)).toBe(false);
    // A second Delete meanwhile queues nothing more and says it no more.
    expect((await person.call<{ ok: boolean }>("project_remove", r)).ok).toBe(true);
    expect(await db.admin`select 1 from jobs where team_id = ${a} and kind = ${DELETE_JOB}`).toHaveLength(1);
    const finished = deleted();
    await Bun.sleep(100);
    expect(await db.admin`select 1 from project_erases where team_id = ${a}`).toHaveLength(1);
    node.resolve();
    await finished;
  } finally {
    node.resolve();
    removing = undefined;
  }
  expect(await db.admin`select 1 from project_erases where team_id = ${a}`).toEqual([]);
  expect(await db.admin`select 1 from projects where team_id = ${a} and project_id = ${r.projectId}`).toEqual([]);
  expect((await events(a, "project.removed")).filter((e) => e.project_id === r.projectId)).toHaveLength(2);
});

test("a bot whose node goes offline during its delete stays out of every list, and is erased once its node is back, a delete from before jobs too", async () => {
  const project = await add(agent, { machineId: "m1", path: "/home/dev/src/docs" });
  const r = { machineId: "m1", projectId: project.projectId as string };
  const m1 = machineOf(a, "m1") as Machine;
  expect((await person.call<{ ok: boolean }>("project_remove", r)).ok).toBe(true);
  m1.link = undefined;
  const readd = { ...READD_WAIT };
  Object.assign(READD_WAIT, { ms: 100, everyMs: 20 });
  try {
    await deleted();
    // Its job waits a minute for the node, no failed try; the bot is still in no list.
    const [job] = await db.admin<{ error_kind: string; wait: number }[]>`
      select error_kind, extract(epoch from leased_until - now())::int as wait from jobs where team_id = ${a} and kind = ${DELETE_JOB}`;
    expect(job?.error_kind).toBe("waiting");
    expect(job?.wait).toBeGreaterThan(50);
    expect(job?.wait).toBeLessThanOrEqual(60);
    expect(await shown(r)).toBe(false);
    expect(await db.admin`select 1 from projects where team_id = ${a} and project_id = ${r.projectId}`).toHaveLength(1);
    // Its folder is no new bot while it goes: adding it again waits, then says why nothing was added.
    m1.link = linked;
    const again = await add(person, { machineId: "m1", path: "/home/dev/src/docs" });
    expect(again.refused?.code).toBe("invalid");
    expect(again.refused?.message).toContain("being deleted");
    // A delete asked before deletes answered at once has a mark and no job: the projects pass gives it one.
    await db.admin`delete from jobs where team_id = ${a} and kind = ${DELETE_JOB}`;
    await pass(one.service, seams, a);
    expect(await db.admin`select 1 from jobs where team_id = ${a} and kind = ${DELETE_JOB}`).toHaveLength(1);
  } finally {
    m1.link = linked;
    Object.assign(READD_WAIT, readd);
  }
  await deleted();
  expect(await db.admin`select 1 from project_erases where team_id = ${a}`).toEqual([]);
  expect(await db.admin`select 1 from projects where team_id = ${a} and project_id = ${r.projectId}`).toEqual([]);
  expect(erasedOf.filter((e) => e.projectId === r.projectId)).toHaveLength(1);
  // Its folder is a bot again, a new one.
  const readded = await add(person, { machineId: "m1", path: "/home/dev/src/docs" });
  expect(readded.refused).toBeUndefined();
  expect(readded.projectId).not.toBe(r.projectId);
});

test("adding the folder of a bot whose delete is under way waits for it, and makes a new bot", async () => {
  const project = await add(agent, { machineId: "m1", path: "/home/dev/src/docs" });
  const r = { machineId: "m1", projectId: project.projectId as string };
  const node = Promise.withResolvers<void>();
  removing = () => node.promise;
  try {
    expect((await person.call<{ ok: boolean }>("project_remove", r)).ok).toBe(true);
    const finished = deleted();
    const readded = add(person, { machineId: "m1", path: "/home/dev/src/docs" });
    await Bun.sleep(300);
    node.resolve();
    await finished;
    const out = await readded;
    expect(out.refused).toBeUndefined();
    expect(out.projectId).not.toBe(r.projectId);
    expect(await shown({ machineId: "m1", projectId: out.projectId as string })).toBe(true);
  } finally {
    node.resolve();
    removing = undefined;
  }
});

test("creating and importing a local repo record different origins, even in the same projects folder", async () => {
  const path = "/home/dev/projects/imported";
  machineOf(b, "m1")!.folders.set(path, { exists: true, isGit: true, defaultBranch: "main" });
  const imported = await add(other, { machineId: "m1", path });
  const made = await add(other, { machineId: "m1", create: true, title: "Scratch" });
  expect(made.path).toBe("/home/dev/projects/scratch");
  expect(imported.created).toBe(true);
  await add(other, { machineId: "m1", path: made.path });
  const rows = await db.admin`select project_id, fleetd_created from repos where team_id = ${b}
    and project_id in (${imported.projectId!}, ${made.projectId!}) order by n`;
  expect(rows).toEqual([{ project_id: imported.projectId, fleetd_created: false }, { project_id: made.projectId, fleetd_created: true }]);
});

test("a bot made without a repo is Simple until it has one, and a person's pick of the view stays", async () => {
  machineOf(b, "m1")!.folders.set("/home/dev/work/api", { exists: true, isGit: true, remote: "https://github.com/acme/api", defaultBranch: "main" });
  machineOf(b, "m1")!.folders.set("/home/dev/work/web", { exists: true, isGit: true, remote: "https://github.com/acme/web", defaultBranch: "main" });
  const make = async (title: string, more: object = {}) => ({ machineId: "m1", projectId: (await add(other, { machineId: "m1", create: true, intro: false, title, ...more })).projectId as string });
  const simple = async (r: { machineId: string; projectId: string }) => {
    const [got, listed] = await one.service.db.transaction(b, async (tx) => [await projectGet(tx, r), (await projectsList(tx)).find((p) => p.projectId === r.projectId)]);
    expect(listed?.simpleMode).toBe(got?.simpleMode);
    return got?.simpleMode;
  };
  const pick = async (r: object, simpleMode: boolean) => expect((await other.call<{ refused?: unknown }>("project_settings_set", { ...r, simpleMode })).refused).toBeUndefined();
  const [notes, kept, coder] = [await make("Notes"), await make("Kept"), await make("Coder")];
  expect([await simple(notes), await simple(kept), await simple(coder)]).toEqual([true, true, true]);
  // Turned on by a person while it already is: theirs from now on.
  await pick(kept, true);
  await pick(coder, false);
  expect(await simple(coder)).toBe(false);
  for (const [r, path] of [[notes, "/home/dev/work/api"], [kept, "/home/dev/work/web"]] as const) {
    expect((await other.call<{ refused?: unknown }>("project_repo_add", { ...r, path })).refused).toBeUndefined();
  }
  expect([await simple(notes), await simple(kept)]).toEqual([false, true]);
  // One made for a repo, or from a checkout, keeps the developer view.
  expect(await simple(await make("Shop", { gitInit: false }))).toBe(false);
  machineOf(b, "m1")!.folders.set("/home/dev/work/site", { exists: true, isGit: true, defaultBranch: "main" });
  expect(await simple({ machineId: "m1", projectId: (await add(other, { machineId: "m1", path: "/home/dev/work/site" })).projectId as string })).toBe(false);
});

test("a deleted bot's train for a repo it held in a checkout goes to the live bot, not to the checkout deleted with it", async () => {
  await machine(a, "m9", [["/home/dev/src/depot", { exists: true, isGit: true, remote: "git@github.com:acme/depot.git", defaultBranch: "main" }]]);
  const web = await bot("m9", "Web");
  const depot = (await repoAdd(web, { path: "/home/dev/src/depot" })).repo?.checkout as { machineId: string; projectId: string };
  const app = await bot("m9", "App");
  await repoAdd(app, { url: "acme/depot" });
  await cloned(app, "https://github.com/acme/depot", "depot");
  await db.admin`insert into trains (team_id, repo, machine_id, project_id, watch_since_ms) values (${a}, 'acme/depot', 'm9', ${web.projectId}, 1)`;
  // As the executor does on the node's project_removed, before the call's answer.
  removing = async (projectId) => {
    if (projectId === depot.projectId) await Bun.sleep(500);
    await one.service.db.transaction(a, async (tx) => {
      await projectForget(tx, { machineId: "m9", projectId });
      await append(tx, clock, { at: new Date(now).toISOString(), type: "project.removed", machineId: "m9", projectId, summary: "removed", data: { title: "x" } });
    });
  };
  try {
    expect((await person.call<{ ok: boolean }>("project_remove", web)).ok).toBe(true);
    await deleted();
    await erasedAll();
  } finally {
    removing = undefined;
  }
  const [t] = await db.admin<{ project_id: string }[]>`select project_id from trains where team_id = ${a} and repo = 'acme/depot'`;
  expect(t?.project_id).toBe(app.projectId);
}, 20_000);

test("two bots deleted one after the other leave the shared repo's train to the third, live one", async () => {
  await machine(a, "m10", []);
  const mk = async (name: string) => {
    const r = await bot("m10", name);
    await repoAdd(r, { url: "acme/triple" });
    await cloned(r, "https://github.com/acme/triple", "triple");
    return r;
  };
  const first = await mk("First");
  const second = await mk("Second");
  const live = await mk("Live");
  await db.admin`insert into trains (team_id, repo, machine_id, project_id, watch_since_ms) values (${a}, 'acme/triple', 'm10', ${second.projectId}, 1)`;
  expect((await person.call<{ ok: boolean }>("project_remove", first)).ok).toBe(true);
  expect((await person.call<{ ok: boolean }>("project_remove", second)).ok).toBe(true);
  await deleted();
  await erasedAll();
  const [t] = await db.admin<{ project_id: string }[]>`select project_id from trains where team_id = ${a} and repo = 'acme/triple'`;
  expect(t?.project_id).toBe(live.projectId);
}, 20_000);

test("a bot deleted while another's checkout is still being taken out does not hand its train to that checkout", async () => {
  await machine(a, "m7", [["/home/dev/src/yard", { exists: true, isGit: true, remote: "git@github.com:acme/yard.git", defaultBranch: "main" }]]);
  const web = await bot("m7", "Web");
  const yard = (await repoAdd(web, { path: "/home/dev/src/yard" })).repo?.checkout as { machineId: string; projectId: string };
  const second = await bot("m7", "Second");
  await repoAdd(second, { url: "acme/yard" });
  await cloned(second, "https://github.com/acme/yard", "yard");
  const live = await bot("m7", "Live");
  await repoAdd(live, { url: "acme/yard" });
  await cloned(live, "https://github.com/acme/yard", "yard");
  await db.admin`insert into trains (team_id, repo, machine_id, project_id, watch_since_ms) values (${a}, 'acme/yard', 'm7', ${second.projectId}, 1)`;
  const step = Promise.withResolvers<void>(); const go = Promise.withResolvers<void>();
  const forget = (projectId: string) => one.service.db.transaction(a, async (tx) => {
    await projectForget(tx, { machineId: "m7", projectId });
    await append(tx, clock, { at: new Date(now).toISOString(), type: "project.removed", machineId: "m7", projectId, summary: "removed", data: { title: "x" } });
  });
  removing = async (projectId) => {
    if (projectId === yard.projectId) { step.resolve(); await go.promise; }
    if (projectId !== second.projectId) await forget(projectId);
  };
  try {
    expect((await person.call<{ ok: boolean }>("project_remove", web)).ok).toBe(true);
    const all = deleted();
    await step.promise;
    expect((await person.call<{ ok: boolean }>("project_remove", second)).ok).toBe(true);
    go.resolve();
    await all; await deleted();
    await erasedAll();
  } finally { removing = undefined; }
  const [t] = await db.admin<{ project_id: string }[]>`select project_id from trains where team_id = ${a} and repo = 'acme/yard'`;
  expect(t?.project_id).toBe(live.projectId);
}, 20_000);

test("a bot that takes the repo while the delete still waits for its node keeps the train", async () => {
  await machine(a, "m8", []);
  const old = await bot("m8", "Old");
  await repoAdd(old, { url: "acme/late" });
  await cloned(old, "https://github.com/acme/late", "late");
  await db.admin`insert into trains (team_id, repo, machine_id, project_id, watch_since_ms) values (${a}, 'acme/late', 'm8', ${old.projectId}, 1)`;
  expect((await person.call<{ ok: boolean }>("project_remove", old)).ok).toBe(true);
  const live = await bot("m8", "New");
  await repoAdd(live, { url: "acme/late" });
  await cloned(live, "https://github.com/acme/late", "late");
  await deleted();
  await erasedAll();
  const [t] = await db.admin<{ project_id: string }[]>`select project_id from trains where team_id = ${a} and repo = 'acme/late'`;
  expect(t?.project_id).toBe(live.projectId);
}, 20_000);

const trainOf = async (repo: string) => (await db.admin<{ project_id: string }[]>`select project_id from trains where team_id = ${a} and repo = ${repo}`)[0]?.project_id;
const watchesOf = async (repo: string) => (await db.admin<{ project_id: string }[]>`select project_id from train_watches where team_id = ${a} and repo = ${repo}`).map((w) => w.project_id);
const trainFor = async (repo: string, r: { machineId: string; projectId: string }, team = a) => {
  await db.admin`insert into trains (team_id, repo, machine_id, project_id, watch_since_ms) values (${team}, ${repo}, ${r.machineId}, ${r.projectId}, 1)`;
  await db.admin`insert into train_watches (team_id, repo, sha, base, machine_id, project_id, pr_url, since_ms) values (${team}, ${repo}, 'c0ffee', 'main', ${r.machineId}, ${r.projectId}, ${`https://github.com/${repo}/pull/1`}, 1)`;
};

test("an archived bot's train stays with it while no live bot holds the repo, and goes with its watched merges to the one that takes it", async () => {
  await machine(a, "m11", []);
  const holding = async (title: string, repo: string) => {
    const r = await bot("m11", title);
    await repoAdd(r, { url: repo });
    await cloned(r, `https://github.com/${repo}`, repo.split("/")[1] as string);
    return r;
  };
  const rested = await holding("Rested", "acme/attic");
  await trainFor("acme/attic", rested);
  await person.call("project_archive", { ...rested, archived: true });
  expect([await trainOf("acme/attic"), await watchesOf("acme/attic")]).toEqual([rested.projectId, [rested.projectId]]);
  // A second bot takes the repo and has the train, and keeps it once archived too.
  const also = await holding("Also rested", "acme/attic");
  expect([await trainOf("acme/attic"), await watchesOf("acme/attic")]).toEqual([also.projectId, [also.projectId]]);
  await person.call("project_archive", { ...also, archived: true });
  expect([await trainOf("acme/attic"), await watchesOf("acme/attic")]).toEqual([also.projectId, [also.projectId]]);
  // A live bot takes the repo: the train is its own from then on.
  const live = await holding("Awake", "acme/attic");
  expect([await trainOf("acme/attic"), await watchesOf("acme/attic")]).toEqual([live.projectId, [live.projectId]]);
  // Archiving a bot with a live one beside it hands the train on at once, and a live bot's train stays its own.
  const first = await holding("First", "acme/porch");
  const second = await holding("Second", "acme/porch");
  await trainFor("acme/porch", first);
  await person.call("project_archive", { ...first, archived: true });
  expect([await trainOf("acme/porch"), await watchesOf("acme/porch")]).toEqual([second.projectId, [second.projectId]]);
  await person.call("project_archive", { ...first, archived: false });
  expect(await trainOf("acme/porch")).toBe(second.projectId);
  // Of two archived bots on a repo, the one that comes back has the train.
  const down = await holding("Down", "acme/cellar");
  const up = await holding("Up", "acme/cellar");
  await trainFor("acme/cellar", down);
  await person.call("project_archive", { ...up, archived: true });
  await person.call("project_archive", { ...down, archived: true });
  expect(await trainOf("acme/cellar")).toBe(down.projectId);
  await person.call("project_archive", { ...up, archived: false });
  expect([await trainOf("acme/cellar"), await watchesOf("acme/cellar")]).toEqual([up.projectId, [up.projectId]]);
}, 20_000);

test("a new bot on a folder of a repo whose train is with an archived bot has the train", async () => {
  await machine(a, "m13", [["/home/dev/kept/barn", { exists: true, isGit: true, remote: "git@github.com:acme/barn.git", defaultBranch: "main" }]]);
  const rested = await bot("m13", "Rested");
  await repoAdd(rested, { url: "acme/barn" });
  await cloned(rested, "https://github.com/acme/barn", "barn");
  await trainFor("acme/barn", rested);
  await person.call("project_archive", { ...rested, archived: true });
  expect(await trainOf("acme/barn")).toBe(rested.projectId);
  const made = (await add(person, { machineId: "m13", path: "/home/dev/kept/barn", title: "Barn" })).projectId as string;
  expect([await trainOf("acme/barn"), await watchesOf("acme/barn")]).toEqual([made, [made]]);
}, 20_000);

test("a train bound to a live bot while another transaction settles it stays that bot's", async () => {
  await machine(a, "m14", []);
  const live = await bot("m14", "Live");
  await trainFor("acme/race", { machineId: "m14", projectId: "gone" });
  // Another transaction holds the watched merge's row: the settle of the gone bot's train waits there, its train read.
  const [held, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const holder = db.admin.begin(async (tx) => {
    await tx`select 1 from train_watches where team_id = ${a} and repo = 'acme/race' for update`;
    held.resolve();
    await release.promise;
  });
  await held.promise;
  const settle = one.service.db.transaction(a, (tx) => settleTrain(tx, "acme/race"));
  await Bun.sleep(300);
  // Meanwhile the repo's train is made anew for a live bot, as a pull request of the repo makes it.
  const bind = db.admin.begin(async (tx) => {
    await tx`delete from trains where team_id = ${a} and repo = 'acme/race'`;
    await tx`insert into trains (team_id, repo, machine_id, project_id, watch_since_ms) values (${a}, 'acme/race', 'm14', ${live.projectId}, 2)`;
  });
  await Promise.race([bind, Bun.sleep(300)]);
  release.resolve();
  await Promise.all([holder, settle, bind]);
  expect(await trainOf("acme/race")).toBe(live.projectId);
}, 20_000);

test("a deleted bot's train goes with its watched merges when no live bot holds the repo; another workspace's train of that repo stays", async () => {
  await machine(a, "m12", []);
  await machine(b, "m12", []);
  const only = await bot("m12", "Only");
  await repoAdd(only, { url: "acme/shed" });
  await cloned(only, "https://github.com/acme/shed", "shed");
  const rested = await bot("m12", "Rested");
  await repoAdd(rested, { url: "acme/shed" });
  await cloned(rested, "https://github.com/acme/shed", "shed");
  await person.call("project_archive", { ...rested, archived: true });
  await trainFor("acme/shed", only);
  await trainFor("acme/shed", only, b);
  for (const team of [a, b]) {
    await db.admin`insert into train_watch_checks (team_id, repo, sha, check_name, run_id, did, at_ms) values (${team}, 'acme/shed', 'c0ffee', 'test', 1, 'rerun', 1)`;
  }
  expect((await person.call<{ ok: boolean }>("project_remove", only)).ok).toBe(true);
  // Being deleted, it keeps the train until its delete ends.
  await one.service.db.transaction(a, (tx) => settleTrain(tx, "acme/shed"));
  expect(await trainOf("acme/shed")).toBe(only.projectId);
  await deleted();
  await erasedAll();
  expect([await trainOf("acme/shed"), await watchesOf("acme/shed")]).toEqual([undefined, []]);
  expect(await db.admin`select 1 from train_watch_checks where team_id = ${a} and repo = 'acme/shed'`).toHaveLength(0);
  expect(await db.admin`select 1 from trains where team_id = ${b} and repo = 'acme/shed' union all select 1 from train_watches where team_id = ${b} and repo = 'acme/shed'
    union all select 1 from train_watch_checks where team_id = ${b} and repo = 'acme/shed'`).toHaveLength(3);
}, 20_000);
