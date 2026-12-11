// How long an app's call took and what it waited on. The hub (and fleetd's cloud) times each app call under its request
// id (`Trace`), and the steps it waits on inside mark themselves with `step`: the database, a computer's node, GitHub,
// git. A call over SLOW_MS is kept with its breakdown, each part's own time cut as the runner's spans cut a run
// (tiles.ts); a faster one is only counted (`Ledger`). Only names are kept: a tool's, a section's, a step's (a node
// operation, a gh subcommand), never an input, an answer, a path or a secret.
import { AsyncLocalStorage } from "node:async_hooks";
import type { SlowTiming, TimingCount, TimingStep, TimingWaits, TimingWhat } from "./contracts.ts";
import { exclusive } from "./tiles.ts";

/** A call or a section that took this long or longer is kept with what it waited on. */
export const SLOW_MS = 300;

/** A request id for a call its app sent none with: 12 letters and digits. */
export const newRid = (): string => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");

export type StepKind = Exclude<keyof TimingWaits, "other">;

/** Where two steps overlap, the instant is the higher one's: a computer's round trip over GitHub, over the database. */
const RANK: Record<StepKind, number> = { node: 5, github: 4, git: 3, db: 2, dbQueue: 1 };
/** Steps kept per call; a call making more counts the rest in `dropped`. */
const MAX_STEPS = 500;
/** The slowest steps a kept call names. */
const NAMED_STEPS = 5;

type Step = { kind: StepKind; what: string; start: number; end: number };

/** One call being timed: its steps so far, on `now`'s clock. */
export class Trace {
  readonly start: number;
  readonly steps: Step[] = [];
  dropped = 0;

  constructor(
    readonly rid: string,
    readonly name: string,
    readonly now: () => number = () => performance.now(),
  ) {
    this.start = now();
  }

  add(kind: StepKind, what: string, start: number, end: number): void {
    if (this.steps.length >= MAX_STEPS) this.dropped++;
    else this.steps.push({ kind, what, start, end });
  }

  /**
   * The call ended at `end`: its time, each part's own share of it (overlapping steps count once), and its slowest steps
   * by name, each with its own time however it overlapped.
   */
  breakdown(end = this.now()): { ms: number; waits: TimingWaits; steps: TimingStep[] } {
    const claims = this.steps.map((s) => ({ start: s.start, end: Math.min(s.end, end), rank: RANK[s.kind] }));
    const { excl, uncovered } = exclusive(claims, this.start, end);
    const waits: TimingWaits = { other: Math.round(uncovered) };
    const named = new Map<string, TimingStep>();
    this.steps.forEach((s, i) => {
      waits[s.kind] = (waits[s.kind] ?? 0) + (excl[i] as number);
      const ms = Math.max(0, Math.min(s.end, end) - s.start);
      const key = `${s.kind}\0${s.what}`;
      const kept = named.get(key);
      if (kept) {
        kept.ms += ms;
        kept.count += 1;
      } else named.set(key, { kind: s.kind, what: s.what, ms, count: 1 });
    });
    for (const kind of Object.keys(RANK) as StepKind[]) if (waits[kind] !== undefined) waits[kind] = Math.round(waits[kind]);
    const steps = [...named.values()]
      .sort((a, b) => b.ms - a.ms)
      .slice(0, NAMED_STEPS)
      .map((s) => ({ ...s, ms: Math.round(s.ms) }));
    return { ms: Math.round(end - this.start), waits, steps };
  }
}

const current = new AsyncLocalStorage<Trace>();

/** Runs `fn` as the call `trace` times: every `step` under it, awaited or not, is one of its. */
export const inTrace = <T>(trace: Trace, fn: () => T): T => current.run(trace, fn);

/** The call being timed here, if one is. */
export const currentTrace = (): Trace | undefined => current.getStore();

/**
 * Runs `fn` as one step of the call being timed, `what` a name (a node operation, `gh api`), never a value. Outside a
 * timed call it only runs `fn`.
 */
export function step<T>(kind: StepKind, what: string, fn: () => T): T {
  const trace = current.getStore();
  if (!trace) return fn();
  const start = trace.now();
  const done = () => trace.add(kind, what, start, trace.now());
  let out: T;
  try {
    out = fn();
  } catch (error) {
    done();
    throw error;
  }
  if (out instanceof Promise) return out.finally(done) as T;
  done();
  return out;
}

/** A breakdown as one log line's words: `node 2301 ms (read project_worktrees), db 4 ms, other 12 ms`. */
export function waitsLine(waits: TimingWaits, steps: TimingStep[] = []): string {
  const parts: string[] = [];
  for (const kind of Object.keys(RANK) as StepKind[]) {
    const ms = waits[kind];
    if (ms === undefined) continue;
    const top = steps.find((s) => s.kind === kind);
    parts.push(`${kind} ${ms} ms${top ? ` (${top.what})` : ""}`);
  }
  parts.push(`other ${waits.other} ms`);
  return parts.join(", ");
}

/** Names counted at most: past it a new name is kept only when slow. */
const MAX_NAMES = 1000;

/**
 * What a hub or a cloud instance timed since it started: every call and section counted by name, and the last `keep`
 * slow ones kept whole. Nothing is written anywhere: a restart starts it again.
 */
export class Ledger {
  readonly #counts = new Map<string, TimingCount>();
  /** The slow ones, oldest first. */
  #kept: SlowTiming[] = [];

  constructor(
    readonly since: string,
    readonly keep = 200,
  ) {}

  /** Counts one; keeps it when it took SLOW_MS or more. Says whether it was kept. */
  add(t: SlowTiming): boolean {
    const key = `${t.what}\0${t.name}`;
    let c = this.#counts.get(key);
    if (!c && this.#counts.size < MAX_NAMES) {
      c = { what: t.what, name: t.name, count: 0, slow: 0, worstMs: 0 };
      this.#counts.set(key, c);
    }
    const slow = t.ms >= SLOW_MS;
    if (c) {
      c.count += 1;
      if (slow) c.slow += 1;
      c.worstMs = Math.max(c.worstMs, t.ms);
    }
    if (!slow) return false;
    this.#kept.push(t);
    if (this.#kept.length > this.keep) this.#kept = this.#kept.slice(-this.keep);
    return true;
  }

  /** Each name counted, the one with the most slow ones first, then the slowest. */
  counts(what?: TimingWhat): TimingCount[] {
    return [...this.#counts.values()].filter((c) => what === undefined || c.what === what).sort((a, b) => b.slow - a.slow || b.worstMs - a.worstMs);
  }

  /** The kept ones, the slowest first. */
  slowest(what?: TimingWhat): SlowTiming[] {
    return this.#kept.filter((t) => what === undefined || t.what === what).sort((a, b) => b.ms - a.ms);
  }
}
