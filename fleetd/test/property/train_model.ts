// A model of the merge train's world for property tests (train_model.test.ts): the real Train, over the fake GitHub
// of train_kit.ts (a real bare git origin) and its fake host, driven by a list of events: writers' pushes, a CI result
// on any head the train asked about, the `hold` label on and off, a person merging by hand, main moving on (in
// conflict or not, and once inside the window between the train's last check and its merge), a review that takes its
// time or has findings, and a hub restart on the same store, between passes or as a crash at any GitHub write the train
// makes. The train waits for CI inside its own sleeps, so each sleep is where the next event happens, as events come
// while it waits. Once the events run out, CI ends: every head still in CI finishes (red where its tree has FAIL.txt)
// and the train runs until nothing moves. The rules are checked at each merge the train makes and once at the end
// (`Model.violations`).
import { batchHeads } from "../../src/hub/train/text.ts";
import { Train, type TrainOptions } from "../../src/hub/train/service.ts";
import type { MergeMode } from "../../src/shared/contracts.ts";
import type { GhOut, GhRunner } from "../../src/hub/train/gh.ts";
import { git, GIT_ENV, gitOut, Kit, PROJECT, REPO } from "../train_kit.ts";

export type Ci = "success" | "failure" | "cancelled" | "skipped";

export type Op =
  /** The train runs one pass (and, in "Merge, then verify", waits for the PRs it took side by side). */
  | { k: "step" }
  /** PR `pr`'s writer pushes a new head: its own file, FAIL.txt (its CI goes red), shared.txt (conflicts with others). */
  | { k: "push"; pr: number; fail: boolean; shared: boolean }
  /** CI finishes on the `pick`-th head still in CI, as `result`. */
  | { k: "ci"; pick: number; result: Ci }
  | { k: "hold"; pr: number }
  | { k: "release"; pr: number }
  /** A person merges PR `pr` on GitHub, around the train. */
  | { k: "hand"; pr: number }
  /** Someone pushes to main: shared.txt (a conflict with PRs that touch it) or a file of its own. */
  | { k: "main"; shared: boolean }
  /** Main moves on just before the train's next merge call, after every check the train made. */
  | { k: "window" }
  /** PR `pr`'s review finds blocking findings (or they are resolved). */
  | { k: "review"; pr: number; blocking: boolean }
  /** PR `pr`'s reviewer is at work from here on, until a `review` ends it: its CI and main go on meanwhile. */
  | { k: "reviewing"; pr: number }
  /** The hub restarts between passes, on the same store. */
  | { k: "restart" }
  /** The hub dies at the `at`-th next write the train makes to GitHub, before or after GitHub did it. */
  | { k: "crash"; at: number; done: boolean };

export type Setup = {
  mode: MergeMode;
  /** The base requires PRs up to date before a merge ("Merge, then verify" turns it off). */
  upToDate: boolean;
  /** Per PR: whether it touches person/ (always a person) and starts red, and in conflict with the others. */
  prs: { person: boolean; fail: boolean; shared: boolean }[];
};

/** A CI attempt on a head: one job of the check `ci`. */
type Attempt = { job: number; result?: Ci };

const NEVER = new Promise<never>(() => {});
const GREEN: (Ci | undefined)[] = ["success", "skipped"];
const AT = "2026-10-17T09:00:00Z";

export class Model {
  readonly k: Kit;
  train: Train;
  /** The train's generation: a restart makes a new one, and everything the old one still does hangs. */
  private gen = 0;
  /** Every generation below this one has run what it had in flight up to its hang (`step`). */
  private settled = 1;
  private crashed!: Promise<"crashed">;
  private crash: () => void = () => {};
  private armed: { left: number; done: boolean } | undefined;
  private window = false;
  private i = 0;
  private sleeps = 0;
  restarts = 0;
  interrupt?: (args: string[], write: boolean) => "before" | "after" | undefined;
  /** A shared landing case can intervene during CI and choose the result from the actual tree. */
  duringCi?: () => void;
  result?: (sha: string) => Ci;
  /** CI on each commit the train asked about, by sha, in the order it first asked. */
  private readonly ci = new Map<string, { run: number; attempts: Attempt[] }>();
  private jobs = 0;
  private seen = { jobs: 0, failed: 0, runs: 0 };
  /** What happened, for a failure's message. */
  readonly trace: string[] = [];
  readonly violations: string[] = [];
  /** Each PR's landings on main: `train <sha>`, `batch #<n> <sha>`, `hand <sha>`. */
  readonly landings = new Map<number, string[]>();
  /** The train's merges in "Test, then merge" that landed a tree no CI ran on: [pr, landed sha]. */
  readonly untested: [number, string][] = [];
  /** Each merged commit the train watches, and whether as untested. */
  private readonly watched = new Map<string, boolean>();
  /** The PRs whose reviewer is still at work. */
  private readonly atWork = new Set<number>();
  /** Each patch a review passed, including whitespace, from the head it was given. */
  private readonly passed = new Set<string>();
  /** Each `change.ci_failed`, as [pr, head]. */
  readonly reds: [number, string][] = [];

  constructor(
    readonly setup: Setup,
    readonly ops: Op[],
  ) {
    // Commits dated by the fake clock's start, not the machine's: a seed replays the same shas.
    GIT_ENV.GIT_AUTHOR_DATE = GIT_ENV.GIT_COMMITTER_DATE = AT;
    this.k = new Kit();
    const k = this.k;
    k.host.mode = setup.mode;
    k.gh.upToDate = setup.upToDate;
    k.gh.required = ["ci"];
    k.gh.runs = (sha) => this.runs(sha);
    // Every file but person/ merges itself; one under person/ waits for a person.
    k.host.who = { merges: "people", rules: { itself: ["**"], person: ["person/**"] } };
    const review = k.gate.review.bind(k.gate);
    k.gate.review = async (c) => {
      if (this.atWork.has(c.prNumber)) return { kind: "pending" };
      const verdict = await review(c);
      if (verdict.kind === "ready") this.passed.add(`${c.prNumber} ${this.patch(c.headSha)}`);
      return verdict;
    };
    const append = k.host.appendEvent.bind(k.host);
    k.host.appendEvent = (r, type, summary, data) => {
      if (type === "change.state") {
        const d = data as { changeId: string; from: string; to: string };
        const c = this.train.records.get(d.changeId);
        this.trace.push(`  #${c?.prNumber} ${d.changeId} ${d.from}→${d.to}${c?.headSha ? ` at ${c.headSha.slice(0, 8)}` : ""}`);
      }
      if (type === "change.ci_failed") {
        const c = this.train.records.get((data as { changeId: string }).changeId);
        // Red CI, not a timeout: a timeout whose checks still run goes to the lead.
        if (c?.lastError?.startsWith("CI failed on ")) {
          this.reds.push([c.prNumber, c.headSha]);
        }
      }
      append(r, type, summary, data);
    };
    const send = k.host.messageTask.bind(k.host);
    k.host.messageTask = async (r, by, taskId, text) => {
      this.trace.push(`  → ${taskId}: ${text.slice(0, 100).replaceAll("\n", " ")}`);
      await send(r, by, taskId, text);
    };
    const hold = k.host.holdMessage.bind(k.host);
    k.host.holdMessage = async (r, by, taskId, text) => {
      this.trace.push(`  ⇢ ${taskId} (held): ${text.slice(0, 100).replaceAll("\n", " ")}`);
      await hold(r, by, taskId, text);
    };
    this.train = this.newTrain();
  }

  private newTrain(): Train {
    const gen = ++this.gen;
    this.crashed = new Promise((resolve) => {
      this.crash = () => resolve("crashed");
    });
    const options: Partial<TrainOptions> = {
      autoRun: false,
      pollIntervalMs: 1000,
      sleep: async (ms) => {
        if (gen !== this.gen) return NEVER;
        this.k.clock.ms += ms;
        if (++this.sleeps > 4000) throw new Error("the train spins: 4000 sleeps in one sequence");
        // The next event happens while the train waits; with none left, CI ends.
        // A step while the train waits is time passing: the event after it comes now.
        while (this.ops[this.i]?.k === "step") this.i++;
        const op = this.ops[this.i];
        if (op) {
          this.i++;
          if (op.k === "restart") {
            this.die("restart while the train waits");
            return NEVER;
          }
          this.apply(op);
        } else {
          this.duringCi?.();
          this.endCi();
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (gen !== this.gen) return NEVER;
      },
    };
    // A dead generation that still reaches the hub once the next one runs is the model's own fault, not the train's.
    const host = new Proxy(this.k.host, {
      get: (target, key) => {
        const v: unknown = Reflect.get(target, key);
        if (typeof v !== "function") return v;
        return (...args: unknown[]) => {
          if (gen < this.settled) this.violations.push(`model: the hub of generation ${gen} acted (${String(key)}) after the next one started`);
          return v.apply(target, args);
        };
      },
    });
    const train = new Train(host, this.k.clock, this.k.db, this.runner(gen), options);
    train.gate = this.k.gate;
    // The one thing the train awaits outside the fake GitHub and its sleeps, a `git patch-id` process: its answer to a
    // dead generation hangs too, as a GitHub answer does (runner).
    const patchIdFrom = train.github.patchIdFrom.bind(train.github);
    train.github.patchIdFrom = async (repo, from, sha) => {
      const id = await patchIdFrom(repo, from, sha);
      return gen === this.gen ? id : NEVER;
    };
    // How the train watches each merge it made: the watch's row goes once its checks are done.
    const watch = train.records.watchMerge.bind(train.records);
    train.records.watchMerge = (w) => {
      this.watched.set(w.sha, (w as { untested?: boolean }).untested === true);
      watch(w);
    };
    return train;
  }

  /** The hub dies: the train's generation ends where it is, and a new one starts on the same store. */
  private die(why: string): void {
    this.trace.push(`  ✗ ${why}`);
    this.train.stop();
    this.restarts++;
    const crash = this.crash;
    this.train = this.newTrain();
    crash();
  }

  /** GitHub as the train of the current generation sees it: a crash at a write, the window before a merge, and the merge's rules. */
  private runner(gen: number): GhRunner {
    const gh = this.k.gh;
    return {
      run: async (args: string[]) => {
        if (gen !== this.gen) return NEVER;
        const write = isWrite(args);
        const merge = mergeOf(args);
        if (merge !== undefined && this.window) {
          this.window = false;
          this.k.commitMain({ [`window-${this.i}.txt`]: "moved\n" });
          this.trace.push("  main moved inside the merge window");
        }
        const interrupt = this.interrupt?.(args, write);
        if (interrupt || (write && this.armed && --this.armed.left <= 0)) {
          const done = interrupt ? interrupt === "after" : this.armed!.done;
          this.armed = undefined;
          if (done) {
            const out = await gh.run(args);
            if (merge !== undefined) this.merged(merge, out);
          }
          this.die(`crash ${done ? "after" : "before"} ${args.slice(0, 4).join(" ")}`);
          return NEVER;
        }
        if (merge !== undefined) this.merging(merge);
        const out = await gh.run(args);
        if (merge !== undefined) this.merged(merge, out);
        if (gen !== this.gen) return NEVER;
        return out;
      },
    };
  }

  /** The PRs a merge of PR `n` lands: a batch PR's members, else itself. */
  private members(n: number): number[] {
    const p = this.k.gh.pulls.get(n)!;
    return p.branch.includes("train/batch") ? batchHeads(p.body).map(([m]) => m) : [n];
  }

  /**
   * Before the train's merge of `sha` as PR `n`: its own CI green, and no member held, waiting for a person or with a
   * patch no review passed. In "Merge, then verify" too: the model names no check to leave for after the merge, so
   * `ci` gates both modes.
   */
  private merging({ n, sha }: { n: number; sha: string }): void {
    const ci = this.ci.get(sha);
    const last = ci?.attempts.at(-1);
    if (!this.k.gh.noCi && (!last || !GREEN.includes(last.result))) this.violations.push(`merged #${n} at ${sha.slice(0, 12)} without its CI green (${last?.result ?? "no CI"})`);
    for (const m of this.members(n)) {
      const p = this.k.gh.pulls.get(m)!;
      if (p.labels.includes("hold")) this.violations.push(`merged #${m}, held by its hold label`);
      if (this.person(m)) this.violations.push(`merged #${m}, which waits for a person`);
      const head = m === n ? sha : this.k.gh.headOf(p.branch)!;
      if (!this.passed.has(`${m} ${this.patch(head)}`)) this.violations.push(`merged #${m} at ${head.slice(0, 12)}, a patch no review passed`);
    }
  }

  private merged({ n, sha }: { n: number; sha: string }, out: GhOut): void {
    if (out.exitCode !== 0) return;
    const landed = (JSON.parse(out.stdout) as { sha: string }).sha;
    const batch = this.k.gh.pulls.get(n)!.branch.includes("train/batch");
    for (const m of this.members(n)) this.land(m, batch ? `batch #${n} ${landed}` : `train ${landed}`);
    if (this.setup.mode === "test_first" && tree(this.k, landed) !== tree(this.k, sha)) {
      this.untested.push([n, landed]);
    }
  }

  private land(pr: number, how: string): void {
    const list = this.landings.get(pr) ?? [];
    list.push(how);
    this.landings.set(pr, list);
    this.trace.push(`  #${pr} landed: ${how.slice(0, 40)}`);
  }

  /** The exact diff a reviewer would see against main at this step. */
  private patch(sha: string): string {
    return git(this.k.origin, ["diff", "--binary", "--full-index", `main...${sha}`]);
  }

  /** Whether PR `n` changes a file under person/ (each of its heads does, or none). */
  person(n: number): boolean {
    return this.setup.prs[n - 1]?.person === true;
  }

  /** The check runs of a commit: each attempt of `ci` the train started, a re-run a new pending one. */
  private runs(ref: string): unknown[] {
    this.reruns();
    const sha = gitOut(this.k.origin, ["rev-parse", ref]) ?? ref;
    const ci = this.started(sha);
    const run = ci.run;
    const last = ci.attempts.at(-1)!;
    this.k.gh.workflowRuns.set(run, {
      id: run,
      workflow_id: 1,
      name: "CI",
      path: ".github/workflows/ci.yml",
      head_sha: sha,
      status: last.result === undefined ? "in_progress" : "completed",
      conclusion: last.result ?? null,
      html_url: `https://github.com/${REPO}/actions/runs/${run}`,
    });
    return ci.attempts.map((a) => ({
      id: a.job,
      name: "ci",
      status: a.result === undefined ? "in_progress" : "completed",
      conclusion: a.result ?? null,
      started_at: AT,
      ...(a.result === undefined ? {} : { completed_at: AT }),
      html_url: `https://github.com/${REPO}/actions/runs/${run}/job/${a.job}`,
    }));
  }

  /** CI on `sha`, started now if it hasn't: a push starts it, and so does the train's first read of a commit it made. */
  started(sha: string): { run: number; attempts: Attempt[] } {
    let ci = this.ci.get(sha);
    if (!ci) {
      ci = { run: 500 + this.ci.size, attempts: [{ job: ++this.jobs }] };
      this.ci.set(sha, ci);
    }
    return ci;
  }

  /** A writer pushes PR `pr`'s head, and its CI starts. */
  private push(pr: number, fail: boolean, shared: boolean): void {
    this.k.pr(pr, `fleetd/T${pr}-pr`, this.files(pr, fail, shared, `${this.i}`));
    this.started(this.k.gh.headOf(`fleetd/T${pr}-pr`)!);
  }

  /** Each job or run the train re-ran gets a new pending attempt. */
  private reruns(): void {
    const gh = this.k.gh;
    const again = (find: (c: { run: number; attempts: Attempt[] }) => boolean) => {
      for (const c of this.ci.values()) if (find(c) && c.attempts.at(-1)?.result !== undefined) c.attempts.push({ job: ++this.jobs });
    };
    for (; this.seen.jobs < gh.reruns.length; this.seen.jobs++) {
      const job = gh.reruns[this.seen.jobs]!;
      again((c) => c.attempts.some((a) => a.job === job));
    }
    for (; this.seen.failed < gh.failedReruns.length; this.seen.failed++) {
      const run = gh.failedReruns[this.seen.failed]!;
      again((c) => c.run === run);
    }
    for (; this.seen.runs < gh.runReruns.length; this.seen.runs++) {
      const run = gh.runReruns[this.seen.runs]!;
      again((c) => c.run === run);
    }
  }

  /** The heads in CI, in the order the train first asked about them. */
  private pending(): [string, Attempt][] {
    this.reruns();
    return [...this.ci].filter(([, c]) => c.attempts.at(-1)!.result === undefined).map(([sha, c]) => [sha, c.attempts.at(-1)!]);
  }

  /** CI ends: every head in CI finishes, red where its tree has FAIL.txt. */
  private endCi(): void {
    for (const [sha, a] of this.pending()) a.result = this.result?.(sha) ?? (gitOut(this.k.origin, ["cat-file", "-e", `${sha}:FAIL.txt`]) !== undefined ? "failure" : "success");
  }

  private open(pr: number): boolean {
    const p = this.k.gh.pulls.get(pr);
    return p !== undefined && p.state === "open";
  }

  /** One event. */
  apply(op: Op): void {
    const k = this.k;
    this.trace.push(JSON.stringify(op));
    switch (op.k) {
      case "push": {
        if (!this.open(op.pr)) return;
        this.push(op.pr, op.fail, op.shared);
        return;
      }
      case "ci": {
        const pending = this.pending();
        const at = pending[op.pick % Math.max(pending.length, 1)];
        if (at) {
          at[1].result = op.result;
        }
        return;
      }
      case "hold":
      case "release": {
        const p = k.gh.pulls.get(op.pr);
        if (!p || p.state !== "open") return;
        p.labels = p.labels.filter((l) => l !== "hold");
        if (op.k === "hold") p.labels.push("hold");
        return;
      }
      case "hand": {
        const p = k.gh.pulls.get(op.pr);
        if (!p || p.state !== "open") return;
        const main = k.gh.headOf("main")!;
        const head = k.gh.headOf(p.branch)!;
        const merged = gitOut(k.origin, ["merge-tree", "--write-tree", main, head]);
        if (merged === undefined) return;
        const landed = git(k.origin, ["commit-tree", merged.split("\n")[0]!, "-p", main, "-m", `${p.title} (#${op.pr})`]);
        git(k.origin, ["update-ref", "refs/heads/main", landed]);
        Object.assign(p, { merged: true, state: "closed", mergeSha: landed, mergedAt: new Date(k.clock.ms).toISOString() });
        k.gh.log.push(`hand #${op.pr}`);
        this.land(op.pr, `hand ${landed}`);
        return;
      }
      case "main":
        k.commitMain(op.shared ? { "shared.txt": `main ${this.i}\n` } : { [`main-${this.i}.txt`]: "main\n" });
        return;
      case "window":
        this.window = true;
        return;
      case "review": {
        const c = this.train.records.latestFor(REPO, op.pr);
        this.atWork.delete(op.pr);
        if (!c) return;
        if (op.blocking) k.gate.blocking.add(c.changeId);
        else k.gate.blocking.delete(c.changeId);
        return;
      }
      case "reviewing":
        this.atWork.add(op.pr);
        return;
      case "crash":
        this.armed = { left: op.at, done: op.done };
        return;
      case "restart":
        this.die("restart between passes");
        return;
      case "step":
        return;
    }
  }

  private files(pr: number, fail: boolean, shared: boolean, v: string): Record<string, string> {
    const files: Record<string, string> = { [`pr${pr}.txt`]: `${pr} ${v}\n` };
    if (this.setup.prs[pr - 1]!.person) files[`person/${pr}.txt`] = `${pr}\n`;
    if (fail) files["FAIL.txt"] = "red\n";
    if (shared) files["shared.txt"] = `pr ${pr} ${v}\n`;
    return files;
  }

  /** One pass of the train; a crash in it starts the next generation. */
  private async step(): Promise<boolean> {
    // A dead generation's work that had an answer before the hub died runs on, in microtasks (the fake GitHub and host
    // answer at once; a patch id's process is held as GitHub is), to its next GitHub call, patch id or sleep, where it
    // hangs. One turn of the event loop lets it get there before the next generation reads the store, as a real hub's
    // crash leaves nothing of it running beside the next: the nightly's seed 2130654166 had a dead pass move a PR to
    // merging after the restarted train took it, and it sat there.
    if (this.settled < this.gen) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      this.settled = this.gen;
    }
    const t = this.train;
    this.k.clock.ms += 61_000;
    const pass = (async () => {
      const took = await t.step(REPO);
      await t.lanes.idle();
      return took;
    })();
    const out = await Promise.race([pass, this.crashed]);
    return out === "crashed" ? true : out;
  }

  /** A submission interrupted by a restart is retried on the same store. */
  async enqueue(n: number): Promise<void> {
    const submit = () => this.train.enqueue(PROJECT, { taskId: `T${n}`, prUrl: `https://github.com/${REPO}/pull/${n}` });
    if (await Promise.race([submit(), this.crashed]) === "crashed") await submit();
  }

  /** Runs the events, then CI ends and the train runs until nothing moves; then checks the end state. */
  async run(): Promise<void> {
    const k = this.k;
    this.setup.prs.forEach((p, i) => this.push(i + 1, p.fail, p.shared));
    for (let n = 1; n <= this.setup.prs.length; n++) await this.enqueue(n);
    while (this.i < this.ops.length) {
      const op = this.ops[this.i++]!;
      if (op.k === "step") {
        this.trace.push("step");
        await this.step();
      } else this.apply(op);
    }
    this.trace.push("CI ends");
    this.armed = undefined;
    this.atWork.clear();
    let quiet = 0;
    for (let n = 0; n < 60 && quiet < 3; n++) {
      if (n > 0 || !this.duringCi) this.endCi();
      const took = await this.step();
      // Waits measured in minutes (a label's hold, a re-run's backoff) run out between passes.
      k.clock.ms += 6 * 60_000;
      quiet = took || this.pending().length > 0 ? 0 : quiet + 1;
    }
    this.end();
  }

  /** The rules over the end state. */
  private end(): void {
    const k = this.k;
    const changes = this.train.records.list({ repo: REPO, limit: 200 });
    // Never doubled: each PR lands once at most.
    for (const [pr, list] of this.landings) if (list.length > 1) this.violations.push(`#${pr} landed ${list.length} times: ${list.join("; ")}`);
    // A merge with no CI on its tree is never left as tested.
    for (const [pr, sha] of this.untested) if (this.watched.get(sha) !== true) this.violations.push(`#${pr} landed ${sha.slice(0, 12)}, a tree no CI ran on, and the train counts it tested`);
    for (let pr = 1; pr <= this.setup.prs.length; pr++) {
      const c = this.train.records.latestFor(REPO, pr)!;
      const p = k.gh.pulls.get(pr)!;
      const where = `#${pr} (${c.changeId}) ends ${c.state}${c.lastError ? `: ${c.lastError.slice(0, 120)}` : ""}`;
      // Finished or put back: a PR GitHub merged is recorded merged, and one recorded merged landed.
      if (p.merged && c.state !== "merged") this.violations.push(`${where}, but GitHub merged it`);
      if (this.landings.has(pr) && c.state !== "merged" && !p.merged) this.violations.push(`${where}, but it landed`);
      if (c.state === "merged" && !this.landings.has(pr)) this.violations.push(`${where}, but it never landed`);
      if (p.state !== "open") continue;
      // Nothing stuck once CI has ended.
      if (["queued", "rebasing", "ci", "merging"].includes(c.state)) this.violations.push(`${where} after CI ended`);
      if (c.state === "reviewing" && !k.gate.blocking.has(c.changeId)) this.violations.push(`${where} with a clean review`);
      const held = p.labels.includes("hold") || this.person(pr);
      // Ready at the end only for a hold or a person: a PR that waits for one takes no place in the line.
      if (c.state === "ready" && !held) this.violations.push(`${where}, nothing it waits for`);
      if (held && p.labels.includes("fleetd:next")) this.violations.push(`${where}, held, with the train's next label`);
      if (held && ["ci_failed", "needs_rebase"].includes(c.state)) continue;
      if (c.state === "needs_rebase" && !this.told(pr).some((m) => m.includes("could not rebase"))) this.violations.push(`${where}, its writer never told`);
    }
    // Each red head told to its writer exactly once.
    const reds = new Set(this.reds.map(([pr, head]) => `${pr} ${head}`));
    for (const key of reds) {
      const [pr, head] = key.split(" ") as [string, string];
      const told = this.told(Number(pr)).filter((m) => m.includes(`CI failed on ${head.slice(0, 12)}`)).length;
      if (told !== 1) this.violations.push(`#${pr}'s red head ${head.slice(0, 12)} told to its writer ${told} times`);
    }
    const changesOf = (pr: number) => changes.filter((c) => c.prNumber === pr).map((c) => c.state);
    if (this.violations.length > 0) this.trace.push(`end: ${[1, 2, 3, 4].map((n) => `#${n} ${changesOf(n).join(",")}`).join(" ")}`);
  }

  private told(pr: number): string[] {
    return [...this.k.host.sends, ...this.k.host.held].filter(([to]) => to === `T${pr}`).map(([, m]) => m);
  }

  done(): void {
    delete GIT_ENV.GIT_AUTHOR_DATE;
    delete GIT_ENV.GIT_COMMITTER_DATE;
    this.train.stop();
    this.k.done();
  }
}

const tree = (k: Kit, sha: string) => gitOut(k.origin, ["rev-parse", `${sha}^{tree}`]);

function isWrite(args: string[]): boolean {
  if (args[0] === "pr") return true;
  const x = args.indexOf("-X");
  if (x >= 0 && args[x + 1] !== "GET") return true;
  return args.includes("graphql") && args.some((a) => a.includes("mutation"));
}

function mergeOf(args: string[]): { n: number; sha: string } | undefined {
  const target = args.find((a) => /^repos\/[^/]+\/[^/]+\/pulls\/\d+\/merge$/.test(a));
  if (!target || args[args.indexOf("-X") + 1] !== "PUT") return undefined;
  const sha = args.find((a, i) => args[i - 1] === "-f" && a.startsWith("sha="))?.slice(4) ?? "";
  return { n: Number(target.split("/")[4]), sha };
}

