import { existsSync, lstatSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import type { Database } from "bun:sqlite";
import { git, refSha } from "../worktree/index.ts";
import type { SessionLaunch } from "./types.ts";
import type { SessionRow } from "./store.ts";

type Project = { trialId: string; repoId: string };
type Reason = "fresh" | "reuse" | "restore" | "takeover" | "handoff";
type Identity = Project & {
  projectId: string;
  sessionId: string;
  runId: string | null;
  taskId: string | null;
  attempt: number | null;
  parentTaskId: string | null;
  generation: string;
  path: string;
};
/** A failed turn that the session's next dispatch carries on, in the same Codex thread. */
type Carry = { dispatchId: string; threadId: string };
export type BenchState = { generation: string; task?: SessionLaunch["task"]; ready?: boolean; carry?: Carry };
type Receipt = { ok?: boolean; head?: string; treeDigest?: string; gitlinksUnchanged?: boolean };
type Event = Identity & { event: string; request?: Identity & { reason: Reason; head: string } };
export const OFFLINE = "offline-native-train-v1";
export const PRIVATE_GIT = "offline-native-private-git-v1";
export type BenchConfig = { projects: Map<string, Project>; exchange: (event: Event) => Promise<Receipt>;
  offlineSocket?: string; profile?: typeof OFFLINE | typeof PRIVATE_GIT };

export async function advanceCheckout(root: string, previous: SessionRow, launch: SessionLaunch) {
  const { workspace, benchAdvance, task } = launch;
  const { cwd, bench, branch } = previous.local;
  if (!benchAdvance || !task || workspace.type !== "worktree" || workspace.fromSession || workspace.branch !== branch ||
      branch !== `fleetd/${task.taskId}-bench` || !bench?.task || bench.task.taskId !== task.taskId ||
      task.attempt !== bench.task.attempt + 1 || previous.summary.projectId !== launch.projectId || previous.local.workspaceRoot !== root ||
      previous.summary.sessionId !== benchAdvance.sessionId || !/^[a-f0-9]{40}$/.test(benchAdvance.head)) {
    throw new Error("Different private Bench writer");
  }
  const { head, published, commit } = benchAdvance;
  const old = await refSha(cwd, "HEAD");
  if (!old || old !== await refSha(root, `refs/heads/${branch}`) || (await git(cwd, ["symbolic-ref", "HEAD"])).trim() !== `refs/heads/${branch}` ||
      (await git(cwd, ["status", "--porcelain", "--untracked-files=all"]))) throw new Error("Unverified prior Bench checkout");
  if (!/^[a-f0-9]{40}$/.test(published) || await refSha(root, `${published}^`) !== old) throw new Error("Different private Bench revision");
  const base = await refSha(root, "refs/heads/main");
  if (commit !== undefined) {
    const tree = (await git(root, ["rev-parse", `${published}^{tree}`])).trim();
    if (!base || typeof commit !== "string" || commit.length > 4096 || !commit.startsWith(`tree ${tree}\nparent ${base}\nauthor `)) {
      throw new Error("Unverified private Bench main");
    }
    const child = Bun.spawn(["/usr/bin/git", "hash-object", "-t", "commit", "-w", "--stdin"], {
      cwd: root, stdin: Buffer.from(commit), stdout: "pipe", stderr: "ignore",
    });
    if ((await new Response(child.stdout).text()).trim() !== head || await child.exited !== 0) throw new Error("Different private Bench main");
    await git(root, ["update-ref", "refs/heads/main", head, base]);
  } else if (head !== published) throw new Error("Different private Bench revision");
  await git(cwd, ["checkout", "--detach", old]);
  await git(root, ["update-ref", `refs/heads/${branch}`, head, old]);
}

type Checkout = { identity: Identity; root: string; baseRef: string; branch?: string | undefined };

export class PendingCheckouts {
  constructor(readonly db: Database) {
    db.exec("CREATE TABLE IF NOT EXISTS bench_checkouts (session TEXT PRIMARY KEY, project TEXT NOT NULL, checkout TEXT NOT NULL)");
  }

  keep(checkout: Checkout) {
    this.db.query("INSERT OR REPLACE INTO bench_checkouts VALUES (?, ?, ?)").run(checkout.identity.sessionId, checkout.identity.projectId, JSON.stringify(checkout));
  }

  get(id: string): Checkout | undefined {
    const row = this.db.query<{ checkout: string }, [string]>("SELECT checkout FROM bench_checkouts WHERE session = ?").get(id);
    return row ? JSON.parse(row.checkout) : undefined;
  }

  sessions(project: string) {
    return this.db.query<{ session: string }, [string]>("SELECT session FROM bench_checkouts WHERE project = ?").all(project);
  }

  forget(id: string) {
    this.db.query("DELETE FROM bench_checkouts WHERE session = ?").run(id);
  }
}

export function exchange(event: Event, path = "/run/fleetd-bench/gate.sock", timeout = 31_000): Promise<Receipt> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    const timer = setTimeout(() => socket.destroy(new Error("Bench verifier timed out")), timeout);
    let response = "";
    socket.on("connect", () => socket.write(`${JSON.stringify(event)}\n`));
    socket.on("data", (part) => {
      response += part;
      if (response.length > 4096) socket.destroy(new Error("Invalid Bench response"));
    });
    socket.on("error", reject);
    socket.on("close", () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(response)); } catch { reject(new Error("Missing Bench acknowledgment")); }
    });
  });
}

export function benchConfig(): BenchConfig | undefined {
  if (process.platform !== "linux") return;
  const file = "/etc/fleetd-bench.json";
  let stat;
  try { stat = lstatSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!stat.isFile() || stat.uid !== 0 || stat.mode & 0o022) throw new Error("Untrusted Bench configuration");
  const { projects: mapping, profile } = JSON.parse(readFileSync(file, "utf8"));
  const projects = new Map(Object.entries<Project>(mapping));
  if (profile !== undefined && ((profile !== OFFLINE && profile !== PRIVATE_GIT) || projects.size !== 1)) throw new Error("Invalid Bench profile");
  for (const [id, project] of projects) {
    if (!id || ![project.trialId, project.repoId].every(value => typeof value === "string" && value.trim())) throw new Error("Invalid Bench project");
  }
  return { projects, ...(profile !== undefined ? { profile, offlineSocket: "/run/fleetd-bench/gate.sock" } : {}), exchange: event => {
    const dir = lstatSync("/run/fleetd-bench");
    if (!dir.isDirectory() || dir.uid !== 0 || dir.mode & 0o022) throw new Error("Untrusted Bench socket directory");
    return exchange(event);
  } };
}

export class BenchTurn {
  readonly dispatchId = crypto.randomUUID();
  alias?: string;
  carry?: Carry;
  threadId?: string;
  accepted?: Promise<void>;
  readonly abort = new AbortController();
  awaitingVerifier = false;
  startingHost = false;
  readonly identity: Identity;
  readonly state: BenchState;
  constructor(readonly config: BenchConfig, projectId: string, sessionId: string, runId: string | null, path: string, state: BenchState) {
    const project = config.projects.get(projectId);
    if (!project) throw new Error("Missing Bench project");
    this.state = state;
    this.identity = { ...project, projectId, sessionId, runId, path, generation: state.generation,
      taskId: state.task?.taskId ?? null, attempt: state.task?.attempt ?? null, parentTaskId: state.task?.parentTaskId ?? null };
  }

  async record(event: string, detail: Record<string, unknown> = {}) {
    const answer = await this.config.exchange({ ...this.identity, event, ...detail,
      ...(this.config.offlineSocket ? { dispatchId: this.dispatchId, alias: this.alias ?? null } : {}) });
    if (answer.ok !== true) throw new Error("Bench journal refused the event");
  }

  async check(reason: Reason) {
    this.abort.signal.throwIfAborted();
    const { path } = this.identity;
    const head = await refSha(path, "HEAD");
    if (!head || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) throw new Error("Unknown Bench HEAD");
    const request = { ...this.identity, reason, head };
    this.awaitingVerifier = true;
    const reply = await this.config.exchange({ ...this.identity, event: "check", request,
      ...(this.config.offlineSocket ? { dispatchId: this.dispatchId, alias: this.alias ?? null } : {}) });
    this.awaitingVerifier = false;
    if (reply.ok !== true || reply.head !== head || reply.gitlinksUnchanged !== true || typeof reply.treeDigest !== "string" ||
        !/^[a-f0-9]{64}$/.test(reply.treeDigest) || await refSha(path, "HEAD") !== head) throw new Error("Bench verification refused");
    await this.record("verified", { reason, head, treeDigest: reply.treeDigest, gitlinksUnchanged: true });
    this.abort.signal.throwIfAborted();
  }

  async teardown() {
    const { path } = this.identity;
    let present;
    try { present = lstatSync(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") await this.record("removed");
      return;
    }
    if (!present.isDirectory()) return;
    const entries = await git(path, ["ls-files", "--stage", "-z"]).catch(() => undefined);
    if (existsSync(path)) await this.record("retained", { gitlinks: entries === undefined ? null : /(?:^|\0)160000 /.test(entries) });
  }
}

export function sessionTurn(config: BenchConfig, row: SessionRow, runId = row.summary.latestRun?.id ?? null, attempt?: number) {
  if (!row.local.bench) throw new Error("Unknown Bench workspace generation");
  const { carry, ...state } = row.local.bench;
  const task = state.task && attempt !== undefined ? { ...state.task, attempt } : state.task;
  const turn = new BenchTurn(config, row.summary.projectId, row.summary.sessionId, runId, row.local.cwd, { ...state, task });
  turn.carry = carry;
  return turn;
}
