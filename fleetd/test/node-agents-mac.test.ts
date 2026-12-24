// node/agents_mac: the agents' Mac's setup checks and grants, as crates/fleetd/src/node/agents_mac/tests.rs and
// grants.rs's tests have them. The Mac is a stand-in Probe: nothing here runs a Mac's command or asks macOS anything.
import { afterEach, expect, test } from "bun:test";
import { readScreenLock } from "../src/node/agents_mac/checks.ts";
import { agentsMac, BRIDGE_SECS, caffeinate, sessionCallAllowed, toolOnly, TOOL_ONLY } from "../src/node/agents_mac/index.ts";
import { installNode } from "../src/node/agents_mac/tools.ts";
import { testNode } from "./node_helpers.ts";
import { tempHome } from "./helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});
const scratch = () => {
  const h = tempHome();
  cleanups.push(h.done);
  return h.dir;
};

test("the Mac lists no call that carries a secret, a claude or a bot, and its tool only while it is on", () => {
  const all = ["self_update", "session_ios", "claude_accounts", "onepassword", "mcp_servers", "assistant", "order_env", "claude_login", "link_deflate"];
  expect(toolOnly(all, false)).toEqual(["agents_mac", "self_update", "session_ios", "link_deflate"]);
  expect(toolOnly(["self_update", "mac_tool"], true)).toEqual(["agents_mac", "self_update", "mac_tool"]);
  expect(toolOnly(["self_update"], true)).toEqual(["agents_mac", "self_update", "mac_tool"]);
  expect(toolOnly(["self_update", "mac_tool"], false)).toEqual(["agents_mac", "self_update"]);
  expect(sessionCallAllowed({ op: "runner_info" })).toBe(true);
  expect(sessionCallAllowed({ op: "project_remove" })).toBe(true);
  for (const op of ["project_upsert", "repo_scan", "claude_models"]) expect(sessionCallAllowed({ op })).toBe(false);
  expect(TOOL_ONLY).toContain("is a tool for agents on other machines");
});

test("the Mac's pinned Node.js is checked by digest before it is unpacked", async () => {
  const home = scratch();
  const fetcher = (async () => new Response("not node")) as unknown as typeof fetch;
  await expect(installNode(home, fetcher, "arm64")).rejects.toThrow("is not the pinned one");
  const down = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
  await expect(installNode(home, down, "arm64")).rejects.toThrow("cannot download Node.js: HTTP status 503");
});

test("only the agents' Mac holds the display awake, including across updates", () => {
  const personal = testNode();
  const dedicated = testNode("mac", { agentsMac: true });
  cleanups.push(personal.done, dedicated.done);
  expect(agentsMac(personal.node)).toBeUndefined();
  expect(agentsMac(dedicated.node)).toBeDefined();
  expect(caffeinate("exit")).toEqual(["-i", "-s", "-d", "-w", String(process.pid)]);
  expect(caffeinate("restart")).toEqual(["-i", "-s", "-d", "-t", String(BRIDGE_SECS)]);
});

const screen = (locked: boolean, error?: string) => ({
  run: () => ({
    code: 0,
    out: `<dict><key>IOConsoleLocked</key><false/><key>IOConsoleUsers</key><array><dict>
      <key>kCGSSessionUserIDKey</key><integer>501</integer><key>kCGSSessionOnConsoleKey</key><true/>
      <key>CGSSessionScreenIsLocked</key><${String(locked)}/></dict></array></dict>`,
  }),
  awake: () => error,
});

test("screen lock explains the hold and how to undo it, and never claims a failed hold", async () => {
  const read = readScreenLock(async () => { throw new Error("no log read on an unlocked Mac"); });
  const held = await read(screen(false));
  expect(held.message).toContain("display lit");
  expect(held.message).toContain("Stop being the agents’ Mac");
  expect((await read(screen(false, "caffeinate failed"))).message).toContain("can sleep and lock");
});

test("a lock explains its cause once per lock without failing headless work or sending logs", async () => {
  let cause = "ScreenSaverIdleLaunch";
  let calls = 0;
  const read = readScreenLock(async () => {
    calls++;
    return { code: 0, out: `loginwindow[610:16de] -[LWScreenLock startScreenLock:] | entered kLWLockFrom${cause} (3)\n` };
  });
  const idle = await read(screen(true));
  expect(idle.state).toBe("ok");
  expect(idle.message).toContain("idle screen saver");
  expect(idle.message).toContain("Never");
  expect(idle.message).toContain("headless");
  expect(idle.message).not.toContain("loginwindow");
  expect(await read(screen(true))).toEqual(idle);
  expect(calls).toBe(1);
  await read(screen(false));
  cause = "ScreenSaverHotCornerActivation";
  expect((await read(screen(true))).message).toContain("Hot Corners");
  expect(calls).toBe(2);
});

test("an older lock followed by an unlock, an unknown reason or an unreadable log gives no guessed cause", async () => {
  const old = "-[LWScreenLock startScreenLock:] | entered kLWLockFromSleep (1)";
  for (const events of [
    { code: 0, out: old + "\n-[LWScreenLock startUnlock:] | entered newValue: kLWLockFromSleep (1)" },
    { code: 0, out: old + "\n-[LWScreenLock startScreenLock:] | entered kLWLockFromUnknown" },
    { code: 1, out: old },
  ]) {
    const read = readScreenLock(async () => events);
    expect((await read(screen(true))).message).toContain("Check System Settings");
  }
});
