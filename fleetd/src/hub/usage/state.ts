// The usage layer's state as a pure fold over the event log: parked threads,
// recent limit hits per login and the breaker. The service (service.ts) feeds it events and acts on what it returns.
import type { ClaudeAccount, HubEvent, ModelStop } from "../../shared/contracts.ts";
import type { LoginLimit } from "../../shared/node_link.ts";
import { accountFromKey, accountKey } from "../../shared/account_key.ts";
import { MAX_DATA_BYTES, type KnownEvent } from "../store/new_event.ts";
import { isoMs, parseMs } from "../store/time.ts";
import { capacityLost, creditsGone, limitOfEvent, parkedOf, stopIn, type UsageClass, type UsageParked } from "./classify.ts";
import { stopWait } from "./stop.ts";

export const BREAKER_WINDOW_MS = 10 * 60_000;
/** After a limit that named no reset, fleetd tries the login again: 1, 2, 5, 10, then every 15 minutes. */
export const CHECK_BACKOFF_MS = [60_000, 120_000, 300_000, 600_000, 900_000] as const;
/** A proxy refusing the resumed turn at its first request, before it could do much work. */
const QUICK_REFUSAL_MS = 10_000;

/** The wait before check `n` (0-based) of a limit with no reset. */
export const checkAfterMs = (n: number): number =>
  CHECK_BACKOFF_MS[Math.min(n, CHECK_BACKOFF_MS.length - 1)] as number;

const LAST_EVENTS = 10;
/** Threads listed in one usage.resumed event; the event stays under the log's 2 KB data limit. */
const RESUMED_LISTED = 30;
/** How long a check waits for the thread it tried to complete or fail before it tries another. */
export const PROBE_WAIT_MS = 15 * 60_000;
/** A login refused for no credit or its key is refused at a turn's first call: one still running after this long was
 * taken, so what waits goes on now, not once that whole turn ends. */
export const STOP_OVER_MS = 60_000;

export type ParkedKind = "lead" | "review" | "write" | "read";
/** Resume order: leads first, then reviews, then writers. */
const RANK: Record<ParkedKind, number> = { lead: 0, review: 1, write: 2, read: 3 };

export type ThreadKey = { machineId: string; threadId: string };

/** Whose thread a limited one is: a task (with its kind) or a lead. */
export type Owner = { kind: ParkedKind; taskId?: string };

export type ParkedThread = {
  thread: ThreadKey;
  limitSeq: number;
  /** The login it hit the limit on (`loginKey`). */
  login: string;
  kind: ParkedKind;
  taskId?: string;
  parked: UsageParked;
};

type Hit = { login: string; threadId: string; class: UsageClass; atMs: number; resumeAt?: string; model?: string; proxy: boolean; capacity: boolean; stop?: ModelStop };

type ProxyRetry = { threadId: string; class: UsageClass; model?: string; reset?: number; resumedAt?: number; repeats: number };

function takeProxyRetry(m: MachineUsage, threadId: string): ProxyRetry | undefined {
  const retries = m.proxyRetries;
  if (!retries) return;
  const index = retries.findIndex(r => r.threadId === threadId);
  if (index >= 0) return retries.splice(index, 1)[0];
}

function withHit(recent: Hit[], hit: Hit): Hit[] {
  const hits = recent.filter((prior) => prior.threadId !== hit.threadId && prior.atMs > hit.atMs - BREAKER_WINDOW_MS);
  hits.push(hit);
  return hits;
}

/** One parked thread a check sent "continue" to, and what came of it so far. */
export type Probe = { threadId: string; atMs: number; completed: boolean; limited: boolean };

/**
 * fleetd tries the login again on the backoff: after a limit that named no reset, after one a proxy named, and after
 * pool_exhausted. A proxy's reset is only when its credentials' earliest cooldown ends (CLIProxyAPI's "reset after
 * 46h33m24s"), which a credential added or let go of in the pool makes moot: it bounds the wait, never sets it. No
 * breaker waits forever on a person.
 */
const rechecked = (cls: UsageClass, reset: string | undefined, proxy: boolean | undefined): boolean =>
  cls === "pool_exhausted" || reset === undefined || proxy === true;

/** Its turn completed and was not limited. A start proves nothing: claude retries a 429 inside the turn. */
const gotThrough = (p: Probe) => p.completed && !p.limited;

export type Breaker = {
  capacity?: boolean;
  class: UsageClass;
  since: string;
  /** The reset the limits named. */
  until?: string;
  /** No reset named, a proxy's reset, or pool_exhausted: when fleetd next tries one parked thread. */
  checkAt?: string;
  /** Checks sent so far, which sets the next one's wait. */
  checks: number;
  /** The thread the latest check sent "continue" to. */
  probe?: Probe;
  model?: string;
  proxy: boolean;
  message: string;
  /** Not a limit that resets: what only a person can end (./stop.ts). */
  stop?: ModelStop;
};

export type MachineUsage = {
  exhausted: Map<string, { clearAfterSuccessFrom: number; until: number | undefined; checkAt?: number }>;
  /** Limit hits inside the breaker window, one per thread. */
  recent: Hit[];
  breaker?: Breaker;
  lastEvents: HubEvent[];
  /** Per thread, its limits in a row that named no reset since a turn last completed on the login. */
  streaks: Map<string, number>;
  /** A proxy can keep each session on a different account. Only its own turn proves a retry worked. */
  proxyRetries?: ProxyRetry[];
  /** Per thread whose turn is running, when it started (ms). */
  started: Map<string, number>;
  /** Per `by` of a usage.resumed, when it last lifted something here (ms). */
  resumedBy: Map<string, number>;
};

const newMachine = (): MachineUsage => ({
  exhausted: new Map(),
  recent: [],
  lastEvents: [],
  streaks: new Map(),
  started: new Map(),
  resumedBy: new Map(),
});

export type ParkedCounts = { leads: number; tasks: number };

/** One login's resume due now, or, for a breaker with no reset, its check. */
export type Due = {
  machineId: string;
  threads: ParkedThread[];
  breakerCleared: boolean;
  /** A check of an open breaker. */
  check: boolean;
  /** A check that found the thread it tried last still in its turn: it comes back at this time. */
  inFlightUntil?: string;
};

/** What a completed turn on a login lifts: the breaker, and the parks it proves over. */
export type Lifted = { machineId: string; threads: ParkedThread[]; breakerCleared: boolean };

/** A park resumed now goes on its check, not its reset: it named none, or its reset (a proxy's) is still ahead. */
export function onCheck(p: ParkedThread, nowMs: number): boolean {
  const reset = p.parked.resumeAt === undefined ? undefined : parseMs(p.parked.resumeAt);
  return reset === undefined || (p.parked.checkAt !== undefined && reset > nowMs);
}

const keyOf = (r: ThreadKey) => `${r.machineId}/${r.threadId}`;

/** The login a thread's limits count against: its machine's own (`devbox`), or one Claude account there (`devbox@hub`). */
export const loginKey = (machineId: string, account?: string) => (account !== undefined ? `${machineId}@${account}` : machineId);

/** A login's machine and account. */
export function splitLogin(login: string): [string, string | undefined] {
  const at = login.indexOf("@");
  return at < 0 ? [login, undefined] : [login.slice(0, at), login.slice(at + 1)];
}

/** An added endpoint's name by its usage key (`@k3f9x2ab:local`). */
export type EndpointNames = (account: string) => string | undefined;

/** Where a login's limit was hit: "devbox", "the hub's API key on devbox", "Acme on devbox". */
function place(login: string, names?: EndpointNames): string {
  const [machine, account] = splitLogin(login);
  if (account === undefined) return machine;
  if (account.startsWith("@")) return `${names?.(account) ?? "an added endpoint"} on ${machine}`;
  if (account === "hub") return `the workspace's API key on ${machine}`;
  if (account === "google:local") return `${machine}'s Google sign-in`;
  if (account === "openai:local") return `${machine}'s OpenAI sign-in`;
  // Google's and OpenAI's (model_accounts' `google:hub`, `openai:p_…`): a limit there holds only that provider's work.
  if (account === "google:hub") return `the workspace's Gemini key on ${machine}`;
  if (account.startsWith("google:")) return `${account.slice(7)}'s Google sign-in on ${machine}`;
  if (account === "xai:hub") return `the workspace's xAI key on ${machine}`;
  if (account.startsWith("xai:")) return `${account.slice(4)}'s Grok subscription on ${machine}`;
  if (account === "openai:hub") return `the workspace's OpenAI key on ${machine}`;
  if (account.startsWith("openai:")) return `${account.slice(7)}'s ChatGPT sign-in on ${machine}`;
  return `${account}'s subscription on ${machine}`;
}

/** The login itself: "devbox's login", or an account's `place`. */
function loginText(login: string, names?: EndpointNames): string {
  const [machine, account] = splitLogin(login);
  return account === undefined ? `${machine}'s login` : place(login, names);
}

/** The account an event's data names, by its key. */
export function accountOfData(data: Record<string, unknown>): string | undefined {
  if (typeof data.modelAccountKey === "string" && data.modelAccountKey.includes(":")) return data.modelAccountKey;
  const a = data.account as ClaudeAccount | undefined;
  if (!a || typeof a !== "object") return undefined;
  if (a.kind === "hub") return "hub";
  if (a.kind === "person" && typeof a.personId === "string") return accountKey(a);
  return undefined;
}

function legacyNoticeAccount(summary: string, machine: string): string | undefined {
  const notice = /^(?:The (?:usage|rate) limit was reached on|Your proxy is limiting how fast|your proxy has no account available for .*; fleetd paused work on|Usage pause on|A turn succeeded on|Trying|Usage limit reset on) (.+)$/u.exec(summary)?.[1];
  if (!notice) return undefined;
  const person = /^(p_[a-z2-7]{8})'s /u.exec(notice)?.[1];
  for (const provider of ["google", "openai", "xai"]) {
    const key = `${provider}:${person ?? "hub"}`;
    const where = place(loginKey(machine, key));
    if (notice.startsWith(where) && /^(?:;| may call Claude;| lifted \(| again;)/u.test(notice.slice(where.length))) return key;
  }
  return undefined;
}

/** `data` with the login's account, when it is one. */
function withAccount(data: Record<string, unknown>, login: string): Record<string, unknown> {
  const key = splitLogin(login)[1];
  if (key?.includes(":")) return { ...data, modelAccountKey: key };
  const account = key === undefined ? undefined : accountFromKey(key);
  if (account) data.account = account;
  return data;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const pad = (n: number) => String(n).padStart(2, "0");
/** chrono's "%a %H:%M" in UTC. */
const dayTime = (ms: number) => {
  const d = new Date(ms);
  return `${DAYS[d.getUTCDay()]} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
};

/** "Tue 09:00 UTC". */
export function resetText(iso: string): string {
  const ms = parseMs(iso);
  return ms === undefined ? "Invalid Date UTC" : `${dayTime(ms)} UTC`;
}

export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "12 tasks parked", "the lead and 3 tasks parked". */
export function parkedText(counts: ParkedCounts): string {
  const leads = counts.leads === 0 ? undefined : counts.leads === 1 ? "the lead" : plural(counts.leads, "lead");
  const tasks = counts.tasks === 0 && leads !== undefined ? undefined : plural(counts.tasks, "task");
  return `${[leads, tasks].filter((x) => x !== undefined).join(" and ")} paused`;
}

const limitWord = (cls: UsageClass) => (cls === "rate_limit" ? "rate limit" : "usage limit");

/** The usage.breaker notice. */
export function breakerMessage(
  machineId: string,
  cls: UsageClass,
  until: string | undefined,
  model: string | undefined,
  proxy: boolean,
  counts: ParkedCounts,
  names?: EndpointNames,
  stop?: ModelStop,
): string {
  if (stop) return `${stopWait(stop)} (${loginText(machineId, names)})`;
  if (cls === "pool_exhausted") {
    const reset = until !== undefined ? `; it says it resets ${resetText(until)}` : "";
    return `your proxy has no account available for ${model ?? "the model"}; fleetd paused work on ${place(machineId, names)}${reset}; checking again shortly; ${parkedText(counts)}`;
  }
  if (until !== undefined && proxy) {
    return `${unknownResetText(machineId, cls, proxy, names)}; it says it resets ${resetText(until)}; checking again shortly; ${parkedText(counts)}`;
  }
  if (until !== undefined) {
    return `The ${limitWord(cls)} was reached on ${loginText(machineId, names)}; resets ${resetText(until)}; ${parkedText(counts)}`;
  }
  return `${unknownResetText(machineId, cls, proxy, names)}; checking again shortly; ${parkedText(counts)}`;
}

function unknownResetText(machineId: string, cls: UsageClass, proxy: boolean, names?: EndpointNames): string {
  return proxy
    ? `Your proxy is limiting how fast ${place(machineId, names)} may call Claude`
    : `The ${limitWord(cls)} was reached on ${loginText(machineId, names)}`;
}

function gateText(machineId: string, b: Breaker, names?: EndpointNames): string {
  if (b.stop) return stopWait(b.stop);
  const [where, login] = [place(machineId, names), loginText(machineId, names)];
  if (b.class === "pool_exhausted") {
    const what = `your proxy has no account for ${b.model ?? "the model"}`;
    const checking = b.checkAt !== undefined ? ", checking again shortly" : "";
    return b.until !== undefined
      ? `usage: paused until ${resetText(b.until)} (${what})${checking}`
      : `usage: paused (${what})${checking}`;
  }
  if (b.until !== undefined) {
    const checking = b.checkAt !== undefined ? ", checking again shortly" : "";
    return `usage: paused until ${resetText(b.until)} (${limitWord(b.class)} on ${login})${checking}`;
  }
  return b.proxy
    ? `usage: rate-limited by your proxy on ${where}, checking again shortly`
    : `usage: ${limitWord(b.class)} on ${login}, checking again shortly`;
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
/** Rust's String cmp: by UTF-8 bytes, which code points order the same way. */
const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export class UsageState {
  constructor(private readonly names?: EndpointNames) {}

  outOfCapacity(login: string, model: string, now: number, knownResetOnly = false): boolean {
    const machine = this.machines.get(login);
    if (!machine) return false;
    if (machine.breaker?.capacity && this.gate(login, now)) return true;
    const limits = machine.exhausted;
    return [limits.get(model), limits.get("")].some(limit => limit && (limit.until === undefined ? !knownResetOnly : limit.until > now));
  }

  /** In first-parked order, which breaks priority ties. */
  private parkedList: [string, ParkedThread][] = [];
  /** Per login: a machine's own, or one Claude account on it. Read in key order, as Rust's BTreeMap. */
  readonly machines = new Map<string, MachineUsage>();
  private readonly legacyLocalBreakers = new Map<string, string>();
  private readonly legacyLocalHits = new Map<string, Hit[]>();

  private legacyLocalLogin(machine: string, cls: unknown): string {
    const hits = this.legacyLocalHits.get(machine)?.filter((hit) => hit.class === cls);
    const login = hits?.[0]?.login;
    if (!hits || !login || login === machine || this.machines.get(login)?.breaker) return machine;
    if (cls !== "pool_exhausted" && hits.length < 2) return machine;
    return hits.every((hit) => hit.login === login) ? login : machine;
  }

  private machine(login: string): MachineUsage {
    let m = this.machines.get(login);
    if (!m) this.machines.set(login, (m = newMachine()));
    return m;
  }

  /** Seeds a login (and an optional open turn start time) during fast prefix replay before any usage marker event. */
  seedLogin(login: string, threadId?: string, startedAtMs?: number): void {
    const m = this.machine(login);
    if (threadId !== undefined && startedAtMs !== undefined) m.started.set(threadId, startedAtMs);
  }

  private static remember(m: MachineUsage, event: HubEvent): void {
    m.lastEvents.push(event);
    if (m.lastEvents.length > LAST_EVENTS) m.lastEvents.splice(0, m.lastEvents.length - LAST_EVENTS);
  }

  private unpark(key: string): void {
    this.parkedList = this.parkedList.filter(([k]) => k !== key);
  }

  /** The logins in key order. */
  logins(): string[] {
    return [...this.machines.keys()].sort(cmpStr);
  }

  /** The threads parked on a login. */
  parkedOn(login: string): ParkedThread[] {
    return this.parkedList.filter(([, p]) => p.login === login).map(([, p]) => p);
  }

  /** The logins of `machineId` the state knows: its own and each account's there. */
  loginsOf(machineId: string): string[] {
    return this.logins().filter((login) => splitLogin(login)[0] === machineId);
  }

  allParked(): ParkedThread[] {
    return this.parkedList.map(([, p]) => p);
  }

  parked(thread: ThreadKey): UsageParked | undefined {
    const key = keyOf(thread);
    return this.parkedList.find(([k]) => k === key)?.[1].parked;
  }

  countsOn(login: string): ParkedCounts {
    const on = this.parkedOn(login);
    const leads = on.filter((p) => p.kind === "lead").length;
    return { leads, tasks: on.length - leads };
  }

  /**
   * Folds one event into the state, for the replay at start and for live events alike. `owner` is whose thread a
   * thread.usage_limited event is about; `account` is the Claude account the event's thread runs on (by key).
   */
  apply(event: HubEvent, owner: Owner | undefined, account: string | undefined): void {
    const machineId = event.machineId;
    if (machineId === undefined) return;
    const data = (event.data ?? {}) as Record<string, unknown>;
    let login =
      event.type === "usage.breaker" || event.type === "usage.resumed"
        ? loginKey(machineId, accountOfData(data) ?? legacyNoticeAccount(event.summary, machineId))
        : loginKey(machineId, account);
    const atMs = parseMs(event.at) ?? 0;
    const capacity = capacityLost(event);
    if (capacity) {
      const limit = limitOfEvent(event);
      const model = limit?.stop || creditsGone(event) ? "" : limit?.model ?? str(data.model) ?? "";
      const recheck = !limit || rechecked(limit.class, limit.resumeAt, limit.proxy);
      const until = limit?.resumeAt ? parseMs(limit.resumeAt) : undefined;
      const state = this.machine(login);
      const checkAt = recheck && event.threadId ? atMs + checkAfterMs(state.streaks.get(event.threadId) ?? 0) : undefined;
      state.exhausted.set(model, { clearAfterSuccessFrom: recheck ? atMs : until ?? atMs, until, checkAt });
    }
    switch (event.type) {
      case "thread.usage_limited": {
        const limit = limitOfEvent(event);
        const threadId = event.threadId;
        if (!limit || threadId === undefined) return;
        const thread = { machineId, threadId };
        const m = this.machine(login);
        UsageState.remember(m, event);
        const started = m.started.get(threadId);
        m.started.delete(threadId);
        const prior = takeProxyRetry(m, threadId);
        let repeats = 0;
        if (owner && limit.proxy) {
          // A queued retry may start much later. A quick failure can also arrive without a start.
          if (prior?.resumedAt !== undefined && prior.class === limit.class && prior.model === limit.model &&
              (prior.reset === undefined || atMs < prior.reset) && atMs - (started ?? prior.resumedAt) <= QUICK_REFUSAL_MS) {
            repeats = prior.repeats + 1;
            if (prior.reset !== undefined) limit.resumeAt ??= isoMs(prior.reset);
          }
          const reset = limit.resumeAt === undefined ? undefined : parseMs(limit.resumeAt);
          (m.proxyRetries ??= []).push({ threadId, class: limit.class, model: limit.model, reset, repeats });
        }
        const b = m.breaker;
        const p = b?.probe;
        if (b && p && p.threadId === threadId && atMs >= p.atMs && !p.limited) {
          // The thread tried is still limited: the next check is a step on from now, never at once.
          p.limited = true;
          const next = atMs + checkAfterMs(b.checks);
          const current = b.checkAt === undefined ? undefined : parseMs(b.checkAt);
          if (current !== undefined && current < next) b.checkAt = isoMs(next);
        }
        // A limit that named no reset, or a proxy's, is tried again on the backoff, one step further each time.
        let checkAt: string | undefined;
        if (rechecked(limit.class, limit.resumeAt, limit.proxy)) {
          const streak = m.streaks.get(threadId) ?? 0;
          checkAt = isoMs(atMs + checkAfterMs(Math.max(streak, repeats)));
          if (repeats && limit.resumeAt && limit.resumeAt < checkAt) checkAt = limit.resumeAt;
          m.streaks.set(threadId, streak + 1);
        } else {
          m.streaks.delete(threadId);
        }
        const hit: Hit = { login, threadId, class: limit.class, atMs, proxy: limit.proxy, capacity };
        if (limit.resumeAt !== undefined) hit.resumeAt = limit.resumeAt;
        if (limit.stop) hit.stop = limit.stop;
        if (limit.model !== undefined) hit.model = limit.model;
        m.recent = withHit(m.recent, hit);
        if (account === undefined || account === "google:local" || account === "openai:local") {
          this.legacyLocalHits.set(machineId, withHit(this.legacyLocalHits.get(machineId) ?? [], hit));
        }
        const parked = parkedOf(event);
        if (owner && parked) {
          // A repeat may have kept a reset that only the previous event named.
          if (limit.resumeAt !== undefined) parked.resumeAt = limit.resumeAt;
          const key = keyOf(thread);
          const p: ParkedThread = {
            thread,
            limitSeq: event.seq,
            login,
            kind: owner.kind,
            parked: { ...parked, ...(checkAt !== undefined ? { checkAt } : {}) },
          };
          if (owner.taskId !== undefined) p.taskId = owner.taskId;
          const slot = this.parkedList.find(([k]) => k === key);
          if (slot) slot[1] = p;
          else this.parkedList.push([key, p]);
        }
        return;
      }
      case "thread.started": {
        if (event.threadId === undefined) return;
        this.unpark(`${machineId}/${event.threadId}`);
        this.machine(login).started.set(event.threadId, atMs);
        return;
      }
      // A turn that failed or was stopped proves nothing about the login.
      case "thread.failed":
      case "thread.interrupted": {
        if (event.threadId === undefined) return;
        if (event.type === "thread.interrupted" && data.reason === "usage_stopped") this.take({ machineId, threadId: event.threadId });
        const m = this.machines.get(login);
        m?.started.delete(event.threadId);
        if (m) takeProxyRetry(m, event.threadId);
        return;
      }
      case "thread.completed": {
        const m = this.machine(login);
        const t = event.threadId;
        if (t === undefined) return;
        const p = m.breaker?.probe;
        if (p && p.threadId === t && atMs >= p.atMs) p.completed = true;
        // The login served a whole turn: limits with no reset start their backoff over.
        const started = m.started.get(t);
        if (m.started.delete(t)) m.streaks.clear();
        takeProxyRetry(m, t);
        if (started !== undefined) {
          for (const [model, limit] of m.exhausted) if (started >= limit.clearAfterSuccessFrom) m.exhausted.delete(model);
        }
        return;
      }
      case "usage.breaker": {
        if (login === machineId) {
          login = this.legacyLocalLogin(machineId, data.class);
          if (login === machineId) this.legacyLocalBreakers.delete(machineId);
          else this.legacyLocalBreakers.set(machineId, login);
        }
        const m = this.machine(login);
        UsageState.remember(m, event);
        const cls = data.class;
        const breaker: Breaker = {
          capacity: cls !== "rate_limit" || m.recent.some(hit => hit.class === cls && hit.capacity),
          class: cls === "usage_limit" || cls === "rate_limit" || cls === "pool_exhausted" ? cls : "usage_limit",
          since: event.at,
          message: event.summary,
          checks: 0,
          proxy: data.proxy === true,
        };
        if (str(data.until) !== undefined) breaker.until = str(data.until);
        if (str(data.checkAt) !== undefined) breaker.checkAt = str(data.checkAt);
        if (str(data.model) !== undefined) breaker.model = str(data.model);
        const stop = stopIn(data);
        if (stop) breaker.stop = stop;
        m.breaker = breaker;
        return;
      }
      case "usage.resumed": {
        if (data.breakerCleared === true) {
          const hits = this.legacyLocalHits.get(machineId);
          if (login === machineId) this.legacyLocalHits.delete(machineId);
          else if (hits) this.legacyLocalHits.set(machineId, hits.filter((hit) => hit.login !== login));
        }
        const legacy = this.legacyLocalBreakers.get(machineId);
        if (legacy && login === machineId && (data.check === true || data.breakerCleared === true)) login = legacy;
        if (login === legacy && data.breakerCleared === true) this.legacyLocalBreakers.delete(machineId);
        const m = this.machine(login);
        UsageState.remember(m, event);
        const by = str(data.by);
        const at = parseMs(event.at);
        if (by !== undefined && at !== undefined) m.resumedBy.set(by, at);
        const listed = (Array.isArray(data.threads) ? data.threads : [])
          .map((t) => str((t as Record<string, unknown> | null)?.threadId))
          .filter((t): t is string => t !== undefined);
        if (data.breakerCleared === true) {
          delete m.breaker;
          m.recent = [];
          if (by !== "unchecked" && by !== "check" && by !== "turn" && by !== "reset") m.exhausted.clear();
        } else if (m.breaker && data.check === true) {
          const b = m.breaker;
          const first = listed[0];
          if (first !== undefined) b.probe = { threadId: first, atMs, completed: false, limited: false };
          else delete b.probe;
          b.checks += 1;
          b.checkAt = isoMs(atMs + checkAfterMs(b.checks));
        }
        for (const id of listed) {
          if (by === "turn" || by === "check") {
            const retry = m.proxyRetries?.find(r => r.threadId === id);
            if (retry) retry.resumedAt = atMs;
          } else takeProxyRetry(m, id);
          this.unpark(`${machineId}/${id}`);
        }
        return;
      }
      default:
        return;
    }
  }

  /** A different session's success or a login-wide check cannot shorten a repeated refusal's wait. */
  private readyOn(login: string, nowMs: number): ParkedThread[] {
    const retries = this.machines.get(login)?.proxyRetries;
    return this.parkedOn(login).filter(p => !p.parked.checkAt || (parseMs(p.parked.checkAt) ?? 0) <= nowMs ||
      !retries?.some(r => r.threadId === p.thread.threadId && r.repeats > 0));
  }

  /**
   * What a thread.completed lifts, read before the event is applied: a turn that started on the login after a limit
   * that named no reset, a proxy's, or pool_exhausted, on any model, closes such a breaker and resumes what is parked
   * that way there, or, with no breaker, those parks it proves over. A login's own reset waits for itself.
   */
  liftedBy(event: HubEvent, account: string | undefined): Lifted | undefined {
    if (event.type !== "thread.completed" || event.machineId === undefined || event.threadId === undefined) return undefined;
    const machineId = loginKey(event.machineId, account);
    const m = this.machines.get(machineId);
    const started = m?.started.get(event.threadId);
    if (!m || started === undefined) return undefined;
    const proves = (since: string) => {
      const s = parseMs(since);
      return s !== undefined && started >= s;
    };
    const b = m.breaker;
    const breakerCleared = b !== undefined && rechecked(b.class, b.until, b.proxy) && proves(b.since);
    const unknownParks = this.readyOn(machineId, parseMs(event.at) ?? 0).filter((p) => rechecked(p.parked.class, p.parked.resumeAt, p.parked.proxy));
    const threads = !m.breaker
      ? unknownParks.filter((p) => proves(p.parked.since))
      : breakerCleared
        ? unknownParks
        : [];
    return breakerCleared || threads.length > 0 ? { machineId, threads, breakerCleared } : undefined;
  }

  /**
   * The usage.breaker event to emit when the login's recent hits call for it: two of one class within 10 minutes, or
   * one pool_exhausted or refusal only a person can end. Returns the event and when to look again: the sooner of the first check (when the login is
   * checked) and the reset the limits named. It is checked for pool_exhausted, when no limit named a reset, or when
   * only a proxy did.
   */
  trip(login: string, at: string): [KnownEvent, string | undefined] | undefined {
    const m = this.machines.get(login);
    const last = m?.recent.at(-1);
    if (!m || !last || m.breaker) return undefined;
    const same = m.recent.filter((h) => h.class === last.class && (h.stop === undefined) === (last.stop === undefined));
    if (last.class !== "pool_exhausted" && !last.stop && same.length < 2) return undefined;
    const resets = same
      .map((h) => h.resumeAt)
      .filter((r): r is string => r !== undefined)
      .sort(cmpStr);
    const until = resets.at(-1);
    const atMs = parseMs(at);
    const checked = same.every((h) => rechecked(h.class, h.resumeAt, h.proxy));
    const checkAt = checked && atMs !== undefined ? isoMs(atMs + checkAfterMs(0)) : undefined;
    const counts = this.countsOn(login);
    const data: Record<string, unknown> = { class: last.class, parked: counts };
    if (until !== undefined) data.until = until;
    if (checkAt !== undefined) data.checkAt = checkAt;
    if (last.model !== undefined) data.model = last.model;
    if (last.proxy) data.proxy = true;
    if (last.stop) data.stop = last.stop;
    const event: KnownEvent = {
      at,
      type: "usage.breaker",
      machineId: splitLogin(login)[0],
      summary: breakerMessage(login, last.class, until, last.model, checked && last.proxy, counts, this.names, last.stop),
      data: withAccount(data, login),
      attention: "loud",
    };
    const next = checkAt !== undefined && until !== undefined ? (cmpStr(until, checkAt) < 0 ? until : checkAt) : (checkAt ?? until);
    return [event, next];
  }

  /**
   * A breaker or park that should be checked on the backoff (a proxy's reset or pool_exhausted, folded from events
   * kept from before they were checked) and has no check yet gets its first check now, so nothing waits forever or for
   * a stale reset hours out. Returns the times to look again; none when nothing changed.
   */
  recheckProxyResets(nowMs: number): string[] {
    const at = isoMs(nowMs);
    const set: string[] = [];
    for (const login of this.logins()) {
      const b = this.machines.get(login)?.breaker;
      if (b && b.checkAt === undefined && rechecked(b.class, b.until, b.proxy)) set.push((b.checkAt = at));
    }
    for (const p of this.allParked()) {
      const q = p.parked;
      if (q.checkAt === undefined && rechecked(q.class, q.resumeAt, q.proxy)) set.push((q.checkAt = at));
    }
    return set.length > 0 ? [at] : [];
  }

  /**
   * What is due at `nowMs`, per login; unparks nothing (the service does, as it sends). A breaker past its reset
   * clears and resumes everything except sessions waiting on their own retries. When a check got through, it
   * clears the same way; otherwise one parked thread is tried, and nothing else moves.
   */
  due(nowMs: number): Due[] {
    const at = (t: string | undefined) => {
      const ms = t === undefined ? undefined : parseMs(t);
      return ms !== undefined && ms <= nowMs;
    };
    const out: Due[] = [];
    for (const machineId of this.logins()) {
      const m = this.machines.get(machineId) as MachineUsage;
      const b = m.breaker;
      const over = this.stopOverAt(machineId);
      if (b && over !== undefined && over <= nowMs) {
        out.push({ machineId, threads: this.readyOn(machineId, nowMs), breakerCleared: true, check: true });
      } else if (b && at(b.until)) {
        out.push({ machineId, threads: this.readyOn(machineId, nowMs), breakerCleared: true, check: false });
      } else if (b?.checkAt !== undefined) {
        const p = b.probe;
        const through = p !== undefined && gotThrough(p);
        const parked = this.readyOn(machineId, nowMs);
        // A proxy account has reset. Lift the login pause so every due session can start
        // without competing for the single probe. Later waits keep their own timers.
        const reset = !b.stop && parked.some(t => t.parked.proxy && at(t.parked.resumeAt));
        if (reset && !through) {
          const threads = parked.filter(t => at(t.parked.resumeAt) || at(t.parked.checkAt));
          out.push({ machineId, threads, breakerCleared: true, check: false });
          continue;
        }
        if (!reset && !at(b.checkAt)) continue;
        if (!through && !parked.length && this.parkedOn(machineId).length) continue;
        const inFlight =
          p && !p.completed && !p.limited && nowMs < p.atMs + PROBE_WAIT_MS && !parked.some((t) => t.thread.threadId === p.threadId)
            ? isoMs(p.atMs + PROBE_WAIT_MS)
            : undefined;
        const due: Due = { machineId, threads: parked, breakerCleared: through, check: true };
        if (inFlight !== undefined && !through) due.inFlightUntil = inFlight;
        out.push(due);
      } else if (!b) {
        const threads = this.parkedOn(machineId).filter((p) => at(p.parked.resumeAt) || at(p.parked.checkAt));
        if (threads.length > 0) out.push({ machineId, threads, breakerCleared: false, check: false });
      }
    }
    return out;
  }

  /** When the thread a check of a stopped login tried proves it over by still running (STOP_OVER_MS), in ms. */
  stopOverAt(login: string): number | undefined {
    const m = this.machines.get(login);
    const probe = m?.breaker?.stop && m.breaker.probe;
    if (!m || !probe || probe.limited) return undefined;
    const started = m.started.get(probe.threadId);
    return started === undefined ? undefined : started + STOP_OVER_MS;
  }

  /** `list` in resume order: leads, then reviews, then writers, oldest park first. */
  static inOrder(list: ParkedThread[]): ParkedThread[] {
    return [...list].sort((a, b) => RANK[a.kind] - RANK[b.kind] || cmpStr(a.parked.since, b.parked.since));
  }

  /** Takes `list` out of the parked set in resume order. */
  takeInOrder(list: ParkedThread[]): ParkedThread[] {
    const ordered = UsageState.inOrder(list);
    for (const p of ordered) this.unpark(keyOf(p.thread));
    return ordered;
  }

  /** Takes one thread out of the parked set, as a check sends it. */
  take(thread: ThreadKey): void {
    this.unpark(keyOf(thread));
  }

  /** Why a new turn may not start on the login now, as a queued reason. */
  gate(login: string, nowMs: number): string | undefined {
    const b = this.machines.get(login)?.breaker;
    if (!b) return undefined;
    const until = b.until === undefined ? undefined : parseMs(b.until);
    if (until !== undefined && until <= nowMs) return undefined;
    return [...gateText(login, b, this.names)].slice(0, 200).join("");
  }

  /** `gate` of the thread's login (its machine's own, or its `account`'s there), or why this thread is parked. */
  hold(thread: ThreadKey, account: string | undefined, nowMs: number): string | undefined {
    const paused = this.gate(loginKey(thread.machineId, account), nowMs);
    if (paused !== undefined) return paused;
    const p = this.parked(thread);
    if (!p) return undefined;
    if (p.stop) return stopWait(p.stop);
    if (p.resumeAt !== undefined) return `usage: parked until ${resetText(p.resumeAt)}`;
    if (p.checkAt !== undefined) {
      return p.proxy && p.class !== "pool_exhausted"
        ? "usage: parked, rate-limited by your proxy, checking again shortly"
        : "usage: parked, checking again shortly";
    }
    return "usage: parked until usage_resume";
  }
}

/** A thread sent "continue", as usage.resumed lists it. */
export type Resumed = { threadId: string; kind: ParkedKind; taskId?: string; limitSeq?: number; queued?: true };

/** Why a usage.resumed went out, as its `by` says: "reset", "check", "unchecked", "turn", or who ran usage_resume. */
function resumedWhy(by: string): string {
  switch (by) {
    case "signin":
      return "a new sign-in replaced this login";
    case "reset":
      return "the limit reset";
    case "check":
      return "the turn a check tried completed";
    case "unchecked":
      return "nothing was left parked to check it with; the next turn there tries the login";
    case "turn":
      return "a turn on its login succeeded";
    case "account":
      return "their next account has room";
    default:
      return `usage_resume by ${by}`;
  }
}

export function* resumedEvents(login: string, at: string, sent: Resumed[], breakerCleared: boolean, by: string, names?: EndpointNames): Generator<KnownEvent> {
  let offset = 0;
  do {
    const batch = sent.slice(offset, offset + RESUMED_LISTED);
    const event = resumedEvent(login, at, batch, breakerCleared, by, names);
    if (!event) return;
    const listed = (event.data as { threads: Resumed[] }).threads.length;
    if (listed === batch.length) yield event;
    else {
      if (!listed) throw new Error("a single usage resume exceeds the event data limit");
      yield resumedEvent(login, at, batch.slice(0, listed), breakerCleared, by, names)!;
    }
    offset += listed;
  } while (offset < sent.length);
}

/** The usage.resumed event for what went out; undefined when nothing changed. A `check` keeps the breaker open. */
export function resumedEvent(
  login: string,
  at: string,
  sent: Resumed[],
  breakerCleared: boolean,
  by: string,
  names?: EndpointNames,
): KnownEvent | undefined {
  if (!breakerCleared && sent.length === 0) return undefined;
  const what = `${sent.some((item) => item.queued) ? "queued" : "sent"} "continue" to ${plural(sent.length, "parked thread")}`;
  const [where, loginName] = [place(login, names), loginText(login, names)];
  let summary: string;
  if (breakerCleared && sent.length === 0) summary = `Usage pause on ${where} lifted (${resumedWhy(by)})`;
  else if (breakerCleared) summary = `Usage pause on ${where} lifted (${resumedWhy(by)}); ${what}`;
  else if (by === "turn") summary = `A turn succeeded on ${loginName}; ${what}`;
  else if (by === "check") summary = `Trying ${loginName} again; ${what}`;
  else if (by === "account") summary = `Usage limit on ${where}; ${what}, each going on on another account of whoever asked for it`;
  else summary = `Usage limit reset on ${where}; ${what}`;
  const threads = sent.slice(0, RESUMED_LISTED).map((r) => ({
    threadId: r.threadId,
    kind: r.kind,
    ...(r.limitSeq !== undefined ? { limitSeq: r.limitSeq } : {}),
    ...(r.taskId !== undefined ? { taskId: r.taskId } : {}),
    ...(r.queued ? { queued: true } : {}),
  }));
  const data = withAccount({ breakerCleared, by, threads }, login);
  if (by === "check" && !breakerCleared) data.check = true;
  while (threads.length && Buffer.byteLength(JSON.stringify(data)) > MAX_DATA_BYTES) threads.pop();
  return { at, type: "usage.resumed", machineId: splitLogin(login)[0], summary, data };
}

/** The soft brake: new agents wait while a usage window of the machine's login is this used. */
export const BRAKE_PAUSE = 0.9;
/** A braked machine starts new agents again once every window is below this, or past its reset. */
export const BRAKE_LIFT = 0.85;
/** A reading with no usable reset time no longer counts once it is older than this (on the node's clock). */
export const BRAKE_STALE_MS = 15 * 60_000;

/** The window that holds new agents back. */
export type Brake = { limitType: string; utilization?: number; observedMs?: number; resetsMs?: number };

/** "5-hour", "7-day Opus"; other windows by claude's own name. */
function windowText(limitType: string): string {
  switch (limitType) {
    case "five_hour":
      return "5-hour";
    case "seven_day":
      return "7-day";
    case "seven_day_opus":
      return "7-day Opus";
    case "seven_day_sonnet":
      return "7-day Sonnet";
    default:
      return limitType.replaceAll("_", " ");
  }
}

/** "Paused new agents: 5-hour limit 91% on builder-1 as of Tue 13:42 UTC, resets Tue 14:00 UTC (pauses at 90%, lifts below 85%)". */
export function brakeText(b: Brake, machine: string): string {
  const used = b.utilization === undefined ? "warning" : `${(b.utilization * 100).toFixed(0)}%`;
  const observed = b.observedMs === undefined ? "" : ` as of ${dayTime(b.observedMs)} UTC`;
  const resets = b.resetsMs === undefined ? "" : `, resets ${dayTime(b.resetsMs)} UTC`;
  return `Paused new agents: ${windowText(b.limitType)} limit ${used} on ${machine}${observed}${resets} (pauses at ${(BRAKE_PAUSE * 100).toFixed(0)}%, lifts below ${(BRAKE_LIFT * 100).toFixed(0)}%)`;
}

/**
 * The soft brake over the windows the machine's login last reported: the most used window at BRAKE_PAUSE or more
 * (BRAKE_LIFT once `braked`), or undefined. A window past its reset (by the hub's clock) no longer counts; one with
 * no reset counts only while read at most BRAKE_STALE_MS before `nodeNowMs`. A warning with no figure counts as full.
 */
export function brake(limits: LoginLimit[], braked: boolean, nowMs: number, nodeNowMs: number): Brake | undefined {
  const at = braked ? BRAKE_LIFT : BRAKE_PAUSE;
  let best: [number, Brake] | undefined;
  for (const l of limits) {
    const resets = l.resetsAt === undefined ? undefined : parseMs(l.resetsAt);
    if (resets !== undefined && resets <= nowMs) continue;
    const observed = l.observedAt === undefined ? undefined : parseMs(l.observedAt);
    if (resets === undefined && (observed === undefined || nodeNowMs - observed > BRAKE_STALE_MS)) continue;
    let used: number;
    if (l.utilization !== undefined && l.utilization !== null) used = l.utilization;
    else if (l.status !== "allowed") used = Infinity;
    else continue;
    if (used < at) continue;
    const b: Brake = { limitType: l.limitType };
    if (l.utilization !== undefined && l.utilization !== null) b.utilization = l.utilization;
    if (observed !== undefined) b.observedMs = observed;
    if (resets !== undefined) b.resetsMs = resets;
    // Rust's max_by keeps the last of equals.
    if (!best || used >= best[0]) best = [used, b];
  }
  return best?.[1];
}
