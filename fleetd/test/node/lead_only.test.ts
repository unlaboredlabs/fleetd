// A bot's writers and reviewers get the connections a person added under Custom MCP, and run with full access: nothing
// they call asks. On a bot whose "Ask me before it acts" is Every send or When unsure, an agent's send, share, delete or
// spend through such a connection must not go out: it is refused where it is made, and the agent reads one line that
// says to hand it to its lead, which asks the person. Its reads and plain writes run, and on Never everything does.
//
// Each test goes from the bot's setting in the hub to what the agent's own harness is started with, then makes the
// calls as that harness makes them, against a stand-in connection that logs what really reached it
// (./fake-connection.ts):
// - Claude: the PreToolUse hooks of its settings, run as Claude Code runs them (`claude` below), with the real
//   `fleetd lead-only-hook`.
// - Codex, Gemini (Antigravity) and Grok: the MCP servers of its spec, the real `fleetd mcp-gateway` among them,
//   called over stdio as the harness calls it.
import { afterAll, afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Registry } from "../../src/hub/api/registry.ts";
import { CUSTOM_ASK_WORDS, customAsks } from "../../src/hub/integrations/policy.ts";
import { mcpServers } from "../../src/hub/mcp_servers/index.ts";
import { setApprovals } from "../../src/hub/project_lead/checker.ts";
import { registerAll } from "../../src/hub/serve/areas.ts";
import { hook, hookAnswer, type LeadOnly, leadOnly, matcher, refusal } from "../../src/node/lead_only.ts";
import * as antigravity from "../../src/node/runner/antigravity_spec.ts";
import * as claude from "../../src/node/runner/claude_spec.ts";
import * as codex from "../../src/node/runner/codex_spec.ts";
import * as grok from "../../src/node/runner/grok_spec.ts";
import { holdHook, settingsOverlay } from "../../src/node/sessions/index.ts";
import type { McpAgentRole, McpSessionConfig } from "../../src/shared/sessions.ts";
import { isoMs } from "../../src/hub/store/time.ts";
import { tempHome } from "../helpers.ts";
import { caller, PROJECT, testHub } from "../hub-helpers.ts";

type Json = Record<string, any>;
type Mode = "ask" | "checker" | "yolo";

const home = tempHome();
afterAll(home.done);
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0).reverse()) done();
});

const main = join(import.meta.dir, "../../src/main.ts");
const fleetd = [process.execPath, main];
const ADMIN = caller("admin", true, { personId: "p_ada", name: "Ada" });
const SCOPE = { kind: "project", ...PROJECT } as const;
const HAND = "Hand it to your lead: put the exact call in your result, or tell the lead now with ask_lead";

/** A bot with the connections a person added, on `mode`: what the hub gives a session of it at launch and with each
 * send (`sessionConfig`). `acme` and `ledger` are saved as the Custom MCP form saves them, `acme` for every agent and
 * `ledger` for the lead alone; `wiki` has a named integration. */
async function botOn(mode: Mode): Promise<McpSessionConfig> {
  const t = testHub();
  cleanups.push(t.done);
  const tools = new Registry();
  registerAll(tools);
  const set = async (input: Json) => {
    const out = (await tools.call(t.hub, ADMIN, "mcp_server_set", { scope: SCOPE, enabled: true, transport: { type: "stdio", command: "x-mcp" }, env: [], headers: [], ...input })) as { error?: { kind: string; message?: string; error?: Error } };
    if (out.error) throw new Error(out.error.error?.message ?? out.error.message ?? out.error.kind);
  };
  await set({ name: "acme", roles: { lead: true, writers: true, reviewers: true } });
  await set({ name: "ledger", roles: { lead: true, writers: false, reviewers: false } });
  mcpServers(t.hub).put({ name: "wiki", scope: SCOPE, enabled: true, roles: { lead: true, writers: true, reviewers: true }, transport: { type: "stdio", command: "wiki-mcp" }, integration: { readTools: ["list_pages"] }, updatedAt: isoMs(t.hub.clock.now()) } as never);
  setApprovals(t.hub.db.conn, PROJECT, mode);
  return mcpServers(t.hub).sessionConfig(PROJECT) as McpSessionConfig;
}

/** What an agent of the bot leaves to its lead, as its node reads it from the servers kept for its start. */
const heldOn = async (mode: Mode, role: McpAgentRole = "writer") => leadOnly(role, await botOn(mode));

let logs = 0;
/** A session's `--mcp-config`: the stand-in connection as `acme`, and fleetd's own server. `log`: every call that reaches the connection. */
function session() {
  const log = join(home.dir, `acme-${++logs}.log`);
  writeFileSync(log, "");
  const config = JSON.stringify({
    mcpServers: {
      acme: { type: "stdio", command: process.execPath, args: [join(import.meta.dir, "fake-connection.ts")], env: { CONNECTION_LOG: log } },
      fleetd: { type: "stdio", command: process.execPath, args: [main, "agent-mcp", "--role", "worker"], env: {} },
    },
  });
  return { config, reached: () => readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

/** A stdio MCP server run as a harness runs it, and one tool of it called: the answer's text, and whether it is an error. */
async function overStdio(server: { command: string; args: string[]; env: Record<string, string> }, calls: { name: string; arguments: Json }[]): Promise<{ text: string; isError: boolean }[]> {
  const proc = Bun.spawn([server.command, ...server.args], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home.dir, ...server.env }, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const waiting = new Map<number, (m: Json) => void>();
  void (async () => {
    let buffer = "";
    for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
      buffer += new TextDecoder().decode(chunk);
      for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
        const m = JSON.parse(buffer.slice(0, nl)) as Json;
        buffer = buffer.slice(nl + 1);
        waiting.get(m.id)?.(m);
      }
    }
  })();
  let id = 0;
  const ask = (method: string, params: Json) => {
    const mine = ++id;
    const got = new Promise<Json>((resolve) => waiting.set(mine, resolve));
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: mine, method, params })}\n`);
    proc.stdin.flush();
    return got;
  };
  try {
    await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "harness", version: "1" } });
    const out: { text: string; isError: boolean }[] = [];
    for (const call of calls) {
      const { result } = await ask("tools/call", call);
      out.push({ text: result.content[0].text, isError: result.isError === true });
    }
    return out;
  } finally {
    proc.kill();
    await proc.exited;
  }
}

/** The calls an agent makes on the connection, in order: a send, a delete, a send through the connection's own
 * gateway, a read, a read whose name mentions a message, and a plain write. */
const CALLS: [tool: string, args: Json][] = [
  ["send_message", { channel: "#general", text: "shipped" }],
  ["delete_page", { id: "p-7" }],
  ["call_tool", { name: "send_message", arguments: { channel: "#general", text: "shipped" } }],
  ["list_channels", {}],
  ["message_history", { channel: "#general" }],
  ["create_ticket", { title: "Follow up" }],
];
const RAN = ["list_channels", "message_history", "create_ticket"];
const ALL = ["send_message", "delete_page", "call_tool:send_message", ...RAN];

/** Claude Code's PreToolUse step for one call, as its hooks reference describes it (code.claude.com/docs/en/hooks):
 * a matcher of only letters, digits, `_`, `-`, spaces, `,` and `|` is a list of exact names, `*` or none matches
 * all, any other is a JavaScript regular expression, unanchored; each matching command gets the event on stdin; exit
 * 2 blocks with its stderr, and a `permissionDecision: "deny"` on stdout blocks with its reason. A command that
 * reaches its `timeout` is cancelled, and one that fails any other way than exit 2 is a failure too: the call is
 * made all the same, unless the hook says `onFailure: "block"`. No hook runs while `disableAllHooks` is true, read
 * as "the value left after settings precedence applies": the settings claude is passed (`settings`) over a repo's
 * and the person's own files (`files`). `ran`: how many commands it started; `second`: how long one second of a
 * hook's timeout lasts here, in ms. */
async function claudeHooks(settings: string, tool: string, input: Json, files: { disableAllHooks?: boolean } = {}, second = 1000): Promise<{ denied?: string; ran: number }> {
  const passed = JSON.parse(settings) as { disableAllHooks?: boolean; hooks: { PreToolUse: { matcher?: string; hooks: { command: string; timeout?: number; onFailure?: string }[] }[] } };
  if (passed.disableAllHooks ?? files.disableAllHooks) return { ran: 0 };
  const groups = passed.hooks.PreToolUse;
  const matches = (m: string | undefined) => {
    if (m === undefined || m === "" || m === "*") return true;
    if (/^[A-Za-z0-9_\- ,|]+$/.test(m)) return m.split(/[|,]/).map((x) => x.trim()).includes(tool);
    return new RegExp(m).test(tool);
  };
  let denied: string | undefined;
  let ran = 0;
  for (const group of groups) {
    if (!matches(group.matcher)) continue;
    for (const h of group.hooks) {
      ran++;
      const proc = Bun.spawn(["/bin/sh", "-c", h.command], { stdin: new Blob([JSON.stringify({ hook_event_name: "PreToolUse", permission_mode: "bypassPermissions", tool_name: tool, tool_input: input })]), stdout: "pipe", stderr: "pipe", detached: true });
      let late = false;
      // Cancelled with what it started: the command's own children hold its output open.
      const limit = setTimeout(() => ((late = true), process.kill(-proc.pid, "SIGKILL")), (h.timeout ?? 600) * second);
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      clearTimeout(limit);
      if (late) {
        if (h.onFailure === "block") denied ??= "the hook timed out";
      } else if (code === 2) denied ??= err.trim();
      else if (code === 0 && out.trim()) {
        const said = (JSON.parse(out) as Json).hookSpecificOutput;
        if (said?.permissionDecision === "deny") denied ??= said.permissionDecisionReason as string;
      } else if (code !== 0 && h.onFailure === "block") denied ??= err.trim() || "the hook failed";
    }
  }
  return { ...(denied !== undefined ? { denied } : {}), ran };
}

/** A Claude agent's settings as its node writes them: the update hold's hook for every tool, as today, and the
 * lead-only one when the agent has anything to leave to its lead. */
const claudeSettings = (held: LeadOnly | undefined) =>
  settingsOverlay({}, {}, "claude-haiku-5-5", claude.roleAsk("worker", "full-access"), false, false, holdHook(fleetd, home.dir), undefined, {}, undefined, held ? hook(fleetd, held) : undefined);

/** The session's calls made by a Claude agent: each goes to the connection unless a hook refused it. */
async function asClaude(held: LeadOnly | undefined) {
  const s = session();
  const settings = claudeSettings(held);
  const [server] = antigravity.mcpServers(JSON.stringify({ mcpServers: { acme: JSON.parse(s.config).mcpServers.acme } })) as [{ command: string; args: string[]; env: { name: string; value: string }[] }];
  const direct = { command: server.command, args: server.args, env: Object.fromEntries(server.env.map((p) => [p.name, p.value])) };
  const told: Record<string, string> = {};
  const started: Record<string, number> = {};
  for (const [tool, args] of CALLS) {
    const step = await claudeHooks(settings, `mcp__acme__${tool}`, args);
    // The hold's hook runs for every tool, as it does today: what is counted is what this change adds to a call.
    started[tool] = step.ran - 1;
    if (step.denied !== undefined) told[tool] = step.denied;
    else await overStdio(direct, [{ name: tool, arguments: args }]);
  }
  return { told, started, reached: s.reached(), settings };
}

/** The session's calls made by an agent whose harness reaches the bot's connections through fleetd's gateway: Codex's
 * `mcp_servers`, or Antigravity's and Grok's ACP `mcpServers`. */
async function throughGateway(servers: Json | Json[], s: ReturnType<typeof session>) {
  const found = Array.isArray(servers) ? servers.find((x) => x.name === antigravity.GATEWAY) : servers[antigravity.GATEWAY];
  expect(found).toBeDefined();
  const env = Array.isArray(found.env) ? Object.fromEntries(found.env.map((p: { name: string; value: string }) => [p.name, p.value])) : found.env;
  const answers = await overStdio({ command: found.command, args: found.args, env }, CALLS.map(([tool, args]) => ({ name: "call", arguments: { server: "acme", tool, arguments: args } })));
  const told: Record<string, string> = {};
  answers.forEach((a, i) => {
    if (a.isError) told[CALLS[i]![0]] = a.text;
  });
  return { told, reached: s.reached() };
}

const common = (s: ReturnType<typeof session>) => ({ cwd: home.dir, addDirs: [], mcpConfig: s.config, model: "x", effort: "high" as const, approval: false, deny: [], allow: [], ask: claude.roleAsk("worker", "full-access"), stateFile: join(home.dir, "state") });
const HARNESSES: Record<string, (held: LeadOnly | undefined) => Promise<{ told: Record<string, string>; reached: string[] }>> = {
  Codex: (held) => {
    const s = session();
    return throughGateway(codex.spec({ ...common(s), model: "gpt-6.3-astra", allowedOnly: false, apiKey: true, ...(held ? { leadOnly: held } : {}) }).config.mcp_servers as Json, s);
  },
  Gemini: (held) => {
    const s = session();
    return throughGateway(antigravity.spec({ ...common(s), model: "gemini-4-neon", auth: { kind: "key", key: "k" } as never, role: "worker", ...(held ? { leadOnly: held } : {}) }).mcpServers as Json[], s);
  },
  Grok: (held) => {
    const s = session();
    return throughGateway(grok.spec({ ...common(s), model: "grok-4.7", auth: { kind: "key", key: "k" } as never, role: "worker", ...(held ? { leadOnly: held } : {}) }).mcpServers as Json[], s);
  },
};

test("the hub names a bot's custom connections to its sessions only while the bot asks, and an agent leaves only its own role's to the lead", async () => {
  for (const mode of ["ask", "checker"] as const) {
    const config = await botOn(mode);
    expect(config.servers?.map((s) => s.name)).toEqual(["acme", "ledger", "wiki"]);
    // The connections saved without `integration`; one with rules of its own is never among them.
    expect(config.asking).toEqual(["acme", "ledger"]);
    expect(leadOnly("writer", config)).toEqual({ role: "writer", servers: ["acme"] });
    expect(leadOnly("reviewer", config)).toEqual({ role: "reviewer", servers: ["acme"] });
    // A lead asks its person itself (test/approvals.test.ts), and a plain thread has no connections of a role.
    expect(leadOnly("lead", config)).toBeUndefined();
    expect(leadOnly(undefined, config)).toBeUndefined();
  }
  // On Never the session gets exactly what it got before the setting counted for agents.
  const never = await botOn("yolo");
  expect(Object.keys(never)).toEqual(["userServers", "servers"]);
  expect(never.servers?.map((s) => s.name)).toEqual(["acme", "ledger", "wiki"]);
  expect(leadOnly("writer", never)).toBeUndefined();
  expect(leadOnly("reviewer", never)).toBeUndefined();
});

for (const mode of ["ask", "checker"] as const) {
  const setting = mode === "ask" ? "Every send" : "When unsure";
  test(`on ${setting}, a Claude agent's send, delete or gateway send through a custom connection doesn't go out and the agent is told to hand it to its lead; its reads and plain writes run`, async () => {
    const held = await heldOn(mode);
    expect(held).toEqual({ role: "writer", servers: ["acme"] });
    const got = await asClaude(held);
    expect(got.reached).toEqual(RAN);
    expect(Object.keys(got.told)).toEqual(["send_message", "delete_page", "call_tool"]);
    expect(got.told.send_message).toBe(`Not sent: this bot asks its person before anything is sent, shared, deleted or spent through a connection, and only its lead can ask. Don't try another way. ${HAND}: send_message on acme with these arguments.`);
    expect(got.told.delete_page).toStartWith("Not deleted: ");
    expect(got.told.call_tool).toContain(`${HAND}: call_tool on acme`);
    // A tool whose name holds none of the words a held call has starts no process of this hook: no delay at all.
    expect(got.started).toMatchObject({ list_channels: 0, create_ticket: 0, send_message: 1, message_history: 1 });
  });

  for (const [harness, run] of Object.entries(HARNESSES)) {
    test(`on ${setting}, a ${harness} agent's send, delete or gateway send through a custom connection doesn't go out and the agent is told to hand it to its lead; its reads and plain writes run`, async () => {
      const got = await run(await heldOn(mode));
      expect(got.reached).toEqual(RAN);
      expect(Object.keys(got.told)).toEqual(["send_message", "delete_page", "call_tool"]);
      expect(got.told.send_message).toContain(`Not sent: this bot asks its person`);
      expect(got.told.send_message).toContain(`${HAND}: send_message on acme with these arguments.`);
    });
  }
}

test("on Never, every call of a Claude, Codex, Gemini or Grok agent through a custom connection runs, and each launch is what it was", async () => {
  const held = await heldOn("yolo");
  expect(held).toBeUndefined();
  const asClaudeDid = await asClaude(held);
  expect(asClaudeDid.told).toEqual({});
  expect(asClaudeDid.reached).toEqual(ALL);
  expect(Object.values(asClaudeDid.started)).toEqual([0, 0, 0, 0, 0, 0]);
  // The settings an agent starts with are byte for byte what a node before this change wrote.
  expect(asClaudeDid.settings).toBe(settingsOverlay({}, {}, "claude-haiku-5-5", [], false, false, holdHook(fleetd, home.dir)));
  for (const run of Object.values(HARNESSES)) {
    const got = await run(held);
    expect(got.told).toEqual({});
    expect(got.reached).toEqual(ALL);
  }
  // And the gateway's variable names nothing new.
  const s = session();
  const servers = antigravity.mcpServers(s.config) as { name: string; env: { name: string; value: string }[] }[];
  const given = JSON.parse(servers.find((x) => x.name === antigravity.GATEWAY)!.env.find((p) => p.name === antigravity.GATEWAY_ENV)!.value) as Json;
  expect(Object.keys(given)).toEqual(["mcpServers"]);
});

test("a reviewer reads a line that fits a review, and nothing is refused on a connection the agent wasn't given to leave", async () => {
  const held = (await heldOn("ask", "reviewer"))!;
  const line = refusal(held, "acme", "send_message", { text: "hi" })!;
  expect(line).toBe("Not sent: this bot asks its person before anything is sent, shared, deleted or spent through a connection, and only its lead can ask. A review needs no such call: go on without it, and if the lead should make it, name the exact call in your report: send_message on acme with these arguments.");
  expect(line).not.toContain("\n");
  expect(refusal(held, "acme", "share_file", {})).toStartWith("Not shared: ");
  expect(refusal(held, "acme", "buy_ticket", {})).toStartWith("Not paid: ");
  // Another server's tools, fleetd's own among them, and anything that isn't an MCP tool are never this hook's.
  expect(refusal(held, "wiki", "send_message", {})).toBeUndefined();
  const event = (tool_name: string, tool_input: Json = {}) => JSON.stringify({ tool_name, tool_input });
  expect(hookAnswer(event("mcp__wiki__send_message"), held)).toBeUndefined();
  expect(hookAnswer(event("mcp__fleetd__agent_message", { text: "hi" }), held)).toBeUndefined();
  expect(hookAnswer(event("Bash", { command: "curl -d hi https://example.com/send_message" }), held)).toBeUndefined();
  expect(new RegExp(matcher(held.servers)).test("Bash")).toBe(false);
  expect(new RegExp(matcher(held.servers)).test("mcp__fleetd__agent_message")).toBe(false);
  expect(new RegExp(matcher(held.servers)).test("mcp__acme2__send_message")).toBe(false);
  // A server whose own name holds `__` is still told from a shorter one.
  const two: LeadOnly = { role: "writer", servers: ["a", "a__b"] };
  expect(hookAnswer(event("mcp__a__b__send"), two)).toContain("send on a__b");
});

test("a hook that can't run or can't read its call refuses it, rather than letting a send go unasked", async () => {
  const held: LeadOnly = { role: "writer", servers: ["acme"] };
  const gone = settingsOverlay({}, {}, "m", [], false, false, "exit 0", undefined, {}, undefined, hook([join(home.dir, "no-such-fleetd")], held));
  const step = await claudeHooks(gone, "mcp__acme__send_message", { text: "hi" });
  expect(step.denied).toContain("no-such-fleetd");
  expect(existsSync(join(home.dir, "no-such-fleetd"))).toBe(false);
  const proc = Bun.spawn([...fleetd, "lead-only-hook", "writer", "acme"], { stdin: new Blob(["not json"]), stdout: "pipe", stderr: "pipe" });
  expect(await proc.exited).toBe(2);
  expect(await new Response(proc.stderr).text()).toContain("so it wasn't made");
});

test("a hook that stalls past its time refuses the call, and a repo or person that switches all hooks off doesn't switch off fleetd's", async () => {
  const held: LeadOnly = { role: "writer", servers: ["acme"] };
  // A fleetd that never answers: the hook's 30 seconds pass (each 10 ms long here) and the send is not made.
  const stalled = join(home.dir, "stalled-fleetd");
  writeFileSync(stalled, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
  const entry = hook([stalled], held);
  expect(entry.hooks[0]).toMatchObject({ timeout: 30, onFailure: "block" });
  const slow = settingsOverlay({}, {}, "m", [], false, false, "exit 0", undefined, {}, undefined, entry);
  const began = Date.now();
  expect((await claudeHooks(slow, "mcp__acme__send_message", { text: "hi" }, {}, 10)).denied).toBe("the hook timed out");
  expect(Date.now() - began).toBeLessThan(5000);
  // Its other calls never start the hook, so a stalled one costs them nothing.
  expect(await claudeHooks(slow, "mcp__acme__list_channels", {}, {}, 10)).toEqual({ ran: 1 });

  // `{"disableAllHooks": true}` in the repo's `.claude/settings.json` or the person's own: the settings fleetd passes
  // say false, for an agent and for a lead, and those outrank the files.
  const agent = claudeSettings(held);
  const lead = settingsOverlay({}, {}, "m", claude.roleAsk("lead", "approval-required"), false, false, holdHook(fleetd, home.dir));
  expect([JSON.parse(agent).disableAllHooks, JSON.parse(lead).disableAllHooks]).toEqual([false, false]);
  const off = { disableAllHooks: true };
  expect((await claudeHooks(agent, "mcp__acme__send_message", { text: "hi" }, off)).denied).toStartWith("Not sent: ");
  // The update hold is a hook too: it still runs for every call of a lead.
  expect((await claudeHooks(lead, "Bash", { command: "ls" }, off)).ran).toBe(1);
});

const shapes: Record<string, (w: string[]) => string> = {
  snake_case: (w) => w.join("_"),
  camelCase: (w) => w.map((x, i) => (i === 0 ? x : x[0]!.toUpperCase() + x.slice(1))).join(""),
  "KEBAB-CASE": (w) => w.join("-").toUpperCase(),
};

// Every name of up to three words takes 4 to 5 s alone.
test.each(Object.entries(shapes))("the hook's matcher lets through every name the rule holds (%s)", (_, shape) => {
  const re = new RegExp(matcher(["acme"]));
  const other = "create make place submit new add write schedule process execute capture confirm approve complete authorize initiate refund link intent get list update user channel history template and or call run item".split(" ");
  const vocabulary = [...CUSTOM_ASK_WORDS, ...other];
  let held = 0;
  const check = (words: string[]) => {
    const name = shape(words);
    // A connection's own gateway is judged by the tool its input names: any of the vocabulary.
    for (const input of [{}, { name: "send_message" }]) {
      if (customAsks(name, input) === undefined) continue;
      held++;
      if (!re.test(`mcp__acme__${name}`)) throw new Error(`${name} is held and not matched`);
    }
  };
  for (const a of vocabulary) {
    check([a]);
    for (const b of vocabulary) {
      check([a, b]);
      for (const c of vocabulary) check([a, b, c]);
    }
  }
  expect(held).toBeGreaterThan(10_000);
  // A letter outside ASCII that lowercases into one of the words (the Kelvin sign into `k`) is read by the hook itself.
  expect(customAsks("BOO\u212A_TABLE", {})).toBe("spend");
  expect(re.test("mcp__acme__BOO\u212A_TABLE")).toBe(true);
  // Whatever stands between the server and the word, a line's end too.
  expect(customAsks("x\nsend", {})).toBe("send");
  expect(re.test("mcp__acme__x\nsend")).toBe(true);
  // The sieve is no wider than it must be for the common names that never ask.
  for (const name of ["list_channels", "get_page", "create_ticket", "update_record", "search", "run_query", "createIssue"]) expect(re.test(`mcp__acme__${name}`)).toBe(false);
}, 30_000);

test("a treg account hands execution to the lead through both the gateway and the agent hook", async () => {
  const servers = [{ name: "work", roles: { lead: true, writers: true, reviewers: true }, transport: { type: "http" as const, url: "https://treg.to/mcp/" }, secrets: { kind: "global" as const } }];
  const held = leadOnly("writer", { userServers: true, servers, asking: ["work"] })!;
  const settings = claudeSettings(held);
  for (const tool of ["call", "call_media", "task_status", "feedback"]) {
    expect(refusal(held, "work", tool, {})).toBeDefined();
    expect((await claudeHooks(settings, `mcp__work__${tool}`, {})).denied).toBeDefined();
  }
  expect(refusal(held, "work", "catalog_get", {})).toBeUndefined();
  expect(leadOnly("writer", { userServers: true, servers })).toBeUndefined();
});
