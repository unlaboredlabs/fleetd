// The real app-server, driven by SessionService and the actual session host. Only the provider is a fixture;
// the client gets a temporary home, a synthetic workspace key and a loopback Responses endpoint.
import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as installation from "../../src/node/runner/codex_install.ts";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import { deliverSecret } from "../../src/node/secrets/index.ts";
import { attachedImages } from "../../src/node/runner/host/attached_images.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sealer, sessionConfig, until } from "./session-kit.ts";

const home = tempHome();
afterAll(home.done);
const repo = join(home.dir, "repo");
const node = join(home.dir, "node");
const model = "gpt-6.3-astra";
const binary = process.env.CODEX_TEST_BIN;
const real = binary && installation.versionOk((await installation.codexVersion(binary, join(home.dir, "probe"))) ?? "");
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const attached = (file: string) => `  - .fleetd/attachments/chat/${file} (F12, an image, 68 bytes); open it with Read.`;

test("only delivered attachment images, not traversal, links or failed deliveries, enter the turn", () => {
  const dir = join(home.dir, ".fleetd/attachments/chat");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "photo.png"), Buffer.from(png, "base64"));
  symlinkSync(join(dir, "photo.png"), join(dir, "link.png"));
  const lines = [attached("photo.png"), attached("link.png"), attached("../chat/photo.png"), attached("photo.png").replace("; open", ": not delivered; open")];
  expect(attachedImages(home.dir, lines.join("\n"))).toEqual([`data:image/png;base64,${png}`]);
});

function answer(n: number, item: Record<string, unknown>) {
  const id = `resp_${n}`;
  const usage = { input_tokens: 120, input_tokens_details: { cached_tokens: 80 }, output_tokens: 30, output_tokens_details: { reasoning_tokens: 15 }, total_tokens: 150 };
  const events = [
    { type: "response.created", response: { id } },
    { type: "response.output_item.added", item: { ...item, content: [] } },
    { type: "response.output_item.done", item },
    { type: "response.completed", response: { id, usage } },
  ];
  return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

const reply = (n: number) => answer(n, { type: "message", id: `msg_${n}`, role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: `answer-${n}` }] });

test.skipIf(!real)("a live Codex app-server picks up a late order variable with exec_command shell /bin/sh", async () => {
  const dir = join(home.dir, "shell");
  const cwd = join(dir, "repo");
  gitRepo(cwd);
  const config = sessionConfig(dir, { fleetd: [process.execPath, join(import.meta.dir, "../../src/main.ts")] });
  const boxKey = loadOrCreateBoxKey(config.home);
  const service = await SessionService.start({ ...config, boxKey });
  const { ok } = hubCalls(() => service);
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() {
      const count = ++requests;
      if (count % 2 === 0) return reply(count);
      return answer(count, { type: "function_call", id: `fc_${count}`, name: "exec_command", call_id: `call_${count}`, arguments: JSON.stringify({ shell: "/bin/sh", cmd: '[ -n "$DEVBOX_LATE_VAR" ]' }) });
    },
  });
  const ensure = spyOn(installation, "ensureCodex").mockResolvedValue(binary!);
  const found = spyOn(installation, "foundCodex").mockReturnValue(binary!);
  const sessionId = "devbox-shell";
  const probe = async (runId: string) => {
    await until(runId, () => service.store.runs(sessionId).find((run) => run.id === runId && run.endedAt));
    const item = service.store.newestItems(sessionId, 20)[0].find((item) => item.runId === runId && item.kind.type === "command");
    return item?.kind.type === "command" && item.kind.exitCode;
  };
  try {
    service.attach(() => {});
    await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: cwd });
    writeFileSync(join(config.home, "openai-key.json"), JSON.stringify({ value: "dummy-workspace-key", endpoint: `http://127.0.0.1:${server.port}/v1` }), { mode: 0o600 });
    await ok("launch", {
      sessionId, projectId: "p1", orderId: "W1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "check presence",
      runId: "first", role: "worker", profile: "gpt", model, effort: "high", modelAccount: { provider: "openai", account: { kind: "hub" } },
    });
    const before = await probe("first");
    const pid = service.store.session(sessionId)!.local.pid;
    const ctx = { machineId: "devbox", roots: [cwd], home: config.home, boxKey, orderDelivered: service.orderDelivered.bind(service) };
    const delivered = deliverSecret({ id: "late", sink: "order:devbox:W1", projectId: "p1", secretKey: "devbox.late_var", sealed: sealer(boxKey)("devbox-fixture-only") } as never, ctx);
    expect(delivered.error).toBeUndefined();
    await ok("send", { sessionId, runId: "next", text: "check presence again" });
    expect([before, await probe("next")]).toEqual([1, 0]);
    expect(service.store.session(sessionId)!.local.pid).toBe(pid);
  } finally {
    await service.stopAll();
    server.stop(true);
    ensure.mockRestore();
    found.mockRestore();
  }
}, 60_000);

test.skipIf(!real)("Astra lead and worker: real fleetd MCP Monitor wake, image, history migration, resume and key recovery", async () => {
  gitRepo(repo);
  mkdirSync(join(repo, ".fleetd/attachments/chat"), { recursive: true });
  writeFileSync(join(repo, ".fleetd/attachments/chat/photo.png"), Buffer.from(png, "base64"));
  writeFileSync(join(repo, "AGENTS.md"), "not the fleetd instructions");
  const requests: Record<string, any>[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/v1/responses" || req.headers.get("authorization") !== "Bearer dummy-workspace-key") return new Response(null, { status: 403 });
      const body = await req.json() as Record<string, any>;
      const n = requests.push(body);
      if (n === 1) return answer(n, { type: "function_call", id: "fc_1", namespace: "mcp__fleetd", name: "monitor", call_id: "call_1", arguments: JSON.stringify({ command: "echo devbox-done", description: "fixture" }) });
      if (n === 6) return Response.json({ error: { code: "invalid_api_key", message: "Incorrect API key dummy-workspace-key" } }, { status: 401 });
      if (n === 10) return Response.json({ error: { code: "content_policy_violation", message: "Please change the request." } }, { status: 400 });
      return reply(n);
    },
  });
  const ensure = spyOn(installation, "ensureCodex").mockResolvedValue(binary!);
  const found = spyOn(installation, "foundCodex").mockReturnValue(binary!);
  const service = await SessionService.start({
    home: node, claudeEnv: join(home.dir, "claude.env"), claudeBin: "/bin/true",
    baseEnv: { HOME: home.dir, PATH: process.env.PATH ?? "/usr/bin:/bin", OPENAI_API_KEY: "dummy-machine-key" },
    fleetd: [process.execPath, join(import.meta.dir, "../../src/main.ts")],
  });
  const { ok } = hubCalls(() => service);
  const sessionId = "devbox-worker";
  const dir = join(node, "sessions", sessionId);
  const state = join(dir, "codex-thread");
  const send = (runId: string, text: string) => ok("send", { sessionId, runId, text });
  const settled = (runId: string) => until(runId, () => service.store.runs(sessionId).find((r) => r.id === runId && r.endedAt));
  try {
    service.attach(() => {});
    await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
    writeFileSync(join(node, "openai-key.json"), JSON.stringify({ value: "dummy-workspace-key", endpoint: `http://127.0.0.1:${server.port}/v1` }), { mode: 0o600 });
    await ok("launch", {
      sessionId, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: `First brief\n\nAttached:\n${attached("photo.png")}`,
      runId: "r1", role: "worker", profile: "gpt", model, effort: "high", fast: true, systemPrompt: "fixture instructions",
      modelAccount: { provider: "openai", account: { kind: "hub" } },
    });
    expect(await settled("r1")).toMatchObject({ status: "completed", usage: { inputTokens: 240, outputTokens: 60, cacheReadInputTokens: 160 } });
    expect(requests[0]).toMatchObject({ model, reasoning: { effort: "high" }, service_tier: "priority" });
    expect(JSON.stringify(requests[0]!.input)).toContain("fixture instructions");
    expect(JSON.stringify(requests[0]!.input)).toContain("data:image/png;base64,");
    expect(JSON.stringify(requests[0])).not.toContain("not the fleetd instructions");
    expect(requests[0]!.tools.map((t: { name: string }) => t.name)).not.toContain("spawn_agent");
    expect(JSON.stringify(requests[1]!.input)).toContain("call_1");
    const wake = await until("the Monitor's run", () => service.store.runs(sessionId).find((r) => r.id.includes("-monitor-") && r.endedAt));
    expect(wake.status).toBe("completed");
    expect(JSON.stringify(requests[2]!.input)).toContain("devbox-done");
    expect(service.store.newestItems(sessionId, 20)[0].map((item) => item.kind)).toContainEqual(expect.objectContaining({ type: "tool", toolName: "mcp__fleetd__monitor", class: { type: "mcp", server: "fleetd", tool: "monitor" } }));
    expect(readFileSync(join(dir, "codex.json"), "utf8")).not.toContain("dummy-workspace-key");
    await ok("stop", { sessionId, idle: true });
    // Leave the fleetd history, but no Codex thread, exactly as an upgraded node finds a settled conversation.
    rmSync(state);
    await send("r2", "resume after upgrade");
    expect((await settled("r2")).status).toBe("completed");
    const migrated = JSON.stringify(requests[3]!.input);
    expect(migrated).toContain("First brief");
    expect(migrated).toContain("answer-3");
    expect(migrated.match(/resume after upgrade/g)).toHaveLength(1);
    const thread = readFileSync(state, "utf8");
    await ok("stop", { sessionId, idle: true });
    await send("r3", "resume native");
    expect((await settled("r3")).status).toBe("completed");
    expect(readFileSync(state, "utf8")).toBe(thread);
    expect(requests[4]!.prompt_cache_key).toBe(requests[3]!.prompt_cache_key);
    expect(JSON.stringify(requests[4]!.input).match(/First brief/g)).toHaveLength(1);
    expect(JSON.stringify(requests[4]!.input)).toContain("answer-4");
    await send("r4", "refuse");
    const rejected = await settled("r4");
    expect(rejected.failure?.class).toBe("auth");
    expect(JSON.stringify(rejected)).not.toContain("dummy-workspace-key");
    await send("r5", "key restored");
    expect((await settled("r5")).status).toBe("completed");
    expect(requests).toHaveLength(7);
    // The lead is started ahead of its first send, as in chat. Its tools and conversation are distinct.
    const lead = "devbox-lead";
    await ok("launch", {
      sessionId: lead, projectId: "p1", runtimeMode: "approval-required", workspace: { type: "root" }, prompt: "lead brief", ahead: true,
      runId: "launch", role: "lead", profile: "gpt", model, effort: "high", modelAccount: { provider: "openai", account: { kind: "hub" } },
    });
    for (const runId of ["chat-1", "chat-2"]) {
      await ok("send", { sessionId: lead, runId, text: runId });
      const run = await until(runId, () => service.store.runs(lead).find((r) => r.id === runId && r.endedAt));
      expect(run.status).toBe("completed");
      expect(service.store.session(lead)?.summary.leadModel).toBe(model);
      await ok("stop", { sessionId: lead, idle: true });
    }
    expect(requests).toHaveLength(9);
    expect(requests[7]!.prompt_cache_key).not.toBe(requests[4]!.prompt_cache_key);
    expect(requests[8]!.prompt_cache_key).toBe(requests[7]!.prompt_cache_key);
    expect(JSON.stringify(requests[8]!.input).match(/lead brief/g)).toHaveLength(1);
    expect(JSON.stringify(requests[8]!.input)).toContain("answer-8");
    expect(service.store.newestMessages(lead, 10)[0].filter((m) => m.role === "assistant").map((m) => m.text)).toEqual(["answer-8", "answer-9"]);
    await send("r6", "flagged-input");
    expect((await settled("r6")).failure).toMatchObject({ class: "content_safety", keptTurn: true });
    await send("r7", "resume the assignment");
    expect((await settled("r7")).status).toBe("completed");
    expect(JSON.stringify(requests[10]!.input).match(/flagged-input/g)).toHaveLength(1);
  } finally {
    await service.stopAll();
    server.stop(true);
    ensure.mockRestore();
    found.mockRestore();
  }
}, 75_000);
