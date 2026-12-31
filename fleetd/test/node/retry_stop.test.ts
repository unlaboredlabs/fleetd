import { Database } from "bun:sqlite";
import { expect, jest, spyOn, test } from "bun:test";
import { join } from "node:path";
import { threadStatus } from "../../src/hub/executor/shell_mapper.ts";
import { classifyLimit } from "../../src/hub/usage/classify.ts";
import { processPlace } from "../../src/node/place/process.ts";
import { codexFailure } from "../../src/node/runner/host/codex_usage.ts";
import { classify, evidence } from "../../src/node/runner/host/failure.ts";
import { StreamMapper } from "../../src/node/runner/host/mapper.ts";
import { claudeDriver } from "../../src/node/runner/host/session.ts";
import { HostLink, PROTOCOL, shutdown, type HostHandlers, type SessionCommand } from "../../src/node/runner/host_link.ts";
import { MAX_RUN_RETRIES, RETRY_MESSAGE, retryDelayMs, SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sessionConfig } from "./session-kit.ts";

const sessionId = "devbox-lead";
const delay = 1_000;

async function lead(legacy = false, retryScheduleMs = [delay, delay], leadGroup?: string) {
  const home = tempHome();
  const repo = join(home.dir, "repo");
  gitRepo(repo);
  const commands: SessionCommand[] = [];
  let retry = Promise.withResolvers<string>();
  const fireRetry = (waitMs = delay) => {
    retry = Promise.withResolvers<string>();
    jest.advanceTimersByTime(waitMs);
    return retry.promise;
  };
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
  const items = () => Array.from({ length: 9 }, (_, n) => service.store.item(sessionId, `node-retry-first-${n + 1}`)).filter((item) => item !== undefined);
  const send = (runId: string, mode = "plain", leadGroup?: string) => ok("send", { sessionId, runId, text: runId, mode, leadGroup });
  const stop = (runId?: string) => ok("interrupt", { sessionId, runId, reason: "stopped by the person" });
  const deliver = async (frame: Uint8Array) => host.data(undefined, frame);
  const emit = (event: unknown) => {
    const frame = new TextEncoder().encode(`${JSON.stringify({ seq: ++seq, event })}\n`);
    unacked.set(seq, frame);
    return deliver(frame);
  };
  const begin = (runId: string) => emit({ RunStarted: { run_id: runId } });
  const fail = async (runId = "first", tool_calls = 0) => {
    const failure = { class: "overloaded", apiStatus: 502, message: "Bad Gateway", retries: 0 };
    await emit({ RunEnded: { run_id: runId, outcome: { Failed: failure }, usage: null, tool_calls } });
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
    release();
    jest.useRealTimers();
    await service.shutdown();
    start.mockRestore();
    adopt.mockRestore();
    home.done();
  };
  await ok("project_upsert", { projectId: "shop", title: "demo", workspaceRoot: repo });
  jest.useFakeTimers();
  await ok("launch", { sessionId, projectId: "shop", role: "lead", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "first", runId: "first", leadGroup });
  await begin("first");
  commands.length = 0;
  /** A full disk under the node's store until the returned call. */
  const fillDisk = () => {
    const full = Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
    const { disk } = service.store;
    Object.defineProperty(disk, "refused", { value: full, configurable: true });
    return () => void delete (disk as { refused?: unknown }).refused;
  };
  const file = service.store.path;
  let release = () => {};
  /** Another connection holds the node's database until the returned call. */
  const holdDatabase = () => {
    const other = new Database(file);
    other.run("PRAGMA busy_timeout = 5000");
    other.run("BEGIN IMMEDIATE");
    return (release = () => other.close());
  };
  /** The node's file can't grow, and refuses a step, until the returned call. */
  const fillFile = async (then = async () => {}) => {
    const { disk, ledger } = service.store;
    ledger.run("INSERT INTO projects VALUES ('large', ?)", [JSON.stringify("x".repeat(2_000_000))]);
    await service.store.flushed();
    const outside = <T>(use: (db: Database) => T) => {
      const db = new Database(file);
      db.run("PRAGMA busy_timeout = 5000");
      try {
        return use(db);
      } finally {
        db.close();
      }
    };
    disk.write([[`PRAGMA max_page_count = ${outside((db) => db.query("PRAGMA page_count").values()[0]![0])}`, []]]);
    await emit({ Item: { id: "large", status: "completed", title: "x".repeat(900_000), startedAt: "", completedAt: "", updatedAt: "", kind: { type: "thinking", text: "" } } });
    await then();
    while (!disk.refused) await new Promise((resolve) => setImmediate(resolve));
    return async () => {
      // Back to the machine's clock first. The fake one reaches into the writer's thread, whose timers then end as soon
      // as they are set: it tried again without a pause and hardly let go of the file for the room to be made.
      jest.useRealTimers();
      outside((db) => db.run("DELETE FROM projects WHERE id = 'large'"));
      while (disk.refused) await new Promise((resolve) => setImmediate(resolve));
    };
  };
  /** The steps and messages kept, in the order they were stored. */
  const kept = (table: "items" | "messages") =>
    service.store.db.query<{ id: string }, [string]>(`SELECT id FROM ${table} WHERE session_id = ? ORDER BY rid`).all(sessionId).map((row) => row.id);
  /** Another session at work beside this one: what its process tells. */
  const another = async (id: string) => {
    const own = host;
    await ok("launch", { sessionId: id, projectId: "shop", role: "lead", runtimeMode: "full-access", workspace: { type: "root" }, prompt: id, runId: id });
    const theirs = host;
    host = own;
    let sent = 0;
    return async (event: unknown) => theirs.data(undefined, new TextEncoder().encode(`${JSON.stringify({ seq: ++sent, event })}\n`));
  };
  const store = () => service.store;
  /** How many processes were started. */
  const started = () => start.mock.calls.length;
  /** The host's socket closes. */
  const hangUp = () => host.close();
  const settle = async () => {
    for (let n = 0; n < 20; n++) await Promise.resolve();
  };
  /** What the file holds, once it has every change so far. */
  const stored = async (table: "items" | "messages") => (await service.store.disk.read("newest", table, sessionId, 100)).map((json) => JSON.parse(json).id as string);
  return { ok, service: () => service, fillDisk, fillFile, holdDatabase, another, store, started, hangUp, file, kept, stored, unacked, settle, commands, row, runs, items, send, stop, emit, begin, fail, restart, fireRetry, crashBeforeAck, close };
}

test.each(["Codex", "Claude"])("%s retries the proxy's upstream timeout without pausing the login", async (runner) => {
  const message = "503 auth_unavailable: no auth available (providers=codex, model=gpt-6.3-astra; last upstream error: upstream connect error or disconnect/reset before headers. reset reason: connection timeout)";
  const failure = runner === "Codex"
    ? codexFailure({ message }, true, Date.now())
    : classify(evidence({ isError: true, apiErrorStatus: 503, text: message }))!;
  expect(failure.class).toBe("network");
  expect(classifyLimit({ errorClass: failure.class, message, at: new Date().toISOString() })).toBeUndefined();
  // Two minutes down. With no jitter the fourth retry is the first one that can get through.
  const waits = [1, 2, 3, 4].map(attempt => retryDelayMs(attempt, 0.5)!);
  expect(waits).toEqual([15_000, 30_000, 60_000, 120_000]);
  const session = await lead(false, waits);
  try {
    let run_id = "first";
    for (const [i, delayMs] of waits.entries()) {
      await session.emit({ RunEnded: { run_id, outcome: { Failed: failure }, usage: null } });
      expect(session.items()[i]?.kind).toMatchObject({ type: "node_retry", attempt: i + 1, delayMs, reason: failure });
      run_id = await session.fireRetry(delayMs);
      await session.begin(run_id);
    }
    await session.emit({ RunEnded: { run_id, outcome: { Completed: { text: "Answered" } }, usage: null } });
    expect(session.runs()).toMatchObject([{ id: "first", status: "completed" }]);
  } finally {
    await session.close();
  }
});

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
      const retryId = await session.fireRetry();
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

test.each(["retry joins a newer turn", "background wake completes", "adopt on final attempt"])("joined 503 recovery: %s", async (scenario) => {
  const joining = scenario === "retry joins a newer turn";
  const wake = scenario === "background wake completes";
  const budget = joining ? 2 : wake ? 1 : MAX_RUN_RETRIES;
  const session = await lead(false, Array(budget).fill(delay), "person");
  try {
    const driver = claudeDriver(new StreamMapper(sessionId, classify));
    const line = async (message: object) => {
      const out = driver.line(JSON.stringify(message), { at: new Date().toISOString(), ms: Date.now() })!;
      for (const event of out.events) await session.emit(event);
      return out;
    };
    const start = (id: string) => line({ type: "command_lifecycle", command_uuid: id, state: "started" });
    const fail = (id: string) => line({ type: "result", subtype: "error_during_execution", is_error: true, api_error_status: 503, result: "upstream reset before headers", user_message_uuid: id });
    driver.send("first", "first", "plain", [], "person");
    await start("first");
    await session.send("second", "plain", "person");
    driver.send("second", "second", "plain", [], "person");
    await start("second");
    if (joining || wake) {
      const group = joining ? "person" : undefined;
      await session.send("third", "plain", group);
      driver.send("third", "third", "plain", [], group);
    }
    const ended = await fail("second");
    if (wake) expect(ended.replies).toMatchObject([{ uuid: "third" }]);
    if (joining || wake) await start("third");
    if (wake) await line({ type: "result", subtype: "success", is_error: false, result: "routine", user_message_uuid: "third" });
    for (let attempt = 1; attempt <= budget; attempt++) {
      const owner = joining && attempt > 1 ? "third" : "first";
      expect(session.row().local.retryWaits?.map(wait => [wait.runId, wait.attempt])).toEqual([[owner, attempt]]);
      session.commands.length = 0;
      const retryId = await session.fireRetry();
      expect(session.commands).toEqual([{ Send: { run_id: retryId, text: RETRY_MESSAGE, mode: "plain", leadGroup: "person" } }]);
      driver.send(retryId, RETRY_MESSAGE, "plain", [], "person");
      const started = await start(retryId);
      if (joining && attempt === 1) expect(started.events).toContainEqual({ Joined: { run_id: retryId } });
      if (attempt === MAX_RUN_RETRIES) await session.restart();
      await fail(retryId);
    }
    expect(session.row().local.retryWaits).toBeUndefined();
    expect(threadStatus(session.row().summary)).toBe("failed");
    expect(session.row().summary.latestRun?.failure?.retries).toBe(budget);
    const runs = session.runs();
    expect(runs.filter(run => run.status === "failed").map(run => run.id)).toEqual(joining ? ["first", "second", "third"] : ["first", "second"]);
    if (joining) expect(runs.map(run => run.joinedTo)).toEqual(["third", "third", undefined]);
    if (wake) expect(runs.find(run => run.id === "third")).toMatchObject({ status: "completed" });
  } finally {
    await session.close();
  }
});

// A run hours long met an outage now and then, and each took from the same tries: the last one ended it within minutes.
test("a retry that did a step got through, so the next fault starts the tries over, across a restart too", async () => {
  const session = await lead(false, [delay, delay]);
  const attempts = () => session.items().map((item) => (item.kind as { attempt: number }).attempt);
  try {
    await session.fail("first", 3);
    for (const [step, expected] of [[0, [1, 2]], [1, [1, 2, 1]], [0, [1, 2, 1, 2]]] as const) {
      const retryId = await session.fireRetry();
      if (step) await session.restart();
      await session.begin(retryId);
      await session.fail(retryId, step);
      expect(attempts()).toEqual([...expected]);
    }
    expect(session.runs()).toMatchObject([{ id: "first", status: "running" }]);
    const last = await session.fireRetry();
    await session.begin(last);
    await session.emit({ RunEnded: { run_id: last, outcome: { Failed: { class: "overloaded", apiStatus: 529, message: "Overloaded", retries: 0 } }, usage: null, tool_calls: 0 } });
    expect(session.runs()).toMatchObject([{ id: "first", status: "failed", failure: { retries: 2 } }]);
  } finally {
    await session.close();
  }
});

test("Stop on second backoff, abrupt node exit before host ACK, adopt and send", async () => {
  const session = await lead();
  try {
    await session.fail();
    const retryId = await session.fireRetry();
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
    // Answered once the steer has stopped too.
    const stopping = session.stop();
    await session.store().flushed();
    expect(session.runs()).toMatchObject([{ status: "interrupted" }, { status: "interrupted" }, { status: "running" }]);
    expect(session.commands).toMatchObject([{ Send: { run_id: "next" } }, "Interrupt"]);
    await session.emit({ RunEnded: { run_id: "next", outcome: "Interrupted", usage: null } });
    jest.advanceTimersByTime(25);
    await stopping;
    await session.restart();
    jest.advanceTimersByTime(5_000);
    expect(session.runs().map(run => run.status)).toEqual(["interrupted", "interrupted", "interrupted"]);
  } finally {
    await session.close();
  }
});

test.each([
  ["answered", { Completed: { text: "Done" } }, "completed"],
  ["died of it", { Failed: { class: "other", message: "exited with code 2 before the run finished", retries: 0 } }, "running"],
])("a run whose CLI %s while the disk was full is told of once there is room", async (_, outcome, status) => {
  const session = await lead();
  try {
    const free = session.fillDisk();
    await session.emit({ RunEnded: { run_id: "first", outcome, usage: null } });
    await session.emit({ Exited: { code: 2, signal: null, stderr_tail: "" } });
    await session.settle(); 
    jest.advanceTimersByTime(delay);
    await session.settle(); 
    expect(session.runs()).toMatchObject([{ status: "running" }]);
    free();
    jest.advanceTimersByTime(delay);
    await session.settle(); 
    expect(session.runs()).toMatchObject([{ status }]);
    // The one that died goes on in a new process, where it was.
    expect(session.row().local.retryWaits?.map((wait) => wait.runId) ?? []).toEqual(status === "running" ? ["first"] : []);
  } finally {
    await session.close();
  }
});

test("a CLI that exits mid-run ends the run once a full disk has room again", async () => {
  const session = await lead();
  try {
    const free = session.fillDisk();
    await session.emit({ Exited: { code: 1, signal: null, stderr_tail: "" } });
    await session.settle(); 
    expect(session.runs()).toMatchObject([{ status: "running" }]);
    free();
    jest.advanceTimersByTime(delay);
    await session.settle(); 
    expect(session.runs()).toMatchObject([{ status: "failed" }]);
  } finally {
    await session.close();
  }
});

/** What a Claude host tells as its process dies under the run "first". */
const crashed = () => {
  const claude = claudeDriver(new StreamMapper(sessionId, classify));
  claude.send("first", "first", "plain", [], "person");
  const told = claude.exited({ code: 1, signal: null, stderr_tail: "" }, { at: new Date().toISOString(), ms: Date.now() });
  expect(told.map((event) => Object.keys(event)[0])).toEqual(["Item", "RunEnded", "Exited"]);
  return told.map((event) => (typeof event === "object" && "RunEnded" in event ? { RunEnded: { ...event.RunEnded, exited: true } } : event));
};
const exited = { Exited: { code: 1, signal: null, stderr_tail: "" } };
const completed = { RunEnded: { run_id: "first", outcome: { Completed: { text: "Done" } }, usage: null } };
const limit = { RateLimit: { status: "allowed", resets_at: null, limit_type: null, utilization: null } };

// Whatever the host told before the exit, and whether its socket is still open.
test.each(
  (["fillDisk", "holdDatabase"] as const).flatMap((refuse) =>
    ([
      ["the exit alone", [completed], () => [exited]],
      ["a crash mid-run", [], crashed],
      ["a run's end first", [], () => [completed, exited]],
      ["a rate limit first", [completed], () => [limit, exited]],
    ] as const).flatMap(([order, stored, told]) => ([["open", false], ["closed", true]] as const).map(([socket, closed]) => ({ refuse, order, stored, told, socket, closed }))),
  ),
)("a message after the process exited starts a new one, also when the exit could not be stored yet: $refuse, $order, socket $socket", async ({ refuse, stored, told, closed }) => {
  const session = await lead();
  try {
    for (const event of stored) await session.emit(event);
    await session.settle();
    const free = session[refuse]();
    for (const event of told()) await session.emit(event);
    if (closed) session.hangUp();
    await session.settle();
    free();
    const started = session.started();
    const sent = session.send("next");
    for (let n = 0; n < 40; n++) {
      await session.settle();
      await new Promise((resolve) => setImmediate(resolve));
      jest.advanceTimersByTime(250);
    }
    await sent;
    expect(session.started()).toBe(started + 1);
    // The new process takes it up.
    expect(session.commands.filter((command) => typeof command === "object" && "Send" in command && command.Send.run_id === "next")).toHaveLength(1);
    await session.begin("next");
    await session.settle();
    expect(session.runs().find((run) => run.id === "next")).toMatchObject({ status: "running" });
  } finally {
    await session.close();
  }
});

const step = (id: string) => ({ Item: { id, status: "completed", title: id, startedAt: "", completedAt: "", updatedAt: "", kind: { type: "thinking", text: id } } });

test("while another process holds the database, sessions go on, and nothing is told before it is stored", async () => {
  const session = await lead();
  try {
    const others = [];
    for (const id of ["a", "b", "c", "d", "e", "f"]) others.push(await session.another(id));
    session.commands.length = 0;
    const release = session.holdDatabase();
    const from = Bun.nanoseconds();
    for (const emit of others) await emit({ RunStarted: { run_id: "own" } });
    await session.emit(step("one"));
    await session.emit({ AssistantText: { message_id: "said", text: "Done" } });
    await session.emit(step("two"));
    await session.emit({ RunEnded: { run_id: "first", outcome: { Completed: { text: "Done" } }, usage: null } });
    const sent = session.send("next");
    let answered = false;
    void sent.then(() => (answered = true));
    await session.settle(); 
    jest.advanceTimersByTime(delay);
    expect((Bun.nanoseconds() - from) / 1e6).toBeLessThan(4_000);
    expect(session.kept("items")).toEqual(["one", "two"]);
    for (const id of ["a", "b", "c", "d", "e", "f"]) expect(session.store().run(id, "own")).toMatchObject({ status: "running" });
    // The host keeps its events, the workspace waits for its answer, and claude hears nothing yet.
    expect([...session.unacked.keys()]).toEqual([1, 2, 3, 4, 5]);
    expect([answered, session.commands]).toEqual([false, []]);
    release(); 
    await sent;
    expect(session.unacked.size).toBe(0);
    expect(session.commands).toMatchObject([{ Send: { run_id: "next" } }]);
    expect(await session.stored("items")).toEqual(["one", "two"]);
    expect(await session.stored("messages")).toEqual(["first", "said", "next"]);
  } finally {
    await session.close();
  }
});

test("a retry due while another process holds the database goes once it lets go", async () => {
  const session = await lead();
  try {
    await session.fail();
    const release = session.holdDatabase();
    session.commands.length = 0;
    const retrying = session.fireRetry();
    await session.settle(); 
    expect(session.commands).toEqual([]);
    release(); 
    expect(session.commands).toEqual([{ Send: { run_id: await retrying, text: RETRY_MESSAGE, mode: "plain" } }]);
  } finally {
    await session.close();
  }
});

// A Bun program that opened the database, even only to read it, holds its write lock for a moment as it ends: Bun has
// SQLite copy the log back then.
test("programs that open the database to read cost a session no event, and none is even refused", async () => {
  const session = await lead();
  const warnings = spyOn(console, "warn");
  // A spy an earlier file left on it has that file's lines.
  warnings.mockClear();
  try {
    let reading = true;
    const readers = (async () => {
      const read = 'new (require("bun:sqlite").Database)(process.argv[1], { readonly: true }).query("SELECT count(*) FROM sessions").get()';
      for (let n = 0; n < 12; n++) expect(await Bun.spawn([process.execPath, "-e", read, session.file]).exited).toBe(0);
    })().finally(() => (reading = false));
    const steps: string[] = [];
    while (reading) {
      steps.push(`step-${steps.length}`);
      await session.emit(step(steps.at(-1)!));
      await new Promise((resolve) => setImmediate(resolve));
    }
    await readers;
    expect(warnings.mock.calls.flat().filter((line) => String(line).includes("database"))).toEqual([]);
    expect(await session.stored("items")).toEqual(steps.slice(-100));
  } finally {
    warnings.mockRestore();
    await session.close();
  }
}, 30_000);

test("a stop reaches the agent on a full disk, and so does the end of its process", async () => {
  const session = await lead();
  try {
    const free = await session.fillFile();
    session.commands.length = 0;
    const stopping = session.stop().catch(() => {});
    await session.settle();
    expect(session.commands).toEqual(["Interrupt"]);
    for (let n = 0; n < 14_000 / 25; n++) {
      jest.advanceTimersByTime(25);
      await session.settle();
    }
    await stopping;
    expect(session.commands).toEqual(["Interrupt", shutdown(0)]);
    await free();
  } finally {
    await session.close();
  }
});

test("a workspace that links again while the disk is full is told of a run's end that waited for room", async () => {
  const session = await lead();
  try {
    await session.store().flushed();
    const after = session.store().latestSeq();
    // Handed over before the disk is known to be full.
    const free = await session.fillFile(() => session.emit(completed));
    const told: string[] = [];
    session.service().attach((frame) => void told.push(JSON.stringify(frame)));
    const subscribed = session.ok("subscribe", { after, caughtUp: true });
    await session.settle();
    expect(told).toEqual([]);
    await free();
    await subscribed;
    while (!told.some((frame) => frame.includes("caught_up"))) await new Promise((resolve) => setImmediate(resolve));
    const ends = told.map((frame) => JSON.parse(frame)).filter((frame) => frame.event?.type === "session_updated" && frame.event.latestRun?.status === "completed");
    expect(ends).toHaveLength(1);
  } finally {
    await session.close();
  }
});

test("a message whose run is still being stored as the node stops goes out before the node does", async () => {
  const session = await lead();
  try {
    await session.emit(completed);
    await session.store().flushed();
    session.commands.length = 0;
    const release = session.holdDatabase();
    const sent = session.send("next");
    await session.settle();
    const restarted = session.restart();
    await session.settle();
    jest.advanceTimersByTime(7_000);
    await session.settle();
    expect(session.commands).toEqual([]);
    release();
    await sent;
    await restarted;
    expect(session.commands).toMatchObject([{ Send: { run_id: "next" } }]);
    // Sent again by the workspace, which got no answer.
    await session.send("next");
    expect(session.commands).toHaveLength(1);
  } finally {
    await session.close();
  }
});

test("a paused or resumed push is answered once it is stored; reading what changed waits for nothing", async () => {
  const session = await lead();
  try {
    const release = session.holdDatabase();
    await session.emit(step("one"));
    await session.ok("changes", { sessionId });
    let answered = false;
    const resumed = session.ok("changes", { sessionId, resumeAutoPush: "main" }).then(() => (answered = true));
    await session.settle();
    expect(answered).toBe(false);
    release();
    await resumed;
  } finally {
    await session.close();
  }
});
