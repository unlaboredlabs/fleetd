// The connections an instance keeps for people's own requests (src/db.ts `upFront`), each one its own client, so that
// this side picks which one a request gets.
//
// They stay open. Bun prepares a statement on each connection the first time it runs there, and sends one it hasn't
// prepared yet alone, waiting for its answer, turning a single call on a fresh connection into dozens of round trips.
// Bun's own pool closes these after a quiet minute and hands them out in turn, so after each pause the first call of
// every tool on each connection would pay for that again.
//
// So a request takes the first free one, always in the same order: calls one after another stay on the connection that
// knows their statements. A connection the network or the pooler dropped while idle would fail
// the next request. Here an idle one is asked `select 1` every PING_MS, which keeps it from being
// dropped as idle and finds one that was, and one that hasn't answered for STALE_MS is replaced before anyone gets it.
//
// A host that starts has fresh connections, and each tool's first call on each of them would pay that cost. So once a read tool was called, it is run again, its answer dropped, on each idle one that
// hasn't had it (`warm`), one at a time: only a host's first call of a tool prepares its statements while someone waits.
import type { ReservedSQL, SQL } from "bun";

/** How often an idle connection is asked whether it is there. */
export const PING_MS = 20_000;
/** A connection that last answered longer ago than this is replaced, not used. */
export const STALE_MS = 60_000;
/** How long an idle connection may take to answer before it is replaced. */
const PING_TIMEOUT_MS = 3_000;

/** One connection: its client while it is open or opening, whether someone has it, when it last answered, and the tools it was warmed for. */
type Line = { client: SQL | undefined; busy: boolean; answeredAt: number; knows: Set<string> };

export class KeptConnections {
  private readonly lines: Line[];
  private readonly waiting: ((line: Line) => void)[] = [];
  private readonly timer: ReturnType<typeof setInterval>;
  /** What is still to run where it hasn't, by name, and whether that is being done. */
  private readonly unknown = new Map<string, (tx: ReservedSQL) => Promise<unknown>>();
  private warming = false;
  private closed = false;

  /** `open` makes a client of one connection, which calls `closed` when that connection ends. */
  constructor(
    private readonly open: (closed: () => void) => SQL,
    max: number,
    private readonly times: { pingMs: number; staleMs: number } = { pingMs: PING_MS, staleMs: STALE_MS },
  ) {
    this.lines = Array.from({ length: max }, () => ({ client: undefined, busy: false, answeredAt: 0, knows: new Set() }));
    this.timer = setInterval(() => this.ping(), times.pingMs);
    this.timer.unref();
  }

  /** A connection until `release`: the first free one, an open one before one to be opened; with none free, in turn. */
  async reserve(): Promise<{ tx: ReservedSQL; release: () => void }> {
    return this.on(await this.take());
  }

  /** Runs `run`, once for each `name`, on every idle connection it hasn't run on, in the background; a busy one has it after the next call. */
  warm(name: string, run: (tx: ReservedSQL) => Promise<unknown>): void {
    if (this.lines.every((line) => line.client && line.knows.has(name))) return;
    this.unknown.set(name, run);
    if (this.warming) return;
    this.warming = true;
    void this.warmed().finally(() => {
      this.warming = false;
    });
  }

  private async warmed(): Promise<void> {
    for (const [name, run] of this.unknown) {
      for (const line of this.lines) {
        if (this.closed) return;
        if (line.busy || (line.client && line.knows.has(name))) continue;
        line.busy = true;
        try {
          const { tx, release } = await this.on(line);
          line.knows.add(name);
          await run(tx).finally(release);
        } catch (error) {
          console.warn(`db: a connection wasn't warmed for ${name}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      this.unknown.delete(name);
    }
  }

  /** `line`, taken, as its caller holds it. */
  private async on(line: Line): Promise<{ tx: ReservedSQL; release: () => void }> {
    try {
      if (line.client && performance.now() - line.answeredAt > this.times.staleMs) this.drop(line, line.client);
      const client = (line.client ??= this.opened(line));
      const tx = await client.reserve();
      return {
        tx,
        release: () => {
          tx.release();
          line.answeredAt = performance.now();
          this.give(line);
        },
      };
    } catch (error) {
      if (line.client) this.drop(line, line.client);
      this.give(line);
      throw error;
    }
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    this.closed = true;
    await Promise.all(this.lines.map((line) => line.client?.close()));
  }

  private take(): Line | Promise<Line> {
    const free = this.lines.find((line) => !line.busy && line.client) ?? this.lines.find((line) => !line.busy);
    if (!free) return new Promise((resolve) => this.waiting.push(resolve));
    free.busy = true;
    return free;
  }

  private give(line: Line): void {
    const next = this.waiting.shift();
    if (next) next(line);
    else line.busy = false;
  }

  private opened(line: Line): SQL {
    const client: SQL = this.open(() => {
      if (line.client === client) line.client = undefined;
    });
    line.answeredAt = performance.now();
    line.knows = new Set();
    return client;
  }

  private drop(line: Line, client: SQL): void {
    if (line.client === client) line.client = undefined;
    void client.close({ timeout: 0 }).catch(() => {});
  }

  /** Asks each idle open connection for an answer; it is taken meanwhile, so no request gets one that may be gone. */
  private ping(): void {
    for (const line of this.lines) {
      const client = line.client;
      if (!client || line.busy) continue;
      line.busy = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("no answer")), PING_TIMEOUT_MS);
      });
      void Promise.race([client`select 1`, late])
        .then(
          () => {
            line.answeredAt = performance.now();
          },
          () => this.drop(line, client),
        )
        .finally(() => {
          clearTimeout(timer);
          this.give(line);
        });
    }
  }
}
