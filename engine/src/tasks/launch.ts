// A task's launch on its machine (the hub's hub/tasks/index.ts `launch` and hub/tasks/ports.ts `launch`), and the
// team's linked machines as a start needs them (`Machines`, ./tasks.ts): what was a stand-in until the node link.
//
// What guards a launch on the hub, and what does here:
// - Its one lock and `starting`, so a task is launched by one caller. Here the start's lease (./tasks.ts) lets one
//   instance launch at a time, and the node does the rest: the launch's request id is the task's and its attempt's,
//   the session's id derives from it (./executor/sessions.ts), and a node asked for a session it has answers with
//   that one. An instance that launches a task another died launching, or whose lease ran out under a slow machine,
//   names the same thread.
// - Nothing else of a launch is in the hub's memory: it reads rows and asks the machine, as here. The machine is
//   asked with no transaction held, whichever instance holds its socket.
//
// A task whose run died is not launched again: it goes on in its thread (./resume.ts). But one whose thread can't
// go on is, in a fresh thread that takes the earlier one's worktree over, with a handoff after its brief
// (./handoff.ts): that launch is its attempt's, as any other.
//
// What a launch reads in other areas is `seams`. The setup commands and the checkout's policy file are the projects
// area's, the order's GitHub token is GitHub's, its Claude account and whose 1Password token it falls back on the
// vault's; where one isn't given, the hub's own fallback holds: no memory, no cited decisions.
import type { ClaudeAccount, Decision, ModelChip, PersonId, ProjectRef, Task, WorktreeSetup } from "fleetd/contracts";
import { doneWhenText } from "fleetd/hub/leads/digest";
import { NodeCommandError } from "fleetd/hub/link/commands";
import { portError, StartError, requestId, workspaceOf } from "fleetd/hub/tasks/launch";
import { agentBrief } from "fleetd/hub/leads/steps_text";
import { CHECKER_TOOLS, stepsPart } from "fleetd/hub/reviews/screens_rules";
import { HELPER_TOOLS } from "fleetd/hub/tasks/cheap_rules";
import { branchFor, briefText, DEFAULT_BRANCH_PREFIX, renderTaskPrompt } from "fleetd/hub/tasks/render";
import type { Board, Grant } from "fleetd/hub/slots/board";
import { ToolError } from "fleetd/shared/errors";
import { modelAccountKey as keyOf } from "fleetd/hub/claude_accounts/setup";
import { repoOfKey } from "fleetd/shared/git_host";
import { isConnectionModel } from "fleetd/shared/connections";
import { isProvider, ownMachineWait, RUNNER_ID } from "fleetd/shared/sandbox";
import { CAP_ACCOUNT_SLOTS, CAP_DETACHED, CAP_EXACT_MODEL, CAP_REPO_ACCESS, CAP_USAGE_TAGS, CAP_WORKTREE_SETUP } from "fleetd/shared/node_link";
import { accessOf, type RepoAccess } from "fleetd/shared/repo_access";
import type { McpSessionConfig, SessionWorkspace } from "fleetd/shared/sessions";
import { jsPrefix } from "fleetd/shared/text";
import { numberOf, perInstance, type Service, type Tx } from "../area.ts";
import { taskMemory } from "../artifacts/memory.ts";
import { deliverAtLaunch } from "../github/index.ts";
import { prompts } from "../leads/prompts.ts";
import { howLands } from "../train/how_lands.ts";
import { agentRepo, gitTools } from "fleetd/shared/git_agent";
import { requireOrderAccount } from "../leads/requester.ts";
import { nowhereYet } from "../leads/place.ts";
import { worksIn } from "../leads/runs_on.ts";
import { homeOnly, outsideHome } from "../machines/own.ts";
import { machineLink } from "../link/rows.ts";
import { lacking as nodeLacks } from "../machines/node_requires.ts";
import { toHosted } from "../mcp_servers/hosted.ts";
import { spillsOffline } from "../machines/own_runners.ts";
import { offerTo } from "../machines/node_update.ts";
import { proofSteps, workstreamGet } from "../orders/workstreams.ts";
import { noteFirst } from "../plugs.ts";
import { computerSoon, goesThere, hostedRefusal, sentOn, spills, takesTask, waitWords } from "../plugs/tasks.ts";
import { connectionRefusal, endpointKey } from "../projects/connections.ts";
import { servedModels } from "../projects/models.ts";
import { branchPrefix } from "../projects/policy.ts";
import { setupIn, usageTagsEnabled } from "../projects/settings.ts";
import { cheapHelpersOn, folderReader, projectAt, projectGet, repos } from "../projects/store.ts";
import { anyTrain } from "../train/any_host.ts";
import { writerWithoutCi } from "../train/no_ci.ts";
import { assignment } from "../train/plan.ts";
import { openFor, parsePrUrl } from "../train/records.ts";
import { accountOf, startWaits, stoppedOn } from "../vault/account_stop.ts";
import { forTask, isRefusal, taskAccountKey } from "../vault/claude_accounts.ts";
import { waitsFor as signedOutWaits } from "./signed_out.ts";
import { forTask as modelForTask, taskAccountKey as modelAccountKey } from "../vault/model_accounts.ts";
import { forTask as onepasswordForTask } from "../vault/onepassword.ts";
import { executors, READ_TIMEOUT_MS } from "./executor/index.ts";
import { found, launch, readOr } from "./executor/sessions.ts";
import * as store from "./executor/store.ts";
import { follower } from "./follow.ts";
import { ready } from "./handoff.ts";
import { offClaude, providerOf, taskModel } from "./model_provider.ts";
import { refusedWaits, resumeRun, resumeTask, within } from "./resume.ts";
import { reviewHeld, reviewNeeds, reviewWait, runnerNeeds } from "./review_places.ts";
import type { HeldSteer } from "./steers.ts";
import { type Launched, type LaunchMessages, launchMessages, type Machines, Offline, tasks, Waits } from "./tasks.ts";
import { HOSTED, placeOf, sizeOf } from "./slots.ts";
import { held, waitingOnLimit } from "./usage/usage.ts";
import { writerMatches } from "./work/index.ts";
import { sharedByAll } from "../seeing.ts";
import { byBot, viewing } from "../viewer.ts";

/** What a task's launch reads in other areas. */
export type Seams = {
  /** The train's test rules for a writer's repo, when known by launch. */
  train: ReturnType<typeof anyTrain>;
  /**
   * The branch prefix of the checkout's policy file, read on its machine with no transaction held; thrown as a
   * ToolError for a file that is broken or was not read. Projects.
   */
  branchPrefix?(service: Service, team: string, checkout: ProjectRef, launching: boolean): Promise<string | undefined>;
  /** What an agent's brief carries of memory: its order's starter's (when active) and the bot's. Memory. */
  memory?: typeof taskMemory;
  /** The decisions `text` (the task's brief) names by id or key. Decisions. */
  cited?(tx: Tx, r: ProjectRef, text: string): Promise<Decision[]>;
  /** The commands a new worktree of the project's repo is set up with. Projects. */
  setup?(tx: Tx, r: ProjectRef, repoId: string | undefined): Promise<WorktreeSetup | undefined>;
  /** The Claude account the order's agents run on, on that machine; or why they have none. Vault. */
  claudeAccount?(tx: Tx, r: ProjectRef, orderId: string, machineId: string): Promise<ClaudeAccount | { message: string; fix: string } | undefined>;
  /** The key of the Claude account the order's agents run on, on that machine: whose usage pause holds them. Vault. */
  claudeAccountKey?(tx: Tx, r: ProjectRef, orderId: string, machineId: string): Promise<string | undefined>;
  /** The person whose 1Password token the order's agents fall back on, when that machine holds it. Vault. */
  onepassword?(tx: Tx, r: ProjectRef, orderId: string, machineId: string): Promise<PersonId | undefined>;
  /**
   * Hands the order's GitHub token of `access` to the checkout before its agent starts, with no transaction held; a
   * text back goes after the prompt. GitHub.
   */
  githubToken?(service: Service, team: string, r: ProjectRef, orderId: string, repoId: string | undefined, writer: boolean, on: ProjectRef, access: RepoAccess): Promise<string | undefined>;
};

export const seams = perInstance((): Seams => ({ train: anyTrain(), branchPrefix, memory: taskMemory, setup: setupIn, claudeAccount: forTask, claudeAccountKey: taskAccountKey, onepassword: (tx, _r, order, machine) => onepasswordForTask(tx, order, machine), githubToken: deliverAtLaunch }));

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/**
 * The node checkout a task works in: its repo's when that is one of the project's others, else the project's own
 * directory. `home`: for one the board placed on fleetd's computers, the checkout on its bot's computer its work is
 * bound to. `path`: its folder, where that isn't the project's.
 */
async function checkoutOf(tx: Tx, task: Task): Promise<{ checkout: ProjectRef; path?: string; repo?: string; home?: ProjectRef }> {
  const r = task.projectRef;
  const found = task.repoId === undefined ? undefined : await repos.get(tx, task.repoId);
  if (task.repoId !== undefined && (!found || !same(found.project, r))) throw new StartError(false, `its repo ${task.repoId} was removed from the bot`);
  const home = found && !same(found.repo.checkout, r) ? found.repo.checkout : r;
  const repo = found && !same(found.repo.checkout, r) ? { repo: found.repo.name } : {};
  // An agent of a bot on the team's own computer that the board placed on fleetd's computers runs on the team's
  // `hosted` machine under its checkout's id, as a node runs it: its bot's, or its other repo's. Its box clones that
  // checkout's GitHub repo, and the order's token goes to it there.
  if (await spilled(tx, task)) return { checkout: { machineId: RUNNER_ID, projectId: home.projectId }, ...repo, home };
  return { ...(task.placement === "hosted" ? { checkout: home } : await worksIn(tx, r, home, task.threadRef?.machineId)), ...repo };
}

/** Whether the task's held slot is on fleetd's computers while its bot lives on a computer of the team's, only where
 * the team's agents spill. */
async function spilled(tx: Tx, task: Task): Promise<boolean> {
  if (task.projectRef.machineId === RUNNER_ID) return false;
  const place = await placeOf(tx, task.taskId);
  return place !== undefined && isProvider(place) && (await spills(tx));
}

/** The lead of a bot with no computer of its own moved while an agent of it started, which was checked for where the
 * lead was and has its slot there: the queue starts it again where the lead is now. */
const leadMoved = () => new Waits("its bot's lead just moved to another computer, so it starts there next");

/**
 * Why a writer doesn't start in a bot with no branch to work from (no repo, or no commit in its folder yet). `repos`:
 * the bot's repos, when it has some but the writer was put in its folder: it is told to name one.
 */
export const NO_BRANCH = (bot: string, repos: string[] = []) =>
  repos.length > 0
    ? `a writing agent works on a branch, and ${bot}'s own folder has no commit yet: spawn it with repo, one of ${repos.join(", ")}, or start a read-only agent, which needs none`
    : `a writing agent works on a branch of its bot's repo, and ${bot} has no repo with a commit yet: add a repo to the bot in its settings (or make a first commit in its folder), or start a read-only agent, which needs none`;

/** A piece asked at once with others: its value, or what it threw. */
function take<T>(settled: PromiseSettledResult<T>): T {
  if (settled.status === "rejected") throw settled.reason;
  return settled.value;
}

/**
 * Whether `m` would refuse to start `task` as a new agent for what it lacks: its model's runner or endpoint key, its
 * account, or what its node is too old for. What `launchTask` and its session's launch refuse for, asked before an agent
 * that waits elsewhere goes there (src/plugs/tasks.ts `goHome`), as a refused start ends it.
 */
export async function refusedAt(tx: Tx, task: Task, m: string): Promise<boolean> {
  const link = await machineLink(tx, m);
  if (!link?.linked) return true;
  const [chip] = await tx`select 1 from tasks where n = ${numberOf("T", task.taskId)} and model_chip is not null`;
  if (chip && nodeLacks(CAP_EXACT_MODEL, link)) return true;
  if ((await usageTagsEnabled(tx, task.projectRef)) && nodeLacks(CAP_USAGE_TAGS, link)) return true;
  const model = await taskModel(tx, task);
  if (model !== undefined && runnerNeeds(model, link)) return true;
  if (isConnectionModel(model)) return (await connectionRefusal(tx, model, m)) !== undefined;
  const provider = await providerOf(tx, task);
  const account = provider ? await modelForTask(tx, provider, task.workstreamId, m) : await forTask(tx, task.projectRef, task.workstreamId, m);
  if (!account) return false;
  return "message" in account || (account.kind === "person" && account.accountId !== undefined && !link.capabilities.includes(CAP_ACCOUNT_SLOTS));
}

/** A launch's pieces, in the order its line says them. */
const PIECES = ["reads", "MCP keys", "branch prefix", "default branch", "GitHub token", "session"];

/** Milliseconds, whole, for a log line. */
const ms = (t: number) => Math.round(t);

/**
 * Starts the task's thread on its machine: the thread, its branch, and where the branch started. `handoff`: a fresh
 * restart, which takes over the task's thread and its worktree, and whose agent gets the handoff after its brief.
 * `on`: the computer its start was checked for and its slot taken on.
 */
async function launchTask(service: Service, team: string, task: Task, holder: string, on: string, handoff?: string, steer?: HeldSteer, hasBrief?: boolean): Promise<Launched> {
  const { db, clock } = service;
  const filled = seams(service);
  const r = task.projectRef;
  const write = task.kind === "write";
  const gone = (p: ProjectRef) => new StartError(false, `No bot ${p.projectId} on machine ${p.machineId}.`);
  // How long each piece took, for the launch's one line.
  const began = performance.now();
  const took = new Map<string, number>();
  const timed = async <T>(what: string, work: () => Promise<T>): Promise<T> => {
    const from = performance.now();
    try {
      return await work();
    } finally {
      took.set(what, performance.now() - from);
    }
  };
  const reviewChoices = task.kind === "review" && !task.screens ? await servedModels(service, team, { checked: true }) : undefined;
  const got = await timed("reads", () => db.transaction(team, async (tx) => {
    // Its worktree, branch and setup are its repo's: the work runs in the repo's checkout.
    const { checkout, path, repo, home } = await checkoutOf(tx, task);
    const nowhere = ownMachineWait(task, checkout.machineId);
    if (nowhere) throw new Waits(nowhere);
    if (r.machineId === RUNNER_ID && checkout.machineId !== on) throw leadMoved();
    if (await outsideHome(tx, r, checkout.machineId)) throw new Waits(homeOnly(r));
    if (task.placement === "hosted" && checkout.machineId !== RUNNER_ID) throw new Waits("Waiting for a slot on fleetd's computers.");
    const project = await projectGet(tx, r);
    if (!project) throw gone(r);
    // A spilled agent's checkout is in a box of the `hosted` machine: no bot of that machine's.
    const spill = home !== undefined;
    const at = same(checkout, r) || spill ? project : path !== undefined ? { workspaceRoot: path } : await projectGet(tx, checkout);
    if (!at) throw gone(checkout);
    const m = checkout.machineId;
    const order = await workstreamGet(tx, task.workstreamId);
    if (order) await requireOrderAccount(tx, order);
    const wait = await reviewWait(tx, task, home?.machineId ?? m, m);
    if (wait) throw new Waits(wait);
    const [link] = await tx<{ capabilities: string[] | null; chip: ModelChip | null }[]>`
      select machine_links.capabilities, tasks.model_chip::jsonb as chip from tasks
      left join machine_links on machine_links.machine_id = ${m} where tasks.n = ${numberOf("T", task.taskId)}`;
    // Its hidden steps never reach an agent (the hub's leads/steps.ts).
    const stored = order?.brief;
    const brief = stored ? agentBrief(stored) : undefined;
    // Its order's starter's Claude account: refused when they have none here. An agent on Antigravity's or OpenAI's
    // model runs on that provider's account instead, which its launch picks (./executor/sessions.ts); one on an added
    // endpoint on that endpoint's key, refused when it is gone.
    const model = await taskModel(tx, task);
    const refused = await connectionRefusal(tx, model, m);
    if (refused) throw new StartError(false, `${refused.message} ${refused.fix}`);
    const account = offClaude(model) ? undefined : await filled.claudeAccount?.(tx, r, task.workstreamId, m);
    // Refused only because the machine's link went since the start's check: the task waits for it.
    if (account && "message" in account) throw new StartError(!(await machineLink(tx, m))?.linked, `${account.message} ${account.fix}`);
    const pr = task.pr !== undefined ? parsePrUrl(task.pr) : undefined;
    // Queueing, spill and restart must not silently change a gate review's model, effort or checkout.
    const list = write ? await repos.of(tx, r) : [];
    const assigned = agentRepo(list, task);
    const review = reviewChoices ? await assignment(tx, task, m, reviewChoices) : undefined;
    return {
      // A replacement session must keep the original hand-in's backup pause even after a settings flip.
      submitted: assigned && task.branch && (await tx`select 1 from own_changes where repo = ${assigned.toLowerCase()} and branch = ${task.branch} limit 1`).length > 0,
      git: assigned && await howLands(tx, assigned) === "fleetd" ? "fleetd" as const : gitTools(list, task),
      personal: order?.startedBy ? order : undefined,
      checkout,
      folder: m === RUNNER_ID && await folderReader(tx, task),
      repo,
      title: project.title,
      // A writer put in the bot's folder is told the bot's repos when that folder has no commit.
      repoNames: write && task.repoId === undefined ? await readOr(tx, `tasks: the bot's repos were not read (${task.taskId})`, async () => (await repos.of(tx, r)).map((x) => x.name), []) : [],
      workspaceRoot: at.workspaceRoot,
      asks: spill ? checkout.projectId : ((await projectAt(tx, m, at.workspaceRoot)) ?? checkout.projectId),
      // Its rules are its checkout's, on the bot's own computer.
      rules: home ?? checkout,
      capabilities: link?.capabilities ?? [],
      chip: link?.chip,
      brief,
      set: await prompts(tx).current(r),
      work: write ? await readOr(tx, `tasks: work elsewhere not read (${task.taskId})`, () => writerMatches(tx, clock, task), undefined) : undefined,
      // Every agent (writers, reviewers, readers; not screen checks) gets its order starter's user memory and the bot's MEMORY.md.
      memory: !task.screens
        ? await readOr(tx, "tasks: memory not read for the brief", async () => (await filled.memory?.(tx, r, order?.startedBy?.personId, task.helperOf === undefined)) ?? { text: "" }, { text: "" })
        : { text: "" },
      // Unread, the prompt goes without them: the agent can still search.
      decisions: brief && !task.screens ? await readOr(tx, "the brief's decisions were not read", async () => (await filled.cited?.(tx, r, briefText(brief))) ?? [], []) : [],
      // A check on screens reads its order's steps, hidden ones too, and nothing else of it (the hub's tasks/index.ts).
      steps: task.screens ? await readOr(tx, `tasks: the order's user steps were not read (${task.taskId})`, () => proofSteps(tx, task.workstreamId), null) : null,
      setup: await readOr(tx, `tasks: the setup commands were not read (${task.taskId})`, async () => filled.setup?.(tx, r, task.repoId), undefined),
      // The head the merge train has for the PR: a node with that commit asks no remote.
      review,
      model,
      // What the machine is offered, for a review it can't run yet.
      offer: review ? await offerTo(tx, m, service) : undefined,
      head: review?.headSha ?? (pr ? await readOr(tx, `tasks: the PR's head was not read (${task.taskId})`, async () => (await openFor(tx, pr.repo, pr.number))?.headSha, undefined) : undefined),
      ...(account ? { account } : {}),
      // Unread, its sessions fill logins with their project's own token alone.
      onepassword: await readOr(tx, `tasks: the 1Password token's person was not read (${task.taskId})`, async () => filled.onepassword?.(tx, r, task.workstreamId, m), undefined),
      // Where the slot board placed it: the machine's own slots, or a hosted provider's box.
      place: await placeOf(tx, task.taskId),
      size: m === RUNNER_ID ? await sizeOf(tx, task.taskId) : undefined,
      spill,
      // Its bot has no computer of its own, and it runs where the bot's lead does (`worksIn`).
      away: path !== undefined,
      // A writer whose bot's cheap helpers are on is told when to start one (./helpers.ts).
      helpers: write && task.helperOf === undefined && (await readOr(tx, `tasks: the cheap-helpers switch was not read (${task.taskId})`, () => cheapHelpersOn(tx, r), false)),
    };
  }));
  const { checkout, repo, brief, set } = got;
  const m = checkout.machineId;
  const can = (cap: string) => got.capabilities.includes(cap);
  // An assigned review runs where the node keeps its exact model and effort, on a detached checkout of the PR head, and
  // an OpenAI one on Codex (../machines/node_requires.json). Reconnect retries this very task. No reviewer replacement,
  // paid turn or spent failure attempt: refused later, at the node's call, the review would fail.
  // Told by the one the newest build brings, as an update short of it leaves the review waiting still.
  const lacks = got.review && reviewNeeds(got.review.model, got);
  if (lacks) throw new Waits(reviewHeld(m, lacks, got.offer));
  // An agent going to fleetd's computers has its computer begun now, at its size, while the rest is asked below: its
  // start takes it.
  if (m === RUNNER_ID && !task.fresh) {
    const model = got.review?.model ?? got.model;
    computerSoon(service, team, checkout.projectId, got.size, { orderId: task.workstreamId, ...(model === undefined ? {} : { model }) });
  }
  // What the launch asks elsewhere is asked at once, each on its own: the bot's MCP servers' keys, the branch prefix,
  // the default branch and the order's GitHub token. They are taken in the order they were asked one after another, so
  // the one refused first in that order is what the start says, and nothing starts until every one is done.
  // A spilled agent gets its bot's MCP servers there (servers that can't run on fleetd's computers stay on its own):
  // their keys go to the hosted machine now, its slot there held, and then are read as its session gets them. Unread,
  // it goes without.
  const asking = performance.now();
  // Start alongside the computer. Give a cold read the hub's three seconds, including time spent
  // on the other launch reads. A later answer still helps the next writer.
  const scope = got.work?.scope;
  const remote = scope && repoOfKey(scope.repoKey);
  const ci = scope && remote ? within(3_000, writerWithoutCi(filled.train, service, team, remote, scope.base)) : undefined;
  const keys = !got.spill ? undefined : timed("MCP keys", async (): Promise<McpSessionConfig | undefined> => {
    await toHosted(service, team).catch((e) => console.warn(`tasks: the bot's MCP servers' keys not brought to fleetd's computers (${task.taskId}): ${(e as Error).message}`));
    await refusedWaits(service, team, task);
    return db.transaction(team, (tx) => readOr(tx, `tasks: the bot's MCP servers were not read (${task.taskId})`, async () => found(service).mcp?.(tx, r, RUNNER_ID), undefined));
  });
  // Its rules are its checkout's. A spilled agent's bot's computer is offline when the bot's lead moved off it
  // (src/leads/failover.ts): its file then as fleetd's computers read it, where its session's tool rules are read too.
  const prefixOf = async (rules: ProjectRef) => await filled.branchPrefix?.(service, team, rules, true);
  const prefixed = timed("branch prefix", () =>
    prefixOf(got.rules).catch((error: unknown) => {
      if (got.spill && error instanceof ToolError && error.code === "machine_offline") return prefixOf(checkout);
      throw error;
    }),
  );
  // A hosted folder copy has no Git history even when the original has a default branch. For repo tasks,
  // each gets its own worktree from the default branch, a writer's on its branch and a reader's
  // detached. A reader still runs in the checkout on a node too old for a detached workspace.
  const detached = can(CAP_DETACHED);
  const based = got.folder || !(write || detached) ? undefined : timed("default branch", async () => {
    const out = await executors(service).launchRead(team, m, { op: "default_branch", projectId: got.asks });
    if (out.kind !== "default_branch") throw new StartError(false, "the node sent no default branch");
    return out.branch;
  });
  // Its order's GitHub token; a writer that can't have its starter's isn't run on the machine's login. A check on screens
  // has no use for it on a team's machine, whose worktree comes from the checkout there (the hub's rule); on fleetd's
  // computers its box clones the repo with the order's token, a reader's, which its four tools (no shell) never reach.
  // An agent that only reads or reviews gets a token that can only read, where its machine keeps the two apart.
  const access: RepoAccess = can(CAP_REPO_ACCESS) ? accessOf(task.kind) : "write";
  const token = task.screens && m !== RUNNER_ID ? undefined : timed("GitHub token", async () => filled.githubToken?.(service, team, r, task.workstreamId, task.repoId, write, checkout, access));
  const asked = await Promise.allSettled([keys, prefixed, based, token]);
  const at = performance.now();
  const [mcp, prefix, baseBranch] = [take(asked[0]), take(asked[1]) ?? DEFAULT_BRANCH_PREFIX, take(asked[2])];
  if (got.review && (baseBranch === undefined || !task.pr || !got.review.headSha)) {
    throw new StartError(false, "An assigned review needs a detached checkout of the PR head. Update the node or check the repository.");
  }
  // In another repo it needs a worktree of its own.
  if (repo !== undefined && baseBranch === undefined) throw new StartError(false, write || detached ? `repo ${repo} has no commits yet` : `update ${m} to run agents in other repos`);
  // A writer works on a branch: a bot with no repo (or a folder with no commit yet) has none to start one from. Said
  // in the person's words, with what to do instead, never exposing an internal box path.
  if (write && baseBranch === undefined) throw new StartError(false, NO_BRANCH(got.title, got.repoNames));
  // A helper runs commands: only in a worktree of its own, never in the bot's checkout, which is the person's.
  if (task.helperOf !== undefined && baseBranch === undefined) throw new StartError(false, `a helper needs a worktree of its own: update ${m}, or give the bot's folder a first commit`);
  let pending: string | undefined;
  if (asked[3].status === "fulfilled") pending = asked[3].value;
  else {
    const error: unknown = asked[3].reason;
    const why = error instanceof Error ? error.message : String(error);
    if (write) {
      const offline = error instanceof NodeCommandError && (error.reason === "offline" || error.reason === "lost");
      throw new StartError(offline, `The order's GitHub token couldn't be handed over: ${why}.`);
    }
    console.warn(`github: no token for the order's agents (${task.workstreamId}): ${why}`);
  }
  const branch = write ? branchFor(prefix, task.taskId, task.title) : undefined;
  const noCi = branch && scope?.base === baseBranch && (await ci)?.(branch);
  // A check on screens gets its standing message and the steps alone: no brief, no rules.
  const rendered = task.screens
    ? { first: `${task.prompt}\n\n${stepsPart(got.steps)}`, system: "" }
    : renderTaskPrompt(set, {
        task,
        projectTitle: got.title,
        ...(got.git && { git: got.git }),
        ...(brief ? { brief, doneWhen: doneWhenText(brief.doneWhen, 2000) } : {}),
        decisions: got.decisions,
        ...(branch !== undefined ? { branch } : {}),
        ...(baseBranch !== undefined ? { baseBranch } : {}),
        elsewhere: got.work?.elsewhere ?? [],
        ...(noCi ? { noCi: true } : {}),
        memory: got.memory.text,
        ...(got.helpers ? { helpers: true } : {}),
      });
  let prompt = rendered.first;
  if (handoff !== undefined) prompt = hasBrief ? handoff : `${prompt}\n\n${handoff}`;
  const from = handoff !== undefined ? task.threadRef?.threadId : undefined;
  let workspace: SessionWorkspace | undefined;
  if (baseBranch !== undefined) {
    workspace = workspaceOf(
      { baseRef: baseBranch, ...(branch !== undefined ? { branch } : {}), ...(task.pr !== undefined ? { pr: task.pr } : {}), ...(from !== undefined ? { from } : {}) },
      () => got.head,
    );
    if (got.submitted && workspace.type === "worktree") workspace.stopAutoPush = true;
  }
  if (pending !== undefined) prompt = `${prompt}\n\n${pending}`;
  let initial: Launched["initial"];
  const parts: string[] = [];
  const { threadId, base } = await timed("session", () => launch(
    service,
    team,
    m,
    {
      projectId: checkout.projectId,
      prompt,
      ...(rendered.system !== "" ? { systemPrompt: rendered.system } : {}),
      profile: task.profile ?? "high",
      runtimeMode: "full-access",
      title: jsPrefix(`${task.taskId}: ${task.title}`, 80),
      // The node's launch is idempotent on the request id, so a launch asked for again returns the same thread.
      clientRequestId: requestId(task, [String(task.attempt)]),
    },
    {
      ...(workspace ? { workspace } : {}),
      ...(steer ? { steer } : {}),
      role: "worker",
      isTask: true,
      took: (part, t) => void parts.push(`${part} ${ms(t)}`),
      // Of a bot with no computer of its own, whose servers and skills are kept under its own id (./executor/sessions.ts `agentMcp`).
      ...(got.away ? { projectRef: r } : {}),
      usageProjectRef: r,
      mcpRole: write ? "writer" : "reviewer",
      ...(access === "read" ? { repoAccess: "read" as const } : {}),
      ...(got.chip ? { chip: got.chip } : {}),
      ...(got.review ? { exactReview: true, model: [got.review.model, got.review.effort], reviewSpeed: got.review.speed } : {}),
      beforeDispatch: () => db.transaction(team, async (tx) => {
        if (await outsideHome(tx, r, m)) throw new Waits(homeOnly(r));
        if (got.away && (await checkoutOf(tx, task)).checkout.machineId !== m) throw leadMoved();
        if (got.personal) await requireOrderAccount(tx, got.personal);
        const [live] = await tx<LaunchMessages[]>`select pending_message as pending, resumed from tasks, leases where n = ${numberOf("T", task.taskId) ?? 0} and state = 'queued' and cancelling is null
          and leases.name = ${`start:${task.taskId}`} and leases.holder = ${holder} for update of tasks, leases`;
        if (!live) throw new StartError(false, "The task is no longer waiting to start.");
        if (task.threadRef) return;
        const { told, steer } = await launchMessages(tx, task, m, live);
        initial = told;
        if (told.carried !== undefined) return { text: told.carried, steer };
      }),
      orderId: task.workstreamId,
      // A new worktree is set up first, by a node that can, with its repo's commands; a check on screens's build after.
      ...(workspace && can(CAP_WORKTREE_SETUP) ? setupWith(got.setup, task.screens?.build) : {}),
      ...(got.account ? { claudeAccount: got.account } : {}),
      ...(got.onepassword !== undefined ? { onepassword: got.onepassword } : {}),
      ...(got.place !== undefined ? { place: got.place } : {}),
      ...(got.size !== undefined ? { size: got.size } : {}),
      ...(m === RUNNER_ID && task.computer ? { computer: task.computer } : {}),
      ...(m === RUNNER_ID && task.fresh ? { fresh: true } : {}),
      ...(mcp !== undefined ? { mcp } : {}),
      // A check on screens works through its desktop alone: no shell, no files, no code. Its app opens on that desktop.
      ...(task.screens ? { onlyTools: CHECKER_TOOLS, desktopStart: task.screens.start } : {}),
      // A helper looks and runs commands, and edits nothing: its node refuses every other tool.
      ...(task.helperOf !== undefined ? { onlyTools: HELPER_TOOLS } : {}),
    },
  ));
  // One line of where the launch's time went: the pieces asked at once, how long they took together, and the session's
  // own parts. It names the team for per-team log filtering.
  console.info(`tasks: ${team}: ${task.taskId} launched in ${ms(performance.now() - began)} ms: ${PIECES.filter((what) => took.has(what)).map((what) => `${what} ${ms(took.get(what) ?? 0)}`).join(", ")} (asked at once: ${ms(at - asking)} ms; session: ${parts.join(", ")})`);
  // Every later message to this thread renders from the texts it starts with. The thread runs either way.
  try {
    const text = [rendered.system, prompt, initial?.carried].filter(Boolean).join("\n\n");
    const personal = got.memory.personal;
    const memoryAt = personal ? rendered.system.lastIndexOf(got.memory.text) : -1;
    const memoryView = personal && memoryAt >= 0
      ? { personId: personal.personId, section: personal.section, offset: memoryAt + got.memory.text.length - personal.trailing - personal.section.length }
      : undefined;
    await db.transaction(team, (tx) => prompts(tx).pin(set, "task", r, threadId, new Date(clock.now()).toISOString(), text, memoryView));
  } catch (error) {
    console.warn(`task prompts not pinned (${task.taskId}): ${error instanceof Error ? error.message : String(error)}`);
  }
  return { threadId, machineId: m, initial, ...(branch !== undefined ? { branch } : {}), ...(base ? { base } : {}) };
}

/** The worktree's setup: its repo's commands, then a check on screens's build (`build`), run in it before its agent. */
export function setupWith(setup: WorktreeSetup | undefined, build: string | undefined): { setup?: WorktreeSetup } {
  if (build === undefined) return setup ? { setup } : {};
  return { setup: { ...setup, commands: [...(setup?.commands ?? []), build] } };
}

/** The key of the account a task's agent runs on, on `machine`: whose usage pause holds it. */
async function accountKeyOf(service: Service, tx: Tx, task: Task, machine: string): Promise<string | undefined> {
  const sent = machine === RUNNER_ID ? await sentOn(tx, task) : undefined;
  if (sent !== undefined) return sent.key;
  return launchKey(tx, task, machine, seams(service).claudeAccountKey);
}

async function launchKey(tx: Tx, task: Pick<Task, "profile" | "workstreamId" | "projectRef">, machine: string, claude: Seams["claudeAccountKey"]) {
  const added = endpointKey(await taskModel(tx, task));
  if (added) return added;
  const provider = await providerOf(tx, task);
  if (provider !== undefined) return modelAccountKey(tx, provider, task.workstreamId, machine);
  return claude?.(tx, task.projectRef, task.workstreamId, machine);
}

export async function sharedLaunchKey(tx: Tx, order: Pick<Task, "projectRef" | "workstreamId">, target: Task | { machineId: string; profile?: string }) {
  const machine = "machineId" in target ? target.machineId : target.placement === "hosted" ? RUNNER_ID : (await checkoutOf(tx, target)).checkout.machineId;
  return launchKey(tx, { projectRef: order.projectRef, workstreamId: order.workstreamId, profile: target.profile }, machine, taskAccountKey);
}

/** Whether another provider than `key`'s would take `task` on `machine` once that one refuses it (./capacity.ts). */
async function anotherProvider(tx: Tx, service: Service, task: Task, machine: string, key: string | undefined): Promise<boolean> {
  // A model picked for it alone is kept.
  if (task.screens || !(await tx`select 1 from tasks where n = ${numberOf("T", task.taskId)!} and model_chip is null`).length) return false;
  for (const provider of ["claude", "openai", "google"] as const) {
    const account = provider === "claude" ? await forTask(tx, task.projectRef, task.workstreamId, machine) : await modelForTask(tx, provider, task.workstreamId, machine);
    if (!account || isRefusal(account)) continue;
    const other = keyOf(provider, account);
    if (accountOf(other)?.provider === accountOf(key)?.provider || (await stoppedOn(tx, other)) || (await held(tx, service.clock, machine, other))) continue;
    return true;
  }
  return false;
}

/**
 * The slot of an agent whose work is on fleetd's computers (`goesThere`), in the board's change: there or not at all,
 * under their limits, never on its bot's computer, whose slots its work isn't in. One that can't
 * have it now leaves no queued claim the board would place elsewhere later, and the task waits to be tried again when
 * a slot frees.
 */
function acquireThere(board: Board, task: Task, acquire: () => Grant): Grant {
  const grant = acquire();
  if (grant.granted && isProvider(board.placeOf(task.taskId) ?? "")) return grant;
  board.release(task.taskId);
  const there = board.hostedState().find((h) => h.provider === HOSTED);
  if (there && there.limit > 0 && there.running >= there.limit) {
    return { granted: false, reason: `its work is on fleetd's computers, and they are full: ${there.running} of ${there.limit} at once` };
  }
  return grant.granted ? { granted: false, reason: "its work is on fleetd's computers, waiting for a slot there" } : grant;
}

/** The team's machines as they are linked to the service, on whichever instance. */
export const linked = (service: Service): Machines => ({
  async runsOn(tx, task) {
    if (task.placement === "hosted") return RUNNER_ID;
    try {
      return (await checkoutOf(tx, task)).checkout.machineId;
    } catch {
      return task.projectRef.machineId;
    }
  },
  nowhere: async (tx, task) => (task.placement === "hosted" ? undefined : nowhereYet(tx, service.clock.now(), task.projectRef)),
  connected: async (tx, machineId) => (await store.liveSince(tx, machineId)) !== undefined,
  spillsOffline,
  paused: async (tx, machineId) => (await machineLink(tx, machineId))?.paused,
  // The login is the machine's own, or the order's account's there (the hub's `usageGate` of its `claudeAccountKey`):
  // its Google account's for an agent on Antigravity's model, so a limit of one account pauses only that account.
  usagePaused: async (tx, task, machineId) => {
    if (!task.threadRef && !isConnectionModel(await taskModel(tx, task))) {
      const provider = await providerOf(tx, task);
      const on = provider ? await modelForTask(tx, provider, task.workstreamId, machineId) : await forTask(tx, task.projectRef, task.workstreamId, machineId);
      if (on && "message" in on && on.message.startsWith("Waiting for ")) return on.message;
    }
    const key = await accountKeyOf(service, tx, task, machineId);
    const stopped = await startWaits(tx, task, key, () => anotherProvider(tx, service, task, machineId, key));
    if (stopped !== undefined) return stopped;
    const pause = await held(tx, service.clock, machineId, key, task.parked && task.threadRef);
    return pause && waitingOnLimit(tx, key, pause);
  },
  signedOut: (tx, task, machineId) => signedOutWaits(tx, task, machineId),
  // A node takes any interrupt of the session for it; with a run named that never was, none that runs by then ends.
  stopRemoval: async (team, thread) =>
    void (await executors(service).call(team, thread.machineId, "interrupt", { op: "interrupt", sessionId: thread.threadId, runId: "removal" }, READ_TIMEOUT_MS)),
  hostable: async (tx, task, machineId) => (await takesTask(tx, service, task, machineId)) ?? (await accountKeyOf(service, tx, task, machineId)) !== undefined,
  async onProvided(tx, task, thread) {
    const goes = await goesThere(tx, task, thread);
    if (goes === undefined) return undefined;
    const { refused } = goes;
    return refused === undefined ? (board, acquire) => acquireThere(board, task, acquire) : () => ({ granted: false, reason: refused });
  },
  async reword(tx, task, machineId, reason) {
    if (task.placement === "hosted" && !task.threadRef) {
      const why = await hostedRefusal(tx, task);
      if (why) return why;
    }
    if (reason.endsWith("is free but doesn't suit this task")) {
      const local = reason.includes("; a slot on ") || !(await spills(tx));
      const wait = await reviewWait(tx, task, machineId, local ? machineId : RUNNER_ID);
      if (wait) return wait;
    }
    return waitWords(tx, task, machineId, reason);
  },
  // Its slot is taken for the workspace (`starts`); from here on it is its bot's.
  launch: (team, task, handoff, steer, holder, on, hasBrief) => viewing(byBot(task.projectRef), () => reached(() => launchTask(service, team, task, holder, on, handoff, steer, hasBrief))),
  handoff: ready,
  since: store.liveSince,
  resume: { run: resumeRun, send: (team, task, monitor) => viewing(byBot(task.projectRef), () => reached(() => resumeTask(service, team, task, monitor))) },
});

/** What a start asks of the task's machine, its failure as a start takes it. */
async function reached<T>(ask: () => Promise<T>): Promise<T> {
  try {
    return await ask();
  } catch (error) {
    // A machine gone since the start's check: the task waits for it, as for one that was never there.
    const why = error instanceof StartError || error instanceof ToolError ? StartError.of(error) : StartError.of(portError(error));
    if (error instanceof Waits) throw error;
    throw why.offline ? new Offline(why.message) : why;
  }
}

/** The machines this instance's starts go to: the linked ones, unless a test passes its own (src/instance.ts). */
export const reach = perInstance((service): { machines: Machines } => ({ machines: linked(service) }));

/**
 * This instance's task starts: any area that starts, frees or retries a task goes through it. A computer's slots are
 * shared by all its bots, so they are counted for the workspace, whoever asked.
 */
export const starts = perInstance((service) =>
  sharedByAll("a computer's slots are shared by all its bots", tasks(service.db, service.clock, reach(service).machines, {
    follower: follower(service.clock, service),
    instanceId: service.instance.id,
    onStarted: (tx, _task, atMs) => noteFirst(tx, service, "agent", { atMs }),
  })),
);
