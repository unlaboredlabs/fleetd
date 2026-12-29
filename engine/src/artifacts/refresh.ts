// The nightly memory refresh (the hub's hub/memory/refresh.ts and refresh_store.ts): once a
// night, at `policy.memory_refresh_at` (04:00 by default) in `policy.tz`, each project with chat or order activity
// since its last run gets a lead session of its own that may use `memory_read`, `remember` and `forget` and nothing
// else (./memory_calls.ts keeps its changes). At its end one "Memory refreshed: +a ~b −c" line with Undo; a night that
// changed nothing posts nothing. A session that fails, or still runs after RUN_LIMIT_MS, is stopped. Run now
// (`memory_refresh_run`) starts one at once; the Automations page lists it as a built-in row (`refreshJob`).
//
// What the hub keeps in memory or runs under its one lock, and what does here:
// - Its loop, a pass a minute in the hub's process. Here the job TICK, one per team, which adds its own next one
//   (`ensureTick` adds the first when a team has events): it finishes the refreshes that ended, starts at most one
//   night's refresh a pass, sweeps imports whose instance died, then runs the people's tidies' part (./tidy.ts).
// - A refresh's start, a launch awaited under the hub's lock so two never start for one project. Here a claim: the
//   transaction that decides to start holds the project's `memory_refreshes` row, writes its thread (derived from the
//   request, as every launch's is) and adds the job LAUNCH, which asks the machine once that commits. Of two asked at
//   once one claims, and the other finds it running. LAUNCH is keyed by project, so two of one never run at once; one
//   whose instance died runs again on another, and asks again for the same thread, which the node starts once. A
//   launch that fails ends the run as failed, plainly, and the next night still comes.
// - Run now's answer: the hub awaits the launch and answers why it didn't start. Here the tool answers once its claim
//   commits, so a launch that fails after shows as the row's last run, failed, with its reason. Every other why
//   (running, quiet, too old, usage-held, lead mid-turn, offline) is known before and answered as the hub does.
// - The zone the hub falls back on with no `policy.tz`: its machine's. Here UTC.
import type { AutomationRunState, AutomationTrigger, ChatMessage, Decision, MemoryRefreshJob, MemoryRefreshRun, MemoryRefreshRunInput, MemoryRefreshRunOutput, ProjectRef, RememberedItem } from "fleetd/contracts";
import { POLICY_TZ_KEY, QUIET_HOURS_KEY, quietPolicyWith } from "fleetd/hub/attention/quiet";
import type { LaunchInput, LaunchOptions } from "fleetd/hub/executor/launch_call";
import { clip } from "fleetd/hub/leads/text";
import { INDEX_FILE, projectTarget, userTarget, youTarget } from "fleetd/hub/memory/target";
import { allowedTools, AT_KEY, DEFAULT_AT, listed, nextNight, nightDue, parseTime, prompt, refreshedSummary, RUN_LIMIT_MS, sign, type Time, WINDOW_MS } from "fleetd/hub/memory/refresh_rules";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { CAP_ALLOWED_ONLY } from "fleetd/shared/node_link";
import { isConnectionModel } from "fleetd/shared/connections";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { addJob, append, type Call, failure, type Job, type JobHandler, outsideJob, projectExists, requireRole, type Run as JobRun, seeing, type Service, type Tx, unknownProject } from "../area.ts";
import { recordActivity } from "../chat/area.ts";
import { leadOf } from "../leads/leads.ts";
import { prompts } from "../leads/prompts.ts";
import { machineLink } from "../link/rows.ts";
import { pickProfile } from "../projects/picks.ts";
import { launch } from "../tasks/executor/sessions.ts";
import { STOP } from "../tasks/follow.ts";
import { held as usageHeld } from "../tasks/usage/usage.ts";
import { taskModel } from "../tasks/model_provider.ts";
import { forLead, isRefusal, leadAccountKey } from "../vault/claude_accounts.ts";
import { Memory, putLineItems } from "./memory.ts";
import { youOver } from "./memory_calls.ts";
import { globalValue } from "../automations/seams.ts";
import { parseOr, tidyPass } from "./tidy.ts";
import { markMemorySession } from "./memory_sessions.ts";
import { TICK, TICK_SECONDS, wakeRefresh } from "./refresh_tick.ts";
import { ended, IMPORT_LIMIT_MS, threadOf } from "./turn.ts";
import { everyBot, ITS_BOT } from "../seeing.ts";

/** The refresh's pass, one per team. */
export { TICK };
/** A claimed refresh's launch on its machine. */
export const LAUNCH = "artifacts.memory_refresh_launch";
const NIGHT_CHECK_MS = 60 * 60_000;
/** The chat a refresh reads: newest kept, each message cut. */
const CHAT_CHARS = 40_000;
const MESSAGE_CHARS = 2_000;
const CHAT_ROWS = 2_000;
const DECISIONS = 200;
/** Why a project with nothing new isn't refreshed. */
const QUIET = "Nothing new in the chat or its orders since the last refresh.";
/** The machine a bot is on, in a person's words: its name, or "its computer" for fleetd's own. */
async function machineWord(tx: Tx, machineId: string): Promise<string> {
  if (machineId === RUNNER_ID) return "its computer";
  const [row] = await tx<{ name: string | null }[]>`select data ->> 'name' as name from machines where machine_id = ${machineId}`;
  return row?.name || machineId;
}
const tooOld = async (tx: Tx, r: ProjectRef) => `update fleetd on ${await machineWord(tx, r.machineId)} to let it run`;

/** How a refresh session starts: the lead's fleetd tools, only `allowedTools` usable, and fleetd's MCP server alone. */
export const launchOptions = (): LaunchOptions => ({ role: "lead", mcpRole: "lead", mcp: { userServers: false, servers: [] }, onlyTools: allowedTools() });

// ---- the project's row (the hub's refresh_store.ts) -------------------------------------------------------------------

/** One project's refresh state. */
type Run = {
  /** The last chat `seq` a finished refresh read. */
  watermark: number;
  /** The night (its hour, epoch ms) last refreshed, skipped as quiet, or tried. */
  nightMs?: number;
  /** The refresh session running now, claimed before its launch. */
  threadId?: string;
  startedMs?: number;
  /** The chat `seq` the running refresh read up to. */
  readTo?: number;
  /** What the running refresh changed so far. */
  items: RememberedItem[];
  /** The night last skipped for a node too old to run it. */
  skippedMs?: number;
  lastRun?: MemoryRefreshRun;
};

type RunRow = {
  watermark: string;
  night_ms: string | null;
  thread_id: string | null;
  started_ms: string | null;
  read_to: string | null;
  items: string;
  skipped_ms: string | null;
  last_run: string | null;
};

const numberOr = (v: string | null) => (v === null ? undefined : Number(v));

function runOf(row: RunRow | undefined): Run {
  if (!row) return { watermark: 0, items: [] };
  const run: Run = { watermark: Number(row.watermark), items: parseOr<RememberedItem[]>(row.items, []) };
  const set = <K extends keyof Run>(k: K, v: Run[K] | undefined) => {
    if (v !== undefined) run[k] = v;
  };
  set("nightMs", numberOr(row.night_ms));
  set("threadId", row.thread_id ?? undefined);
  set("startedMs", numberOr(row.started_ms));
  set("readTo", numberOr(row.read_to));
  set("skippedMs", numberOr(row.skipped_ms));
  set("lastRun", parseOr<MemoryRefreshRun | undefined>(row.last_run, undefined));
  return run;
}

/** The project's row; with `lock`, made when there is none and held to the end of the transaction. */
async function getRun(tx: Tx, r: ProjectRef, lock = false): Promise<Run> {
  if (lock) await tx`insert into memory_refreshes (machine_id, project_id) values (${r.machineId}, ${r.projectId}) on conflict do nothing`;
  const rows = lock
    ? await tx<RunRow[]>`select team_id, machine_id, project_id, watermark, night_ms, thread_id, started_ms, read_to, items, skipped_ms, last_run from memory_refreshes where machine_id = ${r.machineId} and project_id = ${r.projectId} for update`
    : await tx<RunRow[]>`select team_id, machine_id, project_id, watermark, night_ms, thread_id, started_ms, read_to, items, skipped_ms, last_run from memory_refreshes where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return runOf(rows[0]);
}

async function putRun(tx: Tx, r: ProjectRef, run: Run): Promise<void> {
  await tx`
    insert into memory_refreshes (machine_id, project_id, watermark, night_ms, thread_id, started_ms, read_to, items, skipped_ms, last_run)
    values (${r.machineId}, ${r.projectId}, ${run.watermark}, ${run.nightMs ?? null}, ${run.threadId ?? null}, ${run.startedMs ?? null},
      ${run.readTo ?? null}, ${JSON.stringify(run.items)}, ${run.skippedMs ?? null}, ${run.lastRun === undefined ? null : JSON.stringify(run.lastRun)})
    on conflict (team_id, machine_id, project_id) do update set watermark = excluded.watermark, night_ms = excluded.night_ms,
      thread_id = excluded.thread_id, started_ms = excluded.started_ms, read_to = excluded.read_to, items = excluded.items,
      skipped_ms = excluded.skipped_ms, last_run = excluded.last_run`;
}

// ---- what the night's rules read --------------------------------------------------------------------------------------

/** `policy.memory_refresh_at`, or 04:00; and the zone it is in. */
async function schedule(tx: Tx): Promise<[string, Time]> {
  const values = new Map<string, string | undefined>();
  for (const k of [POLICY_TZ_KEY, QUIET_HOURS_KEY, AT_KEY]) values.set(k, await globalValue(tx, k));
  const [tz] = quietPolicyWith((k) => values.get(k), () => "UTC");
  return [tz, parseTime(values.get(AT_KEY)) ?? (parseTime(DEFAULT_AT) as Time)];
}

/** The node's capability, as the hub's link `can` and `lacks` tell it: only of a machine linked now. */
export async function node(tx: Tx, machineId: string): Promise<{ can: boolean; lacks: boolean }> {
  const link = await machineLink(tx, machineId);
  const linked = link?.linked === true;
  const has = link?.capabilities.includes(CAP_ALLOWED_ONLY) === true;
  return { can: linked && has, lacks: linked && !has };
}

/** Whether anyone spoke in the chat after `watermark`, or an order changed after `sinceMs`. */
async function active(tx: Tx, r: ProjectRef, watermark: number, sinceMs: number | undefined): Promise<boolean> {
  const [row] = await tx<{ yes: boolean }[]>`
    select exists (select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and seq > ${watermark}
        and held = 0 and data ->> 'author' in ('human', 'lead'))
      or exists (select 1 from workstreams where machine_id = ${r.machineId} and project_id = ${r.projectId}
        and data ->> 'updatedAt' > ${isoMs(sinceMs ?? 0)}) as yes`;
  return row?.yes === true;
}

/** Why a refresh of `r` can't start now: its lead is mid-turn, its login is out of usage, or no node is linked. */
export async function held(tx: Tx, service: Service, r: ProjectRef): Promise<string | undefined> {
  try {
    await tx`savepoint refresh_lead`;
    const working = (await leadOf(tx, service, r))?.state === "working";
    await tx`release savepoint refresh_lead`;
    if (working) return "The lead is mid-turn: try again once it is done.";
  } catch {
    await tx`rollback to savepoint refresh_lead`;
  }
  const gate = await usageHeld(tx, service.clock, r.machineId, await leadAccountKey(tx, r));
  if (gate !== undefined) return gate;
  if ((await node(tx, r.machineId)).can) return undefined;
  return r.machineId === RUNNER_ID ? "Its computer isn't up right now: try again in a minute." : `${await machineWord(tx, r.machineId)} is offline: start fleetd on it, then try again.`;
}

/** A refresh's record for its row: when, what started it, how it went, and the changes in `items`. */
export function outcome(atMs: number, trigger: AutomationTrigger, state: AutomationRunState, items: RememberedItem[], why?: string): MemoryRefreshRun {
  const count = (s: string) => items.filter((i) => sign(i) === s).length;
  return {
    at: isoMs(atMs),
    trigger,
    state,
    added: count("+"),
    replaced: count("~"),
    removed: count("−"),
    ...(why === undefined ? {} : { why: clip(why.replace(/[\r\n]/g, " "), 200) }),
  };
}

/** Keeps `run` with `last` as how its refresh went, and tells the app (`memory.refresh`). */
async function ran(tx: Tx, clock: Clock, r: ProjectRef, run: Run, last: MemoryRefreshRun): Promise<void> {
  run.lastRun = last;
  await putRun(tx, r, run);
  await append(tx, clock, {
    at: isoMs(clock.now()),
    type: "memory.refresh",
    machineId: r.machineId,
    projectId: r.projectId,
    summary: `memory refresh of ${r.machineId}/${r.projectId}: ${last.state}`,
    data: { projectRef: r, trigger: last.trigger, state: last.state },
  });
}

// ---- the session's message --------------------------------------------------------------------------------------------

function chatLine(m: ChatMessage): string | undefined {
  const text = clip((m.text ?? "").trim(), MESSAGE_CHARS);
  if (!text) return undefined;
  let who: string;
  if (m.author === "human") who = "Human";
  else if (m.author === "lead") who = "Lead";
  else if (m.author === "system" && m.remembered?.scope === "project") who = "fleetd";
  else return undefined;
  return `${who}: ${text}`;
}

/** The chat after `watermark` as lines, oldest first, within CHAT_CHARS (newest kept, with a note of what was cut), and the newest `seq` there is. */
async function chatSince(tx: Tx, r: ProjectRef, watermark: number): Promise<[string, number]> {
  const rows = await tx<{ seq: string; data: ChatMessage }[]>`
    select seq, data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and seq > ${watermark} and held = 0
    order by seq desc limit ${CHAT_ROWS}`;
  const readTo = rows[0] ? Number(rows[0].seq) : watermark;
  const lines: string[] = [];
  let used = 0;
  let cut = 0;
  for (const { data } of rows) {
    const line = chatLine(data);
    if (line === undefined) continue;
    const bytes = Buffer.byteLength(line);
    if (used + bytes > CHAT_CHARS) {
      cut += 1;
      continue;
    }
    used += bytes;
    lines.push(line);
  }
  lines.reverse();
  return [`${cut > 0 ? `(${cut} older messages left out.)\n` : ""}${lines.join("\n")}`, readTo];
}

/** Every memory file of the project and the user memory of whose chat it read, whole, each under its name. */
async function memoryNow(tx: Tx, team: string, clock: Clock, r: ProjectRef, watermark: number, readTo: number): Promise<string> {
  const memory = await Memory.of(tx, team, clock);
  const t = youTarget(await youOver(tx, r, watermark, readTo));
  const user = t ? await memory.read(t) : "(Several people wrote in this chat, so user memory is left alone tonight.)";
  const files: [string, string][] = [["user.md (add only)", user]];
  for (const topic of t ? await memory.topicsOf(t) : []) files.push([`${topic}.md (user, topic ${topic}, add only)`, await memory.read(userTarget(t?.person, topic))]);
  files.push([`${INDEX_FILE} (project)`, await memory.read(projectTarget(r))]);
  for (const topic of await memory.topics(r)) files.push([`${topic}.md (bot, topic ${topic})`, await memory.read(projectTarget(r, topic))]);
  const caps = memory.caps;
  let out =
    `Caps, in characters: user.md ${caps.user}, MEMORY.md ${caps.index}, each topic ${caps.topic}, the bot's files ` +
    `together ${caps.project} (now ${await memory.projectChars(r)}).`;
  for (const [name, text] of files) out += `\n\n### ${name}\n${text.trimEnd() || "(empty)"}`;
  return out;
}

/** The project's active decisions and the team's global ones, newest first (the hub's list with `chain`). */
async function decided(tx: Tx, r: ProjectRef): Promise<Decision[]> {
  const rows = await tx<{ data: Decision }[]>`
    select data from decisions where state = 'active' and (scope_kind = 'global' or project_key = ${`${r.machineId}/${r.projectId}`})
    order by n desc limit ${DECISIONS}`;
  return rows.map((row) => row.data);
}

// ---- a refresh's start and end ----------------------------------------------------------------------------------------

/** What LAUNCH carries: the claimed thread and the launch to ask for. */
type Launch = { team: string; projectRef: ProjectRef; threadId: string; trigger: AutomationTrigger; input: LaunchInput; options: LaunchOptions };

/**
 * Claims the refresh of `night` (Run now's: its moment) for `r`, whose row this transaction holds, and adds its
 * launch, which runs once this commits; why it didn't start, which its row shows.
 */
async function start(tx: Tx, team: string, clock: Clock, r: ProjectRef, title: string, run: Run, night: number, trigger: AutomationTrigger): Promise<string | undefined> {
  // Tried once a night: a launch that fails waits for the next one.
  run.nightMs = night;
  const now = clock.now();
  const [chatText, readTo] = await chatSince(tx, r, run.watermark);
  const set = await prompts(tx).current(r);
  const message = prompt(set.render("lead.memory", { project: title }), await memoryNow(tx, team, clock, r, run.watermark, readTo), await decided(tx, r), chatText);
  let profile = "legacy";
  try {
    await tx`savepoint refresh_profile`;
    profile = await pickProfile(tx, clock, r, "agents");
    await tx`release savepoint refresh_profile`;
  } catch {
    await tx`rollback to savepoint refresh_profile`;
  }
  const input: LaunchInput = {
    projectId: r.projectId,
    prompt: message,
    profile,
    // Its node asks for any tool not allowed, and refuses it.
    runtimeMode: "approval-required",
    title: [...`fleetd memory refresh: ${title}`].slice(0, 80).join(""),
    clientRequestId: `fleetd-memory:${team}:${r.machineId}/${r.projectId}:${night}`,
  };
  // Nobody asked for it: it runs on the account the project's lead does; on an added endpoint, on its key.
  const account = isConnectionModel((await taskModel(tx, { profile })) ?? "") ? undefined : await forLead(tx, r);
  if (isRefusal(account)) {
    console.warn(`memory refresh of ${r.machineId}/${r.projectId}: not started: ${account.message}`);
    await ran(tx, clock, r, run, outcome(now, trigger, "failed", [], account.message));
    return account.message;
  }
  const options: LaunchOptions = { ...launchOptions(), ...(account === undefined ? {} : { claudeAccount: account }) };
  // The thread the launch will name: its id derives from the request, so the session's calls are known as the
  // refresh's from its first.
  const threadId = threadOf(r.machineId, input, options);
  run.threadId = threadId;
  run.startedMs = now;
  run.readTo = readTo;
  run.items = [];
  await ran(tx, clock, r, run, outcome(now, trigger, "running", []));
  const launching: Launch = { team, projectRef: r, threadId, trigger, input, options };
  // A single-author refresh can read that person’s files, even when someone else clicked Run now.
  await markMemorySession(tx, clock, r, threadId);
  await addJob(tx, LAUNCH, launching);
  return undefined;
}

/**
 * Ends the running refresh of `r`: its line when it changed anything, and the chat it read marked read when it
 * completed. One that failed or ran out of time reads the same chat again the next night. `why` says why it failed.
 */
async function finish(tx: Tx, clock: Clock, r: ProjectRef, completed: boolean, why?: string): Promise<void> {
  const run = await getRun(tx, r, true);
  if (run.threadId === undefined) return;
  const items = run.items;
  const started = run.startedMs ?? clock.now();
  const trigger = run.lastRun?.trigger ?? "schedule";
  const last = completed
    ? outcome(started, trigger, "done", items)
    : outcome(started, trigger, "failed", items, why ?? "It failed or ran past its hour, and was stopped; the next one reads the same chat again.");
  // Separate Undo ids: a shared refresh never links to personal items, and item indexes match each list.
  for (const group of [items.filter((i) => i.scope === "project"), items.filter((i) => i.scope === "user")]) {
    if (!group.length) continue;
    const summary = refreshedSummary(group);
    const { message } = await recordActivity(tx, clock, r, { kind: "memory_refreshed", label: summary, text: summary, memoryRefreshed: listed(group) });
    await putLineItems(tx, r, message.messageId, group);
  }
  if (completed && run.readTo !== undefined) run.watermark = Math.max(run.watermark, run.readTo);
  delete run.threadId;
  delete run.startedMs;
  delete run.readTo;
  run.items = [];
  await ran(tx, clock, r, run, last);
}

/** The claimed refresh's launch, with no transaction held while the machine answers. */
async function launchClaimed({ service, team, clock }: Omit<JobRun, "tx">, job: Job): Promise<void> {
  const l = job.data as Launch;
  const r = l.projectRef;
  const ours = async (tx: Tx) => (await getRun(tx, r, true)).threadId === l.threadId;
  // Ended meanwhile (it ran out its hour, or the project went): nothing to ask for.
  if (!(await service.db.transaction(team, ours))) return;
  let threadId: string;
  try {
    threadId = (await launch(service, team, r.machineId, l.input, l.options)).threadId;
  } catch (error) {
    // A machine that is offline fails this run plainly: the next night still comes.
    console.warn(`memory refresh of ${r.machineId}/${r.projectId}: not started: ${failure(error)}`);
    const why = `It didn't start: ${(error as Error).message}`;
    await service.db.transaction(team, async (tx) => {
      if (await ours(tx)) await finish(tx, clock, r, false, why);
    });
    return;
  }
  await service.db.transaction(team, async (tx) => {
    if (await ours(tx)) {
      // The node named another thread than the one derived: the row follows it, so its calls are the refresh's.
      if (threadId !== l.threadId) {
        await tx`update memory_refreshes set thread_id = ${threadId} where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
        await markMemorySession(tx, clock, r, threadId);
      }
      return;
    }
    // It ended while the machine started it: the session goes, so nothing it does later is lost.
    await addJob(tx, STOP, { thread: { machineId: r.machineId, threadId } });
  });
}

// ---- the pass ---------------------------------------------------------------------------------------------------------

type Project = { machine_id: string; project_id: string; title: string | null };
const projectsOf = (tx: Tx) => tx<Project[]>`select machine_id, project_id, data ->> 'title' as title from projects order by machine_id, project_id`;

/** The team's pass exists: added when it has none. */
export async function ensureTick(tx: Tx): Promise<void> {
  const [found] = await tx`select 1 from jobs where kind = ${TICK} limit 1`;
  if (!found) await addJob(tx, TICK, {});
}

/**
 * TICK: finishes the refreshes whose session ended or ran too long, sweeps imports whose instance died, then starts
 * the night's refresh of at most one project, so a team's projects start a minute apart. Then its next pass.
 */
const tick: JobHandler = async (run, job) => {
  const { tx, clock } = run;
  // One pass a team: a second one, which two instances' first looks may have added, ends here and adds none.
  if ((await tx`select 1 from jobs where kind = ${TICK} and job_id <> ${job.jobId} limit 1`).length > 0) {
    await tx`update jobs set due_at = now() where kind = ${TICK} and leased_until is null and due_at > now()`;
    return;
  }
  const now = clock.now();
  let busy = false;
  // Every project's row first, in one order, before any chat line or event: a claim holds one row and then appends,
  // so this pass never waits on one while holding what it waits for.
  await tx`select 1 from memory_refreshes order by machine_id, project_id for update`;
  for (const row of await tx<{ machine_id: string; project_id: string; thread_id: string; started_ms: string | null }[]>`
    select machine_id, project_id, thread_id, started_ms from memory_refreshes where thread_id is not null`) {
    busy = true;
    const r = { machineId: row.machine_id, projectId: row.project_id };
    const thread = { machineId: r.machineId, threadId: row.thread_id };
    const startedMs = Number(row.started_ms ?? 0);
    let completed = await ended(tx, thread, startedMs);
    if (completed === undefined) {
      if (now - startedMs <= RUN_LIMIT_MS) continue;
      completed = false;
    }
    // A session that didn't complete may still run, or be resumed: it goes, once this commits.
    if (!completed) await addJob(tx, STOP, { thread });
    await finish(tx, clock, r, completed);
  }
  // An import whose instance died while it waited: its session goes.
  for (const row of await tx<{ machine_id: string; thread_id: string }[]>`
    delete from memory_imports where started_ms < ${now - IMPORT_LIMIT_MS - TICK_SECONDS * 1000} returning machine_id, thread_id`) {
    await addJob(tx, STOP, { thread: { machineId: row.machine_id, threadId: row.thread_id } });
  }
  if ((await tx`select 1 from memory_imports limit 1`).length > 0) busy = true;
  const [tz, at] = await schedule(tx);
  const night = nightDue(now, tz, at);
  if (night !== undefined) await startNight(run, night);
  // Each person's own memory's tidy, after the night's per-bot refreshes (./tidy.ts).
  if (await tidyPass(run, night)) busy = true;
  const check = now + NIGHT_CHECK_MS;
  const next = night !== undefined && check < night + WINDOW_MS ? check : nextNight(now, tz, at);
  const wait = busy || next === undefined ? TICK_SECONDS : Math.max(TICK_SECONDS, Math.ceil((next - now) / 1000));
  await addJob(tx, TICK, {}, wait);
};

/** The night's refresh of the first project due, if any. */
async function startNight({ tx, team, clock, service }: JobRun, night: number): Promise<void> {
  for (const p of await projectsOf(tx)) {
    const r = { machineId: p.machine_id, projectId: p.project_id };
    const run = await getRun(tx, r);
    if (run.threadId !== undefined || (run.nightMs !== undefined && run.nightMs >= night)) continue;
    const locked = await getRun(tx, r, true);
    if (locked.threadId !== undefined || (locked.nightMs !== undefined && locked.nightMs >= night)) continue;
    if (!(await active(tx, r, locked.watermark, locked.nightMs))) {
      locked.nightMs = night;
      await ran(tx, clock, r, locked, outcome(night, "schedule", "skipped", [], QUIET));
      continue;
    }
    // A node too old to hold the session to its memory tools: tried again on the next pass, and the chat says so once.
    if ((await node(tx, r.machineId)).lacks) {
      if (locked.skippedMs !== night) {
        const fix = await tooOld(tx, r);
        await recordActivity(tx, clock, r, { kind: "memory_refreshed", tone: "warning", label: "Memory refresh skipped", detail: fix, text: `Memory refresh skipped: ${fix}` });
        locked.skippedMs = night;
        await ran(tx, clock, r, locked, outcome(night, "schedule", "skipped", [], fix));
      }
      continue;
    }
    // Tried again on the next pass, within the night's window.
    if ((await held(tx, service, r)) !== undefined) continue;
    await start(tx, team, clock, r, p.title ?? r.projectId, locked, night, "schedule");
    return;
  }
}

// ---- Run now and the Automations row ----------------------------------------------------------------------------------

/** The refresh as the Automations page lists it for `r`: its hour and zone, its next night, the run now or last. */
export async function refreshJob(tx: Tx, clock: Clock, r: ProjectRef): Promise<MemoryRefreshJob> {
  const [tz, at] = await schedule(tx);
  const run = await getRun(tx, r);
  const last = run.lastRun;
  const lastRun = last && run.threadId !== undefined ? { ...outcome(0, last.trigger, "running", run.items), at: last.at } : last;
  const next = nextNight(clock.now(), tz, at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    on: true,
    at: `${pad(at.hour)}:${pad(at.minute)}`,
    tz,
    ...(next === undefined ? {} : { nextRunAt: isoMs(next) }),
    ...(lastRun === undefined ? {} : { lastRun }),
  };
}

/** Run now: a refresh of `r` claimed at once, held by the night's rules; why it didn't start. */
async function runNow(tx: Tx, team: string, clock: Clock, service: Service, r: ProjectRef): Promise<string | undefined> {
  const [project] = await tx<Project[]>`
    select machine_id, project_id, data ->> 'title' as title from projects where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  if (!project) return `There is no bot ${r.machineId}/${r.projectId}.`;
  const run = await getRun(tx, r, true);
  let why: string | undefined;
  if (run.threadId !== undefined) why = "A refresh is already running.";
  else if (!(await active(tx, r, run.watermark, run.nightMs))) why = QUIET;
  else if ((await node(tx, r.machineId)).lacks) why = `Its fleetd is too old: ${await tooOld(tx, r)}.`;
  else why = await held(tx, service, r);
  if (why !== undefined) return why;
  return start(tx, team, clock, r, project.title ?? r.projectId, run, clock.now(), "manual");
}

/** `memory_refresh_run`: Run now on the refresh's row in Settings > Automations. */
export async function memoryRefreshRun({ tx, team, clock, caller, service }: Call, input: MemoryRefreshRunInput): Promise<MemoryRefreshRunOutput> {
  const r = input.projectRef;
  requireRole(caller, "operate", r.machineId);
  if (!(await projectExists(tx, r))) throw unknownProject(r);
  const why = await runNow(tx, team, clock, service, r);
  await wakeRefresh(tx);
  return {
    memoryRefresh: await refreshJob(tx, clock, r),
    ...(why === undefined ? {} : { why }),
    next: why === undefined ? "Refreshing: a line in the chat lists what it changed, with Undo; nothing changed posts nothing." : "Nothing started; the nightly pass goes on as before.",
  };
}

export const REFRESH_JOBS = {
  [TICK]: seeing(everyBot("each round looks which of the workspace's bots has its memory due"), tick),
  // One launch of a project at a time, on any instance.
  [LAUNCH]: seeing(ITS_BOT, outsideJob(launchClaimed, {
    key: (job) => {
      const { team, projectRef: r } = job.data as Launch;
      return `memory-refresh:${team}:${r.machineId}/${r.projectId}`;
    },
  })),
};
