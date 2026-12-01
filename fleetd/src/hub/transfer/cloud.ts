// fleetd cloud's owner routes for a hub moving in (fleetd-cloud src/transfer/http.ts), as the moving hub calls them
// with a device key of an owner of the team:
//
//   GET    /transfer/v1/imports/check           opens nothing: whether the team takes a move now, and its room
//   POST   /transfer/v1/imports                 a new import into the empty team: { runId, pieceBytes, maxBytes?, migrations?,
//                                               direct?, piecesAhead? (pieces it takes at once, in any order) }; with
//                                               { historyOf: <run> }, the workspace's older history after that import
//                                               ended, into the team open by then (a cloud whose check says `history`)
//   PUT    /transfer/v1/imports/{run}/{n}       the export's n-th piece; sent again after a cut, it replaces itself
//   POST   /transfer/v1/imports/{run}/{n}/url   with `direct` at begin, instead: an address to PUT the piece to in the
//                                               cloud's store, signed for exactly its size
//   POST   /transfer/v1/imports/{run}/{n}/done  that piece landed in the store: the cloud checks its size and counts it
//   POST   /transfer/v1/imports/{run}/start     its passphrase in a header, never in an address
//   DELETE /transfer/v1/imports/{run}           an upload given up: the run ends, its pieces go; its body, why
//                                               ({ reason, message }), which the cloud keeps on the run
//   GET    /transfer/v1/runs/{run}              the run: state, and its summary or what stopped it
//   POST   /transfer/v1/imports/{run}/rejoin    a done run's machines, each with a fresh one-time code to enrol by
//   GET    /transfer/v1/imports/{run}/rejoin    the same, codes left out: which machines have joined
//
// A refusal is the hub's `{ code, message, fix }` with a `reason` to key on. Nothing here logs a key, a code or the
// passphrase.

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** The cloud answered with a refusal. */
export class CloudRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly reason: string | undefined,
    message: string,
    readonly fix: string | undefined,
  ) {
    super(message);
  }
}

/** The cloud wasn't reached, or answered with something that isn't fleetd cloud's: worth trying again. */
export class CloudUnreached extends Error {}

/**
 * What the team says before anything is packed; an older cloud has no such route. `historyTables`: it takes a move in
 * two files, these tables' older rows after the rest (export.ts `part`).
 */
export type Checked = { empty: boolean; why?: string; maxBytes?: number; migrations?: string[]; historyTables?: string[] };
/** `ahead`: how many pieces past the highest landed the cloud takes at once, in any order (absent: one after another). */
export type Begun = { runId: string; pieceBytes: number; maxBytes?: number; migrations?: string[]; direct?: boolean; ahead?: number };
export type RunState = "uploading" | "queued" | "running" | "done" | "failed";
export type RunAnswer = {
  state: RunState;
  summary?: Record<string, unknown>;
  error?: { code: string; message: string; fix?: string; reason?: string };
  /** Where the cloud's import is: its step, and how far into it. */
  progress?: { step: string; done: number; total: number };
};
export type RejoinMachine = { machineId: string; name: string; code?: string; joined: boolean };
export type Rejoin = { hubUrl?: string; machines: RejoinMachine[] };

const PASSPHRASE_HEADER = "fleetd-export-passphrase";
const CALL_MS = 30_000;
/** A piece is up to 16 MiB: on a slow link it takes a while. */
const PIECE_MS = 5 * 60_000;

const record = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

export class CloudTransfer {
  constructor(
    private readonly origin: string,
    private readonly key: string,
    private readonly fetch: Fetch,
  ) {}

  private async call(method: string, path: string, opts: { body?: Uint8Array; json?: unknown; headers?: Record<string, string>; ms?: number } = {}): Promise<unknown> {
    let response: Response;
    const type = opts.body ? "application/octet-stream" : opts.json !== undefined ? "application/json" : undefined;
    try {
      response = await this.fetch(`${this.origin}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.key}`, ...(type ? { "content-type": type } : {}), ...opts.headers },
        ...(opts.body ? { body: opts.body } : opts.json !== undefined ? { body: JSON.stringify(opts.json) } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(opts.ms ?? CALL_MS),
      });
    } catch (error) {
      throw new CloudUnreached((error as Error).message);
    }
    if (response.status === 204) return undefined;
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      json = undefined;
    }
    if (response.ok) return json;
    const body = record(json);
    const message = str(body.message);
    // A gateway's page, not the service's answer: the cloud is restarting or not reached.
    if (message === undefined && (response.status >= 500 || response.status === 429)) throw new CloudUnreached(`HTTP ${response.status}`);
    throw new CloudRefusal(response.status, str(body.code) ?? "", str(body.reason), message ?? `fleetd cloud answered HTTP ${response.status}.`, str(body.fix));
  }

  /** Whether the team takes a move now; undefined from a cloud too old to say (it says at begin instead). */
  async check(): Promise<Checked | undefined> {
    let b: Record<string, unknown>;
    try {
      b = record(await this.call("GET", "/transfer/v1/imports/check"));
    } catch (error) {
      if (error instanceof CloudRefusal && (error.status === 404 || error.status === 405)) return undefined;
      throw error;
    }
    if (typeof b.empty !== "boolean") return undefined;
    const strings = (v: unknown) => (Array.isArray(v) && v.every((m) => typeof m === "string") ? (v as string[]) : undefined);
    const migrations = strings(b.migrations);
    const historyTables = strings(b.historyTables);
    return {
      empty: b.empty,
      ...(str(b.why) ? { why: str(b.why)! } : {}),
      ...(typeof b.maxBytes === "number" ? { maxBytes: b.maxBytes } : {}),
      ...(migrations ? { migrations } : {}),
      ...(historyTables ? { historyTables } : {}),
    };
  }

  /** A new upload: the workspace's, or with `historyOf` its older history after that import. */
  async begin(historyOf?: string): Promise<Begun> {
    const b = record(await this.call("POST", "/transfer/v1/imports", historyOf === undefined ? {} : { json: { historyOf } }));
    const runId = str(b.runId);
    const pieceBytes = b.pieceBytes;
    if (runId === undefined || typeof pieceBytes !== "number" || pieceBytes < 1) throw new CloudUnreached("fleetd cloud answered the import's start in a way this workspace doesn't understand");
    const strings = (v: unknown) => (Array.isArray(v) && v.every((m) => typeof m === "string") ? (v as string[]) : undefined);
    const migrations = strings(b.migrations);
    const historyTables = strings(b.historyTables);
    return {
      runId,
      pieceBytes,
      ...(typeof b.maxBytes === "number" ? { maxBytes: b.maxBytes } : {}),
      ...(migrations ? { migrations } : {}),
      ...(b.direct === true ? { direct: true } : {}),
      ...(typeof b.piecesAhead === "number" && Number.isSafeInteger(b.piecesAhead) && b.piecesAhead > 1 ? { ahead: b.piecesAhead } : {}),
    };
  }

  async put(runId: string, n: number, bytes: Uint8Array): Promise<void> {
    await this.call("PUT", `/transfer/v1/imports/${runId}/${n}`, { body: bytes, ms: PIECE_MS });
  }

  /** The address the n-th piece is PUT to in the cloud's store, for exactly `bytes` bytes. */
  async pieceUrl(runId: string, n: number, bytes: number): Promise<string> {
    const url = str(record(await this.call("POST", `/transfer/v1/imports/${runId}/${n}/url`, { json: { bytes } })).url);
    let parsed: URL | undefined;
    try {
      parsed = url === undefined ? undefined : new URL(url);
    } catch {
      parsed = undefined;
    }
    if (parsed === undefined || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) throw new CloudUnreached("fleetd cloud answered a piece's address in a way this workspace doesn't understand");
    return parsed.href;
  }

  /** The piece's bytes, to the address `pieceUrl` gave: the store's own answer, so any miss is one to try again. */
  async store(url: string, bytes: Uint8Array): Promise<void> {
    let response: Response;
    try {
      response = await this.fetch(url, { method: "PUT", body: bytes, redirect: "error", signal: AbortSignal.timeout(PIECE_MS) });
    } catch (error) {
      throw new CloudUnreached((error as Error).message);
    }
    await response.body?.cancel().catch(() => {});
    if (!response.ok) throw new CloudUnreached(`the cloud's store answered HTTP ${response.status}`);
  }

  /** The piece is in the store whole: the cloud checks its size there, then counts it. */
  async pieceDone(runId: string, n: number, bytes: number): Promise<void> {
    await this.call("POST", `/transfer/v1/imports/${runId}/${n}/done`, { json: { bytes } });
  }

  /** Starts the import; a file without secrets (a move's history) goes without a passphrase. */
  async start(runId: string, passphrase?: string): Promise<void> {
    await this.call("POST", `/transfer/v1/imports/${runId}/start`, passphrase === undefined ? {} : { headers: { [PASSPHRASE_HEADER]: passphrase } });
  }

  /** Gives the upload up, saying why: the cloud keeps the reason on the run (an older cloud reads no body). */
  async drop(runId: string, why?: { reason: string; message: string }): Promise<void> {
    await this.call("DELETE", `/transfer/v1/imports/${runId}`, why ? { json: why } : {});
  }

  async run(runId: string): Promise<RunAnswer> {
    const b = record(await this.call("GET", `/transfer/v1/runs/${runId}`));
    const state = str(b.state) as RunState | undefined;
    if (state === undefined) throw new CloudUnreached("fleetd cloud answered the import's state in a way this workspace doesn't understand");
    const e = record(b.error);
    const error = str(e.message) === undefined ? undefined : { code: str(e.code) ?? "", message: str(e.message)!, ...(str(e.fix) ? { fix: str(e.fix)! } : {}), ...(str(e.reason) ? { reason: str(e.reason)! } : {}) };
    const p = record(b.progress);
    const progress = typeof p.step === "string" && typeof p.done === "number" && typeof p.total === "number" ? { step: p.step, done: p.done, total: p.total } : undefined;
    return { state, ...(b.summary !== undefined ? { summary: record(b.summary) } : {}), ...(error ? { error } : {}), ...(progress ? { progress } : {}) };
  }

  private rejoinOf(json: unknown): Rejoin {
    const b = record(json);
    const machines = (Array.isArray(b.machines) ? b.machines : []).flatMap((raw): RejoinMachine[] => {
      const m = record(raw);
      const machineId = str(m.machineId);
      if (machineId === undefined) return [];
      return [{ machineId, name: str(m.name) ?? machineId, joined: m.joined === true, ...(str(m.code) ? { code: str(m.code)! } : {}) }];
    });
    return { ...(str(b.hubUrl) ? { hubUrl: str(b.hubUrl)! } : {}), machines };
  }

  /** Fresh codes for every machine not joined yet; each voids that machine's open one. */
  async codes(runId: string): Promise<Rejoin> {
    return this.rejoinOf(await this.call("POST", `/transfer/v1/imports/${runId}/rejoin`));
  }

  async joined(runId: string): Promise<Rejoin> {
    return this.rejoinOf(await this.call("GET", `/transfer/v1/imports/${runId}/rejoin`));
  }
}
