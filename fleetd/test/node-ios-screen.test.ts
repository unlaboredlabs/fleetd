// An iOS simulator's screen on the agents' Mac, its parts (node/device/ios/screen.ts, sim_screen.ts): the
// screenshot loop, a person's gestures as agent-device commands, their queue against a stand-in agent-device, and
// simctl's recording against a stand-in. Nothing here starts a real simulator, and none of it needs a Mac.
import { afterEach, expect, test } from "bun:test";
import type { Input } from "../src/node/device/scrcpy.ts";
import { commandArgs, Gestures } from "../src/node/device/ios/screen.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

test("the wheel swipes against it, keys have their commands, and typed text is never a flag", () => {
  const g = new Gestures(3);
  // Scrolling down drags the content up.
  expect(g.feed({ kind: "scroll", x: 600, y: 1500, dx: 0, dy: 300 }, 0)).toEqual(["swipe", "200", "500", "200", "400"]);
  const key = (k: string, down: boolean): Input => ({ kind: "key", down, key: k, modifiers: 0 });
  expect(g.feed(key("Enter", true), 0)).toEqual(["keyboard", "return"]);
  expect(g.feed(key("Enter", false), 0)).toBeUndefined();
  expect(g.feed(key("BrowserHome", true), 0)).toEqual(["home"]);
  expect(g.feed(key("F13", true), 0)).toBeUndefined();
  const typed = g.feed({ kind: "text", text: "-rf --help" }, 0)!;
  // agent-device reads `type -x` as an unknown flag, and everything after `--` as text: the device's flags go before it.
  expect(commandArgs(typed, "U1")).toEqual(["type", "--platform", "ios", "--udid", "U1", "--", "-rf --help"]);
  expect(commandArgs(["keyboard", "return"], "U1")).toEqual(["keyboard", "--platform", "ios", "--udid", "U1", "return"]);
});
