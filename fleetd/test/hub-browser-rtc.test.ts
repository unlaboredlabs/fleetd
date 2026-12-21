// The hub's half of screens peer to peer (src/hub/browser/app.ts `browser_rtc`): an offer goes on to the screen's
// node with whether its input may drive the screen, the answer comes back to the one app, a watch on its peer takes no
// frames through the hub and tells the node to send none while every watcher has one, and the peer ends with the
// app's socket or the node's link.
import { afterEach, expect, test } from "bun:test";
import { start as startBrowser } from "../src/hub/browser/loops.ts";
import { recheckPeers } from "../src/hub/browser/app.ts";
import { start as startRoles } from "../src/hub/machine_roles/loops.ts";
import { addMachine, addProject, agent, as, caller, fakeSocket, setLead, testHub } from "./screens_helpers.ts";

const S1 = "B11111111111111111111111111111111";
let t: ReturnType<typeof testHub>;
afterEach(() => t?.done());

async function setup(caps = ["browser", "session_end", "browser_rtc"]) {
  t = testHub();
  startBrowser(t.hub);
  startRoles(t.hub);
  addMachine(t.hub, "devbox");
  addProject(t.hub, "devbox", "p1");
  setLead(t.hub);
  t.link.link("devbox", caps);
  await t.calls.call(agent("devbox", "p1"), {
    op: "browser_session",
    sessionId: S1,
    threadId: "t1",
    purpose: "check the page",
    state: "live",
    control: "agent",
    startedAt: "2026-11-08T12:00:00.000Z",
  });
  return t;
}

const of = (tag: string) => t.link.sent("devbox").filter((f) => f.t === tag);

test("a read key's peer carries no input; a node too old for peers is refused, and the app stays on the socket", async () => {
  await setup(["browser", "session_end"]);
  const app = fakeSocket();
  await t.app.deliver(as(app, caller("operate", { kind: "human" })), { t: "browser_rtc", session: S1, peer: "a1", offer: "o" });
  expect(app.sent.at(-1)).toMatchObject({ t: "browser_rtc", session: S1, peer: "a1", error: expect.stringContaining("too old") });
  expect(of("browser_rtc")).toEqual([]);

  t.link.link("devbox", ["browser", "browser_rtc"]);
  const reader = fakeSocket();
  await t.app.deliver(as(reader, caller("read", { kind: "human" })), { t: "browser_rtc", session: S1, peer: "r1", offer: "o" });
  expect(of("browser_rtc").at(-1)).toMatchObject({ input: false });
  const nobody = fakeSocket();
  await t.app.deliver(as(nobody, caller("read", { machines: ["elsewhere"] })), { t: "browser_rtc", session: S1, peer: "n1", offer: "o" });
  expect(nobody.sent.at(-1)).toMatchObject({ error: `No screen ${S1}.` });
});

test("a peer whose key lost the right to drive the screen, or to watch it, is closed, and the app is back on the socket", async () => {
  await setup();
  const app = fakeSocket();
  const conn = as(app, caller("operate", { kind: "human" }));
  await t.app.deliver(conn, { t: "browser_watch", session: S1 });
  await t.app.deliver(conn, { t: "browser_rtc", session: S1, peer: "a1", offer: "o" });
  const peer = (of("browser_rtc").at(-1) as unknown as { peer: string; input: boolean }).peer;
  await t.app.deliver(conn, { t: "browser_watch", session: S1, rtc: "a1" });
  recheckPeers(t.hub);
  // Nothing changed: it stays.
  expect(of("browser_rtc").at(-1)).toMatchObject({ offer: "o", input: true });
  // An admin lowers them to read: their input on the peer stops, as the socket would refuse it.
  conn.caller = caller("read", { kind: "human" });
  recheckPeers(t.hub);
  expect(of("browser_rtc").at(-1)).toEqual({ t: "browser_rtc", sessionId: S1, peer });
  expect(app.sent.at(-1)).toEqual({ t: "browser_rtc", session: S1, peer: "a1", error: "Your access to this screen changed." });
  expect(of("browser_watch").at(-1)).not.toMatchObject({ relay: false });
  // A read key's peer, which carries no input, stays until it can't watch either.
  await t.app.deliver(conn, { t: "browser_rtc", session: S1, peer: "a2", offer: "o" });
  expect(of("browser_rtc").at(-1)).toMatchObject({ input: false });
  recheckPeers(t.hub);
  expect(of("browser_rtc").at(-1)).toMatchObject({ offer: "o" });
  conn.caller = caller("read", { kind: "human", machines: ["elsewhere"] });
  recheckPeers(t.hub);
  expect(of("browser_rtc").at(-1)).not.toHaveProperty("offer");
  expect(app.sent.at(-1)).toMatchObject({ peer: "a2", error: "Your access to this screen changed." });
});

