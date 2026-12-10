// When a run is stalled, and how a stall is told (index.ts watches the threads).
import type { OpenTool } from "../executor/thread_view.ts";

/** No frame for this long outside a tool is a stall. Inside a tool: the tool's own timeout plus this again. */
export const STALL_MS = 10 * 60_000;
/** How long an orphaned waiting lead (a tool prompt with no open approval card) sits quiet before the watchdog re-drives approvals once. */
export const ORPHAN_PROMPT_RETRY_MS = 60_000;

/** The threshold for a run in its current state. */
export function thresholdMs(stallMs: number, tool: OpenTool | undefined): number {
  if (!tool) return stallMs;
  return Math.max(tool.statedTimeoutMs ?? 0, tool.unstated ? stallMs : 0) + stallMs;
}

export function minutes(ms: number): string {
  return ms % 60_000 === 0 ? `${ms / 60_000} min` : `${Math.round(ms / 1000)} s`;
}

/** Why a run quiet for `idle` ms stalled, as its `thread.failed` says it. */
export const stallWhy = (idle: number, inTool: boolean) =>
  `no progress for ${minutes(idle)} ${inTool ? "inside a tool" : "outside a tool"}, so fleetd interrupted it`;

/** Why a run quiet for `idle` ms while its computer started (no step of its start said anything) was stopped. */
export const startWhy = (idle: number) => `no progress for ${minutes(idle)} while its computer started, so fleetd stopped it`;

/** Why a lead quiet for `idle` ms on an orphaned tool prompt (no open approval card for a person) was stopped. */
export const waitingWhy = (idle: number) => `no progress for ${minutes(idle)} while waiting on a tool prompt, so fleetd interrupted it`;
