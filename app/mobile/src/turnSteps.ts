// The lead's steps this turn, under its working line (screens/WakeRow.tsx TurnSteps): read from the lead's thread
// (agents_list's lead row, then agent_work), one read at a time. A read asked for while one is out (the lead's step
// moved on, the link came back) waits for it and goes once after it, for all of them: a step every second never
// starves the list of an answer, and an older answer never lands over a newer one. A read that fails says so, with
// the workspace's own words and a Try again, rather than "Reading its steps…" for good; one that fails after an
// earlier one came keeps the steps it had, marked as not current (`stale`, with why and a Try again).
import { mergeSteps, stepLabel, type HubError, type ProjectRef, type StepLabel, type WorkStep } from "./desktop";
import type { Hub } from "./screens/manage/api";

/** The most steps the line opens: the turn's last few. */
export const RECENT_STEPS = 6;

export type TimedStep = StepLabel & { readonly at: number };

export type TurnStepsView =
  | { readonly t: "reading" }
  | { readonly t: "read"; readonly steps: readonly TimedStep[]; readonly stale?: string }
  | { readonly t: "failed"; readonly why: string };

/**
 * The turn's actions since `since` in plain words, oldest first, the one running now (which the hub stamps with its
 * start) last, merged as a list reads them, the last few.
 */
export const turnStepsOf = (steps: readonly WorkStep[], since: number | undefined): TimedStep[] => {
  const labelled = steps.flatMap((step) => {
    const at = Date.parse(step.at);
    if (step.kind !== "action" || (since !== undefined && at < since)) return [];
    const label = stepLabel(step);
    return label === undefined || label.prose === true ? [] : [{ ...label, at }];
  });
  const ordered = labelled
    .map((step, i) => ({ step, i }))
    .sort((a, b) => Number(a.step.running === true) - Number(b.step.running === true) || a.step.at - b.step.at || a.i - b.i)
    .map(({ step }) => step);
  return mergeSteps(ordered).slice(-RECENT_STEPS) as TimedStep[];
};

/** One read: the lead's row, then its thread's last steps. A lead with no thread yet has no steps yet. */
export const readTurnSteps = async (hub: Hub, ref: ProjectRef, since: number | undefined): Promise<{ readonly ok: true; readonly steps: TimedStep[] } | { readonly ok: false; readonly error: HubError }> => {
  const agents = await hub.call("agents_list", { projectRef: { machineId: ref.machineId, projectId: ref.projectId } });
  if (!agents.ok) return agents;
  const thread = agents.output.agents.find((a) => a.role === "lead")?.threadRef;
  if (thread === undefined) return { ok: true, steps: [] };
  const work = await hub.call("agent_work", { machineId: thread.machineId, threadId: thread.threadId, limit: 40 });
  if (!work.ok) return work;
  return { ok: true, steps: turnStepsOf(work.output.steps, since) };
};

/** What a failed read says, in a line: the workspace's own words. */
export const stepsFailedWords = (error: HubError): string => {
  const said = error.message.trim();
  return said === "" ? "Couldn’t read its steps." : `Couldn’t read its steps: ${said}`;
};

/**
 * Reads one at a time for a view that wants its steps again and again: `want()` asks for a read with what `args()`
 * says then; asked while one is out, it goes once that one is back, folded with every other ask meanwhile. `show`
 * gets each view as it changes; nothing after `stop()`.
 */
export class TurnStepsReader {
  #view: TurnStepsView = { t: "reading" };
  #out = false;
  #again = false;
  #stopped = false;
  readonly #read: () => ReturnType<typeof readTurnSteps>;
  readonly #show: (view: TurnStepsView) => void;

  constructor(read: () => ReturnType<typeof readTurnSteps>, show: (view: TurnStepsView) => void) {
    this.#read = read;
    this.#show = show;
  }

  get view(): TurnStepsView {
    return this.#view;
  }

  want(): void {
    if (this.#stopped) return;
    if (this.#out) {
      this.#again = true;
      return;
    }
    void this.#go();
  }

  /** Try again after a failure: "Reading its steps…" while it reads. */
  retry(): void {
    if (this.#stopped) return;
    if (this.#view.t === "failed") this.#set({ t: "reading" });
    this.want();
  }

  stop(): void {
    this.#stopped = true;
  }

  #set(view: TurnStepsView): void {
    this.#view = view;
    if (!this.#stopped) this.#show(view);
  }

  async #go(): Promise<void> {
    this.#out = true;
    this.#again = false;
    let r: Awaited<ReturnType<typeof readTurnSteps>>;
    try {
      r = await this.#read();
    } catch (e) {
      r = { ok: false, error: { code: "internal", message: e instanceof Error ? e.message : String(e) } };
    }
    this.#out = false;
    if (this.#stopped) return;
    if (r.ok) this.#set({ t: "read", steps: r.steps });
    // A read that failed after one came keeps the steps it had, said to be no longer current, until one reads again.
    else if (this.#view.t === "read") this.#set({ t: "read", steps: this.#view.steps, stale: stepsFailedWords(r.error) });
    else this.#set({ t: "failed", why: stepsFailedWords(r.error) });
    if (this.#again) void this.#go();
  }
}
