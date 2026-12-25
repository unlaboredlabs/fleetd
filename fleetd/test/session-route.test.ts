import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { start as startBrowser } from "../src/hub/browser/loops.ts";
import { liveSessions } from "../src/hub/browser/store.ts";
import { serve, stop } from "../src/hub/http/index.ts";
import { leadCalls, type LeadCall } from "../src/hub/lead_calls/index.ts";
import { events } from "../src/hub/store/events.ts";
import { start as startRoles } from "../src/hub/machine_roles/loops.ts";
import { relays } from "../src/hub/machine_roles/relay.ts";
import { Cdp, type Transport } from "../src/node/browser/cdp.ts";
import { policy, policyPath } from "../src/node/browser/agent_browser.ts";
import { seal as sealBrowser } from "../src/node/browser/credentials.ts";
import { Broker, broker as browser, start as startNodeBrowser } from "../src/node/browser/index.ts";
import { start as startScreens } from "../src/node/screens/index.ts";
import { Proxy } from "../src/node/browser/cdp_proxy.ts";
import { LEAD_CALL_DEFS } from "../src/hub/api/decode.ts";
import { Channel } from "../src/node/session_route/relay.ts";
import { ROUTED, Router, start as startRoute } from "../src/node/session_route/index.ts";
import { publicKeyOf, seal } from "../src/shared/sealed_box.ts";
import { ToolError } from "../src/shared/errors.ts";
import { addMachine, addProject, agent, callLead, setLead, testHub } from "./screens_helpers.ts";
import { NodeBoxKey } from "../src/node/identity.ts";
import { changesMade } from "../src/node/secrets/files.ts";
import { Masker } from "../src/node/mask.ts";
import { type TestNode, testNode } from "./node_helpers.ts";
import { noSharedPlaywright, tempHome } from "./helpers.ts";
import { Desktops, start as startDesktop } from "../src/node/desktop/index.ts";

noSharedPlaywright();

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

test("a relay channel's messages open only at the other end, in order, once", () => {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const [a, r] = [crypto.getRandomValues(new Uint8Array(16)), crypto.getRandomValues(new Uint8Array(16))];
  const agentEnd = new Channel(key, "agent", a, r);
  const runnerEnd = new Channel(key, "runner", r, a);
  const typed = '{"method":"Input.insertText","text":"hunter2"}';
  const sealed = agentEnd.seal(typed);
  expect(Buffer.from(sealed).includes("hunter2")).toBe(false);
  expect(runnerEnd.open(sealed)).toBe(typed);
  // Replayed, or reflected back to its sender, it opens nowhere; nor does a plain message from the hub.
  expect(runnerEnd.open(sealed)).toBeUndefined();
  expect(agentEnd.open(agentEnd.seal("x"))).toBeUndefined();
  expect(runnerEnd.open("hi")).toBeUndefined();
  expect(agentEnd.open(runnerEnd.seal(new Uint8Array([1, 2])))).toEqual(new Uint8Array([1, 2]));
});

/** A browser that answers every command with its method, and has one page. */
function fakeBrowser(): Transport {
  let deliver: (text: string) => void = () => {};
  let attaches = 0;
  return {
    send(text) {
      const m = JSON.parse(text) as { id: number; method: string; params?: { targetId?: string } };
      const result =
        m.method === "Target.getTargets"
          ? { targetInfos: [{ targetId: "P1", type: "page", url: "about:blank" }] }
          : m.method === "Target.createTarget"
            ? { targetId: "C1" }
            : m.method === "Target.attachToTarget"
              ? { sessionId: m.params?.targetId === "C1" ? "check-s" : ++attaches === 1 ? "broker-s" : "driver-s" }
              : { echo: m.method };
      queueMicrotask(() => deliver(JSON.stringify({ id: m.id, result })));
      return true;
    },
    onMessage: (fn) => (deliver = fn),
    onClose: () => {},
    close: () => {},
  };
}

/**
 * Two nodes and a real hub between them (its HTTP server, its relay), each node answering its lead calls through the
 * hub as the link would: devbox runs the agent, box2 hosts its screens. `secrets` are the agent session's own.
 */
async function fleet(opts: { lead?: boolean; secrets?: [string, string][]; box2Hosts?: { host: string; ready: boolean; detail: string }[]; box2Config?: Record<string, unknown> } = {}) {
  const t = testHub();
  cleanups.push(t.done);
  startBrowser(t.hub);
  startRoles(t.hub);
  const server = serve(t.hub, t.tools, 0);
  cleanups.push(() => stop(server));
  const runnerSecret = crypto.getRandomValues(new Uint8Array(32));
  addMachine(t.hub, "devbox", { boxPubKey: Buffer.from(publicKeyOf(crypto.getRandomValues(new Uint8Array(32)))).toString("base64") });
  addMachine(t.hub, "box2", { boxPubKey: Buffer.from(publicKeyOf(runnerSecret)).toString("base64") });
  addProject(t.hub, "devbox", "p1");
  if (opts.lead) t.hub.db.conn.run("UPDATE projects SET data = json_set(data, '$.workspaceRoot', '/')");
  t.hub.db.conn.query("INSERT INTO machine_roles (machine_id, agents, sessions) VALUES ('devbox', 1, 0)").run();
  t.link.link("devbox", ["browser", "session_seal", "session_host", "session_end", "browser_policy"]);
  t.link.link("box2", ["browser", "session_seal", "session_host", "session_end"]);
  const hosts = opts.box2Hosts ?? [{ host: "browser", ready: true, detail: "Chrome" }];
  t.link.deliver("box2", { t: "hb", load: { cpus: 8, load1: 0, memTotalBytes: 16 * 2 ** 30, hosts } });

  const hubUrl = `http://127.0.0.1:${server.port}`;
  const nodes = new Map<string, { node: TestNode["node"]; router: Router; link: TestNode["link"]; local: TestNode["local"] }>();
  for (const [machine, secret] of [["devbox", crypto.getRandomValues(new Uint8Array(32))], ["box2", runnerSecret]] as const) {
    const tn = testNode(machine, { hub: hubUrl, ...(machine === "box2" ? opts.box2Config : {}) });
    const node = tn.node;
    if (machine === "devbox" && opts.secrets) {
      const secrets = opts.secrets;
      node.area("sessions", () => ({ maskFor: () => new Masker(secrets), secretsFor: () => secrets, sessionCwd: () => undefined }));
    }
    const broker = startNodeBrowser(node, new Broker(node, async () => ({ cdp: new Cdp(fakeBrowser()) })));
    const router = startRoute(node, new Router(node, broker, new NodeBoxKey(secret)));
    startScreens(node);
    const link = tn.link;
    link.answer = async (op, args, threadId) => {
      if (opts.lead) {
        const answer = await leadCalls(t.hub).answer(machine, { id: op, cwd: "/", threadId, call: { op, ...args } as LeadCall });
        if ("error" in answer) throw new ToolError(answer.error.code, answer.error.message, answer.error.fix);
        return answer.result;
      }
      const thread = typeof args.threadId === "string" ? args.threadId : threadId;
      const caller =
        thread && leadCalls(t.hub).hosted(machine, thread)
          ? { ...leadCalls(t.hub).hosted(machine, thread)!, by: "lead:devbox/p1" }
          : agent(machine, "p1", "T5");
      const call = caller.threadId !== args.threadId && op === "browser_session" ? { ...args, threadId: caller.threadId } : args;
      const answer = await callLead(t.hub, caller, { op, ...call });
      if (answer.error) throw new ToolError(answer.error.code, answer.error.message, answer.error.fix);
      return answer.result as Record<string, unknown>;
    };
    nodes.set(machine, { node, router, link, local: tn.local });
    cleanups.push(async () => {
      await broker.shutdown();
      tn.done();
    });
  }
  const runner = nodes.get("box2")!;
  // The hub's frames to the runner's node, and its requests answered there.
  t.link.answer = async (machine, frame) => {
    if (machine !== "box2" || frame.t !== "session_host") throw new Error("not linked");
    const f = frame as unknown as Parameters<Router["host"]>[0] & { id?: string };
    return { id: f.id ?? "x", frame: await runner.router.host(f) };
  };
  t.link.onSend = (machine, frame) => {
    nodes.get(machine)?.link.deliver(frame);
  };
  const piped: string[] = [];
  relays(t.hub).tap = (m) => piped.push(Buffer.from(m as Uint8Array).toString("latin1"));
  return { t, runner, agentNode: nodes.get("devbox")!, piped };
}

// 24 December 2026: refused as `unknown variant `browser_check`` whenever the browser was on another machine.
test("every call an agent's node routes to its session elsewhere decodes at the workspace", () => {
  const variants = (LEAD_CALL_DEFS.BrowserCall?.oneOf ?? []).map((v) => (v.properties?.op as { const?: string }).const);
  for (const op of ROUTED) expect(variants).toContain(op);
});

test("the driver's first question is answered here while its relay isn't joined yet", async () => {
  const asked: unknown[] = [];
  const proxy = Proxy.serve("a".repeat(64), {
    live: () => undefined,
    remote: () => ({ url: "ws://127.0.0.1:1/relay", key: new Uint8Array(32) }),
    pipe: (driver) => driver.onMessage((m) => asked.push(JSON.parse(String(m)))),
  });
  cleanups.push(() => proxy.stop());
  const ws = new WebSocket(proxy.url("t1"));
  await new Promise((r) => (ws.onopen = r));
  const answer = new Promise((r) => (ws.onmessage = (e) => r(JSON.parse(String(e.data)))));
  ws.send(JSON.stringify({ id: 1, method: "session.status", params: {} }));
  expect(await answer).toEqual({ id: 1, error: { code: -32000, message: "'session.status' wasn't found" } });
  expect(asked).toEqual([]);
});

test("a restarted lead can end the browser still listed under its previous thread", async () => {
  const { t, agentNode } = await fleet({ lead: true });
  const broker = browser(agentNode.node);
  const launch = (threadId: string, sessionGeneration: number) => {
    setLead(t.hub, threadId, sessionGeneration);
    broker.lead(threadId, "assistant", "p1");
  };
  launch("first", 1);
  const { sessionId } = await agentNode.local.call("session_start", { purpose: "check the page" }, "first") as { sessionId: string };
  launch("next", 2);
  expect(liveSessions(t.hub)).toMatchObject([{ sessionId, threadId: "first" }]);
  expect(await agentNode.local.call("session_end", {}, "next")).toMatchObject({ op: "session_end", sessionId });
  expect(liveSessions(t.hub)).toEqual([]);
  expect(broker.live("first")).toBeUndefined();
});

test("a new lead automatically ends its predecessor's hosted browser under the runner's key", async () => {
  const { t, agentNode, runner } = await fleet({ lead: true });
  setLead(t.hub);
  browser(agentNode.node).lead("t1", "lead", "p1");
  const { sessionId } = await agentNode.local.call("session_start", { purpose: "check the page" }, "t1") as { sessionId: string };
  expect(browser(runner.node).byId(sessionId)).toBeDefined();
  setLead(t.hub, "next", 2);
  events(t.hub).append({ type: "lead.started", at: new Date(t.clock.now()).toISOString(), summary: "Lead restarted" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(liveSessions(t.hub)).toEqual([]);
  expect(browser(runner.node).byId(sessionId)).toBeUndefined();
});

test("the node leaves a person's takeover open when its lead exits", async () => {
  const { t, agentNode } = await fleet({ lead: true });
  setLead(t.hub);
  const broker = browser(agentNode.node);
  broker.lead("t1", "assistant", "p1");
  const { sessionId } = await agentNode.local.call("session_start", { purpose: "check the page" }, "t1") as { sessionId: string };
  broker.control({ sessionId, control: "human", by: "Ada" });
  await expect(agentNode.local.call("session_end", {}, "t1")).rejects.toThrow("A person has control");
  agentNode.node.area("launch").ended("t1");
  expect(broker.live("t1")?.control()).toBe("human");
  await new Promise<void>((resolve) => setImmediate(resolve));
  setLead(t.hub, "next", 2);
  expect(liveSessions(t.hub)).toMatchObject([{ sessionId, control: "human" }]);
  broker.control({ sessionId, control: "agent", by: "Ada" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(broker.live("t1")).toBeUndefined();
});

test.each(["connected", "offline during fill", "offline during expiry"])("the agent's CLI policy follows a remote browser while %s", async (connection) => {
  const { t, agentNode, runner } = await fleet({ secrets: [] });
  const caps = [...t.link.linked.get("devbox")!.caps];
  const written = async () => {
    await changesMade();
    return await Bun.file(policyPath(agentNode.node.home, "t1")).text();
  };
  const start = () => agentNode.local.call("session_start", { purpose: "look" }, "t1");
  const { sessionId } = await start() as { sessionId: string };
  expect(await written()).toBe(policy(false));
  const host = browser(runner.node);
  const session = host.live([...runner.router.hosted.keys()][0]!)!;
  if (connection === "offline during fill") t.link.unlink("devbox");
  sealBrowser(host, session, "fake", "test value");
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (connection === "offline during fill") {
    expect(await written()).toBe(policy(false));
    t.link.link("devbox", caps);
  }
  expect(await written()).toBe(policy(true));
  if (connection === "offline during expiry") t.link.unlink("devbox");
  await host.housekeep(Date.now() + 60 * 60_000);
  if (connection === "offline during expiry") {
    expect(await written()).toBe(policy(true));
    t.link.link("devbox", caps);
  }
  for (let i = 0; i < 300 && agentNode.router.remotes.has("t1"); i++) await Bun.sleep(10);
  expect(agentNode.router.remotes.has("t1")).toBe(false);
  expect(await written()).toBe("");
  await start();
  if (connection === "offline during expiry") {
    t.link.unlink("devbox");
    t.link.link("devbox", caps);
  }
  agentNode.link.deliver({ t: "browser_policy", threadId: "t1", sessionId, state: "closed" });
  expect(await written()).toBe(policy(false));
  await agentNode.local.call("session_end", {}, "t1");
  expect(await written()).toBe("");
});

test("a session the hub places on another machine: sealed to it, started there, driven through the relay", async () => {
  const { t, runner, agentNode, piped } = await fleet({ secrets: [["DEPLOY_TOKEN", "tok-hunter2-secret"], ["OP_SERVICE_ACCOUNT_TOKEN", "ops_fake-token-0123"]] });
  const itemFns = new Map([["devbox", agentNode.node]]);
  const started = (await agentNode.local.call("session_start", { purpose: "look" }, "t1")) as { sessionId: string; cdp: string };
  // The agent's own address, on its own node: never the runner's.
  expect(started.cdp).toBe((await import("../src/node/browser/index.ts")).broker(agentNode.node).proxy.url("t1"));
  expect(runner.router.hosted.size).toBe(1);
  const row = t.hub.db.all<{ runner_id: string; session_id: string }>("SELECT runner_id, session_id FROM session_places")[0];
  expect(row).toEqual({ runner_id: "box2", session_id: started.sessionId });

  const ws = new WebSocket(started.cdp);
  const got: Record<string, unknown>[] = [];
  ws.onmessage = (e) => got.push(JSON.parse(String(e.data)));
  await new Promise((r) => (ws.onopen = r));
  ws.send(JSON.stringify({ id: 7, method: "Page.navigate", params: { url: "https://example.com/hunter2" }, sessionId: "driver-s" }));
  for (let i = 0; i < 200 && got.length === 0; i++) await Bun.sleep(10);
  expect(got[0]).toEqual({ id: 7, result: { echo: "Page.navigate" } });
  // The hub carried ciphertext alone.
  expect(piped.length).toBeGreaterThan(2);
  expect(piped.some((p) => p.includes("hunter2") || p.includes("Page.navigate"))).toBe(false);
  // The agent's command that drove it goes to the runner's recording, under its host key.
  {
    itemFns.get("devbox")!.area("items").ended("t1", {
      id: "i9",
      status: "completed",
      title: "open",
      startedAt: "2026-11-08T12:00:00.000Z",
      completedAt: "2026-11-08T12:00:00.200Z",
      updatedAt: "2026-11-08T12:00:00.200Z",
      kind: { type: "command", command: "agent-browser open https://example.com", exitCode: 0, output: "typed tok-hunter2-secret" },
    } as never);
  }
  const { broker: brokerOf } = await import("../src/node/browser/index.ts");
  for (let i = 0; i < 100 && brokerOf(runner.node).steps().length === 0; i++) await Bun.sleep(10);
  expect(brokerOf(runner.node).steps()).toEqual([
    { sessionId: started.sessionId, step: expect.objectContaining({ tool: "agent-browser", args: { command: "agent-browser open https://example.com" } }) },
  ]);
  // Masked on the agent's node before it left, and scrubbed again by the runner with what was sealed to it.
  expect(JSON.stringify(brokerOf(runner.node).steps())).toContain("***DEPLOY_TOKEN***");
  expect(JSON.stringify(brokerOf(runner.node).steps())).not.toContain("hunter2");
  const check = await agentNode.local.call("browser_check", { kind: "heading", expected: "Example" }, "t1").catch((error: Error) => error);
  expect((check as Error).message).toContain("not done: page unavailable");
  expect(brokerOf(runner.node).steps()[0]?.step).toMatchObject({ tool: "browser_check", ok: false });
  // A fill: read on the agent's node with its token, the value sealed to the runner alone, and filled there under the
  // same check of the item's site (the fake browser's page is on no website).
  const asked: string[] = [];
  brokerOf(agentNode.node).credentials.vaultFor = (token) => {
    expect(token).toBe("ops_fake-token-0123");
    return { resolve: async (ref) => (asked.push(ref), { value: "Hunter2-Sekr3t", urls: ["https://shop.devbox.test/"] }) };
  };
  brokerOf(runner.node).credentials.vaultFor = () => {
    throw new Error("the runner read 1Password");
  };
  const filled = await agentNode.local.call("fill_credential", { ref: "op://Team/Shop/password", target: "#pw" }, "t1").catch((e: Error) => e);
  expect((filled as Error).message).toBe("op://Team/Shop/password is for shop.devbox.test; this page is on no website.");
  expect(asked).toEqual(["op://Team/Shop/password"]);
  expect(brokerOf(agentNode.node).credentials.filledSince("t1", 0)).toEqual([["op://Team/Shop/password", "Hunter2-Sekr3t"]]);
  expect(JSON.stringify(t.link.linked.get("box2")!.out)).not.toContain("Hunter2-Sekr3t");
  // A vault login: the runner asks the hub's vault itself, in the hosted session's name, and the value is sealed to
  // the runner alone; the agent's node reads nothing and holds nothing.
  asked.length = 0;
  const vaultAsks: { op: string; threadId?: string; args: Record<string, unknown> }[] = [];
  const answer = runner.link.answer;
  runner.link.answer = async (op, args, threadId) => {
    if (op === "vault_fill") {
      vaultAsks.push({ op, ...(threadId ? { threadId } : {}), args });
      const plain = new TextEncoder().encode(JSON.stringify({ value: "Vault-Hunter2", sites: ["shop.devbox.test"] }));
      const to = Buffer.from(brokerOf(runner.node).boxKey().publicKey(), "base64");
      return { itemId: `V${"d".repeat(32)}`, label: "Shop", auditId: 9, sealed: Buffer.from(seal(to, plain)).toString("base64") };
    }
    if (op === "vault_filled") return vaultAsks.push({ op, args }), { auditId: 9 };
    return answer(op, args, threadId);
  };
  const fromVault = await agentNode.local.call("fill_credential", { item: "Shop", field: "password", target: "#pw" }, "t1").catch((e: Error) => e);
  expect((fromVault as Error).message).toBe("the vault's Shop (password) is for shop.devbox.test; this page is on no website.");
  expect(asked).toEqual([]);
  expect(vaultAsks.map((a) => [a.op, a.args.item ?? a.args.ok])).toEqual([
    ["vault_fill", "Shop"],
    ["vault_filled", false],
  ]);
  expect(vaultAsks[0]!.args.sessionId).toBe(started.sessionId);
  expect(vaultAsks[0]!.threadId).toMatch(/^H[0-9a-f]{32}$/);
  expect(JSON.stringify(t.link.linked.get("box2")!.out)).not.toContain("Vault-Hunter2");
  expect(JSON.stringify(brokerOf(agentNode.node).credentials.filledSince("t1", 0))).not.toContain("Vault-Hunter2");
  runner.link.answer = answer;
  ws.close();
  await agentNode.local.call("session_end", {}, "t1");
  expect(agentNode.router.remotes.size).toBe(0);
  expect(runner.router.hosted.size).toBe(0);

  // An agent's claude that exits takes its session on the other machine with it, not at the session's idle timeout.
  await agentNode.local.call("session_start", { purpose: "look again" }, "t2");
  expect([agentNode.router.remotes.size, runner.router.hosted.size]).toEqual([1, 1]);
  agentNode.node.area("launch").ended("t2");
  for (let i = 0; i < 200 && runner.router.hosted.size > 0; i++) await Bun.sleep(10);
  expect([agentNode.router.remotes.size, runner.router.hosted.size]).toEqual([0, 0]);
});

test("a desktop the hub places on another machine: the agent's secrets sealed to it, its recording scrubbed of them and uploaded", async () => {
  if (process.platform !== "linux") return;
  const dir = tempHome();
  cleanups.push(dir.done);
  const xvfb = join(dir.dir, "Xvfb");
  writeFileSync(xvfb, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fake_x.ts")}" "$@"\n`);
  chmodSync(xvfb, 0o755);
  const [x11, locks] = [join(dir.dir, "x11"), join(dir.dir, "locks")];
  mkdirSync(x11);
  mkdirSync(locks);
  process.env.FAKE_X11_DIR = x11;
  process.env.FAKE_X_LOCK_DIR = locks;
  const { t, runner, agentNode } = await fleet({
    secrets: [["DEPLOY_TOKEN", "tok-hunter2-secret"], ["OP_SERVICE_ACCOUNT_TOKEN", "ops_never_sealed"]],
    box2Hosts: [{ host: "desktop", ready: true, detail: "Xvfb" }],
    box2Config: { desktop: { backend: "xvfb", xvfb, x11Dir: x11, lockDir: locks, windowManagers: [], pool: 0 } },
  });
  // The agent's machine runs no desktops of its own: the hub places it on box2.
  const own = startDesktop(agentNode.node, new Desktops(agentNode.node, { enabled: false }));
  const there = startDesktop(runner.node);
  cleanups.push(() => own.shutdown());
  cleanups.push(() => there.shutdown());
  const started = (await agentNode.local.call("session_start", { kind: "linux_desktop", purpose: "check the app" }, "t1")) as { sessionId: string };
  expect(started.sessionId).toMatch(/^B[0-9a-f]{32}$/);
  const key = [...runner.router.hosted.keys()][0]!;
  expect(there.live(key)).toEqual({ id: started.sessionId, kind: "linux_desktop" });
  // Its secrets were read at the start, then left the runner's memory.
  expect(runner.router.hosted.get(key)?.secrets).toBeUndefined();
  // The agent's desktop actions go there through the hub; the runner's answers come back masked.
  const typed = (await agentNode.local.call("desktop", { action: "type", text: "tok-hunter2-secret" }, "t1")) as { message: string };
  expect(typed.message).toBe("Typed 18 characters.");
  await agentNode.local.call("desktop", { action: "type", text: "ops_never_sealed" }, "t1");
  const ended = (await agentNode.local.call("session_end", {}, "t1")) as { files: { file: string }[] };
  expect(ended.files.map((f) => f.file)).toEqual(["actions"]);
  expect(runner.router.hosted.size).toBe(0);
  // Uploaded to the hub: scrubbed of the agent's secret, which only the seal brought to box2. The 1Password token was
  // never sealed, so it is not the runner's to scrub.
  const stored = join(t.hub.config.home, "browser", started.sessionId, "actions.jsonl");
  for (let i = 0; i < 300 && !existsSync(stored); i++) await Bun.sleep(10);
  const log = readFileSync(stored, "utf8");
  expect(log).toContain("***DEPLOY_TOKEN***");
  expect(log).not.toContain("hunter2");
  expect(log).toContain("ops_never_sealed");
  const kept = join(runner.node.home, "desktop", "recordings", started.sessionId);
  for (let i = 0; i < 300 && existsSync(kept); i++) await Bun.sleep(10);
  expect(existsSync(kept)).toBe(false);
}, 30_000);

/** A node whose hub places the session on `runner`, sealed to `pub`: the two `session_route` calls it made. */
function placedElsewhere(secrets: [string, string][], relayOnly: boolean) {
  const tn = testNode("devbox");
  cleanups.push(tn.done);
  tn.node.area("sessions", () => ({ maskFor: () => new Masker(secrets), secretsFor: () => secrets, sessionCwd: () => undefined }));
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const routes: Record<string, unknown>[] = [];
  tn.link.answer = async (op, args) => {
    if (op !== "session_route") return {};
    routes.push(args);
    if (!args.sealed) return { runner: "box2", here: false, sealTo: Buffer.from(publicKeyOf(secret)).toString("base64"), ...(relayOnly ? { relayOnly: true } : {}) };
    return { runner: "box2", here: false, answer: { id: "1", result: { op: "session_start", sessionId: `B${"0".repeat(32)}` } } };
  };
  const broker = startNodeBrowser(tn.node, new Broker(tn.node, async () => ({ cdp: new Cdp(fakeBrowser()) })));
  cleanups.push(() => broker.shutdown());
  startRoute(tn.node, new Router(tn.node, broker, new NodeBoxKey(crypto.getRandomValues(new Uint8Array(32)))));
  const opened = () => {
    const sealed = (routes[1]?.sealed as { dataB64: string } | undefined)?.dataB64;
    const plain = sealed ? new NodeBoxKey(secret).open(Buffer.from(sealed, "base64")) : null;
    return plain ? (JSON.parse(new TextDecoder().decode(plain)) as { secrets: [string, string][]; relayKey: string }) : undefined;
  };
  return { tn, routes, opened };
}

test("an agent's node seals its session's secrets to the runner, never its 1Password token, and none to the agents' Mac", async () => {
  const secrets: [string, string][] = [["DEPLOY_TOKEN", "tok-hunter2-secret"], ["OP_SERVICE_ACCOUNT_TOKEN", "ops_token"]];
  const browser = placedElsewhere(secrets, false);
  await browser.tn.local.call("session_start", { purpose: "look" }, "t1");
  expect(browser.opened()?.secrets).toEqual([["DEPLOY_TOKEN", "tok-hunter2-secret"]]);
  expect(Buffer.from(browser.opened()!.relayKey, "base64").length).toBe(32);

  const mac = placedElsewhere(secrets, true);
  await mac.tn.local.call("session_start", { purpose: "look", kind: "mac" }, "t1");
  expect(mac.routes[0]).toMatchObject({ host: "mac" });
  expect(mac.opened()?.secrets).toEqual([]);
});
