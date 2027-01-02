// Which tests passed on which inputs, which failed, and how long each takes.
//
// Main's own runs keep one such file in GitHub's cache, and every run reads it. GitHub gives each branch and pull request a
// cache of its own: a run reads its own and main's, and writes only its own (refs/pull/<n>/merge for a pull request, from a
// fork or not). So no pull request can change what main or another one reads there. The results of a pull request's own
// runs travel as artifacts, and adopt.ts says whose are taken.
import { createHash } from "node:crypto";
import type { Inputs, Tree } from "./record.ts";

/** A test file that ran to its end: whether it passed, what it read, and those inputs' hash then. */
export type Result = { test: string; setting: string; passed: boolean; inputs: Inputs; hash: string };

/** By setting then test, newest first: the hash, the inputs as steps between places in `names`, and 1 for a pass, 0 for a failure. */
type Results = Record<string, Record<string, [string, number[], 0 | 1][]>>;
type Data = {
  version: number;
  names: string[];
  at: Record<string, number>;
  times: Record<string, number>;
  results: Results;
  /** The tests `fail` was told of. */
  failed?: string[];
  /** How a whole job ended, by its key (jobs.ts): when, and 1 for a pass, 0 for a failure. */
  jobs: Record<string, [number, 0 | 1]>;
  /** The jobs a run was given, with their keys: written as it starts, so whoever reads it asks GitHub how they ended. */
  asked: Record<string, string>;
};

/** Bumped when a kept result no longer means what it did. */
const VERSION = 2;
/** How many passes are kept for a test: a revert, or two pull requests side by side, find theirs again. */
const EACH = 4;
/** How many of its failures main keeps, the newest. */
const FAILURES = 5;
/** A setting no run used for this long is dropped, a runner image that is gone, and a job's result as old. */
const SETTING_MS = 14 * 24 * 60 * 60_000;

export class Store {
  private readonly place = new Map<string, number>();

  private constructor(private readonly data: Data) {
    data.names.forEach((name, i) => this.place.set(name, i));
  }

  static empty(): Store {
    return new Store({ version: VERSION, names: [], at: {}, times: {}, results: {}, jobs: {}, asked: {} });
  }

  /** The store in `bytes`; an empty one for a file that can't be read or is another version's. */
  static from(bytes: Uint8Array | undefined): Store {
    try {
      return Store.read(bytes as Uint8Array);
    } catch {
      // None kept yet, or a broken one: every test runs.
      return Store.empty();
    }
  }

  /** The store in `bytes`, which must be one. */
  static read(bytes: Uint8Array): Store {
    const data = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(bytes as Uint8Array<ArrayBuffer>))) as Data;
    if (data.version !== VERSION) throw new Error(`results of version ${data.version}`);
    return new Store(data);
  }

  bytes(): Uint8Array {
    return Bun.gzipSync(JSON.stringify(this.data));
  }

  /**
   * Whether `test` needs no run in `setting` on `tree`: it passed on the same inputs, and never failed on them. One that did
   * both is unsteady, and runs each time until something it reads changes. Of two settings that differ in the runner image's
   * version alone (`on`), a pass counts on the same version and on older ones, a failure on all.
   */
  holds(test: string, setting: string, tree: Tree): boolean {
    const [rest, version] = setting.split("@");
    const same = Object.entries(this.data.results).flatMap(([of, tests]) => {
      const [its, ran] = of.split("@");
      if (its !== rest) return [];
      const found = (tests[test] ?? []).filter(([hash, steps]) => tree.hash(this.inputs(steps)) === hash);
      return found.map(([, , passed]) => ({ passed: passed === 1, counts: ran === version || newer(ran, version) }));
    });
    return same.some(({ counts }) => counts) && same.every(({ passed }) => passed);
  }

  /** The milliseconds `test` last took. */
  ms(test: string): number | undefined {
    return this.data.times[test];
  }

  took(test: string, ms: number): void {
    this.data.times[test] = Math.round(ms);
  }

  add({ test, setting, passed, inputs, hash }: Result, nowMs: number): void {
    this.data.at[setting] = Math.max(nowMs, this.data.at[setting] ?? 0);
    const all = (this.data.results[setting] ??= {});
    const entry: [string, number[], 0 | 1] = [hash, this.steps(inputs), passed ? 1 : 0];
    const others = (all[test] ?? []).filter(([other, , was]) => other !== hash || was !== entry[2]);
    // A failure is never pushed out, by passes or by other failures: what it says about its inputs stays true. Only `tidy` drops the oldest.
    all[test] = [entry, ...others.filter(([, , was]) => was === 1).slice(0, EACH - 1), ...others.filter(([, , was]) => was === 0)];
  }

  /** Notes that `test` failed and nothing shows on which inputs: until it runs again, any pass of it may be on the same. */
  fail(test: string): void {
    this.data.failed = [...new Set([...(this.data.failed ?? []), test])];
  }

  /** Forgets every pass of the tests `fail` named, here or in a store merged since, and then those names. */
  settle(): this {
    const failed = new Set(this.data.failed);
    delete this.data.failed;
    return this.unpass((test) => failed.has(test));
  }

  /** Forgets every pass, a whole job's too, or those of the tests `of` picks; what failed stays. */
  unpass(of?: (test: string) => boolean): this {
    for (const tests of Object.values(this.data.results)) for (const [test, each] of Object.entries(tests)) if (!of || of(test)) tests[test] = each.filter(([, , passed]) => passed === 0);
    if (!of) this.data.jobs = Object.fromEntries(Object.entries(this.data.jobs).filter(([, [, passed]]) => passed === 0));
    return this;
  }

  /** Whether a job with this key passed, and never failed. */
  passed(key: string): boolean {
    return this.data.jobs[key]?.[1] === 1;
  }

  /** Keeps how a job with this key ended. A failure stays: a pass beside it is another try's luck. */
  ended(key: string, passed: boolean, nowMs: number): void {
    const before = this.data.jobs[key];
    this.data.jobs[key] = [Math.max(nowMs, before?.[0] ?? 0), passed && before?.[1] !== 0 ? 1 : 0];
  }

  get asked(): Record<string, string> {
    return this.data.asked;
  }

  ask(jobs: Record<string, string>): void {
    this.data.asked = jobs;
  }

  /** Takes over what `other` has, but not what its run was asked. */
  merge(other: Store): this {
    for (const [test, ms] of Object.entries(other.data.times)) this.took(test, ms);
    for (const test of other.data.failed ?? []) this.fail(test);
    for (const [setting, tests] of Object.entries(other.data.results)) {
      for (const [test, results] of Object.entries(tests)) {
        for (const [hash, steps, passed] of results.toReversed()) this.add({ test, setting, passed: passed === 1, hash, inputs: other.inputs(steps) }, other.data.at[setting]!);
      }
    }
    for (const [key, [at, passed]] of Object.entries(other.data.jobs)) this.ended(key, passed === 1, at);
    return this;
  }

  /** What a later run can use of this: no setting unused for long, no test file that `has` says is gone, no old failure past the newest few, no name only they used. */
  tidy(nowMs: number, has: (test: string) => boolean): Store {
    const { results, at, times, jobs } = this.data;
    const live = Object.entries(results).filter(([setting]) => nowMs - at[setting]! <= SETTING_MS);
    const only = <T>(all: Record<string, T>) => Object.fromEntries(Object.entries(all).filter(([test]) => has(test)));
    const few = (tests: Results[string]) => Object.fromEntries(Object.entries(only(tests)).map(([test, each]) => {
      const old = new Set(each.filter(([, , was]) => was === 0).slice(FAILURES));
      return [test, each.filter((result) => !old.has(result))];
    }));
    const data = { ...this.data, times: only(times), results: Object.fromEntries(live.map(([setting, tests]) => [setting, few(tests)])),
      jobs: Object.fromEntries(Object.entries(jobs).filter(([, [when]]) => nowMs - when <= SETTING_MS)) };
    return Store.empty().merge(new Store(data));
  }

  /** How many results it has. */
  get size(): number {
    return Object.values(this.data.results).reduce((sum, tests) => sum + Object.values(tests).reduce((n, results) => n + results.length, 0), 0);
  }

  private inputs(steps: number[]): Inputs {
    let at = 0;
    return steps.map((step) => this.data.names[(at += step)]!);
  }

  private steps(inputs: Inputs): number[] {
    const places = inputs.map((name) => {
      let at = this.place.get(name);
      if (at === undefined) {
        this.place.set(name, (at = this.data.names.length));
        this.data.names.push(name);
      }
      return at;
    });
    let last = 0;
    return places.sort((a, b) => a - b).map((at) => { const step = at - last; last = at; return step; });
  }
}

/** One word for everything about a run that isn't a file its tests read. */
export const setting = (facts: Record<string, string>): string => createHash("sha256").update(JSON.stringify(Object.entries(facts).sort())).digest("hex").slice(0, 16);

/** `setting` on a runner image of `version`, as GitHub numbers them: `20261216.650`. */
export const on = (setting: string, version = ""): string => `${setting}@${version}`;

/** Whether image version `a` came after `b`. One that isn't made of numbers came after none, and none after it. */
function newer(a = "", b = ""): boolean {
  const [one, two] = [a, b].map((version) => (/^\d+(\.\d+)*$/.test(version) ? version.split(".").map(Number) : undefined));
  if (!one || !two) return false;
  const at = Array.from({ length: Math.max(one.length, two.length) }, (_, i) => (one[i] ?? 0) - (two[i] ?? 0)).find((by) => by !== 0);
  return at !== undefined && at > 0;
}
