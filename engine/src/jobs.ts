// The hub's timers and in-process locks, as rows any instance can take: a job is claimed by one instance at a
// time, a lease held by one holder, and both run out by themselves when their holder dies. Time is the
// database's, so instances need not agree on a clock. Each function but `jobsLoop` runs inside a team's transaction
// (src/db.ts).
//
// The jobs loop: every instance looks once a second for the teams with a due job of a kind its areas declare, and
// starts each such team's run unless one is under way for it on this instance. A round waits on no team's run, so a
// slow job holds up its own team only. A team's run holds the lease TEAM_LEASE, renewed at each claim, so one
// instance at a time runs a team's jobs, one after another, as the hub does; an instance the others count dead holds
// it no more, so a team whose run died with its instance goes on at the next round. A run takes one job at a time for
// JOB_LEASE_SECONDS, up to JOB_BATCH, and runs each in a transaction of its own, where the handler's writes and the
// job's end commit together. A try counts once its run begins, marked with its claim for an inside job and after
// taking its place and any key for an outside one: a claim whose
// lease ran out before then (it waited for a connection, or its instance stopped) is left to whoever claims it next
// and counts nothing, and a job found begun, its lease run out and no end written, was begun by a run that ended with
// its instance: a failed try (`died`), with the backoff of any, counted as such. A stopping instance starts no team
// and claims no job more, and waits for the runs under way.
//
// An outside job (`outsideJob`: GitHub, a machine) runs its outside part beside the team's run, not in it: the run
// goes on to the team's next job, and the part keeps its own job lease, renewed while it runs, so it still runs once.
// A part with a key holds that key's lease too: two parts of one key never run at once, on any instance, and one that
// finds its key held waits KEY_WAIT_SECONDS, its claim counting no try. An instance runs at most OUTSIDE_PER_TEAM
// parts of one team and OUTSIDE_TOTAL in all, a part's place taken once its job is claimed and held only while it
// runs; past either, the team's runs take only its other jobs. A lease or a key a try holds is its claim's own
// (`claim`), never another try's.
//
// A person's message, a bot's reply and a write to an agent (`messageKind`) wait for none of that: they have a run of
// their own (`runMessages`), which takes no TEAM_LEASE and claims no other job, and places of their own, for each such
// kind MESSAGES_PER_TEAM of a team and OUTSIDE_TOTAL in all on an instance. So neither a scan, a start or a follower's
// transaction holds them up, nor a bot that is slow to start the replies of the others. Their claims, what they read and
// write and their ends take turns for MESSAGES_PER_TEAM connections a team. The job's claim keeps each to one instance,
// a chat's key its replies in order, as for any outside job.
//
// Bounds per instance: the loop's transactions take turns for half the pool's connections, so jobs never take the
// pool from requests, and at most JOB_TEAMS teams run at once; past that, the teams after the last one started go
// first in the next round. A kind this instance doesn't know (a newer release's) it leaves alone, and a team the
// areas don't admit (`Area.admit`) keeps its jobs for later.
//
// A handler that throws leaves its job leased for a while (jobBackoffSeconds: the lease, doubling, at most an hour),
// then it is due again on any instance: a job is tried for as long as it exists, so one whose cause clears (GitHub
// back, a machine online again) goes on by itself. One that lost a deadlock (`conflicted`) goes again in a second, its
// first CONFLICT_TRIES tries: nothing has to clear but the other transaction, which went through. Its row keeps the
// last error's kind and message, and the team's jobs that failed
// JOB_FAILING_TRIES tries or more in a row are counted until they next succeed (`failingJobs`). A kind that caps its own
// tries keeps its rule.
//
// A kind a person waits on (`soonKind`: a chat message for its lead, a lead's reply landing) doesn't wait for the next
// round: the instance that queues one due at once starts its team's run as the transaction commits (`afterCommit`), as
// a round would, the team's lease and the job's claim keeping it to one run on one instance. A run of the team already
// under way here ends after the job it is on and goes once more, the kinds a person waits on first. The loop stays
// behind it: a kick this instance can't take (it stops, it runs JOB_TEAMS teams, another instance runs the team) is
// the next round's. Each such job's pickup is logged with how long it waited.
import { Turns } from "fleetd/hub/intake/preview";
import type { JobHandler, OutsideJob, Service } from "./area.ts";
import { isAwake } from "./awake.ts";
import { refusal } from "./call.ts";
import { TurnsBy } from "./artifacts/turns.ts";
import { afterCommit, type Db, forJob, inTurns, type Turn, type Tx } from "./db.ts";
import { conflicted, failure, kind as kindOf } from "./log.ts";
import { computersRunning, noteError } from "./plugs/frame.ts";
import { jobViewer } from "./sees.ts";
import { forEveryBot } from "./hidden.ts";
import { viewing } from "./viewer.ts";

/**
 * How long a claimed job is its instance's. A handler in a transaction must end within it: one that outlasts it is
 * taken by the next claim as a run that died (a failed try, with its backoff), and its own end then rolls back. An
 * outside part's lease is renewed while it runs.
 */
export const JOB_LEASE_SECONDS = 60;

/**
 * How long a job that walks a backlog of events (the followers: src/tasks/follow.ts, src/chat/follow.ts,
 * src/leads/follow.ts) acts in one run before it commits and leaves the rest to its next run. A run holds its
 * follower's row, and the tasks' follower the tasks' rows and the team's board too, till it commits: a start, a spawn,
 * an append's look for its follower wait for those. Without a budget, a long backlog would hold those locks as
 * long as it lasts, and what waits behind them.
 */
export const WALK_BUDGET_MS = 1_000;
/** Whether a run that began walking at `since` (performance.now()) has had its time. */
export const walked = (since: number): boolean => performance.now() - since >= WALK_BUDGET_MS;
const JOB_BATCH = 20;
/** Teams whose jobs one instance runs at once. */
const JOB_TEAMS = 32;
/** The team's lease its run holds (`acquireLease`): a run that outlasts it may find another instance running the team. */
const TEAM_LEASE = "frame.jobs";
/** Renew TEAM_LEASE when a burst of jobs runs past a third of JOB_LEASE_SECONDS rather than on every job. */
const TEAM_LEASE_RENEW_MS = (JOB_LEASE_SECONDS * 1000) / 3;
/** Outside parts an instance runs at once of one team, and of all teams, in each lane (`Outside`). */
const OUTSIDE_PER_TEAM = 2;
const OUTSIDE_TOTAL = 16;
/** Parts an instance runs at once of one team's jobs of each `messageKind`, and the connections all of them share. */
const MESSAGES_PER_TEAM = 2;
/** Isolated lane for non-critical background outside jobs (telemetry) so slow endpoints never starve product jobs. */
const BACKGROUND_PER_TEAM = 1;
const BACKGROUND_TOTAL = 4;
/** How long an outside job whose key another part holds waits before it is claimed again. */
const KEY_WAIT_SECONDS = 2;
const keyLease = (key: string) => `frame.key:${key}`;
/** Failed tries in a row from which a job counts as failing. */
export const JOB_FAILING_TRIES = 5;
/** How long a job waits after try `attempts` failed: the lease, doubling, at most an hour. */
export const jobBackoffSeconds = (attempts: number) => Math.min(JOB_LEASE_SECONDS * 2 ** Math.max(0, attempts - 1), 3600);
/** How long a job waits whose try lost a deadlock, and how many tries go that soon: past them it backs off as any other. */
const CONFLICT_RETRY_SECONDS = 1;
const CONFLICT_TRIES = 3;
/** The most of an error's message a job's row keeps. */
const ERROR_MAX_CHARS = 1000;

/** A claimed job: `attempts` counts its tries begun, this one included once its run begins. */
export type Job = { jobId: string; kind: string; data: unknown; attempts: number };
/** A job as a claim takes it: the claim's own id, whether a try before it began and left no end, and how long it was due. */
type Claimed = Job & { claim: string; died: boolean; waitedMs: number };

/**
 * The timers that wait while their team is idle (src/awake.ts): each looks at what is live of the team (its linked
 * machines, its running work, its new events), and an idle team has had none for an hour, so a run would find
 * nothing and add its next. A due one of an idle team is parked by the team's run (`due_at` 'infinity', which no look
 * reads), and the team's waking makes it due at once (fleetd_awake()).
 * The kinds that do work while nobody is there (a prune, a queued task's expiry, an automation, the night's memory
 * refresh) aren't here. The train's polls are, but wait only while no PR of the team's is being merged (`parkTimers`).
 */
export const WAIT_WHILE_IDLE: ReadonlySet<string> = new Set([
  // Machines down: told DOWN_AFTER_MS (10 min) after the last one went, well inside the hour (src/tasks/outage).
  "tasks.outage",
  // Running threads gone quiet, and the sweep of streams, orphans and unreachable tasks: running work keeps its team
  // awake (src/tasks/watchdog, src/tasks/sweep).
  "tasks.watchdog",
  "tasks.sweep",
  // A machine whose instance went with its socket, marked offline within 45 s of its last heartbeat (src/link/rows.ts).
  "link.silence",
  // The metrics' catch-up and the hosts' sweep, and agent time's upkeep: no new events while idle (src/status). What is
  // past its time goes by a job that doesn't wait, `status.time_prune`.
  "status.metrics",
  "status.time",
  // The landing scanner's pass, through the team's machines (src/tasks/work/landings.ts).
  "tasks.landings",
  // What those timers queue to do now: the metrics' sweep steps, the scanner's scans, binds and reach checks, and the
  // status sources' follower. Queued by a timer, they wait with it.
  "status.metrics_step",
  "status.fresh",
  "tasks.scan",
  "tasks.bind",
  "tasks.reach",
  // The train's polls of GitHub for each repo and Change: its steps, its watch of the base, people's reviews and the
  // review passes (src/train). Each looks again every 15 to 60 s whatever the train holds, so a team with a train
  // read GitHub and took its locks all the time. While a PR of the team's is in its train's CI, merging or rebasing,
  // or a merged commit's checks are still watched, they run idle or not (`parkTimers`): what the train started lands
  // and is verified. What else they would see (a person's review, merge or label on GitHub, a check that ended) comes
  // as GitHub's own event for the repo, which wakes the team (src/github/webhook.ts), its polls due at once.
  "train.step",
  "train.watch",
  "train.people",
  "train.reviews",
]);

/** The kinds a person waits on, started on commit (`soonKind`). */
const soonKinds = new Set<string>();
// A control operation must still run when both outside slots are busy with ordinary work. The first claim
// of a run looks for it before older jobs, with one extra place per team and a bounded reserve per instance.
const controls = new Set<string>();
/** The kinds that carry a person's message or a bot's words, run beside everything else (`messageKind`). */
const messages = new Set<string>();
/** The loop of each instance with timers, by its Db: a commit on that Db kicks it. */
const kicked = new WeakMap<Db, JobsLoop>();

/** Jobs of `kind` due at once start on the commit that queues them, on that instance, not at the loop's next round. */
export function soonKind(kind: string, control = false): void {
  if (control) controls.add(kind);
  soonKinds.add(kind);
}

/** A `soonKind` of outside jobs that carries a person's message or a bot's words: no other job holds it up. */
export function messageKind(kind: string): void {
  messages.add(kind);
  soonKinds.add(kind);
}

/** What tells every instance of a job a person waits on (src/events.ts). */
const notice = (kind: string) => (messages.has(kind) ? "message=" : "job=");

/**
 * Adds a job, due in `dueInSeconds`. A job wakes no team (src/awake.ts): fleetd's own housekeeping (a holder's link
 * moving to another instance, its events' followers) queues jobs for idle teams all the time, and each would wake its
 * team for another hour. A job that doesn't wait runs for an idle team as for any.
 */
export async function addJob(tx: Tx, kind: string, data: unknown, dueInSeconds = 0): Promise<string> {
  const notify = dueInSeconds <= 0 && soonKinds.has(kind);
  const [row] = notify
    ? await tx<{ job_id: string }[]>`
        insert into jobs (kind, data, due_at) values (${kind}, ${data}::jsonb, now() + make_interval(secs => ${dueInSeconds}))
        returning job_id, pg_notify('fleetd_events', ${notice(kind)}::text || team_id::text)`
    : await tx<{ job_id: string }[]>`
        insert into jobs (kind, data, due_at) values (${kind}, ${data}::jsonb, now() + make_interval(secs => ${dueInSeconds}))
        returning job_id`;
  if (notify) afterCommit(tx, (db, team) => kicked.get(db)?.soon(team, messages.has(kind)));
  return (row as { job_id: string }).job_id;
}

/**
 * The one job of `kind` and exactly `data`, due now: one that waits (for its time, or out its backoff) runs now, and
 * with none waiting one is added. One under way isn't waiting: it may have read what changed before it did.
 */
export async function jobNow(tx: Tx, kind: string, data: unknown): Promise<void> {
  const waiting = await tx`update jobs set due_at = least(due_at, now()), leased_until = null
    where kind = ${kind} and data = ${data}::jsonb and claim is null returning pg_notify('fleetd_events', ${notice(kind)}::text || team_id::text)`;
  if (!waiting.length) await addJob(tx, kind, data);
  else afterCommit(tx, (db, team) => kicked.get(db)?.soon(team, messages.has(kind)));
}

/**
 * `kinds` (joined with commas) as an array written in the statement's own text, not a value of it: a prepared
 * statement's text goes to the database once per connection, its values at every run, and the loop names every kind it
 * runs several times a job (3 KB each). The lists are the code's own, a few per instance, so its statements stay few.
 */
function kindsIn(sql: Pick<Tx, "unsafe">, kinds: string) {
  if (!/^[\w.,-]*$/.test(kinds)) throw new Error("a job kind holds letters, digits, dots, dashes and underscores only");
  return sql.unsafe(`'{${kinds}}'::text[]`);
}

/**
 * Takes up to `limit` due jobs for `leaseSeconds`, of `kinds` only when given, due by `dueBy` (the database's time as
 * text) when given. SKIP LOCKED: two instances claiming at once never wait for each other and never get the same
 * job. A job whose lease ran out (its instance died) is due again.
 *
 * The pick is a MATERIALIZED step of its own, run once: a pick written as `where … in (select … limit n for update
 * skip locked)` may be run again for each row the UPDATE scans (a small table's plan does), and each run then skips
 * the rows the statement already took and answers the next tied one, so one claim took every job due at that time.
 * Jobs due at the same time (one transaction's) go in the order they lie in the table, so as a rule the one added
 * first, and not in the order of their kinds' names, which the plan's index would give.
 */
export async function claimJobs(tx: Tx, limit: number, leaseSeconds: number, kinds?: readonly string[] | string, dueBy?: string, controlFirst = false, beginKinds: readonly string[] | string = ""): Promise<Claimed[]> {
  // No kind holds a comma (src/registry.ts).
  const only = kinds === undefined ? null : typeof kinds === "string" ? kinds : kinds.join(",");
  const readyKinds = typeof beginKinds === "string" ? beginKinds : beginKinds.join(",");
  // No second claim round trip for every ordinary team. Prioritize only the first pick in a batch, so even
  // a steady stream of controls cannot starve the rest of the queue.
  const first = controlFirst
    ? tx`(kind = any (${kindsIn(tx, [...controls].join(","))})) desc, (kind = any (${kindsIn(tx, [...soonKinds].join(","))})) desc,`
    : tx``;
  return await tx<Claimed[]>`
    with picked as materialized (
      select team_id, job_id, started_at is null and kind = any (${kindsIn(tx, readyKinds)}) as ready from jobs
      where due_at <= now() ${dueBy === undefined ? tx`` : tx`and due_at <= ${dueBy}::timestamptz`}
        and (leased_until is null or leased_until < now())
        ${only === null ? tx`` : tx`and kind = any (${kindsIn(tx, only)})`}
      order by ${first} due_at, ctid limit ${limit} for update skip locked)
    update jobs set leased_until = now() + make_interval(secs => ${leaseSeconds}), claim = gen_random_uuid(),
      attempts = jobs.attempts + picked.ready::int, started_at = case when picked.ready then now() else jobs.started_at end
    from picked where jobs.team_id = picked.team_id and jobs.job_id = picked.job_id
    returning jobs.job_id as "jobId", jobs.kind, jobs.data, jobs.attempts, jobs.claim, old.started_at is not null as died,
      greatest(0, round(extract(epoch from now() - jobs.due_at) * 1000))::float8 as "waitedMs"`;
}

export async function finishJob(tx: Tx, jobId: string): Promise<void> {
  await tx`delete from jobs where job_id = ${jobId}`;
}

/** The team's jobs whose last JOB_FAILING_TRIES tries or more all failed: a job's success ends its row, and the count. */
export async function failingJobs(tx: Tx): Promise<number> {
  const [row] = await tx<{ n: string }[]>`select count(*) as n from jobs where attempts >= ${JOB_FAILING_TRIES} and error_kind is not null`;
  return Number(row?.n ?? 0);
}

/** An instance's jobs loop (src/instance.ts): `run` is one round, `stop` ends the loop once the runs under way end. */
export type JobsLoop = {
  /** Starts the due teams' runs, and answers how many of their jobs ran to their end once those runs end. `onLooked` fires right after the due-team query finishes, before waiting for team or outside work. */
  run(onLooked?: (hadDue: boolean) => void): Promise<number>;
  /**
   * Starts the team's run now, not at the next round (a job a person waits on was queued for it): once more after the
   * one under way here, if any. Nothing when the instance stops, runs JOB_TEAMS teams, or the areas don't admit it.
   * `message`: the job is a `messageKind`'s.
   */
  soon(team: string, message?: boolean): void;
  /** Starts nothing more, a round still looking for due teams included, and waits for every round and run under way. */
  stop(): Promise<void>;
};

/** The outside parts on an instance now: how many of each team, and in all. */
type Lane = { readonly perTeam: Map<string, number>; slots: number };
/** The outside parts an instance runs now, their places, and each one's end (true when its job ended). */
type Outside = { readonly lane: Lane; readonly background: Lane; readonly parts: Set<Promise<boolean>> };

/**
 * The loop's state is its instance's: the teams it runs now, the outside parts under way, the last team it started,
 * and its connections' turns.
 */
export function jobsLoop(service: Service, onActivity?: () => void): JobsLoop {
  const running = new Map<string, Promise<number>>();
  const outside: Outside = {
    lane: { perTeam: new Map(), slots: 0 },
    background: { perTeam: new Map(), slots: 0 },
    parts: new Set(),
  };
  const turns = new Turns(Math.max(1, Math.floor(service.config.poolMax / 2)));
  /** Teams kicked while their run here was under way: it goes once more when it ends. */
  const again = new Set<string>();
  const allKinds = [...service.registry.jobs.keys()].filter((kind) => !messages.has(kind));
  const allKindsCsv = allKinds.join(",");
  const messageKinds = [...service.registry.jobs.keys()].filter((kind) => messages.has(kind));
  /** The places of each `messageKind`, and the teams whose run looks for them now (true: once more). */
  const lanes = new Map<string, Lane>(messageKinds.map((kind) => [kind, { perTeam: new Map(), slots: 0 }]));
  const messageRuns = new Map<string, Promise<number>>();
  const messagesAgain = new Set<string>();
  /** Teams one of whose messages may wait for a place: a part that ends looks for it. */
  const short = new Set<string>();
  const teamTurns = new TurnsBy(MESSAGES_PER_TEAM);
  const messageTurns = new Turns(Math.max(1, Math.floor(service.config.poolMax / 2)));
  let looking: Promise<number> | undefined;
  let stopping = false;
  let last = "";

  /** The kinds of `kinds` the areas admit for the team now. */
  const admitted = (team: string, kinds: readonly string[]) =>
    refusal(service, team, { kind: "job" }) ? kinds.filter((jobKind) => !refusal(service, team, { kind: "job", jobKind })) : kinds;

  /** Starts what waits of the team's `messageKind` jobs, beside its run and whatever that is on; `parts` as `startTeam`. */
  function startMessages(team: string, how: string, parts: Promise<boolean>[]): Promise<number> | undefined {
    if (stopping) return undefined;
    if (messageRuns.has(team)) {
      messagesAgain.add(team);
      return undefined;
    }
    if (messageRuns.size >= JOB_TEAMS) return undefined;
    const one = runMessages(team, how, parts)
      .catch((error) => {
        console.error(`jobs: ${failure(error)}`);
        return 0;
      })
      .finally(() => {
        messageRuns.delete(team);
        if (messagesAgain.delete(team)) startMessages(team, "on commit", []);
      });
    messageRuns.set(team, one);
    return one;
  }

  /** Claims the team's due messages, oldest first, and starts each while its kind has a place; they run on beside it. */
  async function runMessages(team: string, how: string, parts: Promise<boolean>[]): Promise<number> {
    const turn = <T>(open: () => Promise<T>): Promise<T> => teamTurns.run(team, () => messageTurns.run(open));
    const db: Turned = { transaction: (of, work) => turn(() => service.db.transaction(of, work)) };
    const kinds = admitted(team, messageKinds);
    for (let i = 0; i < JOB_BATCH && !stopping; i++) {
      const open = kinds.filter((kind) => {
        const lane = lanes.get(kind) as Lane;
        return lane.slots < OUTSIDE_TOTAL && (lane.perTeam.get(team) ?? 0) < MESSAGES_PER_TEAM;
      });
      // Only an instance with timers kicks the next message on its own when a place frees; one without (tests) waits
      // for its caller's next round so a round never leaves background work running after it returns.
      if (service.timers && open.length < kinds.length) short.add(team);
      if (open.length === 0) break;
      let key: string | undefined;
      let begun = false;
      const job = await db.transaction(team, async (tx) => {
        // The instance may have begun to stop while this waited for its turn: the others take what is left.
        if (stopping) return undefined;
        const [one] = await claimJobs(tx, 1, JOB_LEASE_SECONDS, open);
        if (!one || one.died) return one;
        key = (service.registry.jobs.get(one.kind) as OutsideJob).key?.(one);
        if (key === undefined || (await acquireLease(tx, keyLease(key), one.claim, JOB_LEASE_SECONDS))) begun = await begin(tx, one);
        else await tx`update jobs set claim = null, leased_until = now() + make_interval(secs => ${KEY_WAIT_SECONDS}) where job_id = ${one.jobId} and claim = ${one.claim}`;
        return one;
      });
      if (!job) break;
      if (job.died) await died(db, team, job);
      if (!begun) continue;
      console.log(`job ${job.kind} picked up ${job.waitedMs} ms after it was queued (${how})`);
      const lane = lanes.get(job.kind) as Lane;
      const handler = service.registry.jobs.get(job.kind) as OutsideJob;
      take(lane, team);
      const part = startPart(service, db, { lane, parts: outside.parts }, team, job, inTurn(turn, handler), key);
      parts.push(part);
      if (service.timers) {
        void part.then(() => {
          if (short.delete(team)) startMessages(team, "on commit", []);
        });
      }
    }
    return 0;
  }

  /** Starts the team's run, with what it starts beside it in `parts`; undefined when it can't start now. */
  function startTeam(team: string, kinds: readonly string[], dueBy: string | undefined, parts: Promise<boolean>[]): Promise<number> | undefined {
    if (stopping || running.size >= JOB_TEAMS || running.has(team)) return undefined;
    // A team the areas don't admit (held) keeps its jobs until it is admitted again; one admitted for some kinds
    // only (a workspace being moved in, its import) runs those.
    const run = admitted(team, kinds);
    if (run.length === 0) return undefined;
    const one = runTeam(service, turns, outside, parts, team, run, dueBy, () => stopping, () => again.has(team))
      .catch((error) => {
        console.error(`jobs: ${failure(error)}`);
        return 0;
      })
      .finally(() => {
        running.delete(team);
        if (again.delete(team)) startTeam(team, allKinds, undefined, []);
      });
    running.set(team, one);
    return one;
  }

  async function round(onLooked?: (hadDue: boolean) => void): Promise<number> {
    let due: string[];
    let waiting: string[];
    let at: string;
    try {
      // As no team: the function reads the due jobs of every team through one index, as the tables' owner, and
      // answers their teams alone: the look's cost follows the jobs
      // due, never the number of teams.
      const rows = await service.db.sql<{ team: string; message: boolean; at: string }[]>`
        select team, false as message, now()::text as at from fleetd_due_teams(${kindsIn(service.db.sql, allKindsCsv)}) as team
        union all select team, true, now()::text from fleetd_due_teams(${kindsIn(service.db.sql, messageKinds.join(","))}) as team`;
      due = rows.filter((row) => !row.message).map((row) => row.team).sort();
      waiting = rows.filter((row) => row.message).map((row) => row.team);
      at = rows[0]?.at ?? "";
    } finally {
      looking = undefined;
    }
    const any = due.length > 0 || waiting.length > 0;
    onLooked?.(any);
    if (stopping) return 0;
    if (any) onActivity?.();
    // The teams after the last one started first: past JOB_TEAMS, every due team still gets its turn.
    const from = due.findIndex((team) => team > last);
    const order = from <= 0 ? due : [...due.slice(from), ...due.slice(0, from)];
    const started: Promise<number>[] = [];
    const parts: Promise<boolean>[] = [];
    for (const team of waiting) {
      const one = startMessages(team, "by the loop", parts);
      if (one) started.push(one);
    }
    for (const team of order) {
      if (running.size >= JOB_TEAMS) break;
      const one = startTeam(team, allKinds, at, parts);
      if (!one) continue;
      started.push(one);
      last = team;
    }
    const ran = (await Promise.all(started)).reduce((sum, n) => sum + n, 0);
    // The outside parts this round started end too before it answers, though no team's run waits for them.
    return ran + (await Promise.all(parts)).filter(Boolean).length;
  }

  const loop: JobsLoop = {
    run(onLooked) {
      if (stopping || looking || running.size >= JOB_TEAMS) {
        onLooked?.(running.size >= JOB_TEAMS);
        return Promise.resolve(0);
      }
      const started = round(onLooked);
      looking = started;
      return started;
    },
    soon(team, message = false) {
      if (stopping) return;
      onActivity?.();
      if (message) return void startMessages(team, "on commit", []);
      // The run under way took what was due at its look: this one's job is after it.
      if (running.has(team)) again.add(team);
      else startTeam(team, allKinds, undefined, []);
    },
    async stop() {
      stopping = true;
      if (kicked.get(service.db) === loop) kicked.delete(service.db);
      await looking?.catch(() => {});
      await Promise.all([...running.values(), ...messageRuns.values()]);
      await Promise.all(outside.parts);
    },
  };
  // Only an instance with timers is kicked: one without runs its jobs when its caller says (tests).
  if (service.timers) kicked.set(service.db, loop);
  return loop;
}

/**
 * One team's jobs due by the round's look (`dueBy`; undefined, a kick's: due now), one at a time, up to JOB_BATCH: how
 * many ran to their end. A job one of them adds, due at once, is the next round's. An outside job's part is started
 * and left to run beside it, in `parts`.
 */
async function runTeam(
  service: Service,
  turns: Turns,
  outside: Outside,
  parts: Promise<boolean>[],
  team: string,
  kinds: readonly string[],
  dueBy: string | undefined,
  stopping: () => boolean,
  kicked: () => boolean,
): Promise<number> {
  // The loop's own transactions, each in its turn.
  const db = { transaction: <T>(team: string, work: (tx: Tx) => Promise<T>) => turns.run(() => service.db.transaction(team, work)) };
  const holder = service.instance.id;
  const laneOf = (handler: OutsideJob) => (handler.lane === "background" ? outside.background : outside.lane);
  const room = (kind: string) => {
    const handler = service.registry.jobs.get(kind);
    if (!handler || typeof handler === "function") return false;
    if (handler.lane === "background") {
      return outside.background.slots < BACKGROUND_TOTAL && (outside.background.perTeam.get(team) ?? 0) < BACKGROUND_PER_TEAM;
    }
    const control = controls.has(kind);
    return outside.lane.slots < OUTSIDE_TOTAL + (control ? 4 : 0) && (outside.lane.perTeam.get(team) ?? 0) < OUTSIDE_PER_TEAM + (control ? 1 : 0);
  };
  let ran = 0;
  let release = false;
  let leasedAt = Number.NEGATIVE_INFINITY;
  let reservedLane: Lane | undefined;
  let reservedKey: string | undefined;
  const awakeNow = isAwake(service, team);
  const beginSet = new Set(kinds.filter((kind) => typeof service.registry.jobs.get(kind) === "function" && (awakeNow || !WAIT_WHILE_IDLE.has(kind))));
  const beginKindsCsv = [...beginSet].join(",");
  const allKindsCsv = kinds.join(",");
  const eligibleCsv = (): string => {
    const teamOutside = outside.lane.perTeam.get(team) ?? 0;
    const teamBg = outside.background.perTeam.get(team) ?? 0;
    if (
      outside.lane.slots < OUTSIDE_TOTAL &&
      teamOutside < OUTSIDE_PER_TEAM &&
      outside.background.slots < BACKGROUND_TOTAL &&
      teamBg < BACKGROUND_PER_TEAM
    ) {
      return allKindsCsv;
    }
    return kinds
      .filter((kind) => {
        const handler = service.registry.jobs.get(kind);
        return typeof handler === "function" || (handler !== undefined && room(kind));
      })
      .join(",");
  };
  async function releaseIfDone(tx: Tx): Promise<void> {
    const released = await tx`
      delete from leases where name = ${TEAM_LEASE} and holder = ${holder}
        and (select due_at from jobs where due_at <= ${dueBy === undefined ? tx`statement_timestamp()` : tx`${dueBy}::timestamptz`}
          and (leased_until is null or leased_until < statement_timestamp()) and kind = any (${kindsIn(tx, eligibleCsv())})
          order by due_at limit 1) is null
      returning 1`;
    if (released.length) afterCommit(tx, () => { release = false; });
  }
  async function finishAndReleaseIfDone(tx: Tx, job: Claimed): Promise<boolean> {
    const [row] = await tx<{ ended: boolean; released: boolean }[]>`
      with ended as (
        delete from jobs where job_id = ${job.jobId} and claim = ${job.claim} returning 1
      ), released as (
        delete from leases where exists (select 1 from ended) and name = ${TEAM_LEASE} and holder = ${holder}
          and not exists (
            select 1 from jobs where job_id <> ${job.jobId}
              and due_at <= ${dueBy === undefined ? tx`statement_timestamp()` : tx`${dueBy}::timestamptz`}
              and (leased_until is null or leased_until < statement_timestamp())
              and kind = any (${kindsIn(tx, eligibleCsv())})
          )
        returning 1
      )
      select exists (select 1 from ended) as ended, exists (select 1 from released) as released`;
    if (!row?.ended) return false;
    if (row.released) afterCommit(tx, () => { release = false; });
    return true;
  }
  try {
    // A kick ends it after the job it is on, its second at the soonest: the first pick of the next is a person's, and a
    // steady stream of kicks still leaves the oldest job a turn in each.
    for (let i = 0; i < JOB_BATCH && !stopping() && (i < 2 || !kicked()); i++) {
      // Past the outside caps, only the team's other jobs.
      const nowCsv = eligibleCsv();
      if (nowCsv === "") break;
      // The team's lease first: while another instance runs the team, its jobs are that one's. A timer of an idle team
      // isn't run: it and the team's other due timers wait for the team to wake (WAIT_WHILE_IDLE).
      const claimed = await db.transaction(team, async (tx) => {
        const nowMs = service.clock.now();
        if (!release || nowMs - leasedAt >= TEAM_LEASE_RENEW_MS) {
          if (!(await acquireTeamLease(tx, holder))) return [];
          release = true;
          leasedAt = nowMs;
        }
        const jobs = await claimJobs(tx, 1, JOB_LEASE_SECONDS, nowCsv, dueBy, i === 0, beginKindsCsv);
        const job = jobs[0];
        if (job) {
          if (job.died) return jobs;
          if (WAIT_WHILE_IDLE.has(job.kind) && !isAwake(service, team) && (await parkTimers(tx, jobs))) {
            await releaseIfDone(tx);
            return "parked";
          }
          const handler = service.registry.jobs.get(job.kind);
          if (typeof handler !== "function") {
            if (!handler || !room(job.kind)) {
              await tx`update jobs set leased_until = null, claim = null where job_id = ${job.jobId} and claim = ${job.claim}`;
              await releaseIfDone(tx);
              return "parked";
            }
            const lane = laneOf(handler);
            take(lane, team);
            reservedLane = lane;
            if (handler.key) {
              let acquired: boolean;
              await tx`savepoint outside_key`;
              try {
                reservedKey = handler.key(job);
                acquired = await acquireLease(tx, keyLease(reservedKey), job.claim, JOB_LEASE_SECONDS);
              } catch (error) {
                await tx`rollback to savepoint outside_key`;
                console.error(`job ${job.kind}: ${failure(error)}`);
                await releaseLease(tx, TEAM_LEASE, holder);
                return [];
              }
              if (!acquired) {
                await tx`update jobs set claim = null, leased_until = now() + make_interval(secs => ${KEY_WAIT_SECONDS}) where job_id = ${job.jobId} and claim = ${job.claim}`;
                give(lane, team);
                reservedLane = undefined;
                reservedKey = undefined;
                await releaseIfDone(tx);
                return "parked";
              }
            }
          }
          if (beginSet.has(job.kind) || await begin(tx, job)) {
            if (reservedLane) await releaseIfDone(tx);
            return jobs;
          }
        }
        await releaseLease(tx, TEAM_LEASE, holder);
        return [];
      });
      if (claimed === "parked") {
        if (!release) break;
        continue;
      }
      if (claimed.length === 0) {
        release = false;
        break;
      }
      // One, as the claim asks; were it ever more, each is run: a job claimed and left would sit out its lease.
      for (const job of claimed) {
        const handler = service.registry.jobs.get(job.kind);
        if (soonKinds.has(job.kind) && !job.died) console.log(`job ${job.kind} picked up ${job.waitedMs} ms after it was queued (${dueBy === undefined ? "on commit" : "by the loop"})`);
        if (job.died) await died(db, team, job);
        else if (typeof handler === "function") {
          if (await runJob(service, db, team, job, handler, finishAndReleaseIfDone)) ran++;
        } else if (handler && reservedLane) {
          parts.push(startPart(service, db, { lane: reservedLane, parts: outside.parts }, team, job, handler, reservedKey));
          reservedLane = undefined;
          reservedKey = undefined;
        }
      }
      if (!release) break;
    }
  } finally {
    if (reservedLane) give(reservedLane, team);
    if (release) await db.transaction(team, (tx) => releaseLease(tx, TEAM_LEASE, holder));
  }
  return ran;
}

/**
 * In the run's transaction, once this instance last found the team idle: when the database says so too, the team's
 * due timers wait (`due_at` 'infinity'), the claimed ones among them, and true. The team's row in team_awake is taken
 * first, made if need be, so a wake (fleetd_awake()) either comes before and is read here, or waits for this to commit
 * and then finds the timers parked.
 */
async function parkTimers(tx: Tx, claimed: readonly Claimed[]): Promise<boolean> {
  await tx`insert into team_awake (team_id, until) values ((nullif(current_setting('fleetd.team', true), ''))::uuid, '-infinity') on conflict do nothing`;
  const [row] = await tx<{ awake: boolean }[]>`
    select until > now() as awake from team_awake where team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid for update`;
  if (row?.awake !== false) return false;
  // A computer of the team's running keeps it awake whatever its hour (src/awake.ts); a PR its train is merging, or a
  // merged commit whose checks it still watches, keeps its timers and polls running till that ends (WAIT_WHILE_IDLE).
  const [running] = await forEveryBot(tx, "a limited bot's pull request keeps the workspace's timers running like any other", () => tx<{ any: boolean }[]>`
    select ${computersRunning(tx)}
      or (exists (select 1 from jobs where kind in ('train.step', 'train.watch', 'train.people', 'train.reviews') and due_at < 'infinity')
        and (exists (select 1 from changes where state in ('rebasing', 'ci', 'merging')) or exists (select 1 from train_watches))) as any`.execute());
  if (running?.any !== false) return false;
  const kinds = [...WAIT_WHILE_IDLE].join(",");
  const claims = claimed.map((job) => job.claim).join(",");
  await tx`
    update jobs set due_at = 'infinity', leased_until = null, claim = null
    where kind = any (string_to_array(${kinds}, ',')) and due_at <= now()
      and (leased_until is null or leased_until < now() or claim::text = any (string_to_array(${claims}, ',')))`;
  return true;
}

const take = (lane: Lane, team: string) => {
  lane.slots++;
  lane.perTeam.set(team, (lane.perTeam.get(team) ?? 0) + 1);
};
const give = (lane: Lane, team: string) => {
  lane.slots--;
  const left = (lane.perTeam.get(team) ?? 1) - 1;
  if (left > 0) lane.perTeam.set(team, left);
  else lane.perTeam.delete(team);
};

type Turned = { transaction<T>(team: string, work: (tx: Tx) => Promise<T>): Promise<T> };

/**
 * Begins the claim's try, in the caller's transaction: still this claim's, and its lease not run out while the run
 * waited for a connection, it counts, and is marked begun. False, counting nothing, otherwise.
 */
async function begin(tx: Tx, job: Claimed): Promise<boolean> {
  const [row] = await tx<{ attempts: number }[]>`
    update jobs set started_at = now(), attempts = attempts + 1 where job_id = ${job.jobId} and claim = ${job.claim} and leased_until > now()
    returning attempts`;
  if (!row) {
    console.warn(`job ${job.kind}: its claim ran out before its run began; left to the next claim`);
    return false;
  }
  job.attempts = row.attempts;
  return true;
}

/** A job a try began and left with no end (its instance ended mid-run): a failed try, waiting its backoff. */
async function died(db: Turned, team: string, job: Claimed): Promise<void> {
  console.error(`job ${job.kind} died (try ${job.attempts}): its run ended with its instance`);
  await db.transaction(team, (tx) => tx`
    update jobs set started_at = null, claim = null, leased_until = now() + make_interval(secs => ${jobBackoffSeconds(job.attempts)}),
      error_kind = 'died', error_message = 'its run ended with its instance, before it finished'
    where job_id = ${job.jobId} and claim = ${job.claim}`);
}

/** The longest a job waits for a time its error names (GitHub's rate limit lifts within the hour). */
const RETRY_AT_MAX_SECONDS = 3600;

/**
 * When a try's error says to try again (`retryAtMs`, ms since the epoch: GitHub's rate limit lifting, src/github's
 * `GithubError` and the train's `GithubRateLimited`), else undefined.
 */
export function retryAtOf(error: unknown): number | undefined {
  const at = (error as { retryAtMs?: unknown } | null)?.retryAtMs;
  return typeof at === "number" && Number.isFinite(at) ? at : undefined;
}

/**
 * A try that threw: the job waits its backoff, its row keeping the error. One whose error names when to try again (a
 * spent rate limit) waits until then, a second at least and an hour at most, as no failed try: nothing is wrong with
 * it, so its tries don't count towards the failing jobs and its next backoff doesn't grow.
 */
async function failed(service: Service, db: Turned, team: string, job: Claimed, error: unknown, nowMs: number): Promise<void> {
  const at = retryAtOf(error);
  if (at !== undefined) {
    const seconds = Math.min(Math.max(Math.ceil((at - nowMs) / 1000), 1), RETRY_AT_MAX_SECONDS);
    const message = (error instanceof Error ? error.message : String(error)).slice(0, ERROR_MAX_CHARS);
    console.info(`job ${job.kind} waits ${seconds} s: ${message}`);
    await db.transaction(team, (tx) => tx`
      update jobs set started_at = null, claim = null, leased_until = now() + make_interval(secs => ${seconds}), attempts = greatest(attempts - 1, 0),
        error_kind = 'waiting', error_message = ${message}
      where job_id = ${job.jobId} and claim = ${job.claim}`);
    return;
  }
  const seconds = !conflicted(error) ? jobBackoffSeconds(job.attempts)
    : job.attempts <= CONFLICT_TRIES ? CONFLICT_RETRY_SECONDS : jobBackoffSeconds(job.attempts - CONFLICT_TRIES);
  console.error(`job ${job.kind} failed (try ${job.attempts}): ${failure(error)}`);
  noteError(service, error, { in: "job", kind: job.kind, team });
  const message = (error instanceof Error ? error.message : String(error)).slice(0, ERROR_MAX_CHARS);
  await db.transaction(team, (tx) => tx`
    update jobs set started_at = null, claim = null, leased_until = now() + make_interval(secs => ${seconds}),
      error_kind = ${kindOf(error)}, error_message = ${message}
    where job_id = ${job.jobId} and claim = ${job.claim}`);
}

/**
 * A job run in its transaction, with its end, once its try is marked begun in one before: true when it ran to its
 * end. Its end commits only while the job is still this claim's.
 */
async function runJob(
  service: Service,
  db: Turned,
  team: string,
  job: Claimed,
  handler: JobHandler,
  finishAndReleaseIfDone: (tx: Tx, job: Claimed) => Promise<boolean>,
): Promise<boolean> {
  try {
    // Its transaction, should it hold its connection long, says in the log which job it was.
    return await forJob(job.kind, () => viewing(jobViewer(job.kind, handler, job.data), () => db.transaction(team, async (tx) => {
      const [row] = await tx<{ live: boolean }[]>`select leased_until > now() as live from jobs where job_id = ${job.jobId} and claim = ${job.claim}`;
      if (!row) return false;
      if (!row.live) {
        // Its lease ran out while it waited for a connection again: begun but never run, it counts nothing.
        await tx`update jobs set started_at = null, attempts = attempts - 1, claim = null where job_id = ${job.jobId} and claim = ${job.claim}`;
        console.warn(`job ${job.kind}: its claim ran out before its run began; left to the next claim`);
        return false;
      }
      await handler({ tx, team, clock: service.clock, service }, job);
      // Still this claim's (another, finding it run out, may have taken it since): else all it wrote rolls back.
      if (!(await finishAndReleaseIfDone(tx, job))) throw new Superseded();
      return true;
    })));
  } catch (error) {
    if (error instanceof Superseded) {
      console.warn(`job ${job.kind}: another claim took it while it ran; what it wrote is undone`);
      return false;
    }
    await failed(service, db, team, job, error, service.clock.now());
    return false;
  }
}

/** A run whose job another claim took meanwhile: its transaction rolls back. */
class Superseded extends Error {}

/** `handler`, its own transactions each waiting for `turn` while it runs; what it leaves running after its end doesn't. */
const inTurn = (turn: Turn, handler: OutsideJob): OutsideJob => ({
  ...handler,
  async outside(run, job) {
    let ended = false;
    try {
      await inTurns((open) => (ended ? open() : turn(open)), () => handler.outside(run, job));
    } finally {
      ended = true;
    }
  },
});

function startPart(service: Service, db: Turned, outside: { readonly lane: Lane; readonly parts: Set<Promise<boolean>> }, team: string, job: Claimed, handler: OutsideJob, key: string | undefined): Promise<boolean> {
  const part: Promise<boolean> = runOutside(service, db, team, job, handler, key)
    .catch((error) => {
      console.error(`job ${job.kind}: ${failure(error)}`);
      return false;
    })
    .finally(() => {
      give(outside.lane, team);
      outside.parts.delete(part);
    });
  outside.parts.add(part);
  return part;
}

/** An outside job's part, its claim's lease (and its key's) renewed while it runs; true when it ran to its end. */
async function runOutside(service: Service, db: Turned, team: string, job: Claimed, handler: OutsideJob, key: string | undefined): Promise<boolean> {
  // Out of turn: a renewal is short, and mustn't wait behind slow jobs past the lease.
  const renewing = setInterval(
    () =>
      void service.db
        .transaction(team, async (tx) => {
          await tx`update jobs set leased_until = now() + make_interval(secs => ${JOB_LEASE_SECONDS}) where job_id = ${job.jobId} and claim = ${job.claim}`;
          if (key !== undefined) await tx`update leases set expires_at = now() + make_interval(secs => ${JOB_LEASE_SECONDS}) where name = ${keyLease(key)} and holder = ${job.claim}`;
        })
        .catch((error) => console.error(`job ${job.kind}: its lease wasn't renewed: ${failure(error)}`)),
    (JOB_LEASE_SECONDS * 1000) / 3,
  );
  try {
    try {
      await forJob(job.kind, () => viewing(jobViewer(job.kind, handler, job.data), () => handler.outside({ team, clock: service.clock, service }, job)));
    } finally {
      clearInterval(renewing);
    }
    const done = await db.transaction(team, async (tx) => {
      const deleted = await tx`delete from jobs where job_id = ${job.jobId} and claim = ${job.claim} returning 1`;
      if (key !== undefined) await releaseKey(service, tx, key, job);
      return deleted;
    });
    return done.length > 0;
  } catch (error) {
    try {
      await failed(service, db, team, job, error, service.clock.now());
    } finally {
      if (key !== undefined) await db.transaction(team, (tx) => releaseKey(service, tx, key, job));
    }
    return false;
  }
}

/**
 * Releases `key`'s lease, which `job` held, and unparks any other outside job waiting on it (`KEY_WAIT_SECONDS`) so it
 * runs at once: one parked after this transaction began too, so its times are held against the statement's, not now().
 */
async function releaseKey(service: Service, tx: Tx, key: string, job: Claimed): Promise<void> {
  const released = await tx`delete from leases where name = ${keyLease(key)} and holder = ${job.claim} returning 1`;
  if (released.length === 0) return;
  const keyedKinds = [...service.registry.jobs.entries()]
    .filter(([, h]) => typeof h !== "function" && h.key !== undefined)
    .map(([kind]) => kind);
  if (keyedKinds.length === 0) return;
  const parked = await tx<Job[]>`
    select job_id as "jobId", kind, data, attempts from jobs
    where kind = any (${kindsIn(tx, keyedKinds.join(","))}) and job_id <> ${job.jobId}
      and due_at <= statement_timestamp() and claim is null and started_at is null
      and leased_until > statement_timestamp() and leased_until <= statement_timestamp() + make_interval(secs => ${KEY_WAIT_SECONDS})
      and (error_kind is null or error_kind <> 'waiting')`;
  const ids: string[] = [];
  let notify: string | undefined;
  for (const candidate of parked) {
    const handler = service.registry.jobs.get(candidate.kind);
    if (typeof handler === "function" || !handler?.key) continue;
    let candidateKey: string;
    try {
      candidateKey = handler.key(candidate);
    } catch {
      continue;
    }
    if (candidateKey !== key) continue;
    ids.push(candidate.jobId);
    if (soonKinds.has(candidate.kind)) notify = candidate.kind;
  }
  if (ids.length === 0) return;
  const woke = notify !== undefined
    ? await tx`
        update jobs set leased_until = null
        where job_id = any (string_to_array(${ids.join(",")}, ',')::uuid[]) and claim is null
        returning pg_notify('fleetd_events', ${notice(notify)}::text || team_id::text)`
    : await tx`
        update jobs set leased_until = null
        where job_id = any (string_to_array(${ids.join(",")}, ',')::uuid[]) and claim is null
        returning 1`;
  if (woke.length > 0 && notify !== undefined) {
    const message = messages.has(notify);
    afterCommit(tx, (d, t) => kicked.get(d)?.soon(t, message));
  }
}

/**
 * Takes or renews the lease `name` for `holder`; false while another holds it and it hasn't run out. A holder that
 * begins with its instance's id (`<instance id>:<its own>`) holds it no longer than its instance lives: once the
 * others count that one dead (its row swept, src/instance.ts), its work died with it, and the lease is free.
 */
export async function acquireLease(tx: Tx, name: string, holder: string, seconds: number): Promise<boolean> {
  const rows = await tx`
    insert into leases (name, holder, expires_at) values (${name}, ${holder}, now() + make_interval(secs => ${seconds}))
    on conflict (team_id, name) do update set holder = excluded.holder, expires_at = excluded.expires_at
      where leases.holder = excluded.holder or leases.expires_at < now() or ${ofTheDead(tx)}
    returning name`;
  return rows.length === 1;
}

/** In a statement on `leases`: the row's holder names its instance, and that instance is gone. */
export const ofTheDead = (tx: Tx) => tx`(substr(leases.holder, 37, 1) = ':'
  and not exists (select 1 from instances where instance_id::text = substr(leases.holder, 1, 36)))`;

/**
 * The team's lease TEAM_LEASE for this instance's run: as `acquireLease`, and also from an instance the others count
 * dead (its row swept, src/instance.ts), whose run died with it, so the team's jobs don't wait out its lease.
 */
async function acquireTeamLease(tx: Tx, holder: string): Promise<boolean> {
  const rows = await tx`
    insert into leases (name, holder, expires_at) values (${TEAM_LEASE}, ${holder}, now() + make_interval(secs => ${JOB_LEASE_SECONDS}))
    on conflict (team_id, name) do update set holder = excluded.holder, expires_at = excluded.expires_at
      where leases.holder = excluded.holder or leases.expires_at < now()
        or not exists (select 1 from instances where instance_id::text = leases.holder)
    returning name`;
  return rows.length === 1;
}

/**
 * Runs `work` while `holder` holds lease `name` (taken already), renewing it every third of `seconds` so a slow `work`
 * never lets it run out. A renewal only extends it while `holder` still holds it: one that ran out and was taken stays
 * the other holder's.
 */
export async function keepingLease<T>(service: Service, team: string, name: string, holder: string, seconds: number, work: () => Promise<T>): Promise<T> {
  // Out of turn, as a job's own lease: a renewal is short, and mustn't wait behind slow work past the lease.
  const renewing = setInterval(
    () =>
      void service.db
        .transaction(team, (tx) => tx`update leases set expires_at = now() + make_interval(secs => ${seconds}) where name = ${name} and holder = ${holder}`)
        .catch((error) => console.error(`lease ${name}: not renewed: ${failure(error)}`)),
    (seconds * 1000) / 3,
  );
  try {
    return await work();
  } finally {
    clearInterval(renewing);
  }
}

export async function releaseLease(tx: Tx, name: string, holder: string): Promise<void> {
  await tx`delete from leases where name = ${name} and holder = ${holder}`;
}

/**
 * For an instance that is alone (src/instance.ts `Options.alone`), before it claims anything: the team's claimed jobs
 * and the keys they hold are free now, not once they run out, as whoever claimed them is gone. One whose run had begun
 * is still a run that died with its instance (`died`): a failed try that waits its backoff.
 */
export async function freeClaims(tx: Tx): Promise<void> {
  await tx`update jobs set leased_until = null where claim is not null`;
  await tx`delete from leases where starts_with(name, ${keyLease("")})`;
}
