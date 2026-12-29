// A team's own machines run the node build of the fleetd commit this service is made with (the hub's hub/update
// `update` loop, its nodes' parts): on a self-hosted workspace the hub updates itself, then each of its nodes to its
// own build. Here the service is deployed, never updated by a team, so a machine's node follows the service: the build
// rollout.json lists for its fleetd commit (src/plugs/frame.ts `builtFrom`; "the pinned commit" here), never newer;
// rollout.json as fleetd signed it, read out of the release's rollout.signed (src/fleetd_build.ts `readRollout`), and
// never an older one than any instance has read (`newestAmong`). fleetd's Edge publishes a build for only some of
// main's commits (a newer merge cancels or skips the run of one still waiting), and the service may be made with any of
// them: when the pinned commit has no build, a machine gets the newest build that commit contains (`pinOrBefore`, by
// GitHub's compare); so too when rollout.json has dropped its build (it keeps few builds older than the newest at
// everyone). Without this fallback, a pinned commit with no build would leave linked machines on an older build even
// after newer builds roll out to everyone. The node's own update does the work, unchanged (`node_action` `update` with
// the build's number and checksums): it downloads that build, restarts on it, and its watcher puts the build before
// back when the new one doesn't come up healthy and link again.
//
// When: every link's hello (src/link/socket.ts) queues the machine's job unless it runs the build already. A deploy
// closes every link, so each machine links again on the new instances and is looked at. Staged: a team's machines
// start a share of NODE_UPDATE_SPREAD_MS after the instance started, by the team's bucket (0-99), so a deploy's new
// build reaches the teams over half an hour, not all at once; and one machine of a team updates at a time.
//
// How, as the hub's `updateNode`: the node holds its agents between steps (`hold`; agents whose session hosts carry on
// through the restart aren't held) and the job waits, at most NODE_DRAIN_MS, for those mid-step and the machine's live
// sessions; then asks the update and watches the machine link again. On the build: done. On the build before: rolled
// back, its self-check failed. A build that rolled back or failed on a machine is never asked of it again (the hub's
// `refusedForGood`): the next pinned commit's build is.
//
// Each run is short and holds no transaction while a machine answers: the update's state is the machine's row in
// `node_updates`, and the job adds its next run while it waits, so a stopping instance leaves nothing half done and
// the next run, on any instance, goes on from the row. Only an instance on the newest release runs a step: at a
// rolling deploy, one still on the release before (made with the older fleetd) would judge a machine by the old build
// and end its job, so it leaves the job for later; a deploy that rolled back makes that release the newest again.
//
// fleetd's computers are not the team's machines: the team's hosted machine (RUNNER_ID) and a runner are left alone.
import { createHash } from "node:crypto";
import { PROTOCOL as HOST_PROTOCOL } from "fleetd/box/host_link";
import { NodeCommandError } from "fleetd/hub/link/commands";
import { CAP_SELF_UPDATE, CAP_UPDATE_BUILD, CAP_UPDATE_HOLD } from "fleetd/shared/node_link";
import { CAP_RUNNER, RUNNER_ID } from "fleetd/shared/sandbox";
import { addJob, failure, type Job, outsideJob, perInstance, type Service, type Tx } from "../area.ts";
import { type Among, type Newest, readRollout } from "../fleetd_build.ts";
import { links, refusedFrame } from "../link/links.ts";
import { machine, machineLink, onNewest } from "../link/rows.ts";
import { liveOn } from "./roles.ts";
import { builtFrom } from "../plugs/frame.ts";

export const NODE_UPDATE = "machines.node_update";
/** How long a node's agents get to finish their step before it restarts (the hub's DRAIN_MINUTES). */
export const NODE_DRAIN_MS = 2 * 60_000;
/** How long after an instance starts its last team's machines start updating: the stage by the team's bucket. */
export const NODE_UPDATE_SPREAD_MS = 30 * 60_000;
/** How long a node gets to answer its update: it downloads the build first (the hub's wait for `update`). */
const ANSWER_MS = 600_000;
/**
 * After the answer, how long it gets to link again, on the new build or the one put back: past its watcher's longest
 * wait (fleetd's update/finish WATCH_MAX_MS, 542 s: no export of the package), with the hub's slack.
 */
const RESTART_MS = 572_000;
/** How long rollout.json's answer is kept: a halt or a pull there reaches the next update within it. */
const TARGET_KEPT_MS = 60_000;
/** The longest a refusal waits to read the build for its advice: well inside the write queue's 15 s. */
const ADVICE_MS = 5_000;
/** Until rollout.json lists a build the pinned commit contains: a look this often, so many times. */
const LOOK_AGAIN_SECONDS = 300;
const LOOK_TRIES = 12;
/** An instance on an older release than the newest leaves a step to the others for this long (a deploy's switch). */
const NOT_NEWEST_SECONDS = 30;
/** Another machine's drain blocks the team's next one while it ended less than this ago (an offline one's goes stale). */
const DRAIN_STALE_MS = 60_000;

/** The build a machine is sent to: the pinned commit's, as rollout.json lists it. */
export type NodeTarget = {
  /** What the node reports: `0.9.155+20261203.2ae4233`. */
  version: string;
  /** Its number, its own release `build-<number>`. */
  build: string;
  /** Its CLI builds' SHA-256s, by asset. */
  sha256: Record<string, string>;
  /** Halted or pulled in the rollout: nobody is sent it. */
  held?: string;
};

/** A published build's version (fleetd's update/version RELEASED): `0.<minor>.<patch>+<UTC day>.<commit>`. */
const RELEASED = /^v?(\d+)\.(\d+)\.(\d+)\+\d{8}(?:\.|$)/;

/**
 * How two published builds order by their numbers; undefined when either isn't one (a day-numbered or local build).
 * fleetd's own `versionCmp` isn't exported by the package: this is its rule for published builds.
 */
export function releasedCmp(a: string, b: string): -1 | 0 | 1 | undefined {
  const x = RELEASED.exec(a.trim());
  const y = RELEASED.exec(b.trim());
  if (!x || !y) return undefined;
  for (let i = 1; i <= 3; i++) {
    const d = Number(x[i]) - Number(y[i]);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** The node runs the target or newer: never sent backwards. */
const runsTarget = (nodeVersion: string, target: NodeTarget): boolean => nodeVersion === target.version || (releasedCmp(nodeVersion, target.version) ?? -1) >= 0;

/** A build in words, as fleetd's versionLabel reads a published one: `0.9.155`. */
const label = (version: string) => RELEASED.exec(version.trim())?.slice(1, 4).join(".") ?? version;

/** The pinned commit's build from rollout.json's text, or undefined when it isn't listed (yet) or reads wrong. */
function pinTarget(rollout: unknown, commit: string): NodeTarget | undefined {
  const builds = (rollout as { builds?: unknown })?.builds;
  if (!Array.isArray(builds)) return undefined;
  const b = builds.find((x) => (x as { commit?: unknown })?.commit === commit) as Record<string, unknown> | undefined;
  if (!b || typeof b.version !== "string" || typeof b.build !== "string") return undefined;
  if (!RELEASED.test(b.version) || !/^\d+\.\d+\.\d+$/.test(b.build)) return undefined;
  const sums = b.sha256 as Record<string, unknown> | undefined;
  if (!sums || typeof sums !== "object" || Object.keys(sums).length === 0) return undefined;
  if (!Object.values(sums).every((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h))) return undefined;
  const held = typeof b.pulledAt === "string" ? "pulled" : typeof b.haltedAt === "string" ? "halted" : undefined;
  return { version: b.version, build: b.build, sha256: sums as Record<string, string>, ...(held ? { held } : {}) };
}

/** Whether the pinned commit contains `commit` (it is that one, or before it on main); throws when it can't tell. */
export type Contains = (commit: string) => Promise<boolean>;

/**
 * The build the teams' machines run: the pinned commit's own, or, when rollout.json doesn't list that commit, the
 * newest build it contains, never one newer than it. Builds are listed newest first, so the first it contains is the
 * one.
 */
export async function pinOrBefore(rollout: unknown, commit: string, contains: Contains): Promise<NodeTarget | undefined> {
  const own = pinTarget(rollout, commit);
  if (own) return own;
  const builds = (rollout as { builds?: unknown })?.builds;
  if (!Array.isArray(builds)) return undefined;
  for (const b of builds) {
    const c = (b as { commit?: unknown })?.commit;
    if (typeof c !== "string" || !/^[0-9a-f]{40}$/.test(c)) continue;
    const target = pinTarget(rollout, c);
    if (target && (await contains(c))) return target;
  }
  return undefined;
}

/** What GitHub's compare said, by `<build commit>...<pinned commit>`: a pair's answer never changes, so each is asked
 * once. */
const compared = new Map<string, boolean>();

/** The pinned commit `pin` contains `commit`, by GitHub's compare of the two: it is that one, or ahead of it. */
export const containsBy =
  (pin: string, fetcher: typeof fetch = fetch): Contains =>
  async (commit) => {
    const key = `${commit}...${pin}`;
    const known = compared.get(key);
    if (known !== undefined) return known;
    const answer = await fetcher(`https://api.github.com/repos/unlaboredlabs/fleetd/compare/${key}`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "fleetd" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!answer.ok) throw new Error(`GitHub's compare of ${commit.slice(0, 7)}...${pin.slice(0, 7)} answered ${answer.status}`);
    const { status } = (await answer.json()) as { status?: unknown };
    const yes = status === "ahead" || status === "identical";
    compared.set(key, yes);
    return yes;
  };

/** The bucket, 0-99, a team falls in (as fleetd's rollout buckets a hub by its id). */
const bucketOf = (team: string): number => createHash("sha256").update(team).digest().readUInt32BE(0) % 100;

/** What an instance keeps for the updates: where the pinned commit's build is read from, and the waits; a test sets
 * both. */
class NodeUpdates {
  /** Reads the pinned commit's build; undefined for a checkout that isn't a release (version "dev"), which updates
   * nobody. */
  source: (() => Promise<NodeTarget | undefined>) | undefined;
  readonly timings = { drainMs: NODE_DRAIN_MS, spreadMs: NODE_UPDATE_SPREAD_MS, pollSeconds: 5, answerMs: ANSWER_MS, restartMs: RESTART_MS, adviceMs: ADVICE_MS };
  private kept: { target: NodeTarget | undefined; at: number } | undefined;
  private looking: Promise<NodeTarget | undefined> | undefined;
  readonly startedMs: number;

  constructor(private readonly service: Service) {
    this.startedMs = service.clock.now();
    const { version, fleetd } = builtFrom();
    this.source = version === "dev" ? undefined : () => readTarget(service, fleetd);
  }

  /** The pinned commit's build as last read, starting a read when that is old: never waits, for a link's hello. */
  cached(): NodeTarget | undefined {
    if (this.source && (this.kept === undefined || this.service.clock.now() - this.kept.at >= TARGET_KEPT_MS)) void this.target();
    return this.kept?.target;
  }

  /** As `cached`, but only a read under TARGET_KEPT_MS old: for advice, as an older one may name a build pulled since. */
  fresh(): NodeTarget | undefined {
    const target = this.cached();
    return this.kept !== undefined && this.service.clock.now() - this.kept.at < TARGET_KEPT_MS ? target : undefined;
  }

  /** The pinned commit's build, read again when the last read is TARGET_KEPT_MS old. */
  async target(): Promise<NodeTarget | undefined> {
    if (!this.source) return undefined;
    const now = this.service.clock.now();
    if (this.kept !== undefined && this.kept.target !== undefined && now - this.kept.at < TARGET_KEPT_MS) return this.kept.target;
    this.looking ??= this.source()
      .catch((e: unknown) => {
        console.warn(`node update: fleetd's rollout wasn't read: ${failure(e)}`);
        return undefined;
      })
      .then((target) => {
        // A miss keeps an earlier answer: a blip at GitHub doesn't forget the build.
        if (target !== undefined || this.kept === undefined) this.kept = { target, at: this.service.clock.now() };
        if (this.kept.target !== undefined) lastRead = { target: this.kept.target, at: this.kept.at, now: () => this.service.clock.now() };
        return target ?? this.kept.target;
      })
      .finally(() => {
        this.looking = undefined;
      });
    return await this.looking;
  }

  /** As `target`, but unread once timings.adviceMs have passed: a refusal's advice answers inside the write queue's
   * send deadline (src/tasks/queue/queue.ts SEND_TIMEOUT_MS) while GitHub is slow, the read going on for the next. */
  async targetWithin(): Promise<NodeTarget | undefined> {
    let timer: Timer | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(resolve, this.timings.adviceMs);
    });
    try {
      return await Promise.race([this.target(), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** How long the team's machines wait from now: its bucket's share of the spread, counted from the instance's start. */
  stageSeconds(team: string): number {
    const at = this.startedMs + (bucketOf(team) * this.timings.spreadMs) / 100;
    return Math.max(0, Math.ceil((at - this.service.clock.now()) / 1000));
  }
}

export const nodeUpdates = perInstance((service) => new NodeUpdates(service));

/** The pinned commit's build as an instance of this process last read it, and when, by that instance's clock: for a
 * transaction with no instance at hand (a pick's). Every instance reads the same commit's; a node's hello reads it
 * again when old. */
let lastRead: { target: NodeTarget; at: number; now: () => number } | undefined;

/**
 * Notes `serial` as read among the service's instances and gives the newest any of them has read (`rollout_read`'s
 * one row, only ever raised): an instance that has just started, as each does at a deploy, takes no older rollout
 * than the others read.
 */
export const newestAmong =
  (service: Service): Among =>
  async (serial) => {
    const [row] = await service.db.sql<{ serial: string | number }[]>`
      insert into rollout_read (serial) values (${serial})
      on conflict (id) do update set serial = greatest(rollout_read.serial, excluded.serial), read_at = now()
      returning serial`;
    if (!row) throw new Error("the newest rollout serial wasn't noted");
    return Number(row.serial);
  };

/** fleetd's signed rollout, as the teams' machines' builds are read from it: none older than any instance has read. */
export const rolloutAmong = (service: Service, timeoutMs: number, fetcher?: typeof fetch, url?: string, certs?: readonly string[], newest?: Newest): Promise<unknown> =>
  readRollout(timeoutMs, fetcher, url, certs, newest, newestAmong(service));

async function readTarget(service: Service, commit: string): Promise<NodeTarget | undefined> {
  return pinOrBefore(await rolloutAmong(service, 10_000), commit, containsBy(commit));
}

/**
 * A node's hello passed (in its welcome's transaction): queues the machine's update unless it runs the pinned commit's
 * build, isn't the team's own, or one is queued.
 */
export async function queueNodeUpdate(tx: Tx, service: Service, team: string, hello: { machineId: string; nodeVersion: string; capabilities?: readonly string[] }): Promise<void> {
  const u = nodeUpdates(service);
  if (!u.source) return;
  if (hello.machineId === RUNNER_ID || (hello.capabilities ?? []).includes(CAP_RUNNER)) return;
  const target = u.cached();
  if (target && runsTarget(hello.nodeVersion, target)) return;
  const [queued] = await tx`select 1 from jobs where kind = ${NODE_UPDATE} and data ->> 'machineId' = ${hello.machineId} limit 1`;
  if (queued) return;
  await addJob(tx, NODE_UPDATE, { machineId: hello.machineId }, u.stageSeconds(team));
}

type State = "waiting" | "downloading" | "restarting" | "done" | "current" | "rolled_back" | "failed" | "skipped";
export type NodeUpdateRow = { to: string; state: State; stage?: string; message: string; byMs?: number; linkId?: number; askedMs?: number; updatedMs: number };

export async function nodeUpdateRow(tx: Tx, machineId: string): Promise<NodeUpdateRow | undefined> {
  const [row] = await tx<{ to_version: string; state: State; stage: string | null; message: string; by_ms: string | null; link_id: string | null; asked_ms: string | null; updated_ms: string }[]>`
    select to_version, state, stage, message, by_ms, link_id, asked_ms, updated_ms from node_updates where machine_id = ${machineId}`;
  if (!row) return undefined;
  const n = (v: string | null) => (v === null ? undefined : Number(v));
  return {
    to: row.to_version,
    state: row.state,
    ...(row.stage === null ? {} : { stage: row.stage }),
    message: row.message,
    ...(row.by_ms === null ? {} : { byMs: Number(row.by_ms) }),
    ...(n(row.link_id) === undefined ? {} : { linkId: n(row.link_id) }),
    ...(n(row.asked_ms) === undefined ? {} : { askedMs: n(row.asked_ms) }),
    updatedMs: Number(row.updated_ms),
  };
}

/** What a linked machine is offered, as a refusal for a capability it lacks reads it (node_requires.ts `advice`): its
 * fleetd, the build this service sends it (undefined: not read yet), and its own update's row. */
export type Offer = { nodeVersion: string; target: NodeTarget | undefined; tried?: { to: string; state: string } };

/** `machineId`'s offer, in `tx`, never waiting on GitHub: the build as `service` last read it (`cached`), without one
 * as this process last did. Fleetd's own computers and an unlinked machine aren't offered one: undefined. */
export async function offerTo(tx: Tx, machineId: string, service?: Service): Promise<Offer | undefined> {
  if (machineId === RUNNER_ID) return undefined;
  const link = await machineLink(tx, machineId);
  if (!link) return undefined;
  const tried = await nodeUpdateRow(tx, machineId);
  // Only a read under TARGET_KEPT_MS old, as the updates themselves keep: an older one may name a build pulled since,
  // so the machine is told the offer couldn't be read rather than to update to it.
  const last = lastRead !== undefined && lastRead.now() - lastRead.at < TARGET_KEPT_MS ? lastRead.target : undefined;
  const target = (service ? nodeUpdates(service).fresh() : undefined) ?? last;
  return { nodeVersion: link.nodeVersion, target, ...(tried ? { tried } : {}) };
}

async function write(tx: Tx, machineId: string, now: number, row: Omit<NodeUpdateRow, "updatedMs">): Promise<void> {
  await tx`
    insert into node_updates (machine_id, to_version, state, stage, message, by_ms, link_id, asked_ms, updated_ms)
    values (${machineId}, ${row.to}, ${row.state}, ${row.stage ?? null}, ${row.message}, ${row.byMs ?? null}, ${row.linkId ?? null}, ${row.askedMs ?? null}, ${now})
    on conflict (team_id, machine_id) do update set to_version = excluded.to_version, state = excluded.state, stage = excluded.stage,
      message = excluded.message, by_ms = excluded.by_ms, link_id = excluded.link_id, asked_ms = excluded.asked_ms, updated_ms = excluded.updated_ms`;
}

const inFlight = (s: State) => s === "downloading" || s === "restarting";
/** Never asked again of this machine: its self-check failed on it, or the update failed there. One it couldn't take
 * (`skipped`) is looked at again, as its node may have been updated by hand since. */
const forGood = (s: State) => s === "rolled_back" || s === "failed";

/** `NODE_UPDATE`: one step of the machine's update, then its next run while it isn't over. */
export const nodeUpdateJob = outsideJob(
  async ({ team, service }, job: Job) => {
    const data = job.data as { machineId: string; tries?: number };
    const u = nodeUpdates(service);
    if (!(await onNewestRelease(service))) {
      await service.db.transaction(team, (tx) => addJob(tx, NODE_UPDATE, data, NOT_NEWEST_SECONDS));
      return;
    }
    const target = await u.target();
    if (!target) {
      const tries = (data.tries ?? 0) + 1;
      if (u.source && tries < LOOK_TRIES) await service.db.transaction(team, (tx) => addJob(tx, NODE_UPDATE, { machineId: data.machineId, tries }, LOOK_AGAIN_SECONDS));
      return;
    }
    await step(service, team, data.machineId, target);
  },
  // One machine of a team at a time, on any instance.
  { key: () => NODE_UPDATE },
);

/** Whether this instance runs the newest release (that of the live instance started last), as a lease's taker. */
async function onNewestRelease(service: Service): Promise<boolean> {
  const sql = service.db.sql;
  const [row] = await sql<{ newest: boolean }[]>`select ${onNewest(sql, service.instance.id)} as newest`;
  return row?.newest === true;
}

async function step(service: Service, team: string, machineId: string, target: NodeTarget): Promise<void> {
  const { db, clock } = service;
  const u = nodeUpdates(service);
  const t = u.timings;
  const to = label(target.version);
  const now = clock.now();
  const seen = await db.transaction(team, async (tx) => ({ link: await machineLink(tx, machineId), row: await nodeUpdateRow(tx, machineId), name: (await machine(tx, machineId))?.name ?? machineId }));
  const { link, name } = seen;
  let row = seen.row;
  // Removed meanwhile.
  if (!link) return;
  const again = (seconds = t.pollSeconds) => db.transaction(team, (tx) => addJob(tx, NODE_UPDATE, { machineId }, seconds));
  const set = (r: Omit<NodeUpdateRow, "updatedMs">) => db.transaction(team, (tx) => write(tx, machineId, clock.now(), r));
  const settle = async (state: State, message: string, stage?: string) => {
    await set({ to: target.version, state, message, ...(stage ? { stage } : {}) });
    const line = `node update: ${machineId} ${state}: ${message}`;
    if (state === "rolled_back" || state === "failed") console.warn(line);
    else console.info(line);
  };

  // Asked: it links again on the build, or on the one put back.
  if (row && row.to === target.version && inFlight(row.state) && row.linkId !== undefined) {
    if (link.linkId > row.linkId && link.linked) {
      if (link.nodeVersion === target.version) return settle("done", `runs ${to}`);
      // It said it restarts on the build, and came back on the one before: its watcher put that back.
      if (row.state === "restarting") return settle("rolled_back", `${to} didn't come up healthy, so ${label(link.nodeVersion)} was put back and runs again`, "health");
      // Its answer never came: whether it restarted and was put back or never got the update, it isn't asked again
      // for this build, so a node that fails it can't restart over and over.
      return settle("failed", `its answer to the update never came, and it linked again on ${label(link.nodeVersion)}`, "restart");
    }
    if (now >= (row.askedMs ?? now) + t.answerMs + t.restartMs) {
      return settle("failed", `didn't come back on ${to} within ${Math.floor((t.answerMs + t.restartMs) / 60_000)} min: check the fleetd node service on ${name}`, "health");
    }
    await again();
    return;
  }
  if (runsTarget(link.nodeVersion, target)) {
    if (row?.to !== target.version || (row.state !== "done" && row.state !== "current")) await settle("current", `already runs ${label(link.nodeVersion)}`);
    return;
  }
  if (row && row.to === target.version && forGood(row.state)) return;
  if (target.held) return void console.info(`node update: ${machineId} stays on ${label(link.nodeVersion)}: fleetd ${to} was ${target.held} in its rollout`);
  // Offline: its next hello queues it again.
  if (!link.linked) return;
  const caps = link.capabilities;
  if (!caps.includes(CAP_SELF_UPDATE) || !caps.includes(CAP_UPDATE_BUILD) || !RELEASED.test(link.nodeVersion.trim())) {
    return settle("skipped", `its fleetd (${label(link.nodeVersion)}) can't take ${to} from the workspace: run \`fleetd update\` on ${name} once`);
  }
  // One machine of the team at a time: another one draining or mid-update goes first. A drain that ended over a
  // minute ago is an offline machine's, left.
  const busyElsewhere = await db.transaction(team, (tx) =>
    tx<{ machine_id: string }[]>`select machine_id from node_updates where machine_id <> ${machineId} and (
      (state in ('downloading', 'restarting') and updated_ms > ${now - t.answerMs - t.restartMs})
      or (state = 'waiting' and by_ms is not null and by_ms > ${now - DRAIN_STALE_MS})) limit 1`,
  );
  if (busyElsewhere.length > 0) {
    // Its own drain starts once its turn comes (none now: its agents' hold lapses meanwhile).
    const message = `waiting for ${busyElsewhere[0]?.machine_id} to update first`;
    if (row?.to !== target.version || row.state !== "waiting" || row.byMs !== undefined || row.message !== message) {
      await set({ to: target.version, state: "waiting", message, linkId: link.linkId });
    }
    await again();
    return;
  }

  // Its agents finish their step first, at most until `by`: a drain of its own, on this link (one that linked again
  // since gets a new one, its agents not held meanwhile).
  if (!row || row.to !== target.version || row.state !== "waiting" || row.byMs === undefined || row.linkId !== link.linkId) {
    row = { to: target.version, state: "waiting", message: `waiting to update to ${to}`, byMs: now + t.drainMs, linkId: link.linkId, updatedMs: now };
    await set(row);
  }
  const by = row.byMs ?? now;
  if (now < by) {
    let steps = 0;
    if (caps.includes(CAP_UPDATE_HOLD)) {
      const hold = async (unhosted: boolean) => {
        try {
          const r = (await links(service).request(team, machineId, { t: "node_action", id: "", action: "hold", ...(unhosted ? { unhosted: true } : {}) })) as Record<string, unknown>;
          return { steps: typeof r.steps === "number" ? r.steps : 0, hosted: typeof r.hosted === "number" ? r.hosted : undefined };
        } catch {
          return { steps: 0, hosted: undefined };
        }
      };
      // Agents whose session hosts carry on through the restart aren't held; else every agent is, between steps.
      let held = await hold(true);
      if (held.hosted !== HOST_PROTOCOL) held = await hold(false);
      steps = held.steps;
    }
    const live = await db.transaction(team, (tx) => liveOn(tx, machineId, now));
    if (steps > 0 || live > 0) {
      const what = [steps > 0 ? `${steps} agent${steps === 1 ? "" : "s"} mid-step` : "", live > 0 ? `${live} live session${live === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ");
      await set({ ...row, message: `waiting for ${what}, at most until ${new Date(by).toISOString().slice(11, 16)} UTC` });
      await again();
      return;
    }
  }

  // The update: answered once the node has the build, before it restarts.
  const asked = clock.now();
  await set({ to: target.version, state: "downloading", message: `downloading ${to}`, linkId: link.linkId, askedMs: asked });
  console.info(`node update: ${machineId} asked to update from ${label(link.nodeVersion)} to ${to}`);
  const update = { version: target.version, channel: "edge", build: target.build, sha256: target.sha256 };
  const answered = (state: State, message: string, stage?: string) =>
    db
      .transaction(team, async (tx) => {
        const now = await nodeUpdateRow(tx, machineId);
        // Only the update this answers: a later one, or a relink judged first, stays.
        if (now?.to !== target.version || now.state !== "downloading" || now.linkId !== link.linkId) return;
        const { byMs: _by, stage: _stage, ...asked } = now;
        await write(tx, machineId, clock.now(), { ...asked, state, message, ...(stage ? { stage } : {}) });
        if (state === "failed") console.warn(`node update: ${machineId} failed: ${message}`);
      })
      .catch((e: unknown) => console.warn(`node update: ${machineId}'s answer wasn't written: ${failure(e)}`));
  void links(service)
    .request(team, machineId, { t: "node_action", id: "", action: "update", update }, { waitSec: Math.ceil(t.answerMs / 1000) })
    .then(
      (r) => {
        const reply = r as Record<string, unknown>;
        const message = typeof reply.message === "string" ? reply.message.slice(0, 500) : "";
        if (reply.ok === true) return answered("restarting", `restarting on ${to}`);
        return answered("failed", message || "the node refused the update", typeof reply.stage === "string" ? reply.stage : "download");
      },
      (e: unknown) => {
        // Never sent (no link, or the link refused it): asked again once it links.
        if (e instanceof NodeCommandError && (e.reason === "offline" || refusedFrame(e))) return answered("waiting", "offline: it updates once it links again");
        // The link dropped (it may be restarting) or no answer came: the watch judges by what links again.
        console.info(`node update: ${machineId}'s answer didn't come: ${failure(e)}`);
      },
    );
  await again();
}
