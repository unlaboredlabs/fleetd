// Run with CODEX_TEST_BIN=/absolute/path/to/the/pinned/codex. No sign-in, API key,
// user configuration, or external provider. Exercise the binary's real stdio and MCP clients.
import { test, expect } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { CodexDriver } from "../../src/node/runner/host/codex.ts";
import { roleAllowed, roleAsk } from "../../src/node/runner/claude_spec.ts";
import { toolList } from "../../src/cli/agent_mcp/tools.ts";
import { promptVerdict } from "../../src/hub/project_lead/prompt_rules.ts";
import type { AcpOut } from "../../src/node/runner/host/acp.ts";
import { actionsOf, applyThreadEvent, newView } from "../../src/hub/executor/thread_view.ts";
import { actionLabel } from "../../../app/desktop/src/shared/steps.ts";
import { systemNow } from "../../src/node/runner/host/mapper.ts";

const bin = process.env.CODEX_TEST_BIN;
const step = { site: "developer.example", button: "Register", does: "Registers the approved Demo Widgets App Group to share widget snapshots between Demo and its extension." };
const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const mockMcp = `
for await (const line of console) {
  const {id, method} = JSON.parse(line);
  if (id == null) continue;
  const result = method === 'initialize' ? {protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'fleetd',version:'1'}}
    : method === 'tools/list' ? {tools:[${JSON.stringify(toolList("lead").tools.find((tool) => tool.name === "confirm_step"))}]}
    : method === 'tools/call' ? {content:[{type:'text',text:'Recorded'}]} : undefined;
  console.log(JSON.stringify({jsonrpc:'2.0',id,...(result ? {result} : {error:{code:-32601,message:'unsupported'}})}));
}`;

type Wire = Record<string, any>;
function providerReply(n: number) {
  if (n === 5) return Response.json({ error: { code: "rate_limit_exceeded", message: "rate limited" } }, { status: 429 });
  const events: Wire[] = [];
  const add = (type: string, value: Wire) => events.push({ type: `response.${type}`, ...value });
  const id = `r${n}`;
  add("created", { response: { id, status: "in_progress" } });
  const item = (item: Wire) => {
    add("output_item.added", { item: item.content ? { ...item, content: [] } : item });
    for (const delta of item.content?.[0].text ?? "") add("output_text.delta", { delta });
    add("output_item.done", { item });
  };
  if (n === 1) {
    const reasoning = { type: "reasoning", id: "rs", summary: [] };
    add("output_item.added", { item: reasoning });
    add("reasoning_summary_part.added", { item_id: "rs", summary_index: 0, part: { type: "summary_text", text: "" } });
    for (const delta of ["synthetic-private", "-marker"]) {
      add("reasoning_summary_text.delta", { item_id: "rs", summary_index: 0, delta });
      add("reasoning_text.delta", { item_id: "rs", content_index: 0, delta });
    }
    add("output_item.done", { item: { ...reasoning, summary: [{ type: "summary_text", text: "synthetic-private-marker" }] } });
  }
  const content = n === 4 ? [{ type: "refusal", refusal: "Cannot answer" }] : [{ type: "output_text", text: n === 1 ? "Checking the report." : "Done" }];
  if (n === 6) item({ type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "touch must-not-exist" }), call_id: "call_stop" });
  else item({ type: "message", id: `m${n}`, role: "assistant", phase: n === 1 ? "commentary" : "final_answer", content });
  if (n === 1) item({ type: "function_call", namespace: "mcp__fleetd", name: "confirm_step", arguments: JSON.stringify(step), call_id: "call_1" });
  const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 75 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 10 }, total_tokens: 120 };
  add("completed", { response: { id, status: "completed", usage } });
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream", "x-codex-primary-used-percent": "43", "x-codex-primary-window-minutes": "300" } });
}

async function exercise(race: boolean) {
  const cwd = mkdtempSync(join(tmpdir(), "codex-host-"));
  const second = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let delay = false;
  const seen: Wire[] = [];
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    seen.push(await req.json() as Wire);
    const n = seen.length;
    if (race && n === 2) {
      second.resolve();
      await release.promise;
    }
    return providerReply(n);
  } });
  const config = {
    project_doc_max_bytes: 0,
    allow_login_shell: false,
    model_providers: { fleetd: { name: "Offline", base_url: `http://127.0.0.1:${provider.port}`, wire_api: "responses", request_max_retries: 0, stream_max_retries: 0 } },
    mcp_servers: { fleetd: { command: process.execPath, args: [join(cwd, "mock.ts")], default_tools_approval_mode: "prompt", startup_readiness: "connection", required: true } },
    features: { apps: false, goals: false },
  };
  let thread: string | undefined;
  const events: Wire[] = [];
  const frames: string[] = [];
  const run = async (prompt: string, steer: boolean, model = "gpt-6.3-astra") => {
    const driver = new CodexDriver({ cwd, config, history: "Earlier context", model, effort: "high", approval: true, ask: roleAsk("lead", "approval-required"), allow: roleAllowed("lead", "approval-required"), deny: [], systemPrompt: `${prompt}\n## Memory\nThe lead runs on Opus.`, apiKey: true }, thread, (id) => thread = id, "sess");
    const child = Bun.spawn([bin!, "app-server"], {
      cwd, env: { HOME: cwd, CODEX_HOME: cwd, PATH: process.env.PATH, HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1" },
      stdin: "pipe", stdout: "pipe", stderr: "ignore",
    });
    function take(out: AcpOut | undefined) {
      if (!out) return;
      for (const reply of out.replies) child.stdin.write(`${JSON.stringify(reply)}\n`);
      child.stdin.flush();
      events.push(...out.events);
      for (const e of out.events) if ("PermissionRequest" in e) {
        if (e.PermissionRequest.tool_name === "Bash") { take(driver.stop()); continue; }
        const { tool_name, input } = e.PermissionRequest;
        expect(input).toEqual(step);
        expect(promptVerdict(tool_name, input, undefined)).toMatchObject({ ask: { action: "confirm" } });
        delay = race;
        take(driver.send("second", race ? "devbox-older" : "follow up", "boundary"));
        take(driver.answer(e.PermissionRequest.request_id, { behavior: "allow" }, "human", systemNow()));
      }
    }
    try {
      take(driver.start());
      take(driver.send(prompt, "check this", "plain", steer ? [png] : []));
      const lines = createInterface({ input: Readable.fromWeb(child.stdout) });
      for await (const line of lines) {
        const frame = JSON.parse(line);
        if (frame.method === "warning") expect(frame.params.message).not.toContain("Code Mode is unavailable");
        frames.push(frame.method);
        take(driver.line(line, systemNow()));
        if (race && frames.at(-1) === "turn/completed") release.resolve();
        if (delay) {
          // Codex can consume this input while the host is busy processing a command. Delay only
          // the host's read, not the app-server, until the provider has received the steer.
          delay = false;
          await second.promise;
          take(driver.send("urgent", "devbox-hold-off", "now"));
        }
        if (!driver.hasOpenRun()) break;
      }
      expect(driver.hasOpenRun()).toBe(false);
    } finally {
      child.stdin.end();
      await child.exited;
    }
  };
  try {
    writeFileSync(join(cwd, "mock.ts"), mockMcp);
    await run("first instructions", true);
    const ends = () => events.flatMap((e) => e.RunEnded ? [e.RunEnded] : []);
    if (race) {
      const counts = seen.map((request) => {
        const users = JSON.stringify(request.input.filter((m: Wire) => m.role === "user"));
        return ["devbox-older", "devbox-hold-off"].map((marker) => users.split(marker).length - 1);
      });
      expect(counts).toEqual([[0, 0], [1, 0], [1, 1]]);
      expect(events.flatMap((e) => e.Seen?.run_ids ?? [])).toEqual(["first instructions", "second", "urgent"]);
      return;
    }
    expect(ends().map((r) => r.outcome)).toEqual([{ Superseded: { by: "second" } }, { Completed: { text: "Done" } }]);
    expect(seen).toHaveLength(2);
    expect(seen[0]?.reasoning.effort).toBe("high");
    const tools = seen[0]?.input.find((item: Wire) => item.type === "additional_tools").tools;
    expect(tools.length).toBeGreaterThan(0);
    expect(JSON.stringify(tools)).not.toMatch(/spawn_agent|web_search|spawn_agents_on_csv/);
    expect(JSON.stringify(seen[0]?.input)).toContain("input_image");
    expect(JSON.stringify(seen[1]?.input)).toContain("follow up");
    expect(JSON.stringify(seen[1]?.input)).toContain("Recorded");
    expect(events.filter((e) => e.AssistantText)).toHaveLength(1);
    expect(events.some((e) => e.Item?.kind.output === "Recorded")).toBe(true);
    expect(frames.filter((m) => m === "item/agentMessage/delta").length).toBeGreaterThan(2);
    expect(frames.some((m) => m?.startsWith("item/reasoning/"))).toBe(true);
    const view = newView();
    for (const event of events) if (event.Item) applyThreadEvent(view, { type: "item", ...event.Item });
    const labels = actionsOf(view, 100, false).map(([, action]) => actionLabel(action));
    expect(labels).toHaveLength(2); // one public update, one tool, not one row per streamed fragment
    expect(labels.some((s) => s?.raw === "mcp__fleetd__confirm_step")).toBe(true);
    expect(labels.some((s) => s?.prose && s.text === "Checking the report.")).toBe(true);
    expect(JSON.stringify(events)).not.toContain("synthetic-private");
    expect(events.some((e) => e.RateLimit?.utilization === 0.43)).toBe(true);
    expect(thread).toBeTruthy();
    await run("changed instructions", false, "gpt-6.2-sol");
    // Inspect the actual Responses request, not the thread settings echoed by app-server.
    for (const [i, name] of [[0, "GPT-6.3 Astra"], [2, "GPT-6.2 Sol"]] as const) {
      const request = seen[i]!;
      const latest = request.input.filter((m: Wire) => m.role === "developer" && m.type === "message").flatMap((m: Wire) => m.content).findLast((c: Wire) => c.text.includes("The lead runs on Opus."));
      const identity = latest.text.split("The lead runs on Opus.").at(-1);
      expect(identity).toContain(name);
      expect(identity).toContain(request.model);
      expect(identity).toContain("OpenAI Codex");
    }
    expect(JSON.stringify(seen[2]?.input)).toContain("follow up");
    expect(JSON.stringify(seen[2]?.input).match(/Earlier context/g)).toHaveLength(1);
    expect(JSON.stringify(seen[2]?.input)).toContain("changed instructions");
    expect(ends().map((r) => r.usage.inputTokens)).toEqual([100, 100, 100]);
    await run("refusal", false);
    expect(ends().at(-1)?.outcome.Failed.class).toBe("refused");
    await run("limited", false);
    expect(ends().at(-1)?.outcome.Failed.class).toBe("rate_limit");
    await run("stop during approval", false);
    expect(ends().at(-1)?.outcome).toBe("Interrupted");
    expect(existsSync(join(cwd, "must-not-exist"))).toBe(false);
  } finally {
    release.resolve();
    provider.stop(true);
    rmSync(cwd, { force: true, recursive: true });
  }
}

test.skipIf(!bin)("pinned Codex app-server: provider, steer through real MCP approval, cold resume, refusal and HTTP 429", () => exercise(false), 30_000);
test.skipIf(!bin)("Send Now never replays a steer the provider received before the host drained stdout", () => exercise(true), 30_000);
