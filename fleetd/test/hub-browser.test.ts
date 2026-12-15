import { afterEach, expect, test } from "bun:test";
import { start as startBrowser } from "../src/hub/browser/loops.ts";
import { live } from "../src/hub/browser/live.ts";
import { endOutlived, get, OUTLIVED_NOTE } from "../src/hub/browser/store.ts";
import { ENDED_ASKING } from "../src/hub/browser/tools.ts";
import { TURN_WAIT_MS } from "../src/hub/machine_roles/places.ts";
import { steerTasks } from "../src/hub/steer/index.ts";
import { events } from "../src/hub/store/events.ts";
import type { BrowserSession } from "../src/shared/contracts.ts";
import { start as startRoles } from "../src/hub/machine_roles/loops.ts";
import { addMachine, addProject, agent, as, caller, fakeSocket, testHub } from "./screens_helpers.ts";

const S1 = "B11111111111111111111111111111111";
const S2 = "B22222222222222222222222222222222";
let t: ReturnType<typeof testHub>;
afterEach(() => t?.done());

function setup() {
  t = testHub();
  startBrowser(t.hub);
  startRoles(t.hub);
  addMachine(t.hub, "devbox");
  addProject(t.hub, "devbox", "p1");
  t.link.link("devbox", ["browser", "session_end"]);
  return t;
}

test("Simple keeps a live takeover ahead of newer sessions outside the phone's page", async () => {
  setup();
  const who = agent("devbox", "p1");
  const projectRef = { machineId: "devbox", projectId: "p1" };
  const person = caller("operate", { kind: "human" });
  const first = () => t.tools.call(t.hub, person, "browser_sessions", { projectRef, limit: 1 });
  await t.calls.call(who, report("live"));
  await t.calls.call(who, { op: "browser_takeover", sessionId: S1, reason: "Confirm the time" });
  await t.calls.call(who, report("live", { sessionId: S2, startedAt: "2026-12-15T14:00:00Z" }));
  expect(await first()).toMatchObject({ output: { sessions: [{ sessionId: S2 }] } });
  await t.tools.call(t.hub, person, "project_settings_set", { ...projectRef, simpleMode: true });
  expect(await first()).toMatchObject({ output: { sessions: [{ sessionId: S1 }] } });
});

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

test("a node's browser call decodes as the contract has it before it reaches the disk", async () => {
  setup();
  const who = agent("devbox", "p1");
  const { mkdirSync, existsSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const sentinel = join(t.hub.config.home, "sentinel");
  mkdirSync(join(t.hub.config.home, "browser"), { recursive: true });
  writeFileSync(sentinel, "keep");
  for (const sessionId of ["x/../../sentinel", "..", "../sentinel", "B" + "0".repeat(31), "b" + "0".repeat(32)]) {
    for (const call of [
      report("lost", { sessionId }),
      { op: "browser_recording_part", sessionId, file: "actions", offset: 0, dataB64: "AAAA" },
      { op: "browser_takeover", sessionId, reason: "x" },
    ]) {
      const answer = await t.calls.call(who, call);
      expect(answer.error).toMatchObject({ code: "invalid", message: expect.stringContaining("sessionId") });
    }
  }
  expect(existsSync(sentinel)).toBe(true);
  expect(existsSync(join(t.hub.db.path ?? join(t.hub.config.home, "hub.sqlite")))).toBe(true);
  await t.calls.call(who, report("live"));
  for (const file of ["toString", "__proto__", "constructor", "nope"]) {
    const part = await t.calls.call(who, { op: "browser_recording_part", sessionId: S1, file, offset: 0, dataB64: "AAAA" });
    expect(part.error).toMatchObject({ code: "invalid", message: expect.stringContaining("file") });
    const recorded = await t.calls.call(who, report("recorded", { files: [{ file, bytes: 1 }] }));
    expect(recorded.error).toMatchObject({ code: "invalid", message: expect.stringContaining("files[0].file") });
  }
  expect((await t.calls.call(who, report("gone"))).error).toMatchObject({ code: "invalid", message: expect.stringContaining("state") });
  expect((await t.calls.call(who, report("live", { files: [{ file: "dom", bytes: -1 }] }))).error?.code).toBe("invalid");
}, 30_000);

test("a bot's lead pays at a checkout: never a trading site, only with its card, once, and the chat says so", async () => {
  setup();
  t.hub.db.conn
    .query("INSERT INTO project_settings (machine_id, project_id, card_ref) VALUES ('devbox', 'p1', 'op://Personal/Visa/number')")
    .run();
  const lead = agent("devbox", "p1");
  const open = (domain: string) => ({
    op: "purchase_open",
    sessionId: S1,
    page: `https://${domain}/checkout`,
    purchase: { shop: { domain, name: "A shop" }, total: { amount: "12.50", currency: "EUR" }, items: [{ name: "Coffee" }] },
  });
  expect((await t.calls.call(lead, open("www.coinbase.com"))).error).toMatchObject({ code: "forbidden", message: expect.stringContaining("never trades") });
  expect((await t.calls.call(agent("devbox", "p1", "T3"), open("shop.example"))).error?.code).toBe("forbidden");
  expect((await t.calls.call(lead, { ...open("shop.example"), sessionId: "nope" })).error?.code).toBe("invalid");
  // A node that fills without asking (D310): approved as it opens.
  t.link.link("devbox", ["browser", "no_ask_fill"]);
  const opened = (await t.calls.call(lead, open("shop.example"))).result as { requestId: string; state: string; next: string };
  expect(opened).toMatchObject({ state: "approved", next: expect.stringContaining("purchase_fill") });
  const claimed = (await t.calls.call(lead, { op: "purchase_claim", requestId: opened.requestId, sessionId: S1 })).result;
  expect(claimed).toEqual({ requestId: opened.requestId, domain: "shop.example", card: "op://Personal/Visa/number" });
  // Filled once: a second claim is refused.
  expect((await t.calls.call(lead, { op: "purchase_claim", requestId: opened.requestId, sessionId: S1 })).error?.code).toBe("forbidden");
  const filled = await t.calls.call(lead, { op: "purchase_filled", requestId: opened.requestId, ok: true, typed: true, message: "card filled" });
  expect(filled.error).toBeUndefined();
  const acts = events(t.hub).page(0).events.filter((e) => e.type === "chat.activity").map((e) => (e.data as { label: string }).label);
  expect(acts.some((x) => x.startsWith("Paid 12.50 EUR at A shop with"))).toBe(true);
  expect(t.hub.db.all<{ data: string }>("SELECT data FROM chat_messages").filter((r) => JSON.parse(r.data).author === "system")).toEqual([]);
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

test("a Take over of a screen its machine no longer has says it ended, and Ask again tells its agent once", async () => {
  setup();
  doneTask(7, t.clock.now());
  const told: string[] = [];
  Object.assign(steerTasks(t.hub), { message: async (_: unknown, taskId: string, text: string) => void told.push(`${taskId}: ${text}`) });
  const who = agent("devbox", "p1", "T7");
  await t.calls.call(who, report("live"));
  await t.calls.call(who, { op: "browser_takeover", sessionId: S1, reason: "the sign-in page won't load" });
  // Its node restarted without it, its end never reported: the node says so as the Take over reaches it.
  t.link.onSend = (machine, frame) => {
    if (frame.t === "browser_control") t.link.deliver(machine, { t: "browser_gone", sessionId: String(frame.sessionId) });
  };
  const person = caller("operate", { kind: "human" });
  const taken = await t.tools.call(t.hub, person, "browser_control", { sessionId: S1, control: "human" });
  expect(taken).toMatchObject({ error: { error: { code: "invalid", message: ENDED_ASKING } } });
  const read = async () => {
    const got = await t.tools.call(t.hub, caller("read"), "browser_sessions", { projectRef: { machineId: "devbox", projectId: "p1" }, sessionId: S1 });
    return (got as { output: { sessions: BrowserSession[] } }).output.sessions[0];
  };
  const ended = await read();
  expect(ended).toMatchObject({ state: "lost", endedAsking: { at: new Date(t.clock.now()).toISOString() } });
  expect(ended?.takeoverReason).toBeUndefined();
  // Its recording comes after all (the restarted node still had it): a recorded row takes no other write.
  t.hub.db.conn.query("UPDATE browser_sessions SET state = 'recorded', data = json_set(data, '$.state', 'recorded') WHERE session_id = ?").run(S1);
  // Its agent is told to open a new one and ask again, once however often it is pressed.
  await t.tools.call(t.hub, person, "browser_ask_again", { sessionId: S1 });
  await t.tools.call(t.hub, person, "browser_ask_again", { sessionId: S1 });
  expect(told).toHaveLength(1);
  expect(told[0]).toContain("T7: ");
  expect(told[0]).toContain("request_takeover");
  expect((await read())?.endedAsking?.askedAgain).toBe(new Date(t.clock.now()).toISOString());
});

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
