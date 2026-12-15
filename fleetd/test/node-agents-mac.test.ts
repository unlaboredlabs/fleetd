// node/agents_mac: the agents' Mac's setup checks and grants, as crates/fleetd/src/node/agents_mac/tests.rs and
// grants.rs's tests have them. The Mac is a stand-in Probe: nothing here runs a Mac's command or asks macOS anything.
import { afterEach, expect, test } from "bun:test";
import { AgentsMac, sessionCallAllowed, toolOnly, TOOL_ONLY } from "../src/node/agents_mac/index.ts";
import { installNode } from "../src/node/agents_mac/tools.ts";
import { consoleLocked, screenLock } from "../src/node/agents_mac/checks.ts";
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

test("the lock is not a setup failure or a reason to disable the password", () => {
  const out = `<dict><key>IOConsoleLocked</key><false/><key>IOConsoleUsers</key><array><dict>
    <key>kCGSSessionUserIDKey</key><integer>501</integer><key>kCGSSessionOnConsoleKey</key><true/>
    <key>CGSSessionScreenIsLocked</key><true/></dict></array></dict>`;
  expect(consoleLocked({ code: 0, out })).toBe(true);
  expect(consoleLocked({ code: 0, out: out.replace("OnConsoleKey</key><true/>", "OnConsoleKey</key><false/>") })).toBe(false);
  expect(screenLock(true).state).toBe("ok");
  expect(screenLock(true).fix).toBeUndefined();
  expect(screenLock(false).state).toBe("ok");
});

test("a failed power assertion is retried and the replacement released on stop", async () => {
  const mac = new AgentsMac(scratch(), true);
  const retried = Promise.withResolvers<void>();
  let first = true;
  const released = Promise.withResolvers<boolean>();
  await mac.hold(async () => {
    if (first) {
      first = false;
      return "not ready";
    }
    retried.resolve();
    return { release: () => released.resolve(true), ended: new Promise<never>(() => {}) };
  });
  await retried.promise;
  mac.stop(() => {});
  expect(await released.promise).toBe(true);
});

test("the Mac's pinned Node.js is checked by digest before it is unpacked", async () => {
  const home = scratch();
  const fetcher = (async () => new Response("not node")) as unknown as typeof fetch;
  await expect(installNode(home, fetcher, "arm64")).rejects.toThrow("is not the pinned one");
  const down = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
  await expect(installNode(home, down, "arm64")).rejects.toThrow("cannot download Node.js: HTTP status 503");
});
