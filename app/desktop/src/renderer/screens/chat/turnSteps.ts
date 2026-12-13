import type { LiveLane, ProjectRef, ThreadRef, WorkStep } from "../../../shared/contracts";
import type { StepLabel } from "../../../shared/steps";
import { leadLaneId } from "../../../shared/turnWords";
import type { DataLayer } from "../../src/data/queries";
import { loadStepWords } from "../../src/stepWords";

const READ = { timeoutMs: 8_000 };
const RECENT = 6;
type TimedStep = StepLabel & { readonly at?: number };
export type StepView = { steps?: readonly TimedStep[]; error?: string };

async function recentSteps(all: WorkStep[], since: number): Promise<readonly TimedStep[]> {
  if (!all.length) return [];
  const { mergeSteps, stepLabel } = await loadStepWords();
  const labelled = all.flatMap((step) => {
    const at = Date.parse(step.at);
    if (step.kind !== "action" || !Number.isFinite(at) || at < since) return [];
    const label = stepLabel(step);
    return label === undefined || label.prose === true ? [] : [{ ...label, at }];
  });
  labelled.sort((left, right) => Number(left.running === true) - Number(right.running === true) || left.at - right.at);
  return mergeSteps(labelled).slice(-RECENT);
}

function moved(before: LiveLane | undefined, after: LiveLane | undefined): boolean {
  if (before === after) return false;
  if (before?.activity?.since !== after?.activity?.since || before?.activity?.activity.kind !== after?.activity?.activity.kind) return true;
  const spark = after?.spark;
  return spark !== undefined && spark.endAt !== before?.spark?.endAt && (spark.samples.at(-1) ?? 0) > 0;
}

export function watchTurnSteps(layer: DataLayer, projectRef: ProjectRef, since: number, show: (view: StepView) => void) {
  const lane = leadLaneId(projectRef);
  let thread: ThreadRef | undefined;
  let view: StepView = {};
  let stopped = false;
  let reading = false;
  let again = false;
  let overlapping = false;

  async function read() {
    overlapping = false;
    if (thread === undefined) {
      const list = await layer.call("agents_list", { projectRef }, READ);
      if (!list.ok) throw new Error(list.error.message);
      thread = list.output.agents.find((row) => row.laneId === lane)?.threadRef;
      if (thread === undefined || stopped) return [];
    }
    const work = await layer.call("agent_work", { machineId: thread.machineId, threadId: thread.threadId, limit: 40 }, READ);
    if (!work.ok) throw new Error(work.error.message);
    overlapping = work.output.steps.filter((step) => step.kind === "action" && step.action.status === "running").length > 1;
    return recentSteps(work.output.steps, since);
  }

  async function refresh() {
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    try {
      view = { steps: await read() };
    } catch (error) {
      thread = undefined;
      view = { ...view, error: error instanceof Error ? error.message.trim() : "" };
    }
    reading = false;
    if (stopped) return;
    show(view);
    if (again) {
      again = false;
      void refresh();
    }
  }

  const off = layer.store.subscribe((next, prev) => {
    if (!next.fresh || next.hub.phase !== "live" || next.generation !== prev.generation) return;
    const threadId = thread?.threadId;
    const changed = threadId !== undefined && next.events !== prev.events && next.events.some(
      (event) => event.seq > (prev.cursor ?? 0) && event.threadId === threadId && event.type.startsWith("thread."),
    );
    if (changed || moved(prev.live.lanes[lane], next.live.lanes[lane])) void refresh();
  });
  void refresh();
  return {
    recheckOverlap() {
      if (overlapping && !reading && !stopped && view.error === undefined) void refresh();
    },
    stop() {
      stopped = true;
      off();
    },
  };
}
