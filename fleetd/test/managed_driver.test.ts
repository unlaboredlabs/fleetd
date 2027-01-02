import { afterEach, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { type Launch, ProgramHost, programs } from "../src/managed/driver/index.ts";
import { GOOGLE_ENV } from "../src/managed/driver/antigravity.ts";
import { FLEETD_IN_BOX, HOME_IN_BOX, WEB_ENV } from "../src/managed/vm/pair.ts";
import { service as serviceEnd } from "../src/managed/vm/check/service.ts";
import { type Asked, ends, link as machineLink } from "../src/managed/vm/guest/link.ts";
import { checkHooks, differs, repoHooks } from "../src/managed/driver/command.ts";
import { gateFiles, trailerFiles } from "../src/node/worktree/hook_scripts.ts";
import { REPEAT, REPEATS } from "../src/managed/driver/model.ts";
import { Operations } from "../src/managed/driver/operations.ts";
import { put, type Start } from "../src/managed/driver/program.ts";
import { COMMAND_BUILTINS, COMMAND_PROGRAMS } from "../src/managed/vm/programs.ts";
import { commandPlace } from "../src/shared/managed/placement.ts";
import { HostLink } from "../src/node/runner/host.ts";
import * as oc from "../src/node/runner/opencode_spec.ts";
import * as grok from "../src/node/runner/grok_spec.ts";
import * as agy from "../src/node/runner/antigravity_spec.ts";
import { Masker } from "../src/node/mask.ts";
import * as claude from "../src/node/runner/claude_spec.ts";
import * as codex from "../src/node/runner/codex_spec.ts";
import { death } from "../src/hub/tasks/recovery.ts";
import { type Asked as WatchRequest, type Driverward, serviceward } from "../src/shared/managed/driver.ts";
import { MANAGED_STEP } from "../src/shared/sessions.ts";
import { encode, Reader } from "../src/shared/managed/wire.ts";
import { FakeDisk, FakeKeeper, FakePlace, FakeRecord, link } from "./fake-managed.ts";

const thread = "11223344-1122-3344-aabb-223344556677";
const wrapper = ["/bin/sh", "-c", 'exec "$@"', "tool-server"];
const gateway = [...wrapper, FLEETD_IN_BOX, "mcp-gateway"];
const extra = { tools: { command: "/bin/sh", args: [...wrapper.slice(1), "test-tools"] } };
const tools = JSON.stringify({ mcpServers: { fleetd: { command: "/bin/sh", args: [...wrapper.slice(1), FLEETD_IN_BOX, "agent-mcp"] }, ...extra } });
const gatewayEnv = JSON.stringify({ mcpServers: extra });
/** What the programs set on their commands, so a tool knows that an agent runs it. */
const MARKS = { CLAUDECODE: "1", AI_AGENT: "local", CODEX_CI: "1", CODEX_THREAD_ID: thread, OPENCODE: "1" };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const stop of cleanup.splice(0)) await stop(); });

async function until(ready: () => boolean) {
  const deadline = Date.now() + 4000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${ready}`);
    await Bun.sleep(5);
  }
}

class Service {
  readonly record = new FakeRecord("box");
  readonly keeper = new FakeKeeper(this.record);
  readonly place = new FakePlace(new FakeDisk("box"), c => {
    if (c.signals().length) this.stopped = () => c.exit({ how: "signal", signal: "SIGKILL" });
  });
  readonly order: string[] = [];
  readonly gates: boolean[] = [];
  readonly kills: boolean[] = [];
  grokReply?: "cut" | "refuse";
  cut = false;
  plan?: () => Response;
  /** What the model says to Claude Code and Codex, instead of half an answer. */
  reply?: (request: Request) => Response | Promise<Response>;
  readonly requests: string[] = [];
  watch?: (request: WatchRequest, finish: (out: string, code?: number, limit?: "time") => void) => void;
  readonly environments: Record<string, string>[] = [];
  conversation = Buffer.alloc(0);
  /** The conversation at each save. */
  readonly saved: Buffer[] = [];
  /** The link breaks at the next save. */
  lost = false;
  /** The next step's conversation can't be saved. */
  unsaved = false;
  notice?: string;
  hold = false;
  through?: () => void;
  stopped?: () => void;
  refused: string[] = [];
  end?: () => void;
  disconnect?: () => void;
  take?: () => void;

  constructor() {
    const [keeper, place] = link();
    this.keeper.join(keeper);
    this.place.join(place);
  }

  connect(host: ProgramHost) {
    const [driver, service] = link();
    const reader = new Reader(serviceward);
    const send = <M extends Driverward>(m: M, data?: Uint8Array) => service.send(encode(m, data));
    service.listen({
      bytes: (chunk) => {
        for (const { message: m, data } of reader.push(chunk)) {
          this.order.push(m.t);
          switch (m.t) {
            case "hello":
              if (this.conversation.length) send({ t: "talk", at: 0 }, this.conversation);
              send({ t: "ready", holder: 1, length: this.conversation.length, notice: this.notice });
              break;
            case "gate": {
              this.gates.push(!!m.interrupted);
              const gate = this.keeper.gate();
              expect(this.keeper.gated.has(gate)).toBe(true);
              this.through = () => send({ t: "gated", n: m.n, refused: [...this.refused], kept: [] });
              if (!this.hold) this.through();
              break;
            }
            case "talk":
              if (this.lost) return service.close();
              this.conversation = Buffer.concat([this.conversation.subarray(0, m.at), data]);
              if (m.turnEnded) this.order.push("turn ended");
              if (m.last) {
                this.refused = [];
                this.saved.push(this.conversation);
                send({ t: "talked", length: this.conversation.length });
              }
              break;
            case "begin":
              if (this.watch && m.timeoutMs) {
                this.watch(m, (text, code = 0, limit) => {
                  const output = Buffer.from(text);
                  if (text) send({ t: "output", op: m.op, fd: 1, at: 0 }, output);
                  send({ t: "end", op: m.op, result: { how: "exit", code }, limit, output: [output.length, 0] });
                });
                break;
              }
              this.environments.push(m.env);
              if (m.argv[3] !== "tool-server") expect(m.env).toEqual({ LANG: "C", ...MARKS });
              if (this.refused.length) {
                send({ t: "end", op: m.op, result: { how: "not run", why: "edit conflict" }, refused: this.refused.splice(0), output: [0, 0] });
                break;
              }
              this.keeper.gate();
              this.keeper.begin(m.op, m.argv);
              send({ t: "taken", op: m.op, input: 0, closed: false, seq: 0 });
              this.end = () => {
                const end = this.record.ops.get(m.op)!.end!;
                send({ t: "end", op: m.op, ...end, output: [0, 0] });
              };
              break;
            case "input":
              this.take = () => send({ t: "taken", op: m.op, input: m.at + data.length, closed: m.last, seq: 0 });
              break;
            case "signal":
              this.kills.push(!!m.interrupted);
              this.keeper.signal(m.op, m.name);
              break;
          }
        }
      },
      closed() {},
    });
    this.disconnect = service.close;
    host.connect(driver);
  }
}

// Shorter than the stand-in's wait for an instance below, as the real one is.
REPEATS.withinMs = 2000;

/** The machine's stream to the service between a driver and the model: the real one, its other end a stand-in. */
class Between {
  /** How many more connections the service refuses, how many it did, and whether it is cut in the next answer. */
  refuse = 0;
  refused = 0;
  cut = false;
  /** Cut once the first line of the next answer is through. */
  line = false;
  #model = "";
  #service?: ReturnType<typeof serviceEnd>;
  readonly #line = machineLink({ joined() {}, pairs: () => [] } as unknown as Asked, 3000);
  readonly #server = createServer((socket) => void this.#line.door({ agent: "a", make: 1 }, "model", socket.on("error", () => {})));

  async open(upstream: string, model: string) {
    this.#model = model;
    await new Promise<void>((go) => this.#server.listen(upstream, go));
    this.join();
  }
  join() {
    const [machine, far] = ends();
    this.#service = serviceEnd(far, (_, channel) => {
      channel.on("error", () => {});
      if (this.refuse > 0) {
        this.refuse--;
        this.refused++;
        return void channel.destroy();
      }
      const model = createConnection(this.#model).on("error", () => {});
      channel.on("close", () => model.destroy());
      if (this.line) {
        this.line = false;
        channel.pipe(model).once("data", (answer: Buffer) => {
          channel.write(answer.subarray(0, answer.indexOf("\n") + 1));
          setTimeout(() => (this.leave(), this.join()), 30);
        });
        return;
      }
      channel.pipe(model).pipe(channel);
      if (this.cut) model.once("data", () => setTimeout(() => {
        this.cut = false;
        this.leave();
        this.join();
      }, 20));
    });
    this.#line.join(machine);
    void this.#service.ask({ ask: "pairs" }).catch(() => {});
  }
  async pauseModels() {
    const reply = await this.#service!.ask({ ask: "pairs", pauseModels: true });
    // Ordinary questions still work and cannot undo the pause.
    expect(await this.#service!.ask({ ask: "pairs" })).toEqual([]);
    return reply;
  }
  /** A stream that reaches no instance: nothing on it is read until it is cut. */
  async nobody(ms: number) {
    const [machine, far] = ends();
    this.#line.join(machine);
    await Bun.sleep(ms);
    far.destroy();
  }
  leave() { this.#service!.cut(); }
  close() {
    this.leave();
    this.#server.close();
  }
}

const models = (service: Service) => service.order.filter(m => m === "model").length;

type Kind = "opencode" | "claude" | "codex" | "antigravity" | "grok";
async function fixture(kind: Kind, service = new Service(), auth: "key" | "account" | "none" = "key", between?: Between) {
  const dir = mkdtempSync(join(tmpdir(), "driver-"));
  const home = join(dir, "home");
  mkdirSync(home);
  const isClaude = kind === "claude";
  const isAgy = kind === "antigravity";
  const isGrok = kind === "grok";
  const file = isGrok ? `.grok/agent-host/sessions/${thread}/session.sqlite` : isAgy ? `.gemini/antigravity-cli/conversations/${thread}.db` : isClaude ? ".claude/projects/-work/example.jsonl" : `.codex/sessions/2026/01/02/rollout-2026-01-02T03-04-05-${thread}.jsonl`;
  const native = join(home, file);
  const base = { cwd: "/work", sessionId: "example", addDirs: [], effort: "high" as const, model: "gpt-6.3-astra", mcpConfig: tools };
  const path = "/home/fleetd/spec.json";
  const endpoint = "http://127.0.0.1:8080";
  const local = crypto.randomUUID();
  const apiKey = isClaude && auth === "key";
  const google = isAgy && auth === "account";
  const name = isGrok ? grok.KEY_ENV : google ? GOOGLE_ENV : isAgy ? agy.KEY_ENV : isClaude ? apiKey ? "ANTHROPIC_API_KEY" : "CLAUDE_CODE_OAUTH_TOKEN" : codex.AUTH_ENV;
  const start: Start = {
    ...base, program: "/program/" + kind, transcript: file,
    args: isClaude ? claude.args({
      ...base, runtimeMode: "full-access", allowedTools: [], disallowedTools: [], allowedOnly: false, pluginDirs: [],
      strictMcp: true, resume: false, mustResume: false, isolated: true, env: {},
    }) : codex.args(),
    env: { HOME: "/home/fleetd", TMPDIR: "/tmp", ...(!isClaude ? { [codex.SPEC_ENV]: path } : {}), ...(auth === "none" ? {} : { [name]: local }) },
    files: isClaude ? [] : [{ path, text: JSON.stringify(codex.spec({
      ...base, endpoint: endpoint + "/v2", stateFile: "", apiKey: false, approval: false, ask: [], deny: [], allow: [],
    })) }],
  };
  if (isGrok) {
    start.args = grok.args("grok-4.7", "high").filter(arg => arg !== "--trust");
    start.env = { HOME: "/home/fleetd", [grok.KEY_ENV]: local, [grok.ENDPOINT_ENV]: endpoint + "/v1", [grok.ACP_ENV]: path };
    start.files = [{ path, text: JSON.stringify(grok.spec({
      ...base, auth: { kind: "key", key: local }, model: "grok-4.7", stateFile: "", approval: false, ask: [], deny: [], allow: [],
    })) }];
  }
  if (isAgy) {
    start.args = agy.args({ kind: "key", key: local }, "/home/fleetd/.gemini");
    start.env = { HOME: "/home/fleetd", [name]: local, ...(google ? {} : { [agy.ENDPOINT_ENV]: endpoint + "/g" }), [agy.ACP_ENV]: path };
    start.files = [{ path, text: JSON.stringify(agy.spec({
      ...base, mcpConfig: JSON.stringify({ mcpServers: { fleetd: { command: FLEETD_IN_BOX, args: ["agent-mcp"] }, ...extra } }),
      auth: google ? { kind: "signin" } : { kind: "key", key: local }, model: "gemini-4-neon", stateFile: "", approval: false, ask: [], deny: [], allow: [],
    })) }];
  }
  if (kind === "opencode") {
    start.env = { HOME: "/home/fleetd", [oc.ACP_ENV]: path };
    start.args = oc.args();
    start.files = [{ path, text: JSON.stringify(oc.spec({
      ...base, env: {}, home: "/home/fleetd", auth: { kind: "key", key: local }, hostedRelay: true,
      stateFile: "", approval: true, ask: [], deny: [], allow: [],
      connection: { id: "abcdefgh", name: "Test", kind: "chat", address: endpoint + "/x", keyHeader: "bearer", hasKey: true,
        model: { id: "model-1", name: "One", levels: ["high"], images: true, context: 131072 } },
    })) }];
  }
  const program = programs[kind].prepare(start, dir, endpoint);
  const conversation = program.conversation;
  program.conversation = (...args) => {
    const saves = conversation(...args);
    const snapshot = saves.snapshot.bind(saves);
    saves.snapshot = async body => {
      const save = await snapshot(body);
      if (!service.unsaved) return save;
      service.unsaved = false;
      return async () => { throw new Error("no room"); };
    };
    return saves;
  };
  const launch = program.start;
  program.start = (...args) => {
    const prepared = launch(...args);
    expect(prepared.env[name]).toBe(google ? undefined : start.env[name]);
    if (kind === "opencode") expect(prepared.env).toMatchObject(WEB_ENV);
    if (isClaude && !apiKey) expect(prepared.env.ANTHROPIC_API_KEY).toBeUndefined();
    return prepared;
  };
  const doors = { served: join(dir, "served"), upstream: join(dir, "upstream"), commands: join(dir, "commands"), model: join(dir, "model") };
  const model = between ? join(dir, "at-the-service") : doors.upstream;
  await between?.open(doors.upstream, model);
  const upstream = Bun.serve({
    unix: model,
    async fetch(request) {
      service.requests.push(await request.clone().text());
      if (new URL(request.url).pathname === "/v1internal:loadCodeAssist") return service.plan?.() ?? Response.json({});
      expect(request.headers.has("content-encoding")).toBe(false);
      if (isAgy) expect(request.headers.get("x-goog-api-key")).toBe(google ? null : local);
      expect(request.headers.get("authorization")).toBe(apiKey || (isAgy && !google) ? null : `Bearer ${local}`);
      expect(request.headers.get("x-api-key")).toBe(apiKey ? local : null);
      if (isClaude && !apiKey) expect(request.headers.get("anthropic-beta")).toBe("account");
      if (kind === "opencode") {
        expect(new URL(request.url).pathname).toBe("/x/chat/completions");
        service.order.push("model");
        return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
      }
      expect(new URL(request.url).search).toBe("?a=1");
      await request.json();
      service.order.push("model");
      if (isGrok) {
        if (service.grokReply === "refuse") return Response.json({ error: { message: "The request was refused." } }, { status: 403 });
        return new Response(service.grokReply === "cut" ? 'data: {"type":"response.created"}\n\n' : 'data: {"type":"response.completed"}\n\n', { headers: { "content-type": "text/event-stream" } });
      }
      if (google) return new Response(`data: {"response":{"candidates":[${service.cut ? "" : '{"finishReason":"STOP"}'}]}}\n\n`, { headers: { "content-type": "text/event-stream" } });
      if (isAgy) return new Response('data: {"candidates":[{"finishReason":"STOP"}]}\n\n', { headers: { "content-type": "text/event-stream" } });
      if (service.reply) return service.reply(request);
      return new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from("half")); } }));
    },
  });
  let shell!: Parameters<Launch["serveCommands"]>[1];
  let alive = true;
  let argv: string[] = [];
  let requestMasker = new Masker();
  const host = new ProgramHost({
    box: {
      files: { private: home }, doors,
      program: { alive: () => alive, command(args) {
        argv = args;
        if (kind === "opencode") return [process.execPath, join(import.meta.dir, "opencode-stand-in.ts"), home, doors.served, doors.model];
        return [process.execPath, join(import.meta.dir, "program-stand-in.ts"), home, file, thread, doors.model];
      } },
      command: { command() { throw new Error("unexpected hook lookup"); } },
    },
    program, start, dir, nodeSocket: join(dir, "node.sock"), mask: text => text.replaceAll("private-value", "[hidden]"),
    requestMasker: () => requestMasker,
    maskBytes: bytes => new Masker([["TOKEN", "private-value"]]).maskBytesInPlace(bytes),
    serveCommands: async (_, command) => {
      shell = command;
      return { close() { alive = false; } };
    },
  });
  service.connect(host);
  const { server, joined } = await host.start();
  // The service can replace the secrets after the program and relay have started.
  requestMasker = new Masker([["TOKEN", "private-value"], ["LOGIN", '{"user":"sample","key":"demo"}'], ["PIN", "486271"]]);
  expect(joined).toBe(false);
  expect((await host.start()).joined).toBe(true);
  const events: Record<string, any>[] = [];
  const publish = server.event.bind(server);
  server.event = e => { events.push(e); publish(e); };
  const client = await HostLink.connect(dir);
  cleanup.push(async () => {
    between?.close();
    await upstream.stop(true);
    server.stop();
    await server.done;
    if (kind === "opencode") chmodSync(join(home, ".fleetd-opencode", oc.CONFIG_DIR), 0o700);
    rmSync(dir, { recursive: true, force: true });
    expect(alive).toBe(false);
  });
  const seen = () => existsSync(join(home, "seen")) ? readFileSync(join(home, "seen"), "utf8") : "";
  const send = (text: string, mode: "boundary" | "plain" = "plain") => client.send({ Send: { text, run_id: crypto.randomUUID(), mode } });
  let closeShell: () => void;
  const command = async (argv = ["bash", "-c", "ls"], input?: string) => {
    let output = "";
    const ended = Promise.withResolvers<number>();
    const stream = shell({ exe: "/bin/bash", argv, cwd: "/work", env: {
      XAI_API_KEY: "local", CURSOR_PRIVATE_INFERENCE_API_KEY: "local", GROK_HOME: "local", FLEETD_GROK_PIPE: "1",
      LANG: "C", ...MARKS, [agy.GATEWAY_ENV]: gatewayEnv, OPENCODE_PASSWORD: "local", OPENCODE_DISABLE_PROJECT_CONFIG: "1", GEMINI_API_KEY: "local", GOOGLE_GEMINI_BASE_URL: "local", AGY_ACP_FORCE_FILE_STORAGE: "1", CLAUDE_CODE_MESSAGING_TOKEN: "omitted", CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/cc-socks/agent",
      HTTP_PROXY: "local", https_proxy: "local", NO_PROXY: "localhost", ANTHROPIC_API_KEY: "local", CLAUDE_CODE_OAUTH_TOKEN: "local", [codex.AUTH_ENV]: "local",
    } }, {
      out() {}, err(bytes) { output += Buffer.from(bytes); }, exit: ended.resolve,
    });
    closeShell = () => stream.closed();
    if (input) {
      const writing = stream.input(Buffer.from(input));
      stream.end();
      await writing;
    }
    const code = await ended.promise;
    return { code, output };
  };
  const request = (body: object, key: string = local, compressed = false, signal?: AbortSignal) => fetch("http://localhost/model?a=1", {
    unix: doors.model, method: "POST", signal,
    headers: apiKey ? { "x-api-key": key } : { authorization: `Bearer ${key}`, "anthropic-beta": "account", ...(compressed ? { "content-encoding": "zstd" } : {}) },
    body: compressed ? zstdCompressSync(Buffer.from(JSON.stringify(body))) : JSON.stringify(body),
  });
  return { host, service, server, dir, upstream, argv, events, client, request, seen, send, command, native, program, closeShell: () => closeShell() };
}

for (const kind of ["claude", "codex"] as const) {
  test(`${kind}: existing host passes tools and images, gates the end, and restores a compacted conversation`, async () => {
    const f = await fixture(kind);
    const { service } = f;
    service.hold = true;
    const image = ".fleetd/attachments/images/test.png";
    mkdirSync(join(f.dir, ".fleetd/attachments/images"), { recursive: true });
    writeFileSync(join(f.dir, image), Buffer.from("89504e470d0a1a0a", "hex"));
    f.send(`private-value\n  - ${image} (F1, an image, image/png);`);
    await until(() => !!service.through);
    expect(f.seen()).toContain("iVBOR");
    if (kind === "codex") {
      expect(f.seen()).toContain("http://127.0.0.1:8080/v2");
      expect(f.seen()).toContain(codex.AUTH_ENV);
    }
    const configured = kind === "claude" ? f.argv.join(" ") : f.seen();
    expect(configured).toContain("agent-mcp");
    expect(configured).toContain("test-tools");
    if (kind === "codex") expect(configured).toContain(agy.GATEWAY_ENV);
    expect(service.conversation.length).toBe(0);
    service.hold = false;
    service.through!();
    await until(() => service.order.includes("turn ended"));
    expect(service.conversation.toString()).toContain("[hidden]");
    f.send("compact");
    await until(() => service.conversation.toString().includes("short"));
    expect(service.conversation.toString()).not.toContain("[hidden]");
    expect(service.order.filter(m => m === "turn ended")).toHaveLength(2);
    service.notice = "Previous command finished. Check the files.";
    const resumed = await fixture(kind, service);
    expect(readFileSync(resumed.native, "utf8")).toBe('{"summary":"short"}\n');
    resumed.send("continue");
    await until(() => resumed.seen().includes("continue"));
    expect(resumed.seen().indexOf("Previous command")).toBeGreaterThanOrEqual(0);
    expect(resumed.seen().indexOf("Previous command")).toBeLessThan(resumed.seen().indexOf("continue"));
    expect(kind === "claude" ? resumed.argv.join(" ") : resumed.seen()).toContain(kind === "claude" ? "--resume" : "thread/resume");
  }, 15000);

  test(`${kind}: edits and tool results are saved before the model's answer, a crash after half an answer never replays work`, async () => {
    const f = await fixture(kind);
    const { service } = f;
    f.send("hold");
    await until(() => f.seen().includes("hold"));
    service.place.change("/work/a", "new");
    const result = kind === "claude"
      ? { message: { content: [{ type: "tool_result", tool_use_id: "call", content: "private-value" }] } }
      : { payload: { type: "function_call_output", call_id: "call", output: "private-value" } };
    const body = kind === "claude" ? { messages: [result.message] } : { input: [result.payload, { type: "message", role: "user", content: "follow-up" }] };
    expect((await f.request(body, "another-start")).status).toBe(403);
    expect(service.order).not.toContain("gate");
    let answered = false;
    const pending = f.request(body, undefined, kind === "codex").finally(() => answered = true);
    service.hold = true;
    await until(() => models(service) === 1);
    await Bun.sleep(25);
    expect(service.through).toBeUndefined();
    appendFileSync(f.native, JSON.stringify(result) + "\n");
    await until(() => !!service.through);
    expect(service.record.text("/work/a")).toBe("new");
    expect(answered).toBe(false);
    service.hold = false;
    service.through!();
    const answer = await pending;
    const stream = answer.body!.getReader();
    expect((await stream.read()).value).toEqual(Buffer.from("half"));
    expect(service.order).toEqual(["hello", "model", "gate", "talk"]);
    expectMasked(service);
    const shell = f.command();
    await until(() => !!service.end);
    service.place.running(service.place.ran[0]!).exit(0);
    service.end!();
    expect((await shell).code).toBe(0);
    if (kind === "claude") {
      const background = await f.request({ messages: [{ role: "user", content: "title" }] });
      expect(background.status).toBe(200);
      await background.body?.cancel();
    }
    await f.upstream.stop(true);
    await expect(stream.read()).rejects.toThrow();
    expect((await f.request(body)).status).toBe(409);
    f.send("crash", "boundary");
    await until(() => f.seen().includes("crash"));
    for (;;) {
      const e = await f.client.next();
      if (!e) throw new Error("host disappeared without exit");
      f.client.applied++;
      if (typeof e === "object" && e.Exited) break;
    }
    expect(service.conversation.toString()).not.toContain("unfinished");
    service.notice = "One command ended after the last checkpoint. Do not run it again.";
    const resumed = await fixture(kind, service);
    resumed.send("verify");
    await until(() => resumed.seen().includes("verify"));
    expect(resumed.seen()).toContain("One command ended");
    expect(service.place.ran).toHaveLength(1);
    expect(service.order.filter(m => m === "model")).toHaveLength(kind === "claude" ? 2 : 1);
  }, 15000);

  test(`${kind}: steering leaves a command alone, stop waits for its saved end before interrupting`, async () => {
    const f = await fixture(kind);
    f.send("hold");
    await until(() => f.seen().includes("hold"));
    const command = f.command();
    await until(() => !!f.service.end);
    f.send("hold steering", "boundary");
    await until(() => f.seen().includes("steering"));
    expect(f.service.stopped).toBeUndefined();
    f.client.send("Interrupt");
    await until(() => !!f.service.stopped);
    expect(f.seen()).not.toContain("interrupt");
    f.service.stopped!();
    f.service.end!();
    expect((await command).code).toBe(137);
    await until(() => f.seen().includes("interrupt"));
  }, 15000);
}

/** A tool result is in the program's log and its question to the model is out, while the service still saves. */
async function question(kind: "claude" | "codex", service = new Service(), run_id: string = crypto.randomUUID(), model = "model-1", between?: Between) {
  const f = await fixture(kind, service, undefined, between);
  f.client.send({ Send: { text: "hold", run_id, mode: "plain" } });
  await until(() => f.seen().includes("hold"));
  const result = kind === "claude"
    ? { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call", content: "built" }] } }
    : { payload: { type: "function_call_output", call_id: "call", output: "built" } };
  appendFileSync(f.native, JSON.stringify(result) + "\n");
  service.hold = true;
  const body = { model, ...(kind === "claude" ? { messages: [result.message] } : { input: [result.payload] }) };
  let answered = false;
  const stop = new AbortController();
  const answer = f.request(body, undefined, false, stop.signal).finally(() => answered = true);
  answer.catch(() => {});
  await until(() => models(service) >= 1 && !!service.through);
  return { ...f, body, answer, stop: () => stop.abort(), answered: () => answered, save: () => { service.hold = false; service.through!(); } };
}

const said = (...events: object[]) => new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
/** A whole answer that took 5 tokens, 7 from the cache and 2 to it, and 40 of output. */
const spent = {
  claude: () => said(
    { type: "message_start", message: { usage: { input_tokens: 5, cache_read_input_tokens: 7, cache_creation_input_tokens: 2, output_tokens: 1 } } },
    { type: "message_delta", usage: { output_tokens: 40 } }),
  codex: () => said({ type: "response.completed", response: { usage: { input_tokens: 14, input_tokens_details: { cached_tokens: 7, cache_write_tokens: 2 }, output_tokens: 40 } } }),
};
const took = {
  claude: { model: "model-1", inputTokens: 5, cacheReadTokens: 7, cacheWriteTokens: 2, runOutputTokens: 40 },
  codex: { model: "model-1", inputTokens: 14, cacheReadTokens: 7, cacheWriteTokens: 2, runOutputTokens: 40 },
};
/** What Usage counts apart from the runs' own, by the run it is for. */
const counted = (events: Record<string, any>[]) => events.flatMap(e => e.Spans ?? []).filter(s => s.kind === "run" && s.runId.endsWith("-leftover"))
  .map(s => [s.runId.slice(0, -"-leftover".length - 37), s.extra]);

for (const kind of ["claude", "codex"] as const) {
  test(`${kind}: a save and the model's answer take as long as the longer of the two`, async () => {
    for (const [save, think] of [[2000, 1500], [500, 1000]] as const) {
      const service = new Service();
      service.reply = async () => (await Bun.sleep(think), spent[kind]());
      const f = await fixture(kind, service);
      f.send("hold");
      await until(() => f.seen().includes("hold"));
      service.hold = true;
      const from = performance.now();
      const answer = f.request(kind === "claude" ? { messages: [] } : { input: [] }).then(r => r.text());
      await until(() => !!service.through);
      setTimeout(service.through!, save);
      expect(await answer).toContain("40");
      const ms = performance.now() - from;
      expect(ms).toBeGreaterThanOrEqual(Math.max(save, think) - 5);
      expect(ms).toBeLessThan(Math.max(save, think) + 400);
    }
  }, 20000);

  test(`${kind}: nothing of an answer that is all there reaches the program before the save`, async () => {
    for (const status of [200, 429]) {
      const service = new Service();
      const text = await spent[kind]().text();
      service.reply = () => new Response(text, { status, headers: { "x-from": "model" } });
      const f = await question(kind, service);
      await Bun.sleep(150);
      expect(f.answered()).toBe(false);
      expect(service.order).not.toContain("talk");
      f.save();
      const answer = await f.answer;
      expect(service.saved.at(-1)!.toString()).toContain("built");
      expect([answer.status, answer.headers.get("x-from"), await answer.text()]).toEqual([status, "model", text]);
      expect(models(service)).toBe(1);
    }
  }, 15000);

  test(`${kind}: an answer is thrown away when the service is lost before the save, and the next driver begins at the last one`, async () => {
    const service = new Service();
    service.reply = spent[kind];
    const before = await fixture(kind, service);
    before.send("first");
    await until(() => service.order.includes("turn ended"));
    const last = service.conversation;
    service.order.length = 0;
    before.server.stop();
    await before.server.done;
    const f = await question(kind, service);
    const command = f.command();
    await until(() => !!service.end);
    service.lost = true;
    f.save();
    await Bun.sleep(100);
    expect(f.answered()).toBe(false);
    f.server.stop();
    await f.server.done;
    expect(await f.answer.then(r => r.status, () => 0)).not.toBe(200);
    expect(service.conversation).toEqual(last);
    service.lost = false;
    service.notice = "One command may have ended. Do not run it again.";
    const next = await fixture(kind, service);
    expect(last.toString().endsWith(readFileSync(next.native, "utf8"))).toBe(true);
    expect(readFileSync(next.native, "utf8")).not.toContain("built");
    next.send("continue");
    await until(() => next.seen().includes("continue"));
    expect(next.seen()).toContain(service.notice);
    expect(service.place.ran).toHaveLength(1);
    void command;
  }, 15000);

  test(`${kind}: stop during the save gives up the question, and its answer goes nowhere`, async () => {
    const service = new Service();
    const given = Promise.withResolvers<void>();
    const chunk = Buffer.from(await spent[kind]().text());
    service.reply = request => {
      request.signal.addEventListener("abort", () => given.resolve());
      return new Response(new ReadableStream({ start(c) { c.enqueue(chunk); } }));
    };
    const f = await question(kind, service, "run");
    await Bun.sleep(50);
    f.client.send("Interrupt");
    await until(() => f.seen().includes("interrupt"));
    // The program drops its call, which reaches the model though the save still runs.
    f.stop();
    await given.promise;
    await expect(f.answer).rejects.toThrow();
    f.save();
    await until(() => counted(f.events).length > 0);
    expect(counted(f.events)).toEqual([["run", took[kind]]]);
  }, 15000);

  test(`${kind}: an answer to a program that doesn't drop its call is held back after a stop too`, async () => {
    const f = await question(kind);
    f.client.send("Interrupt");
    await until(() => f.seen().includes("interrupt"));
    f.save();
    expect((await f.answer).status).toBe(409);
  }, 15000);

  test(`${kind}: a question that fails is told once what it rests on is saved, and can be asked again`, async () => {
    const service = new Service();
    let calls = 0;
    service.reply = () => calls++ ? spent[kind]() : Response.json({ error: { message: "busy" } }, { status: 529, headers: { "retry-after": "1" } });
    const f = await question(kind, service);
    f.save();
    const answer = await f.answer;
    expect([answer.status, answer.headers.get("retry-after")]).toEqual([529, "1"]);
    expect((await f.request(f.body)).status).toBe(200);
    expect(models(service)).toBe(2);
    // One that never gets there has failed long before the save is through.
    const never = await fixture(kind);
    await never.upstream.stop(true);
    never.service.hold = true;
    never.send("hold");
    await until(() => never.seen().includes("hold"));
    const failed = never.request(kind === "claude" ? { messages: [] } : { input: [] });
    await until(() => !!never.service.through);
    await Bun.sleep(50);
    never.service.hold = false;
    never.service.through!();
    expect((await failed).status).toBe(502);
  }, 15000);

  test(`${kind}: what a thrown-away answer took is counted once, for its own run, even when it ends after that`, async () => {
    for (const late of [false, true]) {
      const service = new Service();
      const given = Promise.withResolvers<void>();
      if (!late) given.resolve();
      service.reply = async () => (await given.promise, spent[kind]());
      service.refused.push("/work/a");
      const f = await question(kind, service, "run");
      f.save();
      expect((await f.answer).status).toBe(409);
      service.refused = [];
      f.client.send({ Send: { text: "finish", run_id: "after", mode: "boundary" } });
      await until(() => f.events.some(e => e.RunEnded?.run_id === "after"));
      if (late) expect(counted(f.events)).toEqual([]);
      given.resolve();
      await until(() => counted(f.events).length > 0);
      await Bun.sleep(50);
      expect(counted(f.events)).toEqual([["run", took[kind]]]);
    }
  }, 15000);

  test(`${kind}: a thrown-away answer that is still coming ends with a stop and with the session`, async () => {
    const chunk = Buffer.from(await spent[kind]().text());
    for (const end of ["stop", "session"]) {
      const service = new Service();
      let ended = false;
      service.reply = request => {
        request.signal.addEventListener("abort", () => ended = true);
        return new Response(new ReadableStream({ start(c) { c.enqueue(chunk); } }));
      };
      service.refused.push("/work/a");
      const f = await question(kind, service, "run");
      f.save();
      expect((await f.answer).status).toBe(409);
      await Bun.sleep(50);
      expect(ended).toBe(false);
      if (end === "stop") f.client.send("Interrupt");
      else f.server.stop();
      await until(() => ended && counted(f.events).length > 0);
      expect(counted(f.events)).toEqual([["run", took[kind]]]);
    }
  }, 15000);
}

test("claude: a model call that beats RunStarted still counts a thrown-away answer and retries a conflict", async () => {
  const service = new Service();
  service.reply = spent.claude;
  service.refused.push("/work/a");
  const f = await fixture("claude", service);
  f.client.send({ Send: { text: "late start try model", run_id: "run", mode: "plain" } });
  await until(() => f.events.some(e => e.RunEnded?.run_id === "run"));
  await until(() => counted(f.events).length > 0);
  expect(counted(f.events)).toEqual([["run", took.claude]]);
  expect(f.seen()).toContain("Read them again: /work/a");
}, 15000);

test("claude: a queued send whose model call beats RunStarted counts its own thrown-away answer and retries a conflict", async () => {
  const service = new Service();
  const allow = Promise.withResolvers<void>();
  service.reply = async () => { await allow.promise; return spent.claude(); };
  const f = await fixture("claude", service);
  const event = f.server.event.bind(f.server);
  f.server.event = e => {
    if ("RunEnded" in e && e.RunEnded.run_id === "first") service.refused.push("/work/a");
    event(e);
  };
  f.client.send({ Send: { text: "try model", run_id: "first", mode: "plain" } });
  await until(() => f.events.some(e => e.RunStarted?.run_id === "first") && models(service) === 1);
  f.client.send({ Send: { text: "late start try model", run_id: "second", mode: "boundary" } });
  await Bun.sleep(50);
  allow.resolve();
  await until(() => f.events.some(e => e.RunEnded?.run_id === "second"));
  await until(() => counted(f.events).length > 0);
  expect(counted(f.events)).toEqual([["second", took.claude]]);
  expect(f.seen()).toContain("Read them again: /work/a");
}, 15000);

for (const how of ["Stop", "Send now"]) test(`${how} marks only the interrupted turn, even when the next Read beats RunStarted`, async () => {
  const f = await fixture("claude");
  const { service, client, events } = f;
  service.reply = spent.claude;
  client.send({ Send: { text: "hold", run_id: "old", mode: "plain" } });
  await until(() => events.some(e => e.RunStarted?.run_id === "old"));
  const command = f.command();
  await until(() => !!service.end);
  const next = { text: "late start try model to Read", run_id: "next" };
  if (how === "Stop") client.send("Interrupt");
  else client.send({ Send: { ...next, mode: "now" } });
  await until(() => !!service.stopped);
  service.hold = true;
  service.stopped!();
  service.end!();
  await command;
  await until(() => service.gates.length > 0);
  expect(service.kills).toEqual([true]);
  if (how === "Stop") {
    expect(service.gates).toEqual([true]);
    service.through!();
    await until(() => events.some(e => e.RunEnded?.run_id === "old"));
    client.send({ Send: { ...next, mode: "plain" } });
  }
  await until(() => service.gates.at(-1) === false);
  expect(events.some(e => e.RunStarted?.run_id === "next")).toBe(false);
  service.hold = false;
  service.through!();
  await until(() => events.some(e => e.RunEnded?.run_id === "next"));
  expect(service.gates.slice(-2)).toEqual([false, false]);
}, 15000);

for (const how of ["Stop", "Send now"]) for (const first of ["old", "new"]) test(`claude: after ${how} the ${first} turn asks first before the old result arrives`, async () => {
  const { client, service, events, seen } = await fixture("claude");
  service.reply = spent.claude;
  client.send({ Send: { text: first === "old" ? "hold late end extra request" : "hold late end", run_id: "old", mode: "plain" } });
  await until(() => events.some(e => e.RunStarted?.run_id === "old"));
  if (how === "Stop") client.send("Interrupt");
  const text = first === "new" ? "late start try model before extra request slow stdout" : "late start try model";
  client.send({ Send: { text, run_id: "next", mode: how === "Stop" ? "plain" : "now" } });
  await until(() => events.some(e => e.RunEnded?.run_id === "next"));
  expect(service.requests.map(r => JSON.parse(r).messages[0].content)).toEqual([text]);
  expect(seen().match(/retry false/g)).toHaveLength(1);
  expect(events.flatMap(e => e.RunEnded ?? [])).toMatchObject([
    { run_id: "old", outcome: how === "Stop" ? "Interrupted" : { Superseded: { by: "next" } } },
    { run_id: "next", outcome: { Completed: { text: "done" } } },
  ]);
}, 15000);

test("claude: Send now counts a discarded answer for the new turn when both turns' stdout is late", async () => {
  const { client, service, events } = await fixture("claude");
  service.reply = spent.claude;
  client.send({ Send: { text: "hold late end", run_id: "old", mode: "plain" } });
  await until(() => events.some(e => e.RunStarted?.run_id === "old"));
  service.refused.push("/work/a");
  client.send({ Send: { text: "late start try model", run_id: "next", mode: "now" } });
  await until(() => events.some(e => e.RunEnded?.run_id === "next"));
  await until(() => counted(events).length > 0);
  expect(counted(events)).toEqual([["next", took.claude]]);
  expect(models(service)).toBe(2); // The question and the conflict warning.
}, 15000);

test("claude: two Send now messages can both overtake the interrupted turns' stdout", async () => {
  const { client, service, events } = await fixture("claude");
  service.reply = spent.claude;
  client.send({ Send: { text: "hold late end", run_id: "old", mode: "plain" } });
  await until(() => events.some(e => e.RunStarted?.run_id === "old"));
  client.send({ Send: { text: "hold late end middle", run_id: "middle", mode: "now" } });
  const text = "late start try model last";
  client.send({ Send: { text, run_id: "last", mode: "now" } });
  await until(() => events.some(e => e.RunEnded?.run_id === "last"));
  expect(events.flatMap(e => e.RunStarted?.run_id ?? [])).toEqual(["old", "middle", "last"]);
  expect(service.requests.map(r => JSON.parse(r).messages[0].content)).toEqual([text]);
}, 15000);

for (const conflict of [false, true]) test(`claude: a superseded Send now cannot ask after the next one arrives${conflict ? " with a file conflict" : ""}`, async () => {
  const { client, service, events, seen } = await fixture("claude");
  service.reply = spent.claude;
  client.send({ Send: { text: "hold late end", run_id: "old", mode: "plain" } });
  await until(() => events.some(e => e.RunStarted?.run_id === "old"));
  if (conflict) service.refused.push("/work/a");
  client.send({ Send: { text: "hold delayed question", run_id: "middle", mode: "now" } });
  await until(() => seen().includes("input middle"));
  const text = "try model last";
  client.send({ Send: { text, run_id: "last", mode: "now" } });
  await until(() => events.some(e => e.RunEnded?.run_id === "last"));
  expect(seen()).toContain("middle 409");
  expect(events.find(e => e.RunEnded?.run_id === "middle")?.RunEnded.outcome).toEqual({ Superseded: { by: "last" } });
  expect(events.some(e => e.Item?.runId === "middle" && e.Item.kind.type === "error")).toBe(false);
  expect(service.requests.map(r => JSON.parse(r).messages[0].content)).toEqual(conflict ? [text, expect.stringContaining("Read them again")] : [text]);
  expect(events.find(e => e.RunEnded?.run_id === "last")?.RunEnded.outcome).toEqual({ Completed: { text: "done" } });
}, 15000);

for (const late of [false, true]) test(`claude: a queued boundary can ask before Send now, with the old result ${late ? "late" : "already read"}`, async () => {
  const { client, service, events } = await fixture("claude");
  service.reply = spent.claude;
  client.send({ Send: { text: late ? "hold late end" : "hold", run_id: "old", mode: "plain" } });
  await until(() => events.some(e => e.RunStarted));
  client.send({ Send: { text: "Review changes", run_id: "queued", mode: "boundary" } });
  await until(() => events.some(e => e.Queued?.run_id === "queued"));
  client.send({ Send: { text: "late start try model next", run_id: "next", mode: "now" } });
  await until(() => events.some(e => e.RunEnded?.run_id === "next"));
  expect(service.requests.map(r => JSON.parse(r).messages[0].content)).toEqual(["Review changes", "late start try model next"]);
  expect(events.filter(e => e.RunEnded?.outcome.Completed).map(e => e.RunEnded.run_id)).toEqual(["queued", "next"]);
}, 15000);

for (const how of ["Stop", "Send now", "Send now with conflict"]) test(`claude: a title request cannot take a short message after ${how}`, async () => {
  const { client, service, events, seen } = await fixture("claude");
  service.reply = spent.claude;
  client.send({ Send: { text: "hold title", run_id: "old", mode: "plain" } });
  await until(() => events.some(e => e.RunStarted?.run_id === "old"));
  if (how === "Stop") {
    // Even an exact match for a send awaiting withdrawal must be refused.
    client.send({ Send: { text: "Generate a short title", run_id: "queued", mode: "boundary" } });
    await until(() => events.some(e => e.Queued?.run_id === "queued"));
    client.send("Interrupt");
  }
  const conflict = how === "Send now with conflict";
  if (conflict) service.refused.push("/work/a");
  client.send({ Send: { text: "short", run_id: "next", mode: how === "Stop" ? "plain" : "now" } });
  await until(() => events.some(e => e.RunEnded?.run_id === "next"));
  expect(seen()).toContain("before end 409");
  expect(service.requests.map(r => JSON.parse(r).messages[0].content)).toEqual(conflict ? ["short", expect.stringContaining("Read them again")] : ["short"]);
}, 15000);

test("claude: a reminder beside a tool result cannot hold up Send now for no", async () => {
  const { client, service, events, seen } = await fixture("claude");
  service.reply = spent.claude;
  client.send({ Send: { text: "hold reminder", run_id: "old", mode: "plain" } });
  await until(() => events.some(e => e.RunStarted));
  client.send({ Send: { text: "no", run_id: "next", mode: "now" } });
  await until(() => events.some(e => e.RunEnded?.run_id === "next"));
  expect(seen()).toContain("reminder 409");
  expect(service.requests.map(r => JSON.parse(r).messages[0].content)).toEqual(["no"]);
}, 15000);

for (const how of ["Stop", "Send now"]) for (const waiting of [false, true]) test(`claude: ${how} ${waiting ? "while the request waits" : "before the request arrives"} cancels the turn without a 409 error item`, async () => {
  const { client, service, events, seen } = await fixture("claude");
  service.reply = spent.claude;
  client.send({ Send: { text: "hold late end", run_id: "old", mode: "plain" } });
  await until(() => events.some(e => e.RunStarted?.run_id === "old"));
  const text = "late start try model slow stdout";
  client.send({ Send: { text, run_id: "waiting", mode: "now" } });
  if (waiting) {
    await until(() => seen().includes(text));
    await Bun.sleep(100);
  }
  if (how === "Stop") client.send("Interrupt");
  else client.send({ Send: { text: "late start try model final", run_id: "final", mode: "now" } });
  await until(() => events.some(e => e.RunEnded?.run_id === (how === "Stop" ? "waiting" : "final")));
  expect(events.find(e => e.RunEnded?.run_id === "waiting")?.RunEnded.outcome).toEqual(how === "Stop" ? "Interrupted" : { Superseded: { by: "final" } });
  expect(events.some(e => e.Item?.kind.type === "error")).toBe(false);
  expect(service.requests.map(r => JSON.parse(r).messages[0].content)).toEqual(how === "Stop" ? [] : ["late start try model final"]);
}, 15000);

for (const how of ["Stop", "Send now"]) test(`claude: ${how} cancels both messages when Joined trails the model request`, async () => {
  const { client, service, events } = await fixture("claude");
  service.reply = spent.claude;
  client.send({ Send: { text: "hold for joined send", run_id: "old", mode: "plain" } });
  await until(() => events.some(e => e.RunStarted?.run_id === "old"));
  client.send({ Send: { text: "join this send late join", run_id: "next", mode: "now" } });
  await until(() => events.some(e => e.SendNow?.outcome === "delivering"));
  await Bun.sleep(30);
  if (how === "Stop") client.send("Interrupt");
  else client.send({ Send: { text: "finish", run_id: "final", mode: "now" } });
  await until(() => events.some(e => e.RunEnded?.run_id === "next"));
  const outcome = how === "Stop" ? "Interrupted" : { Superseded: { by: "final" } };
  for (const id of ["old", "next"]) expect(events.find(e => e.RunEnded?.run_id === id)?.RunEnded.outcome).toEqual(outcome);
  expect(events.some(e => e.Item?.kind.type === "error")).toBe(false);
  expect(service.requests).toEqual([]);
}, 15000);

test("Stop marks a model gate already waiting for files, including its replay on reconnect", async () => {
  const f = await question("claude");
  f.client.send("Interrupt");
  await until(() => f.seen().includes("interrupt"));
  f.service.connect(f.host);
  expect(f.service.gates).toEqual([false, true, true]);
  f.save();
  expect((await f.answer).status).toBe(409);
  await until(() => f.events.some(e => e.RunEnded));
  expect(f.service.gates.at(-1)).toBe(true);
}, 15000);

for (const conflict of [false, true]) for (const how of ["Stop", "Send now"]) test(`claude: a local 409 after ${how} cancels the ${conflict ? "conflict warning" : "turn"} without an API error`, async () => {
  const f = await fixture("claude");
  f.service.hold = true;
  f.service.reply = spent.claude;
  f.client.send({ Send: { text: conflict ? "finish" : "hold for joined send try model", run_id: "old", mode: "plain" } });
  await until(() => !!f.service.through && f.events.some(e => e.RunStarted));
  if (conflict) {
    f.service.refused.push("/work/a");
    const first = f.service.through!;
    first();
    await until(() => f.service.through !== first && models(f.service) === 1);
  }
  if (how === "Stop") f.client.send("Interrupt");
  else f.client.send({ Send: { text: "finish", run_id: "next", mode: "now" } });
  await until(() => f.service.gates.includes(true));
  f.service.hold = false;
  f.service.through!();
  await until(() => f.events.some(e => e.RunEnded?.run_id === "old"));
  if (!conflict) expect(f.seen()).toContain("retry false");
  expect(f.events.some(e => e.Item?.kind.type === "error")).toBe(false);
  expect(f.events.find(e => e.RunEnded)?.RunEnded.outcome).toEqual(how === "Stop" ? "Interrupted" : { Superseded: { by: "next" } });
}, 15000);

for (const text of ["join this send", "join this send late join"]) test(`claude: Send now joined to the current turn still waits for the files and answers both messages (${text})`, async () => {
  const f = await fixture("claude");
  f.service.reply = spent.claude;
  f.client.send({ Send: { text: "hold for joined send", run_id: "old", mode: "plain" } });
  await until(() => f.events.some(e => e.RunStarted?.run_id === "old"));
  f.client.send({ Send: { text, run_id: "next", mode: "now" } });
  await until(() => f.events.some(e => e.RunEnded?.run_id === "next"));
  expect(f.events.some(e => e.Joined?.run_id === "next")).toBe(true);
  expect(f.events.some(e => e.SendNow?.outcome === "delivering")).toBe(true);
  expect(models(f.service)).toBe(1);
  expect(f.service.gates).toEqual([false, false]);
  expect(f.events.flatMap(e => e.RunEnded ?? [])).toMatchObject([
    { run_id: "old", outcome: { Completed: { text: "done" } } },
    { run_id: "next", outcome: { Completed: { text: "done" } } },
  ]);
}, 15000);

test("claude: an interrupted background request does not cancel an edit warning after Send now joins", async () => {
  const f = await fixture("claude");
  const { service, client, events } = f;
  service.reply = spent.claude;
  service.hold = true;
  client.send({ Send: { text: "hold for joined send", run_id: "old", mode: "plain" } });
  await until(() => events.some(e => e.RunStarted?.run_id === "old"));
  const background = f.request({ messages: [{ role: "user", content: "title" }] });
  await until(() => !!service.through);
  client.send({ Send: { text: "join this send", run_id: "next", mode: "now" } });
  await until(() => service.gates.includes(true));
  service.through!();
  expect((await background).status).toBe(409);
  await until(() => events.some(e => e.Joined?.run_id === "next") && service.gates.length === 3);
  service.refused.push("/work/a");
  service.hold = false;
  service.through!();
  await until(() => events.some(e => e.RunEnded?.run_id === "old"));
  expect(f.seen()).toContain("Read them again: /work/a");
  expect(events.find(e => e.RunEnded?.run_id === "old")?.RunEnded.outcome).toEqual({ Completed: { text: "done" } });
}, 15000);

for (const how of ["Stop", "Send now"]) test(`claude: ${how} during the first edit check before RunStarted marks only the old run`, async () => {
  const service = new Service();
  service.hold = true;
  service.reply = spent.claude;
  if (how === "Stop") service.refused.push("/work/a");
  const f = await fixture("claude", service);
  f.client.send({ Send: { text: "late start try model", run_id: "run", mode: "plain" } });
  await until(() => !!service.through && models(service) === 1);
  if (how === "Stop") f.client.send("Interrupt");
  else f.client.send({ Send: { text: "finish", run_id: "next", mode: "now" } });
  await until(() => service.gates.length === 2);
  service.hold = false;
  service.through!();
  await until(() => f.events.some(e => e.RunEnded?.run_id === "run"));
  expect(f.seen()).not.toContain("Read them again:");
  expect(models(service)).toBe(1);
  if (how === "Send now") await until(() => f.events.some(e => e.RunEnded?.run_id === "next"));
  // A superseded run hands off to the replacement without a separate end-of-run edit check.
  expect(f.events.find(e => e.RunEnded?.run_id === "run")?.RunEnded.outcome).toEqual(how === "Stop" ? "Interrupted" : { Superseded: { by: "next" } });
  expect(service.gates).toEqual(how === "Stop" ? [false, true, true] : [false, true, false]);
}, 15000);

test("claude: shutdown before RunStarted after a later Send now still counts the first run", async () => {
  const service = new Service();
  service.reply = spent.claude;
  service.hold = true;
  const f = await fixture("claude", service);
  f.client.send({ Send: { text: "late start try model", run_id: "first", mode: "plain" } });
  await until(() => !!service.through && models(service) === 1);
  f.client.send({ Send: { text: "finish", run_id: "second", mode: "now" } });
  await Bun.sleep(50);
  f.client.send({ Shutdown: { grace: { secs: 2, nanos: 0 } } });
  await Bun.sleep(50);
  service.hold = false;
  service.through!();
  await until(() => counted(f.events).length > 0);
  expect(counted(f.events)).toEqual([["first", took.claude]]);
}, 15000);

test("a thrown-away answer is counted at the price of a long request, and without Google's cached tokens in its input", async () => {
  const usage = [
    [{ type: "response.completed", response: { usage: { input_tokens: 300_000, output_tokens: 40 } } }, { inputTokens: 300_000, longInputTokens: 300_000, longOutputTokens: 40 }],
    [{ usageMetadata: { promptTokenCount: 14, cachedContentTokenCount: 7, candidatesTokenCount: 30, thoughtsTokenCount: 10 } }, { inputTokens: 7, cacheReadTokens: 7, runOutputTokens: 40 }],
  ] as const;
  for (const [event, extra] of usage) {
    const service = new Service();
    service.reply = () => said(event);
    service.refused.push("/work/a");
    const f = await question("codex", service, "run", "gpt-6.3-astra");
    f.save();
    await until(() => counted(f.events).length > 0);
    expect(counted(f.events)).toMatchObject([["run", extra]]);
  }
});

test("a message given again stops nothing and is read once", async () => {
  const f = await fixture("claude");
  const again = () => f.client.send({ Send: { text: "hold", run_id: "again", mode: "now" } });
  again();
  await until(() => f.seen().includes("hold"));
  void f.command();
  await until(() => !!f.service.end);
  again();
  f.send("hold steering", "boundary");
  await until(() => f.seen().includes("steering"));
  expect(f.service.stopped).toBeUndefined();
  f.client.send("Interrupt");
  await until(() => !!f.service.stopped);
  f.service.stopped!();
  f.service.end!();
}, 15000);

for (const kind of ["claude", "codex", "grok", "antigravity", "opencode"] as const) {
  test(`${kind}: a refused grep is an error even where exit 1 means no matches`, async () => {
    const f = await fixture(kind);
    f.service.refused.push("/work/one");
    const result = await f.command(["bash", "-c", "cd ~ && grep -c 7 /work/one"]);
    expect(result.output).toContain("Command not run: edit conflict /work/one");
    expect(result.code).toBe(125);
    expect(f.service.place.ran).toHaveLength(0);
  });
}

test("a lost command still reports an unknown outcome with exit 1", async () => {
  const f = await fixture("claude");
  const command = f.command();
  await until(() => !!f.service.end);
  f.service.place.running(f.service.place.ran[0]!).exit({ how: "unknown" });
  f.service.end!();
  expect(await command).toEqual({ code: 1, output: "Command outcome unknown, not run again. Check what changed first.\n" });
});

test("a conflicting edit prevents a command and reaches the program even when no command follows", async () => {
  const f = await fixture("claude");
  f.service.refused.push("/work/one");
  const result = await f.command();
  expect(result.code).toBe(125);
  expect(result.output).toContain("/work/one");
  expect(f.service.place.ran).toHaveLength(0);
  f.service.refused.push("/work/two");
  const run_id = crypto.randomUUID();
  f.client.send({ Send: { text: "finish", run_id, mode: "plain" } });
  await until(() => f.seen().includes("/work/two"));
  await until(() => f.service.order.includes("turn ended"));
  expect(f.service.order.filter(m => m === "turn ended")).toHaveLength(1);
  expect(f.service.order.filter(m => m === "model")).toHaveLength(1);
  expect(f.service.conversation.toString()).toContain("/work/two");
  expect(new Set(f.seen().match(/^input .+$/gm)).size).toBe(2);
  expect(f.events.flatMap(e => e.RunEnded ?? [])).toMatchObject([{ run_id, outcome: { Completed: { text: "done" } } }]);
}, 15000);

test("the model's command is for placement only, including quotes inside Claude's shell wrapper", async () => {
  const { program } = await fixture("claude");
  const input = "rg -n 'some text' src | head";
  for (const escape of ["'\\''", "'\"'\"'"]) {
    const script = `source /tmp/wrap && \\builtin shopt -u extglob && eval '${input.replaceAll("'", escape)}' < /dev/null && pwd -P >| /tmp/claude-6821-cwd`;
    const argv = ["/bin/bash", "-c", script];
    expect(program.command(argv)).toEqual({ command: input });
    expect(argv[2]).toBe(script);
  }
  expect(program.command(["bash", "script.sh"])).toEqual({ command: "" });
  expect(program.command(["/bin/sh", "-c", 'exec "$@"', "tool-server", "test-tools"])).toEqual({ by: "program" });
  expect(program.command(["git", "status"])).toEqual({ by: "program" });
});

// What Claude Code hands a managed agent's shell, word for word, with COMMAND where the model's text is: 2.1.358 with no
// saved login shell, and 2.1.355 with one (its folders' names shortened).
const WRAPPED = { login: ["-c", "-l"], saved: ["-c"] };
test.each(Object.entries(WRAPPED))("the model's command is found in what Claude Code hands its shell (%s)", async (name, flags) => {
  const { program } = await fixture("claude");
  const script = (await Bun.file(new URL(`fixtures/claude_shell/${name}.txt`, import.meta.url)).text()).trimEnd();
  const argv = (words: string) => ["/usr/bin/bash", ...flags, script.replace("COMMAND", () => words)];
  const quoted = (text: string) => `'${text.replaceAll("'", `'"'"'`)}'`;
  for (const text of [
    "tr '\\0' '\\n' < /proc/$$/cmdline; echo; whoami; hostname", "ls -l /tmp | head -3; hostname", "rg -n \"it's\" src # don't",
    "cat <<'EOF' > a.txt\n&& eval 'make' && pwd -P >| /tmp/x-cwd\nEOF", "eval \"$(cat run)\" && pwd", "ls",
  ]) {
    expect(program.command(argv(quoted(text)))).toEqual({ command: text });
    expect(program.command(argv(`${quoted(text)} < /dev/null`))).toEqual({ command: text });
  }
  expect(program.command(argv("ls"))).toEqual({ command: "ls" });
  // One that it can't tell for sure has no text, and goes to the computer.
  expect(program.command(argv('"$__text"'))).toEqual({ command: "" });
  expect(program.command(argv("$'make'"))).toEqual({ command: "" });
});

test("a wrapper of Claude Code's that isn't known has no command, and its saving of the login shell is its own", async () => {
  const { program } = await fixture("claude");
  expect(program.command(["bash", "-c", "source /tmp/wrap && \\builtin shopt -u extglob && run 'ls' && pwd -P >| /tmp/claude-6821-cwd"])).toEqual({ command: "" });
  expect(program.command(["bash", "-c", "source /tmp/wrap && \\builtin shopt -u extglob && eval 'ls' && note >| /tmp/claude-6821-cwd"])).toEqual({ command: "" });
  // A hook of the repository's that only looks like one: all of it counts, not a part.
  for (const hook of ["eval 'cd app' && docker build \"$(pwd)\"", "eval 'cd app' && pwd >.cwd&&make", "docker compose up -d && eval 'cd app' && pwd > .cwd",
    "docker compose up -d && eval 'cd app' && pwd > ./claude-build-cwd", "docker compose up -d && eval 'cd app' && pwd > ./claude-1234-cwd", "docker compose up -d && eval 'cd app' && pwd > /tmp/claude-build-cwd",
    "docker compose up -d && eval 'cd app' && pwd > /work/claude-1234-cwd", "docker compose up -d && eval 'cd app' && pwd > /tmp/claude-1234-cwd"])
    for (const flags of [["-c"], ["-c", "-l"]]) expect(program.command(["/bin/bash", ...flags, hook])).toEqual({ command: hook });
  expect(program.command(["bash", "-c", "./hook.sh one"])).toEqual({ command: "./hook.sh one" });
  const saving = "SNAPSHOT_FILE=/home/fleetd/.claude/shell-snapshots/snapshot-bash-1.sh\n      printf 'eval %q > /dev/null 2>&1\\n' \"$(declare -f \"$func\")\" >> \"$SNAPSHOT_FILE\"";
  for (const flags of [["-c", "-l"], ["-c"], ["-lc"]]) expect(program.command(["/bin/bash", ...flags, saving])).toEqual({ by: "program" });
});

// What a program hands its shell for itself, as the machine image's check saw it.
test("the shell's variables Claude Code reads around its first command are its own, and a hook around the same words isn't", async () => {
  const { program } = await fixture("claude");
  const check = (await Bun.file(new URL("fixtures/claude_shell/saved.txt", import.meta.url)).text()).match(/\{ 'eval' 'case .*? 2>\/dev\/null \|\| :; \} && /)![0];
  expect(program.command(["/usr/bin/bash", "-c", `${check}env`])).toEqual({ by: "program" });
  for (const script of [`${check}env && ./hook.sh`, `${check}./env`, `${check}make && env`, "env", "{ 'eval' 'make' 2>/dev/null || :; } && env"])
    expect(program.command(["/usr/bin/bash", "-c", script])).toEqual({ command: script });
});

test("Grok Build's saving of the login shell is its own, and a command that only names it isn't", async () => {
  const { program } = await fixture("grok");
  const saving = "#!/usr/bin/env bash\n\n# Usage:\n#   source dump_bash_state.bash\n\ndump_bash_state() {\n  set -euo pipefail\n}\n builtin printf '__CURSOR_STATE_MARKER__\\n'; dump_bash_state";
  expect(program.command(["/usr/bin/bash", "-O", "extglob", "-ilc", saving])).toEqual({ by: "program" });
  for (const text of ["dump_bash_state", `${saving}\nmake`]) expect(program.command(["/usr/bin/bash", "-c", text])).toEqual({ command: text });
});

test("the chat and model wait for the same edit gate, and a refused edit is reported once", async () => {
  const f = await fixture("claude");
  const statuses = () => f.events.filter(e => e.Item?.kind.type === "file_change").map(e => e.Item.status);
  f.service.hold = true;
  f.service.refused.push("/work/a");
  const run_id = crypto.randomUUID();
  f.client.send({ Send: { text: "hold edit, try model", run_id, mode: "plain" } });
  await until(() => !!f.service.through && statuses().length > 0 && models(f.service) > 0);
  expect(statuses()).toEqual(["running"]);
  expect(models(f.service)).toBe(1);
  const first = f.service.through!;
  first();
  await until(() => f.service.through !== first);
  expect(statuses()).toEqual(["running", "failed"]);
  expect(f.service.order).not.toContain("talk");
  expect(f.events.some(e => e.RunEnded)).toBe(false);
  expect(f.service.refused).toEqual(["/work/a"]);
  f.service.hold = false;
  f.service.through!();
  await until(() => f.events.some(e => e.RunEnded));
  expect(f.seen().match(/Read them again/g)).toHaveLength(1);
  expect(new Set(f.seen().match(/^input .+$/gm)).size).toBe(2);
  expect(f.events.flatMap(e => e.RunStarted ?? [])).toEqual([{ run_id }]);
  expect(f.seen()).toContain("retry false");
  // The answer to the first question was thrown away.
  expect(models(f.service)).toBe(2);
  expect(f.service.order.filter(m => m === "turn ended")).toHaveLength(1);
  expect(f.events.flatMap(e => e.RunEnded ?? [])).toMatchObject([{ run_id, outcome: { Completed: { text: "done" } } }]);
}, 15000);

test("restoring a private log never writes outside the program home or through a link left behind", async () => {
  const dir = mkdtempSync(join(tmpdir(), "restore-"));
  const home = join(dir, "home");
  mkdirSync(home);
  try {
    const other = join(dir, "other");
    writeFileSync(other, "original");
    symlinkSync(dir, join(home, "linked"));
    symlinkSync(other, join(home, "log"));
    for (const path of ["../other", other, "linked/other", "linked/new/file"]) {
      await expect(put(home, path, "replaced")).rejects.toThrow();
    }
    await put(home, "log", "restored");
    expect(readFileSync(join(home, "log"), "utf8")).toBe("restored");
    expect(readFileSync(other, "utf8")).toBe("original");
    expect(existsSync(join(dir, "new"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the command box checks executable hooks from the repository root without running them", () => {
  const dir = mkdtempSync(join(tmpdir(), "hooks-"));
  const run = (argv: string[], cwd = dir) => {
    const child = Bun.spawnSync(argv, { cwd, env: { PATH: "/usr/bin:/bin", HOME: dir } });
    expect(child.exitCode).toBe(0);
    return child.stdout.toString();
  };
  try {
    run(["git", "init", "-q"]);
    run(["git", "config", "core.hooksPath", ".hooks"]);
    mkdirSync(join(dir, "src"));
    mkdirSync(join(dir, ".hooks"));
    writeFileSync(join(dir, ".hooks", "pre-push"), "#!/bin/sh\ntouch ran", { mode: 0o700 });
    writeFileSync(join(dir, ".hooks", "pre-commit"), "#!/bin/sh\ntouch ran", { mode: 0o600 });
    const hooked = () => repoHooks(run(["/bin/sh", "-c", checkHooks], join(dir, "src")));
    expect(hooked()).toBeUndefined();
    chmodSync(join(dir, ".hooks", "pre-push"), 0o600);
    expect(hooked()).toEqual([]);
    expect(existsSync(join(dir, "ran"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fleetd's own hooks don't count, the repo's beneath them do, and so does any that isn't word for word fleetd's", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hooks-")));
  const run = (...argv: string[]) => {
    const child = Bun.spawnSync(argv, { cwd: dir, env: { PATH: "/usr/bin:/bin", HOME: dir } });
    expect(child.exitCode).toBe(0);
    return child.stdout.toString();
  };
  // The command box, whose home is `dir` here.
  const command = { command: (argv: string[]) => ["/bin/sh", "-c", `test "$HOME" = "${HOME_IN_BOX}" && cd "${dir}" && HOME="${dir}" exec "$@"`, "box", ...argv] };
  const hooked = () => differs({ command }, dir, "git checkout -b topic && git commit -m update");
  const write = (path: string, text = "#!/bin/sh\ntouch ran\n") => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { mode: 0o755 });
  };
  try {
    run("git", "init", "-q");
    const git = join(dir, ".git");
    const trailer = trailerFiles(git, "T12", []);
    const gate = gateFiles(git, []);
    const files = [...trailer.files, ...gate.files, gate.config];
    for (const f of files) write(f.path, f.text);
    run("git", "config", "extensions.worktreeConfig", "true");
    run("git", "config", "--worktree", "core.hooksPath", trailer.dir);
    expect(await hooked()).toEqual([]);

    // What the repo's code changes in fleetd's folders, or puts there.
    for (const f of files) {
      write(f.path, `${f.text}touch ran\n`);
      expect(await hooked()).toBeUndefined();
      write(f.path, f.text);
    }
    const added = join(trailer.dir, "reference-transaction");
    write(added);
    expect(await hooked()).toBeUndefined();
    rmSync(added);
    // The same files under the same name, but in a folder of the repo's.
    run("git", "config", "--worktree", "core.hooksPath", join(dir, "fleetd-hooks"));
    for (const f of trailer.files) write(f.path.replace(trailer.dir, join(dir, "fleetd-hooks")), f.text);
    expect(await hooked()).toBeUndefined();
    run("git", "config", "--worktree", "core.hooksPath", trailer.dir);
    expect(await hooked()).toEqual([]);

    // The repo's own, beneath fleetd's: whichever it is, no git action that runs hooks stays, as one line can have several.
    for (const name of ["commit-msg", "post-checkout", "post-merge", "post-rewrite"]) {
      write(join(git, "hooks", name));
      expect(await hooked()).toBeUndefined();
      rmSync(join(git, "hooks", name));
    }
    expect(await hooked()).toEqual([]);
    write(join(dir, ".team", "pre-commit"));
    run("git", "config", "--global", "core.hooksPath", "~/.team");
    expect(await hooked()).toBeUndefined();
    write(join(dir, ".husky", "pre-push"));
    run("git", "config", "core.hooksPath", ".husky");
    expect(await hooked()).toBeUndefined();
    run("git", "config", "core.hooksPath", ".none");
    expect(await hooked()).toEqual([]);
    expect(existsSync(join(dir, "ran"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a link that leads out of the folders kept in step, and a repository with a filter, are found in the box", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "links-")));
  const tools = realpathSync(mkdtempSync(join(homedir(), "tools-")));
  const work = "/home/fleetd/work/a1", programs = new Set([...COMMAND_PROGRAMS, ...COMMAND_BUILTINS]);
  const saved = "/home/fleetd/.claude/projects/-work/one/tool-results";
  // The command box, whose working folder is `dir` here: its paths go in and come out under their names there.
  const command = { command: (argv: string[]) => ["/bin/bash", "-c", `cd "${dir}"; a=("\${@//"${work}"/"${dir}"}"); PATH=/usr/bin:/bin "\${a[@]}" | sed "s|^${dir}|${work}|"; exit "\${PIPESTATUS[0]}"`, "box", ...argv.map(arg => arg.replaceAll(saved, work))] };
  const place = async (text: string) => {
    const hooked = await differs({ command }, work, text);
    return commandPlace(text, programs, new Set(hooked ?? ["commit"]), false, work);
  };
  const git = (...argv: string[]) => expect(Bun.spawnSync(["git", ...argv], { cwd: dir, env: { PATH: "/usr/bin:/bin", HOME: dir } }).exitCode).toBe(0);
  try {
    mkdirSync(join(dir, "docs", "deep"), { recursive: true });
    for (const name of ["a.txt", "docs/b.txt", "package.json"]) writeFileSync(join(dir, name), "{}");
    writeFileSync(join(tools, "file.txt"), "tool");
    symlinkSync(join(tools, "file.txt"), join(dir, "current.txt"));
    symlinkSync(tools, join(dir, "tools"));
    symlinkSync("../../tools", join(dir, "docs", "deep", "on"));
    symlinkSync("docs/b.txt", join(dir, "inside.txt"));
    symlinkSync("/dev/null", join(dir, "none"));
    // A folder of a team's packages, one linked in, and a link whose `..` isn't the folder it lies in.
    mkdirSync(join(dir, "node_modules", "@team", "own"), { recursive: true });
    symlinkSync(tools, join(dir, "node_modules", "@team", "tool"));
    mkdirSync(join(tools, "bin"));
    symlinkSync(join(tools, "bin"), join(dir, "docs", "bin"));
    git("init", "-q");
    for (const text of [
      `cd ~ && grep -c 7 ${saved}/current.txt`, "cat current.txt", "cat 'current.txt'", `cat ${work}/current.txt`, "cat tools/file.txt", "ls tools/", "cd docs && cat ../current.txt", "cd tools && ls", "cat docs/deep/on/file.txt", "cat *.txt", "cat {a,current}.txt", "wc -l docs/*/on/*",
      "for f in *.txt; do cat $f; done", "f=current.txt; cat $f", `cat "$PWD/current.txt"`, 'cat "$(pwd)/current.txt"', 'cd "$(git rev-parse --show-toplevel)" && cat current.txt', 'cd docs; root=$(git rev-parse --show-toplevel); cat "$root/current.txt"',
      "d=docs/deep; cat $d/on/file.txt", 'd=docs/deep; echo "$(cat ${d}/on/file.txt)"', "for d in docs docs/deep; do cat $d/on/file.txt; done", `d=${work}/docs; cd $d && cat deep/on/file.txt`, "x=$PWD; cd docs; cat $x/current.txt", 'cd docs && echo "$(cat deep/on/file.txt)"', 'echo x > "$PWD/tools/new.txt"', "ls | while read d; do cat $d/file.txt; done", "[ -f current.txt ] && echo yes", "grep -c x < current.txt", "echo x > tools/new", "node -p 'require(\"fs\").readFileSync(\"current.txt\", \"utf8\")'", "python3 -c 'print(open(\"tools/file.txt\").read())'", "git -C tools status", "cat missing current.txt",
      "cat node_modules/@team/tool/file.txt", "f=node_modules/@team/tool; cat $f/file.txt", "sort --output=node_modules/@team/tool/x a.txt", "cat <node_modules/@team/tool/file.txt", "cat docs/bin/../file.txt", "cd docs && cat ./bin/../file.txt",
    ]) expect(await place(text), text).toBe("computer");
    const same = [`cd ~ && grep -c 7 ${saved}/inside.txt`, "cat a.txt", 'cat "$PWD/a.txt"', "d=docs; cat $d/b.txt", 'cd "$(git rev-parse --show-toplevel)/docs" && cat b.txt', "for f in a.txt docs/b.txt; do wc -l $f; done", "cat inside.txt", "cat docs/*.txt", "cat docs/{b,c}.txt", "cat node_modules/@team/own/package.json", "cat docs/deep/../b.txt", "git show HEAD:docs/b.txt", "cat missing.txt", "ls", "ls -la", "cat none", "echo current.txt", "grep -rn current.txt docs", "git status", "git add -A && git commit -qm current.txt", "cd docs && git log --oneline -3"];
    for (const text of same) expect(await place(text), text).toBe("box");

    // The names git knows need no program, others do, wherever in the repository they are.
    writeFileSync(join(dir, ".gitattributes"), "* text=auto\n*.py diff=python\n*.lock -diff merge=union\n");
    expect(await place("git status")).toBe("box");
    for (const [path, line] of [[".gitattributes", "*.psd filter=lfs diff=lfs merge=lfs -text"], ["docs/.gitattributes", "*.png diff=exif"], [".git/info/attributes", "*.json merge=ours"]] as const) {
      const before = existsSync(join(dir, path)) ? readFileSync(join(dir, path), "utf8") : "";
      writeFileSync(join(dir, path), `${before}${line}\n`);
      git("add", "-A");
      for (const text of ["git status", "git diff HEAD~1", "cd docs && git add b.txt", `cd /tmp && git -C ${work} show`]) expect(await place(text), `${path}: ${text}`).toBe("computer");
      expect(await place("cat a.txt")).toBe("box");
      writeFileSync(join(dir, path), before);
    }
    expect(await place("git status")).toBe("box");
    // Git goes by one that was just written, before it is added.
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "assets", ".gitattributes"), "*.dat filter=lfs diff=lfs merge=lfs -text\n");
    expect(await place("git add -A")).toBe("computer");
    rmSync(join(dir, "assets"), { recursive: true });
    expect(await place("echo '*.dat filter=lfs' > .gitattributes && git add -A")).toBe("computer");
    expect(await place("git add -A")).toBe("box");

    // What only the shell knows, as a word of its own. It can look like a pattern, so no link leads out here.
    for (const name of ["current.txt", "tools", "docs/deep/on"]) rmSync(join(dir, name));
    for (const text of ["git status; echo $?", "grep -q x a.txt; rc=$?; echo $rc", "[ $? -eq 0 ] && echo ok", "cat a.txt || exit $?", "echo x > $TMPDIR/out.$$", "if [ $# -gt 0 ]; then echo y; fi", 'cat "$@" $* ${?} $1', "echo $! $-"]) expect(await place(text), text).toBe("box");
  } finally {
    for (const one of [dir, tools]) rmSync(one, { recursive: true, force: true });
  }
}, 60_000);

test("a shell lost with its program leaves the command running for recovery", async () => {
  const f = await fixture("claude");
  f.send("hold");
  await until(() => f.seen().includes("hold"));
  void f.command();
  await until(() => !!f.service.end);
  f.send("crash", "boundary");
  await until(() => f.events.some(e => e.Exited));
  await f.closeShell();
  expect(f.service.order).not.toContain("signal");
  f.service.place.running(f.service.place.ran[0]!).exit(0);
  f.service.end!();
}, 15000);

test("Claude account requests keep their bearer and beta headers through the model door", async () => {
  const f = await fixture("claude", new Service(), "account");
  f.send("hold");
  await until(() => f.seen().includes("hold"));
  expect((await f.request({}, "wrong")).status).toBe(403);
  const response = await f.request({ messages: [] });
  expect(response.status).toBe(200);
  expect(f.service.order.filter(m => m === "model")).toHaveLength(1);
  await response.body?.cancel();
}, 15000);

test("signed-out Claude starts without an invented key and the door lets no request out", async () => {
  const f = await fixture("claude", new Service(), "none");
  expect((await f.request({})).status).toBe(403);
  expect(f.service.order).not.toContain("model");
});

test("a missing tool result still prevents a checkpoint when Codex reports a failed turn", async () => {
  const f = await fixture("codex");
  f.send("hold");
  await until(() => f.seen().includes("hold"));
  const body = { input: [{ type: "function_call_output", call_id: "missing" }] };
  expect((await f.request(body)).status).toBe(502);
  f.send("failure", "boundary");
  await until(() => f.events.some(e => e.RunEnded?.outcome.Failed));
  expect(f.service.order).not.toContain("talk");
}, 15000);

test("Codex keeps the same turn through a steer and a queued withdrawal", async () => {
  const f = await fixture("codex");
  f.send("hold");
  await until(() => f.seen().includes("hold"));
  f.send("hold steer", "boundary");
  await until(() => f.events.some(e => e.RunEnded?.outcome.Superseded));
  f.client.send({ Send: { run_id: "queued", mode: "plain", text: "waiting" } });
  f.client.send({ Withdraw: { run_id: "queued" } });
  await until(() => f.events.some(e => e.RunEnded?.run_id === "queued"));
  expect(f.service.order).not.toContain("turn ended");
  f.send("finish", "boundary");
  await until(() => f.service.order.includes("turn ended"));
  expect(f.service.order.filter(e => e === "turn ended")).toHaveLength(1);
}, 15000);

test("a multi-file patch fails as a whole when its second path is refused", async () => {
  const f = await fixture("codex");
  f.send("hold patch");
  // The host queues the patch until the next model request. The following item on the same
  // stream proves it has read the patch. The input log is written before either item is sent.
  await until(() => f.events.some(e => e.Item?.id.endsWith(":after-patch")));
  expect(f.seen()).toContain("hold patch");
  f.service.refused.push("/work/b");
  expect((await f.request({ input: [] })).status).toBe(409);
  await until(() => f.events.some(e => e.Item?.id === "patch"));
  expect(f.events.find(e => e.Item?.id === "patch")!.Item.status).toBe("failed");
}, 15000);

test("an interrupt leaves a conflict pending without restarting the run", async () => {
  const f = await fixture("claude");
  f.send("hold");
  await until(() => f.seen().includes("hold"));
  f.service.refused.push("/work/a");
  f.client.send("Interrupt");
  await until(() => f.events.some(e => e.RunEnded));
  expect(f.events.find(e => e.RunEnded)!.RunEnded.outcome).toBe("Interrupted");
  expect(f.seen()).not.toContain("Read them again");
  expect(f.service.order).not.toContain("talk");
}, 15000);

test("a failed Codex turn before the first log leaves the host usable", async () => {
  const f = await fixture("codex");
  f.send("failure before log");
  await until(() => f.events.some(e => e.RunEnded?.outcome.Failed));
  expect(f.service.order).not.toContain("talk");
  f.send("finish");
  await until(() => f.service.order.includes("turn ended"));
}, 15000);

test("a thinking item does not make a model retry unsafe", async () => {
  const f = await fixture("claude");
  f.send("hold thinking retry");
  await until(() => f.events.some(e => e.Item?.kind.toolName === "Thinking"));
  const response = await f.request({ messages: [{ role: "user", content: JSON.stringify("hold thinking retry") }] });
  expect(response.status).toBe(200);
  await response.body?.cancel();
}, 15000);

test("shutdown with a disconnected tool server can still stop the host", async () => {
  const f = await fixture("claude");
  f.send("hold");
  await until(() => f.seen().includes("hold"));
  void f.command(["/bin/sh", "-c", 'exec "$@"', "tool-server", "test-tools"]);
  await until(() => !!f.service.end);
  f.service.disconnect!();
  f.server.stop();
  await f.server.done;
  expect(f.events.some(e => e.Exited)).toBe(true);
  expect(f.service.order).not.toContain("saved");
}, 10000);

test("EOF waits for stdin even when both arrive before the command starts", async () => {
  const f = await fixture("claude");
  const command = f.command(["bash", "-c", "cat"], "data");
  await until(() => !!f.service.take);
  const first = f.service.take!;
  expect(f.service.order.filter(m => m === "input")).toHaveLength(1);
  first();
  await until(() => f.service.take !== first);
  f.service.take!();
  f.service.place.running(f.service.place.ran[0]!).exit(0);
  f.service.end!();
  expect((await command).code).toBe(0);
  expect(f.service.order.filter(m => m === "input")).toHaveLength(2);
}, 15000);

test("stop during the final edit check leaves the conflict for the next turn", async () => {
  const f = await fixture("claude");
  f.service.hold = true;
  f.service.refused.push("/work/a");
  f.send("finish");
  await until(() => !!f.service.through);
  f.client.send("Interrupt");
  await until(() => f.seen().includes("interrupt"));
  f.service.hold = false;
  f.service.through!();
  await until(() => f.events.some(e => e.RunEnded));
  expect(f.events.find(e => e.RunEnded)!.RunEnded.outcome).toBe("Interrupted");
  expect(f.seen()).not.toContain("Read them again");
  expect(f.service.order).not.toContain("model");
  expect(f.service.order).not.toContain("talk");
  expect(f.service.refused).toEqual(["/work/a"]);
  f.send("continue");
  await until(() => f.service.order.includes("turn ended"));
  expect(f.seen().match(/Read them again/g)).toHaveLength(1);
}, 15000);

test("Antigravity saves the masked WAL result before the answer, then resumes with the record's correction", async () => {
  const f = await fixture("antigravity");
  expect(f.argv).toEqual(["acp", "--gemini-dir", "/home/fleetd/.gemini"]);
  expect(f.program.command(["bash", "-c", "printf ok"])).toEqual({ command: "printf ok" });
  expect(f.program.command(["/bin/sh", "-c", 'exec "$@"', "tool-server", "server", "an arg"])).toEqual({ by: "program" });
  f.send("first");
  await until(() => f.service.order.includes("turn ended"));
  expectOrder(f.service);
  expect(f.service.saved[0]!.includes("call-1:*************:ok")).toBe(true);
  expect(f.seen()).toContain(JSON.stringify(gateway.slice(1)));
  expect(f.seen()).toContain("agent-mcp");
  expect(f.seen()).toContain(agy.GATEWAY_ENV);
  expect(f.seen()).toContain("test-tools");
  expectMasked(f.service);
  expect(f.service.conversation.includes("private-value")).toBe(false);
  expect(f.service.conversation.includes("[hidden]")).toBe(true);
  const service = new Service();
  service.conversation = f.service.conversation;
  service.notice = "The command finished. Do not run it again.";
  const next = await fixture("antigravity", service);
  expect(readFileSync(next.native).includes("call-1:*************:ok")).toBe(true);
  next.send("continue");
  await until(() => service.order.includes("turn ended"));
  expect(next.seen()).toContain("session/resume");
  expect(next.seen()).toContain(service.notice + "\n\ncontinue");
});

for (const outcome of ["failed", "stopped", "background"]) {
  test(`Antigravity waits for the saved ${outcome} reply and lets the model continue`, async () => {
    const f = await fixture("antigravity");
    f.send(outcome);
    await until(() => f.service.order.includes("turn ended"));
    expectOrder(f.service);
  });
}

test("Antigravity on a Google sign-in holds a stand-in that never expires, and its calls are saved, cut and counted as a key's", async () => {
  const f = await fixture("antigravity", undefined, "account");
  expect(f.argv).toEqual(["acp", "--gemini-dir", "/home/fleetd/.gemini", "--cloud_code_endpoint", "http://127.0.0.1:8080"]);
  const { token } = JSON.parse(readFileSync(join(f.dir, "home/.gemini/antigravity-cli/antigravity-oauth-token"), "utf8"));
  expect(token).toEqual({ access_token: expect.any(String), token_type: "Bearer", refresh_token: "none", expiry: "2099-01-01T00:00:00Z" });
  f.send("first");
  await until(() => f.service.order.includes("turn ended"));
  // Its plan check comes before there is a conversation to save; a repeat with another request id after a tool ran is refused.
  expect(f.seen()).toContain("plan 200");
  expect(f.seen()).toContain("again 409");
  expect(f.service.saved[0]!.includes("call-1:*************:ok")).toBe(true);
  expect(f.service.order.filter(m => m === "model")).toHaveLength(1);
  f.service.requests.shift();
  expectMasked(f.service);
  const service = new Service();
  service.cut = true;
  const cut = await fixture("antigravity", service, "account");
  cut.send("first");
  await until(() => cut.events.some(e => e.RunEnded));
  expect(cut.events.find(e => e.RunEnded)!.RunEnded.outcome.Failed).toMatchObject({ class: "network", message: expect.stringContaining("A network issue") });
});

for (const [code, status, message, failed] of [
  [401, 401, "Google no longer accepts this sign-in. Sign in with Google again.", "auth"],
  [400, 400, "A network issue interrupted the renewal of the Google sign-in.", "network"],
] as const) test(`Antigravity without its plan ends the turn with the service's reason (${code}), and the next has a new program`, async () => {
  const service = new Service();
  service.plan = () => Response.json({ error: { code, message } }, { status });
  const f = await fixture("antigravity", service, "account");
  f.send("first");
  await until(() => f.events.some(e => e.RunEnded));
  expect(f.events.find(e => e.RunEnded)!.RunEnded.outcome.Failed).toMatchObject({ class: failed, message: expect.stringContaining(message) });
  expect(f.seen()).toContain("plan 400");
  await f.server.done;
});

test("managed Antigravity refuses a start with no sign-in before writing any program file", () => {
  expect(() => programs.antigravity.prepare({
    cwd: "/work", sessionId: "id", program: "antigravity", args: ["acp"], transcript: "",
    env: { [agy.ACP_ENV]: "spec" }, files: [{ path: "spec", text: "{}" }],
  }, "/host", "http://localhost")).toThrow("either a Gemini API key or a Google sign-in");
});

test("Antigravity refuses a database link and an invalid conversation id", async () => {
  const f = await fixture("antigravity");
  f.send("first");
  await until(() => f.service.order.includes("turn ended"));
  const home = join(f.dir, "home");
  const conversation = f.program.conversation(home, s => s, new Operations(), () => false);
  symlinkSync(f.native, f.native + "-wal");
  await expect(conversation.snapshot({})).rejects.toThrow("unexpected Antigravity database file");
  const bytes = f.service.conversation;
  const bad = Buffer.concat([Buffer.from('{"id":"../../outside"}\n'), bytes.subarray(bytes.indexOf(10) + 1)]);
  await expect(conversation.restore(bad)).rejects.toThrow("invalid Antigravity conversation id");
});

test("OpenCode reports a refused shell tool as failed with its reason and exit code", async () => {
  const f = await fixture("opencode");
  f.service.refused.push("/work/one");
  const { code, output } = await f.command(["bash", "-c", "cd ~ && grep -c 7 /work/one"]);
  f.send("shell:" + JSON.stringify({ metadata: { exit: code }, content: [{ type: "text", text: output }] }));
  await until(() => f.events.some(e => e.RunEnded));
  expect(f.events.find(e => e.Item?.status === "failed")?.Item.kind).toMatchObject({
    type: "command", exitCode: 125, output: "Command not run: edit conflict /work/one\n",
  });
});

test("OpenCode starts the server once, waits for the recorded edit and restores the masked export", async () => {
  const f = await fixture("opencode");
  expect(f.argv).toEqual(["serve", "--stdio", "--port", "8809"]);
  f.send("edit");
  await until(() => f.events.some(e => e.PermissionRequest));
  expect(f.seen()).toContain(JSON.stringify(gateway));
  expect(f.seen()).toContain("agent-mcp");
  expect(f.seen()).toContain(agy.GATEWAY_ENV);
  expect(f.seen()).toContain("test-tools");
  expect(f.seen()).toContain('"variant":"high"');
  const ask = f.events.find(e => e.PermissionRequest)!.PermissionRequest;
  expect(ask.tool_name).toBe("Write");
  f.client.send({ Answer: { request_id: ask.request_id, decision: { behavior: "allow" }, by: null } });
  await until(() => f.service.order.includes("turn ended"));
  expect(f.seen()).toContain("export running");
  expectMasked(f.service);
  const result = JSON.parse(f.service.requests[0]!).messages[0].content;
  expect(JSON.parse(result)).toEqual({ text: "***TOKEN***", login: "***LOGIN***", pin: "***PIN***" });
  expectOrder(f.service);
  expect(f.service.saved[0]!.includes("[hidden]")).toBe(true);
  expect(f.events.find(e => e.Item?.status === "completed")?.Item.kind.path).toBe("/work/a");
  expect(f.service.conversation.includes("private-value")).toBe(false);
  f.service.notice = "Previous command finished.";
  const again = await fixture("opencode", f.service);
  again.send("hold");
  await until(() => again.seen().includes("Previous command finished."));
  expect(again.seen()).toContain("/session/import");
  expect(again.seen()).toContain("[hidden]");
  again.client.send("Interrupt");
  await until(() => again.events.some(e => e.RunEnded));
  expect(again.events.find(e => e.RunEnded)?.RunEnded.outcome).toBe("Interrupted");
});

test("OpenCode delivers a steer without starting a second turn and cancels an outstanding permission", async () => {
  const f = await fixture("opencode");
  f.send("hold");
  await until(() => f.seen().includes('"text":"hold"'));
  f.send("steer", "boundary");
  await until(() => f.events.some(e => e.PermissionRequest));
  expect(f.seen()).toContain('"delivery":"steer","resume":false');
  f.client.send("Interrupt");
  await until(() => f.events.filter(e => e.RunEnded).length === 2);
  expect(f.seen()).toContain("/interrupt");
  expect(f.seen()).not.toContain("/reply");
  expect(f.service.order).not.toContain("model");
});

test("OpenCode answers a steering message whose question met an edit conflict", async () => {
  const f = await fixture("opencode");
  f.client.send({ Send: { text: "hold first", run_id: "first", mode: "plain" } });
  await until(() => f.seen().includes("hold first"));
  f.client.send({ Send: { text: "please also do this", run_id: "steer", mode: "boundary" } });
  await until(() => f.events.some(e => e.PermissionRequest));
  f.service.refused.push("/work/other");
  const ask = f.events.find(e => e.PermissionRequest)!.PermissionRequest;
  f.client.send({ Answer: { request_id: ask.request_id, decision: { behavior: "allow" }, by: null } });
  await until(() => f.events.filter(e => e.RunEnded).length === 2);
  expect(f.service.requests).toHaveLength(1);
  for (const text of ["hold first", "please also do this", "Read them again: /work/other"]) expect(f.service.requests[0]).toContain(text);
  expect(f.events.flatMap(e => e.RunEnded ?? []).some(e => e.outcome.Failed)).toBe(false);
  expect(f.events.flatMap(e => e.RunEnded ?? []).some(e => e.outcome.Completed)).toBe(true);
}, 15000);

/** One question, which leaves while what it rests on is saved, and one save more at the turn's end. */
function expectOrder(service: Service) {
  expect(models(service)).toBe(1);
  expect(service.order.filter(m => m !== "model")).toEqual(["hello", "gate", "talk", "gate", "talk", "turn ended"]);
}

function expectMasked(service: Service) {
  expect(service.requests.length).toBeGreaterThan(0);
  expect(service.requests.join("")).not.toContain("private-value");
  expect(service.requests[0]).toContain("***TOKEN***");
}

test("OpenCode uses the host's attachment copies for a prompt and a steer", async () => {
  const f = await fixture("opencode");
  mkdirSync(join(f.dir, ".fleetd/attachments/F1"), { recursive: true });
  writeFileSync(join(f.dir, ".fleetd/attachments/F1/a.png"), Buffer.from("89504e470d0a1a0a", "hex"));
  const text = "hold\n  - .fleetd/attachments/F1/a.png (F1, an image, image/png);";
  f.send(text);
  await until(() => f.seen().includes("/prompt"));
  f.send(text, "boundary");
  await until(() => f.seen().includes('"resume":false'));
  expect(f.events.find(e => e.Init)?.Init.cwd).toBe("/work");
  expect(f.seen().match(/data:image\/png;base64,iVBOR/g)).toHaveLength(2);
});

for (const kind of ["claude", "codex", "antigravity", "grok", "opencode"] as const) {
  test(`${kind}: only fleetd's gateway launch keeps the additional tool servers`, async () => {
    const f = await fixture(kind);
    const own = [...wrapper, FLEETD_IN_BOX, "agent-mcp"];
    const launches = [own, gateway, ["bash", "-c", "fleetd mcp-gateway"], [...wrapper, "other", "mcp-gateway"]];
    for (const argv of launches) {
      const last = f.service.end;
      const ran = f.command(argv);
      await until(() => f.service.end !== last);
      f.service.place.running(f.service.place.ran.at(-1)!).exit(0);
      f.service.end!();
      expect((await ran).code).toBe(0);
    }
    const clean = { LANG: "C", ...MARKS };
    const server = { ...clean, FLEETD_MONITOR_SOCK: "/home/fleetd/.fleetd/node/monitor.sock" };
    expect(f.service.environments).toEqual([server, { ...server, [agy.GATEWAY_ENV]: gatewayEnv }, clean, server]);
  });
}

test("Grok Build saves the masked tool reply before the answer and resumes with the record’s correction", async () => {
  const f = await fixture("grok");
  expect(f.argv).toContain("--no-subagents");
  expect(f.argv).not.toContain("--trust");
  f.send("first");
  await until(() => f.service.order.includes("turn ended"));
  expectOrder(f.service);
  expect(f.service.saved[0]!.includes("*************")).toBe(true);
  expectMasked(f.service);
  expect(f.service.conversation.includes("private-value")).toBe(false);
  const service = new Service();
  service.conversation = f.service.conversation;
  service.notice = "The command finished. Do not run it again.";
  const next = await fixture("grok", service);
  expect(readFileSync(next.native).includes("*************")).toBe(true);
  expect(JSON.parse(readFileSync(join(next.native, "..", "meta.json"), "utf8"))).toMatchObject({ sessionId: thread, workspacePaths: ["/work"], latestRootBlobIdHex: "abc" });
  next.send("continue");
  await until(() => service.order.includes("turn ended"));
  expect(next.seen()).toContain("session/resume");
  expect(next.seen()).toContain(service.notice + "\n\ncontinue");
});

test("Grok Build waits for the recorded command to stop before cancelling the prompt", async () => {
  const f = await fixture("grok");
  f.send("hold");
  await until(() => f.seen().includes("hold"));
  const command = f.command();
  await until(() => !!f.service.end);
  f.client.send("Interrupt");
  await until(() => !!f.service.stopped);
  expect(f.seen()).not.toContain("session/cancel");
  f.service.stopped!();
  f.service.end!();
  expect((await command).code).toBe(137);
  await until(() => f.seen().includes("session/cancel"));
});

for (const reply of ["cut", "refuse"] as const) {
  test(`Grok Build: a ${reply} response ends in plain words and reaches the model once`, async () => {
    const f = await fixture("grok");
    f.service.grokReply = reply;
    f.send("first");
    await until(() => f.events.some(e => e.RunEnded));
    const message = reply === "cut" ? "A network issue interrupted the Grok response." : "The request was refused.";
    expect(f.events.find(e => e.RunEnded)!.RunEnded.outcome.Failed.message).toBe(message);
    expect(f.events.find(e => e.Item?.kind.type === "error")!.Item.kind.failure.message).toBe(message);
    expect(f.service.requests).toHaveLength(1);
  });
}

test("a changed Grok helper start ends the run without sending it to the record", async () => {
  const f = await fixture("grok");
  f.send("hold");
  await until(() => f.seen().includes("hold"));
  const ended = await f.command(["/bin/sh", "-c", "changed", "grok-agent-host-supervisor"]);
  expect(ended.code).toBe(125);
  await until(() => f.events.some(e => e.RunEnded));
  expect(f.events.find(e => e.RunEnded)!.RunEnded.outcome.Failed.message).toBe("Grok Build requested an unexpected helper start.");
  expect(f.service.order).not.toContain("begin");
});

test("managed Grok Build refuses account sign-in before writing any program file", () => {
  expect(() => programs.grok.prepare({
    cwd: "/work", sessionId: "id", program: "grok", args: [], transcript: "",
    env: { [grok.ACP_ENV]: "spec" }, files: [{ path: "spec", text: '{"authMethod":"cached_token"}' }],
  }, "/host", "http://localhost")).toThrow("workspace’s xAI key");
});

const long = { input: [{ type: "message", role: "user", content: "x".repeat(400_000) }] };

test("Codex: a model call the service refuses, or that finds no stream or one no instance took, waits and arrives once and whole", async () => {
  const between = new Between();
  const f = await fixture("codex", undefined, "key", between);
  f.send("hold");
  await until(() => f.seen().includes("hold"));
  for (const there of [true, false]) {
    f.service.requests.length = f.service.order.length = 0;
    if (there) between.refuse = 2;
    else between.leave();
    const pending = f.request(long);
    if (!there) {
      expect(await Promise.race([pending, between.nobody(400)])).toBeUndefined();
      between.join();
    }
    const answer = await pending;
    expect(answer.status).toBe(200);
    expect(Buffer.from((await answer.body!.getReader().read()).value!).toString()).toBe("half");
    expect(f.service.requests).toEqual([JSON.stringify(long)]);
    expect(models(f.service)).toBe(1);
  }
  expect(between.refused).toBe(2);
});

test("Codex: a draining stream holds retries and new calls until the next stream takes them", async () => {
  const between = new Between();
  const f = await fixture("codex", undefined, "key", between);
  f.send("hold");
  await until(() => f.seen().includes("hold"));
  f.service.reply = () => new Response("ok");
  between.refuse = 1;
  const retry = f.request(long);
  await until(() => between.refused === 1);
  const reply = await between.pauseModels();
  const next = f.request({ input: [] });
  await Bun.sleep(400);
  expect(f.service.requests).toEqual([]);
  expect(reply).toEqual({ pairs: [], modelsPaused: true });
  between.join();
  expect((await Promise.all([retry, next])).map(r => r.status)).toEqual([200, 200]);
  expect(f.service.requests.sort()).toEqual([JSON.stringify(long), JSON.stringify({ input: [] })].sort());
});

test("Codex: a model call refused for too long fails in plain words, one given up isn't sent, and one cut in its answer isn't repeated", async () => {
  const between = new Between();
  const f = await fixture("codex", undefined, "key", between);
  f.send("hold");
  await until(() => f.seen().includes("hold"));
  between.refuse = Infinity;
  const answer = await f.request(long);
  expect([answer.status, (await answer.json() as { error: { message: string } }).error.message]).toEqual([502, MANAGED_STEP]);
  expect(between.refused).toBeGreaterThan(2);
  expect(models(f.service)).toBe(0);
  between.refused = 0;
  const socket = createConnection(join(f.dir, "upstream")).on("error", () => {});
  socket.write("POST /model?a=1 HTTP/1.1\r\nhost: a\r\ncontent-length: 16897216\r\n\r\n" + "x".repeat(16_897_216));
  await until(() => between.refused > 0);
  await new Promise<void>(sent => socket.end(sent));
  await Bun.sleep(50);
  between.refuse = 0;
  await Bun.sleep(700);
  expect(f.service.requests).toEqual([]);
  between.cut = true;
  await expect(f.request(long).then(r => r.text())).rejects.toThrow();
  await Bun.sleep(700);
  expect(between.cut).toBe(false);
  expect(models(f.service)).toBe(1);
}, 15000);

for (const kind of ["claude", "codex"] as const) {
  test(`${kind}: a question whose connection broke before any answer is asked again at once, the same and twice at most`, async () => {
    for (const cuts of [1, 3]) {
      const between = new Between();
      const service = new Service();
      const named: (string | null)[] = [];
      service.reply = request => {
        named.push(request.headers.get(REPEAT));
        if (named.length > cuts) return spent[kind]();
        between.leave();
        between.join();
        return new Promise<Response>(() => {});
      };
      const f = await question(kind, service, undefined, undefined, between);
      // The save still runs.
      await until(() => named.length === Math.min(cuts + 1, 3));
      await Bun.sleep(300);
      expect(f.answered()).toBe(false);
      f.save();
      const answer = await f.answer;
      expect(answer.status).toBe(cuts === 1 ? 200 : 502);
      expect(await answer.text()).toContain(cuts === 1 ? "40" : MANAGED_STEP);
      expect(named).toEqual([null, "1 ECONNRESET", "2 ECONNRESET"].slice(0, cuts + 1));
      expect(new Set(service.requests).size).toBe(1);
      // What it rests on was saved once.
      expect(service.saved.filter(s => s.toString().includes("built"))).toHaveLength(1);
    }
  }, 15000);

  test(`${kind}: a second question whose connection broke before any answer is asked again too`, async () => {
    const between = new Between();
    const service = new Service();
    const named: (string | null)[] = [];
    service.reply = request => {
      if (named.push(request.headers.get(REPEAT)) !== 2) return spent[kind]();
      between.leave();
      between.join();
      return new Promise<Response>(() => {});
    };
    const f = await fixture(kind, service, "key", between);
    f.send("hold");
    await until(() => f.seen().includes("hold"));
    const hi = [{ role: "user", content: "hi" }];
    for (let n = 0; n < 2; n++) {
      const answer = await f.request(kind === "claude" ? { messages: hi } : { input: hi });
      expect(answer.status).toBe(200);
      await answer.text();
    }
    expect(named).toEqual([null, null, "1 ECONNRESET"]);
  }, 15000);

  test(`${kind}: a question is not asked again once the first line of its answer came`, async () => {
    const between = new Between();
    const service = new Service();
    service.reply = () => new Response("busy", { status: 429 });
    between.line = true;
    const f = await question(kind, service, undefined, undefined, between);
    await Bun.sleep(400);
    f.save();
    expect((await f.answer).status).toBe(502);
    expect(between.line).toBe(false);
    expect(models(service)).toBe(1);
  }, 15000);

  test(`${kind}: a stop ends the thrown away answer of a question that was asked again, and counts it`, async () => {
    const between = new Between();
    const service = new Service();
    const begins = Promise.withResolvers<void>();
    const start = new Uint8Array(await spent[kind]().arrayBuffer());
    let ended = false;
    service.reply = async request => {
      if (models(service) === 1) {
        between.leave();
        between.join();
        return new Promise<Response>(() => {});
      }
      request.signal.addEventListener("abort", () => ended = true);
      await begins.promise;
      return new Response(new ReadableStream({ start: c => c.enqueue(start) }));
    };
    service.refused.push("/work/a");
    const f = await question(kind, service, "run", undefined, between);
    await until(() => models(service) === 2);
    f.save();
    expect((await f.answer).status).toBe(409);
    begins.resolve();
    await Bun.sleep(150);
    f.client.send("Interrupt");
    await until(() => ended && counted(f.events).length > 0);
    expect(counted(f.events)).toHaveLength(1);
  }, 15000);

  test(`${kind}: a question is not asked again once its answer began or its run was stopped`, async () => {
    for (const how of ["began", "stopped", "stopped while it waits", "saved, then stopped", "saved, then stopped while it waits"]) {
      const between = new Between();
      const service = new Service();
      if (how !== "began") service.reply = () => new Promise<Response>(() => {});
      const f = await question(kind, service, undefined, undefined, between);
      const saved = how.startsWith("saved");
      if (saved) f.save();
      await Bun.sleep(50);
      // The program doesn't drop its call.
      const interrupt = async () => {
        f.client.send("Interrupt");
        await until(() => f.seen().includes("interrupt"));
      };
      if (how.endsWith("stopped")) await interrupt();
      between.leave();
      await Bun.sleep(50);
      if (how.endsWith("waits")) await interrupt();
      between.join();
      // As long as the service could take it once more.
      await Bun.sleep(400);
      expect([how, models(service)]).toEqual([how, 1]);
      if (!saved) f.save();
      const said = await f.answer.then(async r => (await r.text(), r.status), () => "cut");
      expect([how, said]).toEqual([how, how === "began" ? "cut" : saved ? 502 : 409]);
      expect(models(service)).toBe(1);
    }
  }, 15000);
}

for (const [what, refuse, cut] of [["refused twice waits and arrives once", 2, false], ["refused for too long ends the turn in plain words", Infinity, false], ["cut in its answer isn't repeated", 0, true]] as const)
  test(`Antigravity: a model call ${what}`, async () => {
    const between = new Between();
    const service = new Service();
    service.cut = cut;
    // Its plan check is a call of its own, on a connection of its own here, so that what follows meets its next one.
    service.plan = () => {
      Object.assign(between, { refuse, cut });
      return Response.json({}, { headers: { connection: "close" } });
    };
    const f = await fixture("antigravity", service, "account", between);
    f.send("first");
    await until(() => f.events.some(e => e.RunEnded));
    const { outcome } = f.events.find(e => e.RunEnded)!.RunEnded;
    if (refuse === 2) expect(outcome.Failed).toBeUndefined();
    else expect(outcome.Failed).toMatchObject(cut ? { class: "network", message: expect.stringContaining("A network issue interrupted the Gemini response.") }
      : { class: "overloaded", message: expect.stringContaining(MANAGED_STEP) });
    await Bun.sleep(700);
    expect(between.cut).toBe(false);
    expect(models(service)).toBe(refuse === Infinity ? 0 : 1);
    if (refuse) expect(between.refused).toBeGreaterThanOrEqual(2);
  }, 15000);

for (const [name, kind, auth, model] of [
  ["Grok Build", "grok", "key", "grok-4.7"],
  ["OpenCode", "opencode", "key", "conn:abcdefgh:model-1"],
  ["Antigravity", "antigravity", "key", "gemini-4-neon"],
  ["Antigravity on a Google sign-in", "antigravity", "account", "gemini-4-neon"],
] as const)
  test(`${name}: a step fleetd couldn't save or forward is named as fleetd's own, and waits`, async () => {
    for (const how of ["save", "forward"]) {
      const between = new Between();
      const service = new Service();
      const fail = () => { how === "save" ? service.unsaved = true : between.refuse = Infinity; };
      service.plan = () => {
        fail();
        return Response.json({}, { headers: { connection: "close" } });
      };
      const f = await fixture(kind, service, auth, between);
      if (auth === "key") fail();
      f.send("first");
      await until(() => f.events.some(e => e.PermissionRequest || e.RunEnded));
      const ask = f.events.find(e => e.PermissionRequest)?.PermissionRequest;
      if (ask) f.client.send({ Answer: { request_id: ask.request_id, decision: { behavior: "allow" }, by: null } });
      await until(() => f.events.some(e => e.RunEnded));
      const error = f.events.find(e => e.RunEnded)!.RunEnded.outcome.Failed;
      expect([how, error?.class, error?.message]).toEqual([how, "overloaded", expect.stringContaining(MANAGED_STEP)]);
      const { kind: died, text } = death("thread.failed", { endCause: "failed", error, model }, "devbox", undefined);
      expect([how, died, text]).toEqual([how, "Managed", "fleetd couldn't save the step or reach the model"]);
      if (how === "forward") expect(models(service)).toBe(0);
    }
  }, 20000);

async function monitorFixture() {
  const { host, service, events, client } = await fixture("codex");
  const wakes: string[] = [];
  const node = createServer(socket => {
    socket.once("data", data => {
      const { id, call, threadId } = JSON.parse(data.toString());
      expect(call).toMatchObject({ op: "monitor_wake", queued: true });
      wakes.push(call.text);
      socket.end(JSON.stringify({ t: "lead_result", id, result: { op: call.op, runId: `${threadId}-monitor-${call.wake}` } }) + "\n");
    });
  });
  await new Promise<void>(resolve => node.listen(host.options.nodeSocket, resolve));
  cleanup.unshift(async () => { node.close(); });
  const arm = (command: string, timeout_ms = 9999999) => {
    expect(host.monitor(JSON.stringify({ command, description: command, timeout_ms }))).toMatchObject({ ok: true });
  };
  return { host, service, events, client, arm, wakes };
}

test("managed Monitors keep TMPDIR and queue one masked wake for a line or a silent end", async () => {
  const { host, service, events, arm, wakes } = await monitorFixture();
  expect(host.monitor("bad")).toMatchObject({ ok: false });
  expect(host.monitor(JSON.stringify({ command: "true", cwd: "relative" }))).toMatchObject({ ok: false });
  const requests: WatchRequest[] = [];
  service.watch = (m, finish) => {
    requests.push(m);
    finish(m.command === "build" ? "private-value\n" : "");
  };
  arm("build");
  arm("check");
  await until(() => wakes.length >= 2 && service.order.filter(t => t === "saved").length === 2);
  for (const m of requests) {
    expect(m).toMatchObject({ argv: ["/bin/bash", "-c", m.command], cwd: "/work", input: false, merge: false, timeoutMs: 1800000 });
    expect(m.env).toEqual({ TMPDIR: "/tmp" });
    expect(m.by).toBeUndefined();
  }
  expect(wakes).toEqual(['Monitor "build" output:\n[hidden]', 'Monitor "check" exited (code 0).']);
  expect(events.some(e => e.WatchEnded?.tool_use_id === "*")).toBe(true);
});

test("a managed timeout waits for the recorded end even when starting takes longer than the limit", async () => {
  const { service, arm, wakes, events } = await monitorFixture();
  const started = Promise.withResolvers<() => void>();
  service.watch = (m, finish) => {
    expect(m.timeoutMs).toBe(10);
    started.resolve(() => finish("", 137, "time"));
  };
  arm("build", 10);
  const end = await started.promise;
  await Bun.sleep(50);
  const endedEarly = wakes.length > 0 || events.some(e => e.WatchEnded);
  end();
  expect(endedEarly).toBe(false);
  await until(() => wakes.length > 0);
  expect(wakes).toEqual(['Monitor "build" timed out after 10ms (arm a new monitor if you still need to wait).']);
});

test("a Monitor's command says what differs in the command box, as any other, and one stopped before that is known never begins", async () => {
  const { host, service, client, wakes } = await monitorFixture();
  const requests: WatchRequest[] = [];
  service.watch = (m, finish) => { requests.push(m); finish(""); };
  const arm = (command: string) => expect(host.monitor(JSON.stringify({ command, description: "wait", cwd: "/home/fleetd/work/a1" }))).toMatchObject({ ok: true });
  const asked: string[] = [];
  let answer = "echo /opt/tool/ready";
  host.options.box.command.command = (argv) => { asked.push(argv.join(" ")); return ["/bin/sh", "-c", answer]; };
  const wait = "until test -f ready; do sleep 1; done; cat ready";
  arm(wait);
  await until(() => wakes.length === 1);
  answer = "echo /home/fleetd/work/a1/ready";
  arm(wait);
  await until(() => wakes.length === 2);
  expect(requests.map(m => m.hooked)).toEqual([["links"], []]);
  answer = "sleep 0.3; echo /opt/tool/ready";
  arm(wait);
  await until(() => asked.length === 3);
  client.send("Interrupt");
  await Bun.sleep(600);
  expect(requests).toHaveLength(2);
  expect(wakes).toHaveLength(2);
}, 15000);

test("literal timers run in the command box during a build and print only their words", async () => {
  const cases: [string, string | null][] = [
    ["sleep 240", ""],
    ["sleep 240;", ""],
    ["sleep 240; printf ready", "ready"],
    ["sleep 240; printf 'ready\\n'", "ready\n"],
    ['sleep 240; echo "ready"', "ready\n"],
    ['sleep 240; printf "ready";', "ready"],
    ['sleep 240; echo "check PR #3732"', "check PR #3732\n"],
    ["sleep 240; echo 'it is (done) & ready; go|<>*?[]{}~'", "it is (done) & ready; go|<>*?[]{}~\n"],
    ['sleep 240; echo "it\'s done"', "it's done\n"],
    ["sleep 240; echo 'say \"hi\"'", 'say "hi"\n'],
    ['sleep 240; echo "\\$5 left"', "$5 left\n"],
    ['sleep 240; echo "a\\"b"', 'a"b\n'],
    ['sleep 240; echo "a"\'b\'c', "abc\n"],
    ['sleep 240; echo "café ☕️"', "café ☕️\n"],
    ["sleep 240 && printf '%s\\n' 'x y';", "x y\n"],
    ["sleep 240; echo a_b./:,@%+=-9", "a_b./:,@%+=-9\n"],
    ['sleep 240; echo "$(cat f)"', null],
    ["sleep 240; echo 'before$(cat f)after'", null],
    ["sleep 240; printf -v 'a[$(cat x)]' ready", null],
    ['sleep 240; echo "`cat result`"', null],
    ["sleep 240; echo $HOME", null],
    ['sleep 240; echo "$HOME"', null],
    ['sleep 240; printf ready > "$TMPDIR/log"', null],
    ['sleep 240; echo "ready" > log', null],
    ["sleep 240; echo ready | cat", null],
    ["sleep 240; echo ready; echo more", null],
    ["sleep 240; echo *", null],
    ["sleep 240; echo #3732", null],
    ['sleep 240; echo "open', null],
    ["sleep 240; echo 'open", null],
    ["sleep 240; echo " + "a".repeat(100_000) + ">", null],
  ];
  const { host, service, wakes } = await monitorFixture();
  const requests: WatchRequest[] = [];
  service.watch = (m, finish) => { requests.push(m); finish(""); };
  const dir = mkdtempSync(join(tmpdir(), "timer-"));
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  for (const [command, output] of cases) {
    expect(host.monitor(JSON.stringify({ command, description: "timer" })).ok).toBe(true);
    if (output === null) continue;
    const run = Bun.spawnSync(["/bin/bash", "-c", command.replace("sleep 240", "sleep 0")], {
      cwd: dir, env: { PATH: "/usr/bin:/bin", HOME: dir },
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString()).toBe(output);
    expect(run.stderr.toString()).toBe("");
    expect(readdirSync(dir)).toEqual([]);
  }
  await until(() => wakes.length >= cases.length);
  expect(requests.map(m => m.by)).toEqual(cases.map(([, output]) => output === null ? undefined : "program"));
});

test("Mac log followers use the command box during a build", async () => {
  const { service, arm, wakes } = await monitorFixture();
  const requests: WatchRequest[] = [];
  service.watch = (m, finish) => {
    requests.push(m);
    if (m.command === "mac logs 11 -f") finish("first line\nlast line\n", 23);
    else finish("");
  };
  arm("mac logs 11 -f");
  arm("mac logs 11 -f | tail");
  await until(() => wakes.length >= 2);
  expect(requests.map(m => m.by)).toEqual(["program", undefined]);
  expect(requests[0]!.argv).toEqual([FLEETD_IN_BOX, "mac", "logs", "11", "-f"]);
  expect(requests[0]!.env).toMatchObject({ FLEETD_THREAD_ID: "example", FLEETD_NODE_SOCK: "/home/fleetd/.fleetd/node/node.sock", FLEETD_MAC_HOME: "/home/fleetd/.fleetd" });
  expect(wakes.filter(w => w.startsWith('Monitor "mac logs 11 -f"'))).toEqual(['Monitor "mac logs 11 -f" exited (code 23).\nfirst line\nlast line']);
});
