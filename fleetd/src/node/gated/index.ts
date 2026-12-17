import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { systemClock, type Clock } from "../../shared/clock.ts";
import { alive, startOf } from "../runner/host.ts";
import { command, current, hostScope, ownUnit } from "../runner/scope.ts";
import { runGated, type SecretsContext } from "../secrets/index.ts";
import { writeAtomic } from "../secrets/files.ts";
import { scrubbedEnv } from "../util.ts";
import type { GatedResult, GatedResume, GatedRun } from "../wire.ts";
import type { Job } from "./host.ts";

/** How long a kept result stays: well past any hub restart or link drop it waits out. */
const KEEP_MS = 24 * 3600 * 1000;

type Record_ = { hubId: string; result: GatedResult | null; runId?: string; pid?: number; start?: number };

const validRequest = (request: string) => /^Q[1-9][0-9]*$/.test(request);
const running = (record: Record_) => record.pid !== undefined && alive(record.pid, record.start);

export class GatedRuns {
  readonly #dir: string;
  readonly #running = new Map<string, { hubId: string; done: Promise<GatedResult> }>();
  constructor(
    nodeHome: string,
    readonly machineId: string,
    readonly fleetd = [process.execPath, join(import.meta.dir, "../../main.ts")],
    readonly clock: Clock = systemClock,
  ) {
    this.#dir = join(nodeHome, "gated");
    this.prune();
  }

  /** Runs `frame` for `hubId`, keeping its result under its request. A request running here already isn't started
   * twice: it answers with that run's result. */
  async run(frame: GatedRun, hubId: string, ctx: SecretsContext): Promise<GatedResult> {
    const request = frame.requestId;
    if (!request) return runGated(frame, ctx);
    if (!validRequest(request)) return failed(frame.id, "invalid approval request");
    const previous = this.#read(request);
    const replay = previous?.hubId === hubId && (previous.result?.id ?? previous.runId) === frame.id;
    if (this.#running.has(request) || (previous && running(previous)) || replay) {
      return this.resume({ id: frame.id, requestId: request, timeoutSec: frame.timeoutSec }, hubId);
    }
    const done = this.#launch(request, frame, hubId, ctx);
    this.#running.set(request, { hubId, done });
    try {
      return await done;
    } finally {
      this.#running.delete(request);
    }
  }

  async #launch(request: string, frame: GatedRun, hubId: string, ctx: SecretsContext): Promise<GatedResult> {
    const path = this.#path(request);
    const pending = { hubId, runId: frame.id, result: null };
    try {
      this.prune();
      mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
      writeAtomic(path, JSON.stringify(pending));
      const scope = await current();
      if (!scope && ownUnit()) return failed(frame.id, "cannot start an approved command without a separate systemd scope on this node");
      const [program, argv] = command(this.fleetd[0]!, [...this.fleetd.slice(1), "gated-host"], scope && hostScope(scope), `approved ${request}`);
      const child = spawn(program, argv, { detached: true, stdio: ["pipe", "ignore", "ignore"], env: { ...scrubbedEnv(), ...scope?.env } });
      const closed = once(child, "close");
      child.stdin.on("error", () => {});
      try {
        if (child.pid) {
          writeAtomic(path, JSON.stringify({ ...pending, pid: child.pid, start: startOf(child.pid) }));
          const { home, machineId, roots } = ctx;
          const job: Job = { path, hubId, frame, context: { home, machineId, roots }, useBoxKey: !!ctx.boxKey && !!frame.secretEnv?.length };
          child.stdin.write(JSON.stringify(job));
        }
      } finally {
        child.stdin.end();
      }
      await closed;
    } catch {
      return failed(frame.id, "could not start the approved command's host");
    }
    const record = this.#read(request);
    if (record?.hubId === hubId && record.result?.id === frame.id) return record.result;
    return failed(frame.id, "the approved command's host ended without a result; check whether it ran before trying again");
  }

  /** `gated_resume`: the request's result, once it ends when it still runs; `unknown` says why there is none. */
  async resume(frame: GatedResume, hubId: string): Promise<GatedResult> {
    const local = this.#running.get(frame.requestId);
    if (local?.hubId === hubId) return { ...(await local.done), id: frame.id };
    const record = this.#read(frame.requestId);
    if (record?.hubId !== hubId) return unknown(frame.id, `${this.machineId}'s node has no record of running it`);
    if (record.result) return { ...record.result, id: frame.id };
    const deadline = this.clock.now() + frame.timeoutSec * 1000;
    while (running(record) && this.clock.now() < deadline) await Bun.sleep(250);
    const finished = this.#read(frame.requestId);
    if (finished?.hubId === hubId && finished.result && finished.result.id === record.runId) return { ...finished.result, id: frame.id };
    return unknown(frame.id, `${this.machineId}'s command host left no result`);
  }

  #path(request: string) {
    return join(this.#dir, `${request}.json`);
  }

  #read(request: string): Record_ | undefined {
    if (!validRequest(request)) return undefined;
    try {
      return JSON.parse(readFileSync(this.#path(request), "utf8")) as Record_;
    } catch {
      return undefined;
    }
  }

  prune(): void {
    let names: string[];
    try {
      names = readdirSync(this.#dir);
    } catch {
      return;
    }
    const cutoff = this.clock.now() - KEEP_MS;
    for (const name of names) {
      const path = join(this.#dir, name);
      try {
        if (statSync(path).mtimeMs <= cutoff) rmSync(path, { force: true });
      } catch {}
    }
  }
}

const unknown = (id: string, why: string): GatedResult => ({ id, exitCode: null, outputTail: "", timedOut: false, unknown: why });
const failed = (id: string, error: string): GatedResult => ({ id, exitCode: null, outputTail: "", timedOut: false, error });
