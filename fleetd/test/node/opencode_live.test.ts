// The pinned OpenCode as fleetd runs it (runner/host/{opencode,opencode_relay,session}.ts) on a stand-in endpoint, for
// each kind of endpoint. Run with OPENCODE_TEST_BIN=/absolute/path/to/the/pinned/opencode: no key, no real endpoint, no
// setting of this machine's.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { marker } from "../../src/node/runner/host.ts";
import type { RunnerEvent } from "../../src/node/runner/host/events.ts";
import { ACP_ENV, startSession, type Session } from "../../src/node/runner/host/session.ts";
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
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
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
