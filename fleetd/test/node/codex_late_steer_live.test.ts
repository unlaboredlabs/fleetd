// Run with CODEX_TEST_BIN=/absolute/path/to/the/pinned/codex. No sign-in, API key, user configuration or external
// provider. A person's message that reaches a busy Codex lead after its last tool call, while the provider is still
// writing the final answer: it must reach the model once, in that turn, and only the turn's last reply may post.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import type { AcpOut } from "../../src/node/runner/host/acp.ts";
import { CodexDriver } from "../../src/node/runner/host/codex.ts";
import { systemNow } from "../../src/node/runner/host/mapper.ts";

const bin = process.env.CODEX_TEST_BIN;
const mockMcp = `
for await (const line of console) {
  const {id, method} = JSON.parse(line);
  if (id == null) continue;
  const result = method === 'initialize' ? {protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'fleetd',version:'1'}}
    : method === 'tools/list' ? {tools:[]} : undefined;
  console.log(JSON.stringify({jsonrpc:'2.0',id,...(result ? {result} : {error:{code:-32601,message:'unsupported'}})}));
}`;

type Wire = Record<string, any>;
const sse = (events: Wire[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 120 };

function answer(n: number, text: string): Wire[] {
  const item = { type: "message", id: `m${n}`, role: "assistant", phase: "final_answer", content: [{ type: "output_text", text }] };
  return [
    { type: "response.created", response: { id: `r${n}`, status: "in_progress" } },
    { type: "response.output_item.added", item: { ...item, content: [] } },
    { type: "response.output_text.delta", delta: text },
    { type: "response.output_item.done", item },
    { type: "response.completed", response: { id: `r${n}`, status: "completed", usage } },
  ];
}

test.skipIf(!bin)("a message steered in while Codex writes its final answer replaces that answer, reaches the model once, and one reply posts", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "codex-late-"));
  writeFileSync(join(cwd, "mock.ts"), mockMcp);
  const requests: Wire[] = [];
  const at: Record<string, number> = {};
  const t0 = performance.now();
  const mark = (k: string) => (at[k] ??= Math.round(performance.now() - t0));
  const first = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    requests.push(await req.json() as Wire);
    const n = requests.length;
    mark(`request${n}`);
    if (n === 1) {
      // Hold the final answer's stream open: the model is past its last tool call.
      const stream = new ReadableStream({ async start(c) {
        const events = answer(1, "Answer to the first message.");
        c.enqueue(new TextEncoder().encode(sse(events.slice(0, 3))));
        first.resolve();
        await release.promise;
        mark("provider released");
        c.enqueue(new TextEncoder().encode(sse(events.slice(3))));
        c.close();
      } });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }
    return new Response(sse(answer(n, `Answer ${n}.`)), { headers: { "content-type": "text/event-stream" } });
  } });
  const config = {
    project_doc_max_bytes: 0,
    allow_login_shell: false,
    model_providers: { fleetd: { name: "Offline", base_url: `http://127.0.0.1:${provider.port}`, wire_api: "responses", request_max_retries: 0, stream_max_retries: 0 } },
    mcp_servers: { fleetd: { command: process.execPath, args: [join(cwd, "mock.ts")], startup_readiness: "connection", required: true } },
    features: { apps: false, goals: false },
  };
  const driver = new CodexDriver({ cwd, config, model: "gpt-6.3-astra", effort: "high", approval: false, ask: [], allow: [], deny: [], apiKey: true }, undefined, () => {}, "sess");
  const child = Bun.spawn([bin!, "app-server"], {
    cwd, env: { HOME: cwd, CODEX_HOME: cwd, PATH: process.env.PATH, HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1" },
    stdin: "pipe", stdout: "pipe", stderr: "ignore",
  });
  const events: Wire[] = [];
  const frames: Wire[] = [];
  const take = (out: AcpOut | undefined) => {
    if (!out) return;
    for (const reply of out.replies) child.stdin.write(`${JSON.stringify(reply)}\n`);
    child.stdin.flush();
    events.push(...out.events);
    for (const e of out.events as Wire[]) {
      if (e.Seen) mark(`seen ${e.Seen.run_ids.join()}`);
      if (e.AssistantText) mark(`text ${e.AssistantText.message_id.split(":")[0]}`);
      if (e.RunEnded) mark(`ended ${e.RunEnded.run_id}`);
    }
  };
  let steered = false;
  try {
    take(driver.start());
    take(driver.send("run-a", "first message", "plain"));
    void first.promise.then(() => {
      steered = true;
      mark("second sent");
      take(driver.send("run-b", "second message", "boundary"));
      setTimeout(() => release.resolve(), 300);
    });
    const lines = createInterface({ input: Readable.fromWeb(child.stdout) });
    for await (const line of lines) {
      const msg = JSON.parse(line) as Wire;
      frames.push(msg.method ? { method: msg.method, turn: msg.params?.turn?.id ?? msg.params?.turnId, item: msg.params?.item?.type, client: msg.params?.item?.clientId } : { id: msg.id, error: msg.error?.message, turnId: msg.result?.turnId });
      take(driver.line(line, systemNow()));
      if (steered && !driver.hasOpenRun()) break;
    }
  } finally {
    child.stdin.end();
    await child.exited;
    provider.stop(true);
    rmSync(cwd, { recursive: true, force: true });
  }
  const users = requests.map((r) => JSON.stringify((r.input as Wire[]).filter((m) => m.role === "user")));
  const assistant = JSON.stringify((requests.at(-1)!.input as Wire[]).filter((m) => m.role === "assistant"));
  // Input to visible reply, and the part of it the provider held: the rest is fleetd and Codex.
  console.log(JSON.stringify({ ms: at, toModel: at.request2! - at["second sent"]!, toReply: at["text run-b"]! - at["second sent"]!, providerHeld: at["provider released"]! - at.request1! }));
  // Codex dropped the answer still streaming and asked again with both messages: the second reaches the model once,
  // in the same turn, and the first answer never posts half-written.
  expect(requests).toHaveLength(2);
  expect(users.map((u) => u.match(/second message/g)?.length ?? 0)).toEqual([0, 1]);
  expect(users[1]!.match(/first message/g)?.length).toBe(1);
  expect(assistant).not.toContain("Answer to the first message.");
  const ended = events.flatMap((e) => (e.RunEnded ? [e.RunEnded] : []));
  expect(ended.map((e) => [e.run_id, typeof e.outcome === "string" ? e.outcome : Object.keys(e.outcome)[0]])).toEqual([["run-a", "Superseded"], ["run-b", "Completed"]]);
  // One reply, the turn's last, under the run that took the second message: the hub posts it once.
  expect(events.flatMap((e) => (e.AssistantText ? [e.AssistantText.message_id.split(":")[0]] : []))).toEqual(["run-b"]);
}, 30_000);
