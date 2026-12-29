// An import's work, as a job any instance takes. A job's handler is short (src/jobs.ts: under its 60 s lease), and an
// import of a large file is not: the job claims the run for its instance, sets the next look at it, and the work runs
// beside the jobs loop, renewing the run while it goes. An instance that stops (killed, or drained, which aborts the
// work and rolls its transaction back) stops renewing, and the next look, on any instance, starts it again from the
// file's start. Its pieces stay until the run ends.
import { TransferError } from "fleetd/hub/transfer/format";
import { addJob, type JobHandler, limitRefusal, perInstance, type Refusal, type Service, type Tx } from "../area.ts";
import { objects } from "../artifacts/objects.ts";
import { open } from "../vault/team_keys.ts";
import { holds, importTeam, Lost, pieces, problemOf } from "./import.ts";
import { isMovedInto, open as openTeam, stop as stopMoving, told } from "./moving.ts";
import { ALIVE_SECONDS, endRun, IMPORT_JOB, keepAlive, Problem, type Progress, progressOf } from "./runs.ts";
import { SUPPORT_EMAIL } from "../support.ts";

export { IMPORT_JOB };
/** How often a run's job looks whether its worker is still at it. */
const LOOK_SECONDS = 30;
/** Taken up this many times without an end (its instance stopped, or the import stopped it): it ends as failed. */
const MAX_TRIES = 3;

type Working = { team: string; controller: AbortController; done: Promise<void>; step: string; since: number };
/** This instance's imports under way, and the teams it holds a claimed run of: one leaves once its last import ends. */
const working = perInstance((): Map<string, Working> => new Map());
const claimedFor = perInstance((): Set<string> => new Set());

export const importJob: JobHandler = async ({ tx, team, service }, job) => {
  const { runId } = job.data as { runId: string };
  const [run] = await tx<{ state: string; lapsed: boolean }[]>`
    select state, alive_until < now() as lapsed from transfer_runs where run_id = ${runId} for update`;
  if (!run || (run.state !== "queued" && run.state !== "running")) return;
  await addJob(tx, IMPORT_JOB, { runId }, LOOK_SECONDS);
  if (run.state === "running" && !run.lapsed) return;
  if (working(service).has(runId)) return;
  const [claimed] = await tx<{ tries: number }[]>`update transfer_runs set state = 'running', worker = ${service.instance.id}, tries = tries + 1,
      alive_until = now() + make_interval(secs => ${ALIVE_SECONDS}) where run_id = ${runId} returning tries`;
  if ((claimed?.tries ?? 0) > MAX_TRIES) {
    const [at] = await tx<{ loaded: unknown }[]>`select loaded from transfer_runs where run_id = ${runId}`;
    const problem =
      at?.loaded === null || at?.loaded === undefined
        ? new Problem(500, "failed", `The import was started ${MAX_TRIES} times and never ended; nothing of it was kept.`, `Export the workspace again, then import the new file; if it stops again, write to ${SUPPORT_EMAIL}.`)
        : new Problem(500, "failed", `The import was started ${MAX_TRIES} times and never ended.`, `Move the workspace again from its app: the move goes on into this one. If it stops again, write to ${SUPPORT_EMAIL}.`);
    // The team's other instances hear of a stop at their beat: this transaction is the job's, still open.
    await failRun(service, team, runId, problem, undefined, tx);
    await objects(service, team, tx).dropUnder(["transfer", runId]);
    return;
  }
  claimedFor(service).add(team);
  // The work begins at once, from the claim as it commits (`beginWork`), waiting on this transaction's lock on the run.
  const controller = new AbortController();
  const entry: Working = { team, controller, done: Promise.resolve(), step: "claimed", since: performance.now() };
  working(service).set(runId, entry);
  entry.done = new Promise((resolve) => setTimeout(resolve, 0))
    .then(() => work(service, team, runId, controller))
    .catch((error: unknown) => complain("an import stopped", error))
    .finally(() => {
      working(service).delete(runId);
      if (![...working(service).values()].some((w) => w.team === team)) claimedFor(service).delete(team);
    });
};

/** This instance's imports under way: each one's run, the step it is at, and how long it has been there. */
export function importsUnderWay(service: Service): { runId: string; step: string; forMs: number }[] {
  return [...working(service)].map(([runId, w]) => ({ runId, step: w.step, forMs: Math.round(performance.now() - w.since) }));
}

/**
 * Aborts this instance's imports and waits for their transactions to roll back; then every run it still holds lapses
 * at once, so the next look on any instance takes it up, whatever state the work was in when it stopped.
 */
export async function drain(service: Service): Promise<void> {
  const all = [...working(service).values()];
  for (const w of all) w.controller.abort(new Error("the instance is stopping"));
  await Promise.all(all.map((w) => w.done));
  const me = service.instance.id;
  for (const team of claimedFor(service)) {
    await service.db
      .one(team, (tx) => tx`update transfer_runs set alive_until = now() where worker = ${me} and state = 'running' and alive_until > now()`)
      .catch((error: unknown) => complain("a stopping instance's import stays held until it lapses", error));
  }
}

/**
 * An import's work begins: its claim as committed, renewed; undefined, said, when the run isn't this instance's.
 *
 * The job that claimed the run starts the work while its own transaction is still open. A statement that tested the
 * claim in its condition (`where worker = …`) would be judged on the run as it was before the claim, match nothing
 * without waiting, and stop the work with nothing said, leaving the run claimed with nobody on it until it lapsed.
 * The run is read by its id alone, `for update`: that waits for the claim's transaction to end, then reads the run as
 * it committed.
 */
export async function beginWork(service: Service, team: string, runId: string): Promise<{ pieces: number; bytes: number; sealed_key: Uint8Array | null; historyOf?: string } | undefined> {
  const me = service.instance.id;
  return await service.db.transaction(team, async (tx) => {
    const [run] = await tx<{ state: string; worker: string | null; pieces: number; bytes: string; sealed_key: Uint8Array | null; history_of: string | null }[]>`
      select state, worker::text as worker, pieces, bytes, sealed_key, history_of::text as history_of from transfer_runs where run_id = ${runId} for update`;
    if (!run || run.state !== "running" || run.worker !== me) {
      const was = run ? `${run.state}, held by ${run.worker ?? "no instance"}` : "no such run";
      console.error(`transfer: import ${runId} isn't this instance's when its work begins (${was}): its work doesn't start here`);
      return undefined;
    }
    await tx`update transfer_runs set alive_until = now() + make_interval(secs => ${ALIVE_SECONDS}) where run_id = ${runId}`;
    return { pieces: run.pieces, bytes: Number(run.bytes), sealed_key: run.sealed_key, ...(run.history_of ? { historyOf: run.history_of } : {}) };
  });
}

/** `source`'s bytes as they go by, told to `report` as `step`'s progress out of `total`. */
async function* counted(source: AsyncIterable<Uint8Array>, step: Progress["step"], total: number, report: (p: Progress) => void): AsyncGenerator<Uint8Array> {
  let done = 0;
  report({ step, done, total });
  for await (const chunk of source) {
    done += chunk.length;
    report({ step, done, total });
    yield chunk;
  }
}

/** The run lapses at once, so the next look on any instance takes it up. */
async function lapse(service: Service, team: string, runId: string): Promise<void> {
  await service.db
    .one(team, (tx) => tx`update transfer_runs set alive_until = now() where run_id = ${runId} and worker = ${service.instance.id}`)
    .catch((error: unknown) => complain("a stopped import stays held until it lapses", error));
}

/**
 * Ends the run as failed, the team as it was before the move closed it: a workspace with nothing in it opens again,
 * and one a move stopped part way into before (an import that loaded table by table) stays closed, saying so, for a
 * move again to go on into it (./moving.ts). Whether it ended it (with `worker`, only while that instance still holds
 * it).
 */
async function failRun(service: Service, team: string, runId: string, problem: Problem, worker?: string, tx?: Tx): Promise<boolean> {
  const end = async (tx: Tx) => {
    const closed = await isMovedInto(tx, team);
    const partly = closed && (await holds(tx)).length > 0;
    const said = partly
      ? new Problem(problem.status, problem.code, `${problem.message} Part of the workspace went in, so this one stays closed until it is moved again.`, "Move the workspace again from its app: the move goes on into this one.", problem.reason)
      : problem;
    if (!(await endRun(tx, service.clock.now(), runId, { problem: said }, worker))) return { ended: false, closed, partly };
    if (partly) await stopMoving(tx, team);
    else if (closed) await openTeam(tx, team);
    return { ended: true, closed, partly };
  };
  const out = tx ? await end(tx) : await service.db.transaction(team, end);
  if (out.ended && out.closed && !tx) await told(service, out.partly ? { team, state: "stopped" } : { team });
  return out.ended;
}

const complain = (what: string, error: unknown) => console.error(`transfer: ${what}: ${error instanceof Error ? error.message : String(error)}`);

/**
 * Runs the import this instance claimed. Nothing it does may reject: it runs beside the jobs loop, where a rejection
 * would end the process. A failure of the database while it begins or ends leaves the run to lapse, and the next
 * look takes it up again, up to MAX_TRIES.
 */
async function work(service: Service, team: string, runId: string, controller: AbortController): Promise<void> {
  const me = service.instance.id;
  const store = objects(service, team);
  let stop = () => {};
  let key: Uint8Array | undefined;
  let ended = false;
  try {
    const claim = await beginWork(service, team, runId);
    if (!claim) return;
    stop = keepAlive(service, team, runId, me, () => {
      console.error(`transfer: import ${runId} is no longer this instance's (another took it over, or it ended): its work here stops`);
      controller.abort(new Error("another instance took the import over"));
    });
    let problem: Problem | undefined;
    try {
      if (claim.sealed_key) {
        const sealed = new Uint8Array(claim.sealed_key);
        key = await service.db.transaction(team, (tx) => open({ tx, service }, sealed));
        if (!key) throw new Problem(500, "failed", "The import's key no longer opens.", "Start the import again.");
      }
      const step = (what: string) => {
        const entry = working(service).get(runId);
        if (entry) Object.assign(entry, { step: what, since: performance.now() });
      };
      const report = progressOf(service, team, runId, me);
      // The file is read from the store once, checked as it goes (./import.ts stages it from its copy on disk).
      const source = () => counted(pieces(store, runId, claim.pieces, step), "checking", claim.bytes, report);
      // It ends the run itself, with its last rows.
      const summary = await importTeam(service, team, { runId, worker: me, ...(claim.historyOf ? { historyOf: claim.historyOf } : {}) }, source, key, controller.signal, step, report);
      ended = true;
      console.log(`transfer: an import ended (${summary.tables} tables, ${summary.rows} rows)`);
    } catch (error) {
      if (controller.signal.aborted || error instanceof Lost) {
        // Drained or taken over: whoever looks next goes on with it from where its rows got to.
        await lapse(service, team, runId);
        return;
      }
      const limited = limitRefusal(error);
      if (!(error instanceof TransferError) && !(error instanceof Problem) && !limited) {
        // The database or the store failing a moment: the next look, on any instance, goes on with it, up to MAX_TRIES.
        complain("an import stopped; it is taken up again", error);
        await lapse(service, team, runId);
        return;
      }
      problem = error instanceof TransferError ? problemOf(error) : error instanceof Problem ? error : new Problem((limited as Refusal).status, (limited as Refusal).code, (limited as Refusal).message, (limited as Refusal).fix);
    }
    if (problem) ended = await failRun(service, team, runId, problem, me);
    if (!ended) console.error(`transfer: import ${runId} wasn't this instance's any more when its work ended: what it did is left to the one that holds it`);
  } catch (error) {
    complain("an import's run couldn't be begun or ended; it is taken up again", error);
  } finally {
    stop();
    key?.fill(0);
  }
  // Only the instance that ended the run deletes its pieces: one that lost it leaves them to the one that has it.
  if (ended) await store.deleteUnder(["transfer", runId]).catch((error: unknown) => complain("an import's pieces stayed", error));
}
