// The orders board and Status on the phone after an event: read again only when it changes them, for its bot alone, one
// read at a time, and not while the app is behind.
import { describe, expect, it } from "vitest";
import type { OrderCard } from "./desktop";
import { fakeHub } from "./hub/fake";
import { Session } from "./session";

const AT = "2026-12-24T10:00:00Z";
const [A, B, C, D, E] = ["ada", "bo", "cy", "dee", "eve"].map((projectId) => ({ machineId: "m1", projectId })) as [Ref, Ref, Ref, Ref, Ref];
type Ref = { machineId: string; projectId: string };

const order = (workstreamId: string, projectRef: Ref, title = workstreamId, more: Partial<OrderCard> = {}): OrderCard =>
  ({ workstreamId, projectRef, title, state: "open", phase: "working", at: AT, lanes: [], prs: [], requests: [], ...more }) as unknown as OrderCard;
const row = (projectRef: Ref, blockedReason?: string) => ({ projectRef, state: blockedReason === undefined ? "idle" : "blocked", ...(blockedReason === undefined ? {} : { blockedReason }) });
const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

const ORDERS = [order("W1", A), order("W2", B, "W2", { lanes: [{ laneId: "a", taskId: "T2", role: "write", status: "working", title: "Ann" }] as unknown as OrderCard["lanes"] })];

/** A phone whose first board and Status landed; `asked` is what went out since. */
const open = async () => {
  const hub = fakeHub();
  const session = new Session({ hub: "http://devbox:4790", key: "key_abc", transport: hub.transport });
  session.start();
  const connect = () => {
    hub.ready();
    hub.link.frame({ t: "snapshot", cursor: 1, attention: [], machines: [], projects: [A, B, C, D, E].map((r) => ({ ...r, title: r.projectId, workspaceRoot: `/home/devbox/${r.projectId}`, lastActivityAt: AT, threads: { running: 0, waiting: 0, failed: 0, idle: 0 } })), chats: [] });
  };
  connect();
  await flush();
  hub.answer("orders_board", { orders: ORDERS });
  hub.answer("status_get", { rows: [row(A), row(B, "Paused"), row(C)] });
  await flush();
  const calls = () => hub.sentOf("call").filter((c) => c.tool === "orders_board" || c.tool === "status_get");
  let seen = calls().length;
  const bot = (c: Record<string, unknown>) => `${c.tool === "orders_board" ? "board" : "status"} ${(c.input as { projectRef?: Ref }).projectRef?.projectId ?? "all"}`;
  let seq = 1;
  return {
    hub,
    session,
    connect,
    /** What went out since last asked. */
    asked: () => {
      const all = calls();
      const now = all.slice(seen).map(bot);
      seen = all.length;
      return now;
    },
    event: (type: string, data: Record<string, unknown> = {}, ref: Partial<Ref> = {}) => hub.link.frame({ t: "event", seq: ++seq, at: AT, type, summary: type, ...ref, data }),
    /** Answers the last read of this bot's part, or of every bot's. */
    answer: async (tool: string, output: unknown, ref?: Ref) => {
      const call = calls().filter((c) => c.tool === tool && (c.input as { projectRef?: Ref }).projectRef?.projectId === ref?.projectId).at(-1);
      hub.link.frame({ t: "result", id: call?.id, output });
      await flush();
    },
    refuse: async (tool: string) => {
      hub.fail(tool, "not_found", "There is no such bot.");
      await flush();
    },
    titles: () => session.state.orders.map((o) => o.title),
  };
};

describe("the phone's orders board and Status", () => {
  // All that set off a read of either before, each at once still.
  it.each<[string, Record<string, unknown>, Partial<Ref>, string[]]>([
    ["workstream.created", { workstreamId: "W9" }, C, ["board cy"]],
    ["workstream.state", { workstreamId: "W1" }, A, ["board ada"]],
    ["workstream.running", { workstreamId: "W1" }, A, ["board ada"]],
    ["workstream.done", { workstreamId: "W1" }, A, ["board ada"]],
    ["task.queued", { taskId: "T1", workstreamId: "W1" }, A, ["board ada"]],
    ["task.started", { taskId: "T1", workstreamId: "W1" }, A, ["board ada"]],
    ["task.running", { taskId: "T1", workstreamId: "W1" }, A, ["board ada"]],
    // The machine an agent ran on need not be its bot's.
    // And a blocked bot's agents say it may be blocked no more.
    ["task.completed", { taskId: "T2", workstreamId: "W2" }, { machineId: "elsewhere" }, ["board bo", "status all"]],
    ["task.started", { taskId: "T2", workstreamId: "W2" }, B, ["board bo", "status all"]],
    ["task.failed", { taskId: "T1", workstreamId: "W1" }, A, ["board ada"]],
    ["task.cancelled", { taskId: "T1", workstreamId: "W1" }, A, ["board ada"]],
    ["task.started", { taskId: "T8", workstreamId: "W8" }, {}, ["board all", "status all"]],
    ["machine.offline", {}, { machineId: "m1" }, ["status all"]],
    ["machine.online", {}, { machineId: "m1" }, ["status all"]],
    ["usage.breaker", {}, A, ["status all"]],
    ["usage.resumed", {}, A, ["status all"]],
    ["lead.started", {}, A, ["status all"]],
    ["checklist.changed", {}, A, []],
    ["chat.reads", {}, {}, []],
  ])("%s %j", async (type, data, ref, reads) => {
    const p = await open();
    p.event(type, data, ref);
    expect(p.asked()).toEqual(reads);
    p.session.stop();
  });

  it("puts one bot's orders among the others'", async () => {
    const p = await open();
    p.event("task.started", { taskId: "T1", workstreamId: "W1" }, A);
    await p.answer("orders_board", { orders: [order("W1", A, "renamed"), order("W3", A)] }, A);
    expect(p.titles()).toEqual(["renamed", "W3", "W2"]);
    expect(p.session.state.running).toEqual({ "m1/bo": 1 });
    p.session.stop();
  });

  it("shows another bot blocked by the account it shares with the one the event names", async () => {
    const p = await open();
    p.event("lead.started", {}, A);
    await p.answer("status_get", { rows: [row(A, "Paused"), row(B), row(C, "Paused")] });
    expect(p.session.state.blocked).toEqual({ "m1/ada": "Paused", "m1/cy": "Paused" });
    p.session.stop();
  });

  it("clears a bot's block once an agent of its starts, though its lead stays idle", async () => {
    const p = await open();
    p.event("machine.online", {}, { machineId: "m1" });
    await p.answer("status_get", { rows: [{ ...row(A, "This workspace has no plan or credits"), blockedFix: "billing" }, row(B)] });
    expect(p.session.state.blocks?.["m1/ada"]?.fix).toBe("billing");
    p.event("task.started", { taskId: "T1", workstreamId: "W1" }, A);
    await p.answer("status_get", { rows: [row(A), row(B)] });
    expect(p.session.state.blocks).toEqual({});
    p.session.stop();
  });

  it("asks once more for all that changed while a read was on its way, never twice at once", async () => {
    const p = await open();
    for (let i = 0; i < 20; i++) p.event("task.running", { taskId: "T1", workstreamId: "W1" }, A);
    p.event("task.running", { taskId: "T2", workstreamId: "W2" }, B);
    expect(p.asked()).toEqual(["board ada", "status all"]);
    await p.answer("orders_board", { orders: [order("W1", A)] }, A);
    expect(p.asked()).toEqual(["board ada", "board bo"]);
    await p.answer("orders_board", { orders: [order("W1", A)] }, A);
    await p.answer("orders_board", { orders: [order("W2", B)] }, B);
    expect(p.asked()).toEqual([]);
    p.session.stop();
  });

  it("reads them all when more than three bots changed, or a bot's own read is refused", async () => {
    const p = await open();
    for (const ref of [A, B, C, D, E]) p.event("workstream.created", { workstreamId: `W-${ref.projectId}` }, ref);
    expect(p.asked()).toEqual(["board ada", "status all"]);
    await p.answer("orders_board", { orders: [] }, A);
    expect(p.asked()).toEqual(["board all"]);
    await p.answer("orders_board", { orders: ORDERS });
    p.event("workstream.done", { workstreamId: "W1" }, A);
    expect(p.asked()).toEqual(["board ada"]);
    await p.refuse("orders_board");
    expect(p.asked()).toEqual(["board all"]);
    await p.answer("orders_board", { orders: [order("W2", B)] });
    expect(p.titles()).toEqual(["W2"]);
    expect(p.asked()).toEqual([]);
    p.session.stop();
  });

  it("asks nothing while the app is behind, and once for what changed as it comes back", async () => {
    const p = await open();
    p.session.sleep();
    for (let i = 0; i < 10; i++) p.event("task.running", { taskId: "T1", workstreamId: "W1" }, A);
    p.event("machine.offline", {}, { machineId: "m1" });
    await flush();
    expect(p.asked()).toEqual([]);
    p.session.wake();
    expect(p.asked()).toEqual(["board ada", "status all"]);
    p.session.stop();
    const still = await open();
    still.session.sleep();
    still.session.wake();
    expect(still.asked()).toEqual([]);
    still.session.stop();
  });

  it("reads them all again on the next connection when the link dropped a read, or a change with it", async () => {
    const p = await open();
    p.event("task.running", { taskId: "T1", workstreamId: "W1" }, A);
    p.hub.link.close(1006);
    await flush();
    expect(p.titles()).toEqual(["W1", "W2"]);
    p.session.refresh();
    p.connect();
    await flush();
    expect(p.hub.sentOf("call").filter((c) => c.tool === "orders_board" || c.tool === "status_get").map((c) => c.input)).toEqual([{}, {}]);
    await p.answer("orders_board", { orders: [order("W2", B)] });
    expect(p.titles()).toEqual(["W2"]);
    p.session.stop();
  });
});
