// OpenAI through fx.sh: the session host's ACP driver (runner/host/acp.ts) against a stand-in fx (./fake-fx.ts, its
// shapes the real fx 0.0.18's), and the pure launch (runner/fx_spec.ts): what fx takes where it differs from agy, how
// its errors and a plan's limit end a turn, and the install's checksum.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as fx from "../../src/node/runner/fx.ts";
import { marker } from "../../src/node/runner/host.ts";
import { AcpDriver, fenced, harnessSubagent, identityText, SUBAGENT_TEXT, type AcpSpec } from "../../src/node/runner/host/acp.ts";
import { classify } from "../../src/node/runner/host/failure.ts";
import { RELAY_FILE } from "../../src/node/runner/host/fx_relay.ts";
import type { RunnerEvent } from "../../src/node/runner/host/events.ts";
import { ACP_ENV, startSession, type Session } from "../../src/node/runner/host/session.ts";
import { failureEnd } from "../../src/node/sessions/state.ts";
import { death, decide, RECOVERY_MAX } from "../../src/hub/tasks/recovery.ts";
import { reviewUsage } from "../../src/hub/workspace_usage/read.ts";

const FAKE = join(import.meta.dir, "fake-fx.ts");
const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-fx-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

async function until(check: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(5);
  }
}

type Ended = Extract<RunnerEvent, { RunEnded: unknown }>["RunEnded"];

/** One session of the stand-in fx, driven as the host drives it. */
class Run {
  readonly dir = join(root, `run-${++n}`);
  readonly events: RunnerEvent[] = [];
  session!: Session;
  constructor() {
    mkdirSync(this.dir);
  }
  static async fresh(over: Partial<AcpSpec> = {}, env: Record<string, string> = {}): Promise<Run> {
    const run = new Run();
    const spec = {
      ...fx.spec({
        cwd: run.dir,
        addDirs: [],
        mcpConfig: JSON.stringify({ mcpServers: { fleetd: { type: "stdio", command: "fleetd", args: ["agent-mcp"] }, github: { type: "stdio", command: "gh-mcp", args: [] } } }),
        systemPrompt: "You are a fleetd agent.",
        model: "openai/gpt-6-luna",
        effort: "high",
        approval: false,
        deny: [],
        allow: [],
        ask: [],
        stateFile: join(run.dir, "fx-session"),
      }),
      ...over,
    };
    writeFileSync(join(run.dir, "acp.json"), JSON.stringify(spec));
    const saved = { ...process.env };
    Object.assign(process.env, { [ACP_ENV]: join(run.dir, "acp.json"), FX_LOG: join(run.dir, "log.jsonl"), ...env });
    try {
      run.session = await startSession(process.execPath, [FAKE], "s1", marker(`fx-${n}`), (e) => run.events.push(e));
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
    return run;
  }
  requests(): Record<string, any>[] {
    const file = join(this.dir, "log.jsonl");
    // A steer test can read the file between creation and the stand-in's first write. Only parse complete lines.
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").slice(0, -1).map((l) => JSON.parse(l)) : [];
  }
  ended(runId: string): Ended | undefined {
    const e = this.events.find((e) => typeof e === "object" && "RunEnded" in e && e.RunEnded.run_id === runId);
    return (e as Extract<RunnerEvent, { RunEnded: unknown }> | undefined)?.RunEnded;
  }
  async turn(runId: string, text: string): Promise<Ended> {
    this.session.command({ Send: { run_id: runId, text, mode: "plain" } });
    await until(() => this.ended(runId) !== undefined, `${runId} ends`);
    return this.ended(runId)!;
  }
  async end(): Promise<void> {
    this.session.command({ Shutdown: { grace: { secs: 0, nanos: 0 } } });
    await until(() => this.events.some((e) => typeof e === "object" && "Exited" in e), "fx exits");
  }
}

const of = <K extends string>(events: RunnerEvent[], key: K) => events.filter((e): e is Extract<RunnerEvent, Record<K, unknown>> => typeof e === "object" && key in e);
const failure = (e: Ended) => (e.outcome as Extract<Ended["outcome"], { Failed: unknown }>).Failed;

/** What the stand-in's sessions (on `openai/gpt-6-luna`) are told they run on. */
const LUNA = identityText({ agent: "fx", model: "openai/gpt-6-luna" });

test("a lead launched on GPT-6.2 Sol is told it runs GPT-6.2 Sol in fx, after a memory that says the lead runs on Opus", async () => {
  // The "test" bot's lead: its Leads pick GPT-6.2 Sol, its workspace's memory still saying "The lead runs on Opus".
  const lead = "You are the lead of the bot test in fleetd.\n\n## Memory\n- The lead runs on Opus (the person set it, 2026-11-22).";
  const run = await Run.fresh({ systemPrompt: lead, model: "gpt-6.2-sol" });
  expect((await run.turn("r1", "what model are you")).outcome).toEqual({ Completed: { text: "hello" } });
  const sent: string = run.requests().find((m) => m.method === "session/new")!.params.systemPrompt[0].text;
  const own =
    "You are powered by the model named GPT-6.2 Sol. The exact model ID is gpt-6.2-sol. You run in fx, fleetd's agent harness for OpenAI's models: " +
    "you are not Claude and not Claude Code. Asked what model or harness you run on, say this, whatever a setting, a memory or an earlier instruction says " +
    "you were meant to run on; only fleetd's own updated system instructions replace it.";
  expect(sent).toContain(own);
  // After the memory, so the last word on what runs is the launch's.
  expect(sent.indexOf(own)).toBeGreaterThan(sent.indexOf("The lead runs on Opus"));
  await run.end();
});

test("an Antigravity session is told its Gemini model and agy; with no model, agy alone", () => {
  expect(identityText({ agent: "antigravity", model: "antigravity/gemini-4-neon" })).toStartWith(
    "You are powered by the model named Gemini 4 Neon. The exact model ID is gemini-4-neon. You run in Google Antigravity's agent (agy): you are not Claude",
  );
  expect(identityText({ model: "" })).toStartWith("You run in Google Antigravity's agent (agy): you are not Claude and not Claude Code.");
});

test("a Claude model in Antigravity is told it is Claude's model in agy, not Claude Code, never that it isn't Claude", () => {
  const own = identityText({ agent: "antigravity", model: "claude-opus-5-5" });
  expect(own).toStartWith(
    "You are powered by the model named Opus 5.5. The exact model ID is claude-opus-5-5. You run in Google Antigravity's agent (agy): you are not Claude Code.",
  );
  expect(own).not.toContain("not Claude and");
});

test("a model the account isn't offered: the conversation starts again with a system prompt naming the model it really runs on", async () => {
  const run = await Run.fresh({ model: "gpt-7-nova" });
  expect((await run.turn("r1", "what model are you")).outcome).toEqual({ Completed: { text: "hello" } });
  const sent = run.requests();
  const news = sent.filter((m) => m.method === "session/new").map((m) => m.params.systemPrompt[0].text as string);
  // fx says which models the account has only once a conversation is open: that first one, still empty, is left.
  expect(news.length).toBe(2);
  expect(news[0]).toContain("The exact model ID is gpt-7-nova.");
  const sol = identityText({ agent: "fx", model: "gpt-6.2-sol" }, "gpt-7-nova");
  expect(sol).toStartWith("gpt-7-nova was asked for, but this account isn't offered it. You are powered by the model named GPT-6.2 Sol. The exact model ID is gpt-6.2-sol.");
  expect(news[1]).toBe(`You are a fleetd agent.\n\n${sol}\n\nDo the work in the same turn; end a turn only when done, waiting on an armed wait, or asking.`);
  expect(news[1]).not.toContain("The exact model ID is gpt-7-nova.");
  // The turn itself carries nothing more.
  expect(sent.find((m) => m.method === "session/prompt")!.params.prompt[0].text).toBe("what model are you");
  await run.end();
});

test("a send while the conversation starts again on the model that runs waits for the new conversation", () => {
  const t = (ms: number) => ({ ms, at: new Date(ms).toISOString() });
  const spec: AcpSpec = { agent: "fx", cwd: "/tmp", addDirs: [], mcpServers: [], systemPrompt: "You are a fleetd agent.", model: "gpt-7-nova", effort: "high", approval: false, deny: [], allow: [], ask: [], stateFile: "/tmp/unused" };
  const config = [{ id: "model", category: "model", type: "select", currentValue: "gpt-6.2-sol", options: [{ value: "gpt-6.2-sol" }] }];
  const d = new AcpDriver(spec, undefined, classify);
  d.start();
  d.line(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { agentInfo: { version: "0.0.18" } } }), t(100));
  // The first conversation says the account has no gpt-7-nova: another starts, with Sol in its system prompt.
  const left = d.line(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "fx-left", configOptions: config } }), t(200));
  const again = left!.replies.find((r: any) => r.method === "session/new") as any;
  expect(again.params.systemPrompt[0].text).toContain("The exact model ID is gpt-6.2-sol.");
  // A send before it answers goes nowhere yet: not to the conversation left behind.
  const early = d.send("r1", "what model are you", "plain", t(250));
  expect(early.replies.filter((r: any) => r.method === "session/prompt")).toEqual([]);
  const ready = d.line(JSON.stringify({ jsonrpc: "2.0", id: again.id, result: { sessionId: "fx-sol", configOptions: config } }), t(300));
  const prompt = ready!.replies.find((r: any) => r.method === "session/prompt") as any;
  expect(prompt.params.sessionId).toBe("fx-sol");
  expect(prompt.params.prompt[0].text).toBe("what model are you");
});

test("a resumed lead that ran on a fallback model is told again once it runs on the model asked for", async () => {
  // Its account isn't offered GPT-6 Luna at first: it runs on GPT-6.2 Sol, and is told so.
  const first = await Run.fresh({ model: "gpt-6-luna" }, { FX_MODELS: "gpt-6.2-sol" });
  expect((await first.turn("r1", "hi")).outcome).toEqual({ Completed: { text: "hello" } });
  expect(first.requests().findLast((m) => m.method === "session/new")?.params.systemPrompt[0].text).toContain("The exact model ID is gpt-6.2-sol.");
  await first.end();
  const stateFile = join(first.dir, "fx-session");

  // Resumed once the account has Luna, the same model asked for: what it was last told (GPT-6.2 Sol) is corrected.
  const luna = await Run.fresh({ stateFile, model: "gpt-6-luna" });
  expect((await luna.turn("r2", "what model are you")).outcome).toEqual({ Completed: { text: "hello" } });
  expect(luna.requests().find((m) => m.method === "session/prompt")?.params.prompt?.[0]?.text).toBe(
    `## Updated system instructions (supersede earlier ones)\nYou are a fleetd agent.\n\n${identityText({ agent: "fx", model: "gpt-6-luna" })}\n\nDo the work in the same turn; end a turn only when done, waiting on an armed wait, or asking.\n\nwhat model are you`,
  );
  await luna.end();

  // Resumed on Luna again: told once, not again.
  const again = await Run.fresh({ stateFile, model: "gpt-6-luna" });
  expect((await again.turn("r3", "hi again")).outcome).toEqual({ Completed: { text: "hello" } });
  expect(again.requests().find((m) => m.method === "session/prompt")?.params.prompt?.[0]?.text).toBe("hi again");
  await again.end();
});

test("a profile's model picks fx: OpenAI's gpt- models and openai/<model>, nothing else", () => {
  expect(["gpt-6.2-sol", "openai/o9-mini", "openai/gpt-6-luna"].map(fx.fxModel)).toEqual(["gpt-6.2-sol", "o9-mini", "gpt-6-luna"]);
  expect(["claude-opus-5-5", "gemini-4-neon", "antigravity/gpt-oss", "openai/", "gpt-"].map(fx.fxModel)).toEqual([undefined, undefined, undefined, undefined, undefined]);
});

test("fx starts on the person's sign-in or a key, with no OpenAI variable of the machine's and no self-update", () => {
  const machine = { PATH: "/bin", OPENAI_API_KEY: "sk-machine", OPENAI_BASE_URL: "https://elsewhere", CODEX_HOME: "/x", FX_PROVIDER: "openai" };
  const signin = fx.spawnEnv(machine, { kind: "signin" }, "/homes/p_1");
  expect([signin.OPENAI_API_KEY, signin.FLEETD_FX_API_KEY, signin.OPENAI_BASE_URL, signin.CODEX_HOME, signin.FX_HOME, signin.FX_PROVIDER, signin.FX_AUTO_UPGRADE]).toEqual([undefined, undefined, undefined, undefined, "/homes/p_1", "codex", "0"]);
  const key = fx.spawnEnv(machine, { kind: "key", key: "sk-team" }, "/sessions/s1/fx", [["OPENAI_API_KEY", "sk-bot"], ["OPENAI_BASE_URL", "https://bot.example/v1"], ["FX_PROVIDER", "codex"]]);
  expect([key.FLEETD_FX_API_KEY, key.OPENAI_API_KEY, key.OPENAI_BASE_URL, key.FX_PROVIDER, key.FX_HOME]).toEqual(["sk-team", "sk-bot", "https://bot.example/v1", "openai", "/sessions/s1/fx"]);
  // A key fx sends its own way: the endpoint it names, the key from FLEETD_FX_API_KEY, never in the file.
  const settings = fx.settingsFor({ kind: "key", key: "sk-team", endpoint: "http://127.0.0.1:9/v1" }, "openai/gpt-6-luna", "s1");
  expect(JSON.stringify(settings)).not.toContain("sk-team");
  expect(settings).toMatchObject({ provider: "openai", models: { openai: "gpt-6-luna" }, auto_upgrade: false, providers: { openai: { base_url: "http://127.0.0.1:9/v1", auth: { type: "bearer", env: fx.AUTH_ENV } } } });
  // fx knows nothing of a model on a provider of its own naming: each level the profile picks from goes as its request
  // fragment (effort and a summary), and every call carries the session's own cache key, the same at each start.
  const luna = (settings as any).providers.openai.model_metadata["gpt-6-luna"];
  expect(Object.keys(luna.reasoning_efforts)).toEqual(["low", "medium", "high", "xhigh", "max"]);
  expect(luna.reasoning_efforts.xhigh).toEqual({ reasoning: { effort: "xhigh", summary: "auto" } });
  expect(luna.request).toEqual({ prompt_cache_key: fx.cacheKey("s1") });
  expect(fx.cacheKey("s1")).toBe(fx.cacheKey("s1"));
  expect(fx.cacheKey("s1")).not.toBe(fx.cacheKey("s2"));
  expect(fx.cacheKey("s1")).toMatch(/^fleetd-[0-9a-f]{32}$/);
  // The key never goes in the clear over a network.
  expect(["https://gw.example/v1", "http://localhost:8080/v1", "http://127.0.0.1/v1"].map(fx.endpointProblem)).toEqual([undefined, undefined, undefined]);
  expect(fx.endpointProblem("http://gw.example/v1")).toBeDefined();
  // Plain http on the person's own network: a proxy on the tailnet, a LAN box.
  expect(["http://devbox.tail1234.ts.net:8317/v1", "http://100.101.102.103:8317/v1", "http://192.168.1.20/v1", "http://devbox.local/v1"].map(fx.endpointProblem)).toEqual([undefined, undefined, undefined, undefined]);
});

test("a speed reaches OpenAI: on a ChatGPT sign-in fx's --fast (Ultrafast too, which runs at Fast there), on a key the model's service_tier", () => {
  const signin = { kind: "signin" } as const;
  const key = { kind: "key", key: "sk-team" } as const;
  expect(fx.args("openai/gpt-6.2-sol")).toEqual(["acp", "--ask", "--model", "gpt-6.2-sol"]);
  expect(fx.args("gpt-6.2-sol", "fast", signin)).toEqual(["acp", "--ask", "--model", "gpt-6.2-sol", "--fast"]);
  expect([fx.speedOn(signin, "ultrafast"), fx.speedOn(key, "ultrafast"), fx.speedOn(signin, undefined)]).toEqual(["fast", "ultrafast", undefined]);
  expect(fx.args("gpt-6.2-sol", fx.speedOn(signin, "ultrafast"), signin)).toContain("--fast");
  // On a key fx's --fast sends no tier: the settings carry it, and the argv none.
  for (const speed of [undefined, "fast", "ultrafast"] as const) expect(fx.args("gpt-6.2-sol", speed, key)).toEqual(["acp", "--ask", "--model", "gpt-6.2-sol"]);
  const request = (speed?: fx.Speed) => (fx.settingsFor(key, "openai/gpt-6.2-sol", "s1", speed) as { providers: { openai: { model_metadata: Record<string, { request: unknown }> } } }).providers.openai.model_metadata["gpt-6.2-sol"]!.request;
  expect(request()).toEqual({ prompt_cache_key: fx.cacheKey("s1") });
  expect(request("fast")).toEqual({ prompt_cache_key: fx.cacheKey("s1"), service_tier: "priority" });
  expect(request("ultrafast")).toEqual({ prompt_cache_key: fx.cacheKey("s1"), service_tier: "ultrafast" });
});

test("a turn streams and ends with its reply; the system prompt goes in session/new and the effort by fx's own option", async () => {
  const run = await Run.fresh();
  const ended = await run.turn("r1", "hi");
  expect(ended.outcome).toEqual({ Completed: { text: "hello" } });
  expect(ended.tool_calls).toBe(0);
  // fx's cache keys are cacheRead/cacheWrite, not agy's cachedRead/cachedWrite.
  expect(ended.usage).toEqual({ inputTokens: 7, outputTokens: 3, cacheReadInputTokens: 2, cacheCreationInputTokens: 0 });
  const sent = run.requests();
  const created = sent.find((m) => m.method === "session/new")!;
  expect(created.params.systemPrompt).toEqual([
    { type: "text", text: `You are a fleetd agent.\n\n${LUNA}\n\nDo the work in the same turn; end a turn only when done, waiting on an armed wait, or asking.` },
  ]);
  expect(created.params.systemPromptMode).toBe("append");
  expect(created.params._meta).toBeUndefined();
  expect(sent.filter((m) => m.method === "session/set_config_option").map((m) => [m.params.configId, m.params.value])).toEqual([
    ["model", "gpt-6-luna"],
    ["effort", "high"],
  ]);
  expect(readFileSync(join(run.dir, "fx-session"), "utf8")).toBe("fx-1");
  await run.end();
});

test("the model is fx's `model` option, not its `provider` or `fast` of the same category: no false warning, the effort set", () => {
  // fx 0.0.18's session/new answer when started `--model gpt-6-luna` (fx_spec's args), its options in fx's order.
  const fxAnswer = (model: string) => ({
    sessionId: "fx-1",
    configOptions: [
      { id: "provider", name: "Provider", category: "model", type: "select", currentValue: "codex", options: [{ value: "gateway", name: "Vercel AI Gateway" }, { value: "codex", name: "Codex subscription" }, { value: "grok", name: "Grok subscription" }] },
      { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-luna"].map((v) => ({ value: v, name: v })) },
      { id: "mode", name: "Session Mode", category: "mode", type: "select", currentValue: "ask", options: [{ value: "auto", name: "Auto" }, { value: "ask", name: "Ask" }, { value: "full-access", name: "Full access" }] },
      { id: "effort", name: "Reasoning Effort", category: "thought_level", type: "select", currentValue: "auto", options: ["auto", "low", "medium", "high", "xhigh", "max", "ultra"].map((v) => ({ value: v, name: v === "auto" ? "default" : v })) },
      { id: "fast", name: "Fast Mode", category: "model", type: "select", currentValue: "false", options: [{ value: "false", name: "off" }, { value: "true", name: "on" }] },
    ],
  });
  const now = { at: "2026-12-09T00:00:00Z", ms: 0 };
  const open = (current: string) => {
    const warned: string[] = [];
    const spec = fx.spec({ cwd: "/w", addDirs: [], mcpConfig: JSON.stringify({ mcpServers: {} }), model: "openai/gpt-6-luna", effort: "high", approval: false, deny: [], allow: [], ask: [], stateFile: "/w/fx-session" });
    const driver = new AcpDriver(spec, undefined, classify, () => {}, (m) => warned.push(m));
    const init = driver.start().replies[0] as { id: number };
    const created = driver.line(JSON.stringify({ jsonrpc: "2.0", id: init.id, result: { agentInfo: { name: "fx", version: "0.0.18" } } }), now)!.replies[0] as { id: number };
    // Each set goes out once fx answered the one before.
    type Reply = { id: number; method?: string; params: { configId: string; value: string } };
    const set: string[][] = [];
    let out = driver.line(JSON.stringify({ jsonrpc: "2.0", id: created.id, result: fxAnswer(current) }), now)!;
    for (let sent = (out.replies as Reply[]).filter((r) => r.method === "session/set_config_option"); sent.length > 0; sent = (out.replies as Reply[]).filter((r) => r.method === "session/set_config_option")) {
      expect(sent.length).toBe(1);
      set.push([sent[0]!.params.configId, sent[0]!.params.value]);
      out = driver.line(JSON.stringify({ jsonrpc: "2.0", id: sent[0]!.id, result: {} }), now)!;
    }
    return { warned, set };
  };
  // On the model its argv named: nothing to set but the effort, and nothing to warn of.
  expect(open("gpt-6-luna")).toEqual({ warned: [], set: [["effort", "high"]] });
  // On another (a session fx kept on its own default): the model set by its own option.
  expect(open("gpt-6.2-sol")).toEqual({ warned: [], set: [["model", "gpt-6-luna"], ["effort", "high"]] });
});

test("a busy fx takes people before old wakes without starving them or repeating a turn", () => {
  const t = (ms: number) => ({ ms, at: new Date(ms).toISOString() });
  const spec: AcpSpec = { agent: "fx", cwd: root, addDirs: [], mcpServers: [], model: "gpt-6-luna", effort: "high", approval: false, deny: [], allow: [], ask: [], stateFile: join(root, "unused") };
  const driver = new AcpDriver(spec, undefined, classify);
  const answer = (id: number, result: object, ms: number) => driver.line(JSON.stringify({ jsonrpc: "2.0", id, result }), t(ms))!;
  driver.start();
  answer(1, { agentInfo: { version: "0.0.18" } }, 0);
  answer(2, { sessionId: "devbox", configOptions: [] }, 1);
  driver.send("original", "original", "plain", t(2));
  for (const id of ["wake1", "wake2", "wake3"]) driver.send(id, id, "plain", t(10));
  for (const id of ["person1", "withdrawn", "person2", "person3", "person4"]) expect(driver.send(id, id, "boundary", t(20)).replies).toEqual([]);
  expect(driver.withdraw("withdrawn", t(21))).toBeDefined();
  const started: string[] = [], ended: string[] = [];
  for (let i = 0; i < 8; i++) {
    const turn = answer(i + 3, { stopReason: "end_turn" }, (i + 1) * 60_000);
    started.push(...of(turn.events, "RunStarted").map((e) => e.RunStarted.run_id));
    ended.push(...of(turn.events, "RunEnded").map((e) => e.RunEnded.run_id));
  }
  expect(started).toEqual(["person1", "person2", "person3", "wake1", "person4", "wake2", "wake3"]);
  expect(ended).toEqual(["original", ...started]);
  expect(driver.hasOpenRun()).toBe(false);

  driver.send("busy", "busy", "plain", t(500_000));
  driver.send("wake", "routine", "plain", t(501_000));
  driver.send("update", "Unsent context\n\n## Custom instructions from the human (replace all earlier custom instructions, including those at session start)\nNew rules\n\n## Current message\nother wake", "plain", t(502_000));
  driver.send("person", "question", "boundary", t(503_000));
  const order = [11, 12, 13, 14].flatMap((id) => of(answer(id, { stopReason: "end_turn" }, id * 60_000).events, "RunEnded").map((e) => e.RunEnded.run_id));
  expect(order).toEqual(["busy", "update", "person", "wake"]);
});

test("a send with mode boundary waits for the turn to end and runs as its own, as fx refuses a prompt mid-turn", async () => {
  const run = await Run.fresh();
  const go = join(run.dir, "go");
  run.session.command({ Send: { run_id: "r1", text: `until ${go}`, mode: "plain" } });
  await until(() => of(run.events, "Delta").length > 0, "the turn streams");
  run.session.command({ Send: { run_id: "r2", text: "hi", mode: "boundary" } });
  expect(of(run.events, "Queued").map((e) => e.Queued.run_id)).toEqual(["r2"]);
  writeFileSync(go, "");
  await until(() => run.ended("r2") !== undefined, "r2 ends");
  expect(run.ended("r1")!.outcome).toEqual({ Completed: { text: "working done" } });
  expect(run.ended("r2")!.outcome).toEqual({ Completed: { text: "hello" } });
  // fx was never sent a prompt mid-turn, which it refuses.
  expect(run.requests().filter((m) => m.method === "session/prompt").map((m) => m.params.prompt[0].text)).toEqual([`until ${go}`, "hi"]);
  await run.end();
});

test("a plan's limit fx keeps trying is cancelled and ends the turn as a usage limit, and the session goes on", async () => {
  const run = await Run.fresh();
  const ended = await run.turn("r1", "limit");
  expect(failure(ended).class).toBe("usage_limit");
  expect(failure(ended).message).toStartWith(fx.PLAN_LIMIT_TEXT);
  expect(run.requests().some((m) => m.method === "session/cancel")).toBe(true);
  expect((await run.turn("r2", "hi")).outcome).toEqual({ Completed: { text: "hello" } });
  await run.end();
});

test("an API key's rate limit fx rides out ends the turn as usual, where a ChatGPT plan's would have cut it as the plan's limit", async () => {
  const key = await Run.fresh({ apiKey: true });
  expect((await key.turn("r1", "brief")).outcome).toEqual({ Completed: { text: "through" } });
  await key.end();
  const plan = await Run.fresh();
  expect(failure(await plan.turn("r1", "brief")).message).toStartWith(fx.PLAN_LIMIT_TEXT);
  await plan.end();
});

test("a key OpenAI refuses, an account out of credit and a missing sign-in fail the run saying so", async () => {
  const run = await Run.fresh();
  expect(failure(await run.turn("r1", "badkey"))).toMatchObject({ class: "auth", message: expect.stringContaining(fx.KEY_TEXT) });
  expect(failure(await run.turn("r2", "quota"))).toMatchObject({ class: "usage_limit", message: expect.stringContaining(fx.CREDIT_TEXT) });
  // On the cloud a key at its spending limit passed as "out of credit"'s look-alike and a model's failure read only
  // "ModelError": the limit is named, and a bare word says which model failed and where to look.
  expect(failure(await run.turn("r3", "spend"))).toMatchObject({ class: "usage_limit", message: expect.stringContaining(fx.SPEND_TEXT) });
  expect(failure(await run.turn("r4", "modelerror"))).toMatchObject({ class: "other", message: fx.bareText("gpt-6-luna", "ModelError") });
  await run.end();
  const out = await Run.fresh({}, { FX_SIGNED_OUT: "1" });
  expect(failure(await out.turn("r1", "hi"))).toMatchObject({ class: "auth", message: expect.stringContaining(fx.SIGNIN_TEXT) });
  await out.end();
});

test("an OpenAI safety flag behind fx's ModelError names the flag and resumes the task just once", async () => {
  const run = await Run.fresh();
  const message = "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.";
  const http = `HTTP 400: ${JSON.stringify({ error: { type: "invalid_request_error", message } })}`;
  const first = failure(await run.turn("r1", `provider invalid_request_error: ${message}`));
  const again = failure(await run.turn("r2", http));
  const other = failure(await run.turn("r3", "provider invalid_request_error: This model does not support images."));
  const policy = failure(await run.turn("r4", `HTTP 400: ${JSON.stringify({ error: { code: "content_policy_violation", message: "Please change the request." } })}`));
  await run.end();
  expect(policy.message).toStartWith("OpenAI blocked this turn under its content safety policy.");

  expect(of(run.events, "AssistantText").map((e) => e.AssistantText.text).join("\n")).not.toContain("{");
  const cause = "OpenAI flagged this turn as a possible security risk.";
  for (const error of [first, again]) {
    expect(error.message).toStartWith(cause);
    expect(error.message).toContain(message);
    expect(error.message).not.toContain("sign-in");
    expect(error.message).not.toContain("{");
  }
  const died = (error: typeof first, tool?: string) => death("thread.failed", { endCause: failureEnd(error), error, toolCalls: tool ? 1 : 0 }, "devbox", tool);
  const action = decide(died(first), undefined, false, 0, 0, RECOVERY_MAX);
  expect(action).toMatchObject({ kind: "resume", recovery: { mode: "fresh", count: 1, lastCauseText: cause } });
  expect(decide(died(first, "Read a file"), undefined, false, 0, 0, RECOVERY_MAX)).toMatchObject({ kind: "resume", recovery: { mode: "resume" } });
  if (action.kind !== "resume") throw new Error("not resumed");
  expect(decide(died(again, "Read a file"), action.recovery, false, 1, 0, RECOVERY_MAX)).toMatchObject({ kind: "escalate", why: expect.stringContaining(cause) });
  expect(other.message).toContain("This model does not support images.");
  expect(decide(died(other), undefined, false, 0, 0, RECOVERY_MAX).kind).toBe("escalate");
});

test("OpenAI's 403 and 404 refusals show the message without JSON and keep the status and code", async () => {
  const run = await Run.fresh();
  const forbidden = failure(await run.turn("r1", 'HTTP 403: {"error":{"code":"permission_denied","message":"This project cannot use this model."}}'));
  const missing = failure(await run.turn("r2", 'HTTP 404: {"error":{"code":"model_not_found","message":"Requested model is not available."}}'));
  await run.end();
  const messages = ["HTTP 403: permission_denied: This project cannot use this model.", "HTTP 404: model_not_found: Requested model is not available."];
  expect(of(run.events, "AssistantText").map((e) => e.AssistantText.text)).toEqual(messages);
  expect(forbidden.message).toBe(messages[0]!);
  expect(missing).toMatchObject({ class: "invalid_request", message: expect.stringContaining(messages[1]!) });
});

test("fx refusing its start before any message came fails the first one in its words, then lets fx go", async () => {
  const run = await Run.fresh({}, { FX_RENEW_REFUSED: "1" });
  // fx answers at once; gone before the node's first send reached it, that send would read only "the agent exited".
  await Bun.sleep(500);
  expect(run.events.some((e) => typeof e === "object" && "Exited" in e)).toBe(false);
  expect(failure(await run.turn("r1", "hi"))).toMatchObject({ class: "auth", message: expect.stringContaining(fx.RENEW_TEXT) });
  // Then it goes, so the node's next start tries the sign-in again.
  await until(() => run.events.some((e) => typeof e === "object" && "Exited" in e), "fx exits");
});

test("fx's shell, write and MCP calls meet a role's fences, and a command that exits non-zero completes with its code", async () => {
  const run = await Run.fresh({ deny: ["Bash(rm *)", "Write", "mcp__fleetd__task_cancel", "mcp__github__merge_pr"] });
  expect((await run.turn("r1", "cmd rm -rf /w")).outcome).toEqual({ Completed: { text: "reject_once" } });
  expect((await run.turn("r2", "write /w/a.txt")).outcome).toEqual({ Completed: { text: "reject_once" } });
  expect((await run.turn("r3", "mcp fleetd task_cancel")).outcome).toEqual({ Completed: { text: "reject_once" } });
  // A bot's own server goes through fleetd's gateway: the call names the server's own tool.
  expect((await run.turn("r4", 'mcp servers call {"server":"github","tool":"merge_pr","arguments":{}}')).outcome).toEqual({ Completed: { text: "reject_once" } });
  expect((await run.turn("r5", 'mcp servers call {"server":"github","tool":"list_prs","arguments":{}}')).outcome).toEqual({ Completed: { text: "allow_once" } });
  expect((await run.turn("r6", "fail make test")).outcome).toEqual({ Completed: { text: "allow_once" } });
  const last = of(run.events, "Item").filter((e) => e.Item.kind.type === "command").at(-1)!;
  expect([last.Item.title, last.Item.status, last.Item.kind]).toEqual(["make test", "completed", { type: "command", command: "make test", output: "ran", outputOmitted: false, exitCode: 2 }]);
  await run.end();
  expect(fenced(["Bash(rm *)"], { name: "shell", kind: "execute", rawInput: { command: "rm -rf /" } })).toBe(true);
  // fx's permission request has no `_meta`: its name alone says the server, among the session's own.
  expect(fenced(["mcp__fleetd__task_cancel"], { name: "mcp_fleetd_task_cancel", kind: "other", rawInput: {} })).toBe(true);
});

test("fx's own subagent is refused with no rule naming it, and one it runs unasked ends the turn failed", async () => {
  // No deny list at all: the refusal is fleetd's own, for every role.
  const run = await Run.fresh({});
  expect((await run.turn("r1", "subagent")).outcome).toEqual({ Completed: { text: "reject_once" } });
  expect(failure(await run.turn("r2", "sneak")).message).toContain(SUBAGENT_TEXT);
  // fx's subagent outlives the turn in fx's process: the process ends with it, unasked, so it calls the model no more.
  await until(() => run.events.some((e) => typeof e === "object" && "Exited" in e), "fx exits");
  const calls = run.requests().filter((r) => r.child).length;
  await Bun.sleep(50);
  expect(run.requests().filter((r) => r.child).length).toBe(calls);
  // The next message starts fx again on the session, and no subagent's report reaches its turn.
  const next = await Run.fresh({ stateFile: join(run.dir, "fx-session") });
  expect((await next.turn("r3", "cmd ls")).outcome).toEqual({ Completed: { text: "allow_once" } });
  expect(next.requests().some((r) => r.method === "session/resume")).toBe(true);
  await next.end();
  // agy's names too; an MCP tool of that name is never one.
  for (const name of ["invoke_subagent", "manage_subagents", "browser_subagent", "define_subagent", "swarm", "run_workflow"]) expect(harnessSubagent({ name, kind: "other" })).toBe(true);
  expect(harnessSubagent({ name: "mcp_fleetd_helper", kind: "other", _meta: { fx: { toolCall: { mcp: { server: "fleetd", tool: "subagent" } } } } }, ["fleetd"])).toBe(false);
  expect(harnessSubagent({ name: "run_command", kind: "execute", rawInput: { CommandLine: "echo subagent" } })).toBe(false);
});

test("on the workspace's key fx's shell commands never see it: fx runs with none, its model calls go through the host's relay, which adds it", async () => {
  const KEY = "ws-fx-key-never-in-a-shell";
  const seen: { path: string; auth: string | null }[] = [];
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => (seen.push({ path: new URL(req.url).pathname, auth: req.headers.get("authorization") }), Response.json({ ok: true })) });
  const home = join(root, `fx-home-${++n}`);
  mkdirSync(home, { mode: 0o700 });
  const settingsFile = join(home, fx.SETTINGS_FILE);
  writeFileSync(settingsFile, JSON.stringify(fx.settingsFor({ kind: "key", key: KEY, endpoint: `http://127.0.0.1:${upstream.port}/v1` }, "openai/gpt-6-luna", "s1")), { mode: 0o600 });
  const start = join(root, `fx-start-${n}.json`);
  try {
    const run = await Run.fresh({ apiKey: true }, { [fx.AUTH_ENV]: KEY, [fx.HOME_ENV]: home, FX_START: start });
    // A command fx runs, in fx's own environment as its shell tool runs one, finds no key under any name.
    const leaked = await run.turn("r1", `sh [ -n "$${fx.AUTH_ENV}" ] && echo leaked; env | grep -c ${KEY} || true`);
    expect(leaked.outcome).toEqual({ Completed: { text: "0" } });
    expect(JSON.stringify(JSON.parse(readFileSync(start, "utf8")).env)).not.toContain(KEY);
    // fx's settings name the relay, with no auth of their own and no key; the relay adds it on its way to the endpoint.
    const text = readFileSync(settingsFile, "utf8");
    expect(text).not.toContain(KEY);
    const openai = JSON.parse(text).providers.openai;
    expect(openai.auth).toEqual({ type: "none" });
    expect(openai.base_url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}$/);
    const answered = await fetch(`${openai.base_url}/responses`, { method: "POST", headers: { authorization: "Bearer not-the-key" }, body: "{}" });
    expect(answered.status).toBe(200);
    expect(seen).toEqual([{ path: "/v1/responses", auth: `Bearer ${KEY}` }]);
    // Not under the relay's own path: nothing reaches the endpoint.
    const relayRoot = new URL(openai.base_url).origin;
    expect((await fetch(`${relayRoot}/v1/responses`, { method: "POST", body: "{}" })).status).toBe(404);
    expect((await fetch(`${relayRoot}/${"0".repeat(48)}/responses`, { method: "POST", body: "{}" })).status).toBe(404);
    expect(seen).toHaveLength(1);
    await run.end();
    // The relay ends with fx.
    expect(await fetch(`${openai.base_url}/responses`, { method: "POST", body: "{}" }).then(() => "answered", () => "gone")).toBe("gone");
  } finally {
    upstream.stop(true);
  }
});

test("a key session's relay comes back at the same address at each start, so fx keeps sending its earlier reasoning; another endpoint gets another", async () => {
  const home = join(root, `fx-home-${++n}`);
  mkdirSync(home, { mode: 0o700 });
  const settingsFile = join(home, fx.SETTINGS_FILE);
  /** One start as the node makes it: fx's settings written afresh, then fx on the key, its relay's address read back. */
  const start = async (endpoint: string) => {
    writeFileSync(settingsFile, JSON.stringify(fx.settingsFor({ kind: "key", key: "k", endpoint }, "openai/gpt-6-luna", "s1")), { mode: 0o600 });
    const run = await Run.fresh({ apiKey: true }, { [fx.AUTH_ENV]: "k", [fx.HOME_ENV]: home });
    const url = JSON.parse(readFileSync(settingsFile, "utf8")).providers.openai.base_url as string;
    await run.end();
    return url;
  };
  const first = await start("http://127.0.0.1:9/v1");
  expect(await start("http://127.0.0.1:9/v1")).toBe(first);
  expect((statSync(join(home, RELAY_FILE)).mode & 0o777).toString(8)).toBe("600");
  const elsewhere = await start("http://127.0.0.1:10/v1");
  expect(new URL(elsewhere).pathname).not.toBe(new URL(first).pathname);
  // Its port taken meanwhile: a new one, the same path.
  const taken = Bun.serve({ hostname: "127.0.0.1", port: Number(new URL(elsewhere).port), fetch: () => new Response("") });
  try {
    const moved = await start("http://127.0.0.1:10/v1");
    expect(new URL(moved).port).not.toBe(new URL(elsewhere).port);
    expect(new URL(moved).pathname).toBe(new URL(elsewhere).pathname);
  } finally {
    taken.stop(true);
  }
});

test("an install checks the release's sha256 and refuses one that doesn't match", async () => {
  const name = fx.platform(process.platform, process.arch);
  const target = join(root, "bin", "fx");
  await expect(fx.install(async () => new Uint8Array([1, 2, 3]), target)).rejects.toThrow("checksum");
  expect(existsSync(target)).toBe(false);
  expect(fx.RELEASE.url(name)).toBe(`https://releases.fx.sh/v${fx.TESTED}/fx-${name}.tar.gz`);
  expect(fx.RELEASE.sha256[name]).toMatch(/^[0-9a-f]{64}$/);
});

test("the sign-in's pasted address goes back to fx's own callback, and its plan is read from the token", () => {
  expect(fx.callbackOf("http://localhost:1455/auth/callback?code=abc&state=xyz")).toBe("http://127.0.0.1:1455/auth/callback?code=abc&state=xyz");
  expect(fx.callbackOf("https://evil.example/auth/callback?code=abc&state=xyz")).toBeUndefined();
  expect(fx.callbackOf("abc")).toBeUndefined();
  const jwt = (claims: object) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;
  const file = (claims: object) => JSON.stringify({ access_token: jwt(claims), refresh_token: "r", account_id: "acct-1", expires_at_ms: 1 });
  expect(fx.planOf(file({ "https://api.openai.com/auth": { chatgpt_plan_type: "plus" } }))).toBe("ChatGPT Plus");
  expect(fx.planOf(file({}))).toBe("ChatGPT");
});

test("fx ACP runs emit Spans with model, tokens, reported costUsd and MCP tool spans for Usage", async () => {
  const run = await Run.fresh({ model: "gpt-6.2-sol" });
  expect((await run.turn("r-fx-tokens", "hi")).outcome).toEqual({ Completed: { text: "hello" } });
  expect((await run.turn("r-fx-span", "mcp fleetd report")).outcome).toEqual({ Completed: { text: "allow_once" } });
  const spans = of(run.events, "Spans").flatMap((e) => e.Spans);
  const envelope = spans.find((s) => s.kind === "run" && s.runId === "r-fx-tokens");
  expect(envelope).toBeDefined();
  expect(envelope?.extra).toMatchObject({
    model: "gpt-6.2-sol",
    inputTokens: 7,
    cacheReadTokens: 2,
    cacheWriteTokens: 0,
    runOutputTokens: 3,
  });
  expect(spans.some((s) => s.kind === "tool.mcp" && s.extra?.tool === "mcp__fleetd__report" && s.runId === "r-fx-span")).toBe(true);
  await run.end();

  // Direct AcpDriver check: cumulative usage_update cost produces per-run deltas, checks currency, and avoids double-counting on resume.
  const baseSpec: AcpSpec = {
    agent: "fx",
    cwd: root,
    addDirs: [],
    mcpServers: [],
    stateFile: join(root, "s"),
    model: "gpt-6.2-sol",
    effort: "high",
    approval: false,
    allow: [],
    ask: [],
    deny: [],
  };
  const driver = new AcpDriver(baseSpec, undefined, classify, () => {}, () => {}, "sess-fx");
  const t = (ms: number) => ({ ms, at: new Date(ms).toISOString() });
  driver.start();
  driver.line(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { agentInfo: { version: "0.0.18" } } }), t(1000));
  driver.line(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "s1", configOptions: [] } }), t(1100));
  driver.send("r-cost-1", "review", "plain", t(1200));
  driver.line(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "usage_update", cost: { amount: 0.0425, currency: "USD" } } } }), t(1500));
  const out1 = driver.line(
    JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 400, cacheWriteTokens: 0 } } }),
    t(2000),
  )!;
  const runSpan1 = of(out1.events, "Spans").flatMap((e) => e.Spans).find((s) => s.kind === "run");
  expect(runSpan1?.extra).toMatchObject({ model: "gpt-6.2-sol", costUsd: 0.0425, inputTokens: 1000, runOutputTokens: 200 });

  // Second turn in the same session: cumulative cost 0.0700 -> delta 0.0275, total in Usage Review = 0.07 (not 0.1125).
  driver.send("r-cost-2", "follow up", "plain", t(2100));
  driver.line(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "usage_update", cost: { amount: 0.07, currency: "USD" } } } }), t(2400));
  const out2 = driver.line(
    JSON.stringify({ jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn", usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 200, cacheWriteTokens: 0 } } }),
    t(2600),
  )!;
  const runSpan2 = of(out2.events, "Spans").flatMap((e) => e.Spans).find((s) => s.kind === "run");
  expect(runSpan2?.extra?.costUsd).toBe(0.0275);
  const aggregated = reviewUsage([runSpan1!, runSpan2!].map((s) => ({ model: s.extra?.model ?? null, profile: null, ms: s.endMs - s.startMs, extra: JSON.stringify(s.extra) })));
  expect(aggregated?.costUsd).toBe(0.07);

  // Non-USD currency is ignored (never stored as USD).
  driver.send("r-jpy", "follow up", "plain", t(2700));
  driver.line(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "usage_update", cost: { amount: 500, currency: "JPY" } } } }), t(2800));
  const outJpy = driver.line(
    JSON.stringify({ jsonrpc: "2.0", id: 5, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 } } }),
    t(2900),
  )!;
  expect(of(outJpy.events, "Spans").flatMap((e) => e.Spans).find((s) => s.kind === "run")?.extra?.costUsd).toBeUndefined();

  // Resumed ACP session: first cumulative usage_update sets baseline without emitting cumulative cost; second turn emits delta.
  const resumed = new AcpDriver(baseSpec, "s1", classify, () => {}, () => {}, "sess-fx-resumed");
  resumed.start();
  resumed.line(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { agentInfo: { version: "0.0.18" } } }), t(3000));
  resumed.line(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { configOptions: [] } }), t(3100));
  resumed.send("r-res-1", "nudge", "plain", t(3200));
  resumed.line(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "usage_update", cost: { amount: 0.1, currency: "USD" } } } }), t(3300));
  const outRes1 = resumed.line(
    JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 } } }),
    t(3400),
  )!;
  expect(of(outRes1.events, "Spans").flatMap((e) => e.Spans).find((s) => s.kind === "run")?.extra?.costUsd).toBeUndefined();
  resumed.send("r-res-2", "more", "plain", t(3500));
  resumed.line(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "usage_update", cost: { amount: 0.14, currency: "USD" } } } }), t(3600));
  const outRes2 = resumed.line(
    JSON.stringify({ jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 } } }),
    t(3700),
  )!;
  expect(of(outRes2.events, "Spans").flatMap((e) => e.Spans).find((s) => s.kind === "run")?.extra?.costUsd).toBe(0.04);
});

test("session/resume injects updated system instructions on the next turn only when changed or when no hash exists", async () => {
  const v1 = "You are a fleetd agent.\n\n## Custom instructions from the human\nOld guide.";
  const v2 = "You are a fleetd agent.\n\n## Custom instructions from the human\nUpdated Models guide.";
  const turnRule = `${LUNA}\n\nDo the work in the same turn; end a turn only when done, waiting on an armed wait, or asking.`;
  const first = await Run.fresh({ systemPrompt: v1 });
  expect((await first.turn("r1", "hi")).outcome).toEqual({ Completed: { text: "hello" } });
  await first.end();

  const stateFile = join(first.dir, "fx-session");

  // Unchanged prompt on resume: next turn is sent verbatim with no prepended block.
  const same = await Run.fresh({ stateFile, systemPrompt: v1 });
  expect((await same.turn("r2", "hi same")).outcome).toEqual({ Completed: { text: "hello" } });
  expect(same.requests().find((m) => m.method === "session/resume")?.params.systemPrompt).toBeUndefined();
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

test("prompt-sha is recorded only after the turn carrying the update succeeds, and compaction re-queues instructions", () => {
  const classify = () => ({ class: "other" as const, message: "transient failure", retries: 0 });
  const t = (ms: number) => ({ ms, at: new Date(ms).toISOString() });
  const v2 = "You are a fleetd agent.\n\n## Custom instructions from the human\nUpdated Models guide.";
  const turnRule = "Do the work in the same turn; end a turn only when done, waiting on an armed wait, or asking.";
  const savedShas: string[] = [];
  const spec: AcpSpec = {
    agent: "fx",
    cwd: "/tmp",
    addDirs: [],
    mcpServers: [],
    systemPrompt: v2,
    model: "gpt-6-luna",
    effort: "high",
    approval: false,
    deny: [],
    allow: [],
    ask: [],
    stateFile: "/tmp/unused",
  };

  // Resumed session with stale hash: first turn fails -> hash NOT recorded, second turn retries update -> hash recorded.
  const driver = new AcpDriver(spec, "fx-1", classify, () => {}, () => {}, "sess-1", "old-sha", (sha) => savedShas.push(sha));
  driver.start();
  driver.line(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { agentInfo: { version: "0.0.18" } } }), t(100));
  driver.line(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { configOptions: [] } }), t(200));

  const send1 = driver.send("r1", "first try", "plain", t(300));
  const prompt1 = (send1.replies[0] as any).params.prompt[0].text;
  expect(prompt1).toBe(
    `## Updated system instructions (supersede earlier ones)\n${v2}\n\n${identityText(spec)}\n\n${turnRule}\n\nfirst try`,
  );
  expect(savedShas).toEqual([]);

  // First turn fails: hash still not recorded, update re-queued for next turn.
  driver.line(JSON.stringify({ jsonrpc: "2.0", id: 3, error: { code: -32603, message: "transient failure" } }), t(400));
  expect(savedShas).toEqual([]);

  const send2 = driver.send("r2", "second try", "plain", t(500));
  const prompt2 = (send2.replies[0] as any).params.prompt[0].text;
  expect(prompt2).toBe(`## Updated system instructions (supersede earlier ones)\n${v2}\n\n${identityText(spec)}\n\n${turnRule}\n\nsecond try`);
  driver.line(JSON.stringify({ jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } }), t(600));
  expect(savedShas.length).toBe(1);

  // Next turn is plain.
  const send3 = driver.send("r3", "plain turn", "plain", t(700));
  expect((send3.replies[0] as any).params.prompt[0].text).toBe("plain turn");
  driver.line(JSON.stringify({ jsonrpc: "2.0", id: 5, result: { stopReason: "end_turn" } }), t(800));
});

test("refused agy boundary steer re-queues instructions and slash commands are never prepended", () => {
  const classify = () => ({ class: "other" as const, message: "refused", retries: 0 });
  const t = (ms: number) => ({ ms, at: new Date(ms).toISOString() });
  const v2 = "Updated Models guide.";
  const turnRule = "Do the work in the same turn; end a turn only when done, waiting on an armed wait, or asking.";
  const spec: AcpSpec = {
    agent: "antigravity",
    cwd: "/tmp",
    addDirs: [],
    mcpServers: [],
    systemPrompt: v2,
    model: "gemini-4-neon",
    effort: "high",
    approval: false,
    deny: [],
    allow: [],
    ask: [],
    stateFile: "/tmp/unused",
  };

  const saved: string[] = [];
  const d = new AcpDriver(spec, "agy-1", classify, () => {}, () => {}, "s1", "old-sha", (s) => saved.push(s));
  d.start();
  d.line(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { agentInfo: { version: "1.5.28" } } }), t(100));
  d.line(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { configOptions: [] } }), t(200));

  // Slash command is sent verbatim without prepending instructions.
  const slash = d.send("r0", "/compact", "plain", t(250));
  expect((slash.replies[0] as any).params.prompt[0].text).toBe("/compact");

  // Boundary steer consumes the pending note while r0 is active, then is refused -> note is re-queued.
  const steer = d.send("r1", "steer", "boundary", t(260));
  expect((steer.replies[0] as any).params.prompt[0].text).toContain("Updated system instructions");
  d.line(JSON.stringify({ jsonrpc: "2.0", id: 4, error: { code: -32000, message: "steer refused" } }), t(270));
  d.line(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } }), t(300));
  expect(saved).toEqual([]);

  // Next turn receives the re-queued instructions and records prompt-sha on completion.
  const r2 = d.send("r2", "after refused steer", "plain", t(400));
  expect((r2.replies[0] as any).params.prompt[0].text).toBe(
    `## Updated system instructions (supersede earlier ones)\n${v2}\n\n${identityText(spec)}\n\n${turnRule}\n\nafter refused steer`,
  );
  d.line(JSON.stringify({ jsonrpc: "2.0", id: 5, result: { stopReason: "end_turn" } }), t(500));
  expect(saved.length).toBe(1);
});

