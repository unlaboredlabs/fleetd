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
const { ok } = hubCalls(() => service);
const config = () => sessionConfig(home.dir);
const row = () => service.store.session(ID)!;
const run = (id: string) => service.store.runs(ID).find((r) => r.id === id);
const emit = (event: unknown) => host.data(undefined, new TextEncoder().encode(`${JSON.stringify({ seq: ++seq, event })}\n`));
const send = (runId: string, text: string) => ok("send", { sessionId: ID, runId, text });
const interrupt = (runId?: string) => ok("interrupt", { sessionId: ID, ...(runId ? { runId, reason: "watchdog" } : { reason: "stopped by the person" }) });
const completed = (id: string) => until(`${id} to complete`, () => run(id)?.status === "completed");

beforeEach(async () => {
  home = tempHome();
  const repo = join(home.dir, "repo");
  gitRepo(repo);
  [heard, gate, starts, takes, seq] = [[], undefined, 0, true, 0];
  const start = spyOn(processPlace, "start").mockImplementation(async () => {
    starts++;
    await gate;
    return HostLink.open({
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
            } else if (command === "Interrupt") void emit({ RunEnded: { run_id: heard.at(-1)!.run, outcome: "Interrupted", usage: null } });
            else if (typeof command === "object" && "Shutdown" in command) handlers.close();
            return data.length;
          },
          end: handlers.close,
        };
      },
    });
  });
  restore = () => start.mockRestore();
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
  await service.shutdown();
  // The start the node was at died with it.
  gate = undefined;
  service = await SessionService.start(config());
  service.attach(() => {});
  expect(run("r2")).toMatchObject({ status: "interrupted", end: "node_restarted" });
  await send("r4", "your run was cut off");
  await completed("r4");
  expect(heard.map((h) => h.run)).toEqual(["r4"]);
  expect(heard[0]!.text).toMatch(/run the five checks[^]*and then the sixth[^]*your run was cut off/);
});
