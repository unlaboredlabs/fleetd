import { afterEach, expect, test } from "bun:test";
import { start as startBrowser } from "../src/hub/browser/loops.ts";
import { executors } from "../src/hub/executor/index.ts";
import { start as startRoles } from "../src/hub/machine_roles/loops.ts";
import { phoneOf } from "../src/hub/machine_roles/iphone.ts";
import { hashToken } from "../src/hub/machine_roles/relay.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { addMachine, addProject, agent, caller, testHub } from "./screens_helpers.ts";

const S9 = "B99999999999999999999999999999999";
let t: ReturnType<typeof testHub>;
afterEach(() => t?.done());

const KEY = Buffer.alloc(32, 7).toString("base64");
const load = (hosts: { host: string; ready: boolean; detail: string }[]) => ({
  t: "hb",
  at: "2026-11-08T12:00:00.000Z",
  load: { cpus: 8, load1: 0, memTotalBytes: 16 * 2 ** 30, hosts },
});

/** devbox runs agents only; box2 hosts browsers for others. */
function setup() {
  t = testHub();
  startBrowser(t.hub);
  startRoles(t.hub);
  addMachine(t.hub, "devbox", { boxPubKey: KEY });
  addMachine(t.hub, "box2", { boxPubKey: KEY });
  addProject(t.hub, "devbox", "p1");
  t.link.link("devbox", ["browser", "session_seal", "session_host"]);
  t.link.link("box2", ["browser", "session_seal", "session_host"]);
  t.hub.db.conn.query("INSERT INTO machine_roles (machine_id, agents, sessions) VALUES ('devbox', 1, 0)").run();
  t.link.deliver("box2", load([{ host: "browser", ready: true, detail: "Chrome 131" }]));
  return t;
}

const start = (extra: Record<string, unknown> = {}) => ({
  op: "session_route",
  frame: { id: "c1", cwd: "/w", threadId: "t1", call: { op: "session_start", purpose: "look" } },
  ...extra,
});

test("a session placed elsewhere: sealed to the runner, started there, with a relay token for the agent's node", async () => {
  setup();
  const first = await t.calls.call(agent("devbox", "p1", "T3"), start());
  expect(first.result).toEqual({ runner: "box2", here: false, sealTo: KEY });
  const asked: unknown[] = [];
  t.link.answer = async (machine: string, frame: Record<string, unknown>) => {
    asked.push({ machine, ...frame });
    const f = frame as { id: string; frame: { id: string; call: { op: string } } };
    const result = f.frame.call.op === "session_start" ? { op: "session_start", sessionId: S9 } : { op: "session_end" };
    return { id: f.id, frame: { id: f.frame.id, result } };
  };
  const second = await t.calls.call(agent("devbox", "p1", "T3"), start({ sealed: { runner: "box2", dataB64: "c2VhbGVk" } }));
  const routed = second.result as { runner: string; relay: string; answer: unknown };
  expect(routed).toMatchObject({ runner: "box2", here: false, answer: { id: "c1", result: { sessionId: S9 } } });
  expect(routed.relay).toMatch(/^[0-9a-f]{64}$/);
  // The runner knows the session by its key alone, never the agent's thread.
  expect(asked[0]).toMatchObject({ machine: "box2", t: "session_host", sealed: "c2VhbGVk", frame: { id: "c1" } });
  expect((asked[0] as { frame: { threadId?: string }; hostKey: string }).frame.threadId).toBeUndefined();
  expect((asked[0] as { hostKey: string }).hostKey).toMatch(/^H[0-9a-f]{32}$/);
  const row = t.hub.db.all<{ session_id: string; relay_hash: string }>("SELECT session_id, relay_hash FROM session_places")[0];
  expect(row).toEqual({ session_id: S9, relay_hash: hashToken(routed.relay) });
  // Another start while it is open is refused; its later calls go to the runner, and its end ends the place.
  expect((await t.calls.call(agent("devbox", "p1", "T3"), start())).error?.message).toContain("is open on box2");
  const end = { op: "session_route", frame: { id: "c2", cwd: "/w", threadId: "t1", call: { op: "session_end" } } };
  expect((await t.calls.call(agent("devbox", "p1", "T3"), end)).result).toMatchObject({ runner: "box2", here: false });
  expect(t.hub.db.all("SELECT ended_ms FROM session_places WHERE ended_ms IS NOT NULL")).toHaveLength(1);
  // The runner's lead calls under the host key act as the agent.
  expect(t.calls.hosts("box2", (asked[0] as { hostKey: string }).hostKey)).toMatchObject({
    agent: { kind: "task", taskId: "T3" },
    projectRef: { machineId: "devbox", projectId: "p1" },
    threadId: "t1",
  });
  expect(t.calls.hosts("devbox", (asked[0] as { hostKey: string }).hostKey)).toBeUndefined();
});

test("session_step goes to the runner of the agent's session hosted elsewhere, and nowhere else", async () => {
  setup();
  const step = { op: "session_step", threadId: "t1", item: { kind: "command", text: "agent-browser open" } };
  expect((await t.calls.call(agent("devbox", "p1"), step)).result).toEqual({ forwarded: false });
  t.hub.db.conn
    .query(
      `INSERT INTO session_places (place_id, runner_id, origin_machine, origin_thread, project_id, hosted, session_id, started_ms)
       VALUES ('H${"2".repeat(32)}', 'box2', 'devbox', 't1', 'p1', 1, ?, ?)`,
    )
    .run(`B${"3".repeat(32)}`, t.clock.now());
  expect((await t.calls.call(agent("devbox", "p1"), step)).result).toEqual({ forwarded: true });
  expect(t.link.sent("box2").at(-1)).toEqual({ t: "session_step", hostKey: `H${"2".repeat(32)}`, item: step.item });
});


test("a whole-Mac session goes to the agents' Mac alone; with none, the refusal names a Mac that offers to be it", async () => {
  setup();
  for (const m of ["mini", "studio"]) {
    addMachine(t.hub, m, { boxPubKey: KEY });
    t.link.link(m, ["session_seal", "session_host", "agents_mac", "mac_tool"]);
    t.link.deliver(m, load([{ host: "mac", ready: true, detail: "macOS 15" }]));
  }
  const ask = (extra: Record<string, unknown> = {}) => t.calls.call(agent("devbox", "p1", "T3"), start({ host: "mac", ...extra }));
  const none = await ask();
  expect(none.result).toBeUndefined();
  expect(none.error).toMatchObject({ code: "machine_offline", message: expect.stringContaining("No agents' Mac is online") });
  expect(none.error?.fix).toContain("mini offers to be the agents' Mac and isn't yet");
  // The workspace makes one of them its agents' Mac: the session goes there, never to the other.
  store(t.hub).machineUpsert({ ...store(t.hub).machineGet("studio")!, agentsMac: true });
  expect((await ask()).result).toEqual({ runner: "studio", here: false, sealTo: KEY, relayOnly: true });
  const other = await ask({ sealed: { runner: "mini", dataB64: "c2VhbGVk" } });
  expect(other.error?.message).toBe("mini can't take this session any more.");
  // A browser session is placed as before, the Mac's switch as it was.
  expect((await t.calls.call(agent("devbox", "p1", "T3"), start())).result).toEqual({ runner: "box2", here: false, sealTo: KEY });
});

test("the best machine for a new bot is one of those its reader reads", async () => {
  setup();
  t.link.link("devbox", ["repos"]);
  const live = executors(t.hub);
  live.isConnected = () => true;
  const best = async (machines: "*" | string[]) => {
    const r = await t.tools.call(t.hub, caller("read", { machines }), "machine_roles", {});
    if ("error" in r) throw new Error(JSON.stringify(r.error));
    return (r.output as { best?: string }).best;
  };
  expect(await best("*")).toBe("devbox");
  expect(await best(["devbox"])).toBe("devbox");
  expect(await best(["box2"])).toBeUndefined();
});

test("the agent holding a Mac's iPhone, its screen and its app are for those who read the agent's machine", () => {
  setup();
  addMachine(t.hub, "mac1", { boxPubKey: KEY });
  t.hub.db.conn.query("INSERT INTO machine_roles (machine_id, agents, sessions, phone) VALUES ('mac1', 1, 1, 1)").run();
  t.hub.db.conn.query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) VALUES (7, 'devbox', 'p1', 'W1', 'running', 'th7', ?)").run(JSON.stringify({ title: "Checks the shop" }));
  t.link.link("mac1", ["mac_tool"]);
  const since = "2026-11-08T12:00:00.000Z";
  t.link.deliver("mac1", {
    t: "hb",
    at: since,
    load: { cpus: 8, load1: 0, memTotalBytes: 16 * 2 ** 30, phone: { connection: "usb", checks: [], line: [], holder: { agent: "T7", sessionId: S9, app: "Shop", since } } },
  });
  const holder = (machines: "*" | string[]) => phoneOf(t.hub, caller("read", { machines }), "mac1").holder;
  expect(holder("*")).toEqual({ title: "Checks the shop", sessionId: S9, app: "Shop", since });
  expect(holder(["devbox"])).toEqual({ title: "Checks the shop", sessionId: S9, app: "Shop", since });
  expect(holder(["mac1"])).toEqual({ title: "An agent of another bot", since });
});
