// A message that reaches a busy Claude: its running and waiting tool calls keep their real results, and the message is
// read right after them, in the same turn. A person's stop, a person's no and an interrupting message still end a call.
// Without CLAUDE_TEST_BIN it runs on `fake-claude.ts`, whose frames are the real one's. With
// CLAUDE_TEST_BIN=/absolute/path/to/claude the same tests run on the real Claude Code: no sign-in, a made-up key, a
// throwaway home, and a stand-in for the model on 127.0.0.1; a request to anywhere else fails the test.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import type { SendMode } from "../../src/shared/sessions.ts";
import { classify } from "../../src/node/runner/host/failure.ts";
import { StreamMapper, systemNow } from "../../src/node/runner/host/mapper.ts";
import { claudeDriver } from "../../src/node/runner/host/session.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sessionConfig, until } from "./session-kit.ts";

const bin = process.env.CLAUDE_TEST_BIN;
const command = bin ? [bin] : [process.execPath, join(import.meta.dir, "fake-claude.ts")];

type Wire = Record<string, any>;
const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const opening = (n: number) =>
  event("message_start", { message: { id: `msg_${n}`, type: "message", role: "assistant", model: "claude-opus-5-6", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
const block = (index: number, start: object, delta: object) =>
  [event("content_block_start", { index, content_block: start }), event("content_block_delta", { index, delta }) + event("content_block_stop", { index })] as const;
const calling = (calls: readonly string[]) =>
  calls.map((bash, i) => block(i, { type: "tool_use", id: `call-${i + 1}`, name: "Bash", input: {} }, { type: "input_json_delta", partial_json: JSON.stringify({ command: bash, description: "a step" }) }));
const saying = (text: string) => [block(0, { type: "text", text: "" }, { type: "text_delta", text })];
const closing = (reason: string) => event("message_delta", { delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 5 } }) + event("message_stop", {});

const FIRST = "00000000-0000-4000-8000-00000000000a";
const NOTE = "00000000-0000-4000-8000-00000000000b";

/** A turn that makes `calls` at once, then answers. `held`: the model's answer that waits for `written`; `quiet`: a
 * lead that summarizes its context as soon as the turn is over. */
async function turn(calls: string[], approval: boolean, play: (t: Turn) => Promise<void>, held = 0, quiet = false) {
  const home = mkdtempSync(join(tmpdir(), "claude-steer-"));
  const cwd = join(home, "work");
  mkdirSync(cwd);
  mkdirSync(join(home, "config"));
  const outside: string[] = [];
  const proxy = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (data) => {
      outside.push(String(data).split("\r\n")[0]!);
      socket.destroy();
    });
  });
  await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
  const requests: Wire[] = [];
  const writing = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  if (!held) written.resolve();
  const model = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (req.method !== "POST" || !new URL(req.url).pathname.endsWith("/messages")) return new Response("{}", { status: 404 });
    requests.push(await req.json() as Wire);
    const n = requests.length;
    const uses = n === 1 && calls.length > 0;
    const blocks = uses ? calling(calls) : saying(`Answer ${n}.`);
    return new Response(new ReadableStream({ async start(out) {
      const put = (text: string) => out.enqueue(new TextEncoder().encode(text));
      put(opening(n) + blocks[0]![0]);
      if (n === held) {
        writing.resolve();
        await written.promise;
      }
      try {
        put(blocks[0]![1] + blocks.slice(1).flat().join("") + closing(uses ? "tool_use" : "end_turn"));
        out.close();
      } catch {
        // Claude hung up: the turn was stopped while the model wrote.
      }
    } }), { headers: { "content-type": "text/event-stream" } });
  } });
  const nowhere = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const child = Bun.spawn([...command, "-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json", "--include-partial-messages",
    "--model", "claude-opus-5-6", "--permission-prompt-tool", "stdio", "--permission-mode", approval ? "manual" : "bypassPermissions",
    "--setting-sources", "user", "--strict-mcp-config", "--tools", "Bash"], {
    cwd,
    env: {
      HOME: home, CLAUDE_CONFIG_DIR: join(home, "config"), TMPDIR: home, PATH: "/usr/bin:/bin", IS_SANDBOX: "1",
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.port}`, ANTHROPIC_API_KEY: "made-up", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      HTTPS_PROXY: nowhere, HTTP_PROXY: nowhere, NO_PROXY: "127.0.0.1",
    },
    stdin: "pipe", stdout: "pipe", stderr: "ignore",
  });
  const driver = claudeDriver(new StreamMapper("sess", classify, () => {}, quiet ? { ttlMs: 3_600_000, minTokens: 1_000_000, quietTokens: 1 } : undefined));
  const events: Wire[] = [];
  const take = (out: { events: unknown[]; replies: unknown[] } | undefined) => {
    for (const reply of out?.replies ?? []) child.stdin.write(`${JSON.stringify(reply)}\n`);
    child.stdin.flush();
    events.push(...(out?.events ?? []) as Wire[]);
  };
  const of = (kind: string) => events.flatMap((e) => (e[kind] ? [e[kind] as Wire] : []));
  void (async () => {
    for await (const line of createInterface({ input: Readable.fromWeb(child.stdout) })) {
      take(driver.line(line, systemNow()));
    }
  })();
  const t: Turn = {
    cwd, requests, of, writing: writing.promise, written: written.resolve,
    async message(mode, person) {
      take(driver.send(NOTE, "a teammate's note", mode, [], person));
      await until("claude to take the message in", () => of("Queued").some((e) => e.run_id === NOTE));
    },
    async answer(call, decision) {
      await until(`the ask for ${call}`, () => of("PermissionRequest").some((e) => e.tool_use_id === call));
      take(driver.answer(of("PermissionRequest").find((e) => e.tool_use_id === call)!.request_id, decision, "human", systemNow()));
    },
    stop: () => take(driver.stop()),
  };
  try {
    take(driver.send(FIRST, "the task", "plain"));
    await play(t);
    await until("every turn to end", () => !driver.hasOpenRun());
  } finally {
    written.resolve();
    child.stdin.end();
    const kill = setTimeout(() => child.kill("SIGKILL"), 3000);
    await child.exited;
    clearTimeout(kill);
    model.stop(true);
    proxy.close();
    rmSync(home, { recursive: true, force: true });
  }
  expect(outside).toEqual([]);
  const blocks = (n: number) => (requests[n]?.messages as Wire[] ?? []).flatMap((m) => (m.role === "user" && Array.isArray(m.content) ? m.content as Wire[] : []));
  return {
    requests: requests.length,
    /** What each call answered, as the model read it in its request `n` (from 0). */
    results: (n: number) => blocks(n).filter((b) => b.type === "tool_result").map((b) => (typeof b.content === "string" ? b.content : b.content.map((c: Wire) => c.text).join(""))),
    /** The model's request `n` has the message, after every call's result. */
    readAfterResults: (n: number) => {
      const text = JSON.stringify(blocks(n));
      return text.includes("a teammate's note") && text.lastIndexOf("a teammate's note") > text.lastIndexOf('"tool_result"');
    },
    ended: of("RunEnded").map((e) => [e.run_id, typeof e.outcome === "string" ? e.outcome : Object.keys(e.outcome)[0]]),
    of,
  };
}
type Turn = {
  cwd: string;
  requests: Wire[];
  of(kind: string): Wire[];
  /** The model began the held answer, open until `written`. */
  writing: Promise<void>;
  written(): void;
  message(mode: SendMode, person?: string): Promise<void>;
  answer(call: string, decision: { behavior: "allow" } | { behavior: "deny"; message: string }): Promise<void>;
  stop(): void;
};

/** A command that runs until the test lets it end. */
const HELD = ": > started; until [ -e go ]; do sleep 0.02; done; echo one";
const started = (t: Turn) => until("the call to run", () => existsSync(join(t.cwd, "started")));
const go = (t: Turn) => writeFileSync(join(t.cwd, "go"), "");
const TWO = ": > second; echo two";

for (const [calls, results] of [[[HELD], ["one"]], [[HELD, TWO], ["one", "two"]]] as const) {
  const how = calls.length === 1 ? "one call" : "two calls made at once";
  const same = (r: Awaited<ReturnType<typeof turn>>) => {
    expect(r.results(1)).toEqual([...results]);
    expect(r.readAfterResults(1)).toBe(true);
    // The same turn read it: one more request, and both runs end with that turn's answer.
    expect(r.requests).toBe(2);
    expect(r.of("Joined")).toEqual([{ run_id: NOTE }]);
    expect(r.ended).toEqual([[FIRST, "Completed"], [NOTE, "Completed"]]);
  };

  test(`a teammate's message while a call runs waits for its real result (${how})`, async () => {
    same(await turn([...calls], false, async (t) => {
      await started(t);
      await t.message("boundary");
      go(t);
    }));
  }, 30_000);

  test(`a teammate's message while a call waits for permission leaves the ask standing (${how})`, async () => {
    same(await turn([...calls], true, async (t) => {
      await until("the ask", () => t.of("PermissionRequest").length === 1);
      await t.message("boundary");
      go(t);
      for (const i of calls.keys()) await t.answer(`call-${i + 1}`, { behavior: "allow" });
    }));
  }, 30_000);

  test(`a teammate's message while the model still writes its calls lets them run (${how})`, async () => {
    same(await turn([...calls], false, async (t) => {
      await t.writing;
      await t.message("boundary");
      go(t);
      t.written();
    }, 1));
  }, 30_000);
}

test("a teammate's message during the final answer keeps that answer and is read next", async () => {
  const r = await turn([], false, async (t) => {
    await t.writing;
    await t.message("boundary");
    t.written();
  }, 1);
  expect(r.of("AssistantText").map((e) => e.text)).toEqual(["Answer 1.", "Answer 2."]);
  expect(r.readAfterResults(1)).toBe(true);
  expect(r.ended.map(([, outcome]) => outcome)).toEqual(["Completed", "Completed"]);
}, 30_000);

test("a person's stop ends the running call and withdraws the message that waited on it", async () => {
  const r = await turn([HELD, TWO], false, async (t) => {
    await started(t);
    await t.message("boundary");
    t.stop();
  });
  expect(r.requests).toBe(1);
  expect(r.of("Withdrawn")).toEqual([{ run_id: NOTE, cancelled: true, by_stop: true }]);
  expect(r.ended.sort()).toEqual([[FIRST, "Interrupted"], [NOTE, "Interrupted"]]);
}, 30_000);

test("a person's stop also ends a message sent before claude had started the one ahead of it", async () => {
  const r = await turn([HELD], false, async (t) => {
    await t.message("plain");
    await started(t);
    t.stop();
  });
  expect(r.requests).toBe(1);
  expect(r.of("Withdrawn")).toEqual([{ run_id: NOTE, cancelled: true, by_stop: true }]);
  expect(r.ended.sort()).toEqual([[FIRST, "Interrupted"], [NOTE, "Interrupted"]]);
}, 30_000);

test("a person's stop also ends a message the turn had already taken in", async () => {
  const r = await turn([HELD], false, async (t) => {
    await started(t);
    await t.message("boundary");
    go(t);
    await t.writing;
    t.stop();
  }, 2);
  expect(r.of("Joined")).toEqual([{ run_id: NOTE }]);
  expect(r.requests).toBe(2);
  expect(r.ended.sort()).toEqual([[FIRST, "Interrupted"], [NOTE, "Interrupted"]]);
}, 30_000);

test("a person's no reaches the agent as their no, with a teammate's message waiting", async () => {
  const r = await turn([TWO], true, async (t) => {
    await until("the ask", () => t.of("PermissionRequest").length === 1);
    await t.message("boundary");
    await t.answer("call-1", { behavior: "deny", message: "Not that one." });
  });
  expect(r.results(1)).toEqual([expect.stringContaining("Not that one.")]);
  expect(r.readAfterResults(1)).toBe(true);
}, 30_000);

test("an interrupting message during startup reaches Claude before the first command runs on", async () => {
  const r = await turn([HELD], false, async (t) => {
    await t.message("now");
    try {
      // The first request may have been cancelled before it reached the model.
      const request = await until("the correction before releasing the call", () =>
        t.requests.find(req => JSON.stringify(req.messages).includes("a teammate's note")));
      expect(JSON.stringify(request.messages).match(/the task|a teammate's note/g)).toEqual(["the task", "a teammate's note"]);
    } finally {
      go(t);
    }
  });
  expect(r.of("SendNow")).toMatchObject([{ run_id: NOTE, outcome: "stopped" }]);
  expect(r.ended).toEqual([[FIRST, "Superseded"], [NOTE, "Completed"]]);
}, 30_000);

test("an interrupting message stops the running call and gets a turn of its own", async () => {
  const r = await turn([HELD, TWO], false, async (t) => {
    await started(t);
    await t.message("now");
  });
  expect(r.of("SendNow")).toMatchObject([{ run_id: NOTE, outcome: "stopped" }]);
  expect(r.ended).toEqual([[FIRST, "Superseded"], [NOTE, "Completed"]]);
  expect(r.requests).toBe(2);
  expect(r.results(1)).not.toContain("one");
  expect(r.readAfterResults(1)).toBe(true);
}, 30_000);

test("a person's message stops the summary a lead makes while nobody waits, and is answered at once", async () => {
  const r = await turn([], false, async (t) => {
    await t.writing;
    await t.message("boundary", "the person");
    await until("the message's turn to end", () => t.of("RunEnded").length === 2);
  }, 2, true);
  expect(r.ended).toEqual([[FIRST, "Completed"], [NOTE, "Completed"]]);
  // The turn, the summary cut short, and the message's own turn with the whole conversation still there.
  expect(r.requests).toBe(3);
  expect(r.of("AssistantText").map((e) => e.text)).toEqual(["Answer 1.", "Answer 3."]);
  expect(r.of("RunStarted").map((e) => e.run_id)).toEqual([FIRST, NOTE]);
}, 30_000);

/** A turn of two calls through the node and its session host, with a teammate's message sent while the first runs.
 * `updated`: an older fleetd started the host, and the node was updated while that call ran. */
async function throughNode(updated: boolean, play: (t: { service: SessionService; ok: ReturnType<typeof hubCalls>["ok"]; asked: string[]; finishCall: () => void; deafen: () => void }) => Promise<void>) {
  const home = tempHome();
  const repo = join(home.dir, "repo");
  gitRepo(repo);
  const asked: string[] = [];
  const model = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const n = asked.push(await req.text());
    const uses = n === 1;
    return new Response(opening(n) + (uses ? calling([HELD, TWO]) : saying(`Answer ${n}.`)).flat().join("") + closing(uses ? "tool_use" : "end_turn"));
  } });
  const claudeBin = join(home.dir, "claude");
  writeFileSync(claudeBin, `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, "fake-claude.ts")}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(home.dir, "claude.env"), `ANTHROPIC_BASE_URL=http://127.0.0.1:${model.port}\nANTHROPIC_API_KEY=made-up\n`);
  const start = (main: string) => SessionService.start(sessionConfig(home.dir, { claudeBin, fleetd: [process.execPath, join(import.meta.dir, main)] }));
  let service = await start(updated ? "old-host.ts" : "../../src/main.ts");
  const { ok } = hubCalls(() => service);
  try {
    service.attach(() => {});
    await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
    await ok("launch", { sessionId: "worker", projectId: "p1", prompt: "the task", runId: "task", runtimeMode: "full-access", workspace: { type: "root" } });
    await until("the call to run", () => existsSync(join(repo, "started")));
    if (updated) {
      const { pid } = service.store.session("worker")!.local;
      await service.shutdown();
      const file = join(home.dir, "node", "hosts", "worker", "host.json");
      const { boundaryJoins: _, ...registration } = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify(registration));
      service = await start("../../src/main.ts");
      service.attach(() => {});
      expect(service.store.session("worker")!.local.pid).toBe(pid);
    }
    await ok("send", { sessionId: "worker", runId: "note", text: "a teammate's note", mode: "boundary", steer: { id: "S1" } });
    await Bun.sleep(100);
    await play({ service, ok, asked, finishCall: () => writeFileSync(join(repo, "go"), ""), deafen: () => writeFileSync(join(repo, "deaf"), "") });
  } finally {
    await service.stopAll();
    model.stop(true);
    home.done();
  }
}

for (const [updated, name] of [[false, "through the node and its session host"], [true, "to a session an older fleetd started before the node's update"]] as const) {
  test.skipIf(!!bin)(`${name}, a message mid-call joins the turn: one answer, one receipt, no stop`, async () => {
    await throughNode(updated, async ({ service, asked, finishCall }) => {
      finishCall();
      await until("the turn to end", () => service.store.runs("worker").every((r) => r.status === "completed"));
      expect(asked).toHaveLength(2);
      // As sent, with nothing added to it, beside both calls' real results.
      const last = (JSON.parse(asked[1]!).messages as Wire[]).at(-1)!.content as Wire[];
      expect(last.map((b) => b.content ?? b.text)).toEqual(["one", "two", expect.stringMatching(/a teammate's note$/)]);
      expect(service.store.runs("worker").find((r) => r.id === "note")).toMatchObject({ joinedTo: "task" });
      expect((await service.store.steerEventsAfter(0)).map((f) => f.event)).toMatchObject([
        { runId: "note", stage: "delivered", how: "joined" },
        { runId: "note", stage: "acknowledged", excerpt: "Answer 2." },
      ]);
    });
  }, 30_000);

  test.skipIf(!!bin)(`${name}, a stop ends the turn and withdraws the message that waited on it`, async () => {
    await throughNode(updated, async ({ service, ok, asked }) => {
      await ok("interrupt", { sessionId: "worker" });
      await until("both runs to end", () => service.store.runs("worker").every((r) => r.status === "interrupted"));
      expect((await service.store.steerEventsAfter(0)).map((f) => f.event)).toMatchObject([{ runId: "note", stage: "withdrawn", reason: expect.stringContaining("was stopped") }]);
      await Bun.sleep(200);
      expect(asked).toHaveLength(1);
    });
  }, 30_000);
}

test.skipIf(!!bin)("a stop an agent never answers ends its process, and is answered once the turn is over", async () => {
  await throughNode(false, async ({ service, ok, asked, finishCall, deafen }) => {
    deafen();
    await ok("interrupt", { sessionId: "worker", reason: "stopped by the person" });
    expect(service.store.runs("worker").map((r) => r.status)).toEqual(["interrupted", "interrupted"]);
    finishCall();
    await Bun.sleep(200);
    expect(asked).toHaveLength(1);
  });
}, 30_000);
