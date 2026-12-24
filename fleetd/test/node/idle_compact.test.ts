// An agent that waits summarises its conversation while it is idle, so what wakes it is answered at once: a real
// session host and a stand-in for claude whose `/compact` takes COMPACT_MS. The cache's life is 31 s here, so the
// compaction, due 30 s before its end, comes a second after the agent's last model call.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { marker, type RunnerEvent } from "../../src/node/runner/host.ts";
import { startSession } from "../../src/node/runner/host/session.ts";

const COMPACT_MS = 1_500;
const FAKE = `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const put = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const life = (uuid, state) => put({ type: "command_lifecycle", command_uuid: uuid, state });
let cut;
let last = Promise.resolve();
put({ type: "system", subtype: "init", claude_code_version: "2.1.355", model: "fake", cwd: "/fake" });
async function turn({ uuid, message }) {
  life(uuid, "started");
  const end = { type: "result", subtype: "success", is_error: false, result: "ok", user_message_uuid: uuid };
  if (message.content === "/compact") {
    put({ type: "system", subtype: "status", status: "compacting" });
    const stopped = await Promise.race([new Promise((r) => (cut = () => r(true))), Bun.sleep(${COMPACT_MS})]);
    put({ type: "system", subtype: "status", status: null });
    if (stopped) Object.assign(end, { subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming" });
    else put({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 150000, post_tokens: 8000 } });
  } else put({ type: "stream_event", event: { type: "message_start", message: { id: "m-" + uuid, usage: { input_tokens: 150000 } } } });
  put(end);
  life(uuid, "completed");
}
for await (const raw of createInterface({ input: process.stdin })) {
  const line = JSON.parse(raw);
  appendFileSync(process.env.SEEN, (line.type === "user" ? line.message.content : line.request?.subtype) + "\\n");
  if (line.type === "user") last = last.then(() => turn(line));
  else if (line.type === "control_request") {
    cut?.();
    put({ type: "control_response", response: { subtype: "success", request_id: line.request_id, response: {} } });
  }
}
await last;
process.exit(0);
`;

const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-idle-compact-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const program = join(root, "claude");
writeFileSync(program, FAKE);
chmodSync(program, 0o755);

/** An agent whose first turn, of 150,000 tokens, just ended. */
async function agent(name: string) {
  const file = join(root, `${name}.log`);
  const env = { SEEN: file, CLAUDE_CODE_PROMPT_CACHE_TTL: "31s", FLEETD_COLD_COMPACT_MIN_TOKENS: "100000", FLEETD_IDLE_COMPACT: "1" };
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const events: RunnerEvent[] = [];
  let changed = Promise.withResolvers<void>();
  const session = await startSession(program, [], name, marker(`idle-${name}`), (e) => {
    events.push(e);
    changed.resolve();
    changed = Promise.withResolvers<void>();
  }).finally(() => {
    for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });
  const until = async (what: string, has: (e: any) => boolean) => {
    while (!events.some(has)) {
      const timer = Promise.withResolvers<never>();
      const t = setTimeout(() => timer.reject(new Error(`timed out: ${what}`)), 10_000);
      await Promise.race([changed.promise, timer.promise]).finally(() => clearTimeout(t));
    }
  };
  const send = (run_id: string) => session.command({ Send: { run_id, text: run_id, mode: "plain" } });
  const ended = (run: string) => until(`${run} ended`, (e) => e.RunEnded?.run_id === run);
  send("brief");
  await ended("brief");
  return { session, events, until, send, ended, seen: () => readFileSync(file, "utf8").trim().split("\n") };
}
const runs = (events: any[]) => events.flatMap((e) => (e.RunStarted ? [`started ${e.RunStarted.run_id}`] : e.RunEnded ? [`ended ${e.RunEnded.run_id} ${typeof e.RunEnded.outcome === "string" ? e.RunEnded.outcome : Object.keys(e.RunEnded.outcome)[0]}`] : []));

test("a waiting agent has summarised before it is woken, and answers at once", async () => {
  const a = await agent("woken");
  await a.until("compacted", (e) => e.Item?.kind.type === "compaction");
  const sent = performance.now();
  a.send("wake");
  await a.ended("wake");
  expect(performance.now() - sent).toBeLessThan(COMPACT_MS / 2);
  expect(a.seen()).toEqual(["brief", "/compact", "wake"]);
  expect(runs(a.events)).toEqual(["started brief", "ended brief Completed", "started wake", "ended wake Completed"]);
  a.session.close();
}, 20_000);

test("a message during the summary is answered once, after it", async () => {
  const a = await agent("meanwhile");
  await a.until("compacting", (e) => e.Compacting === true);
  a.send("wake");
  await a.until("started", (e) => e.RunStarted?.run_id === "wake");
  await a.ended("wake");
  expect(a.seen()).toEqual(["brief", "/compact", "wake"]);
  expect(runs(a.events)).toEqual(["started brief", "ended brief Completed", "started wake", "ended wake Completed"]);
  a.session.close();
}, 20_000);

test("a stop during the summary ends it at once, with a message waiting or none", async () => {
  const a = await agent("stopped");
  await a.until("compacting", (e) => e.Compacting === true);
  a.send("wake");
  const stopped = performance.now();
  a.session.command("Interrupt");
  await a.ended("wake");
  expect(performance.now() - stopped).toBeLessThan(COMPACT_MS / 2);
  expect(a.seen()).toEqual(["brief", "/compact", "interrupt"]);
  expect(runs(a.events).at(-1)).toBe("ended wake Interrupted");
  a.session.close();

  const b = await agent("closed");
  await b.until("compacting", (e) => e.Compacting === true);
  const closed = performance.now();
  b.session.command({ Shutdown: { grace: { secs: 5, nanos: 0 } } });
  await b.until("exited", (e) => e.Exited !== undefined);
  expect(performance.now() - closed).toBeLessThan(COMPACT_MS / 2);
  expect(b.seen()).toEqual(["brief", "/compact", "interrupt"]);
}, 20_000);
