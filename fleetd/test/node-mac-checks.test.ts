import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { cocoapods, commandLineTools, iosRuntime, tools, xcodeReady } from "../src/node/agents_mac/checks.ts";
import { AgentsMac } from "../src/node/agents_mac/index.ts";
import { PodsInstall } from "../src/node/agents_mac/pods.ts";
import { ACCEPT, FIRST_LAUNCH } from "../src/node/agents_mac/xcode.ts";
import { tempHome } from "./helpers.ts";

test("the live Mac report merges only the app's permission rows and drops stale values", () => {
  const { dir, done } = tempHome();
  try {
    const mac = new AgentsMac(dir, true);
    const file = join(dir, "mac-app-checks.json");
    const permission = { id: "notifications", state: "warn" as const, message: "Notifications off", fix: "Allow notifications" };
    const developer = { id: "developer", state: "fail" as const, message: "Developer Mode off" };
    writeFileSync(file, JSON.stringify([
      { ...permission, command: "not a node command" }, { ...permission, state: "ok" }, null,
      { ...developer, state: "ok" }, { id: "automation", state: "invalid" }, { id: "local_network", state: "ok", message: 1 },
    ]));
    mac.publish({ user: "lab", checks: [developer] });
    expect(mac.health()?.checks).toEqual([developer, permission]);
    writeFileSync(file, "[");
    mac.publish(mac.health()!);
    expect(mac.health()?.checks).toEqual([developer]);
  } finally {
    done();
  }
});

test("Xcode distinguishes a timeout, a licence, first launch and the missing iOS platform", () => {
  const good = { code: 0, out: "Xcode 27" };
  const failed = { code: 1, out: "" };
  const timeout = { out: "stopped" };
  expect(xcodeReady("/Xcode", timeout, timeout, timeout).state).toBe("unknown");
  expect(xcodeReady("/Xcode", failed, failed, good).command).toBe(ACCEPT);
  expect(xcodeReady("/Xcode", good, failed, good).command).toBe(FIRST_LAUNCH);
  expect(iosRuntime(timeout).state).toBe("unknown");
  expect(iosRuntime({ code: 0, out: "== Runtimes ==" }).command).toBe("xcodebuild -downloadPlatform iOS");
  expect(commandLineTools(failed, xcodeReady("/Xcode", good, good, good))).toMatchObject({ id: "command_line_tools", command: "xcode-select --install" });
});

test("CocoaPods reports independently of pinned tools", () => {
  const brew = "/opt/homebrew/bin/brew";
  expect(tools({ kind: "ready", versions: "Node.js" }).state).toBe("ok");
  expect(cocoapods({ brew, brewAt: brew })).toMatchObject({ id: "cocoapods", state: "warn", command: `${brew} install cocoapods` });
  expect(cocoapods({ brewAt: brew, pod: { code: 0, out: "1.16.2" } }).state).toBe("ok");
});

test("Homebrew installs missing CocoaPods once, only after Xcode and disk checks, and leaves a manual fix on failure", async () => {
  const calls: string[][] = [];
  const installer = new PodsInstall(async (program, args, env) => {
    calls.push([program, ...args, env?.NONINTERACTIVE ?? "", env?.HOMEBREW_NO_INSTALL_CLEANUP ?? ""]);
    return { code: 1, out: "offline" };
  });
  const brew = "/opt/homebrew/bin/brew";
  const missing = { brewAt: brew, brew };
  const check = (room = true, toolsReady = true, pods = missing) => {
    const row = cocoapods(pods);
    const prerequisites = ["xcode", "command_line_tools"].map((id) => ({ id, message: id, state: "ok" as const }));
    installer.check({ user: "lab", checks: toolsReady ? [row, ...prerequisites] : [row] }, pods, room);
    return row;
  };
  check(false);
  check(true, false);
  check(true, true, { ...missing, brew: "/unexpected/brew" });
  expect(calls).toHaveLength(0);
  expect(check().command).toBeUndefined();
  expect(check().message).toContain("Installing");
  await Promise.resolve();
  expect(check().command).toBe(`${brew} install cocoapods`);
  expect(calls).toEqual([[brew, "install", "cocoapods", "1", "1"]]);
});
