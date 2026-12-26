// How many of a costly thing run at once on an instance: a fetch and unpack of a skill's source, a team's fetches of
// addresses it typed. Each is held per instance (`perInstance`), never in a module's variable.

/**
 * At most `n` at once; up to `queue` more wait their turn, in order, and past them `run` throws what `refuse` makes
 * without running anything.
 */
export class Turns {
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly n: number,
    private readonly queue = Number.POSITIVE_INFINITY,
  ) {}

  /** How many run now and how many wait. */
  get load(): { running: number; waiting: number } {
    return { running: this.running, waiting: this.waiting.length };
  }

  async run<T>(work: () => Promise<T>, refuse?: () => Error, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
    if (this.running >= this.n) {
      if (this.waiting.length >= this.queue) throw refuse ? refuse() : new Error("too many at once");
      // The one that ends hands its turn over: `running` stays counted for this one.
      await new Promise<void>((resolve, reject) => {
        const go = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          const i = this.waiting.indexOf(go);
          if (i !== -1) this.waiting.splice(i, 1);
          reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        };
        this.waiting.push(go);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    } else this.running++;
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }
}

/** A `Turns` of `n` per key (a team), made at its first ask and forgotten once it has nothing running or waiting. */
export class TurnsBy {
  private readonly by = new Map<string, Turns>();

  constructor(private readonly n: number) {}

  async run<T>(key: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    let turns = this.by.get(key);
    if (!turns) this.by.set(key, (turns = new Turns(this.n)));
    try {
      return await turns.run(work, undefined, signal);
    } finally {
      const { running, waiting } = turns.load;
      if (running === 0 && waiting === 0 && this.by.get(key) === turns) this.by.delete(key);
    }
  }
}
