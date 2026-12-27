import { afterEach, expect, test } from "bun:test";
import { start as startBrowser } from "../src/hub/browser/loops.ts";
import { live } from "../src/hub/browser/live.ts";
import { endOutlived, get, OUTLIVED_NOTE, save } from "../src/hub/browser/store.ts";
import { chat } from "../src/hub/chat/index.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import { registerLeadCalls as registerRoutes } from "../src/hub/machine_roles/calls.ts";
import { start as startPurchases } from "../src/hub/project_lead/purchases.ts";
import { TURN_WAIT_MS } from "../src/hub/machine_roles/places.ts";
import { events } from "../src/hub/store/events.ts";
import { start as startRoles } from "../src/hub/machine_roles/loops.ts";
import { addMachine, addProject, agent, as, caller, fakeSocket, setLead, testHub } from "./screens_helpers.ts";

const S1 = "B11111111111111111111111111111111";
const S2 = "B22222222222222222222222222222222";
let t: ReturnType<typeof testHub>;
afterEach(() => t?.done());

function setup() {
  t = testHub();
  startBrowser(t.hub);
  startPurchases(t.hub);
  startRoles(t.hub);
  addMachine(t.hub, "devbox");
  addProject(t.hub, "devbox", "p1");
  setLead(t.hub);
  t.link.link("devbox", ["browser", "session_end"]);
  return t;
}

const report = (state: string, extra: Record<string, unknown> = {}) => ({
  op: "browser_session",
  sessionId: S1,
  threadId: "t1",
  purpose: "check the page",
  state,
  control: "agent",
  startedAt: "2026-11-08T12:00:00.000Z",
  ...extra,
});

test("after command approval a takeover still waits until the person takes control or the screen ends", async () => {
  setup();
  const who = agent("devbox", "p1");
  const r = who.projectRef;
  const c = chat(t.hub);
  const changes: boolean[] = [];
  events(t.hub).subscribe((e) => {
    if (e.type === "chat.waiting") changes.push((e.data as { needsYou: boolean }).needsYou);
  });
  c.add(r, { author: "human", text: "Finish signing in" });
  await t.calls.call(who, report("live"));
  const ask = () => t.calls.call(who, { op: "browser_takeover", sessionId: S1, reason: "Use the passkey" });
  await ask();
  const approval = { kind: "command_approval", requestId: "Q1", machineId: "devbox", state: "open" } as const;
  c.item(r, approval);
  c.add(r, { author: "lead", text: "[reply:card] Can you approve and use the passkey?" });
  c.updateItem("Q1", { ...approval, state: "approved" });
  expect(c.state(r, false).needsYou).toBe(true);
  expect(c.state(r, false, false, undefined, c.stateBatch()).needsYou).toBe(true);
  await t.calls.call(who, report("live", { control: "human" }));
  expect(c.state(r, false).needsYou).toBe(false);
  await t.calls.call(who, report("live"));
  await ask();
  expect(c.state(r, false).needsYou).toBe(true);
  await t.calls.call(who, report("lost"));
  expect(c.state(r, false).needsYou).toBe(false);
  expect(changes).toEqual([true, false, true, false]);
});

test("a missing lead drops out of Screens automatically, but its final recording can still arrive", async () => {
  setup();
  const who = agent("devbox", "p1");
  await t.calls.call(who, report("live"));
  const count = () => t.tools.call(t.hub, caller("read"), "screens_count", {});
  expect(await count()).toMatchObject({ output: { live: 1 } });
  t.hub.db.conn.run("DELETE FROM leads");
  const closed = Promise.withResolvers<void>();
  t.link.onSend = (_, frame) => {
    if (frame.t === "session_end" && frame.sessionId === S1 && frame.threadId === "t1") closed.resolve();
  };
  events(t.hub).append({ type: "browser.session", at: new Date(t.clock.now()).toISOString(), summary: "recheck" });
  await closed.promise;
  expect(await count()).toMatchObject({ output: { live: 0 } });
  expect((await t.calls.call(who, report("live"))).result).toMatchObject({ state: "lost" });
  const answer = await leadCalls(t.hub).answer("devbox", { id: "finish", threadId: "t1", cwd: "/", call: { ...report("uploading"), op: "browser_session" } });
  expect(answer).toMatchObject({ result: { state: "uploading" } });
});

test("the manual close is scoped to the lead's bot and is not available to its tasks", async () => {
  t = testHub();
  registerRoutes(t.hub);
  setLead(t.hub, "next", 2);
  const lead = { ...agent("devbox", "p1"), threadId: "next" };
  const session = { sessionId: S1, threadId: "old", kind: "browser", state: "live", control: "agent", purpose: "check", startedAt: new Date(t.clock.now()).toISOString() } as const;
  save(t.hub, { ...session, projectRef: lead.projectRef });
  save(t.hub, { ...session, sessionId: S2, projectRef: { machineId: "devbox", projectId: "other" } });
  const end = { op: "session_route", frame: { id: "end", threadId: "next", cwd: "/", call: { op: "session_end" } } };
  expect((await t.calls.call({ ...lead, agent: { kind: "task", taskId: "T8" } }, end)).result).toMatchObject({ here: true });
  expect((await t.calls.call(lead, end)).result).toMatchObject({ answer: { result: { sessionId: S1 } } });
  expect((await t.calls.call(lead, end)).result).toMatchObject({ here: true });
  expect(get(t.hub, S2)?.state).toBe("live");
});

test("a replacement lead cannot close a taken-over screen, a person's own screen or a task's browser", async () => {
  setup();
  const lead = agent("devbox", "p1");
  await t.calls.call(lead, report("live", { control: "human" }));
  await t.calls.call(agent("devbox", "p1", "T8"), report("live", { sessionId: S2, threadId: "task" }));
  save(t.hub, { ...get(t.hub, S1)!, sessionId: `B${"3".repeat(32)}`, control: "agent", openedBy: { personId: "p", name: "Ada" } });
  setLead(t.hub, "next", 2);
  const frame = { id: "end", threadId: "next", cwd: "/", call: { op: "session_end" } };
  const answer = await t.calls.call({ ...lead, threadId: "next" }, { op: "session_route", frame });
  expect(answer.result).toMatchObject({ here: true });
  expect(endOutlived(t.hub)).toBe(0);
  expect(await t.tools.call(t.hub, caller("read"), "screens_count", {})).toMatchObject({ output: { live: 3 } });
  await t.calls.call(lead, report("live", { control: "handing_back" }));
  expect(get(t.hub, S1)?.state).toBe("lost");
  expect(get(t.hub, S2)?.state).toBe("live");
});

test("a recording uploads in pieces, records only with every byte, and reads back", async () => {
  setup();
  const who = agent("devbox", "p1");
  await t.calls.call(who, report("live"));
  const piece = (offset: number, text: string) => ({
    op: "browser_recording_part",
    sessionId: S1,
    file: "actions",
    offset,
    dataB64: Buffer.from(text).toString("base64"),
  });
  expect((await t.calls.call(who, piece(0, "hello "))).result).toEqual({ sessionId: S1, file: "actions", bytes: 6 });
  // A gap is refused; a piece again replaces what it wrote.
  expect((await t.calls.call(who, piece(9, "x"))).error?.fix).toBe("send the piece at offset 6");
  await t.calls.call(who, piece(6, "world"));
  await t.calls.call(who, piece(6, "there"));
  const short = await t.calls.call(who, report("recorded", { files: [{ file: "actions", bytes: 99 }] }));
  expect(short.error?.message).toContain("holds 11 bytes");
  await t.calls.call(who, report("recorded", { files: [{ file: "actions", bytes: 11 }] }));
  // Final: a late live report changes nothing.
  expect((await t.calls.call(who, report("live"))).result).toEqual({ sessionId: S1, state: "recorded" });
  const got = await t.tools.call(t.hub, caller("read"), "browser_recording_get", { sessionId: S1, file: "actions" });
  expect(got).toMatchObject({ output: { dataB64: Buffer.from("hello there").toString("base64"), done: true, bytes: 11 } });
  // Knowing an id gives nothing on a machine the key can't read.
  const other = await t.tools.call(t.hub, caller("read", { machines: ["elsewhere"] }), "browser_recording_get", {
    sessionId: S1,
    file: "actions",
  });
  expect(other).toMatchObject({ error: { error: { code: "not_found" } } });
});

test("a person's input goes to the node only while they drive", async () => {
  setup();
  const who = agent("devbox", "p1");
  await t.calls.call(who, report("live"));
  const person = caller("operate", { kind: "human" });
  const socket = fakeSocket();
  const input = { kind: "key", key: "a" };
  await t.app.deliver(as(socket, person), { t: "browser_input", session: S1, input });
  expect((socket.sent[0] as { code: string }).code).toBe("invalid");
  await t.calls.call(who, report("live", { control: "human" }));
  await t.app.deliver(as(socket, person), { t: "browser_input", session: S1, input });
  expect(t.link.sent("devbox").at(-1)).toEqual({ t: "browser_input", sessionId: S1, input });
  expect(live(t.hub).lastInput(S1)).toBe(t.clock.now());
});

test("a lead's secure input waits for the person, and only its asking session claims it", async () => {
  setup();
  const lead = agent("devbox", "p1");
  const open = {
    op: "secure_input_open",
    sessionId: S1,
    input: { site: { domain: "bank.example", name: "A bank" }, target: "#otp", label: "The code", why: "to sign in" },
  };
  const opened = (await t.calls.call(lead, open)).result as { requestId: string; state: string };
  expect(opened.state).toBe("open");
  const claim = await t.calls.call(lead, { op: "secure_input_claim", requestId: opened.requestId, sessionId: S2 });
  expect(claim.error?.code).toBeDefined();
  expect((await t.calls.call(agent("devbox", "p1", "T2"), open)).error?.code).toBe("forbidden");
});

/** Task `T<n>` of p1, as its row is once it ended its turn (`done`) at `endedAt`. */
const doneTask = (n: number, endedAt: number) =>
  t.hub.db.conn
    .query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, thread_id, ended_at, data) VALUES (?1, 'devbox', 'p1', 'W1', 'done', 't1', ?2, ?3)")
    .run(n, new Date(endedAt).toISOString(), JSON.stringify({ taskId: `T${n}`, projectRef: { machineId: "devbox", projectId: "p1" }, state: "done" }));

test("a person in a screen of a done task keeps it past the task's wait, until they leave it idle", async () => {
  setup();
  doneTask(8, t.clock.now());
  const who = agent("devbox", "p1", "T8");
  await t.calls.call(who, report("live", { control: "human" }));
  const socket = fakeSocket();
  t.clock.ms += TURN_WAIT_MS - 60_000;
  await t.app.deliver(as(socket, caller("operate", { kind: "human" })), { t: "browser_input", session: S1, input: { kind: "key", key: "a" } });
  const lastInput = (id: string) => live(t.hub).lastInput(id);
  t.clock.ms += 2 * 60_000;
  expect(endOutlived(t.hub, lastInput)).toBe(0);
  t.clock.ms += TURN_WAIT_MS;
  expect(endOutlived(t.hub, lastInput)).toBe(1);
  expect(get(t.hub, S1)).toMatchObject({ state: "lost", note: OUTLIVED_NOTE });
});
