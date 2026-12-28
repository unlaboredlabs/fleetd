// A team's export or import as a row of transfer_runs. The hub runs one `fleetd export` or `fleetd import` at a
// time on its own machine; here two at once for one team are refused by the unique index on the runs not ended, on
// any instance. Whoever works on a run renews `alive_until`: a run whose worker stopped is taken over (an import) or
// ended (an upload or an export, which lived in a request that is gone).
import { randomUUID } from "node:crypto";
import { acquireLease, type Caller, type Service, type Tx } from "../area.ts";
import { flush, objects } from "../artifacts/objects.ts";
import { getPerson } from "../people/store.ts";

/** How long a run stays someone's without a renewal, and how often it is renewed. */
export const ALIVE_SECONDS = 60;
export const RENEW_MS = 15_000;

export type RunKind = "export" | "import";
export type RunState = "uploading" | "queued" | "running" | "done" | "failed";
export type Run = {
  runId: string;
  kind: RunKind;
  state: RunState;
  pieces: number;
  bytes: number;
  createdMs: number;
  endedMs?: number;
  progress?: Progress;
  summary?: unknown;
  error?: Problem;
};

/**
 * Why a move stopped, for the app to key on (the person reads `message` and `fix`): the team has data, the file is too
 * large, it is of a newer fleetd, the passphrase doesn't open it, it isn't whole, it isn't an export, another run
 * holds the team, or the hub gave the upload up.
 */
export const REASONS = ["not_empty", "too_large", "newer", "passphrase", "damaged", "not_an_export", "busy", "cancelled"] as const;
export type Reason = (typeof REASONS)[number];

/**
 * Where an import's work is, for the app: `checking` and `staging` read the file (bytes of it), `loading` puts its
 * rows in (rows), `finishing` places what goes in after them. Written every PROGRESS_MS at most, never per row.
 */
export type Progress = { step: "checking" | "staging" | "loading" | "finishing"; done: number; total: number };
export const PROGRESS_MS = 3_000;

/** A refusal in the hub's error JSON, with its HTTP status, and its `reason` when it has one. */
/** The job kind of an import's work (./work.ts). */
export const IMPORT_JOB = "transfer.import";

export class Problem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fix: string,
    readonly reason?: Reason,
  ) {
    super(message);
  }
  get body() {
    return { code: this.code, message: this.message, fix: this.fix, ...(this.reason ? { reason: this.reason } : {}) };
  }
}

export const busy = () =>
  new Problem(409, "conflict", "Another export or import of this workspace is running.", "Wait for it to end (GET /transfer/v1/runs/<run>), then try again.", "busy");

/** Only the team's owner moves it in or out (the service's operator exports one with no key). */
export async function requireOwner(tx: Tx, caller: Caller | undefined): Promise<void> {
  const refuse = () => new Problem(403, "forbidden", "Only an owner of this workspace exports or imports it.", "Ask an owner of this workspace.");
  if (!caller || caller.kind !== "human" || !caller.person) throw refuse();
  const person = await getPerson(tx, caller.person.personId);
  if (!person || person.removedAt !== undefined || person.role !== "owner") throw refuse();
}

type RunRow = {
  run_id: string;
  kind: RunKind;
  state: RunState;
  pieces: number;
  bytes: string;
  created_ms: string;
  ended_ms: string | null;
  progress: Progress | null;
  summary: unknown;
  error: { status: number; code: string; message: string; fix: string; reason?: Reason } | null;
};

const runOf = (r: RunRow): Run => ({
  runId: r.run_id,
  kind: r.kind,
  state: r.state,
  pieces: r.pieces,
  bytes: Number(r.bytes),
  createdMs: Number(r.created_ms),
  ...(r.ended_ms === null ? {} : { endedMs: Number(r.ended_ms) }),
  ...(r.progress === null ? {} : { progress: r.progress }),
  ...(r.summary === null ? {} : { summary: r.summary }),
  ...(r.error === null ? {} : { error: new Problem(r.error.status, r.error.code, r.error.message, r.error.fix, r.error.reason) }),
});

/**
 * A new run, or `busy` while another of the team's runs. An upload or export whose request is gone (its row not
 * renewed) ends first as failed, an upload's pieces deleted: nothing can pick it up again.
 */
export async function beginRun(tx: Tx, service: Service, team: string, kind: RunKind, state: "uploading" | "running", keyId: string | undefined): Promise<string> {
  const now = service.clock.now();
  const gone = await tx<{ run_id: string; kind: RunKind }[]>`update transfer_runs set state = 'failed', ended_ms = ${now}, sealed_key = null,
      error = ${{ status: 500, code: "failed", message: "It stopped before it ended: the request carrying it was cut off.", fix: "Start it again." }}::jsonb
    where alive_until < now() and (state = 'uploading' or (kind = 'export' and state = 'running'))
    returning run_id, kind`;
  // An abandoned upload's pieces go with it, so they don't count against the team's storage.
  for (const run of gone) if (run.kind === "import") await objects(service, team, tx).dropUnder(["transfer", run.run_id]);
  const runId = randomUUID();
  // The unique index refuses a second run; a savepoint keeps the transaction usable to say so.
  await tx`savepoint transfer_begin`;
  try {
    await tx`insert into transfer_runs (run_id, kind, state, key_id, created_ms, alive_until, worker)
      values (${runId}, ${kind}, ${state}, ${keyId ?? null}, ${now}, now() + make_interval(secs => ${ALIVE_SECONDS}), ${state === "running" ? service.instance.id : null})`;
  } catch (error) {
    if ((error as { errno?: string; code?: string }).errno === "23505" || /transfer_runs_one/.test(String((error as Error).message))) {
      await tx`rollback to savepoint transfer_begin`;
      throw busy();
    }
    throw error;
  }
  await tx`release savepoint transfer_begin`;
  return runId;
}

export async function getRun(tx: Tx, runId: string): Promise<Run | undefined> {
  const [row] = await tx<RunRow[]>`select run_id, kind, state, pieces, bytes, created_ms, ended_ms, progress, summary, error from transfer_runs where run_id = ${runId}`;
  return row && runOf(row);
}

/** How long a team's scrypt keeps its next one waiting: a file's key is made or opened once in this, per team. */
export const KDF_EVERY_SECONDS = 10;

/**
 * A turn of the team's at scrypt, which makes or opens a file's key: one per team every KDF_EVERY_SECONDS whichever
 * instance is asked, by a lease nobody renews, taken before scrypt runs, whatever its passphrase turns out to be.
 * Refused with 429 meanwhile.
 */
export async function kdfTurn(service: Service, team: string): Promise<void> {
  const taken = await service.db.transaction(team, (tx) => acquireLease(tx, "transfer.kdf", randomUUID(), KDF_EVERY_SECONDS));
  if (!taken) throw new Problem(429, "failed", "A passphrase was used for this workspace a moment ago.", "Wait a few seconds, then try again.");
}

/**
 * Deletes the bytes of the objects a committed transaction dropped (an abandoned upload's pieces): `dropUnder` in a
 * transaction drops their rows, and the bytes wait for no transaction. What fails is left to the objects' own job.
 */
export async function bytesAfter(service: Service, team: string): Promise<void> {
  await flush(service, team).catch((error: unknown) => console.error(`transfer: an upload's pieces stay for the objects' job: ${error instanceof Error ? error.message : String(error)}`));
}

/** Renews a run its worker or request still holds; false once it isn't theirs (taken over, ended). */
export async function renew(service: Service, team: string, runId: string, worker?: string): Promise<boolean> {
  const rows = await service.db.one(team, (tx) => tx`update transfer_runs set alive_until = now() + make_interval(secs => ${ALIVE_SECONDS})
      where run_id = ${runId} and (kind <> 'export' or alive_until >= now())
      and state in ('uploading', 'queued', 'running') and (${worker ?? null}::uuid is null or worker = ${worker ?? null}::uuid)
      returning 1`);
  return rows.length === 1;
}

/**
 * Ends a run, done with its summary or failed with its problem. With `worker`, only while that instance still holds
 * it: one that lost it (lapsed, taken over) ends nothing. Whether it ended it.
 */
export async function endRun(tx: Tx, now: number, runId: string, outcome: { summary: unknown } | { problem: Problem }, worker?: string): Promise<boolean> {
  const summary = "summary" in outcome ? outcome.summary : null;
  const error = "problem" in outcome ? { status: outcome.problem.status, ...outcome.problem.body } : null;
  const rows = await tx`update transfer_runs set state = ${"summary" in outcome ? "done" : "failed"}, ended_ms = ${now}, worker = null, sealed_key = null,
      summary = ${summary}::jsonb, error = ${error}::jsonb
    where run_id = ${runId} and (${worker ?? null}::uuid is null or worker = ${worker ?? null}::uuid) returning 1`;
  return rows.length === 1;
}

/**
 * A reporter of the run's progress for its worker: a report is written to the run once PROGRESS_MS has passed since
 * the last write, or at once when its step is new, in a statement of its own that never holds the work up; the others
 * are dropped, and one that fails is said. A new step told while a write is on its way is written once that write
 * ends, the newest report of it then: the run never stays on a step the work has left. Only while `worker` still
 * holds the run.
 */
export function progressOf(service: Service, team: string, runId: string, worker: string): (p: Progress) => void {
  let writtenAt = 0;
  let step: Progress["step"] | undefined;
  let writing = false;
  let waiting: Progress | undefined;
  const write = (p: Progress) => {
    writing = true;
    writtenAt = performance.now();
    step = p.step;
    service.db
      .one(team, (tx) => tx`update transfer_runs set progress = ${p}::jsonb where run_id = ${runId} and worker = ${worker}::uuid and state = 'running'`)
      .catch((error: unknown) => console.error(`transfer: a run's progress wasn't written: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        writing = false;
        const next = waiting;
        waiting = undefined;
        if (next) write(next);
      });
  };
  return (p) => {
    if (writing) {
      if (p.step !== step || waiting !== undefined) waiting = p;
      return;
    }
    if (p.step === step && performance.now() - writtenAt < PROGRESS_MS) return;
    write(p);
  };
}

/** Renews the run every RENEW_MS until `stop` is called. */
export function keepAlive(service: Service, team: string, runId: string, worker?: string, lost?: () => void): () => void {
  const timer = setInterval(() => {
    renew(service, team, runId, worker).then(
      (held) => {
        if (!held) lost?.();
      },
      (error) => console.error(`transfer: renewing a run failed: ${error instanceof Error ? error.message : String(error)}`),
    );
  }, RENEW_MS);
  return () => clearInterval(timer);
}
