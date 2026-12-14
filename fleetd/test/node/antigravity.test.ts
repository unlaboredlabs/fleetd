// Antigravity as a session's agent: the node's launch of `agy acp` (runner/antigravity.ts), and the session host's ACP
// driver (runner/host/acp.ts) against a stand-in agent (./fake-agy.ts): a turn streamed, MCP servers and the system
// prompt passed, the profile's model and thinking level set, permissions fenced or asked, a stop, a resume, and the
// sign-in and key failures.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as agy from "../../src/node/runner/antigravity.ts";
import { marker } from "../../src/node/runner/host.ts";
import { type AcpSpec, gaveUp, identityText, SUBAGENT_TEXT } from "../../src/node/runner/host/acp.ts";
import { classify, evidence } from "../../src/node/runner/host/failure.ts";
import type { RunnerEvent } from "../../src/node/runner/host/events.ts";
import { servedModel } from "../../src/node/runner/host/gemini_relay.ts";
import { ACP_ENV, startSession, type Session } from "../../src/node/runner/host/session.ts";

const FAKE = join(import.meta.dir, "fake-agy.ts");
const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-agy-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

async function until(check: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(5);
  }
}

/** One session of the stand-in agent, driven as the host drives it. */
class Run {
  readonly dir = join(root, `run-${++n}`);
  readonly events: RunnerEvent[] = [];
  session!: Session;
  constructor() {
    mkdirSync(this.dir);
  }
  static fresh(over: Partial<AcpSpec> = {}, env: Record<string, string> = {}): Promise<Run> {
    const run = new Run();
    return run.start(run.spec(over), env);
  }
  spec(over: Partial<AcpSpec> = {}): AcpSpec {
    return {
      cwd: this.dir,
      addDirs: [],
      mcpServers: agy.mcpServers(JSON.stringify({ mcpServers: { fleetd: { type: "stdio", command: "fleetd", args: ["agent-mcp"], env: { FLEETD_THREAD_ID: "s1" } } } })),
      systemPrompt: "You are a fleetd agent.",
      model: "gemini-4-argon",
      effort: "medium",
      approval: false,
      deny: [],
      allow: [],
      ask: [],
      stateFile: join(this.dir, "agy-session"),
      ...over,
    };
  }
  async start(spec: AcpSpec, env: Record<string, string> = {}): Promise<this> {
    writeFileSync(join(this.dir, "acp.json"), JSON.stringify(spec));
    const saved = { ...process.env };
    Object.assign(process.env, { [ACP_ENV]: join(this.dir, "acp.json"), AGY_LOG: join(this.dir, "log.jsonl"), ...env });
    try {
      this.session = await startSession(process.execPath, [FAKE], "s1", marker(`agy-${n}`), (e) => this.events.push(e));
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
    return this;
  }
  requests(): Record<string, any>[] {
    const file = join(this.dir, "log.jsonl");
    // A steer test can read the file between creation and the stand-in's first write. Only parse complete lines.
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").slice(0, -1).map((l) => JSON.parse(l)) : [];
  }
  ended(runId: string): RunnerEvent | undefined {
    return this.events.find((e) => typeof e === "object" && "RunEnded" in e && e.RunEnded.run_id === runId);
  }
  async turn(runId: string, text: string): Promise<Extract<RunnerEvent, { RunEnded: unknown }>["RunEnded"]> {
    this.session.command({ Send: { run_id: runId, text, mode: "plain" } });
    await until(() => this.ended(runId) !== undefined, `${runId} ends`);
    return (this.ended(runId) as Extract<RunnerEvent, { RunEnded: unknown }>).RunEnded;
  }
  async end(): Promise<void> {
    this.session.command({ Shutdown: { grace: { secs: 0, nanos: 0 } } });
    await until(() => this.events.some((e) => typeof e === "object" && "Exited" in e), "the agent exits");
  }
}

const of = <K extends string>(events: RunnerEvent[], key: K) => events.filter((e): e is Extract<RunnerEvent, Record<K, unknown>> => typeof e === "object" && key in e);

test("a lead never sends a prompt to the account default when its chosen model isn't offered", async () => {
  const run = await Run.fresh({ model: "gemini-4-unavailable", exactModel: true });
  try {
    const ended = await run.turn("r1", "hi");
    expect(ended.outcome).toMatchObject({ Failed: { message: expect.stringContaining("gemini-4-unavailable") } });
    expect(run.requests().some((m) => m.method === "session/prompt")).toBe(false);
    expect(of(run.events, "Init")).toEqual([]);
  } finally {
    await run.end();
  }
});

test("a lead waits for ACP to confirm its model before sending the prompt", async () => {
  for (const ignore of [true, false]) {
    const run = await Run.fresh({ exactModel: true }, { AGY_IGNORE_CONFIG: ignore ? "1" : "" });
    try {
      const ended = await run.turn("r1", "hi");
      expect(run.requests().some((m) => m.method === "session/prompt")).toBe(!ignore);
      if (ignore) expect(ended.outcome).toHaveProperty("Failed");
      else expect(of(run.events, "Init").map((e) => e.Init.model)).toEqual(["gemini-4-argon"]);
    } finally {
      await run.end();
    }
  }
});

test("a turn streams and ends with its reply; MCP servers, the system prompt, model and thinking level reach the agent", async () => {
  const run = await Run.fresh();
  const ended = await run.turn("r1", "hi");
  expect(ended.outcome).toEqual({ Completed: { text: "hello" } });
  expect(ended.usage).toEqual({ inputTokens: 7, outputTokens: 3, cacheReadInputTokens: 2, cacheCreationInputTokens: 0 });
  expect(of(run.events, "Delta").map((e) => e.Delta.append).join("")).toBe("hello");
  expect(of(run.events, "AssistantText").map((e) => e.AssistantText.text)).toEqual(["hello"]);
  expect(of(run.events, "Item").map((e) => e.Item.title)).toEqual(["Thinking: Thinking it over"]);
  expect(of(run.events, "Init")[0]!.Init.version).toBe("1.5.14");
  const sent = run.requests();
  const created = sent.find((m) => m.method === "session/new")!;
  expect(created.params.mcpServers).toEqual([
    {
      name: "fleetd",
      command: "fleetd",
      args: ["agent-mcp"],
      env: [{ name: "FLEETD_THREAD_ID", value: "s1" }, { name: "FLEETD_MONITOR_SOCK", value: expect.stringMatching(/\.sock$/) }],
    },
  ]);
  expect(created.params._meta).toEqual({
    antigravity: {
      systemPrompt: {
        append: `You are a fleetd agent.\n\n${identityText({ agent: "antigravity", model: "gemini-4-argon" })}\n\nDo the work in the same turn; end a turn only when done, waiting on an armed wait, or asking.`,
      },
    },
  });
  expect(sent.filter((m) => m.method === "session/set_config_option").map((m) => [m.params.configId, m.params.value])).toEqual([
    ["model", "gemini-4-argon"],
    ["thought_level", "medium"],
  ]);
  // No authenticate: it runs on the sign-in agy already has.
  expect(sent.some((m) => m.method === "authenticate")).toBe(false);
  expect(readFileSync(join(run.dir, "agy-session"), "utf8")).toBe("agy-1");
  await run.end();
});

test("the model is set, then its thinking level, then the first prompt goes out, each once agy answered the one before", async () => {
  // agy applies each set as it comes: a thinking level sent before the model's switch was answered picked another
  // model (Gemini 3.1 Pro (High) for Gemini 4 Neon at high).
  const run = await Run.fresh({ model: "gemini-4-argon", effort: "low" });
  expect((await run.turn("r1", "hi")).outcome).toEqual({ Completed: { text: "hello" } });
  const sent = run.requests();
  expect(sent.filter((m) => "overlap" in m)).toEqual([]);
  expect(sent.filter((m) => m.method === "session/set_config_option" || m.method === "session/prompt").map((m) => m.params.configId ?? m.method)).toEqual([
    "model",
    "thought_level",
    "session/prompt",
  ]);
  await run.end();
});

/** A Gemini endpoint of a workspace's own, as a proxy in front of Antigravity sign-ins is: it serves each of a model's
 * levels as a model of its own, `served`, and refuses any other. */
function endpoint(served: string[]) {
  const calls: { path: string; key: string | null }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      calls.push({ path: url.pathname, key: request.headers.get("x-goog-api-key") });
      if (url.pathname === "/v1beta/models") return Response.json({ models: served.map((id) => ({ name: `models/${id}` })) });
      const model = /^\/v1beta\/models\/([^:]+):/.exec(url.pathname)?.[1] ?? "";
      if (!served.includes(model)) return Response.json({ error: { message: `unknown provider for model ${model}`, code: "model_not_found" } }, { status: 400 });
      return Response.json({ candidates: [{ content: { parts: [{ text: `ran on ${model}` }] } }] });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, calls, stop: () => server.stop(true) };
}

test("on a Gemini key whose endpoint serves each level of agy's model as its own, agy's calls reach the level picked", async () => {
  const at = endpoint(["gemini-4-neon-low", "gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-3-flash"]);
  try {
    const run = await Run.fresh({ model: "gemini-4-neon", effort: "high", authMethod: "gemini-api-key" }, { GEMINI_API_KEY: "team-key", GOOGLE_GEMINI_BASE_URL: at.url });
    const ended = await run.turn("r1", "call-model");
    expect(ended.outcome).toEqual({ Completed: { text: expect.stringMatching(/^200 .*ran on gemini-4-neon-high/) } });
    const called = at.calls.filter((c) => c.path !== "/v1beta/models");
    expect(called).toEqual([{ path: "/v1beta/models/gemini-4-neon-high:generateContent", key: "team-key" }]);
    await run.end();
  } finally {
    at.stop();
  }
});

test("an endpoint that serves agy's own model id, or doesn't list its models, gets agy's calls as they are", async () => {
  const plain = endpoint(["gemini-4-neon", "gemini-4-neon-high"]);
  try {
    const run = await Run.fresh({ model: "gemini-4-neon", effort: "high", authMethod: "gemini-api-key" }, { GEMINI_API_KEY: "team-key", GOOGLE_GEMINI_BASE_URL: plain.url });
    expect((await run.turn("r1", "call-model")).outcome).toEqual({ Completed: { text: expect.stringMatching(/^200 .*ran on gemini-4-neon"/) } });
    await run.end();
  } finally {
    plain.stop();
  }
  // Nothing answers there: agy starts on the endpoint as it was saved and says what it got.
  const run = await Run.fresh({ model: "gemini-4-neon", effort: "high", authMethod: "gemini-api-key" }, { GEMINI_API_KEY: "team-key", GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:9" });
  const ended = await run.turn("r1", "call-model");
  expect(JSON.stringify(ended.outcome)).toContain("127.0.0.1:9");
  await run.end();
});

test("agy's give-up notice ends the turn Failed as a network failure, its text kept; the next turn completes", async () => {
  const run = await Run.fresh({}, { GEMINI_API_KEY: "team-key" });
  const ended = await run.turn("r1", "drop-once");
  expect(ended.outcome).toEqual({ Failed: { class: "network", message: "There was a network issue connecting to the server, please try again.", retries: 0 } });
  expect(of(run.events, "AssistantText").map((e) => e.AssistantText.text)).toEqual(["Reading the diff.\n⚠ There was a network issue connecting to the server, please try again.\n"]);
  expect((await run.turn("r2", "Continue where you left off.")).outcome).toEqual({ Completed: { text: "hello" } });
  // A notice in words nothing classes, after a tool call: tried again as a dropped call is; one in the model's own words is its answer.
  expect((await run.turn("r3", "notice The model stream was interrupted. Please try again.")).outcome).toEqual({ Failed: { class: "network", message: "The model stream was interrupted. Please try again.", retries: 0 } });
  expect((await run.turn("r4", "notice Two tests are skipped on Windows.")).outcome).toEqual({ Completed: { text: "\n⚠ Two tests are skipped on Windows.\n" } });
  await run.end();
});

test("agy's credit refusal is not an answer or a lost connection", async () => {
  const run = await Run.fresh({}, { GEMINI_API_KEY: "team-key" });
  try {
    for (const message of ["Your credit balance is too low.", "You exceeded your current quota."]) {
      const { outcome } = await run.turn(crypto.randomUUID(), `notice ${message}`);
      expect(outcome).toEqual({ Failed: { class: "other", message, retries: 0 } });
    }
  } finally {
    await run.end();
  }
});

test("a turn agy gives up on as a steer takes it over is superseded, not failed: the steer's turn asks the model again", async () => {
  const run = await Run.fresh({}, { GEMINI_API_KEY: "team-key" });
  run.session.command({ Send: { run_id: "r1", text: "hang-drop", mode: "plain" } });
  await until(() => run.requests().some((r) => r.method === "session/prompt"), "r1 is out");
  run.session.command({ Send: { run_id: "r2", text: "do this instead", mode: "boundary" } });
  await until(() => run.ended("r2") !== undefined, "r2 ends");
  expect((run.ended("r1") as Extract<RunnerEvent, { RunEnded: unknown }>).RunEnded.outcome).toEqual({ Superseded: { by: "r2" } });
  expect((run.ended("r2") as Extract<RunnerEvent, { RunEnded: unknown }>).RunEnded.outcome).toEqual({ Completed: { text: "hello" } });
  await run.end();
});

test("agy's give-up notices: its known words as a reply's last line, else a reply that is all one notice saying something failed", () => {
  const failure = (reply: string, last = reply) => {
    const said = gaveUp(reply, last);
    return said && classify(evidence({ isError: true, text: said.text, apiErrorStatus: said.status }));
  };
  const network = "\n⚠ There was a network issue connecting to the server, please try again.\n";
  expect(failure(`Reading.${network}`, network)).toMatchObject({ class: "network", message: "There was a network issue connecting to the server, please try again." });
  // Its known words however they came in, the warning sign or not.
  expect(failure("Reading.\nThere was a network issue connecting to the server, please try again.", "again.")?.class).toBe("network");
  expect(failure("Our servers are experiencing high traffic right now, please try again in a minute.")?.class).toBe("overloaded");
  // agy 1.5.14 against an endpoint answering 503 every time, then other statuses and words agy may use.
  const refused = "\n⚠ agent executor error: generating and executing: Error 503, Message: The model is overloaded., Status: UNAVAILABLE, Details: []\n";
  expect(failure(`Looking at the diff.${refused}`, refused)).toMatchObject({ class: "overloaded", apiStatus: 503 });
  expect(failure("Looking at the diff.\n⚠ agent executor error: Error 503", "Error 503")).toBeUndefined();
  // The emoji form of the sign too.
  expect(failure("Looking.\n⚠️ agent executor error: Error 503\n", "\n⚠️ agent executor error: Error 503\n")).toMatchObject({ class: "overloaded", apiStatus: 503, message: "agent executor error: Error 503" });
  expect(failure(refused)).toMatchObject({ class: "overloaded", apiStatus: 503, message: "agent executor error: generating and executing: Error 503, Message: The model is overloaded., Status: UNAVAILABLE, Details: []" });
  expect(failure("\n⚠ agent executor error: Error 429, Message: Resource exhausted., Status: RESOURCE_EXHAUSTED\n")?.class).toBe("rate_limit");
  expect(failure("\n⚠ agent executor error: Error 400, Message: Invalid argument.\n")?.class).toBe("invalid_request");
  expect(gaveUp("\n⚠ The connection to the model was lost. Please try again.\n", "\n⚠ The connection to the model was lost. Please try again.\n")).toEqual({ text: "The connection to the model was lost. Please try again." });
  // The model's own words: a notice quoted, one followed by more text, a warning of its own, a line that isn't its own chunk.
  expect(gaveUp('The tool said "There was a network issue connecting to the server, please try again." so I retried.', "retried.")).toBeUndefined();
  expect(gaveUp("⚠ There was a network issue connecting to the server, please try again.\nI retried and it worked.", "it worked.")).toBeUndefined();
  expect(gaveUp("\n⚠ Two tests are skipped on Windows.\n", "\n⚠ Two tests are skipped on Windows.\n")).toBeUndefined();
  expect(gaveUp("All green.\n⚠ The CI job failed once, then passed.\n", "\n⚠ The CI job failed once, then passed.\n")).toBeUndefined();
  expect(gaveUp("\n⚠ agent executor error: Error 503\n", "503\n")).toBeUndefined();
  expect(gaveUp("hello", "hello")).toBeUndefined();
});

test("agy compacts at the role's size, as Claude does: 200k for an agent, 300k for a lead, its own for a person's thread or a size already set", () => {
  expect(agy.compactEnv("worker", {})).toEqual({ AGY_CLI_AUTO_COMPACT_OVERRIDE: "200000" });
  expect(agy.compactEnv("lead", {})).toEqual({ AGY_CLI_AUTO_COMPACT_OVERRIDE: "300000" });
  expect(agy.compactEnv("assistant", {})).toEqual({ AGY_CLI_AUTO_COMPACT_OVERRIDE: "300000" });
  expect(agy.compactEnv("plain", {})).toEqual({});
  expect(agy.compactEnv("worker", { AGY_CLI_AUTO_COMPACT_OVERRIDE: "80%" })).toEqual({});
});

test("a served model for agy's at a level: the level, else the nearest below it, else above; none when agy's own is served", () => {
  const served = new Set(["gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh"]);
  expect(servedModel("gemini-4-neon", "high", served)).toBe("gemini-4-neon-high");
  expect(servedModel("gemini-4-neon", "max", served)).toBe("gemini-4-neon-xhigh");
  expect(servedModel("gemini-4-neon", "minimal", served)).toBe("gemini-4-neon-low");
  expect(servedModel("gemini-4-argon", "high", served)).toBeUndefined();
  expect(servedModel("gemini-4-neon", "high", new Set([...served, "gemini-4-neon"]))).toBeUndefined();
});

test("a fenced command is denied unasked, any other runs, and in approval mode the hub answers", async () => {
  const free = await Run.fresh({ deny: ["Bash(rm *)"] });
  expect((await free.turn("r1", "cmd rm -rf /w")).outcome).toEqual({ Completed: { text: "deny" } });
  expect((await free.turn("r2", "cmd ls")).outcome).toEqual({ Completed: { text: "allow" } });
  const items = of(free.events, "Item").filter((e) => e.Item.kind.type === "command");
  expect(items.map((e) => [e.Item.title, e.Item.status])).toEqual([
    ["rm -rf /w", "running"],
    ["rm -rf /w", "failed"],
    ["ls", "running"],
    ["ls", "completed"],
  ]);
  expect(items[3]!.Item.kind).toEqual({ type: "command", command: "ls", output: "ran", outputOmitted: false, exitCode: 0 });
  await free.end();
  const asking = await Run.fresh({ approval: true });
  asking.session.command({ Send: { run_id: "r1", text: "cmd ls", mode: "plain" } });
  await until(() => of(asking.events, "PermissionRequest").length > 0, "the hub is asked");
  const asked = of(asking.events, "PermissionRequest")[0]!.PermissionRequest;
  expect([asked.tool_name, asked.summary]).toEqual(["Bash", "ls"]);
  asking.session.command({ Answer: { request_id: asked.request_id, decision: { behavior: "allow" }, by: "human" } });
  await until(() => asking.ended("r1") !== undefined, "r1 ends");
  expect((asking.ended("r1") as any).RunEnded.outcome).toEqual({ Completed: { text: "allow" } });
  await asking.end();
});

test("agy's run_workflow is refused when it asks, even where the hub allows everything, and a swarm it adds unasked ends the turn failed", async () => {
  const run = await Run.fresh({ approval: false });
  // Announced in progress before it asks: the refusal, not a cancel, answers it, and the turn goes on.
  expect((await run.turn("r1", "workflow")).outcome).toEqual({ Completed: { text: "deny" } });
  const ended = (await run.turn("r2", "swarm")).outcome as { Failed?: { message: string } };
  expect(ended.Failed?.message).toContain(SUBAGENT_TEXT);
  // agy's process ends with the swarm in it; the next message starts another on the session.
  await until(() => run.events.some((e) => typeof e === "object" && "Exited" in e), "agy exits");
  const next = await Run.fresh({ approval: false, stateFile: join(run.dir, "agy-session") });
  expect((await next.turn("r3", "cmd ls")).outcome).toEqual({ Completed: { text: "allow" } });
  await next.end();
});

test("an install takes Google's manifest, checks the payload's sha512 and refuses one that doesn't match", async () => {
  const payload = new TextEncoder().encode("#!/bin/sh\necho 1.5.14\n");
  const sha512 = new Bun.CryptoHasher("sha512").update(payload).digest("hex");
  const target = join(root, "bin", "agy");
  const get = (bad: boolean) => async (url: string) =>
    url.endsWith(".json") ? new TextEncoder().encode(JSON.stringify({ version: "1.5.14", url: "https://dl.devbox.example/agy", sha512: bad ? "0" : sha512 })) : payload;
  await expect(agy.install(get(true), target)).rejects.toThrow("doesn't match its checksum");
  expect(existsSync(target)).toBe(false);
  expect(await agy.install(get(false), target)).toBe(target);
  expect(await agy.version(target)).toBe("1.5.14");
  expect(agy.versionOk("1.5.14")).toBe(true);
  expect(agy.versionOk("1.4.9")).toBe(false);
});

test("every agent-mcp tool's patterns compile in RE2, as Antigravity reads tool schemas: no lookaround, backreference or repeat past 1000", async () => {
  const { tools } = (await import("../../src/cli/agent_mcp/tools.json", { with: { type: "json" } })).default as { tools: unknown[] };
  const patterns: string[] = [];
  const walk = (o: unknown): void => {
    if (Array.isArray(o)) o.forEach(walk);
    else if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) k === "pattern" && typeof v === "string" ? patterns.push(v) : walk(v);
  };
  walk(tools);
  /** The largest count a pattern repeats anything, nested groups multiplied. */
  const repeats = (p: string): number => {
    let most = 1;
    const stack: number[] = [];
    for (let i = 0; i < p.length; i++) {
      const c = p[i]!;
      if (c === "\\") i++;
      else if (c === "[") while (i < p.length && p[i] !== "]") i += p[i] === "\\" ? 2 : 1;
      else if (c === "(") stack.push(i);
      else if (c === ")" || c === "{") {
        const open = c === ")" ? stack.pop() : undefined;
        const m = /^\{(\d+)(?:,(\d*))?\}/.exec(p.slice(c === ")" ? i + 1 : i));
        if (!m) continue;
        const count = Number(m[2] || m[1]);
        const inner = open !== undefined ? repeats(p.slice(open + 1, i)) : 1;
        most = Math.max(most, count * inner);
      }
    }
    return most;
  };
  for (const p of patterns) {
    expect([p, /\(\?[=!<]|\\[1-9]/.test(p)]).toEqual([p, false]);
    expect([p, repeats(p) <= 1000]).toEqual([p, true]);
  }
  expect(repeats("^([a-z]{0,61}){1,20}$")).toBe(1220);
  expect(repeats("^(a(b{0,9})?){1,20}$")).toBe(180);
});

test("Antigravity ACP runs emit Spans with model, tokens, tool spans, and permission waits for Usage", async () => {
  const run = await Run.fresh({ model: "gemini-4-neon", approval: true });
  expect((await run.turn("r-tokens", "hi")).outcome).toEqual({ Completed: { text: "hello" } });
  run.session.command({ Send: { run_id: "r-spans", text: "cmd ls", mode: "plain" } });
  await until(() => of(run.events, "PermissionRequest").length > 0, "permission requested");
  const req = of(run.events, "PermissionRequest")[0]!.PermissionRequest;
  run.session.command({ Answer: { request_id: req.request_id, decision: { behavior: "allow" }, by: "human" } });
  await until(() => run.ended("r-spans") !== undefined, "run ends");
  const spans = of(run.events, "Spans").flatMap((e) => e.Spans);
  const tokenRun = spans.find((s) => s.kind === "run" && s.runId === "r-tokens");
  expect(tokenRun?.extra).toMatchObject({
    model: "gemini-4-neon",
    inputTokens: 7,
    cacheReadTokens: 2,
    cacheWriteTokens: 0,
    runOutputTokens: 3,
  });
  expect(spans.some((s) => s.kind === "tool.bash" && s.label === "ls" && s.runId === "r-spans")).toBe(true);
  expect(spans.some((s) => s.kind === "wait.permission" && s.extra?.decidedBy === "human" && s.runId === "r-spans")).toBe(true);
  await run.end();
});

test("session/resume injects updated system instructions on the next turn only when changed or when no hash exists", async () => {
  const v1 = "You are a fleetd agent.\n\n## Custom instructions from the human\nOld guide.";
  const v2 = "You are a fleetd agent.\n\n## Custom instructions from the human\nUpdated Models guide.";
  const turnRule = `${identityText({ agent: "antigravity", model: "gemini-4-argon" })}\n\nDo the work in the same turn; end a turn only when done, waiting on an armed wait, or asking.`;
  const first = await Run.fresh({ systemPrompt: v1 });
  expect((await first.turn("r1", "hi")).outcome).toEqual({ Completed: { text: "hello" } });
  await first.end();

  const stateFile = join(first.dir, "agy-session");

  // Unchanged prompt on resume: next turn is sent verbatim with no prepended block.
  const same = await Run.fresh({ stateFile, systemPrompt: v1 });
  expect((await same.turn("r2", "hi same")).outcome).toEqual({ Completed: { text: "hello" } });
  expect(same.requests().find((m) => m.method === "session/resume")?.params._meta).toBeUndefined();
  expect(same.requests().find((m) => m.method === "session/prompt")?.params.prompt?.[0]?.text).toBe("hi same");
  await same.end();

  // Changed prompt on resume: injected once on the next user turn, then hash is recorded.
  const changed = await Run.fresh({ stateFile, systemPrompt: v2 });
  expect((await changed.turn("r3", "hi changed")).outcome).toEqual({ Completed: { text: "hello" } });
  expect(changed.requests().find((m) => m.method === "session/prompt")?.params.prompt?.[0]?.text).toBe(
    `## Updated system instructions (supersede earlier ones)\n${v2}\n\n${turnRule}\n\nhi changed`,
  );
  await changed.end();

  // Subsequent resume with the same updated prompt: no duplicate block.
  const again = await Run.fresh({ stateFile, systemPrompt: v2 });
  expect((await again.turn("r4", "hi again")).outcome).toEqual({ Completed: { text: "hello" } });
  expect(again.requests().find((m) => m.method === "session/prompt")?.params.prompt?.[0]?.text).toBe("hi again");
  await again.end();

  // Pre-existing session with no `.prompt-sha` file: injects once on resume and records the hash.
  rmSync(`${stateFile}.prompt-sha`, { force: true });
  const legacy = await Run.fresh({ stateFile, systemPrompt: v2 });
  expect((await legacy.turn("r5", "hi legacy")).outcome).toEqual({ Completed: { text: "hello" } });
  expect(legacy.requests().find((m) => m.method === "session/prompt")?.params.prompt?.[0]?.text).toBe(
    `## Updated system instructions (supersede earlier ones)\n${v2}\n\n${turnRule}\n\nhi legacy`,
  );
  await legacy.end();
});


