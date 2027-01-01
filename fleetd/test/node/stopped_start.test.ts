// A start that is stopped before its agent's program took the message it was for: by fleetd (the stall watchdog, a
// restart of the node), the message goes in with the session's next one, once and in order; by a person, it is stopped
// for good. Either way the run is the session's latest, never read as the completed turn before it.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { processPlace } from "../../src/node/place/process.ts";
import { HostLink, PROTOCOL, type HostHandlers, type SessionCommand } from "../../src/node/runner/host_link.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sessionConfig, until } from "./session-kit.ts";

const ID = "devbox-agent";
let home: ReturnType<typeof tempHome>;
let service: SessionService;
let restore: () => void;
/** What the session's programs were sent, in order. */
let heard: { run: string; text: string }[];
/** Each start of its program waits for it. */
let gate: Promise<void> | undefined;
let starts: number;
/** What its program does with a message: takes it and completes, or nothing. */
let takes: boolean;
let host: HostHandlers;
let seq: number;
/** What its program does when it is told to stop its turn. */
let onInterrupt: () => unknown;
/** Whether a node that starts finds its program still there. */
let survives: boolean;
const { ok } = hubCalls(() => service);
const config = () => sessionConfig(home.dir, { retryScheduleMs: [60_000] });
const row = () => service.store.session(ID)!;
const run = (id: string) => service.store.runs(ID).find((r) => r.id === id);
const emit = (event: unknown) => host.data(undefined, new TextEncoder().encode(`${JSON.stringify({ seq: ++seq, event })}\n`));
const send = (runId: string, text: string) => ok("send", { sessionId: ID, runId, text, steer: { id: `S-${runId}` } });
const ended = (run_id: string, outcome: unknown = "Interrupted") => emit({ RunEnded: { run_id, outcome, usage: null } });
/** The stages its sender heard of the message of `runId`. */
const told = async (runId: string) => (await service.store.steerEventsAfter(0)).flatMap(({ event: e }) => (e.type === "steer" && e.runId === runId ? [e.heldForRecovery ? "held" : e.stage] : []));
/** The node goes and another comes. */
async function restart() {
  await service.shutdown();
  gate = undefined;
  service = await SessionService.start(config());
  service.attach(() => {});
}
const interrupt = (runId?: string) => ok("interrupt", { sessionId: ID, ...(runId ? { runId, reason: "watchdog" } : { reason: "stopped by the person" }) });
const completed = (id: string) => until(`${id} to complete`, () => run(id)?.status === "completed");

beforeEach(async () => {
  home = tempHome();
  const repo = join(home.dir, "repo");
  gitRepo(repo);
  [heard, gate, starts, takes, seq, survives] = [[], undefined, 0, true, 0, false];
  onInterrupt = () => ended(heard.at(-1)!.run);
  const link = () =>
    HostLink.open({
      registration: { protocol: PROTOCOL, hostPid: 0, pid: 99999999, marker: ID, leadGroup: true },
      dial: async (handlers) => {
        host = handlers;
        return {
          write(data) {
            const { command } = JSON.parse(new TextDecoder().decode(data)) as { command?: SessionCommand };
            if (typeof command === "object" && "Send" in command) {
              const { run_id, text } = command.Send;
              heard.push({ run: run_id, text });
              if (takes) void (async () => {
                await emit({ RunStarted: { run_id } });
                await emit({ RunEnded: { run_id, outcome: { Completed: { text: "Done." } }, usage: null } });
              })();
            } else if (command === "Interrupt") void onInterrupt();
            else if (typeof command === "object" && "Shutdown" in command) handlers.close();
            return data.length;
          },
          end: handlers.close,
        };
      },
    });
  const start = spyOn(processPlace, "start").mockImplementation(async () => {
    starts++;
    await gate;
    return link();
  });
  const adopt = spyOn(processPlace, "adopt").mockImplementation(async () => (survives ? link() : undefined));
  restore = () => (start.mockRestore(), adopt.mockRestore());
  service = await SessionService.start(config());
  service.attach(() => {});
  await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
  // Its first turn is done and its program gone: its next message needs a start.
  await ok("launch", { sessionId: ID, projectId: "p1", role: "worker", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "the brief", runId: "r1" });
  await completed("r1");
  await ok("stop", { sessionId: ID });
  heard.length = 0;
});
afterEach(async () => {
  await service.shutdown();
  restore();
  home.done();
});

/** Two messages come while its program starts, which waits until the answer is called. */
async function starting(): Promise<() => Promise<void>> {
  const held = Promise.withResolvers<void>();
  gate = held.promise;
  const before = starts;
  const first = send("r2", "run the five checks").catch(() => {});
  await until("its program to be starting", () => starts > before);
  const second = send("r3", "and then the sixth").catch(() => {});
  await until("the second message to wait", () => run("r3")?.status === "queued");
  return async () => {
    gate = undefined;
    held.resolve();
    await Promise.all([first, second]);
  };
}

test("the watchdog stops a start: it is the latest turn, and both messages go in with the next, once and in order", async () => {
  const go = await starting();
  await interrupt("r2");
  expect(row().summary.latestRun).toMatchObject({ id: "r2", status: "interrupted" });
  await go();
  await send("r4", "your run was cut off");
  await completed("r4");
  expect(heard.map((h) => h.run)).toEqual(["r4"]);
  expect(heard[0]!.text).toMatch(/run the five checks[^]*and then the sixth[^]*your run was cut off/);
  await send("r5", "anything else?");
  await completed("r5");
  expect(heard[1]!.text).toBe("anything else?");
});

test("a person stops a start: it is the latest turn, and its message never goes in", async () => {
  const go = await starting();
  await interrupt();
  expect(row().summary.latestRun).toMatchObject({ id: "r2", status: "interrupted" });
  await go();
  await send("r4", "only count them");
  await completed("r4");
  expect(heard).toEqual([{ run: "r4", text: "only count them" }]);
});

test("the watchdog stops a message its program was handed and never said it took: it goes again, marked so", async () => {
  takes = false;
  await send("r2", "run the five checks");
  await until("the message to be handed over", () => heard.length === 1);
  await interrupt("r2");
  await until("the stop", () => run("r2")?.status === "interrupted");
  expect(row().summary.latestRun).toMatchObject({ id: "r2", status: "interrupted" });
  takes = true;
  await send("r3", "your run was cut off");
  await completed("r3");
  expect(heard.at(-1)!.text).toMatch(/isn't known whether you got it[^]*run the five checks[^]*your run was cut off/);
});

test("the node restarts during a start: both messages go in with the next, once and in order", async () => {
  await starting();
  // The start the node was at dies with it.
  await restart();
  expect(run("r2")).toMatchObject({ status: "interrupted", end: "node_restarted" });
  expect(row().summary.latestRun).toMatchObject({ id: "r2", status: "interrupted" });
  await send("r4", "your run was cut off");
  await completed("r4");
  expect(heard.map((h) => h.run)).toEqual(["r4"]);
  expect(heard[0]!.text).toMatch(/run the five checks[^]*and then the sixth[^]*your run was cut off/);
});

/** Its program is handed r2 and says nothing. */
async function handed() {
  takes = false;
  await send("r2", "run the five checks");
  await until("the message to be handed over", () => heard.length === 1);
}
/** The next message, which its program takes: all it was sent with. */
async function next(runId: string) {
  takes = true;
  await send(runId, "go on");
  await completed(runId);
  return heard.at(-1)!.text;
}
const MAYBE = /isn't known whether you got it[^]*run the five checks[^]*go on/;

for (const there of [true, false]) {
  const after = there ? "that finds its program still there" : "that finds its program gone";
  test(`the watchdog stops a start and the node restarts before the answer, one ${after}: the message goes again, marked so`, async () => {
    await handed();
    onInterrupt = () => {};
    void interrupt("r2").catch(() => {});
    await until("the stop to be written", () => row().local.stopping);
    survives = there;
    await restart();
    if (there) await ended("r2");
    await until("the stop", () => run("r2")?.status === "interrupted");
    expect(row().summary.latestRun).toMatchObject({ id: "r2", endedBy: "watchdog" });
    expect(await next("r3")).toMatch(MAYBE);
    expect(await told("r2")).toEqual(["held", "delivered", "unacknowledged"]);
  });

  test(`a person stops a start and the node restarts before the answer, one ${after}: the message never goes in`, async () => {
    await handed();
    onInterrupt = () => {};
    void interrupt().catch(() => {});
    await until("the stop to be written", () => row().local.stopping);
    survives = there;
    await restart();
    if (there) await ended("r2");
    await until("the stop", () => run("r2")?.status === "interrupted");
    expect(row().summary.latestRun).toMatchObject({ id: "r2", endedBy: "stopped by the person" });
    expect(await next("r3")).toBe("go on");
  });
}

test("its program dies before it said it took the message: it goes again, marked so, before the one behind it", async () => {
  await handed();
  await send("r3", "and then the sixth");
  host.close();
  await until("the end", () => run("r2")?.status === "failed");
  expect(await next("r4")).toMatch(/isn't known whether you got it[^]*run the five checks[^]*and then the sixth[^]*go on/);
});

test("the watchdog stops the message that waited behind a turn, once that turn is done: it is the latest turn", async () => {
  await handed();
  await emit({ RunStarted: { run_id: "r2" } });
  await send("r3", "and then the sixth");
  await ended("r2", { Completed: { text: "Done." } });
  await completed("r2");
  expect(run("r3")?.status).toBe("queued");
  await interrupt("r3");
  await until("the stop", () => run("r3")?.status === "interrupted");
  expect(row().summary.latestRun).toMatchObject({ id: "r3", endedBy: "watchdog" });
  expect(await next("r4")).toBe("and then the sixth\n\ngo on");
});

test("the watchdog stops a turn, and its program gives back what waited: the sender hears of it once it is worked on, never that it was withdrawn", async () => {
  await handed();
  await emit({ RunStarted: { run_id: "r2" } });
  await send("r3", "and then the sixth");
  onInterrupt = async () => {
    await emit({ Withdrawn: { run_id: "r3", cancelled: true, by_stop: true } });
    await ended("r3");
    await ended("r2");
  };
  await interrupt("r2");
  await until("the stop", () => run("r2")?.status === "interrupted" && run("r3")?.status === "interrupted");
  // What waited behind it ended with it: the turn is the one that was stopped.
  expect(row().summary.latestRun).toMatchObject({ id: "r2" });
  expect(await told("r3")).toEqual(["held"]);
  expect(await next("r4")).toBe("and then the sixth\n\ngo on");
  expect(await told("r3")).toEqual(["held", "delivered", "unacknowledged"]);
});

test("a person stops a start that waits to be tried again: it is the latest turn, and its message never goes in", async () => {
  await handed();
  await ended("r2", { Failed: { class: "network", message: "connection refused", retries: 0 } });
  await until("the wait for the next try", () => row().local.retryWaits?.length);
  await interrupt();
  expect(row().summary.latestRun).toMatchObject({ id: "r2", status: "interrupted" });
  expect(await next("r3")).toBe("go on");
});

test("a message its sender took back isn't the latest turn", async () => {
  await handed();
  await emit({ RunStarted: { run_id: "r2" } });
  await send("r3", "and then the sixth");
  const back = ok("withdraw", { sessionId: ID, runId: "r3" });
  await emit({ Withdrawn: { run_id: "r3", cancelled: true } });
  await ended("r3");
  await back;
  await ended("r2", { Completed: { text: "Done." } });
  await completed("r2");
  expect(row().summary.latestRun).toMatchObject({ id: "r2", status: "completed" });
  expect(await told("r3")).toEqual(["withdrawn"]);
  expect(await next("r4")).toBe("go on");
});

test("an agent that ends before it got a kept message: the sender is told once, and it goes in no later", async () => {
  await handed();
  await interrupt("r2");
  await until("the stop", () => run("r2")?.status === "interrupted");
  await ok("stop", { sessionId: ID });
  expect(await told("r2")).toEqual(["held", "failed"]);
  expect(await next("r3")).toBe("go on");
  expect(await told("r2")).toEqual(["held", "failed"]);
});
