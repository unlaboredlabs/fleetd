import { expect, jest, spyOn, test } from "bun:test";
import { join } from "node:path";
import { processPlace } from "../../src/node/place/process.ts";
import { HostLink, PROTOCOL, type HostHandlers, type SessionCommand } from "../../src/node/runner/host_link.ts";
import { RETRY_MESSAGE, SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sessionConfig } from "./session-kit.ts";

const sessionId = "devbox-lead";
const delay = 1_000;

async function lead(legacy = false) {
  const home = tempHome();
  const repo = join(home.dir, "repo");
  gitRepo(repo);
  const commands: SessionCommand[] = [];
  let host: HostHandlers;
  let seq = 0;
  const link = () => HostLink.open({
    registration: { protocol: PROTOCOL, hostPid: 0, pid: 99999999, marker: sessionId, leadGroup: legacy ? undefined : true },
    dial: async (handlers) => {
      host = handlers;
      return {
        write(data) {
          const { command } = JSON.parse(new TextDecoder().decode(data));
          if (command) commands.push(command);
          return data.length;
        },
        end: handlers.close,
      };
    },
  });
  const start = spyOn(processPlace, "start").mockImplementation(link);
  const adopt = spyOn(processPlace, "adopt").mockImplementation(link);
  const config = sessionConfig(home.dir, { retryScheduleMs: [delay] });
  let service = await SessionService.start(config);
  const { ok } = hubCalls(() => service);
  const row = () => service.store.session(sessionId)!;
  const runs = () => service.store.runs(sessionId);
  const send = (runId: string, mode = "plain") => ok("send", { sessionId, runId, text: runId, mode });
  const stop = (runId?: string) => ok("interrupt", { sessionId, runId, reason: "stopped by the person" });
  const emit = async (event: unknown) => host.data(undefined, new TextEncoder().encode(`${JSON.stringify({ seq: ++seq, event })}\n`));
  const begin = (runId: string) => emit({ RunStarted: { run_id: runId } });
  const fail = async () => {
    const failure = { class: "overloaded", apiStatus: 502, message: "Bad Gateway", retries: 0 };
    await emit({ RunEnded: { run_id: "first", outcome: { Failed: failure }, usage: null } });
    expect(row().local.retryWaits?.map((wait) => wait.runId)).toEqual(["first"]);
  };
  const restart = async () => {
    await service.shutdown();
    service = await SessionService.start(config);
    expect(adopt).toHaveBeenCalledTimes(1);
  };
  const close = async () => {
    jest.useRealTimers();
    await service.shutdown();
    start.mockRestore();
    adopt.mockRestore();
    home.done();
  };
  await ok("project_upsert", { projectId: "shop", title: "demo", workspaceRoot: repo });
  await ok("launch", { sessionId, projectId: "shop", role: "lead", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "first", runId: "first" });
  await begin("first");
  commands.length = 0;
  jest.useFakeTimers();
  return { commands, row, runs, send, stop, begin, fail, restart, close };
}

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

test("Stop still interrupts a steer already running alongside a pending retry", async () => {
  const session = await lead();
  try {
    await session.send("next", "boundary");
    await session.fail();
    await session.begin("next");
    await session.stop();
    expect(session.runs()).toMatchObject([{ status: "interrupted" }, { status: "running" }]);
    expect(session.commands).toMatchObject([{ Send: { run_id: "next" } }, "Interrupt"]);
  } finally {
    await session.close();
  }
});
