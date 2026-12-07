// A person's input on an iOS simulator sent straight into it (node/device/ios/hid.ts, and screen.ts's Hands and
// Shooter choosing that way): the commands fleetd-frames is told, and agent-device taking only what can't go straight.
// No simulator here: fleetd-frames and agent-device are stand-ins. bench/screens/ios-input.ts measures the real one.
import { expect, test } from "bun:test";
import { Hands, type Ran, type Runner } from "../src/node/device/ios/screen.ts";
import type { Input } from "../src/node/device/scrcpy.ts";
import type { Command } from "../src/node/screen/live.ts";

const touch = (action: "down" | "up" | "move", x: number, y: number): Input => ({ kind: "touch", action, x, y });
const screen: [number, number] = [1206, 2622];
const runner: Runner = { wrapper: "agent-device", env: {}, udid: "U1" };

/** A stream that takes input: what it was told. */
const told = () => {
  const said: Command[] = [];
  return { said, to: { tell: (c: Command) => said.push(c), screen } };
};

/** agent-device as Hands runs it: each command logged, answered when `answer` says. */
function agentDevice() {
  const ran: string[] = [];
  let release: () => void = () => {};
  let held = false;
  const run = async (_r: Runner, args: string[]): Promise<Ran> => {
    ran.push(args.join(" "));
    if (held) await new Promise<void>((r) => (release = r));
    return { ok: true, said: "", ms: 700 };
  };
  return { ran, run, hold: () => (held = true), answer: () => ((held = false), release()) };
}

test("input waits behind an agent-device command still running, so it lands in order, and a finger ends the way it began", async () => {
  const { said, to } = told();
  const ad = agentDevice();
  let direct: typeof to | undefined;
  const hands = new Hands(runner, 3, () => {}, ad.run, () => direct);
  // No stream yet: a tap through agent-device, held up.
  ad.hold();
  hands.send(touch("down", 300, 600));
  hands.send(touch("up", 300, 600));
  await Bun.sleep(5);
  expect(ad.ran).toEqual(["press 100 200"]);
  // The stream takes input now, but a tap and typing wait behind the press.
  direct = to;
  hands.send(touch("down", 30, 1300));
  hands.send(touch("up", 30, 1300));
  hands.send({ kind: "text", text: "b" });
  expect(said).toEqual([]);
  ad.answer();
  await hands.idle();
  expect(said).toEqual(["touch down 30 1300 0", "touch up 30 1300 0", "keyboard 5 down", "keyboard 5 up"]);
  // A finger that went down through agent-device lifts there too, even once the stream takes input.
  direct = undefined;
  hands.send(touch("down", 300, 1500));
  direct = to;
  hands.send(touch("up", 300, 600));
  await hands.idle();
  expect(ad.ran).toEqual(["press 100 200", "swipe 100 500 100 200"]);
  // The stream stops taking input: the rest goes through agent-device.
  direct = undefined;
  hands.send({ kind: "text", text: "c" });
  await hands.idle();
  expect(ad.ran.at(-1)).toBe("type -- c");
  hands.stop();
});
