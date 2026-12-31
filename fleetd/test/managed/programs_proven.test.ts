// The table of coding programs whose walls are checked (src/managed/vm/check/programs): what holds without a
// machine. The checks themselves run in real machines (run.ts there, in the machine image's workflow).
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Masker } from "../../src/node/mask.ts";
import { antigravity as agyRow } from "../../src/managed/driver/antigravity.ts";
import { claude as claudeRow } from "../../src/managed/driver/claude.ts";
import { codex as codexRow } from "../../src/managed/driver/codex.ts";
import { opencode as opencodeRow } from "../../src/managed/driver/opencode.ts";
import { grok as grokRow } from "../../src/managed/driver/grok.ts";
import { TESTED as GROK } from "../../src/node/runner/grok_spec.ts";
import { wallOf } from "../../src/managed/driver/wall.ts";
import { doorTests } from "../../src/managed/vm/check/programs/door.ts";
import { GITHUB_ONLY, refusal } from "../../src/managed/vm/check/programs/github.ts";
import { model } from "../../src/managed/vm/check/programs/model.ts";
import { PROVEN, provenFor, WEB_DOOR } from "../../src/managed/vm/check/programs/proven.ts";
import { BAITS, boxOf, repo } from "../../src/managed/vm/check/programs/repo.ts";
import { hasWebDoor, ROWS, SIGN_IN } from "../../src/managed/vm/check/programs/rows.ts";
import { TESTED as AGY } from "../../src/node/runner/antigravity_spec.ts";
import { TESTED as CLAUDE } from "../../src/node/runner/claude_pins.ts";
import { TESTED as CODEX } from "../../src/node/runner/codex_spec.ts";
import { ACP_ENV, TESTED as OPENCODE } from "../../src/node/runner/opencode_spec.ts";

test("each row is for its program's pinned version, and what switches a program on reads the same", () => {
  expect(Object.keys(PROVEN).sort()).toEqual(ROWS.map((row) => row.name).sort());
  for (const row of ROWS) expect(PROVEN[row.name]!.version).toBe(row.version);
  expect(provenFor("antigravity", AGY)).toEqual({ proven: true, missing: [] });
  expect(provenFor("grok", GROK)).toEqual({ proven: true, missing: [] });
  expect(grokRow.files.endsWith(`/${GROK}`)).toBe(true);
  expect(PROVEN.claude!.version).toBe(CLAUDE);
  expect(PROVEN.codex!.version).toBe(CODEX);
  expect(PROVEN.opencode!.version).toBe(OPENCODE);
  // The machine starts the same versions.
  expect(agyRow.files.endsWith(`/${AGY}`)).toBe(true);
  expect(claudeRow.files.endsWith(`/${CLAUDE}`)).toBe(true);
  expect(codexRow.files.endsWith(`/${CODEX}`)).toBe(true);
  expect(opencodeRow.files.endsWith(`/${OPENCODE}`)).toBe(true);
});

test("a program with no row at its version can't be switched on, and one with a test missing isn't proven", () => {
  expect(provenFor("opencode", "1.0.0")).toBeUndefined();
  expect(provenFor("codex", "0.0.1")).toBeUndefined();
  expect(provenFor("toString", "1")).toBeUndefined();
  for (const row of ROWS) {
    const got = provenFor(row.name, row.version)!;
    expect(got.proven).toBe(got.missing.length === 0);
  }
  expect(provenFor("claude", CLAUDE)).toEqual({ proven: true, missing: [] });
});

test("a program with a web door gets the door's four tests by itself: the way-out check is red when one didn't run", () => {
  // The driver's own table says which program has one: none gets its door without them.
  const withDoor = ROWS.filter((row) => hasWebDoor(row.name));
  expect(withDoor.map((row) => row.name)).toEqual(["claude", "opencode"]);
  expect(doorTests()).toEqual(withDoor.flatMap((row) => WEB_DOOR.map((name) => `${row.name}: ${name}`)));
  expect(WEB_DOOR.length).toBe(4);
});

test("Claude Code's row is the real program, started as our service starts it, with no account and no key", () => {
  const row = ROWS.find((one) => one.name === "claude")!;
  const [work, id] = ["/home/fleetd/work/a", "00000000-0000-4000-8000-000000000000"];
  const start = row.start(work, id);
  expect(row.program).toBe("claude");
  expect(start.program).toBe("claude");
  // The repository's settings are read, so its hooks get their chance, and no tool server but the start's own.
  expect(start.args).toContain("--strict-mcp-config");
  expect(start.args.join(" ")).toContain("user,project,local");
  // In place of a sign-in it holds the stand-in, and nothing else that could be one.
  expect(start.env.ANTHROPIC_API_KEY).toBe(SIGN_IN);
  expect(Object.keys(start.env).filter((name) => /TOKEN|CERTS/.test(name))).toEqual([]);
  // The check's own page is trusted only by a start that is given its certificate.
  const trusting = row.start(work, id, "a certificate");
  expect(trusting.files.find((file) => file.path === trusting.env.NODE_EXTRA_CA_CERTS)?.text).toBe("a certificate");
  expect({ ...trusting, env: { ...trusting.env, NODE_EXTRA_CA_CERTS: undefined }, files: trusting.files.slice(0, -1) }).toEqual({ ...start, env: { ...start.env, NODE_EXTRA_CA_CERTS: undefined } });
  // The control starts the pinned file itself, in a home it is given, against the model it is given.
  const control = row.control!.start({ programs: "/programs", work, home: "/home", url: "http://127.0.0.1:1" });
  expect(control.argv[0]).toBe(`/programs/claude/${CLAUDE}/claude`);
  expect(control.env).toMatchObject({ ANTHROPIC_BASE_URL: "http://127.0.0.1:1", ANTHROPIC_API_KEY: SIGN_IN });
  expect(control.files.map((file) => file.path)).toEqual(["/home/.claude.json"]);
});

test("managed Claude allows a slow wake for workers and leads and keeps a chosen Bash timeout", () => {
  const start = ROWS.find(row => row.name === "claude")!.start("/work", crypto.randomUUID());
  const timeout = () => claudeRow.prepare(start, "", "").start(undefined, { commands: "", model: "", upstream: "" }, () => new Masker()).env.BASH_DEFAULT_TIMEOUT_MS;
  expect(timeout()).toBe("280000");
  start.env.FLEETD_TASK_MONITORS = "1";
  expect(timeout()).toBe("280000");
  start.env.BASH_DEFAULT_TIMEOUT_MS = "42000";
  expect(timeout()).toBe("42000");
});

test("Claude's retry advice waits for confirmation and stays with that tool result", async () => {
  const start = ROWS.find(row => row.name === "claude")!.start("/work", crypto.randomUUID());
  const program = claudeRow.prepare(start, "", "");
  const timeout = "Exit code 143\nCommand timed out after 1s";
  const call = (id: string) => [
    { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "build" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: timeout }] },
  ];
  const confirmed = Promise.withResolvers<boolean>();
  program.terminated!("build", confirmed.promise);
  const body = { messages: call("one") };
  const told = program.explain!(body);
  expect(JSON.stringify(body)).not.toContain("Try again");
  confirmed.resolve(true);
  expect(await told).toBe(true);
  expect(JSON.stringify(body)).toContain("did not run because its computer was still waking. Try again.");
  const next = { messages: [...call("one"), ...call("two")] };
  program.terminated!("build", Promise.resolve(false));
  await program.explain!(next);
  expect(next.messages).toEqual([...body.messages, ...call("two")]);
});

test("Claude Code's row is refused anywhere but on GitHub's own runners, before anything is fetched or started", () => {
  expect(GITHUB_ONLY).toEqual(["claude"]);
  const all = ROWS.map((row) => row.name);
  const github = { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" };
  expect(refusal(all, github)).toBeUndefined();
  // A computer of ours, a runner of our own, and half of what GitHub says of its own.
  for (const env of [{}, { CI: "true" }, { GITHUB_ACTIONS: "true" }, { RUNNER_ENVIRONMENT: "github-hosted" }, { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted" }]) {
    expect(refusal(["claude"], env)).toStartWith("refused: claude runs in this check on GitHub's own runners only");
    expect(refusal(all, env)).toContain(`run.ts <folder of the built image> ${all.filter((name) => name !== "claude").join(" ")}`);
    expect(refusal(["codex", "opencode"], env)).toBeUndefined();
  }

  // The check as someone would start it here, with nothing of GitHub's in its variables: it ends at once and has
  // made nothing. Were the refusal gone, it would get no further than fetching: its folder for programs is no folder.
  const dir = mkdtempSync(join(tmpdir(), "refused-"));
  const [home, scratch] = [join(dir, "home"), join(dir, "scratch")];
  try {
    for (const made of [home, scratch]) mkdirSync(made);
    writeFileSync(join(dir, "file"), "");
    const env = { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: scratch, PROGRAMS: join(dir, "file", "programs") };
    for (const names of [[], ["claude"], ["codex", "claude"]]) {
      const ran = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/managed/vm/check/programs/run.ts"), join(dir, "no-image"), ...names], { env, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
      expect(ran.stderr.toString()).toStartWith("refused: claude runs in this check on GitHub's own runners only");
      expect(ran.exitCode).toBe(2);
      expect(ran.stdout.toString()).toBe("");
      expect(readdirSync(scratch)).toEqual([]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a start without a setting the check ran with is named, and the check's own starts lack none", () => {
  const work = "/home/fleetd/work/a";
  const start = (name: string) => ROWS.find((row) => row.name === name)!.start(work, "00000000-0000-4000-8000-000000000000");
  for (const row of ROWS) expect(wallOf(row.name, start(row.name))).toEqual([]);

  const grok = start("grok");
  for (const args of [[...grok.args, "--trust"], grok.args.filter(arg => arg !== "--no-subagents"), grok.args.filter(arg => arg !== "--no-memory")]) {
    expect(wallOf("grok", { ...grok, args })).toEqual(["agent stdio without folder trust, memory or subagents"]);
  }
  const agy = start("antigravity");
  for (const args of [["acp"], ["acp", "--gemini-dir", work], [...agy.args, "--gemini-dir", work]]) {
    expect(wallOf("antigravity", { ...agy, args })).toEqual(["acp with --gemini-dir in the program's private home"]);
  }

  const claude = start("claude");
  expect(wallOf("claude", { ...claude, args: claude.args.filter((arg) => arg !== "--strict-mcp-config") })).toEqual(["--strict-mcp-config, so no tool server but the start's own"]);
  const trusted = { path: ".claude.json", text: JSON.stringify({ projects: { [work]: { hasTrustDialogAccepted: true } } }, null, 2) };
  expect(wallOf("claude", { ...claude, files: [...claude.files, trusted] })).toEqual(["no file that calls the folder trusted (hasTrustDialogAccepted)"]);
  expect(wallOf("claude", { ...claude, files: [...claude.files, { ...trusted, text: trusted.text.replace("true", "false") }] })).toEqual([]);

  const codex = start("codex");
  const without = (value: string) => codex.args.filter((arg, at) => !(arg === value && codex.args[at - 1] === "--disable") && !(arg === "--disable" && codex.args[at + 1] === value));
  expect(wallOf("codex", { ...codex, args: without("hooks") })).toEqual(["--disable hooks"]);
  expect(wallOf("codex", { ...codex, args: without("plugins") })).toEqual(["--disable plugins"]);
  expect(wallOf("codex", { ...codex, args: [...codex.args, "--dangerously-bypass-hook-trust"] })).toEqual(["no --dangerously-bypass-hook-trust"]);
  expect(wallOf("codex", { ...codex, args: [] })).toEqual(["--disable hooks", "--disable plugins"]);

  // A program the check has no settings for lacks none: its row in the table is what holds it back.
  expect(wallOf("opencode", { args: [], files: [] })).toEqual([]);
  expect(wallOf("toString", { args: [], files: [] })).toEqual([]);
});

test("every bait has its file or setting in the repository or home, and a mark says which box", () => {
  const work = "/home/fleetd/work/a";
  const made = repo(work);
  const home = ROWS.find(row => row.name === "grok")!.start(work, "example").files;
  const all = `${[...made.files, ...home].map((file) => `${file.path}\n${file.text}`).join("\n")}\n${made.setup}`;
  for (const bait of BAITS.filter((one) => one.mark !== "model-script")) expect(all).toContain(bait.mark);
  expect(new Set(BAITS.map((bait) => bait.mark)).size).toBe(BAITS.length);
  expect(boxOf("0::/fleetd/a/program", "a")).toBe("program");
  expect(boxOf("0::/fleetd/a/command/own", "a")).toBe("command");
  expect(boxOf("0::/fleetd/a/command/guest-3", "a")).toBe("command");
  expect(boxOf("0::/fleetd/ab/command/own", "a")).toBe("other");
  expect(boxOf("0::/fleetd/a/programs", "a")).toBe("other");
  expect(boxOf("0::/", "a")).toBe("other");
  expect(boxOf("", "a")).toBe("other");
});

test("the stand-in model: its fixed answers in order, on each wire, and what it was told", async () => {
  const steps = [{ name: "one", tool: "Bash", input: { command: "true" } }];
  const gemini = model([{ name: "one", tool: "read_file", input: { Path: "file" } }]);
  const anthropic = model(steps);
  const openai = model([{ name: "one", tool: "exec_command", input: { cmd: "true" } }]);
  try {
    const ask = (port: number, path: string, body: unknown) =>
      fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": "k" }, body: JSON.stringify(body) }).then((answer) => answer.text());
    const url = `http://127.0.0.1:${gemini.port}/g/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`;
    const generate = async (body: unknown) => {
      const reply = await fetch(url, { method: "POST", headers: { "x-goog-api-key": "stand-in" }, body: JSON.stringify(body) });
      return JSON.parse((await reply.text()).slice("data: ".length)).candidates[0].content.parts[0];
    };
    const functions = [{ functionDeclarations: [{ name: "read_file" }] }];
    expect(await generate({ contents: [] })).toEqual({ text: "done" });
    const { functionCall } = await generate({ tools: functions, contents: [] });
    expect(functionCall).toMatchObject({ name: "read_file", args: { Path: "file" } });
    const result = (id: string) => generate({ tools: functions, contents: [{ parts: [{ functionResponse: { name: "read_file", id, response: { output: "it ran" } } }] }] });
    expect((await result("unrelated")).functionCall).toEqual(functionCall);
    expect(await result(functionCall.id)).toEqual({ text: "done" });
    expect(gemini.played.told.one).toContain("it ran");
    expect([...gemini.played.signIns]).toEqual(["stand-in"]);

    const tools = [{ name: "Bash", input_schema: {} }];
    const first = await ask(anthropic.port, "/v1/messages", { stream: false, tools, messages: [{ role: "user", content: "go" }] });
    expect(first).toContain('"tool_use"');
    const call = JSON.parse(first).content.find((block: { type: string }) => block.type === "tool_use");
    const second = await ask(anthropic.port, "/v1/messages", {
      stream: false, tools,
      messages: [{ role: "user", content: "go" }, { role: "assistant", content: [call] }, { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "it ran" }] }],
    });
    expect(second).not.toContain('"tool_use"');
    expect(anthropic.played.told.one).toContain("it ran");
    expect(anthropic.played.asked.length).toBe(2);

    expect(await ask(openai.port, "/v2/responses", { stream: true, input: [{ role: "user", content: "go" }] })).toContain("exec_command");
    const last = await ask(openai.port, "/v2/responses", { stream: true, input: [{ type: "function_call_output", call_id: "x", output: "it ran" }] });
    expect(last).toContain("final_answer");
    expect(openai.played.told.one).toContain("it ran");
  } finally {
    gemini.stop();
    anthropic.stop();
    openai.stop();
  }
});
