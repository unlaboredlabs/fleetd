// How long a screen's sections take to show their data, and which of the workspace's calls each waited for. Every call
// the data layer makes goes out with a request id (`rid`), under which the hub and fleetd cloud time it and keep a slow
// one with what it waited on (the database, a computer, GitHub). A section (useSectionShown) is timed from when it
// opens until its data shows, and names the calls whose answers came in that time. Sections go to the workspace a batch
// at a time (timings_report), the fast ones only to be counted; Settings › Usage & billing lists the slowest. Names and
// times only: never an input, an answer or anything a person typed.
import type { SectionTiming, TimingCall } from "../../../shared/contracts";

/** The calls a section looks back on: the last this many the layer made. */
const MARKS = 100;
/** Sections held for one report at most: past it the oldest are dropped. */
const HELD = 50;
/** Sent at once when this many wait. */
const BATCH = 20;
/** How long the first waiting section waits for others to go with it. */
export const REPORT_AFTER_MS = 15_000;
/** A section's calls named at most (the contract's). */
const CALLS = 8;

/** 12 letters and digits: a call's request id. */
export const newRid = (): string => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");

type Mark = { tool: string; rid: string; start: number; end?: number };

/**
 * What one workspace's layer timed. `send` reports a batch and says whether to go on: false once the workspace has no
 * timings_report (an older hub), and nothing more is sent to it.
 */
export class SectionTimings {
  readonly #marks: Mark[] = [];
  #held: SectionTiming[] = [];
  #timer: ReturnType<typeof setTimeout> | undefined;
  #off = false;

  constructor(
    private readonly send: (sections: SectionTiming[]) => Promise<boolean>,
    readonly now: () => number = () => performance.now(),
    // Called bare: a browser refuses setTimeout called as another object's method.
    private readonly later: (fn: () => void, ms: number) => ReturnType<typeof setTimeout> = (fn, ms) => setTimeout(fn, ms),
  ) {}

  /** A call going out: its request id, and what to run when it is answered. */
  call(tool: string): { rid: string; answered: () => void } {
    const mark: Mark = { tool, rid: newRid(), start: this.now() };
    this.#marks.push(mark);
    if (this.#marks.length > MARKS) this.#marks.shift();
    return { rid: mark.rid, answered: () => void (mark.end = this.now()) };
  }

  /**
   * The section `name`, opened at `opened`, shows its data now: its time, and each call of `tools` answered since it
   * opened (the slowest first), to be reported with the next batch.
   */
  shown(name: string, opened: number, tools: readonly string[]): SectionTiming {
    const end = this.now();
    const calls: TimingCall[] = this.#marks
      .filter((m) => m.end !== undefined && m.end >= opened && m.end <= end && tools.includes(m.tool))
      .map((m) => ({ tool: m.tool, ms: Math.round((m.end as number) - m.start), rid: m.rid }))
      .sort((a, b) => b.ms - a.ms)
      .slice(0, CALLS);
    const section: SectionTiming = { name, ms: Math.round(end - opened), ...(calls.length > 0 ? { calls } : {}) };
    // The browser's own timeline has it too, for perf/run.ts and DevTools' Performance panel: the newest per section.
    try {
      performance.clearMeasures(`fleetd ${name}`);
      performance.measure(`fleetd ${name}`, { start: opened, end });
    } catch {
      // A clock the test moves is no page's timeline.
    }
    this.#hold(section);
    return section;
  }

  #hold(section: SectionTiming): void {
    if (this.#off) return;
    this.#held.push(section);
    if (this.#held.length > HELD) this.#held.shift();
    if (this.#held.length >= BATCH) this.flush();
    else this.#timer ??= this.later(() => this.flush(), REPORT_AFTER_MS);
  }

  /** Reports what waits now. A report that fails is dropped: a timing is never worth a retry. */
  flush(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const sections = this.#held;
    this.#held = [];
    if (sections.length === 0 || this.#off) return;
    void this.send(sections).then(
      (on) => {
        if (!on) {
          this.#off = true;
          this.#held = [];
        }
      },
      () => undefined,
    );
  }
}
