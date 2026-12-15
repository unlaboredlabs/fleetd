// node/desktop/mac: the agents' Mac's screen without a Mac: what macOS
// says about the console, the gate made of it, keys, agent-desktop's commands, and the lease and app claims end to end
// on a fake screen and a stand-in agent-desktop. Nothing here asks macOS anything or touches the agents' Mac.
import { afterEach, expect, test } from "bun:test";
import { answer, command, install, launchedPid, listedApp, snapshotApp, split, COMMAND_TIMEOUT, OUTPUT_CHARS } from "../src/node/desktop/mac/agent_desktop.ts";
import { macPaneArgs } from "../src/node/desktop/mac/screen.ts";
import { blockedBy, needs } from "../src/node/desktop/mac/index.ts";
import { parse, state } from "../src/node/desktop/mac/console.ts";
import { type DesktopCall } from "../src/node/desktop/session.ts";
import { tempHome } from "./helpers.ts";

const cleanups: (() => void | Promise<void>)[] = [];

test("a person's Mac setup navigation only opens the exact approved destinations", () => {
  const pane = "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork";
  expect(macPaneArgs(pane)).toEqual([pane]);
  expect(macPaneArgs("https://tailscale.com/download/mac")).toEqual(["-a", "Tailscale"]);
  for (const other of ["file:///tmp/app", "https://example.com", "-a", `${pane}&more`, "", "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"]) {
    expect(macPaneArgs(other)).toBeUndefined();
  }
});
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});
const scratch = () => {
  const h = tempHome();
  cleanups.push(h.done);
  return h.dir;
};

test("a lock keeps app claims available but never lends the physical console", () => {
  const users = parse(`<dict><key>IOConsoleLocked</key><true/><key>IOConsoleUsers</key><array><dict>
    <key>kCGSSessionUserIDKey</key><integer>501</integer><key>kCGSSessionOnConsoleKey</key><true/>
    </dict></array></dict>`);
  const locked = state(501, users);
  expect(locked.kind).toBe("locked");
  expect(blockedBy("agent", locked, true, true)).toBeUndefined();
  expect(blockedBy("agent", locked, true, true, true)?.message).toContain("snapshot --app");
  expect(blockedBy("agent", locked, true, false)?.message).toContain("Accessibility");
  expect(blockedBy("agent", { kind: "background" }, true, true)).toBeDefined();
  expect(blockedBy("agent", { kind: "on_screen" }, true, true, true)).toBeUndefined();
});

test("agent-desktop's commands are checked before they run", () => {
  expect(split(`snapshot --app "Visual Studio Code" -i 'a b' c\\ d`)).toEqual(["snapshot", "--app", "Visual Studio Code", "-i", "a b", "c d"]);
  expect(() => split("type 'open")).toThrow("doesn't close");
  const snapshot = command("snapshot --app Finder -i");
  expect(snapshot.observing && !snapshot.cdp).toBe(true);
  expect(command("click @s8f3k2p9:e12").observing).toBe(false);
  expect(command("permissions --request").observing).toBe(false);
  expect(command("permissions").observing).toBe(true);
  expect(command("launch Slack --cdp").cdp).toBe(true);
  expect(() => command("--headed click @e1")).toThrow("command first");
  expect(() => command("launch Slack --cdp -- --remote-debugging-address=0.0.0.0")).toThrow("loopback");
  expect(() => command(`batch '[{"command":"launch","cdp":0}]'`)).toThrow("not in a batch");
  expect(() => command("")).toThrow("needs its arguments");
  const launched = `{"version":"2.6","ok":true,"command":"launch","data":{"app":"Slack","pid":4242,
    "cdp":{"port":9333,"http_endpoint":"http://127.0.0.1:9333","websocket_url":"ws://127.0.0.1:9333/x"}}}`;
  expect(launchedPid(launched)).toBe(4242);
  expect(launchedPid(`{"ok":true,"data":{"pid":7}}`)).toBeUndefined();
  const long = "x".repeat(OUTPUT_CHARS + 10);
  expect(answer(long, "", 0)).toContain("[cut at");
  expect(answer("", "bad ref", 1)).toBe("bad ref");
  expect(answer("", "", 0)).toBe("agent-desktop printed nothing.");
  expect(COMMAND_TIMEOUT).toBeLessThan(45_000);
  expect(answer("", "", undefined)).toContain("stopped after 40 s");
});

const call = (action: string, text?: string): DesktopCall => ({ action, ...(text ? { text } : {}) });

test("headless commands need a claim on their app, pointer and keys the lease, and anything unknown the lease", () => {
  const of = (text: string) => {
    const c = command(text);
    return [c.needs, c.target];
  };
  // Reads need nothing, unless headed.
  expect(of("snapshot --app TextEdit -i")).toEqual(["read", undefined]);
  expect(of("list-notifications --headed")[0]).toBe("lease");
  // Ref actions: their snapshot names the app.
  expect(of("click @s8f3k2p9:e12")).toEqual(["app", { snapshot: "s8f3k2p9" }]);
  expect(of("type @sA1:e2 'hello there'")).toEqual(["app", { snapshot: "sA1" }]);
  expect(of("set-value @sA1:e2 42 --app=Numbers")).toEqual(["app", { app: "Numbers", snapshot: "sA1" }]);
  for (const name of ["right-click", "clear", "focus", "select", "toggle", "check", "uncheck", "expand", "collapse", "scroll", "scroll-to"]) {
    expect(of(`${name} @sB:e1`)[0]).toBe("app");
  }
  // A ref action with --headed takes the lease, and still names its app.
  expect(of("click @s8f3k2p9:e12 --headed")).toEqual(["lease", { snapshot: "s8f3k2p9" }]);
  // Keys go to the app they name; unscoped, to whatever is in front.
  expect(of("press cmd+s --app TextEdit")).toEqual(["app", { app: "TextEdit" }]);
  expect(of("press return")[0]).toBe("lease");
  expect(of("press return --window-id w-4521")[0]).toBe("lease");
  expect(of("launch TextEdit")).toEqual(["app", { app: "TextEdit" }]);
  expect(of("launch Slack --cdp")).toEqual(["app", { app: "Slack" }]);
  expect(of("launch TextEdit --activate")[0]).toBe("lease");
  expect(of("close-app com.apple.TextEdit")).toEqual(["app", { app: "com.apple.TextEdit" }]);
  // Physical gestures, a bare ref, batches and anything not listed take the lease.
  for (const text of ["double-click @sB:e1", "triple-click @sB:e1", "hover @sB:e1", "drag --from @sB:e1 --to @sB:e2", "mouse-click --xy 5,5", "mouse-move --xy 1,1", "click @e8", "batch '[]'", "clipboard-set hi", "focus-window --window-id w-1", "cursor-overlay enable", "some-new-command --app TextEdit"]) {
    expect(of(text)[0]).toBe("lease");
  }
  // The desktop tool's own actions.
  expect(needs(call("left_click")).needs).toBe("lease");
  expect(needs(call("key", "cmd+s")).needs).toBe("lease");
  expect(needs(call("launch", "open -a TextEdit")).needs).toBe("lease");
  expect(needs(call("agent_desktop", "click @sB:e1"))).toEqual({ needs: "app", target: { snapshot: "sB" } });
  // A snapshot's answer says its app; list-apps' says a bundle id by name or bundle id.
  expect(snapshotApp(`{"ok":true,"data":{"app":"Finder","snapshot_id":"s8f3k2p9","tree":{}}}`)).toEqual(["s8f3k2p9", "Finder"]);
  expect(snapshotApp(`{"ok":true,"data":{"app":"Finder"}}`)).toBeUndefined();
  const apps = `{"ok":true,"data":{"apps":[{"name":"TextEdit","pid":611,"bundle_id":"com.apple.TextEdit"}]}}`;
  const textEdit = { name: "TextEdit", bundle: "com.apple.TextEdit" };
  expect(listedApp(apps, "textedit")).toEqual(textEdit);
  expect(listedApp(apps, "COM.APPLE.TEXTEDIT")).toEqual(textEdit);
  expect(listedApp(`{"ok":true,"data":[{"name":"Notes","bundle_id":"com.apple.Notes"}]}`, "Notes")).toEqual({ name: "Notes", bundle: "com.apple.Notes" });
  expect(listedApp(apps, "Notes")).toBeUndefined();
});

test("agent-desktop's archive is checked by digest before it is unpacked", async () => {
  const home = scratch();
  const fake = (async () => new Response("not it")) as unknown as typeof fetch;
  await expect(install(home, fake, "arm64")).rejects.toThrow("is not the pinned one");
});
