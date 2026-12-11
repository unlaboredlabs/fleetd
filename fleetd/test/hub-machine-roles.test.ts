import { afterEach, expect, test } from "bun:test";
import { start as startBrowser } from "../src/hub/browser/loops.ts";
import { get } from "../src/hub/browser/store.ts";
import { start as startRoles } from "../src/hub/machine_roles/loops.ts";
import { autoSessions, place, type Runner } from "../src/hub/machine_roles/places.ts";
import { hashToken } from "../src/hub/machine_roles/relay.ts";
import { applyMacDisk, macScreen } from "../src/node/hosts/index.ts";
import { addMachine, addProject, agent, caller, testHub } from "./screens_helpers.ts";

const S5 = "B55555555555555555555555555555555";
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

const runner = (r: Partial<Runner> & { machineId: string }): Runner => ({
  name: r.machineId,
  online: true,
  sessions: true,
  hosts: [{ host: "browser", ready: true, detail: "ok" }],
  hostsOthers: true,
  othersNote: undefined,
  live: 0,
  max: 4,
  held: 0,
  ...r,
});

test("placement: its own machine first, else the one with most free slots", () => {
  const own = runner({ machineId: "a" });
  expect(place("a", "browser", [own, runner({ machineId: "b" })], true)).toBe("a");
  const full = runner({ machineId: "a", live: 4 });
  const roomy = runner({ machineId: "c", live: 1 });
  expect(place("a", "browser", [full, runner({ machineId: "b", live: 3 }), roomy], true)).toBe("c");
  expect(() => place("a", "browser", [full], false)).toThrow("a's session slots are full: 4 of 4.");
  expect(() => place("a", "browser", [full, runner({ machineId: "b", online: false })], true)).toThrow(
    "Every machine that can host a browser session is full: a 4 of 4.",
  );
  expect(() => place("a", "android", [own], false)).toThrow("a can't host an Android emulator session: it hasn't said what it can host.");
  expect(() => place("a", "android", [own], true)).toThrow("No machine can host an Android emulator session");
  expect(autoSessions({ cpus: 8, load1: 0, memTotalBytes: 6 * 2 ** 30 }, 1)).toEqual([3, "auto: 8 CPUs, 6 GB"]);
  expect(autoSessions(undefined, 5)).toEqual([5, "auto: one for each agent and lead it runs (5)"]);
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

test("a person's screen: placed and started on the runner, theirs to drive, ended by them", async () => {
  setup();
  const person = caller("operate", { kind: "human", name: "laptop" });
  t.hub.db.conn.query("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p_me', 'Sam', 'owner', 0)").run();
  person.person = { personId: "p_me", name: "Sam" };
  const runnerAgent = { ...agent("devbox", "p1"), agent: { kind: "lead" as const } };
  t.link.answer = async (_machine: string, frame: Record<string, unknown>) => {
    const f = frame as { id: string; hostKey: string; frame: { id: string; call: { op: string } } };
    if (f.frame.call.op === "session_start") {
      const thread = t.hub.db.all<{ origin_thread: string }>("SELECT origin_thread FROM session_places")[0]!.origin_thread;
      // The runner reports it live in the project's name, under the screen's own thread.
      await t.calls.call({ ...runnerAgent, threadId: thread }, {
        op: "browser_session",
        sessionId: S5,
        threadId: thread,
        purpose: "Browser opened by Sam",
        state: "live",
        startedAt: "2026-11-08T12:00:00.000Z",
      });
      return { id: f.id, frame: { id: f.frame.id, result: { op: "session_start", sessionId: S5 } } };
    }
    return { id: f.id, frame: { id: f.frame.id, result: { op: "session_end" } } };
  };
  const opened = t.tools.call(t.hub, person, "screen_open", { projectRef: { machineId: "devbox", projectId: "p1" }, machineId: "box2" });
  await Bun.sleep(20);
  expect(t.link.sent("box2").at(-1)).toMatchObject({ t: "browser_control", sessionId: S5, control: "human", by: "human:laptop" });
  await t.calls.call(runnerAgent, {
    op: "browser_session",
    sessionId: S5,
    threadId: get(t.hub, S5)!.threadId,
    purpose: "Browser opened by Sam",
    state: "live",
    control: "human",
    startedAt: "2026-11-08T12:00:00.000Z",
  });
  const out = (await opened) as { output: { session: { openedBy: unknown; control: string } } };
  expect(out.output.session).toMatchObject({ openedBy: { personId: "p_me", name: "Sam" }, control: "human" });
  const ended = await t.tools.call(t.hub, person, "screen_end", { sessionId: S5 });
  expect(ended).toMatchObject({ output: { next: "It closes on its machine; its recording goes to the workspace." } });
  // Nobody else ends it, and an agent opens none.
  expect(await t.tools.call(t.hub, caller("operate"), "screen_open", { projectRef: { machineId: "devbox", projectId: "p1" }, machineId: "box2" })).toMatchObject({
    error: { error: { code: "forbidden" } },
  });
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

test("Mac screen placement reports the real reason (low disk or screen gate) instead of generic 'No machine can host'", () => {
  const readyMac = macScreen(true, () => undefined, true);
  expect(readyMac.ready).toBe(true);
  // Below the 20 GB floor, applyMacDisk marks the Mac screen unready with a plain low-disk detail.
  const lowDiskChecks = applyMacDisk([readyMac], 14.1e9);
  expect(lowDiskChecks[0]).toMatchObject({
    host: "mac",
    ready: false,
    off: "failed",
    detail: "low disk: 14.1 GB free, under the 20.0 GB floor",
  });
  // At or above the floor, it stays ready.
  expect(applyMacDisk([readyMac], 25e9)[0]?.ready).toBe(true);

  const devbox = runner({
    machineId: "devbox",
    hosts: [{ host: "mac", ready: false, off: "unsupported", detail: "the Mac screen is the agents' Mac's own" }],
  });
  const mac = runner({
    machineId: "mac1",
    name: "Mac mini",
    hosts: lowDiskChecks,
  });
  expect(() => place("devbox", "mac", [devbox, mac], true)).toThrow(
    "Mac mini can't host the agents' Mac screen session: low disk: 14.1 GB free, under the 20.0 GB floor.",
  );
  // When no machine supports the Mac screen at all, the generic fallback remains.
  expect(() => place("devbox", "mac", [devbox], true)).toThrow("No machine can host the agents' Mac screen session");
});

