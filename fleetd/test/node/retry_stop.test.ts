import { expect, jest, spyOn, test } from "bun:test";
import { join } from "node:path";
import { processPlace } from "../../src/node/place/process.ts";
import { classify } from "../../src/node/runner/host/failure.ts";
import { StreamMapper } from "../../src/node/runner/host/mapper.ts";
import { claudeDriver } from "../../src/node/runner/host/session.ts";
import { HostLink, PROTOCOL, type HostHandlers, type SessionCommand } from "../../src/node/runner/host_link.ts";
import { RETRY_MESSAGE, SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sessionConfig } from "./session-kit.ts";

const sessionId = "devbox-lead";
const delay = 1_000;

async function lead(legacy = false, retryScheduleMs = [delay, delay]) {
  const home = tempHome();
  const repo = join(home.dir, "repo");
  gitRepo(repo);
  const commands: SessionCommand[] = [];
  const retry = Promise.withResolvers<string>();
  const unacked = new Map<number, Uint8Array>();
  let host: HostHandlers;
  let current: HostLink;
  let seq = 0;
  const open = () => HostLink.open({
    registration: { protocol: PROTOCOL, hostPid: 0, pid: 99999999, marker: sessionId, leadGroup: legacy ? undefined : true },
    dial: async (handlers) => {
      host = handlers;
      return {
        write(data) {
          const { command, ack } = JSON.parse(new TextDecoder().decode(data));
          if (ack) for (const number of unacked.keys()) if (number <= ack) unacked.delete(number);
          if (command) commands.push(command);
          if (command?.Send?.text === RETRY_MESSAGE) retry.resolve(command.Send.run_id);
          return data.length;
        },
        end: handlers.close,
      };
    },
  });
  const link = async () => (current = await open());
  const start = spyOn(processPlace, "start").mockImplementation(link);
  const adopt = spyOn(processPlace, "adopt").mockImplementation(link);
  const config = sessionConfig(home.dir, { retryScheduleMs });
  let service = await SessionService.start(config);
  const { ok } = hubCalls(() => service);
  const row = () => service.store.session(sessionId)!;
  const runs = () => service.store.runs(sessionId);
  const send = (runId: string, mode = "plain") => ok("send", { sessionId, runId, text: runId, mode });
  const stop = (runId?: string) => ok("interrupt", { sessionId, runId, reason: "stopped by the person" });
  const deliver = async (frame: Uint8Array) => host.data(undefined, frame);
  const emit = (event: unknown) => {
    const frame = new TextEncoder().encode(`${JSON.stringify({ seq: ++seq, event })}\n`);
    unacked.set(seq, frame);
    return deliver(frame);
  };
  const begin = (runId: string) => emit({ RunStarted: { run_id: runId } });
  const fail = async (runId = "first") => {
    const failure = { class: "overloaded", apiStatus: 502, message: "Bad Gateway", retries: 0 };
    await emit({ RunEnded: { run_id: runId, outcome: { Failed: failure }, usage: null } });
    expect(row().local.retryWaits?.map((wait) => wait.runId)).toEqual(["first"]);
  };
  const restart = async () => {
    await service.shutdown();
    service = await SessionService.start(config);
    expect(adopt).toHaveBeenCalledTimes(1);
    for (const frame of unacked.values()) await deliver(frame);
  };
  const crashBeforeAck = async (expected = [3, 4]) => {
    current.detached = true;
    host.close();
    expect([...unacked.keys()]).toEqual(expected);
    await restart();
  };
  const close = async () => {
    jest.useRealTimers();
    await service.shutdown();
    start.mockRestore();
    adopt.mockRestore();
    home.done();
  };
  await ok("project_upsert", { projectId: "shop", title: "demo", workspaceRoot: repo });
  jest.useFakeTimers();
  await ok("launch", { sessionId, projectId: "shop", role: "lead", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "first", runId: "first" });
  await begin("first");
  commands.length = 0;
  return { commands, row, runs, send, stop, emit, begin, fail, restart, retry: retry.promise, crashBeforeAck, close };
}

test.each(["completed", "failed", "interrupted"])("a Claude 503 with four joined inputs has one retry: %s", async (status) => {
  const session = await lead(false, [delay]);
  try {
    const driver = claudeDriver(new StreamMapper(sessionId, classify));
    const line = (message: object) => driver.line(JSON.stringify(message), { at: new Date().toISOString(), ms: Date.now() })!.events;
    const ids = ["first", "second", "third", "fourth", "fifth"];
    for (const id of ids) {
      driver.send(id, id, "plain", [], "person");
      const started = line({ type: "command_lifecycle", command_uuid: id, state: "started" });
      if (id === "first") continue;
      await session.send(id);
      expect(started).toContainEqual({ Joined: { run_id: id } });
      for (const event of started) await session.emit(event);
    }
    const result = line({ type: "result", subtype: "error_during_execution", is_error: true, api_error_status: 503, result: "upstream reset before headers", user_message_uuid: "fifth" });
    expect(result.flatMap(event => "RunEnded" in event ? [event.RunEnded.run_id] : [])).toEqual(ids);
    for (const event of result) await session.emit(event);
    expect(session.row().local.retryWaits?.map(wait => wait.runId)).toEqual(["first"]);
    expect(session.row().summary.turnRunIds).toEqual(ids);
    session.commands.length = 0;
    if (status === "interrupted") {
      await session.stop();
      jest.advanceTimersByTime(delay);
      expect(session.commands).toEqual([]);
    } else {
      if (status === "failed") await session.crashBeforeAck(Array.from({ length: ids.length + result.length }, (_, index) => index + 1));
      else await session.restart();
      expect(session.row().local.retryWaits?.map(wait => wait.runId)).toEqual(["first"]);
      jest.advanceTimersByTime(delay);
      const retryId = await session.retry;
      expect(session.commands).toEqual([{ Send: { run_id: retryId, text: RETRY_MESSAGE, mode: "plain" } }]);
      await session.begin(retryId);
      const outcome = status === "completed" ? { Completed: { text: "Answered" } } : { Failed: { class: "overloaded", apiStatus: 503, message: "Still unavailable", retries: 0 } };
      await session.emit({ RunEnded: { run_id: retryId, outcome, usage: null } });
    }
    expect(session.row().summary.activeRunId).toBeUndefined();
    expect(session.runs()).toMatchObject(ids.map(id => ({ id, status, ...(id === "first" ? {} : { joinedTo: "first" }) })));
  } finally {
    await session.close();
  }
});

test("Stop on second backoff, abrupt node exit before host ACK, adopt and send", async () => {
  const session = await lead();
  try {
    await session.fail();
    jest.advanceTimersByTime(delay);
    const retryId = await session.retry;
    await session.begin(retryId);
    await session.fail(retryId);
    await session.stop();
    session.commands.length = 0;
    await session.crashBeforeAck();
    await session.send("next");
    expect(session.commands).toEqual([{ Send: { run_id: "next", text: "next", mode: "plain" } }]);
    expect(session.row().local.retryWaits).toBeUndefined();
    expect(session.runs()).toMatchObject([{ id: "first", status: "interrupted" }, { id: "next", status: "starting" }]);
  } finally {
    await session.close();
  }
});

for (const when of ["immediate send", "timer due", "restart"]) {
  test(`Stop during provider backoff retires the retry before a new turn: ${when}`, async () => {
    const session = await lead();
    try {
      await session.fail();
      await session.stop();
      if (when === "timer due") jest.advanceTimersByTime(delay);
      if (when === "restart") await session.restart();
      await session.send("next");
      await session.send("next");
      expect(session.commands).toEqual([{ Send: { run_id: "next", text: "next", mode: "plain" } }]);
      expect(session.row().local.retryWaits).toBeUndefined();
      expect(session.runs()).toMatchObject([{ id: "first", status: "interrupted", end: "requested", endedBy: "stopped by the person" }, { id: "next", status: "starting" }]);
    } finally {
      await session.close();
    }
  });
}

test("Stop catches a retry released by an incoming message before the handoff to the host", async () => {
  const session = await lead();
  try {
    await session.fail();
    await Promise.all([session.send("next"), session.stop()]);
    expect(session.commands).toEqual([{ Send: { run_id: "next", text: "next", mode: "plain" } }]);
    expect(session.runs()).toMatchObject([{ status: "interrupted" }, { status: "queued" }]);
  } finally {
    await session.close();
  }
});

test("a stale interrupt does not prevent an ordinary retry ahead of a new message", async () => {
  const session = await lead();
  try {
    await session.fail();
    await session.stop("old");
    await session.send("next");
    expect(session.commands).toMatchObject([{ Send: { text: RETRY_MESSAGE } }, { Send: { text: "next" } }]);
  } finally {
    await session.close();
  }
});

test("Stop retires backoff without closing the unrelated queued run; its active steer still receives Interrupt", async () => {
  const session = await lead();
  try {
    await session.send("next", "boundary");
    await session.fail();
    await session.stop();
    expect(session.runs()).toMatchObject([{ status: "interrupted" }, { status: "queued" }]);
    await session.begin("next");
    await session.stop("next");
    expect(session.commands).toMatchObject([{ Send: { run_id: "next", mode: "boundary" } }, "Interrupt"]);
  } finally {
    await session.close();
  }
});

test("Stop withdraws a legacy host's held input before retiring the retry can release it", async () => {
  const session = await lead(true);
  try {
    await session.send("held");
    expect(session.row().local.legacyWaiting?.ids).toEqual(["held"]);
    await session.fail();
    await session.stop();
    expect(session.commands).toEqual([]);
    expect(session.runs()).toMatchObject([{ status: "interrupted" }, { status: "interrupted" }]);
  } finally {
    await session.close();
  }
});

test("Stop retires a joined retry and interrupts a separate running steer across restart", async () => {
  const session = await lead();
  try {
    await session.send("joined");
    await session.emit({ Joined: { run_id: "joined" } });
    session.commands.length = 0;
    await session.send("next", "boundary");
    await session.fail();
    await session.begin("next");
    await session.stop();
    expect(session.runs()).toMatchObject([{ status: "interrupted" }, { status: "interrupted" }, { status: "running" }]);
    expect(session.commands).toMatchObject([{ Send: { run_id: "next" } }, "Interrupt"]);
    await session.emit({ RunEnded: { run_id: "next", outcome: "Interrupted", usage: null } });
    await session.restart();
    jest.advanceTimersByTime(5_000);
    expect(session.runs().map(run => run.status)).toEqual(["interrupted", "interrupted", "interrupted"]);
  } finally {
    await session.close();
  }
});
