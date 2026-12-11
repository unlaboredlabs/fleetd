// A speed against the real fx (skipped where none is installed), driven by the session host as a node drives it on the
// workspace's key, with a stand-in for OpenAI's Responses API: Standard sends no service tier, Fast `priority`,
// Ultrafast `ultrafast`, on every model call.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as fx from "../../src/node/runner/fx.ts";
import { marker } from "../../src/node/runner/host.ts";
import type { RunnerEvent } from "../../src/node/runner/host/events.ts";
import { ACP_ENV, startSession } from "../../src/node/runner/host/session.ts";

const real = process.env.FLEETD_FX_BIN ? undefined : [fx.fxBinary()].find((b) => existsSync(b));
const runs = real !== undefined && fx.versionOk((await fx.version(real)) ?? "");
const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fx-speed-real-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const KEY = "ws-fx-speed-key";
const event = (o: { type: string }) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;

/** The `service_tier` of each model call one turn of the real fx makes at `speed` on gpt-6.2-sol. */
async function tiers(speed: fx.Speed | undefined): Promise<unknown[]> {
  const seen: unknown[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (!new URL(req.url).pathname.endsWith("/responses")) return new Response("{}", { status: 404 });
      const body = (await req.json()) as { service_tier?: unknown };
      seen.push(body.service_tier ?? null);
      const item = { type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] };
      const response = { id: "resp_1", object: "response", status: "completed", model: "gpt-6.2-sol", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
      const text =
        event({ type: "response.created", response: { ...response, status: "in_progress", output: [] } } as never) +
        event({ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } } as never) +
        event({ type: "response.output_item.done", output_index: 0, item } as never) +
        event({ type: "response.completed", response } as never);
      return new Response(text, { headers: { "content-type": "text/event-stream" } });
    },
  });
  const dir = join(root, speed ?? "standard");
  const home = join(dir, "fx");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const auth = { kind: "key", key: KEY, endpoint: `http://127.0.0.1:${upstream.port}/v1` } as const;
  writeFileSync(join(home, fx.SETTINGS_FILE), JSON.stringify(fx.settingsFor(auth, "gpt-6.2-sol", "s1", speed)), { mode: 0o600 });
  const cwd = join(dir, "work");
  mkdirSync(cwd);
  const spec = fx.spec({ cwd, addDirs: [], mcpConfig: JSON.stringify({ mcpServers: {} }), model: "gpt-6.2-sol", effort: "low", approval: false, deny: [], allow: [], ask: [], stateFile: join(dir, "fx-session"), apiKey: true });
  writeFileSync(join(dir, "acp.json"), JSON.stringify(spec));
  const events: RunnerEvent[] = [];
  const saved = { ...process.env };
  Object.assign(process.env, { [ACP_ENV]: join(dir, "acp.json"), ...fx.spawnEnv({ PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? root }, auth, home) });
  let session: Awaited<ReturnType<typeof startSession>>;
  try {
    session = await startSession(real!, fx.args("gpt-6.2-sol", speed, auth), "s1", marker(`fx-speed-${speed ?? "standard"}`), (e) => events.push(e));
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
  const ended = () => events.find((e): e is Extract<RunnerEvent, { RunEnded: unknown }> => typeof e === "object" && "RunEnded" in e)?.RunEnded;
  try {
    session.command({ Send: { run_id: "r1", text: "hi", mode: "plain" } });
    const deadline = Date.now() + 60_000;
    while (!ended() && Date.now() < deadline) await Bun.sleep(20);
    expect(ended()?.outcome).toEqual({ Completed: { text: "done" } });
    return seen;
  } finally {
    session.command({ Shutdown: { grace: { secs: 0, nanos: 0 } } });
    const deadline = Date.now() + 10_000;
    while (!events.some((e) => typeof e === "object" && "Exited" in e) && Date.now() < deadline) await Bun.sleep(20);
    upstream.stop(true);
  }
}

test.skipIf(!runs)("the real fx sends the pick's service tier on the workspace's key: none, priority, ultrafast", async () => {
  const at = { standard: await tiers(undefined), fast: await tiers("fast"), ultrafast: await tiers("ultrafast") };
  expect(at.standard.length).toBeGreaterThan(0);
  expect(new Set(at.standard)).toEqual(new Set([null]));
  expect(new Set(at.fast)).toEqual(new Set(["priority"]));
  expect(new Set(at.ultrafast)).toEqual(new Set(["ultrafast"]));
}, 180_000);
