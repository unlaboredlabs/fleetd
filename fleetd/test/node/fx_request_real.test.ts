// What the real fx sends OpenAI (skipped where none is installed), on a ChatGPT sign-in and on the workspace's key,
// driven by the session host as a node drives it, against a stand-in for ChatGPT's Codex endpoint (fx's own FX_TEST_*
// addresses) and for OpenAI's Responses API. Over two turns, a restart that resumes the conversation, and a third:
// every model call runs at the profile's effort with a reasoning summary, carries one cache key for the whole session
// (the body's prompt_cache_key on the key, fx's own session-id header on the sign-in, where fx takes no request fields),
// and starts with the call before it byte for byte (instructions, tools, input, reasoning kept), so OpenAI's prompt
// cache holds. On the devbox this runs against the pinned fx in ~/.local/bin.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sendRunId } from "../../src/hub/executor/sessions.ts";
import { tasksKit, until } from "../tasks-kit.ts";
import * as fx from "../../src/node/runner/fx.ts";
import { marker } from "../../src/node/runner/host.ts";
import type { RunnerEvent } from "../../src/node/runner/host/events.ts";
import { ACP_ENV, startSession } from "../../src/node/runner/host/session.ts";

const real = process.env.FLEETD_FX_BIN ? undefined : [fx.fxBinary()].find((b) => existsSync(b));
const runs = real !== undefined && fx.versionOk((await fx.version(real)) ?? "");
const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fx-request-real-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const MODEL = "openai/gpt-6.3-astra";
const EFFORT = "xhigh";
const SESSION = "s_fx_request_real";

type Body = { model?: string; tool_choice?: unknown; instructions?: unknown; tools?: unknown; input?: Record<string, unknown>[]; reasoning?: { effort?: string; summary?: string }; prompt_cache_key?: string; include?: string[] };
type Call = { body: Body; sessionHeader: string | null };

/** ChatGPT's model list as fx reads it (`/backend-api/codex/models`): the model with its levels, and the small one fx
 * names sessions with, which it must find there too. */
const LEVELS = ["low", "medium", "high", "xhigh", "max"];
const CHATGPT_MODELS = {
  models: [
    { slug: "gpt-6.3-astra", visibility: "list", supported_in_api: true, default_reasoning_level: "low", supported_reasoning_levels: LEVELS.map((effort) => ({ effort, description: effort })) },
    { slug: "gpt-5.6-luna", visibility: "list", supported_in_api: true },
  ],
};

/** A stand-in model: a turn's first call asks for one shell command, the call with its output answers; each reply
 * reasons first (an encrypted reasoning item fx must send back unchanged). fx's session-title calls just answer. */
function standIn(flag?: "http" | "stream", flagAt = 1) {
  const calls: Call[] = [];
  let n = 0;
  const event = (o: Record<string, unknown>) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/codex/models")) return Response.json(CHATGPT_MODELS);
      if (!path.endsWith("/responses")) return new Response("{}", { status: 404 });
      const body = (await req.json()) as Body;
      const titling = body.tool_choice === "none" || body.model !== "gpt-6.3-astra";
      if (!titling) calls.push({ body, sessionHeader: req.headers.get("session-id") });
      const i = ++n;
      if (!titling && flag && calls.length === flagAt) {
        const error = { code: "invalid_request_error", message: "This content was flagged for possible cybersecurity risk." };
        if (flag === "http") return Response.json({ error }, { status: 400 });
        const response = { id: `resp_${i}`, object: "response", model: body.model, status: "failed", error, output: [] };
        return new Response(event({ type: "response.failed", response }), { headers: { "content-type": "text/event-stream" } });
      }
      const last = body.input?.at(-1);
      const reasoning = { type: "reasoning", id: `rs_${i}`, summary: [{ type: "summary_text", text: `thought ${i}` }], encrypted_content: `enc-${i}` };
      const answer = titling || last?.type === "function_call_output"
        ? { type: "message", id: `msg_${i}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: titling ? "Title" : "done", annotations: [] }] }
        : { type: "function_call", id: `fc_${i}`, call_id: `call_${i}`, name: "shell", arguments: JSON.stringify({ action: "run", command: `echo step ${i}` }), status: "completed" };
      const output = titling ? [answer] : [reasoning, answer];
      const response = { id: `resp_${i}`, object: "response", status: "completed", model: body.model, output, usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } };
      let sse = event({ type: "response.created", response: { ...response, status: "in_progress", output: [] } });
      output.forEach((item, index) => {
        sse += event({ type: "response.output_item.added", output_index: index, item: { ...item, status: "in_progress" } });
        sse += event({ type: "response.output_item.done", output_index: index, item });
      });
      sse += event({ type: "response.completed", response });
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { calls, at: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

function driver(auth: fx.Auth, home: string, extraEnv: Record<string, string>) {
  const dir = mkdtempSync(join(root, `${auth.kind}-session-`));
  const cwd = join(dir, "work");
  mkdirSync(cwd);
  const spec = fx.spec({ cwd, addDirs: [], mcpConfig: JSON.stringify({ mcpServers: {} }), systemPrompt: "You are a fleetd agent on the devbox.", model: MODEL, effort: EFFORT, approval: false, deny: [], allow: [], ask: [], stateFile: join(dir, "fx-session"), apiKey: auth.kind === "key" });
  writeFileSync(join(dir, "acp.json"), JSON.stringify(spec));
  const start = async () => {
    // As the node does at each start: the key session's settings are written afresh.
    if (auth.kind === "key") writeFileSync(join(home, fx.SETTINGS_FILE), JSON.stringify(fx.settingsFor(auth, MODEL, SESSION)), { mode: 0o600 });
    const events: RunnerEvent[] = [];
    const saved = { ...process.env };
    Object.assign(process.env, { [ACP_ENV]: join(dir, "acp.json"), ...fx.spawnEnv({ PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? root }, auth, home), ...extraEnv });
    let session: Awaited<ReturnType<typeof startSession>>;
    try {
      session = await startSession(real!, fx.args(MODEL), SESSION, marker(`fx-request-${auth.kind}`), (e) => events.push(e));
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
    return { session, events };
  };
  const turn = async (s: Awaited<ReturnType<typeof start>>, runId: string, text = `turn ${runId}`) => {
    s.session.command({ Send: { run_id: runId, text, mode: "plain" } });
    const ended = () => s.events.find((e): e is Extract<RunnerEvent, { RunEnded: unknown }> => typeof e === "object" && "RunEnded" in e && e.RunEnded.run_id === runId)?.RunEnded;
    const deadline = Date.now() + 60_000;
    while (!ended() && Date.now() < deadline) await Bun.sleep(20);
    return ended()!;
  };
  const stop = async (s: Awaited<ReturnType<typeof start>>) => {
    s.session.command({ Shutdown: { grace: { secs: 0, nanos: 0 } } });
    const deadline = Date.now() + 10_000;
    while (!s.events.some((e) => typeof e === "object" && "Exited" in e) && Date.now() < deadline) await Bun.sleep(20);
  };
  return { start, turn, stop };
}

/** Two turns, a restart that resumes the conversation, and a third, as the session host runs fx on `auth`. */
async function converse(auth: fx.Auth, home: string, extraEnv: Record<string, string>): Promise<void> {
  const { start, turn, stop } = driver(auth, home, extraEnv);
  const first = await start();
  try {
    expect((await turn(first, "r1")).outcome).toEqual({ Completed: { text: "done" } });
    expect((await turn(first, "r2")).outcome).toEqual({ Completed: { text: "done" } });
  } finally {
    await stop(first);
  }
  const again = await start();
  try {
    expect((await turn(again, "r3")).outcome).toEqual({ Completed: { text: "done" } });
  } finally {
    await stop(again);
  }
}

/** Each call starts with the one before it: the same instructions and tools, and its input extended, never rewritten. */
function expectCacheablePrefix(calls: Call[]): void {
  for (let i = 1; i < calls.length; i++) {
    const [before, after] = [calls[i - 1]!.body, calls[i]!.body];
    expect({ call: i, instructions: after.instructions }).toEqual({ call: i, instructions: before.instructions });
    expect({ call: i, tools: JSON.stringify(after.tools) }).toEqual({ call: i, tools: JSON.stringify(before.tools) });
    expect({ call: i, input: JSON.stringify(after.input?.slice(0, before.input?.length ?? 0)) }).toEqual({ call: i, input: JSON.stringify(before.input) });
  }
  // Earlier reasoning goes back as it came, so the next call's prefix holds it.
  const lastInput = calls.at(-1)!.body.input ?? [];
  expect(lastInput.filter((item) => item.type === "reasoning").map((item) => item.encrypted_content)).toHaveLength(5);
}

test.skipIf(!runs)("on the workspace's key, every call runs at the profile's effort with a summary, one prompt_cache_key for the session through a resume, and a cacheable prefix", async () => {
  const model = standIn();
  try {
    const home = join(root, "key-fx");
    mkdirSync(home, { mode: 0o700 });
    await converse({ kind: "key", key: "ws-key-devbox-test", endpoint: `${model.at}/v1` }, home, {});
    // Two calls a turn (the command, then the answer), three turns.
    expect(model.calls).toHaveLength(6);
    for (const { body } of model.calls) {
      expect(body.reasoning).toEqual({ effort: EFFORT, summary: "auto" });
      expect(body.include).toContain("reasoning.encrypted_content");
    }
    const keys = new Set(model.calls.map((c) => c.body.prompt_cache_key));
    expect([...keys]).toEqual([fx.cacheKey(SESSION)]);
    expectCacheablePrefix(model.calls);
  } finally {
    model.stop();
  }
}, 180_000);

test.skipIf(!runs)("on a ChatGPT sign-in, every call runs at the profile's effort with a summary, one session-id for the session through a resume, and a cacheable prefix", async () => {
  const model = standIn();
  try {
    const home = join(root, "signin-fx");
    mkdirSync(home, { mode: 0o700 });
    const token = `x.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86_400, "https://api.openai.com/auth": { chatgpt_plan_type: "plus", chatgpt_account_id: "acct-1" } })).toString("base64url")}.y`;
    writeFileSync(join(home, fx.SIGNIN_FILE), JSON.stringify({ version: 1, access_token: token, refresh_token: "r", id_token: token, account_id: "acct-1", expires_at_ms: Date.now() + 86_400_000 }), { mode: 0o600 });
    await converse({ kind: "signin" }, home, {
      FX_TEST_OPENAI_CODEX_RESPONSES_URL: `${model.at}/codex/responses`,
      FX_TEST_OPENAI_CODEX_MODELS_URL: `${model.at}/codex/models`,
      FX_TEST_CHATGPT_ORIGIN: model.at,
      FX_TEST_CHATGPT_ISSUER_URL: model.at,
      FX_TEST_CHATGPT_TOKEN_URL: `${model.at}/oauth/token`,
    });
    expect(model.calls).toHaveLength(6);
    for (const { body } of model.calls) {
      expect(body.reasoning).toEqual({ effort: EFFORT, summary: "auto" });
      expect(body.include).toContain("reasoning.encrypted_content");
    }
    const ids = new Set(model.calls.map((c) => c.sessionHeader));
    expect(ids.size).toBe(1);
    expect([...ids][0]).toBeTruthy();
    expectCacheablePrefix(model.calls);
  } finally {
    model.stop();
  }
}, 180_000);

for (const shape of ["http", "stream"] as const) for (const followUp of [false, true]) {
  test.skipIf(!runs)(`a first-call OpenAI safety flag (${shape}) retries the ${followUp ? "follow-up" : "brief"} in the next model request`, async () => {
    const k = tasksKit();
    void k.t.run();
    // A successful initial turn makes two calls: one command, then its answer.
    const model = standIn(shape, followUp ? 3 : 1);
    const auth = { kind: "key" as const, key: "ws-key-devbox-test", endpoint: `${model.at}/v1` };
    const session = () => driver(auth, mkdtempSync(join(root, "flagged-")), {});
    let fx = session();
    let live = await fx.start();
    try {
      const brief = "Check that the label devbox-unique-brief appears.";
      const task = await k.spawn("Review the changes", "read", { prompt: brief });
      let input = k.ports.launches[0]!.request.prompt;
      let runId = "r1";
      const follow = "Now check the devbox-followup-unique label instead.";
      if (followUp) {
        expect((await fx.turn(live, runId, input)).outcome).toEqual({ Completed: { text: "done" } });
        k.ports.runs.set("s1", runId);
        k.thread("thread.completed", "s1", { runId, endCause: "completed" });
        await until(() => k.t.get(task.taskId)?.state === "done");
        await k.t.message(k.lead, task.taskId, follow);
        const sent = k.ports.sends[0]!;
        runId = sendRunId(sent.thread, sent.id);
        input = sent.message;
      }
      const first = await fx.turn(live, runId, input);
      expect(first.outcome).toMatchObject({ Failed: { class: "content_safety" } });
      if (typeof first.outcome !== "object" || !("Failed" in first.outcome)) throw new Error("not flagged");
      const sends = k.ports.sends.length;
      const retry = model.calls.length;
      k.ports.runs.set("s1", runId);
      k.thread("thread.failed", "s1", { runId, endCause: "failed", error: first.outcome.Failed, toolCalls: first.tool_calls });
      await until(() => k.ports.launches.length === 2 || k.ports.sends.length > sends);
      const fresh = k.ports.launches[1];
      if (fresh) {
        await fx.stop(live);
        fx = session();
        live = await fx.start();
      }
      await fx.turn(live, "r2", fresh?.request.prompt ?? k.ports.sends[sends]!.message);
      expect(JSON.stringify(model.calls[retry]!.body.input?.at(-1))).toContain(followUp ? follow : brief);
    } finally {
      await fx.stop(live);
      model.stop();
      k.hub.shutdown.abort();
    }
  }, 60_000);
}
