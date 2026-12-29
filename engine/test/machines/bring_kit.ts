// A computer leaves the team with a bot whose repo is only on it (src/machines/bring.ts): the repo comes along with its
// whole Git history, and is put back on the next computer the bot runs on. What can't be brought is named, bot by bot,
// before anything is removed. Over the real link: fleetd's fake node answers with the real node's own copies
// (fleetd/src/node/sessions) of real repos.
import { afterAll, afterEach, beforeAll, mock, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAP_FOLDER_CHECKED, CAP_FOLDER_COPY, CAP_FOLDER_MAKE, CAP_FOLDER_RESTORE, CAP_GIT_HISTORY, CAP_REPOS } from "fleetd/shared/node_link";
import { FOLDER_NOT_EMPTY, type SessionCall } from "fleetd/shared/sessions";
import { folderCopyOf, restoreFolderPiece } from "../../../fleetd/src/node/sessions/folder_copy.ts";
import { historyCopyOf, restoreHistoryPiece } from "../../../fleetd/src/node/sessions/history_copy.ts";
import type { Instance } from "../../src/instance.ts";
import { botAt, takePieces } from "../../src/leads/folder_copies.ts";
import { ensureOnOwnMachine } from "../../src/leads/folders.ts";
import { WAIT } from "../../src/machines/bring.ts";
import { pass } from "../../src/projects/loops.ts";
import { STAND_INS } from "../../src/projects/seams.ts";
import { s3StandIn } from "../artifacts/s3.ts";
import { asTeam, envPatch, key, mcpClient, startPair, stopTeamsCluster, type TestDb } from "../harness.ts";
import { clock, fresh, type TestTeam } from "../link/fixtures.ts";
import { type Answer, type Machine, online, running } from "../tasks/machine.ts";

export let s3: ReturnType<typeof s3StandIn>;
export let dir: string;
let restoreEnv: () => void = () => {};
export let db: TestDb;
export let one: Instance;
export let two: Instance;
const teams: TestTeam[] = [];
export const wait = WAIT.ms;

export function setup() {
  setDefaultTimeout(60_000);
  beforeAll(async () => {
    teams.length = 0;
    s3 = s3StandIn();
    dir = mkdtempSync(join(tmpdir(), "bring-"));
    restoreEnv = envPatch(s3.env());
    ({ db, one, two } = await startPair({ clock }));
  });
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
}

export const git = (at: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", at, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
export const commit = (at: string, file: string, text: string) => {
  writeFileSync(join(at, file), text);
  git(at, "add", file);
  git(at, "commit", "-q", "-m", `add ${file}`);
  return git(at, "rev-parse", "HEAD");
};
export const newRepo = (at: string) => {
  mkdirSync(at, { recursive: true });
  git(at, "init", "-q", "-b", "main");
  commit(at, "README.md", "hello");
};

/** The repo's `main` is on its host, at `url`. */
export const pushed = (at: string, url: string) => {
  git(at, "remote", "add", "origin", url);
  git(at, "update-ref", "refs/remotes/origin/main", "main");
};

export const COPIES = [CAP_FOLDER_COPY, CAP_GIT_HISTORY];
export const ALL = [...COPIES, CAP_FOLDER_RESTORE, CAP_FOLDER_MAKE, CAP_REPOS, CAP_FOLDER_CHECKED];

/** A computer of the team's whose bots' folders are under `dir`: it answers copies and git as a real one. `before`
 * looks at each call first. */
export function computer(t: TestTeam, machineId: string, capabilities = ALL, before: (call: SessionCall, m: Machine) => Answer | Promise<Answer> = () => undefined, key?: Machine["node"]["key"], run?: () => undefined): Promise<Machine> {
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
export const round = async (t: TestTeam) => {
  await pass(one.service, STAND_INS, t.id);
  await db.admin`update jobs set due_at = now() - interval '1 second' where team_id = ${t.id}`;
  await Promise.all([one.jobs(), two.jobs()]);
};

let names = 0;
/** A team, its owner's client, and bots on "devbox": each `[id, title, repo key]` in a new repo of its own. */
export async function withBots(bots: [string, string, string?][]) {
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

/** A bot of its own on "devbox" that nobody has looked at. */
export const added = async (t: TestTeam, id: string, title: string, workspaceRoot: string) => {
  newRepo(workspaceRoot);
  await asTeam(db, t.id, async (tx) => {
    await tx`insert into projects (machine_id, project_id, search, last_activity_at, data)
      values ('devbox', ${id}, ${id}, '', ${{ machineId: "devbox", projectId: id, title, workspaceRoot, threads: { running: 0, waiting: 0, idle: 0, failed: 0 }, lastActivityAt: "" }}::jsonb)`;
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id) values ('devbox', ${id}, ${id}, 'devbox', ${id})`;
  });
};

/** The bot p1's folder as a box of fleetd's kept it, `.git` and all, made anew there: its commit. */
export async function fromBox(t: TestTeam): Promise<string> {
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

/** `withBots`' bot "Notes" with the repos `data`, on no host, and `web`, on GitHub, added to it. */
export async function withAdded() {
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

export const NOTES = { machineId: "hosted", projectId: "p1" };
export const leadGone = (t: TestTeam, on: string) =>
  asTeam(db, t.id, (tx) => tx`insert into leads (machine_id, project_id, thread_id, thread_machine, started_at, session_generation) values ('hosted', 'p1', 'th1', ${on}, '2026-12-28T00:00:00Z', 1)
    on conflict (team_id, machine_id, project_id) do update set thread_machine = excluded.thread_machine`);
