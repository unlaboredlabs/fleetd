// How fast a busy workspace answers the apps: every tool the app reads, timed in the hub's own process over a seeded
// database (test/hub_seed.ts) with the SQL each one runs counted, then a real `fleetd hub start` on it over /app: the
// snapshot's size and time, each read's round trip, how soon a sent chat message's event reaches the app, and the
// longest the event loop was held (by /healthz answered alongside). Everything is in a throwaway home under $TMPDIR on
// a port of its own; the hub is stopped by the PID this started.
//
//   bun bench/hub-load.ts [--runs 20] [--only <tool,…>] [--home <seeded home>] [--keep] [--json <file>] [--no-ws] [--sql]
//                         [--size '{"bots":30,…}'] [--seed-only] [--bin <fleetd>]
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TOOLS } from "../src/hub/api/tool_roles.ts";
import type { Caller } from "../src/hub/api/registry.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { build } from "../src/hub/serve/index.ts";
import { sha256 } from "../src/hub/auth/index.ts";
import { countSql, installSqlCounter } from "../test/sql_counter.ts";
import { BUSY, MACHINE, seed } from "../test/hub_seed.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
};
const runs = Number(arg("runs") ?? 20);
const only = arg("only")?.split(",");
const keep = process.argv.includes("--keep");
const givenHome = arg("home");

/** The app's reads, each with the input it sends; `$bot`, `$order`, `$task`, `$thread` are the busiest bot's. */
export const APP_READS: [string, Record<string, unknown>][] = [
  ["fleetd_status", {}],
  ["hub_info", {}],
  ["status_get", {}],
  ["agents_list", {}],
  ["work_list", { projectRef: "$bot" }],
  ["orders_board", {}],
  ["order_get", { workstreamId: "$order" }],
  ["requests_list", {}],
  ["task_get", { taskId: "$task" }],
  ["agent_work", { machineId: MACHINE, threadId: "$thread" }],
  ["project_get", { projectRef: "$bot" }],
  ["chat_history", { projectRef: "$bot", limit: 50 }],
  ["chat_sections_get", {}],
  ["chat_pins_get", {}],
  ["chat_message_pins", { projectRef: "$bot" }],
  ["agent_messages", { projectRef: "$bot" }],
  ["changes_list", { projectRef: "$bot" }],
  ["pr_list", { projectRef: "$bot" }],
  ["metrics_get", { since: "$week", tz: "UTC" }],
  ["people_list", {}],
  ["profiles_list", {}],
  ["setup_list", {}],
  ["machine_roles", {}],
  ["checklist_get", { projectRef: "$bot" }],
  ["decisions_list", { projectRef: "$bot" }],
  ["artifacts_list", { projectRef: "$bot" }],
  ["automation_list", { projectRef: "$bot" }],
  ["audit_list", {}],
  ["skills_list", { projectRef: "$bot" }],
  ["memory_get", { projectRef: "$bot" }],
  ["prompt_get", { projectRef: "$bot" }],
  ["session_prompt_get", { machineId: MACHINE, threadId: "$thread" }],
  ["vault_status", {}],
  ["vault_list", {}],
  ["browser_sessions", { projectRef: "$bot" }],
  ["screens_count", {}],
  ["doctor_list", {}],
  ["claude_accounts_get", {}],
  ["github_app_get", {}],
  ["mcp_servers_get", {}],
  ["time_breakdown", { scope: { kind: "order", workstreamId: "$order" }, since: "$week" }],
  ["time_insights", { scope: { kind: "order", workstreamId: "$order" }, since: "$week" }],
];

export type Fill = { bot: { machineId: string; projectId: string }; order: string; task: string; thread: string };

export function fill(input: unknown, f: Fill): unknown {
  if (input === "$bot") return f.bot;
  if (input === "$order") return f.order;
  if (input === "$task") return f.task;
  if (input === "$thread") return f.thread;
  if (input === "$week") return new Date(Date.now() - 7 * 86_400_000).toISOString();
  if (Array.isArray(input)) return input.map((v) => fill(v, f));
  if (input && typeof input === "object") return Object.fromEntries(Object.entries(input).map(([k, v]) => [k, fill(v, f)]));
  return input;
}

const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))] ?? NaN;
const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return { p50: +pct(s, 0.5).toFixed(2), p95: +pct(s, 0.95).toFixed(2), max: +(s.at(-1) ?? NaN).toFixed(2) };
};

async function main() {
  const root = givenHome ?? mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-hubload-"));
  const home = join(root, "hub");
  let t0 = performance.now();
  if (!existsSync(join(home, "hub.sqlite"))) {
    const size = { ...BUSY, ...(arg("size") ? JSON.parse(arg("size") as string) : {}) };
    const s = seed(home, size);
    s.hub.shutdown.abort();
    s.hub.db.close();
    console.error(`seeded ${home} in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  }
  if (process.argv.includes("--seed-only")) return;
  // The busiest bot's newest order, task and thread.
  const peek = new Database(join(home, "hub.sqlite"), { readonly: true });
  const w = peek.query<{ n: number; project_id: string }, []>("SELECT n, project_id FROM workstreams ORDER BY n DESC LIMIT 1").get()!;
  const t = peek.query<{ n: number; thread_id: string }, [string]>("SELECT n, thread_id FROM tasks WHERE workstream_id = ? ORDER BY n DESC LIMIT 1").get(`W${w.n}`)!;
  const personId = peek.query<{ person_id: string }, []>("SELECT person_id FROM people LIMIT 1").get()!.person_id;
  peek.close();
  const f: Fill = { bot: { machineId: MACHINE, projectId: w.project_id }, order: `W${w.n}`, task: `T${t.n}`, thread: t.thread_id };

  // In process: each read's time and statements.
  installSqlCounter();
  const { hub } = build(home, { host: "127.0.0.1", port: 0 });
  const tools = new Registry();
  registerAll(tools);
  const owner: Caller = {
    keyId: "key_bench",
    name: "bench desktop",
    prefix: "fld_bench0",
    grants: [{ role: "admin", machines: "*" }],
    createdAt: new Date().toISOString(),
    kind: "human",
    person: { personId, name: "Owner" },
  } as Caller;
  const results: Record<string, unknown>[] = [];
  for (const [tool, raw] of APP_READS) {
    if (only && !only.includes(tool)) continue;
    if (!(tool in TOOLS)) {
      results.push({ tool, skipped: "no such tool" });
      continue;
    }
    const input = fill(raw, f);
    const c0 = performance.now();
    const first = await countSql(() => tools.call(hub, owner, tool, input));
    const firstMs = performance.now() - c0;
    if (!("output" in first.value)) {
      const e = first.value.error as any;
      results.push({ tool, error: e.kind === "tool" ? `${e.error.code}: ${e.error.message}` : `${e.kind} ${e.message ?? ""}`.slice(0, 200) });
      continue;
    }
    const bytes = JSON.stringify(first.value.output).length;
    const ms: number[] = [];
    for (let i = 0; i < runs; i++) {
      t0 = performance.now();
      await tools.call(hub, owner, tool, input);
      ms.push(performance.now() - t0);
    }
    const top = [...first.msBySql.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([sql, t]) => `${t.toFixed(1)} ms ${first.bySql.get(sql)}× ${sql.replace(/\s+/g, " ").slice(0, 160)}`);
    results.push({ tool, first: +firstMs.toFixed(2), ...stats(ms), queries: first.queries, kb: +(bytes / 1024).toFixed(1), top });
  }
  hub.shutdown.abort();
  hub.db.close();
  const table = results.map((r) =>
    "error" in r || "skipped" in r
      ? `${String(r.tool).padEnd(22)} ${r.error ?? r.skipped}`
      : `${String(r.tool).padEnd(22)} first ${String(r.first).padStart(8)} p50 ${String(r.p50).padStart(8)} p95 ${String(r.p95).padStart(8)} ms  ${String(r.queries).padStart(5)} q  ${String(r.kb).padStart(8)} KB` +
        (process.argv.includes("--sql") ? `\n    ${(r.top as string[]).join("\n    ")}` : ""),
  );
  console.log(table.join("\n"));
  const out: Record<string, unknown> = { reads: results };

  if (!process.argv.includes("--no-ws")) out.ws = await overWs(root, home, f, personId);
  const json = arg("json");
  if (json) writeFileSync(json, JSON.stringify(out, null, 2));
  if (!keep && !givenHome) rmSync(root, { recursive: true, force: true });
}

/** A real hub on the seeded home, read over /app as the desktop app does. */
async function overWs(root: string, home: string, f: Fill, personId: string) {
  const db = new Database(join(home, "hub.sqlite"));
  const bytes = crypto.getRandomValues(new Uint8Array(52));
  const B32 = "abcdefghijklmnopqrstuvwxyz234567";
  const key = `fld_${[...bytes].map((b) => B32[b % 32]).join("")}`;
  db.query("INSERT OR REPLACE INTO agent_keys (key_id, hash, prefix, name, grants, created_ms, kind, person_id) VALUES (?, ?, ?, ?, ?, ?, 'human', ?)").run(
    "key_bench",
    sha256(key),
    key.slice(0, 10),
    "bench desktop",
    JSON.stringify([{ role: "admin", machines: "*" }]),
    Date.now(),
    personId,
  );
  db.close();
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const url = `http://127.0.0.1:${port}`;
  mkUser(root);
  const env = { HOME: join(root, "user"), FLEETD_HOME: root, PATH: process.env.PATH ?? "", LANG: "C.UTF-8", USER: process.env.USER ?? "bench" };
  const log = openSync(join(root, "hub.log"), "a");
  const bin = arg("bin");
  const cmd = bin ? [bin] : [process.execPath, join(import.meta.dir, "../src/main.ts")];
  const proc = Bun.spawn([...cmd, "hub", "start", "--home", home, "--listen", `127.0.0.1:${port}`], { env, stdout: log, stderr: log });
  try {
    const started = performance.now();
    while (!(await fetch(`${url}/healthz`).then((r) => r.ok, () => false))) {
      if (performance.now() - started > 60_000) throw new Error(`no /healthz; see ${root}/hub.log`);
      await Bun.sleep(20);
    }
    const startMs = performance.now() - started;
    // The event loop: /healthz every 5 ms for the whole run; its worst answer is the longest the loop was held.
    const health: number[] = [];
    let probing = true;
    const prober = (async () => {
      while (probing) {
        const h0 = performance.now();
        await fetch(`${url}/healthz`).catch(() => undefined);
        health.push(performance.now() - h0);
        await Bun.sleep(5);
      }
    })();

    const snapshots: number[] = [];
    let snapshotBytes = 0;
    let cursor = 0;
    for (let i = 0; i < Math.max(5, Math.floor(runs / 2)); i++) {
      const c0 = performance.now();
      const ws = await open(url, key);
      const snap = (await ws.next((m) => m.t === "snapshot")) as { cursor: number; raw: string };
      snapshots.push(performance.now() - c0);
      snapshotBytes = snap.raw.length;
      cursor = snap.cursor;
      ws.close();
    }

    const ws = await open(url, key);
    await ws.next((m) => m.t === "snapshot");
    ws.send({ t: "events", cursor });
    const reads: Record<string, unknown> = {};
    let n = 0;
    for (const [tool, raw] of APP_READS) {
      if (only && !only.includes(tool)) continue;
      const ms: number[] = [];
      let size = 0;
      let failed: string | undefined;
      for (let i = 0; i < runs; i++) {
        const id = `c${n++}`;
        const c0 = performance.now();
        ws.send({ t: "call", id, tool, input: fill(raw, f) });
        const answer = (await ws.next((m) => m.id === id)) as { t: string; raw: string; message?: string };
        ms.push(performance.now() - c0);
        size = answer.raw.length;
        if (answer.t === "error") failed = answer.message;
      }
      reads[tool] = failed ? { error: failed } : { ...stats(ms), kb: +(size / 1024).toFixed(1) };
    }

    // A message sent to the busiest bot's chat, and its event back on the stream.
    const sendMs: number[] = [];
    for (let i = 0; i < Math.max(5, Math.floor(runs / 2)); i++) {
      const request = `bench-${i}-${Date.now()}`;
      const c0 = performance.now();
      ws.send({ t: "call", id: `send${i}`, tool: "chat_send", input: { projectRef: f.bot, text: `bench message ${i}`, clientRequestId: request } });
      await ws.next((m) => m.t === "event" && m.type === "chat.message" && JSON.stringify(m).includes(request));
      sendMs.push(performance.now() - c0);
      await ws.next((m) => m.id === `send${i}`).catch(() => undefined);
    }
    ws.close();
    probing = false;
    await prober;
    const result = {
      startMs: +startMs.toFixed(0),
      snapshot: { ...stats(snapshots), kb: +(snapshotBytes / 1024).toFixed(1) },
      sentToEvent: stats(sendMs),
      healthz: stats(health),
      reads,
    };
    console.log(`\nover /app: start ${result.startMs} ms; snapshot p50 ${result.snapshot.p50} p95 ${result.snapshot.p95} ms, ${result.snapshot.kb} KB; sent→event p50 ${result.sentToEvent.p50} p95 ${result.sentToEvent.p95} ms; healthz worst ${result.healthz.max} ms (p95 ${result.healthz.p95})`);
    for (const [tool, r] of Object.entries(reads)) {
      const x = r as any;
      console.log(`  ${tool.padEnd(22)} ${x.error ? x.error : `p50 ${String(x.p50).padStart(8)} p95 ${String(x.p95).padStart(8)} ms ${String(x.kb).padStart(8)} KB`}`);
    }
    return result;
  } finally {
    proc.kill("SIGTERM");
    await proc.exited;
  }
}

function mkUser(root: string) {
  const dir = join(root, "user");
  if (!existsSync(dir)) Bun.spawnSync(["mkdir", "-p", dir]);
}

type Frame = Record<string, any> & { raw: string };

/** An /app connection, authed, with a queue of what it heard. */
async function open(url: string, key: string) {
  const ws = new WebSocket(`${url.replace("http", "ws")}/app`);
  const heard: Frame[] = [];
  const waiting: { ok: (m: Frame) => boolean; resolve: (m: Frame) => void }[] = [];
  ws.onmessage = (e) => {
    const raw = String(e.data);
    const m = { ...JSON.parse(raw), raw } as Frame;
    const i = waiting.findIndex((w) => w.ok(m));
    if (i >= 0) waiting.splice(i, 1)[0]!.resolve(m);
    else heard.push(m);
  };
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("socket failed"));
  });
  const send = (m: unknown) => ws.send(JSON.stringify(m));
  send({ t: "auth", key, features: [] });
  send({ t: "snapshot" });
  return {
    send,
    close: () => ws.close(),
    next: (ok: (m: Frame) => boolean, ms = 30_000) =>
      new Promise<Frame>((resolve, reject) => {
        const i = heard.findIndex(ok);
        if (i >= 0) return resolve(heard.splice(i, 1)[0]!);
        const timer = setTimeout(() => reject(new Error("timed out")), ms);
        waiting.push({ ok, resolve: (m) => (clearTimeout(timer), resolve(m)) });
      }),
  };
}

if (import.meta.main) {
  await main();
  process.exit(0);
}
