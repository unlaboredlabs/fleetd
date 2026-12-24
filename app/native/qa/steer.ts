// The panel beside the chat in the real app, against a throwaway workspace of this checkout and a stand-in for the
// machine its agents run on: a steer at the agent's next step and one that stops its step, each once and with its
// receipts, one taken back in time and one too late, one for a machine that is away, and an agent stopped for good.
//
//   cargo build -p fleetd-native --features rune/tooling,rune/json,rune/headless
//   xvfb-run -a bun app/native/qa/steer.ts <out> [light|dark]
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { open } from "./drive.ts";

const [dir, theme = "light"] = process.argv.slice(2);
if (!dir) throw new Error("steer.ts <out> [light|dark]");
const out = resolve(dir);
mkdirSync(out, { recursive: true });
const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "native-steer-"));
const place = (name: string) => {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  return path;
};
process.env.FLEETD_HOME = place("hub");
const tell = (line: string) => process.stdout.write(`${line}\n`);
// The workspace's own words, shown when something fails.
const said: string[] = [];
for (const level of ["log", "info", "warn", "error", "debug"] as const)
  console[level] = (...words: unknown[]) => void said.push(words.map((w) => (typeof w === "string" ? w : Bun.inspect(w))).join(" "));

const { executors } = await import("../../../fleetd/src/hub/executor/index.ts");
const { start } = await import("../../../fleetd/src/hub/chat/loops.ts");
const { serve } = await import("../../../fleetd/src/hub/http/index.ts");
const { leads } = await import("../../../fleetd/src/hub/leads/index.ts");
const { pairCodes } = await import("../../../fleetd/src/hub/pair/codes.ts");
const { build } = await import("../../../fleetd/src/hub/serve/index.ts");
const { get } = await import("../../../fleetd/src/hub/steer/store.ts");
const { onReceipt } = await import("../../../fleetd/src/hub/steer/index.ts");
const { slots } = await import("../../../fleetd/src/hub/slots/index.ts");
const { store } = await import("../../../fleetd/src/hub/store/hub_store.ts");
const { TaskRecords } = await import("../../../fleetd/src/hub/tasks/records.ts");
const { loadOrCreateBoxKey, loadOrCreateIdentity } = await import("../../../fleetd/src/node/identity.ts");
const { runNode } = await import("../../../fleetd/src/node/link/index.ts");

const { hub, tools } = build(place("hub"), { host: "127.0.0.1", port: 0 });
start(hub);
const server = serve(hub, tools, 0);
const url = `http://127.0.0.1:${String(server.port)}`;

// The machine: it notes what the workspace asks of its sessions, and runs none.
const machineId = "devbox";
interface Call { op: string; sessionId?: string; runId?: string; text?: string; mode?: string; steer?: { id: string } }
const calls: Call[] = [];
/** What an agent of it did so far. */
const work = (sessionId: string) => {
  const at = new Date().toISOString();
  const runId = "r1";
  const step = (id: string, title: string, command: string, output = "") =>
    ({ id, runId, status: "completed", title, startedAt: at, completedAt: at, updatedAt: at, kind: { type: "command", command, output, exitCode: 0 } });
  const run = { id: runId, status: "running", ordinal: 1, startedAt: at };
  return {
    summary: { sessionId, projectId: "website", title: "", model: "claude-opus-5-6", effort: "high", runtimeMode: "full-access", status: "running", activeRunId: runId, latestRun: run, createdAt: at, updatedAt: at },
    messages: [{ id: "w1", runId, role: "assistant", text: "The table goes above the questions, one column per plan.", createdAt: at }],
    items: [step("i1", "Bash", "rg -n price src"), step("i2", "Bash", "sed -n 1,80p src/pricing.tsx"), step("i3", "Bash", "bun test pricing", "12 pass")],
    runs: [run],
    truncated: false,
  };
};
/** Steers its agent took in already. */
const taken = new Set<string>();
const nodeHome = place("machine");
const boxKey = loadOrCreateBoxKey(nodeHome);
const identity = loadOrCreateIdentity(nodeHome);
let enrollToken: string | undefined = hub.auth.nodes.createEnrollToken(machineId, "qa").token;
const link = async () => {
  const stop = new AbortController();
  const linked = Promise.withResolvers<void>();
  const ran = runNode({
    settings: { hub: url, machineId, name: machineId, nodeVersion: "1.0.0" },
    identity,
    boxPubKey: boxKey.publicKey(),
    ...(enrollToken ? { enrollToken } : {}),
    capabilities: () => [],
    heartbeat: async () => ({}),
    attach: () => (linked.resolve(), () => undefined),
    handle: (frame, to) => {
      if (frame.t !== "session_call") return;
      const { id, call } = frame as unknown as { id: string; call: Call };
      calls.push(call);
      const ok =
        call.op === "send" ? { kind: "sent", sessionId: call.sessionId, runId: call.runId }
        : call.op === "withdraw" ? { kind: "withdrawn", cancelled: !taken.has(call.runId ?? "") }
        : call.op === "runner_info" ? { kind: "runner_info", runner: "claude", supported: "*", versionOk: true, login: "logged_in" }
        : call.op === "follow" ? { kind: "snapshot", ...work(call.sessionId ?? "") }
        : { kind: "done" };
      to.send({ t: "session_reply", id, result: { ok } } as never);
    },
    signal: stop.signal,
  });
  await linked.promise;
  // It names itself by its key from then on.
  enrollToken = undefined;
  await executors(hub).awaitLive(machineId);
  return async () => {
    stop.abort();
    await ran;
  };
};
let unlink = await link();

// A bot with an order of three agents at work.
const at = () => new Date().toISOString();
const bot = { machineId, projectId: "website" };
hub.db.conn.query("INSERT INTO projects (machine_id, project_id, search, last_activity_at, data) VALUES (?, ?, '', '', ?)").run(
  machineId,
  bot.projectId,
  JSON.stringify({ ...bot, title: "Website", workspaceRoot: place("work"), lastActivityAt: at(), threads: { idle: 0, running: 3, waiting: 0, failed: 0 } }),
);
const { records } = leads(hub);
const { workstream } = records.workstreamCreate({ projectRef: bot, title: "Put the new pricing page live", text: "New pricing page", channel: "app", by: "human", at: at() });
const thread = (threadId: string, title: string) =>
  store(hub).threadUpsert({ thread: { ...bot, threadId, title, status: "running", headline: "", latestMessageTail: "", stale: false, asOf: at(), lastProgressAt: at() } as never });
records.leadPut({ projectRef: bot, threadId: "lead", startedAt: at(), sessionGeneration: 1 });
thread("lead", "Lead");
const agent = (title: string, i: number) => {
  const threadId = `00000000-0000-4000-8000-00000000000${String(i)}`;
  thread(threadId, title);
  const { taskId } = TaskRecords.create(hub.db.conn, {
    taskId: "", projectRef: bot, workstreamId: workstream.workstreamId, kind: "write", state: "running", title, prompt: "", attempt: 1,
    createdAt: at(), startedAt: at(), threadRef: { machineId, threadId },
  });
  // It holds a place on its machine, as one at work does: without it a steer waits for its start.
  slots(hub).observe(machineId, threadId, true);
  return taskId;
};
const [prices, faq] = [agent("Write the price table", 1), agent("Answer the common questions", 2)];

let failed = 0;
const check = (what: string, ok: boolean, seen: unknown = "") => {
  if (!ok) failed++;
  tell(`${ok ? "ok  " : "FAIL"} ${what}${ok || seen === "" ? "" : `: ${Bun.inspect(seen)}`}`);
};
const until = async (done: () => boolean) => {
  for (let i = 0; i < 80 && !done(); i++) await Bun.sleep(100);
  return done();
};
const sent = (words: string) => calls.filter((c) => c.op === "send" && c.text?.includes(words));
const steer = (id: string) => get(hub.db, id)?.steer;
/** What the machine says of a steer, as its agent gets to it. */
const receipt = (id: string, stage: string, more: Record<string, unknown> = {}) => {
  const s = steer(id);
  if (!s) throw new Error(`no steer ${id}`);
  onReceipt(hub, machineId, { sessionId: s.thread.threadId, runId: s.runId, steerId: id, stage, at: at(), ...more } as never);
};

const app = await open(place("app"), theme, { width: 1400, height: 900 });
const snap = (step: string) => app.snap(join(out, `steer-${step}-${theme}.png`));
try {
  await app.tap("signin.own");
  await app.tap("signin.address");
  await app.type(url);
  await app.key("Tab");
  await app.type(pairCodes(hub).create(undefined, "admin").code);
  await app.key("Enter");
  await app.tap(`row.${machineId}/${bot.projectId}`);
  await app.tap(`a.${prices}`);

  await app.tap("steer.field");
  await app.type("Prices in euros too, please");
  await app.key("Enter");
  check("a steer reaches the machine once", await until(() => sent("Prices in euros too").length > 0) && sent("Prices in euros too").length === 1, calls);
  check("it waits for the agent's next step", sent("Prices in euros too")[0]?.mode === "boundary", sent("Prices in euros too"));
  await app.at("steer.back.S1");
  await snap("queued");
  receipt("S1", "delivered", { how: "boundary" });
  await app.see("Delivered");
  receipt("S1", "acknowledged", { excerpt: "Adding euros beside the dollars." });
  await app.see("Adding euros beside the dollars.");
  await snap("acknowledged");

  await app.tap("steer.field");
  await app.type("Stop, the old table stays");
  await app.key("Enter", { cmd: true });
  check("Ctrl and Enter stops its step", await until(() => sent("the old table stays")[0]?.mode === "now"), sent("the old table stays"));

  await app.tap("steer.field");
  await app.type("Leave the footer alone");
  await app.key("Enter");
  await app.tap("steer.back.S3");
  check("a queued one is taken back", await until(() => steer("S3")?.stage === "withdrawn"), steer("S3"));
  check("the machine is told to drop it", calls.some((c) => c.op === "withdraw" && c.runId === steer("S3")?.runId));

  await app.tap("steer.field");
  await app.type("Round the prices");
  await app.key("Enter");
  await app.at("steer.back.S4");
  // Its agent took it in, and the receipt is still on its way.
  taken.add(steer("S4")?.runId ?? "");
  await app.tap("steer.back.S4");
  await app.see("may be delivered already");
  check("one taken in can't be taken back, and says so", steer("S4")?.stage === "queued", steer("S4"));
  await snap("late");
  receipt("S4", "delivered", { how: "boundary" });

  await unlink();
  await until(() => !executors(hub).isConnected(machineId));
  await app.tap("steer.field");
  await app.type("Check it on a phone");
  await app.key("Enter");
  await app.see("until its computer is back");
  check("a machine that is away gets it later", steer("S5")?.stage === "queued" && sent("Check it on a phone").length === 0, steer("S5"));
  await snap("away");
  unlink = await link();
  check("and then once", await until(() => sent("Check it on a phone").length > 0) && sent("Check it on a phone").length === 1, sent("Check it on a phone"));

  await app.tap("page.stop");
  check("Stop ends its session", await until(() => calls.some((c) => c.op === "stop")), calls.map((c) => c.op));
  check("the agent is stopped for good", await until(() => TaskRecords.get(hub.db.conn, prices)?.task.state === "cancelled"), TaskRecords.get(hub.db.conn, prices)?.task);
  check("the other one works on", TaskRecords.get(hub.db.conn, faq)?.task.state === "running");
  await snap("stopped");
} catch (error) {
  failed++;
  tell(`FAIL ${String(error)}`);
  await snap("failed").catch(() => undefined);
  tell(said.slice(-15).join("\n"));
  tell(Bun.inspect(calls.slice(-6)));
} finally {
  await app.end();
  await unlink();
  await server.stop(true);
  rmSync(root, { recursive: true, force: true });
}
tell(failed === 0 ? "all ok" : `${String(failed)} failed`);
process.exit(failed === 0 ? 0 : 1);
