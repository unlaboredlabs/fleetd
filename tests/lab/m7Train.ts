// Shared checkout and namespace helpers for the lab repo unlaboredlabs/fleetd-lab (used by demoFanout.ts).
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type Body, LAB, type Lab, scrubbedEnv, SLOT } from "./harness.ts";

const MACHINE = "lab-a";
// One lab repo for every slot; each slot runs the train in parallel in its own branch namespace: its base
// `<namespace>/main` and its task branches `<namespace>/fleetd/…`. FLEETD_LAB_REPO and FLEETD_LAB_NAMESPACE
// override; tests/lab/labRepo.ts sets the repo up and clones it.
export const REPO = process.env.FLEETD_LAB_REPO ?? "unlaboredlabs/fleetd-lab";
export const NAMESPACE = process.env.FLEETD_LAB_NAMESPACE ?? `slot/${SLOT}`;
if (!/^slot\/\d$/u.test(NAMESPACE)) throw new Error(`FLEETD_LAB_NAMESPACE must be slot/<n>, got ${NAMESPACE}`);
export const BASE = `${NAMESPACE}/main`;
export const BRANCH_PREFIX = `${NAMESPACE}/fleetd/`;
/** The tag a namespace's main is reset to after each run. */
const SEED = "seed";
export const CLONE = path.join(LAB, "lab-repo");
// Kept untracked (.git/info/exclude): the hub reads it from the checkout, and nothing but the train lands on main.
const POLICY = `
`;

const run = (cmd: string, args: ReadonlyArray<string>, cwd = CLONE) =>
  execFileSync(cmd, args, { cwd, env: scrubbedEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
export const git = (...args: Array<string>) => run("git", args);
// Outside the clone, so `--delete-branch` deletes only the remote branch, never a task's checked-out local one.
export const gh = (...args: Array<string>) => run("gh", args, LAB);
const ghJson = <A = Body>(...args: Array<string>): A => JSON.parse(gh(...args)) as A;

/**
 * A run holds its namespace through the branch `lease/<namespace>` on a commit whose message says until when. A branch,
 * not a tag: GitHub moves a branch without force only as a fast-forward, which makes the takeover a compare-and-swap.
 */
const LEASE_REF = `heads/lease/${NAMESPACE}`;
const LEASE_MS = 4 * 60 * 60_000;
let lease: string | undefined;

/**
 * Takes this run's lease on the namespace, once per run, or stops: creating the lease branch is atomic, so a second
 * run on a busy namespace (another worktree, another machine) refuses instead of mixing its PRs into this one's. An
 * expired lease (a run killed before its cleanup) is taken over by compare-and-swap: the new lease commit's parent is
 * the expired one, and the branch moves only as a fast-forward, so of two runs taking over the same lease one wins.
 * Released when the process exits. Not renewed: a run longer than LEASE_MS may lose it.
 */
const leaseNamespace = () => {
  if (lease !== undefined) return;
  const tree = ghJson("api", `repos/${REPO}/commits/${SEED}`).commit.tree.sha as string;
  const commit = (parent?: string) => {
    const message = `lab lease ${NAMESPACE} run ${randomUUID()} until ${new Date(Date.now() + LEASE_MS).toISOString()}`;
    const args = ["api", "-X", "POST", `repos/${REPO}/git/commits`, "-f", `message=${message}`, "-f", `tree=${tree}`];
    if (parent !== undefined) args.push("-f", `parents[]=${parent}`);
    return ghJson(...args).sha as string;
  };
  const api = (...args: Array<string>) => spawnSync("gh", ["api", ...args, "--silent"], { cwd: LAB, env: scrubbedEnv(), encoding: "utf8" });
  const take = (sha: string) => {
    lease = sha;
    process.once("exit", releaseNamespace);
  };
  const fresh = commit();
  const created = api("-X", "POST", `repos/${REPO}/git/refs`, "-f", `ref=refs/${LEASE_REF}`, "-f", `sha=${fresh}`);
  if (created.status === 0) return take(fresh);
  if (!/already exists|HTTP 422/u.test(created.stderr)) throw new Error(`leasing ${NAMESPACE}: ${created.stderr.trim()}`);
  const held = ghJson("api", `repos/${REPO}/git/ref/${LEASE_REF}`).object.sha as string;
  const holder = ghJson("api", `repos/${REPO}/git/commits/${held}`).message as string;
  const busy = () =>
    new Error(`${NAMESPACE} on ${REPO} is in use (${holder}); pick another FLEETD_LAB_SLOT, or if no run holds it: gh api -X DELETE repos/${REPO}/git/refs/${LEASE_REF}`);
  if (!(Date.parse(/ until (\S+)$/u.exec(holder)?.[1] ?? "") < Date.now())) throw busy();
  const next = commit(held);
  const moved = api("-X", "PATCH", `repos/${REPO}/git/refs/${LEASE_REF}`, "-f", `sha=${next}`, "-F", "force=false");
  if (moved.status !== 0) throw busy();
  take(next);
};

/** Drops this run's lease, unless another run has since taken over an expired one. */
const releaseNamespace = () => {
  const held = spawnSync("gh", ["api", `repos/${REPO}/git/ref/${LEASE_REF}`, "--jq", ".object.sha"], { cwd: LAB, env: scrubbedEnv(), encoding: "utf8" });
  if (held.status === 0 && held.stdout.trim() === lease) spawnSync("gh", ["api", "-X", "DELETE", `repos/${REPO}/git/refs/${LEASE_REF}`], { cwd: LAB, env: scrubbedEnv() });
};

/** Points the namespace's main at the seed tag: moved when it `exists`, else created. */
const seedBase = (exists: boolean) => {
  const seed = ghJson("api", `repos/${REPO}/commits/${SEED}`).sha as string;
  if (exists) gh("api", "-X", "PATCH", `repos/${REPO}/git/refs/heads/${BASE}`, "-f", `sha=${seed}`, "-F", "force=true", "--silent");
  else gh("api", "-X", "POST", `repos/${REPO}/git/refs`, "-f", `ref=refs/heads/${BASE}`, "-f", `sha=${seed}`, "--silent");
};

/**
 * The lab clone on the namespace's main at origin, without task worktrees or branches from an earlier run, and with the
 * policy file, whose `branchPrefix` keeps task branches in the namespace. origin/HEAD names the base, as the node reads
 * a project's base branch from it.
 */
export const prepareCheckout = (policy = POLICY) => {
  leaseNamespace();
  if (spawnSync("git", ["ls-remote", "--exit-code", "origin", `refs/heads/${BASE}`], { cwd: CLONE, env: scrubbedEnv() }).status !== 0) seedBase(false);
  git("fetch", "-q", "--prune", "origin");
  // An earlier run's machine homes, and the task worktrees in them, are gone; git forgets those first.
  // (The node locks its worktrees, so a prune keeps those and they go by a double-forced remove.)
  git("worktree", "prune");
  for (const entry of git("worktree", "list", "--porcelain").split("\n\n")) {
    const wt = /^worktree (.+)$/mu.exec(entry)?.[1];
    if (wt !== undefined && entry.includes(`\nbranch refs/heads/${BRANCH_PREFIX}`)) git("worktree", "remove", "--force", "--force", wt);
  }
  git("worktree", "prune");
  git("checkout", "-q", "--force", "-B", BASE, `origin/${BASE}`);
  git("remote", "set-head", "origin", BASE);
  for (const branch of git("branch", "--list", `${NAMESPACE}/*`, "--format=%(refname:short)").split("\n").filter((b) => b !== "" && b !== BASE)) git("branch", "-D", branch);
  const exclude = path.join(CLONE, ".git/info/exclude");
  if (!fs.readFileSync(exclude, "utf8").includes(".fleetd/")) fs.appendFileSync(exclude, "\n.fleetd/\n");
  fs.mkdirSync(path.join(CLONE, ".fleetd"), { recursive: true });
  fs.writeFileSync(path.join(CLONE, ".fleetd/policy.yaml"), `${policy}branchPrefix: ${BRANCH_PREFIX}\n`);
};

/** The lab clone is a clone of REPO, else the scenario stops with how to make one. */
export const checkClone = (check: Lab["check"]) => {
  const setup = `node tests/lab/labRepo.ts --repo ${REPO} --clone ${CLONE}`;
  check(fs.existsSync(path.join(CLONE, ".git")), `${CLONE} is a clone of ${REPO} (run ${setup})`);
  const origin = git("remote", "get-url", "origin");
  check(origin.replace(/\.git$/u, "").endsWith(REPO), `${CLONE} is a clone of ${origin}, not ${REPO} (move it aside and run ${setup})`);
};

/** Removes lab-a's lab repo project if one is registered, so scenarios that take lab-a's project find repo-a. */
export const removeLabRepoProject = async (lab: Pick<Lab, "callTool">) => {
  const listed = (await lab.callTool("project_get", { machineId: MACHINE })).body.projects as Array<Body>;
  for (const p of listed.filter((p) => p.workspaceRoot === CLONE)) {
    const removed = await lab.callTool("project_remove", { machineId: MACHINE, projectId: p.projectId });
    if (removed.isError) throw new Error(`project_remove ${p.projectId}: ${JSON.stringify(removed.body)}`);
  }
};
