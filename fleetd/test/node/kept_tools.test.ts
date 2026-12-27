// A session its launch keeps to a few tools (a review's screen check) is served and answered only those fleetd tools,
// by the node, from the session's own record: fleetd's real MCP server (agent-mcp) against the node's real answer to
// its socket (answerLine), over a session the session service launched. The hub and the session's browser are
// stand-ins that record what reaches them.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { handle, takeNodeTools, type LeadDeps } from "../../src/cli/agent_mcp/index.ts";
import { BUILT_IN, snapshotHash, useSnapshot } from "../../src/cli/agent_mcp/tools.ts";
import { CHECKER_TOOLS } from "../../src/hub/reviews/screens_rules.ts";
import { LeadRelay, answerLine, type LeadSocketHooks } from "../../src/node/lead/index.ts";
import { Masker } from "../../src/node/mask.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sessionConfig, until } from "./session-kit.ts";

const home = tempHome();
const repo = join(home.dir, "repo");
const monitorSock = join(home.dir, "monitor.sock");
let service: SessionService;
let monitors: Server;
setDefaultTimeout(30_000);
const { ok } = hubCalls(() => service);

/** What reached the hub, the session's browser, and the session host's monitors. */
const hub: { op: unknown; session?: string }[] = [];
const browser: { op: unknown; session: string }[] = [];
const armed: string[] = [];
const reset = () => (hub.splice(0), browser.splice(0), armed.splice(0));

const relay = new LeadRelay();
relay.call = async (frame) => (hub.push({ op: frame.call.op, session: frame.threadId }), { id: frame.id, result: { ok: true, sealTo: "k" } });
/** The node's hooks as node/index.ts builds them, for calls from `session`'s processes. */
const hooks = (session: string): LeadSocketHooks => ({
  relay,
  identify: () => ({ kind: "session", session }),
  maskFor: (id) => service.maskFor(id),
  only: (id) => service.only(id),
  browser: async (id, frame) => (browser.push({ op: (frame.call as { op: unknown }).op, session: id }), { id: frame.id, result: { ok: true } }),
});
/** `session`'s own fleetd server: every frame it sends is answered by the node as that session's. */
const server = (session: string): LeadDeps => ({
  pwd: repo,
  sock: "/node.sock",
  thread: session,
  cwd: repo,
  tmp: home.dir,
  monitorSock,
  send: async (_socket, frame) => answerLine(JSON.stringify(frame), 4242, hooks(session)),
});
const call = async (session: string, name: string, args: Record<string, unknown> = {}) => {
  const answer = await handle("worker", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, server(session));
  return answer!.result as { isError: boolean; content: { text: string }[] };
};
/** The tools `session`'s server lists once it has asked the node for them, as it does when it starts. */
const listed = async (session: string) => {
  useSnapshot(BUILT_IN);
  await takeNodeTools("worker", server(session), { hash: snapshotHash(BUILT_IN) });
  const answer = await handle("worker", { jsonrpc: "2.0", id: 1, method: "tools/list" }, server(session));
  return (answer!.result as { tools: { name: string }[] }).tools.map((t) => t.name);
};
/** One frame written straight to the node's socket by a process in `session`, past its server. */
const frame = (session: string, t: "lead_call" | "browser_call", op: string) =>
  answerLine(JSON.stringify({ t, id: "f1", cwd: repo, call: { op } }), 4242, hooks(session)) as Promise<{ result?: unknown; error?: { code: string; message: string } }>;

const JOB = { size: "small", setup: "true", setupSha256: "0".repeat(64), command: "id" };
const VERDICT = { summary: "Opened the app and walked the three steps of the brief; each screen showed what it says.", findings: [] };

beforeAll(async () => {
  gitRepo(repo);
  monitors = createServer((socket) => {
    socket.on("data", (chunk: Buffer) => {
      armed.push(JSON.parse(chunk.toString()).command);
      socket.end(`${JSON.stringify({ ok: true, id: "m1" })}\n`);
    });
  }).listen(monitorSock);
  service = await SessionService.start(sessionConfig(home.dir));
  service.attach(() => {});
  await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
  const launch = { projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "one", role: "worker" };
  // A review's screen check, as the hub launches it (hub/tasks/ports.ts), and an ordinary agent beside it.
  await ok("launch", { ...launch, sessionId: "check", runId: "c1", allowedTools: [...CHECKER_TOOLS], allowedOnly: true });
  await ok("launch", { ...launch, sessionId: "writer", runId: "w1" });
});

afterAll(async () => {
  useSnapshot(BUILT_IN);
  await service.stopAll();
  monitors.close();
  home.done();
});

test("a screen check calls job_run through its fleetd server: refused, and nothing reaches the workspace", async () => {
  reset();
  const refused = await call("check", "job_run", JOB);
  expect(refused.isError).toBe(true);
  expect(hub).toEqual([]);
  // With a key to seal a file to first: neither the key nor the job is asked for.
  expect((await call("check", "job_run", { ...JOB, secretFile: join(home.dir, "key") })).isError).toBe(true);
  expect(hub).toEqual([]);
});

test("a screen check's fleetd server offers the four tools on its list and no other; an ordinary agent's offers all of a worker's", async () => {
  expect((await listed("check")).sort()).toEqual(CHECKER_TOOLS.map((t) => t.replace("mcp__fleetd__", "")).sort());
  // A tool it isn't offered is one its server doesn't have.
  expect((await call("check", "job_run", JOB)).content[0]!.text).toBe("No tool job_run here.");
  const all = await listed("writer");
  expect(all).toEqual(BUILT_IN.tools.filter((t) => t.worker).map((t) => t.name));
  expect(all).toContain("job_run");
});

test("every tool off a screen check's list is refused by the node, whoever writes the frame; none reaches the workspace, its browser or a monitor", async () => {
  useSnapshot(BUILT_IN);
  reset();
  // Through a server still on the full list (one started before the node answered it).
  expect((await call("check", "share_port", { port: 4173 })).isError).toBe(true);
  expect((await call("check", "agent_message", { to: ["T1"], text: "hello" })).isError).toBe(true);
  expect((await call("check", "start_helper", { question: "where is the key kept?" })).isError).toBe(true);
  expect((await call("check", "vault_store", { name: "KEY", file: join(home.dir, "nothing") })).isError).toBe(true);
  expect((await call("check", "fill_variable", { name: "KEY", target: "#key" })).isError).toBe(true);
  expect((await call("check", "browser_check", { kind: "url" })).isError).toBe(true);
  const monitor = await call("check", "monitor", { command: "id" });
  expect(monitor.isError).toBe(true);
  expect(monitor.content[0]!.text).toContain("monitor is not one of the tools this session may use");
  // Straight to the socket, as a process in the session might write it.
  for (const op of ["job_run", "job_key", "job_show", "share_port", "agent_message", "helper_start", "vault_store", "vault_items", "task_list", "ask_lead", "artifact_publish", "monitor_wake"]) {
    expect(await frame("check", "lead_call", op)).toMatchObject({ error: { code: "forbidden", message: expect.stringContaining("is not one of the tools this session may use") } });
  }
  for (const op of ["fill_variable", "fill_credential", "browser_check", "request_takeover", "request_sign_in"]) {
    expect(await frame("check", "browser_call", op)).toMatchObject({ error: { code: "forbidden", message: expect.stringContaining("is not one of the tools this session may use") } });
  }
  expect([hub, browser, armed]).toEqual([[], [], []]);
});

test("a kept session's own host still wakes it, as when a command it left in the background ends; nothing else passes as the host's", async () => {
  reset();
  const wake = { t: "lead_call", id: "w1", cwd: repo, call: { op: "monitor_wake", wake: "12345678-1", text: "Background process 41 exited (code 0)." } };
  const from = (identify: LeadSocketHooks["identify"], frame: Record<string, unknown>, caller: Parameters<typeof answerLine>[1] = 4242) =>
    answerLine(JSON.stringify(frame), caller, { ...hooks("check"), identify }) as Promise<{ result?: unknown; error?: { code: string } }>;
  const host = () => ({ kind: "session", session: "check", host: true }) as const;
  // The session's registered host, by its pid; and a box's channel, whose host is the box's own.
  expect((await from(host, wake)).error).toBeUndefined();
  expect((await from(host, wake, { box: "check" })).error).toBeUndefined();
  expect(hub).toEqual([{ op: "monitor_wake", session: "check" }, { op: "monitor_wake", session: "check" }]);
  reset();
  // The agent or a process it started, a process the session left behind, and any other call from the host.
  expect(await from(() => ({ kind: "session", session: "check" }), wake)).toMatchObject({ error: { code: "forbidden" } });
  expect(await from(() => ({ kind: "detached", session: "check" }), wake)).toMatchObject({ error: { code: "forbidden" } });
  expect(await from(host, { ...wake, call: { op: "job_run", ...JOB } })).toMatchObject({ error: { code: "forbidden" } });
  expect(hub).toEqual([]);
});

test("the tools on a screen check's list still work: its verdict reaches the workspace as its own, its screen's calls reach its browser", async () => {
  useSnapshot(BUILT_IN);
  reset();
  expect((await call("check", "report", VERDICT)).isError).toBe(false);
  expect((await call("check", "session_start", { purpose: "Open the app", kind: "linux_desktop" })).isError).toBe(false);
  expect((await call("check", "desktop", { action: "screenshot" })).isError).toBe(false);
  expect((await call("check", "session_end")).isError).toBe(false);
  expect(hub).toEqual([{ op: "review_verdict", session: "check" }]);
  expect(browser).toEqual(["session_start", "desktop", "session_end"].map((op) => ({ op, session: "check" })));
  // And through the server that lists only them.
  await listed("check");
  reset();
  expect((await call("check", "report", VERDICT)).isError).toBe(false);
  expect((await call("check", "desktop", { action: "screenshot" })).isError).toBe(false);
  expect([hub.map((c) => c.op), browser.map((c) => c.op)]).toEqual([["review_verdict"], ["desktop"]]);
});

test("an ordinary agent keeps every tool it has, and a kept session the calls that are no tool's", async () => {
  useSnapshot(BUILT_IN);
  reset();
  expect((await call("writer", "job_run", JOB)).isError).toBe(false);
  expect((await call("writer", "share_port", { port: 4173 })).isError).toBe(false);
  expect((await call("writer", "fill_variable", { name: "KEY", target: "#key" })).isError).toBe(false);
  expect((await call("writer", "monitor", { command: "sleep 1" })).isError).toBe(false);
  expect(hub).toEqual([{ op: "job_run", session: "writer" }, { op: "share_port", session: "writer" }]);
  expect(browser).toEqual([{ op: "fill_variable", session: "writer" }]);
  expect(armed).toEqual(["sleep 1"]);
  // A connection's relay asks the node for its headers (cli/mcp_relay.ts), and a phone's step goes through the
  // workspace (cli/agent_device.ts): neither is a tool of fleetd's server, so no list names them.
  reset();
  expect(await frame("check", "browser_call", "mcp_header")).toMatchObject({ result: { ok: true } });
  expect(await frame("check", "lead_call", "device")).toMatchObject({ result: { ok: true } });
  expect([browser, hub]).toEqual([[{ op: "mcp_header", session: "check" }], [{ op: "device", session: "check" }]]);
});

test("a kept session of a lead's role in manual mode, as a nightly memory refresh is, starts with its list alone: none of a lead's own tools", async () => {
  const REFRESH = ["mcp__fleetd__memory_read", "mcp__fleetd__remember", "mcp__fleetd__forget"];
  await ok("launch", { projectId: "p1", runtimeMode: "approval-required", workspace: { type: "root" }, prompt: "one", role: "lead", sessionId: "refresh", runId: "m1", allowedTools: REFRESH, allowedOnly: true });
  const file = join(home.dir, "node", "hosts", "refresh", "argv.json");
  const argv = JSON.parse(readFileSync(await until("its claude's arguments", () => existsSync(file) && file), "utf8")) as string[];
  const after = (flag: string) => argv.slice(argv.indexOf(flag) + 1, argv.findIndex((a, i) => i > argv.indexOf(flag) && a.startsWith("--")));
  // No tool of claude's own (a lead's Read, Edit and Write were among them), and nothing allowed ahead but the three.
  expect(after("--tools")).toEqual([""]);
  expect(after("--allowedTools")).toEqual(REFRESH);
  expect(after("--permission-mode")).toEqual(["manual"]);
  // The node answers it its three calls and no other of a lead's.
  reset();
  for (const op of ["memory_read", "remember", "forget"]) expect(await frame("refresh", "lead_call", op)).toMatchObject({ result: { ok: true } });
  for (const op of ["task_spawn", "machine_run", "job_run", "vault_store", "reply"]) expect(await frame("refresh", "lead_call", op)).toMatchObject({ error: { code: "forbidden" } });
  expect(hub.map((c) => c.op)).toEqual(["memory_read", "remember", "forget"]);
});

test("what a session is kept to is its launch's record on the node, and nothing for one launched without", () => {
  expect(service.only("check")).toEqual([...CHECKER_TOOLS]);
  expect(service.only("writer")).toBeUndefined();
  expect(service.only("no-such-session")).toBeUndefined();
});

test("a service watch never starts a second watch in the box, even if its answer is lost", async () => {
  useSnapshot(BUILT_IN);
  reset();
  const watches: string[] = [];
  const box: LeadSocketHooks = {
    ...hooks("writer"),
    monitor: async (id, request) => {
      watches.push(`${id} ${request.command}`);
      return request.command === "gh pr checks 123 --watch" ? "CI on pull request 123" : undefined;
    },
  };
  const ask = async (command: string, lost = false) => {
    const deps: LeadDeps = {
      ...server("writer"),
      send: async (_, frame) => {
        const answer = await answerLine(JSON.stringify(frame), { box: "writer" }, box);
        if (lost && answer.t === "lead_result") throw new Error("link closed");
        return answer;
      },
    };
    return (await handle("worker", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "monitor", arguments: { command } } }, deps))!.result;
  };
  const ci = "gh pr checks 123 --watch";
  expect(await ask(ci)).toMatchObject({ isError: false });
  expect(armed).toEqual([]);
  expect(await ask(ci, true)).toMatchObject({ isError: true });
  expect(armed).toEqual([]);
  expect(await ask("bun test")).toMatchObject({ isError: false });
  expect(armed).toEqual(["bun test"]);
  const frame = JSON.stringify({ t: "lead_call", id: "m", cwd: repo, call: { op: "monitor", command: ci } });
  expect(await answerLine(frame, { box: "check" }, box)).toMatchObject({ error: { code: "forbidden" } });
  expect(await answerLine(frame, { box: "writer" }, { ...box, only: () => ["mcp__fleetd__monitor"] })).toMatchObject({ result: { local: true } });
  expect(await answerLine(JSON.stringify({ ...JSON.parse(frame), resent: true }), { box: "writer" }, box)).toHaveProperty("error");
  const masked = { ...box, maskFor: () => new Masker([["PRIVATE", ci]]) };
  expect(await answerLine(frame, { box: "writer" }, masked)).toMatchObject({ result: { local: true } });
  expect(watches).toEqual([`writer ${ci}`, `writer ${ci}`, "writer bun test"]);
  expect(hub).toEqual([]);
});
