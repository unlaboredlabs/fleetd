// Android's entrances (motion.ts bubbleIn and the rest), which run in Reanimated's native code, where no unit test
// reaches. What is held here is the release that has the fix.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const reanimated = new URL("../../node_modules/react-native-reanimated/", import.meta.url);

it("a bubble that comes in on a slow Android phone is seen: Reanimated keeps it in sight when its frames came before it", () => {
  // An entering view is put in hidden, and its frames bring it in. On Android they can all go by before the view is
  // there (a phone busy for longer than the 100 ms fade): 4.7.1 dropped them and called the view shown, so a message
  // just sent, or a reply, stayed blank until the chat was opened again. 4.7.2 counts only a frame that reached it
  // (software-mansion/react-native-reanimated#10811).
  const { version } = JSON.parse(readFileSync(new URL("package.json", reanimated), "utf8")) as { version: string };
  const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
  expect(major * 1e6 + minor * 1e3 + patch, version).toBeGreaterThanOrEqual(4_007_002);
  // The step itself, in the native code the app is built from: the frame marks it, as it is delivered.
  const proxy = readFileSync(new URL("Common/cpp/reanimated/LayoutAnimations/LayoutAnimationsProxy.cpp", reanimated), "utf8");
  expect(proxy.slice(proxy.indexOf("::addOngoingAnimations"))).toContain("updateValues.animatesOpacity");
});
