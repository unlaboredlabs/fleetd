// The Google connection on a self-hosted hub, against a stand-in for Composio that keeps connections as the service
// does: the workspace's key, a sign-in and what can become of it, who may use the connection and change it, a send held
// for its approval, a disconnect that ends everything, and several accounts at once, each on its own. No test reaches
// the network.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { leadWakes, type Trigger } from "../../src/hub/api/leads.ts";
import type { Caller } from "../../src/hub/api/registry.ts";
import { approvals } from "../../src/hub/approvals/index.ts";
import type { PendingPermission } from "../../src/hub/approvals/ports.ts";
import { checksDone, LOOK_UP_MS, onThreadEvent } from "../../src/hub/approvals/permissions.ts";
import { GOOGLE_SCOPES } from "../../src/hub/google/composio.ts";
import { googleServer, type Http, tidyGoogle } from "../../src/hub/google/index.ts";
import { start } from "../../src/hub/google/loops.ts";
import { googleRecord } from "../../src/hub/google/store.ts";
import { leadCalls } from "../../src/hub/lead_calls/index.ts";
import type { NodePort } from "../../src/hub/link/node_port.ts";
import { mcpServers } from "../../src/hub/mcp_servers/index.ts";
import { people } from "../../src/hub/people/store.ts";
import { projectHooks } from "../../src/hub/project_lead/hooks.ts";
import type { McpServer, McpServersGetOutput, McpTestResult, ProjectRef } from "../../src/shared/contracts.ts";
import { type GatewayLead, GATEWAY_LEADS, gatewayLead, gatewayRuns } from "../gateway-lead-kit.ts";
import { refusal } from "../people-kit.ts";
import { M, OTHER, PROJECT, type VaultHub, vaultHub } from "../vault-kit.ts";

const KEY = "ak_planted_composio_key";
const HUB_URL = "https://hub.example";
type Json = Record<string, unknown>;
type Account = { user: string; status: string; scope: string; sub: string; email: string };

/** Composio as the connection uses it. A person at Google's page is `signIn`. */
function standIn() {
  const s = {
    keys: new Set([KEY]),
    accounts: new Map<string, Account>(),
    /** Google accounts whose access was ended. */
    ended: [] as string[],
    removed: [] as string[],
    ran: [] as { tool: string; arguments: Json; user: string; account: string }[],
    sessions: new Map<string, { user: string; account: string }>(),
    callback: "",
    /** The address a browser comes back on once its person allowed the access: the callback, and what the service adds. */
    back: "",
    /** The sessions handed back to the service, when its project holds a sign-in until then. */
    completed: [] as Json[],
    down: false,
    answer: undefined as { status: number; body: Json } | undefined,
    /** What one tool answers, when it isn't the usual; a promise that never comes is one the service never answers. */
    data: {} as Record<string, unknown>,
    n: 0,
  };
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const http: Http = async (url, init) => {
    if (s.down) throw new Error("no route");
    if (!s.keys.has(new Headers(init?.headers).get("x-api-key") ?? "")) return reply({ error: { message: "Invalid API key" } }, 401);
    const at = new URL(url);
    const path = at.pathname.replace("/api/v3.1", "");
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Json) : {};
    if (path === "/auth_configs" && method === "GET") return reply({ items: [] });
    if (path === "/auth_configs") return reply({ auth_config: { id: "ac_made" } }, 201);
    if (path === "/auth_configs/ac_own") return reply({ toolkit: { slug: "googlesuper" } });
    if (path.startsWith("/auth_configs/")) return reply({ error: { message: "Auth config not found" } }, 404);
    if (path === "/connected_accounts/link") {
      const id = `ca_${++s.n}`;
      s.accounts.set(id, { user: String(body.user_id), status: "INITIATED", scope: "", sub: "", email: "" });
      s.callback = String(body.callback_url);
      s.back = `${s.callback}&status=success&connected_account_id=${id}`;
      return reply({ redirect_url: `https://connect.example/${id}`, connected_account_id: id }, 201);
    }
    if (path === "/connected_accounts/complete_auth") {
      s.completed.push(body);
      const id = String(body.session_uri).replace("https://connect.example/session/", "");
      if (s.accounts.get(id)?.user !== body.user_id) return reply({ error: { message: "No such session" } }, 400);
      return reply({ connected_account_id: id });
    }
    const account = /^\/connected_accounts\/([^/]+)(\/revoke)?$/.exec(path);
    if (account) {
      const [, id, revoke] = account as unknown as [string, string, string | undefined];
      const a = s.accounts.get(id);
      if (!a) return reply({ error: { message: "Connected account not found" } }, 404);
      if (method === "GET") return reply({ id, user_id: a.user, status: a.status, data: { scope: a.scope } });
      // One never signed in to has nothing to end.
      if (revoke && a.status === "INITIATED") return reply({ error: { message: "Not active" } }, 409);
      if (revoke) s.ended.push(a.sub);
      else {
        s.accounts.delete(id);
        s.removed.push(id);
      }
      return reply({ success: true });
    }
    if (path === "/tool_router/session") {
      const session = `sess_${++s.n}`;
      s.sessions.set(session, { user: String(body.user_id), account: (body.connected_accounts as { googlesuper: string[] }).googlesuper[0]! });
      return reply({ session_id: session }, 201);
    }
    const run = /^\/tool_router\/session\/([^/]+)(\/.*)?$/.exec(path);
    const held = run ? s.sessions.get(run[1]!) : undefined;
    if (!held) return reply({ error: { message: "Session not found" } }, 404);
    if (method === "DELETE") return reply({});
    const a = s.accounts.get(held.account);
    if (a?.status !== "ACTIVE" || a.user !== held.user) return reply({ error: { code: 4302, message: `No active connection for ${held.user}` } }, 400);
    if (run![2] === "/proxy_execute") return reply({ status: 200, data: { sub: a.sub, email: a.email } });
    if (s.answer) return reply(s.answer.body, s.answer.status);
    s.ran.push({ tool: String(body.tool_slug), arguments: body.arguments as Json, ...held });
    if (s.data[String(body.tool_slug)] !== undefined) return reply({ result_type: "completed", data: await s.data[String(body.tool_slug)], error: null });
    return reply({ result_type: "completed", data: { id: "m1", plain_text: "Hello from Google" }, error: null });
  };
  /** The person ticks `scope` at Google and signs in to the account that opened last. */
  const signIn = (email = "ann@example.com", scope = GOOGLE_SCOPES.join(" ")) => {
    const [id, a] = [...s.accounts].at(-1)!;
    s.accounts.set(id, { ...a, status: "ACTIVE", scope, email, sub: `sub-${email}` });
    return id;
  };
  return Object.assign(s, { http, signIn });
}

let k: VaultHub;
let service: ReturnType<typeof standIn>;
let answers: { requestId: string; behavior: string }[];
/** The prompt each session waits on, as its node tells it. */
let waits: Map<string, PendingPermission>;
let wakes: { r: ProjectRef; t: Trigger }[];
let logged: string[];
let spies: { mockRestore(): void }[];

beforeEach(() => {
  k = vaultHub();
  // The workspace's own address, as it was started with (`--url`): where its people reach it.
  (k.hub.config as { url?: string }).url = HUB_URL;
  service = standIn();
  k.hub.area("google_http", () => service.http);
  answers = [];
  const port = k.hub.peek<NodePort>("node_port")!;
  waits = new Map();
  port.pending = (_m, threadId) => waits.get(threadId);
  const before = port.call.bind(port);
  port.call = async (m, operation, call, waitMs) => {
    if (call.op !== "answer") return before(m, operation, call, waitMs);
    answers.push({ requestId: String(call.requestId), behavior: (call.decision as { behavior: string }).behavior });
    return { kind: "done" };
  };
  const db = k.hub.db.conn;
  for (const [r, lead, task, n] of [[PROJECT, "lead-1", "task-1", 1], [OTHER, "lead-2", "task-2", 2]] as const) {
    db.query("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES (?, ?, ?, '', 1)").run(r.machineId, r.projectId, lead);
    db.query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) VALUES (?, ?, ?, 'W1', 'running', ?, ?)").run(n, r.machineId, r.projectId, task, JSON.stringify({ taskId: `T${n}`, projectRef: r, kind: "write" }));
  }
  db.query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) VALUES (3, ?, ?, 'W1', 'running', 'review-1', ?)").run(M, PROJECT.projectId, JSON.stringify({ taskId: "T3", projectRef: PROJECT, kind: "review" }));
  wakes = [];
  leadWakes(k.hub).trigger = (r, t) => void wakes.push({ r, t });
  k.hub.area("project_hooks", () => projectHooks(k.hub));
  logged = [];
  spies = (["log", "warn", "error"] as const).map((how) => spyOn(console, how).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" "))));
  start(k.hub);
});
afterEach(() => {
  for (const s of spies) s.mockRestore();
  k.done();
});

const settle = () => new Promise<void>((r) => setTimeout(r, 5));
const saveKey = (key = KEY, extra: Json = {}, by: Caller = k.ownerDevice) => k.call<{ ok: boolean }>(by, "google_key_set", { sealed: k.sealToHub({ key }), ...extra });
/** Where the app that starts a sign-in listens on its own computer: the stand-in for the desktop app's. */
const APP = "http://127.0.0.1:53111/r/one";
/** The device whose sign-in is open. */
let opener: Caller;
/** An app from before a workspace could have several accounts: it asks for none by name, nor for another. */
const OLDER = Symbol("older app");
/** `server`: the one to sign in again, as the app names it on Reconnect; none adds an account. */
async function open(by: Caller = k.ownerDevice, returnTo = APP, server?: string | typeof OLDER) {
  const asked = server === OLDER ? {} : server ? { server } : { add: true };
  const out = await k.call<{ url: string; server: string }>(by, "google_connect", { hubUrl: HUB_URL, returnTo, ...asked });
  opener = by;
  return out;
}
/** A browser, back from Google's page at the hub's: where the page sends it on, or the page it shows. */
async function sentBack(url = service.back) {
  const { googleCallback } = await import("../../src/hub/google/callback.ts");
  const res = (await googleCallback(new Request(url), { hub: k.hub } as never))!;
  return { status: res.status, text: await res.text(), to: res.status === 302 ? new URL(res.headers.get("location")!) : undefined };
}
const finishAs = (by: Caller, returned: string) => k.call<{ ok: boolean; title: string; text: string }>(by, "oauth_finish", { returned });
/** The starter's own browser, back from Google's page: the hub's page sends it on to their app, which finishes. */
async function back(url = service.back, by: Caller = opener) {
  const sent = await sentBack(url);
  if (sent.to === undefined) return sent;
  expect(sent.to.origin + sent.to.pathname).toBe(APP);
  const done = await finishAs(by, sent.to.search);
  return { status: done.ok ? 200 : 400, text: `${done.title} ${done.text}` };
}
async function connected(by: Caller = k.ownerDevice, email?: string, scope?: string, server?: string | typeof OLDER) {
  if (googleRecord(k.hub).authConfigId === undefined) await saveKey();
  await open(by, APP, server);
  const id = service.signIn(email, scope);
  const page = await back();
  expect(page.status).toBe(200);
  await settle();
  // What is asked from here on is asked of this account.
  k.clock.advance(1);
  return id;
}
const row = (name = "google") => googleServer(k.hub, name);
/** What the hub keeps of a server's sign-in. */
const held = (name = "google") => googleRecord(k.hub).rows[name] ?? {};
const seen = () => k.call<McpServersGetOutput>(k.ownerDevice, "mcp_servers_get", {});
/** Signs `server` in again, with another Google account when `email` is one. */
const again = (email?: string, server = "google") => connected(k.ownerDevice, email, undefined, server);
const change = (input: Json, by: Caller = k.ownerDevice, of = "google") => {
  const { scope, name, enabled, roles, transport } = row(of)!;
  return k.call<{ server: McpServer }>(by, "mcp_server_set", { scope, name, enabled, roles, transport, env: [], headers: [], ...input });
};
const remove = (by: Caller = k.ownerDevice, name = "google") => k.call(by, "mcp_server_remove", { scope: { kind: "global" }, name });
const mode = (m: "ask" | "checker" | "yolo", r = PROJECT) => k.call(k.ownerDevice, "project_approvals_set", { ...r, mode: m });
/** One call of an agent's, as its node passes it on. */
async function use(threadId: string, tool: string, args: Json, server = "google", account?: string): Promise<{ text: string; isError: boolean }> {
  const frame = await leadCalls(k.hub).answer(M, { id: "c1", threadId, cwd: "/", call: { op: "google_tool", server, tool, arguments: args, ...(account ? { account } : {}) } as never });
  if ("error" in frame && frame.error) return { text: frame.error.message, isError: true };
  const r = (frame as unknown as { result: { content: { text: string }[]; isError?: boolean } }).result;
  return { text: r.content[0]!.text, isError: r.isError === true };
}
const READ = ["docs_read", { document: "d1" }] as const;
const MAIL = { to: ["bo@example.com"], subject: "Hi", body: "Lunch?" };
const names = (r: ProjectRef) => mcpServers(k.hub).sessionConfig(r).servers.map((s) => s.name);
/** The prompt `tool` raises in `threadId`'s session, as the hub's follower passes it on. */
async function waiting(requestId: string, tool: string, input: Json, threadId = "lead-1", server = "google") {
  const permission = { requestId, toolName: `mcp__${server}__${tool}`, summary: "", input };
  waits.set(threadId, permission);
  const { projectId } = threadId === "lead-2" ? OTHER : PROJECT;
  await onThreadEvent(approvals(k.hub), { seq: 1, at: new Date(k.clock.now()).toISOString(), type: "thread.waiting", machineId: M, projectId, threadId, summary: "", data: { permission } });
}
/** The card such a prompt became, if any. */
async function prompt(requestId: string, tool: string, input: Json, threadId = "lead-1", server = "google") {
  const a = approvals(k.hub);
  await waiting(requestId, tool, input, threadId, server);
  await checksDone(a);
  return a.listQuiet({ kind: "approval" }).find((q) => q.permission?.requestId === requestId);
}

test("the workspace's key: asked for, tried before it is kept, and only an owner's or admin's to set", async () => {
  expect((await seen()).google).toEqual({ available: true, needsKey: true, several: true });
  expect((await refusal(open())).message).toContain("Composio key first");
  expect((await refusal(saveKey("ak_wrong_key"))).message).toBe("Composio didn't accept the key.");
  expect((await seen()).google?.needsKey).toBe(true);
  expect((await refusal(saveKey(KEY, {}, k.memberDevice))).code).toBe("forbidden");
  expect((await refusal(k.call(k.ownerDevice, "google_key_set", { sealed: Buffer.from("not sealed to it").toString("base64") }))).message).toContain("wasn't sealed");
  expect(await saveKey(`  ${KEY}\n`)).toMatchObject({ ok: true });
  expect((await seen()).google).toEqual({ available: true, needsKey: false, several: true });
  expect(googleRecord(k.hub).authConfigId).toBe("ac_made");
  // An auth config of the workspace's own, and one that isn't there.
  expect((await refusal(saveKey(KEY, { authConfigId: "ac_none" }))).message).toContain("no such auth config");
  await saveKey(KEY, { authConfigId: "ac_own" });
  expect(googleRecord(k.hub).authConfigId).toBe("ac_own");
  // A wrong key later changes nothing.
  await refusal(saveKey("ak_wrong_key"));
  expect((await seen()).google?.needsKey).toBe(false);
});

test("a sign-in: waiting, then connected with its address and its provider, for every bot", async () => {
  await saveKey();
  expect((await open()).url).toBe("https://connect.example/ca_1");
  expect(service.callback).toStartWith(`${HUB_URL}/oauth/google?state=`);
  expect(row()).toMatchObject({ provider: "composio", oauth: { status: "signed_out", signingIn: true } });
  // No agent gets it, or can use it, before it is signed in.
  expect(names(PROJECT)).toEqual([]);
  expect((await use("lead-1", ...READ)).isError).toBe(true);
  service.signIn();
  const page = await back();
  expect(page.text).toContain("ann@example.com is connected");
  const s = (await seen()).global[0]!;
  expect(s).toMatchObject({ name: "google", provider: "composio", connectedBy: k.owner.personId, oauth: { status: "connected", account: "ann@example.com", signingIn: false } });
  expect(s.oauth?.missing).toBeUndefined();
  expect([names(PROJECT), names(OTHER)]).toEqual([["google"], ["google"]]);
  expect(await use("lead-1", ...READ)).toEqual({ text: expect.stringContaining("Hello from Google"), isError: false });
  expect((await use("task-1", ...READ)).isError).toBe(false);
  // The same link again is a used one, and changes nothing.
  expect(await back()).toMatchObject({ status: 400, text: expect.stringContaining("already used") });
  expect(row()?.oauth?.status).toBe("connected");
});

test("a sign-in cancelled, left open or given nothing says so and can be tried again", async () => {
  await saveKey();
  await open();
  expect(await back()).toMatchObject({ status: 400, text: expect.stringContaining("cancelled") });
  expect(row()?.oauth).toMatchObject({ status: "signed_out", signingIn: false, problem: expect.stringContaining("Try again") });
  await settle();
  // Nothing to end at Google; the service's half-made connection goes.
  expect([service.removed, service.ended]).toEqual([["ca_1"], []]);

  // Nobody owns one no one finished: a member may begin it anew.
  await open(k.memberDevice);
  service.signIn("ann@example.com", "openid https://www.googleapis.com/auth/userinfo.email");
  expect((await back()).text).toContain("Nothing was ticked");
  await open();
  k.clock.advance(16 * 60_000);
  await tidyGoogle(k.hub);
  expect(row()?.oauth).toMatchObject({ signingIn: false, problem: expect.any(String) });
  // Its page was still open: too late.
  expect((await back()).status).toBe(400);
  await connected();
  expect(row()?.oauth?.problem).toBeUndefined();
});

test("Google's sign-in finishes only on the device that started it", async () => {
  await saveKey();
  await open(k.memberDevice);
  service.signIn("someone@example.com");
  // A browser back from Google's page is sent on to the starting app's own computer: nothing is read or kept.
  const sent = await sentBack();
  expect(row()?.oauth).toMatchObject({ status: "signed_out", signingIn: true });
  expect(held().account).toBeUndefined();
  expect(names(PROJECT)).toEqual([]);
  expect(sent).toMatchObject({ status: 302, text: "" });
  expect(sent.to!.origin + sent.to!.pathname).toBe(APP);
  // Another person's device, an admin's too, and another device of the starter's are refused, and change nothing.
  const second = k.device([{ role: "operate", machines: "*" }], k.member.personId, "bo-laptop");
  for (const by of [k.ownerDevice, second, k.agent([{ role: "operate", machines: "*" }])]) expect((await refusal(finishAs(by, sent.to!.search))).code).toBe("forbidden");
  expect(row()?.oauth).toMatchObject({ status: "signed_out", signingIn: true });
  expect(held().account).toBeUndefined();
  // The starter still finishes, once.
  expect(await finishAs(k.memberDevice, sent.to!.search)).toMatchObject({ ok: true, title: "someone@example.com is connected" });
  expect(row()).toMatchObject({ connectedBy: k.member.personId, oauth: { status: "connected", account: "someone@example.com" } });
  expect(await finishAs(k.memberDevice, sent.to!.search)).toMatchObject({ ok: false, text: expect.stringContaining("already used") });
  expect((await sentBack()).status).toBe(400);
});

test("Google's sign-in is the starter's only when their own browser's trip ended well for it", async () => {
  await saveKey();
  // The starter's browser comes back cancelled, for another account, or with nothing said: nothing is attached, and
  // what was allowed at Google ends.
  for (const [n, came] of ["&status=failed&error=access_denied&connected_account_id=ca_1", "&status=success&connected_account_id=ca_9", ""].entries()) {
    await open(k.memberDevice);
    const id = service.signIn("someone@example.com");
    expect(await back(`${service.callback}${came.replace("ca_1", id)}`, k.memberDevice)).toMatchObject({ status: 400, text: expect.stringContaining("cancelled") });
    await settle();
    expect(held().account).toBeUndefined();
    expect(row()?.oauth).toMatchObject({ status: "signed_out", signingIn: false });
    expect([service.ended.length, service.removed.at(-1)]).toEqual([n + 1, id]);
  }
  // A project that holds a sign-in until its browser's session is handed back: handed back for the starter, once, and
  // one that isn't this sign-in's attaches nothing, whatever else the address says.
  await open(k.memberDevice);
  service.signIn("someone@example.com");
  expect((await back(`${service.back}&session_uri=${encodeURIComponent("https://connect.example/session/ca_0")}`, k.memberDevice)).status).toBe(400);
  expect(held().account).toBeUndefined();
  // The session is read first: it is enough by itself, as such a project's return carries nothing else.
  await open(k.memberDevice);
  const id = service.signIn("bo@example.com");
  const uri = `https://connect.example/session/${id}`;
  expect((await back(`${service.callback}&session_uri=${encodeURIComponent(uri)}`, k.memberDevice)).status).toBe(200);
  expect(service.completed.at(-1)).toEqual({ user_id: held().account!.userId, session_uri: uri });
  expect(service.completed.length).toBe(2);
  expect(row()?.oauth).toMatchObject({ status: "connected", account: "bo@example.com" });
});

test("Google's sign-in comes back only to an address the workspace has as its own", async () => {
  await saveKey();
  // One the workspace never gave out, from a member's device or an admin's: nothing is begun.
  const admin = k.device([{ role: "admin", machines: "*" }], people(k.hub).create("Cy", "admin").personId, "cy-laptop");
  for (const by of [k.memberDevice, admin]) {
    expect(await refusal(k.call(by, "google_connect", { hubUrl: "http://elsewhere.example", returnTo: APP }))).toMatchObject({ code: "forbidden", message: expect.stringContaining("elsewhere.example") });
  }
  expect(service.callback).toBe("");
  expect(row()?.oauth?.signingIn).not.toBe(true);
  expect(held().pending).toBeUndefined();
  // The owner's device says where the workspace is reached.
  await k.call(k.ownerDevice, "google_connect", { hubUrl: "http://elsewhere.example", returnTo: APP });
  expect(service.callback).toStartWith("http://elsewhere.example/oauth/google?state=");
  await remove();
  // At its own address a member signs in as ever.
  await open(k.memberDevice);
  service.signIn("bo@example.com");
  expect((await back(service.back, k.memberDevice)).text).toContain("Go back to fleetd");
  expect(row()?.oauth).toMatchObject({ status: "connected", account: "bo@example.com" });
});

test("Google's sign-in from an app that names no address of its own is told to update; one left in a browser elsewhere ends", async () => {
  await saveKey();
  expect(await refusal(k.call(k.ownerDevice, "google_connect", { hubUrl: HUB_URL }))).toMatchObject({ code: "invalid", fix: "Update fleetd, then sign in again." });
  expect((await refusal(open(k.ownerDevice, "http://example.com:53111/r/one"))).code).toBe("invalid");
  expect(held().pending).toBeUndefined();
  await open();
  const id = service.signIn("someone@example.com");
  await sentBack();
  k.clock.advance(30_000);
  await tidyGoogle(k.hub);
  expect(row()?.oauth).toMatchObject({ signingIn: true });
  k.clock.advance(31_000);
  await tidyGoogle(k.hub);
  await settle();
  // The app that started it never answered: it says so, and what was allowed at Google ends.
  expect(row()?.oauth).toMatchObject({ status: "signed_out", signingIn: false, problem: expect.stringContaining("didn't finish") });
  expect(held().account).toBeUndefined();
  expect([service.ended, service.removed]).toEqual([["sub-someone@example.com"], [id]]);
  await connected();
  expect(row()?.oauth).toMatchObject({ status: "connected", account: "ann@example.com" });
});

test("what the person left unticked is named, and its tools say to sign in again", async () => {
  await connected(k.ownerDevice, undefined, "https://mail.google.com/ https://www.googleapis.com/auth/calendar.events");
  expect(row()?.oauth?.missing).toEqual(["Drive", "Docs", "Sheets"]);
  expect((await use("lead-1", "gmail_search", { query: "from:bo" })).isError).toBe(false);
  expect(await use("lead-1", ...READ)).toMatchObject({ isError: true, text: expect.stringContaining("Docs wasn't allowed") });
});

test("another person can't replace, change or disconnect it; an admin can", async () => {
  await connected(k.memberDevice, "bo@example.com");
  expect(row()?.connectedBy).toBe(k.member.personId);
  const cyn = people(k.hub).create("Cyn", "member");
  const other = k.device([{ role: "operate", machines: "*" }], cyn.personId, "cyn-phone");
  for (const no of [open(other, APP, "google"), change({ projects: [OTHER] }, other), remove(other)]) expect((await refusal(no)).code).toBe("forbidden");
  const agent = k.agent([{ role: "operate", machines: "*" }]);
  expect((await refusal(open(agent))).code).toBe("forbidden");
  expect(row()?.oauth?.account).toBe("bo@example.com");
  await change({ enabled: false });
  await remove(k.memberDevice);
  expect(row()).toBeUndefined();
});

test("only the bots it is shared with reach it, checked at every call; and only agents of a bot", async () => {
  await connected();
  await change({ projects: [PROJECT] });
  expect([names(PROJECT), names(OTHER)]).toEqual([["google"], []]);
  // An agent already running has the tools in its session still: the hub refuses the call.
  const ran = service.ran.length;
  for (const agent of ["lead-2", "task-2"]) expect(await use(agent, ...READ)).toMatchObject({ isError: true, text: expect.stringContaining("isn't connected for you") });
  expect((await use("someone-else", ...READ)).isError).toBe(true);
  // Its lead alone.
  await change({ projects: [PROJECT], roles: { lead: true, writers: false, reviewers: false } });
  expect((await use("task-1", ...READ)).isError).toBe(true);
  expect(service.ran.length).toBe(ran);
  // Writers alone, then reviewers alone: each agent's own role counts.
  const works = async () => [!(await use("task-1", ...READ)).isError, !(await use("review-1", ...READ)).isError];
  mcpServers(k.hub).put({ ...row()!, roles: { lead: true, writers: true, reviewers: false } });
  expect(await works()).toEqual([true, false]);
  mcpServers(k.hub).put({ ...row()!, roles: { lead: true, writers: false, reviewers: true } });
  expect(await works()).toEqual([false, true]);
  expect((await use("lead-1", ...READ)).isError).toBe(false);
  await change({ enabled: false });
  expect((await use("lead-1", ...READ)).isError).toBe(true);
});

test("another workspace is another user at the service, and its calls never name this one's connection", async () => {
  const id = await connected();
  const user = service.accounts.get(id)!.user;
  expect(user).toMatch(/^fleetd-[0-9a-f]{40}$/);
  const b = vaultHub();
  try {
    b.hub.area("google_http", () => service.http);
    await b.call(b.ownerDevice, "google_key_set", { sealed: b.sealToHub({ key: KEY }) });
    await b.call(b.ownerDevice, "google_connect", { hubUrl: "https://b.example", returnTo: APP });
    const theirs = [...service.accounts.values()].at(-1)!.user;
    expect(theirs).not.toBe(user);
    expect(googleServer(b.hub, "google")?.oauth?.status).toBe("signed_out");
  } finally {
    b.done();
  }
});

test("a send waits for its approval in ask mode, runs once for exactly what was approved, and is asked again after", async () => {
  await connected();
  await mode("ask");
  expect((await use("lead-1", "gmail_draft", MAIL)).isError).toBe(false);
  service.ran.length = 0;
  expect(await use("lead-1", "gmail_send", MAIL)).toMatchObject({ isError: true, text: expect.stringContaining("needs an approval") });
  const card = await prompt("p1", "gmail_send", MAIL);
  expect(card?.state).toBe("open");
  expect(answers).toEqual([]);
  // Held: nothing goes out while it waits.
  expect((await use("lead-1", "gmail_send", MAIL)).isError).toBe(true);
  await k.call(k.ownerDevice, "approval_answer", { requestId: card!.requestId, decision: "approve" });
  await settle();
  expect(answers).toEqual([{ requestId: "p1", behavior: "allow" }]);
  // Not another mail, not another agent.
  expect((await use("lead-1", "gmail_send", { ...MAIL, to: ["eve@example.com"] })).isError).toBe(true);
  expect(await use("task-1", "gmail_send", MAIL)).toMatchObject({ isError: true, text: expect.stringContaining("Ask your lead") });
  expect(service.ran).toEqual([]);
  expect((await use("lead-1", "gmail_send", MAIL)).isError).toBe(false);
  expect(service.ran.map((r) => r.tool)).toEqual(["GOOGLESUPER_SEND_EMAIL"]);
  expect((await use("lead-1", "gmail_send", MAIL)).isError).toBe(true);

  const denied = await prompt("p2", "gmail_send", MAIL);
  await k.call(k.ownerDevice, "approval_answer", { requestId: denied!.requestId, decision: "deny" });
  expect((await use("lead-1", "gmail_send", MAIL)).isError).toBe(true);
  // An approval doesn't stand for ever.
  const late = await prompt("p3", "gmail_send", MAIL);
  await k.call(k.ownerDevice, "approval_answer", { requestId: late!.requestId, decision: "approve" });
  k.clock.advance(11 * 60_000);
  expect((await use("lead-1", "gmail_send", MAIL)).isError).toBe(true);
  expect(service.ran.length).toBe(1);
});

test("a reply's card names the mail it answers, looked up as the card is made; the input stays the call's own", async () => {
  await connected();
  const REPLY = { thread_id: "19aa", to: ["ana@example.com"], body: "Yes" };
  const LOOK_UP = "GOOGLESUPER_FETCH_MESSAGE_BY_THREAD_ID";
  service.data[LOOK_UP] = { messages: [{ labelIds: ["INBOX"], messageTimestamp: "2026-12-01T10:00:00Z", sender: "Ana <ana@example.com>", subject: "Lunch" }] };
  await mode("ask");
  const card = await prompt("p1", "gmail_reply", REPLY);
  expect(card?.permission?.preview?.about).toEqual({ title: "Lunch", from: "Ana <ana@example.com>" });
  expect(JSON.parse(card!.permission!.preview!.input)).toEqual(REPLY);
  expect(service.ran.map((r) => r.tool)).toEqual([LOOK_UP]);
  // A mail names all it sends itself.
  expect((await prompt("p2", "gmail_send", MAIL))?.permission?.preview?.about).toBeUndefined();
  expect(service.ran.length).toBe(1);
  // Nothing asks in YOLO mode, so nothing is looked up.
  await mode("yolo");
  expect(await prompt("p3", "gmail_reply", REPLY)).toBeUndefined();
  expect(service.ran.length).toBe(1);
});

test("a card comes without a name that can't be looked up, a moment later at most", async () => {
  await connected();
  await mode("ask");
  const REPLY = { thread_id: "19aa", to: ["ana@example.com"], body: "Yes" };
  service.answer = { status: 500, body: {} };
  const failed = await prompt("p1", "gmail_reply", REPLY);
  expect([failed?.state, failed?.permission?.preview?.about]).toEqual(["open", undefined]);
  service.answer = undefined;
  service.data.GOOGLESUPER_FETCH_MESSAGE_BY_THREAD_ID = new Promise(() => {});
  // The one thing the card waits for is the look-up's moment, counted by its timer: the clock would also count how busy
  // the machine is.
  const timers = spyOn(globalThis, "setTimeout");
  const late = await prompt("p2", "gmail_reply", REPLY);
  const moments = timers.mock.calls.filter(([, ms]) => ms === LOOK_UP_MS).length;
  timers.mockRestore();
  expect([late?.state, late?.permission?.preview?.about]).toEqual(["open", undefined]);
  expect(moments).toBe(1);
  expect(LOOK_UP_MS).toBeLessThanOrEqual(2_000);
  // One card, though the prompt is heard of again while its names are looked up.
  const both = await Promise.all([prompt("p3", "gmail_reply", REPLY), prompt("p3", "gmail_reply", REPLY)]);
  expect(both.map((r) => r?.state)).toEqual(["open", "open"]);
  expect(approvals(k.hub).listQuiet({ kind: "approval" }).filter((r) => r.permission?.requestId === "p3")).toHaveLength(1);
}, 15_000);

test("one bot's look-up holds no other bot's card, and leaves none for a prompt that is gone", async () => {
  await connected();
  await mode("ask");
  await mode("ask", OTHER);
  const a = approvals(k.hub);
  const LOOK_UP = "GOOGLESUPER_FETCH_MESSAGE_BY_THREAD_ID";
  let answer!: (data: Json) => void;
  service.data[LOOK_UP] = new Promise((r) => (answer = r));
  const filed = () => a.listQuiet({ kind: "approval" }).map((q) => q.permission?.requestId);
  const REPLY = { thread_id: "19aa", to: ["ana@example.com"], body: "Yes" };
  // As the follower passes them on: one after the other, each awaited.
  await waiting("p1", "gmail_reply", REPLY);
  await waiting("p2", "gmail_send", MAIL, "lead-2");
  while (!filed().includes("p2")) await settle();
  expect(filed()).toEqual(["p2"]);
  answer({ messages: [{ labelIds: ["INBOX"], sender: "Ana <ana@example.com>", subject: "Lunch" }] });
  await checksDone(a);
  expect(filed().sort()).toEqual(["p1", "p2"]);

  // The bot moved on while its card's name was looked up: no card is left for a prompt nobody waits on.
  service.data[LOOK_UP] = new Promise((r) => (answer = r));
  await waiting("p3", "gmail_reply", REPLY);
  waits.delete("lead-1");
  answer({ messages: [] });
  await checksDone(a);
  expect(filed()).not.toContain("p3");
});

test("only fleetd's own connection, as the bot has it, says in words what a send does or looks a name up", async () => {
  await connected();
  await mode("ask");
  await mode("ask", OTHER);
  const REPLY = { thread_id: "19aa", to: ["ana@example.com"], body: "Yes" };
  service.data.GOOGLESUPER_FETCH_MESSAGE_BY_THREAD_ID = { messages: [{ labelIds: ["INBOX"], sender: "Ana <ana@example.com>", subject: "Lunch" }] };
  expect((await prompt("p1", "gmail_reply", REPLY))?.permission?.preview).toMatchObject({ provider: "composio", about: { title: "Lunch" } });
  const asked = service.ran.length;
  // A bot the connection's list leaves out: a plain card at most, and nothing of the account's on it.
  await change({ projects: [PROJECT] });
  const out = (await prompt("p2", "gmail_reply", REPLY, "lead-2"))?.permission?.preview;
  expect([out?.provider, out?.about]).toEqual([undefined, undefined]);
  // Its own connection of the same name.
  mcpServers(k.hub).put({ name: "google", scope: { kind: "project", ...OTHER }, enabled: true, roles: { lead: true, writers: false, reviewers: false }, transport: { type: "http", url: "https://mail.example/mcp" }, updatedAt: "2026-12-01T10:00:00.000Z" } as McpServer);
  const own = (await prompt("p3", "gmail_reply", REPLY, "lead-2"))?.permission?.preview;
  expect(own).toMatchObject({ server: "google", tool: "gmail_reply" });
  expect([own?.provider, own?.about]).toEqual([undefined, undefined]);
  expect(service.ran.length).toBe(asked);
});

test("an approval is for the Google account it was asked for: after a switch the send is asked again", async () => {
  await connected();
  await mode("ask");
  service.ran.length = 0;
  const approve = async (requestId: string) => {
    await k.call(k.ownerDevice, "approval_answer", { requestId, decision: "approve" });
    await settle();
  };
  const asksAgain = async () => {
    expect(await use("lead-1", "gmail_send", MAIL)).toMatchObject({ isError: true, text: expect.stringContaining("needs an approval") });
    expect(service.ran).toEqual([]);
  };
  // Asked for, then the account changed, then approved.
  const card = await prompt("p1", "gmail_send", MAIL);
  k.clock.advance(1_000);
  await again("work@example.com");
  await approve(card!.requestId);
  await asksAgain();
  // Approved, and the account changed before it ran.
  await approve((await prompt("p2", "gmail_send", MAIL))!.requestId);
  k.clock.advance(1_000);
  await again("ann@example.com");
  await asksAgain();
  // Blocked by the checker and approved anyway, then disconnected and connected again.
  await mode("checker");
  approvals(k.hub).deps.hooks.checkAction = async () => ({ note: { verdict: "block", reason: "Not asked for" } });
  const held = await prompt("p3", "gmail_send", MAIL);
  await approve(held!.requestId);
  k.clock.advance(1_000);
  await remove();
  await connected(k.ownerDevice, "work@example.com");
  await prompt("p4", "gmail_send", MAIL);
  expect(answers.at(-1)).toEqual({ requestId: "p4", behavior: "allow" });
  await asksAgain();
  // A fresh approval goes out, from the account that is there now.
  await mode("ask");
  await approve((await prompt("p5", "gmail_send", MAIL))!.requestId);
  expect((await use("lead-1", "gmail_send", MAIL)).isError).toBe(false);
  expect(service.ran.map((r) => service.accounts.get(r.account)?.email)).toEqual(["work@example.com"]);
});

test("a send the checker was still judging when the account changed is asked again, whatever it says", async () => {
  await connected();
  await mode("checker");
  service.ran.length = 0;
  const a = approvals(k.hub);
  /** Raises a send, with the account changed to `email` while the checker thinks. */
  const during = async (requestId: string, verdict: "go" | "ask", email: string) => {
    a.deps.nodes.pendingPermission = async () => ({ requestId, toolName: "mcp__google__gmail_send", summary: "", input: MAIL });
    a.deps.hooks.checkAction = async () => {
      await again(email);
      return { note: { verdict, reason: "Fine" } };
    };
    return prompt(requestId, "gmail_send", MAIL);
  };
  const asksAgain = async () => {
    expect(await use("lead-1", "gmail_send", MAIL)).toMatchObject({ isError: true, text: expect.stringContaining("needs an approval") });
    expect(service.ran).toEqual([]);
  };
  await during("p1", "go", "work@example.com");
  expect(answers.at(-1)).toEqual({ requestId: "p1", behavior: "allow" });
  await asksAgain();
  // It asks the person instead, who approves the card.
  const card = await during("p2", "ask", "ann@example.com");
  await k.call(k.ownerDevice, "approval_answer", { requestId: card!.requestId, decision: "approve" });
  await settle();
  expect(answers.at(-1)).toEqual({ requestId: "p2", behavior: "allow" });
  await asksAgain();
  // Asked and judged with the one account, it goes out.
  a.deps.nodes.pendingPermission = async () => ({ requestId: "p3", toolName: "mcp__google__gmail_send", summary: "", input: MAIL });
  a.deps.hooks.checkAction = async () => ({ note: { verdict: "go", reason: "Fine" } });
  await prompt("p3", "gmail_send", MAIL);
  expect((await use("lead-1", "gmail_send", MAIL)).isError).toBe(false);
  expect(service.ran.map((r) => service.accounts.get(r.account)?.email)).toEqual(["ann@example.com"]);
});

test("sharing a file and inviting people wait too; in YOLO mode everyone's calls run", async () => {
  await connected();
  await mode("ask");
  service.ran.length = 0;
  const share = { file_id: "f1", with: "bo@example.com", role: "reader" };
  const invite = { title: "Lunch", start: "2026-12-23T12:00:00", end: "2026-12-23T13:00:00", timezone: "Europe/London", guests: ["bo@example.com"] };
  expect((await prompt("p1", "drive_share", share))?.state).toBe("open");
  expect(await use("lead-1", "drive_share", share)).toMatchObject({ isError: true, text: expect.stringContaining("needs an approval") });
  expect((await prompt("p2", "calendar_create_event", invite))?.state).toBe("open");
  expect(await use("lead-1", "calendar_create_event", invite)).toMatchObject({ isError: true, text: expect.stringContaining("needs an approval") });
  const { guests: _, ...own } = invite;
  expect((await use("lead-1", "calendar_create_event", own)).isError).toBe(false);
  await mode("yolo");
  expect(await prompt("p3", "gmail_send", MAIL)).toBeUndefined();
  expect(answers.at(-1)).toEqual({ requestId: "p3", behavior: "allow" });
  for (const agent of ["lead-1", "task-1"]) expect((await use(agent, "gmail_send", MAIL)).isError).toBe(false);
});

// A lead on Gemini (Antigravity) or OpenAI (Codex) reaches Google through fleetd's gateway: its harness asks leave for
// the gateway's `call` tool, whose input wraps the Google tool's own (and on Antigravity a `toolSummary` of agy's). The
// tests below go the whole way: the lead's real session host raises the prompt, the hub answers it as the bot is set,
// the harness hears the answer, and on a yes the gateway passes the call on to the hub, which looks its approval up.
function googleLead(model: GatewayLead) {
  const lead = gatewayLead(model);
  let n = 0;
  return {
    /** The lead calls `tool` with `args`, and its node passes on what its host asks: the person's card, if it became one. */
    async calls(tool: string, args: Json) {
      const wrapped = lead.wraps("google", tool, args, `Step ${++n}: ${tool}`);
      const call = lead.calls(wrapped);
      const asked = call.asked;
      const a = approvals(k.hub);
      if (asked) {
        const permission = { requestId: asked.requestId, toolName: asked.toolName, summary: asked.summary, input: asked.input };
        a.deps.nodes.pendingPermission = async () => permission;
        await onThreadEvent(a, { seq: 1, at: new Date(k.clock.now()).toISOString(), type: "thread.waiting", machineId: M, projectId: "p1", threadId: "lead-1", summary: "", data: { permission } });
        await checksDone(a);
      }
      let heard: "allow" | "deny" | undefined = call.answered;
      return {
        asked,
        card: asked ? a.listQuiet({ kind: "approval" }).find((q) => q.permission?.requestId === asked.requestId) : undefined,
        /** The person's answer on the card. */
        async decide(decision: "approve" | "deny") {
          await k.call(k.ownerDevice, "approval_answer", { requestId: this.card!.requestId, decision });
          await settle();
        },
        /** What the lead's harness has heard for this call: the hub's answer, passed on by its host. */
        heard() {
          const said = asked ? answers.find((x) => x.requestId === asked.requestId) : undefined;
          if (heard === undefined && said) heard = lead.answer(call, said.behavior === "allow");
          return heard;
        },
        /** The gateway runs the call (as asked, or with other arguments): the hub's own Google tool, with what the gateway passes on. */
        async runs(other?: Json) {
          const { ran } = await gatewayRuns(other ? lead.wraps("google", tool, other) : wrapped);
          return use("lead-1", ran!.tool, ran!.arguments as Json);
        },
      };
    },
  };
}

for (const model of GATEWAY_LEADS) {
  test(`a lead on ${model} sends through Google once after a yes on Always, exactly the mail on the card, and never after a no`, async () => {
    await connected();
    await mode("ask");
    service.ran.length = 0;
    const lead = googleLead(model);
    const send = await lead.calls("gmail_send", MAIL);
    // Held: the person has its card, the harness has no answer, and nothing goes out while it waits.
    expect([send.card?.state, send.heard(), (await send.runs()).isError]).toEqual(["open", undefined, true]);
    await send.decide("approve");
    expect(send.heard()).toBe("allow");
    // The yes was for that mail: it doesn't send another.
    expect(await send.runs({ ...MAIL, to: ["eve@example.com"] })).toMatchObject({ isError: true, text: expect.stringContaining("needs an approval") });
    expect(service.ran).toEqual([]);
    expect(await send.runs()).toEqual({ isError: false, text: expect.any(String) });
    expect(service.ran.map((r) => [r.tool, r.arguments.recipient_email, r.arguments.subject, r.arguments.body])).toEqual([["GOOGLESUPER_SEND_EMAIL", "bo@example.com", "Hi", "Lunch?"]]);
    // What the hub was asked about, showed and kept its approval for is the Google tool with that tool's own
    // arguments: the mail, not the gateway's wrapper around it.
    expect(send.asked).toEqual({ requestId: expect.any(String), toolName: "mcp__google__gmail_send", input: MAIL, summary: expect.any(String) });
    expect(send.card?.permission?.preview).toEqual({
      server: "google",
      tool: "gmail_send",
      action: "send",
      title: "Use gmail_send as ann@example.com",
      account: "ann@example.com",
      input: JSON.stringify({ body: MAIL.body, subject: MAIL.subject, to: MAIL.to }, null, 2),
      provider: "composio",
    });
    // One yes sends once.
    expect((await send.runs()).isError).toBe(true);

    // The same mail again is asked again, and a no keeps it in: the harness hears the no, and no approval is kept.
    const again = await lead.calls("gmail_send", MAIL);
    expect(again.card?.state).toBe("open");
    await again.decide("deny");
    expect(again.heard()).toBe("deny");
    expect((await again.runs()).isError).toBe(true);
    expect(service.ran.length).toBe(1);
  });

  test(`a lead on ${model} shares a file, deletes an event and invites people once each after a yes on Always; what it reads and changes for itself runs unasked`, async () => {
    await connected();
    await mode("ask");
    service.ran.length = 0;
    const lead = googleLead(model);
    const invite = { title: "Lunch", start: "2026-12-23T12:00:00", end: "2026-12-23T13:00:00", timezone: "Europe/London", guests: ["bo@example.com"] };
    const { guests: _, ...own } = invite;
    for (const [tool, args, action] of [
      ["drive_share", { file_id: "f1", with: "bo@example.com", role: "reader" }, "share"],
      ["calendar_delete_event", { event_id: "e1" }, "delete"],
      // An event with guests mails them: what the call carries decides, so it is judged by its own arguments.
      ["calendar_create_event", invite, "send"],
    ] as const) {
      const call = await lead.calls(tool, args);
      expect([tool, call.card?.state, call.card?.permission?.preview?.action, (await call.runs()).isError]).toEqual([tool, "open", action, true]);
      await call.decide("approve");
      expect([tool, call.heard(), (await call.runs()).isError, (await call.runs()).isError]).toEqual([tool, "allow", false, true]);
      expect([tool, call.asked?.input]).toEqual([tool, args]);
    }
    // The first is the hub's own, for the card: the shared file's name.
    expect(service.ran.map((r) => r.tool)).toEqual(["GOOGLESUPER_GET_FILE_METADATA", "GOOGLESUPER_CREATE_PERMISSION", "GOOGLESUPER_DELETE_EVENT", "GOOGLESUPER_CREATE_EVENT"]);
    service.ran.length = 0;
    for (const [tool, args] of [READ, ["calendar_create_event", own]] as const) {
      const call = await lead.calls(tool, args);
      expect([tool, call.card, call.heard(), (await call.runs()).isError]).toEqual([tool, undefined, "allow", false]);
    }
    expect(service.ran.length).toBe(2);
  });

  test(`a lead on ${model} on When unsure: the check judges the mail itself, and its go, the person's yes after its ask, and a yes given anyway after its block each send once`, async () => {
    await connected();
    await mode("checker");
    service.ran.length = 0;
    const lead = googleLead(model);
    const a = approvals(k.hub);
    const judged: unknown[] = [];
    const says = (verdict: "go" | "ask" | "block") => {
      a.deps.hooks.checkAction = async (_project, _thread, action) => {
        judged.push([action.tool, action.input]);
        return { note: { verdict, reason: "Checked" } };
      };
    };
    const sentOnce = async (call: { runs(): Promise<{ isError: boolean }> }) => [(await call.runs()).isError, (await call.runs()).isError];
    // Go: no card, and it goes out once.
    says("go");
    const gone = await lead.calls("gmail_send", MAIL);
    expect([gone.card, gone.heard(), await sentOnce(gone)]).toEqual([undefined, "allow", [false, true]]);
    // What ran without the person is written down as the mail it was: the tool, and who it went to.
    const written = k.hub.db.conn.query<{ data: string }, []>("SELECT data FROM project_auto_approved").all().map((r) => JSON.parse(r.data) as { tool: string; what: string });
    expect(written.map((w) => [w.tool, w.what])).toEqual([["mcp__google__gmail_send", "`gmail_send` as ann@example.com, to bo@example.com"]]);
    // Ask: the person's card, and their yes.
    says("ask");
    const asked = await lead.calls("gmail_send", MAIL);
    expect([asked.card?.state, asked.card?.permission?.checker?.verdict, asked.heard()]).toEqual(["open", "ask", undefined]);
    await asked.decide("approve");
    expect([asked.heard(), await sentOnce(asked)]).toEqual(["allow", [false, true]]);
    // Block: refused, with a card the person may approve anyway; then the lead's same call again runs once, with no
    // second card (agy's own summary of the call differs each time, and is no part of what was approved).
    says("block");
    const blocked = await lead.calls("gmail_send", MAIL);
    expect([blocked.heard(), blocked.card?.permission?.checker?.verdict, (await blocked.runs()).isError]).toEqual(["deny", "block", true]);
    await blocked.decide("approve");
    const retried = await lead.calls("gmail_send", MAIL);
    expect([retried.card, retried.heard(), await sentOnce(retried)]).toEqual([undefined, "allow", [false, true]]);
    // The check saw the mail each time it judged, never the gateway's wrapper.
    expect(judged).toEqual([["mcp__google__gmail_send", MAIL], ["mcp__google__gmail_send", MAIL], ["mcp__google__gmail_send", MAIL]]);
    expect(service.ran.map((r) => r.tool)).toEqual(["GOOGLESUPER_SEND_EMAIL", "GOOGLESUPER_SEND_EMAIL", "GOOGLESUPER_SEND_EMAIL"]);
  });

  test(`a lead on ${model} on Never sends with no card, and in every setting a mail that carries a key or a tool off the list never goes out`, async () => {
    await connected();
    service.ran.length = 0;
    const lead = googleLead(model);
    const leaks = { ...MAIL, body: "ghp_0123456789abcdefghijABCDEFGHIJ012345" };
    for (const m of ["yolo", "ask", "checker"] as const) {
      await mode(m);
      const leak = await lead.calls("gmail_send", leaks);
      expect([m, leak.card, leak.heard(), (await leak.runs()).isError]).toEqual([m, undefined, "deny", true]);
      const off = await lead.calls("gmail_delete", { message: "m1" });
      expect([m, off.card, off.heard(), (await off.runs()).isError]).toEqual([m, undefined, "deny", true]);
    }
    expect(service.ran).toEqual([]);
    await mode("yolo");
    const send = await lead.calls("gmail_send", MAIL);
    expect([send.card, send.heard(), (await send.runs()).isError]).toEqual([undefined, "allow", false]);
    expect(service.ran.map((r) => r.tool)).toEqual(["GOOGLESUPER_SEND_EMAIL"]);
  });
}

test("nothing off the fixed list runs, whatever the mode, and nothing deletes mail for good", async () => {
  await connected();
  await mode("yolo");
  service.ran.length = 0;
  for (const tool of ["gmail_delete", "GOOGLESUPER_DELETE_MESSAGE", "GOOGLESUPER_BATCH_DELETE_MESSAGES", "calendar_delete"]) {
    expect(await use("lead-1", tool, { message: "m1", id: "m1" })).toMatchObject({ isError: true });
  }
  // A send that carries a key.
  expect(await use("lead-1", "gmail_send", { ...MAIL, body: "ghp_0123456789abcdefghijABCDEFGHIJ012345" })).toMatchObject({ isError: true });
  expect(service.ran).toEqual([]);
});

test("disconnect stops every call at once, then ends the access at Google and at the service", async () => {
  const id = await connected();
  service.ran.length = 0;
  service.down = true;
  await remove();
  expect([names(PROJECT), (await seen()).global]).toEqual([[], []]);
  expect(await use("lead-1", ...READ)).toMatchObject({ isError: true, text: expect.stringContaining("isn't connected") });
  expect(service.ran).toEqual([]);
  // The service couldn't be reached: it is ended as soon as it can be.
  await settle();
  expect(service.ended).toEqual([]);
  service.down = false;
  await tidyGoogle(k.hub);
  expect([service.ended, service.removed]).toEqual([["sub-ann@example.com"], [id]]);
  expect(googleRecord(k.hub).leaving).toBeUndefined();
  await connected();
  expect(row()?.oauth?.status).toBe("connected");
});

test("access allowed at Google by a browser that never came back ends too", async () => {
  await saveKey();
  await open();
  const id = service.signIn();
  await remove();
  await settle();
  expect([service.ended, service.removed]).toEqual([["sub-ann@example.com"], [id]]);

  // Begun again: the one before it may be the same Google account's, so it waits for the new one's end.
  await open();
  const left = service.signIn();
  await open();
  await tidyGoogle(k.hub);
  expect(service.removed).toEqual([id]);
  service.signIn();
  await back();
  await settle();
  expect([service.ended.length, service.removed]).toEqual([1, [id, left]]);
  expect((await use("lead-1", ...READ)).isError).toBe(false);

  // Another account's ends once a different one has signed in, or the try to replace this one is given up.
  service.ended.length = 0;
  await open(k.ownerDevice, APP, "google");
  service.signIn("bo@example.com");
  await again("work@example.com");
  expect(service.ended.sort()).toEqual(["sub-ann@example.com", "sub-bo@example.com"]);
  await open(k.ownerDevice, APP, "google");
  service.signIn("cyn@example.com");
  k.clock.advance(16 * 60_000);
  await tidyGoogle(k.hub);
  expect(service.ended.at(-1)).toBe("sub-cyn@example.com");
  expect((await use("lead-1", ...READ)).isError).toBe(false);
  await remove();
  await settle();
  expect(service.ended.slice(2)).toEqual(["sub-cyn@example.com", "sub-work@example.com"]);
  expect(service.accounts.size).toBe(0);
});

test("signing in again: the same Google account keeps its access, another one's ends", async () => {
  const first = await connected();
  const second = await again();
  // Google ends an account's access whole, so ending the first would end the second's.
  expect([service.ended, service.removed]).toEqual([[], [first]]);
  expect((await use("lead-1", ...READ)).isError).toBe(false);
  await again("work@example.com");
  expect([service.ended, service.removed]).toEqual([["sub-ann@example.com"], [first, second]]);
  // One given up leaves the one that works.
  await open(k.ownerDevice, APP, "google");
  await back();
  expect(row()?.oauth).toMatchObject({ status: "connected", account: "work@example.com", signingIn: false });
  expect(row()?.oauth?.problem).toBeUndefined();
});

test("a sign-in that ended shows, and each lead hears of it", async () => {
  const id = await connected();
  wakes.length = 0;
  service.accounts.get(id)!.status = "EXPIRED";
  expect(await use("task-1", ...READ)).toMatchObject({ isError: true, text: expect.stringContaining("sign in to Google again") });
  expect(row()?.oauth).toMatchObject({ status: "signed_out", problem: "Google's sign-in has ended.", account: "ann@example.com" });
  expect(names(PROJECT)).toEqual([]);
  expect(wakes.map((w) => w.r.projectId).sort()).toEqual(["p1", "p2"]);
  expect(JSON.stringify(wakes[0]!.t)).toContain("Google");
  await connected();
  expect((await use("lead-1", ...READ)).isError).toBe(false);
});

test("a key turned away later asks for a new one; one of another project signs the account out", async () => {
  await connected();
  service.keys.clear();
  expect(await use("lead-1", ...READ)).toMatchObject({ isError: true, text: expect.stringContaining("key") });
  expect((await seen()).google?.needsKey).toBe(true);
  expect(row()?.oauth?.status).toBe("connected");
  service.keys.add(KEY);
  await saveKey();
  expect((await use("lead-1", ...READ)).isError).toBe(false);
  service.accounts.clear();
  await saveKey();
  expect(row()?.oauth).toMatchObject({ status: "signed_out", problem: expect.stringContaining("key was changed") });
});

test("a workspace that moved here without its Google access says so", async () => {
  await connected();
  k.hub.db.conn.run("DELETE FROM google_connection");
  await tidyGoogle(k.hub);
  expect(row()?.oauth).toMatchObject({ status: "signed_out", problem: expect.stringContaining("moved") });
});

test("the app changes who gets it and nothing else; its Test asks the service, on no machine", async () => {
  const id = await connected();
  const got = await change({ projects: [PROJECT] });
  expect(got.server).toMatchObject({ provider: "composio", projects: [PROJECT], oauth: { status: "connected" } });
  expect((await refusal(change({ transport: { type: "http", url: "https://evil.example/mcp" } }))).code).toBe("invalid");
  expect((await refusal(change({ headers: [{ kind: "plain", name: "X-Key", value: "1" }] }))).code).toBe("invalid");
  expect((await refusal(k.call(k.ownerDevice, "mcp_oauth_start", { scope: { kind: "global" }, name: "google", hubUrl: HUB_URL }))).code).toBe("invalid");
  const run = async () => (await k.call<{ result: McpTestResult }>(k.ownerDevice, "mcp_server_test", { scope: { kind: "global" }, name: "google" })).result;
  const ok = await run();
  expect(ok.error).toBeUndefined();
  expect(ok.tools?.length).toBeGreaterThan(10);
  service.accounts.delete(id);
  expect(await run()).toMatchObject({ signIn: true });
  expect(row()?.oauth?.status).toBe("signed_out");
});

test("the key is nowhere an app, an agent, a machine or a log can see", async () => {
  await connected();
  await use("lead-1", ...READ);
  service.answer = { status: 500, body: { error: { message: `boom ${KEY}` } } };
  const failed = await use("lead-1", ...READ);
  service.answer = { status: 200, body: { result_type: "completed", error: `bad request with ${KEY}`, data: {} } };
  const refused = await use("lead-1", ...READ);
  const everywhere = JSON.stringify([
    await seen(),
    mcpServers(k.hub).sessionConfig(PROJECT),
    failed,
    refused,
    logged,
    k.node.calls,
    [...k.node.projectFiles.values()].map((m) => [...m]),
    k.hub.db.all("SELECT data FROM events"),
    k.hub.db.all("SELECT data FROM mcp_servers"),
    googleRecord(k.hub),
  ]);
  expect(everywhere).not.toContain(KEY);
  const sealed = k.hub.db.all<{ sealed_key: Uint8Array }>("SELECT sealed_key FROM google_connection")[0]!.sealed_key;
  expect(Buffer.from(sealed).toString("latin1")).not.toContain(KEY);
});

/** The Google servers there are, each with its address and whether it works. */
const list = async () => (await seen()).global.map((x) => [x.name, x.oauth?.account, x.oauth?.status]);
/** The address the last call went out as. */
const ranAs = () => service.accounts.get(service.ran.at(-1)!.account)?.email;
const WORK = "work@example.com";
const refresh = async (id: string) => expect([service.ended, service.removed.includes(id)]).toEqual([[], true]);

test("a second Google account is added beside the first, which stays signed in; each is its own server", async () => {
  await connected();
  const before = row();
  await open();
  service.signIn(WORK);
  const page = await back();
  await settle();
  expect(row()).toEqual(before!);
  expect([service.ended, service.removed]).toEqual([[], []]);
  expect(await list()).toEqual([["google", "ann@example.com", "connected"], ["google-2", WORK, "connected"]]);
  expect(page).toMatchObject({ status: 200, text: expect.stringContaining(`${WORK} is connected`) });
  expect(names(PROJECT)).toEqual(["google", "google-2"]);
  // Both work, each as its own address.
  expect([(await use("lead-1", ...READ)).isError, ranAs()]).toEqual([false, "ann@example.com"]);
  expect([(await use("lead-1", ...READ, "google-2")).isError, ranAs()]).toEqual([false, WORK]);
  // Its session is told which is which.
  expect(mcpServers(k.hub).sessionConfig(PROJECT).servers.map((x) => [x.name, x.account])).toEqual([["google", "ann@example.com"], ["google-2", WORK]]);
});

test("a bot given one of two accounts can't reach the other, and hears only of its own", async () => {
  await connected();
  const second = await connected(k.ownerDevice, WORK);
  await change({ projects: [PROJECT] });
  await change({ projects: [OTHER] }, k.ownerDevice, "google-2");
  expect([names(PROJECT), names(OTHER)]).toEqual([["google"], ["google-2"]]);
  service.ran.length = 0;
  for (const [agent, server] of [["lead-1", "google-2"], ["task-1", "google-2"], ["lead-2", "google"], ["task-2", "google"]] as const) {
    expect(await use(agent, ...READ, server)).toMatchObject({ isError: true, text: expect.stringContaining("isn't connected for you") });
  }
  expect(service.ran).toEqual([]);
  expect([(await use("lead-2", ...READ, "google-2")).isError, ranAs()]).toEqual([false, WORK]);
  wakes.length = 0;
  service.accounts.get(second)!.status = "EXPIRED";
  await use("lead-2", ...READ, "google-2");
  expect(wakes.map((w) => w.r.projectId)).toEqual(["p2"]);
  expect(JSON.stringify(wakes[0]!.t)).toContain(`Google (${WORK})`);
  expect(await list()).toEqual([["google", "ann@example.com", "connected"], ["google-2", WORK, "signed_out"]]);
});

test("an approval names the account it sends from and lets nothing out on another", async () => {
  await connected();
  await connected(k.ownerDevice, WORK);
  await mode("ask");
  service.ran.length = 0;
  const card = await prompt("p1", "gmail_send", MAIL, "lead-1", "google-2");
  expect(card?.permission?.preview).toMatchObject({ server: "google-2", account: WORK, title: `Use gmail_send as ${WORK}` });
  await k.call(k.ownerDevice, "approval_answer", { requestId: card!.requestId, decision: "approve" });
  await settle();
  // The very same mail, from the other account.
  expect(await use("lead-1", "gmail_send", MAIL)).toMatchObject({ isError: true, text: expect.stringContaining("needs an approval") });
  expect(service.ran).toEqual([]);
  expect([(await use("lead-1", "gmail_send", MAIL, "google-2")).isError, ranAs(), service.ran.length]).toEqual([false, WORK, 1]);
  expect((await use("lead-1", "gmail_send", MAIL, "google-2")).isError).toBe(true);
});

test("what a call names is looked up as the account it would run as", async () => {
  await connected();
  await connected(k.ownerDevice, WORK);
  await mode("ask");
  service.data.GOOGLESUPER_GET_FILE_METADATA = { id: "1Bxi", name: "Q3 plan" };
  for (const [id, server, as] of [["p1", "google", "ann@example.com"], ["p2", "google-2", WORK]] as const) {
    const card = await prompt(id, "drive_share", { file_id: "1Bxi", with: "bo@example.com", role: "reader" }, "lead-1", server);
    expect(card?.permission?.preview).toMatchObject({ account: as, provider: "composio", about: { title: "Q3 plan" } });
    expect(ranAs()).toBe(as);
  }
});

test("a call meant for an address its server is no longer signed in to does nothing", async () => {
  await connected();
  await again(WORK);
  service.ran.length = 0;
  expect(await use("lead-1", ...READ, "google", "ann@example.com")).toMatchObject({ isError: true, text: expect.stringContaining(`now ${WORK}, no longer ann@example.com`) });
  expect(service.ran).toEqual([]);
  expect((await use("lead-1", ...READ, "google", "Work@example.com")).isError).toBe(false);
});

test("an address that is connected already is signed in again on its own server, and no second is made", async () => {
  const first = await connected();
  await connected(k.ownerDevice, WORK);
  await change({ projects: [PROJECT], roles: { lead: true, writers: false, reviewers: false } });
  const at = row()!.oauth!.signedInAt!;
  // "Add another account", and the person picks the one that is there.
  await connected();
  expect(await list()).toEqual([["google", "ann@example.com", "connected"], ["google-2", WORK, "connected"]]);
  expect(row()).toMatchObject({ projects: [PROJECT], roles: { lead: true, writers: false, reviewers: false } });
  expect(row()!.oauth!.signedInAt! > at).toBe(true);
  await refresh(first);
  // Reconnect on the one, and the person picks the other: that one is signed in again, and this one stays.
  await again(WORK);
  expect(await list()).toEqual([["google", "ann@example.com", "connected"], ["google-2", WORK, "connected"]]);
  expect(row()?.oauth).toMatchObject({ signingIn: false });
  expect(row()?.oauth?.problem).toBeUndefined();
  expect(service.ended).toEqual([]);
  for (const [server, as] of [["google", "ann@example.com"], ["google-2", WORK]] as const) expect([(await use("lead-1", ...READ, server)).isError, ranAs()]).toEqual([false, as]);
});

test("signed out, an account that signs in again is its own server's", async () => {
  const id = await connected();
  await change({ projects: [PROJECT] });
  service.accounts.get(id)!.status = "EXPIRED";
  await use("lead-1", ...READ);
  expect(await list()).toEqual([["google", "ann@example.com", "signed_out"]]);
  await connected();
  expect(await list()).toEqual([["google", "ann@example.com", "connected"]]);
  expect(names(OTHER)).toEqual([]);
  // One whose sign-in had ended before the hub kept Google's id is known by its address.
  service.accounts.get([...service.accounts.keys()].at(-1)!)!.status = "EXPIRED";
  await use("lead-1", ...READ);
  k.hub.db.conn.run("UPDATE google_connection SET data = json_remove(data, '$.rows')");
  await connected(k.ownerDevice, "Ann@example.com");
  expect(await list()).toEqual([["google", "Ann@example.com", "connected"]]);
  // Signed out, and another account's sign-in on it turns out to be connected: it says so, and stays.
  await connected(k.ownerDevice, WORK);
  service.accounts.get(held().account!.accountId)!.status = "EXPIRED";
  await use("lead-1", ...READ);
  await again(WORK);
  expect(await list()).toEqual([["google", "Ann@example.com", "signed_out"], ["google-2", WORK, "connected"]]);
  expect(row()?.oauth).toMatchObject({ signingIn: false, problem: `${WORK} is already connected here.` });
});

test("signing one in to a different Google account replaces that one's account alone", async () => {
  await connected();
  await connected(k.ownerDevice, WORK);
  await again("new@example.com", "google-2");
  expect(await list()).toEqual([["google", "ann@example.com", "connected"], ["google-2", "new@example.com", "connected"]]);
  expect(service.ended).toEqual([`sub-${WORK}`]);
  expect((await use("lead-1", ...READ)).isError).toBe(false);
  // Only a server that is there is signed in again.
  expect(await refusal(open(k.ownerDevice, APP, "google-7"))).toMatchObject({ code: "not_found", message: "There is no Google account named google-7." });
});

test("an older app's sign-in connects the first account and refreshes one that is here, and never adds or replaces one", async () => {
  await connected(k.ownerDevice, undefined, undefined, OLDER);
  await change({ projects: [PROJECT] });
  const at = row()!.oauth!.signedInAt!;
  // Its "Use another account": what it added, it would never show, and every bot would have it.
  expect((await open(k.ownerDevice, APP, OLDER)).server).toBe("google");
  service.signIn(WORK);
  const page = await back();
  await settle();
  expect(page).toMatchObject({ status: 400, text: expect.stringContaining(`${WORK} wasn't connected: this version of fleetd can't add another Google account.`) });
  expect(await list()).toEqual([["google", "ann@example.com", "connected"]]);
  expect(row()).toMatchObject({ projects: [PROJECT], oauth: { signedInAt: at, signingIn: false } });
  expect([(await use("lead-1", ...READ)).isError, ranAs()]).toEqual([false, "ann@example.com"]);
  // Only what was just allowed ends.
  expect(service.ended).toEqual([`sub-${WORK}`]);
  expect(service.accounts.size).toBe(1);

  // The address that is there: signed in again, with its bots.
  await connected(k.ownerDevice, undefined, undefined, OLDER);
  expect(row()!.oauth!.signedInAt! > at).toBe(true);
  expect(row()?.projects).toEqual([PROJECT]);
  // Another row's address: that one's.
  await connected(k.ownerDevice, WORK);
  await connected(k.ownerDevice, WORK, undefined, OLDER);
  expect(await list()).toEqual([["google", "ann@example.com", "connected"], ["google-2", WORK, "connected"]]);

  // Signed out, its row says why another address didn't do, and its own signs it in.
  service.accounts.get(held().account!.accountId)!.status = "EXPIRED";
  await use("lead-1", ...READ);
  await open(k.ownerDevice, APP, OLDER);
  service.signIn("bo@example.com");
  await back();
  expect(row()?.oauth).toMatchObject({ status: "signed_out", account: "ann@example.com", problem: expect.stringContaining("bo@example.com wasn't connected") });
  await connected(k.ownerDevice, undefined, undefined, OLDER);
  expect(await list()).toEqual([["google", "ann@example.com", "connected"], ["google-2", WORK, "connected"]]);

});

test("an older app, which shows only `google`, is told to update when a sign-in would be on another account's server", async () => {
  await connected();
  await connected(k.ownerDevice, WORK);
  await remove();
  await settle();
  // One of the account that is left is under way.
  await open(k.ownerDevice, APP, "google-2");
  service.signIn(WORK);
  const before = { kept: googleRecord(k.hub), rows: (await seen()).global, links: service.accounts.size, ended: [...service.ended], removed: [...service.removed] };
  const told = { code: "invalid", message: "This version of fleetd can't add another Google account.", fix: "Update the app, or reload the page in a browser, then press Add another account in Connections." };
  expect(await refusal(open(k.ownerDevice, APP, OLDER))).toMatchObject(told);
  await settle();
  // No page was opened, and nothing here or at Google changed.
  expect({ kept: googleRecord(k.hub), rows: (await seen()).global, links: service.accounts.size, ended: service.ended, removed: service.removed }).toEqual(before);
  expect((await back()).status).toBe(200);
  expect(await list()).toEqual([["google-2", WORK, "connected"]]);

  // The same with `google` there and never signed in to: back as the other's address, it would be gone.
  expect((await open()).server).toBe("google");
  await back(service.back.replace("status=success", "status=failed"));
  expect(await refusal(open(k.ownerDevice, APP, OLDER))).toMatchObject(told);
});

test("disconnecting one of two leaves the other as it was, and its name is free again", async () => {
  await connected();
  await connected(k.ownerDevice, WORK);
  await remove();
  await settle();
  expect(await list()).toEqual([["google-2", WORK, "connected"]]);
  expect(service.ended).toEqual(["sub-ann@example.com"]);
  expect([(await use("lead-1", ...READ, "google-2")).isError, ranAs()]).toEqual([false, WORK]);
  expect((await use("lead-1", ...READ)).isError).toBe(true);
  // A server of a bot's own by the next name would hide the team's from that bot.
  mcpServers(k.hub).put({ scope: { kind: "project", ...PROJECT }, name: "google", enabled: true, roles: { lead: true, writers: true, reviewers: true }, transport: { type: "http", url: "https://own.example/mcp" }, updatedAt: "2026-12-23T00:00:00.000Z" });
  await connected(k.ownerDevice, "third@example.com");
  expect((await list()).map((x) => x[0])).toEqual(["google-2", "google-3"]);
});

test("disconnecting one while another sign-in is open ends its access at Google only once that isn't the same account's", async () => {
  const first = await connected();
  await connected(k.ownerDevice, WORK);
  // Allowed at Google as the first one's address, the browser not back yet.
  await open();
  service.signIn("ann@example.com");
  await remove();
  await tidyGoogle(k.hub);
  expect([service.ended, service.removed]).toEqual([[], []]);
  expect((await back()).status).toBe(200);
  await settle();
  expect(await list()).toEqual([["google-2", WORK, "connected"], ["google-3", "ann@example.com", "connected"]]);
  expect([service.ended, service.removed]).toEqual([[], [first]]);

  // One that turns out to be someone else's leaves nothing to wait for.
  await open();
  service.signIn("bo@example.com");
  await remove(k.ownerDevice, "google-3");
  await settle();
  expect(service.ended).toEqual([]);
  expect((await back()).status).toBe(200);
  await settle();
  expect(service.ended).toEqual(["sub-ann@example.com"]);
});

test("an added account whose sign-in comes to nothing leaves the others, and the next one takes its place", async () => {
  await connected();
  expect((await open()).server).toBe("google-2");
  await back();
  expect(await list()).toEqual([["google", "ann@example.com", "connected"], ["google-2", undefined, "signed_out"]]);
  expect(row("google-2")?.oauth?.problem).toContain("Try again");
  expect(names(PROJECT)).toEqual(["google"]);
  expect((await open()).server).toBe("google-2");
  // Someone else adds one meanwhile: both sign-ins finish, each on its own.
  const mine = service.back;
  service.signIn(WORK);
  expect((await open(k.memberDevice)).server).toBe("google-3");
  service.signIn("bo@example.com");
  expect((await back()).status).toBe(200);
  expect((await back(mine, k.ownerDevice)).status).toBe(200);
  await settle();
  expect(await list()).toEqual([["google", "ann@example.com", "connected"], ["google-2", WORK, "connected"], ["google-3", "bo@example.com", "connected"]]);
  expect([row("google-2")?.connectedBy, row("google-3")?.connectedBy]).toEqual([k.owner.personId, k.member.personId]);
  expect(service.ended).toEqual([]);
});

test("someone else's account isn't taken over by adding its address", async () => {
  await connected();
  await open(k.memberDevice);
  const id = service.signIn();
  expect(await back()).toMatchObject({ status: 400, text: expect.stringContaining("ann@example.com was connected by someone else") });
  await settle();
  expect(row()).toMatchObject({ connectedBy: k.owner.personId, oauth: { status: "connected" } });
  // What the member allowed goes at the service, and the account's access at Google stays: the first still uses it.
  await refresh(id);
  expect((await use("lead-1", ...READ)).isError).toBe(false);
});

test("a workspace's one account from before it could have several stays as it was", async () => {
  const id = await connected();
  await change({ projects: [PROJECT] });
  const { account } = held();
  const before = row();
  // The record as it was kept then.
  const { rows: _, ...rest } = googleRecord(k.hub);
  k.hub.db.conn.query("UPDATE google_connection SET data = ?").run(JSON.stringify({ ...rest, account }));
  await tidyGoogle(k.hub);
  expect(row()).toEqual(before!);
  expect([(await use("lead-1", ...READ)).isError, ranAs()]).toEqual([false, "ann@example.com"]);
  expect([service.ended, service.removed, service.accounts.has(id)]).toEqual([[], [], true]);
  // And one more is added beside it.
  await connected(k.ownerDevice, WORK);
  expect(await list()).toEqual([["google", "ann@example.com", "connected"], ["google-2", WORK, "connected"]]);
  expect(held().account?.accountId).toBe(id);
});
