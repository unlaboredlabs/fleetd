import { expect, test } from "bun:test";
import { join } from "node:path";
import { callOf, handle } from "../src/cli/agent_mcp/index.ts";
import type { ToolResult } from "../src/cli/agent_mcp/results.ts";
import { serve, stop } from "../src/hub/http/index.ts";
import { leadCalls, type LeadCall } from "../src/hub/lead_calls/index.ts";
import { LeadRecords } from "../src/hub/leads/records.ts";
import { fakeNodePort } from "../src/hub/link/node_port.ts";
import { registerLeadCalls } from "../src/hub/machine_roles/calls.ts";
import { setRoles, setToolOn } from "../src/hub/machine_roles/places.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { toolOnly } from "../src/node/agents_mac/index.ts";
import { machineCommand } from "../src/node/cmd/machine.ts";
import { NodeIdentity } from "../src/node/identity.ts";
import { runNode } from "../src/node/link/index.ts";
import { machineOutput, parseMachineRun } from "../src/shared/machine_run.ts";
import { CAP_MACHINE_RUN, type MachineRun } from "../src/shared/node_link.ts";
import { AT, kit, project } from "./work-kit.ts";

const fleetd = [process.execPath, join(import.meta.dir, "../src/main.ts")];
const machine = "devbox";
const target = { machineId: machine, name: machine, status: "online", lastSeenAt: AT, nodeVersion: "1" } as const;

test("machine_run accepts 400 characters and tells leads how to split longer commands", () => {
  const command = "x".repeat(400);
  expect(parseMachineRun(callOf("lead", "machine_run", { machine, command }))).toMatchObject({ run: { command } });
  const advice = /command.*400 characters.*split.*steps/i;
  for (const longer of [command + "x", command.slice(1) + "🌍"]) {
    const args = { machine, command: longer };
    expect(() => callOf("lead", "machine_run", args)).toThrow(advice);
    expect(() => parseMachineRun(args)).toThrow(advice);
  }
});

function setup() {
  const workspace = kit();
  const { hub } = workspace;
  registerLeadCalls(hub);
  function lead(projectId: string) {
    const bot = { machineId: "home", projectId };
    const cwd = project(hub, bot).workspaceRoot;
    const threadId = `lead-${projectId}`;
    new LeadRecords(hub.db).leadPut({ projectRef: bot, threadId, sessionGeneration: 1, startedAt: AT });
    return (args: Record<string, unknown>, session = true) => leadCalls(hub).answer(bot.machineId, {
      id: crypto.randomUUID(), cwd, ...(session ? { threadId } : {}), call: callOf("lead", "machine_run", { machine, ...args }) as LeadCall,
    });
  }
  return { ...workspace, lead, ask: lead("shop") };
}

test("a self-hosted lead runs df through a linked node, with a clean environment and command activity instead of an approval", async () => {
  const { hub, tools, ask } = setup();
  const server = serve(hub, tools, 0);
  const connected = Promise.withResolvers<void>();
  const stopNode = new AbortController();
  const node = runNode({
    settings: { hub: `http://127.0.0.1:${server.port}`, machineId: machine, name: machine, nodeVersion: "1" },
    identity: new NodeIdentity(crypto.getRandomValues(new Uint8Array(32))),
    enrollToken: hub.auth.nodes.createEnrollToken(machine, "test").token,
    capabilities: () => [CAP_MACHINE_RUN],
    heartbeat: async () => ({}),
    log: () => {},
    attach: () => { connected.resolve(); return () => {}; },
    handle(frame, ctx) {
      if (frame.t === "machine_run") void machineCommand(frame as unknown as MachineRun, fleetd, ctx.signal)
        .then((result) => ctx.send({ t: "machine_result", ...result }));
    },
    signal: stopNode.signal,
  });
  try {
    await connected.promise;
    process.env.FLEETD_TEST_NODE_SECRET = "test-only";
    const command = "pwd; df -k .";
    const reply = await ask({ command, cwd: "/" });
    expect(reply).toMatchObject({ result: { stdout: expect.stringMatching(/^\/\nFilesystem/), stderr: "", exitCode: 0, timedOut: false, truncated: false } });
    const clean = 'if [ -n "$FLEETD_TEST_NODE_SECRET" ] || [ -n "$FLEETD_NODE_SOCK" ] || [ "$HOME" != "$TMPDIR" ]; then exit 8; fi; printf diagnostic >&2; exit 7';
    expect(await ask({ command: clean })).toMatchObject({ result: { stdout: "", stderr: "diagnostic", exitCode: 7 } });
    const entries = events(hub).page(0).events.filter((event) => event.projectId === "shop");
    expect(entries.map((event) => event.type)).toEqual(Array(4).fill("chat.activity"));
    expect(entries[1]?.data).toMatchObject({ detail: command, label: "Command on devbox · exit 0" });
    expect(entries[3]?.data).toMatchObject({ detail: clean, label: "Command on devbox · exit 7" });
  } finally {
    delete process.env.FLEETD_TEST_NODE_SECRET;
    stopNode.abort();
    await node;
    hub.shutdown.abort();
    await stop(server);
    hub.db.close();
  }
});

test("only leads on allowed workspace machines; disconnected, old, hosted and disabled targets never get the command", async () => {
  const { hub, ask } = setup();
  let online = false;
  let capable = false;
  let sent = 0;
  hub.area("node_port", () => fakeNodePort({ linkId: () => online ? 1 : undefined, can: (_, cap) => capable && cap === CAP_MACHINE_RUN,
    async request() { sent++; return {}; } }));
  const input = { command: "true" };
  expect(() => callOf("worker", "machine_run", { machine, ...input })).toThrow();
  expect(await ask(input, false)).toMatchObject({ error: { code: "forbidden" } });
  expect(await ask(input)).toMatchObject({ error: { code: "not_found", message: expect.stringContaining("your own shell") } });
  store(hub).machineUpsert(target);
  expect(await ask(input)).toMatchObject({ error: { code: "machine_offline", message: expect.stringContaining("devbox is offline") } });
  online = true;
  expect(await ask(input)).toMatchObject({ error: { message: expect.stringContaining("Update fleetd") } });
  capable = true;
  store(hub).machineUpsert({ ...target, machineId: "hosted" });
  expect(await ask({ machine: "hosted", ...input })).toMatchObject({ error: { code: "forbidden", message: expect.stringContaining("your own shell") } });
  setRoles(hub.db.conn, machine, { agents: false, sessions: true, maxSessions: undefined });
  expect(await ask(input)).toMatchObject({ error: { code: "forbidden", message: expect.stringContaining("screens only") } });
  setToolOn(hub.db.conn, false);
  store(hub).machineUpsert({ ...target, agentsMac: true });
  expect(await ask(input)).toMatchObject({ error: { code: "forbidden", message: expect.stringContaining("turned off") } });
  store(hub).machineUpsert(target);
  setRoles(hub.db.conn, machine, { agents: true, sessions: true, maxSessions: undefined });
  hub.auth.keys.createKey("limited", [{ role: "operate", machines: ["home"] }, { role: "read", machines: [machine] }], "human");
  expect(await ask(input)).toMatchObject({ error: { code: "forbidden", message: expect.stringContaining("same access") } });
  expect(sent).toBe(0);
  hub.db.close();
});

test("the agents' Mac accepts lead commands only when its tool is available", async () => {
  const { hub, ask } = setup();
  store(hub).machineUpsert({ ...target, agentsMac: true });
  setToolOn(hub.db.conn, true);
  let tool = false;
  hub.area("node_port", () => fakeNodePort({ linkId: () => 1, can: (_, cap) => toolOnly([CAP_MACHINE_RUN], tool).includes(cap),
    async request() { return { stdout: "ok", stderr: "", exitCode: 0, timedOut: false, truncated: false }; } }));
  expect(await ask({ command: "printf ok" })).toHaveProperty("error");
  tool = true;
  expect(await ask({ command: "printf ok" })).toMatchObject({ result: { stdout: "ok" } });
  hub.db.close();
});

async function throughMcp(args: Record<string, unknown>, output: Record<string, unknown>) {
  const params = { name: "machine_run", arguments: { machine, ...args } };
  const response = await handle("lead", { jsonrpc: "2.0", id: 1, method: "tools/call", params }, {
    cwd: "/work", pwd: undefined, sock: "/node.sock", thread: "lead",
    send: async () => ({ t: "lead_result", result: { op: "machine_run", ...output } }),
  });
  return JSON.parse(String((response?.result as ToolResult).content[0]?.text));
}

test("timeout stops the command and preserves partial output on a background MCP read", async () => {
  const run = { id: "test", command: "while :; do :; done", timeoutSec: 5 };
  const reply = await machineCommand(run, fleetd, new AbortController().signal, (ms) => {
    expect(ms).toBe(5000);
    return AbortSignal.abort();
  });
  const output = machineOutput({ ...reply, stdout: "partial" }, run.timeoutSec);
  const read = await throughMcp({ handle: "job" }, { handle: "job", running: false, ...output });
  expect(read).toMatchObject({ handle: "job", running: false, stdout: "partial", exitCode: null, timedOut: true, notice: "Timed out after 5 s." });
});

test("a background handle is scoped to its bot and machine, reads without rerunning, and expires", async () => {
  const { hub, ask, clock, lead } = setup();
  const other = lead("other");
  store(hub).machineUpsert(target);
  store(hub).machineUpsert({ ...target, machineId: "home" });
  const result = Promise.withResolvers<Record<string, unknown>>();
  let sent = 0;
  hub.area("node_port", () => fakeNodePort({ linkId: () => 1, can: (_, cap) => cap === CAP_MACHINE_RUN,
    request(_, frame) { sent++; expect(frame.timeoutSec).toBe(1800); return result.promise; } }));
  expect(await ask({ command: "true", timeoutSec: 21 })).toMatchObject({ error: { code: "invalid" } });
  const start = await ask({ command: "printf done", background: true });
  if ("error" in start) throw new Error(start.error.message);
  const { handle } = start.result;
  expect(await ask({ handle })).toMatchObject({ result: { running: true, handle } });
  expect(await other({ handle })).toMatchObject({ error: { code: "not_found" } });
  expect(await ask({ handle, machine: "home" })).toMatchObject({ error: { code: "not_found" } });
  expect(await ask({ handle, command: "true" })).toMatchObject({ error: { code: "invalid" } });
  result.resolve({ stdout: "done", stderr: "", exitCode: 0, timedOut: false, truncated: false });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(await ask({ handle })).toMatchObject({ result: { running: false, stdout: "done", exitCode: 0 } });
  clock.ms += 30 * 60_000;
  expect(await ask({ handle })).toMatchObject({ error: { code: "not_found" } });
  expect(sent).toBe(1);
  hub.db.close();
});
