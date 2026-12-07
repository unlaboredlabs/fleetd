import { afterEach, describe, expect, it, vi } from "vitest";
import type { Call, UpdatePart, UpdateRun } from "../../../shared/contracts";
import type { HubError } from "../../../shared/hub";
import type { AppUpdate, UpdatesState } from "../../../shared/updates";
import { currentFlow, currentRun, loadRun, resetFlow, startUpdate, type FlowDeps } from "./flow";

const NEXT = "0.0.0-edge.202610261056+1b563d7";

const runOf = (hub: UpdatePart["state"], finished: boolean): UpdateRun => ({
  id: "U1",
  channel: "edge",
  to: NEXT,
  startedAt: "2026-10-26T10:00:00.000Z",
  ...(finished ? { finishedAt: "2026-10-26T10:03:00.000Z" } : {}),
  parts: [{ part: "hub", name: "the workspace", from: "0.0.0", state: hub }],
});

type Answer = { ok: true; run?: UpdateRun; ready?: string } | { ok: false; error: HubError };

/** A hub that answers hub_update, then each hub_update_status in turn; and this app's updater. */
const deps = (start: Answer, statuses: Answer[], app: AppUpdate | AppUpdate[]) => {
  const calls: string[] = [];
  const inputs: unknown[] = [];
  const answer = (a: Answer) =>
    a.ok ? { ok: true as const, output: { ...(a.run === undefined ? {} : { run: a.run }), ...(a.ready === undefined ? {} : { ready: a.ready }) } } : a;
  const call = ((tool: string, input: unknown) => {
    calls.push(tool);
    inputs.push(input);
    const next = tool === "hub_update" ? start : (statuses.shift() ?? statuses[0] ?? start);
    return Promise.resolve(answer(next));
  }) as unknown as Call;
  // `app`, or each in turn per sleep: this app's own check moving on while the run goes.
  const apps: AppUpdate[] = Array.isArray(app) ? [...app] : [app];
  const state = (): UpdatesState => ({ current: "0.0.0-edge.202610251000+aaaaaaa", app: apps[0] ?? { kind: "idle" }, release: null });
  const d = {
    call,
    retry: vi.fn(),
    sleep: vi.fn((_ms: number) => {
      if (apps.length > 1) apps.shift();
      return Promise.resolve();
    }),
    app: { state, check: vi.fn(), install: vi.fn() },
  } satisfies FlowDeps;
  return { d, calls, inputs };
};

const offline: Answer = { ok: false, error: { code: "offline", message: "Not connected to the workspace." } };

describe("the Update button's run", () => {
  afterEach(resetFlow);

  it("updates the hub, follows it through its restart, then installs this app", async () => {
    const { d, calls } = deps(
      { ok: true, run: runOf("downloading", false) },
      [{ ok: true, run: runOf("restarting", false) }, offline, offline, { ok: true, run: runOf("done", true) }],
      { kind: "available", version: NEXT, percent: 40, restart: false },
    );
    await startUpdate(d);
    expect(calls).toEqual(["hub_update", "hub_update_status", "hub_update_status", "hub_update_status", "hub_update_status"]);
    expect(d.retry).toHaveBeenCalledTimes(2);
    expect(d.app.install).toHaveBeenCalledOnce();
    expect(currentFlow()).toEqual({ phase: "app" });
    // Read every half second: a part that settled shows within one, and the hub back from its restart is dialled again.
    expect(d.sleep.mock.calls.map(([ms]) => ms)).toEqual([500, 500, 500, 500]);
  });

  it("keeps a failed machine's words on screen: no restart of this app after a part failed", async () => {
    const run = runOf("done", true);
    const mixed = { ...run, parts: [...run.parts, { part: "node", machineId: "mac", name: "mac", from: "0.0.0", state: "rolled_back", stage: "health" }] };
    const { d } = deps({ ok: true, run: mixed }, [], { kind: "ready", version: NEXT });
    await startUpdate(d);
    expect(d.app.install).not.toHaveBeenCalled();
    expect(currentFlow()).toEqual({ phase: "finished" });
  });

  it("doesn't miss this app's update when the run ends before this app's check does", async () => {
    const { d } = deps({ ok: true, run: runOf("current", true) }, [], [
      { kind: "checking" },
      { kind: "checking" },
      { kind: "available", version: NEXT, percent: null, restart: false },
    ]);
    await startUpdate(d);
    expect(d.app.install).toHaveBeenCalledOnce();
    expect(currentFlow()).toEqual({ phase: "app" });
  });

  it("presses again after a failure: the same whole update, kept to its own hub", async () => {
    const failed = deps({ ok: true, run: runOf("failed", true) }, [], { kind: "current" });
    await startUpdate({ ...failed.d, hub: "h2" });
    expect(currentFlow("h2")).toEqual({ phase: "finished" });
    const again = deps({ ok: true, run: runOf("done", true) }, [], { kind: "current" });
    await startUpdate({ ...again.d, hub: "h2" });
    expect(again.inputs).toEqual([{}]);
    expect(currentRun("h2")?.parts[0]?.state).toBe("done");
    // Another hub's row reads its own: nothing ran there.
    expect(currentFlow()).toEqual({ phase: "idle" });
    expect(currentRun()).toBeNull();
  });

  it("never restarts this app at the end of a run this window didn't start, however long it ran", async () => {
    const { d } = deps(
      { ok: true },
      [{ ok: true, run: runOf("restarting", false) }, { ok: true, run: runOf("done", false) }, { ok: true, run: runOf("done", true) }],
      { kind: "ready", version: NEXT },
    );
    await loadRun(d);
    expect(d.app.install).not.toHaveBeenCalled();
    expect(currentFlow()).toEqual({ phase: "finished" });

    // Update pressed here afterwards still ends with the restart.
    resetFlow();
    const pressed = deps({ ok: true, run: runOf("current", true) }, [], { kind: "ready", version: NEXT });
    await startUpdate(pressed.d);
    expect(pressed.d.app.install).toHaveBeenCalledOnce();
  });
});
