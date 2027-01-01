// Antigravity as a session's agent: the node's launch of `agy acp` (runner/antigravity.ts), and the session host's ACP
// driver (runner/host/acp.ts) against a stand-in agent (./fake-agy.ts): a turn streamed, MCP servers and the system
// prompt passed, the profile's model and thinking level set, permissions fenced or asked, a stop, a resume, and the
// sign-in and key failures.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as agy from "../../src/node/runner/antigravity.ts";
import { marker } from "../../src/node/runner/host.ts";
import { type AcpSpec, SUBAGENT_TEXT } from "../../src/node/runner/host/acp.ts";
import type { RunnerEvent } from "../../src/node/runner/host/events.ts";
import { ACP_ENV, startSession, type Session } from "../../src/node/runner/host/session.ts";
import { waitFor } from "../helpers.ts";

const FAKE = join(import.meta.dir, "fake-agy.ts");
const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-agy-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

const until = (check: () => boolean, what: string, ms = 10_000) => waitFor(check, ms, what, 5);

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
      model: "gemini-4-carbon",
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

test("Helium runs at xhigh on a Google sign-in and never falls back to Neon on a key", async () => {
  for (const auth of [{ kind: "signin" }, { kind: "key", key: "team-key" }] as const) {
    const run = new Run();
    const spec = agy.spec({ ...run.spec(), auth, role: "worker", mcpConfig: "{}", model: "gemini-helium", effort: "xhigh" });
    await run.start(spec, auth.kind === "key" ? { GEMINI_API_KEY: auth.key } : {});
    try {
      const { outcome } = await run.turn("r1", "hi");
      if (auth.kind === "signin") {
        expect(outcome).toEqual({ Completed: { text: "hello" } });
        expect(run.requests().filter(m => m.method === "session/set_config_option").map(m => m.params.value)).toEqual(["gemini-helium", "xhigh"]);
      } else {
        expect(outcome).toMatchObject({ Failed: { message: expect.stringContaining("cannot confirm gemini-helium") } });
        expect(run.requests().some(m => m.method === "session/prompt")).toBe(false);
      }
    } finally {
      await run.end();
    }
  }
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
  const payload = new TextEncoder().encode("#!/bin/sh\necho 1.6.7\n");
  const sha512 = new Bun.CryptoHasher("sha512").update(payload).digest("hex");
  const target = join(root, "bin", "agy");
  const get = (bad: boolean) => async (url: string) =>
    url.endsWith(".json") ? new TextEncoder().encode(JSON.stringify({ version: "1.6.7", url: "https://dl.devbox.example/agy", sha512: bad ? "0" : sha512 })) : payload;
  await expect(agy.install(get(true), target)).rejects.toThrow("doesn't match its checksum");
  expect(existsSync(target)).toBe(false);
  expect(await agy.install(get(false), target)).toBe(target);
  expect(await agy.version(target)).toBe("1.6.7");
  expect(agy.versionOk("1.6.7")).toBe(true);
  expect(agy.versionOk("1.4.9")).toBe(false);
});

test("agents that start together on a machine without agy each get it, from an archive or a plain file", async () => {
  const from = join(root, "packed");
  mkdirSync(from);
  const program = Buffer.concat([Buffer.from("#!/bin/sh\necho 1.6.7\nexit 0\n"), Buffer.from(crypto.getRandomValues(new Uint8Array(60_000)))]);
  writeFileSync(join(from, "antigravity"), program);
  Bun.spawnSync(["tar", "-czf", join(from, "agy.tar.gz"), "-C", from, "antigravity"]);
  for (const [name, payload] of [["agy.tar.gz", readFileSync(join(from, "agy.tar.gz"))], ["agy", program]] as const) {
    const sha512 = new Bun.CryptoHasher("sha512").update(payload).digest("hex");
    const get = async (url: string) => (url.endsWith(".json") ? new TextEncoder().encode(JSON.stringify({ version: "1.6.7", url: `https://dl.devbox.example/${name}`, sha512 })) : payload);
    const target = join(root, `together-${name}`, "agy");
    const installs = await Promise.allSettled([agy.install(get, target), agy.install(get, target), agy.install(get, target)]);
    expect(installs.map((i) => (i.status === "fulfilled" ? i.value : String(i.reason)))).toEqual([target, target, target]);
    expect(readFileSync(target).equals(program)).toBe(true);
    expect(readdirSync(join(target, ".."))).toEqual(["agy"]);
  }
});
