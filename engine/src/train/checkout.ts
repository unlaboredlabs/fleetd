// The train's git, run in a repo's checkout on the team's machine: a PR rebased onto its base and pushed (the hub's
// hub/train/regen.ts `rebase`), and, for a host that gives no whole diff, a commit's diff (the hub's connect.ts
// `gitDiff`). The machine is reached over its link, by whichever instance holds it, with no transaction open.
import { NodeCommandError } from "fleetd/hub/link/commands";
import { short } from "fleetd/hub/train/rules";
import { repoKeyOf } from "fleetd/shared/git_host";
import { CAP_COMMIT_DIFF } from "fleetd/shared/node_link";
import type { ProjectRef } from "fleetd/contracts";
import type { Service, Tx } from "../area.ts";
import { cmdCheck } from "../chat/cmd.ts";
import { access } from "../hosts/index.ts";
import { machineLink } from "../link/area.ts";
import { machine } from "../link/rows.ts";
import { rolesOf } from "../machines/roles.ts";
import { worksIn } from "../leads/runs_on.ts";
import { repos } from "../projects/store.ts";
import { HOSTS } from "../status/metrics/hosts.ts";
import * as records from "./records.ts";
import { GIT_TIMEOUT_SEC, type NodeRun, REFUSED, type Regenerate, said, scriptArgv, timeoutSec } from "./regen_script.ts";

/** How long a machine is waited for to read one diff, its fetches included (the hub's commandDiff). */
const DIFF_WAIT_SEC = 150;

/** The checkout's machine can't be reached now, or its link dropped while it worked. */
export class Away extends Error {}
/** The PR conflicts with its base in a file nothing regenerates: its author's to resolve. */
export class Conflicts extends Error {}

/** A checkout of a repo: its machine and project there, its directory, and whether the machine takes agent work. */
export type Checkout = { machineId: string; projectId: string; root: string | undefined; agents: boolean; machineName: string };

/** `at` as the train's git runs in it. */
export async function checkoutAt(tx: Tx, at: ProjectRef): Promise<Checkout> {
  // A bot's on a computer that isn't its own (../leads/runs_on.ts `worksIn`) is no project of that one's.
  const [p] = await tx<{ root: string | null }[]>`select data ->> 'workspaceRoot' as root from projects where machine_id = ${at.machineId} and project_id = ${at.projectId}
    union all select workspace_root from project_checkouts where run_machine_id = ${at.machineId} and node_project_id = ${at.projectId} and updated_ms > 0 limit 1`;
  const roles = await rolesOf(tx, at.machineId);
  const m = await machine(tx, at.machineId);
  return { machineId: at.machineId, projectId: at.projectId, root: p?.root ?? undefined, agents: roles.agents, machineName: m?.name ?? at.machineId };
}

/** The repo's checkout in the project `r` (the hub's `trainCheckout`), else the project itself. */
export async function checkoutOf(tx: Tx, repo: string, r: ProjectRef): Promise<ProjectRef> {
  const own = (await repos.of(tx, r)).find((x) => x.repoKey?.toLowerCase() === repoKeyOf(repo.toLowerCase()));
  return (await worksIn(tx, r, own?.checkout ?? r)).checkout;
}

/** The checkouts of `repo` whose git may be asked, the train's own project's first, each once. */
async function checkouts(service: Service, team: string, repo: string): Promise<Checkout[]> {
  return await service.db.transaction(team, async (tx) => {
    const owner = (await records.train(tx, repo))?.projectRef;
    const out = new Map<string, Checkout>();
    for (const r of [...(owner ? [owner] : []), ...(await repos.withKey(tx, repoKeyOf(repo.toLowerCase())))]) {
      const at = await checkoutOf(tx, repo, r);
      const key = `${at.machineId}/${at.projectId}`;
      if (!out.has(key)) out.set(key, await checkoutAt(tx, at));
    }
    return [...out.values()];
  });
}

const takesNoWork = (at: Checkout) => `${at.machineName}, where the repo's checkout is, takes no agent work`;

/** One command in the checkout: what it ended with. `Away` when the machine's link isn't there. */
async function nodeRun(service: Service, team: string, at: Checkout & { root: string }, argv: string[], seconds: number, token?: string): Promise<NodeRun> {
  try {
    const out = await cmdCheck(service, team, at.machineId, { cwd: at.root, argv, timeoutSec: seconds, ...(token === undefined ? {} : { token }) });
    return { outputTail: out.outputTail ?? "", ...(typeof out.exitCode === "number" && !out.timedOut ? { exitCode: out.exitCode } : {}) };
  } catch (error) {
    if (error instanceof NodeCommandError && (error.reason === "offline" || error.reason === "lost")) throw new Away(error.message);
    throw error;
  }
}

/** What a rebase in a checkout is of: the PR's branch at `head`, onto `base`. */
export type Rebase = { repo: string; base: string; branch: string; head: string; title: string; config: Regenerate; token?: string };

/**
 * Fetch, the script and push, each on the checkout's machine: the pushed head, or why not (thrown). `unpushed`, given
 * the script's commit, throws where it isn't one to push, or gives true where it is the head already.
 */
export async function rebaseIn(service: Service, team: string, at: Checkout, r: Rebase, unpushed: (sha: string) => boolean): Promise<string> {
  const { root } = at;
  if (root === undefined) throw new Error("the repo's checkout is gone");
  // A machine that takes no agent work runs no team's script (the hub's `nodeRun`, its words).
  if (!at.agents) throw new Error(takesNoWork(at));
  const { base, branch, head, config, token } = r;
  const go = (argv: string[], seconds: number, login?: string) => nodeRun(service, team, { ...at, root }, argv, seconds, login);
  const fetch = ["git", "fetch", "-q", "--no-tags", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`, `+refs/heads/${branch}:refs/remotes/origin/${branch}`];
  let ran = await go(fetch, GIT_TIMEOUT_SEC, token);
  if (ran.exitCode !== 0) throw new Error(`fetching from origin failed: ${said(ran)}`);
  ran = await go(scriptArgv(r.repo, base, head, r.title, config), timeoutSec(config));
  const outcome = said(ran);
  let sha: string;
  if (ran.exitCode === 0) {
    const s = outcome.startsWith("done ") ? outcome.slice(5).trim() : "";
    if (!(s.length >= 40 && /^[0-9a-fA-F]+$/.test(s))) throw new Error(`it ended without a commit: ${outcome}`);
    sha = s.toLowerCase();
  } else if (ran.exitCode === REFUSED) throw outcome.startsWith("it conflicts with ") ? new Conflicts(outcome) : new Error(outcome);
  else if (ran.exitCode !== undefined) throw new Error(`it failed (exit ${ran.exitCode}): ${outcome}`);
  else throw new Error(`it did not finish within ${timeoutSec(config) / 60} min: ${outcome}`);
  if (unpushed(sha)) return sha;
  const push = ["git", "push", "-q", `--force-with-lease=refs/heads/${branch}:${head}`, "origin", `${sha}:refs/heads/${branch}`];
  ran = await go(push, GIT_TIMEOUT_SEC, token);
  if (ran.exitCode !== 0) throw new Error(`pushing to the PR failed: ${said(ran)}`);
  return sha;
}

/** No generated files and no commands: the PR's own commits on its base (the hub's `PLAIN`). */
const PLAIN: Regenerate = { generated: [], run: [] };

/**
 * For a host that can't rebase: the PR's branch, `head`, rebased onto `base`, at `tip`, by git in the first checkout
 * whose machine is there, and pushed over that head alone. The new head, or `head` where git left nothing to change.
 * Two runs that overlap (a step's whose lease lapsed) end as one: the later push finds another head and is refused.
 */
export async function rebaseByGit(service: Service, team: string, r: Omit<Rebase, "config" | "token">, tip: string): Promise<string> {
  let away = new Error("no machine has a checkout of it");
  for (const at of await checkouts(service, team, r.repo)) {
    const token = await access(service).hosts.gitToken?.(service, team, r.repo, at.machineId);
    try {
      return await rebaseIn(service, team, at, { ...r, config: PLAIN, ...(token === undefined ? {} : { token }) }, (sha) => {
        if (sha === tip) throw new Error(`${r.base} already has all its changes, so nothing of it is left to merge`);
        return sha === r.head;
      });
    } catch (error) {
      if (!(error instanceof Away)) throw error;
      away = new Error(`${at.machineName}, where the repo's checkout is, is offline`);
    }
  }
  throw away;
}

/**
 * The whole diff of commit `sha`, against its merge base with `from` or its first parent without one, from the first
 * checkout that has it. Thrown, with why the last one didn't, where none does: never a part of it.
 */
export async function gitDiff(service: Service, team: string, repo: string, sha: string, from?: string): Promise<string> {
  let why = "no machine has a checkout of it";
  for (const at of await checkouts(service, team, repo)) {
    try {
      if (!at.agents) throw new Error(takesNoWork(at));
      const link = await service.db.transaction(team, (tx) => machineLink(tx, at.machineId));
      const where = `${at.machineName}, where the repo's checkout is,`;
      if (!link?.linked) throw new Error(`${where} is offline`);
      if (!link.capabilities.includes(CAP_COMMIT_DIFF)) throw new Error(`${where} needs an update of fleetd to read it`);
      // Only read: the diff's token can't push.
      const token = await access(service).hosts.gitToken?.(service, team, repo, at.machineId, { read: true });
      const call = { op: "commit_diff" as const, projectId: at.projectId, sha, ...(from === undefined ? {} : { from }), ...(token === undefined ? {} : { token }) };
      const out = await HOSTS.read(service, team, at.machineId, call, DIFF_WAIT_SEC);
      if (out.kind === "commit_diff") return out.diff;
      throw new Error(`${at.machineName} sent no diff`);
    } catch (error) {
      why = error instanceof Error ? error.message : String(error);
    }
  }
  throw new Error(`the whole diff of ${repo}@${short(sha)} can't be read from the repo's checkout: ${why}`);
}
