// node/agents_mac: the agents' Mac's setup checks and grants, as crates/fleetd/src/node/agents_mac/tests.rs and
// grants.rs's tests have them. The Mac is a stand-in Probe: nothing here runs a Mac's command or asks macOS anything.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { planMachineRemove } from "../src/cli/setup/machine_plan.ts";
import { readMac, readScreenLock, run } from "../src/node/agents_mac/checks.ts";
import { sessionCallAllowed, toolOnly, TOOL_ONLY } from "../src/node/agents_mac/index.ts";
import { installNode } from "../src/node/agents_mac/tools.ts";
import { restoreSaverCommand, screenSaver, syncIdleSaver } from "../src/node/agents_mac/screen_saver.ts";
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

const dedicated = { enrolled: true, agentsMac: true };
const prefs = (seconds: number | null, forced = false, effective = seconds) => JSON.stringify({ seconds, forced, effective });

test("an agents' Mac saves its first timer across updates and puts it back on removal, including an absent key", () => {
  for (const original of [null, 1200]) {
    const home = scratch();
    let seconds = original;
    const writes: string[][] = [];
    const exec = (program: string, args: string[]) => {
      if (program === "/usr/bin/osascript") return prefs(seconds);
      writes.push([program, ...args]);
      seconds = 0;
      return "";
    };
    syncIdleSaver(home, dedicated, exec);
    syncIdleSaver(home, dedicated, exec);
    expect(writes).toEqual([["/usr/bin/defaults", "-currentHost", "write", "com.apple.screensaver", "idleTime", "-int", "0"]]);
    // Run the actual undo script with stand-ins for the two macOS commands.
    const restore = (tool: string) => {
      const undo = restoreSaverCommand(home).replace("/usr/bin/osascript", "printf 0").replaceAll("/usr/bin/defaults", tool);
      return Bun.spawnSync(["/bin/sh", "-c", undo]);
    };
    expect(restore("false").exitCode).not.toBe(0);
    const undo = restore("echo");
    expect(undo.exitCode).toBe(0);
    expect(undo.stdout.toString().trim()).toBe(original === null
      ? "-currentHost delete com.apple.screensaver idleTime"
      : "-currentHost write com.apple.screensaver idleTime -int 1200");
    expect(restore("echo").stdout.toString()).toBe("");
  }
});

test("removal before a purge respects a newer timer chosen by the owner", () => {
  const root = scratch();
  const home = `${root}/node`;
  mkdirSync(home);
  syncIdleSaver(home, dedicated, () => prefs(1200));
  const plan = planMachineRemove("darwin", root, root, root, 501, true, true);
  const undo = plan.findIndex((step) => step.command === restoreSaverCommand(home));
  expect(undo).toBeGreaterThan(0);
  expect(undo).toBeLessThan(plan.findIndex((step) => step.command.includes("rm -rf")));
  const script = plan[undo]!.command.replace("/usr/bin/osascript", "printf 600").replaceAll("/usr/bin/defaults", "false");
  expect(Bun.spawnSync(["/bin/sh", "-c", script]).exitCode).toBe(0);
  const calls: string[] = [];
  syncIdleSaver(home, { enrolled: true }, (program) => { calls.push(program); return ""; });
  expect(calls).toEqual([]);
});

test("personal Macs, unsuccessful joins, managed timers and an already disabled timer are untouched", () => {
  const calls: string[] = [];
  const home = scratch();
  const read = (out: string) => (program: string) => {
    calls.push(program);
    return out;
  };
  syncIdleSaver(home, { enrolled: true }, read(prefs(1200)));
  syncIdleSaver(home, { ...dedicated, enrolled: false }, read(prefs(null)));
  expect(calls).toEqual([]);
  syncIdleSaver(home, dedicated, read(prefs(0)));
  syncIdleSaver(home, dedicated, read(prefs(null, true, 600)));
  expect(calls).toEqual(["/usr/bin/osascript", "/usr/bin/osascript"]);
  expect(screenSaver(prefs(0)).message).toContain("Stop being the agents’ Mac");
  expect(screenSaver("unreadable").state).toBe("warn");
  expect(screenSaver(prefs(0, false, 1200)).message).toContain("managed profile");
  expect(screenSaver(prefs(1200)).state).toBe("warn");
});

test("Mac setup reports a managed timer even when the per-host preference is zero", async () => {
  const probe = await readMac(undefined, { kind: "installing" }, undefined, async (program) => ({
    code: 0, out: program === "/usr/bin/osascript" ? prefs(0, true, 1200) : "",
  }));
  const report = run(probe, await readScreenLock()(probe));
  expect(report.checks.find((c) => c.id === "screen_saver")).toMatchObject({ state: "warn", message: expect.stringContaining("managed profile") });
});

const screen = (locked: boolean) => ({
  run: () => ({
    code: 0,
    out: `<dict><key>IOConsoleLocked</key><false/><key>IOConsoleUsers</key><array><dict>
      <key>kCGSSessionUserIDKey</key><integer>501</integer><key>kCGSSessionOnConsoleKey</key><true/>
      <key>CGSSessionScreenIsLocked</key><${String(locked)}/></dict></array></dict>`,
  }),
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
