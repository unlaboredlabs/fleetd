// Watchers (the hub's hub/watchers/index.ts): automations with a `watch`, which look at the bot's own software and
// never at fleetd's machinery. A watcher's run opens no order: for a preset the service reads the
// repo's git host itself (Main's CI: the checks and statuses on the default branch's head of the bot's repo; Deploys: each environment's newest
// deployment) and gives that evidence to a session with no tools; "Something else" gives the person's sentence to a
// session holding only WebFetch, WebSearch and the read tools of the bot's connections. The session answers OK, which
// posts nothing, or one line, which goes in the bot's chat as "<name>: <line>". A look at the same evidence as the
// last one starts no session. Each run keeps what its session cost; a watcher's first day ends with one line saying
// what it cost. The rules (presets, evidence, message, verdict, usage) are the package's (fleetd/hub/watchers/rules).
//
// What the hub keeps in its process, and what does here:
// - Its look's start, queued after the run's record. Here the job LOOK, added in the run's transaction (./automations.ts
//   `open`): it reads GitHub with no transaction held, then claims the run's session in one, under the thread the
//   request derives, and adds LAUNCH, which asks the machine once that commits (the memory refresh's way,
//   src/artifacts/refresh.ts). A LAUNCH whose instance died runs again on another and asks for the same thread, which
//   the node starts once.
// - Its follower of sessions' ends and its sweep a minute apart. Here the job END, one per running look, added with
//   the run: it reads the end from `events` (src/artifacts/turn.ts `ended`), and until there is one it looks again
//   END_SECONDS later. A look past RUN_LIMIT_MS is stopped (the tasks area's STOP) and fails; one whose start never
//   came fails after START_LOST_MS.
// - Its cache of whether a repo has deployments, kept DEPLOYS_FRESH_MS: here on the bot's row
//   (`project_settings.deployments`). A person's Automations opens with the last answer whatever its age; an older one
//   is asked of GitHub again beside it, and `automation.watchable` has the open apps list again when it changed.
//
// On fleetd's computers a look starts no computer when its team runs on its API key at Anthropic: the service asks the
// Messages API itself (via `directLookAsk`), with the same prompt and only the tools the session would have, its HTTP
// connections' read tools called from the service; LOOK adds DIRECT in place of LAUNCH, and DIRECT ends the run as END
// ends one whose session ended. Its run's thread is `direct:<runId>`, no session's. A look whose session would need
// a computer keeps one: on a person's subscription (only Claude Code may use it), a key on another endpoint, a model
// the service doesn't ask, or a stdio or SSE connection among its tools. Such a look runs on a small model (LOOK_MODEL)
// unless the person picked a profile for the watcher, whose model it then runs on.
//
// fleetd's GitHub App asks for no `deployments` permission (fleetd/hub/github_app/app_rules), so GitHub refuses a
// team's deployments: Deploys isn't offered then, and automation_list says why (`deploysWhy`).
import { hostOf, HOSTS, isGitHubRepo, ownerOf, repoOfKey } from "fleetd/shared/git_host";
import type { Automation, AutomationRun, KnownWatchKind, ProjectRef, ThreadRef, WatchKind } from "fleetd/contracts";
import type { LaunchInput, LaunchOptions } from "fleetd/hub/executor/launch_call";
import { clip } from "fleetd/hub/leads/text";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import { ToolError } from "fleetd/shared/errors";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { addJob, append, failure, type Job, outsideJob, perInstance, type Run, type Service, type Tx } from "../area.ts";
import { ended, threadOf } from "../artifacts/turn.ts";
import { block } from "fleetd/hub/chat/parts";
import { add, ensureChat, recordActivity } from "../chat/area.ts";
import { watcherFindingWake } from "../chat/activity.ts";
import { wakeLead } from "../leads/lead_wakes.ts";
import { type Attachments, ports as chatPorts } from "../chat/ports.ts";
import { forBot, forSession, type McpSessionServer, serversFor, tailnetSuffix } from "../mcp_servers/store.ts";
import { offClaude, taskModel } from "../tasks/model_provider.ts";
import { pickProfile } from "../projects/picks.ts";
import type { WatchReads } from "../github/watch_reads.ts";
import { projectGet, repos } from "../projects/store.ts";
import { STOP } from "../tasks/follow.ts";
import { forLead, isRefusal } from "../vault/claude_accounts.ts";
import { directLookAsk, type LookAnswer, type LookAsk } from "../plugs/train.ts";
import { type Ctx, runEvent } from "./automations.ts";
import { checkInFacts } from "./checkin.ts";
import {
  checkInEvidence,
  checkInMessage,
  DAY_MS,
  deploys,
  type Evidence,
  firstDayLine,
  isCheckIn,
  launchRules,
  mainCi,
  message,
  OFFER_SOURCE,
  offerOf,
  offerText,
  PRESETS,
  RUN_LIMIT_MS,
  storedRun,
  usage,
  verdict,
  why,
} from "./hub.ts";
import type { Seams } from "./seams.ts";
import { settingsPath } from "../settings_path.ts";

export { STOP };
export const LOOK = "automations.watch_look";
export const LAUNCH = "automations.watch_launch";
export const END = "automations.watch_end";
export const DIRECT = "automations.watch_direct";
/** The thread a look with no computer is known by: no session's. */
const DIRECT_THREAD = "direct:";

/** How long a repo's "has deployments" answer is kept. */
const DEPLOYS_FRESH_MS = 30 * 60_000;
/** A run still with no session this long after it opened lost its start. */
export const START_LOST_MS = 2 * 60_000;
/** How often a running look's end is looked for. */
export const END_SECONDS = 30;
/** The runtime's read tools an "other" watcher always has. */
const WEB_TOOLS = ["WebFetch", "WebSearch"];

/** What a watcher reaches outside the database: the repo's git host, the session's launch, its answer and cost. Tests hand their own. */
export type WatchPorts = WatchReads & {
  /** The session's thread id; throws with why it didn't start. */
  launch(service: Service, team: string, machineId: string, input: LaunchInput, options: LaunchOptions): Promise<string>;
  /** The session's last assistant message, whole. */
  text(service: Service, team: string, thread: ThreadRef): Promise<string | undefined>;
  /** What the session's runs cost, in US dollars; undefined when its runner said nothing, "none" when it ran on an
   * added endpoint that publishes no price. */
  cost(service: Service, team: string, thread: ThreadRef): Promise<number | "none" | undefined>;
  /** Whether anyone can see `repo` on GitHub, with no token: a public repo a session's WebFetch reads itself. */
  public(repo: string): Promise<boolean>;
  /** A look with no computer, asked of the Messages API on the team's API key; throws why it failed. */
  direct(service: Service, team: string, ask: LookAsk): Promise<LookAnswer>;
};

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const hash = (key: string) => new Bun.CryptoHasher("sha256").update(key).digest("hex");

/** The team's database time, so a job is due when the injected clock says (./automations.ts `dbNow`). */
export async function dueIn(tx: Tx, atMs: number): Promise<number> {
  const [r] = await tx<{ ms: string }[]>`select (extract(epoch from clock_timestamp()) * 1000)::bigint as ms`;
  return (atMs - Number(r?.ms)) / 1000;
}

/** A job due now on the service's clock, never later than the database's now: it goes ahead of what comes due after. */
export async function addAt(tx: Tx, kind: string, data: unknown, atMs: number): Promise<void> {
  await addJob(tx, kind, data, Math.min(0, await dueIn(tx, atMs)));
}

/** END for `runId`, due `seconds` from now on the service's clock. */
export async function endLater(tx: Tx, now: number, runId: string, seconds = END_SECONDS): Promise<void> {
  const at = now + seconds * 1000;
  await addJob(tx, END, { runId, at }, await dueIn(tx, at));
}

// ---- what a bot can watch -----------------------------------------------------------------------------------------

/** The bot's repo on a git host fleetd reads: its own first, then the others it holds; with the branch its work lands on, if known. */
export async function repoOf(tx: Tx, r: ProjectRef): Promise<{ repo: string; base?: string } | undefined> {
  const own = await repos.own(tx, r);
  for (const x of own ? [own, ...(await repos.of(tx, r))] : await repos.of(tx, r)) {
    const repo = x.repoKey ? repoOfKey(x.repoKey) : undefined;
    if (repo) return { repo, ...(x.base ? { base: x.base } : {}) };
  }
  return undefined;
}

/** What GitHub last said of `repo`'s deployments; `at` 0 when it never answered, so the next look asks it again. */
type Known = { repo: string; at: number; has: boolean; refused: boolean };

/** The bot's kept answer, when it is of `repo`. */
async function deploymentsKept(tx: Tx, r: ProjectRef, repo: string): Promise<Known | undefined> {
  const [row] = await tx<{ kept: Known | null }[]>`select deployments as kept from project_settings where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return row?.kept?.repo === repo ? row.kept : undefined;
}

/** Asks GitHub whether `repo` has deployments, or refuses to say (the App can't read them), and keeps the answer. The
 * open apps are told when it isn't what they were shown (`shown`). A read that fails keeps what was known. */
async function askDeployments(service: Service, team: string, seams: Seams, r: ProjectRef, repo: string, known: Known | undefined, shown: boolean): Promise<Known> {
  const at = service.clock.now();
  const said = await seams.watch.hasDeployments(service, team, repo).catch(() => undefined);
  if (said === undefined && known) return known;
  const now: Known = said === undefined ? { repo, at: 0, has: false, refused: false } : { repo, at, has: said === true, refused: said === "refused" };
  await service.db.transaction(team, async (tx) => {
    await tx`insert into project_settings (machine_id, project_id, deployments)
      select machine_id, project_id, ${JSON.stringify(now)}::text::jsonb from projects where machine_id = ${r.machineId} and project_id = ${r.projectId}
      on conflict (team_id, machine_id, project_id) do update set deployments = excluded.deployments`;
    if (!shown || (known?.has === now.has && known.refused === now.refused)) return;
    await append(tx, service.clock, {
      at: isoMs(service.clock.now()),
      type: "automation.watchable",
      machineId: r.machineId,
      projectId: r.projectId,
      summary: now.has ? `${repo} has deployments to watch` : `${repo}'s deployments can't be watched now`,
      data: { projectRef: r },
    });
  });
  return now;
}

/** Each bot's read of its repo's deployments beside an answer, under way on this instance. */
const asking = perInstance(() => new Map<string, Promise<unknown>>());

/** Once the reads under way on this instance end (tests). */
export async function deploymentReadsDone(service: Service): Promise<void> {
  await Promise.all(asking(service).values());
}

/** What's known of `repo`'s deployments: GitHub's answer of the last DEPLOYS_FRESH_MS, else a new one; with `wait`
 * false, the last one at once, however old, and the new one beside it. */
async function hasDeployments(service: Service, team: string, seams: Seams, r: ProjectRef, repo: string, known: Known | undefined, wait: boolean): Promise<Known> {
  if (known && service.clock.now() - known.at < DEPLOYS_FRESH_MS) return known;
  if (wait || !known) return await askDeployments(service, team, seams, r, repo, known, known !== undefined);
  const key = [team, r.machineId, r.projectId, repo].join("\u0000");
  if (!asking(service).has(key)) {
    const read = askDeployments(service, team, seams, r, repo, known, true)
      .catch((error: Error) => console.warn(`automations: ${repo}'s deployments not kept: ${error.message}`))
      .finally(() => asking(service).delete(key));
    asking(service).set(key, read);
  }
  return known;
}

/** The bot's repo on a git host, and what's kept of its deployments. */
export async function watchedRepo(tx: Tx, r: ProjectRef): Promise<{ repo?: string; deployments?: Known }> {
  const gh = await repoOf(tx, r);
  const kept = gh && (await deploymentsKept(tx, r, gh.repo));
  return gh ? { repo: gh.repo, ...(kept ? { deployments: kept } : {}) } : {};
}

/**
 * The presets the bot can have now, and `other`: Main's CI with a repo on a git host, Deploys once the repo has
 * deployments; and why Deploys isn't among them, when the bot has such a repo. No transaction is held while the host
 * answers, and with `wait` false nobody waits for it once it has answered before.
 */
export async function watchable(
  service: Service,
  team: string,
  seams: Seams,
  r: ProjectRef,
  wait: boolean,
  preloaded?: { repo?: string; deployments?: Known },
): Promise<{ kinds: WatchKind[]; deploysWhy?: string }> {
  const gh = preloaded ?? (await service.db.transaction(team, (tx) => watchedRepo(tx, r)));
  if (!gh.repo) return { kinds: ["other"] };
  const d = await hasDeployments(service, team, seams, r, gh.repo, gh.deployments, wait);
  if (d.has) return { kinds: ["main_ci", "deploys", "other"] };
  const { id, name } = hostOf(gh.repo);
  if (id !== "github") return { kinds: ["main_ci", "other"], deploysWhy: `Deploys isn't offered: ${name} has no deployments to read.` };
  const deploysWhy = d.refused
    ? `Deploys isn't offered: fleetd's GitHub App can't read ${gh.repo}'s deployments yet.`
    : `Deploys is offered once ${gh.repo} has GitHub deployments.`;
  return { kinds: ["main_ci", "other"], deploysWhy };
}

/** Refuses a Deploys watcher on a bot that can't have one now, saying why. */
export async function deploysRefusal(service: Service, team: string, seams: Seams, r: ProjectRef): Promise<void> {
  const w = await watchable(service, team, seams, r, true);
  if (w.kinds.includes("deploys")) return;
  throw new ToolError("invalid", w.deploysWhy ?? "Deploys needs the bot's GitHub repo.", "Watch Main's CI, or something else in one sentence, instead.");
}

// ---- evidence -----------------------------------------------------------------------------------------------------

/** A preset's evidence, read from the repo's host now with no transaction held; why it couldn't be. */
export async function evidence(service: Service, team: string, seams: Seams, a: Automation, gh: { repo: string; base?: string } | undefined): Promise<Evidence | { error: string }> {
  if (!gh) return { error: "The bot has no repo on GitHub, GitCafe or Origin to look at." };
  const now = service.clock.now();
  const { name } = hostOf(gh.repo);
  try {
    if (a.watch?.kind === "main_ci") {
      const { branch, head, checks, statuses } = await seams.watch.baseState(service, team, gh.repo, gh.base);
      if (head === undefined) return { error: `${name} gave no head for ${gh.repo} ${branch}.` };
      return mainCi(gh.repo, branch, head, checks, statuses, now);
    }
    return deploys(gh.repo, await seams.watch.deployments(service, team, gh.repo), now);
  } catch (error) {
    return { error: `${name} couldn't be read: ${(error as Error).message}` };
  }
}

// ---- the GitHub repos a "something else" watcher names --------------------------------------------------------------

/** github.com's first path segments that are GitHub's own pages, never an owner: github.com/trending/rust is no repo. */
const RESERVED = new Set(["about", "apps", "collections", "contact", "customer-stories", "enterprise", "events", "explore", "features", "issues", "login", "marketplace", "new", "notifications", "orgs", "organizations", "pricing", "pulls", "search", "security", "settings", "site", "sponsors", "topics", "trending", "users", "advisories", "codespaces", "copilot", "readme", "team"]);

/**
 * The GitHub repos a watcher's sentence names as github.com/<owner>/<name> (that host only: not gist., api. or another
 * host ending in it), at most three, in order; a path of GitHub's own pages names none.
 */
export function reposNamed(prompt: string): string[] {
  const out: string[] = [];
  const host = HOSTS.github.key.replaceAll(".", "\\.");
  const pattern = new RegExp(String.raw`(?<![A-Za-z0-9.-])(?:https?://)?(?:www\.)?${host}/([A-Za-z0-9-]+/[A-Za-z0-9._-]+)`, "gi");
  for (const m of prompt.matchAll(pattern)) {
    const repo = m[1]!.replace(/\.git$/, "").replace(/\.+$/, "");
    if (!isGitHubRepo(repo) || RESERVED.has(ownerOf(repo).toLowerCase())) continue;
    if (!out.includes(repo)) out.push(repo);
  }
  return out.slice(0, 3);
}

/**
 * Refuses a "something else" watcher whose sentence names a GitHub repo that neither the team's App nor anyone can
 * read: its session would only find a 404 at each look, after the watcher was said to be set (for example, a private
 * repo on an account without the App).
 */
export async function reposRefusal(service: Service, team: string, seams: Seams, prompt: string): Promise<void> {
  for (const repo of reposNamed(prompt)) {
    // GitHub not answering now refuses nothing: the looks say so, as they would.
    if (await seams.watch.repoExists(service, team, repo).catch(() => true)) continue;
    if (await seams.watch.public(repo).catch(() => true)) continue;
    throw new ToolError(
      "invalid",
      `fleetd's GitHub App doesn't reach ${repo}, so a watcher can't read it`,
      `An owner or admin installs fleetd's GitHub App on the account that owns ${repo}, with ${repo} among its repositories (${settingsPath("Connections")}), then sets the watcher again`,
    );
  }
}

/**
 * What a "something else" watcher's session gets of each GitHub repo its sentence names: its newest issues and pull
 * requests, read just now through the team's App, private repos too, which its WebFetch can't see; undefined when it
 * names none. `lastMs`: when its last look began, so what is new since is plain.
 */
export async function namedRepos(service: Service, team: string, seams: Seams, prompt: string, lastMs: number | undefined): Promise<string | undefined> {
  const repos = reposNamed(prompt);
  if (repos.length === 0) return undefined;
  const parts: string[] = [];
  for (const repo of repos) {
    const got = await seams.watch.newestIssues(service, team, repo);
    if (!("items" in got)) {
      parts.push(got.unseen ? `${repo}: fleetd's GitHub App doesn't reach it; read it on ${HOSTS.github.key} if it is public.` : `${repo}: GitHub didn't answer just now (${got.status}).`);
      continue;
    }
    const { items } = got;
    const lines = items.map((i) => {
      const what = i.pull_request === undefined ? "issue" : "pull request";
      const title = (str(i.title) ?? "").replace(/\s+/g, " ").slice(0, 120);
      return `- #${String(i.number)} ${what} "${title}" (${str(i.state) ?? "?"}), opened ${str(i.created_at) ?? "?"} by ${str(i.user?.login) ?? "?"}: ${str(i.html_url) ?? ""}`;
    });
    parts.push([`${repo}, its ${items.length} newest issues and pull requests:`, ...(lines.length > 0 ? lines : ["- none"])].join("\n"));
  }
  const since = lastMs === undefined ? "This is its first look." : `Its last look began ${new Date(lastMs).toISOString()}: what was opened after that is new.`;
  return [`Read by fleetd just now through the workspace's GitHub App (private repos too): you needn't fetch these. ${since}`, ...parts].join("\n\n");
}

// ---- runs ---------------------------------------------------------------------------------------------------------

type RunRow = { data: AutomationRun; thread_id: string | null; started_ms: string | null; at_ms: string; seen: string | null; automation: Automation };

/** The run and its watcher, the run's row locked. */
async function runRow(tx: Tx, runId: string): Promise<RunRow | undefined> {
  const [row] = await tx<RunRow[]>`
    select r.data, r.thread_id, r.started_ms, r.at_ms, r.seen, a.data as automation from automation_runs r
      join automations a on a.team_id = r.team_id and a.automation_id = r.automation_id
    where r.run_id = ${runId} for update of r`;
  return row && { ...row, data: storedRun(row.data) };
}

async function save(tx: Tx, run: AutomationRun, cols: { thread?: string; startedMs?: number; seen?: string } = {}): Promise<AutomationRun> {
  const out = storedRun(run);
  await tx`update automation_runs set state = ${out.state}, data = ${out}::jsonb,
      thread_id = coalesce(${cols.thread ?? null}, thread_id), started_ms = coalesce(${cols.startedMs ?? null}::bigint, started_ms),
      seen = coalesce(${cols.seen ?? null}, seen)
    where run_id = ${out.runId}`;
  return out;
}

/** What a look cost, or that its endpoint publishes no price. */
type Cost = { costUsd?: number; noPrice?: true };

/** The run's end: its state, why, its line and its cost kept, and told as automations' own `automation.run`. */
async function end(
  c: Ctx,
  a: Automation,
  run: AutomationRun,
  state: "done" | "failed",
  extra: { why?: string; said?: string; messageId?: string; seen?: string } & Cost,
): Promise<AutomationRun> {
  const out: AutomationRun = { ...run, state, endedAt: isoMs(c.clock.now()) };
  if (extra.why !== undefined) out.why = why(extra.why);
  if (extra.said !== undefined) out.said = extra.said;
  if (extra.messageId !== undefined) out.messageId = extra.messageId;
  if (extra.costUsd !== undefined) out.costUsd = Math.round(extra.costUsd * 10_000) / 10_000;
  if (extra.noPrice) out.noPrice = true;
  const saved = await save(c.tx, out, extra.seen === undefined ? {} : { seen: extra.seen });
  const what = saved.said !== undefined ? `spoke up: ${saved.said}` : saved.state === "failed" ? `failed: ${saved.why ?? ""}` : (saved.why ?? "nothing is off");
  await runEvent(c, a, saved, clip(what, 160));
  return saved;
}

/** The `seen` of the watcher's last look that finished, other than `runId`. */
async function lastSeen(tx: Tx, automationId: string, runId: string): Promise<string | undefined> {
  const [row] = await tx<{ seen: string }[]>`
    select seen from automation_runs where automation_id = ${automationId} and run_id <> ${runId} and seen is not null and state = 'done'
    order by at_ms desc, n desc limit 1`;
  return row?.seen;
}

/** The watcher's first finished look a day after it was made: one line with what that day cost. */
async function firstDay(c: Ctx, a: Automation, run: AutomationRun): Promise<void> {
  // The check-in's cost line would be the only thing it said on a quiet day.
  if (isCheckIn(a.watch)) return;
  const made = parseMs(a.createdAt);
  const at = parseMs(run.at);
  if (made === undefined || at === undefined || at < made + DAY_MS) return;
  const [earlier] = await c.tx<{ n: string }[]>`
    select count(*) as n from automation_runs where automation_id = ${a.automationId} and run_id <> ${run.runId} and state = 'done'
      and at_ms >= ${made + DAY_MS} and at_ms <= ${at}`;
  if (Number(earlier?.n ?? 0) !== 0) return;
  const rows = await c.tx<{ data: AutomationRun }[]>`select data from automation_runs where automation_id = ${a.automationId} and at_ms < ${made + DAY_MS}`;
  const text = firstDayLine(a.name, usage(rows.map((x) => storedRun(x.data)), made));
  await recordActivity(c.tx, c.clock, a.projectRef, { kind: "automation", label: `${a.name}: first day`, detail: text, text });
}

/**
 * A check-in session's answer (the hub's watchers `offer`): OK posts nothing; an offer goes in the chat as the lead's
 * message with its buttons, which start nothing until the person taps one. An answer that isn't either fails the run
 * and posts nothing.
 */
async function offer(c: Ctx, attachments: Attachments, a: Automation, run: AutomationRun, text: string | undefined, cost: Cost): Promise<void> {
  const got = offerOf(text);
  if (got === undefined) return void (await end(c, a, run, "done", { why: "Nothing worth offering today.", ...cost }));
  if (typeof got === "string") return void (await end(c, a, run, "failed", { why: got, ...cost }));
  const body = offerText(got);
  const checked = block(body.slice(body.indexOf("\n") + 1, body.lastIndexOf("\n")));
  if (checked.block === undefined) return void (await end(c, a, run, "failed", { why: `Its offer couldn't show: ${checked.why ?? "it isn't a block"}.`, ...cost }));
  await ensureChat(c.tx, c.clock, a.projectRef);
  // With the chat's attachments, as a lead's own message has them: its parts carry the ask block the apps draw as buttons.
  await add(c.tx, c.clock, a.projectRef, { author: "lead", text: body, source: `${OFFER_SOURCE}${run.runId}` }, attachments);
  await end(c, a, run, "done", { said: got.text, ...cost });
}

/** What LAUNCH carries: the run, the claimed thread and the launch to ask for. */
type Launch = { runId: string; machineId: string; threadId: string; input: LaunchInput; options: LaunchOptions };

/**
 * LOOK: the run's evidence read from GitHub with no transaction held, then, in one, either nothing new to look at
 * (done, quiet, $0) or its session claimed and LAUNCH added. A run that can't start fails, saying why; it posts nothing.
 */
async function look(seams: Seams, { service, team, clock }: Omit<Run, "tx">, runId: string): Promise<void> {
  const at = (work: (c: Ctx) => Promise<void>) => service.db.transaction(team, (tx) => work({ tx, clock, seams }));
  const first = await service.db.transaction(team, async (tx) => {
    const row = await runRow(tx, runId);
    if (!row || row.data.state !== "running" || row.thread_id !== null || !row.automation.watch) return undefined;
    const [last] = await tx<{ ms: string | null }[]>`
      select max(started_ms) as ms from automation_runs where automation_id = ${row.automation.automationId} and run_id <> ${runId} and state = 'done'`;
    return { a: row.automation, gh: await repoOf(tx, row.automation.projectRef), lastMs: last?.ms == null ? undefined : Number(last.ms) };
  });
  if (!first) return;
  const { a } = first;
  const w = a.watch as NonNullable<Automation["watch"]>;
  const checkIn = isCheckIn(w);
  const preset = PRESETS.includes(w.kind as KnownWatchKind);
  const got = preset ? await evidence(service, team, seams, a, first.gh) : undefined;
  // "Something else" naming a GitHub repo: its issues and pull requests through the team's App, as WebFetch can't.
  const named = preset || checkIn ? undefined : await namedRepos(service, team, seams, a.prompt, first.lastMs).catch(() => undefined);
  await at(async (c) => {
    const row = await runRow(c.tx, runId);
    if (!row || row.data.state !== "running" || row.thread_id !== null) return;
    const run = row.data;
    const r = a.projectRef;
    if (got !== undefined && "error" in got) return void (await end(c, a, run, "failed", { why: got.error }));
    let seen: string | undefined;
    let prompt: string | undefined;
    if (checkIn) {
      // A quiet day, or one like the last, starts no session and posts nothing.
      const facts = checkInEvidence(await checkInFacts(c.tx, clock.now(), r), clock.now());
      seen = hash(`${w.kind}\n${facts?.key ?? ""}`);
      if (facts === undefined || (await lastSeen(c.tx, a.automationId, runId)) === seen) {
        return void (await end(c, a, run, "done", { why: facts === undefined ? "Nothing waits today." : "Nothing new since the last check-in.", costUsd: 0, seen }));
      }
      prompt = checkInMessage((await projectGet(c.tx, r))?.title ?? r.projectId, facts);
    } else if (got !== undefined) {
      seen = hash(`${w.kind}\n${got.key}`);
      if ((await lastSeen(c.tx, a.automationId, runId)) === seen) {
        const out = await end(c, a, run, "done", { why: "Nothing changed since its last look.", costUsd: 0, seen });
        return await firstDay(c, a, out);
      }
    }
    let tools: string[] = [];
    let options: LaunchOptions;
    if (got !== undefined || checkIn) options = { role: "plain", mcp: { userServers: false, servers: [] }, onlyTools: [] };
    else {
      // Take the lead's marked reads and their connections together. The watcher itself stays plain.
      const servers: McpSessionServer[] = [];
      const suffix = await tailnetSuffix(c.tx);
      for (const s of await serversFor(c.tx, r)) {
        if (!s.integration || !forBot(s, r)) continue;
        const reads = launchRules([s]).allowed;
        if (!reads.length) continue;
        const server = forSession(s, r.machineId, suffix);
        if (!server) continue;
        servers.push(server);
        tools.push(...reads);
      }
      options = { role: "plain", mcpRole: "lead", mcp: { userServers: false, servers }, onlyTools: [...WEB_TOOLS, ...tools] };
    }
    if (a.askedBy) options.payer = { person: a.askedBy.personId };
    let profile = "legacy";
    try {
      await c.tx`savepoint watch_profile`;
      // A watch's own profile, from an app from before Settings › AI, is ignored: it runs on the bot's Agents pick.
      profile = await pickProfile(c.tx, c.clock, r, "agents");
      await c.tx`release savepoint watch_profile`;
    } catch {
      await c.tx`rollback to savepoint watch_profile`;
    }
    // A look with no computer runs on LOOK_MODEL: a watcher has no model of its own any more (a person's profile for
    // it, from an app from before Settings › AI, is dropped).
    const account = offClaude(await taskModel(c.tx, { profile })) ? undefined : await forLead(c.tx, r, r.machineId, a.askedBy?.personId);
    if (isRefusal(account)) return void (await end(c, a, run, "failed", { why: account.message }));
    if (account !== undefined) options.claudeAccount = account;
    const said = prompt ?? message(w, named === undefined ? a.prompt : `${a.prompt}\n\n${named}`, got, tools);
    const ask = await directLookAsk(c.tx, r, account, said, options, tools);
    if (ask) {
      const threadId = `${DIRECT_THREAD}${runId}`;
      await save(c.tx, run, { thread: threadId, startedMs: clock.now(), ...(seen === undefined ? {} : { seen }) });
      return void (await addAt(c.tx, DIRECT, { runId, threadId, ask } satisfies Direct, clock.now()));
    }
    const input: LaunchInput = {
      projectId: r.projectId,
      prompt: said,
      profile,
      // Its node refuses any tool not in onlyTools.
      runtimeMode: "approval-required",
      title: [...`fleetd ${checkIn ? "check-in" : "watcher"}: ${a.name}`].slice(0, 80).join(""),
      clientRequestId: `fleetd-watch:${team}:${runId}`,
    };
    // The thread the launch will name: its id derives from the request, so the session is known as the look's from its start.
    const threadId = threadOf(r.machineId, input, options);
    await save(c.tx, run, { thread: threadId, startedMs: clock.now(), ...(seen === undefined ? {} : { seen }) });
    const launching: Launch = { runId, machineId: r.machineId, threadId, input, options };
    await addAt(c.tx, LAUNCH, launching, clock.now());
  });
}

/** What DIRECT carries: the run, its thread and the look to ask for. */
type Direct = { runId: string; threadId: string; ask: LookAsk };

/** DIRECT: the look asked of the Messages API with no transaction held, then its answer read as a session's. */
async function directLook(seams: Seams, { service, team, clock }: Omit<Run, "tx">, d: Direct): Promise<void> {
  const ours = async (tx: Tx) => {
    const row = await runRow(tx, d.runId);
    return row?.data.state === "running" && row.thread_id === d.threadId ? row : undefined;
  };
  if (!(await service.db.transaction(team, ours))) return;
  let answer: LookAnswer | undefined;
  let failed: string | undefined;
  try {
    answer = await seams.watch.direct(service, team, d.ask);
  } catch (error) {
    failed = (error as Error).message;
  }
  await service.db.transaction(team, async (tx) => {
    const row = await ours(tx);
    if (!row) return;
    const c: Ctx = { tx, clock, seams };
    if (answer === undefined) return void (await end(c, row.automation, row.data, "failed", { why: `Its look failed: ${failed ?? "it said nothing"}` }));
    await answered(c, service, row.automation, row.data, answer.text, answer.costUsd === undefined ? {} : { costUsd: answer.costUsd });
  });
}

/** A look's answer, its session's or the API's: a check-in's offer, else its line posted when it has one. */
async function answered(c: Ctx, service: Service, a: Automation, run: AutomationRun, text: string | undefined, cost: Cost): Promise<void> {
  if (isCheckIn(a.watch)) return void (await offer(c, chatPorts(service).attachments, a, run, text, cost));
  const line = verdict(text);
  let posted: { messageId: string } | undefined;
  if (line !== undefined) {
    const full = `${a.name}: ${line}`;
    posted = (await recordActivity(c.tx, c.clock, a.projectRef, { kind: "automation", label: a.name, detail: line, text: full, source: `watcher:${run.runId}` })).message;
    await wakeLead(c.tx, c.clock, a.projectRef, { kind: "line", line: "request", text: watcherFindingWake(a.name, line) });
  }
  const out = await end(c, a, run, "done", { ...(line === undefined || posted === undefined ? {} : { said: line, messageId: posted.messageId }), ...cost });
  await firstDay(c, a, out);
}

/** LAUNCH: the claimed look's session asked for, with no transaction held while the machine answers. */
async function launchClaimed(seams: Seams, { service, team, clock }: Omit<Run, "tx">, l: Launch): Promise<void> {
  const ours = async (tx: Tx) => {
    const row = await runRow(tx, l.runId);
    return row?.data.state === "running" && row.thread_id === l.threadId ? row : undefined;
  };
  if (!(await service.db.transaction(team, ours))) return;
  let threadId: string;
  try {
    threadId = await seams.watch.launch(service, team, l.machineId, l.input, l.options);
  } catch (error) {
    console.warn(`watcher run ${l.runId}: not started: ${failure(error)}`);
    await service.db.transaction(team, async (tx) => {
      const row = await ours(tx);
      if (row) await end({ tx, clock, seams }, row.automation, row.data, "failed", { why: `Its look didn't start: ${(error as Error).message}` });
    });
    return;
  }
  await service.db.transaction(team, async (tx) => {
    if (await ours(tx)) {
      // The node named another thread than the one derived: the run follows it.
      if (threadId !== l.threadId) await tx`update automation_runs set thread_id = ${threadId} where run_id = ${l.runId}`;
      return;
    }
    // It ended while the machine started it: the session goes.
    await addJob(tx, STOP, { thread: { machineId: l.machineId, threadId } });
  });
}

/**
 * END: a running look's end. Its session ended: its answer read, its line posted when it has one, its cost kept. Still
 * going: looked at again END_SECONDS later, and stopped and failed past RUN_LIMIT_MS. Never started: failed after
 * START_LOST_MS.
 */
async function endOf(seams: Seams, { service, team, clock }: Omit<Run, "tx">, data: { runId: string; at?: number }): Promise<void> {
  const c = (tx: Tx): Ctx => ({ tx, clock, seams });
  type Step = { kind: "over" } | { kind: "read"; thread: ThreadRef; completed: boolean } | { kind: "stop"; thread: ThreadRef };
  const step = await service.db.transaction(team, async (tx): Promise<Step> => {
    const row = await runRow(tx, data.runId);
    if (!row || row.data.state !== "running") return { kind: "over" };
    const now = clock.now();
    if (data.at !== undefined && now < data.at) {
      await addJob(tx, END, data, await dueIn(tx, data.at));
      return { kind: "over" };
    }
    // A look with no computer ends at its DIRECT; one whose instance died with it fails here once its time is past.
    if (row.thread_id?.startsWith(DIRECT_THREAD)) {
      if (now - Number(row.started_ms ?? row.at_ms) > RUN_LIMIT_MS) await end(c(tx), row.automation, row.data, "failed", { why: "fleetd stopped before its look ended." });
      else await endLater(tx, now, data.runId);
      return { kind: "over" };
    }
    if (row.thread_id === null) {
      if (now - Number(row.at_ms) > START_LOST_MS) await end(c(tx), row.automation, row.data, "failed", { why: "fleetd stopped before its look started." });
      else await endLater(tx, now, data.runId);
      return { kind: "over" };
    }
    const thread = { machineId: row.automation.projectRef.machineId, threadId: row.thread_id };
    const started = Number(row.started_ms ?? row.at_ms);
    const completed = await ended(tx, thread, started);
    if (completed !== undefined) return { kind: "read", thread, completed };
    if (now - started <= RUN_LIMIT_MS) {
      await endLater(tx, now, data.runId);
      return { kind: "over" };
    }
    await addJob(tx, STOP, { thread });
    return { kind: "stop", thread };
  });
  if (step.kind === "over") return;
  let costUsd: number | "none" | undefined;
  try {
    costUsd = await seams.watch.cost(service, team, step.thread);
  } catch {}
  const cost: Cost = costUsd === undefined ? {} : costUsd === "none" ? { noPrice: true } : { costUsd };
  let text: string | undefined;
  let unread: string | undefined;
  if (step.kind === "read" && step.completed) {
    try {
      text = await seams.watch.text(service, team, step.thread);
    } catch (error) {
      unread = (error as Error).message;
    }
  }
  await service.db.transaction(team, async (tx) => {
    const row = await runRow(tx, data.runId);
    if (!row || row.data.state !== "running" || row.thread_id !== step.thread.threadId) return;
    const { automation: a, data: run } = row;
    if (step.kind === "stop") return void (await end(c(tx), a, run, "failed", { why: `It ran past ${RUN_LIMIT_MS / 60_000} minutes and was stopped.`, ...cost }));
    if (!step.completed) return void (await end(c(tx), a, run, "failed", { why: "Its look failed or was stopped before it answered.", ...cost }));
    if (unread !== undefined) return void (await end(c(tx), a, run, "failed", { why: `Its answer couldn't be read: ${unread}`, ...cost }));
    await answered(c(tx), service, a, run, text, cost);
  });
}

export function watcherJobs(seams: Seams) {
  return {
    // One look of a watcher at a time, on any instance.
    [LOOK]: outsideJob((run, job: Job) => look(seams, run, (job.data as { runId: string }).runId), {
      key: (job) => `watch:${(job.data as { automationId: string }).automationId}`,
    }),
    [LAUNCH]: outsideJob((run, job: Job) => launchClaimed(seams, run, job.data as Launch), { key: (job) => `watch-launch:${(job.data as Launch).runId}` }),
    [DIRECT]: outsideJob((run, job: Job) => directLook(seams, run, job.data as Direct), { key: (job) => `watch-direct:${(job.data as Direct).runId}` }),
    [END]: outsideJob((run, job: Job) => endOf(seams, run, job.data as { runId: string; at?: number }), { key: (job) => `watch-end:${(job.data as { runId: string }).runId}` }),
  };
}
