// The flags and variables an admin gave a coding tool, on the machine: how their values are kept, that one real start
// proves them, and that what an updated tool refuses is left out while the session goes on. The tools are a stand-in
// (./fake-tool.sh); the session's test runs fleetd's own host over it. Made-up values only.
import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { applyConnectionKey } from "../../src/node/actions/connections.ts";
import { applyToolOptions, applyToolVariable, optionsFor, toolVariable, tryToolOptions } from "../../src/node/actions/tool_options.ts";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import * as antigravity from "../../src/node/runner/antigravity.ts";
import * as codexInstall from "../../src/node/runner/codex_install.ts";
import * as grokInstall from "../../src/node/runner/grok_install.ts";
import * as opencode from "../../src/node/runner/opencode.ts";
import { launchOf, type Start, startOnce, whyOf } from "../../src/node/runner/tool_start.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import type { SessionConnection } from "../../src/shared/connections.ts";
import { runActive } from "../../src/shared/sessions.ts";
import { CODING_TOOLS, type CodingToolId, type ToolOptionsAsk, type ToolOptionsTold, variableProblem, withFlags, withVariables } from "../../src/shared/tool_options.ts";
import { tempHome } from "../helpers.ts";
import { fakeEndpoint } from "./fake-endpoint.ts";
import { gitRepo, hubCalls, sealer, sessionConfig, until } from "./session-kit.ts";

setDefaultTimeout(60_000);
const SECRET = "made-up-proxy-word-Hq4Zt8Lw1Vr6";
const home = tempHome();
const boxKey = loadOrCreateBoxKey(join(home.dir, "box"));
const seal = sealer(boxKey);
const env = { HOME: join(home.dir, "user"), PATH: process.env.PATH ?? "/usr/bin:/bin" };
let node: string;
let bin: string;
let n = 0;

/** The tool as a newer version: another file that refuses `words`. */
const update = (...words: string[]) => {
  writeFileSync(`${bin}.refuses`, words.map((w) => `${w}\n`).join(""));
  utimesSync(bin, new Date(), new Date(Date.now() + ++n * 1000));
};
const starts = () => (existsSync(`${bin}.log`) ? readFileSync(`${bin}.log`, "utf8").trim().split("\n") : []);
const variable = (tool: CodingToolId, name: string, value = SECRET, at = node) => applyToolVariable(at, tool, name, { sealed: seal(value) }, boxKey);
const given = (tool: CodingToolId, start?: Start) => optionsFor(node, tool, bin, env, start, async () => bin);

beforeAll(() => mkdirSync(env.HOME, { recursive: true }));
beforeEach(() => {
  const dir = join(home.dir, `t${++n}`);
  node = join(dir, "node");
  bin = join(dir, "tool");
  mkdirSync(node, { recursive: true });
  copyFileSync(join(import.meta.dir, "fake-tool.sh"), bin);
  chmodSync(bin, 0o755);
});
afterAll(() => {
  const open = (dir: string): void => {
    chmodSync(dir, 0o700);
    for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) open(join(dir, e.name));
  };
  open(home.dir);
  home.done();
});

test("a value is kept for this machine alone, goes on to another sealed, and goes when it is no longer named", async () => {
  expect(await variable("codex", "HTTPS_PROXY")).toMatch(/^[0-9a-f]{8}$/);
  await variable("codex", "https_proxy", "another-made-up-word");
  await applyToolOptions(node, [{ tool: "codex", flags: [], variables: ["HTTPS_PROXY", "https_proxy"] }]);
  expect([toolVariable(node, "codex", "HTTPS_PROXY"), toolVariable(node, "codex", "https_proxy"), toolVariable(node, "claude", "HTTPS_PROXY")]).toEqual([SECRET, "another-made-up-word", undefined]);
  // Removed while this machine was away: the next word on the whole tells it.
  await applyToolOptions(node, [{ tool: "codex", flags: [], variables: ["https_proxy"] }]);
  expect(toolVariable(node, "codex", "HTTPS_PROXY")).toBeUndefined();
  await applyToolOptions(node, []);
  expect(readdirSync(node, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && readFileSync(join(f.parentPath, f.name), "utf8").includes("made-up"))).toEqual([]);
  await expect(variable("codex", "OPENAI_API_KEY")).rejects.toThrow("Keys, sign-ins and addresses are set in AI & models");
});

test("each tool starts once with them as it does for work, and says in its own words what it refuses", async () => {
  for (const { id } of CODING_TOOLS) {
    writeFileSync(`${bin}.refuses`, "");
    expect(await startOnce(id, bin, env, [["--fancy", "3"]], [["FANCY", SECRET]])).toBeUndefined();
    expect(starts().at(-1)).toContain("--fancy 3");
    writeFileSync(`${bin}.refuses`, "--fancy\n");
    expect(await startOnce(id, bin, env, [["--fancy", "3"]], [])).toBe("error: unknown option '--fancy'");
    // The tool's own words can hold a value: hidden before anything else reads them.
    writeFileSync(`${bin}.refuses`, "FANCY\n");
    expect(await startOnce(id, bin, env, [], [["FANCY", SECRET]])).toBe("fatal: FANCY is invalid: ***FANCY***");
  }
  // One longer than the line that is kept of them too.
  const long = JSON.stringify({ user: "team", word: "made-up-9!x", hosts: Array.from({ length: 60 }, (_, i) => `h${i}.example`) });
  expect(await startOnce("codex", bin, env, [], [["FANCY", long]])).toBe("fatal: FANCY is invalid: ***FANCY***");
  expect(await startOnce("codex", join(home.dir, "nowhere"), env, [], [])).toBeDefined();
});

test("the reason is the line that says it, never a line of the tool's help", () => {
  const help = 'opencode acp\n\nOptions:\n  --print-logs  print logs to stderr  [boolean]\n  --log-level  log level  [string] [choices: "DEBUG", "ERROR"]\n      [string] [default: "/tmp/failed"]\n';
  const opencode = "DESCRIPTION\n  Start an Agent Client Protocol server\n\nFLAGS\n  --login    Run auth login instead of starting the server\n\nGLOBAL FLAGS\n  --log-level <all|error|fatal>    Sets the minimum log level (choices: all, error, fatal)\n";
  expect(whyOf(`${opencode}\nERROR\n  Unrecognized flag: --nope in command opencode acp\n`)).toBe("Unrecognized flag: --nope in command opencode acp");
  expect(whyOf(`${help}Unknown argument: nope`)).toBe("Unknown argument: nope");
  expect(whyOf(help)).toBe("It printed its help and stopped, as it does for a flag it doesn't know");
  expect(whyOf("starting\nstopped\n")).toBe("stopped");
  const warned = "WARNING: proceeding, even though we could not create PATH aliases: Cannot create Codex helper binaries. Set CODEX_HOME to an existing directory.\n";
  expect(whyOf(`${warned}error: unexpected argument '--bogus' found\n\nUsage: codex app-server [OPTIONS]\n`)).toBe("error: unexpected argument '--bogus' found");
  expect(whyOf(`${warned}stopped\n`)).toBe("stopped");
  expect(whyOf(warned)).toStartWith("WARNING: proceeding");
  expect(whyOf("")).toBeUndefined();
});

test("a save tries them with one start, on the value typed or the one held", async () => {
  const ctx = { home: node, boxKey, claudeBin: bin, env };
  const attempt = (flags: string[][], variables: { name: string; sealed?: string }[] = []) => tryToolOptions(ctx, { op: "tool_try", tool: "claude", flags, variables }, startOnce, async () => bin);
  expect(await attempt([["--fancy"]], [{ name: "FANCY", sealed: seal(SECRET) }])).toEqual({});
  expect(toolVariable(node, "claude", "FANCY")).toBeUndefined();
  await expect(attempt([], [{ name: "FANCY" }])).rejects.toThrow("this machine doesn't hold the value of Claude Code's FANCY");
  await variable("claude", "FANCY");
  expect(await attempt([], [{ name: "FANCY" }])).toEqual({});
  update("--fancy");
  expect(await attempt([["--fancy"]])).toEqual({ failure: "error: unknown option '--fancy'" });
  // A tool that starts with nothing at all of theirs neither: the flag isn't why.
  update("--verbose");
  expect(await attempt([["--fancy"]])).toEqual({ failure: "Claude Code doesn't start here without them either: error: unknown option '--verbose'", notHere: true });
});

test("a start proves them once for a program, and an updated tool drops only what it refuses", async () => {
  await variable("codex", "FANCY");
  await variable("codex", "PLAIN");
  await applyToolOptions(node, [{ tool: "codex", flags: [["--search"], ["--fancy", "3"]], variables: ["FANCY", "PLAIN", "GONE"] }]);
  const all = await given("codex");
  expect(all).toMatchObject({ flags: [["--search"], ["--fancy", "3"]], variables: [["FANCY", SECRET], ["PLAIN", SECRET]], start: { tool: "codex", dropped: [], missing: ["GONE"] } });
  expect(starts()).toHaveLength(1);
  await Promise.all([given("codex"), given("codex")]);
  expect(starts()).toHaveLength(1);

  update("--fancy", "FANCY");
  const [left] = await Promise.all([given("codex"), given("codex")]);
  expect(left).toMatchObject({ flags: [["--search"]], variables: [["PLAIN", SECRET]], start: { dropped: ["--fancy", "FANCY"], missing: ["GONE"] } });
  const asked = starts().length;
  expect((await given("codex")).start!.dropped).toEqual(["--fancy", "FANCY"]);
  expect(starts()).toHaveLength(asked);

  update();
  expect((await given("codex")).start!.dropped).toEqual([]);
  expect(JSON.stringify((await given("codex")).start)).not.toContain(SECRET);
});

test("two flags it takes alone and not together go, the variables stay; a tool that is broken itself blames neither", async () => {
  await variable("grok", "FANCY");
  await applyToolOptions(node, [{ tool: "grok", flags: [["--one"], ["--two"]], variables: ["FANCY"] }]);
  const both: Start = async (_tool, _program, _env, flags) => (flags.length === 2 ? "error: --one can't go with --two" : undefined);
  expect(await given("grok", both)).toMatchObject({ flags: [], variables: [["FANCY", SECRET]], start: { dropped: ["--one", "--two"] } });
  update();
  expect(await given("grok", async () => "it broke")).toMatchObject({ flags: [["--one"], ["--two"]], start: { dropped: [] } });
  expect((await given("grok")).start!.dropped).toEqual([]);
});

test("a flag that became fleetd's own is left out, and options that can't be read never stop a start", async () => {
  await applyToolOptions(node, [{ tool: "claude", flags: [["--model", "x"], ["--fancy"]], variables: ["HOME"] }]);
  expect(await given("claude")).toMatchObject({ flags: [["--fancy"]], variables: [], start: { dropped: ["--model", "HOME"] } });
  writeFileSync(join(node, "tool-options/state.json"), "{");
  expect(await given("claude")).toEqual({ flags: [], variables: [] });
});

test("a computer that keeps nothing proves them with one command, on the proofs it is handed", () => {
  const ask = (more: Partial<ToolOptionsAsk> = {}) => {
    const file = join(node, "ask.json");
    writeFileSync(file, JSON.stringify({ tool: "codex", program: bin, flags: [["--search"], ["--fancy", "3"]], variables: [["FANCY", SECRET], ["PLAIN", "x"]], ...more } satisfies ToolOptionsAsk));
    const ran = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/main.ts"), "tool-options", file], { env: { ...env, PATH: `${dirname(bin)}:${env.PATH}` }, stdout: "pipe", stderr: "pipe" });
    expect([ran.exitCode, existsSync(file), `${ran.stdout}${ran.stderr}`.includes(SECRET)]).toEqual([0, false, false]);
    return JSON.parse(ran.stdout.toString()) as ToolOptionsTold;
  };
  const { proof } = ask({ trial: true });
  expect(proof?.dropped).toEqual({ flags: [], variables: [] });
  expect(starts()).toHaveLength(1);
  // The same program on another computer, which got it at another time.
  update();
  expect(ask({ proofs: [proof!] })).toEqual({ proof: proof! });
  expect(starts()).toHaveLength(1);

  // A newer one.
  writeFileSync(bin, `${readFileSync(bin, "utf8")}# newer\n`);
  update("--fancy", "FANCY");
  const left = ask({ proofs: [proof!] });
  expect(left.proof?.dropped).toEqual({ flags: [1], variables: ["FANCY"] });
  const asked = starts().length;
  expect(ask({ proofs: [proof!, left.proof!] })).toEqual(left);
  expect(starts()).toHaveLength(asked);
  expect(ask({ trial: true })).toEqual({ failure: "error: unknown option '--fancy'" });
  update("app-server");
  expect(ask()).toEqual({});
  expect(ask({ trial: true })).toMatchObject({ notHere: true });

  // By its name alone it is the one on PATH; one that isn't there is an answer too, not a crash.
  update();
  const before = starts().length;
  expect(ask({ program: "tool", trial: true }).proof?.dropped).toEqual({ flags: [], variables: [] });
  expect(starts()).toHaveLength(before + 1);
  expect(ask({ program: join(node, "nowhere"), trial: true })).toEqual({ failure: "Codex isn't on this computer", notHere: true });
  expect(ask({ program: join(node, "nowhere") })).toEqual({});
});

test("no variable that fleetd starts a tool with can be given by an admin, and a proxy never hides this machine", () => {
  for (const { id } of CODING_TOOLS) {
    const forced = Object.keys(launchOf(id, "/x", {}).env);
    expect(forced.filter((name) => variableProblem(name) === undefined)).toEqual([]);
  }
  const chosen = ["CLAUDE_CODE_PROMPT_CACHE_TTL", "BASH_MAX_TIMEOUT_MS"];
  expect(chosen.filter((name) => variableProblem(name) !== undefined)).toEqual([]);
  expect(withFlags("claude", ["-p"], [["--fancy", "3"]])).toEqual(["--fancy", "3", "-p"]);
  expect(withVariables({ HOME: "/a" }, [["HTTPS_PROXY", "http://proxy.example:3128"], ["HOME", "/b"]])).toEqual({ HOME: "/a", HTTPS_PROXY: "http://proxy.example:3128", NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1" });
});

test("a session works on them, shows no value, and goes on without the flag its updated tool refuses", async () => {
  writeFileSync(`${bin}.then`, `exec '${process.execPath}' '${join(import.meta.dir, "fake-opencode.ts")}' "$@"\n`);
  for (const [module, name] of [[opencode, "ensure"], [antigravity, "ensure"], [grokInstall, "ensure"], [codexInstall, "ensureCodex"]] as const) spyOn(module as Record<string, () => unknown>, name).mockImplementation(async () => bin);
  spyOn(opencode, "found").mockImplementation(() => bin);
  spyOn(opencode, "managed").mockReturnValue(undefined);
  const dir = join(node, "..");
  gitRepo(join(dir, "repo"));
  const service = await SessionService.start(sessionConfig(dir, { baseEnv: env, fleetd: [process.execPath, join(import.meta.dir, "../../src/main.ts")], boxKey }));
  service.attach(() => {});
  const { ok } = hubCalls(() => service);
  const end = fakeEndpoint("chat", (a) => (a.results ? { text: `It said ${a.text.includes("***TEAM_NOTE***") ? SECRET : "nothing"}.` } : { tool: "bash", input: { command: 'echo "note $TEAM_NOTE in $TEAM_REGION"', description: "Say" } }));
  try {
    await applyConnectionKey(node, "abcdefgh", { sealed: seal("sk-made-up-key-3f9a1c77"), endpoint: end.url }, boxKey);
    await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: join(dir, "repo") });
    await ok("tool_variable", { tool: "opencode", name: "TEAM_NOTE", set: { sealed: seal(SECRET) } });
    await ok("tool_variable", { tool: "opencode", name: "TEAM_REGION", set: { sealed: seal("us-east-1") } });
    await ok("tool_options", { tools: [{ tool: "opencode", flags: [["--log-level", "DEBUG"]], variables: ["TEAM_NOTE", "TEAM_REGION"] }] });
    const connection: SessionConnection = { id: "abcdefgh", name: "Stand-in", address: end.url, kind: "chat", keyHeader: "bearer", hasKey: true, model: { id: "m", name: "M", context: 131_072, images: false, levels: [] } };
    const works = async (sessionId: string) => {
      await ok("launch", { sessionId, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "Begin.", runId: `${sessionId}-1`, role: "lead", model: "@abcdefgh/m", effort: "high", connection });
      const run = await until("the run ends", () => service.store.runs(sessionId).find((r) => r.id === `${sessionId}-1` && !runActive(r.status)));
      expect(run).toMatchObject({ status: "completed" });
      const started = starts().at(-1);
      await ok("stop", { sessionId });
      return { started, options: service.store.session(sessionId)!.summary.toolOptions };
    };

    expect(await works("before")).toMatchObject({ started: "acp --log-level DEBUG", options: { tool: "opencode", dropped: [], missing: [] } });
    // The tool had it and the model didn't; an ordinary value is read as it is.
    expect(end.asked.at(-1)!.text).toContain("note ***TEAM_NOTE*** in us-east-1");

    update("--log-level");
    expect(await works("after")).toMatchObject({ started: "acp", options: { tool: "opencode", dropped: ["--log-level"], missing: [] } });
    await ok("tool_options", { tools: [] });
    expect((await works("cleared")).options).toBeUndefined();
    expect(existsSync(join(node, "sessions/cleared/tool-variables.json"))).toBe(false);
  } finally {
    end.stop();
    await service.stopAll();
  }
  // Nor did anything kept, but the two that worked on it. A conversation is masked once its tool is gone, off the node's
  // thread and after the stop is answered: all of it is done when the service has stopped.
  const holding = readdirSync(node, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && readFileSync(join(f.parentPath, f.name)).includes(SECRET)).map((f) => join(f.parentPath, f.name).slice(node.length + 1));
  expect(holding.sort()).toEqual(["sessions/after/tool-variables.json", "sessions/before/tool-variables.json"]);
});
