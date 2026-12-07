// Antigravity as a session's agent: the node's launch of `agy acp` (runner/antigravity.ts), and the session host's ACP
// driver (runner/host/acp.ts) against a stand-in agent (./fake-agy.ts): a turn streamed, MCP servers and the system
// prompt passed, the profile's model and thinking level set, permissions fenced or asked, a stop, a resume, and the
// sign-in and key failures.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as agy from "../../src/node/runner/antigravity.ts";
import { type AcpSpec } from "../../src/node/runner/host/acp.ts";
import type { RunnerEvent } from "../../src/node/runner/host/events.ts";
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
      this.session = await startSession(process.execPath, [FAKE], "s1", `s1.${n}`, (e) => this.events.push(e));
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
    return this;
  }
  requests(): Record<string, any>[] {
    const file = join(this.dir, "log.jsonl");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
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
  expect(created.params.mcpServers).toEqual([{ name: "fleetd", command: "fleetd", args: ["agent-mcp"], env: [{ name: "FLEETD_THREAD_ID", value: "s1" }] }]);
  expect(created.params._meta).toEqual({ antigravity: { systemPrompt: { append: "You are a fleetd agent." } } });
  expect(sent.filter((m) => m.method === "session/set_config_option").map((m) => [m.params.configId, m.params.value])).toEqual([
    ["model", "gemini-4-argon"],
    ["thought_level", "medium"],
  ]);
  // No authenticate: it runs on the sign-in agy already has.
  expect(sent.some((m) => m.method === "authenticate")).toBe(false);
  expect(readFileSync(join(run.dir, "agy-session"), "utf8")).toBe("agy-1");
  await run.end();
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

