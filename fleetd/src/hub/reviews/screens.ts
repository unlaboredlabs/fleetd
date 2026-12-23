// The check on screens (proof by use) on the train: once a PR's order has user steps (its bot checks changes on
// screens: leads/steps.ts) and the PR touches what its repo's `.fleetd/screen-check.json` covers, a QA review task tries
// the steps on the PR's own build, on a Linux desktop, beside the diff review. It never sees the code: it has a desktop
// and its verdict, no shell. Its line goes at the top of the PR and into the Change's status; the clip is its desktop's
// recording, for members only. A step that fails twice sends the PR back to its writer as red CI does; a flake and
// "couldn't run it" show on the PR and hold nothing. A PR its review passed waits for a check at work HOLD_MS at most.
//
// Each Change's check is a train wait (`train_waits`, kind "screens") at its patch and the steps it checks.
import type { Database } from "bun:sqlite";
import type { Change, UserStep } from "../../shared/contracts.ts";
import { tellWriter } from "../train/back.ts";
import type { TrainHost } from "../train/host.ts";
import { hostApi } from "../train/host_api.ts";
import { BLOCKED_PREFIX, peopleNote, ROUND_LIMIT_PREFIX } from "../train/notes.ts";
import { WAIT_SCREENS } from "../train/states.ts";
import { fixYourPr, type Train } from "../train/service.ts";
import { peopleHold } from "./people_rules.ts";
import {
  cappedLine,
  CHECKER_PROMPT,
  checkTitle,
  clipPart,
  commands,
  CONFIG_PATH,
  type Config,
  forWriter,
  HOLD_MS,
  line,
  noVerdict,
  parseConfig,
  PATCHES_MAX,
  RUN_MAX_MS,
  runningLine,
  type Seen,
  seen,
  settle,
  type Settled,
  stepName,
  touches,
  withLine,
} from "./screens_rules.ts";
import { readFindings } from "./verdict_input.ts";
import { openFindings } from "./plan.ts";
import { runOf } from "./run.ts";

export const SCREENS_BY = "hub:screens";
const KIND = WAIT_SCREENS;
/** How long a base's `.fleetd/screen-check.json` is trusted before it is read again. */
const CONFIG_TTL_MS = 10 * 60_000;
/** The checker's model where the workspace offers it: it reads screens well, at a fraction of the reviewers' cost. */
const CHECKER_MODEL = "claude-sonnet-5-5";
/** Where a Change held by a failed check says so; a new patch clears it. */
export const SCREENS_HOLD = `${BLOCKED_PREFIX}checked on screens: `;

/** One run of the check: its task ("" for one that didn't start), when it started, and what it found once it ended. */
type Run = { task: string; atMs?: number; seen?: Seen };
const stepsKey = (steps: UserStep[]) =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(steps.map((step) => [step.text, !!step.hidden]))).digest("hex");
type State = {
  stepsKey?: string;
  /** The versions of the PR checked so far, this one counted. */
  patches: number;
  runs: Run[];
  final?: Settled;
  /** When its review first passed while it was still at work. */
  heldSinceMs?: number;
  /** Its writer heard of its failure. */
  told?: true;
  /** It doesn't run on this patch: its repo has no check, the PR touches nothing it covers, or PATCHES_MAX were checked. */
  skip?: "untouched" | "capped";
  /** The hold ran out with it still at work. */
  lapsed?: true;
};

const parse = (text: string): State => {
  try {
    const s = JSON.parse(text) as State;
    return { ...s, runs: Array.isArray(s.runs) ? s.runs : [], patches: typeof s.patches === "number" ? s.patches : 0 };
  } catch {
    return { patches: 0, runs: [] };
  }
};

/** A run that didn't pass is seen and its rerun didn't start: GitHub couldn't be read then. */
const rerunWaits = (s: State): boolean => !s.final && s.runs.length === 1 && settle(s.runs.map((r) => r.seen))?.kind === "rerun";

export class Screens {
  private readonly configs = new Map<string, [number, Config | { why: string } | undefined]>();

  constructor(
    private readonly train: Train,
    private readonly host: TrainHost,
    private readonly db: Database,
  ) {}

  private steps(change: Change): UserStep[] {
    return this.host.proofSteps?.(change.workstreamId) ?? [];
  }

  private state(changeId: string): [string, State] | undefined {
    const w = this.train.records.wait(changeId, KIND);
    return w ? [w.head, parse(w.state)] : undefined;
  }

  private candidate(change: Change) {
    const run = runOf(this.db, change.changeId);
    return run?.headSha === change.headSha && run.patchId === change.patchId ? run.candidate : undefined;
  }

  private key(change: Change): string | undefined {
    const candidate = this.candidate(change);
    return candidate ? `${change.patchId}:${change.headSha}:${candidate.tree}:${candidate.base}:${candidate.baseRef}` : change.patchId;
  }

  private save(changeId: string, patch: string, s: State): void {
    this.train.records.setWait(changeId, KIND, patch, JSON.stringify(s));
  }

  /**
   * The base's config, read at most every CONFIG_TTL_MS: undefined without one, and what is wrong with one that can't
   * be used. It throws when GitHub can't be read, so the next look tries again.
   */
  private async config(repo: string, base: string): Promise<Config | { why: string } | undefined> {
    const key = `${repo}\u0000${base}`;
    const now = this.train.nowMs();
    const cached = this.configs.get(key);
    if (cached && now - cached[0] < CONFIG_TTL_MS) return cached[1];
    const text = await hostApi(this.train, repo).file(repo, CONFIG_PATH, base);
    let config: Config | { why: string } | undefined;
    try {
      config = text === undefined ? undefined : parseConfig(text);
    } catch (error) {
      config = { why: (error as Error).message };
    }
    this.configs.set(key, [now, config]);
    return config;
  }

  /**
   * Starts the check of the Change's patch, once: when its order has steps, its repo's base has the config, the PR
   * touches what it covers, and fewer than PATCHES_MAX versions of it were checked. A check of an earlier patch still at
   * work is cancelled, and its hold goes.
   */
  async start(change: Change, patchId: string): Promise<void> {
    patchId = this.key(change) ?? patchId;
    const before = this.state(change.changeId);
    const steps = this.steps(change);
    const key = stepsKey(steps);
    if (before?.[0] === patchId && before[1].stepsKey === key) {
      await this.overdue(change, before[1]);
      // A rerun GitHub kept from starting: tried again on each look.
      if (this.host.moved?.() === undefined && rerunWaits(before[1])) await this.next(change, patchId, before[1]);
      return;
    }
    if (this.host.moved?.() !== undefined) return;
    if (before) await this.drop(change, before[1]);
    if (steps.length === 0) {
      if (before) this.train.records.endWait(change.changeId, KIND);
      return;
    }
    const rechecking = before?.[0] === patchId && before[1].runs.length > 0;
    const patches = (before?.[1].patches ?? 0) - (rechecking ? 1 : 0);
    const begin = (s: State) => {
      if (before?.[0] === patchId) this.train.records.endWait(change.changeId, KIND);
      this.train.records.startWait(change, KIND, patchId, this.train.nowMs(), JSON.stringify({ ...s, stepsKey: key }));
    };
    let pull;
    try {
      pull = await hostApi(this.train, change.repo).pull(change.repo, change.prNumber);
    } catch (error) {
      console.warn(`screens: ${change.prUrl} not read: ${(error as Error).message}`);
      return;
    }
    let config;
    try {
      config = await this.config(change.repo, this.candidate(change)?.base ?? pull.base.ref);
    } catch (error) {
      // GitHub away: the next look tries again.
      this.train.warnHourly([`screens: ${CONFIG_PATH} on ${change.repo} ${pull.base.ref}`], (error as Error).message, `screens: ${CONFIG_PATH} not read on ${change.repo} ${pull.base.ref}: ${(error as Error).message}`);
      return;
    }
    if (!config) {
      begin({ patches, runs: [], skip: "untouched" });
      return;
    }
    // A config that can't be used says so on every PR whose order has steps, and holds none.
    if ("why" in config) {
      const final: Settled = { kind: "couldnt", why: config.why };
      begin({ patches, runs: [], final });
      await this.post(change, line(steps, final));
      this.statusNote(change, line(steps, final));
      return;
    }
    const files = await hostApi(this.train, change.repo).pullFiles(change.repo, change.prNumber).catch(() => undefined);
    // Too many files to list: it touches what the config covers, as likely as not.
    if (files && !touches(config, files.flatMap((f) => [f.path, ...(f.previousPath ? [f.previousPath] : [])]))) {
      begin({ patches, runs: [], skip: "untouched" });
      return;
    }
    if (patches >= PATCHES_MAX) {
      begin({ patches, runs: [], skip: "capped" });
      await this.post(change, cappedLine());
      return;
    }
    const state: State = { patches: patches + 1, runs: [] };
    const task = await this.spawn(change, config);
    if (typeof task === "string") state.runs.push({ task, atMs: this.train.nowMs() });
    else state.final = { kind: "couldnt", why: task.why };
    begin(state);
    await this.post(change, state.final ? line(steps, state.final) : runningLine(steps));
    if (state.final) this.statusNote(change, line(steps, state.final));
  }

  /** An earlier patch's check: its run at work is cancelled, and a hold it put on the Change goes. */
  private async drop(change: Change, s: State): Promise<void> {
    for (const r of s.runs) {
      if (r.seen !== undefined || r.task === "") continue;
      const state = this.host.task(r.task)?.state;
      if (state === "done" || state === "failed" || state === "cancelled") continue;
      try {
        await this.host.cancelTask(change.projectRef, SCREENS_BY, r.task, "a newer version of the PR is checked instead");
      } catch (error) {
        console.warn(`screens: ${r.task} not cancelled: ${(error as Error).message}`);
      }
    }
    if (change.lastError?.startsWith(SCREENS_HOLD)) {
      this.train.update(change.changeId, ["reviewing"], (c) => {
        const { lastError: _, ...rest } = c;
        return rest;
      });
    }
  }

  /** Stops a run at work past RUN_MAX_MS: its end comes back as a run that was stopped (`ran`). */
  private async overdue(change: Change, s: State): Promise<void> {
    if (s.final) return;
    const now = this.train.nowMs();
    for (const r of s.runs) {
      if (r.seen !== undefined || r.task === "" || r.atMs === undefined || now - r.atMs < RUN_MAX_MS) continue;
      const state = this.host.task(r.task)?.state;
      if (state === "done" || state === "failed" || state === "cancelled") continue;
      try {
        await this.host.cancelTask(change.projectRef, SCREENS_BY, r.task, `the check on screens took more than ${RUN_MAX_MS / 60_000} minutes`);
      } catch (error) {
        console.warn(`screens: ${r.task} not stopped: ${(error as Error).message}`);
      }
    }
  }

  /** Spawns a run of the check: its task, or why it couldn't start. */
  private async spawn(change: Change, config: Config): Promise<string | { why: string }> {
    const offered = this.host.offeredModels?.(change.projectRef, change.workstreamId) ?? [];
    const model = offered.some((m) => m.id === CHECKER_MODEL) ? CHECKER_MODEL : undefined;
    try {
      const task = await this.host.spawnReview({
        projectRef: change.projectRef,
        ...(change.taskId ? { taskId: change.taskId } : {}),
        by: SCREENS_BY,
        workstreamId: change.workstreamId,
        title: checkTitle(change.prNumber),
        prompt: CHECKER_PROMPT,
        pr: change.prUrl,
        ...(model ? { model, reasoning: "medium" as const } : {}),
        screens: commands(config, this.steps(change)),
      });
      return task.taskId;
    } catch (error) {
      const why = `its checker didn't start: ${(error as Error).message}`;
      console.warn(`screens: ${change.prUrl}: ${why}`);
      return { why };
    }
  }

  /** The Change whose check `taskId` runs, and the patch it checks. */
  private owner(taskId: string): [string, string, State] | undefined {
    const rows = this.db
      .query<{ change_id: string; head: string; state: string }, [string, string]>(
        "SELECT change_id, head, state FROM train_waits WHERE kind = ?1 AND instr(state, ?2) > 0",
      )
      .all(KIND, `"${taskId}"`);
    for (const r of rows) {
      const s = parse(r.state);
      if (s.runs.some((run) => run.task === taskId)) return [r.change_id, r.head, s];
    }
    return undefined;
  }

  /** Whether `taskId` is a check's run. */
  owns(taskId: string): boolean {
    return this.owner(taskId) !== undefined;
  }

  /** What a run found: its verdict, else (it ended without one) that it couldn't run. */
  private found(run: Run, ended: boolean, head?: string): Seen | undefined {
    const row = this.db
      .query<{ sha: string; blocking: number; data: string }, [string]>("SELECT sha, blocking, data FROM review_verdicts WHERE task_id = ?1 ORDER BY n DESC LIMIT 1")
      .get(run.task);
    if (row) {
      if (head && row.sha !== head) return noVerdict("the check was not on the assigned head");
      try {
        const data = JSON.parse(row.data) as { findings?: unknown };
        return seen(readFindings(data.findings ?? []), row.blocking);
      } catch {
        return seen([], row.blocking);
      }
    }
    if (!ended) return undefined;
    if (this.host.task(run.task)?.state !== "cancelled") return noVerdict("its checker ended without a verdict");
    const late = run.atMs !== undefined && this.train.nowMs() - run.atMs >= RUN_MAX_MS;
    return noVerdict(late ? `its checker took more than ${RUN_MAX_MS / 60_000} minutes` : "its checker was stopped");
  }

  /**
   * A run's verdict, or its task's end (`ended`): what it found is kept, the check runs once more or settles, and the
   * PR's line says where it stands. The Change it checks, for the gate to look at again.
   */
  async ran(taskId: string, ended: boolean): Promise<string | undefined> {
    const own = this.owner(taskId);
    if (!own) return undefined;
    const [changeId, patch, s] = own;
    const run = s.runs.find((r) => r.task === taskId)!;
    if (run.seen !== undefined || s.final) return undefined;
    const change = this.train.records.get(changeId);
    const found = this.found(run, ended, change && this.candidate(change) ? change.headSha : undefined);
    if (!found) return undefined;
    run.seen = found;
    if (!change || this.key(change) !== patch) {
      this.save(changeId, patch, s);
      return undefined;
    }
    await this.next(change, patch, s);
    return changeId;
  }

  /**
   * Where the patch's check goes after its runs so far: it runs once more or settles, and the PR's line says where it
   * stands. A rerun GitHub can't be read for waits for a later look (`start`), never counted as a run that couldn't
   * run: beside a step that failed once, that would call a real break a flake and let it merge.
   */
  private async next(change: Change, patch: string, s: State): Promise<void> {
    const steps = this.steps(change);
    if (s.stepsKey !== stepsKey(steps)) return;
    let settled = settle(s.runs.map((r) => r.seen));
    if (settled?.kind === "rerun") {
      const again = await this.again(change);
      if (again === undefined) {
        // Nor can the PR's line change: it stays as it is until then.
        this.save(change.changeId, patch, s);
        return;
      }
      if (typeof again === "string") s.runs.push({ task: again, atMs: this.train.nowMs() });
      else {
        s.runs.push({ task: "", seen: noVerdict(again.why) });
        settled = settle(s.runs.map((r) => r.seen));
      }
    }
    if (settled && settled.kind !== "rerun") s.final = settled;
    this.save(change.changeId, patch, s);
    await this.post(change, settled ? this.withClip(change, line(steps, settled), s) : runningLine(steps));
    if (s.final) this.statusNote(change, line(steps, s.final));
    if (s.final?.kind === "failed") await this.block(change, patch, s, steps);
  }

  /** The check's second run: its task, why it couldn't start, or undefined while GitHub can't be read. */
  private async again(change: Change): Promise<string | { why: string } | undefined> {
    let config;
    try {
      const pull = await hostApi(this.train, change.repo).pull(change.repo, change.prNumber);
      config = await this.config(change.repo, this.candidate(change)?.base ?? pull.base.ref);
    } catch (error) {
      const message = (error as Error).message;
      this.train.warnHourly([`screens: rerun of ${change.changeId}`], message, `screens: ${change.prUrl} runs its check again once GitHub can be read: ${message}`);
      return undefined;
    }
    if (!config) return { why: `${CONFIG_PATH} is gone from the base` };
    return "why" in config ? config : this.spawn(change, config);
  }

  /**
   * What the check asks of a Change whose review passed: `go`, `wait` (still at work, within HOLD_MS of the review
   * passing), or `blocked` (a step failed twice: it went back to its writer).
   */
  async hold(change: Change): Promise<"go" | "wait" | "blocked"> {
    const own = this.state(change.changeId);
    if (!own || own[0] !== this.key(change)) return "go";
    const [patch, s] = own;
    if (s.skip) return "go";
    const steps = this.steps(change);
    if (s.stepsKey !== stepsKey(steps)) return steps.length ? "wait" : "go";
    if (s.final?.kind === "failed") {
      await this.block(change, patch, s, steps);
      return "blocked";
    }
    if (s.final || s.lapsed) return "go";
    const now = this.train.nowMs();
    if (s.heldSinceMs === undefined) {
      s.heldSinceMs = now;
      this.save(change.changeId, patch, s);
      this.statusNote(change, "its review passed; it waits for its check on screens, 10 minutes at most");
    }
    if (now - s.heldSinceMs < HOLD_MS) return "wait";
    s.lapsed = true;
    this.save(change.changeId, patch, s);
    this.statusNote(change, "its check on screens didn't finish within 10 minutes of its review passing, so it goes on without it");
    return "go";
  }

  /** Whether the check of the Change's patch failed: the last look before it merges. */
  failed(change: Change): boolean {
    return this.failureText(change) !== undefined;
  }

  failureText(change: Change): string | undefined {
    const own = this.state(change.changeId);
    if (!own || own[0] !== this.key(change) || own[1].final?.kind !== "failed") return;
    const steps = this.steps(change);
    if (own[1].stepsKey === stepsKey(steps)) return forWriter(steps, own[1].final);
  }

  /** The failed check's hold on the Change, and its writer told once, as red CI is. */
  private async block(change: Change, patch: string, s: State, steps: UserStep[]): Promise<void> {
    const final = s.final;
    if (final?.kind !== "failed") return;
    const why = `${SCREENS_HOLD}${stepName(steps, final.n)} failed twice`;
    const now = this.train.records.get(change.changeId) ?? change;
    if (now.state === "reviewing" && now.lastError !== why) this.train.update(now.changeId, ["reviewing"], (c) => ({ ...c, lastError: why }));
    else if (["ready", "rebasing", "ci", "merging"].includes(now.state)) this.train.toReview(now, why);
    if (s.told) return;
    const review = runOf(this.db, change.changeId);
    const author = this.train.withWriter(now).taskId;
    if (review?.candidate && (!review.sent || !s.lapsed)) {
      if (!review.sent && (!review.settled || !openFindings(review).length) && author) {
        const text = `${change.prUrl}: Early screen blocker at ${change.headSha}. The round is still running; do not push until the repair packet arrives.\n${forWriter(steps, final)}`;
        await this.host.messageTask(change.projectRef, SCREENS_BY, author, text).catch(error => console.warn(`screens: preview not delivered: ${error}`));
        s.told = true;
        this.save(change.changeId, patch, s);
      }
      return;
    }
    s.told = true;
    this.save(change.changeId, patch, s);
    if (author === undefined) return;
    const problem = `a user agent tried it on screens: ${stepName(steps, final.n)} failed twice`;
    const next =
      s.patches < PATCHES_MAX
        ? "The check runs again on your next push."
        : `The check ran on ${PATCHES_MAX} versions of this PR, its most, so your next push merges without it.`;
    const text = fixYourPr(this.train.promptSet(now), now, problem, `${forWriter(steps, final)}\n\n${next}`);
    const failed = await tellWriter(this.train, now, author, text, SCREENS_BY);
    if (failed !== undefined) console.warn(`screens: ${author} not told of ${now.prUrl}: ${failed}`);
  }

  /** The line in the Change's status, where nothing that holds it is said there now. */
  private statusNote(change: Change, text: string): void {
    const now = this.train.records.get(change.changeId);
    const holds = [BLOCKED_PREFIX, ROUND_LIMIT_PREFIX, peopleNote(change.repo), peopleHold(change.repo)];
    const held = (e: string | undefined) => !!e && holds.some((hold) => e.startsWith(hold));
    if (now && now.state === "reviewing" && !held(now.lastError)) this.train.note(now.changeId, text);
  }

  /** A settled line on the PR, and where to watch the clip of its newest run that ran. */
  private withClip(change: Change, text: string, s: State): string {
    const run = s.runs.findLast((r) => r.task !== "" && r.seen !== undefined);
    if (!run) return text;
    if (!this.host.clipLink) return `${text} ${clipPart(change.prNumber, undefined)}`;
    const link = this.host.clipLink(run.task);
    return link ? `${text} ${clipPart(change.prNumber, link)}` : text;
  }

  /** The line at the top of the PR's description. */
  private async post(change: Change, text: string): Promise<void> {
    if (this.host.moved?.() !== undefined) return;
    try {
      const pull = await hostApi(this.train, change.repo).pull(change.repo, change.prNumber);
      const body = withLine(pull.body, text);
      if (body !== pull.body) await hostApi(this.train, change.repo).editPull(change.repo, change.prNumber, [["body", body]]);
    } catch (error) {
      console.warn(`screens: line not put on ${change.prUrl}: ${(error as Error).message}`);
    }
  }
}
