// A start that is stopped before its agent's program took the message it was for: by fleetd (the stall watchdog, a
// restart of the node), the message goes in with the session's next one, once and in order; by a person, it is stopped
// for good. Either way the run is the session's latest, never read as the completed turn before it.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processPlace } from "../../src/node/place/process.ts";
import * as antigravity from "../../src/node/runner/antigravity.ts";
import * as installation from "../../src/node/runner/codex_install.ts";
import { HostLink, PROTOCOL, type HostHandlers, type SessionCommand } from "../../src/node/runner/host_link.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { settle } from "../../src/node/sessions/state.ts";
import type { RunInfo } from "../../src/node/sessions/types.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sessionConfig, until } from "./session-kit.ts";

let ID: string;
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
/** Whether its program goes as soon as it is there. */
let goes: boolean;
/** Whether its program is still there some time after it was told to go. */
let busy: boolean;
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
  ID = "devbox-agent";
  [heard, gate, starts, takes, seq, survives, goes, busy] = [[], undefined, 0, true, 0, false, false, false];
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
                await emit({ Seen: { run_ids: [run_id] } });
                await emit({ RunEnded: { run_id, outcome: { Completed: { text: "Done." } }, usage: null } });
              })();
            } else if (command === "Interrupt") void onInterrupt();
            else if (typeof command === "object" && "Shutdown" in command && !busy) handlers.close();
            return data.length;
          },
          end: handlers.close,
        };
      },
    });
  const start = spyOn(processPlace, "start").mockImplementation(async () => {
    starts++;
    await gate;
    const there = await link();
    if (goes) host.close();
    return there;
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
  expect(await next("r4")).toMatch(/isn't known whether you got it[^]*and then the sixth\n\ngo on/);
});

test("the watchdog stops a turn, and its program gives back what waited: the sender hears of it once it is worked on, never that it was withdrawn", async () => {
  await handed();
  await emit({ RunStarted: { run_id: "r2" } });
  await emit({ Seen: { run_ids: ["r2"] } });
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
  // It was in the program's hands: what the program says of it as it is stopped proves nothing.
  expect(await next("r4")).toMatch(/^fleetd: [^\n]*isn't known whether you got it[^\n]*\n\nand then the sixth\n\ngo on$/);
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

const network = { Failed: { class: "network", message: "connection reset", retries: 0 } };

test("the watchdog stops a turn that began and showed nothing: its message goes again, marked so", async () => {
  await handed();
  await emit({ RunStarted: { run_id: "r2" } });
  // A compaction ahead of the prompt says nothing of it.
  await emit({ Item: { id: "c1", runId: "r2", status: "completed", title: "Compacted", updatedAt: new Date().toISOString(), kind: { type: "compaction", trigger: "auto" } } });
  await interrupt("r2");
  await until("the stop", () => run("r2")?.status === "interrupted");
  // Its sender was told that the turn began: it waits again, and that is told too.
  expect(await next("r3")).toMatch(MAYBE);
  expect(await told("r2")).toEqual(["delivered", "held", "delivered", "unacknowledged"]);
});

for (const [what, event] of [
  ["asked its model with it", { Seen: { run_ids: ["r2"] } }],
  ["wrote", { AssistantText: { message_id: "m1", text: "On it." } }],
  ["ran a command", { Item: { id: "i1", runId: "r2", status: "running", title: "ls", updatedAt: new Date().toISOString(), kind: { type: "command", command: "ls" } } }],
] as const)
  test(`the watchdog stops a turn whose program ${what}: it has the message, which never goes again`, async () => {
    await handed();
    await emit({ RunStarted: { run_id: "r2" } });
    await emit(event);
    await interrupt("r2");
    await until("the stop", () => run("r2")?.status === "interrupted");
    expect(await next("r3")).toBe("go on");
  });

test("a program that was given a message while it worked dies after that turn: it goes again, marked so", async () => {
  await handed();
  await emit({ RunStarted: { run_id: "r2" } });
  await send("r3", "new instructions");
  await ended("r2", { Completed: { text: "Done." } });
  await completed("r2");
  host.close();
  await until("its end", () => run("r3")?.status === "failed");
  expect(await next("r4")).toMatch(/isn't known whether you got it[^]*new instructions\n\ngo on/);
});

test("two starts are stopped, then the agent: the message's sender is told, and it goes in no later", async () => {
  await handed();
  await interrupt("r2");
  await send("r3", "and then the sixth");
  await until("the next start", () => heard.length === 2);
  await interrupt("r3");
  await until("its stop", () => run("r3")?.status === "interrupted");
  await ok("stop", { sessionId: ID });
  expect(await told("r2")).toEqual(["held", "held", "failed"]);
  expect(await told("r3")).toEqual(["held", "failed"]);
  expect(await next("r4")).toBe("go on");
});

test("a person stops a start as its program dies: the message never goes in", async () => {
  await handed();
  onInterrupt = () => ended("r2", { Failed: { class: "process_exited", message: "exit", retries: 0 } });
  await interrupt();
  expect(await next("r3")).toBe("go on");
});

test("a message is taken back and the node restarts before its run ended: it never goes in", async () => {
  await handed();
  await send("r3", "and then the sixth");
  const back = ok("withdraw", { sessionId: ID, runId: "r3" });
  await emit({ Withdrawn: { run_id: "r3", cancelled: true } });
  expect(await back).toMatchObject({ cancelled: true });
  await restart();
  expect(row().summary.latestRun).toMatchObject({ id: "r2", end: "node_restarted" });
  expect(await next("r4")).toMatch(MAYBE);
  expect(heard.at(-1)!.text).not.toContain("and then the sixth");
  expect(await told("r3")).toEqual(["withdrawn"]);
});

test("a message kept for the next start is taken back: it never goes in, and the one beside it does", async () => {
  const go = await starting();
  await interrupt("r2");
  await go();
  expect(await ok("withdraw", { sessionId: ID, runId: "r2" })).toMatchObject({ cancelled: true });
  expect(await told("r2")).toEqual(["held", "withdrawn"]);
  expect(await next("r4")).toBe("and then the sixth\n\ngo on");
});

test("a person stops the start that would bring a kept message along: neither goes in, and its sender is told", async () => {
  await handed();
  host.close();
  await until("the end", () => run("r2")?.status === "failed");
  const held = Promise.withResolvers<void>();
  gate = held.promise;
  const before = starts;
  const again = send("r3", "your run was cut off").catch(() => {});
  await until("its program to be starting", () => starts > before);
  await interrupt();
  gate = undefined;
  held.resolve();
  await again;
  expect(await told("r2")).toEqual(["held", "failed"]);
  expect(await next("r4")).toBe("go on");
});

for (const by of ["watchdog", "person"])
  test(`a turn begins as the stop of the ${by} is under way: it is stopped as that, and so is what waits behind it`, async () => {
    await handed();
    await send("r3", "and then the sixth");
    onInterrupt = async () => {
      await emit({ RunStarted: { run_id: "r2" } });
      await until("the turn", () => run("r2")?.startedAt);
      expect(row().local.stopping).toMatchObject({ r2: { kind: "requested" } });
      await emit({ Withdrawn: { run_id: "r3", cancelled: true, by_stop: true } });
      await ended("r3");
      await ended("r2");
    };
    await interrupt(by === "watchdog" ? "r2" : undefined);
    await until("the stop", () => run("r2")?.status === "interrupted" && run("r3")?.status === "interrupted");
    expect(await told("r3")).toEqual([by === "watchdog" ? "held" : "withdrawn"]);
    const text = await next("r4");
    if (by === "person") expect(text).toBe("go on");
    else expect(text).toMatch(/isn't known whether you got it[^]*run the five checks\n\n[^]*isn't known whether you got it[^]*and then the sixth\n\ngo on/);
  });

test("a start fails for a fault of the network, past the last retry: its message goes again, marked so", async () => {
  await service.shutdown();
  service = await SessionService.start(sessionConfig(home.dir, { retryScheduleMs: [] }));
  service.attach(() => {});
  await handed();
  await ended("r2", network);
  await until("the end", () => run("r2")?.status === "failed");
  expect(await told("r2")).toEqual(["held"]);
  expect(await next("r3")).toMatch(MAYBE);
});

test("what a person stopped is the latest turn, also when it came while the turn before it was being cut for it", () => {
  const at = (s: number) => `2027-01-01T00:00:0${s}.000Z`;
  const first: RunInfo = { id: "r1", ordinal: 1, status: "interrupted", queuedAt: at(1), startedAt: at(1), endedAt: at(3), end: "superseded", supersededBy: "r2" };
  const second: RunInfo = { id: "r2", ordinal: 2, status: "interrupted", queuedAt: at(2), endedAt: at(4), end: "requested", endedBy: "stopped by the person" };
  const latest = (...runs: RunInfo[]) => {
    const summary = structuredClone(row().summary);
    settle(summary, runs, at(5));
    return summary.latestRun?.id;
  };
  expect(latest(first, second)).toBe("r2");
  expect(latest({ ...first, status: "failed", end: "failed" }, second)).toBe("r2");
  // Ended with the turn it waited behind, by the same stop; or still behind one under way.
  expect(latest({ ...first, end: "requested", endedBy: "stopped by the person" }, second)).toBe("r1");
  expect(latest({ ...first, status: "running", end: undefined, endedAt: undefined }, second)).toBe("r1");
  // Queued in the same millisecond as the stop before it ended.
  expect(latest({ ...first, end: "requested", endedBy: "stopped by the person" }, { ...second, queuedAt: at(3) })).toBe("r2");
});

const plain = (runId: string, text: string) => ok("send", { sessionId: ID, runId, text });
const stoppedBy = (...runs: string[]) => until("the stop", () => runs.every((id) => run(id)?.status === "interrupted"));

test("two starts are stopped, the second with a message nobody waits for, then the agent: neither goes in later", async () => {
  await handed();
  await interrupt("r2");
  await stoppedBy("r2");
  await plain("r3", "your run was cut off");
  await until("the next start", () => heard.length === 2);
  await interrupt("r3");
  await stoppedBy("r3");
  await ok("stop", { sessionId: ID });
  expect(await told("r2")).toEqual(["held", "held", "failed"]);
  expect(await next("r4")).toBe("go on");
});

test("an agent is stopped for good while it waits with a message nobody waits for: it goes in no later", async () => {
  takes = false;
  await plain("r2", "run the five checks");
  await until("the message to be handed over", () => heard.length === 1);
  await interrupt("r2");
  await stoppedBy("r2");
  await ok("stop", { sessionId: ID });
  expect(await next("r3")).toBe("go on");
});

test("an agent whose first start was stopped, and then itself, still has its brief when it is continued", async () => {
  ID = "devbox-second";
  takes = false;
  await ok("launch", { sessionId: ID, projectId: "p1", role: "worker", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "the second brief", runId: "b1" });
  await until("the brief to be handed over", () => heard.length === 1);
  await interrupt("b1");
  await stoppedBy("b1");
  await ok("stop", { sessionId: ID });
  expect(await next("b2")).toMatch(/isn't known whether you got it[^]*the second brief[^]*go on$/);
});

test("a stopped start begins just as it is stopped: what waited behind it keeps that cause, and is held", async () => {
  await handed();
  await send("r3", "and then the sixth");
  onInterrupt = async () => {
    await emit({ RunStarted: { run_id: "r2" } });
    await emit({ Withdrawn: { run_id: "r3", cancelled: true, by_stop: true } });
    await ended("r3");
    await ended("r2");
  };
  await interrupt("r2");
  await stoppedBy("r2", "r3");
  expect(await told("r3")).toEqual(["held"]);
  expect(await next("r4")).toMatch(/run the five checks[^]*and then the sixth\n\ngo on$/);
});

test("a start begins just as a person stops it, and the node restarts before its end: nothing of it goes in later", async () => {
  await handed();
  await send("r3", "and then the sixth");
  onInterrupt = () => emit({ RunStarted: { run_id: "r2" } });
  void interrupt().catch(() => {});
  await until("the late start", () => run("r2")?.startedAt !== undefined);
  await restart();
  expect(run("r2")).toMatchObject({ status: "interrupted", endedBy: "stopped by the person" });
  expect(await next("r4")).toBe("go on");
});

test("the message that waited starts as the turn before it is stopped, and the stop ends it too: it is held", async () => {
  await handed();
  await emit({ RunStarted: { run_id: "r2" } });
  await emit({ Seen: { run_ids: ["r2"] } });
  await send("r3", "and then the sixth");
  onInterrupt = async () => {
    await ended("r2");
    await emit({ RunStarted: { run_id: "r3" } });
    await ended("r3");
  };
  await interrupt("r2");
  await stoppedBy("r2", "r3");
  expect(run("r3")).toMatchObject({ endedBy: "watchdog" });
  const text = await next("r4");
  expect(text).toMatch(/isn't known whether you got it[^]*and then the sixth\n\ngo on$/);
  expect(text).not.toContain("run the five checks");
});

test("a message sent after a person's stop outlives the program that stop ends", async () => {
  await handed();
  onInterrupt = async () => {
    await send("r3", "and then the sixth");
    host.close();
  };
  await interrupt();
  await until("its end", () => run("r3")?.status === "failed");
  expect(run("r2")).toMatchObject({ status: "interrupted", endedBy: "stopped by the person" });
  expect(await next("r4")).toMatch(/and then the sixth\n\ngo on$/);
  expect(heard.at(-1)!.text).not.toContain("run the five checks");
});

test("a command of the turn before ends during a silent start: that start's message still goes again, marked so", async () => {
  await handed();
  await emit({ RunStarted: { run_id: "r2" } });
  await emit({ Item: { id: "prior", runId: "r1", status: "completed", title: "sleep", updatedAt: new Date().toISOString(), kind: { type: "command", command: "sleep 60", background: true } } });
  await interrupt("r2");
  await stoppedBy("r2");
  expect(await next("r3")).toMatch(MAYBE);
});

/** An agent whose first start brings `prompt`, which its program is handed and says nothing to. */
async function firstStart(prompt: string, steer?: { id: string; text?: string }, more: Record<string, unknown> = {}) {
  ID = "devbox-second";
  takes = false;
  await ok("launch", { sessionId: ID, projectId: "p1", role: "worker", runtimeMode: "full-access", workspace: { type: "root" }, prompt, runId: "b1", ...(steer ? { steer } : {}), ...more });
  await until("the brief to be handed over", () => heard.length === 1);
}

test("the program is gone as it is to get what was held: the brief and a message go in with the next start", async () => {
  await firstStart("the second brief");
  await interrupt("b1");
  await stoppedBy("b1");
  await send("r2", "run the five checks");
  await until("the next start", () => heard.length === 2);
  await interrupt("r2");
  await stoppedBy("r2");
  host.close();
  await until("the program to be gone", () => row().local.pid === undefined);
  goes = true;
  await plain("r3", "your run was cut off").catch(() => {});
  goes = false;
  await until("its end", () => run("r3")?.status === "failed");
  expect(heard.length).toBe(2);
  expect(await told("r2")).toEqual(["held"]);
  const text = await next("r4");
  expect(text).toMatch(/isn't known whether you got it[^]*the second brief[^]*run the five checks\n\ngo on$/);
  expect(text).not.toContain("your run was cut off");
});

const WITH_BRIEF = "the second brief\n\nand count them";
test("an agent is stopped for good before it took its brief and the message with it: the sender is told, and only the brief stays", async () => {
  await firstStart(WITH_BRIEF, { id: "S-b1", text: "and count them" });
  await interrupt("b1");
  await stoppedBy("b1");
  await plain("b2", "your run was cut off");
  await until("the next start", () => heard.length === 2);
  expect(heard[1]!.text).toContain(WITH_BRIEF);
  await interrupt("b2");
  await stoppedBy("b2");
  await ok("stop", { sessionId: ID });
  expect(await told("b1")).toEqual(["held", "held", "failed"]);
  expect(await next("b3")).toMatch(/isn't known whether you got it[^]*the second brief\n\ngo on$/);
});

test("the message that came with an agent's brief is taken back while both are held: the brief still goes in", async () => {
  await firstStart(WITH_BRIEF, { id: "S-b1", text: "and count them" });
  await interrupt("b1");
  await stoppedBy("b1");
  for (const cancelled of [true, false]) expect(await ok("withdraw", { sessionId: ID, runId: "b1" })).toMatchObject({ cancelled });
  expect(await told("b1")).toEqual(["held", "withdrawn"]);
  expect(await next("b2")).toMatch(/the second brief\n\ngo on$/);
  // Nor does Claude get it with its brief after it compacts.
  const { hooks } = JSON.parse(readFileSync(join(config().home, "sessions", ID, "settings.json"), "utf8"));
  const compacted = JSON.stringify(hooks.SessionStart);
  expect(compacted).toContain("the second brief");
  expect(compacted).not.toContain("and count them");
});

/** A person's own Google sign-in: a launch that runs on it, and what removes it. */
async function ownSignin() {
  await onAntigravity();
  const mine = join(config().home, "model-accounts", "google", "p_bbbbbbbb");
  mkdirSync(join(mine, "antigravity-cli"), { recursive: true });
  writeFileSync(join(mine, "antigravity-cli", "antigravity-oauth-token"), JSON.stringify({ token: { refresh_token: "r" } }), { mode: 0o600 });
  const modelAccount = { provider: "google", account: { kind: "person", personId: "p_bbbbbbbb" } };
  return { launch: { profile: "gemini", model: "gemini-4-neon", effort: "high", modelAccount, keyFallback: true }, signOut: () => rmSync(mine, { recursive: true }) };
}
/** An agent on that sign-in has its first start stopped. Returns what removes it. */
async function onOwnSignin(): Promise<() => void> {
  const { launch, signOut } = await ownSignin();
  await firstStart(WITH_BRIEF, { id: "S-b1", text: "and count them" }, launch);
  await interrupt("b1");
  await stoppedBy("b1");
  return signOut;
}

test("the message that came with an agent's brief is taken back, then the agent moves to the workspace's key: its brief goes along without it", async () => {
  const signOut = await onOwnSignin();
  expect(await ok("withdraw", { sessionId: ID, runId: "b1" })).toMatchObject({ cancelled: true });
  signOut();
  const text = await next("b2");
  expect(row().local.modelAccount).toEqual({ provider: "google", account: { kind: "hub" } });
  expect(text).toContain("the second brief");
  expect(text).not.toContain("and count them");
});

/** `runId` comes for an agent whose first start was stopped, and its start waits until the answer is called, which
 * answers with what its program got. */
async function startingNext(runId: string): Promise<(fails?: Error) => Promise<string | undefined>> {
  const held = Promise.withResolvers<void>();
  const before = starts;
  gate = held.promise;
  takes = true;
  const sent = send(runId, "go on").catch(() => {});
  await until("its program to be starting", () => starts > before);
  return async (fails) => {
    gate = undefined;
    if (fails) held.reject(fails);
    else held.resolve();
    await sent;
    return heard.at(-1)?.text;
  };
}
const programGone = async () => {
  host.close();
  await until("the program to be gone", () => row().local.pid === undefined);
};
const compactHook = () => JSON.stringify(JSON.parse(readFileSync(join(config().home, "sessions", ID, "settings.json"), "utf8")).hooks.SessionStart);

for (const on of ["the workspace's key", "Claude"])
  test(`a start on ${on} has the brief already as the message that came with it is to be taken back: it can't be, and goes in`, async () => {
    if (on === "Claude") {
      await firstStart(WITH_BRIEF, { id: "S-b1", text: "and count them" });
      await interrupt("b1");
      await stoppedBy("b1");
      await programGone();
    } else (await onOwnSignin())();
    const go = await startingNext("b2");
    expect(await ok("withdraw", { sessionId: ID, runId: "b1" })).toMatchObject({ cancelled: false });
    const text = await go();
    await completed("b2");
    if (on === "Claude") expect(compactHook()).toContain("and count them");
    expect(text).toMatch(/isn't known whether you got it[^]*the second brief\n\nand count them\n\ngo on$/);
    expect(await told("b1")).toEqual(["held", "delivered", "unacknowledged"]);
  });

test("a start that had the brief fails: the message that came with it can be taken back again, and goes in no more", async () => {
  await firstStart(WITH_BRIEF, { id: "S-b1", text: "and count them" });
  await interrupt("b1");
  await stoppedBy("b1");
  await programGone();
  const go = await startingNext("b2");
  expect(await ok("withdraw", { sessionId: ID, runId: "b1" })).toMatchObject({ cancelled: false });
  await go(new Error("no room"));
  await until("its end", () => run("b2")?.status === "failed");
  expect(await ok("withdraw", { sessionId: ID, runId: "b1" })).toMatchObject({ cancelled: true });
  expect(await next("b3")).not.toContain("and count them");
  expect(compactHook()).not.toContain("and count them");
});

test("an agent's program still has the run behind as the message that came with its brief is to be taken back: it can't be, and goes again", async () => {
  await firstStart(WITH_BRIEF, { id: "S-b1", text: "and count them" });
  await send("b2", "and then the sixth");
  onInterrupt = async () => {
    await ended("b1");
    await emit({ RunStarted: { run_id: "b2" } });
  };
  void interrupt("b1").catch(() => {});
  await until("the run behind to begin", () => run("b2")?.startedAt);
  expect(await ok("withdraw", { sessionId: ID, runId: "b1" })).toMatchObject({ cancelled: false });
  await ended("b2");
  await stoppedBy("b1", "b2");
  expect(await next("b3")).toMatch(/isn't known whether you got it[^]*the second brief\n\nand count them[^]*go on$/);
  expect(compactHook()).toContain("and count them");
  expect(await told("b1")).toEqual(["held", "delivered", "unacknowledged"]);
});

for (const by of ["a person", "its task's end"])
  test(`an agent is stopped by ${by} while a start has its brief: the sender of the message that came with it never hears that it won't go in`, async () => {
    await firstStart(WITH_BRIEF, { id: "S-b1", text: "and count them" });
    await interrupt("b1");
    await stoppedBy("b1");
    await programGone();
    const go = await startingNext("b2");
    if (by === "a person") await interrupt();
    else await ok("stop", { sessionId: ID }).catch(() => {});
    expect(await told("b1")).toEqual(["held", "unacknowledged"]);
    await go();
    expect(heard.length).toBe(1);
    expect(compactHook()).toContain("and count them");
  });

for (const on of ["the workspace's key", "Claude"])
  test(`a person stops an agent's first start, which then fails: the message that came with its brief goes in with no later start on ${on}`, async () => {
    const own = on === "Claude" ? undefined : await ownSignin();
    const held = Promise.withResolvers<void>();
    const before = starts;
    gate = held.promise;
    const launch = firstStart(WITH_BRIEF, { id: "S-b1", text: "and count them" }, own?.launch).catch(() => {});
    await until("its program to be starting", () => starts > before);
    await interrupt();
    gate = undefined;
    held.reject(new Error("no room"));
    await until("its end", () => run("b1")?.status === "interrupted" && row().local.pid === undefined);
    expect(heard.length).toBe(0);
    own?.signOut();
    const text = await next("b2");
    await launch;
    expect(text).not.toContain("and count them");
    if (own) expect(text).toContain("the second brief");
    else {
      expect(compactHook()).toContain("the second brief");
      expect(compactHook()).not.toContain("and count them");
    }
  });

test("a person stops an agent while a start has its brief, and that start comes up: the next turn gets a program without the message that came with it", async () => {
  await firstStart(WITH_BRIEF, { id: "S-b1", text: "and count them" });
  await interrupt("b1");
  await stoppedBy("b1");
  await programGone();
  const go = await startingNext("b2");
  await interrupt();
  const sent = send("b3", "what now");
  expect(compactHook()).toContain("and count them");
  await go();
  await sent;
  await completed("b3");
  expect(heard.map((h) => h.run)).toEqual(["b1", "b3"]);
  expect(await told("b1")).toEqual(["held", "unacknowledged"]);
  expect(compactHook()).toContain("the second brief");
  expect(compactHook()).not.toContain("and count them");
  const before = starts;
  expect(await next("b4")).toBe("go on");
  expect(starts).toBe(before);
});

for (const restarts of [false, true])
  test(`a person stops an agent's first start, which comes up${restarts ? ", and the node restarts" : ""}: the next turn gets a program without the message that came with its brief`, async () => {
    const held = Promise.withResolvers<void>();
    const before = starts;
    gate = held.promise;
    const launch = firstStart(WITH_BRIEF, { id: "S-b1", text: "and count them" }).catch(() => {});
    await until("its program to be starting", () => starts > before);
    await interrupt();
    expect(compactHook()).toContain("and count them");
    gate = undefined;
    // The node goes before the program does, and the next one finds it there.
    busy = survives = restarts;
    held.resolve();
    await until("its program to come up", () => starts === before + 1 && row().local.started);
    if (restarts) {
      expect(row().local.pid).toBeDefined();
      busy = false;
      await restart();
    }
    await until("its program to be gone", () => row().local.pid === undefined);
    expect(await next("b2")).toBe("go on");
    await launch;
    expect(starts).toBe(before + 2);
    expect(compactHook()).toContain("the second brief");
    expect(compactHook()).not.toContain("and count them");
  });

for (const restarts of [false, true])
  test(`a person stops an agent whose program still has the run behind${restarts ? ", and the node restarts" : ""}: the message that came with its brief is gone from the next turn's`, async () => {
    await firstStart(WITH_BRIEF, { id: "S-b1", text: "and count them" });
    await send("b2", "and then the sixth");
    onInterrupt = async () => {
      await ended("b1");
      await emit({ RunStarted: { run_id: "b2" } });
    };
    void interrupt("b1").catch(() => {});
    await until("the run behind to begin", () => run("b2")?.startedAt);
    onInterrupt = () => ended("b2");
    // The node goes before the program does, and the next one finds it there.
    busy = survives = restarts;
    await interrupt();
    await stoppedBy("b1", "b2");
    expect(await told("b1")).toEqual(["held", "unacknowledged"]);
    if (restarts) {
      expect(row().local.pid).toBeDefined();
      busy = false;
      await restart();
    }
    await until("its program to be gone", () => row().local.pid === undefined);
    expect(await next("b3")).not.toContain("and count them");
    expect(compactHook()).toContain("the second brief");
    expect(compactHook()).not.toContain("and count them");
  });

test("a message that came with an agent's brief is sent again while its program is at work, and the node restarts: the program ends its turns first, and the next has the brief without it", async () => {
  await firstStart(WITH_BRIEF, { id: "S-b1", text: "and count them" });
  await send("b2", "and then the sixth");
  onInterrupt = async () => {
    await ended("b1");
    await emit({ RunStarted: { run_id: "b2" } });
  };
  void interrupt("b1").catch(() => {});
  await until("the run behind to begin", () => run("b2")?.startedAt);
  await ok("send", { sessionId: ID, runId: "b3", text: "and count them", steer: { id: "S-b1" } });
  expect(service.store.message(ID, "b1")?.text).toBe("the second brief");
  const before = starts;
  survives = true;
  await restart();
  for (const id of ["b2", "b3"]) {
    expect(row().local.pid).toBeDefined();
    if (id === "b3") await emit({ RunStarted: { run_id: id } });
    await ended(id, { Completed: { text: "Done." } });
    await completed(id);
  }
  await until("its program to be gone", () => row().local.pid === undefined);
  await next("b4");
  expect(starts).toBe(before + 1);
  expect(compactHook()).toContain("the second brief");
  expect(compactHook()).not.toContain("and count them");
});

for (const from of ["this", "an older"])
  test(`an agent's brief is as it was: its program from ${from} node goes on with the next turns, also after a restart`, async () => {
    await firstStart(WITH_BRIEF, { id: "S-b1", text: "and count them" });
    await emit({ RunStarted: { run_id: "b1" } });
    await emit({ Seen: { run_ids: ["b1"] } });
    await ended("b1", { Completed: { text: "Done." } });
    await completed("b1");
    const before = starts;
    await next("b2");
    survives = true;
    if (from === "this") await restart();
    else await olderNode({ startedBrief: undefined });
    await next("b3");
    await next("b4");
    expect(starts).toBe(before);
    expect(heard.map((h) => h.run)).toEqual(["b1", "b2", "b3", "b4"]);
  });

for (const older of [false, true])
  test(`a message that can't be told apart in an agent's brief stays with it${older ? ", also from an older node" : ""}: it can't be taken back, and its sender never hears that it won't go in`, async () => {
    await firstStart(WITH_BRIEF, { id: "S-b1" });
    if (older) {
      survives = true;
      await olderNode({ steerTracks: [{ sessionId: ID, runId: "b1", steerId: "S-b1", behind: false, delivered: false }] });
    }
    await interrupt("b1");
    await stoppedBy("b1");
    expect(await ok("withdraw", { sessionId: ID, runId: "b1" })).toMatchObject({ cancelled: false });
    await plain("b2", "your run was cut off");
    await until("the next start", () => heard.length === 2);
    await interrupt("b2");
    await stoppedBy("b2");
    await ok("stop", { sessionId: ID });
    expect(await told("b1")).toEqual(["held", "held", "unacknowledged"]);
    expect(await next("b3")).toMatch(/isn't known whether you got it[^]*the second brief\n\nand count them\n\ngo on$/);
  });

/** The node goes, and what it kept of its sessions' messages is as an older one's. */
async function olderNode(more: Record<string, unknown> = {}) {
  await service.shutdown();
  const db = new Database(join(config().home, "sessions.sqlite"));
  const local = JSON.parse(db.query<{ local: string }, [string]>("SELECT local FROM sessions WHERE id = ?").get(ID)!.local);
  delete local.inputs;
  db.query("UPDATE sessions SET local = ? WHERE id = ?").run(JSON.stringify({ ...local, ...more }), ID);
  db.close();
  service = await SessionService.start(config());
  service.attach(() => {});
}

test("the node is updated during a silent start, which is then stopped: its message goes again, marked so", async () => {
  await handed();
  await emit({ RunStarted: { run_id: "r2" } });
  survives = true;
  await olderNode({ steerTracks: [{ sessionId: ID, runId: "r2", steerId: "S-r2", behind: false, replyRun: "r2", delivered: true }] });
  await interrupt("r2");
  await stoppedBy("r2");
  expect(await next("r3")).toMatch(MAYBE);
  expect(await told("r2")).toEqual(["delivered", "held", "delivered", "unacknowledged"]);
});

test("the node is updated while a failed start waits to be tried again: its message goes again, marked so", async () => {
  await handed();
  await ended("r2", network);
  await until("the wait before it is tried again", () => !!row().local.retryWaits?.length);
  survives = true;
  await olderNode({ steerTracks: [{ sessionId: ID, runId: "r2", steerId: "S-r2", behind: false, delivered: false }] });
  await plain("r3", "go on");
  await until("both to go in", () => heard.length === 3);
  expect(heard[1]!.text).toMatch(/isn't known whether you got it[^]*run the five checks$/);
  expect(heard[2]!.text).toBe("go on");
});

test("the node is updated while a message waits in a program that goes with it: it goes again, marked so", async () => {
  await handed();
  await emit({ RunStarted: { run_id: "r2" } });
  await send("r3", "and then the sixth");
  await ended("r2", { Completed: { text: "Done." } });
  await completed("r2");
  await olderNode();
  expect(await next("r4")).toMatch(/isn't known whether you got it[^]*and then the sixth\n\ngo on$/);
});

test("what an older node kept for an agent's next start goes in once, and its sender hears of it", async () => {
  takes = false;
  await handed();
  await interrupt("r2");
  await stoppedBy("r2");
  await olderNode({ unsent: ["A note of the node's.", "run the five checks"], unsentRunIds: ["r2"], steerTracks: [{ sessionId: ID, runId: "r2", steerId: "S-r2", behind: false, carrier: null, delivered: false }] });
  expect(await next("r3")).toMatch(/^fleetd: [^\n]*isn't known whether you got it[^\n]*\n\nA note of the node's.\n\nrun the five checks\n\ngo on$/);
  expect(run("r3")?.status).toBe("completed");
  expect(await next("r4")).toBe("go on");
  expect(await told("r2")).toEqual(["held", "delivered", "unacknowledged"]);
});

/** r3 is cut as it waits, and r4 brings it along to a program that says nothing; then the node is updated, which finds
 * that program. `more`: what the older one kept of it. */
async function updatedAsBrought(more: Record<string, unknown>, begun: boolean) {
  await handed();
  await emit({ RunStarted: { run_id: "r2" } });
  await send("r3", "and then the sixth");
  await until("the program to have it", () => heard.length === 2);
  host.close();
  await until("its end", () => run("r3")?.status === "failed");
  await plain("r4", "your run was cut off");
  await until("the next start", () => heard.length === 3);
  if (begun) await emit({ RunStarted: { run_id: "r4" } });
  survives = true;
  await olderNode({ ...more, steerTracks: [{ sessionId: ID, runId: "r3", steerId: "S-r3", behind: true, carrier: "r4", delivered: begun, ...(begun ? { replyRun: "r4" } : {}) }] });
  await interrupt("r4");
  await stoppedBy("r4");
}
const IN_ONE = /isn't known whether you got it[^]*and then the sixth\n\nyour run was cut off\n\ngo on$/;

test("the node is updated during a silent start that brought a message along: both go again in one, marked so, and only then is it read", async () => {
  await updatedAsBrought({}, true);
  await plain("r5", "go on");
  await until("the next start", () => heard.length === 4);
  expect(heard[3]!.text).toMatch(IN_ONE);
  expect((await told("r3")).at(-1)).toBe("held");
  await emit({ RunStarted: { run_id: "r5" } });
  await emit({ AssistantText: { message_id: "m5", text: "All six are done." } });
  expect((await told("r3")).slice(-2)).toEqual(["delivered", "acknowledged"]);
});

test("a message an older node had put into one text with others can't be taken back: its sender hears so, and it goes again", async () => {
  await updatedAsBrought({ carriedInputs: [{ runId: "r4", text: "and then the sixth\n\nyour run was cut off" }] }, false);
  expect(await ok("withdraw", { sessionId: ID, runId: "r3" })).toMatchObject({ cancelled: false });
  expect(await next("r5")).toMatch(IN_ONE);
  expect(await told("r3")).not.toContain("withdrawn");
});

/** The same agent on Codex, whose program says RunStarted before it has asked anything. */
async function onCodex(retryScheduleMs: number[]) {
  const found = [spyOn(installation, "ensureCodex").mockResolvedValue("/bin/true"), spyOn(installation, "foundCodex").mockReturnValue("/bin/true")];
  const undo = restore;
  restore = () => (found.forEach((f) => f.mockRestore()), undo());
  await service.shutdown();
  service = await SessionService.start(sessionConfig(home.dir, { retryScheduleMs }));
  service.attach(() => {});
  writeFileSync(join(config().home, "openai-key.json"), JSON.stringify({ value: "devbox-test" }), { mode: 0o600 });
  ID = "devbox-codex";
  await ok("launch", { sessionId: ID, projectId: "p1", role: "worker", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "the brief", runId: "r1", profile: "gpt", model: "gpt-6.3-astra", effort: "high", modelAccount: { provider: "openai", account: { kind: "hub" } } });
  await completed("r1");
  heard.length = 0;
}

test("the watchdog stops a Codex turn that was given a message as it worked: it goes again, marked so", async () => {
  await onCodex([]);
  await handed();
  await emit({ RunStarted: { run_id: "r2" } });
  await ok("send", { sessionId: ID, runId: "r3", text: "and then the sixth", mode: "boundary", steer: { id: "S-r3" } });
  onInterrupt = async () => {
    await emit({ Withdrawn: { run_id: "r3", cancelled: true, by_stop: true } });
    await ended("r3");
    await ended("r2");
  };
  await interrupt("r2");
  await stoppedBy("r2", "r3");
  expect(await next("r4")).toMatch(/isn't known whether you got it[^\n]*\n\nand then the sixth\n\ngo on$/);
  expect(await told("r3")).toEqual(["held", "delivered", "unacknowledged"]);
});

for (const codex of [true, false])
  test(`a turn goes on after a fault of the network and fails again${codex ? ", on Codex" : ""}: its sender was told, and the message goes in no later`, async () => {
    if (codex) await onCodex([20]);
    else {
      await service.shutdown();
      service = await SessionService.start(sessionConfig(home.dir, { retryScheduleMs: [20] }));
      service.attach(() => {});
    }
    await handed();
    await emit({ RunStarted: { run_id: "r2" } });
    await ended("r2", network);
    await until("the next try", () => heard.length === 2);
    expect(heard[1]!.text).toBe("Continue where you left off.");
    await ended(heard[1]!.run, network);
    await until("the end", () => run("r2")?.status === "failed");
    expect(await next("r3")).toBe("go on");
    expect(await told("r2")).toEqual(codex ? ["failed"] : ["delivered", "unacknowledged"]);
  });

/** The same agent on Antigravity, whose program says in a reply of its own that it gave up on the model. */
async function onAntigravity() {
  const found = [spyOn(antigravity, "ensure").mockResolvedValue("/bin/true"), spyOn(antigravity, "found").mockReturnValue("/bin/true")];
  const undo = restore;
  restore = () => (found.forEach((f) => f.mockRestore()), undo());
  await service.shutdown();
  service = await SessionService.start(sessionConfig(home.dir, { retryScheduleMs: [] }));
  service.attach(() => {});
  writeFileSync(join(config().home, "gemini-key.json"), JSON.stringify({ value: "devbox-test" }), { mode: 0o600 });
  ID = "devbox-antigravity";
  await ok("launch", { sessionId: ID, projectId: "p1", role: "worker", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "the brief", runId: "r1", profile: "gemini", model: "gemini-4-neon", effort: "high", modelAccount: { provider: "google", account: { kind: "hub" } } });
  await completed("r1");
  heard.length = 0;
}

for (const how of ["fails with it", "is stopped after it"])
  test(`Antigravity's own notice that it gave up is no answer: a turn that ${how} leaves its message to go again, marked so`, async () => {
    await onAntigravity();
    await handed();
    await emit({ RunStarted: { run_id: "r2" } });
    await emit({ AssistantText: { message_id: "m1", text: "\n⚠ agent executor error: the stream was dropped\n" } });
    expect(await told("r2")).toEqual(["delivered"]);
    if (how === "fails with it") {
      await ended("r2", network);
      await until("the end", () => run("r2")?.status === "failed");
    } else {
      await interrupt("r2");
      await stoppedBy("r2");
    }
    expect(await next("r3")).toMatch(MAYBE);
    expect(await told("r2")).toEqual(["delivered", "held", "delivered", "unacknowledged"]);
  });

test("Antigravity's answer counts once its turn ended well", async () => {
  await onAntigravity();
  await handed();
  await emit({ RunStarted: { run_id: "r2" } });
  await emit({ AssistantText: { message_id: "m1", text: "All five pass." } });
  await ended("r2", { Completed: { text: "All five pass." } });
  await completed("r2");
  expect(await told("r2")).toEqual(["delivered", "acknowledged"]);
  expect(await next("r3")).toBe("go on");
});

test("a message is taken back as the watchdog's stop gives it back: its sender hears that it is, and it never goes in", async () => {
  await handed();
  await emit({ RunStarted: { run_id: "r2" } });
  await emit({ Seen: { run_ids: ["r2"] } });
  await send("r3", "and then the sixth");
  const asked = Promise.withResolvers<void>();
  onInterrupt = async () => {
    await asked.promise;
    await emit({ Withdrawn: { run_id: "r3", cancelled: true, by_stop: true } });
    await ended("r3");
    await ended("r2");
  };
  const stop = interrupt("r2");
  await until("the stop to be under way", () => !!row().local.stopping);
  const back = ok("withdraw", { sessionId: ID, runId: "r3" });
  asked.resolve();
  expect(await back).toMatchObject({ cancelled: true });
  await stop;
  await stoppedBy("r2", "r3");
  expect(await told("r3")).toEqual(["withdrawn"]);
  expect(await next("r4")).toBe("go on");
});

test("a person stops the agent while the watchdog's stop is under way: nothing of it goes in later", async () => {
  await handed();
  await emit({ RunStarted: { run_id: "r2" } });
  await send("r3", "and then the sixth");
  const both = Promise.withResolvers<void>();
  let stops = 0;
  onInterrupt = async () => {
    if (++stops > 1) return;
    await emit({ Withdrawn: { run_id: "r3", cancelled: true, by_stop: true } });
    await both.promise;
    await ended("r3");
    await ended("r2");
  };
  const first = interrupt("r2");
  await until("the stop to be under way", () => !!row().local.stopping);
  const second = interrupt();
  await until("the person's stop", () => stops === 2);
  both.resolve();
  await Promise.all([first, second]);
  await stoppedBy("r2", "r3");
  expect((await told("r3")).includes("held")).toBe(false);
  expect(await next("r4")).toBe("go on");
});
