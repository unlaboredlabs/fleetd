// The orders board and status after an event: read again for the bots it concerns, no later than the whole read each
// event used to set off, not in a hidden window, and never the same read twice at once.
import { QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HubFrame } from "../../../shared/hub";
import { AT, card, lane, live, project, snapshot } from "./fixtures.test-util";
import { createDataLayer, type HubApi } from "./queries";

const A = project;
const B = { machineId: "buildbox", projectId: "acme" } as const;
const C = { machineId: "devbox", projectId: "docs" } as const;
const D = { machineId: "devbox", projectId: "site" } as const;
type Ref = { readonly machineId: string; readonly projectId: string };
const pr = { changeId: "C7", repo: "o/r", number: 7, url: "https://github.com/o/r/pull/7", state: "reviewing", reviewsDone: 0, reviewsNeeded: 1 } as const;

const row = (projectRef: Ref, state = "working") => ({ projectRef, state });
const boardOf = (...orders: ReturnType<typeof card>[]) => ({ at: AT, orders, trains: [] });
/** A's order W1, and B's W2, whose card shows A's agent's PR too. */
const ORDERS = [card("W1", { lanes: [lane("T1", "working")] }), card("W2", { projectRef: B, lanes: [lane("T2", "working")], prs: [pr] })];

interface Asked {
  readonly tool: string;
  readonly bot: string;
  readonly ok: (output: unknown) => void;
  readonly fail: (code: string) => void;
}

let visibility = "visible";
let onVisible: () => void = () => undefined;
beforeEach(() => {
  vi.useFakeTimers();
  visibility = "visible";
  vi.stubGlobal("document", {
    get visibilityState() {
      return visibility;
    },
    addEventListener: (_: string, fn: () => void) => (onVisible = fn),
    removeEventListener: () => undefined,
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const show = (to: "visible" | "hidden") => {
  visibility = to;
  onVisible();
};
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** A window whose board and status landed; `asked` then holds what goes out after. */
const open = async (rows = [row(A), row(B), row(C), row(D)], orders = ORDERS) => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const asked: Asked[] = [];
  const hub: HubApi = {
    call: (tool, input) =>
      new Promise((resolve) => {
        const ref = (input as { projectRef?: Ref }).projectRef;
        asked.push({ tool, bot: ref === undefined ? "all" : ref.projectId, ok: (output) => resolve({ ok: true, output }), fail: (code) => resolve({ ok: false, error: { code, message: code } }) });
      }),
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    chat: () => Promise.resolve(),
    focus: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  const stop = layer.start();
  listener(live());
  const first = snapshot(1);
  if (first.t !== "snapshot") throw new Error("expected a snapshot");
  const summary = first.snapshot.projects[0];
  if (summary === undefined) throw new Error("expected a project");
  listener({ ...first, snapshot: { ...first.snapshot, projects: [A, B, C, D].map((ref) => ({ ...summary, ...ref })) } });
  const stops = (["orders_board", "status_get"] as const).map((tool) => new QueryObserver(layer.queryClient, layer.toolQuery(tool, {})).subscribe(() => undefined));
  await pass(0);
  asked.find((c) => c.tool === "orders_board")?.ok(boardOf(...orders));
  asked.find((c) => c.tool === "status_get")?.ok({ rows });
  await pass(0);
  asked.length = 0;
  let seq = 1;
  const event = (type: string, data: Record<string, unknown> = {}, ref: Partial<Ref> = {}) =>
    listener({ t: "event", event: { seq: ++seq, at: AT, type, summary: type, ...ref, data } });
  const to = (tool: string) => asked.filter((c) => c.tool === tool);
  const status = () => layer.queryClient.getQueryData<{ rows: { projectRef: Ref; state: string }[] }>(["call", "status_get", {}])?.rows.map((r) => `${r.projectRef.projectId} ${r.state}`);
  return { layer, asked, event, to, status, bots: (tool: string) => to(tool).map((c) => c.bot).sort(), close: () => [...stops, stop].forEach((fn) => fn()) };
};

const T1 = { taskId: "T1", workstreamId: "W1" };
const CHANGE = { changeId: "C7", workstreamId: "W1", repo: "o/r", prNumber: 7 };

describe("what each event reads again, within the 100 ms every event's whole read took to go out", () => {
  // Every kind of event that changes what a card shows: its lanes, their waits, its PRs, asks, state and title.
  it.each<[string, Record<string, unknown>, Partial<Ref>, string[]]>([
    ["workstream.created", { workstreamId: "W9" }, C, ["docs"]],
    ["workstream.state", { workstreamId: "W1", state: "stopped" }, A, ["storefront"]],
    ["workstream.running", { workstreamId: "W1" }, A, ["storefront"]],
    ["workstream.done", { workstreamId: "W1" }, A, ["storefront"]],
    ["task.queued", T1, A, ["storefront"]],
    ["task.started", T1, A, ["storefront"]],
    ["task.running", T1, A, ["storefront"]],
    ["task.completed", T1, A, ["storefront"]],
    ["task.failed", T1, A, ["storefront"]],
    ["task.cancelled", T1, A, ["storefront"]],
    ["task.kept", T1, A, ["storefront"]],
    ["request.opened", { requestId: "Q1", workstreamId: "W2" }, B, ["acme"]],
    ["request.updated", { requestId: "Q1", workstreamId: "W2" }, B, ["acme"]],
    ["plan.changed", { workstreamId: "W1" }, A, ["storefront"]],
    ["plan.verified", { workstreamId: "W1" }, A, ["storefront"]],
    // The machine is the one the agent runs on, which need not be its bot's.
    ["steer.queued", T1, { machineId: "elsewhere" }, ["storefront"]],
    ["steer.delivered", T1, { machineId: "elsewhere" }, ["storefront"]],
    ["steer.failed", { taskId: "T8", workstreamId: "W8" }, { machineId: "elsewhere" }, ["all"]],
    ["lead.started", {}, D, ["site"]],
    ["lead.woken", { workstreamIds: ["W1", "W2"] }, A, ["acme", "storefront"]],
    // A change's own bot, and one whose card shows that PR.
    ["change.state", CHANGE, A, ["acme", "storefront"]],
    ["change.queued", CHANGE, A, ["acme", "storefront"]],
    ["change.ci_failed", CHANGE, A, ["acme", "storefront"]],
    ["pr.merged", CHANGE, A, ["acme", "storefront"]],
    ["review.verdict", CHANGE, A, ["acme", "storefront"]],
    ["change.refused", { prUrl: pr.url }, {}, ["all"]],
    ["task.started", { taskId: "T5" }, { projectId: "gone", machineId: "devbox" }, ["all"]],
  ])("the board on %s %j", async (type, data, ref, bots) => {
    const w = await open();
    w.event(type, data, ref);
    await pass(100);
    expect(w.bots("orders_board")).toEqual(bots);
    w.close();
  });

  // Status shows which bots are blocked, why, and what fixes it.
  it.each<[string, Record<string, unknown>, Partial<Ref>, string[]]>([
    ["machine.offline", {}, { machineId: "devbox" }, ["all"]],
    ["machine.online", {}, { machineId: "devbox" }, ["all"]],
    ["machine.degraded", {}, { machineId: "devbox" }, ["all"]],
    ["machine.guard", {}, { machineId: "devbox" }, ["all"]],
    ["machine.claude_login", {}, { machineId: "devbox" }, ["all"]],
    ["usage.breaker", {}, {}, ["all"]],
    ["usage.resumed", {}, {}, ["all"]],
    ["ci.main", { repo: "o/r" }, {}, ["all"]],
    ["ai_connections.changed", {}, {}, ["all"]],
    ["ai_picks.changed", {}, {}, ["all"]],
    ["lead.started", {}, D, ["site"]],
    ["lead.woken", { workstreamIds: ["W1"] }, A, ["storefront"]],
    ["request.opened", { workstreamId: "W1" }, A, ["storefront"]],
    ["request.updated", { workstreamId: "W1" }, A, ["storefront"]],
    ["task.queued", { ...T1, queuedReason: "no computer free" }, A, ["storefront"]],
  ])("status on %s %j", async (type, data, ref, bots) => {
    const w = await open();
    w.event(type, data, ref);
    await pass(100);
    expect(w.bots("status_get")).toEqual(bots);
    w.close();
  });

  it("reads a blocked bot's status on any event of its orders, and another's with the next minute's", async () => {
    const w = await open([row(A, "blocked"), row(B), row(C), row(D)]);
    w.event("task.started", T1, A);
    w.event("task.started", { taskId: "T2", workstreamId: "W2" }, B);
    await pass(100);
    expect(w.bots("status_get")).toEqual(["storefront"]);
    w.to("status_get")[0]?.ok({ row: row(A) });
    await pass(60_000);
    expect(w.bots("status_get")).toEqual(["all", "storefront"]);
    w.close();
  });

  it("shows within a minute of the workspace learning it a bot blocked by the account it shares with another, even with no event since the last read", async () => {
    const w = await open([row(A, "idle"), row(B, "idle")]);
    w.event("lead.woken", {}, A);
    w.event("thread.usage_limited", {}, A);
    await pass(60_000);
    // The machine's heartbeat, which tells the workspace of the block, comes just after this read.
    for (const c of w.to("status_get")) c.ok(c.bot === "all" ? { rows: [row(A, "idle"), row(B, "idle")] } : { row: row(A, "idle") });
    await pass(0);
    const before = w.to("status_get").length;
    await pass(60_000);
    expect(w.to("status_get").slice(before).map((c) => c.bot)).toEqual(["all"]);
    w.to("status_get").at(-1)?.ok({ rows: [row(A, "blocked"), row(B, "blocked")] });
    await pass(0);
    expect(w.status()).toEqual(["storefront blocked", "acme blocked"]);
    w.close();
  });

  it("reads nothing but the minute's status for what changes neither: a session's turn, a stale checkout, a merge outside the train", async () => {
    const w = await open();
    for (const type of ["thread.started", "thread.completed", "source.stale", "pr.merged_outside", "checklist.changed", "browser.session"]) w.event(type, {}, A);
    await pass(59_000);
    expect(w.asked.filter((c) => c.tool === "orders_board" || c.tool === "status_get")).toEqual([]);
    await pass(1_000);
    expect(w.bots("orders_board")).toEqual([]);
    expect(w.bots("status_get")).toEqual(["all"]);
    w.close();
  });
});

describe("putting a bot's part into the whole", () => {
  it("replaces that bot's cards and row alone", async () => {
    const w = await open();
    w.event("request.opened", { workstreamId: "W1" }, A);
    await pass(100);
    w.to("orders_board")[0]?.ok(boardOf(card("W1", { needsYou: 1 }), card("W3")));
    w.to("status_get")[0]?.ok({ row: row(A, "blocked") });
    await pass(0);
    const { orders } = w.layer.store.getState();
    expect(Object.keys(orders ?? {}).sort()).toEqual(["W1", "W2", "W3"]);
    expect(orders?.["W1"]?.needsYou).toBe(1);
    expect(w.status()).toEqual(["storefront blocked", "acme working", "docs working", "site working"]);
    w.close();
  });

  it("reads the whole fleet when more bots changed than are worth a read each, or one alone can't be read", async () => {
    const w = await open();
    for (const ref of [A, B, C, D]) w.event("lead.started", {}, ref);
    await pass(100);
    expect(w.bots("orders_board")).toEqual(["all"]);
    w.to("orders_board")[0]?.ok(boardOf(...ORDERS));
    await pass(1_000);
    w.event("lead.started", {}, A);
    await pass(100);
    expect(w.bots("orders_board")).toEqual(["all", "storefront"]);
    w.to("orders_board")[1]?.fail("invalid");
    await pass(0);
    expect(w.bots("orders_board")).toEqual(["all", "all", "storefront"]);
    w.close();
  });

  it("never lets a bot's older read replace what a whole one that went out later says", async () => {
    const w = await open();
    w.event("lead.started", {}, A);
    await pass(100);
    w.event("machine.offline", {}, { machineId: "devbox" });
    await pass(1_000);
    expect(w.bots("status_get")).toEqual(["all", "storefront"]);
    w.to("status_get")[1]?.ok({ rows: [row(A, "blocked")] });
    await pass(0);
    w.to("status_get")[0]?.ok({ row: row(A) });
    await pass(0);
    expect(w.status()).toEqual(["storefront blocked"]);
    w.close();
  });

  it("keeps what an event changed over a whole read that went out before it, then reads that bot", async () => {
    const w = await open();
    void w.layer.queryClient.invalidateQueries({ queryKey: ["call", "orders_board", {}], exact: true });
    await pass(0);
    w.event("workstream.state", { workstreamId: "W1", state: "stopped" }, A);
    await pass(100);
    expect(w.bots("orders_board")).toEqual(["all"]);
    w.to("orders_board")[0]?.ok(boardOf(card("W1"), card("W2", { projectRef: B, title: "New" })));
    await pass(0);
    expect(w.layer.store.getState().orders?.["W1"]?.state).toBe("stopped");
    expect(w.layer.store.getState().orders?.["W2"]?.title).toBe("New");
    expect(w.bots("orders_board")).toEqual(["all", "storefront"]);
    w.close();
  });
});

it("never has the same read out twice: what changes meanwhile is read once more, after", async () => {
  const w = await open();
  for (let i = 0; i < 40; i++) {
    w.event("task.started", T1, A);
    await pass(100);
    expect(w.to("orders_board")).toHaveLength(1);
  }
  await pass(1_000);
  w.to("orders_board")[0]?.ok(boardOf(card("W1", { title: "Old" })));
  await pass(1_000);
  expect(w.bots("orders_board")).toEqual(["storefront", "storefront"]);
  expect(w.layer.store.getState().orders?.["W1"]?.title).toBe("Order W1");
  w.to("orders_board")[1]?.ok(boardOf(card("W1", { title: "New" })));
  await pass(5_000);
  expect(w.to("orders_board")).toHaveLength(2);
  expect(w.layer.store.getState().orders?.["W1"]?.title).toBe("New");
  w.close();
});

describe("a hidden window", () => {
  it("reads neither, and once, what changed, when it is shown", async () => {
    const w = await open();
    show("hidden");
    for (let i = 0; i < 30; i++) {
      w.event("task.queued", T1, A);
      await pass(1_000);
    }
    expect(w.bots("orders_board")).toEqual([]);
    expect(w.bots("status_get")).toEqual([]);
    show("visible");
    await pass(0);
    expect(w.bots("orders_board")).toEqual(["storefront"]);
    expect(w.bots("status_get")).toEqual(["storefront"]);
    w.close();
  });

  it("reads all of status when it is shown, once, after a machine went", async () => {
    const w = await open();
    show("hidden");
    w.event("machine.offline", {}, { machineId: "devbox" });
    w.event("lead.started", {}, A);
    await pass(90_000);
    expect(w.bots("status_get")).toEqual([]);
    show("visible");
    await pass(0);
    expect(w.bots("status_get")).toEqual(["all"]);
    w.close();
  });
});

it("reads a bot's board each minute while its agent waits on its PR's checks, whatever other bots do, not while it waits only on merges", async () => {
  const waiting = (statusReason: string) => card("W1", { lanes: [{ ...lane("T1", "idle"), statusReason }] });
  const w = await open(undefined, [waiting("waiting on wait_ci for https://github.com/o/r/pull/8 (3 of 9 checks done)"), card("W2", { projectRef: B })]);
  const others = async () => {
    for (let i = 0; i < 6; i++) {
      w.event("task.started", { taskId: "T2", workstreamId: "W2" }, B);
      await pass(200);
      w.asked.findLast((c) => c.bot === "acme")?.ok(boardOf(card("W2", { projectRef: B })));
      await pass(9_800);
    }
  };
  await others();
  expect(w.to("orders_board").filter((c) => c.bot === "storefront")).toHaveLength(1);
  w.to("orders_board").find((c) => c.bot === "storefront")?.ok(boardOf(waiting("waiting on wait_ci for https://github.com/o/r/pull/7 (until it merges)")));
  await others();
  expect(w.to("orders_board").filter((c) => c.bot === "storefront")).toHaveLength(1);
  w.close();
});
