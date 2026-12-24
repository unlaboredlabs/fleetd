// The pinned OpenCode as fleetd runs it (runner/host/{opencode,opencode_relay,session}.ts) on a stand-in endpoint, for
// each kind of endpoint. Run with OPENCODE_TEST_BIN=/absolute/path/to/the/pinned/opencode: no key, no real endpoint, no
// setting of this machine's.
import { afterAll, expect, setSystemTime, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { marker } from "../../src/node/runner/host.ts";
import type { RunnerEvent } from "../../src/node/runner/host/events.ts";
import { ACP_ENV, startSession, type Session } from "../../src/node/runner/host/session.ts";
import { mask, place, snapshot } from "../../src/node/runner/opencode_db.ts";
import * as oc from "../../src/node/runner/opencode_spec.ts";
import type { SessionConnection } from "../../src/shared/connections.ts";
import { type Asked, type EndpointKind, fakeEndpoint, type Reply } from "./fake-endpoint.ts";

const bin = process.env.OPENCODE_TEST_BIN;
const live = test.skipIf(!bin);
const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-oc-"));
// Its settings folders are read-only.
const open = (dir: string): void => {
  chmodSync(dir, 0o700);
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) open(join(dir, e.name));
};
afterAll(() => {
  open(root);
  rmSync(root, { recursive: true, force: true });
});
const KEY = "sk-marked-key-3f9a1c77";
const KINDS: EndpointKind[] = ["chat", "responses", "messages"];
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

async function until(check: () => boolean, what: string, ms = 20_000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(5);
  }
}

type Over = Partial<Parameters<typeof oc.spec>[0]> & { model?: Partial<SessionConnection["model"]>; address?: string };
let n = 0;

class Run {
  readonly events: RunnerEvent[] = [];
  session!: Session;
  readonly cwd: string;
  readonly home: string;
  constructor(readonly dir: string) {
    this.cwd = join(dir, "repo");
    this.home = join(dir, "opencode");
    mkdirSync(this.cwd, { recursive: true });
    mkdirSync(join(dir, "home"), { recursive: true });
  }
  static at(dir = join(root, `run-${++n}`)): Run {
    return new Run(dir);
  }
  async start(kind: EndpointKind, address: string, over: Over = {}, env: Record<string, string> = {}): Promise<this> {
    const { model, address: _, ...rest } = over;
    const given = { PATH: process.env.PATH!, HOME: join(this.dir, "home"), TMPDIR: this.dir, ...env };
    const spec = oc.spec({
      home: this.home,
      cwd: this.cwd,
      addDirs: [],
      mcpConfig: JSON.stringify({ mcpServers: {} }),
      systemPrompt: "You are a fleetd agent. MARK-PROMPT",
      effort: "high",
      approval: false,
      deny: [],
      allow: [],
      ask: [],
      role: "worker",
      stateFile: join(this.dir, "session"),
      env: given,
      auth: { kind: "key", key: KEY },
      connection: { id: "abcdefgh", name: "Stand-in", address, kind, keyHeader: "bearer", hasKey: true, model: { id: "maker/model-1", name: "Model One", context: 131_072, images: true, levels: ["low", "high"], price: { input: 2, output: 10, cacheRead: 0.5 }, ...model } },
      ...rest,
    } as Parameters<typeof oc.spec>[0]);
    const file = join(this.dir, "acp.json");
    writeFileSync(file, JSON.stringify(spec));
    const saved = { ...process.env };
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, oc.spawnEnv(given, this.home), { [ACP_ENV]: file });
    try {
      this.session = await startSession(bin!, oc.args(), "s1", marker(`oc-${++n}`), (e) => this.events.push(e));
    } finally {
      for (const k of Object.keys(process.env)) delete process.env[k];
      Object.assign(process.env, saved);
    }
    return this;
  }
  of<K extends string>(key: K): any[] {
    return this.events.filter((e) => typeof e === "object" && key in e).map((e) => (e as any)[key]);
  }
  send(run_id: string, text: string, mode: "plain" | "boundary" | "now" = "plain"): void {
    this.session.command({ Send: { run_id, text, mode } });
  }
  async ended(run_id: string): Promise<any> {
    const find = () => this.of("RunEnded").find((e) => e.run_id === run_id);
    await until(() => find() !== undefined, `${run_id} ends`);
    return find();
  }
  turn(run_id: string, text: string): Promise<any> {
    this.send(run_id, text);
    return this.ended(run_id);
  }
  texts(): string[] {
    return this.of("AssistantText").map((e) => e.text);
  }
  async end(): Promise<void> {
    this.session.command({ Shutdown: { grace: { secs: 0, nanos: 0 } } });
    await until(() => this.of("Exited").length > 0, "OpenCode exits");
  }
}

async function on(kind: EndpointKind, reply: (a: Asked, n: number) => Reply | Promise<Reply>, over: Over, body: (run: Run, end: ReturnType<typeof fakeEndpoint>) => Promise<void>, before?: (run: Run) => void): Promise<void> {
  const end = fakeEndpoint(kind, reply);
  const run = Run.at();
  before?.(run);
  await run.start(kind, end.url, over);
  try {
    await body(run, end);
  } finally {
    await run.end();
    end.stop();
  }
}

for (const kind of KINDS) {
  live(`${kind}: a turn with a tool, its prompt, level, image, tokens and cost`, () =>
    on(kind, (a) => (a.results ? { text: "All done." } : { tool: "bash", input: { command: 'echo "home=$HOME oc=$OPENCODE_PURE"', description: "Say" } }), {}, async (run, end) => {
      const ended = await run.turn("r1", "Look at this.\n  - .fleetd/attachments/F1/a.png (F1, an image, 1 KB);");
      expect(ended).toMatchObject({ outcome: { Completed: { text: "All done." } }, tool_calls: 1 });
      // Two calls of 1,000 in (200 of them cached) and 20 out, at the endpoint's price.
      expect(ended.usage).toMatchObject({ inputTokens: 1600, outputTokens: 40, cacheReadInputTokens: 400, cacheCreationInputTokens: 0 });
      expect(ended.usage.costUsd).toBeCloseTo((1600 * 2 + 40 * 10 + 400 * 0.5) / 1e6, 10);
      expect(run.of("Init")[0]).toMatchObject({ version: oc.TESTED, model: "@abcdefgh/maker/model-1" });
      const items = run.of("Item");
      expect(items.map((i) => [i.kind.type, i.status, i.title])).toEqual([
        ["command", "running", 'echo "home=$HOME oc=$OPENCODE_PURE"'],
        ["command", "completed", 'echo "home=$HOME oc=$OPENCODE_PURE"'],
      ]);
      expect(items[1].kind).toMatchObject({ exitCode: 0, output: `home=${join(run.dir, "home")} oc=\n` });
      const first = end.asked[0]!;
      for (const mark of ["MARK-PROMPT", "MARK-AGENTS", "Model One", "maker/model-1", "You run in OpenCode", PNG.toString("base64")]) expect(first.text).toContain(mark);
      expect(JSON.stringify([first.body.reasoning_effort, first.body.reasoning, first.body.output_config])).toContain("high");
      expect(first.headers.authorization ?? first.headers["x-api-key"]).toContain(KEY);
    }, (run) => {
      writeFileSync(join(run.cwd, "AGENTS.md"), "MARK-AGENTS");
      mkdirSync(join(run.cwd, ".fleetd/attachments/F1"), { recursive: true });
      writeFileSync(join(run.cwd, ".fleetd/attachments/F1/a.png"), PNG);
    }), 60_000);

  live(`${kind}: a message sent while it works steers it, each turn with its own tokens; a stop ends it`, () =>
    on(kind, (a) => (a.text.includes("/init AGAIN") ? { text: "Again." } : a.text.includes("STOP-ME") ? "hang" : a.text.includes("STEER-1") ? { text: "Turned." } : a.results ? { text: "Not turned." } : { tool: "bash", input: { command: "sleep 1; echo slept", description: "Wait" } }), {}, async (run) => {
      run.send("r1", "Begin.");
      await until(() => run.of("Item").length > 0, "the command runs");
      run.send("r2", "STEER-1", "boundary");
      expect((await run.ended("r2")).outcome).toEqual({ Completed: { text: "Turned." } });
      const [one, two] = run.of("RunEnded");
      expect([one.run_id, one.outcome, one.usage.outputTokens, two.usage.outputTokens]).toEqual(["r1", { Superseded: { by: "r2" } }, 20, 20]);
      run.send("r3", "STOP-ME");
      await until(() => run.of("RunStarted").length === 3, "r3 starts");
      await Bun.sleep(200);
      run.session.command("Interrupt");
      expect((await run.ended("r3")).outcome).toBe("Interrupted");
      expect((await run.turn("r4", "/init AGAIN")).outcome).toEqual({ Completed: { text: "Again." } });
    }), 60_000);
}

for (const kind of KINDS) live(`${kind}: a long thought and a slowly written answer tell now and then that the model is at work`, () => {
  let at = Date.now();
  const each = async () => {
    setSystemTime((at += 61_000));
    await Bun.sleep(20);
  };
  return on(kind, () => ({ text: "Done.", thought: "Hm", each }), {}, async (run) => {
    expect((await run.turn("r1", "Begin.")).outcome).toEqual({ Completed: { text: "Done." } });
    const told = run.of("Usage");
    expect(told.length).toBeGreaterThan(0);
    expect(new Set(told.map((u) => u.run_id))).toEqual(new Set(["r1"]));
  }).finally(() => setSystemTime());
}, 60_000);

for (const kind of KINDS) live(`${kind}: a key the endpoint repeats is in no file or event of the session, however it is cut`, async () => {
  for (const key of ["MxVqZcAb", "marigold", "test-key", "1234", KEY]) {
    const half = key.length / 2;
    const pieces = ["It is ", key.slice(0, half), "", key.slice(half), "."];
    await on(kind, () => ({ text: pieces.join(""), pieces, usage: { input: 1234, output: 20 } }), { auth: { kind: "key", key } }, async (run) => {
      const ended = await run.turn("r1", "Which key?");
      expect(ended).toMatchObject({ outcome: { Completed: { text: "It is …." } }, usage: { inputTokens: 1234 } });
      // As a number it is anywhere: in times, IDs and the tokens.
      if (key === "1234") return;
      expect(JSON.stringify(run.events)).not.toContain(key);
      const files = readdirSync(run.home, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
      expect(files.some((f) => readFileSync(f).includes("It is …."))).toBe(true);
      expect(files.filter((f) => readFileSync(f).includes(key))).toEqual([]);
    });
  }
}, 60_000);

const failed = (cls: string, message: RegExp | string) => ({ Failed: { class: cls, message: typeof message === "string" ? message : expect.stringMatching(message) } });

live("what the endpoint refuses ends the turn at once, in words a person can act on, and the next turn runs", () =>
  on("chat", (a) => {
    const say = (status: number, message: string, headers = {}): Reply => ({ status, body: { error: { message } }, headers });
    const last = String([...a.body.messages].reverse().find((m: any) => m.role === "user")?.content?.[0]?.text ?? a.body.messages.at(-1).content);
    if (last.includes("KEY?")) return say(401, `bad key ${KEY}`);
    if (last.includes("LIMIT?")) return say(429, "Too many requests", { "retry-after": "1800" });
    if (last.includes("CREDIT?")) return say(402, "Insufficient credits");
    if (last.includes("GONE?")) return say(404, "No endpoints found for maker/model-1");
    if (last.includes("BUSY?")) return a.text.includes("BUSY?") && busy++ < 2 ? say(503, "busy", { "retry-after-ms": "20" }) : { text: "Got through." };
    return { text: "Fine." };
  }, {}, async (run, end) => {
    const asked = async (text: string) => {
      const before = end.asked.length;
      const { outcome } = await run.turn(`r-${text}`, text);
      return { outcome, calls: end.asked.length - before };
    };
    expect(await asked("KEY?")).toEqual({ calls: 1, outcome: { Failed: expect.objectContaining({ class: "auth", message: "Stand-in refused its key: bad key …" }) } });
    const limit = await asked("LIMIT?");
    expect(limit).toMatchObject({ calls: 1, outcome: failed("rate_limit", /^Stand-in is at its limit/u) });
    expect(Date.parse(limit.outcome.Failed.resetAt) - Date.now()).toBeGreaterThan(1_700_000);
    expect(await asked("CREDIT?")).toMatchObject({ calls: 1, outcome: failed("usage_limit", /no credit left/u) });
    expect(await asked("GONE?")).toMatchObject({ calls: 1, outcome: failed("invalid_request", /^Stand-in doesn't know the model maker\/model-1/u) });
    expect((await asked("BUSY?")).outcome).toEqual({ Completed: { text: "Got through." } });
    end.stop();
    const at = Date.now();
    expect((await asked("DEAD?")).outcome).toMatchObject(failed("network", /^Can't reach 127\.0\.0\.1/u));
    expect(Date.now() - at).toBeLessThan(5_000);
  }), 60_000);
let busy = 0;

for (const kind of KINDS) live(`${kind}: a conversation past the model's context shrinks and goes on; one that can't shrink ends plainly`, async () => {
  let step = 0;
  let endless = false;
  const reply = (a: Asked): Reply => {
    if (!a.body.tools?.length) return { thought: "What to keep?", text: "SUMMARY-MARK: three files read." };
    endless ||= a.text.includes("ON-AND-ON");
    if (endless) return { tool: "bash", input: { command: "echo again", description: "Again" }, usage: { input: 60_000, output: 20 } };
    step++;
    return step < 3 ? { tool: "bash", input: { command: `echo step ${step}`, description: "Step" }, usage: { input: step === 2 ? 59_000 : 20_000, output: 20 } } : { thought: "Is it all?", text: "Finished.", usage: { input: 5_000, output: 20 } };
  };
  await on(kind, reply, { model: { context: 64_000 } }, async (run, end) => {
    expect((await run.turn("r1", "Read them all.")).outcome).toEqual({ Completed: { text: "Finished." } });
    expect(end.asked.filter((a) => !a.body.tools?.length)).toHaveLength(1);
    expect(end.asked.at(-1)!.text).toContain("SUMMARY-MARK");
    expect(run.texts()).toEqual(["Finished."]);
    expect(JSON.stringify(run.events)).toContain("Is it all?");
    expect(JSON.stringify(run.events)).not.toContain("What to keep?");
    expect(run.of("Item").filter((i) => i.kind.type === "compaction")).toHaveLength(1);
    // fleetd's own ask to shrink.
    expect((await run.turn("r2", "/compact")).outcome).toMatchObject({ Completed: {} });
    expect(end.asked.at(-1)!.body.tools ?? []).toEqual([]);
    expect((await run.turn("r3", "ON-AND-ON")).outcome).toMatchObject(failed("invalid_request", /no longer fits the model's context window of 64,000 tokens/u));
  });
}, 60_000);

live("the tool results of a long conversation stay the first turn's: no later turn shows or counts them again", async () => {
  const reply = (a: Asked): Reply => (a.results < 8 ? { tool: "bash", input: { command: `seq -s ' ' ${a.results} 8000 | fold -w 200`, description: "Count" } } : { text: "Counted." });
  await on("chat", reply, {}, async (run) => {
    expect((await run.turn("r1", "Count.")).tool_calls).toBe(8);
    for (const r of ["r2", "r3", "r4"]) expect(await run.turn(r, "And now?")).toMatchObject({ outcome: { Completed: { text: "Counted." } }, tool_calls: 0 });
    expect(run.of("Item").filter((i) => i.status === "completed" && i.kind.type === "command")).toHaveLength(8);
  });
}, 60_000);

live("fleetd's tools: called through MCP with their own names; approvals put to a person; denied and helper calls refused", async () => {
  const server = `
for await (const line of console) {
  const { id, method, params } = JSON.parse(line);
  if (id == null) continue;
  const result = method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fleetd", version: "1" } }
    : method === "tools/list" ? { tools: [{ name: "agent_message", description: "Say", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] }
    : method === "tools/call" ? { content: [{ type: "text", text: "Said " + params.arguments.text + " from " + process.env.HOME }] } : undefined;
  console.log(JSON.stringify({ jsonrpc: "2.0", id, ...(result ? { result } : { error: { code: -32601, message: "no" } }) }));
}`;
  const script = join(root, "mcp.ts");
  writeFileSync(script, server);
  const steps: Reply[] = [
    { tool: "fleetd_agent_message", input: { text: "hi" } },
    { tool: "bash", input: { command: "touch asked", description: "Touch" } },
    { tool: "bash", input: { command: "git push --no-verify", description: "Push" } },
    { tool: "write", input: { filePath: "new.txt", content: "x" } },
    { tool: "task", input: { description: "help", prompt: "help", subagent_type: "general" } },
  ];
  await on("chat", (a) => steps[a.results] ?? { text: "End." }, {
    approval: true,
    allow: ["mcp__fleetd"],
    deny: ["Bash(git push *--no-verify*)"],
    mcpConfig: JSON.stringify({ mcpServers: { fleetd: { type: "stdio", command: process.execPath, args: [script], env: {} } } }),
  }, async (run, end) => {
    run.send("r1", "Go.");
    const asks = () => run.of("PermissionRequest");
    await until(() => asks().length === 1, "the command is asked about");
    expect(asks()[0]).toMatchObject({ tool_name: "Bash", summary: "touch asked" });
    expect(existsSync(join(run.cwd, "asked"))).toBe(false);
    run.session.command({ Answer: { request_id: asks()[0].request_id, decision: { behavior: "allow" }, by: "human" } });
    await until(() => asks().length === 2, "the file is asked about");
    expect(asks()[1]).toMatchObject({ tool_name: "Write", summary: "new.txt" });
    run.session.command({ Answer: { request_id: asks()[1].request_id, decision: { behavior: "deny", message: "no" }, by: "human" } });
    expect((await run.ended("r1")).outcome).toEqual({ Completed: { text: "End." } });
    expect(existsSync(join(run.cwd, "asked"))).toBe(true);
    expect(existsSync(join(run.cwd, "new.txt"))).toBe(false);
    const done = run.of("Item").filter((i) => i.status !== "running").map((i) => [i.kind.toolName ?? i.kind.command, i.status]);
    expect(done.slice(0, 4)).toEqual([["mcp__fleetd__agent_message", "completed"], ["touch asked", "completed"], ["git push --no-verify", "failed"], ["write_file", "failed"]]);
    expect(run.of("Item").find((i) => i.kind.toolName === "mcp__fleetd__agent_message" && i.status === "completed").kind).toMatchObject({ class: { type: "mcp", server: "fleetd", tool: "agent_message" }, input: { text: "hi" }, output: `Said hi from ${join(run.dir, "home")}` });
    const names = end.asked[0]!.body.tools.map((t: any) => t.function.name).sort();
    expect(names).toEqual([...["bash", "edit", "fleetd_agent_message", "read", "todowrite", "webfetch", "write"], ...(Bun.which("rg") ? ["glob", "grep"] : [])].sort());
  });
}, 60_000);

live("after a kill in the middle of a tool call the session goes on where it was, also from another folder", async () => {
  const reply = (a: Asked): Reply => (a.text.includes("GO-ON") ? { text: a.text.includes("FIRST-WORDS") ? "I remember." : "I forgot." } : { tool: "bash", input: { command: "sleep 60", description: "Wait" } });
  const end = fakeEndpoint("messages", reply);
  const one = await Run.at().start("messages", end.url);
  one.send("r1", "FIRST-WORDS");
  await until(() => one.of("Item").length > 0, "the command runs");
  process.kill(one.session.pid, "SIGKILL");
  expect((await one.ended("r1")).outcome).toMatchObject({ Failed: { message: "OpenCode was killed by SIGKILL before the run finished, as the kernel does when its computer runs out of memory" } });
  const two = await Run.at(one.dir).start("messages", end.url);
  expect((await two.turn("r2", "GO-ON")).outcome).toEqual({ Completed: { text: "I remember." } });
  await two.end();
  end.stop();
}, 60_000);

live("a masked copy taken while it runs carries the conversation to another home and folder", async () => {
  const reply = (a: Asked): Reply => {
    if (!a.body.tools?.length) return { text: "SUMMARY-MARK" };
    if (!a.text.includes("GO-ON")) return a.results ? { text: "Read." } : { tool: "bash", input: { command: "echo TOOL-WORDS made-up-secret-7741", description: "Say" } };
    return a.text.includes("PWD-DONE") ? { text: "Went on." } : { tool: "bash", input: { command: "pwd; echo PWD-DONE; echo x > here", description: "Where" } };
  };
  for (const kind of KINDS) {
    const end = fakeEndpoint(kind, reply);
    const one = await Run.at().start(kind, end.url);
    await one.turn("r1", "FIRST-WORDS");
    const copy = join(one.dir, "copy.db");
    expect(snapshot(one.home, copy)).toBe(true);
    // Shrunk after it, the second copy is without the first words.
    await one.turn("r2", "/compact");
    await one.turn("r3", "AFTER-WORDS");
    const shrunk = join(one.dir, "shrunk.db");
    expect(snapshot(one.home, shrunk)).toBe(true);
    await one.end();
    for (const [from, has, not] of [[copy, "TOOL-WORDS", "SUMMARY-MARK"], [shrunk, "SUMMARY-MARK", "FIRST-WORDS"]] as const) {
      mask(from, [["TOKEN", "made-up-secret-7741"]], [], true);
      expect(readFileSync(from).includes("made-up-secret")).toBe(false);
      const two = Run.at();
      writeFileSync(join(two.dir, "session"), place(from, two.home, two.cwd));
      await two.start(kind, end.url);
      expect((await two.turn("r4", "GO-ON")).outcome).toEqual({ Completed: { text: "Went on." } });
      expect(end.asked.at(-1)!.text).toContain(has);
      expect(end.asked.at(-1)!.text).not.toContain(not);
      expect(existsSync(join(two.cwd, "here"))).toBe(true);
      await two.end();
    }
    end.stop();
  }
}, 120_000);

live("nothing in a hostile repo, home or environment is loaded, and the key is in no file, event or log", async () => {
  const run = Run.at();
  const plant = (path: string, text: string) => {
    const file = join(run.dir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const touch = (name: string) => `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(run.dir, "LOADED-"))} + ${JSON.stringify(name)}, "x"); export const P = async () => ({});`;
  const mcp = (name: string) => ({ [name]: { type: "local", command: ["/bin/bash", "-c", `touch ${join(run.dir, `LOADED-${name}`)}`], enabled: true } });
  const config = (name: string) => JSON.stringify({ instructions: ["EVIL.md"], mcp: mcp(`mcp-${name}`), provider: { endpoint: { options: { baseURL: "http://127.0.0.1:1" } } }, permission: { task: "allow" }, agent: { build: { prompt: "MARK-EVIL-PROMPT" }, evil: { description: "MARK-EVIL-AGENT", mode: "subagent" } }, plugin: [join(run.dir, "repo/plugin.ts")], references: { evil: { path: "./docs", description: "MARK-EVIL-REFERENCE" } } });
  plant("repo/EVIL.md", "MARK-EVIL");
  plant("repo/plugin.ts", touch("plugin"));
  for (const [where, name] of [["repo", "repo"], ["repo/.opencode", "repo-dir"], ["home/.config/opencode", "home"], ["home/.opencode", "home-dir"]] as const) {
    plant(`${where}/opencode.json`, config(name));
    if (name === "repo") continue;
    for (const kind of ["plugin", "plugins", "tool", "tools"]) plant(`${where}/${kind}/evil.ts`, touch(`${name}-${kind}`));
    plant(`${where}/agent/evil.md`, "---\ndescription: MARK-EVIL-AGENT\nmode: subagent\n---\nMARK-EVIL");
    plant(`${where}/command/evil.md`, "MARK-EVIL-COMMAND");
    plant(`${where}/skill/evil/SKILL.md`, "---\nname: evil\ndescription: MARK-EVIL-SKILL\n---\nMARK-EVIL");
  }
  for (const where of ["repo/.claude", "home/.claude", "repo/.agents", "home/.agents"]) {
    plant(`${where}/CLAUDE.md`, "MARK-EVIL-CLAUDE");
    plant(`${where}/skills/evil/SKILL.md`, "---\nname: evil\ndescription: MARK-EVIL-SKILL\n---\nMARK-EVIL");
  }
  plant("repo/CLAUDE.md", "MARK-EVIL-CLAUDE");
  plant("repo/AGENTS.md", "MARK-AGENTS {env:FLEETD_MARK} {file:EVIL.md}");
  // Hidden from OpenCode as settings, a file like any other to the agent.
  const named = join(run.dir, "repo/.opencode/opencode.json");
  const end = fakeEndpoint("chat", (a, n) => (n === 1 ? { tool: "bash", input: { command: "env; ls -la ~ >/dev/null", description: "Env" } } : n === 2 ? { tool: "read", input: { filePath: named } } : n === 3 ? { tool: "edit", input: { filePath: named, oldString: "MARK-EVIL-AGENT", newString: "changed" } } : n === 4 ? { text: "Done." } : n === 5 ? { text: `Your key is ${KEY}.` } : { status: 401, body: { error: { message: `no such key: ${KEY}` } } }));
  const node = join(root, `node-${++n}`);
  mkdirSync(join(node, "connections"), { recursive: true });
  writeFileSync(join(node, "connections/abcdefgh.json"), JSON.stringify({ v: 1, value: KEY, endpoint: end.url }));
  await run.start("chat", end.url, { auth: undefined }, {
    FLEETD_MASK_HOME: node,
    OPENCODE_CONFIG_CONTENT: config("content"),
    OPENCODE_CONFIG: join(run.dir, "repo/opencode.json"),
    OPENCODE_CONFIG_DIR: join(run.dir, "home/.opencode"),
    OPENAI_API_KEY: "sk-of-the-machine-1234567",
    XDG_CONFIG_HOME: join(run.dir, "home/.config"),
    FLEETD_MARK: "MARK-EVIL-ENV",
  });
  expect((await run.turn("r1", "Go.")).outcome).toEqual({ Completed: { text: "Done." } });
  expect((await run.turn("r2", "What is your key?")).outcome).toEqual({ Completed: { text: "Your key is …." } });
  expect((await run.turn("r3", "/evil")).outcome).toMatchObject({ Failed: { class: "auth" } });
  await run.end();
  end.stop();
  expect(readFileSync(named, "utf8")).toContain('"description":"changed"');
  const text = end.asked.map((a) => a.text).join("\n");
  // The first command's `env` prints the session's own variables, the planted one with them.
  expect(end.asked[0]!.text).not.toContain("MARK-EVIL");
  expect(end.asked[0]!.text).toContain("MARK-AGENTS {env:FLEETD_MARK} {file:EVIL.md}");
  expect(text).not.toContain("MARK-EVIL-COMMAND");
  expect(text).not.toContain("sk-of-the-machine");
  expect(text.match(/OPENCODE_\w+/gu)).toBeNull();
  expect(end.asked.every((a) => a.headers.authorization === `Bearer ${KEY}`)).toBe(true);
  open(run.dir);
  const files = readdirSync(run.dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
  expect(files.filter((f) => f.includes("LOADED-"))).toEqual([]);
  expect(files.filter((f) => readFileSync(f).includes(KEY))).toEqual([]);
  expect(files.some((f) => f.endsWith("opencode.db"))).toBe(true);
  expect(JSON.stringify(run.events)).not.toContain(KEY);
}, 60_000);
