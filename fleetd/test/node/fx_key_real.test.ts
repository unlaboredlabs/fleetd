// The workspace's OpenAI key against the real fx (skipped where none is installed), driven by the session host as a
// node drives it, with a stand-in for OpenAI's Responses API: fx still makes its model calls on the key, and no shell
// command it runs finds it, in its user profile, its `clean` one (no startup files) or a shell the model names.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as fx from "../../src/node/runner/fx.ts";
import { marker } from "../../src/node/runner/host.ts";
import type { RunnerEvent } from "../../src/node/runner/host/events.ts";
import { ACP_ENV, startSession } from "../../src/node/runner/host/session.ts";

const real = process.env.FLEETD_FX_BIN ? undefined : [fx.fxBinary()].find((b) => existsSync(b));
const runs = real !== undefined && fx.versionOk((await fx.version(real)) ?? "");
const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fx-key-real-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const KEY = "ws-fx-key-never-in-a-shell";
/** Prints `leaked` when the key's variable is set and how many variables hold the key; its own text says neither. */
const PROBE = `[ -n "$${fx.AUTH_ENV}" ] && echo leak''ed; echo "holding=$(printenv | grep -c ${KEY})"`;
/** The shell calls the stand-in model makes, one a request, in turn. */
const CALLS = [
  { action: "run", command: PROBE },
  { action: "run", profile: "clean", command: PROBE },
  { action: "run", tty: true, shell: { kind: "executable", path: "/bin/bash" }, command: PROBE },
];

test.skipIf(!runs)("the real fx answers on the workspace's key through the host's relay, and none of its shell commands sees the key", async () => {
  const auths: (string | null)[] = [];
  const outputs: string[] = [];
  const event = (o: { type: string }) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (!new URL(req.url).pathname.endsWith("/responses")) return new Response("{}", { status: 404 });
      auths.push(req.headers.get("authorization"));
      const input = ((await req.json()) as { input?: { type?: string; output?: unknown }[] }).input ?? [];
      const done = input.filter((i) => i?.type === "function_call_output");
      const next = CALLS[done.length];
      if (!next) outputs.push(...done.map((d) => String(d.output)));
      const item = next
        ? { type: "function_call", id: `fc${done.length}`, call_id: `call_${done.length}`, name: "shell", arguments: JSON.stringify(next), status: "completed" }
        : { type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] };
      const response = { id: `resp_${auths.length}`, object: "response", status: "completed", model: "gpt-5", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
      const body =
        event({ type: "response.created", response: { ...response, status: "in_progress", output: [] } } as never) +
        event({ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } } as never) +
        event({ type: "response.output_item.done", output_index: 0, item } as never) +
        event({ type: "response.completed", response } as never);
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });
  const home = join(root, "fx");
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(home, fx.SETTINGS_FILE), JSON.stringify(fx.settingsFor({ kind: "key", key: KEY, endpoint: `http://127.0.0.1:${upstream.port}/v1` }, "gpt-5", "s1")), { mode: 0o600 });
  const cwd = join(root, "work");
  mkdirSync(cwd);
  const spec = fx.spec({ cwd, addDirs: [], mcpConfig: JSON.stringify({ mcpServers: {} }), model: "gpt-5", effort: "low", approval: false, deny: [], allow: [], ask: [], stateFile: join(root, "fx-session"), apiKey: true });
  writeFileSync(join(root, "acp.json"), JSON.stringify(spec));
  const events: RunnerEvent[] = [];
  const saved = { ...process.env };
  Object.assign(process.env, { [ACP_ENV]: join(root, "acp.json"), ...fx.spawnEnv({ PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? root }, { kind: "key", key: KEY }, home) });
  let session: Awaited<ReturnType<typeof startSession>>;
  try {
    // Unique marker so parallel session tests' orphan sweeps never match and SIGKILL each other's subprocesses.
    session = await startSession(real!, fx.args("gpt-5"), "s1", marker("fx-real"), (e) => events.push(e));
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
  const ended = () => events.find((e): e is Extract<RunnerEvent, { RunEnded: unknown }> => typeof e === "object" && "RunEnded" in e)?.RunEnded;
  try {
    session.command({ Send: { run_id: "r1", text: "probe", mode: "plain" } });
    const deadline = Date.now() + 90_000;
    while (!ended() && Date.now() < deadline) await Bun.sleep(20);
    expect(ended()?.outcome).toEqual({ Completed: { text: "done" } });
    // Every model call carried the key, which fx itself never held.
    expect(auths.length).toBe(CALLS.length + 1);
    expect(auths.every((a) => a === `Bearer ${KEY}`)).toBe(true);
    expect(outputs).toHaveLength(CALLS.length);
    for (const out of outputs) {
      expect(out).toContain("holding=0");
      expect(out).not.toContain("leaked");
    }
  } finally {
    session.command({ Shutdown: { grace: { secs: 0, nanos: 0 } } });
    const deadline = Date.now() + 10_000;
    while (!events.some((e) => typeof e === "object" && "Exited" in e) && Date.now() < deadline) await Bun.sleep(20);
    upstream.stop(true);
  }
}, 120_000);
