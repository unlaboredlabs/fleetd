// A person's input on an iOS simulator sent straight into it (node/device/ios/hid.ts, and screen.ts's Hands and
// Shooter choosing that way): the commands fleetd-frames is told, and agent-device taking only what can't go straight.
// No simulator here: fleetd-frames and agent-device are stand-ins. bench/screens/ios-input.ts measures the real one.
import { expect, test } from "bun:test";
import { Hands, NO_SESSION, type Ran, type Runner } from "../src/node/device/ios/screen.ts";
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

test("handback and stop discard the waiting finger and its batch before direct or fallback delivery", async () => {
  for (const cancel of ["release", "stop", "cancel"] as const) {
    for (const direct of [true, false]) {
      const { to, said } = told();
      const ad = agentDevice();
      const ready = Promise.withResolvers<void>();
      let pending = true;
      const hands = new Hands(runner, 3, undefined, ad.run, () => (!pending && direct ? to : undefined), () => pending, { now: () => 0, sleep: () => ready.promise });
      hands.send(touch("down", 603, 957));
      hands.send(touch("up", 603, 957));
      hands.send({ kind: "text", text: "a" });
      hands[cancel]();
      pending = false;
      expect(hands.send({ kind: "text", text: "b" })).toBe(cancel !== "stop");
      ready.resolve();
      await hands.idle();
      expect(said).toEqual(cancel !== "stop" && direct ? ["keyboard 5 down", "keyboard 5 up"] : []);
      expect(ad.ran).toEqual(cancel !== "stop" && !direct ? ["type -- b"] : []);
    }
  }
});

test("a cancellation during a delayed drag cancels once at the last delivered point, never the queued destination", async () => {
  const { to, said } = told();
  const ready = Promise.withResolvers<void>();
  const moving = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  let now = 0;
  const clock = {
    now: () => now,
    sleep: async (ms: number) => {
      if (now < 1000) return ready.promise;
      if (now === 1000) now += ms;
      else {
        moving.resolve();
        return held.promise;
      }
    },
  };
  const hands = new Hands(runner, 3, undefined, agentDevice().run, () => (now >= 1000 ? to : undefined), () => now < 1000, clock);
  hands.send(touch("down", 600, 900));
  now = 100;
  hands.send(touch("move", 600, 750));
  now = 200;
  hands.send(touch("move", 600, 450));
  now = 300;
  hands.send(touch("up", 600, 300));
  now = 1000;
  ready.resolve();
  await moving.promise;
  hands.release();
  await hands.idle();
  held.resolve();
  hands.stop();
  expect(said).toEqual(["touch down 600 900 0", "touch move 600 750 0", "touch cancel 600 750 0"]);
});

test("handback releases only delivered keys and modifiers even when a paste blocks key up", async () => {
  const { to, said } = told();
  const pending = Promise.withResolvers<Ran>();
  const hands = new Hands(runner, 3, undefined, () => pending.promise, () => to);
  hands.send({ kind: "key", key: "Backspace", down: true, modifiers: 8 });
  hands.send({ kind: "text", text: "é" });
  hands.send({ kind: "key", key: "Backspace", down: false, modifiers: 8 });
  hands.send({ kind: "key", key: "Enter", down: true, modifiers: 0 });
  hands.release();
  pending.resolve({ ok: true, said: "", ms: 200 });
  await hands.idle();
  hands.stop();
  expect(said).toEqual(["keyboard 225 down", "keyboard 42 down", "keyboard 42 up", "keyboard 225 up"]);
});

test("a session opening at handback closes without replaying the old agent-device command or losing the next owner's input", async () => {
  const ran: string[] = [];
  const opening = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  const run = async (_runner: Runner, args: string[]): Promise<Ran> => {
    ran.push(args.join(" "));
    if (args[0] === "press") return { ok: false, said: NO_SESSION, ms: 0 };
    if (args[0] === "open") {
      opening.resolve();
      await opened.promise;
    }
    return { ok: true, said: "", ms: 0 };
  };
  const hands = new Hands(runner, 3, undefined, run);
  hands.send(touch("down", 603, 957));
  hands.send(touch("up", 603, 957));
  await opening.promise;
  hands.release();
  hands.send({ kind: "text", text: "b" });
  opened.resolve();
  await hands.idle();
  expect(ran).toEqual(["press 201 319", "open --session fleetd-U1", "close --session fleetd-U1", "type -- b"]);
});
