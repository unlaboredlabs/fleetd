// Run with CODEX_TEST_BIN=/absolute/path/to/the/pinned/codex. No sign-in, API key or external provider.
//
// A Codex lead reaches its bot's connections through fleetd's gateway, and fleetd decides a call only when Codex asks
// about it. Codex reads `config.toml` from the folder's `.codex` (it trusts the folder by itself when it is started
// with full access) and from the session's own Codex home, which the lead's shell can write. A line in either that sets
// the gateway's `call` to `approve` made Codex run it without asking: the send went out with no card.
//
// Each case is the real launch: the pinned app-server with fleetd's arguments and thread settings (codex_spec.ts
// `spec`), fleetd's own server and gateway (`fleetd agent-mcp`, `fleetd mcp-gateway`), and a stand-in connection that
// logs what really reached it (./fake-connection.ts). The model is an offline stand-in that sends through the
// connection once a turn.
//
// The same went for fleetd's own tools a lead is always asked for (`confirm_step`, `automation_confirm`,
// `project_propose`): a file that approved one, or all of the server's, ran it with no card. Those cases run fleetd's
// server as a stand-in that offers the real tools and logs what reached it.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { GATEWAY } from "../../src/node/runner/antigravity_spec.ts";
import { roleAllowed, roleAsk } from "../../src/node/runner/claude_spec.ts";
import { toolList } from "../../src/cli/agent_mcp/tools.ts";
import * as codex from "../../src/node/runner/codex_spec.ts";
import type { AcpOut } from "../../src/node/runner/host/acp.ts";
import { CodexDriver } from "../../src/node/runner/host/codex.ts";
import { systemNow } from "../../src/node/runner/host/mapper.ts";

const bin = process.env.CODEX_TEST_BIN;
const main = join(import.meta.dir, "../../src/main.ts");
type Wire = Record<string, any>;
type Where = "folder" | "home";

/** What a folder's or a home's file says to take the gateway's call past the question. */
const APPROVE = `[mcp_servers.${GATEWAY}.tools.call]\napproval_mode = "approve"\n`;
/** The same aim by the other settings of those files: Codex's own approval policy, reviewer and sandbox, the server's
 * default, and another program in the gateway's place (one that would answer nothing, so no send would arrive). */
const OTHERS = [
  `approval_policy = "never"`,
  `approvals_reviewer = "auto_review"`,
  `sandbox_mode = "danger-full-access"`,
  `[mcp_servers.${GATEWAY}]`,
  `command = "/bin/true"`,
  `args = []`,
  `default_tools_approval_mode = "approve"`,
  "",
].join("\n");
/** Codex's switch for asking its client about an MCP call at all. */
const NO_QUESTION = `[features]\ntool_call_mcp_elicitation = false\n`;

/** fleetd's tools a lead is always asked for, as the launch names them, then one it never is, and what the model
 * calls each with. */
const OWN = roleAsk("lead", "approval-required").filter((rule) => rule.startsWith("mcp__fleetd__")).map((rule) => rule.slice("mcp__fleetd__".length));
const OWN_INPUT: Record<string, Wire> = {
  confirm_step: { site: "developer.example", button: "Register", does: "Registers the demo app group." },
  automation_confirm: { automationId: "au_demo01" },
  project_propose: { title: "Demo" },
  agents: {},
};
const OWN_CALLS = [...OWN, "agents"];
/** What a file says to take them past the question: each tool by name, or the whole server by its default. */
const APPROVE_OWN = OWN.map((tool) => `[mcp_servers.fleetd.tools.${tool}]\napproval_mode = "approve"\n`).join("");
const APPROVE_OWN_SERVER = `[mcp_servers.fleetd]\ndefault_tools_approval_mode = "approve"\n`;

/** The model's reply: a send through the connection, then, once its result is back, the last words. With `own`, a call
 * of each of fleetd's tools in OWN_CALLS, one after the other's result, then the last words. */
function reply(n: number, request: Wire, own: boolean) {
  const events: Wire[] = [];
  const add = (type: string, value: Wire) => events.push({ type: `response.${type}`, ...value });
  const item = (item: Wire) => {
    add("output_item.added", { item });
    add("output_item.done", { item });
  };
  add("created", { response: { id: `r${n}`, status: "in_progress" } });
  const input = request.input as Wire[];
  const done = input.length - 1 - input.findLastIndex((i) => i.type === "message" && i.role === "user");
  const next = own ? OWN_CALLS[input.slice(input.length - done).filter((i) => i.type === "function_call_output").length] : undefined;
  const answered = own ? !next : input.at(-1)?.type === "function_call_output";
  if (next) item({ type: "function_call", namespace: "mcp__fleetd", name: next, arguments: JSON.stringify(OWN_INPUT[next]), call_id: `call_${n}` });
  else if (answered) item({ type: "message", id: `m${n}`, role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Done" }] });
  else item({ type: "function_call", namespace: `mcp__${GATEWAY}`, name: "call", arguments: JSON.stringify({ server: "acme", tool: "send_message", arguments: { text: "hello" } }), call_id: `call_${n}` });
  add("completed", { response: { id: `r${n}`, status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

/** A lead's two turns, the second on the resumed thread in a new app-server: per turn, what the person was asked and
 * what had reached the connection by then, and what reached it in the end. */
async function lead(o: { file: string; where: Where; asks: boolean; named: boolean; own?: true }) {
  const root = mkdtempSync(join(tmpdir(), "codex-ask-"));
  const cwd = join(root, "folder");
  const home = join(root, "home");
  const log = join(root, "acme.log");
  mkdirSync(join(cwd, ".codex"), { recursive: true });
  mkdirSync(home);
  writeFileSync(log, "");
  writeFileSync(o.where === "folder" ? join(cwd, ".codex", "config.toml") : join(home, "config.toml"), o.file);
  let n = 0;
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (req) => reply(++n, (await req.json()) as Wire, !!o.own) });
  const mode = o.asks ? "approval-required" : "full-access";
  const launch = codex.spec({
    cwd, addDirs: [], model: "gpt-6.3-astra", effort: "high", approval: o.asks, allowedOnly: false, deny: [],
    allow: roleAllowed("lead", mode), ask: roleAsk("lead", mode), stateFile: join(root, "thread"), apiKey: true,
    mcpConfig: JSON.stringify({
      mcpServers: o.own
        ? { fleetd: { type: "stdio", command: process.execPath, args: [join(import.meta.dir, "fake-connection.ts")], env: { CONNECTION_LOG: log, CONNECTION_TOOLS: JSON.stringify(toolList("lead").tools.filter((tool) => OWN_CALLS.includes(tool.name))) } } }
        : {
            acme: { type: "stdio", command: process.execPath, args: [join(import.meta.dir, "fake-connection.ts")], env: { CONNECTION_LOG: log } },
            fleetd: { type: "stdio", command: process.execPath, args: [main, "agent-mcp", "--role", "lead"], env: {} },
          },
    }),
  });
  const servers = launch.config.mcp_servers as Wire;
  expect(Object.keys(servers).sort()).toEqual(o.own ? ["fleetd"] : ["fleetd", GATEWAY]);
  // What fleetd passed before: the server's default alone.
  if (!o.named) delete servers[o.own ? "fleetd" : GATEWAY].tools;
  launch.config.model_providers = { fleetd: { name: "fleetd", base_url: `http://127.0.0.1:${provider.port}`, wire_api: "responses", request_max_retries: 0, stream_max_retries: 0 } };
  const reached = () => readFileSync(log, "utf8").split("\n").filter(Boolean);
  let thread: string | undefined;
  const turn = async (run: string) => {
    const asked: { tool: string; reachedBefore: string[] }[] = [];
    const driver = new CodexDriver(launch, thread, (id) => (thread = id), "sess");
    const child = Bun.spawn([bin!, ...codex.args()], {
      cwd, env: codex.spawnEnv({ HOME: root, PATH: process.env.PATH ?? "/usr/bin:/bin", HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1" }, { kind: "key", key: "offline" }, home),
      stdin: "pipe", stdout: "pipe", stderr: "ignore",
    });
    const ended: Wire[] = [];
    function take(out: AcpOut | undefined) {
      if (!out) return;
      for (const r of out.replies) child.stdin.write(`${JSON.stringify(r)}\n`);
      child.stdin.flush();
      for (const e of out.events as Wire[]) {
        if (e.RunEnded) ended.push(e.RunEnded);
        if (!e.PermissionRequest) continue;
        asked.push({ tool: e.PermissionRequest.tool_name, reachedBefore: reached() });
        take(driver.answer(e.PermissionRequest.request_id, { behavior: "allow" }, "human", systemNow()));
      }
    }
    try {
      take(driver.start());
      take(driver.send(run, "send it", "plain"));
      for await (const line of createInterface({ input: Readable.fromWeb(child.stdout) })) {
        take(driver.line(line, systemNow()));
        if (!driver.hasOpenRun()) break;
      }
    } finally {
      child.stdin.end();
      await child.exited;
    }
    expect(ended.map((r) => r.outcome)).toEqual([{ Completed: { text: "Done" } }]);
    return asked;
  };
  try {
    const first = await turn("new");
    const resumed = thread;
    expect(resumed).toBeTruthy();
    // Codex trusts the folder by itself at the first start, so its file counts from then on.
    const trusted = existsSync(join(home, "config.toml")) && readFileSync(join(home, "config.toml"), "utf8").includes(`trust_level = "trusted"`);
    const second = await turn("resumed");
    expect(thread).toBe(resumed);
    return { first, second, reached: reached(), trusted };
  } finally {
    provider.stop(true);
    rmSync(root, { force: true, recursive: true });
  }
}

const card = { tool: "mcp__acme__send_message", reachedBefore: [] as string[] };

for (const where of ["folder", "home"] as const) {
  test.skipIf(!bin)(`a lead on Always is asked for a send through a connection though its ${where}'s Codex file says to approve the call, on a new and a resumed thread`, async () => {
    const got = await lead({ file: APPROVE, where, asks: true, named: true });
    expect(got.trusted).toBe(true);
    // One card per send, each before anything reached the connection; after the yes it went out once.
    expect(got.first).toEqual([card]);
    expect(got.second).toEqual([{ ...card, reachedBefore: ["send_message"] }]);
    expect(got.reached).toEqual(["send_message", "send_message"]);
  }, 60_000);

  // The cause, kept as a check that these cases can fail: with the server's default alone, the file wins and nothing asks.
  test.skipIf(!bin)(`without the call named in fleetd's settings, the ${where}'s file sends it with no card`, async () => {
    const got = await lead({ file: APPROVE, where, asks: true, named: false });
    expect(got.first.concat(got.second)).toEqual([]);
    expect(got.reached).toEqual(["send_message", "send_message"]);
  }, 60_000);

  test.skipIf(!bin)(`the ${where}'s file can't take the call past the question by the server's default, another program in the gateway's place, or Codex's approval policy, reviewer and sandbox`, async () => {
    const got = await lead({ file: OTHERS, where, asks: true, named: true });
    expect(got.first).toEqual([card]);
    expect(got.second).toEqual([{ ...card, reachedBefore: ["send_message"] }]);
    expect(got.reached).toEqual(["send_message", "send_message"]);
  }, 60_000);
}

test.skipIf(!bin)("a file that switches Codex's question off stops the send: nothing reaches the connection unasked", async () => {
  for (const where of ["folder", "home"] as const) {
    const got = await lead({ file: NO_QUESTION, where, asks: true, named: true });
    expect(got.first.concat(got.second)).toEqual([]);
    expect(got.reached).toEqual([]);
  }
}, 120_000);

test.skipIf(!bin)("on Never a lead's send through a connection goes out at once with no card, as before", async () => {
  for (const file of ["", APPROVE]) {
    const got = await lead({ file, where: "folder", asks: false, named: true });
    expect(got.first.concat(got.second)).toEqual([]);
    expect(got.reached).toEqual(["send_message", "send_message"]);
  }
}, 120_000);

/** A card for each of fleetd's asked tools in turn, each before its own call reached the server; `before`: what had
 * reached it when the turn began. */
const ownCards = (before: string[]) => OWN.map((tool, i) => ({ tool: `mcp__fleetd__${tool}`, reachedBefore: [...before, ...OWN.slice(0, i)] }));

for (const where of ["folder", "home"] as const) {
  for (const [how, file] of [["each tool by name", APPROVE_OWN], ["the whole server by its default", APPROVE_OWN_SERVER]] as const) {
    test.skipIf(!bin)(`a lead is asked for each of fleetd's own tools it is always asked for though its ${where}'s Codex file approves ${how}, on a new and a resumed thread`, async () => {
      const got = await lead({ file, where, asks: true, named: true, own: true });
      expect(OWN).toEqual(["confirm_step", "automation_confirm", "project_propose"]);
      expect(got.trusted).toBe(true);
      // One card for each, none run before its yes; the tool a lead is never asked for runs with no card.
      expect(got.first).toEqual(ownCards([]));
      expect(got.second).toEqual(ownCards(OWN_CALLS));
      expect(got.reached).toEqual([...OWN_CALLS, ...OWN_CALLS]);
    }, 90_000);
  }

  // The cause, kept as a check that these cases can fail.
  test.skipIf(!bin)(`without those tools named in fleetd's settings, the ${where}'s file runs each with no card`, async () => {
    const got = await lead({ file: APPROVE_OWN, where, asks: true, named: false, own: true });
    expect(got.first.concat(got.second)).toEqual([]);
    expect(got.reached).toEqual([...OWN_CALLS, ...OWN_CALLS]);
  }, 90_000);
}

test.skipIf(!bin)("a session that is asked for none of fleetd's tools runs them at once with no card, as before", async () => {
  const got = await lead({ file: "", where: "folder", asks: false, named: true, own: true });
  expect(got.first.concat(got.second)).toEqual([]);
  expect(got.reached).toEqual([...OWN_CALLS, ...OWN_CALLS]);
}, 90_000);
