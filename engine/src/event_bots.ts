// Which bot a live event is about, so whoever may not see that bot never gets it.
//
// An event about a bot names it when it is written: `machineId` and `projectId`, or `data.projectRef`. Kinds that are
// about no bot, or about either one bot or everyone, stand below, each with why. A kind in none of the lists that is
// written without a bot is logged once (`missing`, called by `append`), and is shown to nobody a bot is hidden from.
//
// A kind in `BY_THREAD` names the thread, and the machine and folder it runs in: a bot's thread may run on another
// computer than the bot's own, so its bot is looked up here from the thread. Each leaves that list once whoever writes
// it names the bot itself.
//
// Nothing here runs while a workspace limits no bot.
import type { HubEvent, KnownHubEventType, ProjectRef } from "fleetd/contracts";
import type { Tx } from "./db.ts";
import type { NewEvent } from "./events.ts";
import type { Hidden } from "./hidden.ts";
import { botKey } from "./viewer.ts";

const machine = "a computer: its bots are told by their own events";
const own = "one person's own list, sent to that person alone";
const workspace = "a setting of the whole workspace";

/** Kinds about no bot. */
export const NO_BOT: Readonly<Partial<Record<KnownHubEventType, string>>> = {
  "machine.online": machine,
  "machine.offline": machine,
  "machine.degraded": machine,
  "machine.slept": machine,
  "machine.linked": machine,
  "machine.hosts": machine,
  "machine.guard": machine,
  "machine.claude_login": machine,
  "machine.recovery_paused": machine,
  "machine.removed": machine,
  "machine.down": machine,
  "machine.back": machine,
  "machine_add.step": "a computer being added",
  "doctor.changed": "the workspace's own checks",
  "people.changed": "the workspace's people",
  "key.paired": "a person's new device",
  "pair.wrong_codes": "codes typed wrong for the workspace",
  "personal_computer.changed": "a person's own computer, sent to that person alone",
  "sidebar.order": own,
  "chat.pins": own,
  "chat.reads": own,
  "chat.sections": own,
  "inbox.changed": own,
  "ai_models.changed": workspace,
  "ai_connections.changed": workspace,
  "tool_options.changed": workspace,
  "hub.update": "fleetd's own version",
  "source.stale": "one of the services the workspace's numbers come from",
  "source.fresh": "one of the services the workspace's numbers come from",
  "project.clone_progress": "a repo being cloned for a bot that doesn't exist yet",
  "project.add_failed": "a bot that was never made",
  "usage.breaker": "an AI account's pause, for every bot that uses it",
  "usage.resumed": "an AI account's pause, for every bot that uses it",
};

/** Kinds about one bot, which they then name, or about the whole workspace. */
export const BOT_OR_WORKSPACE: Readonly<Partial<Record<KnownHubEventType, string>>> = {
  "agents.cap": "a bot's limit of agents, a computer's or the workspace's",
  "ai_picks.changed": "a bot's models, or the workspace's defaults",
  "decision.recorded": "a bot's decision, or one for every bot",
  "decision.retired": "a bot's decision, or one for every bot",
  "mcp.oauth": "a connection of one bot, or of every bot",
  "memory.changed": "a bot's memory, or a person's own, which is told without its contents",
  "prompt.changed": "a bot's instructions, or everyone's",
  "prompt.default_changed": "fleetd's own instructions, or a bot's copy of them",
  "skills.changed": "a bot's skills, or the workspace's",
  "vault.changed": "a bot's variables, or the workspace's vault",
  "vault.used": "a bot's use of the vault, or a person's",
  "work.claimed": "a bot's work, or a person's own",
  "work.ended": "a bot's work, or a person's own",
};

const thread = "names the thread and where it runs";

/** Kinds still written without their bot, which is looked up from the thread: this list only gets shorter. */
export const BY_THREAD: Readonly<Partial<Record<KnownHubEventType, string>>> = {
  "thread.started": thread,
  "thread.completed": thread,
  "thread.failed": thread,
  "thread.interrupted": thread,
  "thread.usage_limited": thread,
  "thread.waiting": thread,
  "thread.orphaned": thread,
  "steer.queued": thread,
  "steer.delivered": thread,
  "steer.acknowledged": thread,
  "steer.unacknowledged": thread,
  "steer.failed": thread,
  "steer.withdrawn": thread,
  "wake.fired": thread,
  "wake.missed": thread,
  "write.delivered": thread,
  "write.expired": thread,
  "write.waiting": thread,
  "usage.key_fallback": thread,
};

type Named = Pick<NewEvent, "type" | "machineId" | "projectId" | "threadId" | "data">;
const isRef = (v: unknown): v is ProjectRef => !!v && typeof v === "object" && typeof (v as ProjectRef).machineId === "string" && typeof (v as ProjectRef).projectId === "string";

/** The bots `event` names itself. */
export function named(event: Named): ProjectRef[] {
  const data = (event.data && typeof event.data === "object" ? event.data : {}) as { projectRef?: unknown; projectId?: unknown };
  const out: ProjectRef[] = [];
  if (event.machineId !== undefined && event.projectId !== undefined) out.push({ machineId: event.machineId, projectId: event.projectId });
  // `project.erased` keeps its bot's id beside its title.
  else if (event.machineId !== undefined && typeof data.projectId === "string") out.push({ machineId: event.machineId, projectId: data.projectId });
  if (isRef(data.projectRef) && !out.some((r) => botKey(r) === botKey(data.projectRef as ProjectRef))) out.push(data.projectRef);
  return out;
}

const listed = (type: string) => type in NO_BOT || type in BOT_OR_WORKSPACE || type in BY_THREAD;
const missed = new Set<string>();
/** The kinds this process wrote without a bot that no list above holds. */
export const missingBots = (): ReadonlySet<string> => missed;

/** Says once per kind that `event`, as it is stored, was written without its bot. */
export function missing(event: Named): void {
  if (listed(event.type) || missed.has(event.type) || named(event).length > 0) return;
  missed.add(event.type);
  console.error(`events: ${event.type} was written without its bot: nobody a bot is hidden from gets it (src/event_bots.ts)`);
}

/**
 * The bots an event is about, as `<machine>/<project>`: someone gets it who sees every one of `all`, and one of `any`
 * when it holds some. `everyone`: no bot's.
 */
export type About = "everyone" | { all: ReadonlySet<string>; any: ReadonlySet<string> };

/** Whether someone `hidden` is hidden from gets an event about `about`: never one whose bot can't be told. */
export function shows(about: About | undefined, hidden: Hidden): boolean {
  if (hidden.bots.size === 0 || about === "everyone") return true;
  if (!about || about.all.size + about.any.size === 0) return false;
  for (const bot of about.all) if (hidden.bots.has(bot)) return false;
  for (const bot of about.any) if (!hidden.bots.has(bot)) return true;
  return about.any.size === 0;
}

type Row = { i: number; how: "bot" | "given" | "thread" | "holder" | "folder" | "past"; bot: string };

/**
 * Which bots each of `events` is about, by `seq`; an event missing from the answer can't be told. A repo of bots is a
 * project of its own: an event of it is about the bots that hold it, and whoever sees one of them gets it.
 * `tx` must see every bot (`bySystem`, or `seeingAll` of src/hidden.ts): a thread it finds nobody's is then nobody's.
 */
export async function aboutBots(tx: Tx, events: readonly HubEvent[]): Promise<Map<number, About>> {
  const out = new Map<number, About>();
  const asked: { i: number; m: string; p?: string; t?: string }[] = [];
  for (const event of events) {
    const { type, machineId, threadId, seq: i } = event;
    const bots = named(event);
    if (type in NO_BOT) out.set(i, "everyone");
    else if (bots.length > 0 && (threadId === undefined || !(type in BY_THREAD))) for (const bot of bots) asked.push({ i, m: bot.machineId, p: bot.projectId });
    else if (machineId !== undefined && threadId !== undefined) asked.push({ i, m: machineId, t: threadId, ...(event.projectId === undefined ? {} : { p: event.projectId }) });
    // Data over its size is dropped whole, and the bot it named with it.
    else if (type in BOT_OR_WORKSPACE && (event.data as { truncated?: unknown } | undefined)?.truncated !== true) out.set(i, "everyone");
  }
  if (asked.length === 0) return out;
  const rows = await tx<Row[]>`
    with a as materialized (
      select r.i, r.m, r.t, coalesce(r.p, (select th.project_id from threads th where th.machine_id = r.m and th.thread_id = r.t)) as p
      from jsonb_to_recordset(${asked}::jsonb) as r(i bigint, m text, p text, t text))
    select a.i::float8 as i, case when x.project_id is null then 'given' else 'bot' end as how, a.m || '/' || a.p as bot
      from a left join projects x on x.machine_id = a.m and x.project_id = a.p where a.p is not null
    union all select a.i::float8, 'thread', l.machine_id || '/' || l.project_id from a join leads l on l.thread_id = a.t
    union all select a.i::float8, 'thread', k.machine_id || '/' || k.project_id from a join tasks k on k.thread_id = a.t
    union all select a.i::float8, 'thread', k.machine_id || '/' || k.project_id from a join task_threads p on p.thread_id = a.t join tasks k on k.n = p.n
    union all select a.i::float8, 'holder', r.machine_id || '/' || r.project_id from a join repos r on r.checkout_machine_id = a.m and r.checkout_project_id = a.p
    union all select a.i::float8, 'folder', c.bot_machine_id || '/' || c.bot_project_id from a join project_checkouts c on c.run_machine_id = a.m and c.node_project_id = a.p
    union all select a.i::float8, 'past', b.bot_machine_id || '/' || b.bot_project_id from a join bot_places b on b.machine_id = a.m and b.folder = a.p where a.t is not null`;
  const found = new Map<number, Row[]>();
  for (const row of rows) found.set(row.i, [...(found.get(row.i) ?? []), row]);
  const threads = new Set(asked.filter((ask) => ask.t !== undefined).map((ask) => ask.i));
  for (const [i, all] of found) {
    const of = (...hows: Row["how"][]) => new Set(all.filter((row) => hows.includes(row.how)).map((row) => row.bot));
    if (threads.has(i)) {
      // Whose thread it is, or, once nothing says, every bot that works or worked where it ran.
      const known = of("thread").size > 0 ? of("bot", "thread") : of("bot", "holder", "folder", "past");
      // A place kept without its bot (`/`) is of one nobody can tell, and so is the event.
      if (known.size > 0 && !known.has("/")) out.set(i, { all: known, any: new Set() });
      continue;
    }
    // A bot's own folder may hold another bot's checkout too: the event is the first one's. One of a bot that is gone
    // (`project.erased`) still names it.
    const folders = of("bot").size > 0 ? of("holder") : of("holder", "folder");
    out.set(i, { all: of("bot", "given"), any: folders });
  }
  return out;
}
